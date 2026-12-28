import { useEffect, useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  ColourComponent, ColourComposition, Customer, CustomerColour, CustomerColourFull,
  Material, Product, Supplier,
} from '../types';
import {
  Button, Input, Select, SearchSelect, Modal, Field, ErrorText, EmptyState,
  TH_CLASS, CAPTION_CLASS, type SearchOption,
} from './ui';
import { fmtQty } from '../lib/format';

/**
 * A customer's colour and what it is made of (2026-12-28).
 *
 * The header — whose it is, what it is called, the shade it is matched to —
 * and under it the components: masterbatch, vendor, dosage per cent.
 *
 * **Two things only this screen can show**, and they are the reason it exists
 * rather than a flat list of fields. The **total dosage** across the rows, so
 * a blue made of blue plus white reads as 2.1% rather than as 1.8 and 0.3 to
 * be added up by eye. And each row's **kilograms per 1000 pieces**, derived
 * from that product's own weight — which is the figure the floor works in, and
 * which reads as an **em-dash** where the product carries no weight: "nobody
 * has said" is a different claim from "needs none".
 *
 * **The preview is how the fallback is checked.** A row naming no product
 * applies to every product; a row naming one overrides it. Having typed both,
 * *which of them does a job for this product actually read* is the question
 * somebody wants answered before saving, and `GET /api/colours/resolve`
 * answers it with the server's own rule rather than a copy of it here.
 */

type Row = Partial<ColourComponent> & { key: string };

let seq = 0;
const blankRow = (): Row => ({
  key: `new-${++seq}`, product_id: null, material_id: 0, supplier_id: null,
  dosage_pct: 0, notes: '',
});

const rowOf = (i: ColourComponent): Row => ({ ...i, key: `row-${i.id}` });

/** Colour-carrying categories first: that is what a composition is made of. */
const MATERIAL_ORDER: Record<string, number> = { masterbatch: 0, resin: 1, other: 2, packing: 3 };

export default function ColourEditor({
  colour, customers, onClose, onSaved,
}: {
  /** An existing colour, or null for a new one. */
  colour: CustomerColour | null;
  /** Offered only when creating — a saved colour's customer never moves. */
  customers: Customer[];
  onClose: () => void;
  onSaved?: (saved: CustomerColourFull) => void;
}) {
  const qc = useQueryClient();
  const isNew = !colour;

  const [customerId, setCustomerId] = useState<number>(colour?.customer_id ?? 0);
  const [name, setName] = useState(colour?.name ?? '');
  const [shadeRef, setShadeRef] = useState(colour?.shade_ref ?? '');
  const [notes, setNotes] = useState(colour?.notes ?? '');
  const [active, setActive] = useState(colour ? Number(colour.active) === 1 : true);
  const [rows, setRows] = useState<Row[]>([]);
  const [preview, setPreview] = useState<number>(0);
  const [error, setError] = useState('');

  const { data: saved } = useQuery({
    queryKey: ['colour', String(colour?.id ?? 0)],
    queryFn: () => api.get<CustomerColourFull>(`/api/colours/${colour!.id}`),
    enabled: !!colour,
  });
  const { data: products = [] } = useQuery({
    queryKey: ['products', ''], queryFn: () => api.get<Product[]>('/api/products'),
  });
  const { data: materials = [] } = useQuery({
    queryKey: ['master', 'materials', false], queryFn: () => api.get<Material[]>('/api/materials'),
  });
  const { data: suppliers = [] } = useQuery({
    queryKey: ['master', 'suppliers', false], queryFn: () => api.get<Supplier[]>('/api/suppliers'),
  });

  useEffect(() => { if (saved) setRows(saved.items.map(rowOf)); }, [saved]);

  const weightOf = (productId: number | null | undefined) =>
    (productId ? products.find((p) => p.id === productId)?.weight_grams ?? null : null);

  /**
   * The kilograms this row comes to, mirroring the server's `kgPer1000`.
   *
   * A preview of what the save will store rather than a second rule: the
   * figure is **derived on read** there and shown here, so what is on screen
   * is what the server will answer.
   */
  const kgOf = (row: Row): number | null => {
    const weight = Number(weightOf(row.product_id));
    const pct = Number(row.dosage_pct);
    if (!weight || !Number.isFinite(weight) || !Number.isFinite(pct)) return null;
    return Math.round((pct / 100) * weight * 100) / 100;
  };

  const materialOptions = useMemo<SearchOption[]>(() => (
    [...materials]
      .sort((a, b) => (MATERIAL_ORDER[a.category] ?? 9) - (MATERIAL_ORDER[b.category] ?? 9)
        || a.name.localeCompare(b.name))
      .map((m) => ({ value: String(m.id), label: m.name, hint: `${m.category} · ${m.unit}` }))
  ), [materials]);

  const productOptions = useMemo<SearchOption[]>(() => ([
    { value: '', label: '— any product —', sticky: true },
    ...products.map((p) => ({
      value: String(p.id),
      label: p.name,
      hint: [p.color, p.weight_grams ? `${p.weight_grams} g` : 'no weight'].filter(Boolean).join(' · '),
    })),
  ]), [products]);

  const set = (i: number, patch: Partial<Row>) =>
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  /* The rows that will actually be saved — a row with no masterbatch is an
     empty line in the editor, which the server reads the same way. */
  const filled = rows.filter((r) => Number(r.material_id) > 0);
  const totalDosage = Math.round(filled.reduce((n, r) => n + (Number(r.dosage_pct) || 0), 0) * 100) / 100;

  const save = useMutation({
    mutationFn: () => {
      const body = {
        customer_id: customerId,
        name,
        shade_ref: shadeRef,
        notes,
        active: active ? 1 : 0,
        items: filled.map((r) => ({
          product_id: r.product_id ?? null,
          material_id: r.material_id,
          supplier_id: r.supplier_id ?? null,
          dosage_pct: r.dosage_pct,
          notes: r.notes ?? '',
        })),
      };
      return colour
        ? api.put<CustomerColourFull>(`/api/colours/${colour.id}`, body)
        : api.post<CustomerColourFull>('/api/colours', body);
    },
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['colours'] });
      qc.invalidateQueries({ queryKey: ['colour-names'] });
      qc.invalidateQueries({ queryKey: ['customer-summary'] });
      onSaved?.(data);
      onClose();
    },
    onError: (e: Error) => setError(e.message),
  });

  /**
   * What a job for this product would read — the server's own resolution,
   * asked rather than reproduced. Only once the colour exists: the rule reads
   * what is **stored**, so on an unsaved one it would answer about rows that
   * are not there yet and say the opposite of what is on screen.
   */
  const { data: resolved } = useQuery({
    queryKey: ['colour-resolve', String(colour?.id ?? 0), String(preview), name],
    queryFn: () => api.get<ColourComposition>(
      `/api/colours/resolve?customer_id=${customerId}&color=${encodeURIComponent(name)}&product_id=${preview}`,
    ),
    enabled: !!colour && preview > 0 && !!name.trim(),
  });

  const canSave = customerId > 0 && !!name.trim() && !save.isPending;

  return (
    <Modal title={colour ? `Colour — ${colour.name}` : 'New colour'} onClose={onClose} wide="xl">
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Customer *">
            {/* Frozen once saved: re-pointing a colour at another buyer would
                hand one customer's approved shade to another, and every
                document line naming it would quietly stop resolving. A colour
                for a second buyer is a second colour. */}
            {isNew ? (
              <SearchSelect
                value={customerId ? String(customerId) : ''}
                onChange={(v) => setCustomerId(Number(v) || 0)}
                options={customers.map((c) => ({
                  value: String(c.id), label: c.name, hint: c.city || undefined,
                }))}
                placeholder="Whose colour is this…"
              />
            ) : (
              <div className="py-1.5 text-sm text-slate-700">{colour!.customer_name}</div>
            )}
          </Field>
          <Field label="Colour *">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Bisleri Blue" />
            <div className="mt-1 text-xs text-slate-400">As the documents spell it</div>
          </Field>
          <Field label="Shade reference">
            <Input value={shadeRef} onChange={(e) => setShadeRef(e.target.value)} placeholder="Pantone 300 C" />
            <div className="mt-1 text-xs text-slate-400">Pantone, RAL or the buyer&rsquo;s own</div>
          </Field>
          <Field label="In use">
            <label className="flex items-center gap-2 py-1.5 text-sm text-slate-700">
              <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
              <span>{active ? 'Offered on new lines' : 'Retired — not offered or matched'}</span>
            </label>
          </Field>
          <div className="sm:col-span-2 lg:col-span-4">
            <Field label="Notes">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Anything worth knowing about this shade" />
            </Field>
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-baseline gap-2">
            <span className={CAPTION_CLASS}>Composition</span>
            <span className="text-xs text-slate-400">
              Dosage is per cent of the piece&rsquo;s total weight. A row naming no product applies to every product.
            </span>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="w-56 pb-2 pr-2">Product</th>
                <th className="pb-2 pr-2">Masterbatch *</th>
                <th className="w-44 pb-2 pr-2">Vendor</th>
                <th className="w-24 pb-2 pr-2 text-right">Dosage %</th>
                <th className="w-28 pb-2 pr-2 text-right">kg / 1000</th>
                <th className="pb-2 pr-2">Notes</th>
                <th className="w-8 pb-2" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-3 text-sm text-slate-400">
                    No components yet — a colour with none is a name and nothing else.
                  </td>
                </tr>
              )}
              {rows.map((r, i) => {
                const kg = kgOf(r);
                return (
                  <tr key={r.key} className="border-t border-slate-100 align-top">
                    <td className="py-2 pr-2">
                      <SearchSelect
                        value={r.product_id ? String(r.product_id) : ''}
                        onChange={(v) => set(i, { product_id: Number(v) || null })}
                        options={productOptions}
                        placeholder="Any product"
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <SearchSelect
                        value={r.material_id ? String(r.material_id) : ''}
                        onChange={(v) => set(i, { material_id: Number(v) || 0 })}
                        options={materialOptions}
                        placeholder="Which masterbatch…"
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <Select
                        value={r.supplier_id ? String(r.supplier_id) : ''}
                        onChange={(e) => set(i, { supplier_id: Number(e.target.value) || null })}
                      >
                        <option value="">— not stated —</option>
                        {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </Select>
                    </td>
                    <td className="py-2 pr-2">
                      <Input
                        type="number" min={0} max={100} step="any"
                        className="w-full text-right tabular-nums"
                        value={r.dosage_pct ?? ''}
                        onChange={(e) => set(i, { dosage_pct: e.target.value === '' ? 0 : Number(e.target.value) })}
                      />
                    </td>
                    {/* An em-dash, never 0: a row naming no product has no
                        weight to apply to, and a product with none has not
                        been measured. Both are absences rather than figures. */}
                    <td className="py-2 pr-2 text-right tabular-nums text-slate-600">
                      {kg === null
                        ? <span className="text-slate-300" title={
                            r.product_id ? 'This product has no weight recorded' : 'A row for any product has no one weight to apply to'
                          }>—</span>
                        : fmtQty(kg)}
                    </td>
                    <td className="py-2 pr-2">
                      <Input value={r.notes ?? ''} onChange={(e) => set(i, { notes: e.target.value })} placeholder="—" />
                    </td>
                    <td className="py-2 text-right">
                      <button
                        type="button"
                        onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                        className="text-slate-300 transition-colors hover:text-red-500 focus:text-red-500 focus:outline-none"
                        aria-label="Remove this component"
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button variant="ghost" onClick={() => setRows((prev) => [...prev, blankRow()])}>
              + Add a component
            </Button>
            {filled.length > 1 && (
              <span className="text-sm text-slate-500 tabular-nums">
                <span className={`${CAPTION_CLASS} mr-1 text-slate-400`}>total dosage</span>
                <span className="font-medium text-slate-900">{totalDosage}%</span>
              </span>
            )}
          </div>
        </div>

        {/* The fallback, checked against the server's own rule rather than a
            copy of it. Only on a saved colour: it reads what is stored. */}
        {!isNew && (
          <div className="rounded-lg bg-slate-50 p-3 ring-1 ring-inset ring-slate-200">
            <div className="flex flex-wrap items-center gap-2">
              <span className={CAPTION_CLASS}>What a job would read</span>
              <Select
                className="w-64"
                value={preview ? String(preview) : ''}
                onChange={(e) => setPreview(Number(e.target.value) || 0)}
              >
                <option value="">Pick a product…</option>
                {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </div>
            {preview > 0 && resolved && (
              <div className="mt-2 text-sm">
                {resolved.owner === 'none' ? (
                  <span className="text-amber-700">
                    Nothing — this colour has no components for that product, and none that apply to every product.
                  </span>
                ) : (
                  <>
                    <div className="mb-1 text-xs text-slate-500">
                      {resolved.owner === 'product'
                        ? 'That product has components of its own, so these are the ones in force.'
                        : 'That product has none of its own, so the rows for any product answer.'}
                    </div>
                    <ul className="space-y-0.5 text-slate-700">
                      {resolved.items.map((it) => (
                        <li key={it.id} className="tabular-nums">
                          {it.material_name}
                          {it.supplier_name && <span className="text-slate-400"> · {it.supplier_name}</span>}
                          <span className="font-medium"> · {it.dosage_pct}%</span>
                          {it.kg_per_1000 !== null && (
                            <span className="text-slate-400"> · {fmtQty(it.kg_per_1000)} kg / 1000</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
            {preview > 0 && !resolved && <EmptyState message="Working it out…" />}
          </div>
        )}

        {error && <ErrorText error={error} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => { setError(''); save.mutate(); }} disabled={!canSave}>
            {save.isPending ? 'Saving…' : colour ? 'Save changes' : 'Create colour'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
