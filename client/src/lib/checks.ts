import type { DocumentFinding } from '../types';

/**
 * Which of a document's findings actually stop the person looking at it.
 *
 * The client's half of `incompleteError`'s own rule, and it exists because two
 * controls read the answer — the approval strip's button and the PDF button
 * beside it — and a second copy is how the page comes to disable one and not
 * the other over the same finding. The server is asked with `req.user` in
 * hand, so this has to reach the same answer or the page promises a refusal
 * the gate does not make, or worse, hides one it does.
 *
 * Two things lift an **overridable** block (`DocumentFinding.override`):
 *
 * - **a Super Admin is looking at it**, because the override *is* the
 *   approval and they are the one who may grant it; and
 * - **the document is already approved**, because somebody with that authority
 *   took the decision. That is not the same as the finding going away:
 *   `ci_advance` reads the payment record rather than a field on the document,
 *   so it can still be true of an approved invoice where every blank-field
 *   rule would have been cleared by `resetApprovalOnEdit`. It stays on screen,
 *   stated in the past tense — the money is still owed.
 *
 * Everything else is unchanged: an ordinary block binds on everybody, and a
 * warning has never stopped anything.
 */
export function splitChecks(
  checks: DocumentFinding[] | undefined,
  who: { superAdmin: boolean; approved: boolean }
): { blocking: DocumentFinding[]; lifted: DocumentFinding[]; warnings: DocumentFinding[] } {
  const all = checks ?? [];
  const lift = who.superAdmin || who.approved;
  return {
    blocking: all.filter((c) => c.level === 'block' && !(lift && c.override)),
    lifted: lift ? all.filter((c) => c.level === 'block' && c.override) : [],
    warnings: all.filter((c) => c.level === 'warn'),
  };
}
