import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import {
  isContainerWise, holdsLine, packedQuantity, billedOn, packedLimitError, packedRowsByList, billedLinesOf, unitWord,
  type BilledLine, type PackedSet,
} from '../src/services/packing.js';
import { makeCustomer, makeInvoice } from './helpers/factory.js';

/**
 * How much of each line is in which container.
 *
 * An invoice had exactly one packing list until 2026-12-01, when the client
 * asked for one per container — and chose, of the two shapes offered, that
 * each list carries **only what is in that container** at its own packed
 * quantity. These cover the two halves of the rule that makes that work: what
 * silence means, and the ceiling the containers add up to.
 *
 * Most of them are about what must **not** happen. A guard that fires wrongly
 * here makes a packing list unsavable, and every list on file states nothing
 * at all.
 */

const line = (o: Partial<BilledLine> = {}): BilledLine =>
  ({ description: 'Preform', qty: 100, unit: 'per 1000', total_pcs: 100000, is_charge: 0, ...o });

describe('a list states nothing, or it states a container', () => {
  test('no row stating a quantity is not container-wise — every list on file', () => {
    assert.equal(isContainerWise([{ packed_qty: null }, { packed_qty: null }]), false);
    assert.equal(isContainerWise([]), false);
  });

  test('one stated figure anywhere makes it a container’s own list', () => {
    assert.equal(isContainerWise([{ packed_qty: null }, { packed_qty: 40000 }]), true);
  });

  /*
   * Read per **row** instead, a blank could not tell *nothing in this
   * container* from *nobody has filled this in yet* — and the second reading
   * is what every list raised before the column existed is.
   */
  test('a stated zero is a statement, not silence', () => {
    assert.equal(isContainerWise([{ packed_qty: 0 }]), true);
  });

  /*
   * ...and it is a statement that this container holds **none** of the line,
   * so the line is not on its paper. The two readings are separate because a
   * container added and not yet filled in starts at 0 on every line: read as
   * silence it would claim the whole shipment, and read as a holding it would
   * print every line at nought.
   */
  test('but a stated zero holds none of the line', () => {
    assert.equal(holdsLine({ packed_qty: 0 }), false);
    assert.equal(holdsLine({ packed_qty: null }), false);
    assert.equal(holdsLine({ packed_qty: 40000 }), true);
  });
});

describe('the stated figure lands in the field the Quantity column reads', () => {
  test('a piece basis states pieces, so it becomes the piece count', () => {
    const q = packedQuantity({ qty: 100, unit: 'per 1000', packed_qty: 40000 }, line());
    assert.equal(q.total_pcs, 40000);
    assert.equal(q.unit, 'per 1000');
  });

  test('a weight basis states kilos, so it becomes the quantity and no pieces', () => {
    const q = packedQuantity({ qty: 5, unit: 'kg', packed_qty: 2 }, line({ unit: 'kg', total_pcs: null, qty: 5 }));
    assert.equal(q.qty, 2);
    assert.equal(q.total_pcs, null);
  });

  /*
   * `box` is deliberately not a piece basis by the unit alone (its divisor is
   * the line's own pack size), so a box line's Quantity column prints boxes
   * and the figure is boxes.
   */
  test('a box basis states boxes', () => {
    const q = packedQuantity({ qty: 85, unit: 'box', packed_qty: 30 }, line({ unit: 'box' }));
    assert.equal(q.qty, 30);
    assert.equal(q.total_pcs, null);
  });

  test('nothing stated is the invoice line’s own figures, which is what the list has always printed', () => {
    const q = packedQuantity({ qty: 100, unit: 'per 1000', packed_qty: null }, line());
    assert.equal(q.qty, 100);
    assert.equal(q.total_pcs, 100000);
  });

  test('and a list behind an invoice that no longer has that line falls back to nothing', () => {
    const q = packedQuantity({ qty: 100, unit: 'per 1000', packed_qty: null }, undefined);
    assert.equal(q.total_pcs, null);
  });
});

describe('what a line bills, in the unit the containers are stated in', () => {
  test('pieces on a piece basis', () => {
    assert.equal(billedOn(line()), 100000);
  });

  test('a per-1000 line with no packing figure is still its pieces', () => {
    assert.equal(billedOn(line({ total_pcs: null, qty: 137.5 })), 137500);
  });

  test('the billed quantity on a weight basis', () => {
    assert.equal(billedOn(line({ unit: 'kg', total_pcs: null, qty: 2.4 })), 2.4);
  });

  test('a charge line packs nothing, so it has no ceiling', () => {
    assert.equal(billedOn(line({ is_charge: 1 })), null);
  });

  test('and a line stating no quantity at all states no ceiling either', () => {
    assert.equal(billedOn(line({ qty: null, total_pcs: null })), null);
  });

  test('the unit is named as the column prints it', () => {
    assert.equal(unitWord(line()), 'pcs');
    assert.equal(unitWord(line({ unit: 'unit', total_pcs: null, qty: 500 })), 'pcs');
    assert.equal(unitWord(line({ unit: 'kg', total_pcs: null, qty: 2.4 })), 'kg');
  });
});

describe('the containers may not hold more of a line than the invoice bills', () => {
  const lines = [line({ description: '28mm PCO Preform' })];

  /*
   * The case that would have stopped work on the day it shipped. Every list
   * on file states nothing, so counting a list's **fallback** as a claim
   * would refuse the second container until somebody had filled the first
   * one in — the trap this codebase has built exactly once.
   */
  test('a list that states nothing claims nothing', () => {
    const sets: PackedSet[] = [{ rows: [null] }, { rows: [40000] }];
    assert.equal(packedLimitError(lines, sets), null);
  });

  test('short is the ordinary state of a shipment somebody is part way through', () => {
    assert.equal(packedLimitError(lines, [{ rows: [40000] }, { rows: [50000] }]), null);
  });

  test('exactly what is billed is fine', () => {
    assert.equal(packedLimitError(lines, [{ rows: [60000] }, { rows: [40000] }]), null);
  });

  test('over, across two containers, is refused naming the line and both figures', () => {
    const msg = packedLimitError(lines, [{ rows: [70000] }, { rows: [40000] }]);
    assert.match(String(msg), /28mm PCO Preform/);
    assert.match(String(msg), /1,10,000 pcs/);
    assert.match(String(msg), /1,00,000/);
  });

  test('and one container over on its own is refused the same way', () => {
    assert.match(String(packedLimitError(lines, [{ rows: [100001] }])), /1,00,001/);
  });

  /*
   * **No tolerance**, unlike `despatchLimitError`'s ±10%. That one measures
   * against the order, where a small over-shipment is expected; a packing
   * list describes the goods *this invoice bills*, and stating more of them
   * is a customs discrepancy.
   */
  test('a rupee over is over — the despatch tolerance is deliberately not here', () => {
    assert.ok(packedLimitError(lines, [{ rows: [100001] }]));
    assert.ok(packedLimitError(lines, [{ rows: [105000] }]));
  });

  test('a negative is unarguable whatever the line is', () => {
    assert.match(String(packedLimitError(lines, [{ rows: [-1] }])), /negative/);
    assert.match(String(packedLimitError([line({ is_charge: 1 })], [{ rows: [-5] }])), /negative/);
  });

  test('a charge line is never refused, whatever is stated against it', () => {
    assert.equal(packedLimitError([line({ is_charge: 1, qty: 1, total_pcs: null })], [{ rows: [9999999] }]), null);
  });

  test('nor is a line the invoice states no quantity for', () => {
    assert.equal(packedLimitError([line({ qty: null, total_pcs: null })], [{ rows: [500] }]), null);
  });

  test('a line past the end of the invoice has no counterpart and is passed over', () => {
    assert.equal(packedLimitError(lines, [{ rows: [50000, 99999999] }]), null);
  });

  test('each line is measured on its own', () => {
    const two = [line({ description: 'A' }), line({ description: 'B', total_pcs: 50000 })];
    assert.equal(packedLimitError(two, [{ rows: [100000, 20000] }, { rows: [null, 30000] }]), null);
    assert.match(String(packedLimitError(two, [{ rows: [100000, 20000] }, { rows: [null, 30001] }])), /^B:/);
  });

  test('a weight-billed line is measured in its own unit', () => {
    const kg = [line({ description: 'Resin', unit: 'kg', total_pcs: null, qty: 2.4 })];
    assert.equal(packedLimitError(kg, [{ rows: [1.4] }, { rows: [1] }]), null);
    assert.match(String(packedLimitError(kg, [{ rows: [1.5] }, { rows: [1] }])), /2\.5 kg/);
  });
});

describe('what the lists on file say they hold', () => {
  const cust = makeCustomer();
  const invId = makeInvoice({ customerId: cust, currency: 'USD', total: 1000 });
  db.prepare(
    `INSERT INTO invoice_items (invoice_id, description, qty, unit, unit_price, amount, total_pcs, is_charge, sort_order)
     VALUES (?, 'Preform', 100, 'per 1000', 10, 1000, 100000, 0, 0), (?, 'Cap', 50, 'per 1000', 4, 200, 50000, 0, 1)`
  ).run(invId, invId);
  const mkList = (n: string, packed: (number | null)[]) => {
    const pl = Number((db.prepare(
      `INSERT INTO packing_lists (number, date, invoice_id, customer_id, company_id) VALUES (?, '2026-12-01', ?, ?, 1) RETURNING id`
    ).get(n, invId, cust) as { id: number }).id);
    packed.forEach((v, i) => db.prepare(
      `INSERT INTO packing_list_items (packing_list_id, description, qty, unit, packed_qty, sort_order) VALUES (?, 'x', 1, 'per 1000', ?, ?)`
    ).run(pl, v, i));
    return pl;
  };
  const a = mkList('PL/PK-1', [60000, null]);
  const b = mkList('PL/PK-2', [40000, 50000]);

  test('read back by list, each row at its own invoice position', () => {
    const byList = packedRowsByList(invId);
    assert.deepEqual(byList.get(a), [60000, null]);
    assert.deepEqual(byList.get(b), [40000, 50000]);
  });

  test('and the lines they are measured against', () => {
    assert.deepEqual(billedLinesOf(invId).map((l) => l.description), ['Preform', 'Cap']);
  });

  /*
   * Together: what is on file is exactly at the ceiling, and the standalone
   * form's own call — one list's proposed rows beside the others as filed —
   * is what refuses a figure that would take it over.
   */
  test('the set on file is accepted, and raising one list over the ceiling is not', () => {
    const onFile = [...packedRowsByList(invId).values()].map((rows) => ({ rows }));
    assert.equal(packedLimitError(billedLinesOf(invId), onFile), null);
    const others = [...packedRowsByList(invId).entries()].filter(([id]) => id !== b).map(([, rows]) => ({ rows }));
    assert.equal(packedLimitError(billedLinesOf(invId), [...others, { rows: [40000, 50000] }]), null);
    assert.match(
      String(packedLimitError(billedLinesOf(invId), [...others, { rows: [40001, 50000] }])),
      /Preform/,
    );
  });
});
