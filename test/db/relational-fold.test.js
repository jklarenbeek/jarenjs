//@ts-check
/**
 * @file `sql.foldCase`: ASCII letters lowered and no others, alike on SQLite
 * and on PostgreSQL, where `NOCASE` has no collation of its own: equality,
 * ordering and grouping over folded values answer the same on both.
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
const NAMES = ['Zeta', 'alpha', 'ALPHA', 'Älpha', 'beta', 'Beta'];

/** @param {any} store */
const foldsAlike = async (store) => {
  for (const [id, name] of NAMES.entries()) await store.relational.execute({ op: 'insert', table: 'people', values: { id, name } });
  const folded = sql.foldCase(c('name'));
  // equal under the fold: the ASCII spellings, never the one with a non-ASCII letter
  const alphas = await store.relational.all({ from: 'people', columns: { id: c('id') },
    where: sql.binary('=', folded, sql.foldCase('aLpHa')), orderBy: [{ by: c('id') }] });
  assert.deepEqual(alphas.map((/** @type {any} */ row) => row.id), [1, 2]);
  assert.deepEqual({ ...(await store.relational.get({ columns: { f: sql.foldCase('ÄbC') } })) }, { f: 'Äbc' });
  // ordered and grouped by the fold, ties broken by the key
  const ordered = await store.relational.all({ from: 'people', columns: { id: c('id') },
    orderBy: [{ by: folded }, { by: c('id') }] });
  assert.deepEqual(ordered.map((/** @type {any} */ row) => row.id), [1, 2, 4, 5, 0, 3]);
  const groups = await store.relational.all({ from: 'people', columns: { name: folded, n: sql.call('count', [c('id')]) },
    groupBy: [folded], orderBy: [{ by: folded }] });
  assert.deepEqual(groups.map((/** @type {any} */ row) => [row.name, Number(row.n)]), [['alpha', 2], ['beta', 2], ['zeta', 1], ['Älpha', 1]]);
};

describe('sql.foldCase', () => {
  it('folds ASCII letters on SQLite', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      /** @type {any} */ let raw;
      const driver = nodeDriver();
      const store = await openStore(MODEL, { path,
        driver: { ...driver, open: async (/** @type {any[]} */ ...args) => (raw = await driver.open(...args)) } });
      try {
        await raw.exec('CREATE TABLE people(id INTEGER PRIMARY KEY, name TEXT)');
        await foldsAlike(store);
      }
      finally { await store.close(); }
    }
    finally { cleanup(); }
  });
});

const url = process.env.JAREN_PG_URL;
describe('PostgreSQL: sql.foldCase', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let admin;
  /** @type {any} */ let pool;
  const schema = `jaren_fold_${process.pid}`;
  before(async () => {
    const pg = (await import('pg')).default;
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
  it('folds ASCII letters as SQLite does, whatever the column collation', async () => {
    // a collation that folds non-ASCII letters too, where the server has one
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_collation WHERE collname = 'en-x-icu'");
    await admin.query(`CREATE TABLE "${schema}".people(id integer PRIMARY KEY, name text${rows[0].n > 0 ? ' COLLATE "en-x-icu"' : ''})`);
    const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
    try { await foldsAlike(store); }
    finally { await store.close(); }
  });
});
