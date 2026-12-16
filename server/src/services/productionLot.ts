import { db } from '../db/connection.js';
import { round2 } from './totals.js';
import { normaliseShift } from './shifts.js';
import { todayInKolkata } from './despatchLimits.js';
import { LIVE_OK } from './production.js';

/**
 * Daily production: what the line made, and who it is for (2026-12-15, asked
 * for as a *"Daily Production"* module on the Product Planning page).
 *
 * Until this, **all production was booked straight against one job**.
 * `production_entries.work_order_id` is NOT NULL, so the floor had to decide
 * which customer a shift's goods belonged to before it could write the shift
 * down, and the app had no way to say *"we made 5,00,000 preforms today"*
 * without naming a buyer. That is the make-to-stock gap `work_orders.order_id`
 * flags in its own schema comment.
 *
 * **An allocation *is* a `production_entries` row**, and that single decision
 * is what the rest of this file rests on. A lot records the shift; allocating
 * writes the ordinary per-job rows, each carrying `lot_id` back to here. So
 * the **nineteen** services that read the shift book through `work_order_id`
 * — `made` per job, Product Planning's own figures, the order ladder, the job
 * status, batches, the COA gate, the dispatch queue, the output rate —
 * go on reading exactly what they read before, and **not one of them was
 * touched**. Nothing is re-derived, so nothing can come to disagree; the move
 * `syncPackingList` already makes one document over.
 *
 * It is also what makes the brief's *"do not count the same production
 * quantity twice"* true **by construction** rather than by a check: a lot's
 * good quantity is either allocated — and therefore in `production_entries`,
 * once — or it is not, and therefore in `unallocated`, once.
 *
 * **Nothing derivable is stored.** Good is produced less rejected; unallocated
 * is good less what the allocations come to; a job's balance is
 * `progressFor`'s own figure. Three columns the record already implies would
 * be three figures able to contradict it.
 */

export interface Lot {
  id: number;
  date: string;
  shift: string;
  product_id: number;
  product_name: string;
  color: string;
  location_id: number | null;
  location_name: string;
  qty_produced: number;
  qty_rejected: number;
  /** Produced less rejected. Derived, never stored. */
  good: number;
  /** What the allocations come to. */
  allocated: number;
  /** Good less allocated — goods made and not yet committed to a customer. */
  unallocated: number;
  remarks: string;
  created_by_name: string;
  created_at: string;
  allocations?: LotAllocation[];
}

export interface LotAllocation {
  /** The `production_entries` row this allocation is. */
  id: number;
  work_order_id: number;
  work_order_number: string;
  order_id: number;
  order_number: string;
  customer_name: string;
  qty: number;
}

/** A pending job this lot's goods could go to. */
export interface EligibleJob {
  work_order_id: number;
  work_order_number: string;
  order_id: number;
  order_number: string;
  order_date: string;
  customer_name: string;
  /** Pieces the job is an instruction for. */
  ordered: number;
  /** Everything booked against it, this lot's own allocation included. */
  made: number;
  /** What is still to make — `progressFor`'s rule, floored at nothing. */
  remaining: number;
  /** What this lot has already given it, which the boxes open on. */
  allocated: number;
  /**
   * Why this job takes nothing new, as the clause to print — `null` where it
   * is open. Only ever set on a row this lot has already allocated to, since
   * `eligibleJobs` offers no other closed job: the form draws such a row
   * read-only beside a ✕, so the line can be removed and never raised.
   */
  closed: string | null;
}

/* ------------------------------------------------------------ the figures */

export const goodOf = (produced: number, rejected: number) =>
  round2(Math.max(0, (Number(produced) || 0) - (Number(rejected) || 0)));

/** What a lot has handed out, over the entries that name it. */
export function allocatedOf(lotId: number, exceptEntryId?: number): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(qty_ok), 0) AS n FROM production_entries
      WHERE lot_id = ?${exceptEntryId ? ' AND id <> ?' : ''}`
  ).get(...(exceptEntryId ? [lotId, exceptEntryId] : [lotId])) as { n: number };
  return round2(Number(row.n) || 0);
}

/* -------------------------------------------------------------- the guards */

/**
 * Whether a lot may be recorded at all — the fourth guard of this shape in the
 * app (after `lockError`, `qcBlockError` and `despatchLimitError`): a function
 * returning the sentence to refuse with, so the rule is testable without the
 * HTTP harness this codebase does not have and the form can *explain* it
 * rather than keep a copy.
 */
export function lotError(body: {
  date?: unknown; product_id?: unknown; qty_produced?: unknown; qty_rejected?: unknown;
}, today = todayInKolkata()): string | null {
  const date = String(body.date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'A production date is needed.';
  /*
   * **Not in the future**, and read in Kolkata rather than UTC — the one date
   * rule here that is not, for `despatchDateError`'s reason: a shift recorded
   * at two in the morning is today's work, and a UTC day would refuse it.
   * A shift that has not run is a plan, not a record.
   */
  if (date > today) {
    return `Production cannot be recorded for ${date}, which is in the future — a shift that has not run yet is a plan rather than a record.`;
  }

  const productId = Number(body.product_id);
  if (!Number.isInteger(productId) || productId <= 0) return 'Name the product that was made.';
  const product = db.prepare('SELECT name, made_here, active FROM products WHERE id = ?')
    .get(productId) as { name: string; made_here: number; active: number } | undefined;
  if (!product) return 'That product is not on file.';
  // The flag that decides whether this plant makes a thing at all. A bought-in
  // product raises no work order and has no production to record.
  if (!Number(product.made_here)) {
    return `${product.name} is marked bought in, so there is no production of it to record. Change that on the product if this plant does make it.`;
  }

  const produced = Number(body.qty_produced);
  if (!Number.isFinite(produced) || produced <= 0) return 'Produced quantity must be more than zero.';
  const rejected = Number(body.qty_rejected ?? 0);
  if (!Number.isFinite(rejected) || rejected < 0) return 'Rejected quantity cannot be negative.';
  if (rejected > produced) {
    return `Rejected (${rejected}) cannot be more than produced (${produced}).`;
  }
  return null;
}

/**
 * The same shift's output of the same thing, already written down.
 *
 * The brief's *"prevent duplicate entries"*, and it is keyed on all four —
 * **date, shift, product and colour** — because *"allow multiple production
 * entries for the same product, colour and date across different shifts"* is
 * the ordinary case and must never be refused. Refused **by name with its id**,
 * so the answer is to open that lot rather than to wonder what is wrong.
 */
export function duplicateLotError(
  body: { date?: unknown; shift?: unknown; product_id?: unknown; color?: unknown },
  exceptLotId?: number,
): string | null {
  const date = String(body.date ?? '').trim();
  const shift = normaliseShift(body.shift);
  const productId = Number(body.product_id);
  const color = String(body.color ?? '').trim();
  const row = db.prepare(
    `SELECT l.id, p.name FROM production_lots l JOIN products p ON p.id = l.product_id
      WHERE l.date = ? AND l.shift = ? AND l.product_id = ? AND l.color = ?
        AND l.id <> ?`
  ).get(date, shift, productId, color, exceptLotId ?? 0) as { id: number; name: string } | undefined;
  if (!row) return null;
  const which = shift ? `the ${shift.toLowerCase()} shift` : 'that shift';
  return `${row.name}${color ? ` in ${color}` : ''} on ${date} is already recorded for ${which} (entry ${row.id}) — edit that one rather than adding a second.`;
}

/**
 * The colour a job is for, by the chain's own index rule.
 *
 * `work_orders.order_line` is a **position** over all of the order's lines,
 * charges included, so the colour is read with the same `ROW_NUMBER()` walk
 * `LINE_AT_POSITION` uses in `workOrderList.ts` rather than off `sort_order`
 * directly. The catalogue is the fallback where the line states none, which is
 * the rule the Work Orders grid already prints by.
 */
const JOB_SQL = `
  SELECT w.id, w.number, w.product_id, w.status, w.status_before_auto, w.qty_planned, w.order_id,
         o.number AS order_number, o.date AS order_date, c.name AS customer_name,
         COALESCE(NULLIF(oi.color, ''), p.color, '') AS color,
         COALESCE((SELECT SUM(${LIVE_OK('e')}) FROM production_entries e
                    WHERE e.work_order_id = w.id), 0) AS made
    FROM work_orders w
    JOIN orders o ON o.id = w.order_id
    JOIN customers c ON c.id = o.customer_id
    LEFT JOIN products p ON p.id = w.product_id
    LEFT JOIN (
      SELECT order_id, color,
             ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY sort_order, id) - 1 AS pos
        FROM order_items
    ) oi ON oi.order_id = w.order_id AND oi.pos = w.order_line`;

interface JobRow {
  id: number; number: string; product_id: number | null; status: string; status_before_auto: string;
  qty_planned: number; order_id: number; order_number: string; order_date: string;
  customer_name: string; color: string; made: number;
}

const jobById = (id: number) =>
  db.prepare(`${JOB_SQL} WHERE w.id = ?`).get(id) as JobRow | undefined;

/**
 * Whether this lot may give this job that many pieces.
 *
 * **It judges the set, not the row**, which is the one thing here that is easy
 * to get subtly wrong. `POST /:id/allocations` *replaces* a lot's allocations,
 * so what that lot has already handed out is about to be deleted and must
 * count for nothing — against the lot's own capacity, and against the balance
 * of every job it gave to. Counting it would refuse an unchanged re-save,
 * which is the defect the dispatch dialog shipped with, in its set-shaped
 * form. `inSet` is what the earlier lines of the same save have claimed.
 *
 * Six refusals, **most specific first** — the rule every guard in this app
 * follows, the reason worth reading being the one that names what is actually
 * wrong.
 */
export function allocationError(
  lot: { id: number; product_id: number; color: string; qty_produced: number; qty_rejected: number },
  workOrderId: number,
  qty: number,
  opts: { inSet?: number } = {},
): string | null {
  if (!Number.isFinite(qty) || qty <= 0) return 'An allocation must be more than zero.';

  const job = jobById(workOrderId);
  if (!job) return 'That work order is not on file.';

  /*
   * **A closed job takes nothing new, and what it already holds may stand.**
   *
   * Cancelling a job, or marking it complete, is a decision — so no further
   * goods may go to it. But this lot may already have given it some, and
   * those `production_entries` rows exist and count towards that job's made
   * figure; the allocation form seeds from them. Refusing the figure that is
   * already there would make the form refuse what it drew, and dropping the
   * row from the picker instead would delete that allocation on the next
   * ordinary save with nothing to say so — the quiet loss `despatchBatchError`
   * records refusing. So the ceiling for such a job is exactly what this lot
   * has already given it: the line can be read and removed deliberately, and
   * never increased. `eligibleJobs` spares exactly the same jobs, so the
   * picker and this guard cannot disagree.
   */
  const alreadyHere = allocatedToJob(lot.id, workOrderId);
  const closed = closedReason(job);
  if (closed && qty > alreadyHere + 0.001) {
    return alreadyHere > 0
      ? `${job.number} ${closed}, so the ${alreadyHere} already allocated to it can stay but no more can be added.`
      : `${job.number} ${closed}, so nothing can be allocated to it.`;
  }

  /*
   * The goods have to be the goods. A job for another product, or for the
   * right product in another colour, is a different thing on the shelf, and
   * allocating across either would put a figure on a customer's order for
   * something that was never made for it.
   */
  if (Number(job.product_id) !== Number(lot.product_id)) {
    return `${job.number} is for a different product, so this production cannot be allocated to it.`;
  }
  if (String(job.color ?? '').trim() !== String(lot.color ?? '').trim()) {
    const want = String(job.color ?? '').trim() || 'no colour stated';
    const have = String(lot.color ?? '').trim() || 'no colour stated';
    return `${job.number} is for ${want} and this production is ${have}, so it cannot be allocated to it.`;
  }

  // What is left to make — `progressFor`'s own subtraction, with this lot's
  // own contribution added back because it is being replaced. An over-run
  // leaves nothing rather than negative work.
  const madeByOthers = round2(round2(Number(job.made) || 0) - alreadyHere);
  const remaining = round2(Math.max(0, round2(Number(job.qty_planned) || 0) - madeByOthers));
  if (qty > remaining + 0.001) {
    return `${job.number} has ${remaining} left to make, so ${qty} cannot be allocated to it.`;
  }

  const spare = round2(goodOf(lot.qty_produced, lot.qty_rejected) - round2(opts.inSet ?? 0));
  if (qty > spare + 0.001) {
    return `Only ${spare} of this production is unallocated, so ${qty} cannot be given out.`;
  }
  return null;
}

/**
 * Why a job is closed to new allocation, as the clause the refusal reads with
 * — or `null` where it is open.
 *
 * **A job that closed itself is not closed to us**, which is the whole of the
 * distinction: `syncJobStatus` moves a job to *done* the moment everything
 * planned has been made, **including by this lot's own allocation**, so
 * reading `done` alone would refuse an unchanged re-save of the very set that
 * completed it. Found by walking it over HTTP, where the unit tests could not
 * see it — they never run the status sync. `status_before_auto` is exactly
 * what tells the two apart: empty means the status on the row is a person's
 * own. A job the shift book completed is just a job with no balance left, and
 * the balance check already says so.
 *
 * One function because `eligibleJobs` asks the same question in SQL
 * (`JOB_OPEN_SQL`) and the two must never come to disagree about one job.
 */
function closedReason(job: { status: string; status_before_auto?: string | null }): string | null {
  if (job.status === 'cancelled') return 'is cancelled';
  if (job.status === 'done' && !String(job.status_before_auto ?? '').trim()) {
    return 'has been marked completed';
  }
  return null;
}

/** `closedReason` in SQL, for the picker. The two are asserted to agree. */
export const JOB_OPEN_SQL = `
  w.status <> 'cancelled'
    AND NOT (w.status = 'done' AND COALESCE(TRIM(w.status_before_auto), '') = '')`;

/** What one lot has already given one job — the figure being replaced. */
function allocatedToJob(lotId: number, workOrderId: number): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(qty_ok), 0) AS n FROM production_entries
      WHERE lot_id = ? AND work_order_id = ?`
  ).get(lotId, workOrderId) as { n: number };
  return round2(Number(row.n) || 0);
}

/* ------------------------------------------------------------ the pickers */

/**
 * The pending jobs this lot's goods may go to.
 *
 * Narrowed to the lot's **own product and colour**, because `allocationError`
 * refuses anything else — a picker that offered what the save would refuse is
 * the form-offers-what-the-API-refuses trap this codebase records twice.
 *
 * A cancelled or hand-closed job is left out **unless this lot has already
 * given it something** (`JOB_OPEN_SQL`, with the same exception the guard
 * makes): dropping those would delete that allocation on the next ordinary
 * save with nothing on screen to say so, and the row's own ceiling is then
 * what it already holds, so it can be read and removed but never increased.
 *
 * **Oldest sales order first**, which is the order the suggestion fills in and
 * the order somebody reading a queue expects.
 */
export function eligibleJobs(lot: {
  id: number; product_id: number; color: string;
}): EligibleJob[] {
  const rows = db.prepare(
    `${JOB_SQL}
      WHERE (${JOB_OPEN_SQL}
             OR EXISTS (SELECT 1 FROM production_entries e
                         WHERE e.lot_id = ? AND e.work_order_id = w.id))
        AND w.product_id = ?
        AND COALESCE(NULLIF(oi.color, ''), p.color, '') = ?
      ORDER BY o.date, o.id, w.order_line, w.id`
  ).all(lot.id, lot.product_id, lot.color) as unknown as JobRow[];

  const mine = new Map<number, number>();
  for (const r of db.prepare(
    `SELECT work_order_id, COALESCE(SUM(qty_ok), 0) AS n FROM production_entries
      WHERE lot_id = ? GROUP BY work_order_id`
  ).all(lot.id) as { work_order_id: number; n: number }[]) {
    mine.set(Number(r.work_order_id), round2(Number(r.n) || 0));
  }

  return rows
    .map((r) => {
      const ordered = round2(Number(r.qty_planned) || 0);
      const made = round2(Number(r.made) || 0);
      return {
        work_order_id: Number(r.id),
        work_order_number: String(r.number ?? ''),
        order_id: Number(r.order_id),
        order_number: String(r.order_number ?? ''),
        order_date: String(r.order_date ?? ''),
        customer_name: String(r.customer_name ?? ''),
        ordered,
        made,
        remaining: round2(Math.max(0, ordered - made)),
        allocated: mine.get(Number(r.id)) ?? 0,
        closed: closedReason(r),
      };
    })
    /*
     * A job with nothing left is kept **only where this lot is what filled
     * it** — otherwise it is not pending and has no business on the picker,
     * and dropping the ones this lot filled would make an allocation
     * disappear from the form that made it.
     */
    .filter((j) => j.remaining > 0 || j.allocated > 0);
}

/**
 * What to allocate, **oldest pending order first** — the brief's own
 * suggestion, filled greedily to each job's balance until the lot runs out.
 *
 * It **writes nothing**, which is the point: every figure it proposes is
 * typed into a box somebody can change before saving, the shape
 * `POST /work-orders/plan/preview` already has. A suggestion that saved
 * itself would be an automatic allocation, and which customer gets the goods
 * is a decision somebody takes.
 */
export function suggestAllocation(lot: {
  id: number; product_id: number; color: string; qty_produced: number; qty_rejected: number;
}): { work_order_id: number; qty: number }[] {
  let spare = round2(goodOf(lot.qty_produced, lot.qty_rejected));
  const out: { work_order_id: number; qty: number }[] = [];
  for (const job of eligibleJobs(lot)) {
    if (spare <= 0) break;
    /*
     * The job's own balance already counts what this lot gave it, so the room
     * left on it is that balance plus what would be freed by re-proposing —
     * except on a **closed** job, where the ceiling is what it already holds
     * (the guard's own rule) and proposing a penny more would be a suggestion
     * the save refuses.
     */
    const room = job.closed ? job.allocated : round2(job.remaining + job.allocated);
    if (room <= 0) continue;
    const take = round2(Math.min(room, spare));
    if (take <= 0) continue;
    out.push({ work_order_id: job.work_order_id, qty: take });
    spare = round2(spare - take);
  }
  return out;
}

/* ------------------------------------------------------------ reading one */

const LOT_SQL = `
  SELECT l.*, p.name AS product_name,
         COALESCE(loc.name, '') AS location_name,
         COALESCE(u.name, '') AS created_by_name
    FROM production_lots l
    JOIN products p ON p.id = l.product_id
    LEFT JOIN locations loc ON loc.id = l.location_id
    LEFT JOIN users u ON u.id = l.created_by`;

export function decorateLot(r: Record<string, unknown>): Lot {
  const produced = round2(Number(r.qty_produced) || 0);
  const rejected = round2(Number(r.qty_rejected) || 0);
  const good = goodOf(produced, rejected);
  const allocated = allocatedOf(Number(r.id));
  return {
    id: Number(r.id),
    date: String(r.date ?? ''),
    shift: String(r.shift ?? ''),
    product_id: Number(r.product_id),
    product_name: String(r.product_name ?? ''),
    color: String(r.color ?? ''),
    location_id: r.location_id == null ? null : Number(r.location_id),
    location_name: String(r.location_name ?? ''),
    qty_produced: produced,
    qty_rejected: rejected,
    good,
    allocated,
    // Floored: an allocation can never exceed the good quantity, and a
    // negative "unallocated" would be a figure true of nothing.
    unallocated: round2(Math.max(0, good - allocated)),
    remarks: String(r.remarks ?? ''),
    created_by_name: String(r.created_by_name ?? ''),
    created_at: String(r.created_at ?? ''),
  };
}

export function lotById(id: number): Lot | undefined {
  const row = db.prepare(`${LOT_SQL} WHERE l.id = ?`).get(id) as Record<string, unknown> | undefined;
  return row ? decorateLot(row) : undefined;
}

/** The allocations of one lot, read back through the entries that are them. */
export function allocationsOf(lotId: number): LotAllocation[] {
  return (db.prepare(
    `SELECT e.id, e.work_order_id, e.qty_ok, w.number AS work_order_number,
            w.order_id, o.number AS order_number, c.name AS customer_name
       FROM production_entries e
       JOIN work_orders w ON w.id = e.work_order_id
       JOIN orders o ON o.id = w.order_id
       JOIN customers c ON c.id = o.customer_id
      WHERE e.lot_id = ?
      ORDER BY o.date, o.id, w.id`
  ).all(lotId) as Record<string, unknown>[]).map((r) => ({
    id: Number(r.id),
    work_order_id: Number(r.work_order_id),
    work_order_number: String(r.work_order_number ?? ''),
    order_id: Number(r.order_id),
    order_number: String(r.order_number ?? ''),
    customer_name: String(r.customer_name ?? ''),
    qty: round2(Number(r.qty_ok) || 0),
  }));
}

export { LOT_SQL };
