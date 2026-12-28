import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  colourFor, componentsOf, compositionFor, kgPer1000,
  colourError, colourItemError,
} from '../src/services/customerColour.js';
import { makeCustomer } from './helpers/factory.js';

/**
 * A colour as one customer knows it, and what it is made of.
 *
 * Most of these are about what must **not** happen: a composition read for the
 * wrong product, a dosage read as zero where nobody stated one, or two rows of
 * one masterbatch quietly merged.
 */

let seq = 0;

const makeProduct = (weight: number | null = null) => Number(db.prepare(
  "INSERT INTO products (name, unit, weight_grams) VALUES (?, 'per 1000', ?)"
).run(`Product ${++seq}`, weight).lastInsertRowid);

const makeMaterial = (name = `MB ${++seq}`) => Number(db.prepare(
  "INSERT INTO materials (name, category, unit) VALUES (?, 'masterbatch', 'kg')"
).run(name).lastInsertRowid);

const makeSupplier = (name = `Vendor ${++seq}`) => Number(db.prepare(
  'INSERT INTO suppliers (name) VALUES (?)'
).run(name).lastInsertRowid);

const makeColour = (customerId: number, name: string, active = 1) => Number(db.prepare(
  'INSERT INTO customer_colors (customer_id, name, active) VALUES (?, ?, ?)'
).run(customerId, name, active).lastInsertRowid);

function addItem(
  colorId: number, productId: number | null, materialId: number,
  dosage: number, supplierId: number | null = null, sort = 0,
) {
  db.prepare(
    `INSERT INTO customer_color_items
       (color_id, product_id, material_id, supplier_id, dosage_pct, sort_order)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(colorId, productId, materialId, supplierId, dosage, sort);
}

/* ------------------------------------------------------------------ */

describe('whose composition applies', () => {
  test("a product with rows of its own gets them, and they replace the colour's general rows", () => {
    const cust = makeCustomer();
    const mine = makeProduct(119);
    const other = makeProduct(12);
    const blue = makeColour(cust, 'Bisleri Blue');
    const mbBlue = makeMaterial('MB Blue 7042');
    const mbWhite = makeMaterial('MB White 2200');
    addItem(blue, null, mbBlue, 2);           // any product
    addItem(blue, mine, mbBlue, 1.5, null, 1);
    addItem(blue, mine, mbWhite, 0.3, null, 2);

    const theirs = compositionFor(cust, 'Bisleri Blue', mine);
    // Replaced, never merged: two rows, both this product's. A merge gives three.
    assert.equal(theirs.owner, 'product');
    assert.deepEqual(theirs.items.map((i) => i.dosage_pct), [1.5, 0.3]);

    // The product with no rows of its own falls through to the general one.
    const fallback = compositionFor(cust, 'Bisleri Blue', other);
    assert.equal(fallback.owner, 'any');
    assert.deepEqual(fallback.items.map((i) => i.dosage_pct), [2]);
  });

  test('asked about no product at all, the general rows answer', () => {
    const cust = makeCustomer();
    const blue = makeColour(cust, 'Blue');
    addItem(blue, null, makeMaterial(), 2);
    addItem(blue, makeProduct(119), makeMaterial(), 1.5, null, 1);

    const any = compositionFor(cust, 'Blue', null);
    assert.equal(any.owner, 'any');
    assert.equal(any.items.length, 1);
  });

  test('a colour with no rows at all reports none, which is not an empty composition', () => {
    const cust = makeCustomer();
    makeColour(cust, 'Undefined Blue');
    const got = compositionFor(cust, 'Undefined Blue', makeProduct(119));
    assert.equal(got.owner, 'none');
    assert.equal(got.items.length, 0);
    // The colour itself was found — "we know the name and not the recipe" is a
    // different answer from "we have never heard of it".
    assert.ok(got.colour);
  });

  test('a colour whose only rows are another product\'s reports none, not that product\'s', () => {
    const cust = makeCustomer();
    const theirs = makeProduct(119);
    const mine = makeProduct(12);
    const blue = makeColour(cust, 'Blue');
    addItem(blue, theirs, makeMaterial(), 2);

    const got = compositionFor(cust, 'Blue', mine);
    assert.equal(got.owner, 'none');
    assert.equal(got.items.length, 0);
  });

  test('a colour nobody has defined is not found, and is not an error', () => {
    const cust = makeCustomer();
    const got = compositionFor(cust, 'Never Heard Of It', makeProduct(119));
    assert.equal(got.colour, null);
    assert.equal(got.owner, 'none');
  });
});

describe('matching the name', () => {
  test('matched case-insensitively, which is how a document line carries it', () => {
    const cust = makeCustomer();
    makeColour(cust, 'Bisleri Blue');
    assert.ok(colourFor(cust, 'bisleri blue'));
    assert.ok(colourFor(cust, 'BISLERI BLUE'));
    // Padding is the ordinary shape of a typed cell.
    assert.ok(colourFor(cust, '  Bisleri Blue  '));
  });

  test('a retired colour is not matched', () => {
    const cust = makeCustomer();
    makeColour(cust, 'Old Blue', 0);
    assert.equal(colourFor(cust, 'Old Blue'), null);
  });

  test("another customer's colour of the same name is never read", () => {
    const mine = makeCustomer();
    const theirs = makeCustomer();
    const blue = makeColour(theirs, 'Blue');
    addItem(blue, null, makeMaterial(), 2);
    // The whole point of the record: two customers' "Blue" are different things.
    assert.equal(colourFor(mine, 'Blue'), null);
    assert.equal(compositionFor(mine, 'Blue', null).owner, 'none');
  });

  test('a blank name and a missing customer match nothing', () => {
    const cust = makeCustomer();
    makeColour(cust, 'Blue');
    assert.equal(colourFor(cust, ''), null);
    assert.equal(colourFor(cust, '   '), null);
    assert.equal(colourFor(null, 'Blue'), null);
    assert.equal(colourFor(0, 'Blue'), null);
  });
});

describe('what a dosage comes to', () => {
  test('2% of a 119 g preform is 2.38 kg per 1000 pieces', () => {
    // weight_grams is grams a piece, which is also kg per 1000 — so the
    // percentage applies to it directly. A resin-basis reading would give
    // 2.4286 (2% of the resin, the piece then weighing 121.38 g).
    assert.equal(kgPer1000(2, 119), 2.38);
    assert.equal(kgPer1000(1.5, 119), 1.79);   // 1.785, rounded
    assert.equal(kgPer1000(100, 119), 119);
  });

  test('a product with no weight reads null, never zero', () => {
    // "Nobody has said" is a different claim from "needs none" — the rule
    // every `hasRecipe: false` reader here follows. Zero would read as free.
    assert.equal(kgPer1000(2, null), null);
    assert.equal(kgPer1000(2, undefined), null);
    assert.equal(kgPer1000(2, ''), null);
    assert.equal(kgPer1000(2, 0), null);
  });

  test('the figure rides each component, and a weightless product leaves it blank', () => {
    const cust = makeCustomer();
    const heavy = makeProduct(119);
    const unknown = makeProduct(null);
    const blue = makeColour(cust, 'Blue');
    addItem(blue, heavy, makeMaterial(), 2);
    addItem(blue, unknown, makeMaterial(), 2, null, 1);

    assert.equal(compositionFor(cust, 'Blue', heavy).items[0].kg_per_1000, 2.38);
    assert.equal(compositionFor(cust, 'Blue', unknown).items[0].kg_per_1000, null);
  });

  test('a general row names no product, so it has no weight to apply to', () => {
    const cust = makeCustomer();
    const blue = makeColour(cust, 'Blue');
    addItem(blue, null, makeMaterial(), 2);
    // Deliberately null rather than guessed from whichever product is being
    // asked about: the row is a statement about the colour, not about a piece.
    assert.equal(compositionFor(cust, 'Blue', makeProduct(119)).items[0].kg_per_1000, null);
  });
});

describe('the colour itself', () => {
  test('a second colour of the same name for one customer is refused by name', () => {
    const cust = makeCustomer('Bisleri International');
    const id = makeColour(cust, 'Bisleri Blue');
    const bad = colourError({ customer_id: cust, name: 'bisleri blue' });
    assert.ok(bad, 'the same name in another case must be refused');
    assert.match(bad!, /Bisleri International/);
    assert.match(bad!, /Bisleri Blue/);
    // Saving that very colour is not saving a second one.
    assert.equal(colourError({ customer_id: cust, name: 'Bisleri Blue' }, id), null);
  });

  test('a retired colour of that name still blocks, and says it is retired', () => {
    const cust = makeCustomer();
    makeColour(cust, 'Old Blue', 0);
    const bad = colourError({ customer_id: cust, name: 'Old Blue' });
    assert.ok(bad);
    assert.match(bad!, /retired/);
  });

  test('the same name for another customer is fine — that is the whole record', () => {
    const mine = makeCustomer();
    const theirs = makeCustomer();
    makeColour(theirs, 'Blue');
    assert.equal(colourError({ customer_id: mine, name: 'Blue' }), null);
  });

  test('a blank name and a customer that is not there are each refused', () => {
    const cust = makeCustomer();
    assert.match(colourError({ customer_id: cust, name: '   ' })!, /needs a name/);
    assert.match(colourError({ customer_id: 0, name: 'Blue' })!, /belongs to a customer/);
    assert.match(colourError({ customer_id: 99999, name: 'Blue' })!, /no longer exists/);
  });
});

describe('one component', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    product_id: null, material_id: 0, supplier_id: null, dosage_pct: 2, ...over,
  });

  test('a masterbatch is required and must exist', () => {
    assert.match(colourItemError(row(), [row()], 0)!, /name the masterbatch/);
    const bad = colourItemError(row({ material_id: 99999 }), [], 0);
    assert.match(bad!, /no longer exists/);
  });

  test('a product and a vendor are optional, and checked where named', () => {
    const m = makeMaterial();
    // Neither named: the general row, which is the common case.
    assert.equal(colourItemError(row({ material_id: m }), [], 0), null);
    const ok = row({ material_id: m, product_id: makeProduct(119), supplier_id: makeSupplier() });
    assert.equal(colourItemError(ok, [], 0), null);
    assert.match(colourItemError(row({ material_id: m, product_id: 99999 }), [], 0)!, /product no longer exists/);
    assert.match(colourItemError(row({ material_id: m, supplier_id: 99999 }), [], 0)!, /vendor no longer exists/);
  });

  test('a dosage of nothing, a negative one and one above 100 are each refused', () => {
    const m = makeMaterial();
    assert.match(colourItemError(row({ material_id: m, dosage_pct: 0 }), [], 0)!, /above zero/);
    assert.match(colourItemError(row({ material_id: m, dosage_pct: -1 }), [], 0)!, /above zero/);
    assert.match(colourItemError(row({ material_id: m, dosage_pct: '' }), [], 0)!, /above zero/);
    assert.match(colourItemError(row({ material_id: m, dosage_pct: 101 }), [], 0)!, /above 100/);
    // The boundary is a legal dosage, if an unusual one.
    assert.equal(colourItemError(row({ material_id: m, dosage_pct: 100 }), [], 0), null);
  });

  test('the same product and the same masterbatch twice is refused, not merged', () => {
    const m = makeMaterial('MB Blue');
    const p = makeProduct(119);
    const rows = [row({ material_id: m, product_id: p }), row({ material_id: m, product_id: p })];
    assert.equal(colourItemError(rows[0], rows, 0), null);
    const bad = colourItemError(rows[1], rows, 1);
    assert.ok(bad, 'a quiet merge would halve or double the dosage depending on who read it');
    assert.match(bad!, /MB Blue/);
    assert.match(bad!, /line 1/);
  });

  test('two general rows of one masterbatch are refused the same way', () => {
    const m = makeMaterial();
    const rows = [row({ material_id: m }), row({ material_id: m })];
    assert.match(colourItemError(rows[1], rows, 1)!, /any product/);
  });

  test('the same masterbatch on two different products is the ordinary case', () => {
    const m = makeMaterial();
    const rows = [
      row({ material_id: m, product_id: makeProduct(119) }),
      row({ material_id: m, product_id: makeProduct(12) }),
    ];
    assert.equal(colourItemError(rows[1], rows, 1), null);
  });

  test('a general row and a product row of one masterbatch are both allowed', () => {
    // They are the two tiers: the general one is the default and the product
    // one overrides it. Refusing the pair would make the fallback unusable.
    const m = makeMaterial();
    const rows = [row({ material_id: m }), row({ material_id: m, product_id: makeProduct(119) })];
    assert.equal(colourItemError(rows[1], rows, 1), null);
  });

  test('two masterbatches on one product are a composition, not a duplicate', () => {
    const p = makeProduct(119);
    const rows = [
      row({ material_id: makeMaterial(), product_id: p }),
      row({ material_id: makeMaterial(), product_id: p }),
    ];
    assert.equal(colourItemError(rows[1], rows, 1), null);
  });
});

describe('what a component carries', () => {
  test('the material, the vendor and the product come back named', () => {
    const cust = makeCustomer();
    const p = makeProduct(119);
    const m = makeMaterial('MB Blue 7042');
    const s = makeSupplier('Plastiblends');
    const blue = makeColour(cust, 'Blue');
    addItem(blue, p, m, 1.8, s);

    const [item] = componentsOf(blue);
    assert.equal(item.material_name, 'MB Blue 7042');
    assert.equal(item.supplier_name, 'Plastiblends');
    assert.equal(item.material_unit, 'kg');
    assert.ok(item.product_name);
    assert.equal(item.dosage_pct, 1.8);
  });

  test('a row with no vendor reads blank rather than failing to load', () => {
    const cust = makeCustomer();
    const blue = makeColour(cust, 'Blue');
    addItem(blue, null, makeMaterial(), 2);
    const [item] = componentsOf(blue);
    assert.equal(item.supplier_id, null);
    assert.equal(item.supplier_name, '');
    assert.equal(item.product_id, null);
    assert.equal(item.product_name, '');
  });

  test('components come back in the editor\'s own row order', () => {
    const cust = makeCustomer();
    const blue = makeColour(cust, 'Blue');
    const a = makeMaterial('A');
    const b = makeMaterial('B');
    addItem(blue, null, b, 1, null, 1);
    addItem(blue, null, a, 2, null, 0);
    assert.deepEqual(componentsOf(blue).map((i) => i.material_name), ['A', 'B']);
  });
});
