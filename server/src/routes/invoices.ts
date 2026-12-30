import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import { nextNumber, exportChangeError, numberInUseError } from '../services/numbering.js';
import { packedLimitError, packedRowsByList, billedLinesOf, type PackedSet } from '../services/packing.js';
import { exportOnlyInvoice } from '../services/permissions.js';
import { clampDiscountFlat, clampDiscountPct, computeTotals, round2, piecesOrdered, piecesPerBillingUnitOf, type LineItemInput } from '../services/totals.js';
import { allows, type AuthedRequest } from '../middleware/auth.js';
import { scopeClause, canAccessCustomer, linkError, customerChangeError, raiseForError } from '../middleware/scope.js';
import { resolveCompanyId, foreignBankError } from '../services/companies.js';
import { syncOrderStatus } from '../services/orderStatus.js';
import { submit, decide, resetApprovalOnEdit, blockUnapprovedTransition , mayApprove } from '../services/approval.js';
import { incompleteError, checkDocument } from '../services/documentChecks.js';
import { invoiceReceivable } from '../services/receivables.js';
import { invoiceOrderLine, orderHandoffHeader, billedPiecesByOrderLine } from '../services/documentChain.js';
import { coasForInvoice } from '../services/batch.js';
import { syncInvoiceStatus, syncInvoicesForProforma } from '../services/invoiceStatus.js';
import { listBody } from '../services/pagination.js';
import { searchClause } from '../services/search.js';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import {
  columnWhere, readColumnFilters, facetOver, isColumnOf, type ColumnSpecs,
} from '../services/columnFilters.js';

/**
 * Bring the paid/unpaid status back into line after anything that moves money.
 *
 * The invoice itself, plus every sibling raised from the same proforma: they
 * share one advance pool, allocated earliest-invoice-first, so changing this
 * invoice's total — or adding it, or deleting it — can settle or un-settle a
 * different one that was never touched.
 */
function syncMoneyStatus(invoiceId: number | null, ...piIds: (number | null | undefined)[]) {
  if (invoiceId) syncInvoiceStatus(invoiceId);
  for (const piId of new Set(piIds.filter((p): p is number => !!p))) syncInvoicesForProforma(piId);
}

/**
 * Every order an invoice bills against — its own `order_id`, or the one its
 * proforma carries. Both the current links and any it is moving away from, so
 * that re-pointing an invoice re-opens the order it used to close.
 */
function orderIdsBehind(invoiceId: number | null, ...links: (number | null | undefined)[]): number[] {
  const ids = new Set<number>();
  if (invoiceId) {
    const row = db.prepare(
      `SELECT COALESCE(order_id, (SELECT order_id FROM proforma_invoices WHERE id = pi_id)) AS o
       FROM commercial_invoices WHERE id = ?`
    ).get(invoiceId) as { o: number | null } | undefined;
    if (row?.o) ids.add(row.o);
  }
  for (const link of links) {
    if (!link) continue;
    ids.add(link);
    const viaPi = db.prepare('SELECT order_id FROM proforma_invoices WHERE id = ?').get(link) as
      { order_id: number | null } | undefined;
    if (viaPi?.order_id) ids.add(viaPi.order_id);
  }
  // A proforma id is not an order id; keep only rows that are actually orders.
  return [...ids].filter((id) =>
    !!db.prepare('SELECT id FROM orders WHERE id = ?').get(id));
}

export const invoicesRouter = Router();

const listSql = `
  SELECT i.*, c.name AS customer_name, c.country AS customer_country, p.number AS pi_number,
         -- The buyer's PO as the linked proforma states it, so the form can
         -- show what will print while its own box stays empty. Deliberately
         -- not folded in with i.po_ref: the two are the typed answer and the
         -- derived one, and a placeholder has to be the derived one.
         p.po_number AS pi_po_number,
         co.company_name AS company_name,
         u.name AS created_by_name, a.name AS approved_by_name
  FROM commercial_invoices i
  JOIN customers c ON c.id = i.customer_id
  -- LEFT, not JOIN: a document must still list if its company row is gone.
  LEFT JOIN companies co ON co.id = i.company_id
  LEFT JOIN proforma_invoices p ON p.id = i.pi_id
  LEFT JOIN users u ON u.id = i.created_by
  LEFT JOIN users a ON a.id = i.approved_by`;

/**
 * `req` is optional only so a caller that has none omits the despatch block
 * rather than leaking it — the safe direction. Every caller here does pass it.
 */
function getFull(id: number, req?: AuthedRequest) {
  const inv = db.prepare(`${listSql} WHERE i.id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!inv) return undefined;
  inv.items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id').all(id);
  inv.column_config = JSON.parse(String(inv.column_config || '{}'));
  // See the quotation's own getFull: shown on the form, not sprung on Submit.
  inv.checks = checkDocument('commercial_invoices', id);
  /*
   * The credit notes raised against this invoice, every one whatever its
   * approval, so the page can say why the balance moved — and why a draft one
   * has not moved it yet. What they *amount* to is `money.credited` below,
   * asked of `receivables.ts`, which counts only the approved.
   */
  inv.credit_notes = db.prepare(
    `SELECT n.id, n.number, n.date, n.kind, n.reason, n.grand_total, n.approval_status
       FROM credit_notes n WHERE n.invoice_id = ? ORDER BY n.date, n.id`
  ).all(id);
  /*
   * The trips billed under this invoice. You could always see the invoice from
   * a despatch; this is the other direction, which only the delete guard used
   * to know about.
   *
   * **Absent, not empty, for a caller who may not read despatches** — the rule
   * `customerSummary` states. Sales holds `invoice: view` and `dispatch: none`,
   * so an invoice page mounted on the invoice function must not carry the
   * despatch register through the back door. Decided here rather than on the
   * client, because a copy of the access table on the client is a second policy
   * and it drifts.
   *
   * This is a *record of which trip was billed under which document*, not a
   * second opinion about progress: `dispatchProgress()` still walks the
   * invoices to the order and never touches this table.
   */
  if (req && allows(req, 'dispatch')) {
    inv.despatches = db.prepare(
      `SELECT d.id, d.date, d.destination, d.cn_no, d.vehicle_no, d.bl_no, d.container_no,
              d.etd, d.eta, d.docs_status, d.docs_method,
              o.id AS order_id, o.number AS order_number,
              l.name AS location_name, t.name AS transporter_name,
              COALESCE((SELECT SUM(di.qty) FROM despatch_items di WHERE di.despatch_id = d.id), 0) AS pieces,
              COALESCE((SELECT SUM(di.packs) FROM despatch_items di WHERE di.despatch_id = d.id), 0) AS boxes
         FROM despatches d
         JOIN orders o ON o.id = d.order_id
         LEFT JOIN locations l ON l.id = d.location_id
         LEFT JOIN transporters t ON t.id = d.transporter_id
        WHERE d.invoice_id = ?
        ORDER BY d.date, d.id`
    ).all(id);
  }
  /*
   * The certificates covering the goods this invoice bills (2026-12-30), so
   * the page can offer the paper that travels with them.
   *
   * **Gated on `qc`, deliberately not on `dispatch`** — the block above is the
   * despatch register read backwards and is rightly kept from Sales, where a
   * certificate is the quality desk's document and `/api/pdf/coa/:id` carries
   * `fn: 'qc'` itself. Gating this on `dispatch` would hide it from exactly
   * the people who send the invoice out. Absent, not empty, for a caller
   * without the cell, so the client draws no button rather than one that can
   * only answer 404.
   */
  if (req && allows(req, 'qc')) inv.coas = coasForInvoice(id);
  /**
   * Quantity variance against the source proforma — the 10% clause — computed
   * here for the client to show.
   *
   * **Matched by the order line each invoice line bills** (`invoiceOrderLine`),
   * which is the line it states, else its own position — the index-matching
   * rule the whole chain uses:
   * `syncPackingList()` rewrites packing rows by index, `dispatchProgress()`
   * sums invoice lines by index, and `orderLines.ts` reproduces the same rule
   * in SQL. This used to match on `description` instead, which meant editing
   * the wording on an invoice line silently emptied its variance row — the
   * report came back clean because nothing matched, which is the worst way for
   * a check to fail.
   *
   * Positions are **not** compacted before matching. A charge line keeps its
   * slot so the goods after it still line up, exactly as the packing list
   * keeps a charge row it never prints; charges are skipped when reporting
   * instead, since a percentage variance on freight means nothing.
   *
   * `pi_description` rides along so the screen can say when the two lines at
   * one position are not describing the same thing — index matching is an
   * assumption, and this is where it would show.
   *
   * Reading an **order** line number into `pi_items` is sound for the same
   * reason: the order is prefilled from the proforma, so the two documents'
   * positions are the same by construction, which is what this check has
   * assumed since it was written. On a part invoice it is strictly better — a
   * line billing order line 3 is compared against proforma line 3 rather than
   * against whatever sat where it happens to appear.
   */
  if (inv.pi_id) {
    const piItems = db.prepare(
      'SELECT description, qty, is_charge FROM pi_items WHERE pi_id = ? ORDER BY sort_order, id'
    ).all(Number(inv.pi_id)) as { description: string; qty: number | null; is_charge: number }[];

    inv.variance = (inv.items as { description: string; qty: number | null; is_charge: number; order_line: number | null }[])
      .map((it, i) => ({ it, pi: piItems[invoiceOrderLine(it, i)] }))
      .filter(({ it, pi }) =>
        // An invoice line past the end of the proforma has nothing to compare
        // against; so does one where either side is a charge.
        !!pi && !it.is_charge && !pi.is_charge
        && it.qty != null && pi.qty != null && pi.qty !== 0)
      .map(({ it, pi }) => {
        const pct = ((it.qty! - pi.qty!) / pi.qty!) * 100;
        return {
          description: it.description,
          pi_description: pi.description,
          pi_qty: pi.qty,
          invoice_qty: it.qty,
          variance_pct: Math.round(pct * 100) / 100,
        };
      })
      .filter((v) => v.variance_pct !== 0);
  }
  // Payments: recorded directly on this invoice, plus this invoice's share of any
  // advance taken on the source PI (see services/receivables.ts).
  const money = invoiceReceivable(id);
  inv.payments = money.payments;
  inv.amount_received = money.amount_received;
  inv.balance_due = money.balance_due;
  // What approved credit notes have taken off the bill — beside what was
  // received, never inside it: a credit is not money that arrived.
  inv.credited = money.credited;
  inv.advance_applied = money.advance_applied;
  // Money against this invoice or its proforma in another currency, credited to
  // nothing. Carried so the page can say so rather than silently under-reporting.
  inv.currency_mismatch = money.currency_mismatch;

  /*
   * The packing lists travel with the invoice everywhere — **one per
   * container** since 2026-12-01, where there was exactly one until then, so
   * this is a list rather than an object and the compiler names every reader.
   * Ordered by id, which is the order the containers were added and therefore
   * the order their numbers were drawn in.
   */
  const pls = db.prepare('SELECT * FROM packing_lists WHERE invoice_id = ? ORDER BY id').all(id) as Record<string, unknown>[];
  inv.packing_lists = pls.map((pl) => {
    const plItems = db.prepare('SELECT * FROM packing_list_items WHERE packing_list_id = ? ORDER BY sort_order, id').all(Number(pl.id)) as
      { gross_weight: number; net_weight: number }[];
    return {
      ...pl,
      column_config: JSON.parse(String(pl.column_config || '{}')),
      items: plItems,
      total_gross: round2(plItems.reduce((s, it) => s + (it.gross_weight || 0), 0)),
      total_net: round2(plItems.reduce((s, it) => s + (it.net_weight || 0), 0)),
    };
  });
  return inv;
}

interface PackingListInput {
  /**
   * The list this entry is. Absent means a **new container** — a number is
   * drawn from the series for it, which is the client's own choice of the
   * three numbering shapes offered (2026-12-01): each container's list is
   * independently identifiable, and the per-company unique index on `number`
   * is satisfied untouched.
   */
  id?: number;
  number?: string;
  date?: string;
  shipping_marks?: string;
  remarks?: string;
  column_config?: unknown;
  /** The container this list travelled in; mandatory on an export (2026-09-20). */
  container_no?: string;
  /** The Invoice Reference block as typed; blank prints the derived one. */
  invoice_reference?: string;
  /** How it travelled, as the customs grid states it; blank prints the invoice's method of despatch. */
  shipment_type?: string;
  items?: PackingRowInput[];
}

/** The packing values of one line; everything else on the row is the invoice's. */
interface PackingRowInput {
  /** How much of this line is in this container — see `services/packing.ts`. */
  packed_qty?: number | null;
  packages?: string; dimensions?: string; gross_weight?: number; net_weight?: number;
  custom1?: string; custom2?: string; custom3?: string;
}

/** The lists a body is asking for, or `undefined` where it says nothing about packing. */
const packingBody = (body: Record<string, unknown>): PackingListInput[] | undefined =>
  (Array.isArray(body.packing_lists) ? (body.packing_lists as PackingListInput[]) : undefined);

/**
 * A commercial invoice and its packing lists are one act of work: they
 * describe the same shipment and always travel together. The invoice owns
 * them — the first is created on first save, and every list's line items are
 * always derived from the invoice's, so the two documents can never disagree
 * about what is being shipped. Only the packing-specific values (cartons,
 * dimensions, weights, and since 2026-12-01 how much of each line is in this
 * container) come from the client.
 *
 * **One list per container** (2026-12-01, the client: *"The packing list
 * should be container wise, for example a order can go in different
 * containers, so every container will have a different packing list"*). The
 * set is the body's: a list carrying an `id` is updated, one without is a new
 * container and draws its own number, and **a list on file the body no longer
 * names is deleted** — the same contract the line items have, and what the
 * card's *remove this container* presses. The card sends the whole set.
 *
 * A save that says nothing at all about packing leaves every header exactly as
 * it is and still rewrites the lines from the invoice's, which is what keeps
 * the pair in step when the invoice's own items change.
 */
function syncPackingLists(invoiceId: number, userId: number, lists: PackingListInput[] | undefined) {
  const inv = db.prepare('SELECT * FROM commercial_invoices WHERE id = ?').get(invoiceId) as Record<string, unknown>;
  const onFile = db.prepare('SELECT * FROM packing_lists WHERE invoice_id = ? ORDER BY id').all(invoiceId) as Record<string, unknown>[];

  /*
   * Nothing said about packing: keep the lists there are, and give an invoice
   * with none its first one — the pair has worked that way since it was
   * written. An empty entry per list is what makes the header fields below
   * fall back to the stored value one by one.
   */
  const wanted: PackingListInput[] = lists ?? (onFile.length ? onFile.map((pl) => ({ id: Number(pl.id) })) : [{}]);

  const invItems = db.prepare(
    'SELECT description, hsn_code, qty, unit, is_charge FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id'
  ).all(invoiceId) as { description: string; hsn_code: string; qty: number | null; unit: string; is_charge: number }[];
  const ins = db.prepare(
    `INSERT INTO packing_list_items (packing_list_id, description, hsn_code, qty, unit, packed_qty, packages, dimensions, gross_weight, net_weight, is_charge, custom1, custom2, custom3, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const kept = new Set<number>();
  for (const want of wanted) {
    const existing = want.id ? onFile.find((pl) => Number(pl.id) === Number(want.id)) : undefined;
    let plId: number;
    if (!existing) {
      // A packing list is the invoice's other half, so it is issued by the
      // same company and numbered from that company's series.
      const plCompanyId = Number(inv.company_id) || resolveCompanyId(null, Number(inv.customer_id));
      // Dated with the invoice it belongs to, so it is numbered in that year too.
      const number = nextNumber('packing_list', { companyId: plCompanyId, date: String(want.date ?? inv.date ?? '') });
      const info = db.prepare(
        `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, shipping_marks, lot_no, remarks, container_no, invoice_reference, shipment_type, created_by, column_config)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        want.number || number,
        String(want.date ?? inv.date),
        invoiceId,
        Number(inv.customer_id),
        plCompanyId,
        String(want.shipping_marks ?? ''),
        String(inv.lot_no ?? ''),
        String(want.remarks ?? ''),
        String(want.container_no ?? '').trim(),
        String(want.invoice_reference ?? '').trim(),
        String(want.shipment_type ?? '').trim(),
        userId,
        JSON.stringify(want.column_config ?? {})
      );
      plId = Number(info.lastInsertRowid);
    } else {
      plId = Number(existing.id);
      db.prepare(
        `UPDATE packing_lists SET number = ?, date = ?, customer_id = ?, shipping_marks = ?, lot_no = ?, remarks = ?, container_no = ?, invoice_reference = ?, shipment_type = ?, column_config = ? WHERE id = ?`
      ).run(
        /*
         * **A blank keeps the issued number.** `?? existing.number` catches a
         * key the body never sent and not one sent empty — harmless only
         * while nothing could type into the box, and the client asked for
         * that box on 2026-11-03. A packing list saved with no number at all
         * is a document nobody can quote, so a cleared box falls back the way
         * the invoice's and the proforma's own numbers do.
         */
        String(want.number ?? '').trim() || String(existing.number),
        String(want.date ?? existing.date),
        Number(inv.customer_id),
        String(want.shipping_marks ?? existing.shipping_marks ?? ''),
        String(inv.lot_no ?? ''),
        String(want.remarks ?? existing.remarks ?? ''),
        String(want.container_no ?? existing.container_no ?? '').trim(),
        String(want.invoice_reference ?? existing.invoice_reference ?? '').trim(),
        // A field omitted is left alone and one sent blank clears it, which puts
        // the document back on the invoice's method of despatch -- a real answer
        // rather than a loss, so this is `??` and not the number's `|| stored`.
        String(want.shipment_type ?? existing.shipment_type ?? '').trim(),
        JSON.stringify(want.column_config ?? JSON.parse(String(existing.column_config || '{}'))),
        plId
      );
    }
    kept.add(plId);

    /*
     * The lines are rewritten from the invoice's, as they always have been.
     * What changed is the fallback: a list whose `items` the body does not
     * send keeps the packing values it already had, **by position**, rather
     * than being blanked — the `batch_ids` contract that a field omitted is
     * left alone. Before this an API save that said nothing about packing
     * wiped every weight on the list, which was unreachable from the form and
     * wrong all the same.
     */
    const prev = db.prepare('SELECT * FROM packing_list_items WHERE packing_list_id = ? ORDER BY sort_order, id').all(plId) as Record<string, unknown>[];
    db.prepare('DELETE FROM packing_list_items WHERE packing_list_id = ?').run(plId);
    invItems.forEach((it, i) => {
      const p: PackingRowInput = (want.items ? want.items[i] : (prev[i] as PackingRowInput)) ?? {};
      ins.run(plId, it.description, it.hsn_code ?? '', it.qty ?? null, it.unit ?? 'unit',
        packedValue(p.packed_qty),
        String(p.packages ?? ''), String(p.dimensions ?? ''), Number(p.gross_weight ?? 0), Number(p.net_weight ?? 0),
        it.is_charge ? 1 : 0,
        String(p.custom1 ?? ''), String(p.custom2 ?? ''), String(p.custom3 ?? ''), i);
    });
  }

  // A container the body no longer names has gone. The lines go with it; the
  // number it held is spent, as every issued number here is.
  for (const pl of onFile) {
    if (kept.has(Number(pl.id))) continue;
    db.prepare('DELETE FROM packing_list_items WHERE packing_list_id = ?').run(Number(pl.id));
    db.prepare('DELETE FROM packing_lists WHERE id = ?').run(Number(pl.id));
  }
}

/** A stated packed quantity, or NULL for silence — which is what the rule reads. */
const packedValue = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The refusal a set of containers can earn over its numbers, asked **before**
 * the transaction so nothing is half written and the sentence names the list
 * somebody has to go and look at.
 *
 * `numberInUseError` is asked per list because each carries its own number
 * now, and the body is checked against **itself** as well as against the
 * table: two new containers typed to the same number would otherwise reach
 * the unique index, which refuses them with a sentence about a document that
 * does not exist yet.
 */
function packingNumberError(req: AuthedRequest, invoiceId: number, companyId: number, lists: PackingListInput[] | undefined): string | null {
  if (!lists) return null;
  const onFile = db.prepare('SELECT id, company_id FROM packing_lists WHERE invoice_id = ?').all(invoiceId) as
    { id: number; company_id: number }[];
  const typed = lists.map((w) => String(w.number ?? '').trim()).filter(Boolean).map((n) => n.toLowerCase());
  if (new Set(typed).size !== typed.length) {
    return 'Two containers on this invoice cannot carry the same packing list number.';
  }
  for (const want of lists) {
    const row = want.id ? onFile.find((p) => Number(p.id) === Number(want.id)) : undefined;
    const taken = numberInUseError(
      req, 'packing_lists', Number(row?.company_id ?? companyId), String(want.number ?? ''), row?.id,
    );
    if (taken) return taken;
  }
  return null;
}

/**
 * The packed quantities this save intends, over every list the invoice will
 * have — the whole set, which is what `packedLimitError` is written to take.
 * A list whose `items` the body does not send keeps what is on file, exactly
 * as `syncPackingLists` does, so the guard and the writer agree about what is
 * being claimed.
 */
function packedSets(invoiceId: number, lists: PackingListInput[] | undefined): PackedSet[] {
  const onFile = packedRowsByList(invoiceId);
  if (!lists) return [...onFile.values()].map((rows) => ({ rows }));
  return lists.map((want) => ({
    rows: want.items
      ? want.items.map((it) => packedValue(it.packed_qty))
      : (want.id ? onFile.get(Number(want.id)) ?? [] : []),
  }));
}

/**
 * The order line a saved line states, cleaned.
 *
 * A non-negative whole number or nothing: anything else is a value no reader
 * could place, and writing it would quietly credit the wrong line — the same
 * refusal `uniqueIds` makes about a malformed id, read for a column.
 */
function orderLineOf(it: LineItemInput): number | null {
  if (it.order_line == null) return null;
  const n = Number(it.order_line);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function saveItems(invoiceId: number, items: LineItemInput[], taxType: 'none' | 'cgst_sgst' | 'igst', freight: number, insurance: number, currency: string, discountPct = 0, discountFlat = 0) {
  const totals = computeTotals(items, taxType, freight, insurance, currency, 0, discountPct, discountFlat);
  db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(invoiceId);
  const ins = db.prepare(
    `INSERT INTO invoice_items (invoice_id, product_id, description, hsn_code, qty, unit, unit_price, tax_pct, amount, color, packs, pcs_per_pack, total_pcs, qty_20ft, qty_40ft, is_charge, custom1, custom2, custom3, image, order_line, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  totals.items.forEach((it, i) =>
    ins.run(invoiceId, it.product_id ?? null, it.description, it.hsn_code ?? '', it.qty ?? null, it.unit ?? 'unit', it.unit_price, it.tax_pct ?? 0, it.amount,
      it.color ?? '', it.packs ?? null, it.pcs_per_pack ?? null, it.total_pcs ?? null,
      it.qty_20ft ?? null, it.qty_40ft ?? null, it.is_charge ? 1 : 0,
      it.custom1 ?? '', it.custom2 ?? '', it.custom3 ?? '', it.image ?? '',
      /*
       * Which order line this bills, where the line says. A body that says
       * nothing writes NULL, which reads as "my own position" — so every
       * invoice raised from the order, and every one already on file, behaves
       * exactly as it did. Only a part-shipment prefill states one.
       */
      orderLineOf(it), i)
  );
  db.prepare('UPDATE commercial_invoices SET discount_amount = ?, subtotal = ?, tax_total = ?, grand_total = ? WHERE id = ?').run(
    totals.discount_amount, totals.subtotal, totals.tax_total, totals.grand_total, invoiceId
  );
}

const headerFields = [
  'date', 'customer_id', 'pi_id', 'order_id', 'consignee', 'ship_to_name', 'ship_to_gstin', 'notify_party', 'currency', 'freight', 'insurance', 'discount_pct', 'discount_flat',
  'shipping_details', 'bank_account', 'inco_terms', 'payment_terms',
  'is_export', 'country_of_origin', 'port_of_loading', 'port_of_discharge', 'final_destination',
  'notify_party_2', 'method_of_despatch', 'lot_no', 'prepared_by', 'arn_ref',
  'pi_ref', 'po_ref',
  'remarks', 'tax_type',
] as const;

function headerValues(body: Record<string, unknown>, existing?: Record<string, unknown>) {
  const v = (f: string, def: unknown = '') => body[f] ?? existing?.[f] ?? def;
  return {
    date: String(v('date', new Date().toISOString().slice(0, 10))),
    customer_id: Number(v('customer_id', 0)),
    pi_id: v('pi_id', null) ? Number(v('pi_id')) : null,
    order_id: v('order_id', null) ? Number(v('order_id')) : null,
    consignee: String(v('consignee')),
    ship_to_name: String(v('ship_to_name')),
    ship_to_gstin: String(v('ship_to_gstin')),
    notify_party: String(v('notify_party')),
    currency: String(v('currency', 'INR')),
    freight: Number(v('freight', 0)),
    insurance: Number(v('insurance', 0)),
    discount_pct: clampDiscountPct(v('discount_pct', 0)),
    discount_flat: clampDiscountFlat(v('discount_flat', 0)),
    shipping_details: String(v('shipping_details')),
    bank_account: String(v('bank_account')),
    inco_terms: String(v('inco_terms')),
    payment_terms: String(v('payment_terms')),
    is_export: Number(v('is_export', 0)) ? 1 : 0,
    country_of_origin: String(v('country_of_origin')),
    port_of_loading: String(v('port_of_loading')),
    port_of_discharge: String(v('port_of_discharge')),
    final_destination: String(v('final_destination')),
    notify_party_2: String(v('notify_party_2')),
    method_of_despatch: String(v('method_of_despatch')),
    lot_no: String(v('lot_no')),
    prepared_by: String(v('prepared_by')),
    arn_ref: String(v('arn_ref')),
    // Typed references, both optional; blank falls back to the linked
    // proforma where the document prints them. See `piReference` in
    // `services/pdf.ts`.
    pi_ref: String(v('pi_ref')),
    po_ref: String(v('po_ref')),
    remarks: String(v('remarks')),
    tax_type: String(v('tax_type', 'none')) as 'none' | 'cgst_sgst' | 'igst',
  };
}

/** The list's filters, built once so the list and its export cannot drift. */
function invoiceListWhere(req: AuthedRequest): { where: string[]; params: unknown[] } {
  // Not named `q`: the alias below is a table, and on invoices `i` is too.
  const search = String(req.query.q ?? '').trim();
  const where: string[] = [];
  const params: unknown[] = [];
  const scope = scopeClause(req, 'i.customer_id');
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  // Number or customer, as on the quotations list: the two things
  // somebody has in hand when they come looking for a invoice.
  const text = searchClause(['i.number', 'c.name'], search);
  if (text.sql) { where.push(text.sql); params.push(...text.params); }
  /*
   * Status is **not** read here any more: it is the Status column's own funnel
   * (2026-10-16), under the same `?status=` key it has always used, so links
   * from elsewhere in the app still land. A second clause here would be a
   * filter the dropdown could neither see nor clear — the trap the Work Orders
   * list records when its own standalone status select went.
   */
  if (req.query.export === '1' || req.query.export === '0') { where.push('i.is_export = ?'); params.push(Number(req.query.export)); }
  // Narrow to one selling entity. Ignored when the group has just one.
  if (Number(req.query.company) > 0) { where.push('i.company_id = ?'); params.push(Number(req.query.company)); }
  if (req.query.approval) { where.push('i.approval_status = ?'); params.push(String(req.query.approval)); }
  return { where, params };
}

/*
 * What each heading can be filtered by (2026-10-16, the client: *"Add this
 * column wise filter in all reports"*). The quotation list's own entry states
 * the rule; this list's exceptions are its own.
 *
 * Six of the seven headings. *Issued By* is the company, which the select
 * above the table already narrows and which is only drawn for a group with
 * more than one entity.
 *
 * **Status is a funnel here rather than a select**, which the other two lists
 * cannot be: theirs carry a `SHOWN_BY_DEFAULT` rule a tick list has no notion
 * of, where this one was a plain single-value picker. It keeps the `?status=`
 * key through `param`, so a link carrying one value still lands — and reading
 * that spelling as this column's own is what lets the dropdown clear it.
 */
export const INVOICE_FILTERABLE = {
  number: { sql: 'number', kind: 'values' },
  date: { sql: 'date', kind: 'dates' },
  customer: { sql: 'customer_name', kind: 'values' },
  pi: { sql: 'pi_number', kind: 'values' },
  total: { sql: 'grand_total', kind: 'numbers' },
  status: { sql: 'status', kind: 'values', param: 'status' },
} as const satisfies ColumnSpecs;

/**
 * The list as one statement, filters and all — the quotation list's own shape,
 * and see its comment for why it is wrapped whether or not a funnel is set.
 */
const LIST_ORDER = 'ORDER BY date DESC, id DESC';

function invoiceListQuery(
  req: AuthedRequest,
  except?: keyof typeof INVOICE_FILTERABLE,
): { sql: string; params: unknown[] } {
  const { where, params } = invoiceListWhere(req);
  const inner = `${listSql}${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
  const cols = columnWhere(
    INVOICE_FILTERABLE,
    readColumnFilters(req.query as Record<string, unknown>, INVOICE_FILTERABLE),
    except,
  );
  return {
    sql: `SELECT * FROM (${inner}) doc${cols.sql.length ? ` WHERE ${cols.sql.join(' AND ')}` : ''}`,
    params: [...params, ...cols.params],
  };
}

invoicesRouter.get('/', (req: AuthedRequest, res) => {
  const { sql, params } = invoiceListQuery(req);
  res.json(listBody(req.query, { sql, order: LIST_ORDER, params }));
});

/**
 * The list as a spreadsheet. Declared **above** `/:id`, or Express reads
 * "export" as a document id. Whole filtered set, never a page — `page`/`limit`
 * are ignored — through the same filters as the list, scoping included.
 *
 * Unlike the list, this decorates each row with what has been received.
 * "How much has this invoice been credited" is `receivables.ts`'s question and
 * it is **asked**, never recomputed here — advances on the source proforma are
 * allocated across the invoices raised from it, and money in a currency the
 * invoice does not share is credited to nothing. That last figure rides along
 * in its own column rather than being dropped, because an advance that is
 * silently uncounted is exactly what somebody would come to a spreadsheet to
 * find.
 */
type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? '' : String(v));
const num = (v: unknown) => Number(v ?? 0);

const invoiceColumns: Column<Row>[] = [
  { header: 'Number', value: (r) => str(r.number) },
  { header: 'Date', value: (r) => str(r.date), type: 'date' },
  { header: 'Customer', value: (r) => str(r.customer_name) },
  { header: 'Country', value: (r) => str(r.customer_country) },
  { header: 'Issued by', value: (r) => str(r.company_name) },
  { header: 'From proforma', value: (r) => str(r.pi_number) },
  { header: 'Type', value: (r) => (num(r.is_export) ? 'Export' : 'Domestic') },
  { header: 'INCO', value: (r) => str(r.inco_terms) },
  { header: 'Discharge port', value: (r) => str(r.port_of_discharge) },
  { header: 'Currency', value: (r) => str(r.currency) },
  // The document's own discount, beside the subtotal it has already come off
  // (2026-11-16). Stated rather than left implicit between the lines' gross
  // and the net total, which is exactly what somebody opens a spreadsheet to
  // check.
  { header: 'Discount', value: (r) => num(r.discount_amount), type: 'money' },
  { header: 'Subtotal', value: (r) => num(r.subtotal), type: 'money' },
  { header: 'Freight', value: (r) => num(r.freight), type: 'money' },
  { header: 'Insurance', value: (r) => num(r.insurance), type: 'money' },
  { header: 'Tax', value: (r) => num(r.tax_total), type: 'money' },
  { header: 'Total', value: (r) => num(r.grand_total), type: 'money' },
  { header: 'Received', value: (r) => num(r.amount_received), type: 'money' },
  { header: 'Of which advance', value: (r) => num(r.advance_applied), type: 'money' },
  { header: 'Credited', value: (r) => num(r.credited), type: 'money' },
  { header: 'Balance due', value: (r) => num(r.balance_due), type: 'money' },
  { header: 'Unapplied (currency)', value: (r) => str(r.currency_mismatch) },
  { header: 'Status', value: (r) => str(r.status) },
  { header: 'Approval', value: (r) => str(r.approval_status) },
  { header: 'Created by', value: (r) => str(r.created_by_name) },
];

invoicesRouter.get('/export', (req: AuthedRequest, res) => {
  const { sql, params } = invoiceListQuery(req);
  const rows = db.prepare(`${sql} ${LIST_ORDER}`).all(...(params as never[])) as Row[];
  for (const inv of rows) {
    const money = invoiceReceivable(Number(inv.id));
    inv.amount_received = money.amount_received;
    inv.advance_applied = money.advance_applied;
    inv.credited = money.credited;
    inv.balance_due = money.balance_due;
    inv.currency_mismatch = money.currency_mismatch
      .map((m) => `${m.currency} ${m.amount}`)
      .join(', ');
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${attachmentName('Commercial invoices')}"`);
  res.send(buildXlsx('Commercial invoices', invoiceColumns, rows));
});

/**
 * What one column's tick list should offer, over the whole filtered list.
 * Declared **above `/:id`** like `/export` beside it, and guarded by the
 * router's own `requireFunction('invoice')` mount — see the quotation list's
 * own facet for the reasoning.
 */
invoicesRouter.get('/facet', (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isColumnOf(INVOICE_FILTERABLE, column)) {
    return res.status(400).json({ error: `Not a filterable column: ${column}` });
  }
  if (INVOICE_FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  const { sql, params } = invoiceListQuery(req, column);
  return res.json(facetOver(sql, params, INVOICE_FILTERABLE[column].sql, {
    search: String(req.query.search ?? ''),
  }));
});

/**
 * **A draft invoice for one shipment** — the trip's own lines, ready to save
 * (2026-12-29, the client: *"A proforma can have multiple commercial
 * invoice"*, and over the two shapes put to them, *one invoice per shipment*).
 *
 * An order shipped in two containers is billed once per consignment, because a
 * commercial invoice clears customs for *that* consignment. Raised from the
 * order, the only prefill there was offered every line at its **full ordered
 * quantity** with nothing netted off, so a part invoice meant cutting every
 * line down by hand — and the first one somebody raised billed the whole order
 * by accident.
 *
 * The trip is the right source because it already knows exactly what went:
 * `despatch_items` carries one row per order line shipped, with the pieces, the
 * boxes, and the `order_line` it is against. So this is a **translation, not a
 * calculation** — nothing here decides how much to bill.
 *
 * The carry-forward pattern every conversion here follows: a GET that writes
 * nothing, returning a payload the form saves normally. **Declared above
 * `/:id`**, or Express reads "prefill" as an invoice id.
 *
 * Four things worth knowing:
 *
 * - **The header is `orderHandoffHeader`**, shared with the order's own
 *   prefill rather than restated — including the backwards walk to `pi_id`,
 *   without which this invoice would be allocated none of the proforma's
 *   advance and would skip the variance check.
 * - **Each line states its `order_line`.** That is what makes a part invoice
 *   land on the right order lines at all; see `invoiceOrderLine`.
 * - **A piece basis is left to `billedQty`**: the pieces go in `total_pcs` and
 *   `qty` is left null, so the billing quantity is derived from them exactly as
 *   it is anywhere else. A weight basis has no piece count to derive from, so
 *   the trip's own figure is taken as the quantity — which is what the person
 *   recording the trip typed for that line.
 * - **A line the order no longer has is skipped**, the way the challan skips
 *   one: an order can be edited after a lorry has left, and a line with no
 *   counterpart has no price or description to bill.
 */
invoicesRouter.get('/prefill/from-despatch/:despatchId', (req: AuthedRequest, res) => {
  const did = Number(req.params.despatchId);
  const trip = db.prepare('SELECT * FROM despatches WHERE id = ?').get(did) as Record<string, unknown> | undefined;
  if (!trip) return res.status(404).json({ error: 'Dispatch not found' });
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(trip.order_id)) as Record<string, unknown> | undefined;
  // Scoped through the trip's order, like every other read that hangs off one.
  // 404 rather than 403, so an id cannot be probed for.
  if (!o || !canAccessCustomer(req, Number(o.customer_id))) return res.status(404).json({ error: 'Dispatch not found' });

  const orderItems = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id')
    .all(Number(o.id)) as Record<string, unknown>[];
  const tripItems = db.prepare('SELECT * FROM despatch_items WHERE despatch_id = ? ORDER BY sort_order, id')
    .all(did) as Record<string, unknown>[];

  /*
   * What every **other** invoice on this order has already billed, per order
   * line, in pieces — so the form can say what is left rather than keep its own
   * copy of the rule. The trip being billed is not excluded: it may already
   * have an invoice (this endpoint is also how one is re-raised), and what that
   * invoice billed is a real figure the next one has to see.
   */
  const billed = billedPiecesByOrderLine(Number(o.id));

  const items = tripItems.map((t) => {
    const line = Number(t.order_line) || 0;
    const ol = orderItems[line];
    if (!ol) return null;
    const per = piecesPerBillingUnitOf(ol as never);
    const pcs = t.qty == null ? null : Number(t.qty);
    return {
      product_id: ol.product_id, description: ol.description, hsn_code: ol.hsn_code,
      unit: ol.unit, unit_price: ol.unit_price, tax_pct: ol.tax_pct,
      color: ol.color, pcs_per_pack: ol.pcs_per_pack,
      qty_20ft: ol.qty_20ft, qty_40ft: ol.qty_40ft,
      is_charge: 0,
      // The boxes the trip itself recorded, not a figure scaled from the order:
      // what went on the lorry is counted, and the register has the count.
      packs: t.packs == null ? null : Number(t.packs),
      qty: per ? null : pcs,
      total_pcs: per ? pcs : null,
      order_line: line,
      // For the form alone — what this order line holds and what is already
      // billed of it. Not stored, and recomputed on every read.
      ordered_pcs: piecesOrdered(ol as never),
      already_billed: billed.get(line) ?? 0,
    };
  }).filter(Boolean);

  res.json({
    ...orderHandoffHeader(o),
    despatch_id: did,
    despatch_number: String(trip.challan_no || trip.cn_no || ''),
    lot_no: String(trip.bl_no || ''),
    items,
  });
});

invoicesRouter.get('/:id', (req: AuthedRequest, res) => {
  const inv = getFull(Number(req.params.id), req);
  if (!inv || !canAccessCustomer(req, Number(inv.customer_id))) return res.status(404).json({ error: 'Invoice not found' });
  res.json(inv);
});

// Prefill payload for creating a commercial invoice from a PI.
/**
 * There is no prefill from a proforma any more.
 *
 * The chain runs quotation -> proforma -> order -> commercial invoice, and an
 * invoice is raised from the **order**, which is the document that knows what
 * was actually made and shipped. Billing straight from the proforma skipped
 * that step and let one shipment be billed by two routes.
 *
 * The order route is `proformas/prefill/from-order/:orderId`, shared with the
 * proforma form. It resolves the proforma backwards through
 * `proforma_invoices.order_id` and returns its `pi_id`, so an invoice raised
 * this way still carries the link that `services/receivables.ts` allocates the
 * advance across and that gates the 10% quantity-variance check.
 */

/**
 * "Yes - Only export", from the access matrix.
 *
 * A level says how *deeply* a team may act, not on which rows, so this sits
 * beside the table rather than in it. Read on the way in for a create and off
 * the stored row for an edit: the create path sets the flag freely — only
 * `exportChangeError` stops it being retyped afterwards — so checking the
 * body alone would let a domestic invoice be raised as an export and then
 * left there.
 */
function invoiceSideError(req: AuthedRequest, isExport: unknown): string | null {
  if (!exportOnlyInvoice(req.user?.team_role)) return null;
  return Number(isExport) ? null : 'Your team can only raise and edit invoices for export shipments';
}

invoicesRouter.post('/', (req: AuthedRequest, res) => {
  const body = req.body ?? {};
  if (!body.customer_id) return res.status(400).json({ error: 'Customer is required' });
  // Domestic sales are invoiced in Tally (the client, 2026-09-16); this app
  // bills exports alone. Refused here rather than merely hidden on screen, so
  // a link typed by hand cannot raise one either. Rows already on file are
  // untouched — they list, print and settle as before.
  if (!Number(body.is_export)) return res.status(409).json({ error: 'Domestic sales are invoiced in Tally, not here. Commercial invoices are raised for export shipments only.' });
  const side = invoiceSideError(req, body.is_export);
  if (side) return res.status(403).json({ error: side });
  // Any customer in the book may be quoted, ordered or invoiced for — see
  // `raiseForError`. Ownership decides whose documents you *read*, and raising
  // one puts that customer in your book, so you keep what you raised. A
  // **disabled** customer is refused there, in its own words.
  const noCustomer = raiseForError(req, Number(body.customer_id));
  if (noCustomer) return res.status(400).json({ error: noCustomer });
  const h = headerValues(body);
  // The source documents are checked as carefully as the customer is: an
  // unchecked pi_id let another owner's advances be read and re-allocated.
  const link = linkError(req, 'proforma_invoices', h.pi_id, h.customer_id, 'Proforma invoice')
    ?? linkError(req, 'orders', h.order_id, h.customer_id, 'Order');
  if (link) return res.status(404).json({ error: link });
  // Fixed at creation: the number below comes from this company's series.
  const companyId = resolveCompanyId(body.company_id, Number(body.customer_id));
  // And the account printed on it has to be that company's. 400, not 409:
  // nothing conflicts with what is on file, the value is simply wrong.
  const foreignBank = foreignBankError(companyId, h.bank_account);
  if (foreignBank) return res.status(400).json({ error: foreignBank });
  const id = transaction(() => {
    const number = nextNumber('invoice', { isExport: h.is_export === 1, companyId, date: h.date });
    const info = db.prepare(
      `INSERT INTO commercial_invoices (number, company_id, ${headerFields.join(', ')}, created_by, column_config, status)
       VALUES (?, ?, ${headerFields.map(() => '?').join(', ')}, ?, ?, 'draft')`
    ).run(
      number,
      companyId,
      ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
      req.user!.id,
      JSON.stringify(body.column_config ?? {})
    );
    const id = Number(info.lastInsertRowid);
    // The due date rides the create alone; on a saved invoice it has its own
    // PATCH below, so the form need never PUT over a date.
    const due = String(body.due_date ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(due)) db.prepare('UPDATE commercial_invoices SET due_date = ? WHERE id = ?').run(due, id);
    saveItems(id, (body.items ?? []) as LineItemInput[], h.tax_type, h.freight, h.insurance, h.currency, h.discount_pct, h.discount_flat);
    syncPackingLists(id, req.user!.id, packingBody(body));
    return id;
  });
  // Billing is a fact about the order behind it, whether the invoice was raised
  // from the order directly or through a proforma.
  const orderId = db.prepare(
    `SELECT COALESCE(order_id, (SELECT order_id FROM proforma_invoices WHERE id = pi_id)) AS o
     FROM commercial_invoices WHERE id = ?`
  ).get(id) as { o: number | null };
  if (orderId?.o) syncOrderStatus(orderId.o);
  syncMoneyStatus(id, h.pi_id);
  res.status(201).json(getFull(id, req));
});

invoicesRouter.put('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const body = req.body ?? {};
  const existing = db.prepare('SELECT * FROM commercial_invoices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing || !canAccessCustomer(req, Number(existing.customer_id))) return res.status(404).json({ error: 'Invoice not found' });
  const h = headerValues(body, existing);
  const moved = customerChangeError(
    req, existing.customer_id as number, h.customer_id, existing.created_by as number | null
  );
  if (moved) return res.status(400).json({ error: moved });
  // The number was drawn from the export or the domestic series and is never
  // reissued, so the flag cannot move after the fact without leaving the two
  // disagreeing. 409, not 403: it is a conflict with what is already on file.
  const retyped = exportChangeError('invoice', existing, (req.body ?? {}).is_export);
  if (retyped) return res.status(409).json({ error: retyped });
  // Off the stored row, not the body: the flag cannot be changed here anyway,
  // and reading the body would let it be claimed.
  const side = invoiceSideError(req, existing.is_export);
  if (side) return res.status(403).json({ error: side });
  const link = linkError(req, 'proforma_invoices', h.pi_id, h.customer_id, 'Proforma invoice')
    ?? linkError(req, 'orders', h.order_id, h.customer_id, 'Order');
  if (link) return res.status(404).json({ error: link });
  // The issuing company is frozen on the row, so this reads it from there
  // rather than from the body, which cannot move it.
  const wrongBank = foreignBankError(Number(existing.company_id), h.bank_account);
  if (wrongBank) return res.status(400).json({ error: wrongBank });
  /*
   * And the number it is about to carry is not already on another commercial invoice
   * of this company. The index below refuses it either way; this is what
   * makes the refusal name the document somebody has to go and look at, and
   * what keeps the line items and the packing list out of a transaction that cannot complete.
   */
  const taken = numberInUseError(req, 'commercial_invoices', Number(existing.company_id), String(body.number ?? ''), id);
  if (taken) return res.status(409).json({ error: taken });
  /*
   * The packing card carries a number per container, and `syncPackingLists`
   * runs inside this save's transaction — so a clash typed there rolls the
   * whole invoice back, which is right and was measured, and reads as the
   * invoice refusing to save for no stated reason. Asked here it names the
   * list in the way instead, and nothing is written.
   */
  const plTaken = packingNumberError(req, id, Number(existing.company_id), packingBody(body));
  if (plTaken) return res.status(409).json({ error: plTaken });
  /*
   * And the containers between them may not hold more of a line than this
   * invoice bills (2026-12-01). Measured against the figures `computeTotals`
   * is about to produce where the body sends items, never the body's own —
   * `creditTotalError`'s rule about the same class of guard — and against the
   * stored lines where it does not.
   */
  const overPacked = packedLimitError(
    Array.isArray(body.items)
      ? computeTotals(body.items as LineItemInput[], h.tax_type, h.freight, h.insurance, h.currency, 0, h.discount_pct, h.discount_flat).items
      : billedLinesOf(id),
    packedSets(id, packingBody(body)),
  );
  if (overPacked) return res.status(400).json({ error: overPacked });
  transaction(() => {
    db.prepare(
      `UPDATE commercial_invoices SET number = ?, column_config = ?, ${headerFields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`
    ).run(
      // A blank keeps the issued number: a box cleared by mistake must not
      // save an invoice with no number on it.
      String(body.number ?? '').trim() || String(existing.number),
      JSON.stringify(body.column_config ?? JSON.parse(String(existing.column_config || '{}'))),
      ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
      id
    );
    if (Array.isArray(body.items)) saveItems(id, body.items as LineItemInput[], h.tax_type, h.freight, h.insurance, h.currency, h.discount_pct, h.discount_flat);
    syncPackingLists(id, req.user!.id, packingBody(body));
    resetApprovalOnEdit('commercial_invoices', id);
  });
  // The total may have changed, and so may the proforma it draws its advance
  // from — sync against both the old link and the new one.
  syncMoneyStatus(id, existing.pi_id as number | null, h.pi_id);
  // Changing what was billed changes whether the order behind it is finished,
  // in either direction: raising a quantity re-opens an order this closed.
  for (const o of orderIdsBehind(id, existing.order_id as number | null, existing.pi_id as number | null)) {
    syncOrderStatus(o);
  }
  res.json(getFull(id, req));
});

invoicesRouter.post('/:id/submit', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM commercial_invoices WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Invoice not found' });
  // Submitting is asking for approval, so the document has to be
  // finished. 422 rather than 409: nothing conflicts, it is incomplete.
  const incomplete = incompleteError('commercial_invoices', id, req.user);
  if (incomplete) return res.status(422).json({ error: incomplete });
  submit('commercial_invoices', id, req.user!);
  res.json(getFull(id, req));
});

invoicesRouter.post('/:id/approve', (req: AuthedRequest, res) => {
  if (!mayApprove(req.user)) return res.status(403).json({ error: 'Your team cannot approve documents' });
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM commercial_invoices WHERE id = ?').get(id)) return res.status(404).json({ error: 'Invoice not found' });
  // Only an approval is gated. A rejection must always be possible —
  // refusing to let a manager reject an unfinished document would trap
  // it in `pending` with no way out.
  const approving = req.body?.approve !== false;
  const unfinished = approving ? incompleteError('commercial_invoices', id, req.user) : null;
  if (unfinished) return res.status(422).json({ error: unfinished });
  decide('commercial_invoices', id, req.user!, req.body?.approve !== false, String(req.body?.note ?? ''));
  // Approval can be the last thing standing between an already-settled invoice
  // and 'paid', since an unapproved one is deliberately never promoted.
  syncInvoiceStatus(id);
  res.json(getFull(id, req));
});

invoicesRouter.post('/:id/status', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const { status } = req.body ?? {};
  const allowed = ['draft', 'final', 'dispatched', 'paid'];
  if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const existing = db.prepare('SELECT customer_id, status FROM commercial_invoices WHERE id = ?').get(id) as
    { customer_id: number; status: string } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Invoice not found' });
  const blocked = blockUnapprovedTransition('commercial_invoices', id, String(status), req);
  if (blocked) return res.status(409).json({ error: blocked });
  // Setting anything else by hand makes that the new baseline, so a stale
  // memory cannot later restore something the user has moved away from. Setting
  // 'paid' by hand records what it was *before*, so that if the payment record
  // disagrees and the sync below puts it back, it goes back to where it was —
  // a rejected "mark as paid" must not quietly demote a dispatched invoice.
  const before = String(status) === 'paid' ? existing.status : '';
  db.prepare('UPDATE commercial_invoices SET status = ?, status_before_paid = ? WHERE id = ?')
    .run(String(status), before, id);
  // The payment record has the last word, as it does everywhere else. Marking a
  // half-paid invoice Paid does not make it paid, and parking a settled one at
  // Dispatched is undone the same way the shop floor undoes an order's status.
  syncInvoiceStatus(id);
  res.json(getFull(id, req));
});

/**
 * The due date, from the invoice tracker (2026-09-14). Its own PATCH for the
 * reason internal notes have one: through the PUT it would rewrite every line
 * and trip `resetApprovalOnEdit`, knocking an approved invoice back to
 * `not_submitted` over a date nobody outside the office reads. Blank means
 * "on arrival", and the tracker shows the shipment's ETA in its place.
 */
invoicesRouter.patch('/:id/due-date', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM commercial_invoices WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Invoice not found' });
  const due = String(req.body?.due_date ?? '').trim();
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return res.status(400).json({ error: 'Due date must be a date (YYYY-MM-DD) or blank' });
  db.prepare('UPDATE commercial_invoices SET due_date = ? WHERE id = ?').run(due, id);
  res.json({ id, due_date: due });
});

invoicesRouter.delete('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id, pi_id, order_id FROM commercial_invoices WHERE id = ?').get(id) as
    { customer_id: number; pi_id: number | null; order_id: number | null } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Invoice not found' });
  const paid = db.prepare('SELECT COUNT(*) AS c FROM payments WHERE invoice_id = ?').get(id) as { c: number };
  if (paid.c > 0) return res.status(409).json({ error: 'Invoice has recorded payments and cannot be deleted' });
  // A credit note is raised against this invoice and numbered from its series;
  // deleting the invoice under it would leave a credit against nothing.
  const credits = db.prepare('SELECT COUNT(*) AS c FROM credit_notes WHERE invoice_id = ?').get(id) as { c: number };
  if (credits.c > 0) {
    return res.status(409).json({
      error: `This invoice has ${credits.c} credit note${credits.c === 1 ? '' : 's'} raised against it. Delete ${credits.c === 1 ? 'it' : 'them'} first, or keep the invoice.`,
    });
  }
  // A despatch points at the invoice it was billed under. Without this the
  // foreign key still stops the delete, but the caller is told only that "this
  // record is still referenced by another document" — true, and useless.
  const trips = db.prepare(
    `SELECT COUNT(*) AS c FROM despatches WHERE invoice_id = ?`
  ).get(id) as { c: number };
  if (trips.c > 0) {
    return res.status(409).json({
      error: `This invoice is on ${trips.c} dispatch record${trips.c === 1 ? '' : 's'}. Clear the invoice from ${trips.c === 1 ? 'it' : 'them'} first, or keep the invoice.`,
    });
  }
  // Read the links before the row is gone.
  const orders = orderIdsBehind(id, existing.order_id, existing.pi_id);
  transaction(() => {
    // The packing list belongs to the invoice, so it goes with it.
    const pls = db.prepare('SELECT id FROM packing_lists WHERE invoice_id = ?').all(id) as { id: number }[];
    for (const pl of pls) {
      db.prepare('DELETE FROM packing_list_items WHERE packing_list_id = ?').run(pl.id);
      db.prepare('DELETE FROM packing_lists WHERE id = ?').run(pl.id);
    }
    db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(id);
    db.prepare('DELETE FROM commercial_invoices WHERE id = ?').run(id);
  });
  // Removing this invoice hands its share of the proforma's advance back to the
  // others, which can settle one that was short — and un-bills the order behind
  // it, which re-opens it if this invoice was what closed it.
  syncMoneyStatus(null, existing.pi_id);
  for (const o of orders) syncOrderStatus(o);
  res.json({ ok: true });
});
