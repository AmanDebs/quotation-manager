import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { Location, ProductionLot, Product } from '../types';
import { Button, ErrorText, Field, Input, Modal, Select, Textarea, SearchSelect, FIELD_GRID } from './ui';
import { SHIFTS } from './DocFields';
import { fmtQty, today } from '../lib/format';

/**
 * Record what a shift made (2026-12-15).
 *
 * A lot is one product in one colour on one shift — **no customer**, which is
 * the whole point: until this, production could only be booked against one
 * job, so the floor had to know who the goods were for before it could write
 * the shift down. Who gets them is the next step and a separate act.
 *
 * **Good is shown and never typed.** It is produced less rejected, derived
 * here exactly as the server derives it, so the figure on the form is the
 * figure that will be stored and there is no third number to disagree with the
 * two it comes from.
 */
export function ProductionLotForm({ lot, onClose, onSaved }: {
  lot?: ProductionLot;
  onClose: () => void;
  onSaved: (saved: ProductionLot) => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState({
    date: lot?.date ?? today(),
    shift: lot?.shift ?? '',
    product_id: lot?.product_id ?? 0,
    color: lot?.color ?? '',
    location_id: lot?.location_id ?? null as number | null,
    qty_produced: lot?.qty_produced ?? 0,
    qty_rejected: lot?.qty_rejected ?? 0,
    remarks: lot?.remarks ?? '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (patch: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...patch }));

  const { data: products = [] } = useQuery({
    queryKey: ['products', ''], queryFn: () => api.get<Product[]>('/api/products'),
  });
  const { data: locations = [] } = useQuery({
    queryKey: ['master', 'locations', false], queryFn: () => api.get<Location[]>('/api/locations'),
  });
  /*
   * The colours this product is actually ordered in, **measured on the
   * server**: the order book is paged, so a list built from a page of it would
   * offer the colours on page one and hide the rest. It matters more than
   * usual here — allocation matches the colour exactly, so a colour typed from
   * memory would produce a lot nothing can be allocated to.
   */
  const { data: colours = [] } = useQuery({
    queryKey: ['lot-colours', String(draft.product_id)],
    queryFn: () => api.get<string[]>(`/api/production-lots/colours?product_id=${draft.product_id}`),
    enabled: draft.product_id > 0,
  });

  // Changing the product invalidates the colour, which belongs to the product.
  useEffect(() => {
    if (draft.product_id > 0 && draft.color && colours.length && !colours.includes(draft.color)) {
      set({ color: '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.product_id, colours.join('|')]);

  const good = Math.round((Number(draft.qty_produced || 0) - Number(draft.qty_rejected || 0)) * 100) / 100;
  const canSave = !!draft.date && draft.product_id > 0 && Number(draft.qty_produced) > 0
    && Number(draft.qty_rejected) >= 0 && Number(draft.qty_rejected) <= Number(draft.qty_produced);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const saved = lot
        ? await api.put<ProductionLot>(`/api/production-lots/${lot.id}`, draft)
        : await api.post<ProductionLot>('/api/production-lots', draft);
      qc.invalidateQueries({ queryKey: ['production-lots'] });
      qc.invalidateQueries({ queryKey: ['product-plan'] });
      qc.invalidateQueries({ queryKey: ['finished-goods'] });
      onSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  const locked = !!lot && lot.allocated > 0;

  return (
    <Modal title={lot ? `Production — ${lot.date}` : 'Record production'} onClose={onClose} wide>
      <div className={FIELD_GRID}>
        {/* Not in the future: a shift that has not run is a plan, not a record. */}
        <Field label="Date *">
          <Input type="date" max={today()} value={draft.date} onChange={(e) => set({ date: e.target.value })} />
        </Field>
        <Field label="Shift">
          <Select value={draft.shift} onChange={(e) => set({ shift: e.target.value })}>
            <option value="">— not recorded —</option>
            {SHIFTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            {/*
              A shift this build no longer offers is kept on the row it is
              already on — the `unitOptions` rule, and the reason the A and B
              already in the book are never rewritten.
            */}
            {draft.shift && !SHIFTS.some((s) => s.value === draft.shift) && (
              <option value={draft.shift}>{draft.shift} — not on the list</option>
            )}
          </Select>
        </Field>
        <Field label="Product *">
          <SearchSelect
            value={draft.product_id ? String(draft.product_id) : ''}
            onChange={(v) => set({ product_id: Number(v) || 0 })}
            disabled={locked}
            options={products
              .filter((p) => p.made_here !== 0)
              .map((p) => ({
                value: String(p.id),
                label: p.name,
                hint: [p.color, p.pcs_per_pack ? `${p.pcs_per_pack}/box` : ''].filter(Boolean).join(' · '),
              }))}
            placeholder="Which product…"
          />
        </Field>
        <Field label="Colour">
          <Select value={draft.color} onChange={(e) => set({ color: e.target.value })} disabled={locked}>
            <option value="">— no colour —</option>
            {colours.filter(Boolean).map((c) => <option key={c} value={c}>{c}</option>)}
            {draft.color && !colours.includes(draft.color) && (
              <option value={draft.color}>{draft.color}</option>
            )}
          </Select>
        </Field>
        <Field label="Plant">
          <Select
            value={draft.location_id ?? ''}
            onChange={(e) => set({ location_id: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">— not recorded —</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
        <Field label="Produced *">
          <Input
            type="number" min={0} step="any" className="text-right tabular-nums"
            value={draft.qty_produced || ''}
            onChange={(e) => set({ qty_produced: Number(e.target.value) })}
          />
        </Field>
        <Field label="Rejected">
          <Input
            type="number" min={0} max={draft.qty_produced || undefined} step="any"
            className="text-right tabular-nums"
            value={draft.qty_rejected || ''}
            onChange={(e) => set({ qty_rejected: Number(e.target.value) })}
          />
        </Field>
        {/* Derived, not typed — produced less rejected, the server's own rule. */}
        <Field label="Good">
          <div className="flex h-[30px] items-center justify-end rounded-lg bg-slate-50 px-3 text-sm font-medium tabular-nums text-slate-900 ring-1 ring-inset ring-slate-200">
            {fmtQty(good)}
          </div>
          <p className="mt-1 text-xs text-slate-500">Produced less rejected.</p>
        </Field>
        <div className="sm:col-span-2">
          <Field label="Remarks">
            <Textarea rows={2} value={draft.remarks} onChange={(e) => set({ remarks: e.target.value })} />
          </Field>
        </div>
      </div>

      {locked && (
        <p className="mt-3 text-xs text-amber-700">
          {fmtQty(lot!.allocated)} of this production is allocated to work orders, so its product and
          colour are settled — clear the allocations to change them. The quantities can still be
          corrected, down to what is already given out.
        </p>
      )}
      {error && <ErrorText error={error} />}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button onClick={save} disabled={saving || !canSave}>
          {saving ? 'Saving…' : lot ? 'Save' : 'Record it'}
        </Button>
      </div>
    </Modal>
  );
}
