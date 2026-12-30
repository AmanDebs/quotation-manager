import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { ScheduledOrder } from '../types';
import { Card, ErrorText, DateCell, TH_CLASS } from './ui';
import { fmtDate, fmtMoney } from '../lib/format';
import { useCan } from '../App';

/**
 * The orders behind *Planned for production*, each with its date editable
 * (2026-12-30, the client: *"I want to change the dates on this page directly
 * and its gets updated everywhere"*).
 *
 * The pivot above answers *how much is planned for when*; a cell of it is
 * several proformas across one customer, one SPOC and one currency, so there
 * is nothing there to type a date into. These are the rows behind it, one
 * order each — `UnscheduledOrders` read the other way, and deliberately the
 * same shape, since the two lists partition one set.
 *
 * **It writes `revised_date`, not the jobs**, which is the one judgement in
 * it. Three reasons, and the first is decisive:
 *
 *  - It is the only field that is certain to move this sheet. `PROD_DATE_SQL`
 *    reads the order's own revised, scheduled and promised dates **ahead of**
 *    the floor's plan, and the backlog import fills them — so on an imported
 *    order, re-scheduling the jobs would change nothing here and the press
 *    would look broken.
 *  - It is the column this sheet's own footnote names.
 *  - It is the top of `ORDER_DUE` as well, so one edit moves the dashboard's
 *    overdue chip and *Deliveries due*, the order book's Promised column and
 *    its *Next due*, and *Yet to be scheduled* — which is what "everywhere"
 *    means for a date somebody plans to.
 *
 * What it deliberately leaves alone is **`promised_date`** — the original
 * promise to the buyer, kept so the slip from it stays visible — and the
 * **jobs**, which are the floor's own plan and are dated on the Work Orders
 * page or by the press on *Yet to be scheduled*. A row says which of the two
 * its current date came from, so nobody overrides the floor without seeing
 * that they are.
 */
const SOURCE: Record<ScheduledOrder['date_source'], string> = {
  revised: 'The revised production date on the sales order',
  scheduled: 'The originally scheduled date on the sales order — a date typed here is recorded as the revised one',
  promised: 'The date promised to the buyer — a date typed here is recorded as the revised production date, so the promise stays readable beside it',
  jobs: "The floor's own plan: the latest finish across this order's jobs. A date typed here is recorded on the sales order and takes precedence over it",
};

export default function ScheduledOrders({ orders }: { orders: ScheduledOrder[] }) {
  const can = useCan();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<number | null>(null);
  const [error, setError] = useState('');

  const save = useMutation({
    mutationFn: ({ id, date }: { id: number; date: string }) =>
      api.patch(`/api/orders/${id}/production-dates`, { revised_date: date }),
    onSuccess: () => {
      setError('');
      setEditing(null);
      // Everything that reads an order's due date is derived from the column
      // just written, so there is nothing to keep in step — only to refetch.
      for (const key of ['report', 'orders', 'order-lines', 'dashboard']) {
        qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (e: Error) => setError(e.message),
  });

  // `order: full` is what the route needs. Without it the card is absent
  // rather than drawn with dead cells — the sibling's rule.
  if (!can('order', 'full') || orders.length === 0) return null;

  return (
    <Card title={`Orders on this sheet (${orders.length})`}>
      <p className="px-1 pb-3 text-xs text-slate-500">
        Pick a date to move an order to another column. It is recorded as that sales order's
        revised production date, which is what this sheet, the dashboard and the order book all
        read — the jobs keep their own dates, which are set on Work Orders.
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
              <th className={`${TH_CLASS} pr-4 text-right`}>Value</th>
              <th className={`${TH_CLASS} pl-4 text-left`}>Planned for</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => {
              const busy = save.isPending && save.variables?.id === o.order_id;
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
                  <td className="px-2 py-1.5 pr-4 text-right tabular-nums whitespace-nowrap">
                    {fmtMoney(o.total, o.currency)}
                  </td>
                  <td className="px-2 py-1.5 pl-4 whitespace-nowrap">
                    {busy ? <span className="text-slate-400">Saving…</span> : (
                      <DateCell
                        value={o.planned}
                        editable
                        pending={false}
                        open={editing === o.order_id}
                        onOpen={() => { setError(''); setEditing(o.order_id); }}
                        onClose={() => setEditing(null)}
                        onChange={(v) => { if (v !== o.planned) save.mutate({ id: o.order_id, date: v }); }}
                        // One column on a card built for changing dates, so
                        // the value says it can be changed rather than waiting
                        // to be hovered over.
                        look="control"
                        title={`${SOURCE[o.date_source]}. Click to change it.`}
                      />
                    )}
                    {/* Whose date this is, so overriding the floor is never
                        silent — the order book's own `plan` marker. */}
                    {o.date_source === 'jobs' && (
                      <span className="ml-1.5 text-[10px] text-amber-700" title={SOURCE.jobs}>plan</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
