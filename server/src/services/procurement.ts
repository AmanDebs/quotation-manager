import { db } from '../db/connection.js';
import { round2, piecesOrdered, piecesPerBillingUnitOf } from './totals.js';

/**
 * What is **bought** for a sales order line — the traded half of the chain.
 *
 * Asked for 2026-12-08, the client: *"For order which are traded there is no
 * work order created, accordingly we are unable to record dispatch and
 * corresponding details, how do we factor this"*, then *"I want to track its
 * dates how do I do that"*.
 *
 * `products.made_here = 0` marks a line this plant does not make, and three
 * rules already read it: `syncOrderJobs` raises no job, `qcBlockError` asks
 * for no inspection, and `dispatchReady` left the line off both queues. Each
 * is right on its own, and together they left a traded line with **no dates,
 * no stock and no way to be released** — measured on a scratch book before
 * this was written:
 *
 * - the order book's *Start Date* / *End Date* read `null`, those columns
 *   being `JOB_START`/`JOB_END` and there being no job, with no box anywhere
 *   to type one into;
 * - Finished Goods read **−50,000** after one dispatch, nothing ever having
 *   added bought-in goods to the shelf;
 * - and a trip was refused **409** by `advanceBlockError` with no way out,
 *   since that gate is waived by the desk's release and the desk can only
 *   release what `readyLines` lists.
 *
 * **One link answers all three, because one link is the fact that was
 * missing.** `po_items` gains `order_id` and `order_line` — the sales order
 * line a purchase is raised *for* — and from it the expected date, the
 * arrival date, the stock receipt and a real *ready to dispatch* event all
 * follow. The arrival of bought-in goods is the honest mirror of the floor
 * finishing a made line, and it is a dated event rather than somebody's
 * estimate, which is why the client chose it over typing the dates on the
 * order line.
 *
 * **Both columns are nullable, and almost every purchase line leaves them
 * blank.** Buying resin against the factory-wide shortfall is the ordinary
 * case and must not change: the link is for **back-to-back** buying, where a
 * traded item is bought because a particular customer ordered it. So an
 * unlinked purchase behaves exactly as it always has, which is what made this
 * safe to turn on over a live book.
 *
 * Keyed by **position**, like every other link in this chain
 * (`work_orders.order_line`, `despatch_items.order_line`, the invoice walk):
 * `saveItems` deletes and reinserts a purchase order's lines on every save, so
 * a child row keyed on a line id would not survive one.
 */

/** A purchase raised for one sales order line, named so a screen can link to it. */
export interface BuyRef {
  po_id: number;
  number: string;
  status: string;
  /** The supplier's name, which is the fact a desk chasing it actually wants. */
  supplier_name: string;
  expected_date: string;
}

/** What is on order and what has arrived, for one sales order line. */
export interface BuyLine {
  /** Earliest purchase order date — when the buying was placed. */
  placed: string | null;
  /** Latest expected date across its purchases, or null where none states one. */
  expected: string | null;
  /** Latest arrival, or null where nothing has come in yet. */
  received: string | null;
  /** Pieces bought for this line across its purchases. */
  ordered_pcs: number;
  /** Pieces that have actually arrived. */
  received_pcs: number;
  /** Whether every linked purchase line is fully delivered. */
  complete: boolean;
  orders: BuyRef[];
}

/**
 * The dates, as a joinable subquery — the paged half.
 *
 * The order book is paged, so its dates have to come out of the same statement
 * as its rows; the **quantities** below are TypeScript, because converting a
 * receipt into pieces needs `piecesPerBillingUnitOf`'s per-line reading of
 * `box`. Two spellings of one link, kept in one file for the reason
 * `RESULT_FAILED_SQL` records about its own pair — and they answer different
 * questions rather than the same one twice, which is what keeps them from
 * drifting.
 *
 * **Grouped on its own side**, like the job-dates join it sits beside: one row
 * per (order, line) whatever the purchase count, so a line bought on two
 * purchase orders cannot multiply the row.
 *
 * A **cancelled** purchase dates nothing — it is a purchase that is not
 * happening, the rule a cancelled job already follows in `ORDER_JOB_END`.
 */
export const BUY_DATES_SQL = `
  SELECT pil.order_id, pil.order_line,
         MIN(pol.date) AS buy_placed,
         MAX(NULLIF(pol.expected_date, '')) AS buy_expected,
         MAX(rc.last_date) AS buy_received
    FROM (
      SELECT po_id, order_id, order_line,
             ROW_NUMBER() OVER (PARTITION BY po_id ORDER BY sort_order, id) - 1 AS pos
        FROM po_items
    ) pil
    JOIN purchase_orders pol ON pol.id = pil.po_id
    LEFT JOIN (
      SELECT po_id, po_line, MAX(date) AS last_date FROM po_receipts GROUP BY po_id, po_line
    ) rc ON rc.po_id = pil.po_id AND rc.po_line = pil.pos
   WHERE pil.order_id IS NOT NULL AND pol.status <> 'cancelled'
   GROUP BY pil.order_id, pil.order_line`;

/**
 * The latest date anything **bought** for this order is expected.
 *
 * A rung on `ORDER_DUE`, beside the floor's own plan and for the same reason:
 * before this, an order of nothing but traded lines had **no date anywhere**
 * — measured, `due_date: null` — so it was invisible to the dashboard's
 * *Deliveries due* card and to both Reports sheets however firmly the goods
 * were on order. It is the plant's own expectation rather than a promise to
 * the buyer, so it sits **below** the order's own two columns and below a
 * goods line's promised date, exactly where the jobs sit.
 */
export const ORDER_BUY_END = (o: string) => `(
  SELECT MAX(NULLIF(pb.expected_date, '')) FROM po_items pbi
    JOIN purchase_orders pb ON pb.id = pbi.po_id
   WHERE pbi.order_id = ${o}.id AND pb.status <> 'cancelled'
)`;

/**
 * How many pieces one unit of a purchase line is.
 *
 * `total_pcs / qty` where the line states both, which is exact and is what a
 * desk that typed boxes x pcs/box has already worked out; else the unit's own
 * basis, so a line bought `per 1000` converts at 1000 and a `box` line at its
 * own pack size. **Null on a weight basis** — money or kilos divided by
 * nothing is not a piece count, and guessing one would put a figure into the
 * dispatch queue and the stock ledger that nothing on file supports.
 */
/**
 * `piecesPerUnit` **written a second time, in SQL** (2026-12-29).
 *
 * The exception `RESULT_FAILED_SQL` established and paid for the same way:
 * the COA register's quantity is summed over the *whole filtered set* for its
 * figure, not over the page, so a traded lot's arrival cannot be converted in
 * TypeScript after the fetch without the figure and the rows disagreeing.
 * `procurement.test.ts` runs both over every basis and asserts they never
 * differ, so if one is changed and the other is not, a case says so.
 *
 * `l` is a `po_items` alias and `r` a `po_receipts` one.
 */
export const RECEIPT_PCS_SQL = (l: string, r: string) => `(
  CASE
    WHEN ${l}.qty > 0 AND ${l}.total_pcs > 0 THEN ${r}.qty * ${l}.total_pcs / ${l}.qty
    WHEN ${l}.unit = 'per 1000' THEN ${r}.qty * 1000
    WHEN ${l}.unit = 'unit' THEN ${r}.qty
    WHEN ${l}.unit = 'box' AND ${l}.pcs_per_pack > 0 THEN ${r}.qty * ${l}.pcs_per_pack
    ELSE NULL
  END)`;

export function piecesPerUnit(
  line: { qty: number | null; unit: string; total_pcs: number | null; pcs_per_pack: number | null },
): number | null {
  const qty = Number(line.qty) || 0;
  const pcs = Number(line.total_pcs) || 0;
  if (qty > 0 && pcs > 0) return pcs / qty;
  return piecesPerBillingUnitOf(line);
}

/**
 * Everything bought for these orders' lines, keyed `order:line`.
 *
 * Asked once for a whole queue or a whole page rather than once per line — the
 * N+1 this codebase keeps bounding.
 *
 * A receipt is recorded in the purchase line's **billing unit** (the Receive
 * dialog counts in it), so it is converted here and **a line whose basis
 * carries no piece count contributes none** rather than a guess: it still
 * dates the sales order line, because *when it arrives* is knowable even where
 * *how many pieces arrived* is not.
 */
export function boughtForLines(orderIds: number[]): Map<string, BuyLine> {
  const out = new Map<string, BuyLine>();
  if (!orderIds.length) return out;
  const marks = orderIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT pil.order_id, pil.order_line, pil.po_id, pil.pos,
            pil.qty, pil.unit, pil.total_pcs, pil.pcs_per_pack,
            pol.number, pol.status, pol.date AS po_date, pol.expected_date,
            s.name AS supplier_name,
            COALESCE(rc.qty, 0) AS got, rc.last_date
       FROM (
         SELECT po_id, order_id, order_line, qty, unit, total_pcs, pcs_per_pack,
                ROW_NUMBER() OVER (PARTITION BY po_id ORDER BY sort_order, id) - 1 AS pos
           FROM po_items
       ) pil
       JOIN purchase_orders pol ON pol.id = pil.po_id
       LEFT JOIN suppliers s ON s.id = pol.supplier_id
       LEFT JOIN (
         SELECT po_id, po_line, SUM(qty) AS qty, MAX(date) AS last_date
           FROM po_receipts GROUP BY po_id, po_line
       ) rc ON rc.po_id = pil.po_id AND rc.po_line = pil.pos
      WHERE pil.order_id IN (${marks}) AND pol.status <> 'cancelled'
      ORDER BY pol.date, pol.id`
  ).all(...orderIds) as {
    order_id: number; order_line: number; po_id: number; pos: number;
    qty: number | null; unit: string; total_pcs: number | null; pcs_per_pack: number | null;
    number: string; status: string; po_date: string; expected_date: string;
    supplier_name: string | null; got: number; last_date: string | null;
  }[];

  for (const r of rows) {
    const k = `${r.order_id}:${r.order_line}`;
    const b = out.get(k) ?? {
      placed: null, expected: null, received: null,
      ordered_pcs: 0, received_pcs: 0, complete: true, orders: [],
    };
    const per = piecesPerUnit(r);
    const ordered = Number(r.qty) || 0;
    const got = round2(Number(r.got) || 0);
    if (per != null) {
      b.ordered_pcs = round2(b.ordered_pcs + piecesOrdered(r));
      b.received_pcs = round2(b.received_pcs + got * per);
    }
    // Outstanding on the purchase line itself, in its own unit — the figure
    // the purchase order's own status follows, so the two cannot disagree
    // about whether a delivery is complete.
    if (ordered - got > 0.0001) b.complete = false;
    const exp = String(r.expected_date ?? '').trim();
    if (!b.placed || r.po_date < b.placed) b.placed = r.po_date;
    if (exp && (!b.expected || exp > b.expected)) b.expected = exp;
    if (r.last_date && (!b.received || r.last_date > b.received)) b.received = r.last_date;
    if (!b.orders.some((o) => o.po_id === r.po_id)) {
      b.orders.push({
        po_id: r.po_id, number: r.number, status: r.status,
        supplier_name: r.supplier_name ?? '', expected_date: exp,
      });
    }
    out.set(k, b);
  }
  return out;
}

/**
 * Whether a purchase line may be raised for this sales order line.
 *
 * The shape every guard here takes — a function returning the sentence to
 * refuse with — so the rule is testable without the HTTP harness this
 * codebase does not have and the form can explain it rather than keep a copy.
 *
 * **Both must name the same product**, which is the one thing positively
 * placeable as wrong: the dates this link produces are printed against the
 * sales order line, the arrival is what tells Logistics those goods may go,
 * and the receipt is what puts them on the shelf — so a purchase of a
 * different product would put three wrong facts on one row. A sales line
 * naming **no** product cannot be linked at all: there is no catalogue row to
 * buy, nothing to place in the stock ledger, and the way out is to name the
 * product on the line, which is the advice the Quality queue already gives
 * about its own unspecified rows.
 *
 * **A charge line is refused** — freight is not goods and is bought by nobody
 * — the rule every reader of an item table here follows.
 *
 * Deliberately **not** restricted to `made_here = 0`. Buying in a run of
 * something this plant normally makes is ordinary (an outsourced batch, a
 * shortfall covered by a supplier), and refusing it would be guessing about
 * somebody's own purchasing. The flag decides whether a *job* is raised, not
 * whether a thing may be bought.
 *
 * Scope is the **caller's**, so a purchase cannot be pointed at an order the
 * caller may not see — and 404 rather than 403, so an id cannot be probed for,
 * the rule `scopeClause` states.
 */
export function poLinkError(
  orderId: number | null,
  orderLine: number | null,
  productId: number | null,
  lineNo: number,
  visible: (orderId: number) => boolean,
): string | null {
  if (orderId == null) return null;
  if (!Number.isInteger(orderId) || orderId <= 0) {
    return `Line ${lineNo}: that is not a sales order.`;
  }
  const order = db.prepare('SELECT id, number FROM orders WHERE id = ?').get(orderId) as
    { id: number; number: string } | undefined;
  if (!order || !visible(orderId)) return `Line ${lineNo}: that sales order was not found.`;
  if (!Number.isInteger(orderLine) || (orderLine as number) < 0) {
    return `Line ${lineNo}: say which line of ${order.number} it is bought for.`;
  }
  const items = db.prepare(
    'SELECT product_id, description, is_charge FROM order_items WHERE order_id = ? ORDER BY sort_order, id'
  ).all(orderId) as { product_id: number | null; description: string; is_charge: number }[];
  const item = items[orderLine as number];
  if (!item) {
    return `Line ${lineNo}: ${order.number} has no line ${(orderLine as number) + 1}.`;
  }
  if (item.is_charge) {
    return `Line ${lineNo}: line ${(orderLine as number) + 1} of ${order.number} is a charge, not goods.`;
  }
  if (item.product_id == null) {
    return `Line ${lineNo}: line ${(orderLine as number) + 1} of ${order.number} names no catalogue product, `
      + 'so nothing can be bought against it. Name the product on that line first.';
  }
  if (productId == null) {
    return `Line ${lineNo}: name the product being bought before saying which sales order line it is for.`;
  }
  if (Number(item.product_id) !== Number(productId)) {
    const want = db.prepare('SELECT name FROM products WHERE id = ?').get(item.product_id) as { name: string } | undefined;
    return `Line ${lineNo} buys a different product from line ${(orderLine as number) + 1} of ${order.number}, `
      + `which is for ${want?.name ?? 'another product'}.`;
  }
  return null;
}
