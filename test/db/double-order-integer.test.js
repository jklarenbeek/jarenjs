//@ts-check
/**
 * @file `doubleOrder` on a member of the integer type (MODEL-FORMAT §2). The
 * declaration is the model's, so one model holds it on both engines: a member
 * that holds numbers alone may declare it whether its type is number or
 * integer. On PostgreSQL the index beside keys the member's double; on SQLite,
 * which keeps no digits, the schema is the one the plain index gives and a
 * second open finds it as it left it. A member that holds no number is
 * refused on both, a boolean among them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const records = (/** @type {Record<string, any>} */ index) => ({ $model: '0.1', collections: { records: { key: '/id',
  schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, scopeId: { type: 'string' }, seq: { type: 'integer' }, done: { type: 'boolean' } } },
  indexes: [{ name: 'by_scope_sequence', path: ['$.scopeId', '$.seq'], ...index }] } } });
const items = (/** @type {Record<string, any>} */ index, /** @type {string[]} */ path = ['$.scope', '$.seq']) => ({ $model: '0.1', entities: { Item: {
  schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, scope: { type: 'string' }, seq: { type: 'integer' }, done: { type: 'boolean' } } },
  indexes: [{ name: 'by_scope_seq', path, ...index }] } } });
const DOUBLE = { doubleOrder: true };

/** The indexes SQLite holds, by name and statement. @param {string} path */
const sqliteIndexes = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => ({ ...row })); }
  finally { db.close(); }
};

/** Open `model` on a fresh file, write through it, reopen it, and give back its indexes. @param {any} model @param {(store: any) => Promise<void>} write */
async function onSqlite(model, write) {
  const { dbPath: path, cleanup } = tempDbPath();
  try {
    const store = await openStore(model, { driver: nodeDriver(), path });
    try { await write(store); }
    finally { await store.close(); }
    await (await openStore(model, { driver: nodeDriver(), path })).close();
    return sqliteIndexes(path);
  }
  finally { cleanup(); }
}

describe('doubleOrder on a member of the integer type, on SQLite', () => {
  it('opens a collection whose index declares it, with the schema the plain index gives', async () => {
    const write = async (/** @type {any} */ store) => {
      for (const [id, seq] of [['a', 3], ['b', 1], ['c', 2]]) await store.collection('records').insert({ id, scopeId: 's', seq });
      assert.deepEqual(await store.collection('records').execute({ $for: { r: '$[*]' }, $where: { $eq: ['$r.scopeId', 's'] }, $orderby: ['$r.seq'], $return: '$r.id' }), ['b', 'c', 'a']);
    };
    assert.deepEqual(await onSqlite(records(DOUBLE), write), await onSqlite(records({}), write));
  });

  it('opens an entity whose index declares it, with the schema the plain index gives', async () => {
    const write = async (/** @type {any} */ store) => {
      await store.entity('Item').create({ id: 1, scope: 's', seq: 2 });
      await store.saveChanges();
    };
    assert.deepEqual(await onSqlite(items(DOUBLE), write), await onSqlite(items({}), write));
  });

  it('refuses it where no member holds a number, a boolean among them', async () => {
    for (const [model, docPath] of [
      [records({ path: ['$.scopeId', '$.done'], ...DOUBLE }), '/collections/records/indexes/0/doubleOrder'],
      [items(DOUBLE, ['$.scope', '$.done']), '/entities/Item/indexes/0/doubleOrder'],
    ]) {
      const { dbPath: path, cleanup } = tempDbPath();
      try {
        await assert.rejects(openStore(model, { driver: nodeDriver(), path }), (/** @type {any} */ error) => error.code === 'JD0004'
          && /declares doubleOrder/.test(error.message) && /holds numbers alone/.test(error.message) && error.docPath === docPath);
      }
      finally { cleanup(); }
    }
  });
});

const url = process.env.JAREN_PG_URL;
describe('doubleOrder on a member of the integer type, on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('keys the double of the member in the index beside, on a collection and on an entity', async () => {
    const pg = (await import('pg')).default;
    const schema = `jaren_double_integer_${process.pid}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const pool = new pg.Pool({ connectionString: url, max: 3 });
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; CREATE SCHEMA "${schema}"`);
      for (const model of [records(DOUBLE), items(DOUBLE)]) {
        const store = await openStore(model, { driver: postgresDriver(pool, { schema }) });
        await store.close();
      }
      const beside = (await admin.query("SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = $1 AND indexname LIKE '%$double' ORDER BY 1", [schema])).rows
        .map((/** @type {any} */ row) => row.indexname);
      assert.equal(beside.length, 2, beside.join(', '));
      await (await openStore(records(DOUBLE), { driver: postgresDriver(pool, { schema }) })).close();
    }
    finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
});
