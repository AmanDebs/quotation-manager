import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  scheduleTo, scheduleError, scheduleOrder, scheduleJobs, plannable,
  type ScheduleJob,
} from '../src/services/orderSchedule.js';
import { runStart, runEnd } from '../src/services/jobPlan.js';
import { makeCustomer } from './helpers/factory.js';

/**
 * Scheduling a sales order to one date: every plannable job is to be finished
 * on that day, and each start is worked back from it by that job's own run.
 *
 * Most of these are about what must **not** happen — the press writes to the
 * floor's own date columns, so overwriting a recorded original or dating a
 * finished job is the expensive way to be wrong.
 */

let seq = 0;

const job = (over: Partial<ScheduleJob> = {}): ScheduleJob => ({
  id: 1, number: 'WO/1', product_id: 7, qty_planned: 10_000, status: 'planned',
  planned_start: '', planned_end: '', revised_start: '', revised_end: '', ...over,
});

const OPEN = new Set<string>();

describe('the calendar walked backwards', () => {
  test('a run of N days ends where it was asked to', () => {
    // The mirror property, which is the whole reason `runStart` lives beside
    // `runEnd` rather than being written again here: if the two ever part, a
    // job scheduled to a date would not finish on it.
    for (const days of [1, 2, 5, 31]) {
      const start = runStart('2027-03-15', days, OPEN);
      assert.equal(runEnd(start, days, OPEN), '2027-03-15', `${days} days`);
    }
  });

  test('one day starts on the day it finishes', () => {
    assert.equal(runStart('2027-03-15', 1, OPEN), '2027-03-15');
  });

  test('five days back from the 15th is the 11th', () => {
    assert.equal(runStart('2027-03-15', 5, OPEN), '2027-03-11');
  });

  test('it crosses a month end', () => {
    assert.equal(runStart('2027-03-02', 5, OPEN), '2027-02-26');
  });

  test('a shut-down inside the run pushes the start earlier without adding work', () => {
    // The job still takes the days it takes — the list says which days the
    // plant does not run, not how much work there is.
    const closed = new Set(['2027-03-13', '2027-03-12']);
    assert.equal(runStart('2027-03-15', 3, closed), '2027-03-11');
    assert.equal(runStart('2027-03-15', 3, OPEN), '2027-03-13');
  });

  test('a finish on a shut day is pulled back to an open one', () => {
    assert.equal(runStart('2027-03-15', 1, new Set(['2027-03-15'])), '2027-03-14');
  });

  test('a date nobody can read schedules nothing', () => {
    assert.equal(runStart('not a date', 3, OPEN), '');
  });
});

describe('the dates a press gives each job', () => {
  const rates = new Map([[7, 20_000]]);

  test('the finish is the date asked for and the start is its own run back', () => {
    // 50,000 left at 20,000 a day is three days: 15th, 14th, 13th.
    const [p] = scheduleTo([job()], '2027-03-15', rates, new Map([[1, 50_000]]), OPEN);
    assert.equal(p.days, 3);
    assert.deepEqual(p.sets, { planned_end: '2027-03-15', planned_start: '2027-03-13' });
  });

  test('the balance, not the whole instruction', () => {
    // A job half made needs half the days. Planning `qty_planned` again would
    // back-date the start by days nobody is going to work.
    const whole = scheduleTo([job()], '2027-03-15', rates, new Map([[1, 100_000]]), OPEN)[0];
    const half = scheduleTo([job()], '2027-03-15', rates, new Map([[1, 50_000]]), OPEN)[0];
    assert.equal(whole.days, 5);
    assert.equal(half.days, 3);
    assert.equal(half.sets.planned_start, '2027-03-13');
  });

  test('no output rate is one day, never nought and never a guess', () => {
    const [p] = scheduleTo([job()], '2027-03-15', new Map(), new Map([[1, 50_000]]), OPEN);
    assert.equal(p.days, 1);
    assert.deepEqual(p.sets, { planned_end: '2027-03-15', planned_start: '2027-03-15' });
  });

  test('a job with nothing left to make is one day', () => {
    const [p] = scheduleTo([job()], '2027-03-15', rates, new Map([[1, 0]]), OPEN);
    assert.equal(p.days, 1);
  });

  test('a job naming no product is one day', () => {
    const [p] = scheduleTo([job({ product_id: null })], '2027-03-15', rates, new Map([[1, 50_000]]), OPEN);
    assert.equal(p.days, 1);
  });

  test('every job takes the same finish and its own start', () => {
    const rows = scheduleTo([
      job({ id: 1, number: 'WO/1' }),
      job({ id: 2, number: 'WO/2' }),
    ], '2027-03-15', rates, new Map([[1, 100_000], [2, 20_000]]), OPEN);
    assert.deepEqual(rows.map((r) => r.sets.planned_end), ['2027-03-15', '2027-03-15']);
    assert.deepEqual(rows.map((r) => r.sets.planned_start), ['2027-03-11', '2027-03-15']);
  });

  test('a second press writes the revision and leaves the original alone', () => {
    const [p] = scheduleTo(
      [job({ planned_start: '2027-02-01', planned_end: '2027-02-05' })],
      '2027-03-15', rates, new Map([[1, 50_000]]), OPEN,
    );
    assert.deepEqual(p.sets, { revised_end: '2027-03-15', revised_start: '2027-03-13' });
    assert.equal('planned_end' in p.sets, false);
    assert.equal('planned_start' in p.sets, false);
  });

  test('the routing is per field, not per job', () => {
    // A job given a start and no finish has not recorded its original finish
    // yet, so that column still takes the plan while the start takes a
    // revision — `plannedDateError`'s own rule.
    const [p] = scheduleTo(
      [job({ planned_start: '2027-02-01' })],
      '2027-03-15', rates, new Map([[1, 50_000]]), OPEN,
    );
    assert.deepEqual(p.sets, { planned_end: '2027-03-15', revised_start: '2027-03-13' });
  });

  test('a done or cancelled job takes no date at all', () => {
    const rows = scheduleTo([
      job({ id: 1, status: 'done' }),
      job({ id: 2, status: 'cancelled' }),
      job({ id: 3, status: 'running' }),
    ], '2027-03-15', rates, new Map(), OPEN);
    assert.deepEqual(rows.map((r) => r.id), [3]);
  });

  test('plannable is every status but done and cancelled', () => {
    const got = ['planned', 'released', 'running', 'paused', 'done', 'cancelled']
      .filter((status) => plannable({ status }));
    assert.deepEqual(got, ['planned', 'released', 'running', 'paused']);
  });
});

describe('what it refuses', () => {
  const order = { number: 'SO/26-27/001', status: 'pending' };

  test('a date it cannot read', () => {
    for (const d of ['', 'soon', '15-03-2027', '2027-3-15']) {
      assert.match(String(scheduleError(order, d, [job()])), /YYYY-MM-DD/, d || '(blank)');
    }
  });

  test('a cancelled or completed order, by name', () => {
    assert.match(
      String(scheduleError({ ...order, status: 'cancelled' }, '2027-03-15', [job()])),
      /SO\/26-27\/001 is cancelled/,
    );
    assert.match(
      String(scheduleError({ ...order, status: 'completed' }, '2027-03-15', [job()])),
      /SO\/26-27\/001 is completed/,
    );
  });

  test('an order with no job at all says where its dates come from', () => {
    // A bought-in line raises no work order by design, so there is nothing
    // here to date and the refusal points at the purchase order instead.
    assert.match(
      String(scheduleError(order, '2027-03-15', [])),
      /has no work order to date.*bought in.*purchase order/s,
    );
  });

  test('an order whose every job is closed says so differently', () => {
    const closed = [job({ id: 1, status: 'done' }), job({ id: 2, status: 'cancelled' })];
    assert.match(
      String(scheduleError(order, '2027-03-15', closed)),
      /Every job on SO\/26-27\/001 is finished or cancelled/,
    );
  });

  test('an order with one closed job and one open is not refused', () => {
    assert.equal(
      scheduleError(order, '2027-03-15', [job({ id: 1, status: 'done' }), job({ id: 2 })]),
      null,
    );
  });

  test('an ordinary open order is not refused', () => {
    for (const status of ['pending', 'confirmed', 'scheduled', 'in_production', 'ready', 'partially_dispatched']) {
      assert.equal(scheduleError({ ...order, status }, '2027-03-15', [job()]), null, status);
    }
  });
});

describe('the press, end to end', () => {
  function book(opts: { pcs?: number; rate?: number | null; jobs?: number } = {}): { id: number; number: string } {
    const n = ++seq;
    const product = Number((db.prepare(
      `INSERT INTO products (name, color, unit, pcs_per_pack, pcs_per_day)
       VALUES (?, 'Natural', 'per 1000', 1000, ?) RETURNING id`
    ).get(`Sched ${n}`, opts.rate ?? null) as { id: number }).id);
    const number = `SO/SCH-${n}`;
    const id = Number((db.prepare(
      `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status, grand_total)
       VALUES (?, '2027-01-01', ?, 1, 'INR', 'igst', 'pending', 1000) RETURNING id`
    ).get(number, makeCustomer()) as { id: number }).id);
    for (let i = 0; i < (opts.jobs ?? 1); i++) {
      db.prepare(
        `INSERT INTO work_orders (number, order_id, order_line, product_id, description, qty_planned, status, company_id)
         VALUES (?, ?, ?, ?, 'Preform', ?, 'planned', 1)`
      ).run(`WO/SCH-${n}-${i}`, id, i, product, opts.pcs ?? 100_000);
    }
    return { id, number };
  }

  const rows = (orderId: number) => db.prepare(
    `SELECT number, status, planned_start, planned_end, revised_start, revised_end
       FROM work_orders WHERE order_id = ? ORDER BY order_line`
  ).all(orderId) as Record<string, string>[];

  test('it dates every job and releases them', () => {
    const o = book({ pcs: 100_000, rate: 20_000, jobs: 2 });
    const out = scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);

    assert.equal(out.jobs.length, 2);
    assert.equal(out.released, 2);
    for (const r of rows(o.id)) {
      assert.equal(r.planned_end, '2027-03-15');
      assert.equal(r.planned_start, '2027-03-11');   // 100,000 at 20,000/day = 5 days
      assert.equal(r.status, 'released');
    }
  });

  test('the order reads Scheduled afterwards', () => {
    const o = book({ rate: 20_000 });
    scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);
    const row = db.prepare('SELECT status FROM orders WHERE id = ?').get(o.id) as { status: string };
    assert.equal(row.status, 'scheduled');
  });

  test('a product with no rate falls to a one-day span', () => {
    const o = book({ pcs: 500_000, rate: null });
    scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);
    const [r] = rows(o.id);
    assert.equal(r.planned_start, '2027-03-15');
    assert.equal(r.planned_end, '2027-03-15');
  });

  test('output already booked shortens the run', () => {
    const o = book({ pcs: 100_000, rate: 20_000 });
    const [j] = scheduleJobs(o.id);
    db.prepare(
      `INSERT INTO production_entries (work_order_id, date, shift, qty_ok, qty_reject)
       VALUES (?, '2027-01-10', 'A', 60000, 0)`
    ).run(j.id);
    scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);
    // 40,000 left at 20,000/day is two days, not five.
    assert.equal(rows(o.id)[0].planned_start, '2027-03-14');
  });

  test('a second press revises and the original stands', () => {
    const o = book({ pcs: 100_000, rate: 20_000 });
    scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);
    scheduleOrder(o.id, { number: o.number, status: 'scheduled' }, '2027-04-20', true);
    const [r] = rows(o.id);
    assert.equal(r.planned_end, '2027-03-15', 'the original finish is the record');
    assert.equal(r.planned_start, '2027-03-11', 'and so is the original start');
    assert.equal(r.revised_end, '2027-04-20');
    assert.equal(r.revised_start, '2027-04-16');
  });

  test('release is forward only', () => {
    const o = book({ rate: 20_000, jobs: 2 });
    const ids = scheduleJobs(o.id).map((j) => j.id);
    db.prepare(`UPDATE work_orders SET status = 'running' WHERE id = ?`).run(ids[0]);
    const out = scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);
    assert.equal(out.released, 1, 'only the one still at planned');
    assert.deepEqual(rows(o.id).map((r) => r.status), ['running', 'released']);
  });

  test('release: false dates the jobs and leaves them unplanned', () => {
    const o = book({ rate: 20_000 });
    const out = scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', false);
    assert.equal(out.released, 0);
    assert.equal(rows(o.id)[0].status, 'planned');
    assert.equal(rows(o.id)[0].planned_end, '2027-03-15');
  });

  test('a closed job keeps its own dates through a press', () => {
    const o = book({ rate: 20_000, jobs: 2 });
    const ids = scheduleJobs(o.id).map((j) => j.id);
    db.prepare(
      `UPDATE work_orders SET status = 'done', planned_start = '2027-01-02', planned_end = '2027-01-03'
        WHERE id = ?`
    ).run(ids[0]);
    scheduleOrder(o.id, { number: o.number, status: 'pending' }, '2027-03-15', true);
    const [closed, open] = rows(o.id);
    assert.equal(closed.planned_end, '2027-01-03', 'untouched');
    assert.equal(closed.revised_end, '');
    assert.equal(closed.status, 'done');
    assert.equal(open.planned_end, '2027-03-15');
  });
});
