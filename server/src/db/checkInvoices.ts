/**
 * Read-only audit: the same goods billed twice.
 *
 * `npm run check-invoices` in `server/`, where the database is.
 *
 * Asked for 2026-12-30 (*"How do I check for duplicate invoices"*). Three
 * things could be meant by that and the app already answered two of them:
 *
 *   - **The same number twice** cannot happen — `commercial_invoices` carries
 *     a unique index on `(company_id, number)`, and `numberInUseError` refuses
 *     the save by name. What it *could* not tell you is which rows the boot
 *     renamed `-DUP<id>` the day that index was first built over a book
 *     already holding a collision.
 *   - **A line billed past the order** is the `ci_overbilled` warning — but it
 *     prints on one document at a time, on its own form and in the approvals
 *     queue, so nobody could ask it of the whole book at once.
 *   - **Two invoices raised for one shipment** was checked nowhere. The
 *     dispatch route is guarded (a billed trip offers its number instead of
 *     *Raise invoice*); pressing *→ Create Commercial Invoice* twice on an
 *     order is not.
 *
 * This asks all three over the book. `duplicateInvoices.ts` owns what each
 * question means — including the one thing that stops this being noise, that a
 * **part shipment is not a duplicate**.
 *
 * **It never writes,** the rule `checkSeries.ts` states and the other two
 * repeat: the database is opened read-only and there is no `--fix`. Which of a
 * pair is the wrong one is a judgement with a customer on the other end — the
 * number may be on paper, the money may be in flight, and a credit note rather
 * than a delete is often the answer. Nothing here should do that quietly.
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { findDuplicateInvoices, NEAR_DAYS } from './duplicateInvoices.js';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'), { readOnly: true });

/**
 * A database older than `invoice_items.order_line` bills by position alone,
 * which is what every row on it means — so it is audited that way rather than
 * refused. Said rather than thrown, the trap `batches.disposition` records
 * from the boot side.
 */
const cols = (db.prepare('PRAGMA table_info(invoice_items)').all() as unknown as { name: string }[])
  .map((c) => String(c.name));
const hasOrderLine = cols.includes('order_line');
if (!hasOrderLine) {
  console.log(
    'Note: this database predates invoice_items.order_line, so every invoice line is\n'
    + 'read at its own position — which is what those invoices meant. Start the app once\n'
    + 'to add the column.\n'
  );
}

/* Pieces are whole things; money keeps its paise, the way every figure the
   app prints does — `USD 19,371.5` beside `USD 19,371.50` reads as two
   different kinds of number. */
const fmt = new Intl.NumberFormat('en-IN');
const cash = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const n = (v: number) => fmt.format(Math.round(v * 100) / 100);
const money = (c: string, v: number) => `${c} ${cash.format(v)}`;

const f = findDuplicateInvoices(db, hasOrderLine);

/* ------------------------------------------------------------------ */
/* 1. More billed than ordered, by more than one invoice.              */
/* ------------------------------------------------------------------ */
if (f.overBilled.length) {
  console.log(`\nBilled twice — ${f.overBilled.length} order line${f.overBilled.length === 1 ? '' : 's'}`);
  console.log('  More is billed than the sales order holds, across more than one invoice.');
  console.log('  This is the one group that is positively wrong.\n');
  for (const o of f.overBilled) {
    console.log(`  ${o.order_number}  line ${o.line + 1}${o.customer ? `  ${o.customer}` : ''}`);
    console.log(`    ordered ${n(o.ordered)} pcs, billed ${n(o.billed)} pcs across ${o.invoices.length} invoices:`);
    for (const i of o.invoices) console.log(`      ${i.number}  ${i.date}  ${n(i.pcs)} pcs`);
  }
}

/* ------------------------------------------------------------------ */
/* 2. Numbers the boot renamed after a collision.                      */
/* ------------------------------------------------------------------ */
if (f.renamed.length) {
  console.log(`\nRenamed after a number collision — ${f.renamed.length}`);
  console.log('  These held a number another invoice of the same company already had.');
  console.log('  The earliest kept it; these were suffixed so the index could be built.\n');
  for (const r of f.renamed) {
    console.log(`  ${r.number}  ${r.date}${r.customer ? `  ${r.customer}` : ''}`);
  }
}

/* ------------------------------------------------------------------ */
/* 3. Same buyer, same money, days apart.                              */
/* ------------------------------------------------------------------ */
if (f.nearPairs.length) {
  console.log(`\nWorth a look — ${f.nearPairs.length} pair${f.nearPairs.length === 1 ? '' : 's'}`);
  console.log(`  One buyer, one currency, the same total to the paisa, within ${NEAR_DAYS} days.`);
  console.log('  A repeat order for the same basket looks exactly like this, so these are');
  console.log('  a prompt to open both rather than a finding.\n');
  for (const p of f.nearPairs) {
    console.log(`  ${money(p.currency, p.total)}${p.customer ? `  ${p.customer}` : ''}`);
    console.log(`    ${p.a.number}  ${p.a.date}`);
    console.log(`    ${p.b.number}  ${p.b.date}`);
  }
}

/* ------------------------------------------------------------------ */
/* The closing line.                                                   */
/* ------------------------------------------------------------------ */
const total = f.overBilled.length + f.renamed.length + f.nearPairs.length;
console.log('');
if (f.partShipped) {
  console.log(
    `${f.partShipped} order line${f.partShipped === 1 ? ' is' : 's are'} billed by more than one invoice`
    + ' and within the order’s own\nquantity, which is the ordinary part shipment and is not reported.\n'
  );
}
console.log(
  total
    ? `${total} thing${total === 1 ? '' : 's'} to look at, of ${f.invoices} invoice${f.invoices === 1 ? '' : 's'} on file.`
      + '\nOpen each one. Correct the quantity, correct the order, or raise a credit note —'
      + '\ndeleting an invoice a buyer already holds is rarely the answer.'
    : `Nothing to look at, of ${f.invoices} invoice${f.invoices === 1 ? '' : 's'} on file:`
      + '\nnothing is billed past its order, no number was ever renamed after a collision,'
      + `\nand no two invoices share a buyer, a currency and a total within ${NEAR_DAYS} days.`
);

db.close();
