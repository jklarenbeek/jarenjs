//@ts-check
/**
 * @file Copying a store from one namespace into another (`transferStore`
 * with `namespace: { from, to }`, MIGRATION-FORMAT §6.5). The source's rows
 * are read under `from` and written under `to`, each a namespace or `null`
 * for the default namespace: an application's own file (its default
 * namespace) copied into a namespace of a shared file, one namespace into
 * another, and a namespace into the default one. Each table hashes alike
 * under either namespace, the report names both (`version` 2), and the
 * target's other namespaces are left as they were. A target table under
 * `to` holding rows refuses the copy; one under `from` does not. An owner
 * lease is read where the copy works: under `from` on the source and under
 * `to` on the target. A physical layout's table, its codecs and its
 * AUTOINCREMENT counter cross the namespace change too, and on PostgreSQL a
 * key the database allocates goes on above the copied keys under `to`.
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
const SCHEMA = 'jaren_transfer_ns_change';

/** Collections, one keyed by the database; entities whose rule finds a row of another, and a relation with a join table. */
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
      labels: { 'x-entity': { relation: { to: 'Label', many: true } } } } } },
    Label: { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', 'x-entity': { key: true } } } } },
  },
};
/** Another model, of other tables. */
const SHOP = {
  $model: '0.1',
  collections: { orders: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, total: { type: 'number' } } } } },
};

/** The zero-step baseline a chain starts with. @param {any} dialect @param {any} model */
const baseline = (dialect, model) => planModelMigration(model, model, { dialect, id: '0000-baseline' }).migration;

/** Open a store of `model` in `namespace` of `side` (creating its tables), write `seed` into it, and record its baseline.
 * @param {any} side @param {string | undefined} namespace @param {any} [model] @param {(store: any) => Promise<void>} [seed] @param {any} [dialect] */
async function prepare(side, namespace, model = MODEL, seed = async () => {}, dialect = sqliteDialect) {
  const at = namespace === undefined ? side : { ...side, namespace };
  const store = await openStore(model, { ...at, jobs: true });
  try { await seed(store); }
  finally { await store.close(); }
  await migrate(at, [baseline(dialect, model)], { baseline: model, model, shadow: false });
}

/** Rows of every kind `MODEL` declares, and a pending job. @param {any} store */
async function seed(store) {
  await store.collection('items').insert({ id: 'i1', n: 1, tags: ['a'] });
  await store.collection('items').insert({ id: 'i2', n: 2.5, text: 'é ☃ 😀' });
  await store.collection('log').insert({ seen: 1 });
  await store.collection('log').insert({ seen: 2 });
  await store.entity('P').create({ id: 1, label: 'one' });
  await store.entity('User').create({ id: 'u1', name: 'ada' });
  await store.entity('Label').create({ name: 'red' });
  await store.saveChanges();
  store.entity('User').link('u1', 'labels', 'red');
  await store.entity('T').create({ ref: 1 });
  await store.saveChanges();
  await store.jobs.enqueue('mail', { to: 'ada' }, { id: 'job-pending' });
}

/** Other rows, so a namespace the copy leaves alone is told apart. @param {any} store */
async function seedOther(store) {
  await store.collection('items').insert({ id: 'other', n: 9 });
}

/** Rows of `SHOP`. @param {any} store */
async function seedShop(store) {
  await store.collection('orders').insert({ id: 'o1', total: 12.5 });
}

/** Run `body` over a directory of its own, removed after it. @param {(dir: string) => Promise<void>} body */
const onDir = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(nodePath.dirname(dbPath)); }
  finally { cleanup(); }
};

/** A SQLite file in `dir`. @param {string} dir @param {string} name */
const file = (dir, name) => ({ driver: nodeDriver(), path: nodePath.join(dir, name) });

/** Every row a query reads from a SQLite file. @param {string} path @param {string} sql */
function sqliteRows(path, sql) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); }
  finally { db.close(); }
}

/** A table's row count in a SQLite file. @param {string} path @param {string} table */
const countIn = (path, table) => Number(sqliteRows(path, `SELECT count(*) AS n FROM "${table}"`)[0].n);

/** The model's tables of a report, the job tables aside (their rows carry each run's clock). @param {any} report */
const modelRows = (report) => report.tables.filter((/** @type {any} */ t) => !t.kind.startsWith('job'));

/** Refused `JD0029` with `message`. @param {Promise<any>} call @param {RegExp} message */
async function refused(call, message) {
  const error = await call.then(() => assert.fail('transferred'), (/** @type {any} */ failure) => failure);
  assert.equal(error.code, 'JD0029', error.message);
  assert.match(error.message, message);
  return error;
}

describe('transferStore from one namespace into another between SQLite files', () => {
  it('copies a file\'s default namespace into a namespace of a shared file, its other namespaces left alone', () => onDir(async (dir) => {
    const source = file(dir, 'own.db'), target = file(dir, 'suite.db');
    await prepare(source, undefined, MODEL, seed);
    await prepare(target, undefined, MODEL, seedOther);
    await prepare(target, 'labels');
    const before = modelRows(await transferStore(target, null, { model: MODEL }));
    const namespace = { from: null, to: 'labels' };
    const scan = await transferStore(source, null, { model: MODEL, namespace });
    assert.deepEqual([scan.format, scan.version, scan.namespace, scan.scanned], ['jaren-transfer-report', 2, { from: null, to: 'labels' }, true]);
    // the tables are the model's, read under the source's namespace, and hash as one namespace's own scan
    assert.deepEqual(scan.tables, (await transferStore(source, null, { model: MODEL })).tables);
    assert.deepEqual(scan.tables.map((/** @type {any} */ t) => [t.table, t.rows]), [['items', 2], ['log', 2], ['P', 1], ['T', 1],
      ['User', 1], ['Label', 1], ['Label_User', 1], ['_jaren_jobs', 1], ['_jaren_job_checkpoints', 0]]);
    // what is not carried is the source's, under its own namespace
    assert.ok(scan.notCarried.some((/** @type {any} */ t) => t.table === '_jaren_migrations' && t.kind === 'history' && t.rows === 1));

    const report = await transferStore(source, target, { model: MODEL, namespace, batchSize: 1 });
    assert.deepEqual(report, { ...scan, to: { dialect: 'sqlite' }, scanned: false });
    assert.deepEqual((await transferStore(target, null, { model: MODEL, namespace: 'labels' })).tables, scan.tables);
    assert.deepEqual([countIn(target.path, 'labels__items'), countIn(target.path, 'labels___jaren_jobs'), countIn(target.path, 'labels__Label_User')], [2, 1, 1]);
    assert.deepEqual(modelRows(await transferStore(target, null, { model: MODEL })), before);
    assert.deepEqual(sqliteRows(target.path, 'SELECT "key" FROM "items"'), [{ key: 'other' }]);
    const store = await openStore(MODEL, { ...target, namespace: 'labels', jobs: true });
    try {
      assert.deepEqual(await store.collection('items').execute([{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }]), ['i1', 'i2']);
      assert.equal(await store.collection('log').insert({ seen: 3 }), 3);
      assert.equal((await store.jobs.get('job-pending'))?.state, 'pending');
    }
    finally { await store.close(); }
  }));

  it('copies namespace a into namespace b of another file, and namespace b back into the default namespace', () => onDir(async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db'), last = file(dir, 'last.db');
    await prepare(source, 'a', MODEL, seed);
    await prepare(target, 'a', MODEL, seedOther);
    await prepare(target, 'b');
    await prepare(last, undefined);
    const report = await transferStore(source, target, { model: MODEL, namespace: { from: 'a', to: 'b' } });
    assert.deepEqual([report.version, report.namespace], [2, { from: 'a', to: 'b' }]);
    assert.deepEqual(report.tables, (await transferStore(source, null, { model: MODEL, namespace: 'a' })).tables);
    assert.deepEqual([countIn(target.path, 'b__items'), countIn(target.path, 'a__items')], [2, 1]);
    // the copy's report names the target's namespace: a scan there under one namespace answers version 1
    const there = await transferStore(target, null, { model: MODEL, namespace: { from: 'b', to: 'b' } });
    assert.deepEqual([there.version, there.namespace, there.tables], [1, 'b', report.tables]);

    const back = await transferStore(target, last, { model: MODEL, namespace: { from: 'b', to: null } });
    assert.deepEqual([back.version, back.namespace, back.tables], [2, { from: 'b', to: null }, report.tables]);
    // what is not carried is the source's history under 'b', named as the model names it
    assert.deepEqual(back.notCarried.filter((/** @type {any} */ t) => t.kind === 'history'), [{ table: '_jaren_migrations', kind: 'history', rows: 1 }]);
    assert.deepEqual(sqliteRows(last.path, 'SELECT "key" FROM "items" ORDER BY rowid'), [{ key: 'i1' }, { key: 'i2' }]);
    const store = await openStore(MODEL, { ...last, jobs: true });
    try {
      const created = await store.entity('T').create({ ref: 1 });
      await store.saveChanges();
      assert.equal(created.id, 2);
    }
    finally { await store.close(); }
  }));

  it('refuses a target holding rows under the namespace it writes, not under the one it reads; nothing written', () => onDir(async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db');
    await prepare(source, 'a', MODEL, seed);
    await prepare(target, 'a', MODEL, seedOther);
    await prepare(target, 'b', MODEL, async (store) => { await store.collection('log').insert({ seen: 0 }); });
    await refused(transferStore(source, target, { model: MODEL, namespace: { from: 'a', to: 'b' } }),
      /target's table\(s\) 'log' in namespace 'b' hold rows/);
    assert.deepEqual([countIn(target.path, 'b__items'), countIn(target.path, 'b__log'), countIn(target.path, 'a__items')], [0, 1, 1]);
    // the default namespace's history is refused where the target reads it, named as the default namespace
    await refused(transferStore(source, target, { model: MODEL, namespace: { from: 'a', to: null } }),
      /target records no migration history in the default namespace/);
    // one file is one store, whichever namespaces the copy names
    await refused(transferStore(target, target, { model: MODEL, namespace: { from: 'a', to: 'b' } }), /one store/);
    assert.equal(countIn(target.path, 'b__items'), 0);
  }));

  it('scans a source under from for the values PostgreSQL cannot hold, naming each by its table in the model', () => onDir(async (dir) => {
    const source = file(dir, 'odd.db');
    await prepare(source, 'a', MODEL, async (store) => {
      await store.collection('items').insert({ id: 'nul', s: 'a\u0000b' });
      await store.collection('items').insert({ id: 'lone', list: ['x', '\ud800'] });
    });
    const scan = await transferStore(source, null, { model: MODEL, namespace: { from: 'a', to: 'b' } });
    assert.deepEqual(scan.refused.map((/** @type {any} */ r) => [r.table, r.key, r.column, r.path, r.reason]).sort(),
      [['items', 'lone', 'doc', '/list/1', 'lone-surrogate'], ['items', 'nul', 'doc', '/s', 'nul-character']]);
    assert.equal(scan.refusedCount, 2);
  }));
});

describe('transferStore from one namespace into another: owner leases', () => {
  const LEASE = 'CREATE TABLE IF NOT EXISTS "%s___jaren_owner" ("slot" INTEGER PRIMARY KEY CHECK ("slot" = 1), "owner" TEXT NOT NULL, '
    + '"holder" TEXT NOT NULL, "expires_at" INTEGER NOT NULL) STRICT';
  /** Give namespace `namespace` of a file a live lease of its own, or take it away.
   * @param {string} path @param {string} namespace @param {boolean} live */
  const lease = (path, namespace, live) => {
    const db = new DatabaseSync(path);
    try {
      db.exec(LEASE.replace('%s', namespace));
      db.prepare(`DELETE FROM "${namespace}___jaren_owner"`).run();
      if (live) db.prepare(`INSERT INTO "${namespace}___jaren_owner" VALUES (1, ?, ?, ?)`).run(`svc-${namespace}`, 'token', Date.now() + 3_600_000);
    }
    finally { db.close(); }
  };
  /** A refusal for the lease of `namespace`. @param {string} namespace @param {RegExp} said */
  const heldOff = (namespace, said) => (/** @type {any} */ error) => {
    assert.equal(error.code, 'JD2061', error.message);
    assert.equal(error.namespace, namespace);
    assert.match(error.message, said);
    return true;
  };

  it('reads the source\'s lease under from and the target\'s under to, never the other way about', () => onDir(async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db');
    await prepare(source, 'a', MODEL, seed);
    await prepare(target, 'b');
    const namespace = { from: 'a', to: 'b' };
    // a lease of the namespace each side does not work on holds nothing off
    lease(source.path, 'b', true);
    lease(target.path, 'a', true);
    lease(source.path, 'a', true);
    await assert.rejects(transferStore(source, target, { model: MODEL, namespace }), heldOff('a', /a transfer out of this database works on namespace 'a'/));
    lease(source.path, 'a', false);
    lease(target.path, 'b', true);
    await assert.rejects(transferStore(source, target, { model: MODEL, namespace }), heldOff('b', /a transfer into this database works on namespace 'b'/));
    assert.equal(countIn(target.path, 'b__items'), 0);
    lease(target.path, 'b', false);
    await transferStore(source, target, { model: MODEL, namespace });
    assert.equal(countIn(target.path, 'b__items'), 2);
  }));
});

describe('transferStore from one namespace into another: the list form', () => {
  it('swaps two namespaces between files in one call, and refuses two entries writing one namespace', () => onDir(async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db');
    await prepare(source, undefined, MODEL, seed);
    await prepare(source, 'shop', SHOP, seedShop);
    await prepare(target, 'labels', MODEL);
    await prepare(target, undefined, SHOP);
    const stores = [{ model: MODEL, namespace: { from: null, to: 'labels' } }, { model: SHOP, namespace: { from: 'shop', to: null } }];
    const report = await transferStore(source, target, { stores });
    assert.deepEqual([report.format, report.version], ['jaren-transfer-stores-report', 1]);
    assert.deepEqual(report.stores.map((/** @type {any} */ store) => [store.version, store.namespace]),
      [[2, { from: null, to: 'labels' }], [2, { from: 'shop', to: null }]]);
    assert.deepEqual(report.stores[0].tables, (await transferStore(source, null, { model: MODEL })).tables);
    assert.deepEqual(report.stores[1].tables, (await transferStore(target, null, { model: SHOP })).tables);
    assert.deepEqual([countIn(target.path, 'labels__items'), countIn(target.path, 'orders')], [2, 1]);

    // one namespace read into two, each its own copy of the same rows
    const fanned = file(dir, 'fanned.db');
    await prepare(fanned, 'x');
    await prepare(fanned, 'y');
    const both = await transferStore(source, fanned, { stores: [{ model: MODEL, namespace: { from: null, to: 'x' } },
      { model: MODEL, namespace: { from: null, to: 'y' } }] });
    assert.deepEqual(both.stores[1].tables, both.stores[0].tables);
    assert.deepEqual([countIn(fanned.path, 'x__items'), countIn(fanned.path, 'y__items'), countIn(fanned.path, 'y___jaren_jobs')], [2, 2, 1]);

    // a copy into a namespace a second entry also writes is refused before anything opens
    await assert.rejects(transferStore(source, target, { stores: [{ model: MODEL, namespace: { from: null, to: 'shop' } },
      { model: SHOP, namespace: 'shop' }] }), (/** @type {any} */ error) => error instanceof TypeError
      && /stores\[1\] names namespace 'shop' a second time as the namespace it writes/.test(error.message));
  }));
});

describe('transferStore from one namespace into another: refused before anything opens', () => {
  it('refuses a namespace pair of another form', async () => {
    let opens = 0;
    const side = { driver: { open: () => { opens += 1; throw new Error('opened'); } }, path: 'never.db' };
    /** @param {any} namespace @param {RegExp} message */
    const refusedType = (namespace, message) => assert.rejects(transferStore(side, side, { model: MODEL, namespace }), (/** @type {any} */ error) => {
      assert.ok(error instanceof TypeError, `${error?.constructor?.name}: ${error?.message}`);
      assert.match(error.message, message);
      return true;
    });
    const pair = /option 'namespace' is a namespace, or \{ from, to \} with each a namespace or null/;
    await refusedType({ from: 'a' }, pair);
    await refusedType({ form: 'a', to: 'b' }, pair);
    await refusedType({ from: 'a', to: 'b', also: 'c' }, pair);
    await refusedType({ from: undefined, to: 'b' }, pair);
    await refusedType({ from: 'a', to: undefined }, pair);
    await refusedType(['a', 'b'], pair);
    await refusedType({ from: 'A', to: 'b' }, /option 'namespace' member 'from' must be lower-case/);
    await refusedType({ from: null, to: 7 }, /option 'namespace' member 'to' must be lower-case/);
    await refusedType(null, /option 'namespace' must be lower-case/);
    await assert.rejects(transferStore(side, side, { stores: [{ model: MODEL, namespace: { to: 'b' } }] }),
      (/** @type {any} */ error) => /stores\[0\] member 'namespace' is a namespace, or \{ from, to \}/.test(error.message));
    assert.equal(opens, 0);
    // two entries reading one namespace into two are no refusal of their own: the call goes on to open the source
    await assert.rejects(transferStore(side, side, { stores: [{ model: MODEL, namespace: { from: 'a', to: 'b' } },
      { model: MODEL, namespace: { from: 'a', to: 'c' } }] }), (/** @type {any} */ error) => !(error instanceof TypeError));
    assert.equal(opens, 1);
  });
});

describe('transferStore of a physical layout from one namespace into another', () => {
  const PHYSICAL = {
    $model: '0.1',
    entities: { Item: {
      schema: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'integer', 'x-entity': { key: true, default: 'auto' } },
        name: { type: 'string' }, at: { type: 'string' }, flag: { type: 'boolean' }, bytes: { type: 'string' } } },
      physical: { table: 'item', columns: {
        id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'reject' },
        at: { name: 'at_ms', codec: 'epoch-ms', null: 'absent' }, flag: { name: 'flag', codec: 'boolean', null: 'absent' },
        bytes: { name: 'bytes', codec: 'blob-hex', null: 'absent' } } } } },
  };
  const ROWS = [
    { id: 1, name: 'one', at: '2026-12-08T10:00:00.000Z', flag: true, bytes: '00ff10' },
    { id: 4, name: 'é ☃ 😀', at: '1969-07-20T20:17:40.123Z', flag: false, bytes: '' },
  ];
  /** The application's table, named `table`. @param {string} table */
  const ddl = (table) => `CREATE TABLE "${table}" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, at_ms INTEGER, flag INTEGER, bytes BLOB)`;
  /** Every Item a store reads. @param {any} side */
  const itemsOf = async (side) => {
    const store = await openStore(PHYSICAL, side);
    try { return [await store.entity('Item').execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it' })].flat(); }
    finally { await store.close(); }
  };

  it('copies the default namespace\'s table into a namespace\'s through its codecs, keeping its AUTOINCREMENT counter', () => onDir(async (dir) => {
    const source = file(dir, 'source.db'), target = file(dir, 'target.db');
    const raw = (/** @type {string} */ path, /** @type {string} */ sql) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
    raw(source.path, ddl('item'));
    await prepare(source, undefined, PHYSICAL, async (store) => {
      for (const row of [...ROWS, { id: 9, name: 'gone' }]) await store.entity('Item').create(row);
      await store.saveChanges();
    });
    // a key handed out and deleted: AUTOINCREMENT never hands it out again, under the target's namespace either
    raw(source.path, 'DELETE FROM item WHERE id = 9');
    raw(target.path, ddl('b__item'));
    await prepare(target, 'b', PHYSICAL);
    const report = await transferStore(source, target, { model: PHYSICAL, namespace: { from: null, to: 'b' } });
    assert.deepEqual(report.tables.map((/** @type {any} */ t) => [t.table, t.kind, t.rows]),
      [['item', 'physical', 2], ['_jaren_jobs', 'jobs', 0], ['_jaren_job_checkpoints', 'job-checkpoints', 0]]);
    assert.deepEqual((await transferStore(target, null, { model: PHYSICAL, namespace: 'b' })).tables, report.tables);
    const at = { ...target, namespace: 'b' };
    assert.deepEqual(await itemsOf(at), ROWS);
    const store = await openStore(PHYSICAL, at);
    try {
      await store.entity('Item').create({ name: 'later' });
      await store.saveChanges();
    }
    finally { await store.close(); }
    assert.deepEqual((await itemsOf(at)).map((item) => item.id), [1, 4, 10]);
  }));
});

describe('transferStore from one namespace into another on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('copies a SQLite file\'s default namespace into a namespace of a schema; allocated keys go on under it', () => onDir(async (dir) => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const pool = new pg.Pool({ connectionString: url, max: 6 });
    const drop = `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`;
    try {
      await admin.query(`${drop}; CREATE SCHEMA ${SCHEMA}`);
      const postgres = { driver: postgresDriver(pool, { schema: SCHEMA }) };
      const dialect = postgresDialect({ searchPath: SCHEMA });
      const source = file(dir, 'own.db');
      await prepare(source, undefined, MODEL, seed);
      await prepare(postgres, undefined, MODEL, seedOther, dialect);
      await prepare(postgres, 'labels', MODEL, undefined, dialect);
      const namespace = { from: null, to: 'labels' };
      const report = await transferStore(source, postgres, { model: MODEL, namespace, batchSize: 2 });
      assert.deepEqual([report.from, report.to, report.version, report.namespace],
        [{ dialect: 'sqlite' }, { dialect: 'postgres' }, 2, { from: null, to: 'labels' }]);
      assert.deepEqual(report.tables, (await transferStore(source, null, { model: MODEL })).tables);
      assert.deepEqual(modelRows(await transferStore(postgres, null, { model: MODEL, namespace: 'labels' })), modelRows(report));
      assert.equal(Number((await admin.query(`SELECT count(*) AS n FROM ${SCHEMA}.labels__items`)).rows[0].n), 2);
      assert.equal(Number((await admin.query(`SELECT count(*) AS n FROM ${SCHEMA}.items`)).rows[0].n), 1);
      const store = await openStore(MODEL, { ...postgres, namespace: 'labels', jobs: true });
      try {
        // the sequences under the namespace's names go on above the copied keys
        assert.equal(await store.collection('log').insert({ seen: 3 }), 3);
        const created = await store.entity('T').create({ ref: 1 });
        await store.saveChanges();
        assert.equal(created.id, 2);
        assert.equal((await store.jobs.get('job-pending'))?.state, 'pending');
      }
      finally { await store.close(); }
    }
    finally {
      await pool.end();
      await admin.query(drop);
      await admin.end();
    }
  }));
});
