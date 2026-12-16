import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { requirePermission } from '../middleware/auth.js';
import { listBody } from '../services/pagination.js';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import { round2 } from '../services/totals.js';
import { normaliseShift, shiftLabel, SHIFTS } from '../services/shifts.js';
import { syncJobStatus } from '../services/jobStatus.js';
import { syncOrderStatus } from '../services/orderStatus.js';
import {
  lotError, duplicateLotError, allocationError, eligibleJobs, suggestAllocation,
  decorateLot, lotById, allocationsOf, goodOf, LOT_SQL, type Lot,
} from '../services/productionLot.js';

export const productionLotsRouter = Router();

/**
 * Daily production — the register, the lot and its allocations
 * (2026-12-15; `services/productionLot.ts` says why it exists and what an
 * allocation is).
 *
 * **Mounted on `requireAuth` alone, with a guard per route.** That is the
 * `routes/workOrders.ts` lesson read from the other side: a mount too specific
 * refuses a route its own guard would have allowed, and a mount too weak opens
 * one nobody gated — so every route below names its own cell and a route added
 * here without one is open to every signed-in user.
 *
 * **`output`, not `work_order`.** Recording a shift and saying who its goods
 * are for are both the floor's own act, and **Production holds `output: full`
 * while holding `work_order: view`** — gating the allocation on `work_order`
 * would leave it usable by the super admin alone, which is the one reading
 * that does not do what was asked. No new permission cell: `output` already
 * means *"shift entries, batches and what was made"*.
 */

const num = (v: unknown) => (Number(v) > 0 ? Number(v) : undefined);

/** The register's own filters — the four the brief names, and nothing else. */
function registerWhere(req: AuthedRequest): { where: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const from = String(req.query.from ?? '').trim();
  const to = String(req.query.to ?? '').trim();
  // A blank date is in no range: SQLite compares '' as a string and
  // `'' <= '2026-12-31'` is true, which would sweep in every undated row.
  if (from) { parts.push("l.date <> '' AND l.date >= ?"); params.push(from); }
  if (to) { parts.push("l.date <> '' AND l.date <= ?"); params.push(to); }
  const product = num(req.query.product_id);
  if (product) { parts.push('l.product_id = ?'); params.push(product); }
  // Present-and-empty is a real answer — the lots stating no colour — where an
  // absent key is no filter at all, the distinction `URLSearchParams.get`
  // draws between '' and null and which the order book's tick lists rely on.
  if (req.query.color !== undefined) { parts.push('l.color = ?'); params.push(String(req.query.color)); }
  const shift = String(req.query.shift ?? '').trim();
  if (shift) { parts.push('l.shift = ?'); params.push(normaliseShift(shift)); }
  return { where: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

/**
 * What the whole filtered set comes to — **never the page in hand**, the rule
 * every figure-over-a-table in this app follows: a page total wearing the
 * words of a list total is worse than no total.
 */
function summarise(rows: Lot[]) {
  return {
    lots: rows.length,
    produced: round2(rows.reduce((n, r) => n + r.qty_produced, 0)),
    rejected: round2(rows.reduce((n, r) => n + r.qty_rejected, 0)),
    good: round2(rows.reduce((n, r) => n + r.good, 0)),
    allocated: round2(rows.reduce((n, r) => n + r.allocated, 0)),
    unallocated: round2(rows.reduce((n, r) => n + r.unallocated, 0)),
  };
}

const allLots = (req: AuthedRequest): Lot[] => {
  const { where, params } = registerWhere(req);
  return (db.prepare(`${LOT_SQL}${where} ORDER BY l.date DESC, l.id DESC`)
    .all(...(params as never[])) as Record<string, unknown>[]).map(decorateLot);
};

/**
 * The shift vocabulary, served rather than copied onto the client — the rule
 * `/auth/me` and the permissions matrix already follow, so a picker can never
 * offer a shift the server does not know.
 *
 * Declared **above `/:id`**, or Express reads *setup* as a lot id. The same
 * trap `/export` below sits here for.
 */
productionLotsRouter.get('/setup', requirePermission('output'), (_req, res) => {
  res.json({ shifts: SHIFTS });
});

/**
 * The colours this product has actually been ordered in, which is what the
 * form offers.
 *
 * Measured on the server because the order book is paged: a list built from a
 * page of it would offer the colours on page one and hide the rest. The
 * catalogue's own colour rides along, since a product may be made in it before
 * anybody has ordered one.
 */
productionLotsRouter.get('/colours', requirePermission('output'), (req: AuthedRequest, res) => {
  const productId = num(req.query.product_id);
  if (!productId) return res.status(400).json({ error: 'Name the product first' });
  const rows = db.prepare(
    `SELECT DISTINCT COALESCE(NULLIF(oi.color, ''), p.color, '') AS color
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
      WHERE oi.product_id = ? AND o.status NOT IN ('completed', 'cancelled')
      UNION
     SELECT COALESCE(color, '') FROM products WHERE id = ?`
  ).all(productId, productId) as { color: string }[];
  res.json(rows.map((r) => String(r.color ?? '')).filter((c, i, a) => a.indexOf(c) === i).sort());
});

/** The register as a spreadsheet — the whole filtered set, never a page. */
productionLotsRouter.get('/export', requirePermission('output'), (req: AuthedRequest, res) => {
  const rows = allLots(req);
  const cols: Column<Lot>[] = [
    { header: 'Date', value: (r) => r.date, type: 'date' },
    { header: 'Shift', value: (r) => shiftLabel(r.shift) },
    { header: 'Product', value: (r) => r.product_name },
    { header: 'Colour', value: (r) => r.color },
    { header: 'Plant', value: (r) => r.location_name },
    { header: 'Produced', value: (r) => r.qty_produced, type: 'number' },
    { header: 'Rejected', value: (r) => r.qty_rejected, type: 'number' },
    { header: 'Good', value: (r) => r.good, type: 'number' },
    { header: 'Allocated', value: (r) => r.allocated, type: 'number' },
    { header: 'Unallocated', value: (r) => r.unallocated, type: 'number' },
    { header: 'Remarks', value: (r) => r.remarks },
    { header: 'Recorded by', value: (r) => r.created_by_name },
  ];
  const file = buildXlsx('Daily production', cols, rows);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', attachmentName(`Daily production ${new Date().toISOString().slice(0, 10)}.xlsx`));
  res.send(file);
});

productionLotsRouter.get('/', requirePermission('output'), (req: AuthedRequest, res) => {
  const { where, params } = registerWhere(req);
  const body = listBody<Record<string, unknown>>(
    req.query as Record<string, unknown>,
    { sql: `${LOT_SQL}${where}`, order: 'ORDER BY l.date DESC, l.id DESC', params },
    (rows) => rows.map(decorateLot),
  );
  // Measured over everything the filters leave, not over the page served.
  const summary = summarise(allLots(req));
  res.json(Array.isArray(body) ? body : { ...body, summary });
});

productionLotsRouter.get('/:id', requirePermission('output'), (req: AuthedRequest, res) => {
  const lot = lotById(Number(req.params.id));
  if (!lot) return res.status(404).json({ error: 'Production entry not found' });
  res.json({ ...lot, allocations: allocationsOf(lot.id) });
});

/** The pending jobs this lot's goods may go to — the picker. */
productionLotsRouter.get('/:id/options', requirePermission('output', 'full'), (req: AuthedRequest, res) => {
  const lot = lotById(Number(req.params.id));
  if (!lot) return res.status(404).json({ error: 'Production entry not found' });
  res.json(eligibleJobs(lot));
});

/** What to allocate, oldest pending order first. Writes nothing. */
productionLotsRouter.get('/:id/suggest', requirePermission('output', 'full'), (req: AuthedRequest, res) => {
  const lot = lotById(Number(req.params.id));
  if (!lot) return res.status(404).json({ error: 'Production entry not found' });
  res.json(suggestAllocation(lot));
});

const lotFields = (body: Record<string, unknown>) => ({
  date: String(body.date ?? '').trim(),
  shift: normaliseShift(body.shift),
  product_id: Number(body.product_id),
  color: String(body.color ?? '').trim(),
  location_id: Number(body.location_id) > 0 ? Number(body.location_id) : null,
  qty_produced: round2(Number(body.qty_produced) || 0),
  qty_rejected: round2(Number(body.qty_rejected) || 0),
  remarks: String(body.remarks ?? '').trim(),
});

productionLotsRouter.post('/', requirePermission('output', 'full'), (req: AuthedRequest, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const bad = lotError(body) ?? duplicateLotError(body);
  if (bad) return res.status(bad.includes('already recorded') ? 409 : 400).json({ error: bad });
  const f = lotFields(body);
  const id = Number((db.prepare(
    `INSERT INTO production_lots
       (date, shift, product_id, color, location_id, qty_produced, qty_rejected, remarks, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).get(
    f.date, f.shift, f.product_id, f.color, f.location_id,
    f.qty_produced, f.qty_rejected, f.remarks, req.user!.id,
  ) as { id: number }).id);
  res.status(201).json({ ...lotById(id)!, allocations: [] });
});

/**
 * Correct a lot.
 *
 * **The allocations are re-judged against the corrected figures**, because
 * shrinking the produced quantity can leave more allocated than was made —
 * which is the one way this could come to report goods that do not exist. The
 * refusal names what to do rather than silently dropping an allocation
 * somebody made.
 */
productionLotsRouter.put('/:id', requirePermission('output', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = lotById(id);
  if (!existing) return res.status(404).json({ error: 'Production entry not found' });
  const body = (req.body ?? {}) as Record<string, unknown>;
  const bad = lotError(body) ?? duplicateLotError(body, id);
  if (bad) return res.status(bad.includes('already recorded') ? 409 : 400).json({ error: bad });
  const f = lotFields(body);

  const good = goodOf(f.qty_produced, f.qty_rejected);
  if (existing.allocated > good + 0.001) {
    return res.status(409).json({
      error: `${existing.allocated} of this production is already allocated to work orders, so the good quantity cannot be reduced to ${good}. Change the allocations first.`,
    });
  }
  /*
   * Moving a lot onto another product or colour would leave its allocations
   * pointing at jobs for something else — the rule `allocationError` refuses
   * one at a time, applied to the whole set at once.
   */
  if (existing.allocated > 0
      && (f.product_id !== existing.product_id || f.color !== existing.color)) {
    return res.status(409).json({
      error: 'This production is allocated to work orders, so its product and colour cannot be changed. Clear the allocations first.',
    });
  }

  transaction(() => {
    db.prepare(
      `UPDATE production_lots SET date = ?, shift = ?, product_id = ?, color = ?,
              location_id = ?, qty_produced = ?, qty_rejected = ?, remarks = ?
        WHERE id = ?`
    ).run(f.date, f.shift, f.product_id, f.color, f.location_id,
      f.qty_produced, f.qty_rejected, f.remarks, id);
    // The entries that are this lot's allocations carry its date and shift, so
    // the shift book reads right whichever way it is opened.
    db.prepare('UPDATE production_entries SET date = ?, shift = ? WHERE lot_id = ?')
      .run(f.date, f.shift, id);
  });
  res.json({ ...lotById(id)!, allocations: allocationsOf(id) });
});

/**
 * Replace this lot's allocations.
 *
 * **The whole set in one request and one transaction**, the shape
 * `POST /work-orders/plan` has: allocating across three jobs is one act, and
 * three separate posts would leave a lot half given out when the second
 * failed. Every line is checked **before anything is written**, so one refused
 * row leaves the set exactly as it was.
 *
 * Each allocation is written as an ordinary `production_entries` row — which
 * is what makes every reader of the shift book correct for free — and the
 * job's own status and its order's are re-synced once each afterwards, the
 * same two calls booking output directly already makes.
 */
productionLotsRouter.post('/:id/allocations', requirePermission('output', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const lot = lotById(id);
  if (!lot) return res.status(404).json({ error: 'Production entry not found' });

  const raw = Array.isArray((req.body ?? {}).lines) ? (req.body as { lines: unknown[] }).lines : null;
  if (!raw) return res.status(400).json({ error: 'Send the allocations as `lines`' });

  const lines: { work_order_id: number; qty: number }[] = [];
  const seen = new Set<number>();
  let running = 0;
  for (const r of raw) {
    const row = (r ?? {}) as Record<string, unknown>;
    const workOrderId = Number(row.work_order_id);
    const sent = row.qty === undefined || row.qty === null || row.qty === '' ? 0 : Number(row.qty);
    const qty = round2(sent || 0);
    if (!Number.isInteger(workOrderId) || workOrderId <= 0) {
      return res.status(400).json({ error: 'Each allocation needs a work order' });
    }
    /*
     * **A blank is dropped and a wrong figure is refused**, which is the split
     * `despatchBatchError` records: the form draws a box per eligible job and
     * most are left empty, so a zero is a line nobody put on the set — but a
     * negative or an unreadable quantity cannot be typed into it at all
     * (`min={0}`, and the box floors at nothing), so one can only arrive from
     * an API call, and dropping it would report a save that quietly left out
     * the very line somebody meant to make.
     */
    if (!Number.isFinite(sent) || sent < 0) {
      return res.status(400).json({ error: 'An allocation must be more than zero.' });
    }
    // Refused rather than merged, the `despatchBatchError` rule: quietly
    // adding two lines for one job would hide a double entry somebody meant
    // to correct.
    if (seen.has(workOrderId)) {
      return res.status(400).json({ error: 'The same work order is listed twice' });
    }
    seen.add(workOrderId);
    // A zero is how a line is taken off the set, and is not an allocation.
    if (qty <= 0) continue;
    // Judged as a set: `running` is what the lines before this one claimed,
    // and the guard itself ignores what this lot has already handed out
    // because the save is about to replace it.
    const bad = allocationError(lot, workOrderId, qty, { inSet: running });
    if (bad) return res.status(400).json({ error: bad });
    running = round2(running + qty);
    lines.push({ work_order_id: workOrderId, qty });
  }

  const orders = new Set<number>();
  transaction(() => {
    // Replace: the old rows go, then the new ones are written. The same
    // delete-and-reinsert `saveItems` uses for every document's lines.
    const old = db.prepare('SELECT work_order_id FROM production_entries WHERE lot_id = ?')
      .all(id) as { work_order_id: number }[];
    const touched = new Set<number>(old.map((r) => Number(r.work_order_id)));
    db.prepare('DELETE FROM production_entries WHERE lot_id = ?').run(id);
    for (const l of lines) {
      db.prepare(
        `INSERT INTO production_entries
           (work_order_id, lot_id, date, shift, qty_ok, qty_reject, notes, created_by)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      ).run(l.work_order_id, id, lot.date, lot.shift, l.qty,
        `Allocated from daily production #${id}`, req.user!.id);
      touched.add(l.work_order_id);
    }
    for (const workOrderId of touched) {
      syncJobStatus(workOrderId);
      const row = db.prepare('SELECT order_id FROM work_orders WHERE id = ?')
        .get(workOrderId) as { order_id: number } | undefined;
      if (row) orders.add(Number(row.order_id));
    }
  });
  // Once per order touched, not once per job — the rule the bulk plan follows.
  for (const orderId of orders) syncOrderStatus(orderId);
  res.json({ ...lotById(id)!, allocations: allocationsOf(id) });
});

/**
 * Delete a lot, and its allocations with it.
 *
 * **No guard**, deliberately: `lot_id` is `ON DELETE CASCADE`, so the
 * allocations go and each job's made figure falls by exactly what that lot
 * gave it — which is the rule `production.ts` already states about deleting a
 * mis-keyed shift, and is the only honest answer when the shift did not
 * happen. The jobs are re-synced afterwards so a status raised by this output
 * comes back down.
 */
productionLotsRouter.delete('/:id', requirePermission('output', 'full'), (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const lot = lotById(id);
  if (!lot) return res.status(404).json({ error: 'Production entry not found' });
  const touched = (db.prepare('SELECT DISTINCT work_order_id FROM production_entries WHERE lot_id = ?')
    .all(id) as { work_order_id: number }[]).map((r) => Number(r.work_order_id));
  const orders = new Set<number>();
  transaction(() => {
    db.prepare('DELETE FROM production_lots WHERE id = ?').run(id);
    for (const workOrderId of touched) {
      syncJobStatus(workOrderId);
      const row = db.prepare('SELECT order_id FROM work_orders WHERE id = ?')
        .get(workOrderId) as { order_id: number } | undefined;
      if (row) orders.add(Number(row.order_id));
    }
  });
  for (const orderId of orders) syncOrderStatus(orderId);
  res.json({ ok: true });
});
