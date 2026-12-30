import { db } from '../db/connection.js';
import { ORDER_JOB_END } from './production.js';
import { round2 } from './totals.js';
import { monthsBetween, addDaysIso } from './months.js';
import { STATUS_SQL, statusSqlFor } from './proformaStatus.js';
import { trackerRows, latestEta, type InvoiceHead, type TrackerRow } from './invoiceTracker.js';
import type { ColumnFilterSet, Facet, FilterKind } from './columnFilters.js';
import { placeOf, destSql } from './place.js';

/**
 * The Reports page: four of the desk's own pivot sheets, derived on read
 * (2026-09-15, from screenshots of the Excel — *Proforma invoice – Planned for
 * production*, *Proforma Invoice yet to be scheduled*, *Proforma invoice –
 * Dispatch by month*, and a customer-wise due list with a colour per row).
 *
 * Nothing here is stored and nothing here is a second opinion: the proforma
 * figures are the documents' own `grand_total`, the invoice balances are
 * `invoiceReceivable`'s through `trackerRows`, and a proforma's status is
 * read through `STATUS_SQL`, so *Expired* means what the list means by it.
 *
 * **Every figure is per currency.** A row is a customer × SPOC × currency,
 * and the grand-total line is one entry per currency — the rule
 * `receivables.ts` states, that money only adds up within one currency. The
 * client draws them one after another, a block per currency, each closing
 * on its own grand total.
 *
 * The functions take a `ReportFilter` rather than a request so the tests can
 * call them the way `materialSchedule()` is called; the route builds it from
 * `scopeClause` and `?company=`.
 */

export interface ReportFilter {
  /** From `scopeClause(req, '<alias>.customer_id')`; `sql` blank means unrestricted. */
  scope: { sql: string; params: unknown[] };
  /** 0 means every selling entity. */
  companyId: number;
  /**
   * Export (1) or domestic (0) documents alone; **absent or null is both**
   * (2026-11-16, the client: *"Add export domestic filter in reports"*).
   *
   * Silence meaning *every document* is what keeps every caller that predates
   * this reading as it did, and is what the page shows until somebody picks a
   * side. It is read off **each document's own `is_export`** — the sheet is
   * about proformas, or invoices, or the three selling documents, and a
   * line's side is its document's rather than its customer's: the customer
   * book is no guide here, Aglo selling abroad through Dubai and Mauritius
   * intermediaries registered in India.
   */
  isExport?: 0 | 1 | null;
}

export interface PivotRow {
  customer_id: number;
  customer_name: string;
  /** The document's Prepared By — the sheet's SPOC column. Blank stays blank. */
  spoc: string;
  currency: string;
  /** Column key → sum of the documents' grand totals. */
  cells: Record<string, number>;
  /** Column key → how many documents that sum is over. */
  counts: Record<string, number>;
  total: number;
  count: number;
}

export interface PivotTotals { currency: string; cells: Record<string, number>; total: number; count: number }

export interface Pivot {
  /** Column keys, ascending. */
  columns: string[];
  rows: PivotRow[];
  /** One entry per currency present — never one figure across them. */
  totals: PivotTotals[];
}

interface Cell {
  customer_id: number; customer_name: string; spoc: string | null; currency: string;
  col: string; total: number; count: number;
}

/** Fold the grouped SQL rows into the sheet's shape. */
function buildPivot(cells: Cell[], fixedColumns?: string[]): Pivot {
  const rows = new Map<string, PivotRow>();
  const totals = new Map<string, PivotTotals>();
  const columns = new Set<string>(fixedColumns ?? []);
  for (const c of cells) {
    const spoc = String(c.spoc ?? '').trim();
    const key = `${c.customer_id}|${spoc}|${c.currency}`;
    let row = rows.get(key);
    if (!row) {
      row = { customer_id: c.customer_id, customer_name: c.customer_name, spoc, currency: c.currency, cells: {}, counts: {}, total: 0, count: 0 };
      rows.set(key, row);
    }
    row.cells[c.col] = round2((row.cells[c.col] ?? 0) + c.total);
    row.counts[c.col] = (row.counts[c.col] ?? 0) + c.count;
    row.total = round2(row.total + c.total);
    row.count += c.count;
    let t = totals.get(c.currency);
    if (!t) { t = { currency: c.currency, cells: {}, total: 0, count: 0 }; totals.set(c.currency, t); }
    t.cells[c.col] = round2((t.cells[c.col] ?? 0) + c.total);
    t.total = round2(t.total + c.total);
    t.count += c.count;
    columns.add(c.col);
  }
  const list = [...rows.values()].sort((a, b) =>
    a.customer_name.localeCompare(b.customer_name) || a.spoc.localeCompare(b.spoc) || a.currency.localeCompare(b.currency));
  return {
    columns: fixedColumns ?? [...columns].sort(),
    rows: list,
    totals: [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

function scoped(f: ReportFilter, alias: string, extra: string[], params: unknown[]): { where: string; params: unknown[] } {
  const where = [...extra];
  const all = [...params];
  if (f.scope.sql) { where.push(f.scope.sql); all.push(...f.scope.params); }
  if (f.companyId > 0) { where.push(`${alias}.company_id = ?`); all.push(f.companyId); }
  // Every sheet this serves is one document table, and that table carries its
  // own flag, so the whole export/domestic filter is this one line: the four
  // pivots narrow together or not at all.
  if (f.isExport === 0 || f.isExport === 1) { where.push(`${alias}.is_export = ?`); all.push(f.isExport); }
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params: all };
}

/**
 * The date a sales order is planned for: the **revised** production date,
 * falling back to the originally scheduled one, then the promised one — the
 * sheet's own *Revised* column — and since the order form stopped offering
 * any of the three (2026-09-25), finally to the latest finish across the
 * order's own live jobs. Blank in all four is blank, never today.
 *
 * The fallback is what keeps these two sheets answering at all. Both read this
 * one expression — *Planned for production* is the orders it can date and
 * *Yet to be scheduled* is the rest — so they stay **exact complements** over
 * the booked proformas however many steps it grows, which is what the
 * complement test asserts. Without it every order raised since that date fell
 * to the second sheet for ever, whatever the floor had planned.
 */
const PROD_DATE_SQL = `COALESCE(NULLIF(o.revised_date, ''), NULLIF(o.scheduled_date, ''), NULLIF(o.promised_date, ''), ${ORDER_JOB_END('o')}, '')`;
/**
 * Which of `PROD_DATE_SQL`'s four steps answered, so a row can say whether the
 * date on it is the order's **own** statement or the floor's plan read through
 * — `ORDER_DUE_SOURCE`'s rule, one expression over. Only ever asked of a row
 * the expression could date, so `jobs` is the only remaining case.
 */
const PROD_DATE_SOURCE = `CASE
  WHEN o.revised_date <> '' THEN 'revised'
  WHEN o.scheduled_date <> '' THEN 'scheduled'
  WHEN o.promised_date <> '' THEN 'promised'
  ELSE 'jobs' END`;

const OPEN_ORDER_SQL = `o.status NOT IN ('completed', 'cancelled')`;

const PIVOT_SELECT = `p.customer_id, c.name AS customer_name, p.prepared_by AS spoc, p.currency`;

/**
 * *Planned for production*: every proforma whose booked order is open and has
 * a production date, under that date. `p.status <> 'cancelled'` is the only
 * status guard — a booked proforma reads *Sales Order Generated*, and one
 * whose status was set by hand still has an open order with a date, which is
 * the fact the sheet reports.
 */
export function plannedReport(f: ReportFilter): Pivot {
  const q = scoped(f, 'p', [`p.status <> 'cancelled'`, OPEN_ORDER_SQL, `${PROD_DATE_SQL} <> ''`], []);
  const cells = db.prepare(
    `SELECT ${PIVOT_SELECT}, ${PROD_DATE_SQL} AS col, SUM(p.grand_total) AS total, COUNT(*) AS count
       FROM proforma_invoices p
       JOIN customers c ON c.id = p.customer_id
       JOIN orders o ON o.id = p.order_id
       ${q.where}
      GROUP BY p.customer_id, p.prepared_by, p.currency, col`
  ).all(...(q.params as never[])) as unknown as Cell[];
  return buildPivot(cells);
}

export const UNSCHEDULED_COLUMNS = ['pending', 'confirmed'] as const;

/**
 * *Yet to be scheduled*: **Pending** is a proforma with the buyer (`sent`);
 * **Confirmed – not scheduled** is one the buyer has confirmed or paid an
 * advance on, or one booked whose order has no production date yet — so
 * nothing falls through the gap between this and *Planned for production*:
 * over the booked proformas the two WHEREs are exact complements, and there
 * is a test asserting it. A lapsed offer reads `expired` through
 * `STATUS_SQL` and is nobody's pending work; drafts and cancellations are not
 * offers at all; a booked proforma whose order is finished is finished.
 */
export function unscheduledReport(f: ReportFilter): Pivot {
  const q = scoped(f, 'p', [
    `(${STATUS_SQL} IN ('sent', 'order_confirmed', 'advance_received')
      OR (p.status = 'in_production' AND (o.id IS NULL OR (${OPEN_ORDER_SQL} AND ${PROD_DATE_SQL} = ''))))`,
  ], []);
  const cells = db.prepare(
    `SELECT ${PIVOT_SELECT},
            CASE WHEN ${STATUS_SQL} = 'sent' THEN 'pending' ELSE 'confirmed' END AS col,
            SUM(p.grand_total) AS total, COUNT(*) AS count
       FROM proforma_invoices p
       JOIN customers c ON c.id = p.customer_id
       LEFT JOIN orders o ON o.id = p.order_id
       ${q.where}
      GROUP BY p.customer_id, p.prepared_by, p.currency, col`
  ).all(...(q.params as never[])) as unknown as Cell[];
  return buildPivot(cells, [...UNSCHEDULED_COLUMNS]);
}

/** One booked order waiting for a production date, with what it would take. */
export interface UnscheduledOrder {
  order_id: number;
  number: string;
  date: string;
  customer_id: number;
  customer_name: string;
  spoc: string | null;
  currency: string;
  total: number;
  lines: number;
  /** Every job on the order, so the row can tell "none" from "all finished". */
  jobs_total: number;
  /** The ones a schedule press would actually date. */
  jobs_plannable: number;
}

/**
 * The orders behind the *Confirmed – not scheduled* column that can actually
 * be scheduled (2026-12-28) — a booked order, open, with no production date.
 *
 * It reuses that column's **own** last branch rather than restating it, so the
 * list and the figure above it can never come to describe different sets, and
 * the same `scoped()` filter so it narrows with the sheet. It is deliberately
 * a **subset** of that column: a proforma at `sent`, `order_confirmed` or
 * `advance_received` has no order booked and therefore no job to date, which
 * is why the card says how many of the figure it covers rather than letting
 * the count read as the whole of it.
 *
 * An order with nothing plannable is **returned, not filtered out** — the
 * `order.batches` rule, that a list silently missing what somebody is looking
 * for reads as a fault where one saying why says what to do next. The two
 * counts are what let the row say which of the two reasons it is.
 *
 * Not paged, like every sheet on this page: it is bounded by what is waiting
 * rather than by how long the business has been trading, and it is a queue
 * meant to empty.
 */
export function unscheduledOrders(f: ReportFilter): UnscheduledOrder[] {
  const q = scoped(f, 'p', [
    `p.status = 'in_production'`, OPEN_ORDER_SQL, `${PROD_DATE_SQL} = ''`,
  ], []);
  return db.prepare(
    `SELECT o.id AS order_id, o.number, o.date, p.customer_id, c.name AS customer_name,
            p.prepared_by AS spoc, p.currency, o.grand_total AS total,
            (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.is_charge = 0) AS lines,
            (SELECT COUNT(*) FROM work_orders w WHERE w.order_id = o.id) AS jobs_total,
            (SELECT COUNT(*) FROM work_orders w
              WHERE w.order_id = o.id AND w.status NOT IN ('done', 'cancelled')) AS jobs_plannable
       FROM proforma_invoices p
       JOIN customers c ON c.id = p.customer_id
       JOIN orders o ON o.id = p.order_id
       ${q.where}
      ORDER BY o.date, o.id`
  ).all(...(q.params as never[])) as unknown as UnscheduledOrder[];
}

export interface ScheduledOrder extends UnscheduledOrder {
  /** The date this sheet has it under — `PROD_DATE_SQL`'s own answer. */
  planned: string;
  /** Which step of that expression answered. */
  date_source: 'revised' | 'scheduled' | 'promised' | 'jobs';
}

/**
 * The orders **behind** *Planned for production*, one row each, so a date can
 * be corrected from the sheet that shows it (2026-12-30, the client: *"I want
 * to change the dates on this page directly and its gets updated
 * everywhere"*).
 *
 * `unscheduledOrders` read the other way: the same booked proformas, over the
 * same joins and the same scope, differing only in whether `PROD_DATE_SQL`
 * could date them — so the two lists partition that set exactly as the two
 * pivots do, and a row moves from one to the other by being given a date.
 */
export function scheduledOrders(f: ReportFilter): ScheduledOrder[] {
  const q = scoped(f, 'p', [
    `p.status <> 'cancelled'`, OPEN_ORDER_SQL, `${PROD_DATE_SQL} <> ''`,
  ], []);
  return db.prepare(
    `SELECT o.id AS order_id, o.number, o.date, p.customer_id, c.name AS customer_name,
            p.prepared_by AS spoc, p.currency, o.grand_total AS total,
            ${PROD_DATE_SQL} AS planned, ${PROD_DATE_SOURCE} AS date_source,
            (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id AND oi.is_charge = 0) AS lines,
            (SELECT COUNT(*) FROM work_orders w WHERE w.order_id = o.id) AS jobs_total,
            (SELECT COUNT(*) FROM work_orders w
              WHERE w.order_id = o.id AND w.status NOT IN ('done', 'cancelled')) AS jobs_plannable
       FROM proforma_invoices p
       JOIN customers c ON c.id = p.customer_id
       JOIN orders o ON o.id = p.order_id
       ${q.where}
      ORDER BY planned, o.id`
  ).all(...(q.params as never[])) as unknown as ScheduledOrder[];
}

/**
 * Every `YYYY-MM` from `from` to `to`, inclusive, so an empty month still has
 * a column. It lives in `services/months.ts` since the order-book pivot wants
 * it too, and is re-exported here because this is where its callers look.
 */
export { monthsBetween };

/**
 * *Dispatch by month*: commercial invoices under the month of their date —
 * the same bucketing as the dashboard's invoiced-by-month series, so the two
 * agree. Amounts billed, by the client's choice, rather than the value of
 * goods on each lorry.
 */
export function dispatchReport(f: ReportFilter, from: string, to: string): Pivot {
  const q = scoped(f, 'i', ['i.date >= ?', 'i.date <= ?'], [from, to]);
  const cells = db.prepare(
    `SELECT i.customer_id, c.name AS customer_name, i.prepared_by AS spoc, i.currency,
            substr(i.date, 1, 7) AS col, SUM(i.grand_total) AS total, COUNT(*) AS count
       FROM commercial_invoices i
       JOIN customers c ON c.id = i.customer_id
       ${q.where}
      GROUP BY i.customer_id, i.prepared_by, i.currency, col`
  ).all(...(q.params as never[])) as unknown as Cell[];
  return buildPivot(cells, monthsBetween(from, to));
}

/* ------------------------------------------------------------------ due */

export type DueColour = 'red' | 'yellow' | 'green';

export interface DueInvoice {
  id: number; number: string; date: string;
  /**
   * Whose invoice it is — **on the row rather than over a block of them**
   * (2026-12-04, the client with the sheet beside their own spreadsheet:
   * *"I need customer wise in line"*).
   *
   * It was a group header from the day this sheet was built, which is where
   * their first screenshot put it (2026-09-15, *"Customer wise"*). Flat, the
   * sheet is their own column list in their own order and every column can
   * carry a filter — which a header spanning the table cannot. What the
   * grouping bought is kept as a tick rather than lost: *Subtotal per
   * customer* draws the per-buyer lines back.
   */
  customer_id: number; customer_name: string; currency: string;
  grand_total: number; balance_due: number;
  /**
   * The invoice's **Prepared By** — the sheet's SPOC column, and the same
   * column the three pivots beside this one read (2026-11-16, the client:
   * *"Add spoc column in this sheet"*). It is a fact about the invoice
   * rather than about the customer, so it rides the row: one buyer's two
   * invoices can be two people's to chase.
   */
  spoc: string;
  /**
   * The proforma behind it — the sheet's **PI ref**, which is the number the
   * buyer ordered against and quotes back, where the invoice number is ours
   * (2026-12-04, the client, with the column list for this sheet).
   *
   * The invoice's own `pi_id`, else backwards through the order it bills, by
   * the proforma's `order_id` back-pointer — `ORDER_BEHIND_INVOICE` read the
   * other way round, since an order has no `pi_id` and the link lives on the
   * proforma. Blank where the record names neither, never a guess.
   */
  pi_number: string;
  /**
   * What has actually been banked against it — `invoiceReceivable`'s
   * `amount_received`, which is money paid directly **plus** the share of the
   * proforma's advance this invoice absorbed. The sheet's *Collected*.
   *
   * A credit note is deliberately **not** in it, though it closes a balance:
   * an invoice settled by credit note has been paid by nobody, which is the
   * rule `receivables.ts` states about reporting `credited` beside `received`
   * rather than inside it. So `grand_total - collected - credited =
   * balance_due`, and `credited` rides the row so the screen can print the
   * one term that would otherwise make the subtraction not add up.
   */
  collected: number;
  credited: number;
  /**
   * When the goods land — the latest ETA among the trips billed under this
   * invoice, through `latestEta`, so this and the due date beside it cannot
   * name different days. Blank on a trip that states none, and on the
   * domestic lorries this book raised before the invoice became export-only.
   *
   * **Not gated on `dispatch`**, unlike `TrackerRow.shipments`: the due date
   * in the next column has *been* this ETA on an undated invoice since
   * 2026-09-15, printed with *on arrival* beside it, so the date already
   * reaches this sheet. Gating the column while leaving the fallback open
   * would be half a rule. It costs nothing either way under the matrix as it
   * stands — the sheet is `payment: full`, which is the super admin and Sales
   * alone, and both of those hold `dispatch`.
   */
  eta: string;
  due_date: string; due_on_arrival: boolean;
  /** Negative when overdue; null when there is no due date to count to. */
  days_to_due: number | null;
  colour: DueColour | null;
}

export interface DueReport {
  today: string; window_days: number; until: string;
  /**
   * One row per invoice, customer-wise — sorted by customer, then by the date
   * it falls due, so a buyer's rows are still adjacent and still read in the
   * order they want chasing. An invoice with no due date sorts last within
   * its customer: silence is not a date.
   */
  rows: DueInvoice[];
  /** How many of those rows have no due date at all — over the filtered set, like the rows. */
  undated_count: number;
}

/** Whole days from `from` to `to`, both `YYYY-MM-DD`, in UTC so no timezone touches it. */
export function daysBetween(from: string, to: string): number | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(from);
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(to);
  if (!a || !b) return null;
  const ms = Date.UTC(+b[1], +b[2] - 1, +b[3]) - Date.UTC(+a[1], +a[2] - 1, +a[3]);
  return Math.round(ms / 86_400_000);
}

export { addDaysIso };

/**
 * The client's own colours: red once the date has passed, yellow for the
 * week in front of it (today counts), green for the week after that.
 */
export function dueColour(days: number): DueColour | null {
  if (days < 0) return 'red';
  if (days <= 7) return 'yellow';
  if (days <= 14) return 'green';
  return null;
}

/**
 * The sheet's header filters — every column, the way the proforma list does it
 * (2026-12-04, the client: *"similar option to filter like in PI"*).
 *
 * **Described as a reader off the row rather than as SQL**, which is the one
 * real difference from `PROFORMA_FILTERABLE` and every other list's spec. Half
 * of what this sheet prints is not a column of anything: `balance_due`,
 * `collected`, `credited` and `due_date` come out of `invoiceReceivable` and
 * `trackerRows`, which walk the payments and the advances in TypeScript. A
 * WHERE clause over them would mean a second opinion about money written in
 * SQL beside the one the invoice page reads — the thing this file's own
 * opening paragraph refuses. So the rows are computed first and narrowed
 * after, and `columnWhere` is the one piece of `columnFilters.ts` this does
 * not share; the reader, the vocabulary and the facet's rules are shared, those
 * being the parts that are subtle rather than particular.
 *
 * `status` is the colour the row is tinted — and it is the one way to ask for
 * the invoices with **no due date at all**, a blank date falling in no range by
 * the rule `columnWhere` records. It is filtered on the Days heading, which is
 * the column that prints it in words (*26 overdue*, *in 4*, *today*).
 */
interface DueColumn {
  kind: FilterKind;
  /** What this column holds on one row — the value the cell prints, never a near one. */
  of: (r: DueInvoice) => string | number | null;
}

export const DUE_FILTERABLE = {
  customer: { kind: 'values', of: (r: DueInvoice) => r.customer_name },
  spoc: { kind: 'values', of: (r: DueInvoice) => r.spoc },
  date: { kind: 'dates', of: (r: DueInvoice) => r.date },
  number: { kind: 'values', of: (r: DueInvoice) => r.number },
  pi_number: { kind: 'values', of: (r: DueInvoice) => r.pi_number },
  amount: { kind: 'numbers', of: (r: DueInvoice) => r.grand_total },
  collected: { kind: 'numbers', of: (r: DueInvoice) => r.collected },
  // The figure the cell prints, which is the whole of what a filter on it can
  // honestly mean — the rule the proforma list's own Balance column states.
  balance: { kind: 'numbers', of: (r: DueInvoice) => r.balance_due },
  eta: { kind: 'dates', of: (r: DueInvoice) => r.eta },
  due_date: { kind: 'dates', of: (r: DueInvoice) => r.due_date },
  status: { kind: 'values', of: (r: DueInvoice) => r.colour ?? 'none' },
} as const satisfies Record<string, DueColumn>;

export type DueColumnKey = keyof typeof DUE_FILTERABLE;

/**
 * Does this row survive the filters? `except` leaves one column's own out,
 * which is what a tick list has to be built against — Excel's rule, so that
 * unticking something can put it back.
 *
 * Every refusal here is `columnWhere`'s, read off a value instead of a column:
 * a blank cell is a tickable value, **a blank date falls in no range at all**
 * (the guard that function records finding the hard way), and a value that is
 * not a number fails every comparison the way SQL's NULL does.
 */
function dueMatches(
  r: DueInvoice,
  c: ColumnFilterSet<DueColumnKey> | undefined,
  except?: DueColumnKey,
): boolean {
  if (!c) return true;
  for (const col of Object.keys(DUE_FILTERABLE) as DueColumnKey[]) {
    if (col === except) continue;
    const spec: DueColumn = DUE_FILTERABLE[col];
    const raw = spec.of(r);

    if (spec.kind === 'values') {
      const picked = c.values?.[col];
      if (picked?.length && !picked.includes(String(raw ?? ''))) return false;
      continue;
    }

    if (spec.kind === 'dates') {
      const from = c.from?.[col];
      const to = c.to?.[col];
      if (!from && !to) continue;
      const v = String(raw ?? '');
      if (v === '') return false;
      if (from && v < from) return false;
      if (to && v > to) return false;
      continue;
    }

    const min = c.min?.[col];
    const max = c.max?.[col];
    const n = Number(raw);
    if (min !== undefined && !(n >= min)) return false;
    if (max !== undefined && !(n <= max)) return false;
  }
  return true;
}

/**
 * Customer-wise, every invoice still owing money whose due date is within
 * the window or already past. The balance and the due date are
 * `trackerRows`' — typed `due_date`, else the shipment's ETA — so this and
 * the Receivables tracker cannot disagree about a row.
 */
export function dueReport(
  f: ReportFilter,
  today: string,
  windowDays = 14,
  cols?: ColumnFilterSet<DueColumnKey>,
  except?: DueColumnKey,
): DueReport {
  const q = scoped(f, 'i', [], []);
  const heads = db.prepare(
    `SELECT i.id, i.number, i.date, i.customer_id, COALESCE(c.name, '') AS customer_name,
            i.currency, i.is_export, i.grand_total, i.due_date,
            COALESCE(i.prepared_by, '') AS spoc,
            COALESCE(
              (SELECT p.number FROM proforma_invoices p WHERE p.id = i.pi_id),
              -- The order's own proforma, by its back-pointer. An invoice raised
              -- through the prefill carries pi_id and never reaches this arm; one
              -- raised before that was fixed (2026-09-10), or through the API,
              -- carries the order alone. A null i.order_id matches nothing rather
              -- than every unbooked proforma, SQL comparing NULL to NULL as
              -- unknown; LIMIT 1 makes the answer total rather than leaning on the
              -- one-order-per-proforma guard to keep it single.
              (SELECT p.number FROM proforma_invoices p WHERE p.order_id = i.order_id ORDER BY p.id LIMIT 1),
              ''
            ) AS pi_number
       FROM commercial_invoices i LEFT JOIN customers c ON c.id = i.customer_id
       ${q.where}
      ORDER BY i.date, i.id`
  ).all(...(q.params as never[])) as unknown as (InvoiceHead & { pi_number: string })[];
  /*
   * `pi_number` is carried beside the tracker's own rows rather than added to
   * `InvoiceHead`: `trackerRows` owns what a receivable is, and the PI
   * reference is this sheet's column alone.
   *
   * **`spoc` used to be here too and now comes through `trackerRows`** — the
   * Receivables tracker asked for the same column on 2026-12-09, so the reason
   * to keep it off that type has gone, and one source is one less way for the
   * two screens to name different people for one invoice.
   */
  const piOf = new Map(heads.map((h) => [h.id, String(h.pi_number ?? '').trim()]));
  const until = addDaysIso(today, windowDays);
  const all: DueInvoice[] = [];
  /*
   * Asked **with** its shipments, where this read them and threw them away:
   * the ETA is a column of this sheet now, and `shipmentsByInvoice` runs
   * either way (the due date falls back to it), so the flag costs one field
   * on the row rather than a second query.
   */
  for (const r of trackerRows(heads, true)) {
    if (r.balance_due <= 0) continue;
    /*
     * An invoice with no due date and no ETA is **listed, never dropped** —
     * it owes money and nobody has said when, which is a thing to act on
     * rather than a thing to hide. Flat, it is an ordinary row carrying
     * em-dashes where the dates would be, and the Days filter offers *No due
     * date* as the way to ask for exactly these.
     */
    if (r.due_date && r.due_date > until) continue;
    const days = r.due_date ? daysBetween(today, r.due_date) : null;
    all.push({
      id: r.id, number: r.number, date: r.date,
      customer_id: r.customer_id, customer_name: r.customer_name, currency: r.currency,
      grand_total: r.grand_total,
      collected: r.amount_received, credited: r.credited, balance_due: r.balance_due,
      spoc: r.spoc, pi_number: piOf.get(r.id) ?? '',
      eta: latestEta(r.shipments ?? []),
      due_date: r.due_date, due_on_arrival: r.due_on_arrival,
      days_to_due: days,
      colour: days == null ? null : dueColour(days),
    });
  }
  const rows = all.filter((r) => dueMatches(r, cols, except));
  rows.sort((a, b) =>
    a.customer_name.localeCompare(b.customer_name)
    || a.currency.localeCompare(b.currency)
    // Undated last within a customer: `due_date` is blank on those, and a
    // blank sorts before every date rather than after it.
    || (a.due_date || '9999-99-99').localeCompare(b.due_date || '9999-99-99')
    || a.number.localeCompare(b.number));
  return { today, window_days: windowDays, until, rows, undated_count: rows.filter((r) => !r.due_date).length };
}

/**
 * What one column's tick list should offer, over every *other* filter.
 *
 * Built by walking the rows rather than by grouping in SQL, for the reason
 * `DUE_FILTERABLE` gives — and that is honest here in a way it would not be on
 * a paged list: this sheet is **not paged**, so the rows it answers with are
 * the whole of it and a list measured over them is complete by construction.
 * `MasterList`'s own search makes the same call for the same reason.
 *
 * The search narrows as a plain substring, which is what `facetOver`'s escaped
 * `LIKE` amounts to from outside — typing a `%` finds a `%`.
 */
export function dueFacet(
  f: ReportFilter,
  today: string,
  column: DueColumnKey,
  cols: ColumnFilterSet<DueColumnKey> | undefined,
  opts: { search?: string; limit?: number } = {},
): Facet {
  const counts = new Map<string, number>();
  for (const r of dueReport(f, today, 14, cols, column).rows) {
    const v = String(DUE_FILTERABLE[column].of(r) ?? '');
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const search = String(opts.search ?? '').trim().toLowerCase();
  const values = [...counts]
    .map(([value, count]) => ({ value, count }))
    .filter((v) => !search || v.value.toLowerCase().includes(search));
  // Commonest first, so a capped list is the useful end of it; then by name,
  // which is a total ordering and so a stable one.
  values.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  return { values: values.slice(0, opts.limit ?? 300), total: values.length };
}

/* ------------------------------------------------------------------ *
 * The sales book: every live line, by customer or by where it is going
 * ------------------------------------------------------------------ */

/**
 * One listing over the three selling documents that are still somebody's work
 * (2026-10-16, the client: *"Is there a report which can give me summary of
 * country wise or customer wise: All Sales order, PI (not converted to SO),
 * Quotation (not converted to PI) — capturing date, product info, qty, unit
 * price and total"*).
 *
 * It is the one question the app could not answer: the order book's *Order
 * lines* view is sales orders alone, and nothing anywhere put the offers still
 * open beside the business already won.
 *
 * **Nothing is counted twice, and the rule is each document's own.** A
 * proforma appears only while `order_id IS NULL` — the back-pointer booking
 * sets, which is what `lockError` already reads as *converted* — and a
 * quotation only while no proforma names it, which is `quotationLockedBy`'s
 * own test rather than the `accepted` status it happens to set (a quotation
 * whose proforma was deleted is open again, and says so here). So the three
 * groups partition the live book: a line is in exactly one of them.
 *
 * **Dead documents are left out** at the client's word — a cancelled order, a
 * cancelled or lapsed proforma, a rejected or lapsed quotation. Lapsed is read
 * through `statusSqlFor`, so *expired* means here what the proforma list means
 * by it rather than a second reading of the same dates.
 *
 * **Charge lines are excluded**, the rule every reader of an item table
 * follows: freight is not a product and has no quantity anybody is selling.
 */
export type BookDoc = 'order' | 'proforma' | 'quotation';
export type BookGroupBy = 'customer' | 'country';

export interface BookLine {
  doc: BookDoc;
  doc_id: number;
  number: string;
  date: string;
  customer_id: number;
  customer_name: string;
  /** The destination as the document states it, else the customer's country. */
  country: string;
  /** Which of the two the line above came from — `''` when neither states one. */
  country_from: 'destination' | 'customer' | '';
  /** The catalogue product where the line names one, else its own wording. */
  product: string;
  description: string;
  color: string;
  /** The **billing** quantity and its basis, so qty × unit price is the total. */
  qty: number | null;
  unit: string;
  unit_price: number;
  currency: string;
  amount: number;
}

export interface BookTotal { currency: string; amount: number; lines: number }

export interface BookGroup {
  key: string;
  label: string;
  /** How many documents of each kind this group's lines came from. */
  counts: Record<BookDoc, number>;
  /** Per currency, never one figure across them. */
  totals: BookTotal[];
  lines: BookLine[];
}

export interface BookReport {
  by: BookGroupBy;
  /** The document kinds the caller may read — absent, not empty, is the rule. */
  included: BookDoc[];
  groups: BookGroup[];
  totals: BookTotal[];
  /** Lines the record cannot place under any country. */
  unplaced: number;
}

interface BookRow {
  doc: BookDoc; doc_id: number; number: string; date: string;
  customer_id: number; customer_name: string; customer_country: string;
  destination: string; currency: string;
  product: string; description: string; color: string;
  qty: number | null; unit: string; unit_price: number; amount: number;
}

/**
 * The three parts of the union, each naming its own *still open* rule.
 *
 * Every part joins `customers c`, which is what lets one `scopeClause` on
 * `c.id` cover all three — a scope clause per alias would be three chances to
 * forget one.
 */
function bookParts(docs: BookDoc[], f: ReportFilter): { sql: string[]; params: unknown[] } {
  const sql: string[] = [];
  const params: unknown[] = [];
  /**
   * The company and the export flag, per part and against that part's own
   * document — a sales order is export or domestic by `orders.is_export`, a
   * proforma by its own, a quotation by its own.
   *
   * One function emits the clause **and** pushes its parameter, in the same
   * step, which is what keeps three parts' placeholders and `params` in step:
   * written as two statements, a clause added to one part and a push added to
   * another is a silent shift of every parameter after it.
   */
  const narrow = (alias: string) => {
    let out = '';
    if (f.companyId > 0) { out += ` AND ${alias}.company_id = ?`; params.push(f.companyId); }
    if (f.isExport === 0 || f.isExport === 1) { out += ` AND ${alias}.is_export = ?`; params.push(f.isExport); }
    return out;
  };
  const head = (doc: BookDoc, alias: string, dest: string) => `
    SELECT '${doc}' AS doc, ${alias}.id AS doc_id, ${alias}.number AS number, ${alias}.date AS date,
           ${alias}.customer_id AS customer_id, COALESCE(c.name, '') AS customer_name,
           COALESCE(c.country, '') AS customer_country, ${dest} AS destination,
           ${alias}.currency AS currency,
           COALESCE(NULLIF(pr.name, ''), it.description, '') AS product,
           COALESCE(it.description, '') AS description, COALESCE(it.color, '') AS color,
           it.qty AS qty, COALESCE(it.unit, '') AS unit,
           COALESCE(it.unit_price, 0) AS unit_price, COALESCE(it.amount, 0) AS amount,
           it.sort_order AS sort_order, it.id AS line_id`;

  if (docs.includes('order')) {
    sql.push(`${head('order', 'o', destSql('order', 'o'))}
      FROM order_items it
      JOIN orders o ON o.id = it.order_id
      JOIN customers c ON c.id = o.customer_id
      LEFT JOIN products pr ON pr.id = it.product_id
     WHERE COALESCE(it.is_charge, 0) = 0
       AND o.status <> 'cancelled'${narrow('o')}`);
  }
  if (docs.includes('proforma')) {
    // Open means **not booked**: `order_id` is the back-pointer booking sets,
    // and it is what freezes the proforma everywhere else in the app.
    sql.push(`${head('proforma', 'pi', destSql('proforma', 'pi'))}
      FROM pi_items it
      JOIN proforma_invoices pi ON pi.id = it.pi_id
      JOIN customers c ON c.id = pi.customer_id
      LEFT JOIN products pr ON pr.id = it.product_id
     WHERE COALESCE(it.is_charge, 0) = 0
       AND pi.order_id IS NULL
       AND pi.status <> 'cancelled'
       AND ${statusSqlFor('pi')} <> 'expired'${narrow('pi')}`);
  }
  if (docs.includes('quotation')) {
    // A quotation is converted when a proforma **names** it, which is the test
    // `quotationLockedBy` uses — not the `accepted` status that conversion
    // happens to set, since deleting that proforma opens the quotation again.
    // A superseded revision is last round's answer and is never its own line.
    sql.push(`${head('quotation', 'q', destSql('quotation', 'q'))}
      FROM quotation_items it
      JOIN quotations q ON q.id = it.quotation_id
      JOIN customers c ON c.id = q.customer_id
      LEFT JOIN products pr ON pr.id = it.product_id
     WHERE COALESCE(it.is_charge, 0) = 0
       AND q.superseded_by IS NULL
       AND q.status NOT IN ('rejected', 'expired')
       AND NOT EXISTS (SELECT 1 FROM proforma_invoices x WHERE x.quotation_id = q.id)${narrow('q')}`);
  }
  return { sql, params };
}

/** Money only adds up within one currency — `receivables.ts`'s rule. */
function addTo(totals: BookTotal[], currency: string, amount: number) {
  const cur = String(currency || '');
  const found = totals.find((t) => t.currency === cur);
  if (found) { found.amount = round2(found.amount + amount); found.lines += 1; return; }
  totals.push({ currency: cur, amount: round2(amount), lines: 1 });
}

export function bookReport(
  f: ReportFilter,
  opts: { by: BookGroupBy; docs: BookDoc[] },
): BookReport {
  const docs = opts.docs;
  const empty: BookReport = { by: opts.by, included: docs, groups: [], totals: [], unplaced: 0 };
  if (!docs.length) return empty;

  const parts = bookParts(docs, f);
  if (!parts.sql.length) return empty;

  /*
   * The scope clause goes on the **outside**, over the union's own
   * `customer_id`, so it is written once rather than per part — and a part
   * added later is scoped by construction rather than by remembering.
   */
  const union = parts.sql.join('\n    UNION ALL\n');
  const where = f.scope.sql ? ` WHERE ${f.scope.sql.replace(/\bc\.id\b/g, 'book.customer_id')}` : '';
  const rows = db.prepare(
    `SELECT * FROM (${union}) book${where}
      ORDER BY customer_name, date DESC, number, sort_order, line_id`
  ).all(...([...parts.params, ...f.scope.params] as never[])) as unknown as BookRow[];

  const groups = new Map<string, BookGroup>();
  const totals: BookTotal[] = [];
  let unplaced = 0;

  for (const r of rows) {
    const place = placeOf(r);
    if (!place.country) unplaced += 1;
    const line: BookLine = {
      doc: r.doc,
      doc_id: Number(r.doc_id),
      number: String(r.number ?? ''),
      date: String(r.date ?? ''),
      customer_id: Number(r.customer_id),
      customer_name: String(r.customer_name ?? ''),
      ...place,
      product: String(r.product ?? ''),
      description: String(r.description ?? ''),
      color: String(r.color ?? ''),
      qty: r.qty === null || r.qty === undefined ? null : Number(r.qty),
      unit: String(r.unit ?? ''),
      unit_price: Number(r.unit_price ?? 0),
      currency: String(r.currency ?? ''),
      amount: Number(r.amount ?? 0),
    };

    /*
     * A line the record cannot place is grouped as such rather than dropped —
     * the `finishedGoods` rule about what cannot be placed, and the reason the
     * page can say how many there are instead of quietly showing a shorter
     * book than exists.
     */
    const key = opts.by === 'country' ? (line.country || '') : String(line.customer_id);
    const label = opts.by === 'country'
      ? (line.country || 'Not stated')
      : (line.customer_name || `Customer ${line.customer_id}`);
    let g = groups.get(key);
    if (!g) {
      g = { key, label, counts: { order: 0, proforma: 0, quotation: 0 }, totals: [], lines: [] };
      groups.set(key, g);
    }
    g.lines.push(line);
    addTo(g.totals, line.currency, line.amount);
    addTo(totals, line.currency, line.amount);
  }

  // How many *documents* each group's lines came from, not how many lines.
  for (const g of groups.values()) {
    for (const doc of ['order', 'proforma', 'quotation'] as BookDoc[]) {
      g.counts[doc] = new Set(g.lines.filter((l) => l.doc === doc).map((l) => l.doc_id)).size;
    }
    g.totals.sort((a, b) => a.currency.localeCompare(b.currency));
  }
  totals.sort((a, b) => a.currency.localeCompare(b.currency));

  const list = [...groups.values()].sort((a, b) => {
    // *Not stated* sits last wherever it appears, being an absence rather than
    // a place or a buyer.
    if (!a.key && b.key) return 1;
    if (a.key && !b.key) return -1;
    return a.label.localeCompare(b.label);
  });

  return { by: opts.by, included: docs, groups: list, totals, unplaced };
}
