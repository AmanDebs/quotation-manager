import { db } from '../db/connection.js';
import { PIECES_ORDERED_SQL, round2 } from './totals.js';
import { returnedQtyByLine } from './creditNotes.js';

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

/* ------------------------------------------------------------------ */
/* WHICH ORDER LINE AN INVOICE LINE BILLS                              */
/* ------------------------------------------------------------------ */

/**
 * **Which order line this invoice line bills** — the one rule, in its two
 * spellings.
 *
 * The chain has always matched an invoice line to an order line **by
 * position**: line *i* of the invoice bills line *i* of the order, counted
 * over all lines so a charge keeps its slot and the goods after it still line
 * up. That is exactly right while an invoice bills the whole order, and it
 * stops being right the moment one bills a shipment: an invoice carrying order
 * lines 2 and 3 puts them at positions 0 and 1, so the position rule credits
 * them to lines 0 and 1 — a plausible-looking figure that is wrong on the
 * order book's Billed column, the Balance, *Completed*, and which invoice
 * bills a line.
 *
 * So a line may now **state** the order line it bills (`invoice_items.order_line`,
 * 2026-12-29), the way `despatch_items.order_line` and `work_orders.order_line`
 * already do — a trip and a job each carry only some of an order's lines, and
 * each says which. The invoice was the one document in the chain still
 * inferring it.
 *
 * **A line stating nothing bills its own position**, which is every invoice
 * line on file: the fallback is what makes the column additive, so nothing
 * already billed changes its figures. Only a line a part-shipment prefill
 * wrote states one.
 *
 * Written here, beside the *which order* rule it sits with, and imported by
 * all four readers (`dispatchProgress`, `billed_lines`, `invoicesByLine` and
 * the variance check) rather than restated in each. The SQL twin is the
 * `RESULT_FAILED_SQL` exception and is paid for the same way — the paged
 * readers cannot derive it after the fetch, and `splitInvoice.test.ts` runs
 * both over the same rows and asserts they answer identically.
 */
export const invoiceOrderLine = (it: { order_line?: number | null }, pos: number): number =>
  it.order_line == null ? pos : Number(it.order_line);

/**
 * `invoiceOrderLine` in SQL, for the two readers that are paged or grouped.
 *
 * `alias` is the `invoice_items` alias; the window function is the same
 * `ROW_NUMBER()` the callers already used, so a line stating nothing lands on
 * exactly the position it landed on before. Valid only in a SELECT list — a
 * window function cannot appear in a WHERE or a GROUP BY — which is why both
 * callers already wrap it in a subquery.
 */
export const INVOICE_ORDER_LINE_SQL = (alias: string) =>
  `COALESCE(${alias}.order_line,`
  + ` ROW_NUMBER() OVER (PARTITION BY ${alias}.invoice_id ORDER BY ${alias}.sort_order, ${alias}.id) - 1)`;

/**
 * **What the invoices on this order have billed, per order line, in pieces.**
 *
 * The `billed_lines` CTE in `orderLines.ts` asked of one order, and written
 * here so the two readers that are not the order book — the part-shipment
 * prefill and the `ci_overbilled` warning — read the chain's own figure rather
 * than each deriving it. In pieces, like `ordered` and `sent` beside it on
 * that view: an invoice line is billed in its own basis (3,245 per 1000), and
 * summing that against a piece count read a fully billed line as 0.1% shipped
 * (2026-09-16).
 *
 * `exceptInvoiceId` is the `exceptDespatchId` / `exceptNoteId` rule: a document
 * asking what is left must not count **itself**, or re-saving an unchanged
 * invoice would read as billing the line twice.
 *
 * A **charge line** is excluded: it bills money and no goods, so it has no
 * order line to consume. Status is not filtered — a draft invoice is still an
 * invoice somebody raised, and is exactly the one somebody is about to raise
 * another beside.
 */
export function billedPiecesByOrderLine(
  orderId: number,
  exceptInvoiceId: number | null = null
): Map<number, number> {
  const rows = db.prepare(
    `WITH inv_order AS (
       SELECT id, order_id FROM commercial_invoices WHERE order_id = ?
       UNION
       SELECT ci.id, pi.order_id
         FROM commercial_invoices ci
         JOIN proforma_invoices pi ON pi.id = ci.pi_id
        WHERE pi.order_id = ?
     )
     SELECT il.line, SUM(il.pcs) AS pcs
       FROM (
         SELECT ii.invoice_id,
                ${INVOICE_ORDER_LINE_SQL('ii')} AS line,
                ${PIECES_ORDERED_SQL('ii')} AS pcs
           FROM invoice_items ii
          WHERE ii.is_charge = 0
       ) il
       JOIN inv_order io ON io.id = il.invoice_id
      WHERE il.invoice_id <> COALESCE(?, -1)
      GROUP BY il.line`
  ).all(orderId, orderId, exceptInvoiceId) as { line: number; pcs: number }[];
  return new Map(rows.map((r) => [Number(r.line), Number(r.pcs) || 0]));
}

/**
 * An invoice's own `position -> order line` map, for translating a figure that
 * is keyed on the invoice's positions.
 *
 * `returnedQtyByLine` is the caller that needs it: a credit note credits an
 * **invoice** line, so its positions are the invoice's own, and subtracting
 * them straight off the order lines was right only while the two agreed.
 */
export function invoiceLineMap(invoiceId: number): Map<number, number> {
  const rows = db.prepare(
    'SELECT order_line FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id'
  ).all(invoiceId) as { order_line: number | null }[];
  return new Map(rows.map((r, i) => [i, invoiceOrderLine(r, i)]));
}

/* ------------------------------------------------------------------ */
/* THE HEADER AN ORDER HANDS FORWARD                                   */
/* ------------------------------------------------------------------ */

/**
 * Everything a document raised from a sales order inherits from it, bar the
 * lines.
 *
 * Extracted (2026-12-29) when the invoice gained a second way in — raised from
 * the **dispatch** that carried the goods rather than from the order as a
 * whole. Both routes need the identical header, and a second copy is how the
 * two come to prefill different bank accounts or different ports; the two
 * differ in their *lines* and in nothing else.
 *
 * Two rules it carries, both older than this function:
 *
 * - **The proforma this order was booked from**, resolved backwards through
 *   `proforma_invoices.order_id` because an order has no `pi_id`. Meaningless
 *   to a proforma — `headerValues` drops it — and load-bearing on an invoice:
 *   one with a null `pi_id` is allocated none of the advance taken against
 *   that proforma (`services/receivables.ts` spreads it across the invoices
 *   raised from that PI) and skips the 10% quantity-variance check, which is
 *   gated on the same column. Earliest first, since the link lives on the
 *   proforma's own column.
 * - **The order's field wins where it has one**, being the later document; the
 *   proforma fills the blank; the customer record is the last resort for the
 *   parties (2026-09-16, the client with a new invoice: *"there are some
 *   details that I filled before, it should be pre filled"*). The order
 *   carries only part of the header — no port of loading, no bank account, no
 *   method of dispatch — so without this the invoice asked a second time.
 */
export function orderHandoffHeader(o: Record<string, unknown>): Record<string, unknown> {
  const oid = Number(o.id);
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(o.customer_id)) as Record<string, unknown>;
  const isExport = Number(o.is_export) === 1;
  const linkedPi = db
    .prepare('SELECT * FROM proforma_invoices WHERE order_id = ? ORDER BY id LIMIT 1')
    .get(oid) as Record<string, unknown> | undefined;
  const pi = linkedPi ?? {};
  const first = (...vals: unknown[]) => String(vals.find((v) => String(v ?? '').trim()) ?? '');
  return {
    order_id: oid,
    pi_id: linkedPi?.id ?? null,
    quotation_id: o.quotation_id,
    customer_id: o.customer_id,
    company_id: o.company_id,
    currency: o.currency,
    tax_type: o.tax_type,
    is_export: isExport ? 1 : 0,
    payment_terms: first(o.payment_terms, pi.payment_terms),
    inco_terms: first(o.inco_terms, pi.inco_terms),
    container_count: first(o.container_count, pi.container_count),
    freight: o.freight,
    insurance: o.insurance,
    // The order's own, which already carries the proforma's by the same rule.
    discount_pct: o.discount_pct ?? 0,
    discount_flat: o.discount_flat ?? 0,
    po_number: o.po_number,
    po_date: o.po_date,
    port_of_loading: first(pi.port_of_loading),
    port_of_discharge: first(o.port_of_discharge, pi.port_of_discharge, o.destination),
    final_destination: first(pi.final_destination, o.destination),
    method_of_despatch: first(o.transport, pi.method_of_despatch),
    prepared_by: first(o.spoc, pi.prepared_by),
    bank_account: first(pi.bank_account),
    hs_code: first(pi.hs_code),
    lead_time: first(pi.lead_time),
    consignee: first(pi.consignee, customer.consignee),
    notify_party: first(pi.notify_party, customer.notify_party),
    notify_party_2: first(pi.notify_party_2, customer.notify_party_2),
    ship_to_name: first(pi.ship_to_name),
    ship_to_gstin: first(pi.ship_to_gstin),
    country_of_origin: first(pi.country_of_origin, isExport ? 'India' : ''),
    quantity_tolerance: first(pi.quantity_tolerance, isExport ? '(±) 10% in value and quantity' : ''),
    column_config: JSON.parse(String(o.column_config || '{}')),
  };
}

/**
 * How much of this order has actually shipped.
 *
 * **Lives here rather than in `routes/orders.ts`** (moved 2026-12-29): it is
 * the chain's own derivation, it reads the two rules this file owns — which
 * order an invoice bills, and which line of it — and a route is where a rule
 * goes to become untestable. Three call sites on the order book, and now a
 * test that holds it against `billed_lines`, the SQL spelling of the same
 * walk.
 *
 * Derived, never stored — the same rule the packing list and invoice balance
 * use. Walks every commercial invoice reachable from the order (linked
 * directly, or through a proforma raised from it) and sums its lines onto the
 * order lines they bill, which is `invoiceOrderLine`: the order line a line
 * **states**, else its own position, as the carry-forward chain builds them.
 */
export function dispatchProgress(orderId: number, items: { qty: number | null; unit_price: number }[]) {
  const invoices = db.prepare(
    `SELECT id FROM commercial_invoices
     WHERE order_id = ?
        OR pi_id IN (SELECT id FROM proforma_invoices WHERE order_id = ?)`
  ).all(orderId, orderId) as { id: number }[];

  const dispatched = items.map(() => 0);
  for (const inv of invoices) {
    const invItems = db.prepare(
      'SELECT qty, order_line FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id'
    ).all(inv.id) as { qty: number | null; order_line: number | null }[];
    /*
     * This invoice's own `position -> order line` map, built once: the sum
     * below needs it, and so does the return translation under it. An invoice
     * billing one shipment carries only some of the order's lines, so its
     * positions are not the order's — see `invoiceOrderLine`.
     */
    const lineOf = invItems.map((it, i) => invoiceOrderLine(it, i));
    invItems.forEach((it, i) => {
      const line = lineOf[i];
      if (line < dispatched.length && it.qty != null) dispatched[line] += it.qty;
    });
    /*
     * ...less anything that came back. A **return** credit note takes its
     * quantities off the line it credits, so a line returned in full reads as
     * open again on the Billed figure. (Until 2026-09-20 the order's
     * *Completed* read this walk too; it reads the dispatch record now, and a
     * return does not re-open it.)
     *
     * **Translated through `lineOf`**, which is the half that is easy to miss:
     * a credit note credits an *invoice* line, so `returnedQtyByLine` keys on
     * the invoice's own positions. Subtracting those straight off the order
     * lines was right only while the two agreed, and on a part invoice it
     * would take the goods off whichever line happened to sit at that
     * position.
     *
     * An **adjustment** is excluded inside `returnedQtyByLine` rather than
     * here: it credits money against a line without anything moving, and
     * counting it would re-open the line for goods still with the buyer.
     */
    for (const [i, qty] of returnedQtyByLine(inv.id)) {
      const line = i < lineOf.length ? lineOf[i] : i;
      if (line < dispatched.length) dispatched[line] -= qty;
    }
  }

  const perLine = items.map((it, i) => {
    // Floored: `returnLimitError` caps a return at what the line was billed,
    // but an invoice edited downwards afterwards could still leave the
    // subtraction below zero, and "minus 400 pieces dispatched" is true of
    // nothing.
    const done = round2(Math.max(0, dispatched[i]));
    const ordered = it.qty ?? 0;
    return {
      qty_dispatched: done,
      qty_pending: round2(Math.max(0, ordered - done)),
      dispatched_value: round2(done * it.unit_price),
    };
  });

  const orderedValue = round2(items.reduce((s, it) => s + (it.qty ?? 0) * it.unit_price, 0));
  const dispatchedValue = round2(perLine.reduce((s, l) => s + l.dispatched_value, 0));
  return {
    perLine,
    invoiceCount: invoices.length,
    dispatched_value: dispatchedValue,
    pending_value: round2(Math.max(0, orderedValue - dispatchedValue)),
    fully_dispatched: items.length > 0 && perLine.every((l, i) => (items[i].qty ?? 0) > 0 && l.qty_pending === 0),
    any_dispatched: perLine.some((l) => l.qty_dispatched > 0),
  };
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
 * - **Which line of it**: `INVOICE_ORDER_LINE_SQL` above — the line it states,
 *   else its own position.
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
       SELECT ii.invoice_id, ${INVOICE_ORDER_LINE_SQL('ii')} AS pos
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
