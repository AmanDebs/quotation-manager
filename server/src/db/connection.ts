import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
// Pure, no db import — see the note at the top of that file for why it is not
// part of services/numbering.ts, which imports `db` from here.
import { defaultPatternsFor, PATTERN_COLUMNS, SCHEMA_DEFAULT_PATTERNS } from '../services/companyPatterns.js';
import { guessProductType } from '../services/productType.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DATA_DIR lets deployments (and tests) relocate the database.
export const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, '../../data');
mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(dataDir, 'app.db'));

const schema = readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8');
db.exec(schema);

// Additive migrations for databases created before these columns existed.
/** Returns true when it actually added the column — see the product_type backfill. */
function addColumnIfMissing(table: string, column: string, definition: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}
/**
 * Make one `NOT NULL` column nullable — the one thing `ALTER TABLE` cannot do
 * and the only non-additive migration in this file besides the `sequences`
 * rebuild below, whose safety pattern this follows.
 *
 * **It works from the live `CREATE TABLE` text, not from `schema.sql`.** The
 * table on an existing database is `schema.sql`'s definition *plus* whatever
 * `addColumnIfMissing` has added to it since, so a rebuild written out by hand
 * here would silently drop those columns — and would drop any column a later
 * release adds, on exactly the deployments that have not caught up. Taking the
 * DDL out of `sqlite_master` and striking one `NOT NULL` from it changes
 * precisely the thing named and nothing else, comments included.
 *
 * **Indexes are replayed the same way**, from their own stored DDL: dropping a
 * table drops its indexes, and a hard-coded list here would miss one added
 * later.
 *
 * The procedure is SQLite's own for a table other tables reference.
 * `foreign_keys` is toggled **outside** the transaction (`resetBook.ts`
 * records that it cannot be changed inside one) and `legacy_alter_table` is
 * what stops the rename rewriting every *other* table's foreign key to point
 * at the temporary name. Two guards before the commit: every row arrived, and
 * `foreign_key_check` is empty.
 */
function relaxNotNull(table: string, column: string): boolean {
  const info = db.prepare(`PRAGMA table_info(${table})`).all() as
    { name: string; notnull: number }[];
  const col = info.find((c) => c.name === column);
  if (!col || !col.notnull) return false;   // fresh install, or already done

  const row = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table) as { sql: string } | undefined;
  if (!row?.sql) throw new Error(`${table}: no stored DDL to rebuild from`);

  // Strike `NOT NULL` from this column's definition alone. Anchored on the
  // name at a word boundary and stopping at the next column's comma, so a
  // comment elsewhere in the table cannot be caught by it.
  const re = new RegExp(`(\\b${column}\\b[^,]*?)\\s+NOT NULL`, 'i');
  if (!re.test(row.sql)) throw new Error(`${table}.${column}: NOT NULL not found in the stored DDL`);
  const tmp = `${table}__relax`;
  const create = row.sql
    .replace(re, '$1')
    .replace(/^CREATE TABLE (IF NOT EXISTS )?["'`[]?\w+["'`\]]?/i, `CREATE TABLE ${tmp}`);

  const indexes = (db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL"
  ).all(table) as { sql: string }[]).map((r) => r.sql);
  const cols = info.map((c) => `"${c.name}"`).join(', ');

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    transaction(() => {
      const before = (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
      db.exec(create);
      db.exec(`INSERT INTO ${tmp} (${cols}) SELECT ${cols} FROM ${table}`);
      const after = (db.prepare(`SELECT COUNT(*) AS c FROM ${tmp}`).get() as { c: number }).c;
      if (after !== before) {
        throw new Error(`${table} rebuild copied ${after} of ${before} rows — refusing to drop the original`);
      }
      db.exec(`DROP TABLE ${table}`);
      db.exec('PRAGMA legacy_alter_table = ON');
      db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
      db.exec('PRAGMA legacy_alter_table = OFF');
      for (const sql of indexes) db.exec(sql);
      const broken = db.prepare('PRAGMA foreign_key_check').all() as unknown[];
      if (broken.length) {
        throw new Error(`${table} rebuild left ${broken.length} broken foreign key(s) — rolling back`);
      }
      console.warn(`${table}.${column}: rebuilt as nullable; ${after} row(s) carried over.`);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  return true;
}

addColumnIfMissing('proforma_invoices', 'po_number', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('proforma_invoices', 'po_date', "TEXT NOT NULL DEFAULT ''");

// Aglo-format rework (2026-07): packaging-based items, extra parties/shipping fields,
// fiscal-year numbering patterns, theme color.
for (const table of ['quotation_items', 'pi_items', 'invoice_items']) {
  addColumnIfMissing(table, 'color', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(table, 'packs', 'REAL');
  addColumnIfMissing(table, 'pcs_per_pack', 'REAL');
  addColumnIfMissing(table, 'total_pcs', 'REAL');
}
// A private note on a quotation (2026-08). Distinct from `notes`, which is
// printed to the customer — this one never reaches a PDF.
addColumnIfMissing('quotations', 'internal_notes', "TEXT NOT NULL DEFAULT ''");

// Per-line loadability (2026-08). Copied from the catalogue when a product is
// picked, then owned by the document — editing products must not rewrite the
// figures an old quotation was sent out with. Carried on all four item tables
// so a conversion down the chain does not silently drop them.
for (const table of ['quotation_items', 'order_items', 'pi_items', 'invoice_items']) {
  addColumnIfMissing(table, 'qty_20ft', 'REAL');
  addColumnIfMissing(table, 'qty_40ft', 'REAL');
}
// Charge lines (2026-08). A line that is a fee rather than goods — freight,
// insurance, tooling — bills at its own price and stays out of the quantity
// totals. Defaulting to 0 means every existing line stays goods, which it is.
for (const table of ['quotation_items', 'order_items', 'pi_items', 'invoice_items', 'packing_list_items']) {
  addColumnIfMissing(table, 'is_charge', 'INTEGER NOT NULL DEFAULT 0');
}

// The invoice's status now follows what has actually been received (2026-08).
// This remembers what the status was before the payment record promoted it, so
// deleting a mis-keyed payment restores it instead of guessing.
addColumnIfMissing('commercial_invoices', 'status_before_paid', "TEXT NOT NULL DEFAULT ''");
// And an order's `completed` follows the shipping record, with the same memory
// so that re-opening one puts back what was there. Empty means a human closed
// it, which is deliberately never undone.
addColumnIfMissing('orders', 'status_before_completed', "TEXT NOT NULL DEFAULT ''");
/*
 * That memory now covers the whole ladder rather than `completed` alone
 * (2026-09), because the same hole ran the length of it: a despatch, a work
 * order and a production entry can all be deleted, and a forward-only status
 * went on claiming a fact the record no longer held.
 *
 * Seeded from the column it supersedes, which is exactly what it meant on the
 * rows that carry one: the status from before this code raised the order.
 * Everything else starts empty, so an order already on file is treated as
 * standing where a person put it and is never silently lowered — the
 * conservative direction, and the same rule every other `status_before_*`
 * follows. Orders raised from here on come down the ladder when a record is
 * withdrawn. Idempotent: the seed only fills rows that are still empty.
 */
addColumnIfMissing('orders', 'status_before_auto', "TEXT NOT NULL DEFAULT ''");
// A job's own floor, for the same reason and with the same shape. Every job on
// file starts with no memory, which reads as "the status on the row is a
// person's own" -- the conservative direction, so nothing already recorded is
// silently lowered on the first boot.
addColumnIfMissing('work_orders', 'status_before_auto', "TEXT NOT NULL DEFAULT ''");
db.exec(`UPDATE orders SET status_before_auto = status_before_completed
          WHERE status_before_auto = '' AND status_before_completed <> ''`);
// Where to put a lapsed quotation back if its validity is extended (2026-08).
// Only an automatic expiry is automatically undone, so an empty value means
// "somebody set this by hand" and the row stays where they put it.
addColumnIfMissing('quotations', 'status_before_expired', "TEXT NOT NULL DEFAULT ''");
// And where to put a proforma back when the order booked from it is deleted
// (2026-09). Same rule as the three above: filled only when the code moved it,
// so a row that reached 'in_production' by hand — every one of them, before
// booking started setting it — has nothing remembered and is left alone.
addColumnIfMissing('proforma_invoices', 'status_before_ordered', "TEXT NOT NULL DEFAULT ''");

// Work orders (2026-08). Their own series per company, like every other
// numbered document; `settings` gets it too so the old single-company row
// stays a faithful view of company 1.
addColumnIfMissing('settings', 'wo_pattern', "TEXT NOT NULL DEFAULT 'WO/{FY}/{SEQ}'");
addColumnIfMissing('companies', 'wo_pattern', "TEXT NOT NULL DEFAULT 'WO/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'po_pattern', "TEXT NOT NULL DEFAULT 'PO/{FY}/{SEQ}'");
addColumnIfMissing('companies', 'po_pattern', "TEXT NOT NULL DEFAULT 'PO/{FY}/{SEQ}'");
// Imports get their own series (2026-09), like proformas and invoices do for
// exports. A purchase from abroad is a different book, and mixing the two would
// make the numbers untraceable.
addColumnIfMissing('settings', 'po_import_pattern', "TEXT NOT NULL DEFAULT 'PO-IMP/{FY}/{SEQ}'");
addColumnIfMissing('companies', 'po_import_pattern', "TEXT NOT NULL DEFAULT 'PO-IMP/{FY}/{SEQ}'");
// The delivery challan gained a series of its own (2026-09), because a
// document that travels with the goods has to be serially numbered to be one.
addColumnIfMissing('settings', 'challan_pattern', "TEXT NOT NULL DEFAULT 'DC/{FY}/{SEQ}'");
addColumnIfMissing('companies', 'challan_pattern', "TEXT NOT NULL DEFAULT 'DC/{FY}/{SEQ}'");
// And the number itself, on the trip. Blank on every despatch recorded before
// this, which prints its consignment note number instead -- nothing already on
// file is renumbered, and a number once issued is never reissued.
addColumnIfMissing('despatches', 'challan_no', "TEXT NOT NULL DEFAULT ''");
/*
 * Production batches and their certificates (2026-09-10), from the client's
 * ERP specification: a lot is what an invoice line traces back to, and a COA
 * is what clears it. `batches` itself needs no migration — `schema.sql` runs
 * on every boot and creates it — but the two back-links onto tables that
 * already exist do. Both nullable, so every shift entry and every check
 * recorded before this keeps working and simply belongs to no lot.
 */
addColumnIfMissing('production_entries', 'batch_id', 'INTEGER REFERENCES batches(id)');
addColumnIfMissing('qc_checks', 'batch_id', 'INTEGER REFERENCES batches(id)');
/*
 * What was decided about a lot that failed (2026-09-10) -- the specification's
 * *"initiating rework or scrap procedures"*. Additive and blank on every row,
 * so nothing already on file is condemned by the migration and every figure
 * these columns can move stays exactly where it was until somebody decides
 * something.
 */
addColumnIfMissing('batches', 'disposition', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('batches', 'disposition_date', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('batches', 'disposition_by', 'INTEGER');
addColumnIfMissing('batches', 'disposition_note', "TEXT NOT NULL DEFAULT ''");
/*
 * And its index, here rather than in `schema.sql` -- that file runs first on
 * every boot, so a CREATE INDEX on a column the migration above has not added
 * yet refuses to open the database and the app does not start. Measured on a
 * scratch instance planted with a pre-migration `batches` table: boot failed
 * with *no such column: disposition* until this moved. The same reason the
 * unique document-number indexes live here.
 *
 * Worth the index: every roll-up of shift output asks whether the entry's lot
 * was condemned, across five queries.
 */
db.exec('CREATE INDEX IF NOT EXISTS idx_batches_disposition ON batches(disposition)');

/*
 * A lot may be a delivery rather than a run (2026-12-29, the client, asked how
 * to produce a COA for a traded item: *"Let's do inspect on arrival with our
 * own COA"*).
 *
 * `made_here = 0` raises no work order, and both of these columns were NOT
 * NULL -- so a traded line could not be certified at all, there being nothing
 * for a batch or a check to hang off. Relaxing them is what lets the delivery
 * stand where the job does, and it is why this needs a rebuild rather than an
 * `addColumnIfMissing`; `relaxNotNull` above says how that is guarded.
 *
 * `batches` first, because `po_receipt_id` is added to the table the rebuild
 * produces rather than to the one it replaces.
 */
relaxNotNull('batches', 'work_order_id');
relaxNotNull('qc_checks', 'work_order_id');
addColumnIfMissing('batches', 'po_receipt_id', 'INTEGER REFERENCES po_receipts(id) ON DELETE CASCADE');
/*
 * Here rather than in `schema.sql`, the `idx_batches_disposition` rule one
 * paragraph up: that file runs before every migration, so an index naming a
 * column `addColumnIfMissing` has not added yet refuses to open the database.
 */
db.exec('CREATE INDEX IF NOT EXISTS idx_batches_receipt ON batches(po_receipt_id)');
for (const t of ['settings', 'companies']) {
  addColumnIfMissing(t, 'batch_pattern', "TEXT NOT NULL DEFAULT 'B/{FY}/{SEQ}'");
  addColumnIfMissing(t, 'coa_pattern', "TEXT NOT NULL DEFAULT 'COA/{FY}/{SEQ}'");
  // The credit note, which splits export from domestic like the invoice it
  // credits. `credit_notes` itself needs nothing here: schema.sql runs first
  // on every boot and CREATE TABLE IF NOT EXISTS reaches an existing database
  // as well as a fresh one. Only a new *column* on an old table needs this.
  addColumnIfMissing(t, 'cn_pattern', "TEXT NOT NULL DEFAULT 'CN/{FY}/{SEQ}'");
  addColumnIfMissing(t, 'cn_export_pattern', "TEXT NOT NULL DEFAULT 'CN-EX/{FY}/{SEQ}'");
}
// Where a return arrived, for the finished-goods ledger (2026-09-11).
addColumnIfMissing('credit_notes', 'location_id', 'INTEGER REFERENCES locations(id)');

/*
 * An advance banked against the sales order itself (2026-09-23).
 *
 * The chain's advance is banked against the proforma, and that is still where
 * it goes wherever there is one. An order with **no** proforma — every order
 * loaded from the backlog spreadsheet, and any booked straight from a purchase
 * order — had nowhere to record one but a typed figure on the order row, which
 * credits no invoice and so leaves the customer billed for money already sent.
 *
 * Nullable with no default, which is what lets ALTER TABLE carry the foreign
 * key: SQLite refuses an added column with a REFERENCES clause unless its
 * default is NULL, the rule `company_id` below had to work around.
 */
addColumnIfMissing('payments', 'order_id', 'INTEGER REFERENCES orders(id)');

/*
 * The purchase order, brought up to the shape of the documents around it
 * (2026-09), against Aglo's own reference PO.
 *
 * The header fields are the ones that document prints and this table had no
 * column for. `tcs_pct` is a percentage of the whole rather than of a line,
 * which is why it sits here and not on po_items; `computeTotals` owns the
 * arithmetic and 0 means the document does not carry it.
 *
 * On the items: a **product** as well as a material, because Aglo buys
 * finished and semi-finished goods in — the reference order is for preforms —
 * and the three packing columns every other item table already has, so a
 * piece-priced line derives its quantity the same way here as on a quotation.
 */
for (const [col, def] of [
  ['is_import', 'INTEGER NOT NULL DEFAULT 0'],
  ['attn', "TEXT NOT NULL DEFAULT ''"],
  ['vendor_ref', "TEXT NOT NULL DEFAULT ''"],
  ['ship_to', "TEXT NOT NULL DEFAULT ''"],
  ['bill_to', "TEXT NOT NULL DEFAULT ''"],
  ['bill_to_gstin', "TEXT NOT NULL DEFAULT ''"],
  ['ship_to_gstin', "TEXT NOT NULL DEFAULT ''"],
  ['inco_terms', "TEXT NOT NULL DEFAULT ''"],
  ['transport', "TEXT NOT NULL DEFAULT ''"],
  ['ship_via', "TEXT NOT NULL DEFAULT ''"],
  ['packing', "TEXT NOT NULL DEFAULT ''"],
  ['tcs_pct', 'REAL NOT NULL DEFAULT 0'],
  ['tcs_amount', 'REAL NOT NULL DEFAULT 0'],
] as [string, string][]) {
  addColumnIfMissing('purchase_orders', col, def);
}
addColumnIfMissing('po_items', 'product_id', 'INTEGER');
addColumnIfMissing('po_items', 'packs', 'REAL');
addColumnIfMissing('po_items', 'pcs_per_pack', 'REAL');
addColumnIfMissing('po_items', 'total_pcs', 'REAL');
addColumnIfMissing('po_items', 'color', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('po_items', 'image', "TEXT NOT NULL DEFAULT ''");
// The sales order line a purchase is raised **for** (2026-12-08). Nullable,
// and blank on every line already on file, so an unlinked purchase behaves
// exactly as it always has — which is what made this safe over a live book.
// See services/procurement.ts for what the link answers.
addColumnIfMissing('po_items', 'order_id', 'INTEGER');
addColumnIfMissing('po_items', 'order_line', 'INTEGER');
// What was done to make it (2026-09), a fourth master on the job beside the
// location, the machine and the mould.
addColumnIfMissing('work_orders', 'process_id', 'INTEGER');
// When a job is actually going to run (2026-09-25), beside what was planned —
// the sales order's own promised/revised pair, one document down.
addColumnIfMissing('work_orders', 'revised_start', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('work_orders', 'revised_end', "TEXT NOT NULL DEFAULT ''");
// A customer's own QC tolerances (2026-09). NULL is the product's default, so
// every specification on file keeps meaning exactly what it meant.
addColumnIfMissing('product_qc_params', 'customer_id', 'INTEGER');
addColumnIfMissing('packing_list_items', 'hsn_code', "TEXT NOT NULL DEFAULT ''");
// The container a packing list travelled in (2026-09-20). The per-line
// column beside it lasted one commit and is kept unwritten.
addColumnIfMissing('packing_list_items', 'container_no', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('packing_lists', 'container_no', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('packing_lists', 'invoice_reference', "TEXT NOT NULL DEFAULT ''");
// How the consignment travelled (2026-11-03). Blank reads as the invoice's
// method of despatch, which is exactly what printed before the column, so no
// list already on file moves. No index: this is read one row at a time.
addColumnIfMissing('packing_lists', 'shipment_type', "TEXT NOT NULL DEFAULT ''");
/*
 * How much of a line is in **this** container (2026-12-01, the client: *"The
 * packing list should be container wise ... every container will have a
 * different packing list"*). Nullable, and NULL on every row already on file
 * -- which is what makes it safe: `services/packing.ts` reads a list with no
 * row stating one as printing the invoice's own quantities, exactly as it did
 * before the column existed. No index: it is read per list, and a list is
 * bounded by the containers of one shipment.
 */
addColumnIfMissing('packing_list_items', 'packed_qty', 'REAL');
/*
 * Which **order line** an invoice line bills (2026-12-29, the client: *"A
 * proforma can have multiple commercial invoice"*). An order shipped in two
 * containers is invoiced once per consignment, so an invoice carries only some
 * of the order's lines and its own positions stop being the order's -- which
 * silently credited `dispatchProgress`, `billed_lines`, `invoicesByLine` and
 * the variance check to the wrong lines. The same column
 * `despatch_items.order_line` has carried for the same reason since the
 * register was written.
 *
 * Nullable, and NULL on every row already on file -- which is what makes it
 * safe: `invoiceOrderLine` reads a line stating none as billing its own
 * position, exactly as all four readers did before the column existed. No
 * index: it is read with the invoice's own rows, which
 * `idx_invoice_items_invoice` already covers.
 */
addColumnIfMissing('invoice_items', 'order_line', 'INTEGER');
addColumnIfMissing('quotations', 'freight', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('quotations', 'insurance', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('quotations', 'inco_terms', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('quotations', 'container_count', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('quotations', 'prepared_by', "TEXT NOT NULL DEFAULT ''");
// The team's own commentary on a proforma. Quotations have had this since the
// beginning; proformas never did, so the notes about a negotiation stopped at
// the point it turned into a document.
addColumnIfMissing('proforma_invoices', 'internal_notes', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('proforma_invoices', 'notify_party_2', "TEXT NOT NULL DEFAULT ''");

// Where the goods go when that is not the billing address, and who they go
// to. Additive, blank everywhere on the way in, so nothing already raised
// changes what it prints: the ship-to block appears only once one is filled.
// Where an export order's goods are discharged. Additive and blank on the way
// in; the field is offered on an export order only.
addColumnIfMissing('orders', 'port_of_discharge', "TEXT NOT NULL DEFAULT ''");

// The sea leg of a despatch, and whether the documents have reached the buyer.
// Additive and blank on the way in, so every trip already recorded reads
// exactly as it did — a domestic lorry simply never fills them.
// `carrier` and `tracking_url` joined them on 2026-12-11 and follow the same
// rule: blank on every trip on file, so nothing already recorded reads
// differently — a shipment simply shows no tracking link until somebody names
// the line.
for (const c of [
  'bl_no', 'container_no', 'etd', 'eta', 'docs_status', 'docs_method', 'docs_date',
  'carrier', 'tracking_url',
]) {
  addColumnIfMissing('despatches', c, "TEXT NOT NULL DEFAULT ''");
}

for (const t of ['proforma_invoices', 'commercial_invoices']) {
  addColumnIfMissing(t, 'ship_to_name', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(t, 'ship_to_gstin', "TEXT NOT NULL DEFAULT ''");
}
addColumnIfMissing('proforma_invoices', 'method_of_despatch', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('proforma_invoices', 'quantity_tolerance', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('proforma_invoices', 'hs_code', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('proforma_invoices', 'prepared_by', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('commercial_invoices', 'notify_party_2', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('commercial_invoices', 'method_of_despatch', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('commercial_invoices', 'lot_no', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('commercial_invoices', 'prepared_by', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('packing_lists', 'lot_no', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('customers', 'notify_party_2', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('settings', 'arn_ref', "TEXT NOT NULL DEFAULT ''");
// The LUT/ARN moved onto the document: a fresh reference is obtained for each
// export consignment, so it is not a property of the company. The company's
// value stays as the default an invoice starts from.
addColumnIfMissing('commercial_invoices', 'arn_ref', "TEXT NOT NULL DEFAULT ''");
/*
 * The proforma and the buyer's purchase order, as references typed on the
 * invoice (2026-12-30). Blank on every row the moment they appear, and blank
 * is what the document printed before them -- each falls back to the linked
 * proforma -- so nothing already raised moves. No index: they are read with
 * the invoice's own row.
 */
addColumnIfMissing('commercial_invoices', 'pi_ref', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('commercial_invoices', 'po_ref', "TEXT NOT NULL DEFAULT ''");
// The invoice tracker's due date (2026-09-14); blank falls back to the ETA.
addColumnIfMissing('commercial_invoices', 'due_date', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('settings', 'theme_color', "TEXT NOT NULL DEFAULT '#8b1a1a'");
addColumnIfMissing('settings', 'quote_pattern', "TEXT NOT NULL DEFAULT 'QT/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'pi_pattern', "TEXT NOT NULL DEFAULT 'PI/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'pi_export_pattern', "TEXT NOT NULL DEFAULT 'EX-PI/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'inv_pattern', "TEXT NOT NULL DEFAULT 'INV/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'inv_export_pattern', "TEXT NOT NULL DEFAULT 'EX/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'pl_pattern', "TEXT NOT NULL DEFAULT 'PL/{FY}/{SEQ}'");

// Team roles, approval workflow, flexible columns (2026-07).
addColumnIfMissing('users', 'role', "TEXT NOT NULL DEFAULT 'employee'");
// Five roles (2026-09), from the client's access matrix. Additive and with no
// CHECK: SQLite cannot ALTER one, and `role`'s own CHECK — present on a
// database created from schema.sql, absent on one migrated from before roles
// existed — is exactly why this could not be done by widening that column.
addColumnIfMissing('users', 'team_role', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'active', 'INTEGER NOT NULL DEFAULT 1');
// Per-user dashboard layout (2026-08). Blank means the built-in order.
addColumnIfMissing('users', 'dashboard_layout', "TEXT NOT NULL DEFAULT ''");
// Session invalidation on password change (2026-08). Existing sessions were
// signed without the claim; they read as version 0, which is what every
// existing row starts at, so nobody is signed out by the migration itself.
addColumnIfMissing('users', 'token_version', 'INTEGER NOT NULL DEFAULT 0');
// Which desk name on the paperwork this account is (2026-10-08), for the
// dispatch approval: `orders.spoc` is one of six free-text names and nothing
// linked it to a login. Blank is every row on file and means unlinked — such
// an account releases any order it can see, so the migration blocks nobody.
addColumnIfMissing('users', 'desk_name', "TEXT NOT NULL DEFAULT ''");
// Material costing (2026-08). Nullable on purpose: an existing receipt has no
// rate recorded, and treating that as zero would value the shed at nothing.
addColumnIfMissing('material_moves', 'rate', 'REAL');
addColumnIfMissing('customers', 'owner_id', 'INTEGER');
addColumnIfMissing('customers', 'is_export', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('products', 'image', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('products', 'color', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('settings', 'note_presets', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('quotations', 'is_export', 'INTEGER NOT NULL DEFAULT 0');
for (const table of ['quotations', 'proforma_invoices', 'commercial_invoices']) {
  addColumnIfMissing(table, 'created_by', 'INTEGER');
  addColumnIfMissing(table, 'approval_status', "TEXT NOT NULL DEFAULT 'not_submitted'");
  addColumnIfMissing(table, 'approved_by', 'INTEGER');
  addColumnIfMissing(table, 'approved_at', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(table, 'approval_note', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(table, 'column_config', "TEXT NOT NULL DEFAULT '{}'");
}
// The purchase order picks its own columns too (2026-09-23), the way the four
// selling documents do — it is not in the loop above, having no approval.
addColumnIfMissing('purchase_orders', 'column_config', "TEXT NOT NULL DEFAULT '{}'");
addColumnIfMissing('packing_lists', 'created_by', 'INTEGER');
addColumnIfMissing('packing_lists', 'column_config', "TEXT NOT NULL DEFAULT '{}'");
/*
 * `created_by` on every table `middleware/scope.ts` reads to decide whose book
 * a customer is in. Three of these were only ever in `schema.sql`, so a
 * database migrated from before they existed would not have them -- and since
 * 2026-10-07 a missing one is not a degraded column but a throw on **every
 * scoped query in the app**, which is the `batches.disposition` trap read one
 * step further on. `enquiries` is genuinely new; the other two are belt.
 */
addColumnIfMissing('enquiries', 'created_by', 'INTEGER');
addColumnIfMissing('orders', 'created_by', 'INTEGER');
addColumnIfMissing('credit_notes', 'created_by', 'INTEGER');
for (const table of ['quotation_items', 'pi_items', 'invoice_items', 'packing_list_items']) {
  addColumnIfMissing(table, 'custom1', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(table, 'custom2', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(table, 'custom3', "TEXT NOT NULL DEFAULT ''");
}

// Order book (2026-07): orders sit between quotation and proforma invoice.
addColumnIfMissing('settings', 'order_pattern', "TEXT NOT NULL DEFAULT 'SO/{FY}/{SEQ}'");
addColumnIfMissing('settings', 'order_export_pattern', "TEXT NOT NULL DEFAULT 'SO-EX/{FY}/{SEQ}'");
addColumnIfMissing('proforma_invoices', 'order_id', 'INTEGER');
addColumnIfMissing('commercial_invoices', 'order_id', 'INTEGER');

// Product packing defaults (2026-08), matching the columns the user keeps in
// their own catalogue sheet: pieces per box, and boxes per container.
addColumnIfMissing('products', 'pcs_per_pack', 'REAL');
addColumnIfMissing('products', 'qty_20ft', 'REAL');
addColumnIfMissing('products', 'qty_40ft', 'REAL');

/*
 * Product type and weight (2026-09), asked for by the user for recipe and
 * composition planning.
 *
 * `weight_grams` is grams per piece, which is also kilograms per 1000 pieces —
 * the basis this catalogue is quoted, priced and recipe'd on. It is nullable
 * and nothing fills it in: blank means *not recorded*, which is a different
 * claim from 0 g, and the Products page reports how many rows are blank rather
 * than guessing a figure that would flow into material planning looking
 * authoritative. The names do carry it (`28mm Preform 119g`) — reading it out
 * of them was considered and rejected for exactly that reason.
 *
 * The **type** is guessed, once. Every row would otherwise read *Others*, which
 * makes the filter useless until somebody has been through ninety products by
 * hand. The guess runs only on the boot that creates the column, so a
 * correction made afterwards is never overwritten — the same shape of guard as
 * `status_before_ordered` and the proforma pass further down this file. A name
 * matching two of the words stays `other`; see `guessProductType`.
 */
addColumnIfMissing('products', 'weight_grams', 'REAL');
/*
 * Good pieces a production day (2026-11-16), so the app can work out how long
 * a job takes instead of asking somebody to know it.
 *
 * Nullable and nothing fills it in, `weight_grams`' own rule: blank means not
 * stated, where 0 would mean a job never finishes. Where it is stated it
 * **overrides** the rate measured from the shift book, which is the default
 * under it — see `services/outputRate.ts` for why that way round.
 */
addColumnIfMissing('products', 'pcs_per_day', 'REAL');
/*
 * A machine is the production line (2026-11-24, the client's own answer when
 * asked). Both additive and both defaulting to the plant as it already runs:
 * two shifts a day, which is this desk's own pattern, and no changeover
 * allowance at all -- so a database migrated from before these existed plans
 * exactly as it did. No index on either: they are read per line on a list
 * bounded by the machines in the building.
 */
addColumnIfMissing('machines', 'shifts_per_day', 'INTEGER NOT NULL DEFAULT 2');
addColumnIfMissing('machines', 'changeover_mins', 'INTEGER NOT NULL DEFAULT 0');
/*
 * The execution half of the shift plan (2026-11-24).
 *
 * `run_id` carries its foreign key through `ALTER TABLE` because its default
 * is NULL, the rule `company_id` had to work around -- and it is **SET NULL**
 * rather than CASCADE, so deleting a plan never deletes what was made.
 * `downtime_mins` and `status` both default to what every row already means:
 * no downtime recorded, and a run nobody has signed off.
 *
 * The index on `run_id` goes **here, after the migration**, not in
 * `schema.sql` -- the `batches.disposition` trap, where an index naming a
 * column a migration adds killed the boot on a database migrated from an
 * earlier version.
 */
addColumnIfMissing('production_entries', 'run_id',
  'INTEGER REFERENCES production_runs(id) ON DELETE SET NULL');
addColumnIfMissing('production_entries', 'downtime_mins', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('production_runs', 'status', "TEXT NOT NULL DEFAULT ''");
db.exec('CREATE INDEX IF NOT EXISTS idx_entries_run ON production_entries(run_id)');
/*
 * The daily production lot an entry is an allocation of (2026-12-15).
 *
 * Nullable and NULL on every row already on file, so the shift book is
 * untouched and booking output straight against a job goes on working exactly
 * as it does -- which is still the quick path when there is only one job the
 * goods could go to. `production_lots` itself is in `schema.sql`, which runs
 * on every boot and creates it; only the back-link onto a table that already
 * exists needs a migration.
 *
 * Its index is **here and not in `schema.sql`**, for the reason the one above
 * it is: that file runs before any `addColumnIfMissing`, so indexing a column
 * a migration has yet to add refuses to open the database at all.
 */
addColumnIfMissing('production_entries', 'lot_id',
  'INTEGER REFERENCES production_lots(id) ON DELETE CASCADE');
db.exec('CREATE INDEX IF NOT EXISTS idx_entries_lot ON production_entries(lot_id)');
// Make or buy (2026-09-11). Default 1: every product on file was made here as far as the app knew.
addColumnIfMissing('products', 'made_here', 'INTEGER NOT NULL DEFAULT 1');
if (addColumnIfMissing('products', 'product_type', "TEXT NOT NULL DEFAULT 'other'")) {
  const named = db.prepare('SELECT id, name FROM products').all() as { id: number; name: string }[];
  const setType = db.prepare('UPDATE products SET product_type = ? WHERE id = ?');
  let guessed = 0;
  for (const p of named) {
    const t = guessProductType(p.name);
    if (t !== 'other') {
      setType.run(t, Number(p.id));
      guessed++;
    }
  }
  if (guessed > 0) {
    console.warn(`products: type guessed from the name for ${guessed} of ${named.length} products.`);
  }
}

// Per-line photo (2026-08). Added to every item table, not just quotations:
// the line-items editor is shared, so a column missing from one table would
// mean the upload silently vanished on save there. Only the quotation PDF
// prints it; downstream documents simply carry it.
for (const table of ['quotation_items', 'order_items', 'pi_items', 'invoice_items']) {
  addColumnIfMissing(table, 'image', "TEXT NOT NULL DEFAULT ''");
}

/* ------------------------------------------------------------------ */
/* Multiple companies in the group (2026-08)                           */
/* ------------------------------------------------------------------ */

/**
 * The old single `settings` row becomes company 1, once.
 *
 * Copied column by column from whatever `settings` actually has, rather than a
 * fixed list: the two tables were written years apart and `settings` on an old
 * database may be missing columns that later migrations added.
 */
const companyCount = db.prepare('SELECT COUNT(*) AS c FROM companies').get() as { c: number };
if (companyCount.c === 0) {
  const old = db.prepare('SELECT * FROM settings WHERE id = 1').get() as Record<string, unknown> | undefined;
  const carried = (db.prepare('PRAGMA table_info(companies)').all() as { name: string }[])
    .map((c) => c.name)
    .filter((n) => !['id', 'created_at', 'is_default', 'active'].includes(n))
    .filter((n) => old && n in old);
  if (carried.length) {
    db.prepare(
      `INSERT INTO companies (id, is_default, active, ${carried.join(', ')})
       VALUES (1, 1, 1, ${carried.map(() => '?').join(', ')})`
    ).run(...carried.map((n) => old![n] as never));
    console.warn(`companies: seeded company 1 from the old settings row (${carried.length} fields).`);
  } else {
    db.prepare('INSERT INTO companies (id, is_default, active) VALUES (1, 1, 1)').run();
  }
}
// Exactly one company has to be the fallback, or documents have nowhere to land.
const defaults = db.prepare('SELECT COUNT(*) AS c FROM companies WHERE is_default = 1').get() as { c: number };
if (defaults.c === 0) {
  db.prepare('UPDATE companies SET is_default = 1 WHERE id = (SELECT MIN(id) FROM companies)').run();
}

/**
 * Every document records the company that issued it. DEFAULT 1 is the backfill:
 * there has only ever been one company, so every existing row belongs to it.
 *
 * No REFERENCES clause here, unlike schema.sql — SQLite refuses to add a column
 * with a foreign key unless its default is NULL, and a nullable company on a
 * document would be worse than a missing constraint. Fresh installs get the
 * real foreign key; migrated ones rely on the routes.
 */
for (const table of ['quotations', 'orders', 'proforma_invoices', 'commercial_invoices', 'packing_lists']) {
  addColumnIfMissing(table, 'company_id', 'INTEGER NOT NULL DEFAULT 1');
}
addColumnIfMissing('customers', 'company_id', 'INTEGER');

/*
 * Taking a customer or a product out of use, asked for 2026-10-15 (*"Add an
 * option to disable products and customers so that they cannot be used in
 * future"*).
 *
 * Defaults to 1, so every row on file is in use -- nobody's catalogue or
 * customer book moves on the day this lands. There is deliberately **no
 * index**: both tables are hundreds of rows rather than hundreds of
 * thousands, and an index in schema.sql naming a column added here is the
 * trap `batches.disposition` records, where the boot died on a database
 * migrated from an earlier version.
 */
/*
 * What a quality result can say, widened to what Aglo's own certificates
 * record (2026-10-16): a characteristic observed as a **range** across the
 * batch, and **not applicable** as a recorded answer rather than a blank.
 *
 * All four additive and all four defaulting to the old behaviour, so every
 * check already on file reads exactly as it did: `ranged = 0` is a single
 * reading, `na = 0` is an answer that was given, and `value_max` NULL is no
 * upper observation. No index on any of them.
 */
addColumnIfMissing('batches', 'coa_approved_by', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('product_qc_params', 'ranged', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('qc_results', 'ranged', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('qc_results', 'value_max', 'REAL');
addColumnIfMissing('qc_results', 'na', 'INTEGER NOT NULL DEFAULT 0');

/*
 * Which block of the certificate a characteristic prints under (2026-10-21).
 * Additive and blank on every row already on file, which the documents read
 * as *no sections* and draw the single table they always did — so nothing
 * already issued changes. Copied onto the result as the tolerance is, so a
 * certificate goes on printing under the block it was issued under.
 */
addColumnIfMissing('product_qc_params', 'section', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('qc_results', 'section', "TEXT NOT NULL DEFAULT ''");
// Conforms with no figure, and the words somebody wrote — see `schema.sql`.
addColumnIfMissing('batches', 'coa_buyer_order', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('batches', 'coa_extra', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('batches', 'coa_header', "TEXT NOT NULL DEFAULT ''");
/*
 * Issued, or only drafted (2026-10-24) — see `schema.sql` for the whole of it.
 *
 * **No backfill, deliberately.** `''` means issued, so every certificate on
 * file reads as issued the moment the column appears, and a database that
 * predates it behaves exactly as it did — the `token_version` rule, where the
 * new state is opt-in and silence is the old behaviour. A pass writing
 * `'issued'` over the book would be a migration that could only ever get the
 * same answer, with one chance of getting it wrong.
 *
 * **And no index**, the `batches.disposition` trap read before it bites: this
 * table is hundreds of rows, and an index in `schema.sql` naming a column the
 * migration adds is what killed the boot once.
 */
addColumnIfMissing('batches', 'coa_status', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('qc_results', 'complied', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('qc_results', 'observation', "TEXT NOT NULL DEFAULT ''");

/*
 * Whether a sales order demands a Certificate of Analysis (2026-10-21).
 * Additive and 0 on every order on file — and an export order needs no tick
 * to be covered, so nothing already booked for export escapes the rule by
 * predating the column.
 */
addColumnIfMissing('orders', 'coa_required', 'INTEGER NOT NULL DEFAULT 0');

addColumnIfMissing('customers', 'active', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('products', 'active', 'INTEGER NOT NULL DEFAULT 1');

/*
 * Sales activity, asked for 2026-09-05.
 *
 * A follow-up recorded who it was *about* and never who did it, so "how many
 * customers did this person chase last week" had no answer in the data — only
 * `created_at`, which is when the reminder was typed, not when the call
 * happened. Both columns are additive and both start empty, which means the
 * activity report is **blank for everything already on file and correct from
 * the day this ships**. That is the honest shape: a backfill would have to
 * invent an author for every follow-up ever closed.
 */
addColumnIfMissing('followups', 'created_by', 'INTEGER');
addColumnIfMissing('followups', 'done_at', "TEXT NOT NULL DEFAULT ''");

/**
 * `sequences` was keyed (doc_type, year); it has to become
 * (company_id, doc_type, year), and SQLite cannot alter a primary key in place.
 *
 * This is the one migration that could corrupt live numbering: lose these rows
 * and every series restarts at 001, colliding with documents already issued. So
 * the rebuild happens in one transaction and refuses to drop the old table
 * unless every row arrived in the new one.
 */
const seqCols = db.prepare('PRAGMA table_info(sequences)').all() as { name: string }[];
if (!seqCols.some((c) => c.name === 'company_id')) {
  transaction(() => {
    const before = (db.prepare('SELECT COUNT(*) AS c FROM sequences').get() as { c: number }).c;
    db.exec(`CREATE TABLE sequences_new (
      company_id INTEGER NOT NULL DEFAULT 1,
      doc_type TEXT NOT NULL,
      year INTEGER NOT NULL,
      next_num INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (company_id, doc_type, year)
    )`);
    db.exec(
      'INSERT INTO sequences_new (company_id, doc_type, year, next_num) SELECT 1, doc_type, year, next_num FROM sequences'
    );
    const after = (db.prepare('SELECT COUNT(*) AS c FROM sequences_new').get() as { c: number }).c;
    if (after !== before) {
      throw new Error(`sequences rebuild copied ${after} of ${before} rows — refusing to drop the original`);
    }
    db.exec('DROP TABLE sequences');
    db.exec('ALTER TABLE sequences_new RENAME TO sequences');
    console.warn(`sequences: rebuilt per company; ${after} existing counter(s) assigned to company 1.`);
  });
}

/**
 * One-off: give an additional company that was never configured its own
 * numbering patterns.
 *
 * The counters have been per company since multi-company landed, and each
 * entity has always started at 001. What did not follow was the pattern: a
 * company added through `POST /api/companies` took the `companies` table's
 * column defaults, which are *Aglo's* paperwork, so the second entity's first
 * proforma printed `AGLO/PI/26-27/001` — the same string as the first
 * entity's, with another company's name in it. Nothing rejected it, and
 * nothing could: uniqueness is deliberately per company so that both may hold
 * a 001. The restart worked and was invisible.
 *
 * The route derives patterns from now on; this is for the companies already on
 * file. Two conditions, both strict, because a pattern that has issued a number
 * must never be rewritten — that number may already be on paper with a
 * customer:
 *
 *   - every pattern column is still *exactly* the schema default, so a company
 *     somebody deliberately configured is left alone (including one deliberately
 *     configured to match, which is then their choice, not this code's);
 *   - the company has no row in `sequences` at all, so no number has ever been
 *     drawn from any of its series, in any fiscal year.
 *
 * Idempotent by construction: after the rewrite the patterns are no longer the
 * defaults, so a second boot skips the row. The default company is never
 * touched — its patterns are Aglo's and are meant to be.
 */
{
  const extras = db.prepare('SELECT * FROM companies WHERE is_default = 0').all() as Record<string, unknown>[];
  for (const co of extras) {
    const untouched = PATTERN_COLUMNS.every((c) => String(co[c] ?? '') === SCHEMA_DEFAULT_PATTERNS[c]);
    if (!untouched) continue;
    const issued = db.prepare('SELECT COUNT(*) AS c FROM sequences WHERE company_id = ?').get(Number(co.id)) as { c: number };
    if (issued.c > 0) continue;
    const next = defaultPatternsFor(String(co.company_name ?? ''));
    db.prepare(
      `UPDATE companies SET ${PATTERN_COLUMNS.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`
    ).run(...PATTERN_COLUMNS.map((c) => next[c]), Number(co.id));
    console.warn(
      `companies: ${String(co.company_name ?? co.id)} was still numbering from the defaults and has issued nothing — ` +
      `its series now read ${next.pi_pattern} and ${next.inv_pattern}.`
    );
  }
}

/**
 * The factory side needs one location to exist before anything physical can be
 * recorded against it, and a machine or a stock figure with no plant is not
 * worth having. Rather than invent a plant name, the first one is named after
 * the default company; renaming it is a one-field edit.
 *
 * "Self" is seeded as a transporter because it is nearly half of the real
 * despatches — an own-vehicle delivery is still a delivery.
 */
const locationCount = db.prepare('SELECT COUNT(*) AS c FROM locations').get() as { c: number };
if (locationCount.c === 0) {
  const co = db.prepare('SELECT company_name, address, city FROM companies WHERE is_default = 1').get() as
    { company_name?: string; address?: string; city?: string } | undefined;
  db.prepare('INSERT INTO locations (name, address) VALUES (?, ?)').run(
    co?.company_name?.trim() || 'Main Plant',
    [co?.address, co?.city].filter(Boolean).join(', ')
  );
}
const transporterCount = db.prepare('SELECT COUNT(*) AS c FROM transporters').get() as { c: number };
if (transporterCount.c === 0) {
  db.prepare("INSERT INTO transporters (name, notes) VALUES ('Self', 'Own vehicle')").run();
}
// The two the user named. A master with nothing in it is a field nobody can
// fill, and these are the same seed-if-empty shape as the two above — so a
// plant that has renamed or deleted them is never given them back.
const processCount = db.prepare('SELECT COUNT(*) AS c FROM processes').get() as { c: number };
if (processCount.c === 0) {
  const ins = db.prepare('INSERT INTO processes (name, notes) VALUES (?, ?)');
  ins.run('Assembly', 'Parts put together');
  ins.run('Camera inspection', 'Automated visual check');
}

/**
 * A document number is an identity, not a label — it goes on paperwork the
 * customer and the tax authority both keep. Enforce that in the database, so a
 * manual override cannot quietly reuse one. Quotations key on (number,
 * revision) because revisions deliberately share a number; everything else is
 * unique on the number alone.
 *
 * Done here rather than in schema.sql because that file runs first on every
 * boot: a database that already contains duplicates has to be cleaned before
 * the index can exist, or the server would refuse to start.
 */
function enforceUniqueNumbers(table: string, indexName: string, columns: string[]) {
  const cols = columns.join(', ');
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName} ON ${table}(${cols})`);
    return;
  } catch {
    // Duplicates exist. Suffix the later rows so the earliest keeps the number.
    const dupes = db.prepare(
      `SELECT id FROM ${table} WHERE id NOT IN (SELECT MIN(id) FROM ${table} GROUP BY ${cols})`
    ).all() as { id: number }[];
    for (const d of dupes) {
      db.prepare(`UPDATE ${table} SET number = number || '-DUP' || id WHERE id = ?`).run(d.id);
    }
    console.warn(`${table}: renamed ${dupes.length} duplicate document number(s) so they could be made unique.`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName} ON ${table}(${cols})`);
  }
}
// Uniqueness is per company now. Each entity counts its own series from 001,
// so two companies reaching the same number is legitimate — a global unique
// index would reject the second one. Within one company it is still an error.
// The old global indexes are dropped by name so the new ones can be built.
for (const old of [
  'idx_quotations_number', 'idx_orders_number', 'idx_proformas_number',
  'idx_invoices_number', 'idx_packing_lists_number',
]) {
  db.exec(`DROP INDEX IF EXISTS ${old}`);
}
enforceUniqueNumbers('quotations', 'idx_quotations_company_number', ['company_id', 'number', 'revision']);
enforceUniqueNumbers('orders', 'idx_orders_company_number', ['company_id', 'number']);
enforceUniqueNumbers('proforma_invoices', 'idx_proformas_company_number', ['company_id', 'number']);
enforceUniqueNumbers('commercial_invoices', 'idx_invoices_company_number', ['company_id', 'number']);
enforceUniqueNumbers('packing_lists', 'idx_packing_lists_company_number', ['company_id', 'number']);
enforceUniqueNumbers('work_orders', 'idx_work_orders_company_number', ['company_id', 'number']);
enforceUniqueNumbers('purchase_orders', 'idx_purchase_orders_company_number', ['company_id', 'number']);

// One-off backfill: the founding account becomes the manager and inherits
// ownership of everything that pre-dates the roles feature.
const founder = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get() as { id: number } | undefined;
if (founder) {
  const managers = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'manager'").get() as { c: number };
  if (managers.c === 0) {
    db.prepare("UPDATE users SET role = 'manager' WHERE id = ?").run(founder.id);
  }
  db.prepare('UPDATE customers SET owner_id = ? WHERE owner_id IS NULL').run(founder.id);
  /*
   * And a team for everyone (2026-09).
   *
   * A manager becomes the super admin; everybody else becomes sales, which is
   * what an employee has always been — `customers.owner_id` is the only thing
   * that has ever distinguished them, and owning customers is a sales job.
   *
   * Placed **after** the promotion above, or the CASE would read a role that
   * has not been promoted yet and the founding account would come out as
   * sales — locked out of the app it administers. Idempotent by construction:
   * it only ever touches a blank, and it never writes one.
   */
  const teamed = db.prepare(
    `UPDATE users SET team_role = CASE WHEN role = 'manager' THEN 'super_admin' ELSE 'sales' END
      WHERE team_role = ''`
  ).run();
  if (Number(teamed.changes) > 0) {
    console.warn(`users: ${teamed.changes} account(s) given a team role — managers became Super Admin, the rest Sales.`);
  }
  for (const table of ['quotations', 'proforma_invoices', 'commercial_invoices', 'packing_lists']) {
    db.prepare(`UPDATE ${table} SET created_by = ? WHERE created_by IS NULL`).run(founder.id);
  }
  // Documents that already went out predate approvals — treat them as approved.
  db.prepare(
    "UPDATE quotations SET approval_status = 'approved' WHERE approval_status = 'not_submitted' AND status <> 'draft'"
  ).run();
  db.prepare(
    "UPDATE proforma_invoices SET approval_status = 'approved' WHERE approval_status = 'not_submitted' AND status <> 'draft'"
  ).run();
  db.prepare(
    "UPDATE commercial_invoices SET approval_status = 'approved' WHERE approval_status = 'not_submitted' AND status <> 'draft'"
  ).run();
}

// Customers created before the export flag get it from their country.
db.prepare("UPDATE customers SET is_export = 1 WHERE is_export = 0 AND lower(trim(country)) <> 'india' AND country <> ''").run();
db.prepare('UPDATE quotations SET is_export = 1 WHERE is_export = 0 AND customer_id IN (SELECT id FROM customers WHERE is_export = 1)').run();

/**
 * The proforma and invoice series match Aglo's own paperwork (2026-08).
 *
 * Read off the real documents rather than invented. Proformas:
 * `AGLO/EX/25-26/118A` export, `AGLO/PI/25-26/094` domestic. Invoices:
 * `AP/EX/101/25-26` export — note the sequence sits *before* the fiscal year,
 * the other way round from the proforma — and `AP/0196/26-27` domestic, which
 * runs to four digits, hence `{SEQ4}`. The domestic figures come from the
 * `Invoice No.` column of the desk's own workbook, where 35 entries divide
 * between `AP/####` shorthand and the full `AP/####/##-##`.
 *
 * Only rows still holding the *old default* are moved: a pattern anyone has
 * edited is a deliberate choice, and a migration that overwrites settings
 * someone chose is worse than one that leaves a few rows behind. Existing
 * document numbers are never touched — they are what went to the customer and
 * to the tax authority. Only the next number issued changes.
 */
for (const [column, oldDefault, aglo] of [
  ['pi_pattern', 'PI/{FY}/{SEQ}', 'AGLO/PI/{FY}/{SEQ}'],
  ['pi_export_pattern', 'EX-PI/{FY}/{SEQ}', 'AGLO/EX/{FY}/{SEQ}'],
  ['inv_pattern', 'INV/{FY}/{SEQ}', 'AP/{SEQ4}/{FY}'],
  ['inv_export_pattern', 'EX/{FY}/{SEQ}', 'AP/EX/{SEQ}/{FY}'],
] as const) {
  const moved = db.prepare(`UPDATE companies SET ${column} = ? WHERE ${column} = ?`).run(aglo, oldDefault);
  if (Number(moved.changes) > 0) {
    console.warn(`companies: ${column} moved to the Aglo series on ${moved.changes} row(s); documents already numbered keep their numbers.`);
  }
}

/**
 * Proformas booked before booking set `in_production` (2026-09).
 *
 * `syncProformaOrdered` used to set `order_confirmed`, which said the wrong
 * thing — Order Confirmed is the buyer telling us to go ahead, and it comes
 * *before* the advance. So a proforma with an order against it reads the same
 * as one with nothing booked at all, which is exactly the row whose status
 * picker is now frozen: the lock had no visible cause, because the status that
 * would have explained it was never set.
 *
 * The guard is `syncProformaOrdered`'s own, copied rather than imported —
 * `documentChain.ts` imports `db` from this file. Keep the two in step. It is
 * forward-only and never touches `cancelled`, and it fills
 * `status_before_ordered` as the live path does, so deleting the order still
 * puts the proforma back where booking found it. Idempotent: `in_production`
 * is not in the guard, so a second boot moves nothing.
 */
const booked = db.prepare(
  `UPDATE proforma_invoices
      SET status_before_ordered = status, status = 'in_production'
    WHERE order_id IS NOT NULL
      AND status IN ('draft', 'sent', 'order_confirmed', 'advance_received')`
).run();
if (Number(booked.changes) > 0) {
  console.warn(`proforma_invoices: ${booked.changes} row(s) with an order booked moved to Sales Order Generated.`);
}

/*
 * Receipts already booked, given a row of their own (2026-09).
 *
 * How much has arrived against a purchase order used to be a sum over
 * `material_moves` grouped by material — which reported the whole quantity
 * against *every* line naming that material, and nothing at all against a line
 * naming none. `po_receipts` answers it per line instead. Movements booked
 * before that table existed have no row in it, so a purchase order on file
 * would read as nothing received.
 *
 * Which line a delivery was against was never recorded, because nothing could
 * record it, so it has to be inferred. A movement is **allocated across that
 * order's lines for that material, earliest line first, capped at what each
 * line ordered** — the rule `services/receivables.ts` already uses to spread an
 * advance across the invoices raised from a proforma, and for the same reason:
 * it is the reading a person would give, and it is the only one that does not
 * report a line as over-delivered while the next reads as never delivered.
 * Putting the whole quantity on the first matching line was tried and is worse:
 * measured on a three-line order, it read 1600 received against a line that
 * ordered 1000 and nothing against the line that took the other 600. Anything
 * over the total ordered lands on the last of those lines rather than being
 * dropped, because a delivery that happened is a fact.
 *
 * Idempotent by construction, in the shape the company-patterns pass uses: it
 * runs only while po_receipts is empty, and after it runs it is not.
 */
{
  const already = db.prepare('SELECT COUNT(*) AS c FROM po_receipts').get() as { c: number };
  if (Number(already.c) === 0) {
    const moves = db.prepare(
      `SELECT mm.po_id, mm.material_id, mm.date, mm.qty, mm.location_id, mm.note, mm.created_by
         FROM material_moves mm
        WHERE mm.source = 'po_receipt' AND mm.po_id IS NOT NULL
        ORDER BY mm.date, mm.id`
    ).all() as {
      po_id: number; material_id: number; date: string;
      qty: number; location_id: number | null; note: string; created_by: number | null;
    }[];
    if (moves.length) {
      const linesOf = db.prepare(
        'SELECT sort_order, COALESCE(qty, 0) AS qty FROM po_items WHERE po_id = ? AND material_id = ? ORDER BY sort_order, id'
      );
      const ins = db.prepare(
        `INSERT INTO po_receipts (po_id, po_line, date, qty, location_id, note, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      // How much of each line is still unaccounted for, as the movements are
      // walked in date order.
      const room = new Map<string, { line: number; left: number }[]>();
      let written = 0;
      for (const m of moves) {
        const key = `${m.po_id}|${m.material_id}`;
        if (!room.has(key)) {
          const lines = linesOf.all(Number(m.po_id), Number(m.material_id)) as { sort_order: number; qty: number }[];
          room.set(key, lines.map((l) => ({ line: Number(l.sort_order), left: Number(l.qty) })));
        }
        const slots = room.get(key)!;
        const write = (line: number, qty: number) => {
          ins.run(
            Number(m.po_id), line, String(m.date), qty,
            m.location_id === null ? null : Number(m.location_id),
            String(m.note ?? ''), m.created_by === null ? null : Number(m.created_by)
          );
          written++;
        };
        if (!slots.length) {
          // The line was edited away after the delivery. Position 0 keeps the
          // record rather than losing it.
          write(0, Number(m.qty));
          continue;
        }
        let rest = Number(m.qty);
        for (const slot of slots) {
          if (rest <= 0) break;
          const take = Math.min(slot.left, rest);
          if (take > 0) {
            write(slot.line, take);
            slot.left -= take;
            rest -= take;
          }
        }
        if (rest > 0) write(slots[slots.length - 1].line, rest);
      }
      console.warn(
        `po_receipts: ${moves.length} delivery/deliveries already booked were spread over ${written} line(s).`
      );
    }
  }
}

/*
 * The document's own discount (2026-11-16, the client: *"Add a discount option
 * in PI and quotation"*), on all four selling documents so the figure carries
 * along the chain rather than vanishing when an order is booked.
 *
 * Additive and 0 on every row already on file, which is what makes it safe to
 * turn on: at 0 `computeTotals` returns exactly what it returned before the
 * column existed, so the next ordinary save of any document restates nothing.
 * **No index** — the `batches.disposition` trap read before it bites: an index
 * in `schema.sql` naming a column the migration has not added yet kills the
 * boot on a database migrated from an earlier version, and nothing here needs
 * one anyway.
 */
for (const t of ['quotations', 'proforma_invoices', 'orders', 'commercial_invoices']) {
  addColumnIfMissing(t, 'discount_pct', 'REAL NOT NULL DEFAULT 0');
  // The same discount stated as money (2026-11-17); see `discountOf`.
  addColumnIfMissing(t, 'discount_flat', 'REAL NOT NULL DEFAULT 0');
  addColumnIfMissing(t, 'discount_amount', 'REAL NOT NULL DEFAULT 0');
}

/**
 * The three indexes from `schema.sql`'s own index block that name a
 * **migrated** column, and so have to be created here instead (2026-11-30).
 *
 * That file runs before any `addColumnIfMissing`, so `CREATE INDEX ... ON
 * commercial_invoices(order_id)` there would die with `no such column` on
 * every database migrated from a version before the back-pointer existed —
 * the `batches.disposition` trap, which once killed the boot outright. Caught
 * here by checking every column in that block against the migration list
 * rather than by a boot dying, which is the cheaper way round.
 *
 * These three are the chain's own walk: `dispatchProgress()` reaches an order
 * from an invoice by the invoice's own `order_id`, else backwards through its
 * proforma's, and `receivables.ts` reads a payment's. They are on the hot path
 * of every figure derived along the chain — measured on a book of 1023 order
 * lines and 301 invoices, the order book took **95s** without them and
 * **69ms** with them and the grouped `billed_lines` CTE together.
 */
db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_order ON commercial_invoices(order_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_proformas_order ON proforma_invoices(order_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id)');
/*
 * And the traded half of the same walk: every reader of a bought-in line asks
 * *what is on order for this sales order line* (`services/procurement.ts`),
 * which is a scan of `po_items` without it. Here rather than in `schema.sql`
 * for the reason the block above states — the column is a migrated one, so an
 * index naming it in that file would refuse to start on any database created
 * before today.
 */
db.exec('CREATE INDEX IF NOT EXISTS idx_po_items_order ON po_items(order_id, order_line)');

// Starter note presets so the feature is useful immediately.
const presetRow = db.prepare('SELECT id, note_presets FROM companies WHERE is_default = 1 ORDER BY id LIMIT 1').get() as
  { id: number; note_presets: string } | undefined;
if (presetRow && (!presetRow.note_presets || presetRow.note_presets === '[]')) {
  db.prepare('UPDATE companies SET note_presets = ? WHERE id = ?').run(JSON.stringify([
    { label: 'Freight & insurance clause', body: 'Price is subject to change in freight & insurance billed at actual at the time of booking and dispatch.' },
    { label: 'Quantity tolerance', body: 'Quantity Tolerance: (±) 10% in value and quantity. Packing details are subject to change.' },
    { label: 'Production plan', body: 'Production and transit plan to be finalized at the time of order placement.' },
    { label: 'Force majeure', body: "Quotation is subject to force majeure clause and subject to changes in case of any unforeseen situation which is beyond supplier's control." },
    { label: 'Jurisdiction', body: 'All disputes subject to Kolkata jurisdiction.' },
    { label: 'Billing basis', body: 'Product will be billed in tonnage as per standard weight of each product; tolerance weight is acceptable to buyer as mentioned in each product description.' },
  ]), presetRow.id);
}

/** Run fn inside a transaction; rolls back on any thrown error. */
export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

