import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  ReportPivot, DispatchReport, DueReport, DueInvoice, DueColour,
  BookReport, BookDoc, PriceHistory, PriceSeries, PricePoint, Customer, Product,
  CustomerActivity, ActivityBand,
} from '../types';
import {
  PageHeader, Card, Select, Input, SegmentedTabs, ExportTabs, EmptyState, DownloadButton,
  SearchSelect, TH_CLASS, CAPTION_CLASS, BAND_CLASS,
} from '../components/ui';
// The dashboard's own palette rather than a second one — see its comment.
import { BLUE, BLUE_PALE } from './Dashboard';
import { PivotTable, type PivotTableProps, type PivotSheet } from '../components/PivotTable';
import { useCompanies } from '../components/CompanySelect';
import { useCan } from '../App';
import { fmtMoney, fmtMoneyRound, fmtQty, fmtRate, rateBasis, fmtDate, fiscalYearRange, monthLabel, monthEnd, MONTHS } from '../lib/format';
import { useUrlFilter } from '../lib/useUrlFilter';
import { ColumnFilter, FilteredByStrip } from '../components/ColumnFilter';
import { useColumnFilters, type ColumnFilterSpec, type ColumnFilters } from '../lib/useColumnFilters';
import { OrderPivot } from '../components/OrderPivot';
import type { ProductionPivot, RunSetup } from '../types';

/**
 * The desk's own pivot sheets, drawn from the book rather than kept in Excel
 * (2026-09-15, from screenshots of four sheets): what is planned for
 * production and when, what is confirmed but not yet scheduled, what was
 * invoiced in each month, and who owes what by when. Each is one tab chosen
 * by `?view=`, and **every figure is a link** into the list it was summed
 * from — the "linked version" the client asked for.
 *
 * Three rules. **Every currency, one after another**: the server groups
 * every row by currency and never adds across them, and each sheet here
 * draws a block per currency, stacked, under its own heading (2026-10-31, the
 * client: *"instead of filter for different currency we can show different
 * currencies one after another"*). A selector was what this page had, and it
 * put two thirds of the book behind a control — stacking states the rule on
 * the page instead. **The tabs a person sees are the ones they may read** —
 * the proforma pivots are `proforma`, invoiced-by-month is `invoice`, the due
 * list is `payment`, and the server guards each route the same way. And the
 * date columns are the server's: a month with nothing in it is still a
 * column, so the sheet reads Apr…Mar with the gaps visible.
 */
type View = 'planned' | 'unscheduled' | 'dispatch' | 'due' | 'book' | 'price-history' | 'customers' | 'production';

const TABS: { key: View; label: string; needs: string; subtitle: string }[] = [
  { key: 'planned', label: 'Planned for production', needs: 'proforma', subtitle: 'Proformas with a sales order booked, by the date production is planned for' },
  { key: 'unscheduled', label: 'Yet to be scheduled', needs: 'proforma', subtitle: 'Proformas with the buyer, and those confirmed but not yet given a production date' },
  { key: 'dispatch', label: 'Dispatch by month', needs: 'invoice', subtitle: 'Commercial invoices raised, by the month of the invoice' },
  { key: 'due', label: 'Due', needs: 'payment', subtitle: 'Every invoice still owing money that is overdue or falls due within two weeks' },
  /*
   * Gated on `order`, which is the broadest of the three it spans — the
   * server decides per document kind (see `bookDocs`) and tells the page
   * which it included, so a login holding `order` alone gets the sales
   * orders and is told so rather than shown a short book.
   */
  { key: 'book', label: 'Sales book', needs: 'order', subtitle: 'Every sales order, and the proformas and quotations still open — by customer or by where the goods are going' },
  /*
   * Gated on `order` like the sales book, and for the same reason: it
   * spans the three selling documents and the server decides per kind.
   */
  { key: 'price-history', label: 'Price history', needs: 'order', subtitle: 'What one product has been priced at over time, and to whom — every rate shown per 1000 pieces' },
  /*
   * `order`, and one function is one guard: this sheet reads sales orders and
   * nothing else. `view` is enough — nothing here writes.
   */
  { key: 'customers', label: 'Customer activity', needs: 'order', subtitle: 'How many orders each customer has given, when they last ordered, and who has gone quiet' },
  /*
   * `work_order`, the cell the shift plan board itself is read on: the sheet
   * is the same facts folded, so gating it differently would either refuse
   * somebody their own board or open it to a role that may not see one.
   */
  { key: 'production', label: 'Production', needs: 'work_order', subtitle: 'What each shift was planned for and what came of it — folded by product, colour, work order, line, shift or date' },
];

/**
 * The production sheet's own defaults: product down the side, pieces planned.
 *
 * **The column axis deliberately has none.** It is the one picker with a
 * meaningful empty value — *no column at all* — and a default would make
 * that indistinguishable from *nothing chosen yet*, so the control would read
 * `—` over a sheet folded by month. Found by rendering it. The order book's
 * own pivot answers the same way, so the two read alike, and `Month` is one
 * click away and carried in the URL once it is picked.
 */
const PROD_DEFAULTS = { rows: 'product', measure: 'planned' };

/**
 * The last two years, ending today — the window the price history opens on.
 *
 * A **default, not a rule**: it is written into the boxes so it is on screen
 * and editable before anything is asked for, the call `DEFAULT_VALIDITY_DAYS`
 * records. Built from UTC date parts rather than from an ISO string cut up,
 * which lands a day out either side of Greenwich.
 */
function lastTwoYears(): { from: string; to: string } {
  const n = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const to = new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()));
  const from = new Date(Date.UTC(n.getFullYear() - 2, n.getMonth(), n.getDate()));
  return { from: iso(from), to: iso(to) };
}

/** `2026-09-15` → `15-Sep`, the sheet's own heading. */
function dayLabel(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  return m >= 1 && m <= 12 ? `${d}-${MONTHS[m - 1]}` : iso;
}

/**
 * The currencies present, biggest book first.
 *
 * Not alphabetical, which on an export desk would open every sheet with one
 * domestic row above thirteen USD ones — the reason the selector used to
 * choose the commonest rather than the dashboard's INR. Stacked, that
 * reasoning says which block to put at the top.
 */
function currenciesByWeight(rows: { currency: string }[]): string[] {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.currency, (counts.get(r.currency) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([c]) => c);
}

export default function ReportsPage() {
  const can = useCan();
  const tabs = TABS.filter((t) => can(t.needs));
  const [viewRaw, setView] = useUrlFilter('view');
  const view: View = (tabs.find((t) => t.key === viewRaw) ?? tabs[0])?.key ?? 'planned';
  const [company, setCompany] = useUrlFilter('company');
  /*
   * Export or domestic, over every sheet (2026-11-16, the client: *"Add export
   * domestic filter in reports"*). Under the same `export=1|0` key the order
   * book and the registers use, and in the URL like every filter here, so a
   * narrowed sheet is a link somebody can send.
   */
  const [exportFilter, setExportFilter] = useUrlFilter('export');
  const [from, setFrom] = useUrlFilter('from');
  const [to, setTo] = useUrlFilter('to');
  // The sheets are read per person — *Meisha Total*, *Tannistha Total* — so a
  // SPOC filter, and a subtotal line per SPOC when nobody is chosen.
  const [spoc, setSpoc] = useUrlFilter('spoc');
  const [subtotals, setSubtotals] = useUrlFilter('subtotals');
  /*
   * The Due sheet's header filters, held in the URL like every other list's —
   * so a narrowed sheet is a link somebody can send, and so the **download
   * holds what the screen holds** by the same keys reaching both.
   */
  const dueColumns = useColumnFilters(DUE_FILTERS);
  /*
   * The Customer activity sheet's own header filters and its two ticks, in the
   * URL for the same reason — so *"Sanjib's customers that have gone quiet"*
   * is a link somebody can send, and so the download holds what the screen
   * holds by the same keys reaching both.
   */
  const customerColumns = useColumnFilters(CUSTOMER_FILTERS);
  const [includeNever, setIncludeNever] = useUrlFilter('include_never');
  const [includeDisabled, setIncludeDisabled] = useUrlFilter('include_disabled');
  // Customer or country, on the Sales book alone. In the URL like every
  // other filter here, so a grouping is a link somebody can send.
  const [by, setBy] = useUrlFilter('by');
  // The price history's own four, in the URL like the rest, so a product's
  // trend for one buyer — or for one country — is a link somebody can send.
  const [product, setProduct] = useUrlFilter('product');
  const [customerId, setCustomerId] = useUrlFilter('customer_id');
  const [country, setCountry] = useUrlFilter('country');
  /* The production sheet: which window and line, and how it is folded. The
     shape lives in the URL like every filter here, so a sheet can be
     bookmarked and sent. */
  const [machineId, setMachineId] = useUrlFilter('machine_id');
  const [shift, setShift] = useUrlFilter('shift');
  const [prodRows, setProdRows] = useUrlFilter('rows');
  const [prodRows2, setProdRows2] = useUrlFilter('rows2');
  const [prodCol, setProdCol] = useUrlFilter('col');
  const [prodMeasure, setProdMeasure] = useUrlFilter('measure');
  const companies = useCompanies();
  const fy = fiscalYearRange();
  const twoYears = lastTwoYears();
  // Both are **filters** over documents, so both stay scoped — the rule
  // `useCustomerBook` states about which controls may widen.
  const { data: customers = [] } = useQuery({
    queryKey: ['customers', ''], queryFn: () => api.get<Customer[]>('/api/customers'),
    enabled: view === 'price-history',
  });
  /* The price history picks a product with it; the production sheet **names**
     one, since that fold's raw value is the id a cell drills through on. */
  const { data: catalogue = [] } = useQuery({
    queryKey: ['products', ''], queryFn: () => api.get<Product[]>('/api/products'),
    enabled: view === 'price-history' || view === 'production',
  });
  /* The lines and the shift vocabulary, so the two pickers below name what
     the plant actually runs rather than a list kept here. */
  const { data: runSetup } = useQuery<RunSetup>({
    queryKey: ['run-setup'], queryFn: () => api.get<RunSetup>('/api/production-runs/setup'),
    enabled: view === 'production',
  });

  const params = new URLSearchParams();
  if (company) params.set('company', company);
  // Every tab is narrowed by it, and the download reads this same string, so
  // the file holds what the screen holds without a second thought.
  if (exportFilter) params.set('export', exportFilter);
  if (view === 'dispatch') {
    if (from) params.set('from', from);
    if (to) params.set('to', to);
  }
  if (view === 'book' && by) params.set('by', by);
  /*
   * Server-side, unlike the SPOC picker on the sheets beside this one — and
   * it has to be: half of what this sheet prints (*Collected*, *Balance*,
   * the due date) comes out of the payment walk rather than off a column, so
   * the rows are computed and then narrowed, in one place. The tick lists
   * are measured there too, over every *other* filter.
   */
  if (view === 'due') for (const [k, v] of dueColumns.params) params.set(k, v);
  /*
   * Server-side for the Due sheet's own reason: `months_since` and the band
   * are computed rather than columns of anything, so the rows are worked out
   * and then narrowed, in one place. The two ticks go with them.
   *
   * **The date range is deliberately not sent.** Dormancy is a question about
   * *now* — the dashboard's morning cards ignore the range for the same
   * reason — and "no order in 3 months" measured inside a window is
   * incoherent. (The boxes are drawn only on the `dispatch` tab anyway.)
   */
  if (view === 'customers') {
    for (const [k, v] of customerColumns.params) params.set(k, v);
    if (includeNever === '1') params.set('include_never', '1');
    if (includeDisabled === '1') params.set('include_disabled', '1');
  }
  if (view === 'production') {
    // The window the boxes are showing, whether or not it was typed — a
    // default the form draws has to be the one the server answers.
    params.set('from', from || fy.from);
    params.set('to', to || fy.to);
    if (machineId) params.set('machine_id', machineId);
    if (shift) params.set('shift', shift);
    // Always sent, so the sheet the URL describes is the sheet drawn: a
    // picker whose value is implied by its absence cannot be linked to.
    params.set('rows', prodRows || PROD_DEFAULTS.rows);
    if (prodRows2) params.set('rows2', prodRows2);
    if (prodCol) params.set('col', prodCol);
    params.set('measure', prodMeasure || PROD_DEFAULTS.measure);
  }
  if (view === 'price-history') {
    if (product) params.set('product', product);
    if (customerId) params.set('customer_id', customerId);
    if (country) params.set('country', country);
    // The window the boxes are showing, whether or not it was typed —
    // a default the form draws has to be the one the server answers.
    params.set('from', from || twoYears.from);
    params.set('to', to || twoYears.to);
  }
  const query = params.toString();
  const { data, isPending } = useQuery({
    queryKey: ['report', view, query],
    queryFn: () => api.get<ReportPivot | DispatchReport | DueReport | BookReport | PriceHistory | CustomerActivity | ProductionPivot>(`/api/reports/${view}${query ? `?${query}` : ''}`),
    // Without a product the price history has no question to answer, and
    // the route refuses it — so nothing is asked until one is picked.
    enabled: tabs.length > 0 && (view !== 'price-history' || !!product),
  });

  /**
   * Every list link keeps the company and the export side the report is
   * showing — both under the keys those lists read themselves, so a cell
   * opens the same half of the book it was summed from rather than widening
   * back to the whole of it.
   */
  const listUrl = (path: string, extra: Record<string, string> = {}) => {
    const p = new URLSearchParams();
    if (company) p.set('company', company);
    if (exportFilter) p.set('export', exportFilter);
    for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
    return p.toString() ? `${path}?${p}` : path;
  };

  const tab = TABS.find((t) => t.key === view)!;
  /*
   * The Sales book states its currencies as per-currency totals rather than
   * one per row, so it is read from those — weighted by how many lines each
   * carries, which is what `currenciesByWeight` orders them by.
   */
  const bookData = view === 'book' ? (data as BookReport | undefined) : undefined;
  const priceData = view === 'price-history' ? (data as PriceHistory | undefined) : undefined;
  /*
   * The picker's list: what the server found, plus whatever is picked if it
   * is not among them — which happens the moment somebody changes product
   * with a country still set. Dropping it instead would leave the select
   * showing *Every country* over an empty chart, which reads as a product
   * that has never been priced.
   */
  const countryOptions = (() => {
    const list = priceData?.countries ?? (country ? [country] : []);
    return country && !list.includes(country) ? [country, ...list] : list;
  })();
  /*
   * Production carries **no money at all**, so it has neither a currency to
   * block by nor a SPOC to narrow by — a shift belongs to a line, not to a
   * person. Both controls are therefore absent on it rather than drawn empty.
   */
  const prodData = view === 'production' ? (data as ProductionPivot | undefined) : undefined;
  const prodDrillParams = (() => {
    const p = new URLSearchParams();
    p.set('from', from || fy.from);
    p.set('to', to || fy.to);
    if (machineId) p.set('machine_id', machineId);
    if (shift) p.set('shift', shift);
    return p;
  })();
  const currencyRows: { currency: string }[] = bookData
    ? bookData.totals.flatMap((t) => Array.from({ length: t.lines }, () => ({ currency: t.currency })))
    : priceData
      ? priceData.series.flatMap((s) => s.points.map((p) => ({ currency: p.currency })))
      /*
       * Customer activity is **one table, not a block per currency**: its
       * grain is the customer, and a block each would give a two-book buyer
       * two rows with two different "last order" dates. Its Value cell lists
       * each currency instead, which keeps the never-added rule without
       * splitting the row.
       */
      : !data || view === 'book' || view === 'price-history' || view === 'customers' || view === 'production'
        ? []
        // The Due sheet's rows carry their own currency since they went flat,
        // so these three read alike rather than through a discriminator.
        : (data as ReportPivot | DispatchReport | DueReport).rows;
  // Every currency present, biggest book first — each gets its own block.
  const present = currenciesByWeight(currencyRows);
  /*
   * The people on the sheet. The three pivots carry a SPOC per row; the Due
   * list carries one per **invoice** (2026-11-16), so it is read out of the
   * groups' own invoices — one list, so the picker offers exactly who is on
   * the sheet in front of it whichever sheet that is.
   */
  /*
   * **Customer activity is offered no SPOC picker**, deliberately: a SPOC is
   * per *order*, so narrowing by one would make *last order* mean "last order
   * handled by Meisha" — a different fact from the one the sheet is about.
   * The axis for *"my customers who have gone quiet"* is the **Owner** column,
   * which carries its own funnel.
   */
  const spocs = !data || view === 'book' || view === 'price-history' || view === 'customers' || view === 'production' || view === 'due'
    ? []
    : [...new Set((data as ReportPivot | DispatchReport).rows.map((r) => r.spoc))].sort();
  /*
   * No `currency` on the download: the sheet shows every currency now, and
   * the route's own rule is that without one every row goes with its currency
   * in a column — so the file holds what the screen holds by doing nothing.
   */
  const exportHref = (() => {
    /*
     * The SPOC is a **screen** filter — the server answers with every row and
     * the page narrows them, so picking a person costs no refetch — but the
     * file still has to hold what the screen holds, which is the one rule
     * every export here is written to. So it rides the download href alone.
     */
    const q = new URLSearchParams(query);
    if (spoc && view !== 'book' && view !== 'price-history' && view !== 'due' && view !== 'customers') q.set('spoc', spoc);
    return `/api/reports/${view}/export${q.toString() ? `?${q}` : ''}`;
  })();

  if (tabs.length === 0) return <EmptyState message="Nothing here is yours to read." />;

  return (
    <div>
      <PageHeader
        title="Reports"
        subtitle={tab.subtitle}
        actions={(
          <>
            {/* Nothing to download until a product is named. */}
            {(view !== 'price-history' || !!product) && (
              <DownloadButton href={exportHref} title="Download this sheet as a spreadsheet — every currency, each row carrying its own" />
            )}
            <SegmentedTabs<View>
              value={view}
              onChange={(v) => setView(v === tabs[0].key ? '' : v)}
              tabs={tabs.map((t) => ({ key: t.key, label: t.label }))}
            />
          </>
        )}
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {/*
          First in the row, as on the order book and the two registers, and
          deliberately not up among the tabs: those are *views* of this page,
          where this says which half of the book each of them reads.
        */}
        <ExportTabs value={exportFilter} onChange={setExportFilter} />
        {companies.length > 1 && (
          <Select className="w-48" value={company} onChange={(e) => setCompany(e.target.value)}>
            <option value="">All companies</option>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
          </Select>
        )}
        {view === 'price-history' && (
          <>
            {/* The catalogue is the one list long enough to need a
                searchable picker — `SearchSelect`'s own rule. */}
            <SearchSelect
              className="w-72"
              value={product}
              onChange={setProduct}
              placeholder="Pick a product…"
              options={catalogue.map((p) => ({
                value: String(p.id),
                label: p.name,
                hint: [p.color, p.unit].filter(Boolean).join(' · '),
                keywords: p.hsn_code ?? '',
              }))}
            />
            <Select className="w-52" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">Every customer</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
            {/*
              Built from the destinations this product has actually been
              priced to — there is no country master to pick from, these being
              whatever the desk typed on the document, so a fixed list would
              offer values that can only ever return nothing. The server
              measures it with this filter left out, which is what lets a
              choice be undone; a value no longer among them is kept and said
              so, or the chart would empty with nothing on screen to explain it.
            */}
            <Select className="w-52" value={country} onChange={(e) => setCountry(e.target.value)}>
              <option value="">Every country</option>
              {countryOptions.map((c) => (
                <option key={c} value={c}>{c}{priceData && !priceData.countries.includes(c) ? ' — none here' : ''}</option>
              ))}
            </Select>
            <Input type="date" className="w-40" value={from || twoYears.from} onChange={(e) => setFrom(e.target.value === twoYears.from ? '' : e.target.value)} />
            <Input type="date" className="w-40" value={to || twoYears.to} onChange={(e) => setTo(e.target.value === twoYears.to ? '' : e.target.value)} />
            {priceData && priceData.included.length < 3 && (
              <span className="text-xs text-amber-700" title="The server sends only the document kinds this login may read">
                {priceData.included.map((d) => PRICE_DOC_LABEL[d]).join(' and ')} only — the rest is not yours to read
              </span>
            )}
          </>
        )}
        {view === 'book' && (
          <>
            <SegmentedTabs<'customer' | 'country'>
              value={by === 'country' ? 'country' : 'customer'}
              onChange={(v) => setBy(v === 'customer' ? '' : v)}
              tabs={[{ key: 'customer', label: 'By customer' }, { key: 'country', label: 'By country' }]}
            />
            {bookData && bookData.included.length < 3 && (
              <span className="text-xs text-amber-700" title="The server sends only the document kinds this login may read">
                {bookData.included.map((d) => BOOK_DOC_LABEL[d]).join(' and ')} only — the rest is not yours to read
              </span>
            )}
          </>
        )}
        {view === 'dispatch' && (
          <>
            <Input type="date" className="w-40" value={from || fy.from} onChange={(e) => setFrom(e.target.value === fy.from ? '' : e.target.value)} />
            <span className="text-sm text-slate-400">to</span>
            <Input type="date" className="w-40" value={to || fy.to} onChange={(e) => setTo(e.target.value === fy.to ? '' : e.target.value)} />
          </>
        )}
        {view === 'production' && (
          <>
            <Input type="date" className="w-40" value={from || fy.from} onChange={(e) => setFrom(e.target.value === fy.from ? '' : e.target.value)} />
            <span className="text-sm text-slate-400">to</span>
            <Input type="date" className="w-40" value={to || fy.to} onChange={(e) => setTo(e.target.value === fy.to ? '' : e.target.value)} />
            {/*
              Only two controls narrow this sheet, and that is the design
              rather than a gap: **a filter picks the window and a dimension
              cuts it**. Product, colour, work order and shift are all down
              the side or across the top, where the fold shows every value at
              once instead of one — which is what *colour-wise breakup* and
              *work order progress* actually ask for. The server takes all six
              as filters, so a link can still narrow to one of them.
            */}
            <Select className="w-44" value={machineId} onChange={(e) => setMachineId(e.target.value)}>
              <option value="">All lines</option>
              {(runSetup?.lines ?? []).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </Select>
            <Select className="w-36" value={shift} onChange={(e) => setShift(e.target.value)}>
              <option value="">All shifts</option>
              {(runSetup?.shifts ?? []).map((sh) => <option key={sh.key} value={sh.key}>{sh.label}</option>)}
            </Select>
          </>
        )}
        {/*
          Not on the Due sheet, which has a **SPOC funnel in its own heading**
          since 2026-12-04 — two controls over one fact is how the two come to
          disagree, and the funnel is the one on the column it filters. It was
          drawn here for the fortnight between that column arriving and its
          filter; a `?view=due&spoc=` link saved in that time is ignored, the
          rule this page follows about every key it no longer reads.
        */}
        {view !== 'due' && spocs.length > 0 && (
          <Select className="w-40" value={spoc} onChange={(e) => setSpoc(e.target.value)}>
            <option value="">All SPOCs</option>
            {spocs.map((s) => <option key={s} value={s}>{s || '— none —'}</option>)}
          </Select>
        )}
        {view !== 'due' && !spoc && spocs.length > 1 && (
          <label className="flex items-center gap-1.5 text-sm text-slate-600">
            <input type="checkbox" checked={subtotals === '1'} onChange={(e) => setSubtotals(e.target.checked ? '1' : '')} />
            Subtotal per SPOC
          </label>
        )}
        {/*
          What the customer header used to give, kept as a tick rather than
          lost when the sheet went flat (2026-12-04). Off by default, which is
          what was asked for; the **download is flat either way**, a Total line
          among the rows being the one thing that gets in the way of pivoting
          the file in Excel — which is what their own spreadsheet is for.
        */}
        {view === 'due' && (
          <label className="flex items-center gap-1.5 text-sm text-slate-600">
            <input type="checkbox" checked={subtotals === '1'} onChange={(e) => setSubtotals(e.target.checked ? '1' : '')} />
            Subtotal per customer
          </label>
        )}
        {/*
          The one place the filter's answer needs explaining. These two sheets
          are built from commercial invoices, and the commercial invoice has
          been export-only since 2026-09-16 — a domestic sale is invoiced in
          Tally — so *Domestic* here is the invoices raised before that rule
          and nothing since. An empty sheet with nothing to say why reads as a
          fault, which is what this one line is for.
        */}
        {exportFilter === '0' && (view === 'dispatch' || view === 'due') && (
          <span className="text-xs text-slate-500" title="POST /api/invoices refuses a domestic invoice, so nothing new is raised on this side of the book">
            The commercial invoice is export-only — a domestic sale is invoiced in Tally, so only invoices raised before that rule are here.
          </span>
        )}
        {present.length === 1
          ? <span className="text-sm text-slate-500">All figures in {present[0]}.</span>
          : present.length > 1 && (
            <span className="text-sm text-slate-500" title="Money only adds up within one currency, so nothing here is added across them">
              {present.join(' · ')} — one block each, never added together.
            </span>
          )}
      </div>

      {/*
        The shape pickers sit on a **labelled row of their own**, not in the
        filter row above — the call the order book's own pivot records: four
        unlabelled selects among the filters read as four more filters, when
        the shape is the opposite of a filter. It says how what is left is
        folded, not which rows are left.
      */}
      {view === 'production' && prodData && (
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <div>
            <div className={CAPTION_CLASS}>Down the side</div>
            <Select className="w-44" value={prodRows || PROD_DEFAULTS.rows} onChange={(e) => setProdRows(e.target.value)}>
              {prodData.dimensions.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </Select>
          </div>
          <div>
            <div className={CAPTION_CLASS}>and then by…</div>
            <Select className="w-44" value={prodRows2} onChange={(e) => setProdRows2(e.target.value)}>
              <option value="">—</option>
              {prodData.dimensions.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </Select>
          </div>
          <div>
            <div className={CAPTION_CLASS}>Across the top</div>
            <Select className="w-44" value={prodCol} onChange={(e) => setProdCol(e.target.value)}>
              <option value="">—</option>
              {prodData.dimensions.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
            </Select>
          </div>
          <div>
            <div className={CAPTION_CLASS}>Showing</div>
            <Select className="w-48" value={prodMeasure || PROD_DEFAULTS.measure} onChange={(e) => setProdMeasure(e.target.value)}>
              {prodData.measures.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
            </Select>
          </div>
          <ProductionStrip summary={prodData.summary} />
        </div>
      )}

      {view === 'price-history' && !product ? (
        <EmptyState message="Pick a product to see what it has been priced at, and to whom." />
      ) : isPending || !data ? (
        <div className="py-8 text-center text-sm text-slate-400">Loading…</div>
      ) : view === 'price-history' ? (
        <PriceChart report={data as PriceHistory} currencies={present} listUrl={listUrl} />
      ) : view === 'production' ? (
        <OrderPivot
          pivot={data as ProductionPivot}
          /*
           * The sheet's **filters**, not its shape: `rows`, `col` and
           * `measure` say how this grid is folded and mean nothing on a
           * board, so carrying them through would put four dead keys on
           * every cell's URL.
           */
          params={prodDrillParams}
          label={(dim, value) => productionLabel(dim, value, runSetup, catalogue)}
          /*
           * A cell drills into the **board**, not the order book: these are
           * runs rather than order lines, and a link that landed on a list
           * which does not add up to the figure it was clicked from is worse
           * than no link — the rule this grid already states about a
           * dimension the destination cannot filter on.
           */
          target={{ path: '/shift-plan' }}
          unit="work order share"
          distinct={{ runs: 'shift' }}
        />
      ) : view === 'book' ? (
        <BookTable report={data as BookReport} currencies={present} listUrl={listUrl} />
      ) : view === 'due' ? (
        <DueTable
          report={data as DueReport}
          currencies={present}
          columns={dueColumns}
          facetQuery={query}
          subtotals={subtotals === '1'}
          listUrl={listUrl}
        />
      ) : view === 'customers' ? (
        <CustomerActivityTable
          report={data as CustomerActivity}
          columns={customerColumns}
          facetQuery={query}
          includeNever={includeNever === '1'}
          onIncludeNever={(v) => setIncludeNever(v ? '1' : '')}
          includeDisabled={includeDisabled === '1'}
          onIncludeDisabled={(v) => setIncludeDisabled(v ? '1' : '')}
          exportSide={exportFilter}
          listUrl={listUrl}
        />
      ) : (
        <Pivot view={view} data={data as ReportPivot | DispatchReport} currencies={present} spoc={spoc} subtotals={!spoc && subtotals === '1'} listUrl={listUrl} />
      )}
    </div>
  );
}

/**
 * The three customer × SPOC pivots, differing only in what a column is and
 * where a cell links — and each drawn **once per currency**, stacked, since
 * money only adds up within one.
 */
function Pivot({ view, data, currencies, spoc, subtotals, listUrl }: {
  view: Exclude<View, 'due'>;
  data: ReportPivot | DispatchReport;
  /** Every currency on the sheet, biggest book first — one table each. */
  currencies: string[];
  /** One person's rows only; blank means everybody. */
  spoc: string;
  subtotals: boolean;
  listUrl: (path: string, extra?: Record<string, string>) => string;
}) {
  const picked = data.rows.filter((r) => !spoc || r.spoc === spoc);
  const customer = (id: number) => `/customers/${id}`;
  const proformas = (id: number, status: string) => listUrl('/proformas', { customer_id: String(id), status });
  const receivables = (id: number, extra: Record<string, string>) => listUrl('/payments', { view: 'receivables', customer_id: String(id), ...extra });

  /**
   * One block per currency, each closing on its own Grand Total — which is
   * the server's per-currency figure, or, narrowed to one SPOC, that
   * person's rows added up, as the sheet's own filter would show.
   *
   * A currency with nothing left after the SPOC filter is not drawn at all:
   * a heading over an empty block reads as a sheet that failed to load.
   */
  const blocks: PivotSheet[] = currencies
    .map((c) => ({ currency: c, rows: picked.filter((r) => r.currency === c) }))
    .filter((b) => b.rows.length > 0)
    .map(({ currency: c, rows }) => ({
      currency: c,
      rows,
      totals: spoc
        ? {
          currency: c,
          count: rows.reduce((n, r) => n + r.count, 0),
          total: rows.reduce((n, r) => n + r.total, 0),
          cells: Object.fromEntries(data.columns.map((k) => [k, rows.reduce((n, r) => n + (r.cells[k] ?? 0), 0)])),
        }
        : data.totals.find((t) => t.currency === c),
    }));

  const sheets = (spec: Omit<PivotTableProps, 'sheets' | 'named'>, footnote: string) => (
    <div className="space-y-2">
      <PivotTable {...spec} sheets={blocks} named={blocks.length > 1} />
      {/* Said once under the sheet rather than under each block of it. */}
      {blocks.length > 0 && <p className="px-1 text-xs text-slate-400">{footnote}</p>}
    </div>
  );

  if (view === 'planned') {
    return sheets({
      columns: data.columns.map((d) => ({ key: d, label: dayLabel(d), title: d })),
      subtotalBySpoc: subtotals,
      rowHref: (r) => customer(r.customer_id),
      cellHref: (r) => proformas(r.customer_id, 'in_production'),
      totalHref: (r) => proformas(r.customer_id, 'in_production'),
      emptyMessage: 'Nothing booked with a production date. Set the Revised Production Date on a sales order and it appears here.',
    }, "Each column is the sales order's revised production date (else its scheduled or promised one). A cell opens that customer's booked proformas.");
  }
  if (view === 'unscheduled') {
    return sheets({
      columns: [
        { key: 'confirmed', label: 'Confirmed – not scheduled', title: 'Order confirmed or advance received, or booked with no production date yet' },
        { key: 'pending', label: 'Pending', title: 'Sent to the buyer, not yet confirmed' },
      ],
      subtotalBySpoc: subtotals,
      rowHref: (r) => customer(r.customer_id),
      cellHref: (r, col) => proformas(r.customer_id, col === 'pending' ? 'sent' : 'order_confirmed,advance_received,in_production'),
      totalHref: (r) => proformas(r.customer_id, 'sent,order_confirmed,advance_received,in_production'),
      emptyMessage: 'Nothing waiting: every live proforma is either lapsed, booked with a date, or finished.',
    }, 'Pending is a proforma with the buyer; Confirmed – not scheduled is one confirmed or paid against, or booked with no production date yet. Lapsed offers are not counted.');
  }
  const d = data as DispatchReport;
  return sheets({
    columns: d.columns.map((m) => ({ key: m, label: monthLabel(m), title: m })),
    subtotalBySpoc: subtotals,
    rowHref: (r) => customer(r.customer_id),
    cellHref: (r, m) => receivables(r.customer_id, { from: `${m}-01`, to: monthEnd(m) }),
    totalHref: (r) => receivables(r.customer_id, { from: d.from, to: d.to }),
    emptyMessage: 'No commercial invoices in this range.',
  }, `Commercial invoices by the month of their date, ${fmtDate(d.from)} to ${fmtDate(d.to)}. A cell opens the Receivables tracker for that customer and month.`);
}

/**
 * How near a due date is, **on the due date and nowhere else** (2026-12-08,
 * the client with the sheet in front of them: *"Do not make whole line red
 * just add red on due date"*).
 *
 * It was a tint across the whole row plus a dot beside the invoice number,
 * and on their own book that is most of the sheet: nearly every row is
 * overdue, so a rose band ran down the page and the one yellow row — the
 * thing actually worth spotting — had to be found inside it. A signal that
 * covers everything signals nothing.
 *
 * Text rather than a tinted cell, which is what *add red on due date* asks
 * for and also what keeps the sheet readable: ten money columns beside a
 * patchwork of coloured cells is a worse page than ten money columns beside
 * one coloured date. The **dot went with the band** — with the date carrying
 * it, a dot in the number column is the same fact said twice in two places,
 * which is the one thing *just* rules out.
 */
const DUE_TEXT: Record<DueColour, string> = {
  red: 'font-semibold text-red-700',
  yellow: 'font-semibold text-amber-800',
  green: 'font-semibold text-green-700',
};

/** What the Days column prints a row as, and what its tick list offers. */
const DUE_STATUS_LABEL: Record<string, string> = {
  red: 'Overdue',
  yellow: 'Due within 7 days',
  green: 'Due in 8 to 14 days',
  none: 'No due date',
};

/**
 * The sheet's header filters — **every column**, the way the proforma list
 * does it (2026-12-04, the client: *"similar option to filter like in PI"*).
 *
 * The keys and the labels are the server's `DUE_FILTERABLE`, so a funnel and
 * the rows it narrows are one description rather than two. *Status* is drawn
 * on the **Days** heading, which is the column that prints it in words — and
 * it is the one way to ask for the invoices with no due date at all, a blank
 * date falling in no range by `columnWhere`'s own rule.
 */
const DUE_FILTERS: ColumnFilterSpec[] = [
  { key: 'customer', label: 'Customer name', kind: 'values' },
  { key: 'spoc', label: 'SPOC', kind: 'values' },
  { key: 'date', label: 'CI date', kind: 'dates' },
  { key: 'number', label: 'CI Number', kind: 'values' },
  { key: 'pi_number', label: 'PI ref', kind: 'values' },
  { key: 'amount', label: 'Bill amount', kind: 'numbers' },
  { key: 'collected', label: 'Collected', kind: 'numbers' },
  { key: 'balance', label: 'Balance', kind: 'numbers' },
  { key: 'eta', label: 'Shipment ETA', kind: 'dates' },
  { key: 'due_date', label: 'Due date', kind: 'dates' },
  { key: 'status', label: 'Days', kind: 'values', labels: DUE_STATUS_LABEL },
];

/** Customer-wise, in the order the rows already arrive in. */
function byCustomer(rows: DueInvoice[]): { id: number; name: string; rows: DueInvoice[] }[] {
  const out: { id: number; name: string; rows: DueInvoice[] }[] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && last.id === r.customer_id) last.rows.push(r);
    else out.push({ id: r.customer_id, name: r.customer_name, rows: [r] });
  }
  return out;
}

/**
 * Every invoice still owing money that is overdue or falls due within two
 * weeks — **one row per invoice, the customer on each of them** (2026-12-04,
 * the client with their own spreadsheet header beside this sheet: *"I need
 * customer wise in line and similar option to filter like in PI"*).
 *
 * It was a customer **header** with its invoices indented under it, which is
 * where their first screenshot put it (2026-09-15, *"Customer wise – Total
 * invoice amount and due amount with date"*). Flat, it is their own column
 * list in their own order and **every column carries a filter** — which is
 * what a header spanning the table cannot do, and is the half of the ask that
 * decides the shape. The rows are still sorted by customer, so a buyer's are
 * adjacent and still read in the order they want chasing.
 *
 * **What the grouping bought is a tick rather than a loss.** *Subtotal per
 * customer* draws the per-buyer lines back, with the Receivables link on the
 * balance where it has always been. Off by default, which is what was asked.
 *
 * **An undated invoice is an ordinary row now**, carrying em-dashes where the
 * dates would be, rather than a line of its own under the customer — so the
 * figures under the table are exactly the rows above them, where the screen
 * used to total the dated ones and the download the lot. The Days filter
 * offers *No due date* as the way to ask for precisely these.
 *
 * **One table, a block per currency**, the rule this page follows: money only
 * adds up within one, so each block closes on its own Grand Total and nothing
 * is ever added across them.
 */
function DueTable({ report, currencies, columns, facetQuery, subtotals, listUrl }: {
  report: DueReport;
  currencies: string[];
  columns: ColumnFilters;
  /** Every filter the sheet is under, so a tick list offers reachable values only. */
  facetQuery: string;
  /** Draw the per-customer lines the grouping used to give. */
  subtotals: boolean;
  listUrl: (path: string, extra?: Record<string, string>) => string;
}) {
  const rows = report.rows;
  const used = currencies.filter((c) => rows.some((r) => r.currency === c));
  const num = 'whitespace-nowrap py-1.5 pr-3 text-right tabular-nums';
  const dash = <span className="text-slate-300">—</span>;
  const COLS = DUE_FILTERS.length;

  /** One funnel, drawn inside its heading — the proforma list's own. */
  const filterFor = (key: string) => {
    const spec = DUE_FILTERS.find((c) => c.key === key)!;
    return (
      <ColumnFilter
        column={key}
        kind={spec.kind}
        label={spec.label}
        labels={spec.labels}
        value={columns.get(key)}
        onChange={(v) => columns.set(key, v)}
        query={facetQuery}
        path="/api/reports/due/facet"
      />
    );
  };

  const strip = (
    <FilteredByStrip
      columns={columns.filtered}
      onClear={(key) => columns.set(key, {})}
      onClearAll={columns.clearAll}
    />
  );

  if (used.length === 0) {
    return (
      <div>
        {strip}
        <Card>
          <EmptyState message={columns.filtered.length > 0
            ? 'Nothing matches those filters.'
            : `Nothing overdue or falling due by ${fmtDate(report.until)}.`}
          />
        </Card>
      </div>
    );
  }
  const named = used.length > 1;

  const line = (inv: DueInvoice) => (
    <tr key={inv.id}>
      {/*
        Whose it is, on the row. Plain rather than brand-coloured: forty
        names down the first column in the accent is the loudest thing on a
        sheet whose own signal is one coloured date.
      */}
      <td className="whitespace-nowrap py-1.5 pr-3">
        <Link to={`/customers/${inv.customer_id}`} className="font-medium hover:underline">{inv.customer_name}</Link>
      </td>
      {/* Blank recedes rather than reading as a fault — the em-dash rule. */}
      <td className="whitespace-nowrap py-1.5 pr-3">{inv.spoc || dash}</td>
      <td className="whitespace-nowrap py-1.5 pr-3">{fmtDate(inv.date)}</td>
      <td className="whitespace-nowrap py-1.5 pr-3">
        <Link to={`/invoices/${inv.id}`} className="font-medium hover:underline">{inv.number}</Link>
      </td>
      {/*
        The proforma the buyer ordered against. An em-dash where the record
        names none — which is every invoice raised straight from an order on
        a book with no proforma behind it, an absence rather than a fault.
      */}
      <td className="whitespace-nowrap py-1.5 pr-3">{inv.pi_number || dash}</td>
      <td className={num}>{fmtMoney(inv.grand_total, inv.currency)}</td>
      <td className={num}>
        {fmtMoney(inv.collected, inv.currency)}
        {/*
          A credit note closes a balance without anybody paying, so on such a
          row Bill - Collected is not the Balance beside it. Said here rather
          than in a column of its own: credit notes left the sidebar on
          2026-09-20 and a note already on file still credits its invoice, so
          this is a rare row and an empty column on every other one would be
          width spent on nothing. The download carries it as a column, a
          spreadsheet having no room for a grey second line.
        */}
        {inv.credited > 0 && (
          <div
            className="text-xs font-normal text-slate-400"
            title="Credited back by a credit note — the balance moved, but nobody paid it"
          >
            {fmtMoney(inv.credited, inv.currency)} credited
          </div>
        )}
      </td>
      <td className={`${num} font-semibold`}>{fmtMoney(inv.balance_due, inv.currency)}</td>
      {/*
        When the goods land. The same date the column beside it falls back to
        on an invoice nobody typed a due date for — one rule, `latestEta`, so
        the two can never name different days.
      */}
      <td className="whitespace-nowrap py-1.5 pr-3">{inv.eta ? fmtDate(inv.eta) : dash}</td>
      {/*
        The one cell that carries the colour. `on arrival` stays at 70%
        opacity, so it inherits the hue without competing with the date it
        qualifies.
      */}
      <td className={`whitespace-nowrap py-1.5 pr-3 ${inv.colour ? DUE_TEXT[inv.colour] : ''}`}>
        {inv.due_date ? (
          <>
            {fmtDate(inv.due_date)}
            {inv.due_on_arrival && <span className="ml-1 text-xs font-normal opacity-70">on arrival</span>}
          </>
        ) : (
          <span className="text-slate-300" title="Set a due date on the invoice, or an ETA on its dispatch">—</span>
        )}
      </td>
      <td className={num}>
        {inv.days_to_due == null ? dash
          : inv.days_to_due < 0 ? `${-inv.days_to_due} overdue`
            : inv.days_to_due === 0 ? 'today'
              : `in ${inv.days_to_due}`}
      </td>
    </tr>
  );

  const add = (list: DueInvoice[], pick: (i: DueInvoice) => number) => list.reduce((n, i) => n + pick(i), 0);

  return (
    <div className="space-y-2">
      {strip}
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            {/*
              The client's own column list, in their own words (2026-12-04):
              Customer name, CI date, CI Number, PI ref, Bill amount,
              Collected, Balance, Shipment ETA, Due date.

              SPOC and Days are the two kept beyond their list. SPOC is their
              own instruction of 2026-11-16; Days is what the red / yellow /
              green is counting, and reading it off two dates in your head
              down a column is how a fortnight's slip goes unnoticed.
            */}
            <tr className={TH_CLASS}>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">Customer name{filterFor('customer')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">SPOC{filterFor('spoc')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">CI date{filterFor('date')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">CI Number{filterFor('number')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">PI ref{filterFor('pi_number')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center justify-end gap-0.5">Bill amount{filterFor('amount')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center justify-end gap-0.5">Collected{filterFor('collected')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center justify-end gap-0.5">Balance{filterFor('balance')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">Shipment ETA{filterFor('eta')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center gap-0.5">Due date{filterFor('due_date')}</span>
              </th>
              <th className="whitespace-nowrap pb-2 pr-3">
                <span className="flex items-center justify-end gap-0.5">Days{filterFor('status')}</span>
              </th>
            </tr>
          </thead>
          {used.flatMap((currency) => {
            const mine = rows.filter((r) => r.currency === currency);
            return [
              named ? (
                <tbody key={`band|${currency}`}>
                  <tr><td colSpan={COLS} className={BAND_CLASS}>{currency || '—'}</td></tr>
                </tbody>
              ) : null,
              ...(subtotals
                ? byCustomer(mine).map((g) => {
                  const undated = g.rows.filter((i) => !i.due_date).length;
                  return (
                    <tbody key={`${currency}|${g.id}`} className="border-b border-slate-200">
                      {g.rows.map(line)}
                      <tr className="bg-slate-50 font-semibold">
                        <td className="whitespace-nowrap py-2 pr-3" colSpan={5}>
                          {g.name} Total
                          <span className="ml-2 text-xs font-normal text-slate-400">
                            {g.rows.length} invoice{g.rows.length === 1 ? '' : 's'}
                            {undated > 0 && ` · ${undated} with no due date`}
                          </span>
                        </td>
                        <td className={num}>{fmtMoneyRound(add(g.rows, (i) => i.grand_total), currency)}</td>
                        <td className={num}>{fmtMoneyRound(add(g.rows, (i) => i.collected), currency)}</td>
                        <td className={num}>
                          <Link
                            to={listUrl('/payments', { view: 'receivables', customer_id: String(g.id), status: 'pending' })}
                            className="rounded px-1 hover:bg-brand-50 hover:text-brand-700"
                            title="Open the Receivables tracker for this customer"
                          >
                            {fmtMoneyRound(add(g.rows, (i) => i.balance_due), currency)}
                          </Link>
                        </td>
                        <td colSpan={3} />
                      </tr>
                    </tbody>
                  );
                })
                : [<tbody key={`rows|${currency}`}>{mine.map(line)}</tbody>]),
              <tbody key={`total|${currency}`}>
                <tr className="border-t-2 border-slate-300 font-semibold">
                  <td className="py-2 pr-3" colSpan={5}>Grand Total{named ? ` — ${currency || '—'}` : ''}</td>
                  <td className={num}>{fmtMoneyRound(add(mine, (i) => i.grand_total), currency)}</td>
                  <td className={num}>{fmtMoneyRound(add(mine, (i) => i.collected), currency)}</td>
                  <td className={num}>{fmtMoneyRound(add(mine, (i) => i.balance_due), currency)}</td>
                  <td colSpan={3} />
                </tr>
              </tbody>,
            ];
          })}
        </table>
      </Card>
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-xs text-slate-500">
        {/* Drawn in the colour it names, so the legend is a sample of the
            due-date column rather than a description of one. */}
        <span className={DUE_TEXT.red}>{DUE_STATUS_LABEL.red}</span>
        <span className={DUE_TEXT.yellow}>{DUE_STATUS_LABEL.yellow}</span>
        <span className={DUE_TEXT.green}>{DUE_STATUS_LABEL.green}</span>
        <span>Window to {fmtDate(report.until)}. Due date is the one typed on the invoice, else the shipment's ETA.</span>
        {/* Why some rows carry no colour at all — stated rather than left to be worked out. */}
        {report.undated_count > 0 && (
          <span>{report.undated_count} with no due date — an em-dash in that column, and asked for on the Days filter.</span>
        )}
        <span>Collected is what has been banked — the proforma's advance included.</span>
      </p>
    </div>
  );
}

/** What each document kind is called on screen. */
const BOOK_DOC_LABEL: Record<BookDoc, string> = {
  order: 'Sales Order',
  proforma: 'Proforma',
  quotation: 'Quotation',
};

/** The three, in the order the sheet's own headings name them. */
const DOC_KINDS: BookDoc[] = ['order', 'proforma', 'quotation'];

const BOOK_DOC_PATH: Record<BookDoc, string> = {
  order: '/orders',
  proforma: '/proformas',
  quotation: '/quotations',
};

/**
 * The sales book: a group per customer or per destination, opening on the
 * lines it is made of (2026-10-16, the client: *"a summary … capturing date,
 * product info, qty, unit price and total"*).
 *
 * **A summary that opens**, the shape *Raw Material Required* uses: the live
 * book runs to several hundred lines, so a flat listing would be a sheet
 * nobody could read at the top, while a total with no way into it would not
 * answer the half of the question that names a product and a price. The group
 * row is the summary; the lines under it are the detail, and the group's total
 * is exactly the sum of them.
 *
 * **One table, a block per currency**, the rule this page follows: the lines
 * of each block are that currency's and the group's figure is that
 * currency's own, never a sum across them. One table rather than a card each
 * so the six columns line up down the page — `PivotTable` records what
 * happened when that was tried the other way.
 */
function BookTable({ report, currencies, listUrl }: {
  report: BookReport;
  currencies: string[];
  listUrl: (path: string, extra?: Record<string, string>) => string;
}) {
  // Keyed by currency as well as group: the same customer appears in two
  // blocks, and one key would open and close both together.
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (key: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const used = currencies.filter((c) => report.groups.some((g) => g.lines.some((l) => l.currency === c)));
  const byCountry = report.by === 'country';
  if (!used.length) {
    return <EmptyState message="Nothing open. Every sales order is here, with the proformas and quotations not yet converted." />;
  }
  const named = used.length > 1;

  return (
    <div className="space-y-2">
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className={TH_CLASS}>
              <th className="pb-2 pr-3">{byCountry ? 'Country / destination' : 'Customer'}</th>
              <th className="pb-2 pr-3 text-right">Sales orders</th>
              <th className="pb-2 pr-3 text-right">Proformas</th>
              <th className="pb-2 pr-3 text-right">Quotations</th>
              <th className="pb-2 pr-3 text-right">Lines</th>
              <th className="pb-2 text-right">Total</th>
            </tr>
          </thead>
          {used.map((currency) => {
            const groups = report.groups
              .map((g) => ({ ...g, lines: g.lines.filter((l) => l.currency === currency) }))
              .filter((g) => g.lines.length > 0);
            const total = report.totals.find((t) => t.currency === currency);
            return (
              <tbody key={currency || '(none)'}>
                {named && <tr><td colSpan={6} className={BAND_CLASS}>{currency || '—'}</td></tr>}
                {groups.map((g) => {
                  const key = `${currency}|${g.key}`;
                  const isOpen = open.has(key);
                  const sum = g.totals.find((t) => t.currency === currency);
                  /*
                   * Counted over the lines in *this* block rather than taken
                   * from `g.counts`, which is the whole group's. A document
                   * carries one currency, so counting its own lines' distinct
                   * ids partitions the group's documents across the blocks —
                   * where the group figure would print the same two documents
                   * under both.
                   */
                  const counts = DOC_KINDS.map((k) => [
                    k, new Set(g.lines.filter((l) => l.doc === k).map((l) => l.doc_id)).size,
                  ] as const);
                  return (
                    <React.Fragment key={key}>
                      <tr
                        className="cursor-pointer border-b border-slate-100 hover:bg-slate-50"
                        onClick={() => toggle(key)}
                      >
                        <td className="py-2 pr-3 font-medium">
                          <span className="mr-1 inline-block w-3 text-slate-400">{isOpen ? '▾' : '▸'}</span>
                          {/* An absence reads as one rather than as a blank cell —
                              the *Dest Port* rule this codebase states. */}
                          {g.key ? g.label : <span className="text-amber-700">Not stated</span>}
                        </td>
                        {counts.map(([k, n]) => (
                          <td key={k} className="py-2 pr-3 text-right tabular-nums">{n || <span className="text-slate-300">—</span>}</td>
                        ))}
                        <td className="py-2 pr-3 text-right tabular-nums text-slate-500">{g.lines.length}</td>
                        <td className="py-2 text-right font-medium tabular-nums">{fmtMoney(sum?.amount ?? 0, currency)}</td>
                      </tr>
                      {isOpen && (
                        <tr className="border-b border-slate-100 bg-slate-50/60">
                          <td colSpan={6} className="px-3 py-2">
                            <table className="w-full text-xs">
                              <thead>
                                <tr className={CAPTION_CLASS}>
                                  <th className="pb-1 pr-3 text-left">Document</th>
                                  <th className="pb-1 pr-3 text-left">Date</th>
                                  <th className="pb-1 pr-3 text-left">{byCountry ? 'Customer' : 'Country / destination'}</th>
                                  <th className="pb-1 pr-3 text-left">Product</th>
                                  <th className="pb-1 pr-3 text-left">Colour</th>
                                  <th className="pb-1 pr-3 text-right">Qty</th>
                                  <th className="pb-1 pr-3 text-right">Unit price</th>
                                  <th className="pb-1 text-right">Total</th>
                                </tr>
                              </thead>
                              <tbody>
                                {g.lines.map((l, i) => (
                                  <tr key={`${l.doc}-${l.doc_id}-${i}`} className="border-t border-slate-200/70">
                                    <td className="py-1 pr-3 whitespace-nowrap">
                                      <Link
                                        to={`${BOOK_DOC_PATH[l.doc]}/${l.doc_id}`}
                                        className="text-brand-600 hover:underline"
                                        title={BOOK_DOC_LABEL[l.doc]}
                                      >
                                        {l.number}
                                      </Link>
                                      <span className="ml-1 text-slate-400">{BOOK_DOC_LABEL[l.doc]}</span>
                                    </td>
                                    <td className="py-1 pr-3 whitespace-nowrap">{fmtDate(l.date)}</td>
                                    <td className="py-1 pr-3">
                                      {byCountry ? (
                                        <Link to={listUrl(`/customers/${l.customer_id}`)} className="hover:underline">{l.customer_name}</Link>
                                      ) : (
                                        <span title={l.country_from === 'destination'
                                          ? 'The destination this document states'
                                          : l.country_from === 'customer'
                                            ? "The customer's own country — this document states no destination"
                                            : 'Neither a destination nor a country is recorded'}>
                                          {l.country || <span className="text-amber-700">Not stated</span>}
                                          {l.country_from === 'customer' && <span className="ml-1 text-slate-400">(customer)</span>}
                                        </span>
                                      )}
                                    </td>
                                    {/* The catalogue product, with the line's own
                                        wording on hover where the two differ — the
                                        rule the order book's Item column follows. */}
                                    <td className="py-1 pr-3" title={l.description !== l.product ? l.description : undefined}>{l.product}</td>
                                    <td className="py-1 pr-3">{l.color || <span className="text-slate-300">—</span>}</td>
                                    <td className="py-1 pr-3 text-right tabular-nums whitespace-nowrap">
                                      {l.qty == null ? <span className="text-slate-300">—</span> : <>{fmtQty(l.qty)} <span className="text-slate-400">{l.unit}</span></>}
                                    </td>
                                    <td className="py-1 pr-3 text-right tabular-nums">{fmtMoney(l.unit_price, l.currency)}</td>
                                    <td className="py-1 text-right tabular-nums">{fmtMoney(l.amount, l.currency)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                <tr className="border-t-2 border-slate-200 font-medium">
                  <td className="pt-2 pr-3">Total — {currency}</td>
                  <td className="pt-2 pr-3" />
                  <td className="pt-2 pr-3" />
                  <td className="pt-2 pr-3" />
                  <td className="pt-2 pr-3 text-right tabular-nums text-slate-500">{total?.lines ?? 0}</td>
                  <td className="pt-2 text-right tabular-nums">{fmtMoney(total?.amount ?? 0, currency)}</td>
                </tr>
              </tbody>
            );
          })}
        </table>
      </Card>
      {report.unplaced > 0 && (
        <p className="px-1 text-xs text-slate-500">
          {report.unplaced} line{report.unplaced === 1 ? '' : 's'} the record cannot place: the document states no
          destination and the customer no country. They are grouped under <em>Not stated</em> rather than left out.
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Price history
 * ------------------------------------------------------------------ */

/**
 * The three document kinds as a ramp of the one hue rather than three
 * colours, which is the dashboard's palette rule (*one hue carries the data*)
 * and happens to say something true here: a quotation becomes a proforma
 * becomes an order, so pale → deep reads as the chain moving forward.
 */
const DOC_TINT: Record<BookDoc, string> = {
  quotation: '#93c5fd',
  proforma: '#3b82f6',
  order: '#1d4ed8',
};

const PRICE_DOC_LABEL: Record<BookDoc, string> = {
  order: 'Sales Order',
  proforma: 'Proforma',
  quotation: 'Quotation',
};

const PRICE_DOC_PATH: Record<BookDoc, string> = {
  order: '/orders',
  proforma: '/proformas',
  quotation: '/quotations',
};

/**
 * A round step about a quarter of the span — 1, 2, 2.5 or 5 times a power of
 * ten, which is the set of intervals a price axis is actually read in.
 */
function niceStep(span: number): number {
  if (!(span > 0)) return 1;
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw)) ?? mag * 10;
}

/**
 * The y axis: the data's own range, padded, then widened to round numbers.
 * A single point (or a price that never moved) has no span of its own, so it
 * is given one rather than drawn on a flat line at the top of the card.
 */
function moneyAxis(min: number, max: number): { domain: [number, number]; ticks: number[] } {
  const span = max - min;
  const pad = span > 0 ? span * 0.15 : Math.max(Math.abs(max) * 0.1, 1);
  const step = niceStep((max + pad) - (min - pad));
  const lo = Math.floor((min - pad) / step) * step;
  const hi = Math.ceil((max + pad) / step) * step;
  const ticks: number[] = [];
  // Rounded on the way out: 0.1 + 0.2 arithmetic leaves a tick at 8449.999.
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { domain: [lo, hi], ticks };
}

/** `2026-03-04` → the millisecond, parsed as digits so no timezone touches it. */
function dayMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d) ? Date.UTC(y, m - 1, d) : NaN;
}

/** `Mar 25` — a price history is read by month, not by day. */
function monthTick(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
}

/**
 * A dot per point: filled where the document still stands, hollow where it
 * does not. That distinction is the one this chart exists for — a rejected
 * quotation is a price we asked and lost at, and drawing it the same as a
 * booked order would say we sold at it.
 */
function PriceDot(props: { cx?: number; cy?: number; payload?: PricePoint }) {
  const { cx, cy, payload } = props;
  if (cx == null || cy == null || !payload) return null;
  const tint = DOC_TINT[payload.doc] ?? BLUE;
  return (
    <circle
      cx={cx}
      cy={cy}
      r={payload.doc === 'order' ? 5 : 4}
      fill={payload.live ? tint : '#fff'}
      stroke={tint}
      strokeWidth={payload.live ? 1 : 2}
    />
  );
}

/**
 * Where a point's goods are going, drawn exactly as the sales book draws it —
 * one rule and one look, so *(customer)* means the same thing on both sheets.
 *
 * The marker is what keeps this honest on a book of quotations: a quotation
 * states no destination at all, so every one of its points is placed by the
 * buyer's registered country, and a bare country name there would read as a
 * shipment to somewhere it may never go.
 */
function PriceCountry({ p }: { p: PricePoint }) {
  return (
    <span title={p.country_from === 'destination'
      ? 'The destination this document states'
      : p.country_from === 'customer'
        ? "The customer's own country — this document states no destination"
        : 'Neither a destination nor a country is recorded'}>
      {p.country || <span className="text-amber-700">Not stated</span>}
      {p.country_from === 'customer' && <span className="ml-1 text-slate-400">(customer)</span>}
    </span>
  );
}

/**
 * What one product has been priced at, over time (2026-10-17, the user:
 * *"show me trends of rate per unit of product x sold to customer A in last 2
 * years along with date"*).
 *
 * **Every rate on the chart is per 1000 pieces**, which is the server's
 * normalisation and the only basis on which two lines quoted differently may
 * be compared at all — the axis says so, because a chart whose unit is
 * implied is one somebody will read in the wrong one.
 *
 * The line through the points is the trend in date order; the dots say which
 * document each price was on and whether that document still stands. One
 * currency at a time, the rule this whole page follows.
 */
function PriceChart({ report, currencies, listUrl }: {
  report: PriceHistory;
  /** Every currency this product has been priced in, biggest book first. */
  currencies: string[];
  listUrl: (path: string, extra?: Record<string, string>) => string;
}) {
  const used = currencies.filter((c) => report.series.some((s) => s.currency === c));
  /*
   * Every weight-basis line, whatever it is quoted in — one list under the
   * charts rather than one per currency, since nothing here is added up and
   * each row prints its own rate. It is also what makes the empty state's
   * *they are listed below* true: with no comparable series at all the page
   * used to promise that list and then draw nothing.
   */
  const held = report.incomparable;

  return (
    <div className="space-y-3">
      {used.length === 0 && (
        <EmptyState message={
          held.length
            ? 'Nothing comparable. Every line of this product is quoted on a weight basis, which has no rate per 1000 pieces — they are listed below.'
            : 'No quotation, proforma or sales order has named this product in the period shown.'
        } />
      )}
      {used.map((c) => (
        <PriceSeriesCards
          key={c || '(none)'}
          series={report.series.find((s) => s.currency === c)!}
          included={report.included}
          named={used.length > 1}
          listUrl={listUrl}
        />
      ))}
      {held.length > 0 && (
        <Card title="Quoted on a weight basis">
          <p className="mb-2 text-xs text-slate-500">
            These lines state a real price and no comparable one — money divided by kilos is not a rate per 1000
            pieces, so they are listed rather than plotted.
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                <th className="pb-2 pr-3">Date</th>
                <th className="pb-2 pr-3">Document</th>
                <th className="pb-2 pr-3">Customer</th>
                <th className="pb-2 pr-3">Country</th>
                <th className="pb-2 pr-3 text-right">Qty</th>
                <th className="pb-2 text-right">Rate</th>
              </tr>
            </thead>
            <tbody>
              {held.map((p, i) => (
                <tr key={`h-${p.doc}-${p.doc_id}-${i}`} className="border-b border-slate-100">
                  <td className="py-2 pr-3 whitespace-nowrap">{fmtDate(p.date)}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <Link to={`${PRICE_DOC_PATH[p.doc]}/${p.doc_id}`} className="text-brand-600 hover:underline">{p.number}</Link>
                    <span className="ml-1 text-slate-400">{PRICE_DOC_LABEL[p.doc]}</span>
                  </td>
                  <td className="py-2 pr-3">{p.customer_name}</td>
                  <td className="py-2 pr-3"><PriceCountry p={p} /></td>
                  <td className="py-2 pr-3 text-right tabular-nums">{p.qty == null ? '—' : fmtQty(p.qty)} <span className="text-slate-400">{p.unit}</span></td>
                  <td className="py-2 text-right tabular-nums whitespace-nowrap">
                    {fmtRate(p.unit_price, p.currency)} <span className="text-slate-400">{rateBasis(p.unit)}</span>
                  </td>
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
 * One currency's chart, and every price behind it.
 *
 * A block per currency rather than a selector: two rates in two currencies
 * cannot be plotted on one axis, and hiding one behind a control is how a
 * product priced in both comes to look as though it were priced in one.
 */
function PriceSeriesCards({ series, included, named, listUrl }: {
  series: PriceSeries;
  /** The document kinds this login may read — the legend draws only those. */
  included: BookDoc[];
  /** Name the currency in the card titles; false where it is the only one. */
  named: boolean;
  listUrl: (path: string, extra?: Record<string, string>) => string;
}) {
  const currency = series.currency;
  const data = series.points.map((p) => ({ ...p, t: dayMs(p.date) }));
  const axis = moneyAxis(series.min, series.max);
  const up = (series.change_pct ?? 0) > 0;

  return (
    <>
      <Card title={`Rate per 1000 pieces — ${currency}`}>
        {/* First to last, with the span under it. A single figure for the
            change would hide a book that swung and came back. */}
        <div className="mb-3 flex flex-wrap items-baseline gap-x-6 gap-y-1">
          <div>
            <div className={CAPTION_CLASS}>First → latest</div>
            <div className="text-lg font-semibold tabular-nums">
              {fmtMoney(series.first, currency)} <span className="text-slate-400">→</span> {fmtMoney(series.last, currency)}
              {series.change_pct != null && (
                <span className={`ml-2 text-sm font-medium ${up ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {up ? '↑' : '↓'} {Math.abs(series.change_pct)}%
                </span>
              )}
            </div>
          </div>
          <div>
            <div className={CAPTION_CLASS}>Lowest</div>
            <div className="text-sm tabular-nums">{fmtMoney(series.min, currency)}</div>
          </div>
          <div>
            <div className={CAPTION_CLASS}>Highest</div>
            <div className="text-sm tabular-nums">{fmtMoney(series.max, currency)}</div>
          </div>
          <div>
            <div className={CAPTION_CLASS}>Points</div>
            <div className="text-sm tabular-nums">{series.points.length}</div>
          </div>
        </div>

        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: 8 }}>
              <CartesianGrid stroke="#e2e8f0" strokeDasharray="3 3" vertical={false} />
              {/* A real time axis, so two prices a fortnight apart are not
                  drawn as far apart as two a year apart. */}
              <XAxis
                dataKey="t"
                type="number"
                scale="time"
                domain={['dataMin', 'dataMax']}
                tickFormatter={monthTick}
                tick={{ fontSize: 11 }}
                stroke="#94a3b8"
              />
              <YAxis
                domain={axis.domain}
                ticks={axis.ticks}
                tickFormatter={(v: number) => fmtMoneyRound(v, currency)}
                tick={{ fontSize: 11 }}
                width={82}
                stroke="#94a3b8"
              />
              <Tooltip content={<PriceTooltip currency={currency} />} />
              <Line
                type="linear"
                dataKey="per1000"
                stroke={BLUE_PALE}
                strokeWidth={2}
                isAnimationActive={false}
                dot={<PriceDot />}
                activeDot={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-slate-500">
          {/* Only the kinds this login can actually be shown — a legend
              promising a mark that can never appear is the access rule
              leaking the other way. */}
          {(['quotation', 'proforma', 'order'] as BookDoc[]).filter((d) => included.includes(d)).map((d) => (
            <span key={d} className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: DOC_TINT[d] }} />
              {PRICE_DOC_LABEL[d]}
            </span>
          ))}
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-slate-400 bg-white" />
            Rejected, cancelled, lapsed or superseded — a price offered, not one sold at
          </span>
        </div>
      </Card>

      <Card title={named ? `Every price, newest first — ${currency}` : 'Every price, newest first'} className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className={TH_CLASS}>
              <th className="pb-2 pr-3">Date</th>
              <th className="pb-2 pr-3">Document</th>
              <th className="pb-2 pr-3">Customer</th>
              <th className="pb-2 pr-3">Country</th>
              <th className="pb-2 pr-3">Colour</th>
              <th className="pb-2 pr-3 text-right">Qty</th>
              <th className="pb-2 pr-3 text-right">Rate as quoted</th>
              <th className="pb-2 pr-3 text-right">Per 1000 pcs</th>
              <th className="pb-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {[...series.points].reverse().map((p, i) => (
              <tr key={`${p.doc}-${p.doc_id}-${i}`} className="border-b border-slate-100">
                <td className="py-2 pr-3 whitespace-nowrap">{fmtDate(p.date)}</td>
                <td className="py-2 pr-3 whitespace-nowrap">
                  <span className="mr-1.5 inline-block h-2 w-2 rounded-full align-middle" style={{ background: DOC_TINT[p.doc] }} />
                  <Link to={`${PRICE_DOC_PATH[p.doc]}/${p.doc_id}`} className="text-brand-600 hover:underline">{p.number}</Link>
                  <span className="ml-1 text-slate-400">{PRICE_DOC_LABEL[p.doc]}</span>
                </td>
                <td className="py-2 pr-3">
                  <Link to={listUrl(`/customers/${p.customer_id}`)} className="hover:underline">{p.customer_name}</Link>
                </td>
                <td className="py-2 pr-3"><PriceCountry p={p} /></td>
                <td className="py-2 pr-3">{p.color || <span className="text-slate-300">—</span>}</td>
                <td className="py-2 pr-3 text-right tabular-nums whitespace-nowrap">
                  {p.pieces == null ? <span className="text-slate-300">—</span> : <>{fmtQty(p.pieces)} <span className="text-slate-400">pcs</span></>}
                </td>
                {/* Both figures, always: the stated rate is what the document
                    says and the normalised one is what the chart plots, and a
                    reader checking one against the other is the point. */}
                <td className="py-2 pr-3 text-right tabular-nums whitespace-nowrap">
                  {fmtRate(p.unit_price, currency)} <span className="text-slate-400">{rateBasis(p.unit)}</span>
                </td>
                <td className="py-2 pr-3 text-right font-medium tabular-nums">{fmtMoney(p.per1000 ?? 0, currency)}</td>
                <td className="py-2">
                  {p.live
                    ? <span className="text-slate-500">{p.status}</span>
                    : <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-500 ring-1 ring-slate-200">{p.status}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

    </>
  );
}

/** The document behind a point, which is what somebody hovering is asking about. */
function PriceTooltip({ active, payload, currency }: {
  active?: boolean;
  payload?: { payload: PricePoint }[];
  currency?: string;
}) {
  const p = active && payload?.length ? payload[0].payload : null;
  if (!p) return null;
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-lg">
      <div className="font-semibold text-slate-900">{fmtMoney(p.per1000 ?? 0, currency ?? p.currency)} <span className="font-normal text-slate-400">per 1000 pcs</span></div>
      <div className="mt-1 text-slate-600">{PRICE_DOC_LABEL[p.doc]} {p.number} · {fmtDate(p.date)}</div>
      <div className="text-slate-600">
        {p.customer_name}
        {p.country && <> · {p.country}{p.country_from === 'customer' && <span className="text-slate-400"> (customer)</span>}</>}
      </div>
      <div className="mt-1 text-slate-500">
        {fmtRate(p.unit_price, currency ?? p.currency)} {rateBasis(p.unit)}
        {p.pieces != null && <> · {fmtQty(p.pieces)} pcs</>}
      </div>
      {!p.live && <div className="mt-1 text-amber-700">{p.status} — offered, not sold at</div>}
    </div>
  );
}

/**
 * What the whole filtered set comes to, whatever the fold is — the rule every
 * figure-over-a-table in this app follows, so switching the rows cannot move
 * these numbers.
 *
 * `awaiting` is the one that is a **to-do rather than a measurement**: shifts
 * that ran, fell short and nobody has signed off, which is what holds a
 * balance on a day that has passed instead of returning it to the planner.
 */
function ProductionStrip({ summary }: { summary: ProductionPivot['summary'] }) {
  const pct = summary.planned > 0 ? Math.round((summary.made / summary.planned) * 100) : null;
  return (
    <div className="ml-auto text-xs text-slate-500">
      <strong className="text-slate-900">{summary.runs}</strong> shift{summary.runs === 1 ? '' : 's'}
      {' · '}<strong className="tabular-nums text-slate-900">{fmtQty(summary.planned)}</strong> planned
      {' · '}<strong className="tabular-nums text-slate-900">{fmtQty(summary.made)}</strong> made
      {pct !== null && <span className="text-slate-400"> ({pct}%)</span>}
      {summary.short > 0 && (
        <>{' · '}<span className="tabular-nums">{fmtQty(summary.short)}</span> not made</>
      )}
      {summary.downtime_mins > 0 && (
        <>{' · '}<span className="tabular-nums">{fmtQty(summary.downtime_mins)}</span> min down</>
      )}
      {summary.awaiting > 0 && (
        <>{' · '}<strong className="text-amber-700">{summary.awaiting}</strong> short and not signed off</>
      )}
    </div>
  );
}

/**
 * How a raw production dimension value reads.
 *
 * The server sends the **raw** value because that is what a cell drills
 * through on; the page owns the words, which is the rule `OrderPivot` states
 * about its own pills. Three of them are an id or a code, and the lists that
 * name them are already on this page for the two pickers above.
 */
function productionLabel(
  dim: string, value: string, setup: RunSetup | undefined, catalogue: Product[],
): string {
  if (dim === 'product') return catalogue.find((p) => String(p.id) === value)?.name ?? value;
  if (dim === 'line') return setup?.lines.find((l) => String(l.id) === value)?.name ?? value;
  if (dim === 'shift') return setup?.shifts.find((sh) => sh.key === value)?.label ?? value;
  if (dim === 'signed') return value === 'done' ? 'Signed off' : 'Open';
  return value;
}

/* ------------------------------------------------------------------ *
 * Customer activity: repeat orders, and who has gone quiet
 * ------------------------------------------------------------------ */

/**
 * The band in the words the cell prints — the Status funnel's own tick list,
 * since the stored value is `quiet` and the column reads *Quiet (3m+)*, which
 * a dropdown showing the raw word would contradict.
 */
const BAND_LABEL: Record<ActivityBand, string> = {
  active: 'Active',
  quiet: 'Quiet (3m+)',
  dormant: 'Dormant (6m+)',
  never: 'Never ordered',
};

/**
 * **The colour is on the one cell that carries the band**, and *Active* has
 * none — the Due sheet's own rule since 2026-12-08 (*"Do not make whole line
 * red just add red on due date"*): a signal that covers every row signals
 * nothing, and on a healthy book most rows are active.
 */
const BAND_TEXT: Record<ActivityBand, string> = {
  active: 'text-slate-600',
  quiet: 'text-amber-700 font-semibold',
  dormant: 'text-red-700 font-semibold',
  never: 'text-slate-400',
};

/**
 * The sheet's header filters. The keys and the labels are the server's
 * `CUSTOMER_FILTERABLE`, so a funnel and the rows it narrows are one
 * description rather than two.
 *
 * **Value carries none**, deliberately: it is a figure per currency, so a
 * single numeric range could only ever mean *some* currency — and money is
 * never compared across them here.
 */
const CUSTOMER_FILTERS: ColumnFilterSpec[] = [
  { key: 'customer', label: 'Customer', kind: 'values' },
  { key: 'city', label: 'City', kind: 'values' },
  { key: 'country', label: 'Country', kind: 'values' },
  { key: 'owner', label: 'Owner', kind: 'values' },
  { key: 'orders', label: 'Orders', kind: 'numbers' },
  { key: 'first_order', label: 'First order', kind: 'dates' },
  { key: 'last_order', label: 'Last order', kind: 'dates' },
  { key: 'months', label: 'Months since', kind: 'numbers' },
  { key: 'status', label: 'Status', kind: 'values', labels: BAND_LABEL },
];

/**
 * How many orders each customer has given, when they last ordered, and who has
 * gone quiet (2026-12-11, the user having asked how to check whether a
 * customer has repeat orders, then: *"it should also tell me if a customer has
 * not given any orders in last 3 months and last 6 months"*).
 *
 * One row per customer, flat with a funnel on every heading — the Due sheet's
 * shape, and the reason this reuses `useColumnFilters` and `ColumnFilter`
 * rather than growing its own.
 *
 * **Sorted longest-since-last-order first**, so the sheet opens on the
 * customers worth a call; never-ordered last, being a different kind of row.
 * No heading sort, the call the order book and the Due sheet both make.
 */
function CustomerActivityTable({
  report, columns, facetQuery, includeNever, onIncludeNever,
  includeDisabled, onIncludeDisabled, exportSide, listUrl,
}: {
  report: CustomerActivity;
  columns: ColumnFilters;
  /** Every filter the sheet is under, so a tick list offers reachable values only. */
  facetQuery: string;
  includeNever: boolean;
  onIncludeNever: (v: boolean) => void;
  includeDisabled: boolean;
  onIncludeDisabled: (v: boolean) => void;
  /** `'1'`, `'0'` or blank — which half of the book the bands were measured over. */
  exportSide: string;
  listUrl: (path: string, extra?: Record<string, string>) => string;
}) {
  const rows = report.rows;
  const num = 'whitespace-nowrap py-1.5 pr-3 text-right tabular-nums';
  const dash = <span className="text-slate-300">—</span>;

  const filterFor = (key: string) => {
    const spec = CUSTOMER_FILTERS.find((c) => c.key === key)!;
    return (
      <ColumnFilter
        column={key}
        kind={spec.kind}
        label={spec.label}
        labels={spec.labels}
        value={columns.get(key)}
        onChange={(v) => columns.set(key, v)}
        query={facetQuery}
        path="/api/reports/customers/facet"
      />
    );
  };
  const head = (key: string, label: string, right = false) => (
    <th className="whitespace-nowrap pb-2 pr-3">
      <span className={`flex items-center gap-0.5${right ? ' justify-end' : ''}`}>{label}{filterFor(key)}</span>
    </th>
  );

  /**
   * The client's own two figures, **cumulative** — and each is the chip that
   * narrows to exactly the rows behind it, so the number and the list cannot
   * come apart. They are measured with the Status filter left out, which is
   * what lets a chip keep its figure once it has been pressed.
   */
  const band = (values: ActivityBand[]) => () => columns.set('status', { values });
  const picked = columns.get('status')?.values ?? [];
  const isSet = (values: ActivityBand[]) =>
    picked.length === values.length && values.every((v) => picked.includes(v));
  const chip = (on: boolean, tone: string) =>
    `rounded px-1.5 py-0.5 ${on ? `${tone} ring-1 ring-current/30` : 'hover:bg-slate-100'}`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
        <span className="font-semibold text-slate-700">
          {rows.length} customer{rows.length === 1 ? '' : 's'}
        </span>
        <button
          type="button"
          className={chip(isSet(['quiet', 'dormant']), 'bg-amber-50 text-amber-800')}
          onClick={band(['quiet', 'dormant'])}
          title={`Last ordered ${report.quiet_months} months ago or more`}
        >
          {report.quiet_count} no order in {report.quiet_months} months
        </button>
        <button
          type="button"
          className={chip(isSet(['dormant']), 'bg-red-50 text-red-800')}
          onClick={band(['dormant'])}
          title={`Last ordered ${report.dormant_months} months ago or more`}
        >
          {report.dormant_count} no order in {report.dormant_months} months
        </button>
        {/*
          Counted whether or not they are on the sheet, so the tick can carry
          a figure rather than being a control nobody knows the size of. They
          are **off by default**: the book holds ~820 customers against ~200
          that have ever ordered, and a name that never ordered trivially
          satisfies "no orders in 6 months" — which would bury the customers
          who actually lapsed. Neither figure above counts them.
        */}
        {(report.never_count > 0 || includeNever) && (
          <label className="flex items-center gap-1" title="Names in the customer book with no dated order against them — not counted in either figure">
            <input type="checkbox" checked={includeNever} onChange={(e) => onIncludeNever(e.target.checked)} />
            show {report.never_count} never ordered
          </label>
        )}
        <label className="flex items-center gap-1" title="Customers taken out of use — retired on purpose, so off the sheet unless asked for">
          <input type="checkbox" checked={includeDisabled} onChange={(e) => onIncludeDisabled(e.target.checked)} />
          include disabled
        </label>
      </div>

      {/*
        What the export/domestic control means **here**, which is not what it
        means on the sheets beside this one: it narrows the orders rather than
        the customers, so a buyer with no order on this side of the book reads
        *Never ordered* rather than disappearing. Said on the page, the way the
        Dispatch and Due tabs print their own scope line.
      */}
      {(exportSide === '0' || exportSide === '1') && (
        <p className="text-xs text-slate-500">
          Counting {exportSide === '1' ? 'export' : 'domestic'} orders only — a customer with none on this
          side of the book reads <em>Never ordered</em> rather than leaving the sheet.
        </p>
      )}

      <FilteredByStrip
        columns={columns.filtered}
        onClear={(key) => columns.set(key, {})}
        onClearAll={columns.clearAll}
      />

      {rows.length === 0 ? (
        <Card>
          <EmptyState message={columns.filtered.length > 0
            ? 'Nothing matches those filters.'
            : 'No customer has a dated order on record.'}
          />
        </Card>
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className={TH_CLASS}>
                {head('customer', 'Customer')}
                {head('owner', 'Owner')}
                {head('orders', 'Orders', true)}
                {head('first_order', 'First order')}
                {head('last_order', 'Last order')}
                {head('months', 'Months since', true)}
                {head('status', 'Status')}
                <th className="whitespace-nowrap pb-2 pr-3 text-right">Value</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="whitespace-nowrap py-1.5 pr-3">
                    <Link to={`/customers/${r.id}`} className="font-medium hover:underline">{r.name}</Link>
                    {/* The Customers page's own mark for a row taken out of use. */}
                    {r.active === 0 && <span className="ml-1 text-xs text-slate-400">(disabled)</span>}
                    {(r.city || r.country) && (
                      <div className="text-xs font-normal text-slate-400">{[r.city, r.country].filter(Boolean).join(', ')}</div>
                    )}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-3">{r.owner_name || dash}</td>
                  <td className={num}>
                    {r.orders > 0 ? (
                      /*
                        Into the order book, narrowed to this customer — with
                        **`status=all`**, because this count includes completed
                        orders and that book's blank default hides them. Without
                        it the list would show fewer orders than the figure
                        clicked from, which is the one thing a drill-through
                        must not do.
                      */
                      <Link
                        to={listUrl('/orders', { view: 'orders', 'f.customer': r.name, status: 'all' })}
                        className="rounded px-1 hover:bg-brand-50 hover:text-brand-700"
                        title="Open the sales order book for this customer"
                      >
                        {r.orders}
                      </Link>
                    ) : <span className="text-slate-300">0</span>}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-3">{r.first_order ? fmtDate(r.first_order) : dash}</td>
                  <td className="whitespace-nowrap py-1.5 pr-3">{r.last_order ? fmtDate(r.last_order) : dash}</td>
                  <td className={num}>{r.months_since == null ? dash : r.months_since}</td>
                  <td className={`whitespace-nowrap py-1.5 pr-3 ${BAND_TEXT[r.status]}`}>{BAND_LABEL[r.status]}</td>
                  {/*
                    One figure per currency, listed rather than summed — money
                    only adds up within one, and most customers deal in one, so
                    this is a single figure on nearly every row.
                  */}
                  <td className={num}>
                    {r.value.length === 0 ? dash : r.value.map((v) => (
                      <div key={v.currency}>{fmtMoneyRound(v.amount, v.currency)}</div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
