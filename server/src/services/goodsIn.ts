import { db, transaction } from '../db/connection.js';
import { nextNumber } from './numbering.js';
import { piecesPerUnit } from './procurement.js';
import { paramsFor } from './qc.js';
import { checkError, insertCheck, writeCoa, type CoaHead } from './qcCheck.js';
import { round2 } from './totals.js';
import { scopeClause } from '../middleware/scope.js';
import type { AuthedRequest } from '../middleware/auth.js';

/**
 * Certifying goods we **bought in**, inspected on arrival (2026-12-29, the
 * client, asked how to produce a COA for a traded item: *"Let's do inspect on
 * arrival with our own COA"*).
 *
 * Until now it was impossible, and deliberately so: the chain is *work order →
 * batch → COA*, a traded line raises no job (`made_here = 0`, 2026-09-11), and
 * both `batches.work_order_id` and `qc_checks.work_order_id` were NOT NULL.
 * Relaxing those two is the whole of the schema change — see `relaxNotNull` in
 * `db/connection.ts` — and a lot may now hang off a **delivery** instead.
 *
 * **The receipt already knows everything a job would have told us.** Its
 * purchase line names the product, the company and the supplier; its own row
 * carries the quantity and the date; and where the goods were bought
 * back-to-back the line names the **sales order line** they are for
 * (`po_items.order_id`/`order_line`, 2026-12-08). So a bought-in lot reaches
 * product, company, order, line and customer by the same chain a made lot
 * does, one table over, and **nothing new is typed**.
 *
 * **Everything above the lot is the same machinery**, not a second one: the
 * product's own specification, `checkError`, `writeResults`, `resultOk`, the
 * tolerance copied onto each reading, `writeCoa` and the certificate series,
 * the PDF, the register, and the correction and withdrawal routes.
 *
 * **It gates nothing**, which is the client's own answer and what keeps this
 * small. `qcBlockError` has skipped bought-in lines since 2026-09-11, so a
 * traded line ships and invoices today with no certificate and no refusal, and
 * that is unchanged. It also makes the change safe by construction: every
 * reader that cares about a gate — `lotsForLine`, `despatchBatchError`,
 * `dispositionError`, `returnBatchError`, `batchesForOrder` — joins
 * `work_orders` **INNER**, so with the column merely nullable they go on
 * ignoring a traded lot without being touched at all.
 */

export interface ReceiptFacts {
  receipt_id: number;
  date: string;
  qty: number;
  /** The arrival in pieces, or null where the line's basis carries no count. */
  qty_pcs: number | null;
  po_id: number;
  po_number: string;
  po_line: number;
  company_id: number;
  supplier_id: number | null;
  supplier_name: string;
  product_id: number | null;
  product_name: string;
  /** The order line's colour where bought back-to-back, else the catalogue's. */
  color: string;
  description: string;
  /** The sales order these goods were bought for, where the purchase names one. */
  order_id: number | null;
  order_line: number | null;
  order_number: string;
  customer_id: number | null;
  customer_name: string;
  /** The lot already opened against this delivery, if there is one. */
  batch_id: number | null;
  coa_no: string;
}

/**
 * One row joining everything a certificate needs about a delivery.
 *
 * The colour is the **order line's where there is one, else the catalogue's** —
 * `LINE_AT_POSITION`'s own rule, read here rather than restated, because a
 * product is identified by name *and* colour and the line is the more specific
 * answer. The order is reached by **position**, the chain's index rule, which
 * is what `po_items.order_line` already is.
 */
const FACTS_SQL = `
  SELECT r.id AS receipt_id, r.date, r.qty, r.po_line,
         pi.qty AS line_qty, pi.unit, pi.total_pcs, pi.pcs_per_pack,
         pi.product_id, pi.description, pi.order_id, pi.order_line,
         COALESCE(p.name, '') AS product_name, COALESCE(p.color, '') AS catalogue_color,
         po.id AS po_id, po.number AS po_number, po.company_id,
         po.supplier_id, COALESCE(s.name, '') AS supplier_name,
         COALESCE(o.number, '') AS order_number, o.customer_id,
         COALESCE(c.name, '') AS customer_name,
         COALESCE((SELECT oi.color FROM (
             SELECT oi2.order_id, oi2.color,
                    ROW_NUMBER() OVER (PARTITION BY oi2.order_id ORDER BY oi2.sort_order, oi2.id) - 1 AS pos
               FROM order_items oi2) oi
            WHERE oi.order_id = pi.order_id AND oi.pos = pi.order_line), '') AS line_color,
         b.id AS batch_id, COALESCE(b.coa_no, '') AS coa_no
    FROM po_receipts r
    JOIN purchase_orders po ON po.id = r.po_id
    LEFT JOIN (
      SELECT po_id, product_id, description, order_id, order_line, qty, unit, total_pcs, pcs_per_pack,
             ROW_NUMBER() OVER (PARTITION BY po_id ORDER BY sort_order, id) - 1 AS pos
        FROM po_items
    ) pi ON pi.po_id = r.po_id AND pi.pos = r.po_line
    LEFT JOIN products p ON p.id = pi.product_id
    LEFT JOIN suppliers s ON s.id = po.supplier_id
    LEFT JOIN orders o ON o.id = pi.order_id
    LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN batches b ON b.po_receipt_id = r.id`;

type FactRow = Record<string, unknown>;

function shape(r: FactRow): ReceiptFacts {
  const per = piecesPerUnit({
    qty: r.line_qty as number | null, unit: String(r.unit ?? ''),
    total_pcs: r.total_pcs as number | null, pcs_per_pack: r.pcs_per_pack as number | null,
  });
  const qty = Number(r.qty) || 0;
  return {
    receipt_id: Number(r.receipt_id),
    date: String(r.date ?? ''),
    qty,
    // Pieces through `piecesPerUnit`, asked rather than restated, so the
    // certificate's quantity and the dispatch queue's `received_pcs` cannot
    // disagree about one delivery. Null on a weight basis, never a guess.
    qty_pcs: per == null ? null : round2(qty * per),
    po_id: Number(r.po_id),
    po_number: String(r.po_number ?? ''),
    po_line: Number(r.po_line) || 0,
    company_id: Number(r.company_id) || 1,
    supplier_id: r.supplier_id == null ? null : Number(r.supplier_id),
    supplier_name: String(r.supplier_name ?? ''),
    product_id: r.product_id == null ? null : Number(r.product_id),
    product_name: String(r.product_name ?? ''),
    color: String(r.line_color || r.catalogue_color || ''),
    description: String(r.description ?? ''),
    order_id: r.order_id == null ? null : Number(r.order_id),
    order_line: r.order_line == null ? null : Number(r.order_line),
    order_number: String(r.order_number ?? ''),
    customer_id: r.customer_id == null ? null : Number(r.customer_id),
    customer_name: String(r.customer_name ?? ''),
    batch_id: r.batch_id == null ? null : Number(r.batch_id),
    coa_no: String(r.coa_no ?? ''),
  };
}

/** Everything a certificate needs about one delivery, or undefined. */
export function receiptFacts(receiptId: number): ReceiptFacts | undefined {
  const r = db.prepare(`${FACTS_SQL} WHERE r.id = ?`).get(receiptId) as FactRow | undefined;
  return r ? shape(r) : undefined;
}

/**
 * The synthetic "job" the shared inspection code reads.
 *
 * `specFor` wants an `order_id` and a `product_id` and nothing else, so a
 * delivery supplies both exactly as a work order does — which is the whole
 * reason the goods-in path can reuse `checkError`, `writeResults` and
 * `insertCheck` unchanged rather than growing a second quality system.
 */
export const asJob = (f: ReceiptFacts) => ({ order_id: f.order_id, product_id: f.product_id });

/**
 * The sentence to refuse certifying a delivery with, most specific first —
 * the house guard shape, so the rule is testable on its own and the screen can
 * explain it rather than keep a copy.
 */
export function goodsInError(f: ReceiptFacts | undefined, receiptId: number): string | null {
  if (!f) return 'That delivery is not on file.';
  // A purchase line may name a material instead — resin bought against the
  // factory-wide shortfall. There is no product to certify and no catalogue
  // specification to measure it against.
  if (!f.product_id) {
    return `Delivery ${receiptId} on ${f.po_number} does not name a product, so there is nothing to certify against a specification. Only a purchase line that names a catalogue product can be inspected here.`;
  }
  // The one-certificate rule, as everywhere else a number is issued here.
  if (f.coa_no) {
    return `This delivery is already certified under ${f.coa_no}. A delivery is certified once; correct or withdraw that certificate instead.`;
  }
  if (f.batch_id) {
    return `A lot has already been opened against this delivery. Inspect it from the certificate register rather than opening a second one.`;
  }
  // Silence is not a failure: nobody has said what to measure, so there is no
  // inspection to record — the `has_spec: false` rule this module states twice.
  if (!paramsFor(f.product_id, f.customer_id).length) {
    return `${f.product_name} has no quality specification, so there is nothing to measure. Write one on the product first.`;
  }
  return null;
}

export interface GoodsInRow extends ReceiptFacts {
  /** Whose specification applies — the customer's own, or the product default. */
  spec_owner: 'customer' | 'default';
}

/**
 * Deliveries waiting to be inspected: a purchase receipt of a **product** that
 * carries a specification and has no lot against it yet.
 *
 * **A product with no specification is not listed**, which is the rule that
 * kept bought-in lines off the Quality queue in the first place — listing them
 * would ask Quality to write tolerances for every traded item in the
 * catalogue. And deliberately **not** restricted to `made_here = 0`,
 * `poLinkError`'s own reading: buying in a run of something this plant
 * normally makes is ordinary, and the flag decides whether a *job* is raised
 * rather than whether a delivery may be inspected.
 *
 * Scoped where the purchase names a sales order, and group-wide where it does
 * not — a delivery bought against the factory-wide shortfall has no customer
 * to scope on, and there is nothing on such a row that belongs to one.
 */
export function goodsInQueue(req: AuthedRequest): GoodsInRow[] {
  const scope = scopeClause(req, 'o.customer_id');
  // `scopeClause` answers an empty string for a caller it does not restrict,
  // so the clause is only written where there is one — otherwise the SQL
  // reads `OR )`, which is how this was found.
  const where = ["b.id IS NULL", 'pi.product_id IS NOT NULL'];
  if (scope.sql) where.push(`(pi.order_id IS NULL OR ${scope.sql})`);
  const rows = db.prepare(
    `${FACTS_SQL} WHERE ${where.join(' AND ')} ORDER BY r.date DESC, r.id DESC`
  ).all(...(scope.params as never[])) as FactRow[];

  const out: GoodsInRow[] = [];
  for (const r of rows) {
    const f = shape(r);
    // Asked once per row and used twice: whether there is anything to measure
    // at all, and whose tolerances they are.
    if (!paramsFor(f.product_id, f.customer_id).length) continue;
    out.push({ ...f, spec_owner: ownSpec(f) });
  }
  return out;
}

/** Whether this delivery's buyer has tolerances of their own — `specOwner`'s question. */
function ownSpec(f: ReceiptFacts): 'customer' | 'default' {
  if (!f.customer_id || !f.product_id) return 'default';
  const n = db.prepare(
    'SELECT COUNT(*) AS c FROM product_qc_params WHERE product_id = ? AND customer_id = ?'
  ).get(f.product_id, f.customer_id) as { c: number };
  return n.c > 0 ? 'customer' : 'default';
}

export interface CertifyResult {
  batch_id: number;
  check_id: number;
  coa_no: string;
  passed: boolean;
}

/**
 * The one press: open the lot, record the inspection, issue the certificate.
 *
 * **One transaction**, because it is one act. And **a failing inspection keeps
 * the lot and the check and issues nothing** — `/work-orders/:id/certify`'s
 * own rule: rolling back would destroy the record of an inspection that really
 * happened, and what it leaves is a lot somebody has to decide about.
 */
export function certifyReceipt(
  f: ReceiptFacts, userId: number, body: Record<string, unknown>, head: CoaHead,
  passed: (checkId: number, batchId: number) => boolean,
): CertifyResult {
  const out = { batch_id: 0, check_id: 0, coa_no: '', passed: false };
  transaction(() => {
    const number = String(body.batch_number ?? '').trim()
      || nextNumber('batch', { companyId: f.company_id, date: f.date });
    out.batch_id = Number((db.prepare(
      `INSERT INTO batches (number, po_receipt_id, date, created_by) VALUES (?, ?, ?, ?) RETURNING id`
    ).get(number, f.receipt_id, f.date, userId) as { id: number }).id);
    out.check_id = insertCheck(userId, null, asJob(f), body, out.batch_id);
  });
  // Read outside the write, so the verdict is the one `decorate` reports on
  // screen rather than a second reading of the same rows.
  out.passed = passed(out.check_id, out.batch_id);
  if (out.passed) {
    out.coa_no = writeCoa([out.batch_id], String(body.coa_date || f.date), userId, f.company_id, head);
  }
  return out;
}

export { checkError };
