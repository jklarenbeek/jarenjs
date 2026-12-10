//@ts-check
/**
 * @file The predicate term bound on a real PostgreSQL server: one statement
 * carries at most the dialect's `maxPredicateTerms` leaf predicates (128),
 * counted over the whole statement once the planner has regrouped it — the
 * document's filters, every include filter, every comparison that refines a
 * join and the profile's mandatory predicate. Above the bound a query document runs in the engine with the
 * named reason `predicate.termBound` (strict mode refuses it by name), and a
 * graph load or a native mutation, which have no engine path, refuse by
 * name. A chain the planner folds is one leaf however long it is. Every
 * answer equals the residual's; SQLite sets no bound (`list-membership.test.js`).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openStore, reasonId } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';
import { asyncLive } from '@jarenjs/db/async-live';
import { liveOracle } from './oracle/replication.js';

const url = process.env.JAREN_PG_URL;
const key = { 'x-entity': { key: true } };
const MODEL = {
  $model: '0.1',
  collections: {
    items: {
      schema: { type: 'object', properties: { id: { type: 'string' }, sku: { type: 'string' }, n: { type: 'integer' } } },
      key: '/id', indexes: [{ name: 'sku', path: '$.sku' }],
    },
    sample: {
      schema: { type: 'object', properties: {
        series: { type: 'string' }, at: { type: 'integer' }, value: { type: ['number', 'null'] } } },
      key: null, identity: 'integer', indexes: [{ name: 'by_series_at', path: ['$.series', '$.at'] }],
    },
  },
  entities: {
    Item: { schema: { type: 'object', properties: {
      id: { type: 'string', ...key }, sku: { type: 'string', 'x-entity': { index: true } }, n: { type: 'integer', 'x-entity': { index: true } } } } },
    Node: { schema: { type: 'object', properties: {
      id: { type: 'string', ...key }, grp: { type: 'string', 'x-entity': { index: true } }, w: { type: 'integer', 'x-entity': { index: true } } } } },
  },
};
/** One more row than the safe profile's `maxRows`: a residual's root fetch crosses it. */
const ROWS = 1001;
const BOUND = 128;
const IDS = Array.from({ length: 5000 }, (_, i) => `s${i * 2}`);
/** @param {any} v the engine answers one item as itself and none as `undefined` */
const sorted = (v) => [...(Array.isArray(v) ? v : v === undefined ? [] : [v])].sort();
/** @param {any} predicate */
const overItems = (predicate) => ({ $for: { it: '$[*]' }, $where: predicate, $return: '$it.id' });
/** @param {any} predicate */
const overItem = (predicate) => ({ $for: { it: '$.Item[*]' }, $where: predicate, $orderby: ['$it.id'], $return: '$it.id' });
/**
 * `count` pairs `sku = s<2i> AND n <> -1 - i` (two leaves each, which
 * nothing regroups: a difference is no pair's comparison, and one per
 * conjunction is no list), plus one equality on a third member when
 * `plusOne`.
 * @param {number} count @param {boolean} [plusOne]
 */
const chain = (count, plusOne = false) => ({ $or: [
  ...IDS.slice(0, count).map((id, i) => ({ $and: [{ $eq: ['$it.sku', id] }, { $ne: ['$it.n', -1 - i] }] })),
  ...(plusOne ? [{ $eq: ['$it.id', 'i1'] }] : []),
] });
/**
 * `count` pairs `sku = s<2i> AND n <op> 2i` over the entity's columns, `$le`
 * for an even pair and `$gt` (which its row fails) for an odd one where
 * `mixed`, else `$ge` throughout: pairs of one shape, which a statement
 * holds as one membership and counts as one term.
 * @param {number} count @param {boolean} [mixed]
 */
const pairs = (count, mixed = false) => ({ $or: IDS.slice(0, count).map((id, i) =>
  ({ $and: [{ $eq: ['$it.sku', id] }, { [!mixed ? '$ge' : i % 2 === 0 ? '$le' : '$gt']: ['$it.n', 2 * i] }] })) });
/** The rows `chain(count, plusOne)` selects. @param {number} count @param {boolean} [plusOne] */
const expectedFor = (count, plusOne = false) =>
  sorted([...IDS.slice(0, count).map((id) => `i${id.slice(1)}`), ...(plusOne ? ['i1'] : [])]);
/** A top-level conjunction of `count` inequalities, one leaf each (`n >= i + 1`, the rows from `count` on:
 * an ordering comparison, which nothing regroups, where a chain of `$ne` over one member is one list and one term).
 * @param {number} count */
const inequalities = (count) => ({ $and: Array.from({ length: count }, (_, i) => ({ $ge: ['$it.n', i + 1] })) });
const AT_BOUND = chain(BOUND / 2);
const ABOVE = chain(BOUND / 2, true);
/** @param {any} explanation */
const reasonOf = (explanation) => reasonId(explanation.residual.reasons[0].reason);
const TERM_BOUND = /more predicate terms/;

describe('PostgreSQL: the predicate term bound', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let pg;
  /** @type {any} */
  let admin;
  /** @type {any} */
  let pool;
  /** @type {any} */
  let store;
  const schema = `jaren_term_bound_${process.pid}`;

  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: url, max: 1 });
    store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }),
      capture: { mode: 'journal', log: { retention: 2 } }, live: asyncLive({ pollMs: 60000 }) });
    await store.transaction(async (/** @type {any} */ tx) => {
      for (let i = 0; i < ROWS; i++) {
        await tx.collection('items').put({ id: `i${i}`, sku: `s${i}`, n: i });
        await tx.entity('Item').create({ id: `i${i}`, sku: `s${i}`, n: i });
      }
      for (let i = 0; i < 12; i++) await tx.entity('Node').create({ id: `n${i}`, grp: `g${i % 3}`, w: i });
      for (let k = 0; k < 300; k++) for (let i = 0; i < 3; i++) await tx.collection('sample').put({ series: `d${k}`, at: i * 1000 + k, value: i });
    });
    await admin.query(`ANALYZE "${schema}"."items"`);
    await admin.query(`ANALYZE "${schema}"."Item"`);
  });
  after(async () => {
    await store?.close().catch(() => {});
    await pool?.end().catch(() => {});
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  });

  it('a comparison that refines a join is a leaf: 128 stay native, 129 run in the engine with the same answer', async () => {
    // the server evaluates a non-equality between two bindings once per candidate pair, so it is
    // priced and compiled like any other leaf; the equality that joins them is merged and priced once
    const refined = (/** @type {number} */ count) => ({ $for: { a: '$.Node[*]', b: '$.Node[*]' },
      $where: { $and: [{ $eq: ['$a.grp', '$b.grp'] }, ...Array.from({ length: count }, (_, i) =>
        ({ [i % 2 === 0 ? '$lt' : '$ne']: ['$a.w', '$b.w'] }))] },
      $return: { a: '$a.id', b: '$b.id' } });
    const rows = async (/** @type {any} */ query, /** @type {any} */ options = {}) =>
      (await store.execute(query, options)).map((/** @type {any} */ row) => `${row.a}:${row.b}`).sort();
    assert.equal((await store.explain(refined(BOUND))).mode, 'native');
    const above = await store.explain(refined(BOUND + 1));
    assert.equal(above.mode, 'set');
    assert.equal(reasonOf(above), 'predicate.termBound');
    const expected = await rows(refined(BOUND + 1), { pushdown: false });
    assert.equal(expected.length, 18, 'pairs of one group with the first lighter');
    assert.deepEqual(await rows(refined(BOUND + 1)), expected);
    assert.deepEqual(await rows(refined(BOUND)), await rows(refined(BOUND), { pushdown: false }));
    await assert.rejects(async () => store.execute(refined(BOUND + 1), { strict: true }),
      (/** @type {any} */ error) => error.code === 'JD0010' && TERM_BOUND.test(error.message));
  });

  it('an as-of join over many distinct keys keeps its narrowing: the keys are one leaf, not one per key', async () => {
    // the probes' keys narrow the fetch and decide nothing; a leaf per key would put a batch of
    // 128 sensors past the bound and send the whole collection to the engine
    const sample = store.collection('sample');
    const asof = (/** @type {number} */ count) => ({ $asof: [{ $const: Array.from({ length: count }, (_, k) =>
      ({ at: 1500 + k, value: k, series: `d${k}` })) }, '$[*]', { by: '$.series' }] });
    for (const count of [100, 200, 300]) {
      const plan = await sample.explain(asof(count));
      assert.equal(plan.series.mode, 'hybrid', `${count} keys`);
      assert.notEqual(plan.sql, null, `${count} keys: the narrowing statement exists`);
      assert.doesNotMatch(String(plan.residual?.reasons?.[0]?.reason), /more predicate terms/, `${count} keys`);
      assert.match(plan.sql, /IN \(SELECT/, `${count} keys: one membership list`);
      assert.deepEqual(await sample.execute(asof(count)), await sample.execute(asof(count), { pushdown: false }), `${count} keys`);
    }
  });

  it('129 leaves run in the engine with the named reason and strict mode refuses them; 128 stay native', async () => {
    const items = store.collection('items');
    const collectionPlan = await items.explain(overItems(ABOVE));
    assert.equal(collectionPlan.mode, 'set');
    assert.equal(reasonOf(collectionPlan), 'predicate.termBound');
    assert.deepEqual(sorted(await items.execute(overItems(ABOVE))), expectedFor(BOUND / 2, true));
    assert.deepEqual(sorted(await items.execute(overItems(ABOVE), { pushdown: false })), expectedFor(BOUND / 2, true));
    await assert.rejects(async () => items.execute(overItems(ABOVE), { strict: true }),
      (/** @type {any} */ error) => error.code === 'JD0010' && TERM_BOUND.test(error.message));
    const entityPlan = await store.explain(overItem(ABOVE));
    assert.equal(entityPlan.mode, 'set');
    assert.equal(reasonOf(entityPlan), 'predicate.termBound');
    assert.deepEqual(await store.execute(overItem(ABOVE)), expectedFor(BOUND / 2, true));
    assert.deepEqual(await store.execute(overItem(ABOVE), { pushdown: false }), expectedFor(BOUND / 2, true));
    await assert.rejects(async () => store.execute(overItem(ABOVE), { strict: true }),
      (/** @type {any} */ error) => error.code === 'JD0010' && TERM_BOUND.test(error.message));
    // at the bound: native on both forms, the same answer
    assert.equal((await items.explain(overItems(AT_BOUND))).mode, 'native');
    assert.deepEqual(sorted(await items.execute(overItems(AT_BOUND), { strict: true })), expectedFor(BOUND / 2));
    assert.equal((await store.explain(overItem(AT_BOUND))).mode, 'native');
    assert.deepEqual(await store.execute(overItem(AT_BOUND), { strict: true }), expectedFor(BOUND / 2));
  });

  it('a top-level $and of 129 inequalities is residual with that reason; 128 stay native', async () => {
    const items = store.collection('items');
    const expected = (/** @type {number} */ count) =>
      sorted(Array.from({ length: ROWS - count }, (_, i) => `i${i + count}`));
    const above = inequalities(BOUND + 1);
    assert.equal(reasonOf(await items.explain(overItems(above))), 'predicate.termBound');
    assert.deepEqual(sorted(await items.execute(overItems(above))), expected(BOUND + 1));
    assert.equal(reasonOf(await store.explain(overItem(above))), 'predicate.termBound');
    assert.deepEqual(await store.execute(overItem(above)), expected(BOUND + 1));
    const within = inequalities(BOUND);
    assert.equal((await items.explain(overItems(within))).mode, 'native');
    assert.deepEqual(sorted(await items.execute(overItems(within))), expected(BOUND));
    assert.equal((await store.explain(overItem(within))).mode, 'native');
    assert.deepEqual(await store.execute(overItem(within)), expected(BOUND));
  });

  it('an inequality against an external operand on a document member counts four: 32 stay native, 33 run in the engine', async () => {
    // the server compiles each such leaf several times slower than one against a literal (the
    // operand's kind discriminator rides every one), so the bound weighs it; a member in its own
    // column, an ordering and an equality keep the count of one leaf
    const items = store.collection('items');
    const externals = Object.fromEntries(Array.from({ length: BOUND + 1 }, (_, i) => [`e${i}`, i - 10]));
    const options = { externals };
    const chainOf = (/** @type {string} */ op, /** @type {number} */ count, /** @type {boolean} */ negated = false) =>
      ({ $and: Array.from({ length: count }, (_, i) => (negated ? { $not: { [op]: ['$it.n', `$e${i}`] } } : { [op]: ['$it.n', `$e${i}`] })) });
    // the values are -10 ..count-11, and n runs 0 ..ROWS-1
    const except = (/** @type {number} */ count) =>
      sorted(Array.from({ length: ROWS - Math.max(0, count - 10) }, (_, i) => `i${i + Math.max(0, count - 10)}`));
    for (const [what, make, expected] of /** @type {[string, (count: number) => any, (count: number) => string[]][]} */ ([
      ['$ne', (count) => chainOf('$ne', count), except],
      ['$not of $eq', (count) => chainOf('$eq', count, true), except],
    ])) {
      assert.equal((await items.explain(overItems(make(BOUND / 4)), options)).mode, 'native', `32 ${what}`);
      assert.deepEqual(sorted(await items.execute(overItems(make(BOUND / 4)), { ...options, strict: true })),
        expected(BOUND / 4), `32 ${what}`);
      const above = await items.explain(overItems(make(BOUND / 4 + 1)), options);
      assert.equal(above.mode, 'set', `33 ${what}`);
      assert.equal(reasonOf(above), 'predicate.termBound', `33 ${what}`);
      assert.deepEqual(sorted(await items.execute(overItems(make(BOUND / 4 + 1)), options)), expected(BOUND / 4 + 1), `33 ${what}`);
      assert.deepEqual(sorted(await items.execute(overItems(make(BOUND / 4 + 1)), { ...options, pushdown: false })),
        expected(BOUND / 4 + 1), `33 ${what}`);
      await assert.rejects(async () => items.execute(overItems(make(BOUND / 4 + 1)), { ...options, strict: true }),
        (/** @type {any} */ error) => error.code === 'JD0010' && TERM_BOUND.test(error.message), `33 ${what}`);
    }
    // the weight adds to the other leaves of the statement: 16 of them and 64 plain ones fill the bound
    const mixed = { $and: [...chainOf('$ne', BOUND / 8).$and, ...inequalities(BOUND / 2).$and] };
    assert.equal((await items.explain(overItems(mixed), options)).mode, 'native');
    assert.equal(reasonOf(await items.explain(overItems({ $and: [...mixed.$and, { $ne: ['$it.n', 5000] }] }), options)),
      'predicate.termBound');
    // an ordering and an equality against an external stay one leaf each: 128 are accepted
    const orderings = overItems({ $and: Array.from({ length: BOUND }, (_, i) => ({ $ge: ['$it.n', `$e${i}`] })) });
    assert.equal((await items.explain(orderings, options)).mode, 'native');
    assert.deepEqual(sorted(await items.execute(orderings, { ...options, strict: true })),
      sorted(Array.from({ length: ROWS - 117 }, (_, i) => `i${i + 117}`)));
    // a member in its own column is compared like a literal: 128 inequalities against externals are accepted
    const columns = overItem(chainOf('$ne', BOUND));
    assert.equal((await store.explain(columns, options)).mode, 'native');
    assert.deepEqual(await store.execute(columns, { ...options, strict: true }), except(BOUND));
  });

  it('a member in an external list counts sixteen from the document and four in its column: 8 and 32 stay native, one more runs in the engine', async () => {
    // every such leaf keeps the list's own discriminator and unpacking, so a chain of distinct
    // external lists compiles far slower, leaf for leaf, than anything else the bound admits
    const items = store.collection('items');
    const externals = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`l${i}`, ['s5', `s${i + 10}`]]));
    const options = { externals };
    const lists = (/** @type {number} */ count, /** @type {string} */ member, negated = false) => ({ $and: Array.from({ length: count }, (_, i) =>
      (negated ? { $not: { $eq: [member, `$l${i}[*]`] } } : { $eq: [member, `$l${i}[*]`] })) });
    // every list holds s5; list i also holds s(i+10)
    const everywhere = ['i5'];
    const nowhere = (/** @type {number} */ count) => sorted(Array.from({ length: ROWS }, (_, i) => `i${i}`)
      .filter((id) => id !== 'i5' && !Array.from({ length: count }, (_, k) => `i${k + 10}`).includes(id)));
    for (const [count, native] of [[8, true], [9, false]]) {
      const plan = await items.explain(overItems(lists(count, '$it.sku')), options);
      assert.equal(plan.mode, native ? 'native' : 'set', `${count} lists from the document`);
      if (!native) assert.equal(reasonOf(plan), 'predicate.termBound');
      assert.deepEqual(sorted(await items.execute(overItems(lists(count, '$it.sku')), options)), everywhere, `${count} lists`);
      assert.deepEqual(sorted(await items.execute(overItems(lists(count, '$it.sku')), { ...options, pushdown: false })), everywhere);
    }
    await assert.rejects(async () => items.execute(overItems(lists(9, '$it.sku')), { ...options, strict: true }),
      (/** @type {any} */ error) => error.code === 'JD0010' && TERM_BOUND.test(error.message));
    assert.equal((await items.explain(overItems(lists(8, '$it.sku', true)), options)).mode, 'native');
    assert.equal(reasonOf(await items.explain(overItems(lists(9, '$it.sku', true)), options)), 'predicate.termBound');
    assert.deepEqual(sorted(await items.execute(overItems(lists(9, '$it.sku', true)), options)), nowhere(9));
    // in its own column: 32 plain lists, 16 negated
    for (const [count, negated, native] of /** @type {[number, boolean, boolean][]} */ ([[32, false, true], [33, false, false], [16, true, true], [17, true, false]])) {
      const plan = await store.explain(overItem(lists(count, '$it.sku', negated)), options);
      assert.equal(plan.mode, native ? 'native' : 'set', `${count} lists, negated ${negated}, in the column`);
      assert.deepEqual(sorted(await store.execute(overItem(lists(count, '$it.sku', negated)), options)),
        negated ? nowhere(count) : everywhere, `${count} lists, negated ${negated}`);
    }
  });

  it('a graph load has no engine path: 129 leaves are refused by name, 128 load', async () => {
    const entity = store.entity('Item');
    const refused = (/** @type {any} */ error) => error.code === 'JD0032' && TERM_BOUND.test(error.message)
      && /execute\(\) answers it in the engine/.test(error.message);
    await assert.rejects(async () => entity.load({ where: ABOVE }), refused);
    await assert.rejects(async () => entity.explainLoad({ where: ABOVE }), refused);
    assert.deepEqual(sorted((await entity.load({ where: AT_BOUND })).map((/** @type {any} */ row) => row.id)), expectedFor(BOUND / 2));
    assert.equal(typeof (await entity.explainLoad({ where: AT_BOUND })).sql, 'string');
  });

  it('a native mutation has no engine path: 129 leaves are refused by name, 128 run', async () => {
    const physical = `${schema}_physical`;
    await admin.query(`CREATE SCHEMA "${physical}"; CREATE TABLE "${physical}".parts (
      id integer PRIMARY KEY, label text NOT NULL, qty integer NOT NULL);
      INSERT INTO "${physical}".parts VALUES (1, 'p0', 5), (2, 'p2', 5), (3, 'zz', 0)`);
    const physicalPool = new pg.Pool({ connectionString: url, max: 1 });
    /** @type {any} */
    let physicalStore;
    try {
      physicalStore = await openStore({ $model: '0.1', entities: { Part: {
        schema: { type: 'object', properties: { id: { type: 'integer', ...key }, label: { type: 'string' }, qty: { type: 'integer' } } },
        physical: { schema: physical, table: 'parts', columns: {
          id: { name: 'id', codec: 'integer', null: 'reject' }, label: { name: 'label', codec: 'text', null: 'reject' },
          qty: { name: 'qty', codec: 'integer', null: 'reject' } } } } } },
      { driver: postgresDriver(physicalPool, { schema: physical }), adopt: true });
      const parts = physicalStore.entity('Part');
      const where = (/** @type {number} */ count, plusOne = false) => ({ $or: [
        ...Array.from({ length: count }, (_, i) => ({ $and: [{ $eq: ['$it.label', `p${i * 2}`] }, { $ge: ['$it.qty', i] }] })),
        ...(plusOne ? [{ $eq: ['$it.id', 3] }] : []),
      ] });
      await assert.rejects(async () => parts.mutate({ op: 'update', set: { qty: 7 }, where: where(BOUND / 2, true) }),
        (/** @type {any} */ error) => error.code === 'JD0038' && TERM_BOUND.test(error.message));
      await assert.rejects(async () => parts.mutate({ op: 'insert-select', source: 'Part', conflict: ['id'], onConflict: 'nothing',
        select: { id: '$it.id', label: '$it.label', qty: '$it.qty' }, where: where(BOUND / 2, true) }),
      (/** @type {any} */ error) => error.code === 'JD0038' && TERM_BOUND.test(error.message));
      assert.equal((await parts.mutate({ op: 'update', set: { qty: 7 }, where: where(BOUND / 2) })).affected, 2);
      assert.equal((await parts.get(1)).qty, 7);
      assert.equal((await parts.get(3)).qty, 0);
    }
    finally {
      await physicalStore?.close().catch(() => {});
      await physicalPool.end().catch(() => {});
      await admin.query(`DROP SCHEMA IF EXISTS "${physical}" CASCADE`);
    }
  });

  it('under a profile a demoted document is refused where its residual fetch is', async () => {
    // the safe profile bounds the residual's root fetch at `maxRows` (1,000):
    // 1,001 rows cross it; refusing full scans refuses the residual by shape
    await assert.rejects(async () => store.execute(overItem(ABOVE), { profile: 'safe' }), { code: 'JD2007' });
    await assert.rejects(async () => store.execute(overItem(ABOVE), { profile: { refuseFullScan: true } }),
      (/** @type {any} */ error) => error.code === 'JD0011' && TERM_BOUND.test(error.message));
    await assert.rejects(async () => store.explain(overItem(ABOVE), { profile: { refuseFullScan: true } }), { code: 'JD0011' });
    const items = store.collection('items');
    await assert.rejects(async () => items.execute(overItems(ABOVE), { profile: 'safe' }), { code: 'JD2007' });
    await assert.rejects(async () => items.execute(overItems(ABOVE), { profile: { refuseFullScan: true } }), { code: 'JD0011' });
    // at the bound the same profiles admit the native statement
    assert.deepEqual(await store.execute(overItem(AT_BOUND), { profile: 'safe' }), expectedFor(BOUND / 2));
    assert.deepEqual(await store.execute(overItem(AT_BOUND), { profile: { refuseFullScan: true } }), expectedFor(BOUND / 2));
    assert.deepEqual(sorted(await items.execute(overItems(AT_BOUND), { profile: 'safe' })), expectedFor(BOUND / 2));
  });

  it("the count includes the profile's mandatory predicate: 128 leaves plus a one-leaf predicate are residual", async () => {
    // a row bound above the table, so the residual's fetch answers
    const profile = { maxRows: 2000, predicates: { items: { $ge: ['$it.n', 0] }, Item: { $ge: ['$it.n', 0] } } };
    const items = store.collection('items');
    assert.equal(reasonOf(await items.explain(overItems(AT_BOUND), { profile })), 'predicate.termBound');
    assert.deepEqual(sorted(await items.execute(overItems(AT_BOUND), { profile })), expectedFor(BOUND / 2));
    assert.equal(reasonOf(await store.explain(overItem(AT_BOUND), { profile })), 'predicate.termBound');
    assert.deepEqual(await store.execute(overItem(AT_BOUND), { profile }), expectedFor(BOUND / 2));
    // one leaf fewer, and the statement carries the predicate natively
    const within = chain(BOUND / 2 - 1);
    assert.equal((await items.explain(overItems(within), { profile })).mode, 'native');
    assert.deepEqual(sorted(await items.execute(overItems(within), { profile })), expectedFor(BOUND / 2 - 1));
    assert.equal((await store.explain(overItem(within), { profile })).mode, 'native');
    assert.deepEqual(await store.execute(overItem(within), { profile }), expectedFor(BOUND / 2 - 1));
  });

  it('a chain the planner folds is one leaf: a 5,000-element $seq and a same-member 5,000-term $or stay native', async () => {
    const items = store.collection('items');
    const seq = { $eq: ['$it.sku', { $seq: IDS }] };
    const disjunction = { $or: IDS.map((id) => ({ $eq: ['$it.sku', id] })) };
    const expected = sorted(Array.from({ length: Math.ceil(ROWS / 2) }, (_, i) => `i${i * 2}`));
    for (const predicate of [seq, disjunction]) {
      assert.equal((await items.explain(overItems(predicate))).mode, 'native');
      assert.deepEqual(sorted(await items.execute(overItems(predicate), { strict: true })), expected);
      assert.equal((await store.explain(overItem(predicate))).mode, 'native');
      assert.deepEqual(await store.execute(overItem(predicate), { strict: true }), expected);
    }
  });

  it("pairs of a string equality and a range over an entity's columns or a collection's members are one membership and one term, however many", async () => {
    /** The rows `i<2i>` of the pairs that hold. @param {number} count @param {(i: number) => boolean} holds */
    const rowsOf = (count, holds) => sorted(IDS.slice(0, count).flatMap((id, i) => (holds(i) ? [`i${id.slice(1)}`] : [])));
    for (const [predicate, expected, memberships, params] of /** @type {[any, string[], number, number][]} */ ([
      [pairs(500), rowsOf(500, () => true), 1, 1],
      // two shapes, each one membership; the odd pairs' range excludes their rows
      [pairs(400, true), rowsOf(400, (i) => i % 2 === 0), 2, 2],
      // a disjunct of no pair shape stands beside the membership, with its own parameter
      [{ $or: [...pairs(300).$or, { $eq: ['$it.id', 'i1'] }] }, sorted([...rowsOf(300, () => true), 'i1']), 1, 2]])) {
      const explained = await store.explain(overItem(predicate));
      assert.equal(explained.mode, 'native');
      assert.equal(explained.sql.split(' EXISTS (SELECT 1 FROM jsonb_array_elements(').length - 1, memberships, explained.sql);
      // a membership's rows are one parameter, its seek reading them again
      assert.equal(new Set(explained.sql.match(/\$\d+/g)).size, params, explained.sql.slice(0, 2000));
      assert.deepEqual(await store.execute(overItem(predicate), { pushdown: false }), expected);
      assert.deepEqual(await store.execute(overItem(predicate), { strict: true }), expected);
      // a graph load, which has no engine path, carries them too
      assert.deepEqual(sorted((await store.entity('Item').asNoTracking().load({ where: predicate })).map((/** @type {any} */ row) => row.id)), expected);
    }
    // a profile's mandatory predicate of pairs is one term too: the statement carries it natively
    const profile = { maxRows: 2000, predicates: { Item: pairs(300) } };
    const query = overItem({ $ge: ['$it.n', 0] });
    assert.equal((await store.explain(query, { profile })).mode, 'native');
    assert.deepEqual(await store.execute(query, { profile }), rowsOf(300, () => true));
    // over a collection's members, a column and a member read from the document, alike
    const items = store.collection('items');
    for (const predicate of [pairs(500), pairs(400, true)]) {
      const explained = await items.explain(overItems(predicate));
      assert.equal(explained.mode, 'native');
      assert.ok(explained.sql.includes(' EXISTS (SELECT 1 FROM jsonb_array_elements('), explained.sql.slice(0, 2000));
      assert.deepEqual(sorted(await items.execute(overItems(predicate), { strict: true })),
        sorted(await items.execute(overItems(predicate), { pushdown: false })));
    }
    assert.deepEqual(sorted(await items.execute(overItems(pairs(500)))), rowsOf(500, () => true));
  });

  it("pairs of an indexed number's equality and a range seek the number's index, one membership and one term", async () => {
    // the even pairs hold their row, the odd ones' range excludes it
    const numbers = { $or: Array.from({ length: 500 }, (_, i) =>
      ({ $and: [{ $eq: ['$it.n', 2 * i] }, { [i % 2 === 0 ? '$ge' : '$gt']: ['$it.sku', `s${2 * i}`] }] })) };
    const expected = sorted(Array.from({ length: 250 }, (_, i) => `i${4 * i}`));
    const explained = await store.explain(overItem(numbers));
    assert.equal(explained.mode, 'native');
    assert.equal(explained.sql.split(' EXISTS (SELECT 1 FROM jsonb_array_elements(').length - 1, 2, explained.sql.slice(0, 2000));
    // each membership finds the number's values through its index, by the intervals its rows bind
    assert.equal(explained.sql.split('"t0"."n" = ANY(ARRAY(SELECT DISTINCT "pair_row"."n" FROM jsonb_array_elements(').length - 1, 2,
      explained.sql.slice(0, 2000));
    assert.deepEqual(await store.execute(overItem(numbers)), expected);
    assert.deepEqual(await store.execute(overItem(numbers), { pushdown: false }), expected);
    assert.deepEqual(sorted((await store.entity('Item').asNoTracking().load({ where: numbers })).map((/** @type {any} */ row) => row.id)), expected);
    // a number that rounds to the literal's double is its equal there, as in the engine
    const near = { $or: [0, 1].map((i) => ({ $and: [{ $eq: ['$it.n', 3 + i * 1e-17] }, { $ge: ['$it.sku', 's'] }] })) };
    assert.ok((await store.explain(overItem(near))).sql.includes('= ANY(ARRAY(SELECT DISTINCT'));
    assert.deepEqual(sorted(await store.execute(overItem(near))), ['i3']);
  });

  it('a live registration over 129 leaves re-snapshots through execute(), where the engine answers it', async () => {
    // an asynchronous host maintains every registration by re-snapshot,
    // and a snapshot is an execute() of the document: the bound is met
    // there, not where the registration is classified
    const items = store.collection('items');
    const document = overItems(ABOVE);
    assert.equal(reasonOf(await items.explain(document)), 'predicate.termBound');
    const live = await items.live(document, { mode: 'auto' });
    try {
      assert.equal(live.mode.strategy, 'resnapshot');
      const oracle = liveOracle(live, () => items.execute([document]));
      await oracle.check();
      assert.deepEqual(sorted(live.result.rows), expectedFor(BOUND / 2, true));
      await items.put({ id: 'i2000', sku: 's2', n: 2000 });
      await live.refresh();
      await oracle.check();
      assert.deepEqual(sorted(live.result.rows), sorted([...expectedFor(BOUND / 2, true), 'i2000']));
      oracle.close();
    }
    finally { live.close(); }
  });
});
