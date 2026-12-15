import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { normaliseShift, shutdownDates } from '../src/services/shifts.js';
import { layOutQueue, type QueueJob } from '../src/services/jobPlan.js';
import { makeCustomer } from './helpers/factory.js';

/**
 * How a shift is spelled, and the days the plant does not run.
 *
 * What survived the shift planner's removal on 2026-12-15: the lines, the
 * per-shift capacity and the rate measured over one went with it, and these
 * two stayed because the output dialog and the **day** planner read them.
 *
 * Almost every case is about something **not** moving — above all that an
 * empty shut-down list leaves every date the scheduler produces exactly where
 * it was, which is what makes the calendar safe on a live book.
 */

const customerId = makeCustomer();

function makeProduct(name: string, rate: number | null): number {
  return Number((db.prepare(
    `INSERT INTO products (name, unit, pcs_per_day) VALUES (?, 'per 1000', ?) RETURNING id`
  ).get(name, rate) as { id: number }).id);
}

function makeJob(productId: number, number: string): number {
  const orderId = Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
     VALUES (?, '2026-11-01', ?, 1, 'INR', 'igst', 'pending') RETURNING id`
  ).get(`SO/${number}`, customerId) as { id: number }).id);
  return Number((db.prepare(
    `INSERT INTO work_orders (number, order_id, order_line, product_id, qty_planned, status)
     VALUES (?, ?, 0, ?, 100000, 'planned') RETURNING id`
  ).get(number, orderId, productId) as { id: number }).id);
}

const book = (jobId: number, date: string, shift: string, qtyOk: number) =>
  db.prepare(
    `INSERT INTO production_entries (work_order_id, date, shift, qty_ok) VALUES (?, ?, ?, ?)`
  ).run(jobId, date, shift, qtyOk);

const job = (o: Partial<QueueJob> & { id: number; pieces: number }): QueueJob => ({
  number: `WO/${o.id}`, product_id: 1, customer_name: 'C', item: 'I',
  order_id: 1, order_number: 'SO/1', due: null, due_source: 'none',
  current: { planned_start: '', planned_end: '', revised_start: '', revised_end: '' },
  ...o,
});

const RATE = new Map([[1, { product_id: 1, pcs_per_day: 1000, source: 'measured' as const, days: 5, last_run: '2026-11-01' }]]);

describe('how a shift is spelled', () => {
  test('reads a stored value back however it was typed', () => {
    assert.equal(normaliseShift(' a '), 'A');
    assert.equal(normaliseShift('b'), 'B');
    assert.equal(normaliseShift(undefined), '');
  });

  // The `unitOptions` rule: a record is not corrected by a release that stops
  // offering its value. Every entry on file predates the picker.
  test('and keeps one this build does not offer, rather than refusing it', () => {
    assert.equal(normaliseShift('night'), 'NIGHT');
    assert.equal(normaliseShift('C'), 'C');
  });
});

describe('the days the plant does not run', () => {
  test('are empty by default, so nothing the scheduler does moves', () => {
    // The client's answer on 2026-11-16 was seven days. This list is what
    // lets them say otherwise without anything changing until they do.
    assert.equal(shutdownDates().size, 0);
    const plan = layOutQueue([job({ id: 1, pieces: 3000 })], RATE, '2026-11-02');
    assert.equal(plan[0].planned_start, '2026-11-02');
    assert.equal(plan[0].planned_end, '2026-11-04');
  });

  test('a shut-down inside a run pushes its finish out without adding work', () => {
    const closed = new Set(['2026-11-03']);
    const plan = layOutQueue([job({ id: 1, pieces: 3000 })], RATE, '2026-11-02', { shutdowns: closed });
    // Still three production days — the 2nd, the 4th and the 5th.
    assert.equal(plan[0].days, 3);
    assert.equal(plan[0].planned_start, '2026-11-02');
    assert.equal(plan[0].planned_end, '2026-11-05');
  });

  test('a run never starts on a shut day', () => {
    const closed = new Set(['2026-11-02', '2026-11-03']);
    const plan = layOutQueue([job({ id: 1, pieces: 1000 })], RATE, '2026-11-02', { shutdowns: closed });
    assert.equal(plan[0].planned_start, '2026-11-04');
    assert.equal(plan[0].planned_end, '2026-11-04');
  });

  test('and the job behind it in the queue steps over it too', () => {
    const closed = new Set(['2026-11-04']);
    const plan = layOutQueue(
      [job({ id: 1, pieces: 2000 }), job({ id: 2, pieces: 1000 })],
      RATE, '2026-11-02', { shutdowns: closed },
    );
    assert.equal(plan[0].planned_end, '2026-11-03');
    // The line frees on the 4th, which is shut, so the next job takes the 5th.
    assert.equal(plan[1].planned_start, '2026-11-05');
  });

  test('a retired shut-down opens its day again', () => {
    db.prepare(`INSERT INTO plant_shutdowns (date, note, active) VALUES ('2026-12-25', 'Christmas', 1)`).run();
    db.prepare(`INSERT INTO plant_shutdowns (date, note, active) VALUES ('2026-12-26', 'Cancelled', 0)`).run();
    const days = shutdownDates();
    assert.equal(days.has('2026-12-25'), true);
    assert.equal(days.has('2026-12-26'), false);
  });

  test('a calendar with every day shut reports rather than hanging', () => {
    // A mistake somebody can make on one screen. Past a year of steps the day
    // is returned as it stands — visibly wrong, where a spin takes the whole
    // press down with it.
    const closed = new Set<string>();
    for (let i = 0; i < 400; i++) {
      closed.add(new Date(Date.UTC(2026, 10, 2 + i)).toISOString().slice(0, 10));
    }
    const plan = layOutQueue([job({ id: 1, pieces: 1000 })], RATE, '2026-11-02', { shutdowns: closed });
    assert.ok(plan[0].planned_start);
  });
});
