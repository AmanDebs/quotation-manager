import { Router } from 'express';
import { db } from '../db/connection.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { canAccessCustomer, scopeClause } from '../middleware/scope.js';
import { syncInvoicesForPayment } from '../services/invoiceStatus.js';
import { currencyMismatchSql } from '../services/receivables.js';
import { listBody } from '../services/pagination.js';
import { searchClause } from '../services/search.js';
import { carrierName } from '../services/carriers.js';
import { buildXlsx, attachmentName, type Column } from '../services/xlsx.js';
import { allows } from '../middleware/auth.js';
import { pageRequest } from '../services/pagination.js';
import { trackerRows, trackerSummary, type TrackerRow, type TrackerShipment, type TrackerStatus } from '../services/invoiceTracker.js';

export const paymentsRouter = Router();

/**
 * Money in, as a register.
 *
 * Payments could only ever be seen on the one document they were banked
 * against — this router had a POST and a DELETE and no way to read anything —
 * so "what came in this week" and "which of these is credited to nothing" had
 * no answer outside the dashboard's Cash Collected bar.
 *
 * It is deliberately **not** an allocation report. Where an advance ends up is
 * `services/receivables.ts`'s question and is answered on the invoice and on
 * the customer's page; this says what arrived, from whom, and against which
 * document. A second opinion about allocation is the one thing this must not
 * grow into.
 */
const listSql = `
  SELECT p.*,
         c.name AS customer_name,
         COALESCE(i.number, pi.number, o.number) AS against_number,
         CASE WHEN p.invoice_id IS NOT NULL THEN 'invoice'
              WHEN p.pi_id IS NOT NULL THEN 'proforma'
              WHEN p.order_id IS NOT NULL THEN 'order' ELSE '' END AS against_type,
         COALESCE(i.currency, pi.currency, o.currency) AS doc_currency,
         ${currencyMismatchSql('p.currency', 'COALESCE(i.currency, pi.currency, o.currency)')} AS mismatched
  FROM payments p
  LEFT JOIN customers c ON c.id = p.customer_id
  LEFT JOIN commercial_invoices i ON i.id = p.invoice_id
  LEFT JOIN proforma_invoices pi ON pi.id = p.pi_id
  LEFT JOIN orders o ON o.id = p.order_id`;

/** Built once so the list and anything derived from it cannot drift apart. */
function registerWhere(req: AuthedRequest): { where: string[]; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const scope = scopeClause(req, 'p.customer_id');
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  if (req.query.from) { where.push('p.date >= ?'); params.push(String(req.query.from)); }
  if (req.query.to) { where.push('p.date <= ?'); params.push(String(req.query.to)); }
  if (Number(req.query.customer_id) > 0) { where.push('p.customer_id = ?'); params.push(Number(req.query.customer_id)); }
  if (req.query.currency) { where.push('p.currency = ?'); params.push(String(req.query.currency)); }
  if (req.query.method) { where.push('p.method = ?'); params.push(String(req.query.method)); }
  // An advance is banked against a proforma — or against the sales order,
  // where there is no proforma — and a settlement against an invoice. They are
  // different things to look at, so they can be asked for separately, and
  // `advance` is the two halves of one question read together.
  if (req.query.against === 'proforma') where.push('p.pi_id IS NOT NULL AND p.invoice_id IS NULL');
  if (req.query.against === 'order') where.push('p.order_id IS NOT NULL AND p.invoice_id IS NULL');
  if (req.query.against === 'advance') where.push('p.invoice_id IS NULL AND (p.pi_id IS NOT NULL OR p.order_id IS NOT NULL)');
  if (req.query.against === 'invoice') where.push('p.invoice_id IS NOT NULL');
  /*
   * The filter this register largely exists for: money in a currency the
   * document it sits against is not billed in, which `receivables.ts` refuses
   * to allocate and reports instead. Until now that report appeared on one
   * document at a time, so nobody could ask how many there were.
   */
  if (req.query.mismatched === '1') {
    where.push(currencyMismatchSql('p.currency', 'COALESCE(i.currency, pi.currency, o.currency)'));
  }
  // Bank reference first: "did we get SWIFT REF 8842544" is the lookup this
  // page will actually be opened for.
  const search = searchClause(
    ['p.reference', 'p.method', 'p.notes', 'c.name', 'i.number', 'pi.number', 'o.number'],
    String(req.query.q ?? ''),
  );
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  return { where, params };
}

/**
 * The figures over the strip, measured over the **whole filtered set** rather
 * than the page — a page total wearing the words of a register total is worse
 * than no total, the rule `routes/despatches.ts` states about its own.
 *
 * Money is grouped by currency and never added across them, for
 * `receivables.ts`'s reason: there is no rate stored anywhere, and inventing
 * one would put a fiction on a ledger.
 */
function registerSummary(sql: string, params: unknown[]) {
  const rows = db.prepare(
    `SELECT currency, COUNT(*) AS count, SUM(amount) AS amount FROM (${sql})
     GROUP BY currency ORDER BY currency`
  ).all(...(params as never[])) as { currency: string; count: number; amount: number }[];
  const mismatched = db.prepare(
    `SELECT COUNT(*) AS c FROM (${sql}) WHERE mismatched = 1`
  ).get(...(params as never[])) as { c: number };
  return {
    payments: rows.reduce((n, r) => n + r.count, 0),
    by_currency: rows.map((r) => ({ ...r, amount: Math.round(r.amount * 100) / 100 })),
    mismatched: mismatched.c,
  };
}

/* ---------------------------------------------------------------- tracker */

/**
 * The invoice tracker's rows, filtered and scoped in SQL and decorated by
 * `services/invoiceTracker.ts`. The WHERE is built once and shared with the
 * spreadsheet export, the rule every list here follows. See the service for
 * why the status filter and the paging happen after the fetch.
 */
function trackerWhere(req: AuthedRequest, except?: 'currency'): { where: string[]; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  const scope = scopeClause(req, 'i.customer_id');
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  if (req.query.export === '1' || req.query.export === '0') { where.push('i.is_export = ?'); params.push(Number(req.query.export)); }
  if (req.query.from) { where.push('i.date >= ?'); params.push(String(req.query.from)); }
  if (req.query.to) { where.push('i.date <= ?'); params.push(String(req.query.to)); }
  if (Number(req.query.customer_id) > 0) { where.push('i.customer_id = ?'); params.push(Number(req.query.customer_id)); }
  /*
   * One currency, so the strip states one balance rather than three
   * (2026-12-30). In the WHERE rather than after the fetch, unlike the status
   * below, because it is a column on the invoice — so the summary and the
   * download narrow with the rows for free. A currency the book does not hold
   * is **applied and matches nothing** rather than ignored, which is the
   * honest answer where `export=2` is not: that key has two values and a third
   * means nothing, where `JPY` is a well-formed currency this book happens not
   * to have. The picker only ever offers real ones.
   */
  const currency = String(req.query.currency ?? '').trim().toUpperCase();
  if (except !== 'currency' && currency) { where.push('i.currency = ?'); params.push(currency); }
  // Number, customer, or the references a forwarder emails about.
  const search = searchClause(
    ['i.number', 'c.name', "(SELECT group_concat(bl_no || ' ' || container_no, ' ') FROM despatches d WHERE d.invoice_id = i.id)"],
    String(req.query.q ?? ''),
  );
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  return { where, params };
}

/**
 * The currencies this book holds under every filter **but** the currency one
 * — the facet rule: a list narrowed by its own filter offers only what is
 * already picked, and the choice could never be undone.
 */
function trackerCurrencies(req: AuthedRequest): string[] {
  const { where, params } = trackerWhere(req, 'currency');
  const rows = db.prepare(
    `SELECT DISTINCT i.currency AS currency
       FROM commercial_invoices i LEFT JOIN customers c ON c.id = i.customer_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY i.currency`
  ).all(...(params as never[])) as { currency: string }[];
  return rows.map((r) => String(r.currency || '')).filter(Boolean);
}

/**
 * **A settled invoice is hidden unless it is asked for** (2026-12-30, the
 * client: *"Hide completed payments"*). This page is a to-do — what is still
 * owed and by when — and on a book of 56 invoices 24 of them were settled
 * rows nobody acts on. The quotation list's own `SHOWN_BY_DEFAULT` rule: the
 * default applies **only when nothing was asked for**, naming a status shows
 * exactly what was named, and `all` shows everything.
 */
function trackerStatusFilter(req: AuthedRequest): TrackerStatus | null {
  const status = String(req.query.status ?? '').trim();
  if (status === 'all') return null;
  if (status === 'completed') return 'completed';
  return 'pending';
}

function trackerAll(req: AuthedRequest): TrackerRow[] {
  const { where, params } = trackerWhere(req);
  const invoices = db.prepare(
    `SELECT i.id, i.number, i.date, i.customer_id, COALESCE(c.name, '') AS customer_name,
            i.currency, i.is_export, i.grand_total, i.due_date,
            COALESCE(i.prepared_by, '') AS spoc
       FROM commercial_invoices i LEFT JOIN customers c ON c.id = i.customer_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY i.date DESC, i.id DESC`
  ).all(...(params as never[])) as unknown as Parameters<typeof trackerRows>[0];
  // The sea leg is the despatch register's; absent, not empty, for a caller
  // who may not read it — decided here, never by the client.
  const rows = trackerRows(invoices, allows(req, 'dispatch'));
  const status = trackerStatusFilter(req);
  return status ? rows.filter((r) => r.status === status) : rows;
}

paymentsRouter.get('/tracker/export', (req: AuthedRequest, res) => {
  const rows = trackerAll(req);
  const join = (r: TrackerRow, f: (s: TrackerShipment) => string) =>
    (r.shipments ?? []).map(f).filter(Boolean).join(', ');
  const sea: Column<TrackerRow>[] = allows(req, 'dispatch') ? [
    { header: 'BL / Container', value: (r) => join(r, (s) => [s.bl_no, s.container_no].filter(Boolean).join(' / ')) },
    { header: 'ETD', value: (r) => join(r, (s) => s.etd) },
    { header: 'ETA', value: (r) => join(r, (s) => s.eta) },
    { header: 'Documents', value: (r) => join(r, (s) => [s.docs_status, s.docs_method].filter(Boolean).join(' - ')) },
    /*
     * Where the box is tracked, beside the sea leg it belongs to — the
     * download has to hold what the table above it holds.
     *
     * Two columns where the screen has one cell, which is the file saying
     * more rather than less: the cell is a link whose text is the line's
     * name, and a spreadsheet has no link to click — so the **name** is what
     * is read and the **address** is what is pasted. The address is
     * `trackingFor`'s own, so the file cannot point somewhere the page does
     * not; a stored line with no verified page writes its name and no link.
     */
    { header: 'Shipping line', value: (r) => join(r, (s) => carrierName(s.carrier)) },
    { header: 'Tracking link', value: (r) => join(r, (s) => s.tracking?.href ?? '') },
  ] : [];
  const cols: Column<TrackerRow>[] = [
    { header: 'CI No', value: (r) => r.number },
    { header: 'Customer', value: (r) => r.customer_name },
    // Beside the customer, where it sits on screen and on the Due sheet — the
    // download has to hold what the table above it holds.
    { header: 'SPOC', value: (r) => r.spoc },
    { header: 'Type', value: (r) => (r.is_export ? 'Export' : 'Domestic') },
    { header: 'Currency', value: (r) => r.currency },
    { header: 'CI Amt', value: (r) => r.grand_total, type: 'money' },
    { header: 'CI Date', value: (r) => r.date, type: 'date' },
    ...sea,
    { header: 'Advance received', value: (r) => r.advance_applied, type: 'money' },
    { header: 'Received', value: (r) => r.amount_received, type: 'money' },
    { header: 'Credited', value: (r) => r.credited, type: 'money' },
    { header: 'Balance', value: (r) => r.balance_due, type: 'money' },
    { header: 'Due date', value: (r) => r.due_date, type: 'date' },
    { header: 'Status', value: (r) => (r.status === 'completed' ? 'Completed' : 'Pending') },
  ];
  const file = buildXlsx('Invoice tracker', cols, rows);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', attachmentName(`Invoice tracker ${new Date().toISOString().slice(0, 10)}.xlsx`));
  res.send(file);
});

paymentsRouter.get('/tracker', (req: AuthedRequest, res) => {
  const all = trackerAll(req);
  const p = pageRequest(req.query as Record<string, unknown>);
  if (!p) return res.json(all);
  const pages = Math.max(1, Math.ceil(all.length / p.limit));
  const page = Math.min(p.page, pages);
  const rows = all.slice((page - 1) * p.limit, page * p.limit);
  res.json({ rows, total: all.length, page, pages, limit: p.limit, summary: trackerSummary(all, trackerCurrencies(req)) });
});

paymentsRouter.get('/', (req: AuthedRequest, res) => {
  const { where, params } = registerWhere(req);
  const sql = `${listSql}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
  const body = listBody<Record<string, unknown>>(req.query, {
    // Ends in an id, because `date` alone is not a total ordering and which of
    // two payments banked on one day lands on which page would otherwise be
    // undefined — `services/pagination.ts` states the rule.
    sql, order: 'ORDER BY p.date DESC, p.id DESC', params,
  });
  res.json(Array.isArray(body) ? body : { ...body, summary: registerSummary(sql, params) });
});

/**
 * The register as a spreadsheet — the whole filtered set, never a page.
 *
 * Declared above `/methods` for tidiness rather than necessity: this router
 * has no `GET /:id` for "export" to be mistaken for. It shares `registerWhere`
 * with the list, so a download cannot hold rows the table above it did not.
 *
 * `Credited to` is the column worth having in Excel: a payment in a currency
 * its document is not billed in is allocated to nothing, and a reconciliation
 * that silently dropped it would be wrong in the direction nobody checks.
 */
const paymentColumns: Column<Record<string, unknown>>[] = [
  { header: 'Date', value: (r) => String(r.date ?? ''), type: 'date' },
  { header: 'Customer', value: (r) => String(r.customer_name ?? '') },
  { header: 'Against', value: (r) => String(r.against_number ?? '') },
  {
    header: 'Type',
    value: (r) => (r.against_type === 'invoice' ? 'Against invoice'
      : r.against_type === 'order' ? 'Advance (order)'
      : r.against_type === 'proforma' ? 'Advance' : ''),
  },
  { header: 'Method', value: (r) => String(r.method ?? '') },
  { header: 'Reference', value: (r) => String(r.reference ?? '') },
  // `money` rather than `number`, so Excel shows it as currency and it can
  // still be summed — the rule `services/xlsx.ts` exists to enforce.
  { header: 'Amount', value: (r) => Number(r.amount ?? 0), type: 'money' },
  { header: 'Currency', value: (r) => String(r.currency ?? '') },
  { header: 'Document currency', value: (r) => String(r.doc_currency ?? '') },
  {
    header: 'Credited to',
    value: (r) => (Number(r.mismatched) === 1
      ? `Nothing — document is in ${String(r.doc_currency ?? '')}`
      : String(r.against_number ?? '')),
  },
  { header: 'Notes', value: (r) => String(r.notes ?? '') },
];

paymentsRouter.get('/export', (req: AuthedRequest, res) => {
  const { where, params } = registerWhere(req);
  const rows = db.prepare(
    `${listSql}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY p.date DESC, p.id DESC`
  ).all(...(params as never[])) as Record<string, unknown>[];
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${attachmentName('Payments')}"`);
  res.send(buildXlsx('Payments', paymentColumns, rows));
});

/** The distinct methods actually used, so the filter offers what is on file. */
paymentsRouter.get('/methods', (req: AuthedRequest, res) => {
  const scope = scopeClause(req, 'p.customer_id');
  const rows = db.prepare(
    `SELECT DISTINCT p.method FROM payments p
     ${scope.sql ? `WHERE ${scope.sql} AND` : 'WHERE'} TRIM(p.method) <> ''
     ORDER BY p.method`
  ).all(...(scope.params as never[])) as { method: string }[];
  res.json(rows.map((r) => r.method));
});

paymentsRouter.post('/', (req: AuthedRequest, res) => {
  const body = req.body ?? {};
  const amount = Number(body.amount);
  if (!amount || amount <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });
  if (!body.pi_id && !body.invoice_id && !body.order_id) {
    return res.status(400).json({ error: 'Payment must be linked to a proforma, a sales order or an invoice' });
  }

  // Inherit customer/currency from the linked document. A payment is only
  // recordable by someone who may see that document, so out-of-scope ids read
  // as "not found" exactly like the document routes.
  //
  // **Exactly one link is written**, in this precedence, so a row sits in one
  // advance pool and can never be drawn against an invoice twice — the rule
  // `receivables.ts` relies on. The order page sends `pi_id` wherever the order
  // has a proforma, so the proforma's own document still states its advance.
  let customerId: number | null = null;
  let currency = 'INR';
  if (body.invoice_id) {
    const inv = db.prepare('SELECT customer_id, currency FROM commercial_invoices WHERE id = ?').get(Number(body.invoice_id)) as
      | { customer_id: number; currency: string } | undefined;
    if (!inv || !canAccessCustomer(req, inv.customer_id)) return res.status(404).json({ error: 'Invoice not found' });
    customerId = inv.customer_id;
    currency = inv.currency;
  } else if (body.pi_id) {
    const pi = db.prepare('SELECT customer_id, currency FROM proforma_invoices WHERE id = ?').get(Number(body.pi_id)) as
      | { customer_id: number; currency: string } | undefined;
    if (!pi || !canAccessCustomer(req, pi.customer_id)) return res.status(404).json({ error: 'Proforma invoice not found' });
    customerId = pi.customer_id;
    currency = pi.currency;
  } else if (body.order_id) {
    const order = db.prepare('SELECT customer_id, currency FROM orders WHERE id = ?').get(Number(body.order_id)) as
      | { customer_id: number; currency: string } | undefined;
    if (!order || !canAccessCustomer(req, order.customer_id)) return res.status(404).json({ error: 'Sales order not found' });
    customerId = order.customer_id;
    currency = order.currency;
  }

  const info = db.prepare(
    `INSERT INTO payments (pi_id, invoice_id, order_id, customer_id, date, amount, currency, method, reference, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    body.pi_id ? Number(body.pi_id) : null,
    body.invoice_id ? Number(body.invoice_id) : null,
    !body.pi_id && !body.invoice_id && body.order_id ? Number(body.order_id) : null,
    customerId,
    String(body.date ?? new Date().toISOString().slice(0, 10)),
    amount,
    currency,
    String(body.method ?? ''),
    String(body.reference ?? ''),
    String(body.notes ?? '')
  );
  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(info.lastInsertRowid)) as
    { invoice_id: number | null; pi_id: number | null; order_id: number | null };
  // Being paid is a fact about the invoice, so its status follows it. An
  // advance moves every invoice raised from that proforma, not just one.
  syncInvoicesForPayment(payment);
  res.status(201).json(payment);
});

paymentsRouter.delete('/:id', (req: AuthedRequest, res) => {
  const id = Number(req.params.id);
  const payment = db.prepare('SELECT customer_id, invoice_id, pi_id, order_id FROM payments WHERE id = ?').get(id) as
    | { customer_id: number | null; invoice_id: number | null; pi_id: number | null; order_id: number | null } | undefined;
  if (!payment || !canAccessCustomer(req, payment.customer_id)) return res.status(404).json({ error: 'Payment not found' });
  db.prepare('DELETE FROM payments WHERE id = ?').run(id);
  // Deleting a mis-keyed payment reopens the balance, so anything it had marked
  // paid goes back to what it was. Read the links before the row is gone.
  syncInvoicesForPayment(payment);
  res.json({ ok: true });
});
