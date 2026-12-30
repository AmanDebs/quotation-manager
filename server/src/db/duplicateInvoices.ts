/**
 * What *"the same thing billed twice"* means on this book, as three questions.
 *
 * Read by `checkInvoices.ts` and by `duplicateInvoices.test.ts`.
 *
 * **It takes the database handle rather than importing `db`**, which is the one
 * structural thing to know about this file and the reason it sits here rather
 * than in `services/`. `db/connection.ts` opens the live file **read-write at
 * import time** and runs every migration as it does — so an audit that reached
 * it through any import would migrate the database it claims only to read.
 * Everything here is therefore reachable from a `DatabaseSync` opened
 * `{ readOnly: true }`, and the only import is `totals.ts`, which has none of
 * its own.
 *
 * ## The one judgement in it
 *
 * **A part shipment is not a duplicate**, and on this book it is the ordinary
 * case: one proforma carries several invoices on purpose (2026-12-29, their
 * own answer — *one invoice per shipment*), and `receivables.ts` has spread an
 * advance across them since it was written. So *"two invoices bill this order
 * line"* flags nothing by itself; it would list every part-shipped order and
 * bury the real findings, the rule `checkMadeHere.ts` states about a catalogue
 * where most rows have no recipe.
 *
 * What is reported is what can be **positively placed**, `checkBank.ts`'s own
 * rule, in three groups of falling certainty — and the printer says which is
 * which, because they want different things done about them.
 */
import { PIECES_ORDERED_SQL } from '../services/totals.js';

/** A `node:sqlite` handle, opened however the caller likes. */
interface Handle {
  prepare(sql: string): { all(...p: unknown[]): unknown[] };
}

/**
 * Which order line an invoice line bills: the stated one, else its own
 * position — `INVOICE_ORDER_LINE_SQL` in `services/documentChain.ts`.
 *
 * **Restated rather than imported**, which this codebase otherwise refuses,
 * and for the reason at the top: that module imports `db`. It is the
 * `RESULT_FAILED_SQL` exception and is paid for the same way —
 * `duplicateInvoices.test.ts` runs this walk and `billedPiecesByOrderLine`
 * over the same rows and asserts they agree line for line, so the two cannot
 * drift without a test saying so.
 */
const ORDER_LINE = (a: string) =>
  `COALESCE(${a}.order_line,`
  + ` ROW_NUMBER() OVER (PARTITION BY ${a}.invoice_id ORDER BY ${a}.sort_order, ${a}.id) - 1)`;

/** The same, on a database older than the column. */
const ORDER_LINE_BY_POSITION = (a: string) =>
  `ROW_NUMBER() OVER (PARTITION BY ${a}.invoice_id ORDER BY ${a}.sort_order, ${a}.id) - 1`;

/**
 * Their own standard quantity tolerance, restated from
 * `despatchLimits.ts`'s `OVER_TOLERANCE` for the import reason above — a
 * genuine over-shipment happens here, and their clause allows (±) 10%. The
 * test asserts the two figures are the same number.
 */
export const OVER_TOLERANCE = 0.1;

/** How far apart two invoices can be dated and still read as one pair. */
export const NEAR_DAYS = 7;

export interface OverBilledLine {
  order_id: number;
  order_number: string;
  customer: string;
  line: number;
  ordered: number;
  billed: number;
  invoices: { id: number; number: string; date: string; pcs: number }[];
}

export interface RenamedNumber {
  id: number; number: string; date: string; customer: string;
}

export interface NearPair {
  customer: string; currency: string; total: number;
  a: { id: number; number: string; date: string };
  b: { id: number; number: string; date: string };
}

export interface Findings {
  overBilled: OverBilledLine[];
  renamed: RenamedNumber[];
  nearPairs: NearPair[];
  /** For the closing line: how much of the book was looked at. */
  invoices: number;
  /** Order lines billed by more than one invoice and **within** tolerance. */
  partShipped: number;
}

/**
 * Every invoice that reaches a sales order, by either arm of the chain's own
 * walk: the invoice's own `order_id`, else backwards through the proforma's
 * `order_id` back-pointer. A `UNION`, never a `COALESCE` — an invoice whose
 * two links disagree really does bill both orders, and preferring one would
 * take a figure off the other silently (`billedPiecesByOrderLine`'s rule).
 */
const INV_ORDER = `
  SELECT id, order_id FROM commercial_invoices WHERE order_id IS NOT NULL
  UNION
  SELECT ci.id, pi.order_id
    FROM commercial_invoices ci
    JOIN proforma_invoices pi ON pi.id = ci.pi_id
   WHERE pi.order_id IS NOT NULL`;

/**
 * The audit's own *billed per order line, in pieces* for one order.
 *
 * Exported for the agreement test alone: it is what
 * `billedPiecesByOrderLine` answers, through the restated walk above, so the
 * two can be run over the same rows and held against each other.
 */
export function billedByOrderLine(db: Handle, orderId: number, hasOrderLine = true): Map<number, number> {
  const rows = db.prepare(
    `WITH billed AS (${billedSql(hasOrderLine)})
     SELECT line, SUM(pcs) AS pcs FROM billed WHERE order_id = ? GROUP BY line`
  ).all(orderId) as { line: number; pcs: number }[];
  return new Map(rows.map((r) => [Number(r.line), Number(r.pcs) || 0]));
}

/** What every invoice reaching an order has billed, per order line and invoice. */
function billedSql(hasOrderLine: boolean): string {
  const line = (hasOrderLine ? ORDER_LINE : ORDER_LINE_BY_POSITION)('ii');
  return `
    SELECT io.order_id AS order_id, il.line AS line, il.invoice_id AS invoice_id, SUM(il.pcs) AS pcs
      FROM (
        SELECT ii.invoice_id, ${line} AS line, ${PIECES_ORDERED_SQL('ii')} AS pcs
          FROM invoice_items ii
         WHERE ii.is_charge = 0
      ) il
      JOIN (${INV_ORDER}) io ON io.id = il.invoice_id
     GROUP BY io.order_id, il.line, il.invoice_id`;
}

export function findDuplicateInvoices(db: Handle, hasOrderLine = true): Findings {
  /*
   * Ordered pieces per order line. The position is numbered over **every**
   * line and the charges are dropped afterwards, which is the chain's index
   * rule: an order opening with freight has its first goods line at position
   * 1, and numbering after the filter would compare the wrong line.
   */
  const ORDERED = `
    SELECT order_id, line, pcs FROM (
      SELECT oi.order_id,
             ROW_NUMBER() OVER (PARTITION BY oi.order_id ORDER BY oi.sort_order, oi.id) - 1 AS line,
             oi.is_charge AS is_charge,
             ${PIECES_ORDERED_SQL('oi')} AS pcs
        FROM order_items oi
    ) WHERE is_charge = 0`;

  const BILLED = billedSql(hasOrderLine);

  /*
   * A line is reported only where **more than one invoice** bills it and the
   * total is past the order's own figure plus the tolerance. Both halves
   * matter: one invoice over-billing is a typo on one document, which the
   * `ci_overbilled` warning already prints on its own form, and a line billed
   * twice inside the tolerance is the part shipment this is built not to flag.
   */
  const grouped = db.prepare(`
    WITH billed AS (${BILLED}), ordered AS (${ORDERED})
    SELECT b.order_id AS order_id, b.line AS line,
           SUM(b.pcs) AS billed, COUNT(DISTINCT b.invoice_id) AS n, o.pcs AS ordered
      FROM billed b
      JOIN ordered o ON o.order_id = b.order_id AND o.line = b.line
     WHERE o.pcs > 0
     GROUP BY b.order_id, b.line
    HAVING n > 1
     ORDER BY b.order_id, b.line`
  ).all() as { order_id: number; line: number; billed: number; n: number; ordered: number }[];

  const over = grouped.filter((g) => Number(g.billed) > Number(g.ordered) * (1 + OVER_TOLERANCE));
  const partShipped = grouped.length - over.length;

  const perLine = db.prepare(`
    WITH billed AS (${BILLED})
    SELECT b.order_id AS order_id, b.line AS line, b.pcs AS pcs,
           ci.id AS id, ci.number AS number, ci.date AS date
      FROM billed b JOIN commercial_invoices ci ON ci.id = b.invoice_id
     ORDER BY ci.date, ci.id`
  ).all() as { order_id: number; line: number; pcs: number; id: number; number: string; date: string }[];

  const heads = db.prepare(
    `SELECT o.id AS id, o.number AS number, COALESCE(c.name, '') AS customer
       FROM orders o LEFT JOIN customers c ON c.id = o.customer_id`
  ).all() as { id: number; number: string; customer: string }[];
  const head = new Map(heads.map((h) => [Number(h.id), h]));

  const overBilled: OverBilledLine[] = over.map((g) => ({
    order_id: Number(g.order_id),
    order_number: head.get(Number(g.order_id))?.number ?? `order ${g.order_id}`,
    customer: head.get(Number(g.order_id))?.customer ?? '',
    line: Number(g.line),
    ordered: Number(g.ordered),
    billed: Number(g.billed),
    invoices: perLine
      .filter((r) => Number(r.order_id) === Number(g.order_id) && Number(r.line) === Number(g.line))
      .map((r) => ({ id: Number(r.id), number: String(r.number), date: String(r.date), pcs: Number(r.pcs) })),
  }));

  /*
   * Numbers the boot renamed. `enforceUniqueNumbers` suffixes `-DUP<id>` on
   * the first boot that builds the unique index over a book already holding a
   * collision, keeping the earliest row's number — so these are positively a
   * past duplicate, and they are still being sent out under a number no buyer
   * will recognise.
   */
  const renamed = db.prepare(
    `SELECT i.id AS id, i.number AS number, i.date AS date, COALESCE(c.name, '') AS customer
       FROM commercial_invoices i LEFT JOIN customers c ON c.id = i.customer_id
      WHERE i.number LIKE '%-DUP%' ORDER BY i.date, i.id`
  ).all() as unknown as RenamedNumber[];

  /*
   * Two invoices for one buyer, in one currency, for the **same total to the
   * paisa**, within a week. Suggestive rather than conclusive — a repeat order
   * for the same basket is a real thing — so it is reported as worth a look
   * and never as an error. An invoice dated blank falls in no window, the rule
   * every date range here follows, and a zero total is not a match.
   */
  const nearPairs = db.prepare(`
    SELECT COALESCE(c.name, '') AS customer, a.currency AS currency, a.grand_total AS total,
           a.id AS a_id, a.number AS a_number, a.date AS a_date,
           b.id AS b_id, b.number AS b_number, b.date AS b_date
      FROM commercial_invoices a
      JOIN commercial_invoices b
        ON b.customer_id = a.customer_id AND b.company_id = a.company_id
       AND b.currency = a.currency AND b.grand_total = a.grand_total AND b.id > a.id
      LEFT JOIN customers c ON c.id = a.customer_id
     WHERE a.grand_total > 0
       AND ABS(julianday(b.date) - julianday(a.date)) <= ${NEAR_DAYS}
     ORDER BY a.date, a.id, b.id`
  ).all() as {
    customer: string; currency: string; total: number;
    a_id: number; a_number: string; a_date: string;
    b_id: number; b_number: string; b_date: string;
  }[];

  const invoices = Number((db.prepare('SELECT COUNT(*) AS c FROM commercial_invoices')
    .all()[0] as { c: number }).c);

  /*
   * A pair already **positively placed** by the first group is not reported a
   * second time as merely worth a look: two invoices billing one order line
   * past its quantity are also, very often, the same buyer and the same total
   * days apart, and saying so twice makes the weaker group read as noise.
   */
  const placed = new Set<string>();
  for (const o of overBilled) {
    for (const a of o.invoices) {
      for (const b of o.invoices) if (a.id < b.id) placed.add(`${a.id}:${b.id}`);
    }
  }

  return {
    overBilled,
    renamed,
    partShipped,
    invoices,
    nearPairs: nearPairs
      .filter((r) => !placed.has(`${Math.min(Number(r.a_id), Number(r.b_id))}:${Math.max(Number(r.a_id), Number(r.b_id))}`))
      .map((r) => ({
        customer: String(r.customer), currency: String(r.currency), total: Number(r.total),
        a: { id: Number(r.a_id), number: String(r.a_number), date: String(r.a_date) },
        b: { id: Number(r.b_id), number: String(r.b_number), date: String(r.b_date) },
      })),
  };
}
