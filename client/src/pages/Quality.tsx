import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  QcCheckRow, QcRegisterSummary, CoaRow, CoaSummary, Customer, Product,
} from '../types';
import {
  PageHeader, Card, Select, Input, Button, ErrorText, EmptyState, Pagination,
  DownloadButton, SegmentedTabs, ExportTabs, TH_CLASS,
} from '../components/ui';
import { useCan } from '../App';
import type { ReadyLine, UnspecifiedProduct, GoodsInRow } from '../types';
import { fmtQty } from '../lib/format';
import { fmtDate } from '../lib/format';
import { useUrlFilter } from '../lib/useUrlFilter';
import { usePagedList, PAGE_SIZE } from '../lib/usePagedList';

/**
 * The QC register — every inspection recorded, newest first.
 *
 * The counterpart to the panel on a work order, which answers "how did *this*
 * job do". This answers "what has the quality desk seen", which is the question
 * the desk itself works from and the one nothing could answer before.
 *
 * Two things it deliberately does not do. It does **not** recompute a verdict:
 * `passed` comes from the server, derived from the readings and the tolerance
 * each was judged against, and is **null when nothing was measured** — which is
 * not a pass. And it does not filter on screen: the list is paged, so a filter
 * applied here would only ever filter the page in hand.
 */

const verdictPill = (row: QcCheckRow) => {
  if (row.passed === null) {
    return <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-500 ring-1 ring-slate-200">not measured</span>;
  }
  return row.passed
    ? <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs text-green-700 ring-1 ring-green-200">pass</span>
    : (
      <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700 ring-1 ring-red-200">
        fail{row.failed_count > 1 ? ` ×${row.failed_count}` : ''}
      </span>
    );
};

/*
 * **Correcting a certificate is a page, not a dialog here** (2026-11-15, the
 * client on the corrections screen: *"I want to edit the whole COA at one
 * place"*).
 *
 * This file used to carry an `EditCoa` dialog over the certificate's date,
 * its approver, its header cells and the buyer's extra details, with a button
 * that sent somebody to the job for the **readings** — so putting one
 * document right meant two screens, and the readings page carried a sentence
 * telling you to come back here and issue it again. The certificate page owns
 * all of it now (`/work-orders/:id/coa/:batchId`), readings included, and
 * *Correct* below is a link to it.
 *
 * It is the two-controls-over-one-fact rule applied to a whole panel: the
 * fields are drawn by `CoaHeaderFields` and `CoaExtraFields` either way, and
 * two parents holding their state is how the two come to send different
 * things.
 */

/**
 * Every Certificate of Analysis issued — what the desk tracks COAs from
 * (2026-10-22, the client: *"instead of Quality, make it COA tab and track
 * COA"*).
 *
 * **One row per certificate, not per lot.** A number may be written to
 * several lots in one act — Aglo's own cap COA covers five days of two shifts
 * — so a register keyed on the lot would list that consignment ten times
 * under one number, which is the opposite of what a certificate register is
 * for. The lots it covers are a column.
 *
 * It filters on the **server**, like the inspection register beside it: the
 * list is paged, so a filter applied here would only ever filter the page in
 * hand.
 */
function Certificates() {
  const [from, setFrom] = useUrlFilter('from');
  const [to, setTo] = useUrlFilter('to');
  const [customer, setCustomer] = useUrlFilter('customer_id');
  const [shipped, setShipped] = useUrlFilter('shipped');
  // Issued or withdrawn-and-kept — what somebody opening the register to
  // finish a draft is looking for.
  const [state, setState] = useUrlFilter('state');
  /*
   * Export or domestic. The control is drawn **once, on the page** rather
   * than in this row: it is the one filter all three tabs share, and a
   * control that moved or vanished as you changed tab would read as three
   * different filters rather than one. Each tab reads the same key off the
   * URL and sends it with its own query.
   */
  const [trade] = useUrlFilter('export');

  const query = new URLSearchParams();
  if (from) query.set('from', from);
  if (to) query.set('to', to);
  if (customer) query.set('customer_id', customer);
  if (shipped) query.set('shipped', shipped);
  if (state) query.set('state', state);
  if (trade) query.set('export', trade);

  const list = usePagedList<CoaRow, CoaSummary>(
    ['coa-register', query.toString()],
    `/api/work-orders/coa?${query.toString()}`
  );
  const rows = list.rows;
  const summary = list.summary;
  const { data: customers = [] } = useQuery({
    queryKey: ['customers', ''],
    queryFn: () => api.get<Customer[]>('/api/customers'),
  });
  const can = useCan();
  const mayEdit = can('qc', 'full');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['coa-register'] });
  /*
   * **Three acts on a row, not five** (2026-10-27). *Withdraw* and *Issue*
   * are the shape of the thing somebody is actually doing rather than two
   * more states to reason about, so they live where the correction is made —
   * the dialog until 2026-11-15, the certificate's own page since. What is
   * left here is the document itself, the one way through to changing it, and
   * the way out for one that should never have existed: the batches go back
   * to uncertified and the number is **not** re-used.
   */
  const discard = useMutation({
    mutationFn: (batchId: number) => api.del(`/api/work-orders/batches/${batchId}/coa`),
    onSuccess: refresh,
  });

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input type="date" className="w-40" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span className="text-xs text-slate-400">to</span>
        <Input type="date" className="w-40" value={to} onChange={(e) => setTo(e.target.value)} />
        <Select className="w-56" value={customer} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">All customers</option>
          {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </Select>
        {/*
          The one thing about a certificate that changes after it is issued,
          and the reason somebody opens this list: has it gone out yet.
        */}
        <Select className="w-44" value={shipped} onChange={(e) => setShipped(e.target.value)}>
          <option value="">Dispatched or not</option>
          <option value="1">Dispatched</option>
          <option value="0">Not yet dispatched</option>
        </Select>
        <Select className="w-40" value={state} onChange={(e) => setState(e.target.value)}>
          <option value="">Issued or draft</option>
          <option value="issued">Issued</option>
          <option value="draft">Draft</option>
        </Select>
        {summary && (
          <span className="ml-auto text-sm text-slate-500">
            {summary.certificates} certificate{summary.certificates === 1 ? '' : 's'}
            {' · '}{summary.lots} batch{summary.lots === 1 ? '' : 'es'}
            {' · '}<span className="tabular-nums">{fmtQty(summary.qty)}</span> pcs
            {!!summary.shipped && <span className="text-slate-400">{' · '}{summary.shipped} dispatched</span>}
            {/* Amber, not grey: a draft is a certificate waiting on somebody,
                which is the one row on this register with something to do. */}
            {!!summary.drafts && <span className="text-amber-700">{' · '}{summary.drafts} draft{summary.drafts === 1 ? '' : 's'}</span>}
          </span>
        )}
        <DownloadButton href={`/api/work-orders/coa/export?${query.toString()}`} />
      </div>

      <Card className="overflow-x-auto">
        {list.isPending ? (
          <div className="py-8 text-center text-sm text-slate-400">Loading…</div>
        ) : rows.length === 0 ? (
          <EmptyState message="No certificates yet. One press of Certify on the To inspect tab inspects a job's output and certifies it." />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Certificate</th>
                <th className="pb-2 pr-3">Date</th>
                <th className="pb-2 pr-3">Batches</th>
                <th className="pb-2 pr-3">Product</th>
                <th className="pb-2 pr-3">Customer</th>
                <th className="pb-2 pr-3">Work Order</th>
                <th className="pb-2 pr-3 text-right">Certified</th>
                <th className="pb-2 pr-3">Approved by</th>
                <th className="pb-2 pr-3">Dispatched</th>
                <th className="pb-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.coa_no}:${r.batch_id}`} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                  <td className="whitespace-nowrap py-2 pr-3 font-medium">
                    {r.coa_no}
                    {/* Said on the row rather than inferred from a missing
                        button: a draft looks exactly like a certificate from
                        every other cell, and it is the difference between
                        goods that may ship and goods that may not. */}
                    {!!r.draft && (
                      <span
                        className="ml-1.5 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-normal text-amber-700 ring-1 ring-amber-200"
                        title="Withdrawn and kept — it certifies nothing until it is issued again"
                      >draft</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3">{fmtDate(r.coa_date)}</td>
                  {/* The lots it covers. More than one is the ordinary shape
                      of their own paperwork, so the count is said out loud
                      rather than left to be counted off a long cell. */}
                  <td className="py-2 pr-3">
                    {/* The count sits outside the clip, or on a ten-lot
                        certificate — the shape their own paperwork has — the
                        truncation eats the one part of the cell that is
                        readable at a glance. */}
                    <div className="flex items-center gap-1">
                      <span className="max-w-[12rem] truncate" title={r.batch_numbers}>{r.batch_numbers}</span>
                      {r.lots > 1 && <span className="shrink-0 text-xs text-slate-400">({r.lots} batches)</span>}
                    </div>
                  </td>
                  <td className="max-w-[16rem] truncate py-2 pr-3" title={r.products}>{r.products || '—'}</td>
                  <td className="max-w-[14rem] truncate py-2 pr-3" title={r.customer_name}>{r.customer_name}</td>
                  {/*
                    The job rather than the sales order (2026-10-24, the
                    client: *"show work order instead of sales order"*), which
                    is the document this one is issued against: a certificate
                    covers lots, a lot is made on a job, and the order is one
                    step further out. Linked only where there is a single job
                    to link to — a certificate over a split run names both, and
                    a link on one of two numbers would send somebody to half of
                    what the row is about. The order is still a click away,
                    through the job.
                  */}
                  <td className="whitespace-nowrap py-2 pr-3">
                    {r.jobs === 1 ? (
                      <Link to={`/work-orders/${r.work_order_id}`} className="text-brand-600 hover:underline">
                        {r.work_order_numbers}
                      </Link>
                    ) : (
                      // SQLite's DISTINCT concat takes no separator, so the
                      // space is put back here rather than two job numbers
                      // reading as one — and the cell is clipped with the
                      // whole value on hover, the rule the Batches and Product
                      // columns beside it follow: a split run is rare, and
                      // letting its cell set the table's width would widen
                      // every other row for it.
                      <span
                        className="block max-w-[9rem] truncate"
                        title={r.work_order_numbers.split(',').join(', ')}
                      >
                        {r.work_order_numbers.split(',').join(', ')}
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{fmtQty(r.qty)}</td>
                  <td className="max-w-[10rem] truncate py-2 pr-3 text-slate-500" title={r.approved_by}>
                    {r.approved_by || <span className="text-slate-300">—</span>}
                  </td>
                  {/* An absence, not a fault: a certificate is issued *before*
                      dispatch, so "not yet" is the ordinary state of a fresh
                      one rather than something to chase. */}
                  <td className="whitespace-nowrap py-2 pr-3">
                    {r.shipped
                      ? <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs text-green-700 ring-1 ring-green-200">dispatched</span>
                      : <span className="text-xs text-slate-400">not yet</span>}
                  </td>
                  <td className="whitespace-nowrap py-2 text-right">
                    <a
                      href={`/api/pdf/coa/${r.batch_id}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs font-medium text-brand-700 hover:underline"
                    >PDF</a>
                    {/*
                      Drawn on every certificate rather than only the ones the
                      server would allow: whether it has shipped is on the row
                      beside them, and a refusal that names the challan says
                      more than a missing button ever could — the rule the
                      order's own lot picker follows.
                    */}
                    {mayEdit && (
                      <>
                        <Button
                          variant={r.draft ? 'secondary' : 'ghost'}
                          className="ml-1"
                          title={r.draft
                            ? 'Finish this draft — correct it and issue it again'
                            : 'Open the certificate: its date, its approver, what it prints, and the readings behind it'}
                          onClick={() => navigate(`/work-orders/${r.work_order_id}/coa/${r.batch_id}`)}
                        >
                          Correct
                        </Button>
                        {/*
                          The way out for a certificate that should never have
                          existed. Drawn on every row rather than only where the
                          server would allow it: whether it has shipped is on
                          the row beside it, and a refusal that names the
                          challan says more than a missing button ever could.
                        */}
                        <Button
                          variant="ghost"
                          className="ml-1"
                          disabled={discard.isPending}
                          title="Clear this certificate — its batches go back to uncertified"
                          onClick={() => {
                            if (confirm(`Discard ${r.coa_no}? ${r.lots > 1 ? `The ${r.lots} batches it covers go` : 'The batch it covers goes'} back to uncertified, and the number is not re-used.`)) {
                              discard.mutate(r.batch_id);
                            }
                          }}
                        >
                          Discard
                        </Button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <Pagination
          page={list.page} pages={list.pages} total={list.total} limit={PAGE_SIZE}
          onPage={list.setPage} noun="certificates"
        />
        <ErrorText error={discard.error} />
      </Card>
    </>
  );
}

function Register() {
  const [from, setFrom] = useUrlFilter('from');
  const [to, setTo] = useUrlFilter('to');
  const [customer, setCustomer] = useUrlFilter('customer_id');
  const [product, setProduct] = useUrlFilter('product_id');
  const [result, setResult] = useUrlFilter('result');
  // The page's own control; see the note in `Certificates`.
  const [trade] = useUrlFilter('export');

  const query = new URLSearchParams();
  if (from) query.set('from', from);
  if (to) query.set('to', to);
  if (customer) query.set('customer_id', customer);
  if (product) query.set('product_id', product);
  if (result) query.set('result', result);
  if (trade) query.set('export', trade);

  const list = usePagedList<QcCheckRow, QcRegisterSummary>(
    ['qc-register', query.toString()],
    `/api/work-orders/qc-checks?${query.toString()}`
  );
  const rows = list.rows;

  const { data: customers = [] } = useQuery({
    queryKey: ['customers', ''], queryFn: () => api.get<Customer[]>('/api/customers'),
  });
  const { data: products = [] } = useQuery({
    queryKey: ['products', ''], queryFn: () => api.get<Product[]>('/api/products'),
  });

  // Over every inspection matching the filters, never the page on screen.
  const totals = list.summary ?? { checks: rows.length, passed: 0, failed: 0, unmeasured: 0 };
  const filtered = !!(from || to || customer || product || result);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input type="date" className="w-40" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span className="text-sm text-slate-400">to</span>
        <Input type="date" className="w-40" value={to} onChange={(e) => setTo(e.target.value)} />
        <Select className="w-52" value={customer} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">All customers</option>
          {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </Select>
        <Select className="w-52" value={product} onChange={(e) => setProduct(e.target.value)}>
          <option value="">All products</option>
          {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Select className="w-40" value={result} onChange={(e) => setResult(e.target.value)}>
          <option value="">Any result</option>
          <option value="fail">Failed</option>
          <option value="pass">Passed</option>
          <option value="unmeasured">Nothing measured</option>
        </Select>
        <span className="ml-auto text-sm text-slate-500">
          {totals.checks} inspection{totals.checks === 1 ? '' : 's'}
          <span className="ml-2 text-green-700">{totals.passed} passed</span>
          <span className={totals.failed ? 'ml-2 font-semibold text-red-600' : 'ml-2 text-slate-400'}>
            {totals.failed} failed
          </span>
          {/* Stated rather than folded into "passed" — a check with no reading
              taken is an absence, and counting it as a pass is the one error
              this whole feature is built to avoid. */}
          {totals.unmeasured > 0 && <span className="ml-2 text-slate-400">{totals.unmeasured} not measured</span>}
        </span>
        <DownloadButton href={`/api/work-orders/qc-checks/export${query.toString() ? `?${query}` : ''}`} />
      </div>

      <Card className="overflow-x-auto">
        {rows.length === 0 ? (
          <EmptyState message={filtered
            ? 'Nothing matches those filters.'
            : 'No inspection has been recorded yet. They are entered from a work order’s QC panel.'} />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Date</th>
                <th className="pb-2 pr-3">Shift</th>
                <th className="pb-2 pr-3">Job</th>
                <th className="pb-2 pr-3">Product</th>
                <th className="pb-2 pr-3">Customer</th>
                <th className="pb-2 pr-3">Sales Order</th>
                <th className="pb-2 pr-3">Inspector</th>
                <th className="pb-2 pr-3 text-right">Readings</th>
                <th className="pb-2 pr-3">Result</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                  <td className="py-2 pr-3 whitespace-nowrap">{fmtDate(r.date)}</td>
                  <td className="py-2 pr-3 text-slate-500">{r.shift || '—'}</td>
                  <td className="py-2 pr-3">
                    <Link to={`/work-orders/${r.work_order_id}`} className="text-brand-600 hover:underline">
                      {r.work_order_number}
                    </Link>
                  </td>
                  <td className="py-2 pr-3">{r.product_name || r.description || '—'}</td>
                  <td className="py-2 pr-3">{r.customer_name}</td>
                  <td className="py-2 pr-3">
                    <Link to={`/orders/${r.order_id}`} className="text-brand-600 hover:underline">{r.order_number}</Link>
                  </td>
                  <td className="py-2 pr-3 text-slate-500">{r.inspector || '—'}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-slate-500">
                    {/* Readings taken against readings asked for: a spec of six
                        with two filled in is a different thing from a clean
                        sheet, and the pill alone cannot say so. */}
                    {r.measured}/{r.readings}
                  </td>
                  <td className="py-2 pr-3">{verdictPill(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <Pagination
          page={list.page} pages={list.pages} total={list.total} limit={PAGE_SIZE}
          onPage={list.setPage} noun="inspections"
        />
      </Card>
    </>
  );
}

/**
 * What is waiting on a check (2026-10-20, the client, looking at a Held list
 * full of *"has not passed QC yet"*: *"QC not done should be shown in quality
 * tab as pending"*).
 *
 * The register above answers *what has the quality desk seen*; this answers
 * *what is it holding up*, which until now could only be read off the
 * dispatch queue — a page Quality holds `dispatch: view` on and which is
 * written for somebody loading a lorry rather than somebody taking a
 * measurement.
 *
 * **The same rows the dispatch queue holds, filtered to the ones its QC gate
 * is holding**, so a line leaves this list the moment the check that unblocks
 * it is recorded. Not paged: it is bounded by what is made and unshipped
 * rather than by how long the business has been trading, and it is a queue
 * that is meant to empty.
 */
/**
 * What is made and cannot ship — **and the press that clears it**.
 *
 * 2026-10-27, from a review the client approved. This list has known exactly
 * which lines are held since it was written, and then sent somebody to the
 * job, where the action was three more clicks and a paragraph away. The daily
 * loop is now: open Quality, press *Certify*, type the readings.
 *
 * **The button is drawn where it would work.** `POST /:id/certify` refuses a
 * job whose every shift is already in a batch, so the row offers it only where
 * that job has unlotted output — the `ReadyJob.unlotted` figure exists for
 * this. Where it does not, the hold's own sentence is printed instead, since
 * the next act is then on the job itself (inspect the batch that exists, issue
 * its certificate, or rule on a failed one) and a button that can only produce
 * a refusal is worse than none.
 */
function Pending() {
  const navigate = useNavigate();
  const can = useCan();
  const mayInspect = can('qc', 'full');
  // The page's own control; see the note in `Certificates`. The key is in the
  // query key as well as the URL, or the tab would keep showing the last
  // book's rows while the new one loaded.
  const [trade] = useUrlFilter('export');
  const { data, isPending } = useQuery({
    queryKey: ['qc-pending', trade],
    queryFn: () => api.get<{
      rows: ReadyLine[]; uncertified: ReadyLine[]; unspecified: UnspecifiedProduct[]; pending: number;
    }>(`/api/work-orders/qc-pending${trade ? `?export=${trade}` : ''}`),
  });
  /*
   * **Deliveries waiting to be inspected on arrival** (2026-12-29). Its own
   * query rather than a fourth key on the one above: it is a different record
   * — purchase receipts, not sales order lines — and asking the server for
   * both in one answer would be joining two questions that narrow
   * differently. The export filter is deliberately not sent: a delivery is
   * bought, and which book it was bought for is the *sales* order's flag,
   * which a purchase against the factory-wide shortfall does not have at all.
   */
  const { data: arrivals } = useQuery({
    queryKey: ['goods-in'],
    queryFn: () => api.get<GoodsInRow[]>('/api/work-orders/goods-in'),
  });
  const rows = data?.rows ?? [];
  const uncertified = data?.uncertified ?? [];
  const unspecified = data?.unspecified ?? [];
  const incoming = arrivals ?? [];
  if (isPending) return <div className="py-8 text-center text-sm text-slate-400">Loading…</div>;

  /*
   * One table, two readings of it. The rows are the same shape and the same
   * press; what differs is the figure that says why the row is here — what is
   * **held up** on a line waiting for its first certificate, and what has been
   * **made since** on a line that already has one. A second table would be the
   * same markup twice, waiting to come apart.
   */
  const table = (list: ReadyLine[], kind: 'held' | 'since') => (
    <table className="w-full text-sm">
      <thead>
        <tr className={TH_CLASS}>
          <th className="pb-2 pr-3">Sales Order</th>
          <th className="pb-2 pr-3">Customer</th>
          <th className="pb-2 pr-3">Item</th>
          <th className="pb-2 pr-3">Colour</th>
          <th className="pb-2 pr-3">Job</th>
          {/*
            **The commercial invoice billing this line** (2026-11-30, the
            client: *"Also add a column for commercial invoice number"*).

            After Job, so the row reads along the chain it belongs to: the
            order, what is being made, the instruction that made it, and the
            document it will be billed on. Per **line**, not per order --
            `invoicesByLine` matches by position -- so an invoice covering
            only the first line of a three-line order is not named against
            the other two.
          */}
          <th className="pb-2 pr-3">Invoice</th>
          <th className="pb-2 pr-3 text-right">Made</th>
          <th className="pb-2 pr-3 text-right">{kind === 'held' ? 'To ship' : 'Not certified'}</th>
          {mayInspect && <th className="pb-2" />}
        </tr>
      </thead>
      <tbody>
        {list.map((r) => (
          <tr key={`${r.order_id}:${r.order_line}`} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
            <td className="whitespace-nowrap py-2 pr-3">
              <Link to={`/orders/${r.order_id}`} className="text-brand-600 hover:underline">{r.order_number}</Link>
            </td>
            <td className="max-w-[12rem] truncate py-2 pr-3" title={r.customer_name}>{r.customer_name}</td>
            <td className="max-w-[16rem] py-2 pr-3">
              <div className="truncate" title={r.description}>{r.product_name || r.description || '—'}</div>
              {/*
                Why it is held, said only where the row has no button: with
                one it is noise on every line, and without one it is the
                only thing that says what to do next.
              */}
              {mayInspect && kind === 'held' && r.qc_hold && !r.jobs.some((j) => j.unlotted > 0) && (
                <div className="text-xs text-amber-700">{r.qc_hold}</div>
              )}
            </td>
            <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
              {r.color || <span className="text-slate-300">—</span>}
            </td>
            {/*
              The answer to "is it connected to the work order": a check is
              recorded against a job, so the job is the way out of this
              list. A split run names both, since either may be the one
              that was measured.
            */}
            <td className="whitespace-nowrap py-2 pr-3">
              {r.jobs.length === 0 ? <span className="text-slate-300">—</span> : r.jobs.map((j, i) => (
                <span key={j.id}>
                  {i > 0 && <span className="text-slate-300"> · </span>}
                  <Link to={`/work-orders/${j.id}`} className="text-brand-600 hover:underline">{j.number}</Link>
                </span>
              ))}
            </td>
            {/*
              The invoice billing this line, where one has been raised.

              **An em-dash rather than a blank, and it is an absence rather
              than a fault**: a certificate is wanted *before* dispatch, so a
              line with no invoice yet is the ordinary case on this queue —
              which is why the dash recedes rather than standing out. Two
              invoices against one line is a part-billed line, and both are
              named for the reason a split run names both its jobs.
            */}
            <td className="whitespace-nowrap py-2 pr-3">
              {r.invoices.length === 0 ? <span className="text-slate-300">—</span> : r.invoices.map((inv, i) => (
                <span key={inv.id}>
                  {i > 0 && <span className="text-slate-300"> · </span>}
                  <Link to={`/invoices/${inv.id}`} className="text-brand-600 hover:underline">{inv.number}</Link>
                </span>
              ))}
            </td>
            <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{fmtQty(r.made)}</td>
            {/*
              What this row is about. On a held line it is what is standing
              there unable to ship; on one already certified it is the output
              nobody has put on a certificate — which is the figure the press
              below is about to sweep.
            */}
            <td className="whitespace-nowrap py-2 pr-3 text-right font-medium tabular-nums">
              {kind === 'held'
                ? fmtQty(Math.max(0, Math.min(r.made, r.ordered) - r.sent))
                : fmtQty(r.jobs.reduce((n, j) => n + (j.unlotted || 0), 0))}
            </td>
            {/*
              One press per job with something to sweep. A split run is two
              jobs and either may be the one to certify, so each gets its
              own button carrying its number — rare, and the alternative is
              a button that picks one of them silently.
            */}
            {mayInspect && (
              <td className="whitespace-nowrap py-2 text-right">
                {(() => {
                  const ready = r.jobs.filter((j) => j.unlotted > 0);
                  if (!ready.length) {
                    return (
                      <span className="text-xs text-slate-400" title={r.qc_hold ?? undefined}>
                        {r.qc_hold ? 'See the job' : '—'}
                      </span>
                    );
                  }
                  return ready.map((j) => (
                    <Button
                      key={j.id}
                      variant={kind === 'held' ? 'primary' : 'secondary'}
                      className="ml-1"
                      title={`Inspect everything ${j.number} has made and not yet certified, and issue the COA`}
                      // Back to this queue afterwards rather than to the job:
                      // somebody certifying works down a list, and the page
                      // they came from is the one to come back to.
                      onClick={() => navigate(`/work-orders/${j.id}/certify?from=quality`)}
                    >
                      {ready.length > 1 ? `Certify ${j.number}` : 'Certify'}
                    </Button>
                  ));
                })()}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );

  // **Including the arrivals** (2026-12-29): without them this said *nothing
  // to certify* over a queue of deliveries waiting to be inspected, which a
  // render caught the first time the page was drawn with one.
  if (!rows.length && !uncertified.length && !unspecified.length && !incoming.length) {
    return (
      <Card>
        <EmptyState message="Nothing to certify. Every line that has been made is on a certificate, every product that has been made has a specification to certify it against, and nothing bought in is waiting to be inspected." />
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/*
        Held first, because it is the only one of the three that stops
        something: these are the lines the QC gate names when the goods are
        asked to go out.
      */}
      {rows.length > 0 && (
        <Card title="Waiting for a certificate" className="overflow-x-auto">
          {table(rows, 'held')}
        </Card>
      )}
      {/*
        **Made since the last certificate** (2026-11-15). The gate is
        satisfied by one cleared lot on a line, so a job that keeps running
        after its first COA was invisible here however much it made — and
        nothing else asks. It is not held and is not drawn as held; it is the
        ordinary *now certify the rest*.
      */}
      {uncertified.length > 0 && (
        <Card title="Made since the last certificate" className="overflow-x-auto">
          <p className="mb-2 text-xs text-slate-500">
            These lines already carry a certificate, so nothing is held up — but this much has been made
            since and is on no certificate.
          </p>
          {table(uncertified, 'since')}
        </Card>
      )}
      {/*
        **Nothing can be certified for these at all**, which is the one the
        page used to answer with *"needs no specification"* — a sentence that
        reads as a decision where it means nobody has written one. By product,
        because one specification covers every line of it.
      */}
      {unspecified.length > 0 && (
        <Card title="No specification yet" className="overflow-x-auto">
          <p className="mb-2 text-xs text-slate-500">
            Made, and nothing can be certified until somebody says what to measure. A specification is
            per product and covers every order of it.
            {mayInspect && <> <b>Copy from</b> on the editor takes another product&rsquo;s list as a starting point.</>}
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Product</th>
                <th className="pb-2 pr-3">For</th>
                <th className="pb-2 pr-3 text-right">Order lines</th>
                <th className="pb-2 pr-3 text-right">Made</th>
                {mayInspect && <th className="pb-2" />}
              </tr>
            </thead>
            <tbody>
              {unspecified.map((p) => (
                <tr key={p.product_id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                  <td className="max-w-[20rem] truncate py-2 pr-3" title={p.product_name}>{p.product_name}</td>
                  <td className="max-w-[14rem] truncate py-2 pr-3 text-slate-500" title={p.customer_name}>
                    {p.lines > 1 ? `${p.customer_name} and others` : p.customer_name}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{p.lines}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right font-medium tabular-nums">{fmtQty(p.made)}</td>
                  {mayInspect && (
                    <td className="whitespace-nowrap py-2 text-right">
                      {/*
                        Straight to the editor for that product rather than to
                        the catalogue: the list is paged and searching for the
                        name again is the step this row exists to save. The
                        search goes with it, so the page lands on the row even
                        if the deep link finds nothing to open.
                      */}
                      <Button
                        variant="secondary"
                        onClick={() => navigate(
                          `/products?q=${encodeURIComponent(p.product_name)}&qc=${p.product_id}`
                        )}
                      >
                        Write the specification
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {/*
        **Goods bought in, waiting to be inspected on arrival** (2026-12-29,
        the client, asked how to produce a COA for a traded item: *"Let's do
        inspect on arrival with our own COA"*).

        A separate card rather than a fourth column on the tables above,
        because a row here is a **delivery** rather than a sales order line:
        it has a supplier and an arrival date, and it may have no sales order
        at all where the goods were bought against the factory-wide shortfall.

        A product with **no specification is not listed** — the rule that kept
        bought-in lines off this queue in the first place, since listing them
        would ask Quality to write tolerances for every traded item in the
        catalogue.
      */}
      {incoming.length > 0 && (
        <Card title="Arrived and not inspected" className="overflow-x-auto">
          {/* Capped: three sentences across the full 1412 is one unreadable
              line, which the first render of this card showed. */}
          <p className="mb-2 max-w-3xl text-xs text-slate-500">
            Bought in rather than made here, so there is no job behind them — the delivery is the lot,
            and one press records the inspection and issues the certificate. Nothing is held up by
            this: a traded line ships and invoices whether or not it carries one.
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Arrived</th>
                <th className="pb-2 pr-3">Product</th>
                <th className="pb-2 pr-3">Colour</th>
                <th className="pb-2 pr-3">From</th>
                <th className="pb-2 pr-3">Purchase</th>
                <th className="pb-2 pr-3">For</th>
                <th className="pb-2 pr-3 text-right">Quantity</th>
                {mayInspect && <th className="pb-2" />}
              </tr>
            </thead>
            <tbody>
              {incoming.map((r) => (
                <tr key={r.receipt_id} className="border-b border-slate-100 last:border-0 hover:bg-slate-50">
                  <td className="whitespace-nowrap py-2 pr-3">{fmtDate(r.date)}</td>
                  <td className="max-w-[16rem] truncate py-2 pr-3" title={r.product_name}>{r.product_name}</td>
                  <td className="whitespace-nowrap py-2 pr-3 text-slate-500">
                    {r.color || <span className="text-slate-300">—</span>}
                  </td>
                  <td className="max-w-[12rem] truncate py-2 pr-3 text-slate-500" title={r.supplier_name}>
                    {r.supplier_name || <span className="text-slate-300">—</span>}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3">
                    <Link to={`/purchase-orders/${r.po_id}`} className="text-brand-700 hover:underline">
                      {r.po_number}
                    </Link>
                  </td>
                  {/*
                    Blank where the purchase names no sales order — bought
                    against the shortfall rather than for anybody. An absence,
                    not a fault, so an em-dash rather than a blank cell.
                  */}
                  <td className="max-w-[14rem] truncate py-2 pr-3 text-slate-500" title={r.customer_name}>
                    {r.order_id
                      ? <Link to={`/orders/${r.order_id}`} className="text-brand-700 hover:underline">{r.customer_name || r.order_number}</Link>
                      : (
                        <span className="text-slate-300" title="Bought against the factory-wide shortfall rather than for one order">
                          —
                        </span>
                      )}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-3 text-right font-medium tabular-nums">
                    {r.qty_pcs == null
                      ? <span className="text-slate-300" title="This purchase line is billed by weight, so nothing on it says how many pieces arrived">—</span>
                      : fmtQty(r.qty_pcs)}
                  </td>
                  {mayInspect && (
                    <td className="whitespace-nowrap py-2 text-right">
                      <Button
                        variant="secondary"
                        onClick={() => navigate(`/goods-in/${r.receipt_id}/certify`)}
                      >
                        Certify
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}

/**
 * Three views over one desk: the certificates issued, what is waiting for
 * one, and the inspections behind them.
 *
 * **It opens on the certificates** (2026-10-22, the client: *"instead of
 * Quality, make it COA tab and track COA"*). The inspection register stays —
 * it is the record the certificates are issued on, and a page that tracked
 * the document while hiding the readings behind it would answer half the
 * question — but it is no longer what the page is *about*, which is why the
 * page and its sidebar entry now read **COA**.
 *
 * `?view=` holds which, like every other view switch in this app, so a
 * filtered list is a link somebody can send. **Blank is the certificates**,
 * so a bookmark saved against the old default lands on a list rather than on
 * nothing; `?view=pending` is unchanged and still what the old Pending tab
 * and the dashboard's own links point at.
 */
export default function QualityPage() {
  const [view, setView] = useUrlFilter('view');
  /*
   * A blank — or anything unknown — is the **queue** (2026-10-27), which is
   * where the day's work is now that it carries the Certify press. `pending`
   * still lands on it, so every link written before this does too.
   */
  const tab = view === 'coa' || view === 'inspections' ? view : 'pending';
  /*
   * **Export or domestic, one control for the whole page** (2026-11-30, the
   * client: *"In quality add export domestic filter"*).
   *
   * Drawn here rather than in each tab's own filter row, and that is the
   * decision worth stating: it is the one filter all three tabs share, so a
   * control that moved position or disappeared as you changed tab would read
   * as three different filters rather than one. Under the same `export=1|0`
   * key the order book, the Work Orders list and the despatch register
   * already answer to, so a link means one thing wherever it is pasted.
   *
   * The tabs above it are *views* of this page; this says which half of the
   * book each of them reads, which is why it sits below them rather than
   * among them.
   */
  const [trade, setTrade] = useUrlFilter('export');
  // Asked whichever tab is open, so the count on the quiet tab is still right
  // — a tab that only counts once you are on it is a tab nobody opens. It
  // carries the filter for the same reason the summary over any list here
  // does: a count describing a different set from the rows under it is worse
  // than no count.
  const { data } = useQuery({
    queryKey: ['qc-pending', trade],
    queryFn: () => api.get<{
      rows: ReadyLine[]; uncertified: ReadyLine[]; unspecified: UnspecifiedProduct[]; pending: number;
    }>(`/api/work-orders/qc-pending${trade ? `?export=${trade}` : ''}`),
  });
  /*
   * **Everything the tab has to show, not only what is held** (2026-11-15).
   * `pending` is still the held count and still what the sentence about
   * dispatch means; the tab is a to-do, and one reading 0 over two sections
   * of work below it is the same thing the empty state used to say wrongly.
   * A product with no specification counts once however many lines carry it,
   * which is the unit of the work.
   */
  const waiting = (data?.pending ?? 0)
    + (data?.uncertified?.length ?? 0)
    + (data?.unspecified?.length ?? 0);
  const subtitle = tab === 'coa'
    ? 'Every Certificate of Analysis issued, and whether the goods have gone'
    : tab === 'inspections'
      ? 'Every inspection recorded, against the tolerance it was judged by'
      : 'What is made and still wants a certificate';
  return (
    <div>
      {/*
        **Quality, opening on the queue** (2026-10-27, from a review the client
        approved). It was *COA* opening on the register, which reverses their
        own instruction of 2026-10-22 — stated rather than slipped in. The
        reason is that the register is where you *look* and this page is now
        where you *work*: the queue carries the Certify press, so it is the tab
        with something to do and the one that reads 0 when there is not. The
        certificates are one click away and the tab still says so.

        `?view=` is unchanged, so every link already pointing here lands —
        `pending` still opens the queue, and what moved is only which tab a bare
        `/quality` shows.
      */}
      <PageHeader title="Quality" subtitle={subtitle} />
      <div className="mb-3">
        <SegmentedTabs
          value={tab === 'pending' ? '' : tab}
          onChange={setView}
          tabs={[
            { key: '', label: waiting ? `To inspect · ${waiting}` : 'To inspect' },
            { key: 'coa', label: 'Certificates' },
            { key: 'inspections', label: 'History' },
          ]}
        />
      </div>
      <div className="mb-3">
        <ExportTabs value={trade} onChange={setTrade} />
      </div>
      {tab === 'coa' ? <Certificates /> : tab === 'inspections' ? <Register /> : <Pending />}
    </div>
  );
}
