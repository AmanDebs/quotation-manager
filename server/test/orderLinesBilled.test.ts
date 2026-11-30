import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { orderLines } from '../src/services/orderLines.js';
import { makeCustomer, makeInvoice, makeProforma } from './helpers/factory.js';

/**
 * `billed` on an order line is in pieces, like `ordered` and `sent` beside
 * it. An invoice line is billed in its own basis — 3,245 per 1000 — and
 * summing that against a piece count read a fully billed line as 0.1%
 * shipped, *Part shipped* over an order the ladder had already closed
 * (found on the live book, 2026-09-16).
 */
describe('billed on an order line is in pieces', () => {
  const customerId = makeCustomer();
  const orderId = Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
     VALUES ('SO/BILLED-1', '2026-09-01', ?, 1, 'USD', 'none', 'pending') RETURNING id`
  ).get(customerId) as { id: number }).id);
  // Line 0: per 1000 with no packing figures, the live book's shape.
  // Line 1: per 1000 with a stated piece count. Line 2: weight-billed.
  db.prepare(`INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, total_pcs, is_charge, sort_order)
              VALUES (?, 'Two Piece', 3245, 'per 1000', 10, 32450, NULL, 0, 0)`).run(orderId);
  db.prepare(`INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, total_pcs, is_charge, sort_order)
              VALUES (?, 'Cap', 100, 'per 1000', 10, 1000, 100000, 0, 1)`).run(orderId);
  db.prepare(`INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, total_pcs, is_charge, sort_order)
              VALUES (?, 'Regrind', 500, 'kg', 1, 500, NULL, 0, 2)`).run(orderId);
  const inv = makeInvoice({ customerId, currency: 'USD', total: 33950 });
  db.prepare("UPDATE commercial_invoices SET order_id = ? WHERE id = ?").run(orderId, inv);
  db.prepare(`INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, total_pcs, sort_order)
              VALUES (?, 'Two Piece', 3245, 'per 1000', 10, 32450, NULL, 0)`).run(inv);
  db.prepare(`INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, total_pcs, sort_order)
              VALUES (?, 'Cap', 40, 'per 1000', 10, 400, 40000, 1)`).run(inv);
  db.prepare(`INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, total_pcs, sort_order)
              VALUES (?, 'Regrind', 200, 'kg', 1, 200, NULL, 2)`).run(inv);

  const lines = orderLines({}).filter((l) => l.order_id === orderId).sort((a, b) => a.order_line - b.order_line);

  test('a per-1000 line billed in full reads fully billed, not 0.1%', () => {
    assert.equal(lines[0].ordered, 3245000);
    assert.equal(lines[0].billed, 3245000);
  });
  test('a stated piece count on the invoice line is what counts', () => {
    assert.equal(lines[1].ordered, 100000);
    assert.equal(lines[1].billed, 40000);
  });
  test('an invoice alone does not make a line shipped; the dispatch record does', () => {
    assert.equal(lines[0].state, 'not_scheduled');
    assert.equal(lines[1].state, 'not_scheduled');
    const loc = Number((db.prepare("INSERT INTO locations (name) VALUES ('Plant') RETURNING id").get() as { id: number }).id);
    const trip = Number((db.prepare("INSERT INTO despatches (order_id, location_id, date) VALUES (?, ?, '2026-09-10') RETURNING id").get(orderId, loc) as { id: number }).id);
    db.prepare('INSERT INTO despatch_items (despatch_id, order_line, qty) VALUES (?, 0, 3245000), (?, 1, 40000)').run(trip, trip);
    const after = orderLines({}).filter((l) => l.order_id === orderId).sort((a, b) => a.order_line - b.order_line);
    assert.equal(after[0].state, 'fully_dispatched');
    assert.equal(after[1].state, 'partially_dispatched');
  });
  test('a released or dated job makes a line scheduled; a job merely raised does not', () => {
    const wo = (line: number, status: string, start: string) => Number((db.prepare(
      `INSERT INTO work_orders (order_id, order_line, number, status, planned_start, qty_planned) VALUES (?, ?, ?, ?, ?, 1) RETURNING id`
    ).get(orderId, line, `WO-${line}-${status}-${start}`, status, start) as { id: number }).id);
    const state = (line: number) => orderLines({}).filter((l) => l.order_id === orderId).find((l) => l.order_line === line)!.state;
    const cancelled = wo(2, 'released', '');
    db.prepare("UPDATE work_orders SET status = 'cancelled' WHERE id = ?").run(cancelled);
    assert.equal(state(2), 'not_scheduled');
    wo(2, 'planned', '');
    assert.equal(state(2), 'not_scheduled');
    wo(2, 'planned', '2026-09-22');
    assert.equal(state(2), 'scheduled');
  });
  test('a weight-billed line stays in its own unit', () => {
    assert.equal(lines[2].ordered, 500);
    assert.equal(lines[2].billed, 200);
  });
});

/**
 * How `billed` finds its invoice lines.
 *
 * Every case here is one the 2026-11-30 rewrite had to keep answering
 * identically. That figure used to be a correlated subquery that worked out an
 * invoice line's position by **counting its predecessors**, which ran once per
 * order line and so scanned `invoice_items` once per row of the whole book —
 * 36.1s on a book of 1023 order lines and 301 invoices. It is a grouped CTE
 * now (`billed_lines`), at 4.7ms, and these pin the two decisions in it: which
 * invoices reach an order, and how their lines line up with the order's.
 */
describe('billed: which invoices reach an order, and at which position', () => {
  const cust = makeCustomer();
  const order = (n: string) => Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
     VALUES (?, '2026-09-01', ?, 1, 'USD', 'none', 'pending') RETURNING id`
  ).get(n, cust) as { id: number }).id);
  const goods = (orderId: number, pos: number, pcs: number, charge = 0) => db.prepare(
    `INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, total_pcs, is_charge, sort_order)
     VALUES (?, ?, 1, 'unit', 1, 1, ?, ?, ?)`
  ).run(orderId, charge ? 'Freight' : `Line ${pos}`, pcs, charge, pos);
  const invLine = (inv: number, pos: number, pcs: number) => db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, total_pcs, is_charge, sort_order)
     VALUES (?, ?, 1, 'unit', 1, 1, ?, 0, ?)`
  ).run(inv, `Line ${pos}`, pcs, pos);
  const billedOf = (orderId: number) => orderLines({})
    .filter((l) => l.order_id === orderId)
    .sort((a, b) => a.order_line - b.order_line)
    .map((l) => l.billed);

  test('an invoice naming the order bills it, line for line by position', () => {
    const o = order('SO/BILLED-POS');
    goods(o, 0, 1000); goods(o, 1, 2000); goods(o, 2, 3000);
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    invLine(i, 0, 100); invLine(i, 1, 200); invLine(i, 2, 300);
    assert.deepEqual(billedOf(o), [100, 200, 300]);
  });

  test('an invoice reached only through its proforma bills the order too', () => {
    const o = order('SO/BILLED-PI');
    goods(o, 0, 1000);
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    // order_id deliberately null: the back-pointer is the only way in, which
    // is the walk `dispatchProgress()` owns.
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, piId: pi, orderId: null });
    invLine(i, 0, 777);
    assert.deepEqual(billedOf(o), [777]);
  });

  /*
   * The case that decides UNION over COALESCE. The old subquery matched an
   * invoice by `order_id = o.id` **OR** through the proforma, so an invoice
   * whose two links disagree counted for both orders. Preferring one would
   * silently move a billed figure off an order, so both arms are kept.
   */
  test('an invoice whose own link and its proforma disagree counts for both', () => {
    const a = order('SO/BILLED-BOTH-A');
    const b = order('SO/BILLED-BOTH-B');
    goods(a, 0, 1000);
    goods(b, 0, 1000);
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1, orderId: b });
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, piId: pi, orderId: a });
    invLine(i, 0, 55);
    assert.deepEqual(billedOf(a), [55], 'its own order_id');
    assert.deepEqual(billedOf(b), [55], "and its proforma's");
  });

  test('the same order line billed across two invoices is summed, not duplicated', () => {
    const o = order('SO/BILLED-TWO');
    goods(o, 0, 1000);
    for (const pcs of [40, 60]) {
      const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
      invLine(i, 0, pcs);
    }
    assert.deepEqual(billedOf(o), [100]);
  });

  /*
   * An invoice whose own order_id and its proforma's are the *same* order —
   * the ordinary shape once a proforma has been booked. Both arms match, and
   * UNION (not UNION ALL) is what stops the figure being counted twice.
   */
  test('an invoice linked both ways to one order is not counted twice', () => {
    const o = order('SO/BILLED-SAME');
    goods(o, 0, 1000);
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, piId: pi, orderId: o });
    invLine(i, 0, 500);
    assert.deepEqual(billedOf(o), [500]);
  });

  /*
   * Positions count charge lines on the order side — `order_items` keeps its
   * slot and the goods after it still line up, the chain's own index rule —
   * while the order book drops charge lines from the rows it returns. So an
   * order whose second line is freight has its third line at position 2, and
   * that is the invoice line it is billed by.
   */
  test('a charge line keeps its slot, so the goods after it still line up', () => {
    const o = order('SO/BILLED-CHARGE');
    goods(o, 0, 1000); goods(o, 1, 0, 1); goods(o, 2, 3000);
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    invLine(i, 0, 11); invLine(i, 1, 22); invLine(i, 2, 33);
    assert.deepEqual(billedOf(o), [11, 33], 'the freight line is not a row; line 2 still bills at 2');
  });

  test('a line nothing is invoiced against reads 0 and is still listed', () => {
    const o = order('SO/BILLED-NONE');
    goods(o, 0, 1000); goods(o, 1, 2000);
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    invLine(i, 0, 100);
    assert.deepEqual(billedOf(o), [100, 0], 'two rows, the second billed nothing');
  });

  test('an invoice line past the end of the order bills nothing', () => {
    const o = order('SO/BILLED-PAST');
    goods(o, 0, 1000);
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    invLine(i, 0, 100); invLine(i, 1, 200);
    assert.deepEqual(billedOf(o), [100], 'the order has no line 1 to bill');
  });
});
