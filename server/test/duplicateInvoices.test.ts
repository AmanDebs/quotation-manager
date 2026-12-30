import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { billedPiecesByOrderLine } from '../src/services/documentChain.js';
import { OVER_TOLERANCE as DESPATCH_TOLERANCE } from '../src/services/despatchLimits.js';
import { findDuplicateInvoices, billedByOrderLine, OVER_TOLERANCE, NEAR_DAYS } from '../src/db/duplicateInvoices.js';
import { makeCustomer, makeInvoice, makeProforma } from './helpers/factory.js';

/**
 * **`npm run check-invoices`** (2026-12-30), asked as *"How do I check for
 * duplicate invoices"*.
 *
 * Most of these are about what must **not** be reported, because the way this
 * audit fails is by being noisy: a **part shipment is not a duplicate** and is
 * the ordinary case on this book, so a rule that flagged *two invoices bill
 * this line* would list every part-shipped order and bury the real findings.
 *
 * The first group is the price of the one rule the audit restates. It opens a
 * read-only handle and so cannot import `documentChain.ts`, which imports
 * `db` — the `RESULT_FAILED_SQL` exception, paid for the way that one is: the
 * two readings are run over the same rows and asserted identical.
 */

let n = 0;
const next = () => (n += 1);

/** An order whose lines are `[pieces, unitPrice]`, charges where asked for. */
function order(lines: { pcs?: number; charge?: boolean }[], customerId: number): number {
  const id = Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
     VALUES (?, '2026-12-01', ?, 1, 'USD', 'none', 'pending') RETURNING id`
  ).get(`SO/DUP-${next()}`, customerId) as { id: number }).id);
  lines.forEach((l, i) =>
    db.prepare(
      `INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, is_charge, sort_order)
       VALUES (?, ?, ?, 'unit', 1, ?, ?, ?)`
    ).run(id, l.charge ? 'Freight' : `Line ${i}`, l.pcs ?? 0, l.pcs ?? 0, l.charge ? 1 : 0, i));
  return id;
}

/** An invoice on that order billing `[orderLine, pieces]` pairs. */
function invoice(
  orderId: number | null, customerId: number,
  lines: { line?: number; pcs: number; charge?: boolean }[],
  opts: { piId?: number; date?: string; total?: number; currency?: string } = {},
): number {
  const id = makeInvoice({
    customerId, currency: opts.currency ?? 'USD', total: opts.total ?? 0,
    orderId: opts.piId ? null : orderId, piId: opts.piId ?? null, date: opts.date,
  });
  lines.forEach((l, i) =>
    db.prepare(
      `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, order_line, is_charge, sort_order)
       VALUES (?, ?, ?, 'unit', 1, ?, ?, ?, ?)`
    ).run(id, l.charge ? 'Freight' : `Line ${l.line ?? i}`, l.pcs, l.pcs,
      l.line ?? null, l.charge ? 1 : 0, i));
  return id;
}

const run = () => findDuplicateInvoices(db);
const flagged = (orderId: number) => run().overBilled.filter((o) => o.order_id === orderId);

/* ------------------------------------------------------------------ */

describe('the audit reads the chain the same way the app does', () => {
  /*
   * The restated rule, held against the one it restates. If `order_line`'s
   * meaning ever moves, this fails rather than the audit quietly auditing the
   * old one.
   */
  test('billed pieces per order line agree with billedPiecesByOrderLine', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }, { charge: true }, { pcs: 200 }, { pcs: 300 }], c);
    invoice(o, c, [{ line: 2, pcs: 200 }, { line: 3, pcs: 50 }]);
    invoice(o, c, [{ line: 3, pcs: 250 }]);
    // One that states no line at all, billing by its own position.
    invoice(o, c, [{ pcs: 40 }]);
    // And one reaching the order only through its proforma's back-pointer.
    const pi = makeProforma({ customerId: c, currency: 'USD', total: 0, orderId: o });
    invoice(null, c, [{ line: 2, pcs: 10 }], { piId: pi });

    assert.deepEqual(
      [...billedByOrderLine(db, o)].sort((a, b) => a[0] - b[0]),
      [...billedPiecesByOrderLine(o)].sort((a, b) => a[0] - b[0]),
      'the audit and the chain disagree about what is billed per order line');
  });

  test('and the tolerance is the one that holds a lorry', () => {
    assert.equal(OVER_TOLERANCE, DESPATCH_TOLERANCE);
  });
});

describe('what must not be reported as a duplicate', () => {
  /*
   * The case this whole audit is shaped around. One order, two containers,
   * two invoices — their own answer of 2026-12-29 and the ordinary shape of
   * this book.
   */
  test('a part shipment across two invoices is not a finding', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }, { pcs: 200 }], c);
    invoice(o, c, [{ line: 0, pcs: 60 }]);
    invoice(o, c, [{ line: 0, pcs: 40 }, { line: 1, pcs: 200 }]);
    assert.deepEqual(flagged(o), []);
    assert.ok(run().partShipped > 0, 'the part shipment was not counted either');
  });

  test('and neither is a small over-shipment, their own ±10% clause', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }], c);
    invoice(o, c, [{ line: 0, pcs: 60 }]);
    invoice(o, c, [{ line: 0, pcs: 50 }]);   // 110 of 100, exactly on the line
    assert.deepEqual(flagged(o), []);
  });

  /*
   * One invoice billing double is a typo on one document, which the
   * `ci_overbilled` warning already prints on its own form. This audit is
   * about more than one document claiming the same goods.
   */
  test('one invoice over-billing on its own is not a duplicate', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }], c);
    invoice(o, c, [{ line: 0, pcs: 500 }]);
    assert.deepEqual(flagged(o), []);
  });

  test('a charge line is never compared', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }, { charge: true }], c);
    invoice(o, c, [{ line: 0, pcs: 50 }, { line: 1, pcs: 9_000_000, charge: true }]);
    invoice(o, c, [{ line: 0, pcs: 50 }, { line: 1, pcs: 9_000_000, charge: true }]);
    assert.deepEqual(flagged(o), []);
  });

  test('a line past the end of the order has nothing to be over', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }], c);
    invoice(o, c, [{ line: 5, pcs: 999 }]);
    invoice(o, c, [{ line: 5, pcs: 999 }]);
    assert.deepEqual(flagged(o), []);
  });

  test('an order line with no piece count is not read as a ceiling of nothing', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 0 }], c);
    invoice(o, c, [{ line: 0, pcs: 500 }]);
    invoice(o, c, [{ line: 0, pcs: 500 }]);
    assert.deepEqual(flagged(o), []);
  });

  test('an invoice with no order behind it is compared against nothing', () => {
    const c = makeCustomer();
    invoice(null, c, [{ pcs: 500 }]);
    invoice(null, c, [{ pcs: 500 }]);
    assert.equal(run().overBilled.filter((o) => o.order_id === 0).length, 0);
  });
});

describe('what is positively a duplicate', () => {
  test('two invoices billing one line past the order are reported with both', () => {
    const c = makeCustomer('Billed Twice Ltd');
    const o = order([{ pcs: 100 }, { pcs: 200 }], c);
    invoice(o, c, [{ line: 0, pcs: 100 }, { line: 1, pcs: 200 }], { date: '2026-12-02' });
    invoice(o, c, [{ line: 0, pcs: 100 }], { date: '2026-12-09' });

    const hits = flagged(o);
    assert.equal(hits.length, 1, 'only the doubled line is reported');
    const hit = hits[0];
    assert.equal(hit.line, 0);
    assert.equal(hit.ordered, 100);
    assert.equal(hit.billed, 200);
    assert.equal(hit.customer, 'Billed Twice Ltd');
    assert.equal(hit.invoices.length, 2, 'both invoices are named');
    assert.deepEqual(hit.invoices.map((i) => i.pcs), [100, 100]);
  });

  /*
   * Positions count charge lines, the chain's index rule: an order opening
   * with freight has its first goods line at position 1, and numbering after
   * the filter would compare the wrong one.
   */
  test('the order line is numbered over the charges, not after them', () => {
    const c = makeCustomer();
    const o = order([{ charge: true }, { pcs: 100 }], c);
    invoice(o, c, [{ line: 1, pcs: 100 }]);
    invoice(o, c, [{ line: 1, pcs: 100 }]);
    const hits = flagged(o);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 1, 'the goods line is at position 1, behind the freight');
    assert.equal(hits[0].ordered, 100);
  });

  test('an invoice reaching the order through its proforma counts too', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }], c);
    const pi = makeProforma({ customerId: c, currency: 'USD', total: 0, orderId: o });
    invoice(o, c, [{ line: 0, pcs: 100 }]);
    invoice(null, c, [{ line: 0, pcs: 100 }], { piId: pi });
    assert.equal(flagged(o).length, 1);
  });

  test('a number the boot renamed after a collision is reported', () => {
    const c = makeCustomer('Collided Ltd');
    const id = invoice(null, c, [{ pcs: 1 }]);
    db.prepare('UPDATE commercial_invoices SET number = ? WHERE id = ?').run(`AP/EX/900/26-27-DUP${id}`, id);
    const hit = run().renamed.find((r) => r.id === id);
    assert.ok(hit, 'the renamed number was not reported');
    assert.equal(hit.customer, 'Collided Ltd');
  });
});

describe('the pairs worth a look', () => {
  const pairOf = (a: number, b: number) =>
    run().nearPairs.find((p) => p.a.id === Math.min(a, b) && p.b.id === Math.max(a, b));

  test('one buyer, one currency, the same total days apart', () => {
    const c = makeCustomer('Same Total Ltd');
    const a = invoice(null, c, [{ pcs: 1 }], { total: 1234.5, date: '2026-12-01' });
    const b = invoice(null, c, [{ pcs: 1 }], { total: 1234.5, date: '2026-12-05' });
    const hit = pairOf(a, b);
    assert.ok(hit, 'the pair was not reported');
    assert.equal(hit.total, 1234.5);
    assert.equal(hit.customer, 'Same Total Ltd');
  });

  test('but not a different currency, a different buyer, or a different total', () => {
    const c = makeCustomer();
    const other = makeCustomer();
    const a = invoice(null, c, [{ pcs: 1 }], { total: 999.25, date: '2026-12-01' });
    const eur = invoice(null, c, [{ pcs: 1 }], { total: 999.25, date: '2026-12-02', currency: 'EUR' });
    const theirs = invoice(null, other, [{ pcs: 1 }], { total: 999.25, date: '2026-12-02' });
    const near = invoice(null, c, [{ pcs: 1 }], { total: 999.26, date: '2026-12-02' });
    assert.equal(pairOf(a, eur), undefined);
    assert.equal(pairOf(a, theirs), undefined);
    assert.equal(pairOf(a, near), undefined);
  });

  test(`nor one dated more than ${NEAR_DAYS} days away`, () => {
    const c = makeCustomer();
    const a = invoice(null, c, [{ pcs: 1 }], { total: 7777, date: '2026-12-01' });
    const far = invoice(null, c, [{ pcs: 1 }], { total: 7777, date: '2026-12-20' });
    assert.equal(pairOf(a, far), undefined);
  });

  test('nor a zero total, which every blank document shares', () => {
    const c = makeCustomer();
    const a = invoice(null, c, [{ pcs: 1 }], { total: 0, date: '2026-12-01' });
    const b = invoice(null, c, [{ pcs: 1 }], { total: 0, date: '2026-12-02' });
    assert.equal(pairOf(a, b), undefined);
  });

  /*
   * Two invoices billing one line past the order are also, very often, the
   * same buyer and the same total days apart. Group 1 has placed them
   * positively; repeating them here as merely *worth a look* is what makes
   * the weaker group read as noise.
   */
  test('a pair the first group already placed is not repeated here', () => {
    const c = makeCustomer();
    const o = order([{ pcs: 100 }], c);
    const a = invoice(o, c, [{ line: 0, pcs: 100 }], { total: 555.55, date: '2026-12-01' });
    const b = invoice(o, c, [{ line: 0, pcs: 100 }], { total: 555.55, date: '2026-12-03' });
    assert.equal(flagged(o).length, 1, 'the doubled line is placed');
    assert.equal(pairOf(a, b), undefined, 'and not reported a second time');
  });

  test('and a blank date falls in no window', () => {
    const c = makeCustomer();
    const a = invoice(null, c, [{ pcs: 1 }], { total: 4242, date: '2026-12-01' });
    const b = invoice(null, c, [{ pcs: 1 }], { total: 4242, date: '2026-12-02' });
    db.prepare("UPDATE commercial_invoices SET date = '' WHERE id = ?").run(b);
    assert.equal(pairOf(a, b), undefined);
  });
});
