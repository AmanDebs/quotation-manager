import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { EligibleJob, ProductionLot } from '../types';
import { Button, EmptyState, ErrorText, Input, Modal, TH_CLASS, CAPTION_CLASS } from './ui';
import { fmtDate, fmtQty } from '../lib/format';

/**
 * Who this shift's goods are for (2026-12-15).
 *
 * The second half of Daily Production, and deliberately a **separate act**
 * from recording it: what the line made is a fact, and which customer gets it
 * is a decision — the brief's own *"keep production recording separate from
 * customer-order allocation"*.
 *
 * Three rules are on screen rather than only on the server, so the form can
 * never offer a figure the save would refuse:
 *
 * - never more than the lot has left, which the running total states live;
 * - never more than a job still has to make, which caps its own box;
 * - partial is normal — most shifts are.
 *
 * The suggestion fills the boxes **oldest pending order first** and then gets
 * out of the way: every figure stays typed into a box somebody can change, and
 * nothing is saved until Save. A suggestion that saved itself would be an
 * automatic allocation, which is not what allocating goods to a customer is.
 */
export function AllocateLot({ lot, onClose }: { lot: ProductionLot; onClose: () => void }) {
  const qc = useQueryClient();
  const [qty, setQty] = useState<Record<number, number>>(
    () => Object.fromEntries((lot.allocations ?? []).map((a) => [a.work_order_id, a.qty])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const { data: jobs = [], isPending } = useQuery({
    queryKey: ['lot-options', String(lot.id)],
    queryFn: () => api.get<EligibleJob[]>(`/api/production-lots/${lot.id}/options`),
  });

  /*
   * The room on a job is its own balance **plus what this lot already gave
   * it**, because saving replaces this lot's allocations — the same rule the
   * server's guard applies, stated here so the cap on the box and the refusal
   * behind it can never disagree.
   *
   * On a **closed** job the room is exactly what it already holds: somebody
   * cancelled or completed it after this lot gave to it, so the line is here
   * to be read and cleared rather than raised. Offering a penny more would be
   * the form offering what the save refuses.
   */
  const roomOn = (j: EligibleJob) => (j.closed ? j.allocated : Math.max(0, j.remaining + j.allocated));

  const allocated = useMemo(
    () => Object.values(qty).reduce((n, v) => n + (Number(v) || 0), 0),
    [qty],
  );
  const spare = Math.round((lot.good - allocated) * 100) / 100;
  const over = spare < -0.001;

  const set = (id: number, v: number) =>
    setQty((m) => ({ ...m, [id]: Number.isFinite(v) && v > 0 ? v : 0 }));

  const suggest = async () => {
    setError('');
    try {
      const rows = await api.get<{ work_order_id: number; qty: number }[]>(
        `/api/production-lots/${lot.id}/suggest`,
      );
      setQty(Object.fromEntries(rows.map((r) => [r.work_order_id, r.qty])));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not work out a suggestion.');
    }
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await api.post(`/api/production-lots/${lot.id}/allocations`, {
        lines: Object.entries(qty)
          .map(([id, q]) => ({ work_order_id: Number(id), qty: Number(q) || 0 }))
          .filter((l) => l.qty > 0),
      });
      // Everything that reads what a job has made moves with this, because an
      // allocation *is* a shift entry: the plan, the order book, the job list,
      // the shelf and the dashboard all read the same rows.
      for (const key of ['production-lots', 'product-plan', 'order-lines', 'orders',
        'work-orders', 'finished-goods', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [key] });
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={`Allocate — ${lot.product_name}${lot.color ? ` · ${lot.color}` : ''}`} onClose={onClose} wide>
      {/*
        Available, allocated and unallocated, stated live. The brief asks for
        all three to be clear, and they are the figures the two ceilings are
        read against.
      */}
      <div className="mb-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm">
        <span>
          <span className={`${CAPTION_CLASS} mr-1 text-slate-400`}>good</span>
          <span className="font-medium tabular-nums text-slate-900">{fmtQty(lot.good)}</span>
        </span>
        <span>
          <span className={`${CAPTION_CLASS} mr-1 text-slate-400`}>allocated</span>
          <span className="font-medium tabular-nums text-slate-900">{fmtQty(allocated)}</span>
        </span>
        <span>
          <span className={`${CAPTION_CLASS} mr-1 text-slate-400`}>unallocated</span>
          <span className={`font-medium tabular-nums ${over ? 'text-red-600' : 'text-slate-900'}`}>
            {fmtQty(spare)}
          </span>
        </span>
        {over && (
          <span className="text-xs font-medium text-red-600">
            That is more than this shift made.
          </span>
        )}
        <Button variant="secondary" className="ml-auto" onClick={suggest} disabled={saving || !jobs.length}>
          Suggest oldest first
        </Button>
      </div>

      {isPending ? (
        <div className="py-6 text-center text-sm text-slate-400">Loading…</div>
      ) : jobs.length === 0 ? (
        /*
          Not a fault: production of something nobody has ordered is exactly
          what unallocated output is for, and it sits on the shelf until an
          order for it is booked.
        */
        <EmptyState message={`No pending work order is waiting for ${lot.product_name}${lot.color ? ` in ${lot.color}` : ''}. This production stays unallocated, on the Finished Goods shelf.`} />
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className={TH_CLASS}>
              <th className="pb-2 pr-3">Customer</th>
              <th className="pb-2 pr-3">Work order</th>
              <th className="pb-2 pr-3">Sales order</th>
              <th className="pb-2 pr-3 text-right">Ordered</th>
              <th className="pb-2 pr-3 text-right">Made</th>
              <th className="pb-2 pr-3 text-right">Pending</th>
              <th className="pb-2 text-right">Allocate</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => {
              const room = roomOn(j);
              const v = qty[j.work_order_id] ?? 0;
              return (
                <tr key={j.work_order_id} className="border-b border-slate-100 last:border-0">
                  <td className="py-2 pr-3">{j.customer_name}</td>
                  {/*
                    * The cell wraps and the **number** does not: a document
                    * number is one word, and with `nowrap` on the cell itself
                    * the clause under it could not wrap to pay for its own
                    * width — measured, it pushed a 644px table to 780 inside a
                    * 672px dialog, and a table read across must not scroll
                    * sideways.
                    */}
                  <td className="py-2 pr-3">
                    <span className="whitespace-nowrap">{j.work_order_number}</span>
                    {/*
                      * Somebody closed this job after the lot gave to it. The
                      * row is drawn so the allocation can be read and cleared
                      * rather than vanishing on the next save, so it has to
                      * say why its ceiling is what it is.
                      */}
                    {/*
                      * Written out rather than `CAPTION_CLASS` with
                      * `normal-case` after it: two case utilities of equal
                      * specificity are settled by stylesheet order rather than
                      * by which was written last — the `setsWidth()` trap —
                      * and uppercasing a sentence makes it shout. Caught by
                      * rendering it.
                      */}
                    {j.closed && (
                      <div className="max-w-[9rem] text-[10px] font-normal leading-tight text-amber-700">
                        {j.closed} — only the {fmtQty(j.allocated)} already allocated can stay
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                    {j.order_number}
                    <span className={`ml-1 ${CAPTION_CLASS} text-slate-400`}>{fmtDate(j.order_date)}</span>
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{fmtQty(j.ordered)}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums text-slate-500">{fmtQty(j.made)}</td>
                  {/* Nothing is pending on a closed job; the box says the ceiling. */}
                  <td className="whitespace-nowrap py-2 pr-3 text-right font-medium tabular-nums">
                    {j.closed ? <span className="text-slate-300">—</span> : fmtQty(room)}
                  </td>
                  <td className="py-2 text-right">
                    <Input
                      type="number"
                      min={0}
                      max={room}
                      step="any"
                      className={`w-32 text-right tabular-nums ${v > room + 0.001 ? 'border-red-300 bg-red-50' : ''}`}
                      value={v || ''}
                      onChange={(e) => set(j.work_order_id, Number(e.target.value))}
                      title={
                        v > room + 0.001
                          ? j.closed
                            ? `${j.work_order_number} ${j.closed}, so no more than the ${fmtQty(room)} already allocated can stay on it`
                            : `${j.work_order_number} has only ${fmtQty(room)} left to make`
                          : undefined
                      }
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {error && <ErrorText error={error} />}
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button
          onClick={save}
          disabled={saving || over || jobs.some((j) => (qty[j.work_order_id] ?? 0) > roomOn(j) + 0.001)}
        >
          {saving ? 'Saving…' : 'Save allocation'}
        </Button>
      </div>
    </Modal>
  );
}
