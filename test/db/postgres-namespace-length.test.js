//@ts-check
/**
 * @file The engine's own tables keep their whole names behind a namespace's
 * prefix, `<namespace>__<name>`, since the store finds them by those names.
 * On PostgreSQL, which keeps 63 bytes of an identifier, a namespace holds at
 * most 36 bytes to keep a migration history, 37 for the job queue or
 * replication, 41 for the change log and 49 for the notice: past that the
 * open or the run that would name such a table is refused `JD0004` before
 * anything is created, where it met a dialect TypeError partway through. A
 * plain store names no table of the engine's and opens as it did; SQLite
 * keeps a name of any length.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, migrationStatus, openStore, planModelMigration } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { engineNames, ownTablesOf, refuseLongNamespace } from '../../packages/db/src/engine-metadata.js';
import { moveIntoNamespace } from '../../packages/db/src/move.js';

/** A namespace of `bytes` bytes. @param {number} bytes */
const namespaceOf = (bytes) => `t${'x'.repeat(bytes - 1)}`;
const MODEL = { $model: '0.1', collections: { notes: { schema: { type: 'object' }, key: '/id', indexes: [{ name: 'byTitle', path: '$.title' }] } } };
/** The refusal of a namespace of `bytes` bytes over the table `table` and the bound `most`.
 * @param {number} bytes @param {string} table @param {number} most */
const refused = (bytes, table, most) => ({ code: 'JD0004',
  message: new RegExp(`'${namespaceOf(bytes)}' is ${bytes} bytes, so the engine's own table '${namespaceOf(bytes)}__${table}' .*at most ${most} bytes`, 's') });
/** The longest namespace a store holding `holds` keeps on PostgreSQL. @param {any} holds */
const most = (holds) => {
  let bytes = 1;
  while (bytes < 200) {
    try { refuseLongNamespace(engineNames(namespaceOf(bytes + 1)), ownTablesOf(engineNames(namespaceOf(bytes + 1)), holds), postgresDialect(), 'n'); }
    catch { return bytes; }
    bytes++;
  }
  return Infinity;
};

describe('a namespace past what the engine names its own tables behind', () => {
  it('holds on PostgreSQL what its own tables leave, and any length on SQLite', () => {
    assert.equal(most({ history: true }), 36);
    assert.equal(most({ jobs: true }), 37);
    assert.equal(most({ replication: true }), 37);
    assert.equal(most({ capture: true }), 41);
    assert.equal(most({ notice: true }), 49);
    assert.equal(most({}), Infinity);
    assert.throws(() => refuseLongNamespace(engineNames(namespaceOf(37)), ownTablesOf(engineNames(namespaceOf(37)), { history: true }), postgresDialect(), 'the namespace'),
      { code: 'JD0004', message: new RegExp(`the namespace '${namespaceOf(37)}' is 37 bytes, so the engine's own table '${namespaceOf(37)}___jaren_migration_identity' would be named in 64 bytes.*at most 36 bytes`, 's') });
    assert.doesNotThrow(() => refuseLongNamespace(engineNames(), ownTablesOf(engineNames(), { history: true }), postgresDialect(), 'n'));
    const sqlite = { name: 'sqlite', maxIdentifierBytes: Infinity };
    assert.doesNotThrow(() => refuseLongNamespace(engineNames(namespaceOf(200)), ownTablesOf(engineNames(namespaceOf(200)), { history: true, jobs: true }), sqlite, 'n'));
  });

  it('opens on SQLite at any length', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver(':memory:'), namespace: namespaceOf(80), jobs: true, capture: true });
    try { await store.collection('notes').insert({ id: 'a', title: 'x' }); }
    finally { await store.close(); }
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
    const schemas = Array.from({ length: count }, (_, i) => `jaren_ns_length_${process.pid}_${i}`);
    for (const schema of schemas) await pool.query(`CREATE SCHEMA "${schema}"`);
    try { await fn(pool, schemas, (schema) => postgresDriver(pool, { schema })); }
    finally {
      for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await pool.end();
    }
  };
  /** The relations of a schema. @param {any} pool @param {string} schema */
  const relationsOf = async (pool, schema) => (await pool.query('SELECT c.relname AS name FROM pg_class c '
    + 'JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY 1', [schema])).rows.map((/** @type {any} */ r) => r.name);

  it('is refused JD0004 on PostgreSQL by the open, run, status or move that would name an engine table past it, before anything is created', { skip }, () =>
    withSchemas(2, async (pool, [schema, source], driver) => {
      await assert.rejects(openStore(MODEL, { driver: driver(schema), namespace: namespaceOf(38), jobs: true }), refused(38, '_jaren_job_schedules_due', 37));
      await assert.rejects(openStore(MODEL, { driver: driver(schema), namespace: namespaceOf(42), capture: { mode: 'journal', log: true } }),
        refused(42, '_jaren_changes_state', 41));
      await assert.rejects(openStore(MODEL, { driver: driver(schema), namespace: namespaceOf(50), notice: { everyMs: 1000 } }), refused(50, '_jaren_fence', 49));
      const link = planModelMigration(MODEL, MODEL, { dialect: driver(schema).dialect, id: 'l1' }).migration;
      await assert.rejects(migrate({ driver: driver(schema), path: schema, namespace: namespaceOf(37) }, [link],
        { baseline: MODEL, model: MODEL, shadow: false }), refused(37, '_jaren_migration_identity', 36));
      await assert.rejects(migrationStatus({ driver: driver(schema), path: schema, namespace: namespaceOf(37) }, [link]),
        refused(37, '_jaren_migration_identity', 36));
      assert.deepEqual(await relationsOf(pool, schema), []);
      const opened = await openStore(MODEL, { driver: driver(source) });
      await opened.close();
      await assert.rejects(moveIntoNamespace({ driver: driver(source) }, { driver: driver(schema) },
        { namespace: namespaceOf(37), migration: link, baseline: MODEL, shadow: false }), refused(37, '_jaren_migration_identity', 36));
      assert.deepEqual(await relationsOf(pool, schema), []);
    }));

  it('opens a plain store past those bounds, and at them keeps the history, the queue and the log on PostgreSQL', { skip }, () =>
    withSchemas(2, async (pool, [schema, source], driver) => {
      // a plain store names no table of the engine's
      let store = await openStore(MODEL, { driver: driver(schema), namespace: namespaceOf(50) });
      try { await store.collection('notes').insert({ id: 'a', title: 'x' }); }
      finally { await store.close(); }
      store = await openStore(MODEL, { driver: driver(schema), namespace: namespaceOf(37), jobs: true });
      try { await store.collection('notes').insert({ id: 'a', title: 'x' }); }
      finally { await store.close(); }
      store = await openStore(MODEL, { driver: driver(schema), namespace: namespaceOf(41), capture: { mode: 'journal', log: true } });
      try { await store.collection('notes').insert({ id: 'a', title: 'x' }); }
      finally { await store.close(); }
      const link = planModelMigration(MODEL, MODEL, { dialect: driver(schema).dialect, id: 'l1' }).migration;
      const at = namespaceOf(36);
      store = await openStore(MODEL, { driver: driver(schema), namespace: at });
      await store.close();
      assert.deepEqual((await migrate({ driver: driver(schema), path: schema, namespace: at }, [link], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['l1']);
      const relations = await relationsOf(pool, schema);
      for (const name of [`${at}___jaren_migration_identity`, `${namespaceOf(37)}___jaren_jobs_claim`, `${namespaceOf(41)}___jaren_changes_state`])
        assert.ok(relations.includes(name), name);
      store = await openStore(MODEL, { driver: driver(source) });
      try { await store.collection('notes').insert({ id: 'b', title: 'y' }); }
      finally { await store.close(); }
      const other = namespaceOf(35);
      const baseline = planModelMigration(MODEL, MODEL, { dialect: postgresDialect({ searchPath: schema }), id: '0000-baseline' }).migration;
      await moveIntoNamespace({ driver: driver(source) }, { driver: driver(schema) }, { namespace: other, migration: baseline, baseline: MODEL, shadow: false });
      store = await openStore(MODEL, { driver: driver(schema), namespace: other });
      try { assert.equal((await store.collection('notes').get('b')).title, 'y'); }
      finally { await store.close(); }
    }));
});
