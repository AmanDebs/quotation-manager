import { Fragment, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../api/client';
import type { CoaExtra, CoaField, CoaHeaderConfig, QcCheck, WorkOrder } from '../types';
import {
  Button, Input, Select, Field, Card, PageHeader, ErrorText, EmptyState, TH_CLASS, FIELD_GRID,
} from '../components/ui';
import { CoaExtraFields } from '../components/CoaExtraFields';
import { Icon } from '../components/icons';
import { CoaHeaderFields } from '../components/CoaHeaderFields';
import { useUnsavedChanges } from '../lib/useUnsavedChanges';
import { printedCheck } from '../lib/qc';
import { fmtDate, today } from '../lib/format';

/**
 * Inspect a job against its product's specification, and read what earlier
 * inspections found.
 *
 * A row left blank was **not measured**. It is not stored, and it is not a
 * failure — which is why a check with nothing filled in is refused rather than
 * saved as a pass. Silence is not a verdict, the same distinction the material
 * side draws with `has_recipe`.
 *
 * Pass and fail are never sent from here or stored anywhere: the server keeps
 * the reading and the tolerance it was taken against, and derives the rest.
 */
/**
 * One row's answer.
 *
 * `v`/`vmax` are the reading, or its two ends. `mode` says which of the three
 * shapes was used — a range across the batch, a single figure (an average, or
 * one taken once), or **complied**, which is a pass with no number behind it.
 * `said` is the words written in place of the default wording, which is what
 * Aglo's own fitment block carries (*Ok*, *No leakage found*).
 */
/**
 * The three blocks the certificate prints, in the order their paper has them,
 * with the unsectioned remainder last.
 *
 * The labels are the certificate's own (`QC_SECTION_LABEL` on the server), and
 * they are repeated here rather than fetched because the page only ever *draws*
 * them — the server decides which block a result belongs in, from the section
 * copied onto the result itself.
 */
const SECTIONS: { key: string; label: string; adj: string }[] = [
  { key: 'visual', label: 'Visual Checks', adj: 'visual' },
  { key: 'dimensional', label: 'Dimensional Checks', adj: 'dimensional' },
  { key: 'fitment', label: 'Fitment Check', adj: 'fitment' },
  { key: '', label: 'Other Checks', adj: '' },
];

/**
 * A check nobody specified, added to one inspection (2026-10-22, the client:
 * *"divide the checks into sections … and also give option to add a custom
 * check in that section"*).
 *
 * It is **not an edit to the product's specification** — that is the Products
 * page, and a parameter added there applies to every batch from then on. This
 * is one certificate's own row: an ad-hoc dimension, a one-off visual, a test
 * a particular buyer asked for. It carries everything a result needs to read
 * back, which is why the server stores it with no `param_id` and nothing
 * downstream has to know it was custom.
 *
 * Its `id` is **negative**, so it shares the answer map with the specified
 * checks without ever colliding with a real parameter id.
 */
type CustomCheck = {
  id: number; name: string; section: string; kind: string;
  unit: string; min: string; max: string;
};

type Answer = {
  v?: string; vmax?: string; na?: boolean;
  mode?: 'range' | 'value' | 'complied';
  said?: string;
};

export default function QcCheckFormPage({ certify, goodsIn }: {
  /**
   * Open a lot, inspect it and certify it in one press (2026-10-21, the
   * client: *"Since our company is small only final COA is required and is
   * issued"*). The lot covers everything the job has made and nobody has
   * lotted, so there is nothing to choose — which is why this is a flag
   * rather than a second screen: it is the same inspection, with the two
   * fields a certificate needs and no batch to pick.
   *
   * It comes from the **route** (`/work-orders/:id/certify`) rather than from
   * a prop somebody passes, so the address bar says which of the two acts is
   * being performed.
   */
  certify?: boolean;
  /**
   * **A delivery of goods bought in, inspected on arrival** (2026-12-29).
   * `/goods-in/:id/certify`, and the third act this page performs.
   *
   * The same flag-rather-than-a-screen reasoning as `certify` above, and for
   * a sharper reason: the readings table, the certificate panel, the extra
   * details and the unsaved-changes contract are all the same, so a second
   * page would be a copy of the one screen that knows what an inspection is.
   * The **server answers in a work order's shape** — see
   * `GET /work-orders/goods-in/:receiptId` — so everything below reads what
   * it always read.
   */
  goodsIn?: boolean;
}) {
  const { id, checkId, batchId: coaBatchParam } = useParams();
  /*
   * **The certificate's own way in** (`/work-orders/:id/coa/:batchId`;
   * 2026-11-15, the client on the corrections page: *"I want to edit the
   * whole COA at one place"*). The COA register links here with a lot rather
   * than with an inspection, because what somebody is correcting is the
   * certificate — the readings it prints are `printedCheck`'s to resolve, by
   * the same rule the document itself reads.
   */
  const coaBatchId = Number(coaBatchParam) || null;
  const navigate = useNavigate();
  const [params] = useSearchParams();
  /*
   * The lot this check finalises, if it is a final one — `?batch=N`.
   *
   * Naming a batch is the whole difference between the specification's two QC
   * levels: without it this is an in-process check against the job, with it
   * this is the final check a certificate may be issued on. The server draws
   * the same distinction over one nullable column.
   */
  const batchId = Number(params.get('batch')) || null;
  const [head, setHead] = useState({ date: today(), shift: '', sample_size: '', inspector: '', notes: '' });
  /*
   * What the certificate needs and the record cannot supply.
   *
   * `batch_number` is blank by default, which the server reads as *take the
   * next one from the series* — but this desk names a lot by its production
   * date rather than by a counter (their own certificate reads
   * *05032026A+B TO 09032026A+B*), and this is the moment somebody knows what
   * to call it. **The lot's date is deliberately not asked**: the server takes
   * it from the last shift booked into the lot, which cannot disagree with the
   * output underneath it, where a typed one could.
   */
  const [coa, setCoa] = useState({
    coa_date: today(),
    approved_by: '',
    batch_number: '',
    // Whatever this customer asks to see on the page — see `CoaExtraFields`.
    // Empty on every certificate that asks for nothing extra, which the server
    // reads as nothing to print.
    extra: [] as CoaExtra[],
  });
  /*
   * Which header cells the certificate prints, and what was typed over the
   * record on the ones that allow it — see `CoaHeaderFields`.
   *
   * **`null` until somebody ticks or types**, which is what makes an
   * untouched panel send nothing at all: the server then writes the header it
   * has always written, which is what every certificate on file carries.
   */
  const [header, setHeader] = useState<CoaHeaderConfig | null>(null);
  /*
   * Three facts per parameter since 2026-10-16, where there was one string.
   *
   * `v` is the reading — or the **lowest** piece on a characteristic observed
   * as a range, with `vmax` the highest. `na` is *not applicable*, which is an
   * answer somebody gives rather than a box left alone: Aglo's own preform
   * certificate carries three of them, and a blank could not say it.
   */
  const [values, setValues] = useState<Record<number, Answer>>({});
  const row = (id: number) => values[id] ?? {};
  const setRow = (id: number, patch: Answer) =>
    setValues((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), ...patch } }));
  /**
   * How a measured characteristic was answered.
   *
   * Explicit rather than inferred from which boxes are filled, because a
   * blank *highest* cannot tell a deliberate average from a forgotten one —
   * and the server's guard, which refuses a half-filled range, is worth
   * keeping. It defaults to what the specification promises, so a row nobody
   * touches behaves exactly as it did.
   */
  const modeOf = (p: { id?: number; ranged?: number }) =>
    row(p.id!).mode ?? (p.ranged ? 'range' : 'value');
  const queryClient = useQueryClient();

  // One query, two sources, one shape — see `goodsIn` above.
  const source = goodsIn ? `/api/work-orders/goods-in/${id}` : `/api/work-orders/${id}`;
  const { data: full, isLoading } = useQuery({
    queryKey: goodsIn ? ['goods-in', String(id)] : ['work-order', String(id)],
    queryFn: () => api.get<WorkOrder>(source),
  });
  const job = full;
  /*
   * **The inspection being corrected**, where that is what this is —
   * `/work-orders/:id/qc/:checkId` (2026-10-24, the client, with a draft
   * certificate in front of them: *"i want to change the results of the
   * tests"*). It is the same page and the same rules: a correction is this
   * list of readings written again, so a second screen for it would be two
   * forms that could come to disagree about what an answer means.
   */
  const editing: QcCheck | undefined = checkId
    ? (full?.qc?.checks ?? []).find((c) => c.id === Number(checkId))
    // Reached by the certificate rather than by the inspection: the readings
    // being corrected are the ones the document prints.
    : coaBatchId
      ? printedCheck((full?.batches ?? []).find((b) => b.id === coaBatchId))
      : undefined;
  // The lot in play: the one being inspected, or — on a correction — the one
  // the stored check already names, which nothing here may change.
  const batch = (full?.batches ?? []).find((b) => b.id === (editing ? editing.batch_id : batchId));
  /*
   * **The certificate this page also edits**, where the lot carries one.
   *
   * Until 2026-11-15 the readings were here and the certificate's own fields
   * — its date, who approved it, which header cells print, the details a
   * particular buyer asked for — were in a dialog on the COA register, so
   * correcting a document meant two screens and a sentence telling you to go
   * to the other one. They are one page now, and the dialog is gone.
   *
   * Everything written here is the **group's**: `PUT /batches/:id/coa`
   * resolves the rest by number, so a certificate over ten lots is corrected
   * once. The readings are not — they belong to one lot's inspection, which
   * is what the note beside them says.
   */
  const cert = editing && batch?.coa_no ? batch : undefined;
  /*
   * An **issued** certificate's readings cannot move (`checkEditError`), and
   * the reason is that everything letting goods leave reads the number rather
   * than the reading behind it. So the page locks them and offers the one act
   * that unlocks them — which happens **in place** rather than by sending
   * somebody somewhere else, that round trip being the thing this change is
   * about. A draft certifies nothing, so a draft's readings are free.
   */
  const locked = !!cert && !!batch?.cleared;
  /*
   * What the certificate's header will say — the same list `buildCoaPdf`
   * draws from, so this page cannot promise a cell the document does not
   * print. Asked where there is a certificate to describe: **the job's own
   * preview** while one is being raised, and **the lot's** while one is being
   * corrected, which is the reading that carries what is already ticked and
   * typed on it.
   */
  const { data: headerData, isLoading: headerLoading } = useQuery({
    queryKey: cert ? ['coa-header', 'batch', String(cert.id)] : ['coa-header', 'wo', String(id)],
    queryFn: () => api.get<{ fields: CoaField[] }>(
      cert ? `/api/work-orders/batches/${cert.id}/coa-header` : `/api/work-orders/${id}/coa-header`
    ),
    enabled: !!certify || !!cert,
  });
  /*
   * The two cells that exist only once the press is made, shown as what it is
   * about to write rather than as an em-dash: the batch takes the number
   * typed above, and the certificate its date — its own number is drawn from
   * the series at the moment it is issued, which the hint says.
   *
   * Merged here rather than asked of the server per keystroke, and only while
   * raising one: a certificate being corrected has both facts already.
   */
  /*
   * A **delivery's** header rides the answer this page already has — the
   * goods-in endpoint returns it beside the facts — so there is no second
   * request and no second reading of one certificate's header to disagree
   * with the first.
   */
  const rawHeader = goodsIn
    ? (full as unknown as { header?: CoaField[] } | undefined)?.header
    : headerData?.fields;
  const headerFields = !(certify || goodsIn) ? rawHeader : rawHeader?.map((f) => {
    if (f.key === 'batch') {
      // The number typed above, or what the press will do with a blank — an
      // em-dash here would read as a certificate with no batch on it, which
      // is the one thing it cannot be.
      const v = coa.batch_number.trim() || '(next in the series)';
      return { ...f, derived: v, value: v };
    }
    if (f.key === 'certificate') {
      const v = `(drawn at issue)   ${coa.coa_date ? fmtDate(coa.coa_date) : ''}`.trim();
      return { ...f, derived: v, value: v };
    }
    return f;
  });

  /*
   * How many header cells the certificate actually prints, for the line the
   * folded panel states. Read off the live tick-list where somebody has
   * touched one and off the server's own answer otherwise, so the line says
   * what is about to be saved rather than what was loaded.
   */
  const printedCells = (headerFields ?? []).filter(
    (f) => (header ? !header.hidden.includes(f.key) : !f.hidden)
  ).length;
  /*
   * Folded on a correction and open while certifying — see the panel itself.
   * It is plain state rather than a URL filter: which part of a form is open
   * is a preference about this visit, not something to bookmark or send.
   */
  const [coaOpen, setCoaOpen] = useState(!!certify || !!goodsIn);

  const after = () => {
    queryClient.invalidateQueries({ queryKey: goodsIn ? ['goods-in'] : ['work-order', String(id)] });
    // The arrival leaves the Quality queue and joins the register.
    if (goodsIn) queryClient.invalidateQueries({ queryKey: ['coa-register'] });
  };
  const payload = () => ({
    ...head,
    ...(certify || goodsIn ? coa : {}),
    ...((certify || goodsIn) && header ? { header } : {}),
    batch_id: batch?.id ?? null,
    sample_size: head.sample_size === '' ? null : Number(head.sample_size),
    results: [
      ...(full?.qc?.params ?? []).map((p) => ({ ...p, custom: false, name: p.name, unit: p.unit, min: '', max: '' })),
      // A custom row with no name is a blank line somebody opened and did
      // not fill in, which the server refuses — so it is dropped here
      // rather than sent to produce a refusal about itself.
      ...custom.filter((c) => c.name.trim()).map((c) => ({ ...c, custom: true, ranged: 0 })),
    ].map((p) => {
      const r = row(p.id!);
      const mode = p.kind === 'boolean' ? 'value' : modeOf(p);
      const complied = !r.na && mode === 'complied';
      return {
        // Null for a custom check: it points at no parameter and carries
        // its own description instead.
        param_id: p.custom ? null : p.id,
        name: p.name,
        kind: p.kind,
        section: p.section ?? '',
        unit: p.unit ?? '',
        min_value: p.custom ? ((p as CustomCheck).min === '' ? null : Number((p as CustomCheck).min)) : null,
        max_value: p.custom ? ((p as CustomCheck).max === '' ? null : Number((p as CustomCheck).max)) : null,
        // Sent as its own fact: the server writes the row and records the
        // answer, where a blank is still dropped as never looked at.
        na: !!r.na,
        // Conforms, with no figure — a pass the inspector asserts rather
        // than one a reading decides.
        complied,
        mode,
        // The words, where words were written; blank leaves the default.
        observation: (r.said ?? '').trim(),
        // A visual check only counts once a verdict was actually given; "not
        // looked at" and "failed" must not collapse into each other.
        value: r.na || complied ? '' : p.kind === 'boolean' ? (r.v ? r.v === 'pass' : '') : r.v ?? '',
        value_max: r.na || complied || p.kind === 'boolean' || mode !== 'range' ? '' : r.vmax ?? '',
      };
    }),
  });
  /** What the certificate's own routes take, under the `batch_ids` contract. */
  const coaBody = () => ({
    date: coa.coa_date,
    approved_by: coa.approved_by,
    extra: coa.extra,
    ...(header ? { header } : {}),
  });
  const add = useMutation({
    /*
     * A correction is a PUT on the check itself rather than a fresh POST: the
     * reading moves and the inspection stays the one that happened, on its own
     * date, by whoever took it. Recording it again would date every other
     * reading on it to today.
     *
     * **Readings first, then the certificate**, and the order is the whole of
     * what makes two writes safe here: a refused reading — a half-filled
     * range, a row with nothing in it — leaves the certificate exactly as it
     * was, where the other way round would issue a document over figures that
     * never saved. A certificate write that fails after them leaves the
     * readings saved and the certificate untouched, which the next press
     * finishes.
     */
    mutationFn: async (opts?: { issue?: boolean }) => {
      // Locked readings are the server's refusal, not a state to send: an
      // issued certificate's figures cannot move until it is a draft again.
      if (!locked) {
        if (editing) await api.put(`/api/work-orders/qc-checks/${editing.id}`, payload());
        else if (goodsIn) await api.post(`/api/work-orders/goods-in/${id}/certify`, payload());
        else await api.post(`/api/work-orders/${id}/${certify ? 'certify' : 'qc-checks'}`, payload());
      }
      /*
       * One request for the certificate, whichever end of the correction this
       * is: `/coa/issue` takes the same fields, so there is no window where
       * the date has moved and the document is still a draft.
       */
      if (cert) {
        if (opts?.issue) await api.post(`/api/work-orders/batches/${cert.id}/coa/issue`, coaBody());
        else await api.put(`/api/work-orders/batches/${cert.id}/coa`, coaBody());
      }
    },
    /*
     * **Back where the correction came from.** The dialog this replaced
     * stayed open and cleared itself, which is right for a thing floating over
     * the page you came from; a page that silently emptied after Save would
     * read as one that had lost the reading. A certificate opened from the
     * register goes back to the register, and everything else to the job —
     * its Batches tab where a lot is in play, its Quality tab otherwise.
     */
    onSuccess: () => {
      setValues({});
      markSaved();
      after();
      if (cert) queryClient.invalidateQueries({ queryKey: ['coa-register'] });
      /*
       * **Back where the press came from.** A certificate opened from the
       * register goes back to the register, and one pressed on the Quality
       * queue (`?from=quality`) back to the queue — somebody certifying works
       * down a list, and landing on the job each time is a navigation back
       * per certificate. Everything else goes to the job: its Batches tab
       * where a lot is in play, its Quality tab otherwise.
       */
      // A delivery has no job to go back to, so it goes back to the queue it
      // was pressed on — which is also where the row has just left from.
      navigate(goodsIn || coaBatchId || params.get('from') === 'quality'
        ? '/quality?view=pending'
        : `/work-orders/${id}?tab=${certify || batch ? 'batches' : 'quality'}`);
    },
  });
  /*
   * The one act that unlocks an issued certificate's readings, **in place**.
   *
   * It is the same `withdraw` the register used to offer behind *Correct the
   * readings…*, which navigated away afterwards; here the page simply
   * unlocks, because the whole point of this screen is that correcting a
   * certificate does not mean going somewhere else. Nothing is lost by it and
   * the number is kept — what a draft loses is its clearance, which the
   * sentence beside the button says.
   */
  const withdraw = useMutation({
    mutationFn: () => api.post(`/api/work-orders/batches/${cert!.id}/coa/withdraw`, {}),
    onSuccess: () => {
      after();
      queryClient.invalidateQueries({ queryKey: ['coa-register'] });
    },
  });
  /*
   * **An inspection that failed is not a save that failed** (2026-11-15,
   * walking the process end to end). `/certify` opens the lot, records the
   * readings and *then* refuses the certificate when they do not pass — the
   * record of an inspection that really happened is kept, which is right —
   * and the page printed that 409 as a plain red error, so somebody who had
   * just filled in nineteen rows was told it had not worked. It had: pressing
   * again answered *"every shift booked on this job is already in a batch"*,
   * which is a dead end with no sentence explaining how it got there.
   *
   * The refusal carries the lot it wrote, so the page says what happened and
   * what is left to decide rather than reporting a failure.
   */
  const refusedBatch = add.error instanceof ApiError
    ? (add.error.data?.batch as { id: number; number: string } | undefined)
    : undefined;

  const removeCheck = useMutation({
    mutationFn: (checkId: number) => api.del(`/api/work-orders/qc-checks/${checkId}`),
    onSuccess: after,
  });

  /*
   * The same contract every form page in this app has, and the reason this is
   * worth being a page at all: a dialog cannot be navigated away from, so it
   * never had to answer the question. A page can — and a half-typed inspection
   * is exactly the thing somebody would be annoyed to lose to a stray click on
   * the sidebar.
   *
   * The readings are what counts as dirty; the inspection's own header fields
   * carry defaults and are not a change by themselves. **The certificate's
   * fields count too** where the page carries one — a date moved and a cell
   * unticked are exactly as easy to lose to a stray click as a reading, and
   * since 2026-11-15 they are on this page rather than in a dialog that could
   * not be navigated away from.
   */
  const { markSaved, prompt } = useUnsavedChanges(cert ? { values, coa, header } : values, {
    run: () => add.mutateAsync({}),
    can: Object.keys(values).length > 0 || !!cert,
    message: cert
      ? `The changes to ${cert.coa_no} have not been saved yet.`
      : editing
        ? 'These corrections to the inspection have not been saved yet.'
        : 'This inspection has not been recorded yet.',
  });

  /*
   * Custom checks, and the blocks everything is drawn in.
   *
   * `sectioned` follows the **specification**, not the custom rows: a product
   * nobody has sectioned draws the one flat list it always did, and the add
   * button under it has no block to name — the same fallback the certificate
   * takes, so the page and the document agree about what this product's
   * checks look like.
   */
  const [custom, setCustom] = useState<CustomCheck[]>([]);
  const [nextCustom, setNextCustom] = useState(-1);
  const addCustom = (section: string) => {
    setCustom((prev) => [...prev, {
      id: nextCustom, name: '', section, kind: 'boolean', unit: '', min: '', max: '',
    }]);
    setNextCustom((n) => n - 1);
  };
  const patchCustom = (id: number, patch: Partial<CustomCheck>) =>
    setCustom((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  const dropCustom = (id: number) => {
    setCustom((prev) => prev.filter((c) => c.id !== id));
    setValues((prev) => { const next = { ...prev }; delete next[id]; return next; });
  };

  /*
   * Fill the form in from the inspection being corrected.
   *
   * An effect rather than an initial state, because the job arrives after the
   * first render — the rule `useDefaultOnce` states about every other default
   * read off something fetched. It runs **once per check** (`filled` latches
   * on the id), so a figure typed over is never overwritten by a refetch, and
   * switching to a different check still fills in.
   *
   * A result that points at **no parameter** comes back as a custom row,
   * carrying the name, section, unit and tolerance that were copied onto it —
   * which covers both a check added on the spot and a parameter since deleted
   * from the specification, and is what `qc_results.param_id` being nullable
   * is for. Negative ids keep those rows out of the way of real parameter
   * ids, exactly as a freshly added one does.
   */
  const [filled, setFilled] = useState(0);
  useEffect(() => {
    if (!editing || filled === editing.id) return;
    setFilled(editing.id);
    setHead({
      date: editing.date,
      shift: editing.shift ?? '',
      sample_size: editing.sample_size === null ? '' : String(editing.sample_size),
      inspector: editing.inspector ?? '',
      notes: editing.notes ?? '',
    });
    const answers: Record<number, Answer> = {};
    const added: CustomCheck[] = [];
    let next = -1;
    for (const r of editing.results) {
      const key = r.param_id ?? next--;
      if (r.param_id === null) {
        added.push({
          id: key,
          name: r.name,
          section: r.section ?? '',
          kind: r.kind,
          unit: r.unit ?? '',
          min: r.min_value === null ? '' : String(r.min_value),
          max: r.max_value === null ? '' : String(r.max_value),
        });
      }
      answers[key] = {
        na: !!r.na,
        // Which of the three answers this row was given. N/A rides beside it
        // rather than being a fourth mode, exactly as the form sends it.
        mode: r.complied ? 'complied' : r.ranged ? 'range' : 'value',
        said: r.observation ?? '',
        v: r.na || r.complied || r.value === null
          ? ''
          : r.kind === 'boolean' ? (r.value === 1 ? 'pass' : 'fail') : String(r.value),
        vmax: r.value_max === null || r.value_max === undefined ? '' : String(r.value_max),
      };
    }
    setValues(answers);
    setCustom(added);
    setNextCustom(next);
  }, [editing, filled]);

  /*
   * And the certificate's own fields, on the same latch and for the same
   * reason: the lot arrives with the page's second query, so this fills in
   * once per lot rather than on every refetch, and a date typed over is never
   * put back. The header panel seeds itself from the fields it is handed, so
   * there is nothing to copy here — what is ticked and what was typed over
   * the record both ride on that reading.
   */
  const [coaFilled, setCoaFilled] = useState(0);
  /*
   * **Nothing is saved before the certificate has been read**, which the
   * render caught rather than the type-checker: the fields above fill in from
   * the lot when the page's own query lands, so a press in the moment before
   * that would send the empty state they start in — and `applyCoaFields`
   * treats a blank approver as a real answer, so it would wipe the signatory
   * off a live certificate. The press is simply not offered until the panel
   * holds what the document says.
   */
  const coaReady = !cert || coaFilled === cert.id;
  useEffect(() => {
    if (!cert || coaFilled === cert.id) return;
    setCoaFilled(cert.id);
    setCoa({
      coa_date: cert.coa_date || today(),
      approved_by: cert.coa_approved_by ?? '',
      // A lot's number is fixed once it is on paper (`renameError`), so this
      // is never asked again — it is the one field of the certify panel that
      // does not come back when a certificate is corrected.
      batch_number: '',
      extra: cert.coa_extra ?? [],
    });
  }, [cert, coaFilled]);

  const specParams = full?.qc?.params ?? [];
  const checks = full?.qc?.checks ?? [];
  /*
   * Whether an inspection's readings can still be corrected — the client's
   * half of `checkEditError`, so the page does not draw a button that only
   * ever produces a refusal. The server is what refuses; this only decides
   * what is offered. An in-process check names no lot and is always free.
   */
  const correctable = (c: QcCheck) =>
    c.batch_id === null || !(full?.batches ?? []).find((b) => b.id === c.batch_id)?.cleared;
  const sectioned = specParams.some((p) => !!p.section);
  /** What each block draws: its specified checks, then the ones added to it. */
  const blocks = (sectioned ? SECTIONS : [{ key: '', label: 'Checks', adj: '' }])
    .map((b) => ({
      ...b,
      checks: [
        ...specParams
          .filter((p) => (sectioned ? (p.section ?? '') === b.key : true))
          .map((p) => ({ ...p, custom: false as const, min: '', max: '' })),
        ...custom.filter((c) => (sectioned ? c.section === b.key : true))
          .map((c) => ({
            ...c, custom: true as const, ranged: 0,
            min_value: c.min === '' ? null : Number(c.min),
            max_value: c.max === '' ? null : Number(c.max),
          })),
      ],
    }))
    // A block with nothing specified and nothing added is not drawn — a
    // heading over an empty list is a heading people stop reading.
    .filter((b) => b.checks.length > 0 || b.key !== '');
  const summary = full?.qc?.summary;
  const specOwner = full?.qc?.spec_owner;

  /**
   * Whether a row has actually been answered, by the server's own reading of
   * one: a reading, both ends of a range, *Complied*, or N/A. A boolean row
   * carrying only wording is **not** an answer — the words replace what the
   * certificate prints and never the verdict — and half a range is refused,
   * so the count a person reads before pressing Record is the count the save
   * will agree with.
   */
  const answered = (p: { id?: number; kind: string; ranged?: number }) => {
    const r = row(p.id!);
    if (r.na) return true;
    if (p.kind === 'boolean') return !!r.v;
    const m = modeOf(p);
    if (m === 'complied') return true;
    if (m === 'range') return !!r.v && !!r.vmax;
    return !!r.v;
  };

  const tolerance = (p: { min_value: number | null; max_value: number | null; unit: string }) => {
    if (p.min_value === null && p.max_value === null) return '—';
    const unit = p.unit ? ` ${p.unit}` : '';
    if (p.min_value === null) return `up to ${p.max_value}${unit}`;
    if (p.max_value === null) return `${p.min_value}${unit} and above`;
    return `${p.min_value} – ${p.max_value}${unit}`;
  };

  const verdict = (ok: boolean | null) =>
    ok === null
      ? <span className="text-slate-300">—</span>
      : ok
        ? <span className="font-semibold text-green-700">pass</span>
        : <span className="font-semibold text-red-600">fail</span>;

  if (isLoading) return <p className="text-sm text-slate-500">Loading…</p>;
  if (!job) return <p className="text-sm text-slate-500">Work order not found.</p>;

  const title = goodsIn
    // Named for the delivery, which has no job number of its own: the
    // purchase it arrived on is what identifies it.
    ? `Certify on arrival — ${job.number}`
    : certify
    ? `Certify — ${job.number}`
    // Named for the document where there is one: this page is the
    // certificate's, and the readings on it are one of the things it carries.
    : cert
      ? `Certificate ${cert.coa_no}`
      : editing
        ? `Correct inspection — ${batch ? batch.number : job.number}`
        : batch ? `Final check — ${batch.number}` : `Quality check — ${job.number}`;

  /*
   * Every row of this page, so the bar at the foot can say how many of them
   * have been answered — the one question somebody has after nineteen rows,
   * and one no amount of scrolling back answers reliably.
   */
  const allChecks = blocks.flatMap((b) => b.checks);
  const done = allChecks.filter(answered).length;

  return (
    /*
     * Capped like every other form in this app (2026-10-31, the client:
     * *"Make it more user friendly"*). Uncapped it ran the full 1432 of the
     * card, which on their own nineteen-row preform specification put **658px
     * under *Characteristic* for a 281px name** and squeezed the three
     * controls that are actually typed into to 364 — 585px of white sitting
     * between a question and its answer, nineteen times down the page. This
     * is a form rather than a book, and `max-w-7xl` is what the five document
     * forms already use.
     */
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={title}
        subtitle={
          <>
            {job.product_name || job.description}
            {job.customer_name ? ` · ${job.customer_name}` : ''}
            {job.order_number ? <> · <Link to={`/orders/${job.order_id}`} className="hover:underline">{job.order_number}</Link></> : null}
          </>
        }
        actions={
          <Button
            variant="secondary"
            onClick={() => navigate(goodsIn ? '/quality?view=pending' : `/work-orders/${id}`)}
          >
            {goodsIn ? 'Back to the queue' : 'Back to job'}
          </Button>
        }
      />
      <Card title={certify || goodsIn
        ? 'Inspection and certificate'
        // Named for what is in it: on a certificate's page the card holds the
        // document as well as the readings, and *Correct the readings* under a
        // panel of certificate fields would describe half of it.
        : cert ? 'The certificate, and the readings it prints'
          : editing ? 'Correct the readings' : 'Inspection'}>
      {summary && !summary.has_spec ? (
        <EmptyState message="No quality checks are defined for this product. Set them under Products → QC, then come back." />
      ) : (
        <>
          {/*
            * Whose tolerances this job is being judged against. It is on screen
            * rather than assumed because the same part is genuinely measured to
            * different tolerances for different buyers — reading a figure
            * without knowing which spec it was judged by is how a batch gets
            * passed against somebody else's.
            */}
          <p className="mb-3 text-xs text-slate-500">
            {specOwner === 'customer'
              ? <>Inspected against <b>{full?.customer_name}</b>&rsquo;s own specification.</>
              : <>Inspected against the product&rsquo;s default specification.</>}
          </p>

          {/*
            What a correction is, said before the readings rather than left to
            be worked out from the title: the inspection keeps its own date and
            inspector, because that is when it happened and who took it.

            It no longer sends anybody to the COA page for the rest of it
            (2026-11-15) — the certificate is on this page now, and a sentence
            naming another screen was the shape of the complaint.
          */}
          {editing && (
            <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Correcting the inspection of <b>{fmtDate(editing.date)}</b>
              {editing.shift ? ` · ${editing.shift}` : ''}
              {editing.inspector ? ` · ${editing.inspector}` : ''} — the same inspection put right, not a
              second one.
              {/*
                The issued case is deliberately not named here: the panel over
                the readings says it where it can be acted on, beside the
                button that undoes it, and a sentence saying it twice is one
                people stop reading.
              */}
              {cert && batch?.coa_draft && (
                <> <b>{cert.coa_no}</b> prints these readings — <b>Save &amp; issue</b> puts it back out
                  under the same number.</>
              )}
            </p>
          )}

          {!!summary && summary.checks > 0 && (
            <div className="mb-3 flex flex-wrap gap-4 text-sm">
              <span>Inspections <strong className="tabular-nums">{summary.checks}</strong></span>
              <span className="text-green-700">Passed <strong className="tabular-nums">{summary.passed}</strong></span>
              <span className={summary.failed ? 'text-red-600' : 'text-slate-400'}>
                Failed <strong className="tabular-nums">{summary.failed}</strong>
              </span>
              <span>Last {verdict(summary.last_result)}</span>
            </div>
          )}

          <div className="rounded-lg border border-slate-200 p-3">
            <div className="mb-2 grid grid-cols-2 gap-2 md:grid-cols-4">
              <Field label="Date">
                <Input type="date" value={head.date} onChange={(e) => setHead({ ...head, date: e.target.value })} />
              </Field>
              <Field label="Shift">
                <Input value={head.shift} onChange={(e) => setHead({ ...head, shift: e.target.value })} placeholder="A" />
              </Field>
              <Field label="Pieces checked">
                <Input
                  type="number"
                  value={head.sample_size}
                  onChange={(e) => setHead({ ...head, sample_size: e.target.value })}
                  placeholder="5"
                />
              </Field>
              <Field label="Inspector">
                <Input value={head.inspector} onChange={(e) => setHead({ ...head, inspector: e.target.value })} />
              </Field>
            </div>

            {/*
              The certificate, whole: the two fields an inspection does not
              have, every header cell with its tick, and the details this buyer
              asked for.

              Drawn while **raising** one and while **correcting** one alike
              (2026-11-15) — the fields are the same fields and the panel is
              the same panel, so a second copy of it on the COA register was
              two controls over one fact waiting to disagree. What differs is
              the batch number, which is asked once: a lot's number is fixed
              the moment it is on paper.

              **Folded on a correction**, and that is the whole of what the
              client meant by this page (2026-11-15, over a certificate whose
              readings began below the fold: *"make it better and user
              friendly"*). The panel is nineteen controls deep — two fields,
              thirteen header cells and the extra details — and on a
              correction every one of them is already right: somebody came to
              put a reading straight. Closed it is a line stating what the
              certificate says, which is the fact worth having on screen while
              typing into the table under it; open it is exactly what it was.
              Certifying opens it, there being nothing on it yet to state.
            */}
            {(certify || goodsIn || cert) && (
              <div className="mb-3 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
                {cert && (
                  <button
                    type="button"
                    onClick={() => setCoaOpen((o) => !o)}
                    className="flex w-full items-center gap-2 text-left"
                  >
                    <Icon
                      name="chevron-right"
                      className={`h-4 w-4 shrink-0 text-slate-400 transition-transform${coaOpen ? ' rotate-90' : ''}`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-semibold uppercase tracking-wide text-slate-500">
                        What the certificate says
                      </span>
                      {/*
                        The three facts somebody correcting a reading would
                        want in front of them, and the count of what the
                        header prints — so a cell ticked off is visible
                        without opening the panel to look for it.
                      */}
                      <span className="block truncate text-sm text-slate-700">
                        {coa.coa_date ? fmtDate(coa.coa_date) : 'no date'}
                        {' · '}{coa.approved_by || 'nobody named'}
                        {' · '}{printedCells} of {(headerFields ?? []).length} header cells printed
                        {coa.extra.length ? ` · ${coa.extra.length} extra` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-brand-600">{coaOpen ? 'Hide' : 'Change'}</span>
                  </button>
                )}
                {coaOpen && (
                  <>
                {certify && (
                  <p className="mb-2 text-xs text-slate-500">
                    This opens a batch covering everything this job has made and not yet certified,
                    records the inspection against it, and issues the certificate. The batch is dated
                    by the last shift in it.
                  </p>
                )}
                {goodsIn && (
                  <p className="mb-2 max-w-3xl text-xs text-slate-500">
                    This opens a lot covering the whole delivery, records the inspection against it,
                    and issues the certificate. The lot is dated by the day the goods arrived — type
                    the supplier&rsquo;s own batch number if their paper carries one.
                  </p>
                )}
                <div className={`${FIELD_GRID}${cert ? ' mt-3' : ''}`}>
                  {(certify || goodsIn) && (
                    <Field label="Batch number">
                      <Input
                        value={coa.batch_number}
                        placeholder="next in the series"
                        onChange={(e) => setCoa({ ...coa, batch_number: e.target.value })}
                      />
                    </Field>
                  )}
                  <Field label="Certificate date">
                    <Input type="date" value={coa.coa_date} onChange={(e) => setCoa({ ...coa, coa_date: e.target.value })} />
                  </Field>
                  <Field label="Approved by">
                    <Input
                      value={coa.approved_by}
                      onChange={(e) => setCoa({ ...coa, approved_by: e.target.value })}
                      placeholder="Who signs it off"
                    />
                  </Field>
                </div>
                {/*
                  Every cell of the header, with a tick on each — the whole of
                  what the certificate says about itself. The buyer's own
                  reference lives in there rather than beside the three boxes
                  above: it is a header cell like the rest, and two controls
                  over one fact is how the two come to disagree.
                */}
                <div className="mt-3 border-t border-slate-200 pt-3">
                  <CoaHeaderFields
                    fields={headerFields}
                    config={header}
                    loading={goodsIn ? isLoading : headerLoading}
                    onChange={setHeader}
                  />
                </div>
                <div className="mt-3 border-t border-slate-200 pt-3">
                  <CoaExtraFields rows={coa.extra} onChange={(extra) => setCoa({ ...coa, extra })} />
                </div>
                {/*
                  Said where it can be acted on rather than over the panel:
                  which batches a certificate covers is not something this
                  page changes, and a certificate over a different set is a
                  different certificate.
                */}
                {cert && (
                  <p className="mt-3 text-xs text-slate-400">
                    This reaches every batch {cert.coa_no} covers. The readings below are {batch!.number}&rsquo;s own.
                  </p>
                )}
                  </>
                )}
              </div>
            )}

            {/*
              Fixed widths rather than content-sized, so the slack is shared
              out rather than dumped on the name column and a long
              characteristic wraps instead of pushing the answer further
              right. The three add to 100%: the name takes what it needs, the
              tolerance is short on almost every row, and what is left goes to
              the cells somebody types into.
            */}
            {/*
              **Settled while the certificate is issued**, and unlocked in
              place rather than somewhere else (2026-11-15).

              `checkEditError` refuses these readings until the document is a
              draft again, so a page that offered boxes here would be offering
              what the save refuses — the trap this codebase keeps naming. A
              `fieldset` is what locks them: one attribute over a hundred-odd
              controls, where a `disabled` threaded through every row is one
              somebody adds a row without.
            */}
            {locked && (
              <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                <span>
                  These readings are what <b>{cert!.coa_no}</b> certifies, so they are settled while it
                  stands. Withdrawing it keeps the number and everything on it, and certifies nothing
                  until you issue it again — nothing of it can be dispatched meanwhile.
                </span>
                <Button
                  variant="secondary"
                  className="ml-auto shrink-0"
                  disabled={withdraw.isPending}
                  onClick={() => withdraw.mutate()}
                >
                  {withdraw.isPending ? 'Withdrawing…' : 'Withdraw to a draft'}
                </Button>
                <ErrorText error={withdraw.error} />
              </div>
            )}
            <fieldset disabled={locked} className={`m-0 min-w-0 border-0 p-0${locked ? ' opacity-60' : ''}`}>
            <table className="w-full table-fixed text-sm">
              <thead>
                <tr className={TH_CLASS}>
                  <th className="w-[40%] pb-1 pr-2">Characteristic</th>
                  <th className="w-[18%] pb-1 pr-2">Should be</th>
                  <th className="pb-1">Measured</th>
                </tr>
              </thead>
              <tbody>
                {blocks.map((b) => (
                  <Fragment key={b.key}>
                    {/*
                      A heading per block, drawn only where the specification
                      says which block a characteristic belongs in — the same
                      fallback the certificate takes, so a product nobody has
                      sectioned is the one flat list it always was.
                    */}
                    {sectioned && (
                      <tr>
                        <td colSpan={3} className="pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-brand-700">
                          {b.label}
                        </td>
                      </tr>
                    )}
                    {b.checks.map((p) => (
                  <tr key={p.id} className="border-b border-slate-100 last:border-0">
                    {/*
                      A specified check states its name and its tolerance; a
                      custom one is typed here, which is the only part of the
                      row that differs. Everything to the right of it — the
                      three answers, the wording and N/A — is the same control
                      for both, because a check nobody specified is still a
                      check and is judged by the same rule.
                    */}
                    <td className="py-1.5 pr-2">
                      {p.custom ? (
                        <div className="flex items-center gap-1">
                          <Input
                            className="w-full"
                            value={p.name}
                            onChange={(e) => patchCustom(p.id, { name: e.target.value })}
                            placeholder="What was checked"
                          />
                          <button
                            type="button"
                            onClick={() => dropCustom(p.id)}
                            className="shrink-0 px-1 text-slate-300 hover:text-red-500"
                            title="Remove this check"
                          >✕</button>
                        </div>
                      ) : p.name}
                    </td>
                    <td className="py-1.5 pr-2 text-slate-500">
                      {p.custom ? (
                        /*
                          A custom check states its own kind and tolerance,
                          which is four controls in a cell sized for the words
                          *50 – 51 gm*. It wraps onto a second line rather
                          than running under the answer beside it — a row
                          somebody is composing may be two lines tall, where
                          the nineteen being read may not.
                        */
                        <div className="flex flex-wrap items-center gap-1">
                          <Select
                            className="w-28 shrink-0"
                            value={p.kind}
                            onChange={(e) => patchCustom(p.id, { kind: e.target.value })}
                          >
                            <option value="boolean">pass / fail</option>
                            <option value="numeric">measurement</option>
                          </Select>
                          {/* A tolerance is optional on a custom check, and
                              one left open is judged on the end it has — the
                              rule `resultOk` already applies to a specified
                              parameter with a one-sided window. */}
                          {p.kind === 'numeric' && (
                            <>
                              <Input
                                type="number" className="w-16 shrink-0" value={p.min ?? ''}
                                onChange={(e) => patchCustom(p.id, { min: e.target.value })}
                                placeholder="min"
                              />
                              <Input
                                type="number" className="w-16 shrink-0" value={p.max ?? ''}
                                onChange={(e) => patchCustom(p.id, { max: e.target.value })}
                                placeholder="max"
                              />
                              <Input
                                className="w-16 shrink-0" value={p.unit}
                                onChange={(e) => patchCustom(p.id, { unit: e.target.value })}
                                placeholder="unit"
                              />
                            </>
                          )}
                        </div>
                      ) : (
                        <>
                          {p.kind === 'boolean' ? 'pass' : tolerance(p)}
                          {p.kind !== 'boolean' && modeOf(p) === 'range' && (
                            <span className="ml-1 text-xs text-slate-400">· both ends</span>
                          )}
                        </>
                      )}
                    </td>
                    <td className="py-1.5">
                      <div className="flex items-center gap-1.5">
                        {p.kind === 'boolean' ? (
                          <>
                            {/*
                              Two buttons rather than a dropdown. On this
                              desk's own specification eleven of nineteen rows
                              are pass/fail, so a select cost two clicks and a
                              read apiece — and nineteen boxes all reading *not
                              checked* say nothing a glance can use. Pressed,
                              the answer is a colour down the column; pressing
                              it again clears it, which is how a mis-click is
                              undone without a third control.
                            */}
                            <div className="flex shrink-0 gap-1">
                              {(['pass', 'fail'] as const).map((v) => (
                                <button
                                  key={v}
                                  type="button"
                                  disabled={!!row(p.id!).na}
                                  onClick={() => setRow(p.id!, { v: row(p.id!).v === v ? '' : v })}
                                  className={`w-16 rounded-md border px-2 py-1 text-xs font-medium capitalize transition-colors disabled:opacity-40 ${
                                    row(p.id!).v === v
                                      ? v === 'pass'
                                        ? 'border-green-500 bg-green-50 text-green-700'
                                        : 'border-red-500 bg-red-50 text-red-700'
                                      : 'border-slate-200 text-slate-400 hover:border-slate-300 hover:text-slate-600'
                                  }`}
                                >
                                  {v}
                                </button>
                              ))}
                            </div>
                            {/*
                              The words, where words are what gets written.
                              Aglo's own fitment block reads *Ok* and *No
                              leakage found* rather than Pass, Pass — so this
                              replaces the **wording** on the certificate and
                              never the verdict, which the select beside it
                              still decides. Blank prints what it always did.
                            */}
                            <Input
                              className="w-44 shrink-0"
                              disabled={!!row(p.id!).na}
                              value={row(p.id!).said ?? ''}
                              onChange={(e) => setRow(p.id!, { said: e.target.value })}
                              placeholder={row(p.id!).v === 'fail' ? 'Fail' : 'Pass'}
                              title="What the certificate should say — leave blank for Pass or Fail"
                            />
                          </>
                        ) : (
                          <>
                            {/*
                              Which of the three answers this is. A
                              specification can only say what is *usually*
                              given, so the choice sits on the reading: a run
                              measured piece by piece carries a range, one
                              averaged carries a figure, and one checked with
                              a gauge rather than measured carries Complied.
                            */}
                            <Select
                              className="w-40 shrink-0"
                              disabled={!!row(p.id!).na}
                              value={modeOf(p)}
                              onChange={(e) => setRow(p.id!, { mode: e.target.value as Answer['mode'] })}
                            >
                              <option value="range">lowest–highest</option>
                              <option value="value">single value</option>
                              <option value="complied">complied</option>
                            </Select>
                            {modeOf(p) === 'complied' ? (
                              <Input
                                className="w-44 shrink-0"
                                disabled={!!row(p.id!).na}
                                value={row(p.id!).said ?? ''}
                                onChange={(e) => setRow(p.id!, { said: e.target.value })}
                                placeholder="Complied"
                                title="What the certificate should say — leave blank for Complied"
                              />
                            ) : (
                              <>
                                <Input
                                  type="number"
                                  className={`shrink-0 ${modeOf(p) === 'range' ? 'w-28' : 'w-36'}`}
                                  disabled={!!row(p.id!).na}
                                  value={row(p.id!).v ?? ''}
                                  onChange={(e) => setRow(p.id!, { v: e.target.value })}
                                  placeholder={modeOf(p) === 'range' ? 'lowest' : p.unit || 'value'}
                                />
                                {/* Observed across the batch: the highest piece
                                    beside the lowest, and the verdict is taken on
                                    both ends. */}
                                {modeOf(p) === 'range' && (
                                  <>
                                    <span className="text-xs text-slate-300">–</span>
                                    <Input
                                      type="number"
                                      className="w-28 shrink-0"
                                      disabled={!!row(p.id!).na}
                                      value={row(p.id!).vmax ?? ''}
                                      onChange={(e) => setRow(p.id!, { vmax: e.target.value })}
                                      placeholder="highest"
                                    />
                                  </>
                                )}
                              </>
                            )}
                          </>
                        )}
                        {/* Not applicable: a recorded answer, so it is a tick
                            rather than the absence of one. */}
                        <label
                          className="ml-auto flex shrink-0 items-center gap-1 text-xs text-slate-500"
                          title="Not applicable to this product — recorded as an answer, and neither a pass nor a failure"
                        >
                          <input
                            type="checkbox"
                            checked={!!row(p.id!).na}
                            onChange={(e) => setRow(p.id!, { na: e.target.checked })}
                          />
                          N/A
                        </label>
                      </div>
                    </td>
                  </tr>
                    ))}
                    {/*
                      A check nobody specified, added to this block. It is one
                      inspection's own row rather than an edit to the product's
                      specification: `qc_results.param_id` is nullable, so the
                      result simply points at no parameter and carries its own
                      name, kind, section and tolerance — which is why nothing
                      downstream has to be told about it.
                    */}
                    <tr>
                      <td colSpan={3} className="py-1.5">
                        <button
                          type="button"
                          onClick={() => addCustom(b.key)}
                          className="text-xs font-medium text-brand-700 hover:underline"
                        >
                          + Add a{b.adj ? ` ${b.adj}` : ''} check
                        </button>
                      </td>
                    </tr>
                  </Fragment>
                ))}
              </tbody>
            </table>
            </fieldset>

            <p className="mt-2 text-xs text-slate-400">
              A row left blank was not checked — recorded as unmeasured, never as a failure.
              <span className="font-medium"> Complied</span> is a pass with no figure behind it;
              <span className="font-medium"> N/A</span> says the characteristic does not apply here. Anything
              typed beside an answer is what the certificate prints in place of the usual word.
            </p>
          </div>

          {/*
            The Record button, where it can be pressed from.
            Nineteen rows is 1,461px of page against a 1,000px window, so the
            one button this form has was one somebody had to scroll to find
            — and nothing said whether a row had been missed on the way down.
            The bar answers both, in the shape the planning grid's own sticky
            bar already has.
          */}
          <div className="sticky bottom-4 z-20 mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white/95 px-4 py-3 shadow-lg backdrop-blur">
            <span className="text-sm font-medium text-slate-700">
              <span className="tabular-nums">{done}</span> of{' '}
              <span className="tabular-nums">{allChecks.length}</span> answered
            </span>
            {done < allChecks.length && (
              <span className="text-xs text-slate-400">
                {allChecks.length - done} not checked — that is recorded as unmeasured
              </span>
            )}
            {refusedBatch ? (
              <span className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Recorded, and <b>not</b> certified: {add.error?.message} Decide what happens to batch{' '}
                <b>{refusedBatch.number}</b> — rework it and inspect again, or scrap it —{' '}
                <Link to={`/work-orders/${id}?tab=batches`} className="font-medium underline">
                  on the job&rsquo;s Certificates tab
                </Link>.
              </span>
            ) : (
              <ErrorText error={add.error} />
            )}
            {/*
              One press for the whole document, and on a **draft** the ordinary
              end of a correction is putting it back out — so *Save & issue* is
              the primary and *Save as draft* sits beside it for a correction
              somebody has not finished. An issued certificate offers neither:
              its readings are settled, and what is left to save is the panel
              above, which the server allows without withdrawing anything.
            */}
            {cert && batch?.coa_draft && (
              <Button
                variant="secondary"
                className="ml-auto shrink-0 whitespace-nowrap"
                onClick={() => add.mutate({})}
                disabled={add.isPending || !coaReady || !coa.coa_date}
              >
                {add.isPending ? 'Saving…' : 'Save as draft'}
              </Button>
            )}
            <Button
              className={`shrink-0 whitespace-nowrap${cert && batch?.coa_draft ? '' : ' ml-auto'}`}
              onClick={() => add.mutate({ issue: !!(cert && batch?.coa_draft) })}
              disabled={add.isPending || !coaReady || (!!cert && !coa.coa_date)}
              title={cert && batch?.coa_draft
                ? `Save these corrections and issue ${cert.coa_no} again — the same certificate, the same number`
                : undefined}
            >
              {add.isPending
                ? 'Saving…'
                : cert
                  ? batch?.coa_draft ? 'Save & issue' : `Save ${cert.coa_no}`
                  : editing ? 'Save corrections' : 'Record inspection'}
            </Button>
          </div>

          {checks.length > 0 && (
            <div className="mt-4">
              <div className="mb-1 text-xs font-semibold uppercase text-slate-500">Previous inspections</div>
              <table className="w-full text-sm">
                <thead>
                  <tr className={TH_CLASS}>
                    <th className="pb-1 pr-2">Date</th>
                    <th className="pb-1 pr-2">Shift</th>
                    <th className="pb-1 pr-2">Result</th>
                    <th className="pb-1 pr-2">Readings</th>
                    <th className="pb-1" />
                  </tr>
                </thead>
                <tbody>
                  {[...checks].reverse().filter((c) => c.id !== editing?.id).map((c) => (
                    <tr key={c.id} className="border-b border-slate-100 align-top last:border-0">
                      <td className="whitespace-nowrap py-1.5 pr-2">{fmtDate(c.date)}</td>
                      <td className="py-1.5 pr-2 text-slate-500">{c.shift || '—'}</td>
                      <td className="py-1.5 pr-2">
                        {verdict(c.passed)}
                        {c.failed_count > 0 && (
                          <span className="ml-1 text-xs text-red-600">({c.failed_count})</span>
                        )}
                      </td>
                      <td className="py-1.5 pr-2">
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                          {c.results.map((r) => (
                            <span key={r.id} className={r.ok === false ? 'text-red-600' : 'text-slate-500'}>
                              {r.name}{' '}
                              <b>
                                {r.kind === 'boolean' ? (r.value === 1 ? 'pass' : 'fail') : r.value}
                                {r.kind === 'numeric' && r.unit ? ` ${r.unit}` : ''}
                              </b>
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="whitespace-nowrap py-1.5 text-right">
                        {/*
                          Correct a figure rather than record the whole
                          inspection again, which on a long specification is
                          the difference between one box and nineteen.
                        */}
                        {correctable(c) && (
                          <button
                            onClick={() => navigate(`/work-orders/${id}/qc/${c.id}`)}
                            className="px-1 text-xs text-slate-400 hover:text-brand-700"
                            title="Correct these readings"
                          >Edit</button>
                        )}
                        <button
                          onClick={() => { if (confirm('Delete this inspection?')) removeCheck.mutate(c.id); }}
                          className="px-1 text-slate-400 hover:text-red-600"
                          title="Delete"
                        >✕</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-xs text-slate-400">
                Each reading keeps the tolerance it was judged against, so changing the specification later
                does not re-judge what has already been inspected.
              </p>
            </div>
          )}
        </>
      )}
      </Card>
      {prompt}
    </div>
  );
}
