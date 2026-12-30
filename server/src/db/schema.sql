PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  -- The legacy role. Kept, and still constrained to two values, because it is
  -- what every guard written before team_role reads — but it is **derived**
  -- from team_role in requireAuth and never written as a copy, so the two
  -- cannot disagree. See services/permissions.ts.
  role TEXT NOT NULL DEFAULT 'employee' CHECK (role IN ('manager','employee')),
  -- Which team this person is on: super_admin | sales | logistics | production
  -- | quality. No CHECK, for the reason products.product_type records — SQLite
  -- cannot ALTER one and a list of roles grows. Enforced in routes/users.ts.
  -- Blank is an un-backfilled row and is refused everything.
  team_role TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  -- Which dashboard cards this person keeps, and in what order. JSON
  -- {"hidden":[],"order":[]} of card ids; blank means the built-in layout.
  -- A display preference, so it lives on the user rather than in the browser:
  -- the same desk gets used from more than one machine.
  dashboard_layout TEXT NOT NULL DEFAULT '',
  -- Bumped whenever this account's password changes. Every token carries the
  -- version it was signed under, so raising it makes every session issued
  -- before the change stop verifying. Without it a stolen login survived the
  -- password reset meant to end it: requireAuth caught a deactivated account
  -- but had nothing to check a reset against.
  token_version INTEGER NOT NULL DEFAULT 0,
  -- Which of the six desk names on the documents is this person (Meisha,
  -- Tannistha, …). `orders.spoc` and every document's *Prepared By* are free
  -- text picked from that list, so nothing here linked an account to the
  -- person named on the paperwork — which is what "the SPOC of that order
  -- approves" needs. Blank means unlinked, which is every row on file: such an
  -- account may release any order it can see, so nobody is blocked on the day
  -- this ships, and filling it in is what makes the rule strict.
  desk_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What each team may do, where it differs from the recommended matrix.
--
-- `services/permissions.ts` holds the matrix from the client's ERP spec and is
-- where every team starts; the User Permissions page writes a row here for each
-- cell somebody re-ticks, and `services/accessPolicy.ts` lays these over it.
--
-- **Only the differences are stored**, which is what makes resetting a team a
-- DELETE, keeps "customised" meaning something, and lets a correction shipped
-- in a later release still reach a deployment that has customised a different
-- cell. A function added later therefore arrives at its recommended level
-- rather than silently `none`.
--
-- No CHECK on either `fn` or `level`, the rule products.product_type records:
-- SQLite cannot ALTER one, and both lists grow. The vocabulary is the code's —
-- accessPolicy ignores a row naming a function, level or role it does not know,
-- so nothing stored here can grant access to something that no longer exists.
-- A row against `super_admin` is inert for the same reason: that row is the way
-- back in and is never editable.
CREATE TABLE IF NOT EXISTS role_permissions (
  team_role TEXT NOT NULL,
  fn TEXT NOT NULL,
  level TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (team_role, fn)
);

-- One person's own ticks, laid over their team's (2026-10-07).
--
-- The same shape and the same rule as the table above, one level further on:
-- only the differences are stored, so a cell nobody re-ticked follows the
-- team, correcting the Sales row still reaches every Sales account that has
-- not been re-ticked itself, and "follows their team" is the absence of a row
-- rather than a copy of one that can go stale.
CREATE TABLE IF NOT EXISTS user_permissions (
  user_id INTEGER NOT NULL REFERENCES users(id),
  fn TEXT NOT NULL,
  level TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, fn)
);

-- The group's selling entities. Every document records the one that issued it,
-- so a reprint years later still carries the right name, GSTIN and letterhead.
-- Each company numbers its own documents: a GST-registered entity keeps one
-- consecutive series per GSTIN.
--
-- On an existing database this is seeded once from the old single `settings`
-- row (see db/connection.ts), which is why the columns mirror it.
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'India',
  pincode TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  gstin TEXT NOT NULL DEFAULT '',
  pan TEXT NOT NULL DEFAULT '',
  iec TEXT NOT NULL DEFAULT '',
  logo TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL DEFAULT '',
  default_terms TEXT NOT NULL DEFAULT '',
  bank_accounts TEXT NOT NULL DEFAULT '[]',
  note_presets TEXT NOT NULL DEFAULT '[]',
  arn_ref TEXT NOT NULL DEFAULT '',
  theme_color TEXT NOT NULL DEFAULT '#8b1a1a',
  quote_prefix TEXT NOT NULL DEFAULT 'QT',
  pi_prefix TEXT NOT NULL DEFAULT 'PI',
  inv_prefix TEXT NOT NULL DEFAULT 'INV',
  pl_prefix TEXT NOT NULL DEFAULT 'PL',
  quote_pattern TEXT NOT NULL DEFAULT 'QT/{FY}/{SEQ}',
  pi_pattern TEXT NOT NULL DEFAULT 'AGLO/PI/{FY}/{SEQ}',
  pi_export_pattern TEXT NOT NULL DEFAULT 'AGLO/EX/{FY}/{SEQ}',
  inv_pattern TEXT NOT NULL DEFAULT 'AP/{SEQ4}/{FY}',
  inv_export_pattern TEXT NOT NULL DEFAULT 'AP/EX/{SEQ}/{FY}',
  pl_pattern TEXT NOT NULL DEFAULT 'PL/{FY}/{SEQ}',
  order_pattern TEXT NOT NULL DEFAULT 'SO/{FY}/{SEQ}',
  order_export_pattern TEXT NOT NULL DEFAULT 'SO-EX/{FY}/{SEQ}',
  wo_pattern TEXT NOT NULL DEFAULT 'WO/{FY}/{SEQ}',
  po_pattern TEXT NOT NULL DEFAULT 'PO/{FY}/{SEQ}',
  po_import_pattern TEXT NOT NULL DEFAULT 'PO-IMP/{FY}/{SEQ}',
  -- The delivery challan that travels with the lorry. One series whatever
  -- the destination: a challan is issued for a movement, not for a sale.
  challan_pattern TEXT NOT NULL DEFAULT 'DC/{FY}/{SEQ}',
  -- The lot on the box, and the certificate that clears it.
  batch_pattern TEXT NOT NULL DEFAULT 'B/{FY}/{SEQ}',
  coa_pattern TEXT NOT NULL DEFAULT 'COA/{FY}/{SEQ}',
  -- The credit note. It splits export from domestic like the invoice it
  -- credits, and for the same reason: it is a tax document mirroring one, and
  -- a domestic number on a credit against an export invoice would break the
  -- consecutive-per-series numbering a GST return is checked against.
  cn_pattern TEXT NOT NULL DEFAULT 'CN/{FY}/{SEQ}',
  cn_export_pattern TEXT NOT NULL DEFAULT 'CN-EX/{FY}/{SEQ}',
  -- The one a document falls back to when neither it nor its customer names one.
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Superseded by `companies` above, and no longer read by anything. Kept so a
-- database migrated to multi-company can still be rolled back.
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company_name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'India',
  pincode TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  gstin TEXT NOT NULL DEFAULT '',
  pan TEXT NOT NULL DEFAULT '',
  iec TEXT NOT NULL DEFAULT '',
  logo TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL DEFAULT '',
  default_terms TEXT NOT NULL DEFAULT '',
  quote_prefix TEXT NOT NULL DEFAULT 'QT',
  pi_prefix TEXT NOT NULL DEFAULT 'PI',
  inv_prefix TEXT NOT NULL DEFAULT 'INV',
  pl_prefix TEXT NOT NULL DEFAULT 'PL',
  bank_accounts TEXT NOT NULL DEFAULT '[]',
  arn_ref TEXT NOT NULL DEFAULT '',
  theme_color TEXT NOT NULL DEFAULT '#8b1a1a',
  quote_pattern TEXT NOT NULL DEFAULT 'QT/{FY}/{SEQ}',
  pi_pattern TEXT NOT NULL DEFAULT 'AGLO/PI/{FY}/{SEQ}',
  pi_export_pattern TEXT NOT NULL DEFAULT 'AGLO/EX/{FY}/{SEQ}',
  inv_pattern TEXT NOT NULL DEFAULT 'AP/{SEQ4}/{FY}',
  inv_export_pattern TEXT NOT NULL DEFAULT 'AP/EX/{SEQ}/{FY}',
  pl_pattern TEXT NOT NULL DEFAULT 'PL/{FY}/{SEQ}',
  order_pattern TEXT NOT NULL DEFAULT 'SO/{FY}/{SEQ}',
  order_export_pattern TEXT NOT NULL DEFAULT 'SO-EX/{FY}/{SEQ}',
  wo_pattern TEXT NOT NULL DEFAULT 'WO/{FY}/{SEQ}',
  po_pattern TEXT NOT NULL DEFAULT 'PO/{FY}/{SEQ}',
  po_import_pattern TEXT NOT NULL DEFAULT 'PO-IMP/{FY}/{SEQ}',
  -- The delivery challan that travels with the lorry. One series whatever
  -- the destination: a challan is issued for a movement, not for a sale.
  challan_pattern TEXT NOT NULL DEFAULT 'DC/{FY}/{SEQ}',
  -- The lot on the box, and the certificate that clears it.
  batch_pattern TEXT NOT NULL DEFAULT 'B/{FY}/{SEQ}',
  coa_pattern TEXT NOT NULL DEFAULT 'COA/{FY}/{SEQ}',
  -- The credit note. It splits export from domestic like the invoice it
  -- credits, and for the same reason: it is a tax document mirroring one, and
  -- a domestic number on a credit against an export invoice would break the
  -- consecutive-per-series numbering a GST return is checked against.
  cn_pattern TEXT NOT NULL DEFAULT 'CN/{FY}/{SEQ}',
  cn_export_pattern TEXT NOT NULL DEFAULT 'CN-EX/{FY}/{SEQ}',
  note_presets TEXT NOT NULL DEFAULT '[]'
);
INSERT OR IGNORE INTO settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact_person TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'India',
  gstin TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  consignee TEXT NOT NULL DEFAULT '',
  notify_party TEXT NOT NULL DEFAULT '',
  notify_party_2 TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  owner_id INTEGER REFERENCES users(id),
  -- Which group entity normally invoices this customer; NULL = the default.
  company_id INTEGER REFERENCES companies(id),
  is_export INTEGER NOT NULL DEFAULT 0,
  -- In use, or taken out of use. 0 means no **new** document may name them:
  -- the pickers stop offering them and `raiseForError` refuses a create,
  -- while every quotation, order, invoice and payment already on file reads
  -- exactly as it did. Retiring rather than deleting is the normal way out
  -- here, the rule routes/masters.ts states -- a customer with any history
  -- cannot be deleted at all, so before this there was no way out.
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL DEFAULT 0,
  country_of_origin TEXT NOT NULL DEFAULT 'India',
  image TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '',
  -- Packing defaults: how the product ships and how much fills a container.
  -- The same product can exist at more than one box count, so name alone does
  -- not identify a catalogue entry — see productImport.ts.
  pcs_per_pack REAL,
  qty_20ft REAL,
  qty_40ft REAL,
  -- The shape of the goods (cap/preform/handle/other). No CHECK: SQLite
  -- cannot ALTER one, and a list whose fourth entry is "other" expects to
  -- grow. Enforced in routes/products.ts, like unit, which has none either.
  product_type TEXT NOT NULL DEFAULT 'other',
  -- Grams per piece, which is also kilograms per 1000 pieces -- the basis
  -- the catalogue is quoted, priced and recipe'd on. Nullable: blank means
  -- not recorded, which is a different claim from 0 g.
  weight_grams REAL,
  -- Good pieces a production day, for planning how long a job takes
  -- (2026-11-16). Nullable, and blank means **not stated** rather than 0: a
  -- rate of zero would make every job infinitely long.
  --
  -- It **overrides** the rate `services/outputRate.ts` measures from the
  -- shifts already booked, which is the default under it: the measurement is
  -- a mean over the days a shift was booked, so one bulk or back-dated entry
  -- pulls it up hard and somebody has to be able to say so. Blank on nearly
  -- every row, which is the measurement doing the work.
  pcs_per_day REAL,
  -- Make or buy. 1 = moulded here, so a sales order line for it raises a work
  -- order and the QC gate asks for a pass; 0 = bought in and sold on, so
  -- neither applies -- there is no job to inspect. Defaults to 1 because that
  -- is what every product on file was treated as before the flag existed.
  made_here INTEGER NOT NULL DEFAULT 1,
  -- In the catalogue, or taken out of it. 0 means the line-item and purchase
  -- pickers stop offering it, so it cannot be put on anything new; every line
  -- already carrying it is untouched, and it keeps its recipe, its
  -- specification and its stock. See customers.active beside it.
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS enquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  date TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','quoted','lost')),
  -- Who raised it. The enquiry is the front of the funnel and so the first
  -- document somebody raises for a customer who is not theirs, which is what
  -- puts that customer in their book -- see middleware/scope.ts.
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS quotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  enquiry_id INTEGER REFERENCES enquiries(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  -- The group entity issuing this document. Fixed at creation.
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  currency TEXT NOT NULL DEFAULT 'INR',
  validity_date TEXT NOT NULL DEFAULT '',
  payment_terms TEXT NOT NULL DEFAULT '',
  delivery_terms TEXT NOT NULL DEFAULT '',
  -- Printed, as the NOTES & TERMS bullets at the foot of the quotation.
  notes TEXT NOT NULL DEFAULT '',
  -- Never printed. The team's own record of how the negotiation is going.
  internal_notes TEXT NOT NULL DEFAULT '',
  freight REAL NOT NULL DEFAULT 0,
  insurance REAL NOT NULL DEFAULT 0,
  inco_terms TEXT NOT NULL DEFAULT '',
  container_count TEXT NOT NULL DEFAULT '',
  prepared_by TEXT NOT NULL DEFAULT '',
  tax_type TEXT NOT NULL DEFAULT 'none' CHECK (tax_type IN ('none','cgst_sgst','igst')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','negotiating','accepted','rejected','expired')),
  -- Where to put a quotation back if its validity is extended. Filled only
  -- when services/quotationExpiry.ts expires it, so one marked expired by hand
  -- has nothing remembered and stays expired. Same mechanism, same reasoning,
  -- as status_before_paid on an invoice and status_before_completed on an order.
  status_before_expired TEXT NOT NULL DEFAULT '',
  is_export INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  approval_status TEXT NOT NULL DEFAULT 'not_submitted' CHECK (approval_status IN ('not_submitted','pending','approved','rejected')),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT NOT NULL DEFAULT '',
  approval_note TEXT NOT NULL DEFAULT '',
  column_config TEXT NOT NULL DEFAULT '{}',
  -- The document's own discount, off the lines before tax (2026-11-16, the
  -- client: *"Add a discount option in PI and quotation"*). A percentage
  -- rather than a lump sum, because that is what is negotiated and because it
  -- follows a corrected quantity instead of quietly becoming the wrong
  -- fraction of it; `discount_amount` is what `computeTotals` stamped it at,
  -- the way `subtotal` and `tax_total` below are.
  --
  -- Not a charge line, which is how freight is entered: freight is a separate
  -- supply and wants a rate of its own, where a discount reduces the goods'
  -- own value and so follows their own rates. See `computeTotals`.
  --
  -- On all four selling documents and not only the two that offer the field,
  -- so the figure carries along the chain: an order booked from a discounted
  -- proforma whose total jumped back up would contradict the document the
  -- buyer paid the advance against.
  discount_pct REAL NOT NULL DEFAULT 0,
  -- The same discount stated as money rather than as a rule, and it wins
  -- where it is stated. `discount_amount` is neither: it is what
  -- `computeTotals` worked the discount out at, stamped like `subtotal`.
  discount_flat REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  subtotal REAL NOT NULL DEFAULT 0,
  tax_total REAL NOT NULL DEFAULT 0,
  grand_total REAL NOT NULL DEFAULT 0,
  superseded_by INTEGER REFERENCES quotations(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS quotation_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL DEFAULT 0,
  tax_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '',
  packs REAL,
  pcs_per_pack REAL,
  total_pcs REAL,
  -- Loadability, copied from the catalogue when the product is picked so an
  -- old document keeps the figures it was quoted on.
  qty_20ft REAL,
  qty_40ft REAL,
  -- A charge, not goods: freight, insurance, tooling, a testing fee. It bills at
  -- its own price and is left out of every quantity column and total.
  is_charge INTEGER NOT NULL DEFAULT 0,
  custom1 TEXT NOT NULL DEFAULT '',
  custom2 TEXT NOT NULL DEFAULT '',
  custom3 TEXT NOT NULL DEFAULT '',
  -- Optional photo for this line (base64 data URL); printed on quotations.
  image TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- The order book: what the customer has committed to buy, tracked from intake
-- through production to dispatch. Sits between quotation and proforma invoice.
-- `coa_required` (2026-10-21, the client: *"COA is compulsory for only export
-- order. It is required for only some specific domestic orders so for domestic
-- I was thinking we can add a option when creating sale order whether COA is
-- required."*) is read **only on a domestic order**: an export one always
-- requires a certificate, so a tick there would be a control that can only be
-- wrong. Additive and 0 by default, which is every order on file — and since
-- an export order needs no tick to be covered, nothing already booked for
-- export escapes the rule by predating the column.
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  date TEXT NOT NULL,
  quotation_id INTEGER REFERENCES quotations(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  -- The group entity issuing this document. Fixed at creation.
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  is_export INTEGER NOT NULL DEFAULT 0,
  -- Whether a Certificate of Analysis is demanded before these goods may go.
  -- Read on a **domestic** order only: an export one always needs one, so a
  -- tick there would be a control that can only ever be wrong. See the note
  -- above the table.
  coa_required INTEGER NOT NULL DEFAULT 0,
  order_through TEXT NOT NULL DEFAULT '',
  spoc TEXT NOT NULL DEFAULT '',
  po_number TEXT NOT NULL DEFAULT '',
  po_date TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  tax_type TEXT NOT NULL DEFAULT 'none' CHECK (tax_type IN ('none','cgst_sgst','igst')),
  payment_terms TEXT NOT NULL DEFAULT '',
  freight REAL NOT NULL DEFAULT 0,
  insurance REAL NOT NULL DEFAULT 0,
  inco_terms TEXT NOT NULL DEFAULT '',
  container_count TEXT NOT NULL DEFAULT '',
  advance_due REAL NOT NULL DEFAULT 0,
  advance_amount REAL NOT NULL DEFAULT 0,
  advance_received_date TEXT NOT NULL DEFAULT '',
  destination TEXT NOT NULL DEFAULT '',
  -- The port the goods are discharged at, on an export order. Named to match
  -- the proforma and the invoice rather than the export sheet's "Dest Port",
  -- so one word means one thing along the chain and the prefill can carry it.
  -- Order-level, not per line: measured across 141 proformas in the desk's own
  -- export tracker, the port never once differed between lines of the same
  -- document — it is repeated on every line there because a flat sheet has no
  -- other way to say it. `destination` above stays the domestic delivery town.
  port_of_discharge TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL DEFAULT '',
  freight_terms TEXT NOT NULL DEFAULT '',
  promised_date TEXT NOT NULL DEFAULT '',
  scheduled_date TEXT NOT NULL DEFAULT '',
  revised_date TEXT NOT NULL DEFAULT '',
  actual_production_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','scheduled','in_production','ready','partially_dispatched','completed','cancelled')),
  -- Superseded by status_before_auto below, and kept only because dropping a
  -- column is not an additive change. It held the status from before the
  -- shipping record closed the order; the replacement holds the same thing for
  -- every rung of the ladder rather than for `completed` alone.
  status_before_completed TEXT NOT NULL DEFAULT '',
  -- The status a person last chose, remembered while the recorded facts are
  -- holding the order above it. Empty means the status on this row is their
  -- own — which is what keeps a deliberately short-shipped order closed, and
  -- what stops an early `ready` being dragged back down. See
  -- services/orderStatus.ts.
  status_before_auto TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  column_config TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER REFERENCES users(id),
  -- The document's own discount. See the note on `quotations.discount_pct`.
  discount_pct REAL NOT NULL DEFAULT 0,
  -- The same discount stated as money rather than as a rule, and it wins
  -- where it is stated. `discount_amount` is neither: it is what
  -- `computeTotals` worked the discount out at, stamped like `subtotal`.
  discount_flat REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  subtotal REAL NOT NULL DEFAULT 0,
  tax_total REAL NOT NULL DEFAULT 0,
  grand_total REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL DEFAULT 0,
  tax_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '',
  packs REAL,
  pcs_per_pack REAL,
  total_pcs REAL,
  -- Loadability, copied from the catalogue when the product is picked so an
  -- old document keeps the figures it was quoted on.
  qty_20ft REAL,
  qty_40ft REAL,
  -- A charge, not goods: freight, insurance, tooling, a testing fee. It bills at
  -- its own price and is left out of every quantity column and total.
  is_charge INTEGER NOT NULL DEFAULT 0,
  supplier TEXT NOT NULL DEFAULT '',
  scheduled_date TEXT NOT NULL DEFAULT '',
  dispatched_date TEXT NOT NULL DEFAULT '',
  custom1 TEXT NOT NULL DEFAULT '',
  custom2 TEXT NOT NULL DEFAULT '',
  custom3 TEXT NOT NULL DEFAULT '',
  -- Optional photo for this line (base64 data URL); printed on quotations.
  image TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS proforma_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  date TEXT NOT NULL,
  quotation_id INTEGER REFERENCES quotations(id),
  order_id INTEGER REFERENCES orders(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  -- The group entity issuing this document. Fixed at creation.
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  consignee TEXT NOT NULL DEFAULT '',
  -- Where the goods actually go, when that is not the billing address.
  -- Blank on all three means "same as the buyer"; the ship-to block is
  -- printed only when one of them is filled in. GST wants the delivery
  -- party's own name and registration stated on a domestic document.
  ship_to_name TEXT NOT NULL DEFAULT '',
  ship_to_gstin TEXT NOT NULL DEFAULT '',
  notify_party TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  freight REAL NOT NULL DEFAULT 0,
  insurance REAL NOT NULL DEFAULT 0,
  lead_time TEXT NOT NULL DEFAULT '',
  bank_account TEXT NOT NULL DEFAULT '',
  inco_terms TEXT NOT NULL DEFAULT '',
  payment_terms TEXT NOT NULL DEFAULT '',
  delivery_terms TEXT NOT NULL DEFAULT '',
  validity_date TEXT NOT NULL DEFAULT '',
  is_export INTEGER NOT NULL DEFAULT 0,
  country_of_origin TEXT NOT NULL DEFAULT '',
  port_of_loading TEXT NOT NULL DEFAULT '',
  port_of_discharge TEXT NOT NULL DEFAULT '',
  final_destination TEXT NOT NULL DEFAULT '',
  container_count TEXT NOT NULL DEFAULT '',
  partial_shipment TEXT NOT NULL DEFAULT 'Not Allowed',
  po_number TEXT NOT NULL DEFAULT '',
  po_date TEXT NOT NULL DEFAULT '',
  notify_party_2 TEXT NOT NULL DEFAULT '',
  method_of_despatch TEXT NOT NULL DEFAULT '',
  quantity_tolerance TEXT NOT NULL DEFAULT '',
  hs_code TEXT NOT NULL DEFAULT '',
  prepared_by TEXT NOT NULL DEFAULT '',
  -- Printed, as the remarks on the proforma itself.
  remarks TEXT NOT NULL DEFAULT '',
  -- Never printed. The team's own record, the same field quotations have had
  -- from the beginning and proformas never did.
  internal_notes TEXT NOT NULL DEFAULT '',
  tax_type TEXT NOT NULL DEFAULT 'none' CHECK (tax_type IN ('none','cgst_sgst','igst')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','order_confirmed','advance_received','in_production','cancelled')),
  -- Where to put the proforma back if the order booked from it is deleted.
  -- Filled only when syncProformaOrdered sets 'in_production', so an empty
  -- value means somebody put it there themselves and it stays.
  status_before_ordered TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  approval_status TEXT NOT NULL DEFAULT 'not_submitted' CHECK (approval_status IN ('not_submitted','pending','approved','rejected')),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT NOT NULL DEFAULT '',
  approval_note TEXT NOT NULL DEFAULT '',
  column_config TEXT NOT NULL DEFAULT '{}',
  -- The document's own discount. See the note on `quotations.discount_pct`.
  discount_pct REAL NOT NULL DEFAULT 0,
  -- The same discount stated as money rather than as a rule, and it wins
  -- where it is stated. `discount_amount` is neither: it is what
  -- `computeTotals` worked the discount out at, stamped like `subtotal`.
  discount_flat REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  subtotal REAL NOT NULL DEFAULT 0,
  tax_total REAL NOT NULL DEFAULT 0,
  grand_total REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS pi_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pi_id INTEGER NOT NULL REFERENCES proforma_invoices(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL DEFAULT 0,
  tax_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '',
  packs REAL,
  pcs_per_pack REAL,
  total_pcs REAL,
  -- Loadability, copied from the catalogue when the product is picked so an
  -- old document keeps the figures it was quoted on.
  qty_20ft REAL,
  qty_40ft REAL,
  -- A charge, not goods: freight, insurance, tooling, a testing fee. It bills at
  -- its own price and is left out of every quantity column and total.
  is_charge INTEGER NOT NULL DEFAULT 0,
  custom1 TEXT NOT NULL DEFAULT '',
  custom2 TEXT NOT NULL DEFAULT '',
  custom3 TEXT NOT NULL DEFAULT '',
  -- Optional photo for this line (base64 data URL); printed on quotations.
  image TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS commercial_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  date TEXT NOT NULL,
  pi_id INTEGER REFERENCES proforma_invoices(id),
  order_id INTEGER REFERENCES orders(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  -- The group entity issuing this document. Fixed at creation.
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  consignee TEXT NOT NULL DEFAULT '',
  -- Where the goods actually go, when that is not the billing address.
  -- Blank on all three means "same as the buyer"; the ship-to block is
  -- printed only when one of them is filled in. GST wants the delivery
  -- party's own name and registration stated on a domestic document.
  ship_to_name TEXT NOT NULL DEFAULT '',
  ship_to_gstin TEXT NOT NULL DEFAULT '',
  notify_party TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  freight REAL NOT NULL DEFAULT 0,
  insurance REAL NOT NULL DEFAULT 0,
  shipping_details TEXT NOT NULL DEFAULT '',
  bank_account TEXT NOT NULL DEFAULT '',
  inco_terms TEXT NOT NULL DEFAULT '',
  payment_terms TEXT NOT NULL DEFAULT '',
  is_export INTEGER NOT NULL DEFAULT 0,
  country_of_origin TEXT NOT NULL DEFAULT '',
  port_of_loading TEXT NOT NULL DEFAULT '',
  port_of_discharge TEXT NOT NULL DEFAULT '',
  final_destination TEXT NOT NULL DEFAULT '',
  notify_party_2 TEXT NOT NULL DEFAULT '',
  method_of_despatch TEXT NOT NULL DEFAULT '',
  lot_no TEXT NOT NULL DEFAULT '',
  prepared_by TEXT NOT NULL DEFAULT '',
  -- What the buyer ordered against, as it prints on this document. Both are
  -- optional and both are *typed*, which is what makes them different from
  -- `pi_id` directly above: that is the link, and these are references the
  -- desk states where the chain cannot answer -- a proforma raised before
  -- this app, an order placed against paper, the imported backlog. Blank,
  -- each falls back to the linked proforma exactly as the document always
  -- printed, so nothing already raised changes. See `piReference` in
  -- `services/pdf.ts`, which owns the first of the two for both documents
  -- that print it.
  pi_ref TEXT NOT NULL DEFAULT '',
  po_ref TEXT NOT NULL DEFAULT '',
  -- The LUT/ARN this shipment was cleared under. Per invoice, not per company:
  -- a fresh reference is obtained for each export consignment.
  arn_ref TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT '',
  -- When the balance falls due. Typed on the invoice tracker; blank means
  -- "on arrival" and the tracker shows the shipment's ETA in its place.
  due_date TEXT NOT NULL DEFAULT '',
  tax_type TEXT NOT NULL DEFAULT 'none' CHECK (tax_type IN ('none','cgst_sgst','igst')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','final','dispatched','paid')),
  -- What the status was when the payment record promoted it to 'paid', so that
  -- deleting a mis-keyed payment puts back what was there rather than guessing.
  -- See services/invoiceStatus.ts.
  status_before_paid TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  approval_status TEXT NOT NULL DEFAULT 'not_submitted' CHECK (approval_status IN ('not_submitted','pending','approved','rejected')),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT NOT NULL DEFAULT '',
  approval_note TEXT NOT NULL DEFAULT '',
  column_config TEXT NOT NULL DEFAULT '{}',
  -- The document's own discount. See the note on `quotations.discount_pct`.
  discount_pct REAL NOT NULL DEFAULT 0,
  -- The same discount stated as money rather than as a rule, and it wins
  -- where it is stated. `discount_amount` is neither: it is what
  -- `computeTotals` worked the discount out at, stamped like `subtotal`.
  discount_flat REAL NOT NULL DEFAULT 0,
  discount_amount REAL NOT NULL DEFAULT 0,
  subtotal REAL NOT NULL DEFAULT 0,
  tax_total REAL NOT NULL DEFAULT 0,
  grand_total REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES commercial_invoices(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL DEFAULT 0,
  tax_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '',
  packs REAL,
  pcs_per_pack REAL,
  total_pcs REAL,
  -- Loadability, copied from the catalogue when the product is picked so an
  -- old document keeps the figures it was quoted on.
  qty_20ft REAL,
  qty_40ft REAL,
  -- A charge, not goods: freight, insurance, tooling, a testing fee. It bills at
  -- its own price and is left out of every quantity column and total.
  is_charge INTEGER NOT NULL DEFAULT 0,
  custom1 TEXT NOT NULL DEFAULT '',
  custom2 TEXT NOT NULL DEFAULT '',
  custom3 TEXT NOT NULL DEFAULT '',
  -- Optional photo for this line (base64 data URL); printed on quotations.
  image TEXT NOT NULL DEFAULT '',
  -- Which **order line** this line bills, stated rather than inferred from its
  -- own position (2026-12-29). An order shipped in two containers is invoiced
  -- once per consignment, so a commercial invoice carries only *some* of the
  -- order's lines and its own positions are no longer the order's — the same
  -- reason `despatch_items.order_line` and `work_orders.order_line` exist.
  --
  -- **Nullable, and NULL means "use my position"**, which is every invoice
  -- raised before this: `NOT NULL DEFAULT 0` would have an existing row claim
  -- order line 0 rather than say nothing. Read everywhere through
  -- `invoiceOrderLine`/`INVOICE_ORDER_LINE_SQL` in `services/documentChain.ts`,
  -- never off this column directly.
  order_line INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS packing_lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  date TEXT NOT NULL,
  invoice_id INTEGER REFERENCES commercial_invoices(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  -- The group entity issuing this document. Fixed at creation.
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  shipping_marks TEXT NOT NULL DEFAULT '',
  -- The container this list travelled in (2026-09-20), mandatory on an
  -- export. One list is still one container -- what changed on 2026-12-01 is
  -- that an invoice has a **set** of them, one per container, each numbered
  -- from its own series. See services/packing.ts.
  container_no TEXT NOT NULL DEFAULT '',
  -- How the consignment travelled, as the customs grid states it -- FCL, LCL,
  -- By Sea (2026-11-03). Blank falls back to the invoice's method of despatch
  -- at render time, which is what both documents printed before this column,
  -- so nothing already on file changes. The commercial invoice reads it back
  -- for its own cell, or the two pages of one file could disagree.
  shipment_type TEXT NOT NULL DEFAULT '',
  -- What the Invoice Reference block prints, typed (2026-09-20). Blank means
  -- derived from the linked invoice at render time, as it always was.
  invoice_reference TEXT NOT NULL DEFAULT '',
  lot_no TEXT NOT NULL DEFAULT '',
  remarks TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  column_config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS packing_list_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  packing_list_id INTEGER NOT NULL REFERENCES packing_lists(id) ON DELETE CASCADE,
  hsn_code TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'unit',
  -- How much of this line is in **this container** (2026-12-01), in whatever
  -- unit the line's own Quantity column prints: pieces on a piece basis,
  -- kilos on a weight one, boxes on a box one. NULL is silence, and the rule
  -- over it is per list rather than per row -- a list where no row states one
  -- prints every line at the invoice's own quantity, which is every list on
  -- file. See services/packing.ts, which owns both halves of that.
  packed_qty REAL,
  packages TEXT NOT NULL DEFAULT '',
  dimensions TEXT NOT NULL DEFAULT '',
  gross_weight REAL NOT NULL DEFAULT 0,
  net_weight REAL NOT NULL DEFAULT 0,
  -- Mirrors the invoice line. Nothing is packed against a freight charge, so
  -- the row is kept (the two lists match by index) but never printed.
  is_charge INTEGER NOT NULL DEFAULT 0,
  -- Kept but unwritten: a per-line container lasted one commit (2026-09-20)
  -- before the client said the number is the whole list's — see
  -- packing_lists.container_no. Dropping a column is not additive.
  container_no TEXT NOT NULL DEFAULT '',
  custom1 TEXT NOT NULL DEFAULT '',
  custom2 TEXT NOT NULL DEFAULT '',
  custom3 TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- What comes back, and what the buyer is credited for it (2026-09-10).
--
-- Scrap gave a condemned lot a decision to record, and immediately exposed
-- the hole beside it: `dispositionError` refuses to rule on a lot that has
-- gone to the customer, saying in as many words that bad goods already
-- delivered are a *return* and this app has no shape for one. This is that
-- shape.
--
-- **A credit note is the document, and the return is what most of them are
-- for.** Two things could have been built -- a physical goods-inward record
-- mirroring `despatches`, and a money document mirroring the invoice -- and
-- one of them would have been useless on its own: recording that 5,000 pieces
-- came back while the invoice goes on demanding the money for them is the
-- silent under-reporting this codebase refuses everywhere else. Under GST a
-- sales return *is* a credit note (s.34), stated against the original invoice,
-- so there is one document rather than two records to reconcile.
--
-- `invoice_id` is therefore NOT NULL, unlike `despatches.invoice_id` which is
-- nullable precisely because a lorry can leave before the paperwork. The
-- asymmetry is real: goods can go before they are billed, but nothing can be
-- credited before it is billed -- there is no balance to reduce, no tax to
-- reverse and nothing for `receivables.ts` to hang the credit on. Goods that
-- come back before they were invoiced are simply not invoiced.
--
-- Currency, tax type, export flag and customer are **copied from that invoice
-- on every save and never read from the body**: a credit note that taxed
-- differently from the document it credits would be a second opinion about
-- the same supply, and the copy cannot drift because `exportChangeError`
-- freezes the invoice's own flag once it is numbered.
CREATE TABLE IF NOT EXISTS credit_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  date TEXT NOT NULL,
  invoice_id INTEGER NOT NULL REFERENCES commercial_invoices(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  -- The group entity issuing it. Taken from the invoice, like everything else.
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  -- Why there is a credit, and the only field on this row that changes what
  -- the rest of the app does with it.
  --
  --   return     -- goods came back. The quantities come off what the order
  --                line counts as dispatched, so a line credited in full is
  --                open again and the order stops reading Completed over
  --                goods sitting in the yard.
  --   adjustment -- money only: a rate agreed down after the fact, a short
  --                shipment settled, a discount. Nothing physical moved, so
  --                nothing may touch the dispatched figure.
  --
  -- No CHECK, the rule `products.product_type` states -- SQLite cannot ALTER
  -- one, and this list expects to grow (a rate difference and a post-sale
  -- discount are already arguably two things). The route answers 400 naming
  -- what it accepts.
  kind TEXT NOT NULL DEFAULT 'return',
  -- Free text, and the only part of a credit nobody can reconstruct later --
  -- the same reason `batches.disposition_note` exists.
  reason TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  tax_type TEXT NOT NULL DEFAULT 'none' CHECK (tax_type IN ('none','cgst_sgst','igst')),
  is_export INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  prepared_by TEXT NOT NULL DEFAULT '',
  -- Where returned goods arrived, for the finished-goods ledger. Nullable:
  -- a return nobody placed lands in the "plant not recorded" bucket rather
  -- than at a guessed plant. Meaningless on an adjustment.
  location_id INTEGER REFERENCES locations(id),
  -- There is deliberately **no status ladder**. A credit note is issued once
  -- and that is the whole of its life: it is never sent, negotiated, part
  -- shipped or paid. What it does have is approval, and that carries the
  -- weight a status would -- see below.
  approval_status TEXT NOT NULL DEFAULT 'not_submitted' CHECK (approval_status IN ('not_submitted','pending','approved','rejected')),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT NOT NULL DEFAULT '',
  approval_note TEXT NOT NULL DEFAULT '',
  column_config TEXT NOT NULL DEFAULT '{}',
  subtotal REAL NOT NULL DEFAULT 0,
  tax_total REAL NOT NULL DEFAULT 0,
  grand_total REAL NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_credit_notes_invoice ON credit_notes(invoice_id);
CREATE INDEX IF NOT EXISTS idx_credit_notes_customer ON credit_notes(customer_id);

-- The same columns as `invoice_items`, because a credit note line *is* an
-- invoice line being taken back and is prefilled from one. `sort_order` is
-- load-bearing: position is how a credit line reaches the invoice line it
-- credits and thence the order line, the index rule the whole chain uses.
CREATE TABLE IF NOT EXISTS credit_note_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  credit_note_id INTEGER NOT NULL REFERENCES credit_notes(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  hsn_code TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price REAL NOT NULL DEFAULT 0,
  tax_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '',
  packs REAL,
  pcs_per_pack REAL,
  total_pcs REAL,
  qty_20ft REAL,
  qty_40ft REAL,
  is_charge INTEGER NOT NULL DEFAULT 0,
  custom1 TEXT NOT NULL DEFAULT '',
  custom2 TEXT NOT NULL DEFAULT '',
  custom3 TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_credit_note_items_note ON credit_note_items(credit_note_id);

-- Which identified lots came back on this credit note -- `despatch_batches`
-- read the other way, and the fact that lets `dispositionError` finally rule
-- on a lot that has been to the customer and returned. The same shape for
-- the same reasons: a link and nothing else, no order line (the batch's job
-- names it), no quantity (the credit line already states the pieces, and a
-- per-lot split would be a second set of figures with nothing to reconcile
-- them against), hanging off the note rather than its items because those
-- are deleted and reinserted on every save.
CREATE TABLE IF NOT EXISTS credit_note_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  credit_note_id INTEGER NOT NULL REFERENCES credit_notes(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES batches(id),
  UNIQUE (credit_note_id, batch_id)
);

CREATE INDEX IF NOT EXISTS idx_credit_note_batches_note ON credit_note_batches(credit_note_id);
-- The reverse question -- did this lot come back -- is the one scrap asks.
CREATE INDEX IF NOT EXISTS idx_credit_note_batches_batch ON credit_note_batches(batch_id);

-- Finished goods: the one thing the ledger stores (2026-09-11). On hand is
-- derived -- made, less dispatched, plus returned, over records that already
-- exist for their own reasons -- and this table holds what cannot be: an
-- opening balance, and a count that disagreed with the record. Signed, like
-- material_moves; per product and per plant, like the raw-material ledger.
-- See services/finishedGoods.ts.
CREATE TABLE IF NOT EXISTS fg_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  location_id INTEGER REFERENCES locations(id),
  date TEXT NOT NULL,
  qty REAL NOT NULL,
  -- 'opening' for stock that predates the record, 'count' for a stock take,
  -- 'other' for anything else -- no CHECK, the rule products.product_type
  -- states; enforced in the route.
  reason TEXT NOT NULL DEFAULT 'count',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_fg_adjustments_product ON fg_adjustments(product_id, location_id);

CREATE TABLE IF NOT EXISTS followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('enquiry','quotation','proforma','invoice','general')),
  doc_id INTEGER,
  customer_id INTEGER REFERENCES customers(id),
  due_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  -- Who raised the chase, and the day it was actually closed. Together these
  -- are what makes "who spoke to which customer, and when" answerable at all;
  -- `created_at` only ever said when the reminder was written down.
  created_by INTEGER REFERENCES users(id),
  done_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pi_id INTEGER REFERENCES proforma_invoices(id),
  invoice_id INTEGER REFERENCES commercial_invoices(id),
  -- An advance banked against the sales order itself, for the order that has
  -- no proforma behind it: a backlog loaded from a spreadsheet has none, and
  -- money taken up front against such an order has to be credited somewhere
  -- or the invoice raised later asks the customer for it a second time.
  -- Exactly one of the three links is set; see `services/receivables.ts`.
  order_id INTEGER REFERENCES orders(id),
  customer_id INTEGER REFERENCES customers(id),
  date TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  method TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One running series per company, doc type and fiscal year. An existing
-- database keyed only on (doc_type, year) is rebuilt into this shape by
-- db/connection.ts — SQLite cannot alter a primary key in place.
CREATE TABLE IF NOT EXISTS sequences (
  company_id INTEGER NOT NULL DEFAULT 1,
  doc_type TEXT NOT NULL,
  year INTEGER NOT NULL,
  next_num INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (company_id, doc_type, year)
);

-- The unique indexes on document numbers are created in db/connection.ts, not
-- here: this file runs first on every boot, so an existing database holding
-- duplicates would fail to start before anything could clean them up.

/* ==================================================================
   Production masters
   ------------------------------------------------------------------
   The factory side of the app. Everything physical — stock, work
   orders, despatches — names a location, because the real order desk
   despatches from two plants (Jungalpur and PACK SKRL).
   ================================================================== */

-- A plant or godown. Stock is held per location, never pooled.
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  -- Retired rather than deleted, so old work orders keep their plant.
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who we buy from. order_items.supplier stays free text; purchase orders
-- point here.
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact_person TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  gstin TEXT NOT NULL DEFAULT '',
  payment_terms TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who carries it. "Self" is nearly half of the real despatches, so it is
-- seeded rather than typed every time.
CREATE TABLE IF NOT EXISTS transporters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Raw material and packing. Unit is the stock unit (kg for resin, pcs for
-- cartons) and is what every ledger entry for this material is read in.
CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'resin' CHECK (category IN ('resin','masterbatch','packing','other')),
  unit TEXT NOT NULL DEFAULT 'kg',
  hsn_code TEXT NOT NULL DEFAULT '',
  -- Below this, the material wants reordering. 0 = no level set.
  reorder_level REAL NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Moulding machines, belonging to a plant.
CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  location_id INTEGER REFERENCES locations(id),
  type TEXT NOT NULL DEFAULT 'moulding' CHECK (type IN ('moulding','assembly','other')),
  -- A machine is the production line (2026-11-24, the client's own answer when
  -- asked what a "line" is). These two are what make it one for planning:
  -- how many shifts a day it runs, and how long it stands idle between a
  -- colour change. Both default to behaving exactly as the plant did before
  -- they existed -- two shifts is this desk's own pattern (their COA reads
  -- 05032026A+B) and a changeover of 0 costs nothing.
  shifts_per_day INTEGER NOT NULL DEFAULT 2,
  changeover_mins INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

/*
 * **The shift plan** (2026-11-24): what one line is making, in one shift, on
 * one day -- and which work orders that run is for.
 *
 * This is the only thing in the whole product-wise planning hierarchy that is
 * *stored*. Product and colour above it are read off the order lines, and a
 * job already is one order line, so those reconcile by construction. What no
 * record could answer is **which line runs what, when** -- so `production_runs`
 * holds it, and nothing else does.
 *
 * **A run's product and colour are derived from its allocations, never
 * stored.** That is the rule the Work Orders grid already follows about a
 * colour, and here it is what makes a run mean something: `runError` refuses a
 * run whose jobs disagree about either, so "one run is one changeover" is true
 * by construction rather than by a column somebody keeps in step.
 */
CREATE TABLE IF NOT EXISTS production_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  -- The line. `machines` IS the line list (2026-11-24, the client's own
  -- answer), which is also why no column had to be added to a work order.
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  -- 'A' or 'B' -- see services/shifts.ts. No CHECK, the rule
  -- products.product_type states: SQLite cannot ALTER one, and a vocabulary
  -- that may grow a third shift must not need the table rebuilt.
  shift TEXT NOT NULL DEFAULT 'A',
  /*
   * Whether the shift has been run and signed off: '' or 'done' (2026-11-24).
   *
   * **This is what gives a shortfall back to the planner.** A run's allocation
   * is a claim on a work order, so while it stands the job reads as planned
   * even if the shift made half of it -- and the missing half would be
   * committed to a slot that has already passed. Closing the run drops its
   * allocations out of what counts as planned; what was actually made is
   * already in the shift book, so the difference reappears in the queue by
   * construction and the scheduler puts it in a later shift. No second record
   * of a shortfall, and nothing to keep in step.
   *
   * The allocation is **kept rather than trimmed to actual**, so what was
   * planned and what was made stay two facts and the run can still be read
   * against itself. No CHECK, the rule products.product_type states.
   */
  status TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

/*
 * What that run is making, and for whom.
 *
 * **One row per work order**, so a run serving three of them is three rows --
 * which is how *"one production batch fulfils multiple work orders"* is
 * expressed without a quantity ever belonging to two jobs. The client's
 * reconciliation rule 4 (never duplicate a quantity) is therefore structural
 * rather than a check somebody has to remember: an allocation names exactly
 * one job, and a job's whole commitment is the sum of its own rows.
 */
CREATE TABLE IF NOT EXISTS run_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES production_runs(id) ON DELETE CASCADE,
  work_order_id INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  -- Pieces of this run that are for this job. Pieces, not billing units: the
  -- floor counts pieces, as work_orders.qty_planned does.
  qty_planned REAL NOT NULL DEFAULT 0
);

-- Both tables are new here, so their indexes belong in this file: the
-- batches.disposition trap is about an index naming a column that a migration
-- adds, and there is no migration to race.
CREATE INDEX IF NOT EXISTS idx_runs_date ON production_runs(date);
CREATE INDEX IF NOT EXISTS idx_runs_line ON production_runs(machine_id, date);
CREATE INDEX IF NOT EXISTS idx_alloc_run ON run_allocations(run_id);
CREATE INDEX IF NOT EXISTS idx_alloc_job ON run_allocations(work_order_id);
-- The index on production_entries(run_id) is NOT here: this file runs top to
-- bottom and that table is created five hundred lines further down, so an
-- index naming it from up here kills the boot. It lives in connection.ts with
-- the migration that adds the column -- the batches.disposition trap, met
-- again from the other direction.

/*
 * Days the plant does not run (2026-11-24).
 *
 * The client's answer on 2026-11-16 was that the plant runs **seven days**,
 * which is why `layOutQueue` has no working-day calendar and its arithmetic is
 * plain addition. The planning brief then asked for working days and holidays,
 * so this is the smallest thing that answers both: a list that is **empty by
 * default**, so every date the scheduler produces is exactly what it produced
 * before until somebody adds a day to it.
 *
 * Plant-wide rather than per line: a shut-down here is a holiday or a
 * maintenance day, and a line that is down on its own is retired or has its
 * shifts set to zero. `active` is what the generic master list reads, so a
 * shut-down entered by mistake is retired rather than deleted.
 */
CREATE TABLE IF NOT EXISTS plant_shutdowns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Moulds. `cavities` is recorded because it is worth knowing, and is
-- deliberately not used for any capacity arithmetic.
CREATE TABLE IF NOT EXISTS moulds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  cavities INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What was done to make it: assembly, camera inspection, moulding. A job names
-- one, the way it names a machine and a mould, and the QC checks against that
-- job inherit it.
CREATE TABLE IF NOT EXISTS processes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The recipe: what one product consumes, per 1000 pieces.
--
-- Per 1000 because that is the basis the whole catalogue is priced and
-- quoted on. A 119 g preform is 119000 g — i.e. 119 kg — per 1000 pieces.
-- A product with no rows here has *no recipe*, which is not the same as
-- needing nothing; every reader must say so rather than showing zero.
CREATE TABLE IF NOT EXISTS product_materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  qty_per_1000 REAL NOT NULL DEFAULT 0,
  -- Expected process loss, added on top of the requirement.
  wastage_pct REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_product_materials_product ON product_materials(product_id);

-- The recipe as it stood when the job was raised.
--
-- `product_materials` is live and editable, so a job read through it is costed
-- against whatever the recipe says *today* — correct a resin quantity in March
-- and every open job silently restates what it needs. That is production
-- drift, and the fix is the one this codebase already applies twice: copy the
-- numbers onto the record at the moment it is made. `qc_results` copies the
-- tolerance so tightening a spec cannot retroactively fail a batch, and
-- `material_moves.rate` stamps what a unit cost on arrival so editing a
-- purchase order cannot rewrite what the stock in the shed cost.
--
-- Only the figures are copied, not the material's name or unit: those live on
-- `materials`, which is a master that gets corrected rather than revised, and
-- a job wanting the old spelling of a material is nobody's requirement.
--
-- **No rows is not "needs nothing".** A job raised before this existed has
-- none, and so does one raised for a product that had no recipe at the time —
-- both fall back to the live recipe, so nothing already on file changes its
-- answer and a recipe added later still reaches the jobs that had none.
CREATE TABLE IF NOT EXISTS work_order_materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_order_id INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  qty_per_1000 REAL NOT NULL DEFAULT 0,
  wastage_pct REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_work_order_materials_wo ON work_order_materials(work_order_id);

/* What to measure on this product, and what counts as good. The QC spec the
   demo made the case for: dimensions per SKU, plus the visual checks a
   multicolour range needs. Like the recipe, it is a short list rewritten
   whole. */
CREATE TABLE IF NOT EXISTS product_qc_params (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  -- Whose specification this is. NULL is the product's default, which is what
  -- every job is judged against unless its customer has one of their own —
  -- and a customer's rows **replace** the default rather than merging with it,
  -- so there is one list on screen and one on the report. Dimensions and
  -- tolerances genuinely differ between customers for the same part.
  customer_id INTEGER REFERENCES customers(id),
  name TEXT NOT NULL,
  -- 'numeric' takes a measurement and compares it to the tolerance below.
  -- 'boolean' is the eye: colour match, flash, short shot — pass or fail.
  kind TEXT NOT NULL DEFAULT 'numeric' CHECK (kind IN ('numeric','boolean')),
  -- Observed as a **min and a max across the batch** rather than as one
  -- reading, which is how Aglo's own cap certificates record every dimension:
  -- "Closure O/D 50.26 – 50.45" against a 50.00–51.00 window. A flag rather
  -- than a third `kind`, because that column carries a CHECK and SQLite cannot
  -- ALTER one -- the reason `users.team_role` is a column of its own. It is
  -- also the truer shape: a range is a numeric characteristic, observed
  -- differently, not a different kind of characteristic. Meaningless on a
  -- boolean and ignored there.
  ranged INTEGER NOT NULL DEFAULT 0,
  -- Which block of the certificate this characteristic belongs under —
  -- '' , 'visual', 'dimensional' or 'fitment' (2026-10-21, the client having
  -- sent their own 48mm cap certificate: *"The format should be like this"*).
  -- Their paper prints three tables of different shapes rather than one flat
  -- list, and nothing in a specification could say which block a parameter
  -- was in, so no layout change alone could produce it.
  --
  -- **No CHECK constraint**, the rule `products.product_type` states: SQLite
  -- cannot ALTER one, and a vocabulary that may grow a fourth block must not
  -- need the table rebuilt. The route validates instead and answers 400
  -- naming what it accepts.
  --
  -- **'' is not a fourth section, it is silence** — every parameter on file
  -- the day this lands — and the documents read it as such: with nothing
  -- sectioned they print the single table they always did, so no certificate
  -- already issued changes.
  section TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  -- Either end may be open: a wall thickness can have a floor and no ceiling.
  min_value REAL,
  max_value REAL,
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_product_qc_params_product ON product_qc_params(product_id);

/* ---------------------------------------------------------------------------
   A COLOUR, AS ONE CUSTOMER KNOWS IT, AND WHAT IT IS MADE OF
   (2026-12-28: "Colour to be defined for customer with detailed composition --
   each product could have colour, vendor and dosages %".)

   Colour was a word and nothing else: `color TEXT` on eight tables, mandatory
   on every goods line of the four selling documents, printed on all four PDFs
   and on the COA, and resolved everywhere by COALESCE(NULLIF(oi.color, ''),
   p.color, ''). So the book knew a line was "Bisleri Blue" and nothing about
   what Bisleri Blue *is* -- which masterbatch, at what dosage, from whom. Two
   customers' "Blue" were the same word with nothing to tell them apart.

   Everything the answer needs already existed and was not joined up: a
   masterbatch is an ordinary `materials` row (category 'masterbatch'), a
   vendor an ordinary `suppliers` row, and `products.weight_grams` is grams a
   piece -- which is also kilograms per 1000, the basis a dosage percentage
   turns into a quantity on.

   **Reference only** (the client's own choice): nothing here feeds the
   material requirement, the shortfall, Raw Material Required or a purchase
   order. Masterbatch goes on being bought exactly as it was. Feeding the
   requirement later is an addition rather than a rewrite.
   --------------------------------------------------------------------------- */
CREATE TABLE IF NOT EXISTS customer_colors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- CASCADE: a colour is reference data about this buyer and goes with them.
  -- Deliberately **not** added to the customers delete guard -- a customer
  -- with any history already cannot be deleted at all, so the guard would
  -- only ever fire on a buyer who has nothing else on file.
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  -- As the documents spell it. Matched **case-insensitively** against the free
  -- text on an order line, which is the join between the free-text world the
  -- documents live in and the defined world: a line typed "bisleri blue" finds
  -- "Bisleri Blue". Nothing on file is rewritten and nothing is refused for
  -- not matching -- a colour nobody has defined simply has no composition,
  -- which is the `hasRecipe: false` rule.
  name TEXT NOT NULL,
  -- Pantone/RAL, or the buyer's own reference for the shade they approved.
  shade_ref TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  -- Retiring is the way out, the rule routes/masters.ts states. A retired
  -- colour is not matched, so a line still naming it reads as undefined
  -- rather than picking up a composition nobody stands behind.
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_customer_colors_customer ON customer_colors(customer_id);

/* What that colour is made of.

   `product_id` NULL means **any product**: a component naming a product is
   that product's, one naming none applies wherever this colour is used. So a
   customer with one blue across twenty products writes one row rather than
   twenty, and `compositionFor` resolves it with `paramsFor`'s own rule read
   one level down -- the rows naming this product, else the rows naming no
   product. Never merged, so there is nothing to reason about. */
CREATE TABLE IF NOT EXISTS customer_color_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  color_id INTEGER NOT NULL REFERENCES customer_colors(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  -- The masterbatch. Not restricted to category 'masterbatch': a colour is
  -- occasionally carried by a pigmented resin or a dyed additive, and the
  -- category is a filing label rather than a rule -- the editor's picker
  -- offers the colour categories first and the save accepts any material.
  material_id INTEGER NOT NULL REFERENCES materials(id),
  -- The approved source for this shade; blank = not stated.
  --
  -- `materials` deliberately has **no** supplier column, and purchasing.ts
  -- says why: "a material is not the property of one supplier, and writing
  -- one on would make the second quote for the same resin look like a
  -- different material." True of resin and not of a shade -- a buyer approves
  -- a particular masterbatch from a particular house, and another vendor's
  -- "same" blue is a re-approval. So this is a statement of *specification*,
  -- where `lastPurchaseByMaterial` goes on deriving where we happen to buy.
  supplier_id INTEGER REFERENCES suppliers(id),
  -- Per cent of the **piece's total weight** (the client's own answer, and the
  -- industry norm): 2% of a 119 g preform is 2.38 g a piece, so 2.38 kg per
  -- 1000. That kilogram figure is derived by `kgPer1000` and never stored,
  -- and reads **null, not zero**, where the product has no weight recorded --
  -- "nobody has said" being a different claim from "needs none".
  dosage_pct REAL NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_customer_color_items_color ON customer_color_items(color_id);

/* One inspection of a job: a few pieces off the machine, measured. */
CREATE TABLE IF NOT EXISTS qc_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The job inspected -- or **nothing**, where this is the arrival inspection
  -- of goods bought in (2026-12-29). Such a check is always a *final* one, so
  -- it names its lot through `batch_id` below and reaches the delivery from
  -- there; it needs no column of its own. NOT NULL until then, relaxed by
  -- `relaxNotNull` in `db/connection.ts` for the reason `batches` was.
  work_order_id INTEGER REFERENCES work_orders(id) ON DELETE CASCADE,
  -- Naming a batch is what makes a check a **final** one: the spec's two
  -- levels are in-process (shift-wise, against the job) and final (against a
  -- completed lot, the check a COA is issued on). One nullable column carries
  -- both rather than a second vocabulary that could disagree with it.
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT '',
  -- How many pieces were looked at. Not a quantity of production; a sample.
  sample_size REAL,
  inspector TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_qc_checks_wo ON qc_checks(work_order_id);

/* One measurement. The tolerance is copied here from the parameter as the
   check is recorded, for the same reason material_moves.rate is stamped at
   receipt: tightening a spec next month must not retroactively fail a batch
   that passed against the spec in force at the time. Pass/fail is derived
   from these two columns and never stored. */
CREATE TABLE IF NOT EXISTS qc_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id INTEGER NOT NULL REFERENCES qc_checks(id) ON DELETE CASCADE,
  -- ON DELETE SET NULL, not a hard reference: a characteristic can be taken
  -- off a specification, and a reading of it must survive that. Everything
  -- needed to read one is copied below, so nothing printed depends on the
  -- link -- but the correction page reads an unlinked reading as a check
  -- nobody specified, so it is not merely a convenience either. The write
  -- keeps a surviving characteristic's id rather than reinserting the list
  -- (PUT /products/:id/qc-params), and `withResolvedParams` reads the
  -- readings already orphaned back against the list in force.
  param_id INTEGER REFERENCES product_qc_params(id) ON DELETE SET NULL,
  -- Kept so a result still reads after its parameter is renamed or removed.
  name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'numeric',
  -- Copied like the name and the tolerance, and for the same reason: a
  -- certificate already issued must go on printing under the block it was
  -- issued under, however the specification is re-sectioned afterwards.
  section TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  -- The measurement: a dimension, or 1/0 for a visual check. On a ranged
  -- characteristic it is the **lowest** piece observed and `value_max` the
  -- highest; on every other it stands alone and `value_max` is NULL.
  value REAL,
  value_max REAL,
  -- Copied from the parameter as the tolerance is, so a result still reads
  -- as what it was after the specification is rewritten.
  ranged INTEGER NOT NULL DEFAULT 0,
  /*
   * **Complied** — it conforms, and nobody wrote a figure down (2026-10-21,
   * the client: *"in some cases we just write complied"*, which is what their
   * own certificates do on a characteristic checked rather than measured).
   *
   * A different claim from both of its neighbours, and the distinction is the
   * whole reason it is a column of its own. `na` says the characteristic does
   * not apply and is **no verdict**; a blank says nobody reached it; this says
   * it applies, it was looked at, and it conforms — so `resultOk` answers
   * **true** and it is a pass with no number behind it.
   *
   * What that hands over, stated rather than implied: a line can clear the QC
   * gate on somebody's assertion rather than on a measurement. That is what
   * the paper already did, and the check records who asserted it and when.
   */
  complied INTEGER NOT NULL DEFAULT 0,
  /*
   * The words, where words are what was written (2026-10-21, the client:
   * *"add the fitment text too"*). Aglo's own fitment block reads *Ok*, *No
   * leakage found*, *Ok* — not Pass, Pass, Pass — and the verdict beside it
   * is still the pass/fail the reading decides.
   *
   * It **replaces the wording and never the verdict**: blank prints exactly
   * what this app always printed, so nothing on file moves.
   */
  observation TEXT NOT NULL DEFAULT '',
  /*
   * **Not applicable** — a recorded answer, and a different claim from a
   * blank. Aglo's preform certificate carries three: acetaldehyde content,
   * overall migration and colour migration are all "NA" for that part.
   *
   * Until this they could not be told from "nobody got to it", because a
   * blank row was dropped before the insert and simply did not exist — so the
   * certificate printed twelve lines where the paper prints fifteen. It is
   * **not a verdict**: `resultOk` answers null, so an NA neither passes nor
   * fails and a check made of nothing else has decided nothing.
   */
  na INTEGER NOT NULL DEFAULT 0,
  min_value REAL,
  max_value REAL,
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_qc_results_check ON qc_results(check_id);

/* ==================================================================
   Production
   ------------------------------------------------------------------
   A work order is one job on the floor: make this much of this line
   of this sales order. Progress is never stored — it is the sum of
   the day entries below, the same rule dispatch and receivables use.
   ================================================================== */

CREATE TABLE IF NOT EXISTS work_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  -- Every job belongs to a sales order, which is also what decides who may
  -- see it: the scope rules run through the order's customer. Make-to-stock
  -- would need its own answer to that and is deliberately not modelled yet.
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  -- Position of the order line this job is against — the same index-matching
  -- rule syncPackingList() and dispatchProgress() use.
  order_line INTEGER NOT NULL DEFAULT 0,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  -- Pieces to make. Pieces, not billing units: the floor counts pieces.
  qty_planned REAL NOT NULL DEFAULT 0,
  location_id INTEGER REFERENCES locations(id),
  machine_id INTEGER REFERENCES machines(id),
  mould_id INTEGER REFERENCES moulds(id),
  process_id INTEGER REFERENCES processes(id),
  planned_start TEXT NOT NULL DEFAULT '',
  planned_end TEXT NOT NULL DEFAULT '',
  -- When the job is actually going to run, where that is no longer the plan.
  -- The original stays put — what was promised and what is now expected are
  -- two facts, and overwriting the first loses the slip. Everything that reads
  -- a job's date reads the one that stands (`JOB_START`/`JOB_END` in
  -- services/production.ts): the revised one where set, else the original.
  revised_start TEXT NOT NULL DEFAULT '',
  revised_end TEXT NOT NULL DEFAULT '',
  -- The status in place before booked output raised this job above it, and ''
  -- whenever the status on the row is a person's own. See services/jobStatus.ts
  -- -- the same memory `orders.status_before_auto` keeps, one document down.
  status_before_auto TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned','released','running','paused','done','cancelled')),
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_work_orders_order ON work_orders(order_id);

-- One shift's output. Several rows a day is normal, and deleting one has to
-- reduce the progress — which it does, because progress is only ever a sum.
-- A production run: what one job made, in one identifiable lot.
--
-- The spec calls this a "Finished Goods Batch" and asks that an invoice line
-- trace back to one. It hangs off the **work order** rather than standing on
-- its own, because that is the only batch this app can honestly hold: there is
-- no finished-goods ledger to pick a free-standing lot out of, and a batch
-- whose quantity nothing produced would be a number with no facts under it.
-- Through the job it reaches the order line, the order, the customer and the
-- product, which is the whole of the traceability chain §3 asks for.
--
-- **Almost nothing here is stored.** The quantity is the sum of the shift
-- entries filed against it, and whether it passed is read from its final
-- check's own readings — the rule `production.ts` and `qc.ts` both state. What
-- is stored is the COA, because issuing one is an act rather than an
-- observation: somebody cleared this lot on a date under a number.
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  /*
   * The job that made this lot -- or, since 2026-12-29, **nothing**, where the
   * lot is a delivery of goods bought in rather than made here and
   * `po_receipt_id` below names it instead. Exactly one of the two is set.
   *
   * It was NOT NULL until then, which is why a traded line could not be
   * certified at all: `made_here = 0` raises no job, so there was nothing for
   * a batch to hang off. `relaxNotNull` in `db/connection.ts` rebuilds the
   * table on an existing database; see the note there for why that is the
   * second non-additive migration in this project and how it is guarded.
   *
   * **Every reader that joins `work_orders` INNER therefore ignores a traded
   * lot by construction** -- the dispatch gate, the invoice gate, rework and
   * scrap, credit-note returns -- which is exactly the behaviour chosen when
   * this landed: the certificate is paper for the buyer and gates nothing.
   */
  work_order_id INTEGER REFERENCES work_orders(id) ON DELETE CASCADE,
  -- The delivery this lot is, where it was bought in. See work_order_id above.
  po_receipt_id INTEGER REFERENCES po_receipts(id) ON DELETE CASCADE,
  -- When the run started, or the goods arrived. A made lot's output is dated
  -- per shift entry; a bought-in one's quantity is the receipt's.
  date TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  -- The Certificate of Analysis. Blank until a final check has passed and
  -- somebody issues one; never re-issued, the rule every document number in
  -- this app follows, since the certificate may already be with the customer.
  coa_no TEXT NOT NULL DEFAULT '',
  coa_date TEXT NOT NULL DEFAULT '',
  coa_issued_by INTEGER REFERENCES users(id),
  /*
   * **Whether the certificate has been issued or only drafted** (2026-10-24,
   * the client: *"When we withdraw a COA, the COA should go to draft mode so
   * that we can make changes and do not have to make the whole thing
   * again"*). Withdrawing used to clear the number, the date and the
   * approver, which dissolved the group -- `coa_no` *is* what holds several
   * lots together -- so the certificate vanished off the register and had to
   * be reassembled lot by lot from the Batches tab. A draft keeps all of it
   * and says only that it has not gone out.
   *
   * `'draft'` or `''`, and **silence means issued**: every row already on
   * file reads `''` beside a number it really was issued under, so a database
   * that predates this column behaves exactly as it did and there is nothing
   * to backfill -- the rule `users.token_version` reads version 0 by.
   *
   * So a lot carries a certificate when `coa_no <> '' AND coa_status <>
   * 'draft'`, which is `certifiedSql` in `services/qc.ts` and `cleared` on a
   * `Batch`. **A draft certifies nothing**: the QC gate holds the line, the
   * lorry is refused and the invoice is blocked, or draft mode would be a way
   * around the specification's own Hard Stop. No CHECK, the rule
   * `products.product_type` states.
   */
  coa_status TEXT NOT NULL DEFAULT '',
  /*
   * **The buyer's own reference for this order** (2026-10-22, the client:
   * *"Buyer order - Should be editable - capture PI number or PO number (but
   * no SO number)"*). Their own certificate carries *BUYER'S ORDER NO.:
   * AGLO/EX/25-26/150*, which is the proforma the buyer ordered against.
   *
   * **Stored, because it is a choice rather than an observation**: which of
   * the two references a given buyer recognises is something the desk knows
   * and the record does not. Blank falls back to the proforma behind the
   * order, then to the customer's own PO number — and **never to the sales
   * order**, which is this company's internal number and means nothing to the
   * person reading the certificate.
   */
  coa_buyer_order TEXT NOT NULL DEFAULT '',
  -- What this buyer asked to see on the page: a JSON list of {label, value},
  -- parsed at the boundary like `bank_accounts`. Blank on every certificate
  -- that asks for nothing extra, which is every one issued before 2026-10-27.
  coa_extra TEXT NOT NULL DEFAULT '',
  /*
   * Which header cells this certificate prints, and what was typed over the
   * record on the ones that allow it: a JSON `{hidden: [], values: {}}`,
   * parsed at the boundary like `column_config` and never trusted as
   * vocabulary -- a key this build does not know is passed over rather than
   * taking a PDF route down with it.
   *
   * **Only the differences are stored**, so blank means the header this app
   * has always drawn, which is every certificate issued before 2026-10-31,
   * and a cell added in a later release arrives drawn rather than silently
   * suppressed. `services/coaHeader.ts` owns the list and the rules.
   */
  coa_header TEXT NOT NULL DEFAULT '',
  -- The second signatory. Both of Aglo's certificates carry *Prepared by* and
  -- *Approved by*, and this is the one header fact that cannot be derived from
  -- anything else on file -- the first is the account that issued it, which
  -- `coa_issued_by` already records. A name rather than a user, because the
  -- person who signs need not have a login.
  coa_approved_by TEXT NOT NULL DEFAULT '',
  -- What was decided about a lot that failed its final check: '' (nothing yet),
  -- 'rework' or 'scrapped'. The specification's own two words -- *"initiating
  -- rework or scrap procedures"* -- and no third, because the state a third
  -- would name is already what '' means: failed, and nobody has decided. There
  -- is no CHECK for the reason `products.product_type` has none, SQLite being
  -- unable to ALTER one; the route holds the vocabulary instead.
  --
  -- A decision, so it is stored, and stored the way the COA beside it is --
  -- who, when, and why. Whether a lot *passed* stays derived from its checks;
  -- what somebody chose to do about it could never be.
  disposition TEXT NOT NULL DEFAULT '',
  disposition_date TEXT NOT NULL DEFAULT '',
  disposition_by INTEGER REFERENCES users(id),
  disposition_note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_batches_work_order ON batches(work_order_id);
-- The index on `disposition` is created in `connection.ts`, not here, for the
-- reason the unique document-number indexes are: this file runs FIRST on every
-- boot, before any `addColumnIfMissing` has run, so indexing a column that a
-- database migrated from an earlier version does not have yet refuses to start
-- the app at all. Measured -- it did, with "no such column: disposition".

/*
 * One shift's output of one product in one colour (2026-12-15, asked for as a
 * "Daily Production" module on the Product Planning page).
 *
 * Until this, **all production was booked straight against one job** --
 * `production_entries.work_order_id` is NOT NULL -- so the floor had to decide
 * which customer a shift's goods belonged to before it could write the shift
 * down, and there was no such thing as unallocated output. That is the
 * make-to-stock gap `work_orders.order_id` names in its own comment above.
 *
 * A lot is what the line made. **Which customer gets it is a separate act**,
 * and an allocation is written as an ordinary `production_entries` row
 * carrying `lot_id` back to here -- which is what keeps the nineteen services
 * that read the shift book through `work_order_id` correct without one of
 * them being touched.
 *
 * **The good quantity is derived, never stored**: produced less rejected, the
 * rule every figure in this app follows about a number it can work out. So is
 * what is still unallocated -- the good quantity less the allocations -- which
 * is why a lot's quantity can never be counted twice.
 */
CREATE TABLE IF NOT EXISTS production_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  -- Morning / Evening / Night, and free text behind the list: an entry typed
  -- before this build is kept as it stands. See services/shifts.ts.
  shift TEXT NOT NULL DEFAULT '',
  product_id INTEGER NOT NULL REFERENCES products(id),
  -- Matched exactly against the order line's colour when allocating, which is
  -- why the form offers the colours actually on order rather than free text.
  color TEXT NOT NULL DEFAULT '',
  -- Nullable, as a job's is: plant came off the work order form on 2026-09-25,
  -- so output with no plant lands in the same "not recorded" bucket.
  location_id INTEGER REFERENCES locations(id),
  -- Gross off the machine, and the scrap in it. Good = produced - rejected.
  qty_produced REAL NOT NULL DEFAULT 0,
  qty_rejected REAL NOT NULL DEFAULT 0,
  remarks TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_production_lots_date ON production_lots(date);

CREATE TABLE IF NOT EXISTS production_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_order_id INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  -- Which lot this shift's output went into. Nullable: every entry booked
  -- before batches existed has none, and a job need not be batched at all.
  batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL,
  /*
   * The planned run this output was booked against (2026-11-24).
   *
   * Nullable, so every entry booked before the board existed is untouched and
   * output can still be booked against a job with no run at all -- which is
   * what `POST /work-orders/:id/entries` has always done.
   *
   * **ON DELETE SET NULL, never CASCADE.** Deleting a *plan* must not delete
   * what was actually made: the shift book is the record of the floor, and a
   * planner tidying the board is not saying a day's production never
   * happened. The entry simply stops naming a run.
   */
  run_id INTEGER REFERENCES production_runs(id) ON DELETE SET NULL,
  /*
   * The daily production lot this row is an allocation of (2026-12-15), or
   * NULL where output was booked straight against the job -- which is every
   * entry before today and still the quick path when there is one job.
   *
   * **ON DELETE CASCADE, the opposite of `run_id` above**, and the difference
   * is worth stating: a run was a *plan*, so deleting one must not delete what
   * was made, where an allocation *is* that lot's goods. Deleting the lot
   * takes its allocations with it and each job's made figure falls by exactly
   * what it was given -- the rule services/production.ts already states about
   * deleting a mis-keyed shift.
   */
  lot_id INTEGER REFERENCES production_lots(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  shift TEXT NOT NULL DEFAULT '',
  qty_ok REAL NOT NULL DEFAULT 0,
  qty_reject REAL NOT NULL DEFAULT 0,
  -- Minutes the line was down in this shift. Asked for in the planning brief
  -- and recorded nowhere before; 0 on every entry on file, which is honest --
  -- nobody was asked, so nobody said.
  downtime_mins INTEGER NOT NULL DEFAULT 0,
  operator TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_production_entries_wo ON production_entries(work_order_id);

/* ==================================================================
   Material
   ------------------------------------------------------------------
   One ledger, signed. Stock on hand is the sum of the moves for a
   material at a location — there is no stock column anywhere, so a
   figure can never disagree with the movements that produced it, and
   every kilo is traceable to a receipt, an issue or an adjustment.
   ================================================================== */

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL,
  company_id INTEGER NOT NULL DEFAULT 1 REFERENCES companies(id),
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  -- Where it is to be delivered; receipts default here.
  location_id INTEGER REFERENCES locations(id),
  date TEXT NOT NULL,
  expected_date TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  tax_type TEXT NOT NULL DEFAULT 'igst' CHECK (tax_type IN ('none','cgst_sgst','igst')),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','sent','part_received','received','cancelled')),
  payment_terms TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  -- Bought from abroad. Not `is_export`: on a purchase the foreign party is
  -- the seller, so the word would name the wrong side of the table. It picks
  -- the import numbering series, and is fixed once a number has been issued.
  is_import INTEGER NOT NULL DEFAULT 0,
  -- The header the supplier reads, off Aglo's own purchase order. `ship_to`
  -- is text rather than the location alone: the plant says where it goes, the
  -- address says who signs for it, and the two are not always the same words.
  attn TEXT NOT NULL DEFAULT '',
  vendor_ref TEXT NOT NULL DEFAULT '',
  ship_to TEXT NOT NULL DEFAULT '',
  -- Bill-to and the two registrations (2026-09-20, the client: "Ship to with
  -- GST no and Bill To with GST No is required"). Blank means the issuing
  -- company's own address and GSTIN print, and for ship-to the plant.
  bill_to TEXT NOT NULL DEFAULT '',
  bill_to_gstin TEXT NOT NULL DEFAULT '',
  ship_to_gstin TEXT NOT NULL DEFAULT '',
  inco_terms TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL DEFAULT '',
  ship_via TEXT NOT NULL DEFAULT '',
  packing TEXT NOT NULL DEFAULT '',
  subtotal REAL NOT NULL DEFAULT 0,
  tax_total REAL NOT NULL DEFAULT 0,
  -- Tax collected at source: a percentage of the whole, not of a line, which
  -- is why it is a header field and not a line's tax_pct. computeTotals owns
  -- the arithmetic; 0 means the document does not carry it and nothing prints.
  tcs_pct REAL NOT NULL DEFAULT 0,
  -- Which optional columns this order prints, the way the four selling
  -- documents carry theirs (2026-09-23: "Option to select columns in purchase
  -- order like proforma").
  column_config TEXT NOT NULL DEFAULT '{}',
  tcs_amount REAL NOT NULL DEFAULT 0,
  grand_total REAL NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS po_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  -- What is being bought. At most one of these is set; neither is a free-text
  -- line, which has always been legal. A product because Aglo buys finished
  -- and semi-finished goods in as well as resin — the reference purchase order
  -- this was built against is for preforms.
  material_id INTEGER REFERENCES materials(id),
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL DEFAULT '',
  -- The colour bought (2026-09-20, the client: "Add Colour column"), filled
  -- from the catalogue when a product is picked and typed over where the
  -- supplier's word differs. Display only, as on every other item table.
  color TEXT NOT NULL DEFAULT '',
  -- A photo of the line (2026-09-20, "add a column to insert image"), base64
  -- and downscaled on the client like every other item table's; the
  -- catalogue's when a product is picked. The audit trail never records it.
  image TEXT NOT NULL DEFAULT '',
  qty REAL,
  unit TEXT NOT NULL DEFAULT 'kg',
  -- Packing, as the supplier states it: cartons/bags, and what is in one.
  -- Same three columns and the same meaning as every other item table, so
  -- billedQty derives the quantity for a piece-priced line exactly as it does
  -- on a quotation.
  packs REAL,
  pcs_per_pack REAL,
  total_pcs REAL,
  rate REAL NOT NULL DEFAULT 0,
  tax_pct REAL NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  -- The sales order line this is bought **for** (2026-12-08: traded goods had
  -- no dates, no stock and no way to be released, because nothing tied a
  -- purchase to the order that needed it). Both nullable, and blank on almost
  -- every line: buying resin against the factory-wide shortfall is the
  -- ordinary case and is unchanged. `order_line` is the line's **position**,
  -- like every other link in this chain. See services/procurement.ts.
  order_id INTEGER REFERENCES orders(id),
  order_line INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_po_items_po ON po_items(po_id);

/* What arrived against one purchase order line.

   Two records, one transaction, two different questions: this is *what came in
   against this order*, and material_moves is *what that did to the stock*.
   Received is derived from here alone, so the two can never disagree about the
   first question — and a line naming a product can have progress at all, which
   it could not while received was a sum over a materials-only ledger.

   Keyed by line **position**, not po_items.id: saving a purchase order deletes
   and reinserts every line, so a row id does not survive an edit. Position
   matching is this codebase's rule everywhere else — work_orders.order_line,
   dispatchProgress, syncPackingList. */
CREATE TABLE IF NOT EXISTS po_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  po_line INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  qty REAL NOT NULL,
  location_id INTEGER REFERENCES locations(id),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_po_receipts_po ON po_receipts(po_id);

-- The ledger. `qty` is signed: positive in, negative out. How much has been
-- received against a purchase order is therefore a sum over these rows, not a
-- column on the order that someone has to remember to update.
CREATE TABLE IF NOT EXISTS material_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  material_id INTEGER NOT NULL REFERENCES materials(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  date TEXT NOT NULL,
  qty REAL NOT NULL,
  -- What a unit was worth **coming in**, stamped at the time of the movement.
  -- NULL on the way out: an issue is valued at the running average, which is a
  -- reading of the ledger and so is derived, never stored. NULL is also what a
  -- receipt booked before costing existed carries — unknown, not free.
  --
  -- Stamped rather than read back through `po_id` later, because editing a
  -- purchase order after delivery would otherwise rewrite what the stock in
  -- the shed cost.
  rate REAL,
  source TEXT NOT NULL DEFAULT 'adjustment'
    CHECK (source IN ('opening','po_receipt','issue','return','adjustment','transfer')),
  -- What caused it, where there is something to point at. A transfer between
  -- plants is two rows, out of one and into the other.
  po_id INTEGER REFERENCES purchase_orders(id),
  work_order_id INTEGER REFERENCES work_orders(id),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

/* ==================================================================
   Despatch
   ------------------------------------------------------------------
   The physical record of goods leaving a plant — the Despatch sheet
   the order desk keeps, roughly 465 lines a month. Separate from the
   invoice on purpose: a lorry can leave before the invoice is raised,
   and the sheet shows that it regularly does.

   The invoice remains the money truth. These rows say what went out
   the gate, and the Dispatch tab shows both so a mismatch is visible
   rather than quietly reconciled.
   ================================================================== */

CREATE TABLE IF NOT EXISTS despatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  -- Which plant it left from. The sheet's "From" column: Jungalpur, PACK SKRL.
  location_id INTEGER REFERENCES locations(id),
  date TEXT NOT NULL,
  destination TEXT NOT NULL DEFAULT '',
  transporter_id INTEGER REFERENCES transporters(id),
  -- Consignment note / LR number, and the vehicle. Filled on 33 of 465 real
  -- lines, so both are optional by design rather than by omission.
  cn_no TEXT NOT NULL DEFAULT '',
  vehicle_no TEXT NOT NULL DEFAULT '',
  -- Free text: the real sheet says things like "5-6 Days". Kept for the
  -- domestic lorry; a sea shipment states a real `eta` below instead.
  tentative_delivery TEXT NOT NULL DEFAULT '',
  -- The sea leg. A domestic despatch leaves these blank and states cn_no and
  -- vehicle_no above; an export states these and usually not those. Modelled
  -- on the export shipment sheet, which carries one row per container.
  bl_no TEXT NOT NULL DEFAULT '',
  container_no TEXT NOT NULL DEFAULT '',
  -- Real dates, unlike tentative_delivery: an arrivals view has to sort and
  -- count down, which "5-6 Days" cannot do.
  etd TEXT NOT NULL DEFAULT '',
  eta TEXT NOT NULL DEFAULT '',
  -- Whether the shipping documents have reached the buyer, and how they went.
  -- The buyer cannot clear the goods without them, which is why this is
  -- tracked separately from the goods themselves. No CHECK: the vocabulary is
  -- enforced in the route, for the reason products.product_type gives — SQLite
  -- cannot ALTER one and a list like this expects to grow.
  docs_status TEXT NOT NULL DEFAULT '',
  docs_method TEXT NOT NULL DEFAULT '',
  docs_date TEXT NOT NULL DEFAULT '',
  -- Which shipping line carried it, and where to track it online. The line is
  -- a code from `services/carriers.ts` -- **picked, never derived from the
  -- container prefix**, which names the owner of the box rather than the line
  -- (see that file). Free text behind the picker, the `unitOptions` rule, so a
  -- line the list does not hold can still be named; it then prints without a
  -- link unless `tracking_url` gives it one. A pasted link always wins, which
  -- is what covers a forwarder's house bill or an air waybill -- neither of
  -- which any carrier site can look up.
  carrier TEXT NOT NULL DEFAULT '',
  tracking_url TEXT NOT NULL DEFAULT '',
  freight_terms TEXT NOT NULL DEFAULT '',
  -- The delivery challan's own number, claimed when the trip is recorded.
  -- Despatches deliberately had no number of their own -- the desk sheet
  -- identifies a trip by its CN or its invoice -- but a challan is a document
  -- that travels with the goods and has to be serially numbered to be one.
  -- Blank on every trip recorded before the challan existed.
  challan_no TEXT NOT NULL DEFAULT '',
  -- Nullable: the goods can go before the paperwork catches up.
  invoice_id INTEGER REFERENCES commercial_invoices(id),
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_despatches_order ON despatches(order_id);

CREATE TABLE IF NOT EXISTS despatch_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  despatch_id INTEGER NOT NULL REFERENCES despatches(id) ON DELETE CASCADE,
  -- Position of the order line, the index-matching rule used throughout.
  order_line INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  -- Pieces, and the boxes they went in — the sheet records both.
  qty REAL,
  packs REAL,
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_despatch_items_despatch ON despatch_items(despatch_id);

-- Which identified lots physically went on this trip — the last leg of the
-- traceability chain, and the one fact along it that cannot be derived. Where
-- a batch came from is already answerable (batch -> work order -> order line
-- -> order -> customer -> product); which of them somebody actually put on
-- the lorry is known only to whoever loaded it.
--
-- **A link and nothing else.** No order line, because a batch names a work
-- order which names the line, so storing it again would be a second copy that
-- could disagree. And no quantity: the despatch line already records the
-- pieces sent for that line, and splitting them across lots would be a second
-- set of figures with nothing to reconcile them against — the "how much of
-- this lot is left" question belongs to a finished-goods ledger, which this
-- app does not have and does not pretend to.
--
-- Hangs off the despatch rather than the despatch *item* because
-- `despatch_items` is deleted and reinserted on every save, so a child of a
-- row that does not survive a save is a link that does not either.
CREATE TABLE IF NOT EXISTS despatch_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  despatch_id INTEGER NOT NULL REFERENCES despatches(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES batches(id),
  -- One lot is named once on one trip; naming it twice says nothing further.
  UNIQUE (despatch_id, batch_id)
);

CREATE INDEX IF NOT EXISTS idx_despatch_batches_despatch ON despatch_batches(despatch_id);
-- The reverse question — where did this lot go — is the one a recall asks.
CREATE INDEX IF NOT EXISTS idx_despatch_batches_batch ON despatch_batches(batch_id);

-- The sales desk releasing finished goods to Logistics (2026-10-08, the
-- client: *"When a product is ready, it should be first be approved by the
-- SPOC of that order, if he approves then it should go to ready to dispatch
-- tab so that logistic person can record dispatch"*).
--
-- **An approval is an act, so it is stored** — the line `batches.coa_no`, the
-- scrap decision and `fg_adjustments` all sit on. Everything else about the
-- Ready to dispatch queue is derived and must stay so; this one row is the
-- only part of it a person performs.
--
-- Keyed on (order, line), the position the whole chain is keyed on, so there
-- is one row per line and re-approving rewrites it rather than accumulating.
--
-- `approved_qty` is **cumulative pieces cleared for dispatch**, not a flag. A
-- flag would silently release everything made afterwards, which is the one
-- thing the client's "when a product is made … first be approved" rules out:
-- make more and the excess is awaiting the desk again, while what was already
-- released stays released. Withdrawing is lowering it (to 0 deletes the row);
-- goods already gone are unaffected, the arithmetic flooring at what was sent.
CREATE TABLE IF NOT EXISTS dispatch_approvals (
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_line INTEGER NOT NULL,
  approved_qty REAL NOT NULL DEFAULT 0,
  -- Who signed it off, and when. The account rather than the SPOC name: the
  -- name on the order is one of six desk names and says whose order it is,
  -- where this says who actually pressed the button.
  approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_at TEXT NOT NULL DEFAULT (datetime('now')),
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (order_id, order_line)
);

CREATE INDEX IF NOT EXISTS idx_material_moves_material ON material_moves(material_id, location_id);
CREATE INDEX IF NOT EXISTS idx_material_moves_po ON material_moves(po_id);
CREATE INDEX IF NOT EXISTS idx_material_moves_wo ON material_moves(work_order_id);

-- Who changed what, and when (2026-08). Append-only: nothing updates or
-- deletes a row here, which is the whole point of keeping one.
--
-- `user_name` is stored beside `user_id` on purpose. A user can be deleted,
-- and "someone who no longer works here raised this credit note" is exactly
-- the sentence the log exists to be able to say — the same reason a document
-- LEFT JOINs its company rather than requiring one.
--
-- `changes` is a JSON array of {field, from, to}, holding only the fields that
-- actually differed. A password hash is never read, and a value too long to be
-- worth keeping (a base64 logo) is recorded as changed without its content.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name TEXT NOT NULL DEFAULT '',
  -- The URL segment: 'quotations', 'work-orders', 'payments'. The client's
  -- vocabulary, so a link back to the record needs no translation table.
  entity TEXT NOT NULL,
  entity_id INTEGER,
  -- create | update | delete | login | login_failed | or the verb of a
  -- POST /:id/<verb> route: status, submit, approve, reject, revise, entries…
  action TEXT NOT NULL,
  -- The document number or name at the time, so the log reads without a join
  -- to a row that may since have been deleted.
  label TEXT NOT NULL DEFAULT '',
  changes TEXT NOT NULL DEFAULT '[]',
  -- Kept for the rare case where the record was not a table row.
  note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(id DESC);


-- Notifications waiting for their shift (2026-10-28, the client: *"I want
-- Batch processing of emails : Two Shifts — 11am and 5pm"*).
--
-- Every notification used to leave the moment the thing happened, so a busy
-- morning was a dozen separate emails about one order. They are written here
-- instead and go out together twice a day, one message per person per shift.
--
-- **A row is an event, not a state.** The body is composed at the moment it
-- happens — "submitted by X at 10:42", "released, and these lines are held" —
-- which is exactly what a digest should carry and exactly what could not be
-- re-derived at 17:00, a rejection's reason having no current state to read
-- it back from. The app's own queues and badges are the live answer; this is
-- the record of what happened since the last send.
--
-- `due_at` is **stored rather than derived**, unlike almost everything else
-- here, and earns it the way `batches.coa_no` and `fg_adjustments` do: it is
-- a commitment made when the row is written — *this goes out at 17:00* — so
-- changing the shift times later cannot silently re-date a message already
-- queued under the old ones. It is also what makes catching up after a
-- restart one indexed comparison rather than a replay of the clock rule.
--
-- Times are UTC text like `audit_log.at`, so `due_at <= datetime('now')` is
-- the whole of the pending test.
CREATE TABLE IF NOT EXISTS mail_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- One row per recipient, so a failure to one address cannot lose the others
  -- and each person's digest is grouped from their own rows.
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  -- Which permission put this in front of them, printed once at the foot of
  -- the digest rather than once per message.
  because TEXT NOT NULL DEFAULT '',
  queued_at TEXT NOT NULL DEFAULT (datetime('now')),
  due_at TEXT NOT NULL,
  -- Blank until it has gone. Kept afterwards for a month so the Settings card
  -- can say when the last shift ran, then pruned.
  sent_at TEXT NOT NULL DEFAULT '',
  -- A provider that refuses is retried at the next tick and given up on after
  -- a few, rather than hammered every five minutes for ever. The row then
  -- stays unsent with its reason, which the Settings card counts: a
  -- notification that silently never arrives is the failure this whole
  -- feature exists to end.
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_mail_outbox_due ON mail_outbox(sent_at, due_at);

-- ---------------------------------------------------------------------------
-- Indexes on the original document tables.
--
-- Declared here as one block rather than each beside its own table, which is
-- this file's usual habit: they are a single measured change, the reason is
-- worth stating once rather than fifteen times, and at the end of the file
-- every table they name certainly exists — the trap `idx_entries_run` fell
-- into, where an index block sitting above its own CREATE TABLE killed 69
-- tests. `schema.sql` runs on every boot and every statement here is
-- IF NOT EXISTS, so existing databases pick these up with no migration.
--
-- **Why they were missing.** The tables added since the first build got their
-- indexes as each feature landed (`despatch_items`, `po_items`,
-- `credit_note_items`, `run_allocations`); the four original item tables and
-- the document tables' own `customer_id` never did. That is invisible until
-- something scans a child table once per row of a parent — which the order
-- book's `billed` figure does. Measured on a book of 820 customers, 512 sales
-- orders, 1023 order lines and 301 invoices: `/orders/lines` took **36.1s**
-- without these and **54.6ms** with them, the query itself unchanged.
--
-- Deliberately *not* indexed: `created_by` on the eight tables
-- `visibleCustomerIds` unions. That walk measured 1.3ms, and eight more
-- indexes to save a millisecond is write cost for nothing.
-- ---------------------------------------------------------------------------

-- The item tables. Each is read whole per parent on every document open, and
-- deleted by parent on every save (`saveItems`).
CREATE INDEX IF NOT EXISTS idx_quotation_items_quotation ON quotation_items(quotation_id);
CREATE INDEX IF NOT EXISTS idx_pi_items_pi ON pi_items(pi_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items(invoice_id);
CREATE INDEX IF NOT EXISTS idx_packing_list_items_pl ON packing_list_items(packing_list_id);

-- The chain's own links.
--
-- Three of this group are **not here** — `commercial_invoices.order_id`,
-- `proforma_invoices.order_id` and `payments.order_id` are added by
-- `addColumnIfMissing`, and this file runs *before* the migrations, so naming
-- one here kills the boot on any database migrated from an earlier version
-- with `no such column`. That is the `batches.disposition` trap, and it was
-- caught here by checking every column in this block against the migration
-- list rather than by a boot dying. They are created in `connection.ts`
-- instead, which is where every index on a migrated column belongs.
CREATE INDEX IF NOT EXISTS idx_invoices_pi ON commercial_invoices(pi_id);
CREATE INDEX IF NOT EXISTS idx_proformas_quotation ON proforma_invoices(quotation_id);
CREATE INDEX IF NOT EXISTS idx_packing_lists_invoice ON packing_lists(invoice_id);
CREATE INDEX IF NOT EXISTS idx_despatches_invoice ON despatches(invoice_id);

-- Every scoped list filters on the customer, and the customer page reads all
-- of them at once (`customerSummary`).
CREATE INDEX IF NOT EXISTS idx_quotations_customer ON quotations(customer_id);
CREATE INDEX IF NOT EXISTS idx_proformas_customer ON proforma_invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON commercial_invoices(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_packing_lists_customer ON packing_lists(customer_id);
CREATE INDEX IF NOT EXISTS idx_enquiries_customer ON enquiries(customer_id);
CREATE INDEX IF NOT EXISTS idx_followups_customer ON followups(customer_id);

-- A payment carries exactly one of these links, and `receivables.ts` reads
-- each of them by name. `order_id` is migrated, so its index is in
-- `connection.ts` with the other two.
CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_payments_pi ON payments(pi_id);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
