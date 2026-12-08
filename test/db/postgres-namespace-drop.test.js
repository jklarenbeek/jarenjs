//@ts-check
/**
 * @file Dropping a store namespace from a PostgreSQL schema: every object the
 * namespace owns goes — its tables with their indexes, constraints,
 * triggers and sequences, its engine tables, and the rule programs its
 * triggers call, a hashed one among them — so the schema's catalog reads as
 * it did before the namespace was opened, while another namespace's objects
 * and the default namespace's stay and open as they were. An object outside
 * the namespace that depends on one of its objects makes the drop refuse,
 * and nothing is dropped.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, dropNamespace } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';

const url = process.env.JAREN_PG_URL;
const SCHEMA = 'jaren_namespace_drop';
/** A table whose rule program's name passes the identifier limit, so the store names it by the table's hash. */
const LONG = 'a_table_whose_name_is_long_enough_to_hash_its_program';
const entity = (/** @type {Record<string, any>} */ properties) => ({ type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, ...properties } });
const MODEL = { $model: '0.1',
  collections: { c: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, v: { type: 'number' } } }, indexes: [{ name: 'by_v', path: '$.v', doubleOrder: true }] } },
  entities: {
    T: { schema: entity({ n: { type: 'integer' } }), invariants: [{ name: 'pos', on: ['insert', 'update'], enforcement: 'database', assert: { $gt: ['$.new.n', 0] } }] },
    [LONG]: { schema: entity({ n: { type: 'integer' } }), invariants: [{ name: 'pos', on: ['insert'], enforcement: 'database', assert: { $gt: ['$.new.n', 0] } }] },
  } };

/** The schema's catalog as names by kind: relations, functions, triggers, constraints and types. @param {any} client */
async function catalogOf(client) {
  const rows = async (/** @type {string} */ sql) => (await client.query(sql, [SCHEMA])).rows.map((/** @type {any} */ row) => Object.values(row).join(':'));
  return {
    relations: await rows("SELECT c.relkind::text, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY 2"),
    functions: await rows('SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1'),
    triggers: await rows('SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1'),
    constraints: await rows('SELECT k.conname FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = $1 ORDER BY 1'),
    types: await rows("SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typrelid = 0 AND t.typtype IN ('e','d','r') ORDER BY 1"),
  };
}

/** Run `fn` on a fresh schema, a pool over it and an admin client; drop the schema after. @param {(context: any) => Promise<void>} fn */
async function withSchema(fn) {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    await fn({ admin, driver: () => postgresDriver(pool, { schema: SCHEMA }) });
  }
  finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  }
}

/** Open the model in `namespace` (the default without), with jobs, and write a row to each table. @param {any} driver @param {string} [namespace] */
async function seed(driver, namespace) {
  const store = await openStore(MODEL, { driver, jobs: true, ...(namespace === undefined ? {} : { namespace }) });
  try {
    await store.collection('c').insert({ id: 'c1', v: 1.5 });
    store.entity('T').create({ n: 1 });
    store.entity(LONG).create({ n: 2 });
    await store.saveChanges();
  }
  finally { await store.close(); }
}

/** What a store in `namespace` reads back. @param {any} driver @param {string} [namespace] */
async function readBack(driver, namespace) {
  const store = await openStore(MODEL, { driver, jobs: true, ...(namespace === undefined ? {} : { namespace }) });
  try {
    return [await store.collection('c').get('c1'), await store.execute({ $for: { t: '$.T[*]' }, $return: '$t.n' })];
  }
  finally { await store.close(); }
}

describe('dropping a store namespace on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('drops every object the namespace owns, its hashed rule program among them, and leaves the others as they were', () => withSchema(async ({ admin, driver }) => {
    await seed(driver());
    await seed(driver(), 'b');
    const before = await catalogOf(admin);
    await seed(driver(), 'a');
    // a host's own objects behind the prefix go with the namespace: a view on its table, a domain, a sequence
    await admin.query(`SET search_path TO ${SCHEMA}; CREATE VIEW "a__positive" AS SELECT * FROM "a__T" WHERE n > 0;
      CREATE DOMAIN a__count AS integer CHECK (VALUE >= 0); CREATE SEQUENCE a__counter; RESET search_path`);
    const opened = await catalogOf(admin);
    // the namespace's hashed program is named by no prefix of the namespace
    const hashed = opened.functions.filter((name) => !before.functions.includes(name) && !name.includes('a__'));
    assert.equal(hashed.length, 1, opened.functions.join('\n'));
    const report = await dropNamespace({ driver: driver() }, 'a');
    assert.equal(report.namespace, 'a');
    assert.ok(report.dropped.includes('table:a__T') && report.dropped.includes(`function:${hashed[0]}`)
      && report.dropped.includes('index:a__c_by_v$double') && report.dropped.includes('table:a___jaren_jobs')
      && report.dropped.includes('view:a__positive') && report.dropped.includes('type:a__count') && report.dropped.includes('sequence:a__counter'),
    report.dropped.join('\n'));
    assert.deepEqual(await catalogOf(admin), before);
    assert.deepEqual(await readBack(driver()), [{ id: 'c1', v: 1.5 }, 1]);
    assert.deepEqual(await readBack(driver(), 'b'), [{ id: 'c1', v: 1.5 }, 1]);
    // dropped twice: nothing is left to drop
    assert.deepEqual((await dropNamespace({ driver: driver() }, 'a')).dropped, []);
  }));

  it('refuses where an object outside the namespace depends on one of its objects, and drops nothing', () => withSchema(async ({ admin, driver }) => {
    await seed(driver(), 'a');
    await admin.query(`CREATE VIEW ${SCHEMA}.outside AS SELECT * FROM ${SCHEMA}."a__T"`);
    const before = await catalogOf(admin);
    const error = await dropNamespace({ driver: driver() }, 'a').then(() => assert.fail('dropped'), (/** @type {any} */ failure) => failure);
    assert.equal(error.code, 'JD0023', error.message);
    assert.match(error.message, /dropping namespace 'a' failed; nothing was dropped/);
    assert.deepEqual(await catalogOf(admin), before);
    assert.deepEqual(await readBack(driver(), 'a'), [{ id: 'c1', v: 1.5 }, 1]);
  }));

  it('never drops the default namespace, and takes the namespace as its argument alone', async () => {
    const driver = postgresDriver({ connect: async () => assert.fail('connected') }, { schema: SCHEMA });
    await assert.rejects(dropNamespace({ driver }, /** @type {any} */ (undefined)), /the default namespace is never dropped/);
    await assert.rejects(dropNamespace(/** @type {any} */ ({ driver, namespace: 'a' }), 'a'), /names no namespace/);
    await assert.rejects(dropNamespace({ driver }, 'A-b'), TypeError);
  });
});
