import { db } from '../db/connection.js';
import { round2 } from './totals.js';
import type { ColumnFilterSet, Facet, FilterKind } from './columnFilters.js';
import type { ReportFilter } from './reports.js';

/**
 * Who orders repeatedly, and who has stopped (2026-12-11, the user having
 * asked how to check whether a customer has repeat orders, then: *"it should
 * also tell me if a customer has not given any orders in last 3 months and
 * last 6 months"*).
 *
 * The first half the app could already answer three ways — the customer's own
 * page heads its card *Sales Orders (12)*, the order book's **Pivot** folds
 * Customer × Sales orders, and the Customer funnel narrows the lines view. The
 * **inverse** had no answer anywhere: nothing said which customers had gone
 * quiet, which is the half with money in it.
 *
 * One row per customer, flat and customer-wise with a funnel on every heading
 * — the Due sheet's own shape since 2026-12-04, and the reason this file reuses
 * that sheet's machinery rather than copying it.
 */

/** The two figures the client named. */
export const QUIET_MONTHS = 3;
export const DORMANT_MONTHS = 6;

/**
 * Exclusive bands, one word per row — the Due sheet's colour rule, so a
 * customer appears once under one heading rather than twice under two
 * overlapping ones. The **cumulative** figures the client asked for are the
 * strip's, built from these.
 */
export type ActivityBand = 'active' | 'quiet' | 'dormant' | 'never';

export const BAND_LABEL: Record<ActivityBand, string> = {
  active: 'Active',
  quiet: `Quiet (${QUIET_MONTHS}m+)`,
  dormant: `Dormant (${DORMANT_MONTHS}m+)`,
  never: 'Never ordered',
};

/** Money only adds up within one currency — `receivables.ts`'s rule. */
export interface CustomerValue { currency: string; amount: number }

export interface CustomerActivityRow {
  id: number;
  name: string;
  city: string;
  country: string;
  /** 0 for a customer taken out of use; those are off the sheet unless asked for. */
  active: number;
  owner_name: string;
  /** Orders placed, over the same set as the two dates: dated and not cancelled. */
  orders: number;
  /** `''` when there is no dated order on record. */
  first_order: string;
  last_order: string;
  /** Whole calendar months since the last order; **null** when there is none. */
  months_since: number | null;
  status: ActivityBand;
  /** Total ordered, per currency, never added across — the cell lists them. */
  value: CustomerValue[];
}

export interface CustomerActivity {
  today: string;
  quiet_months: number;
  dormant_months: number;
  /** Longest since the last order first; never-ordered last. Not paged, like every Reports sheet. */
  rows: CustomerActivityRow[];
  /**
   * The client's own two figures, **cumulative** — *no order in 3 months* is
   * quiet + dormant and *no order in 6 months* is dormant — and both measured
   * with the Status filter left out, the facet's rule, so the chips that set
   * that filter go on reading the same number once one is set.
   *
   * **Both count customers who have ordered**, never the never-ordered: *"has
   * not given any orders in the last 3 months"* is a question about a customer
   * you had, and on this book the never-ordered are ~600 imported names that
   * would bury the ~20 who actually lapsed.
   */
  quiet_count: number;
  dormant_count: number;
  /** Counted whether or not they are on the sheet, so the tick can offer a figure. */
  never_count: number;
  /** Every currency the rows carry, commonest first — the download's columns. */
  currencies: string[];
}

export interface ActivityOptions {
  /**
   * Customers with no dated order at all. **Off by default**, the client's own
   * call: the book holds ~820 customers against ~200 that have ever ordered,
   * because `customerImport` brought in every name off the order sheet — and a
   * customer who never ordered trivially satisfies *"no orders in 6 months"*.
   */
  includeNever?: boolean;
  /** Customers taken out of use (`active = 0`). Off by default: retired on purpose. */
  includeDisabled?: boolean;
}

/** The last day of a month, so an end-of-month anniversary can be recognised. */
function lastDayOf(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Whole calendar months from `from` to `to`, both `YYYY-MM-DD`.
 *
 * **Done here rather than in SQLite**, which normalises an impossible day
 * *forward* — measured on `node:sqlite`:
 *
 * ```
 * date('2026-05-31','-3 months')  =>  2026-03-03   (not 2026-02-28)
 * date('2026-03-31','-1 month')   =>  2026-03-03   (28 days, not a month)
 * ```
 *
 * So a cutoff computed that way is up to three days wrong on short months, in
 * a direction nobody could explain from the screen. This is exact, and the
 * bands read this same number, so a row reading *3 months* is precisely one
 * that has crossed the 3-month line — one rule rather than two.
 *
 * An **end-of-month** day counts as reached (31 Jan → 28 Feb is one month, not
 * nought): over-reporting dormancy by a day costs a call nobody needed to
 * make, where under-reporting means nobody calls at all. A date in the future
 * reads 0 rather than negative, and anything unreadable is null.
 */
export function monthsSince(from: string, to: string): number | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(from);
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(to);
  if (!a || !b) return null;
  const [fy, fm, fd] = [+a[1], +a[2], +a[3]];
  const [ty, tm, td] = [+b[1], +b[2], +b[3]];
  let m = (ty - fy) * 12 + (tm - fm);
  // The day of the month has not come round yet, so the last month is not
  // whole — unless the target month is too short to hold that day, in which
  // case its own last day *is* the anniversary.
  if (td < fd && td < lastDayOf(ty, tm)) m -= 1;
  return m < 0 ? 0 : m;
}

/**
 * Which band a last-order age falls in. `null` — no dated order on record — is
 * *Never ordered*: an order with no date cannot be placed on the calendar, and
 * silence is not a date.
 */
export function bandOf(months: number | null): ActivityBand {
  if (months == null) return 'never';
  if (months >= DORMANT_MONTHS) return 'dormant';
  if (months >= QUIET_MONTHS) return 'quiet';
  return 'active';
}

/**
 * The sheet's header filters — every drawn column but one.
 *
 * **Described as a reader off the row rather than as SQL**, `DUE_FILTERABLE`'s
 * own rule and for its reason: `months_since` and `status` are computed in
 * TypeScript (they have to be — see `monthsSince`), so a WHERE clause over
 * them would be a second copy of the band rule written in SQL. The rows are
 * computed first and narrowed after; `columnWhere` is the one piece of
 * `columnFilters.ts` this does not share, the reader, the vocabulary and the
 * facet's rules being the parts that are subtle rather than particular.
 *
 * **Value carries no filter**, and that is deliberate: it is a figure per
 * currency, so a single numeric range could only ever mean *some* currency —
 * and money is never compared across them here.
 *
 * `status` is the band in words, and it is the only way to ask for the
 * customers with no dated order at all, `months_since` being null on those and
 * so in no range. It is drawn on the Status heading.
 */
interface ActivityColumn {
  kind: FilterKind;
  /** What this column holds on one row — the value the cell prints, never a near one. */
  of: (r: CustomerActivityRow) => string | number | null;
}

export const CUSTOMER_FILTERABLE = {
  customer: { kind: 'values', of: (r: CustomerActivityRow) => r.name },
  city: { kind: 'values', of: (r: CustomerActivityRow) => r.city },
  country: { kind: 'values', of: (r: CustomerActivityRow) => r.country },
  owner: { kind: 'values', of: (r: CustomerActivityRow) => r.owner_name },
  orders: { kind: 'numbers', of: (r: CustomerActivityRow) => r.orders },
  first_order: { kind: 'dates', of: (r: CustomerActivityRow) => r.first_order },
  last_order: { kind: 'dates', of: (r: CustomerActivityRow) => r.last_order },
  months: { kind: 'numbers', of: (r: CustomerActivityRow) => r.months_since },
  status: { kind: 'values', of: (r: CustomerActivityRow) => r.status },
} as const satisfies Record<string, ActivityColumn>;

export type CustomerColumnKey = keyof typeof CUSTOMER_FILTERABLE;

/**
 * Does this row survive the filters? `except` leaves one column's own out,
 * which is what a tick list has to be built against — Excel's rule, so that
 * unticking something can put it back.
 *
 * Every refusal is `columnWhere`'s, read off a value instead of a column: a
 * blank cell is a tickable value, **a blank date falls in no range at all**
 * (the guard that function records finding the hard way), and — the one
 * addition here — **a missing number falls in no range either**. `months_since`
 * is null on a customer who has never ordered, and `Number(null)` is 0, so
 * without that they would answer *"quiet for at least 0 months"* and appear in
 * a range they have no value for.
 */
function customerMatches(
  r: CustomerActivityRow,
  c: ColumnFilterSet<CustomerColumnKey> | undefined,
  except?: CustomerColumnKey,
): boolean {
  if (!c) return true;
  for (const col of Object.keys(CUSTOMER_FILTERABLE) as CustomerColumnKey[]) {
    if (col === except) continue;
    const spec: ActivityColumn = CUSTOMER_FILTERABLE[col];
    const raw = spec.of(r);

    if (spec.kind === 'values') {
      const picked = c.values?.[col];
      if (picked?.length && !picked.includes(String(raw ?? ''))) return false;
      continue;
    }

    if (spec.kind === 'dates') {
      const from = c.from?.[col];
      const to = c.to?.[col];
      if (!from && !to) continue;
      const v = String(raw ?? '');
      if (v === '') return false;
      if (from && v < from) return false;
      if (to && v > to) return false;
      continue;
    }

    const min = c.min?.[col];
    const max = c.max?.[col];
    if (min === undefined && max === undefined) continue;
    if (raw == null) return false;
    const n = Number(raw);
    if (min !== undefined && !(n >= min)) return false;
    if (max !== undefined && !(n <= max)) return false;
  }
  return true;
}

/**
 * The company and the export flag, against the **order**.
 *
 * It is handed the `params` array and pushes as it emits, `bookParts`' own
 * shape: written as two statements, a clause added here and a push added
 * elsewhere is a silent shift of every parameter after it.
 */
function narrowOrders(f: ReportFilter, alias: string, params: unknown[]): string {
  let out = '';
  if (f.companyId > 0) { out += ` AND ${alias}.company_id = ?`; params.push(f.companyId); }
  if (f.isExport === 0 || f.isExport === 1) { out += ` AND ${alias}.is_export = ?`; params.push(f.isExport); }
  return out;
}

/**
 * A cancelled order is not business given — the rule `bookParts` already
 * applies. A **completed** order is the best kind and counts, which is why
 * this cannot use `statusClause`, whose blank default hides completed *and*
 * cancelled.
 *
 * An order with no date is in none of the three figures: it cannot be placed
 * on the calendar, so it can answer neither *when did they last order* nor
 * *how many*, and counting it in one but not the others would make the row
 * disagree with itself.
 */
const COUNTS_AS_ORDER = `o.status <> 'cancelled' AND NULLIF(o.date, '') IS NOT NULL`;

interface HeadRow {
  id: number; name: string; city: string; country: string; active: number;
  owner_name: string; orders: number; first_order: string; last_order: string;
}

export function customerActivity(
  f: ReportFilter,
  today: string,
  opts: ActivityOptions = {},
  cols?: ColumnFilterSet<CustomerColumnKey>,
  except?: CustomerColumnKey,
): CustomerActivity {
  /*
   * **The order filters go in the LEFT JOIN's ON, never the WHERE.** In the
   * WHERE they would drop the customer rather than their orders, so under
   * *Export* a purely domestic buyer would be absent instead of reading
   * *Never ordered* — which is the whole point of the sheet. The scope and
   * the active clause belong to the customer and so stay in the WHERE.
   *
   * Pushed in statement order: the ON clause's parameters come before the
   * WHERE's.
   */
  const params: unknown[] = [];
  const on = narrowOrders(f, 'o', params);
  const where: string[] = [];
  if (f.scope.sql) { where.push(f.scope.sql); params.push(...f.scope.params); }
  if (!opts.includeDisabled) where.push('c.active = 1');

  const heads = db.prepare(
    `SELECT c.id, c.name, COALESCE(c.city, '') AS city, COALESCE(c.country, '') AS country,
            c.active, COALESCE(u.name, '') AS owner_name,
            COUNT(o.id) AS orders,
            COALESCE(MIN(o.date), '') AS first_order,
            COALESCE(MAX(o.date), '') AS last_order
       FROM customers c
       LEFT JOIN users u ON u.id = c.owner_id
       LEFT JOIN orders o ON o.customer_id = c.id AND ${COUNTS_AS_ORDER}${on}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY c.id`
  ).all(...(params as never[])) as unknown as HeadRow[];

  /*
   * What they have ordered, per customer per currency — **one statement for
   * the whole set**, the N+1 this codebase keeps bounding, attached by id.
   * `orders.grand_total` rather than the sum of its lines: the grain here is
   * the order, so the document's own figure is the honest one — it needs no
   * charge-line rule and it agrees with the *Sales orders* view's Value
   * column.
   *
   * Scoped as well as attached only to rows the caller was already given,
   * which is `priceHistory`'s own belt-and-braces.
   */
  const vparams: unknown[] = [];
  const vwhere = [COUNTS_AS_ORDER + narrowOrders(f, 'o', vparams)];
  if (f.scope.sql) { vwhere.push(f.scope.sql); vparams.push(...f.scope.params); }
  const money = db.prepare(
    `SELECT o.customer_id AS id, COALESCE(o.currency, '') AS currency, SUM(o.grand_total) AS amount
       FROM orders o JOIN customers c ON c.id = o.customer_id
      WHERE ${vwhere.join(' AND ')}
      GROUP BY o.customer_id, o.currency`
  ).all(...(vparams as never[])) as unknown as { id: number; currency: string; amount: number }[];

  const valueOf = new Map<number, CustomerValue[]>();
  const known = new Set(heads.map((h) => h.id));
  for (const m of money) {
    if (!known.has(Number(m.id))) continue;
    const list = valueOf.get(Number(m.id)) ?? [];
    list.push({ currency: String(m.currency || ''), amount: round2(Number(m.amount) || 0) });
    valueOf.set(Number(m.id), list);
  }
  for (const list of valueOf.values()) list.sort((a, b) => b.amount - a.amount || a.currency.localeCompare(b.currency));

  const all: CustomerActivityRow[] = heads.map((h) => {
    const months = h.last_order ? monthsSince(h.last_order, today) : null;
    return {
      id: Number(h.id),
      name: String(h.name ?? ''),
      city: String(h.city ?? ''),
      country: String(h.country ?? ''),
      active: Number(h.active) === 0 ? 0 : 1,
      owner_name: String(h.owner_name ?? ''),
      orders: Number(h.orders) || 0,
      first_order: String(h.first_order ?? ''),
      last_order: String(h.last_order ?? ''),
      months_since: months,
      status: bandOf(months),
      value: valueOf.get(Number(h.id)) ?? [],
    };
  });

  const shown = (r: CustomerActivityRow) => opts.includeNever || r.status !== 'never';
  const rows = all.filter((r) => shown(r) && customerMatches(r, cols, except));

  /*
   * Longest since the last order first — the sheet opens on the customers
   * worth a call, which is what it is for. Never-ordered last, being a
   * different kind of row, then by name for a total ordering so the sheet is
   * stable (the rule `pagination.ts` states, which holds even unpaged). No
   * heading sort, the call the order book and the Due sheet both make.
   */
  rows.sort((a, b) =>
    (a.months_since == null ? 1 : 0) - (b.months_since == null ? 1 : 0)
    || (b.months_since ?? 0) - (a.months_since ?? 0)
    || a.name.localeCompare(b.name));

  // Measured with the Status filter left out, so the chips that set it go on
  // reading the same figure once one is set — `dueFacet`'s rule, one level up.
  const banded = all.filter((r) => customerMatches(r, cols, 'status'));
  const counts = new Map<string, number>();
  for (const cur of rows.flatMap((r) => r.value.map((v) => v.currency))) {
    counts.set(cur, (counts.get(cur) ?? 0) + 1);
  }

  return {
    today,
    quiet_months: QUIET_MONTHS,
    dormant_months: DORMANT_MONTHS,
    rows,
    quiet_count: banded.filter((r) => r.status === 'quiet' || r.status === 'dormant').length,
    dormant_count: banded.filter((r) => r.status === 'dormant').length,
    never_count: banded.filter((r) => r.status === 'never').length,
    // Commonest book first, the rule `currenciesByWeight` states; then by name,
    // which makes it a total ordering and so a stable one.
    currencies: [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c),
  };
}

/**
 * What one column's tick list should offer, over every *other* filter.
 *
 * Built by walking the rows rather than by grouping in SQL, for the reason
 * `CUSTOMER_FILTERABLE` gives — and that is honest here in a way it would not
 * be on a paged list: this sheet is **not paged**, so the rows it answers with
 * are the whole of it and a list measured over them is complete by
 * construction. `dueFacet`'s own call, for its own reason.
 */
export function customerFacet(
  f: ReportFilter,
  today: string,
  column: CustomerColumnKey,
  opts: ActivityOptions = {},
  cols?: ColumnFilterSet<CustomerColumnKey>,
  facetOpts: { search?: string; limit?: number } = {},
): Facet {
  const counts = new Map<string, number>();
  for (const r of customerActivity(f, today, opts, cols, column).rows) {
    const v = String(CUSTOMER_FILTERABLE[column].of(r) ?? '');
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const search = String(facetOpts.search ?? '').trim().toLowerCase();
  const values = [...counts]
    .map(([value, count]) => ({ value, count }))
    .filter((v) => !search || v.value.toLowerCase().includes(search));
  // Commonest first, so a capped list is the useful end of it; then by name,
  // which is a total ordering and so a stable one.
  values.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  return { values: values.slice(0, facetOpts.limit ?? 300), total: values.length };
}
