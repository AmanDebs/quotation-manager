import { db } from '../db/connection.js';

/**
 * How a shift is read back, and the days the plant does not run.
 *
 * What is left of the shift vocabulary added on 2026-11-24 for the shift
 * planner, which was withdrawn on 2026-12-15. The hours, the capacity and
 * the per-line shift count went with it — nothing is planned into a shift
 * any more — and these two stayed because they have readers of their own:
 * **booking output** normalises what it stores, and the **day planner** on
 * the Work Orders page steps over a shut-down.
 *
 * The two shifts themselves (A and B, their own certificate's *Batch No:
 * 05032026A+B*) are now stated only where they are offered, in the output
 * dialog's picker. There is nothing left here to keep in step with it: this
 * file no longer decides what a shift *is*, only how one is spelled.
 */

/**
 * Read a stored shift back.
 *
 * **Free text behind the list**, the rule `unitOptions` and `DeskPersonInput`
 * both follow: every entry already on file was typed by hand, and a value this
 * build does not know is **kept as it stands** rather than cleared or refused
 * — a record is not corrected by a release that stops offering its value.
 * Trimmed and upper-cased so `a`, `A ` and `A` are one shift, which is what
 * keeps one spelling in the book when several people are typing into it.
 */
export const normaliseShift = (v: unknown): string => String(v ?? '').trim().toUpperCase();


/* ------------------------------------------------------------- the calendar */

/**
 * The days the plant does not run.
 *
 * **Empty by default, and that is what makes it safe.** The client's answer on
 * 2026-11-16 was that the plant runs seven days, which is why `layOutQueue`
 * has no calendar and its arithmetic is plain addition; the planning brief
 * then asked for working days and holidays. An empty list means every date the
 * scheduler produces is exactly the date it produced before, so nothing moves
 * until somebody enters a shut-down — and then only forwards.
 *
 * Read as a `Set` and handed to `layOutQueue`, which stays **pure**: the
 * scheduler takes the calendar rather than reading one, the shape `QueueShape`
 * already has for the lanes and the lines' free days.
 */
export function shutdownDates(): Set<string> {
  const rows = db.prepare(
    `SELECT date FROM plant_shutdowns WHERE active = 1 AND date <> ''`
  ).all() as Record<string, unknown>[];
  return new Set(rows.map((r) => String(r.date ?? '')).filter(Boolean));
}
