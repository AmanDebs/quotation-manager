import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  goodOf, allocatedOf, lotError, duplicateLotError, allocationError,
  eligibleJobs, suggestAllocation, lotById,
} from '../src/services/productionLot.js';
import { finishedGoods } from '../src/services/finishedGoods.js';
import { makeCustomer, makeOrder } from './helpers/factory.js';

/**
 * Daily production: the lot, and who its goods are for.
 *
 * Almost every case here is about something that must **not** happen, because
 * every way this can be wrong is a quantity that reads perfectly plausibly:
 * goods allocated to a customer who was never making them, a job credited with
 * more than it ordered, a lot handing out more than the line made, or — the
 * expensive one — the same pieces counted twice because an allocation is both
 * an entry and a lot.
 *
 * The invariant the whole design rests on is at the bottom: for every lot,
 * **good = allocated + unallocated**, and what a job was allocated is exactly
 * the `production_entries` it owns from that lot. If the two halves are ever
 * written independently, that case is what says so.
 */

let seq = 0;
const next = () => ++seq;

function makeProduct(name = `Product ${next()}`, color = 'Natural'): number {
  return Number((db.prepare(
    `INSERT INTO products (name, unit, color, made_here) VALUES (?, 'per 1000', ?, 1) RETURNING id`
  ).get(name, color) as { id: number }).id);
}

/** A sales order line and the job the order raises for it. */
function makeJob(o: {
  productId: number; color: string; qty: number; date?: string; customerId?: number;
}): { id: number; number: string; orderId: number } {
  const customerId = o.customerId ?? makeCustomer();
  const orderId = makeOrder({ customerId, currency: 'INR', date: o.date ?? '2026-12-01' });
  db.prepare(
    `INSERT INTO order_items (order_id, product_id, description, color, sort_order)
     VALUES (?, ?, 'Line', ?, 0)`
  ).run(orderId, o.productId, o.color);
  const number = `WO/${next()}`;
  const id = Number((db.prepare(
    `INSERT INTO work_orders (number, order_id, order_line, product_id, qty_planned, status)
     VALUES (?, ?, 0, ?, ?, 'released') RETURNING id`
  ).get(number, orderId, o.productId, o.qty) as { id: number }).id);
  return { id, number, orderId };
}

function makeLot(o: {
  productId: number; color: string; produced: number; rejected?: number;
  date?: string; shift?: string; locationId?: number | null;
}): number {
  return Number((db.prepare(
    `INSERT INTO production_lots (date, shift, product_id, color, location_id, qty_produced, qty_rejected)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).get(
    o.date ?? '2026-12-10', o.shift ?? 'MORNING', o.productId, o.color,
    o.locationId ?? null, o.produced, o.rejected ?? 0,
  ) as { id: number }).id);
}

/** Allocate, the way the route does: an ordinary per-job entry naming the lot. */
function allocate(lotId: number, workOrderId: number, qty: number, date = '2026-12-10') {
  db.prepare(
    `INSERT INTO production_entries (work_order_id, lot_id, date, shift, qty_ok, qty_reject)
     VALUES (?, ?, ?, 'MORNING', ?, 0)`
  ).run(workOrderId, lotId, date, qty);
}

describe('what a lot comes to', () => {
  test('good is produced less rejected, and is never stored', () => {
    assert.equal(goodOf(100000, 2500), 97500);
    // Floored: a rejected figure above produced is refused by `lotError`, and
    // a negative good quantity would be a figure true of nothing.
    assert.equal(goodOf(100, 150), 0);
  });

  test('a lot nobody has allocated from has handed out nothing', () => {
    const p = makeProduct();
    const lot = makeLot({ productId: p, color: 'Natural', produced: 50000 });
    assert.equal(allocatedOf(lot), 0);
    assert.equal(lotById(lot)!.unallocated, 50000);
  });
});

describe('recording a shift', () => {
  test('needs a date, and one that is not in the future', () => {
    const p = makeProduct();
    const body = { date: '2026-12-10', product_id: p, qty_produced: 100, qty_rejected: 0 };
    assert.equal(lotError(body, '2026-12-15'), null);
    assert.match(String(lotError({ ...body, date: '' }, '2026-12-15')), /production date/i);
    // A shift that has not run is a plan rather than a record.
    assert.match(String(lotError({ ...body, date: '2026-12-16' }, '2026-12-15')), /in the future/);
    // Today's own shift is recordable, which is the ordinary case.
    assert.equal(lotError({ ...body, date: '2026-12-15' }, '2026-12-15'), null);
  });

  test('refuses a product this plant does not make', () => {
    const bought = Number((db.prepare(
      `INSERT INTO products (name, unit, made_here) VALUES ('Bought cap', 'per 1000', 0) RETURNING id`
    ).get() as { id: number }).id);
    const msg = String(lotError(
      { date: '2026-12-10', product_id: bought, qty_produced: 10, qty_rejected: 0 }, '2026-12-15',
    ));
    assert.match(msg, /bought in/);
  });

  test('refuses nothing produced, a negative reject and more rejected than made', () => {
    const p = makeProduct();
    const base = { date: '2026-12-10', product_id: p };
    assert.match(String(lotError({ ...base, qty_produced: 0, qty_rejected: 0 }, '2026-12-15')), /more than zero/);
    assert.match(String(lotError({ ...base, qty_produced: 100, qty_rejected: -1 }, '2026-12-15')), /negative/);
    assert.match(String(lotError({ ...base, qty_produced: 100, qty_rejected: 101 }, '2026-12-15')), /cannot be more than produced/);
    // All of it rejected is a bad shift, not a bad entry.
    assert.equal(lotError({ ...base, qty_produced: 100, qty_rejected: 100 }, '2026-12-15'), null);
  });
});

describe('the same shift written down twice', () => {
  test('is refused by name, and names the entry to open instead', () => {
    const p = makeProduct('28mm PCO');
    makeLot({ productId: p, color: 'Natural', produced: 1000, date: '2026-12-10', shift: 'MORNING' });
    const again = { date: '2026-12-10', shift: 'MORNING', product_id: p, color: 'Natural' };
    const msg = String(duplicateLotError(again));
    assert.match(msg, /already recorded/);
    assert.match(msg, /28mm PCO/);
  });

  /*
   * The brief's own words: *"allow multiple production entries for the same
   * product, colour and date across different shifts"*. Keyed on all four, so
   * only a true repeat is refused.
   */
  test('but another shift, colour or day is the ordinary case and is never refused', () => {
    const p = makeProduct();
    makeLot({ productId: p, color: 'Natural', produced: 1000, date: '2026-12-10', shift: 'MORNING' });
    const base = { date: '2026-12-10', shift: 'MORNING', product_id: p, color: 'Natural' };
    assert.equal(duplicateLotError({ ...base, shift: 'EVENING' }), null);
    assert.equal(duplicateLotError({ ...base, color: 'Black' }), null);
    assert.equal(duplicateLotError({ ...base, date: '2026-12-11' }), null);
    assert.equal(duplicateLotError({ ...base, product_id: makeProduct() }), null);
  });

  test('and a lot is never a duplicate of itself, so an edit is not refused', () => {
    const p = makeProduct();
    const id = makeLot({ productId: p, color: 'Natural', produced: 1000 });
    assert.equal(duplicateLotError(
      { date: '2026-12-10', shift: 'MORNING', product_id: p, color: 'Natural' }, id,
    ), null);
  });
});

describe('allocating to a customer order', () => {
  test('never beyond what the lot has left', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 500000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100000, rejected: 2500 });
    const l = lotById(lot)!;
    assert.equal(allocationError(l, job.id, 97500), null);
    assert.match(String(allocationError(l, job.id, 97501)), /Only 97500 of this production is unallocated/);
    // Judged as a set: what earlier lines of the same save claimed counts.
    assert.equal(allocationError(l, job.id, 7500, { inSet: 90000 }), null);
    assert.match(String(allocationError(l, job.id, 7501, { inSet: 90000 })), /Only 7500/);
  });

  test('never beyond what the job still has to make', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 40000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100000 });
    const l = lotById(lot)!;
    assert.equal(allocationError(l, job.id, 40000), null);
    assert.match(String(allocationError(l, job.id, 40001)), /has 40000 left to make/);
  });

  /*
   * The case the whole set-not-row rule exists for. A save *replaces* a lot's
   * allocations, so what it has already given out must count for nothing —
   * against the lot's capacity and against the job's balance alike. Counting
   * it would refuse an unchanged re-save, which is the defect the dispatch
   * dialog shipped with, in its set-shaped form.
   */
  test('and re-saving an unchanged allocation is not refused by itself', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 40000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 40000 });
    allocate(lot, job.id, 40000);
    // The job now reads 40,000 made and the lot reads nothing spare — and the
    // same figure must still be allowed, because it is what is being replaced.
    assert.equal(lotById(lot)!.unallocated, 0);
    assert.equal(allocationError(lotById(lot)!, job.id, 40000), null);
  });

  test('refuses another product, and the right product in another colour', () => {
    const p = makeProduct();
    const other = makeProduct();
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100000 });
    const l = lotById(lot)!;
    const wrongProduct = makeJob({ productId: other, color: 'Natural', qty: 50000 });
    const wrongColour = makeJob({ productId: p, color: 'Black', qty: 50000 });
    assert.match(String(allocationError(l, wrongProduct.id, 100)), /different product/);
    assert.match(String(allocationError(l, wrongColour.id, 100)), /is for Black and this production is Natural/);
  });

  test('refuses a cancelled job, and one somebody marked completed', () => {
    const p = makeProduct();
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100000 });
    const dead = makeJob({ productId: p, color: 'Natural', qty: 50000 });
    db.prepare("UPDATE work_orders SET status = 'cancelled' WHERE id = ?").run(dead.id);
    assert.match(String(allocationError(lotById(lot)!, dead.id, 100)), /cancelled/);
    // A person's own status: `status_before_auto` empty is what says so.
    db.prepare("UPDATE work_orders SET status = 'done', status_before_auto = '' WHERE id = ?").run(dead.id);
    assert.match(String(allocationError(lotById(lot)!, dead.id, 100)), /marked completed/);
  });

  /*
   * The defect the HTTP walk found and these cases could not, because they do
   * not run the status sync: allocating **completes the job**, and refusing
   * every `done` job then refuses an unchanged re-save of the very set that
   * completed it. `syncJobStatus` leaves `status_before_auto` holding what the
   * job was on before, which is what tells its own doing from a person's.
   */
  test('and not one its own allocation completed, or a re-save would refuse itself', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 40000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 40000 });
    allocate(lot, job.id, 40000);
    // What `syncJobStatus` does once everything planned has been made.
    db.prepare("UPDATE work_orders SET status = 'done', status_before_auto = 'released' WHERE id = ?")
      .run(job.id);
    assert.equal(allocationError(lotById(lot)!, job.id, 40000), null);
    // And it is still on the picker, or the allocation would vanish from the
    // form that made it.
    assert.deepEqual(eligibleJobs(lotById(lot)!).map((j) => j.work_order_id), [job.id]);
  });

  /*
   * The other half, found by the same walk one step on: somebody **closes a
   * job this lot has already given to**. Refusing the figure that is already
   * there would make the form refuse what it drew; dropping the row from the
   * picker instead would delete that allocation on the next ordinary save
   * with nothing to say so. So the ceiling for such a job is exactly what it
   * already holds — readable, removable, never raised.
   */
  test('a closed job keeps what this lot gave it and takes nothing more', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 50000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 50000 });
    allocate(lot, job.id, 20000);
    db.prepare("UPDATE work_orders SET status = 'cancelled' WHERE id = ?").run(job.id);
    const l = lotById(lot)!;

    assert.equal(allocationError(l, job.id, 20000), null, 'the figure already there stands');
    assert.match(
      String(allocationError(l, job.id, 20001)),
      /is cancelled, so the 20000 already allocated to it can stay but no more/,
    );
  });

  test('and stays on the picker, saying why, so the line can be taken off', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 50000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 50000 });
    allocate(lot, job.id, 20000);
    db.prepare("UPDATE work_orders SET status = 'done', status_before_auto = '' WHERE id = ?")
      .run(job.id);

    const [row] = eligibleJobs(lotById(lot)!);
    assert.equal(row.work_order_id, job.id);
    assert.equal(row.allocated, 20000);
    assert.equal(row.closed, 'has been marked completed');
  });

  test('but a closed job this lot never gave to is off the picker and refused', () => {
    const p = makeProduct();
    const open = makeJob({ productId: p, color: 'Natural', qty: 50000 });
    const dead = makeJob({ productId: p, color: 'Natural', qty: 50000 });
    db.prepare("UPDATE work_orders SET status = 'cancelled' WHERE id = ?").run(dead.id);
    const l = lotById(makeLot({ productId: p, color: 'Natural', produced: 50000 }))!;

    assert.deepEqual(eligibleJobs(l).map((j) => j.work_order_id), [open.id]);
    assert.match(String(allocationError(l, dead.id, 100)), /is cancelled, so nothing can be allocated/);
  });

  test('and the suggestion never proposes a penny more than a closed job holds', () => {
    const p = makeProduct();
    // Cancelled with 10,000 of its 50,000 made, so its *balance* is wide open:
    // a suggestion reading the balance would propose 40,000 the save refuses.
    const job = makeJob({ productId: p, color: 'Natural', qty: 50000, date: '2026-11-01' });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 50000 });
    allocate(lot, job.id, 10000);
    db.prepare("UPDATE work_orders SET status = 'cancelled' WHERE id = ?").run(job.id);
    const l = lotById(lot)!;

    const proposed = suggestAllocation(l).find((s) => s.work_order_id === job.id);
    assert.equal(proposed?.qty, 10000);
    assert.equal(allocationError(l, job.id, proposed!.qty), null, 'what it proposes, it may save');
  });

  test('refuses nothing, and a job that is not on file', () => {
    const p = makeProduct();
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100 });
    assert.match(String(allocationError(lotById(lot)!, 1, 0)), /more than zero/);
    assert.match(String(allocationError(lotById(lot)!, 999999, 10)), /not on file/);
  });
});

describe('what the picker offers', () => {
  test('this product in this colour, oldest order first, and nothing else', () => {
    const p = makeProduct();
    const other = makeProduct();
    const newer = makeJob({ productId: p, color: 'Natural', qty: 10000, date: '2026-12-05' });
    const older = makeJob({ productId: p, color: 'Natural', qty: 10000, date: '2026-11-01' });
    makeJob({ productId: p, color: 'Black', qty: 10000, date: '2026-10-01' });
    makeJob({ productId: other, color: 'Natural', qty: 10000, date: '2026-10-01' });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 5000 });
    const jobs = eligibleJobs(lotById(lot)!);
    assert.deepEqual(jobs.map((j) => j.work_order_id), [older.id, newer.id]);
  });

  test('leaves out a job with nothing left — unless this lot is what filled it', () => {
    const p = makeProduct();
    const full = makeJob({ productId: p, color: 'Natural', qty: 10000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 20000 });
    // Filled by somebody else's booking: not pending, so not on the picker.
    db.prepare(
      `INSERT INTO production_entries (work_order_id, date, shift, qty_ok) VALUES (?, '2026-12-01', '', 10000)`
    ).run(full.id);
    assert.equal(eligibleJobs(lotById(lot)!).length, 0);
    // Filled by this lot: kept, or the allocation would vanish from the form
    // that made it.
    const mine = makeJob({ productId: p, color: 'Natural', qty: 10000 });
    allocate(lot, mine.id, 10000);
    const jobs = eligibleJobs(lotById(lot)!);
    assert.deepEqual(jobs.map((j) => j.work_order_id), [mine.id]);
    assert.equal(jobs[0].allocated, 10000);
    assert.equal(jobs[0].remaining, 0);
  });
});

describe('the suggestion', () => {
  test('fills the oldest pending orders first and stops at the lot', () => {
    const p = makeProduct();
    const a = makeJob({ productId: p, color: 'Natural', qty: 30000, date: '2026-10-01' });
    const b = makeJob({ productId: p, color: 'Natural', qty: 30000, date: '2026-11-01' });
    const c = makeJob({ productId: p, color: 'Natural', qty: 30000, date: '2026-12-01' });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 50000 });
    assert.deepEqual(suggestAllocation(lotById(lot)!), [
      { work_order_id: a.id, qty: 30000 },
      { work_order_id: b.id, qty: 20000 },
    ]);
    assert.ok(c);
  });

  test('writes nothing — every figure it proposes is still somebody\'s to change', () => {
    const p = makeProduct();
    makeJob({ productId: p, color: 'Natural', qty: 30000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 10000 });
    suggestAllocation(lotById(lot)!);
    assert.equal(allocatedOf(lot), 0);
    assert.equal(lotById(lot)!.unallocated, 10000);
  });

  test('proposes nothing where no pending job matches', () => {
    const p = makeProduct();
    const lot = makeLot({ productId: p, color: 'Natural', produced: 10000 });
    assert.deepEqual(suggestAllocation(lotById(lot)!), []);
  });
});

describe('the figures reconcile', () => {
  /*
   * The invariant the whole design rests on, and the one case that would catch
   * the lot and its allocations being written independently of each other.
   */
  test('good = allocated + unallocated, and allocated is exactly the entries', () => {
    const p = makeProduct();
    const a = makeJob({ productId: p, color: 'Natural', qty: 40000 });
    const b = makeJob({ productId: p, color: 'Natural', qty: 40000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100000, rejected: 2500 });
    allocate(lot, a.id, 40000);
    allocate(lot, b.id, 30000);

    const l = lotById(lot)!;
    assert.equal(l.good, 97500);
    assert.equal(l.allocated, 70000);
    assert.equal(l.unallocated, 27500);
    assert.equal(l.good, l.allocated + l.unallocated);

    // And what each job was allocated is the entries it owns from this lot —
    // the same rows, not a second record of them.
    const perJob = db.prepare(
      `SELECT work_order_id, SUM(qty_ok) AS n FROM production_entries
        WHERE lot_id = ? GROUP BY work_order_id ORDER BY work_order_id`
    ).all(lot) as { work_order_id: number; n: number }[];
    assert.deepEqual(perJob.map((r) => Number(r.n)).sort((x, y) => x - y), [30000, 40000]);
  });

  /*
   * The brief's *"do not count the same production quantity twice"*, asked of
   * the stock page. An allocation is already in `made` through its entry, so
   * only what is left may be added — a lot allocated in full must add nothing
   * at all.
   */
  test('the shelf counts a lot once: allocated through its entries, the rest as unallocated', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 40000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 100000, rejected: 0 });

    const before = finishedGoods({ productId: p }).rows.reduce((n, r) => n + r.on_hand, 0);
    assert.equal(before, 100000, 'nothing allocated: the whole lot is on the shelf');

    allocate(lot, job.id, 40000);
    const after = finishedGoods({ productId: p });
    const onHand = after.rows.reduce((n, r) => n + r.on_hand, 0);
    assert.equal(onHand, 100000, 'allocating moves pieces between the two terms, it does not add any');
    assert.equal(after.rows.reduce((n, r) => n + r.made, 0), 40000);
    assert.equal(after.rows.reduce((n, r) => n + r.unallocated, 0), 60000);
  });

  test('a lot allocated in full adds nothing of its own to the shelf', () => {
    const p = makeProduct();
    const job = makeJob({ productId: p, color: 'Natural', qty: 50000 });
    const lot = makeLot({ productId: p, color: 'Natural', produced: 50000 });
    allocate(lot, job.id, 50000);
    const rows = finishedGoods({ productId: p }).rows;
    assert.equal(rows.reduce((n, r) => n + r.unallocated, 0), 0);
    assert.equal(rows.reduce((n, r) => n + r.on_hand, 0), 50000);
  });

  /*
   * The rejected pieces never existed as good goods, so they are on no shelf
   * and in nobody's order — they are a fact about the shift and nothing else.
   */
  test('rejects are on no shelf and in no allocation', () => {
    const p = makeProduct();
    const lot = makeLot({ productId: p, color: 'Natural', produced: 10000, rejected: 500 });
    assert.equal(lotById(lot)!.good, 9500);
    assert.equal(finishedGoods({ productId: p }).rows.reduce((n, r) => n + r.on_hand, 0), 9500);
  });
});
