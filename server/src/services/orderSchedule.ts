import { db, transaction } from '../db/connection.js';
import { runStart } from './jobPlan.js';
import { outputRateFor } from './outputRate.js';
import { progressForMany } from './production.js';
import { shutdownDates } from './shifts.js';
import { syncOrderStatus } from './orderStatus.js';

/**
 * Scheduling a whole sales order to one date (2026-12-28, the client:
 * *"Easier way to input schedule date. Let's skip the overall work order
 * update — directly update schedule in SO and WO gets updated."*).
 *
 * Before this there was **no way at all to date a sales order**: the form's
 * two production-date boxes were removed at the client's own word on
 * 2026-09-25 and `PATCH /orders/:id/production-dates` was left with no caller,
 * so the only route to a production date was the Work Orders grid, job by job.
 * That is the *"overall work order update"* this skips.
 *
 * **One date, written through to the jobs — nothing is stored twice.**
 * `PROD_DATE_SQL` already falls through to `ORDER_JOB_END`, so writing the
 * jobs' finish *is* giving the order a production date: the row leaves *Yet to
 * be scheduled* and lands on *Planned for production* under exactly the date
 * typed, and the two sheets stay the exact complements their own test asserts.
 * A copy on `orders.scheduled_date` would be a second answer able to disagree
 * with the floor the moment a job is re-planned, which is what this codebase
 * refuses everywhere else.
 *
 * **Every job is to be finished by that date; each starts as late as its own
 * run allows.** The duration is `jobPlan.ts`'s own rule over the pieces still
 * to make, and the start is that many production days back from the finish —
 * so a five-day job shows a five-day span on the floor's grid and its resin
 * lands on the right days in Raw Material Required, which a one-day span
 * would get wrong both ways.
 */

/** The four date columns, in the order the grid draws them. */
export type JobDateField = 'planned_start' | 'planned_end' | 'revised_start' | 'revised_end';

export interface ScheduleJob {
  id: number;
  number: string;
  product_id: number | null;
  qty_planned: number;
  status: string;
  planned_start: string;
  planned_end: string;
  revised_start: string;
  revised_end: string;
}

export interface SchedulePatch {
  id: number;
  number: string;
  /** Production days this job needs, or 1 where its product has no rate. */
  days: number;
  /** The columns this press writes, already routed to the ones the rule allows. */
  sets: Partial<Record<JobDateField, string>>;
}

/** A job nothing can be planned against: finished, or cancelled. */
const CLOSED_STATUS = new Set(['done', 'cancelled']);
export const plannable = (j: { status: string }) => !CLOSED_STATUS.has(j.status);

/**
 * Which column a date goes to, which is `lib/jobDates.ts`'s `jobDateField`
 * read on the server.
 *
 * `plannedDateError` owns the rule — *the original plan is recorded once and
 * does not change* — and the screen's half of it routes rather than keeping a
 * copy. Here the **server** computes the dates, so the server routes: a column
 * still blank takes the plan, one that holds a date takes the revision. **Per
 * field**, for the reason that guard states: a job given a start and no finish
 * has not recorded its original finish yet. So this press can never produce
 * the refusal, and a second press on the same order writes a revision, which
 * is the honest record of a plan that moved.
 */
const fieldFor = (job: ScheduleJob, end: boolean): JobDateField =>
  `${(end ? job.planned_end : job.planned_start) ? 'revised' : 'planned'}_${end ? 'end' : 'start'}` as JobDateField;

/**
 * The patch per job — **pure**, so the arithmetic is testable without the HTTP
 * harness this codebase does not have, and so the rates, the balances and the
 * shut-downs arrive as arguments the way everything in `jobPlan.ts` does.
 *
 * `rates` is pieces a day per product, `balances` the pieces still to make per
 * job. A product with **no rate gets one day**, never nought and never a
 * guess: `outputRateFor` answers null where neither a measurement nor a typed
 * figure exists, which is most of this catalogue, and a duration of nought
 * would make the start the finish by arithmetic rather than by judgement.
 */
export function scheduleTo(
  jobs: ScheduleJob[],
  finish: string,
  rates: Map<number, number>,
  balances: Map<number, number>,
  closed: Set<string>,
): SchedulePatch[] {
  return jobs.filter(plannable).map((j) => {
    const perDay = j.product_id ? rates.get(j.product_id) ?? 0 : 0;
    const left = balances.get(j.id) ?? 0;
    // Pieces **still to make**, `layOutQueue`'s own rule: a job half made needs
    // half the days, and planning the whole instruction again would back-date
    // its start by days nobody is going to work.
    const days = perDay > 0 && left > 0 ? Math.max(1, Math.ceil(left / perDay)) : 1;
    const start = runStart(finish, days, closed);
    const sets: Partial<Record<JobDateField, string>> = {};
    sets[fieldFor(j, true)] = finish;
    if (start) sets[fieldFor(j, false)] = start;
    return { id: j.id, number: j.number, days, sets };
  });
}

/**
 * The sentence to refuse with, the house guard shape — after `lockError`,
 * `qcBlockError`, `renameError` and `plannedDateError` — so the rule is
 * testable on its own and the screen can explain it rather than keep a copy.
 *
 * **A done or cancelled job is skipped rather than refusing the press**, which
 * is the one departure from `POST /work-orders/plan`: that route refuses a
 * closed job *by name* because somebody ticked it, where here the set is
 * "this order's jobs" and nobody picked it — so an order with one finished
 * line must still be schedulable. Only an order with **nothing** left to plan
 * is refused, and in two different words, because the two causes want
 * different advice.
 */
export function scheduleError(
  order: { number: string; status: string },
  date: string,
  jobs: ScheduleJob[],
): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return 'Name the day this order is to be finished (YYYY-MM-DD).';
  }
  if (order.status === 'cancelled') {
    return `${order.number} is cancelled, so there is nothing left to schedule.`;
  }
  if (order.status === 'completed') {
    return `${order.number} is completed, so there is nothing left to schedule.`;
  }
  if (!jobs.length) {
    return `${order.number} has no work order to date. Its goods lines are bought in rather than made here, so their dates come from the purchase order that buys them.`;
  }
  if (!jobs.some(plannable)) {
    return `Every job on ${order.number} is finished or cancelled, so there is nothing left to schedule.`;
  }
  return null;
}

export interface ScheduleResult {
  order_id: number;
  number: string;
  date: string;
  /** The jobs this press dated, with the span each was given. */
  jobs: SchedulePatch[];
  /** How many of them this press moved to *Scheduled*. */
  released: number;
}

/** Every job of the order, with what the schedule needs to know about it. */
export function scheduleJobs(orderId: number): ScheduleJob[] {
  return db.prepare(
    `SELECT id, number, product_id, qty_planned, status,
            COALESCE(planned_start, '') AS planned_start, COALESCE(planned_end, '') AS planned_end,
            COALESCE(revised_start, '') AS revised_start, COALESCE(revised_end, '') AS revised_end
       FROM work_orders WHERE order_id = ? ORDER BY order_line, id`
  ).all(orderId) as unknown as ScheduleJob[];
}

/**
 * Date every plannable job of the order to `finish`, and release them.
 *
 * One transaction, because scheduling an order is one act: half its jobs dated
 * with nothing to say which half is worse than none. Release is **forward
 * only**, `POST /work-orders/plan`'s own rule — a job already running or
 * paused stays where it is — and `syncOrderStatus` runs **once** for the
 * order rather than once per job.
 */
export function scheduleOrder(
  orderId: number,
  order: { number: string; status: string },
  date: string,
  release: boolean,
): ScheduleResult {
  const jobs = scheduleJobs(orderId);
  const open = jobs.filter(plannable);

  const rates = new Map<number, number>();
  for (const pid of new Set(open.map((j) => j.product_id).filter((p): p is number => !!p))) {
    const rate = outputRateFor(pid);
    if (rate && rate.pcs_per_day > 0) rates.set(pid, rate.pcs_per_day);
  }
  const balances = new Map<number, number>();
  for (const [id, p] of progressForMany(open.map((j) => ({ id: j.id, qty_planned: j.qty_planned })))) {
    balances.set(id, p.balance);
  }

  const patches = scheduleTo(jobs, date, rates, balances, shutdownDates());
  let released = 0;

  transaction(() => {
    for (const p of patches) {
      const cols = Object.keys(p.sets) as JobDateField[];
      if (!cols.length) continue;
      db.prepare(`UPDATE work_orders SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...(cols.map((c) => p.sets[c] ?? '') as never[]), p.id);
    }
    if (release && patches.length) {
      const ids = patches.map((p) => p.id);
      const r = db.prepare(
        `UPDATE work_orders SET status = 'released'
          WHERE id IN (${ids.map(() => '?').join(',')}) AND status = 'planned'`
      ).run(...(ids as never[]));
      released = Number(r.changes ?? 0);
    }
  });

  // A start date or a release is what schedules the order, so this is read
  // after the write and never before it.
  syncOrderStatus(orderId);
  return { order_id: orderId, number: order.number, date, jobs: patches, released };
}
