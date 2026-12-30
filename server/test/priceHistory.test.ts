import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { priceHistory, per1000, type BookDoc } from '../src/services/priceHistory.js';
import type { ReportFilter } from '../src/services/reports.js';
import { makeCustomer } from './helpers/factory.js';

/**
 * The price history of one product.
 *
 * Most of these are about the two ways a price chart can lie: a rate read in
 * the wrong basis, which moves a point by a factor of a thousand, and a
 * document silently left out, which is how a trend comes to be drawn through
 * the deals we won and none of the ones we lost.
 */

const ALL: ReportFilter = { scope: { sql: '', params: [] }, companyId: 0 };
const DOCS: BookDoc[] = ['order', 'proforma', 'quotation'];
let seq = 0;

const product = (name = `Product ${++seq}`): number =>
  Number((db.prepare('INSERT INTO products (name) VALUES (?) RETURNING id').get(name) as { id: number }).id);

function order(customerId: number, date: string, o: Partial<{ status: string; currency: string; company: number; isExport: number; port: string }> = {}): number {
  return Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status, is_export, port_of_discharge)
     VALUES (?, ?, ?, ?, ?, 'none', ?, ?, ?) RETURNING id`
  ).get(`SO/P-${++seq}`, date, customerId, o.company ?? 1, o.currency ?? 'USD', o.status ?? 'pending', o.isExport ?? 0, o.port ?? '') as { id: number }).id);
}

function pi(customerId: number, date: string, o: Partial<{ status: string; orderId: number | null; validity: string; currency: string; isExport: number; dest: string; port: string }> = {}): number {
  return Number((db.prepare(
    `INSERT INTO proforma_invoices (number, date, customer_id, company_id, currency, order_id, status, validity_date, is_export, final_destination, port_of_discharge)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).get(`PI/P-${++seq}`, date, customerId, o.currency ?? 'USD', o.orderId ?? null,
    o.status ?? 'sent', o.validity ?? '', o.isExport ?? 0, o.dest ?? '', o.port ?? '') as { id: number }).id);
}

function quotation(customerId: number, date: string, o: Partial<{ status: string; superseded: number | null; currency: string; isExport: number }> = {}): number {
  return Number((db.prepare(
    `INSERT INTO quotations (number, date, customer_id, company_id, currency, tax_type, status, superseded_by, is_export)
     VALUES (?, ?, ?, 1, ?, 'none', ?, ?, ?) RETURNING id`
  ).get(`QT/P-${++seq}`, date, customerId, o.currency ?? 'USD', o.status ?? 'draft', o.superseded ?? null, o.isExport ?? 0) as { id: number }).id);
}

/** A goods line, in the shape all three item tables share. */
function line(
  table: 'order_items' | 'pi_items' | 'quotation_items',
  fk: string,
  id: number,
  productId: number | null,
  o: Partial<{ price: number; unit: string; qty: number; pcs: number | null; charge: number; color: string }> = {},
) {
  db.prepare(
    `INSERT INTO ${table} (${fk}, product_id, description, color, qty, unit, total_pcs, unit_price, amount, is_charge, sort_order)
     VALUES (?, ?, 'a line', ?, ?, ?, ?, ?, 0, ?, 0)`
  ).run(id, productId, o.color ?? 'Natural', o.qty ?? 10, o.unit ?? 'per 1000',
    o.pcs === undefined ? null : o.pcs, o.price ?? 100, o.charge ?? 0);
}

const history = (productId: number, q: Partial<{ customerId: number; from: string; to: string; docs: BookDoc[]; country: string }> = {}) =>
  priceHistory(ALL, { productId, docs: q.docs ?? DOCS, customerId: q.customerId, from: q.from, to: q.to, country: q.country });

/** A buyer registered somewhere in particular — the fallback this tests. */
function customerIn(country: string): number {
  const id = makeCustomer();
  db.prepare('UPDATE customers SET country = ? WHERE id = ?').run(country, id);
  return id;
}

/** Every comparable point, whatever its currency. */
const pointsOf = (productId: number, q: Parameters<typeof history>[1] = {}) =>
  history(productId, q).series.flatMap((s) => s.points);

describe('the rate per 1000 pieces', () => {
  /**
   * The case the whole report rests on. This catalogue is quoted `per 1000`
   * almost everywhere; the same money stated per piece is the identical
   * price, and read naively it plots a thousandfold lower.
   */
  test('a per-piece rate and a per-1000 rate for the same money land on one figure', () => {
    assert.equal(per1000(0.65, 'unit'), 650);
    assert.equal(per1000(650, 'per 1000'), 650);
  });

  test('a basis with no piece count has no rate per 1000 and is never invented', () => {
    assert.equal(per1000(128.4, 'kg'), null);
    assert.equal(per1000(128.4, 'tonne'), null);
    assert.equal(per1000(128.4, ''), null);
  });

  /** 3.017 / 1000 * 1000 is 3.0169999999999995 in float; a price list reads that as a defect. */
  test('a three-decimal rate survives the conversion exactly', () => {
    assert.equal(per1000(3.017, 'per 1000'), 3.017);
  });
});

describe('the price history of a product', () => {
  test('reads the three document kinds, oldest first', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-03-01'), p, { price: 30 });
    line('pi_items', 'pi_id', pi(c, '2026-02-01'), p, { price: 20 });
    line('quotation_items', 'quotation_id', quotation(c, '2026-01-01'), p, { price: 10 });
    assert.deepEqual(
      pointsOf(p).map((x) => [x.doc, x.per1000]),
      [['quotation', 10], ['proforma', 20], ['order', 30]],
    );
  });

  /**
   * The departure from `bookReport`, and the reason this report exists: a
   * rejected quotation is the price we asked and lost at. Dropping it would
   * draw the trend through the deals we won and none of the others.
   */
  test('a rejected quotation and a cancelled order are kept, and marked not live', () => {
    const c = makeCustomer();
    const p = product();
    line('quotation_items', 'quotation_id', quotation(c, '2026-01-01', { status: 'rejected' }), p, { price: 90 });
    line('order_items', 'order_id', order(c, '2026-02-01', { status: 'cancelled' }), p, { price: 80 });
    const got = pointsOf(p);
    assert.deepEqual(got.map((x) => x.per1000), [90, 80]);
    assert.deepEqual(got.map((x) => x.live), [false, false]);
    assert.deepEqual(got.map((x) => x.status), ['rejected', 'cancelled']);
  });

  test('a superseded revision is kept and says so', () => {
    const c = makeCustomer();
    const p = product();
    const latest = quotation(c, '2026-02-01');
    const old = quotation(c, '2026-01-01', { superseded: latest });
    line('quotation_items', 'quotation_id', old, p, { price: 95 });
    line('quotation_items', 'quotation_id', latest, p, { price: 88 });
    const got = pointsOf(p);
    assert.deepEqual(got.map((x) => [x.status, x.live]), [['superseded', false], ['draft', true]]);
  });

  /** A booked proforma is a price that really was agreed — the sales book's `order_id` rule does not apply. */
  /*
   * The departure from `bookReport`, which drops a proforma the moment it is
   * booked. Here it is a real price that was agreed, so booking never
   * excludes it — priced at 35 and ordered at 40, both are entries. (It *is*
   * folded where the rate did not move; that is `one negotiation is one
   * price` below, and a different rule from exclusion.)
   */
  test('a proforma that has been booked is still part of the history', () => {
    const c = makeCustomer();
    const p = product();
    const o = order(c, '2026-02-01');
    line('order_items', 'order_id', o, p, { price: 40 });
    line('pi_items', 'pi_id', pi(c, '2026-01-01', { orderId: o }), p, { price: 35 });
    assert.deepEqual(pointsOf(p).map((x) => [x.doc, x.per1000]), [['proforma', 35], ['order', 40]]);
  });

  test('a lapsed proforma is kept and marked, by the proforma list’s own reading', () => {
    const c = makeCustomer();
    const p = product();
    line('pi_items', 'pi_id', pi(c, '2026-01-01', { validity: '2020-01-01' }), p, { price: 50 });
    const [x] = pointsOf(p);
    assert.equal(x.status, 'expired');
    assert.equal(x.live, false);
  });

  test('a charge line is not a price for anything', () => {
    const c = makeCustomer();
    const p = product();
    const o = order(c, '2026-01-01');
    line('order_items', 'order_id', o, p, { price: 25 });
    line('order_items', 'order_id', o, p, { price: 1800, charge: 1 });
    assert.deepEqual(pointsOf(p).map((x) => x.per1000), [25]);
  });

  test('another product’s lines are not this product’s history', () => {
    const c = makeCustomer();
    const mine = product();
    const theirs = product();
    const o = order(c, '2026-01-01');
    line('order_items', 'order_id', o, mine, { price: 11 });
    line('order_items', 'order_id', o, theirs, { price: 22 });
    // A custom line names no product at all and has no catalogue identity to trend.
    line('order_items', 'order_id', o, null, { price: 33 });
    assert.deepEqual(pointsOf(mine).map((x) => x.per1000), [11]);
  });

  /**
   * A weight-billed line states a real price and no comparable one. Converting
   * it would invent a figure; dropping it would show half the history of a
   * product sold both ways.
   */
  test('a weight-billed line is listed apart rather than converted or dropped', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01'), p, { price: 128.4, unit: 'kg' });
    line('order_items', 'order_id', order(c, '2026-02-01'), p, { price: 26 });
    const r = history(p);
    assert.deepEqual(r.series.flatMap((s) => s.points).map((x) => x.per1000), [26]);
    assert.equal(r.incomparable.length, 1);
    assert.equal(r.incomparable[0].unit, 'kg');
    assert.equal(r.incomparable[0].unit_price, 128.4);
    assert.equal(r.incomparable[0].per1000, null);
  });

  /** Money only adds up within one currency — `receivables.ts`'s rule. */
  test('two currencies are two series and never one trend', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { currency: 'USD' }), p, { price: 30 });
    line('order_items', 'order_id', order(c, '2026-02-01', { currency: 'INR' }), p, { price: 2600 });
    const r = history(p);
    assert.deepEqual(r.series.map((s) => [s.currency, s.points.length]), [['INR', 1], ['USD', 1]]);
  });

  test('the summary is the first, the last and the span of its own points', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01'), p, { price: 20 });
    line('order_items', 'order_id', order(c, '2026-02-01'), p, { price: 35 });
    line('order_items', 'order_id', order(c, '2026-03-01'), p, { price: 25 });
    const [s] = history(p).series;
    assert.deepEqual([s.first, s.last, s.min, s.max], [20, 25, 20, 35]);
    assert.equal(s.change_pct, 25);
  });

  test('a first rate of zero has no percentage rather than an infinite one', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01'), p, { price: 0 });
    line('order_items', 'order_id', order(c, '2026-02-01'), p, { price: 40 });
    assert.equal(history(p).series[0].change_pct, null);
  });

  test('one customer’s history is that customer’s alone', () => {
    const p = product();
    const a = makeCustomer();
    const b = makeCustomer();
    line('order_items', 'order_id', order(a, '2026-01-01'), p, { price: 30 });
    line('order_items', 'order_id', order(b, '2026-02-01'), p, { price: 45 });
    assert.deepEqual(pointsOf(p, { customerId: a }).map((x) => x.per1000), [30]);
    assert.deepEqual(pointsOf(p).map((x) => x.per1000), [30, 45]);
  });

  test('a date range takes either end, and an undated document is in no range', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01'), p, { price: 10 });
    line('order_items', 'order_id', order(c, '2026-06-01'), p, { price: 20 });
    line('order_items', 'order_id', order(c, ''), p, { price: 99 });
    assert.deepEqual(pointsOf(p, { from: '2026-01-01', to: '2026-06-01' }).map((x) => x.per1000), [10, 20]);
    assert.deepEqual(pointsOf(p, { from: '2026-02-01' }).map((x) => x.per1000), [20]);
    assert.deepEqual(pointsOf(p, { to: '2026-05-31' }).map((x) => x.per1000), [10]);
  });

  /** Absent, not empty: a caller without a function does not get its documents. */
  test('only the document kinds asked for are read', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01'), p, { price: 10 });
    line('quotation_items', 'quotation_id', quotation(c, '2026-02-01'), p, { price: 20 });
    assert.deepEqual(pointsOf(p, { docs: ['order'] }).map((x) => x.doc), ['order']);
    const none = history(p, { docs: [] });
    assert.deepEqual(none.series, []);
    assert.deepEqual(none.included, []);
  });

  test('pieces come from the packing count, else from the basis', () => {
    const c = makeCustomer();
    const p = product();
    const o = order(c, '2026-01-01');
    line('order_items', 'order_id', o, p, { qty: 137.5, pcs: null });
    line('order_items', 'order_id', o, p, { qty: 137.5, pcs: 140000 });
    line('order_items', 'order_id', o, p, { qty: 500, unit: 'kg' });
    const r = history(p);
    assert.deepEqual(r.series[0].points.map((x) => x.pieces), [137500, 140000]);
    assert.equal(r.incomparable[0].pieces, null, 'a weight line states no piece count');
  });

  test('a product with no history at all reads as empty rather than throwing', () => {
    const p = product();
    const r = history(p);
    assert.deepEqual(r.series, []);
    assert.deepEqual(r.incomparable, []);
    assert.equal(r.product_name.startsWith('Product'), true);
    assert.deepEqual(priceHistory(ALL, { productId: 999999, docs: DOCS }).product_name, '');
  });
});

/**
 * Export or domestic (2026-11-16). Each point is placed by **its own
 * document's** flag, which is the defect worth catching here: a filter
 * applied to the first part of a three-part union leaves the other two whole,
 * and *Export* then charts domestic prices.
 */
describe('one negotiation is one price', () => {
  /*
   * The defect this group exists for: a deal quoted, proforma'd and ordered
   * at the same rate reached the report three times, so the chart plotted one
   * price as three points and the summary counted it three times.
   */
  const chain = (c: number, prod: number, rates: { q: number; pf: number; so: number }) => {
    const q = quotation(c, '2026-09-16', { status: 'accepted' });
    line('quotation_items', 'quotation_id', q, prod, { price: rates.q });
    const pf = pi(c, '2026-09-16');
    db.prepare('UPDATE proforma_invoices SET quotation_id = ? WHERE id = ?').run(q, pf);
    line('pi_items', 'pi_id', pf, prod, { price: rates.pf });
    const o = order(c, '2026-09-16', { status: 'completed' });
    db.prepare('UPDATE orders SET quotation_id = ? WHERE id = ?').run(q, o);
    line('order_items', 'order_id', o, prod, { price: rates.so });
    return { q, pf, o };
  };

  test('a rate carried through the chain unchanged is one entry', () => {
    const c = makeCustomer();
    const prod = product();
    chain(c, prod, { q: 12, pf: 12, so: 12 });
    const got = pointsOf(prod);
    assert.equal(got.length, 1, 'one price, not three documents');
    assert.equal(got[0].doc, 'order', 'the furthest stage survives');
    assert.equal(got[0].status, 'completed', 'so the status says what happened');
    assert.deepEqual(got[0].also.map((a) => a.doc), ['quotation', 'proforma'], 'and names what it folded');
  });

  test('a rate that moved along the chain is kept at every figure', () => {
    const c = makeCustomer();
    const prod = product();
    chain(c, prod, { q: 14, pf: 12, so: 12 });
    const got = pointsOf(prod);
    assert.deepEqual(got.map((x) => [x.doc, x.per1000]), [['quotation', 14], ['order', 12]],
      'the movement is the thing a price history exists to show');
    assert.deepEqual(got[1].also.map((a) => a.doc), ['proforma']);
  });

  test('two separate deals at the same price are two entries', () => {
    const c = makeCustomer();
    const prod = product();
    line('quotation_items', 'quotation_id', quotation(c, '2026-09-16'), prod, { price: 12 });
    line('quotation_items', 'quotation_id', quotation(c, '2026-09-18'), prod, { price: 12 });
    assert.equal(pointsOf(prod).length, 2, 'nobody linked them, so they are two offers');
  });

  test('two colours in one chain are two entries', () => {
    const c = makeCustomer();
    const prod = product();
    const q = quotation(c, '2026-09-16');
    line('quotation_items', 'quotation_id', q, prod, { price: 12, color: 'Red' });
    const pf = pi(c, '2026-09-16');
    db.prepare('UPDATE proforma_invoices SET quotation_id = ? WHERE id = ?').run(q, pf);
    line('pi_items', 'pi_id', pf, prod, { price: 12, color: 'Black' });
    assert.deepEqual(pointsOf(prod).map((x) => x.color).sort(), ['Black', 'Red']);
  });

  test('a quotation that never became anything keeps its own row', () => {
    const c = makeCustomer();
    const prod = product();
    line('quotation_items', 'quotation_id', quotation(c, '2026-09-16', { status: 'rejected' }), prod, { price: 12 });
    const got = pointsOf(prod);
    assert.deepEqual(got.map((x) => [x.doc, x.live]), [['quotation', false]]);
    assert.deepEqual(got[0].also, []);
  });

  test('an order booked from a proforma with no quotation still folds', () => {
    const c = makeCustomer();
    const prod = product();
    const o = order(c, '2026-09-16', { status: 'completed' });
    line('order_items', 'order_id', o, prod, { price: 12 });
    const pf = pi(c, '2026-09-16', { orderId: o });
    line('pi_items', 'pi_id', pf, prod, { price: 12 });
    const got = pointsOf(prod);
    assert.equal(got.length, 1, 'the back-pointer is what joins them');
    assert.equal(got[0].doc, 'order');
  });

  test('the quantity is context, not a second price', () => {
    const c = makeCustomer();
    const prod = product();
    const q = quotation(c, '2026-09-16');
    line('quotation_items', 'quotation_id', q, prod, { price: 12, qty: 1000 });
    const o = order(c, '2026-09-20', { status: 'completed' });
    db.prepare('UPDATE orders SET quotation_id = ? WHERE id = ?').run(q, o);
    line('order_items', 'order_id', o, prod, { price: 12, qty: 900 });
    const got = pointsOf(prod);
    assert.equal(got.length, 1, 'the buyer ordered less at the same rate');
    assert.equal(got[0].qty, 900, 'and the surviving row carries what was ordered');
  });

  test('the figures over the chart count prices, not documents', () => {
    const c = makeCustomer();
    const prod = product();
    chain(c, prod, { q: 12, pf: 12, so: 12 });
    const out = history(prod, {});
    assert.equal(out.series.length, 1);
    assert.equal(out.series[0].points.length, 1, 'one point, where it read three');
    assert.equal(out.series[0].first, 12);
    assert.equal(out.series[0].last, 12);
    assert.equal(out.series[0].change_pct, 0);
  });

  test('a weight-billed chain folds too', () => {
    const c = makeCustomer();
    const prod = product();
    const q = quotation(c, '2026-09-16');
    line('quotation_items', 'quotation_id', q, prod, { price: 90, unit: 'kg' });
    const pf = pi(c, '2026-09-16');
    db.prepare('UPDATE proforma_invoices SET quotation_id = ? WHERE id = ?').run(q, pf);
    line('pi_items', 'pi_id', pf, prod, { price: 90, unit: 'kg' });
    const out = history(prod, {});
    assert.equal(out.incomparable.length, 1);
    assert.equal(out.incomparable[0].doc, 'proforma');
  });
});

describe('the delivery basis the rate was quoted on', () => {
  /*
   * A rate without its basis can compare two things that are not comparable:
   * $10/1000 FOB and $10/1000 CIF are different offers. Each document's own
   * `inco_terms` is read — never a neighbouring document's — so a point says
   * what *that* document said.
   */
  const setInco = (table: string, id: number, terms: string) =>
    db.prepare(`UPDATE ${table} SET inco_terms = ? WHERE id = ?`).run(terms, id);

  test('each document kind carries its own basis', () => {
    const c = makeCustomer();
    const prod = product();
    const q = quotation(c, '2026-03-01'); setInco('quotations', q, 'FOB Kolkata Port');
    line('quotation_items', 'quotation_id', q, prod, { price: 14 });
    const pf = pi(c, '2026-03-02'); setInco('proforma_invoices', pf, 'CIF Mozambique');
    line('pi_items', 'pi_id', pf, prod, { price: 12 });
    const o = order(c, '2026-03-03'); setInco('orders', o, 'CFR Nacala');
    line('order_items', 'order_id', o, prod, { price: 10 });

    assert.deepEqual(
      pointsOf(prod).map((x) => [x.doc, x.inco_terms]),
      [['quotation', 'FOB Kolkata Port'], ['proforma', 'CIF Mozambique'], ['order', 'CFR Nacala']],
      'each point says what its own document said',
    );
  });

  test("a document stating none reads blank, never a neighbour's", () => {
    const c = makeCustomer();
    const prod = product();
    const o = order(c, '2026-03-05'); setInco('orders', o, 'FOB Nhava Sheva Port');
    line('order_items', 'order_id', o, prod, { price: 10 });
    // The domestic habit: no basis stated at all.
    line('quotation_items', 'quotation_id', quotation(c, '2026-03-06'), prod, { price: 11 });

    assert.deepEqual(pointsOf(prod).map((x) => x.inco_terms), ['FOB Nhava Sheva Port', '']);
  });

  test('a weight-billed line carries it too — it never reaches a series', () => {
    const c = makeCustomer();
    const prod = product();
    const q = quotation(c, '2026-03-07'); setInco('quotations', q, 'EX-Works');
    line('quotation_items', 'quotation_id', q, prod, { price: 90, unit: 'kg' });

    const out = history(prod, {});
    assert.equal(out.series.length, 0, 'no comparable rate');
    assert.equal(out.incomparable.length, 1);
    assert.equal(out.incomparable[0].inco_terms, 'EX-Works');
  });
});

describe('one side of the book', () => {
  test('each part follows its own document, and the two sides are every point', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { isExport: 1 }), p, { price: 10 });
    line('pi_items', 'pi_id', pi(c, '2026-02-01', { isExport: 0 }), p, { price: 20 });
    line('quotation_items', 'quotation_id', quotation(c, '2026-03-01', { isExport: 1 }), p, { price: 30 });
    const docs = (isExport: 0 | 1 | null) => priceHistory({ ...ALL, isExport }, { productId: p, docs: DOCS })
      .series.flatMap((s) => s.points).map((x) => x.doc).sort();
    assert.deepEqual(docs(1), ['order', 'quotation']);
    assert.deepEqual(docs(0), ['proforma']);
    assert.equal(docs(1).length + docs(0).length, docs(null).length, 'a point is on exactly one side');
  });

  /** The weight-basis list is fed by the same rows, so it narrows with them. */
  test('the incomparable lines narrow too', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { isExport: 1 }), p, { price: 128.4, unit: 'kg' });
    line('order_items', 'order_id', order(c, '2026-01-02', { isExport: 0 }), p, { price: 99, unit: 'kg' });
    const rates = (isExport: 0 | 1 | null) => priceHistory({ ...ALL, isExport }, { productId: p, docs: DOCS })
      .incomparable.map((x) => x.unit_price);
    assert.deepEqual(rates(1), [128.4]);
    assert.deepEqual(rates(0), [99]);
    assert.deepEqual(rates(null).sort((a, b) => a - b), [99, 128.4]);
  });

  /** Silence is every document — what every caller that predates this gets. */
  test('absent narrows nothing', () => {
    const c = makeCustomer();
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { isExport: 1 }), p, { price: 10 });
    line('order_items', 'order_id', order(c, '2026-01-02', { isExport: 0 }), p, { price: 20 });
    assert.equal(pointsOf(p).length, 2);
  });
});

/**
 * Where a price was quoted to (2026-12-10, the client: *"I want price history
 * of a product country wise also"*).
 *
 * The rule is `placeOf`'s, shared with the sales book, so most of these are
 * about the two ways a country column can mislead: reading the buyer's
 * registered address as a shipping destination, which on this book is wrong
 * far more often than it is right, and a picker narrowed by its own filter,
 * which is a choice that cannot be undone.
 */
describe('country-wise', () => {
  /**
   * The case the whole column rests on. Aglo sells to Africa through
   * intermediaries registered in India, so the customer's country answers
   * *who we invoice* and the document's destination answers *where it goes*.
   */
  test('a line goes where the document says, not where the buyer is registered', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { isExport: 1, port: 'Nacala, Mozambique' }), p, { price: 10 });
    const [pt] = pointsOf(p);
    assert.equal(pt.country, 'Nacala, Mozambique');
    assert.equal(pt.country_from, 'destination');
  });

  /** Stated, never parsed: the cell is what the desk typed, comma and all. */
  test('a destination is not reduced to a country name', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Nacala, Mozambique' }), p, { price: 10 });
    assert.deepEqual(history(p).countries, ['Nacala, Mozambique']);
  });

  test('a proforma prefers its final destination to its port of discharge', () => {
    const c = customerIn('India');
    const p = product();
    line('pi_items', 'pi_id', pi(c, '2026-01-01', { dest: 'Kampala', port: 'Mombasa' }), p, { price: 10 });
    assert.equal(pointsOf(p)[0].country, 'Kampala');
  });

  test('a proforma stating only a port of discharge is placed by it', () => {
    const c = customerIn('India');
    const p = product();
    line('pi_items', 'pi_id', pi(c, '2026-01-01', { port: 'Mombasa' }), p, { price: 10 });
    assert.equal(pointsOf(p)[0].country, 'Mombasa');
  });

  /**
   * A quotation has neither column on its table, so every quotation is placed
   * by its buyer — which is the whole of a quotation-only history, and why
   * `country_from` has to ride the row rather than being implied.
   */
  test('a quotation is always placed by its customer, and says so', () => {
    const c = customerIn('Kenya');
    const p = product();
    line('quotation_items', 'quotation_id', quotation(c, '2026-01-01'), p, { price: 10 });
    const [pt] = pointsOf(p);
    assert.equal(pt.country, 'Kenya');
    assert.equal(pt.country_from, 'customer');
  });

  /** Unplaced is a state, not a reason to drop the price. */
  test('a line the record cannot place is still listed, and marked', () => {
    const c = customerIn('');
    const p = product();
    line('quotation_items', 'quotation_id', quotation(c, '2026-01-01'), p, { price: 10 });
    const [pt] = pointsOf(p);
    assert.equal(pt.country, '');
    assert.equal(pt.country_from, '');
    // *Not stated* is not a country, so the picker does not offer it.
    assert.deepEqual(history(p).countries, []);
  });

  test('the filter narrows to one destination, and the parts partition the whole', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Nacala' }), p, { price: 10 });
    line('order_items', 'order_id', order(c, '2026-01-02', { port: 'Mombasa' }), p, { price: 20 });
    line('order_items', 'order_id', order(c, '2026-01-03', { port: 'Nacala' }), p, { price: 30 });
    assert.equal(pointsOf(p).length, 3);
    assert.deepEqual(pointsOf(p, { country: 'Nacala' }).map((x) => x.unit_price), [10, 30]);
    assert.deepEqual(pointsOf(p, { country: 'Mombasa' }).map((x) => x.unit_price), [20]);
  });

  /**
   * The facet rule: a list narrowed by itself offers only what is already
   * picked, and the choice can never be undone.
   */
  test('the picker ignores its own filter and still names every country', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Nacala' }), p, { price: 10 });
    line('order_items', 'order_id', order(c, '2026-01-02', { port: 'Mombasa' }), p, { price: 20 });
    assert.deepEqual(history(p, { country: 'Nacala' }).countries, ['Mombasa', 'Nacala']);
  });

  /**
   * A weight-billed line never reaches a series, so a list collected inside
   * that branch would lose its destination — and a product sold by the kilo
   * to one country alone would offer no country at all.
   */
  test('a weight-billed line contributes its country to the picker', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Mombasa' }), p, { price: 128.4, unit: 'kg' });
    const out = history(p);
    assert.equal(out.series.length, 0);
    assert.deepEqual(out.countries, ['Mombasa']);
    assert.equal(out.incomparable[0].country, 'Mombasa');
  });

  /** And it is narrowed by the filter like any other row. */
  test('the filter reaches the weight-billed list too', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Nacala' }), p, { price: 128.4, unit: 'kg' });
    line('order_items', 'order_id', order(c, '2026-01-02', { port: 'Mombasa' }), p, { price: 99, unit: 'kg' });
    assert.deepEqual(history(p, { country: 'Nacala' }).incomparable.map((x) => x.unit_price), [128.4]);
  });

  /** A country nobody priced to is an empty chart, never the whole book. */
  test('a country with no points answers with none', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Nacala' }), p, { price: 10 });
    assert.equal(pointsOf(p, { country: 'Lagos' }).length, 0);
  });

  test('country and customer narrow together, as an and', () => {
    const a = customerIn('India');
    const b = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(a, '2026-01-01', { port: 'Nacala' }), p, { price: 10 });
    line('order_items', 'order_id', order(b, '2026-01-02', { port: 'Nacala' }), p, { price: 20 });
    assert.deepEqual(pointsOf(p, { country: 'Nacala', customerId: b }).map((x) => x.unit_price), [20]);
  });

  /** Silence is every country — what every caller that predates this gets. */
  test('absent narrows nothing', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Nacala' }), p, { price: 10 });
    line('order_items', 'order_id', order(c, '2026-01-02', { port: 'Mombasa' }), p, { price: 20 });
    assert.equal(pointsOf(p).length, 2);
  });

  /**
   * The summary figures are the filtered set's own — *first → latest in
   * Mozambique*, not the whole book's first with Mozambique's rows under it.
   */
  test('the series figures describe the country that was picked', () => {
    const c = customerIn('India');
    const p = product();
    line('order_items', 'order_id', order(c, '2026-01-01', { port: 'Mombasa' }), p, { price: 99 });
    line('order_items', 'order_id', order(c, '2026-01-02', { port: 'Nacala' }), p, { price: 10 });
    line('order_items', 'order_id', order(c, '2026-01-03', { port: 'Nacala' }), p, { price: 30 });
    const [s] = history(p, { country: 'Nacala' }).series;
    assert.equal(s.first, 10);
    assert.equal(s.last, 30);
    assert.equal(s.min, 10);
    assert.equal(s.max, 30);
  });
});
