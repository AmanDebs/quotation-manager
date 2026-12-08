import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { readyLines, qcQueue } from '../src/services/dispatchReady.js';
import { qcBlockError } from '../src/services/qc.js';
import { advanceBlockError } from '../src/services/despatchLimits.js';
import { setApproval, deskApprovalError, releasedLines } from '../src/services/dispatchApproval.js';
import type { AuthedRequest } from '../src/middleware/auth.js';
import { makeCustomer } from './helpers/factory.js';

/**
 * "What can be loaded onto a lorry now."
 *
 * Most of what is worth pinning here is what must **not** appear: a queue that
 * names goods which cannot actually go is worse than no queue, because the
 * save then refuses what the badge promised.
 */

const req = { user: { id: 1, team_role: 'super_admin' } } as unknown as AuthedRequest;

let seq = 0;

/** A real row, since `dispatch_approvals.approved_by` is a foreign key. */
const APPROVER = Number(db.prepare(
  "INSERT INTO users (name, email, password_hash, role, team_role) VALUES ('Desk', 'desk@test', 'x', 'employee', 'sales')"
).run().lastInsertRowid);

function makeProduct(opts: { spec?: boolean; madeHere?: boolean } = {}): number {
  const id = Number(db.prepare(
    "INSERT INTO products (name, unit, made_here) VALUES (?, 'per 1000', ?)"
  ).run(`Product ${++seq}`, opts.madeHere === false ? 0 : 1).lastInsertRowid);
  if (opts.spec) {
    db.prepare(
      `INSERT INTO product_qc_params (product_id, name, kind, unit, min_value, max_value, sort_order)
       VALUES (?, 'Wall thickness', 'numeric', 'mm', 0.3, 0.5, 0)`
    ).run(id);
  }
  return id;
}

/** `null` is a charge line. `total_pcs` is the ordered figure in pieces. */
function makeOrder(lines: ({ productId: number | null; pcs?: number } | null)[]): number {
  const orderId = Number(db.prepare(
    "INSERT INTO orders (number, date, customer_id, currency, status) VALUES (?, '2026-10-01', ?, 'INR', 'scheduled')"
  ).run(`SO/T/${++seq}`, makeCustomer()).lastInsertRowid);
  lines.forEach((l, i) => {
    const charge = l === null;
    db.prepare(
      `INSERT INTO order_items (order_id, product_id, description, qty, unit, total_pcs, is_charge, sort_order)
       VALUES (?, ?, ?, ?, 'per 1000', ?, ?, ?)`
    ).run(
      orderId, charge ? null : l!.productId, charge ? 'Freight' : `Line ${i}`,
      charge ? 1 : (l!.pcs ?? 10000) / 1000, charge ? null : (l!.pcs ?? 10000),
      charge ? 1 : 0, i,
    );
  });
  return orderId;
}

function makeJob(orderId: number, line: number, productId: number | null, planned = 10000): number {
  return Number(db.prepare(
    `INSERT INTO work_orders (number, order_id, order_line, product_id, qty_planned, status)
     VALUES (?, ?, ?, ?, ?, 'released')`
  ).run(`WO/T/${++seq}`, orderId, line, productId, planned).lastInsertRowid);
}

function book(jobId: number, ok: number, batchId: number | null = null): void {
  db.prepare(
    `INSERT INTO production_entries (work_order_id, date, shift, qty_ok, qty_reject, batch_id)
     VALUES (?, '2026-10-02', 'A', ?, 0, ?)`
  ).run(jobId, ok, batchId);
}

function ship(orderId: number, line: number, qty: number): void {
  const id = Number(db.prepare(
    "INSERT INTO despatches (order_id, date) VALUES (?, '2026-10-03')"
  ).run(orderId).lastInsertRowid);
  db.prepare(
    'INSERT INTO despatch_items (despatch_id, order_line, qty, sort_order) VALUES (?, ?, ?, 0)'
  ).run(id, line, qty);
}

/** A real row, since `purchase_orders.supplier_id` is a foreign key. */
const SUPPLIER = Number(db.prepare(
  "INSERT INTO suppliers (name) VALUES ('Trade Supplier')"
).run().lastInsertRowid);

/**
 * A purchase raised **for** a sales order line — the back-to-back buying a
 * traded item is (2026-12-08).
 *
 * `got` is what has arrived, in the purchase line's own **billing unit**,
 * which is the unit the Receive dialog counts in and the one
 * `boughtForLines` has to convert.
 */
function buy(
  orderId: number, line: number, productId: number | null,
  opts: { pcs?: number; got?: number; expected?: string; placed?: string; arrived?: string; status?: string } = {},
): number {
  const pcs = opts.pcs ?? 20000;
  const poId = Number(db.prepare(
    `INSERT INTO purchase_orders (number, supplier_id, date, expected_date, status)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    `PO/T/${++seq}`, SUPPLIER, opts.placed ?? '2026-10-05',
    opts.expected ?? '2026-10-20', opts.status ?? 'sent',
  ).lastInsertRowid);
  db.prepare(
    `INSERT INTO po_items (po_id, product_id, order_id, order_line, description, qty, unit, total_pcs, sort_order)
     VALUES (?, ?, ?, ?, 'Bought in', ?, 'per 1000', ?, 0)`
  ).run(poId, productId, orderId, line, pcs / 1000, pcs);
  if (opts.got != null) {
    db.prepare('INSERT INTO po_receipts (po_id, po_line, date, qty) VALUES (?, 0, ?, ?)')
      .run(poId, opts.arrived ?? '2026-10-18', opts.got);
  }
  return poId;
}

/** A check whose single reading is in tolerance or out of it. */
function pass(jobId: number, value = 0.4): void {
  const checkId = Number(db.prepare(
    "INSERT INTO qc_checks (work_order_id, date, inspector) VALUES (?, '2026-10-02', 'QC')"
  ).run(jobId).lastInsertRowid);
  db.prepare(
    `INSERT INTO qc_results (check_id, name, kind, unit, value, min_value, max_value, sort_order)
     VALUES (?, 'Wall thickness', 'numeric', 'mm', ?, 0.3, 0.5, 0)`
  ).run(checkId, value);
}

/**
 * The sales desk releasing a line, the way the button does: everything the
 * floor has made and not yet sent, unless a figure is named.
 *
 * Nothing reaches *Ready to dispatch* without this since 2026-10-08, so most
 * of the cases below call it — which is the gate being visible rather than a
 * nuisance.
 */
function release(orderId: number, line: number, qty?: number): void {
  const row = readyLines(req).rows.find((r) => r.order_id === orderId && r.order_line === line);
  const supply = row ? Math.min(row.made, row.ordered) : 0;
  setApproval(orderId, line, qty ?? supply, APPROVER);
}

const forOrder = (orderId: number) => readyLines(req).rows.filter((r) => r.order_id === orderId);

describe('what is ready to dispatch', () => {
  test('a line that has been made and not sent is ready, in pieces', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    const rows = forOrder(o);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ordered, 20000);
    assert.equal(rows[0].made, 12000);
    assert.equal(rows[0].sent, 0);
    assert.equal(rows[0].ready, 12000);
    assert.equal(rows[0].held, null);
  });

  test('part of it shipped leaves the rest ready', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    ship(o, 0, 5000);
    assert.equal(forOrder(o)[0].ready, 7000);
  });

  test('a line with nothing made is not in the queue at all', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    makeJob(o, 0, p, 20000);
    assert.deepEqual(forOrder(o), []);
  });

  test('a line already fully sent leaves the queue', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 20000);
    ship(o, 0, 20000);
    assert.deepEqual(forOrder(o), []);
  });

  test('an over-run is capped at what was ordered — it is not an instruction to ship more', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 26000);
    release(o, 0);
    const row = forOrder(o)[0];
    assert.equal(row.made, 26000);
    assert.equal(row.ready, 20000);
  });

  test('a charge line never appears, however the order is numbered', () => {
    const p = makeProduct();
    // Freight at position 1, so the goods line after it sits at position 2.
    const o = makeOrder([{ productId: p, pcs: 10000 }, null, { productId: p, pcs: 10000 }]);
    book(makeJob(o, 0, p), 10000);
    book(makeJob(o, 2, p), 10000);
    const rows = forOrder(o);
    assert.deepEqual(rows.map((r) => r.order_line), [0, 2]);
  });

  test('a scrapped lot is not ready to ship', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    const batch = Number(db.prepare(
      "INSERT INTO batches (number, work_order_id, date) VALUES (?, ?, '2026-10-02')"
    ).run(`B/T/${++seq}`, job).lastInsertRowid);
    book(job, 12000, batch);
    release(o, 0);
    assert.equal(forOrder(o)[0].ready, 12000);
    db.prepare("UPDATE batches SET disposition = 'scrapped' WHERE id = ?").run(batch);
    assert.deepEqual(forOrder(o), []);
  });

  test('a cancelled job does not count as having made anything', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    book(job, 12000);
    db.prepare("UPDATE work_orders SET status = 'cancelled' WHERE id = ?").run(job);
    assert.deepEqual(forOrder(o), []);
  });

  test('a split run names both of its jobs', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 10000), 6000);
    book(makeJob(o, 0, p, 10000), 4000);
    const row = forOrder(o)[0];
    assert.equal(row.made, 10000);
    assert.equal(row.jobs.length, 2);
  });

  test('a cancelled or completed order is not offered', () => {
    const p = makeProduct();
    for (const status of ['cancelled', 'completed']) {
      const o = makeOrder([{ productId: p, pcs: 20000 }]);
      book(makeJob(o, 0, p, 20000), 20000);
      db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, o);
      assert.deepEqual(forOrder(o), [], status);
    }
  });

  /*
   * **A bought-in line, which raises no job** (2026-12-08). It was excluded
   * outright on 2026-10-08 at the client's word — *"leave them out"* — on the
   * reasoning that it is shippable from the day the order is booked and so
   * never *becomes* ready. The release, which shipped hours later the same
   * day, is the event it was missing; and the exclusion had meanwhile grown a
   * trap, since `advanceBlockError` is waived only by a release and the desk
   * can only release what this function lists.
   *
   * The supply of a traded line is therefore procurement's, not the floor's:
   * what **arrived**, or what was **ordered** where nothing is on order.
   */
  test('a bought-in line waiting on a purchase is in neither queue', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000 });                 // placed, nothing arrived
    assert.deepEqual(forOrder(o), []);
  });

  test('and is ready for the desk once that purchase arrives', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000, got: 12 });        // 12 per 1000 = 12,000 pieces
    const [row] = forOrder(o);
    assert.equal(row.supply_source, 'received');
    assert.equal(row.made, 12000);
    assert.equal(row.awaiting, 12000);
    assert.equal(row.ready, 0, 'not loadable until the desk releases it');
    release(o, 0);
    assert.equal(forOrder(o)[0].ready, 12000);
  });

  /*
   * The trap-closing fallback, and the one judgement in this change. With no
   * purchase naming the line there is nothing on order and nothing being
   * made, so there is nothing to wait for — and reading that silence as *not
   * ready* is what made such a line unreleasable and therefore undispatchable.
   */
  test('a bought-in line with no purchase at all is ready as ordered', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const [row] = forOrder(o);
    assert.equal(row.supply_source, 'ordered');
    assert.equal(row.made, 20000);
    assert.equal(row.bought_in, true);
    assert.equal(row.buy, null);
  });

  /* A traded line's supply is procurement's whatever else is on file: output
     booked against something this plant does not make is anomalous, and must
     not be what decides the figure. */
  test('output booked against a bought-in line does not decide its supply', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000, got: 5 });
    book(makeJob(o, 0, p, 20000), 18000);
    const [row] = forOrder(o);
    assert.equal(row.supply_source, 'received');
    assert.equal(row.made, 5000, 'what arrived, not what some job claims');
  });

  /* Capped at what was ordered, like a made line's over-run. */
  test('a purchase delivering more than was sold is capped at the order', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 30000, got: 30 });
    release(o, 0);
    assert.equal(forOrder(o)[0].ready, 20000);
  });

  /* A cancelled purchase is a purchase that is not happening, so it neither
     supplies the line nor keeps it out of the queue on its own account. */
  test('a cancelled purchase does not supply the line', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000, got: 20, status: 'cancelled' });
    const [row] = forOrder(o);
    assert.equal(row.supply_source, 'ordered', 'reads as having nothing on order');
    assert.equal(row.made, 20000);
  });

  /* A weight-billed purchase states no piece count, so it dates the line (see
     procurement.test.ts) and supplies no pieces — a guess here would put a
     figure into the queue that nothing on file supports. */
  test('a purchase on a weight basis supplies no pieces', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const po = buy(o, 0, p, { pcs: 20000, got: 500 });
    db.prepare("UPDATE po_items SET unit = 'kg', total_pcs = NULL WHERE po_id = ?").run(po);
    assert.deepEqual(forOrder(o), [], 'nothing it can honestly say has arrived');
  });

  /* A custom line names no product, so there is nothing to call bought in —
     `COALESCE(p.made_here, 1)` reads it as made here, and it keeps its job. */
  test('a custom line naming no product is not mistaken for a bought-in one', () => {
    const o = makeOrder([{ productId: null, pcs: 20000 }]);
    book(makeJob(o, 0, null, 20000), 12000);
    release(o, 0);
    const rows = forOrder(o);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ready, 12000);
  });

  test('every row names at least one job — output implies a live job', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    assert.ok(forOrder(o).every((r) => r.jobs.length > 0));
  });
});

describe('what is holding a line back', () => {
  /*
   * **QC warns and does not hold** (2026-11-03, the client: *"Allow dispatch
   * without COA"*), which is the advance's own move of 2026-10-17 read for
   * the other gate: `POST /despatches` no longer refuses it, and a line
   * sitting under *Held* would be a block in the one screen Logistics uses
   * over a save that would succeed.
   *
   * So the sentence rides `qc_hold` and the line is on the ready list — and
   * it is still the gate's **own** sentence rather than a copy, which is what
   * keeps the queue and the Quality page from drifting from the rule.
   */
  test('a spec\'d line with no passing check warns, in the gate\'s own words, and does not hold', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    const row = forOrder(o)[0];
    assert.equal(row.qc_hold, qcBlockError(o, [{ order_line: 0 }]));
    assert.match(row.qc_hold!, /has not passed QC yet/);
    assert.equal(row.held, null, 'QC is holding a line the save would now take');
    assert.equal(row.ready, 12000, 'the goods are loadable, and are counted as such');
  });

  /*
   * The half worth asserting rather than assuming, since it is the whole
   * point: the gate no longer refuses. `qcBlockError` is still what the
   * warning says, so this reads it directly -- the route simply stopped
   * turning it into a 409.
   */
  test('and the gate itself still answers, so nothing lost the sentence', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    assert.match(String(qcBlockError(o, [{ order_line: 0 }])), /has not passed QC yet/);
  });

  test('recording the pass clears the warning', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    book(job, 12000);
    release(o, 0);
    assert.notEqual(forOrder(o)[0].qc_hold, null);
    pass(job);
    assert.equal(forOrder(o)[0].qc_hold, null);
  });

  test('a failed check does not clear it — a failure is not a pass', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    book(job, 12000);
    release(o, 0);
    pass(job, 0.9);
    assert.notEqual(forOrder(o)[0].qc_hold, null);
  });

  /*
   * The advance is the sales desk's question and the desk answers it by
   * releasing (2026-10-17). It warns here; it does not hold.
   */
  test('an unpaid advance warns, in the money gate\'s own words, and does not hold', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = ?, grand_total = 50000 WHERE id = ?")
      .run('30% Advance and Balance before Dispatch', o);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    const row = forOrder(o)[0];
    // Not a copy of the sentence: the warning must say what the gate says.
    assert.equal(row.advance_due, advanceBlockError(o));
    // These terms settle the balance before dispatch, so the figure is the
    // whole order value rather than the 30% — its `full` basis, not `advance`.
    assert.match(row.advance_due!, /has not been paid for/);
    assert.equal(row.held, null, 'released, so it is on the ready list');
    assert.equal(row.ready, 12000);
  });

  test('an export order on the same split warns about the advance alone', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = ?, grand_total = 50000 WHERE id = ?")
      .run('30% Advance and Balance against shipping documents', o);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    assert.match(forOrder(o)[0].advance_due!, /up front/);
  });

  /* The desk has to see the money before it decides, so the warning rides a
     line that is still waiting on it. */
  test('an unreleased line carries the warning beside the release it is waiting for', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = ?, grand_total = 50000, spoc = 'Meisha' WHERE id = ?")
      .run('30% Advance and Balance before Dispatch', o);
    book(makeJob(o, 0, p, 20000), 12000);
    const row = forOrder(o)[0];
    assert.match(row.held!, /not yet released for dispatch by Meisha/);
    assert.match(row.advance_due!, /has not been paid for/);
  });

  /* Both gates warn now, and a released line carries both marks without
     either one holding it. */
  test('a released line carries the QC warning beside the money one', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = ?, grand_total = 50000 WHERE id = ?")
      .run('30% Advance and Balance before Dispatch', o);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    const row = forOrder(o)[0];
    assert.match(row.qc_hold!, /has not passed QC yet/);
    assert.match(row.advance_due!, /has not been paid for/);
    assert.equal(row.held, null);
  });

  test('terms naming no money warn about nothing', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = '30 Days Credit', grand_total = 50000 WHERE id = ?").run(o);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    assert.equal(forOrder(o)[0].held, null);
    assert.equal(forOrder(o)[0].advance_due, null);
  });


  test('held lines are counted apart from ready ones, so the badge promises only what can go', () => {
    const plain = makeProduct();
    const specd = makeProduct({ spec: true });
    const a = makeOrder([{ productId: plain, pcs: 10000 }]);
    const b = makeOrder([{ productId: specd, pcs: 10000 }]);   // warns, loadable
    const c = makeOrder([{ productId: plain, pcs: 10000 }]);   // nobody released it
    book(makeJob(a, 0, plain), 10000);
    book(makeJob(b, 0, specd), 10000);
    book(makeJob(c, 0, plain), 10000);
    release(a, 0);
    release(b, 0);
    const all = readyLines(req);
    const ours = all.rows.filter((r) => [a, b, c].includes(r.order_id));
    // *Held* means *cannot be loaded*, which since 2026-11-03 is the desk's
    // release alone — a QC warning is counted as ready, because it is.
    assert.equal(ours.filter((r) => !r.held).length, 2, 'a QC warning was counted as a hold');
    assert.equal(ours.filter((r) => r.held).length, 1);
    assert.equal(all.ready, all.rows.filter((r) => r.ready > 0 && !r.held).length);
    assert.equal(all.held, all.rows.filter((r) => r.held).length);
  });
});

/**
 * The sales desk's release (2026-10-08, the client: *"When a product is ready,
 * it should be first be approved by the SPOC of that order, if he approves
 * then it should go to ready to dispatch tab so that logistic person can
 * record dispatch"*).
 *
 * The one stored fact in this queue, so most of what is worth pinning is the
 * arithmetic that keeps the two audiences' lists adding up rather than
 * overlapping — and that nothing reaches Logistics before somebody signs it.
 */
describe('the sales desk releasing goods for dispatch', () => {
  test('made and unreleased is awaiting the desk, and ready to nobody', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    const row = forOrder(o)[0];
    assert.equal(row.made, 12000);
    assert.equal(row.awaiting, 12000);
    assert.equal(row.ready, 0, 'Logistics cannot load it until the desk releases it');
    assert.match(row.held!, /not yet released for dispatch/);
  });

  test('releasing it moves the whole figure across', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    const row = forOrder(o)[0];
    assert.equal(row.ready, 12000);
    assert.equal(row.awaiting, 0);
    assert.equal(row.held, null);
    assert.equal(row.approved, 12000);
  });

  /* The whole reason it is a quantity rather than a flag: a flag would release
     next week's production on last week's signature. */
  test('making more after a release leaves the excess awaiting the desk again', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    book(job, 12000);
    release(o, 0);
    book(job, 5000);
    const row = forOrder(o)[0];
    assert.equal(row.made, 17000);
    assert.equal(row.ready, 12000, 'what was signed off stays signed off');
    assert.equal(row.awaiting, 5000);
    assert.equal(row.held, null, 'it is on the ready list, so it is not held');
  });

  test('releasing again clears the remainder', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    book(job, 12000);
    release(o, 0);
    book(job, 5000);
    release(o, 0);
    const row = forOrder(o)[0];
    assert.equal(row.ready, 17000);
    assert.equal(row.awaiting, 0);
  });

  test('a partial release splits the line between the two queues', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0, 5000);
    const row = forOrder(o)[0];
    assert.equal(row.ready, 5000);
    assert.equal(row.awaiting, 7000);
  });

  test('shipping what was released leaves nothing ready and nothing awaiting', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    ship(o, 0, 12000);
    assert.deepEqual(forOrder(o), []);
  });

  /* Withdrawing has to stay possible — an approval has no artefact out in the
     world, and one that could not be taken back would be a trap. */
  test('withdrawing a release puts the line back on the desk', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    assert.equal(forOrder(o)[0].ready, 12000);
    setApproval(o, 0, 0, APPROVER);
    const row = forOrder(o)[0];
    assert.equal(row.ready, 0);
    assert.equal(row.awaiting, 12000);
    assert.equal(row.approved, 0);
  });

  /* Goods that have gone are gone: withdrawing cannot un-ship them, so they
     must not reappear as something for the desk to sign off. */
  test('withdrawing after a lorry has left does not put shipped goods back in a queue', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    const job = makeJob(o, 0, p, 20000);
    book(job, 17000);
    release(o, 0);
    ship(o, 0, 12000);
    setApproval(o, 0, 0, APPROVER);
    const row = forOrder(o)[0];
    assert.equal(row.sent, 12000);
    assert.equal(row.ready, 0);
    assert.equal(row.awaiting, 5000, 'only the part still here is awaiting anybody');
  });

  test('releasing more than was made releases only what was made', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    setApproval(o, 0, 20000, APPROVER);
    assert.equal(forOrder(o)[0].ready, 12000);
  });

  test('the counts answer three separate questions', () => {
    const p = makeProduct();
    const a = makeOrder([{ productId: p, pcs: 10000 }]);
    const b = makeOrder([{ productId: p, pcs: 10000 }]);
    book(makeJob(a, 0, p), 10000);
    book(makeJob(b, 0, p), 10000);
    release(a, 0);
    const all = readyLines(req);
    assert.equal(all.ready, all.rows.filter((r) => r.ready > 0 && !r.held).length);
    assert.equal(all.awaiting, all.rows.filter((r) => r.awaiting > 0).length);
    const ours = all.rows.filter((r) => r.order_id === a || r.order_id === b);
    assert.equal(ours.filter((r) => r.ready > 0 && !r.held).length, 1);
    assert.equal(ours.filter((r) => r.awaiting > 0).length, 1);
  });

  /* QC and the advance are the save's own guards and their sentence is the one
     the save would give; saying "awaiting Meisha" over a failed check would
     send somebody to chase the wrong person. */
  test('an unreleased line held by the desk still carries its QC warning', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    const row = forOrder(o)[0];
    // Neither gate holds anything now, so the one thing left in `held` is the
    // release -- and the QC sentence rides beside it rather than in front.
    assert.match(row.held!, /not yet released for dispatch/);
    assert.match(row.qc_hold!, /has not passed QC yet/);
  });

  test('the hold names the SPOC where the order has one', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET spoc = 'Meisha' WHERE id = ?").run(o);
    book(makeJob(o, 0, p, 20000), 12000);
    const row = forOrder(o)[0];
    assert.equal(row.spoc, 'Meisha');
    assert.match(row.held!, /not yet released for dispatch by Meisha/);
  });

  test('and says so plainly where it has none', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    assert.equal(forOrder(o)[0].held, 'Made, but not yet released for dispatch.');
  });

  test('a release records who gave it', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    release(o, 0);
    const row = db.prepare('SELECT * FROM dispatch_approvals WHERE order_id = ? AND order_line = ?')
      .get(o, 0) as { approved_by: number; approved_qty: number } | undefined;
    assert.equal(row?.approved_by, APPROVER);
    assert.equal(row?.approved_qty, 12000);
  });

  /*
   * **The trap this change exists to close** (2026-12-08). A traded line was
   * in neither queue, so the desk could not release it; `advanceBlockError`
   * is waived only by a release; so a traded line on an order asking for an
   * advance could not be dispatched by any route. Measured over HTTP before
   * the fix at 409, with no way out but recording the payment.
   *
   * Asserted end to end rather than on the queue alone, because the queue
   * being right is not the point — the lorry being able to leave is.
   */
  test('a bought-in line can be released, which waives the advance gate', () => {
    const p = makeProduct({ madeHere: false });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = '30% Advance and Balance before Dispatch', grand_total = 50000 WHERE id = ?")
      .run(o);
    const trip = [{ order_line: 0, qty: 20000 }];
    assert.ok(advanceBlockError(o, trip), 'refused while nobody has released it');
    release(o, 0);
    assert.equal(advanceBlockError(o, trip), null, 'the desk answered the money question');
    assert.deepEqual([...releasedLines(o)], [0]);
  });
});

/**
 * Whose order it is.
 *
 * `orders.spoc` is one of six free-text desk names and a login is an account,
 * so `users.desk_name` is the link — and the rule over it has to let today's
 * book carry on working, every row of which has that field blank.
 */
describe('who may release an order', () => {
  const as = (team: string, desk = '') =>
    ({ user: { id: 2, team_role: team, desk_name: desk } } as unknown as AuthedRequest);

  test('a super admin may release any order, whoever handles it', () => {
    assert.equal(deskApprovalError(as('super_admin'), 'Meisha'), null);
    assert.equal(deskApprovalError(as('super_admin', 'Sanjib'), 'Meisha'), null);
  });

  test('an account with no desk name may release any order it can see', () => {
    assert.equal(deskApprovalError(as('sales'), 'Meisha'), null);
  });

  test('an account with a desk name may release its own', () => {
    assert.equal(deskApprovalError(as('sales', 'Meisha'), 'Meisha'), null);
  });

  test('and may not release another desk, naming who does', () => {
    const err = deskApprovalError(as('sales', 'Sanjib'), 'Meisha');
    assert.match(err!, /handled by Meisha, so Meisha releases it/);
  });

  /* Spelling, not identity: the picker offers six names and the match must not
     turn on a stray capital or a trailing space. */
  test('the match ignores case and surrounding space', () => {
    assert.equal(deskApprovalError(as('sales', ' meisha '), 'Meisha'), null);
  });

  /* An order naming nobody is nobody's in particular. Refusing it would strand
     every order imported from the backlog, where the field is often blank. */
  test('an order naming no SPOC is left to the function gate', () => {
    assert.equal(deskApprovalError(as('sales', 'Meisha'), ''), null);
  });

  test('nobody signed in may release anything', () => {
    assert.notEqual(deskApprovalError({} as AuthedRequest, 'Meisha'), null);
  });
});

/**
 * The release waives the money gate on the save (2026-10-17, the client: *"The
 * dispatch should not be held once it is released from awaiting approval"*).
 *
 * This is the half that keeps the queue honest: the moment an outstanding
 * advance stopped holding a released line, `POST /despatches` had to stop
 * refusing one, or the badge would promise what the save denies.
 */
describe('a release answers the advance gate', () => {
  /** An order on terms that ask for money up front, with nothing banked. */
  function unpaidOrder(): { order: number; product: number } {
    const product = makeProduct();
    const order = makeOrder([{ productId: product, pcs: 20000 }, null]);
    db.prepare("UPDATE orders SET payment_terms = ?, grand_total = 50000 WHERE id = ?")
      .run('30% Advance and Balance before Dispatch', order);
    book(makeJob(order, 0, product, 20000), 12000);
    return { order, product };
  }

  const trip = [{ order_line: 0, qty: 5000 }];

  test('without a release the gate is exactly what it was', () => {
    const { order } = unpaidOrder();
    assert.match(advanceBlockError(order)!, /has not been paid for/);
    assert.match(advanceBlockError(order, trip)!, /has not been paid for/);
  });

  test('a released line is not asked again', () => {
    const { order } = unpaidOrder();
    release(order, 0);
    assert.equal(advanceBlockError(order, trip), null);
    // Asked without lines it still reports the shortfall — that is the
    // warning the desk reads before deciding, not a gate on a trip.
    assert.match(advanceBlockError(order)!, /has not been paid for/);
  });

  test('a trip carrying a line nobody released is still refused', () => {
    const product = makeProduct();
    const order = makeOrder([{ productId: product, pcs: 20000 }, { productId: product, pcs: 20000 }]);
    db.prepare("UPDATE orders SET payment_terms = ?, grand_total = 50000 WHERE id = ?")
      .run('30% Advance and Balance before Dispatch', order);
    book(makeJob(order, 0, product, 20000), 12000);
    book(makeJob(order, 1, product, 20000), 12000);
    release(order, 0);
    assert.equal(advanceBlockError(order, [{ order_line: 0, qty: 1000 }]), null);
    assert.match(
      advanceBlockError(order, [{ order_line: 0, qty: 1000 }, { order_line: 1, qty: 1000 }])!,
      /has not been paid for/,
    );
  });

  /* The quantity on a release says how much Logistics may load, not how much
     money was waived — see `releasedLines`. */
  test('the waiver does not turn into a second quantity ceiling', () => {
    const { order } = unpaidOrder();
    release(order, 0, 1000);
    assert.equal(advanceBlockError(order, [{ order_line: 0, qty: 9000 }]), null);
  });

  test('withdrawing the release brings the gate back', () => {
    const { order } = unpaidOrder();
    release(order, 0);
    assert.equal(advanceBlockError(order, trip), null);
    setApproval(order, 0, 0, APPROVER);
    assert.equal(releasedLines(order).size, 0);
    assert.match(advanceBlockError(order, trip)!, /has not been paid for/);
  });

  /* A charge line is nothing the desk can release, so a figure against one
     neither clears the gate nor breaks a trip that is otherwise cleared. */
  test('a charge line is not something to release', () => {
    const { order } = unpaidOrder();
    release(order, 0);
    assert.equal(advanceBlockError(order, [{ order_line: 0, qty: 5000 }, { order_line: 1, qty: 1 }]), null);
    assert.match(advanceBlockError(order, [{ order_line: 1, qty: 1 }])!, /has not been paid for/);
  });

  test('a settled order is not asked at all, released or not', () => {
    const { order } = unpaidOrder();
    db.prepare("UPDATE orders SET payment_terms = '30 Days Credit' WHERE id = ?").run(order);
    assert.equal(advanceBlockError(order), null);
    assert.equal(advanceBlockError(order, trip), null);
  });
});

describe('which refusal is holding the line, on the Quality queue', () => {
  /*
   * `held` composes two different refusals and shows the more specific, which
   * is right for Logistics — they want the reason, not its provenance. The
   * Quality page asks a narrower question (*what is waiting on a check*), so
   * `qc_hold` carries the QC gate's sentence on its own. Re-asking
   * `qcBlockError` to find out would be a second call with a second chance to
   * disagree with the first, which is what these three cases exist to stop.
   */
  test('a line the QC gate holds carries that sentence under both names', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p }]);
    book(makeJob(o, 0, p), 12000);
    const row = forOrder(o)[0];
    assert.match(row.qc_hold!, /has not passed QC yet/);
    // Since 2026-11-03 `held` no longer composes the QC gate in: this line is
    // held by the missing release alone, and the QC sentence rides its own key.
    assert.match(row.held!, /not yet released for dispatch/);
  });

  test('a line held only by the desk carries no QC hold', () => {
    /* Nothing to inspect: no specification, so the gate has no opinion — and
       reading `held` as a QC hold would put this line on Quality's queue
       with nothing they could do about it. */
    const p = makeProduct();
    const o = makeOrder([{ productId: p }]);
    book(makeJob(o, 0, p), 12000);
    const row = forOrder(o)[0];
    assert.equal(row.qc_hold, null);
    assert.match(row.held!, /not yet released for dispatch/);
  });

  test('and a line nothing is holding carries neither', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p }]);
    const j = makeJob(o, 0, p);
    book(j, 12000);
    pass(j);
    release(o, 0);
    const row = forOrder(o)[0];
    assert.equal(row.qc_hold, null);
    assert.equal(row.held, null);
  });
});

describe('what one press can certify, on the Quality queue', () => {
  /*
   * `unlotted` is the figure the queue's **Certify** button is drawn from
   * (2026-10-27). `POST /:id/certify` sweeps the shifts nobody has batched and
   * refuses a job where there are none, so a row may only offer the press
   * where that figure is above zero — otherwise the button exists solely to
   * produce a 409, which is the form-offers-what-the-API-refuses trap this
   * codebase records twice.
   *
   * Most of these therefore assert the **zero** cases: it is offering the
   * press wrongly that costs something, not withholding it.
   */
  const batchOn = (jobId: number) => Number(db.prepare(
    "INSERT INTO batches (number, work_order_id, date) VALUES (?, ?, '2026-10-02')"
  ).run(`B/T/${++seq}`, jobId).lastInsertRowid);

  test('output nobody has batched is what one press would sweep', () => {
    const pr = makeProduct({ spec: true });
    const o = makeOrder([{ productId: pr }]);
    book(makeJob(o, 0, pr), 12000);
    assert.deepEqual(forOrder(o)[0].jobs.map((j) => j.unlotted), [12000]);
  });

  test('a job whose every shift is already batched offers nothing to sweep', () => {
    const pr = makeProduct({ spec: true });
    const o = makeOrder([{ productId: pr }]);
    const j = makeJob(o, 0, pr);
    book(j, 12000, batchOn(j));
    assert.deepEqual(forOrder(o)[0].jobs.map((j2) => j2.unlotted), [0],
      'the press would be refused, so the queue must not offer it');
  });

  test('...and a job batched in part offers only the part that is not', () => {
    const pr = makeProduct({ spec: true });
    const o = makeOrder([{ productId: pr }]);
    const j = makeJob(o, 0, pr);
    book(j, 5000, batchOn(j));
    book(j, 3000);
    assert.deepEqual(forOrder(o)[0].jobs.map((j2) => j2.unlotted), [3000],
      'part-certifying is the case the one press deliberately keeps');
  });

  test('a job with nothing booked at all offers nothing', () => {
    const pr = makeProduct({ spec: true });
    const o = makeOrder([{ productId: pr }, { productId: pr }]);
    const first = makeJob(o, 0, pr);
    book(first, 9000);
    makeJob(o, 1, pr);
    const rows = forOrder(o);
    assert.deepEqual(rows.find((r) => r.order_line === 0)!.jobs.map((j) => j.unlotted), [9000]);
    // Line 1 has made nothing, so it is not on the queue at all — which is
    // `readyLines`' own rule and the reason the figure is never asked for it.
    assert.equal(rows.find((r) => r.order_line === 1), undefined);
  });

  test('a split run answers per job, since either may be the one to certify', () => {
    const pr = makeProduct({ spec: true });
    const o = makeOrder([{ productId: pr }]);
    const a = makeJob(o, 0, pr);
    const b = makeJob(o, 0, pr);
    book(a, 4000);
    book(b, 2000, batchOn(b));
    const jobs = forOrder(o)[0].jobs;
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs.map((j) => j.unlotted), [4000, 0],
      'one button, on the job that has something to sweep');
  });
});

/**
 * **What is there to certify**, in the three shapes that question has
 * (2026-11-15, walking the COA process end to end). The queue was the lines
 * the gate is *holding*, which left two kinds of work invisible: a job that
 * kept running after its first certificate, and a product nobody has written
 * a specification for. The page said *"Nothing is waiting to be inspected"*
 * over both.
 *
 * Most of these are about the three lists not overlapping: a line in two of
 * them would be the same work counted twice, and the tab counts them.
 */
describe('what is there to certify', () => {
  /** A lot of this job's output, certified — the state the gate is satisfied by. */
  function certify(jobId: number, qty: number, number = `B/T/${++seq}`): number {
    const id = Number((db.prepare(
      `INSERT INTO batches (number, work_order_id, date, coa_no, coa_date)
       VALUES (?, ?, '2026-10-02', ?, '2026-10-03') RETURNING id`
    ).get(number, jobId, `COA/T/${seq}`) as { id: number }).id);
    book(jobId, qty, id);
    const checkId = Number(db.prepare(
      "INSERT INTO qc_checks (work_order_id, batch_id, date, inspector) VALUES (?, ?, '2026-10-02', 'QC')"
    ).run(jobId, id).lastInsertRowid);
    db.prepare(
      `INSERT INTO qc_results (check_id, name, kind, unit, value, min_value, max_value, sort_order)
       VALUES (?, 'Wall thickness', 'numeric', 'mm', 0.4, 0.3, 0.5, 0)`
    ).run(checkId);
    return id;
  }

  const queueFor = (orderId: number) => {
    const q = qcQueue(req);
    return {
      held: q.rows.filter((r) => r.order_id === orderId),
      uncertified: q.uncertified.filter((r) => r.order_id === orderId),
      unspecified: q.unspecified,
    };
  };

  test('a line with a specification and no certificate is held, and only held', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    const q = queueFor(o);
    assert.equal(q.held.length, 1);
    assert.ok(q.held[0].qc_hold, 'the gate says nothing about a line it is holding');
    assert.equal(q.uncertified.length, 0, 'a held line is counted twice');
    assert.equal(q.unspecified.filter((u) => u.product_id === p).length, 0);
  });

  test('output made since a certificate is uncertified, and is not held', () => {
    /* The gate is satisfied by **one** cleared lot on a line, so a job that
       keeps running was invisible here however much it made — which is the
       case this list exists for. */
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 50000 }]);
    const job = makeJob(o, 0, p, 50000);
    certify(job, 12000);
    book(job, 8000);
    const q = queueFor(o);
    assert.equal(q.held.length, 0, 'a line with a certificate is not held');
    assert.equal(q.uncertified.length, 1);
    assert.equal(
      q.uncertified[0].jobs.reduce((n, j) => n + j.unlotted, 0), 8000,
      'the figure is what is on no certificate, not what was made',
    );
  });

  test('...and nothing is uncertified once every shift is in a lot', () => {
    const p = makeProduct({ spec: true });
    const o = makeOrder([{ productId: p, pcs: 50000 }]);
    certify(makeJob(o, 0, p, 50000), 12000);
    const q = queueFor(o);
    assert.equal(q.uncertified.length, 0);
    assert.equal(q.held.length, 0);
  });

  test('a product nobody has specified is listed once, by product', () => {
    /* One specification covers every line of it, so a list per line would ask
       for the same thing twice. */
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }, { productId: p, pcs: 30000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    book(makeJob(o, 1, p, 30000), 5000);
    const q = queueFor(o);
    const mine = q.unspecified.filter((u) => u.product_id === p);
    assert.equal(mine.length, 1, 'the same product was listed twice');
    assert.equal(mine[0].lines, 2);
    assert.equal(mine[0].made, 17000, 'the figure is what is standing there uncertifiable');
    assert.equal(q.held.length, 0, 'an unspecified line cannot be held — there is nothing to measure');
    assert.equal(q.uncertified.length, 0);
  });

  test('and a customer-only specification is no specification for anybody else', () => {
    /* `specOwner`'s own rule, which is also `qcBlockError`'s: a customer's
       rows **replace** the default rather than adding to it, so a product
       specified for one buyer has no opinion about another's order — and a
       line the gate passes over for want of one has to land here rather than
       quietly disappear. */
    const p = makeProduct();
    const mine = makeCustomer();
    db.prepare(
      `INSERT INTO product_qc_params (product_id, customer_id, name, kind, unit, min_value, max_value, sort_order)
       VALUES (?, ?, 'Wall thickness', 'numeric', 'mm', 0.3, 0.5, 0)`
    ).run(p, mine);

    const theirs = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(theirs, 0, p, 20000), 12000);
    assert.equal(
      queueFor(theirs).unspecified.filter((u) => u.product_id === p).length, 1,
      'another customer’s order was treated as specified',
    );

    /*
     * And the customer it **was** written for reads as specified — which only
     * shows on a line the gate is not holding, since a held line never
     * reaches this question. So: their order, certified once and run on. It
     * belongs under *made since*, and reading the default alone would put a
     * certified line under *no specification yet* instead.
     */
    const ours = Number(db.prepare(
      "INSERT INTO orders (number, date, customer_id, currency, status) VALUES (?, '2026-10-01', ?, 'INR', 'scheduled')"
    ).run(`SO/T/${++seq}`, mine).lastInsertRowid);
    db.prepare(
      `INSERT INTO order_items (order_id, product_id, description, qty, unit, total_pcs, is_charge, sort_order)
       VALUES (?, ?, 'Line 0', 50, 'per 1000', 50000, 0, 0)`
    ).run(ours, p);
    const job = makeJob(ours, 0, p, 50000);
    const lot = Number((db.prepare(
      `INSERT INTO batches (number, work_order_id, date, coa_no, coa_date)
       VALUES (?, ?, '2026-10-02', ?, '2026-10-03') RETURNING id`
    ).get(`B/T/${++seq}`, job, `COA/T/${seq}`) as { id: number }).id);
    book(job, 12000, lot);
    const checkId = Number(db.prepare(
      "INSERT INTO qc_checks (work_order_id, batch_id, date, inspector) VALUES (?, ?, '2026-10-02', 'QC')"
    ).run(job, lot).lastInsertRowid);
    db.prepare(
      `INSERT INTO qc_results (check_id, name, kind, unit, value, min_value, max_value, sort_order)
       VALUES (?, 'Wall thickness', 'numeric', 'mm', 0.4, 0.3, 0.5, 0)`
    ).run(checkId);
    book(job, 8000);

    const q = queueFor(ours);
    assert.equal(q.uncertified.length, 1, 'a line specified for its own customer was not read as specified');
    assert.equal(
      q.unspecified.filter((u) => u.order_id === ours).length, 0,
      'a certified line was listed as having no specification',
    );
  });

  test('a custom line naming no product is in none of the three', () => {
    /* There is no catalogue row to write a specification against, so this
       list could offer nothing to do about it. */
    const o = makeOrder([{ productId: null, pcs: 20000 }]);
    book(makeJob(o, 0, null, 20000), 12000);
    const q = queueFor(o);
    assert.equal(q.held.length, 0);
    assert.equal(q.uncertified.length, 0);
    assert.equal(q.unspecified.filter((u) => u.order_id === o).length, 0, 'a line naming no product reached the list');
  });

  test('and goods that have gone are off all three', () => {
    /* `readyLines`' own scope: this is a queue of work in hand, and a
       certificate for goods already shipped is late rather than pending. */
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    book(makeJob(o, 0, p, 20000), 12000);
    ship(o, 0, 12000);
    const q = queueFor(o);
    assert.equal(q.held.length, 0);
    assert.equal(q.uncertified.length, 0);
    assert.equal(q.unspecified.filter((u) => u.product_id === p).length, 0);
  });

  test('the biggest pile of uncertifiable goods is first', () => {
    const small = makeProduct();
    const big = makeProduct();
    const o = makeOrder([{ productId: small, pcs: 20000 }, { productId: big, pcs: 90000 }]);
    book(makeJob(o, 0, small, 20000), 1000);
    book(makeJob(o, 1, big, 90000), 60000);
    const list = queueFor(o).unspecified.filter((u) => [small, big].includes(u.product_id));
    assert.deepEqual(list.map((u) => u.product_id), [big, small]);
  });
});
