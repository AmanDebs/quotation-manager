import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { LineItem } from '../types';
import { Button, Input, SearchSelect, Textarea, Field, StaticValue, useAnchoredPanel, useReadOnlyFields } from './ui';
import { fmtMoney } from '../lib/format';
import { linesTotal } from '../lib/pieces';

/**
 * A document's own number, shown but not editable.
 *
 * Every number is claimed from its company's series inside the create
 * transaction. Editing one afterwards leaves a gap in that series and can
 * collide with a number already issued, which the unique index then rejects as
 * a 409 — so the field states the number and refuses the argument. The server
 * still accepts a number on PUT; this is a decision about the form, not a lock.
 */
export function DocNumber({ value, title, onChange }: { value?: string | null; title: string; onChange?: (v: string) => void }) {
  // The grey box says "settled, unlike its neighbours". On a read-only
  // document nothing is editable, so it would be the only box on the card.
  if (useReadOnlyFields()) return <StaticValue title={title}>{value}</StaticValue>;
  // Given a setter it is an ordinary box (2026-09-20, the client on the
  // commercial invoice: "make invoice number editable") — the series issues
  // the number and a person may overrule it, a real Aglo document being
  // AGLO/EX/25-26/118A. Uniqueness is the server's: a number already on
  // another document of this company answers 409 from the index.
  if (onChange) return <Input value={value ?? ''} onChange={(e) => onChange(e.target.value)} title={title} className="font-medium" />;
  return (
    <div
      className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm text-slate-600"
      title={title}
    >
      {value || '—'}
    </div>
  );
}

/**
 * The delivery bases this desk actually quotes on, per document type.
 *
 * Confirmed with Aglo 2026-09-06. The eleven Incoterms were offered before,
 * which is the published set rather than the used one — and it put FCA, CPT,
 * DAP and the rest in front of somebody who never quotes them, while missing
 * **FOR**, which is not an Incoterm at all but is how a domestic Indian sale
 * is priced.
 *
 * `value` is what goes on the document, `label` is what the list reads: the
 * gloss helps at the moment of choosing and would be noise printed on a
 * customer's invoice. Real Aglo documents qualify the basis with a place —
 * "CIF Mozambique", "FOB Nhava Sheva" — so these stay **suggestions**, and the
 * field takes whatever is typed. That is also why nothing already stored is at
 * risk: a document holding `FCA` or `CPT` still shows it, the list simply no
 * longer offers it.
 */
export interface Suggestion { value: string; label: string }

/** @deprecated The name this list had when it was the only one. */
export type IncoTerm = Suggestion;

export const INCO_TERMS_DOMESTIC: Suggestion[] = [
  { value: 'EX-Works', label: 'EX-Works' },
  { value: 'FOR', label: 'FOR (Free on Road)' },
  // Two more on 2026-09-17, at the client's word with a domestic quotation
  // in front of them, in their own spelling: goods collected at Kolkata, and
  // goods delivered to the buyer's godown.
  { value: 'EX-KOLKATA', label: 'EX-KOLKATA' },
  { value: 'GODOWN DELIVERY', label: 'GODOWN DELIVERY' },
];

/**
 * What a purchase is bought on (2026-09-20, the client: *"Terms dropdown will
 * be FOR and Ex-Factory"*) — the supplier's side of the domestic list, in the
 * two words this desk uses for it. Free text as ever, an import naming its
 * own basis (FOB Jebel Ali) in the same box.
 */
export const PURCHASE_TERMS: Suggestion[] = [
  { value: 'FOR', label: 'FOR (Free on Road)' },
  { value: 'Ex-Factory', label: 'Ex-Factory' },
];

export const INCO_TERMS_EXPORT: Suggestion[] = [
  { value: 'EX-Works', label: 'EX-Works' },
  { value: 'FOB', label: 'FOB (Free on Board)' },
  /*
   * The three FOBs this desk actually quotes, in full (2026-09-29, the client:
   * *"In INCO Terms add FOB India, FOB Nhava Seva Port, FOB Kolkata Port"*).
   *
   * A basis qualified with a place is the ordinary shape of one here — the
   * real Aglo documents read *FOB Nhava Sheva*, *CIF Mozambique* — which is
   * why this box has always been free text; what was missing was the three
   * being one pick rather than typed out every time. `value` and `label` are
   * the same string, the payment terms' own rule: these print on the document
   * exactly as they read, so there is no gloss to keep off a customer's
   * invoice.
   *
   * **Spelled Nhava Sheva**, which is the port's own name (JNPT) and what this
   * app's placeholder and Aglo's own AP/EX-101 invoice both already say. The
   * request wrote *Seva*; a basis prints on a document that clears customs, so
   * the spelling already on their paperwork wins over the one in the message.
   */
  { value: 'FOB India', label: 'FOB India' },
  { value: 'FOB Nhava Sheva Port', label: 'FOB Nhava Sheva Port' },
  { value: 'FOB Kolkata Port', label: 'FOB Kolkata Port' },
  { value: 'CIF', label: 'CIF (Cost, Insurance & Freight)' },
  { value: 'CFR', label: 'CFR (Cost & Freight)' },
  { value: 'DDP', label: 'DDP (Delivered Duty Paid)' },
];

/**
 * The payment terms this desk actually offers, per document type (Aglo,
 * 2026-09-06). Two families on each side, and the split is the point:
 *
 * - **Domestic** — an advance with the balance settled *before dispatch*, or
 *   plain credit counted from the invoice.
 * - **Export** — an advance with the balance *against shipping documents*,
 *   which is how a consignment travelling on a bill of lading is settled, or
 *   credit counted **from the BL date** rather than from the invoice.
 *
 * The advance percentage genuinely varies by deal, hence three of each rather
 * than one with a blank to fill in. **100% Advance sits above them on both
 * sides** (2026-09-25, at the client's word): it is the one term that settles
 * the whole document by itself, where the three below it are partial and are
 * ordinarily ticked alongside a credit term — so it carries no "and Balance"
 * clause, there being no balance, and it is worded identically on an export,
 * which is how the client's own export tracker writes it. `value` and `label`
 * are the same string
 * here — unlike the INCO list, where the gloss helps at the moment of choosing
 * and would be noise printed on a customer's invoice — because these terms are
 * written on the document exactly as they read.
 *
 * They stay **suggestions**: the box takes whatever is typed, so a deal on
 * 20/80 or "100% CAD" is still expressible, and nothing already stored is at
 * risk — a document holding its own wording still shows it.
 */
const ADVANCE_PCT = [30, 40, 50];
const term = (t: string): Suggestion => ({ value: t, label: t });

/**
 * Paid in full up front, on either side. `advanceDueFrom` reads the 100 out of
 * it like any other percentage, so the dispatch gate holds the **whole order
 * value** before a trip may be recorded — which is what the sentence says.
 */
const PAID_IN_FULL = term('100% Advance');

export const PAYMENT_TERMS_DOMESTIC: Suggestion[] = [
  PAID_IN_FULL,
  ...ADVANCE_PCT.map((p) => term(`${p}% Advance and Balance before Dispatch`)),
  ...[30, 45, 60].map((d) => term(`${d} Days Credit`)),
];

export const PAYMENT_TERMS_EXPORT: Suggestion[] = [
  PAID_IN_FULL,
  ...ADVANCE_PCT.map((p) => term(`${p}% Advance and Balance against shipping documents`)),
  ...[30, 60, 75].map((d) => term(`${d} Days from BL date`)),
];

/**
 * A text box that offers suggestions, drawn by us.
 *
 * A `<datalist>` did this job and was dropped for one reason: the browser
 * draws that list itself, so on Windows it arrived as a black OS menu in the
 * middle of a pale form — the one control in the app that did not look like
 * the app. This is the same idea drawn by us, and it keeps the part that
 * mattered: the box is a plain text input, so "CIF Mozambique" can be typed
 * over the suggestion.
 *
 * The panel sits **inside a relative wrapper** by default, which is safe for a
 * header field on a `Card` — that has no `overflow` of its own, the reason
 * `Card` must never gain `overflow-hidden`. `portal` serves the case this
 * comment used to name as the one it could not: the line-items table, whose
 * `overflow-x-auto` wrapper clips on both axes, so a panel anchored in a 96px
 * cell is cut off at the row below. It borrows `SearchSelect`'s own placement
 * through `useAnchoredPanel` rather than growing a second copy of it.
 *
 * It is one component with two callers rather than two components, because two
 * copies of a control is how the two come to look different from each other.
 *
 * `multiple` is the payment-terms case: a deal is regularly two terms — an
 * advance *and* the credit on the balance — so picking **adds** rather than
 * replaces, the panel stays open, and what is already on the document is
 * ticked. The chosen set is not held in state: it is read back out of the text
 * by splitting it, so a term deleted by hand untick itself and there is no
 * second copy of the answer to drift from the one that prints.
 */
const JOIN = '; ';
const NL = String.fromCharCode(10);
const partsOf = (v: string) => v.split(';').map((s) => s.trim()).filter(Boolean);

function SuggestInput({
  options, value, onChange, onPick, disabled, placeholder, label, multiple, strict, portal,
}: {
  options: Suggestion[];
  value: string;
  onChange: (v: string) => void;
  /**
   * Called with the suggestion itself when one is picked (single-select
   * only), *after* `onChange` — for a caller whose pick fills more than this
   * one box, the delivery party's case. Typing never calls it.
   */
  onPick?: (s: Suggestion) => void;
  disabled?: boolean;
  placeholder?: string;
  /** What the chevron announces to a screen reader. */
  label: string;
  /** Add to the line instead of replacing it, and keep the panel open. */
  multiple?: boolean;
  /**
   * The list is the whole vocabulary: nothing can be typed, only picked.
   *
   * For a field whose values are **matched** rather than merely printed — a
   * desk name is read back by `users.desk_name` to decide who may release a
   * dispatch, and is filtered on by exact value in the order book's own
   * column funnel, so *Sanjib* and *Sanjib Das* are two people as far as
   * either is concerned. The INCO and payment-terms fields stay free text,
   * because a basis qualified with a place is the ordinary shape of one.
   *
   * **A value already on the row is kept and says so**, rather than reading
   * blank — the `unitOptions` rule, that a value a saved row holds stays on
   * it after the list stops offering it. The imported backlog, the
   * quotation → order carry-forward and the self-filling *Prepared By* have
   * all written names that are not among the six, and clearing those on the
   * next ordinary save would destroy a record to tidy a dropdown.
   */
  strict?: boolean;
  /**
   * Draw the panel on `<body>` rather than inside the wrapper — for a caller
   * that sits in a scroll container, which clips on both axes. See above.
   */
  portal?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  /*
   * The portalled placement and the click-away that goes with it. Asked for
   * unconditionally, a hook not being callable conditionally; it does nothing
   * while the panel is shut, and the inline path ignores `box` entirely.
   */
  const { box, anchor, panel, panelStyle } = useAnchoredPanel(open && !!portal, () => setOpen(false));

  // Close on a click anywhere else — the inline path's own version of what the
  // hook does for the portalled one. Registered only while open, so the app is
  // not listening to every click on every form for the sake of one field.
  useEffect(() => {
    if (!open || portal) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, portal]);

  // Typing filters the suggestions, but never removes them all: a basis
  // qualified with a place ("CIF Mozambique") stops matching its own code
  // after the space, and a list that emptied itself would look broken.
  //
  // A multi-select does not filter at all. Once two terms are on the line the
  // box holds a compound string that matches no single option, and narrowing
  // by it would hide the very rows whose ticks say what is already chosen.
  //
  // A strict list does not filter either: there is nothing to type, so the
  // box always holds a chosen value and narrowing by it would leave the one
  // entry already picked.
  const q = multiple || strict ? '' : value.trim().toLowerCase();
  const matches = options.filter((t) => !q || t.label.toLowerCase().includes(q) || q.includes(t.value.toLowerCase()));
  // What the row already holds, where the list no longer offers it — listed
  // first and marked, so it can be seen and corrected rather than silently
  // replaced. See `strict` above for why this is not simply dropped.
  const offList = strict && value.trim() && !options.some((t) => t.value === value)
    ? [{ value, label: `${value} — not on the list` }]
    : [];
  const shown = [...offList, ...(matches.length ? matches : options)];

  const chosen = multiple ? partsOf(value) : [];
  const isPicked = (t: Suggestion) => (multiple ? chosen.includes(t.value) : value === t.value);
  const pick = (t: Suggestion) => {
    if (!multiple) {
      onChange(t.value);
      onPick?.(t);
      setOpen(false);
      return;
    }
    onChange((isPicked(t) ? chosen.filter((p) => p !== t.value) : [...chosen, t.value]).join(JOIN));
  };

  if (useReadOnlyFields()) return <StaticValue>{value}</StaticValue>;

  /*
   * The options, hoisted so the inline panel and the portalled one draw the
   * identical list. Two copies of it is how the two would come to differ.
   */
  const list = (
    <>
        {shown.map((t) => (
          <button
            key={t.value}
            type="button"
            // `onMouseDown` with `preventDefault` keeps the focus in the box,
            // which is what lets a multi-select take a second pick without
            // the click-away closing the panel first.
            onMouseDown={(e) => { e.preventDefault(); pick(t); }}
            // `leading-snug`: a payment term runs to a sentence and wraps in
            // a narrow column, and two lines of an option have to read as
            // one entry rather than as two.
            className={`flex w-full items-start gap-2 px-3 py-1.5 text-left text-sm leading-snug hover:bg-slate-50 ${
              isPicked(t) ? 'font-medium text-brand-700' : 'text-slate-700'
            }`}
          >
            {multiple && (
              <span
                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                  isPicked(t) ? 'border-brand-600 bg-brand-600 text-white' : 'border-slate-300 bg-white'
                }`}
              >
                {isPicked(t) && (
                  <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="3">
                    <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </span>
            )}
            <span>{t.label}</span>
          </button>
        ))}
        {/* With nothing typeable there has to be a way back to blank — the
            desk name on the Team page is optional, and so is the credit
            note's. Offered only where there is something to clear. */}
        {strict && !!value.trim() && (
          <button
            type="button"
            onMouseDown={(e) => { e.preventDefault(); onChange(''); setOpen(false); }}
            className="mt-1 flex w-full border-t border-slate-100 px-3 py-1.5 text-left text-sm text-slate-400 hover:bg-slate-50 hover:text-slate-600"
          >
            Clear
          </button>
        )}
    </>
  );

  return (
    <div className="relative" ref={portal ? anchor : wrap}>
      <Input
        disabled={disabled}
        // Not `disabled`: a disabled box is grey and unfocusable, and this one
        // is a live control that happens to take its value from a list.
        readOnly={strict}
        value={value}
        onChange={(e) => { onChange(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        // Focus alone does not reopen a panel Escape has just closed.
        onClick={() => { if (strict) setOpen(true); }}
        onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
        placeholder={placeholder}
        className={`w-full pr-7${strict ? ' cursor-pointer' : ''}`}
      />
      {!disabled && (
        <button
          type="button"
          // `onMouseDown` rather than `onClick`: the input's focus handler
          // would otherwise reopen the panel this click is trying to close.
          onMouseDown={(e) => { e.preventDefault(); setOpen((o) => !o); }}
          className="absolute inset-y-0 right-0 flex w-7 items-center justify-center text-slate-400 hover:text-slate-600"
          aria-label={label}
        >
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {open && !disabled && !portal && (
        <div className="absolute z-30 mt-1 w-full overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
          {list}
        </div>
      )}
      {open && !disabled && portal && box && createPortal(
        <div
          ref={panel}
          style={panelStyle(box)}
          className="overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
        >
          {list}
        </div>,
        document.body
      )}
    </div>
  );
}

/**
 * The colour on a goods line, offering the ones this customer has defined
 * (2026-12-28).
 *
 * **Still free text**, which is the whole of what makes it safe: the colour is
 * mandatory on every goods line of the four selling documents and the live
 * book holds 800-odd imported lines typed by hand, so a list that refused
 * anything else would refuse most of them. A colour nobody has defined still
 * types through, and the `unitOptions` rule — a value a saved row holds stays
 * on it — applies exactly as it does to a delivery basis qualified with a
 * place.
 *
 * **Portalled**, because this one lives in the line-items table rather than on
 * a `Card`: see `SuggestInput`'s own note.
 *
 * **With nothing to offer it is the plain box it always was.** `SuggestInput`
 * never filters its list to nothing on purpose — a list that emptied itself
 * reads as one that failed to load — but a caller handing it *no* options at
 * all would draw an empty panel, and on the day this ships that is every
 * customer. So the chevron appears once there is something behind it.
 *
 * The `data-missing` wrapper is kept from the plain box it replaces, so the
 * one CSS rule in `index.css` goes on tinting a blank cell.
 */
export function ColourInput({
  value, onChange, options, disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  /** This customer's defined colours. Empty is an ordinary state, not a fault. */
  options: string[];
  disabled?: boolean;
}) {
  return (
    <label className="block" data-missing={value.trim() ? undefined : ''}>
      {options.length === 0 ? (
        <Input value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} placeholder="Natural" />
      ) : (
        <SuggestInput
          options={options.map((c) => ({ value: c, label: c }))}
          value={value}
          onChange={onChange}
          disabled={disabled}
          placeholder="Natural"
          label="Choose a colour"
          portal
        />
      )}
    </label>
  );
}

/** The delivery basis, offered from the list this document type quotes on. */
export function IncoTermsInput({
  value, onChange, disabled, isExport, placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  /** Which list to offer. Domestic is the default a form starts on. */
  isExport?: boolean;
  placeholder?: string;
}) {
  return (
    <SuggestInput
      options={isExport ? INCO_TERMS_EXPORT : INCO_TERMS_DOMESTIC}
      value={value}
      onChange={onChange}
      disabled={disabled}
      label="Show delivery bases"
      placeholder={placeholder ?? (isExport ? 'e.g. FOB Nhava Sheva, or type your own' : 'e.g. EX-Works, or type your own')}
    />
  );
}

/**
 * When the goods will be ready, counted from the moment the deal is firm
 * (the client's own wording, 2026-09-16: *"Within N weeks from advance
 * receipt or order confirmation"*, six of them). Two to seven weeks, which
 * covers what this catalogue is quoted at; the box stays free text for the
 * rare longer or split-delivery promise, the INCO field's rule.
 */
export const DELIVERY_TIMELINES: Suggestion[] = [2, 3, 4, 5, 6, 7].map((n) => {
  const s = `Within ${n} weeks from advance receipt or order confirmation`;
  return { value: s, label: s };
});

/** The quotation's delivery timeline, offered from `DELIVERY_TIMELINES`. */
export function DeliveryTimelineInput({
  value, onChange, disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <SuggestInput
      options={DELIVERY_TIMELINES}
      value={value}
      onChange={onChange}
      disabled={disabled}
      label="Show delivery timelines"
      placeholder="e.g. Within 4 weeks from advance receipt, or type your own"
    />
  );
}

/**
 * The loads an export is quoted in, in the form the client writes them
 * (2026-09-16: *"1 X 40FT HC, 2 X 40FT HC, 1 X 20FT"*). Free text behind the
 * list, since a five-container order is real and rare.
 */
export const CONTAINER_LOADS: Suggestion[] = ['1 X 40FT HC', '2 X 40FT HC', '1 X 20FT']
  .map((s) => ({ value: s, label: s }));

/** The Containers field, offered from `CONTAINER_LOADS`. */
export function ContainersInput({
  value, onChange, disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <SuggestInput
      options={CONTAINER_LOADS}
      value={value}
      onChange={onChange}
      disabled={disabled}
      label="Show container loads"
      placeholder="e.g. 1 X 40FT HC, or type your own"
    />
  );
}

/**
 * Where an export leaves India, in the client's own list (2026-09-16:
 * *"Nhava Sheva Port, Kolkata Port, Haldia Port, Any port in India"*). The
 * last is a real answer on a proforma — the port is fixed when the booking
 * is made. Free text behind the list, as every suggest field here is.
 */
export const PORTS_OF_LOADING: Suggestion[] = ['Nhava Sheva Port', 'Kolkata Port', 'Haldia Port', 'Any port in India']
  .map((s) => ({ value: s, label: s }));

/** The Port of Loading field, offered from `PORTS_OF_LOADING`. */
export function PortOfLoadingInput({
  value, onChange, disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <SuggestInput
      options={PORTS_OF_LOADING}
      value={value}
      onChange={onChange}
      disabled={disabled}
      label="Show ports of loading"
      placeholder="e.g. Nhava Sheva Port, or type your own"
    />
  );
}

/**
 * The shifts the plant runs (2026-11-24; **Morning / Evening / Night** since
 * 2026-12-15, when Daily Production was asked for in those words).
 *
 * It was A and B — their own certificate reads *05032026A+B* — and **nothing
 * on file was rewritten**, on their answer when asked: `normaliseShift` keeps
 * a value this build no longer offers, so every entry already booked as `A` or
 * `B` goes on reading `A` or `B` and the registers list both.
 *
 * Compiled in, like `DESK_NAMES` and the INCO and payment-terms lists beside
 * it: a picker's vocabulary lives where the picker is. The server keeps the
 * same three in `services/shifts.ts` and serves them to the Daily Production
 * form, which is the one picker that must not be able to offer a shift the
 * allocation guard cannot match.
 */
export const SHIFTS = [
  { value: 'MORNING', label: 'Morning' },
  { value: 'EVENING', label: 'Evening' },
  { value: 'NIGHT', label: 'Night' },
] as const;

/**
 * The sales desk, in the client's own list (2026-10-07: *"SPOC to be through
 * drop down option — Meisha, Tannistha, Rumela, Sanjib, Ashwin, Prasun"*, then
 * *"Add the same dropdown to Prepared By"*).
 *
 * It is **one list behind two fields**, which is the honest shape: *Handled By
 * (SPOC)* on the sales order and *Prepared By* on the quotation, proforma,
 * commercial invoice and credit note are the same fact under two names — the
 * order prefill writes `spoc` from a quotation's `prepared_by`, and
 * `prefill/from-order` writes `prepared_by` back from the order's `spoc`. Two
 * lists of the same six people is how the two would come to disagree, and a
 * name carried along the chain would land in a box whose list did not offer it.
 *
 * **Free text behind the list, and here that is load-bearing rather than
 * habit.** All five columns are live: the backlog import read `spoc` off the
 * client's own sheet, Prepared By fills itself in from whoever is signed in
 * (`useDefaultOnce`), and both are carried across every conversion — so a hard
 * `<select>` would draw all of those blank and clear them on the next ordinary
 * save. That is the `unitOptions` rule, that a value a saved row holds stays on
 * it even when the list stops offering it.
 *
 * Alphabetical would have been the obvious order and is not what is used: this
 * is the client's own list in the client's own order, which is the shape they
 * read it in.
 */
export const DESK_NAMES: Suggestion[] = ['Meisha', 'Tannistha', 'Rumela', 'Sanjib', 'Ashwin', 'Prasun']
  .map((s) => ({ value: s, label: s }));

/**
 * Somebody on the desk, offered from `DESK_NAMES` — the order's *Handled By
 * (SPOC)* and every document's *Prepared By*.
 *
 * One component rather than one per field: two copies of a control is how the
 * two come to look different from each other, the call `SegmentedTabs` and
 * `SuggestInput` itself already record. Only the placeholder differs, so only
 * the placeholder is a prop.
 */
export function DeskPersonInput({ value, onChange, disabled, placeholder }: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <SuggestInput
      options={DESK_NAMES}
      value={value}
      onChange={onChange}
      disabled={disabled}
      // The list is the whole vocabulary here (2026-10-19, the client with a
      // sales order in front of them: *"The SPOC should only take the names
      // present in the dropdown"*). A desk name is matched rather than merely
      // printed — `users.desk_name` decides who may release a dispatch, and
      // the order book filters this column by exact value — so a second
      // spelling of one person is two people to both. A name already on a
      // row is still kept and marked; see `strict`.
      strict
      label="Show the desk"
      placeholder={placeholder ?? 'Pick a name'}
    />
  );
}

/** The purchase order's delivery basis: FOR or Ex-Factory, or typed. */
export function PurchaseTermsInput({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <SuggestInput
      options={PURCHASE_TERMS}
      value={value}
      onChange={onChange}
      disabled={disabled}
      label="Show terms"
      placeholder="e.g. FOR, or type your own"
    />
  );
}

/** How this document is to be paid, offered from the list its type is sold on. */
export function PaymentTermsInput({
  value, onChange, disabled, isExport, placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  isExport?: boolean;
  placeholder?: string;
}) {
  return (
    <SuggestInput
      options={isExport ? PAYMENT_TERMS_EXPORT : PAYMENT_TERMS_DOMESTIC}
      value={value}
      onChange={onChange}
      disabled={disabled}
      multiple
      label="Show payment terms"
      placeholder={placeholder ?? (isExport
        ? 'e.g. 40% Advance and Balance against shipping documents'
        : 'e.g. 40% Advance and Balance before Dispatch')}
    />
  );
}

/**
 * What is left of the header Freight and Insurance fields.
 *
 * Those two boxes are gone: freight, insurance and tooling are entered as
 * **charge lines** now, which is the better model for the reason the totals
 * service already documents — a charge line carries its own tax rate, while the
 * header fields had none of their own and had to have one apportioned across
 * the goods lines to be taxed at all. One way of entering a charge is enough,
 * and the line is the one that shows on the document.
 *
 * But the columns stay, and so does the arithmetic, because **documents already
 * raised keep their figures**. This renders nothing at all on the ordinary
 * document, and on one carrying a legacy amount it says so rather than leaving
 * money in the total with nothing on screen to explain it — which is what
 * simply deleting the inputs would have done.
 *
 * The button is the way out. Without it a legacy amount would be permanently
 * stuck: no input to clear it, and a total nobody could reconcile. It moves the
 * two into one charge line and zeroes them, taking **the rate most of the goods
 * lines already use** — on a single-rate document, which is the ordinary case,
 * that is exactly what the apportionment was doing, so the grand total does not
 * move. Where the lines carry different rates it can shift, and the note says
 * so instead of pretending otherwise.
 */
export function HeaderCharges({
  freight, insurance, currency, items, onChange,
}: {
  freight: number;
  insurance: number;
  currency: string;
  items: LineItem[];
  onChange: (patch: { freight: number; insurance: number; items: LineItem[] }) => void;
}) {
  const total = (Number(freight) || 0) + (Number(insurance) || 0);
  if (total <= 0) return null;

  const goods = items.filter((i) => !i.is_charge);
  const tally = new Map<number, number>();
  for (const g of goods) {
    const r = Number(g.tax_pct) || 0;
    tally.set(r, (tally.get(r) ?? 0) + 1);
  }
  const rate = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const mixedRates = tally.size > 1;

  const move = () =>
    onChange({
      freight: 0,
      insurance: 0,
      items: [
        ...items,
        {
          description: 'Freight & Insurance',
          is_charge: 1,
          hsn_code: '',
          qty: null,
          unit: 'unit',
          unit_price: total,
          tax_pct: rate,
          color: '',
          packs: null,
          pcs_per_pack: null,
          total_pcs: null,
          custom1: '', custom2: '', custom3: '',
        } as LineItem,
      ],
    });

  return (
    <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <div className="font-semibold">
        This document carries {fmtMoney(freight, currency)} freight and {fmtMoney(insurance, currency)} insurance
        in its header
      </div>
      <p className="mt-0.5 text-amber-800">
        Entered before charges moved onto their own line. The amount is still in the total, which is why
        the lines below do not sum to it. Moving it into a charge line makes it visible on the document.
        {mixedRates
          ? ' Your lines carry more than one tax rate, so the total may shift slightly — check it afterwards.'
          : ''}
      </p>
      <Button variant="secondary" className="mt-2" onClick={move}>
        Move into a charge line{rate ? ` at ${rate}%` : ''}
      </Button>
    </div>
  );
}

/**
 * The document's own discount (2026-11-16, the client: *"Add a discount option
 * in PI and quotation"*).
 *
 * **A percentage off the lines, not a charge line and not a per-line column.**
 * A charge line is how freight is entered, and the distinction is the reason:
 * freight is a separate supply that wants a tax rate of its own, where a
 * discount reduces the goods' own value and so follows the goods' own rates —
 * `computeTotals` states it in full. A per-line column was the other candidate
 * and was rejected on measurement: both item tables are already at their width
 * limit (the editor carries a 1060px floor and the quotation PDF leaves its
 * description 93.8pt), and a per-item concession is already expressible by
 * quoting that item's own rate, which is what this desk does.
 *
 * **It is a preview, not the arithmetic.** The server recomputes on save, so
 * every figure here goes through `billedQty` — the same rule, shared from
 * `lib/pieces.ts` rather than copied — and the percentage is clamped to the
 * same 0–100 the server clamps to, so what is shown is what is stored.
 *
 * It sits under the line-items table rather than in Details because it is
 * arithmetic over the lines, and it is read against the `Lines:` figure the
 * editor prints a few pixels above it.
 */
export interface DocumentDiscountValue {
  /** The discount as a rule. */
  discount_pct: number;
  /** The same discount stated as money, which wins where it is stated. */
  discount_flat: number;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * What the discount takes off, mirroring `discountOf` in
 * `server/src/services/totals.ts`, which is the authority — everything drawn
 * here is a preview of what the server computes on save, so the two have to
 * agree or the note under the table reads differently from the saved document.
 */
function discountOf(gross: number, pct: number, flat: number) {
  if (!(gross > 0)) return { amount: 0, shown: null as number | null };
  const stated = Math.max(0, flat || 0);
  const byPct = Math.min(100, Math.max(0, pct || 0));
  const amount = round2(Math.min(gross, stated > 0 ? stated : gross * (byPct / 100)));
  return { amount, shown: stated > 0 ? null : (byPct || null) };
}

export function DocumentDiscount({
  value, items, currency, showTax, disabled, onChange,
}: {
  value: DocumentDiscountValue;
  items: LineItem[];
  currency: string;
  /** Whether this document charges tax, so the note can say what it is charged on. */
  showTax?: boolean;
  disabled?: boolean;
  onChange: (patch: Partial<DocumentDiscountValue>) => void;
}) {
  const gross = linesTotal(items);
  const { amount, shown } = discountOf(gross, value.discount_pct, value.discount_flat);
  const stated = Math.max(0, value.discount_flat || 0) > 0;

  // Nothing at all on a read-only document that states no discount: an empty
  // field on a frozen page is the dead box `StaticValue` drops for the same
  // reason. Stated where there is one, since it is money off the total.
  const readOnly = useReadOnlyFields();
  if (readOnly && amount <= 0) return null;

  /*
   * Typing into one clears the other, so the stored row is never carrying two
   * answers to one question. The server's precedence — a stated amount wins —
   * is the rail behind that rather than the everyday path, and it is what
   * decides which of the two a document arriving from elsewhere is read by.
   */
  const setPct = (v: string) =>
    onChange({ discount_pct: v === '' ? 0 : Math.min(100, Math.max(0, Number(v))), discount_flat: 0 });
  const setFlat = (v: string) =>
    onChange({ discount_flat: v === '' ? 0 : Math.max(0, Number(v)), discount_pct: 0 });

  const box = (v: number, suffix: string, onType: (s: string) => void, max?: number) => (
    <div className="flex items-center gap-1">
      <Input
        type="number"
        min={0}
        max={max}
        step="any"
        className="w-24"
        value={v || ''}
        placeholder="0"
        disabled={disabled}
        onChange={(e) => onType(e.target.value)}
      />
      <span className="text-slate-400">{suffix}</span>
    </div>
  );

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 pt-3 text-sm">
      <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Discount</span>
      {readOnly ? (
        <span className="font-semibold tabular-nums text-slate-700">
          {shown != null ? `${shown}%` : fmtMoney(amount, currency)}
        </span>
      ) : (
        <>
          {box(value.discount_pct, '%', setPct, 100)}
          <span className="text-xs text-slate-400">or</span>
          {box(value.discount_flat, currency, setFlat)}
        </>
      )}
      <span className="text-xs text-slate-500">
        {amount > 0
          ? <>
              {/* The stated figure leads, and the other half of the arithmetic
                  follows it — a percentage says what it comes to, a flat
                  amount says what percentage it works out at, so whichever was
                  typed the reader can see both. */}
              {shown != null
                ? <>{shown}% of {fmtMoney(gross, currency)} = <strong className="tabular-nums text-slate-700">{fmtMoney(amount, currency)}</strong> off</>
                : <><strong className="tabular-nums text-slate-700">{fmtMoney(amount, currency)}</strong> off {fmtMoney(gross, currency)} ({round2((amount / gross) * 100)}%)</>}
              {stated && amount < Math.max(0, value.discount_flat || 0)
                ? <>, capped at the lines</>
                : ''}
              {showTax ? ', and tax is charged on what is left' : ''}
            </>
          : 'Off the lines above, before tax — a percentage, or an amount. Leave blank for none.'}
      </span>
    </div>
  );
}

/** The three columns that say the goods go somewhere other than the billing address. */
export interface ShipTo {
  /** The delivery address itself. Shared with the export consignee. */
  consignee: string;
  ship_to_name: string;
  ship_to_gstin: string;
}

/** All blank means "deliver to the buyer", which is the ordinary case. */
export const shipsToBuyer = (d: ShipTo) =>
  !d.consignee.trim() && !d.ship_to_name.trim() && !d.ship_to_gstin.trim();

/** The buyer's own address, for the line that says where it is going instead. */
const billingAddress = (c?: { name: string; address: string; city: string; gstin: string }) =>
  c ? [c.name, c.address, c.city, c.gstin && `GSTIN: ${c.gstin}`].filter(Boolean).join(', ') : '';

/**
 * Where the goods go — asked differently on a domestic sale and an export.
 *
 * **Export** keeps what it always had: a consignee and two notify parties, the
 * parties a consignment on a bill of lading is announced to.
 *
 * **Domestic** is the GST bill-to / ship-to question instead, and it is a
 * *different* question: notify parties mean nothing on a lorry, and when the
 * delivery address does differ, GST wants that party's **own name and
 * registration** stated beside the address — a GSTIN this form had nowhere to
 * put. So the notify boxes are gone there, and in their place a tick that
 * answers the common case in one click.
 *
 * **The tick is derived, never stored.** It is on exactly when all three
 * columns are blank, which is what every document raised before these columns
 * existed already looks like — so nothing needed migrating, and there is no
 * flag that can disagree with the fields underneath it. Ticking clears them;
 * unticking opens them empty.
 *
 * Ticked, the buyer's address is **echoed rather than copied**. The PDF already
 * falls back to it (`shipToBlock` returns '' and the invoice grid prints the
 * buyer), so copying it in would store a second version of an address that can
 * be corrected on the customer record later — and the echo shows the same
 * thing without the staleness.
 */
/** What the delivery-name picker needs of a customer row. */
export interface DeliveryParty { id: number; name: string; address: string; city: string; gstin: string }

export function ShipToFields({
  isExport, value, buyer, customers = [], notify1, notify2, onChange, disabled, gridClass,
}: {
  isExport: boolean;
  value: ShipTo;
  buyer?: DeliveryParty;
  /**
   * The customer book, offered on Delivery Name (asked for 2026-09-12): the
   * party goods are delivered to is very often another customer on file — a
   * buyer's depot, a sister concern, a consignee they sell on to — and
   * picking one fills the address and the GSTIN from the record rather than
   * having them typed a second time. The box stays free text, because it is
   * also regularly a warehouse or a job-worker that is no customer of ours.
   * The buyer is left out of the list: delivering to the buyer is what the
   * tick above already says.
   */
  customers?: DeliveryParty[];
  notify1: string;
  notify2: string;
  onChange: (patch: Partial<ShipTo & { notify_party: string; notify_party_2: string }>) => void;
  disabled?: boolean;
  gridClass: string;
}) {
  const plain = useReadOnlyFields();
  /**
   * Unticked with nothing typed yet is the one state the columns cannot
   * express, so it lives here rather than in the document: a blank ship-to
   * *is* "same as billing" as far as anything stored, printed or loaded is
   * concerned. A document that arrives carrying one needs no effect to open
   * the boxes — `shipsToBuyer` is already false for it.
   */
  const [separate, setSeparate] = useState(false);
  const same = shipsToBuyer(value) && !separate;

  if (isExport) {
    return (
      <div className={gridClass}>
        <Field label="Consignee (if different from buyer)">
          <Textarea disabled={disabled} rows={2} value={value.consignee} onChange={(e) => onChange({ consignee: e.target.value })} />
        </Field>
        <Field label="Notify Party 1">
          <Textarea disabled={disabled} rows={2} value={notify1} onChange={(e) => onChange({ notify_party: e.target.value })} />
        </Field>
        <Field label="Notify Party 2">
          <Textarea disabled={disabled} rows={2} value={notify2} onChange={(e) => onChange({ notify_party_2: e.target.value })} />
        </Field>
      </div>
    );
  }

  return (
    <div>
      {/* No tick on a read-only document: there is nothing to toggle, and the
          fields below hide themselves when blank. */}
      {!plain && (
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input
            type="checkbox"
            className="h-4 w-4 rounded border-slate-300 text-brand-600 focus:ring-brand-600/25"
            disabled={disabled}
            checked={same}
            onChange={(e) => {
              setSeparate(!e.target.checked);
              // Ticking clears the three columns, which is what makes the tick
              // derivable. Unticking opens the boxes **empty** rather than
              // seeding them with the billing address: what goes in is the
              // *other* address, and a prefilled one is a thing to delete
              // before typing.
              if (e.target.checked) onChange({ consignee: '', ship_to_name: '', ship_to_gstin: '' });
            }}
          />
          Delivery address is the same as the billing address
        </label>
      )}
      {same ? (
        !plain && (
          <p className="mt-1.5 text-sm text-slate-500">
            {buyer ? `Delivering to ${billingAddress(buyer)}` : 'Delivering to the buyer.'}
          </p>
        )
      ) : (
        <div className={`${gridClass} mt-3`}>
          <Field label="Delivery Name">
            <SuggestInput
              options={customers
                .filter((c) => c.id !== buyer?.id)
                .map((c) => ({ value: c.name, label: c.city ? `${c.name} · ${c.city}` : c.name }))}
              value={value.ship_to_name}
              onChange={(v) => onChange({ ship_to_name: v })}
              // A pick fills all three from the record; the boxes stay
              // editable, since a customer's delivery address is not
              // always their registered one.
              onPick={(s) => {
                const c = customers.find((x) => x.name === s.value);
                if (c) onChange({ ship_to_name: c.name, consignee: [c.address, c.city].filter(Boolean).join(NL), ship_to_gstin: c.gstin });
              }}
              disabled={disabled}
              label="Show customers"
              placeholder="Who receives the goods — pick a customer, or type"
            />
          </Field>
          <Field label="Delivery Address">
            <Textarea disabled={disabled} rows={2} value={value.consignee} onChange={(e) => onChange({ consignee: e.target.value })} />
          </Field>
          <Field label="Delivery GSTIN">
            <Input disabled={disabled} value={value.ship_to_gstin} onChange={(e) => onChange({ ship_to_gstin: e.target.value })} placeholder="e.g. 19AAAAA0000A1Z5" />
          </Field>
        </div>
      )}
    </div>
  );
}

/**
 * Who the document is **for**.
 *
 * One control rather than six copies of `customers.map(...)`, which is what it
 * was until 2026-10-15 — and the reason it had to become one is the rule
 * below, which has to be the same on all six or the forms would come to
 * disagree about which customers can be picked.
 *
 * **A disabled customer is not offered, except the one this document already
 * names.** Those are the two halves of what the client asked for: a customer
 * taken out of use cannot be put on anything new, while a document that
 * already names one still opens showing who it is for and still saves — the
 * `unitOptions` rule, that a value a saved row holds stays on it even after
 * the list stops offering it. Filtered out instead, the select would fall back
 * to its placeholder, which reads as a document that has lost its customer;
 * the server agrees, `customerChangeError` refusing a *move* onto a disabled
 * customer and never an unchanged save.
 *
 * It is marked rather than silently included, so somebody wondering why that
 * name is no longer in the list has the answer on the row — the `order.batches`
 * call about an uncertified lot, which is drawn disabled with the reason rather
 * than left out.
 *
 * **It is a `SearchSelect`, not a native `<select>`** (2026-12-30, the client
 * with the dropdown open on a new sales order: *"Improve search in this, let
 * me type"*). The book is 820 customers since the import, and a native select
 * only jumps by first letter — so finding *Olam Agro India* meant holding `o`
 * and reading past every other name that begins with it. This is the second
 * list in the app long enough to need looking through rather than picked from,
 * which is what that control was written for; the sentence in its own notes
 * calling the catalogue the only one is corrected there.
 *
 * **The country stays in the label and the city becomes the hint.** The label
 * is what a locked document prints, so moving the country out of it would
 * quietly drop a fact from every read-only quotation — and the city is what
 * actually tells two branches of one group apart on a book where nearly every
 * row reads *(India)*. The GSTIN is matched and never drawn, the way the
 * catalogue matches an HSN code: it is the other thing a customer is looked up
 * by, and a column of registration numbers would be noise.
 *
 * **There is no blank row.** The native select carried one, as its placeholder
 * — but a customer is mandatory on all six documents and `raiseForError`
 * refuses a save without one, so an entry meaning *nobody* would be a control
 * that can only ever produce a refusal. The placeholder is still shown while
 * nothing is chosen.
 */
export function CustomerSelect({ value, onChange, disabled, customers, placeholder = 'Select customer…' }: {
  value: number | '';
  onChange: (id: number | '') => void;
  disabled?: boolean;
  /** The whole book, including disabled rows — `lib/useCustomerBook.ts`. */
  customers: { id: number; name: string; country: string; city?: string; gstin?: string; active?: number }[];
  placeholder?: string;
}) {
  /*
   * Memoised on the book rather than rebuilt per render: `SearchSelect`
   * filters inside a `useMemo` of its own keyed on this array, so a fresh
   * identity on every keystroke elsewhere in the form would re-filter all 820
   * rows for nothing.
   */
  const options = useMemo(() => customers
    .filter((c) => c.active !== 0 || Number(c.id) === Number(value))
    .map((c) => ({
      value: String(c.id),
      label: `${c.name} (${c.country})${c.active === 0 ? ' — disabled' : ''}`,
      hint: (c.city ?? '').trim(),
      keywords: (c.gstin ?? '').trim(),
    })), [customers, value]);

  return (
    <SearchSelect
      value={String(value)}
      onChange={(v) => onChange(v ? Number(v) : '')}
      options={options}
      placeholder={placeholder}
      disabled={disabled}
    />
  );
}
