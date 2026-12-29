import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { dispatchProgress, invoiceOrderLine, billedPiecesByOrderLine } from '../src/services/documentChain.js';
import { evaluate, type CheckedDoc, type CheckedItem } from '../src/services/documentChecks.js';
import { orderLines } from '../src/services/orderLines.js';
import { makeCustomer, makeInvoice, makeProforma } from './helpers/factory.js';

/**
 * **Billing one order over several shipments** (2026-12-29).
 *
 * An order that goes in two containers is invoiced once per consignment, so a
 * commercial invoice carries only *some* of the order's lines. Every reader in
 * the chain used to work out which order line an invoice line billed from **its
 * own position inside the invoice** — so an invoice billing lines 2 and 3 put
 * them at positions 0 and 1 and credited them to lines 0 and 1. A plausible
 * figure, and wrong.
 *
 * The risk is asymmetric in both directions here, which is why most of these
 * assert what must **not** move: a line attributed wrongly understates what is
 * still owed on one line and overstates it on another, and a fallback that
 * stops working rewrites every figure on every invoice already raised.
 */

let n = 0;
const next = () => (n += 1);

/** An order with the given lines, each `[pieces, unitPrice]` on a `unit` basis. */
function order(lines: [number, number][], customerId: number): number {
  const id = Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
     VALUES (?, '2026-12-01', ?, 1, 'USD', 'none', 'pending') RETURNING id`
  ).get(`SO/SPLIT-${next()}`, customerId) as { id: number }).id);
  lines.forEach(([qty, price], i) =>
    db.prepare(
      `INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, is_charge, sort_order)
       VALUES (?, ?, ?, 'unit', ?, ?, 0, ?)`
    ).run(id, `Line ${i}`, qty, price, qty * price, i));
  return id;
}

/**
 * An invoice on that order billing `[orderLine, qty]` pairs.
 *
 * `stateLine` is the whole point of the fixture: with it off, the rows carry no
 * `order_line` and stand for every invoice raised before the column existed.
 */
function invoice(
  orderId: number, customerId: number, lines: [number, number][],
  stateLine = true, opts: { piId?: number } = {}
): number {
  const id = makeInvoice({ customerId, currency: 'USD', total: 0, orderId: opts.piId ? null : orderId, piId: opts.piId ?? null });
  lines.forEach(([line, qty], i) =>
    db.prepare(
      `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, order_line, sort_order)
       VALUES (?, ?, ?, 'unit', 1, ?, ?, ?)`
    ).run(id, `Line ${line}`, qty, qty, stateLine ? line : null, i));
  return id;
}

const itemsOf = (orderId: number) =>
  db.prepare('SELECT qty, unit_price FROM order_items WHERE order_id = ? ORDER BY sort_order, id')
    .all(orderId) as { qty: number | null; unit_price: number }[];

const billedBy = (orderId: number) =>
  dispatchProgress(orderId, itemsOf(orderId)).perLine.map((l) => l.qty_dispatched);

/** The same figure as `billed_lines` computes it, for the agreement test. */
const billedBySql = (orderId: number) =>
  orderLines({}).filter((l) => l.order_id === orderId)
    .sort((a, b) => a.order_line - b.order_line).map((l) => l.billed);

/* ------------------------------------------------------------------ */

describe('which order line an invoice line bills', () => {
  test('a line stating one credits that line, not its own position', () => {
    const c = makeCustomer();
    const o = order([[100, 1], [200, 1], [300, 1]], c);
    // Bills order lines 1 and 2 — which sit at positions 0 and 1 of the invoice.
    invoice(o, c, [[1, 200], [2, 300]]);
    assert.deepEqual(billedBy(o), [0, 200, 300]);
  });

  test('a line stating none bills its own position, exactly as before', () => {
    const c = makeCustomer();
    const o = order([[100, 1], [200, 1], [300, 1]], c);
    invoice(o, c, [[0, 100], [1, 200]], false);
    assert.deepEqual(billedBy(o), [100, 200, 0]);
  });

  test('the two can be mixed on one order, which is every book that adopts this', () => {
    const c = makeCustomer();
    const o = order([[100, 1], [200, 1], [300, 1]], c);
    invoice(o, c, [[0, 100]], false);     // raised before the column: position 0
    invoice(o, c, [[2, 300]]);            // raised from a trip: states line 2
    assert.deepEqual(billedBy(o), [100, 0, 300]);
  });

  test('the rule itself: stated wins, null falls back to the position', () => {
    assert.equal(invoiceOrderLine({ order_line: 2 }, 0), 2);
    assert.equal(invoiceOrderLine({ order_line: 0 }, 5), 0);   // a stated 0 is a real answer
    assert.equal(invoiceOrderLine({ order_line: null }, 5), 5);
    assert.equal(invoiceOrderLine({}, 3), 3);
  });
});

describe('two invoices over one order partition it', () => {
  const c = makeCustomer();
  const o = order([[100, 1], [200, 1], [300, 1]], c);
  invoice(o, c, [[0, 100]]);
  invoice(o, c, [[1, 200], [2, 300]]);

  test('each line is billed once, by whichever invoice carries it', () => {
    assert.deepEqual(billedBy(o), [100, 200, 300]);
  });

  test('and the order is fully billed only when every line is covered', () => {
    assert.equal(dispatchProgress(o, itemsOf(o)).fully_dispatched, true);
    const c2 = makeCustomer();
    const o2 = order([[100, 1], [200, 1]], c2);
    invoice(o2, c2, [[1, 200]]);
    assert.equal(dispatchProgress(o2, itemsOf(o2)).fully_dispatched, false);
    assert.deepEqual(billedBy(o2), [0, 200]);
  });

  test('an invoice reaching the order through its proforma is counted too', () => {
    const c3 = makeCustomer();
    const o3 = order([[100, 1], [200, 1]], c3);
    const pi = makeProforma({ customerId: c3, currency: 'USD', total: 300, orderId: o3 });
    invoice(o3, c3, [[1, 200]], true, { piId: pi });
    assert.deepEqual(billedBy(o3), [0, 200]);
  });
});

describe('a return against a part invoice', () => {
  /*
   * A credit note credits an **invoice** line, so `returnedQtyByLine` keys on
   * the invoice's own positions. Subtracting those straight off the order lines
   * was right only while the two agreed — on a part invoice it took the goods
   * off whichever line happened to sit at that position.
   */
  const c = makeCustomer();
  const o = order([[100, 1], [200, 1], [300, 1]], c);
  const inv = invoice(o, c, [[1, 200], [2, 300]]);
  const note = Number((db.prepare(
    `INSERT INTO credit_notes (number, date, invoice_id, customer_id, company_id, currency, kind, approval_status, grand_total)
     VALUES ('CN/SPLIT-1', '2026-12-20', ?, ?, 1, 'USD', 'return', 'approved', 50) RETURNING id`
  ).get(inv, c) as { id: number }).id);
  // Position 0 of the note credits position 0 of the invoice — which bills
  // order line 1, not order line 0.
  db.prepare(
    `INSERT INTO credit_note_items (credit_note_id, description, qty, unit, unit_price, amount, is_charge, sort_order)
     VALUES (?, 'Line 1', 50, 'unit', 1, 50, 0, 0)`
  ).run(note);

  test('reduces the order line that invoice line bills', () => {
    assert.deepEqual(billedBy(o), [0, 150, 300]);
  });

  test('an adjustment moves nothing, the rule returnedQtyByLine owns', () => {
    db.prepare("UPDATE credit_notes SET kind = 'adjustment' WHERE id = ?").run(note);
    assert.deepEqual(billedBy(o), [0, 200, 300]);
    db.prepare("UPDATE credit_notes SET kind = 'return' WHERE id = ?").run(note);
  });
});

describe('the SQL twin agrees with the TypeScript one', () => {
  /*
   * `billed_lines` in `orderLines.ts` is `dispatchProgress`'s walk in SQL,
   * which the order book needs because it is paged. Two spellings of one rule
   * is the `RESULT_FAILED_SQL` exception, and it is paid for the same way: if
   * the two ever part, a row is filtered or totalled against a figure it is
   * visibly not.
   */
  test('line for line, over every shape of invoice at once', () => {
    const c = makeCustomer();
    const o = order([[100, 1], [200, 1], [300, 1], [400, 1]], c);
    invoice(o, c, [[0, 100]], false);          // by position
    invoice(o, c, [[2, 300], [3, 100]]);       // stated, and one part-billed
    const pi = makeProforma({ customerId: c, currency: 'USD', total: 1, orderId: o });
    invoice(o, c, [[1, 200]], true, { piId: pi });
    assert.deepEqual(billedBySql(o), billedBy(o));
    assert.deepEqual(billedBy(o), [100, 200, 300, 100]);
  });

  test('and billedPiecesByOrderLine is that same figure, asked of one order', () => {
    const c = makeCustomer();
    const o = order([[100, 1], [200, 1]], c);
    const a = invoice(o, c, [[0, 100]]);
    invoice(o, c, [[1, 200]]);
    assert.deepEqual([...billedPiecesByOrderLine(o)].sort(), [[0, 100], [1, 200]]);
    // ...excluding the one asking, or re-saving it would count itself.
    assert.deepEqual([...billedPiecesByOrderLine(o, a)].sort(), [[1, 200]]);
  });

  test('a charge line consumes no order line', () => {
    const c = makeCustomer();
    const o = order([[100, 1]], c);
    const inv = invoice(o, c, [[0, 100]]);
    db.prepare(
      `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, is_charge, order_line, sort_order)
       VALUES (?, 'Freight', 1, 'unit', 500, 500, 1, 0, 9)`
    ).run(inv);
    assert.deepEqual([...billedPiecesByOrderLine(o)], [[0, 100]]);
  });
});

/* ------------------------------------------------------------------ */

const line = (over: Partial<CheckedItem> = {}): CheckedItem => ({
  description: 'A thing', color: 'Natural', qty: 100, unit: 'unit', total_pcs: null,
  hsn_code: '3923', is_charge: 0, ...over,
});

/** A finished invoice, so each case fails only in the respect it names. */
const invoiceDoc = (row: Record<string, unknown>, items: CheckedItem[]): CheckedDoc => ({
  table: 'commercial_invoices',
  row: {
    date: '2026-12-01', grand_total: 1000, tax_type: 'none', is_export: 1,
    payment_terms: '30 days', bank_account: 'HDFC 50200012345678', prepared_by: 'R. Das',
    inco_terms: 'FOB', lot_no: '90/2025', shipping_details: 'MV Ever Given',
    arn_ref: 'AD1904250005855', country_of_origin: 'India', port_of_loading: 'Kolkata',
    port_of_discharge: 'Port Louis', final_destination: 'Mauritius',
    ...row,
  },
  items,
  customer: { gstin: '19AAAAA0000A1Z5' },
  company: { gstin: '19AABCD1234F1Z5', company_name: 'Demo Metals & Alloys Pvt. Ltd.' },
});

const overbilled = (d: CheckedDoc) =>
  evaluate(d).find((f) => f.key === 'ci_overbilled')?.message ?? null;

describe('billing more of a line than the order holds', () => {
  /*
   * A **warning**, which is the client's own answer: a genuine over-shipment
   * happens here — their standard clause allows (±) 10% — and refusing would
   * stop an invoice that is correct until somebody corrected the order.
   */
  const c = makeCustomer();
  const o = order([[100, 1], [200, 1]], c);

  test('says nothing within the 10% their own clause allows', () => {
    assert.equal(overbilled(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 110 })])), null);
  });

  test('warns past it, naming the line and both figures', () => {
    const msg = overbilled(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 111 })]));
    assert.ok(msg, 'expected a warning');
    assert.match(msg!, /line 1 \(111 of 100\)/);
    assert.match(msg!, /Correct the quantity, or the order/);
  });

  test('counts every invoice against the line, not just this one', () => {
    invoice(o, c, [[0, 60]]);
    // 60 already billed; 50 more takes the line to 110, inside the tolerance.
    assert.equal(overbilled(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 50 })])), null);
    // 60 more takes it to 120, past it.
    assert.match(overbilled(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 60 })]))!, /\(120 of 100\)/);
  });

  test('and never counts the invoice asking, or an unchanged save would warn about itself', () => {
    const c2 = makeCustomer();
    const o2 = order([[100, 1]], c2);
    const inv = invoice(o2, c2, [[0, 100]]);
    assert.equal(overbilled(invoiceDoc({ id: inv, order_id: o2 }, [line({ qty: 100 })])), null);
    // Read as somebody else's invoice, the same figures do warn — which is
    // what says the exclusion is doing the work.
    assert.match(overbilled(invoiceDoc({ id: 0, order_id: o2 }, [line({ qty: 100 })]))!, /\(200 of 100\)/);
  });

  test('reaches the order through the proforma where that is the only link', () => {
    const c3 = makeCustomer();
    const o3 = order([[100, 1]], c3);
    const pi = makeProforma({ customerId: c3, currency: 'USD', total: 1, orderId: o3 });
    assert.match(overbilled(invoiceDoc({ id: 0, pi_id: pi }, [line({ qty: 500 })]))!, /\(500 of 100\)/);
  });

  test('is silent on an invoice with no order behind it', () => {
    assert.equal(overbilled(invoiceDoc({ id: 0 }, [line({ qty: 999999 })])), null);
  });

  test('is silent on a charge line, which consumes no order line', () => {
    assert.equal(
      overbilled(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 999999, is_charge: 1 })])),
      null
    );
  });

  test('is silent on a line past the end of the order', () => {
    assert.equal(
      overbilled(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 999999, order_line: 7 } as Partial<CheckedItem>)])),
      null
    );
  });

  test('is silent where the order line has no piece count to be over', () => {
    const c4 = makeCustomer();
    const o4 = Number((db.prepare(
      `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
       VALUES ('SO/SPLIT-PRICEONLY', '2026-12-01', ?, 1, 'USD', 'none', 'pending') RETURNING id`
    ).get(c4) as { id: number }).id);
    db.prepare(
      `INSERT INTO order_items (order_id, description, qty, unit, unit_price, amount, is_charge, sort_order)
       VALUES (?, 'Price only', NULL, 'unit', 10, 0, 0, 0)`
    ).run(o4);
    assert.equal(overbilled(invoiceDoc({ id: 0, order_id: o4 }, [line({ qty: 999999 })])), null);
  });

  test('it is a warning and never a block', () => {
    const findings = evaluate(invoiceDoc({ id: 0, order_id: o }, [line({ qty: 999999 })]));
    assert.equal(findings.find((f) => f.key === 'ci_overbilled')!.level, 'warn');
  });
});
