import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { requirePermission } from '../middleware/auth.js';
import { scopeClause, canAccessCustomer } from '../middleware/scope.js';
import { despatchLimitError, despatchDateError, advanceBlockError } from '../services/despatchLimits.js';
import { syncOrderStatus } from '../services/orderStatus.js';
import { listBody } from '../services/pagination.js';
import { searchClause } from '../services/search.js';
import { nextNumber } from '../services/numbering.js';
import { SEA_LEG, DOCS_OUTSTANDING_D } from '../services/despatch.js';
import { readyLines } from '../services/dispatchReady.js';
import { CARRIERS, carrierByCode } from '../services/carriers.js';
import { batchesOnDespatch, setDespatchBatches, despatchBatchError } from '../services/batch.js';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import {
  columnWhere, readColumnFilters, facetOver, isColumnOf, type ColumnSpecs,
} from '../services/columnFilters.js';

export const despatchesRouter = Router();

/**
 * What actually left the gate.
 *
 * The order desk's Despatch sheet: plant, date, boxes, destination,
 * transporter, CN number. Deliberately **not** derived from invoices — a lorry
 * can leave before the paperwork, which the real sheet shows happening
 * regularly, and a record that cannot describe that is not a record of
 * despatch.
 *
 * It also does not *replace* the invoice walk. `dispatchProgress()` remains the
 * money truth; these rows are the physical one, and the Dispatch tab shows both
 * side by side so a gap between them is visible rather than silently
 * reconciled to whichever number was written last.
 *
 * No document number: the real sheet identifies a despatch by its consignment
 * note or the invoice raised for it, and inventing a third series would give
 * the floor one more number to quote wrongly.
 */

const listSql = `
  SELECT d.*, o.number AS order_number, o.customer_id,
         -- Which book the order is on, so the register can offer Raise
         -- invoice on an export trip alone: POST /invoices refuses a domestic
         -- one outright (a domestic sale is invoiced in Tally, 2026-09-16),
         -- and a button that can only answer 409 is the
         -- form-offers-what-the-API-refuses trap. (No backticks: this comment
         -- is inside a template literal.)
         o.is_export,
         c.name AS customer_name,
         l.name AS location_name, t.name AS transporter_name,
         i.number AS invoice_number, u.name AS created_by_name,
         -- What went on the lorry, summed here rather than on the screen
         -- (2026-10-16). The export already wrote these two subqueries out
         -- beside a near-copy of this statement, and the page added the same
         -- figures up again over the items it had fetched — three expressions
         -- of one sum, which is how three readers come to disagree. They are
         -- one column now, which is also what lets a heading filter on them
         -- mean the figure printed in the cell.
         COALESCE((SELECT SUM(di.qty) FROM despatch_items di WHERE di.despatch_id = d.id), 0) AS pieces,
         COALESCE((SELECT SUM(di.packs) FROM despatch_items di WHERE di.despatch_id = d.id), 0) AS boxes
  FROM despatches d
  JOIN orders o ON o.id = d.order_id
  JOIN customers c ON c.id = o.customer_id
  LEFT JOIN locations l ON l.id = d.location_id
  LEFT JOIN transporters t ON t.id = d.transporter_id
  LEFT JOIN commercial_invoices i ON i.id = d.invoice_id
  LEFT JOIN users u ON u.id = d.created_by`;

const numOrNull = (v: unknown) =>
  v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v);

function accessible(req: AuthedRequest, id: number) {
  const row = db.prepare(`${listSql} WHERE d.id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row || !canAccessCustomer(req, Number(row.customer_id))) return undefined;
  return row;
}

function withItems(row: Record<string, unknown>) {
  row.items = db.prepare('SELECT * FROM despatch_items WHERE despatch_id = ? ORDER BY sort_order, id')
    .all(Number(row.id));
  /*
   * Which identified lots went on this trip — §3's last leg.
   *
   * Not gated on `qc` the way the invoice page's despatch card is gated on
   * `dispatch`: this router is already mounted on `dispatch`, and the two
   * roles holding that (Logistics and the super admin) both hold `qc: view`
   * as well, the spec giving the Dispatch Lead exactly the *Verify COA
   * Clearance* step this answers. So there is no reader here who may see the
   * trip and not its certificates.
   */
  row.batches = batchesOnDespatch(Number(row.id));
  return row;
}

interface ItemInput {
  order_line?: number;
  description?: string;
  qty?: number | null;
  packs?: number | null;
  notes?: string;
}

function saveItems(despatchId: number, items: ItemInput[]) {
  db.prepare('DELETE FROM despatch_items WHERE despatch_id = ?').run(despatchId);
  const ins = db.prepare(
    `INSERT INTO despatch_items (despatch_id, order_line, description, qty, packs, notes, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  // A line with neither pieces nor boxes did not go on the lorry.
  items
    .filter((it) => numOrNull(it.qty) !== null || numOrNull(it.packs) !== null)
    .forEach((it, i) =>
      ins.run(despatchId, Number(it.order_line) || 0, String(it.description ?? ''),
        numOrNull(it.qty), numOrNull(it.packs), String(it.notes ?? ''), i));
}

/**
 * Pieces, boxes and unbilled trips over every despatch matching the filters —
 * not just the page on screen. Built from the list's own query so the two can
 * never disagree about which despatches they are describing.
 */
function despatchSummary(sql: string, params: unknown[]) {
  return db.prepare(
    `WITH f AS (${sql})
     SELECT (SELECT COUNT(*) FROM f) AS trips,
            (SELECT COUNT(*) FROM f WHERE invoice_id IS NULL) AS unbilled,
            COALESCE((SELECT SUM(di.qty) FROM despatch_items di
                       WHERE di.despatch_id IN (SELECT id FROM f)), 0) AS pieces,
            COALESCE((SELECT SUM(di.packs) FROM despatch_items di
                       WHERE di.despatch_id IN (SELECT id FROM f)), 0) AS boxes,
            (SELECT COUNT(*) FROM f WHERE eta <> '' OR etd <> '') AS with_eta,
            (SELECT COUNT(*) FROM f WHERE docs_status <> '') AS with_docs,
            (SELECT COUNT(*) FROM f WHERE ${SEA_LEG} AND COALESCE(docs_status, '') <> 'received')
              AS docs_pending`
  ).get(...(params as never[])) as {
    trips: number; unbilled: number; pieces: number; boxes: number;
    with_eta: number; with_docs: number; docs_pending: number;
  };
}

/**
 * The register's filters, built once so the list and its export cannot drift
 * apart — an export that quietly disagreed with the table it sits under is
 * worse than no export, which is the rule `routes/orders.ts` states about its
 * own `orderListWhere`.
 */
/**
 * Where the shipping documents have got to, and how they travelled.
 *
 * Blank is the ordinary state and means *not sent yet* — every despatch already
 * on file reads that way, and a domestic lorry never leaves it. The buyer
 * cannot clear the goods without these, which is why it is tracked apart from
 * the goods themselves: a container can be at the port while the paperwork is
 * still on somebody's desk, and that is precisely the row worth finding.
 *
 * Enforced here rather than by a CHECK, for the reason `products.product_type`
 * gives: SQLite cannot ALTER one, and a list like this expects to grow.
 */
export const DOCS_STATUSES = ['', 'sent', 'received'] as const;

export const DOCS_METHODS = ['', 'telex', 'courier'] as const;

/** How the two read on a spreadsheet, where a code helps nobody. */
const DOCS_LABEL: Record<string, string> = { '': 'Not sent', sent: 'Sent', received: 'Received' };
const DOCS_METHOD_LABEL: Record<string, string> = { '': '', telex: 'Telex release', courier: 'Courier' };

const oneOf = (allowed: readonly string[], v: unknown) => {
  const s = String(v ?? '').trim().toLowerCase();
  return allowed.includes(s) ? s : null;
};

function despatchListWhere(req: AuthedRequest): { where: string[]; params: unknown[] } {
  const scope = scopeClause(req, 'o.customer_id');
  const where: string[] = [];
  const params: unknown[] = [];
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  if (req.query.order_id) { where.push('d.order_id = ?'); params.push(Number(req.query.order_id)); }
  if (req.query.location_id) { where.push('d.location_id = ?'); params.push(Number(req.query.location_id)); }
  if (req.query.customer_id) { where.push('o.customer_id = ?'); params.push(Number(req.query.customer_id)); }
  /*
   * Export or domestic, read off the **order** behind the trip rather than off
   * the despatch (2026-11-14). A trip has no such flag and deliberately gains
   * none: giving it one would be a second copy able to disagree with the
   * document the goods are being sent against. The same key the order book and
   * the Work Orders list already answer to, read the same way, so a link
   * carrying `export=1` means one thing everywhere.
   *
   * It is the question this register could not ask, and the two halves of it
   * are different work: an export trip is a container with a bill of lading,
   * an ETA and documents that have to reach the buyer, where a domestic one is
   * a lorry with a consignment note. Half the columns on this page are about
   * the first kind.
   */
  if (req.query.export === '1' || req.query.export === '0') {
    where.push('o.is_export = ?');
    params.push(Number(req.query.export));
  }
  if (req.query.from) { where.push('d.date >= ?'); params.push(String(req.query.from)); }
  if (req.query.to) { where.push('d.date <= ?'); params.push(String(req.query.to)); }
  /*
   * What somebody actually has in hand when they open this register: a
   * container or BL number off a forwarder's email, a CN or vehicle number off
   * a transporter's, or our own order number and the customer's name from
   * inside. Destination rides along because "everything that went to
   * Mogadishu" is a real question and this list has no other way to ask it.
   *
   * Server-side, like every other register here: the list is paged, so
   * filtering the rows already fetched would search the page in hand rather
   * than the book. Through `searchClause`, so `%` and `_` are escaped and the
   * clause is bracketed — without the brackets `scope AND a LIKE ? OR b LIKE ?`
   * binds as `(scope AND a) OR b`, and the search becomes a way straight past
   * data scoping.
   */
  const search = searchClause(
    ['d.container_no', 'd.bl_no', 'd.cn_no', 'd.vehicle_no', 'o.number', 'c.name', 'd.destination'],
    String(req.query.q ?? ''),
  );
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  // Gone but not billed — the reason these rows exist at all.
  if (req.query.uninvoiced === '1') where.push('d.invoice_id IS NULL');
  /*
   * Shipments whose documents are still outstanding, which is the question the
   * export sheet's two "Documents Status" columns exist to answer. `pending`
   * is deliberately "not received", not "not sent": documents posted a week ago
   * and still not with the buyer are exactly the case worth chasing.
   */
  if (req.query.docs === 'pending') {
    // Shipments only — see `services/despatch.ts`. Asked of the whole register
    // this would return every domestic lorry ever recorded.
    where.push(DOCS_OUTSTANDING_D);
  } else if (req.query.docs === 'sent') where.push("d.docs_status = 'sent'");
  else if (req.query.docs === 'received') where.push("d.docs_status = 'received'");
  // Arriving between two dates — an ETA is a real date so it can be asked for.
  if (req.query.eta_from) { where.push("d.eta <> '' AND d.eta >= ?"); params.push(String(req.query.eta_from)); }
  if (req.query.eta_to) { where.push("d.eta <> '' AND d.eta <= ?"); params.push(String(req.query.eta_to)); }
  return { where, params };
}

const whereSql = (where: string[]) => (where.length ? `WHERE ${where.join(' AND ')}` : '');

/**
 * The despatch register as a spreadsheet.
 *
 * Declared **above `/:id`**, or Express reads "export" as a despatch id — the
 * trap every export in this codebase has to step over.
 *
 * The desk's own sheet runs to roughly 465 rows a month and reconciling it
 * against ours is done in Excel, so this is the list people actually need out.
 * Pieces and boxes are summed **in SQL** rather than by loading each trip's
 * items: the list does the latter because it shows the lines, and the export
 * only needs the totals.
 */
const despatchColumns: Column<Record<string, unknown>>[] = [
  { header: 'Date', value: (r) => String(r.date ?? ''), type: 'date' },
  { header: 'Plant', value: (r) => String(r.location_name ?? '') },
  { header: 'Order', value: (r) => String(r.order_number ?? '') },
  { header: 'Customer', value: (r) => String(r.customer_name ?? '') },
  { header: 'Destination', value: (r) => String(r.destination ?? '') },
  { header: 'Transporter', value: (r) => String(r.transporter_name ?? '') },
  { header: 'CN no.', value: (r) => String(r.cn_no ?? '') },
  { header: 'Vehicle', value: (r) => String(r.vehicle_no ?? '') },
  // The sea leg, in the order the export sheet reads them. Blank on a domestic
  // lorry, and `itemsTable`'s rule does not apply here — a spreadsheet column
  // that is empty for half the rows is still the column somebody filters on.
  { header: 'BL no.', value: (r) => String(r.bl_no ?? '') },
  { header: 'Container no.', value: (r) => String(r.container_no ?? '') },
  { header: 'ETD', value: (r) => String(r.etd ?? ''), type: 'date' },
  { header: 'ETA', value: (r) => String(r.eta ?? ''), type: 'date' },
  // As words, not codes: this is the column somebody reconciling filters on,
  // the call the QC register's verdict column already makes.
  { header: 'Documents', value: (r) => DOCS_LABEL[String(r.docs_status ?? '')] ?? '' },
  { header: 'Sent by', value: (r) => DOCS_METHOD_LABEL[String(r.docs_method ?? '')] ?? '' },
  { header: 'Documents date', value: (r) => String(r.docs_date ?? ''), type: 'date' },
  { header: 'Pieces', value: (r) => Number(r.pieces ?? 0), type: 'number' },
  { header: 'Boxes', value: (r) => Number(r.boxes ?? 0), type: 'number' },
  { header: 'Invoice', value: (r) => String(r.invoice_number ?? '') },
  // The column the paper sheet could not have, and the reason to open this one.
  { header: 'Billed', value: (r) => (r.invoice_id ? 'Yes' : 'Not billed') },
  // Free text on the real sheet — "5-6 Days" and the like.
  { header: 'Tentative delivery', value: (r) => String(r.tentative_delivery ?? '') },
  { header: 'Freight terms', value: (r) => String(r.freight_terms ?? '') },
  { header: 'Notes', value: (r) => String(r.notes ?? '') },
];

/*
 * What each heading of the register can be filtered by (2026-10-16, the
 * client: *"Add the same filters to Despatches and Purchase Orders"*). The
 * quotation list's own spec states the rule; this register's exceptions are
 * its own, and there are more of them than anywhere else because this page
 * has carried a row of filters above its table since it was written.
 *
 * So *Date*, *From*, *Customer* and *Documents* keep the controls they have —
 * the first three because their keys are `from`/`to` and ids rather than the
 * names the cells print, and *Documents* because `?docs=pending` is a derived
 * question (not received, asked of sea-leg trips alone) rather than a match on
 * the column. *Reference* has none either: it prints whichever pair of
 * references a trip carries, and the search box already covers all four.
 *
 * **ETA is the one that folds in**, and cleanly: a `dates` funnel under
 * `param: 'eta'` reads `eta_from`/`eta_to`, which is exactly the key the
 * dashboard's *arriving this week* chip already links with — so that chip
 * still lands and the dropdown can now clear what it set, which it could not
 * before.
 */
export const DESPATCH_FILTERABLE = {
  order: { sql: 'order_number', kind: 'values' },
  destination: { sql: 'destination', kind: 'values' },
  transporter: { sql: 'transporter_name', kind: 'values' },
  eta: { sql: 'eta', kind: 'dates', param: 'eta' },
  challan: { sql: 'challan_no', kind: 'values' },
  pieces: { sql: 'pieces', kind: 'numbers' },
  boxes: { sql: 'boxes', kind: 'numbers' },
} as const satisfies ColumnSpecs;

/**
 * The register as one statement, filters and all — the quotation list's own
 * shape, and see its comment for why it is wrapped whether or not a funnel is
 * set. The outer layer is the only place a filter on *Sales Order*,
 * *Transporter*, *Pieces* or *Boxes* can live, those being a join's alias and
 * two correlated sums.
 *
 * **The summary reads the same statement**, so the pieces, boxes and unbilled
 * count over the table always describe the rows under it. A figure measured
 * over a different set in the same words is worse than no figure.
 */
const LIST_ORDER = 'ORDER BY date DESC, id DESC';

function despatchListQuery(
  req: AuthedRequest,
  except?: keyof typeof DESPATCH_FILTERABLE,
): { sql: string; params: unknown[] } {
  const { where, params } = despatchListWhere(req);
  const inner = `${listSql} ${whereSql(where)}`;
  const cols = columnWhere(
    DESPATCH_FILTERABLE,
    readColumnFilters(req.query as Record<string, unknown>, DESPATCH_FILTERABLE),
    except,
  );
  return {
    sql: `SELECT * FROM (${inner}) doc${cols.sql.length ? ` WHERE ${cols.sql.join(' AND ')}` : ''}`,
    params: [...params, ...cols.params],
  };
}

despatchesRouter.get('/export', (req: AuthedRequest, res) => {
  // One statement, shared with the list: this used to be a hand-written
  // near-copy of `listSql` carrying the two sums, which is exactly how a
  // download comes to hold different columns from the table above it.
  const { sql, params } = despatchListQuery(req);
  const rows = db.prepare(`${sql} ${LIST_ORDER}`).all(...(params as never[])) as Record<string, unknown>[];

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${attachmentName('Dispatches')}"`);
  res.send(buildXlsx('Dispatches', despatchColumns, rows));
});

despatchesRouter.get('/', (req: AuthedRequest, res) => {
  const { sql, params } = despatchListQuery(req);

  // This list has always been capped — at 300 rows, silently, with no way to
  // reach the 301st. Paging replaces the cap outright: `?limit=` now means a
  // page size rather than a ceiling, and the rows beyond it are reachable.
  const body = listBody<Record<string, unknown>>(req.query, {
    sql, order: LIST_ORDER, params,
  }, (rows) => rows.map(withItems));
  // The strip above the table adds up pieces, boxes and what is still
  // unbilled. Adding up one page of rows would answer a different question in
  // the same words, so the figures come from the whole filtered set.
  res.json(Array.isArray(body) ? body : { ...body, summary: despatchSummary(sql, params) });
});

/**
 * What can be loaded onto a lorry now.
 *
 * **Declared above `/:id`**, or Express reads "ready" as a despatch id — the
 * trap `/export` already sits above that route for.
 *
 * Guarded `dispatch: full` **explicitly rather than leaning on the mount**,
 * which lets any GET through on `view`: this queue is for whoever can actually
 * load a lorry, and Sales holds `dispatch: view` for tracking. A read mounted
 * without its own guard is how a whole list escapes through a route nobody
 * thinks of as part of the module — the trap `routes/pdf.ts` records.
 */
/**
 * The shipping lines the app knows, so the two forms that write one build
 * their picker and their suggestion from **the server's own vocabulary**
 * rather than a copy — the rule `/auth/me` and the permissions matrix follow.
 * A second list on the client is how the picker comes to offer a code the
 * link builder does not know.
 *
 * Declared above `/:id`, or Express reads *carriers* as a despatch id.
 */
/**
 * **Stored as it is given, never refused.** A line the list does not hold is
 * kept — the `unitOptions` rule, so a trip already naming one goes on naming
 * it after the list changes, and a forwarder nobody has added can still be
 * written down. It simply prints without a link until `tracking_url` gives it
 * one. A known code is normalised so the link builder finds it.
 */
const carrierCode = (v: unknown): string => {
  const raw = String(v ?? '').trim();
  return carrierByCode(raw)?.code ?? raw;
};

/**
 * Only an http(s) link is kept. Anything else is a control that goes nowhere,
 * and a `javascript:` href is worse than that — so it is dropped rather than
 * stored and drawn.
 */
const trackingUrl = (v: unknown): string => {
  const raw = String(v ?? '').trim();
  return /^https?:\/\//i.test(raw) ? raw : '';
};

despatchesRouter.get('/carriers', (_req: AuthedRequest, res) => {
  res.json(CARRIERS.map(({ code, name, prefixes }) => ({ code, name, prefixes })));
});

despatchesRouter.get('/ready', requirePermission('dispatch', 'full'), (req: AuthedRequest, res) => {
  res.json(readyLines(req));
});

/**
 * The same answer, counted — what the sidebar badge reads each minute.
 *
 * It calls the same function rather than a second, cheaper SQL: two
 * definitions of "ready" is exactly how a badge comes to disagree with the
 * list it opens, and a badge saying 3 over a queue of 1 is worse than no
 * badge. The cost is bounded by open orders, not by trading volume.
 */
despatchesRouter.get('/ready/count', requirePermission('dispatch', 'full'), (req: AuthedRequest, res) => {
  const { ready, held } = readyLines(req);
  res.json({ ready, held });
});

/**
 * What one column's tick list should offer, over the whole filtered register.
 *
 * Declared **above `/:id`** like `/export` and `/ready` beside it, or Express
 * reads "facet" as a despatch id. Guarded by the router's own mount, and
 * **scoped by `despatchListWhere`** like the list it describes — a facet is
 * real values off real rows, and an unscoped one would hand out the customer
 * book through a filter control.
 */
despatchesRouter.get('/facet', (req: AuthedRequest, res) => {
  const column = String(req.query.column ?? '');
  if (!isColumnOf(DESPATCH_FILTERABLE, column)) {
    return res.status(400).json({ error: `Not a filterable column: ${column}` });
  }
  if (DESPATCH_FILTERABLE[column].kind !== 'values') {
    return res.status(400).json({ error: `${column} is filtered by range, not by a list of values` });
  }
  const { sql, params } = despatchListQuery(req, column);
  return res.json(facetOver(sql, params, DESPATCH_FILTERABLE[column].sql, {
    search: String(req.query.search ?? ''),
  }));
});

despatchesRouter.get('/:id', (req: AuthedRequest, res) => {
  const row = accessible(req, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Dispatch not found' });
  res.json(withItems(row));
});

despatchesRouter.post('/', (req: AuthedRequest, res) => {
  const body = req.body ?? {};
  const order = db.prepare('SELECT id, customer_id, company_id FROM orders WHERE id = ?')
    .get(Number(body.order_id)) as { id: number; customer_id: number; company_id: number } | undefined;
  if (!order || !canAccessCustomer(req, order.customer_id)) {
    return res.status(404).json({ error: 'Sales order not found' });
  }
  if (!String(body.date ?? '').trim()) return res.status(400).json({ error: 'Date is required' });
  const badDate = despatchDateError(order.id, String(body.date), { etd: body.etd, eta: body.eta });
  if (badDate) return res.status(400).json({ error: badDate });
  const items = Array.isArray(body.items) ? (body.items as ItemInput[]) : [];
  if (!items.some((it) => numOrNull(it.qty) !== null || numOrNull(it.packs) !== null)) {
    return res.status(400).json({ error: 'Record what went — pieces or boxes on at least one line' });
  }
  /*
   * **QC does not hold a lorry** (2026-11-03, the client: *"Allow dispatch
   * without COA"*), which withdraws the gate-pass half of their own ERP
   * specification's Hard Stop — the half this file still refused with after
   * the commercial invoice's was demoted to a warning that morning. Stated
   * rather than quietly deleted: it is going against something they wrote
   * down, it is their call, and it is `qcBlockError(order.id, items)` and a
   * 409 to put back.
   *
   * **Nobody loses the information.** The rule still runs, in
   * `services/dispatchReady.ts`, where the *Ready to dispatch* queue carries
   * it as `qc_hold` and prints the same sentence; the handoff mail to Quality
   * still fires on a release it holds; and the Quality queue still lists the
   * line. What goes is the refusal.
   */
  // And nothing leaves until the advance the order's own terms ask for has
  // arrived — unless the sales desk has released these very lines, which is
  // that question asked of the person whose question it is. The lines are
  // handed over for exactly that; see `advanceBlockError` for why the PUT is
  // not guarded and for what it deliberately never blocks.
  const unpaid = advanceBlockError(order.id, items);
  if (unpaid) return res.status(409).json({ error: unpaid });
  // A figure below zero, or far past what the line has left to ship. 400 and
  // not 409: nothing conflicts, the number itself is wrong.
  const outOfRange = despatchLimitError(order.id, items);
  if (outOfRange) return res.status(400).json({ error: outOfRange });
  /*
   * And which lots are on the lorry, where somebody says so.
   *
   * The line-level gate above asks whether *some* lot of each line is
   * certified, because until this link existed nothing could ask which one
   * was actually loaded. Naming a lot answers that exactly, so a named lot is
   * held to exactly the specification's Hard Stop — a COA, on this order.
   *
   * 409 for all three of its refusals, like the QC gate it extends: each is
   * the record not supporting the claim rather than a malformed figure, which
   * is what `despatchLimitError` answers 400 for.
   */
  const badLot = despatchBatchError(order.id, body.batch_ids ?? []);
  if (badLot) return res.status(409).json({ error: badLot });
  // Answered with the accepted list rather than letting a typo become a status
  // nothing can filter for — the column carries no CHECK to catch it.
  const docsStatus = oneOf(DOCS_STATUSES, body.docs_status);
  if (docsStatus === null) return res.status(400).json({ error: 'Documents status must be one of: sent, received' });
  const docsMethod = oneOf(DOCS_METHODS, body.docs_method);
  if (docsMethod === null) return res.status(400).json({ error: 'Documents method must be one of: telex, courier' });
  // An invoice can be named, but only one belonging to the same customer.
  const invoiceId = numOrNull(body.invoice_id);
  if (invoiceId !== null) {
    const inv = db.prepare('SELECT customer_id FROM commercial_invoices WHERE id = ?')
      .get(invoiceId) as { customer_id: number } | undefined;
    if (!inv || inv.customer_id !== order.customer_id) {
      return res.status(400).json({ error: 'That invoice belongs to another customer' });
    }
  }

  const id = transaction(() => {
    /*
     * The challan's number, claimed here rather than when it is printed.
     *
     * A despatch deliberately had no number of its own — the desk sheet
     * identifies a trip by its consignment note or its invoice, and inventing
     * a third series would have given the floor one more number to quote
     * wrongly. The delivery challan changes that, because a document that
     * travels with the goods has to be serially numbered to be one.
     *
     * Claimed on **create**, inside the same transaction as every other
     * document in this app, and never at print time: `/api/pdf` is a GET, and
     * a GET that consumes a number from a series would issue one every time
     * somebody opened the file — the same reason the prefill endpoints refuse
     * to approve anything.
     *
     * The company comes from the order, a despatch having none of its own;
     * the date is the trip's, so a back-dated movement draws from that fiscal
     * year's series rather than this one.
     */
    const challan = nextNumber('challan', { companyId: order.company_id, date: String(body.date) });
    const info = db.prepare(
      `INSERT INTO despatches (order_id, location_id, date, destination, transporter_id, cn_no, vehicle_no,
         tentative_delivery, freight_terms, invoice_id, notes,
         bl_no, container_no, etd, eta, docs_status, docs_method, docs_date, carrier, tracking_url,
         challan_no, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      order.id, numOrNull(body.location_id), String(body.date), String(body.destination ?? ''),
      numOrNull(body.transporter_id), String(body.cn_no ?? ''), String(body.vehicle_no ?? ''),
      String(body.tentative_delivery ?? ''), String(body.freight_terms ?? ''),
      invoiceId, String(body.notes ?? ''),
      String(body.bl_no ?? ''), String(body.container_no ?? ''),
      String(body.etd ?? ''), String(body.eta ?? ''),
      docsStatus, docsMethod, String(body.docs_date ?? ''),
      carrierCode(body.carrier), trackingUrl(body.tracking_url), challan,
      req.user!.id
    );
    const despatchId = Number(info.lastInsertRowid);
    saveItems(despatchId, items);
    setDespatchBatches(despatchId, Array.isArray(body.batch_ids) ? body.batch_ids : []);
    return despatchId;
  });

  // Goods leaving is the clearest fact there is about an order's progress.
  syncOrderStatus(order.id);
  res.status(201).json(withItems(accessible(req, id)!));
});

despatchesRouter.put('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = accessible(req, id);
  if (!existing) return res.status(404).json({ error: 'Dispatch not found' });
  const body = req.body ?? {};
  const v = (f: string, def: unknown = '') => body[f] ?? existing[f] ?? def;
  const invoiceId = numOrNull(v('invoice_id', null));
  if (invoiceId !== null) {
    const inv = db.prepare('SELECT customer_id FROM commercial_invoices WHERE id = ?')
      .get(invoiceId) as { customer_id: number } | undefined;
    if (!inv || inv.customer_id !== Number(existing.customer_id)) {
      return res.status(400).json({ error: 'That invoice belongs to another customer' });
    }
  }
  const docsStatus = oneOf(DOCS_STATUSES, v('docs_status'));
  if (docsStatus === null) return res.status(400).json({ error: 'Documents status must be one of: sent, received' });
  const docsMethod = oneOf(DOCS_METHODS, v('docs_method'));
  if (docsMethod === null) return res.status(400).json({ error: 'Documents method must be one of: telex, courier' });
  const badDate = despatchDateError(Number(existing.order_id), String(v('date')), { etd: String(v('etd')), eta: String(v('eta')) });
  if (badDate) return res.status(400).json({ error: badDate });
  if (Array.isArray(body.items)) {
    // The QC gate is a warning rather than a refusal here too (2026-11-03) —
    // see the POST, which carries the reasoning.
    // This despatch's own lines are already in the register, so they are left
    // out of "already sent" — otherwise re-saving an unchanged trip would read
    // as a second shipment of the same goods and refuse itself.
    const outOfRange = despatchLimitError(Number(existing.order_id), body.items as ItemInput[], id);
    if (outOfRange) return res.status(400).json({ error: outOfRange });
  }
  // Checked whenever the key is sent, independently of the lines — the lots on
  // a trip are regularly corrected without a piece count moving.
  if (Array.isArray(body.batch_ids)) {
    const badLot = despatchBatchError(Number(existing.order_id), body.batch_ids);
    if (badLot) return res.status(409).json({ error: badLot });
  }
  transaction(() => {
    // order_id is not editable: moving a despatch would move goods onto
    // another customer's order.
    db.prepare(
      `UPDATE despatches SET location_id = ?, date = ?, destination = ?, transporter_id = ?, cn_no = ?,
         vehicle_no = ?, tentative_delivery = ?, freight_terms = ?, invoice_id = ?, notes = ?,
         bl_no = ?, container_no = ?, etd = ?, eta = ?, docs_status = ?, docs_method = ?, docs_date = ?,
         carrier = ?, tracking_url = ?
       WHERE id = ?`
    ).run(
      numOrNull(v('location_id', null)), String(v('date')), String(v('destination')),
      numOrNull(v('transporter_id', null)), String(v('cn_no')), String(v('vehicle_no')),
      String(v('tentative_delivery')), String(v('freight_terms')), invoiceId, String(v('notes')),
      String(v('bl_no')), String(v('container_no')), String(v('etd')), String(v('eta')),
      docsStatus, docsMethod, String(v('docs_date')),
      carrierCode(v('carrier')), trackingUrl(v('tracking_url')), id
    );
    if (Array.isArray(body.items)) saveItems(id, body.items);
    // Absent means unchanged, the rule the lines follow: a PUT that says
    // nothing about lots must not clear the ones already recorded.
    if (Array.isArray(body.batch_ids)) setDespatchBatches(id, body.batch_ids);
  });
  res.json(withItems(accessible(req, id)!));
});

/**
 * The sea leg alone — BL, container, ETD, ETA and the documents — revised
 * from the invoice tracker (2026-09-14: *"ETA and ETD and Document can be
 * revised"*). A PATCH rather than the PUT above because the tracker holds
 * none of the trip's lines, plant, transporter or lots, and a PUT built from
 * a stale copy of those would overwrite a trip somebody corrected a moment
 * earlier — the reason internal notes have a PATCH of their own. A field
 * omitted is left alone; a field sent blank clears it, the planning contract.
 * Same guard as any write to a trip: `dispatch: full` through the mount.
 */
despatchesRouter.patch('/:id/sea-leg', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = accessible(req, id);
  if (!existing) return res.status(404).json({ error: 'Dispatch not found' });
  const body = req.body ?? {};
  const v = (f: string) => (body[f] === undefined ? String(existing[f] ?? '') : String(body[f] ?? '').trim());
  const docsStatus = oneOf(DOCS_STATUSES, v('docs_status'));
  if (docsStatus === null) return res.status(400).json({ error: 'Documents status must be one of: sent, received' });
  const docsMethod = oneOf(DOCS_METHODS, v('docs_method'));
  if (docsMethod === null) return res.status(400).json({ error: 'Documents method must be one of: telex, courier' });
  // The trip's own date is not revised here, but the sea leg is, and it has
  // to stay in order with it.
  const badDate = despatchDateError(Number(existing.order_id), String(existing.date), { etd: v('etd'), eta: v('eta') });
  if (badDate) return res.status(400).json({ error: badDate });
  // The invoice tracker links a trip it found through the order to the
  // invoice it is looking at. Same rule as the PUT: the invoice must be the
  // same customer's, or a lorry would be billed on somebody else's paper.
  let invoiceId = numOrNull(existing.invoice_id);
  if (body.invoice_id !== undefined) {
    invoiceId = numOrNull(body.invoice_id);
    if (invoiceId !== null) {
      const inv = db.prepare('SELECT customer_id FROM commercial_invoices WHERE id = ?')
        .get(invoiceId) as { customer_id: number } | undefined;
      if (!inv || inv.customer_id !== Number(existing.customer_id)) {
        return res.status(400).json({ error: 'That invoice belongs to another customer' });
      }
    }
  }
  db.prepare(
    `UPDATE despatches SET bl_no = ?, container_no = ?, etd = ?, eta = ?, docs_status = ?, docs_method = ?, docs_date = ?,
         carrier = ?, tracking_url = ?, invoice_id = ?
      WHERE id = ?`
  ).run(
    v('bl_no'), v('container_no'), v('etd'), v('eta'), docsStatus, docsMethod, v('docs_date'),
    carrierCode(v('carrier')), trackingUrl(v('tracking_url')), invoiceId, id,
  );
  res.json(withItems(accessible(req, id)!));
});

despatchesRouter.delete('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const existing = accessible(req, id);
  if (!existing) return res.status(404).json({ error: 'Dispatch not found' });
  transaction(() => {
    db.prepare('DELETE FROM despatch_items WHERE despatch_id = ?').run(id);
    // Stated rather than left to the cascade, like the lines above it.
    db.prepare('DELETE FROM despatch_batches WHERE despatch_id = ?').run(id);
    db.prepare('DELETE FROM despatches WHERE id = ?').run(id);
  });
  // Goods leaving advanced the order; the trip being withdrawn has to be able
  // to take that back, or deleting the only despatch leaves the order reading
  // *Partially dispatched* over an empty register.
  syncOrderStatus(Number(existing.order_id));
  res.json({ ok: true });
});
