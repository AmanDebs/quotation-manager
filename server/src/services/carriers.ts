/**
 * The shipping line a container sailed with, and where to track it online
 * (2026-12-11, the client with the Receivables tracker in front of them:
 * *"Shipping online tracking : Maersk and Tracking details"*).
 *
 * The register has held a BL and a container number since the sea leg was
 * added, and neither is any use to somebody who wants to know where the box
 * actually is — that question is answered on the carrier's own site, and
 * nothing here said which carrier, let alone linked to it.
 *
 * **The line is picked, never guessed from the number**, which is the decision
 * the whole file rests on. A container prefix names the **owner of the box**
 * rather than the line carrying it: measured on the client's own screen, of
 * six container numbers only three name a line (`MSKU` and `MRSU` Maersk,
 * `CMAU` CMA CGM) while `TCNU` is Triton's and `GESU` Genstar's — leasing
 * companies, whose boxes sail with anybody. Deriving would therefore be wrong
 * on about half their rows, and a link to the wrong carrier's site comes back
 * *not found*, which reads as the app having lost the shipment. So the prefix
 * is a **suggestion the form offers and somebody confirms**, and `carrier` is
 * stored.
 *
 * **Pure, with no `db` import**, for `services/permissions.ts`'s reason: it is
 * a vocabulary, it is served to the client as one, and it is read in tests
 * without a database.
 */

export interface Carrier {
  /** What is stored on the despatch. */
  code: string;
  /** What the cell prints. */
  name: string;
  /**
   * Container prefixes this line **owns**, so the form can suggest it.
   * Deliberately short: a prefix that might be a leasing company's is left
   * out, since the cost of a wrong suggestion is a dead tracking link and the
   * cost of a missing one is one pick.
   */
  prefixes: string[];
  /** The carrier's own tracking page, where a deep link is not available. */
  page: string;
  /**
   * A link carrying the reference, **only where it has been verified to
   * work**. Maersk's was loaded and the number carried into the page
   * (2026-12-11); CMA CGM's deep link answers 403 to anything that is not a
   * browser, so that line gets its tracking page and the reference is printed
   * beside the link to paste. A guessed deep link is a dead one.
   */
  deep?: (ref: string) => string;
}

export const CARRIERS: Carrier[] = [
  {
    code: 'maersk',
    name: 'Maersk',
    prefixes: ['MSKU', 'MRKU', 'MRSU', 'MSFU', 'MNBU', 'MWCU'],
    page: 'https://www.maersk.com/tracking/',
    // Verified live: /tracking/<ref> loads and the page is titled by the
    // reference. Their own page states it takes a 9-character bill of lading
    // or a 4-letter-7-digit container, which is why `trackingRef` offers
    // either.
    deep: (ref) => `https://www.maersk.com/tracking/${encodeURIComponent(ref)}`,
  },
  {
    code: 'cmacgm',
    name: 'CMA CGM',
    prefixes: ['CMAU', 'CGMU', 'ECMU'],
    // Verified reachable; the numbered form of this URL answers 403.
    page: 'https://www.cma-cgm.com/ebusiness/tracking',
  },
  {
    code: 'msc',
    name: 'MSC',
    prefixes: ['MSCU', 'MEDU'],
    // Verified reachable, and the page offers "Container/Bill of Lading Number".
    page: 'https://www.msc.com/en/track-a-shipment',
  },
  {
    code: 'hapag',
    name: 'Hapag-Lloyd',
    prefixes: ['HLXU', 'HLCU', 'HLBU'],
    /*
     * The site answers 403 behind a bot check, so this was not loaded — it is
     * the address their own server redirected to when the documented tracking
     * path was asked for, which is evidence rather than memory. Said plainly
     * because it is the one entry here nobody has seen render.
     */
    page: 'https://www.hapag-lloyd.com/solutions/tracking/',
  },
];

/**
 * Only the lines whose tracking page was actually reached are listed.
 *
 * ONE, COSCO, Evergreen and the rest are **deliberately absent**: writing
 * their URLs from memory is the guess this file exists to refuse, and an
 * unverified link is worse than none.
 *
 * A line not on the list is still **storable** — `carrierCode` keeps what it
 * is given, the `unitOptions` rule, so a trip naming one goes on naming it and
 * `CarrierPicker` lists it marked rather than clearing it. What gives such a
 * shipment a link is `tracking_url`, the pasted one, which is the honest
 * answer for a forwarder or an airline anyway. The picker itself offers this
 * list alone: a name typed into it would buy a label and no link, where the
 * link is the whole point. Adding a line here is three lines once somebody
 * has opened the page and confirmed it.
 */

const BY_CODE = new Map(CARRIERS.map((c) => [c.code, c]));

export function carrierByCode(code: string): Carrier | undefined {
  return BY_CODE.get(String(code ?? '').trim().toLowerCase());
}

/** What a stored carrier reads as. A name the list does not hold prints itself. */
export function carrierName(code: string): string {
  const raw = String(code ?? '').trim();
  return carrierByCode(raw)?.name ?? raw;
}

/**
 * Which line a container number suggests, or `''` where it suggests nothing.
 *
 * Read off the **first four letters**, which is where the owner code lives in
 * ISO 6346. Silence is the common answer and the right one: a leasing
 * company's box says nothing about who is carrying it.
 */
export function suggestCarrier(container: string): string {
  const prefix = String(container ?? '').trim().toUpperCase().slice(0, 4);
  if (prefix.length < 4) return '';
  return CARRIERS.find((c) => c.prefixes.includes(prefix))?.code ?? '';
}

export interface Tracking {
  /** Where the link goes. */
  href: string;
  /** What the cell prints — the line's name, or *Tracking* for a pasted link. */
  label: string;
  /**
   * The reference the carrier wants, where the link does not already carry
   * it — printed beside the link so it can be copied into their box. Blank
   * when the link is a deep one.
   */
  ref: string;
  /** True when somebody pasted the link rather than it being built from the list. */
  typed: boolean;
}

/**
 * The reference a carrier is asked for.
 *
 * The **bill of lading first**, then the container: a BL covers the whole
 * consignment where a container is one box of it, and every line here takes
 * either. A house bill is not a carrier's reference at all — which is why a
 * pasted link wins, below.
 */
function trackingRef(s: { bl_no?: string; container_no?: string }): string {
  return String(s.bl_no ?? '').trim() || String(s.container_no ?? '').trim();
}

/**
 * Where to track one shipment, or `null` when the record cannot say.
 *
 * **A pasted link always wins**, which is what makes this usable on their real
 * book: `AP/EX/109` is a forwarder's house bill (*HBL NO. WBS00427*) that no
 * carrier site can look up, and `AP/EX/114` is an air waybill — for both, the
 * answer is the forwarder's or the airline's own page, and nothing derived
 * will ever produce it. It is also the escape if a template here goes stale.
 *
 * Otherwise the line's own page, deep-linked where that is verified. **A
 * carrier with no reference still links**, since landing on the right page is
 * most of the journey; a reference with no carrier links nowhere, because
 * there is nothing to say whose site to open.
 */
export function trackingFor(s: {
  carrier?: string;
  tracking_url?: string;
  bl_no?: string;
  container_no?: string;
}): Tracking | null {
  const typed = String(s.tracking_url ?? '').trim();
  const name = carrierName(String(s.carrier ?? ''));
  if (typed) {
    // Only a real http(s) link is offered: anything else would be a control
    // that goes nowhere, and `javascript:` in an href is worse than that.
    if (!/^https?:\/\//i.test(typed)) return null;
    return { href: typed, label: name || 'Tracking', ref: '', typed: true };
  }
  const line = carrierByCode(String(s.carrier ?? ''));
  if (!line) return null;
  const ref = trackingRef(s);
  if (ref && line.deep) return { href: line.deep(ref), label: line.name, ref: '', typed: false };
  return { href: line.page, label: line.name, ref, typed: false };
}
