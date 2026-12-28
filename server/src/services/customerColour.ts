import { db } from '../db/connection.js';
import { round2 } from './totals.js';

/**
 * A colour as one customer knows it, and what it is made of.
 *
 * Asked 2026-12-28: *"Colour to be defined for customer with detailed
 * composition — each product could have colour, vendor and dosages %."*
 *
 * Before this a colour was a word and nothing else — `color TEXT` on eight
 * tables, mandatory on every goods line of the four selling documents, printed
 * on all four PDFs and on the COA, and resolved everywhere by
 * `COALESCE(NULLIF(oi.color, ''), p.color, '')`. The book knew a line was
 * *Bisleri Blue* and nothing about what Bisleri Blue **is**.
 *
 * **Reference only**, which is the client's own choice and what keeps this
 * small: nothing here feeds `requirementFor`, the shortfall, Raw Material
 * Required or a purchase order. The kilogram figure below is for somebody to
 * read, not for anybody to buy against.
 */

/** The colour header — whose it is, what it is called, the shade it matches. */
export interface CustomerColour {
  id: number;
  customer_id: number;
  name: string;
  shade_ref: string;
  notes: string;
  active: number;
  created_at: string;
}

/** One component of it: a masterbatch, a vendor, a dosage. */
export interface ColourComponent {
  id: number;
  color_id: number;
  /** NULL means **any product** — see `compositionFor`. */
  product_id: number | null;
  product_name: string;
  material_id: number;
  material_name: string;
  material_unit: string;
  supplier_id: number | null;
  supplier_name: string;
  /** Per cent of the piece's total weight. */
  dosage_pct: number;
  notes: string;
  sort_order: number;
  /**
   * `dosage_pct` applied to that product's own weight, in kg per 1000 pieces.
   *
   * **Null, not zero**, where the row names no product or the product carries
   * no weight: "nobody has said" is a different claim from "needs none", the
   * rule every `hasRecipe: false` reader here follows.
   */
  kg_per_1000: number | null;
}

/**
 * Whose rows answered.
 *
 * `product` — this product has components of its own. `any` — it does not, so
 * the colour's general rows answered. `none` — the colour has no composition
 * at all, which is not an empty one. `specOwner`'s own reasoning: "these are
 * the components" and "these are the components **for this product**" are
 * different sentences, and a screen that cannot tell them apart says the wrong
 * one.
 */
export type ColourOwner = 'product' | 'any' | 'none';

export interface ColourComposition {
  colour: CustomerColour | null;
  items: ColourComponent[];
  owner: ColourOwner;
}

/* ------------------------------------------------------------------ */
/* READING                                                             */
/* ------------------------------------------------------------------ */

/**
 * The kilograms of this component per 1000 pieces.
 *
 * `products.weight_grams` is grams a piece, **which is also kilograms per
 * 1000** — the basis the whole catalogue is quoted, priced and recipe'd on. So
 * 2% of a 119 g preform is `0.02 × 119` = 2.38 kg per 1000.
 *
 * Of the piece's **total weight**, the client's own answer and the industry
 * norm — not of the resin it is added to, which would make the piece weigh
 * 121.38 g rather than 119.
 *
 * Null where either figure is missing, never 0.
 */
export function kgPer1000(dosagePct: unknown, weightGrams: unknown): number | null {
  const pct = Number(dosagePct);
  const weight = Number(weightGrams);
  if (!Number.isFinite(pct) || !Number.isFinite(weight)) return null;
  if (weightGrams === null || weightGrams === undefined || weightGrams === '') return null;
  if (weight <= 0) return null;
  return round2((pct / 100) * weight);
}

/**
 * This customer's colour of that name, matched **case-insensitively**.
 *
 * That match is the join between the free-text world the documents live in —
 * where `color` is a mandatory typed box on every goods line — and the defined
 * world here: a line typed *bisleri blue* finds *Bisleri Blue*. Nothing on file
 * is rewritten and nothing is refused for failing to match.
 *
 * A **retired** colour is not matched, so a line still naming one reads as
 * undefined rather than picking up a composition nobody stands behind.
 */
export function colourFor(customerId: number | null | undefined, name: unknown): CustomerColour | null {
  const id = Number(customerId);
  const want = String(name ?? '').trim();
  if (!id || !want) return null;
  const row = db.prepare(
    `SELECT * FROM customer_colors
      WHERE customer_id = ? AND active = 1 AND name = ? COLLATE NOCASE
      ORDER BY id LIMIT 1`
  ).get(id, want) as unknown as CustomerColour | undefined;
  return row ?? null;
}

const itemSql = `
  SELECT ci.*,
         COALESCE(p.name, '') AS product_name,
         p.weight_grams AS weight_grams,
         COALESCE(m.name, '') AS material_name,
         COALESCE(m.unit, '') AS material_unit,
         COALESCE(s.name, '') AS supplier_name
    FROM customer_color_items ci
    LEFT JOIN products p ON p.id = ci.product_id
    LEFT JOIN materials m ON m.id = ci.material_id
    LEFT JOIN suppliers s ON s.id = ci.supplier_id
   WHERE ci.color_id = ?
   ORDER BY ci.sort_order, ci.id`;

/** Every component on a colour, whichever product each names. */
export function componentsOf(colorId: number): ColourComponent[] {
  const rows = db.prepare(itemSql).all(colorId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    color_id: Number(r.color_id),
    product_id: r.product_id === null ? null : Number(r.product_id),
    product_name: String(r.product_name ?? ''),
    material_id: Number(r.material_id),
    material_name: String(r.material_name ?? ''),
    material_unit: String(r.material_unit ?? ''),
    supplier_id: r.supplier_id === null ? null : Number(r.supplier_id),
    supplier_name: String(r.supplier_name ?? ''),
    dosage_pct: Number(r.dosage_pct) || 0,
    notes: String(r.notes ?? ''),
    sort_order: Number(r.sort_order) || 0,
    kg_per_1000: kgPer1000(r.dosage_pct, r.weight_grams),
  }));
}

/**
 * What this customer's colour is made of **for this product**.
 *
 * `paramsFor`'s own rule read one level down (`services/qc.ts`): the rows
 * naming this product, else the rows naming no product. A component naming a
 * product is that product's; one naming none applies wherever the colour is
 * used, so a customer with one blue across twenty products writes one row
 * rather than twenty.
 *
 * **Never merged.** Two tiers merged into one list is a composition nobody can
 * read off the screen that wrote it, and the dosage of a general row is wrong
 * for exactly the product somebody bothered to state a row for.
 *
 * A colour with no rows at all reports `owner: 'none'` rather than an empty
 * composition, which would read as *needs nothing*.
 */
export function compositionFor(
  customerId: number | null | undefined,
  name: unknown,
  productId?: number | null,
): ColourComposition {
  const colour = colourFor(customerId, name);
  if (!colour) return { colour: null, items: [], owner: 'none' };
  const all = componentsOf(colour.id);
  const pid = Number(productId) || 0;
  if (pid) {
    const own = all.filter((i) => i.product_id === pid);
    if (own.length) return { colour, items: own, owner: 'product' };
  }
  const general = all.filter((i) => i.product_id === null);
  if (general.length) return { colour, items: general, owner: 'any' };
  return { colour, items: [], owner: 'none' };
}

/* ------------------------------------------------------------------ */
/* THE GUARDS                                                          */
/* ------------------------------------------------------------------ */

/**
 * Whether this colour may be saved — the sentence to refuse with, or null.
 *
 * The house shape (`lockError`, `qcBlockError`, `despatchLimitError`, …): a
 * function returning the refusal, so the rule is testable without the HTTP
 * harness this codebase does not have and a screen can explain it rather than
 * keep a copy.
 */
export function colourError(
  body: { customer_id?: unknown; name?: unknown },
  exceptId?: number,
): string | null {
  const customerId = Number(body.customer_id) || 0;
  if (!customerId) return 'A colour belongs to a customer — name one.';
  const customer = db.prepare('SELECT name FROM customers WHERE id = ?').get(customerId) as
    | { name: string } | undefined;
  if (!customer) return 'That customer no longer exists.';

  const name = String(body.name ?? '').trim();
  if (!name) return 'The colour needs a name.';

  /*
   * **No second colour of that name for that customer**, refused by name with
   * its id so the answer is to open the one that exists — `duplicateLotError`'s
   * rule. Case-insensitive, because that is how `colourFor` matches it: two
   * rows differing only in case would make "which composition does this line
   * read" unanswerable.
   *
   * A retired row counts. Reusing the name of one somebody deliberately
   * retired would make the register read as two of the same thing, and the
   * answer is to put that one back rather than to write a twin beside it.
   */
  const clash = db.prepare(
    `SELECT id, name, active FROM customer_colors
      WHERE customer_id = ? AND name = ? COLLATE NOCASE AND id <> ?
      ORDER BY id LIMIT 1`
  ).get(customerId, name, exceptId ?? 0) as { id: number; name: string; active: number } | undefined;
  if (clash) {
    const retired = Number(clash.active) ? '' : ' (retired)';
    return `${customer.name} already has a colour called ${clash.name}${retired} — open that one rather than adding a second.`;
  }
  return null;
}

/**
 * Whether one component may be saved, read against the whole set it is part of.
 *
 * Takes the set because the duplicate rule is about the set: a row is only
 * wrong relative to its neighbours, and checking one against the database
 * would miss two bad rows arriving in the same save.
 */
export function colourItemError(
  row: Record<string, unknown>,
  rows: Record<string, unknown>[],
  index: number,
): string | null {
  const where = `Line ${index + 1}`;

  const materialId = Number(row.material_id) || 0;
  if (!materialId) return `${where}: name the masterbatch.`;
  const material = db.prepare('SELECT name FROM materials WHERE id = ?').get(materialId) as
    | { name: string } | undefined;
  if (!material) return `${where}: that material no longer exists.`;

  const productId = Number(row.product_id) || 0;
  if (productId && !db.prepare('SELECT id FROM products WHERE id = ?').get(productId)) {
    return `${where}: that product no longer exists.`;
  }

  const supplierId = Number(row.supplier_id) || 0;
  if (supplierId && !db.prepare('SELECT id FROM suppliers WHERE id = ?').get(supplierId)) {
    return `${where}: that vendor no longer exists.`;
  }

  /*
   * A dosage of nothing is not a component: a row saying *add this masterbatch
   * at 0%* states a material and then withdraws it, which is the kind of row
   * somebody reads as a composition and acts on. Above 100% is nonsense on a
   * percentage of the piece's own weight.
   */
  const pct = Number(row.dosage_pct);
  if (!Number.isFinite(pct) || pct <= 0) return `${where}: the dosage must be above zero.`;
  if (pct > 100) return `${where}: the dosage cannot be above 100% of the piece's weight.`;

  /*
   * **The same product and the same material twice is refused, not merged.**
   * `despatchBatchError`'s rule: a quiet merge hides a double entry somebody
   * meant to correct, and here it would silently halve or double a dosage
   * depending on which of the two the reader believed.
   */
  const twin = rows.findIndex(
    (r, i) => i < index
      && (Number(r.product_id) || 0) === productId
      && (Number(r.material_id) || 0) === materialId,
  );
  if (twin >= 0) {
    const which = productId ? 'that product' : 'any product';
    return `${where}: ${material.name} is already on line ${twin + 1} for ${which} — put the whole dosage on one line.`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* THE REGISTER                                                        */
/* ------------------------------------------------------------------ */

export interface ColourRow extends CustomerColour {
  customer_name: string;
  /** How many components it carries, whichever product each names. */
  components: number;
  /** How many distinct products have components of their own. */
  products: number;
  /** Whether it carries a row applying to every product. */
  any_product: number;
}

/**
 * One row per colour, with the two counts that say whether it is finished.
 *
 * Counted as subqueries rather than a join with a GROUP BY, so a colour with
 * no components still appears — which is the row somebody most needs to see,
 * a name with nothing behind it.
 */
export const colourListSql = `
  SELECT c.*, cu.name AS customer_name,
         (SELECT COUNT(*) FROM customer_color_items ci WHERE ci.color_id = c.id) AS components,
         (SELECT COUNT(DISTINCT ci.product_id) FROM customer_color_items ci
           WHERE ci.color_id = c.id AND ci.product_id IS NOT NULL) AS products,
         (SELECT COUNT(*) FROM customer_color_items ci
           WHERE ci.color_id = c.id AND ci.product_id IS NULL) AS any_product
    FROM customer_colors c
    JOIN customers cu ON cu.id = c.customer_id`;
