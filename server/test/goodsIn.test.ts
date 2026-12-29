import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  receiptFacts, goodsInError, goodsInQueue, certifyReceipt, asJob,
} from '../src/services/goodsIn.js';
import { batchById, batchesForReceipt, despatchBatchError, dispositionError } from '../src/services/batch.js';
import { qcBlockError } from '../src/services/qc.js';
import { checkError } from '../src/services/qcCheck.js';
import { makeCustomer, makeUser } from './helpers/factory.js';
import type { AuthedRequest } from '../src/middleware/auth.js';

/**
 * A certificate for goods we bought in, inspected on arrival.
 *
 * Most of these are about what must **not** happen: the whole design rests on
 * a traded lot being invisible to the gates — the client's own answer that the
 * certificate is paper for the buyer and blocks nothing — and on nothing about
 * a made lot moving.
 */

let seq = 0;
/** A real account, since the lot and the check both record who opened them. */
const USER = makeUser('quality', 'GI Inspector');
const SUPER = { user: { id: 1, team_role: 'super_admin' } } as unknown as AuthedRequest;

function product(opts: { name?: string; spec?: boolean; color?: string; madeHere?: number } = {}) {
  const id = Number((db.prepare(
    `INSERT INTO products (name, color, unit, pcs_per_pack, unit_price, made_here)
     VALUES (?, ?, 'per 1000', 1000, 10, ?) RETURNING id`
  ).get(opts.name ?? `GI Product ${++seq}`, opts.color ?? 'Natural', opts.madeHere ?? 0) as { id: number }).id);
  if (opts.spec !== false) {
    db.prepare(
      `INSERT INTO product_qc_params (product_id, name, kind, unit, min_value, max_value, sort_order)
       VALUES (?, 'Neck O/D', 'numeric', 'mm', 27.9, 28.1, 0)`
    ).run(id);
  }
  return id;
}

function supplier() {
  return Number((db.prepare(
    `INSERT INTO suppliers (name) VALUES (?) RETURNING id`
  ).get(`GI Supplier ${++seq}`) as { id: number }).id);
}

/** A sales order with one goods line, for the back-to-back cases. */
function salesOrder(productId: number, color = 'Sky Blue') {
  const n = ++seq;
  const customer = makeCustomer(`GI Buyer ${n}`);
  const id = Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status, grand_total)
     VALUES (?, '2026-12-01', ?, 1, 'INR', 'igst', 'pending', 1000) RETURNING id`
  ).get(`SO/GI-${n}`, customer) as { id: number }).id);
  db.prepare(
    `INSERT INTO order_items (order_id, product_id, description, color, qty, unit, unit_price, amount,
                              total_pcs, pcs_per_pack, is_charge, sort_order)
     VALUES (?, ?, 'Bought in', ?, 200, 'per 1000', 10, 2000, 200000, 1000, 0, 0)`
  ).run(id, productId, color);
  return { id, customer, number: `SO/GI-${n}` };
}

/**
 * A purchase line and a delivery against it. `line` overrides the purchase
 * line's own columns, which is how each piece basis is exercised.
 */
function delivery(opts: {
  productId?: number | null; materialId?: number | null; orderId?: number | null;
  qty?: number; line?: Record<string, unknown>; companyId?: number;
} = {}) {
  const n = ++seq;
  const po = Number((db.prepare(
    `INSERT INTO purchase_orders (number, date, supplier_id, company_id, currency, tax_type, status)
     VALUES (?, '2026-12-05', ?, ?, 'INR', 'igst', 'sent') RETURNING id`
  ).get(`PO/GI-${n}`, supplier(), opts.companyId ?? 1) as { id: number }).id);
  const line = {
    qty: 200, unit: 'per 1000', total_pcs: 200000, pcs_per_pack: 1000, ...(opts.line ?? {}),
  } as Record<string, unknown>;
  db.prepare(
    `INSERT INTO po_items (po_id, product_id, material_id, description, qty, unit, rate, amount,
                           total_pcs, pcs_per_pack, order_id, order_line, sort_order)
     VALUES (?, ?, ?, 'Bought in', ?, ?, 10, 2000, ?, ?, ?, ?, 0)`
  ).run(po, opts.productId ?? null, opts.materialId ?? null,
    line.qty as number | null, line.unit as string,
    line.total_pcs as number | null, line.pcs_per_pack as number | null,
    opts.orderId ?? null, opts.orderId == null ? null : 0);
  const receipt = Number((db.prepare(
    `INSERT INTO po_receipts (po_id, po_line, date, qty, location_id)
     VALUES (?, 0, '2026-12-20', ?, NULL) RETURNING id`
  ).get(po, opts.qty ?? 120) as { id: number }).id);
  return { po, receipt, number: `PO/GI-${n}` };
}

const paramId = (productId: number) => Number((db.prepare(
  'SELECT id FROM product_qc_params WHERE product_id = ? ORDER BY id LIMIT 1'
).get(productId) as { id: number }).id);

/** The verdict the app reports, asked the way the route asks it. */
const verdict = (batchId: number) =>
  batchById(batchId)?.final_checks.slice(-1)[0]?.passed ?? null;

const certify = (f: NonNullable<ReturnType<typeof receiptFacts>>, value: number, number = '') =>
  certifyReceipt(f, USER, {
    batch_number: number, date: '2026-12-21', inspector: 'Aman',
    results: [{ param_id: paramId(f.product_id!), value }],
  }, { approvedBy: 'KUMUDA NAYAK', buyerOrder: '', extra: '', header: '' },
  (_checkId, batchId) => verdict(batchId) === true);

describe('what a delivery says about itself', () => {
  test('the arrival in pieces, through piecesPerUnit', () => {
    // 200 units carrying 200,000 pieces is 1,000 a unit; 120 units is 120,000.
    const d = delivery({ productId: product(), qty: 120 });
    assert.equal(receiptFacts(d.receipt)!.qty_pcs, 120_000);
  });

  test('a line stating no piece count falls to its own basis', () => {
    const d = delivery({ productId: product(), qty: 3, line: { total_pcs: null, unit: 'per 1000' } });
    assert.equal(receiptFacts(d.receipt)!.qty_pcs, 3_000);
  });

  test('a box line converts at its pack size', () => {
    const d = delivery({ productId: product(), qty: 4, line: { total_pcs: null, unit: 'box', pcs_per_pack: 500 } });
    assert.equal(receiptFacts(d.receipt)!.qty_pcs, 2_000);
  });

  test('a weight basis has no piece count, and none is guessed', () => {
    // Null, never nought: kilos divided by nothing is not a piece count, and a
    // zero would print on the certificate as a quantity nobody measured.
    const d = delivery({ productId: product(), qty: 500, line: { total_pcs: null, unit: 'kg' } });
    assert.equal(receiptFacts(d.receipt)!.qty_pcs, null);
  });

  test('the product, the company and the supplier come off the purchase', () => {
    const p = product({ name: 'Traded Preform', color: 'Amber' });
    const d = delivery({ productId: p });
    const f = receiptFacts(d.receipt)!;
    assert.equal(f.product_id, p);
    assert.equal(f.product_name, 'Traded Preform');
    assert.equal(f.company_id, 1);
    assert.match(f.supplier_name, /GI Supplier/);
    assert.equal(f.po_number, d.number);
  });

  test('the colour is the order line’s where bought back-to-back, else the catalogue’s', () => {
    const p = product({ color: 'Catalogue Grey' });
    const so = salesOrder(p, 'Sky Blue');
    assert.equal(receiptFacts(delivery({ productId: p, orderId: so.id }).receipt)!.color, 'Sky Blue');
    assert.equal(receiptFacts(delivery({ productId: p }).receipt)!.color, 'Catalogue Grey');
  });

  test('the sales order and customer are blank where the purchase names none', () => {
    // A delivery bought against the factory-wide shortfall belongs to no
    // buyer — blank, never a guess at one.
    const f = receiptFacts(delivery({ productId: product() }).receipt)!;
    assert.equal(f.order_id, null);
    assert.equal(f.customer_id, null);
    assert.equal(f.order_number, '');
    assert.equal(f.customer_name, '');
  });

  test('and are the order’s where it does', () => {
    const p = product();
    const so = salesOrder(p);
    const f = receiptFacts(delivery({ productId: p, orderId: so.id }).receipt)!;
    assert.equal(f.order_id, so.id);
    assert.equal(f.customer_id, so.customer);
    assert.equal(f.order_number, so.number);
  });

  test('a delivery that is not on file says so rather than throwing', () => {
    assert.equal(receiptFacts(999_999), undefined);
  });
});

describe('what it refuses to certify', () => {
  test('a delivery that is not on file', () => {
    assert.match(String(goodsInError(undefined, 42)), /not on file/);
  });

  test('a purchase line naming a material rather than a product', () => {
    const m = Number((db.prepare("INSERT INTO materials (name, unit) VALUES ('GI Resin', 'kg') RETURNING id")
      .get() as { id: number }).id);
    const d = delivery({ materialId: m });
    assert.match(
      String(goodsInError(receiptFacts(d.receipt), d.receipt)),
      /does not name a product.*catalogue product/s,
    );
  });

  test('a product with no specification — nobody has said what to measure', () => {
    const d = delivery({ productId: product({ name: 'Unspecified', spec: false }) });
    assert.match(
      String(goodsInError(receiptFacts(d.receipt), d.receipt)),
      /Unspecified has no quality specification/,
    );
  });

  test('a delivery already certified, by name', () => {
    const d = delivery({ productId: product() });
    const out = certify(receiptFacts(d.receipt)!, 28.0);
    assert.equal(out.coa_no !== '', true);
    assert.match(
      String(goodsInError(receiptFacts(d.receipt), d.receipt)),
      new RegExp(`already certified under ${out.coa_no.replace(/\//g, '\\/')}`),
    );
  });

  test('an ordinary delivery is not refused', () => {
    const d = delivery({ productId: product() });
    assert.equal(goodsInError(receiptFacts(d.receipt), d.receipt), null);
  });

  test('a made-here product bought in is not refused', () => {
    // `poLinkError`'s own rule: the flag decides whether a *job* is raised,
    // not whether a delivery may be inspected.
    const d = delivery({ productId: product({ madeHere: 1 }) });
    assert.equal(goodsInError(receiptFacts(d.receipt), d.receipt), null);
  });
});

describe('the queue', () => {
  test('lists a delivery with a specification and no lot yet', () => {
    const p = product({ name: 'Queued Preform' });
    const d = delivery({ productId: p });
    const ids = goodsInQueue(SUPER).map((r) => r.receipt_id);
    assert.equal(ids.includes(d.receipt), true);
  });

  test('leaves out a product with no specification', () => {
    const d = delivery({ productId: product({ spec: false }) });
    assert.equal(goodsInQueue(SUPER).some((r) => r.receipt_id === d.receipt), false);
  });

  test('leaves out a line naming a material', () => {
    const m = Number((db.prepare("INSERT INTO materials (name, unit) VALUES ('Queue Resin', 'kg') RETURNING id")
      .get() as { id: number }).id);
    const d = delivery({ materialId: m });
    assert.equal(goodsInQueue(SUPER).some((r) => r.receipt_id === d.receipt), false);
  });

  test('a delivery leaves the queue once it is certified', () => {
    const d = delivery({ productId: product() });
    assert.equal(goodsInQueue(SUPER).some((r) => r.receipt_id === d.receipt), true);
    certify(receiptFacts(d.receipt)!, 28.0);
    assert.equal(goodsInQueue(SUPER).some((r) => r.receipt_id === d.receipt), false);
  });

  test('it says whose specification applies', () => {
    const p = product();
    const so = salesOrder(p);
    const d = delivery({ productId: p, orderId: so.id });
    const row = goodsInQueue(SUPER).find((r) => r.receipt_id === d.receipt)!;
    assert.equal(row.spec_owner, 'default');
    db.prepare(
      `INSERT INTO product_qc_params (product_id, customer_id, name, kind, unit, min_value, max_value, sort_order)
       VALUES (?, ?, 'Neck O/D', 'numeric', 'mm', 27.95, 28.05, 0)`
    ).run(p, so.customer);
    assert.equal(goodsInQueue(SUPER).find((r) => r.receipt_id === d.receipt)!.spec_owner, 'customer');
  });
});

describe('the press', () => {
  test('a passing inspection opens the lot and issues the certificate', () => {
    const p = product();
    const d = delivery({ productId: p, qty: 120 });
    const out = certify(receiptFacts(d.receipt)!, 28.0, 'SUP-LOT-1');
    assert.equal(out.passed, true);
    assert.match(out.coa_no, /^COA\//);

    const b = batchById(out.batch_id, 120_000)!;
    assert.equal(b.number, 'SUP-LOT-1');
    assert.equal(b.work_order_id, null, 'a delivery is not a job');
    assert.equal(b.po_receipt_id, d.receipt);
    assert.equal(b.made, 120_000, 'what it made is what arrived');
    assert.equal(b.qc, 'passed');
    assert.equal(b.cleared, true);
  });

  test('a blank number takes the next in the batch series', () => {
    const d = delivery({ productId: product() });
    const out = certify(receiptFacts(d.receipt)!, 28.0);
    assert.match(batchById(out.batch_id)!.number, /^B\//);
  });

  test('a failing inspection keeps the lot and the check and issues nothing', () => {
    // Rolling back would destroy the record of an inspection that really
    // happened — `/work-orders/:id/certify`'s own rule.
    const d = delivery({ productId: product() });
    const out = certify(receiptFacts(d.receipt)!, 30.5);
    assert.equal(out.passed, false);
    assert.equal(out.coa_no, '');
    const b = batchById(out.batch_id)!;
    assert.equal(b.qc, 'failed');
    assert.equal(b.coa_no, '');
    assert.equal(b.final_checks.length, 1, 'the inspection is kept');
  });

  test('the lot reads back through the delivery', () => {
    const d = delivery({ productId: product(), qty: 50 });
    const out = certify(receiptFacts(d.receipt)!, 28.0);
    const lots = batchesForReceipt(d.receipt, 50_000);
    assert.equal(lots.length, 1);
    assert.equal(lots[0].id, out.batch_id);
    assert.equal(lots[0].made, 50_000);
  });

  test('the inspection is a final check on the lot and names no job', () => {
    const d = delivery({ productId: product() });
    const out = certify(receiptFacts(d.receipt)!, 28.0);
    const row = db.prepare('SELECT work_order_id, batch_id FROM qc_checks WHERE id = ?')
      .get(out.check_id) as { work_order_id: number | null; batch_id: number };
    assert.equal(row.work_order_id, null);
    assert.equal(row.batch_id, out.batch_id);
  });

  test('the shared guard is the one the job’s own inspection answers to', () => {
    // Not a second definition of what counts as an inspection: the same
    // function, asked about a delivery.
    const f = receiptFacts(delivery({ productId: product() }).receipt)!;
    assert.match(String(checkError(asJob(f), { date: '', results: [] })), /Date is required/);
    assert.match(String(checkError(asJob(f), { date: '2026-12-21', results: [] })), /at least one measurement/);
  });
});

describe('the gates do not see a traded lot — the paper-only choice, made testable', () => {
  function certified() {
    const p = product();
    const so = salesOrder(p);
    const d = delivery({ productId: p, orderId: so.id });
    const out = certify(receiptFacts(d.receipt)!, 28.0);
    return { batchId: out.batch_id, orderId: so.id, productId: p };
  }

  test('it cannot be named on a dispatch', () => {
    const { batchId, orderId } = certified();
    assert.match(String(despatchBatchError(orderId, [batchId])), /not on file|another sales order/);
  });

  test('it cannot be reworked or scrapped', () => {
    // Condemning bought-in goods is a return to the supplier, not a
    // production decision, and this app has no shape for one.
    const { batchId } = certified();
    assert.match(String(dispositionError(batchId, 'scrapped')), /bought in, not a production run.*back to the supplier/s);
  });

  test('the QC gate still passes a bought-in line over, certificate or not', () => {
    // `qcBlockError` has skipped `made_here = 0` since 2026-09-11, and this
    // change does not touch it: a traded line ships with no certificate and
    // no refusal, exactly as before.
    const p = product({ madeHere: 0 });
    const so = salesOrder(p);
    assert.equal(qcBlockError(so.id, [{ order_line: 0 }], 'dispatch'), null);
  });
});
