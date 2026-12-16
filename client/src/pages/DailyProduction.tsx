import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { Product, ProductionLot, ProductionLotSummary } from '../types';
import {
  PageHeader, Card, Button, Input, Select, EmptyState, Pagination, DownloadButton,
  TH_CLASS, CAPTION_CLASS,
} from '../components/ui';
import { SHIFTS } from '../components/DocFields';
import { ProductionLotForm } from '../components/ProductionLotForm';
import { AllocateLot } from '../components/AllocateLot';
import { fmtDate, fmtQty } from '../lib/format';
import { useUrlFilter } from '../lib/useUrlFilter';
import { usePagedList, PAGE_SIZE } from '../lib/usePagedList';
import { useCan } from '../App';

/**
 * The daily production register (2026-12-15).
 *
 * What the lines made, shift by shift, and how much of it is committed to a
 * customer. Recording and allocating are **two acts and two controls**, which
 * is the brief's own *"keep production recording separate from customer-order
 * allocation"* — and is also what lets a shift be written down at the end of
 * it, before anybody has decided whose goods they are.
 *
 * The one figure to read the table by is **Unallocated**: it is what is made
 * and committed to nobody, and it is the same number the Finished Goods shelf
 * and the Product Planning strip state, because all three derive it from the
 * same subtraction rather than keeping it.
 */

const shiftLabel = (v: string) => SHIFTS.find((s) => s.value === v)?.label ?? v;

function Totals({ summary }: { summary: ProductionLotSummary }) {
  return (
    <div className="ml-auto flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm">
      <span className="text-slate-500">
        {summary.lots} {summary.lots === 1 ? 'entry' : 'entries'}
      </span>
      {([
        ['produced', summary.produced],
        ['good', summary.good],
        ['allocated', summary.allocated],
      ] as const).map(([label, n]) => (
        <span key={label} className="tabular-nums">
          <span className={`${CAPTION_CLASS} mr-1 text-slate-400`}>{label}</span>
          <span className="font-medium text-slate-900">{fmtQty(n)}</span>
        </span>
      ))}
      {summary.unallocated > 0 && (
        <span className="tabular-nums">
          <span className={`${CAPTION_CLASS} mr-1 text-amber-600`}>unallocated</span>
          <span className="font-medium text-amber-700">{fmtQty(summary.unallocated)}</span>
        </span>
      )}
    </div>
  );
}

export default function DailyProductionPage() {
  const can = useCan();
  const mayRecord = can('output', 'full');
  const qc = useQueryClient();
  const [from, setFrom] = useUrlFilter('from');
  const [to, setTo] = useUrlFilter('to');
  const [productId, setProductId] = useUrlFilter('product_id');
  const [colour, setColour] = useUrlFilter('color');
  const [shift, setShift] = useUrlFilter('shift');
  const [recording, setRecording] = useState(false);
  const [editing, setEditing] = useState<ProductionLot | null>(null);
  const [allocating, setAllocating] = useState<ProductionLot | null>(null);

  const query = new URLSearchParams();
  if (from) query.set('from', from);
  if (to) query.set('to', to);
  if (productId) query.set('product_id', productId);
  if (colour) query.set('color', colour);
  if (shift) query.set('shift', shift);

  const list = usePagedList<ProductionLot, ProductionLotSummary>(
    ['production-lots', query.toString()],
    `/api/production-lots?${query.toString()}`,
  );
  const { data: products = [] } = useQuery({
    queryKey: ['products', ''], queryFn: () => api.get<Product[]>('/api/products'),
  });

  const filtered = !!(from || to || productId || colour || shift);

  /** Open the allocation step on the lot as the server holds it, with its own set. */
  const openAllocation = async (id: number) => {
    const lot = await api.get<ProductionLot>(`/api/production-lots/${id}`);
    setAllocating(lot);
  };

  const remove = async (lot: ProductionLot) => {
    const extra = lot.allocated > 0
      ? `\n\n${fmtQty(lot.allocated)} is allocated to work orders and goes with it, so those jobs will show that much less made.`
      : '';
    if (!confirm(`Delete this production entry?${extra}`)) return;
    await api.del(`/api/production-lots/${lot.id}`);
    for (const key of ['production-lots', 'product-plan', 'order-lines', 'orders',
      'work-orders', 'finished-goods', 'dashboard']) {
      qc.invalidateQueries({ queryKey: [key] });
    }
  };

  return (
    <div>
      <PageHeader
        title="Daily Production"
        subtitle="What each shift made, and how much of it is committed to a customer"
        actions={mayRecord
          ? <Button onClick={() => setRecording(true)}>+ Record production</Button>
          : undefined}
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input type="date" className="w-40" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span className="text-sm text-slate-400">to</span>
        <Input type="date" className="w-40" value={to} onChange={(e) => setTo(e.target.value)} />
        <Select className="w-56" value={productId} onChange={(e) => setProductId(e.target.value)}>
          <option value="">All products</option>
          {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Input
          className="w-40"
          placeholder="Colour…"
          value={colour}
          onChange={(e) => setColour(e.target.value)}
        />
        <Select className="w-36" value={shift} onChange={(e) => setShift(e.target.value)}>
          <option value="">All shifts</option>
          {SHIFTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </Select>
        <DownloadButton href={`/api/production-lots/export${query.toString() ? `?${query}` : ''}`} />
        {list.summary && <Totals summary={list.summary} />}
      </div>

      <Card className="overflow-x-auto">
        {list.rows.length === 0 ? (
          <EmptyState message={filtered
            ? 'Nothing matches those filters.'
            : 'No production recorded yet. Record a shift to start.'} />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Date</th>
                <th className="pb-2 pr-3">Shift</th>
                <th className="pb-2 pr-3">Product</th>
                <th className="pb-2 pr-3">Colour</th>
                <th className="pb-2 pr-3 text-right">Produced</th>
                <th className="pb-2 pr-3 text-right">Rejected</th>
                <th className="pb-2 pr-3 text-right">Good</th>
                <th className="pb-2 pr-3 text-right">Allocated</th>
                <th className="pb-2 pr-3 text-right">Unallocated</th>
                <th className="pb-2 pr-3">Recorded by</th>
                {mayRecord && <th className="pb-2" />}
              </tr>
            </thead>
            <tbody>
              {list.rows.map((r) => (
                <tr key={r.id} className="border-b border-slate-100 align-top last:border-0 hover:bg-slate-50">
                  <td className="whitespace-nowrap py-2 pr-3">{fmtDate(r.date)}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                    {r.shift ? shiftLabel(r.shift) : <span className="text-slate-300">—</span>}
                  </td>
                  <td className="py-2 pr-3">
                    {r.product_name}
                    {r.remarks && (
                      <span className={`ml-1 ${CAPTION_CLASS} text-slate-400`} title={r.remarks}>note</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                    {r.color || <span className="text-slate-300">—</span>}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{fmtQty(r.qty_produced)}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums text-slate-500">
                    {r.qty_rejected ? fmtQty(r.qty_rejected) : <span className="text-slate-300">0</span>}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right font-medium tabular-nums">{fmtQty(r.good)}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums text-slate-500">{fmtQty(r.allocated)}</td>
                  {/*
                    Amber where there is something to do with it. Goods made
                    and committed to nobody are the one figure on this page
                    that asks for an action.
                  */}
                  <td className={`whitespace-nowrap py-2 pr-3 text-right tabular-nums ${
                    r.unallocated > 0 ? 'font-semibold text-amber-700' : 'text-slate-300'
                  }`}>
                    {fmtQty(r.unallocated)}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                    {r.created_by_name || <span className="text-slate-300">—</span>}
                  </td>
                  {mayRecord && (
                    <td className="whitespace-nowrap py-2 text-right">
                      <button type="button" className="text-xs text-brand-600 hover:underline"
                        onClick={() => void openAllocation(r.id)}>Allocate</button>
                      <button type="button" className="ml-3 text-xs text-slate-500 hover:underline"
                        onClick={() => setEditing(r)}>Edit</button>
                      <button type="button" className="ml-3 text-xs text-slate-400 hover:text-red-500 hover:underline"
                        onClick={() => void remove(r)}>Delete</button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <Pagination page={list.page} pages={list.pages} total={list.total} limit={PAGE_SIZE}
          onPage={list.setPage} noun="entries" />
      </Card>

      <p className="mt-3 text-xs text-slate-500">
        Allocating writes an ordinary shift entry against each work order, so what a job has made —
        on <Link to="/product-planning" className="text-brand-600 hover:underline">Product Planning</Link>,
        the order book and the job itself — moves by exactly what was allocated and by nothing else.
        What is left over sits on the <Link to="/finished-goods" className="text-brand-600 hover:underline">Finished Goods</Link> shelf.
      </p>

      {recording && (
        <ProductionLotForm
          onClose={() => setRecording(false)}
          onSaved={(saved) => { setRecording(false); setAllocating(saved); }}
        />
      )}
      {editing && (
        <ProductionLotForm
          lot={editing}
          onClose={() => setEditing(null)}
          onSaved={() => setEditing(null)}
        />
      )}
      {allocating && (
        <AllocateLot lot={allocating} onClose={() => setAllocating(null)} />
      )}
    </div>
  );
}
