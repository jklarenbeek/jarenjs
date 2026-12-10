//@ts-check
/**
 * @file `sql.json`: a member of a JSON document read alike on SQLite and on
 * PostgreSQL through the relational builder, where `json_extract` and
 * `json_type` are SQLite's own and refused on PostgreSQL. Each read answers
 * the same on both engines: a text, a number as a double, a whole number as
 * an integer, a boolean as 1 or 0, a member as JSON text, or its JSON type
 * by one set of names; an absent
 * member, or one of another type than the read, is NULL.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { sql } from '@jarenjs/db/relational';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const c = sql.column;
const MODEL = { $model: '0.1', collections: { notes: { schema: { type: 'object' }, key: '/id', indexes: [] } } };
const document = { price: 12.5, name: 'Ünï "q"', ok: true, no: false, nil: null, tags: ['a', 'b'], dim: { w: 3, h: 4 },
  big: 2 ** 60, 'odd key': 7, 'back\\slash': 8, numbered: { 0: 'zero' },
  // a supplier's shapes: a code that is a string in some rows and a number in
  // others, a decimal price as a string, tags as an array
  codes: ['A-12', 12345, 1.5, 2 ** 60], listPrice: '19.90', id: '12' };
/** The document as stored, with two whole numbers `JSON.stringify` writes otherwise. */
const BODY = `${JSON.stringify(document).slice(0, -1)},"realWhole":12.0,"exponent":1e2}`;
/** Each read, and what every engine answers. @type {[string, any, any, any][]} */
const READS = [
  ['price', '$.price', 'number', 12.5],
  ['name', '$.name', 'text', 'Ünï "q"'],
  ['ok', '$.ok', 'boolean', 1],
  ['no', '$.no', 'boolean', 0],
  ['tag', '$.tags[1]', 'text', 'b'],
  ['width', '$.dim.w', 'number', 3],
  ['height', ['dim', 'h'], 'number', 4],
  ['big', '$.big', 'number', 2 ** 60],
  ['odd', '$."odd key"', 'number', 7],
  ['backslash', '$."back\\\\slash"', 'number', 8],
  ['zeroKey', '$.numbered."0"', 'text', 'zero'],
  // an index reads an array's element and a name an object's member, even
  // where PostgreSQL's path spells the two alike
  ['indexOfObject', '$.numbered[0]', 'text', null],
  ['nameOfArray', '$.tags."1"', 'text', null],
  ['nameOfArrayStep', ['tags', '1'], 'text', null],
  ['missing', '$.missing', 'text', null],
  ['listPrice', '$.listPrice', 'text', '19.90'],
  ['codeNumberAsText', '$.codes[1]', 'text', null],
  ['priceText', '$.price', 'text', null],
  ['nameNumber', '$.name', 'number', null],
  ['okText', '$.ok', 'text', null],
  ['nilJson', '$.nil', 'json', 'null'],
  ['priceType', '$.price', 'type', 'number'],
  ['nameType', '$.name', 'type', 'string'],
  ['okType', '$.ok', 'type', 'boolean'],
  ['nilType', '$.nil', 'type', 'null'],
  ['tagsType', '$.tags', 'type', 'array'],
  ['dimType', '$.dim', 'type', 'object'],
  ['missingType', '$.missing', 'type', null],
  // a whole number however written, within the integers a double holds exactly
  ['widthInteger', '$.dim.w', 'integer', 3],
  ['codeInteger', '$.codes[1]', 'integer', 12345],
  ['realWholeInteger', '$.realWhole', 'integer', 12],
  ['exponentInteger', '$.exponent', 'integer', 100],
  ['priceInteger', '$.price', 'integer', null],
  ['bigInteger', '$.big', 'integer', null],
  ['digitsInteger', '$.id', 'integer', null],
  ['okInteger', '$.ok', 'integer', null],
  ['missingInteger', '$.missing', 'integer', null],
];
/** Read as JSON text: parsed, since each engine spaces it its own way. */
const CONTAINERS = [['tags', '$.tags', ['a', 'b']], ['dim', '$.dim', { w: 3, h: 4 }], ['whole', [], { ...document, realWhole: 12, exponent: 100 }]];

/** @param {any} store */
const readsAlike = async (store) => {
  await store.relational.execute({ op: 'insert', table: 'items', values: { id: 1, body: BODY } });
  const columns = Object.fromEntries(READS.map(([name, path, as]) => [name, sql.json(c('body'), path, as)]));
  assert.deepEqual({ ...(await store.relational.get({ from: 'items', columns })) },
    Object.fromEntries(READS.map(([name, , , expected]) => [name, expected])));
  const json = await store.relational.get({ from: 'items',
    columns: Object.fromEntries(CONTAINERS.map(([name, path]) => [name, sql.json(c('body'), path)])) });
  for (const [name, , expected] of CONTAINERS) assert.deepEqual(JSON.parse(json[name]), expected, name);
  // the text, or a number as its JSON text: one spelling, one answer on every engine
  const textOrNumber = (/** @type {number} */ at) => sql.call('coalesce', [sql.json(c('body'), ['codes', at], 'text'),
    sql.case([{ when: sql.binary('=', sql.json(c('body'), ['codes', at], 'type'), 'number'), then: sql.json(c('body'), ['codes', at]) }])]);
  assert.deepEqual({ ...(await store.relational.get({ from: 'items', columns: Object.fromEntries([0, 1, 2, 3].map((at) => [`c${at}`, textOrNumber(at)])) })) },
    { c0: 'A-12', c1: '12345', c2: '1.5', c3: String(2 ** 60) });
  // a read composes with the rest of the builder: compared, ordered, grouped
  const where = await store.relational.all({ from: 'items', columns: { id: c('id') },
    where: sql.binary('>', sql.json(c('body'), '$.price', 'number'), 10) });
  assert.deepEqual(where.map((/** @type {any} */ row) => row.id), [1]);
};

describe('sql.json', () => {
  it('reads a member on SQLite', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      /** @type {any} */ let raw;
      const driver = nodeDriver();
      const store = await openStore(MODEL, { path,
        driver: { ...driver, open: async (/** @type {any[]} */ ...args) => (raw = await driver.open(...args)) } });
      try {
        await raw.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, body TEXT)');
        await readsAlike(store);
        for (const [path, as] of [['$.a', 'date'], ['a', 'text'], ['$.a[-1]', 'text'], [['a', -1], 'text'],
          // SQLite's path has no spelling for a name holding a double quote
          ['$."say \\"hi\\""', 'text']])
          await assert.rejects(store.relational.get({ from: 'items', columns: { x: sql.json(c('body'), path, /** @type {any} */ (as)) } }),
            { code: 'JD0038' }, `${JSON.stringify(path)} ${as}`);
      }
      finally { await store.close(); }
    }
    finally { cleanup(); }
  });
});

const url = process.env.JAREN_PG_URL;
describe('PostgreSQL: sql.json', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  /** @type {any} */ let pool;
  const schema = `jaren_json_${process.pid}`;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: url, max: 2 });
  });
  after(async () => {
    await pool?.end().catch(() => {});
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  });
  for (const type of ['jsonb', 'json', 'text']) {
    it(`reads a member of a ${type} column as SQLite does`, async () => {
      await admin.query(`DROP TABLE IF EXISTS "${schema}".items; CREATE TABLE "${schema}".items(id integer PRIMARY KEY, body ${type})`);
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
      try { await readsAlike(store); }
      finally { await store.close(); }
    });
  }
});
