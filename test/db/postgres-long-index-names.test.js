//@ts-check
/**
 * @file An index the store names after its table, `<table>_<name>`, past the
 * 63 bytes PostgreSQL keeps of an identifier: a namespace's prefix on the
 * table, the in-schema proof's `shadow__` among them, or a long table and
 * index name together. The name is clipped beside a hash of it whole, so it
 * fits and two such names never become one, and the name it was shortened
 * from is recorded on the index, which `introspect()` reads back; a name that
 * fits, and every name on SQLite, is the one it always was.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, openStore, planModelMigration } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { composedIndexName, recordedNaturalName } from '../../packages/db/src/ddl.js';
import { moveIntoNamespace } from '../../packages/db/src/move.js';

const TABLE = 'employee_membership_transitions';
const NAME = 'by_employee_status_sequence';
/** An entity of three members and a key, with these declared indexes. @param {any[]} indexes */
const entity = (indexes) => ({ schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } },
  employee_id: { type: 'integer' }, status: { type: 'string' }, sequence: { type: 'integer' } } }, indexes });
const MODEL = { $model: '0.1', entities: { [TABLE]: entity([{ name: NAME, path: ['$.employee_id', '$.status', '$.sequence'], unique: true }]) } };
const BASE = { $model: '0.1', entities: { [TABLE]: entity([]) } };
/** A row of the entity. @param {number} id */
const row = (id) => ({ id, employee_id: 7, status: 'active', sequence: 1 });
/** The derived model's index names of the entity. @param {any} store */
const introspected = async (store) => (await store.introspect()).model.entities[TABLE].indexes.map((/** @type {any} */ index) => index.name);

describe('an index name past the identifier limit', () => {
  it('is clipped beside a hash of it whole where it passes the limit, and kept where it fits or the engine keeps any length', () => {
    const pg = postgresDialect();
    // 59 bytes fit; behind a namespace's prefix 67 do not
    assert.equal(composedIndexName(pg, TABLE, NAME), `${TABLE}_${NAME}`);
    const shortened = composedIndexName(pg, `tenant__${TABLE}`, NAME);
    assert.equal(Buffer.byteLength(shortened), 63);
    assert.match(shortened, /^tenant__employee_membership_transitions_by_employee_stat?_[0-9a-z]+$/);
    // two names that share their first 63 bytes stay two
    assert.notEqual(composedIndexName(pg, `tenant__${TABLE}`, `${NAME}_a`), composedIndexName(pg, `tenant__${TABLE}`, `${NAME}_b`));
    // a multi-byte character is never split
    assert.ok(Buffer.byteLength(composedIndexName(pg, 'é'.repeat(40), 'x')) <= 63);
    // the comment is read back only where it is the store's and names that index
    const natural = `tenant__${TABLE}_${NAME}`;
    assert.equal(recordedNaturalName(pg, `tenant__${TABLE}`, shortened, `jarenjs natural name: ${natural}`), natural);
    assert.equal(recordedNaturalName(pg, `tenant__${TABLE}`, shortened, `jarenjs natural name: tenant__${TABLE}_other`), undefined);
    assert.equal(recordedNaturalName(pg, `tenant__${TABLE}`, shortened, natural), undefined);
    assert.equal(recordedNaturalName(pg, `tenant__${TABLE}`, shortened, null), undefined);
    assert.equal(recordedNaturalName(pg, `other__${TABLE}`, shortened, `jarenjs natural name: ${natural}`), undefined);
  });

  it('keeps its whole name on SQLite, in a namespace too', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver(':memory:'), namespace: 'tenant' });
    try {
      await store.entity(TABLE).create(row(1));
      assert.deepEqual(await introspected(store), [NAME]);
    } finally { await store.close(); }
  });

  const url = process.env.JAREN_PG_URL;
  const skip = !url && 'JAREN_PG_URL is not set';
  /**
   * Fresh schemas on one pool, handed to `fn` and dropped after.
   * @param {number} count @param {(pool: any, schemas: string[], driver: (schema: string) => any) => Promise<void>} fn
   */
  const withSchemas = async (count, fn) => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url, max: 3 });
    const schemas = Array.from({ length: count }, (_, i) => `jaren_long_names_${process.pid}_${i}`);
    for (const schema of schemas) await pool.query(`CREATE SCHEMA "${schema}"`);
    try { await fn(pool, schemas, (schema) => postgresDriver(pool, { schema })); }
    finally {
      for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await pool.end();
    }
  };
  /** Each index of a schema with the comment on it. @param {any} pool @param {string} schema */
  const indexesOf = async (pool, schema) => (await pool.query("SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS comment "
    + "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'i' AND c.relname NOT LIKE '%pkey' ORDER BY 1",
  [schema])).rows;
  const SHORTENED = composedIndexName(postgresDialect(), `tenant__${TABLE}`, NAME);
  const RECORDED = [{ name: SHORTENED, comment: `jarenjs natural name: tenant__${TABLE}_${NAME}` }];

  it('opens behind a namespace on PostgreSQL, holds its rule, reopens, and reads back by the name the model gave it', { skip }, () =>
    withSchemas(1, async (pool, [schema], driver) => {
      let store = await openStore(MODEL, { driver: driver(schema), namespace: 'tenant' });
      try {
        await store.entity(TABLE).create(row(1));
        await assert.rejects(store.entity(TABLE).create(row(2)), { code: 'JD2005', class: 'constraint' });
        assert.deepEqual(await introspected(store), [NAME]);
      } finally { await store.close(); }
      assert.deepEqual(await indexesOf(pool, schema), RECORDED);
      store = await openStore(MODEL, { driver: driver(schema), namespace: 'tenant' });
      await store.close();
      // a comment of anyone else's is not read as the name: the derived model names the index as the catalog does
      await pool.query(`COMMENT ON INDEX "${schema}"."${SHORTENED}" IS 'kept by the host'`);
      store = await openStore(MODEL, { driver: driver(schema), namespace: 'tenant' });
      try { assert.deepEqual(await introspected(store), [SHORTENED.slice(`tenant__${TABLE}_`.length)]); }
      finally { await store.close(); }
    }));

  it('a long index name a link creates and a long unique member open and read back, as on SQLite', { skip }, () =>
    withSchemas(1, async (pool, [schema], driver) => {
      const models = [
        { $model: '0.1', collections: { c: { schema: { type: 'object' }, key: '/id', indexes: [{ name: 'i'.repeat(62), path: '$.a' }] } } },
        { $model: '0.1', entities: { E: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } },
          ['p'.repeat(62)]: { type: 'string', 'x-entity': { unique: true } } } } } } },
      ];
      // the collection's index arrives through a link, the entity's with its table
      const bare = { $model: '0.1', collections: { c: { schema: { type: 'object' }, key: '/id' } } };
      const opened = await openStore(bare, { driver: driver(schema) });
      await opened.close();
      const link = planModelMigration(bare, models[0], { dialect: driver(schema).dialect, id: 'l1' }).migration;
      assert.deepEqual((await migrate({ driver: driver(schema), path: schema }, [link], { baseline: bare, model: models[0], shadow: false })).applied, ['l1']);
      for (const model of models) {
        const store = await openStore(model, { driver: driver(schema) });
        await store.close();
      }
      assert.deepEqual((await indexesOf(pool, schema)).map((index) => [Buffer.byteLength(index.name), index.comment]),
        [[63, `jarenjs natural name: E_${'p'.repeat(62)}`], [63, `jarenjs natural name: c_${'i'.repeat(62)}`]]);
      const collection = await openStore(models[0], { driver: driver(schema) });
      try { assert.deepEqual((await collection.introspect()).model.collections.c.indexes.map((/** @type {any} */ index) => index.name), ['i'.repeat(62)]); }
      finally { await collection.close(); }
    }));

  it('is proven in the store\'s own schema behind the proof\'s prefix, and a link in a namespace names and records it as an open does', { skip }, () =>
    withSchemas(1, async (pool, [schema], driver) => {
      const link = planModelMigration(BASE, MODEL, { dialect: driver(schema).dialect, id: 'l1' }).migration;
      // the default namespace: 59 bytes, proven behind `shadow__` (67)
      let store = await openStore(BASE, { driver: driver(schema) });
      await store.close();
      assert.deepEqual((await migrate({ driver: driver(schema), path: schema }, [link], { baseline: BASE, model: MODEL })).applied, ['l1']);
      // the same link run in a namespace
      store = await openStore(BASE, { driver: driver(schema), namespace: 'tenant' });
      await store.close();
      assert.deepEqual((await migrate({ driver: driver(schema), path: schema, namespace: 'tenant' }, [link],
        { baseline: BASE, model: MODEL, shadow: false })).applied, ['l1']);
      assert.deepEqual(await indexesOf(pool, schema), [{ name: `${TABLE}_${NAME}`, comment: null }, ...RECORDED]);
      store = await openStore(MODEL, { driver: driver(schema), namespace: 'tenant' });
      try { assert.deepEqual(await introspected(store), [NAME]); }
      finally { await store.close(); }
    }));

  it('moved into a namespace, names and records it as an open there does', { skip }, () =>
    withSchemas(2, async (pool, [source, target], driver) => {
      let store = await openStore(MODEL, { driver: driver(source) });
      try { await store.entity(TABLE).create(row(1)); }
      finally { await store.close(); }
      const baseline = planModelMigration(MODEL, MODEL, { dialect: postgresDialect({ searchPath: target }), id: '0000-baseline' }).migration;
      await moveIntoNamespace({ driver: driver(source) }, { driver: driver(target) }, { namespace: 'tenant', migration: baseline, baseline: MODEL, shadow: false });
      assert.deepEqual(await indexesOf(pool, target), RECORDED);
      store = await openStore(MODEL, { driver: driver(target), namespace: 'tenant' });
      try {
        assert.equal((await store.entity(TABLE).get(1)).status, 'active');
        assert.deepEqual(await introspected(store), [NAME]);
      } finally { await store.close(); }
    }));
});
