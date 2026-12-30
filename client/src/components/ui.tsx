import { createContext, isValidElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, ButtonHTMLAttributes, InputHTMLAttributes, KeyboardEvent, SelectHTMLAttributes, TextareaHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { fmtDate } from '../lib/format';

export function Button({ variant = 'primary', className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }) {
  const styles = {
    primary: 'bg-brand-700 text-white shadow-sm hover:bg-brand-800 disabled:bg-slate-300 disabled:shadow-none focus-visible:ring-brand-600/40',
    secondary: 'bg-white text-slate-700 border border-slate-200 shadow-sm hover:border-slate-300 hover:bg-slate-50 disabled:text-slate-400 focus-visible:ring-slate-400/40',
    danger: 'bg-white text-red-600 border border-red-200 hover:bg-red-50 focus-visible:ring-red-400/40',
    ghost: 'text-brand-600 hover:bg-brand-50 focus-visible:ring-brand-600/40',
  }[variant];
  return (
    <button
      {...props}
      // Same padding as before — this is a surface change, not a size one. The
      // press is a shadow, not a translate: a button that moves inside a table
      // row nudges everything beside it.
      className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 active:shadow-none disabled:cursor-not-allowed ${styles} ${className}`}
    />
  );
}

/**
 * These controls default to full width, which is right almost everywhere — a
 * field in a form should fill its column. But a default expressed as a class
 * cannot be overridden by another class: `w-full` and `w-48` are both width
 * utilities of equal specificity, so which one wins is decided by their order
 * in the generated stylesheet, not by the order they appear in the attribute.
 * Passing `className="w-48"` therefore did nothing reliable, and the only
 * reason nobody noticed for months is that a non-wrapping flex row squashes
 * its children anyway. Put the same controls in a *wrapping* row and every one
 * of them claims the full width and drops onto its own line — which is exactly
 * how the dashboard header broke.
 *
 * So the default is only applied when the caller has not set a width. A class
 * list is a string, and reading it is unglamorous but honest; the alternative
 * is a class-merging dependency, and the bar for those here is high.
 *
 * `max-w-*` deliberately does not count: `w-full max-w-sm` is a legitimate
 * pairing — fill the space, up to a limit — and suppressing `w-full` there
 * would break it.
 */
const setsWidth = (className: string) => /(?:^|\s)(?:[\w-]+:)*w-\S+/.test(className);

/**
 * The shared field styling, with `w-full` unless the caller chose a width.
 *
 * `py-1.5` is deliberate and unchanged: a corner radius and a focus ring are a
 * border-radius and a box-shadow, and neither takes layout space, so this is a
 * surface change that leaves every row exactly the height it was. The hover
 * border is there so a control answers the pointer before it is clicked, and
 * the focus ring is soft and 2px rather than hard and 1px — the old one read as
 * an error state.
 */
const fieldClass = (className: string, extra = '') =>
  [
    setsWidth(className) ? '' : 'w-full',
    'rounded-lg border border-slate-200 bg-white py-1.5 text-sm text-slate-900',
    'placeholder:text-slate-400 transition-colors hover:border-slate-300',
    'focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-600/25',
    'disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-500',
    extra,
    className,
  ].filter(Boolean).join(' ');

/**
 * Number fields get the spinner arrows removed and their figures right-aligned.
 * The arrows are never used for quantities like 17,850 and cost ~16px of width,
 * which is enough to clip the value in a narrow column. Applied here so every
 * numeric field in the app behaves the same; a caller can still override.
 */
const numberInputClass =
  'text-right tabular-nums [appearance:textfield] ' +
  '[&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-inner-spin-button]:m-0';

/**
 * A document that can no longer be edited, shown without the boxes.
 *
 * Read-only used to mean `disabled` on every control, which leaves a page of
 * grey boxes — a form still shaped like a form, only greyer and harder to
 * read. This is the judgement `ReadOnlyItems` already makes about the
 * line-items grid, applied to the header fields: the value is the point, the
 * chrome is not, so each control collapses to plain text.
 *
 * A context rather than a prop because these fields are spread over five cards
 * and forty-odd call sites, and a flag threaded through all of them is a flag
 * that gets missed on the forty-first. Nesting `on={false}` opts a subtree back
 * in, which is how payments and internal notes stay editable on a locked
 * proforma — what a lock deliberately does *not* freeze matters more than what
 * it does, so those two components say so themselves.
 *
 * `className` is taken so a form hands over the section's own wrapper rather
 * than gaining a bare div just to declare this.
 */
const ReadOnlyFieldsContext = createContext(false);

export function ReadOnlyFields({ on, className, children }: { on: boolean; className?: string; children: ReactNode }) {
  return (
    <ReadOnlyFieldsContext.Provider value={on}>
      {className == null ? children : <div className={className}>{children}</div>}
    </ReadOnlyFieldsContext.Provider>
  );
}

export const useReadOnlyFields = () => useContext(ReadOnlyFieldsContext);

/**
 * What a control collapses to. An empty value reads as an em-dash rather than
 * as nothing, or a row of blanks looks like a page that failed to load. The
 * placeholder is dropped on purpose: it is a hint for typing.
 */
export function StaticValue({ children, className = '', title }: { children?: ReactNode; className?: string; title?: string }) {
  const empty = children == null || children === '';
  return (
    <div
      // Read by `Field` through :has(), so a label can drop itself when the
      // value under it is blank. An attribute rather than a callback because
      // nothing then has to be threaded back up through the control.
      data-empty={empty || undefined}
      className={`py-0.5 text-sm ${empty ? 'text-slate-300' : 'text-slate-900'} ${className}`}
      title={title}
    >
      {empty ? '—' : children}
    </div>
  );
}

/**
 * The text of the chosen `<option>`. A select stores a code and shows a word,
 * so printing the value would put `igst` on screen — a worse answer than the
 * box it replaced. Walks arrays, fragments and optgroups, since the options are
 * usually a `.map()` beside a literal or two.
 */
function optionLabel(children: ReactNode, value: unknown): string {
  const text = (node: ReactNode): string =>
    Array.isArray(node) ? node.map(text).join('')
      : typeof node === 'string' || typeof node === 'number' ? String(node)
      : isValidElement(node) ? text((node.props as { children?: ReactNode }).children)
      : '';
  let found = '';
  const walk = (node: ReactNode) => {
    if (found || !node) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement(node)) return;
    const props = node.props as { value?: unknown; children?: ReactNode };
    if (node.type !== 'option') return walk(props.children);
    const label = text(props.children);
    // An option with no `value` is identified by its own text, as the DOM does.
    if (String(props.value ?? label) === String(value)) found = label;
  };
  walk(children);
  return found;
}

export function Input({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) {
  if (useReadOnlyFields()) {
    const v = props.value == null ? '' : String(props.value);
    // A figure keeps the alignment its box gave it: these sit in columns as
    // often as in grids, and a column of numbers ranged left is harder to
    // read than one ranged right — the same reason the box does it.
    return (
      <StaticValue title={props.title} className={props.type === 'number' ? 'text-right tabular-nums' : ''}>
        {props.type === 'date' && v ? fmtDate(v) : v}
      </StaticValue>
    );
  }
  return (
    <input
      {...props}
      className={fieldClass(className, `px-2.5 ${props.type === 'number' ? numberInputClass : ''}`)}
    />
  );
}

export function Select({ className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  if (useReadOnlyFields()) {
    const v = props.value;
    // A blank select is blank, not the "Select customer…" prompt sitting at
    // that value — a prompt is an instruction, and there is nothing to do here.
    return <StaticValue title={props.title}>{v == null || v === '' ? '' : optionLabel(props.children, v) || String(v)}</StaticValue>;
  }
  return <select {...props} className={fieldClass(className, 'px-2')} />;
}

/* ------------------------------------------------------------------ *
 * Where a dropdown panel goes
 * ------------------------------------------------------------------ */

export interface PanelBox {
  left: number; top: number; width: number; flip: boolean; max: number;
}

/**
 * Places a portalled panel under (or over) the control that opened it, and
 * closes it on a click anywhere else.
 *
 * Extracted from `SearchSelect` when `SuggestInput` became its second caller
 * (2026-12-28, the colour box in the line-items editor). A second copy of this
 * is how two dropdowns in one app come to behave differently from each other —
 * and every line of it is here because something went wrong without it:
 *
 * - **A portal on `<body>`.** Both callers now sit inside a table in an
 *   `overflow-x-auto` wrapper, and a scroll container clips on *both* axes, so
 *   a panel positioned inside one is cut off at the row below. Same family as
 *   the trap that keeps `overflow-hidden` off `Card`.
 * - **WANTED decides the side, not what the list currently measures**, or the
 *   panel flips about as rows filter away.
 * - **Clamped to the room on that side.** Unclamped it simply ran off the
 *   bottom, and being fixed-positioned nothing could scroll it back — measured
 *   in a short window, the last 31px of the list were unreachable. FLOOR is
 *   where clamping stops helping: a panel a few rows deep hanging over the
 *   edge beats one two rows deep.
 * - **READABLE is a floor on the width.** A native `<select>` draws its list
 *   as wide as its longest option, and the column this first landed in is
 *   100px — at the anchor's own width every product name wrapped over three
 *   lines. Pulled left where that would take it off the screen.
 * - **A layout effect, and the placement is thrown away on close**, so the
 *   panel can only ever draw at a position measured for this opening:
 *   measuring after paint would put it on screen a frame late, and holding the
 *   last placement would make that frame the previous open's coordinates.
 * - **Scroll is listened for in capture**, so a scroll of the table's own
 *   wrapper is heard and not just the window's.
 */
export function useAnchoredPanel(open: boolean, close: () => void) {
  const [box, setBox] = useState<PanelBox | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  const place = useCallback(() => {
    const el = anchor.current;
    if (!el) return;
    const WANTED = 264, GAP = 8, FLOOR = 120, READABLE = 300;
    const r = el.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - GAP;
    const above = r.top - GAP;
    const flip = below < WANTED && above > below;
    const room = flip ? above : below;
    const width = Math.max(r.width, Math.min(READABLE, window.innerWidth - 2 * GAP));
    setBox({
      left: Math.max(GAP, Math.min(r.left, window.innerWidth - width - GAP)),
      top: flip ? r.top - 2 : r.bottom + 2, width, flip,
      max: Math.max(FLOOR, Math.min(WANTED, room)),
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) { setBox(null); return; }
    place();
    const replace = () => place();
    window.addEventListener('scroll', replace, true);
    window.addEventListener('resize', replace);
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchor.current?.contains(t) || panel.current?.contains(t)) return;
      close();
    };
    document.addEventListener('mousedown', outside);
    return () => {
      window.removeEventListener('scroll', replace, true);
      window.removeEventListener('resize', replace);
      document.removeEventListener('mousedown', outside);
    };
    // `close` is a caller's setter and is deliberately not a dependency: it is
    // re-made on every render, and listing it would tear the listeners down
    // and rebuild them each time, losing nothing and costing every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, place]);

  /** The style a portalled panel is drawn with, so both callers agree. */
  const panelStyle = (b: PanelBox): CSSProperties => ({
    position: 'fixed', left: b.left, width: b.width, zIndex: 60, maxHeight: b.max,
    ...(b.flip ? { bottom: window.innerHeight - b.top } : { top: b.top }),
  });

  return { box, anchor, panel, panelStyle };
}

/* ------------------------------------------------------------------ *
 * A select you can type into
 * ------------------------------------------------------------------ */

export interface SearchOption {
  value: string;
  label: string;
  /** A second line under the label — what tells two near-identical rows apart. */
  hint?: string;
  /** Matched when filtering, never drawn. HSN codes, mostly. */
  keywords?: string;
  /** Pinned to the top and never filtered away. */
  sticky?: boolean;
}

/**
 * A combobox: the same contract as `Select`, with a search box.
 *
 * A native `<select>` only jumps by first letter, which is fine for six
 * currencies and useless for a catalogue of several hundred preforms whose
 * names all begin with a number — or for the customer book, which runs to
 * hundreds of names (2026-12-30, the client with that dropdown open:
 * *"Improve search in this, let me type"*). It is the control for any list
 * long enough to be looked through rather than picked from.
 *
 * Three things it has to get right.
 *
 * **The panel is a portal on `<body>`.** Its first caller is the line-items
 * editor, whose table sits in an `overflow-x-auto` wrapper — and a scroll
 * container clips on *both* axes, so a panel positioned inside it would be cut
 * off at the row below. Same family as the `ColumnsControl` trap that keeps
 * `overflow-hidden` off `Card`. Being fixed-positioned, it is re-placed on
 * every scroll and resize while open, and flips above the box when there is no
 * room under it.
 *
 * **A sticky option is never filtered away.** The product picker's first two
 * entries are *custom* and *charge* — they answer "is this goods at all?",
 * which is not a thing anybody searches for by name, and losing them mid-search
 * would make the search a trap.
 *
 * **The value is carried by a hidden input of its own.** `Field` marks a
 * mandatory field blank by taking the first input inside it and reading
 * `.value` after every render — and the box below holds what is being *typed*
 * while the panel is open, so without this, clicking into a filled picker
 * would paint it rose for as long as the list was open. A combobox has two
 * values, the choice and the search; this is the one anything reading the DOM
 * should find.
 *
 * Read-only collapses to the chosen label, like every other control here.
 */
export function SearchSelect({
  value, onChange, options, placeholder = 'Search…', title, className = '', disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  options: SearchOption[];
  placeholder?: string;
  title?: string;
  className?: string;
  disabled?: boolean;
}) {
  const plain = useReadOnlyFields();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const { box, anchor, panel, panelStyle } = useAnchoredPanel(open, () => setOpen(false));

  const selected = options.find((o) => o.value === value);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) =>
      o.sticky || `${o.label} ${o.hint ?? ''} ${o.keywords ?? ''}`.toLowerCase().includes(q));
  }, [options, query]);

  /*
   * A search that found nothing still shows the sticky rows, so `matches` is
   * never empty and "nothing matches" would never be said. Found by typing
   * nonsense into it: two unrelated options and silence reads as a list that
   * failed to load rather than as an answer.
   */
  const nothingFound = query.trim() !== '' && matches.every((o) => o.sticky) && options.some((o) => !o.sticky);

  // Keep the highlighted row on screen when the keyboard moves it. `panel` is
  // a ref and so stable across renders, but it now arrives from a hook rather
  // than from `useRef` here, which the linter cannot see — so it is listed.
  useEffect(() => {
    panel.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, open, panel]);

  if (plain) return <StaticValue title={title}>{selected?.label ?? ''}</StaticValue>;

  const start = () => { if (disabled) return; setQuery(''); setActive(0); setOpen(true); };
  const choose = (v: string) => { onChange(v); setOpen(false); setQuery(''); };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { setOpen(false); return; }
    // Enter reopens rather than submitting the form this sits in — the line
    // items are inside one, and Escape-then-Enter would otherwise save the
    // document from a cell somebody was still choosing.
    if (!open && (e.key === 'ArrowDown' || e.key === 'Enter')) { e.preventDefault(); start(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, matches.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (matches[active]) choose(matches[active].value); }
    else if (e.key === 'Tab') setOpen(false);
  };

  return (
    <div ref={anchor} className={`relative ${className}`}>
      {/* The choice, for anything reading this control from the DOM. First in
          document order, so it is the one `querySelector` finds. */}
      <input type="hidden" value={selected?.label ?? ''} readOnly />
      <input
        type="text"
        role="combobox"
        aria-expanded={open}
        title={title}
        disabled={disabled}
        // Closed it states the choice; open it holds what is being typed.
        value={open ? query : (selected?.label ?? '')}
        placeholder={open || !selected ? placeholder : ''}
        onChange={(e) => { setQuery(e.target.value); setActive(0); if (!open) setOpen(true); }}
        onFocus={start}
        // A click on a box that already has focus fires no `focus` event, so
        // without this the list could not be opened a second time: choose a
        // customer, click the box to change it, and nothing happens. Only
        // while closed — clicking into the text to move the caret must not
        // throw away what is being typed.
        onMouseDown={() => { if (!open) start(); }}
        onKeyDown={onKey}
        className={fieldClass('w-full', 'cursor-pointer px-2 pr-6')}
      />
      <span aria-hidden className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-slate-400">
        <svg viewBox="0 0 24 24" width={12} height={12} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          <path d="m6 9.5 6 5.5 6-5.5" />
        </svg>
      </span>

      {open && box && createPortal(
        <div
          ref={panel}
          role="listbox"
          style={panelStyle(box)}
          className="overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
        >
          {matches.length === 0 && (
            <div className="px-3 py-2 text-sm text-slate-400">Nothing matches that.</div>
          )}
          {matches.map((o, i) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              data-active={i === active}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(o.value)}
              className={`block w-full px-3 py-1.5 text-left text-sm ${
                i === active ? 'bg-brand-50 text-brand-800' : 'text-slate-700'
              } ${o.value === value ? 'font-semibold' : ''}`}
            >
              <span className={o.sticky ? 'text-slate-500' : ''}>{o.label}</span>
              {o.hint && <span className="ml-2 text-xs text-slate-400">{o.hint}</span>}
            </button>
          ))}
          {nothingFound && (
            <div className="border-t border-slate-100 px-3 py-2 text-sm text-slate-400">No product matches that.</div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}

/**
 * How tall the printed notes box starts.
 *
 * Three rows was set before the note presets could be pre-written into a new
 * document. Aglo's standard clauses run to six lines, so the box opened
 * already scrolled — the terms that go on nearly every quotation could not be
 * read without dragging the corner first, which is a poor way to check what is
 * about to be printed.
 *
 * Sized to the content rather than picked: it is the number of default
 * clauses. It stays a **starting** height — the textarea is still resizable,
 * and a document with more to say can be dragged bigger as before.
 */
export const NOTES_ROWS = 6;

export function Textarea({ className = '', ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  if (useReadOnlyFields()) {
    return <StaticValue className="whitespace-pre-wrap">{props.value == null ? '' : String(props.value)}</StaticValue>;
  }
  return <textarea {...props} className={fieldClass(className, 'px-2.5')} />;
}

/**
 * The type of a field's label.
 *
 * A boxed form needs no help telling a label from its value: the box does it.
 * Take the boxes away and two lines of similar grey sit under each other, and
 * reading the card becomes work — so the label goes small, bold and uppercase
 * while the value darkens. The contrast is what separates them, not a rule
 * between them.
 */
export const labelClass = (_plain: boolean) =>
  // One treatment now, editable or not. It was written for the read-only view,
  // where a label and its value are two lines of similar grey and the type has
  // to tell them apart; it turned out to read better above a box as well. The
  // parameter stays because `Field` still varies the *spacing* by it, and
  // because the two could diverge again.
  'text-[11px] font-semibold uppercase tracking-wide text-slate-500';

/**
 * The same treatment above a figure or a column of them.
 *
 * A caption over a number is a label over a value, so it borrows `labelClass`
 * rather than restating it — two copies of that decision is how the two come to
 * disagree, and there were four kinds of small grey heading in the app before
 * this. `leading-4` is not decoration: an arbitrary font size sets only the
 * size, so without it a heading inherits the line height of whatever it sits
 * in — inside a `text-sm` table that is 20px, and every heading row gains four
 * pixels.
 */
export const CAPTION_CLASS = `${labelClass(false)} leading-4`;

/** A list's column headings: the caption, plus the rule under the row. */
export const TH_CLASS = `border-b border-slate-200 text-left ${CAPTION_CLASS}`;

/**
 * A band across a table naming the block under it — the Reports sheets use
 * it for a currency, money only adding up within one. Drawn as a row of the
 * same table rather than a card of its own, so every block shares one set of
 * column widths and the sheet can be read straight down.
 */
export const BAND_CLASS = `border-y border-slate-200 bg-slate-50 py-1.5 ${CAPTION_CLASS}`;

/**
 * The shape a document form's field grid takes.
 *
 * Three columns on every screen was one answer to four different questions: a
 * 1900px desktop got three fields half the window across holding a date and a
 * currency code, and the forms ran long. So it steps — one column, two on a
 * tablet, three at `lg`, four at `xl` — and the rows sit close, a box being
 * enough to separate a field from the one under it.
 *
 * `PLAIN` is the read-only variant: wider gutters and taller rows, because
 * there are no boxes there to do that job. See ReadOnlyFields above.
 *
 * One string in one place. Four forms use it, and four copies of a layout is
 * how three of them end up slightly different from the fourth.
 */
export const FIELD_GRID = 'grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4';
export const FIELD_GRID_PLAIN = 'grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4';

export function Field({ label, children, className = '', required }: {
  label: string; children: ReactNode; className?: string;
  /** Defaults to the label's own convention: a trailing `*`. */
  required?: boolean;
}) {
  /**
   * A blank field on a read-only document is a label and a dash, and five of
   * them stacked is noise on a page nobody can type into — the blank is still
   * blank on the PDF, which is where it would be read. Only there: while the
   * document is editable an empty field is the box you fill in.
   */
  const plain = useReadOnlyFields();
  const hideIfEmpty = plain ? 'has-[[data-empty]]:hidden' : '';
  /*
   * A mandatory field that is still blank says so on the box, not only in
   * the findings strip (asked for 2026-09-15: *"make mandatory fields input
   * box red or some other indicator"*). The asterisk the label already
   * carries is the contract; this reads it, watches the control inside, and
   * marks the wrapper `data-missing` while the value is blank — styled in
   * `index.css`, so no call site changes. Read from the DOM rather than
   * threaded as a prop through forty-odd fields, which is how one gets
   * missed; re-read after every render, since a controlled input's value
   * lands in the DOM on commit, and on every keystroke in between.
   */
  const isRequired = required ?? /\*\s*$/.test(label);
  const ref = useRef<HTMLLabelElement>(null);
  const [missing, setMissing] = useState(false);
  // No dependency list on purpose: a controlled value lands in the DOM on
  // commit, so the check has to run after every render. It cannot loop —
  // `setMissing` with an unchanged value bails out of a re-render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const el = ref.current;
    if (!isRequired || plain || !el) { setMissing(false); return; }
    const read = () => {
      const c = el.querySelector('input, select, textarea') as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      setMissing(!!c && String(c.value ?? '').trim() === '');
    };
    read();
    el.addEventListener('input', read);
    el.addEventListener('change', read);
    return () => { el.removeEventListener('input', read); el.removeEventListener('change', read); };
  });
  const text = isRequired ? label.replace(/\s*\*\s*$/, '') : label;
  return (
    <label ref={ref} className={`block ${hideIfEmpty} ${className}`} data-missing={missing ? '' : undefined}>
      <span className={`${plain ? 'mb-0' : 'mb-1'} block ${labelClass(plain)}`}>
        {text}
        {isRequired && !plain && <span className="ml-0.5 text-red-500" title="Mandatory">*</span>}
      </span>
      {children}
    </label>
  );
}

/**
 * A download link, styled as a secondary Button.
 *
 * An anchor rather than a fetch: the session is an httpOnly cookie on this
 * origin, so the browser fetches the file itself and nothing has to be held in
 * memory as a blob. The caller passes the list's own filters in the href, so
 * what downloads is what is on screen — the server ignores page and limit, so
 * it is the whole filtered set rather than the page being looked at.
 */
export function DownloadButton({ href, label = 'Download Excel', title }: { href: string; label?: string; title?: string }) {
  return (
    <a
      href={href}
      title={title ?? 'Download every row these filters match — not just this page'}
      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:border-slate-300 hover:bg-slate-50"
    >
      {label}
    </a>
  );
}

/**
 * Export or domestic on a document that already carries a number — shown, not
 * editable.
 *
 * The number was drawn from one series or the other when the document was
 * created and is never reissued, so changing the type afterwards could only
 * ever leave the two disagreeing: a domestic proforma numbered AGLO/EX/…,
 * charging GST. The server refuses it (`exportChangeError` in
 * services/numbering.ts); this is the matching affordance, so the refusal is
 * never a surprise. Quotations have one series either way and keep an
 * editable control.
 */
export function SettledDocumentType({ isExport, number, reason }: {
  isExport: boolean;
  number?: string;
  /**
   * Why it is settled, where the numbering series is not the reason — the
   * quotation's case. Shown on hover only, never as a sentence: the user
   * asked for that line to go (2026-09-12), the badge being the whole message.
   */
  reason?: string;
}) {
  const kind = isExport ? 'export' : 'domestic';
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span
        className="rounded-lg bg-slate-100 px-2 py-0.5 font-medium text-slate-700 ring-1 ring-inset ring-slate-200"
        // On a new document the badge is the whole message: the New dialog
        // just asked, so a sentence explaining the answer back to the person
        // who gave it is noise. The reason stays on hover rather than on screen.
        title={reason ?? (number ? undefined : 'Chosen when you started this document. Start again from + New if it is wrong.')}
      >
        {isExport ? '🌍 Export' : '🇮🇳 Domestic'}
      </span>
      {/*
        * Only once a number exists. Then the flag really is frozen — it came
        * from one series or the other and `exportChangeError` refuses the
        * change — so somebody looking for the missing control needs telling
        * why it is missing.
        */}
      {number && !reason && (
        <span className="text-xs text-slate-500">
          {`${number} came from the ${kind} numbering series, so it cannot be changed here.`}
        </span>
      )}
    </div>
  );
}

export function Card({ title, children, actions, className = '' }: { title?: string; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    // Deliberately no `overflow-hidden` to clip the header tint to the corner:
    // ColumnsControl opens an absolutely positioned panel inside this header,
    // and clipping it would break the columns picker on four forms. The radius
    // goes on the header itself instead.
    <div className={`rounded-xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_1px_rgba(15,23,42,0.03)] ${className}`}>
      {(title || actions) && (
        <div className="flex items-center justify-between gap-2 rounded-t-xl border-b border-slate-100 bg-slate-50/60 px-4 py-2.5">
          <h3 className="text-sm font-semibold text-slate-700">{title}</h3>
          {actions}
        </div>
      )}
      <div className="p-4">{children}</div>
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <div>
        <h1 className="text-[1.375rem] font-semibold tracking-tight text-slate-900">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500">{subtitle}</p>}
      </div>
      <div className="flex gap-2">{actions}</div>
    </div>
  );
}

const statusColors: Record<string, string> = {
  draft: 'bg-slate-50 text-slate-700 ring-slate-200',
  sent: 'bg-blue-50 text-blue-700 ring-blue-200',
  negotiating: 'bg-amber-50 text-amber-700 ring-amber-200',
  accepted: 'bg-green-50 text-green-700 ring-green-200',
  rejected: 'bg-red-50 text-red-700 ring-red-200',
  open: 'bg-blue-50 text-blue-700 ring-blue-200',
  quoted: 'bg-indigo-50 text-indigo-700 ring-indigo-200',
  lost: 'bg-red-50 text-red-700 ring-red-200',
  order_confirmed: 'bg-green-50 text-green-700 ring-green-200',
  advance_received: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  in_production: 'bg-purple-50 text-purple-700 ring-purple-200',
  cancelled: 'bg-red-50 text-red-700 ring-red-200',
  final: 'bg-blue-50 text-blue-700 ring-blue-200',
  dispatched: 'bg-purple-50 text-purple-700 ring-purple-200',
  paid: 'bg-green-50 text-green-700 ring-green-200',
  // A date that passed rather than a decision anybody made — and the row that
  // most needs acting on, so it is orange rather than grey (2026-10-22:
  // *"expired colour coding to be red / orange"*). Not red: that is `rejected`
  // and `cancelled` on the same lists, which are decisions and final, where a
  // lapse is undone by extending the validity.
  expired: 'bg-orange-50 text-orange-700 ring-orange-200',
  // The approval states, worn as a status by the one document that has no
  // other: a credit note is issued once, and approval is the whole of its life.
  // `pending` is also a sales-order status, and the customer page badges one
  // through here — so it takes a colour and deliberately no relabel.
  not_submitted: 'bg-slate-50 text-slate-700 ring-slate-200',
  pending: 'bg-amber-50 text-amber-700 ring-amber-200',
  approved: 'bg-green-50 text-green-700 ring-green-200',
};

/**
 * Stored values whose name is not what the business calls them.
 *
 * `accepted` belongs to the quotation alone — no other document type uses it —
 * and it now records one specific fact: a proforma was raised from this quote.
 * Saying so is the point, since it is set automatically and *Accepted* gave no
 * hint of what accepted it. The stored value is untouched; see the note above
 * `STATUSES` in `pages/Quotations.tsx` for why. `sent` deliberately keeps its
 * name here, being a proforma status too.
 */
const statusLabels: Record<string, string> = {
  accepted: 'Proforma Generated',
  // On a proforma this means the order was booked from it. `in_production` is
  // also an order and a work-order status, where it still means production —
  // but neither of those renders through StatusBadge (Orders.tsx and
  // WorkOrders.tsx carry their own tint and label maps), so the two readings
  // never meet. Checked before relying on it.
  in_production: 'Sales Order Generated',
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium capitalize ring-1 ring-inset ${statusColors[status] ?? 'bg-slate-50 text-slate-600 ring-slate-200'}`}>
      {statusLabels[status] ?? status.replace(/_/g, ' ')}
    </span>
  );
}

/** All | Export | Domestic filter used on every document list. */
/**
 * Several values out of a short list, held in the URL as one comma-separated
 * string.
 *
 * A plain `<select>` cannot say "sent or negotiating", and the statuses
 * somebody wants on screen are a set rather than one value. Three things worth
 * knowing about the shape.
 *
 * **Empty is not "nothing selected"** — it means "whatever this list shows by
 * default", which for quotations is everything except rejected. So the closed
 * summary states that default rather than sitting blank, or the list would
 * appear to be hiding rows for no stated reason.
 *
 * **Every option ticked is written as `all`**, not as the full list. It is the
 * same request, it keeps the URL short, and it is what the server reads to
 * mean "including the ones hidden by default".
 *
 * **The outside-click listener is attached only while the panel is open**, so
 * it cannot intercept clicks the rest of the time — the same rule the mobile
 * drawer follows in Layout.tsx.
 *
 * **`defaultKeys` says which boxes the default ticks**, so the panel shows
 * the list's default as ticks rather than as six empty boxes over a table
 * that is plainly filtered (2026-09-20, the quotations list). Ticking back
 * to exactly that set writes `''` again, so the URL stays clean and the box
 * reads the default's name rather than "3 selected".
 */
export function MultiSelectFilter({
  options,
  value,
  onChange,
  defaultLabel,
  defaultKeys = [],
  allLabel = 'All',
  className = 'min-w-45',
}: {
  options: { key: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
  defaultLabel: string;
  defaultKeys?: string[];
  allLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const selected = value === 'all'
    ? options.map((o) => o.key)
    : value === '' ? defaultKeys
      : value.split(',').map((s) => s.trim()).filter(Boolean);

  const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((k) => b.includes(k));
  const toggle = (key: string) => {
    const next = selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key];
    onChange(next.length === options.length ? 'all' : sameSet(next, defaultKeys) ? '' : next.join(','));
  };

  const summary =
    value === 'all' ? allLabel
      : value === '' ? defaultLabel
        : selected.length === 1 ? (options.find((o) => o.key === selected[0])?.label ?? selected[0])
          : `${selected.length} selected`;

  return (
    <div className={`relative ${className}`} ref={box}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-700 shadow-sm transition-colors hover:border-slate-300 hover:bg-slate-50"
      >
        <span className="truncate">{summary}</span>
        <span className="text-slate-400">▾</span>
      </button>
      {open && (
        <div className="absolute z-20 mt-1 w-56 rounded-xl border border-slate-200 bg-white p-1 shadow-lg">
          {options.map((o) => (
            <label
              key={o.key}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
            >
              <input type="checkbox" checked={selected.includes(o.key)} onChange={() => toggle(o.key)} />
              <span>{o.label}</span>
            </label>
          ))}
          <div className="mt-1 flex items-center justify-between border-t border-slate-100 px-2 pt-1.5 text-xs">
            <button type="button" className="text-brand-700 hover:underline" onClick={() => onChange('all')}>
              {allLabel}
            </button>
            <button type="button" className="text-slate-500 hover:underline" onClick={() => onChange('')}>
              Reset
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A pill-shaped segmented control: a handful of mutually exclusive views shown
 * side by side, all of them visible at once.
 *
 * Distinct from `Tabs` below, which is an underlined strip for a page made of
 * sections. This one is for a filter or a way of reading the same list — the
 * export/domestic filter, and the order book's three views.
 *
 * Extracted because those two sit in the *same row* on the orders page and had
 * drifted: one at `rounded-lg` with a soft border and a hairline shadow, the
 * other still at `rounded-md` with a hard `slate-300` one. Two segmented
 * controls an inch apart disagreeing about what a segmented control looks like
 * is the kind of thing a shared primitive exists to make impossible.
 *
 * The inner radius is `rounded-md`, not `rounded`: the container is 0.5rem
 * with 2px of padding, so the button that nests inside it wants 0.375rem. A
 * corner is not layout, so nothing moves.
 */
export function SegmentedTabs<T extends string>({ value, onChange, tabs, className = '' }: {
  value: T;
  onChange: (v: T) => void;
  tabs: { key: T; label: string }[];
  className?: string;
}) {
  return (
    <div className={`inline-flex rounded-lg border border-slate-200 bg-white p-0.5 shadow-sm ${className}`}>
      {tabs.map((t) => (
        <button
          key={t.key}
          onClick={() => onChange(t.key)}
          aria-current={value === t.key ? 'page' : undefined}
          className={`rounded-md px-3 py-1 text-sm transition-colors ${
            value === t.key ? 'bg-brand-700 font-medium text-white' : 'text-slate-600 hover:bg-slate-50'
          }`}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function ExportTabs({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <SegmentedTabs
      value={value}
      onChange={onChange}
      tabs={[
        { key: '', label: 'All' },
        { key: '1', label: '🌍 Export' },
        { key: '0', label: '🇮🇳 Domestic' },
      ]}
    />
  );
}

/**
 * An underlined tab strip, for a page holding several views of one thing —
 * the masters page, and the order's Details / Production / Material / Dispatch.
 * Distinct from `ExportTabs`, which is a segmented *filter* over one list.
 */
export function Tabs<T extends string>({
  value, onChange, tabs, className = '',
}: {
  value: T;
  onChange: (v: T) => void;
  tabs: { key: T; label: string; badge?: ReactNode }[];
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap items-center gap-1 border-b border-slate-200 ${className}`}>
      {tabs.map((t) => (
        <button
          key={t.key}
          onClick={() => onChange(t.key)}
          aria-current={value === t.key ? 'page' : undefined}
          className={`-mb-px border-b-2 px-3 py-2 text-sm transition-colors ${
            value === t.key
              ? 'border-brand-700 font-semibold text-brand-700'
              : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700'
          }`}
        >
          {t.label}
          {t.badge != null && <span className="ml-1.5 text-xs text-slate-400">{t.badge}</span>}
        </button>
      ))}
    </div>
  );
}

export function EmptyState({ message }: { message: string }) {
  return <div className="py-10 text-center text-sm text-slate-400">{message}</div>;
}

/**
 * The pager under a list.
 *
 * Draws nothing at all when there is only one page — most lists in a young
 * database have one, and a row of dead arrows under four invoices is noise.
 * It still says how many rows there are, because "1-50 of 412" is the number
 * people actually want and no other part of the page says it.
 *
 * Page numbers are windowed around the current page rather than printed in
 * full: a list five years into trading has 60 pages and nobody clicks page 37.
 */
/**
 * Which page numbers to draw: the current page and its neighbours, plus the
 * first and the last, at most seven in all. A list five years into trading has
 * sixty pages and nobody clicks page 37, but everybody clicks "last".
 *
 * Exported for its own sake — it is the one piece of arithmetic in this file,
 * and the browser is not where arithmetic should be checked.
 */
export function pageWindow(page: number, pages: number): number[] {
  // Short enough to print in full: an ellipsis standing in for a single page
  // is worse than the page, and at seven the budget is not yet spent.
  if (pages <= 7) return Array.from({ length: Math.max(0, pages) }, (_, i) => i + 1);
  const window = new Set<number>([1, pages, page, page - 1, page + 1]);
  if (page <= 3) [2, 3, 4].forEach((n) => window.add(n));
  if (page >= pages - 2) [pages - 1, pages - 2, pages - 3].forEach((n) => window.add(n));
  return [...window].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
}

export function Pagination({ page, pages, total, limit, onPage, noun = 'rows' }: {
  page: number;
  pages: number;
  total: number;
  limit: number;
  onPage: (n: number) => void;
  /** What the rows are, for the count line: "412 invoices". */
  noun?: string;
}) {
  if (pages <= 1) {
    return total > 0
      ? <div className="pt-3 text-xs text-slate-400">{total} {noun}</div>
      : null;
  }
  const first = (page - 1) * limit + 1;
  const last = Math.min(page * limit, total);
  const numbers = pageWindow(page, pages);

  const step = (n: number) => 'rounded-lg px-2.5 py-1 text-sm ' + (
    n === page
      ? 'bg-brand-700 font-semibold text-white'
      : 'text-slate-600 hover:bg-slate-100'
  );

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-3">
      <div className="text-xs text-slate-400">
        {first}–{last} of {total} {noun}
      </div>
      <div className="flex items-center gap-1">
        <button
          className="rounded-lg px-2.5 py-1 text-sm text-slate-600 hover:bg-slate-100 disabled:text-slate-300 disabled:hover:bg-transparent"
          onClick={() => onPage(page - 1)}
          disabled={page <= 1}
        >
          ‹ Prev
        </button>
        {numbers.map((n, i) => (
          <span key={n} className="flex items-center">
            {i > 0 && numbers[i - 1] !== n - 1 && <span className="px-1 text-slate-300">…</span>}
            <button className={step(n)} onClick={() => onPage(n)}>{n}</button>
          </span>
        ))}
        <button
          className="rounded-lg px-2.5 py-1 text-sm text-slate-600 hover:bg-slate-100 disabled:text-slate-300 disabled:hover:bg-transparent"
          onClick={() => onPage(page + 1)}
          disabled={page >= pages}
        >
          Next ›
        </button>
      </div>
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const msg = error instanceof Error ? error.message : String(error);
  return <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-100">{msg}</div>;
}

/**
 * `wide` takes a third size as well as a boolean. `true` is the 3xl every
 * wide dialog here has always been; **`'xl'`** is for the one dialog that is
 * a working table rather than a form — the production planner, whose eight
 * columns of real planning data would not fit 3xl at this app's 14px root and
 * so scrolled sideways, which is the one thing a table meant to be read
 * across must not do. A boolean stays a boolean for every other caller.
 */
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean | 'xl' }) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-12" onClick={onClose}>
      <div
        className={`max-h-[85vh] w-full ${wide === 'xl' ? 'max-w-5xl' : wide ? 'max-w-3xl' : 'max-w-lg'} overflow-y-auto rounded-xl bg-white shadow-xl`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="text-base font-semibold">{title}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600">✕</button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

/*
 * A date cell that is quiet until somebody means to type, and the two class
 * strings that give it its width.
 *
 * It lived in `pages/WorkOrders.tsx` until 2026-12-28, when the *Yet to be
 * scheduled* report wanted the same control for the same reason — a list of a
 * hundred waiting orders each drawing a date box is the 156-boxes complaint
 * below in a new place. It is here rather than imported from that page because
 * a component reading from a page is backwards, and because two copies of this
 * is how the two would come to behave differently about the same keystroke.
 */
/*
 * 108px, and the figure is measured rather than chosen (2026-10-15, the client:
 * *"Reduce the width of these columns in work order"*). It was 120.
 *
 * **What has to fit is the date input, not the date.** The settled text
 * `13/10/2026` needs 85px, but the box is the same width as the box the input
 * occupies — which is the whole point of `DATE_BOX`, so a column does not jump
 * as a cell opens — and a native `<input type="date">` has to hold
 * `dd-mm-yyyy` *and* Chrome's own calendar glyph. Rendered at 88, 96, 104, 112
 * and 120 and looked at: **at 88 the year is cut off and at 96 its last digit
 * is**, 104 reads in full with the glyph clear of it, and 112 has slack. 108 is
 * the floor plus four pixels, which is what the focus ring and a slightly
 * different rendering want.
 *
 * Four columns at 12px each is 48 of the 556 these four were taking — a third
 * of the whole table for four dates. The table is `w-full`, so at a width
 * where it already fits the card that room goes to Item and Customer, which
 * are the columns that were being clipped; where it does not, the card scrolls
 * less.
 */
export const DATE_BOX = 'inline-flex h-[28px] w-[6.5rem] items-center px-2 tabular-nums';
/*
 * The native picker glyph at full strength is the loudest thing in the row.
 *
 * `[font-size:inherit]` is not decoration: `fieldClass` hard-codes `text-sm`
 * on every `Input`, and two font-size utilities of equal specificity are
 * settled by **stylesheet order**, not by which was written last — the trap
 * `setsWidth()` exists for. An arbitrary *property* beats the scale outright,
 * so the box takes the table's own size and the column can narrow with it.
 */
export const DATE_INPUT = 'w-[6.5rem] px-2 tabular-nums [font-size:inherit] [&::-webkit-calendar-picker-indicator]:opacity-40 [&::-webkit-calendar-picker-indicator]:hover:opacity-70';
/**
 * A date that is quiet until somebody means to type (2026-09-29, the client:
 * *"Is there a better way to fill in dates in this, it is not looking
 * beautiful"*).
 *
 * With 78 jobs unplanned the page drew **156 empty date boxes**, every one of
 * them a grey `dd-mm-yyyy` placeholder shouting for attention it did not need.
 * At rest a cell is now the date, or a faint dash where there is none, and the
 * box appears on the click that means to change it — which is the shape the
 * sales order book's own date cell took at the client's word, for exactly this
 * reason. A filled date reads as a date rather than as a control.
 *
 * It closes again on blur **only when nothing was typed into it**: a pending
 * edit stays open so the figure that is about to be saved is visible, and
 * Escape puts an untouched cell back. Everything returns to text when the page
 * is saved and the pending edits are cleared.
 */
export function DateCell({ value, editable, pending, open, onOpen, onClose, onChange, onStep, title, blank, look = 'plain' }: {
  value: string;
  editable: boolean;
  pending: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onChange: (v: string) => void;
  /** Move to the next date box on the page, or the one before it. */
  onStep?: (by: 1 | -1) => void;
  title?: string;
  /**
   * What an empty editable cell reads as. The em-dash is right on a grid of
   * dates most of which are filled in; on a list of things **waiting** for one
   * it says nothing can be done here, so a caller may ask for a word instead —
   * the order book's own `— set` rule, that a blank reads as *set* where it
   * can be filled in and as a plain dash where it cannot.
   */
  blank?: ReactNode;
  /**
   * How the resting cell reads. `plain` (the default) is a bare value that
   * answers the pointer — right on a grid of dates, where a page of visible
   * controls is the noise the quiet cell was built to remove. `control` marks
   * it as something to change, which is right where the dates are **one
   * column on a card whose whole purpose is changing them**: there is nothing
   * else on such a row to suggest it, and a value that only reveals itself on
   * hover is one nobody finds (2026-12-30, the client, on the card that had
   * just been built for exactly that: *"How do I update the dates"*).
   */
  look?: 'plain' | 'control';
}) {
  if (editable && open) {
    return (
      <Input
        type="date"
        autoFocus
        className={`${DATE_INPUT} ${pending ? 'border-brand-400 bg-brand-50/60' : ''}`}
        value={value}
        title={title}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => { if (!pending) onClose(); }}
        /*
         * **Enter and Tab walk the page** (2026-11-16). Only one cell is ever
         * a box — that is what keeps the table quiet — so without this every
         * date is its own mouse trip, which on 65 unplanned jobs is 130 of
         * them and is half of why nobody fills this in.
         *
         * Tab is taken over rather than left to the browser: the next cell's
         * input does not exist in the DOM until `editing` points at it, so
         * the browser's own focus move would land somewhere unrelated and
         * leave the box behind it open.
         */
        onKeyDown={(e) => {
          if (e.key === 'Escape') { onClose(); return; }
          if (!onStep) return;
          if (e.key === 'Enter') { e.preventDefault(); onStep(1); return; }
          if (e.key === 'Tab') { e.preventDefault(); onStep(e.shiftKey ? -1 : 1); }
        }}
      />
    );
  }
  if (!editable) {
    return value
      ? <span className={DATE_BOX} title={title}>{fmtDate(value)}</span>
      : <span className={`${DATE_BOX} text-slate-300`} title={title}>—</span>;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      title={title}
      className={`${DATE_BOX} rounded text-left transition-colors hover:bg-brand-50 hover:text-brand-700 focus:bg-brand-50 focus:outline-none ${
        look === 'control' && !pending ? 'text-brand-700 underline decoration-dotted decoration-brand-300 underline-offset-4' : ''
      } ${pending ? 'font-medium text-brand-700' : ''}`}
    >
      {value ? fmtDate(value) : blank ?? <span className="text-slate-300">—</span>}
    </button>
  );
}
