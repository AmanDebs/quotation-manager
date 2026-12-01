import { db } from '../db/connection.js';
import { round2, isPieceBasis, piecesOf } from './totals.js';

/**
 * How much of each line is in **which container**.
 *
 * A commercial invoice had exactly one packing list from the day it was
 * written: `syncPackingList` looked it up `WHERE invoice_id = ?`, and its
 * schema comment read *"one list, one container"* — which was the client's own
 * instruction of 2026-09-20, taken the day a per-line container column lasted
 * a single commit. On 2026-12-01 they put the other half of it: *"The packing
 * list should be container wise, for example a order can go in different
 * containers, so every container will have a different packing list"*. So an
 * invoice has a **set** of lists now, one per container, each with its own
 * number from the series.
 *
 * Asked before building, because the answer decides the whole shape: each
 * container's list carries **only what is in that container**, at its own
 * packed quantity per line. The alternative offered — every invoice line on
 * every list at the invoice's full quantity, with only the container number
 * and the weights differing — was declined, and rightly: a customs officer
 * opening container 2 should read container 2.
 *
 * ## One nullable column, and what its silence means
 *
 * `packing_list_items.packed_qty` is the only thing added, and the rule over
 * it is **per list rather than per row**:
 *
 * - A list where **no** row states a packed quantity prints every goods line
 *   at the invoice's own quantity. That is every list on file, and it is also
 *   the ordinary single-container shipment where nobody fills the column in —
 *   so **nothing already raised changes what it prints**, which is what made
 *   this safe to turn on.
 * - A list where **some** row states one is a container's list: it prints
 *   those rows at the stated quantity, and a line with nothing stated is not
 *   in that container and is not on its paper.
 *
 * Read per row instead, a blank could not tell *nothing in this container*
 * from *nobody has filled this in yet*, and the second reading is what every
 * list on file is. Read per invoice — "container-wise once there are two
 * lists" — adding the second list would silently change what the **first**
 * one prints, which is action at a distance on a document already issued.
 *
 * ## The unit is whatever that line's Quantity column prints
 *
 * `packed_qty` is not a second basis: it lands in the field the printer would
 * have read. A piece-basis line's column prints pieces (`piecesOf`), so the
 * figure is pieces; a weight-billed line's prints kilos against its own unit,
 * so the figure is kilos; a `box` line's prints boxes, `isPieceBasis` being
 * deliberately false for one. One column, and the screen labels each row with
 * the unit it is asking for.
 */

/** A row of a packing list, as much of it as these rules read. */
export interface PackedRow {
  qty?: number | null;
  unit?: string | null;
  total_pcs?: number | null;
  is_charge?: number | boolean;
  packed_qty?: number | null;
}

/** An invoice line, as much of it as these rules read. */
export interface BilledLine {
  description?: string | null;
  qty?: number | null;
  unit?: string | null;
  total_pcs?: number | null;
  is_charge?: number | boolean;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Is this list stated container-wise? One stated figure anywhere on it is
 * enough — see the per-list reasoning above. **A stated 0 counts**, which is
 * what lets a container added and not yet filled in start empty rather than
 * claiming the whole shipment by its silence.
 */
export const isContainerWise = (rows: PackedRow[]): boolean =>
  rows.some((r) => num(r.packed_qty) != null);

/**
 * Does this container hold any of the line? Only a positive figure, so a
 * stated **0** is not on this container's paper — a line with none of it in
 * the box is not in the box, and a new container starts at 0 on every line.
 * Silence is `false` here and is read by the caller against
 * `isContainerWise`, since on a list that states nothing every line prints.
 */
export const holdsLine = (row: PackedRow): boolean => (num(row.packed_qty) ?? 0) > 0;

/**
 * What a packing row states it holds, as the quantity fields the printer
 * reads. The stated figure goes into `total_pcs` on a piece basis and `qty`
 * otherwise, which is precisely the field `piecesOf` would have taken it from
 * — so the Quantity column, the thousand-pieces column and both totals follow
 * it without any of them learning a new rule. Nothing stated falls back to the
 * invoice line's own figures, which is what the list has always printed.
 */
export function packedQuantity(row: PackedRow, line: BilledLine | undefined): { qty: number | null; unit: string; total_pcs: number | null } {
  const unit = String(row.unit ?? line?.unit ?? 'unit');
  const stated = num(row.packed_qty);
  if (stated == null) {
    return { qty: row.qty ?? null, unit, total_pcs: line?.total_pcs ?? null };
  }
  return isPieceBasis(unit)
    ? { qty: row.qty ?? null, unit, total_pcs: stated }
    : { qty: stated, unit, total_pcs: null };
}

/**
 * What one invoice line bills, in the unit its own Quantity column prints —
 * which is the unit `packed_qty` is stated in, so the two are comparable
 * without a conversion anywhere. `null` where there is nothing to compare: a
 * charge line packs nothing, and a line stating no quantity at all states no
 * ceiling either.
 */
export function billedOn(line: BilledLine | undefined): number | null {
  if (!line || line.is_charge) return null;
  /*
   * Neither figure stated: nothing to measure against. Asked of `piecesOf`
   * alone this would come back **0** rather than null — the server's
   * `piecesOrdered` answers 0 for a line with no quantity, where the client's
   * copy answers null — and a ceiling of 0 refuses any packed quantity at all
   * on a price-only line, which `documentChecks` blocks from approval but
   * which an invoice can perfectly well be saved carrying. Found by the test
   * written to assert it was not refused.
   */
  if (line.qty == null && line.total_pcs == null) return null;
  const pcs = piecesOf(line);
  if (pcs != null) return round2(pcs);
  const q = num(line.qty);
  return q != null ? round2(q) : null;
}

/**
 * The packed quantities a save intends, one entry per packing list: `rows[i]`
 * is what that list says it holds of invoice line `i`.
 *
 * The caller assembles the **whole intended set** rather than the guard
 * reading some of it from the database, because the two callers mean different
 * things by a partial one. The invoice's own save sends every list it is about
 * to write — a list on file and absent from the body is being deleted, so
 * counting it would refuse a figure nobody is claiming — while the standalone
 * packing-list form sends one and takes the rest from `packedRowsByList`.
 * Giving the function a mode instead would be a second rule about which lists
 * count, which is how the two would come to disagree.
 */
export interface PackedSet {
  rows: (number | null | undefined)[];
}

/** What each list on file says it holds, by list id, `rows[i]` per invoice position. */
export function packedRowsByList(invoiceId: number): Map<number, (number | null)[]> {
  const rows = db.prepare(
    `SELECT pl.id AS list_id, i.sort_order, i.packed_qty
       FROM packing_lists pl
       JOIN packing_list_items i ON i.packing_list_id = pl.id
      WHERE pl.invoice_id = ?
      ORDER BY pl.id, i.sort_order, i.id`
  ).all(invoiceId) as { list_id: number; sort_order: number; packed_qty: number | null }[];

  const byList = new Map<number, (number | null)[]>();
  for (const r of rows) {
    const set = byList.get(r.list_id) ?? [];
    set[Number(r.sort_order)] = r.packed_qty;
    byList.set(r.list_id, set);
  }
  return byList;
}

/**
 * What one invoice bills per line, as the ceiling is measured. Read from the
 * stored rows, for a save that says nothing about the items; a save that does
 * send them passes `computeTotals`' own output instead — the figure about to
 * be written rather than the body's, which is `creditTotalError`'s rule about
 * the same class of guard.
 */
export const billedLinesOf = (invoiceId: number): BilledLine[] =>
  db.prepare(
    'SELECT description, qty, unit, total_pcs, is_charge FROM invoice_items WHERE invoice_id = ? ORDER BY sort_order, id'
  ).all(invoiceId) as BilledLine[];

/**
 * The containers between them may not hold more of a line than the invoice
 * bills.
 *
 * The fourth guard of this shape on a packing list's figures, after
 * `despatchLimitError`, `returnLimitError` and `creditTotalError`: a function
 * returning the sentence to refuse with, so the rule is testable without the
 * HTTP harness this codebase does not have, and the screen can explain it
 * rather than keep a copy.
 *
 * **400, not 409** — nothing conflicts with the record; the figure is simply
 * wrong, which is `despatchLimitError`'s own call about the same class of
 * mistake.
 *
 * **No tolerance**, unlike the despatch ceiling. That one is generous because
 * it measures against the **order** and Aglo's own standard clause allows
 * "(±) 10% in value and quantity" on a shipment — but a packing list describes
 * the goods *this invoice bills*, and stating more of them than the invoice
 * does is a customs discrepancy rather than an expected over-run. If 1,08,000
 * really went against a line billed at 1,00,000, the invoice is what wants
 * correcting, and the refusal says so.
 *
 * Three things it deliberately does **not** refuse, each of which would
 * otherwise have stopped ordinary work on the day it shipped:
 *
 * - **A list that states nothing claims nothing.** Every list on file states
 *   nothing, so without this the second container could never be saved until
 *   somebody had filled the first one in — the trap this codebase has built
 *   exactly once.
 * - **A charge line**, which packs nothing, and a line the invoice states no
 *   quantity for, which offers no ceiling to measure against.
 * - **Short.** Containers holding less than the invoice bills is the ordinary
 *   state of a shipment somebody is part way through recording.
 */
export function packedLimitError(lines: BilledLine[], sets: PackedSet[]): string | null {
  for (let i = 0; i < lines.length; i++) {
    const billed = billedOn(lines[i]);
    let packed = 0;
    let stated = false;
    for (const set of sets) {
      const v = num(set.rows[i]);
      if (v == null) continue;
      // A negative is unarguable whatever the line is — a container cannot
      // hold less than nothing, and the same floor `despatchLimitError` puts
      // under a trip.
      if (v < 0) return 'A packing list cannot state a negative quantity.';
      stated = true;
      packed = round2(packed + v);
    }
    if (!stated || billed == null) continue;
    if (packed > billed) {
      const name = String(lines[i].description || '').trim() || `Line ${i + 1}`;
      const word = unitWord(lines[i]);
      return `${name}: the containers between them hold ${fmt(packed)} ${word}, `
        + `but this invoice bills ${fmt(billed)}. `
        + 'Correct the packed quantities, or raise the invoice quantity if more really went.';
    }
  }
  return null;
}

/** The unit `packed_qty` is stated in for this line — what its own Quantity column prints. */
export function unitWord(line: BilledLine | undefined): string {
  if (!line) return 'pcs';
  if (piecesOf(line) != null) return 'pcs';
  const u = String(line.unit ?? '');
  return u === 'unit' ? 'pcs' : u || 'pcs';
}

/** Grouped the Indian way, matching how every other figure in the app reads. */
function fmt(n: number): string {
  return new Intl.NumberFormat('en-IN').format(round2(n));
}
