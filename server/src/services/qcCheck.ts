import { db, transaction } from '../db/connection.js';
import { nextNumber } from './numbering.js';
import { paramsFor, qcSectionOf } from './qc.js';

/**
 * What an inspection **is** — the guard, the specification in force, and the
 * write — and the act of putting a certificate number on a set of lots.
 *
 * These lived in `routes/workOrders.ts` until 2026-12-29, when the arrival
 * inspection of bought-in goods became their second caller. A service may not
 * import from a route, and two copies of *what counts as an inspection* on a
 * document that clears goods is the worst way for two things to disagree —
 * which is the very reason `checkError` was split out of its own route in the
 * first place (2026-10-21). So they are here, and both callers read them.
 *
 * **Nothing about them knows what a job is.** `specFor` wants an `order_id`
 * and a `product_id`; a delivery supplies both exactly as a work order does,
 * which is what lets the goods-in path reuse all of this unchanged rather than
 * growing a second quality system beside it.
 */

/** A number, or null where the field is blank — the route's own `numOrNull`. */
const numOrNull = (v: unknown) =>
  v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v);

/** The tolerances in force for this job's customer, by parameter id. */
export function specFor(wo: Record<string, unknown>) {
  const specCustomer = (db.prepare('SELECT customer_id FROM orders WHERE id = ?')
    .get(Number(wo.order_id)) as { customer_id: number } | undefined)?.customer_id ?? null;
  return new Map(paramsFor(wo.product_id as number | null, specCustomer).map((p) => [p.id, p]));
}

/**
 * What a check has to be before it is one, in words — the guard shape this
 * codebase uses for every rule somebody has to be told about.
 *
 * **Extracted when `certify` became its second caller** (2026-10-21). Two
 * copies of *what counts as an inspection* is how the shortcut would come to
 * accept a check the ordinary route refuses, which on a document that clears
 * goods is the worst way for two things to disagree.
 */
export function checkError(wo: Record<string, unknown>, body: Record<string, unknown>): string | null {
  if (!String(body.date ?? '').trim()) return 'Date is required';
  const spec = specFor(wo);
  const rows = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  const given = (v: unknown) => v !== '' && v !== null && v !== undefined;
  const recorded = rows.filter((r) => given(r.value) || r.na || r.complied);
  // A row that reached a verdict: a figure, or *it conforms*. An N/A is an
  // answer and still not an inspection — `resultOk`'s own rule, read here.
  const decided = recorded.filter((r) => !r.na && (given(r.value) || r.complied));
  if (!decided.length) return 'Record at least one measurement';
  for (const r of recorded) {
    const pid = Number(r.param_id);
    if (Number.isFinite(pid) && pid > 0) {
      if (!spec.has(pid)) return 'That check is not on the specification for this product';
      continue;
    }
    // A row that names no parameter is a custom check, and a custom check
    // with no name is a blank line in the editor rather than an inspection.
    if (!String(r.name ?? '').trim()) return 'A custom check needs a name';
  }
  for (const r of decided) {
    const param = paramOf(r, spec)!;
    // Nothing to check: no figure was claimed.
    if (r.complied || param.kind === 'boolean') continue;
    /*
     * **The range is asked for only where a range was promised**, and the
     * promise is explicit (2026-10-21, the client: *"in some cases instead of
     * giving max min values we give avg value"*). Before this a ranged
     * characteristic was refused outright with one figure, so the only way to
     * record an average was to untick `ranged` on the specification — which
     * then applies to every batch and loses the range on the ones that do
     * carry one.
     *
     * `mode` says which answer was given rather than it being inferred from a
     * blank box, because a blank cannot tell a deliberate average from a
     * forgotten *highest* — and that is exactly what this guard is worth
     * keeping for. A caller that sends no mode falls back to the
     * specification, so nothing that worked before changes.
     */
    if (answerMode(r, param) !== 'range') continue;
    if (!given(r.value_max)) {
      return `${param.name} is observed as a range — record the highest as well as the lowest, `
        + 'or record it as a single figure instead';
    }
    if (Number(r.value_max) < Number(r.value)) {
      return `${param.name}: the highest observed is below the lowest`;
    }
  }
  return null;
}

/**
 * What this row is a check **of** — a parameter on the specification, or one
 * the inspector wrote on the spot.
 *
 * **A custom check needs no table of its own**, which is the whole reason it
 * is cheap: `qc_results.param_id` has been nullable since it was written (the
 * spec is rewritten whole on every edit and a result has to survive that), and
 * the row already copies the name, the kind, the section, the unit and the
 * tolerance — everything needed to read it back. So a check nobody specified
 * is simply a result that points at no parameter, and every reader of one —
 * `resultOk`, `decorate`, the register, the report and the certificate —
 * already handles it without being told.
 *
 * 2026-10-22, the client: *"give option to add a custom check in that
 * section"*. It carries a **section**, so it lands in the right block of the
 * certificate by the same rule a specified one does.
 *
 * Asked by both `checkError` and `insertCheck`, or the two would come to
 * disagree about which rows are checks at all — on a document that clears
 * goods, the worst way for two things to differ.
 */
export function paramOf(r: Record<string, unknown>, spec: Map<number | undefined, QcParamish>): QcParamish | null {
  const pid = Number(r.param_id);
  if (Number.isFinite(pid) && pid > 0) return spec.get(pid) ?? null;
  const name = String(r.name ?? '').trim();
  if (!name) return null;
  return {
    id: null,
    name,
    kind: String(r.kind) === 'numeric' ? 'numeric' : 'boolean',
    // An unknown section reads as none rather than being trusted, the rule a
    // stored vocabulary follows everywhere here.
    section: qcSectionOf(r.section),
    unit: String(r.unit ?? '').trim(),
    // A custom check is answered as one figure or as pass/fail; a range is a
    // property of a parameter somebody specified.
    ranged: 0,
    min_value: numOrNull(r.min_value),
    max_value: numOrNull(r.max_value),
  };
}

/** A parameter, or the shape of one a custom check declares for itself. */
type QcParamish = {
  id: number | null; name: string; kind: string; section: string; unit: string;
  ranged: number | boolean; min_value: number | null; max_value: number | null;
};

/** How one row was answered: a range across the batch, or a single figure. */
export function answerMode(r: Record<string, unknown>, param: { ranged?: unknown; kind?: unknown }): 'range' | 'value' {
  if (String(param.kind) === 'boolean') return 'value';
  if (r.mode === 'range') return 'range';
  if (r.mode === 'value') return 'value';
  return param.ranged ? 'range' : 'value';
}

/**
 * The readings themselves, written against the specification in force.
 *
 * **Split out when correcting a check became its second caller** (2026-10-24):
 * an edit is this list written again, so one function owns what a row means —
 * that N/A wins over everything, that a range is stored only where one was
 * actually given, and that the tolerance is copied onto the row. Two
 * definitions of that, on readings that clear goods, is the worst way for two
 * things to disagree.
 *
 * Assumes `checkError` has already passed; wrap in a transaction.
 */
export function writeResults(checkId: number, wo: Record<string, unknown>, body: Record<string, unknown>): void {
  const spec = specFor(wo);
  const rows = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  const given = (v: unknown) => v !== '' && v !== null && v !== undefined;
  const recorded = rows.filter((r) => given(r.value) || r.na || r.complied);
  const ins = db.prepare(
    `INSERT INTO qc_results (check_id, param_id, name, kind, section, unit, value, value_max, ranged, na,
                             complied, observation, min_value, max_value, notes, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  recorded.forEach((r, i) => {
    const param = paramOf(r, spec)!;
    const na = r.na ? 1 : 0;
    // Not applicable wins: it says the characteristic does not apply at all,
    // which no claim about conformity can be made on top of.
    const complied = !na && r.complied ? 1 : 0;
    // Stored as a range only where one was actually given, so the certificate
    // can tell an observed span from a single figure without re-deriving it.
    const ranged = !na && !complied && param.kind !== 'boolean'
      && answerMode(r, param) === 'range' ? 1 : 0;
    ins.run(
      // Null for a custom check — nothing on the specification to point at.
      checkId, param.id ?? null, param.name, param.kind, param.section ?? '', param.unit,
      na || complied ? null : param.kind === 'boolean' ? (r.value ? 1 : 0) : Number(r.value),
      ranged ? Number(r.value_max) : null,
      ranged, na,
      complied, String(r.observation ?? '').trim(),
      param.min_value, param.max_value, String(r.notes ?? ''), i
    );
  });
}

/** Write it. Assumes `checkError` has already passed; wrap in a transaction. */
export function insertCheck(userId: number | null, jobId: number | null, wo: Record<string, unknown>, body: Record<string, unknown>, batchId: number | null): number {
  const info = db.prepare(
    `INSERT INTO qc_checks (work_order_id, batch_id, date, shift, sample_size, inspector, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(jobId, batchId, String(body.date), String(body.shift ?? ''), numOrNull(body.sample_size),
    String(body.inspector ?? ''), String(body.notes ?? ''), userId);
  const checkId = Number(info.lastInsertRowid);
  writeResults(checkId, wo, body);
  return checkId;
}

/** The four header facts a certificate is written with — one argument, not four positional ones. */
export type CoaHead = { approvedBy: string; buyerOrder: string; extra: string; header: string };

export function writeCoa(
  ids: number[], date: string, userId: number, companyId: number, head: CoaHead
): string {
  let number = '';
  transaction(() => {
    number = nextNumber('coa', { companyId, date });
    const set = db.prepare(
      `UPDATE batches SET coa_no = ?, coa_date = ?, coa_issued_by = ?, coa_approved_by = ?,
                          coa_buyer_order = ?, coa_extra = ?, coa_header = ? WHERE id = ?`
    );
    for (const id of ids) {
      set.run(number, date, userId, head.approvedBy, head.buyerOrder, head.extra, head.header, id);
    }
  });
  return number;
}
