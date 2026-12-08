import { db } from '../db/connection.js';
import { round2 } from './totals.js';
import { ORDER_BUY_END } from './procurement.js';

/**
 * How much a job has actually made.
 *
 * Derived, never stored — the same rule `dispatchProgress()` and
 * `services/receivables.ts` follow. Output is the sum of the shift entries, so
 * deleting a mis-keyed entry corrects the figure by construction; a stored
 * `qty_produced` column would have to be remembered to correct, and one day
 * would not be.
 *
 * Everything here is in **pieces**. The floor counts pieces whatever the line
 * is billed in, which is also why a work order carries `qty_planned` rather
 * than borrowing the order line's billing quantity.
 */

/**
 * Output whose lot was condemned after inspection.
 *
 * A scrapped batch is goods that were made and then destroyed, so every
 * roll-up of what a job or an order **has** must stop counting it — otherwise
 * the floor reads as further ahead than it is, the material shortfall thinks
 * the resin for those pieces is spoken for, and the buyer is short by exactly
 * the quantity nobody re-made.
 *
 * **Condemned output becomes rejected output rather than vanishing.** Dropping
 * it from both columns was the first cut and it is perverse: `reject_pct`
 * improves when a whole lot is condemned, which is the worst quality outcome
 * there is. Nothing was un-moulded, so `qty_ok + qty_reject` is unchanged and
 * only which side of it the pieces sit on moves.
 *
 * Written as a fragment shared by all five roll-ups rather than restated in
 * each — the reason `despatch.ts` owns `SEA_LEG` and `receivables.ts` owns
 * credit. The **sixth** reader, `batchesFor`, deliberately does *not* use it:
 * the lot itself goes on reporting what it made, because "what did we scrap"
 * has to stay answerable. The job stops counting it; the lot remembers it.
 *
 * **A lot that went out is condemned only in what came back** (2026-09-12,
 * found by walking the app: a lot of 4,50,000 shipped 3,00,000, took 20,000
 * back and was then scrapped — and the roll-ups dropped all 4,50,000, so the
 * order read as if nothing had been made for goods the buyer physically
 * holds, the very defect `dispositionError` was written to prevent). Scrap
 * on a lot never dispatched means the lot no longer exists, and this fragment
 * says so. Scrap on a lot named on a trip means the *returned* goods are
 * condemned: the output stands, the shipment stands, and the finished-goods
 * ledger takes the returned pieces back off the shelf (`finishedGoods.ts`).
 * The lot itself still reads *scrapped*, which is what happened to it.
 *
 * `sb` and `sdb` are aliases nothing else here uses, so the fragment can be
 * pasted into a query that already has its own.
 */
const CONDEMNED = (e: string) =>
  `EXISTS (SELECT 1 FROM batches sb WHERE sb.id = ${e}.batch_id AND sb.disposition = 'scrapped'`
  + ` AND NOT EXISTS (SELECT 1 FROM despatch_batches sdb WHERE sdb.batch_id = sb.id))`;

/** Good output that still exists. */
export const LIVE_OK = (e: string) => `CASE WHEN ${CONDEMNED(e)} THEN 0 ELSE ${e}.qty_ok END`;

/** Rejected at the machine, plus everything a later decision condemned. */
export const LIVE_REJECT = (e: string) =>
  `(${e}.qty_reject + CASE WHEN ${CONDEMNED(e)} THEN ${e}.qty_ok ELSE 0 END)`;

/*
 * The date that stands, as SQL — the revised one where it is set, else the
 * original (2026-09-25). The sales order's own `COALESCE(NULLIF(revised_date,
 * ''), promised_date)` rule, one document down, and written once here because
 * every reader of a job's dates has to agree: a plan that was moved must not
 * be read as late on a date nobody is working to, and the material for it is
 * needed on the day the job actually starts.
 *
 * `w` is the query's own alias for `work_orders`.
 */
export const JOB_START = (w: string) => `COALESCE(NULLIF(${w}.revised_start, ''), ${w}.planned_start)`;
export const JOB_END = (w: string) => `COALESCE(NULLIF(${w}.revised_end, ''), ${w}.planned_end)`;

/*
 * When a **sales order** is due, as SQL — and the fallback is the point.
 *
 * `orders.promised_date` and `orders.revised_date` came off the order form on
 * 2026-09-25, when the book's date columns moved onto the jobs: the floor
 * answers *when is this being made* now, and two more boxes asking it on the
 * sales order would be two more places for one fact to disagree with itself.
 * What that left behind was six readers keyed on columns **no screen can
 * fill** — the dashboard's overdue chip and its Deliveries card, the Reports
 * page's two production sheets, the order book's Promised column and the
 * by-product view's *Next due* — so every one of them went quiet on orders
 * raised from that day on. This is the repair that entry named.
 *
 * **A stated date beats a derived one**, which is why this is a fallback and
 * not a replacement: `promised_date` is what was promised to the buyer, where
 * a job date is the plant's own plan, and on the imported backlog the stated
 * column is what 600-odd orders carry. So an order that states a date keeps
 * answering with it — overdue really does mean *past what we promised* — and
 * only an order that states none falls through to the floor.
 *
 * **The latest finish across the order's live jobs**, by `JOB_END`'s own rule,
 * so a plan that was moved is read on the date somebody is working to. Latest
 * rather than earliest because the question is when the order is *done*; a
 * cancelled job answers nothing, and a job stating no finish is skipped rather
 * than read as the start of time — which is also what lets the COALESCE fall
 * through to NULL, since `MAX()` over no rows is NULL where `MAX('')` is `''`.
 *
 * **NULL, not `''`, when nothing anywhere knows**: two callers ask `IS NULL`
 * to count the orders nobody has dated, and silence is not a date. A caller
 * wanting a blank wraps it.
 *
 * `o` is the query's own alias for `orders`.
 */
export const ORDER_JOB_END = (o: string) => `(
  SELECT MAX(${JOB_END('wd')}) FROM work_orders wd
  WHERE wd.order_id = ${o}.id AND wd.status <> 'cancelled' AND ${JOB_END('wd')} <> ''
)`;

/**
 * The latest date any **goods line** of the order was promised for
 * (`order_items.scheduled_date`, the *Promised* column the line editor
 * offers), or NULL where no line states one.
 *
 * **It sits above the jobs and below the order's own two columns**, which is
 * the whole of why it belongs in the chain at all: it is a date somebody gave
 * the buyer, so it outranks the floor's plan and is outranked by a date stated
 * about the order as a whole. **Latest**, by `ORDER_JOB_END`'s own reasoning:
 * the question is when the *order* is done, so the last line to fall due
 * settles it.
 *
 * A charge line is skipped — freight is not goods and has nothing to be
 * promised for — the rule every reader of an item table here follows.
 *
 * This is the third source the 2026-10-09 repair could have taken and did not,
 * on the reasoning that *"no screen fills it either"*. Two things changed that:
 * `services/orderImport.ts` has written it on every imported backlog line from
 * the day the importer was built, and the production planner now reads a
 * customer's date on every row it draws — so a date already on file and
 * reachable by nobody is a worse answer than one more rung on a chain that
 * already has three.
 */
export const ORDER_LINE_DUE = (o: string) => `(
  SELECT MAX(oi.scheduled_date) FROM order_items oi
   WHERE oi.order_id = ${o}.id AND oi.is_charge = 0 AND oi.scheduled_date <> ''
)`;

/**
 * What the plant itself expects to have the order ready by — the later of
 * what it is **making** and what it is **buying**.
 *
 * The buy half landed 2026-12-08: an order of nothing but traded lines had no
 * job to date it and so no date anywhere, which left it off the dashboard's
 * *Deliveries due* card and both Reports sheets however firmly the goods were
 * on order. Later of the two, by `ORDER_JOB_END`'s own reasoning — the
 * question is when the *order* is done, so the last thing to arrive settles
 * it, whether it was moulded here or bought in.
 *
 * `MAX` over two values either of which may be NULL answers NULL in SQLite
 * only when **both** are, which is what is wanted: one source knowing is an
 * answer.
 */
export const ORDER_PLAN_END = (o: string) =>
  `MAX(COALESCE(${ORDER_JOB_END(o)}, ''), COALESCE(${ORDER_BUY_END(o)}, ''))`;

/** The order's own date where it states one, else a line's, else the plant's. */
export const ORDER_DUE = (o: string) =>
  `COALESCE(NULLIF(${o}.revised_date, ''), NULLIF(${o}.promised_date, ''),
            ${ORDER_LINE_DUE(o)}, NULLIF(${ORDER_PLAN_END(o)}, ''))`;

/**
 * Where `ORDER_DUE` found its answer, so a screen can say whether it is
 * reading a promise or the plant's own plan — `order` (either of the order's
 * own columns), `line` (a goods line's promised date), `jobs` (the floor's
 * plan, which is a plan and not a promise), or `none`.
 */
export const ORDER_DUE_SOURCE = (o: string) => `CASE
  WHEN ${o}.revised_date <> '' OR ${o}.promised_date <> '' THEN 'order'
  WHEN ${ORDER_LINE_DUE(o)} IS NOT NULL THEN 'line'
  WHEN ${ORDER_JOB_END(o)} IS NOT NULL THEN 'jobs'
  WHEN ${ORDER_BUY_END(o)} IS NOT NULL THEN 'buy'
  ELSE 'none' END`;

/**
 * Whether `ORDER_DUE` fell through to the **plant's own plan** — what it is
 * making or what it is buying — rather than to a date somebody promised. The
 * name is kept for its callers; since 2026-12-08 "jobs" here means either, a
 * purchase's expected date being exactly as much a plan as a job's.
 */
export const ORDER_DUE_FROM_JOBS = (o: string) =>
  `CASE WHEN ${o}.revised_date = '' AND ${o}.promised_date = ''
             AND ${ORDER_LINE_DUE(o)} IS NULL AND ${ORDER_PLAN_END(o)} <> ''
        THEN 1 ELSE 0 END`;

export interface Progress {
  produced: number;
  rejected: number;
  /** Still to make. Never negative — over-runs are normal and are not a debt. */
  balance: number;
  /** Rejects as a share of everything moulded, or null when nothing has run. */
  reject_pct: number | null;
  entry_count: number;
}

const empty = (planned: number): Progress => ({
  produced: 0, rejected: 0, balance: round2(Math.max(0, planned)), reject_pct: null, entry_count: 0,
});

function build(planned: number, ok: number, reject: number, entries: number): Progress {
  const moulded = ok + reject;
  return {
    produced: round2(ok),
    rejected: round2(reject),
    balance: round2(Math.max(0, planned - ok)),
    reject_pct: moulded > 0 ? round2((reject / moulded) * 100) : null,
    entry_count: entries,
  };
}

/** Progress for one work order. */
export function progressFor(workOrderId: number, qtyPlanned: number): Progress {
  const row = db.prepare(
    `SELECT COALESCE(SUM(${LIVE_OK('e')}), 0) AS ok, COALESCE(SUM(${LIVE_REJECT('e')}), 0) AS rej,
            COUNT(*) AS n
     FROM production_entries e WHERE e.work_order_id = ?`
  ).get(workOrderId) as { ok: number; rej: number; n: number };
  return build(qtyPlanned, row.ok, row.rej, row.n);
}

/** Progress for a list of work orders in one query, so a list page is not N+1. */
export function progressForMany(
  workOrders: { id: number; qty_planned: number }[]
): Map<number, Progress> {
  const out = new Map<number, Progress>();
  if (!workOrders.length) return out;
  const ids = workOrders.map((w) => w.id);
  const rows = db.prepare(
    `SELECT e.work_order_id, COALESCE(SUM(${LIVE_OK('e')}), 0) AS ok,
            COALESCE(SUM(${LIVE_REJECT('e')}), 0) AS rej, COUNT(*) AS n
     FROM production_entries e WHERE e.work_order_id IN (${ids.map(() => '?').join(',')})
     GROUP BY e.work_order_id`
  ).all(...ids) as { work_order_id: number; ok: number; rej: number; n: number }[];
  const byId = new Map(rows.map((r) => [r.work_order_id, r]));
  for (const wo of workOrders) {
    const r = byId.get(wo.id);
    out.set(wo.id, r ? build(wo.qty_planned, r.ok, r.rej, r.n) : empty(wo.qty_planned));
  }
  return out;
}

export interface LineProduction {
  /** Pieces across every work order raised for this line. */
  planned: number;
  produced: number;
  rejected: number;
  balance: number;
  work_orders: number;
}

/**
 * Production against each line of a sales order.
 *
 * Keyed by `order_line`, the position of the line — the index-matching rule the
 * whole chain uses. A line with no work order returns zeros *and* a
 * `work_orders` count of 0, which is what lets the screen say "not started"
 * rather than "nothing made", two different things.
 */
export function productionByOrder(orderId: number): Map<number, LineProduction> {
  const rows = db.prepare(
    `SELECT w.order_line,
            COALESCE(SUM(w.qty_planned), 0) AS planned,
            COUNT(DISTINCT w.id) AS wo_count,
            COALESCE((SELECT SUM(${LIVE_OK('e')}) FROM production_entries e
                      JOIN work_orders w2 ON w2.id = e.work_order_id
                      WHERE w2.order_id = w.order_id AND w2.order_line = w.order_line
                        AND w2.status <> 'cancelled'), 0) AS ok,
            COALESCE((SELECT SUM(${LIVE_REJECT('e')}) FROM production_entries e
                      JOIN work_orders w2 ON w2.id = e.work_order_id
                      WHERE w2.order_id = w.order_id AND w2.order_line = w.order_line
                        AND w2.status <> 'cancelled'), 0) AS rej
     FROM work_orders w
     WHERE w.order_id = ? AND w.status <> 'cancelled'
     GROUP BY w.order_line`
  ).all(orderId) as { order_line: number; planned: number; wo_count: number; ok: number; rej: number }[];

  return new Map(rows.map((r) => [r.order_line, {
    planned: round2(r.planned),
    produced: round2(r.ok),
    rejected: round2(r.rej),
    balance: round2(Math.max(0, r.planned - r.ok)),
    work_orders: r.wo_count,
  }]));
}
