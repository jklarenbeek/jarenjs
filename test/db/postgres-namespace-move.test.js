//@ts-check
/**
 * @file Moving a PostgreSQL store's schema into a namespace of another schema
 * of the same database: the namespace holds the source's objects under its
 * prefix — tables, rows, sequences at their positions, keys, indexes beside,
 * job tables and rule programs, a hashed one among them — opens as a store
 * whose rules fire and whose keys go on where the source's stopped, and
 * reads back as the source does; the source's catalog and rows are as they
 * were; a drop of the namespace leaves the target schema as it was. A store
 * holding the source's owner lock, an occupied namespace, one schema for
 * both and a function that names a relation and a column alike are refused
 * before anything is written.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, moveIntoNamespace, dropNamespace, planModelMigration, migrate, migrationStatus } from '@jarenjs/db';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';
import { POSTGRES_LOCK_CLASSES } from '../../packages/db/src/dialects/postgres-locks.js';

const url = process.env.JAREN_PG_URL;
const SOURCE = 'jaren_move_source', TARGET = 'jaren_move_target';
/** A table whose rule program's name passes the identifier limit, so the store names it by the table's hash. */
const LONG = 'a_table_whose_name_is_long_enough_to_hash_its_program';
const entity = (/** @type {Record<string, any>} */ properties) => ({ type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, ...properties } });
const MODEL = { $model: '0.1',
  collections: { c: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, v: { type: 'number' } } }, indexes: [{ name: 'by_v', path: '$.v', doubleOrder: true }] } },
  entities: {
    P: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, k: { type: 'number' } } } },
    T: { schema: entity({ n: { type: 'integer' }, ref: { type: 'integer' } }),
      invariants: [{ name: 'ref', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'P', match: { id: '$.new.ref' } } } }] },
    [LONG]: { schema: entity({ n: { type: 'integer' } }), invariants: [{ name: 'pos', on: ['insert'], enforcement: 'database', assert: { $gt: ['$.new.n', 0] } }] },
  } };
/** The zero-step baseline the namespace's history starts with, planned for the target schema. */
const BASELINE = planModelMigration(MODEL, MODEL, { dialect: postgresDialect({ searchPath: TARGET }), id: '0000-baseline' }).migration;
const OPTIONS = { namespace: 'a', migration: BASELINE, baseline: MODEL, shadow: false };

/** A schema's catalog as names by kind, and every table's rows. @param {any} client @param {string} schema */
async function stateOf(client, schema) {
  const rows = async (/** @type {string} */ sql) => (await client.query(sql, [schema])).rows.map((/** @type {any} */ row) => Object.values(row).join(':'));
  const tables = (await client.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY 1", [schema])).rows;
  const data = {};
  for (const { relname } of tables)
    /** @type {any} */ (data)[relname] = (await client.query(`SELECT * FROM "${schema}"."${relname}" ORDER BY 1`)).rows;
  return {
    relations: await rows('SELECT c.relkind::text, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 ORDER BY 2'),
    functions: await rows('SELECT p.proname, md5(p.prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1'),
    triggers: await rows('SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1'),
    constraints: await rows('SELECT k.conname FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = $1 ORDER BY 1'),
    data,
  };
}

/**
 * A namespace of the target schema as its logical names read: each object's
 * kind and name behind the prefix, and each trigger's table, name (a rule
 * program's by its suffix) and its function's source with the prefix taken
 * out — what a store opened in any namespace holds alike.
 * @param {any} client @param {string} namespace
 */
async function namespaceOf(client, namespace) {
  const prefix = `${namespace}__`;
  const strip = (/** @type {string} */ text) => text.replaceAll(prefix, '');
  // the history a baseline records: a store that was never migrated has none
  const history = (/** @type {string} */ text) => /_jaren_migration/.test(text);
  const named = async (/** @type {string} */ sql) => (await client.query(sql, [TARGET, `${prefix}%`])).rows
    .map((/** @type {any} */ row) => strip(Object.values(row).join(':'))).filter((text) => !history(text)).sort();
  // a rule program is named after its physical table, by a count or, for a long name, a hash of it
  const dialect = postgresDialect({ searchPath: TARGET });
  const program = (/** @type {string} */ table, /** @type {string} */ name) => {
    const lead = dialect.ruleProgramName(table, '');
    return name.startsWith(lead) ? `program:${name.slice(lead.length)}` : name;
  };
  return {
    relations: await named('SELECT c.relkind::text, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname LIKE $2'),
    constraints: await named('SELECT k.conname, c.relname FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname LIKE $2'),
    triggers: (await client.query('SELECT c.relname AS "table", t.tgname, p.prosrc FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid '
      + 'JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname LIKE $2 AND NOT t.tgisinternal', [TARGET, `${prefix}%`])).rows
      .map((/** @type {any} */ row) => [strip(row.table), program(row.table, row.tgname), strip(row.prosrc)].join(':')).sort(),
  };
}

/** Run `fn` on two fresh schemas, a pool and an admin client; drop the schemas after. @param {(context: any) => Promise<void>} fn */
async function withSchemas(fn) {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const drop = `DROP SCHEMA IF EXISTS ${SOURCE} CASCADE; DROP SCHEMA IF EXISTS ${TARGET} CASCADE`;
  try {
    await admin.query(`${drop}; CREATE SCHEMA ${SOURCE}; CREATE SCHEMA ${TARGET}`);
    await fn({ admin, source: () => postgresDriver(pool, { schema: SOURCE }), target: () => postgresDriver(pool, { schema: TARGET }) });
  }
  finally {
    await pool.end();
    await admin.query(drop);
    await admin.end();
  }
}

/** A source store with a row in each table and a job queued. @param {any} driver @param {string} [namespace] */
async function seed(driver, namespace = undefined) {
  const store = await openStore(MODEL, { driver, jobs: true, ...(namespace === undefined ? {} : { namespace }) });
  try {
    await store.collection('c').insert({ id: 'c1', v: 1.5 });
    await store.collection('c').insert({ id: 'c2', v: -2 });
    await store.entity('P').create({ id: 1, k: 2 });
    await store.saveChanges();
    await store.entity('T').create({ n: 3, ref: 1 });
    await store.entity('T').create({ n: 4, ref: 1 });
    await store.entity(LONG).create({ n: 5 });
    await store.saveChanges();
  }
  finally { await store.close(); }
}

/** Refused with `code`, and the target schema and the source as they were. @param {any} context @param {() => Promise<any>} move @param {string} code @param {RegExp} message */
async function refused(context, move, code, message) {
  const [source, target] = [await stateOf(context.admin, SOURCE), await stateOf(context.admin, TARGET)];
  const error = await move().then(() => assert.fail('moved'), (/** @type {any} */ failure) => failure);
  assert.equal(error.code, code, error.message);
  assert.match(error.message, message);
  assert.deepEqual([await stateOf(context.admin, SOURCE), await stateOf(context.admin, TARGET)], [source, target]);
}

describe('moving a PostgreSQL store\'s schema into a namespace', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('copies every object and row under the prefix, opens as the source does, leaves the source as it was, and drops again', () => withSchemas(async (context) => {
    const { admin, source, target } = context;
    await seed(source());
    await seed(target(), 'b');
    const [sourceBefore, targetBefore] = [await stateOf(admin, SOURCE), await stateOf(admin, TARGET)];
    const report = await moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS);
    assert.deepEqual([report.namespace, report.source, report.target, report.backupPath, report.baseline, report.applied],
      ['a', SOURCE, TARGET, null, '0000-baseline', ['0000-baseline']]);
    assert.deepEqual(report.tables.map((/** @type {any} */ t) => [t.table, t.sourceRows, t.targetRows]),
      [['a__P', 1, 1], ['a__T', 2, 2], [`a__${LONG}`, 1, 1], ['a__c', 2, 2]]);
    // the source was never migrated: no history to leave behind
    assert.deepEqual(report.engine, { carried: ['a___jaren_job_checkpoints', 'a___jaren_jobs'], dropped: [],
      recorded: ['a___jaren_migrations', 'a___jaren_migration_identity'] });
    assert.deepEqual(await stateOf(admin, SOURCE), sourceBefore);
    // what moved in is what a store opened in a namespace creates, its long names cut alike
    assert.deepEqual(await namespaceOf(admin, 'a'), await namespaceOf(admin, 'b'));

    // the namespace opens as a store: its rows, its rules, its keys going on, its index beside
    const store = await openStore(MODEL, { driver: target(), namespace: 'a', jobs: true });
    try {
      assert.deepEqual(await store.collection('c').execute({ $for: { it: '$[*]' }, $orderby: ['$it.v'], $return: '$it.id' }), ['c2', 'c1']);
      await assert.rejects(store.entity('T').create({ n: 1, ref: 99 }), (/** @type {any} */ error) => error.code === 'JD2096');
      await store.entity('T').create({ n: 6, ref: 1 });
      await assert.rejects(store.entity(LONG).create({ n: -1 }), (/** @type {any} */ error) => error.code === 'JD2096');
      await store.saveChanges();
      // the keys go on past the source's: the refused insert took 3, as PostgreSQL's sequences do
      assert.deepEqual(await store.execute({ $for: { t: '$.T[*]' }, $orderby: ['$t.id'], $return: '$t.id' }), [1, 2, 4]);
    }
    finally { await store.close(); }

    const dropped = await dropNamespace({ driver: target() }, 'a');
    assert.ok(dropped.dropped.includes('table:a__T'), dropped.dropped.join('\n'));
    assert.deepEqual(await stateOf(admin, TARGET), targetBefore);
    assert.deepEqual(await stateOf(admin, SOURCE), sourceBefore);
  }));

  it('moves and drops a rule whose event suffix alone forces a hash', () => withSchemas(async ({ admin, source, target }) => {
    const table = 'historical_accounting_adjustments_recorded';
    const model = { $model: MODEL.$model, entities: { [table]: MODEL.entities[LONG] } };
    const dialect = target().dialect;
    const migration = planModelMigration(model, model, { dialect, id: '0000-baseline' }).migration;
    const before = await stateOf(admin, TARGET);
    const original = await openStore(model, { driver: source() });
    try { await original.entity(table).create({ n: 1 }); await original.saveChanges(); }
    finally { await original.close(); }
    await moveIntoNamespace({ driver: source() }, { driver: target() }, { ...OPTIONS, migration, baseline: model });
    const moved = await openStore(model, { driver: target(), namespace: 'a' });
    try {
      assert.equal(await moved.execute({ $for: { t: `$.${table}[*]` }, $return: '$t.n' }), 1);
      await assert.rejects(moved.entity(table).create({ n: 0 }), { code: 'JD2096' });
    }
    finally { await moved.close(); }
    // A missing trigger leaves its function. The namespace still owns it.
    const physical = `a__${table}`;
    const program = dialect.ruleProgramName(physical, 'insert');
    await admin.query(`DROP TRIGGER "${program}" ON "${TARGET}"."${physical}"`);
    await dropNamespace({ driver: target() }, 'a');
    assert.deepEqual(await stateOf(admin, TARGET), before);
  }));

  it('refuses a source a store holds, an occupied namespace, one schema for both, and a backup path, writing nothing', () => withSchemas(async (context) => {
    const { source, target } = context;
    await seed(source());
    const owner = await openStore(MODEL, { driver: source(), owner: { id: 'live' } });
    try {
      await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS), 'JD0021', /a store holds the owner lock of schema 'jaren_move_source'/);
    }
    finally { await owner.close(); }
    await seed(target(), 'a');
    await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS), 'JD0021', /namespace 'a' already holds \d+ object\(s\) in schema 'jaren_move_target'/);
    await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: source() }, { ...OPTIONS, namespace: 'c' }), 'JD0021', /one schema/);
    await assert.rejects(moveIntoNamespace({ driver: source() }, { driver: target() }, { ...OPTIONS, namespace: 'd', backupPath: '/x.db' }), /keeps no backup on PostgreSQL/);
  }));

  it('drops the namespace again when the baseline is not what moved in, and refuses before anything when it cannot record one', () => withSchemas(async (context) => {
    const { source, target } = context;
    await seed(source());
    const other = structuredClone(MODEL);
    /** @type {any} */ (other.collections).d = { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' } } } };
    const migration = planModelMigration(other, other, { dialect: postgresDialect({ searchPath: TARGET }), id: '0000-other' }).migration;
    await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: target() }, { ...OPTIONS, migration, baseline: other }), 'JD0020', /./);
    await assert.rejects(moveIntoNamespace({ driver: source() }, { driver: target() }, { ...OPTIONS, shadow: undefined }), /shadow: false \} or a shadowDriver/);
  }));

  it('refuses while a migration runs on either schema', () => withSchemas(async (context) => {
    const { admin, source, target } = context;
    await seed(source());
    const { migration } = POSTGRES_LOCK_CLASSES;
    for (const schema of [SOURCE, TARGET]) {
      await admin.query('SELECT pg_advisory_lock($1, hashtext($2))', [migration, schema]);
      try {
        await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS), 'JD0021', new RegExp(`a migration runs on schema '${schema}'`));
      }
      finally { await admin.query('SELECT pg_advisory_unlock($1, hashtext($2))', [migration, schema]); }
    }
  }));

  it('carries a column\'s storage and compression, and rolls back where a privilege granted on the source is not carried', () => withSchemas(async (context) => {
    const { admin, source, target } = context;
    await seed(source());
    await admin.query(`ALTER TABLE ${SOURCE}.c ALTER COLUMN doc SET STORAGE EXTERNAL, ALTER COLUMN doc SET COMPRESSION pglz`);
    const report = await moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS);
    assert.equal(report.namespace, 'a');
    const [held] = (await admin.query("SELECT a.attstorage, a.attcompression FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attname = 'doc'", [`${TARGET}."a__c"`])).rows;
    assert.deepEqual([held.attstorage, held.attcompression], ['e', 'p']);
    await dropNamespace({ driver: target() }, 'a');
    await admin.query(`GRANT SELECT ON ${SOURCE}."P" TO PUBLIC`);
    await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS), 'JD0023',
      /^JD0023: the copy into namespace 'a' was rolled back: the namespace's table:P:P is not the source's \(.*\); the target schema is as it was$/s);
  }));

  it('drops the history of a source that was migrated and records the namespace\'s own, leaving the source\'s', () => withSchemas(async (context) => {
    const { admin, source, target } = context;
    await seed(source());
    const own = planModelMigration(MODEL, MODEL, { dialect: postgresDialect({ searchPath: SOURCE }), id: '0000-source' }).migration;
    assert.deepEqual((await migrate({ driver: source() }, [own], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['0000-source']);
    const sourceBefore = await stateOf(admin, SOURCE);
    const report = await moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS);
    assert.deepEqual(report.engine, { carried: ['a___jaren_job_checkpoints', 'a___jaren_jobs'], dropped: ['_jaren_migration_identity', '_jaren_migrations'],
      recorded: ['a___jaren_migrations', 'a___jaren_migration_identity'] });
    assert.deepEqual((await migrationStatus({ driver: target(), namespace: 'a' }, [BASELINE], { model: MODEL })).applied, ['0000-baseline']);
    assert.deepEqual(await stateOf(admin, SOURCE), sourceBefore);
  }));

  it('carries an identity column, always or by default, its sequence going on past the source\'s', () => withSchemas(async (context) => {
    const { admin, source, target } = context;
    await seed(source());
    await admin.query(`CREATE TABLE ${SOURCE}.always (id int GENERATED ALWAYS AS IDENTITY (START WITH 5) PRIMARY KEY, v text);
      CREATE TABLE ${SOURCE}.by_default (id bigint GENERATED BY DEFAULT AS IDENTITY (INCREMENT BY 10) PRIMARY KEY, v text);
      INSERT INTO ${SOURCE}.always (v) VALUES ('x'); INSERT INTO ${SOURCE}.by_default (v) VALUES ('y')`);
    await moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS);
    const identities = (await admin.query(`SELECT table_name, data_type, identity_generation FROM information_schema.columns
      WHERE table_schema = $1 AND column_name = 'id' AND is_identity = 'YES' ORDER BY 1`, [TARGET])).rows;
    assert.deepEqual(identities.map((/** @type {any} */ row) => Object.values(row).join(':')), ['a__always:integer:ALWAYS', 'a__by_default:bigint:BY DEFAULT']);
    const next = async (/** @type {string} */ table) => (await admin.query(`INSERT INTO ${TARGET}."${table}" (v) VALUES ('z') RETURNING id`)).rows[0].id;
    assert.deepEqual([await next('a__always'), await next('a__by_default')], [6, '11']);
    const owned = (await admin.query(`SELECT pg_get_serial_sequence($1, 'id') AS name`, [`${TARGET}."a__always"`])).rows[0].name;
    assert.equal(owned, `${TARGET}.a__always_id_seq`);
  }));

  it('refuses a function whose body names a relation that is a column\'s name too', () => withSchemas(async (context) => {
    const { admin, source, target } = context;
    await seed(source());
    await admin.query(`SET search_path TO ${SOURCE}; CREATE TABLE n (x integer); CREATE FUNCTION counts() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM n $$; RESET search_path`);
    await refused(context, () => moveIntoNamespace({ driver: source() }, { driver: target() }, OPTIONS), 'JD0021', /names 'n', a relation and a column both/);
  }));
});
