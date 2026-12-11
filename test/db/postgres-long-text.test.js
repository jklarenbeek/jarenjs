//@ts-check
/**
 * @file A string no schema bounds under an index on PostgreSQL, whose B-tree
 * entry holds 2,704 bytes: the store's index keys the string's first 128
 * characters, in the order the whole string has (`COLLATE "C"`), and a
 * unique one a digest of a longer string after them, so a string of any
 * length is written there as it is on SQLite. Each statement seeks the
 * prefix and answers by the string: every comparison, list, ordering, page,
 * join and extreme below is held to SQLite's answer over the same rows, on a
 * table this release created, on one an earlier release created (its
 * indexes over the whole string), and on one that holds some of each.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { migrate, openStore, planColumnUpgrade, planMigration } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';

import { PG_URL, withPostgres } from './store-core-engines.js';

const skip = !PG_URL && 'JAREN_PG_URL is not set';
const TEXT = { type: 'string' };
const KEY = { type: 'string', maxLength: 64, 'x-entity': { key: true } };
const MODEL = { $model: '0.1',
  collections: {
    c: { key: '/id', schema: { type: 'object', properties: { id: TEXT, s: TEXT, g: TEXT, u: { type: ['number', 'string'] }, e: TEXT,
      b: { type: 'string', maxLength: 128 }, w: { type: 'string', enum: ['on', 'off'] }, n: { type: 'integer' } } },
    indexes: [{ name: 'by_s', path: '$.s' }, { name: 'by_e', path: '$.e', unique: true }, { name: 'by_gs', path: ['$.g', '$.s'] },
      { name: 'by_u', path: '$.u' }, { name: 'by_b', path: '$.b' }, { name: 'by_w', path: '$.w' }, { name: 'on', path: '$.s', where: { $eq: ['$.w', 'on'] } }] },
  },
  entities: {
    Item: { schema: { type: 'object', properties: { id: KEY, s: { ...TEXT, 'x-entity': { index: true } }, e: { ...TEXT, 'x-entity': { unique: true } }, g: TEXT, n: { type: 'integer' } } },
      indexes: [{ name: 'by_g', path: ['$.g', '$.n'] }, { name: 'few', path: '$.g', where: { $eq: ['$.s', 'abc'] } }] },
    Tag: { schema: { type: 'object', properties: { id: KEY, t: { ...TEXT, 'x-entity': { index: true } }, plain: TEXT,
      item: { ...KEY, 'x-entity': { relation: { to: 'Item', kind: 'oneToMany', via: 'item' } } } } } },
  } };
delete /** @type {any} */ (MODEL.entities.Tag.schema.properties).item;

/** Characters no compression shortens. @param {number} length @param {string} [seed] */
const noise = (length, seed = 'n') => {
  let out = '';
  for (let i = 0; out.length < length; i++) out += createHash('sha256').update(`${seed}${i}`).digest('base64');
  return out.slice(0, length);
};
const P127 = noise(127, 'p'), P128 = `${P127}m`, HIGH = '\u{1F600}'.repeat(127);
/** Strings about a prefix's length, those that share one, and those no index entry holds. */
const STRINGS = ['', 'a', 'ab', 'abc', 'abd', 'b', 'é', 'z\u{1F600}', '\\', '\\x41', '\\\\', 'a\\b', "it's \"q\"", '%_', P127, P128, `${P128}a`, `${P128}b`, `${P128}${noise(4000, 'x')}`,
  `${P128}${noise(4000, 'y')}`, `${P127}é`, `${P127}éa`, HIGH, `${HIGH}\u{1F601}`, `${HIGH}\u{1F601}a`, `\\${noise(5000, 'z')}`, 'y'.repeat(9000), `${'y'.repeat(9000)}z`];
/** What each read compares with: a string of every kind above, and near ones no row holds. */
const PROBES = ['ab', 'abc', 'abcd', 'é', '\\', '\\x41', P127, P128, `${P128}a`, `${P128}aa`, `${P128}${noise(4000, 'x')}`, HIGH, `${HIGH}\u{1F601}`, 'y'.repeat(9000), 'yy'];

/** @param {any} store @param {string[]} [strings] */
async function fill(store, strings = STRINGS) {
  const c = store.collection('c'), item = store.entity('Item'), tag = store.entity('Tag');
  let at = 0;
  for (let round = 0; round < 2; round++) {
    for (const s of [...strings, undefined]) {
      const i = at++;
      const n = (i * 7) % 11;
      await c.insert({ id: `d${String(i).padStart(3, '0')}`, n, ...(s === undefined ? {} : { s, u: i % 3 === 0 ? i : s, g: i % 2 ? 'left' : P128 + 'same' }),
        ...(round === 0 && s !== undefined ? { e: s } : {}), w: i % 2 ? 'on' : 'off', b: `b${n}` });
      item.create({ id: `i${String(i).padStart(3, '0')}`, n, ...(s === undefined ? {} : { s, g: i % 2 ? 'left' : P128 + 'same' }), ...(round === 0 && s !== undefined ? { e: s } : {}) });
      if (round === 0 || i % 4 === 0) tag.create({ id: `t${String(i).padStart(3, '0')}`, ...(s === undefined ? {} : { t: s, plain: s }) });
    }
  }
  await store.saveChanges();
}

const over = (/** @type {string} */ root, /** @type {any} */ where, /** @type {any} */ rest = {}) => ({ $for: { it: root }, ...(where === null ? {} : { $where: where }), ...rest, $return: '$it.id' });
const window = (/** @type {any} */ phrase, /** @type {number} */ from, /** @type {number} */ count) => ({ $subsequence: [phrase, from, count] });

/** Every read the two engines answer alike: name, then the call. @returns {[string, (store: any) => any][]} */
function reads() {
  /** @type {[string, (store: any) => any][]} */
  const out = [];
  const ask = (/** @type {string} */ name, /** @type {string} */ root, /** @type {any} */ document, /** @type {any} */ options = undefined) =>
    out.push([name, (store) => (root === 'c' ? store.collection('c').execute(document, options) : store.execute(document, options))]);
  for (const [root, path, members] of /** @type {[string, string, string[]][]} */ ([['c', '$[*]', ['s', 'u', 'e']], ['Item', '$.Item[*]', ['s', 'e']]])) {
    for (const member of members) {
      const read = `$it.${member}`;
      PROBES.forEach((probe, i) => {
        for (const op of ['$eq', '$ne', '$lt', '$le', '$gt', '$ge']) {
          ask(`${root}.${member} ${op} literal ${i}`, root, over(path, { [op]: [read, probe] }));
          ask(`${root}.${member} ${op} external ${i}`, root, over(path, { [op]: [read, '$x'] }), { externals: { x: probe } });
        }
        ask(`${root}.${member} not eq ${i}`, root, over(path, { $not: { $eq: [read, '$x'] } }), { externals: { x: probe } });
        if (member !== 'u') ask(`${root}.${member} starts with ${i}`, root, over(path, { '$starts-with': [read, probe] }));
        ask(`${root}.${member} among ${i}`, root, over(path, { $eq: [read, { $seq: [probe, PROBES[(i + 1) % PROBES.length], 'nothing'] }] }));
        ask(`${root}.${member} among bound ${i}`, root, over(path, { $eq: [read, '$xs[*]'] }), { externals: { xs: [probe, PROBES[(i + 2) % PROBES.length]] } });
        ask(`${root}.${member} pairs ${i}`, root, over(path, { $or: [{ $and: [{ $eq: [read, probe] }, { $eq: ['$it.n', 3] }] },
          { $and: [{ $eq: [read, PROBES[(i + 1) % PROBES.length]] }, { $eq: ['$it.n', 7] }] }, { $and: [{ $eq: [read, 'abc'] }, { $eq: ['$it.n', 0] }] }] }));
      });
      for (const $dir of ['asc', 'desc']) {
        for (const $empty of ['least', 'greatest']) {
          if (member === 'u') continue;
          for (const [from, count] of [[0, 3], [0, 17], [5, 9], [15, 8], [40, 30], [0, 200]]) {
            ask(`${root} by ${member} ${$dir} ${$empty} ${from}+${count}`, root, window(over(path, null, { $orderby: [{ $key: read, $dir, $empty }] }), from, count));
            ask(`${root} by ${member} ${$dir} ${$empty} then n ${from}+${count}`, root,
              window(over(path, { $ge: ['$it.n', 2] }, { $orderby: [{ $key: read, $dir, $empty }, { $key: '$it.n', $dir: 'desc' }] }), from, count));
          }
          ask(`${root} all by ${member} ${$dir} ${$empty}`, root, over(path, null, { $orderby: [{ $key: read, $dir, $empty }] }));
        }
      }
      if (root === 'c' && member !== 'u') {
        for (const fold of ['$min', '$max']) {
          ask(`${fold} of ${member}`, root, { [fold]: { $for: { it: path }, $return: read } });
          ask(`${fold} of ${member} below`, root, { [fold]: { $for: { it: path }, $where: { $lt: [read, `${P128}b`] }, $return: read } });
          ask(`${fold} of ${member} of none`, root, { [fold]: { $for: { it: path }, $where: { $eq: ['$it.n', 99] }, $return: read } });
        }
      }
    }
    ask(`${root} by g then s`, root, window(over(path, { $eq: ['$it.g', `${P128}same`] }, { $orderby: ['$it.s'] }), 0, 6));
    ask(`${root} by g then n`, root, window(over(path, null, { $orderby: ['$it.g', '$it.n'] }), 3, 6));
    ask(`${root} counted window`, root, { $count: window(over(path, null, { $orderby: ['$it.s'] }), 3, 6) });
  }
  ask('c under its condition', 'c', over('$[*]', { $and: [{ $eq: ['$it.w', 'on'] }, { $ge: ['$it.s', P128] }] }));
  ask('Item under a condition on a long column', 'Item', over('$.Item[*]', { $and: [{ $eq: ['$it.s', 'abc'] }, { $eq: ['$it.g', 'left'] }] }));
  for (const op of ['$eq', '$lt']) {
    ask(`Item joins Tag ${op}`, 'Item', { $for: { i: '$.Item[*]', t: '$.Tag[*]' }, $where: { [op]: ['$i.s', '$t.t'] }, $return: ['$i.id', '$t.id'] });
    ask(`Tag joins Item ${op} over a column no index keys`, 'Item', { $for: { i: '$.Item[*]', t: '$.Tag[*]' }, $where: { [op]: ['$i.s', '$t.plain'] }, $return: ['$i.id', '$t.id'] });
  }
  ask('a join read by its own key too', 'Item', { $for: { i: '$.Item[*]', t: '$.Tag[*]' }, $where: { $eq: ['$i.e', '$t.t'] }, $orderby: ['$i.s'], $return: ['$i.id', '$t.id'] });
  for (const desc of [false, true]) {
    const orderBy = desc ? { $key: '$it.s', $dir: 'desc' } : '$it.s';
    out.push([`Item loads by s ${desc}`, (store) => store.entity('Item').asNoTracking().load({ orderBy, take: 7, skip: 4 })]);
    out.push([`Item loads all by s ${desc}`, (store) => store.entity('Item').asNoTracking().load({ orderBy })]);
    out.push([`Item loads above by s ${desc}`, (store) => store.entity('Item').asNoTracking().load({ where: { $ge: ['$it.s', P128] }, orderBy, take: 9 })]);
    for (const member of ['s', 'e']) {
      for (const $empty of ['least', 'greatest']) {
        out.push([`Item pages by ${member} ${desc} ${$empty}`, async (store) => {
          const ids = [];
          let after;
          do {
            const page = await store.entity('Item').page({ orderBy: { $key: `$it.${member}`, $dir: desc ? 'desc' : 'asc', $empty } }, { limit: 7, ...(after === undefined ? {} : { after }) });
            ids.push(...page.items.map((/** @type {any} */ item) => item.id));
            after = page.hasMore ? page.continuation : undefined;
          } while (after !== undefined);
          return ids;
        }]);
      }
    }
    out.push([`Item cursor by s ${desc}`, async (store) => {
      const ids = [];
      for await (const id of store.entity('Item').cursor(window(over('$.Item[*]', null, { $orderby: [orderBy] }), 2, 11))) ids.push(id);
      return ids;
    }]);
    out.push([`c cursor by s ${desc}`, async (store) => {
      const ids = [];
      for await (const id of store.collection('c').query(window(over('$[*]', null, { $orderby: [orderBy] }), 2, 11))) ids.push(id);
      return ids;
    }]);
  }
  return out;
}

/** SQLite's answer to each read, over some strings. @param {string[]} [strings] */
async function expected(strings = STRINGS) {
  const store = await openStore(MODEL, { driver: nodeDriver(':memory:') });
  try {
    await fill(store, strings);
    const answers = new Map();
    for (const [name, read] of reads()) answers.set(name, await read(store));
    return answers;
  }
  finally { await store.close(); }
}

/** @param {any} store @param {Map<string, any>} answers */
async function answersAlike(store, answers) {
  for (const [name, read] of reads()) assert.deepEqual(await read(store), answers.get(name), name);
}

/** Open a store, hand it to `body`, close it. @param {any} model @param {any} driver @param {(store: any) => any} body */
async function opened(model, driver, body) {
  const store = await openStore(model, { driver });
  try { return await body(store); }
  finally { await store.close(); }
}

/**
 * Create again, over whole strings as an earlier release did, the indexes
 * that key a prefix and whose name passes.
 * @param {any} context @param {(name: string) => boolean} which
 */
async function respelledWhole({ pool, schema }, which) {
  for (const { indexname, indexdef } of (await pool.query('SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1', [schema])).rows) {
    if (!indexdef.includes('"left"(') || !which(indexname)) continue;
    // a unique one's digests stand last, the key of a kind is an expression under the collation
    const whole = indexdef.replace(/, \(\s*CASE\s+WHEN \(char_length\([\s\S]*\)$/, ')').replace(/"left"\(([\s\S]+?), 128\)/g, '$1');
    await pool.query(`DROP INDEX "${schema}"."${indexname}"`);
    await pool.query(whole);
  }
}

/** The indexes of a schema but its primary keys, as the server spells them. @param {any} context @returns {Promise<string[]>} */
const created = async ({ pool, schema }) => (await pool.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname NOT LIKE $2 ORDER BY indexname', [schema, '%pkey'])).rows
  .map((/** @type {any} */ row) => String(row.indexdef).split(`${schema}.`).join('').replace(' USING btree', '').replace(/\s+/g, ' '));

/**
 * A pool that keeps the reads it is asked, and their parameters.
 * @param {any} pool
 * @returns {{ pool: any, asked: { text: string, values: any[] }[] }}
 */
function watched(pool) {
  /** @type {{ text: string, values: any[] }[]} */
  const asked = [];
  const query = (/** @type {any} */ client) => (/** @type {any} */ text, /** @type {any} */ values, /** @type {any[]} */ ...rest) => {
    const sql = typeof text === 'string' ? text : text.text;
    const read = /^(?:DECLARE .*? FOR )?((?:SELECT|WITH)\b[\s\S]*)$/.exec(sql);
    if (read !== null) asked.push({ text: read[1], values: (typeof text === 'string' ? values : text.values) ?? [] });
    return client.query(text, values, ...rest);
  };
  const over = (/** @type {any} */ target) => new Proxy(target, { get: (of, key) => {
    if (key === 'query') return query(of);
    if (key === 'connect') return async () => over(await of.connect());
    const value = of[key];
    return typeof value === 'function' ? value.bind(of) : value;
  } });
  return { pool: over(pool), asked };
}

/** The plan of each statement a read asks, where a whole scan is the last resort. @param {any} context @param {{ text: string, values: any[] }[]} asked */
async function plans({ pool, schema }, asked) {
  const client = await pool.connect();
  try {
    await client.query('SELECT set_config($1, $2, false)', ['search_path', schema]);
    await client.query('SET enable_seqscan = off');
    const out = [];
    for (const { text, values } of asked) {
      out.push((await client.query(`EXPLAIN (COSTS OFF) ${text}`, values)).rows.map((/** @type {any} */ row) => row['QUERY PLAN']).join('\n'));
    }
    return out;
  }
  finally {
    await client.query('RESET ALL');
    client.release();
  }
}

/** The strings an index entry over the whole string holds. */
const SHORT = STRINGS.filter((s) => s.length < 1000 || /^y+z?$/.test(s));
/** The indexes of {@link MODEL} as this release creates them, a digest as `DIGEST`. */
const DIGEST = /\( CASE WHEN \(char_length\((\w+)\) > 128\) THEN sha256\(decode\(replace\(\1, chr\(92\), repeat\(chr\(92\), 2\)\), 'escape'::text\)\) ELSE decode\(''::text, 'escape'::text\) END\)/g;
const TEXT_KIND = 'CASE WHEN (jsonb_typeof((doc #> \'{u}\'::text[])) = \'string\'::text) THEN (doc #>> \'{u}\'::text[]) ELSE NULL::text END COLLATE "C"';
const CREATED = [
  'CREATE INDEX "Item_by_g" ON "Item" ("left"(g, 128) NULLS FIRST, n NULLS FIRST, rid)',
  'CREATE UNIQUE INDEX "Item_e" ON "Item" ("left"(e, 128) NULLS FIRST, DIGEST(e))',
  'CREATE INDEX "Item_few" ON "Item" ("left"(g, 128) NULLS FIRST, rid) WHERE (s = \'abc\'::text)',
  'CREATE INDEX "Item_s" ON "Item" ("left"(s, 128) NULLS FIRST, rid)',
  'CREATE INDEX "Tag_t" ON "Tag" ("left"(t, 128) NULLS FIRST, rid)',
  'CREATE INDEX c_by_b ON c (gx_b NULLS FIRST, rid)',
  'CREATE UNIQUE INDEX c_by_e ON c ("left"(gx_e, 128) NULLS FIRST, DIGEST(gx_e))',
  'CREATE INDEX c_by_gs ON c ("left"(gx_g, 128) NULLS FIRST, "left"(gx_s, 128) NULLS FIRST, rid)',
  'CREATE INDEX c_by_s ON c ("left"(gx_s, 128) NULLS FIRST, rid)',
  'CREATE INDEX c_by_u ON c (gx_u)',
  `CREATE INDEX "c_by_u$text" ON c ("left"(( ${TEXT_KIND}), 128))`,
  'CREATE INDEX c_by_w ON c (gx_w NULLS FIRST, rid)',
  'CREATE INDEX c_on ON c ("left"(gx_s, 128) NULLS FIRST, rid) WHERE (gx_w = \'on\'::text)',
];
/** The same, their digests named. @param {any} context */
const named = async (context) => (await created(context)).map((sql) => sql.replace(DIGEST, 'DIGEST($1)'));

/** Open a connection of the engine, hand it to `body`, close it. @param {any} context @param {(connection: any) => any} body */
async function withDriver(context, body) {
  const connection = await context.driver().open();
  try { return await body(connection); }
  finally { await connection.close(); }
}
/** @param {any} context @param {any} model */
const upgradeOf = (context, model) => withDriver(context, (connection) => planColumnUpgrade(connection, model));

/**
 * Apply the last link of a chain through a shadow, and prove it.
 * @param {any} context @param {any[]} chain @param {any} from - the chain's first model @param {any} to
 */
async function linked(context, chain, from, to) {
  const shadow = `${context.schema}_shadow`;
  await context.pool.query(`CREATE SCHEMA "${shadow}"`);
  try {
    assert.deepEqual((await migrate({ driver: context.driver() }, chain, { baseline: from, model: to,
      shadowDriver: postgresDriver(context.pool, { schema: shadow }) })).applied, [chain.at(-1).id]);
  }
  finally { await context.pool.query(`DROP SCHEMA "${shadow}" CASCADE`); }
}

/** A read of {@link reads}, what a plan of its statements shows, and how many it asks. @type {Record<string, [RegExp, number]>} */
const SEEKS = {
  'c.s $eq literal 0': [/Index Scan using c_by_s on c\n +Index Cond: \("left"\(gx_s, 128\) = 'ab'::text\)/, 1],
  'c.s $eq literal 10': [/Index Cond: \("left"\(gx_s, 128\) = '/, 1],
  'c.s $eq external 10': [/Index Cond: \("left"\(gx_s, 128\) = '/, 1],
  'c.s $lt literal 10': [/Index Cond: \("left"\(gx_s, 128\) <= '/, 1],
  'c.s $gt external 10': [/Index Cond: \("left"\(gx_s, 128\) >= '/, 1],
  'c.s starts with 1': [/Index Cond: \(\("left"\(gx_s, 128\) >= 'abc'::text\) AND \("left"\(gx_s, 128\) < 'abd'::text\)\)/, 1],
  'c.s among 0': [/Index Scan using c_by_s on c\n +Index Cond: \("left"\(gx_s, 128\) = /, 1],
  'c.s among bound 9': [/Index Cond: \("left"\(gx_s, 128\) = ANY/, 1],
  'c.s pairs 9': [/Index Cond: \("left"\(gx_s, 128\) = ANY/, 1],
  'c.e $eq external 10': [/Index Scan using c_by_e on c\n +Index Cond: \("left"\(gx_e, 128\) = '/, 1],
  'c.u $eq external 10': [/Index Cond: \("left"\(\(\s*CASE WHEN .*, 128\) = '/, 1],
  // a column an index's condition reads is compared whole too, which proves the condition
  'Item.s $eq literal 0': [/Filter: \(s = 'ab'::text COLLATE "C"\)[\s\S]*Index Cond: \("left"\(s, 128\) = 'ab'::text COLLATE "C"\)/, 1],
  'Item.e $eq external 10': [/Index Cond: \("left"\(e, 128\) = '/, 1],
  'Item.s among bound 9': [/Index Cond: \("left"\(s, 128\) = "left"\(/, 1],
  'c by s asc least 0+3': [/Limit\n +-> +Index Scan using c_by_s on c/, 1],
  // the greatest strings tie past the prefix
  'c by s desc least 0+3': [/Presorted Key: \("left"\(c_1.gx_s, 128\)\)\n +-> +Index Scan Backward using c_by_s on c/, 2],
  'c by s asc least 0+17': [/Limit\n +-> +Index Scan using c_by_s on c[\s\S]*Presorted Key: \("left"\(gx_s, 128\)\)\n +-> +Index Scan using c_by_s on c/, 2],
  'Item by s asc least 0+3': [/Limit\n +-> +Index Scan using "Item_s" on "Item"/, 1],
  'Item loads by s false': [/Limit\n +-> +Index Scan using "Item_s" on "Item"/, 2],
  'Item pages by s false least': [/Presorted Key: \("left"\(s, 128\)\)\n +-> +Index Scan using "Item_s" on "Item"/, 9],
  'Item joins Tag $eq': [/(Merge|Index) Cond: \("left"\((t0\.)?s, 128\) = "left"\(t1\.t, 128\)\)/, 1],
  '$max of s': [/Index Scan Backward using c_by_s on c/, 1],
  'Item under a condition on a long column': [/Index Scan using "Item_few" on "Item"/, 1],
};

describe('a string no schema bounds, under an index on PostgreSQL', () => {
  it('is written at any length, and every read answers as SQLite does', { skip }, () => withPostgres(async (context) => {
    await opened(MODEL, context.driver(), (store) => fill(store));
    const answers = await expected();
    await opened(MODEL, context.driver(), (store) => answersAlike(store, answers));
    assert.deepEqual(await named(context), CREATED);
  }));

  it('keys a prefix on a table this release created alone: one an earlier release created answers as it did, over whole strings, until its upgrade', { skip }, () => withPostgres(async (context) => {
    await opened(MODEL, context.driver(), () => {});
    await respelledWhole(context, () => true);
    await opened(MODEL, context.driver(), (store) => fill(store, SHORT));
    const answers = await expected(SHORT);
    await opened(MODEL, context.driver(), (store) => answersAlike(store, answers));
    // each statement reads the whole string, which those indexes key
    const { pool, asked } = watched(context.pool);
    const all = new Map(reads());
    await opened(MODEL, postgresDriver(pool, { schema: context.schema }), async (store) => {
      for (const name of Object.keys(SEEKS)) {
        asked.length = 0;
        await /** @type {any} */ (all.get(name))(store);
        assert.ok(asked.length > 0 && asked.every(({ text }) => !text.includes('left(')), `${name}: ${asked.map(({ text }) => text).join('; ')}`);
      }
    });
    assert.ok((await created(context)).every((sql) => !sql.includes('"left"(')), 'nothing was altered');
    await opened(MODEL, context.driver(), async (store) => {
      await assert.rejects(store.collection('c').insert({ id: 'long', s: noise(4000) }), { code: 'JD2005' });
    });
  }));

  it('creates an index an earlier release created again by `planColumnUpgrade`, once, and answers over some of each', { skip }, () => withPostgres(async (context) => {
    await opened(MODEL, context.driver(), (store) => fill(store, SHORT));
    const answers = await expected(SHORT);
    /** @type {any[]} */
    const chain = [];
    // some of a table's indexes over whole strings and some over prefixes, either way about
    for (const which of [/_s$|"?Item_e|u\$text/, /_gs$|_by_g$|c_by_e|Tag_t|few|c_on/]) {
      await respelledWhole(context, (name) => which.test(name));
      const mixed = await named(context);
      assert.notDeepEqual(mixed, CREATED);
      await opened(MODEL, context.driver(), (store) => answersAlike(store, answers));
      assert.deepEqual(await named(context), mixed);
      const { migration } = await upgradeOf(context, MODEL);
      chain.push(migration);
      await linked(context, chain, MODEL, MODEL);
      assert.deepEqual(await named(context), CREATED);
    }
    await respelledWhole(context, () => true);
    const { migration, report } = await upgradeOf(context, MODEL);
    assert.deepEqual(report.upgraded, ['c.c_by_e', 'c.c_by_gs', 'c.c_by_s', 'c.c_on', 'c.c_by_u$text', 'Item.Item_by_g', 'Item.Item_e', 'Item.Item_few', 'Item.Item_s', 'Tag.Tag_t']);
    assert.deepEqual(migration.steps.slice(4, 6).map((/** @type {any} */ step) => [step.sql, step.note]), [
      ['DROP INDEX "c_by_s"', "drop the index 'c_by_s' on 'c' an earlier release created"],
      ['CREATE INDEX "c_by_s" ON "c" (left("gx_s", 128) NULLS FIRST, "rid")',
        "create the index 'c_by_s' on 'c' again over the first 128 characters of each string the model does not bound, as a fresh store creates it"]]);
    chain.push(migration);
    await linked(context, chain, MODEL, MODEL);
    assert.deepEqual(await named(context), CREATED);
    const again = await upgradeOf(context, MODEL);
    assert.deepEqual([again.migration.steps, again.report.upgraded], [[], []]);
    await opened(MODEL, context.driver(), async (store) => {
      await answersAlike(store, answers);
      await store.collection('c').insert({ id: 'long', s: noise(9000), e: noise(9000), u: noise(9000), g: noise(9000) });
    });
  }));

  it('seeks, orders and pairs by the prefix, and reads a window again by the whole string where its rows tie past it', { skip }, () => withPostgres(async (context) => {
    await opened(MODEL, context.driver(), (store) => fill(store));
    const { pool, asked } = watched(context.pool);
    /** What a read asks, and the plan of each statement. @type {Map<string, { plan: string, statements: number }>} */
    const read = new Map();
    const all = new Map(reads());
    const wanted = Object.keys(SEEKS);
    /** @type {Map<string, { text: string, values: any[] }[]>} */
    const statements = new Map();
    await opened(MODEL, postgresDriver(pool, { schema: context.schema }), async (store) => {
      for (const name of wanted) {
        asked.length = 0;
        await /** @type {any} */ (all.get(name))(store);
        statements.set(name, [...asked]);
      }
    });
    for (const [name, sent] of statements) read.set(name, { plan: (await plans(context, sent)).join('\n'), statements: sent.length });
    for (const [name, [pattern, count]] of Object.entries(SEEKS)) {
      const { plan, statements: many } = /** @type {any} */ (read.get(name));
      assert.match(plan, pattern, `${name}: ${plan}`);
      assert.equal(many, count, name);
    }
  }));

  it('asks a window of short strings once, and one that holds a longer string again, read by a cursor to its end or not', { skip }, () => withPostgres(async (context) => {
    const orderBy = '$it.s', rows = Array.from({ length: 12 }, (_, i) => ({ id: `r${String(i).padStart(2, '0')}`, s: `${P128.slice(0, 100)}${i * 7 % 12}` }));
    const query = window(over('$.Item[*]', null, { $orderby: [orderBy] }), 2, 5);
    /** Each read's ids, and no name of the store's own among what it answers. @param {any} store @returns {[any, () => Promise<any[]>][]} */
    const reading = (store) => {
      const item = store.entity('Item');
      const all = async (/** @type {any} */ cursor, stop = Infinity) => {
        const out = [];
        for await (const read of cursor) {
          out.push(read);
          if (out.length === stop) break;
        }
        return out;
      };
      const entities = (/** @type {any[]} */ read) => read.map((each) => { assert.deepEqual(Object.keys(each).sort(), ['id', 's']); return each.id; });
      const bound = window(over('$.Item[*]', { $ge: ['$it.s', '$x'] }, { $orderby: [orderBy] }), 2, 5);
      return [[0, async () => all(item.cursor(query))], [0, async () => all(item.cursor(bound, { externals: { x: '' } }))], [3, async () => all(item.cursor(query), 2)],
        [0, async () => entities(await all(item.loadCursor({ orderBy, skip: 2, take: 5 })))], [3, async () => entities(await all(item.loadCursor({ orderBy, skip: 2, take: 5 }), 2))],
        [0, async () => entities(await item.asNoTracking().load({ orderBy, skip: 2, take: 5 }))]];
    };
    const { pool, asked } = watched(context.pool);
    await opened(MODEL, postgresDriver(pool, { schema: context.schema }), async (store) => {
      const expect = (/** @type {any[]} */ sorted) => sorted.sort((a, b) => (a.s < b.s ? -1 : 1)).slice(2, 7).map((row) => row.id);
      for (const row of rows) store.entity('Item').create(row);
      await store.saveChanges();
      for (const long of [false, true]) {
        // a string past the prefix among the window's
        if (long) { rows.push({ id: 'long', s: `${P128.slice(0, 100)}1${'z'.repeat(200)}` }); store.entity('Item').create(rows.at(-1)); await store.saveChanges(); }
        for (const [less, read] of reading(store)) {
          asked.length = 0;
          const ids = await read();
          assert.deepEqual(ids, expect([...rows]).slice(0, 5 - less));
          assert.equal(asked.filter(({ text }) => / FROM "Item" /.test(text)).length, long ? 2 : 1, asked.map(({ text }) => text).join('\n'));
        }
      }
    });
  }));

  it('refuses a duplicate of any length in a unique index, and tells apart strings that differ past the prefix', { skip }, () => withPostgres(async (context) => {
    await opened(MODEL, context.driver(), async (store) => {
      const c = store.collection('c');
      for (const [at, e] of STRINGS.entries()) await c.insert({ id: `k${at}`, e });
      for (const [at, e] of STRINGS.entries()) await assert.rejects(c.insert({ id: `again${at}`, e }), { code: 'JD2005' }, String(at));
      // the columns a refused write names, and a conflict target that names one
      const of = (/** @type {number} */ at, /** @type {string} */ id) => ({ id, e: STRINGS[at], doc: '{}' });
      for (const [at, e] of STRINGS.entries()) {
        await store.relational.execute({ op: 'insert', table: 'Item', values: of(at, `k${at}`) });
        await assert.rejects(store.relational.execute({ op: 'insert', table: 'Item', values: of(at, 'again') }),
          (/** @type {any} */ error) => error.code === 'JD2005' && error.unique === true && JSON.stringify(error.columns) === '["e"]', e);
        await store.relational.execute({ op: 'insert', table: 'Item', values: of(at, 'other'), conflict: { target: ['e'], action: 'update', set: { s: 'met' } } });
      }
      assert.equal(await store.execute({ $count: over('$.Item[*]', { $eq: ['$it.s', 'met'] }) }), STRINGS.length);
      // a key with no string is no duplicate of another
      await c.insert({ id: 'none' });
      await c.insert({ id: 'neither' });
    });
  }));

  it('keys a bounded member whole, and rebuilds an index a link bounds or unbounds', { skip }, () => withPostgres(async (context) => {
    /** @param {any} bound */
    const model = (bound) => ({ $model: '0.1',
      collections: { c: { key: '/id', schema: { type: 'object', properties: { id: TEXT, s: { ...TEXT, ...bound } } }, indexes: [{ name: 'by_s', path: '$.s' }] } },
      entities: { Item: { schema: { type: 'object', properties: { id: KEY, s: { ...TEXT, ...bound, 'x-entity': { unique: true } } } } } } });
    const WHOLE = ['CREATE UNIQUE INDEX "Item_s" ON "Item" (s NULLS FIRST)', 'CREATE INDEX c_by_s ON c (gx_s NULLS FIRST, rid)'];
    const PREFIX = ['CREATE UNIQUE INDEX "Item_s" ON "Item" ("left"(s, 128) NULLS FIRST, DIGEST(s))', 'CREATE INDEX c_by_s ON c ("left"(gx_s, 128) NULLS FIRST, rid)'];
    for (const bound of [{ maxLength: 128 }, { format: 'date' }, { format: 'date-time' }, { format: 'time' }, { format: 'uuid' }, { enum: ['a', 'b'] }, { const: 'a' }]) {
      await opened(model(bound), context.driver(), () => {});
      assert.deepEqual(await named(context), WHOLE, JSON.stringify(bound));
      await context.pool.query(`DROP SCHEMA "${context.schema}" CASCADE; CREATE SCHEMA "${context.schema}"`);
    }
    for (const bound of [{ maxLength: 129 }, { format: 'email' }, { minLength: 1 }, { pattern: '^a{1,5}$' }, {}]) {
      await opened(model(bound), context.driver(), () => {});
      assert.deepEqual(await named(context), PREFIX, JSON.stringify(bound));
      await context.pool.query(`DROP SCHEMA "${context.schema}" CASCADE; CREATE SCHEMA "${context.schema}"`);
    }
    await opened(model({ maxLength: 128 }), context.driver(), () => {});
    /** @type {any[]} */
    const chain = [];
    for (const [from, to, held] of /** @type {[any, any, string[]][]} */ ([[{ maxLength: 128 }, { maxLength: 129 }, PREFIX], [{ maxLength: 129 }, {}, PREFIX], [{}, { maxLength: 10 }, WHOLE]])) {
      const { migration } = planMigration(model(from), model(to), { dialect: postgresDialect() });
      // no stored value breaks the bound, so there is no document to change
      chain.push({ ...migration, steps: migration.steps.filter((/** @type {any} */ step) => step.draft !== true) });
      await linked(context, chain, model({ maxLength: 128 }), model(to));
      assert.deepEqual(await named(context), held, JSON.stringify([from, to]));
      await opened(model(to), context.driver(), () => {});
      assert.deepEqual((await upgradeOf(context, model(to))).report.upgraded, []);
    }
  }));

  it('reads it back as the index the model declares, and refuses one keyed otherwise', { skip }, () => withPostgres(async (context) => {
    const derived = (await opened(MODEL, context.driver(), (store) => store.introspect())).model;
    assert.deepEqual(derived.collections.c.indexes.map((/** @type {any} */ index) => [index.name, index.path, index.unique === true]), [
      ['by_b', '$.b', false], ['by_e', '$.e', true], ['by_gs', ['$.g', '$.s'], false], ['by_s', '$.s', false], ['by_u', '$.u', false], ['by_w', '$.w', false], ['on', '$.s', false]]);
    assert.deepEqual(derived.collections.c.schema.properties.u, { type: ['number', 'string'] });
    assert.deepEqual(derived.entities.Item.schema.properties.e, { type: 'string', 'x-entity': { unique: true } });
    await opened(derived, context.driver(), () => {});
    for (const [index, spelled, message] of [
      ['c_by_s', 'INDEX c_by_s ON c ("left"(gx_s, 127) NULLS FIRST, rid)', /index 'c_by_s' keys an expression|index 'c_by_s'/],
      ['c_by_s', 'INDEX c_by_s ON c ("left"(gx_s, 128) NULLS FIRST)', /index 'c_by_s' is not the B-tree/],
      ['c_by_s', 'INDEX c_by_s ON c ("left"(gx_s, 128), rid)', /index 'c_by_s' is not the B-tree/],
      ['c_by_s', 'INDEX c_by_s ON c ("left"(gx_g, 128) NULLS FIRST, rid)', /index 'c_by_s' /],
      ['c_by_e', 'UNIQUE INDEX c_by_e ON c ("left"(gx_e, 128) NULLS FIRST)', /index 'c_by_e' is not the B-tree/],
      ['c_by_e', 'UNIQUE INDEX c_by_e ON c ("left"(gx_e, 128) NULLS FIRST, sha256(decode(gx_e, \'escape\')))', /index 'c_by_e' /],
      ['c_by_u$text', 'INDEX "c_by_u$text" ON c (left(doc #>> \'{u}\', 128))', /index 'c_by_u\$text' /],
      ['Item_s', 'INDEX "Item_s" ON "Item" ("left"(s, 128) NULLS FIRST, rid) WHERE s > \'a\'', /index 'Item_s' /],
    ]) {
      const held = (await context.pool.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2', [context.schema, index])).rows[0].indexdef;
      await context.pool.query(`SET search_path TO "${context.schema}"; DROP INDEX "${index}"; CREATE ${spelled}; RESET search_path`);
      await assert.rejects(opened(MODEL, context.driver(), () => {}), (/** @type {any} */ error) => error.code === 'JD0002' && /** @type {RegExp} */ (message).test(error.message), String(spelled));
      await context.pool.query(`SET search_path TO "${context.schema}"; DROP INDEX "${index}"; ${held}; RESET search_path`);
    }
    await opened(MODEL, context.driver(), () => {});
  }));

  it('opens the model it reads back of an index over a bounded member and one nothing bounds, and answers as the model does', { skip }, () => withPostgres(async (context) => {
    const short = { type: 'string', maxLength: 40 }, union = { type: ['number', 'string'] };
    const indexes = [{ name: 'by_gb', path: ['$.g', '$.b'] }, { name: 'by_bg', path: ['$.b', '$.g'] }, { name: 'by_bh', path: ['$.b', '$.h'], unique: true },
      { name: 'by_xbg', path: ['$.x', '$.b', '$.g'] }];
    const model = { $model: '0.1',
      collections: { c: { key: '/id', schema: { type: 'object', properties: { id: TEXT, g: TEXT, h: TEXT, b: short, x: { type: 'number' }, u: union } },
        indexes: [...indexes, { name: 'by_bxg', path: ['$.b', '$.x', '$.g'], doubleOrder: true }, { name: 'by_bu', path: ['$.b', '$.u'], unique: true }, { name: 'by_hbu', path: ['$.h', '$.b', '$.u'], unique: true }] } },
      entities: { Item: { schema: { type: 'object', properties: { id: KEY, g: TEXT, h: TEXT, b: short, x: { type: 'number' } } }, indexes } } };
    const orders = ['$it.g', ['$it.b', '$it.g'], ['$it.x', '$it.b', '$it.g']];
    const reading = async (/** @type {any} */ store) => {
      const out = [];
      for (const [root, set] of [['$[*]', store.collection('c')], ['$.Item[*]', store]]) {
        for (const x of PROBES) for (const where of [{ $eq: ['$it.g', x] }, { $and: [{ $eq: ['$it.b', 'b1'] }, { $ge: ['$it.g', x] }] }, { $and: [{ $eq: ['$it.b', 'b1'] }, { $eq: ['$it.h', x] }] }])
          out.push(await set.execute(over(root, where, { $orderby: ['$it.id'] })));
        for (const order of orders) out.push(await set.execute(window(over(root, null, { $orderby: [order].flat().concat('$it.id') }), 2, 30)));
      }
      for (const u of ['ab', P128, 3]) out.push(await store.collection('c').execute(over('$[*]', { $and: [{ $eq: ['$it.b', 'b1'] }, { $eq: ['$it.u', u] }] }, { $orderby: ['$it.id'] })));
      return out;
    };
    const { derived, answered } = await opened(model, context.driver(), async (store) => {
      for (const [at, text] of STRINGS.entries()) for (const b of ['b1', 'b2']) {
        const row = { id: `${b}${at}`, b, g: STRINGS[(at * 5) % STRINGS.length], h: text, x: at % 3 };
        await store.collection('c').insert({ ...row, u: at % 4 === 0 ? at : text });
        store.entity('Item').create(row);
      }
      await store.saveChanges();
      return { derived: (await store.introspect()).model, answered: await reading(store) };
    });
    assert.ok(answered.some((ids) => ids.length > 1));
    /** @type {any} */
    let written;
    await opened(derived, context.driver(), async (store) => {
      assert.deepEqual(await reading(store), answered);
      for (const [at, h] of STRINGS.entries()) {
        await assert.rejects(store.collection('c').insert({ id: `again${at}`, b: 'b1', h }), { code: 'JD2005' }, String(at));
        await store.relational.execute({ op: 'insert', table: 'Item', values: { id: 'other', b: 'b1', h, doc: '{}' }, conflict: { target: ['b', 'h'], action: 'update', set: { g: 'met' } } });
      }
      assert.equal(await store.execute({ $count: over('$.Item[*]', { $eq: ['$it.g', 'met'] }) }), STRINGS.length);
      written = await reading(store);
    });
    // the model read back keys every string by its prefix, which the upgrade creates again where the database does not
    const upgrade = await upgradeOf(context, derived);
    assert.deepEqual(upgrade.report.upgraded, [...['by_bg', 'by_bh', 'by_bu', 'by_bxg', 'by_gb', 'by_hbu', 'by_xbg', 'by_bu$text', 'by_hbu$text', 'by_bxg$double'].map((name) => `c.c_${name}`),
      ...['by_bg', 'by_bh', 'by_gb', 'by_xbg'].map((name) => `Item.Item_${name}`)]);
    await linked(context, [upgrade.migration], derived, derived);
    assert.deepEqual((await upgradeOf(context, derived)).report.upgraded, []);
    const updated = await opened(derived, context.driver(), reading);
    assert.deepEqual(updated, written);
  }));
});
