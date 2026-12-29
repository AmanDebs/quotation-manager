import { db } from '../db/connection.js';
import { fgOnHandByProduct } from './finishedGoods.js';
import { PIECES_ORDERED_SQL } from './totals.js';
import { searchClause } from './search.js';
import { countOf } from './pagination.js';
import { monthsBetween } from './months.js';
import { round2 } from './totals.js';
import { LIVE_OK, JOB_START, JOB_END } from './production.js';
import { BUY_DATES_SQL } from './procurement.js';
import { INVOICE_ORDER_LINE_SQL } from './documentChain.js';
import {
  columnWhere, readColumnFilters, facetOver, isColumnOf,
  type ColumnFilterSet, type ColumnSpecs, type Facet, type FacetValue,
} from './columnFilters.js';

/**
 * The order book read one item at a time.
 *
 * The Orders page used to show one row per order; the real order desk works in
 * item rows — the same order number repeating down the sheet, one line per
 * product and colour, each with its own quantity and its own progress. This is
 * the one place that answers "every order line and how far along it is".
 *
 * **Position matching.** `dispatchProgress()` in `routes/orders.ts` matches
 * invoice lines to order lines by *position* — the index after
 * `ORDER BY sort_order, id`. Every `saveItems()` writes `sort_order = i`, so
 * position and `sort_order` happen to agree, but leaning on that quietly is how
 * the two would drift apart the first time someone inserts a line differently.
 * So the position is computed explicitly with `ROW_NUMBER()`, reproducing the
 * existing rule rather than assuming a shortcut — and in one statement, where
 * calling `dispatchProgress()` per order would be N+1.
 *
 * **Charge lines are excluded.** Freight is not something the floor makes or
 * ships and has no place in a product summary — the same call `goodsOnly()`
 * makes in `services/pdf.ts`.
 */

export type LineState = 'not_scheduled' | 'scheduled' | 'partially_dispatched' | 'fully_dispatched';

export interface OrderLine {
  order_id: number;
  order_number: string;
  date: string;
  /**
   * The order's own production dates — its original and the revised one where
   * set. Still sent and still on the row (the by-product fold's `next_due`
   * reads the first, and the spreadsheet export carries both), but since
   * 2026-09-25 the book's two date columns are the **job's** dates below.
   */
  promised_date: string;
  revised_date: string;
  /**
   * When the floor starts and finishes this line, from the work orders raised
   * against it (2026-09-25, at the client's word) — the **dates that stand**,
   * the revised one where a job carries it and the planned one otherwise
   * (`JOB_START`/`JOB_END`). Earliest start and latest finish across the
   * line's live jobs, since a split run is two jobs describing one line's
   * work. Blank where the line has no job, or none of its jobs has a date:
   * silence is not a date.
   */
  job_start: string | null;
  job_end: string | null;
  /** When the purchase bought for this line was placed, where there is one. */
  buy_placed?: string | null;
  /** When it is expected from the supplier. */
  buy_expected?: string | null;
  /** When it actually arrived, or null while nothing has. */
  buy_received?: string | null;
  /** `jobs` | `buy` | `none` — what the two dates above were read from. */
  date_source?: 'jobs' | 'buy' | 'none';
  /**
   * The same two read from the plan alone, so the screen can say which of the
   * dates beside it is a revision and show what it replaced rather than
   * substituting one date for another in silence.
   */
  planned_start: string | null;
  planned_end: string | null;
  customer_id: number;
  customer_name: string;
  company_name: string | null;
  /** Who booked the order. Null on one raised before the column existed. */
  created_by_name: string | null;
  /**
   * Who is handling the order — `orders.spoc`, the *Handled by (SPOC)*
   * field. What the book's own column shows since 2026-09-24, in place of
   * who booked it: the desk reads this column to find whose order it is,
   * and the person who typed it in is rarely that person.
   */
  spoc: string;
  is_export: number;
  order_status: string;
  /**
   * Where the goods are discharged, from the order. Blank on a domestic one.
   * Read off the order rather than the line: in the desk's own export tracker
   * it never differs between lines of one document — it is repeated there only
   * because a flat sheet has no other way to say it.
   */
  port_of_discharge: string;
  /** Position of this line within its order — the index the whole chain uses. */
  order_line: number;
  product_id: number | null;
  description: string;
  /** The catalogue product's own name; null on a custom line naming none. */
  product_name: string | null;
  code: string;
  color: string;
  unit: string;
  /** What was ordered, in pieces where the line states them. */
  ordered: number;
  /**
   * The rate, in whatever basis `unit` names — so a line quoted `per 1000`
   * carries 1.20 for ₹1.20 per thousand pieces, which is a thousandfold
   * different from the same figure read per piece. Any reader must print the
   * basis beside it; the screen and the export both do.
   */
  unit_price: number;
  amount: number;
  currency: string;
  made: number;
  sent: number;
  billed: number;
  state: LineState;
  /**
   * Finished goods on the shelf for this line's product, across every plant —
   * the same figure on every line of that product, since nothing reserves
   * stock to a line. `null` on a custom line naming no product: the ledger has
   * no row to read, which is not the same as none. Filled in by the route only
   * for a caller holding `fg`; absent, not zero, otherwise.
   */
  in_stock?: number | null;
}

export interface Filters {
  /** SQL fragment and params restricting to the caller's customers. */
  scopeSql?: string;
  scopeParams?: unknown[];
  status?: string;
  isExport?: number;
  companyId?: number;
  openOnly?: boolean;
  /** Free text — see `orderSearchClause` for the six columns it covers. */
  q?: string;
  /** Per-column filters, as the header dropdowns set them. */
  columns?: ColumnFilters;
}

/**
 * A filter on one column of the *Sales order lines* view — the spreadsheet
 * habit, asked for 2026-09-24 (*"Is it possible to add filter in header of
 * each column like in excel"*).
 *
 * A tick list per column, and a from/to for the dates and the three
 * quantities. It is **kept as a description rather than as SQL** for the
 * reason `scopeClause` and `searchClause` are: the same object has to reach
 * the paged list, its count, the per-product fold and the spreadsheet export,
 * and a second hand-built WHERE in any one of them is how the download comes
 * to hold rows the screen did not.
 */
export type ColumnFilters = ColumnFilterSet<FilterColumn>;

/** What the route reads off the query string, in this list's vocabulary. */
export const readLineFilters = (query: Record<string, unknown>): ColumnFilters =>
  readColumnFilters(query, FILTERABLE);

export type { Facet, FacetValue };

/**
 * One statement. The three progress figures are correlated subqueries rather
 * than joins so that a line with two work orders and three despatches still
 * produces exactly one row — a join would multiply them together.
 */
const SQL = `
  WITH lines AS (
    SELECT oi.*,
           ROW_NUMBER() OVER (PARTITION BY oi.order_id ORDER BY oi.sort_order, oi.id) - 1 AS pos
    FROM order_items oi
  ),
  /*
   * Which sales order each commercial invoice bills, by the walk
   * \`dispatchProgress()\` owns: the invoice's own \`order_id\`, else backwards
   * through its proforma's back-pointer.
   *
   * A **UNION of the two arms** rather than a COALESCE, because the figure
   * this feeds used to be an \`OR\` of the two conditions and must keep
   * answering identically: where an invoice names an order *and* its proforma
   * names a different one, both really did match, and preferring one would
   * quietly move a billed figure off an order. UNION (not ALL) collapses the
   * normal case, where the two agree, back to one row.
   */
  inv_order AS (
    SELECT id, order_id FROM commercial_invoices WHERE order_id IS NOT NULL
    UNION
    SELECT ci.id, pi.order_id
      FROM commercial_invoices ci
      JOIN proforma_invoices pi ON pi.id = ci.pi_id
     WHERE pi.order_id IS NOT NULL
  ),
  /*
   * Every invoice line's **position** within its own invoice, worked out once
   * for the whole book.
   *
   * Which order line each invoice line bills is \`INVOICE_ORDER_LINE_SQL\` —
   * the line it **states**, else its own position, which is the same
   * \`ROW_NUMBER()\` the \`lines\` CTE above uses for the other half of the
   * match. One way of saying "which line is this", not two: \`sent\` and
   * \`made\` below read \`di.order_line\` and \`w.order_line\` directly, and
   * since 2026-12-29 the invoice states its own too.
   *
   * It replaces a correlated subquery that derived the position by **counting
   * each line's predecessors**, which ran once per order line and so scanned
   * \`invoice_items\` once per row of the book. Measured on 820 customers, 512
   * sales orders, 1023 order lines and 301 invoices, a full scan of the book
   * took **36.1s**; this takes **4.7ms**, and agreed with it figure for figure
   * on all 1023 lines (500 of them carrying a billed figure). The cost was
   * linear in invoice lines *and* in order lines, so it grew as the product of
   * the two and was never going to stop getting worse.
   */
  billed_lines AS (
    SELECT io.order_id, il.pos, SUM(il.pcs) AS pcs
      FROM (
        SELECT ii.invoice_id,
               ${INVOICE_ORDER_LINE_SQL('ii')} AS pos,
               ${PIECES_ORDERED_SQL('ii')} AS pcs
          FROM invoice_items ii
      ) il
      JOIN inv_order io ON io.id = il.invoice_id
     GROUP BY io.order_id, il.pos
  )
  SELECT
    o.id AS order_id, o.number AS order_number, o.date, o.promised_date, o.revised_date,
    o.customer_id, c.name AS customer_name, co.company_name,
    u.name AS created_by_name, o.spoc,
    o.is_export, o.status AS order_status, o.currency, o.port_of_discharge,
    l.pos AS order_line, l.product_id, l.description, p.name AS product_name, l.code, l.color, l.unit,
    -- What the Item column actually prints: the catalogue name where the line
    -- names a product, else the line's own wording (2026-09-15). Selected as
    -- its own column so the header filter and its tick list read the one
    -- expression rather than each rebuilding it — two copies of "what does
    -- this cell say" is how a dropdown comes to offer a value that matches no
    -- row.
    COALESCE(NULLIF(p.name, ''), l.description) AS item_label,
    ${PIECES_ORDERED_SQL('l')} AS ordered,
    l.qty AS billing_qty,
    -- The rate, asked for 2026-10-15. Deliberately NOT converted to a
    -- per-piece or per-1000 figure here: amount is computed from this exact
    -- number against billing_qty, so a rate restated in another basis would
    -- stop reproducing the money beside it. The basis is the unit column
    -- selected above, and every reader prints it. (No backticks in here --
    -- this whole statement is a template literal.)
    l.unit_price,
    l.amount,
    COALESCE((
      SELECT SUM(${LIVE_OK('e')}) FROM production_entries e
      JOIN work_orders w ON w.id = e.work_order_id
      WHERE w.order_id = o.id AND w.order_line = l.pos AND w.status <> 'cancelled'
    ), 0) AS made,
    COALESCE((
      SELECT SUM(di.qty) FROM despatch_items di
      JOIN despatches d ON d.id = di.despatch_id
      WHERE d.order_id = o.id AND di.order_line = l.pos
    ), 0) AS sent,
    -- A job on this line committed to a slot: released, or given a start
    -- date — the order ladder's own rule for its Scheduled rung, restated
    -- per line (a job merely raised is neither).
    (
      SELECT COUNT(*) FROM work_orders w
      WHERE w.order_id = o.id AND w.order_line = l.pos AND w.status <> 'cancelled'
        AND (w.status <> 'planned' OR ${JOB_START('w')} <> '')
    ) AS scheduled_jobs,
    -- In pieces, like ordered and sent beside it: an invoice line is billed
    -- in its own basis (3,245 per 1000), and summing that against a piece
    -- count read a fully billed line as 0.1% shipped (2026-09-16).
    --
    -- Grouped in billed_lines above rather than correlated here, for the
    -- reason that CTE records. The other three progress figures stay
    -- correlated: each is bounded by one order line's own jobs or trips, so
    -- none of them scans a child table per row of the book. (No backticks in
    -- here -- this whole statement is a template literal.)
    COALESCE(bl.pcs, 0) AS billed,
    -- What the floor is doing about this line, from its own jobs. A **join**
    -- rather than the correlated subqueries above, and safe where those are
    -- necessary because it is grouped: one row per (order, line) whatever the
    -- job count, so a split run cannot multiply the line.
    -- The line's own start and finish, **whatever makes it**: the floor's
    -- jobs where it is made here, and the purchase bought for it where it is
    -- traded (2026-12-08). Before this a traded line read null in both and
    -- there was no box anywhere to type one into, those columns being the
    -- work order's and a bought-in line raising none.
    --
    -- The fall-through is the date that stands, exactly as JOB_END
    -- already means for a job: a purchase reads its arrival where the goods
    -- have come in and its expected date until they do. So planned_end
    -- keeps the expectation and the order book's own slip marker then says
    -- by how much a delivery was late, with no client change at all.
    COALESCE(j.job_start, b.buy_placed) AS job_start,
    COALESCE(j.job_end, b.buy_received, b.buy_expected) AS job_end,
    j.planned_start,
    COALESCE(j.planned_end, b.buy_expected) AS planned_end,
    b.buy_placed, b.buy_expected, b.buy_received,
    -- Which of the two the dates came from, so a screen can say it is reading
    -- a purchase rather than the plant's own plan — the rule
    -- ORDER_DUE_SOURCE already follows one document up.
    CASE WHEN j.job_start IS NOT NULL OR j.job_end IS NOT NULL THEN 'jobs'
         WHEN b.buy_placed IS NOT NULL THEN 'buy'
         ELSE 'none' END AS date_source
  FROM lines l
  JOIN orders o ON o.id = l.order_id
  -- LEFT, and grouped on its own side: a line nothing has been invoiced
  -- against must still list, and one billed across two invoices stays one row.
  LEFT JOIN billed_lines bl ON bl.order_id = o.id AND bl.pos = l.pos
  LEFT JOIN (
    SELECT order_id, order_line,
           MIN(NULLIF(${JOB_START('work_orders')}, '')) AS job_start,
           MAX(NULLIF(${JOB_END('work_orders')}, '')) AS job_end,
           MIN(NULLIF(planned_start, '')) AS planned_start,
           MAX(NULLIF(planned_end, '')) AS planned_end
      FROM work_orders
     WHERE status <> 'cancelled'
     GROUP BY order_id, order_line
  ) j ON j.order_id = o.id AND j.order_line = l.pos
  -- And what was bought for it. Grouped on its own side like the jobs beside
  -- it, so a line bought on two purchase orders stays one row.
  LEFT JOIN (${BUY_DATES_SQL}) b ON b.order_id = o.id AND b.order_line = l.pos
  JOIN customers c ON c.id = o.customer_id
  LEFT JOIN companies co ON co.id = o.company_id
  -- LEFT: a custom line names no product and must still list.
  LEFT JOIN products p ON p.id = l.product_id
  -- LEFT, not JOIN: an order whose author has since been deleted must still list.
  LEFT JOIN users u ON u.id = o.created_by
  WHERE l.is_charge = 0`;

/**
 * What the order book's one search box means.
 *
 * The Orders page reads the same book three ways and offers one box over all
 * of them, so the term has to mean the same thing in each — switching tabs
 * with something typed must not quietly change what is being looked for. That
 * is what this exists to guarantee, and why it is a function rather than a
 * column list: the per-order list has no line table joined and has to reach
 * the item columns through an EXISTS, so the two call sites need different
 * SQL for one rule. Two hand-written copies is how the tabs come to disagree.
 *
 * Six columns — our own number, the customer's PO number, the customer's
 * name, and the item's description, code and colour. Those are what somebody
 * at this desk actually has in hand when trying to find an order: a number
 * off an email, the buyer's reference off their purchase order, or the item.
 *
 * `itemAlias` names the line table when one is in scope. Without it the item
 * half becomes "does any line on this order match", which is the same
 * question asked of a row that is one order rather than one line.
 */
export function orderSearchClause(q: string | undefined, itemAlias?: string): { sql: string; params: unknown[] } {
  const term = String(q ?? '').trim();
  if (!term) return { sql: '', params: [] };
  const header = ['o.number', 'o.po_number', 'c.name'];
  if (itemAlias) {
    return searchClause(
      [...header, `${itemAlias}.description`, `${itemAlias}.code`, `${itemAlias}.color`],
      term,
    );
  }
  const head = searchClause(header, term);
  const items = searchClause(['i.description', 'i.code', 'i.color'], term);
  return {
    sql: `(${head.sql} OR EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND ${items.sql}))`,
    params: [...head.params, ...items.params],
  };
}

/**
 * Four states, in the client's own words (2026-09-20: *"change the state to
 * Not Scheduled >> Scheduled >> Partially dispatched >> Fully Dispatched"*),
 * replacing the five of *not started → in production → made → part shipped
 * → shipped*. The two production rungs folded into one: this view is read
 * for what is sold and what has gone, and how far the floor is with it is
 * the Work Orders page's figure.
 *
 * **Scheduled** is the order ladder's own rule read per line: a live job on
 * the line released or given a start date. Output booked counts too — a
 * job that has run was scheduled, whatever its status field says — so a
 * line never reads *Not scheduled* over pieces already made.
 *
 * Dispatched means the dispatch record says so, and nothing else (2026-09-16,
 * the client having raised an invoice and watched an unsent line read
 * *Shipped*). Until the dispatch register existed the invoice walk was the
 * only record of goods leaving, so a billed line counted as sent; on this
 * desk the invoice regularly goes out before the lorry, so that reading
 * called the paperwork a shipment. `billed` still rides the row — the order
 * book's Billed column and the ladder's *Completed* read it — but it no
 * longer stands in for the lorry.
 */
export function stateOf(ordered: number, made: number, sent: number, scheduledJobs: number): LineState {
  const out = sent;
  if (ordered > 0 && out >= ordered) return 'fully_dispatched';
  if (out > 0) return 'partially_dispatched';
  if (scheduledJobs > 0 || made > 0) return 'scheduled';
  return 'not_scheduled';
}

/**
 * The same four states in SQL, for the State column's own filter.
 *
 * A second copy of a rule, which this codebase pays for only where paging
 * forces it — and it does here exactly as it does for `RESULT_FAILED_SQL`: the
 * lines are paged, so a state computed after the fetch could only filter and
 * count the page in hand. What makes it cheaper than that precedent is that it
 * reads the **same four figures** `stateOf` reads, by their aliases, rather
 * than restating the arithmetic behind them; `orderLineFilters.test.ts` runs
 * both over every combination that matters and asserts they never differ.
 */
export const LINE_STATE_SQL = `
  CASE
    WHEN ordered > 0 AND sent >= ordered THEN 'fully_dispatched'
    WHEN sent > 0 THEN 'partially_dispatched'
    WHEN scheduled_jobs > 0 OR made > 0 THEN 'scheduled'
    ELSE 'not_scheduled'
  END`;

/**
 * The filters as SQL, kept apart from the query so the paged list and its
 * count are built from one description of "which lines".
 */
/**
 * The status clause every reader of the book shares (2026-09-20, the
 * client with the picker open on Not scheduled, Scheduled and Partially
 * dispatched: *"These 3 checkboxes should be clicked by default"*).
 *
 * A named status shows exactly what was named, as a comma list; `all`
 * shows everything; and **blank shows the open book** — every order not
 * completed or cancelled, which is what `?open=1` has always meant and is
 * now what the page opens on. Written as what is *hidden* rather than the
 * three the picker ticks, so an order still holding a retired status
 * (`confirmed`, `in_production`, `ready` — offered no box, being words the
 * client's list does not have) stays on the working list rather than
 * vanishing from it.
 */
export function statusClause(status: string | undefined, col = 'o.status'): { sql: string; params: unknown[] } {
  const s = String(status ?? '').trim();
  if (s === 'all') return { sql: '', params: [] };
  if (!s) return { sql: `${col} NOT IN ('completed', 'cancelled')`, params: [] };
  const list = s.split(',').map((v) => v.trim()).filter(Boolean);
  if (!list.length) return { sql: '', params: [] };
  return { sql: `${col} IN (${list.map(() => '?').join(', ')})`, params: list };
}

/**
 * Which columns carry a header filter, and what each one filters on.
 *
 * Every entry is an **alias of the outer query** rather than a table column,
 * which is what makes one mechanism cover all thirteen: `customer_name` is a
 * join, `item_label` a COALESCE, `ordered` a conversion, `sent` a correlated
 * subquery, `balance` arithmetic over two of those and `state` a CASE over
 * four. Filtering after the row is built costs a wrapper and buys a filter on
 * *what the column says*, which is the only thing somebody reading the screen
 * can mean.
 *
 * `kind` is what the dropdown offers: a tick list of the values in the book, a
 * pair of dates, or a pair of numbers. `Balance` is the one that has to be
 * restated rather than named — it is `Math.max(0, ordered - sent)` on the
 * client, and a filter that read anything else would disagree with the figure
 * printed beside it.
 */
export const FILTERABLE = {
  order_number: { sql: 'order_number', kind: 'values' },
  date: { sql: 'date', kind: 'dates' },
  customer: { sql: 'customer_name', kind: 'values' },
  port: { sql: 'port_of_discharge', kind: 'values' },
  item: { sql: 'item_label', kind: 'values' },
  color: { sql: 'color', kind: 'values' },
  qty: { sql: 'ordered', kind: 'numbers' },
  sent: { sql: 'sent', kind: 'numbers' },
  balance: { sql: 'CASE WHEN ordered > 0 THEN MAX(ordered - sent, 0) END', kind: 'numbers' },
  // The rate as the cell prints it, in the line's own basis — a range here
  // means "between these two numbers of whatever each line is quoted in",
  // which is what somebody reading a mixed book can mean by it.
  rate: { sql: 'unit_price', kind: 'numbers' },
  start: { sql: 'job_start', kind: 'dates' },
  end: { sql: 'job_end', kind: 'dates' },
  spoc: { sql: 'spoc', kind: 'values' },
  state: { sql: LINE_STATE_SQL, kind: 'values' },
} as const;

export type FilterColumn = keyof typeof FILTERABLE;

export const FILTER_COLUMNS = Object.keys(FILTERABLE) as FilterColumn[];

export function isFilterColumn(v: unknown): v is FilterColumn {
  return isColumnOf(FILTERABLE, v);
}

/**
 * The lines matching everything asked of them.
 *
 * Two layers, and the split is not cosmetic. The **inner** WHERE narrows rows
 * before the per-line subqueries run — scope, status, the search box — while
 * the **outer** one filters on what those subqueries produced, which is the
 * only place a filter on Sent, Balance or State can live. The query is wrapped
 * whether or not a column filter is set, so there is one shape to reason about
 * and `LINE_ORDER` names one set of columns.
 */
function lineWhere(f: Filters, except?: FilterColumn): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.scopeSql) { where.push(`o.${f.scopeSql}`); params.push(...(f.scopeParams ?? [])); }
  const status = statusClause(f.status);
  if (status.sql) { where.push(status.sql); params.push(...status.params); }
  if (f.isExport === 0 || f.isExport === 1) { where.push('o.is_export = ?'); params.push(f.isExport); }
  if (f.companyId) { where.push('o.company_id = ?'); params.push(f.companyId); }
  // `?open=1` — the dashboard's links — is the blank default said out loud.
  if (f.openOnly && f.status) where.push("o.status NOT IN ('completed','cancelled')");
  const search = orderSearchClause(f.q, 'l');
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  // The base query already carries a WHERE (charge lines are excluded there).
  const inner = `${SQL}${where.length ? ` AND ${where.join(' AND ')}` : ''}`;

  const cols = columnWhere(FILTERABLE, f.columns, except);
  params.push(...cols.params);
  return {
    sql: `SELECT * FROM (${inner}) t${cols.sql.length ? ` WHERE ${cols.sql.join(' AND ')}` : ''}`,
    params,
  };
}

// Over the wrapper's own aliases: `o` and `l` are out of scope outside it.
const LINE_ORDER = 'ORDER BY date DESC, order_id DESC, order_line';

/**
 * Every order line matching the filters.
 *
 * `page` cuts it to one page and is what the HTTP list passes on; the
 * per-product view deliberately does not, because folding lines up needs all
 * of them — a page of a total is not a total.
 */
export function orderLines(f: Filters = {}, page?: { limit: number; offset: number }): OrderLine[] {
  const { sql, params } = lineWhere(f);
  const args = page ? [...params, page.limit, page.offset] : params;
  const rows = db.prepare(
    `${sql} ${LINE_ORDER}${page ? ' LIMIT ? OFFSET ?' : ''}`
  ).all(...(args as never[])) as unknown as (OrderLine & { billing_qty: number | null; scheduled_jobs: number })[];

  return rows.map(({ scheduled_jobs, ...r }) => ({
    ...r,
    ordered: round2(r.ordered),
    made: round2(r.made),
    sent: round2(r.sent),
    billed: round2(r.billed),
    state: stateOf(r.ordered, r.made, Number(r.sent), Number(scheduled_jobs)),
  }));
}

/**
 * Put the shelf beside the demand. The order book is `order: view`; the
 * figure is `fg`, and under the current matrix every role that reads the book
 * also holds `fg` — so this binds on nobody today, and is kept for the reason
 * `exportOnlyInvoice` is kept: the rule lives where the answer is decided, so
 * narrowing a cell later narrows this with it.
 */
export function withStock<T extends { product_id: number | null }>(rows: T[]): (T & { in_stock: number | null })[] {
  const shelf = fgOnHandByProduct();
  return rows.map((r) => ({ ...r, in_stock: r.product_id == null ? null : (shelf.get(r.product_id) ?? 0) }));
}

/** How many lines match, for the pager. Counts the same query it pages. */
export function countOrderLines(f: Filters = {}): number {
  const { sql, params } = lineWhere(f);
  return countOf(sql, params);
}

/**
 * What one column's tick list should offer.
 *
 * **Measured over the whole filtered book, never the page on screen**, which
 * is the entire reason this is a server endpoint rather than a walk over the
 * rows the client already holds: these lines are paged, so a list built from
 * them would offer the fifty customers on page one and silently hide the other
 * seven hundred and seventy.
 *
 * Every other filter applies but this column's own — Excel's rule, and the one
 * that lets a choice be undone: a list narrowed by itself would show only what
 * was already ticked.
 *
 * `search` narrows on the server too, for the same reason. The live book names
 * 820 customers; a cap with a client-side search box would be a list that
 * stops finding things at an arbitrary depth, and this desk would meet that on
 * the first column they opened.
 */
export function lineFacet(
  f: Filters,
  column: FilterColumn,
  opts: { search?: string; limit?: number } = {},
): Facet {
  const { sql, params } = lineWhere(f, column);
  return facetOver(sql, params, FILTERABLE[column].sql, opts);
}

export interface ProductDemand {
  key: string;
  product_id: number | null;
  description: string;
  code: string;
  color: string;
  unit: string;
  ordered: number;
  made: number;
  shipped: number;
  to_ship: number;
  orders: number;
  /** Earliest promised date among lines not yet shipped; '' when none remain. */
  next_due: string;
  /** On the shelf for this product, as on the lines. `null` for a custom line. */
  in_stock?: number | null;
}

/**
 * The same lines folded up per product.
 *
 * Keyed on `product_id` where the line names a catalogue entry, and otherwise
 * on description + colour. A custom line is a real thing — an employee meeting
 * a new product mid-order is expected — so it groups by what it says rather
 * than being dropped or swept into one "custom" pile.
 */
export function productDemand(f: Filters = {}): ProductDemand[] {
  const groups = new Map<string, ProductDemand & { orderIds: Set<number> }>();

  for (const line of orderLines(f)) {
    const key = line.product_id
      ? `p:${line.product_id}`
      : `d:${line.description.trim().toLowerCase()}|${(line.color ?? '').trim().toLowerCase()}`;

    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        product_id: line.product_id,
        description: line.description,
        code: line.code,
        color: line.color,
        unit: line.unit,
        ordered: 0, made: 0, shipped: 0, to_ship: 0, orders: 0, next_due: '',
        orderIds: new Set<number>(),
      };
      groups.set(key, g);
    }

    // The dispatch record, as `stateOf` reads it — not the invoice.
    const out = line.sent;
    g.ordered = round2(g.ordered + line.ordered);
    g.made = round2(g.made + line.made);
    g.shipped = round2(g.shipped + out);
    g.to_ship = round2(g.to_ship + Math.max(0, line.ordered - out));
    g.orderIds.add(line.order_id);

    /*
     * Only unshipped lines can still be due; an empty date never wins.
     *
     * `ORDER_DUE`'s precedence read per line: the order's revised date, else
     * its promised one, else **this line's own latest job finish** — which is
     * already on the row and is the more precise answer, a five-line order
     * being able to have one line due this week and another next month. Two
     * corrections at once: this read `promised_date` alone, so a revision was
     * ignored, and since the form stopped offering either column there was
     * nothing to read on a new order.
     */
    const due = line.revised_date || line.promised_date || line.job_end || '';
    if (line.state !== 'fully_dispatched' && due) {
      if (!g.next_due || due < g.next_due) g.next_due = due;
    }
  }

  return [...groups.values()]
    .map(({ orderIds, ...g }) => ({ ...g, orders: orderIds.size }))
    // Most still to ship first: the page exists to say what to run next.
    .sort((a, b) => b.to_ship - a.to_ship || a.description.localeCompare(b.description));
}

/* ------------------------------------------------------------------- pivot */

/**
 * The same lines folded any way somebody asks (2026-10-30, the client: *"can
 * you create a pivot table"*).
 *
 * The Reports page already carried three pivots and every one of them is a
 * fixed shape — customer and SPOC down the side, dates or months across the
 * top. Each answers the question the Excel sheet it was copied from answered,
 * so a new question meant a new sheet and a release. This is the shape chosen
 * at the moment of asking: up to two dimensions down the side, one across the
 * top, and one measure.
 *
 * **It folds in TypeScript over `orderLines(f)`**, which is `productDemand`'s
 * own call one dimension up, and the reason is not laziness. `lineWhere` is
 * private, so a `GROUP BY` over it would mean exporting the single definition
 * of *which lines*; `FILTERABLE.balance` uses SQLite's two-argument scalar
 * `MAX`, which silently becomes the aggregate `MAX` in an aggregate position;
 * and a line's `state` is `stateOf` here and `LINE_STATE_SQL` there — folding
 * in TypeScript asks `stateOf`, so a pivot cell can never disagree with the
 * pill the list prints beside it. The cost is reading every matching line,
 * which on the live book is eight hundred of them.
 */

/**
 * The tail of a capped column axis. NUL cannot occur in a value read off a
 * row, so this can never collide with a real one.
 */
export const PIVOT_OTHER = '\u0000';

/** Row keys are joined on this for the grouping map, never shown. */
const KEY_SEP = '\u0001';

/**
 * How many columns a sheet draws before the rest are folded into one.
 *
 * Without a cap, picking *Item* across the top draws a column per catalogue
 * entry and the sheet is unreadable — the same reason `facetOver` caps a tick
 * list. Rows are deliberately **not** capped: the fold and the filters are
 * what keep them short, the card scrolls, and a row missing in silence is
 * worse than a long page.
 */
const COLUMN_CAP = 40;

/** A dimension the sheet can be grouped by. Sent with every answer. */
export interface PivotDimension {
  key: string;
  label: string;
  /**
   * The order book's own query key a cell links through, so a figure is never
   * a dead end — the rule the Reports sheets state about themselves. `''`
   * where this dimension is not one of the book's filters, and the cell is
   * then drawn as plain text rather than as a link that goes somewhere wrong.
   */
  param: string;
  /** How a value becomes that query string, and how the axis is ordered. */
  kind: 'values' | 'plain' | 'month';
}

/** A figure the cells can hold. Sent with every answer. */
export interface PivotMeasure {
  key: string;
  label: string;
  /**
   * Money adds up within one currency and not across, so a money sheet is
   * drawn once per currency — `receivables.ts`'s rule, which every pivot in
   * this app already follows.
   */
  money: boolean;
}

interface DimSpec extends PivotDimension {
  /** The raw value, which is what a link filters on. Labelling is the screen's. */
  of: (l: OrderLine) => string;
}

interface MeasureSpec extends PivotMeasure {
  of: (l: OrderLine) => number;
  /** Counted distinct rather than summed — see `orders`. */
  distinct?: boolean;
}

/** `2026-04-17` to `2026-04`; a blank date stays blank, never today's month. */
const monthOf = (d: string | null | undefined) => (d && d.length >= 7 ? d.slice(0, 7) : '');

/**
 * Ten of the thirteen drill through, because the order book's own filter keys
 * are known here. Company is deliberately absent: the control above the table
 * already answers *which entity*, and the row carries the name with no id to
 * filter on. Currency is the one that cannot drill, and says so.
 */
const DIMENSIONS: DimSpec[] = [
  { key: 'customer', label: 'Customer', param: 'f.customer', kind: 'values', of: (l) => l.customer_name },
  // The Item cell's own rule: the catalogue name where the line names a
  // product, else the line's own wording.
  { key: 'item', label: 'Item', param: 'f.item', kind: 'values', of: (l) => l.product_name || l.description },
  { key: 'color', label: 'Colour', param: 'f.color', kind: 'values', of: (l) => l.color },
  { key: 'spoc', label: 'SPOC', param: 'f.spoc', kind: 'values', of: (l) => l.spoc },
  { key: 'state', label: 'State', param: 'f.state', kind: 'values', of: (l) => l.state },
  { key: 'port', label: 'Dest Port', param: 'f.port', kind: 'values', of: (l) => l.port_of_discharge },
  { key: 'order_number', label: 'Sales Order', param: 'f.order_number', kind: 'values', of: (l) => l.order_number },
  { key: 'status', label: 'Order status', param: 'status', kind: 'plain', of: (l) => l.order_status },
  // The raw key is the query value and the screen labels it, which is why this
  // is `1`/`0` rather than the two words.
  { key: 'trade', label: 'Export / Domestic', param: 'export', kind: 'plain', of: (l) => (Number(l.is_export) === 1 ? '1' : '0') },
  { key: 'currency', label: 'Currency', param: '', kind: 'plain', of: (l) => l.currency },
  { key: 'month', label: 'Order month', param: 'f.date', kind: 'month', of: (l) => monthOf(l.date) },
  { key: 'start_month', label: 'Start month', param: 'f.start', kind: 'month', of: (l) => monthOf(l.job_start) },
  { key: 'end_month', label: 'Finish month', param: 'f.end', kind: 'month', of: (l) => monthOf(l.job_end) },
];

/**
 * Every measure the client asked for, and three that are refused.
 *
 * **Not offered, each for its own reason**, because all three look summable:
 * `unit_price` is a rate *in whatever basis `unit` names*, so a line quoted
 * per 1000 carries a figure a thousandfold from the same line read per piece;
 * `billing_qty` is the raw billed quantity in that same per-line basis, and
 * mixing the two is the defect of 2026-09-16 where a fully billed line read
 * 0.1% shipped; and `in_stock` is the *same figure on every line of that
 * product*, since nothing reserves stock to a line, so summing it multiplies
 * by the line count.
 */
const MEASURES: MeasureSpec[] = [
  { key: 'ordered', label: 'Pieces ordered', money: false, of: (l) => l.ordered },
  { key: 'sent', label: 'Pieces sent', money: false, of: (l) => l.sent },
  /*
   * Clamped per line and only then summed. `SUM(MAX(ordered - sent, 0))` and
   * `SUM(ordered) - SUM(sent)` part company the moment one line over-ships,
   * and this book over-ships — the dispatch form allows ±10% on purpose. The
   * same way round as `productDemand`'s `to_ship`.
   */
  { key: 'balance', label: 'Balance to send', money: false, of: (l) => Math.max(0, l.ordered - l.sent) },
  // Already `LIVE_OK`, so a condemned lot counts for nothing here either.
  { key: 'made', label: 'Pieces made', money: false, of: (l) => l.made },
  { key: 'billed', label: 'Pieces billed', money: false, of: (l) => l.billed },
  { key: 'value', label: 'Value', money: true, of: (l) => l.amount },
  { key: 'lines', label: 'Lines', money: false, of: () => 1 },
  /*
   * Distinct, never a sum: an order with five lines is one order, and every
   * per-order figure added over lines is multiplied by that order's line
   * count. `productDemand` keeps a Set for exactly this.
   */
  { key: 'orders', label: 'Sales orders', money: false, of: () => 0, distinct: true },
];

/** The vocabulary, sent with the answer so the pickers hold no second copy. */
export const PIVOT_DIMENSIONS: PivotDimension[] = DIMENSIONS.map(({ of, ...d }) => d);
export const PIVOT_MEASURES: PivotMeasure[] = MEASURES.map(({ of, distinct, ...m }) => m);

export interface OrderPivotRow {
  /** One raw value per row dimension — what this row's links filter on. */
  keys: string[];
  cells: Record<string, number>;
  /** Lines behind each cell, for the hover. */
  counts: Record<string, number>;
  total: number;
  count: number;
}

/** One sheet. Money is drawn once per currency; everything else once. */
export interface OrderPivotGrid {
  currency: string;
  rows: OrderPivotRow[];
  /** The grand-total row. */
  cells: Record<string, number>;
  total: number;
  count: number;
}

export interface OrderPivot {
  /** The dimensions in force, after unknown and repeated keys are dropped. */
  rows: string[];
  column: string;
  measure: string;
  money: boolean;
  /** The column axis, shared by every grid so the sheets can be read together. */
  columns: string[];
  /** Distinct column values folded into `PIVOT_OTHER`; 0 when none were. */
  folded: number;
  grids: OrderPivotGrid[];
  /** How many lines the sheet was folded from. */
  lines: number;
  dimensions: PivotDimension[];
  measures: PivotMeasure[];
}

interface Acc { n: number; lines: number; ids?: Set<number> }

export function pivotOrderLines(
  f: Filters = {},
  opts: { rows?: (string | undefined)[]; column?: string; measure?: string } = {},
): OrderPivot {
  /*
   * A key the build does not know is **ignored rather than trusted** — the
   * rule the permissions loader states about a stored level — so a stale link
   * falls back to the default instead of drawing a sheet of nothing.
   */
  const dims: DimSpec[] = [];
  for (const key of opts.rows ?? []) {
    const d = DIMENSIONS.find((x) => x.key === key);
    // The same dimension twice down the side is noise, not a second level.
    if (d && !dims.includes(d)) dims.push(d);
  }
  if (!dims.length) dims.push(DIMENSIONS[0]);
  const col = DIMENSIONS.find((d) => d.key === opts.column);
  const measure = MEASURES.find((m) => m.key === opts.measure) ?? MEASURES[0];

  const blank = (): Acc => (measure.distinct ? { n: 0, lines: 0, ids: new Set() } : { n: 0, lines: 0 });
  const add = (a: Acc, l: OrderLine) => {
    a.lines += 1;
    if (a.ids) a.ids.add(l.order_id);
    else a.n = round2(a.n + measure.of(l));
  };
  const value = (a: Acc) => (a.ids ? a.ids.size : a.n);
  const at = (m: Map<string, Acc>, k: string) => {
    let a = m.get(k);
    if (!a) { a = blank(); m.set(k, a); }
    return a;
  };

  interface Row { keys: string[]; cells: Map<string, Acc>; total: Acc }
  interface Grid { rows: Map<string, Row>; cols: Map<string, Acc>; total: Acc }
  const grids = new Map<string, Grid>();
  // The column axis is measured over every currency at once, so the stacked
  // money sheets share one set of columns and can be read against each other.
  const seen = new Map<string, Acc>();

  const lines = orderLines(f);
  for (const line of lines) {
    // '' unless the measure is money: pieces and counts add across currencies.
    const cur = measure.money ? line.currency : '';
    let g = grids.get(cur);
    if (!g) { g = { rows: new Map(), cols: new Map(), total: blank() }; grids.set(cur, g); }

    const keys = dims.map((d) => d.of(line));
    const rowKey = keys.join(KEY_SEP);
    let row = g.rows.get(rowKey);
    if (!row) { row = { keys, cells: new Map(), total: blank() }; g.rows.set(rowKey, row); }

    add(row.total, line);
    add(g.total, line);
    if (col) {
      const colKey = col.of(line);
      add(at(row.cells, colKey), line);
      add(at(g.cols, colKey), line);
      add(at(seen, colKey), line);
    }
  }

  /* --- the column axis, shared by every grid --- */
  let columns: string[] = [];
  let folded = 0;
  if (col) {
    const keys = [...seen.keys()];
    if (col.kind === 'month') {
      // Chronological, with every month in the span drawn even where it is
      // empty — the sheets' own rule. A line with no date is its own column
      // and goes last: silence is not a date.
      const dated = keys.filter((k) => k).sort();
      const span = dated.length ? monthsBetween(dated[0], dated[dated.length - 1]) : [];
      // Over the cap the oldest months fold, the recent ones being what
      // somebody is reading the sheet for.
      const kept = span.length > COLUMN_CAP ? span.slice(span.length - COLUMN_CAP) : span;
      folded = span.length - kept.length;
      columns = [...(folded ? [PIVOT_OTHER] : []), ...kept, ...(keys.includes('') ? [''] : [])];
    } else {
      const ordered = keys.sort((a, b) => value(seen.get(b)!) - value(seen.get(a)!) || a.localeCompare(b));
      const kept = ordered.slice(0, COLUMN_CAP);
      folded = ordered.length - kept.length;
      columns = [...kept, ...(folded ? [PIVOT_OTHER] : [])];
    }
  }
  const keep = new Set(columns);

  /** Cells by column, with anything past the cap gathered into one. */
  const spread = (m: Map<string, Acc>) => {
    const cells: Record<string, number> = {};
    const counts: Record<string, number> = {};
    let other: Acc | undefined;
    for (const [k, a] of m) {
      if (keep.has(k)) {
        cells[k] = value(a);
        counts[k] = a.lines;
      } else {
        if (!other) other = blank();
        // Merged rather than re-added: a distinct count has to union the sets
        // and a sum has to add the sums.
        other.lines += a.lines;
        if (other.ids && a.ids) for (const id of a.ids) other.ids.add(id);
        else other.n = round2(other.n + a.n);
      }
    }
    if (other) { cells[PIVOT_OTHER] = value(other); counts[PIVOT_OTHER] = other.lines; }
    return { cells, counts };
  };

  const chrono = dims[0].kind === 'month';
  const out: OrderPivotGrid[] = [...grids.entries()].map(([currency, g]) => {
    const rows = [...g.rows.values()].map((r) => {
      const { cells, counts } = spread(r.cells);
      return { keys: r.keys, cells, counts, total: value(r.total), count: r.total.lines };
    });
    rows.sort((a, b) => (chrono
      // A blank date last, as on the column axis.
      ? (a.keys[0] ? 0 : 1) - (b.keys[0] ? 0 : 1) || a.keys[0].localeCompare(b.keys[0])
      // Biggest first — `productDemand`'s rule, the sheet saying what matters.
      : b.total - a.total || a.keys.join(KEY_SEP).localeCompare(b.keys.join(KEY_SEP))));
    return { currency, rows, ...spread(g.cols), total: value(g.total), count: g.total.lines };
  });
  out.sort((a, b) => b.total - a.total || a.currency.localeCompare(b.currency));

  return {
    rows: dims.map((d) => d.key),
    column: col?.key ?? '',
    measure: measure.key,
    money: measure.money,
    columns,
    folded,
    grids: out,
    lines: lines.length,
    dimensions: PIVOT_DIMENSIONS,
    measures: PIVOT_MEASURES,
  };
}
