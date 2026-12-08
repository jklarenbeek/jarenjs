//@ts-check
/**
 * @file `planColumnUpgrade` and `planProgramUpgrade` in a store namespace:
 * the plan reads only the named namespace's held definitions, under its
 * physical names, and returns a link in the logical names a chain run in that
 * namespace accepts. The run renders the link again from the namespace's
 * catalog before its first step, so the link planned on one file upgrades
 * another file holding the same namespace as the first held it, and is
 * refused (`JD0021`) where that namespace holds another definition, nothing
 * changed. The default namespace and another namespace on the same file are
 * untouched. On SQLite, column definitions an earlier release created; on a
 * live PostgreSQL server (`JAREN_PG_URL`, a schema of the test's own; skipped
 * without it), the programs of database rules and a generated column an
 * earlier release created.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { explainMapping, migrate, migrationHistory, openStore, planColumnUpgrade, planProgramUpgrade } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect } from '@jarenjs/db/postgres';
import { planEntity } from '../../packages/db/src/ddl.js';
import { CURRENT_SPELLING } from '../../packages/db/src/dialects/program-spellings.js';
import { tempDbPath } from './helpers.js';
import { PG_URL, withPostgres } from './store-core-engines.js';

const skip = !PG_URL && 'JAREN_PG_URL is not set';

const MODEL = { $model: '0.1', collections: { c: { key: '/id',
  schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' },
    q: { type: ['number', 'string'] }, r: { type: ['string', 'number', 'null'] }, n: { type: ['integer', 'string'] }, k: { type: 'string' } } },
  indexes: [{ name: 'by_q', path: '$.q' }, { name: 'by_r', path: '$.r' }, { name: 'by_nk', path: ['$.n', '$.k'], unique: true }] } } };

/** The table an earlier release created for MODEL in namespace `ns`: each union member's column in its first type. @param {string} ns */
const earlier = (ns) => [
  `CREATE TABLE "${ns}__c" ("key" TEXT PRIMARY KEY, "doc" BLOB NOT NULL, `
  + '"gx_q" REAL GENERATED ALWAYS AS (jsonb_extract("doc", \'$."q"\')) VIRTUAL, '
  + '"gx_r" TEXT GENERATED ALWAYS AS (jsonb_extract("doc", \'$."r"\')) VIRTUAL, '
  + '"gx_n" INTEGER GENERATED ALWAYS AS (jsonb_extract("doc", \'$."n"\')) VIRTUAL, '
  + '"gx_k" TEXT GENERATED ALWAYS AS (jsonb_extract("doc", \'$."k"\')) VIRTUAL) STRICT',
  `CREATE UNIQUE INDEX "${ns}__c_by_nk" ON "${ns}__c" ("gx_n", "gx_k")`,
  `CREATE INDEX "${ns}__c_by_q" ON "${ns}__c" ("gx_q")`,
  `CREATE INDEX "${ns}__c_by_r" ON "${ns}__c" ("gx_r")`,
];
const DOCS = [{ id: 'a', q: 2, r: 'x', n: 1, k: 'a' }, { id: 'b', q: 3.5, r: 'y', n: 2, k: 'a' }, { id: 'c', k: 'b' }];

/** @param {string} file @param {(raw: DatabaseSync) => any} read */
const withRaw = (file, read) => {
  const raw = new DatabaseSync(file);
  try { return read(raw); }
  finally { raw.close(); }
};
/** A file whose default namespace and namespace `b` hold MODEL as this release creates it, and namespace `a` as an earlier one did.
 * @param {string} file @param {boolean} [older] - whether namespace `a` holds the earlier definitions */
const build = async (file, older = true) => {
  for (const namespace of [undefined, 'b']) {
    const store = await openStore(MODEL, { driver: nodeDriver(), path: file, ...(namespace === undefined ? {} : { namespace }) });
    await store.collection('c').insert({ id: `${namespace ?? 'default'}-1`, q: 1, k: 'x' });
    await store.close();
  }
  // namespace d holds the earlier definitions too, and keeps them while a's are upgraded
  for (const namespace of older ? ['a', 'd'] : []) {
    withRaw(file, (raw) => {
      for (const sql of earlier(namespace)) raw.exec(sql);
      for (const doc of DOCS) raw.prepare(`INSERT INTO "${namespace}__c" ("key", "doc") VALUES (?, jsonb(?))`).run(doc.id, JSON.stringify(doc));
    });
  }
  // the namespace's store opens over the tables as it found them
  const store = await openStore(MODEL, { driver: nodeDriver(), path: file, namespace: 'a' });
  if (!older) for (const doc of DOCS) await store.collection('c').insert(doc);
  await store.close();
};
/** Every catalog object of one namespace (`undefined` the default one), with its text. @param {string} file @param {string | undefined} namespace */
const catalogOf = (file, namespace) => withRaw(file, (raw) => raw.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()
  .filter((row) => (namespace === undefined ? !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*__/.test(String(row.name)) : String(row.name).startsWith(`${namespace}__`))));
/** The declared type of each generated column of `table`. @param {string} file @param {string} table */
const columnTypes = (file, table) => withRaw(file, (raw) => Object.fromEntries(raw.prepare(
  `SELECT name, type FROM pragma_table_xinfo('${table}') WHERE name LIKE 'gx\\_%' ESCAPE '\\' ORDER BY name`).all().map((row) => [row.name, row.type])));
/** @param {string} file @param {any} [options] */
const columnUpgradeOf = async (file, options = { namespace: 'a' }) => {
  const connection = await nodeDriver().open(file, {});
  try { return await planColumnUpgrade(connection, MODEL, options); }
  finally { await connection.close(); }
};
/** The ids a namespace's history holds. @param {string} file @param {string | undefined} namespace */
const historyOf = async (file, namespace) => (await migrationHistory({ driver: nodeDriver(), path: file, ...(namespace === undefined ? {} : { namespace }) }))
  .history.rows.map((/** @type {any} */ row) => row.id);
/** The ids namespace `a`'s store answers, in key order. @param {string} file */
const idsOf = async (file) => {
  const store = await openStore(MODEL, { driver: nodeDriver(), path: file, namespace: 'a' });
  try { return [await store.collection('c').execute({ $for: { it: '$[*]' }, $where: { $eq: ['$it.k', 'a'] }, $return: '$it.id' })].flat(); }
  finally { await store.close(); }
};

describe('planColumnUpgrade in a store namespace, on SQLite', () => {
  it('plans from the namespace\'s own definitions in logical names, runs in the namespace, and leaves the default namespace and another one untouched', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      await build(dbPath);
      const fresh = columnTypes(dbPath, 'b__c');
      assert.notDeepEqual(columnTypes(dbPath, 'a__c'), fresh);
      // the default namespace and namespace b plan nothing: what they hold is current
      assert.deepEqual((await columnUpgradeOf(dbPath, {})).migration.steps, []);
      assert.deepEqual((await columnUpgradeOf(dbPath, { namespace: 'b' })).migration.steps, []);
      const { migration, report } = await columnUpgradeOf(dbPath);
      assert.ok(migration.steps.length > 0);
      assert.ok(report.upgraded.length > 0 && report.upgraded.every((/** @type {string} */ name) => name.startsWith('c.')), JSON.stringify(report));
      // the link names the logical objects alone, and records what a run renders it again from
      for (const step of migration.steps) assert.doesNotMatch(`${step.sql}\n${step.note}`, /\ba__/, step.sql);
      assert.deepEqual(migration.upgrade, { plan: 'columns', model: MODEL, options: {} });
      assert.equal(migration.id, `upgrade-${migration.to.slice(0, 8)}`);
      const before = { main: catalogOf(dbPath, undefined), b: catalogOf(dbPath, 'b'), d: catalogOf(dbPath, 'd') };
      assert.deepEqual((await migrate({ driver: nodeDriver(), path: dbPath, namespace: 'a' }, [migration], { baseline: MODEL, model: MODEL })).applied, [migration.id]);
      assert.deepEqual(columnTypes(dbPath, 'a__c'), fresh);
      assert.deepEqual({ main: catalogOf(dbPath, undefined), b: catalogOf(dbPath, 'b'), d: catalogOf(dbPath, 'd') }, before);
      assert.deepEqual((await columnUpgradeOf(dbPath, { namespace: 'd' })).migration.steps, migration.steps);
      assert.deepEqual(await idsOf(dbPath), ['a', 'b']);
      assert.deepEqual((await columnUpgradeOf(dbPath)).migration.steps, []);
      // the default namespace's history holds no link: the namespace's does
      assert.deepEqual(await historyOf(dbPath, 'a'), [migration.id]);
      assert.deepEqual(await historyOf(dbPath, undefined), []);
    }
    finally { cleanup(); }
  });

  it('runs a link planned on one file on another holding the namespace alike, and refuses it where the namespace holds other definitions', async () => {
    const one = tempDbPath(), two = tempDbPath(), three = tempDbPath();
    try {
      await build(one.dbPath);
      const { migration } = await columnUpgradeOf(one.dbPath);
      // the same earlier definitions: rendered again there, the link is the one planned here
      await build(two.dbPath);
      assert.deepEqual((await migrate({ driver: nodeDriver(), path: two.dbPath, namespace: 'a' }, [migration], { baseline: MODEL, model: MODEL })).applied, [migration.id]);
      assert.deepEqual(columnTypes(two.dbPath, 'a__c'), columnTypes(two.dbPath, 'b__c'));
      // namespace a holds this release's definitions: the link is refused before its first step, nothing changed
      await build(three.dbPath, false);
      const snapshot = `${three.dbPath}.before`;
      copyFileSync(three.dbPath, snapshot);
      const held = catalogOf(three.dbPath, 'a');
      await assert.rejects(migrate({ driver: nodeDriver(), path: three.dbPath, namespace: 'a' }, [migration], { baseline: MODEL, model: MODEL }),
        { code: 'JD0021', message: new RegExp(`^JD0021: migration '${migration.id}' is not what planColumnUpgrade renders for the definitions namespace 'a' holds `
          + '\\(it renders 0 step\\(s\\) where the document holds \\d+, the first it does not render being step 0\\): the link was planned over other '
          + 'definitions than the namespace\'s tables hold, or changed since; plan the upgrade again in namespace \'a\' on this database$') });
      assert.deepEqual(catalogOf(three.dbPath, 'a'), held);
      assert.deepEqual(await historyOf(three.dbPath, 'a'), []);
    }
    finally { one.cleanup(); two.cleanup(); three.cleanup(); }
  });

  it('refuses a document whose upgrade record does not hold its identity, before anything runs', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      await build(dbPath);
      const { migration } = await columnUpgradeOf(dbPath);
      const other = structuredClone(MODEL);
      /** @type {any} */ (other.collections.c.schema.properties).extra = { type: 'string' };
      const forged = { ...migration, upgrade: { ...migration.upgrade, model: other } };
      const held = catalogOf(dbPath, 'a');
      await assert.rejects(migrate({ driver: nodeDriver(), path: dbPath, namespace: 'a' }, [forged], { baseline: MODEL, model: MODEL }),
        { code: 'JD0021', message: /records an upgrade its run cannot render again/ });
      assert.deepEqual(catalogOf(dbPath, 'a'), held);
      // a statement added to the planned ones is no step the planner renders: refused before any step runs
      const added = { ...migration, steps: [...migration.steps, { kind: 'sql', sql: 'DELETE FROM "c"', note: 'by hand' }] };
      await assert.rejects(migrate({ driver: nodeDriver(), path: dbPath, namespace: 'a' }, [added], { baseline: MODEL, model: MODEL }),
        { code: 'JD0021', message: new RegExp(`is not what planColumnUpgrade renders for the definitions namespace 'a' holds \\(it renders ${migration.steps.length} step\\(s\\) `
          + `where the document holds ${migration.steps.length + 1}, the first it does not render being step ${migration.steps.length}\\)`) });
      assert.deepEqual(catalogOf(dbPath, 'a'), held);
      assert.deepEqual(await idsOf(dbPath), ['a', 'b']);
      // a repair names programs as the open names them: not planned in a namespace
      const connection = await nodeDriver().open(dbPath, {});
      try { assert.throws(() => planProgramUpgrade(connection, MODEL, { namespace: 'a', repair: ['c.x'] }), { code: 'JD0013', message: /option 'repair' is not planned in namespace 'a'/ }); }
      finally { await connection.close(); }
    }
    finally { cleanup(); }
  });

  it('plans byte for byte as before without a namespace', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      await build(dbPath);
      // the default namespace holds this release's definitions; namespace a's earlier ones are not its to read
      const connection = await nodeDriver().open(dbPath, {});
      try {
        const plain = await planColumnUpgrade(connection, MODEL);
        assert.equal(plain.migration.upgrade, undefined);
        assert.deepEqual(plain.migration.steps, []);
        assert.deepEqual(Object.keys(plain.migration), ['$migration', 'id', 'from', 'to', 'identity', 'steps']);
      }
      finally { await connection.close(); }
    }
    finally { cleanup(); }
  });
});

const CHILD = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, ref: { type: 'integer' } } };
/** @param {any} match @param {string[]} [on] */
const requires = (match, on = ['insert']) => ({ name: on.join('_'), on, enforcement: 'database', assert: { '$exists-row': { entity: 'Parent', match } } });
/** Parents with a status; children whose rules probe them by the key on insert and by the key and status on update. */
const RULED = { $model: '0.1', entities: {
  Parent: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, status: { type: 'string' } } } },
  Child: { schema: CHILD, invariants: [requires({ id: '$.new.ref' }), requires({ id: '$.new.ref', status: 'open' }, ['update'])] },
} };
/** `sql` as a statement that replaces the function it creates. @param {string} sql */
const orReplace = (sql) => sql.replace(/^CREATE FUNCTION /, 'CREATE OR REPLACE FUNCTION ');
/** Install each function of RULED's Child in namespace `namespace` as spelling `spelling` plans it in `schema`, as an earlier release left it.
 * @param {any} pool @param {string} schema @param {string} namespace @param {number} spelling */
const install = async (pool, schema, namespace, spelling) => {
  const mapping = explainMapping(RULED, { namespace });
  const plan = /** @type {any} */ (planEntity('Child', mapping.entities.Child, mapping, postgresDialect({ searchPath: schema })));
  for (const item of plan.programsAt(spelling)) if (item.type === 'function') await pool.query(orReplace(item.sql));
};
/** Each function and trigger of the schema, but namespace a's. @param {any} pool @param {string} schema */
const othersOf = async (pool, schema) => ({
  functions: (await pool.query('SELECT p.proname AS name, p.prosrc AS source FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
    + 'WHERE n.nspname = $1 ORDER BY 1', [schema])).rows.filter((/** @type {any} */ row) => !row.name.includes('_a__')),
  triggers: (await pool.query('SELECT t.tgname AS name, c.relname AS owner, pg_get_triggerdef(t.oid) AS sql FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid '
    + 'JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1', [schema])).rows
    .filter((/** @type {any} */ row) => !row.owner.startsWith('a__')),
});
/** The programs a namespace's store reports as an earlier release planned them. @param {any} driver @param {string} [namespace] */
const earlierOf = async (driver, namespace = 'a') => {
  const store = await openStore(RULED, { driver, namespace });
  try { return store.earlierPrograms.map((/** @type {any} */ entry) => `${entry.table}.${entry.program}:${entry.spelling}`); }
  finally { await store.close(); }
};
/** @param {any} driver @param {any} [options] */
const programUpgradeOf = async (driver, options = { namespace: 'a' }) => {
  const connection = await driver.open();
  try { return await planProgramUpgrade(connection, RULED, options); }
  finally { await connection.close(); }
};

describe('planProgramUpgrade in a store namespace, on PostgreSQL', () => {
  it('replaces the namespace\'s earlier programs by a link in logical names, run in the namespace, the default namespace and another one untouched', { skip }, () =>
    withPostgres(async ({ pool, schema, driver }) => {
      for (const namespace of [undefined, 'a', 'b']) await (await openStore(RULED, { driver: driver(), ...(namespace === undefined ? {} : { namespace }) })).close();
      // namespace b holds the earlier programs too, and keeps them while a's are replaced
      await install(pool, schema, 'a', 0);
      await install(pool, schema, 'b', 0);
      assert.equal((await earlierOf(driver())).length, 2);
      assert.deepEqual((await programUpgradeOf(driver(), {})).migration.steps, []);
      assert.equal((await programUpgradeOf(driver(), { namespace: 'b' })).migration.steps.length, 2);
      const { migration, report } = await programUpgradeOf(driver());
      assert.deepEqual(report, { upgraded: ['Child._jaren_rule_5_Child_insert', 'Child._jaren_rule_5_Child_update'], absent: [], repaired: [] });
      assert.equal(migration.steps.length, 2);
      for (const step of migration.steps) assert.doesNotMatch(`${step.sql}\n${step.note}`, /a__/, step.sql);
      assert.deepEqual(migration.upgrade, { plan: 'programs', model: RULED, options: {} });
      const before = await othersOf(pool, schema);
      const target = { driver: driver(), namespace: 'a' };
      assert.deepEqual((await migrate(target, [migration], { baseline: RULED, model: RULED, shadow: false })).applied, [migration.id]);
      assert.deepEqual(await earlierOf(driver()), []);
      assert.deepEqual(await othersOf(pool, schema), before);
      assert.equal((await earlierOf(driver(), 'b')).length, 2);
      assert.deepEqual((await programUpgradeOf(driver())).migration.steps, []);
      // the rule judges the namespace's writes as this release plans it
      const store = await openStore(RULED, { driver: driver(), namespace: 'a' });
      try {
        await store.entity('Parent').create({ id: 1, status: 'open' });
        await store.saveChanges();
        await assert.rejects(async () => {
          await store.entity('Child').create({ id: 1, ref: 2 });
          await store.saveChanges();
        }, { code: 'JD2096' });
      }
      finally { await store.close(); }
    }));

  it('refuses a link planned over earlier programs once the namespace holds this release\'s, nothing changed', { skip }, () =>
    withPostgres(async ({ pool, schema, driver }) => {
      // the link names the schema it was planned in, so the namespace changes under it in the same schema
      await (await openStore(RULED, { driver: driver(), namespace: 'a' })).close();
      await install(pool, schema, 'a', 0);
      const { migration } = await programUpgradeOf(driver());
      assert.equal(migration.steps.length, 2);
      await install(pool, schema, 'a', CURRENT_SPELLING);
      const functions = async () => (await pool.query('SELECT p.proname AS name, p.prosrc AS source FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
        + 'WHERE n.nspname = $1 ORDER BY 1', [schema])).rows;
      const held = await functions();
      await assert.rejects(migrate({ driver: driver(), namespace: 'a' }, [migration], { baseline: RULED, model: RULED, shadow: false }),
        { code: 'JD0021', message: new RegExp(`^JD0021: migration '${migration.id}' is not what planProgramUpgrade renders for the definitions namespace 'a' holds `
          + '\\(it renders 0 step\\(s\\) where the document holds 2, the first it does not render being step 0\\)') });
      assert.deepEqual(await functions(), held);
    }));
});

const INT = { type: 'integer' };
/** A member a query reads under the guard of a container the schema leaves open, which an earlier release's generated column did not take. */
const OPEN = { $model: '0.1', collections: { rows: { key: '/id',
  schema: { type: 'object', properties: { id: { type: 'string' }, u: { items: INT, properties: { 0: INT } } } },
  indexes: [{ name: 'by_u0', path: '$.u[0]' }] } } };

describe('planColumnUpgrade in a store namespace, on PostgreSQL', () => {
  it('rebuilds the namespace\'s earlier column in logical names, the default namespace and another one untouched', { skip }, () =>
    withPostgres(async ({ pool, schema, driver }) => {
      const number = `(CASE WHEN jsonb_typeof(("doc" #> '{"u","0"}')) = 'number' THEN (("doc" #> '{"u","0"}'))::numeric END)`;
      for (const namespace of ['a', 'd']) {
        await pool.query(`CREATE TABLE "${schema}"."${namespace}__rows" ("key" text COLLATE "C" PRIMARY KEY, "doc" jsonb NOT NULL, "rid" bigserial, `
          + `"gx_u_0" numeric GENERATED ALWAYS AS (${number}) STORED)`);
        await pool.query(`CREATE INDEX "${namespace}__rows_by_u0" ON "${schema}"."${namespace}__rows" ("gx_u_0")`);
      }
      await (await openStore(OPEN, { driver: driver() })).close();
      for (const namespace of ['a', 'd']) await (await openStore(OPEN, { driver: driver(), namespace })).close();
      const definitions = async () => (await pool.query("SELECT c.relname AS owner, a.attname AS name, pg_get_expr(d.adbin, d.adrelid) AS expression FROM pg_attrdef d "
        + 'JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum JOIN pg_class c ON c.oid = d.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace '
        + "WHERE n.nspname = $1 AND a.attname LIKE 'gx\\_%' ORDER BY 1, 2", [schema])).rows;
      const plan = async (/** @type {any} */ options) => {
        const connection = await driver().open();
        try { return await planColumnUpgrade(connection, OPEN, options); }
        finally { await connection.close(); }
      };
      assert.deepEqual((await plan({})).migration.steps, []);
      const { migration, report } = await plan({ namespace: 'a' });
      assert.ok(migration.steps.length > 0 && report.upgraded.every((/** @type {string} */ name) => name.startsWith('rows.')), JSON.stringify(report));
      for (const step of migration.steps) assert.doesNotMatch(step.sql, /a__/, step.sql);
      const before = (await definitions()).filter((/** @type {any} */ row) => !row.owner.startsWith('a__'));
      assert.deepEqual((await migrate({ driver: driver(), namespace: 'a' }, [migration], { baseline: OPEN, model: OPEN, shadow: false })).applied, [migration.id]);
      assert.deepEqual((await definitions()).filter((/** @type {any} */ row) => !row.owner.startsWith('a__')), before);
      assert.deepEqual((await plan({ namespace: 'a' })).migration.steps, []);
      assert.equal((await plan({ namespace: 'd' })).migration.steps.length, migration.steps.length);
    }));
});
