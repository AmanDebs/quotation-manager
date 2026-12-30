import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  plannedReport, unscheduledReport, unscheduledOrders, scheduledOrders, dispatchReport, dueReport, monthsBetween,
  dueColour, daysBetween, addDaysIso, bookReport, dueFacet, DUE_FILTERABLE,
  type ReportFilter, type BookDoc,
} from '../src/services/reports.js';
import { readColumnFilters } from '../src/services/columnFilters.js';
import { fiscalYearRange } from '../src/services/numbering.js';
import { scopeClause } from '../src/middleware/scope.js';
import type { AuthedRequest } from '../src/middleware/auth.js';
import { makeCustomer, makeUser, makeInvoice, makeProforma, makePayment } from './helpers/factory.js';
import { round2 } from '../src/services/totals.js';

/**
 * The Reports page's four sheets. Most cases are about what each one leaves
 * out, since a pivot that quietly includes the wrong document reads as fact.
 */

const ALL: ReportFilter = { scope: { sql: '', params: [] }, companyId: 0 };
let seq = 0;

function order(customerId: number, o: Partial<{ status: string; revised: string; scheduled: string; promised: string; company: number; isExport: number }> = {}): number {
  return Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status, revised_date, scheduled_date, promised_date, is_export)
     VALUES (?, '2026-09-01', ?, ?, 'USD', 'none', ?, ?, ?, ?, ?) RETURNING id`
  ).get(`SO/R-${++seq}`, customerId, o.company ?? 1, o.status ?? 'pending', o.revised ?? '', o.scheduled ?? '', o.promised ?? '', o.isExport ?? 0) as { id: number }).id);
}

/** The commercial invoice's own side of the book; the column defaults to 0. */
const setExport = (id: number, flag: number) =>
  db.prepare('UPDATE commercial_invoices SET is_export = ? WHERE id = ?').run(flag, id);

function pi(customerId: number, o: Partial<{ status: string; orderId: number | null; validity: string; total: number; currency: string; spoc: string; company: number; isExport: number }> = {}): number {
  return Number((db.prepare(
    `INSERT INTO proforma_invoices (number, date, customer_id, company_id, currency, order_id, grand_total, status, validity_date, prepared_by, is_export)
     VALUES (?, '2026-09-01', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).get(`PI/R-${++seq}`, customerId, o.company ?? 1, o.currency ?? 'USD', o.orderId ?? null, o.total ?? 1000,
    o.status ?? 'sent', o.validity ?? '', o.spoc ?? 'Meisha', o.isExport ?? 0) as { id: number }).id);
}

const rowsOf = (p: ReturnType<typeof plannedReport>, customerId: number) => p.rows.filter((r) => r.customer_id === customerId);

describe('planned for production', () => {
  test('the revised date wins, then scheduled, then promised; all blank is left out', () => {
    const c = makeCustomer();
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-20', scheduled: '2026-09-10', promised: '2026-09-01' }), total: 100 });
    pi(c, { status: 'in_production', orderId: order(c, { scheduled: '2026-09-12', promised: '2026-09-01' }), total: 200 });
    pi(c, { status: 'in_production', orderId: order(c, { promised: '2026-09-15' }), total: 300 });
    pi(c, { status: 'in_production', orderId: order(c), total: 400 });
    const [row] = rowsOf(plannedReport(ALL), c);
    assert.deepEqual(row.cells, { '2026-09-20': 100, '2026-09-12': 200, '2026-09-15': 300 });
    assert.equal(row.total, 600);
  });

  test('a finished or cancelled order, an unbooked proforma and a cancelled one are left out', () => {
    const c = makeCustomer();
    pi(c, { status: 'in_production', orderId: order(c, { status: 'completed', revised: '2026-09-20' }) });
    pi(c, { status: 'in_production', orderId: order(c, { status: 'cancelled', revised: '2026-09-20' }) });
    pi(c, { status: 'order_confirmed' });
    pi(c, { status: 'cancelled', orderId: order(c, { revised: '2026-09-20' }) });
    assert.equal(rowsOf(plannedReport(ALL), c).length, 0);
  });

  test('one row per customer, SPOC and currency; totals are per currency, never one figure', () => {
    const c = makeCustomer('Zed');
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-20' }), total: 100, spoc: 'Meisha' });
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-20' }), total: 50, spoc: 'Meisha' });
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-25' }), total: 70, spoc: 'Ashwin' });
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-20' }), total: 9, spoc: 'Meisha', currency: 'INR' });
    const p = plannedReport(ALL);
    const rows = rowsOf(p, c);
    assert.deepEqual(rows.map((r) => [r.spoc, r.currency, r.total, r.count]), [['Ashwin', 'USD', 70, 1], ['Meisha', 'INR', 9, 1], ['Meisha', 'USD', 150, 2]]);
    assert.equal(rows[2].counts['2026-09-20'], 2);
    const usd = p.totals.find((t) => t.currency === 'USD')!;
    const inr = p.totals.find((t) => t.currency === 'INR')!;
    assert.ok(usd.cells['2026-09-20'] >= 150 && inr.cells['2026-09-20'] >= 9);
    assert.ok(p.columns.includes('2026-09-20') && p.columns.includes('2026-09-25'));
  });

  test('the company filter and Sales scoping narrow it', () => {
    const owner = makeUser('sales');
    const mine = makeCustomer('Mine', owner);
    const theirs = makeCustomer('Theirs');
    pi(mine, { status: 'in_production', orderId: order(mine, { revised: '2026-10-01' }) });
    pi(theirs, { status: 'in_production', orderId: order(theirs, { revised: '2026-10-01' }) });
    const second = Number((db.prepare("INSERT INTO companies (company_name) VALUES ('Second Co') RETURNING id").get() as { id: number }).id);
    pi(mine, { status: 'in_production', orderId: order(mine, { revised: '2026-10-02', company: second }), company: second });
    const req = { user: { id: owner, team_role: 'sales' } } as unknown as AuthedRequest;
    const scoped = plannedReport({ scope: scopeClause(req, 'p.customer_id'), companyId: 0 });
    assert.equal(rowsOf(scoped, theirs).length, 0);
    assert.equal(rowsOf(scoped, mine).length, 1);
    const one = plannedReport({ scope: { sql: '', params: [] }, companyId: second });
    assert.deepEqual(rowsOf(one, mine)[0].cells, { '2026-10-02': 1000 });
  });
});

describe('yet to be scheduled', () => {
  test('sent is pending; confirmed, advance received, and booked with no date are confirmed', () => {
    const c = makeCustomer();
    pi(c, { status: 'sent', total: 1 });
    pi(c, { status: 'order_confirmed', total: 10 });
    pi(c, { status: 'advance_received', total: 100 });
    pi(c, { status: 'in_production', total: 1000 });                                  // booked by hand, no order
    pi(c, { status: 'in_production', orderId: order(c), total: 10000 });               // booked, order has no date
    const [row] = rowsOf(unscheduledReport(ALL), c);
    assert.deepEqual(row.cells, { pending: 1, confirmed: 11110 });
    assert.deepEqual(unscheduledReport(ALL).columns, ['pending', 'confirmed']);
  });

  test('a lapsed offer, a draft and a cancellation are nobody`s pending work', () => {
    const c = makeCustomer();
    pi(c, { status: 'sent', validity: '2020-01-01' });
    pi(c, { status: 'draft' });
    pi(c, { status: 'cancelled' });
    assert.equal(rowsOf(unscheduledReport(ALL), c).length, 0);
  });

  /*
   * The rows behind *Planned for production*, so a date can be corrected from
   * the sheet that shows it (2026-12-30). The group is mostly about the two
   * lists partitioning one set, and about which fact each row says answered —
   * a planner overriding the floor's plan must be able to see that they are.
   */
  test('lists one row per order with the date the sheet has it under', () => {
    const c = makeCustomer();
    const o = order(c, { revised: '2026-09-20' });
    pi(c, { status: 'in_production', orderId: o, total: 1 });
    const got = scheduledOrders(ALL).filter((r) => r.customer_id === c);
    assert.equal(got.length, 1);
    assert.equal(got[0].order_id, o);
    assert.equal(got[0].planned, '2026-09-20');
    assert.equal(got[0].date_source, 'revised');
  });

  test('the two lists partition the booked proformas exactly', () => {
    const c = makeCustomer();
    const dated = order(c, { revised: '2026-09-20' });
    const undated = order(c);
    pi(c, { status: 'in_production', orderId: dated, total: 1 });
    pi(c, { status: 'in_production', orderId: undated, total: 10 });
    // Closed, so on neither list however it is dated.
    pi(c, { status: 'in_production', orderId: order(c, { status: 'completed', revised: '2026-09-20' }), total: 100 });
    const mine = (rows: { customer_id: number; order_id: number }[]) =>
      rows.filter((r) => r.customer_id === c).map((r) => r.order_id).sort();
    assert.deepEqual(mine(scheduledOrders(ALL)), [dated]);
    assert.deepEqual(mine(unscheduledOrders(ALL)), [undated]);
  });

  test('each row says which fact gave it its date', () => {
    const c = makeCustomer();
    const r = order(c, { revised: '2026-09-20', scheduled: '2026-09-10', promised: '2026-09-05' });
    const sc = order(c, { scheduled: '2026-09-11' });
    const pr = order(c, { promised: '2026-09-12' });
    for (const o of [r, sc, pr]) pi(c, { status: 'in_production', orderId: o, total: 1 });
    const by = new Map(scheduledOrders(ALL).filter((x) => x.customer_id === c)
      .map((x) => [x.order_id, [x.planned, x.date_source]]));
    assert.deepEqual(by.get(r), ['2026-09-20', 'revised'], 'the revised date wins, and says so');
    assert.deepEqual(by.get(sc), ['2026-09-11', 'scheduled']);
    assert.deepEqual(by.get(pr), ['2026-09-12', 'promised']);
  });

  test("an order dated only by the floor is marked as the plant's plan", () => {
    const c = makeCustomer();
    const o = order(c);
    db.prepare(
      `INSERT INTO work_orders (number, order_id, order_line, qty_planned, status, planned_end)
       VALUES (?, ?, 0, 100, 'released', '2026-10-05')`
    ).run(`WO/R-${Date.now()}`, o);
    pi(c, { status: 'in_production', orderId: o, total: 1 });
    const got = scheduledOrders(ALL).filter((x) => x.customer_id === c);
    assert.deepEqual(got.map((x) => [x.planned, x.date_source]), [['2026-10-05', 'jobs']],
      'nothing on the order says a date, so the sheet is reading the jobs');
  });

  test('a cancelled proforma and a closed order are on neither list', () => {
    const c = makeCustomer();
    pi(c, { status: 'cancelled', orderId: order(c, { revised: '2026-09-20' }), total: 1 });
    pi(c, { status: 'in_production', orderId: order(c, { status: 'cancelled', revised: '2026-09-20' }), total: 1 });
    assert.deepEqual(scheduledOrders(ALL).filter((r) => r.customer_id === c), []);
  });

  test('the list is scoped and filtered exactly as the sheet is', () => {
    const c = makeCustomer();
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-20', company: 1 }), total: 1 });
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-21', company: 2 }), total: 1, company: 2 });
    const one = scheduledOrders({ ...ALL, companyId: 1 }).filter((r) => r.customer_id === c);
    const two = scheduledOrders({ ...ALL, companyId: 2 }).filter((r) => r.customer_id === c);
    assert.deepEqual([one.length, two.length], [1, 1], 'each company sees its own');
    assert.equal(one[0].planned, '2026-09-20');
  });

  test('over booked proformas the two sheets are exact complements', () => {
    const c = makeCustomer();
    pi(c, { status: 'in_production', orderId: order(c, { revised: '2026-09-20' }), total: 1 });   // planned
    pi(c, { status: 'in_production', orderId: order(c), total: 10 });                            // yet to be scheduled
    pi(c, { status: 'in_production', orderId: order(c, { status: 'completed', revised: '2026-09-20' }), total: 100 }); // neither
    const planned = rowsOf(plannedReport(ALL), c);
    const yet = rowsOf(unscheduledReport(ALL), c);
    assert.equal(planned[0].total, 1);
    assert.equal(yet[0].total, 10);
  });
});

describe('dispatch by month', () => {
  test('buckets invoices by their month, every month in the range being a column', () => {
    const c = makeCustomer();
    makeInvoice({ customerId: c, currency: 'USD', total: 100, date: '2026-04-15' });
    makeInvoice({ customerId: c, currency: 'USD', total: 50, date: '2026-04-30' });
    makeInvoice({ customerId: c, currency: 'USD', total: 7, date: '2026-06-01' });
    makeInvoice({ customerId: c, currency: 'USD', total: 999, date: '2026-07-01' });   // past `to`
    makeInvoice({ customerId: c, currency: 'USD', total: 999, date: '2026-03-31' });   // before `from`
    const p = dispatchReport(ALL, '2026-04-01', '2026-06-30');
    assert.deepEqual(p.columns, ['2026-04', '2026-05', '2026-06']);
    const [row] = rowsOf(p, c);
    assert.deepEqual(row.cells, { '2026-04': 150, '2026-06': 7 });
    assert.equal(row.total, 157);
  });

  test('months and the fiscal year', () => {
    assert.deepEqual(monthsBetween('2025-11-05', '2026-02-01'), ['2025-11', '2025-12', '2026-01', '2026-02']);
    assert.deepEqual(monthsBetween('2026-04-01', '2026-04-01'), ['2026-04']);
    assert.deepEqual(fiscalYearRange('2026-02-10'), { from: '2025-04-01', to: '2026-03-31' });
    assert.deepEqual(fiscalYearRange('2026-04-01'), { from: '2026-04-01', to: '2027-03-31' });
  });
});

describe('due', () => {
  test('the colours and the arithmetic', () => {
    assert.equal(dueColour(-1), 'red');
    assert.equal(dueColour(0), 'yellow');
    assert.equal(dueColour(7), 'yellow');
    assert.equal(dueColour(8), 'green');
    assert.equal(dueColour(14), 'green');
    assert.equal(dueColour(15), null);
    assert.equal(daysBetween('2026-09-28', '2026-10-02'), 4);
    assert.equal(daysBetween('2026-09-15', '2026-09-10'), -5);
    assert.equal(addDaysIso('2026-09-30', 14), '2026-10-14');
  });

  const setDue = (id: number, due: string) => db.prepare('UPDATE commercial_invoices SET due_date = ? WHERE id = ?').run(due, id);

  /**
   * One buyer's rows. Flat since 2026-12-04 (*"I need customer wise in line"*),
   * so the sheet is read by filtering the rows rather than by finding a group
   * — and these carry the undated invoices too, which sort last.
   */
  const rowsFor = (c: number, today = '2026-09-15', cols?: Parameters<typeof dueReport>[3]) =>
    dueReport(ALL, today, 14, cols).rows.filter((r) => r.customer_id === c);
  const sum = (rows: { grand_total: number; collected: number; balance_due: number }[], pick: 'grand_total' | 'collected' | 'balance_due') =>
    round2(rows.reduce((n, r) => n + r[pick], 0));

  test('inside the window or overdue is listed and coloured; beyond it, or settled, is not', () => {
    const c = makeCustomer('Due Co');
    const today = '2026-09-15';
    const overdue = makeInvoice({ customerId: c, currency: 'USD', total: 100 }); setDue(overdue, '2026-09-10');
    const soon = makeInvoice({ customerId: c, currency: 'USD', total: 200 }); setDue(soon, '2026-09-22');
    const later = makeInvoice({ customerId: c, currency: 'USD', total: 300 }); setDue(later, '2026-09-29');
    const beyond = makeInvoice({ customerId: c, currency: 'USD', total: 400 }); setDue(beyond, '2026-09-30');
    const paid = makeInvoice({ customerId: c, currency: 'USD', total: 500 }); setDue(paid, '2026-09-10');
    makePayment({ customerId: c, amount: 500, currency: 'USD', invoiceId: paid });
    const part = makeInvoice({ customerId: c, currency: 'USD', total: 600 }); setDue(part, '2026-09-16');
    makePayment({ customerId: c, amount: 150, currency: 'USD', invoiceId: part });
    const r = dueReport(ALL, today);
    const rows = r.rows.filter((x) => x.customer_id === c);
    assert.equal(r.until, '2026-09-29');
    assert.deepEqual(rows.map((i) => [i.id, i.days_to_due, i.colour, i.balance_due]),
      [[overdue, -5, 'red', 100], [part, 1, 'yellow', 450], [soon, 7, 'yellow', 200], [later, 14, 'green', 300]]);
    // The sheet's own totals are now its rows added up, there being no group
    // line between the two to disagree with either.
    assert.equal(sum(rows, 'grand_total'), 1200);
    assert.equal(sum(rows, 'balance_due'), 1050);
    assert.ok(rows.every((i) => i.due_date));
    assert.ok(!rows.some((i) => i.id === beyond || i.id === paid));
  });

  test('no due date and no ETA is a row of its own, not dropped; an ETA stands in as the date', () => {
    const c = makeCustomer('Undated Co');
    const bare = makeInvoice({ customerId: c, currency: 'INR', total: 700 });
    const shipped = makeInvoice({ customerId: c, currency: 'INR', total: 800 });
    const o = order(c);
    db.prepare('UPDATE commercial_invoices SET order_id = ? WHERE id = ?').run(o, shipped);
    db.prepare(`INSERT INTO despatches (order_id, date, invoice_id, eta) VALUES (?, '2026-09-06', ?, '2026-09-20')`).run(o, shipped);
    const r = dueReport(ALL, '2026-09-15');
    const rows = r.rows.filter((x) => x.customer_id === c);
    // The dated one first, the undated last — silence is not a date.
    assert.deepEqual(rows.map((i) => [i.id, i.due_date, i.due_on_arrival, i.colour]),
      [[shipped, '2026-09-20', true, 'yellow'], [bare, '', false, null]]);
    assert.equal(rows.find((i) => i.id === bare)!.balance_due, 700);
    assert.ok(r.undated_count >= 1);
  });

  test('a row carries its own customer and currency, one buyer being able to have two books', () => {
    const c = makeCustomer('Two Books');
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-10');
    const b = makeInvoice({ customerId: c, currency: 'INR', total: 20 }); setDue(b, '2026-09-10');
    const rows = rowsFor(c);
    assert.deepEqual(rows.map((r) => [r.currency, r.balance_due]), [['INR', 20], ['USD', 10]]);
    assert.ok(rows.every((r) => r.customer_name === 'Two Books'));
  });

  /**
   * Who to chase (2026-11-16, the client: *"Add spoc column in this sheet"*).
   *
   * It is the invoice's own **Prepared By**, the column the three pivots
   * beside this one read — and it rides the invoice rather than the customer,
   * which is the case worth pinning: one buyer's two invoices can be two
   * people's to chase, and a SPOC over a block of them would have to pick one.
   */
  test('each invoice names who prepared it, and one customer can be two people’s', () => {
    const c = makeCustomer('Two Desks');
    const setSpoc = (id: number, who: string) => db.prepare('UPDATE commercial_invoices SET prepared_by = ? WHERE id = ?').run(who, id);
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-16'); setSpoc(a, 'Meisha');
    const b = makeInvoice({ customerId: c, currency: 'USD', total: 20 }); setDue(b, '2026-09-17'); setSpoc(b, 'Tannistha');
    // In due-date order, as the sheet lists them.
    assert.deepEqual(rowsFor(c).map((i) => [i.id, i.spoc]), [[a, 'Meisha'], [b, 'Tannistha']]);
  });

  /** An invoice nobody put their name on reads blank, never null — the cell draws a dash. */
  test('and an unnamed one is blank rather than null', () => {
    const c = makeCustomer('No Desk');
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-16');
    assert.equal(rowsFor(c)[0].spoc, '');
  });

  /** The undated ones carry it too, being invoices. */
  test('the undated invoices carry it as well', () => {
    const c = makeCustomer('Undated Desk');
    const a = makeInvoice({ customerId: c, currency: 'INR', total: 700 });
    db.prepare('UPDATE commercial_invoices SET prepared_by = ? WHERE id = ?').run('Rumela', a);
    assert.deepEqual(rowsFor(c).filter((i) => !i.due_date).map((i) => i.spoc), ['Rumela']);
  });

  /*
   * The columns the client's own format names (2026-12-04): CI date, CI
   * Number, **PI ref**, Bill amount, **Collected**, Balance, **Shipment
   * ETA**, Due date. Three of those were not on the row, and the cases below
   * are mostly about what each must *not* say — a figure on a chasing sheet
   * that is confidently wrong is worse than a column that is not there.
   */

  const setOrder = (id: number, orderId: number) =>
    db.prepare('UPDATE commercial_invoices SET order_id = ? WHERE id = ?').run(orderId, id);

  test('the PI ref is the proforma the invoice names', () => {
    const c = makeCustomer('Named PI');
    const proforma = pi(c, { total: 500 });
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 500, piId: proforma }); setDue(a, '2026-09-16');
    const number = (db.prepare('SELECT number FROM proforma_invoices WHERE id = ?').get(proforma) as { number: string }).number;
    assert.equal(rowsFor(c)[0].pi_number, number);
  });

  /**
   * The other arm, and the one a live book needs: an invoice raised through
   * the prefill carries `pi_id`, and one raised before that was fixed
   * (2026-09-10) or through the API carries the order alone — so the
   * proforma is reached by its own `order_id` back-pointer, which is
   * `ORDER_BEHIND_INVOICE` read the other way round.
   */
  test('else the proforma behind the order it bills', () => {
    const c = makeCustomer('PI Via Order');
    const o = order(c);
    const proforma = pi(c, { orderId: o, total: 500 });
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 500 }); setOrder(a, o); setDue(a, '2026-09-16');
    const number = (db.prepare('SELECT number FROM proforma_invoices WHERE id = ?').get(proforma) as { number: string }).number;
    assert.equal(rowsFor(c)[0].pi_number, number);
  });

  /**
   * An invoice naming neither reads **blank**, and — the half worth pinning —
   * it does not collect an unbooked proforma: a null `order_id` compared to a
   * null `order_id` is unknown in SQL rather than a match, so an invoice with
   * no order and a proforma with no order do not find each other.
   */
  test('and blank where the record names neither, never an unbooked proforma', () => {
    const c = makeCustomer('No PI');
    pi(c, { total: 500 });   // on file, booked into nothing
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 500 }); setDue(a, '2026-09-16');
    assert.equal(rowsFor(c)[0].pi_number, '');
  });

  /**
   * **Collected is every rupee banked**, not the advance alone: money paid
   * straight against the invoice plus the share of the proforma's advance it
   * absorbed, which is `invoiceReceivable`'s `amount_received`. The tracker
   * beside this one prints the advance by itself on purpose; a sheet headed
   * *Collected* that read it would understate what the customer has paid.
   */
  test('Collected is what has been banked, the proforma’s advance included', () => {
    const c = makeCustomer('Banked');
    const proforma = makeProforma({ customerId: c, currency: 'USD', total: 1000 });
    makePayment({ customerId: c, amount: 300, currency: 'USD', piId: proforma });
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 1000, piId: proforma }); setDue(a, '2026-09-16');
    makePayment({ customerId: c, amount: 100, currency: 'USD', invoiceId: a });
    const row = rowsFor(c)[0];
    assert.equal(row.collected, 400);
    assert.equal(row.balance_due, 600);
    // The row adds up, which is what somebody reading the three money columns does.
    assert.equal(round2(row.grand_total - row.collected - row.credited), row.balance_due);
  });

  /**
   * A credit note closes a balance **without anybody paying**, the rule
   * `receivables.ts` states about reporting it beside what was received
   * rather than inside it. So it is not Collected, and it rides the row as
   * its own figure — the one term that would otherwise make Bill less
   * Collected not equal the Balance printed beside them.
   */
  test('a credit note is not collected, and is carried so the row still adds up', () => {
    const c = makeCustomer('Credited');
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 1000 }); setDue(a, '2026-09-16');
    makePayment({ customerId: c, amount: 100, currency: 'USD', invoiceId: a });
    db.prepare(
      `INSERT INTO credit_notes (number, date, invoice_id, customer_id, company_id, currency, grand_total, approval_status)
       VALUES ('CN/R-1', '2026-09-12', ?, ?, 1, 'USD', 200, 'approved')`
    ).run(a, c);
    const row = rowsFor(c)[0];
    assert.equal(row.collected, 100);
    assert.equal(row.credited, 200);
    assert.equal(row.balance_due, 700);
    assert.equal(round2(row.grand_total - row.collected - row.credited), row.balance_due);
  });

  /**
   * The ETA is a column of its own, not merely the due date's fallback: it
   * rides a row whose due date was **typed**, which is the case that says
   * the two cells answer different questions. It is the **latest** trip's,
   * through `latestEta` — a consignment in two containers has arrived when
   * the last box lands — so the column and the fallback beside it can never
   * name different days.
   */
  test('the Shipment ETA is the latest trip’s, and rides a row whose due date was typed', () => {
    const c = makeCustomer('Two Containers');
    const o = order(c);
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 1000 }); setOrder(a, o); setDue(a, '2026-09-20');
    for (const eta of ['2026-09-25', '2026-09-18']) {
      db.prepare(`INSERT INTO despatches (order_id, date, invoice_id, eta) VALUES (?, '2026-09-06', ?, ?)`).run(o, a, eta);
    }
    const row = rowsFor(c)[0];
    assert.equal(row.eta, '2026-09-25');
    // The typed date still wins the Due date column, and says it did.
    assert.equal(row.due_date, '2026-09-20');
    assert.equal(row.due_on_arrival, false);
  });

  /** A trip that states none leaves the cell blank rather than reading as today. */
  test('and is blank where no trip states one', () => {
    const c = makeCustomer('No ETA');
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-16');
    assert.equal(rowsFor(c)[0].eta, '');
  });

  /**
   * The window is still what the sheet is of — so an invoice falling due
   * beyond it is in none of the figures, which with the rows flat means it is
   * simply not a row.
   */
  test('the sheet’s totals are its own rows, and the window decides which rows those are', () => {
    const c = makeCustomer('Group Collected');
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 1000 }); setDue(a, '2026-09-16');
    makePayment({ customerId: c, amount: 100, currency: 'USD', invoiceId: a });
    const b = makeInvoice({ customerId: c, currency: 'USD', total: 2000 }); setDue(b, '2026-09-17');
    makePayment({ customerId: c, amount: 250, currency: 'USD', invoiceId: b });
    // Beyond the window, so it is in none of the three figures.
    const far = makeInvoice({ customerId: c, currency: 'USD', total: 4000 }); setDue(far, '2026-10-30');
    makePayment({ customerId: c, amount: 900, currency: 'USD', invoiceId: far });
    const rows = rowsFor(c);
    assert.deepEqual(rows.map((r) => r.id), [a, b]);
    assert.equal(sum(rows, 'collected'), 350);
    assert.equal(sum(rows, 'grand_total'), 3000);
    assert.equal(sum(rows, 'balance_due'), 2650);
  });

  /* ---------------------------------------------------------------- *
   * The header filters (2026-12-04: *"similar option to filter like in PI"*)
   * ---------------------------------------------------------------- */

  /**
   * Written as what the **route** reads off the query string rather than as a
   * hand-built object, so these cases cover the spelling a link carries as
   * well as the rule it drives — the two being what somebody bookmarking a
   * filtered sheet depends on.
   */
  const filters = (q: Record<string, string>) => readColumnFilters(q, DUE_FILTERABLE);

  test('a tick list narrows the sheet, and a blank is a value of its own', () => {
    const c = makeCustomer('Filter Ticks');
    const setSpoc = (id: number, who: string) => db.prepare('UPDATE commercial_invoices SET prepared_by = ? WHERE id = ?').run(who, id);
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-16'); setSpoc(a, 'Meisha');
    const b = makeInvoice({ customerId: c, currency: 'USD', total: 20 }); setDue(b, '2026-09-17'); setSpoc(b, 'Sanjib');
    const bare = makeInvoice({ customerId: c, currency: 'USD', total: 30 }); setDue(bare, '2026-09-18');
    assert.deepEqual(rowsFor(c, '2026-09-15', filters({ 'f.spoc': 'Meisha' })).map((r) => r.id), [a]);
    assert.deepEqual(rowsFor(c, '2026-09-15', filters({ 'f.spoc': 'Meisha\nSanjib' })).map((r) => r.id), [a, b]);
    // Present and empty is the blank one, which on this book is a common answer.
    assert.deepEqual(rowsFor(c, '2026-09-15', filters({ 'f.spoc': '' })).map((r) => r.id), [bare]);
    // Absent is no filter at all — the distinction `readColumnFilters` keeps.
    assert.deepEqual(rowsFor(c, '2026-09-15', filters({})).map((r) => r.id), [a, b, bare]);
  });

  test('a date range takes either end inclusively, and a blank date falls in no range', () => {
    const c = makeCustomer('Filter Dates');
    const early = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(early, '2026-09-16');
    const late = makeInvoice({ customerId: c, currency: 'USD', total: 20 }); setDue(late, '2026-09-20');
    const undated = makeInvoice({ customerId: c, currency: 'USD', total: 30 });
    const ids = (q: Record<string, string>) => rowsFor(c, '2026-09-15', filters(q)).map((r) => r.id);
    assert.deepEqual(ids({ 'f.due_date_from': '2026-09-20' }), [late]);
    assert.deepEqual(ids({ 'f.due_date_to': '2026-09-16' }), [early]);
    assert.deepEqual(ids({ 'f.due_date_from': '2026-09-16', 'f.due_date_to': '2026-09-20' }), [early, late]);
    /*
     * The guard `columnWhere` records finding the hard way, read off a value
     * instead of a column: an upper bound alone must not sweep in every row
     * with no date at all, which on this sheet is every undated invoice.
     */
    assert.ok(!ids({ 'f.due_date_to': '2026-12-31' }).includes(undated));
  });

  test('a number range is over the figure the cell prints', () => {
    const c = makeCustomer('Filter Numbers');
    const small = makeInvoice({ customerId: c, currency: 'USD', total: 100 }); setDue(small, '2026-09-16');
    const big = makeInvoice({ customerId: c, currency: 'USD', total: 900 }); setDue(big, '2026-09-17');
    // Paid down to 100, so Balance and Bill amount disagree about this row —
    // which is what says the filter reads the column it is written on.
    makePayment({ customerId: c, amount: 800, currency: 'USD', invoiceId: big });
    const ids = (q: Record<string, string>) => rowsFor(c, '2026-09-15', filters(q)).map((r) => r.id);
    assert.deepEqual(ids({ 'f.amount_min': '500' }), [big]);
    assert.deepEqual(ids({ 'f.balance_max': '150' }), [small, big]);
    assert.deepEqual(ids({ 'f.collected_min': '1' }), [big]);
  });

  /**
   * The one way to ask for the invoices with **no due date at all** — a blank
   * date falling in no range, by the case above. It is filtered on the Days
   * heading, which is the column that prints it in words.
   */
  test('status is the colour, and is how the undated invoices are asked for', () => {
    const c = makeCustomer('Filter Status');
    const red = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(red, '2026-09-10');
    const yellow = makeInvoice({ customerId: c, currency: 'USD', total: 20 }); setDue(yellow, '2026-09-18');
    const green = makeInvoice({ customerId: c, currency: 'USD', total: 30 }); setDue(green, '2026-09-26');
    const none = makeInvoice({ customerId: c, currency: 'USD', total: 40 });
    const ids = (q: Record<string, string>) => rowsFor(c, '2026-09-15', filters(q)).map((r) => r.id);
    assert.deepEqual(ids({ 'f.status': 'red' }), [red]);
    assert.deepEqual(ids({ 'f.status': 'red\nyellow' }), [red, yellow]);
    assert.deepEqual(ids({ 'f.status': 'green' }), [green]);
    assert.deepEqual(ids({ 'f.status': 'none' }), [none]);
  });

  test('two filters are an and, and a column the build does not know narrows nothing', () => {
    const c = makeCustomer('Filter And');
    const setSpoc = (id: number, who: string) => db.prepare('UPDATE commercial_invoices SET prepared_by = ? WHERE id = ?').run(who, id);
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-10'); setSpoc(a, 'Meisha');
    const b = makeInvoice({ customerId: c, currency: 'USD', total: 20 }); setDue(b, '2026-09-18'); setSpoc(b, 'Meisha');
    const ids = (q: Record<string, string>) => rowsFor(c, '2026-09-15', filters(q)).map((r) => r.id);
    assert.deepEqual(ids({ 'f.spoc': 'Meisha', 'f.status': 'red' }), [a]);
    assert.deepEqual(ids({ 'f.spoc': 'Meisha', 'f.status': 'yellow' }), [b]);
    // A link from an older client must not 400 and must not narrow.
    assert.deepEqual(ids({ 'f.nonsense': 'whatever' }), [a, b]);
  });

  /**
   * The tick list **ignores its own column and obeys every other** — Excel's
   * rule, and the one that makes a choice undoable: a list narrowed by itself
   * would offer only what was already ticked.
   */
  test('a facet ignores its own column, obeys the others, and counts the blank', () => {
    const c = makeCustomer('Facet Co');
    const setSpoc = (id: number, who: string) => db.prepare('UPDATE commercial_invoices SET prepared_by = ? WHERE id = ?').run(who, id);
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-10'); setSpoc(a, 'Meisha');
    const b = makeInvoice({ customerId: c, currency: 'USD', total: 20 }); setDue(b, '2026-09-18'); setSpoc(b, 'Meisha');
    const bare = makeInvoice({ customerId: c, currency: 'USD', total: 30 }); setDue(bare, '2026-09-19');
    assert.ok(a && b && bare);
    const mine = { 'f.customer': 'Facet Co' };
    const spocs = (q: Record<string, string>) =>
      dueFacet(ALL, '2026-09-15', 'spoc', filters({ ...mine, ...q })).values.map((v) => [v.value, v.count]);
    // Its own filter is left out, so unticking Meisha can put the blank back —
    // and a blank cell is a value of the list rather than a missing one.
    assert.deepEqual(spocs({ 'f.spoc': 'Meisha' }), [['Meisha', 2], ['', 1]]);
    // Another column's is obeyed: only the overdue invoice is Meisha's here.
    assert.deepEqual(spocs({ 'f.status': 'red' }), [['Meisha', 1]]);
    // And the status list is this customer's four colours, counted.
    assert.deepEqual(
      dueFacet(ALL, '2026-09-15', 'status', filters(mine)).values.map((v) => [v.value, v.count]),
      [['yellow', 2], ['red', 1]],
    );
  });

  test('the facet searches as a substring and says how many values there were', () => {
    const c = makeCustomer('Facet Search Co');
    const a = makeInvoice({ customerId: c, currency: 'USD', total: 10 }); setDue(a, '2026-09-16');
    const found = dueFacet(ALL, '2026-09-15', 'customer', undefined, { search: 'facet search' });
    assert.deepEqual(found.values.map((v) => v.value), ['Facet Search Co']);
    assert.equal(found.total, 1);
    const capped = dueFacet(ALL, '2026-09-15', 'customer', undefined, { limit: 1 });
    assert.equal(capped.values.length, 1);
    assert.ok(capped.total > 1, 'the panel says there were more than it drew');
  });
});

/* ------------------------------------------------------------------ *
 * The sales book
 * ------------------------------------------------------------------ */

/**
 * Every live line of the selling book, by customer or by where it is going
 * (2026-10-16). Most of these are about what it leaves out and what it must
 * not count twice: the three document kinds have to **partition** the open
 * book, or a total is the same business added up more than once.
 */

const ALL_DOCS: BookDoc[] = ['order', 'proforma', 'quotation'];
const book = (by: 'customer' | 'country' = 'customer', f: ReportFilter = ALL) =>
  bookReport(f, { by, docs: ALL_DOCS });

/** A goods line on whichever document, in the shape all three item tables share. */
function line(
  table: 'order_items' | 'pi_items' | 'quotation_items',
  fk: string,
  id: number,
  o: Partial<{ desc: string; qty: number; unit: string; price: number; amount: number; charge: number; color: string }> = {},
) {
  db.prepare(
    `INSERT INTO ${table} (${fk}, description, color, qty, unit, unit_price, amount, is_charge, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
  ).run(id, o.desc ?? 'Preform 28mm', o.color ?? 'Natural', o.qty ?? 10, o.unit ?? 'per 1000',
    o.price ?? 100, o.amount ?? 1000, o.charge ?? 0);
}

function quotation(customerId: number, o: Partial<{ status: string; superseded: number | null; currency: string; isExport: number }> = {}): number {
  return Number((db.prepare(
    `INSERT INTO quotations (number, date, customer_id, company_id, currency, tax_type, status, superseded_by, is_export)
     VALUES (?, '2026-09-01', ?, 1, ?, 'none', ?, ?, ?) RETURNING id`
  ).get(`QT/R-${++seq}`, customerId, o.currency ?? 'USD', o.status ?? 'draft', o.superseded ?? null, o.isExport ?? 0) as { id: number }).id);
}

const linesFor = (customerId: number, by: 'customer' | 'country' = 'customer') =>
  book(by).groups.flatMap((g) => g.lines).filter((l) => l.customer_id === customerId);

describe('the sales book', () => {
  test('carries a sales order, an unbooked proforma and an unconverted quotation', () => {
    const c = makeCustomer();
    line('order_items', 'order_id', order(c));
    line('pi_items', 'pi_id', pi(c, { orderId: null }));
    line('quotation_items', 'quotation_id', quotation(c));
    assert.deepEqual(linesFor(c).map((l) => l.doc).sort(), ['order', 'proforma', 'quotation']);
  });

  /**
   * The rule that stops the same business being counted twice: booking is
   * what `lockError` already reads as converted, so a booked proforma is the
   * order's lines and not its own.
   */
  test('a proforma that has been booked is the order, not the proforma', () => {
    const c = makeCustomer();
    const o = order(c);
    line('order_items', 'order_id', o);
    line('pi_items', 'pi_id', pi(c, { orderId: o }));
    assert.deepEqual(linesFor(c).map((l) => l.doc), ['order']);
  });

  /**
   * And it is the **proforma naming it**, not the `accepted` status that
   * conversion happens to set — so deleting that proforma opens the quotation
   * again, which is what `quotationLockedBy` means by locked.
   */
  test('a quotation is converted when a proforma names it, and open again when that proforma goes', () => {
    const c = makeCustomer();
    const q = quotation(c, { status: 'accepted' });
    line('quotation_items', 'quotation_id', q);
    const p = pi(c, { orderId: null });
    db.prepare('UPDATE proforma_invoices SET quotation_id = ? WHERE id = ?').run(q, p);
    assert.equal(linesFor(c).filter((l) => l.doc === 'quotation').length, 0, 'a quoted-then-converted offer is counted twice');

    db.prepare('DELETE FROM proforma_invoices WHERE id = ?').run(p);
    assert.equal(linesFor(c).filter((l) => l.doc === 'quotation').length, 1, 'deleting the proforma did not re-open the quotation');
  });

  test('a superseded revision is last round’s answer and is never its own line', () => {
    const c = makeCustomer();
    const latest = quotation(c);
    line('quotation_items', 'quotation_id', latest);
    const old = quotation(c, { superseded: latest });
    line('quotation_items', 'quotation_id', old);
    assert.equal(linesFor(c).length, 1);
  });

  test('the dead are left out — a cancelled order, a cancelled or lapsed proforma, a rejected quotation', () => {
    const c = makeCustomer();
    line('order_items', 'order_id', order(c, { status: 'cancelled' }));
    line('pi_items', 'pi_id', pi(c, { orderId: null, status: 'cancelled' }));
    line('pi_items', 'pi_id', pi(c, { orderId: null, status: 'sent', validity: '2020-01-01' }));
    line('quotation_items', 'quotation_id', quotation(c, { status: 'rejected' }));
    assert.deepEqual(linesFor(c), []);
  });

  /** A fee is not a product and has no quantity anybody is selling. */
  test('charge lines are excluded', () => {
    const c = makeCustomer();
    const o = order(c);
    line('order_items', 'order_id', o);
    line('order_items', 'order_id', o, { desc: 'Freight', charge: 1, amount: 5000 });
    const got = linesFor(c);
    assert.equal(got.length, 1);
    assert.equal(got[0].amount, 1000);
  });

  /**
   * Where a line is going: the destination the document states, falling back
   * to the customer's own country — the client's call, and the only one that
   * can be right on a book sold through intermediaries registered in India.
   */
  test('the destination wins over the customer’s country', () => {
    const c = makeCustomer();
    db.prepare("UPDATE customers SET country = 'India' WHERE id = ?").run(c);
    const o = order(c);
    db.prepare("UPDATE orders SET port_of_discharge = 'Nacala' WHERE id = ?").run(o);
    line('order_items', 'order_id', o);
    const [l] = linesFor(c);
    assert.equal(l.country, 'Nacala');
    assert.equal(l.country_from, 'destination');
  });

  test('and the customer’s country stands in where the document states none', () => {
    const c = makeCustomer();
    db.prepare("UPDATE customers SET country = 'India' WHERE id = ?").run(c);
    line('quotation_items', 'quotation_id', quotation(c));
    const [l] = linesFor(c);
    assert.equal(l.country, 'India');
    assert.equal(l.country_from, 'customer', 'a quotation carries no destination field at all');
  });

  test('a line the record cannot place is grouped as such rather than dropped', () => {
    const c = makeCustomer();
    db.prepare("UPDATE customers SET country = '' WHERE id = ?").run(c);
    line('quotation_items', 'quotation_id', quotation(c));
    const r = book('country');
    const mine = r.groups.find((g) => g.lines.some((l) => l.customer_id === c))!;
    assert.equal(mine.key, '', 'it was dropped rather than grouped');
    assert.ok(r.unplaced >= 1);
  });

  /** Money only adds up within one currency — `receivables.ts`'s rule. */
  test('totals are per currency and never one figure across them', () => {
    const c = makeCustomer();
    line('order_items', 'order_id', order(c), { amount: 1000 });
    const q = quotation(c, { currency: 'EUR' });
    line('quotation_items', 'quotation_id', q, { amount: 250 });
    const g = book().groups.find((x) => x.label !== '' && x.lines.some((l) => l.customer_id === c))!;
    assert.deepEqual(
      g.totals.map((t) => [t.currency, t.amount]).sort(),
      [['EUR', 250], ['USD', 1000]],
    );
  });

  /** A group's figure is exactly the lines under it — the summary opens onto its own detail. */
  test('a group’s total is the sum of its own lines', () => {
    const c = makeCustomer();
    const o = order(c);
    line('order_items', 'order_id', o, { amount: 1200 });
    line('order_items', 'order_id', o, { amount: 800 });
    const g = book().groups.find((x) => x.lines.some((l) => l.customer_id === c))!;
    const usd = g.totals.find((t) => t.currency === 'USD')!;
    assert.equal(usd.amount, g.lines.filter((l) => l.currency === 'USD').reduce((n, l) => n + l.amount, 0));
    assert.equal(usd.lines, g.lines.filter((l) => l.currency === 'USD').length);
  });

  /** The counts over a group are documents, not lines. */
  test('a two-line order counts as one sales order', () => {
    const c = makeCustomer();
    const o = order(c);
    line('order_items', 'order_id', o);
    line('order_items', 'order_id', o);
    const g = book().groups.find((x) => x.lines.some((l) => l.customer_id === c))!;
    assert.equal(g.counts.order, 1);
    assert.equal(g.lines.length, 2);
  });

  /** Absent, not empty: a caller without a function does not get its documents. */
  test('only the document kinds asked for are included', () => {
    const c = makeCustomer();
    line('order_items', 'order_id', order(c));
    line('quotation_items', 'quotation_id', quotation(c));
    const only = bookReport(ALL, { by: 'customer', docs: ['order'] });
    const mine = only.groups.flatMap((g) => g.lines).filter((l) => l.customer_id === c);
    assert.deepEqual(mine.map((l) => l.doc), ['order']);
    assert.deepEqual(only.included, ['order']);
    assert.deepEqual(bookReport(ALL, { by: 'customer', docs: [] }).groups, []);
  });
});

/* ------------------------------------------------------------------ *
 * Export and domestic
 * ------------------------------------------------------------------ */

/**
 * One side of the selling book or the other (2026-11-16, the client: *"Add
 * export domestic filter in reports"*).
 *
 * Most of these assert the invariant the company filter is held to: **the two
 * halves partition the unfiltered whole**, nothing dropped and nothing
 * counted twice. A filter that quietly loses a document is how a sheet comes
 * to understate what is planned or what is owed, and it looks exactly like a
 * narrower book.
 */
describe('export and domestic', () => {
  const EXPORT: ReportFilter = { ...ALL, isExport: 1 };
  const DOMESTIC: ReportFilter = { ...ALL, isExport: 0 };
  const sum = (p: ReturnType<typeof plannedReport>, customerId: number) =>
    rowsOf(p, customerId).reduce((n, r) => n + r.total, 0);

  test('each pivot reads one side, and the two sides are the whole sheet', () => {
    const c = makeCustomer();
    pi(c, { isExport: 1, status: 'in_production', orderId: order(c, { revised: '2026-09-20' }), total: 100 });
    pi(c, { isExport: 0, status: 'in_production', orderId: order(c, { revised: '2026-09-20' }), total: 7 });
    assert.equal(sum(plannedReport(EXPORT), c), 100);
    assert.equal(sum(plannedReport(DOMESTIC), c), 7);
    assert.equal(sum(plannedReport(ALL), c), 107, 'the halves do not add up to the whole');
  });

  test('and so does yet to be scheduled', () => {
    const c = makeCustomer();
    pi(c, { isExport: 1, status: 'sent', total: 100 });
    pi(c, { isExport: 0, status: 'order_confirmed', total: 7 });
    assert.deepEqual(rowsOf(unscheduledReport(EXPORT), c).map((r) => r.cells), [{ pending: 100 }]);
    assert.deepEqual(rowsOf(unscheduledReport(DOMESTIC), c).map((r) => r.cells), [{ confirmed: 7 }]);
    assert.equal(sum(unscheduledReport(ALL), c), 107);
  });

  /**
   * The commercial invoice has been export-only since 2026-09-16, so on a
   * book kept since then *Domestic* here is empty — which is the record
   * rather than a defect, and is why the page says so beside the control. A
   * legacy domestic invoice is still a real one and still reported.
   */
  test('dispatch by month, where domestic is the legacy invoices alone', () => {
    const c = makeCustomer();
    const ex = makeInvoice({ customerId: c, currency: 'USD', total: 100, date: '2026-04-15' });
    setExport(ex, 1);
    makeInvoice({ customerId: c, currency: 'USD', total: 7, date: '2026-04-20' });   // domestic, as the column defaults
    assert.equal(sum(dispatchReport(EXPORT, '2026-04-01', '2026-04-30'), c), 100);
    assert.equal(sum(dispatchReport(DOMESTIC, '2026-04-01', '2026-04-30'), c), 7);
    assert.equal(sum(dispatchReport(ALL, '2026-04-01', '2026-04-30'), c), 107);
  });

  test('and the due list', () => {
    const c = makeCustomer('Due Sides');
    const setDue = (id: number, due: string) => db.prepare('UPDATE commercial_invoices SET due_date = ? WHERE id = ?').run(due, id);
    const ex = makeInvoice({ customerId: c, currency: 'USD', total: 100 });
    setDue(ex, '2026-09-16'); setExport(ex, 1);
    const dom = makeInvoice({ customerId: c, currency: 'USD', total: 7 });
    setDue(dom, '2026-09-16');
    const due = (f: ReportFilter) => dueReport(f, '2026-09-15').rows
      .filter((r) => r.customer_id === c).reduce((n, r) => n + r.balance_due, 0);
    assert.equal(due(EXPORT), 100);
    assert.equal(due(DOMESTIC), 7);
    assert.equal(due(ALL), 107);
  });

  /**
   * On the sales book each of the three parts is read against **its own**
   * document's flag — the defect this catches is a filter applied to the
   * first part of the union alone, which leaves the other two whole and makes
   * *Export* report domestic business.
   */
  test('the sales book places each line by its own document', () => {
    const c = makeCustomer();
    line('order_items', 'order_id', order(c, { isExport: 1 }), { amount: 1000 });
    line('pi_items', 'pi_id', pi(c, { isExport: 0, orderId: null }), { amount: 200 });
    line('quotation_items', 'quotation_id', quotation(c, { isExport: 1 }), { amount: 30 });
    const lines = (f: ReportFilter) => bookReport(f, { by: 'customer', docs: ALL_DOCS })
      .groups.flatMap((g) => g.lines).filter((l) => l.customer_id === c);
    assert.deepEqual(lines(EXPORT).map((l) => [l.doc, l.amount]).sort(), [['order', 1000], ['quotation', 30]]);
    assert.deepEqual(lines(DOMESTIC).map((l) => [l.doc, l.amount]), [['proforma', 200]]);
    assert.equal(lines(EXPORT).length + lines(DOMESTIC).length, lines(ALL).length, 'a line is on exactly one side');
  });

  /**
   * The customer book is no guide to which side a document is on — Aglo sells
   * abroad through Dubai and Mauritius intermediaries who are registered in
   * India, and the customer import carried no country column at all. So the
   * flag read is the document's, and a domestic order for a customer marked
   * export is domestic business.
   */
  test('it is the document that is export, not the customer', () => {
    const c = makeCustomer();
    db.prepare('UPDATE customers SET is_export = 1, country = ? WHERE id = ?').run('Mozambique', c);
    line('order_items', 'order_id', order(c, { isExport: 0 }), { amount: 500 });
    const lines = (f: ReportFilter) => bookReport(f, { by: 'customer', docs: ALL_DOCS })
      .groups.flatMap((g) => g.lines).filter((l) => l.customer_id === c);
    assert.equal(lines(EXPORT).length, 0);
    assert.deepEqual(lines(DOMESTIC).map((l) => l.amount), [500]);
  });

  /** Silence is every document — what every caller that predates this gets. */
  test('absent or null narrows nothing', () => {
    const c = makeCustomer();
    pi(c, { isExport: 1, status: 'sent', total: 100 });
    pi(c, { isExport: 0, status: 'sent', total: 7 });
    assert.equal(sum(unscheduledReport({ scope: { sql: '', params: [] }, companyId: 0 }), c), 107);
    assert.equal(sum(unscheduledReport({ ...ALL, isExport: null }), c), 107);
  });

  /** It narrows **with** the other filters rather than replacing them. */
  test('it ands with the company filter', () => {
    const c = makeCustomer();
    const second = Number((db.prepare("INSERT INTO companies (company_name) VALUES ('Sides Co') RETURNING id").get() as { id: number }).id);
    pi(c, { isExport: 1, status: 'sent', total: 100 });
    pi(c, { isExport: 1, status: 'sent', total: 40, company: second });
    pi(c, { isExport: 0, status: 'sent', total: 7, company: second });
    assert.equal(sum(unscheduledReport({ ...EXPORT, companyId: second }), c), 40);
    assert.equal(sum(unscheduledReport({ ...DOMESTIC, companyId: second }), c), 7);
    assert.equal(sum(unscheduledReport({ ...ALL, companyId: second }), c), 47);
  });
});
