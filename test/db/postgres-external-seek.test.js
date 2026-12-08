//@ts-check
/**
 * @file On a real PostgreSQL server, a collection member's comparison with an
 * external, and its membership in an external list, seek the member's index
 * where the external is a number or the list holds only numbers: the
 * external's JSON type is a constant of the call, so the branch of the other
 * kind folds away, and the number branch compares the generated `numeric`
 * column with the interval of decimals that round to the external's double,
 * bound as `numeric`, as a literal is compared; a list of strings over a
 * string member seeks its index the same way. A list holding both kinds
 * over a member of one type seeks it too: the branch of the other kind stands
 * beside the member's column read NULL, which a document of that kind is
 * there. Every answer equals the
 * residual's, a wide integer, an infinity and a document of another kind
 * (a store that validates nothing holds one) included.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openStore } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';

const url = process.env.JAREN_PG_URL;
const MODEL = {
  $model: '0.1',
  collections: {
    c: {
      key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'number' }, s: { type: 'string' } } },
      indexes: [{ name: 'by_n', path: '$.n' }, { name: 'by_s', path: '$.s' }],
    },
    // a member of two types: its column keys the strings, the index beside it the numbers
    u: {
      key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: ['string', 'number'] } } },
      indexes: [{ name: 'by_n', path: '$.n' }],
    },
  },
};
const ROWS = 3000;
/** @param {any} where */
const over = (where) => ({ $for: { it: '$[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' });
const SEEKS = /Index (Only )?Scan using c_by_[ns] on c\b|Bitmap Index Scan on c_by_[ns]\b/;

/** The cases: a document, its externals, and whether its statement seeks the member's index. */
const CASES = {
  eq: [over({ $eq: ['$it.n', '$v'] }), { v: 5 }, true],
  eqFraction: [over({ $eq: ['$it.n', '$v'] }), { v: 0.1 }, true],
  eqWide: [over({ $eq: ['$it.n', '$v'] }), { v: 2 ** 53 }, true],
  eqWideDigits: [over({ $eq: ['$it.n', '$v'] }), { v: Number('9007199254740993') }, true],
  lt: [over({ $lt: ['$it.n', '$v'] }), { v: 4 }, true],
  le: [over({ $le: ['$it.n', '$v'] }), { v: 4 }, true],
  gt: [over({ $gt: ['$it.n', '$v'] }), { v: ROWS - 4 }, true],
  ge: [over({ $ge: ['$it.n', '$v'] }), { v: ROWS - 4 }, true],
  ne: [over({ $ne: ['$it.n', '$v'] }), { v: 5 }, false],
  belowInfinity: [over({ $lt: ['$it.n', '$v'] }), { v: Infinity }, false],
  aboveNegativeInfinity: [over({ $gt: ['$it.n', '$v'] }), { v: -Infinity }, false],
  atInfinity: [over({ $eq: ['$it.n', '$v'] }), { v: Infinity }, false],
  string: [over({ $eq: ['$it.n', '$v'] }), { v: 's1' }, false],
  boolean: [over({ $eq: ['$it.n', '$v'] }), { v: true }, false],
  list: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [5, 7] }, true],
  listOfOne: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [5] }, true],
  listOfFifty: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: Array.from({ length: 50 }, (_, i) => i * 41) }, true],
  listObject: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: { a: 5, b: 9 } }, true],
  listWide: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [2 ** 53, 0.1] }, true],
  listMixed: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [5, 's1'] }, true],
  listStrings: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: ['s1'] }, false],
  listEmpty: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [] }, false],
  textList: [over({ $eq: ['$it.s', '$ids[*]'] }), { ids: ['s5', 's7'] }, true],
  textListMixed: [over({ $eq: ['$it.s', '$ids[*]'] }), { ids: ['s5', 7] }, true],
  literalMixed: [over({ $eq: ['$it.n', { $seq: [5, 's1'] }] }), {}, true],
  textLiteralMixed: [over({ $eq: ['$it.s', { $seq: ['s5', 7] }] }), {}, true],
  textExternal: [over({ $eq: ['$it.s', '$v'] }), { v: 's5' }, true],
};
/** The member of two types: a list of either kind, or both, seeks the index that keys it. */
const UNION_CASES = {
  numbers: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [4, 8] }],
  wide: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [2 ** 53, 0.1] }],
  strings: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: ['s5', 's7'] }],
  mixed: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [4, 's5'] }],
  literal: [over({ $eq: ['$it.n', { $seq: [4, 8] }] }), {}],
  literalMixed: [over({ $eq: ['$it.n', { $seq: [4, 's5'] }] }), {}],
};
const UNION_SEEKS = /Index (Only )?Scan using "?u_by_n(\$number)?"? on u\b|Bitmap Index Scan on "?u_by_n(\$number)?"?/;

describe('PostgreSQL: an external compared with an indexed number member', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let admin;
  /** @type {any} */
  let pool;
  /** @type {any} */
  let store;
  const schema = `jaren_external_seek_${process.pid}`;

  before(async () => {
    const pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    // costed with sequential scans off: the index is usable, not merely chosen at this table's size
    pool = new pg.Pool({ connectionString: url, max: 1, options: '-c enable_seqscan=off' });
    store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
    await admin.query(`INSERT INTO "${schema}"."c" (key, doc) SELECT 'r' || g, jsonb_build_object('id', 'r' || g, 'n', g, 's', 's' || g) `
      + `FROM generate_series(0, ${ROWS - 1}) g`);
    // what a store that validates nothing can hold: another kind, a wide integer by two spellings, a fraction by
    // two, a number past the double range, a null
    await store.transaction(async (/** @type {any} */ tx) => {
      for (const doc of [{ id: 's', n: 's1' }, { id: 'w1', n: 2 ** 53 }, { id: 'f', n: 0.1 }, { id: 'nul', n: null }, { id: 'sn', s: 7 }])
        await tx.collection('c').put(doc);
    });
    await admin.query(`INSERT INTO "${schema}"."c" (key, doc) VALUES ('w2', '{"id":"w2","n":9007199254740993}'), `
      + `('f2', '{"id":"f2","n":0.10000000000000000001}'), ('big', '{"id":"big","n":1e400}')`);
    await admin.query(`ANALYZE "${schema}"."c"`);
    await admin.query(`INSERT INTO "${schema}"."u" (key, doc) SELECT 'r' || g, jsonb_build_object('id', 'r' || g, 'n', `
      + `CASE WHEN g % 2 = 0 THEN to_jsonb(g) ELSE to_jsonb('s' || g) END) FROM generate_series(0, ${ROWS - 1}) g`);
    await admin.query(`INSERT INTO "${schema}"."u" (key, doc) VALUES ('w1', '{"id":"w1","n":9007199254740992}'), `
      + `('w2', '{"id":"w2","n":9007199254740993}'), ('f', '{"id":"f","n":0.1}'), ('f2', '{"id":"f2","n":0.10000000000000000001}'), `
      + `('t', '{"id":"t","n":true}'), ('nul', '{"id":"nul","n":null}')`);
    await admin.query(`ANALYZE "${schema}"."u"`);
  });
  after(async () => {
    await store?.close().catch(() => {});
    await pool?.end().catch(() => {});
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  });

  it('answers every case as the residual does', async () => {
    const c = store.collection('c');
    for (const [name, [document, externals]] of Object.entries(CASES)) {
      assert.deepEqual(await c.execute(document, { externals }), await c.execute(document, { externals, pushdown: false }), name);
    }
    assert.deepEqual(await c.execute(CASES.eqWide[0], { externals: CASES.eqWide[1] }), ['w1', 'w2']);
    assert.deepEqual(await c.execute(CASES.eqFraction[0], { externals: CASES.eqFraction[1] }), ['f', 'f2']);
    assert.deepEqual(await c.execute(CASES.atInfinity[0], { externals: CASES.atInfinity[1] }), 'big');
    assert.deepEqual(await c.execute(CASES.listWide[0], { externals: CASES.listWide[1] }), ['f', 'f2', 'w1', 'w2']);
    assert.deepEqual(await c.execute(CASES.listMixed[0], { externals: CASES.listMixed[1] }), ['r5', 's']);
    assert.deepEqual(await c.execute(CASES.textListMixed[0], { externals: CASES.textListMixed[1] }), ['r5', 'sn']);
    assert.deepEqual(await c.execute(CASES.literalMixed[0]), ['r5', 's']);
    assert.deepEqual(await c.execute(CASES.textLiteralMixed[0]), ['r5', 'sn']);
  });

  it('seeks the member\'s index for a number external, a list of numbers, and a list of both kinds', async () => {
    const c = store.collection('c');
    for (const [name, [document, externals, seeks]] of Object.entries(CASES)) {
      if (!seeks) continue;
      const plan = await c.explain(document, { externals });
      assert.equal(plan.mode, 'native', name);
      assert.match(plan.scanNarrative, SEEKS, `${name}: ${plan.scanNarrative}`);
      // the outer read, not only a list's inner read of its intervals
      assert.doesNotMatch(plan.scanNarrative, /Seq Scan on c(?!\w| interval_row)/, `${name}: ${plan.scanNarrative}`);
    }
  });

  it('seeks a member of two types by the index of each kind a list holds, answering as the engine', async () => {
    const u = store.collection('u');
    for (const [name, [document, externals]] of Object.entries(UNION_CASES)) {
      assert.deepEqual(await u.execute(document, { externals }), await u.execute(document, { externals, pushdown: false }), name);
      const plan = await u.explain(document, { externals });
      assert.equal(plan.mode, 'native', name);
      assert.match(plan.scanNarrative, UNION_SEEKS, `${name}: ${plan.scanNarrative}`);
      assert.doesNotMatch(plan.scanNarrative, /Seq Scan on u(?!\w| interval_row)/, `${name}: ${plan.scanNarrative}`);
    }
    assert.deepEqual(await u.execute(UNION_CASES.mixed[0], { externals: UNION_CASES.mixed[1] }), ['r4', 'r5']);
    assert.deepEqual(await u.execute(UNION_CASES.wide[0], { externals: UNION_CASES.wide[1] }), ['f', 'f2', 'w1', 'w2']);
  });

  it('reads a list over a member of several types as the double where the table goes without the index beside its column', async () => {
    const pg = (await import('pg')).default;
    const bare = `${schema}_bare`;
    const other = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await admin.query(`CREATE SCHEMA "${bare}"`);
      const first = await openStore(MODEL, { driver: postgresDriver(other, { schema: bare }) });
      await first.close();
      // as a table an earlier release created, before the index beside the column
      await admin.query(`DROP INDEX "${bare}"."u_by_n$number"`);
      await admin.query(`INSERT INTO "${bare}"."u" (key, doc) SELECT 'r' || g, jsonb_build_object('id', 'r' || g, 'n', `
        + `CASE WHEN g % 2 = 0 THEN to_jsonb(g) ELSE to_jsonb('s' || g) END) FROM generate_series(0, 99) g`);
      const held = await openStore(MODEL, { driver: postgresDriver(other, { schema: bare }) });
      try {
        const u = held.collection('u');
        for (const [name, [document, externals]] of Object.entries(UNION_CASES)) {
          assert.deepEqual(await u.execute(document, { externals }), await u.execute(document, { externals, pushdown: false }), name);
          const plan = await u.explain(document, { externals });
          assert.doesNotMatch(plan.sql ?? '', /interval_row"\.\(?CASE|"interval_row"\."doc"/, `${name}: no interval join over a read no index keys`);
        }
      }
      finally { await held.close(); }
    }
    finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${bare}" CASCADE`);
      await other.end();
    }
  });
});
