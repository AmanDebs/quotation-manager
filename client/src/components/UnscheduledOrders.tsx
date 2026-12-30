import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { UnscheduledOrder } from '../types';
import { Card, ErrorText, DateCell, TH_CLASS } from './ui';
import { fmtDate, fmtMoney } from '../lib/format';
import { useCan } from '../App';

/**
 * The orders on *Yet to be scheduled* that can actually be given a date
 * (2026-12-28, the client: *"Easier way to input schedule date. Let's skip the
 * overall work order update — directly update schedule in SO and WO gets
 * updated. It can be directly updated in the 'yet to be scheduled report'."*).
 *
 * The pivot above answers *how much is waiting*; a cell of it is several
 * proformas across one customer, one SPOC and one currency, so there is
 * nothing there to type a date into. These are the rows behind it, one order
 * each.
 *
 * **Pick a date and it is saved**, and the row then leaves the list, which is
 * the loop worth having: the figure above drops with it. No dialog per row —
 * that is the thing that would make this *not* easier, which is the whole
 * complaint — so what the press will do is on the row before it and on the
 * cell's own hover.
 */

/**
 * Why there is **no job to schedule** on this order, or `null` where there is.
 *
 * It used to mean *cannot be given a date at all*, and such a row was drawn
 * with its reason and no box — which left a bought-in order stuck on this
 * sheet for ever, since it has no job by nature and nothing else could date
 * it. That was recorded as a pre-existing gap when the schedule press was
 * built; it is closed here (2026-12-31, the client: *"Add the same date
 * editing to the yet to be scheduled sheet"*), because the press the planned
 * sheet gained writes the order's **own** revised production date and so
 * needs no job at all.
 */
function noJobs(o: UnscheduledOrder): string | null {
  if (o.jobs_total === 0) {
    return 'Bought in rather than made here, so there is no work order to date — a date typed here is recorded on the sales order itself.';
  }
  if (o.jobs_plannable === 0) {
    return 'Every job on this order is finished or cancelled — a date typed here is recorded on the sales order itself.';
  }
  return null;
}

export default function UnscheduledOrders({ orders, confirmed }: {
  orders: UnscheduledOrder[];
  /** Proformas in the *Confirmed – not scheduled* column, so the card can say
   * how many of that figure it covers: one at `sent`, `order_confirmed` or
   * `advance_received` has no order booked and therefore nothing to date. */
  confirmed: number;
}) {
  const can = useCan();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<number | null>(null);
  const [error, setError] = useState('');

  const schedule = useMutation({
    mutationFn: ({ id, date }: { id: number; date: string }) =>
      api.post(`/api/orders/${id}/schedule`, { date, release: true }),
    onSuccess: () => {
      setError('');
      setEditing(null);
      // The row leaves this list, the figure above it drops, and the floor's
      // own screens have the dates — so everything that reads either moves.
      for (const key of ['report', 'orders', 'order-lines', 'work-orders', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (e: Error) => setError(e.message),
  });

  /*
   * The other half: an order with no job to schedule is given the date on the
   * **sales order** instead — `revised_date`, the top of `PROD_DATE_SQL` and
   * of `ORDER_DUE`, which is what the planned sheet's own card writes. One
   * card, two acts, because the two orders genuinely differ: where there are
   * jobs, dating and releasing them is the better answer and is left alone.
   */
  const state = useMutation({
    mutationFn: ({ id, date }: { id: number; date: string }) =>
      api.patch(`/api/orders/${id}/production-dates`, { revised_date: date }),
    onSuccess: () => {
      setError('');
      setEditing(null);
      for (const key of ['report', 'orders', 'order-lines', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (e: Error) => setError(e.message),
  });

  // `order: full` is what the route needs. Without it the card is absent
  // rather than drawn with dead cells: the pivot above is the whole of what
  // this tab is for anybody who cannot schedule.
  if (!can('order', 'full') || orders.length === 0) return null;

  return (
    <Card title={`Orders waiting for a production date (${orders.length})`}>
      <p className="px-1 pb-3 text-xs text-slate-500">
        Pick a date and every job on that order is dated to finish by it — each start worked back
        from what that job has left to make — and released to the floor. An order with no job to
        schedule takes the date on the sales order itself, which is what the planned sheet reads.
        Either way the row then moves to <em>Planned for production</em>.
      </p>
      {error && <div className="mb-2"><ErrorText error={error} /></div>}
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-slate-200">
              <th className={`${TH_CLASS} text-left`}>Sales Order</th>
              <th className={`${TH_CLASS} text-left`}>Booked</th>
              <th className={`${TH_CLASS} text-left`}>Customer</th>
              <th className={`${TH_CLASS} text-left`}>SPOC</th>
              <th className={`${TH_CLASS} text-right`}>Lines</th>
              <th className={`${TH_CLASS} text-right`}>Value</th>
              <th className={`${TH_CLASS} pr-4 text-right`}>Jobs</th>
              <th className={`${TH_CLASS} pl-4 text-left`}>Finish by</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => {
              const why = noJobs(o);
              const busy = (schedule.isPending && schedule.variables?.id === o.order_id)
                || (state.isPending && state.variables?.id === o.order_id);
              return (
                <tr key={o.order_id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50/60">
                  <td className="px-2 py-1.5 whitespace-nowrap">
                    <Link to={`/orders/${o.order_id}`} className="font-medium text-brand-700 hover:underline">
                      {o.number}
                    </Link>
                  </td>
                  <td className="px-2 py-1.5 whitespace-nowrap text-slate-500">{fmtDate(o.date)}</td>
                  <td className="max-w-[16rem] truncate px-2 py-1.5" title={o.customer_name}>{o.customer_name}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap text-slate-500">
                    {o.spoc || <span className="text-slate-300">—</span>}
                  </td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{o.lines}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">
                    {fmtMoney(o.total, o.currency)}
                  </td>
                  <td className="px-2 py-1.5 pr-4 text-right tabular-nums whitespace-nowrap">
                    {why ? <span className="text-slate-300">—</span> : o.jobs_plannable}
                  </td>
                  <td className="px-2 py-1.5 pl-4 whitespace-nowrap">
                    {/*
                      * **Every row takes a date**; only what the date does
                      * differs. With jobs it dates and releases them, which is
                      * the fuller act; without, it is recorded on the sales
                      * order, which is the only thing such an order has. The
                      * reason rides the hover and an amber marker beside it,
                      * so the difference is visible rather than silent.
                      */}
                    {busy ? (
                      <span className="text-slate-400">Saving…</span>
                    ) : (
                      <>
                        <DateCell
                          value=""
                          editable
                          pending={false}
                          open={editing === o.order_id}
                          onOpen={() => { setError(''); setEditing(o.order_id); }}
                          onClose={() => setEditing(null)}
                          onChange={(v) => {
                            if (!v) return;
                            (why ? state : schedule).mutate({ id: o.order_id, date: v });
                          }}
                          blank={<span className="text-brand-600">Set</span>}
                          title={why
                            ? `${why} Click to set it.`
                            : `Date all ${o.jobs_plannable} job${o.jobs_plannable === 1 ? '' : 's'} on ${o.number} to finish by this day, and release them to the floor`}
                        />
                        {why && (
                          <span className="ml-1.5 text-[10px] text-amber-700" title={why}>
                            {o.jobs_total === 0 ? 'no job' : 'jobs closed'}
                          </span>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="px-1 pt-2 text-xs text-slate-400">
        {confirmed > orders.length
          ? `${orders.length} of the ${confirmed} under Confirmed – not scheduled are booked and can be dated here; the rest are offers still waiting to be booked as a sales order.`
          : 'Every order here is booked and open with no production date yet.'}
      </p>
    </Card>
  );
}
