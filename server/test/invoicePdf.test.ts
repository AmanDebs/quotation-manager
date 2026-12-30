import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildPackingListPdf, buildInvoicePdf, buildInvoiceWithPackingPdf, buildProformaPdf } from '../src/services/pdf.js';
import { db } from '../src/db/connection.js';
import { makeCustomer, makeInvoice, makePayment, makeProforma } from './helpers/factory.js';

/**
 * The invoice's money rides *inside* the items table, as it does on the
 * proforma, rather than in floating bands below it. Those bands are taller
 * than a table row and each carried its own margin, which cost about a third
 * of an inch on every invoice.
 *
 * A layout change like that regresses silently — nothing throws, the figures
 * stay right, the page just grows again — so it is worth a test. These build
 * the document definition and read it; they do not render, which keeps them
 * as fast as the rest.
 */

type Node = Record<string, any>;

interface ItemInput {
  description: string; hsn_code?: string; qty?: number | null; unit?: string;
  unit_price?: number; tax_pct?: number; amount?: number;
  packs?: number | null; total_pcs?: number | null; is_charge?: number; sort_order?: number;
}

const addItem = (invoiceId: number, it: ItemInput) => {
  db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, hsn_code, qty, unit, unit_price, tax_pct,
                                amount, packs, total_pcs, is_charge, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(invoiceId, it.description, it.hsn_code ?? '', it.qty ?? null, it.unit ?? 'pcs',
    it.unit_price ?? 0, it.tax_pct ?? 0, it.amount ?? 0, it.packs ?? null,
    it.total_pcs ?? null, it.is_charge ?? 0, it.sort_order ?? 0);
};

const cellText = (c: any): string => {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (typeof c.text === 'string') return c.text;
  if (Array.isArray(c.text)) return c.text.map(cellText).join('');
  return '';
};

/**
 * The rows of the items table, found by its header rather than by its size.
 *
 * "The biggest table" was the first attempt and it picked the boxed customs
 * grid instead, which on an export invoice has about as many rows and whose
 * cells hold nested stacks rather than text — so the test read six blank rows
 * and failed on the wrong thing.
 */
function itemsTableRows(id: number): string[][] {
  const content = buildInvoicePdf(id).content as Node[];
  const tables = content.filter((n) => n && typeof n === 'object' && n.table);
  const items = tables.find((t) =>
    t.table.body.some((row: any[]) => row.some((c) => /Description of Goods/.test(cellText(c)))));
  assert.ok(items, 'no items table in the document');
  return items.table.body.map((row: any[]) => row.map(cellText).filter(Boolean));
}

/** Right-hand coloured blocks floating outside the table. There should be none. */
function floatingBands(id: number): number {
  const content = buildInvoicePdf(id).content as Node[];
  return content.filter((n) => n && n.columns && JSON.stringify(n).includes('fillColor')).length;
}

const cust = makeCustomer('PDF Customer');

function exportInvoice(): number {
  const id = makeInvoice({ customerId: cust, currency: 'USD', total: 78500 });
  db.prepare("UPDATE commercial_invoices SET freight = 3600, is_export = 1, inco_terms = 'FOB', port_of_loading = 'Nhava Sheva Port', port_of_discharge = 'XYZ', subtotal = 74900, tax_total = 0 WHERE id = ?").run(id);
  addItem(id, { description: '20 LTR Threaded Cap', qty: 300000, unit: 'per 1000', unit_price: 10, amount: 3000, packs: 300, total_pcs: 300000 });
  addItem(id, { description: '28mm PCO 1810', qty: 1650000, unit: 'per 1000', unit_price: 6, amount: 9900, packs: 300, total_pcs: 1650000, sort_order: 1 });
  return id;
}

describe('the columns run description, colour, HSN, boxes, quantity, rate, amount', () => {
  // The client's order (2026-09-20): what the goods are, then how they are
  // packed, then what they cost.
  test('on an export invoice carrying every one of them', () => {
    const id = makeInvoice({ customerId: cust, currency: 'USD', total: 3000 });
    db.prepare("UPDATE commercial_invoices SET is_export = 1 WHERE id = ?").run(id);
    addItem(id, { description: 'Cap', hsn_code: '3923', qty: 300000, unit: 'per 1000', unit_price: 10, amount: 3000, packs: 300, total_pcs: 300000 });
    db.prepare("UPDATE invoice_items SET color = 'Natural' WHERE invoice_id = ?").run(id);
    const header = itemsTableRows(id)[0].map((c) => c.replace(/\s+/g, ' '));
    assert.deepEqual(header, ['SL', 'Description of Goods', 'Color', 'HSN Code', 'Boxes', 'Quantity', 'USD/1000 Pcs', 'Amount USD']);
  });
});

describe('the packing list runs description, colour, HSN, boxes, quantity, thousands, then the weights', () => {
  // The client's order (2026-09-20). Colour and the piece count are the
  // invoice line's, read by index; a `342 per 1000` line is 3,42,000 pieces
  // and 342 thousand, where it used to print "342 per 1000" and no thousands.
  function packingList(): number {
    const invId = makeInvoice({ customerId: cust, currency: 'USD', total: 7069 });
    db.prepare("UPDATE commercial_invoices SET is_export = 1 WHERE id = ?").run(invId);
    addItem(invId, { description: '29/21 CTC Preforms - 10 gms', hsn_code: '3923', qty: 342, unit: 'per 1000', unit_price: 20.67, amount: 7069.14, packs: 114, total_pcs: null });
    db.prepare("UPDATE invoice_items SET color = 'Natural' WHERE invoice_id = ?").run(invId);
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id) VALUES ('PL/26-27/003', '2026-09-17', ?, ?, 1) RETURNING id`
    ).get(invId, cust) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, hsn_code, qty, unit, packages, net_weight, gross_weight, sort_order)
                VALUES (?, '29/21 CTC Preforms - 10 gms', '3923', 342, 'per 1000', '114 CTN', 3420, 3648, 0)`).run(pl);
    return pl;
  }
  function rows(pl: number): string[][] {
    const content = buildPackingListPdf(pl).content as Node[];
    const t = content.filter((n) => n && typeof n === 'object' && n.table)
      .find((t) => t.table.body.some((row: any[]) => row.some((c) => /Description of Goods/.test(cellText(c)))));
    assert.ok(t, 'no items table');
    return t.table.body.map((row: any[]) => row.map(cellText));
  }
  const pl = packingList();
  test('the header, in that order', () => {
    const [header] = rows(pl);
    assert.deepEqual(header.map((c) => c.replace(/\s+/g, ' ')),
      ['SL', 'Description of Goods', 'Color', 'HSN Code', 'Boxes', 'Quantity', "Qty in Thousand Pcs", 'Net Wt (kg)', 'Gross Wt (kg)']);
  });
  test('a per-1000 line states its pieces, its thousands and the invoice line’s colour', () => {
    const [, line, total] = rows(pl);
    assert.deepEqual(line.slice(2, 7), ['Natural', '3923', '114 CTN', '3,42,000 Pcs', '342']);
    assert.equal(total[5], '3,42,000');
    assert.equal(total[6], '342');
  });
  test('the boxes add up per word, and a cell with no number is skipped', () => {
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packages, sort_order)
                VALUES (?, 'Caps', 100, 'per 1000', '63 ctn', 1), (?, 'Handles', 50, 'per 1000', '2 PALLETS', 2), (?, 'Loose', 1, 'per 1000', 'loose', 3)`).run(pl, pl, pl);
    const total = rows(pl).at(-1)!;
    assert.equal(total[4], '177 CTN\n2 PALLETS');
  });
});

describe('a container’s list carries only what is in that container', () => {
  /*
   * One list per container (2026-12-01, the client: *"The packing list should
   * be container wise, for example a order can go in different containers, so
   * every container will have a different packing list"*), and of the two
   * shapes offered they chose that each list carries **only what is in it**.
   *
   * The rule is per list, not per row: a list where **no** row states a
   * packed quantity prints every goods line at the invoice's own quantity —
   * which is every list raised before the column existed, and every
   * single-container shipment nobody fills it in for. The first case here is
   * that one, because it is the one that must not move.
   */
  function twoLineInvoice(): number {
    const invId = makeInvoice({ customerId: cust, currency: 'USD', total: 3000 });
    db.prepare("UPDATE commercial_invoices SET is_export = 1 WHERE id = ?").run(invId);
    addItem(invId, { description: 'Preform', qty: 100, unit: 'per 1000', unit_price: 20, amount: 2000, total_pcs: 100000, sort_order: 0 });
    addItem(invId, { description: 'Cap', qty: 50, unit: 'per 1000', unit_price: 20, amount: 1000, total_pcs: 50000, sort_order: 1 });
    return invId;
  }
  function list(invId: number, number: string, packed: (number | null)[]): number {
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, container_no)
       VALUES (?, '2026-12-01', ?, ?, 1, ?) RETURNING id`
    ).get(number, invId, cust, `BOX${number.slice(-1)}`) as { id: number }).id);
    packed.forEach((v, i) => db.prepare(
      `INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packed_qty, packages, sort_order)
       VALUES (?, ?, ?, 'per 1000', ?, '10 CTN', ?)`
    ).run(pl, i === 0 ? 'Preform' : 'Cap', i === 0 ? 100 : 50, v, i));
    return pl;
  }
  function rows(pl: number): string[][] {
    const content = buildPackingListPdf(pl).content as Node[];
    const t = content.filter((n) => n && typeof n === 'object' && n.table)
      .find((t) => t.table.body.some((row: any[]) => row.some((c) => /Description of Goods/.test(cellText(c)))));
    assert.ok(t, 'no items table');
    return t.table.body.map((row: any[]) => row.map(cellText));
  }
  /*
   * By heading rather than by index: `itemsTable` drops a column no line
   * carries data for, so these fixtures state no colour and no HSN and the
   * quantity does not sit where it does on a fuller list.
   */
  const col = (body: string[][], label: string) => {
    const i = body[0].findIndex((h) => h.replace(/\s+/g, ' ') === label);
    assert.ok(i >= 0, `no ${label} column`);
    return i;
  };

  test('a list stating nothing prints every line at the invoice’s own quantity', () => {
    const inv = twoLineInvoice();
    const pl = list(inv, 'PL/CW/001', [null, null]);
    const body = rows(pl);
    assert.equal(body.length, 4, 'header, two lines, total');
    const q = col(body, 'Quantity');
    assert.deepEqual(body.slice(1, 3).map((r) => r[col(body, 'Description of Goods')]), ['Preform', 'Cap']);
    assert.equal(body[1][q], '1,00,000 Pcs');
    assert.equal(body[2][q], '50,000 Pcs');
  });

  test('a container’s own list prints its stated figures, and the total is that container’s', () => {
    const inv = twoLineInvoice();
    const pl = list(inv, 'PL/CW/002', [40000, 20000]);
    const body = rows(pl);
    const q = col(body, 'Quantity');
    assert.equal(body[1][q], '40,000 Pcs');
    assert.equal(body[2][q], '20,000 Pcs');
    // Thousands follow the stated figure, being derived from the same pieces.
    assert.equal(body[1][col(body, 'Qty in Thousand Pcs')], '40');
    assert.equal(body.at(-1)![q], '60,000');
  });

  test('and a line with nothing in this container is not on its paper', () => {
    const inv = twoLineInvoice();
    const pl = list(inv, 'PL/CW/003', [40000, null]);
    const body = rows(pl);
    assert.equal(body.length, 3, 'header, the one line, total');
    assert.deepEqual(body.slice(1, 2).map((r) => r[col(body, 'Description of Goods')]), ['Preform']);
    assert.ok(!body.some((r) => r.includes('Cap')), 'the Cap line is in the other container');
  });

  /*
   * A container added and not yet filled in states 0 on every line, so that
   * its silence does not claim the whole shipment. A stated 0 holds none of
   * the line, so it is not on that container's paper either.
   */
  test('a line stated at zero is not on this container’s paper', () => {
    const inv = twoLineInvoice();
    const pl = list(inv, 'PL/CW/007', [40000, 0]);
    const body = rows(pl);
    assert.equal(body.length, 3, 'header, the one line it holds, total');
    assert.ok(!body.some((r) => r.includes('Cap')));
  });

  test('a weight-billed line states its own unit', () => {
    const invId = makeInvoice({ customerId: cust, currency: 'USD', total: 500 });
    db.prepare("UPDATE commercial_invoices SET is_export = 1 WHERE id = ?").run(invId);
    addItem(invId, { description: 'Resin', qty: 2.4, unit: 'tonne', unit_price: 200, amount: 480 });
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, container_no)
       VALUES ('PL/CW/004', '2026-12-01', ?, ?, 1, 'BOX9') RETURNING id`
    ).get(invId, cust) as { id: number }).id);
    db.prepare(
      `INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packed_qty, sort_order)
       VALUES (?, 'Resin', 2.4, 'tonne', 1.4, 0)`
    ).run(pl);
    const body = rows(pl);
    assert.equal(body[1][col(body, 'Quantity')], '1.4 tonne');
  });

  /*
   * The combined file holds **every** container's list, each on its own page
   * — the client's own choice of the three shapes offered, this being the
   * file that gets emailed to the buyer. An invoice with no list at all is
   * still the invoice alone, never an invoice followed by a page saying
   * nothing, which is the rule that builder has always had.
   */
  test('the invoice-and-packing file holds one list per container', () => {
    const inv = twoLineInvoice();
    list(inv, 'PL/CW/005', [40000, null]);
    list(inv, 'PL/CW/006', [60000, 50000]);
    const content = buildInvoiceWithPackingPdf(inv).content as Node[];
    const titles = content.filter((n) => n && typeof n === 'object' && /PACKING LIST/.test(cellText(n)));
    assert.equal(titles.length, 2, 'a title per container');
    const breaks = content.filter((n) => n && typeof n === 'object' && n.pageBreak === 'after');
    assert.equal(breaks.length, 2, 'each list starts a fresh page');
    const text = JSON.stringify(content);
    assert.ok(text.includes('PL/CW/005') && text.includes('PL/CW/006'));
  });

  test('and an invoice with no packing list at all is still the invoice alone', () => {
    const inv = twoLineInvoice();
    const content = buildInvoiceWithPackingPdf(inv).content as Node[];
    assert.ok(!content.some((n) => n && typeof n === 'object' && /PACKING LIST/.test(cellText(n))));
  });
});

describe('the packing list states its container', () => {
  function list(container: string): number {
    const invId = makeInvoice({ customerId: cust, currency: 'USD', total: 100 });
    db.prepare("UPDATE commercial_invoices SET is_export = 1 WHERE id = ?").run(invId);
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, container_no) VALUES (?, '2026-09-20', ?, ?, 1, ?) RETURNING id`
    ).get(`PL/26-27/9${invId}`, invId, cust, container) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packages, sort_order) VALUES (?, 'Preform A', 100, 'per 1000', '10 CTN', 0)`).run(pl);
    return pl;
  }
  const flat = (pl: number) => JSON.stringify(buildPackingListPdf(pl).content);
  test('in the reference block, beside the lot', () => {
    assert.ok(/CONTAINER NO\./.test(flat(list('MSKU1111111'))));
    assert.ok(flat(list('MSKU2222222')).includes('MSKU2222222'));
  });
  test('and prints no such cell on a list stating none', () => {
    assert.ok(!/Container No\./i.test(flat(list(''))));
  });
  test('the invoice reference is the invoice\u2019s own unless typed, and then verbatim', () => {
    const pl = list('MSKU3333333');
    const number = String((db.prepare('SELECT i.number FROM commercial_invoices i JOIN packing_lists p ON p.invoice_id = i.id WHERE p.id = ?').get(pl) as { number: string }).number);
    assert.ok(flat(pl).includes(`${number} DATED`));
    db.prepare("UPDATE packing_lists SET invoice_reference = 'AS PER CI 118A & PI 094' WHERE id = ?").run(pl);
    const after = flat(pl);
    assert.ok(after.includes('AS PER CI 118A & PI 094'));
    assert.ok(!after.includes(`${number} DATED`));
  });
});

/**
 * Three facts their own packing list states that this one printed as an
 * em-dash or not at all (2026-11-03, the client with the rendered header
 * beside theirs). `exportDocGrid` is shared with the commercial invoice, so
 * the cells were always drawn -- the packing list's own call simply did not
 * pass a payment term, its footer never printed a Prepared By, and *Type of
 * Shipment* read the same column as *Method of Despatch*, so both documents
 * printed the despatch method twice under two headings.
 *
 * Read by walking the definition for an `lv` cell by its own label, which is
 * what makes the last two cases possible: that a typed shipment type reaches
 * the invoice as well, and that it does not disturb the despatch cell beside
 * it.
 */
/**
 * *Indian*, not *INDian* (2026-11-03, read off the client's own packing
 * list). The country is stored as the form takes it — `INDIA` — and the old
 * rule matched case-insensitively while replacing in lower case.
 *
 * Both footers carried the same line, so both are asserted: fixing the one
 * that was reported and leaving its twin is how the two come to disagree
 * about the same consignment.
 */
describe('the origin certificate reads the country as an adjective', () => {
  function footer(origin: string): { pl: string; inv: string } {
    const inv = makeInvoice({ customerId: cust, currency: 'USD', total: 100 });
    db.prepare("UPDATE commercial_invoices SET is_export = 1, country_of_origin = ? WHERE id = ?").run(origin, inv);
    addItem(inv, { description: 'Preform A', qty: 100, unit: 'per 1000', unit_price: 1, amount: 100 });
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id)
       VALUES (?, '2026-11-03', ?, ?, 1) RETURNING id`
    ).get(`PL/26-27/7${inv}`, inv, cust) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, sort_order)
                VALUES (?, 'Preform A', 100, 'per 1000', 0)`).run(pl);
    const line = (doc: unknown) => {
      const m = JSON.stringify(doc).match(/merchandise is of ([^"]*?) Origin/);
      assert.ok(m, 'no origin certificate on the page');
      return m[1];
    };
    return { pl: line(buildPackingListPdf(pl)), inv: line(buildInvoicePdf(inv)) };
  }

  test('an uppercase INDIA reads Indian on both documents', () => {
    const f = footer('INDIA');
    assert.equal(f.pl, 'Indian');
    assert.equal(f.inv, 'Indian');
  });

  test('however it was typed', () => {
    assert.equal(footer('India').pl, 'Indian');
    assert.equal(footer('india').pl, 'Indian');
    assert.equal(footer('SAUDI ARABIA').pl, 'Saudi Arabian');
  });

  /*
   * The half that keeps this from re-casing things it cannot inflect: a
   * country the `-ia` rule does not fire on is printed exactly as typed, so
   * an acronym is not mangled into `Uae` to fix a word it never applied to.
   */
  test('and a country the rule cannot inflect is printed as it was typed', () => {
    assert.equal(footer('UAE').pl, 'UAE');
    assert.equal(footer('GERMANY').pl, 'GERMANY');
    assert.equal(footer('Nepal').pl, 'Nepal');
  });

  test('a document stating no origin falls back to the company, then to Indian', () => {
    assert.equal(footer('').pl, 'Indian');
  });
});

describe('the packing list states its shipment type, terms and preparer', () => {
  /** The value of the boxed grid's `lv(label, value)` cell, or undefined. */
  function gridValue(doc: unknown, label: string): string | undefined {
    let found: string | undefined;
    const walk = (n: any) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      const st = n.stack;
      if (Array.isArray(st) && st.length === 2
        && typeof st[0]?.text === 'string' && st[0].text === label.toUpperCase()
        && typeof st[1]?.text === 'string') found = st[1].text;
      Object.values(n).forEach(walk);
    };
    walk(doc);
    return found;
  }

  function pair(shipmentType: string): { inv: number; pl: number } {
    const inv = makeInvoice({ customerId: cust, currency: 'USD', total: 100 });
    db.prepare(
      `UPDATE commercial_invoices SET is_export = 1, method_of_despatch = 'By Sea',
         payment_terms = '30% Advance and Balance against shipping documents',
         prepared_by = 'Meisha' WHERE id = ?`
    ).run(inv);
    addItem(inv, { description: 'Preform A', qty: 100, unit: 'per 1000', unit_price: 1, amount: 100, total_pcs: 100000 });
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id, container_no, shipment_type)
       VALUES (?, '2026-11-03', ?, ?, 1, 'MSKU7777777', ?) RETURNING id`
    ).get(`PL/26-27/8${inv}`, inv, cust, shipmentType) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packages, sort_order)
                VALUES (?, 'Preform A', 100, 'per 1000', '10 CTN', 0)`).run(pl);
    return { inv, pl };
  }

  test('the terms of payment are the invoice’s, where the cell printed an em-dash', () => {
    const { pl } = pair('');
    assert.equal(gridValue(buildPackingListPdf(pl), 'Terms of Payment'),
      '30% Advance and Balance against shipping documents');
  });

  test('Prepared By is the invoice’s, and a list with no invoice prints none', () => {
    const { pl } = pair('');
    assert.ok(JSON.stringify(buildPackingListPdf(pl).content).includes('Prepared By: Meisha'));
    // A standalone list has no invoice to read it from, so it prints nothing
    // rather than a label over a blank.
    const loose = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id)
       VALUES ('PL/26-27/899', '2026-11-03', NULL, ?, 1) RETURNING id`
    ).get(cust) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, sort_order)
                VALUES (?, 'Preform A', 100, 'per 1000', 0)`).run(loose);
    assert.ok(!/Prepared By/.test(JSON.stringify(buildPackingListPdf(loose).content)));
  });

  /*
   * The half that protects every list already on file: with nothing typed
   * both cells read the method of despatch, which is exactly what the two
   * printed before the column existed.
   */
  test('a list stating no shipment type falls back to the method of despatch', () => {
    const { inv, pl } = pair('');
    assert.equal(gridValue(buildPackingListPdf(pl), 'Type of Shipment'), 'By Sea');
    assert.equal(gridValue(buildInvoicePdf(inv), 'Type of Shipment'), 'By Sea');
  });

  test('a typed shipment type prints on the list and on its own invoice', () => {
    const { inv, pl } = pair('FCL 1 x 40FT HC');
    assert.equal(gridValue(buildPackingListPdf(pl), 'Type of Shipment'), 'FCL 1 x 40FT HC');
    // The two pages of `invoice-with-packing` must not state two answers.
    assert.equal(gridValue(buildInvoicePdf(inv), 'Type of Shipment'), 'FCL 1 x 40FT HC');
  });

  test('and leaves the method of despatch beside it alone', () => {
    const { inv, pl } = pair('LCL');
    assert.equal(gridValue(buildPackingListPdf(pl), 'Method of Despatch'), 'By Sea');
    assert.equal(gridValue(buildInvoicePdf(inv), 'Method of Despatch'), 'By Sea');
  });
});

describe('the money sits in the items table', () => {
  test('every money line is a row of the table', () => {
    const id = exportInvoice();
    const rows = itemsTableRows(id).map((r) => r.join(' | '));
    const joined = rows.join('\n');
    for (const label of ['TOTAL PRICE', 'Add Freight', 'AMOUNT IN FOB NHAVA SHEVA PORT']) {
      assert.ok(joined.includes(label), `"${label}" should be a table row:\n${joined}`);
    }
  });

  test('and nothing is left floating beside it', () => {
    assert.equal(floatingBands(exportInvoice()), 0,
      'a separate band costs its own margin and taller rows than the table');
  });

  test('the payment lines come after the total, and are in the table too', () => {
    const id = exportInvoice();
    makePayment({ customerId: cust, invoiceId: id, amount: 13500, currency: 'USD' });
    const rows = itemsTableRows(id).map((r) => r.join(' | '));
    const total = rows.findIndex((r) => r.includes('AMOUNT IN FOB'));
    const received = rows.findIndex((r) => r.includes('Amount Received'));
    const balance = rows.findIndex((r) => r.includes('Balance Due'));
    assert.ok(total >= 0 && received > total && balance > received,
      `expected total → received → balance, got:\n${rows.join('\n')}`);
  });

  test('with no payment there are no payment rows at all', () => {
    const rows = itemsTableRows(exportInvoice()).join('\n');
    assert.ok(!rows.includes('Amount Received'));
    assert.ok(!rows.includes('Balance Due'));
  });
});

describe('a domestic invoice, which carries the most lines', () => {
  const domestic = () => {
    const id = makeInvoice({ customerId: cust, currency: 'INR', total: 720425 });
    db.prepare(`UPDATE commercial_invoices
                SET freight = 4500, insurance = 1200, tax_type = 'cgst_sgst',
                    subtotal = 604830, tax_total = 109895.4 WHERE id = ?`).run(id);
    addItem(id, { description: 'Preform', qty: 240000, unit: 'pcs', unit_price: 2.137, amount: 512880, tax_pct: 18, packs: 200, total_pcs: 240000 });
    return id;
  };

  test('shows the taxable value, both halves of GST and the round off', () => {
    const rows = itemsTableRows(domestic()).map((r) => r.join(' | ')).join('\n');
    for (const label of ['TOTAL PRICE', 'Indicative Freight & Insurance', 'Add CGST', 'Add SGST', 'Round off', 'GRAND TOTAL']) {
      assert.ok(rows.includes(label), `"${label}" missing:\n${rows}`);
    }
  });

  /**
   * The proforma drops its subtotal, since its amount column is summed. An
   * invoice must not: CGST and SGST are charged on the taxable value, and a
   * reader has to be able to see the figure they were charged on.
   */
  test('the subtotal is kept, unlike on the proforma', () => {
    const rows = itemsTableRows(domestic()).map((r) => r.join(' | ')).join('\n');
    assert.ok(/TOTAL PRICE \| ₹6,04,830/.test(rows), `taxable value should be printed:\n${rows}`);
  });

  test('and nothing floats beside the table here either', () => {
    assert.equal(floatingBands(domestic()), 0);
  });
});

/**
 * The advance is adjusted on the invoice, and named.
 *
 * `invoiceReceivable` has always credited this invoice's share of the source
 * proforma's advance, so the balance was right — but it printed as one
 * "Amount Received" line, which left the buyer no way to see that the money
 * they paid against the proforma had been set against this bill. These assert
 * the split, and — the half that matters more — that an invoice with no
 * advance still prints exactly what it always did.
 */
describe('the advance carried from the proforma', () => {
  /** An invoice raised from a proforma carrying `advance`, plus `own` paid here. */
  function billedFromProforma(total: number, advance: number, own = 0, cur = 'USD'): number {
    const pi = makeProforma({ customerId: cust, currency: cur, total });
    const id = makeInvoice({ customerId: cust, currency: cur, total, piId: pi });
    db.prepare('UPDATE commercial_invoices SET is_export = 1, subtotal = ?, tax_total = 0 WHERE id = ?')
      .run(total, id);
    addItem(id, { description: '28mm PCO 1810', qty: 1650000, unit: 'per 1000', unit_price: 6, amount: total, packs: 300, total_pcs: 1650000 });
    if (advance) makePayment({ customerId: cust, piId: pi, amount: advance, currency: cur });
    if (own) makePayment({ customerId: cust, invoiceId: id, amount: own, currency: cur });
    return id;
  }

  const joinRows = (id: number) => itemsTableRows(id).map((r) => r.join(' | ')).join('\n');

  test('is stated as its own line, above the payments made on this invoice', () => {
    const rows = itemsTableRows(billedFromProforma(10000, 3000, 2000)).map((r) => r.join(' | '));
    const advance = rows.findIndex((r) => r.includes('Advance Received'));
    const received = rows.findIndex((r) => r.includes('Amount Received'));
    const balance = rows.findIndex((r) => r.includes('Balance Due'));
    const joined = rows.join('\n');
    assert.ok(advance >= 0 && received > advance && balance > received,
      `expected advance -> received -> balance, got:\n${joined}`);
    // 3,000 advance + 2,000 paid here = 5,000 received, so 5,000 is still due.
    assert.ok(/Advance Received[^\n]*3,000/.test(joined), joined);
    assert.ok(/Amount Received[^\n]*2,000/.test(joined), joined);
    assert.ok(/Balance Due[^\n]*5,000/.test(joined), joined);
  });

  test('names the proforma it was banked against', () => {
    const id = billedFromProforma(10000, 3000);
    const number = String((db.prepare(
      'SELECT p.number FROM proforma_invoices p JOIN commercial_invoices i ON i.pi_id = p.id WHERE i.id = ?'
    ).get(id) as { number: string }).number);
    const joined = joinRows(id);
    assert.ok(joined.includes(`Advance Received (${number})`), `${number} not named:\n${joined}`);
  });

  /** Settled entirely by advance: no "Amount Received" line rather than a zero. */
  test('an invoice with no payment of its own shows no second line', () => {
    const joined = joinRows(billedFromProforma(10000, 4000));
    assert.ok(joined.includes('Advance Received'), joined);
    assert.ok(!joined.includes('Amount Received'), `a zero line was printed:\n${joined}`);
    assert.ok(/Balance Due[^\n]*6,000/.test(joined), joined);
  });

  /**
   * The half that protects every invoice already raised: with no advance the
   * document is what it was — one "Amount Received" line and no mention of a
   * proforma.
   */
  test('an invoice with no advance prints what it always did', () => {
    const id = exportInvoice();
    makePayment({ customerId: cust, invoiceId: id, amount: 13500, currency: 'USD' });
    const joined = joinRows(id);
    assert.ok(joined.includes('Amount Received'), joined);
    assert.ok(!joined.includes('Advance Received'), `an advance row appeared from nowhere:\n${joined}`);
  });

  /**
   * Money only adds up within one currency, the rule `receivables.ts` owns —
   * so an advance in another currency is credited to nothing and there is
   * nothing to adjust for.
   */
  test('an advance in another currency is not adjusted for', () => {
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 10000 });
    const id = makeInvoice({ customerId: cust, currency: 'USD', total: 10000, piId: pi });
    db.prepare('UPDATE commercial_invoices SET is_export = 1, subtotal = 10000 WHERE id = ?').run(id);
    addItem(id, { description: '28mm PCO 1810', qty: 1650000, unit: 'per 1000', unit_price: 6, amount: 10000, packs: 300, total_pcs: 1650000 });
    makePayment({ customerId: cust, piId: pi, amount: 3000, currency: 'INR' });
    const joined = joinRows(id);
    assert.ok(!joined.includes('Advance Received'), `an INR advance was credited to a USD invoice:\n${joined}`);
  });

  /**
   * The payment rows close the table and carry nothing but their own figure.
   *
   * `itemsTable` puts the column totals on the row marked `sums`, and inserting
   * a row between the grand total and the balance is exactly the change that
   * would slide them down onto it — the boxes shipped have nothing to do with
   * the advance banked. The commercial invoice happens to sum no column today,
   * so this asserts the shape rather than a figure: the money rows sit after
   * the total, in order, each holding one value.
   */
  test('the payment rows close the table and carry no column totals', () => {
    const rows = itemsTableRows(billedFromProforma(10000, 3000, 2000));
    const at = (label: string) => rows.findIndex((r) => r.some((c) => c.startsWith(label)));
    const total = Math.max(at('AMOUNT IN'), at('GRAND TOTAL'));
    assert.ok(total >= 0, 'no grand total row');
    const after = rows.slice(total + 1);
    const shown = after.map((r) => r.join(' | ')).join('\n');
    assert.equal(after.length, 3, `unexpected rows after the total:\n${shown}`);
    assert.match(after[0][0], /^Advance Received \(/, shown);
    assert.equal(after[1][0], 'Amount Received', shown);
    assert.equal(after[2][0], 'Balance Due', shown);
    // Each is a label and one figure — nothing in the columns between them.
    for (const r of after) assert.equal(r.length, 2, `${r.join(' | ')} carried extra cells`);
  });
});

/**
 * The commercial invoice prints no TERMS & CONDITIONS block.
 *
 * Removed 2026-09-08: those clauses are the terms of the *offer*, which the
 * quotation and the proforma print, and Aglo's own AP/EX-101 sample carries
 * no such block — its footer is the origin certificate, Incoterms and ARN.
 * Two ways it could come back without anyone noticing, so both are asserted:
 * from the document's own remarks, and from the company's default terms.
 */
describe('the invoice prints no terms block', () => {
  const bothSources = () => {
    db.prepare("UPDATE companies SET default_terms = ? WHERE id = 1")
      .run('1. Prices are ex-works. 2. Subject to Kolkata jurisdiction.');
    const id = exportInvoice();
    db.prepare("UPDATE commercial_invoices SET remarks = ? WHERE id = ?")
      .run('Quantity Tolerance: 10% in value and quantity.', id);
    return id;
  };

  test('neither the document remarks nor the company defaults reach it', () => {
    const joined = JSON.stringify(buildInvoicePdf(bothSources()).content);
    assert.ok(!joined.includes('TERMS & CONDITIONS'), 'the terms heading is back');
    assert.ok(!joined.includes('Quantity Tolerance'), "the document's own remarks printed");
    assert.ok(!joined.includes('Kolkata jurisdiction'), "the company's default terms printed");
  });

  /** What the footer keeps: the AP/EX-101 sample's own three facts. */
  test('the certifications below it are untouched', () => {
    const joined = JSON.stringify(buildInvoicePdf(bothSources()).content);
    assert.ok(joined.includes('is of Indian Origin'), 'the origin certificate went with it');
    assert.ok(joined.includes('Incoterms'), 'the Incoterms line went with it');
  });

  /** The proforma still carries them — it is the document that made the offer. */
  test('but the proforma still does', () => {
    db.prepare("UPDATE companies SET default_terms = 'Subject to Kolkata jurisdiction.' WHERE id = 1").run();
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 1000 });
    db.prepare(
      `INSERT INTO pi_items (pi_id, description, qty, unit, unit_price, amount, total_pcs, sort_order)
       VALUES (?, 'Cap', 100, 'per 1000', 10, 1000, 100000, 0)`
    ).run(pi);
    const joined = JSON.stringify(buildProformaPdf(pi).content);
    assert.ok(joined.includes('TERMS & CONDITIONS'), 'the proforma lost its terms too');
  });
});

/**
 * A blank notify party is not printed (2026-09-17, the client with the page in
 * front of them: *"Do not print notify if they are empty"*). The consignee
 * takes the width the missing party leaves; both stated prints as it always did.
 */
describe('the notify cells on an export invoice', () => {
  const grid = (notify1: string, notify2: string) => {
    const cust = makeCustomer();
    const id = makeInvoice({ customerId: cust, currency: 'USD', total: 100 });
    db.prepare('UPDATE commercial_invoices SET is_export = 1, consignee = ?, notify_party = ?, notify_party_2 = ? WHERE id = ?')
      .run('Africa Industrias LDA', notify1, notify2, id);
    addItem(id, { description: 'Preform', qty: 1, unit: 'unit', unit_price: 100, amount: 100 });
    const content = buildInvoicePdf(id).content as Node[];
    const joined = JSON.stringify(content);
    // The customs grid is the first table; its top-left cell is the exporter's.
    const grid = content.find((n) => n && n.table && JSON.stringify(n).includes('EXPORTER / BENEFICIARY'))!;
    const topLeft = JSON.stringify(grid.table.body[0][0]);
    // Labels print uppercased (`lv`).
    return { n1: joined.includes('NOTIFY 1'), n2: joined.includes('NOTIFY 2'), rows: grid.table.body.length, consigneeInExporterCell: topLeft.includes('CONSIGNEE') && topLeft.includes('Africa Industrias LDA') };
  };
  test('neither stated: no notify cell, and the consignee joins the exporter cell in place of its own row', () => {
    const g = grid('', '');
    assert.equal(g.n1, false); assert.equal(g.n2, false);
    assert.equal(g.consigneeInExporterCell, true);
    assert.equal(g.rows, grid('Global Freight, Hamburg', '').rows - 1);
  });
  test('one stated: that one alone', () => {
    const g = grid('Global Freight, Hamburg', '');
    assert.equal(g.n1, true); assert.equal(g.n2, false);
    const h = grid('', 'Nordbank, Mauritius');
    assert.equal(h.n1, false); assert.equal(h.n2, true);
  });
  test('both stated: both, as before, with the consignee on its own row', () => {
    const g = grid('Global Freight, Hamburg', 'Nordbank, Mauritius');
    assert.equal(g.n1, true); assert.equal(g.n2, true);
    assert.equal(g.consigneeInExporterCell, false);
  });
});

/**
 * Quantity in pieces and the rate per 1000, the proforma's own words
 * (2026-09-17, the client with the two side by side: *"Some error in
 * Quantity. Rate format is also different from PI"*). A line entered as
 * `342 per 1000` with no packing figure had printed *342 per 1000* — a
 * figure a buyer reads as 342 pieces — beside *20.67/1000*, where the
 * proforma had said 3,42,000 and 20.67 under USD/1000 Pcs.
 */
describe('the invoice states pieces and a per-1000 rate, as the proforma does', () => {
  test('a per-1000 line with no packing figure prints its pieces and the derived rate', () => {
    const id = makeInvoice({ customerId: cust, currency: 'USD', total: 7069.14 });
    addItem(id, { description: '29/21 CTC Preforms', qty: 342, unit: 'per 1000', unit_price: 20.67, amount: 7069.14, packs: 114 });
    const rows = itemsTableRows(id).map((r) => r.join(' | ')).join('\n');
    assert.match(rows, /USD\/1000 Pcs/, 'the rate column is not labelled as the proforma labels it');
    assert.match(rows, /3,42,000 Pcs \| 20\.67/, rows);
    assert.doesNotMatch(rows, /342 per 1000/, 'the billing quantity leaked onto the page');
  });
  test('a weight-billed line still states its kilos and its own price', () => {
    const id = makeInvoice({ customerId: cust, currency: 'USD', total: 1200 });
    addItem(id, { description: 'Regrind', qty: 600, unit: 'kg', unit_price: 2, amount: 1200 });
    const rows = itemsTableRows(id).map((r) => r.join(' | ')).join('\n');
    assert.match(rows, /Price USD/);
    // `2.00`, not `2`: a rate carries two decimals whatever the figure is
    // (2026-09-24), so a column of them lines up on the decimal point.
    assert.match(rows, /600 kg \| 2\.00 \/kg/, rows);
  });
});

/**
 * The delivery basis on the band and in the footer (2026-10-16, the client:
 * *"FOB – still taking destination port name (linked with port of discharge),
 * it should not take"*). `incoBasis` owns the rule; these assert that this
 * builder asks it, in **both** of the places that were composing it by hand.
 */
describe('the delivery basis on the commercial invoice', () => {
  const withBasis = (inco: string, loading: string, discharge: string): string[] => {
    const id = exportInvoice();
    db.prepare('UPDATE commercial_invoices SET inco_terms = ?, port_of_loading = ?, port_of_discharge = ? WHERE id = ?')
      .run(inco, loading, discharge, id);
    return JSON.stringify(buildInvoicePdf(id).content).split('"');
  };

  test('FOB names the port of shipment, on the band and in the footer', () => {
    const parts = withBasis('FOB', 'Nhava Sheva Port', 'Nacala, Mozambique');
    assert.ok(parts.includes('AMOUNT IN FOB NHAVA SHEVA PORT'), 'the band does not name the loading port');
    assert.ok(parts.includes('Incoterms® 2020: FOB NHAVA SHEVA PORT'), 'the footer does not either');
    assert.ok(!parts.some((t) => /FOB.*NACALA/.test(t)), 'the destination is still on an FOB document');
  });

  test('a basis that already names a place keeps it, on both', () => {
    const parts = withBasis('FOB Kolkata Port', 'Kolkata Port', 'Howrah');
    assert.ok(parts.includes('AMOUNT IN FOB Kolkata Port'));
    assert.ok(parts.includes('Incoterms® 2020: FOB Kolkata Port'));
    assert.ok(!parts.some((t) => /HOWRAH/.test(t)), 'the destination is still being appended');
  });

  test('and CIF still takes the destination, that being the port it names', () => {
    const parts = withBasis('CIF', 'Nhava Sheva Port', 'Nacala, Mozambique');
    assert.ok(parts.includes('AMOUNT IN CIF NACALA'));
    assert.ok(parts.includes('Incoterms® 2020: CIF NACALA'));
  });
});

/*
 * The proforma and the buyer's PO, typed where the chain cannot answer
 * (2026-12-30). Most of these are about what must **not** move: that cell has
 * printed the linked proforma since the document was written, and every
 * invoice on file states neither reference, so blank has to read exactly as
 * it read before the columns existed.
 */
describe('an invoice states which proforma and PO it is against', () => {
  /** The value of the boxed grid's `lv(label, value)` cell, or undefined. */
  function gridCell(doc: unknown, label: string): string | undefined {
    let found: string | undefined;
    const walk = (n: any) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      const st = n.stack;
      if (Array.isArray(st) && st.length === 2
        && typeof st[0]?.text === 'string' && st[0].text === label.toUpperCase()
        && typeof st[1]?.text === 'string') found = st[1].text;
      Object.values(n).forEach(walk);
    };
    walk(doc);
    return found;
  }

  /** An invoice with a proforma behind it, that proforma carrying a buyer PO. */
  function linked(o: { piRef?: string; poRef?: string; piPo?: boolean } = {}) {
    const pi = makeProforma({ customerId: cust, currency: 'USD', total: 100, date: '2026-11-02' });
    if (o.piPo !== false) {
      db.prepare("UPDATE proforma_invoices SET po_number = 'PO-8842', po_date = '2026-10-30' WHERE id = ?").run(pi);
    }
    const inv = makeInvoice({ customerId: cust, currency: 'USD', total: 100, piId: pi });
    db.prepare('UPDATE commercial_invoices SET is_export = 1, pi_ref = ?, po_ref = ? WHERE id = ?')
      .run(o.piRef ?? '', o.poRef ?? '', inv);
    addItem(inv, { description: 'Preform A', qty: 100, unit: 'per 1000', unit_price: 1, amount: 100, total_pcs: 100000 });
    const piNumber = String((db.prepare('SELECT number FROM proforma_invoices WHERE id = ?').get(pi) as any).number);
    return { inv, pi, piNumber };
  }

  const buyerCell = (inv: number) => gridCell(buildInvoicePdf(inv), "Buyer's Order No. and Date");

  test('stating neither prints what the document always printed', () => {
    const { inv, piNumber } = linked();
    assert.equal(buyerCell(inv), `P.I. NO: ${piNumber} DATED 02-11-2026\nBUYER PO: PO-8842 DATED 30-10-2026`);
  });

  test('a proforma with no buyer PO prints the P.I. line alone', () => {
    const { inv, piNumber } = linked({ piPo: false });
    assert.equal(buyerCell(inv), `P.I. NO: ${piNumber} DATED 02-11-2026`);
  });

  /*
   * The gap this was asked for: no `pi_id`, so the cell had nothing to say and
   * no box anywhere to say it in. That is the imported backlog and any invoice
   * raised outside the chain.
   */
  test('an invoice with no proforma behind it still prints an em-dash', () => {
    const inv = makeInvoice({ customerId: cust, currency: 'USD', total: 100 });
    addItem(inv, { description: 'Preform A', qty: 100, unit: 'per 1000', unit_price: 1, amount: 100, total_pcs: 100000 });
    assert.equal(buyerCell(inv), '—');
  });

  test('and typing the two references is how it says so', () => {
    const inv = makeInvoice({ customerId: cust, currency: 'USD', total: 100 });
    db.prepare("UPDATE commercial_invoices SET pi_ref = 'AGLO/PI/25-26/150', po_ref = 'TOFY/PO/441' WHERE id = ?").run(inv);
    addItem(inv, { description: 'Preform A', qty: 100, unit: 'per 1000', unit_price: 1, amount: 100, total_pcs: 100000 });
    assert.equal(buyerCell(inv), 'P.I. NO: AGLO/PI/25-26/150\nBUYER PO: TOFY/PO/441');
  });

  test('a typed reference beats the linked proforma', () => {
    const { inv, piNumber } = linked({ piRef: 'AGLO/PI/25-26/150', poRef: 'TOFY/PO/441' });
    const cell = buyerCell(inv) ?? '';
    assert.equal(cell, 'P.I. NO: AGLO/PI/25-26/150\nBUYER PO: TOFY/PO/441');
    assert.ok(!cell.includes(piNumber), 'the linked proforma is still named beside the typed reference');
    assert.ok(!cell.includes('PO-8842'));
  });

  /*
   * Each falls back on its own: typing one must not take the other's derived
   * answer off the page.
   */
  test('one typed and one blank leaves the other deriving', () => {
    const { inv, piNumber } = linked({ poRef: 'TOFY/PO/441' });
    assert.equal(buyerCell(inv), `P.I. NO: ${piNumber} DATED 02-11-2026\nBUYER PO: TOFY/PO/441`);
    const b = linked({ piRef: 'AGLO/PI/25-26/150' });
    assert.equal(buyerCell(b.inv), 'P.I. NO: AGLO/PI/25-26/150\nBUYER PO: PO-8842 DATED 30-10-2026');
  });

  /*
   * No date clause on a typed reference: the derived date belongs to the
   * document the link names, and printing it beside a reference somebody typed
   * would date the wrong one. The box is free text, so a desk wanting the date
   * types it into the reference.
   */
  test('a typed reference carries no DATED clause of its own', () => {
    const { inv } = linked({ piRef: 'AGLO/PI/25-26/150', poRef: 'TOFY/PO/441' });
    assert.ok(!(buyerCell(inv) ?? '').includes('DATED'));
  });

  test('whitespace is not a reference', () => {
    const { inv, piNumber } = linked({ piRef: '   ', poRef: '  ' });
    assert.equal(buyerCell(inv), `P.I. NO: ${piNumber} DATED 02-11-2026\nBUYER PO: PO-8842 DATED 30-10-2026`);
  });

  /*
   * `invoice-with-packing` puts both documents in one file, so the packing
   * list's own P.I. clause has to read the same rule — or one file would name
   * two different proformas on two pages.
   */
  test('the packing list names the same proforma the invoice does', () => {
    const { inv } = linked({ piRef: 'AGLO/PI/25-26/150' });
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id)
       VALUES (?, '2026-12-30', ?, ?, 1) RETURNING id`
    ).get(`PL/26-27/9${inv}`, inv, cust) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packages, sort_order)
                VALUES (?, 'Preform A', 100, 'per 1000', '10 CTN', 0)`).run(pl);
    const cell = gridCell(buildPackingListPdf(pl), 'Invoice Reference') ?? '';
    assert.ok(cell.includes('P.I. NO: AGLO/PI/25-26/150'), cell);
  });

  test('and a list whose invoice states none derives it as it always did', () => {
    const { inv, piNumber } = linked();
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id)
       VALUES (?, '2026-12-30', ?, ?, 1) RETURNING id`
    ).get(`PL/26-27/7${inv}`, inv, cust) as { id: number }).id);
    db.prepare(`INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packages, sort_order)
                VALUES (?, 'Preform A', 100, 'per 1000', '10 CTN', 0)`).run(pl);
    const cell = gridCell(buildPackingListPdf(pl), 'Invoice Reference') ?? '';
    assert.ok(cell.includes(`P.I. NO: ${piNumber} DATED 02-11-2026`), cell);
  });
});
