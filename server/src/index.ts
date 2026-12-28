import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireAuth, requirePermission, requireFunction } from './middleware/auth.js';
import { duplicateNumberMessage } from './services/numbering.js';
import { healthRouter } from './routes/health.js';
import { backupRouter } from './routes/backup.js';
import { startBackupSchedule } from './services/backup.js';
import { startExpirySchedule } from './services/quotationExpiry.js';
import { raiseJobsForOpenOrders } from './services/orderJobs.js';
import { startMailShiftSchedule } from './services/mailShifts.js';
import { authRouter } from './routes/auth.js';
import { usersRouter } from './routes/users.js';
import { permissionsRouter } from './routes/permissions.js';
import { approvalsRouter } from './routes/approvals.js';
import { settingsRouter } from './routes/settings.js';
import { companiesRouter } from './routes/companies.js';
import { customersRouter } from './routes/customers.js';
import { productsRouter } from './routes/products.js';
import { coloursRouter } from './routes/colours.js';
import { mountMasters } from './routes/masters.js';
import { enquiriesRouter } from './routes/enquiries.js';
import { quotationsRouter } from './routes/quotations.js';
import { ordersRouter } from './routes/orders.js';
import { workOrdersRouter } from './routes/workOrders.js';
import { productionLotsRouter } from './routes/productionLots.js';
import { purchaseOrdersRouter } from './routes/purchaseOrders.js';
import { stockRouter } from './routes/stock.js';
import { despatchesRouter } from './routes/despatches.js';
import { proformasRouter } from './routes/proformas.js';
import { invoicesRouter } from './routes/invoices.js';
import { creditNotesRouter } from './routes/creditNotes.js';
import { finishedGoodsRouter } from './routes/finishedGoods.js';
import { packingListsRouter } from './routes/packingLists.js';
import { followupsRouter } from './routes/followups.js';
import { paymentsRouter } from './routes/payments.js';
import { reportsRouter } from './routes/reports.js';
import { dashboardRouter } from './routes/dashboard.js';
import { pdfRouter } from './routes/pdf.js';
import { auditRouter } from './routes/audit.js';
import { auditMiddleware } from './middleware/audit.js';

const app = express();
const PORT = Number(process.env.PORT ?? 4000);
const isProduction = process.env.NODE_ENV === 'production';

// Behind Render's TLS terminator, so req.protocol reflects the original scheme
// and `secure` cookies are actually sent.
if (isProduction) app.set('trust proxy', 1);

// In production the API and the web app share one origin, so no cross-origin
// access is needed — or wanted. In development Vite is on another port.
if (!isProduction) app.use(cors({ origin: true, credentials: true }));
// Logo/signature images and spreadsheet uploads both arrive base64-encoded in
// the JSON body, and base64 inflates a file by a third.
app.use(express.json({ limit: '12mb' }));
app.use(cookieParser());

// Above every router, so a route added later is audited the day it is added
// rather than the day somebody remembers. It reads the row before the handler
// runs and again after the response, and never touches the request body.
app.use('/api', auditMiddleware);

app.use('/api/health', healthRouter);
app.use('/api/auth', authRouter);
// Deliberately NOT under /api/settings: that router lets any GET through, which
// would make the whole database downloadable by every employee.
app.use('/api/backup', requireAuth, requirePermission('backup', 'full'), backupRouter);
app.use('/api/users', requireAuth, requirePermission('team', 'full'), usersRouter);
// What each team may do. Editing is the same cell as the accounts themselves —
// deciding who is on a team and what that team may do is one job — but the
// router also answers `/mine`, which every signed-in user must reach, so it
// mounts on requireAuth and **every route inside names its own guard**.
app.use('/api/permissions', requireAuth, permissionsRouter);
// The approvals list is deliberately **not** customer-scoped — it is safe only
// while one team holds it. Widening `approval` means adding a scopeClause here
// first, or every document number, currency and total is on that screen.
app.use('/api/approvals', requireAuth, requirePermission('approval', 'view'), approvalsRouter);
// Settings are readable by everyone (documents need the company profile) but
// only a manager may change them.
app.use('/api/settings', requireAuth, (req, res, next) =>
  req.method === 'GET' ? next() : requirePermission('settings', 'full')(req, res, next), settingsRouter);
// Guards its own writes with requireManager, since reads must stay open —
// every document form needs the list of who can be selling.
app.use('/api/companies', requireAuth, companiesRouter);
app.use('/api/customers', requireAuth, requireFunction('customer'), customersRouter);
app.use('/api/products', requireAuth, requirePermission('product'), productsRouter);
// Locations, suppliers, transporters, materials, machines, moulds — described
// once in routes/masters.ts and mounted here under their own paths.
mountMasters((path, router) => app.use(path, requireAuth, requirePermission('master'), router));
app.use('/api/enquiries', requireAuth, requireFunction('enquiry'), enquiriesRouter);
app.use('/api/quotations', requireAuth, requireFunction('quotation'), quotationsRouter);
app.use('/api/orders', requireAuth, requireFunction('order'), ordersRouter);
// Three functions live in this router — the job itself, the output logged
// against it and the QC check on it — so the mount only asks for the loosest
// of them and each route asks for its own. Quality reaches it on `work_order:
// view` and may write nothing but a QC check.
/*
 * Mounted on `requireAuth` alone, and **every route inside carries its own
 * guard** — this router serves three functions (`work_order`, `output`, `qc`)
 * and a mount guard on one of them silently pre-empts the other two.
 *
 * Measured: with `requirePermission('work_order')` here, a Dispatch Lead
 * holding `qc: view` was refused the QC register 403 — the route's own
 * `requirePermission('qc')` never ran — which blocked the *Verify COA
 * Clearance* step the client's 2026-09-10 spec puts before dispatch. The two
 * reads that had been leaning on this mount (`GET /` and `GET /:id`) now name
 * `work_order` themselves, so nothing is opened by removing it.
 */
app.use('/api/work-orders', requireAuth, workOrdersRouter);
// Daily production: mounted on requireAuth alone, every route naming its own
// `output` cell -- the routes/workOrders.ts lesson about a mount that is too
// specific pre-empting a route's own guard.
app.use('/api/production-lots', requireAuth, productionLotsRouter);
// Guarded per route rather than at the mount -- see routes/colours.ts.
app.use('/api/colours', requireAuth, coloursRouter);
// The shift plan. Mounted on `requireAuth` alone with a guard per route: it
// serves two cells — reading the board is `work_order: view`, planning a run
// is `full` — and a mount runs before the router, so an exception inside one
// is impossible. The trap `routes/workOrders.ts` records from both sides.
// Purchasing is manager-only in full: supplier rates are not everyone's
// business, and committing a spend is not a shop-floor action.
app.use('/api/purchase-orders', requireAuth, requirePermission('purchasing', 'full'), purchaseOrdersRouter);
// The stock ledger guards its own writes — reads are open because anyone
// planning a job needs to know whether there is material for it.
app.use('/api/stock', requireAuth, requirePermission('material'), stockRouter);
// Finished goods on its own function: Logistics holds `fg` and `material: none`.
app.use('/api/finished-goods', requireAuth, requireFunction('fg'), finishedGoodsRouter);
app.use('/api/despatches', requireAuth, requireFunction('dispatch'), despatchesRouter);
app.use('/api/proformas', requireAuth, requireFunction('proforma'), proformasRouter);
app.use('/api/invoices', requireAuth, requireFunction('invoice'), invoicesRouter);
// The invoice function, not a new one: a credit note is the invoice being
// partly taken back, and the client's own matrix has no cell for anything else.
app.use('/api/credit-notes', requireAuth, requireFunction('invoice'), creditNotesRouter);
app.use('/api/packing-lists', requireAuth, requireFunction('packing_list'), packingListsRouter);
app.use('/api/followups', requireAuth, requireFunction('followup'), followupsRouter);
// Payments are the receivables ledger. Behind customer scope alone it would be
// readable by every role the scope change unrestricts.
app.use('/api/payments', requireAuth, requireFunction('payment'), paymentsRouter);
// Guarded per route: the four reports belong to three functions (see routes/reports.ts).
app.use('/api/reports', requireAuth, reportsRouter);
app.use('/api/dashboard', requireAuth, requirePermission('dashboard'), dashboardRouter);
app.use('/api/pdf', requireAuth, pdfRouter);
// Guards itself: the whole log is manager-only, one record's history follows
// the record.
app.use('/api/audit', requireAuth, auditRouter);

// Anything under /api that reached here is a genuine 404 — answer in JSON so
// the client never has to parse an HTML error page.
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Serve the built web app from the same origin, when it has been built. In
// development this directory does not exist and Vite serves the client instead.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.resolve(__dirname, '../../client/dist');
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
  // Client-side routing: any non-API path falls back to the app shell so a deep
  // link like /orders/3 works on a cold page load.
  app.get('*', (_req, res) => res.sendFile(path.join(clientDist, 'index.html')));
} else if (isProduction) {
  console.warn(`No client build found at ${clientDist} — run "npm run build" first.`);
}

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  // A number the database refuses is a conflict the user can fix, not a fault.
  // Handled centrally so every document type behaves the same on create, on
  // update and on manual override.
  const duplicate = duplicateNumberMessage(err);
  if (duplicate) return res.status(409).json({ error: duplicate });
  // Safety net: a delete blocked by a foreign key is a conflict the user can
  // act on, not a server fault. Routes still guard explicitly with a specific
  // message — this only stops a missed guard from reading as a crash.
  if (/FOREIGN KEY constraint failed/i.test(err.message)) {
    return res.status(409).json({
      error: 'This record is still referenced by another document and cannot be deleted.',
    });
  }
  /*
   * A body this server could not parse is the **caller's** mistake, not a
   * fault here — found 2026-10-27 walking the work-order process, where a
   * malformed request read back as *Internal server error* and sent somebody
   * looking at the wrong end of it. `express.json()` throws with a `status` of
   * 400 and a `type` of `entity.parse.failed` already; this only stops the
   * catch-all below from overwriting it. The same goes for a body over the
   * 12mb limit, which is a real thing on this app — logos, signatures and
   * spreadsheets all arrive base64 in the JSON — and which a client can act on
   * only if it is told.
   *
   * The rule `routes/masters.ts` records about a CHECK constraint, read one
   * layer up: an error the user can act on must not read as a fault.
   */
  const status = Number((err as { status?: unknown }).status);
  if (status === 400 || status === 413) {
    return res.status(status).json({
      error: status === 413
        ? 'That upload is too large. The limit is 12 MB, and base64 adds about a third.'
        : 'That request could not be read — the body is not valid JSON.',
    });
  }
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`Quotation server running on http://localhost:${PORT}${isProduction ? ' (production)' : ''}`);
  startBackupSchedule();
  // A quotation's validity lapses on a date, and a date passes whether or not
  // anybody is logged in — so this runs on boot as well as daily, since the
  // app may have been down over the day that mattered.
  startExpirySchedule();
  // Notifications are batched into two shifts (11:00 and 17:00, Asia/Kolkata)
  // rather than leaving as each thing happens. Each queued message carries its
  // own due time, so this runs on boot too: a redeploy at 11:30 sends the
  // 11:00 batch a few minutes late rather than losing it until five.
  startMailShiftSchedule();
  // Orders booked before the order raised its own jobs, and still open, get
  // theirs now — there is no button left to raise them with. Idempotent: an
  // order with any job is left alone.
  raiseJobsForOpenOrders();
});
