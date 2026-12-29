import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { boughtForLines, poLinkError, piecesPerUnit, RECEIPT_PCS_SQL } from '../src/services/procurement.js';
import { finishedGoods } from '../src/services/finishedGoods.js';
import { ORDER_DUE, ORDER_DUE_SOURCE } from '../src/services/production.js';
import { makeCustomer } from './helpers/factory.js';

/**
 * What is **bought** for a sales order line.
 *
 * Most of what matters here is what must **not** be claimed: this link puts
 * dates on the order book, pieces into the dispatch queue and stock on the
 * shelf, so a purchase wrongly tied to a line states three wrong facts at
 * once. The guard's cases are therefore mostly refusals, and the readers'
 * cases are mostly about silence — a weight-billed purchase, a cancelled one,
 * a line nothing was bought for.
 */

let seq = 0;

const SUPPLIER = Number(db.prepare(
  "INSERT INTO suppliers (name) VALUES ('Trade Supplier')"
).run().lastInsertRowid);

const always = () => true;

function makeProduct(name?: string): number {
  return Number(db.prepare(
    "INSERT INTO products (name, unit, made_here) VALUES (?, 'per 1000', 0)"
  ).run(name ?? `Product ${++seq}`).lastInsertRowid);
}

/** `null` in the list is a charge line; a `productId` of null is a custom line. */
function makeOrder(lines: ({ productId: number | null; pcs?: number } | null)[]): number {
  const orderId = Number(db.prepare(
    "INSERT INTO orders (number, date, customer_id, currency, status) VALUES (?, '2026-10-01', ?, 'INR', 'scheduled')"
  ).run(`SO/P/${++seq}`, makeCustomer()).lastInsertRowid);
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

interface BuyOpts {
  pcs?: number;
  got?: number;
  expected?: string;
  placed?: string;
  arrived?: string;
  status?: string;
  unit?: string;
  location?: number | null;
}

/** A purchase order whose single line is bought for one sales order line. */
function buy(orderId: number | null, line: number | null, productId: number | null, o: BuyOpts = {}): number {
  const pcs = o.pcs ?? 20000;
  const poId = Number(db.prepare(
    `INSERT INTO purchase_orders (number, supplier_id, date, expected_date, status)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    `PO/P/${++seq}`, SUPPLIER, o.placed ?? '2026-10-05',
    o.expected ?? '2026-10-20', o.status ?? 'sent',
  ).lastInsertRowid);
  db.prepare(
    `INSERT INTO po_items (po_id, product_id, order_id, order_line, description, qty, unit, total_pcs, sort_order)
     VALUES (?, ?, ?, ?, 'Bought in', ?, ?, ?, 0)`
  ).run(poId, productId, orderId, line, pcs / 1000, o.unit ?? 'per 1000', o.unit === 'kg' ? null : pcs);
  if (o.got != null) {
    db.prepare('INSERT INTO po_receipts (po_id, po_line, date, qty, location_id) VALUES (?, 0, ?, ?, ?)')
      .run(poId, o.arrived ?? '2026-10-18', o.got, o.location ?? null);
  }
  return poId;
}

/**
 * Spread into a plain object on the way out: `node:sqlite` hands back
 * null-prototype rows, and `assert/strict`'s deepEqual compares prototypes.
 */
const dueOf = (orderId: number) => {
  const r = db.prepare(
    `SELECT ${ORDER_DUE('o')} AS due, ${ORDER_DUE_SOURCE('o')} AS src FROM orders o WHERE o.id = ?`
  ).get(orderId) as { due: string | null; src: string };
  return { due: r.due, src: r.src };
};

describe('what is bought for a sales order line', () => {
  test('its dates are the purchase order\'s: placed, expected, arrived', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { placed: '2026-10-05', expected: '2026-10-20', got: 20, arrived: '2026-10-22' });
    const b = boughtForLines([o]).get(`${o}:0`)!;
    assert.equal(b.placed, '2026-10-05');
    assert.equal(b.expected, '2026-10-20');
    assert.equal(b.received, '2026-10-22');
    assert.equal(b.complete, true);
  });

  /* A line bought on two purchase orders is one row: earliest placing, latest
     expectation, latest arrival — `ORDER_JOB_END`'s own reasoning, since the
     question is when the *line* is covered. */
  test('two purchases on one line fold into one answer', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 30000 }]);
    buy(o, 0, p, { pcs: 10000, placed: '2026-10-05', expected: '2026-10-20', got: 10, arrived: '2026-10-19' });
    buy(o, 0, p, { pcs: 20000, placed: '2026-10-09', expected: '2026-11-02', got: 20, arrived: '2026-11-04' });
    const b = boughtForLines([o]).get(`${o}:0`)!;
    assert.equal(b.placed, '2026-10-05');
    assert.equal(b.expected, '2026-11-02');
    assert.equal(b.received, '2026-11-04');
    assert.equal(b.ordered_pcs, 30000);
    assert.equal(b.received_pcs, 30000);
    assert.equal(b.orders.length, 2);
  });

  test('nothing arrived yet reads as no arrival, not as an arrival of nothing', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p);
    const b = boughtForLines([o]).get(`${o}:0`)!;
    assert.equal(b.received, null);
    assert.equal(b.received_pcs, 0);
    assert.equal(b.complete, false);
  });

  test('a receipt is converted from the purchase line\'s own billing unit', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000, got: 7.5 });
    assert.equal(boughtForLines([o]).get(`${o}:0`)!.received_pcs, 7500);
  });

  /* A weight basis has no piece count to convert to, so it still dates the
     line and contributes no pieces: *when it arrives* is knowable where *how
     many pieces arrived* is not. */
  test('a weight-billed purchase dates the line and supplies no pieces', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { unit: 'kg', got: 500, arrived: '2026-10-18' });
    const b = boughtForLines([o]).get(`${o}:0`)!;
    assert.equal(b.received, '2026-10-18');
    assert.equal(b.received_pcs, 0);
    assert.equal(b.ordered_pcs, 0);
  });

  test('a cancelled purchase answers nothing at all', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { got: 20, status: 'cancelled' });
    assert.equal(boughtForLines([o]).get(`${o}:0`), undefined);
  });

  test('an unlinked purchase of the same product answers nothing', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(null, null, p, { got: 20 });              // bought for the factory, not for this order
    assert.equal(boughtForLines([o]).size, 0);
  });

  /* Keyed by position, like every other link in this chain — so a purchase for
     line 1 says nothing about line 0. */
  test('it answers per line, not per order', () => {
    const a = makeProduct();
    const b = makeProduct();
    const o = makeOrder([{ productId: a, pcs: 10000 }, { productId: b, pcs: 20000 }]);
    buy(o, 1, b, { pcs: 20000, got: 20, arrived: '2026-10-30' });
    const map = boughtForLines([o]);
    assert.equal(map.get(`${o}:0`), undefined);
    assert.equal(map.get(`${o}:1`)!.received, '2026-10-30');
  });

  test('asking about no orders asks the database nothing', () => {
    assert.equal(boughtForLines([]).size, 0);
  });

  /* `total_pcs / qty` where the line states both — exact, and what a desk that
     typed boxes x pcs/box has already worked out. */
  test('pieces per unit prefers what the line states over the unit\'s basis', () => {
    assert.equal(piecesPerUnit({ qty: 4, unit: 'per 1000', total_pcs: 5000, pcs_per_pack: null }), 1250);
    assert.equal(piecesPerUnit({ qty: null, unit: 'per 1000', total_pcs: null, pcs_per_pack: null }), 1000);
    assert.equal(piecesPerUnit({ qty: 2, unit: 'box', total_pcs: null, pcs_per_pack: 600 }), 600);
    assert.equal(piecesPerUnit({ qty: 10, unit: 'kg', total_pcs: null, pcs_per_pack: null }), null);
  });
});

describe('whether a purchase may be raised for a sales order line', () => {
  test('a line naming no sales order is never refused', () => {
    assert.equal(poLinkError(null, null, 7, 1, always), null);
  });

  test('the same product on a goods line is allowed', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    assert.equal(poLinkError(o, 0, p, 1, always), null);
  });

  /* The one thing positively placeable as wrong: the dates, the readiness and
     the stock receipt all land on the sales order line, so a purchase of a
     different product would state three wrong facts on one row. */
  test('a different product is refused, naming what the line is for', () => {
    const wanted = makeProduct('Traded Preform 28mm');
    const other = makeProduct('Something else');
    const o = makeOrder([{ productId: wanted, pcs: 20000 }]);
    const err = poLinkError(o, 0, other, 2, always)!;
    assert.match(err, /Line 2/);
    assert.match(err, /Traded Preform 28mm/);
  });

  test('a charge line is refused — freight is bought by nobody', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }, null]);
    assert.match(poLinkError(o, 1, p, 1, always)!, /is a charge, not goods/);
  });

  /* A custom line has no catalogue row to buy, nothing to place in the stock
     ledger and nothing to match — the way out is to name the product. */
  test('a custom line naming no product is refused, and says what to do', () => {
    const o = makeOrder([{ productId: null, pcs: 20000 }]);
    assert.match(poLinkError(o, 0, makeProduct(), 1, always)!, /Name the product on that line first/);
  });

  test('a line the order does not have is refused', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    assert.match(poLinkError(o, 4, p, 1, always)!, /has no line 5/);
  });

  test('no line number at all is refused', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    assert.match(poLinkError(o, null, p, 1, always)!, /say which line/i);
  });

  test('buying nothing in particular cannot be for a sales order line', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    assert.match(poLinkError(o, 0, null, 1, always)!, /name the product being bought/i);
  });

  test('an order that is not on file is refused', () => {
    assert.match(poLinkError(999999, 0, makeProduct(), 1, always)!, /was not found/);
  });

  /* Out of scope reads as not found, never as refused: the rule `scopeClause`
     states, so an id cannot be probed for. */
  test('an order the caller may not see reads as not found', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    assert.match(poLinkError(o, 0, p, 1, () => false)!, /was not found/);
  });

  test('something that is not an order id at all is refused', () => {
    assert.match(poLinkError(-3, 0, makeProduct(), 1, always)!, /not a sales order/);
  });
});

describe('bought-in goods on the shelf', () => {
  const onHand = (productId: number) =>
    finishedGoods({ productId }).rows.reduce((n, r) => n + r.on_hand, 0);

  /*
   * The hole this closes: a purchase receipt reached the stock ledger only
   * `if (line.material_id)`, so buying a **product** in put nothing on the
   * shelf and every traded item read negative for ever. Measured over HTTP at
   * −50,000 after one dispatch before this.
   */
  test('a purchase receipt of a product puts it on the shelf', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000, got: 20 });
    const row = finishedGoods({ productId: p }).rows[0];
    assert.equal(row.bought, 20000);
    assert.equal(row.made, 0);
    assert.equal(row.on_hand, 20000);
  });

  /* Which is what stops the shelf reading negative on a traded product — the
     whole point of the term, asserted as the arithmetic rather than the flag. */
  test('and a dispatch of it then nets to nothing rather than to minus', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { pcs: 20000, got: 20 });
    const d = Number(db.prepare("INSERT INTO despatches (order_id, date) VALUES (?, '2026-10-25')")
      .run(o).lastInsertRowid);
    db.prepare('INSERT INTO despatch_items (despatch_id, order_line, qty, sort_order) VALUES (?, 0, 20000, 0)')
      .run(d);
    assert.equal(onHand(p), 0);
  });

  test('a receipt still on order puts nothing on the shelf', () => {
    const p = makeProduct();
    buy(null, null, p);                            // placed, nothing arrived
    assert.equal(onHand(p), 0);
  });

  /* Kilos of resin are not pieces on a shelf, and this ledger counts pieces. */
  test('a weight-billed purchase puts nothing on the shelf', () => {
    const p = makeProduct();
    buy(null, null, p, { unit: 'kg', got: 500 });
    assert.equal(onHand(p), 0);
  });

  test('a cancelled purchase puts nothing on the shelf', () => {
    const p = makeProduct();
    buy(null, null, p, { got: 20, status: 'cancelled' });
    assert.equal(onHand(p), 0);
  });

  /* A purchase bought for nobody in particular is still stock: the link says
     which sales order wanted it, not whether it arrived. */
  test('an unlinked purchase is stock all the same', () => {
    const p = makeProduct();
    buy(null, null, p, { got: 20 });
    assert.equal(onHand(p), 20000);
  });

  /* Per plant, like every other figure here — the plant that took delivery. */
  test('it lands at the plant that received it', () => {
    const p = makeProduct();
    const loc = Number(db.prepare("INSERT INTO locations (name) VALUES ('Depot')").run().lastInsertRowid);
    buy(null, null, p, { got: 20, location: loc });
    const row = finishedGoods({ productId: p }).rows[0];
    assert.equal(row.location_id, loc);
    assert.equal(row.bought, 20000);
  });
});

describe('when the plant expects a traded order to be ready', () => {
  /*
   * Before this an order of nothing but traded lines had no date **anywhere**
   * — no job to date it — so it was invisible to the dashboard's *Deliveries
   * due* card and to both Reports sheets however firmly the goods were on
   * order. Measured over HTTP at `due_date: null`.
   */
  test('a traded order with nothing promised falls through to its purchase', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    assert.equal(dueOf(o).due, null, 'nothing anywhere knows, before the purchase');
    buy(o, 0, p, { expected: '2026-11-15' });
    assert.deepEqual(dueOf(o), { due: '2026-11-15', src: 'buy' });
  });

  /* A promise outranks the plant's own expectation, made or bought — the whole
     precedence this chain exists to state. */
  test('a date promised to the buyer still wins', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { expected: '2026-11-15' });
    db.prepare("UPDATE orders SET promised_date = '2026-10-30' WHERE id = ?").run(o);
    assert.deepEqual(dueOf(o), { due: '2026-10-30', src: 'order' });
  });

  test('and a goods line\'s own promised date outranks it too', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { expected: '2026-11-15' });
    db.prepare("UPDATE order_items SET scheduled_date = '2026-11-01' WHERE order_id = ?").run(o);
    assert.deepEqual(dueOf(o), { due: '2026-11-01', src: 'line' });
  });

  /* An order that both makes and buys is ready when the later of the two is,
     which is what `ORDER_PLAN_END` is for. */
  test('an order that makes and buys takes the later of the two', () => {
    const made = Number(db.prepare(
      "INSERT INTO products (name, unit, made_here) VALUES (?, 'per 1000', 1)"
    ).run(`Made ${++seq}`).lastInsertRowid);
    const traded = makeProduct();
    const o = makeOrder([{ productId: made, pcs: 10000 }, { productId: traded, pcs: 10000 }]);
    db.prepare(
      `INSERT INTO work_orders (number, order_id, order_line, product_id, qty_planned, status, planned_end)
       VALUES (?, ?, 0, ?, 10000, 'released', '2026-10-25')`
    ).run(`WO/P/${++seq}`, o, made);
    assert.equal(dueOf(o).due, '2026-10-25', 'the job alone');
    buy(o, 1, traded, { expected: '2026-12-01' });
    assert.equal(dueOf(o).due, '2026-12-01', 'the purchase arrives later, so the order is later');
  });

  test('a purchase stating no expected date dates nothing', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { expected: '' });
    assert.deepEqual(dueOf(o), { due: null, src: 'none' });
  });

  test('a cancelled purchase dates nothing', () => {
    const p = makeProduct();
    const o = makeOrder([{ productId: p, pcs: 20000 }]);
    buy(o, 0, p, { expected: '2026-11-15', status: 'cancelled' });
    assert.deepEqual(dueOf(o), { due: null, src: 'none' });
  });
});

describe('RECEIPT_PCS_SQL agrees with piecesPerUnit', () => {
  /*
   * The two spellings of one rule, held together by a case — the exception
   * `RESULT_FAILED_SQL` established and paid for the same way. The COA
   * register sums a traded lot's arrival over the *whole filtered set* for
   * its figure, not over the page, so the conversion cannot be done in
   * TypeScript after the fetch without the figure and the rows disagreeing.
   */
  test('over every basis, exact and derived', () => {
    const lines = [
      { qty: 200, unit: 'per 1000', total_pcs: 200_000, pcs_per_pack: 1000 },   // exact
      { qty: 137.5, unit: 'per 1000', total_pcs: null, pcs_per_pack: null },    // the unit's basis
      { qty: 85, unit: 'box', total_pcs: null, pcs_per_pack: 4200 },            // the pack size
      { qty: 85, unit: 'box', total_pcs: null, pcs_per_pack: null },            // no pack size: none
      { qty: 12, unit: 'unit', total_pcs: null, pcs_per_pack: null },
      { qty: 500, unit: 'kg', total_pcs: null, pcs_per_pack: null },            // weight: none
      { qty: 0, unit: 'per 1000', total_pcs: 0, pcs_per_pack: null },           // nothing stated
    ];
    for (const l of lines) {
      for (const got of [0, 1, 7.5, 120]) {
        const ts = piecesPerUnit(l);
        const expected = ts == null ? null : Math.round(got * ts * 1e6) / 1e6;
        const sql = db.prepare(
          `SELECT ${RECEIPT_PCS_SQL('l', 'r')} AS pcs
             FROM (SELECT ? AS qty, ? AS unit, ? AS total_pcs, ? AS pcs_per_pack) l,
                  (SELECT ? AS qty) r`
        ).get(l.qty, l.unit, l.total_pcs, l.pcs_per_pack, got) as { pcs: number | null };
        const actual = sql.pcs == null ? null : Math.round(sql.pcs * 1e6) / 1e6;
        assert.equal(actual, expected, `${JSON.stringify(l)} x ${got}`);
      }
    }
  });
});
