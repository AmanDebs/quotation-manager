import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, incompleteError, type CheckedDoc, type CheckedItem } from '../src/services/documentChecks.js';
import { db } from '../src/db/connection.js';
import { makeCustomer, makeInvoice, makeOrder, makePayment, makeProforma } from './helpers/factory.js';

/**
 * Approval now asks two questions — may you, and is the document finished —
 * and this covers the second. The risk being managed is asymmetric: a blocking
 * rule that fires wrongly stops a shipment, while a warning that fires wrongly
 * costs a line of grey text. So most of these assert what is **not** blocked.
 */

const line = (over: Partial<CheckedItem> = {}): CheckedItem => ({
  description: 'A thing', color: 'Natural', qty: 100, unit: 'unit', total_pcs: null, hsn_code: '3923', is_charge: 0, ...over,
});

const doc = (table: CheckedDoc['table'], row: Record<string, unknown> = {}, items = [line()]): CheckedDoc => ({
  table,
  // A finished document, so each test fails only in the respect it names.
  // `bank_account` joined this list when it became a blocking rule.
  row: {
    date: '2026-09-01', grand_total: 1000, tax_type: 'none', is_export: 0,
    payment_terms: '30 days', bank_account: 'HDFC 50200012345678',
    // The quotation's own mandatory fields (2026-09-12), for the same reason.
    validity_date: '2026-09-30', delivery_terms: '4-6 weeks', prepared_by: 'R. Das',
    inco_terms: 'EX-Works', notes: 'Subject to Kolkata jurisdiction.',
    // And the proforma's (2026-09-12, the same day and the same reason).
    lead_time: '4 weeks from advance', method_of_despatch: 'By Sea', quantity_tolerance: '(±) 10%',
    hs_code: '3923', remarks: 'Subject to Kolkata jurisdiction.',
    country_of_origin: 'India', port_of_loading: 'Kolkata', port_of_discharge: 'Port Louis',
    final_destination: 'Mauritius', container_count: '1 X 40ft HQ',
    // And the invoice's (2026-09-16).
    lot_no: '90/2025', shipping_details: 'MV Ever Given, BL MEDUJB634981', arn_ref: 'AD1904250005855',
    // And the sales order's own (2026-10-07).
    spoc: 'Sanjib',
    ...row,
  },
  items,
  customer: { gstin: '19AAAAA0000A1Z5' },
  // The seller's own registration, for the reason the buyer's is here: a
  // fixture has to be a finished document, so each test fails only in the
  // respect it names.
  company: { gstin: '19AABCD1234F1Z5', company_name: 'Demo Metals & Alloys Pvt. Ltd.' },
});

const keys = (d: CheckedDoc, level?: 'block' | 'warn') =>
  evaluate(d).filter((f) => !level || f.level === level).map((f) => f.key).sort();

describe('what stops an approval', () => {
  test('a document with nothing on it', () => {
    assert.deepEqual(keys(doc('quotations', {}, []), 'block'), ['items']);
  });

  test('a blank date', () => {
    assert.ok(keys(doc('quotations', { date: '' }), 'block').includes('date'));
    assert.ok(keys(doc('quotations', { date: '   ' }), 'block').includes('date'));
  });

  test('a line with no description, named by the number the editor shows', () => {
    const d = doc('quotations', {}, [line(), line({ description: '' }), line({ description: '  ' })]);
    const found = evaluate(d).find((f) => f.key === 'description');
    // 1-based and counting every line, charges included — the editor's own
    // numbering, not the internal position rule.
    assert.equal(found?.message, 'Line 2, 3 has no description.');
  });

  test('a goods line with no colour, named by the number the editor shows; a charge is not asked', () => {
    // Every goods line names its colour on all four selling documents (2026-09-17).
    for (const table of ['quotations', 'proforma_invoices', 'orders', 'commercial_invoices'] as const) {
      const d = doc(table, table === 'orders' ? { promised_date: '2026-09-20', revised_date: '2026-09-25' } : {},
        [line({ is_charge: 1, description: 'Freight', color: '' }), line({ color: '' }), line(), line({ color: '  ' })]);
      const found = evaluate(d).find((f) => f.key === 'color');
      assert.equal(found?.level, 'block', table);
      assert.equal(found?.message, 'Line 2, 4 has no colour.', table);
    }
    assert.equal(keys(doc('credit_notes', {}, [line({ color: '' })])).includes('color'), false, 'a credit note was asked for a colour');
  });

  test('a document that is nothing but charges', () => {
    const d = doc('quotations', {}, [line({ is_charge: 1, description: 'Freight' })]);
    assert.ok(keys(d, 'block').includes('goods'));
  });

  test('a proforma or invoice with no quantity, or a zero total', () => {
    for (const table of ['proforma_invoices', 'commercial_invoices'] as const) {
      const noQty = doc(table, {}, [line({ qty: null, total_pcs: null })]);
      assert.ok(keys(noQty, 'block').includes('quantity'), table);
      assert.ok(keys(doc(table, { grand_total: 0 }), 'block').includes('total'), table);
    }
  });
});

describe('what deliberately does not stop one', () => {
  /**
   * The rule this codebase already states about itself: a quotation may carry
   * rates against no quantity at all. Blocking that would have refused every
   * price list on the day this shipped.
   */
  test('a price-only quotation, which is a documented shape', () => {
    const d = doc('quotations', {}, [line({ qty: null, total_pcs: null })]);
    assert.deepEqual(keys(d, 'block'), []);
  });

  test('a quotation with no total — it is an offer, not a demand', () => {
    assert.deepEqual(keys(doc('quotations', { grand_total: 0 }), 'block'), []);
  });

  test('a charge line needs no quantity of its own', () => {
    const d = doc('proforma_invoices', {}, [line(), line({ is_charge: 1, description: 'Freight', qty: null })]);
    assert.deepEqual(keys(d, 'block'), []);
  });

  test('a missing GSTIN warns; a missing HSN blocks the invoice by line (2026-09-17)', () => {
    const d: CheckedDoc = {
      ...doc('commercial_invoices', { tax_type: 'igst' }, [line({ hsn_code: '' }), line({ is_charge: 1, description: 'Freight', hsn_code: '' })]),
      customer: { gstin: '' },
    };
    assert.deepEqual(keys(d, 'block'), ['hsn']);
    assert.deepEqual(keys(d, 'warn'), ['gstin']);
    assert.equal(evaluate(d).find((f) => f.key === 'hsn')?.message, 'Line 1 has no HSN code.');
  });

  /**
   * The **seller's** registration, which is a different number from the buyer's
   * and was checked nowhere until 2026-10-08. The client asked for it after a
   * domestic proforma printed no GSTIN at all: the letterhead has printed one
   * since 2026-09-03 and prints nothing when the company has none, so the page
   * looked as though the feature were missing when the value was.
   */
  test('the seller’s own GSTIN warns on every domestic selling document', () => {
    for (const table of ['quotations', 'proforma_invoices', 'commercial_invoices', 'orders'] as const) {
      const d: CheckedDoc = { ...doc(table, { tax_type: 'igst' }), company: { gstin: '', company_name: 'Aglo Polymers Pvt Ltd' } };
      assert.deepEqual(keys(d, 'warn').filter((k) => k === 'company_gstin'), ['company_gstin'], table);
      // It names the entity, because a group has more than one and "the GSTIN"
      // would not say whose, and it refuses nothing.
      assert.match(evaluate(d).find((f) => f.key === 'company_gstin')!.message, /Aglo Polymers Pvt Ltd has no GSTIN in Settings/);
      assert.ok(!keys(d, 'block').includes('company_gstin'), `${table} blocked on it`);
    }
  });

  test('and never on an export document, where the number does not belong', () => {
    const d: CheckedDoc = {
      ...doc('proforma_invoices', { tax_type: 'none', is_export: 1, country_of_origin: 'India',
        port_of_loading: 'Kolkata', port_of_discharge: 'Hamburg', final_destination: 'Germany' }),
      company: { gstin: '', company_name: 'Aglo Polymers Pvt Ltd' },
    };
    assert.ok(!keys(d, 'warn').includes('company_gstin'));
  });

  test('a company that has one is not asked, and the credit note is not asked at all', () => {
    assert.ok(!keys(doc('proforma_invoices', { tax_type: 'igst' }), 'warn').includes('company_gstin'));
    const note: CheckedDoc = { ...doc('credit_notes', { tax_type: 'igst' }), company: { gstin: '', company_name: 'X' } };
    assert.ok(!keys(note, 'warn').includes('company_gstin'), 'a credit note prints no letterhead registration of its own');
  });

  test('and an export invoice says nothing about GSTIN, but still wants the HSN', () => {
    const d: CheckedDoc = {
      ...doc('commercial_invoices', { tax_type: 'none', is_export: 1, port_of_loading: 'Kolkata',
        port_of_discharge: 'Hamburg', country_of_origin: 'India' }, [line({ hsn_code: '' })]),
      customer: { gstin: '' },
    };
    assert.deepEqual(keys(d), ['hsn'], 'a zero-rated export has no GST to state, and clears customs under its HSN');
    assert.deepEqual(keys(doc('proforma_invoices', { is_export: 1 }, [line({ hsn_code: '' })])), [], 'a proforma was asked for an HSN');
  });
});

describe('the warnings each document type carries', () => {
  test('an export invoice with its customs header and terms blank blocks, and warns nothing', () => {
    // `ports`, `origin` and `payment_terms` were warnings here until
    // 2026-09-16, when every field on the invoice became a block of its own.
    const d = doc('commercial_invoices', { is_export: 1, payment_terms: '', country_of_origin: '', port_of_loading: '', port_of_discharge: '' });
    assert.deepEqual(keys(d, 'warn'), []);
    assert.deepEqual(keys(d, 'block'), ['ci_origin', 'ci_payment_terms', 'ci_port_of_discharge', 'ci_port_of_loading']);
  });

  test('a proforma refuses without a bank account', () => {
    const d = doc('proforma_invoices', { is_export: 1, bank_account: '' });
    // Promoted from a warning 2026-09-07 at the client's word: a proforma that
    // does not say which account to pay cannot do the one job it has.
    assert.deepEqual(keys(d, 'block'), ['bank']);
    assert.deepEqual(keys(d, 'warn'), []);
  });

  test('and stating one satisfies it', () => {
    const d = doc('proforma_invoices', { is_export: 1, bank_account: 'HDFC 50200012345678' });
    assert.deepEqual(keys(d, 'block'), []);
  });

  test('the commercial invoice is asked for one under its own name', () => {
    const d = doc('commercial_invoices', { bank_account: '', tax_type: 'igst' });
    assert.deepEqual(keys(d, 'block'), ['ci_bank']);
  });

  test('and a domestic invoice is not asked about ports', () => {
    const d = doc('commercial_invoices', { is_export: 0, tax_type: 'igst', port_of_loading: '', port_of_discharge: '', country_of_origin: '', arn_ref: '' });
    assert.deepEqual(keys(d), []);
  });

  test('a quotation is asked for none of it', () => {
    assert.deepEqual(keys(doc('quotations', { is_export: 1, gstin: '', container_count: '1 X 40ft HQ' })), []);
  });

});

describe('the refusal itself', () => {
  test('names the document and lists every blocking reason', () => {
    const c = makeCustomer();
    const id = makeInvoice({ customerId: c, currency: 'INR', total: 0 });
    // No items at all, and a zero total.
    const msg = incompleteError('commercial_invoices', id);
    assert.ok(msg?.startsWith('This invoice is not finished:'), msg ?? '(none)');
    assert.ok(msg?.includes('no line items'), msg ?? '');
    assert.ok(msg?.includes('total is zero'), msg ?? '');
  });

  test('is null once the document is finished, warnings notwithstanding', () => {
    const c = makeCustomer();
    const id = makeInvoice({ customerId: c, currency: 'INR', total: 500 });
    db.prepare(
      `INSERT INTO invoice_items (invoice_id, description, color, hsn_code, qty, unit, unit_price, amount, sort_order)
       VALUES (?, 'A thing', 'Natural', '3923', 10, 'unit', 50, 500, 0)`
    ).run(id);
    // The customer has no GSTIN and the line no HSN — both warnings, and the
    // invoice is domestic, so both fire. Neither may refuse the approval.
    // The header is filled, since every field on it is a block (2026-09-16).
    db.prepare(`UPDATE commercial_invoices SET tax_type = 'igst', payment_terms = '30 days', inco_terms = 'FOR',
                  method_of_despatch = 'By Road', lot_no = '90/2025', prepared_by = 'R. Das',
                  shipping_details = 'WB 23 1234', bank_account = 'HDFC 50200012345678' WHERE id = ?`).run(id);
    assert.equal(incompleteError('commercial_invoices', id), null);
  });

  test('and a document that no longer exists refuses nothing', () => {
    assert.equal(incompleteError('quotations', 999_999), null);
  });
});

/**
 * An invoice says when its goods have not passed QC, and refuses nothing.
 *
 * This was the Hard Stop from their own ERP specification and blocked
 * approval from 2026-09-10 until 2026-11-03, when the client asked for the
 * invoice to go out without one. The rule is **demoted, not deleted**: the
 * finding is still computed, still names the line and still says what to
 * record — so most of these assert what it must *not* say, a warning that
 * fires wrongly being noise that teaches people to ignore the strip.
 *
 * The group reads `keys(d, 'warn')` rather than `'block'` deliberately. Read
 * at the old level every case here would pass for the wrong reason: nothing
 * is ever blocked now, so a `!blocked(...)` assertion can no longer fail.
 *
 * The only rule in this table that reaches outside the document it is
 * checking — everything else reads the row and its lines, while this walks
 * back to the order and asks `qcBlockError` what it already tells the
 * despatch register. So these build real orders, jobs and checks rather than
 * a synthetic `CheckedDoc`.
 */
describe('an invoice reports QC rather than waiting for it', () => {
  let seq = 0;

  const product = (spec: boolean) => {
    const id = Number((db.prepare(
      "INSERT INTO products (name, unit, unit_price) VALUES (?, 'per 1000', 10) RETURNING id"
    ).get(`28mm PCO ${++seq}`) as { id: number }).id);
    if (spec) {
      db.prepare(
        `INSERT INTO product_qc_params (product_id, name, kind, unit, min_value, max_value)
         VALUES (?, 'Neck diameter', 'numeric', 'mm', 27.9, 28.1)`
      ).run(id);
    }
    return id;
  };

  /** An order whose lines are the products given, in that order. */
  const order = (productIds: (number | null)[], charge = false) => {
    const id = Number((db.prepare(
      `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status)
       VALUES (?, '2026-09-01', ?, 1, 'INR', 'igst', 'confirmed') RETURNING id`
    ).get(`SO/QC-${++seq}`, makeCustomer()) as { id: number }).id);
    productIds.forEach((pid, i) => db.prepare(
      `INSERT INTO order_items (order_id, product_id, description, qty, unit, unit_price, amount,
                                total_pcs, is_charge, sort_order)
       VALUES (?, ?, ?, 100, 'per 1000', 10, 1000, 100000, ?, ?)`
    ).run(id, pid, pid ? 'Preform' : 'Freight', charge && i === 0 ? 1 : 0, i));
    return id;
  };

  const job = (orderId: number, pos = 0) => Number((db.prepare(
    `INSERT INTO work_orders (number, order_id, order_line, qty_planned, status)
     VALUES (?, ?, ?, 100000, 'released') RETURNING id`
  ).get(`WO/QC-${++seq}`, orderId, pos) as { id: number }).id);

  /** A check whose single reading is inside the tolerance, or outside it. */
  const check = (jobId: number, reading: number) => {
    const cid = Number((db.prepare(
      "INSERT INTO qc_checks (work_order_id, date) VALUES (?, '2026-09-02') RETURNING id"
    ).get(jobId) as { id: number }).id);
    db.prepare(
      `INSERT INTO qc_results (check_id, name, kind, unit, value, min_value, max_value)
       VALUES (?, 'Neck diameter', 'numeric', 'mm', ?, 27.9, 28.1)`
    ).run(cid, reading);
    return cid;
  };

  /** The invoice as this table sees it, pointing at an order. */
  const invoiceFor = (orderId: number, lines = 1) =>
    doc('commercial_invoices', { order_id: orderId },
      Array.from({ length: lines }, () => line({ description: 'Preform' })));

  const warned = (d: CheckedDoc) => keys(d, 'warn').includes('qc');

  test('a spec-carrying line with no work order at all is reported', () => {
    assert.ok(warned(invoiceFor(order([product(true)]))));
  });

  test('and a job that has been inspected and failed is still reported', () => {
    const o = order([product(true)]);
    check(job(o), 30.5);   // outside 27.9–28.1
    assert.ok(warned(invoiceFor(o)));
  });

  test('a passing check clears it', () => {
    const o = order([product(true)]);
    check(job(o), 28.0);
    assert.ok(!warned(invoiceFor(o)));
  });

  /*
   * The whole of what the client asked for: the document goes out. Asserted
   * against `incompleteError`, which is what every route into `approved` and
   * the PDF route actually call — a `level` left at `block` fails here.
   */
  test('and it blocks nothing: submit, approve and the PDF all go through', () => {
    const o = order([product(true)]);
    const d = invoiceFor(o);
    assert.ok(!keys(d, 'block').includes('qc'), 'the QC finding is still blocking');
    assert.equal(
      evaluate(d).filter((f) => f.level === 'block').length, 0,
      'an otherwise finished invoice was refused over QC'
    );
  });

  /**
   * The sentence has to be true of what the app now does. It said *"so it
   * cannot be invoiced"*, which as a warning would describe a refusal that
   * does not happen — the clause is dropped for this context rather than
   * reworded, leaving the fact and what to do about it.
   */
  test('the warning says which line and what to record, and claims no refusal', () => {
    const o = order([product(true)]);
    const found = evaluate(invoiceFor(o)).find((f) => f.key === 'qc');
    assert.ok(found, 'no finding at all');
    assert.equal(found.level, 'warn');
    assert.match(found.message, /has not passed QC yet/);
    assert.match(found.message, /Record a passing quality check/);
    assert.doesNotMatch(found.message, /cannot be invoiced/);
  });

  /* -------------------------------------------- what is not reported at all */

  test('a product nobody has written a specification for', () => {
    assert.ok(!warned(invoiceFor(order([product(false)]))));
  });

  test('an invoice with no order behind it', () => {
    const d = doc('commercial_invoices', {}, [line()]);
    assert.ok(!warned(d), 'an invoice outside the order flow was reported');
  });

  test('a line past the end of the order, which has no counterpart to check', () => {
    const o = order([product(true)]);
    check(job(o), 28.0);
    // Two invoice lines against a one-line order: the second matches nothing,
    // and the chain skips such a line rather than reporting it.
    assert.ok(!warned(invoiceFor(o, 2)));
  });

  test('a charge line, which is a fee and not goods', () => {
    // Freight first, so the goods line sits at position 1 — the index rule
    // counts charges, and numbering after filtering would gate the wrong line.
    const o = order([null, product(true)], true);
    check(job(o, 1), 28.0);
    assert.ok(!warned(invoiceFor(o, 2)));
  });

  /**
   * The proforma is raised before anything is made, so asking it about QC
   * would report against every advance this business collects.
   */
  test('and a proforma is never asked the question at all', () => {
    const o = order([product(true)]);
    const d = doc('proforma_invoices', { order_id: o });
    assert.ok(!keys(d).includes('qc'));
  });
});

/**
 * Every field on the quotation form is mandatory (the client, 2026-09-12), and
 * each blank is named on its own so the finding reads as a list of what to
 * fill in. On the quotation only: the proforma and the invoice were not on
 * the screen the instruction was given over.
 */
/**
 * The advance has to be in before the invoice goes out, and a Super Admin can
 * say otherwise (2026-12-09).
 *
 * The **first overridable rule** in this table, so the group is as much about
 * the mechanism as about the money: that an ordinary caller is refused, that a
 * Super Admin is not, and that the finding says which of the two it is. The
 * figure itself comes from `preDispatchDue`, which `despatchLimits.test.ts`
 * already covers — so what is asserted here is the *reach*: which invoices are
 * asked at all, and who the refusal binds on.
 *
 * Most of these assert what is **not** blocked. A money rule that fires
 * wrongly stops an invoice going out, and on this book the orders it could fire
 * wrongly on are the ~615 imported ones that state no payment terms.
 */
describe('an invoice waits for the advance, and a Super Admin may approve past it', () => {
  let seq = 0;

  /** An order on the given terms, with one finished invoice billing it. */
  const billed = (terms: string, total = 10_000, opts: { viaProforma?: boolean } = {}) => {
    const c = makeCustomer(`Advance ${++seq}`);
    const orderId = makeOrder({ customerId: c, currency: 'INR', total });
    db.prepare('UPDATE orders SET payment_terms = ? WHERE id = ?').run(terms, orderId);
    // Either the invoice names the order itself, or it names only the proforma
    // and the order is reached through that proforma's own back-pointer — the
    // two arms of `orderBehind`.
    const piId = opts.viaProforma ? makeProforma({ customerId: c, currency: 'INR', total, orderId }) : null;
    const id = makeInvoice({
      customerId: c, currency: 'INR', total,
      orderId: opts.viaProforma ? null : orderId,
      piId,
      approval: 'not_submitted',
    });
    db.prepare(
      `INSERT INTO invoice_items (invoice_id, description, color, hsn_code, qty, unit, unit_price, amount, sort_order)
       VALUES (?, 'Preform', 'Natural', '3923', 100, 'unit', ?, ?, 0)`
    ).run(id, total / 100, total);
    // Every other field on an export invoice is a block of its own, so the
    // fixture fills them: each case then fails only in the respect it names.
    db.prepare(
      `UPDATE commercial_invoices SET is_export = 1, tax_type = 'none', payment_terms = ?,
         inco_terms = 'FOB Kolkata Port', method_of_despatch = 'By Sea', lot_no = '90/2025',
         prepared_by = 'Meisha', shipping_details = 'MV Ever Given', bank_account = 'HDFC 50200012345678',
         country_of_origin = 'India', port_of_loading = 'Kolkata Port', port_of_discharge = 'Nacala',
         final_destination = 'Mozambique', arn_ref = 'AD1904250005855'
       WHERE id = ?`
    ).run(terms, id);
    return { customerId: c, orderId, id };
  };

  const advanceOn = (id: number) => evaluate({
    table: 'commercial_invoices',
    row: db.prepare('SELECT * FROM commercial_invoices WHERE id = ?').get(id) as Record<string, unknown>,
    items: [],
  }).find((f) => f.key === 'ci_advance');

  const SUPER = { team_role: 'super_admin' };
  const SALES = { team_role: 'sales' };

  test('terms asking for an advance, and nothing recorded', () => {
    const { id } = billed('30% Advance and Balance against shipping documents');
    const f = advanceOn(id);
    assert.equal(f?.level, 'block');
    assert.equal(f?.override, true, 'the finding did not mark itself overridable');
    assert.ok(f?.message.includes('INR 3,000'), f?.message);
    assert.ok(f?.message.includes('nothing has been recorded'), f?.message);
  });

  test('a Super Admin is not stopped by it; everybody else is', () => {
    const { id } = billed('30% Advance and Balance against shipping documents');
    // The one person who may clear it sees no refusal at all — which is how
    // "approved by a Super Admin" is expressed, there being no second
    // mechanism to keep in step.
    assert.equal(incompleteError('commercial_invoices', id, SUPER), null);
    // Sales holds `approval: full` and is still refused, which is the whole
    // point: the override is the role, not the capability.
    const sales = incompleteError('commercial_invoices', id, SALES);
    assert.ok(sales?.includes('advance'), sales ?? '(none)');
    // And a caller with nobody to name gets the strict reading.
    assert.ok(incompleteError('commercial_invoices', id)?.includes('advance'));
  });

  test('a part-paid advance is still outstanding, and says by how much', () => {
    const { customerId, orderId, id } = billed('30% Advance and Balance against shipping documents');
    makePayment({ customerId, orderId, amount: 1_000, currency: 'INR' });
    const f = advanceOn(id);
    assert.ok(f?.message.includes('INR 1,000 has been recorded'), f?.message);
    assert.ok(f?.message.includes('INR 2,000 is still outstanding'), f?.message);
  });

  test('the advance in full clears it, for everybody', () => {
    const { customerId, orderId, id } = billed('30% Advance and Balance against shipping documents');
    makePayment({ customerId, orderId, amount: 3_000, currency: 'INR' });
    assert.equal(advanceOn(id), undefined);
    assert.equal(incompleteError('commercial_invoices', id, SALES), null);
  });

  test('a payment that rounds up to the advance in full clears it', () => {
    // `round2` is what makes this pass, not the rule's own tolerance — see the
    // note on those guards. Asserted because the rounding is real: the figure
    // the gate compares is rounded on both sides.
    const { customerId, orderId, id } = billed('30% Advance and Balance against shipping documents');
    makePayment({ customerId, orderId, amount: 2_999.999, currency: 'INR' });
    assert.equal(advanceOn(id), undefined);
  });

  test('terms naming no advance ask for nothing', () => {
    // The client's own choice among the three readings: an order genuinely
    // sold on credit, or cash against documents, has no advance to fill in —
    // and a blank term is the imported backlog, 615 orders of 616.
    for (const terms of ['30 Days Credit', '100% CAD', '30-70', '', 'Payment before dispatch']) {
      const { id } = billed(terms);
      assert.equal(advanceOn(id), undefined, `terms ${JSON.stringify(terms)} were asked for an advance`);
    }
  });

  test('an invoice with no order behind it is not asked', () => {
    const c = makeCustomer(`Advance orphan ${++seq}`);
    const id = makeInvoice({ customerId: c, currency: 'INR', total: 10_000, approval: 'not_submitted' });
    assert.equal(advanceOn(id), undefined);
  });

  test('the order is reached through the proforma when the invoice names only that', () => {
    const { id } = billed('30% Advance and Balance against shipping documents', 10_000, { viaProforma: true });
    assert.ok(advanceOn(id)?.message.includes('INR 3,000'));
  });

  test('an advance banked against the proforma counts, not only one against the order', () => {
    // `orderAdvance` reads both pools, and the proforma is where this desk
    // ordinarily banks it — so the gate must see money the order page itself
    // would report.
    const { customerId, id } = billed('30% Advance and Balance against shipping documents', 10_000, { viaProforma: true });
    const piId = Number((db.prepare('SELECT pi_id FROM commercial_invoices WHERE id = ?').get(id) as { pi_id: number }).pi_id);
    makePayment({ customerId, piId, amount: 3_000, currency: 'INR' });
    assert.equal(advanceOn(id), undefined);
  });

  test('a payment in another currency is credited to nothing, so the advance is still due', () => {
    // `sameCurrency`'s rule, inherited rather than restated: there is no rate
    // stored anywhere, and counting a dollar as a rupee would clear a gate on
    // money nothing was credited with.
    const { customerId, orderId, id } = billed('30% Advance and Balance against shipping documents');
    makePayment({ customerId, orderId, amount: 3_000, currency: 'USD' });
    assert.ok(advanceOn(id)?.message.includes('nothing has been recorded'));
  });

  test('terms settling the balance before dispatch ask for the whole order, in their own words', () => {
    // Unreachable in practice — the invoice is export-only and export terms
    // settle against shipping documents — but a domestic term typed onto an
    // export order must not print a sentence claiming the whole value was
    // asked for *up front*.
    const { id } = billed('30% Advance and Balance before Dispatch');
    const f = advanceOn(id);
    assert.ok(f?.message.includes('has not been paid for'), f?.message);
    assert.ok(f?.message.includes('INR 10,000'), f?.message);
    assert.equal(f?.message.includes('up front'), false, f?.message);
  });

  test('no other document is asked, and only an approvable one may be overridden', () => {
    // The advance is the invoice's gate alone: blocking the **proforma** would
    // be circular, that being the document sent to collect the advance.
    for (const table of ['quotations', 'proforma_invoices', 'orders', 'credit_notes'] as const) {
      assert.equal(keys(doc(table)).includes('ci_advance'), false, table);
    }
    /*
     * And the structural rail `Rule.override` names: the override *is* the
     * approval, so an overridable rule on the sales order — which has no
     * approval workflow — would be a block with no mechanism to lift it. The
     * sales order's own strip has no override reading either, so this is the
     * assertion that keeps a later rule from landing somewhere it cannot be
     * cleared.
     */
    const row = { date: '2026-09-01', grand_total: 1000, spoc: 'Sanjib', payment_terms: '30 days' };
    const overridable = evaluate({ table: 'orders', row, items: [line()] }).filter((f) => f.override);
    assert.deepEqual(overridable, [], 'an overridable rule reached a document with no approval to lift it');
  });
});

describe('the quotation mandatory fields', () => {
  const blanks: [string, string][] = [
    ['validity_date', 'validity'], ['payment_terms', 'q_payment_terms'], ['delivery_terms', 'delivery'],
    ['prepared_by', 'prepared_by'], ['inco_terms', 'inco'], ['notes', 'notes'],
  ];
  test('each blank field blocks the quotation by name', () => {
    for (const [field, key] of blanks) {
      assert.deepEqual(keys(doc('quotations', { [field]: '' }), 'block'), [key], `blank ${field}`);
    }
  });
  test('all six blank names all six, and a finished quotation names none', () => {
    const all = Object.fromEntries(blanks.map(([f]) => [f, '']));
    assert.deepEqual(keys(doc('quotations', all), 'block'), blanks.map(([, k]) => k).sort());
    assert.deepEqual(keys(doc('quotations'), 'block'), []);
  });
  test('containers on an export quotation only', () => {
    assert.deepEqual(keys(doc('quotations', { is_export: 1, container_count: '' }), 'block'), ['containers']);
    assert.deepEqual(keys(doc('quotations', { is_export: 1, container_count: '2 X 40ft HQ' }), 'block'), []);
    assert.deepEqual(keys(doc('quotations', { is_export: 0, container_count: '' }), 'block'), [], 'a domestic quotation was asked for containers');
  });

  test('the proforma and the invoice are not held to the quotation keys', () => {
    for (const table of ['proforma_invoices', 'commercial_invoices'] as const) {
      const d = doc(table, { delivery_terms: '', notes: '' });
      assert.deepEqual(keys(d, 'block'), [], table);
    }
  });
});

/**
 * And the proforma's (the client, 2026-09-12): everything on the form but the
 * buyer's PO, the consignee and the two notify parties.
 */
describe('the proforma mandatory fields', () => {
  const always: [string, string][] = [
    ['validity_date', 'pi_validity'], ['lead_time', 'pi_lead_time'], ['payment_terms', 'pi_payment_terms'],
    ['inco_terms', 'pi_inco'], ['method_of_despatch', 'pi_method'], ['quantity_tolerance', 'pi_tolerance'],
    ['hs_code', 'pi_hs_code'], ['prepared_by', 'pi_prepared_by'], ['remarks', 'pi_remarks'],
  ];
  const exportOnly: [string, string][] = [
    ['country_of_origin', 'pi_origin'], ['port_of_loading', 'pi_port_of_loading'],
    ['port_of_discharge', 'pi_port_of_discharge'], ['final_destination', 'pi_final_destination'],
    ['container_count', 'pi_containers'],
  ];
  test('each blank field blocks the proforma by name, on either type', () => {
    for (const [field, key] of always) {
      assert.deepEqual(keys(doc('proforma_invoices', { [field]: '' }), 'block'), [key], `blank ${field}`);
      assert.deepEqual(keys(doc('proforma_invoices', { is_export: 1, [field]: '' }), 'block'), [key], `blank ${field} on an export`);
    }
  });
  test('the customs fields on an export only', () => {
    for (const [field, key] of exportOnly) {
      assert.deepEqual(keys(doc('proforma_invoices', { is_export: 1, [field]: '' }), 'block'), [key], `blank ${field}`);
      assert.deepEqual(keys(doc('proforma_invoices', { is_export: 0, tax_type: 'igst', [field]: '' }), 'block'), [], `a domestic proforma was asked for ${field}`);
    }
  });
  test('the four exemptions block nothing', () => {
    const d = doc('proforma_invoices', { is_export: 1, po_number: '', po_date: '', consignee: '', notify_party: '', notify_party_2: '' });
    assert.deepEqual(keys(d, 'block'), []);
  });
  test('the invoice is not held to them', () => {
    const all = Object.fromEntries([...always, ...exportOnly].map(([f]) => [f, '']));
    // It has blocks of its own on some of the same columns; none carries a proforma key.
    assert.ok(keys(doc('commercial_invoices', { is_export: 1, ...all }), 'block').every((k) => !k.startsWith('pi_')));
  });
});

/**
 * And the invoice's (the client, 2026-09-16: *"make all fields mandatory"*):
 * everything on the form but the due date (blank means *on arrival*), the
 * consignee and the two notify parties (the proforma's own exemptions), and
 * the packing list's fields, which are another document's.
 */
describe('the commercial invoice mandatory fields', () => {
  const always: [string, string][] = [
    ['payment_terms', 'ci_payment_terms'], ['inco_terms', 'ci_inco'], ['method_of_despatch', 'ci_method'],
    ['lot_no', 'ci_lot_no'], ['prepared_by', 'ci_prepared_by'], ['shipping_details', 'ci_shipping'],
    ['bank_account', 'ci_bank'],
  ];
  const exportOnly: [string, string][] = [
    ['country_of_origin', 'ci_origin'], ['port_of_loading', 'ci_port_of_loading'],
    ['port_of_discharge', 'ci_port_of_discharge'], ['final_destination', 'ci_final_destination'],
    ['arn_ref', 'ci_arn'],
  ];
  test('a finished invoice blocks nothing', () => {
    assert.deepEqual(keys(doc('commercial_invoices', { is_export: 1 }), 'block'), []);
    assert.deepEqual(keys(doc('commercial_invoices', { is_export: 0, tax_type: 'igst' }), 'block'), []);
  });
  test('each blank field blocks the invoice by name, on either type', () => {
    for (const [field, key] of always) {
      assert.deepEqual(keys(doc('commercial_invoices', { is_export: 1, [field]: '' }), 'block'), [key], `blank ${field}`);
      assert.deepEqual(keys(doc('commercial_invoices', { is_export: 0, tax_type: 'igst', [field]: '' }), 'block'), [key], `blank ${field} on a domestic`);
    }
  });
  test('the customs fields and the ARN on an export only', () => {
    for (const [field, key] of exportOnly) {
      assert.deepEqual(keys(doc('commercial_invoices', { is_export: 1, [field]: '' }), 'block'), [key], `blank ${field}`);
      assert.deepEqual(keys(doc('commercial_invoices', { is_export: 0, tax_type: 'igst', [field]: '' }), 'block'), [], `a domestic invoice was asked for ${field}`);
    }
  });
  test('the exemptions block nothing', () => {
    const d = doc('commercial_invoices', { is_export: 1, due_date: '', consignee: '', notify_party: '', notify_party_2: '', remarks: '' });
    assert.deepEqual(keys(d, 'block'), []);
  });
  test('the proforma and the quotation are not held to them', () => {
    const all = Object.fromEntries([...always, ...exportOnly].map(([f]) => [f, '']));
    assert.ok(keys(doc('proforma_invoices', { is_export: 1, ...all }), 'block').every((k) => !k.startsWith('ci_')));
    assert.ok(keys(doc('quotations', { is_export: 1, ...all }), 'block').every((k) => !k.startsWith('ci_')));
  });
});

describe('an export packing list names its container', () => {
  function finishedExport(): number {
    const c = makeCustomer();
    const id = makeInvoice({ customerId: c, currency: 'USD', total: 500 });
    db.prepare(`UPDATE commercial_invoices SET is_export = 1, payment_terms = '30% advance', inco_terms = 'CIF', method_of_despatch = 'By Sea',
                  lot_no = '90/2025', prepared_by = 'R. Das', shipping_details = 'Maersk', bank_account = 'AXIS', country_of_origin = 'India',
                  port_of_loading = 'Nhava Sheva', port_of_discharge = 'Nacala', final_destination = 'Mozambique', arn_ref = 'AD1' WHERE id = ?`).run(id);
    db.prepare(`INSERT INTO invoice_items (invoice_id, description, color, hsn_code, qty, unit, unit_price, amount, sort_order)
                VALUES (?, 'Preform', 'Natural', '3923', 10, 'per 1000', 50, 500, 0)`).run(id);
    return id;
  }
  const list = (invId: number, container: string) => db.prepare(
    `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, container_no) VALUES (?, '2026-09-20', ?, 1, 1, ?)`
  ).run(`PL-${invId}`, invId, container);
  test('an invoice with no list yet is not asked', () => {
    assert.equal(incompleteError('commercial_invoices', finishedExport()), null);
  });
  test('a list with no container blocks the invoice', () => {
    const id = finishedExport();
    list(id, '  ');
    assert.equal(incompleteError('commercial_invoices', id), 'This invoice is not finished: The packing list has no container number.');
  });
  test('a container clears it', () => {
    const id = finishedExport();
    list(id, 'MSKU1234567');
    assert.equal(incompleteError('commercial_invoices', id), null);
  });
  test('a domestic invoice is not asked', () => {
    const id = finishedExport();
    db.prepare("UPDATE commercial_invoices SET is_export = 0, tax_type = 'igst' WHERE id = ?").run(id);
    list(id, '');
    assert.ok(!(incompleteError('commercial_invoices', id) ?? '').includes('container'));
  });
  /*
   * An invoice has a list per container since 2026-12-01, so the rule is
   * asked of each — and it names the ones that are blank, which with three
   * containers is the difference between a finding somebody can act on and
   * one that says *the packing list* about three of them. The Line 2, 4 shape
   * the colour rule already uses.
   */
  const named = (invId: number, number: string, container: string) => db.prepare(
    `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, container_no) VALUES (?, '2026-12-01', ?, 1, 1, ?)`
  ).run(number, invId, container);
  test('every container is asked, and the blank ones are named', () => {
    const id = finishedExport();
    named(id, 'PL/MC/001', 'BOX1');
    named(id, 'PL/MC/002', '');
    named(id, 'PL/MC/003', '   ');
    assert.equal(
      incompleteError('commercial_invoices', id),
      'This invoice is not finished: Packing list PL/MC/002, PL/MC/003 have no container number.',
    );
  });
  test('one of several is named on its own, in the singular', () => {
    const id = finishedExport();
    named(id, 'PL/MC/004', 'BOX1');
    named(id, 'PL/MC/005', '');
    assert.equal(
      incompleteError('commercial_invoices', id),
      'This invoice is not finished: Packing list PL/MC/005 has no container number.',
    );
  });
  test('and every container stating one clears it', () => {
    const id = finishedExport();
    named(id, 'PL/MC/006', 'BOX1');
    named(id, 'PL/MC/007', 'BOX2');
    assert.equal(incompleteError('commercial_invoices', id), null);
  });
});

describe('the sales order mandatory fields', () => {
  const finished = { promised_date: '2026-09-20', revised_date: '2026-09-25' };
  const always: [string, string][] = [
    ['payment_terms', 'so_payment_terms'],
    // Asked for 2026-10-07, in the same breath as the dropdown that offers the
    // six names the desk uses: a blank SPOC is an order nobody is answerable
    // for, and the book and all three Reports pivots are read by that column.
    ['spoc', 'so_spoc'],
  ];
  const exportOnly: [string, string][] = [
    ['inco_terms', 'so_inco'], ['container_count', 'so_containers'], ['port_of_discharge', 'so_port'],
  ];
  test('a finished order blocks nothing, and the four exemptions are not asked', () => {
    // SPOC left this list on 2026-10-07 — it is a block now, asserted above.
    assert.deepEqual(keys(doc('orders', { ...finished, po_number: '', po_date: '', remarks: '', order_through: '' }), 'block'), []);
    assert.deepEqual(keys(doc('orders', { ...finished, is_export: 1 }), 'block'), []);
  });
  test('each blank field blocks the order by name, on either type', () => {
    for (const [field, key] of always) {
      assert.deepEqual(keys(doc('orders', { ...finished, [field]: '' }), 'block'), [key], `blank ${field}`);
      assert.deepEqual(keys(doc('orders', { ...finished, is_export: 1, [field]: '' }), 'block'), [key], `blank ${field} on an export`);
    }
  });
  /**
   * Both production dates came off the list on 2026-09-24 at the client's
   * word. They were asked because the Reports page keys on them, which is a
   * reason to want them filled in rather than to refuse the document: an
   * order is booked when the buyer commits, and the plant's date is often set
   * afterwards. Asserted rather than left to the absence of a case, so
   * putting either back is a decision somebody makes on purpose.
   */
  test('neither production date is asked for any more', () => {
    for (const field of ['promised_date', 'revised_date']) {
      assert.deepEqual(keys(doc('orders', { ...finished, [field]: '' }), 'block'), [], `blank ${field}`);
      assert.deepEqual(keys(doc('orders', { ...finished, is_export: 1, [field]: '' }), 'block'), [], `blank ${field} on an export`);
    }
    // Neither, on an order that states nothing about production at all.
    assert.deepEqual(keys(doc('orders', { promised_date: '', revised_date: '', payment_terms: '30 days' }), 'block'), []);
  });

  test('the shipping fields on an export only', () => {
    for (const [field, key] of exportOnly) {
      assert.deepEqual(keys(doc('orders', { ...finished, is_export: 1, [field]: '' }), 'block'), [key], `blank ${field}`);
      assert.deepEqual(keys(doc('orders', { ...finished, is_export: 0, tax_type: 'igst', [field]: '' }), 'block'), [], `a domestic order was asked for ${field}`);
    }
  });
  test('the shared rules apply too: no lines, a line with no quantity, a zero total', () => {
    assert.deepEqual(keys(doc('orders', finished, []), 'block'), ['items']);
    assert.deepEqual(keys(doc('orders', finished, [line({ qty: null })]), 'block'), ['quantity']);
    assert.deepEqual(keys(doc('orders', { ...finished, grand_total: 0 }), 'block'), ['total']);
  });
  test('the other documents are not held to the order fields', () => {
    const all = Object.fromEntries([...always, ...exportOnly].map(([f]) => [f, '']));
    assert.ok(keys(doc('commercial_invoices', { is_export: 1, ...all }), 'block').every((k) => !k.startsWith('so_')));
    assert.deepEqual(keys(doc('quotations', { ...all, inco_terms: 'FOB', payment_terms: '30 days' }), 'block'), []);
  });
  test('incompleteError names the order in its own words', () => {
    const c = makeCustomer();
    const id = Number((db.prepare(
      `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status, grand_total)
       VALUES ('SO/CHK-1', '2026-09-01', ?, 1, 'INR', 'igst', 'pending', 100) RETURNING id`
    ).get(c) as { id: number }).id);
    db.prepare("INSERT INTO order_items (order_id, description, color, qty, unit, unit_price, amount, sort_order) VALUES (?, 'Cap', 'Natural', 10, 'unit', 10, 100, 0)").run(id);
    const err = incompleteError('orders', id);
    assert.ok(err && err.startsWith('This sales order is not finished:'), err ?? 'no error');
    // Both order-scope blocks, named through the real row rather than the
    // fixture — which is what proves the column names match the schema.
    assert.ok(err!.includes('Payment Terms is blank.'), err!);
    assert.ok(err!.includes('Handled By (SPOC) is blank.'), err!);
    db.prepare("UPDATE orders SET payment_terms = '30 days' WHERE id = ?").run(id);
    assert.ok((incompleteError('orders', id) ?? '').includes('Handled By (SPOC)'), 'SPOC still blocks on its own');
    db.prepare("UPDATE orders SET spoc = 'Rumela' WHERE id = ?").run(id);
    assert.equal(incompleteError('orders', id), null);
  });
});
