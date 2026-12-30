/** The legacy role, still sent and still meaning "is the super admin". */
export type Role = 'manager' | 'employee';

/** The five teams. Mirrors `services/permissions.ts` on the server. */
export type TeamRole = 'super_admin' | 'sys_admin' | 'sales' | 'logistics' | 'production' | 'quality';

export const TEAM_ROLES: { value: TeamRole; label: string }[] = [
  { value: 'super_admin', label: 'Super Admin' },
  { value: 'sys_admin', label: 'System Administrator' },
  { value: 'sales', label: 'Sales' },
  { value: 'logistics', label: 'Logistics' },
  { value: 'production', label: 'Production' },
  { value: 'quality', label: 'Quality' },
];

export const teamRoleLabel = (v: string | undefined | null): string =>
  TEAM_ROLES.find((r) => r.value === v)?.label ?? '—';

export type Level = 'none' | 'view' | 'full';

/**
 * What this user may do, computed by the server and sent with `/auth/me`.
 *
 * **Not** a copy of the access table: there is no shared package between the
 * two halves, and a copy would be a second policy that drifts from the one
 * actually enforced. Sent this way it is a fact about this user, and the
 * client's only use for it is deciding what to draw.
 */
export type Capabilities = Record<string, Level>;

/**
 * Which dashboard cards this person keeps, and in what order. Ids not in
 * `order` fall in after the ones that are, in the built-in order, so a card
 * added in a later release appears rather than silently going missing.
 */
export interface DashboardLayout { hidden: string[]; order: string[] }

export interface User {
  id: number; name: string; email: string; role: Role;
  team_role?: TeamRole;
  /**
   * Which of the six desk names on the paperwork this account is, or blank.
   * Blank means unlinked, which is every row until somebody fills it in: such
   * an account may release any order it can see for dispatch. See
   * `deskApprovalError` on the server.
   */
  desk_name?: string;
  /** Only sent by /api/auth/me. */
  can?: Capabilities;
  active?: number; customer_count?: number; created_at?: string;
  /** Only sent by /api/auth/me — the team list has no use for it. */
  dashboard_layout?: DashboardLayout;
}

/**
 * A line of "what we are short of", ready to become a purchase order line.
 * `shortfall` and the `last_*` fields are working detail for the screen — they
 * are not part of the document and are dropped when it is saved.
 */
export interface ShortfallDraftLine {
  material_id: number;
  description: string;
  unit: string;
  qty: number;
  rate: number;
  tax_pct: number;
  shortfall: { required: number; on_hand: number; on_order: number; short: number };
  last_supplier_id: number | null;
  last_supplier_name: string;
  last_rate: number | null;
  last_rate_currency: string;
  last_purchase_date: string;
  last_purchase_number: string;
}

export interface ShortfallDraft {
  supplier_id: number | null;
  location_id: number | null;
  date: string;
  currency: string;
  tax_type: 'none' | 'cgst_sgst' | 'igst';
  items: ShortfallDraftLine[];
  /** Jobs or order lines whose product has no recipe: unknown, not zero. */
  uncosted: { id: number; number: string; description: string }[];
  filtered: boolean;
  /**
   * Which question the figures answer: `orders` is what the customers have
   * ordered and nobody has made yet, `jobs` what the work orders raised so far
   * are short of. Alternatives, never added.
   */
  basis?: 'jobs' | 'orders';
}

export interface BankAccount { label: string; details: string }

/**
 * A reusable clause. `use_by_default` means it is written into a new document's
 * notes straight away, so the standard terms are already there to edit rather
 * than something to remember to insert. Absent means no — a preset that has
 * never been ticked must not start appearing on documents by itself.
 */
export interface NotePreset { label: string; body: string; use_by_default?: boolean }

/** The clauses ticked as standard, as one block of text for a new document. */
export const defaultNotes = (presets: NotePreset[] | undefined): string =>
  (presets ?? []).filter((p) => p.use_by_default && p.body.trim()).map((p) => p.body.trim()).join('\n');

export type ApprovalStatus = 'not_submitted' | 'pending' | 'approved' | 'rejected';

/** Per-document column visibility and custom column names. */
export interface ColumnConfig {
  hidden?: string[];
  custom?: string[];
}

export interface ApprovalFields {
  approval_status: ApprovalStatus;
  approved_at?: string;
  approval_note?: string;
  approved_by_name?: string | null;
  created_by_name?: string | null;
  column_config?: ColumnConfig;
}

export interface PendingApproval {
  type: 'quotation' | 'proforma' | 'invoice' | 'credit-note';
  id: number; number: string; date: string; currency: string;
  grand_total: number; approval_status: ApprovalStatus; is_export: number;
  customer_name: string; created_by_name: string | null;
}

export interface Settings {
  company_name: string; address: string; city: string; state: string; country: string; pincode: string;
  phone: string; email: string; website: string; gstin: string; pan: string; iec: string;
  logo: string; signature: string; default_terms: string;
  quote_prefix: string; pi_prefix: string; inv_prefix: string; pl_prefix: string;
  arn_ref: string; theme_color: string;
  quote_pattern: string; pi_pattern: string; pi_export_pattern: string;
  inv_pattern: string; inv_export_pattern: string; pl_pattern: string;
  order_pattern: string; order_export_pattern: string;
  /**
   * The two internal series. They were missing from this type and from the
   * companies route's field list, so every entity in the group issued
   * WO/26-27/001 with no way to change it.
   */
  wo_pattern: string; po_pattern: string; challan_pattern: string;
  cn_pattern?: string; cn_export_pattern?: string;
  bank_accounts: BankAccount[];
  note_presets: NotePreset[];
}

/**
 * One selling entity in the group. Same shape as Settings — Settings is now
 * just the view of whichever company is the default, kept so the parts of the
 * app that only mean "us" did not all have to change at once.
 */
export interface Company extends Settings {
  id: number;
  is_default?: number;
  active?: number;
}

export interface Customer {
  id: number; name: string; contact_person: string; email: string; phone: string;
  address: string; city: string; country: string; gstin: string; currency: string;
  consignee: string; notify_party: string; notify_party_2: string; notes: string;
  owner_id?: number | null; owner_name?: string | null; is_export?: number;
  /** Which group entity usually invoices them; null = the group default. */
  company_id?: number | null;
  /**
   * 1 = in use; 0 = disabled, so no **new** document may name them. Optional,
   * and absent reads as in use — a server not yet redeployed omits it, which
   * is the `made_here` rule, and reading silence as disabled would hide the
   * whole book.
   */
  active?: number;
}

export interface Product {
  id: number; name: string; description: string; hsn_code: string;
  unit: string; unit_price: number; country_of_origin: string;
  image: string; color: string;
  /** Packing defaults, used by the line-item editor and the container planner. */
  pcs_per_pack: number | null; qty_20ft: number | null; qty_40ft: number | null;
  /** cap | preform | handle | semi_finished | other. See PRODUCT_TYPES. */
  product_type: string;
  /**
   * 1 = moulded here (a sales order line raises a job, the QC gate applies);
   * 0 = bought in and sold on (neither). Optional: a server not yet redeployed
   * omits it, and absent reads as made here — what every product used to be.
   */
  made_here?: number;
  /**
   * Grams per piece, which is the same number as kilograms per 1000 pieces —
   * the basis this catalogue is quoted, priced and recipe'd on. Null means not
   * recorded, which is a different claim from 0 g.
   */
  weight_grams: number | null;
  /**
   * Good pieces a production day. Stated, it **overrides** the rate measured
   * from the shifts already booked; null means not stated, where 0 would mean
   * a job that never finishes.
   */
  pcs_per_day?: number | null;
  /**
   * What the shift book says this product makes in a day, and over how many
   * days — read-only, and sent so the dialog can show what a typed figure
   * would be overriding. Null where the floor has never booked a shift.
   */
  measured_pcs_per_day?: number | null;
  measured_days?: number;
  /**
   * 1 = in the catalogue; 0 = taken out of it, so the pickers stop offering
   * it. Optional and absent reads as in use, like `made_here` above.
   */
  active?: number;
}

/* ---------------- Production masters ---------------- */

/** Fields every master shares. Retiring beats deleting — history keeps its row. */
interface MasterBase { id: number; name: string; notes: string; active: number }

export interface Location extends MasterBase { code: string; address: string }
export interface Supplier extends MasterBase {
  contact_person: string; phone: string; email: string;
  address: string; gstin: string; payment_terms: string;
}
export interface Transporter extends MasterBase { phone: string }
export type MaterialCategory = 'resin' | 'masterbatch' | 'packing' | 'other';
export interface Material extends MasterBase {
  category: MaterialCategory; unit: string; hsn_code: string; reorder_level: number;
}
export interface Machine extends MasterBase {
  code: string; location_id: number | null; type: 'moulding' | 'assembly' | 'other';
  /**
   * A machine **is** the production line (2026-11-24, the client's own answer
   * when asked). These two are what make it one to plan into: the shifts it
   * runs in a day, and the minutes a colour change costs on it. Both default
   * to the plant as it already runs, so a line nobody edits behaves as it did.
   */
  shifts_per_day: number; changeover_mins: number;
}

/**
 * A day the plant does not run. **No `name`** — a shut-down is the date it
 * closes, and a name column would be a second label able to disagree with it.
 */
export interface Shutdown { id: number; date: string; note: string; active: number }
export interface Mould extends MasterBase { code: string; cavities: number | null }
/**
 * A step a job passes through — Assembly, Camera inspection. The seventh
 * master, and the fourth nullable master a work order names.
 */
export interface Process extends MasterBase { code: string }

/**
 * One line of a product's recipe — what it consumes per 1000 pieces, because
 * that is the basis the catalogue is quoted on. A product with no lines has no
 * recipe, which is not the same as needing nothing.
 */
export interface RecipeLine {
  material_id: number;
  qty_per_1000: number;
  wastage_pct: number;
  /** Filled by the server from the material master; read-only here. */
  name?: string;
  category?: string;
  unit?: string;
}

/* ---------------- Production ---------------- */

export type WorkOrderStatus = 'planned' | 'released' | 'running' | 'paused' | 'done' | 'cancelled';

/** All derived on the server from the shift entries — never stored. */
export interface Progress {
  produced: number;
  rejected: number;
  balance: number;
  reject_pct: number | null;
  entry_count: number;
}

export interface ProductionEntry {
  id: number;
  work_order_id: number;
  date: string;
  shift: string;
  qty_ok: number;
  qty_reject: number;
  operator: string;
  notes: string;
  created_by_name?: string | null;
}

/**
 * A production run, and the certificate that clears it.
 *
 * Everything but the certificate is derived on the server: `made` and
 * `rejected` are the shift entries booked into the lot, and `qc` is the latest
 * *final* check's verdict — `none` meaning nobody has finalised it, which is
 * not the same as a failure. `cleared` is the specification's *QC_PASSED with
 * a valid COA attached*, and it is what the invoice gate looks for.
 */
export interface Batch {
  id: number;
  number: string;
  work_order_id: number;
  date: string;
  notes: string;
  coa_no: string;
  coa_date: string;
  /** `'draft'` while a certificate has been withdrawn but kept; `''` otherwise. */
  coa_status?: string;
  coa_issued_by_name?: string | null;
  /** The second signatory, as the certificate prints it. */
  coa_approved_by?: string;
  /** The buyer's own reference as typed; blank means the document falls back. */
  coa_buyer_order?: string;
  /** Whatever this buyer asked to see on the certificate — see `CoaExtraFields`. */
  coa_extra?: CoaExtra[];
  made: number;
  rejected: number;
  entries: number;
  final_checks: QcCheck[];
  qc: 'none' | 'passed' | 'failed';
  /** A certificate has been **issued** for this lot. A draft is not cleared. */
  cleared: boolean;
  /** A certificate was drawn for this lot and withdrawn, not discarded. */
  coa_draft?: boolean;
  /** '' | 'rework' | 'scrapped' — the spec's two words, and nothing decided yet. */
  disposition: '' | 'rework' | 'scrapped';
  disposition_date: string;
  disposition_by_name?: string | null;
  disposition_note: string;
  /**
   * Failed its final check and nobody has said what to do about it. Derived,
   * not a third stored value — a "quarantined" state would be a second name
   * for the absence of a decision.
   */
  held: boolean;
  /** Condemned: the goods no longer exist, so no roll-up counts them. */
  scrapped: boolean;
  /**
   * The trips this lot travelled on. Empty means only that nobody has named it
   * on one — naming lots on a dispatch is optional, so it can never be read as
   * *this lot has not shipped*.
   */
  trips: BatchTrip[];
  /** The credit notes this lot was named as returned on, whatever their approval. */
  returns?: BatchReturn[];
  /** Named on an **approved** return — physically back, so it may be scrapped. */
  returned?: boolean;
}

/** A credit note one lot came back on — the trips read the other way. */
export interface BatchReturn {
  credit_note_id: number;
  number: string;
  date: string;
  approval_status: string;
  invoice_number: string;
}

/** A lot on the order behind an invoice, as the credit note's picker needs it. */
export interface ReturnableBatch extends OrderBatch {
  trips: BatchTrip[];
}

/** A lot named on one trip. Everything but the ids is read back through the job. */
export interface DespatchBatch {
  id: number;
  number: string;
  date: string;
  coa_no: string;
  coa_date: string;
  order_line: number;
  work_order_id: number;
  work_order_number: string;
  product_name: string;
}

/** A lot on the order, as the dispatch form's picker needs it. */
export interface OrderBatch extends DespatchBatch {
  /** A certificate has been issued, so this lot may actually go. */
  cleared: boolean;
}

/** One trip a lot travelled on — the reverse question, which a recall asks. */
export interface BatchTrip {
  despatch_id: number;
  order_id: number;
  order_number: string;
  customer_name: string;
  date: string;
  destination: string;
  /** The challan number, or the consignment note on a trip that predates it. */
  reference: string;
}

export interface WorkOrder {
  /**
   * What has physically gone against this job's **order line** — read from the
   * dispatch register, never stored. A split run's two jobs both report the
   * line's shipment: a lorry leaves against an order, not a job.
   */
  dispatched?: {
    qty: number;
    packs: number;
    trips: number;
    last_date: string;
    last_trip: { date: string; reference: string } | null;
  };
  id: number; number: string; company_id?: number;
  order_id: number;
  /** Position of the order line this job is against. */
  order_line: number;
  product_id: number | null;
  description: string;
  /** Pieces to make — the floor counts pieces whatever the line is billed in. */
  qty_planned: number;
  location_id: number | null; machine_id: number | null; mould_id: number | null;
  process_id: number | null;
  planned_start: string; planned_end: string;
  /**
   * When the job is actually going to run, where that is no longer the plan.
   * The original stays put, and every reader takes the date that stands — the
   * revised one where set, else the planned one.
   */
  revised_start: string; revised_end: string;
  status: WorkOrderStatus;
  /**
   * What the material issued to this job has cost, at the moving average in
   * force when each issue was made. 0 means nothing issued yet — a real answer,
   * unlike an uncosted product whose need is unknown. Only sent by GET /:id.
   */
  material_cost?: number;
  /**
   * Specification, inspections and their verdicts. GET /:id only.
   * `spec_owner` says **whose** tolerances these are — this customer's own, the
   * product's default, or none at all, which is not the same as passing.
   */
  qc?: {
    params: QcParam[];
    spec_owner?: QcSpecOwner;
    checks: QcCheck[];
    summary: QcSummary;
  };
  /** The lots this job has made — see `Batch`. Optional: an older server omits it. */
  batches?: Batch[];
  notes: string;
  order_number?: string; customer_id?: number; customer_name?: string;
  /**
   * The proforma the sales order was booked from, where there is one — the
   * reference the grid leads with (2026-11-24). An order has no `pi_id`, so
   * this is the back-pointer on `proforma_invoices.order_id` resolved the way
   * every other reader of that link resolves it.
   *
   * Blank or absent on an order booked without one, which is the whole
   * imported backlog: the grid then falls back to the sales order's own
   * number rather than printing nothing.
   */
  pi_number?: string | null;
  /**
   * The day the job was raised, already converted to this desk's own date on
   * the server — `created_at` is a **UTC** stamp, and the conversion belongs
   * where the heading filter reads it, so the column and the filter cannot
   * disagree about which day a job belongs to.
   */
  created_date?: string;
  /** Who is handling the sales order this job is against. */
  spoc?: string;
  /**
   * The sales order's own Remarks, read live rather than copied onto the job —
   * how the goods are to be packed is written there, and the floor needs it.
   */
  order_remarks?: string | null;
  product_name?: string | null;
  /**
   * The colour of the order line this job is against, falling back to the
   * catalogue's. A job has none of its own: what is being made is the line.
   */
  color?: string | null;
  /**
   * 1 when the start date that stands has arrived and nobody has said whether
   * the job began. Answered by starting it or by revising the date — see
   * `DUE_TO_START` in services/jobStatus.ts.
   */
  due_to_start?: number;
  location_name?: string | null; machine_name?: string | null; mould_name?: string | null;
  process_name?: string | null;
  created_by_name?: string | null;
  progress?: Progress;
  entries?: ProductionEntry[];
  /** `has_recipe: false` means unanswerable — show "not costed", never zero. */
  material?: {
    has_recipe: boolean;
    /**
     * The figures came from the recipe stamped on this job when it was raised,
     * rather than from the product's live one. False means the job never had
     * one taken — which is not staleness, it is every job raised before
     * snapshots existed and every job whose product had no recipe at the time.
     */
    snapshot?: boolean;
    /** Stamped, and the product's recipe has moved since. */
    recipe_differs?: boolean;
    lines: { material_id: number; name: string; unit: string; qty: number; issued: number }[];
    /** Issued but not in the recipe — still has to be visible. */
    extra: { material_id: number; issued: number }[];
  };
}

/** Production against one order line, summed over its work orders. */
export interface LineProduction {
  planned: number;
  produced: number;
  rejected: number;
  balance: number;
  work_orders: number;
}

/* ---------------- Material ---------------- */

export type MoveSource = 'opening' | 'po_receipt' | 'issue' | 'return' | 'adjustment' | 'transfer';

/** One row of the ledger. Signed: positive in, negative out. */
export interface MaterialMove {
  id: number;
  material_id: number; location_id: number;
  date: string; qty: number; source: MoveSource;
  po_id: number | null; work_order_id: number | null;
  note: string;
  material_name?: string; unit?: string; location_name?: string;
  po_number?: string | null; work_order_number?: string | null;
  created_by_name?: string | null;
}

/** On hand at one plant, derived by summing the ledger — never stored. */
export interface StockRow {
  material_id: number; location_id: number;
  material_name: string; unit: string; category: string; location_name: string;
  qty: number;
  on_order: number;
  reorder_level: number;
  below_reorder: boolean;
  /**
   * Moving-average cost and value. Group-wide per material — a kilo is worth
   * the same at either plant. `unpriced_qty` is how much arrived with no rate
   * recorded, so `value` is extrapolating onto it; optional because a server
   * that has not been redeployed yet does not send any of this.
   */
  avg_rate?: number;
  value?: number;
  unpriced_qty?: number;
  unpriced_receipts?: number;
}

export type EnquiryStatus = 'open' | 'quoted' | 'lost';

/**
 * Somebody asked before there was anything to quote — the front of the funnel.
 * `quotation_count` is derived and excludes superseded revisions, so a
 * renegotiated quote does not read as two answers.
 */
export interface Enquiry {
  id: number;
  customer_id: number;
  date: string;
  notes: string;
  status: EnquiryStatus;
  created_at?: string;
  quotation_count?: number;
  /** Joined from the customer, never stored on the enquiry — a contact detail
   *  is corrected on the customer, and a copy taken when the enquiry was
   *  logged would quietly go stale. `owner_name` is the team member the
   *  customer is assigned to, the same field scoping already works from. */
  customer_name?: string;
  customer_city?: string;
  customer_country?: string;
  customer_contact?: string;
  customer_phone?: string;
  customer_email?: string;
  owner_name?: string | null;
}

export type QcKind = 'numeric' | 'boolean';

/**
 * Whose tolerances are in force: this customer's own, the product's default,
 * or nobody's. `none` is **no opinion**, never "everything passed" — the same
 * distinction `has_recipe: false` draws about material.
 */
export type QcSpecOwner = 'customer' | 'default' | 'none';

/**
 * `GET`/`PUT /api/products/:id/qc-params`. It answers with the list *and* whose
 * it is, because "these are the tolerances" and "these are *your* tolerances"
 * are different sentences and the list alone cannot tell them apart.
 */
/** A buyer with their own list for this product, and how long it is. */
export interface SpecOverride {
  customer_id: number;
  customer_name: string;
  count: number;
}

export interface QcSpecResponse {
  items: QcParam[];
  owner: QcSpecOwner;
  customer_id: number | null;
  /**
   * Who else has written their own list for this product. Only buyers who
   * actually hold one, so the copy picker offers real answers rather than the
   * whole customer book.
   */
  overrides?: SpecOverride[];
}

/** What to measure on a product, and what passes. Rewritten whole, like a recipe. */
export type QcSection = '' | 'visual' | 'dimensional' | 'fitment';

export interface QcParam {
  id?: number;
  product_id?: number;
  /** NULL is the product's default; a customer's rows replace it, never merge. */
  customer_id?: number | null;
  name: string;
  kind: QcKind;
  /** Which block of the certificate it prints under; blank is not sectioned. */
  section?: QcSection;
  /**
   * 1 when the characteristic is observed as a **min and a max across the
   * batch** rather than as one reading — how Aglo's cap certificates record
   * every dimension. Meaningless on a pass/fail check.
   */
  ranged?: number;
  unit: string;
  /** Either end may be open — a wall can be too thin but never too thick. */
  min_value: number | null;
  max_value: number | null;
  notes: string;
  sort_order?: number;
}

/**
 * One measurement. `min_value`/`max_value` are the tolerance **as it stood when
 * the check was taken**, copied from the parameter, so tightening a spec later
 * cannot retroactively fail a batch. `ok` is derived and never stored.
 */
export interface QcResult {
  id: number;
  check_id: number;
  param_id: number | null;
  name: string;
  kind: QcKind;
  unit: string;
  /** The reading, or the **lowest** observed on a ranged characteristic. */
  value: number | null;
  /** The highest observed; null on anything but a ranged characteristic. */
  value_max?: number | null;
  ranged?: number;
  /** 1 when the answer was *it conforms*, with no figure — a pass. */
  complied?: number;
  /** The words written in place of the default wording; blank prints as before. */
  observation?: string;
  /** 1 when the recorded answer was *not applicable* — an answer, not a blank. */
  na?: number;
  /** The block it prints under, copied on at the time; blank is not sectioned. */
  section?: QcSection;
  min_value: number | null;
  max_value: number | null;
  notes: string;
  /** null covers both *nothing measured* and *not applicable*: neither is a verdict. */
  ok: boolean | null;
}

export interface QcCheck {
  id: number;
  work_order_id: number;
  /** The lot this finalises; null is an in-process check against the job. */
  batch_id: number | null;
  date: string;
  shift: string;
  sample_size: number | null;
  inspector: string;
  notes: string;
  results: QcResult[];
  /** null when nothing was measured — which is not a pass. */
  passed: boolean | null;
  failed_count: number;
}

export interface QcSummary {
  /** False when nobody has said what to measure. Not "everything passed". */
  has_spec: boolean;
  checks: number;
  passed: number;
  failed: number;
  last_result: boolean | null;
  last_date: string;
}

export interface OrderCosting {
  material_cost: number;
  jobs_issued: number;
  /** Open jobs that have drawn nothing yet, so the cost so far is not the final one. */
  jobs_without_issues: number;
}

export interface ShortfallRow {
  material_id: number; material_name: string; unit: string; category: string;
  required: number; on_hand: number; on_order: number; short: number;
}

export interface Shortfall {
  rows: ShortfallRow[];
  /** Open jobs whose product has no recipe — listed, never counted as zero. */
  uncosted: { id: number; number: string; description: string }[];
}

export type PoStatus = 'draft' | 'sent' | 'part_received' | 'received' | 'cancelled';

export interface PoItem {
  id?: number;
  /**
   * What is being bought: at most one of these, and neither is a free-text
   * line. A product because Aglo buys finished and semi-finished goods in as
   * well as resin.
   */
  material_id: number | null;
  product_id?: number | null;
  /**
   * The sales order line this is bought **for** (2026-12-08) — back-to-back
   * buying, which is how a traded item gets dates, stock and a place in the
   * dispatch queue. Null on almost every line: buying against the
   * factory-wide shortfall is the ordinary case.
   */
  order_id?: number | null;
  order_line?: number | null;
  /** Read back by the server so the form can name what it is linked to. */
  order_number?: string | null;
  order_customer_name?: string | null;
  description: string;
  /** The colour bought (2026-09-20); from the catalogue on a pick, typed over where the supplier's word differs. */
  color?: string;
  /** A photo of the line, base64 and downscaled (2026-09-20); the catalogue's on a pick. */
  image?: string;
  qty: number | null;
  unit: string;
  /** Packing as the supplier states it — cartons/bags, and what is in one. */
  packs?: number | null;
  pcs_per_pack?: number | null;
  total_pcs?: number | null;
  rate: number;
  tax_pct?: number;
  amount?: number;
  material_name?: string | null;
  product_name?: string | null;
  /** Both derived from the receipts on read, per line. */
  qty_received?: number;
  qty_pending?: number;
}

/** A delivery, against one line of the order. */
export interface PoReceipt {
  id: number;
  po_id: number;
  po_line: number;
  date: string;
  qty: number;
  location_id: number | null;
  note: string;
  location_name?: string | null;
  created_by_name?: string | null;
}

export interface PurchaseOrder {
  id: number; number: string; company_id?: number;
  supplier_id: number; location_id: number | null;
  date: string; expected_date: string;
  currency: string; tax_type: TaxType; status: PoStatus;
  payment_terms: string; notes: string;
  /**
   * Bought from abroad — not `is_export`: on a purchase the foreign party is
   * the seller. It picks the import numbering series and is fixed once a
   * number has been issued.
   */
  is_import?: number;
  /** The header this document's own paperwork prints. */
  attn?: string; vendor_ref?: string; ship_to?: string;
  /** Bill-to and the two GSTINs (2026-09-20); blank prints the issuing company's own. */
  bill_to?: string; bill_to_gstin?: string; ship_to_gstin?: string;
  inco_terms?: string; transport?: string; ship_via?: string; packing?: string;
  /** Tax collected at source: a percentage of the whole, not of a line. */
  tcs_pct?: number; tcs_amount?: number;
  /**
   * Which optional columns this order draws, on its own form and on its PDF
   * (2026-09-23) — one config, so the two cannot disagree.
   */
  column_config?: ColumnConfig;
  subtotal: number; tax_total: number; grand_total: number;
  supplier_name?: string; location_name?: string | null; created_by_name?: string | null;
  items?: PoItem[];
  receipts?: PoReceipt[];
}

/* ---------------- Despatch ---------------- */

export interface DespatchItem {
  id?: number;
  /** Position of the order line, matching the rest of the chain. */
  order_line: number;
  description: string;
  qty: number | null;
  packs: number | null;
  notes?: string;
}

/**
 * A line of the *Ready to dispatch* queue — what can be loaded onto a lorry
 * now. Derived on the server from the same guards `POST /despatches` runs, so
 * `held` is the sentence the save itself would give rather than a copy of it.
 */
/**
 * A product made and not certifiable at all, because nobody has written its
 * specification — the third list on the Quality queue, grouped by product
 * because one specification covers every line of it.
 */
export interface UnspecifiedProduct {
  product_id: number;
  product_name: string;
  lines: number;
  made: number;
  order_id: number;
  customer_name: string;
}

/**
 * A delivery of bought-in goods waiting to be inspected on arrival
 * (2026-12-29). The purchase receipt is the lot: it already names the
 * product, the company, the supplier, the quantity and the date, and — where
 * the goods were bought back-to-back — the sales order line they are for.
 */
export interface GoodsInRow {
  receipt_id: number;
  date: string;
  qty: number;
  /** The arrival in pieces, or null where the line's basis carries no count. */
  qty_pcs: number | null;
  po_id: number;
  po_number: string;
  po_line: number;
  company_id: number;
  supplier_id: number | null;
  supplier_name: string;
  product_id: number | null;
  product_name: string;
  color: string;
  description: string;
  /** Blank where the purchase names no sales order — bought against the shortfall. */
  order_id: number | null;
  order_line: number | null;
  order_number: string;
  customer_id: number | null;
  customer_name: string;
  batch_id: number | null;
  coa_no: string;
  /** Whose tolerances apply — this buyer's own, or the product default. */
  spec_owner: 'customer' | 'default';
}

/** What the certify page needs about one delivery. */
export interface GoodsInDetail extends GoodsInRow {
  spec: QcParam[];
  /** Why it cannot be certified, or null. */
  blocked: string | null;
  header: CoaField[];
}

export interface ReadyLine {
  order_id: number;
  order_number: string;
  order_date: string;
  customer_name: string;
  order_line: number;
  /** The catalogue row, where the line names one — null on a custom line. */
  product_id: number | null;
  product_name: string | null;
  description: string;
  color: string;
  /**
   * The live jobs that made it. Never empty: output implies a live job.
   *
   * `unlotted` is output not yet in a batch, which is what decides whether the
   * Quality queue can offer *Certify* on the row — see `ReadyJob` on the
   * server. Zero means the next act is on the job itself.
   */
  jobs: { id: number; number: string; status: string; unlotted: number }[];
  /** `products.made_here = 0`: bought in rather than made here. */
  bought_in: boolean;
  /**
   * What the `made` figure actually is — made on the floor, received against
   * a purchase raised for the line, or ordered where a traded line has no
   * purchase at all and so nothing to wait for.
   */
  supply_source: 'made' | 'received' | 'ordered';
  /** The purchase raised for this line, with its dates, where there is one. */
  buy: {
    placed: string | null;
    expected: string | null;
    received: string | null;
    ordered_pcs: number;
    received_pcs: number;
    complete: boolean;
    orders: { po_id: number; number: string; status: string; supplier_name: string; expected_date: string }[];
  } | null;
  /** All in pieces. */
  ordered: number;
  made: number;
  sent: number;
  /** Released by the sales desk and loadable now. */
  ready: number;
  /** Made, and waiting on the desk. A line can carry both at once. */
  awaiting: number;
  /** Cumulative pieces the desk has cleared on this line. */
  approved: number;
  approved_by_name: string;
  approved_at: string;
  /** What the desk said when it released — notably that money was overridden. */
  approved_note: string;
  /** Whose order it is — `orders.spoc`, one of the six desk names. */
  spoc: string;
  /** The order's own flag, never the customer's — what the export filter reads. */
  is_export: number;
  /**
   * The commercial invoices billing **this line**, by the chain's index rule.
   * Ordinarily empty: a certificate is wanted before dispatch, so a line with
   * no invoice yet is the normal case rather than a gap.
   */
  invoices: { id: number; number: string }[];
  /** Whether this login may release it. The server's answer, not a copy. */
  may_approve: boolean;
  held: string | null;
  /** The QC gate's sentence alone, where that is what holds the line. */
  qc_hold: string | null;
  /**
   * The money gate's own sentence where the order's terms are not yet met — a
   * warning the desk answers by releasing, never a hold.
   */
  advance_due: string | null;
}

export interface Despatch {
  id: number;
  order_id: number;
  location_id: number | null;
  date: string;
  destination: string;
  transporter_id: number | null;
  cn_no: string;
  vehicle_no: string;
  /** The delivery challan's own number, claimed when the trip is recorded.
   *  Blank on a trip recorded before the challan existed. */
  challan_no?: string;
  tentative_delivery: string;
  freight_terms: string;
  /**
   * The sea leg. Blank on a domestic lorry, which states `cn_no` and
   * `vehicle_no` instead; an export container states these and usually not
   * those. `etd`/`eta` are real dates, unlike `tentative_delivery`.
   */
  bl_no: string;
  container_no: string;
  etd: string;
  eta: string;
  /** '' (not sent) | 'sent' | 'received', and how it travelled. */
  docs_status: string;
  docs_method: string;
  docs_date: string;
  /**
   * The shipping line, picked rather than derived (a container prefix names
   * the owner of the box, not the line carrying it), and a link pasted for
   * this trip where no carrier's own page can answer — a forwarder's house
   * bill, an air waybill. Both blank on a domestic lorry.
   */
  carrier: string;
  tracking_url: string;
  /** Nullable: goods can leave before the invoice is raised. */
  invoice_id: number | null;
  notes: string;
  order_number?: string; customer_id?: number; customer_name?: string;
  /** Which book the order behind this trip is on — the register offers *Raise
   *  invoice* on an export trip alone, a domestic sale being invoiced in Tally. */
  is_export?: number;
  location_name?: string | null; transporter_name?: string | null;
  invoice_number?: string | null; created_by_name?: string | null;
  /**
   * What went on the lorry, summed by the server (2026-10-16). The register
   * used to add these up over `items` and the export wrote its own copy of
   * the same two sums; one column serves the cell, the figure over the table
   * and the column filter, which is what keeps the three from disagreeing.
   */
  pieces?: number; boxes?: number;
  items?: DespatchItem[];
  /** Which identified lots went — read back on every despatch. */
  batches?: DespatchBatch[];
  /**
   * What to save. Sent separately from `batches` because the two are different
   * things: one is the resolved rows, the other the caller's choice — and a
   * PUT that omits this leaves the lots on file alone, the rule `items`
   * follows.
   */
  batch_ids?: number[];
}

/* ---------------- The order book, per line ---------------- */

/** All derived from what has been made, sent and billed — never typed. */
export type LineState = 'not_scheduled' | 'scheduled' | 'partially_dispatched' | 'fully_dispatched';

export interface OrderLine {
  order_id: number; order_number: string; date: string; promised_date: string; revised_date: string;
  /**
   * When the floor starts and finishes this line, from the jobs raised against
   * it (2026-09-25) — the **dates that stand**, the revised one where a job
   * carries it and the planned one otherwise, taken as the earliest start and
   * the latest finish across the line's live jobs. Null where the line has no
   * job, or no job of it states a date. `planned_*` is the same read from the
   * plan alone, so a revision can say what it replaced instead of quietly
   * standing in for it.
   */
  job_start: string | null; job_end: string | null;
  planned_start: string | null; planned_end: string | null;
  /**
   * And where those two came from (2026-12-08): the floor's jobs, or the
   * purchase bought for the line. A traded line raises no job, so before this
   * it read null in both with no box anywhere to type one into.
   */
  date_source?: 'jobs' | 'buy' | 'none';
  buy_placed?: string | null;
  buy_expected?: string | null;
  buy_received?: string | null;
  customer_id: number; customer_name: string; company_name: string | null;
  /** Who booked the order. Null on one whose author has since been removed. */
  created_by_name: string | null;
  /** Who is handling it — the order's *Handled by (SPOC)*, which is what
   *  the book's own column shows (2026-09-24). */
  spoc: string;
  is_export: number; order_status: string; currency: string;
  /** Where the goods discharge, from the order. Blank on a domestic one. */
  port_of_discharge: string;
  order_line: number;
  product_id: number | null;
  description: string; code: string; color: string; unit: string;
  /** The catalogue product's own name; null on a custom line naming none. */
  product_name: string | null;
  ordered: number; amount: number;
  /**
   * The rate, in the basis `unit` names — so 1.20 on a `per 1000` line is
   * ₹1.20 per thousand pieces. Any reader must print the basis with it.
   */
  unit_price: number;
  made: number; sent: number; billed: number;
  state: LineState;
  /**
   * Finished goods on the shelf for this line's product, across every plant —
   * the same figure on every line of that product. `null` on a custom line;
   * absent for a caller without `fg`.
   */
  in_stock?: number | null;
}

/** The same lines folded up: how much of this product is on order altogether. */
export interface ProductDemand {
  key: string;
  product_id: number | null;
  description: string; code: string; color: string; unit: string;
  ordered: number; made: number; shipped: number; to_ship: number;
  orders: number;
  next_due: string;
  /** On the shelf for this product; `null` for a custom line, absent without `fg`. */
  in_stock?: number | null;
}

/** Physically sent per order line — the counterpart to the invoiced figure. */
export interface LineDespatch {
  qty: number;
  packs: number;
  trips: number;
}

export interface ImportField { key: string; label: string; required: boolean; scope?: 'order' | 'line' }

export interface ImportPreviewRow {
  row: number;
  product: Omit<Product, 'id' | 'image'>;
  action: 'create' | 'update' | 'skip';
  note?: string;
  existingId?: number;
}

export interface ImportPreview {
  sheetNames: string[];
  sheet: string;
  headerRow: number;
  headers: string[];
  mapping: Record<string, number>;
  rows: ImportPreviewRow[];
  summary: { create: number; update: number; skip: number; total: number };
}

/** One order line as the importer would book it, before anything is written. */
export interface OrderImportLine {
  row: number;
  product_id: number | null;
  description: string;
  code: string;
  color: string;
  hsn_code: string;
  unit: string;
  qty: number | null;
  unit_price: number;
  tax_pct: number;
  packs: number | null;
  pcs_per_pack: number | null;
  total_pcs: number | null;
  supplier: string;
  scheduled_date: string;
  note?: string;
}

export interface OrderImportOrder {
  number: string;
  rows: number[];
  customer_text: string;
  customer_id: number | null;
  customer_name: string;
  date: string;
  po_number: string;
  po_date: string;
  promised_date: string;
  revised_date: string;
  payment_terms: string;
  inco_terms: string;
  destination: string;
  spoc: string;
  order_through: string;
  remarks: string;
  currency: string;
  is_export: number;
  tax_type: 'none' | 'igst';
  status_text: string;
  status_action: OrderImportStatusAction;
  import_status: '' | 'completed' | 'cancelled';
  lines: OrderImportLine[];
  dropped: { row: number; note: string }[];
  action: 'create' | 'skip';
  note?: string;
  existingId?: number;
  total: number;
}

/** One customer as the importer would add it, before anything is written. */
export interface CustomerImportRow {
  row: number;
  customer: {
    name: string; contact_person: string; email: string; phone: string;
    address: string; city: string; country: string; gstin: string; currency: string;
    consignee: string; notify_party: string; notify_party_2: string; notes: string;
    is_export: number;
  };
  action: 'create' | 'update' | 'skip';
  note?: string;
  existingId?: number;
  nearName?: string;
}

export interface CustomerImportPreview {
  sheetNames: string[];
  sheet: string;
  headerRow: number;
  headers: string[];
  mapping: Record<string, number>;
  rows: CustomerImportRow[];
  summary: { create: number; update: number; skip: number; near: number; total: number };
}

export type OrderImportStatusAction = 'open' | 'completed' | 'cancelled' | 'skip';

export interface OrderImportPreview {
  sheetNames: string[];
  sheet: string;
  headerRow: number;
  headers: string[];
  mapping: Record<string, number>;
  orders: OrderImportOrder[];
  statuses: { text: string; count: number; action: OrderImportStatusAction }[];
  summary: { create: number; skip: number; lines: number; rows: number };
}

export interface LineItem {
  id?: number; product_id?: number | null; description: string; hsn_code?: string;
  qty: number | null; unit: string; unit_price: number; tax_pct?: number; amount?: number;
  color?: string; packs?: number | null; pcs_per_pack?: number | null; total_pcs?: number | null;
  /** Boxes that fill each container size. Copied from the catalogue when a
   *  product is picked, then owned by the document; printed on export quotations. */
  qty_20ft?: number | null; qty_40ft?: number | null;
  custom1?: string; custom2?: string; custom3?: string;
  /** Optional photo as a base64 data URL. Stored on every document type so it
   *  survives the carry-forward chain, but only printed on the quotation. */
  image?: string;
  /** Order lines carry these too; harmless elsewhere. */
  code?: string; supplier?: string;
  /**
   * A charge rather than goods — freight, insurance, tooling, a testing fee.
   * It bills at its own price and stays out of every quantity total.
   */
  is_charge?: number;
  /**
   * Which **order line** this commercial invoice line bills (2026-12-29).
   *
   * An order shipped in two containers is invoiced once per consignment, so an
   * invoice carries only some of the order's lines and its own positions are no
   * longer the order's. Stated by the dispatch prefill; null everywhere else,
   * which the server reads as "my own position", so nothing already raised
   * moves. Harmless on the other document types, like `code` and `supplier`
   * above.
   */
  order_line?: number | null;
  /**
   * What this order line holds and what is already billed of it, in pieces —
   * sent by `prefill/from-despatch` for the form to show and **never stored**.
   * The server's `ci_overbilled` warning is what actually judges it; these are
   * so the person typing can see the figure before the strip tells them.
   */
  ordered_pcs?: number | null;
  already_billed?: number | null;
}

export type TaxType = 'none' | 'cgst_sgst' | 'igst';

export interface Quotation {
  id: number; number: string; revision: number; date: string;
  enquiry_id: number | null; customer_id: number; company_id?: number; currency: string;
  validity_date: string; payment_terms: string; delivery_terms: string;
  /** Printed on the quotation as the NOTES & TERMS bullets. */
  notes: string;
  /** The soonest open follow-up on this quotation, or null — the list's bell reads it. */
  next_followup?: string | null;
  /** Never printed — the team's own record. Saved through its own endpoint. */
  internal_notes?: string;
  freight: number; insurance: number; inco_terms: string; container_count: string; prepared_by: string;
  /**
   * The document's own discount, off the lines before tax (2026-11-16).
   * `discount_pct` and `discount_flat` are the two ways of typing it — a rule
   * or an amount, the amount winning where it is stated; `discount_amount` is
   * what `computeTotals` worked it out at, so it is read-only here like the
   * subtotal.
   */
  discount_pct: number; discount_flat: number; discount_amount: number;
  tax_type: TaxType; status: string; is_export: number;
  subtotal: number; tax_total: number; grand_total: number;
  superseded_by: number | null;
  customer_name?: string; customer_country?: string; company_name?: string;
  items?: LineItem[];
  revisions?: { id: number; revision: number; status: string; grand_total: number; date: string }[];
  approval_status: ApprovalStatus;
  approved_at?: string; approval_note?: string;
  approved_by_name?: string | null; created_by_name?: string | null;
  /**
   * The proforma raised from this quotation, when there is one. Its presence
   * is what makes the quotation read-only — delete that proforma to unlock it.
   */
  converted_pi_id?: number | null;
  converted_pi_number?: string | null;
  column_config?: ColumnConfig;
  /** What is still missing before approval — see `DocumentFinding`. */
  checks?: DocumentFinding[];
}

export type OrderStatus =
  | 'pending' | 'confirmed' | 'scheduled' | 'in_production'
  | 'ready' | 'partially_dispatched' | 'completed' | 'cancelled';

export interface OrderItem extends LineItem {
  code?: string;
  supplier?: string;
  scheduled_date?: string;
  dispatched_date?: string;
  /** Derived on the server from downstream invoices. */
  qty_dispatched?: number;
  qty_pending?: number;
  /** Derived from the work orders raised against this line. */
  production?: LineProduction;
  /** Derived from the despatch records — what physically left the plant. */
  despatched?: LineDespatch;
}

export interface Order {
  id: number; number: string; date: string;
  quotation_id: number | null; customer_id: number; company_id?: number; is_export: number;
  order_through: string; spoc: string; po_number: string; po_date: string;
  currency: string; tax_type: TaxType; payment_terms: string;
  freight: number; insurance: number; inco_terms: string; container_count: string;
  /**
   * The document's own discount, off the lines before tax (2026-11-16).
   * `discount_pct` and `discount_flat` are the two ways of typing it — a rule
   * or an amount, the amount winning where it is stated; `discount_amount` is
   * what `computeTotals` worked it out at, so it is read-only here like the
   * subtotal.
   */
  discount_pct: number; discount_flat: number; discount_amount: number;
  advance_due: number; advance_amount: number; advance_received_date: string;
  /**
   * What the proforma this order was booked from has actually taken in.
   * Derived on every read, never stored; absent until the order is saved.
   */
  /** What is still blank, from `documentChecks.ts` — listed on the form and the PDF's reason for refusing. */
  checks?: DocumentFinding[];
  advance?: {
    pi_id: number | null;
    pi_number: string;
    amount_received: number;
    last_date: string;
    currency_mismatch: { currency: string; amount: number }[];
    /** The currency the figure is counted in: the proforma's, else the order's. */
    currency?: string;
    /**
     * The rows behind the figure — **absent, not empty**, for a caller without
     * `payment`, so the card is drawn only when the server sent them.
     */
    payments?: Payment[];
  };
  /**
   * What the order's terms require before its goods may leave, against what has
   * arrived. `basis` says which figure it is: the advance the terms ask for up
   * front, the **whole order value** where they also settle the balance before
   * dispatch, or `none` where they name no figure at all — which is what the
   * dispatch gate reads as "nothing to wait for".
   */
  pre_dispatch_due?: {
    due: number; received: number; outstanding: number;
    currency: string; terms: string; basis: 'none' | 'advance' | 'full';
  };
  destination: string; transport: string; freight_terms: string;
  /** Export only: where the goods discharge. Named as on the proforma. */
  port_of_discharge: string;
  promised_date: string; scheduled_date: string; revised_date: string; actual_production_date: string;
  /** Material issued against this order's jobs, at moving average. GET /:id only. */
  material_cost?: number;
  costing?: OrderCosting;
  status: OrderStatus; remarks: string; notes: string;
  subtotal: number; tax_total: number; grand_total: number;
  customer_name?: string; quotation_number?: string; company_name?: string; created_by_name?: string | null;
  column_config?: ColumnConfig;
  items?: OrderItem[];
  dispatched_value?: number; pending_value?: number;
  /**
   * When this order is due: its revised date, else its promised one, else the
   * latest finish across its own live jobs. Derived on the server (`ORDER_DUE`)
   * because the order form has offered neither column since 2026-09-25 and
   * five other readers answer from the same expression. Null where nothing
   * anywhere states a date.
   */
  due_date?: string | null;
  /** 1 where `due_date` came from the jobs — the floor's plan, not a promise. */
  due_from_jobs?: number;
  fully_dispatched?: boolean; any_dispatched?: boolean;
  /**
   * The lots made against this order, for the dispatch form's picker.
   * **Absent, not empty, for a caller who may not read them** — the server
   * decides against the access table, so the client renders what it was handed
   * rather than keeping a second copy of the policy.
   */
  batches?: OrderBatch[];
  proformas?: { id: number; number: string; date: string; status: string; grand_total: number }[];
  /**
   * What `GET /orders/:id/proforma-options` answers: the proforma already
   * attached, and this customer's proformas that are free to be. Asked only
   * when somebody opens the picker — which proforma *could* be attached is not
   * a question anybody has while reading an order.
   */
  invoices?: { id: number; number: string; date: string; status: string; grand_total: number }[];
}

export interface Payment {
  id: number; pi_id: number | null; invoice_id: number | null; customer_id: number | null;
  /** An advance banked against the sales order, where there is no proforma. */
  order_id?: number | null;
  date: string; amount: number; currency: string; method: string; reference: string; notes: string;
  /** On an invoice, the slice of this payment credited here — a PI advance is shared across shipments. */
  applied_amount?: number;
}

/**
 * A payment as the register lists it: the record, plus the document it was
 * banked against and whether its currency agrees with that document's.
 */
export interface PaymentRow extends Payment {
  customer_name: string | null;
  against_number: string | null;
  against_type: 'invoice' | 'proforma' | 'order' | '';
  doc_currency: string | null;
  /** 1 when the money is credited to nothing — see `receivables.ts`. */
  mismatched: number;
}

/** The register's figures, over the whole filtered set rather than the page. */
export interface PaymentRegisterSummary {
  payments: number;
  /** Never a single total: money only adds up within one currency. */
  by_currency: { currency: string; count: number; amount: number }[];
  mismatched: number;
}

/** Raw material required by start date (`GET /api/stock/schedule`). */
/**
 * The order book folded whichever way was asked for
 * (`GET /api/orders/lines/pivot`).
 *
 * Deliberately not `ReportPivot` beside it: that one's row is a customer and
 * a SPOC by name, which is exactly what this is not — a row here is one raw
 * value per dimension in force, and the screen labels them.
 */
export interface PivotDimension {
  key: string;
  label: string;
  /** The sheet's own query key a cell links through; `''` where it cannot. */
  param: string;
  kind: 'values' | 'plain' | 'month' | 'date';
}
export interface PivotMeasure { key: string; label: string; money: boolean }
export interface OrderPivotRow {
  keys: string[];
  cells: Record<string, number>;
  counts: Record<string, number>;
  total: number;
  count: number;
}
export interface OrderPivotGrid {
  /** `''` unless the measure is money, which is drawn once per currency. */
  currency: string;
  rows: OrderPivotRow[];
  /** The grand-total row. */
  cells: Record<string, number>;
  total: number;
  count: number;
}
export interface OrderPivot {
  rows: string[];
  column: string;
  measure: string;
  money: boolean;
  columns: string[];
  /** Column values folded into the `Other` column; 0 when none were. */
  folded: number;
  grids: OrderPivotGrid[];
  lines: number;
  /** The vocabulary, sent with the answer so the pickers hold no second copy. */
  dimensions: PivotDimension[];
  measures: PivotMeasure[];
}

/** The Reports page's pivots (`services/reports.ts`): rows are customer × SPOC × currency. */
export interface ReportPivotRow {
  customer_id: number; customer_name: string; spoc: string; currency: string;
  cells: Record<string, number>; counts: Record<string, number>; total: number; count: number;
}
export interface ReportPivotTotals { currency: string; cells: Record<string, number>; total: number; count: number }
export interface ReportPivot { columns: string[]; rows: ReportPivotRow[]; totals: ReportPivotTotals[] }
export interface DispatchReport extends ReportPivot { from: string; to: string }

/**
 * One booked order on *Yet to be scheduled* that can actually be given a date
 * (2026-12-28). A **subset** of the *Confirmed – not scheduled* column: a
 * proforma not yet booked has no order and so no job to date, which is why
 * the card says how many of the figure it covers.
 */
export interface UnscheduledOrder {
  order_id: number; number: string; date: string;
  customer_id: number; customer_name: string; spoc: string; currency: string;
  total: number; lines: number;
  /** Every job on the order, so the row can tell "none" from "all finished". */
  jobs_total: number;
  /** The ones a schedule press would actually date. */
  jobs_plannable: number;
}
/**
 * `orders` is **optional** — the rule the dashboard's own keys follow, so a
 * client ahead of its server reads as none rather than throwing.
 */
export interface UnscheduledReport extends ReportPivot { orders?: UnscheduledOrder[] }

export interface ScheduledOrder extends UnscheduledOrder {
  /** The date this sheet has it under. */
  planned: string;
  /** Which fact answered: the order's own column, or the floor's plan. */
  date_source: 'revised' | 'scheduled' | 'promised' | 'jobs';
}

export interface PlannedReport extends ReportPivot { orders?: ScheduledOrder[] }

export type DueColour = 'red' | 'yellow' | 'green';
export interface DueInvoice {
  id: number; number: string; date: string;
  /** Whose it is — on the row rather than over a block of them, since 2026-12-04. */
  customer_id: number; customer_name: string; currency: string;
  grand_total: number; balance_due: number;
  /** The invoice's Prepared By — the sheet's SPOC column, a fact per invoice. */
  spoc: string;
  /** The proforma behind it — what the buyer ordered against. Blank where the record names none. */
  pi_number: string;
  /** Banked against it: money paid directly plus the advance this invoice absorbed. */
  collected: number;
  /** Credited back by a credit note — not collected, and the term that makes Bill - Collected - this = Balance. */
  credited: number;
  /** The latest ETA among the trips billed under it. Blank where none states one. */
  eta: string;
  due_date: string; due_on_arrival: boolean; days_to_due: number | null; colour: DueColour | null;
}
export interface DueReport {
  today: string; window_days: number; until: string;
  /** One row per invoice, customer-wise — a buyer's rows adjacent, undated last. */
  rows: DueInvoice[];
  /** How many of those have no due date at all. */
  undated_count: number;
}

/**
 * Who orders repeatedly, and who has stopped (2026-12-11). Exclusive bands,
 * so a customer reads once under one word; the two cumulative figures the
 * client asked for are the strip's.
 */
export type ActivityBand = 'active' | 'quiet' | 'dormant' | 'never';
/** Money only adds up within one currency, so the cell lists rather than sums. */
export interface CustomerValue { currency: string; amount: number }
export interface CustomerActivityRow {
  id: number;
  name: string;
  city: string;
  country: string;
  /** 0 for a customer taken out of use — off the sheet unless asked for. */
  active: number;
  owner_name: string;
  /** Over the same set as both dates: dated, and not cancelled. */
  orders: number;
  /** `''` where there is no dated order on record. */
  first_order: string;
  last_order: string;
  /** Whole calendar months; **null** when there is no dated order. */
  months_since: number | null;
  status: ActivityBand;
  value: CustomerValue[];
}
export interface CustomerActivity {
  today: string;
  quiet_months: number;
  dormant_months: number;
  rows: CustomerActivityRow[];
  /** Cumulative — *no order in 3 months* is quiet + dormant, measured with the Status filter left out. */
  quiet_count: number;
  dormant_count: number;
  /** Counted whether or not they are on the sheet, so the tick can offer a figure. */
  never_count: number;
  currencies: string[];
}

/**
 * How fast a product is made, and where that figure came from — the screen
 * says which, so a measurement over two days can be disagreed with.
 */
/** What the shift book says about a product, and what it was taken over. */
export interface MeasuredRate {
  /** The median of the days booked — see `services/outputRate.ts`. */
  pcs_per_day: number;
  /** Their plain average. Far above the median means one bulk entry. */
  mean_per_day: number;
  best_day: number;
  days: number;
  last_run: string;
}

export interface OutputRate {
  product_id: number;
  pcs_per_day: number;
  source: 'measured' | 'stated';
  days: number;
  last_run: string;
  /** On a measured rate, the two figures the median was taken over. */
  mean_per_day?: number;
  best_day?: number;
  /** What the shift book said, where a typed figure is overriding it. */
  measured?: MeasuredRate;
}

/** A job as the production planner would date it. Nothing is written yet. */
export interface PlannedJob {
  id: number;
  number: string;
  product_id: number | null;
  customer_name: string;
  item: string;
  order_id: number;
  order_number: string;
  /** Pieces still to make, which is what the days are computed from. */
  pieces: number;
  /** When the customer needs it, or null where nothing on file says. */
  due: string | null;
  /** Where that date came from — a promise, the floor's own plan, or nothing. */
  due_source: 'order' | 'line' | 'jobs' | 'none';
  rate: OutputRate | null;
  days: number | null;
  planned_start: string;
  planned_end: string;
  /** The plan finishes after the customer's own date. */
  late: boolean;
  /** By how many days; 0 where it is not late. */
  late_days: number;
  /** Why it could not be dated; null means it was. */
  blocked: 'no-rate' | 'nothing-left' | null;
  /**
   * The job's four date columns as it holds them now, so the screen can route
   * each computed date into the column the server's own guard allows — for a
   * job that is **not on the page**, which since the queue became the plant's
   * rather than the page's is most of them.
   */
  current: { planned_start: string; planned_end: string; revised_start: string; revised_end: string };
}

/** What the whole plan comes to, folded by the server over the same rows. */
export interface PlanSummary {
  jobs: number;
  blocked: number;
  late: number;
  undated: number;
  pieces: number;
  days: number;
  from: string;
  to: string;
}

/** How a queue opens. @see services/jobPlan.ts */
export type PlanSortKey = 'due' | 'shortest' | 'longest' | 'order';

export interface PlanPreview {
  start: string;
  jobs: PlannedJob[];
  summary: PlanSummary;
  /** Jobs the plant runs at once — what this plan was laid across. */
  lanes: number;
  /** What the shift book says about that, so a typed figure can be judged. */
  lanes_measured: { lanes: number; mean: number; busiest: number; days: number };
  /** The latest finish already on the floor, and how many jobs are on it. */
  committed_to: string;
  committed_jobs: number;
}

/**
 * The queue to plan, over the whole filtered list rather than the page —
 * jobs nobody has dated, and jobs that carry a plan and have not started.
 */
export interface PlanQueue { undated: number[]; dated: number[] }

/** One proforma a sales order could be attached to — see `ProformaLink`. */
export interface ProformaOption {
  id: number; number: string; date: string; status: string;
  currency: string; grand_total: number; is_export: number;
}

/** What `GET /orders/:id/proforma-options` answers. */
export interface ProformaOptions {
  attached: { kind: string; id: number; number: string } | null;
  options: ProformaOption[];
}

export interface MaterialSchedule {
  dates: string[];
  rows: {
    material_id: number; material_name: string; unit: string; total: number;
    by_date: Record<string, number>; unscheduled: number;
    jobs: {
      work_order_id: number; number: string; product_name: string | null; customer_name: string;
      order_id: number; order_number: string; day: string; qty: number; pieces: number;
    }[];
  }[];
  uncosted: { id: number; number: string; description: string }[];
  has_unscheduled: boolean;
}

/**
 * A shipping line, as `GET /api/despatches/carriers` names it — the server's
 * own vocabulary (`services/carriers.ts`), fetched rather than copied, so the
 * picker can never offer a code the link builder does not know.
 */
export interface Carrier {
  code: string;
  name: string;
  /** Container prefixes this line owns, which is what the form suggests from. */
  prefixes: string[];
}

/**
 * Where to track one shipment online, worked out on the server so the tracker,
 * the register and the download cannot point at different pages.
 */
export interface Tracking {
  href: string;
  /** The line's name, or *Tracking* for a link somebody pasted. */
  label: string;
  /** The reference to paste, where the link is not a deep one. Blank otherwise. */
  ref: string;
  typed: boolean;
}

/** One trip billed under an invoice, as the invoice tracker shows it. */
export interface TrackerShipment {
  despatch_id: number;
  /** False when found through the order behind the invoice and naming no invoice yet. */
  linked: boolean;
  bl_no: string; container_no: string; etd: string; eta: string;
  docs_status: string; docs_method: string; docs_date: string;
  /** The shipping line's code; `''` when nobody has said which. */
  carrier: string;
  /** A link pasted for this trip — a forwarder's portal, an airline. Wins over the list's. */
  tracking_url: string;
  /** `null` when the record cannot say whose site to open. */
  tracking: Tracking | null;
}

/**
 * One row of the invoice tracker (`GET /api/payments/tracker`): the export
 * desk's own sheet, one line per commercial invoice. Money is
 * `invoiceReceivable`'s; the sea leg is the despatch register's; the status
 * is derived from the balance. `shipments` is absent, not empty, for a caller
 * without `dispatch`.
 */
export interface TrackerRow {
  id: number; number: string; date: string;
  customer_id: number; customer_name: string;
  currency: string; is_export: number; grand_total: number;
  advance_applied: number; amount_received: number; credited: number; balance_due: number;
  due_date: string;
  /** `due_date` is the ETA standing in for a date nobody typed. */
  due_on_arrival: boolean;
  status: 'pending' | 'completed';
  /**
   * Who chases it — `commercial_invoices.prepared_by`, which reads SPOC on
   * screen. A fact about the **invoice**, not the customer: one buyer's two
   * invoices can be two people's to chase.
   */
  spoc: string;
  shipments?: TrackerShipment[];
}

export interface TrackerSummary {
  invoices: number; pending: number; completed: number;
  by_currency: { currency: string; invoiced: number; balance: number }[];
  /**
   * The currencies the book holds under every filter **but** the currency one,
   * so picking one does not narrow the choice to itself. Optional for a server
   * not yet redeployed, which then simply draws no picker.
   */
  currencies?: string[];
}

export interface Proforma {
  id: number; number: string; date: string; quotation_id: number | null; customer_id: number; company_id?: number;
  /** The order this proforma belongs to — set either way round, whichever was raised first. */
  order_id?: number | null; order_number?: string | null;
  consignee: string; ship_to_name: string; ship_to_gstin: string;
  notify_party: string; currency: string; freight: number; insurance: number;
  /**
   * The document's own discount, off the lines before tax (2026-11-16).
   * `discount_pct` and `discount_flat` are the two ways of typing it — a rule
   * or an amount, the amount winning where it is stated; `discount_amount` is
   * what `computeTotals` worked it out at, so it is read-only here like the
   * subtotal.
   */
  discount_pct: number; discount_flat: number; discount_amount: number;
  lead_time: string; bank_account: string; inco_terms: string; payment_terms: string;
  delivery_terms: string; validity_date: string; is_export: number;
  country_of_origin: string; port_of_loading: string; port_of_discharge: string;
  final_destination: string; container_count: string; partial_shipment: string;
  po_number: string; po_date: string;
  notify_party_2: string; method_of_despatch: string; quantity_tolerance: string;
  hs_code: string; prepared_by: string;
  remarks: string; tax_type: TaxType; status: string;
  subtotal: number; tax_total: number; grand_total: number;
  customer_name?: string; quotation_number?: string; company_name?: string;
  items?: LineItem[];
  payments?: Payment[];
  amount_received?: number;
  /** Never printed — the team's own record. Quotations have had one all along. */
  /** The soonest open follow-up on this proforma, or null — the list's bell reads it. */
  next_followup?: string | null;
  internal_notes?: string;
  // Both come off the list query. Optional so a server that has not been
  // redeployed yet yields "—" rather than NaN, the way the dashboard's
  // factory counts are typed.
  advance_received?: number;
  currency_mismatch_count?: number;
  approval_status: ApprovalStatus;
  approved_at?: string; approval_note?: string;
  approved_by_name?: string | null; created_by_name?: string | null;
  column_config?: ColumnConfig;
  /** What is still missing before approval — see `DocumentFinding`. */
  checks?: DocumentFinding[];
}

/** One trip that was billed under an invoice, as its page reports it. */
export interface InvoiceDespatch {
  id: number; date: string; destination: string;
  cn_no: string; vehicle_no: string;
  bl_no: string; container_no: string; etd: string; eta: string;
  docs_status: string; docs_method: string;
  order_id: number; order_number: string;
  location_name: string | null; transporter_name: string | null;
  pieces: number; boxes: number;
}

export interface Invoice {
  id: number; number: string; date: string; pi_id: number | null; customer_id: number; company_id?: number;
  consignee: string; ship_to_name: string; ship_to_gstin: string;
  notify_party: string; currency: string; freight: number; insurance: number;
  /**
   * The document's own discount, off the lines before tax (2026-11-16).
   * `discount_pct` and `discount_flat` are the two ways of typing it — a rule
   * or an amount, the amount winning where it is stated; `discount_amount` is
   * what `computeTotals` worked it out at, so it is read-only here like the
   * subtotal.
   */
  discount_pct: number; discount_flat: number; discount_amount: number;
  shipping_details: string; bank_account: string; inco_terms: string; payment_terms: string;
  is_export: number; country_of_origin: string; port_of_loading: string; port_of_discharge: string;
  final_destination: string;
  notify_party_2: string; method_of_despatch: string; lot_no: string; prepared_by: string;
  /** This consignment's own LUT/ARN; falls back to the company default. */
  arn_ref?: string;
  /**
   * What the buyer ordered against, typed on this document (2026-12-30). Both
   * optional; blank, each falls back to the linked proforma, which is what
   * the invoice printed before them.
   */
  pi_ref?: string;
  po_ref?: string;
  /** The linked proforma's own buyer PO — the derived answer `po_ref` departs from. */
  pi_po_number?: string | null;
  /**
   * The Certificates of Analysis covering the goods this invoice bills
   * (2026-12-30). **Absent, not empty**, for a caller without `qc`, so the
   * page draws no button at all rather than one that could only answer 404 —
   * the rule `despatches` beside it follows for its own cell.
   */
  coas?: { batch_id: number; coa_no: string; coa_date: string; source: 'shipped' | 'billed' | 'arrival' }[];
  /** Typed due date; blank means the shipment's ETA stands in (the tracker's rule). */
  due_date?: string;
  remarks: string; tax_type: TaxType; status: string;
  subtotal: number; tax_total: number; grand_total: number;
  customer_name?: string; pi_number?: string; company_name?: string;
  items?: LineItem[];
  /**
   * Quantity variance against the source proforma, matched **by line position**
   * like everything else in the chain. `pi_description` is the proforma's
   * wording at that same position — when it differs from `description`, the
   * two lines may not be the same thing and the pairing is worth a look.
   */
  variance?: {
    description: string; pi_description?: string;
    pi_qty: number; invoice_qty: number; variance_pct: number;
  }[];
  payments?: Payment[];
  amount_received?: number;
  balance_due?: number;
  /**
   * How much of `amount_received` came from the advance on the source proforma
   * — see `services/receivables.ts`, which allocates one advance across the
   * invoices raised from that PI.
   */
  advance_applied?: number;
  /**
   * What approved credit notes have taken off this bill. Not money received
   * and deliberately reported beside it rather than inside it — only
   * `balance_due` nets the two. See `services/receivables.ts`.
   */
  credited?: number;
  /** Every credit note raised against this invoice, whatever its approval. */
  credit_notes?: CreditNoteSummary[];
  /**
   * Money recorded against this invoice or its proforma in a currency it is not
   * billed in, so credited to nothing. Optional: a server that has not been
   * redeployed yet simply omits it.
   */
  currency_mismatch?: { currency: string; amount: number }[];
  approval_status: ApprovalStatus;
  approved_at?: string; approval_note?: string;
  approved_by_name?: string | null; created_by_name?: string | null;
  column_config?: ColumnConfig;
  /**
   * The packing lists, created and kept in sync with this invoice — **one per
   * container** since 2026-12-01, where there was exactly one until then.
   * Ordered as the containers were added, which is the order their numbers
   * were drawn in.
   */
  packing_lists?: PackingList[];
  /** What is still missing before approval — see `DocumentFinding`. */
  checks?: DocumentFinding[];
  /**
   * The trips billed under this invoice, newest last. **Absent — not empty —
   * for a caller who may not read despatches**, which is how Sales (`invoice:
   * view`, `dispatch: none`) sees an invoice without the despatch register
   * arriving with it. Render the card only when the key is present.
   */
  despatches?: InvoiceDespatch[];
}

/** One product at one plant on the finished-goods ledger. Every column but `adjusted` is derived. */
export interface FgRow {
  product_id: number; product_name: string; color: string;
  location_id: number | null; location_name: string | null;
  made: number;
  /**
   * Made and not yet committed to a customer (2026-12-15) — a daily production
   * lot's good quantity less what its allocations gave out. Beside `made`, not
   * inside it: an allocation *is* a shift entry, so it is already counted
   * there and what is left is counted here, once.
   */
  unallocated: number;
  /** Bought in and received against a purchase naming this product (2026-12-08). */
  bought: number;
  dispatched: number; returned: number; adjusted: number; on_hand: number;
}
export interface FgReport {
  rows: FgRow[];
  /** Pieces on lines naming no product, which the ledger cannot place. Reported, not dropped. */
  unplaced: { dispatched: number; returned: number };
}
/** A count or an opening balance — the one thing the ledger stores. Signed. */
export interface FgAdjustment {
  id: number; product_id: number; location_id: number | null; date: string; qty: number;
  reason: string; notes: string;
  product_name: string; location_name: string | null; created_by_name: string | null;
}

/** A credit note as the invoice page lists it. */
export interface CreditNoteSummary {
  id: number; number: string; date: string; kind: CreditKind; reason: string;
  grand_total: number; approval_status: ApprovalStatus;
}

/**
 * Why there is a credit. A **return** means goods came back and its quantities
 * come off what the order line counts as dispatched; an **adjustment** is
 * money alone and touches nothing physical.
 */
export type CreditKind = 'return' | 'adjustment';

/** One of the invoice's lines, with how much of it is still open to credit. */
export interface CreditableLine {
  sort_order: number; description: string; qty: number | null; unit: string;
  is_charge: number; already_credited: number;
}

/**
 * The credit note: the invoice being partly taken back. Currency, tax type,
 * export flag, customer and company are all copied from that invoice on the
 * server and are read-only here.
 */
export interface CreditNote {
  id: number; number: string; date: string; invoice_id: number; customer_id: number; company_id?: number;
  kind: CreditKind; reason: string; notes: string; prepared_by: string;
  /** Where returned goods arrived, for the finished-goods ledger. Null on an adjustment. */
  location_id?: number | null; location_name?: string | null;
  currency: string; tax_type: TaxType; is_export: number;
  subtotal: number; tax_total: number; grand_total: number;
  approval_status: ApprovalStatus;
  approved_at?: string; approval_note?: string;
  approved_by_name?: string | null; created_by_name?: string | null;
  customer_name?: string; company_name?: string;
  invoice_number?: string; invoice_date?: string; invoice_total?: number;
  items?: LineItem[];
  column_config?: ColumnConfig;
  checks?: DocumentFinding[];
  invoice_lines?: CreditableLine[];
  /** The lots named as returned on this note. */
  batches?: DespatchBatch[];
  /**
   * The lots on the order behind the invoice, for the picker. **Absent, not
   * empty, for a caller without `qc`** — the order's own rule for its picker.
   */
  order_batches?: ReturnableBatch[];
}

export interface PackingListItem {
  id?: number; description: string; hsn_code?: string; qty: number | null; unit: string;
  /**
   * How much of this line is in **this container** — in whatever unit the
   * line's own Quantity column prints (pieces on a piece basis, kilos on a
   * weight one, boxes on a box one). `null` is silence, and the rule over it
   * is per list: a list where no row states one prints every line at the
   * invoice's own quantity, which is every list raised before 2026-12-01.
   * `server/src/services/packing.ts` is the authority.
   */
  packed_qty?: number | null;
  packages: string; dimensions: string; gross_weight: number; net_weight: number;
  custom1?: string; custom2?: string; custom3?: string;
}

export interface PackingList {
  id: number; number: string; date: string; invoice_id: number | null; customer_id: number; company_id?: number;
  shipping_marks: string; lot_no: string; remarks: string;
  /** The container this list travelled in; mandatory on an export (2026-09-20). */
  container_no?: string;
  /** The Invoice Reference block as typed; blank prints the invoice's own number, date and P.I. */
  invoice_reference?: string;
  /** How it travelled, as the customs grid states it; blank prints the invoice's method of despatch. */
  shipment_type?: string;
  invoice?: Record<string, unknown>;
  customer_name?: string; invoice_number?: string;
  total_gross?: number; total_net?: number;
  items?: PackingListItem[];
  column_config?: ColumnConfig;
  created_by_name?: string | null;
}

export interface Followup {
  id: number; doc_type: string; doc_id: number | null; customer_id: number | null;
  due_date: string; note: string; done: number;
  customer_name?: string; doc_number?: string;
}

/**
 * One row of the QC register (`GET /api/work-orders/qc-checks`) — every
 * inspection recorded, newest first, with the job and customer it was taken
 * against. `passed` is derived from the readings and is **null when nothing
 * was measured**, which is not a pass.
 */
export interface QcCheckRow {
  id: number;
  work_order_id: number;
  work_order_number: string;
  date: string;
  shift: string;
  sample_size: number | null;
  inspector: string;
  notes: string;
  order_id: number;
  order_number: string;
  order_line: number;
  customer_id: number;
  customer_name: string;
  product_id: number | null;
  product_name: string | null;
  description: string;
  process_name: string | null;
  readings: number;
  measured: number;
  failed_count: number;
  passed: boolean | null;
}

/** The register's figures, measured over the whole filtered set, never a page. */
export interface QcRegisterSummary {
  checks: number;
  passed: number;
  failed: number;
  unmeasured: number;
}

/* ------------------------------------------------------------ the customer page */

/**
 * A money document as the customer page lists it.
 *
 * One type for all four, with the per-type extras optional, because they are
 * all rendered by one `DocRows` — four near-identical tables is how four
 * document lists come to disagree about how a date is formatted.
 */
export interface CustomerDocRow {
  id: number;
  number: string;
  date: string;
  status: string;
  currency: string;
  grand_total: number;
  /** Quotations only. */
  revision?: number;
  superseded?: boolean;
  /** Orders only — the customer's own reference. */
  po_number?: string;
  /** Commercial invoices only. */
  balance_due?: number;
}

/** What this customer owes, in one currency. Rows are never added across currencies. */
export interface CustomerMoneyRow {
  currency: string;
  invoiced: number;
  received: number;
  outstanding: number;
  overdue: number;
  advance_held: number;
}

export interface CustomerSection<T> {
  total: number;
  rows: T[];
}

/**
 * Everything about one customer.
 *
 * **Every section is optional, and an absent one means the caller's team may
 * not read it** — the server assembles the map against its own access table
 * rather than the client filtering by `useCan()`, so there is only ever one
 * copy of the policy.
 */
export interface CustomerSummary {
  money?: {
    rows: CustomerMoneyRow[];
    currency_mismatch: { currency: string; amount: number }[];
  };
  enquiries?: CustomerSection<{ id: number; date: string; status: string; notes: string }>;
  quotations?: CustomerSection<CustomerDocRow>;
  proformas?: CustomerSection<CustomerDocRow>;
  orders?: CustomerSection<CustomerDocRow>;
  invoices?: CustomerSection<CustomerDocRow>;
  followups?: CustomerSection<{ id: number; due_date: string; note: string; done: number; overdue: boolean }>;
  payments?: CustomerSection<{
    id: number; date: string; amount: number; currency: string;
    method: string; reference: string; against: string;
  }>;
  qc?: { products: { product_id: number; product_name: string; params: number }[] };
  /** The colours defined for this buyer — see `customer_colors`. */
  colours?: {
    rows: {
      id: number; name: string; shade_ref: string; active: number;
      components: number; products: number;
    }[];
  };
}

/**
 * One thing a document is missing before it can be approved.
 *
 * `block` refuses the approval; `warn` is shown and refuses nothing. The rule
 * table is `server/src/services/documentChecks.ts` — promoting a warning to a
 * block is a one-word change there, and this side needs no edit for it.
 */
export interface DocumentFinding {
  key: string;
  level: 'block' | 'warn';
  message: string;
  /**
   * A block **a Super Admin may approve past** — see `Rule.override` in
   * `services/documentChecks.ts`. Optional so a server not yet redeployed
   * reads as an ordinary block, which is the strict direction: the gate
   * refuses, and nothing on screen promises an override the server would not
   * honour.
   */
  override?: boolean;
}

/* ------------------------------------------------------------------ *
 * The sales book (Reports → Sales book)
 * ------------------------------------------------------------------ */

/**
 * One live line of the selling book: every sales order, plus the proformas
 * not yet booked and the quotations not yet converted (2026-10-16).
 *
 * `qty` is the **billing** quantity and `unit` its basis, so qty × unit_price
 * is the total — the pair the document's own arithmetic uses.
 */
export type BookDoc = 'order' | 'proforma' | 'quotation';

export interface BookLine {
  doc: BookDoc;
  doc_id: number;
  number: string;
  date: string;
  customer_id: number;
  customer_name: string;
  /** The destination the document states, else the customer's country. */
  country: string;
  /** Which of the two that was — blank when the record states neither. */
  country_from: 'destination' | 'customer' | '';
  product: string;
  description: string;
  color: string;
  qty: number | null;
  unit: string;
  unit_price: number;
  currency: string;
  amount: number;
}

export interface BookTotal { currency: string; amount: number; lines: number }

export interface BookGroup {
  key: string;
  label: string;
  counts: Record<BookDoc, number>;
  totals: BookTotal[];
  lines: BookLine[];
}

export interface BookReport {
  by: 'customer' | 'country';
  /** The document kinds this login may read — absent, not empty. */
  included: BookDoc[];
  groups: BookGroup[];
  totals: BookTotal[];
  unplaced: number;
}

/* ------------------------------------------------------------------ *
 * Price history (Reports → Price history)
 * ------------------------------------------------------------------ */

/**
 * One price, on one document, on one date (2026-10-17).
 *
 * `unit_price` is the rate exactly as the document holds it, in its own
 * basis; `per1000` is that rate per 1000 pieces, which is the only figure two
 * lines quoted on different bases may be compared on — and it is **null**,
 * never zero, on a basis with no piece count.
 */
export interface PricePoint {
  doc: BookDoc;
  doc_id: number;
  number: string;
  date: string;
  customer_id: number;
  customer_name: string;
  /** The document's own status, as that document's list prints it. */
  status: string;
  /** Still live — not cancelled, rejected, lapsed or superseded. */
  live: boolean;
  currency: string;
  color: string;
  /** Where these goods are going — the destination, else the buyer's country. */
  country: string;
  /** Which of the two answered, so one is never read as the other. */
  country_from: 'destination' | 'customer' | '';
  /**
   * Earlier stages of the same deal that said the same price, folded into
   * this row — empty unless a rate was carried forward unchanged.
   */
  also: { doc: BookDoc; number: string; date: string }[];
  /** The delivery basis the rate was quoted on; blank where none is stated. */
  inco_terms: string;
  qty: number | null;
  pieces: number | null;
  unit: string;
  unit_price: number;
  per1000: number | null;
  amount: number;
}

export interface PriceSeries {
  currency: string;
  /** Ascending by date — so `first` and `last` are facts, not a guess. */
  points: PricePoint[];
  first: number;
  last: number;
  min: number;
  max: number;
  change_pct: number | null;
}

export interface PriceHistory {
  product_id: number;
  product_name: string;
  series: PriceSeries[];
  /** Lines on a basis with no piece count — listed, never converted. */
  incomparable: PricePoint[];
  /** Every destination this product has been priced to, for the picker. */
  countries: string[];
  included: BookDoc[];
}

/**
 * One Certificate of Analysis, as the register lists it.
 *
 * A row is a **certificate, not a lot** — one number may cover several, which
 * is what Aglo's own paperwork does — so `lots` is how many it covers and
 * `batch_id` is any one of them, which is all the PDF route needs: the
 * document gathers its own group by number.
 */

/**
 * One extra cell on a certificate's header: what to call it, and what it says.
 *
 * Every other cell up there is derived from the record or is one of the three
 * somebody types. These answer a requirement nobody here invented — one buyer
 * wants their own order number on the page, the next a material code — so
 * they are typed per certificate and nothing can derive them.
 */
export type CoaExtra = { label: string; value: string };

/**
 * One cell of the certificate's header, as the server builds it — the same
 * list `buildCoaPdf` draws from, so the page and the paper cannot describe
 * different documents. See `services/coaHeader.ts`.
 */
export interface CoaField {
  key: string;
  label: string;
  /** Can somebody type over what the record says? */
  editable: boolean;
  /** Dropped from the certificate when it has nothing to say. */
  optional: boolean;
  /** Never ticked off: a certificate has to state its own number. */
  fixed?: boolean;
  span?: 2;
  hint?: string;
  placeholder?: string;
  /** What the record says, before anything typed over it. */
  derived: string;
  /** What somebody typed instead, or ''. */
  typed: string;
  /** What prints: the typed value where there is one, else the derived one. */
  value: string;
  /** Ticked off — not printed. */
  hidden: boolean;
}

/** Only the differences from the header the app works out for itself. */
export interface CoaHeaderConfig {
  hidden: string[];
  values: Record<string, string>;
}

export interface CoaRow {
  coa_no: string;
  coa_date: string;
  batch_id: number;
  /** The job behind that lot — where the readings it prints are corrected. */
  work_order_id: number;
  /** Every job that made a lot of it; more than one is a split run. */
  work_order_numbers: string;
  jobs: number;
  lots: number;
  batch_numbers: string;
  issued_by_name: string;
  approved_by: string;
  /** The buyer's own reference as typed; blank means the document falls back. */
  buyer_order: string;
  /** Whatever this buyer asked to see on the certificate — see `CoaExtra`. */
  extra: CoaExtra[];
  order_id: number;
  order_number: string;
  customer_name: string;
  products: string;
  qty: number;
  /** 1 once any lot it covers has been named on a trip. */
  shipped: number;
  /**
   * 1 while the certificate has been withdrawn and kept — correctable,
   * printable watermarked, and certifying nothing until it is issued again.
   */
  draft: number;
}

/** The figures over the certificate register, measured over the whole filtered set. */
export interface CoaSummary {
  certificates: number;
  lots: number;
  qty: number;
  shipped: number;
  drafts: number;
}

/* ------------------------------------------------- product-wise planning */

/**
 * The production plan read from the top — **product → colour → work order**
 * (2026-11-24). See `server/src/services/productPlan.ts`: the top two levels
 * are *derived* from the order lines rather than stored, so a product's
 * figures are the sum of its colours' by construction and nothing can drift.
 */
export interface PlanJob {
  id: number;
  number: string;
  status: string;
  order_id: number;
  order_number: string;
  customer_name: string;
  qty_planned: number;
  made: number;
  balance: number;
  start: string;
  end: string;
  dated: boolean;
}

export interface ColourPlan {
  color: string;
  ordered: number;
  planned: number;
  made: number;
  shipped: number;
  pending: number;
  /** Demand no job covers — reconciliation rule 3, reported rather than hidden. */
  unplanned: number;
  orders: number;
  jobs: number;
  dated: number;
  next_due: string;
  work_orders: PlanJob[];
}

export interface ProductPlan {
  key: string;
  product_id: number | null;
  item: string;
  code: string;
  unit: string;
  ordered: number;
  planned: number;
  made: number;
  shipped: number;
  pending: number;
  unplanned: number;
  orders: number;
  jobs: number;
  dated: number;
  next_due: string;
  rate: OutputRate | null;
  /** Production days to clear what is pending; null where there is no rate. */
  days: number | null;
  colours: ColourPlan[];
}

export interface PlanSummary {
  products: number;
  colours: number;
  jobs: number;
  ordered: number;
  made: number;
  pending: number;
  unplanned: number;
  /** Good production no work order has been given yet (2026-12-15). */
  unallocated: number;
  no_rate: number;
}

export interface ProductPlanResponse {
  rows: ProductPlan[];
  summary: PlanSummary;
}

/* ------------------------------------------------- daily production */

/**
 * One shift's output of one product in one colour (2026-12-15).
 *
 * `good`, `allocated` and `unallocated` are all **derived on the server** and
 * never stored, so a figure here can never disagree with the record that
 * produced it. An allocation is an ordinary shift entry naming this lot —
 * which is what keeps every other figure in the app correct for free.
 */
export interface ProductionLot {
  id: number;
  date: string;
  shift: string;
  product_id: number;
  product_name: string;
  color: string;
  location_id: number | null;
  location_name: string;
  qty_produced: number;
  qty_rejected: number;
  /** Produced less rejected. */
  good: number;
  allocated: number;
  /** Good less allocated — made and committed to nobody yet. */
  unallocated: number;
  remarks: string;
  created_by_name: string;
  created_at: string;
  allocations?: LotAllocation[];
}

export interface LotAllocation {
  id: number;
  work_order_id: number;
  work_order_number: string;
  order_id: number;
  order_number: string;
  customer_name: string;
  qty: number;
}

/** A pending job this lot's goods may go to, as the picker reads it. */
export interface EligibleJob {
  work_order_id: number;
  work_order_number: string;
  order_id: number;
  order_number: string;
  order_date: string;
  customer_name: string;
  ordered: number;
  made: number;
  remaining: number;
  /** What this lot has already given it, which the box opens on. */
  allocated: number;
  /**
   * Why this job takes nothing new, as the clause to print — `null` where it
   * is open. Only ever set on a row this lot has already allocated to: the
   * server offers no other closed job, so the row is there to be read and
   * cleared rather than raised, and its ceiling is what it already holds.
   */
  closed: string | null;
}

export interface ProductionLotSummary {
  lots: number;
  produced: number;
  rejected: number;
  good: number;
  allocated: number;
  unallocated: number;
}

/** The shifts this build offers, sent with the answer rather than copied here. */
export interface ShiftDef { key: string; label: string }

/* ------------------------------------------------------------------ *
 * A customer's colours, and what they are made of
 * ------------------------------------------------------------------ */

/** One component: a masterbatch, a vendor, a dosage. */
export interface ColourComponent {
  id: number;
  color_id: number;
  /** null = applies to **any** product — see the server's `compositionFor`. */
  product_id: number | null;
  product_name: string;
  material_id: number;
  material_name: string;
  material_unit: string;
  supplier_id: number | null;
  supplier_name: string;
  /** Per cent of the piece's total weight. */
  dosage_pct: number;
  notes: string;
  sort_order: number;
  /**
   * The dosage as kilograms per 1000 pieces, derived from the product's own
   * weight. **Null, not zero**, where the row names no product or the product
   * has no weight recorded: "nobody has said" is a different claim from
   * "needs none".
   */
  kg_per_1000: number | null;
}

/** A colour as one customer knows it. */
export interface CustomerColour {
  id: number;
  customer_id: number;
  customer_name: string;
  name: string;
  shade_ref: string;
  notes: string;
  active: number;
  created_at: string;
  /** How many components it carries, whichever product each names. */
  components: number;
  /** How many distinct products have components of their own. */
  products: number;
  /** How many rows apply to every product. */
  any_product: number;
}

export interface CustomerColourFull extends CustomerColour {
  items: ColourComponent[];
}

/** Whose rows answered — see the server's `ColourOwner`. */
export type ColourOwner = 'product' | 'any' | 'none';

export interface ColourComposition {
  colour: CustomerColour | null;
  items: ColourComponent[];
  owner: ColourOwner;
}
