import { db } from '../db/connection.js';
import { billedQty, round2, piecesOrdered, PIECES_ORDERED_SQL } from './totals.js';
import { invoiceOrderLine, billedPiecesByOrderLine } from './documentChain.js';
// The tolerance that holds a lorry, asked rather than restated — the figure
// that flags an invoice and the figure that refuses a trip must not differ.
import { OVER_TOLERANCE } from './despatchLimits.js';
import { fmtNum } from './format.js';
import { qcBlockError } from './qc.js';
import { preDispatchDue } from './receivables.js';
import type { DocTable } from './approval.js';

/**
 * The tables this judges: the four approvable documents, and the sales
 * order — which has no approval workflow (it records the customer's
 * commitment, not an offer), so for it the findings ride the form and gate
 * the PDF and nothing else. Kept apart from `DocTable` so `approval.ts` is
 * never asked to submit an order.
 */
export type CheckedTable = DocTable | 'orders';

/**
 * What a document must carry before it can be approved.
 *
 * Approval is the gate every outgoing document passes through — `approval.ts`
 * owns *who* may open it, this owns *whether the document is finished*. Until
 * now the two were the same question, so a quotation with no line items and a
 * blank date could be approved and sent.
 *
 * **Two levels, and the split is the whole design.** A rule that *blocks* is
 * one nobody could argue with: a document with no lines, no date or a blank
 * description is not a document. A rule that *warns* is one this desk might
 * reasonably break — a GST invoice really ought to carry the buyer's GSTIN and
 * an HSN code per line, but refusing to approve one that does not would stop
 * the business working over a field somebody is about to fill in. Warnings are
 * shown on the form and in the approvals queue and stop nothing.
 *
 * That split exists because **the client's own list of mandatory fields was
 * never supplied** (it is the one open item on their 2026-09-05 checklist).
 * Everything plausible is therefore already computed and on screen, and
 * promoting a warning to a block is a one-word change to its `level` here —
 * which is why every rule is a row in one table rather than an `if` somewhere.
 * Guessing at a blocking rule and being wrong stops a shipment; guessing at a
 * warning and being wrong costs a line of grey text.
 */

export type Level = 'block' | 'warn';

export interface Finding {
  /** Stable id, so a caller can suppress or promote one without matching prose. */
  key: string;
  level: Level;
  /** What is missing, in the words somebody at this desk would use. */
  message: string;
  /**
   * A **block one person can clear**: set where a Super Admin may approve the
   * document past this finding. See `Rule.override` for why that is one named
   * role rather than anybody who can approve, and `incompleteError` for where
   * it is honoured. Carried onto the finding so the form can say which of the
   * two it is looking at — *fill this in* or *get it signed off* — rather than
   * drawing a refusal the person reading it can actually lift.
   */
  override?: true;
}

export interface CheckedItem {
  description?: string | null;
  color?: string | null;
  hsn_code?: string | null;
  qty?: number | null;
  total_pcs?: number | null;
  unit?: string | null;
  /** The divisor a per-box line bills by — see `piecesPerBillingUnitOf`. */
  pcs_per_pack?: number | null;
  /** `number | boolean` to match `billedQty`'s own parameter; SQLite gives 0/1. */
  is_charge?: number | boolean | null;
  /**
   * The order line a commercial invoice line bills, where it states one
   * (2026-12-29). Read through `invoiceOrderLine`, never off this directly —
   * null means "my own position".
   */
  order_line?: number | null;
}

export interface CheckedDoc {
  table: CheckedTable;
  row: Record<string, unknown>;
  items: CheckedItem[];
  /** The buyer, for the fields that live on them rather than on the document. */
  customer?: { gstin?: string | null } | null;
  /**
   * The **seller** — the entity that issued this document, for the fields that
   * live in Settings rather than on the document. Its own registration is one
   * of them, and it is not the buyer's.
   */
  company?: { gstin?: string | null; company_name?: string | null } | null;
}

const text = (v: unknown) => String(v ?? '').trim();

/**
 * What this line bills for, asked of `totals.ts` rather than re-derived.
 *
 * The adapter is only about nulls: a row off SQLite gives `null` where
 * `LineItemInput` declares `undefined`. `is_charge` is dropped deliberately —
 * `billedQty` short-circuits a charge to 1, and the caller here wants to know
 * whether the *goods* have a quantity, having already excluded charges itself.
 */
const billed = (it: CheckedItem): number | null => billedQty({
  qty: it.qty ?? null,
  unit: it.unit ?? undefined,
  total_pcs: it.total_pcs ?? null,
  pcs_per_pack: it.pcs_per_pack ?? null,
});
const goods = (items: CheckedItem[]) => items.filter((it) => !it.is_charge);
/**
 * The pieces a line is for, asked of `totals.ts` — the **TypeScript twin of
 * `PIECES_ORDERED_SQL`**, which is what `billedPiecesByOrderLine` and the order
 * ceiling beside it are measured with, so the three figures `ci_overbilled`
 * compares are one rule rather than three. The adapter is only about nulls, as
 * `billed` above.
 */
const pieces = (it: CheckedItem): number => piecesOrdered({
  qty: it.qty ?? null,
  unit: it.unit ?? undefined,
  total_pcs: it.total_pcs ?? null,
}) ?? 0;
const isExport = (d: CheckedDoc) => Number(d.row.is_export) === 1;

/**
 * The sales order this document bills, or 0 where there is none.
 *
 * The walk `dispatchProgress()` uses: the document's own `order_id`, else
 * backwards through the proforma's `order_id` back-pointer, an order having no
 * `pi_id` of its own. Two steps rather than one COALESCE because `row` is
 * `Record<string, unknown>` and a bare `?? null` on it is not an
 * `SQLInputValue`.
 *
 * A function rather than written twice: the `qc` and `ci_advance` rules are
 * both about the goods and the money *behind* an invoice rather than a field on
 * it, and two readings of *which order is this* is how the two would come to
 * ask their questions of different orders.
 */
function orderBehind(d: CheckedDoc): number {
  const own = Number(d.row.order_id) || 0;
  if (own) return own;
  if (!d.row.pi_id) return 0;
  const pi = db.prepare('SELECT order_id FROM proforma_invoices WHERE id = ?')
    .get(Number(d.row.pi_id)) as { order_id: number | null } | undefined;
  return Number(pi?.order_id) || 0;
}
const isDomestic = (d: CheckedDoc) => text(d.row.tax_type) !== 'none';

/** The document's own word for itself, for messages that name it. */
const NOUN: Record<CheckedTable, string> = {
  quotations: 'quotation',
  proforma_invoices: 'proforma',
  commercial_invoices: 'invoice',
  credit_notes: 'credit note',
  orders: 'sales order',
};

const ALL: CheckedTable[] = ['quotations', 'proforma_invoices', 'commercial_invoices', 'credit_notes', 'orders'];
/** The three that ask the customer for money, and the order that commits to it. A credit note gives it back. */
const SELLING: CheckedTable[] = ['quotations', 'proforma_invoices', 'commercial_invoices', 'orders'];
/** Where a line with no quantity or a zero total is a fault: a sum is being demanded, or made. */
const MONEY_DUE: CheckedTable[] = ['proforma_invoices', 'commercial_invoices', 'orders'];

interface Rule {
  key: string;
  level: Level;
  /**
   * Whether a **Super Admin** may approve the document past this block.
   *
   * Only meaningful on a `block`, and only on an **approvable** document: the
   * override *is* the approval, so a rule marked this way on the sales order
   * — which has no approval workflow — would be a block with no mechanism to
   * lift it. There is a test asserting that.
   *
   * `super_admin` by name rather than `mayApprove`, which is `approval: full`
   * and which **Sales holds**: gating an override on that would hand it to the
   * same employees the rule is there to hold. The precedent is
   * `deskApprovalError`, `routes/backup.ts` and `routes/permissions.ts`.
   */
  override?: true;
  tables: CheckedTable[];
  /** Narrows further — export vs domestic, mostly. */
  when?: (d: CheckedDoc) => boolean;
  /** The message when the rule is broken, or null when it is satisfied. */
  check: (d: CheckedDoc) => string | null;
}

/**
 * The rules, as one table.
 *
 * Line numbers are **1-based over every line including charges**, because that
 * is what the editor shows in its first column — the position rule the rest of
 * the chain uses is an internal matter and would name the wrong row here.
 */
const RULES: Rule[] = [
  /* ------------------------------------------------------------- blocking */
  {
    key: 'date', level: 'block', tables: ALL,
    check: (d) => (text(d.row.date) ? null : 'The document has no date.'),
  },
  {
    key: 'items', level: 'block', tables: ALL,
    check: (d) => (d.items.length ? null : 'There are no line items.'),
  },
  {
    // A document of nothing but freight is not a sale. Checked separately from
    // `items` so the message says which of the two is wrong.
    //
    // **Not asked of a credit note**, which is the one document here that may
    // legitimately be nothing but a charge: an overbilled freight line is
    // credited for its money alone, nothing having shipped to come back. A
    // blocking rule that fires wrongly stops a document going out, so this is
    // named rather than inherited from `ALL`.
    key: 'goods', level: 'block', tables: SELLING,
    check: (d) => (d.items.length === 0 || goods(d.items).length
      ? null
      : 'Every line is a charge — there is nothing being sold.'),
  },
  {
    key: 'description', level: 'block', tables: ALL,
    check: (d) => {
      const bad = d.items.map((it, i) => (text(it.description) ? 0 : i + 1)).filter(Boolean);
      return bad.length ? `Line ${bad.join(', ')} has no description.` : null;
    },
  },
  {
    /*
     * Every goods line names its colour (2026-09-17, the client: *"Colour –
     * make it mandatory in all Quotation, PI and SO and CI"*). The four selling
     * documents, and a charge line is not asked — `computeTotals` clears its
     * colour on every save, a fee having none. Numbered as the editor numbers
     * its rows, charges included, the description rule's own convention. The
     * Colour column is forced on all four editors and PDFs for the same
     * reason `amount` is: a mandatory field behind a hidden column is a block
     * nobody can see to clear.
     */
    key: 'color', level: 'block', tables: SELLING,
    check: (d) => {
      const bad = d.items.map((it, i) => (it.is_charge || text(it.color) ? 0 : i + 1)).filter(Boolean);
      return bad.length ? `Line ${bad.join(', ')} has no colour.` : null;
    },
  },
  {
    /*
     * Not applied to a quotation: `billedQty` is allowed to be null there, and
     * deliberately — a price-only quotation states rates against no quantity
     * at all, which `QUOTATION_OMIT` and `billedQty`'s own fallback both exist
     * to support. An advance or a GST invoice is a different matter: it names
     * a sum somebody must pay.
     */
    key: 'quantity', level: 'block', tables: MONEY_DUE,
    check: (d) => {
      const bad = d.items
        .map((it, i) => (it.is_charge || (billed(it) ?? 0) > 0 ? 0 : i + 1))
        .filter(Boolean);
      return bad.length ? `Line ${bad.join(', ')} has no quantity.` : null;
    },
  },
  {
    /*
     * A credit note is asked this and **not** the quantity rule above it: an
     * adjustment credits money without anything moving, so a lump sum against
     * no quantity at all is the ordinary shape of one. What cannot be right is
     * a credit for nothing.
     */
    key: 'total', level: 'block', tables: [...MONEY_DUE, 'credit_notes'],
    check: (d) => (Number(d.row.grand_total) > 0
      ? null
      : d.table === 'credit_notes'
        ? 'The credit note total is zero — there is nothing to credit.'
        : `The ${NOUN[d.table]} total is zero — there is nothing to pay.`),
  },
  /* ------------------------------------------------------------- warnings */
  {
    /*
     * **Billing more of a line than the sales order holds** (2026-12-29, the
     * client having chosen *warn, don't refuse*).
     *
     * An order shipped in two containers is billed once per consignment, so
     * the same order line is billed by more than one invoice — and nothing
     * anywhere added those up. Two invoices each raised for the whole line, or
     * a trip's figure typed over by hand, over-billed the buyer with no screen
     * saying so.
     *
     * **A warning, not a block**, which is their answer and the right one: a
     * genuine over-shipment happens here — Aglo's own standard clause allows
     * **(±) 10% in value and quantity** — and refusing would stop an invoice
     * that is correct until somebody went back and corrected the order. The
     * tolerance is `OVER_TOLERANCE`, asked of `despatchLimits.ts` rather than
     * restated, so the figure that holds a lorry and the figure that flags an
     * invoice cannot come to differ.
     *
     * In **pieces**, through `billedPiecesByOrderLine` — the order book's own
     * `billed` figure asked of one order: an invoice line is billed in its own
     * basis (3,245 per 1000), and comparing that against a piece count read a
     * fully billed line as 0.1% shipped (2026-09-16).
     *
     * Four things it must not flag, each of which would warn on an ordinary
     * invoice:
     *
     * - **An invoice with no order behind it** — nothing to compare against,
     *   which is silence rather than a fault, the same answer the `qc` and
     *   `ci_advance` rules give to the same question.
     * - **A charge line**, which bills money and consumes no order line.
     * - **A line past the end of the order**, which has no counterpart; the
     *   variance report already follows that rule about the same mismatch.
     * - **An order line with no piece count at all** (weight-billed, or
     *   price-only): there is no figure to be over, and reading 0 as the
     *   ceiling would flag every such line.
     *
     * **This invoice is excluded from what is "already billed"** — the
     * `exceptDespatchId` / `exceptNoteId` rule — or re-saving an unchanged
     * invoice would count itself and warn about its own figures.
     */
    key: 'ci_overbilled', level: 'warn', tables: ['commercial_invoices'],
    check: (d) => {
      const orderId = orderBehind(d);
      if (!orderId) return null;
      const ordered = db.prepare(
        `SELECT ${PIECES_ORDERED_SQL('oi')} AS pcs FROM order_items oi
          WHERE oi.order_id = ? ORDER BY oi.sort_order, oi.id`
      ).all(orderId) as { pcs: number }[];
      const others = billedPiecesByOrderLine(orderId, Number(d.row.id) || null);

      // This invoice's own pieces, folded onto the order lines they bill.
      const mine = new Map<number, number>();
      d.items.forEach((it, i) => {
        if (it.is_charge) return;
        const line = invoiceOrderLine(it, i);
        mine.set(line, round2((mine.get(line) ?? 0) + pieces(it)));
      });

      const over: string[] = [];
      for (const [line, pcs] of [...mine].sort((a, b) => a[0] - b[0])) {
        const cap = Number(ordered[line]?.pcs) || 0;
        if (!cap) continue;                       // past the end, or nothing to be over
        const total = round2(pcs + (others.get(line) ?? 0));
        if (total > round2(cap * (1 + OVER_TOLERANCE))) {
          over.push(`line ${line + 1} (${fmtNum(total)} of ${fmtNum(cap)})`);
        }
      }
      return over.length
        ? `More is billed than the sales order holds on ${over.join(', ')}`
          + ' — counting every invoice against it. Correct the quantity, or the order.'
        : null;
    },
  },
  {
    /*
     * **An invoice says when its goods have not passed QC, and no longer
     * refuses to go out over it** (2026-11-03, the client: *"I think we need
     * to generate commercial invoice even without a QC - the process of
     * getting QC before is getting tedious for now.."*).
     *
     * This was a **block** from 2026-09-10 to today, and it was the Hard Stop
     * in the client's own ERP specification: *"prevent the issuance of a
     * Commercial Invoice or Gate Pass unless the corresponding batch status is
     * marked as QC_PASSED"*. Relaxing it is therefore going against something
     * they wrote down, which is worth saying out loud rather than quietly
     * deleting — and it is still their call, made with the book in front of
     * them and with *"for now"* on it.
     *
     * **Demoted, not removed**, which is the whole of why this is cheap and
     * reversible: the finding is still computed, still names the line and
     * still says what to record, and it now prints under *Worth checking* on
     * the invoice form and in the approvals queue instead of disabling the
     * button. Nobody loses the information; what they lose is the refusal.
     * Putting it back is the one-word `level` change this table was shaped
     * for — the same move the proforma's `bank` rule made in the other
     * direction on 2026-09-07.
     *
     * **The gate-pass half is untouched and still refuses**: `POST`/`PUT
     * /despatches` carry `qcBlockError` directly, not through this table, so
     * a lorry still cannot leave against goods nobody inspected and the
     * *Ready to dispatch* queue still holds that line with the same sentence.
     * The client named the invoice; the spec names both, and the half that
     * actually stops goods leaving the plant is the one left standing. It is
     * one line in `routes/despatches.ts` if they want that too.
     *
     * `qcBlockError` is **asked** rather than restated — it owns what a pass
     * means, and it is the same rule that refuses the lorry. Three cases it
     * deliberately says nothing about, each of which would otherwise have
     * warned about a perfectly ordinary invoice.
     *
     * **An invoice with no order behind it.** Nothing was produced against it,
     * so there is no work order to have inspected — the same silence-is-not-
     * failure rule `has_spec: false` states. The order is reached the way
     * `dispatchProgress()` reaches it: the invoice's own `order_id`, or
     * backwards through the proforma's.
     *
     * **A line past the end of the order.** The chain matches by position, and
     * an invoice line with no counterpart has nothing to check — the rule the
     * 10% variance report already follows about the same mismatch.
     *
     * **A product with no specification, and a charge line** — both inside
     * `qcBlockError`, which is the point of asking it rather than rewriting it.
     */
    key: 'qc', level: 'warn', tables: ['commercial_invoices'],
    check: (d) => {
      // The invoice's own order, or the one its proforma was booked from.
      const orderId = orderBehind(d);
      if (!orderId) return null;
      const onOrder = Number(
        (db.prepare('SELECT COUNT(*) AS c FROM order_items WHERE order_id = ?')
          .get(orderId) as { c: number }).c
      );
      const lines = d.items
        .map((_, i) => ({ order_line: i }))
        .filter((l) => l.order_line < onOrder);
      return lines.length ? qcBlockError(orderId, lines, 'invoice') : null;
    },
  },
  {
    /*
     * **The advance has to be in before the invoice goes out — unless a Super
     * Admin signs it off** (2026-12-09, the client: *"I want my employees to
     * fill advance payment details so make it mandatory before CI is generated
     * or it must be approved by super admin if advance payment has not been
     * filled or received"*).
     *
     * **The first overridable rule in this table, and the reason that concept
     * exists.** Every other block refuses everybody equally — which is what
     * `incompleteError`'s own note means by *"an employee and a manager get the
     * identical refusal"* — and what was asked for is a block with exactly one
     * person who can lift it. The override **is** the approval: a Super Admin
     * submitting or approving the invoice clears this gate, which approves the
     * document, after which the existing *an approved document always prints*
     * rule lets it print for everyone. So nothing new is stored and nothing has
     * to be kept in step: who cleared it and when are already on the row in
     * `approved_by` / `approved_at`, the optional approval note is there for a
     * reason, and the act is in the audit trail. Confirmed with the client over
     * a stored waiver, which would have survived an edit where this does not —
     * `resetApprovalOnEdit` puts a corrected invoice back in front of them,
     * which is the behaviour that rule exists for.
     *
     * **The commitment is the order's own terms, asked of `preDispatchDue`
     * rather than restated.** That function owns *what money is due up front*
     * — the percentage out of the sentence the client writes, or the stored
     * `advance_due` on an order old enough to carry one — and it is the same
     * rule that holds a lorry, so the invoice gate and the dispatch gate cannot
     * come to disagree about one order's advance. What is **not** shared is the
     * sentence or the way out: `advanceBlockError` ends *before the goods
     * leave* and is answered by the sales desk's release, where this ends in a
     * Super Admin and is answered by approval. One figure, two contexts — the
     * split `qcBlockError` already takes a `context` parameter for. The figure
     * is formatted through the shared `fmtNum` over `round2`, which is that
     * gate's own private `fmt` by construction, so the two sentences print one
     * order's advance identically.
     *
     * **Terms that name no percentage ask for nothing, and this refuses
     * nothing** — a credit term, `100% CAD`, a bare `30-70`, or a blank. That
     * is the client's own choice among the three readings put to them, and it
     * is what keeps the rule off business it was never meant to stop: an order
     * genuinely sold on credit has no advance to fill in. It is also what keeps
     * it off the imported backlog, 615 of whose 616 orders state no payment
     * terms at all — while `so_payment_terms` has blocked every sales order
     * since 2026-09-15, so anything booked in the app states them and is asked.
     *
     * **An invoice with no order behind it is not asked**: there are no terms
     * to read and no advance pool to look in, which is the silence-is-not-
     * failure rule `has_spec: false` states and the same answer the `qc` rule
     * above gives to the same question.
     *
     * **Received is what the record says**, `advanceBlockError`'s own rule: an
     * advance really paid but never entered is refused, and the escape is to
     * record it on the sales order — one dialog, and the reason that card was
     * built. A gate that passed whenever the record was silent would be no gate
     * at all, and recording the payment is the thing the client asked their
     * employees to do.
     *
     * The commercial invoice is **export-only since 2026-09-16**, so in
     * practice `basis` is `advance`: export terms settle the balance *against
     * shipping documents*, which exist only once the container has gone. The
     * `full` wording is still written out, because a domestic term typed onto
     * an export order would otherwise print a sentence claiming the whole order
     * value was asked for *up front*.
     */
    key: 'ci_advance', level: 'block', override: true, tables: ['commercial_invoices'],
    check: (d) => {
      const orderId = orderBehind(d);
      if (!orderId) return null;
      const a = preDispatchDue(orderId);
      /*
       * Nothing was decided, so there is nothing to wait for — and a paise of
       * rounding is not an unpaid advance.
       *
       * Both are **belt-and-braces over the third**, stated rather than left
       * to be discovered: `preDispatchDue` floors `outstanding` at zero and
       * rounds it to two places, so `basis === 'none'` implies it is zero and
       * nothing can land inside the tolerance. They are kept because they are
       * `advanceBlockError`'s own pair, character for character, and the two
       * gates reading one order's advance should not *look* like they test
       * different things — and because the one that would start mattering if
       * that floor ever moved is the first.
       */
      if (a.basis === 'none') return null;
      if (a.outstanding <= 0.005) return null;
      const money = (n: number) => `${a.currency} ${fmtNum(round2(n))}`;
      const headline = a.basis === 'full'
        ? 'This sales order has not been paid for.'
        : 'The advance on this sales order has not been received.';
      const asks = a.basis === 'full'
        ? `Its payment terms (${a.terms}) settle the balance before dispatch, so the whole ${money(a.due)} is due`
        : `Its payment terms (${a.terms}) ask for ${money(a.due)} up front`;
      return `${headline} ${asks}`
        + (a.received > 0
          ? ` and ${money(a.received)} has been recorded, so ${money(a.outstanding)} is still outstanding.`
          : ', and nothing has been recorded against it.')
        + ' Record the advance on the sales order, or a Super Admin can approve'
        + ' this invoice as it stands.';
    },
  },

  {
    key: 'gstin', level: 'warn', tables: ['commercial_invoices'], when: isDomestic,
    check: (d) => (text(d.customer?.gstin)
      ? null
      : 'The customer has no GSTIN recorded, which a GST invoice states.'),
  },
  {
    /*
     * And the **seller's own** registration, which is a different number from
     * the one above and was checked nowhere (2026-10-08, the client with a
     * domestic proforma in front of them: *"add GST number of Aglo – for
     * domestic"*).
     *
     * `registrationLine` has printed it on the letterhead of every domestic
     * document since 2026-09-03 and prints nothing when the company has none
     * — which is exactly what that proforma showed, and the reason the page
     * looked as though the feature were missing when the value was. Silence
     * where a registration belongs is the one gap on these documents that
     * nobody can see from the document.
     *
     * **A warning, not a block**, and deliberately: refusing to print would
     * stop every domestic quotation, proforma and order for a company that has
     * not filled Settings in — which on the day this ships is the company that
     * asked for it. It names the entity and where to type it, because with
     * more than one selling company "the GSTIN" is ambiguous and the field is
     * two screens away from the document.
     */
    key: 'company_gstin', level: 'warn', tables: SELLING, when: isDomestic,
    check: (d) => (text(d.company?.gstin)
      ? null
      : `${text(d.company?.company_name) || 'The issuing company'} has no GSTIN in Settings, `
        + 'so none prints on this document. A domestic sale states the seller’s own GSTIN.'),
  },
  {
    /*
     * A block on every commercial invoice since 2026-09-17 (the client: *"HSN
     * should be mandatory in CI"*); a warning on a domestic one before that.
     * The invoice is the document that prints the HSN per line, and since the
     * invoice is export-only it is the customs code the consignment clears
     * under. A charge line is not asked, as before — a fee carries no goods
     * code of its own on this desk's paperwork.
     */
    key: 'hsn', level: 'block', tables: ['commercial_invoices'],
    check: (d) => {
      const bad = d.items
        .map((it, i) => (it.is_charge || text(it.hsn_code) ? 0 : i + 1))
        .filter(Boolean);
      return bad.length ? `Line ${bad.join(', ')} has no HSN code.` : null;
    },
  },
  {
    /*
     * The advance is paid against this document, so it has to say where to.
     *
     * A **block** since 2026-09-07, at the client's word — the first warning
     * promoted, and the promotion is the one-word `level` change this table was
     * shaped for. It is the rule with the least room for argument on a
     * proforma: the document exists to collect money, and one that does not say
     * which account cannot do the only job it has.
     *
     * This sentence is the proforma's. The commercial invoice was deliberately
     * not asked until 2026-09-16 — it is raised against goods already made and
     * often settled from the advance banked here — and is asked now under its
     * own name (`ci_bank`, below) since every field on it became mandatory.
     */
    key: 'bank', level: 'block', tables: ['proforma_invoices'],
    check: (d) => (text(d.row.bank_account)
      ? null
      : 'No bank account stated, and the advance is paid against this document.'),
  },
  /*
   * **Every field on the quotation form is mandatory** (the client, 2026-09-12,
   * with the form in front of them: *"make all fields mandatory, if any field
   * is not filled pdf should not be generated"*). The list this table was
   * shaped to wait for, finally supplied — for the quotation. Six fields the
   * form asks and the rules did not: validity, payment terms, delivery
   * timeline, the person who prepared it, the delivery basis, and the printed
   * notes. Customer, date and lines were already blocks; issued-by, currency
   * and tax carry defaults and cannot be blank.
   *
   * Blocks, not warnings, and on the quotation **only**: the proforma and the
   * invoice were not on the screen the instruction was given over, and
   * blocking a field there is a rule that stops a shipment. Each names its
   * own field, so the finding reads as a list of what to fill in rather than
   * one sentence saying "incomplete".
   */
  {
    key: 'validity', level: 'block', tables: ['quotations'],
    check: (d) => (text(d.row.validity_date) ? null : 'Valid Until is blank.'),
  },
  {
    key: 'q_payment_terms', level: 'block', tables: ['quotations'],
    check: (d) => (text(d.row.payment_terms) ? null : 'Payment Terms are blank.'),
  },
  {
    key: 'delivery', level: 'block', tables: ['quotations'],
    check: (d) => (text(d.row.delivery_terms) ? null : 'Delivery Timeline is blank.'),
  },
  {
    key: 'prepared_by', level: 'block', tables: ['quotations'],
    /*
     * `prepared_by` reads **SPOC** on screen since 2026-10-07 (the client, with
     * a proforma in front of them: *"Change prepared by to SPOC"*) — a display
     * change, the call this codebase keeps making: the column, the API and the
     * carry-forward are untouched and only the word moved. These messages are
     * what the findings strip prints and what the 422 says, so they move with
     * the labels or the strip would name a field that is not on the page.
     */
    check: (d) => (text(d.row.prepared_by) ? null : 'SPOC is blank.'),
  },
  {
    key: 'inco', level: 'block', tables: ['quotations'],
    check: (d) => (text(d.row.inco_terms) ? null : 'INCO Terms / Basis is blank.'),
  },
  {
    key: 'notes', level: 'block', tables: ['quotations'],
    check: (d) => (text(d.row.notes) ? null : 'Notes (printed on the quotation) are blank.'),
  },
  {
    // The one field an export quotation carries that a domestic one does not
    // (the client, 2026-09-12, with an export quotation in front of them).
    // Export only: a domestic sale goes on a lorry, and the form does not
    // even offer the box there.
    key: 'containers', level: 'block', tables: ['quotations'], when: isExport,
    check: (d) => (text(d.row.container_count) ? null : 'Containers is blank.'),
  },
  /*
   * **And every field on the proforma form** (the client, 2026-09-12, with a
   * new proforma in front of them: *"make everything mandatory like quotation
   * except Buyer PO, Consignee, Notify 1, 2"*). The same rule one document
   * down, with the four exemptions named by the client — the buyer's PO
   * number and date arrive after the proforma is sent, and the consignee and
   * notify parties are often the buyer's own address, which the PDF already
   * falls back to. The three warnings that used to cover the proforma
   * (`ports`, `origin`, `payment_terms`) covered the invoice alone from here
   * until 2026-09-16, when the invoice took blocks of its own. Customer, date, lines and
   * the bank account were already blocks; issued-by, currency, tax and
   * partial-shipment carry defaults and cannot be blank. Delivery Terms is
   * retired and not asked for. Export-only fields are asked on an export.
   */
  ...([
    ['pi_validity', 'validity_date', 'Valid Until'],
    ['pi_lead_time', 'lead_time', 'Production Lead Time'],
    ['pi_payment_terms', 'payment_terms', 'Payment Terms'],
    ['pi_inco', 'inco_terms', 'INCO Terms'],
    ['pi_method', 'method_of_despatch', 'Method of Dispatch'],
    ['pi_tolerance', 'quantity_tolerance', 'Quantity Tolerance'],
    ['pi_hs_code', 'hs_code', 'HS Code'],
    ['pi_prepared_by', 'prepared_by', 'SPOC'],
    ['pi_remarks', 'remarks', 'Remarks'],
  ] as const).map(([key, column, label]): Rule => ({
    key, level: 'block', tables: ['proforma_invoices'],
    check: (d) => (text(d.row[column]) ? null : `${label} is blank.`),
  })),
  ...([
    ['pi_origin', 'country_of_origin', 'Country of Origin'],
    ['pi_port_of_loading', 'port_of_loading', 'Port of Loading'],
    ['pi_port_of_discharge', 'port_of_discharge', 'Port of Discharge'],
    ['pi_final_destination', 'final_destination', 'Final Destination'],
    ['pi_containers', 'container_count', 'Number of Containers'],
  ] as const).map(([key, column, label]): Rule => ({
    key, level: 'block', tables: ['proforma_invoices'], when: isExport,
    check: (d) => (text(d.row[column]) ? null : `${label} is blank.`),
  })),

  /*
   * **And every field on the commercial invoice** (2026-09-16, the client with
   * a new invoice in front of them: *"make all fields mandatory"*). The last of
   * the four documents to take the rule, and the three warnings that used to
   * be the invoice's whole opinion about its header — `ports`, `origin`,
   * `payment_terms` — are gone with it, each now a block naming its field.
   *
   * Exempt, and why: the **due date**, whose blank has a meaning of its own
   * (*due on arrival*, the tracker reading the shipment's ETA in its place);
   * the **consignee and both notify parties**, the proforma's own exemptions,
   * since they are usually the buyer's address and the PDF falls back to it;
   * and the **packing list's** fields, which are another document's. Issued-by,
   * currency and tax carry defaults. The ARN is asked on an export because a
   * fresh one is obtained per consignment — the company default in Settings
   * still prints for an invoice raised before this that left it blank.
   */
  ...([
    ['ci_payment_terms', 'payment_terms', 'Payment Terms'],
    ['ci_inco', 'inco_terms', 'INCO Terms'],
    ['ci_method', 'method_of_despatch', 'Method of Dispatch'],
    ['ci_lot_no', 'lot_no', 'Lot No.'],
    ['ci_prepared_by', 'prepared_by', 'SPOC'],
    ['ci_shipping', 'shipping_details', 'Shipping Details'],
    ['ci_bank', 'bank_account', 'Bank Account'],
  ] as const).map(([key, column, label]): Rule => ({
    key, level: 'block', tables: ['commercial_invoices'],
    check: (d) => (text(d.row[column]) ? null : `${label} is blank.`),
  })),
  {
    /*
     * **Every** packing list on an export invoice names the container it
     * travelled in (2026-09-20, the client: *"Packing list should be
     * container wise, container number is mandatory"* — then, with a box per
     * line in front of them, *"container no for the whole packing list"*: one
     * list, one container; and on 2026-12-01 an invoice gained a set of
     * them, one per container, so the rule is asked of each). The packing
     * list is the invoice's other half and has no approval of its own, so the
     * rule sits on the invoice: it gates the approval, the invoice's PDF and
     * the combined file, and the packing list's own PDF asks the same
     * question of its invoice. Read from the lists the sync wrote rather than
     * the body, like every rule here. An invoice with no list yet (nothing
     * saved) is not blocked — there is nothing to fill in. Export only: a
     * domestic lorry has no container.
     *
     * It names the lists that are blank rather than saying *the packing
     * list*, which with three containers would not say which one to go and
     * fill in — the Line 2, 4 shape the colour rule already uses.
     */
    key: 'pl_container', level: 'block', tables: ['commercial_invoices'], when: isExport,
    check: (d) => {
      const id = Number(d.row.id) || 0;
      if (!id) return null;
      const pls = db.prepare('SELECT number, container_no FROM packing_lists WHERE invoice_id = ? ORDER BY id').all(id) as
        { number: string; container_no: string }[];
      const blank = pls.filter((pl) => !text(pl.container_no));
      if (!blank.length) return null;
      if (pls.length === 1) return 'The packing list has no container number.';
      return `Packing list ${blank.map((pl) => pl.number).join(', ')} ${blank.length > 1 ? 'have' : 'has'} no container number.`;
    },
  },
  ...([
    ['ci_origin', 'country_of_origin', 'Country of Origin'],
    ['ci_port_of_loading', 'port_of_loading', 'Port of Loading'],
    ['ci_port_of_discharge', 'port_of_discharge', 'Port of Discharge'],
    ['ci_final_destination', 'final_destination', 'Final Destination'],
    ['ci_arn', 'arn_ref', 'ARN / LUT Reference'],
  ] as const).map(([key, column, label]): Rule => ({
    key, level: 'block', tables: ['commercial_invoices'], when: isExport,
    check: (d) => (text(d.row[column]) ? null : `${label} is blank.`),
  })),

  /*
   * And every field on the sales order, with five exemptions the client
   * named (2026-09-15: *"Make all fields mandatory in sales order except SPOC,
   * PO Number"*; 2026-09-16: *"customer PO date not mandatory"* — it arrives
   * with the PO, which is often after the order is booked — and *"Remarks
   * also not mandatory"*, an internal note nothing prints — and *"Order received via not
   * mandatory"*, which carries a default anyway). The order has no approval to gate, so these bite on the PDF
   * and are listed on the form — the same words, from the same table.
   *
   * Not asked, and why: the advance figures, which legitimately read zero
   * (credit terms; nothing banked yet) and are read from the proforma once
   * one is linked; issued-by, currency and tax, which carry defaults; and the
   * exemptions. Customer, date and lines were already blocks.
   *
   * **Both production dates came off the list on 2026-09-24** (*"Make Original
   * promised date and revised production date not mandatory"*), which leaves
   * Payment Terms as the only order-scope field asked of a domestic order.
   * They were here because the Reports page keys on them — *Planned for
   * production* buckets orders under the revised date, falling back to the
   * scheduled and then the promised one — and that is a reason to want them
   * filled in rather than a reason to refuse the document: an order is booked
   * when the buyer commits, and the plant's date is often set afterwards.
   * What follows is that an order raised without them appears under
   * *Confirmed – not scheduled* on that page rather than on a date, and is
   * counted by neither the dashboard's overdue chip nor the order book's
   * Promised column until somebody fills one in. The fields and every reader
   * of them are untouched; only the refusal is gone.
   */
  ...([
    ['so_payment_terms', 'payment_terms', 'Payment Terms'],
    /*
     * Handled By (SPOC) — asked for 2026-10-07, in the same breath as the
     * dropdown that now offers the six names the desk actually uses. It is
     * the column the order book is read by to find whose order a row is,
     * and the Reports page folds its three pivots on it, so a blank one is
     * a row nobody is answerable for and a figure that falls into the
     * `(blank)` group on every sheet.
     *
     * The consequence is the one this list states about itself and is worth
     * repeating here, because this column has a backlog behind it: an order
     * already on file with no SPOC is **refused a reprint** until somebody
     * fills it in, there being no "an approved document always prints" on a
     * document with no approval. That is the trade the client asked for with
     * the form in front of them; the way back is deleting this one line.
     */
    ['so_spoc', 'spoc', 'Handled By (SPOC)'],
  ] as const).map(([key, column, label]): Rule => ({
    key, level: 'block', tables: ['orders'],
    check: (d) => (text(d.row[column]) ? null : `${label} is blank.`),
  })),
  ...([
    ['so_inco', 'inco_terms', 'INCO Terms'],
    ['so_containers', 'container_count', 'Containers'],
    ['so_port', 'port_of_discharge', 'Destination Port'],
  ] as const).map(([key, column, label]): Rule => ({
    key, level: 'block', tables: ['orders'], when: isExport,
    check: (d) => (text(d.row[column]) ? null : `${label} is blank.`),
  })),
];

/** Every rule this document breaks, blocking ones first. */
export function evaluate(d: CheckedDoc): Finding[] {
  const out: Finding[] = [];
  for (const rule of RULES) {
    if (!rule.tables.includes(d.table)) continue;
    if (rule.when && !rule.when(d)) continue;
    const message = rule.check(d);
    if (message) {
      out.push(rule.override
        ? { key: rule.key, level: rule.level, message, override: true }
        : { key: rule.key, level: rule.level, message });
    }
  }
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'block' ? -1 : 1));
}

const ITEM_TABLE: Record<CheckedTable, string> = {
  quotations: 'quotation_items',
  proforma_invoices: 'pi_items',
  commercial_invoices: 'invoice_items',
  credit_notes: 'credit_note_items',
  orders: 'order_items',
};

const FK: Record<CheckedTable, string> = {
  quotations: 'quotation_id',
  proforma_invoices: 'pi_id',
  commercial_invoices: 'invoice_id',
  credit_notes: 'credit_note_id',
  orders: 'order_id',
};

/** Load a document and judge it. Returns an empty list for one that is gone. */
export function checkDocument(table: CheckedTable, id: number): Finding[] {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row) return [];
  const items = db.prepare(
    `SELECT * FROM ${ITEM_TABLE[table]} WHERE ${FK[table]} = ? ORDER BY sort_order, id`
  ).all(id) as unknown as CheckedItem[];
  const customer = db.prepare('SELECT gstin FROM customers WHERE id = ?').get(Number(row.customer_id)) as
    { gstin: string } | undefined;
  // The issuing entity, not the default company: a group numbers and letterheads
  // per company, so the registration this document prints is that one's.
  const company = db.prepare('SELECT gstin, company_name FROM companies WHERE id = ?').get(Number(row.company_id)) as
    { gstin: string; company_name: string } | undefined;
  return evaluate({ table, row, items, customer, company });
}

/**
 * The sentence to refuse an approval with, or null when it may go ahead.
 *
 * Shaped like `lockError` and `qcBlockError` — a function returning the refusal
 * rather than one that throws or writes, so the rule is testable without the
 * HTTP harness this codebase does not have. **Warnings are not refusals**: only
 * a `block` finding stops anything.
 *
 * **`user` is who is asking, and all it decides is `override`.** A Super Admin
 * is not shown an overridable block, which is how *approved by a Super Admin*
 * is expressed without a second mechanism: the approval routes ask this with
 * `req.user` in hand, so the one person who may clear such a finding passes
 * the gate and approving is what records that they did. Omitting the argument
 * is the strict reading — every block refuses — which is the safe direction and
 * what a caller with nobody to name should get.
 *
 * The role is read by name rather than through `can()`, for the reason
 * `Rule.override` gives: `approval: full` belongs to Sales as well.
 */
export function incompleteError(
  table: CheckedTable,
  id: number,
  user?: { team_role?: unknown } | null
): string | null {
  const superAdmin = String(user?.team_role ?? '') === 'super_admin';
  const blocking = checkDocument(table, id)
    .filter((f) => f.level === 'block' && !(superAdmin && f.override));
  if (!blocking.length) return null;
  return `This ${NOUN[table]} is not finished: ${blocking.map((f) => f.message).join(' ')}`;
}
