import { db } from '../db/connection.js';
import { piecesPerBillingUnit } from './totals.js';
import { statusSqlFor } from './proformaStatus.js';
import { placeOf, destSql } from './place.js';
import type { ReportFilter, BookDoc } from './reports.js';

/**
 * What one product has been priced at, over time, and to whom
 * (2026-10-17, the user: *"show me trends of rate per unit of product x sold
 * to customer A in last 2 years along with date"*).
 *
 * The order book's Rate column answers this one row at a time and the sales
 * book answers it for what is still open; neither puts a price beside the one
 * quoted for the same thing a year earlier, which is the question.
 *
 * Three things decide the shape, and each is a departure from the sheets
 * beside it worth stating.
 *
 * **Dead documents are the point here, not noise.** `bookReport` leaves out a
 * rejected quotation because it is asking what is still live; a price history
 * that dropped them would hide exactly the rows that say *we asked this and
 * lost* — the most informative point on the chart. So every document is read,
 * live or not, each carrying its own status, and the caller narrows.
 *
 * **A rate is only comparable within one basis.** The catalogue is quoted
 * `per 1000` almost everywhere, so a line quoted per piece reads a
 * thousandfold lower against it — on a chart, a cliff that never happened.
 * Every piece-basis line is therefore normalised to **a rate per 1000
 * pieces** by `piecesPerBillingUnit`, which is `services/pdf.ts`'s own rule
 * for the proforma's rate column. A **weight-billed line is not converted** —
 * money divided by kilos is not a price per thousand pieces — and is reported
 * in its own list rather than dropped, so a product sold both ways does not
 * quietly show half its history.
 *
 * **Per currency, never across.** `receivables.ts`'s rule: one series per
 * currency, and no figure spans two.
 *
 * **And country-wise** (2026-12-10, the client: *"I want price history of a
 * product country wise also"*). Where a line is going is `placeOf`'s answer,
 * shared with the sales book rather than written again — the destination the
 * document states, else the buyer's registered country, with `country_from`
 * saying which, since on this book the two are regularly different places.
 * It is a **filter and a column**, not a series per country: the chart's one
 * line already carries the document kind in its dots, and a second dimension
 * on the same axis would fight it — the reasoning this file already records
 * about colouring by customer.
 */

export type { BookDoc };

export interface PricePoint {
  doc: BookDoc;
  doc_id: number;
  number: string;
  date: string;
  customer_id: number;
  customer_name: string;
  /** The document's own status, as that document's list prints it. */
  status: string;
  /** Still live — not cancelled, rejected, lapsed or superseded. */
  live: boolean;
  currency: string;
  color: string;
  /**
   * Where these goods are going — `placeOf`'s rule, shared with the sales
   * book so the two sheets cannot place one line under two headings.
   */
  country: string;
  /** Which fact answered: the document's destination, or the buyer's country. */
  country_from: 'destination' | 'customer' | '';
  /**
   * The earlier stages of this deal that said the same price, folded into
   * this row — empty on all but a carried-forward rate. Named rather than
   * dropped: it is one price, and which documents carried it is still a fact.
   */
  also: { doc: BookDoc; number: string; date: string }[];
  /** Which negotiation this document belongs to; the fold's own key. */
  chain: string;
  /**
   * The delivery basis the rate was quoted on — the document's own
   * `inco_terms`. Part of the price rather than decoration: $10/1000 FOB and
   * $10/1000 CIF are different offers, so a history without it can compare
   * two things that are not comparable. Blank where the document states none,
   * which is the ordinary case on a domestic sale.
   */
  inco_terms: string;
  /** The billing quantity, in the line's own basis. */
  qty: number | null;
  /** Pieces, where the basis gives any — `piecesOrdered`'s rule. */
  pieces: number | null;
  unit: string;
  /** The rate exactly as the document holds it, in its own basis. */
  unit_price: number;
  /** That rate per 1000 pieces; null on a basis that has no piece count. */
  per1000: number | null;
  amount: number;
}

export interface PriceSeries {
  currency: string;
  /** Ascending by date, then by id — a total ordering, so *first* is a fact. */
  points: PricePoint[];
  first: number;
  last: number;
  min: number;
  max: number;
  /** First to last, as a percentage; null where the first rate is zero. */
  change_pct: number | null;
}

export interface PriceHistory {
  product_id: number;
  product_name: string;
  /** One entry per currency present. Never one figure across them. */
  series: PriceSeries[];
  /**
   * Lines whose basis has no piece count (kg, tonne). Listed rather than
   * converted, and rather than dropped.
   */
  incomparable: PricePoint[];
  /**
   * Every destination this product has been priced to, for the picker.
   *
   * Measured over the whole answer **with the country filter left out** —
   * the facet rule, since a list narrowed by itself would offer only what is
   * already picked and the choice could never be undone. Blanks are left out:
   * *not stated* is not a country, and those lines still say so in the column.
   */
  countries: string[];
  /** The document kinds this caller may read — absent, not empty. */
  included: BookDoc[];
}

export interface PriceQuery {
  productId: number;
  /** 0 or absent means every customer — the spread across the book. */
  customerId?: number;
  /**
   * One destination, as `placeOf` states it. Blank means every country.
   *
   * Matched in TypeScript rather than as a WHERE clause, because the country
   * is **derived** — a SQL version would be a second copy of `placeOf`, which
   * is the one thing extracting it was meant to prevent. The row set is one
   * product's own history, so reading it whole is honest here.
   */
  country?: string;
  from?: string;
  to?: string;
  docs: BookDoc[];
}

interface Row {
  doc: BookDoc; doc_id: number; number: string; date: string;
  customer_id: number; customer_name: string; status: string; live: number;
  customer_country: string; destination: string;
  chain: string; line_id: number;
  currency: string; inco_terms: string; color: string; unit: string;
  qty: number | null; total_pcs: number | null;
  unit_price: number; amount: number;
}

/**
 * One SELECT per document kind, each joining `customers c` so that a single
 * scope clause on `c.id` covers all three — the rule `bookReport` states, and
 * what makes a part added later scoped by construction rather than by
 * remembering.
 *
 * Each carries its own `live` test, which is that document's own definition
 * and not a fourth one. Note what is deliberately **not** here: a booked
 * proforma is still a real price that was agreed, so unlike the sales book
 * this never reads `order_id`.
 */
function parts(docs: BookDoc[], productId: number, f: ReportFilter): { sql: string[]; params: unknown[] } {
  const sql: string[] = [];
  const params: unknown[] = [];

  const head = (doc: BookDoc, alias: string, status: string, live: string, chain: string) => `
    SELECT '${doc}' AS doc, ${alias}.id AS doc_id, ${alias}.number AS number, ${alias}.date AS date,
           ${chain} AS chain, it.id AS line_id,
           ${alias}.customer_id AS customer_id, COALESCE(c.name, '') AS customer_name,
           COALESCE(c.country, '') AS customer_country, ${destSql(doc, alias)} AS destination,
           ${status} AS status, ${live} AS live, ${alias}.currency AS currency,
           COALESCE(${alias}.inco_terms, '') AS inco_terms,
           COALESCE(it.color, '') AS color, COALESCE(it.unit, '') AS unit,
           it.qty AS qty, it.total_pcs AS total_pcs,
           COALESCE(it.unit_price, 0) AS unit_price, COALESCE(it.amount, 0) AS amount`;

  /*
   * Each clause is emitted **and** its parameter pushed in the same step, the
   * rule `bookParts` states: three parts share one `params`, so a clause
   * added without its push shifts every parameter after it in silence.
   *
   * The export flag is the document's own — a product priced on an export
   * order and on a domestic quotation is two sides of the same book, and each
   * point is placed by the document it was quoted on.
   */
  const tail = (table: string, fk: string, parent: string, alias: string) => {
    params.push(productId);
    let narrow = '';
    if (f.companyId > 0) { narrow += ` AND ${alias}.company_id = ?`; params.push(f.companyId); }
    if (f.isExport === 0 || f.isExport === 1) { narrow += ` AND ${alias}.is_export = ?`; params.push(f.isExport); }
    return `
      FROM ${table} it
      JOIN ${parent} ${alias} ON ${alias}.id = it.${fk}
      JOIN customers c ON c.id = ${alias}.customer_id
     WHERE COALESCE(it.is_charge, 0) = 0
       AND it.product_id = ?${narrow}`;
  };

  /*
   * **Which deal a document belongs to.** One negotiation reaches this report
   * up to three times — quoted, then proforma'd, then ordered — and the same
   * rate restated at the next stage is one price rather than three, so the
   * stages have to be recognisable as one.
   *
   * The links already exist and each kind reaches the deal differently: an
   * order prefilled from a proforma inherits that proforma's `quotation_id`
   * (`routes/orders.ts`), and where there was no quotation at all the
   * proforma's own `order_id` back-pointer is what joins the two. A document
   * that is nobody's downstream is its own chain, so a key is never shared by
   * accident.
   */
  if (docs.includes('order')) {
    const chain = `COALESCE('q' || o.quotation_id,
      'p' || (SELECT p2.id FROM proforma_invoices p2 WHERE p2.order_id = o.id LIMIT 1),
      'o' || o.id)`;
    sql.push(head('order', 'o', 'o.status', `CASE WHEN o.status <> 'cancelled' THEN 1 ELSE 0 END`, chain)
      + tail('order_items', 'order_id', 'orders', 'o'));
  }
  if (docs.includes('proforma')) {
    // The derived status, so *expired* means here what the proforma list
    // means by it — a second reading of the same dates is how two screens
    // come to disagree about which offers lapsed.
    const st = statusSqlFor('pi');
    sql.push(head('proforma', 'pi', st, `CASE WHEN pi.status <> 'cancelled' AND ${st} <> 'expired' THEN 1 ELSE 0 END`,
      `COALESCE('q' || pi.quotation_id, 'p' || pi.id)`)
      + tail('pi_items', 'pi_id', 'proforma_invoices', 'pi'));
  }
  if (docs.includes('quotation')) {
    // A superseded revision is last round's answer: a real price that really
    // was offered, so it is kept and marked rather than left out.
    sql.push(head('quotation', 'q',
      `CASE WHEN q.superseded_by IS NOT NULL THEN 'superseded' ELSE q.status END`,
      `CASE WHEN q.superseded_by IS NULL AND q.status NOT IN ('rejected', 'expired') THEN 1 ELSE 0 END`,
      `'q' || q.id`)
      + tail('quotation_items', 'quotation_id', 'quotations', 'q'));
  }
  return { sql, params };
}

/**
 * **One negotiation is one price, however many documents restated it.**
 *
 * A deal reaches this report up to three times — quoted, proforma'd, ordered
 * — and where the rate never moved those are the same entry three times
 * over: the chart plots one price as three points and the summary counts it
 * three times. So within one chain a stage that says exactly what an earlier
 * stage said is folded into it.
 *
 * **It never hides a price that differs**, which is the whole of what makes
 * it safe: quoted at ₹14 and ordered at ₹12 is two entries, and that
 * movement is the thing a price history exists to show. The identity is the
 * rate, its basis and the colour — not the quantity, which is context the
 * surviving row carries rather than a second price.
 *
 * **The furthest stage survives**, because it is the one that says what
 * happened: an order's status reads *completed* where its quotation reads
 * *accepted*, and a price that reached an order is a price somebody paid
 * rather than one offered. The stages folded in are named on the row, so
 * nothing is lost — only un-repeated.
 */
const STAGE: Record<BookDoc, number> = { quotation: 0, proforma: 1, order: 2 };

function collapseChains(points: PricePoint[]): PricePoint[] {
  // Rate, basis and colour: what decides the price point. A rate stated per
  // piece and the same money per 1000 are one price, so the normalised figure
  // keys it where there is one.
  const rate = (p: PricePoint) =>
    `${p.color}|${p.per1000 == null ? `${p.unit_price}@${p.unit}` : p.per1000}`;

  /*
   * **A document's own lines are never restatements of each other**, which is
   * what the occurrence index is for: one order can carry the same product
   * twice at one rate, and those are two entries however the chain reads.
   * So the k-th line at a rate folds onto the k-th at the next stage — the
   * chain's index rule, applied to a price.
   */
  const seen = new Map<string, number>();
  const keyOf = new Map<PricePoint, string>();
  for (const p of points) {
    const within = `${p.doc}:${p.doc_id}|${rate(p)}`;
    const nth = seen.get(within) ?? 0;
    seen.set(within, nth + 1);
    keyOf.set(p, `${p.chain}|${rate(p)}|${nth}`);
  }
  const key = (p: PricePoint) => keyOf.get(p)!;

  const best = new Map<string, PricePoint>();
  const folded = new Map<string, PricePoint[]>();
  for (const p of points) {
    const k = key(p);
    const held = best.get(k);
    if (!held) { best.set(k, p); folded.set(k, []); continue; }
    // Furthest stage wins; a tie goes to the later document, which is a total
    // ordering, so which row survives is a fact rather than a coincidence.
    const better = STAGE[p.doc] !== STAGE[held.doc]
      ? STAGE[p.doc] > STAGE[held.doc]
      : (p.date === held.date ? p.doc_id > held.doc_id : p.date > held.date);
    const list = folded.get(k)!;
    if (better) { list.push(held); best.set(k, p); } else { list.push(p); }
  }

  // Original order preserved: the caller sorted by date, and a fold must not
  // reshuffle what is left.
  const keep = new Set([...best.values()]);
  return points.filter((p) => keep.has(p)).map((p) => {
    const list = folded.get(key(p)) ?? [];
    return list.length
      ? { ...p, also: list
          .sort((a, b) => STAGE[a.doc] - STAGE[b.doc])
          .map((o) => ({ doc: o.doc, number: o.number, date: o.date })) }
      : p;
  });
}

/** The rate per 1000 pieces, or null on a basis with no piece count. */
export function per1000(unitPrice: number, unit: string): number | null {
  const per = piecesPerBillingUnit(unit);
  if (per == null || !(per > 0)) return null;
  // Rounded to four places to kill float noise: 3.017 / 1000 * 1000 comes
  // back as 3.0169999999999995, and a price list reads that as a defect.
  return Math.round((unitPrice / per) * 1000 * 10000) / 10000;
}

const piecesOf = (r: Row): number | null => {
  if (r.total_pcs != null) return Number(r.total_pcs) || 0;
  const per = piecesPerBillingUnit(r.unit);
  return per != null && r.qty != null ? Number(r.qty) * per : null;
};

export function priceHistory(f: ReportFilter, q: PriceQuery): PriceHistory {
  const product = db.prepare('SELECT id, name FROM products WHERE id = ?').get(q.productId) as
    { id: number; name: string } | undefined;

  const empty: PriceHistory = {
    product_id: q.productId,
    product_name: product?.name ?? '',
    series: [],
    incomparable: [],
    countries: [],
    included: q.docs,
  };
  if (!product || !q.docs.length) return empty;

  const built = parts(q.docs, q.productId, f);
  const where: string[] = [];
  const params: unknown[] = [...built.params];

  if (f.scope.sql) {
    // Every part joins `customers c`, so the clause the route built against
    // `c.id` is read against the union's own customer column.
    where.push(f.scope.sql.replace(/\bc\.id\b/g, 'h.customer_id'));
    params.push(...f.scope.params);
  }
  if (q.customerId && q.customerId > 0) { where.push('h.customer_id = ?'); params.push(q.customerId); }
  // A blank date is stored as text and compares as a string, so `'' <= x` is
  // true — the trap `columnWhere` records finding the hard way. Both bounds
  // therefore refuse it rather than sweeping in every undated document.
  if (q.from) { where.push(`h.date <> '' AND h.date >= ?`); params.push(q.from); }
  if (q.to) { where.push(`h.date <> '' AND h.date <= ?`); params.push(q.to); }

  const sql = `SELECT * FROM (${built.sql.join(' UNION ALL ')}) h`
    + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
    // A total ordering: without the line a document's own lines come back
    // in no stated order, which the fold below counts occurrences in.
    + ' ORDER BY h.date, h.doc_id, h.line_id';

  const rows = db.prepare(sql).all(...(params as never[])) as unknown as Row[];

  const byCurrency = new Map<string, PricePoint[]>();
  const incomparable: PricePoint[] = [];
  const kept: PricePoint[] = [];
  const seen = new Set<string>();
  const want = String(q.country ?? '').trim();

  for (const r of rows) {
    const point: PricePoint = {
      ...placeOf(r),
      doc: r.doc,
      doc_id: Number(r.doc_id),
      number: String(r.number ?? ''),
      date: String(r.date ?? ''),
      customer_id: Number(r.customer_id),
      customer_name: String(r.customer_name ?? ''),
      status: String(r.status ?? ''),
      live: Number(r.live) === 1,
      currency: String(r.currency ?? ''),
      chain: String(r.chain ?? ''),
      also: [],
      inco_terms: String(r.inco_terms ?? ''),
      color: String(r.color ?? ''),
      qty: r.qty == null ? null : Number(r.qty),
      pieces: piecesOf(r),
      unit: String(r.unit ?? ''),
      unit_price: Number(r.unit_price) || 0,
      per1000: per1000(Number(r.unit_price) || 0, String(r.unit ?? '')),
      amount: Number(r.amount) || 0,
    };
    // Recorded **before** the filter, so the picker goes on offering every
    // country and a choice can be undone — and so a weight-billed line, which
    // never reaches a series, still contributes its destination.
    seen.add(point.country);
    if (want && point.country !== want) continue;
    kept.push(point);
  }

  /*
   * Folded **before** anything is partitioned or counted, so the chart, the
   * weight-basis list and every figure over them — first, last, lowest,
   * highest and the number of points — all describe prices rather than
   * documents. Counted after, one deal recorded three times reads as three.
   */
  for (const point of collapseChains(kept)) {
    if (point.per1000 == null) { incomparable.push(point); continue; }
    const list = byCurrency.get(point.currency);
    if (list) list.push(point); else byCurrency.set(point.currency, [point]);
  }

  const series: PriceSeries[] = [...byCurrency.entries()]
    .map(([currency, points]) => {
      const rates = points.map((p) => p.per1000 as number);
      const first = rates[0];
      const last = rates[rates.length - 1];
      return {
        currency,
        points,
        first,
        last,
        min: Math.min(...rates),
        max: Math.max(...rates),
        change_pct: first > 0 ? Math.round(((last - first) / first) * 1000) / 10 : null,
      };
    })
    .sort((a, b) => a.currency.localeCompare(b.currency));

  const countries = [...seen].filter(Boolean).sort((a, b) => a.localeCompare(b));

  return { ...empty, series, incomparable, countries };
}
