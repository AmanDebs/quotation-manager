import { Router } from 'express';
import type { AuthedRequest } from '../middleware/auth.js';
import { requirePermission, allows } from '../middleware/auth.js';
import { scopeClause } from '../middleware/scope.js';
import { fiscalYearRange } from '../services/numbering.js';
import type { Response } from 'express';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import {
  plannedReport, unscheduledReport, dispatchReport, dueReport, dueFacet, DUE_FILTERABLE, bookReport,
  type ReportFilter, type Pivot, type PivotRow, type DueReport,
  type BookDoc, type BookGroupBy, type BookReport,
} from '../services/reports.js';
import { readColumnFilters, isColumnOf } from '../services/columnFilters.js';
import { priceHistory, type PriceHistory } from '../services/priceHistory.js';
import {
  customerActivity, customerFacet, CUSTOMER_FILTERABLE, BAND_LABEL,
  type ActivityOptions,
} from '../services/customerActivity.js';
import {
  pivotProduction, PROD_OTHER, SHIFT_LABELS,
  type ProductionFilter, type ProductionPivot,
} from '../services/productionReport.js';
import { productionLines } from '../services/shifts.js';
import { db } from '../db/connection.js';

/**
 * The Reports page's four sheets. Mounted on `requireAuth` alone and guarded
 * **per route**, because the four do not belong to one function: the proforma
 * pivots are `proforma`, the invoiced-by-month one is `invoice`, and the due
 * list is `payment` — the Receivables tracker's own cell, whose figures it
 * reads. A single mount on any one of them would either open a price to a
 * role that may not read it or refuse a role its own sheet — the trap the
 * work-orders mount recorded. Every route is a GET; nothing here writes.
 */
export const reportsRouter = Router();

/**
 * Export or domestic documents alone, under the same `export=1|0` key the
 * order book, the Work Orders list, the despatch register and the four
 * document lists already answer to — so the habit learned on one works here,
 * and a link carries one meaning wherever it is pasted.
 *
 * **An unknown value is ignored rather than refused**, this codebase's rule
 * about every key it does not know: a stale or hand-typed link gives the
 * whole book rather than an empty sheet that reads as a fault.
 */
const exportFlag = (req: AuthedRequest): 0 | 1 | null =>
  req.query.export === '1' ? 1 : req.query.export === '0' ? 0 : null;

/**
 * Every sheet and every download goes through this one builder, which is why
 * the filter above is one line rather than six: a tab added later is narrowed
 * by construction rather than by remembering.
 */
const filter = (req: AuthedRequest, column: string): ReportFilter => ({
  scope: scopeClause(req, column),
  companyId: Number(req.query.company) > 0 ? Number(req.query.company) : 0,
  isExport: exportFlag(req),
});

const todayIso = () => new Date().toISOString().slice(0, 10);

/**
 * Each sheet downloads as the spreadsheet it came from: every row, with its
 * currency in a column and never added across, and a grand total per
 * currency closing the sheet — one line each, exactly as the screen now
 * draws its blocks.
 *
 * `?currency=` narrows to one. **The page stopped sending it on 2026-10-31**,
 * when the currency selector gave way to a block per currency, so the file
 * holds what the screen holds by doing nothing. It is kept because it costs
 * a line and answers a real question somebody may ask by hand.
 */
type Row = Record<string, unknown>;
function sendXlsx(res: Response, name: string, cols: Column<Row>[], rows: Row[]) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${attachmentName(name)}"`);
  res.send(buildXlsx(name, cols, rows));
}

function pivotXlsx(res: Response, name: string, p: Pivot, labels: (col: string) => string, currency: string, spoc = '') {
  /*
   * `?spoc=` narrows to one person, and the Grand Total is then **that
   * person's rows added up** rather than the server's own figure — the rule
   * the screen's own filter follows, and what makes the file hold what the
   * screen holds. The page sends it whenever its SPOC picker is set.
   */
  const picked = p.rows.filter((r) => (!currency || r.currency === currency) && (!spoc || r.spoc === spoc));
  const rows: Row[] = picked
    .map((r: PivotRow) => ({ customer: r.customer_name, spoc: r.spoc, currency: r.currency, ...r.cells, total: r.total }));
  for (const t of p.totals) {
    if (currency && t.currency !== currency) continue;
    const mine = picked.filter((r) => r.currency === t.currency);
    if (spoc && !mine.length) continue;
    const cells = spoc
      ? Object.fromEntries(p.columns.map((c) => [c, mine.reduce((n, r) => n + (r.cells[c] ?? 0), 0)]))
      : t.cells;
    const total = spoc ? mine.reduce((n, r) => n + r.total, 0) : t.total;
    rows.push({ customer: 'Grand Total', spoc: '', currency: t.currency, ...cells, total });
  }
  const cols: Column<Row>[] = [
    { header: 'Customer', value: (r) => String(r.customer ?? '') },
    { header: 'SPOC', value: (r) => String(r.spoc ?? '') },
    { header: 'Currency', value: (r) => String(r.currency ?? '') },
    ...p.columns.map((c): Column<Row> => ({ header: labels(c), value: (r) => (r[c] as number | undefined) ?? null, type: 'money' })),
    { header: 'Total', value: (r) => r.total as number, type: 'money' },
  ];
  sendXlsx(res, name, cols, rows);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (iso: string) => {
  const [, m, d] = iso.split('-').map(Number);
  return m >= 1 && m <= 12 ? `${d}-${MONTHS[m - 1]}` : iso;
};
const monthLabel = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return m >= 1 && m <= 12 ? `${MONTHS[m - 1]} ${y}` : ym;
};
const currencyOf = (req: AuthedRequest) => String(req.query.currency ?? '').trim().toUpperCase();
/**
 * One person's rows alone, which the page's SPOC picker sends on the
 * download href (and only there — the JSON routes answer with every row and
 * the screen narrows them, so picking a person costs no refetch). Without it
 * the file would hold a book the screen does not show, which is the one rule
 * every export here is written to.
 */
const spocOf = (req: AuthedRequest) => String(req.query.spoc ?? '').trim();

function dueXlsx(res: Response, d: DueReport, currency: string) {
  const status = (c: string | null) => (c === 'red' ? 'Overdue' : c === 'yellow' ? 'Due within 7 days' : c === 'green' ? 'Due in 8-14 days' : 'No due date');
  /*
   * **Flat, and no per-customer Total line** (2026-12-04, the client: *"I need
   * customer wise in line"*). The file is one row per invoice carrying its own
   * customer, which is the shape of the spreadsheet header they sent — a sheet
   * to pivot in Excel, where a Total line among the rows is the one thing that
   * gets in the way of pivoting it. The screen's *Subtotal per customer* tick
   * is a screen affordance, as the three pivots' own already is.
   *
   * Every filter the screen is under has already narrowed `d.rows`, so the
   * file holds what the screen holds by construction rather than by a second
   * pass over the same rules.
   */
  const rows: Row[] = d.rows
    .filter((i) => !currency || i.currency === currency)
    .map((i) => ({
      customer: i.customer_name, spoc: i.spoc, currency: i.currency,
      date: i.date, number: i.number, pi: i.pi_number,
      amount: i.grand_total, collected: i.collected, credited: i.credited, due: i.balance_due,
      eta: i.eta, due_date: i.due_date, basis: i.due_on_arrival ? 'on arrival' : '',
      days: i.days_to_due, status: status(i.colour),
    }));
  /*
   * The client's own column list, in their own words (2026-12-04): Customer
   * name, CI date, CI Number, PI ref, Bill amount, Collected, Balance,
   * Shipment ETA, Due date. SPOC and Currency keep their places beside the
   * customer — the first is their instruction of 2026-11-16, and the second
   * is what stops a flat file inviting somebody to add two currencies up.
   *
   * **Credited is a column here and a note on screen.** A credit note closes
   * a balance without anybody paying, so on such a row Bill - Collected is
   * not the Balance beside it; the file is read in Excel where a column
   * costs nothing, while the page says it in grey under Collected rather
   * than carrying an empty column for the rows that have none. The same
   * split *Basis* already takes, a column here and an *on arrival* marker
   * there.
   */
  sendXlsx(res, 'Due', [
    { header: 'Customer name', value: (r) => String(r.customer) },
    // Beside the customer, where the other three sheets' own SPOC column is.
    { header: 'SPOC', value: (r) => String(r.spoc ?? '') },
    { header: 'Currency', value: (r) => String(r.currency) },
    { header: 'CI date', value: (r) => (r.date as string) || null, type: 'date' },
    { header: 'CI Number', value: (r) => String(r.number) },
    { header: 'PI ref', value: (r) => String(r.pi ?? '') },
    { header: 'Bill amount', value: (r) => r.amount as number, type: 'money' },
    { header: 'Collected', value: (r) => r.collected as number, type: 'money' },
    { header: 'Credited', value: (r) => (r.credited as number | null), type: 'money' },
    { header: 'Balance', value: (r) => r.due as number, type: 'money' },
    { header: 'Shipment ETA', value: (r) => (r.eta as string) || null, type: 'date' },
    { header: 'Due date', value: (r) => (r.due_date as string) || null, type: 'date' },
    { header: 'Basis', value: (r) => String(r.basis) },
    { header: 'Days to due', value: (r) => (r.days as number | null), type: 'number' },
    { header: 'Status', value: (r) => String(r.status) },
  ], rows);
}

/** The current fiscal year unless asked otherwise; echoed so the page labels its columns from what was answered. */
function dispatchRange(req: AuthedRequest): { from: string; to: string } {
  const fy = fiscalYearRange(todayIso());
  const iso = (v: unknown, fallback: string) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : fallback);
  return { from: iso(req.query.from, fy.from), to: iso(req.query.to, fy.to) };
}

// The exports, declared above the JSON routes they mirror.
reportsRouter.get('/planned/export', requirePermission('proforma'), (req: AuthedRequest, res) => {
  pivotXlsx(res, 'Planned for production', plannedReport(filter(req, 'p.customer_id')), dayLabel, currencyOf(req), spocOf(req));
});
reportsRouter.get('/unscheduled/export', requirePermission('proforma'), (req: AuthedRequest, res) => {
  const labels: Record<string, string> = { pending: 'Pending', confirmed: 'Confirmed - not scheduled' };
  pivotXlsx(res, 'Yet to be scheduled', unscheduledReport(filter(req, 'p.customer_id')), (c) => labels[c] ?? c, currencyOf(req), spocOf(req));
});
reportsRouter.get('/dispatch/export', requirePermission('invoice'), (req: AuthedRequest, res) => {
  const { from, to } = dispatchRange(req);
  pivotXlsx(res, 'Dispatch by month', dispatchReport(filter(req, 'i.customer_id'), from, to), monthLabel, currencyOf(req), spocOf(req));
});
/**
 * The sheet's header filters, read off the query string the same way every
 * other list's are — so the rows, the tick lists and the download are narrowed
 * by one description of what is on screen rather than by three.
 */
const dueFilters = (req: AuthedRequest) => readColumnFilters(req.query as Record<string, unknown>, DUE_FILTERABLE);

reportsRouter.get('/due/export', requirePermission('payment'), (req: AuthedRequest, res) => {
  dueXlsx(res, dueReport(filter(req, 'i.customer_id'), todayIso(), 14, dueFilters(req)), currencyOf(req));
});

/**
 * One column's tick list, over every *other* filter on the sheet — the
 * proforma list's own `/facet`, answering the same shape (2026-12-04, the
 * client: *"similar option to filter like in PI"*). A column this build does
 * not know is refused by name, and one filtered by a range has no list to
 * offer, which is said rather than answered with an empty one.
 */
reportsRouter.get('/due/facet', requirePermission('payment'), (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isColumnOf(DUE_FILTERABLE, column)) {
    return res.status(400).json({ error: `Not a filterable column: ${column}` });
  }
  if (DUE_FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  return res.json(dueFacet(filter(req, 'i.customer_id'), todayIso(), column, dueFilters(req), {
    search: String(req.query.search ?? ''),
  }));
});

reportsRouter.get('/planned', requirePermission('proforma'), (req: AuthedRequest, res) => {
  res.json(plannedReport(filter(req, 'p.customer_id')));
});

reportsRouter.get('/unscheduled', requirePermission('proforma'), (req: AuthedRequest, res) => {
  res.json(unscheduledReport(filter(req, 'p.customer_id')));
});

reportsRouter.get('/dispatch', requirePermission('invoice'), (req: AuthedRequest, res) => {
  const { from, to } = dispatchRange(req);
  res.json({ from, to, ...dispatchReport(filter(req, 'i.customer_id'), from, to) });
});

reportsRouter.get('/due', requirePermission('payment'), (req: AuthedRequest, res) => {
  res.json(dueReport(filter(req, 'i.customer_id'), todayIso(), 14, dueFilters(req)));
});


/* ------------------------------------------------------------------ *
 * The sales book
 * ------------------------------------------------------------------ */

/**
 * Which of the three the caller may actually read.
 *
 * This sheet spans three functions, and the rule is `customerSummary`'s:
 * **a document kind the caller may not read is absent, not empty**, decided
 * here rather than on the client, which must never hold a second copy of the
 * access table. So a login with `order` alone gets the sales orders and is
 * told so by `included`, rather than a page that silently looks like a short
 * book.
 */
function bookDocs(req: AuthedRequest): BookDoc[] {
  const out: BookDoc[] = [];
  if (allows(req, 'order')) out.push('order');
  if (allows(req, 'proforma')) out.push('proforma');
  if (allows(req, 'quotation')) out.push('quotation');
  return out;
}

const bookGroupBy = (req: AuthedRequest): BookGroupBy =>
  (String(req.query.by ?? '') === 'country' ? 'country' : 'customer');

/**
 * Every live line of the selling book, by customer or by where it is going.
 *
 * Mounted on no one function — see `bookDocs`. A caller holding none of the
 * three is refused outright rather than handed an empty sheet, which would
 * read as *there is no business* rather than as *this is not yours*.
 */
function book(req: AuthedRequest): BookReport | null {
  const docs = bookDocs(req);
  if (!docs.length) return null;
  // Scoped on `c.id`: all three parts join `customers c`, so one clause
  // covers them and a part added later is scoped by construction.
  return bookReport(filter(req, 'c.id'), { by: bookGroupBy(req), docs });
}

reportsRouter.get('/book', (req: AuthedRequest, res) => {
  const out = book(req);
  if (!out) return res.status(403).json({ error: 'You do not have access to any of the sales documents' });
  return res.json(out);
});

const DOC_LABEL: Record<BookDoc, string> = {
  order: 'Sales Order',
  proforma: 'Proforma',
  quotation: 'Quotation',
};

/**
 * The sheet as a spreadsheet: one row per line, the group on every row so the
 * file can be pivoted in Excel the way the desk already does. The whole
 * filtered set, never a page; `?currency=` narrows to one, which the page no
 * longer asks for — it draws every currency, so the file carries every
 * currency too.
 */
reportsRouter.get('/book/export', (req: AuthedRequest, res) => {
  const out = book(req);
  if (!out) return res.status(403).json({ error: 'You do not have access to any of the sales documents' });
  const only = String(req.query.currency ?? '').trim();
  const rows: Row[] = [];
  for (const g of out.groups) {
    for (const l of g.lines) {
      if (only && l.currency !== only) continue;
      rows.push({ ...l, group: g.label });
    }
  }
  /*
   * No separate column for the grouping: every row already carries its
   * customer *and* its destination, so the file pivots on either — where a
   * group column would simply repeat one of them under a second heading.
   */
  const cols: Column<Row>[] = [
    { header: 'Document', value: (r) => DOC_LABEL[r.doc as BookDoc] ?? String(r.doc ?? '') },
    { header: 'Number', value: (r) => String(r.number ?? '') },
    { header: 'Date', value: (r) => String(r.date ?? ''), type: 'date' },
    { header: 'Customer', value: (r) => String(r.customer_name ?? '') },
    { header: 'Country / destination', value: (r) => String(r.country ?? '') },
    // Where that came from, so a row placed by the buyer's registered country
    // is not read as a shipping destination.
    { header: 'Placed by', value: (r) => String(r.country_from ?? '') },
    { header: 'Product', value: (r) => String(r.product ?? '') },
    { header: 'Line description', value: (r) => String(r.description ?? '') },
    { header: 'Colour', value: (r) => String(r.color ?? '') },
    { header: 'Qty', value: (r) => (r.qty == null ? '' : Number(r.qty)), type: 'number' },
    { header: 'Unit', value: (r) => String(r.unit ?? '') },
    { header: 'Unit price', value: (r) => Number(r.unit_price ?? 0), type: 'money' },
    { header: 'Currency', value: (r) => String(r.currency ?? '') },
    { header: 'Total', value: (r) => Number(r.amount ?? 0), type: 'money' },
  ];
  return sendXlsx(res, 'Sales book', cols, rows);
});


/* ------------------------------------------------------------------ *
 * The price history of one product
 * ------------------------------------------------------------------ */

/**
 * What one product has been priced at over time, and to whom.
 *
 * It spans the same three functions as the sales book and is gated the same
 * way, through `bookDocs` — a kind the caller may not read is absent, not
 * empty, and a caller holding none of the three is refused rather than handed
 * an empty chart, which would read as *we have never priced this*.
 *
 * **No default date range here.** The client fills the last two years in, so
 * the dates are on screen and editable before anything is asked for — the
 * `DEFAULT_VALIDITY_DAYS` rule, that a default the form shows is one somebody
 * can disagree with, where a default applied at the server would be a window
 * nobody chose and nobody can see.
 */
function history(req: AuthedRequest): PriceHistory | null {
  const docs = bookDocs(req);
  if (!docs.length) return null;
  const str = (k: string) => String(req.query[k] ?? '').trim();
  return priceHistory(filter(req, 'c.id'), {
    productId: Number(req.query.product) || 0,
    customerId: Number(req.query.customer_id) || 0,
    country: str('country'),
    from: str('from'),
    to: str('to'),
    docs,
  });
}

const NO_DOCS = 'You do not have access to any of the sales documents';

reportsRouter.get('/price-history', (req: AuthedRequest, res) => {
  // Without a product there is no question to answer — this report is about
  // one catalogue row, and an unfiltered price list of the whole book would
  // be a different report wearing these words.
  if (!(Number(req.query.product) > 0)) return res.status(400).json({ error: 'Name a product to see its price history' });
  const out = history(req);
  if (!out) return res.status(403).json({ error: NO_DOCS });
  // An id that is not on file is refused rather than answered with an empty
  // chart, which would read as *we have never priced this*.
  if (!out.product_name) return res.status(404).json({ error: 'Product not found' });
  return res.json(out);
});

/**
 * The same points as a spreadsheet, one row each — including the ones with no
 * comparable rate, since the screen shows those too and the download has to
 * match it. The rate is written **twice**: as the document holds it, and
 * normalised, so the file can be charted without redoing the conversion and
 * checked without trusting it.
 */
reportsRouter.get('/price-history/export', (req: AuthedRequest, res) => {
  if (!(Number(req.query.product) > 0)) return res.status(400).json({ error: 'Name a product to see its price history' });
  const out = history(req);
  if (!out) return res.status(403).json({ error: NO_DOCS });
  if (!out.product_name) return res.status(404).json({ error: 'Product not found' });
  const only = String(req.query.currency ?? '').trim();
  const rows: Row[] = [...out.series.flatMap((s) => s.points), ...out.incomparable]
    .filter((p) => !only || p.currency === only)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.doc_id) - Number(b.doc_id))
    .map((p) => ({ ...p, product: out.product_name }));
  const cols: Column<Row>[] = [
    { header: 'Date', value: (r) => String(r.date ?? ''), type: 'date' },
    { header: 'Document', value: (r) => DOC_LABEL[r.doc as BookDoc] ?? String(r.doc ?? '') },
    { header: 'Number', value: (r) => String(r.number ?? '') },
    { header: 'Status', value: (r) => String(r.status ?? '') },
    { header: 'Customer', value: (r) => String(r.customer_name ?? '') },
    { header: 'Country / destination', value: (r) => String(r.country ?? '') },
    // Where that came from, so a row placed by the buyer's registered country
    // is not read as a shipping destination — the sales book's own column.
    { header: 'Placed by', value: (r) => String(r.country_from ?? '') },
    { header: 'Product', value: (r) => String(r.product ?? '') },
    { header: 'Colour', value: (r) => String(r.color ?? '') },
    { header: 'Qty', value: (r) => (r.qty == null ? '' : Number(r.qty)), type: 'number' },
    { header: 'Unit', value: (r) => String(r.unit ?? '') },
    { header: 'Pieces', value: (r) => (r.pieces == null ? '' : Number(r.pieces)), type: 'number' },
    { header: 'Rate', value: (r) => Number(r.unit_price ?? 0), type: 'money' },
    // Blank, never zero, on a basis that states no piece count: a weight line
    // has a real price and no comparable one, and 0 would read as free.
    { header: 'Rate per 1000 pcs', value: (r) => (r.per1000 == null ? '' : Number(r.per1000)), type: 'money' },
    { header: 'Currency', value: (r) => String(r.currency ?? '') },
    { header: 'Amount', value: (r) => Number(r.amount ?? 0), type: 'money' },
  ];
  return sendXlsx(res, `Price history ${out.product_name}`.trim(), cols, rows);
});

/* ------------------------------------------------------------------ *
 * Production — the plan against what came of it.
 * ------------------------------------------------------------------ */

/**
 * The production sheet's own filters.
 *
 * Deliberately **not** `lineFilters`: that reads the order book's thirteen
 * column dropdowns, which are facts about an order line, where this sheet is
 * read over *runs*. What the brief asked to filter by — date, product,
 * colour, work order, line and shift — is exactly what a run and its
 * allocation carry, so they are read here and nowhere else.
 *
 * Scoped through the order behind the job, like the board itself, so a run on
 * a customer this login cannot see is not on its sheet either.
 */
function productionFilter(req: AuthedRequest): ProductionFilter {
  const scope = scopeClause(req, 'customer_id');
  const num = (v: unknown) => (Number(v) > 0 ? Number(v) : undefined);
  return {
    from: String(req.query.from ?? '') || undefined,
    to: String(req.query.to ?? '') || undefined,
    machine_id: num(req.query.machine_id),
    product_id: num(req.query.product_id),
    work_order_id: num(req.query.work_order_id),
    shift: String(req.query.shift ?? '') || undefined,
    // Present-and-empty is a real answer — the allocations stating no colour
    // — where an absent key is no filter at all. The distinction
    // `URLSearchParams.get` draws between '' and null, which the book's own
    // tick lists already rely on.
    color: req.query.color === undefined ? undefined : String(req.query.color),
    signed: String(req.query.signed ?? '') || undefined,
    scopeSql: scope.sql || undefined,
    scopeParams: scope.params,
  };
}

const productionOpts = (req: AuthedRequest) => ({
  rows: [String(req.query.rows ?? ''), String(req.query.rows2 ?? '')],
  column: String(req.query.col ?? ''),
  measure: String(req.query.measure ?? ''),
});

/**
 * **`work_order`, the cell the board itself is read on.** The sheet is the
 * same facts folded, so gating it differently would either refuse somebody
 * their own board or open it to a role that may not see one. `view` is
 * enough: nothing here writes.
 */
reportsRouter.get('/production', requirePermission('work_order'), (req: AuthedRequest, res) => {
  res.json(pivotProduction(productionFilter(req), productionOpts(req)));
});

/**
 * What a raw dimension value reads as on paper.
 *
 * On screen the page labels these, since it already owns the words for its
 * own controls — but a spreadsheet has no page, and a column headed `3` says
 * nothing. So the three whose raw value is an id or a code are spelled out
 * here. `productionNames` reads the two catalogues once rather than per cell.
 */
function productionNames(): { product: Map<string, string>; line: Map<string, string> } {
  const product = new Map<string, string>();
  for (const r of db.prepare('SELECT id, name FROM products').all() as Record<string, unknown>[]) {
    product.set(String(r.id), String(r.name ?? ''));
  }
  const line = new Map(productionLines().map((l) => [String(l.id), l.name]));
  return { product, line };
}

reportsRouter.get('/production/export', requirePermission('work_order'), (req: AuthedRequest, res) => {
  const p: ProductionPivot = pivotProduction(productionFilter(req), productionOpts(req));
  const names = productionNames();
  const value = (dim: string, k: string): string => {
    if (dim === 'product') return names.product.get(k) ?? k;
    if (dim === 'line') return names.line.get(k) ?? k;
    if (dim === 'shift') return SHIFT_LABELS[k] ?? k;
    if (dim === 'signed') return k === 'done' ? 'Signed off' : 'Open';
    return k;
  };
  const label = (dim: string) => (k: string) =>
    (k === PROD_OTHER ? 'Other' : value(dim, k) || '(blank)');
  const colLabel = label(p.column);
  const dimLabel = (k: string) => p.dimensions.find((d) => d.key === k)?.label ?? k;

  const cols: Column<Row>[] = [
    ...p.rows.map((k, i) => ({
      header: dimLabel(k),
      value: (r: Row) => String(r[`k${i}`] ?? ''),
    })),
    ...p.columns.map((c) => ({
      header: colLabel(c),
      // Blank, never zero — a cell nothing fell into is not a nil figure.
      value: (r: Row) => (r[`c:${c}`] as number | undefined) ?? null,
      type: 'number' as const,
    })),
    { header: 'Total', value: (r: Row) => r.total as number, type: 'number' },
  ];

  const rows: Row[] = [];
  for (const g of p.grids) {
    for (const r of g.rows) {
      const row: Row = { total: r.total };
      r.keys.forEach((k, i) => { row[`k${i}`] = label(p.rows[i])(k); });
      for (const c of p.columns) if (r.cells[c] != null) row[`c:${c}`] = r.cells[c];
      rows.push(row);
    }
    const total: Row = { total: g.total, k0: 'Grand Total' };
    for (const c of p.columns) if (g.cells[c] != null) total[`c:${c}`] = g.cells[c];
    rows.push(total);
  }
  sendXlsx(res, 'Production', cols, rows);
});

/* ------------------------------------------------------------------ *
 * Customer activity: repeat orders, and who has gone quiet
 * ------------------------------------------------------------------ */

/**
 * **`order`, and `view` is enough** — nothing here writes. The sheet reads
 * sales orders and nothing else, so one function is one guard, which is the
 * `book` tab's own gate; Quality, holding `order: none`, is refused.
 *
 * It goes through the page's existing `filter()`, so the export/domestic and
 * company controls narrow it for free — but note what that *means* here: the
 * flag narrows the **orders**, not the customers, so under *Export* the bands
 * read "no export order in 3 months" and a purely domestic buyer reads *Never
 * ordered*. The page says so in a line under the control.
 *
 * **The page's date range is ignored**, like the dashboard's morning cards:
 * dormancy is a question about *now*, and measuring "no order in 3 months"
 * inside a window is incoherent. (It is drawn only on the `dispatch` tab.)
 */
const activityFilters = (req: AuthedRequest) =>
  readColumnFilters(req.query as Record<string, unknown>, CUSTOMER_FILTERABLE);

const activityOpts = (req: AuthedRequest): ActivityOptions => ({
  includeNever: req.query.include_never === '1',
  includeDisabled: req.query.include_disabled === '1',
});

reportsRouter.get('/customers/export', requirePermission('order'), (req: AuthedRequest, res) => {
  const a = customerActivity(filter(req, 'c.id'), todayIso(), activityOpts(req), activityFilters(req));
  /*
   * One row per customer, which is the shape on screen — and the value as
   * **one numeric column per currency**, built from the currencies the
   * filtered rows actually carry. The cell on screen lists them because a
   * column each would be mostly empty on a two-book desk; in a file a text
   * cell like `₹3,50,000 · $12,000` could not be summed, which is the one way
   * an export can be useless while looking right (`xlsx.ts`'s own rule).
   */
  const rows: Row[] = a.rows.map((r) => {
    const row: Row = {
      customer: r.name, city: r.city, country: r.country, owner: r.owner_name,
      orders: r.orders, first_order: r.first_order, last_order: r.last_order,
      months: r.months_since, status: BAND_LABEL[r.status],
    };
    for (const v of r.value) row[`v:${v.currency}`] = v.amount;
    return row;
  });
  const cols: Column<Row>[] = [
    { header: 'Customer', value: (r) => String(r.customer ?? '') },
    { header: 'City', value: (r) => String(r.city ?? '') },
    { header: 'Country', value: (r) => String(r.country ?? '') },
    { header: 'Owner', value: (r) => String(r.owner ?? '') },
    { header: 'Orders', value: (r) => (r.orders as number), type: 'number' },
    { header: 'First order', value: (r) => (r.first_order as string) || null, type: 'date' },
    { header: 'Last order', value: (r) => (r.last_order as string) || null, type: 'date' },
    // Blank, never zero, on a customer who has no dated order to count from.
    { header: 'Months since', value: (r) => (r.months as number | null), type: 'number' },
    { header: 'Status', value: (r) => String(r.status ?? '') },
    ...a.currencies.map((cur): Column<Row> => ({
      header: `Value (${cur || 'no currency'})`,
      value: (r) => (r[`v:${cur}`] as number | undefined) ?? null,
      type: 'money',
    })),
  ];
  sendXlsx(res, 'Customer activity', cols, rows);
});

/**
 * One column's tick list, over every *other* filter on the sheet — the Due
 * sheet's own `/facet`, answering the same shape. A column this build does not
 * know is refused by name, and one filtered by a range has no list to offer,
 * which is said rather than answered with an empty one.
 */
reportsRouter.get('/customers/facet', requirePermission('order'), (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isColumnOf(CUSTOMER_FILTERABLE, column)) {
    return res.status(400).json({ error: `Not a filterable column: ${column}` });
  }
  if (CUSTOMER_FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  return res.json(customerFacet(
    filter(req, 'c.id'), todayIso(), column, activityOpts(req), activityFilters(req),
    { search: String(req.query.search ?? '') },
  ));
});

reportsRouter.get('/customers', requirePermission('order'), (req: AuthedRequest, res) => {
  res.json(customerActivity(filter(req, 'c.id'), todayIso(), activityOpts(req), activityFilters(req)));
});
