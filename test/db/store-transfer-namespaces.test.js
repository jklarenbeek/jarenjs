//@ts-check
/**
 * @file Copying several store namespaces of one database in one call
 * (`transferStore` with `stores`, MIGRATION-FORMAT §6.5). One SQLite file
 * holding a default store and two namespaced ones, each migrated on its own
 * chain to its own model, is copied into one PostgreSQL schema and back, and
 * every report agrees; a list scan answers, per store, the single form's own
 * report. The copy is one target transaction: a refusal in the second store,
 * whether it is found before the first row is written or only once the
 * first store's rows are in, leaves the first store's tables empty too. A
 * list naming a namespace twice, or mixed with one store's options, is
 * refused before anything opens.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import nodePath from 'node:path';

import { migrate, openStore, planModelMigration, sqliteDialect, transferStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const url = process.env.JAREN_PG_URL;
const SCHEMAS = ['jaren_transfer_ns_a', 'jaren_transfer_ns_b'];

/** The default store's model and the one namespace's: collections, an entity whose rule finds a row
 * of another, and a relation by foreign key with a join table. */
const MODEL = {
  $model: '0.1',
  collections: {
    items: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n: { type: 'number' } } },
      indexes: [{ name: 'by_n', path: '$.n' }] },
    log: { schema: { type: 'object' }, key: null, identity: 'integer' },
  },
  entities: {
    T: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, ref: { type: 'integer' } } },
      invariants: [{ name: 'ref', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'P', match: { id: '$.new.ref' } } } }] },
    P: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, label: { type: 'string' } } } },
    User: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } }, name: { type: 'string' },
      posts: { 'x-entity': { relation: { to: 'Post', many: true, via: 'authorId', onDelete: 'cascade' } } },
      labels: { 'x-entity': { relation: { to: 'Label', many: true } } } } } },
    Label: { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', 'x-entity': { key: true } } } } },
    Post: { schema: { type: 'object', required: ['pid'], properties: { pid: { type: 'integer', 'x-entity': { key: true } }, authorId: { type: 'string' } } } },
  },
};
/** Another namespace's model, of other tables. */
const SHOP = {
  $model: '0.1',
  collections: { orders: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, total: { type: 'number' } } } } },
  entities: { Customer: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } } } },
};
/** The stores one database holds: the default store, then two namespaces, each at its own model. */
const STORES = [{ model: MODEL }, { model: SHOP, namespace: 'shop' }, { model: MODEL, namespace: 'crm' }];

/** The zero-step baseline each store's chain starts with. @param {any} dialect @param {any} model */
const baseline = (dialect, model) => planModelMigration(model, model, { dialect, id: '0000-baseline' }).migration;

/** Open a store of `model` on `side` (creating its tables), write `seed` into it, and record its chain's baseline.
 * @param {any} side @param {any} dialect @param {any} model @param {(store: any) => Promise<void>} [seed] */
async function prepare(side, dialect, model, seed = async () => {}) {
  const store = await openStore(model, { ...side, jobs: true });
  try { await seed(store); }
  finally { await store.close(); }
  await migrate(side, [baseline(dialect, model)], { baseline: model, model, shadow: false });
}

/** Rows of every kind `MODEL` declares, and a pending job. @param {any} store */
async function seed(store) {
  await store.collection('items').insert({ id: 'i1', n: 1, tags: ['a'] });
  await store.collection('items').insert({ id: 'i2', n: 2.5, text: 'é ☃ 😀' });
  await store.collection('log').insert({ seen: 1 });
  await store.entity('P').create({ id: 1, label: 'one' });
  await store.entity('User').create({ id: 'u1', name: 'ada' });
  await store.entity('Label').create({ name: 'red' });
  await store.saveChanges();
  store.entity('User').link('u1', 'labels', 'red');
  await store.entity('T').create({ ref: 1 });
  await store.entity('Post').create({ pid: 7, authorId: 'u1' });
  await store.saveChanges();
  await store.jobs.enqueue('mail', { to: 'ada' }, { id: 'job-pending' });
}

/** Rows of `SHOP`. @param {any} store */
async function seedShop(store) {
  await store.collection('orders').insert({ id: 'o1', total: 12.5 });
  await store.collection('orders').insert({ id: 'o2', total: 3 });
  await store.entity('Customer').create({ id: 1, name: 'bob' });
  await store.saveChanges();
}

/** The seed of each of `STORES`. */
const SEEDS = [seed, seedShop, seed];

/** Prepare every one of `STORES` on `side`, seeded or empty. @param {any} side @param {any} dialect @param {boolean} seeded */
async function prepareAll(side, dialect, seeded) {
  for (const [i, { model, namespace }] of STORES.entries())
    await prepare(namespace === undefined ? side : { ...side, namespace }, dialect, model, seeded ? SEEDS[i] : undefined);
}

/** Run `body` over a directory of its own, removed after it. @param {(dir: string) => Promise<void>} body */
const onDir = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(nodePath.dirname(dbPath)); }
  finally { cleanup(); }
};

/** A SQLite file in `dir`. @param {string} dir @param {string} name */
const file = (dir, name) => ({ driver: nodeDriver(), path: nodePath.join(dir, name) });

/** Run `body` with two fresh schemas of its own, an admin client and a pool; drop the schemas after.
 * @param {(context: { admin: any, side: (schema: string) => any }) => Promise<void>} body */
async function withSchemas(body) {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const drop = SCHEMAS.map((schema) => `DROP SCHEMA IF EXISTS ${schema} CASCADE`).join('; ');
  try {
    await admin.query(`${drop}; ${SCHEMAS.map((schema) => `CREATE SCHEMA ${schema}`).join('; ')}`);
    await body({ admin, side: (schema) => ({ driver: postgresDriver(pool, { schema }) }) });
  }
  finally {
    await pool.end();
    await admin.query(drop);
    await admin.end();
  }
}

/** Each store's tables of a list report. @param {any} report */
const tablesOf = (report) => report.stores.map((/** @type {any} */ store) => store.tables);

/** A row count of a SQLite file's table. @param {string} path @param {string} table */
function countIn(path, table) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Number(/** @type {any} */ (db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()).n); }
  finally { db.close(); }
}

/** The default store's tables a target holds rows in, of those the second store's refusal must leave empty. */
const FIRST_TABLES = ['items', 'log', 'P', 'T', 'User', 'Label', 'Post', 'Label_User', '_jaren_jobs'];

describe('transferStore with several namespaces of one SQLite file', () => {
  it('scans the list as each store\'s own scan, and copies it whole into another file', () => onDir(async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db');
    await prepareAll(source, sqliteDialect, true);
    await prepareAll(target, sqliteDialect, false);
    const scan = await transferStore(source, null, { stores: STORES });
    assert.deepEqual([scan.format, scan.version, scan.from, scan.to, scan.scanned],
      ['jaren-transfer-stores-report', 1, { dialect: 'sqlite' }, null, true]);
    assert.deepEqual(scan.stores.map((/** @type {any} */ store) => store.namespace), [null, 'shop', 'crm']);
    // each entry is the single form's report of its store, the same record a call for it alone answers
    for (const [i, { model, namespace }] of STORES.entries())
      assert.deepEqual(scan.stores[i], await transferStore(source, null, { model, namespace }));
    assert.deepEqual(scan.stores[1].tables.map((/** @type {any} */ t) => [t.table, t.rows]),
      [['orders', 2], ['Customer', 1], ['_jaren_jobs', 0], ['_jaren_job_checkpoints', 0]]);

    const report = await transferStore(source, target, { stores: STORES, batchSize: 1 });
    assert.deepEqual([report.format, report.to, report.scanned], ['jaren-transfer-stores-report', { dialect: 'sqlite' }, false]);
    assert.deepEqual(tablesOf(report), tablesOf(scan));
    assert.deepEqual(tablesOf(await transferStore(target, null, { stores: STORES })), tablesOf(scan));
    assert.deepEqual([countIn(target.path, 'items'), countIn(target.path, 'shop__orders'), countIn(target.path, 'crm__items')], [2, 2, 2]);
  }));
});

describe('transferStore with several namespaces: one target transaction', () => {
  const pair = [{ model: MODEL }, { model: MODEL, namespace: 'crm' }];
  /** Prepare a seeded source and an empty target of `pair`. @param {string} dir */
  const sides = async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db');
    for (const side of [source, target])
      for (const { namespace } of pair)
        await prepare(namespace === undefined ? side : { ...side, namespace }, sqliteDialect, MODEL, side === source ? seed : undefined);
    return { source, target };
  };

  it('refuses a second store whose target table holds a row, the first store\'s tables left empty', () => onDir(async (dir) => {
    const { source, target } = await sides(dir);
    const store = await openStore(MODEL, { ...target, namespace: 'crm', jobs: true });
    try { await store.collection('log').insert({ seen: 0 }); }
    finally { await store.close(); }
    const error = await transferStore(source, target, { stores: pair }).then(() => assert.fail('transferred'), (/** @type {any} */ e) => e);
    assert.equal(error.code, 'JD0029', error.message);
    assert.match(error.message, /target's table\(s\) 'log' in namespace 'crm' hold rows/);
    for (const table of FIRST_TABLES) assert.equal(countIn(target.path, table), 0, table);
  }));

  it('rolls back the first store\'s rows when the second store\'s copy fails once they are in', () => onDir(async (dir) => {
    const { source, target } = await sides(dir);
    // the second store's posts name an author its source no longer holds: found only by the check after every row is in
    const db = new DatabaseSync(source.path, { enableForeignKeyConstraints: false });
    try { db.exec('DELETE FROM "crm__Label_User"; DELETE FROM "crm__User"'); }
    finally { db.close(); }
    const error = await transferStore(source, target, { stores: pair }).then(() => assert.fail('transferred'), (/** @type {any} */ e) => e);
    assert.equal(error.code, 'JD0029', error.message);
    assert.match(error.message, /the copy was rolled back: table 'Post' in namespace 'crm' holds 1 row\(s\) whose foreign key names no row of 'User'/);
    for (const table of FIRST_TABLES) assert.equal(countIn(target.path, table), 0, table);
    for (const table of ['crm__items', 'crm__Post']) assert.equal(countIn(target.path, table), 0, table);
  }));
});

describe('transferStore with several namespaces: refused before anything opens', () => {
  it('refuses a namespace named twice, a list mixed with one store\'s options, and a malformed entry', async () => {
    let opens = 0;
    const side = { driver: { open: () => { opens += 1; throw new Error('opened'); } }, path: 'never.db' };
    /** @param {any} options @param {RegExp} message */
    const refusedType = async (options, message) => {
      await assert.rejects(transferStore(side, side, options), (/** @type {any} */ error) => {
        assert.ok(error instanceof TypeError, `${error?.constructor?.name}: ${error?.message}`);
        assert.match(error.message, message);
        return true;
      });
    };
    await refusedType({ stores: [{ model: MODEL, namespace: 'a' }, { model: SHOP, namespace: 'a' }] }, /stores\[1\] names namespace 'a' a second time/);
    await refusedType({ stores: [{ model: MODEL }, { model: SHOP, namespace: undefined }] }, /stores\[1\] names the default namespace a second time/);
    await refusedType({ model: MODEL, stores: [{ model: SHOP, namespace: 'shop' }] }, /\{ stores \} or \{ model, namespace\? \}, not both: give option 'model'/);
    await refusedType({ namespace: 'shop', stores: [{ model: SHOP, namespace: 'shop' }] }, /not both: give option 'namespace'/);
    await refusedType({ expressions: {}, stores: [{ model: SHOP, namespace: 'shop' }] }, /not both: give option 'expressions'/);
    await refusedType({ stores: [] }, /'stores' must be a non-empty array/);
    await refusedType({ stores: [{ namespace: 'shop' }] }, /stores\[0\] needs \{ model \}/);
    await refusedType({ stores: [{ model: SHOP, namespace: 'Shop' }] }, /stores\[0\] member 'namespace' must be lower-case/);
    await assert.rejects(transferStore(side, side, { stores: [{ model: SHOP, modle: SHOP }] }),
      (/** @type {any} */ error) => error.code === 'JD0013' && /stores\[0\] option 'modle' is not one it reads/.test(error.message));
    assert.equal(opens, 0);
  });
});

describe('transferStore with several namespaces between SQLite and PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('copies a SQLite file\'s three stores into one schema and back, every report equal', () => onDir((dir) => withSchemas(async ({ side }) => {
    const [a] = SCHEMAS;
    const first = file(dir, 'first.db'), last = file(dir, 'last.db');
    const pg = side(a);
    await prepareAll(first, sqliteDialect, true);
    await prepareAll(pg, postgresDialect({ searchPath: a }), false);
    await prepareAll(last, sqliteDialect, false);
    const there = await transferStore(first, pg, { stores: STORES, batchSize: 2 });
    assert.deepEqual([there.from, there.to], [{ dialect: 'sqlite' }, { dialect: 'postgres' }]);
    const back = await transferStore(pg, last, { stores: STORES, batchSize: 2 });
    assert.deepEqual([back.from, back.to], [{ dialect: 'postgres' }, { dialect: 'sqlite' }]);
    assert.deepEqual(tablesOf(back), tablesOf(there));
    assert.deepEqual(tablesOf(await transferStore(last, null, { stores: STORES })), tablesOf(there));
    assert.deepEqual(tablesOf(await transferStore(first, null, { stores: STORES })), tablesOf(there));
    const store = await openStore(SHOP, { ...pg, namespace: 'shop' });
    try {
      assert.deepEqual(await store.collection('orders').execute([{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.total' }]), [12.5, 3]);
    }
    finally { await store.close(); }
  })));

  it('refuses a value PostgreSQL cannot hold in the second store, the first store\'s tables left empty', () => onDir((dir) => withSchemas(async ({ admin, side }) => {
    const [a] = SCHEMAS;
    const source = file(dir, 'odd.db');
    const pg = side(a);
    const pair = [{ model: MODEL }, { model: SHOP, namespace: 'shop' }];
    await prepare(source, sqliteDialect, MODEL, seed);
    await prepare({ ...source, namespace: 'shop' }, sqliteDialect, SHOP, async (store) => {
      await store.collection('orders').insert({ id: 'nul', note: 'a\u0000b' });
    });
    await prepare(pg, postgresDialect({ searchPath: a }), MODEL);
    await prepare({ ...pg, namespace: 'shop' }, postgresDialect({ searchPath: a }), SHOP);
    const error = await transferStore(source, pg, { stores: pair }).then(() => assert.fail('transferred'), (/** @type {any} */ e) => e);
    assert.equal(error.code, 'JD0029', error.message);
    assert.match(error.message, /1 value\(s\) the postgres target cannot hold as read \(nul-character in table 'orders' in namespace 'shop' at key "nul"/);
    // the error's report is the list form's, each store's scan in its place
    assert.equal(error.report.format, 'jaren-transfer-stores-report');
    assert.deepEqual(error.report.stores.map((/** @type {any} */ store) => store.refusedCount), [0, 1]);
    assert.deepEqual(error.report.stores[1].refused, [{ table: 'orders', key: 'nul', column: 'doc', path: '/note', reason: 'nul-character' }]);
    for (const table of ['items', 'log', '"P"', '_jaren_jobs', 'shop__orders'])
      assert.equal(Number((await admin.query(`SELECT count(*) AS n FROM ${a}.${table}`)).rows[0].n), 0, table);
  })));
});
