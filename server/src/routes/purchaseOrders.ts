import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import { nextNumber, exportChangeError } from '../services/numbering.js';
import { computeTotals, round2, PIECES_ORDERED_SQL } from '../services/totals.js';
import { receivedByLine } from '../services/stock.js';
import { shortfallDraft } from '../services/purchasing.js';
import { poLinkError } from '../services/procurement.js';
import { canAccessCustomer, scopeClause } from '../middleware/scope.js';
import { resolveCompanyId } from '../services/companies.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { listBody } from '../services/pagination.js';
import {
  columnWhere, readColumnFilters, facetOver, isColumnOf, type ColumnSpecs,
} from '../services/columnFilters.js';

export const purchaseOrdersRouter = Router();

/**
 * Buying material.
 *
 * Manager-only in full — supplier rates are not everyone's business, and
 * committing the company to a spend is not a shop-floor action. Mounted with
 * `requireManager` in index.ts rather than guarded route by route, unlike the
 * masters, because there is no read here that an employee needs.
 *
 * The same document shape as the money documents: `saveItems()`
 * deletes-and-reinserts inside a transaction and stamps server-computed
 * totals. **How much has arrived is never stored** — it is a sum over the
 * receipt rows in `material_moves`, so a part delivery needs nothing keyed
 * twice and cannot fall out of step with the ledger.
 */

const listSql = `
  SELECT p.*, s.name AS supplier_name, l.name AS location_name,
         co.company_name AS company_name, u.name AS created_by_name
  FROM purchase_orders p
  JOIN suppliers s ON s.id = p.supplier_id
  LEFT JOIN locations l ON l.id = p.location_id
  LEFT JOIN companies co ON co.id = p.company_id
  LEFT JOIN users u ON u.id = p.created_by`;

const headerFields = [
  'supplier_id', 'location_id', 'date', 'expected_date', 'currency', 'tax_type', 'payment_terms', 'notes',
  // The header Aglo's own purchase order prints, and the import flag.
  'is_import', 'attn', 'vendor_ref', 'ship_to', 'inco_terms', 'transport', 'ship_via', 'packing', 'tcs_pct',
  'bill_to', 'bill_to_gstin', 'ship_to_gstin', 'column_config',
] as const;

const STATUSES = ['draft', 'sent', 'part_received', 'received', 'cancelled'];

const numOrNull = (v: unknown) =>
  v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v);

interface PoItemInput {
  material_id?: number | null;
  product_id?: number | null;
  /**
   * The sales order line this line is bought **for**, where it is back-to-back
   * buying (2026-12-08). Null on almost every line — the factory-wide
   * shortfall is the ordinary case. See services/procurement.ts.
   */
  order_id?: number | null;
  order_line?: number | null;
  description?: string;
  color?: string;
  image?: string;
  qty?: number | null;
  unit?: string;
  packs?: number | null;
  pcs_per_pack?: number | null;
  total_pcs?: number | null;
  rate?: number;
  tax_pct?: number;
}

/**
 * A line names a material, or a product, or neither.
 *
 * Neither is a free-text line, which has always been legal here. **Both** is
 * the one thing that cannot be true: the two masters answer the same question
 * — what is being bought — and a row claiming both would make every reader of
 * it pick one arbitrarily. Checked here rather than left to a constraint,
 * because an error the user can act on must not arrive as a 500.
 */
/**
 * Bill-to and ship-to, each with its GSTIN, are mandatory (2026-09-20, the
 * client: *"Make Bill To and Ship To mandatory"*). Checked on the save rather
 * than on a findings table — a purchase order has no approval to gate and no
 * `documentChecks` row, and the form prefills all four from the issuing
 * company and the plant, so the ordinary order meets it without typing. An
 * order raised before the fields existed is not re-judged on a reprint: its
 * PDF still stands the company in, which is the right data, and it is only
 * held to this the next time it is saved.
 */
function partyError(v: (f: string) => unknown): string | null {
  const blank = ([
    ['bill_to', 'Bill to'], ['bill_to_gstin', 'Bill to GSTIN'],
    ['ship_to', 'Ship to'], ['ship_to_gstin', 'Ship to GSTIN'],
  ] as const).filter(([f]) => !String(v(f) ?? '').trim()).map(([, label]) => label);
  return blank.length ? `${blank.join(', ')} ${blank.length > 1 ? 'are' : 'is'} blank.` : null;
}

function lineError(items: PoItemInput[], req: AuthedRequest): string | null {
  // Whether the caller may see the sales order a line claims to be bought for.
  // Written here rather than left out because the mount binds on nobody today
  // (`purchasing: full` is the super admin's alone) — the rule lives where the
  // answer is decided, so narrowing that cell later narrows this with it.
  const visible = (orderId: number) => {
    const o = db.prepare('SELECT customer_id FROM orders WHERE id = ?').get(orderId) as
      { customer_id: number } | undefined;
    return !!o && canAccessCustomer(req, Number(o.customer_id));
  };
  for (const [i, it] of items.entries()) {
    const material = numOrNull(it.material_id);
    const product = numOrNull(it.product_id);
    if (material && product) return `Line ${i + 1} names both a material and a product — it can only be one`;
    if (material && !db.prepare('SELECT id FROM materials WHERE id = ?').get(material)) {
      return `Line ${i + 1}: that material no longer exists`;
    }
    if (product && !db.prepare('SELECT id FROM products WHERE id = ?').get(product)) {
      return `Line ${i + 1}: that product no longer exists`;
    }
    const badLink = poLinkError(
      numOrNull(it.order_id), numOrNull(it.order_line), product, i + 1, visible,
    );
    if (badLink) return badLink;
  }
  return null;
}

/**
 * Item totals go through `computeTotals` like every other document, with the
 * PO's `rate` standing in for `unit_price`. Money math has exactly one home.
 */
function saveItems(
  poId: number, items: PoItemInput[],
  taxType: 'none' | 'cgst_sgst' | 'igst', currency: string, tcsPct = 0
) {
  const totals = computeTotals(
    items.map((it) => ({
      description: String(it.description ?? ''),
      qty: it.qty ?? null,
      unit: it.unit ?? 'kg',
      // Packing rides through, so a piece-priced line derives its quantity from
      // boxes x pcs/box exactly as it does on a quotation. Every line on file
      // is kg with a typed qty, which billedQty returns unchanged.
      packs: it.packs ?? null,
      pcs_per_pack: it.pcs_per_pack ?? null,
      total_pcs: it.total_pcs ?? null,
      unit_price: Number(it.rate) || 0,
      tax_pct: Number(it.tax_pct) || 0,
    })),
    taxType, 0, 0, currency, tcsPct
  );
  db.prepare('DELETE FROM po_items WHERE po_id = ?').run(poId);
  const ins = db.prepare(
    `INSERT INTO po_items (po_id, material_id, product_id, order_id, order_line,
                           description, color, image, qty, unit,
                           packs, pcs_per_pack, total_pcs, rate, tax_pct, amount, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // What was bought is read back out of the *original* row by index:
  // computeTotals is not given it and does not reorder, so the index holds.
  totals.items.forEach((it, i) =>
    ins.run(poId, numOrNull(items[i]?.material_id), numOrNull(items[i]?.product_id),
      // The link, validated by `lineError` before anything is written. A line
      // naming no sales order stores NULL, which is every line already on file.
      numOrNull(items[i]?.order_id),
      numOrNull(items[i]?.order_id) == null ? null : numOrNull(items[i]?.order_line),
      it.description, String(items[i]?.color ?? '').trim(), String(items[i]?.image ?? ''), it.qty ?? null, it.unit ?? 'kg',
      it.packs ?? null, it.pcs_per_pack ?? null, it.total_pcs ?? null,
      Number(items[i]?.rate) || 0, it.tax_pct ?? 0, it.amount, i));
  db.prepare('UPDATE purchase_orders SET subtotal = ?, tax_total = ?, tcs_amount = ?, grand_total = ? WHERE id = ?')
    .run(totals.subtotal, totals.tax_total, totals.tcs_amount, totals.grand_total, poId);
}

function getFull(id: number) {
  const po = db.prepare(`${listSql} WHERE p.id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!po) return undefined;
  const items = db.prepare(
    `SELECT i.*, m.name AS material_name, pr.name AS product_name, pr.unit AS product_unit,
            so.number AS order_number, cu.name AS order_customer_name
     FROM po_items i
     LEFT JOIN materials m ON m.id = i.material_id
     LEFT JOIN products pr ON pr.id = i.product_id
     -- LEFT on both: almost every line names no sales order, and one whose
     -- order has since been deleted must still read back.
     LEFT JOIN orders so ON so.id = i.order_id
     LEFT JOIN customers cu ON cu.id = so.customer_id
     WHERE i.po_id = ? ORDER BY i.sort_order, i.id`
  ).all(id) as Record<string, unknown>[];

  // Received is derived per line, from the receipts — never stored, and never
  // inferred from the material, which used to credit two lines of the same
  // material with each other's deliveries.
  const received = receivedByLine(id);
  // Parsed at the route boundary, as every other document's is.
  po.column_config = JSON.parse(String(po.column_config || '{}'));
  po.items = items.map((it, i) => {
    const got = received.get(i) ?? 0;
    return { ...it, qty_received: got, qty_pending: round2(Math.max(0, (Number(it.qty) || 0) - got)) };
  });
  po.receipts = db.prepare(
    `SELECT r.*, l.name AS location_name, u.name AS created_by_name
     FROM po_receipts r
     LEFT JOIN locations l ON l.id = r.location_id
     LEFT JOIN users u ON u.id = r.created_by
     WHERE r.po_id = ? ORDER BY r.date, r.id`
  ).all(id);
  return po;
}

/*
 * What each heading can be filtered by (2026-10-16, the client: *"Add the
 * same filters to Despatches and Purchase Orders"*). The quotation list's own
 * spec states the rule, and this list is the one place it has no exceptions:
 * every one of its seven columns gets a funnel, because the page above the
 * table has only an *Open orders only* tick and no control that names a
 * column.
 *
 * **Status keeps its `?status=` key** through `param`, the shape the Work
 * Orders list and the commercial invoice both use — it was read here as a
 * single value and is a tick list now, so a link carrying one still lands and
 * the dropdown can clear it.
 */
export const PURCHASE_ORDER_FILTERABLE = {
  number: { sql: 'number', kind: 'values' },
  date: { sql: 'date', kind: 'dates' },
  supplier: { sql: 'supplier_name', kind: 'values' },
  location: { sql: 'location_name', kind: 'values' },
  expected: { sql: 'expected_date', kind: 'dates' },
  value: { sql: 'grand_total', kind: 'numbers' },
  status: { sql: 'status', kind: 'values', param: 'status' },
} as const satisfies ColumnSpecs;

/**
 * The list as one statement, filters and all — the quotation list's own shape,
 * and see its comment for why it is wrapped whether or not a funnel is set.
 * The outer layer is the only place a filter on *Supplier* or *Deliver to* can
 * live, both being a join's alias rather than a column of `purchase_orders`.
 */
const LIST_ORDER = 'ORDER BY date DESC, id DESC';

function purchaseOrderListQuery(
  req: AuthedRequest,
  except?: keyof typeof PURCHASE_ORDER_FILTERABLE,
): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  /*
   * Status is **not** read here any more: it is the Status column's own
   * funnel, under the same key. A second clause here would be a filter the
   * dropdown could neither see nor clear.
   */
  if (req.query.supplier_id) { where.push('p.supplier_id = ?'); params.push(Number(req.query.supplier_id)); }
  if (req.query.open === '1') where.push("p.status NOT IN ('received','cancelled')");
  const inner = `${listSql} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
  const cols = columnWhere(
    PURCHASE_ORDER_FILTERABLE,
    readColumnFilters(req.query as Record<string, unknown>, PURCHASE_ORDER_FILTERABLE),
    except,
  );
  return {
    sql: `SELECT * FROM (${inner}) doc${cols.sql.length ? ` WHERE ${cols.sql.join(' AND ')}` : ''}`,
    params: [...params, ...cols.params],
  };
}

purchaseOrdersRouter.get('/', (req: AuthedRequest, res) => {
  const { sql, params } = purchaseOrderListQuery(req);
  res.json(listBody(req.query, { sql, order: LIST_ORDER, params }));
});

/**
 * What one column's tick list should offer, over the whole filtered list.
 *
 * Declared **above `/:id`**, or Express reads "facet" as an order id. It needs
 * no guard of its own: this router is mounted on the `purchasing` cell, so a
 * read already answers to the same cell the list does — and a supplier's name
 * and a rate are exactly what that cell exists to keep off the shop floor.
 */
purchaseOrdersRouter.get('/facet', (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isColumnOf(PURCHASE_ORDER_FILTERABLE, column)) {
    return res.status(400).json({ error: `Not a filterable column: ${column}` });
  }
  if (PURCHASE_ORDER_FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  const { sql, params } = purchaseOrderListQuery(req, column);
  return res.json(facetOver(sql, params, PURCHASE_ORDER_FILTERABLE[column].sql, {
    search: String(req.query.search ?? ''),
  }));
});

/**
 * A draft purchase order for whatever the open jobs are short of.
 *
 * The carry-forward pattern, with the shortfall standing in for a source
 * document — hence no id in the path: "what are we short of" is one question
 * about the whole factory, not about one record. Never writes; the buyer
 * reviews the lines and saves normally, like every other conversion here.
 *
 * `?supplier_id=` narrows to the materials we last bought from them, since one
 * order goes to one supplier. `?location_id=` scopes the stock side to one
 * plant.
 *
 * **Declared above `/:id`**, or Express reads "prefill" as an id — the same
 * trap the document routes' own prefill endpoints sit above.
 */
purchaseOrdersRouter.get('/prefill/from-shortfall', (req, res) => {
  res.json(shortfallDraft({
    locationId: numOrNull(req.query.location_id),
    supplierId: numOrNull(req.query.supplier_id),
    date: new Date().toISOString().slice(0, 10),
    // `?basis=jobs` asks what the work orders raised so far are short of;
    // the default asks it of the order book, before the jobs exist.
    basis: req.query.basis === 'jobs' ? 'jobs' : 'orders',
  }));
});

/**
 * Which sales order lines a purchase of this product could be raised **for**
 * (2026-12-08) — the picker behind the *For sales order* cell on the form.
 *
 * Measured on the server rather than filtered on the client, because the order
 * book is paged: a list built from a page of it would offer the first fifty
 * orders and hide the rest, and the desk would meet that on the first traded
 * item they bought. The same reasoning the COA group picker and
 * `/production-runs/options` already record.
 *
 * **Narrowed to the product being bought**, since `poLinkError` refuses any
 * other — a picker that offers what the save will refuse is the
 * form-offers-what-the-API-refuses trap this codebase records twice. Open
 * orders only, goods lines only, and `already_bought` beside each so the desk
 * can see what is on order rather than doing the subtraction in their head.
 *
 * **Declared above `/:id`**, or Express reads "order-lines" as an id.
 */
purchaseOrdersRouter.get('/order-lines', (req: AuthedRequest, res) => {
  const productId = numOrNull(req.query.product_id);
  if (!productId) return res.status(400).json({ error: 'Say which product is being bought' });
  const scope = scopeClause(req, 'o.customer_id');
  const rows = db.prepare(
    `WITH li AS (
       SELECT oi.order_id, oi.product_id, oi.is_charge, oi.scheduled_date,
              ROW_NUMBER() OVER (PARTITION BY oi.order_id ORDER BY oi.sort_order, oi.id) - 1 AS pos,
              ${PIECES_ORDERED_SQL('oi')} AS ordered
         FROM order_items oi
     )
     SELECT o.id AS order_id, o.number AS order_number, o.date, o.spoc,
            c.name AS customer_name, li.pos AS order_line, li.ordered,
            li.scheduled_date AS promised,
            COALESCE((
              SELECT SUM(pi2.qty) FROM po_items pi2
                JOIN purchase_orders po2 ON po2.id = pi2.po_id
               WHERE pi2.order_id = o.id AND pi2.order_line = li.pos AND po2.status <> 'cancelled'
            ), 0) AS already_bought
       FROM li
       JOIN orders o ON o.id = li.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
      WHERE li.product_id = ? AND li.is_charge = 0
        AND o.status NOT IN ('cancelled', 'completed')
        ${scope.sql ? `AND (${scope.sql})` : ''}
      ORDER BY o.date DESC, o.id DESC, li.pos`
  ).all(productId, ...scope.params);
  res.json(rows);
});

purchaseOrdersRouter.get('/:id', (req, res) => {
  const po = getFull(Number(req.params.id));
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });
  res.json(po);
});

purchaseOrdersRouter.post('/', (req: AuthedRequest, res) => {
  const body = req.body ?? {};
  if (!body.supplier_id) return res.status(400).json({ error: 'Supplier is required' });
  if (!db.prepare('SELECT id FROM suppliers WHERE id = ?').get(Number(body.supplier_id))) {
    return res.status(400).json({ error: 'That supplier no longer exists' });
  }
  const badLine = lineError(Array.isArray(body.items) ? body.items : [], req);
  if (badLine) return res.status(400).json({ error: badLine });
  const badParty = partyError((f) => body[f]);
  if (badParty) return res.status(400).json({ error: badParty });
  const isImport = Number(body.is_import) ? 1 : 0;
  const id = transaction(() => {
    const companyId = resolveCompanyId(body.company_id);
    // An import draws from its own series, the way an export proforma does.
    const number = String(body.number ?? '').trim()
      || nextNumber('purchase_order', { companyId, date: String(body.date ?? ''), isExport: !!isImport });
    const info = db.prepare(
      `INSERT INTO purchase_orders (number, company_id, ${headerFields.join(', ')}, status, created_by)
       VALUES (?, ?, ${headerFields.map(() => '?').join(', ')}, ?, ?)`
    ).run(
      number, companyId,
      Number(body.supplier_id),
      numOrNull(body.location_id),
      String(body.date ?? new Date().toISOString().slice(0, 10)),
      String(body.expected_date ?? ''),
      String(body.currency ?? 'INR'),
      String(body.tax_type ?? 'igst'),
      String(body.payment_terms ?? ''),
      String(body.notes ?? ''),
      isImport,
      String(body.attn ?? ''),
      String(body.vendor_ref ?? ''),
      String(body.ship_to ?? ''),
      String(body.inco_terms ?? ''),
      String(body.transport ?? ''),
      String(body.ship_via ?? ''),
      String(body.packing ?? ''),
      Number(body.tcs_pct) || 0,
      String(body.bill_to ?? ''), String(body.bill_to_gstin ?? '').trim(), String(body.ship_to_gstin ?? '').trim(),
      JSON.stringify(body.column_config ?? {}),
      STATUSES.includes(String(body.status)) ? String(body.status) : 'draft',
      req.user!.id
    );
    const poId = Number(info.lastInsertRowid);
    saveItems(
      poId, Array.isArray(body.items) ? body.items : [],
      String(body.tax_type ?? 'igst') as never, String(body.currency ?? 'INR'), Number(body.tcs_pct) || 0
    );
    return poId;
  });
  res.status(201).json(getFull(id));
});

purchaseOrdersRouter.put('/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing) return res.status(404).json({ error: 'Purchase order not found' });
  const body = req.body ?? {};
  // The number was drawn from the domestic or the import series and is never
  // reissued, so the flag cannot move afterwards — the same guard, and the same
  // reason, as on an order, a proforma and an invoice.
  const badType = exportChangeError('purchase_order', existing, body.is_import);
  if (badType) return res.status(409).json({ error: badType });
  const badLine = lineError(Array.isArray(body.items) ? body.items : [], req);
  if (badLine) return res.status(400).json({ error: badLine });
  const v = (f: string, def: unknown = '') => body[f] ?? existing[f] ?? def;
  const badParty = partyError((f) => v(f));
  if (badParty) return res.status(400).json({ error: badParty });
  const tcsPct = Number(v('tcs_pct', 0)) || 0;
  transaction(() => {
    db.prepare(
      `UPDATE purchase_orders SET number = ?, supplier_id = ?, location_id = ?, date = ?, expected_date = ?,
         currency = ?, tax_type = ?, payment_terms = ?, notes = ?,
         attn = ?, vendor_ref = ?, ship_to = ?, inco_terms = ?, transport = ?, ship_via = ?,
         packing = ?, tcs_pct = ?, bill_to = ?, bill_to_gstin = ?, ship_to_gstin = ?,
         column_config = ? WHERE id = ?`
    ).run(
      String(v('number')), Number(v('supplier_id')), numOrNull(v('location_id', null)),
      String(v('date')), String(v('expected_date')), String(v('currency', 'INR')),
      String(v('tax_type', 'igst')), String(v('payment_terms')), String(v('notes')),
      String(v('attn')), String(v('vendor_ref')), String(v('ship_to')), String(v('inco_terms')),
      String(v('transport')), String(v('ship_via')), String(v('packing')), tcsPct,
      String(v('bill_to')), String(v('bill_to_gstin')).trim(), String(v('ship_to_gstin')).trim(),
      JSON.stringify(body.column_config ?? JSON.parse(String(existing.column_config || '{}'))), id
    );
    if (Array.isArray(body.items)) {
      saveItems(id, body.items, String(v('tax_type', 'igst')) as never, String(v('currency', 'INR')), tcsPct);
    }
  });
  res.json(getFull(id));
});

/**
 * Duplicate: the same order to the same supplier, under a **new** number.
 *
 * The quotation's and the proforma's duplicate, one document over, and the
 * reason is the plainest of the three: this desk buys the same resin from the
 * same supplier on the same terms month after month, and the alternative was
 * retyping every line.
 *
 * What carries is everything about the *purchase* — supplier, plant,
 * currency, tax type, TCS, the whole printed header (attn, vendor ref, both
 * parties and their GSTINs, INCO terms, packing), the notes, the column
 * choice, and every line with its packing, colour, photo and rate. The
 * totals come across verbatim: they are the source's own server-computed
 * figures and nothing about them changed.
 *
 * Four things deliberately do not.
 *
 * **The number**, drawn fresh from the same series the source used —
 * `is_import` is copied, so an import duplicates into the import series.
 *
 * **The status**, which resets to `draft`. A copy of a `sent` order would
 * claim it had been sent to the supplier, and one copied from a `received`
 * order would claim goods had arrived against a document that did not exist
 * this morning.
 *
 * **The receipts**, which are the whole reason this needs saying out loud.
 * `po_receipts` is what arrived against *that* order, and every one of those
 * rows has a `material_moves` row beside it — copying them would book the
 * same delivery into stock twice and move the moving average with it. The
 * new order starts with nothing received, which is what is true of it.
 *
 * **An expected date already past**, dropped rather than carried into an
 * order that is late on the day it is raised — the quotation's rule about a
 * validity date, which springs the same trap if it is copied as it stands.
 *
 * **A cancelled or fully received order duplicates like any other**, and that
 * is the point rather than an oversight: re-placing an order that was
 * cancelled, or repeating one that arrived, is exactly why somebody reaches
 * for this. Nothing about the source changes either way.
 *
 * `partyError` is **not** asked here. An order raised before bill-to and
 * ship-to were mandatory carries blanks, and refusing to copy a document that
 * exists would be a trap; the duplicate is a draft, and the form prefills
 * those four from the issuing company and the plant and will not save without
 * them — exactly as it treats the source.
 */
purchaseOrdersRouter.post('/:id/duplicate', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!existing) return res.status(404).json({ error: 'Purchase order not found' });
  const today = new Date().toISOString().slice(0, 10);
  const expected = String(existing.expected_date ?? '');
  const newId = transaction(() => {
    const number = nextNumber('purchase_order', {
      companyId: Number(existing.company_id),
      date: today,
      isExport: Number(existing.is_import) === 1,
    });
    const info = db.prepare(
      `INSERT INTO purchase_orders (number, date, expected_date, status, created_by,
         company_id, supplier_id, location_id, currency, tax_type, payment_terms, notes, is_import,
         attn, vendor_ref, ship_to, bill_to, bill_to_gstin, ship_to_gstin, inco_terms,
         transport, ship_via, packing, tcs_pct, column_config,
         subtotal, tax_total, tcs_amount, grand_total)
       SELECT ?, ?, ?, 'draft', ?,
         company_id, supplier_id, location_id, currency, tax_type, payment_terms, notes, is_import,
         attn, vendor_ref, ship_to, bill_to, bill_to_gstin, ship_to_gstin, inco_terms,
         transport, ship_via, packing, tcs_pct, column_config,
         subtotal, tax_total, tcs_amount, grand_total
       FROM purchase_orders WHERE id = ?`
    ).run(number, today, expected >= today ? expected : '', req.user!.id, id);
    const newId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO po_items (po_id, material_id, product_id, description, color, image, qty, unit,
                             packs, pcs_per_pack, total_pcs, rate, tax_pct, amount, sort_order)
       SELECT ?, material_id, product_id, description, color, image, qty, unit,
              packs, pcs_per_pack, total_pcs, rate, tax_pct, amount, sort_order
       FROM po_items WHERE po_id = ? ORDER BY sort_order, id`
    ).run(newId, id);
    return newId;
  });
  res.status(201).json(getFull(newId));
});

purchaseOrdersRouter.post('/:id/status', (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM purchase_orders WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Purchase order not found' });
  }
  const status = String(req.body?.status ?? '');
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' });
  db.prepare('UPDATE purchase_orders SET status = ? WHERE id = ?').run(status, id);
  res.json(getFull(id));
});

/**
 * Book a delivery.
 *
 * **Two records, one transaction, two different questions.** A `po_receipts`
 * row says what arrived against which *line* of this order, and that is the
 * only thing "received" is ever derived from. Where the line names a material,
 * a `material_moves` row says what that did to the *stock* — unchanged, same
 * source, same rate stamped from the line. Where it names a product there is
 * no second row: this app has no finished-goods ledger, and inventing a
 * quantity in the materials one would corrupt both the balance and the moving
 * average by aliasing onto whatever material shares that id.
 *
 * A delivery is booked against a **line position**, not a material. Keying it
 * on the material was wrong in both directions — two lines of the same material
 * each credited with the other's delivery, and a line naming none never
 * receivable, so an order carrying one could never close.
 *
 * The status still follows the arithmetic rather than being typed, and the
 * comparison is still a read, so correcting a receipt corrects the status.
 */
purchaseOrdersRouter.post('/:id/receipts', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });

  const rows = Array.isArray(req.body?.items) ? (req.body.items as Record<string, unknown>[]) : [];
  const locationId = numOrNull(req.body?.location_id) ?? numOrNull(po.location_id);
  if (!locationId) return res.status(400).json({ error: 'Say which plant received it' });
  if (!db.prepare('SELECT id FROM locations WHERE id = ?').get(locationId)) {
    return res.status(400).json({ error: 'That location no longer exists' });
  }
  const date = String(req.body?.date ?? '').trim();
  if (!date) return res.status(400).json({ error: 'Date is required' });

  // The order's lines, by position — what a receipt is booked against.
  const lines = db.prepare(
    'SELECT material_id, qty, rate FROM po_items WHERE po_id = ? ORDER BY sort_order, id'
  ).all(id) as { material_id: number | null; qty: number | null; rate: number }[];

  const booked = rows
    .map((r) => ({ line: Number(r.line), qty: Number(r.qty) || 0 }))
    .filter((r) => Number.isInteger(r.line) && r.line >= 0 && r.line < lines.length && r.qty !== 0);
  if (!booked.length) return res.status(400).json({ error: 'Record a quantity against at least one line' });

  transaction(() => {
    const insReceipt = db.prepare(
      `INSERT INTO po_receipts (po_id, po_line, date, qty, location_id, note, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insMove = db.prepare(
      `INSERT INTO material_moves (material_id, location_id, date, qty, rate, source, po_id, note, created_by)
       VALUES (?, ?, ?, ?, ?, 'po_receipt', ?, ?, ?)`
    );
    const note = String(req.body?.note ?? '');
    for (const r of booked) {
      insReceipt.run(id, r.line, date, r.qty, locationId, note, req.user!.id);
      const line = lines[r.line];
      // Only a material reaches the stock ledger. The rate is the line's own,
      // stamped as the movement is booked rather than read back through
      // `po_id` later: editing this order next month must not change what the
      // material already in the shed cost. See services/costing.ts.
      if (line.material_id) {
        insMove.run(Number(line.material_id), locationId, date, r.qty, Number(line.rate), id, note, req.user!.id);
      }
    }
    // Fully received when no line is outstanding — every line now, including
    // one naming a product, which the material-keyed version could not see.
    const received = receivedByLine(id);
    const outstanding = lines.some((it, i) => (Number(it.qty) || 0) - (received.get(i) ?? 0) > 0.0001);
    if (String(po.status) !== 'cancelled') {
      db.prepare('UPDATE purchase_orders SET status = ? WHERE id = ?')
        .run(outstanding ? 'part_received' : 'received', id);
    }
  });

  res.status(201).json(getFull(id));
});

purchaseOrdersRouter.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM purchase_orders WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Purchase order not found' });
  }
  // Deleting would orphan the receipts that reference it, and those receipts
  // are the stock. Cancel instead.
  // Counted on the receipts, not the ledger: a delivery against a product line
  // writes no movement, and deleting the order would take that record with it.
  const moves = db.prepare('SELECT COUNT(*) AS c FROM po_receipts WHERE po_id = ?').get(id) as { c: number };
  if (moves.c > 0) {
    return res.status(409).json({
      error: `Deliveries have been booked against this order (${moves.c} receipt${moves.c === 1 ? '' : 's'}) — cancel it instead of deleting`,
    });
  }
  transaction(() => {
    db.prepare('DELETE FROM po_items WHERE po_id = ?').run(id);
    db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(id);
  });
  res.json({ ok: true });
});
