import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  customerActivity, customerFacet, monthsSince, bandOf,
  CUSTOMER_FILTERABLE, QUIET_MONTHS, DORMANT_MONTHS,
  type ActivityOptions, type CustomerColumnKey,
} from '../src/services/customerActivity.js';
import { readColumnFilters, type ColumnFilterSet } from '../src/services/columnFilters.js';
import type { ReportFilter } from '../src/services/reports.js';
import { scopeClause } from '../src/middleware/scope.js';
import type { AuthedRequest } from '../src/middleware/auth.js';
import { makeCustomer, makeUser } from './helpers/factory.js';

/**
 * Who orders repeatedly, and who has stopped.
 *
 * Most cases are about what must **not** happen: a report meant to prompt a
 * phone call is worse than useless if it names the wrong customers, and the
 * two figures the client asked for are easy to get subtly wrong — a cancelled
 * order counted, a never-ordered name swept into "no orders in 6 months", or
 * a customer who vanishes instead of reading *Never ordered*.
 */

const TODAY = '2026-12-11';

/**
 * The sheet narrowed to the ids one case made, through the scope slot — which
 * is where a real request's `scopeClause` lands, so each case is isolated from
 * every other fixture in this file without a second mechanism.
 */
const only = (...ids: number[]): ReportFilter => ({
  scope: { sql: `c.id IN (${ids.map(() => '?').join(',')})`, params: ids },
  companyId: 0,
});

let seq = 0;
function order(customerId: number, o: Partial<{
  date: string; status: string; currency: string; total: number; company: number; isExport: number;
}> = {}): number {
  return Number((db.prepare(
    `INSERT INTO orders (number, date, customer_id, company_id, currency, tax_type, status, grand_total, is_export)
     VALUES (?, ?, ?, ?, ?, 'none', ?, ?, ?) RETURNING id`
  ).get(
    `SO/A-${++seq}`, o.date ?? TODAY, customerId, o.company ?? 1,
    o.currency ?? 'INR', o.status ?? 'pending', o.total ?? 1000, o.isExport ?? 0,
  ) as { id: number }).id);
}

/** `makeCustomer` hard-codes India; a case that cares about the column says so. */
function placed(name: string, city: string, country: string, ownerId: number | null = null): number {
  const id = makeCustomer(name, ownerId);
  db.prepare('UPDATE customers SET city = ?, country = ? WHERE id = ?').run(city, country, id);
  return id;
}

const sheet = (f: ReportFilter, opts: ActivityOptions = {}, cols?: ColumnFilterSet<CustomerColumnKey>) =>
  customerActivity(f, TODAY, opts, cols);

const rowOf = (f: ReportFilter, id: number, opts: ActivityOptions = {}) =>
  sheet(f, opts).rows.find((r) => r.id === id);

const filters = (q: Record<string, string>) => readColumnFilters(q, CUSTOMER_FILTERABLE);

/* ------------------------------------------------------------------ *
 * Whole calendar months
 * ------------------------------------------------------------------ */

describe('monthsSince', () => {
  test('exactly three months is three, and a day either side is two or three', () => {
    assert.equal(monthsSince('2026-09-11', TODAY), 3);
    assert.equal(monthsSince('2026-09-12', TODAY), 2);
    assert.equal(monthsSince('2026-09-10', TODAY), 3);
  });

  test('an end-of-month day counts as reached in a shorter month', () => {
    // 31 Jan + 1 month is 28 Feb, there being no 31st — so a month has passed.
    assert.equal(monthsSince('2026-01-31', '2026-02-28'), 1);
    assert.equal(monthsSince('2026-01-31', '2026-02-27'), 0);
    // And the same in a leap February, where the month is a day longer.
    assert.equal(monthsSince('2024-01-31', '2024-02-29'), 1);
    assert.equal(monthsSince('2024-01-30', '2024-02-28'), 0);
  });

  test('the day of the month has to come round', () => {
    assert.equal(monthsSince('2026-08-31', '2026-10-30'), 1);
    assert.equal(monthsSince('2026-08-31', '2026-10-31'), 2);
  });

  test('today is nought, a future date is nought, and nonsense is null', () => {
    assert.equal(monthsSince(TODAY, TODAY), 0);
    assert.equal(monthsSince('2027-06-01', TODAY), 0);
    assert.equal(monthsSince('', TODAY), null);
    assert.equal(monthsSince('not a date', TODAY), null);
  });

  test('it crosses a year end', () => {
    assert.equal(monthsSince('2025-12-11', TODAY), 12);
    assert.equal(monthsSince('2025-06-11', TODAY), 18);
  });
});

describe('the bands', () => {
  test('each boundary falls on the side its words claim', () => {
    assert.equal(bandOf(0), 'active');
    assert.equal(bandOf(QUIET_MONTHS - 1), 'active');
    assert.equal(bandOf(QUIET_MONTHS), 'quiet');
    assert.equal(bandOf(DORMANT_MONTHS - 1), 'quiet');
    assert.equal(bandOf(DORMANT_MONTHS), 'dormant');
    assert.equal(bandOf(24), 'dormant');
  });

  test('no dated order at all is never ordered, not dormant', () => {
    assert.equal(bandOf(null), 'never');
  });
});

/* ------------------------------------------------------------------ *
 * The sheet
 * ------------------------------------------------------------------ */

describe('customer activity', () => {
  test('a repeat customer reads its count and both ends of its history', () => {
    const c = makeCustomer('Repeat Buyer');
    order(c, { date: '2026-02-01' });
    order(c, { date: '2026-07-15' });
    order(c, { date: '2026-11-20' });
    const r = rowOf(only(c), c)!;
    assert.equal(r.orders, 3);
    assert.equal(r.first_order, '2026-02-01');
    assert.equal(r.last_order, '2026-11-20');
    assert.equal(r.months_since, 0);
    assert.equal(r.status, 'active');
  });

  test('a cancelled order is not business given, and does not date the customer', () => {
    const c = makeCustomer('Cancelled Later');
    order(c, { date: '2026-05-01' });
    order(c, { date: '2026-12-01', status: 'cancelled' });
    const r = rowOf(only(c), c)!;
    assert.equal(r.orders, 1);
    assert.equal(r.last_order, '2026-05-01');
    // Seven months, not ten days: the cancelled order is not a sign of life.
    assert.equal(r.status, 'dormant');
  });

  test('a completed order is the best kind and counts', () => {
    const c = makeCustomer('All Delivered');
    order(c, { date: '2026-11-01', status: 'completed' });
    const r = rowOf(only(c), c)!;
    assert.equal(r.orders, 1);
    assert.equal(r.status, 'active');
  });

  test('an undated order is in none of the three figures', () => {
    const c = makeCustomer('Undated Only');
    order(c, { date: '' });
    const r = rowOf(only(c), c, { includeNever: true })!;
    assert.equal(r.orders, 0);
    assert.equal(r.first_order, '');
    assert.equal(r.last_order, '');
    // The row cannot disagree with itself: all three read the same set.
    assert.equal(r.status, 'never');
  });

  test('the bands land where the last order puts them', () => {
    const active = makeCustomer('Band Active');
    const quiet = makeCustomer('Band Quiet');
    const dormant = makeCustomer('Band Dormant');
    order(active, { date: '2026-10-20' });   // under 3 months
    order(quiet, { date: '2026-08-11' });    // 4 months
    order(dormant, { date: '2025-10-11' });  // 14 months
    const s = sheet(only(active, quiet, dormant));
    assert.equal(s.rows.find((r) => r.id === active)!.status, 'active');
    assert.equal(s.rows.find((r) => r.id === quiet)!.status, 'quiet');
    assert.equal(s.rows.find((r) => r.id === dormant)!.status, 'dormant');
  });
});

describe('who is on the sheet', () => {
  test('a customer with no dated order is off it by default and on it with the tick', () => {
    const c = makeCustomer('Never Ordered');
    const f = only(c);
    assert.equal(sheet(f).rows.length, 0);
    const shown = sheet(f, { includeNever: true });
    assert.equal(shown.rows.length, 1);
    assert.equal(shown.rows[0].status, 'never');
    assert.equal(shown.rows[0].orders, 0);
  });

  test('the never-ordered are counted either way, so the tick can offer a figure', () => {
    const never = makeCustomer('Counted Though Hidden');
    const f = only(never);
    assert.equal(sheet(f).never_count, 1);
    assert.equal(sheet(f, { includeNever: true }).never_count, 1);
  });

  test('neither of the two figures counts a customer who never ordered', () => {
    const never = makeCustomer('Figures Never');
    const quiet = makeCustomer('Figures Quiet');
    const dormant = makeCustomer('Figures Dormant');
    order(quiet, { date: '2026-08-11' });
    order(dormant, { date: '2025-10-11' });
    const f = only(never, quiet, dormant);
    for (const opts of [{}, { includeNever: true }]) {
      const s = sheet(f, opts);
      // Cumulative: three months is quiet + dormant, six months is dormant.
      assert.equal(s.quiet_count, 2);
      assert.equal(s.dormant_count, 1);
      assert.equal(s.never_count, 1);
    }
  });

  test('a disabled customer is off the sheet by default and on it with the tick', () => {
    const c = makeCustomer('Retired Buyer');
    order(c, { date: '2026-03-01' });
    db.prepare('UPDATE customers SET active = 0 WHERE id = ?').run(c);
    const f = only(c);
    assert.equal(sheet(f).rows.length, 0);
    const shown = sheet(f, { includeDisabled: true });
    assert.equal(shown.rows.length, 1);
    assert.equal(shown.rows[0].active, 0);
  });
});

describe('the order filters narrow the orders, not the customers', () => {
  test('a domestic-only buyer reads Never ordered under Export, rather than vanishing', () => {
    const c = makeCustomer('Domestic Only');
    order(c, { date: '2026-11-01', isExport: 0 });
    const f = { ...only(c), isExport: 1 as const };
    // Off the sheet by default — a never-ordered row — and on it with the tick,
    // which is what proves the clause is in the JOIN rather than the WHERE.
    assert.equal(sheet(f).rows.length, 0);
    const shown = sheet(f, { includeNever: true });
    assert.equal(shown.rows.length, 1);
    assert.equal(shown.rows[0].status, 'never');
    assert.equal(shown.rows[0].orders, 0);
    // And unfiltered the same customer is a live one.
    assert.equal(rowOf(only(c), c)!.status, 'active');
  });

  test('the two sides partition the whole', () => {
    const c = makeCustomer('Both Books');
    order(c, { date: '2026-11-01', isExport: 1, currency: 'USD', total: 500 });
    order(c, { date: '2026-10-01', isExport: 0, total: 300 });
    const base = only(c);
    assert.equal(rowOf(base, c)!.orders, 2);
    assert.equal(rowOf({ ...base, isExport: 1 }, c)!.orders, 1);
    assert.equal(rowOf({ ...base, isExport: 0 }, c)!.orders, 1);
  });

  test('the company filter does the same', () => {
    const second = Number((db.prepare("INSERT INTO companies (company_name) VALUES ('Second Entity') RETURNING id").get() as { id: number }).id);
    const c = makeCustomer('One Entity Only');
    order(c, { date: '2026-11-01', company: 1 });
    const f = { ...only(c), companyId: second };
    assert.equal(sheet(f).rows.length, 0);
    assert.equal(sheet(f, { includeNever: true }).rows[0].orders, 0);
  });
});

describe('value', () => {
  test('one entry per currency, never added across them', () => {
    const c = makeCustomer('Two Currency Buyer');
    order(c, { date: '2026-11-01', currency: 'INR', total: 350000 });
    order(c, { date: '2026-10-01', currency: 'INR', total: 150000 });
    order(c, { date: '2026-09-01', currency: 'USD', total: 12000 });
    const r = rowOf(only(c), c)!;
    assert.equal(r.value.length, 2);
    assert.deepEqual(r.value.find((v) => v.currency === 'INR'), { currency: 'INR', amount: 500000 });
    assert.deepEqual(r.value.find((v) => v.currency === 'USD'), { currency: 'USD', amount: 12000 });
    // Nothing anywhere states 512000.
    assert.ok(!r.value.some((v) => v.amount === 512000));
  });

  test('a cancelled order is not in the value either', () => {
    const c = makeCustomer('Cancelled Value');
    order(c, { date: '2026-11-01', total: 1000 });
    order(c, { date: '2026-11-02', total: 9999, status: 'cancelled' });
    assert.deepEqual(rowOf(only(c), c)!.value, [{ currency: 'INR', amount: 1000 }]);
  });

  test('the currency list is commonest first', () => {
    const a = makeCustomer('Cur A');
    const b = makeCustomer('Cur B');
    order(a, { date: '2026-11-01', currency: 'INR' });
    order(b, { date: '2026-11-01', currency: 'INR' });
    order(b, { date: '2026-11-02', currency: 'EUR' });
    assert.deepEqual(sheet(only(a, b)).currencies, ['INR', 'EUR']);
  });
});

describe('sort', () => {
  test('longest since the last order first, and never-ordered last', () => {
    const recent = makeCustomer('Z Recent');
    const old = makeCustomer('A Old');
    const never = makeCustomer('M Never');
    order(recent, { date: '2026-11-01' });
    order(old, { date: '2025-01-01' });
    const s = sheet(only(recent, old, never), { includeNever: true });
    assert.deepEqual(s.rows.map((r) => r.id), [old, recent, never]);
  });
});

describe('scope', () => {
  test('a Sales login reads its own customers and not another owner’s', () => {
    const mine = makeUser('sales');
    const theirs = makeUser('sales');
    const ours = makeCustomer('Scoped Mine', mine);
    const notOurs = makeCustomer('Scoped Theirs', theirs);
    order(ours, { date: '2026-11-01' });
    order(notOurs, { date: '2026-11-01' });
    const req = { user: { id: mine, team_role: 'sales' } } as unknown as AuthedRequest;
    const s = customerActivity({ scope: scopeClause(req, 'c.id'), companyId: 0 }, TODAY);
    assert.ok(s.rows.some((r) => r.id === ours));
    assert.ok(!s.rows.some((r) => r.id === notOurs));
  });
});

/* ------------------------------------------------------------------ *
 * The header filters
 * ------------------------------------------------------------------ */

describe('filters', () => {
  test('the status tick list narrows to its own band', () => {
    const quiet = makeCustomer('F Quiet');
    const dormant = makeCustomer('F Dormant');
    order(quiet, { date: '2026-08-11' });
    order(dormant, { date: '2025-10-11' });
    const f = only(quiet, dormant);
    assert.deepEqual(sheet(f, {}, filters({ 'f.status': 'dormant' })).rows.map((r) => r.id), [dormant]);
    // The chip for "no order in 3 months" ticks both bands.
    assert.equal(sheet(f, {}, filters({ 'f.status': 'quiet\ndormant' })).rows.length, 2);
  });

  test('the two figures ignore the status filter, so the chips keep their number', () => {
    const quiet = makeCustomer('C Quiet');
    const dormant = makeCustomer('C Dormant');
    order(quiet, { date: '2026-08-11' });
    order(dormant, { date: '2025-10-11' });
    const s = sheet(only(quiet, dormant), {}, filters({ 'f.status': 'dormant' }));
    assert.equal(s.rows.length, 1);
    assert.equal(s.quiet_count, 2);
    assert.equal(s.dormant_count, 1);
  });

  test('the months range takes either end, and a never-ordered row is in neither', () => {
    const quiet = makeCustomer('M Quiet');
    const never = makeCustomer('M None');
    order(quiet, { date: '2026-08-11' }); // 4 months
    const f = only(quiet, never);
    const opts = { includeNever: true };
    assert.deepEqual(sheet(f, opts, filters({ 'f.months_min': '4' })).rows.map((r) => r.id), [quiet]);
    assert.deepEqual(sheet(f, opts, filters({ 'f.months_max': '4' })).rows.map((r) => r.id), [quiet]);
    assert.equal(sheet(f, opts, filters({ 'f.months_min': '5' })).rows.length, 0);
    // `Number(null)` is 0, so without the missing-number guard this row would
    // answer "quiet for at least 0 months" and appear in a range it has no
    // value for at all.
    assert.equal(sheet(f, opts, filters({ 'f.months_min': '0' })).rows.length, 1);
  });

  test('a date range leaves out the rows with no date', () => {
    const dated = makeCustomer('D Dated');
    const never = makeCustomer('D None');
    order(dated, { date: '2026-08-11' });
    const f = only(dated, never);
    const opts = { includeNever: true };
    assert.deepEqual(sheet(f, opts, filters({ 'f.last_order_from': '2026-01-01' })).rows.map((r) => r.id), [dated]);
    assert.deepEqual(sheet(f, opts, filters({ 'f.last_order_to': '2026-12-31' })).rows.map((r) => r.id), [dated]);
    assert.equal(sheet(f, opts, filters({ 'f.last_order_from': '2026-09-01' })).rows.length, 0);
  });

  test('a blank cell is a tickable value', () => {
    const named = placed('O Named', 'Kolkata', 'India', makeUser('sales', 'Sanjib Das'));
    const nobody = placed('O Nobody', 'Mumbai', 'India');
    order(named, { date: '2026-11-01' });
    order(nobody, { date: '2026-11-01' });
    const f = only(named, nobody);
    assert.deepEqual(sheet(f, {}, filters({ 'f.owner': 'Sanjib Das' })).rows.map((r) => r.id), [named]);
    // Present and empty is not absent: this asks for the rows with no owner.
    assert.deepEqual(sheet(f, {}, filters({ 'f.owner': '' })).rows.map((r) => r.id), [nobody]);
  });

  test('two filters are an and', () => {
    const a = placed('T One', 'Kolkata', 'India');
    const b = placed('T Two', 'Mumbai', 'India');
    order(a, { date: '2025-10-11' });
    order(b, { date: '2025-10-11' });
    const f = only(a, b);
    assert.equal(sheet(f, {}, filters({ 'f.status': 'dormant', 'f.city': 'Kolkata' })).rows.length, 1);
    assert.equal(sheet(f, {}, filters({ 'f.status': 'active', 'f.city': 'Kolkata' })).rows.length, 0);
  });
});

describe('the tick lists', () => {
  test('a column ignores its own filter and obeys every other', () => {
    const a = placed('X Kolkata', 'Kolkata', 'India');
    const b = placed('X Mumbai', 'Mumbai', 'India');
    order(a, { date: '2025-10-11' });  // dormant
    order(b, { date: '2026-11-01' });  // active
    const f = only(a, b);

    // Narrowed to Kolkata, the City list still offers both — or unticking it
    // could never put Mumbai back.
    const city = customerFacet(f, TODAY, 'city', {}, filters({ 'f.city': 'Kolkata' }));
    assert.deepEqual(city.values.map((v) => v.value).sort(), ['Kolkata', 'Mumbai']);

    // And it obeys a filter on another column.
    const underStatus = customerFacet(f, TODAY, 'city', {}, filters({ 'f.status': 'dormant' }));
    assert.deepEqual(underStatus.values.map((v) => v.value), ['Kolkata']);
  });

  test('it counts the rows that carry each value, and searches as a substring', () => {
    const a = placed('Y Alpha', 'Pune', 'India');
    const b = placed('Y Beta', 'Pune', 'India');
    order(a, { date: '2026-11-01' });
    order(b, { date: '2026-11-01' });
    const f = only(a, b);
    assert.deepEqual(customerFacet(f, TODAY, 'city', {}).values, [{ value: 'Pune', count: 2 }]);
    assert.equal(customerFacet(f, TODAY, 'customer', {}, undefined, { search: 'alpha' }).values.length, 1);
    assert.equal(customerFacet(f, TODAY, 'customer', {}, undefined, { search: 'nothing here' }).values.length, 0);
  });

  test('it follows the never-ordered tick, so it offers only what the sheet shows', () => {
    const never = placed('Z Never', 'Nagpur', 'India');
    const f = only(never);
    assert.equal(customerFacet(f, TODAY, 'city', {}).values.length, 0);
    assert.deepEqual(customerFacet(f, TODAY, 'city', { includeNever: true }).values, [{ value: 'Nagpur', count: 1 }]);
  });
});
