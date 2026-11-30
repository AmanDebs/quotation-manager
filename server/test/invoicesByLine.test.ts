import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { invoicesByLine } from '../src/services/documentChain.js';
import { makeCustomer, makeInvoice, makeProforma } from './helpers/factory.js';

/**
 * Which commercial invoices bill each line of an order.
 *
 * Written for the Quality queue's **Invoice** column (2026-11-30, the client:
 * *"Also add a column for commercial invoice number"*), and shared rather
 * than inlined because it is the chain's own two rules — which order an
 * invoice bills, and which line of it — and a second copy of either is how
 * two screens come to name different invoices against one line.
 *
 * The cases are deliberately the same set `billed` is held to in
 * `orderLinesBilled.test.ts`: both read the same walk, so if one of them ever
 * stops agreeing with the other, one of these two files says which.
 */
describe('invoicesByLine: which invoices bill each line', () => {
  const cust = makeCustomer();
  const order = (n: string) => Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
     VALUES (?, '2026-09-01', ?, 1, 'USD', 'none', 'pending') RETURNING id`
  ).get(n, cust) as { id: number }).id);
  const invLine = (inv: number, pos: number) => db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, is_charge, sort_order)
     VALUES (?, ?, 1, 'unit', 1, 1, 0, ?)`
  ).run(inv, `Line ${pos}`, pos);
  const numbersAt = (orderId: number, line: number) =>
    (invoicesByLine([orderId]).get(`${orderId}:${line}`) ?? []).map((i) => i.number);

  test('an invoice naming the order bills it, line for line by position', () => {
    const o = order('SO/INVLINE-POS');
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    const num = String((db.prepare('SELECT number FROM commercial_invoices WHERE id = ?').get(i) as { number: string }).number);
    invLine(i, 0); invLine(i, 1);
    assert.deepEqual(numbersAt(o, 0), [num]);
    assert.deepEqual(numbersAt(o, 1), [num]);
    assert.deepEqual(numbersAt(o, 2), [], 'the invoice has no line 2');
  });

  test('an invoice reached only through its proforma counts too', () => {
    const o = order('SO/INVLINE-PI');
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    // order_id deliberately null: the back-pointer is the only way in.
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, piId: pi, orderId: null });
    const num = String((db.prepare('SELECT number FROM commercial_invoices WHERE id = ?').get(i) as { number: string }).number);
    invLine(i, 0);
    assert.deepEqual(numbersAt(o, 0), [num]);
  });

  /*
   * The case that decides UNION over COALESCE, and the reason `billed` kept
   * the same shape: the figure this walk replaced matched an invoice by
   * `order_id = o.id` **OR** through the proforma, so an invoice whose two
   * links disagree really does belong to both orders.
   */
  test('an invoice whose own link and its proforma disagree counts for both', () => {
    const a = order('SO/INVLINE-BOTH-A');
    const b = order('SO/INVLINE-BOTH-B');
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1, orderId: b });
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, piId: pi, orderId: a });
    const num = String((db.prepare('SELECT number FROM commercial_invoices WHERE id = ?').get(i) as { number: string }).number);
    invLine(i, 0);
    assert.deepEqual(numbersAt(a, 0), [num], 'its own order_id');
    assert.deepEqual(numbersAt(b, 0), [num], "and its proforma's");
  });

  /*
   * An invoice linked both ways to the *same* order — the ordinary shape once
   * a proforma has been booked. Both arms match, and UNION (not UNION ALL) is
   * what stops the number being listed twice against one line.
   */
  test('an invoice linked both ways to one order is listed once', () => {
    const o = order('SO/INVLINE-SAME');
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, piId: pi, orderId: o });
    invLine(i, 0);
    assert.equal(numbersAt(o, 0).length, 1);
  });

  test('a line billed across two invoices names both', () => {
    const o = order('SO/INVLINE-TWO');
    const nums: string[] = [];
    for (let k = 0; k < 2; k++) {
      const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
      nums.push(String((db.prepare('SELECT number FROM commercial_invoices WHERE id = ?').get(i) as { number: string }).number));
      invLine(i, 0);
    }
    assert.deepEqual(numbersAt(o, 0).sort(), nums.sort());
  });

  /*
   * Positions count charge lines on the invoice side too — an invoice whose
   * second line is freight has its third line at position 2, which is the
   * order line it bills. The chain's index rule, and the thing a `WHERE
   * is_charge = 0` here would quietly break.
   */
  test('a charge line on the invoice keeps its slot', () => {
    const o = order('SO/INVLINE-CHARGE');
    const i = makeInvoice({ customerId: cust, currency: 'USD', total: 1, orderId: o });
    const num = String((db.prepare('SELECT number FROM commercial_invoices WHERE id = ?').get(i) as { number: string }).number);
    invLine(i, 0);
    db.prepare(
      `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, is_charge, sort_order)
       VALUES (?, 'Freight', 1, 'unit', 1, 1, 1, 1)`
    ).run(i);
    invLine(i, 2);
    assert.deepEqual(numbersAt(o, 2), [num], 'the goods line after the charge is still at 2');
  });

  test('an order nothing is invoiced against has no entry at all', () => {
    const o = order('SO/INVLINE-NONE');
    assert.deepEqual(numbersAt(o, 0), []);
  });

  test('asked about nothing, it asks the database nothing', () => {
    assert.equal(invoicesByLine([]).size, 0);
  });
});
