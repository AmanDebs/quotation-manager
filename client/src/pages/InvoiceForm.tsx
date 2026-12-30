import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useColourNames } from '../lib/useColourNames';
import { useUser } from '../App';
import type { Invoice, LineItem, TaxType, Settings, ColumnConfig, PackingListItem, Product } from '../types';
import { Button, Input, Textarea, Select, Field, PageHeader, ErrorText, Card, StatusBadge, SettledDocumentType, FIELD_GRID, TH_CLASS } from '../components/ui';
import { PdfLink } from '../components/PdfLink';
import CompanySelect from '../components/CompanySelect';
import {
  CustomerSelect, DocNumber, IncoTermsInput, PaymentTermsInput, PortOfLoadingInput, HeaderCharges, ShipToFields, DeskPersonInput,
  DocumentDiscount,
} from '../components/DocFields';
import LineItemsEditor from '../components/LineItemsEditor';
import FollowupButton from '../components/FollowupButton';
import PaymentsCard from '../components/PaymentsCard';
import ApprovalStrip from '../components/ApprovalStrip';
import ColumnsControl, { PACKING_COLUMNS, newColumnConfig, hasColumnPrefs, invoiceColumns, INVOICE_OMIT, INVOICE_FORCED } from '../components/ColumnsControl';
import { fmtQty, fmtDate, fmtMoney, today } from '../lib/format';
import { useDefaultOnce } from '../lib/useDefaultOnce';
import { useUnsavedChanges } from '../lib/useUnsavedChanges';
import { packingWeights, grossFor, boxesOn, shippingMarks, BOX_TARE_KG } from '../lib/packing';
import { isPieceBasis, piecesOrdered } from '../lib/pieces';
import { useCompanies } from '../components/CompanySelect';
import HistoryCard from '../components/HistoryCard';
import { useCustomerBook } from '../lib/useCustomerBook';
import { splitChecks } from '../lib/checks';

interface Draft {
  number?: string;
  /** On a new invoice only — a saved one edits its due date through its own PATCH. */
  due_date?: string;
  customer_id: number | '';
  /** Which group entity is selling. Fixed once the document is numbered. */
  company_id?: number;
  pi_id: number | null;
  order_id?: number | null;
  date: string;
  currency: string;
  consignee: string;
  /** Where the goods go, when that is not the billing address. */
  ship_to_name: string;
  ship_to_gstin: string;
  notify_party: string;
  freight: number;
  insurance: number;
  /** Carried from the order or proforma behind this invoice; see the form. */
  discount_pct: number;
  /** The same discount stated as money, which wins where it is stated. */
  discount_flat: number;
  shipping_details: string;
  bank_account: string;
  inco_terms: string;
  payment_terms: string;
  is_export: number;
  country_of_origin: string;
  port_of_loading: string;
  port_of_discharge: string;
  final_destination: string;
  notify_party_2: string;
  method_of_despatch: string;
  lot_no: string;
  /**
   * What the buyer ordered against, as this document states it. Both
   * optional; blank, each falls back to the linked proforma, which is what
   * the invoice always printed.
   */
  pi_ref: string;
  po_ref: string;
  /** This consignment's own LUT/ARN. Export invoices only. */
  arn_ref: string;
  prepared_by: string;
  remarks: string;
  tax_type: TaxType;
  column_config: ColumnConfig;
  items: LineItem[];
  /**
   * One packing list **per container** (2026-12-01, the client: *"The packing
   * list should be container wise, for example a order can go in different
   * containers, so every container will have a different packing list"*).
   * Always at least one, and the whole set is sent on save — a list the body
   * no longer names is deleted, which is what *remove this container*
   * presses, the same contract the line items have.
   */
  packing_lists: PackingDraft[];
}

/** One container's packing list; the server derives its line items from the invoice's. */
interface PackingDraft {
  /**
   * Client identity, so the *typed* flags and React's own keys survive a
   * container being removed from the middle. Stripped on save — the server
   * identifies a list by `id`, and a list with none is a new container.
   */
  key: string;
  id?: number;
  number?: string;
  date: string;
  shipping_marks: string;
  remarks: string;
  /** The container this list travelled in; mandatory on an export. */
  container_no: string;
  /** How it travelled; blank prints the invoice's method of despatch. */
  shipment_type: string;
  /** The Invoice Reference block as typed; blank prints the derived one. */
  invoice_reference: string;
  column_config: ColumnConfig;
  items: PackingListItem[];
}

const emptyPackingItem = (): PackingListItem => ({
  description: '', qty: null, unit: 'unit', packed_qty: null, packages: '', dimensions: '', gross_weight: 0, net_weight: 0,
});

let keySeq = 0;
const newKey = () => `pl${++keySeq}`;

const emptyPackingList = (date: string): PackingDraft => ({
  key: newKey(), date, shipping_marks: '', remarks: '', container_no: '',
  shipment_type: '', invoice_reference: '', column_config: {}, items: [],
});

/** Which rows of which container carry a figure somebody typed. */
interface TypedFlags {
  marks?: boolean;
  container?: boolean;
  rows: Record<number, { net?: boolean; gross?: boolean; packages?: boolean; packed?: boolean }>;
}

const emptyDraft = (): Draft => ({
  customer_id: '', pi_id: null, date: today(), currency: 'INR', consignee: '', ship_to_name: '', ship_to_gstin: '', notify_party: '',
  freight: 0, insurance: 0, discount_pct: 0, discount_flat: 0, shipping_details: '', bank_account: '', inco_terms: '', payment_terms: '',
  is_export: 0, country_of_origin: '', port_of_loading: '', port_of_discharge: '', final_destination: '',
  notify_party_2: '', method_of_despatch: '', lot_no: '', pi_ref: '', po_ref: '', arn_ref: '', prepared_by: '',
  remarks: '', tax_type: 'igst', column_config: newColumnConfig(), items: [],
  packing_lists: [emptyPackingList(today())],
});

export default function InvoiceFormPage() {
  const { id } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isNew = !id;
  // Who is filling this in — see the prepared-by default below.
  const user = useUser();
  // And whether they are the one person who may print past an outstanding
  // advance — read by name, not through `can()`, for the reason
  // `Rule.override` gives on the server: `approval: full` belongs to Sales too.
  const isSuperAdmin = user?.team_role === 'super_admin';
  // There is no from_proforma any more: the chain runs proforma → order →
  // invoice, and the order is what an invoice is raised from.
  const fromOrder = search.get('from_order');
  /*
   * Billing **one shipment** (2026-12-29, the client: *"A proforma can have
   * multiple commercial invoice"*). The order's own prefill offers every line
   * at its full ordered quantity, which is right for an invoice covering the
   * order and wrong for one covering a container — so a trip has a prefill of
   * its own, whose lines are what actually went and which state the order line
   * each bills.
   */
  const fromDespatch = search.get('from_despatch');

  const customers = useCustomerBook();
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/api/settings') });
  // The same query the line editor runs, for each line's weight per piece.
  const { data: products = [] } = useQuery({ queryKey: ['products', ''], queryFn: () => api.get<Product[]>('/api/products') });
  const { data: existing, error: loadError } = useQuery({
    queryKey: ['invoice', id],
    queryFn: () => api.get<Invoice>(`/api/invoices/${id}`),
    enabled: !isNew,
  });

  const [draft, setDraft] = useState<Draft>(emptyDraft());
  const [prefilled, setPrefilled] = useState(false);
  // The trip's own reference, for the subtitle — not a field on the invoice.
  const [tripNumber, setTripNumber] = useState('');
  /*
   * Which packing rows carry a figure somebody typed, by row and by column
   * — the box count as well as the two weights (2026-09-17: *"Package should
   * automatically pick from CI"*, so it follows the invoice line's boxes).
   * The rest follow the line and the catalogue (`packingWeights`): a **default, not a
   * rule**, the box-count rule the dispatch form follows — once a figure is
   * typed it is never recomputed, since what matters is what the scale said,
   * and a row that arrives already carrying a weight is treated as typed for
   * the same reason. Derived rows re-follow the line as its pieces or boxes
   * are edited.
   */
  const [typed, setTyped] = useState<Record<string, TypedFlags>>({});
  const flags = (key: string): TypedFlags => typed[key] ?? { rows: {} };
  /** Which container's list is on screen; clamped on render, so a removal cannot strand it. */
  const [tab, setTab] = useState(0);
  const companies = useCompanies();
  const company = companies.find((c) => c.id === draft.company_id) ?? companies.find((c) => c.is_default) ?? companies[0];
  /*
   * The issuing company's accounts, not the group default's — see the same
   * comment on the proforma form. This page already resolved the company for
   * the shipping marks; the bank picker was still reading `/api/settings`.
   */
  const bankAccounts = company?.bank_accounts ?? [];
  const derivedMarks = shippingMarks(draft.items, company?.company_name ?? settings?.company_name ?? '', draft.port_of_discharge || draft.final_destination);
  /*
   * The marks describe the consignment rather than one box of it, so the same
   * value fills every container's list whose own box is untyped. Numbering
   * each container's cartons as its own run (1-200, 201-400 …) is deliberately
   * not done: it needs an ordering of cartons across containers that nothing
   * records, and it is one edit away in a free-text box.
   */
  useEffect(() => {
    if (!derivedMarks) return;
    setDraft((d) => {
      const lists = d.packing_lists.map((pl) =>
        (typed[pl.key]?.marks || pl.shipping_marks === derivedMarks ? pl : { ...pl, shipping_marks: derivedMarks }));
      return lists.some((pl, i) => pl !== d.packing_lists[i]) ? { ...d, packing_lists: lists } : d;
    });
  }, [derivedMarks, typed]);
  const markTyped = (key: string, i: number, field: 'net' | 'gross' | 'packages' | 'packed') =>
    setTyped((t) => {
      const f = t[key] ?? { rows: {} };
      return { ...t, [key]: { ...f, rows: { ...f.rows, [i]: { ...f.rows[i], [field]: true } } } };
    });
  const markField = (key: string, field: 'marks' | 'container') =>
    setTyped((t) => ({ ...t, [key]: { ...(t[key] ?? { rows: {} }), [field]: true } }));
  const weightOf = (productId: number | null | undefined) =>
    productId ? products.find((p) => p.id === productId)?.weight_grams ?? null : null;
  /**
   * Pieces of invoice line `i` in container `pl` — the stated figure where the
   * list is container-wise, the whole line otherwise, which is what a single
   * container holds. `services/packing.ts` owns the same rule on the server;
   * this is the preview of it, and the two have to agree or the weights the
   * form derives describe a different consignment from the one that prints.
   */
  const packedOn = (pl: PackingDraft, i: number): number | null | undefined => {
    const stated = pl.items[i]?.packed_qty;
    if (stated == null) return undefined;
    return isPieceBasis(draft.items[i]?.unit) ? Number(stated) : undefined;
  };
  const derivedWeights = draft.items.map((line) => packingWeights(line, weightOf(line.product_id)));
  /*
   * The container the trips billed under this invoice name, when they all
   * name the one (2026-09-20). The dispatch register already records which
   * box the goods went in, so a blank container on the packing list is
   * filled from it — a default, not a rule, the marks' own: typed over, it
   * stays, and a saved value is treated as typed. Two containers across the
   * trips is a split shipment and nothing is guessed; the key is absent for
   * a caller without `dispatch`, which is the same silence.
   */
  const tripContainers = [...new Set((existing?.despatches ?? []).map((d) => String(d.container_no || '').trim()).filter(Boolean))];
  const defaultContainer = tripContainers.length === 1 ? tripContainers[0] : '';
  /*
   * **The first container's list only.** One container on the trips and one
   * list is the single-container shipment this was written for; with several
   * of either, writing the same box number onto every list would state that
   * three containers were one, and the register records no ordering between
   * its trips and these lists to do better than that.
   */
  useEffect(() => {
    if (!defaultContainer) return;
    setDraft((d) => {
      const first = d.packing_lists[0];
      if (!first || d.packing_lists.length !== 1) return d;
      if (typed[first.key]?.container || first.container_no === defaultContainer) return d;
      return { ...d, packing_lists: [{ ...first, container_no: defaultContainer }, ...d.packing_lists.slice(1)] };
    });
  }, [defaultContainer, typed]);
  useEffect(() => {
    setDraft((d) => {
      let any = false;
      const lists = d.packing_lists.map((pl) => {
        const items = [...pl.items];
        const wise = pl.items.some((it) => it.packed_qty != null);
        let changed = false;
        d.items.forEach((line, i) => {
          /*
           * Nothing of this line is in this container, so there is nothing to
           * derive a weight or a box count from — found in the render, where
           * the absent row carried the whole line's 1,000 kg and the card's
           * own total then read 6,145 against the 5,145 its paper prints.
           */
          if (wise && !(Number(pl.items[i]?.packed_qty ?? 0) > 0)) return;
          // What this container holds of the line, where it says — so a
          // container with a third of a line weighs a third of it.
          const pcs = packedOn(pl, i);
          const w = products.length ? packingWeights(line, weightOf(line.product_id), pcs) : null;
          const row = items[i] ?? emptyPackingItem();
          const t = typed[pl.key]?.rows[i];
          const patch: Partial<PackingListItem> = {};
          // The box count is the invoice line's own, in the words the PDF prints.
          const boxes = line.is_charge ? null : boxesOn(line, pcs);
          const packages = boxes == null ? '' : `${fmtQty(boxes)} CTN`;
          if (packages && !t?.packages && row.packages !== packages) patch.packages = packages;
          if (w && !t?.net && row.net_weight !== w.net) patch.net_weight = w.net;
          // Gross builds on the net that stands — the typed one where somebody
          // weighed the goods, else the catalogue's — plus the carton allowance.
          const netBase = t?.net ? row.net_weight : w?.net;
          if (!line.is_charge && netBase && !t?.gross) {
            const gross = grossFor(netBase, line, pcs);
            if (gross != null && row.gross_weight !== gross) patch.gross_weight = gross;
          }
          if (Object.keys(patch).length) { items[i] = { ...row, ...patch }; changed = true; }
        });
        if (!changed) return pl;
        any = true;
        return { ...pl, items };
      });
      return any ? { ...d, packing_lists: lists } : d;
    });
  }, [draft.items, draft.packing_lists, products, typed]); // eslint-disable-line react-hooks/exhaustive-deps
  /*
   * The due date on a saved invoice is held apart from the draft and saved
   * the moment it is picked, through `PATCH /due-date` (the tracker's route):
   * through the PUT it would rewrite every line and reset the approval over
   * a date, and in the draft it would arm the unsaved-changes prompt for an
   * edit that has already been saved. On a new invoice it rides the create.
   */
  const [dueDate, setDueDate] = useState('');
  useEffect(() => { if (existing) setDueDate(existing.due_date ?? ''); }, [existing]);
  const saveDue = useMutation({
    mutationFn: (due_date: string) => api.patch(`/api/invoices/${id}/due-date`, { due_date }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoice', String(id)] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['report'] });
    },
  });

  useEffect(() => {
    if (existing) {
      const {
        id: _id, status: _s, discount_amount: _da, subtotal: _st, tax_total: _tt, grand_total: _gt,
        customer_name: _cn, pi_number: _pn, pi_po_number: _pp, variance: _v, payments: _p, amount_received: _ar, balance_due: _bd, advance_applied: _av,
        approval_status: _as, approved_at: _aa, approval_note: _an, approved_by_name: _ab, created_by_name: _cb,
        packing_lists: _pk,
        ...rest
      } = existing;
      /*
       * One draft list per container, always at least one: an invoice saved
       * before a packing list existed, or one still being created, gets the
       * empty first container rather than a card with nothing to edit.
       */
      const lists: PackingDraft[] = (existing.packing_lists ?? []).map((pl) => ({
        key: newKey(),
        id: pl.id,
        number: pl.number,
        date: pl.date ?? existing.date,
        shipping_marks: pl.shipping_marks ?? '',
        remarks: pl.remarks ?? '',
        container_no: pl.container_no ?? '',
        shipment_type: pl.shipment_type ?? '',
        invoice_reference: pl.invoice_reference ?? '',
        column_config: pl.column_config ?? {},
        items: pl.items ?? [],
      }));
      if (!lists.length) lists.push(emptyPackingList(existing.date));
      // A saved figure is one somebody put there; keep it whatever the catalogue says.
      setTyped(Object.fromEntries(lists.map((pl) => [pl.key, {
        marks: !!pl.shipping_marks.trim(),
        container: !!pl.container_no.trim(),
        rows: Object.fromEntries(pl.items.map((p, i) => [i, {
          net: !!p.net_weight, gross: !!p.gross_weight, packages: !!p.packages.trim(), packed: p.packed_qty != null,
        }])),
      }])));
      setDraft({
        ...(rest as unknown as Draft),
        column_config: existing.column_config ?? {},
        items: existing.items ?? [],
        packing_lists: lists,
      });
    }
  }, [existing]);

  // The one way in: everything the invoice needs comes off the order, including
  // the pi_id that receivables.ts allocates the proforma's advance across.
  useEffect(() => {
    if (!isNew || !fromOrder || prefilled) return;
    api.get<Partial<Draft> & { items?: LineItem[] }>(`/api/proformas/prefill/from-order/${fromOrder}`).then((p) => {
      const { column_config, ...rest } = p as Record<string, unknown>;
      setDraft((d) => ({
        ...d,
        ...(rest as Partial<Draft>),
        order_id: Number(fromOrder),
        column_config: hasColumnPrefs(column_config as ColumnConfig) ? (column_config as ColumnConfig) : d.column_config,
        customer_id: (p.customer_id as number) ?? d.customer_id,
      }));
      setPrefilled(true);
    });
  }, [isNew, fromOrder, prefilled]);

  // The same header, from the same endpoint's own helper on the server, with
  // the trip's lines in place of the order's. `despatch_id` is held aside from
  // the draft: it is not a column on the invoice, it is which trip to link
  // back to once this is saved.
  useEffect(() => {
    if (!isNew || !fromDespatch || prefilled) return;
    api.get<Partial<Draft> & { items?: LineItem[]; despatch_number?: string }>(
      `/api/invoices/prefill/from-despatch/${fromDespatch}`
    ).then((p) => {
      const { column_config, despatch_id: _d, despatch_number, ...rest } = p as Record<string, unknown>;
      setTripNumber(String(despatch_number ?? ''));
      setDraft((d) => ({
        ...d,
        ...(rest as Partial<Draft>),
        column_config: hasColumnPrefs(column_config as ColumnConfig) ? (column_config as ColumnConfig) : d.column_config,
        customer_id: (p.customer_id as number) ?? d.customer_id,
      }));
      setPrefilled(true);
    });
  }, [isNew, fromDespatch, prefilled]);

  // Arriving from the export/domestic dialog.
  useEffect(() => {
    if (!isNew || fromOrder || fromDespatch) return;
    const type = search.get('type');
    const customer = search.get('customer');
    if (!type && !customer) return;
    const isExport = type === 'export';
    setDraft((d) => ({
      ...d,
      is_export: isExport ? 1 : 0,
      tax_type: isExport ? 'none' : d.tax_type === 'none' ? 'igst' : d.tax_type,
      country_of_origin: isExport ? 'India' : d.country_of_origin,
      customer_id: customer ? Number(customer) : d.customer_id,
    }));
  }, [isNew, fromOrder, fromDespatch, search]);

  useEffect(() => {
    if (!isNew || !draft.customer_id || customers.length === 0 || prefilled) return;
    const c = customers.find((x) => x.id === draft.customer_id);
    if (c && draft.currency !== c.currency) {
      setDraft((d) => ({ ...d, currency: c.currency, consignee: c.consignee, notify_party: c.notify_party, notify_party_2: c.notify_party_2 }));
    }
  }, [isNew, draft.customer_id, customers, prefilled]); // eslint-disable-line react-hooks/exhaustive-deps

  /*
   * The colours this customer has defined, offered on each goods line
   * (2026-12-28). Above the early returns below, the rules-of-hooks trap
   * `npm run lint` exists to catch. Empty until there is a customer, and
   * empty for a customer with none — which leaves the Colour box the plain
   * input it always was.
   */
  const colours = useColourNames(draft.customer_id);

  const { markSaved, pdf, prompt } = useUnsavedChanges(draft, {
    // Deferred, so the mutation declared just below is initialised by the
    // time the dialog can call it. Same condition as the page's Save button.
    run: () => save.mutateAsync(draft),
    can: !!draft.customer_id && draft.items.length > 0,
  });

  /** `key` is this page's own identity for a container and is no business of the server's. */
  const payload = (d: Draft) => ({
    ...d,
    packing_lists: d.packing_lists.map(({ key: _k, ...pl }) => pl),
  });

  const save = useMutation({
    mutationFn: (d: Draft) => (isNew ? api.post<Invoice>('/api/invoices', payload(d)) : api.put<Invoice>(`/api/invoices/${id}`, payload(d))),
    onSuccess: (inv) => {
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['invoices'] });
      queryClient.invalidateQueries({ queryKey: ['invoice', String(inv.id)] });
      /*
       * Close the loop: `despatches.invoice_id` is what says this trip is
       * billed, and the Receivables tracker and the register's *unbilled* count
       * both read it. Through the existing sea-leg PATCH, which already guards
       * that the invoice is the same customer's — no new route.
       *
       * Fired and not awaited, and a failure is not surfaced: the invoice is
       * saved either way, and the trip can still be linked by hand from the
       * tracker's own Revise dialog. Refusing to navigate over it would leave
       * somebody on a form for a document that already exists.
       */
      if (isNew && fromDespatch) {
        api.patch(`/api/despatches/${fromDespatch}/sea-leg`, { invoice_id: inv.id })
          .then(() => {
            queryClient.invalidateQueries({ queryKey: ['despatches'] });
            queryClient.invalidateQueries({ queryKey: ['order'] });
          })
          .catch(() => {});
      }
      if (isNew) navigate(`/invoices/${inv.id}`, { replace: true });
    },
  });

  const setStatus = useMutation({
    mutationFn: (status: string) => api.post<Invoice>(`/api/invoices/${id}/status`, { status }),
    onSuccess: (inv) => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] });
      queryClient.setQueryData(['invoice', String(inv.id)], inv);
    },
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/api/invoices/${id}`),
    onSuccess: () => {
      // The document is gone; there is nothing left to warn about losing.
      markSaved();
      queryClient.invalidateQueries({ queryKey: ['invoices'] });
      navigate('/invoices');
    },
  });

  /*
   * Whoever is signed in prepared it, unless they say otherwise. Filled from
   * the session rather than typed, since the name is already known and getting
   * it wrong is a matter of spelling; it stays editable, because the person at
   * the keyboard is not always the person the customer should reply to.
   */
  // The desk name where the account has one, so a new document opens on a
  // value the picker actually offers; their own name otherwise, which is
  // kept and marked rather than silently dropped.
  useDefaultOnce(isNew, user?.desk_name || user?.name || '', draft.prepared_by, (prepared_by) =>
    setDraft((d) => ({ ...d, prepared_by })));

  if (loadError) return <ErrorText error={loadError} />;
  if (!isNew && !existing) return <div className="text-slate-400">Loading…</div>;

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  /** The container on screen. Clamped, so removing the last one cannot strand the card. */
  const ci = Math.min(tab, draft.packing_lists.length - 1);
  const packing = draft.packing_lists[ci] ?? emptyPackingList(draft.date);
  const setPacking = (patch: Partial<PackingDraft>) =>
    setDraft((d) => ({
      ...d,
      packing_lists: d.packing_lists.map((pl, k) => (k === ci ? { ...pl, ...patch } : pl)),
    }));
  // Packing rows follow the invoice's items positionally, so a row may not exist yet.
  const setPackingItem = (i: number, patch: Partial<PackingListItem>) =>
    setDraft((d) => ({
      ...d,
      packing_lists: d.packing_lists.map((pl, k) => {
        if (k !== ci) return pl;
        const items = [...pl.items];
        while (items.length <= i) items.push(emptyPackingItem());
        items[i] = { ...items[i], ...patch };
        return { ...pl, items };
      }),
    }));
  /*
   * A container is added and removed here rather than on the standalone page,
   * because this is where somebody filling in packing already is. Adding
   * copies nothing: a new container states its own quantities, and its number
   * is drawn by the save. Removing deletes a numbered document, so it asks.
   */
  const addContainer = () => {
    /*
     * A new container starts **empty** — a stated 0 against every goods line,
     * so it holds nothing until somebody says what went in it.
     *
     * The alternative, leaving its rows blank, is silence, and silence is the
     * whole invoice: a second container added and saved untouched would print
     * every line of the shipment a second time. Prefilling it with what is
     * left over was the other option and it is worse, because the figures are
     * then stated twice over on the two lists and the ceiling refuses the
     * first thing anybody types. From 0 the sum can only grow, so the guard
     * is never met by somebody simply filling the form in.
     */
    const fresh = {
      ...emptyPackingList(packing.date || draft.date),
      items: draft.items.map((it) => ({ ...emptyPackingItem(), packed_qty: it.is_charge ? null : 0 })),
    };
    setDraft((d) => ({ ...d, packing_lists: [...d.packing_lists, fresh] }));
    setTab(draft.packing_lists.length);
  };
  const removeContainer = () => {
    const gone = draft.packing_lists[ci];
    if (!gone) return;
    const label = gone.container_no.trim() || gone.number || `Container ${ci + 1}`;
    if (!confirm(`Remove ${label}? Its packing list and the number it carries go with it, and that cannot be undone.`)) return;
    setDraft((d) => ({ ...d, packing_lists: d.packing_lists.filter((_, k) => k !== ci) }));
    setTyped((t) => { const { [gone.key]: _drop, ...rest } = t; return rest; });
    setTab(Math.max(0, ci - 1));
  };
  /** Is this container's list stated container-wise? `isContainerWise` on the server. */
  const containerWise = packing.items.some((it) => it.packed_qty != null);
  /*
   * Over the rows that will be **on this container's paper** — a line it does
   * not hold is not printed, so counting a weight left on such a row would
   * make the card's figure disagree with the document, which the render
   * caught it doing.
   */
  const onPaper = packing.items.filter((it) => !containerWise || Number(it.packed_qty ?? 0) > 0);
  const totalNet = onPaper.reduce((s, it) => s + (it.net_weight || 0), 0);
  const totalGross = onPaper.reduce((s, it) => s + (it.gross_weight || 0), 0);
  const highVariance = existing?.variance?.filter((v) => Math.abs(v.variance_pct) > 10) ?? [];
  // Paired by position, so a differing description is the signal that the
  // pairing itself might be wrong.
  const renamed = existing?.variance?.filter(
    (v) => v.pi_description && v.pi_description !== v.description
  ) ?? [];

  /*
   * An approved invoice always prints (the quotation's judgement: finished by
   * whoever approved it, before the rule existed); an unapproved one waits on
   * its blanks, and the button says which.
   *
   * Asked of `splitChecks` rather than filtering here, because `routes/pdf.ts`
   * asks `incompleteError` with `req.user`: a Super Admin is served the PDF of
   * an invoice whose advance is outstanding, and a button reading *Cannot
   * print yet* over a route that answers 200 is the page refusing on the
   * server's behalf something the server allows.
   */
  const pdfBlocked = isNew ? undefined : splitChecks(existing!.checks, {
    superAdmin: isSuperAdmin,
    approved: existing!.approval_status === 'approved',
  }).blocking.map((f) => f.message).join(' ') || undefined;

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={isNew ? 'New Commercial Invoice' : existing!.number}
        subtitle={isNew
          ? fromDespatch
            ? `Billing dispatch ${tripNumber || `#${fromDespatch}`} — the quantities are what went on it`
            : fromOrder ? 'Pre-filled from the order — adjust final quantities and save' : undefined
          : existing!.customer_name}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {!isNew && <StatusBadge status={existing!.status} />}
            {!isNew && (
              <>
                {/* Every field is mandatory (2026-09-16), and an unfinished
                    invoice does not print — the proforma's rule, one step on.
                    The packing list and the QC report are other documents
                    and keep printing; the three files that *are* the
                    invoice take the gate. */}
                <PdfLink href={`/api/pdf/invoice/${id}`} guard={pdf} blocked={pdfBlocked}><Button variant="secondary">📄 Invoice</Button></PdfLink>
                {/* One button per container (2026-12-01). With one list it
                    reads as it always did; with several, each names its own
                    container so the right paper can be printed for the right
                    box, and the ＋📦 file below holds all of them. */}
                {(existing!.packing_lists ?? []).length === 0 ? (
                  <Button variant="secondary" disabled>📦 Packing List</Button>
                ) : (
                  (existing!.packing_lists ?? []).map((pl, k) => (
                    <PdfLink key={pl.id} href={`/api/pdf/packing-list/${pl.id}`} guard={pdf}>
                      <Button variant="secondary">
                        📦 {(existing!.packing_lists ?? []).length > 1
                          ? (pl.container_no || '').trim() || `Container ${k + 1}`
                          : 'Packing List'}
                      </Button>
                    </PdfLink>
                  ))
                )}
                <PdfLink href={`/api/pdf/invoice-with-packing/${id}`} guard={pdf} blocked={pdfBlocked}><Button>📄+📦 Both</Button></PdfLink>
                {/* The certificate that clears the goods this invoice bills
                    (2026-12-30). Drawn **only when the server sent the key** —
                    absent means the caller holds no `qc`, so there is no
                    button rather than one that answers 404 — and one per
                    certificate, the packing list's own shape: a number covers
                    a whole group of lots and prints as one document, so ten
                    lots under one number are one button. Disabled with the
                    reason where nothing is certified yet, which is a state
                    that clears rather than an absence. */}
                {existing!.coas !== undefined && (
                  existing!.coas.length === 0 ? (
                    <span title="No Certificate of Analysis has been issued for the goods on this invoice yet.">
                      <Button variant="secondary" disabled>🔬 COA</Button>
                    </span>
                  ) : (
                    existing!.coas.map((c) => (
                      <PdfLink
                        key={c.batch_id}
                        href={`/api/pdf/coa/${c.batch_id}`}
                        guard={pdf}
                        title={`${c.coa_no}${c.coa_date ? ` · ${fmtDate(c.coa_date)}` : ''} — ${
                          c.source === 'shipped'
                            ? 'the lots that went out under this invoice'
                            : c.source === 'arrival'
                              // Bought in, so nothing here was made: saying so
                              // would put the wrong verb on a real certificate.
                              ? 'the goods inspected on arrival for the lines this invoice bills'
                              : 'the lots made for the lines this invoice bills'}`}
                      >
                        <Button variant="secondary">
                          🔬 {existing!.coas!.length > 1 ? c.coa_no : 'COA'}
                        </Button>
                      </PdfLink>
                    ))
                  )
                )}
                <FollowupButton docType="invoice" docId={Number(id)} customerId={existing!.customer_id} />
                {/* The ↩ Credit Note button went with the sidebar entry on
                    2026-09-20 ("Remove credit note"); a note already on file
                    is still listed below and opens from there. */}
              </>
            )}
          </div>
        }
      />

      {!isNew && (
        <ApprovalStrip
          docType="invoices"
          docId={Number(id)}
          status={existing!.approval_status}
          approvedByName={existing!.approved_by_name}
          approvedAt={existing!.approved_at}
          note={existing!.approval_note}
          checks={existing!.checks}
          queryKey="invoice"
        />
      )}

      {!isNew && (
        <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-slate-500">Set status:</span>
          {['draft', 'final', 'dispatched', 'paid'].map((s) => (
            <button
              key={s}
              disabled={setStatus.isPending || existing!.status === s}
              onClick={() => setStatus.mutate(s)}
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium capitalize transition-colors ${
                existing!.status === s ? 'bg-brand-700 text-white' : 'bg-white text-slate-600 border border-slate-300 hover:border-brand-600'
              }`}
            >
              {s}
            </button>
          ))}
        </div>
      )}

      {existing?.variance && existing.variance.length > 0 && (
        <div className={`mb-4 rounded-md px-3 py-2 text-sm ${highVariance.length ? 'bg-red-50 text-red-800' : 'bg-blue-50 text-blue-800'}`}>
          <span className="font-medium">Quantity variance vs {existing.pi_number}:</span>{' '}
          {existing.variance.map((v) => `${v.description}: ${v.pi_qty} → ${v.invoice_qty} (${v.variance_pct > 0 ? '+' : ''}${v.variance_pct}%)`).join(' · ')}
          {highVariance.length > 0 && <div className="mt-1 font-medium">⚠ Exceeds the usual 10% variance clause — please review.</div>}
          {/* Lines are paired by position, not by wording. Where the two
              descriptions at one position disagree, say so rather than
              reporting a variance between things that may not correspond. */}
          {renamed.length > 0 && (
            <div className="mt-1">
              Compared by line position, and {renamed.length === 1 ? 'one line reads' : `${renamed.length} lines read`}{' '}
              differently on the proforma —{' '}
              {renamed.map((v) => `"${v.pi_description}" → "${v.description}"`).join(' · ')}. Check they are the
              same goods.
            </div>
          )}
        </div>
      )}

      <div className="space-y-4">
        <Card title="Details">
          <div className={FIELD_GRID}>
            {!isNew && (
              <Field label="Invoice Number">
                <DocNumber
                  value={draft.number}
                  onChange={(v) => set({ number: v })}
                  title="Assigned from this company's numbering series when the invoice was created; editable, and must be unique"
                />
              </Field>
            )}
            <Field label="Buyer (Customer) *">
              <CustomerSelect customers={customers} value={draft.customer_id} onChange={(id) => set({ customer_id: id })} />
            </Field>
            <Field label="Issued By">
              <CompanySelect
                value={draft.company_id ?? null}
                locked={!isNew}
                /* Switching entity drops a bank account the new one does not
                   hold — carrying it over is how the wrong details reach the
                   page. Only reachable while the invoice is new. */
                onChange={(id) => {
                  const next = companies.find((c) => c.id === id);
                  const keep = (next?.bank_accounts ?? []).some((b) => b.details === draft.bank_account);
                  set({ company_id: id ?? undefined, ...(keep ? {} : { bank_account: '' }) });
                }}
              />
            </Field>
            <Field label="Invoice Date"><Input type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></Field>
            <Field label="Due Date">
              <Input
                type="date"
                value={isNew ? (draft.due_date ?? '') : dueDate}
                title="When the balance falls due. Leave blank and the shipment's ETA stands in — due on arrival."
                onChange={(e) => {
                  if (isNew) set({ due_date: e.target.value });
                  else { setDueDate(e.target.value); saveDue.mutate(e.target.value); }
                }}
              />
              <span className="mt-0.5 block text-xs text-slate-400">
                {saveDue.isPending ? 'Saving…' : saveDue.isError ? 'Could not save the due date' : 'Blank = due on arrival (the dispatch ETA)'}
              </span>
            </Field>
            <Field label="Currency">
              <Select value={draft.currency} onChange={(e) => set({ currency: e.target.value })}>
                <option value="INR">INR</option><option value="USD">USD</option><option value="EUR">EUR</option>
              </Select>
            </Field>
            <Field label="Tax">
              <Select value={draft.tax_type} onChange={(e) => set({ tax_type: e.target.value as TaxType })}>
                <option value="none">No tax (export)</option>
                <option value="cgst_sgst">CGST + SGST (buyer in the same state)</option>
                <option value="igst">IGST (buyer in another state)</option>
              </Select>
            </Field>
            <Field label="INCO Terms *">
              <IncoTermsInput isExport={!!draft.is_export} value={draft.inco_terms} onChange={(v) => set({ inco_terms: v })} />
            </Field>
            <Field label="Payment Terms *">
              <PaymentTermsInput
                isExport={!!draft.is_export}
                value={draft.payment_terms}
                onChange={(v) => set({ payment_terms: v })}
              />
            </Field>
            <Field label="Method of Dispatch *">
              <Select value={draft.method_of_despatch} onChange={(e) => set({ method_of_despatch: e.target.value })}>
                <option value="">— select —</option>
                <option>By Sea</option>
                <option>By Air</option>
                <option>By Road</option>
              </Select>
            </Field>
            <Field label="Lot No. *"><Input value={draft.lot_no} onChange={(e) => set({ lot_no: e.target.value })} placeholder="e.g. 90/2025" /></Field>
            {/* Both optional, and both print in the document's *Buyer's Order
                No. and Date* cell. Blank, each falls back to the linked
                proforma — which is what that cell has always printed — so the
                box shows the derived answer as its **placeholder**: what will
                print, while staying empty, so *typed* stays a different fact
                from *fell back*. They are here for the invoice the chain
                cannot answer for: no proforma on file, or one raised before
                this app. */}
            <Field label="Proforma Reference">
              <Input
                value={draft.pi_ref}
                onChange={(e) => set({ pi_ref: e.target.value })}
                placeholder={existing?.pi_number || 'e.g. AGLO/PI/26-27/088'}
              />
            </Field>
            <Field label="Buyer's PO Number">
              <Input
                value={draft.po_ref}
                onChange={(e) => set({ po_ref: e.target.value })}
                placeholder={existing?.pi_po_number || 'e.g. PO-8842'}
              />
            </Field>
            {/* Per consignment, not per company: a fresh LUT/ARN is obtained for
                each export shipment. Left blank, the company default in Settings
                prints instead, so nothing already raised changes. */}
            {!!draft.is_export && (
              <Field label="ARN / LUT Reference *">
                <Input
                  value={draft.arn_ref}
                  onChange={(e) => set({ arn_ref: e.target.value })}
                  placeholder="e.g. AD1904250005855 DT. 01.04.25"
                />
              </Field>
            )}
            <Field label="SPOC *"><DeskPersonInput value={draft.prepared_by} onChange={(v) => set({ prepared_by: v })} /></Field>
            <Field label="Shipping Details *" className="sm:col-span-2">
              <Input value={draft.shipping_details} onChange={(e) => set({ shipping_details: e.target.value })} placeholder="Vessel/flight, BL number, shipping line…" />
            </Field>
            <Field label="Bank Account *" className="col-span-full">
              <Select value={draft.bank_account} onChange={(e) => set({ bank_account: e.target.value })}>
                <option value="">— select bank account —</option>
                {bankAccounts.map((b, i) => (
                  <option key={i} value={b.details}>{b.label || `Account ${i + 1}`}</option>
                ))}
                {draft.bank_account && !bankAccounts.some((b) => b.details === draft.bank_account) && (
                  <option value={draft.bank_account}>(current value)</option>
                )}
              </Select>
            </Field>
          </div>
        </Card>

        {/* Where the goods go and who is told about it — one question, and
            it was two cards, as it was on the proforma. */}
        <Card title="Shipment & Parties">
          {/* Editable only before the first save. After that the number has
              been issued from one series or the other and the flag can no
              longer move to match it — the server refuses the change too. */}
          <div className="mb-3">
            {/*
              * Stated, not offered — on a new document as well as a saved one.
              * The New dialog asks export or domestic first and then lists only
              * that kind of customer, and a carry-forward brings the answer with
              * it, so the tick-box was a second answer to a settled question.
              */}
            <SettledDocumentType isExport={!!draft.is_export} number={draft.number} />
          </div>
          {!!draft.is_export && (
            <div className={`${FIELD_GRID} mb-3`}>
              <Field label="Country of Origin *"><Input value={draft.country_of_origin} onChange={(e) => set({ country_of_origin: e.target.value })} /></Field>
              <Field label="Port of Loading *"><PortOfLoadingInput value={draft.port_of_loading} onChange={(v) => set({ port_of_loading: v })} /></Field>
              <Field label="Port of Discharge *"><Input value={draft.port_of_discharge} onChange={(e) => set({ port_of_discharge: e.target.value })} /></Field>
              <Field label="Final Destination *"><Input value={draft.final_destination} onChange={(e) => set({ final_destination: e.target.value })} /></Field>
            </div>
          )}

          <ShipToFields
            isExport={!!draft.is_export}
            value={{ consignee: draft.consignee, ship_to_name: draft.ship_to_name, ship_to_gstin: draft.ship_to_gstin }}
            buyer={customers.find((x) => x.id === draft.customer_id)}
            customers={customers}
            notify1={draft.notify_party}
            notify2={draft.notify_party_2}
            onChange={(patch) => set(patch)}
            gridClass={FIELD_GRID}
          />
        </Card>

        <Card
          title="Line Items (final dispatch quantities)"
          actions={<ColumnsControl config={draft.column_config} onChange={(c) => set({ column_config: c })} columns={invoiceColumns()} />}
        >
          <LineItemsEditor items={draft.items} onChange={(items) => set({ items })} currency={draft.currency} taxType={draft.tax_type} config={draft.column_config} omit={INVOICE_OMIT} forced={INVOICE_FORCED} requireHsn colours={colours} />
          <HeaderCharges
            freight={draft.freight}
            insurance={draft.insurance}
            currency={draft.currency}
            items={draft.items}
            onChange={(patch) => set(patch)}
          />
          {/*
            * Drawn **only where a value already stands** — the Containers and
            * TCS rule. The client asked for the discount on the quotation and
            * the proforma, which are the two offer documents, so this form
            * does not invite one; but an order booked from a discounted
            * proforma carries the figure, and money in the total with nothing
            * on screen to see or clear it is the `HeaderCharges` hazard.
            */}
          {!!draft.discount_pct && (
            <DocumentDiscount
              value={draft}
              items={draft.items}
              currency={draft.currency}
              showTax={draft.tax_type !== 'none'}
              onChange={(patch) => set(patch)}
            />
          )}
        </Card>

        <Card
          title={`Packing Details${draft.packing_lists.length > 1 ? ` — ${draft.packing_lists.length} containers` : packing.number ? ` — ${packing.number}` : ''}`}
          actions={
            <ColumnsControl
              config={packing.column_config}
              onChange={(c) => setPacking({ column_config: c })}
              columns={PACKING_COLUMNS}
            />
          }
        >
          <p className="mb-3 text-sm text-slate-500">
            A packing list per container, created and kept in sync with this invoice — same items, same shipment.
            Fill in how the goods are packed, and which of them are in each container.
          </p>
          {/*
            * One container at a time, so the card stays the size it was
            * whatever the shipment is. The pill reads the container number
            * where it has one, which is what somebody is looking for; adding
            * is offered only on a saved invoice, since the first list is
            * created by the save and its number is drawn there.
            */}
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            {draft.packing_lists.map((pl, k) => (
              <button
                key={pl.key}
                type="button"
                onClick={() => setTab(k)}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium ${k === ci
                  ? 'border-brand-600 bg-brand-50 text-brand-700'
                  : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300'}`}
                title={pl.number ? `${pl.number}${pl.container_no ? ` · ${pl.container_no}` : ''}` : 'Not saved yet'}
              >
                {pl.container_no.trim() || `Container ${k + 1}`}
              </button>
            ))}
            {!isNew && (
              <button type="button" onClick={addContainer}
                className="rounded-md border border-dashed border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-500 hover:border-slate-400 hover:text-slate-700">
                + Add container
              </button>
            )}
            {draft.packing_lists.length > 1 && (
              <button type="button" onClick={removeContainer}
                className="ml-auto text-xs text-slate-400 hover:text-red-500"
                title="Remove this container and its packing list">
                ✕ Remove this container
              </button>
            )}
          </div>
          <div className={`${FIELD_GRID} mb-3`}>
            {!isNew && (
              <Field label="Packing List Number">
                {/*
                  Editable (2026-11-03, the client with the card in front of
                  them: *"Make packing list number editable"*) — the call the
                  commercial invoice took on 2026-09-20 and the proforma on
                  2026-09-24, and the standalone packing-list form has drawn a
                  plain box all along, so this was the one screen still
                  settling a number its own siblings let somebody overrule.
                  The series issues it and a person may argue; uniqueness is
                  the per-company index's, surfacing as the central 409. A box
                  cleared by mistake keeps the issued number — see the guard
                  in `syncPackingLists`. A container not saved yet has none to
                  show, its number being drawn by the save.
                */}
                <DocNumber
                  value={packing.number}
                  title="Assigned from this company's packing-list series when the container was first saved — editable"
                  onChange={(v) => setPacking({ number: v })}
                />
              </Field>
            )}
            <Field label="Packing List Date">
              <Input type="date" value={packing.date} onChange={(e) => setPacking({ date: e.target.value })} />
            </Field>
            {/* One list, one container (2026-09-20); mandatory on an export,
                and the invoice will not approve or print without it — asked
                of every container since 2026-12-01. */}
            <Field label={draft.is_export ? 'Container No. *' : 'Container No.'}>
              <Input value={packing.container_no} onChange={(e) => { markField(packing.key, 'container'); setPacking({ container_no: e.target.value }); }} placeholder="e.g. MSKU1234567" />
            </Field>
            {/* How it travelled, as the boxed customs grid states it on both
                documents (2026-11-03). Blank prints the invoice's own Method
                of Dispatch, which is what the cell printed before the field
                existed, so nothing already on file changes; the commercial
                invoice reads the first container's answer, or one file's
                pages would state two different ones. */}
            <Field label="Type of Shipment">
              <Input value={packing.shipment_type} onChange={(e) => setPacking({ shipment_type: e.target.value })}
                placeholder={draft.method_of_despatch || 'e.g. FCL'} />
            </Field>
            <Field label="Shipping Marks" className="sm:col-span-2">
              <Input value={packing.shipping_marks} onChange={(e) => { markField(packing.key, 'marks'); setPacking({ shipping_marks: e.target.value }); }} placeholder="e.g. 1-590/AGLO POLY/NACALA" />
            </Field>
            {/* The Invoice Reference block on the printed list, where the
                desk wants other words in it (2026-09-20). */}
            <Field label="Invoice Reference (printed)" className="sm:col-span-2">
              <Textarea rows={2} value={packing.invoice_reference} onChange={(e) => setPacking({ invoice_reference: e.target.value })}
                placeholder={existing
                  // The P.I. clause the server would derive: the typed
                  // reference above where there is one, else the linked
                  // proforma — `piReference` in `services/pdf.ts`.
                  ? `${existing.number} DATED ${fmtDate(existing.date)}${draft.pi_ref.trim()
                    ? `\nP.I. NO: ${draft.pi_ref.trim()}`
                    : existing.pi_number ? `\nP.I. NO: ${existing.pi_number} DATED …` : ''}`
                  : "Blank = this invoice's number and date, with the P.I. under it"} />
              <div className="mt-0.5 text-[11px] leading-4 text-slate-400">Blank prints this invoice's number and date, with the P.I. under it.</div>
            </Field>
          </div>

          {/*
            * A list that states nothing prints the invoice's **whole**
            * quantity on every line, which is right for the one container a
            * shipment usually goes in and wrong the moment there are two.
            * Said here rather than left to be found on the paper: it is the
            * one state of this card that reads as finished and is not.
            */}
          {draft.packing_lists.length > 1 && !containerWise && draft.items.length > 0 && (
            <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              This container states no quantities, so its packing list prints every line at the
              invoice's full quantity. Type what is actually in it to split the shipment between
              the containers.
            </p>
          )}
          {draft.items.length === 0 ? (
            <p className="py-4 text-center text-sm text-slate-400">Add line items above and their packing rows will appear here.</p>
          ) : (
            <>
              <table className="w-full text-sm">
                <thead>
                  <tr className={TH_CLASS}>
                    <th className="pb-1 pr-2">Item (from invoice)</th>
                    <th className="pb-1 pr-2 w-32">In this container</th>
                    <th className="pb-1 pr-2 w-28">Packages</th>
                    <th className="pb-1 pr-2 w-32">Dimensions</th>
                    <th className="pb-1 pr-2 w-24">Net Wt (kg)</th>
                    <th className="pb-1 pr-2 w-24">Gross Wt (kg)</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.items.map((it, i) => {
                    const p = packing.items[i] ?? emptyPackingItem();
                    // The whole line, in the unit this container's figure is stated in.
                    const whole = isPieceBasis(it.unit) ? piecesOrdered(it) : it.qty;
                    /*
                     * Container-wise and none of this line in this one: not
                     * on its paper. A stated **0** counts as none — `holdsLine`
                     * on the server, which the printer filters by.
                     */
                    const absent = containerWise && !(Number(p.packed_qty ?? 0) > 0);
                    const unit = isPieceBasis(it.unit) ? 'pcs' : it.unit === 'unit' ? 'pcs' : it.unit;
                    return (
                      <tr key={i} className={`border-b border-slate-100 align-top ${absent ? 'opacity-50' : ''}`}>
                        <td className="py-1.5 pr-2">
                          <div className="text-sm">{it.description || <span className="text-slate-400">(untitled item)</span>}</div>
                          <div className="text-xs text-slate-400">
                            {it.qty != null ? `${fmtQty(it.qty)} ${it.unit}` : 'no qty'}{it.hsn_code ? ` · HSN ${it.hsn_code}` : ''}
                          </div>
                        </td>
                        {/*
                          * How much of this line is in this container
                          * (2026-12-01). Blank on **every** row is the ordinary
                          * single-container shipment and prints the invoice's
                          * own quantities, exactly as it always did; once any
                          * row carries a figure this list is a container's own
                          * and a blank row is not on its paper, which the row
                          * says rather than leaving it to be discovered.
                          */}
                        <td className="py-1.5 pr-2">
                          {it.is_charge ? (
                            <span className="text-xs text-slate-300">—</span>
                          ) : (
                            <>
                              <Input type="number" min={0} step="any" value={p.packed_qty ?? ''}
                                onChange={(e) => { markTyped(packing.key, i, 'packed'); setPackingItem(i, { packed_qty: e.target.value === '' ? null : Number(e.target.value) }); }}
                                placeholder={whole != null ? fmtQty(whole) : ''} />
                              <div className="mt-0.5 text-[11px] leading-4 text-slate-400">
                                {absent ? <span className="text-amber-600">not in this container</span>
                                  : whole != null ? `of ${fmtQty(whole)} ${unit}` : unit}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="py-1.5 pr-2">
                          <Input value={p.packages} onChange={(e) => { markTyped(packing.key, i, 'packages'); setPackingItem(i, { packages: e.target.value }); }} placeholder="e.g. 130 CTN" />
                        </td>
                        <td className="py-1.5 pr-2">
                          <Input value={p.dimensions} onChange={(e) => setPackingItem(i, { dimensions: e.target.value })} placeholder="60x40x40 cm" />
                        </td>
                        <td className="py-1.5 pr-2">
                          <Input type="number" min={0} step="any" value={p.net_weight || ''} onChange={(e) => { markTyped(packing.key, i, 'net'); setPackingItem(i, { net_weight: Number(e.target.value) }); }} />
                          {/* Where the figure came from, so it is checkable rather than magic. */}
                          {!absent && derivedWeights[i] && !flags(packing.key).rows[i]?.net && (
                            <div className="mt-0.5 text-[11px] leading-4 text-slate-400">{weightOf(it.product_id)} g/pc</div>
                          )}
                        </td>
                        <td className="py-1.5 pr-2">
                          <Input type="number" min={0} step="any" value={p.gross_weight || ''} onChange={(e) => { markTyped(packing.key, i, 'gross'); setPackingItem(i, { gross_weight: Number(e.target.value) }); }} />
                          {!absent && !it.is_charge && (flags(packing.key).rows[i]?.net ? !!p.net_weight : !!derivedWeights[i]) && boxesOn(it, packedOn(packing, i)) != null && !flags(packing.key).rows[i]?.gross && (
                            <div className="mt-0.5 text-[11px] leading-4 text-slate-400">+{BOX_TARE_KG} kg × {fmtQty(boxesOn(it, packedOn(packing, i)))} box</div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="mt-2 text-right text-sm text-slate-600">
                Total Net: <span className="font-semibold tabular-nums">{fmtQty(totalNet)} kg</span>
                {' · '}Total Gross: <span className="font-semibold tabular-nums">{fmtQty(totalGross)} kg</span>
              </div>
            </>
          )}

          <Field label="Packing List Remarks" className="mt-3">
            <Textarea rows={2} value={packing.remarks} onChange={(e) => setPacking({ remarks: e.target.value })} placeholder="e.g. Seaworthy wooden crates, VCI wrapped." />
          </Field>
        </Card>

        {/*
          * The Remarks / Disclaimers box was removed 2026-09-08 at the client's
          * word. The standard clauses — price subject to freight, quantity
          * tolerance, jurisdiction — belong on the quotation and the proforma
          * that carried the offer; a commercial invoice bills goods already
          * agreed, and Aglo's own AP/EX-101 sample carries no such block at
          * all, its footer being the origin certificate, Incoterms and ARN.
          *
          * `remarks` stays a column and the draft still round-trips it, so an
          * invoice raised before this keeps what it holds and its PDF prints
          * it unchanged; what is gone is the box. `useDefaultNotes` went with
          * it — left in place it would write the standard clauses into a field
          * nobody can see, onto a document that prints them. The company's own
          * default terms are unaffected: `notesAndTerms` prints those whether
          * or not the document adds any of its own.
          *
          * Packing List Remarks above are a different field on a different
          * document, and stay.
          */}

        {!isNew && (
          <PaymentsCard
            docType="invoice"
            docId={Number(id)}
            currency={existing!.currency}
            payments={existing!.payments ?? []}
            received={existing!.amount_received ?? 0}
            total={existing!.grand_total}
            balanceDue={existing!.balance_due}
            advanceApplied={existing!.advance_applied}
            credited={existing!.credited}
            currencyMismatch={existing!.currency_mismatch}
          />
        )}

        {/*
          * Every credit note against this invoice, approved or not — so the
          * page can say why the balance moved, and why a draft has not moved
          * it yet. The figure the balance actually nets is `credited` above,
          * which counts only the approved.
          */}
        {existing?.credit_notes && existing.credit_notes.length > 0 && (
          <Card title={`Credit notes against this invoice (${existing.credit_notes.length})`}>
            <table className="w-full text-sm">
              <thead>
                <tr className={TH_CLASS}>
                  <th className="pb-2 pr-3">Number</th>
                  <th className="pb-2 pr-3">Date</th>
                  <th className="pb-2 pr-3">Nature</th>
                  <th className="pb-2 pr-3">Reason</th>
                  <th className="pb-2 pr-3 text-right">Credit</th>
                  <th className="pb-2 pr-3">Approval</th>
                </tr>
              </thead>
              <tbody>
                {existing.credit_notes.map((n) => (
                  <tr key={n.id} className="border-b border-slate-100 last:border-0">
                    <td className="py-2 pr-3"><Link to={`/credit-notes/${n.id}`} className="font-medium text-brand-600 hover:underline">{n.number}</Link></td>
                    <td className="whitespace-nowrap py-2 pr-3">{fmtDate(n.date)}</td>
                    <td className="py-2 pr-3 text-xs text-slate-600">{n.kind === 'return' ? 'Goods returned' : 'Adjustment'}</td>
                    <td className="py-2 pr-3 text-xs text-slate-500">{n.reason || '—'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtMoney(n.grand_total, existing.currency)}</td>
                    <td className="py-2 pr-3">
                      <StatusBadge status={n.approval_status} />
                      {n.approval_status !== 'approved' && (
                        <span className="ml-1 text-xs text-slate-400" title="Only an approved credit note reduces the balance">credits nothing yet</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}

        <ErrorText error={save.error ?? setStatus.error ?? remove.error} />

        <div className="flex items-center justify-between">
          <div>
            {!isNew && <Button variant="danger" onClick={() => { if (confirm('Delete this invoice?')) remove.mutate(); }}>Delete</Button>}
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => navigate('/invoices')}>Back</Button>
            <Button onClick={() => save.mutate(draft)} disabled={save.isPending || !draft.customer_id || draft.items.length === 0}>
              {save.isPending ? 'Saving…' : isNew ? 'Create Invoice' : 'Save Changes'}
            </Button>
          </div>
        </div>

        {/*
          What physically went out under this invoice. Rendered only when the
          server sent the key: it withholds it entirely from a caller who may
          not read despatches, so this asks whether it arrived rather than
          consulting a copy of the access table.

          Deliberately a record, not a reconciliation — `dispatchProgress()`
          still walks the invoices to the order for what is billed, and the
          order's Dispatch tab is where sent and billed are set side by side.
        */}
        {existing?.despatches && existing.despatches.length > 0 && (
          <Card title={`Dispatched under this invoice (${existing.despatches.length})`}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className={TH_CLASS}>
                    <th className="pb-2 pr-3">Date</th>
                    <th className="pb-2 pr-3">Sales Order</th>
                    <th className="pb-2 pr-3">From</th>
                    <th className="pb-2 pr-3">To</th>
                    <th className="pb-2 pr-3">Reference</th>
                    <th className="pb-2 pr-3 text-right">Pieces</th>
                    <th className="pb-2 pr-3 text-right">Boxes</th>
                  </tr>
                </thead>
                <tbody>
                  {existing.despatches.map((d) => (
                    <tr key={d.id} className="border-b border-slate-100 last:border-0">
                      <td className="whitespace-nowrap py-2 pr-3">{fmtDate(d.date)}</td>
                      <td className="py-2 pr-3">
                        <Link to={`/orders/${d.order_id}`} className="text-brand-600 hover:underline">
                          {d.order_number}
                        </Link>
                      </td>
                      <td className="py-2 pr-3 text-xs text-slate-500">{d.location_name || '—'}</td>
                      <td className="py-2 pr-3 text-xs text-slate-500">
                        {d.destination || '—'}
                        {d.eta && <div className="text-slate-400">ETA {fmtDate(d.eta)}</div>}
                      </td>
                      {/* A lorry is identified by its CN and vehicle, a container
                          by its BL — whichever this trip actually carries. */}
                      <td className="py-2 pr-3 text-xs text-slate-500">
                        {[d.bl_no, d.container_no, d.cn_no, d.vehicle_no].filter(Boolean).join(' · ') || '—'}
                        {d.transporter_name && <div className="text-slate-400">{d.transporter_name}</div>}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{d.pieces ? fmtQty(d.pieces) : '—'}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{d.boxes ? fmtQty(d.boxes) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-400">
              What left the plant under this invoice. How much of the order is billed is worked out from
              the invoices themselves, not from here — the order’s Dispatch tab shows the two side by side.
            </p>
          </Card>
        )}

        <HistoryCard entity="invoices" id={id ? Number(id) : undefined} />

        {/* The unsaved-changes dialog. Renders nothing until a
            navigation is actually blocked. */}
        {prompt}
      </div>
    </div>
  );
}
