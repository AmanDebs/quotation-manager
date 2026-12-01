import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { PackingList, PackingListItem } from '../types';
import { Button, Input, Textarea, Select, Field, PageHeader, ErrorText, Card, ReadOnlyFields, FIELD_GRID, TH_CLASS } from '../components/ui';
import { PdfLink } from '../components/PdfLink';
import { fmtQty, today } from '../lib/format';
import { useUnsavedChanges } from '../lib/useUnsavedChanges';
import { unitOptions } from './Products';
import HistoryCard from '../components/HistoryCard';
import { useCustomerBook } from '../lib/useCustomerBook';
import { CustomerSelect } from '../components/DocFields';

interface Draft {
  number?: string;
  customer_id: number | '';
  invoice_id: number | null;
  date: string;
  shipping_marks: string;
  lot_no: string;
  remarks: string;
  container_no: string;
  /** How it travelled; blank prints the linked invoice's method of despatch. */
  shipment_type: string;
  invoice_reference: string;
  items: PackingListItem[];
}

const emptyItem = (): PackingListItem => ({ description: '', hsn_code: '', qty: null, unit: 'unit', packed_qty: null, packages: '', dimensions: '', gross_weight: 0, net_weight: 0 });

export default function PackingListFormPage() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isNew = !id;
  const fromInvoice = search.get('from_invoice');

  const customers = useCustomerBook();
  const { data: existing, error: loadError } = useQuery({
    queryKey: ['packing-list', id],
    queryFn: () => api.get<PackingList>(`/api/packing-lists/${id}`),
    enabled: !isNew,
  });

  const [draft, setDraft] = useState<Draft>({ customer_id: '', invoice_id: null, date: today(), shipping_marks: '', lot_no: '', remarks: '', container_no: '', shipment_type: '', invoice_reference: '', items: [] });
  const [prefilled, setPrefilled] = useState(false);

  useEffect(() => {
    if (existing) {
      setDraft({
        number: existing.number,
        customer_id: existing.customer_id,
        invoice_id: existing.invoice_id,
        date: existing.date,
        shipping_marks: existing.shipping_marks,
        lot_no: existing.lot_no ?? '',
        remarks: existing.remarks,
        container_no: existing.container_no ?? '',
        shipment_type: existing.shipment_type ?? '',
        invoice_reference: existing.invoice_reference ?? '',
        items: existing.items ?? [],
      });
    }
  }, [existing]);

  useEffect(() => {
    if (isNew && fromInvoice && !prefilled) {
      api.get<{ invoice_id: number; customer_id: number; lot_no?: string; items: PackingListItem[] }>(`/api/packing-lists/prefill/from-invoice/${fromInvoice}`).then((p) => {
        setDraft((d) => ({
          ...d,
          invoice_id: p.invoice_id,
          customer_id: p.customer_id,
          lot_no: p.lot_no ?? d.lot_no,
          // No packed quantity: a container created here states one when
          // somebody says what is in it, and silence prints the invoice's own.
          items: p.items.map((it) => ({ ...emptyItem(), description: it.description, hsn_code: it.hsn_code ?? '', qty: it.qty, unit: it.unit })),
        }));
        setPrefilled(true);
      });
    }
  }, [isNew, fromInvoice, prefilled]);

  const { markSaved, pdf, prompt } = useUnsavedChanges(draft, {
    // Deferred, so the mutation declared just below is initialised by the
    // time the dialog can call it. Same condition as the page's Save button.
    run: () => save.mutateAsync(draft),
    can: !!draft.customer_id && draft.items.length > 0,
  });

  const save = useMutation({
    mutationFn: (d: Draft) => (isNew ? api.post<PackingList>('/api/packing-lists', d) : api.put<PackingList>(`/api/packing-lists/${id}`, d)),
    onSuccess: (pl) => {
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['packing-lists'] });
      queryClient.invalidateQueries({ queryKey: ['packing-list', String(pl.id)] });
      if (isNew) navigate(`/packing-lists/${pl.id}`, { replace: true });
    },
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/api/packing-lists/${id}`),
    onSuccess: () => {
      // The document is gone; there is nothing left to warn about losing.
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['packing-lists'] });
      navigate('/packing-lists');
    },
  });

  if (loadError) return <ErrorText error={loadError} />;
  if (!isNew && !existing) return <div className="text-slate-400">Loading…</div>;

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setItem = (i: number, patch: Partial<PackingListItem>) =>
    set({ items: draft.items.map((it, idx) => (idx === i ? { ...it, ...patch } : it)) });
  // Linked packing lists take their goods from the invoice; only packing values are editable here.
  const linkedInvoiceId = draft.invoice_id;

  const totalGross = draft.items.reduce((s, it) => s + (it.gross_weight || 0), 0);
  const totalNet = draft.items.reduce((s, it) => s + (it.net_weight || 0), 0);

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={isNew ? 'New Packing List' : existing!.number}
        subtitle={isNew ? (fromInvoice ? 'Pre-filled from invoice — add packages, dimensions and weights' : undefined) : existing!.customer_name}
        actions={
          !isNew && (
            <PdfLink href={`/api/pdf/packing-list/${id}`} guard={pdf}><Button variant="secondary">📄 PDF</Button></PdfLink>
          )
        }
      />

      {linkedInvoiceId && (
        <div className="mb-4 rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-800">
          This packing list belongs to invoice{' '}
          <button onClick={() => navigate(`/invoices/${linkedInvoiceId}`)} className="font-medium underline">
            {existing?.invoice_number ?? `#${linkedInvoiceId}`}
          </button>
          . Descriptions and quantities come from the invoice — edit them there. Packages, dimensions and weights are editable here or on the invoice's Packing Details.
        </div>
      )}

      <div className="space-y-4">
        <Card title="Details">
          <div className={FIELD_GRID}>
            {!isNew && (
              <Field label="Packing List Number (editable)">
                <Input value={draft.number ?? ''} onChange={(e) => set({ number: e.target.value })} />
              </Field>
            )}
            <Field label="Customer *">
              <CustomerSelect customers={customers} value={draft.customer_id} onChange={(id) => set({ customer_id: id })} />
            </Field>
            <Field label="Date"><Input type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></Field>
            <Field label="Lot No."><Input value={draft.lot_no} onChange={(e) => set({ lot_no: e.target.value })} placeholder="e.g. 90/2025" /></Field>
            <Field label="Container No."><Input value={draft.container_no} onChange={(e) => set({ container_no: e.target.value })} placeholder="e.g. MSKU1234567" /></Field>
            {/* As the boxed customs grid states it (2026-11-03). Blank prints
                the linked invoice's method of despatch, which is what the
                cell printed before the field existed. */}
            <Field label="Type of Shipment"><Input value={draft.shipment_type} onChange={(e) => set({ shipment_type: e.target.value })} placeholder="Blank = the invoice's method of despatch" /></Field>
            <Field label="Shipping Marks" className="col-span-full">
              <Textarea rows={2} value={draft.shipping_marks} onChange={(e) => set({ shipping_marks: e.target.value })} placeholder="Marks and numbers printed on packages…" />
            </Field>
            <Field label="Invoice Reference (printed)" className="col-span-full">
              <Textarea rows={2} value={draft.invoice_reference} onChange={(e) => set({ invoice_reference: e.target.value })} placeholder="Blank = the linked invoice's number and date, with the P.I. under it" />
            </Field>
          </div>
        </Card>

        <Card title="Packages">
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-1 pr-2">Description</th>
                <th className="pb-1 pr-2 w-20">HSN</th>
                <th className="pb-1 pr-2 w-20">Qty</th>
                <th className="pb-1 pr-2 w-24">Unit</th>
                {/* How much of the line is in this container (2026-12-01) —
                    only ever a question about a list the invoice owns, a
                    standalone one stating its own quantities in Qty. */}
                {!!linkedInvoiceId && <th className="pb-1 pr-2 w-28">In this container</th>}
                <th className="pb-1 pr-2 w-28">Packages</th>
                <th className="pb-1 pr-2 w-32">Dimensions</th>
                <th className="pb-1 pr-2 w-24">Net Wt (kg)</th>
                <th className="pb-1 pr-2 w-24">Gross Wt (kg)</th>
                <th className="pb-1 w-8" />
              </tr>
            </thead>
            <tbody>
              {draft.items.map((it, i) => (
                <tr key={i} className="border-b border-slate-100 align-top">
                  {/* The first four columns belong to the invoice —
                      syncPackingList() rewrites them from invoice_items on
                      every save, so a box here is one that cannot be typed
                      into and would only be overwritten if it could. The
                      banner above says where to edit them. `align-middle`
                      keeps the text on the same line as the inputs beside it. */}
                  <ReadOnlyFields on={!!linkedInvoiceId}>
                    <td className="py-1.5 pr-2 align-middle"><Input value={it.description} disabled={!!linkedInvoiceId} onChange={(e) => setItem(i, { description: e.target.value })} /></td>
                    <td className="py-1.5 pr-2 align-middle"><Input value={it.hsn_code ?? ''} disabled={!!linkedInvoiceId} onChange={(e) => setItem(i, { hsn_code: e.target.value })} /></td>
                    <td className="py-1.5 pr-2 align-middle">
                      <Input type="number" min={0} step="any" disabled={!!linkedInvoiceId} value={it.qty ?? ''} onChange={(e) => setItem(i, { qty: e.target.value === '' ? null : Number(e.target.value) })} />
                    </td>
                    <td className="py-1.5 pr-2 align-middle">
                      <Select value={it.unit} disabled={!!linkedInvoiceId} onChange={(e) => setItem(i, { unit: e.target.value })}>
                        {unitOptions(it.unit).map((u) => <option key={u} value={u}>{u}</option>)}
                      </Select>
                    </td>
                  </ReadOnlyFields>
                  {/*
                    * Blank on every row prints the invoice's own quantities,
                    * which is every list raised before 2026-12-01; a figure
                    * anywhere makes this a container's own list and a blank
                    * row is then not on its paper. `services/packing.ts`
                    * owns that rule and refuses more than the invoice bills.
                    */}
                  {!!linkedInvoiceId && (
                    <td className="py-1.5 pr-2">
                      <Input type="number" min={0} step="any" value={it.packed_qty ?? ''}
                        onChange={(e) => setItem(i, { packed_qty: e.target.value === '' ? null : Number(e.target.value) })}
                        placeholder={it.qty != null ? fmtQty(it.qty) : ''} />
                    </td>
                  )}
                  <td className="py-1.5 pr-2"><Input value={it.packages} onChange={(e) => setItem(i, { packages: e.target.value })} placeholder="e.g. 10 cartons" /></td>
                  <td className="py-1.5 pr-2"><Input value={it.dimensions} onChange={(e) => setItem(i, { dimensions: e.target.value })} placeholder="60x40x40 cm" /></td>
                  <td className="py-1.5 pr-2"><Input type="number" min={0} step="any" value={it.net_weight || ''} onChange={(e) => setItem(i, { net_weight: Number(e.target.value) })} /></td>
                  <td className="py-1.5 pr-2"><Input type="number" min={0} step="any" value={it.gross_weight || ''} onChange={(e) => setItem(i, { gross_weight: Number(e.target.value) })} /></td>
                  <td className="py-1.5 text-right">
                    {!linkedInvoiceId && (
                      <button className="text-slate-300 hover:text-red-500" onClick={() => set({ items: draft.items.filter((_, idx) => idx !== i) })}>✕</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 flex items-center justify-between">
            {linkedInvoiceId
              ? <span className="text-xs text-slate-400">Lines follow the invoice — add or remove items there.</span>
              : <Button variant="secondary" onClick={() => set({ items: [...draft.items, emptyItem()] })}>+ Add Package Line</Button>}
            <div className="text-sm text-slate-600">
              Net: <span className="font-semibold">{fmtQty(totalNet)} kg</span> · Gross: <span className="font-semibold">{fmtQty(totalGross)} kg</span>
            </div>
          </div>
        </Card>

        <Card title="Remarks">
          <Textarea rows={2} value={draft.remarks} onChange={(e) => set({ remarks: e.target.value })} />
        </Card>

        <ErrorText error={save.error ?? remove.error} />

        <div className="flex items-center justify-between">
          <div>
            {!isNew && <Button variant="danger" onClick={() => { if (confirm('Delete this packing list?')) remove.mutate(); }}>Delete</Button>}
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => navigate('/packing-lists')}>Back</Button>
            <Button onClick={() => save.mutate(draft)} disabled={save.isPending || !draft.customer_id || draft.items.length === 0}>
              {save.isPending ? 'Saving…' : isNew ? 'Create Packing List' : 'Save Changes'}
            </Button>
          </div>
        </div>

        <HistoryCard entity="packing-lists" id={id ? Number(id) : undefined} />

        {/* The unsaved-changes dialog. Renders nothing until a
            navigation is actually blocked. */}
        {prompt}
      </div>
    </div>
  );
}
