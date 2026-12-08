import { db } from '../db/connection.js';
import { round2, PIECES_ORDERED_SQL } from './totals.js';
import { LIVE_OK } from './production.js';
import { qcBlockError, specOwner } from './qc.js';
import { advanceBlockError } from './despatchLimits.js';
import { approvalsForOrders, deskApprovalError } from './dispatchApproval.js';
import { invoicesByLine, type InvoiceRef } from './documentChain.js';
import { boughtForLines, type BuyLine } from './procurement.js';
import { scopeClause } from '../middleware/scope.js';
import type { AuthedRequest } from '../middleware/auth.js';

/**
 * What can be loaded onto a lorry now — the queue Logistics is notified by.
 *
 * Asked for 2026-10-08: *"when a product is made and is ready for dispatch,
 * the logistics person should get a notification … and it should be connected
 * to work order also."* Production books a shift, the job moves itself to
 * `done`, and until this nothing told Logistics — who could not even open the
 * Work Orders list, holding `work_order: none` on it.
 *
 * **Nothing here is a second opinion about whether goods may ship.** This
 * asks `POST /despatches`'s own guards rather than restating them, so the
 * sentence it shows is the sentence the save would give. A queue with its own
 * rule is how a badge comes to promise what the API refuses, which this
 * codebase records as the worst way round for a guard to be wrong.
 *
 * **Almost nothing is stored.** No flag, no `notifications` table: a line
 * appears the moment the last gate clears and leaves the moment the goods go,
 * so the queue cannot come to disagree with the record — the shape the Work
 * Orders page's *"N to confirm"* queue already has, and for the same reason.
 *
 * The one exception is the **sales desk's release** (2026-10-08, the hour
 * after this shipped: *"When a product is ready, it should be first be
 * approved by the SPOC of that order, if he approves then it should go to
 * ready to dispatch tab so that logistic person can record dispatch"*), which
 * is an act rather than an observation and lives in `dispatchApproval.ts`. It
 * splits the one queue into two audiences:
 *
 * - **awaiting** — made, and the desk has not released it. The SPOC's queue.
 * - **ready** — released, and nothing else is in the way. Logistics' queue,
 *   and the only thing the sidebar badge counts.
 *
 * A line the desk has not released is still **shown to Logistics, held, with
 * the reason**: the goods are waiting on Sales rather than on the floor, and a
 * queue that simply omitted them would leave them in the yard with nothing on
 * any screen to say why.
 *
 * **The advance is a warning on that release, not a hold of its own**
 * (2026-10-17, the client with a Held list full of money: *"The dispatch
 * should not be held once it is released from awaiting approval; if advance
 * is not received the SPOC should get a warning about it but he can decide
 * whether to release it or not when he clicks the release button."*). It had
 * been a second hold beside QC, which put the decision in front of the one
 * team that cannot take it — Logistics holds `payment: none` — while the
 * person who can was looking at a release button that said nothing about
 * money. So `advance_due` rides every row as the gate's own sentence, the
 * desk is shown it at the moment of pressing Release, and the release waives
 * it in the save too (`advanceBlockError`) — or the queue would promise what
 * `POST /despatches` refuses, which is the one thing it exists not to do.
 *
 * **QC is not waivable and stays a hold.** It is the specification's own Hard
 * Stop, the save refuses it whatever the desk says, and it is Quality's call
 * rather than the desk's.
 */

/** A live job on the line, named so the queue can link to it. */
export interface ReadyJob {
  id: number;
  number: string;
  status: string;
  /**
   * Output booked against this job that is not in a batch yet.
   *
   * It is what decides whether **one press can certify** (2026-10-27): the
   * Quality queue offers *Certify* on a row only where there is something for
   * `POST /:id/certify` to sweep, since that route refuses a job whose every
   * shift is already lotted. A button that can only ever produce a refusal is
   * the form-offers-what-the-API-refuses trap this codebase records twice, and
   * this is the one fact that tells the two cases apart.
   *
   * Zero therefore means the next act is on the job — inspect the batch that
   * exists, issue its certificate, or rule on a failed one — so the queue
   * prints the hold's own sentence there instead of a button.
   */
  unlotted: number;
}

export interface ReadyLine {
  order_id: number;
  order_number: string;
  order_date: string;
  customer_name: string;
  order_line: number;
  /** The catalogue row, where the line names one — null on a custom line. */
  product_id: number | null;
  product_name: string | null;
  description: string;
  color: string;
  /**
   * The live jobs that made it. Empty on a **bought-in** line, which raises
   * none — the one case where this is not a fault, and why the Work Order
   * column reads an em-dash there rather than being absent.
   */
  jobs: ReadyJob[];
  /** `products.made_here = 0`: bought in rather than made here. */
  bought_in: boolean;
  /**
   * What the `made` figure beside it actually is — `made` on the floor,
   * `received` against a purchase raised for the line, or `ordered` where a
   * traded line has no purchase at all and so nothing to wait for. A screen
   * showing *Made* over a bought-in row would be stating the wrong fact.
   */
  supply_source: 'made' | 'received' | 'ordered';
  /** The purchase raised for this line, where there is one, with its dates. */
  buy: BuyLine | null;
  /** All in pieces, by `piecesOrdered`'s one rule. */
  ordered: number;
  made: number;
  sent: number;
  /** Released by the desk and loadable now. */
  ready: number;
  /** Made, and waiting on the desk. A line can carry both at once. */
  awaiting: number;
  /** Cumulative pieces the desk has cleared on this line. */
  approved: number;
  approved_by_name: string;
  approved_at: string;
  /** What the desk said when it released — notably that money was overridden. */
  approved_note: string;
  /** Whose order it is, from `orders.spoc` — one of the six desk names. */
  spoc: string;
  /** The order's own flag, never the customer's — a filter reads this. */
  is_export: number;
  /**
   * The commercial invoices billing **this line**, by the chain's index rule.
   *
   * Per line rather than per order, which is the whole reason it goes through
   * `invoicesByLine`: an invoice covering only the first line of a three-line
   * order must not be named against the other two. Ordinarily empty on this
   * queue and deliberately so — a certificate is wanted *before* dispatch, so
   * a line with no invoice yet is the normal case rather than a gap.
   */
  invoices: InvoiceRef[];
  /** Whether *this* caller may release it; see `deskApprovalError`. */
  may_approve: boolean;
  /** The guard's own sentence, or null when the lorry may actually leave. */
  held: string | null;
  /**
   * The QC gate's own sentence alone, where it is what is holding the line.
   *
   * `held` composes two different refusals and reads whichever is more
   * specific, which is right for Logistics — they want the reason, not its
   * provenance. Quality's own queue needs to know **which** refusal it is, and
   * re-asking `qcBlockError` to find out would be a second call with a second
   * chance to disagree with the first. So it is carried as its own fact and
   * `held` is composed from it.
   */
  qc_hold: string | null;
  /**
   * The money gate's own sentence where the order's terms are not yet met —
   * a **warning** the desk answers by releasing, never a hold. Null once the
   * terms are met, or where they ask for nothing up front.
   */
  advance_due: string | null;
}

/**
 * Every goods line of an open order, with what has been made against it and
 * what has gone — **one statement, not one per order**.
 *
 * `work_orders.order_line` and `despatch_items.order_line` are the same
 * position the whole chain is keyed on, so both fold in as grouped sub-selects
 * exactly as `orderLines.ts` does it. `LIVE_OK` rather than a raw sum of
 * `qty_ok`, so a **scrapped lot is not ready to ship** — condemned output stops
 * counting as made, which is the whole point of that expression.
 *
 * Charge lines are excluded outright, as everywhere else. Cancelled and
 * completed orders are skipped: there is nothing left to load against either.
 *
 * **A bought-in line is here too, and its supply is what arrived** (2026-12-08).
 * It was excluded outright on 2026-10-08 at the client's word — *"leave them
 * out"* — because such a line raises no job, so it was shippable from the day
 * the order was booked and would sit on the queue permanently rather than
 * ever *becoming* ready. Two things changed that reading.
 *
 * The **release** did not exist when that was said: it shipped hours later
 * the same day, and it is the event a traded line was missing. A traded line
 * now lands on the desk's queue, the desk releases it, and it leaves — which
 * is a queue that empties, the whole objection.
 *
 * And the exclusion had grown a **trap**. `POST /:id/dispatch-approval` reads
 * this function to decide what may be released, and `advanceBlockError` is
 * waived only by a release — so a traded line on an order asking for an
 * advance could not be released, could not be waived, and **could not be
 * dispatched by any route**. Measured before this: two orders with identical
 * terms and identical money owing, the made-here one shipping 201 and the
 * traded one refused 409 with no way out but recording the payment.
 *
 * So the supply of a bought-in line is, in order:
 *
 * - **what has arrived** against a purchase raised for that line
 *   (`services/procurement.ts`) — the honest mirror of the floor finishing a
 *   made line, and a dated event rather than an estimate;
 * - **what was ordered**, where no purchase names the line at all. Nothing is
 *   on order and nothing is being made, so there is nothing to wait for, and
 *   reading silence as *not ready* is what built the trap. **Stated rather
 *   than left to be discovered**: on a catalogue flagged bought-in as widely
 *   as this one, that puts every open traded line on the desk's *Awaiting
 *   approval* tab from the day its order is booked. It is one condition here
 *   to drop if that reads as noise — but it is the safe direction, nothing
 *   being left unshippable.
 *
 * A line whose purchase is **placed and not yet arrived** is in neither
 * queue, which is the case the 2026-10-08 objection was really about: there
 * is genuinely nothing to load.
 */
const CANDIDATE_SQL = `
  WITH li AS (
    SELECT oi.order_id,
           ROW_NUMBER() OVER (PARTITION BY oi.order_id ORDER BY oi.sort_order, oi.id) - 1 AS line,
           oi.product_id, oi.description, oi.color, oi.is_charge,
           COALESCE(p.made_here, 1) AS made_here,
           p.name AS product_name,
           ${PIECES_ORDERED_SQL('oi')} AS ordered
    FROM order_items oi
    LEFT JOIN products p ON p.id = oi.product_id
  )
  SELECT o.id AS order_id, o.number AS order_number, o.date AS order_date,
         o.spoc AS spoc, o.is_export AS is_export,
         c.name AS customer_name,
         li.line, li.product_id, li.product_name, li.description, li.color, li.made_here,
         li.ordered,
         COALESCE((
           SELECT SUM(${LIVE_OK('e')}) FROM production_entries e
           JOIN work_orders w ON w.id = e.work_order_id
           WHERE w.order_id = o.id AND w.order_line = li.line AND w.status <> 'cancelled'
         ), 0) AS made,
         COALESCE((
           SELECT SUM(di.qty) FROM despatch_items di
           JOIN despatches d ON d.id = di.despatch_id
           WHERE d.order_id = o.id AND di.order_line = li.line
         ), 0) AS sent
  FROM li
  JOIN orders o ON o.id = li.order_id
  LEFT JOIN customers c ON c.id = o.customer_id
  WHERE li.is_charge = 0
    AND o.status NOT IN ('cancelled', 'completed')`;

/** The live jobs on a line, for the half of this the client asked to be linked. */
function jobsByLine(orderIds: number[]): Map<string, ReadyJob[]> {
  const out = new Map<string, ReadyJob[]>();
  if (!orderIds.length) return out;
  const rows = db.prepare(
    `SELECT w.id, w.number, w.status, w.order_id, w.order_line,
            COALESCE((SELECT SUM(pe.qty_ok) FROM production_entries pe
                       WHERE pe.work_order_id = w.id AND pe.batch_id IS NULL), 0) AS unlotted
       FROM work_orders w
      WHERE w.order_id IN (${orderIds.map(() => '?').join(',')}) AND w.status <> 'cancelled'
      ORDER BY w.order_line, w.id`
  ).all(...orderIds) as
    { id: number; number: string; status: string; order_id: number; order_line: number; unlotted: number }[];
  for (const r of rows) {
    const key = `${r.order_id}:${r.order_line}`;
    const list = out.get(key) ?? [];
    list.push({ id: r.id, number: r.number, status: r.status, unlotted: Number(r.unlotted) || 0 });
    out.set(key, list);
  }
  return out;
}

/**
 * The queue, and the three counts the badges read.
 *
 * Scoped through `scopeClause` like every other read here. It binds on nobody
 * today — Logistics is unscoped and holds the only `dispatch: full` cell
 * besides the super admin's — and is written anyway for the reason
 * `exportOnlyInvoice` is kept: the rule lives where the answer is decided, so
 * giving Sales that cell later narrows this with it.
 */
export function readyLines(
  req: AuthedRequest,
  /** `orderId` narrows to one order — what a notification hook asks about. */
  opts: { companyId?: number; orderId?: number } = {},
): { rows: ReadyLine[]; ready: number; held: number; awaiting: number } {
  const scope = scopeClause(req, 'o.customer_id');
  // The dashboard narrows every figure to one selling entity; the queue's own
  // page asks about the whole group. Each company's rows partition the
  // unfiltered whole, the invariant the rest of that page is held to.
  const company = opts.companyId ? ' AND o.company_id = ?' : '';
  // One order, for a caller deciding whether a single line has just joined a
  // queue. The same rule narrowed, never a second reading of it.
  const one = opts.orderId ? ' AND o.id = ?' : '';
  const rows = db.prepare(
    `${CANDIDATE_SQL}${scope.sql ? ` AND (${scope.sql})` : ''}${company}${one}
     ORDER BY o.date DESC, o.id DESC, li.line`
  ).all(...scope.params, ...(opts.companyId ? [opts.companyId] : []), ...(opts.orderId ? [opts.orderId] : [])) as {
    order_id: number; order_number: string; order_date: string; customer_name: string | null;
    spoc: string | null; is_export: number;
    line: number; product_id: number | null; product_name: string | null;
    description: string; color: string; made_here: number;
    ordered: number; made: number; sent: number;
  }[];

  /*
   * What is ready is what has been made and not yet sent, **capped at what was
   * ordered**: an over-run is a fact about the floor, not an instruction to
   * ship more than the buyer asked for. The dispatch form's own ±10% ceiling
   * is a tolerance for what somebody types, not a target.
   */
  /*
   * What is bought for these lines, asked once for the whole queue — the N+1
   * this codebase keeps bounding. Asked over every order in the answer rather
   * than only the traded ones: a made-here line can legitimately carry a
   * purchase too (an outsourced run), and the dates are worth having there.
   */
  const buys = boughtForLines([...new Set(rows.map((r) => r.order_id))]);

  const candidates = rows
    .map((r) => {
      const ordered = round2(Number(r.ordered) || 0);
      const sent = round2(Number(r.sent) || 0);
      const buy = buys.get(`${r.order_id}:${r.line}`) ?? null;
      const boughtIn = !Number(r.made_here);
      /*
       * A made-here line's supply is its live output. A bought-in line's is
       * what arrived against the purchase raised for it, or what was ordered
       * where no purchase names it — see the rule at the head of this file.
       */
      const made = boughtIn
        ? (buy ? round2(buy.received_pcs) : ordered)
        : round2(Number(r.made) || 0);
      const supply = Math.min(made, ordered);
      const source: 'made' | 'received' | 'ordered' =
        !boughtIn ? 'made' : buy ? 'received' : 'ordered';
      return { r, ordered, made, sent, supply, boughtIn, buy, source,
               outstanding: round2(Math.max(0, supply - sent)) };
    })
    .filter((c) => c.outstanding > 0);

  const orderIds = [...new Set(candidates.map((c) => c.r.order_id))];
  const jobs = jobsByLine(orderIds);
  // What the sales desk has released, asked once for the whole queue.
  const approvals = approvalsForOrders(orderIds);
  // And which invoices bill each line -- one statement for the whole queue,
  // the N+1 this codebase keeps bounding.
  const invoices = invoicesByLine(orderIds);
  // Per order, not per line: the money gate is a fact about the whole order,
  // and asking it once per line would run it five times for one answer. Asked
  // without any lines, so it reports the shortfall rather than whether these
  // particular goods have been released — that is what the desk needs to see
  // *before* it releases them.
  const advanceDue = new Map<number, string | null>();
  for (const id of orderIds) advanceDue.set(id, advanceBlockError(id));

  const out: ReadyLine[] = candidates.map((c) => {
    const spoc = String(c.r.spoc ?? '').trim();
    const approval = approvals.get(`${c.r.order_id}:${c.r.line}`);
    const approved = approval?.qty ?? 0;

    /*
     * Three figures over one line, and the arithmetic is what makes the two
     * queues add up rather than overlap.
     *
     * `released` is what the desk has cleared, capped at what the floor has
     * actually made — approving ahead of production releases nothing. `ready`
     * is the part of that still here; `awaiting` is what is made and not
     * released, floored at what has **gone**, so withdrawing an approval after
     * a lorry has left does not put shipped goods back into anybody's queue.
     *
     * A line can carry both at once — twelve lakh released and five made
     * since — which is correct: it is on Logistics' list and back on the
     * desk's.
     */
    const released = Math.min(approved, c.supply);
    const ready = round2(Math.max(0, released - c.sent));
    const awaiting = round2(Math.max(0, c.supply - Math.max(released, c.sent)));

    /*
     * What Logistics is told. QC comes first because it is the save's own
     * guard and its sentence is the one the save would give — and because
     * saying *"awaiting Meisha"* over a line that has failed its check would
     * send somebody to chase the wrong person. The release is asked second,
     * and only where nothing at all has been cleared: a line partly released
     * is on the Ready list, where its remainder is the desk's business rather
     * than a reason the lorry cannot go.
     *
     * The advance is **not** here. It is a warning on the release, carried
     * beside this as `advance_due`, and a released line is not held by it.
     */
    const qcHold = qcBlockError(c.r.order_id, [{ order_line: c.r.line }]);
    /*
     * **QC is a warning now, not a hold** (2026-11-03, the client: *"Allow
     * dispatch without COA"*), which is the advance's own move of 2026-10-17
     * read for the other gate: `POST /despatches` no longer refuses it, so a
     * line sitting under *Held* would be a block in the one screen Logistics
     * uses over a save that would succeed — and *Held* has to go on meaning
     * *cannot be loaded* or the queue stops being worth reading.
     *
     * It is still computed, and `qc_hold` still rides the row: Logistics get
     * the amber mark beside the Ready figure, the desk gets the sentence in
     * full under the row, and the handoff mail to Quality still fires on a
     * release it names. Only the hold is gone.
     */
    const held = ready === 0 && awaiting > 0
      ? `Made, but not yet released for dispatch${spoc ? ` by ${spoc}` : ''}.`
      : null;

    return {
      order_id: c.r.order_id,
      order_number: c.r.order_number,
      order_date: c.r.order_date,
      customer_name: c.r.customer_name ?? '',
      order_line: c.r.line,
      product_id: c.r.product_id,
      product_name: c.r.product_name,
      description: c.r.description,
      color: c.r.color,
      jobs: jobs.get(`${c.r.order_id}:${c.r.line}`) ?? [],
      bought_in: c.boughtIn,
      supply_source: c.source,
      buy: c.buy,
      ordered: c.ordered,
      made: c.made,
      sent: c.sent,
      ready,
      awaiting,
      approved,
      approved_by_name: approval?.by_name ?? '',
      approved_at: approval?.at ?? '',
      approved_note: approval?.note ?? '',
      spoc,
      is_export: Number(c.r.is_export) || 0,
      invoices: invoices.get(`${c.r.order_id}:${c.r.line}`) ?? [],
      may_approve: !deskApprovalError(req, spoc),
      held,
      qc_hold: qcHold,
      advance_due: advanceDue.get(c.r.order_id) ?? null,
    };
  });

  return {
    rows: out,
    // What the badge promises, and so only what can actually be loaded.
    ready: out.filter((r) => r.ready > 0 && !r.held).length,
    held: out.filter((r) => r.held).length,
    awaiting: out.filter((r) => r.awaiting > 0).length,
  };
}

/**
 * A product that has been made and cannot be certified at all, because
 * nobody has said what to measure.
 */
export interface UnspecifiedProduct {
  product_id: number;
  product_name: string;
  /** Open order lines of it that have been made and not yet sent. */
  lines: number;
  /** Pieces made across them — what is standing there uncertifiable. */
  made: number;
  /** One of the orders, so the row can link somewhere, and who it is for. */
  order_id: number;
  customer_name: string;
}

/**
 * **What is there to certify**, in the three shapes that question has.
 *
 * 2026-11-15, walking the whole COA process end to end: the queue was the
 * lines the QC gate is **holding**, and on a book with 80,000 pieces of an
 * unspecified product made and 50,000 more made since a certificate was
 * issued, the Quality page said *"Nothing is waiting to be inspected. Every
 * line that has been made is either certified or needs no specification."*
 * Both halves were misleading, and the second was the expensive one: *needs
 * no specification* reads as a decision where it means nobody has written
 * one. Neither case was reachable from this page at all.
 *
 * So the queue answers in three parts, and they do not overlap:
 *
 * - **`rows`** — held, which is what it always was and what the count means.
 *   `qcBlockError`'s own sentence, so the queue cannot disagree with the gate.
 * - **`uncertified`** — a line with a certificate already on it and output
 *   nobody has put on one since. The gate is satisfied by **one** cleared lot
 *   (`lotsForLine`, and a partial shipment is normal), so a second run was
 *   invisible here however much of it was made. It is not held and is not
 *   drawn as held; it is the ordinary *and now certify the rest* of a job
 *   that keeps running.
 * - **`unspecified`** — made, and nothing can be certified until somebody
 *   writes the specification. Grouped **by product**, because that is the
 *   unit of the work: one specification covers every line of it, and a list
 *   per line would ask for the same thing five times.
 *
 * All three are `readyLines`' own candidates, so each inherits that function's
 * scope and its rules: goods still here (made, within what was ordered, not
 * yet sent), made-here, never a charge line, never a cancelled or completed
 * order. Goods that have **gone** are off all three — a certificate for them
 * is late rather than pending, and this is a queue of work in hand.
 */
export function qcQueue(req: AuthedRequest): {
  rows: ReadyLine[];
  uncertified: ReadyLine[];
  unspecified: UnspecifiedProduct[];
} {
  /*
   * **Export or domestic, read off the order and never the customer**
   * (2026-11-30, the client: *"In quality add export domestic filter"*).
   *
   * The customer record answers *who we invoice* rather than which book a
   * deal is on — this desk sells to Africa through Dubai and Mauritius
   * intermediaries registered in India, and their own customer import carried
   * no country column at all — so the document's own flag is the only honest
   * source. Under the same `export=1|0` key the order book, the Work Orders
   * list and the despatch register already answer to, so a habit learned on
   * one works here and a pasted link means one thing everywhere.
   *
   * Filtered **here rather than in `readyLines`**, which is shared with
   * Logistics' queue, the dashboard card, the badges and the handoff mail:
   * this is Quality's own question, and narrowing the shared rule would
   * narrow all five.
   *
   * An unknown value is **ignored rather than refused**, so a stale or
   * hand-typed link gives the whole queue instead of an empty one that reads
   * as a fault.
   */
  /*
   * `req.query?` and not `req.query.`: every route that reaches here hands
   * over a real Express request, where the object always exists — but this is
   * the only thing in this file that reads one at all, and a service that
   * crashes on a request carrying nothing to say about its own optional
   * filter is brittle for no gain. A caller with no query means no filter,
   * which is exactly what an absent key already means.
   */
  const want = String(req.query?.export ?? '');
  const all = readyLines(req).rows
    .filter((r) => (want === '1' ? r.is_export === 1 : want === '0' ? r.is_export === 0 : true))
    /*
     * **A bought-in line is not Quality's business** (2026-12-08). Such lines
     * joined `readyLines` on that date so the sales desk could release them;
     * `qcBlockError` has skipped them since 2026-09-11, because there is
     * nothing made here to have inspected and the supplier's own certificate
     * is the paper that covers them. Without this they would carry no
     * `qc_hold` and so fall into the lists below — above all into *No
     * specification yet*, which would ask Quality to write tolerances for
     * every traded item in the catalogue.
     */
    .filter((r) => !r.bought_in);
  const rows = all.filter((r) => r.qc_hold);
  const rest = all.filter((r) => !r.qc_hold);

  /*
   * Whose tolerances each line answers to. The specification in force is the
   * **order's customer's** where they have one, which is why this asks per
   * line rather than per product — `qcBlockError` reads it the same way, so a
   * line it passes over for want of a specification is a line that lands
   * below rather than one that quietly disappears.
   */
  const orderIds = [...new Set(rest.map((r) => r.order_id))];
  const customerOf = new Map<number, number | null>();
  if (orderIds.length) {
    for (const o of db.prepare(
      `SELECT id, customer_id FROM orders WHERE id IN (${orderIds.map(() => '?').join(',')})`
    ).all(...orderIds) as { id: number; customer_id: number | null }[]) {
      customerOf.set(Number(o.id), o.customer_id == null ? null : Number(o.customer_id));
    }
  }
  const specified = (r: ReadyLine) =>
    r.product_id != null && specOwner(r.product_id, customerOf.get(r.order_id) ?? null) !== 'none';

  const unlotted = (r: ReadyLine) => r.jobs.reduce((n, j) => n + (Number(j.unlotted) || 0), 0);

  const uncertified = rest.filter((r) => specified(r) && unlotted(r) > 0);

  /*
   * One row per product, not per line. A **custom line naming no product**
   * cannot appear: there is no catalogue row to write a specification
   * against, and the way out of that is to name a product on the line rather
   * than anything this list could offer.
   */
  const byProduct = new Map<number, UnspecifiedProduct>();
  for (const r of rest) {
    if (r.product_id == null || specified(r)) continue;
    const seen = byProduct.get(r.product_id);
    if (seen) {
      seen.lines += 1;
      seen.made = round2(seen.made + r.made);
      continue;
    }
    byProduct.set(r.product_id, {
      product_id: r.product_id,
      product_name: r.product_name || r.description || '',
      lines: 1,
      made: r.made,
      order_id: r.order_id,
      customer_name: r.customer_name,
    });
  }

  return {
    rows,
    uncertified,
    // Most made first: the biggest pile of uncertifiable goods is the
    // specification worth writing first.
    unspecified: [...byProduct.values()].sort((a, b) => b.made - a.made),
  };
}
