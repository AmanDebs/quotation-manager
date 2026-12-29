import { db } from '../db/connection.js';
import { scopeClause } from '../middleware/scope.js';
import { RECEIPT_PCS_SQL } from './procurement.js';
import { certifiedSql } from './qc.js';
import type { CoaExtra } from './batch.js';
import type { AuthedRequest } from '../middleware/auth.js';

/**
 * Every Certificate of Analysis issued, newest first.
 *
 * The counterpart to the Batches tab on a work order, which answers *has
 * **this** lot been cleared*. This answers *what have we certified*, which is
 * the question somebody chasing a shipment actually has — and which, until
 * this, could only be answered by opening every job in turn.
 *
 * **One row per certificate, not per lot**, because one number may be written
 * to several lots in one act (2026-10-16, Aglo's own cap COA covering five
 * days of two shifts). A register keyed on the lot would list that
 * consignment ten times under one number, which is the opposite of what a
 * certificate register is for. The grouping is `coa_no` **within the
 * company**, numbers being per company like every other series here — the
 * same key `buildCoaPdf` gathers a group by, so the row and the document it
 * prints can never describe different sets.
 *
 * **Nothing is stored and nothing is a second opinion.** The lots, the
 * quantity, the product and the customer are all read back through the job
 * that made them, so correcting a shift or re-pointing an order corrects the
 * register with it.
 */

/** A certificate, with everything a desk reads off a row about it. */
export interface CoaRow {
  coa_no: string;
  coa_date: string;
  /** Any lot it covers — what the PDF route is opened with; the document gathers the rest. */
  batch_id: number;
  /** The job behind that lot — where its readings are corrected. */
  work_order_id: number;
  /** Every job that made a lot of it, comma-separated as the products are. */
  work_order_numbers: string;
  /** How many: more than one means the certificate spans a split run. */
  jobs: number;
  lots: number;
  /** The lot numbers, as the certificate's own heading reads them. */
  batch_numbers: string;
  issued_by_name: string;
  approved_by: string;
  /** The buyer's own reference as typed; blank means the document falls back. */
  buyer_order: string;
  /**
   * Whatever this buyer asked to see on the page, parsed at the route
   * boundary — the dialog that corrects a certificate needs what is on it,
   * or saving would blank details nobody meant to remove.
   */
  extra: CoaExtra[];
  order_id: number;
  order_number: string;
  customer_name: string;
  /** Distinct catalogue names across the lots; a group may span two jobs of one order. */
  products: string;
  /** What every lot the certificate covers made — live output, so a scrapped lot counts for nothing. */
  qty: number;
  /** 1 once any lot of it has been named on a trip. */
  shipped: number;
  /**
   * 1 while the certificate has been withdrawn and kept — editable, printable
   * watermarked, and certifying nothing until it is issued again.
   */
  draft: number;
}

/**
 * The statement, grouped.
 *
 * `qty` sums each lot's own output rather than joining the entries in, or the
 * group would multiply: a lot with three shifts would be counted three times
 * over by every other aggregate on the row.
 */
const coaSql = `
  SELECT b.coa_no, MAX(b.coa_date) AS coa_date,
         MIN(b.id) AS batch_id,
         -- The job behind that same lot, so the register can send somebody to
         -- where the readings are corrected. A subquery rather than MIN(w.id),
         -- which would name the lowest *job* id and so a different lot's job
         -- on a group spanning two; it is well defined inside the aggregate
         -- because coa_no and company_id are the grouping keys, and it picks
         -- the lot by the same rule batch_id above does.
         (SELECT bb.work_order_id FROM batches bb
            JOIN work_orders ww ON ww.id = bb.work_order_id
           WHERE bb.coa_no = b.coa_no AND ww.company_id = COALESCE(w.company_id, po.company_id)
           ORDER BY bb.id LIMIT 1) AS work_order_id,
         COUNT(*) AS lots,
         GROUP_CONCAT(b.number, ', ') AS batch_numbers,
         COALESCE(MAX(u.name), '') AS issued_by_name,
         COALESCE(MAX(b.coa_approved_by), '') AS approved_by,
         COALESCE(MAX(b.coa_buyer_order), '') AS buyer_order,
         -- Read whole and parsed in the route; see CoaRow.extra above.
         COALESCE(MAX(b.coa_extra), '') AS extra_json,
         MAX(o.id) AS order_id, MAX(o.number) AS order_number, MAX(c.name) AS customer_name,
         -- The jobs that made these lots (2026-10-24, the client: *"show work
         -- order instead of sales order"*). Listed rather than picked, the way
         -- the lot numbers beside them are: a certificate over a run of lots
         -- can span two jobs, and naming one of them would describe half of
         -- what the document covers. The count says when that has happened,
         -- which is also what decides whether the cell can be a link.
         COALESCE(GROUP_CONCAT(DISTINCT w.number), '') AS work_order_numbers,
         COUNT(DISTINCT w.id) AS jobs,
         COALESCE(GROUP_CONCAT(DISTINCT COALESCE(NULLIF(p.name, ''), w.description, pi.description)), '') AS products,
         -- What the certificate covers: a made lot's live output, or a
         -- bought-in one's arrival. Per lot, not joined in, or the group
         -- would multiply — and RECEIPT_PCS_SQL rather than a third reading
         -- of how a purchase line converts to pieces.
         COALESCE(SUM(COALESCE(
           NULLIF((SELECT COALESCE(SUM(pe.qty_ok), 0) FROM production_entries pe
                    WHERE pe.batch_id = b.id), 0),
           ${RECEIPT_PCS_SQL('pi', 'r')}, 0)), 0) AS qty,
         MAX(CASE WHEN EXISTS (SELECT 1 FROM despatch_batches dbx WHERE dbx.batch_id = b.id)
                  THEN 1 ELSE 0 END) AS shipped,
         MAX(CASE WHEN b.coa_status = 'draft' THEN 1 ELSE 0 END) AS draft
    FROM batches b
    /*
     * **All LEFT, since 2026-12-29**, because a lot may be a delivery of
     * bought-in goods rather than a run: it has no job, no sales order where
     * the purchase was not back-to-back, and therefore no customer. Inner
     * joins hid every such certificate from its own register — which is the
     * one place somebody looks for it.
     *
     * The product and the sales order are taken from whichever side the lot
     * came from; the **work order cell is simply blank** on a traded row, the
     * absence rule this register already follows.
     */
    LEFT JOIN work_orders w ON w.id = b.work_order_id
    LEFT JOIN po_receipts r ON r.id = b.po_receipt_id
    LEFT JOIN (
      SELECT po_id, product_id, description, order_id,
             qty, unit, total_pcs, pcs_per_pack,
             ROW_NUMBER() OVER (PARTITION BY po_id ORDER BY sort_order, id) - 1 AS pos
        FROM po_items
    ) pi ON pi.po_id = r.po_id AND pi.pos = r.po_line
    LEFT JOIN purchase_orders po ON po.id = r.po_id
    LEFT JOIN orders o ON o.id = COALESCE(w.order_id, pi.order_id)
    LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN products p ON p.id = COALESCE(w.product_id, pi.product_id)
    LEFT JOIN users u ON u.id = b.coa_issued_by`;

/**
 * Which certificates, as one description shared by the list, the figure over
 * it and the download — the rule every filtered list in this app follows, so
 * none of the three can come to describe a different set from the others.
 *
 * Scoped on the order's customer like every other read that reaches an order:
 * it costs nothing today, Quality being unscoped, and is correct the day the
 * client gives Sales a cell on it.
 */
export function coaWhere(req: AuthedRequest) {
  const scope = scopeClause(req, 'o.customer_id');
  /*
   * A certificate, not a lot: a batch with no number has never had one drawn.
   *
   * **A withdrawn certificate stays on this list** (2026-10-24) — it is a
   * draft, not a deletion, and the whole point of the state is that the
   * certificate survives here as a unit to be corrected and issued again
   * rather than vanishing off the register and having to be reassembled lot
   * by lot from the Batches tab.
   */
  const where: string[] = ["b.coa_no <> ''"];
  const params: unknown[] = [];
  // A traded lot bought against the factory-wide shortfall has no customer
  // to scope on — nothing on such a row belongs to one, and hiding it would
  // hide a certificate from the person who issued it.
  if (scope.sql) { where.push(`(o.customer_id IS NULL OR ${scope.sql})`); params.push(...scope.params); }

  const eq = (key: string, col: string) => {
    if (req.query[key]) { where.push(`${col} = ?`); params.push(Number(req.query[key])); }
  };
  eq('customer_id', 'o.customer_id');
  eq('product_id', 'w.product_id');
  eq('order_id', 'w.order_id');
  if (req.query.from) { where.push('b.coa_date >= ?'); params.push(String(req.query.from)); }
  if (req.query.to) { where.push('b.coa_date <= ?'); params.push(String(req.query.to)); }
  /*
   * Export or domestic, from the **order behind the lot** — the batch's job
   * names the order, and `coaSql` already joins it, so this is one clause.
   *
   * The order's own flag, never the customer's: this desk sells abroad
   * through intermediaries registered in India, so the customer record
   * answers a different question. A WHERE on the lot is safe for the reason
   * `state` records — every lot under one number is on one order, which
   * `coaGroupError` refuses to let be otherwise — and an unknown value is
   * ignored rather than refused, so a stale link gives the whole register.
   */
  const trade = String(req.query.export ?? '');
  if (trade === '1') where.push('o.is_export = 1');
  if (trade === '0') where.push('o.is_export = 0');
  /*
   * Shipped or not — the one thing about a certificate that changes after it
   * is issued, and the reason somebody opens this list.
   *
   * **A HAVING over the group, never a WHERE on the lot**, and the difference
   * is not pedantry: a certificate covering two lots with one of them loaded
   * would, filtered on the row, be *listed* correctly and then **described
   * wrongly** — the unshipped lot dropped before the grouping, so the row
   * would read one lot and half the quantity. Found by reading the download
   * back, which is what that rule is for: the register said two lots and
   * 80,000 and the file said one and 40,000 for the same certificate.
   *
   * A certificate has gone out when **any** lot under it has, which is what
   * the `shipped` column already computes — so the filter reads that rather
   * than restating it, and the two cannot disagree.
   */
  const gone = String(req.query.shipped ?? '');
  const having = gone === '1' ? 'HAVING shipped = 1' : gone === '0' ? 'HAVING shipped = 0' : '';
  /*
   * Issued or drafted, which is what somebody opening the register to finish a
   * withdrawn certificate is looking for.
   *
   * **A WHERE on the lot is safe here where it would not be for `shipped`**,
   * and the difference is worth stating: a group's state is uniform by
   * construction — withdrawing and issuing both act on every lot under the
   * number, in one transaction — where *shipped* is true of a group when any
   * one lot has gone, so filtering that on the row would describe the group
   * wrongly. That is the defect reading the download back found.
   */
  const state = String(req.query.state ?? '');
  if (state === 'draft') where.push("b.coa_status = 'draft'");
  if (state === 'issued') where.push(certifiedSql());

  return {
    sql: `${coaSql} WHERE ${where.join(' AND ')}
          GROUP BY b.coa_no, COALESCE(w.company_id, po.company_id) ${having}`,
    params,
  };
}
