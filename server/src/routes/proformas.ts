import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import { STATUS_SQL, statusSqlFor } from '../services/proformaStatus.js';
import { nextNumber, exportChangeError, numberInUseError } from '../services/numbering.js';
import { clampDiscountFlat, clampDiscountPct, computeTotals, round2, type LineItemInput } from '../services/totals.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { scopeClause, canAccessCustomer, linkError, customerChangeError, raiseForError } from '../middleware/scope.js';
import { resolveCompanyId, foreignBankError } from '../services/companies.js';
import { submit, decide, resetApprovalOnEdit, blockUnapprovedTransition, exemptApprovalError, blockUnapprovedConversion , mayApprove } from '../services/approval.js';
import { incompleteError, checkDocument } from '../services/documentChecks.js';
import { listBody } from '../services/pagination.js';
import { searchClause } from '../services/search.js';
import { proformaAdvance } from '../services/receivables.js';
import { lockError, syncQuotationConverted, alreadyConvertedError } from '../services/documentChain.js';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import {
  columnWhere, readColumnFilters, facetOver, isColumnOf, type ColumnSpecs,
} from '../services/columnFilters.js';

export const proformasRouter = Router();

/**
 * A proforma's status as it reads today — with expiry **derived, never
 * stored**.
 *
 * The quotation stores `expired` because it has to move *back*: extending the
 * validity revives it, so the row remembers what it was. A proforma needs none
 * of that, and the reason is the CHECK constraint — `expired` is not one of
 * its six legal values, and SQLite cannot ALTER a CHECK, so storing it would
 * mean rebuilding the table and copying every live row for what is, computed,
 * a five-line expression. Derived, it also corrects itself: extend the
 * validity and the proforma is simply live again, with no `status_before_*`
 * column to keep honest.
 *
 * **Only a live offer lapses** — `draft` and `sent`, the same rule
 * `quotationExpiry.ts` applies. Once the buyer has confirmed, paid an advance
 * or had an order booked, the validity date has nothing left to say. **A blank
 * validity date never lapses**, plenty being raised without one.
 *
 * `date('now')` is UTC, so east of Greenwich a proforma lapses up to five and
 * a half hours *late*. That is the safe direction — an offer stays live a
 * little longer rather than dying while it still has hours to run — and it is
 * what the deployed box does for quotations too, `todayLocal()` there reading
 * the server's clock, which on Render is UTC.
 *
 * **It is derived one layer out rather than beside `p.*`**, and the reason is
 * worth keeping. It used to be selected *after* `p.*` and rely on the later
 * alias winning — true of a bare statement, and **false the moment that
 * statement becomes a subquery**: wrapping it to filter on its own aliases
 * (the header funnels, 2026-10-16) made `SELECT *` carry both columns, and
 * node:sqlite disambiguates those as `status` and `status:1` with the *first*
 * — the stored one — under the plain name. Measured: a lapsed offer read
 * `sent` in the list while its own page read `expired`.
 *
 * So `listSql` carries the stored status alone and every reader of it goes
 * through `withStatus`, which derives once over the subquery's own columns.
 * One rule, one layer, and nothing that depends on which of two columns a
 * driver happens to pick.
 *
 * The expression itself is `statusSqlFor` in `services/proformaStatus.ts`,
 * moved there on 2026-09-15 when the Reports page needed the same reading.
 */

const listSql = `
  SELECT p.*,
         c.name AS customer_name, c.country AS customer_country, q.number AS quotation_number,
         co.company_name AS company_name,
         o.number AS order_number, u.name AS created_by_name, a.name AS approved_by_name,
         -- What has actually been banked against this proforma. Derived on
         -- read like every other money figure, and counted only where the
         -- payment's currency agrees with the document's — the rule
         -- services/receivables.ts applies to invoices, applied here so the
         -- list and the proforma page cannot report different advances. A
         -- blank currency counts as matching: payments inherit theirs from the
         -- document, so an empty one can only be a legacy row, and dropping it
         -- would quietly reduce a balance that has been right for months.
         --
         -- A correlated subquery rather than a per-row call: the list is
         -- paged, and asking once per row is the N+1 this codebase keeps
         -- bounding.
         (SELECT COALESCE(SUM(pm.amount), 0) FROM payments pm
           WHERE pm.pi_id = p.id
             AND (pm.currency IS NULL OR pm.currency = '' OR pm.currency = p.currency)) AS advance_received,
         -- Money the line above deliberately did not count. Surfaced rather
         -- than dropped: silently under-reporting what a customer has paid is
         -- the one outcome worse than an awkward figure on screen.
         (SELECT COUNT(*) FROM payments pm
           WHERE pm.pi_id = p.id
             AND pm.currency IS NOT NULL AND pm.currency <> '' AND pm.currency <> p.currency) AS currency_mismatch_count,
         -- The soonest open follow-up on this proforma, for the list's bell
         -- (2026-09-20, the quotation list's own).
         (SELECT MIN(f.due_date) FROM followups f WHERE f.doc_type = 'proforma' AND f.doc_id = p.id AND f.done = 0) AS next_followup
  FROM proforma_invoices p
  JOIN customers c ON c.id = p.customer_id
  -- LEFT, not JOIN: a document must still list if its company row is gone.
  LEFT JOIN companies co ON co.id = p.company_id
  LEFT JOIN quotations q ON q.id = p.quotation_id
  LEFT JOIN orders o ON o.id = p.order_id
  LEFT JOIN users u ON u.id = p.created_by
  LEFT JOIN users a ON a.id = p.approved_by`;

/**
 * `listSql`, with the status the app reads rather than the one stored.
 *
 * Every reader goes through it — the list, `getFull` and the export — so the
 * three cannot disagree about which offers have lapsed. The derived value is
 * selected **last**, which is what makes it win over the `status` that arrives
 * with `*`: measured, not assumed, and the one shape of the several tried that
 * node:sqlite resolves the way the name reads.
 */
const withStatus = (inner: string) =>
  `SELECT *, ${statusSqlFor('doc')} AS status FROM (${inner}) doc`;

function getFull(id: number) {
  const pi = db.prepare(`${withStatus(`${listSql} WHERE p.id = ?`)}`).get(id) as Record<string, unknown> | undefined;
  if (!pi) return undefined;
  pi.items = db.prepare('SELECT * FROM pi_items WHERE pi_id = ? ORDER BY sort_order, id').all(id);
  pi.column_config = JSON.parse(String(pi.column_config || '{}'));
  // See the quotation's own getFull: shown on the form, not sprung on Submit.
  pi.checks = checkDocument('proforma_invoices', id);
  /*
   * Money only adds up within one currency — the same rule the list's
   * `advance_received` applies above, and the one receivables.ts has always
   * applied to invoices. This used to sum every payment whatever its currency,
   * so a €10,000 advance and ₹10,000 added to 20,000 of nothing.
   *
   * Asked of `receivables.ts` rather than repeated here, because the proforma
   * PDF now prints the advance too and a third copy of the rule is how the
   * paper and the screen come to disagree. Not converted and not allocated —
   * there is no rate stored anywhere and inventing one would put a fiction on
   * a ledger — so a mismatched payment is reported instead.
   */
  const advance = proformaAdvance(id);
  pi.payments = advance.payments;
  pi.amount_received = advance.amount_received;
  pi.currency_mismatch = advance.currency_mismatch;
  return pi;
}

function saveItems(piId: number, items: LineItemInput[], taxType: 'none' | 'cgst_sgst' | 'igst', freight: number, insurance: number, currency: string, discountPct = 0, discountFlat = 0) {
  const totals = computeTotals(items, taxType, freight, insurance, currency, 0, discountPct, discountFlat);
  db.prepare('DELETE FROM pi_items WHERE pi_id = ?').run(piId);
  const ins = db.prepare(
    `INSERT INTO pi_items (pi_id, product_id, description, hsn_code, qty, unit, unit_price, tax_pct, amount, color, packs, pcs_per_pack, total_pcs, qty_20ft, qty_40ft, is_charge, custom1, custom2, custom3, image, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  totals.items.forEach((it, i) =>
    ins.run(piId, it.product_id ?? null, it.description, it.hsn_code ?? '', it.qty ?? null, it.unit ?? 'unit', it.unit_price, it.tax_pct ?? 0, it.amount,
      it.color ?? '', it.packs ?? null, it.pcs_per_pack ?? null, it.total_pcs ?? null,
      it.qty_20ft ?? null, it.qty_40ft ?? null, it.is_charge ? 1 : 0,
      it.custom1 ?? '', it.custom2 ?? '', it.custom3 ?? '', it.image ?? '', i)
  );
  db.prepare('UPDATE proforma_invoices SET discount_amount = ?, subtotal = ?, tax_total = ?, grand_total = ? WHERE id = ?').run(
    totals.discount_amount, totals.subtotal, totals.tax_total, totals.grand_total, piId
  );
}

const headerFields = [
  'date', 'customer_id', 'quotation_id', 'order_id', 'consignee', 'ship_to_name', 'ship_to_gstin', 'notify_party', 'currency', 'freight', 'insurance', 'discount_pct', 'discount_flat',
  'lead_time', 'bank_account', 'inco_terms', 'payment_terms', 'delivery_terms', 'validity_date',
  'is_export', 'country_of_origin', 'port_of_loading', 'port_of_discharge', 'final_destination',
  'container_count', 'partial_shipment', 'po_number', 'po_date',
  'notify_party_2', 'method_of_despatch', 'quantity_tolerance', 'hs_code', 'prepared_by',
  'remarks', 'tax_type',
] as const;

function headerValues(body: Record<string, unknown>, existing?: Record<string, unknown>) {
  const v = (f: string, def: unknown = '') => body[f] ?? existing?.[f] ?? def;
  return {
    date: String(v('date', new Date().toISOString().slice(0, 10))),
    customer_id: Number(v('customer_id', 0)),
    quotation_id: v('quotation_id', null) ? Number(v('quotation_id')) : null,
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
    lead_time: String(v('lead_time')),
    bank_account: String(v('bank_account')),
    inco_terms: String(v('inco_terms')),
    payment_terms: String(v('payment_terms')),
    delivery_terms: String(v('delivery_terms')),
    validity_date: String(v('validity_date')),
    is_export: Number(v('is_export', 0)) ? 1 : 0,
    country_of_origin: String(v('country_of_origin')),
    port_of_loading: String(v('port_of_loading')),
    port_of_discharge: String(v('port_of_discharge')),
    final_destination: String(v('final_destination')),
    container_count: String(v('container_count')),
    partial_shipment: String(v('partial_shipment', 'Not Allowed')),
    po_number: String(v('po_number')),
    po_date: String(v('po_date')),
    notify_party_2: String(v('notify_party_2')),
    method_of_despatch: String(v('method_of_despatch')),
    quantity_tolerance: String(v('quantity_tolerance')),
    hs_code: String(v('hs_code')),
    prepared_by: String(v('prepared_by')),
    remarks: String(v('remarks')),
    tax_type: String(v('tax_type', 'none')) as 'none' | 'cgst_sgst' | 'igst',
  };
}

/** The list's filters, built once so the list and its export cannot drift. */
/**
 * The statuses the list shows unless somebody asks for others — the offers
 * still in play: draft, sent, order confirmed, advance received (2026-09-20,
 * the client: *"by default draft, sent, order confirmed, advance received
 * should be selected"*) — **and `expired` since 2026-10-22**, the quotation
 * list's own change on the same instruction and for the reason recorded
 * there: a lapsed offer is the row that needs acting on, and hidden it was a
 * job nobody could see. A booked or cancelled proforma is still a click away
 * under *All statuses*. Applied only when nothing was asked for, as on the
 * quotations list: a named status shows exactly that, `all` everything.
 *
 * `expired` is derived here rather than stored (`STATUS_SQL`) and the filter
 * below already reads that expression rather than `p.status`, so this needed
 * no second rule — which is the whole reason that clause was written so.
 */
export const SHOWN_BY_DEFAULT = ['draft', 'sent', 'order_confirmed', 'advance_received', 'expired'];

function proformaListWhere(req: AuthedRequest): { where: string[]; params: unknown[] } {
  // Not named `q`: the alias below is a table, and on invoices `i` is too.
  const search = String(req.query.q ?? '').trim();
  const where: string[] = [];
  const params: unknown[] = [];
  const scope = scopeClause(req, 'p.customer_id');
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  // Number or customer, as on the quotations list: the two things
  // somebody has in hand when they come looking for a proforma.
  const text = searchClause(['p.number', 'c.name'], search);
  if (text.sql) { where.push(text.sql); params.push(...text.params); }
  // The same expression the SELECT uses, not `p.status`: an alias cannot be
  // referenced in WHERE, and filtering on the stored value would make Expired
  // a status the list shows and cannot find.
  const status = String(req.query.status ?? '').trim();
  if (status !== 'all') {
    // A comma list, as the quotations list takes — the Reports page links in
    // with "confirmed or advance received or booked" as one filter.
    const statuses = status ? status.split(',').map((v) => v.trim()).filter(Boolean) : SHOWN_BY_DEFAULT;
    if (statuses.length) { where.push(`${STATUS_SQL} IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
  }
  // One customer's proformas, for the Reports page's links and the customer
  // filter beside the status one (2026-09-15).
  if (Number(req.query.customer_id) > 0) { where.push('p.customer_id = ?'); params.push(Number(req.query.customer_id)); }
  if (req.query.export === '1' || req.query.export === '0') { where.push('p.is_export = ?'); params.push(Number(req.query.export)); }
  // Narrow to one selling entity. Ignored when the group has just one.
  if (Number(req.query.company) > 0) { where.push('p.company_id = ?'); params.push(Number(req.query.company)); }
  if (req.query.approval) { where.push('p.approval_status = ?'); params.push(String(req.query.approval)); }
  return { where, params };
}

/*
 * What each heading can be filtered by (2026-10-16, the client: *"Add this
 * column wise filter in all reports"*). The quotation list's own entry states
 * the rule; this list's exceptions are its own.
 *
 * Nine of the eleven headings. *Customer* keeps its select, which the Reports
 * page deep-links with `customer_id` — a funnel over the name could neither
 * show nor clear that, which is the filter-the-control-cannot-see trap — and
 * *Status* keeps the tick-box picker with its `SHOWN_BY_DEFAULT` rule.
 *
 * **Balance is restated rather than named**, the rule the order book states
 * about its own: the cell prints `grand_total − advance_received`, so a filter
 * on anything else would quietly disagree with the figure beside it. Both are
 * reachable here because the outer layer filters on what the select produced.
 */
export const PROFORMA_FILTERABLE = {
  number: { sql: 'number', kind: 'values' },
  date: { sql: 'date', kind: 'dates' },
  total: { sql: 'grand_total', kind: 'numbers' },
  advance: { sql: 'advance_received', kind: 'numbers' },
  balance: { sql: 'grand_total - advance_received', kind: 'numbers' },
  payment_terms: { sql: 'payment_terms', kind: 'values' },
  inco_terms: { sql: 'inco_terms', kind: 'values' },
  /*
   * Kept although the column left the screen on 2026-11-14 — the download
   * still carries *Issued by*, so a link or a saved filter naming it still
   * narrows the file it is in. What went with the column is the funnel: one
   * filter per column, and the one offered has to be the one on screen.
   */
  issued_by: { sql: 'created_by_name', kind: 'values' },
  spoc: { sql: 'prepared_by', kind: 'values' },
  order_number: { sql: 'order_number', kind: 'values' },
} as const satisfies ColumnSpecs;

/**
 * The list as one statement, filters and all — the quotation list's own shape,
 * and see its comment for why it is wrapped whether or not a funnel is set.
 *
 * The derived status is added by `withStatus` as the outermost layer, so the
 * column filters below it read the **stored** `status` should one ever name it
 * — none does, this list keeping its own status picker, and a funnel added on
 * it later must read `statusSqlFor('doc')` rather than the bare column.
 */
const LIST_ORDER = 'ORDER BY date DESC, id DESC';

function proformaListQuery(
  req: AuthedRequest,
  except?: keyof typeof PROFORMA_FILTERABLE,
): { sql: string; params: unknown[] } {
  const { where, params } = proformaListWhere(req);
  const inner = `${listSql}${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
  const cols = columnWhere(
    PROFORMA_FILTERABLE,
    readColumnFilters(req.query as Record<string, unknown>, PROFORMA_FILTERABLE),
    except,
  );
  /*
   * One layer, not two: `withStatus` already selects `FROM (inner) doc`, so
   * every alias the inner statement produced — `advance_received`,
   * `created_by_name`, `order_number` — is a column of `doc` and therefore
   * nameable in this WHERE, which is the only place a filter on them can live.
   */
  return {
    sql: `${withStatus(inner)}${cols.sql.length ? ` WHERE ${cols.sql.join(' AND ')}` : ''}`,
    params: [...params, ...cols.params],
  };
}

proformasRouter.get('/', (req: AuthedRequest, res) => {
  const { sql, params } = proformaListQuery(req);
  res.json(listBody(req.query, { sql, order: LIST_ORDER, params }));
});

/**
 * The list as a spreadsheet. Declared **above** `/:id`, or Express reads
 * "export" as a document id. Whole filtered set, never a page — `page`/`limit`
 * are ignored — through the same filters as the list, scoping included.
 */
type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? '' : String(v));
const num = (v: unknown) => Number(v ?? 0);

const proformaColumns: Column<Row>[] = [
  { header: 'Number', value: (r) => str(r.number) },
  { header: 'Date', value: (r) => str(r.date), type: 'date' },
  { header: 'Customer', value: (r) => str(r.customer_name) },
  { header: 'Country', value: (r) => str(r.customer_country) },
  { header: 'Issued by', value: (r) => str(r.company_name) },
  { header: 'From quotation', value: (r) => str(r.quotation_number) },
  { header: 'Order', value: (r) => str(r.order_number) },
  { header: 'PO number', value: (r) => str(r.po_number) },
  { header: 'PO date', value: (r) => str(r.po_date), type: 'date' },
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
  // The advance and what is still to come. The subtraction is display
  // arithmetic over two figures the server already computed, not a second
  // opinion about either — `advance_received` remains the single source.
  { header: 'Advance received', value: (r) => num(r.advance_received), type: 'money' },
  { header: 'Balance', value: (r) => round2(num(r.grand_total) - num(r.advance_received)), type: 'money' },
  // Rides along for the same reason it does on the invoice export: an advance
  // that went uncounted is exactly what somebody opens a spreadsheet to find.
  { header: 'Uncounted payments', value: (r) => num(r.currency_mismatch_count), type: 'number' },
  { header: 'Payment terms', value: (r) => str(r.payment_terms) },
  { header: 'Status', value: (r) => str(r.status) },
  { header: 'Approval', value: (r) => str(r.approval_status) },
  // The download has to match the screen, and the list gained this column on
  // 2026-10-07. Placed where the quotation export already has it, between the
  // approval and the people — two files, one order, so the two read alike.
  { header: 'SPOC', value: (r) => str(r.prepared_by) },
  { header: 'Issued by (user)', value: (r) => str(r.created_by_name) },
];

proformasRouter.get('/export', (req: AuthedRequest, res) => {
  const { sql, params } = proformaListQuery(req);
  const rows = db.prepare(`${sql} ${LIST_ORDER}`).all(...(params as never[])) as Row[];
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${attachmentName('Proforma invoices')}"`);
  res.send(buildXlsx('Proforma invoices', proformaColumns, rows));
});

/**
 * What one column's tick list should offer, over the whole filtered list.
 * Declared **above `/:id`** like `/export` beside it, and guarded by the
 * router's own `requireFunction('proforma')` mount — see the quotation list's
 * own facet for the reasoning.
 */
proformasRouter.get('/facet', (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isColumnOf(PROFORMA_FILTERABLE, column)) {
    return res.status(400).json({ error: `Not a filterable column: ${column}` });
  }
  if (PROFORMA_FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  const { sql, params } = proformaListQuery(req, column);
  return res.json(facetOver(sql, params, PROFORMA_FILTERABLE[column].sql, {
    search: String(req.query.search ?? ''),
  }));
});

proformasRouter.get('/:id', (req: AuthedRequest, res) => {
  const pi = getFull(Number(req.params.id));
  if (!pi || !canAccessCustomer(req, Number(pi.customer_id))) return res.status(404).json({ error: 'Proforma invoice not found' });
  res.json(pi);
});

// Prefill payload for creating a PI from an accepted quotation.
proformasRouter.get('/prefill/from-quotation/:quotationId', (req: AuthedRequest, res) => {
  const qid = Number(req.params.quotationId);
  const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid) as Record<string, unknown> | undefined;
  if (!q || !canAccessCustomer(req, Number(q.customer_id))) return res.status(404).json({ error: 'Quotation not found' });
  // Both said now rather than after the form is filled in. commit: false — a
  // GET must not approve anything just by being asked.
  const converted = alreadyConvertedError(qid);
  if (converted) return res.status(409).json({ error: converted });
  const unapproved = blockUnapprovedConversion('quotations', qid, req, false);
  if (unapproved) return res.status(409).json({ error: unapproved });
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(q.customer_id)) as Record<string, unknown>;
  const items = db.prepare('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY sort_order, id').all(qid);
  /*
   * The quotation's own flag decides, not the customer's address.
   *
   * This guessed from `customers.country` and ignored `q.is_export` entirely,
   * so an **export quotation raised for a customer recorded in India came back
   * as a domestic proforma** — which is not a corner case here: Aglo exports to
   * Africa through Dubai and Mauritius intermediaries, and a merchant exporter
   * or an Indian-registered buying house is an ordinary customer on that book.
   *
   * It is expensive because it cannot be undone. The proforma draws its number
   * from whichever series the flag names, and `exportChangeError` then refuses
   * to flip it — rightly, the number may already be with the customer. Measured
   * before the fix: an export quotation for an India-registered buyer produced
   * `AGLO/PI/26-27/001` out of the **domestic** series, carrying no tax, no
   * country of origin and no quantity tolerance, and the PUT that would have
   * corrected it answered 409.
   *
   * A stated fact beats a derivation: somebody chose export in
   * `NewDocumentDialog` before the quotation existed, and that choice already
   * decided the quotation's own tax treatment and export fields. The country is
   * at best a hint, and it is the hint `fromCustomer()` on the client uses when
   * there is nothing better — there is something better here.
   * `prefill/from-order` has always read the order's own flag this way.
   */
  const isExport = Number(q.is_export) === 1;
  res.json({
    quotation_id: qid,
    customer_id: q.customer_id,
    company_id: q.company_id,
    currency: q.currency,
    payment_terms: q.payment_terms,
    // `delivery_terms` deliberately not carried: the proforma's own field for
    // it is retired, and prefilling a column with no box to show it in is how
    // a line appears on the PDF that nobody put there. Production Lead Time is
    // the proforma's answer to the same question.
    tax_type: isExport ? 'none' : q.tax_type,
    is_export: isExport ? 1 : 0,
    consignee: customer.consignee || '',
    notify_party: customer.notify_party || '',
    notify_party_2: customer.notify_party_2 || '',
    country_of_origin: isExport ? 'India' : '',
    quantity_tolerance: isExport ? '(±) 10% in value and quantity' : '',
    inco_terms: q.inco_terms ?? '',
    container_count: q.container_count ?? '',
    /*
     * **Both notes carry across** (2026-11-03, the client: *"Internal note and
     * note are not getting copied when we move to next step .. like quotation
     * to PI"*). Neither did, and the printed one is the easier of the two to
     * miss because **the column changes name across the hop**: a quotation's
     * is `notes` and a proforma's is `remarks`, so there was nothing to notice
     * by eye in the spread below.
     *
     * The intent was already written down on both sides. `useDefaultNotes`
     * fills the standard clauses into an empty box only, and says why: *"text
     * carried forward from a quotation or order is the more specific answer"*
     * — so the client-side default has been deferring to a prefill that never
     * sent one. And the proforma was given `internal_notes` at all *"so the
     * team's commentary on a negotiation no longer stops at the moment it
     * becomes a document"*, which is this hop exactly.
     *
     * **Unlike `duplicate`**, which deliberately leaves the running commentary
     * behind: a copy is usually a second offer to a *different* customer, and
     * carrying one customer's private notes into another's file is the hazard
     * that rule exists for. A conversion is the same customer and the same
     * negotiation, so the opposite answer is the right one.
     */
    remarks: q.notes ?? '',
    internal_notes: q.internal_notes ?? '',
    freight: q.freight ?? 0,
    insurance: q.insurance ?? 0,
    /*
     * The discount carries forward with the money it reduces. Without it the
     * next document's total jumps back up and contradicts the one the buyer is
     * holding — which is why the column is on all four selling documents and
     * not only the two whose forms offer the field.
     */
    discount_pct: q.discount_pct ?? 0,
    discount_flat: q.discount_flat ?? 0,
    column_config: JSON.parse(String(q.column_config || '{}')),
    items,
  });
});

// Prefill payload for raising a proforma against a booked order.
proformasRouter.get('/prefill/from-order/:orderId', (req: AuthedRequest, res) => {
  const oid = Number(req.params.orderId);
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(oid) as Record<string, unknown> | undefined;
  if (!o || !canAccessCustomer(req, Number(o.customer_id))) return res.status(404).json({ error: 'Sales order not found' });
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(o.customer_id)) as Record<string, unknown>;
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id').all(oid);
  const isExport = Number(o.is_export) === 1;
  /**
   * The proforma this order was booked from, if there is one.
   *
   * Meaningless to a proforma — it has no pi_id column, so headerValues drops
   * it — but this endpoint also feeds the invoice form, and there it matters a
   * great deal. An invoice with a null pi_id is not allocated any of the
   * advance taken against that proforma (services/receivables.ts credits an
   * advance across the invoices raised from that PI) and skips the 10%
   * quantity-variance check, which is gated on the same column. With the
   * process running proforma to order to invoice, raising the invoice from the
   * order is the normal path, so the link has to survive it.
   *
   * Resolved backwards, earliest first, because the link lives on
   * proforma_invoices.order_id and two proformas can each claim one order.
   */
  const linkedPi = db
    .prepare('SELECT * FROM proforma_invoices WHERE order_id = ? ORDER BY id LIMIT 1')
    .get(oid) as Record<string, unknown> | undefined;
  /**
   * What the proforma already said, carried forward (2026-09-16, the client
   * with a new invoice in front of them: *"there are some details that I
   * filled before, it should be pre filled"*). The order carries only part of
   * the header — no port of loading, no bank account, no method of dispatch —
   * and those were typed on the proforma the order was booked from, so the
   * invoice was asking for them a second time. The order's own field wins
   * where it has one (it is the later document), the proforma's fills the
   * blank, and the customer record is the last resort for the parties.
   */
  const pi = linkedPi ?? {};
  const first = (...vals: unknown[]) => String(vals.find((v) => String(v ?? '').trim()) ?? '');
  res.json({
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
    items,
  });
});

proformasRouter.post('/', (req: AuthedRequest, res) => {
  const body = req.body ?? {};
  if (!body.customer_id) return res.status(400).json({ error: 'Customer is required' });
  // Any customer in the book may be quoted, ordered or invoiced for — see
  // `raiseForError`. Ownership decides whose documents you *read*, and raising
  // one puts that customer in your book, so you keep what you raised. A
  // **disabled** customer is refused there, in its own words.
  const noCustomer = raiseForError(req, Number(body.customer_id));
  if (noCustomer) return res.status(400).json({ error: noCustomer });
  const h = headerValues(body);
  // An order_id pointing at another owner's order would fold this proforma's
  // invoices into that order's dispatch figures — checked, like the customer.
  const link = linkError(req, 'quotations', h.quotation_id, h.customer_id, 'Quotation')
    ?? linkError(req, 'orders', h.order_id, h.customer_id, 'Order');
  if (link) return res.status(404).json({ error: link });
  // Raising a proforma locks the quotation, so a draft would be frozen as a
  // draft. A manager converting an unapproved one approves it in the same
  // action, exactly as blockUnapprovedTransition already does for a status move.
  if (h.quotation_id) {
    // A quotation answers one negotiation once. Enforced here and not only on
    // the prefill, since the prefill is a GET the form can be got past.
    const converted = alreadyConvertedError(Number(h.quotation_id));
    if (converted) return res.status(409).json({ error: converted });
    const unapproved = blockUnapprovedConversion('quotations', Number(h.quotation_id), req);
    if (unapproved) return res.status(409).json({ error: unapproved });
  }
  // Fixed at creation: the number below comes from this company's series.
  const companyId = resolveCompanyId(body.company_id, Number(body.customer_id));
  // And the account printed on it has to be that company's. 400, not 409:
  // nothing conflicts with what is on file, the value is simply wrong.
  const foreignBank = foreignBankError(companyId, h.bank_account);
  if (foreignBank) return res.status(400).json({ error: foreignBank });
  const id = transaction(() => {
    const number = nextNumber('proforma', { isExport: h.is_export === 1, companyId, date: h.date });
    const info = db.prepare(
      `INSERT INTO proforma_invoices (number, company_id, ${headerFields.join(', ')}, created_by, column_config, internal_notes, status)
       VALUES (?, ?, ${headerFields.map(() => '?').join(', ')}, ?, ?, ?, 'draft')`
    ).run(
      number,
      companyId,
      ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
      req.user!.id,
      JSON.stringify(body.column_config ?? {}),
      /*
       * Written **on create only**, and deliberately not through
       * `headerFields`, which drives the UPDATE as well. Internal notes are
       * owned by `PATCH /:id/internal-notes` precisely so that saving the
       * document cannot touch them — and so that typing one cannot reset an
       * approved proforma. A new document has no approval to reset and no
       * note to overwrite, so the conversion can seed it here without
       * weakening that; the PUT still ignores the field entirely.
       */
      String(body.internal_notes ?? '')
    );
    const id = Number(info.lastInsertRowid);
    saveItems(id, (body.items ?? []) as LineItemInput[], h.tax_type, h.freight, h.insurance, h.currency, h.discount_pct, h.discount_flat);
    // Inside the transaction, like syncEnquiryStatus: a quotation reading
    // Accepted with no proforma to show for it would be exactly the drift
    // status syncing exists to prevent.
    syncQuotationConverted(h.quotation_id);
    return id;
  });
  res.status(201).json(getFull(id));
});

proformasRouter.put('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const body = req.body ?? {};
  const existing = db.prepare('SELECT * FROM proforma_invoices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing || !canAccessCustomer(req, Number(existing.customer_id))) return res.status(404).json({ error: 'Proforma invoice not found' });
  const h = headerValues(body, existing);
  const moved = customerChangeError(
    req, existing.customer_id as number, h.customer_id, existing.created_by as number | null
  );
  if (moved) return res.status(400).json({ error: moved });
  // An order was booked from this proforma, so its figures are what that order
  // was built from. Note this guards the document's *content* only: the status
  // pipeline deliberately carries on past order_confirmed to advance_received
  // and in_production, which happen after the order exists.
  const locked = lockError('proforma_invoices', id);
  if (locked) return res.status(409).json({ error: locked });
  // The number was drawn from the export or the domestic series and is never
  // reissued, so the flag cannot move after the fact without leaving the two
  // disagreeing. 409, not 403: it is a conflict with what is already on file.
  const retyped = exportChangeError('proforma', existing, (req.body ?? {}).is_export);
  if (retyped) return res.status(409).json({ error: retyped });
  const link = linkError(req, 'quotations', h.quotation_id, h.customer_id, 'Quotation')
    ?? linkError(req, 'orders', h.order_id, h.customer_id, 'Order');
  if (link) return res.status(404).json({ error: link });
  // The issuing company is frozen on the row, so this reads it from there
  // rather than from the body, which cannot move it.
  const wrongBank = foreignBankError(Number(existing.company_id), h.bank_account);
  if (wrongBank) return res.status(400).json({ error: wrongBank });
  /*
   * And the number it is about to carry is not already on another proforma invoice
   * of this company. The index below refuses it either way; this is what
   * makes the refusal name the document somebody has to go and look at, and
   * what keeps the line items out of a transaction that cannot complete.
   */
  const taken = numberInUseError(req, 'proforma_invoices', Number(existing.company_id), String(body.number ?? ''), id);
  if (taken) return res.status(409).json({ error: taken });
  transaction(() => {
    db.prepare(
      `UPDATE proforma_invoices SET number = ?, column_config = ?, ${headerFields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`
    ).run(
      // A blank keeps the issued number: a box cleared by mistake must not
      // save a proforma with none on it. `??` alone guarded only the *missing*
      // key, which was enough while nothing could type into the box.
      String(body.number ?? '').trim() || String(existing.number),
      JSON.stringify(body.column_config ?? JSON.parse(String(existing.column_config || '{}'))),
      ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
      id
    );
    if (Array.isArray(body.items)) saveItems(id, body.items as LineItemInput[], h.tax_type, h.freight, h.insurance, h.currency, h.discount_pct, h.discount_flat);
    resetApprovalOnEdit('proforma_invoices', id);
  });
  res.json(getFull(id));
});

proformasRouter.post('/:id/submit', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM proforma_invoices WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Proforma invoice not found' });
  const lockedSubmit = lockError('proforma_invoices', id, 'submitted for approval');
  if (lockedSubmit) return res.status(409).json({ error: lockedSubmit });
  // A domestic document answers to no approval, so there is nothing to ask for
  // and nothing to grant — `services/approval.ts` owns which tables that
  // covers. Refused rather than merely hidden: the form draws no strip.
  const exemptSubmit = exemptApprovalError('proforma_invoices', id);
  if (exemptSubmit) return res.status(409).json({ error: exemptSubmit });
  // Submitting is asking for approval, so the document has to be
  // finished. 422 rather than 409: nothing conflicts, it is incomplete.
  const incomplete = incompleteError('proforma_invoices', id, req.user);
  if (incomplete) return res.status(422).json({ error: incomplete });
  submit('proforma_invoices', id, req.user!);
  res.json(getFull(id));
});

proformasRouter.post('/:id/approve', (req: AuthedRequest, res) => {
  if (!mayApprove(req.user)) return res.status(403).json({ error: 'Your team cannot approve documents' });
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM proforma_invoices WHERE id = ?').get(id)) return res.status(404).json({ error: 'Proforma invoice not found' });
  // A domestic document answers to no approval, so there is nothing to ask for
  // and nothing to grant — `services/approval.ts` owns which tables that
  // covers. Refused rather than merely hidden: the form draws no strip.
  const exemptDecide = exemptApprovalError('proforma_invoices', id);
  if (exemptDecide) return res.status(409).json({ error: exemptDecide });
  // Approved by rule before the order could be booked from it.
  const lockedDecide = lockError('proforma_invoices', id, 'approved or rejected');
  if (lockedDecide) return res.status(409).json({ error: lockedDecide });
  // Only an approval is gated. A rejection must always be possible —
  // refusing to let a manager reject an unfinished document would trap
  // it in `pending` with no way out.
  const approving = req.body?.approve !== false;
  const unfinished = approving ? incompleteError('proforma_invoices', id, req.user) : null;
  if (unfinished) return res.status(422).json({ error: unfinished });
  decide('proforma_invoices', id, req.user!, req.body?.approve !== false, String(req.body?.note ?? ''));
  res.json(getFull(id));
});

proformasRouter.post('/:id/status', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const { status } = req.body ?? {};
  /**
   * Draft → Sent → Order Confirmed → Advance Received are the buyer's side of
   * the deal and are recorded by hand; Cancelled is a decision. The other two
   * are observations, so they are refused here the way the quotation's are:
   *
   * - `in_production` reads **Sales Order Generated** and is set by
   *   `syncProformaOrdered` when the order is booked from this proforma. Typed
   *   by hand it would claim an order that need not exist.
   * - `expired` is never stored at all — it is derived from the validity date
   *   on read (see STATUS_SQL above), so there is nothing here to set.
   */
  const settable = ['draft', 'sent', 'order_confirmed', 'advance_received', 'cancelled'];
  const known = [...settable, 'in_production', 'expired'];
  if (!known.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  if (!settable.includes(status)) {
    return res.status(409).json({
      error: status === 'in_production'
        ? 'Sales Order Generated is set when the order is booked, not by hand. Use → Book Order.'
        : 'Expired follows the validity date on its own. Change that date, or mark the proforma Cancelled.',
    });
  }
  const existing = db.prepare('SELECT customer_id FROM proforma_invoices WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Proforma invoice not found' });
  /**
   * A booked proforma's status is locked, like its content.
   *
   * This used to be exempt, and the exemption was written when
   * `advance_received` and `in_production` both came *after* the order existed
   * — so refusing them would have blocked the normal way forward. Neither is
   * true now: the advance is banked against the proforma **before** the order
   * is booked, and `in_production` *is* the booked state, set by
   * `syncProformaOrdered` rather than typed. What was left was a pill row that
   * could contradict the order sitting downstream of it, on the one document
   * whose content is otherwise frozen. It matches `POST /quotations/:id/status`
   * now, which has always been locked once a proforma answered it.
   *
   * The escape is the one every lock in this chain has: delete the order. A
   * deal that dies after booking is cancelled on the order, which carries its
   * own `cancelled` status and is deliberately never frozen.
   */
  const lockedStatus = lockError('proforma_invoices', id, 'given a new status');
  if (lockedStatus) return res.status(409).json({ error: lockedStatus });
  const blocked = blockUnapprovedTransition('proforma_invoices', id, String(status), req);
  if (blocked) return res.status(409).json({ error: blocked });
  // Clearing the remembered status by hand, as the quotation route does for
  // `status_before_expired`: whatever somebody sets now is theirs, so deleting
  // the order later must not overwrite a choice made after it was booked.
  // Belt and braces since the lock above landed — a status can now only be set
  // while there is no order, when there is nothing remembered to clear.
  db.prepare("UPDATE proforma_invoices SET status = ?, status_before_ordered = '' WHERE id = ?")
    .run(String(status), id);
  res.json(getFull(id));
});

/**
 * The team's private note, saved on its own rather than through the form.
 *
 * Same endpoint shape as the quotation's, and for the same reason: going
 * through the document's PUT would reset an approved proforma to
 * `not_submitted` (that is what `resetApprovalOnEdit` is for) and rewrite
 * every line item, when all that changed was a sentence nobody outside the
 * office will ever read.
 */
// Deliberately absent from `headerFields` above, exactly as on a quotation:
// only this endpoint writes the column. Letting the document's PUT carry it
// would mean a form saved from a stale draft could overwrite a note somebody
// typed in the panel a moment earlier.
proformasRouter.patch('/:id/internal-notes', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM proforma_invoices WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Proforma not found' });
  db.prepare('UPDATE proforma_invoices SET internal_notes = ? WHERE id = ?').run(String(req.body?.internal_notes ?? ''), id);
  res.json(getFull(id));
});

/**
 * Duplicate: the same proforma as a fresh document, under a **new** number.
 *
 * Same shape as the quotation's duplicate, and the same reasoning, with one
 * hazard of its own.
 *
 * **`order_id` must not carry across.** A proforma has no `pi_id` on the
 * order, so the link between the two lives on this column, and
 * `dispatchProgress()` walks it to decide how much of an order has been
 * billed. Copying it would point a second proforma at an order that already
 * has one — which is exactly what `POST /orders` refuses to do from the other
 * direction, because it orphans the first order's dispatch figures.
 *
 * **`quotation_id` does not either.** A duplicate is a separate offer, and two
 * proformas both claiming to be the one raised from a quotation makes "which
 * document came from this quote" unanswerable. The carry-forward endpoint
 * (`prefill/from-quotation/:id`) is how a proforma is properly attached to a
 * quotation, and it still is.
 *
 * Payments are not copied — they are money received against *that* document —
 * and, as on a quotation, the approval resets, internal notes stay behind, and
 * a validity date already past is dropped rather than carried into an offer
 * that lapses the moment it is sent.
 *
 * The number comes from the same series the source used: `is_export` is
 * copied, so an export proforma duplicates into the export series.
 */
proformasRouter.post('/:id/duplicate', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM proforma_invoices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing || !canAccessCustomer(req, Number(existing.customer_id))) return res.status(404).json({ error: 'Proforma not found' });
  const today = new Date().toISOString().slice(0, 10);
  const validity = String(existing.validity_date ?? '');
  const newId = transaction(() => {
    const number = nextNumber('proforma', {
      isExport: Number(existing.is_export) === 1,
      companyId: Number(existing.company_id),
      date: today,
    });
    const info = db.prepare(
      `INSERT INTO proforma_invoices (number, date, customer_id, company_id, consignee, ship_to_name, ship_to_gstin, notify_party, currency, freight, insurance, discount_pct, discount_flat, lead_time, bank_account, inco_terms, payment_terms, delivery_terms, validity_date, is_export, country_of_origin, port_of_loading, port_of_discharge, final_destination, container_count, partial_shipment, po_number, po_date, notify_party_2, method_of_despatch, quantity_tolerance, hs_code, prepared_by, remarks, tax_type, column_config, created_by, status, discount_amount, subtotal, tax_total, grand_total)
       SELECT ?, ?, customer_id, company_id, consignee, ship_to_name, ship_to_gstin, notify_party, currency, freight, insurance, discount_pct, discount_flat, lead_time, bank_account, inco_terms, payment_terms, delivery_terms, ?, is_export, country_of_origin, port_of_loading, port_of_discharge, final_destination, container_count, partial_shipment, po_number, po_date, notify_party_2, method_of_despatch, quantity_tolerance, hs_code, prepared_by, remarks, tax_type, column_config, ?, 'draft', discount_amount, subtotal, tax_total, grand_total
       FROM proforma_invoices WHERE id = ?`
    ).run(number, today, validity >= today ? validity : '', req.user!.id, id);
    const newId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO pi_items (pi_id, product_id, description, hsn_code, qty, unit, unit_price, tax_pct, amount, color, packs, pcs_per_pack, total_pcs, qty_20ft, qty_40ft, is_charge, custom1, custom2, custom3, image, sort_order)
       SELECT ?, product_id, description, hsn_code, qty, unit, unit_price, tax_pct, amount, color, packs, pcs_per_pack, total_pcs, qty_20ft, qty_40ft, is_charge, custom1, custom2, custom3, image, sort_order FROM pi_items WHERE pi_id = ?`
    ).run(newId, id);
    return newId;
  });
  res.status(201).json(getFull(newId));
});

proformasRouter.delete('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM proforma_invoices WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Proforma invoice not found' });
  const used = db.prepare('SELECT COUNT(*) AS c FROM commercial_invoices WHERE pi_id = ?').get(id) as { c: number };
  if (used.c > 0) return res.status(409).json({ error: 'Proforma has a commercial invoice and cannot be deleted' });
  const paid = db.prepare('SELECT COUNT(*) AS c FROM payments WHERE pi_id = ?').get(id) as { c: number };
  if (paid.c > 0) return res.status(409).json({ error: 'Proforma has recorded payments and cannot be deleted' });
  transaction(() => {
    db.prepare('DELETE FROM pi_items WHERE pi_id = ?').run(id);
    db.prepare('DELETE FROM proforma_invoices WHERE id = ?').run(id);
  });
  res.json({ ok: true });
});
