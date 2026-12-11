//@ts-check
/**
 * @file The indexes the store creates on PostgreSQL in the order its
 * statements read them. A window, a load's `orderBy` and a keyset page order
 * a member ascending with an empty key first (`NULLS FIRST`), ties broken by
 * the row, which an ascending B-tree (NULL last) does not give: an index the
 * store creates keys each column `NULLS FIRST`, a non-unique one the row
 * identity after them (a unique one's key is the row's already, and the tie
 * on the row identity sorts only its rows without one), and beside one over a number (whose column holds the digits a
 * writer spelled, ordered as the double the engine holds) that declares
 * `doubleOrder` an index keys that double (`<index>$double`), which a join's
 * equality of two number columns also reads. A table an earlier release created holds its indexes plain and
 * none beside: it opens and answers as before, and `planColumnUpgrade`
 * respells them. Every answer equals the query engine's (`pushdown: false`).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { openStore, planCollection, planColumnUpgrade, planMigration, migrate, normalizeModel, sqliteDialect } from '@jarenjs/db';
import { orderIndexSql } from '../../packages/db/src/ddl.js';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';

import { PG_URL, withPostgres } from './store-core-engines.js';

const dialect = postgresDialect();
/** A string the schema bounds, which an index keys whole: one over any other keys its prefix (`postgres-long-text.test.js`). */
const SHORT = { type: 'string', maxLength: 100 };
const MODEL = { $model: '0.1',
  collections: { c: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, s: SHORT, n: { type: 'number' }, k: SHORT } },
    indexes: [{ name: 'by_s', path: '$.s' }, { name: 'by_n', path: '$.n', doubleOrder: true }, { name: 'by_k', path: '$.k', unique: true }] } },
  entities: {
    Item: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } }, s: SHORT, n: { type: 'number' },
      e: { ...SHORT, 'x-entity': { unique: true } } } }, indexes: [{ name: 'by_s', path: '$.s' }, { name: 'by_n', path: '$.n', doubleOrder: true }] },
    A: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } }, x: { type: 'number' } } } },
    B: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } }, y: { type: 'number' } } }, indexes: [{ name: 'by_y', path: '$.y', doubleOrder: true }] } } };
/** @param {any} engine */
const planOf = (engine) => planCollection('c', normalizeModel(MODEL).get('c'), engine);
const DOUBLE = (/** @type {string} */ column) => dialect.doubleRead(`"${column}"`);
/** The statement that creates a planned index beside. @param {any} index @param {string} table */
const orderIndexSqlOf = (index, table) => orderIndexSql(dialect, table, index);
/** The indexes this release creates on the tables of {@link MODEL} but the primary keys, as the server spells them:
 * a number's own index, which its comparisons seek, plain beside the one over its double. */
const CREATED = [
  'CREATE INDEX "B_by_y" ON "B" (y)', 'CREATE INDEX "B_by_y$double" ON "B" (DOUBLE(y) NULLS FIRST, rid)',
  'CREATE INDEX "Item_by_n" ON "Item" (n)', 'CREATE INDEX "Item_by_n$double" ON "Item" (DOUBLE(n) NULLS FIRST, rid)',
  'CREATE INDEX "Item_by_s" ON "Item" (s NULLS FIRST, rid)', 'CREATE UNIQUE INDEX "Item_e" ON "Item" (e NULLS FIRST)',
  'CREATE UNIQUE INDEX c_by_k ON c (gx_k NULLS FIRST)', 'CREATE INDEX c_by_n ON c (gx_n)',
  'CREATE INDEX "c_by_n$double" ON c (DOUBLE(gx_n) NULLS FIRST, rid)', 'CREATE INDEX c_by_s ON c (gx_s NULLS FIRST, rid)'];
/** The same, as an earlier release created them: plain, and none beside. */
const EARLIER = CREATED.filter((sql) => !sql.includes('$double')).map((sql) => sql.replace(/ NULLS FIRST(, rid)?\)/, ')'));

/** Documents with empty keys (every fifth), and two spellings of one double past 2^53 to pair. */
async function fill(/** @type {any} */ store) {
  for (let g = 1; g <= 60; g++) {
    await store.collection('c').insert({ id: `d${g}`, ...(g % 5 ? { s: `s${(g * 13) % 60}`, n: (g * 17) % 60 + 0.5 } : {}), k: `k${g}` });
    store.entity('Item').create({ id: `i${String(g).padStart(2, '0')}`, ...(g % 5 ? { s: `s${(g * 13) % 60}`, n: (g * 17) % 30 } : {}), e: `e${g}` });
    store.entity('B').create({ id: `b${g}`, y: g * 2 });
    if (g <= 10) store.entity('A').create({ id: `a${g}`, x: g * 3 });
  }
  store.entity('A').create({ id: 'abig', x: 9007199254740992 });
  store.entity('B').create({ id: 'bbig', y: 9007199254740992 });
  await store.saveChanges();
}
const window = (/** @type {string} */ root, /** @type {any} */ by) => ({ $subsequence: [{ $for: { it: `$${root}[*]` }, $orderby: [by], $return: '$it.id' }, 0, 10] });
const JOIN = { $for: { a: '$.A[*]', b: '$.B[*]' }, $where: { $eq: ['$a.x', '$b.y'] }, $return: ['$a.id', '$b.id'] };
/** Each ordering and the join, by name: a call over the store, given the options a query takes. */
const READS = {
  'c window by s': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', '$it.s'), o),
  'c window by s descending': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', { $key: '$it.s', $dir: 'desc' }), o),
  'c window by s, empty greatest': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', { $key: '$it.s', $empty: 'greatest' }), o),
  'c window by n': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', '$it.n'), o),
  'c window by n descending': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', { $key: '$it.n', $dir: 'desc' }), o),
  'Item window by s': (/** @type {any} */ store, /** @type {any} */ o) => store.execute(window('.Item', '$it.s'), o),
  'Item window by n': (/** @type {any} */ store, /** @type {any} */ o) => store.execute(window('.Item', '$it.n'), o),
  'c window by k': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', '$it.k'), o),
  'c window by k descending': (/** @type {any} */ store, /** @type {any} */ o) => store.collection('c').execute(window('', { $key: '$it.k', $dir: 'desc' }), o),
  'Item window by e': (/** @type {any} */ store, /** @type {any} */ o) => store.execute(window('.Item', '$it.e'), o),
  'Item window by e descending': (/** @type {any} */ store, /** @type {any} */ o) => store.execute(window('.Item', { $key: '$it.e', $dir: 'desc' }), o),
  'A join B on x = y': (/** @type {any} */ store, /** @type {any} */ o) => store.execute(JOIN, o),
};

/** A PostgreSQL schema with a pool that records each statement the store sends. @param {(context: any) => Promise<void>} fn */
const withCapture = (fn) => withPostgres(async (context) => {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: PG_URL, max: 1 });
  /** @type {{ text: string, values: any[] }[]} */
  const sent = [];
  pool.on('connect', (client) => {
    const query = client.query.bind(client);
    // @ts-ignore - recording the text of each statement sent
    client.query = (/** @type {any[]} */ ...args) => {
      const [first, second] = args;
      const text = typeof first === 'string' ? first : first?.text;
      if (typeof text === 'string') sent.push({ text, values: Array.isArray(second) ? second : first?.values ?? [] });
      return query(...args);
    };
  });
  try { await fn({ ...context, sent, captured: () => postgresDriver(pool, { schema: context.schema }) }); }
  finally { await pool.end(); }
});

/** The indexes of the schema but the primary keys, as the server spells them, each double read `DOUBLE(column)`. @param {any} context */
const created = async ({ pool, schema }) => (await pool.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname NOT LIKE $2 ORDER BY indexname', [schema, '%pkey'])).rows
  .map((/** @type {any} */ row) => String(row.indexdef).split(`${schema}.`).join('').replace(' USING btree', '').replace(/\s+/g, ' ')
    .replace(/\( CASE WHEN \(\(abs\((\w+)\) < .*? END\)/g, 'DOUBLE($1)'));

/** Respell a table this release created as an earlier release created it ({@link EARLIER}). @param {any} context */
async function asEarlier({ pool, schema }) {
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schema}"`);
    // the definitions are read for this schema's indexes and filtered here: a condition on `indexdef`
    // in the query would let the server deparse an index of another schema another test is dropping
    const ordered = (await client.query('SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1', [schema])).rows
      .filter((/** @type {any} */ row) => String(row.indexdef).includes('NULLS FIRST'));
    for (const { indexname } of ordered) {
      await client.query(`DROP INDEX "${indexname}"`);
      const plain = EARLIER.find((sql) => sql.includes(` INDEX "${indexname}" `) || sql.includes(` INDEX ${indexname} `));
      if (plain !== undefined) await client.query(plain);
    }
  }
  finally { client.release(); }
}

/** The plan the server chooses for the statement a call sends last, with no sequential scan, sort or hash join to fall back on. @param {any} context @param {() => Promise<any>} call */
async function planOfCall({ pool, schema, sent }, call) {
  const from = sent.length;
  await call();
  const statement = sent.slice(from).filter((/** @type {any} */ s) => /^\s*(SELECT|WITH|DECLARE)/i.test(s.text) && / FROM /.test(s.text)).at(-1);
  assert.ok(statement !== undefined, 'a statement was sent');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL search_path TO "${schema}"`);
    for (const setting of ['enable_seqscan', 'enable_sort', 'enable_hashjoin', 'enable_mergejoin']) await client.query(`SET LOCAL ${setting} = off`);
    const text = statement.text.replace(/^DECLARE "[^"]+" NO SCROLL CURSOR FOR /, '');
    return (await client.query({ text: `EXPLAIN (COSTS OFF) ${text}`, values: statement.values })).rows.map((/** @type {any} */ row) => row['QUERY PLAN']).join('\n');
  }
  finally { await client.query('ROLLBACK'); client.release(); }
}

describe('the indexes the store creates in the order a statement reads', () => {
  it('keys an index NULLS FIRST, a non-unique one with the row identity, and a double beside a number\'s, on PostgreSQL alone', () => {
    const plan = planOf(dialect);
    assert.deepEqual(plan.createSql.filter((/** @type {string} */ sql) => sql.startsWith('CREATE ') && sql.includes(' INDEX ')), [
      'CREATE INDEX "c_by_s" ON "c" ("gx_s" NULLS FIRST, "rid")', 'CREATE INDEX "c_by_n" ON "c" ("gx_n")',
      'CREATE UNIQUE INDEX "c_by_k" ON "c" ("gx_k" NULLS FIRST)', `CREATE INDEX "c_by_n$double" ON "c" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    assert.deepEqual(plan.orderIndexes.map((/** @type {any} */ index) => [index.name, index.of]), [['c_by_n$double', 'c_by_n']]);
    assert.deepEqual(plan.expected.indexes.map((/** @type {any} */ index) => [index.name, index.ordered === true]), [['c_by_k', true], ['c_by_n', false], ['c_by_s', true]]);
    // SQLite places an empty key first ascending, as a statement orders it: its plan is as it was
    const sqlite = planOf(sqliteDialect);
    const indexes = sqlite.createSql.filter((/** @type {string} */ sql) => sql.includes(' INDEX '));
    assert.deepEqual(indexes.slice(0, 2), ['CREATE INDEX "c_by_s" ON "c" ("gx_s")', 'CREATE INDEX "c_by_n" ON "c" ("gx_n")']);
    assert.ok(indexes.length === 3 && indexes[2].startsWith('CREATE UNIQUE INDEX "c_by_k" ON "c" ("gx_k", ') && !indexes[2].includes('NULLS'), indexes[2]);
    assert.deepEqual([sqlite.orderIndexes, sqlite.expected.indexes.some((/** @type {any} */ index) => index.ordered)], [[], false]);
  });

  it('creates them, reopens, reads each ordering and the join through them, and answers as the engine', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withCapture(async (context) => {
    let store = await openStore(MODEL, { driver: context.captured() });
    try { await fill(store); }
    finally { await store.close(); }
    assert.deepEqual(await created(context), CREATED);
    store = await openStore(MODEL, { driver: context.captured() });
    try {
      for (const [name, read] of Object.entries(READS)) assert.deepEqual(await read(store, undefined), await read(store, { pushdown: false }), name);
      // the two spellings of one double past 2^53 pair, as the engine pairs them
      assert.ok((await store.execute(JOIN)).some((/** @type {any} */ pair) => pair[0] === 'abig' && pair[1] === 'bbig'));
      const I = store.entity('Item');
      const first = await I.page({ orderBy: '$it.s' }, { limit: 5 });
      const byE = await I.page({ orderBy: '$it.e' }, { limit: 5 });
      const reads = {
        c_by_s: [() => READS['c window by s'](store, undefined), () => READS['c window by s descending'](store, undefined)],
        'c_by_n$double': [() => READS['c window by n'](store, undefined), () => READS['c window by n descending'](store, undefined)],
        Item_by_s: [() => READS['Item window by s'](store, undefined), () => I.asNoTracking().load({ orderBy: '$it.s', take: 5 }),
          () => I.page({ orderBy: '$it.s' }, { limit: 5, after: first.continuation })],
        'Item_by_n$double': [() => READS['Item window by n'](store, undefined), () => I.asNoTracking().load({ orderBy: '$it.n', take: 5 })],
        'B_by_y$double': [() => READS['A join B on x = y'](store, undefined)],
        // a unique member: its index read forward or backward, the rows without one sorted by the row as met
        c_by_k: [() => READS['c window by k'](store, undefined), () => READS['c window by k descending'](store, undefined)],
        Item_e: [() => READS['Item window by e'](store, undefined), () => READS['Item window by e descending'](store, undefined),
          () => I.asNoTracking().load({ orderBy: '$it.e', take: 5 }), () => I.page({ orderBy: '$it.e' }, { limit: 5, after: byE.continuation })],
      };
      for (const [index, calls] of Object.entries(reads)) {
        for (const call of calls) {
          const plan = await planOfCall(context, call);
          assert.match(plan, new RegExp(`Index Scan (Backward )?using "?${index.replace('$', '\\$')}"? `), `${index}: ${plan}`);
          // read in the index's order: no sort of every row above it (a join's pairs are
          // sorted by their rows, as the engine meets them)
          if (index !== 'B_by_y$double') assert.doesNotMatch(plan, /(^|\n)\s*(->\s+)?Sort\n/, plan);
        }
      }
    }
    finally { await store.close(); }
  }));

  it('opens a table an earlier release created as it was, answering as before, and planColumnUpgrade respells it through a shadow', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withCapture(async (context) => {
    let store = await openStore(MODEL, { driver: context.driver() });
    try { await fill(store); }
    finally { await store.close(); }
    await asEarlier(context);
    assert.deepEqual(await created(context), EARLIER);
    store = await openStore(MODEL, { driver: context.captured() });
    try {
      for (const [name, read] of Object.entries(READS)) assert.deepEqual(await read(store, undefined), await read(store, { pushdown: false }), name);
      // slower, not otherwise: the window sorts
      assert.match(await planOfCall(context, () => READS['c window by s'](store, undefined)), /Sort/);
    }
    finally { await store.close(); }
    const upgradeOf = async () => {
      const connection = await context.driver().open();
      try { return await planColumnUpgrade(connection, MODEL); }
      finally { await connection.close(); }
    };
    const { migration, report } = await upgradeOf();
    assert.deepEqual(report.upgraded, ['c.c_by_k', 'c.c_by_s', 'c.c_by_n$double', 'Item.Item_by_s', 'Item.Item_e', 'Item.Item_by_n$double', 'B.B_by_y$double']);
    assert.deepEqual(migration.steps.slice(0, 5).map((/** @type {any} */ step) => step.sql), ['DROP INDEX "c_by_k"', 'CREATE UNIQUE INDEX "c_by_k" ON "c" ("gx_k" NULLS FIRST)',
      'DROP INDEX "c_by_s"', 'CREATE INDEX "c_by_s" ON "c" ("gx_s" NULLS FIRST, "rid")', `CREATE INDEX "c_by_n$double" ON "c" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    const shadow = `${context.schema}_shadow`;
    await context.pool.query(`CREATE SCHEMA "${shadow}"`);
    try {
      assert.deepEqual((await migrate({ driver: context.driver() }, [migration],
        { baseline: MODEL, model: MODEL, shadowDriver: postgresDriver(context.pool, { schema: shadow }) })).applied, [migration.id]);
    }
    finally { await context.pool.query(`DROP SCHEMA "${shadow}" CASCADE`); }
    const again = await upgradeOf();
    assert.deepEqual([again.migration.steps, again.report.upgraded], [[], []], 'the two-run check');
    assert.deepEqual(await created(context), CREATED);
    store = await openStore(MODEL, { driver: context.captured() });
    try {
      for (const [name, read] of Object.entries(READS)) assert.deepEqual(await read(store, undefined), await read(store, { pushdown: false }), name);
      assert.match(await planOfCall(context, () => READS['c window by s'](store, undefined)), /Index Scan using c_by_s /);
    }
    finally { await store.close(); }
  }));

  it('reads them back as the indexes the model declares, so the model read back reopens the table', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withPostgres(async (context) => {
    await (await openStore(MODEL, { driver: context.driver() })).close();
    const store = await openStore(MODEL, { driver: context.driver() });
    let derived;
    try { ({ model: derived } = await store.introspect()); }
    finally { await store.close(); }
    assert.deepEqual(derived.collections.c.indexes, [{ name: 'by_k', path: '$.k', unique: true }, { name: 'by_n', path: '$.n', doubleOrder: true }, { name: 'by_s', path: '$.s' }]);
    assert.deepEqual(derived.entities.Item.indexes, [{ name: 'by_n', path: '$.n', doubleOrder: true }, { name: 'by_s', path: '$.s' }]);
    await (await openStore(derived, { driver: context.driver() })).close();
  }));

  it('refuses an index beside under its name that keys another read, and an index keyed in another order', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withPostgres(async (context) => {
    await (await openStore(MODEL, { driver: context.driver() })).close();
    const restore = `CREATE INDEX "c_by_n$double" ON c (${DOUBLE('gx_n')} NULLS FIRST, rid)`;
    for (const [drift, undo, message] of [
      ['DROP INDEX "c_by_n$double"; CREATE INDEX "c_by_n$double" ON c ((gx_n::float8) NULLS FIRST, rid)', `DROP INDEX "c_by_n$double"; ${restore}`, /index 'c_by_n\$double' keys /],
      ['DROP INDEX "c_by_n$double"; CREATE UNIQUE INDEX "c_by_n$double" ON c (' + DOUBLE('gx_n') + ' NULLS FIRST, rid)', `DROP INDEX "c_by_n$double"; ${restore}`, /index 'c_by_n\$double' is not the B-tree/],
      ['DROP INDEX "c_by_n$double"; CREATE INDEX "c_by_n$double" ON c (gx_n NULLS FIRST, rid)', `DROP INDEX "c_by_n$double"; ${restore}`, /index 'c_by_n\$double' keys \(gx_n, rid\)/],
      ['DROP INDEX c_by_s; CREATE INDEX c_by_s ON c (gx_s DESC, rid)', 'DROP INDEX c_by_s; CREATE INDEX c_by_s ON c (gx_s NULLS FIRST, rid)', /index 'c_by_s' covers \(gx_s, rid\)/],
      ['DROP INDEX c_by_s; CREATE INDEX c_by_s ON c (gx_s NULLS FIRST)', 'DROP INDEX c_by_s; CREATE INDEX c_by_s ON c (gx_s NULLS FIRST, rid)', /index 'c_by_s' is not the plain/],
      ['DROP INDEX c_by_k; CREATE UNIQUE INDEX c_by_k ON c (gx_k DESC)', 'DROP INDEX c_by_k; CREATE UNIQUE INDEX c_by_k ON c (gx_k NULLS FIRST)', /index 'c_by_k' is not the plain/],
      ['DROP INDEX c_by_k; CREATE UNIQUE INDEX c_by_k ON c (gx_k NULLS FIRST, rid)', 'DROP INDEX c_by_k; CREATE UNIQUE INDEX c_by_k ON c (gx_k NULLS FIRST)', /index 'c_by_k' covers \(gx_k, rid\)/],
    ]) {
      await context.pool.query(`SET search_path TO "${context.schema}"; ${drift}`);
      // a store that opens is closed, so the schema drops
      const opened = await openStore(MODEL, { driver: context.driver() }).then(async (/** @type {any} */ store) => { await store.close(); return null; }, (/** @type {any} */ error) => error);
      assert.ok(opened !== null && opened.code === 'JD0002' && message.test(opened.message), `${drift}: ${opened?.message}`);
      await context.pool.query(`SET search_path TO "${context.schema}"; ${undo}`);
    }
    await (await openStore(MODEL, { driver: context.driver() })).close();
  }));

  it('drops the index beside with the index it stands beside, and creates it with one a migration adds', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withPostgres(async (context) => {
    await (await openStore(MODEL, { driver: context.driver() })).close();
    const without = structuredClone(MODEL);
    without.collections.c.indexes = without.collections.c.indexes.filter((index) => index.name !== 'by_n');
    without.entities.Item.indexes = [{ name: 'by_s', path: '$.s' }];
    const down = planMigration(MODEL, without, { dialect, id: 'drop-n' }).migration;
    assert.ok(down.steps.some((/** @type {any} */ step) => step.sql === 'DROP INDEX IF EXISTS "c_by_n$double"'));
    assert.ok(down.steps.some((/** @type {any} */ step) => step.sql === 'DROP INDEX IF EXISTS "Item_by_n$double"'));
    const up = planMigration(without, MODEL, { dialect, id: 'add-n' }).migration;
    assert.ok(up.steps.some((/** @type {any} */ step) => step.sql === `CREATE INDEX "c_by_n$double" ON "c" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`));
    assert.deepEqual((await migrate({ driver: context.driver() }, [down], { baseline: MODEL, model: without, shadow: false })).applied, ['drop-n']);
    await (await openStore(without, { driver: context.driver() })).close();
    assert.ok(!(await created(context)).some((sql) => sql.includes('by_n')));
    assert.deepEqual((await migrate({ driver: context.driver() }, [down, up], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['add-n']);
    await (await openStore(MODEL, { driver: context.driver() })).close();
    assert.deepEqual(await created(context), CREATED);
  }));
  it('creates the index beside a number\'s only where the index declares doubleOrder, and refuses the declaration where it keys nothing', () => {
    const undeclared = structuredClone(MODEL);
    undeclared.collections.c.indexes[1] = { name: 'by_n', path: '$.n' };
    const plain = planCollection('c', normalizeModel(undeclared).get('c'), dialect);
    assert.deepEqual([plain.orderIndexes, plain.createSql.filter((/** @type {string} */ sql) => sql.includes('$double'))], [[], []]);
    assert.ok(plain.createSql.includes('CREATE INDEX "c_by_n" ON "c" ("gx_n")'));
    for (const [index, pointer, message] of [
      [{ name: 'by_s', path: '$.s', doubleOrder: true }, '/collections/c/indexes/0/doubleOrder', /none of its members \('\$\.s'\) holds numbers alone/],
      [{ name: 'by_sk', path: ['$.s', '$.k'], doubleOrder: true }, '/collections/c/indexes/0/doubleOrder', /none of its members \('\$\.s', '\$\.k'\) holds numbers alone/],
      [{ name: 'by_n', path: '$.n', where: { $eq: ['$.s', 'x'] }, doubleOrder: true }, '/collections/c/indexes/0/doubleOrder', /declares 'where'/],
      [{ name: 'by_n', path: '$.n', doubleOrder: 1 }, '/collections/c/indexes/0/doubleOrder', /true or false/],
    ]) {
      const model = { $model: '0.1', collections: { c: { ...MODEL.collections.c, indexes: [index] } } };
      assert.throws(() => planCollection('c', normalizeModel(model).get('c'), dialect),
        (/** @type {any} */ error) => error.docPath === pointer && message.test(error.message), JSON.stringify(index));
    }
    // a link that declares it on a kept index creates the index beside, and one that drops the declaration drops it
    assert.deepEqual(planMigration(undeclared, MODEL, { dialect, id: 'declare' }).migration.steps.map((/** @type {any} */ step) => step.sql),
      [`CREATE INDEX "c_by_n$double" ON "c" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    assert.deepEqual(planMigration(MODEL, undeclared, { dialect, id: 'undeclare' }).migration.steps.map((/** @type {any} */ step) => step.sql),
      ['DROP INDEX IF EXISTS "c_by_n$double"']);
  });
});

/** A number after another member: a page of one group ordered by the number. */
const GROUPED = { $model: '0.1',
  collections: { r: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, g: { type: 'string' }, n: { type: 'number' } } },
    indexes: [{ name: 'by_gn', path: ['$.g', '$.n'], doubleOrder: true }] } },
  entities: { P: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } }, g: { type: 'string' }, n: { type: 'number' } } },
    indexes: [{ name: 'by_gn', path: ['$.g', '$.n'], doubleOrder: true }] } } };
/** The page: one group, ordered by its number, then the key. @param {string} root */
const groupPage = (root) => ({ $subsequence: [{ $for: { it: `$${root}[*]` }, $where: { $eq: ['$it.g', 'g3'] }, $orderby: ['$it.n', '$it.id'], $return: '$it.id' }, 0, 5] });

describe('an index beside one whose number follows another member', () => {
  it('keys the members before the number as their index does, the number as its double, and the row identity', () => {
    const plan = planCollection('r', normalizeModel(GROUPED).get('r'), dialect);
    assert.deepEqual(plan.orderIndexes.map((/** @type {any} */ index) => orderIndexSqlOf(index, 'r')),
      [`CREATE INDEX "r_by_gn$double" ON "r" (left("gx_g", 128) NULLS FIRST, ${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    // a string the schema bounds whole
    const bounded = structuredClone(GROUPED);
    bounded.collections.r.schema.properties.g = SHORT;
    assert.deepEqual(planCollection('r', normalizeModel(bounded).get('r'), dialect).orderIndexes.map((/** @type {any} */ index) => orderIndexSqlOf(index, 'r')),
      [`CREATE INDEX "r_by_gn$double" ON "r" ("gx_g" NULLS FIRST, ${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    // led by a number, the index beside keys that double alone, as every release has
    const led = structuredClone(GROUPED);
    led.collections.r.indexes = [{ name: 'by_ng', path: ['$.n', '$.g'], doubleOrder: true }];
    assert.deepEqual(planCollection('r', normalizeModel(led).get('r'), dialect).orderIndexes.map((/** @type {any} */ index) => orderIndexSqlOf(index, 'r')),
      [`CREATE INDEX "r_by_ng$double" ON "r" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    // SQLite holds the double in the column: the declaration changes nothing there
    assert.deepEqual(planCollection('r', normalizeModel(GROUPED).get('r'), sqliteDialect).orderIndexes, []);
  });

  it('pages one group by its number through the index beside, answers as the engine, reads it back and reopens', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withCapture(async (context) => {
    let store = await openStore(GROUPED, { driver: context.captured() });
    try {
      for (let i = 0; i < 400; i++) {
        await store.collection('r').insert({ id: `r${String(i).padStart(3, '0')}`, ...(i % 9 ? { g: `g${i % 7}` } : {}), ...(i % 11 ? { n: (i * 37) % 101 + (i % 2) / 2 } : {}) });
        store.entity('P').create({ id: `p${String(i).padStart(3, '0')}`, g: `g${i % 7}`, ...(i % 11 ? { n: (i * 37) % 101 } : {}) });
      }
      await store.saveChanges();
    }
    finally { await store.close(); }
    const indexes = await created(context);
    assert.ok(indexes.includes('CREATE INDEX "r_by_gn$double" ON r ("left"(gx_g, 128) NULLS FIRST, DOUBLE(gx_n) NULLS FIRST, rid)'), indexes.join('\n'));
    assert.ok(indexes.includes('CREATE INDEX "P_by_gn$double" ON "P" ("left"(g, 128) NULLS FIRST, DOUBLE(n) NULLS FIRST, rid)'), indexes.join('\n'));
    store = await openStore(GROUPED, { driver: context.captured() });
    try {
      /** @type {[string, () => Promise<any>, () => Promise<any>][]} */
      const pages = [
        ['r_by_gn$double', () => store.collection('r').execute(groupPage('')), () => store.collection('r').execute(groupPage(''), { pushdown: false })],
        ['P_by_gn$double', () => store.execute(groupPage('.P')), () => store.execute(groupPage('.P'), { pushdown: false })]];
      for (const [index, read, engine] of pages) {
        assert.deepEqual(await read(), await engine(), index);
        const plan = await planOfCall(context, read);
        // read in the index's order: the number presorted, the key sorting its ties only
        assert.match(plan, new RegExp(`Index Scan using "${index.replace('$', '\\$')}" `), `${index}: ${plan}`);
        assert.doesNotMatch(plan, /(^|\n)\s*(->\s+)?Sort\n/, plan);
      }
      const { model: derived } = await store.introspect();
      assert.deepEqual([derived.collections.r.indexes, derived.entities.P.indexes],
        [[{ name: 'by_gn', path: ['$.g', '$.n'], doubleOrder: true }], [{ name: 'by_gn', path: ['$.g', '$.n'], doubleOrder: true }]]);
      await (await openStore(derived, { driver: context.driver() })).close();
    }
    finally { await store.close(); }
    // the indexes an earlier release created over the whole string, which planColumnUpgrade respells
    const spelled = indexes.filter((sql) => sql.includes('left'));
    assert.equal(spelled.length, 4, indexes.join('\n'));
    const definitions = (await context.pool.query('SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1', [context.schema])).rows
      .filter((/** @type {any} */ row) => /by_gn/.test(row.indexname));
    const held = definitions.map((/** @type {any} */ row) => `DROP INDEX "${row.indexname}"; ${row.indexdef.replace(/"left"\((\w+), 128\)/g, '$1')}`).join('; ');
    await context.pool.query(`SET search_path TO "${context.schema}"; ${held}`);
    store = await openStore(GROUPED, { driver: context.captured() });
    try {
      for (const [root, index, of] of /** @type {const} */ ([['', 'r_by_gn$double', () => store.collection('r')], ['.P', 'P_by_gn$double', () => store]])) {
        const read = () => of().execute(groupPage(root));
        assert.deepEqual(await read(), await of().execute(groupPage(root), { pushdown: false }), index);
        const plan = await planOfCall(context, read);
        assert.match(plan, new RegExp(`Index Scan using "${index.replace('$', '\\$')}" `), `${index}: ${plan}`);
        // by the whole string alone, as that release read it
        assert.ok(!plan.includes('"left"('), plan);
      }
    }
    finally { await store.close(); }
    const connection = await context.driver().open();
    let upgrade;
    try { upgrade = await planColumnUpgrade(connection, GROUPED); }
    finally { await connection.close(); }
    assert.deepEqual(upgrade.report.upgraded, ['r.r_by_gn', 'r.r_by_gn$double', 'P.P_by_gn', 'P.P_by_gn$double']);
    assert.deepEqual((await migrate({ driver: context.driver() }, [upgrade.migration], { baseline: GROUPED, model: GROUPED, shadow: false })).applied, [upgrade.migration.id]);
    assert.deepEqual(await created(context), indexes);
    // the index beside keyed otherwise is refused by the open
    await context.pool.query(`SET search_path TO "${context.schema}"; DROP INDEX "r_by_gn$double"; CREATE INDEX "r_by_gn$double" ON r ("gx_g" NULLS FIRST, gx_n NULLS FIRST, rid)`);
    const opened = await openStore(GROUPED, { driver: context.driver() }).then(async (/** @type {any} */ s) => { await s.close(); return null; }, (/** @type {any} */ error) => error);
    assert.ok(opened?.code === 'JD0002' && /index 'r_by_gn\$double' keys \(gx_g, gx_n, rid\)/.test(opened.message), opened?.message);
  }));
});

/** A unique number member that declares doubleOrder: its own index keys the digits, the index beside the double. */
const UNIQUE_N = { $model: '0.1',
  collections: { u: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'number' } } },
    indexes: [{ name: 'by_n', path: '$.n', unique: true, doubleOrder: true }] } },
  entities: { Q: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } }, n: { type: 'number' } } },
    indexes: [{ name: 'by_n', path: '$.n', unique: true, doubleOrder: true }] } } };
/** The first rows by the number, descending where asked. @param {string} root @param {boolean} [desc] */
const byNumber = (root, desc = false) => ({ $subsequence: [{ $for: { it: `$${root}[*]` },
  $orderby: [desc ? { $key: '$it.n', $dir: 'desc' } : '$it.n'], $return: '$it.id' }, 0, 6] });

describe('an index beside a unique number member\'s', () => {
  it('keys the double beside the unique index, which keeps its own key, on PostgreSQL alone', () => {
    const plan = planCollection('u', normalizeModel(UNIQUE_N).get('u'), dialect);
    assert.deepEqual(plan.orderIndexes.map((/** @type {any} */ index) => orderIndexSqlOf(index, 'u')),
      [`CREATE INDEX "u_by_n$double" ON "u" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    assert.ok(plan.createSql.includes('CREATE UNIQUE INDEX "u_by_n" ON "u" ("gx_n")'), plan.createSql.join('\n'));
    assert.deepEqual(planCollection('u', normalizeModel(UNIQUE_N).get('u'), sqliteDialect).orderIndexes, []);
    // a link that declares it on a kept unique index creates the index beside, and one that drops the declaration drops it
    const undeclared = { $model: '0.1', collections: { u: { ...UNIQUE_N.collections.u, indexes: [{ name: 'by_n', path: '$.n', unique: true }] } } };
    const declared = { $model: '0.1', collections: { u: UNIQUE_N.collections.u } };
    assert.deepEqual(planMigration(undeclared, declared, { dialect, id: 'declare' }).migration.steps.map((/** @type {any} */ step) => step.sql),
      [`CREATE INDEX "u_by_n$double" ON "u" (${DOUBLE('gx_n')} NULLS FIRST, "rid")`]);
    assert.deepEqual(planMigration(declared, undeclared, { dialect, id: 'undeclare' }).migration.steps.map((/** @type {any} */ step) => step.sql),
      ['DROP INDEX IF EXISTS "u_by_n$double"']);
  });

  it('orders a window and a load through it, answers as the engine, keeps the member unique, reads it back and reopens', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => withCapture(async (context) => {
    let store = await openStore(UNIQUE_N, { driver: context.captured() });
    try {
      for (let i = 0; i < 400; i++) {
        await store.collection('u').insert({ id: `u${String(i).padStart(3, '0')}`, n: (i * 37) % 401 + (i % 2) / 2 });
        store.entity('Q').create({ id: `q${String(i).padStart(3, '0')}`, n: (i * 53) % 401 - 200 });
      }
      await store.saveChanges();
    }
    finally { await store.close(); }
    const indexes = await created(context);
    for (const sql of ['CREATE UNIQUE INDEX u_by_n ON u (gx_n)', 'CREATE INDEX "u_by_n$double" ON u (DOUBLE(gx_n) NULLS FIRST, rid)',
      'CREATE UNIQUE INDEX "Q_by_n" ON "Q" (n)', 'CREATE INDEX "Q_by_n$double" ON "Q" (DOUBLE(n) NULLS FIRST, rid)'])
      assert.ok(indexes.includes(sql), `${sql}\n${indexes.join('\n')}`);
    store = await openStore(UNIQUE_N, { driver: context.captured() });
    try {
      /** @type {[string, () => Promise<any>, () => Promise<any>][]} */
      const reads = [];
      for (const desc of [false, true]) {
        reads.push(['u_by_n$double', () => store.collection('u').execute(byNumber('', desc)), () => store.collection('u').execute(byNumber('', desc), { pushdown: false })],
          ['Q_by_n$double', () => store.execute(byNumber('.Q', desc)), () => store.execute(byNumber('.Q', desc), { pushdown: false })]);
      }
      for (const [index, read, engine] of reads) {
        assert.deepEqual(await read(), await engine(), index);
        const plan = await planOfCall(context, read);
        assert.match(plan, new RegExp(`Index Scan (Backward )?using "${index.replace('$', '\\$')}" `), `${index}: ${plan}`);
        assert.doesNotMatch(plan, /(^|\n)\s*(->\s+)?Sort\n/, plan);
      }
      // a load ordered by the member reads it too
      const Q = store.entity('Q').asNoTracking();
      const load = () => Q.load({ orderBy: ['$it.n'], take: 6 });
      assert.deepEqual((await load()).map((/** @type {any} */ row) => row.n), [-200, -199, -198, -197, -196, -195]);
      assert.match(await planOfCall(context, load), /Index Scan using "Q_by_n\$double" /);
      // the unique index still refuses a second row of the member
      await assert.rejects(store.collection('u').insert({ id: 'dup', n: 0 }), (/** @type {any} */ error) => typeof error.code === 'string', 'a duplicate is refused');
      const { model: derived } = await store.introspect();
      assert.deepEqual([derived.collections.u.indexes, derived.entities.Q.indexes],
        [[{ name: 'by_n', path: '$.n', unique: true, doubleOrder: true }], [{ name: 'by_n', path: '$.n', unique: true, doubleOrder: true }]]);
      await (await openStore(derived, { driver: context.driver() })).close();
    }
    finally { await store.close(); }
  }));
});
