import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useColourNames } from '../lib/useColourNames';
import type { Proforma, LineItem, TaxType, ColumnConfig } from '../types';
import { Button, Input, Textarea, Select, Field, PageHeader, ErrorText, Card, StatusBadge, SettledDocumentType, ReadOnlyFields, FIELD_GRID, FIELD_GRID_PLAIN, NOTES_ROWS } from '../components/ui';
import { PdfLink } from '../components/PdfLink';
import CompanySelect, { useCompanies } from '../components/CompanySelect';
import {
  CustomerSelect, DocNumber, IncoTermsInput, PaymentTermsInput, ContainersInput, PortOfLoadingInput, HeaderCharges, ShipToFields, DeskPersonInput,
  DocumentDiscount,
} from '../components/DocFields';
import LineItemsEditor from '../components/LineItemsEditor';
import ReadOnlyItems from '../components/ReadOnlyItems';
import ContainerFitment from '../components/ContainerFitment';
import { fitmentPlan, type ContainerSize } from '../lib/containerPlan';
import FollowupButton from '../components/FollowupButton';
import InternalNotes from '../components/InternalNotes';
import PaymentsCard from '../components/PaymentsCard';
import ApprovalStrip from '../components/ApprovalStrip';
import ChecksStrip from '../components/ChecksStrip';
import ColumnsControl, { proformaColumns, proformaOmit, newColumnConfig, hasColumnPrefs, PROFORMA_FORCED } from '../components/ColumnsControl';
import { today, addDays, DEFAULT_VALIDITY_DAYS } from '../lib/format';
import { useDefaultNotes } from '../lib/useDefaultNotes';
import { useUser } from '../App';
import { useDefaultOnce } from '../lib/useDefaultOnce';
import { useUnsavedChanges } from '../lib/useUnsavedChanges';
import HistoryCard from '../components/HistoryCard';
import { SETTABLE_STATUSES, proformaStatusLabel } from './Proformas';
import { taxChoiceOf, taxPatchFor, newLineTaxPct } from '../lib/tax';
import { useCustomerBook } from '../lib/useCustomerBook';

interface Draft {
  number?: string;
  customer_id: number | '';
  /** Which group entity is selling. Fixed once the document is numbered. */
  company_id?: number;
  quotation_id: number | null;
  date: string;
  currency: string;
  consignee: string;
  /** Where the goods go, when that is not the billing address. */
  ship_to_name: string;
  ship_to_gstin: string;
  notify_party: string;
  freight: number;
  insurance: number;
  /** The document's own discount, off the lines before tax. */
  discount_pct: number;
  /** The same discount stated as money, which wins where it is stated. */
  discount_flat: number;
  lead_time: string;
  bank_account: string;
  inco_terms: string;
  payment_terms: string;
  delivery_terms: string;
  validity_date: string;
  is_export: number;
  country_of_origin: string;
  port_of_loading: string;
  port_of_discharge: string;
  final_destination: string;
  container_count: string;
  partial_shipment: string;
  po_number: string;
  po_date: string;
  notify_party_2: string;
  method_of_despatch: string;
  quantity_tolerance: string;
  hs_code: string;
  prepared_by: string;
  remarks: string;
  /**
   * Carried from the quotation when this one is raised from it, and written
   * by the **create alone** — a saved proforma's notes belong to
   * `InternalNotes`, which PATCHes them through their own endpoint so that
   * saving the document cannot touch them. It stays `''` on an existing
   * document for exactly that reason: two writers for one field is how the
   * draft and the server come to disagree about it.
   */
  internal_notes: string;
  tax_type: TaxType;
  column_config: ColumnConfig;
  items: LineItem[];
}

const emptyDraft = (): Draft => ({
  customer_id: '', quotation_id: null, date: today(), currency: 'INR', consignee: '', ship_to_name: '', ship_to_gstin: '', notify_party: '',
  freight: 0, insurance: 0, discount_pct: 0, discount_flat: 0, lead_time: '', bank_account: '', inco_terms: '', payment_terms: '',
  delivery_terms: '',
  // Offered for a week unless somebody says otherwise. Derived from the
  // draft's own date rather than the clock, so the two cannot disagree
  // across a timezone boundary; it is a default and stays editable.
  validity_date: addDays(today(), DEFAULT_VALIDITY_DAYS),
  is_export: 0, country_of_origin: '', port_of_loading: '',
  port_of_discharge: '', final_destination: '', container_count: '', partial_shipment: 'Not Allowed',
  po_number: '', po_date: '', notify_party_2: '', method_of_despatch: '', quantity_tolerance: '',
  hs_code: '', prepared_by: '', remarks: '', internal_notes: '',
  tax_type: 'igst', column_config: newColumnConfig(), items: [],
});

export default function ProformaFormPage() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isNew = !id;
  // Who is filling this in — see the prepared-by default below.
  const user = useUser();
  const fromQuotation = search.get('from_quotation');
  const fromOrder = search.get('from_order');

  const customers = useCustomerBook();
  const { data: existing, error: loadError } = useQuery({
    queryKey: ['proforma', id],
    queryFn: () => api.get<Proforma>(`/api/proformas/${id}`),
    enabled: !isNew,
  });

  const [draft, setDraft] = useState<Draft>(emptyDraft());
  const [prefilled, setPrefilled] = useState(false);
  /*
   * The **issuing** company, not the group's default one.
   *
   * The bank picker read `/api/settings`, which is the view of the *default*
   * company — so on a second entity's proforma it offered the first entity's
   * accounts, and the document then printed that account under
   * `BENEFICIARY NAME: <the issuing company>`, which is the one shape of
   * wrong that looks right (2026-09-25, the client: *"this is picking AGLO
   * polymers bank details in Aglo Packaging PI / CI"*). Every company's
   * accounts already ride `GET /api/companies`, which the Issued By control
   * fetches anyway, so this asks the list it is already holding.
   *
   * Declared **after** `draft`, which it reads: a `const` above it is in the
   * temporal dead zone and the page throws on its first render — which
   * neither `tsc` nor the lint rules say a word about, and the harness
   * caught.
   */
  const companies = useCompanies();
  const company = companies.find((c) => c.id === draft.company_id)
    ?? companies.find((c) => c.is_default) ?? companies[0];
  const bankAccounts = company?.bank_accounts ?? [];

  useEffect(() => {
    if (existing) {
      const {
        id: _id, status: _s, discount_amount: _da, subtotal: _st, tax_total: _tt, grand_total: _gt,
        customer_name: _cn, quotation_number: _qn, payments: _p, amount_received: _ar,
        approval_status: _as, approved_at: _aa, approval_note: _an, approved_by_name: _ab, created_by_name: _cb,
        ...rest
      } = existing;
      setDraft({ ...(rest as unknown as Draft), column_config: existing.column_config ?? {}, items: existing.items ?? [] });
    }
  }, [existing]);

  useEffect(() => {
    if (!isNew || prefilled) return;
    const source = fromOrder
      ? `/api/proformas/prefill/from-order/${fromOrder}`
      : fromQuotation
        ? `/api/proformas/prefill/from-quotation/${fromQuotation}`
        : null;
    if (!source) return;
    api.get<Partial<Draft>>(source).then((p) => {
      setDraft((d) => ({
        ...d, ...p,
        customer_id: (p.customer_id as number) ?? d.customer_id,
        // Carry the source's columns forward only when it actually has some. A
        // document saved before these defaults existed carries a blank config,
        // and spreading that over the draft would quietly undo them.
        column_config: hasColumnPrefs(p.column_config) ? p.column_config : d.column_config,
      }));
      setPrefilled(true);
    });
  }, [isNew, fromQuotation, fromOrder, prefilled]);

  // Arriving from the export/domestic dialog.
  useEffect(() => {
    if (!isNew || fromQuotation || fromOrder) return;
    const type = search.get('type');
    const customer = search.get('customer');
    if (!type && !customer) return;
    const isExport = type === 'export';
    setDraft((d) => ({
      ...d,
      is_export: isExport ? 1 : 0,
      tax_type: isExport ? 'none' : d.tax_type === 'none' ? 'igst' : d.tax_type,
      country_of_origin: isExport ? 'India' : d.country_of_origin,
      quantity_tolerance: isExport && !d.quantity_tolerance ? '(±) 10% in value and quantity' : d.quantity_tolerance,
      customer_id: customer ? Number(customer) : d.customer_id,
    }));
  }, [isNew, fromQuotation, fromOrder, search]);

  // Adopt the chosen customer's details once customers load.
  useEffect(() => {
    if (!isNew || !draft.customer_id || customers.length === 0 || prefilled) return;
    const c = customers.find((x) => x.id === draft.customer_id);
    if (c && draft.currency !== c.currency) {
      setDraft((d) => ({ ...d, currency: c.currency, consignee: c.consignee, notify_party: c.notify_party, notify_party_2: c.notify_party_2 }));
    }
  }, [isNew, draft.customer_id, customers, prefilled]); // eslint-disable-line react-hooks/exhaustive-deps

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
    mutationFn: (d: Draft) => (isNew ? api.post<Proforma>('/api/proformas', d) : api.put<Proforma>(`/api/proformas/${id}`, d)),
    onSuccess: (p) => {
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['proformas'] });
      queryClient.invalidateQueries({ queryKey: ['proforma', String(p.id)] });
      if (isNew) navigate(`/proformas/${p.id}`, { replace: true });
    },
  });

  const setStatus = useMutation({
    mutationFn: (status: string) => api.post<Proforma>(`/api/proformas/${id}/status`, { status }),
    onSuccess: (p) => {
      queryClient.invalidateQueries({ queryKey: ['proformas'] });
      queryClient.setQueryData(['proforma', String(p.id)], p);
    },
  });

  // A fresh proforma that starts from this one, under its own number. The
  // order link is deliberately not carried — see the endpoint's own note.
  const duplicate = useMutation({
    mutationFn: () => api.post<Proforma>(`/api/proformas/${id}/duplicate`),
    onSuccess: (p) => {
      queryClient.invalidateQueries({ queryKey: ['proformas'] });
      navigate(`/proformas/${p.id}`);
    },
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/api/proformas/${id}`),
    onSuccess: () => {
      // The document is gone; there is nothing left to warn about losing.
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['proformas'] });
      navigate('/proformas');
    },
  });

  // The standard clauses, already written in on a new proforma. Above the early
  // returns below: a hook after them runs on some renders and not others, which
  // React treats as a changed hook order and unmounts the whole page for.
  useDefaultNotes(isNew, draft.remarks, (remarks) => setDraft((d) => ({ ...d, remarks })));
  /*
   * Whoever is signed in prepared it, unless they say otherwise. Filled from
   * the session rather than typed, since the name is already known and getting
   * it wrong is a matter of spelling; it stays editable, because the person at
   * the keyboard is not always the person the customer should reply to.
   */
  // The desk name where the account has one, so a new document opens on a
  // value the picker actually offers; their own name otherwise, which is
  // kept and marked rather than silently dropped.
  useDefaultOnce(isNew, user?.desk_name || user?.name || '', draft.prepared_by, (prepared_by) =>
    setDraft((d) => ({ ...d, prepared_by })));

  /**
   * How this document's goods load, computed once and read twice.
   *
   * The Container Fitment card states the totals and the Line Items table
   * carries each line's Share, and both have to be the same plan against the
   * same container size — one plan, one size, since space is a fraction of its
   * own container type. So the size lives here rather than in the card, and the
   * card's toggle sets it. The opening guess is the card's own, lifted
   * unchanged: whatever the Containers field mentions is usually right.
   *
   * Above the early returns, with the rest of the hooks.
   */
  const [containerSize, setContainerSize] = useState<ContainerSize>(
    /\b20/.test(String(draft.container_count ?? '')) ? '20ft' : '40ft'
  );
  const fitment = useMemo(() => fitmentPlan(draft.items, containerSize), [draft.items, containerSize]);
  // fitmentPlan numbers its rows by their index in the items array it was
  // given — it maps before it filters — so this keys straight onto the editor's
  // lines. Only rows with a loadability recorded are entered: a line whose
  // product has none occupies no space, and 0.0% would state that as a fact.
  const shareByLine = useMemo(
    () => new Map(fitment.rows.filter((r) => r.boxesPerContainer).map((r) => [r.productId, r.sharePct])),
    [fitment]
  );

  if (loadError) return <ErrorText error={loadError} />;
  if (!isNew && !existing) return <div className="text-slate-400">Loading…</div>;

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  // An order has been booked from this proforma, so its figures are what that
  // order was built from and the chain runs one way. Derived from order_id --
  // the same column dispatchProgress() walks -- so deleting the order unlocks
  // this again. Payments and internal notes deliberately stay editable: an
  // advance is banked against the proforma *after* the order exists, which is
  // the normal case and the whole point of an advance.
  const lockedByOrder = !!existing?.order_id;
  const readOnly = lockedByOrder;
  const gridClass = readOnly ? FIELD_GRID_PLAIN : FIELD_GRID;

  const onCustomerChange = (cid: number | '') => {
    const c = customers.find((x) => x.id === cid);
    if (c) {
      const isExport = c.country.trim().toLowerCase() !== 'india';
      set({
        customer_id: cid, currency: c.currency, consignee: c.consignee, notify_party: c.notify_party,
        notify_party_2: c.notify_party_2,
        is_export: isExport ? 1 : 0, tax_type: isExport ? 'none' : draft.tax_type === 'none' ? 'igst' : draft.tax_type,
        country_of_origin: isExport ? 'India' : draft.country_of_origin,
        quantity_tolerance: isExport && !draft.quantity_tolerance ? '(±) 10% in value and quantity' : draft.quantity_tolerance,
      });
    } else {
      set({ customer_id: cid });
    }
  };

  // Which of the four the Tax picker is showing. Derived from the lines
  // rather than stored, so nothing can claim the concession over rates that
  // do not carry it — see lib/tax.ts.
  const taxChoice = taxChoiceOf(draft.tax_type, draft.items);

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={isNew ? 'New Proforma Invoice' : existing!.number}
        subtitle={isNew ? (fromQuotation ? 'Pre-filled from quotation — review and save' : undefined) : existing!.customer_name}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {!isNew && <StatusBadge status={existing!.status} />}
            {!isNew && (
              <>
                <PdfLink
                  href={`/api/pdf/proforma/${id}`}
                  guard={pdf}
                  // Every field is mandatory (2026-09-12), and an unfinished
                  // proforma does not print — the quotation's rule, one step down.
                  blocked={(existing!.checks ?? []).filter((f) => f.level === 'block').map((f) => f.message).join(' ') || undefined}
                >
                  <Button variant="secondary">📄 PDF</Button>
                </PdfLink>
                <FollowupButton docType="proforma" docId={Number(id)} customerId={existing!.customer_id} />
                <Button
                  variant="secondary"
                  onClick={() => duplicate.mutate()}
                  disabled={duplicate.isPending}
                  title="Copy these lines into a new proforma with its own number. The original, its order link and its payments are left alone."
                >
                  ⧉ Duplicate
                </Button>
                {/* Book the order the buyer has confirmed against this
                    proforma. Hidden once one exists — the proforma carries the
                    link, and re-pointing it would orphan the first order's
                    dispatch figures. */}
                {existing!.order_id ? (
                  <Link to={`/orders/${existing!.order_id}`} className="self-center text-xs text-brand-600 hover:underline">
                    Order {existing!.order_number ?? existing!.order_id}
                  </Link>
                ) : ['sent', 'order_confirmed', 'advance_received', 'in_production'].includes(existing!.status) && (
                  <Button variant="secondary" onClick={() => navigate(`/orders/new?from_proforma=${id}`)}>→ Book Sales Order</Button>
                )}
                {/* No route to a commercial invoice from here. The chain runs
                    proforma → order → invoice, and the order is the document
                    that knows what was actually made and shipped; billing
                    straight from the proforma skipped it and let one shipment
                    be billed twice. Book the order above, then raise the
                    invoice from it. */}
              </>
            )}
          </div>
        }
      />

      {lockedByOrder && (
        <div className="mb-4 rounded-md bg-slate-100 px-3 py-2 text-sm text-slate-700">
          Order{' '}
          <Link to={`/orders/${existing!.order_id}`} className="font-medium text-brand-600 hover:underline">
            {existing!.order_number ?? existing!.order_id}
          </Link>{' '}
          was booked from this proforma, so its figures are read-only. Delete that
          order if this really has to change, or use <strong>Duplicate</strong> to
          start a fresh proforma from it. Payments and internal notes stay open —
          an advance is banked against this document after the order exists.
        </div>
      )}

      {/* Domestic proformas go through no approval either (2026-09-25) —
          see the quotation form's own note. */}
      {!isNew && !lockedByOrder && (
        draft.is_export ? (
          <ApprovalStrip
            docType="proformas"
            docId={Number(id)}
            status={existing!.approval_status}
            approvedByName={existing!.approved_by_name}
            approvedAt={existing!.approved_at}
            note={existing!.approval_note}
            checks={existing!.checks}
            queryKey="proforma"
          />
        ) : (
          <ChecksStrip checks={existing!.checks} />
        )
      )}

      {/* Hidden once the order is booked, like the quotation's. The banner
          above already says why and links to the order. */}
      {!isNew && !readOnly && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-slate-500">Set status:</span>
          {SETTABLE_STATUSES.map((s) => (
            <button
              key={s}
              disabled={setStatus.isPending || existing!.status === s}
              onClick={() => setStatus.mutate(s)}
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors ${
                existing!.status === s ? 'bg-brand-700 text-white' : 'bg-white text-slate-600 border border-slate-300 hover:border-brand-600'
              }`}
            >
              {proformaStatusLabel(s)}
            </button>
          ))}
          {/* The other two are observations, not decisions — see
              SETTABLE_STATUSES in Proformas.tsx. */}
          <span className="text-xs text-slate-400">
            Sales Order Generated and Expired set themselves.
          </span>
        </div>
      )}

      <ReadOnlyFields on={readOnly} className="space-y-4">
        <Card title="Details">
          <div className={gridClass}>
            {!isNew && (
              <Field label="PI Number">
                <DocNumber
                  value={draft.number}
                  onChange={(v) => set({ number: v })}
                  title="Assigned from this company's numbering series when the proforma was created; editable, and must be unique"
                />
              </Field>
            )}
            <Field label="Buyer (Customer) *">
              <CustomerSelect customers={customers} value={draft.customer_id} disabled={readOnly} onChange={onCustomerChange} />
            </Field>
            <Field label="Issued By">
              <CompanySelect
                value={draft.company_id ?? null}
                locked={!isNew}
                /* Switching entity drops a bank account the new one does not
                   hold: carrying it over is precisely how the wrong details
                   reach the page. Only reachable while the document is new —
                   the control locks once a number has been drawn. */
                onChange={(id) => {
                  const next = companies.find((c) => c.id === id);
                  const keep = (next?.bank_accounts ?? []).some((b) => b.details === draft.bank_account);
                  set({ company_id: id ?? undefined, ...(keep ? {} : { bank_account: '' }) });
                }}
              />
            </Field>
            <Field label="Date"><Input disabled={readOnly} type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></Field>
            <Field label="Valid Until *"><Input disabled={readOnly} type="date" value={draft.validity_date} onChange={(e) => set({ validity_date: e.target.value })} /></Field>
            <Field label="Currency (at customer's option)">
              <Select disabled={readOnly} value={draft.currency} onChange={(e) => set({ currency: e.target.value })}>
                <option value="INR">INR</option><option value="USD">USD</option><option value="EUR">EUR</option>
              </Select>
            </Field>
            <Field label="Tax">
              <Select disabled={readOnly} value={taxChoice} onChange={(e) => set(taxPatchFor(e.target.value, draft.tax_type, draft.items))}>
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
            <Field label="Production Lead Time *"><Input disabled={readOnly} value={draft.lead_time} onChange={(e) => set({ lead_time: e.target.value })} placeholder="e.g. 4 weeks from advance" /></Field>
            <Field label="Payment Terms *">
              <PaymentTermsInput
                isExport={!!draft.is_export}
                disabled={readOnly}
                value={draft.payment_terms}
                onChange={(v) => set({ payment_terms: v })}
              />
            </Field>
            {/*
              Retired 2026-09-07. It asked the same question as Production Lead
              Time above it, and both printed on the PI as their own row.

              Shown only when this proforma already carries one, the rule the
              quotation's Containers field follows: the column stays, the PDF
              still prints a stored value, and a document raised before this
              would otherwise have a line on it that nobody could read or
              clear. Blank — every new one — and there is no field.
            */}
            {!!draft.delivery_terms && (
              <Field label="Delivery Terms">
                <Input disabled={readOnly} value={draft.delivery_terms} onChange={(e) => set({ delivery_terms: e.target.value })} />
              </Field>
            )}
            <Field label="INCO Terms *">
              <IncoTermsInput isExport={!!draft.is_export} disabled={readOnly} value={draft.inco_terms} onChange={(v) => set({ inco_terms: v })} />
            </Field>
            <Field label="Method of Dispatch *">
              <Select disabled={readOnly} value={draft.method_of_despatch} onChange={(e) => set({ method_of_despatch: e.target.value })}>
                <option value="">— select —</option>
                <option>By Sea</option>
                <option>By Air</option>
                <option>By Road</option>
              </Select>
            </Field>
            <Field label="Quantity Tolerance *">
              <Input disabled={readOnly} value={draft.quantity_tolerance} onChange={(e) => set({ quantity_tolerance: e.target.value })} placeholder="e.g. (±) 10% in value and quantity" />
            </Field>
            <Field label="HS Code (header) *">
              <Input disabled={readOnly} value={draft.hs_code} onChange={(e) => set({ hs_code: e.target.value })} placeholder="e.g. 3923" />
            </Field>
            <Field label="SPOC *">
              <DeskPersonInput disabled={readOnly} value={draft.prepared_by} onChange={(v) => set({ prepared_by: v })} />
            </Field>
            {/* The buyer's own reference. This was a card of its own — a
                header and 32px of padding around a single row — for two fields
                that belong with the rest of the document's identity. */}
            <Field label="Buyer PO Number"><Input disabled={readOnly} value={draft.po_number} onChange={(e) => set({ po_number: e.target.value })} placeholder="Customer's PO reference" /></Field>
            <Field label="Buyer PO Date"><Input disabled={readOnly} type="date" value={draft.po_date} onChange={(e) => set({ po_date: e.target.value })} /></Field>
            <Field label="Bank Account (printed on PI) *" className="col-span-full">
              <Select disabled={readOnly}
                value={draft.bank_account}
                onChange={(e) => set({ bank_account: e.target.value })}
              >
                <option value="">— select bank account —</option>
                {bankAccounts.map((b, i) => (
                  <option key={i} value={b.details}>{b.label || `Account ${i + 1}`}</option>
                ))}
                {/* A saved document whose account has since been edited or
                    removed in Settings still shows what it carries. */}
                {draft.bank_account && !bankAccounts.some((b) => b.details === draft.bank_account) && (
                  <option value={draft.bank_account}>(current value)</option>
                )}
              </Select>
              {bankAccounts.length === 0 && (
                <p className="mt-1 text-xs text-amber-600">
                  {company ? `No bank accounts on ${company.company_name} — add them in Settings.` : 'No bank accounts configured — add them in Settings.'}
                </p>
              )}
            </Field>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            The buyer's PO prints on the PI as “Buyer PO”; set the status to “Order Confirmed” once it arrives.
          </p>
        </Card>

        {/* Where the goods go and who is told about it: the ports, the
            parties and the shipment terms were three cards asking one
            question between them. */}
        <Card title="Shipment & Parties">
          {/* Editable only before the first save. After that the number has
              been issued from one series or the other and the flag can no
              longer move to match it — the server refuses the change too. */}
          <div className="mb-3">
            {/*
              * Stated, not offered — on a new document as well as a saved one.
              * The New dialog asks export or domestic first and then lists only
              * that kind of customer, and a carry-forward brings the answer with
              * it, so the tick-box was a second answer to a settled question.
              */}
            <SettledDocumentType isExport={!!draft.is_export} number={draft.number} />
          </div>
          {!!draft.is_export && (
            <div className={`${gridClass} mb-3`}>
              <Field label="Country of Origin *"><Input disabled={readOnly} value={draft.country_of_origin} onChange={(e) => set({ country_of_origin: e.target.value })} /></Field>
              <Field label="Port of Loading *"><PortOfLoadingInput disabled={readOnly} value={draft.port_of_loading} onChange={(v) => set({ port_of_loading: v })} /></Field>
              <Field label="Port of Discharge *"><Input disabled={readOnly} value={draft.port_of_discharge} onChange={(e) => set({ port_of_discharge: e.target.value })} /></Field>
              <Field label="Final Destination *"><Input disabled={readOnly} value={draft.final_destination} onChange={(e) => set({ final_destination: e.target.value })} /></Field>
              <Field label="Number of Containers *"><ContainersInput disabled={readOnly} value={draft.container_count} onChange={(v) => set({ container_count: v })} /></Field>
              <Field label="Partial Shipment">
                <Select disabled={readOnly} value={draft.partial_shipment} onChange={(e) => set({ partial_shipment: e.target.value })}>
                  <option>Allowed</option>
                  <option>Not Allowed</option>
                </Select>
              </Field>
            </div>
          )}

          <ShipToFields
            isExport={!!draft.is_export}
            value={{ consignee: draft.consignee, ship_to_name: draft.ship_to_name, ship_to_gstin: draft.ship_to_gstin }}
            buyer={customers.find((x) => x.id === draft.customer_id)}
            customers={customers}
            notify1={draft.notify_party}
            notify2={draft.notify_party_2}
            onChange={(patch) => set(patch)}
            disabled={readOnly}
            gridClass={gridClass}
          />
        </Card>

        <Card
          title="Line Items"
          actions={!readOnly && <ColumnsControl config={draft.column_config} onChange={(c) => set({ column_config: c })} columns={proformaColumns(!!draft.is_export)} />}
        >
          {readOnly ? (
            <ReadOnlyItems items={draft.items} currency={draft.currency} />
          ) : (
            <LineItemsEditor newLinePct={newLineTaxPct(taxChoice)} items={draft.items} onChange={(items) => set({ items })} currency={draft.currency} taxType={draft.tax_type} config={draft.column_config} omit={proformaOmit(!!draft.is_export)} forced={PROFORMA_FORCED} share={draft.is_export ? shareByLine : undefined} colours={colours} />
          )}
          <HeaderCharges
            freight={draft.freight}
            insurance={draft.insurance}
            currency={draft.currency}
            items={draft.items}
            onChange={(patch) => set(patch)}
          />
          {/*
            * Under the table because it is arithmetic over the lines, and
            * drawn on a locked proforma too — one booked into an order is
            * frozen and still has to state the discount its own PDF prints.
            * It draws nothing where there is none.
            */}
          <DocumentDiscount
            value={draft}
            items={draft.items}
            currency={draft.currency}
            showTax={draft.tax_type !== 'none'}
            onChange={(patch) => set(patch)}
          />
        </Card>

        {/* Working information, deliberately not on the PDF: it answers
            "does the Container field above say the right thing?" — which is
            only ever asked on an export. A domestic sale goes on a lorry, and
            the Containers field it would be checking is not offered there
            either. The hooks behind it stay above the early returns whatever
            the answer; only the panel is gated. */}
        {!!draft.is_export && (
          <ContainerFitment items={draft.items} plan={fitment} size={containerSize} onSize={setContainerSize} />
        )}

        {/*
          Saved through its own endpoint once there is a row to PATCH — and so
          saving a note cannot reset an approved proforma the way the form's
          Save does.

          On a **new** one there is no id yet, so the card used to be absent
          altogether. That was fine while nothing could put a note there before
          the first save, and stopped being fine when the quotation's notes
          started carrying across: a value the app is about to save that nobody
          can see or correct is the `HeaderCharges` hazard. So a new proforma
          draws the same box over the draft, and it becomes the PATCH-backed
          one the moment the document exists. The two are never on screen
          together.
        */}
        <Card title="Notes for us">
          {isNew ? (
            <>
              <Textarea
                rows={4}
                value={draft.internal_notes}
                onChange={(e) => set({ internal_notes: e.target.value })}
                placeholder="What was asked for, what was conceded, when to call back…"
              />
              <p className="mt-1 text-xs text-slate-500">
                For the team — never printed on the proforma.
                {fromQuotation && draft.internal_notes ? ' Carried over from the quotation.' : ''}
              </p>
            </>
          ) : (
            <InternalNotes docType="proforma" docId={Number(id)} value={existing!.internal_notes ?? ''} rows={4} />
          )}
        </Card>

        {/* Nothing to read and nothing to write: gone, like the empty fields. */}
        <Card
          title={readOnly ? 'Remarks' : 'Remarks *'}
          className={readOnly ? 'has-[[data-empty]]:hidden' : ''}
        >
          <Textarea disabled={readOnly} rows={NOTES_ROWS} value={draft.remarks} onChange={(e) => set({ remarks: e.target.value })} placeholder="Any other conditions specific to this customer…" />
        </Card>

        {!isNew && (
          <PaymentsCard
            docType="proforma"
            docId={Number(id)}
            currency={existing!.currency}
            payments={existing!.payments ?? []}
            received={existing!.amount_received ?? 0}
            total={existing!.grand_total}
          />
        )}

        <ErrorText error={save.error ?? setStatus.error ?? duplicate.error ?? remove.error} />

        <div className="flex items-center justify-between">
          <div>
            {!isNew && <Button variant="danger" onClick={() => { if (confirm('Delete this proforma invoice?')) remove.mutate(); }}>Delete</Button>}
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => navigate('/proformas')}>Back</Button>
            {!readOnly && (
              <Button onClick={() => save.mutate(draft)} disabled={save.isPending || !draft.customer_id || draft.items.length === 0}>
                {save.isPending ? 'Saving…' : isNew ? 'Create Proforma Invoice' : 'Save Changes'}
              </Button>
            )}
          </div>
        </div>

        <HistoryCard entity="proformas" id={id ? Number(id) : undefined} />

        {/* The unsaved-changes dialog. Renders nothing until a
            navigation is actually blocked. */}
        {prompt}
      </ReadOnlyFields>
    </div>
  );
}
