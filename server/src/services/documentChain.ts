import { db } from '../db/connection.js';

/**
 * The chain runs one way: quotation → proforma → order → commercial invoice.
 *
 * Two things live here, and they are two halves of one rule. Converting a
 * document **moves its status by itself**, and a document that has been
 * converted **can no longer be edited** — otherwise the figures a downstream
 * document was built from could be changed underneath it.
 *
 * **Nothing is stored.** There is no `locked` column: a quotation is locked
 * because a proforma names it, and a proforma is locked because it carries an
 * order id. Delete the downstream document and the lock lifts by itself, the
 * same way dispatch progress, balances and order status are all derived rather
 * than written down. That is also the only way to unlock — deliberately, since
 * an override would be a second route to changing a document somebody has
 * already acted on.
 */

/* ------------------------------------------------------------------ */
/* Status follows the conversion                                       */
/* ------------------------------------------------------------------ */

/**
 * A quotation answered by a proforma has been accepted.
 *
 * Forward-only and guarded by the current status, the shape `syncEnquiryStatus`
 * uses. **`rejected` is never touched**: losing a quotation is a decision
 * somebody made, the same reason `orderStatus.ts` refuses to move `cancelled`.
 * `accepted` is left alone because it is already there.
 *
 * `status_before_expired` is cleared with it. That column exists so a lapsed
 * quotation can be put back where it was; once the offer has been converted
 * there is nothing to go back to, and leaving it set would point at a status
 * this quotation can no longer reach.
 */
export function syncQuotationConverted(quotationId: number | null | undefined): void {
  if (!quotationId) return;
  db.prepare(
    `UPDATE quotations SET status = 'accepted', status_before_expired = ''
     WHERE id = ? AND status IN ('draft', 'sent', 'negotiating', 'expired')`
  ).run(quotationId);
}

/**
 * A proforma with an order booked against it has its sales order generated.
 *
 * This used to set `order_confirmed`, which said the wrong thing: *Order
 * Confirmed* is the buyer telling us to go ahead, and it comes before the
 * advance is banked, while booking the order is the last step and ours. So the
 * status it sets is `in_production` — labelled **Sales Order Generated** — and
 * the two steps in between stay where they belong, as things a person records
 * about the buyer.
 *
 * Forward-only, from anything earlier in the pipeline. `cancelled` is a
 * decision and is never touched, in or out; `in_production` is already there.
 */
export function syncProformaOrdered(piId: number | null | undefined): void {
  if (!piId) return;
  db.prepare(
    `UPDATE proforma_invoices
       SET status_before_ordered = status, status = 'in_production'
     WHERE id = ? AND status IN ('draft', 'sent', 'order_confirmed', 'advance_received')`
  ).run(piId);
}

/**
 * The order booked from a proforma was deleted, so it is not ordered any more.
 *
 * The one place this vocabulary could state something untrue: *Sales Order
 * Generated* naming a document that no longer exists. Same shape and same
 * reasoning as `status_before_paid` on an invoice and `status_before_completed`
 * on an order — everything below this is an observation that only accumulates,
 * but an order can be deleted, and a status left claiming one is worse for
 * looking automatic.
 *
 * **Only what this code moved is moved back.** `status_before_ordered` is
 * filled by the function above and by nothing else, so a proforma that reached
 * `in_production` by hand — every one of them on file, since booking only
 * started setting it in 2026-09 — has nothing remembered and stays where
 * somebody put it. Setting the status by hand clears the memory too (see
 * `POST /proformas/:id/status`), or deleting the order later would overwrite a
 * choice made after it was booked.
 *
 * Keyed on the order rather than the proforma because that is what the delete
 * knows, and it releases the back-pointer by the same column.
 */
export function syncProformaUnordered(orderId: number): void {
  db.prepare(
    `UPDATE proforma_invoices
       SET status = status_before_ordered, status_before_ordered = ''
     WHERE order_id = ? AND status = 'in_production' AND status_before_ordered <> ''`
  ).run(orderId);
}

/* ------------------------------------------------------------------ */
/* What a conversion locks                                             */
/* ------------------------------------------------------------------ */

export interface LockedBy {
  /** What to call the document that did the locking, e.g. "proforma invoice". */
  kind: string;
  id: number;
  number: string;
}

/** The proforma raised from this quotation, if there is one. */
export function quotationLockedBy(quotationId: number): LockedBy | null {
  const row = db
    .prepare('SELECT id, number FROM proforma_invoices WHERE quotation_id = ? ORDER BY id LIMIT 1')
    .get(quotationId) as { id: number; number: string } | undefined;
  return row ? { kind: 'proforma invoice', id: row.id, number: row.number } : null;
}

/**
 * The order booked from this proforma, if there is one.
 *
 * Read off the proforma's own `order_id` rather than by searching orders: an
 * order has no `pi_id`, so this column *is* the link — the one
 * `dispatchProgress()` walks.
 */
export function proformaLockedBy(piId: number): LockedBy | null {
  const row = db
    .prepare(
      `SELECT o.id, o.number FROM proforma_invoices p
       JOIN orders o ON o.id = p.order_id
       WHERE p.id = ?`
    )
    .get(piId) as { id: number; number: string } | undefined;
  return row ? { kind: 'order', id: row.id, number: row.number } : null;
}

/**
 * Refuse raising a *second* proforma from a quotation that already has one.
 *
 * The other half of locking, and it needs saying separately: `lockError`
 * guards changes to the quotation, and raising another proforma changes
 * nothing about it — it just writes a second row naming it. So nothing stopped
 * it, and the form went on offering **→ Create Proforma** on a quotation
 * already marked converted and read-only.
 *
 * Two proformas both claiming to be the one raised from a quotation makes
 * "which document came from this quote" unanswerable — the same reason
 * `POST /proformas/:id/duplicate` refuses to carry `quotation_id` across, and
 * the reason `quotationLockedBy` can take the first row and be right. It is
 * also why the proforma → order side has always checked `order_id IS NULL`
 * before claiming a proforma.
 *
 * The answer is a **409 naming the proforma that already exists**, rather than
 * the order side's quieter "don't claim it": the caller asked to convert *this*
 * quotation, and an unlinked proforma is a worse outcome than being told why
 * not. A second offer to the same customer is `Duplicate`, which is what that
 * button is for.
 */
export function alreadyConvertedError(quotationId: number | null | undefined): string | null {
  if (!quotationId) return null;
  const by = quotationLockedBy(Number(quotationId));
  if (!by) return null;
  return `Proforma ${by.number} has already been raised from this quotation. `
    + `Open that proforma, or use Duplicate to start a fresh quotation from this one.`;
}

/**
 * Refuse booking a *second* order from a proforma that already has one.
 *
 * The counterpart of `alreadyConvertedError`, and it was failing more quietly.
 * `POST /orders` claims a proforma only when `order_id IS NULL` — right, since
 * re-pointing it would orphan the first order's dispatch figures — but the
 * order was still **created**, just with nothing linking it back. So a second
 * booking looked like it worked, and left an order outside the chain:
 * `dispatchProgress()` cannot see it, the proforma still shows the first
 * order, and the advance is allocated against invoices raised from a document
 * this order does not know about.
 *
 * Refusing says what the silence did not. A genuine second order for the same
 * buyer starts from `Duplicate` on the proforma, which deliberately drops
 * `order_id` for exactly this reason.
 */
export function alreadyOrderedError(piId: number | null | undefined): string | null {
  if (!piId) return null;
  const by = proformaLockedBy(Number(piId));
  if (!by) return null;
  return `Order ${by.number} has already been booked from this proforma. `
    + `Open that order, or use Duplicate to raise a fresh proforma from this one.`;
}

/* ------------------------------------------------------------------ */
/* Pointing an order at the proforma it was raised from                */
/* ------------------------------------------------------------------ */

/** The order half of a link, as the route has already read it. */
export interface LinkOrderRow { id: number; number: string; customer_id: number }
/** The proforma half. `order_id` is the back-pointer the link lives on. */
export interface LinkProformaRow {
  id: number; number: string; customer_id: number; order_id: number | null;
}

/** The proforma already naming this order, if there is one. */
export function orderProforma(orderId: number): LockedBy | null {
  const row = db
    .prepare('SELECT id, number FROM proforma_invoices WHERE order_id = ? ORDER BY id LIMIT 1')
    .get(orderId) as { id: number; number: string } | undefined;
  return row ? { kind: 'proforma invoice', id: row.id, number: row.number } : null;
}

/**
 * Attach a proforma to an order that was not booked from it (2026-11-24, the
 * client looking at a Work Orders list where ten of twelve orders named a
 * sales order rather than a proforma: *"Let me link one by hand"*).
 *
 * The link is written on `POST /orders` and nowhere else, so it exists only
 * where somebody pressed **Book Sales Order** on the proforma itself — an
 * order typed straight in, and the whole imported backlog, has none. That is
 * not a gap in the record so much as a gap in how the record was made, and
 * until now there was no way to close it: the comment on the order form's own
 * *Ref. Proforma* field said in as many words that attaching one is done by
 * booking and there is nothing to edit there.
 *
 * **It is the same act as booking, performed later**, so it is held to the
 * same three rules rather than to a looser set of its own — a second door to
 * one column that asked less of the caller is how the stricter door comes to
 * be the one nobody uses. Most specific first.
 */
export function proformaLinkError(order: LinkOrderRow, pi: LinkProformaRow): string | null {
  // The chain runs through one buyer, and everything derived along it — the
  // advance, the invoices reachable from the order, the dispatch figures — is
  // nonsense the moment two customers meet in the middle. `linkError`'s rule.
  if (Number(pi.customer_id) !== Number(order.customer_id)) {
    return `Proforma ${pi.number} was raised for a different customer, so it cannot be attached `
      + `to ${order.number}.`;
  }
  // A proforma is booked once. Re-pointing one would silently orphan the first
  // order's dispatch figures — `alreadyOrderedError`'s own sentence, asked
  // rather than restated, so the two doors refuse in the same words.
  const taken = alreadyOrderedError(pi.id);
  if (taken) return taken;
  // And an order carries one. Two proformas naming one order is the shape that
  // doubles a job row on the Work Orders list and makes *which proforma covers
  // this order* unanswerable.
  const already = orderProforma(order.id);
  if (already) {
    return `${order.number} is already attached to proforma ${already.number}. `
      + `Detach that one first if this is the wrong proforma.`;
  }
  return null;
}

/**
 * Take the link off again.
 *
 * It has to be possible: a proforma attached by mistake freezes that document
 * and moves its status, and a correction nobody can make is the
 * trap-with-no-way-out this codebase has built exactly once. Deleting the
 * order has always done this (see the delete route, which calls
 * `syncProformaUnordered` and then releases the back-pointer); this is that
 * half on its own.
 *
 * One refusal, and it mirrors the order's own delete guard: a **commercial
 * invoice** raised against that proforma reaches this order *through* the
 * link, so severing it would quietly change what the order reports as billed
 * and dispatched. `dispatchProgress()` walks exactly that path.
 */
export function proformaUnlinkError(order: LinkOrderRow, pi: LinkProformaRow): string | null {
  if (Number(pi.order_id) !== Number(order.id)) {
    return `Proforma ${pi.number} is not attached to ${order.number}.`;
  }
  const inv = db
    .prepare('SELECT number FROM commercial_invoices WHERE pi_id = ? ORDER BY id LIMIT 1')
    .get(pi.id) as { number: string } | undefined;
  if (inv) {
    return `Invoice ${inv.number} was raised from proforma ${pi.number}, and it reaches `
      + `${order.number} through this link. Delete that invoice first.`;
  }
  return null;
}

/**
 * Refuse a change to a document that has already been converted.
 *
 * Returns a message naming what locked it and how to undo that, or null when
 * the change is allowed. Callers answer **409**, not 403: it is a conflict
 * with what already exists downstream, the same code `exportChangeError` uses.
 *
 * This guards the document's *content* — its header, its line items, its
 * status, a revision, an approval decision. It deliberately does **not** guard
 * the things that carry on happening after conversion: a payment is banked
 * against the proforma after the order is booked, which is the normal case and
 * the whole point of an advance; internal notes are the team's own record and
 * have their own endpoint for exactly this reason; and duplicating, following
 * up or printing change nothing.
 */
export function lockError(
  table: 'quotations' | 'proforma_invoices',
  id: number,
  action = 'edited'
): string | null {
  const by = table === 'quotations' ? quotationLockedBy(id) : proformaLockedBy(id);
  if (!by) return null;
  const self = table === 'quotations' ? 'quotation' : 'proforma';
  return `This ${self} was converted into ${by.kind} ${by.number}, so it cannot be ${action}. `
    + `Delete that ${by.kind} first if it really has to change.`;
}

/** One commercial invoice billing a line, for a screen that wants to name it. */
export interface InvoiceRef {
  id: number;
  number: string;
}

/**
 * **Which commercial invoices bill each line of these orders**, keyed
 * `${order_id}:${line}`.
 *
 * Asked once for a whole queue rather than per row — the N+1 this codebase
 * keeps bounding — and it is the chain's own two rules rather than a third
 * reading of them:
 *
 * - **Which order an invoice bills**: its own `order_id`, else backwards
 *   through its proforma's back-pointer, the walk `dispatchProgress()` owns.
 *   A **UNION of the two arms**, not a COALESCE, because an invoice whose two
 *   links disagree really does bill both, and `UNION` (not ALL) collapses the
 *   ordinary case where they agree. The same shape `billed_lines` uses in
 *   `orderLines.ts`, and for the same reason.
 * - **Which line of it**: by position. An invoice line at position *i* bills
 *   the order line at position *i*, counted over **all** lines so a charge
 *   keeps its slot and the goods after it still line up.
 *
 * Status is deliberately not filtered: a draft invoice is still an invoice
 * somebody raised, and a screen asking *what paperwork is waiting on this* is
 * worse off not knowing about it.
 */
export function invoicesByLine(orderIds: number[]): Map<string, InvoiceRef[]> {
  const out = new Map<string, InvoiceRef[]>();
  if (!orderIds.length) return out;
  const marks = orderIds.map(() => '?').join(',');
  const rows = db.prepare(
    `WITH inv_order AS (
       SELECT id, order_id FROM commercial_invoices WHERE order_id IN (${marks})
       UNION
       SELECT ci.id, pi.order_id
         FROM commercial_invoices ci
         JOIN proforma_invoices pi ON pi.id = ci.pi_id
        WHERE pi.order_id IN (${marks})
     ),
     inv_lines AS (
       SELECT ii.invoice_id,
              ROW_NUMBER() OVER (PARTITION BY ii.invoice_id ORDER BY ii.sort_order, ii.id) - 1 AS pos
         FROM invoice_items ii
     )
     SELECT DISTINCT io.order_id, il.pos AS line, ci.id, ci.number
       FROM inv_lines il
       JOIN inv_order io ON io.id = il.invoice_id
       JOIN commercial_invoices ci ON ci.id = il.invoice_id
      ORDER BY ci.date, ci.id`
  ).all(...orderIds, ...orderIds) as
    { order_id: number; line: number; id: number; number: string }[];
  for (const r of rows) {
    const key = `${r.order_id}:${r.line}`;
    const list = out.get(key) ?? [];
    list.push({ id: Number(r.id), number: String(r.number ?? '') });
    out.set(key, list);
  }
  return out;
}
