import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { Order, OrderStatus, OrderLine, ProductDemand, LineState, OrderPivot as OrderPivotData } from '../types';
import { Button, Select, Input, PageHeader, EmptyState, Card, ExportTabs, ErrorText, Pagination, DownloadButton, SegmentedTabs, TH_CLASS, CAPTION_CLASS, MultiSelectFilter } from '../components/ui';
import { useCompanies } from '../components/CompanySelect';
import { fmtDate, fmtMoney, fmtQty, fmtRate, rateBasis, today, daysBetween } from '../lib/format';
import { usePagedList, PAGE_SIZE, type PagedList } from '../lib/usePagedList';
import { useCan } from '../App';
import { Icon } from '../components/icons';
import OrderImportModal from '../components/OrderImportModal';
import { ColumnFilter, FilteredByStrip, type ColumnFilterValue } from '../components/ColumnFilter';
import { useColumnFilters, type ColumnFilterSpec } from '../lib/useColumnFilters';
import { OrderPivot } from '../components/OrderPivot';

/**
 * The columns of the *Sales order lines* view that carry a header filter, and
 * what each one offers (2026-09-24: *"Is it possible to add filter in header
 * of each column like in excel"*).
 *
 * The labels are the headings' own words and the keys are the server's — one
 * list, because a key the server does not know would draw a control that
 * filters nothing, and there is no error anywhere to say so.
 *
 * Every filter lives in the URL beside the status and the search term, so a
 * filtered book is a link somebody can send. A tick list is **newline**
 * separated rather than comma separated: these are customer names and item
 * descriptions off the client's own book, and *Bisleri International Pvt.
 * Ltd., Kolkata* is one value containing a comma.
 */
const LINE_FILTERS: ColumnFilterSpec[] = [
  { key: 'order_number', label: 'Sales Order', kind: 'values' },
  { key: 'date', label: 'Date', kind: 'dates' },
  { key: 'customer', label: 'Customer', kind: 'values' },
  { key: 'port', label: 'Dest Port', kind: 'values' },
  { key: 'item', label: 'Item', kind: 'values' },
  { key: 'color', label: 'Colour', kind: 'values' },
  { key: 'qty', label: 'Qty', kind: 'numbers' },
  { key: 'sent', label: 'Sent', kind: 'numbers' },
  { key: 'balance', label: 'Balance', kind: 'numbers' },
  { key: 'rate', label: 'Rate', kind: 'numbers' },
  { key: 'start', label: 'Start Date', kind: 'dates' },
  { key: 'end', label: 'End Date', kind: 'dates' },
  { key: 'spoc', label: 'SPOC', kind: 'values' },
  { key: 'state', label: 'State', kind: 'values' },
];

/**
 * A dispatch is recorded from the book (asked for 2026-09-14: "a button to
 * record Dispatch on right side of state on every sales order"). It opens
 * the record-a-dispatch page for that order, behind `dispatch: full`. A
 * cancelled order gets no button, and since 2026-09-20 neither does a
 * *completed* one: `completed` reads **Fully dispatched** and is measured on
 * the dispatch record, so there is nothing left to send. (It kept the button
 * from 2026-09-16, when `completed` was measured on the invoice walk and a
 * fully billed order was exactly the one about to leave.) The lines view
 * also drops it once every line on the page has physically gone.
 */
const recordDispatchUrl = (orderId: number) => `/despatches/new?order=${orderId}`;
const CLOSED: ReadonlySet<string> = new Set(['cancelled', 'completed']);

export const ORDER_STATUSES: OrderStatus[] = [
  'pending', 'confirmed', 'scheduled', 'in_production', 'ready', 'partially_dispatched', 'completed', 'cancelled',
];

/**
 * What a picker offers: `confirmed` — *Work Order* — is **retired, not
 * removed** (2026-09-11), the quotation's own call about `sent`. It meant "a
 * job has been raised", and every order now raises its jobs when it is
 * booked, so the rung says nothing. It stays in `ORDER_STATUSES` — labelled,
 * tinted, filterable, counted on the dashboard — because rows on file still
 * hold it and a status you cannot filter for is a row you cannot find. A
 * picker on such a row keeps it as an option so the control can show what is
 * there; nothing else is ever offered it.
 */
const RETIRED: ReadonlySet<string> = new Set(['confirmed', 'in_production', 'ready']);
export const offeredStatuses = (current?: string): OrderStatus[] =>
  ORDER_STATUSES.filter((s) => !RETIRED.has(s) || s === current);
/**
 * What the list's filter offers (2026-09-20, the client: "add these status
 * checkboxes in sales order filter"): the four the row reads plus Cancelled.
 * A retired status is not offered a box — the client's list has no word for
 * it — but *All statuses*, the default, still shows every row on file.
 */
const FILTER_STATUSES: OrderStatus[] = offeredStatuses();
/**
 * What the picker ticks with nothing asked for (the client: "These 3
 * checkboxes should be clicked by default") — the open book. The server
 * reads a blank as *not completed or cancelled*, so a row holding a retired
 * status is on the list too, though it has no box to tick.
 */
const OPEN_STATUSES: OrderStatus[] = ['pending', 'scheduled', 'partially_dispatched'];

/**
 * The order's vocabulary, where it differs from the value that is stored.
 *
 * `confirmed` reads **Work Order** (Aglo, 2026-09-07): what the desk means by
 * that step is that the job has been raised, not merely that the buyer said
 * yes — the buyer's yes is the proforma's *Order Confirmed*, one document
 * upstream, and two steps called Confirmed on two documents is how the two get
 * read for each other.
 *
 * A **display layer**, deliberately, and the same call the quotation makes in
 * labelling `accepted` as *Proforma Generated*. `orders.status` carries a CHECK
 * constraint listing all eight values, SQLite cannot ALTER one, and renaming
 * the stored string would mean rebuilding the table and rewriting every live
 * row — for wording. The string is also load-bearing in `orderStatus.ts`'s
 * forward-only ladder and in the list filters, none of which changes here.
 *
 * One consequence to know: the spreadsheet export writes the **stored** value,
 * so a downloaded order book says `confirmed` where the screen says Work Order.
 * That is how the export already reads for every status — it writes
 * `in_production`, not "In production" — so it stays uniform rather than
 * gaining one prettified special case.
 */
/*
 * The row reads **Not Scheduled → Scheduled → Partially dispatched → Fully
 * Dispatched** since 2026-09-20 (the client: *"Make this status as Not
 * Scheduled >> Scheduled >> Partially dispatched >> Fully Dispatched"*) —
 * the order line's own vocabulary, read for the whole order. `pending` and
 * `completed` are relabelled; `in_production` and `ready` are retired
 * alongside `confirmed` (folded into Scheduled by the ladder, offered only
 * on a row still holding one) and keep their labels for those rows.
 */
const ORDER_STATUS_LABELS: Record<string, string> = {
  pending: 'Not scheduled',
  confirmed: 'Work Order',
  completed: 'Fully dispatched',
};

export const orderStatusLabel = (s: string) =>
  ORDER_STATUS_LABELS[s] ?? s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

const statusTint: Record<string, string> = {
  pending: 'bg-slate-50 text-slate-700 border-slate-200',
  confirmed: 'bg-blue-50 text-blue-700 border-blue-200',
  scheduled: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  in_production: 'bg-purple-50 text-purple-700 border-purple-200',
  ready: 'bg-teal-50 text-teal-700 border-teal-200',
  partially_dispatched: 'bg-amber-50 text-amber-800 border-amber-200',
  completed: 'bg-green-50 text-green-700 border-green-200',
  cancelled: 'bg-red-50 text-red-700 border-red-200',
};

/** Line state is derived, so it is shown as a label rather than a control. */
const LINE_STATE: Record<LineState, { label: string; className: string }> = {
  not_scheduled: { label: 'Not scheduled', className: 'bg-slate-50 text-slate-600 ring-slate-200' },
  scheduled: { label: 'Scheduled', className: 'bg-blue-50 text-blue-700 ring-blue-200' },
  partially_dispatched: { label: 'Partially dispatched', className: 'bg-amber-50 text-amber-800 ring-amber-200' },
  fully_dispatched: { label: 'Fully dispatched', className: 'bg-green-50 text-green-700 ring-green-200' },
};

type View = 'lines' | 'products' | 'orders' | 'pivot';

const VIEWS: { key: View; label: string }[] = [
  { key: 'lines', label: 'Sales order lines' },
  { key: 'products', label: 'By product' },
  { key: 'orders', label: 'Sales orders' },
  { key: 'pivot', label: 'Pivot' },
];

/**
 * The order book, read three ways.
 *
 * **Order lines** is the default because it is how the desk's own sheet reads —
 * the order number repeating down the rows, one line per item and colour. **By
 * product** folds those same lines up to answer what to run next. **Orders**
 * is the per-order table, kept because it owns the money and the status
 * control, which neither line view should carry.
 *
 * Every figure in the two new views is derived on the server from what has been
 * made, despatched and invoiced. Nothing here is typed, which is why a line's
 * state is a label rather than a dropdown.
 */
export default function OrdersPage() {
  const companies = useCompanies();
  const showCompany = companies.length > 1;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // The view lives in the URL so a filtered product view can be bookmarked and
  // the back button behaves.
  const [search, setSearch] = useSearchParams();
  const view = (search.get('view') as View) ?? 'lines';
  const q = search.get('q') ?? '';
  const setView = (v: View) => {
    const next = new URLSearchParams(search);
    if (v === 'lines') next.delete('view'); else next.set('view', v);
    setSearch(next, { replace: true });
  };
  const setQ = (value: string) => {
    const next = new URLSearchParams(search);
    if (value) next.set('q', value); else next.delete('q');
    setSearch(next, { replace: true });
  };
  /*
   * The pivot's shape — which dimensions and which measure. In the URL like
   * the filters, so a sheet can be bookmarked and sent, and **blank means the
   * server's own default**: the vocabulary rides the answer, so the first
   * request is made without holding any of it.
   */
  const pivotRows = search.get('rows') ?? '';
  const pivotRows2 = search.get('rows2') ?? '';
  const pivotCol = search.get('col') ?? '';
  const pivotMeasure = search.get('measure') ?? '';

  const [companyFilter, setCompanyFilter] = useState('');
  // In the URL rather than component state, so the dashboard's links
  // (`?status=`, `?open=1`) land on the filter they name and a filtered
  // book can be bookmarked. `open` reads `'1'` or nothing.
  const statusFilter = search.get('status') ?? '';
  // `?open=1` is what the dashboard's links say; it is the blank default now
  // (the open book), so the tick that used to set it is gone.
  const openOnly = search.get('open') === '1';
  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value); else next.delete(key);
    setSearch(next, { replace: true });
  };
  const setStatusFilter = (v: string) => setParam('status', v);
  const [exportFilter, setExportFilter] = useState('');
  const [importing, setImporting] = useState(false);
  const can = useCan();
  const canDispatch = can('dispatch', 'full');

  // The header filters, held in the URL — see `useColumnFilters`, which both
  // this page and the Work Orders list read them through.
  const columns = useColumnFilters(LINE_FILTERS);

  const params = new URLSearchParams();
  if (statusFilter) params.set('status', statusFilter);
  if (exportFilter) params.set('export', exportFilter);
  if (companyFilter) params.set('company', companyFilter);
  if (openOnly) params.set('open', '1');
  if (q) params.set('q', q);
  // Carried on every view and on the download, so the spreadsheet holds what
  // the screen held — `lineFilters` on the server reads one set of keys for
  // the lines, the per-product fold and the export alike.
  for (const [k, v] of columns.params) params.set(k, v);
  const query = params.toString();

  /*
   * The shape is not a filter, so it rides its own string — the drill-through
   * out of a cell carries `params` and lands on the lines view, where a
   * `rows=` or `measure=` would mean nothing.
   */
  const shape = new URLSearchParams(params);
  if (pivotRows) shape.set('rows', pivotRows);
  if (pivotRows2) shape.set('rows2', pivotRows2);
  if (pivotCol) shape.set('col', pivotCol);
  if (pivotMeasure) shape.set('measure', pivotMeasure);
  const pivotQuery = shape.toString();

  // `view` rides in each key so that switching views starts at page 1 — page 3
  // of the orders is not page 3 of the lines, and the two share one URL key.
  const orderList = usePagedList<Order>(
    ['orders', view, query], `/api/orders${query ? `?${query}` : ''}`, { enabled: view === 'orders' },
  );
  const lineList = usePagedList<OrderLine>(
    ['order-lines', view, query], `/api/orders/lines${query ? `?${query}` : ''}`, { enabled: view === 'lines' },
  );
  const orders = orderList.rows;
  /*
   * INCO Terms is export-only on the order form, so a domestic book carries it
   * on no row at all and a column empty for ever is worse than no column —
   * the rule the lines view's own Dest Port column follows. Measured over the
   * rows on the page rather than the whole book, which is what the reader can
   * see and is how `anyPort` reads it too.
   */
  const anyInco = orders.some((o) => o.inco_terms);
  const lines = lineList.rows;
  // The per-product view is deliberately not paged: it folds every matching
  // line into one row per product, and a total over one page of lines is not
  // the total. It is bounded by the catalogue rather than by trading volume.
  const { data: demand = [] } = useQuery({
    queryKey: ['order-demand', query],
    queryFn: () => api.get<ProductDemand[]>(`/api/orders/by-product${query ? `?${query}` : ''}`),
    enabled: view === 'products',
  });
  /*
   * Not paged either, and for the same reason: the fold is the answer, and a
   * fold over one page of lines is not the fold. Every filter above reaches
   * it through the same `lineFilters` the list uses, so the sheet states
   * exactly what the lines view beside it holds.
   */
  const { data: pivot } = useQuery({
    queryKey: ['order-pivot', pivotQuery],
    queryFn: () => api.get<OrderPivotData>(`/api/orders/lines/pivot${pivotQuery ? `?${pivotQuery}` : ''}`),
    enabled: view === 'pivot',
  });

  /**
   * How a raw value reads on screen. The page already owns these words for
   * its own pills, which is why the server sends raw keys and leaves the
   * labelling here — one vocabulary, not two.
   */
  const pivotLabel = (dimension: string, value: string) => {
    if (dimension === 'state') return LINE_STATE[value as LineState]?.label ?? value;
    if (dimension === 'status') return orderStatusLabel(value as OrderStatus);
    if (dimension === 'trade') return value === '1' ? 'Export' : 'Domestic';
    return value;
  };

  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) => api.post<Order>(`/api/orders/${id}/status`, { status }),
    onSuccess: (o) => {
      queryClient.invalidateQueries({ queryKey: ['orders'] });
      queryClient.invalidateQueries({ queryKey: ['order', String(o.id)] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
  });

  const t = today();
  /*
   * Judged on the date that stands, which the server derives (`ORDER_DUE`):
   * the order's revised date, else its promised one, else the latest finish
   * across its own jobs. It read `promised_date` alone, so a revision was
   * ignored — and since the form stopped offering either column there was
   * nothing to read on a new order, which is what left this column blank.
   */
  const isOverdue = (o: Order) =>
    !!o.due_date && o.due_date < t && !['completed', 'cancelled'].includes(o.status);

  return (
    <div>
      <PageHeader
        title="Sales Orders"
        subtitle="The sales order book — what's sold, what's in production, what's still to ship"
        actions={
          <div className="flex items-center gap-2">
            <DownloadButton href={`/api/orders/export?view=${view}${view === 'pivot' ? (pivotQuery ? `&${pivotQuery}` : '') : (query ? `&${query}` : '')}`} />
            {/* Booking a backlog is booking orders, so it sits behind the same
                cell as the button beside it. */}
            {can('order', 'full') && (
              <Button variant="secondary" onClick={() => setImporting(true)} className="inline-flex items-center gap-1.5">
                <Icon name="upload" /> Import Orders
              </Button>
            )}
            <Button onClick={() => navigate('/orders/new')}>+ New Sales Order</Button>
          </div>
        }
      />

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <SegmentedTabs value={view} onChange={setView} tabs={VIEWS} />
        <ExportTabs value={exportFilter} onChange={setExportFilter} />
        {showCompany && (
          <Select value={companyFilter} onChange={(e) => setCompanyFilter(e.target.value)} className="max-w-56">
            <option value="">All companies</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>{c.company_name || `Company ${c.id}`}</option>
            ))}
          </Select>
        )}
        <MultiSelectFilter
          options={FILTER_STATUSES.map((s) => ({ key: s, label: orderStatusLabel(s) }))}
          value={statusFilter}
          onChange={setStatusFilter}
          defaultLabel="Open orders"
          defaultKeys={OPEN_STATUSES}
          allLabel="All statuses"
        />
        {/*
          * Shown on every view. It used to be hidden on Orders, because
          * the per-order list could not answer it — which meant a term typed
          * on one tab silently stopped applying when you switched to another.
          * `orderSearchClause` now gives all three the same six columns, so
          * the box means one thing wherever it is used and can always be here.
          */}
        <Input
          className="max-w-64"
          placeholder="Search sales order no., PO no., customer or item…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      <ErrorText error={setStatus.error} />

      <FilteredByStrip
        columns={columns.filtered}
        onClear={(key) => columns.set(key, {})}
        onClearAll={columns.clearAll}
      />

      {view === 'lines' && (
        <LinesTable lines={lines} pager={lineList} filters={{ get: columns.get, set: columns.set, query }} />
      )}
      {view === 'pivot' && (
        <>
          {/*
            * The shape, on its own row rather than among the filters.
            * Four unlabelled selects in the row above read as four more
            * filters — and the shape is the opposite of a filter: it says
            * how what is left is folded, not which lines are left. The
            * vocabulary is the server's, sent with every answer, so there is
            * no second list here to drift from the fold that produced the
            * figures.
            */}
          <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-2">
            <span className={CAPTION_CLASS}>Down the side</span>
            <Select value={pivotRows} onChange={(e) => setParam('rows', e.target.value)} className="max-w-44">
              {(pivot?.dimensions ?? []).map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </Select>
            <Select value={pivotRows2} onChange={(e) => setParam('rows2', e.target.value)} className="max-w-44">
              <option value="">and then by…</option>
              {(pivot?.dimensions ?? []).filter((d) => d.key !== pivotRows)
                .map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </Select>
            <span className={`${CAPTION_CLASS} ml-2`}>Across the top</span>
            <Select value={pivotCol} onChange={(e) => setParam('col', e.target.value)} className="max-w-44">
              <option value="">nothing</option>
              {(pivot?.dimensions ?? []).map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </Select>
            <span className={`${CAPTION_CLASS} ml-2`}>Showing</span>
            <Select value={pivotMeasure} onChange={(e) => setParam('measure', e.target.value)} className="max-w-44">
              {(pivot?.measures ?? []).map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
            </Select>
          </div>
          {pivot && <OrderPivot pivot={pivot} params={params} label={pivotLabel} />}
        </>
      )}
      {view === 'products' && (
        <DemandTable
          rows={demand}
          onPick={(row) => { setQ(row.description); setView('lines'); }}
        />
      )}

      {view === 'orders' && (
        <Card className="overflow-x-auto">
          {orders.length === 0 ? (
            <EmptyState message={statusFilter || exportFilter || companyFilter || openOnly
              ? 'Nothing matches those filters.'
              : 'No open sales orders. Fully dispatched and cancelled ones are hidden — pick “All statuses” to include them.'} />
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className={TH_CLASS}>
                  <th className="pb-2 pr-3">Sales Order No.</th>
                  <th className="pb-2 pr-3">Date</th>
                  <th className="pb-2 pr-3">Customer</th>
                  {showCompany && <th className="pb-2 pr-3">Issued By</th>}
                  <th className="pb-2 pr-3">Their PO</th>
                  {/* The terms the price is on — who pays the freight and who
                      insures it — beside the buyer's own reference rather than
                      among the dates and the money, those being what the terms
                      qualify. */}
                  {anyInco && <th className="whitespace-nowrap pb-2 pr-3">INCO Terms</th>}
                  <th className="pb-2 pr-3">Promised</th>
                  <th className="pb-2 pr-3 text-right">Value</th>
                  <th className="pb-2 pr-3 text-right">Pending</th>
                  <th className="pb-2 pr-3">Status</th>
                  {canDispatch && <th className="pb-2" />}
                </tr>
              </thead>
              <tbody>
                {orders.map((o) => (
                  <tr key={o.id} className="cursor-pointer border-b border-slate-100 last:border-0 hover:bg-slate-50" onClick={() => navigate(`/orders/${o.id}`)}>
                    <td className="py-2 pr-3 font-medium text-brand-600">
                      <Link to={`/orders/${o.id}`}>{o.number}</Link>
                      <span className="ml-1 text-xs text-slate-400">{o.is_export ? '🌍' : '🇮🇳'}</span>
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3">{fmtDate(o.date)}</td>
                    <td className="py-2 pr-3">{o.customer_name}</td>
                    {showCompany && (
                      <td className="py-2 pr-3 text-xs text-slate-500">{o.company_name ?? '—'}</td>
                    )}
                    <td className="py-2 pr-3">{o.po_number || '—'}</td>
                    {anyInco && (
                      <td className="whitespace-nowrap py-2 pr-3 text-xs text-slate-600">{o.inco_terms || '—'}</td>
                    )}
                    {/* The heading stays *Promised*, which is what the
                        overwhelming majority of this book genuinely carries —
                        renaming the column would mislabel 600 imported orders
                        to describe the few. A date that came from the floor's
                        own jobs is marked instead, the way the lines view
                        marks a revision: *plan* in amber, with the reason on
                        hover, so a plant date is never read as a commitment to
                        the buyer. */}
                    <td className={`whitespace-nowrap py-2 pr-3 ${isOverdue(o) ? 'font-semibold text-red-600' : ''}`}>
                      {o.due_date ? fmtDate(o.due_date) : <span className="text-slate-300">—</span>}
                      {isOverdue(o) && ' ⚠'}
                      {!!o.due_from_jobs && (
                        <span
                          className="ml-1 text-xs font-normal text-amber-700"
                          title="Nothing was promised on this order, so this is the latest finish its work orders are planned to — the floor's own plan rather than a date given to the customer."
                        >plan</span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtMoney(o.grand_total, o.currency)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {o.pending_value ? (
                        <span className="text-amber-700">{fmtMoney(o.pending_value, o.currency)}</span>
                      ) : (
                        <span className="text-green-700">shipped</span>
                      )}
                    </td>
                    {/* Editable in place, like the quotations list. */}
                    <td className="py-2 pr-3" onClick={(e) => e.stopPropagation()}>
                      <select
                        value={o.status}
                        disabled={setStatus.isPending}
                        onChange={(e) => { setStatus.reset(); setStatus.mutate({ id: o.id, status: e.target.value }); }}
                        className={`cursor-pointer rounded-full border px-2 py-0.5 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-brand-600 disabled:opacity-50 ${statusTint[o.status] ?? 'bg-slate-100 text-slate-600 border-slate-300'}`}
                        title="Change status"
                      >
                        {offeredStatuses(o.status).map((s) => (
                          <option key={s} value={s} className="bg-white text-slate-800">{orderStatusLabel(s)}</option>
                        ))}
                      </select>
                    </td>
                    {canDispatch && (
                      <td className="py-2 text-right" onClick={(e) => e.stopPropagation()}>
                        {!CLOSED.has(o.status) && (
                          <Button variant="secondary" className="px-2 py-0.5 text-xs" onClick={() => navigate(recordDispatchUrl(o.id))}>Record dispatch</Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Pagination
            page={orderList.page} pages={orderList.pages} total={orderList.total} limit={PAGE_SIZE}
            onPage={orderList.setPage} noun="orders"
          />
        </Card>
      )}

      {importing && <OrderImportModal onClose={() => setImporting(false)} />}
    </div>
  );
}

/** One row per item, the way the desk's own sheet reads. */
/*
 * Issued By, Made and In stock left this view on 2026-09-15 at the client's
 * word — the sheet is read for what is sold and what has gone. The per-order
 * and by-product views keep theirs, and the spreadsheet export is untouched.
 */
/**
 * When the floor starts or finishes this line, from its own work orders
 * (2026-09-25, at the client's word: *"instead of Orig. Production date and
 * Revised production date, it should show Start Date and End Date from work
 * order, if revised date is present it should show revised, else it should
 * show planned"*).
 *
 * It replaces the order header's two production dates, which were one pair of
 * figures repeated down every line of a group. These are **per line**, because
 * a job is: a five-line order can have one line starting this week and another
 * next month, which the order's own dates could never say.
 *
 * **Read-only, and that is a decision rather than an omission.** The date
 * belongs to the job and is set on the job's page, where a split run's two
 * jobs can be told apart — a single box here would have to pick one of them.
 * It could not be editable here anyway: writing a job is `work_order: full`
 * and Sales, whose book this is, holds `view`, so the box would answer 403 to
 * exactly the people reading the screen. The order's own dates are still
 * stored, still on the order form, and still what the dashboard's overdue chip
 * and the Reports page key on.
 *
 * A revision is **marked rather than substituted**: the date that stands is
 * printed, with an amber *rev.* and what it replaced on hover — the shape the
 * Work Orders list uses for the same pair.
 */
/**
 * A line's start or finish: the date that stands, and the plan it replaced.
 *
 * The original was on hover behind a `rev.` marker (2026-09-29, the client:
 * *"Sales order should show planned date too .. to identify delays"*), and
 * hover is not somewhere a delay can be **spotted** — it has to be found one
 * row at a time, which is the opposite of what reading a book of orders is
 * for. Both dates are on the page now, and the **slip itself** with them: the
 * question is never *what was the plan* but *by how much has it moved*, and
 * making the reader subtract two dates in their head is how a week's delay
 * goes unnoticed in a column of them.
 *
 * The second line is drawn **only where the date has actually moved**, so an
 * unrevised book reads exactly as it did and stays one line a row.
 */
export function JobDateCell({ value, planned, overdue, source }: {
  value: string | null;
  planned: string | null;
  overdue: boolean;
  /**
   * Where the pair came from (2026-12-08). `buy` is a **purchase** bought for
   * a traded line rather than the floor's own plan, and the two want different
   * words: a job that moved *was* planned for another day, where a delivery
   * that came in early or late was *expected* on one. Printing *was* over a
   * supplier's date would describe a revision nobody made.
   */
  source?: 'jobs' | 'buy' | 'none';
}) {
  if (!value) return <span className="text-slate-300">—</span>;
  const bought = source === 'buy';
  const revised = !!planned && planned !== value;
  // Signed: a job pulled forward is not a delay, and saying so is worth as
  // much as naming one.
  const slip = revised ? daysBetween(planned, value) : null;
  return (
    <div
      className={overdue ? 'font-semibold text-red-600' : 'text-slate-600'}
      title={bought && !revised && !planned ? 'Bought in: when the purchase was placed' : undefined}
    >
      <div className="whitespace-nowrap">{fmtDate(value)}{overdue && ' ⚠'}</div>
      {revised ? (
        <div
          className={`whitespace-nowrap text-xs font-normal ${slip && slip > 0 ? 'text-amber-700' : 'text-slate-400'}`}
          title={bought
            ? `Expected from the supplier on ${fmtDate(planned)}`
            : `Originally planned for ${fmtDate(planned)}`}
        >
          {bought ? 'expected' : 'was'} {fmtDate(planned)}
          {slip ? ` · ${slip > 0 ? '+' : '−'}${Math.abs(slip)}d` : ''}
        </div>
      ) : bought && !!planned && (
        /*
         * A purchase that has not arrived: value and expectation are the same
         * day, so there is no slip to print and this says the date is the
         * supplier's expectation rather than anything recorded. The same
         * distinction `ORDER_DUE_SOURCE` draws one document up, where a date
         * off the floor's plan is marked *plan* rather than left to read as a
         * promise. Drawn only where there **is** an expectation, so the Start
         * cell — which carries the placing date and no counterpart — says it
         * on hover instead of growing a second line on every traded row.
         */
        <div className="whitespace-nowrap text-xs font-normal text-slate-400" title="Bought in: the date the supplier is expected to deliver">
          on order
        </div>
      )}
    </div>
  );
}

function LinesTable({ lines, pager, filters }: {
  lines: OrderLine[];
  pager: PagedList<OrderLine>;
  /** The header filters: what each column holds, how to set it, and the
   *  filters in force, which is what each tick list is measured against. */
  filters: {
    get: (key: string) => ColumnFilterValue | undefined;
    set: (key: string, v: ColumnFilterValue) => void;
    query: string;
  };
}) {
  const navigate = useNavigate();
  const t = today();
  const can = useCan();
  const canDispatch = can('dispatch', 'full');
  // A domestic book has no discharge port on any row, and a column that is
  // empty on every line for ever is worse than no column.
  const anyPort = lines.some((l) => l.port_of_discharge);

  /**
   * One heading, with its filter beside it.
   *
   * `whitespace-nowrap` and the flex are not decoration: the funnel is an
   * inline element inside a `<th>` narrow enough to wrap, and a heading broken
   * under its own control reads as a fault rather than as a control.
   */
  const head = (key: string, label: string, align: 'left' | 'right' = 'left', title?: string) => (
    <th key={key} className="whitespace-nowrap pb-2 pr-3" title={title}>
      <span className={`flex items-center gap-0.5 ${align === 'right' ? 'justify-end' : ''}`}>
        {label}
        <ColumnFilter
          column={key}
          kind={LINE_FILTERS.find((c) => c.key === key)?.kind ?? 'values'}
          label={title ?? label}
          value={filters.get(key)}
          onChange={(v) => filters.set(key, v)}
          query={filters.query}
          path="/api/orders/lines/facet"
        />
      </span>
    </th>
  );
  // Which order each row belongs to, counted from the top of the page, so
  // alternate orders can be tinted.
  const groupIndex = lines.reduce<number[]>((acc, l, i) => {
    acc.push(i === 0 ? 0 : acc[i - 1] + (lines[i - 1].order_id === l.order_id ? 0 : 1));
    return acc;
  }, []);
  const dash = <span className="text-slate-300">—</span>;
  // Orders whose every line on this page has physically gone — by the
  // dispatch record, not the invoice — so the button is not offered.
  const allSent = new Set(
    [...new Set(lines.map((l) => l.order_id))].filter((id) =>
      lines.filter((l) => l.order_id === id).every((l) => l.ordered > 0 && l.sent >= l.ordered)),
  );

  return (
    <Card className="overflow-x-auto">
      {lines.length === 0 ? (
        <EmptyState message="No order lines match. Charge lines like freight are never listed here." />
      ) : (
        <>
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                {/* Each heading carries its own filter, the spreadsheet habit
                    (2026-09-24). `head` keeps the funnel beside the words on
                    one line — a heading that wraps under its own control reads
                    as a fault — and every list is filled from the server,
                    since this table is one page of a long book. */}
                {head('order_number', 'Sales Order')}
                {head('date', 'Date')}
                {head('customer', 'Customer')}
                {/* Only where any row has one: a domestic book would carry an
                    empty column on every line for ever otherwise. */}
                {anyPort && head('port', 'Dest Port')}
                {head('item', 'Item')}
                {head('color', 'Colour')}
                {head('qty', 'Qty', 'right')}
                {head('sent', 'Sent', 'right')}
                {/* What is still to go: ordered less what has gone on a lorry
                    (2026-09-16, at the client's word). */}
                {head('balance', 'Balance', 'right')}
                {/*
                  * What the line is priced at (2026-10-15, the client: *"Add
                  * Rate Column"*). It closes the quantity group rather than
                  * splitting it: Qty, Sent and Balance are read against one
                  * another — Balance *is* Qty less Sent — so nothing goes
                  * between them.
                  */}
                {head('rate', 'Rate', 'right')}
                {/* The floor's own dates, per line, from the jobs raised
                    against it (2026-09-25, at the client's word, in place of
                    the order header's two production dates). */}
                {head('start', 'Start Date')}
                {head('end', 'End Date')}
                {head('spoc', 'SPOC')}
                {head('state', 'State')}
                {canDispatch && <th className="pb-2" />}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => {
                // The order number is printed once per order and dimmed on the
                // rows below it, so the eye groups them the way the sheet does;
                // every second order is tinted so a three-line order reads as
                // one block rather than three rows that happen to touch.
                const repeat = i > 0 && lines[i - 1].order_id === l.order_id;
                const group = groupIndex[i];
                const tint = group % 2 === 1 ? 'bg-slate-50/70' : '';
                // Overdue is judged against the finish the floor is working
                // to — the job's revised date where it carries one, else its
                // planned one, which is what `job_end` already is.
                const overdue = !!l.job_end && l.job_end < t && l.state !== 'fully_dispatched';
                // The dispatch record alone — an invoice is not a lorry (2026-09-16).
                const sent = l.sent;
                const balance = l.ordered ? Math.max(0, l.ordered - sent) : null;
                return (
                  <tr
                    key={`${l.order_id}-${l.order_line}`}
                    className={`cursor-pointer hover:bg-brand-50/60 ${tint} ${repeat ? '' : 'border-t border-slate-200'}`}
                    onClick={() => navigate(`/orders/${l.order_id}`)}
                  >
                    {/* A document number is one word; split across two lines it reads as two. */}
                    <td className="whitespace-nowrap py-2 pr-3 font-medium">
                      {repeat ? (
                        <span className="pl-1 text-slate-300">↳</span>
                      ) : (
                        <Link to={`/orders/${l.order_id}`} className="text-brand-600 hover:underline" onClick={(e) => e.stopPropagation()}>
                          {l.order_number}
                        </Link>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3 text-slate-600">
                      {repeat ? '' : fmtDate(l.date)}
                    </td>
                    {/* One line, clipped, with the whole name on hover — a
                        three-line customer name made every row three lines tall. */}
                    <td className="max-w-[12rem] truncate py-2 pr-3" title={repeat ? undefined : l.customer_name}>
                      {repeat ? '' : l.customer_name}
                    </td>
                    {anyPort && (
                      <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                        {repeat ? '' : l.port_of_discharge || dash}
                      </td>
                    )}
                    {/* The catalogue product, not the line's wording (2026-09-16,
                        at the client's word) — the description is what was
                        typed on the document, on hover; a custom line has
                        only its description. */}
                    <td className="min-w-[13rem] py-2 pr-3" title={l.description}>{l.product_name || l.description || dash}</td>
                    <td className="whitespace-nowrap py-2 pr-3 text-slate-500">{l.color || dash}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{l.ordered ? fmtQty(l.ordered) : dash}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-500">
                      {sent ? fmtQty(sent) : dash}
                    </td>
                    <td className={`py-2 pr-3 text-right tabular-nums ${balance === 0 ? 'text-slate-400' : 'font-medium'}`}>
                      {balance == null ? dash : fmtQty(balance)}
                    </td>
                    {/*
                      * The rate, with the basis it is quoted in — `1.20` means
                      * a thousandfold different thing per piece and per 1000,
                      * and this book is almost entirely the latter, so the
                      * suffix is not decoration.
                      *
                      * A line priced at nothing recedes rather than being
                      * dashed out: 0 is a figure the line really holds (a free
                      * sample, a line nobody has priced yet), and printing an
                      * em-dash over it would claim the column had nothing to
                      * say where it has.
                      */}
                    <td className={`whitespace-nowrap py-2 pr-3 text-right tabular-nums ${l.unit_price ? '' : 'text-slate-400'}`}>
                      {fmtRate(l.unit_price, l.currency)}
                      {l.unit && <span className="ml-1 text-xs text-slate-400">{rateBasis(l.unit)}</span>}
                    </td>
                    {/* Per line, not per order: these are the line's own jobs. */}
                    <td className="whitespace-nowrap py-2 pr-3">
                      <JobDateCell value={l.job_start} planned={l.planned_start} overdue={false} source={l.date_source} />
                    </td>
                    <td className="whitespace-nowrap py-2 pr-3">
                      <JobDateCell value={l.job_end} planned={l.planned_end} overdue={overdue} source={l.date_source} />
                    </td>
                    {/* Who is handling the order (2026-09-24, at the client's
                        word, in place of who booked it) — a property of the
                        order, so printed once per order like the number and
                        the date above it. */}
                    <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                      {repeat ? '' : l.spoc || dash}
                    </td>
                    <td className="py-2 pr-3">
                      <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${LINE_STATE[l.state].className}`}>
                        {LINE_STATE[l.state].label}
                      </span>
                    </td>
                    {/* Once per order, beside its first line: a trip is a fact
                        about the order, carrying every line at once. */}
                    {canDispatch && (
                      <td className="py-2 text-right" onClick={(e) => e.stopPropagation()}>
                        {!repeat && !CLOSED.has(l.order_status) && !allSent.has(l.order_id) && (
                          <Button variant="secondary" className="whitespace-nowrap px-2 py-0.5 text-xs" onClick={() => navigate(recordDispatchUrl(l.order_id))}>Record dispatch</Button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-400">
            Start and End are the line's own work orders — the revised date where one
            carries it, else the planned one — and Sent and State are worked out from the
            jobs, despatches and invoices recorded against each line. There is nothing
            here to keep up to date by hand.
          </p>
          <Pagination
            page={pager.page} pages={pager.pages} total={pager.total} limit={PAGE_SIZE}
            onPage={pager.setPage} noun="lines"
          />
        </>
      )}
    </Card>
  );
}


/**
 * Finished goods on the shelf for a row's product. Drawn only when the server
 * sent the key — it withholds it from a caller without `fg` — and only when
 * some row has a figure, the `Dest Port` rule: a column empty on every line
 * for ever is worse than no column. Per product, not per line: nothing here
 * reserves stock to an order, so the same shelf prints against every open
 * line of that product, and the footnote says so.
 */
function StockCell({ value }: { value: number | null | undefined }) {
  if (value == null) return <td className="py-1.5 pr-3 text-right text-slate-300">—</td>;
  return (
    <td className={`py-1.5 pr-3 text-right tabular-nums ${value < 0 ? 'text-red-600' : value > 0 ? 'text-slate-700' : 'text-slate-400'}`}>
      {fmtQty(value)}
    </td>
  );
}
const anyStock = (rows: { in_stock?: number | null }[]) => rows.some((r) => r.in_stock != null);

/** The same lines folded up: what is on order per product, and what to run next. */
function DemandTable({ rows, onPick }: { rows: ProductDemand[]; onPick: (row: ProductDemand) => void }) {
  const t = today();
  const showStock = anyStock(rows);

  return (
    <Card className="overflow-x-auto">
      {rows.length === 0 ? (
        <EmptyState message="Nothing on order." />
      ) : (
        <>
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Product</th>
                <th className="pb-2 pr-3">Code</th>
                <th className="pb-2 pr-3">Colour</th>
                <th className="pb-2 pr-3 text-right">On order</th>
                <th className="pb-2 pr-3 text-right">Made</th>
                <th className="pb-2 pr-3 text-right">Shipped</th>
                <th className="pb-2 pr-3 text-right">To ship</th>
                {showStock && <th className="pb-2 pr-3 text-right" title="Finished goods on the shelf, across every plant">In stock</th>}
                <th className="pb-2 pr-3 text-right">Sales orders</th>
                <th className="pb-2 pr-3">Next due</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const overdue = !!r.next_due && r.next_due < t;
                return (
                  <tr
                    key={r.key}
                    className="cursor-pointer border-b border-slate-100 last:border-0 hover:bg-slate-50"
                    onClick={() => onPick(r)}
                    title="Show the individual order lines for this product"
                  >
                    <td className="py-2 pr-3 font-medium">{r.description || '—'}</td>
                    <td className="py-2 pr-3 text-slate-500">{r.code || '—'}</td>
                    <td className="py-2 pr-3 text-slate-500">{r.color || '—'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtQty(r.ordered)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-500">{r.made ? fmtQty(r.made) : '—'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums text-green-700">{r.shipped ? fmtQty(r.shipped) : '—'}</td>
                    <td className={`py-2 pr-3 text-right tabular-nums ${r.to_ship > 0 ? 'font-semibold text-amber-700' : 'text-green-700'}`}>
                      {r.to_ship > 0 ? fmtQty(r.to_ship) : 'clear'}
                    </td>
                    {showStock && <StockCell value={r.in_stock} />}
                    <td className="py-2 pr-3 text-right tabular-nums text-slate-500">{r.orders}</td>
                    <td className={`whitespace-nowrap py-2 pr-3 ${overdue ? 'font-semibold text-red-600' : ''}`}>
                      {r.next_due ? fmtDate(r.next_due) : '—'}{overdue && ' ⚠'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="mt-2 text-xs text-slate-400">
            Ordered most-outstanding first. A line without a catalogue product groups by its description and
            colour, so a one-off still shows up as itself. Click a row for the orders behind it.
            {showStock && ' In stock is the shelf across every plant; against To ship it says what can go now and what still has to be made.'}
          </p>
        </>
      )}
    </Card>
  );
}
