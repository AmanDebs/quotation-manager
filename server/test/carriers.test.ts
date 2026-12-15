import './helpers/scratch.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CARRIERS, carrierByCode, carrierName, suggestCarrier, trackingFor }
  from '../src/services/carriers.js';

/**
 * The shipping line and where to track it.
 *
 * `services/carriers.ts` has no `db` import, so these need no database at all
 * — the shape `shiftPlan.test.ts` beside it has.
 *
 * Most of what follows is about what must **not** happen, because every way
 * this can be wrong produces a link that *looks* right and answers *not
 * found*, which reads as the app having lost the shipment rather than as a
 * guess: a leasing company's container suggesting a line that is not carrying
 * it, a reference with nobody to look it up with, a pasted `javascript:` href
 * offered as a tracking link.
 */

const ref = (s: string) => trackingFor({ carrier: 'maersk', container_no: s });

describe('the carrier vocabulary', () => {
  test('every line has a reachable tracking page', () => {
    for (const c of CARRIERS) {
      assert.match(c.page, /^https:\/\//, `${c.code} must have an https page`);
      assert.ok(c.name.trim(), `${c.code} must have a name`);
    }
  });

  test('no prefix is claimed by two lines', () => {
    const seen = new Map<string, string>();
    for (const c of CARRIERS) {
      for (const p of c.prefixes) {
        assert.equal(seen.get(p), undefined, `${p} is claimed by ${seen.get(p)} and ${c.code}`);
        seen.set(p, c.code);
      }
    }
  });

  test('a code is matched however it is cased or padded', () => {
    assert.equal(carrierByCode(' MAERSK ')?.code, 'maersk');
    assert.equal(carrierByCode('Maersk')?.name, 'Maersk');
  });

  // The `unitOptions` rule: a line the list does not hold still prints, so a
  // trip naming a forwarder goes on naming it rather than reading blank.
  test('a line the list does not hold prints itself', () => {
    assert.equal(carrierName('Bharat Freight'), 'Bharat Freight');
    assert.equal(carrierName(''), '');
  });
});

describe('what a container number suggests', () => {
  test("a line's own prefix suggests that line", () => {
    assert.equal(suggestCarrier('MSKU0000000'), 'maersk');
    assert.equal(suggestCarrier('cmau0000000'), 'cmacgm');
  });

  /*
   * The case the whole picked-not-derived decision rests on. ISO 6346's owner
   * code names **who owns the box**, not who is carrying it, and on the
   * client's own screen `TCNU` (Triton) and `GESU` (Genstar) are leasing
   * companies whose containers sail with anybody — so a suggestion there would
   * be wrong about half the time.
   */
  test('a leasing company suggests nothing', () => {
    assert.equal(suggestCarrier('TCNU1234567'), '');
    assert.equal(suggestCarrier('GESU1234567'), '');
    assert.equal(suggestCarrier('AKKU1234567'), '');
  });

  test('a number too short to hold an owner code suggests nothing', () => {
    assert.equal(suggestCarrier('MSK'), '');
    assert.equal(suggestCarrier(''), '');
    assert.equal(suggestCarrier('   '), '');
  });
});

describe('where to track a shipment', () => {
  test('nothing recorded links nowhere', () => {
    assert.equal(trackingFor({}), null);
  });

  // A reference is no use without somebody to look it up with: there is
  // nothing to say whose site to open, and guessing from the prefix is the
  // thing this module refuses.
  test('a reference with no line links nowhere', () => {
    assert.equal(trackingFor({ bl_no: '259385658', container_no: 'MSKU0000000' }), null);
  });

  test('a line with a verified deep link carries the reference into it', () => {
    const t = trackingFor({ carrier: 'maersk', bl_no: '259385658' });
    assert.ok(t);
    assert.ok(t.href.endsWith('/259385658'));
    assert.equal(t.label, 'Maersk');
    // Nothing to paste: the link already carries it.
    assert.equal(t.ref, '');
    assert.equal(t.typed, false);
  });

  // The bill of lading covers the consignment where a container is one box of
  // it, and every line here takes either.
  test('the bill of lading is preferred over the container', () => {
    const t = trackingFor({ carrier: 'maersk', bl_no: 'BL123', container_no: 'MSKU0000000' });
    assert.ok(t?.href.endsWith('/BL123'));
  });

  test('a reference is escaped into the link', () => {
    assert.ok(ref('MSKU 000/0000')?.href.endsWith('MSKU%20000%2F0000'));
  });

  /*
   * CMA CGM's numbered URL answers 403 to anything that is not a browser, so
   * that line gets its tracking page and the reference is printed beside it
   * to paste — which is the one thing that makes landing on a page without
   * the number useful rather than a dead end.
   */
  test('a line with no verified deep link states the reference to paste', () => {
    const t = trackingFor({ carrier: 'cmacgm', container_no: 'CMAU0000000' });
    assert.ok(t);
    assert.equal(t.href, 'https://www.cma-cgm.com/ebusiness/tracking');
    assert.equal(t.ref, 'CMAU0000000');
  });

  // Landing on the right carrier's page is most of the journey, and the
  // number is on the paperwork in front of whoever is asking.
  test('a line with no reference at all still links to its page', () => {
    const t = trackingFor({ carrier: 'hapag' });
    assert.ok(t);
    assert.equal(t.href, 'https://www.hapag-lloyd.com/solutions/tracking/');
    assert.equal(t.ref, '');
  });

  /*
   * The rule that makes this usable on their real book: `AP/EX/109` is a
   * forwarder's house bill (*HBL NO. WBS00427*) that no carrier site can look
   * up and `AP/EX/114` is an air waybill — for both, the answer is somebody
   * else's page entirely, and nothing derived will ever produce it.
   */
  test('a pasted link wins over the list', () => {
    const t = trackingFor({
      carrier: 'maersk', bl_no: '259385658',
      tracking_url: 'https://forwarder.example/track?hbl=WBS00427',
    });
    assert.ok(t);
    assert.equal(t.href, 'https://forwarder.example/track?hbl=WBS00427');
    assert.equal(t.typed, true);
    // Still named, so the cell says whose page it is.
    assert.equal(t.label, 'Maersk');
  });

  test('a pasted link with no line is labelled as a link', () => {
    const t = trackingFor({ tracking_url: 'https://forwarder.example/track' });
    assert.equal(t?.label, 'Tracking');
  });

  /*
   * A control that goes nowhere is worse than none, and a `javascript:` href
   * is worse than that — so anything that is not an http(s) address is
   * refused rather than drawn.
   */
  test('a link that is not an http address is refused outright', () => {
    for (const bad of ['javascript:alert(1)', 'maersk.com/tracking', 'data:text/html,x', 'ftp://x/y']) {
      assert.equal(trackingFor({ carrier: 'maersk', tracking_url: bad }), null, bad);
    }
  });
});
