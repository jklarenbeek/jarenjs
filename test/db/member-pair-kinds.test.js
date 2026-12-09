//@ts-check
/**
 * @file Two members compared with each other answer as the engine does on a
 * store that validates nothing, whatever each member holds: a number at a
 * string member, a string that spells a number at a number member, a boolean,
 * a null, an object or an array. Each side's JSON type is tested there, since
 * a SQLite column holds a value of the other kind converted (`7` as `'7'`,
 * `'07'` as `7`) and a PostgreSQL column of one kind holds another as NULL;
 * two objects or two arrays are equal as the engine finds them: an object's
 * members in any order, numbers by the double, an array's items in order. On a
 * store that validates its writes each member holds its schema's type, so the
 * members' values are compared bare, as before.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { JarenValidator } from '@jarenjs/validate';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';

const url = process.env.JAREN_PG_URL;
const SCHEMA = { type: 'object', properties: {
  id: { type: 'string' }, s: { type: 'string' }, t: { type: 'string' }, n: { type: 'number' }, m: { type: 'number' } } };
/** `c` reads its members through indexed columns, `u` off the document. */
const MODEL = {
  $model: '0.1',
  collections: {
    c: { key: '/id', schema: SCHEMA, indexes: ['s', 't', 'n', 'm'].map((name) => ({ name: `by_${name}`, path: `$.${name}` })) },
    u: { key: '/id', schema: SCHEMA },
  },
};
/** What both stores hold. */
const CONFORMING = [{ id: 'h', s: 'a', t: 'a' }, { id: 'l', n: 3, m: 3 }, { id: 'p', s: 'b', t: 'c', n: 1, m: 2 }];
/** What only a store that validates nothing holds, of scalars. */
const SCALARS = [{ id: 'f', s: 7, t: '7' }, { id: 'g', s: 7, n: 7 }, { id: 'k', n: '07', m: 7 }, { id: 'n1', s: null, t: null },
  { id: 'b1', s: true, t: true }, { id: 'b2', n: true, m: 1 }];
/** And of objects and arrays, which a SQLite column of a scalar type refuses. */
const STRUCTURES = [{ id: 'o1', s: { a: 1, b: 2 }, t: { b: 2, a: 1 } }, { id: 'o2', s: { a: 1 }, t: { a: 1 } },
  { id: 'a1', s: [7], t: [7] }, { id: 'a2', s: [7, 8], t: 7 }, { id: 'o3', s: { a: 1, b: 2 }, t: { a: 1 } },
  { id: 'o4', s: { a: [1, { x: 'y', z: [null] }] }, t: { a: [1, { z: [null], x: 'y' }] } }, { id: 'o5', s: { a: 1 }, t: { a: 1.5 } },
  { id: 'o6', s: { 'a.b': 1 }, t: { a: { b: 1 } } },
  { id: 'a3', s: [1, 2], t: [2, 1] }, { id: 'a4', s: [[]], t: [{}] }, { id: 'a5', s: [null], t: [] }, { id: 'a6', s: { a: '1' }, t: { a: 1 } },
  { id: 'o8', s: { a: 1 }, t: { a: 1, b: 2 } }];
/** @param {any} where */
const over = (where) => ({ $for: { it: '$[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' });
/** Each comparison, and the ids the engine answers of everything both stores could hold. */
const CASES = {
  strings: [over({ $eq: ['$it.s', '$it.t'] }), ['a1', 'b1', 'h', 'n1', 'o1', 'o2', 'o4']],
  stringsApart: [over({ $ne: ['$it.s', '$it.t'] }), ['a2', 'a3', 'a4', 'a5', 'a6', 'f', 'o3', 'o5', 'o6', 'o8', 'p']],
  stringsOrdered: [over({ $lt: ['$it.s', '$it.t'] }), ['p']],
  stringsOrderedOrEqual: [over({ $ge: ['$it.s', '$it.t'] }), ['h']],
  stringAtNumber: [over({ $eq: ['$it.s', '$it.n'] }), ['g']],
  numbers: [over({ $eq: ['$it.n', '$it.m'] }), ['l']],
  numbersApart: [over({ $ne: ['$it.n', '$it.m'] }), ['b2', 'k', 'p']],
  numbersOrdered: [over({ $le: ['$it.n', '$it.m'] }), ['l', 'p']],
  stringBelowNumber: [over({ $lt: ['$it.s', '$it.n'] }), []],
  negated: [over({ $not: { $eq: ['$it.s', '$it.t'] } }), ['a2', 'a3', 'a4', 'a5', 'a6', 'b2', 'f', 'g', 'k', 'l', 'o3', 'o5', 'o6', 'o8', 'p']],
};

/**
 * Open a store over a driver, validating its writes or not, and write what it holds.
 * @param {any} driver @param {boolean} validating @param {boolean} structures - whether `c` takes an object or an array
 */
async function filled(driver, validating, structures) {
  const validator = new JarenValidator();
  const store = await openStore(MODEL, {
    driver, ...(validating ? { compileSchema: (/** @type {any} */ schema) => validator.compile(schema) } : {}),
  });
  await store.transaction(async (/** @type {any} */ tx) => {
    for (const doc of validating ? CONFORMING : [...CONFORMING, ...SCALARS]) {
      await tx.collection('c').put(doc);
      await tx.collection('u').put(doc);
    }
    if (!validating) for (const doc of STRUCTURES) {
      if (structures) await tx.collection('c').put(doc);
      await tx.collection('u').put(doc);
    }
  });
  return store;
}

/**
 * Every case's answer on one collection: the engine's, and the residual's.
 * @param {any} c @param {Set<string>} held - the ids the collection holds
 */
async function answersAlike(c, held) {
  for (const [name, [document, ids]] of Object.entries(CASES)) {
    const expected = ids.filter((id) => held.has(id));
    const residual = await c.execute(document, { pushdown: false });
    assert.deepEqual([residual].flat().filter((id) => id !== undefined), expected, `${name}: the residual`);
    const native = await c.execute(document);
    assert.deepEqual([native].flat().filter((id) => id !== undefined), expected, name);
    assert.equal((await c.explain(document)).mode, 'native', name);
  }
}

const ids = (/** @type {any[]} */ docs) => new Set(docs.map((doc) => doc.id));
/** A statement's condition, without its projection and its ordering. @param {any} plan */
const where = (plan) => plan.sql.split(' WHERE ')[1].split(' ORDER BY ')[0];

describe('SQLite: two members compared with each other', () => {
  it('answers on a store that validates its writes by the members\' values alone', async () => {
    const store = await filled(nodeDriver(), true, false);
    try {
      for (const name of ['c', 'u']) await answersAlike(store.collection(name), ids(CONFORMING));
      const plan = await store.collection('c').explain(CASES.strings[0]);
      assert.doesNotMatch(where(plan), /json_type\("doc", '\$\."s"'\) = 'text'/, plan.sql);
      assert.doesNotMatch(where(plan), /'object', 'array'/, plan.sql);
    }
    finally { await store.close(); }
  });

  it('answers as the engine does whatever a store that validates nothing holds at either member', async () => {
    const store = await filled(nodeDriver(), false, false);
    try {
      await answersAlike(store.collection('c'), ids([...CONFORMING, ...SCALARS]));
      await answersAlike(store.collection('u'), ids([...CONFORMING, ...SCALARS, ...STRUCTURES]));
      const plan = await store.collection('c').explain(CASES.strings[0]);
      assert.match(where(plan), /json_type\("doc", '\$\."s"'\) = 'text'/, plan.sql);
    }
    finally { await store.close(); }
  });
});

describe('SQLite: two containers another writer spelled', () => {
  it('are equal where the engine reads one value: a number by its double, whatever its digits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jaren-member-pair-'));
    try {
      const path = join(dir, 'store.sqlite');
      const store = await openStore(MODEL, { driver: nodeDriver(), path });
      try {
        const u = store.collection('u');
        for (const id of ['w1', 'w2', 'w3']) await u.insert({ id });
        const db = new DatabaseSync(path);
        try {
          for (const [id, s, t] of [['w1', '{"a":2}', '{"a":2.0}'], ['w2', '[9007199254740993]', '[9007199254740992]'], ['w3', '{"a":2}', '{"a":2.5}']])
            db.exec(`UPDATE "u" SET "doc" = jsonb('{"id":"${id}","s":${s},"t":${t}}') WHERE json_extract("doc", '$.id') = '${id}'`);
        }
        finally { db.close(); }
        for (const [document, expected] of [[CASES.strings[0], ['w1', 'w2']], [CASES.stringsApart[0], 'w3']]) {
          assert.deepEqual(await u.execute(document, { pushdown: false }), expected, 'the residual');
          assert.deepEqual(await u.execute(document), expected);
        }
      }
      finally { await store.close(); }
    }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('PostgreSQL: two members compared with each other', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let admin;
  /** @type {any[]} */
  const pools = [];
  const schemaOf = (/** @type {boolean} */ validating) => `jaren_member_pair_kinds_${validating ? 'v' : 'n'}_${process.pid}`;

  before(async () => {
    const pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
  });
  after(async () => {
    try {
      for (const pool of pools) await pool.end();
      try { for (const validating of [true, false]) await admin.query(`DROP SCHEMA IF EXISTS "${schemaOf(validating)}" CASCADE`); }
      finally { await admin.end(); }
    }
    catch { /* the schemas are the process's own */ }
  });

  for (const validating of [true, false]) {
    it(validating ? 'answers on a store that validates its writes by the members\' values alone'
      : 'answers as the engine does whatever a store that validates nothing holds at either member', async () => {
      const pg = (await import('pg')).default;
      const schema = schemaOf(validating);
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const pool = new pg.Pool({ connectionString: url, max: 1 });
      pools.push(pool);
      const store = await filled(postgresDriver(pool, { schema }), validating, true);
      try {
        const held = validating ? ids(CONFORMING) : ids([...CONFORMING, ...SCALARS, ...STRUCTURES]);
        for (const name of ['c', 'u']) await answersAlike(store.collection(name), held);
        const plan = await store.collection('c').explain(CASES.strings[0]);
        (validating ? assert.doesNotMatch : assert.match)(where(plan), /'object', 'array'/, plan.sql);
      }
      finally { await store.close(); }
    });
  }
});
