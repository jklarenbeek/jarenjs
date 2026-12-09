//@ts-check
/**
 * @file Two members compared with each other answer as the engine does on a
 * store that validates nothing, whatever each member holds: a number at a
 * string member, a string that spells a number at a number member, a boolean,
 * a null, an object or an array. Each side's JSON type is tested there, since
 * a SQLite column holds a value of the other kind converted (`7` as `'7'`,
 * `'07'` as `7`) and a PostgreSQL column of one kind holds another as NULL;
 * two objects or two arrays are equal where their JSON is. On a store that
 * validates its writes each member holds its schema's type, so the members'
 * values are compared bare, as before. PostgreSQL's `jsonb` equality is the
 * engine's; SQLite compares the JSON text, so there an object's members in
 * another order differ, where the engine finds them equal.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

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
  { id: 'a1', s: [7], t: [7] }, { id: 'a2', s: [7, 8], t: 7 }];
/** @param {any} where */
const over = (where) => ({ $for: { it: '$[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' });
/** Each comparison, and the ids the engine answers of everything both stores could hold. */
const CASES = {
  strings: [over({ $eq: ['$it.s', '$it.t'] }), ['a1', 'b1', 'h', 'n1', 'o1', 'o2']],
  stringsApart: [over({ $ne: ['$it.s', '$it.t'] }), ['a2', 'f', 'p']],
  stringsOrdered: [over({ $lt: ['$it.s', '$it.t'] }), ['p']],
  stringsOrderedOrEqual: [over({ $ge: ['$it.s', '$it.t'] }), ['h']],
  stringAtNumber: [over({ $eq: ['$it.s', '$it.n'] }), ['g']],
  numbers: [over({ $eq: ['$it.n', '$it.m'] }), ['l']],
  numbersApart: [over({ $ne: ['$it.n', '$it.m'] }), ['b2', 'k', 'p']],
  numbersOrdered: [over({ $le: ['$it.n', '$it.m'] }), ['l', 'p']],
  stringBelowNumber: [over({ $lt: ['$it.s', '$it.n'] }), []],
  negated: [over({ $not: { $eq: ['$it.s', '$it.t'] } }), ['a2', 'b2', 'f', 'g', 'k', 'l', 'p']],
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
 * @param {Set<string>} [differs] - the ids whose native answer is the other one, in every case of two strings
 */
async function answersAlike(c, held, differs = new Set()) {
  for (const [name, [document, ids]] of Object.entries(CASES)) {
    const expected = ids.filter((id) => held.has(id));
    const residual = await c.execute(document, { pushdown: false });
    assert.deepEqual([residual].flat().filter((id) => id !== undefined), expected, `${name}: the residual`);
    const native = await c.execute(document);
    const strings = /^(strings|negated)/.test(name) && !/Ordered/.test(name);
    const flipped = [...differs].filter((id) => strings && held.has(id));
    const answered = [...expected.filter((id) => !flipped.includes(id)), ...flipped.filter((id) => !expected.includes(id))].sort();
    assert.deepEqual([native].flat().filter((id) => id !== undefined), answered, name);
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
      // two objects of the same members in another order are two JSON texts
      await answersAlike(store.collection('u'), ids([...CONFORMING, ...SCALARS, ...STRUCTURES]), new Set(['o1']));
      const plan = await store.collection('c').explain(CASES.strings[0]);
      assert.match(where(plan), /json_type\("doc", '\$\."s"'\) = 'text'/, plan.sql);
    }
    finally { await store.close(); }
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
