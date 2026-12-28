import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { requirePermission } from '../middleware/auth.js';
import { listBody } from '../services/pagination.js';
import { searchClause } from '../services/search.js';
import { round2 } from '../services/totals.js';
import {
  colourError, colourItemError, componentsOf, compositionFor,
  colourListSql, type ColourRow,
} from '../services/customerColour.js';

export const coloursRouter = Router();

/**
 * Colours, as each customer knows them, and what they are made of
 * (2026-12-28; `services/customerColour.ts` says why they exist).
 *
 * **Mounted on `requireAuth` alone, with a guard per route** — the
 * `routes/workOrders.ts` lesson read from both sides: a mount too specific
 * refuses a route its own guard would have allowed, and a mount too weak opens
 * one nobody gated. So every route below names its own cell, and one added
 * here without a guard is open to every signed-in user.
 *
 * **`product`, not a new cell.** This is the catalogue's own function — the
 * recipe is `product: full` to edit and open to read, and a colour's
 * composition is the same kind of record. Sales holds `full` (they define
 * colours per customer and raise the documents the names appear on), Logistics
 * and Production hold `view` (the floor reads the dosage), the System
 * Administrator holds none. No cell nobody has ticked on the client's own
 * matrix.
 *
 * **Group-wide, not scoped by customer.** The customer book has been shared
 * since 2026-10-07 — every user sees every customer in the master, and only
 * their *documents* are scoped — and a colour is reference data about a buyer,
 * like their address. So the register lists them all.
 */

const num = (v: unknown) => (Number(v) > 0 ? Number(v) : undefined);

/** The register's own filters. */
function registerWhere(req: AuthedRequest): { where: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const customer = num(req.query.customer_id);
  if (customer) { parts.push('c.customer_id = ?'); params.push(customer); }
  // Retired rows are hidden unless asked for, the masters' own reading: the
  // list is of colours in use, and a retired one is a click away.
  if (String(req.query.active ?? '1') !== '0') parts.push('c.active = 1');
  const q = String(req.query.q ?? '').trim();
  if (q) {
    // Through `searchClause` like every search here, which escapes `%` and `_`
    // and — more to the point — **brackets its own OR**: an unbracketed one
    // beside another clause binds as `(a AND b) OR c` and is a way straight
    // past whatever came before it.
    const s = searchClause(['c.name', 'c.shade_ref', 'cu.name'], q);
    if (s.sql) { parts.push(s.sql); params.push(...s.params); }
  }
  return { where: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

const ORDER = 'ORDER BY cu.name, c.name, c.id';

const allColours = (req: AuthedRequest): ColourRow[] => {
  const { where, params } = registerWhere(req);
  return db.prepare(`${colourListSql}${where} ${ORDER}`)
    .all(...(params as never[])) as unknown as ColourRow[];
};

/**
 * The colour **names** this customer has defined — the line editor's
 * suggestions, and nothing else.
 *
 * Names alone is the scoping that matters: the composition is formulation data
 * and a document's line editor has no business carrying it. `string[]`, the
 * shape `GET /api/production-lots/colours` already has.
 *
 * Declared **above `/:id`**, or Express reads *names* as a colour id.
 */
coloursRouter.get('/names', requirePermission('product'), (req: AuthedRequest, res) => {
  const customerId = num(req.query.customer_id);
  if (!customerId) return res.json([]);
  const rows = db.prepare(
    `SELECT name FROM customer_colors
      WHERE customer_id = ? AND active = 1 AND name <> ''
      ORDER BY name`
  ).all(customerId) as { name: string }[];
  res.json(rows.map((r) => String(r.name)));
});

/**
 * What a colour comes to for one product — the resolution rule, asked directly.
 *
 * The editor's own preview reads this: having typed a general row and a
 * product row, *which of them does a job for this product actually get* is
 * exactly the question somebody wants answered before saving, and the only way
 * to check the fallback from a screen.
 *
 * Keyed on the **name** rather than the id, because that is how the documents
 * carry a colour and therefore how it will be asked in anger.
 */
coloursRouter.get('/resolve', requirePermission('product'), (req: AuthedRequest, res) => {
  const customerId = num(req.query.customer_id);
  if (!customerId) return res.status(400).json({ error: 'Name the customer' });
  res.json(compositionFor(customerId, req.query.color, num(req.query.product_id) ?? null));
});

coloursRouter.get('/', requirePermission('product'), (req: AuthedRequest, res) => {
  const { where, params } = registerWhere(req);
  const body = listBody<Record<string, unknown>>(
    req.query as Record<string, unknown>,
    { sql: `${colourListSql}${where}`, order: ORDER, params },
  );
  /*
   * Measured over the whole filtered set, never the page served — the rule
   * every figure-over-a-table here follows. `without_components` is the one
   * worth printing: a colour nobody has given a composition is a name that
   * looks defined and answers nothing.
   */
  const rows = allColours(req);
  const summary = {
    colours: rows.length,
    customers: new Set(rows.map((r) => r.customer_id)).size,
    components: rows.reduce((n, r) => n + Number(r.components), 0),
    without_components: rows.filter((r) => Number(r.components) === 0).length,
  };
  res.json(Array.isArray(body) ? body : { ...body, summary });
});

const colourById = (id: number): ColourRow | undefined =>
  db.prepare(`${colourListSql} WHERE c.id = ?`).get(id) as unknown as ColourRow | undefined;

coloursRouter.get('/:id', requirePermission('product'), (req: AuthedRequest, res) => {
  const colour = colourById(Number(req.params.id));
  if (!colour) return res.status(404).json({ error: 'Colour not found' });
  res.json({ ...colour, items: componentsOf(colour.id) });
});

const headerFields = (body: Record<string, unknown>) => ({
  customer_id: Number(body.customer_id),
  name: String(body.name ?? '').trim(),
  shade_ref: String(body.shade_ref ?? '').trim(),
  notes: String(body.notes ?? '').trim(),
  active: Number(body.active) === 0 ? 0 : 1,
});

/**
 * The component rows a save is about.
 *
 * A row naming **no material** is an empty line in the editor rather than an
 * error — `PUT /products/:id/qc-params`'s own rule about a row with no name.
 * Everything else is refused by `colourItemError`, which is the difference
 * between a line somebody has not filled in yet and one they filled in wrongly.
 */
const itemRows = (body: Record<string, unknown>): Record<string, unknown>[] =>
  (Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [])
    .filter((r) => Number(r.material_id) > 0);

function writeItems(colorId: number, rows: Record<string, unknown>[]): void {
  db.prepare('DELETE FROM customer_color_items WHERE color_id = ?').run(colorId);
  const ins = db.prepare(
    `INSERT INTO customer_color_items
       (color_id, product_id, material_id, supplier_id, dosage_pct, notes, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  rows.forEach((r, i) => {
    ins.run(
      colorId,
      Number(r.product_id) > 0 ? Number(r.product_id) : null,
      Number(r.material_id),
      Number(r.supplier_id) > 0 ? Number(r.supplier_id) : null,
      round2(Number(r.dosage_pct) || 0),
      String(r.notes ?? '').trim(),
      i,
    );
  });
}

/** Both writes check the whole set before touching anything. */
function itemsError(rows: Record<string, unknown>[]): string | null {
  for (let i = 0; i < rows.length; i += 1) {
    const bad = colourItemError(rows[i], rows, i);
    if (bad) return bad;
  }
  return null;
}

coloursRouter.post('/', requirePermission('product', 'full'), (req: AuthedRequest, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const rows = itemRows(body);
  const bad = colourError(body) ?? itemsError(rows);
  if (bad) return res.status(bad.includes('already has a colour') ? 409 : 400).json({ error: bad });
  const f = headerFields(body);
  const id = transaction(() => {
    const newId = Number((db.prepare(
      `INSERT INTO customer_colors (customer_id, name, shade_ref, notes, active)
       VALUES (?, ?, ?, ?, ?) RETURNING id`
    ).get(f.customer_id, f.name, f.shade_ref, f.notes, f.active) as { id: number }).id);
    writeItems(newId, rows);
    return newId;
  });
  res.status(201).json({ ...colourById(id)!, items: componentsOf(id) });
});

/**
 * The header and its components in **one transaction**, because they are one
 * record: a header saved with its rows refused would leave a colour claiming a
 * shade it has no composition for.
 *
 * The customer is read off the **stored row** and never moved. Re-pointing a
 * colour at another buyer would silently take a composition one customer
 * approved and hand it to another — and every document line naming that colour
 * would quietly stop resolving. A colour for a second buyer is a second colour.
 */
coloursRouter.put('/:id', requirePermission('product', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM customer_colors WHERE id = ?').get(id) as
    | { customer_id: number } | undefined;
  if (!existing) return res.status(404).json({ error: 'Colour not found' });
  const body = { ...((req.body ?? {}) as Record<string, unknown>), customer_id: existing.customer_id };
  const rows = itemRows(body);
  const bad = colourError(body, id) ?? itemsError(rows);
  if (bad) return res.status(bad.includes('already has a colour') ? 409 : 400).json({ error: bad });
  const f = headerFields(body);
  transaction(() => {
    db.prepare(
      'UPDATE customer_colors SET name = ?, shade_ref = ?, notes = ?, active = ? WHERE id = ?'
    ).run(f.name, f.shade_ref, f.notes, f.active, id);
    writeItems(id, rows);
  });
  res.json({ ...colourById(id)!, items: componentsOf(id) });
});

/**
 * Deleting takes the components with it (`ON DELETE CASCADE`), and there is
 * nothing to guard against: no document references a colour by id — they carry
 * the name as text — so nothing downstream breaks. What a deleted colour costs
 * is the composition, which is why the register offers **retiring** first.
 */
coloursRouter.delete('/:id', requirePermission('product', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM customer_colors WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Colour not found' });
  }
  db.prepare('DELETE FROM customer_colors WHERE id = ?').run(id);
  res.json({ ok: true });
});
