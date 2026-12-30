import { db } from '../db/connection.js';
import { round2 } from './totals.js';
import { checksForWorkOrder, checksForBatches, certifiedSql, type QcCheck } from './qc.js';
import { INVOICE_ORDER_LINE_SQL } from './documentChain.js';

/**
 * A production run, and the certificate that clears it.
 *
 * The client's ERP specification of 2026-09-10 asks for two things this app
 * had no shape for: a **Finished Goods Batch** that an invoice line traces
 * back to, and a **Certificate of Analysis** issued against a passing final
 * check, without which nothing may be invoiced or gate-passed.
 *
 * **A batch hangs off a work order**, which is the only batch this app can
 * honestly hold. The spec uses two framings — a production run, and a
 * finished-goods lot picked from inventory — and only the first is buildable
 * here: there is no finished-goods ledger to pick a free-standing lot out of.
 * Through the job a batch reaches the order line, the order, the customer and
 * the product, which is the whole traceability chain §3 asks for bar the
 * dispatch leg.
 *
 * **Almost nothing is stored**, the rule `production.ts` and `stock.ts` both
 * follow. What a batch made is the sum of the shift entries filed against it,
 * so deleting a mis-keyed shift corrects the lot by construction; whether it
 * passed is read from its final check's own readings through `decorate`, so
 * there is one definition of a pass and the screen and the gate cannot
 * disagree. What *is* stored is the COA, because issuing one is an **act**
 * rather than an observation: somebody cleared this lot, on a date, under a
 * number that may already be with the customer.
 *
 * **This file may import `qc.ts` and `qc.ts` may never import this**, or the
 * two close a circle — the one `documentChain.ts` already has to work around.
 * The question the gate needs answered ("does this order line have a cleared
 * lot?") therefore lives in `qc.ts` beside the rest of that rule.
 */

export type BatchQc = 'none' | 'passed' | 'failed';

/**
 * What may be decided about a lot that failed.
 *
 * The specification's own two words — *"initiating rework or scrap
 * procedures"* — and deliberately no third. A *quarantined* value was the
 * obvious addition and would have stored something already derivable: a lot
 * that failed and carries no disposition **is** the held one, and `held` says
 * so without a second copy that could drift from it.
 *
 * **Rework needs no machinery of its own.** A lot's verdict is its latest
 * decided final check, so putting a lot back and re-inspecting it already
 * clears it — the loop was closed in `batchesFor` before this existed. What
 * was missing was the *record*: why a failed lot is still open, and who said
 * so. **Scrap is the half that moves figures**, because condemned goods stop
 * existing and everything that counts what a job has made has to agree.
 */
export const DISPOSITIONS = ['rework', 'scrapped'] as const;
export type Disposition = '' | (typeof DISPOSITIONS)[number];

export function isDisposition(v: unknown): v is Disposition {
  return v === '' || (DISPOSITIONS as readonly unknown[]).includes(v);
}

/*
 * **A certificate can carry what a particular buyer asks for** (2026-10-27,
 * the client: *"COA - optional field to be add : Customer may want specific
 * details to be added like Purchase order"*). Every other cell in that header
 * is derived from the record or is one of the three somebody types, and that
 * is the right default — a header assembled from the book cannot disagree
 * with it. What it cannot do is answer a requirement nobody here invented:
 * one buyer wants their own order number on the page, the next their material
 * code, the next a shelf life. Those are facts about the agreement rather
 * than about the lot, so nothing in this database holds them and no amount of
 * deriving will.
 *
 * **Label and value, not a block of text.** The header is a grid of labelled
 * cells, so an addition has to be one too or it reads as a note stuck to a
 * table; and a label is what makes the value mean anything to whoever reads
 * the certificate. Capped at six, which is two more rows of that grid — past
 * that it is a second document rather than a few details.
 *
 * Stored as JSON on the batch, the `bank_accounts` and `column_config` rule:
 * it is a list whose length nobody can predict, parsed at the boundary, and a
 * table of two strings keyed on a certificate would be a join to maintain for
 * a thing that is only ever read whole.
 */
export type CoaExtra = { label: string; value: string };

/** Two more rows of the certificate's three-column header. */
export const MAX_COA_EXTRA = 6;

const str = (v: unknown) => (v == null ? '' : String(v)).trim();

/**
 * Read the stored column back. **Never throws**: a row hand-written, restored
 * from a backup or left by an older client is data rather than vocabulary, so
 * anything that is not a usable pair is passed over — the rule the permission
 * loader states about a level it does not know. A certificate printing one
 * detail short is survivable; a PDF route answering 500 is not.
 */
export function parseCoaExtra(raw: unknown): CoaExtra[] {
  let rows: unknown = raw;
  // The stored column is a string; a request body and an already-parsed row
  // are the list itself. One function for both, so there is one definition of
  // what a usable pair is — and it is idempotent, which is what lets a reader
  // ask it without first knowing which of the two it is holding.
  if (raw == null || typeof raw === 'string') {
    const text = str(raw);
    if (!text) return [];
    try {
      rows = JSON.parse(text);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => {
      const o = (r ?? {}) as Record<string, unknown>;
      return { label: str(o.label), value: str(o.value) };
    })
    .filter((r) => r.label && r.value)
    .slice(0, MAX_COA_EXTRA);
}

/**
 * Refuse what was sent, in the shape every guard in this module has — a
 * function returning the sentence to refuse with, so the rule is testable
 * without the HTTP harness this codebase does not have.
 *
 * **A row with nothing in it is dropped and a half-filled one is refused**,
 * which is `despatchBatchError`'s own split read for a different shape: the
 * form carries an empty pair the moment somebody presses *add*, so dropping
 * that loses nothing anybody meant, where dropping a label whose value was
 * forgotten would print a certificate missing the detail it was being added
 * for, with nothing afterwards to say so. A labelled cell with no value is
 * also a dead box on the page, which the notify parties' own rule refuses.
 */
export function coaExtraError(rows: unknown): string | null {
  if (!Array.isArray(rows)) return 'Extra certificate details must be a list.';
  if (rows.length > MAX_COA_EXTRA) {
    return `A certificate carries at most ${MAX_COA_EXTRA} extra details; ${rows.length} were sent.`;
  }
  const seen = new Set<string>();
  for (const r of rows) {
    const o = (r ?? {}) as Record<string, unknown>;
    const label = str(o.label);
    const value = str(o.value);
    if (!label && !value) continue;
    if (!label) return `"${value}" has no label, so there is nothing to call it on the certificate.`;
    if (!value) return `"${label}" has no value, and a labelled cell with nothing in it prints as a blank box.`;
    if (label.length > 60) return `"${label.slice(0, 20)}…" is too long for a label on the certificate.`;
    if (value.length > 200) return `The value under "${label}" is too long to print in one cell.`;
    // Two cells reading the same label leave *which of these is it* unanswerable
    // — the question a repeated reference always raises here.
    const key = label.toLowerCase();
    if (seen.has(key)) return `"${label}" is named twice.`;
    seen.add(key);
  }
  return null;
}

/** What gets written, once `coaExtraError` has passed it. */
export function cleanCoaExtra(rows: unknown): string {
  const kept = parseCoaExtra(rows);
  return kept.length ? JSON.stringify(kept) : '';
}

export interface Batch {
  id: number;
  number: string;
  /**
   * The job that made this lot, or **null** where it is a delivery of goods
   * bought in and `po_receipt_id` names it instead (2026-12-29). Exactly one
   * of the two is set.
   */
  work_order_id: number | null;
  po_receipt_id: number | null;
  date: string;
  notes: string;
  /** Blank until a COA has been drawn for this lot. */
  coa_no: string;
  coa_date: string;
  /**
   * `'draft'` while a certificate has been withdrawn but kept, `''` otherwise
   * — and `''` on every row that predates the column, so silence means
   * issued. See `schema.sql`; the pair is read through `cleared` below.
   */
  coa_status: string;
  coa_issued_by: number | null;
  coa_issued_by_name: string | null;
  /** The second signatory, as the certificate prints it. */
  coa_approved_by: string;
  /** The buyer's own reference, typed; blank falls back — see `schema.sql`. */
  coa_buyer_order: string;
  /** Whatever this buyer asked to see on the page — see `CoaExtra`. */
  coa_extra: CoaExtra[];
  /**
   * Which header cells print and what was typed over the record, as stored —
   * raw JSON, read through `parseCoaHeader`. It stays a string here because
   * `services/coaHeader.ts` imports this file, so the parse cannot live on
   * this side of it; nothing but that service and the route guarding it ever
   * looks inside.
   */
  coa_header: string;
  /** Derived from the shift entries filed against this lot. */
  made: number;
  rejected: number;
  entries: number;
  /** The checks that name this batch — the *final* ones, in the spec's sense. */
  final_checks: QcCheck[];
  /**
   * The latest **decided** final check's verdict, or `none`.
   *
   * Latest rather than "any passed", which is what `qcBlockError` asks of a
   * job: a job accumulates in-process checks and one pass is evidence the line
   * can be made, while a batch is a thing that is re-tested after rework and
   * the last word about it is the one that counts. A check with nothing
   * measured is not a verdict at all — `decorate`'s rule, not a second one.
   */
  qc: BatchQc;
  /**
   * A COA has been **issued** for this lot — the spec's *QC_PASSED with a
   * valid COA attached*, and the one definition every rule about goods
   * leaving reads. A lot under a **draft** certificate is not cleared: the QC
   * gate holds it, no lorry takes it and no invoice bills it, or draft mode
   * would be a way around the Hard Stop.
   */
  cleared: boolean;
  /** A certificate has been drawn for this lot and withdrawn, not discarded. */
  coa_draft: boolean;
  /**
   * What was decided about a lot that failed: '' , 'rework' or 'scrapped'.
   * Blank on every lot that never failed, and on one that failed and is still
   * waiting for somebody to decide — which is what `held` reports.
   */
  disposition: Disposition;
  disposition_date: string;
  disposition_by_name: string | null;
  disposition_note: string;
  /**
   * Failed its final check, and nobody has said what to do about it.
   *
   * Derived rather than a fourth stored value: a "quarantined" state would be
   * a second name for the absence of a decision, and two ways of saying one
   * thing is how the two come to disagree. This is the figure the dashboard
   * counts, because a condemned lot nobody has ruled on is exactly the row
   * that sits for a month.
   */
  held: boolean;
  /** Condemned. The goods no longer exist, so no roll-up counts them. */
  scrapped: boolean;
  /**
   * The trips this lot travelled on — §3's last leg, read backwards.
   *
   * Empty is the ordinary state and means nothing beyond "not named on a trip
   * yet": naming lots on a dispatch is optional, so this can never be read as
   * *this lot has not shipped*, only as *nobody recorded it against one*.
   */
  trips: BatchTrip[];
  /**
   * The credit notes this lot was named on as returned — the trips read the
   * other way. Every note naming it whatever its approval, so the screen can
   * say a return is drafted; `returned` below counts only the approved.
   */
  returns: BatchReturn[];
  /**
   * Named on an **approved** return credit note. The one fact that lets a
   * dispatched lot be scrapped: the goods are physically back, so condemning
   * them no longer drops the order's figure for goods the buyer still holds.
   * Only approved, the rule `CREDITED_SQL` states — a drafted return is not
   * yet a return.
   */
  returned: boolean;
}

/** A credit note one lot came back on. */
export interface BatchReturn {
  credit_note_id: number;
  number: string;
  date: string;
  approval_status: string;
  invoice_number: string;
}

const num = (v: unknown) => round2(Number(v) || 0);

/** Every lot on one job, oldest first, each with its own figures. */
/**
 * The company and the sales order a lot belongs to, **through either path**
 * (2026-12-29): the job that made it, or the delivery it arrived on.
 *
 * Written once as SQL because four things ask — the group walk, the group
 * guard, the register and the certificate header — and four copies of *how a
 * lot reaches its company* is how a certificate would come to be gathered
 * over one set and printed over another. The purchase side indexes
 * `po_items` by **position**, which is what `po_receipts.po_line` is, the
 * chain's own index rule.
 */
const PO_LINE_OF = (b: string) => `
  SELECT pi.* FROM po_receipts r
    JOIN (SELECT po_id, order_id, order_line, product_id,
                 ROW_NUMBER() OVER (PARTITION BY po_id ORDER BY sort_order, id) - 1 AS pos
            FROM po_items) pi ON pi.po_id = r.po_id AND pi.pos = r.po_line
   WHERE r.id = ${b}.po_receipt_id`;

export const LOT_COMPANY = (b: string) => `COALESCE(
  (SELECT w.company_id FROM work_orders w WHERE w.id = ${b}.work_order_id),
  (SELECT po.company_id FROM po_receipts r JOIN purchase_orders po ON po.id = r.po_id
    WHERE r.id = ${b}.po_receipt_id))`;

export const LOT_ORDER = (b: string) => `COALESCE(
  (SELECT w.order_id FROM work_orders w WHERE w.id = ${b}.work_order_id),
  (SELECT order_id FROM (${PO_LINE_OF(b)})))`;

/**
 * **Which line of that order**, through the same two paths — the job's own
 * `order_line`, or the purchase line's. Written beside `LOT_ORDER` rather
 * than separately: a reader asking which order a lot is on and which line of
 * it must get both from one walk, or it would place a lot on one order and a
 * line of another.
 */
export const LOT_ORDER_LINE = (b: string) => `COALESCE(
  (SELECT w.order_line FROM work_orders w WHERE w.id = ${b}.work_order_id),
  (SELECT order_line FROM (${PO_LINE_OF(b)})))`;

/** A job somebody cancelled made nothing anybody can certify; a delivery has no job. */
const LOT_NOT_CANCELLED = (b: string) =>
  `COALESCE((SELECT w.status FROM work_orders w WHERE w.id = ${b}.work_order_id), '') <> 'cancelled'`;

const BATCH_ROWS = `SELECT b.*, u.name AS coa_issued_by_name, du.name AS disposition_by_name
       FROM batches b
       LEFT JOIN users u ON u.id = b.coa_issued_by
       LEFT JOIN users du ON du.id = b.disposition_by`;

export function batchesFor(workOrderId: number): Batch[] {
  const rows = db.prepare(
    `${BATCH_ROWS} WHERE b.work_order_id = ? ORDER BY b.date, b.id`
  ).all(workOrderId) as Record<string, unknown>[];
  if (!rows.length) return [];

  const output = new Map<number, { ok: number; rej: number; n: number }>();
  for (const r of db.prepare(
    `SELECT batch_id, COALESCE(SUM(qty_ok), 0) AS ok, COALESCE(SUM(qty_reject), 0) AS rej,
            COUNT(*) AS n
       FROM production_entries WHERE work_order_id = ? AND batch_id IS NOT NULL
      GROUP BY batch_id`
  ).all(workOrderId) as { batch_id: number; ok: number; rej: number; n: number }[]) {
    output.set(Number(r.batch_id), { ok: Number(r.ok), rej: Number(r.rej), n: Number(r.n) });
  }

  // Asked once for the job rather than once per lot — the N+1 this codebase
  // keeps bounding — and through `checksForWorkOrder`, so a final check is
  // judged by exactly the arithmetic the Quality tab shows.
  return decorateBatches(rows, output, checksForWorkOrder(workOrderId));
}

/**
 * The lot opened against one **delivery** of bought-in goods (2026-12-29).
 *
 * The same shape and the same `decorateBatches`, so a traded lot reads
 * exactly as a made one does on every screen. Two things differ, and both
 * follow from there being no job: what it **made** is the arrival quantity
 * rather than a sum of shift entries, and its checks are found by **lot**
 * rather than by job, there being no job to key on.
 *
 * `made` is supplied by the caller rather than read here, because converting
 * a receipt to pieces is `piecesPerUnit`'s job and `services/goodsIn.ts` owns
 * that side of the chain — this file may not import it without closing a
 * circle.
 */
export function batchesForReceipt(receiptId: number, madePcs: number | null): Batch[] {
  const rows = db.prepare(
    `${BATCH_ROWS} WHERE b.po_receipt_id = ? ORDER BY b.date, b.id`
  ).all(receiptId) as Record<string, unknown>[];
  if (!rows.length) return [];
  const output = new Map<number, { ok: number; rej: number; n: number }>();
  for (const r of rows) output.set(Number(r.id), { ok: madePcs ?? 0, rej: 0, n: madePcs == null ? 0 : 1 });
  return decorateBatches(rows, output, checksForBatches(rows.map((r) => Number(r.id))));
}

/**
 * Row → `Batch`, shared by both sides so a lot reads the same whichever it
 * came from. `checks` arrives either keyed by job (one list for the whole
 * job, filtered per lot below) or by lot.
 */
function decorateBatches(
  rows: Record<string, unknown>[],
  output: Map<number, { ok: number; rej: number; n: number }>,
  checks: QcCheck[] | Map<number, QcCheck[]>,
): Batch[] {
  // Where each lot went, and whether it came back — one query for the set,
  // the same one-query rule.
  const trips = tripsForBatches(rows.map((r) => Number(r.id)));
  const returns = returnsForBatches(rows.map((r) => Number(r.id)));

  return rows.map((r) => {
    const id = Number(r.id);
    const made = output.get(id) ?? { ok: 0, rej: 0, n: 0 };
    const mine = Array.isArray(checks)
      ? checks.filter((c) => Number((c as unknown as { batch_id: unknown }).batch_id) === id)
      : checks.get(id) ?? [];
    const decided = mine.filter((c) => c.passed !== null);
    const last = decided[decided.length - 1];
    const qc: BatchQc = !last ? 'none' : last.passed ? 'passed' : 'failed';
    const disposition = (isDisposition(r.disposition) ? r.disposition : '') as Disposition;
    return {
      id,
      number: String(r.number ?? ''),
      work_order_id: r.work_order_id == null ? null : Number(r.work_order_id),
      po_receipt_id: r.po_receipt_id == null ? null : Number(r.po_receipt_id),
      date: String(r.date ?? ''),
      notes: String(r.notes ?? ''),
      coa_no: String(r.coa_no ?? ''),
      coa_date: String(r.coa_date ?? ''),
      coa_status: String(r.coa_status ?? ''),
      coa_issued_by: r.coa_issued_by == null ? null : Number(r.coa_issued_by),
      coa_issued_by_name: r.coa_issued_by_name == null ? null : String(r.coa_issued_by_name),
      coa_approved_by: String(r.coa_approved_by ?? ''),
      coa_buyer_order: String(r.coa_buyer_order ?? ''),
      coa_extra: parseCoaExtra(r.coa_extra),
      coa_header: String(r.coa_header ?? ''),
      made: num(made.ok),
      rejected: num(made.rej),
      entries: made.n,
      final_checks: mine,
      qc: qc as BatchQc,
      // The TypeScript half of `certifiedSql` — one rule, two spellings, with
      // a case asserting they agree over every state a lot can be in.
      cleared: String(r.coa_no ?? '') !== '' && String(r.coa_status ?? '') !== 'draft',
      coa_draft: String(r.coa_no ?? '') !== '' && String(r.coa_status ?? '') === 'draft',
      disposition,
      disposition_date: String(r.disposition_date ?? ''),
      disposition_by_name: r.disposition_by_name == null ? null : String(r.disposition_by_name),
      disposition_note: String(r.disposition_note ?? ''),
      held: qc === 'failed' && disposition === '',
      scrapped: disposition === 'scrapped',
      trips: trips.get(id) ?? [],
      returns: returns.get(id) ?? [],
      returned: (returns.get(id) ?? []).some((n) => n.approval_status === 'approved'),
    };
  });
}

/**
 * One lot, with the same figures its own list gives it — whichever list that
 * is. A lot opened against a delivery has no job to look it up through, so it
 * is read back through the receipt instead.
 *
 * The traded side takes `madePcs` from the caller for the reason
 * `batchesForReceipt` states; `null` leaves the quantity unknown rather than
 * reporting nought, which is the right answer for a caller that only wants
 * the certificate fields.
 */
export function batchById(id: number, madePcs: number | null = null): Batch | undefined {
  const row = db.prepare('SELECT work_order_id, po_receipt_id FROM batches WHERE id = ?').get(id) as
    { work_order_id: number | null; po_receipt_id: number | null } | undefined;
  if (!row) return undefined;
  return row.work_order_id != null
    ? batchesFor(Number(row.work_order_id)).find((b) => b.id === id)
    : batchesForReceipt(Number(row.po_receipt_id), madePcs).find((b) => b.id === id);
}

/**
 * Why this lot cannot be renamed, or null.
 *
 * A lot's number is a free-text field until it is on paper somewhere, and
 * then it is fixed — the rule every issued number here follows. Three pieces
 * of paper can carry it, and each is a reason on its own: the **certificate**
 * states the batch it covers, the **challan** prints the lots that travelled
 * (`despatch_batches`), and the **credit note** the lots that came back. A
 * lot renamed after any of those makes "which lot does this document mean"
 * unanswerable, which is the one thing a traceability number exists to
 * answer. Refused with the document named, most recent kind first; the date
 * and the notes stay editable, being nobody else's record.
 */
export function renameError(id: number, newNumber: unknown): string | null {
  if (newNumber === undefined || newNumber === null) return null;
  const b = batchById(id);
  if (!b) return 'Batch not found.';
  const after = String(newNumber).trim();
  if (!after || after === b.number) return null;
  if (b.cleared || b.coa_draft) {
    return `Batch ${b.number} is named on ${b.coa_draft ? 'draft ' : ''}certificate ${b.coa_no}, `
      + 'so its number cannot be changed.';
  }
  if (b.trips.length) {
    return `Batch ${b.number} is named on ${b.trips[0].reference}, so its number cannot be changed.`;
  }
  if (b.returns.length) {
    return `Batch ${b.number} is named on credit note ${b.returns[0].number}, so its number cannot be changed.`;
  }
  return null;
}

/**
 * Why a Certificate of Analysis cannot be issued for this lot, or null.
 *
 * Shaped like `qcBlockError`, `lockError` and `incompleteError` — a function
 * returning the sentence to refuse with, so the rule is testable without the
 * HTTP harness this codebase does not have.
 *
 * The order matters: the most specific reason is the one worth reading. **A
 * lot already certified is never certified again**, the rule every issued
 * number in this app follows — the certificate may be with the customer, and
 * a second one under a new number would make "which COA covers this box"
 * unanswerable. **A lot on a draft** is spoken for by that number. The rest
 * are about the lot's own state and are `lotNotCertifiable`'s, re-issuing a
 * draft being their second caller.
 */
export function coaBlockError(id: number): string | null {
  const b = batchById(id);
  if (!b) return 'Batch not found.';
  if (b.cleared) {
    return `Batch ${b.number} was already certified as ${b.coa_no}. A certificate is issued once.`;
  }
  /*
   * **A lot on a withdrawn certificate is spoken for** (2026-10-24). A draft
   * still carries its number, and that number is what holds its group
   * together — so writing a second one over this lot would silently split the
   * draft, leaving a certificate that no longer covers what it says it does.
   * The way on is to issue that draft or discard it, which the register
   * offers on the row, so this names both.
   */
  if (b.coa_draft) {
    return `Batch ${b.number} is on draft certificate ${b.coa_no}. `
      + 'Issue that certificate or discard it before certifying this batch again.';
  }
  return lotNotCertifiable(b);
}

/**
 * The three refusals that are about the **state of the lot** rather than
 * about a number already on it — nothing booked, nothing decided, or decided
 * against.
 *
 * Split out when re-issuing a draft became a second caller (2026-10-24).
 * `coaBlockError` asks it after its own two, and `coaReissueError` asks it
 * alone, because a draft's lots are already carrying the number those two
 * branches are about. One definition of *may this lot be certified at all*,
 * or the two doors would come to disagree about a scrapped lot.
 */
function lotNotCertifiable(b: Batch): string | null {
  /*
   * **Condemned is final while it stands.** A scrapped lot may not be
   * certified however its checks later read — which matters, because a lot's
   * verdict is its *latest decided* check, so re-inspecting a scrapped lot
   * would otherwise walk it straight back to a certificate. The way out is to
   * withdraw the scrap decision, which is a thing somebody does on purpose and
   * which the trail records, not a thing a fresh reading does silently.
   *
   * It is asked **before** the three below for the same reason it used to be
   * asked first here: a scrapped lot with a passing check reads fine to every
   * other test in this function.
   */
  if (b.scrapped) {
    return `Batch ${b.number} was scrapped, so it cannot be certified. `
      + 'Withdraw the scrap decision first if that was recorded in error.';
  }
  if (b.entries === 0) {
    return `Nothing has been booked into batch ${b.number} yet, so there is nothing to certify.`;
  }
  if (b.qc === 'none') {
    return `Batch ${b.number} has had no final quality check. `
      + 'Record one against this batch before issuing a certificate.';
  }
  if (b.qc === 'failed') {
    return `The final quality check on batch ${b.number} did not pass, so it cannot be certified.`;
  }
  return null;
}

/**
 * Every lot one certificate covers, oldest number first.
 *
 * A COA number is what the document is about, not the lot it was opened from
 * — one number may be written to several — so everything that acts on a
 * certificate acts on this set. Gathered by number **within the company**,
 * numbers being per company like every other series here, and ordered by the
 * lot's own number so a range reads the way the paper writes it.
 *
 * One definition, four readers: the PDF gathers what it prints, and the edit,
 * the withdrawal and the re-issue below change what it describes. A second
 * copy of this walk is how a certificate would come to be printed over one set
 * and corrected over another.
 *
 * **Gathered on the number, not on `cleared`** (2026-10-24): a withdrawn
 * certificate is a draft that still carries its number, and every one of
 * those four has to reach its lots — a draft nobody could gather is a draft
 * nobody could issue or discard, which is the trap this whole state exists to
 * avoid. The state is uniform across a group, both moves acting on the whole
 * of it, so the set is the same either way.
 */
export function lotsUnderCoa(batchId: number): Batch[] {
  const b = batchById(batchId);
  if (!b || !b.coa_no) return [];
  const ids = db.prepare(
    `SELECT b.id FROM batches b
      WHERE b.coa_no = ?
        AND ${LOT_COMPANY('b')} = (SELECT ${LOT_COMPANY('bb')} FROM batches bb WHERE bb.id = ?)
      ORDER BY b.number, b.id`
  ).all(b.coa_no, batchId) as { id: number }[];
  const group = ids.map((r) => batchById(Number(r.id))).filter((x): x is Batch => !!x);
  return group.length ? group : [b];
}

/**
 * Why this certificate can no longer be corrected or withdrawn, or null.
 *
 * **Issuing one is an act and correcting one is the same act done again**, so
 * this is the rule `renameError` states about a lot's own number, read for
 * the number on the certificate: it is free until it is on paper somewhere
 * else, and then it is fixed. Two documents can carry it — the **challan**
 * prints the lots that travelled and the **credit note** the lots that came
 * back — and once either has, changing the date or the approver would leave
 * the buyer holding paper that disagrees with this book, while withdrawing it
 * would leave a challan naming a certificate that no longer exists.
 *
 * **Until then there is nothing out in the world**, which is why this exists
 * at all: a certificate issued with the wrong date or the wrong approver, or
 * over the wrong lot, would otherwise be permanent — the trap with no way out
 * that this codebase has built once already and does not intend to build
 * again. The one-certificate rule is not weakened by it: a withdrawn number
 * is not re-used, the lots simply go back to uncertified and the next
 * certificate over them is drawn fresh from the series.
 *
 * 409 like its siblings: the record does not support the claim.
 */
export function coaEditError(batchId: number): string | null {
  const lots = lotsUnderCoa(batchId);
  if (!lots.length) return 'No certificate has been issued for this batch.';
  const shipped = lots.filter((l) => l.trips.length);
  if (shipped.length) {
    const where = [...new Set(shipped.flatMap((l) => l.trips.map((t) => t.reference || t.order_number)))]
      .filter(Boolean).join(', ');
    return `Certificate ${lots[0].coa_no} covers goods that have been dispatched`
      + `${where ? ` on ${where}` : ''}, so it cannot be changed or withdrawn.`;
  }
  const returned = lots.filter((l) => l.returns.length);
  if (returned.length) {
    const notes = [...new Set(returned.flatMap((l) => l.returns.map((n) => n.number)))].join(', ');
    return `Certificate ${lots[0].coa_no} covers a batch named as returned on ${notes}, `
      + 'so it cannot be changed or withdrawn.';
  }
  return null;
}

/**
 * Why a lot's inspection can no longer be corrected, or null.
 *
 * **A reading is corrected in place while the certificate has gone nowhere**
 * (2026-10-24, the client, looking at a draft: *"i want to change the results
 * of the tests"*). Re-recording it as a fresh inspection was the only way, and
 * on a nineteen-parameter specification that is typing the whole certificate
 * again to move one figure — which is the complaint the draft state was built
 * from, one level down. A transcription error is not a second inspection, and
 * saying it was would date eighteen readings to a day nobody measured them.
 *
 * **What it may not do is move a reading under a certificate that has been
 * issued**, and that is the whole of the guard. Everything that lets goods
 * leave reads `cleared` — the number, not the reading behind it — so a figure
 * edited to a failing value would leave a lot still clearing an invoice and a
 * lorry on a certificate its own check no longer supports. A draft certifies
 * nothing, which is exactly what makes it the state to correct in, and
 * withdrawing is one press that keeps the number, the date and the lots. So
 * the way through is named rather than the door simply shut.
 *
 * An uncertified lot is free, as is an in-process check, which names no lot at
 * all and whose delete has always been allowed.
 *
 * 409 like its siblings: the record does not support the claim.
 */
export function checkEditError(batchId: number): string | null {
  const b = batchById(batchId);
  if (!b) return 'Batch not found.';
  if (b.cleared) {
    return `Batch ${b.number} is certified under ${b.coa_no}, so its readings cannot be changed. `
      + 'Withdraw that certificate to a draft, correct the readings, and issue it again.';
  }
  return null;
}

/**
 * Why this draft cannot be issued, or null.
 *
 * **The number is not drawn again** — it was drawn when the certificate was
 * first issued and nothing else can have taken it, the series not having been
 * rewound — so this is the same document going back out rather than a new
 * one. That is what keeps *withdraw, correct, issue* readable as one history
 * instead of two certificates over the same goods.
 *
 * What it does re-ask is each lot's own state, through `lotNotCertifiable`:
 * a lot can be scrapped, or re-inspected to a failing reading, while the
 * certificate sits in draft — and a certificate that went back out over a
 * condemned lot would be exactly the clearance the Hard Stop refuses.
 * `coaBlockError`'s first two branches are deliberately not asked, the lots
 * being on this draft's own number by construction.
 */
export function coaReissueError(batchId: number): string | null {
  const lots = lotsUnderCoa(batchId);
  if (!lots.length) return 'No certificate has been issued for this batch.';
  if (!lots.some((l) => l.coa_draft)) {
    return `Certificate ${lots[0].coa_no} has already been issued.`;
  }
  for (const lot of lots) {
    const refused = lotNotCertifiable(lot);
    if (refused) return refused;
  }
  return null;
}

/**
 * Several lots under **one** certificate (2026-10-16, from Aglo's own
 * paperwork: their cap COA is headed *Batch No: 05032026A+B TO 09032026A+B* —
 * five days of two shifts, certified once).
 *
 * This app issued one certificate per lot, which for that consignment would
 * have been **ten documents** where the buyer has one. The fix is not a new
 * table: a certificate is still `coa_no` on each lot, and what changes is that
 * **one number may be written to several of them in one act**. Every rule
 * downstream keeps answering exactly as it did — `despatchBatchError` asks
 * whether a lot carries a COA, `renameError` whether its number is on paper,
 * the delete guard likewise — because each of them still does.
 *
 * Two refusals of its own, before the per-lot ones:
 *
 * - **Nothing named.** A certificate over no lots certifies nothing.
 * - **Lots from different sales orders.** The document prints one customer and
 *   one buyer's order, so a certificate spanning two would state something
 *   untrue of half of what it covers. The same order is the conservative
 *   reading of "one consignment" and is what both of Aglo's certificates are.
 *
 * Then `coaBlockError` per lot, named, so a group refused for one bad lot says
 * which — and the caller writes nothing at all, a half-issued certificate
 * being worse than none.
 */
export function coaGroupError(ids: number[]): string | null {
  if (!ids.length) return 'Name at least one batch to certify.';
  const lots = ids.map((id) => ({ id, b: batchById(id) }));
  const missing = lots.find((l) => !l.b);
  if (missing) return 'Batch not found.';

  const orders = new Set<number>();
  for (const { id } of lots) {
    const row = db.prepare(`SELECT ${LOT_ORDER('b')} AS order_id FROM batches b WHERE b.id = ?`)
      .get(id) as { order_id: number | null } | undefined;
    // A delivery bought against the factory-wide shortfall names no sales
    // order; it belongs to none rather than to a nought-th one.
    if (row?.order_id != null) orders.add(Number(row.order_id));
  }
  if (orders.size > 1) {
    return 'A certificate covers one sales order: these batches are on more than one, '
      + 'so they need a certificate each.';
  }
  for (const { id } of lots) {
    const refused = coaBlockError(id);
    if (refused) return refused;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* WHERE A LOT WENT                                                    */
/* ------------------------------------------------------------------ */

/**
 * The last leg of §3's traceability chain.
 *
 * Everything else about a lot is reachable already — a batch names its work
 * order, which names the order line, the order, the customer and the product.
 * The one fact nobody can derive is **which lots somebody actually put on the
 * lorry**, and that is all `despatch_batches` stores.
 *
 * Two things it deliberately does not hold, each for a reason this codebase
 * gives elsewhere. **No order line**: the batch's own job names it, and a
 * second copy is a second answer that can disagree. **No quantity per lot**:
 * the despatch line already records the pieces sent against that line, and
 * splitting them across lots would be a second set of figures with nothing to
 * reconcile them against — the question a split would answer ("how much of
 * this lot is left") is a finished-goods one, and there is no finished-goods
 * ledger here. So this is set membership: *which* lots travelled, which is
 * what a recall and a certificate both actually ask.
 */

/** A lot named on one trip, with what a document needs to print about it. */
export interface DespatchBatch {
  id: number;
  number: string;
  date: string;
  coa_no: string;
  coa_date: string;
  /** Derived from the batch's own job — never stored on the link. */
  order_line: number;
  work_order_id: number;
  work_order_number: string;
  product_name: string;
}

/** A trip one lot travelled on — the reverse question, which a recall asks. */
export interface BatchTrip {
  despatch_id: number;
  order_id: number;
  order_number: string;
  customer_name: string;
  date: string;
  destination: string;
  /** The challan number where the trip has one, else its consignment note. */
  reference: string;
}

/** Integer ids, deduplicated — naming one lot twice on a trip says nothing more. */
function uniqueIds(ids: unknown[]): number[] {
  return [...new Set((ids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
}

const LOT_COLUMNS = `b.id, b.number, b.date, b.coa_no, b.coa_date,
         w.id AS work_order_id, w.number AS work_order_number, w.order_line,
         COALESCE(p.name, '') AS product_name`;

function toLot(r: Record<string, unknown>): DespatchBatch {
  return {
    id: Number(r.id),
    number: String(r.number ?? ''),
    date: String(r.date ?? ''),
    coa_no: String(r.coa_no ?? ''),
    coa_date: String(r.coa_date ?? ''),
    order_line: Number(r.order_line) || 0,
    work_order_id: Number(r.work_order_id),
    work_order_number: String(r.work_order_number ?? ''),
    product_name: String(r.product_name ?? ''),
  };
}

/** The lots named on one trip, in order-line order. */
export function batchesOnDespatch(despatchId: number): DespatchBatch[] {
  const rows = db.prepare(
    `SELECT ${LOT_COLUMNS}
       FROM despatch_batches db
       JOIN batches b ON b.id = db.batch_id
       JOIN work_orders w ON w.id = b.work_order_id
       LEFT JOIN products p ON p.id = w.product_id
      WHERE db.despatch_id = ?
      ORDER BY w.order_line, b.date, b.id`
  ).all(despatchId) as Record<string, unknown>[];
  return rows.map(toLot);
}

/**
 * Rewrite which lots a trip carried, whole.
 *
 * Deletes and reinserts, the shape every child table here is written with — it
 * makes what is saved exactly what was sent, with no diffing to get wrong. The
 * caller has already run `despatchBatchError`, so nothing unverified reaches
 * this.
 */
export function setDespatchBatches(despatchId: number, batchIds: unknown[]): void {
  db.prepare('DELETE FROM despatch_batches WHERE despatch_id = ?').run(despatchId);
  const ins = db.prepare('INSERT INTO despatch_batches (despatch_id, batch_id) VALUES (?, ?)');
  for (const id of uniqueIds(batchIds)) ins.run(despatchId, id);
}

/**
 * Why these lots may not be named on a trip against this order, or null.
 *
 * The fourth guard of its shape here, and **the Hard Stop made exact**. The
 * specification refuses a Gate Pass for a batch that is not QC_PASSED with a
 * valid COA attached; `qcBlockError` could only ever ask the line-level
 * version of that — *some* lot of this line is certified — because nothing
 * recorded which lot was on the lorry. Naming one answers the question
 * exactly, so a named lot is held to exactly the rule.
 *
 * Three refusals, most specific first. A lot that **does not exist**, which is
 * also what a malformed id resolves to. A lot **made against another order**,
 * which is a scoping hole as much as a traceability lie — it would put another
 * customer's certificate on this consignment's paperwork. And a lot with **no
 * certificate**, which is the Hard Stop itself.
 *
 * Naming no lots returns null, and must: every despatch on file names none,
 * and batching is something a floor starts doing rather than something this
 * imposes backwards.
 */
export function despatchBatchError(orderId: number, batchIds: unknown[]): string | null {
  /*
   * Validated over what was **sent**, not over the cleaned list.
   *
   * `uniqueIds` drops anything that is not a positive integer, which is the
   * right thing for the writer below — but reading the guard through it made a
   * malformed id vanish instead of refusing: the trip saved, with the lot
   * somebody meant to name silently absent from it. A traceability record that
   * quietly loses an entry is worse than one that refuses, because nothing on
   * the screen afterwards says anything is missing.
   */
  const raw = (batchIds ?? []) as unknown[];
  if (raw.some((v) => !Number.isInteger(Number(v)) || Number(v) <= 0)) {
    return 'One of the batches named is not on file — it may have been deleted since.';
  }
  for (const id of uniqueIds(raw)) {
    const row = db.prepare(
      `SELECT b.number, b.coa_no, b.coa_status, b.disposition, w.order_id
         FROM batches b JOIN work_orders w ON w.id = b.work_order_id
        WHERE b.id = ?`
    ).get(id) as
      { number: string; coa_no: string; coa_status: string; disposition: string; order_id: number } | undefined;
    if (!row) return 'One of the batches named is not on file — it may have been deleted since.';
    if (Number(row.order_id) !== Number(orderId)) {
      return `Batch ${row.number} was made against another order, so it cannot be dispatched on this one.`;
    }
    /*
     * Asked **before** the certificate, because a lot can be certified and
     * then condemned — dropped in the yard, or found bad after clearance — and
     * it would otherwise walk through on the COA it still holds. That is the
     * one case where a scrapped lot passes every other test here.
     */
    if (String(row.disposition) === 'scrapped') {
      return `Batch ${row.number} was scrapped, so it cannot be dispatched.`;
    }
    /*
     * **And a lot with no certificate is no longer refused one** (2026-11-03,
     * the client: *"Allow dispatch without COA"*). The two branches that stood
     * here — a lot carrying nothing, and one on a certificate withdrawn to a
     * draft — were the specification's Hard Stop asked of the exact lot, and
     * they go with the line-level gate in `routes/despatches.ts` rather than
     * surviving it: left standing they would have **punished recording a
     * lot**, since naming none is always allowed, so the way past them would
     * have been to write down less about the trip than actually happened.
     * A traceability record that people learn to leave blank is worse than
     * one nobody is holding up.
     *
     * The three above stay, and none of them is about quality: a lot that is
     * not on file, one made against another order (a scoping lie as much as a
     * traceability one), and a scrapped lot, whose output `CONDEMNED` has
     * already taken out of what the job made — so dispatching it would be
     * dispatching goods this book says do not exist.
     *
     * The screen says what the guard no longer does: the picker draws an
     * uncertified lot with its reason rather than disabled.
     */
  }
  return null;
}

/**
 * Why this lot may not be given this disposition, or null.
 *
 * Deliberately short. Deciding what to do with a failed lot is a judgement
 * somebody on the floor makes, and a guard that second-guesses it would be
 * refusing the very thing this exists to record — so only two things are
 * refused, and both are about goods that are no longer here to decide about.
 *
 * **A lot that has gone to the customer cannot be reworked or scrapped**: the
 * pieces are on their premises, and condemning them here would drop the
 * order's made-figure for goods that physically shipped, which is the reverse
 * of the defect scrap exists to fix. What happens to bad goods already
 * delivered is a return, and this app has no shape for one — so it says so
 * rather than lending the wrong word to it.
 *
 * **Withdrawing a decision is always allowed**, which is what `''` is. Scrap
 * has no artefact out in the world the way an issued COA has, so the rule that
 * makes a certificate final does not apply to it — and a lot condemned by
 * mistake with no way back would be a trap with no way out, which this
 * codebase has built once already and does not intend to build again.
 */
export function dispositionError(id: number, disposition: Disposition): string | null {
  const b = batchById(id);
  if (!b) return 'Batch not found.';
  if (disposition === '') return null;
  /*
   * **Not a lot that arrived** (2026-12-29). Rework and scrap are the
   * specification's two words about something this plant made: a run put back
   * through the machine, or a day's output condemned. Bought-in goods that
   * fail inspection go back to the **supplier**, which is a different decision
   * about somebody else's record and one this app has no shape for.
   *
   * Refused here rather than left to the route, which only happens to answer
   * 404 because it looks the lot up through a job it does not have — an
   * accident, where this is the rule.
   */
  if (b.work_order_id == null) {
    return `Batch ${b.number} is a delivery of goods bought in, not a production run, so it cannot be reworked or scrapped. Goods that fail inspection on arrival go back to the supplier.`;
  }
  /*
   * ...unless it came back. A lot named on an **approved** return credit note
   * is physically here again, and scrapping it is exactly what the return was
   * for. Approved, not merely drafted: the balance moves on approval and so
   * does this, or a lot could be condemned on the strength of a return nobody
   * has signed.
   */
  /*
   * What scrap *means* differs by whether the lot went out, and `production.ts`
   * (CONDEMNED) holds the rule: a lot never dispatched stops existing; a lot
   * that shipped and came back is condemned only in what came back. So
   * allowing it here on a returned lot cannot drop the order's made-figure for
   * goods the buyer still holds, which was the reason for refusing it at all.
   */
  if (b.trips.length && !b.returned) {
    const where = b.trips.map((t) => t.reference || t.order_number).filter(Boolean).join(', ');
    const drafted = b.returns.length ? ' A return naming it is drafted but not yet approved.' : '';
    return `Batch ${b.number} has already been dispatched${where ? ` on ${where}` : ''}, `
      + 'so it cannot be reworked or scrapped here. If the goods came back, name the batch on the '
      + `credit note for that return and approve it first.${drafted}`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* WHAT CAME BACK                                                      */
/* ------------------------------------------------------------------ */

/** A lot on the order behind an invoice, as the credit note's picker needs it. */
export interface ReturnableBatch extends OrderBatch {
  /** The trips it went out on — a hint, not a gate; naming lots on a trip is optional. */
  trips: BatchTrip[];
}

/**
 * The Certificates of Analysis covering the goods on an invoice.
 *
 * Asked for 2026-12-30 (*"Add a COA button on top right corner"*) — the
 * invoice page could reach its own PDF, its packing lists and its credit
 * notes, and not the certificate that clears the goods it bills, though the
 * certificate has printed *this invoice's* number in its own header since
 * 2026-10-21. This is that link read backwards.
 *
 * **Two readings, most specific first.** Where the trips billed under this
 * invoice **name their lots**, those lots are what physically went under it
 * and their certificates are the answer — nothing could be more exact.
 * Naming lots on a trip is **optional** and nothing prefills it, though, so
 * that reading is silent on most of this book; where it finds nothing the
 * question falls back to *the lots made for the order lines this invoice
 * bills*, by `invoice_items.order_line` and the chain's own index rule. The
 * two-tier shape `lotsForLine` already has one level down, for its reason: the
 * answer is as precise as the record allows and no more.
 *
 * **One entry per certificate, not per lot.** A number is written to every lot
 * of a group in one act and the PDF gathers the group itself from any one of
 * them, so ten lots under `COA/26-27/001` are one document and one button.
 *
 * **Issued only** (`certifiedSql`): a draft certifies nothing — the rule the
 * QC gate and the lorry both apply — and a draft sent out beside an invoice
 * is the one thing the watermark exists to prevent.
 */
export interface InvoiceCoa {
  /** Any lot under the number; the PDF gathers the rest of the group itself. */
  batch_id: number;
  coa_no: string;
  coa_date: string;
  /** Which reading answered, which is what the hover says. */
  source: 'shipped' | 'billed' | 'arrival';
}

export function coasForInvoice(invoiceId: number): InvoiceCoa[] {
  const pick = (rows: Record<string, unknown>[], source: InvoiceCoa['source']): InvoiceCoa[] =>
    rows.map((r) => ({
      batch_id: Number(r.batch_id),
      coa_no: String(r.coa_no ?? ''),
      coa_date: String(r.coa_date ?? ''),
      source,
    }));

  // The lots that actually travelled under this invoice.
  const shipped = db.prepare(
    `SELECT b.coa_no AS coa_no, MIN(b.id) AS batch_id, MIN(b.coa_date) AS coa_date
       FROM despatches d
       JOIN despatch_batches dbt ON dbt.despatch_id = d.id
       JOIN batches b ON b.id = dbt.batch_id
      WHERE d.invoice_id = ? AND ${certifiedSql()}
      GROUP BY b.coa_no
      ORDER BY MIN(b.coa_date), b.coa_no`
  ).all(invoiceId) as Record<string, unknown>[];
  if (shipped.length) return pick(shipped, 'shipped');

  const orderId = orderBehindInvoice(invoiceId);
  if (!orderId) return [];
  /*
   * The lots certified for the order lines this invoice bills, **through
   * either path** — the job that made them, or the delivery they arrived on.
   * `LOT_ORDER` / `LOT_ORDER_LINE` is why: this reader joined `work_orders`
   * INNER, which is right for a *gate* (a traded lot is paper-only, and five
   * join clauses say so on purpose) and wrong here, because this offers a
   * document to open rather than clearing anything. A bought-in line raises
   * no job at all, so the inner join could never reach a certificate issued
   * on arrival — which is the one those certificates exist to produce.
   *
   * The position is taken over **every** line and the charges dropped
   * afterwards, the chain's index rule: an invoice opening with freight bills
   * its first goods line at position 1, and numbering after the filter would
   * ask about the wrong line.
   */
  const billed = db.prepare(
    `WITH billed_lines AS (
       SELECT line FROM (
         SELECT ${INVOICE_ORDER_LINE_SQL('ii')} AS line, ii.is_charge AS is_charge
           FROM invoice_items ii WHERE ii.invoice_id = ?
       ) WHERE is_charge = 0
     )
     SELECT b.coa_no AS coa_no, MIN(b.id) AS batch_id, MIN(b.coa_date) AS coa_date,
            MAX(CASE WHEN b.work_order_id IS NOT NULL THEN 1 ELSE 0 END) AS made
       FROM batches b
       JOIN billed_lines bl ON bl.line = ${LOT_ORDER_LINE('b')}
      WHERE ${LOT_ORDER('b')} = ? AND ${certifiedSql()} AND ${LOT_NOT_CANCELLED('b')}
      GROUP BY b.coa_no
      ORDER BY MIN(b.coa_date), b.coa_no`
  ).all(invoiceId, orderId) as Record<string, unknown>[];
  /*
   * A group of nothing but deliveries was inspected rather than made, and the
   * hover must not say otherwise — a certificate wearing the wrong verb is
   * the wrong-wording defect this codebase records as a real one. One made lot
   * in the group is enough to call the whole of it made, which is the
   * conservative way round.
   */
  return billed.map((r) => ({
    batch_id: Number(r.batch_id),
    coa_no: String(r.coa_no ?? ''),
    coa_date: String(r.coa_date ?? ''),
    source: (Number(r.made) ? 'billed' : 'arrival') as InvoiceCoa['source'],
  }));
}

/** The sales order an invoice bills against, or null — `dispatchProgress`'s own walk. */
export function orderBehindInvoice(invoiceId: number): number | null {
  const row = db.prepare(
    `SELECT COALESCE(order_id, (SELECT order_id FROM proforma_invoices WHERE id = pi_id)) AS o
       FROM commercial_invoices WHERE id = ?`
  ).get(invoiceId) as { o: number | null } | undefined;
  return row?.o ? Number(row.o) : null;
}

/**
 * Every lot on the order behind an invoice, with where each went, for the
 * credit note's picker. Empty for an invoice with no order behind it — such an
 * invoice was produced against nothing, so there is no lot to have come back.
 */
export function batchesForInvoice(invoiceId: number): ReturnableBatch[] {
  const orderId = orderBehindInvoice(invoiceId);
  if (!orderId) return [];
  const lots = batchesForOrder(orderId);
  const trips = tripsForBatches(lots.map((b) => b.id));
  return lots.map((b) => ({ ...b, trips: trips.get(b.id) ?? [] }));
}

/** The lots named on one credit note, in order-line order. */
export function batchesOnCreditNote(creditNoteId: number): DespatchBatch[] {
  const rows = db.prepare(
    `SELECT ${LOT_COLUMNS}
       FROM credit_note_batches cb
       JOIN batches b ON b.id = cb.batch_id
       JOIN work_orders w ON w.id = b.work_order_id
       LEFT JOIN products p ON p.id = w.product_id
      WHERE cb.credit_note_id = ?
      ORDER BY w.order_line, b.date, b.id`
  ).all(creditNoteId) as Record<string, unknown>[];
  return rows.map(toLot);
}

/** Rewrite which lots came back on a credit note, whole — `setDespatchBatches`'s shape. */
export function setCreditNoteBatches(creditNoteId: number, batchIds: unknown[]): void {
  db.prepare('DELETE FROM credit_note_batches WHERE credit_note_id = ?').run(creditNoteId);
  const ins = db.prepare('INSERT INTO credit_note_batches (credit_note_id, batch_id) VALUES (?, ?)');
  for (const id of uniqueIds(batchIds)) ins.run(creditNoteId, id);
}

/**
 * Why these lots may not be named as returned on a credit note, or null.
 *
 * `despatchBatchError` read the other way, with one refusal of its own at the
 * front: an **adjustment** moves no goods, so a lot named on one is a
 * contradiction rather than a record. Then the same two: a lot not on file,
 * and a lot made against another order — the order behind the *invoice*,
 * reached the way `dispatchProgress` reaches it, since a credit note carries
 * no `order_id` of its own. A scrapped lot is refused too: it never left, so
 * it cannot have come back.
 *
 * **Deliberately not required: that the lot was named on a trip.** Naming
 * lots on a dispatch is optional and every trip on file predates it, so
 * refusing a return for a lot nobody recorded going out would refuse the
 * honest case. The picker shows the trips as a hint instead.
 *
 * Naming no lots is always allowed, as everywhere the link exists.
 */
export function returnBatchError(invoiceId: number, kind: string, batchIds: unknown[]): string | null {
  const raw = (batchIds ?? []) as unknown[];
  if (!raw.length) return null;
  if (kind !== 'return') {
    return 'An adjustment credits money and moves no goods, so it cannot name a batch as returned. '
      + 'Record the credit as goods returned if a batch actually came back.';
  }
  if (raw.some((v) => !Number.isInteger(Number(v)) || Number(v) <= 0)) {
    return 'One of the batches named is not on file — it may have been deleted since.';
  }
  const orderId = orderBehindInvoice(invoiceId);
  for (const id of uniqueIds(raw)) {
    const row = db.prepare(
      `SELECT b.number, b.disposition, w.order_id
         FROM batches b JOIN work_orders w ON w.id = b.work_order_id
        WHERE b.id = ?`
    ).get(id) as { number: string; disposition: string; order_id: number } | undefined;
    if (!row) return 'One of the batches named is not on file — it may have been deleted since.';
    if (!orderId || Number(row.order_id) !== orderId) {
      return `Batch ${row.number} was made against another sales order, so it cannot have come back on this invoice.`;
    }
    if (String(row.disposition) === 'scrapped') {
      return `Batch ${row.number} was scrapped and never left, so it cannot have come back.`;
    }
  }
  return null;
}

/** Every credit note each of these lots came back on, keyed by batch id. */
export function returnsForBatches(batchIds: number[]): Map<number, BatchReturn[]> {
  const out = new Map<number, BatchReturn[]>();
  if (!batchIds.length) return out;
  const rows = db.prepare(
    `SELECT cb.batch_id, n.id, n.number, n.date, n.approval_status, i.number AS invoice_number
       FROM credit_note_batches cb
       JOIN credit_notes n ON n.id = cb.credit_note_id
       JOIN commercial_invoices i ON i.id = n.invoice_id
      WHERE cb.batch_id IN (${batchIds.map(() => '?').join(',')})
      ORDER BY n.date, n.id`
  ).all(...batchIds) as Record<string, unknown>[];
  for (const r of rows) {
    const key = Number(r.batch_id);
    if (!out.has(key)) out.set(key, []);
    out.get(key)!.push({
      credit_note_id: Number(r.id),
      number: String(r.number ?? ''),
      date: String(r.date ?? ''),
      approval_status: String(r.approval_status ?? ''),
      invoice_number: String(r.invoice_number ?? ''),
    });
  }
  return out;
}

/** A lot on the order, as the dispatch form's picker needs it. */
export interface OrderBatch extends DespatchBatch {
  cleared: boolean;
}

/**
 * Every lot on an order, for that picker.
 *
 * Uncertified lots are **returned rather than filtered out**, so the form can
 * show them greyed with the reason: a picker that silently omits the batch
 * somebody is looking for reads as a fault, where one that shows it and says
 * *no COA yet* says what to do about it. `despatchBatchError` is what actually
 * refuses them, so the screen explains the rule the server holds rather than
 * keeping a second copy of it.
 */
export function batchesForOrder(orderId: number): OrderBatch[] {
  const rows = db.prepare(
    `SELECT ${LOT_COLUMNS}
       FROM batches b
       JOIN work_orders w ON w.id = b.work_order_id
       LEFT JOIN products p ON p.id = w.product_id
      WHERE w.order_id = ? AND w.status <> 'cancelled'
      ORDER BY w.order_line, b.date, b.id`
  ).all(orderId) as Record<string, unknown>[];
  return rows.map((r) => ({ ...toLot(r), cleared: String(r.coa_no ?? '') !== '' }));
}

/**
 * Every trip each of these lots travelled on, keyed by batch id.
 *
 * Asked once for a whole job rather than once per lot — the N+1 this codebase
 * keeps bounding, and the same call `batchesFor` makes about its output and
 * its checks.
 */
export function tripsForBatches(batchIds: number[]): Map<number, BatchTrip[]> {
  const out = new Map<number, BatchTrip[]>();
  if (!batchIds.length) return out;
  const rows = db.prepare(
    `SELECT db.batch_id, d.id AS despatch_id, d.date, d.destination, d.challan_no, d.cn_no,
            o.id AS order_id, o.number AS order_number, c.name AS customer_name
       FROM despatch_batches db
       JOIN despatches d ON d.id = db.despatch_id
       JOIN orders o ON o.id = d.order_id
       JOIN customers c ON c.id = o.customer_id
      WHERE db.batch_id IN (${batchIds.map(() => '?').join(',')})
      ORDER BY d.date, d.id`
  ).all(...batchIds) as Record<string, unknown>[];
  for (const r of rows) {
    const key = Number(r.batch_id);
    if (!out.has(key)) out.set(key, []);
    out.get(key)!.push({
      despatch_id: Number(r.despatch_id),
      order_id: Number(r.order_id),
      order_number: String(r.order_number ?? ''),
      customer_name: String(r.customer_name ?? ''),
      date: String(r.date ?? ''),
      destination: String(r.destination ?? ''),
      // The challan is the document that travelled; a trip recorded before
      // challans existed has only its consignment note, which is the reference
      // it does have — the rule the challan's own header follows.
      reference: String(r.challan_no || r.cn_no || ''),
    });
  }
  return out;
}
