import { db } from '../db/connection.js';

/**
 * Which shifts the plant runs, how one is read back, and the days it does not
 * run at all.
 *
 * The vocabulary arrived on 2026-11-24 for the shift planner, went with it on
 * 2026-12-15, and comes back the same day for **Daily Production** — which
 * records a shift's output and so has to name one. `shutdownDates` never left:
 * the **day planner** on the Work Orders page steps over a shut day.
 *
 * **Morning / Evening / Night**, which is what the client asked for; it was
 * A and B before, their own certificate's *Batch No: 05032026A+B*. Nothing on
 * file was rewritten, on their answer when asked — `normaliseShift` keeps a
 * value this build no longer offers, so every `A` and `B` already booked goes
 * on reading `A` and `B` and the register's filter lists both.
 *
 * Compiled in rather than a master, deliberately: a shift is the **shape of
 * the working day** rather than a list the desk adds to, and a table would be
 * a screen, a guard and a migration for three rows. It is **sent to the client
 * rather than copied onto it** (`/auth/me`'s own rule about the permission
 * vocabulary), so a picker can never offer a shift the server does not know.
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

export interface Shift {
  key: string;
  label: string;
}

export const SHIFTS: readonly Shift[] = [
  { key: 'MORNING', label: 'Morning' },
  { key: 'EVENING', label: 'Evening' },
  { key: 'NIGHT', label: 'Night' },
] as const;

export const SHIFT_KEYS: readonly string[] = SHIFTS.map((s) => s.key);

/** What a stored shift reads as. One this build does not offer prints itself. */
export const shiftLabel = (v: unknown): string => {
  const key = normaliseShift(v);
  return SHIFTS.find((s) => s.key === key)?.label ?? key;
};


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
