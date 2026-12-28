import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useColourNames } from '../lib/useColourNames';
import type { Order, OrderItem, TaxType, ColumnConfig } from '../types';
import { Button, Input, Textarea, Select, Field, PageHeader, ErrorText, Card, Tabs, SettledDocumentType, FIELD_GRID, NOTES_ROWS } from '../components/ui';
import { PdfLink } from '../components/PdfLink';
import CompanySelect from '../components/CompanySelect';
import {
  CustomerSelect, DocNumber, IncoTermsInput, PaymentTermsInput, ContainersInput, HeaderCharges, DeskPersonInput,
  DocumentDiscount,
} from '../components/DocFields';
import DispatchTab from '../components/DispatchTab';
import LineItemsEditor from '../components/LineItemsEditor';
import ColumnsControl, { newColumnConfig, hasColumnPrefs, orderColumns, ORDER_FORCED } from '../components/ColumnsControl';
import FollowupButton from '../components/FollowupButton';
import { offeredStatuses, orderStatusLabel } from './Orders';
import { today, fmtMoney, fmtDate } from '../lib/format';
import { useUnsavedChanges } from '../lib/useUnsavedChanges';
import HistoryCard from '../components/HistoryCard';
import ChecksStrip from '../components/ChecksStrip';
import PaymentsCard from '../components/PaymentsCard';
import ProformaLink from '../components/ProformaLink';
import { taxChoiceOf, taxPatchFor, newLineTaxPct } from '../lib/tax';
import { useCustomerBook } from '../lib/useCustomerBook';
import { useCan } from '../App';

interface Draft {
  number?: string;
  customer_id: number | '';
  /** Which group entity is selling. Fixed once the document is numbered. */
  company_id?: number;
  quotation_id: number | null;
  /**
   * Set only when booking from a proforma. Not a column on the order — the
   * server uses it to point that proforma's `order_id` at the new order.
   */
  pi_id?: number;
  date: string;
  is_export: number;
  /**
   * Whether a Certificate of Analysis is demanded before these goods may go.
   * Read on a domestic order only — an export one always needs one — but
   * **carried either way**, so flipping an order to domestic does not lose
   * what somebody set.
   */
  coa_required?: number;
  order_through: string;
  spoc: string;
  po_number: string;
  po_date: string;
  currency: string;
  tax_type: TaxType;
  payment_terms: string;
  freight: number;
  insurance: number;
  /** Carried from the proforma this order was booked from; see the form. */
  discount_pct: number;
  /** The same discount stated as money, which wins where it is stated. */
  discount_flat: number;
  inco_terms: string;
  container_count: string;
  advance_due: number;
  advance_amount: number;
  advance_received_date: string;
  destination: string;
  /** Export only: where the goods discharge. */
  port_of_discharge: string;
  transport: string;
  freight_terms: string;
  promised_date: string;
  scheduled_date: string;
  revised_date: string;
  actual_production_date: string;
  remarks: string;
  notes: string;
  column_config: ColumnConfig;
  items: OrderItem[];
}

const emptyDraft = (): Draft => ({
  customer_id: '', quotation_id: null, date: today(), is_export: 0, coa_required: 0,
  order_through: 'Phone', spoc: '', po_number: '', po_date: '',
  currency: 'INR', tax_type: 'igst', payment_terms: '', freight: 0, insurance: 0, discount_pct: 0, discount_flat: 0,
  inco_terms: '', container_count: '', advance_due: 0, advance_amount: 0, advance_received_date: '',
  destination: '', port_of_discharge: '', transport: '', freight_terms: '', promised_date: '', scheduled_date: '',
  revised_date: '', actual_production_date: '', remarks: '', notes: '', column_config: newColumnConfig(), items: [],
});

const ORDER_THROUGH = ['Phone', 'Email', 'WhatsApp', 'Meeting', 'Portal', 'Other'];

export default function OrderFormPage() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Only somebody who could have booked this order may attach its proforma.
  const can = useCan();
  const isNew = !id;
  const fromQuotation = search.get('from_quotation');
  // Booked from a proforma the buyer has confirmed. The prefill returns pi_id,
  // which travels in the payload so the server can link the two.
  const fromProforma = search.get('from_proforma');

  const customers = useCustomerBook();
  const { data: existing, error: loadError } = useQuery({
    queryKey: ['order', id],
    queryFn: () => api.get<Order>(`/api/orders/${id}`),
    enabled: !isNew,
  });

  const [draft, setDraft] = useState<Draft>(emptyDraft());
  const [prefilled, setPrefilled] = useState(false);
  const [prefillAdvance, setPrefillAdvance] = useState<Order['advance']>();
  const [tab, setTab] = useState<'details' | 'dispatch'>('details');

  useEffect(() => {
    if (existing) {
      const {
        id: _id, number: _n, status: _s, discount_amount: _da, subtotal: _st, tax_total: _tt, grand_total: _gt,
        customer_name: _cn, quotation_number: _qn, created_by_name: _cb,
        dispatched_value: _dv, pending_value: _pv, fully_dispatched: _fd, any_dispatched: _ad,
        proformas: _pf, invoices: _iv,
        ...rest
      } = existing;
      setDraft({
        ...(rest as unknown as Draft),
        number: existing.number,
        column_config: existing.column_config ?? {},
        items: existing.items ?? [],
      });
    }
  }, [existing]);

  useEffect(() => {
    const source = fromQuotation
      ? `from-quotation/${fromQuotation}`
      : fromProforma ? `from-proforma/${fromProforma}` : null;
    if (isNew && source && !prefilled) {
      api.get<Partial<Draft> & { advance?: Order['advance'] }>(`/api/orders/prefill/${source}`).then((p) => {
        // `advance` is not a draft field — there is nothing to store, and the
        // server derives it on every read once the order exists. Held aside so
        // it does not ride along in the save payload.
        const { advance, ...rest } = p;
        setPrefillAdvance(advance);
        setDraft((d) => ({
          ...d, ...rest,
          customer_id: (rest.customer_id as number) ?? d.customer_id,
          // Carry the source's columns forward only when it actually has some. A
          // document saved before these defaults existed carries a blank config,
          // and spreading that over the draft would quietly undo them.
          column_config: hasColumnPrefs(rest.column_config) ? rest.column_config : d.column_config,
        }));
        setPrefilled(true);
      });
    }
  }, [isNew, fromQuotation, fromProforma, prefilled]);

  /*
   * What the proforma behind this order has taken in. Derived on the server in
   * both directions: from the order once it exists, and from the proforma while
   * one is being booked from it — an advance paid before the order is raised
   * would otherwise read as zero on the very screen where it is created.
   */
  const banked = existing?.advance ?? prefillAdvance;
  /*
   * The typed boxes survive only on an order that already carries a figure in
   * them and has nothing recorded — the rule the quotation's Containers field
   * follows, so a number nobody can see cannot go on sitting in the total.
   * Every other order gets the derived figure and the card below.
   */
  const typedAdvance = !(banked?.amount_received ?? 0) && Number(draft.advance_amount) > 0;

  /*
   * The colours this customer has defined, offered on each goods line
   * (2026-12-28). Above the early returns below, the rules-of-hooks trap
   * `npm run lint` exists to catch. Empty until there is a customer, and
   * empty for a customer with none — which leaves the Colour box the plain
   * input it always was.
   */
  const colours = useColourNames(draft.customer_id);

  const { markSaved, pdf, prompt } = useUnsavedChanges(draft, {
    // Deferred, so the mutation declared just below is initialised by the
    // time the dialog can call it. Same condition as the page's Save button.
    run: () => save.mutateAsync(draft),
    can: !!draft.customer_id && draft.items.length > 0,
  });

  const save = useMutation({
    mutationFn: (d: Draft) => (isNew ? api.post<Order>('/api/orders', d) : api.put<Order>(`/api/orders/${id}`, d)),
    onSuccess: (o) => {
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['order', String(o.id)] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      if (isNew) navigate(`/orders/${o.id}`, { replace: true });
    },
  });

  const setStatus = useMutation({
    mutationFn: (status: string) => api.post<Order>(`/api/orders/${id}/status`, { status }),
    onSuccess: (o) => {
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.setQueryData(['order', String(o.id)], o);
    },
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/api/orders/${id}`),
    onSuccess: () => {
      // The document is gone; there is nothing left to warn about losing.
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      navigate('/orders');
    },
  });

  if (loadError) return <ErrorText error={loadError} />;
  if (!isNew && !existing) return <div className="text-slate-400">Loading…</div>;

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const onCustomerChange = (cid: number | '') => {
    const c = customers.find((x) => x.id === cid);
    setDraft((d) => ({
      ...d,
      customer_id: cid,
      ...(c
        ? {
            currency: c.currency,
            is_export: c.is_export ?? (c.country.trim().toLowerCase() !== 'india' ? 1 : 0),
            tax_type: (c.country.trim().toLowerCase() !== 'india' ? 'none' : d.tax_type === 'none' ? 'igst' : d.tax_type) as TaxType,
          }
        : {}),
    }));
  };

  // Which of the four the Tax picker is showing. Derived from the lines
  // rather than stored, so nothing can claim the concession over rates that
  // do not carry it — see lib/tax.ts.
  const taxChoice = taxChoiceOf(draft.tax_type, draft.items);

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={isNew ? 'New Sales Order' : existing!.number}
        subtitle={isNew ? (fromQuotation ? 'Booked from quotation — confirm the details' : undefined) : existing!.customer_name}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {!isNew && (
              <>
                <PdfLink
                  href={`/api/pdf/order/${id}`}
                  guard={pdf}
                  blocked={(existing!.checks ?? []).filter((f) => f.level === 'block').map((f) => f.message).join(' ') || undefined}
                >
                  <Button variant="secondary">📄 Order PDF</Button>
                </PdfLink>
                <FollowupButton docType="general" docId={Number(id)} customerId={existing!.customer_id} />
                {/* The invoice is what follows an order now. Raising a proforma
                    from here ran the chain backwards — the proforma comes
                    first and the order is booked from it — and would have made
                    a second proforma for an order that already has one. The
                    prefill endpoint stays: the invoice form borrows it. */}
                {/* Exports only: a domestic sale is invoiced in Tally (2026-09-16). */}
                {!!draft.is_export && (
                  <Button onClick={() => navigate(`/invoices/new?from_order=${id}`)}>→ Create Commercial Invoice</Button>
                )}
              </>
            )}
          </div>
        }
      />

      {/* Every field is mandatory bar SPOC and the PO number (2026-09-15),
          and the order has no approval to hold an unfinished one back — so
          the PDF is what waits, and the reasons sit here in the server's own
          words rather than behind a button that fails when pressed. The
          domestic quotation and proforma say it the same way since
          2026-09-25, which is why the strip is a component. */}
      {!isNew && <ChecksStrip checks={existing!.checks} />}
      {!isNew && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-slate-500">Status:</span>
          {offeredStatuses(existing!.status).map((s) => (
            <button
              key={s}
              disabled={setStatus.isPending || existing!.status === s}
              onClick={() => setStatus.mutate(s)}
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors ${
                existing!.status === s ? 'bg-brand-700 text-white' : 'bg-white text-slate-600 border border-slate-300 hover:border-brand-600'
              }`}
            >
              {orderStatusLabel(s)}
            </button>
          ))}
        </div>
      )}

      {/*
        * Tabs only once the order exists. There is no Production tab any more
        * (2026-09-11, at the client's word): the order raises one job per goods
        * line when it is booked and keeps them in step, so the tab's buttons
        * had no decision left in them. The jobs themselves live on Work Orders.
        * The Material tab went the same way (2026-09-14, at the client's word):
        * the shortfall it showed is the Stock page's, asked of one order, and
        * the buying decision is made across the whole factory there.
        */}
      {!isNew && (
        <Tabs
          className="mb-4"
          value={tab}
          onChange={setTab}
          tabs={[
            { key: 'details', label: 'Details' },
            { key: 'dispatch', label: 'Dispatch' },
          ]}
        />
      )}

      {tab === 'dispatch' && !isNew && existing && <DispatchTab order={existing} />}

      <div className={`space-y-4 ${tab === 'details' ? '' : 'hidden'}`}>
        <Card
          title="Sales Order Details"
          actions={
            isNew ? (
              <Select
                value={draft.is_export ? 'export' : 'domestic'}
                onChange={(e) => {
                  const isExport = e.target.value === 'export';
                  set({ is_export: isExport ? 1 : 0, tax_type: isExport ? 'none' : draft.tax_type === 'none' ? 'igst' : draft.tax_type });
                }}
                className="w-32"
              >
                <option value="export">🌍 Export</option>
                <option value="domestic">🇮🇳 Domestic</option>
              </Select>
            ) : (
              <SettledDocumentType isExport={!!draft.is_export} number={draft.number} />
            )
          }
        >
          <div className={FIELD_GRID}>
            {!isNew && (
              <Field label="Order Number">
                <DocNumber
                  value={draft.number}
                  title="Assigned from this company's numbering series when the order was created"
                />
              </Field>
            )}
            {/*
              The proforma this order was raised from — **resolved, not stored**:
              the link lives on `proforma_invoices.order_id`, not on the order,
              which is what lets `dispatchProgress()` walk from an order to the
              invoices raised through its proforma.

              It used to be read-only, and said so: attaching one was done by
              booking the order from the proforma and there was nothing to edit
              here. That left every order typed straight in — and the whole
              imported backlog — with no proforma to name, which is what the
              Work Orders grid made visible on 2026-11-24. It is attachable
              after the fact now; the act, and what it does to the proforma, is
              `ProformaLink`'s own.

              Drawn on **every** saved order rather than only on one that
              already has a link: having none is exactly when the control is
              wanted.
            */}
            {!isNew && (
              <Field label="Ref. Proforma">
                <ProformaLink
                  orderId={Number(id)}
                  attached={existing?.proformas ?? []}
                  mayEdit={can('order', 'full')}
                  onChanged={() => queryClient.invalidateQueries({ queryKey: ['orders'] })}
                />
              </Field>
            )}
            <Field label="Customer *">
              <CustomerSelect customers={customers} value={draft.customer_id} onChange={onCustomerChange} />
            </Field>
            <Field label="Issued By">
              <CompanySelect
                value={draft.company_id ?? null}
                locked={!isNew}
                onChange={(id) => set({ company_id: id ?? undefined })}
              />
            </Field>
            <Field label="Order Date *"><Input type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></Field>
            <Field label="Order Received Via">
              <Select value={draft.order_through} onChange={(e) => set({ order_through: e.target.value })}>
                {ORDER_THROUGH.map((o) => <option key={o}>{o}</option>)}
              </Select>
            </Field>
            {/* The asterisk is the contract `Field` reads to tint a blank box,
                and the server's own `so_spoc` rule is what refuses. */}
            <Field label="Handled By (SPOC) *">
              <DeskPersonInput value={draft.spoc} onChange={(v) => set({ spoc: v })} placeholder="Who took this order" />
            </Field>
            <Field label="Customer's PO Number"><Input value={draft.po_number} onChange={(e) => set({ po_number: e.target.value })} /></Field>
            <Field label="Customer's PO Date"><Input type="date" value={draft.po_date} onChange={(e) => set({ po_date: e.target.value })} /></Field>
            <Field label="Currency">
              <Select value={draft.currency} onChange={(e) => set({ currency: e.target.value })}>
                <option value="INR">INR</option><option value="USD">USD</option><option value="EUR">EUR</option>
              </Select>
            </Field>
            <Field label="Tax">
              <Select value={taxChoice} onChange={(e) => set(taxPatchFor(e.target.value, draft.tax_type, draft.items))}>
                <option value="none">No tax (export)</option>
                <option value="cgst_sgst">CGST + SGST (buyer in the same state)</option>
                <option value="igst">IGST (buyer in another state)</option>
                {/* A supply to a merchant exporter: domestic, and taxed at the
                    concessional 0.1% rather than 18%. Not a fourth stored tax type —
                    the column's CHECK names three — but IGST with every line at that
                    rate, read back the same way. See lib/tax.ts. */}
                <option value="deemed_export">Deemed Export (IGST 0.1%)</option>
              </Select>
            </Field>
            <Field label="Payment Terms *" className="sm:col-span-2">
              <PaymentTermsInput
                isExport={!!draft.is_export}
                value={draft.payment_terms}
                onChange={(v) => set({ payment_terms: v })}
              />
            </Field>
            {/*
              Whether a Certificate of Analysis is demanded before these goods
              may go (2026-10-21, the client: *"COA is compulsory for only
              export order. It is required for only some specific domestic
              orders so for domestic I was thinking we can add a option when
              creating sale order whether COA is required."*).
              **A tick on a domestic order and a statement on an export one**:
              an export order always needs one, so a box there could only ever
              be wrong — and the server reads the flag on a domestic order
              alone for the same reason. It has teeth: a line whose product
              carries a QC specification cannot be dispatched or invoiced
              until one of its lots is certified.
            */}
            <Field label="Certificate of Analysis" className="sm:col-span-2">
              {draft.is_export ? (
                <p className="pt-1.5 text-sm text-slate-600">
                  Required — this is an export order.
                </p>
              ) : (
                <label className="flex items-center gap-2 pt-1.5 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={!!draft.coa_required}
                    onChange={(e) => set({ coa_required: e.target.checked ? 1 : 0 })}
                  />
                  <span>
                    Required for this order
                    <span className="ml-2 text-xs text-slate-400">
                      goods will be held until a batch carries a COA
                    </span>
                  </span>
                </label>
              )}
            </Field>
            {/* Export-only, as they were in the card these came from. */}
            {!!draft.is_export && (
              <>
                <Field label="INCO Terms *">
                  <IncoTermsInput isExport={!!draft.is_export} value={draft.inco_terms} onChange={(v) => set({ inco_terms: v })} />
                </Field>
                <Field label="Containers *"><ContainersInput value={draft.container_count} onChange={(v) => set({ container_count: v })} /></Field>
                {/*
                  Named to match the proforma and the invoice, so one word means
                  one thing along the chain and booking an order carries it
                  across. Order-level, not per line: in the desk's own export
                  tracker the port never differs between lines of one document
                  — 141 proformas, not once — so asking per line would be asking
                  the same question four times on a four-line order. It shows on
                  every line in the Order lines view, which is where it is read.
                */}
                <Field label="Destination Port *">
                  <Input
                    value={draft.port_of_discharge}
                    onChange={(e) => set({ port_of_discharge: e.target.value })}
                    placeholder="e.g. Mogadishu, Somalia"
                  />
                </Field>
              </>
            )}
            {!isNew && existing!.quotation_number && (
              <Field label="From Quotation">
                <Link to={`/quotations/${existing!.quotation_id}`} className="text-sm text-brand-600 hover:underline">{existing!.quotation_number}</Link>
              </Field>
            )}
          </div>

          {/* The advance is part of the payment terms, not a subject of its own —
              the fields did not earn a card between the order and its dates.
              Advance Due went on 2026-09-17 at the client's word ("Remove this
              advance due"): the terms already say what is due up front, and
              a second figure typed beside them is one that can disagree. The
              column stays and the draft round-trips it, so an order that
              carries one is not zeroed by an ordinary save; nothing prints or
              prefills it any more. */}
          <div className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 sm:grid-cols-2">
            {/*
              Received and Date of Credit are **read from the proforma** once
              one is linked, not typed: they are what the bank shows, and a
              figure somebody types here can contradict the payment record —
              the same call the per-line Despatched date makes about the
              despatch register. An order booked without a proforma keeps the
              boxes, having nothing else to go on.
            */}
            {typedAdvance ? (
              <>
                <Field label={`Advance Received (${draft.currency})`}>
                  <Input type="number" min={0} step="any" value={draft.advance_amount || ''} onChange={(e) => set({ advance_amount: Number(e.target.value) })} />
                </Field>
                <Field label="Date of Credit">
                  <Input type="date" value={draft.advance_received_date} onChange={(e) => set({ advance_received_date: e.target.value })} />
                </Field>
              </>
            ) : (
              <>
                <Field label={`Advance Received (${draft.currency})`}>
                  <div className="px-0.5 py-1.5 text-sm text-slate-900 tabular-nums">
                    {fmtMoney(banked?.amount_received ?? 0, draft.currency)}
                  </div>
                </Field>
                <Field label="Date of Credit">
                  <div className="px-0.5 py-1.5 text-sm text-slate-900">{fmtDate(banked?.last_date ?? '') || '—'}</div>
                </Field>
              </>
            )}
          </div>
          {typedAdvance ? (
            <p className="mt-1.5 text-xs text-amber-700">
              This figure was typed on the order rather than recorded as a payment, so nothing else in the app
              counts it: it is in no register, and no invoice raised from this order is credited with it. Record
              it under Advance Received below and clear the box.
            </p>
          ) : (
            <p className="mt-1.5 text-xs text-slate-500">
              {/* "below" only where the card is actually drawn — a caller
                  without `payment` was sent no rows and has nothing there. */}
              {banked?.pi_id ? (
                <>
                  Advance received is what has been banked against{' '}
                  <Link to={`/proformas/${banked.pi_id}`} className="text-brand-600 hover:underline">{banked.pi_number}</Link>
                  , so it keeps up as payments are recorded there{banked.payments ? ' or below' : ''}.
                </>
              ) : (
                <>Advance received is what has been recorded against this order{banked?.payments ? ', below' : ''}.</>
              )}
              {!!banked?.currency_mismatch.length && (
                <> Not counted: {banked.currency_mismatch.map((m) => `${m.amount} ${m.currency}`).join(', ')} —
                  paid in another currency, so it is credited to nothing.</>
              )}
            </p>
          )}
        </Card>

        {/*
          "Production Plan & Delivery" was removed 2026-09-07 at the client's
          word — Promised Despatch, Originally Scheduled, Revised Date, Actual
          Production, Destination, Transport and Freight Terms.

          The **columns stay and the draft still round-trips them**, the rule the
          header freight fields follow: an order raised before this keeps every
          value it holds, an ordinary save cannot zero one, and the order PDF,
          the spreadsheet export and the order book still print what is there.
          What is gone is the only way to type a new one.

          **Original Promised Date and Revised Production Date came back into
          Details on 2026-09-15 and left again on 2026-09-25**, both at the
          client's word — the second time with the order book's own date
          columns already reading the *work orders* rather than these
          (`job_start`/`job_end`), which is what makes the pair answerable
          elsewhere. The floor's dates are set on the job.

          What goes quiet with them, stated rather than discovered, since
          nothing can set either field on an order raised from here on: the
          dashboard's **overdue orders** chip and its **deliveries due** card,
          the **Reports** page's *Planned for production* and *Yet to be
          scheduled* sheets, the by-product view's **Next due**, and the
          per-order view's **Promised** column. Every one of them reads
          `promised_date`/`revised_date` and none falls back to the jobs. The
          cheap repair, if those figures are missed, is to point them at the
          line's job dates the way the lines view now does.

          Per-line **Promised** (`order_items.scheduled_date`) is untouched: it
          is a column in the item editor and prints on the order PDF, so a date
          per line is still recorded. Destination and Transport are recorded per
          trip in the despatch register, which is the record the lorry actually
          leaves against.

          INCO Terms and Containers were in this card too but are not part of
          that removal — they are export-only and were hidden on the domestic
          order this was asked about — so they move to Details, which is where
          the quotation, proforma and invoice keep theirs.
        */}
        <Card
          title="Sales Order Items"
          actions={<ColumnsControl config={draft.column_config} onChange={(c) => set({ column_config: c })} columns={orderColumns()} />}
        >
          <LineItemsEditor newLinePct={newLineTaxPct(taxChoice)} items={draft.items} onChange={(items) => set({ items })} currency={draft.currency} taxType={draft.tax_type} config={draft.column_config} forced={ORDER_FORCED} colours={colours} />
          <HeaderCharges
            freight={draft.freight}
            insurance={draft.insurance}
            currency={draft.currency}
            items={draft.items}
            onChange={(patch) => set(patch)}
          />
          {/*
            * Drawn **only where a value already stands** — the Containers and
            * TCS rule. The client asked for the discount on the quotation and
            * the proforma, which are the two offer documents, so this form
            * does not invite one; but an order booked from a discounted
            * proforma carries the figure, and money in the total with nothing
            * on screen to see or clear it is the `HeaderCharges` hazard.
            */}
          {!!draft.discount_pct && (
            <DocumentDiscount
              value={draft}
              items={draft.items}
              currency={draft.currency}
              showTax={draft.tax_type !== 'none'}
              onChange={(patch) => set(patch)}
            />
          )}
        </Card>

        {/* The old Dispatch Progress card lived here. It has moved to the
            Dispatch tab, which says the same thing and more — sent as well as
            billed — and keeping a second copy invited the two to disagree. */}

        {/*
          The advance, recorded here rather than only quoted.
          Absent — not empty — for a caller the server withheld the rows from:
          Logistics and Production read this page holding `payment: none`.

          It banks against the **proforma** wherever the order has one, so that
          document goes on stating the advance it took in and the existing
          allocation to the invoices raised from it is untouched. An order with
          no proforma — the whole imported backlog — banks against itself, and
          `receivables.ts` credits that pool to the invoices raised from the
          order by the same rule.
        */}
        {!isNew && banked?.payments && (
          <PaymentsCard
            docType={banked.pi_id ? 'proforma' : 'order'}
            docId={banked.pi_id ?? Number(id)}
            currency={banked.currency || draft.currency}
            payments={banked.payments}
            received={banked.amount_received}
            total={existing!.grand_total}
            currencyMismatch={banked.currency_mismatch}
            title="Advance Received"
            emptyHint={banked.pi_id ? `It is banked against ${banked.pi_number}.` : undefined}
            alsoInvalidate={[['order', String(id)]]}
          />
        )}

        <Card title="Remarks">
          {/*
            * The printed Notes box was removed 2026-09-07 at the client's word.
            * An order is the customer's own commitment coming back to us, not
            * an offer going out, so the standard clauses — price subject to
            * freight, quantity tolerance — belong on the quotation and the
            * proforma that carried the terms, and repeating them here said
            * nothing new.
            *
            * `notes` stays a column and the draft still round-trips it, so an
            * order raised before this keeps what it holds and the PDF prints
            * it; what is gone is the box. `useDefaultNotes` went with it —
            * left in place it would write the standard clauses into a field
            * nobody can see, onto a document that prints them.
            *
            * Internal remarks stay: that is where the running commentary on an
            * order goes, and it is read by nobody outside the office.
            */}
          <Field label="Remarks (internal)">
            <Textarea rows={NOTES_ROWS} value={draft.remarks} onChange={(e) => set({ remarks: e.target.value })} />
          </Field>
        </Card>

        <ErrorText error={save.error ?? setStatus.error ?? remove.error} />

        <div className="flex items-center justify-between">
          <div>
            {!isNew && <Button variant="danger" onClick={() => { if (confirm('Delete this order?')) remove.mutate(); }}>Delete</Button>}
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => navigate('/orders')}>Back</Button>
            <Button onClick={() => save.mutate(draft)} disabled={save.isPending || !draft.customer_id || draft.items.length === 0}>
              {save.isPending ? 'Saving…' : isNew ? 'Create Order' : 'Save Changes'}
            </Button>
          </div>
        </div>

        <HistoryCard entity="orders" id={id ? Number(id) : undefined} />

        {/* The unsaved-changes dialog. Renders nothing until a
            navigation is actually blocked. */}
        {prompt}
      </div>
    </div>
  );
}
