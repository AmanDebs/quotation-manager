import { Router } from 'express';
import { db, transaction } from '../db/connection.js';
import { requirePermission } from '../middleware/auth.js';
import { paramsFor, qcSectionOf, specOwner, specOverrides } from '../services/qc.js';
import { IMPORT_FIELDS, buildImport, decodeUpload, identityKey, type BuildOptions } from '../services/productImport.js';
import { recipeFor } from '../services/recipe.js';
import { NO_RATE_SQL, measuredRates } from '../services/outputRate.js';
import { PRODUCT_TYPES, isProductType, guessProductType } from '../services/productType.js';
import { listBody } from '../services/pagination.js';
import { searchClause } from '../services/search.js';

export const productsRouter = Router();

/**
 * The catalogue is shared, so changing an existing product changes everyone's
 * prices — that is a manager's call. Creating one is not: an employee who meets
 * a new product mid-quotation must not have to wait for someone. Reading is
 * open because every document form needs the picker.
 */

const fields = ['name', 'description', 'hsn_code', 'unit', 'unit_price', 'country_of_origin', 'image', 'color', 'product_type', 'made_here'];

// Absent means made here — the form always sends it, so only an API call with
// nothing to say gets the default, and the default is what every product was.
const madeHere = (v: unknown) => (v == null || v === '' ? 1 : Number(v) ? 1 : 0);
/**
 * Numeric fields — kept separate because blank must persist as NULL, not 0.
 * `weight_grams` belongs here for that reason and for one more: the import's
 * `values()` below picks a row's blank fallback purely by membership in this
 * list, so a numeric column left out of it would be written as `''`.
 */
const packingFields = ['pcs_per_pack', 'qty_20ft', 'qty_40ft', 'weight_grams', 'pcs_per_day'] as const;
const numOrNull = (v: unknown) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

/**
 * The column carries no CHECK — SQLite cannot ALTER one and this vocabulary
 * expects to grow — so the enum is enforced here, in the shape `masters.ts`
 * uses: a sentence naming what is accepted, rather than a constraint failure
 * arriving as a 500.
 */
function typeError(body: Record<string, unknown>): string | null {
  const t = body.product_type;
  if (t === undefined || t === null || t === '') return null;
  return isProductType(t) ? null : `Product type must be one of: ${PRODUCT_TYPES.join(', ')}`;
}

/** Existing catalogue keyed by product identity — how an import spots duplicates. */
function existingByIdentity(): Map<string, number> {
  const rows = db.prepare('SELECT id, name, color, pcs_per_pack FROM products').all() as
    { id: number; name: string; color: string; pcs_per_pack: number | null }[];
  return new Map(rows.map((r) => [identityKey(r), r.id]));
}

function readOptions(body: Record<string, unknown>): BuildOptions {
  return {
    sheet: body.sheet ? String(body.sheet) : undefined,
    headerRow: body.header_row !== undefined && body.header_row !== null ? Number(body.header_row) : undefined,
    mapping: (body.mapping ?? undefined) as BuildOptions['mapping'],
    onDuplicate: body.on_duplicate === 'skip' ? 'skip' : 'update',
  };
}

/** The fields an import can fill, so the client can render the mapping UI. */
productsRouter.get('/import/fields', (_req, res) => {
  res.json(IMPORT_FIELDS.map(({ key, label, required }) => ({ key, label, required: !!required })));
});

/**
 * Dry run: parse the uploaded sheet and report exactly what would happen to
 * every row. Writes nothing — the client shows this for confirmation and then
 * posts the same file and options to /import.
 */
productsRouter.post('/import/preview', requirePermission('product', 'full'), (req, res) => {
  const body = req.body ?? {};
  if (!body.file) return res.status(400).json({ error: 'No file was uploaded' });
  try {
    const buf = decodeUpload(String(body.file));
    if (!buf.length) return res.status(400).json({ error: 'That file appears to be empty' });
    res.json(buildImport(buf, String(body.filename ?? ''), existingByIdentity(), readOptions(body)));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Could not read that file' });
  }
});

/** Apply the import. Re-parses the file so the result matches the preview exactly. */
productsRouter.post('/import', requirePermission('product', 'full'), (req, res) => {
  const body = req.body ?? {};
  if (!body.file) return res.status(400).json({ error: 'No file was uploaded' });

  let result;
  try {
    const buf = decodeUpload(String(body.file));
    result = buildImport(buf, String(body.filename ?? ''), existingByIdentity(), readOptions(body));
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'Could not read that file' });
  }
  if (result.mapping.name === undefined || result.mapping.name < 0) {
    return res.status(400).json({ error: 'Choose which column holds the product name before importing' });
  }
  if (result.summary.create + result.summary.update === 0) {
    return res.status(400).json({ error: 'Nothing to import — every row was skipped' });
  }

  // Columns an import writes: everything except the photo, which a spreadsheet
  // never carries and an update must therefore leave alone.
  const importCols = ['name', 'description', 'hsn_code', 'unit', 'unit_price', 'country_of_origin', 'color', 'product_type', ...packingFields] as const;
  /*
   * The same reasoning as the photo, one step further. A row being *updated*
   * keeps its type, its weight and its output rate when the sheet has no such
   * column: those three are filled in by hand or measured, and a price list —
   * which is what most of these sheets are — would otherwise blank every one of
   * them on the next import. The rate is the sharpest case, no spreadsheet
   * having ever carried one, so `mapped('pcs_per_day')` is false always and an
   * import can only ever leave it alone. Every other column stays
   * unconditional, as it always was: the sheet is the catalogue's own record.
   */
  const mapped = (c: string) => {
    const idx = result.mapping[c as keyof typeof result.mapping];
    return idx !== undefined && idx >= 0;
  };
  const updateCols = importCols.filter((c) =>
    (c !== 'product_type' && c !== 'weight_grams' && c !== 'pcs_per_day') || mapped(c));
  const insert = db.prepare(
    `INSERT INTO products (${importCols.join(', ')}) VALUES (${importCols.map(() => '?').join(', ')})`
  );
  const update = db.prepare(
    `UPDATE products SET ${updateCols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`
  );
  // A numeric column's blank must persist as NULL: '' is stored as TEXT, is not
  // NULL, and sorts above every number, so `weight_grams > 0` would be true of
  // a product that has no weight at all.
  const valuesFor = (cols: readonly string[]) => (p: Record<string, unknown>) =>
    cols.map((c) => p[c] ?? (packingFields.includes(c as never) ? null : '')) as never[];
  const values = valuesFor(importCols);
  const updateValues = valuesFor(updateCols);

  const counts = transaction(() => {
    let created = 0;
    let updated = 0;
    for (const row of result.rows) {
      if (row.action === 'create') {
        insert.run(...values(row.product as unknown as Record<string, unknown>));
        created++;
      } else if (row.action === 'update' && row.existingId !== undefined) {
        update.run(...updateValues(row.product as unknown as Record<string, unknown>), row.existingId);
        updated++;
      }
    }
    return { created, updated };
  });

  res.json({ ...counts, skipped: result.summary.skip, sheet: result.sheet });
});

/**
 * The recipe for one product — what it consumes per 1000 pieces.
 *
 * Read openly (the production screens need it), rewritten manager-only and
 * whole: a recipe is a short list, so delete-and-reinsert inside a transaction
 * is simpler and safer than diffing, and it is how every item list in this
 * codebase is saved.
 */
/**
 * The QC specification for one product: what to measure, and what passes.
 *
 * Read openly and rewritten manager-only and whole, exactly like the recipe
 * above it — a spec is a short list, so delete-and-reinsert in a transaction
 * beats diffing. Editing it does **not** disturb checks already recorded:
 * those carry their own copy of the tolerance they were judged against.
 */
/**
 * The specification for a product, optionally as one customer sees it.
 *
 * `?customer_id=` returns that customer's own list if they have one and the
 * product's default if they do not — and says which, because "these are the
 * tolerances" and "these are *your* tolerances" are different sentences.
 */
productsRouter.get('/:id/qc-params', (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM products WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Product not found' });
  }
  const customerId = numOrNull(req.query.customer_id);
  res.json({
    items: paramsFor(id, customerId),
    owner: specOwner(id, customerId),
    customer_id: customerId,
    // Who else has written their own list for this product, so the editor can
    // offer a copy of one — and offer only the buyers who have something to
    // copy, rather than the whole customer book.
    overrides: specOverrides(id),
  });
});

productsRouter.put('/:id/qc-params', requirePermission('qc', 'full'), (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM products WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Product not found' });
  }
  const rows = Array.isArray(req.body?.items) ? (req.body.items as Record<string, unknown>[]) : [];
  // A row with no name is an empty line in the editor, not an error.
  const lines = rows.filter((r) => String(r.name ?? '').trim());
  for (const line of lines) {
    const kind = String(line.kind ?? 'numeric');
    if (kind !== 'numeric' && kind !== 'boolean') {
      return res.status(400).json({ error: 'A check is either a measurement or a pass/fail' });
    }
    const min = numOrNull(line.min_value);
    const max = numOrNull(line.max_value);
    // Caught here rather than left to produce a spec nothing can ever satisfy.
    if (kind === 'numeric' && min !== null && max !== null && min > max) {
      return res.status(400).json({ error: `${String(line.name)}: the minimum is above the maximum` });
    }
  }

  /*
   * Written into whichever list was named, so saving a customer's spec never
   * disturbs the default and vice versa. Sending an empty list for a customer
   * therefore *removes* their override and puts them back on the default —
   * which is the only way to undo one, and the reason the write below is
   * scoped the same way whichever rows it touches.
   */
  const customerId = numOrNull(req.body?.customer_id);
  if (customerId && !db.prepare('SELECT id FROM customers WHERE id = ?').get(customerId)) {
    return res.status(400).json({ error: 'That customer no longer exists' });
  }
  transaction(() => {
    /*
     * **A characteristic that survives an edit keeps its id**, which is what
     * keeps every reading already taken against it linked to it (2026-11-15,
     * the client on a correction page drawing each of their characteristics
     * twice: *"make it better and user friendly"*).
     *
     * This list used to be deleted and reinserted whole, the shape every
     * item table here uses — and `qc_results.param_id` is `ON DELETE SET
     * NULL`, so **adding one characteristic orphaned every reading on file
     * for that product**. Measured before the fix: a three-characteristic
     * spec with one inspection against it, given a fourth characteristic,
     * came back with all three results reading `param_id: null` and the
     * whole list renumbered. Nothing printed changes — the name, the
     * section and the tolerance are copied onto the result, which is what
     * the schema's own note means by *nothing depends on it still pointing
     * somewhere* — but the correction page reads an unlinked result as a
     * check nobody specified, so it drew the specification's own rows empty
     * beside the readings as custom ones.
     *
     * Matched on **the id the editor already sends back** (`QcSpecModal`
     * round-trips what it loaded), scoped to the rows this save is allowed
     * to touch — so an id from another product, from the other list, or one
     * somebody invented is read as a new row rather than trusted, the rule
     * a stored vocabulary follows here. *Copy from* strips ids deliberately,
     * so a copied list is new rows, which is what it is.
     */
    const live = db.prepare(
      customerId
        ? 'SELECT id FROM product_qc_params WHERE product_id = ? AND customer_id = ?'
        : 'SELECT id FROM product_qc_params WHERE product_id = ? AND customer_id IS NULL'
    ).all(...(customerId ? [id, customerId] : [id]) as never[]) as { id: number }[];
    const mine = new Set(live.map((p) => Number(p.id)));

    const kept = new Set<number>();
    const cols = lines.map((r) => {
      const kind = String(r.kind ?? 'numeric');
      return [
        String(r.name).trim(), kind,
        // A value this build does not know is read as **no section** rather
        // than stored — the rule a stored vocabulary follows here, so a
        // renamed block cannot put a characteristic somewhere nothing draws.
        qcSectionOf(r.section),
        // Observed as a min and a max across the batch. Meaningless on a
        // pass/fail check, so it is not stored on one.
        kind === 'boolean' ? 0 : (r.ranged ? 1 : 0),
        String(r.unit ?? ''),
        // A pass/fail check has no tolerance to hold.
        kind === 'boolean' ? null : numOrNull(r.min_value),
        kind === 'boolean' ? null : numOrNull(r.max_value),
        String(r.notes ?? ''),
      ] as const;
    });

    const upd = db.prepare(
      `UPDATE product_qc_params
          SET name = ?, kind = ?, section = ?, ranged = ?, unit = ?,
              min_value = ?, max_value = ?, notes = ?, sort_order = ?
        WHERE id = ?`
    );
    const ins = db.prepare(
      `INSERT INTO product_qc_params (product_id, customer_id, name, kind, section, ranged, unit, min_value, max_value, notes, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    lines.forEach((r, i) => {
      const existing = Number(r.id);
      if (existing > 0 && mine.has(existing) && !kept.has(existing)) {
        kept.add(existing);
        upd.run(...cols[i], i, existing);
        return;
      }
      ins.run(id, customerId, ...cols[i], i);
    });
    /*
     * Only what this save left out, so a row nobody named goes and takes its
     * readings' link with it — which is right: that characteristic is no
     * longer on the specification, and the readings print as what they were,
     * their own name and tolerance having been copied onto them.
     */
    for (const p of live) {
      if (!kept.has(Number(p.id))) {
        db.prepare('DELETE FROM product_qc_params WHERE id = ?').run(Number(p.id));
      }
    }
  });
  res.json({ items: paramsFor(id, customerId), owner: specOwner(id, customerId), customer_id: customerId });
});

productsRouter.get('/:id/materials', (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM products WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Product not found' });
  }
  res.json(recipeFor(id));
});

productsRouter.put('/:id/materials', requirePermission('product', 'full'), (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM products WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Product not found' });
  }
  const rows = Array.isArray(req.body?.items) ? (req.body.items as Record<string, unknown>[]) : [];
  // A line naming no material is an empty row in the editor, not an error.
  const lines = rows.filter((r) => Number(r.material_id) > 0);
  const known = new Set(
    (db.prepare('SELECT id FROM materials').all() as { id: number }[]).map((m) => m.id)
  );
  const unknown = lines.find((r) => !known.has(Number(r.material_id)));
  if (unknown) return res.status(400).json({ error: 'That material no longer exists' });

  transaction(() => {
    db.prepare('DELETE FROM product_materials WHERE product_id = ?').run(id);
    const ins = db.prepare(
      `INSERT INTO product_materials (product_id, material_id, qty_per_1000, wastage_pct, sort_order)
       VALUES (?, ?, ?, ?, ?)`
    );
    lines.forEach((r, i) =>
      ins.run(id, Number(r.material_id), Number(r.qty_per_1000) || 0, Number(r.wastage_pct) || 0, i));
  });
  res.json(recipeFor(id));
});

productsRouter.get('/', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const type = String(req.query.type ?? '').trim();
  const missing = String(req.query.missing ?? '').trim();

  const where: string[] = [];
  const params: unknown[] = [];
  // Through `searchClause` like the document lists. The bracketing this used
  // to spell out by hand was already right; what it did not do was escape `%`
  // and `_`, which are LIKE's own wildcards — typing either matched every
  // product instead of the character. A catalogue name carrying an underscore
  // is exactly the case, so this one is a real fix rather than tidying.
  const search = searchClause(['name', 'hsn_code'], q);
  if (search.sql) { where.push(search.sql); params.push(...search.params); }
  if (isProductType(type)) {
    where.push('product_type = ?');
    params.push(type);
  }
  /*
   * The gaps in the catalogue, as filters (2026-10-16, the client: *"Is there
   * a way to show products which have no QC or Recipe data added"*).
   *
   * `weight` has been here since 2026-09-04 and the other two are the same
   * shape, because the same thing is true of all three: **nothing refuses a
   * save over them**, so the only way to find a gap was to open each product's
   * own dialog, which on a catalogue of 110 is not a thing anybody does. And
   * each gap is quietly load-bearing. A product with no recipe reports
   * `hasRecipe: false` and the material shortfall calls it **uncosted** rather
   * than counting it as zero — so the buying figure is incomplete and says so
   * in a place nobody reads. A product with no specification is **never
   * blocked** by the QC gate (`has_spec: false` means nobody has said what to
   * measure), so it ships uninspected.
   *
   * One key rather than three, so the three chips are alternatives: asking for
   * two gaps at once is a question nobody has, and the control that already
   * exists toggles one value.
   */
  const GAPS: Record<string, string> = {
    weight: 'weight_grams IS NULL',
    recipe: 'NOT EXISTS (SELECT 1 FROM product_materials pm WHERE pm.product_id = products.id)',
    /*
     * No **default** specification, which is the one that governs everybody:
     * `paramsFor` falls through to `customer_id IS NULL` whenever the customer
     * being asked about has no rows of their own, so a product carrying only a
     * customer override has no opinion for every other buyer — and the gate
     * holds up nothing for them. Counting those as covered would hide the hole
     * this chip exists to find.
     */
    qc: 'NOT EXISTS (SELECT 1 FROM product_qc_params q WHERE q.product_id = products.id AND q.customer_id IS NULL)',
    /*
     * Neither measured nor stated, so the production planner cannot say how
     * long a job of it takes and somebody has to date that job by hand
     * (2026-11-16). The measured half is what makes this chip shrink on its
     * own: a product named here leaves the moment the floor books a shift
     * against it.
     */
    rate: NO_RATE_SQL,
  };
  /*
   * Snapshot before the gap clause goes on, because the three counts below
   * have to **ignore it**: they are alternatives sharing one key, so measured
   * inside their own filter the Weight chip's number would change the moment
   * somebody clicked Recipe. The facet rule, one page over. None of the three
   * clauses binds a parameter, which is what keeps these arrays aligned.
   */
  const gapWhere = [...where];
  const gapParams = [...params];
  if (GAPS[missing]) where.push(GAPS[missing]);
  /*
   * `?active=1|0` narrows to the catalogue in use, or to what has been taken
   * out of it — absent means both, which is the default and is deliberate:
   * the line-item picker has to contain the product a saved line already
   * names, or opening that document would show an empty box where its product
   * is, and the Quality register's product filter has to be able to find the
   * checks recorded against a product since retired. The same filter in
   * `routes/customers.ts` states the reasoning in full.
   */
  /*
   * Held apart from the rest of the WHERE, because the disabled count below
   * has to **ignore it**: measured inside `active = 1` it is always 0, the
   * facet rule about a filter ignoring its own column.
   */
  const baseWhere = [...where];
  const baseParams = [...params];
  const activeFilter = req.query.active;
  if (activeFilter === '1' || activeFilter === '0') {
    where.push('active = ?');
    params.push(Number(activeFilter));
    // The gap counts follow the catalogue on screen: with the tick off, "25
    // with no weight" means 25 of the products in use.
    gapWhere.push('active = ?');
    gapParams.push(Number(activeFilter));
  }
  const sql = `SELECT * FROM products${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;

  const body = listBody(req.query, { sql, order: 'ORDER BY name, id', params });
  /*
   * How many of these have no weight recorded — the answer to "weight is
   * mandatory" that does not refuse anybody's save. Measured over the whole
   * filtered set rather than the page, because a page total wearing the words
   * of a list total is worse than no total (routes/despatches.ts makes the same
   * call in the same shape). An unpaged request keeps returning a bare array:
   * /api/products with no page is the line-item picker, and a picker handed an
   * object instead of a list would show nothing.
   */
  if (Array.isArray(body)) return res.json(body);
  /*
   * One count per gap, each over the catalogue as filtered by the search, the
   * type and the active tick — and **not** by the gap filter itself, so the
   * three chips keep saying the same thing whichever one is lit.
   */
  const gapCount = (clause: string): number => {
    const w = [...gapWhere, clause].join(' AND ');
    return Number((db.prepare(`SELECT COUNT(*) AS c FROM products WHERE ${w}`)
      .get(...(gapParams as never[])) as { c: number }).c);
  };
  // How many have been taken out of the catalogue, so the page can say so and
  // offer to show them. The search and type filters still apply; the active
  // filter does not, for the reason above.
  const off = db.prepare(
    `SELECT COUNT(*) AS c FROM products WHERE ${[...baseWhere, 'active = 0'].join(' AND ')}`
  ).get(...(baseParams as never[])) as { c: number };
  /*
   * What the shift book says each of these makes in a day, beside whatever
   * figure the catalogue states. The typed figure **overrides** it, so the
   * dialog has to be able to show what is being overridden — a box that
   * silently replaces a measurement is how somebody types 50,000 over a
   * 3,57,500 they never saw.
   *
   * Over the page's own rows, so it is bounded by the page rather than by the
   * catalogue; the unpaged reading above is the line-item picker, which has
   * no use for it and returned before this.
   */
  const measured = measuredRates(body.rows.map((r) => Number((r as { id: number }).id)));
  res.json({
    ...body,
    rows: body.rows.map((r) => {
      const m = measured.get(Number((r as { id: number }).id));
      return { ...(r as object), measured_pcs_per_day: m ? m.pcs_per_day : null, measured_days: m ? m.days : 0 };
    }),
    summary: {
      missing_weight: gapCount(GAPS.weight),
      missing_recipe: gapCount(GAPS.recipe),
      missing_qc: gapCount(GAPS.qc),
      missing_rate: gapCount(GAPS.rate),
      disabled: Number(off.c),
    },
  });
});

productsRouter.post('/', (req, res) => {
  const body = req.body ?? {};
  if (!body.name) return res.status(400).json({ error: 'Product name is required' });
  const badType = typeError(body);
  if (badType) return res.status(400).json({ error: badType });
  const info = db
    .prepare(
      `INSERT INTO products (${fields.join(', ')}, ${packingFields.join(', ')})
       VALUES (${[...fields, ...packingFields].map(() => '?').join(', ')})`
    )
    .run(
      String(body.name),
      String(body.description ?? ''),
      String(body.hsn_code ?? ''),
      String(body.unit ?? 'unit'),
      Number(body.unit_price ?? 0),
      String(body.country_of_origin ?? 'India'),
      String(body.image ?? ''),
      String(body.color ?? ''),
      // Weight is deliberately not required: the catalogue on file has ninety
      // rows without one, and refusing to save would make every edit wait on a
      // figure nobody has to hand. The list reports the gap instead.
      //
      // A type that was *not sent* is read off the name — the form always sends
      // one, so a person's choice always wins, and it is only silence that gets
      // guessed. Same helper as the boot pass and the import.
      String(body.product_type || guessProductType(String(body.name))),
      madeHere(body.made_here),
      ...(packingFields.map((f) => numOrNull(body[f])) as never[])
    );
  res.status(201).json(db.prepare('SELECT * FROM products WHERE id = ?').get(Number(info.lastInsertRowid)));
});

productsRouter.put('/:id', requirePermission('product', 'full'), (req, res) => {
  const id = Number(req.params.id);
  const body = req.body ?? {};
  if (!db.prepare('SELECT id FROM products WHERE id = ?').get(id)) return res.status(404).json({ error: 'Product not found' });
  if (!body.name) return res.status(400).json({ error: 'Product name is required' });
  const badType = typeError(body);
  if (badType) return res.status(400).json({ error: badType });
  db.prepare(
    `UPDATE products SET ${[...fields, ...packingFields].map((f) => `${f} = ?`).join(', ')} WHERE id = ?`
  ).run(
    String(body.name),
    String(body.description ?? ''),
    String(body.hsn_code ?? ''),
    String(body.unit ?? 'unit'),
    Number(body.unit_price ?? 0),
    String(body.country_of_origin ?? 'India'),
    String(body.image ?? ''),
    String(body.color ?? ''),
    String(body.product_type || guessProductType(String(body.name))),
    madeHere(body.made_here),
    ...(packingFields.map((f) => numOrNull(body[f])) as never[]),
    id
  );
  res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(id));
});

/*
 * Taking a product out of the catalogue, and putting it back (2026-10-15, the
 * client: *"Add an option to disable products and customers so that they
 * cannot be used in future"*).
 *
 * **The only writer of the column**, like the customer's own PATCH beside it:
 * the PUT above enumerates the columns it sets and `active` is not among them,
 * so an ordinary save — and, which matters more here, a **spreadsheet
 * import** — cannot un-retire a product. A price list carries no such column,
 * and an import that re-enabled half the catalogue would be the `made_here`
 * and photo rule broken the other way round.
 *
 * `product: full`, like editing and deleting: creating a product is open,
 * because an employee meeting a new one mid-quotation must not have to wait,
 * but taking one out of a shared catalogue changes what everybody can pick.
 *
 * Nothing already on file moves: a line naming this product keeps it, with the
 * description, price, colour and packing it copied at pick time, and the
 * product keeps its recipe, its specification and its stock. What stops is
 * being offered on anything new.
 */
productsRouter.patch('/:id/active', requirePermission('product', 'full'), (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM products WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Product not found' });
  }
  const raw = (req.body ?? {}).active;
  if (raw !== 0 && raw !== 1 && raw !== '0' && raw !== '1' && raw !== true && raw !== false) {
    return res.status(400).json({ error: 'Send active: 1 to enable this product or active: 0 to disable it' });
  }
  db.prepare('UPDATE products SET active = ? WHERE id = ?').run(Number(raw === true ? 1 : raw === false ? 0 : raw), id);
  res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(id));
});

productsRouter.delete('/:id', requirePermission('product', 'full'), (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM products WHERE id = ?').get(id)) {
    return res.status(404).json({ error: 'Product not found' });
  }
  // Line items reference products, so a used product cannot simply vanish.
  const used = db.prepare(
    `SELECT (SELECT COUNT(*) FROM quotation_items WHERE product_id = ?) +
            (SELECT COUNT(*) FROM order_items WHERE product_id = ?) +
            (SELECT COUNT(*) FROM pi_items WHERE product_id = ?) +
            (SELECT COUNT(*) FROM invoice_items WHERE product_id = ?) +
            -- A purchase order line can name a product too, since Aglo buys
            -- finished and semi-finished goods in as well as resin. Without
            -- this the delete orphans the line and reaches the user as a 500.
            (SELECT COUNT(*) FROM po_items WHERE product_id = ?) +
            (SELECT COUNT(*) FROM credit_note_items WHERE product_id = ?) +
            (SELECT COUNT(*) FROM fg_adjustments WHERE product_id = ?) AS c`
  ).get(id, id, id, id, id, id, id) as { c: number };
  if (used.c > 0) {
    return res.status(409).json({ error: 'This product is used on existing documents and cannot be deleted' });
  }
  /*
   * A colour's composition names a product too, and it is **not** a document —
   * so it gets its own sentence rather than being added to the sum above,
   * which is `routes/masters.ts`'s rule that a guard names what is blocking it.
   * Retiring the product is the way out, as it is for everything else here.
   */
  const coloured = db.prepare(
    'SELECT COUNT(*) AS c FROM customer_color_items WHERE product_id = ?'
  ).get(id) as { c: number };
  if (coloured.c > 0) {
    return res.status(409).json({ error: 'This product is named in a customer colour — retire it instead of deleting' });
  }
  db.prepare('DELETE FROM products WHERE id = ?').run(id);
  res.json({ ok: true });
});
