import { Router } from 'express';
import { db } from '../db/connection.js';
import { allows, type AuthedRequest } from '../middleware/auth.js';
import { readyLines } from '../services/dispatchReady.js';
import { productionRows, summariseProduction } from '../services/productionReport.js';
import { todayInKolkata } from '../services/despatchLimits.js';
import { addDaysIso } from '../services/months.js';
import { scopeClause } from '../middleware/scope.js';
import { receivedByInvoice, advanceAppliedByInvoice, sameCurrency } from '../services/receivables.js';
import { PIECES_ORDERED_SQL } from '../services/totals.js';
import { STATUS_SQL as PI_STATUS_SQL } from '../services/proformaStatus.js';
import { creditedByInvoice } from '../services/creditNotes.js';
import { defaultCompanyId } from '../services/companies.js';
import { shortfall, onHandAll } from '../services/stock.js';
import { DOCS_OUTSTANDING_D, SEA_LEG_D } from '../services/despatch.js';
import { LIVE_OK, LIVE_REJECT, JOB_START, JOB_END, ORDER_DUE, ORDER_DUE_FROM_JOBS } from '../services/production.js';
import { dueReport } from '../services/reports.js';

export const dashboardRouter = Router();

/**
 * All stats accept ?from=YYYY-MM-DD&to=YYYY-MM-DD and are limited to the
 * caller's customers (managers see everything).
 * Money aggregates are grouped by currency — mixing USD and INR would be meaningless.
 *
 * `?company=N` narrows every figure to one selling entity. Ignored when absent,
 * so the default view is still the group as a whole.
 */
dashboardRouter.get('/', (req: AuthedRequest, res) => {
  const from = String(req.query.from ?? '0000-01-01');
  const to = String(req.query.to ?? '9999-12-31');
  const today = new Date().toISOString().slice(0, 10);

  const scope = scopeClause(req, 'customer_id');
  const companyId = Number(req.query.company) > 0 ? Number(req.query.company) : 0;

  /**
   * The two row-level filters every document table shares: who may see it, and
   * which entity issued it. Both are columns on the row, so the same alias
   * serves both. SQL and params are returned together — they got out of step
   * once when they were kept apart.
   */
  const docFilter = (alias = '') => {
    const at = alias ? `${alias}.` : '';
    return {
      sql: (scope.sql ? ` AND ${at}${scope.sql}` : '') + (companyId ? ` AND ${at}company_id = ?` : ''),
      params: [...scope.params, ...(companyId ? [companyId] : [])] as unknown[],
    };
  };
  const { sql: and, params: p } = docFilter();
  // Helper: date-range params followed by the scope params.
  const q = <T>(sql: string, ...extra: unknown[]) => db.prepare(sql).all(...(extra as never[])) as T[];
  const one = (sql: string, ...extra: unknown[]) => (db.prepare(sql).get(...(extra as never[])) as { c: number }).c;

  const counts = {
    quotations: one(`SELECT COUNT(*) AS c FROM quotations WHERE superseded_by IS NULL AND date BETWEEN ? AND ?${and}`, from, to, ...p),
    orders: one(`SELECT COUNT(*) AS c FROM orders WHERE status NOT IN ('cancelled') AND date BETWEEN ? AND ?${and}`, from, to, ...p),
    invoices: one(`SELECT COUNT(*) AS c FROM commercial_invoices WHERE date BETWEEN ? AND ?${and}`, from, to, ...p),
    pendingApprovals: one(
      // A domestic quotation or proforma goes through no approval (2026-09-25),
      // so it is never pending one — the same `is_export = 1` the approvals
      // queue and its badge carry, or the chip and the badge disagree.
      `SELECT (SELECT COUNT(*) FROM quotations WHERE approval_status = 'pending' AND is_export = 1${and})
            + (SELECT COUNT(*) FROM proforma_invoices WHERE approval_status = 'pending' AND is_export = 1${and})
            + (SELECT COUNT(*) FROM commercial_invoices WHERE approval_status = 'pending'${and}) AS c`,
      ...p, ...p, ...p
    ),
  };

  /**
   * The same three counts as `counts` above, but grouped by currency.
   *
   * The money tiles show one currency at a time and each pairs a figure with a
   * count. Pairing a currency-filtered amount with a count of every document in
   * the book is how "INR 0.00 — 3 invoices raised" happened: both figures were
   * true, and together they read as a fault. The WHERE clauses are copied from
   * `counts` verbatim, so the two can only ever differ by the grouping.
   *
   * `counts` itself stays whole-book: it feeds the funnel, which is about deal
   * flow and carries no currency of its own.
   */
  const countsMap = new Map<string, { currency: string; quotations: number; orders: number; invoices: number }>();
  const bump = (currency: string, key: 'quotations' | 'orders' | 'invoices', n: number) => {
    const row = countsMap.get(currency) ?? { currency, quotations: 0, orders: 0, invoices: 0 };
    row[key] = n;
    countsMap.set(currency, row);
  };
  type CurCount = { currency: string; c: number };
  for (const r of q<CurCount>(`SELECT currency, COUNT(*) AS c FROM quotations WHERE superseded_by IS NULL AND date BETWEEN ? AND ?${and} GROUP BY currency`, from, to, ...p)) bump(r.currency, 'quotations', r.c);
  for (const r of q<CurCount>(`SELECT currency, COUNT(*) AS c FROM orders WHERE status NOT IN ('cancelled') AND date BETWEEN ? AND ?${and} GROUP BY currency`, from, to, ...p)) bump(r.currency, 'orders', r.c);
  for (const r of q<CurCount>(`SELECT currency, COUNT(*) AS c FROM commercial_invoices WHERE date BETWEEN ? AND ?${and} GROUP BY currency`, from, to, ...p)) bump(r.currency, 'invoices', r.c);
  const countsByCurrency = [...countsMap.values()];

  const quotationsByStatus = q(
    `SELECT status, COUNT(*) AS count FROM quotations WHERE superseded_by IS NULL AND date BETWEEN ? AND ?${and} GROUP BY status`,
    from, to, ...p
  );

  // Where every order currently sits on the production line.
  const ordersByStatus = q(
    `SELECT status, COUNT(*) AS count, SUM(grand_total) AS total, currency
     FROM orders WHERE date BETWEEN ? AND ?${and} GROUP BY status, currency`,
    from, to, ...p
  );

  // Export vs domestic — the split the whole business is organised around.
  const businessSplit = q(
    `SELECT is_export, currency, COUNT(*) AS count, SUM(grand_total) AS total
     FROM commercial_invoices WHERE date BETWEEN ? AND ?${and} GROUP BY is_export, currency`,
    from, to, ...p
  );

  const quotedByMonth = q(
    `SELECT substr(date, 1, 7) AS month, currency, SUM(grand_total) AS total
     FROM quotations WHERE superseded_by IS NULL AND date BETWEEN ? AND ?${and} GROUP BY month, currency ORDER BY month`,
    from, to, ...p
  );

  const invoicedByMonth = q(
    `SELECT substr(date, 1, 7) AS month, currency, SUM(grand_total) AS total
     FROM commercial_invoices WHERE date BETWEEN ? AND ?${and} GROUP BY month, currency ORDER BY month`,
    from, to, ...p
  );

  /**
   * Cash actually collected, per month. Invoiced value is what was asked for;
   * this is what came in, and the gap between the two lines is the collection
   * problem stated in one picture.
   *
   * A payment carries no company of its own, so it inherits one the way a
   * follow-up does: from the document it was paid against, else the customer's
   * usual entity, else the group default. Invoice first, then proforma — a row
   * can only carry one of the two, and the order just makes the intent plain.
   *
   * Not converted between currencies and never summed across them: there is no
   * rate stored anywhere, and inventing one would put a fiction on a ledger.
   */
  const payCompany = companyId
    ? {
        sql: ` AND COALESCE(
            (SELECT company_id FROM commercial_invoices WHERE id = pay.invoice_id),
            (SELECT company_id FROM proforma_invoices WHERE id = pay.pi_id),
            (SELECT company_id FROM customers WHERE id = pay.customer_id),
            ?) = ?`,
        params: [defaultCompanyId(), companyId] as unknown[],
      }
    : { sql: '', params: [] as unknown[] };

  const receivedByMonth = q(
    `SELECT substr(pay.date, 1, 7) AS month, pay.currency, SUM(pay.amount) AS total
     FROM payments pay
     WHERE pay.date BETWEEN ? AND ?${scope.sql ? ` AND pay.${scope.sql}` : ''}${payCompany.sql}
     GROUP BY month, pay.currency ORDER BY month`,
    from, to, ...scope.params, ...payCompany.params
  );

  /* ---------------------------------------------------------------- *
   * The period before this one
   *
   * A figure on its own is not information: ₹89,40,000 quoted is good or bad
   * entirely depending on what the month before it was. So the two tiles that
   * are genuinely *period* figures — quoted and invoiced — also carry the
   * same sums over the window immediately preceding, and the client turns the
   * pair into a direction.
   *
   * Three rules, and the first two are about not inventing a comparison.
   *
   * **"All time" has no before**, and neither does a request that named no
   * window at all. Those answer `null`, and a null renders no chip — not a
   * confident ↑100%, which is what a zero baseline would produce, and not a
   * grey 0%, which claims it was measured and did not move.
   *
   * **The preceding window is the same length**, ending the day before this
   * one starts. A 30-day period is compared with the 30 days before it, never
   * with "last calendar month", which would make a 7-day window compare
   * against 31 days and report a collapse every time.
   *
   * **The WHERE clauses are copied from the by-month queries verbatim**, so
   * the only thing that can differ between a figure and its own baseline is
   * the dates — the rule `countsByCurrency` already follows about `counts`.
   * ---------------------------------------------------------------- */
  const dayMs = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const boundedWindow = from !== '0000-01-01' && to !== '9999-12-31';
  let previous: { currency: string; quoted: number; invoiced: number; received: number }[] | null = null;

  if (boundedWindow) {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs >= fromMs) {
      const prevTo = iso(fromMs - dayMs);
      const prevFrom = iso(fromMs - dayMs - (toMs - fromMs));

      const bucket = new Map<string, { currency: string; quoted: number; invoiced: number; received: number }>();
      const add = (currency: string, key: 'quoted' | 'invoiced' | 'received', n: number) => {
        const row = bucket.get(currency) ?? { currency, quoted: 0, invoiced: 0, received: 0 };
        row[key] += n;
        bucket.set(currency, row);
      };
      type CurTotal = { currency: string; total: number };

      for (const r of q<CurTotal>(
        `SELECT currency, SUM(grand_total) AS total
         FROM quotations WHERE superseded_by IS NULL AND date BETWEEN ? AND ?${and} GROUP BY currency`,
        prevFrom, prevTo, ...p
      )) add(r.currency, 'quoted', r.total);

      for (const r of q<CurTotal>(
        `SELECT currency, SUM(grand_total) AS total
         FROM commercial_invoices WHERE date BETWEEN ? AND ?${and} GROUP BY currency`,
        prevFrom, prevTo, ...p
      )) add(r.currency, 'invoiced', r.total);

      for (const r of q<CurTotal>(
        `SELECT pay.currency AS currency, SUM(pay.amount) AS total
         FROM payments pay
         WHERE pay.date BETWEEN ? AND ?${scope.sql ? ` AND pay.${scope.sql}` : ''}${payCompany.sql}
         GROUP BY pay.currency`,
        prevFrom, prevTo, ...scope.params, ...payCompany.params
      )) add(r.currency, 'received', r.total);

      previous = [...bucket.values()];
    }
  }

  /* ---------------------------------------------------------------- *
   * Sales activity
   *
   * Who did what over the period, one row per person. The shape is the MR
   * daily-activity table from the reference dashboard the user brought, with
   * its pharma columns — visits, doctors, samples — replaced by the three
   * things this business actually records: chases closed, customers reached,
   * quotations raised.
   *
   * **Follow-ups are counted on the day they were closed, not raised.**
   * `done_at` is stamped on the transition and cleared when one is re-opened,
   * so this can never credit somebody with a chase that was undone.
   *
   * **Customers reached is a distinct count across all three activities**, not
   * a sum: chasing a customer and quoting them on the same day is one customer
   * dealt with, and adding the two would flatter whoever does both.
   *
   * The whole thing is **scoped like everything else** — a Sales login sees
   * activity on its own customers only, which means the figures a salesperson
   * reads are about their own book rather than the group's.
   */
  type ActivityRow = {
    user_id: number; name: string;
    followups: number; quotations: number; orders: number; customers: number;
  };
  const activityRows = q<ActivityRow>(
    `WITH acts AS (
        SELECT f.created_by AS user_id, f.customer_id, 'followup' AS kind
          FROM followups f
         WHERE f.done = 1 AND f.done_at BETWEEN ? AND ? AND f.created_by IS NOT NULL
               ${scope.sql ? `AND f.${scope.sql}` : ''}
        UNION ALL
        SELECT created_by AS user_id, customer_id, 'quotation' AS kind
          FROM quotations
         WHERE superseded_by IS NULL AND date BETWEEN ? AND ? AND created_by IS NOT NULL${and}
        UNION ALL
        SELECT created_by AS user_id, customer_id, 'order' AS kind
          FROM orders
         WHERE status NOT IN ('cancelled') AND date BETWEEN ? AND ? AND created_by IS NOT NULL${and}
      )
      SELECT a.user_id, u.name,
             SUM(CASE WHEN a.kind = 'followup' THEN 1 ELSE 0 END) AS followups,
             SUM(CASE WHEN a.kind = 'quotation' THEN 1 ELSE 0 END) AS quotations,
             SUM(CASE WHEN a.kind = 'order' THEN 1 ELSE 0 END) AS orders,
             COUNT(DISTINCT a.customer_id) AS customers
        FROM acts a JOIN users u ON u.id = a.user_id
       GROUP BY a.user_id, u.name
       ORDER BY (SUM(CASE WHEN a.kind = 'followup' THEN 1 ELSE 0 END)
               + SUM(CASE WHEN a.kind = 'quotation' THEN 1 ELSE 0 END)
               + SUM(CASE WHEN a.kind = 'order' THEN 1 ELSE 0 END)) DESC, u.name`,
    from, to, ...scope.params,
    from, to, ...p,
    from, to, ...p
  );

  // These join in the customer, so the filters need the document's own alias.
  const dq = docFilter('q');
  const di = docFilter('i');

  /*
   * One ranking **per currency**, never one across them (2026-09-20). It was
   * `ORDER BY total DESC LIMIT 8` over rows carrying a currency each, which
   * ranked $83,367 above ₹17,700 — the one comparison this app refuses
   * everywhere else. The top five in each currency, currencies ordered by
   * their leader so the bigger book reads first.
   */
  const topCustomers = q(
    `SELECT name, currency, total, quotes FROM (
       SELECT c.name, q.currency, SUM(q.grand_total) AS total, COUNT(*) AS quotes,
              ROW_NUMBER() OVER (PARTITION BY q.currency ORDER BY SUM(q.grand_total) DESC, c.name) AS rn
       FROM quotations q JOIN customers c ON c.id = q.customer_id
       WHERE q.superseded_by IS NULL AND q.date BETWEEN ? AND ?${dq.sql}
       GROUP BY c.id, q.currency)
     WHERE rn <= 5 ORDER BY currency, rn`,
    from, to, ...dq.params
  );

  // Quoted value flatters whoever quotes the most; invoiced value is the real
  // business. Both are offered so the two can be compared.
  const topCustomersInvoiced = q(
    `SELECT name, currency, total, invoices FROM (
       SELECT c.name, i.currency, SUM(i.grand_total) AS total, COUNT(*) AS invoices,
              ROW_NUMBER() OVER (PARTITION BY i.currency ORDER BY SUM(i.grand_total) DESC, c.name) AS rn
       FROM commercial_invoices i JOIN customers c ON c.id = i.customer_id
       WHERE i.date BETWEEN ? AND ?${di.sql}
       GROUP BY c.id, i.currency)
     WHERE rn <= 5 ORDER BY currency, rn`,
    from, to, ...di.params
  );

  const topProducts = q(
    `SELECT COALESCE(p.name, qi.description) AS name, COUNT(*) AS times_quoted
     FROM quotation_items qi
     JOIN quotations q ON q.id = qi.quotation_id
     LEFT JOIN products p ON p.id = qi.product_id
     WHERE q.superseded_by IS NULL AND q.date BETWEEN ? AND ?${dq.sql}
     GROUP BY COALESCE(p.name, qi.description) ORDER BY times_quoted DESC LIMIT 8`,
    from, to, ...dq.params
  );

  const currencyTotals = q(
    `SELECT currency,
       SUM(CASE WHEN status = 'accepted' THEN grand_total ELSE 0 END) AS accepted_value,
       SUM(grand_total) AS quoted_value
     FROM quotations WHERE superseded_by IS NULL AND date BETWEEN ? AND ?${and} GROUP BY currency`,
    from, to, ...p
  );

  /**
   * A follow-up carries no company of its own. It inherits one from the
   * document it is against, else from the customer's usual entity, else the
   * group default — the same order `resolveCompanyId` uses when stamping a new
   * document, so a reminder files under the entity that will act on it.
   *
   * `general` doubles as the order case: the schema's CHECK on `doc_type` has
   * no 'order' value, so the order form files its reminders as general with the
   * order's id (OrderForm.tsx). A genuinely general reminder carries no doc_id,
   * the subquery yields NULL, and the COALESCE falls through to the customer.
   */
  const fuCompany = companyId
    ? {
        sql: ` AND COALESCE(
            CASE f.doc_type
              WHEN 'quotation' THEN (SELECT company_id FROM quotations WHERE id = f.doc_id)
              WHEN 'general' THEN (SELECT company_id FROM orders WHERE id = f.doc_id)
              WHEN 'proforma' THEN (SELECT company_id FROM proforma_invoices WHERE id = f.doc_id)
              WHEN 'invoice' THEN (SELECT company_id FROM commercial_invoices WHERE id = f.doc_id)
            END,
            (SELECT company_id FROM customers WHERE id = f.customer_id),
            ?) = ?`,
        params: [defaultCompanyId(), companyId] as unknown[],
      }
    : { sql: '', params: [] as unknown[] };

  const fu = (cond: string, ...extra: unknown[]) => q(
    `SELECT f.*, c.name AS customer_name FROM followups f LEFT JOIN customers c ON c.id = f.customer_id
     WHERE f.done = 0 AND ${cond}${scope.sql ? ` AND f.${scope.sql}` : ''}${fuCompany.sql}
     ORDER BY f.due_date LIMIT 20`,
    ...extra, ...scope.params, ...fuCompany.params
  );
  const followups = {
    overdue: fu('f.due_date < ?', today),
    today: fu('f.due_date = ?', today),
    upcoming: fu('f.due_date > ?', today),
  };

  // Receivables: per currency, invoiced value minus payments received. A PI
  // advance is shared across the invoices raised from that PI, so the split
  // comes from services/receivables.ts rather than being recomputed here.
  const invoicesAll = q<{ id: number; pi_id: number | null; currency: string; grand_total: number; date: string }>(
    `SELECT id, pi_id, currency, grand_total, date FROM commercial_invoices WHERE 1 = 1${and}`,
    ...p
  );
  // Allocation stays group-wide on purpose: an advance is split across the
  // invoices raised from its proforma whether or not they are all on screen.
  // Filtering here would silently over-credit whichever ones remain.
  const receivedPerInvoice = receivedByInvoice();
  /*
   * What has been credited back, which is neither invoiced revenue the company
   * will collect nor money it received. Asked here for the same reason the
   * allocation is: the invoice page nets credit notes off the balance due, and
   * a dashboard that did not would state a receivable the document itself says
   * is not owed.
   */
  const creditedPerInvoice = creditedByInvoice();
  // `overdue` is the count of this currency's invoices unpaid past 60 days.
  // The attention strip keeps its own whole-book figure — the store is not
  // any one currency's — but the Outstanding tile states a currency amount
  // and must count in the same currency it is showing.
  const receivablesMap = new Map<string, { currency: string; invoiced: number; received: number; outstanding: number; overdue: number }>();

  // Ageing: how long the unpaid money has been outstanding, bucketed by the
  // age of the invoice. This is what tells you which customer to chase first.
  const AGE_BUCKETS = ['0-30', '31-60', '61-90', '90+'] as const;
  const bucketFor = (days: number) => (days <= 30 ? '0-30' : days <= 60 ? '31-60' : days <= 90 ? '61-90' : '90+');
  const ageingMap = new Map<string, { currency: string; bucket: string; outstanding: number; count: number }>();
  const todayMs = Date.parse(today);
  let overdueInvoices = 0;

  for (const inv of invoicesAll) {
    const received = receivedPerInvoice.get(inv.id) ?? 0;
    const credited = creditedPerInvoice.get(inv.id) ?? 0;
    const row = receivablesMap.get(inv.currency) ?? { currency: inv.currency, invoiced: 0, received: 0, outstanding: 0, overdue: 0 };
    row.invoiced += inv.grand_total;
    row.received += Math.min(received, inv.grand_total);
    // The same subtraction `invoiceReceivable` makes, so the tile and the
    // document cannot disagree about what is owed.
    const outstanding = Math.max(0, inv.grand_total - credited - received);
    row.outstanding += outstanding;
    receivablesMap.set(inv.currency, row);

    if (outstanding > 0.005) {
      const days = Math.max(0, Math.floor((todayMs - Date.parse(inv.date)) / 86_400_000));
      const bucket = bucketFor(days);
      if (days > 60) { overdueInvoices += 1; row.overdue += 1; }
      const key = `${inv.currency}|${bucket}`;
      const ageRow = ageingMap.get(key) ?? { currency: inv.currency, bucket, outstanding: 0, count: 0 };
      ageRow.outstanding += outstanding;
      ageRow.count += 1;
      ageingMap.set(key, ageRow);
    }
  }

  const receivables = [...receivablesMap.values()].map((r) => ({
    ...r,
    invoiced: Math.round(r.invoiced * 100) / 100,
    received: Math.round(r.received * 100) / 100,
    outstanding: Math.round(r.outstanding * 100) / 100,
  }));
  const receivablesAgeing = [...ageingMap.values()]
    .map((r) => ({ ...r, outstanding: Math.round(r.outstanding * 100) / 100 }))
    .sort((a, b) => a.currency.localeCompare(b.currency) || AGE_BUCKETS.indexOf(a.bucket as never) - AGE_BUCKETS.indexOf(b.bucket as never));

  /*
   * Order book: value still to ship, per currency, plus anything past its due
   * date. Pending value is order value minus what's been invoiced.
   *
   * `ORDER_DUE` rather than `promised_date` alone, which is two corrections in
   * one expression: this chip never read the **revised** date, so an order
   * whose plan had moved was flagged late on a date nobody was working to; and
   * since the form stopped offering either column it had nothing at all to
   * read on a new order. The floor's own finish now answers where the order
   * states nothing.
   */
  const openOrders = q<{ id: number; currency: string; grand_total: number; due: string | null; status: string }>(
    `SELECT id, currency, grand_total, ${ORDER_DUE('orders')} AS due, status FROM orders
     WHERE status NOT IN ('completed','cancelled')${and}`,
    ...p
  );
  const orderBookMap = new Map<string, { currency: string; open_value: number; pending_value: number; count: number }>();
  let overdueOrders = 0;
  for (const o of openOrders) {
    const invoiced = (db.prepare(
      `SELECT COALESCE(SUM(grand_total), 0) AS v FROM commercial_invoices
       WHERE order_id = ? OR pi_id IN (SELECT id FROM proforma_invoices WHERE order_id = ?)`
    ).get(o.id, o.id) as { v: number }).v;
    const row = orderBookMap.get(o.currency) ?? { currency: o.currency, open_value: 0, pending_value: 0, count: 0 };
    row.open_value += o.grand_total;
    row.pending_value += Math.max(0, o.grand_total - invoiced);
    row.count += 1;
    orderBookMap.set(o.currency, row);
    if (o.due && o.due < today) overdueOrders += 1;
  }
  const orderBook = [...orderBookMap.values()].map((r) => ({
    ...r,
    open_value: Math.round(r.open_value * 100) / 100,
    pending_value: Math.round(r.pending_value * 100) / 100,
  }));

  const funnel = {
    quoted: counts.quotations,
    accepted: one(`SELECT COUNT(*) AS c FROM quotations WHERE superseded_by IS NULL AND status = 'accepted' AND date BETWEEN ? AND ?${and}`, from, to, ...p),
    orders: counts.orders,
    invoiced: counts.invoices,
  };

  // Everything that wants a human today, gathered in one place so the dashboard
  // can lead with it instead of burying it among the charts. These ignore the
  // date range on purpose — an overdue follow-up from March still needs doing.
  const reorderLevels = new Map(
    (db.prepare('SELECT id, reorder_level FROM materials').all() as { id: number; reorder_level: number }[])
      .map((m) => [m.id, m.reorder_level])
  );
  // Both of these walk the whole open job list, so they are read once here and
  // shared with the production block below rather than run twice.
  const shortRows = shortfall().rows.filter((r) => r.short > 0);
  const belowReorder = onHandAll().filter((r) => {
    const level = reorderLevels.get(r.material_id) ?? 0;
    return level > 0 && r.qty < level;
  });

  /**
   * The despatch chips, or nothing at all.
   *
   * **A figure the caller may not read is absent, not zero** — the rule
   * `services/customerSummary.ts` states, applied to a strip rather than a
   * page, and it matters here specifically. Sales holds `dispatch: none` and
   * so do Production and Quality, yet the dashboard is mounted on the
   * `dashboard` function: without this, all three were told how many
   * despatches were unbilled and then answered **404 on clicking the chip**.
   * Measured before the gate — a Production login, which sees every order,
   * was handed the whole group's despatch counts for a function it holds
   * `none` on. That was a pre-existing hole under `unbilledDespatches` alone;
   * adding two more chips would have made it three times the size, so it is
   * closed here rather than widened.
   *
   * Decided on the server against `allows()`, never by `useCan()` on the
   * client — a copy of the access table on the client is a second policy, and
   * it drifts. The keys are already optional on the client (a server not yet
   * redeployed omits them), so an absent key renders no chip with no client
   * change at all.
   *
   * The two sea-leg figures are the questions an export desk asks every
   * morning and the dashboard could not answer, though the register has held
   * the columns since they were added.
   *
   * **Whose papers are still out.** The buyer cannot clear the goods without
   * them, so a container at the port with its documents on somebody's desk is
   * the most expensive row in the book. Asked of shipments alone through
   * `DOCS_OUTSTANDING_D` — over the whole register it would count every
   * domestic lorry ever recorded, each with a blank status for ever.
   *
   * **What lands next.** Seven days, matching `expiringQuotations` beside it:
   * far enough ahead to be ready for, near enough to be actionable. An ETA
   * already past is deliberately included — a shipment that should have landed
   * and has not is exactly what this ought to surface, and nothing records an
   * actual arrival to close it off. A blank ETA never counts, the rule the
   * register's own filter follows.
   *
   * All three are scoped and company-filtered through the order, a despatch
   * having neither of its own.
   */
  const despatchAttention = () => {
    if (!allows(req, 'dispatch')) return {};
    const tail = `${scope.sql ? ` AND o.${scope.sql}` : ''}${companyId ? ' AND o.company_id = ?' : ''}`;
    const args = [...scope.params, ...(companyId ? [companyId] : [])];
    const count = (where: string, lead: unknown[] = []) => one(
      `SELECT COUNT(*) AS c FROM despatches d
       JOIN orders o ON o.id = d.order_id
       WHERE ${where}${tail}`,
      ...lead, ...args
    );
    return {
      // Goods that left the plant with no invoice against them yet — the
      // reason despatch is recorded separately from billing in the first place.
      unbilledDespatches: count('d.invoice_id IS NULL'),
      documentsOutstanding: count(DOCS_OUTSTANDING_D),
      arrivingSoon: count(`${SEA_LEG_D} AND d.eta <> '' AND d.eta <= date(?, '+7 days')`, [today]),
    };
  };

  /**
   * What is due, the way the Reports page's Due sheet counts it (2026-09-15):
   * invoices still owing money whose due date — typed, or the shipment's
   * ETA — has passed, and those falling due within the week. Both chips go
   * to that sheet. Absent, not zero, for a caller without `payment`, the
   * rule `despatchAttention` follows: the count is the receivable's, and
   * the floor holds none of it.
   */
  const dueAttention = () => {
    if (!allows(req, 'payment')) return {};
    const d = dueReport({ scope, companyId }, today, 7);
    let overdue = 0; let soon = 0;
    // An invoice with no due date is on that sheet and is neither of these:
    // nobody has said when it falls due, so it is not overdue and not due
    // this week. It is counted by currency on the money card below instead.
    for (const i of d.rows) { if (i.colour === 'red') overdue += 1; else if (i.colour) soon += 1; }
    return { invoicesOverdue: overdue, invoicesDueThisWeek: soon };
  };

  const attention = {
    overdueFollowups: followups.overdue.length,
    followupsToday: followups.today.length,
    overdueOrders,
    overdueInvoices,
    pendingApprovals: counts.pendingApprovals,
    /**
     * Quotations whose validity runs out **within the next week**, not ones
     * that already have.
     *
     * It counted the lapsed ones until `services/quotationExpiry.ts` started
     * setting the status itself — at which point a lapsed quotation is no
     * longer `sent` or `negotiating`, so this would have counted zero for ever
     * and quietly stopped being a warning. A week's notice is the actionable
     * version: it is still possible to ring the customer or extend the date.
     */
    expiringQuotations: one(
      `SELECT COUNT(*) AS c FROM quotations
       WHERE superseded_by IS NULL AND status IN ('sent','negotiating')
         AND validity_date <> '' AND validity_date >= ? AND validity_date <= date(?, '+7 days')${and}`,
      today, today, ...p
    ),
    // Jobs past their planned finish with work still to do. Scoped through the
    // order like everything else on the floor; the company filter applies via
    // the order too, since a work order has no company of its own to filter on
    // beyond the one it inherited.
    overdueWorkOrders: one(
      `SELECT COUNT(*) AS c FROM work_orders w
       JOIN orders o ON o.id = w.order_id
       WHERE w.status NOT IN ('done','cancelled')
         AND ${JOB_END('w')} <> '' AND ${JOB_END('w')} < ?
         ${scope.sql ? ` AND o.${scope.sql}` : ''}${companyId ? ' AND o.company_id = ?' : ''}`,
      today, ...scope.params, ...(companyId ? [companyId] : [])
    ),
    ...despatchAttention(),
    ...dueAttention(),
    // Material short across the open order book. Group-wide and unscoped by
    // design: the store is not the customer's, and a buyer needs the whole
    // picture to raise one purchase order rather than several.
    materialShort: shortRows.length,
    materialBelowReorder: belowReorder.length,
  };

  /**
   * The floor, in the same shape as the sales figures above it.
   *
   * Scoped through the order like everything else on the factory side, and
   * filtered by the order's company — a work order carries a `company_id` of
   * its own, but reading the order's keeps this identical to the attention
   * strip, which is what the two are compared against.
   *
   * The job counts are **current state, not the date range**: "how many jobs
   * are open" is a question about now, the same way the order book and the
   * receivables are. Pieces made and pieces despatched *are* range-filtered —
   * those are things that happened on a date.
   */
  const floorFilter = `${scope.sql ? ` AND o.${scope.sql}` : ''}${companyId ? ' AND o.company_id = ?' : ''}`;
  const floorParams = [...scope.params, ...(companyId ? [companyId] : [])];

  const workOrdersByStatus = q(
    `SELECT w.status, COUNT(*) AS count FROM work_orders w
     JOIN orders o ON o.id = w.order_id
     WHERE 1 = 1${floorFilter} GROUP BY w.status`,
    ...floorParams
  );

  const made = db.prepare(
    `SELECT COALESCE(SUM(${LIVE_OK('pe')}), 0) AS ok, COALESCE(SUM(${LIVE_REJECT('pe')}), 0) AS reject
     FROM production_entries pe
     JOIN work_orders w ON w.id = pe.work_order_id
     JOIN orders o ON o.id = w.order_id
     WHERE pe.date BETWEEN ? AND ?${floorFilter}`
  ).get(from, to, ...(floorParams as never[])) as { ok: number; reject: number };

  const sent = db.prepare(
    `SELECT COALESCE(SUM(di.qty), 0) AS pieces, COUNT(DISTINCT d.id) AS trips
     FROM despatches d
     JOIN orders o ON o.id = d.order_id
     LEFT JOIN despatch_items di ON di.despatch_id = d.id
     WHERE d.date BETWEEN ? AND ?${floorFilter}`
  ).get(from, to, ...(floorParams as never[])) as { pieces: number; trips: number };

  const production = {
    workOrdersByStatus,
    piecesMade: Math.round(made.ok),
    piecesRejected: Math.round(made.reject),
    // Zero made is not a zero reject rate, it is no answer at all.
    rejectRate: made.ok + made.reject > 0
      ? Math.round((made.reject / (made.ok + made.reject)) * 1000) / 10
      : null,
    piecesDespatched: Math.round(sent.pieces),
    despatches: sent.trips,
    // Group-wide and unscoped, like the two material chips: the store is not
    // any one customer's, and a buyer needs the whole picture to raise one
    // purchase order rather than several. Worst shortfall first.
    shortMaterials: [...shortRows]
      .sort((a, b) => b.short - a.short)
      .slice(0, 6)
      .map((r) => ({
        material_id: r.material_id, name: r.material_name, unit: r.unit,
        required: r.required, on_hand: r.on_hand, on_order: r.on_order, short: r.short,
      })),
  };

  /**
   * The quotations about to lapse, for the card the client asked for
   * (2026-09-20: *"I want a card which tells me a quotation is about to
   * expire"*). The attention chip counts the week; this lists a fortnight,
   * soonest first, so the row that lapses tomorrow sits at the top and the
   * one with ten days left is visible before it is urgent. Only a live offer
   * can lapse — `sent` or `negotiating`, `quotationExpiry.ts`'s own rule — and
   * the last day of validity is a day of validity, so `>= today`. Capped at
   * eight: a card is a warning, and the list behind it is the Quotations
   * page. **Absent, not empty, for a caller without `quotation`**: the rows
   * carry numbers and totals, and the floor holds `quotation: none`
   * (`despatchAttention`'s rule; the chip's bare count stays for everyone).
   */
  const expiring = allows(req, 'quotation')
    ? q<{ id: number; number: string; revision: number; customer_name: string; validity_date: string; status: string; currency: string; grand_total: number }>(
      `SELECT qt.id, qt.number, qt.revision, c.name AS customer_name, qt.validity_date, qt.status, qt.currency, qt.grand_total
       FROM quotations qt LEFT JOIN customers c ON c.id = qt.customer_id
       WHERE qt.superseded_by IS NULL AND qt.status IN ('sent','negotiating')
         AND qt.validity_date <> '' AND qt.validity_date >= ? AND qt.validity_date <= date(?, '+14 days')
         ${docFilter('qt').sql}
       ORDER BY qt.validity_date, qt.id LIMIT 8`,
      today, today, ...docFilter('qt').params
    )
    : undefined;

  /* ---------------------------------------------------------------- *
   * The morning cards (2026-09-20, after the client asked what the page
   * should show). Each answers one of the questions this desk asks before
   * lunch, each is a short list with a date and a link rather than a total,
   * and each is **absent, not empty, for a caller without the function**
   * (`despatchAttention`'s rule): the client draws a card only when its key
   * arrived, so the access table is decided here and nowhere else.
   * ---------------------------------------------------------------- */

  /**
   * Money, per currency and never a selector's worth. This is a two-book
   * business — exports in USD/EUR, domestic in INR — and a tile showing one
   * currency read *"₹0.00 · 0 open orders"* beside a strip saying two were
   * late (both true: the open orders were in dollars). One row per currency:
   * what is owed, what is past its due date and what falls due this week
   * (the Due sheet's own rule, `dueReport` at seven days, so the row and the
   * sheet cannot disagree), the advance banked against proformas no invoice
   * has absorbed yet (`customerSummary`'s derivation, group-wide), and the
   * open order value still to ship. Gated on `invoice`: every figure but the
   * last is a receivable.
   */
  const money = (() => {
    if (!allows(req, 'invoice')) return undefined;
    type MoneyRow = {
      currency: string; outstanding: number;
      overdue_amount: number; overdue_count: number; due_week_amount: number; due_week_count: number;
      advance_held: number; still_to_ship: number; open_orders: number;
      /** Owing money with neither a due date nor a shipment ETA — never flagged by the sheet, so said here. */
      undated_amount: number; undated_count: number;
    };
    const rows = new Map<string, MoneyRow>();
    const row = (currency: string): MoneyRow => {
      const r = rows.get(currency) ?? {
        currency, outstanding: 0, overdue_amount: 0, overdue_count: 0, due_week_amount: 0, due_week_count: 0,
        advance_held: 0, still_to_ship: 0, open_orders: 0, undated_amount: 0, undated_count: 0,
      };
      rows.set(currency, r);
      return r;
    };
    for (const r of receivables) row(r.currency).outstanding = r.outstanding;
    const due = dueReport({ scope, companyId }, today, 7);
    for (const i of due.rows) {
      const r = row(i.currency);
      // No due date is its own bucket, which the row says by having no colour.
      if (i.colour === null) { r.undated_amount += i.balance_due; r.undated_count += 1; }
      else if (i.colour === 'red') { r.overdue_amount += i.balance_due; r.overdue_count += 1; }
      else { r.due_week_amount += i.balance_due; r.due_week_count += 1; }
    }
    // Held = banked against the proformas, less what the invoices absorbed.
    const applied = advanceAppliedByInvoice();
    for (const inv of invoicesAll) row(inv.currency).advance_held -= applied.get(inv.id) ?? 0;
    for (const pay of q<{ amount: number; currency: string; pi_currency: string }>(
      `SELECT pay.amount, pay.currency, pi.currency AS pi_currency
       FROM payments pay JOIN proforma_invoices pi ON pi.id = pay.pi_id
       WHERE 1 = 1${docFilter('pi').sql}`,
      ...docFilter('pi').params
    )) {
      if (sameCurrency(pay.currency, pay.pi_currency)) row(pay.pi_currency).advance_held += pay.amount;
    }
    // And an advance banked against a sales order with no proforma behind it,
    // which holds money exactly as a proforma's does.
    for (const pay of q<{ amount: number; currency: string; order_currency: string }>(
      `SELECT pay.amount, pay.currency, o.currency AS order_currency
       FROM payments pay JOIN orders o ON o.id = pay.order_id
       WHERE pay.invoice_id IS NULL AND pay.pi_id IS NULL${docFilter('o').sql}`,
      ...docFilter('o').params
    )) {
      if (sameCurrency(pay.currency, pay.order_currency)) row(pay.order_currency).advance_held += pay.amount;
    }
    for (const b of orderBook) { const r = row(b.currency); r.still_to_ship = b.pending_value; r.open_orders = b.count; }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    return [...rows.values()]
      .map((r) => ({
        ...r,
        outstanding: r2(r.outstanding), overdue_amount: r2(r.overdue_amount), due_week_amount: r2(r.due_week_amount),
        undated_amount: r2(r.undated_amount),
        // Floored, as `customerSummary` floors it: an over-allocation is not a debt owed back.
        advance_held: r2(Math.max(0, r.advance_held)),
      }))
      .sort((a, b) => (a.currency === 'INR' ? -1 : b.currency === 'INR' ? 1 : a.currency.localeCompare(b.currency)));
  })();

  /**
   * Deliveries due: open orders by the date that stands — the revised
   * production date where set, else the promised one, else the latest finish
   * across the order's own jobs (`ORDER_DUE`, so the card can still answer on
   * an order raised since the form stopped asking) — overdue first, then the
   * next fortnight, with the pieces still to send by the dispatch record. An
   * open order with **no date anywhere** is counted rather than listed:
   * silence is not a date, and a plan nobody has dated is worth a line saying
   * so. `from_jobs` marks a row whose date is the floor's plan rather than a
   * promise to the buyer, the way `revised` marks one that moved. Gated on
   * `order`.
   */
  const deliveries = allows(req, 'order')
    ? (() => {
      const dueExpr = ORDER_DUE('o');
      const rows = q<{
        id: number; number: string; customer_name: string; currency: string; grand_total: number; status: string;
        due: string; revised: number; from_jobs: number; pieces_ordered: number; pieces_sent: number;
      }>(
        `SELECT o.id, o.number, COALESCE(c.name, '') AS customer_name, o.currency, o.grand_total, o.status,
                ${dueExpr} AS due, CASE WHEN o.revised_date <> '' THEN 1 ELSE 0 END AS revised,
                ${ORDER_DUE_FROM_JOBS('o')} AS from_jobs,
                (SELECT COALESCE(SUM(${PIECES_ORDERED_SQL('oi')}), 0) FROM order_items oi
                  WHERE oi.order_id = o.id AND oi.is_charge = 0) AS pieces_ordered,
                (SELECT COALESCE(SUM(di.qty), 0) FROM despatch_items di
                  JOIN despatches d ON d.id = di.despatch_id WHERE d.order_id = o.id) AS pieces_sent
         FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
         WHERE o.status NOT IN ('completed', 'cancelled') AND ${dueExpr} IS NOT NULL
           AND ${dueExpr} <= date(?, '+14 days')${docFilter('o').sql}
         ORDER BY due, o.id LIMIT 12`,
        today, ...docFilter('o').params
      );
      const undated = one(
        `SELECT COUNT(*) AS c FROM orders o
         WHERE o.status NOT IN ('completed', 'cancelled') AND ${dueExpr} IS NULL${docFilter('o').sql}`,
        ...docFilter('o').params
      );
      return { rows, undated };
    })()
    : undefined;

  /**
   * On the water: shipments — the sea-leg trips, `SEA_LEG_D`'s rule — with
   * an ETA from a fortnight back to a fortnight ahead, soonest first, with
   * the documents' state and whether the trip is billed. A fortnight back
   * because nothing records an actual arrival: a container that should have
   * landed last week is still worth a line, one from March is not. The
   * chips beside keep counting papers outstanding however old. Gated on
   * `dispatch`, scoped through the order.
   */
  const shipments = allows(req, 'dispatch')
    ? q<{
      id: number; challan_no: string; cn_no: string; bl_no: string; container_no: string; etd: string; eta: string;
      docs_status: string; invoice_id: number | null; destination: string; order_id: number; order_number: string; customer_name: string;
    }>(
      `SELECT d.id, d.challan_no, d.cn_no, d.bl_no, d.container_no, d.etd, d.eta, d.docs_status, d.invoice_id, d.destination,
              o.id AS order_id, o.number AS order_number, COALESCE(c.name, '') AS customer_name
       FROM despatches d JOIN orders o ON o.id = d.order_id LEFT JOIN customers c ON c.id = o.customer_id
       WHERE ${SEA_LEG_D} AND d.eta <> '' AND d.eta BETWEEN date(?, '-14 days') AND date(?, '+14 days')
         ${scope.sql ? ` AND o.${scope.sql}` : ''}${companyId ? ' AND o.company_id = ?' : ''}
       ORDER BY d.eta, d.id LIMIT 12`,
      today, today, ...scope.params, ...(companyId ? [companyId] : [])
    )
    : undefined;

  /**
   * The commercial pipeline: what is in play and stalled. Three short lists,
   * each a thing somebody should ring about — a proforma sent a week ago
   * with no reply, a proforma the buyer confirmed (or paid against) that
   * nobody has booked an order from, and a live offer with no follow-up
   * scheduled against it. Each gated on its own document's function.
   */
  const pipeline = (() => {
    const out: Record<string, unknown> = {};
    if (allows(req, 'proforma')) {
      out.proformasAwaitingReply = q(
        `SELECT p.id, p.number, COALESCE(c.name, '') AS customer_name, p.date, p.currency, p.grand_total
         FROM proforma_invoices p LEFT JOIN customers c ON c.id = p.customer_id
         WHERE ${PI_STATUS_SQL} = 'sent' AND p.date <= date(?, '-7 days')${docFilter('p').sql}
         ORDER BY p.date, p.id LIMIT 6`,
        today, ...docFilter('p').params
      );
      out.proformasNotBooked = q(
        `SELECT p.id, p.number, COALESCE(c.name, '') AS customer_name, p.date, p.currency, p.grand_total, p.status
         FROM proforma_invoices p LEFT JOIN customers c ON c.id = p.customer_id
         WHERE p.status IN ('order_confirmed', 'advance_received') AND p.order_id IS NULL${docFilter('p').sql}
         ORDER BY p.date, p.id LIMIT 6`,
        ...docFilter('p').params
      );
    }
    if (allows(req, 'quotation')) {
      out.quotationsUnchased = q(
        `SELECT qt.id, qt.number, qt.revision, COALESCE(c.name, '') AS customer_name, qt.date, qt.currency, qt.grand_total
         FROM quotations qt LEFT JOIN customers c ON c.id = qt.customer_id
         WHERE qt.superseded_by IS NULL AND qt.status IN ('sent', 'negotiating')
           AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.doc_type = 'quotation' AND f.doc_id = qt.id AND f.done = 0)
           ${docFilter('qt').sql}
         ORDER BY qt.date, qt.id LIMIT 6`,
        ...docFilter('qt').params
      );
    }
    return Object.keys(out).length ? out : undefined;
  })();

  /**
   * Jobs nobody has planned on orders due within a fortnight — the floor's
   * own blocker, read against the delivery date rather than the whole not-
   * planned queue the Work Orders page counts. Gated on `work_order`.
   *
   * **The one card `ORDER_DUE` only half rescues, stated rather than left to
   * be noticed**: an order that states no date of its own and whose jobs are
   * *all* unplanned has no date anywhere, so it cannot be listed here — which
   * is the honest answer, nothing having said when it is due. The mixed order,
   * where two jobs are dated and a third is not, is the realistic case and is
   * exactly what this now catches. The whole not-planned queue is on the Work
   * Orders page, which counts it without needing a date.
   */
  const unplannedDue = allows(req, 'work_order')
    ? q<{ id: number; number: string; order_id: number; order_number: string; customer_name: string; due: string; qty_planned: number }>(
      `SELECT w.id, w.number, o.id AS order_id, o.number AS order_number, COALESCE(c.name, '') AS customer_name,
              ${ORDER_DUE('o')} AS due, w.qty_planned
       FROM work_orders w JOIN orders o ON o.id = w.order_id LEFT JOIN customers c ON c.id = o.customer_id
       WHERE w.status = 'planned' AND ${JOB_START('w')} = '' AND o.status NOT IN ('completed', 'cancelled')
         AND ${ORDER_DUE('o')} <= date(?, '+14 days')${floorFilter}
       ORDER BY due, w.id LIMIT 8`,
      today, ...floorParams
    )
    : undefined;

  /**
   * What can be loaded onto a lorry now — the *Ready to dispatch* queue, on
   * the dashboard beside the morning's other lists (2026-10-08, the client
   * having had the badge and the tab: *"Add a dashboard card for ready to
   * dispatch too"*).
   *
   * **`readyLines` is asked rather than its rule repeated.** That service runs
   * the same guards `POST /despatches` does, so the card, the badge, the tab
   * and the save are one answer; a fourth copy of "can this ship" is exactly
   * how a dashboard comes to disagree with the page it links to.
   *
   * Gated on **`dispatch: full`**, not on the function — the card is a list of
   * things to go and do, and Sales holds `view` for tracking. Absent, not
   * empty, for everyone else, the rule `despatchAttention` states: the client
   * draws the card only when its key arrived.
   *
   * **The date range is deliberately ignored**, as it is for every other
   * morning card: what can go today is a question about now, not about the
   * period somebody happens to be looking at. The company filter *is*
   * honoured, so each entity's rows still partition the group's.
   *
   * Capped at eight, the rule the Expiring Quotations card states: a card is
   * a prompt, the list behind it is the page.
   */
  const readyToDispatch = allows(req, 'dispatch', 'full')
    ? (() => {
      const all = readyLines(req, { companyId: companyId || undefined });
      return { rows: all.rows.filter((r) => !r.held).slice(0, 8), ready: all.ready, held: all.held };
    })()
    : undefined;

  /**
   * **The floor today** — what the lines are on and how it is going
   * (2026-11-25, the brief's management dashboard read as a morning card
   * rather than as a sixth sheet: the Reports tab answers *how did the
   * quarter go*, and this answers *what is on the line now*).
   *
   * Three days: yesterday, today and tomorrow. Yesterday is in it because
   * **a shift that fell short and nobody signed off is the one thing on this
   * card somebody has to act on**, and it is a day old by the time anybody
   * reads a dashboard; tomorrow because what is set up matters before the
   * shift starts.
   *
   * **The date range filter is ignored**, like every other morning card: what
   * is on the line now is a question about now. The company filter is
   * honoured, so the figures still partition the group.
   *
   * `work_order: view` — the same cell the board is read on, and **absent
   * rather than empty** for a login without it, the rule `despatchAttention`
   * states: a figure the caller may not read is not sent, so the client never
   * holds a second copy of the access table.
   */
  const floor = allows(req, 'work_order') ? (() => {
    const today = todayInKolkata();
    const scope = scopeClause(req, 'customer_id');
    const where: string[] = [];
    const params: unknown[] = [];
    if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
    if (companyId) { where.push('o.company_id = ?'); params.push(companyId); }
    const rows = productionRows({
      from: addDaysIso(today, -1),
      to: addDaysIso(today, 1),
      scopeSql: where.length ? where.join(' AND ') : undefined,
      scopeParams: params,
    });
    /*
     * One line per run rather than per allocation — the card is read as
     * *what is each line on*, and a shared run drawn twice would read as two
     * shifts. The work orders ride along as a count.
     */
    const byRun = new Map<number, typeof rows>();
    for (const r of rows) {
      const mine = byRun.get(r.run_id) ?? [];
      mine.push(r);
      byRun.set(r.run_id, mine);
    }
    const shifts = [...byRun.values()].map((mine) => {
      const first = mine[0];
      const planned = mine.reduce((n, r) => n + r.planned, 0);
      const made = mine.reduce((n, r) => n + r.made, 0);
      return {
        run_id: first.run_id,
        date: first.date,
        line_name: first.line_name,
        shift: first.shift,
        product_name: first.product_name,
        color: first.color,
        jobs: mine.length,
        signed: first.signed,
        planned,
        made,
        // Floored: an over-run is not a negative shortfall.
        short: Math.max(0, planned - made),
        started: made > 0 || mine.some((r) => r.rejected > 0) || first.downtime_mins > 0,
      };
    }).sort((a, b) => a.date.localeCompare(b.date) || a.line_name.localeCompare(b.line_name)
      || a.shift.localeCompare(b.shift));
    /*
     * **A shift still running is not waiting on anybody**, which is a
     * different question from the summary's `awaiting` and so has a name of
     * its own. `summariseProduction` states a fact about the record — ran,
     * fell short, still open — and is right to count today's; this is a
     * to-do, and telling somebody to sign off a shift that has not finished
     * is advice they should not take. Found by measuring: today's half-made
     * shift was being counted and prompted on.
     */
    const toSign = shifts.filter(
      (sh) => sh.date < today && sh.started && sh.signed !== 'done' && sh.short > 0,
    ).length;
    return { today, shifts, toSign, summary: summariseProduction(rows) };
  })() : undefined;

  res.json({
    counts, countsByCurrency, quotationsByStatus, ordersByStatus, businessSplit, quotedByMonth, invoicedByMonth,
    receivedByMonth,
    topCustomers, topCustomersInvoiced, topProducts, currencyTotals, followups, funnel,
    receivables, receivablesAgeing, orderBook, overdueOrders, attention, production,
    previous, activity: activityRows,
    ...(expiring ? { expiring } : {}),
    ...(money ? { money } : {}),
    ...(deliveries ? { deliveries } : {}),
    ...(shipments ? { shipments } : {}),
    ...(pipeline ? { pipeline } : {}),
    ...(unplannedDue ? { unplannedDue } : {}),
    ...(readyToDispatch ? { readyToDispatch } : {}),
    ...(floor ? { floor } : {}),
  });
});
