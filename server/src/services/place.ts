import type { BookDoc } from './reports.js';

/**
 * Where a line is going — shared by the sales book and the price history.
 *
 * It lived in `reports.ts` until the price history wanted the same answer
 * (2026-12-10, the client: *"I want price history of a product country wise
 * also"*). Two readings of *where do these goods go* is how two sheets come
 * to place one line under two headings, so there is one — and it is moved
 * out rather than imported across, the `monthsBetween` precedent: `reports.ts`
 * does not read `priceHistory.ts` today and would stop being able to the
 * first time a sheet wants a price, which is the direction this app keeps
 * going.
 */

/** Where a line is going, and which of the two facts said so. */
export interface Place {
  /** The destination as the document states it, else the customer's country. */
  country: string;
  /** Which of the two answered. Blank where the record says neither. */
  country_from: 'destination' | 'customer' | '';
}

/**
 * The client chose the **destination**, falling back to the customer's
 * country — and the reason is one this file's neighbours already record: Aglo
 * sells to Africa through Dubai and Mauritius intermediaries who are
 * registered in India, so the customer's country answers *who we invoice*
 * rather than *where the goods go*. It is also the practical answer, the
 * customer import having carried no country column at all, which leaves that
 * field at its `'India'` default for most of the book.
 *
 * **Stated, never parsed.** A destination of *Nacala, Mozambique* groups under
 * exactly that rather than being reduced to a country name — picking a word
 * out of a port is the guess `incoBasis` records the cost of, and the desk can
 * see and correct what it typed.
 */
export function placeOf(r: { destination: string; customer_country: string }): Place {
  const dest = String(r.destination ?? '').trim();
  if (dest) return { country: dest, country_from: 'destination' };
  const home = String(r.customer_country ?? '').trim();
  if (home) return { country: home, country_from: 'customer' };
  return { country: '', country_from: '' };
}

/**
 * The column that names a destination on each document kind.
 *
 * **A quotation has none at all** — neither `port_of_discharge` nor
 * `final_destination` is on that table — so a quotation is always placed by
 * its customer, and a book of nothing but quotations reads as the countries
 * its buyers are registered in. That is the record being honest rather than a
 * gap to paper over, and it is why `country_from` rides every row.
 *
 * `orders.destination` is deliberately **not** read: that column is the
 * domestic delivery town, and the sales book has never counted it. Widening
 * it here alone would make the two sheets disagree; widening it in both is a
 * decision to take on purpose.
 */
export function destSql(doc: BookDoc, alias: string): string {
  if (doc === 'proforma') {
    return `COALESCE(NULLIF(${alias}.final_destination, ''), NULLIF(${alias}.port_of_discharge, ''), '')`;
  }
  if (doc === 'order') return `COALESCE(NULLIF(${alias}.port_of_discharge, ''), '')`;
  return `''`;
}
