import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import { checkDocument } from '../services/documentChecks.js';
import { nextNumber, exportChangeError } from '../services/numbering.js';
import { clampDiscountFlat, clampDiscountPct, computeTotals, round2, type LineItemInput } from '../services/totals.js';
import { productionByOrder, ORDER_DUE, ORDER_DUE_FROM_JOBS } from '../services/production.js';
import { despatchedByOrder } from '../services/despatch.js';
import { orderMaterialCost } from '../services/costing.js';
import { orderAdvance, advanceForProforma, preDispatchDue } from '../services/receivables.js';
import { advanceBlockError } from '../services/despatchLimits.js';
import { withStock, orderLines, productDemand, countOrderLines, orderSearchClause,
  lineFacet, isFilterColumn, FILTERABLE, readLineFilters, pivotOrderLines, PIVOT_OTHER,
  type Filters, type OrderLine, type ProductDemand, statusClause } from '../services/orderLines.js';
import { productPlan, summarisePlan } from '../services/productPlan.js';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import { allows, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { scopeClause, canAccessCustomer, linkError, customerChangeError, raiseForError } from '../middleware/scope.js';
import { syncOrderStatus } from '../services/orderStatus.js';
import { returnedQtyByLine } from '../services/creditNotes.js';
import { syncOrderJobs } from '../services/orderJobs.js';
import { scheduleJobs, scheduleError, scheduleOrder } from '../services/orderSchedule.js';
import { notifyJobsRaised, notifyReleased } from '../services/handoffMail.js';
import { resolveCompanyId } from '../services/companies.js';
import { listBody, pageRequest } from '../services/pagination.js';
import { syncProformaOrdered, syncProformaUnordered, alreadyOrderedError,
  proformaLinkError, proformaUnlinkError, orderProforma,
  type LinkOrderRow, type LinkProformaRow } from '../services/documentChain.js';
import { blockUnapprovedConversion } from '../services/approval.js';
import { batchesForOrder } from '../services/batch.js';
import { readyLines } from '../services/dispatchReady.js';
import { deskApprovalError, setApproval } from '../services/dispatchApproval.js';
import { ORDER_IMPORT_FIELDS, buildOrderImport, type Lookups, type OrderBuildOptions } from '../services/orderImport.js';
import { decodeUpload } from '../services/productImport.js';


export const ordersRouter = Router();

const listSql = `
  SELECT o.*, c.name AS customer_name, c.country AS customer_country,
         co.company_name AS company_name,
         -- The date that stands, and whether it is the floor's rather than a
         -- promise: ORDER_DUE's own rule, decided here so the Promised column
         -- cannot hold a second reading of it. Rides this statement, so the
         -- list, accessible() and getFull all answer the same.
         ${ORDER_DUE('o')} AS due_date, ${ORDER_DUE_FROM_JOBS('o')} AS due_from_jobs,
         q.number AS quotation_number, u.name AS created_by_name
  FROM orders o
  JOIN customers c ON c.id = o.customer_id
  -- LEFT, not JOIN: a document must still list if its company row is gone.
  LEFT JOIN companies co ON co.id = o.company_id
  LEFT JOIN quotations q ON q.id = o.quotation_id
  LEFT JOIN users u ON u.id = o.created_by`;

interface OrderItemInput extends LineItemInput {
  code?: string;
  supplier?: string;
  scheduled_date?: string;
  dispatched_date?: string;
}

/**
 * How much of this order has actually shipped.
 *
 * Derived, never stored — the same rule the packing list and invoice balance
 * use. Walks every commercial invoice reachable from the order (linked
 * directly, or through a proforma raised from it) and sums invoice lines
 * against order lines **by position**, which is how the carry-forward chain
 * builds them.
 */
function dispatchProgress(orderId: number, items: { qty: number | null; unit_price: number }[]) {
  const invoices = db.prepare(
    `SELECT id FROM commercial_invoices
     WHERE order_id = ?
        OR pi_id IN (SELECT id FROM proforma_invoices WHERE order_id = ?)`
  ).all(orderId, orderId) as { id: number }[];

  const dispatched = items.map(() => 0);
  for (const inv of invoices) {
    const invItems = db.prepare(
      'SELECT qty FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id'
    ).all(inv.id) as { qty: number | null }[];
    invItems.forEach((it, i) => {
      if (i < dispatched.length && it.qty != null) dispatched[i] += it.qty;
    });
    /*
     * ...less anything that came back. A **return** credit note takes its
     * quantities off the line it credits, by the same position rule, so a line
     * returned in full reads as open again on the Billed figure. (Until
     * 2026-09-20 the order's *Completed* read this walk too; it reads the
     * dispatch record now, and a return does not re-open it.)
     *
     * An **adjustment** is excluded inside `returnedQtyByLine` rather than
     * here: it credits money against a line without anything moving, and
     * counting it would re-open the line for goods still with the buyer.
     */
    for (const [i, qty] of returnedQtyByLine(inv.id)) {
      if (i < dispatched.length) dispatched[i] -= qty;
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

/*
 * `req` is optional, and that is the safe direction: a caller without one
 * omits the batch block rather than leaking it. Same shape and same reason as
 * the commercial invoice's `despatches` key.
 */
function getFull(id: number, req?: AuthedRequest) {
  const order = db.prepare(`${listSql} WHERE o.id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!order) return undefined;
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY sort_order, id').all(id) as
    Record<string, unknown>[];
  const progress = dispatchProgress(id, items as unknown as { qty: number | null; unit_price: number }[]);
  // Production sits beside dispatch on every line, keyed by position like the
  // rest of the chain. A line with no work order reports `work_orders: 0`, so
  // the screen can say "not started" rather than "nothing made".
  const production = productionByOrder(id);
  // Physically sent, which is not the same question as invoiced — a lorry can
  // leave before the paperwork. Both are shown; neither is reconciled to the
  // other behind the user's back.
  const sent = despatchedByOrder(id);
  // Material actually issued against this order's jobs, at moving average.
  // Partial by nature — `jobs_without_issues` says how much of the order has
  // not drawn material yet, so a margin is not read off half a job.
  const cost = orderMaterialCost(id);
  order.material_cost = cost.material_cost;
  order.costing = cost;
  order.items = items.map((it, i) => ({
    ...it,
    ...progress.perLine[i],
    production: production.get(i) ?? { planned: 0, produced: 0, rejected: 0, balance: 0, work_orders: 0 },
    despatched: sent.get(i) ?? { qty: 0, packs: 0, trips: 0, last_date: '' },
  }));
  order.column_config = JSON.parse(String(order.column_config || '{}'));
  order.dispatched_value = progress.dispatched_value;
  order.pending_value = progress.pending_value;
  order.fully_dispatched = progress.fully_dispatched;
  order.any_dispatched = progress.any_dispatched;
  /*
   * What has actually been banked against the proforma this order was booked
   * from. Derived, never stored: the advance normally arrives *after* the
   * order exists, so a figure copied at booking would read zero on almost
   * every order — and `receivables.ts` owns the currency rule, so asking it is
   * what keeps the order page, the proforma page and the order PDF quoting one
   * figure instead of three.
   */
  order.advance = orderAdvance(id);
  /*
   * The figure is the order's own business and stays; the **rows behind it**
   * are the payment record, and Logistics and Production read this page while
   * holding `payment: none`. Absent, not empty — decided here rather than by
   * `useCan()` on the client, since a copy of the access table there is a
   * second policy and it drifts. The card is drawn only when the key arrived.
   */
  // Optional `req` omits the rows rather than leaking them, the safe direction
  // the `despatches` key below takes for the same reason.
  if (!req || !allows(req, 'payment')) delete (order.advance as { payments?: unknown }).payments;
  /*
   * What the terms require before the goods may leave — the advance, or the
   * whole value where they settle the balance before dispatch — against what
   * has arrived. It rides here so the dispatch form can say why the lorry is
   * held before somebody presses Save, the rule `despatchLimitError` follows
   * about its own ceiling and the reason the document forms carry `checks`.
   *
   * **Not gated on `payment`**, deliberately: the person recording the trip is
   * Logistics, which holds `payment: none`, and `advanceBlockError` refuses
   * their POST with this same sentence whatever the screen showed — so
   * withholding it would hide the reason and not the fact. It names a
   * percentage of a total this page already prints.
   */
  order.pre_dispatch_due = preDispatchDue(id);
  // What is still blank, in the words the PDF refuses with — listed on the
  // form above a quiet button rather than sprung on a click.
  order.checks = checkDocument('orders', id);
  /*
   * The identified lots made against this order, for the dispatch form's
   * picker — and **absent, not empty, for a caller who may not read them**,
   * the rule `customerSummary.ts` states.
   *
   * Gated on `qc` rather than on `output`: a lot and its certificate are
   * quality facts, and `qc: view` is precisely the *Verify COA Clearance*
   * permission the spec gives the Dispatch Lead, who is the person recording
   * the trip.
   *
   * **The gate binds on nobody under the current matrix, and is kept anyway.**
   * Measured across all five logins: every role that can read an order at all
   * — super admin, Sales, Logistics, Production — holds `qc: view`, and
   * Quality, which holds `qc: full`, holds `order: none` and never reaches
   * this route. So it is stated the way `exportOnlyInvoice` is stated: the
   * rule is written where the answer is decided, so that narrowing a cell
   * later narrows this with it rather than leaving a block nobody re-checked.
   * Decided here against `allows()` and never by `useCan()` on the client,
   * because a copy of the access table on the client is a second policy and
   * it drifts.
   */
  if (req && allows(req, 'qc')) order.batches = batchesForOrder(id);
  // Downstream documents raised from this order.
  order.proformas = db.prepare('SELECT id, number, date, status, grand_total FROM proforma_invoices WHERE order_id = ? ORDER BY id').all(id);
  order.invoices = db.prepare(
    `SELECT id, number, date, status, grand_total FROM commercial_invoices
     WHERE order_id = ? OR pi_id IN (SELECT id FROM proforma_invoices WHERE order_id = ?) ORDER BY id`
  ).all(id, id);
  return order;
}

const headerFields = [
  'date', 'customer_id', 'quotation_id', 'is_export', 'coa_required', 'order_through', 'spoc', 'po_number', 'po_date',
  'currency', 'tax_type', 'payment_terms', 'freight', 'insurance', 'discount_pct', 'discount_flat', 'inco_terms', 'container_count',
  'advance_due', 'advance_amount', 'advance_received_date', 'destination', 'port_of_discharge', 'transport', 'freight_terms',
  'promised_date', 'scheduled_date', 'revised_date', 'actual_production_date', 'remarks', 'notes',
] as const;

function headerValues(body: Record<string, unknown>, existing?: Record<string, unknown>) {
  const v = (f: string, def: unknown = '') => body[f] ?? existing?.[f] ?? def;
  return {
    date: String(v('date', new Date().toISOString().slice(0, 10))),
    customer_id: Number(v('customer_id', 0)),
    quotation_id: v('quotation_id', null) ? Number(v('quotation_id')) : null,
    is_export: Number(v('is_export', 0)) ? 1 : 0,
    // Read on a domestic order only — an export one always needs a
    // certificate, so the tick is not offered there and the gate does not
    // consult it. Stored all the same, so flipping an order to domestic
    // does not silently lose what somebody set.
    coa_required: Number(v('coa_required', 0)) ? 1 : 0,
    order_through: String(v('order_through')),
    spoc: String(v('spoc')),
    po_number: String(v('po_number')),
    po_date: String(v('po_date')),
    currency: String(v('currency', 'INR')),
    tax_type: String(v('tax_type', 'none')) as 'none' | 'cgst_sgst' | 'igst',
    payment_terms: String(v('payment_terms')),
    freight: Number(v('freight', 0)),
    insurance: Number(v('insurance', 0)),
    discount_pct: clampDiscountPct(v('discount_pct', 0)),
    discount_flat: clampDiscountFlat(v('discount_flat', 0)),
    inco_terms: String(v('inco_terms')),
    container_count: String(v('container_count')),
    advance_due: Number(v('advance_due', 0)),
    advance_amount: Number(v('advance_amount', 0)),
    advance_received_date: String(v('advance_received_date')),
    destination: String(v('destination')),
    port_of_discharge: String(v('port_of_discharge')),
    transport: String(v('transport')),
    freight_terms: String(v('freight_terms')),
    promised_date: String(v('promised_date')),
    scheduled_date: String(v('scheduled_date')),
    revised_date: String(v('revised_date')),
    actual_production_date: String(v('actual_production_date')),
    remarks: String(v('remarks')),
    notes: String(v('notes')),
  };
}

function saveItems(orderId: number, items: OrderItemInput[], taxType: 'none' | 'cgst_sgst' | 'igst', freight: number, insurance: number, currency: string, discountPct = 0, discountFlat = 0) {
  const totals = computeTotals(items, taxType, freight, insurance, currency, 0, discountPct, discountFlat);
  db.prepare('DELETE FROM order_items WHERE order_id = ?').run(orderId);
  const ins = db.prepare(
    `INSERT INTO order_items (order_id, product_id, description, hsn_code, code, qty, unit, unit_price, tax_pct, amount,
       color, packs, pcs_per_pack, total_pcs, qty_20ft, qty_40ft, is_charge, supplier, scheduled_date, dispatched_date, custom1, custom2, custom3, image, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  totals.items.forEach((it, i) => {
    const src = items[i] ?? {};
    ins.run(orderId, it.product_id ?? null, it.description, it.hsn_code ?? '', String(src.code ?? ''),
      it.qty ?? null, it.unit ?? 'unit', it.unit_price, it.tax_pct ?? 0, it.amount,
      it.color ?? '', it.packs ?? null, it.pcs_per_pack ?? null, it.total_pcs ?? null,
      it.qty_20ft ?? null, it.qty_40ft ?? null, it.is_charge ? 1 : 0,
      String(src.supplier ?? ''), String(src.scheduled_date ?? ''), String(src.dispatched_date ?? ''),
      it.custom1 ?? '', it.custom2 ?? '', it.custom3 ?? '', it.image ?? '', i);
  });
  db.prepare('UPDATE orders SET discount_amount = ?, subtotal = ?, tax_total = ?, grand_total = ? WHERE id = ?').run(
    totals.discount_amount, totals.subtotal, totals.tax_total, totals.grand_total, orderId
  );
}

/**
 * The per-order list's filters, built once so the list and its export cannot
 * drift apart — an export that quietly disagreed with the table it sits under
 * is worse than no export.
 */
function orderListWhere(req: AuthedRequest): { where: string[]; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const scope = scopeClause(req, 'o.customer_id');
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  const status = statusClause(req.query.status ? String(req.query.status) : undefined);
  if (status.sql) { where.push(status.sql); params.push(...status.params); }
  if (req.query.export === '1' || req.query.export === '0') { where.push('o.is_export = ?'); params.push(Number(req.query.export)); }
  // Narrow to one selling entity. Ignored when the group has just one.
  if (Number(req.query.company) > 0) { where.push('o.company_id = ?'); params.push(Number(req.query.company)); }
  // ?open=1 → the open book, which a blank `status` now means anyway; kept
  // for the dashboard's links and for a caller naming statuses as well.
  if (req.query.open === '1' && req.query.status) where.push("o.status NOT IN ('completed','cancelled')");
  // One box, one meaning across all three views — see `orderSearchClause`.
  // Without an item alias it asks whether *any* line on the order matches,
  // which is the same question put to a row that is one order rather than one
  // line. Server-side because the list is paged: filtering the rows already
  // fetched would search only the page in hand.
  const search = orderSearchClause(req.query.q as string | undefined);
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  return { where, params };
}

ordersRouter.get('/', (req: AuthedRequest, res) => {
  const { where, params } = orderListWhere(req);
  res.json(listBody<Record<string, unknown>>(req.query, {
    sql: `${listSql}${where.length ? ' WHERE ' + where.join(' AND ') : ''}`,
    order: 'ORDER BY o.date DESC, o.id DESC',
    params,
  // Lists show progress too, so the order book reads at a glance. Two queries
  // per row, which is why it runs after the page has been cut and not before.
  }, (rows) => rows.map((o) => {
    const items = db.prepare('SELECT qty, unit_price FROM order_items WHERE order_id = ? ORDER BY sort_order, id')
      .all(Number(o.id)) as { qty: number | null; unit_price: number }[];
    const p = dispatchProgress(Number(o.id), items);
    return { ...o, dispatched_value: p.dispatched_value, pending_value: p.pending_value, any_dispatched: p.any_dispatched };
  })));
});

/**
 * The order book one item at a time, and the same lines folded up per product.
 *
 * Declared **above** `/:id`: both are single-segment paths, so Express would
 * otherwise read "lines" as an order id. The `/prefill/...` routes below are
 * safe where they are only because they carry more than one segment.
 */
function lineFilters(req: AuthedRequest): Filters {
  const scope = scopeClause(req, 'customer_id');
  return {
    scopeSql: scope.sql || undefined,
    scopeParams: scope.params,
    status: req.query.status ? String(req.query.status) : undefined,
    isExport: req.query.export === '1' ? 1 : req.query.export === '0' ? 0 : undefined,
    companyId: Number(req.query.company) > 0 ? Number(req.query.company) : undefined,
    openOnly: req.query.open === '1',
    q: String(req.query.q ?? '').trim() || undefined,
    columns: readLineFilters(req.query as Record<string, unknown>),
  };
}

/**
 * What one column's tick list should offer, over the whole filtered book.
 *
 * Declared **above `/:id`**, the rule every sibling of `/lines` follows, or
 * Express reads "lines" as an order id. Scoped by `lineFilters` like the list
 * it describes, so an employee's dropdown names their own customers and no
 * more — a facet is a list of real values off real rows, and an unscoped one
 * would be a customer book handed out through a filter control.
 */
ordersRouter.get('/lines/facet', (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isFilterColumn(column)) return res.status(400).json({ error: `Not a filterable column: ${column}` });
  if (FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  res.json(lineFacet(lineFilters(req), column, { search: String(req.query.search ?? '') }));
});

ordersRouter.get('/lines', (req: AuthedRequest, res) => {
  const f = lineFilters(req);
  const p = pageRequest(req.query);
  // The shelf beside the demand — absent, not zero, for a caller without `fg`.
  const stock = allows(req, 'fg');
  if (!p) return res.json(stock ? withStock(orderLines(f)) : orderLines(f));
  const total = countOrderLines(f);
  const pages = Math.max(1, Math.ceil(total / p.limit));
  const page = Math.min(p.page, pages);
  const rows = orderLines(f, { limit: p.limit, offset: (page - 1) * p.limit });
  res.json({
    rows: stock ? withStock(rows) : rows,
    total, page, pages, limit: p.limit,
  });
});

/**
 * The same lines folded whichever way was asked for.
 *
 * Declared **above `/:id`** like every sibling of `/lines`, or Express reads
 * "lines" as an order id. Never paged, for the reason `/by-product` gives:
 * a total taken over one page of lines is not the total — and here the fold
 * is what keeps the answer small.
 *
 * Filters come from `lineFilters` unchanged, which is the whole point of
 * putting this on the order book rather than on the Reports page: scope, the
 * status picker, export/domestic, the company, the search box and all
 * fourteen column filters narrow the sheet without one control being
 * rebuilt, so the pivot folds exactly what the list beside it shows.
 *
 * `rows`, `rows2`, `col` and `measure` are each allowed to be blank or
 * unknown — the service falls back to its own default rather than throwing,
 * so a stale link cannot produce a sheet of nothing.
 */
ordersRouter.get('/lines/pivot', (req: AuthedRequest, res) => {
  const str = (k: string) => String(req.query[k] ?? '').trim();
  res.json(pivotOrderLines(lineFilters(req), {
    rows: [str('rows'), str('rows2')],
    column: str('col'),
    measure: str('measure'),
  }));
});

/**
 * Never paged, on purpose: this folds every matching line into one row per
 * product, and a total taken over one page of lines is not the total. It is
 * bounded by the catalogue rather than by trading volume, which is what makes
 * that affordable.
 */
ordersRouter.get('/by-product', (req: AuthedRequest, res) => {
  const rows = productDemand(lineFilters(req));
  res.json(allows(req, 'fg') ? withStock(rows) : rows);
});

/**
 * The same book folded **product → colour → work order** — the top of the
 * production planning hierarchy (2026-11-24, the client asking for a
 * product-wise planning system on exactly that shape).
 *
 * It sits here rather than on the work-orders router for one reason worth
 * stating: **the filters.** `lineFilters` already reads the thirteen column
 * dropdowns, the export/domestic tabs, the company picker, the status list and
 * the search box, so this screen narrows exactly as the order book beside it
 * does and a figure on it can never describe a different set of lines from the
 * one somebody filtered to. A second hand-built filter is how the two would
 * come to disagree.
 *
 * Declared **above `/:id`**: it is a single-segment path, so Express would
 * otherwise read "product-plan" as an order id — the trap `/lines` and
 * `/by-product` above it already sit here for.
 *
 * Gated by the mount (`order: view`), which is what Production holds — the
 * team that reads a production plan. It states quantities and dates and **no
 * money at all**, so it opens nothing the order book does not already show.
 */
ordersRouter.get('/product-plan', (req: AuthedRequest, res) => {
  const rows = productPlan(lineFilters(req));
  res.json({ rows, summary: summarisePlan(rows) });
});

/**
 * The order book as a spreadsheet — whichever of the three views is on screen.
 *
 * Declared above `/:id` for the same reason `/lines` is: Express would read
 * "export" as an order id.
 *
 * Three rules it follows. It exports the **whole filtered set, never a page**,
 * because a download that silently stopped at fifty rows is the kind of wrong
 * that is only discovered in a meeting. It goes through the **same filters as
 * the view it came from**, so what downloads is what was on screen. And it is
 * **scoped like every other read** — `lineFilters`/`orderListWhere` both apply
 * `scopeClause`, so an employee's export contains their customers and no more.
 */
const STATE_LABEL: Record<string, string> = {
  not_scheduled: 'Not scheduled', scheduled: 'Scheduled',
  partially_dispatched: 'Partially dispatched', fully_dispatched: 'Fully dispatched',
};

const lineColumns: Column<OrderLine>[] = [
  { header: 'Order', value: (r) => r.order_number },
  { header: 'Date', value: (r) => r.date, type: 'date' },
  { header: 'Customer', value: (r) => r.customer_name },
  { header: 'Issued by', value: (r) => r.company_name },
  // Blank on a domestic order, which discharges at no port.
  { header: 'Dest port', value: (r) => r.port_of_discharge },
  { header: 'Product', value: (r) => r.product_name ?? '' },
  { header: 'Item', value: (r) => r.description },
  { header: 'Code', value: (r) => r.code },
  { header: 'Colour', value: (r) => r.color },
  { header: 'Unit', value: (r) => r.unit },
  { header: 'Qty', value: (r) => r.ordered, type: 'number' },
  { header: 'Made', value: (r) => r.made, type: 'number' },
  { header: 'Sent', value: (r) => r.sent, type: 'number' },
  { header: 'Balance', value: (r) => (r.ordered ? Math.max(0, r.ordered - r.sent) : ''), type: 'number' },
  { header: 'Billed', value: (r) => r.billed, type: 'number' },
  { header: 'In stock', value: (r) => r.in_stock ?? '', type: 'number' },
  // What the screen's two date columns say since 2026-09-25 — the floor's
  // own, the date that stands on each of the line's jobs. The order's own two
  // stay beside them: the download is the wider record, the call this file
  // already makes about Made, Billed and In stock.
  { header: 'Start Date', value: (r) => r.job_start ?? '', type: 'date' },
  { header: 'End Date', value: (r) => r.job_end ?? '', type: 'date' },
  { header: 'Original Production Date', value: (r) => r.promised_date, type: 'date' },
  { header: 'Revised Production Date', value: (r) => r.revised_date, type: 'date' },
  { header: 'State', value: (r) => STATE_LABEL[r.state] ?? r.state },
  // Beside Amount and the Unit column above, which is the basis it is quoted
  // in — a rate without one is a thousandfold ambiguous on this book.
  { header: 'Rate', value: (r) => r.unit_price, type: 'money' },
  { header: 'Amount', value: (r) => r.amount, type: 'money' },
  { header: 'Currency', value: (r) => r.currency },
  { header: 'Type', value: (r) => (r.is_export ? 'Export' : 'Domestic') },
  { header: 'Order status', value: (r) => r.order_status },
  { header: 'SPOC', value: (r) => r.spoc },
];

const productColumns: Column<ProductDemand>[] = [
  { header: 'Product', value: (r) => r.description },
  { header: 'Code', value: (r) => r.code },
  { header: 'Colour', value: (r) => r.color },
  { header: 'Unit', value: (r) => r.unit },
  { header: 'On order', value: (r) => r.ordered, type: 'number' },
  { header: 'Made', value: (r) => r.made, type: 'number' },
  { header: 'Shipped', value: (r) => r.shipped, type: 'number' },
  { header: 'To ship', value: (r) => r.to_ship, type: 'number' },
  { header: 'In stock', value: (r) => r.in_stock ?? '', type: 'number' },
  { header: 'Orders', value: (r) => r.orders, type: 'number' },
  { header: 'Next due', value: (r) => r.next_due, type: 'date' },
];

type OrderRow = Record<string, unknown>;
const orderColumns: Column<OrderRow>[] = [
  { header: 'Order', value: (r) => String(r.number ?? '') },
  { header: 'Date', value: (r) => String(r.date ?? ''), type: 'date' },
  { header: 'Customer', value: (r) => String(r.customer_name ?? '') },
  { header: 'Issued by', value: (r) => (r.company_name == null ? '' : String(r.company_name)) },
  { header: 'Dest port', value: (r) => String(r.port_of_discharge ?? '') },
  // Beside the screen's own column (2026-11-14): who pays the freight and who
  // insures it is a fact about the deal, and the file has to hold what the
  // table above it holds.
  { header: 'INCO', value: (r) => String(r.inco_terms ?? '') },
  { header: 'PO number', value: (r) => String(r.po_number ?? '') },
  { header: 'PO date', value: (r) => String(r.po_date ?? ''), type: 'date' },
  { header: 'Promised', value: (r) => String(r.promised_date ?? ''), type: 'date' },
  { header: 'Status', value: (r) => String(r.status ?? '') },
  { header: 'Type', value: (r) => (Number(r.is_export) ? 'Export' : 'Domestic') },
  { header: 'Currency', value: (r) => String(r.currency ?? '') },
  { header: 'Total', value: (r) => Number(r.grand_total ?? 0), type: 'money' },
  { header: 'Dispatched value', value: (r) => Number(r.dispatched_value ?? 0), type: 'money' },
  { header: 'Pending value', value: (r) => Number(r.pending_value ?? 0), type: 'money' },
];

ordersRouter.get('/export', (req: AuthedRequest, res) => {
  const view = String(req.query.view ?? 'lines');

  let sheet: string;
  let book: Buffer;
  if (view === 'by-product') {
    sheet = 'By product';
    book = buildXlsx(sheet, productColumns, allows(req, 'fg') ? withStock(productDemand(lineFilters(req))) : productDemand(lineFilters(req)));
  } else if (view === 'pivot') {
    /*
     * The pivot as a grid of values, which is what `pivotXlsx` already ships
     * for the Reports sheets: `buildXlsx` writes one sheet and four cell
     * kinds and knows nothing about Excel PivotTables, so the file is the
     * sheet that was on screen rather than a thing to re-pivot. The download
     * holds what the screen holds — the same `lineFilters`, and the same
     * fold, including the capped column and its `Other`.
     */
    sheet = 'Sales order pivot';
    const p = pivotOrderLines(lineFilters(req), {
      rows: [String(req.query.rows ?? ''), String(req.query.rows2 ?? '')],
      column: String(req.query.col ?? ''),
      measure: String(req.query.measure ?? ''),
    });
    /*
     * On screen the page labels the raw values, since it already owns those
     * words for its own pills — but a spreadsheet has no page, and a column
     * headed `0` says nothing. So the two dimensions whose raw value is not
     * readable are spelled out here, `state` through the very map the lines
     * export beside this one already uses. `status` is deliberately left raw,
     * the call that export makes about every stored status.
     */
    const TRADE_LABEL: Record<string, string> = { '1': 'Export', '0': 'Domestic' };
    const value = (dim: string, k: string) => (dim === 'state' ? STATE_LABEL[k] ?? k
      : dim === 'trade' ? TRADE_LABEL[k] ?? k : k);
    const label = (dim: string) => (k: string) => (k === PIVOT_OTHER ? 'Other' : value(dim, k) || '(blank)');
    const colLabel = label(p.column);
    const dimLabel = (k: string) => p.dimensions.find((d) => d.key === k)?.label ?? k;
    const kind = p.money ? 'money' as const : 'number' as const;
    const cols: Column<Record<string, unknown>>[] = [
      ...p.rows.map((k, i) => ({ header: dimLabel(k), value: (r: Record<string, unknown>) => String(r[`k${i}`] ?? '') })),
      // Only where it means something: a sheet of pieces adds across
      // currencies and is drawn once.
      ...(p.money ? [{ header: 'Currency', value: (r: Record<string, unknown>) => String(r.currency ?? '') }] : []),
      ...p.columns.map((c) => ({
        header: colLabel(c),
        // Blank, never zero — a cell nothing fell into is not a nil figure.
        value: (r: Record<string, unknown>) => (r[`c:${c}`] as number | undefined) ?? null,
        type: kind,
      })),
      { header: 'Total', value: (r: Record<string, unknown>) => r.total as number, type: kind },
    ];
    const rows: Record<string, unknown>[] = [];
    for (const g of p.grids) {
      for (const r of g.rows) {
        const row: Record<string, unknown> = { currency: g.currency, total: r.total };
        r.keys.forEach((k, i) => { row[`k${i}`] = label(p.rows[i])(k); });
        for (const c of p.columns) if (r.cells[c] != null) row[`c:${c}`] = r.cells[c];
        rows.push(row);
      }
      const total: Record<string, unknown> = { currency: g.currency, total: g.total, k0: 'Grand Total' };
      for (const c of p.columns) if (g.cells[c] != null) total[`c:${c}`] = g.cells[c];
      rows.push(total);
    }
    book = buildXlsx(sheet, cols, rows);
  } else if (view === 'orders') {
    sheet = 'Sales orders';
    const { where, params } = orderListWhere(req);
    const rows = db
      .prepare(`${listSql}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY o.date DESC, o.id DESC`)
      .all(...(params as never[])) as OrderRow[];
    // The same per-row decoration the list does, so the two columns that are
    // derived rather than stored are in the download as well.
    for (const o of rows) {
      const items = db.prepare('SELECT qty, unit_price FROM order_items WHERE order_id = ? ORDER BY sort_order, id')
        .all(Number(o.id)) as { qty: number | null; unit_price: number }[];
      const p = dispatchProgress(Number(o.id), items);
      o.dispatched_value = p.dispatched_value;
      o.pending_value = p.pending_value;
    }
    book = buildXlsx(sheet, orderColumns, rows);
  } else {
    sheet = 'Sales order lines';
    // No page argument: the whole filtered set.
    book = buildXlsx(sheet, lineColumns, allows(req, 'fg') ? withStock(orderLines(lineFilters(req))) : orderLines(lineFilters(req)));
  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${attachmentName(sheet)}"`);
  res.send(book);
});

/* ---------------------------------------------------------------- *
 * Loading a backlog from a spreadsheet.
 *
 * Declared **above `/:id`**, or Express reads "import" as an order id — the
 * rule `/export` already follows one block up.
 *
 * All three are POSTs but for `fields`, so the mount's `requireFunction`
 * settles the guard at `order: full`: the preview writes nothing, but it
 * reads the customer book and the catalogue and is part of an act that does.
 * `services/orderImport.ts` states what this deliberately does not do.
 * ---------------------------------------------------------------- */

/** The columns an import can fill, so the client can draw the mapping UI. */
ordersRouter.get('/import/fields', (_req, res) => {
  res.json(ORDER_IMPORT_FIELDS.map(({ key, label, scope, required }) => ({ key, label, scope, required: !!required })));
});

/**
 * What this caller may attach an order to. Scoped like every other read, so a
 * Sales login cannot book a backlog onto somebody else's customer by typing
 * their name into a sheet — the name simply will not match.
 */
function importLookups(req: AuthedRequest): Lookups {
  const scope = scopeClause(req, 'id');
  return {
    customers: db.prepare(
      `SELECT id, name, currency, country, is_export FROM customers${scope.sql ? ` WHERE ${scope.sql}` : ''}`
    ).all(...(scope.params as never[])) as unknown as Lookups['customers'],
    products: db.prepare(
      'SELECT id, name, color, pcs_per_pack, hsn_code, unit, unit_price FROM products'
    ).all() as unknown as Lookups['products'],
    orderNumbers: new Map(
      (db.prepare('SELECT id, number FROM orders').all() as { id: number; number: string }[])
        .map((o) => [String(o.number).trim().toLowerCase(), o.id])
    ),
  };
}

function importOptions(body: Record<string, unknown>): OrderBuildOptions {
  return {
    sheet: body.sheet ? String(body.sheet) : undefined,
    headerRow: body.header_row !== undefined && body.header_row !== null ? Number(body.header_row) : undefined,
    mapping: (body.mapping ?? undefined) as OrderBuildOptions['mapping'],
    quantityBasis: body.quantity_basis === 'billing' ? 'billing' : 'pieces',
    rateBasis: body.rate_basis === 'per_1000' ? 'per_1000' : 'per_piece',
    statusActions: (body.status_actions ?? undefined) as OrderBuildOptions['statusActions'],
  };
}

function readImport(req: AuthedRequest) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!body.file) throw new Error('No file was uploaded');
  const buf = decodeUpload(String(body.file));
  if (!buf.length) throw new Error('That file appears to be empty');
  return buildOrderImport(buf, String(body.filename ?? ''), importLookups(req), importOptions(body));
}

/** Dry run: exactly what would be booked, and why each skipped order is skipped. */
ordersRouter.post('/import/preview', (req: AuthedRequest, res) => {
  try {
    res.json(readImport(req));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Could not read that file' });
  }
});

/** Apply it. The file is re-parsed, so the result is the preview, not a copy of it. */
ordersRouter.post('/import', (req: AuthedRequest, res) => {
  let result;
  try {
    result = readImport(req);
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'Could not read that file' });
  }
  if (result.mapping.number === undefined || result.mapping.number < 0) {
    return res.status(400).json({ error: 'Choose which column holds the order number before importing' });
  }
  if (result.summary.create === 0) {
    return res.status(400).json({ error: 'Nothing to import — every order was skipped' });
  }

  /*
   * One transaction for the whole load. A backlog is one act: half of it
   * written, with nothing to say which half, is worse than none of it — and
   * re-running the import is then safe, since every number now on file is
   * skipped by name.
   */
  const numbers = transaction(() => {
    const written: string[] = [];
    let closed = 0;
    for (const o of result.orders) {
      if (o.action !== 'create' || !o.customer_id) continue;
      const companyId = resolveCompanyId(null, o.customer_id);
      const h = headerValues({
        date: o.date || new Date().toISOString().slice(0, 10),
        customer_id: o.customer_id,
        is_export: o.is_export,
        currency: o.currency,
        tax_type: o.tax_type,
        po_number: o.po_number,
        po_date: o.po_date,
        promised_date: o.promised_date,
        revised_date: o.revised_date,
        payment_terms: o.payment_terms,
        inco_terms: o.inco_terms,
        // One column on the sheet, and which of ours it means depends on where
        // the goods are going: a port on an export, a delivery town at home.
        [o.is_export ? 'port_of_discharge' : 'destination']: o.destination,
        spoc: o.spoc,
        order_through: o.order_through,
        remarks: o.remarks,
      });
      const info = db.prepare(
        `INSERT INTO orders (number, company_id, ${headerFields.join(', ')}, created_by, column_config, status)
         VALUES (?, ?, ${headerFields.map(() => '?').join(', ')}, ?, ?, ?)`
      ).run(
        o.number, companyId,
        ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
        req.user!.id, JSON.stringify({}), o.import_status || 'pending'
      );
      const id = Number(info.lastInsertRowid);
      saveItems(id, o.lines as OrderItemInput[], h.tax_type, 0, 0, h.currency);
      /*
       * An order the sheet still calls live is a booked order: it raises its
       * jobs like any other, and not raising them would last only until the
       * next restart, when `raiseJobsForOpenOrders()` would raise them anyway.
       *
       * One the sheet calls delivered or cancelled raises **none** — there is
       * nothing left to make, and the status written above stands because a
       * person's status is a floor the derived one builds on (the boot pass
       * skips completed and cancelled orders too, so none appear later).
       */
      if (!o.import_status) {
        syncOrderJobs(id, req.user!.id);
        syncOrderStatus(id);
      }
      written.push(o.number);
      if (o.import_status) closed++;
    }
    return { written, closed };
  });

  res.json({
    created: numbers.written.length,
    closed: numbers.closed,
    lines: result.summary.lines,
    skipped: result.summary.skip,
    numbers: numbers.written.slice(0, 50),
    sheet: result.sheet,
  });
});

/**
 * What the sales desk has still to release for dispatch.
 *
 * Asked for 2026-10-08: *"When a product is ready, it should be first be
 * approved by the SPOC of that order, if he approves then it should go to
 * ready to dispatch tab so that logistic person can record dispatch."* This is
 * the SPOC's half of that; Logistics' half is `GET /despatches/ready`, and
 * **both call `readyLines`**, so the two queues are one answer read by two
 * audiences rather than two definitions of what is made.
 *
 * **Declared above `/:id`**, or Express reads "dispatch-approval" as an order
 * id — the trap `/export` already sits above that route for.
 *
 * Guarded **`order: full` explicitly rather than leaning on the mount**, which
 * lets any GET through on `view`: Logistics and Production both hold `view` on
 * the order book, and this is the desk's own worklist. They still see what is
 * waiting, with the reason, on the Ready to dispatch tab — the rule a line
 * held by an unpaid advance already follows.
 */
ordersRouter.get('/dispatch-approval', requirePermission('order', 'full'), (req: AuthedRequest, res) => {
  const { rows, awaiting } = readyLines(req);
  res.json({ rows: rows.filter((r) => r.awaiting > 0), awaiting });
});

/**
 * The same answer, counted — what the sidebar badge reads each minute.
 *
 * The same function rather than a second, cheaper SQL: two definitions of
 * "awaiting release" is how a badge comes to disagree with the list it opens.
 */
ordersRouter.get('/dispatch-approval/count', requirePermission('order', 'full'), (req: AuthedRequest, res) => {
  const { rows, awaiting } = readyLines(req);
  res.json({ awaiting, mine: rows.filter((r) => r.awaiting > 0 && r.may_approve).length });
});

/**
 * Release finished goods on one order's lines, or withdraw a release.
 *
 * `{ lines: [{ order_line, qty? }], note? }`. **`qty` omitted means everything
 * currently made and not yet sent**, which is what the button on the queue
 * sends and means nobody has to type a figure; an explicit `qty` releases part
 * of it, and **`0` withdraws**, which has to stay possible — an approval has
 * no artefact out in the world and one that could not be taken back would be
 * the trap-with-no-way-out this codebase has built exactly once.
 *
 * **One transaction for the whole press**, because an order's lines are signed
 * off together: half an order released, with nothing to say which half, is
 * worse than none.
 *
 * `order: full` through the mount — a write needs it — and then
 * `deskApprovalError` on top, which is where the client's *"the SPOC of that
 * order"* actually bites.
 *
 * **And the money is put in front of them here** (2026-10-17: *"if advance is
 * not received the SPOC should get a warning about it but he can decide
 * whether to release it or not when he clicks the release button"*). An
 * unpaid advance used to hold the line in Logistics' queue, which put the
 * decision in front of the one team that holds `payment: none` and cannot
 * take it. It is a **409 naming the shortfall** now, answered by sending
 * `confirm_advance: true` — refused rather than merely warned about, so the
 * waiver `advanceBlockError` then grants is always somebody's deliberate act
 * and not a side effect of a button press. Withdrawing a release is never
 * asked, there being no money question in taking a decision back.
 */
ordersRouter.post('/:id/dispatch-approval', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const order = db.prepare('SELECT id, number, customer_id, spoc FROM orders WHERE id = ?').get(id) as
    { id: number; number: string; customer_id: number; spoc: string } | undefined;
  if (!order || !canAccessCustomer(req, Number(order.customer_id))) {
    return res.status(404).json({ error: 'Sales order not found' });
  }

  // Whose order it is. 403 rather than 409: this is about the caller, not
  // about the record not supporting the claim.
  const deskError = deskApprovalError(req, String(order.spoc ?? ''));
  if (deskError) return res.status(403).json({ error: deskError });

  const input = Array.isArray(req.body?.lines) ? req.body.lines : null;
  if (!input || input.length === 0) {
    return res.status(400).json({ error: 'Name at least one order line to release.' });
  }
  const note = String(req.body?.note ?? '').trim();

  // What is actually outstanding on this order, from the queue's own rule —
  // so "release everything made" cannot mean a different figure here from the
  // one the person was looking at.
  const queue = new Map(
    readyLines(req).rows.filter((r) => r.order_id === id).map((r) => [r.order_line, r]),
  );

  const writes: { line: number; qty: number }[] = [];
  for (const raw of input) {
    const line = Number(raw?.order_line);
    if (!Number.isInteger(line) || line < 0) {
      return res.status(400).json({ error: `Not an order line: ${JSON.stringify(raw?.order_line)}` });
    }
    if (writes.some((w) => w.line === line)) {
      return res.status(400).json({ error: `Line ${line + 1} is named twice.` });
    }
    const row = queue.get(line);
    const withdrawing = raw?.qty !== undefined && Number(raw.qty) <= 0;
    if (!row) {
      // Withdrawing is still allowed on a line that has left the queue — goods
      // may have gone since — but there is nothing to release on one.
      if (!withdrawing) {
        return res.status(409).json({ error: `Nothing is waiting to be released on line ${line + 1}.` });
      }
      writes.push({ line, qty: 0 });
      continue;
    }
    if (withdrawing) { writes.push({ line, qty: 0 }); continue; }
    /*
     * Clamped to what the floor has actually made. A figure beyond that would
     * release pieces that do not exist — `readyLines` caps it on the way out
     * anyway, so storing a larger number would only be a figure nobody can
     * read back.
     */
    const supply = Math.min(row.made, row.ordered);
    const asked = raw?.qty === undefined ? supply : Number(raw.qty);
    if (!Number.isFinite(asked)) {
      return res.status(400).json({ error: `Not a quantity: ${JSON.stringify(raw?.qty)}` });
    }
    writes.push({ line, qty: Math.min(round2(asked), supply) });
  }

  /*
   * The advance, where the order's own terms ask for one. Asked of the order
   * rather than of these lines — `advanceBlockError` waives itself for lines
   * already released, and the whole point here is to report the shortfall to
   * the person about to release them.
   */
  const releasing = writes.some((w) => w.qty > 0);
  const unpaid = releasing ? advanceBlockError(id) : null;
  if (unpaid && req.body?.confirm_advance !== true) {
    return res.status(409).json({ error: unpaid, needs: 'advance' });
  }

  /*
   * What was knowingly overridden, kept on the row beside who and when — a
   * waiver with nothing to say it happened is the one thing this codebase
   * refuses. The caller's own note follows it rather than being replaced.
   */
  const stored = unpaid
    ? ['Released with the advance still outstanding.', note].filter(Boolean).join(' ')
    : note;

  transaction(() => {
    for (const w of writes) setApproval(id, w.line, w.qty, req.user?.id ?? null, stored);
  });

  const after = readyLines(req).rows.filter((r) => r.order_id === id);
  res.json({
    order_id: id,
    number: order.number,
    lines: writes.map((w) => ({ order_line: w.line, approved_qty: w.qty })),
    rows: after,
  });

  /*
   * Logistics plan the trip and raise the paperwork; Quality hears only about
   * a line the QC gate is actually holding. Read off `after`, which is the
   * queue's own answer rather than a second opinion about the same lines —
   * `held` on a line just released carries `qcBlockError`'s sentence, the
   * "not yet released" branch being unreachable once it is.
   */
  const label = (r: { product_name: string | null; description: string }) =>
    r.product_name || r.description || 'this line';
  const releasedNow = new Set(writes.filter((w) => w.qty > 0).map((w) => w.line));
  if (releasedNow.size) {
    const mine = after.filter((r) => releasedNow.has(r.order_line));
    notifyReleased(
      id,
      mine.map((r) => ({ item: label(r), qty: r.ready || r.approved })),
      mine.filter((r) => r.held).map((r) => ({ item: label(r), reason: r.held! })),
      req.user?.id ?? null,
    );
  }
});

ordersRouter.get('/:id', (req: AuthedRequest, res) => {
  const o = getFull(Number(req.params.id), req);
  if (!o || !canAccessCustomer(req, Number(o.customer_id))) return res.status(404).json({ error: 'Sales order not found' });
  res.json(o);
});

// Prefill payload for booking an order from an accepted quotation.
ordersRouter.get('/prefill/from-quotation/:quotationId', (req: AuthedRequest, res) => {
  const qid = Number(req.params.quotationId);
  const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(qid) as Record<string, unknown> | undefined;
  if (!q || !canAccessCustomer(req, Number(q.customer_id))) return res.status(404).json({ error: 'Quotation not found' });
  const items = db.prepare('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY sort_order, id').all(qid);
  res.json({
    quotation_id: qid,
    customer_id: q.customer_id,
    company_id: q.company_id,
    currency: q.currency,
    tax_type: q.tax_type,
    is_export: q.is_export,
    payment_terms: q.payment_terms,
    inco_terms: q.inco_terms,
    container_count: q.container_count,
    freight: q.freight,
    insurance: q.insurance,
    /*
     * The discount carries forward with the money it reduces. Without it the
     * next document's total jumps back up and contradicts the one the buyer is
     * holding — which is why the column is on all four selling documents and
     * not only the two whose forms offer the field.
     */
    discount_pct: q.discount_pct ?? 0,
    discount_flat: q.discount_flat ?? 0,
    spoc: q.prepared_by,
    column_config: JSON.parse(String(q.column_config || '{}')),
    items,
  });
});

/**
 * Prefill payload for booking an order from a proforma the buyer has confirmed.
 *
 * The advance is deliberately not carried across. A payment recorded against
 * the proforma stays there — `services/receivables.ts` allocates it to the
 * invoices raised from that proforma, and copying the figure onto the order as
 * well would show the same money twice on the dashboard.
 */
ordersRouter.get('/prefill/from-proforma/:piId', (req: AuthedRequest, res) => {
  const piId = Number(req.params.piId);
  const pi = db.prepare('SELECT * FROM proforma_invoices WHERE id = ?').get(piId) as Record<string, unknown> | undefined;
  if (!pi || !canAccessCustomer(req, Number(pi.customer_id))) return res.status(404).json({ error: 'Proforma invoice not found' });
  // Both said now rather than after the form is filled in. commit: false — a
  // GET must not approve anything just by being asked.
  const ordered = alreadyOrderedError(piId);
  if (ordered) return res.status(409).json({ error: ordered });
  const unapproved = blockUnapprovedConversion('proforma_invoices', piId, req, false);
  if (unapproved) return res.status(409).json({ error: unapproved });
  const items = db.prepare('SELECT * FROM pi_items WHERE pi_id = ? ORDER BY sort_order, id').all(piId);
  res.json({
    // Echoed back on save so the proforma can be pointed at the new order.
    pi_id: piId,
    quotation_id: pi.quotation_id,
    customer_id: pi.customer_id,
    company_id: pi.company_id,
    currency: pi.currency,
    tax_type: pi.tax_type,
    is_export: pi.is_export,
    payment_terms: pi.payment_terms,
    // `advance_due` is no longer prefilled (2026-09-17): the order form has
    // no box for it, and a figure copied into a column nobody can see is the
    // header-freight hazard. `advanceDueFrom` below is kept for the day the
    // figure is wanted again; the terms themselves carry across.
    /*
     * What has already been banked, in the same shape `GET /orders/:id`
     * returns, so the form shows one thing before and after the first save.
     * Not a draft field: there is nothing to store, and an advance paid
     * before the order is raised must not read as zero on the screen where
     * the order is being created.
     */
    advance: advanceForProforma(piId),
    inco_terms: pi.inco_terms,
    container_count: pi.container_count,
    freight: pi.freight,
    insurance: pi.insurance,
    // See the note on `prefill/from-quotation` above.
    discount_pct: pi.discount_pct ?? 0,
    discount_flat: pi.discount_flat ?? 0,
    destination: pi.final_destination,
    port_of_discharge: pi.port_of_discharge,
    po_number: pi.po_number,
    po_date: pi.po_date,
    spoc: pi.prepared_by,
    column_config: JSON.parse(String(pi.column_config || '{}')),
    items,
  });
});

ordersRouter.post('/', (req: AuthedRequest, res) => {
  const body = req.body ?? {};
  if (!body.customer_id) return res.status(400).json({ error: 'Customer is required' });
  // Any customer in the book may be quoted, ordered or invoiced for — see
  // `raiseForError`. Ownership decides whose documents you *read*, and raising
  // one puts that customer in your book, so you keep what you raised. A
  // **disabled** customer is refused there, in its own words.
  const noCustomer = raiseForError(req, Number(body.customer_id));
  if (noCustomer) return res.status(400).json({ error: noCustomer });
  const h = headerValues(body);
  const link = linkError(req, 'quotations', h.quotation_id, h.customer_id, 'Quotation');
  if (link) return res.status(404).json({ error: link });
  // Booking the order locks the proforma, so an unapproved one would be frozen
  // unapproved. A manager booking it approves it in the same action.
  if (body.pi_id) {
    // A proforma is booked once. Enforced here and not only on the prefill,
    // since the prefill is a GET the form can be got past — and because the
    // claim below silently declines rather than failing, so without this the
    // order was created and simply left unlinked.
    const ordered = alreadyOrderedError(Number(body.pi_id));
    if (ordered) return res.status(409).json({ error: ordered });
    const unapproved = blockUnapprovedConversion('proforma_invoices', Number(body.pi_id), req);
    if (unapproved) return res.status(409).json({ error: unapproved });
  }
  // Fixed at creation: the number below comes from this company's series.
  const companyId = resolveCompanyId(body.company_id, Number(body.customer_id));
  const id = transaction(() => {
    const number = nextNumber('order', { isExport: h.is_export === 1, companyId, date: h.date });
    const info = db.prepare(
      `INSERT INTO orders (number, company_id, ${headerFields.join(', ')}, created_by, column_config, status)
       VALUES (?, ?, ${headerFields.map(() => '?').join(', ')}, ?, ?, ?)`
    ).run(
      number,
      companyId,
      ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
      req.user!.id,
      JSON.stringify(body.column_config ?? {}),
      String(body.status ?? 'pending')
    );
    const id = Number(info.lastInsertRowid);
    saveItems(id, (body.items ?? []) as OrderItemInput[], h.tax_type, h.freight, h.insurance, h.currency, h.discount_pct, h.discount_flat);

    /**
     * Booked from a proforma: point that proforma at this order.
     *
     * The link lives on `proforma_invoices.order_id`, not on the order — which
     * is what `dispatchProgress()` already walks to find invoices raised
     * through a proforma, so tracking works with no schema change.
     *
     * Only claimed when the proforma is unattached. A proforma that already
     * names an order keeps it: re-pointing it would silently orphan the first
     * order's dispatch figures.
     */
    if (body.pi_id) {
      const pi = db.prepare('SELECT customer_id, order_id FROM proforma_invoices WHERE id = ?')
        .get(Number(body.pi_id)) as { customer_id: number; order_id: number | null } | undefined;
      // Same customer as well as in scope: a proforma raised for one buyer must
      // not end up carrying another buyer's order.
      if (pi && pi.order_id == null && canAccessCustomer(req, pi.customer_id)
        && Number(pi.customer_id) === Number(h.customer_id)) {
        db.prepare('UPDATE proforma_invoices SET order_id = ? WHERE id = ?').run(id, Number(body.pi_id));
        // Booking the order confirms the proforma and freezes its content.
        syncProformaOrdered(Number(body.pi_id));
      }
    }
    // The order owns its jobs: one per goods line, raised here in the same
    // transaction the way the invoice raises its packing list. See
    // `services/orderJobs.ts` for why this is not an MRP.
    syncOrderJobs(id, req.user!.id);
    return id;
  });
  syncOrderStatus(id);
  res.status(201).json(getFull(id, req));
  // The next desk's turn: jobs exist now and have no dates. Fired after the
  // response, the audit middleware's own shape — a notification is never
  // worth failing a booking for.
  notifyJobsRaised(id, req.user?.id ?? null);
});

ordersRouter.put('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const body = req.body ?? {};
  const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing || !canAccessCustomer(req, Number(existing.customer_id))) return res.status(404).json({ error: 'Sales order not found' });
  const h = headerValues(body, existing);
  const moved = customerChangeError(
    req, existing.customer_id as number, h.customer_id, existing.created_by as number | null
  );
  if (moved) return res.status(400).json({ error: moved });
  // The number was drawn from the export or the domestic series and is never
  // reissued, so the flag cannot move after the fact without leaving the two
  // disagreeing. 409, not 403: it is a conflict with what is already on file.
  const retyped = exportChangeError('order', existing, (req.body ?? {}).is_export);
  if (retyped) return res.status(409).json({ error: retyped });
  const link = linkError(req, 'quotations', h.quotation_id, h.customer_id, 'Quotation');
  if (link) return res.status(404).json({ error: link });
  transaction(() => {
    db.prepare(
      `UPDATE orders SET number = ?, column_config = ?, ${headerFields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`
    ).run(
      String(body.number ?? existing.number),
      JSON.stringify(body.column_config ?? JSON.parse(String(existing.column_config || '{}'))),
      ...(headerFields.map((f) => (h as Record<string, unknown>)[f]) as never[]),
      id
    );
    if (Array.isArray(body.items)) {
      saveItems(id, body.items as OrderItemInput[], h.tax_type, h.freight, h.insurance, h.currency, h.discount_pct, h.discount_flat);
      // A new line gets its job, a corrected quantity moves an untouched one,
      // a line that is gone cancels its unstarted job. The floor's own
      // arrangements are left alone — `syncOrderJobs` says exactly where.
      syncOrderJobs(id, req.user!.id);
    }
  });
  // Changing what was ordered changes whether it has all been billed: asking
  // for more than has shipped re-opens an order the invoices had closed.
  syncOrderStatus(id);
  res.json(getFull(id, req));
});

/**
 * The two production dates, set from the order book (2026-09-24, the client
 * with the lines view in front of them: *"Option to edit original and revised
 * dates in the dashboard"*).
 *
 * **A PATCH rather than the PUT**, the shape `PATCH /invoices/:id/due-date`
 * and the tracker's sea-leg already use: the order book holds one *line* of an
 * order, not the order, so a PUT built from what that screen knows would
 * rewrite every other line, the header and the charges from a partial copy —
 * and would re-raise the jobs through `syncOrderJobs` over a date.
 *
 * **A field omitted is left alone; a field sent blank clears it** — the
 * `batch_ids` contract, which is what lets the screen send only the box
 * somebody touched. Nothing is re-synced afterwards: `syncOrderStatus` reads
 * jobs, trips and invoices and knows nothing about these, and the dashboard's
 * overdue chip and the Reports page read them live.
 *
 * The mount is `requireFunction('order')`, so a PATCH needs `order: full` —
 * Logistics and Production read this book and may not move the plant's dates.
 */
ordersRouter.patch('/:id/production-dates', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM orders WHERE id = ?').get(id) as
    { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) {
    return res.status(404).json({ error: 'Sales order not found' });
  }

  const body = req.body ?? {};
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, label] of [
    ['promised_date', 'Original promised date'],
    ['revised_date', 'Revised production date'],
  ] as const) {
    if (body[key] === undefined) continue;
    const v = String(body[key] ?? '').trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      return res.status(400).json({ error: `${label} must be a date (YYYY-MM-DD) or blank` });
    }
    sets.push(`${key} = ?`);
    params.push(v);
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });

  db.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`).run(...(params as never[]), id);
  const row = db.prepare('SELECT id, number, promised_date, revised_date FROM orders WHERE id = ?').get(id);
  res.json(row);
});

/*
 * Schedule a sales order to one date (2026-12-28).
 *
 * `{ date, release? }`. Every plannable job of the order is to be **finished**
 * on that day, and each start is worked back from it by that job's own run —
 * see `services/orderSchedule.ts` for why nothing is stored on the order
 * itself and why the columns are routed rather than refused.
 *
 * **`order: full`, named explicitly rather than left to the mount**, which is
 * the point worth reading twice. Reading *Yet to be scheduled* — the one
 * screen this is pressed from — needs `proforma: view`, which is the Super
 * Admin and **Sales**; writing a job date needs `work_order: full`, which is
 * the Super Admin and **Production**, and Production holds `proforma: none`
 * and cannot open the page at all. Gated on Work Orders the feature would be
 * usable by exactly one account. So this is the sales desk committing the
 * order to a date, the same shape as `/:id/dispatch-approval` above: a
 * sales-desk act over work the floor then does. The client chose it knowing
 * that (2026-12-28).
 *
 * Out of scope is **404, never 403**, so an id cannot be probed for.
 */
ordersRouter.post('/:id/schedule', requirePermission('order', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const order = db.prepare('SELECT id, number, customer_id, status FROM orders WHERE id = ?').get(id) as
    { id: number; number: string; customer_id: number; status: string } | undefined;
  if (!order || !canAccessCustomer(req, Number(order.customer_id))) {
    return res.status(404).json({ error: 'Sales order not found' });
  }

  const date = String(req.body?.date ?? '').trim();
  // Release is the client's own answer (2026-12-28) and the day planner's
  // default: a date saved without it leaves every row on the Work Orders grid
  // still reading *Not planned*, which reads as a save that did nothing.
  const release = req.body?.release !== false;

  const jobs = scheduleJobs(id);
  const err = scheduleError(order, date, jobs);
  // **409** for the record not supporting the claim — an order with nothing
  // left to plan — and **400** for a figure that is simply wrong, which here
  // is only the date. Read off the date itself rather than off the sentence:
  // a status code that matches the wording of a message is one a reworded
  // message silently changes.
  if (err) return res.status(/^\d{4}-\d{2}-\d{2}$/.test(date) ? 409 : 400).json({ error: err });

  res.json(scheduleOrder(id, order, date, release));
});

/*
 * Pointing an order at the proforma it was raised from (2026-11-24).
 *
 * `POST /orders` writes this link and nothing else did, so it exists only
 * where somebody booked the order from the proforma — see `proformaLinkError`
 * for why that leaves most of a real book without one. These three are the
 * read, the act and the way back.
 *
 * The two writes need `order: full` by the mount's own `requireFunction` —
 * the same cell booking an order carries, which is correct because this **is**
 * that write, made later. The **read is held to `full` as well**, explicitly
 * rather than by the mount: it carries proforma numbers, dates and totals out
 * of a router mounted on `order`, and Logistics and Production read this book
 * holding `proforma: none`. It is also the picker for an act only `order:
 * full` can perform, so offering it any wider would be a control that can only
 * ever produce a refusal. They sit under `/:id/...`, so `/:id` cannot swallow
 * them.
 */

/**
 * The proformas that could be attached to this order.
 *
 * Measured on the **server** rather than filtered out of the proforma list on
 * the client: that list is paged, so a client-side filter would offer whatever
 * happened to be on the first page. Narrowed to this order's own customer,
 * since a link across two is refused anyway — a picker that offers what the
 * save will refuse is the form-offers-what-the-API-refuses trap.
 *
 * A **cancelled** proforma is left out. The guard does not refuse one, so this
 * is the picker being stricter than the API, which is the safe direction: a
 * dead document is not something anybody means to attach, and one already on
 * file keeps its link.
 */
ordersRouter.get('/:id/proforma-options', requirePermission('order', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const order = db.prepare('SELECT id, number, customer_id FROM orders WHERE id = ?').get(id) as
    LinkOrderRow | undefined;
  if (!order || !canAccessCustomer(req, order.customer_id)) {
    return res.status(404).json({ error: 'Sales order not found' });
  }
  const rows = db.prepare(
    `SELECT id, number, date, status, currency, grand_total, is_export
       FROM proforma_invoices
      WHERE customer_id = ? AND order_id IS NULL AND status <> 'cancelled'
      ORDER BY date DESC, id DESC`
  ).all(order.customer_id);
  res.json({ attached: orderProforma(id), options: rows });
});

/** Attach one. The same act as booking, performed later. */
ordersRouter.post('/:id/proforma', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const piId = Number((req.body ?? {}).pi_id);
  const order = db.prepare('SELECT id, number, customer_id FROM orders WHERE id = ?').get(id) as
    LinkOrderRow | undefined;
  if (!order || !canAccessCustomer(req, order.customer_id)) {
    return res.status(404).json({ error: 'Sales order not found' });
  }
  if (!Number.isInteger(piId) || piId <= 0) {
    return res.status(400).json({ error: 'Name the proforma to attach' });
  }
  const pi = db.prepare('SELECT id, number, customer_id, order_id FROM proforma_invoices WHERE id = ?')
    .get(piId) as LinkProformaRow | undefined;
  // Out of scope reads as not on file, so an id cannot be probed for.
  if (!pi || !canAccessCustomer(req, pi.customer_id)) {
    return res.status(404).json({ error: 'Proforma invoice not found' });
  }
  const refused = proformaLinkError(order, pi);
  if (refused) return res.status(409).json({ error: refused });
  /*
   * Attaching **freezes** the proforma, exactly as booking does — so it is
   * held to the same approval gate, or this would be the way round the one
   * `POST /orders` enforces: an unfinished document would be frozen
   * unfinished, with nothing left that could fix it. `commit` is true, so a
   * manager attaching an unapproved proforma approves it in the same action,
   * which is what booking already does.
   */
  const unapproved = blockUnapprovedConversion('proforma_invoices', piId, req);
  if (unapproved) return res.status(422).json({ error: unapproved });

  transaction(() => {
    db.prepare('UPDATE proforma_invoices SET order_id = ? WHERE id = ?').run(id, piId);
    syncProformaOrdered(piId);
  });
  res.json({ attached: orderProforma(id) });
});

/**
 * And take it off again.
 *
 * `syncProformaUnordered` **before** the back-pointer is released, since it is
 * keyed on the order — the order delete does the two in that order for the
 * same reason, and reversing them would leave the proforma claiming *Sales
 * Order Generated* for an order it no longer names.
 */
ordersRouter.delete('/:id/proforma/:piId', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const piId = Number(req.params.piId);
  const order = db.prepare('SELECT id, number, customer_id FROM orders WHERE id = ?').get(id) as
    LinkOrderRow | undefined;
  if (!order || !canAccessCustomer(req, order.customer_id)) {
    return res.status(404).json({ error: 'Sales order not found' });
  }
  const pi = db.prepare('SELECT id, number, customer_id, order_id FROM proforma_invoices WHERE id = ?')
    .get(piId) as LinkProformaRow | undefined;
  if (!pi || !canAccessCustomer(req, pi.customer_id)) {
    return res.status(404).json({ error: 'Proforma invoice not found' });
  }
  const refused = proformaUnlinkError(order, pi);
  if (refused) return res.status(409).json({ error: refused });

  transaction(() => {
    syncProformaUnordered(id);
    db.prepare('UPDATE proforma_invoices SET order_id = NULL WHERE id = ?').run(piId);
  });
  res.json({ attached: orderProforma(id) });
});

ordersRouter.post('/:id/status', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const { status } = req.body ?? {};
  const allowed = ['pending', 'scheduled', 'in_production', 'ready', 'partially_dispatched', 'completed', 'cancelled'];
  /*
   * `confirmed` — *Work Order* on screen — is **retired, not removed**, the
   * way the quotation retired `sent`. It meant "a job has been raised", and
   * once every order raises its own jobs on booking that is true of every
   * order on its first day, so the rung says nothing. Rows already holding it
   * keep it, stay labelled and filterable; it is simply no longer handed out.
   */
  if (status === 'confirmed') {
    return res.status(409).json({ error: 'Work Order is no longer a status a sales order is set to: every order raises its jobs when it is booked. Use Not Scheduled or Scheduled.' });
  }
  // In production and Ready folded into Scheduled on 2026-09-20 (the ladder
  // is Not Scheduled → Scheduled → Partially dispatched → Fully Dispatched);
  // retired the same way, rows holding them left alone.
  if (status === 'in_production' || status === 'ready') {
    return res.status(409).json({ error: 'In production and Ready are no longer statuses a sales order is set to: how far the floor is with it is the Work Orders page\'s figure. Use Scheduled.' });
  }
  if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const existing = db.prepare('SELECT customer_id FROM orders WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Sales order not found' });
  // Clearing the memory is what makes this a person's choice rather than an
  // observation: with nothing remembered the status on the row *is* the floor,
  // so a hand-closed order stays closed however the invoices later add up, and
  // an early `ready` is never dragged back down. The superseded column is
  // cleared alongside it so a stale value cannot resurrect.
  db.prepare(
    "UPDATE orders SET status = ?, status_before_auto = '', status_before_completed = '' WHERE id = ?"
  ).run(String(status), id);
  // Cancelling the order withdraws the jobs nothing has been done on; the ones
  // with a shift or material against them are the floor's to close.
  if (status === 'cancelled') syncOrderJobs(id, req.user!.id);
  res.json(getFull(id, req));
});

ordersRouter.delete('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT customer_id FROM orders WHERE id = ?').get(id) as { customer_id: number } | undefined;
  if (!existing || !canAccessCustomer(req, existing.customer_id)) return res.status(404).json({ error: 'Sales order not found' });
  /**
   * A commercial invoice is genuinely downstream of the order and blocks the
   * delete. **A proforma is not**, and used to be counted here.
   *
   * That count was written when the chain ran order → proforma, where such a
   * proforma really had been raised *from* the order. The chain now runs
   * proforma → order, so `proforma_invoices.order_id` is a back-pointer from
   * the document that came first — and counting it made deleting the order
   * impossible, which in turn made the proforma's lock permanent, since
   * deleting the order is the only way to lift it. The two guards deadlocked
   * each other.
   */
  const invoiced = db.prepare('SELECT COUNT(*) AS c FROM commercial_invoices WHERE order_id = ?').get(id) as { c: number };
  if (invoiced.c > 0) return res.status(409).json({ error: 'This order has a commercial invoice raised against it and cannot be deleted' });
  // work_orders cascades on order_id, so without this the delete would take a
  // job and its shift entries with it — a day's production, gone quietly.
  const jobs = db.prepare('SELECT COUNT(*) AS c FROM work_orders WHERE order_id = ?').get(id) as { c: number };
  if (jobs.c > 0) {
    return res.status(409).json({ error: `This order has ${jobs.c} work order${jobs.c === 1 ? '' : 's'} against it and cannot be deleted` });
  }
  // Same reasoning: despatches cascade on order_id, and they are the record of
  // goods that physically left the plant.
  const trips = db.prepare('SELECT COUNT(*) AS c FROM despatches WHERE order_id = ?').get(id) as { c: number };
  if (trips.c > 0) {
    return res.status(409).json({ error: `This order has ${trips.c} dispatch${trips.c === 1 ? '' : 'es'} recorded against it and cannot be deleted` });
  }
  // An advance banked against the order itself. `payments.order_id` is a
  // foreign key like the rest, and a missed one reaches the user as "Internal
  // server error" — the rule every delete guard here follows.
  const banked = db.prepare('SELECT COUNT(*) AS c FROM payments WHERE order_id = ?').get(id) as { c: number };
  if (banked.c > 0) {
    return res.status(409).json({ error: `This order has ${banked.c} advance payment${banked.c === 1 ? '' : 's'} recorded against it and cannot be deleted` });
  }
  transaction(() => {
    // Release the proforma that pointed at this order, the way deleting a
    // quotation clears `superseded_by` on the revision that named it. This is
    // what unlocks that proforma for editing again.
    // Before the link goes: put the proforma back where booking found it, so
    // it stops reading "Sales Order Generated" for an order that is about to
    // cease to exist. Keyed on order_id, hence first.
    syncProformaUnordered(id);
    db.prepare('UPDATE proforma_invoices SET order_id = NULL WHERE order_id = ?').run(id);
    /*
     * And release any purchase bought **for** this order's lines (2026-12-08),
     * the same move one table over. A purchase order is a commitment to a
     * supplier: the goods were bought and will still arrive, so the honest
     * answer is to forget which sales order they were for rather than to
     * refuse the delete or to cascade and destroy somebody's buying. Without
     * this the foreign key would reach the user as a 409 about a table they
     * were not editing — and only on a fresh install, since the migrated
     * column carries no constraint, which is the worse half of the two.
     */
    db.prepare('UPDATE po_items SET order_id = NULL, order_line = NULL WHERE order_id = ?').run(id);
    db.prepare('DELETE FROM order_items WHERE order_id = ?').run(id);
    db.prepare('DELETE FROM orders WHERE id = ?').run(id);
  });
  res.json({ ok: true });
});
