import { db } from '../db/connection.js';

/**
 * Quality control: what to measure on a product, and whether what came off the
 * machine met it.
 *
 * **Pass and fail are never stored.** A result carries the measurement and the
 * tolerance it was taken against; whether that is a pass is arithmetic, and
 * arithmetic that is written down can disagree with the numbers beside it.
 * Same rule as `stock.ts` for balances and `costing.ts` for value.
 *
 * **The tolerance is copied onto the result** when the check is recorded,
 * rather than read back through the parameter. Tightening a spec next month
 * must not retroactively fail a batch that passed against the spec in force at
 * the time — the same reasoning that stamps `material_moves.rate` at receipt
 * instead of reading it through the purchase order.
 *
 * **A product with no parameters has no opinion**, and says so. `has_spec:
 * false` is not "everything passes", exactly as `hasRecipe: false` is not a
 * material requirement of zero. Most of the catalogue will start this way.
 */

export type QcKind = 'numeric' | 'boolean';

/**
 * Which block of the certificate a characteristic prints under.
 *
 * From Aglo's own 48mm cap certificate (2026-10-21, *"The format should be
 * like this"*), which prints three tables of different shapes rather than one
 * flat list: the defects looked for by eye, the dimensions measured against a
 * window, and the fitment tests answered in words.
 *
 * **`''` is silence, not a fourth block.** It is every parameter on file the
 * day this lands, and both documents read it as *this specification is not
 * sectioned* and print the single table they always did — so nothing already
 * issued changes, and a desk adopts the sections one product at a time.
 */
export const QC_SECTIONS = ['visual', 'dimensional', 'fitment'] as const;
export type QcSection = (typeof QC_SECTIONS)[number] | '';

/** What each block is called on the paper. */
export const QC_SECTION_LABEL: Record<string, string> = {
  visual: 'Visual Checks',
  dimensional: 'Dimensional Checks',
  fitment: 'Fitment Check',
};

/** A value this build knows, or '' — the rule a stored vocabulary follows. */
export function qcSectionOf(v: unknown): QcSection {
  const t = String(v ?? '').trim().toLowerCase();
  return (QC_SECTIONS as readonly string[]).includes(t) ? (t as QcSection) : '';
}

export interface QcParam {
  id: number;
  product_id: number;
  name: string;
  kind: QcKind;
  /** Which block of the certificate it prints under; '' is not sectioned. */
  section: QcSection;
  unit: string;
  /**
   * 1 when this characteristic is observed as a min and a max across the
   * batch rather than as one reading — see `schema.sql`. Meaningless on a
   * boolean.
   */
  ranged: number;
  min_value: number | null;
  max_value: number | null;
  notes: string;
  sort_order: number;
}

export interface QcResult {
  id: number;
  check_id: number;
  param_id: number | null;
  name: string;
  kind: QcKind;
  /** Copied from the parameter, so a certificate keeps the block it was issued under. */
  section: QcSection;
  unit: string;
  /** The reading, or the **lowest** observed where the characteristic is ranged. */
  value: number | null;
  /** The highest observed; null on anything but a ranged characteristic. */
  value_max: number | null;
  ranged: number;
  /** 1 when the answer recorded was *not applicable* — see `schema.sql`. */
  na: number;
  /** 1 when the answer was *it conforms*, with no figure — a pass. */
  complied: number;
  /** The words written in place of the default wording; blank prints as before. */
  observation: string;
  min_value: number | null;
  max_value: number | null;
  notes: string;
  sort_order: number;
  /**
   * Derived: true, false, or null — which covers **both** nothing measured and
   * a deliberate *not applicable*. Neither is a verdict, and `decorate` counts
   * neither towards one.
   */
  ok: boolean | null;
}

export interface QcCheck {
  id: number;
  work_order_id: number;
  date: string;
  shift: string;
  sample_size: number | null;
  inspector: string;
  notes: string;
  results: QcResult[];
  /**
   * Derived from the results: false if any measured value is out of tolerance,
   * true if at least one was measured and none failed, null if nothing was.
   * A check with nothing recorded is **not** a pass.
   */
  passed: boolean | null;
  failed_count: number;
}

/** Whether one measurement sits inside the tolerance recorded against it. */
export function resultOk(r: {
  kind: string; value: number | null; value_max?: number | null;
  min_value: number | null; max_value: number | null;
  na?: number | boolean | null;
  complied?: number | boolean | null;
}): boolean | null {
  /*
   * **Not applicable is an answer, not a verdict** (2026-10-16). It is
   * recorded, it prints on the certificate, and it neither passes nor fails —
   * so it reads as null exactly as an unmeasured row does, and `decorate`
   * counts neither towards a pass. A check made of nothing but NA has decided
   * nothing, which is the honest reading of it.
   */
  if (r.na) return null;
  /*
   * **Complied is a pass, and the only answer here with no number behind it.**
   * Asked before the value check because there is no value to ask about: the
   * inspector has said the characteristic conforms without writing a figure,
   * which is what their own paper does on a dimension checked with a gauge
   * rather than measured. Not applicable says the opposite — that it does not
   * apply at all — and is no verdict, which is why the two are separate
   * columns rather than one tri-state.
   */
  if (r.complied) return true;
  if (r.value === null || r.value === undefined) return null;
  // A visual check is its own verdict: 1 is pass, anything else is not.
  if (r.kind === 'boolean') return Number(r.value) === 1;
  /*
   * A **ranged** characteristic is judged on both ends: the lowest piece
   * observed has to clear the floor and the highest has to clear the ceiling.
   * One expression serves both shapes — on a single reading the two ends are
   * the same number — so nothing already on file changes its answer.
   */
  const lo = Number(r.value);
  const hi = r.value_max === null || r.value_max === undefined ? lo : Number(r.value_max);
  // Either end may be open — a wall thickness can have a floor and no ceiling.
  if (r.min_value !== null && lo < r.min_value) return false;
  if (r.max_value !== null && hi > r.max_value) return false;
  return true;
}

/**
 * `resultOk` restated in SQL, for a caller that must filter and count in the
 * database rather than over rows already fetched — the QC register, which is
 * paged, so a verdict computed afterwards could only ever judge one page.
 *
 * It lives **here**, next to the function it duplicates, because two copies of
 * a rule in two files is how they come apart; and it is not assumed to agree —
 * `qcRegister.test.ts` runs both over a matrix of kinds, readings and
 * open-ended bounds and asserts they answer identically. Expects the results
 * table aliased `r`.
 */
export const RESULT_FAILED_SQL = `
  r.na <> 1 AND r.complied <> 1 AND r.value IS NOT NULL AND CASE
    WHEN r.kind = 'boolean' THEN r.value <> 1
    ELSE (r.min_value IS NOT NULL AND r.value < r.min_value)
      OR (r.max_value IS NOT NULL AND COALESCE(r.value_max, r.value) > r.max_value)
  END`;

/**
 * *Did this row reach a verdict at all* — `resultOk() !== null`, in SQL.
 *
 * The register is paged, so it counts and filters in the database; before
 * `complied` existed "has a reading" was simply `value IS NOT NULL`, written
 * out at both call sites. A complied row has **no value** and is a pass, so
 * left alone the register would have called a sheet of them *unmeasured*
 * while `decorate` called the same check *passed* — two copies of one rule
 * disagreeing, which is what this file already pays a test to prevent.
 *
 * `resultOkMatrix` in `qcRegister.test.ts` runs this against `resultOk` over
 * every combination and asserts they never differ. Expects `qc_results`
 * aliased `r`.
 */
export const RESULT_DECIDED_SQL = `
  r.na <> 1 AND (r.complied = 1 OR r.value IS NOT NULL)`;

/**
 * The specification in force for a product, for a given customer.
 *
 * A customer's rows **replace** the product's default rather than merging with
 * it: dimensions and tolerances genuinely differ between customers for the same
 * part, and a spec assembled out of two rows is one nobody can check by reading
 * it. So there is one list, and `specOwner` says whose.
 *
 * A customer with no rows of their own falls back to the default, which is why
 * nothing on file changed when the column arrived.
 */
export function paramsFor(productId: number | null, customerId?: number | null): QcParam[] {
  if (!productId) return [];
  if (customerId) {
    const own = db.prepare(
      'SELECT * FROM product_qc_params WHERE product_id = ? AND customer_id = ? ORDER BY sort_order, id'
    ).all(productId, customerId) as unknown as QcParam[];
    if (own.length) return own;
  }
  return db.prepare(
    'SELECT * FROM product_qc_params WHERE product_id = ? AND customer_id IS NULL ORDER BY sort_order, id'
  ).all(productId) as unknown as QcParam[];
}

/**
 * **Which characteristic a reading is of**, for a reading whose link to the
 * specification was broken (2026-11-15, the client on a correction page
 * drawing each of their characteristics twice: *"make it better and user
 * friendly"*).
 *
 * `qc_results.param_id` is `ON DELETE SET NULL` because the specification
 * used to be deleted and reinserted whole on every edit, and the schema's own
 * note says *nothing depends on it still pointing somewhere*. That stopped
 * being true when the correction page was built: it reads an unlinked result
 * as **a check nobody specified**, so after any edit to a product's
 * specification every reading already on file drew as a custom row beside the
 * specification's own row, empty — measured, a three-characteristic list given
 * a fourth came back with all three readings orphaned. The write no longer
 * does that (`PUT /products/:id/qc-params` keeps a surviving characteristic's
 * id); this is what the readings already on file are read back through.
 *
 * **Derived on read rather than written back**, the call this module makes
 * about every verdict it reports: nothing is corrected behind anybody's back,
 * and the next ordinary save of that inspection stores the link for good,
 * since the page sends the parameter it drew the row under.
 *
 * Matched on **name and kind**, and deliberately on nothing else: a tolerance
 * corrected or a block re-sectioned leaves the reading carrying what it was
 * taken against — which is the whole reason those are copied onto it — and
 * both are still the same characteristic. Three things stop it claiming a
 * reading that is genuinely nobody's:
 *
 * - a characteristic **two rows of one list answer to** is left alone, there
 *   being no way to say which;
 * - one **another reading in the same inspection already holds** is left
 *   alone, or the form would draw two answers in one row and keep the second;
 * - and a reading matching **nothing in force** stays what it is, which is
 *   what a check added on the spot has always been.
 */
export function withResolvedParams(params: QcParam[], checks: QcCheck[]): QcCheck[] {
  if (!params.length) return checks;
  const byName = new Map<string, QcParam | null>();
  for (const p of params) {
    const key = `${p.name.trim().toLowerCase()}\u0000${p.kind}`;
    // Named twice in one list: there is no answer, so there is no match.
    byName.set(key, byName.has(key) ? null : p);
  }
  return checks.map((c) => {
    if (!c.results.some((r) => r.param_id === null)) return c;
    const taken = new Set(c.results.map((r) => r.param_id).filter((x): x is number => x !== null));
    return {
      ...c,
      results: c.results.map((r) => {
        if (r.param_id !== null) return r;
        const p = byName.get(`${(r.name ?? '').trim().toLowerCase()}\u0000${r.kind}`);
        if (!p || taken.has(p.id)) return r;
        taken.add(p.id);
        return { ...r, param_id: p.id };
      }),
    };
  });
}

/** A buyer who has written their own list for this product, and how long it is. */
export interface SpecOverride {
  customer_id: number;
  customer_name: string;
  /** Characteristics on it — what makes the picker worth reading before picking. */
  count: number;
}

/**
 * **Who has their own specification for this product.**
 *
 * Asked for so the editor can copy one buyer's list onto another (2026-11-16,
 * the client: *"Add option to copy from customer like there is option to copy
 * from another product"*). It is the list of real answers rather than the
 * customer book: on a book of several hundred buyers a picker offering all of
 * them would answer *"they have no specification to copy"* to almost every
 * press, which is the dead control this codebase keeps refusing.
 *
 * The **default is not in here** and is offered separately by the editor,
 * since it is a list this product always has rather than a buyer who happens
 * to hold one.
 */
export function specOverrides(productId: number | null): SpecOverride[] {
  if (!productId) return [];
  const rows = db.prepare(
    `SELECT q.customer_id AS customer_id,
            COALESCE(c.name, '') AS customer_name,
            COUNT(*) AS count
       FROM product_qc_params q
       JOIN customers c ON c.id = q.customer_id
      WHERE q.product_id = ? AND q.customer_id IS NOT NULL
      GROUP BY q.customer_id, c.name
      ORDER BY c.name`
  ).all(productId) as Record<string, unknown>[];
  // Built rather than cast: the driver hands back its own row objects, and a
  // count read straight off one is not a number the client can rely on.
  return rows.map((r) => ({
    customer_id: Number(r.customer_id),
    customer_name: String(r.customer_name ?? ''),
    count: Number(r.count),
  }));
}

/** Whose specification is being applied — for the screen and the report. */
export function specOwner(productId: number | null, customerId?: number | null): 'customer' | 'default' | 'none' {
  if (!productId) return 'none';
  if (customerId) {
    const own = db.prepare(
      'SELECT COUNT(*) AS c FROM product_qc_params WHERE product_id = ? AND customer_id = ?'
    ).get(productId, customerId) as { c: number };
    if (Number(own.c) > 0) return 'customer';
  }
  const base = db.prepare(
    'SELECT COUNT(*) AS c FROM product_qc_params WHERE product_id = ? AND customer_id IS NULL'
  ).get(productId) as { c: number };
  return Number(base.c) > 0 ? 'default' : 'none';
}

function decorate(check: Record<string, unknown>, results: QcResult[]): QcCheck {
  const withOk = results.map((r) => ({ ...r, ok: resultOk(r) }));
  const measured = withOk.filter((r) => r.ok !== null);
  const failed = withOk.filter((r) => r.ok === false);
  return {
    ...(check as unknown as Omit<QcCheck, 'results' | 'passed' | 'failed_count'>),
    results: withOk,
    passed: measured.length === 0 ? null : failed.length === 0,
    failed_count: failed.length,
  };
}

/** Every check against several jobs at once, keyed by work order. */
export function checksForWorkOrders(workOrderIds: number[]): Map<number, QcCheck[]> {
  const out = new Map<number, QcCheck[]>();
  if (!workOrderIds.length) return out;
  const checks = db.prepare(
    `SELECT * FROM qc_checks WHERE work_order_id IN (${workOrderIds.map(() => '?').join(',')})
     ORDER BY date, id`
  ).all(...(workOrderIds as never[])) as Record<string, unknown>[];
  if (!checks.length) return out;
  const results = db.prepare(
    `SELECT * FROM qc_results WHERE check_id IN (${checks.map(() => '?').join(',')})
     ORDER BY sort_order, id`
  ).all(...(checks.map((c) => c.id) as never[])) as unknown as QcResult[];
  const byCheck = new Map<number, QcResult[]>();
  for (const r of results) {
    const list = byCheck.get(r.check_id) ?? [];
    list.push(r);
    byCheck.set(r.check_id, list);
  }
  for (const c of checks) {
    const wo = Number(c.work_order_id);
    const list = out.get(wo) ?? [];
    list.push(decorate(c, byCheck.get(Number(c.id)) ?? []));
    out.set(wo, list);
  }
  return out;
}

/** Every check against one job, oldest first, each with its verdict. */
export function checksForWorkOrder(workOrderId: number): QcCheck[] {
  return checksForWorkOrders([workOrderId]).get(workOrderId) ?? [];
}

/**
 * The same, keyed by **lot** rather than by job (2026-12-29).
 *
 * A lot opened against a delivery of bought-in goods has no work order, so
 * there is nothing for `checksForWorkOrders` to key on — but its check names
 * the lot, which is what a *final* check always does. Decorated by the same
 * `decorate`, so there is one definition of a pass whichever side the lot
 * came from.
 */
export function checksForBatches(batchIds: number[]): Map<number, QcCheck[]> {
  const out = new Map<number, QcCheck[]>();
  if (!batchIds.length) return out;
  const checks = db.prepare(
    `SELECT * FROM qc_checks WHERE batch_id IN (${batchIds.map(() => '?').join(',')})
     ORDER BY date, id`
  ).all(...(batchIds as never[])) as Record<string, unknown>[];
  if (!checks.length) return out;
  const results = db.prepare(
    `SELECT * FROM qc_results WHERE check_id IN (${checks.map(() => '?').join(',')})
     ORDER BY sort_order, id`
  ).all(...(checks.map((c) => c.id) as never[])) as unknown as QcResult[];
  const byCheck = new Map<number, QcResult[]>();
  for (const r of results) {
    const list = byCheck.get(r.check_id) ?? [];
    list.push(r);
    byCheck.set(r.check_id, list);
  }
  for (const c of checks) {
    const b = Number(c.batch_id);
    const list = out.get(b) ?? [];
    list.push(decorate(c, byCheck.get(Number(c.id)) ?? []));
    out.set(b, list);
  }
  return out;
}

export interface QcSummary {
  /** False when the product has no parameters — no opinion, not a pass. */
  has_spec: boolean;
  checks: number;
  /** Checks where something was measured and nothing failed. */
  passed: number;
  failed: number;
  /** The most recent verdict, which is what the pill on a job shows. */
  last_result: boolean | null;
  last_date: string;
}

export function summaryForWorkOrder(workOrderId: number, productId: number | null, customerId?: number | null): QcSummary {
  const checks = checksForWorkOrder(workOrderId);
  const decided = checks.filter((c) => c.passed !== null);
  const last = decided[decided.length - 1];
  return {
    has_spec: paramsFor(productId, customerId).length > 0,
    checks: checks.length,
    passed: decided.filter((c) => c.passed).length,
    failed: decided.filter((c) => !c.passed).length,
    last_result: last ? last.passed : null,
    last_date: last ? last.date : '',
  };
}

/**
 * Nothing ships until it has passed QC.
 *
 * The rule the client asked for on 2026-09-05: *"only after QC it should be
 * available for dispatch"*. Shaped like `linkError` and `lockError` — a
 * function returning the sentence to refuse with, or null — so the route calls
 * it and the rule is testable without an HTTP harness, which this codebase
 * does not have.
 *
 * Three things it has to get right, and each was a way to get it silently
 * wrong.
 *
 * **A product with no specification is never blocked.** `has_spec: false`
 * means nobody has said what to measure, which is not a failure — the rule
 * this module states twice about itself. Blocking those would have stopped
 * every despatch on the day this shipped, since most of the catalogue has no
 * spec recorded.
 *
 * **A check with nothing measured is not a pass.** The verdict is
 * `measured.length === 0 ? null : failed.length === 0`, which is why this asks
 * `decorate` rather than writing the arithmetic again in SQL: a second
 * definition of "passed" would drift from the one on the screen.
 *
 * **The line position counts charge lines.** `work_orders.order_line` is
 * 0-based over *all* order items — `orderLines.ts` numbers first and drops
 * charges afterwards — so an order whose first line is freight has its first
 * goods line at position 1. Numbering after the filter would gate the wrong
 * line and no ordinary fixture would catch it.
 *
 * A spec'd line with **no work order at all** is blocked: not raising a job
 * would otherwise be the way around the gate entirely. **Unless the product
 * is bought in** (`products.made_here = 0`, 2026-09-11): such a line has no
 * job by nature and nothing made here to have inspected, so it is passed over
 * like a charge line — the silence-is-not-failure rule, one more case.
 *
 * **Two callers now, and one definition of a pass.** The despatch register
 * asks it before goods may leave, and `documentChecks.ts` asks it before a
 * commercial invoice may be approved — the client's ERP specification of
 * 2026-09-10 naming both as its Hard Stop. `context` supplies the two words
 * the sentence needs and nothing else: writing the rule a second time for
 * the invoice is exactly how the two would come to disagree about what
 * passing means, which is the thing this module says twice about itself.
 */
/**
 * **When a lot carries a certificate**, as SQL — a number on it *and* that
 * certificate issued rather than drafted (2026-10-24).
 *
 * One rule in two spellings, the exception `RESULT_FAILED_SQL` already
 * establishes and paid for the same way: this is the paged half (the QC gate
 * below and the COA register both ask it of rows they never load), while
 * `cleared` on a `Batch` is the TypeScript half, and `batch.test.ts` asserts
 * the two answer identically over every state a lot can be in. If they ever
 * part, a draft certificate clears goods — which is the specification's own
 * Hard Stop walked around, so it is worth a test with the reason on it.
 *
 * It lives **here rather than in `services/batch.ts`** for the reason
 * `lotsForLine` does, immediately below: that file imports this one, so a
 * fact both need has to sit on this side of the circle.
 */
export const certifiedSql = (alias = 'b') =>
  `(${alias}.coa_no <> '' AND ${alias}.coa_status <> 'draft')`;

/**
 * The identified lots on one order line, and how many carry a certificate.
 *
 * Lives here rather than in `services/batch.ts` so that nothing closes a
 * circle: that file imports `checksForWorkOrder` from this one, and this is
 * the only batch fact the gate below needs. It is one statement over
 * `batches`, no QC arithmetic — whether a lot *passed* is `batch.ts`'s
 * question, and a COA is only ever issued on a pass.
 */
function lotsForLine(orderId: number, pos: number): { total: number; cleared: number; drafted: number } {
  const r = db.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN ${certifiedSql()} THEN 1 ELSE 0 END), 0) AS cleared,
            COALESCE(SUM(CASE WHEN b.coa_status = 'draft' THEN 1 ELSE 0 END), 0) AS drafted
       FROM batches b
       JOIN work_orders w ON w.id = b.work_order_id
      WHERE w.order_id = ? AND w.order_line = ? AND w.status <> 'cancelled'`
  ).get(orderId, pos) as { total: number; cleared: number; drafted: number };
  return { total: Number(r.total), cleared: Number(r.cleared), drafted: Number(r.drafted) };
}

export type QcContext = 'dispatch' | 'invoice';

/**
 * The words each caller's sentence needs, so a caller cannot pass them
 * inconsistently — and, since 2026-11-03, so the sentence cannot **claim a
 * refusal that does not happen**.
 *
 * A dispatch is still refused outright, and says so. An invoice is only
 * *warned* about (see the `qc` rule in `documentChecks.ts`), so the clause
 * saying it cannot go out is dropped rather than reworded: what is left is
 * the fact and what to do about it, which is the whole of what a warning has
 * to say. A warning asserting a block that is not there is how people learn
 * to stop reading the strip it prints in.
 */
/*
 * **Neither context claims a refusal any more** (the invoice on 2026-11-03,
 * and dispatch later the same day: *"Allow dispatch without COA"*).
 *
 * Both clauses are empty, so each is **dropped** rather than reworded and
 * what is left is the fact and what to do about it. A sentence ending *"so
 * it cannot be dispatched"* over a lorry the save would now take is the kind
 * of wording this codebase records as a real defect: a prompt naming the
 * wrong thing is how people learn to ignore the strip it prints in.
 *
 * They are kept as fields rather than deleted because they are what a
 * refusal would need if either gate is put back, and because `noun` still
 * carries the one word the line-shape refusals use.
 */
const CONTEXT: Record<QcContext, { noun: string; stop: string; gate: string }> = {
  dispatch: { noun: 'dispatch', stop: '', gate: '' },
  invoice: { noun: 'invoice', stop: '', gate: '' },
};

export function qcBlockError(
  orderId: number,
  lines: { order_line?: unknown }[],
  context: QcContext = 'dispatch',
): string | null {
  const { noun, stop, gate } = CONTEXT[context];
  // Every line of the order, numbered exactly as orderLines.ts numbers them —
  // charge lines included, because they take a position too.
  const items = db.prepare(
    `SELECT ROW_NUMBER() OVER (ORDER BY oi.sort_order, oi.id) - 1 AS pos, oi.product_id, oi.description, oi.is_charge,
            COALESCE(p.made_here, 1) AS made_here
       FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ?`
  ).all(orderId) as { pos: number; product_id: number | null; description: string; is_charge: number; made_here: number }[];

  // Judged against this customer's own tolerances where they have some.
  const owner = db.prepare('SELECT customer_id, is_export, coa_required FROM orders WHERE id = ?').get(orderId) as
    { customer_id: number; is_export: number; coa_required: number } | undefined;

  /*
   * **Whether a certificate is demanded at all** (2026-10-21, the client:
   * *"COA is compulsory for only export order. It is required for only some
   * specific domestic orders."*). An export order always needs one; a
   * domestic one needs it where somebody ticked it on the order.
   *
   * Where it is demanded, a passing job check is **not** enough: the line
   * must have a lot carrying a COA. Everywhere else the rule is exactly what
   * it was — a cleared lot where there are lots, the job-level pass where
   * there are none — so no domestic order on file changes its answer, and
   * the imported backlog is untouched.
   */
  const needsCoa = !!(Number(owner?.is_export) || Number(owner?.coa_required));

  const wanted = new Set<number>();
  for (const l of lines) {
    const pos = Number(l.order_line);
    if (!Number.isInteger(pos) || pos < 0) return `Every ${noun} line must say which order line it is against`;
    if (!items.some((it) => Number(it.pos) === pos)) {
      return `Line ${pos + 1} is not on this order — it may have been edited since`;
    }
    wanted.add(pos);
  }
  if (!wanted.size) return null;

  const jobs = db.prepare(
    "SELECT id, order_line FROM work_orders WHERE order_id = ? AND status <> 'cancelled'"
  ).all(orderId) as { id: number; order_line: number }[];
  const checks = checksForWorkOrders(jobs.map((j) => Number(j.id)));

  for (const pos of [...wanted].sort((a, b) => a - b)) {
    const line = items.find((it) => Number(it.pos) === pos)!;
    // A charge is a fee, not goods: there is nothing to inspect. Nor is there
    // on a bought-in product — nothing was made here to have been checked.
    if (Number(line.is_charge) || !Number(line.made_here)) continue;
    if (paramsFor(line.product_id, owner?.customer_id).length === 0) continue;
    const name = line.description || `Line ${pos + 1}`;
    /*
     * Once a line is being made in **identified lots, the certificate is the
     * evidence** — the specification's *"QC_PASSED with a valid COA attached"*.
     * A COA is only ever issued against a passing final check, so a cleared
     * lot is strictly stronger than the job-level pass below and stands in its
     * place rather than being demanded on top of it.
     *
     * **One cleared lot is enough, not all of them.** A line made in three
     * batches and shipped in parts would otherwise be blocked by the batch
     * still on the machine, which is the ordinary case here — partial
     * shipments are why the whole dispatch register exists. The exact
     * question — *which* lot went on this lorry — is now answerable, and is
     * answered where it is asked: a trip may name its lots, and
     * `despatchBatchError` holds each named one to a COA of its own. This
     * stays the line-level rule it always was, for the trips that name none.
     *
     * A line with **no lots at all** falls through to the job-level rule, so
     * every order already on file behaves exactly as it did — batching is
     * something you start doing, not something this imposes retroactively.
     */
    const lots = lotsForLine(orderId, pos);
    if (lots.total > 0) {
      if (lots.cleared === 0) {
        /*
         * **A draft is named rather than denied** (2026-10-24). Somebody
         * looking at a certificate on the COA register and told that no batch
         * of the line carries one would reasonably conclude the app had lost
         * it — the number is there, and what is true is that it has not gone
         * out. Different fact, different thing to do about it.
         */
        if (lots.drafted > 0) {
          return `${name}: its ${lots.drafted === 1 ? 'batch is' : 'batches are'} on a `
            + `Certificate of Analysis that has been withdrawn and not issued again${stop}. `
            + 'Issue that certificate from the COA register, or discard it and certify afresh.';
        }
        return `${name}: no batch of it carries a Certificate of Analysis${stop}. `
          + 'Issue a COA against a batch that has passed its final check.';
      }
      continue;
    }
    /*
     * ...unless this order demands a certificate, where a job-level pass is
     * not the evidence asked for. The sentence names **why** it is demanded,
     * since an export order needs no tick and a domestic one carries one.
     */
    if (needsCoa) {
      return `${name} needs a Certificate of Analysis ${gate}— `
        + `${Number(owner?.is_export) ? 'this is an export order' : 'this order is marked COA required'}. `
        + 'Press Certify on the Quality queue, or inspect the batch on the job and issue its COA.';
    }
    const passed = jobs
      .filter((j) => Number(j.order_line) === pos)
      .some((j) => (checks.get(Number(j.id)) ?? []).some((c) => c.passed === true));
    if (!passed) {
      return `${name} has not passed QC yet${stop}. `
        + 'Record a passing quality check against its work order first.';
    }
  }
  return null;
}
