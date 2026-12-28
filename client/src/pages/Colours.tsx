import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { Customer, CustomerColour } from '../types';
import {
  PageHeader, Card, Button, Input, Select, EmptyState, Pagination,
  TH_CLASS, CAPTION_CLASS,
} from '../components/ui';
import ColourEditor from '../components/ColourEditor';
import { useUrlFilter } from '../lib/useUrlFilter';
import { usePagedList, PAGE_SIZE } from '../lib/usePagedList';
import { useCan } from '../App';

/**
 * Colours, as each customer knows them (2026-12-28, the client: *"Colour to be
 * defined for customer with detailed composition — each product could have
 * colour, vendor and dosages %"*).
 *
 * Under **Records** beside Customers, Products and Suppliers, because that is
 * what this is: the things documents are built *from*, rather than documents.
 *
 * The figure to read the list by is **Components**: a colour with none is a
 * name that looks defined and answers nothing, which is why the strip counts
 * them separately rather than leaving them to be spotted down the column.
 */

interface Summary {
  colours: number;
  customers: number;
  components: number;
  without_components: number;
}

export default function ColoursPage() {
  const can = useCan();
  const mayEdit = can('product', 'full');
  const qc = useQueryClient();
  const [customerId, setCustomerId] = useUrlFilter('customer_id');
  const [q, setQ] = useUrlFilter('q');
  const [retired, setRetired] = useUrlFilter('retired');
  const [editing, setEditing] = useState<CustomerColour | null>(null);
  const [creating, setCreating] = useState(false);

  const query = new URLSearchParams();
  if (customerId) query.set('customer_id', customerId);
  if (q) query.set('q', q);
  // The register hides retired rows unless asked, the masters' own reading.
  if (retired) query.set('active', '0');

  const list = usePagedList<CustomerColour, Summary>(
    ['colours', query.toString()],
    `/api/colours?${query.toString()}`,
  );
  /*
   * The whole book, not the scoped default: a colour is reference data about a
   * buyer like their address, and the register is group-wide — so the filter
   * has to be able to name any of them. `?all=1`'s own reading.
   */
  const { data: customers = [] } = useQuery({
    queryKey: ['customers', 'all'],
    queryFn: () => api.get<Customer[]>('/api/customers?all=1'),
  });

  const filtered = !!(customerId || q || retired);

  const remove = async (colour: CustomerColour) => {
    const extra = colour.components > 0
      ? `\n\nIts ${colour.components} component${colour.components === 1 ? '' : 's'} go with it. Nothing else breaks — documents carry the colour as text, not as a link — but the composition is gone.`
      : '';
    if (!confirm(`Delete ${colour.name}?${extra}`)) return;
    await api.del(`/api/colours/${colour.id}`);
    qc.invalidateQueries({ queryKey: ['colours'] });
    qc.invalidateQueries({ queryKey: ['colour-names'] });
    qc.invalidateQueries({ queryKey: ['customer-summary'] });
  };

  return (
    <div>
      <PageHeader
        title="Colours"
        subtitle="What each customer's colour is made of — masterbatch, vendor and dosage"
        actions={mayEdit ? <Button onClick={() => setCreating(true)}>+ New colour</Button> : undefined}
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select className="w-72" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">All customers</option>
          {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </Select>
        <Input
          className="w-60"
          placeholder="Colour, shade reference, customer…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <label className="flex items-center gap-1.5 text-sm text-slate-600">
          <input
            type="checkbox"
            checked={!!retired}
            onChange={(e) => setRetired(e.target.checked ? '1' : '')}
          />
          Show retired
        </label>
        {list.summary && (
          <div className="ml-auto flex flex-wrap items-baseline gap-x-5 gap-y-1 text-sm">
            <span className="text-slate-500">
              {list.summary.colours} {list.summary.colours === 1 ? 'colour' : 'colours'}
              {list.summary.customers > 1 && ` · ${list.summary.customers} customers`}
            </span>
            <span className="tabular-nums">
              <span className={`${CAPTION_CLASS} mr-1 text-slate-400`}>components</span>
              <span className="font-medium text-slate-900">{list.summary.components}</span>
            </span>
            {list.summary.without_components > 0 && (
              <button
                type="button"
                onClick={() => { setCustomerId(''); setQ(''); }}
                className="tabular-nums"
                title="A colour with no components is a name and nothing else — nothing resolves for it"
              >
                <span className={`${CAPTION_CLASS} mr-1 text-amber-600`}>with no composition</span>
                <span className="font-medium text-amber-700">{list.summary.without_components}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <Card>
        {list.isPending ? (
          <EmptyState message="Loading…" />
        ) : list.rows.length === 0 ? (
          <EmptyState message={filtered
            ? 'Nothing matches those filters.'
            : 'No colours defined yet. A colour belongs to a customer and says which masterbatch, from whom, at what dosage.'}
          />
        ) : (
          <>
            <table className="w-full min-w-[56rem] text-sm">
              <thead>
                <tr className={TH_CLASS}>
                  <th className="pb-2 pr-2">Customer</th>
                  <th className="pb-2 pr-2">Colour</th>
                  <th className="pb-2 pr-2">Shade ref.</th>
                  <th className="w-28 pb-2 pr-2 text-right">Products</th>
                  <th className="w-32 pb-2 pr-2 text-right">Components</th>
                  {mayEdit && <th className="w-40 pb-2 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {list.rows.map((c) => (
                  <tr key={c.id} className="border-t border-slate-100">
                    <td className="py-2 pr-2">
                      <Link to={`/customers/${c.customer_id}`} className="text-brand-700 hover:underline">
                        {c.customer_name}
                      </Link>
                    </td>
                    <td className="py-2 pr-2 font-medium text-slate-900">
                      {c.name}
                      {Number(c.active) === 0 && (
                        <span className="ml-1.5 text-xs font-normal text-slate-400">(retired)</span>
                      )}
                    </td>
                    <td className="py-2 pr-2 text-slate-600">
                      {c.shade_ref || <span className="text-slate-300">—</span>}
                    </td>
                    {/* "Any product" is a real answer and reads as one. A
                        colour whose only rows are general says **any**, not
                        "— + any", which was the first cut and read as an
                        absence and a presence in the same breath. */}
                    <td className="py-2 pr-2 text-right tabular-nums text-slate-600">
                      {c.products > 0 && c.products}
                      {c.any_product > 0 ? (
                        <span
                          className={`text-xs text-slate-400${c.products > 0 ? ' ml-1.5' : ''}`}
                          title="Carries rows that apply to every product"
                        >
                          {c.products > 0 ? '+ any' : 'any'}
                        </span>
                      ) : c.products === 0 && <span className="text-slate-300">—</span>}
                    </td>
                    <td className="py-2 pr-2 text-right tabular-nums">
                      {c.components > 0
                        ? <span className="text-slate-900">{c.components}</span>
                        : <span className="text-amber-700" title="Nothing resolves for this colour yet">none</span>}
                    </td>
                    {mayEdit && (
                      <td className="whitespace-nowrap py-2 text-right">
                        <Button variant="ghost" onClick={() => setEditing(c)}>Edit</Button>
                        <Button variant="ghost" onClick={() => remove(c)}>Delete</Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            <Pagination page={list.page} pages={list.pages} total={list.total} limit={PAGE_SIZE}
              onPage={list.setPage} noun="colours" />
          </>
        )}
      </Card>

      {(creating || editing) && (
        <ColourEditor
          colour={editing}
          customers={customers}
          onClose={() => { setCreating(false); setEditing(null); }}
        />
      )}
    </div>
  );
}
