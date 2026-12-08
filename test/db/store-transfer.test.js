//@ts-check
/**
 * @file Copying a store from one engine to another (`transferStore`,
 * MIGRATION-FORMAT §6.5). A SQLite store copied into a PostgreSQL schema the
 * host migrated beforehand, and back into a SQLite file, reads back with its
 * rows, its jobs (a dead one with its last error, a leased one as it was) and
 * keys that go on above the copied ones, and its three reports are equal; the
 * same writes made on each engine hash alike. The source is never written: a
 * SQLite file's bytes are the same after a copy and after a refusal. A side
 * not at the model's head, a model with a physical layout, a source whose
 * replication tables hold rows, a target table holding rows or
 * missing a job table, and a value the target cannot hold are each refused
 * with the target as it was; each value refused is one PostgreSQL refuses
 * itself, or one a copy would change.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import nodePath from 'node:path';

import { migrate, openStore, planModelMigration, sqliteDialect, transferStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';
import { jobSchedules } from '@jarenjs/db/schedules';
import { compileRecurrence, utcValue } from '@jarenjs/core/calendar';
import { tempDbPath } from './helpers.js';

const url = process.env.JAREN_PG_URL;
const SCHEMAS = ['jaren_transfer_a', 'jaren_transfer_b'];

const auto = (/** @type {Record<string, any>} */ properties) => ({ type: 'object',
  properties: { id: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, ...properties } });
/** Collections with an index, an R*Tree and a geohash, and one keyed by the database; entities whose
 * rule finds a row of another (declared after it, so the copy orders them) and a relation by foreign key. */
const MODEL = {
  $model: '0.1',
  collections: {
    items: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n: { type: 'number' } } },
      indexes: [{ name: 'by_n', path: '$.n' }] },
    places: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, at: { type: ['array', 'object'] } } },
      indexes: [{ name: 'by_box', path: '$.at', derive: 'bbox', physical: 'rtree' }, { name: 'by_cell', path: '$.at', derive: 'geohash', precision: 6 }] },
    log: { schema: { type: 'object' }, key: null, identity: 'integer' },
  },
  entities: {
    T: { schema: auto({ n: { type: 'integer' }, ref: { type: 'integer' } }),
      invariants: [{ name: 'ref', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'P', match: { id: '$.new.ref' } } } }] },
    P: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, k: { type: 'number' },
      label: { type: 'string' }, flag: { type: 'boolean' } } } },
    User: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } }, name: { type: 'string' },
      posts: { 'x-entity': { relation: { to: 'Post', many: true, via: 'authorId', onDelete: 'cascade' } } },
      labels: { 'x-entity': { relation: { to: 'Label', many: true } } } } } },
    Label: { schema: { type: 'object', required: ['name'], properties: { name: { type: 'string', 'x-entity': { key: true } } } } },
    Post: { schema: { type: 'object', required: ['pid'], properties: { pid: { type: 'integer', 'x-entity': { key: true } }, authorId: { type: 'string' } } } },
  },
};
/** Another model: one more member. */
const OTHER = { ...MODEL, collections: { ...MODEL.collections, extra: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' } } } } } };

/** The zero-step baseline each engine's chain starts with. @param {any} dialect @param {any} [model] */
const baseline = (dialect, model = MODEL) => planModelMigration(model, model, { dialect, id: '0000-baseline' }).migration;

/** The SHA-256 of a file's bytes, an absent file's as an empty one's. @param {string} path */
const hashOf = (path) => createHash('sha256').update(fs.existsSync(path) ? fs.readFileSync(path) : Buffer.alloc(0)).digest('hex');
/** A SQLite file's bytes and its WAL's: a reader of a WAL file may leave an empty log beside it, which holds no page. @param {string} path */
const bytesOf = (path) => [hashOf(path), hashOf(`${path}-wal`)];

/** Open a store on `side` (creating its tables), write `seed` into it, and record the model's baseline.
 * @param {any} side @param {any} dialect @param {(store: any) => Promise<void>} [seed] @param {any} [options] */
async function prepare(side, dialect, seed = async () => {}, options = {}) {
  const store = await openStore(options.model ?? MODEL, { ...side, jobs: true, ...options.open });
  try { await seed(store); }
  finally { await store.close(); }
  if (options.history !== false)
    await migrate(side, [baseline(dialect, options.model)], { baseline: options.model ?? MODEL, model: options.model ?? MODEL, shadow: false });
}

/** The writes every copy carries: documents of each shape, entity rows behind a rule and a foreign key,
 * and jobs pending, dead with its last error, and leased. @param {any} store */
async function seed(store) {
  await store.collection('items').insert({ id: 'i1', n: 1, tags: ['a', 'b'], deep: { x: [1, { y: 'z' }] } });
  await store.collection('items').insert({ id: 'i2', n: 2.5, big: 1e21, text: 'é ☃ 😀', 'odd/key~': null });
  await store.collection('places').insert({ id: 'p1', at: [4.9, 52.4] });
  await store.collection('places').insert({ id: 'p2', at: [5.1, 52.1] });
  await store.collection('log').insert({ seen: 1 });
  await store.collection('log').insert({ seen: 2 });
  await store.entity('P').create({ id: 1, k: 2, label: 'one', flag: true });
  await store.entity('P').create({ id: 2, k: 0.5, label: 'two', flag: false });
  await store.entity('User').create({ id: 'u1', name: 'ada' });
  await store.entity('Label').create({ name: 'red' });
  await store.entity('Label').create({ name: 'blue' });
  await store.saveChanges();
  store.entity('User').link('u1', 'labels', 'red');
  store.entity('User').link('u1', 'labels', 'blue');
  await store.entity('T').create({ n: 3, ref: 1 });
  await store.entity('T').create({ n: 4, ref: 2 });
  await store.entity('Post').create({ pid: 7, authorId: 'u1' });
  await store.saveChanges();
}

/** `seed`, then jobs: one pending, one dead with its error, one leased. @param {any} store */
async function seedWithJobs(store) {
  await seed(store);
  await store.jobs.enqueue('mail', { to: 'ada' }, { id: 'job-pending' });
  await store.jobs.enqueue('fragile', { to: 'bob' }, { id: 'job-dead', maxAttempts: 1 });
  const dead = await store.jobs.claim({ kinds: ['fragile'], owner: 'w', leaseMs: 60_000 });
  await store.jobs.fail(dead.lease, new Error('boom'));
  await store.jobs.enqueue('report', null, { id: 'job-leased' });
  await store.jobs.claim({ kinds: ['report'], owner: 'w', leaseMs: 60_000 });
}

/** Run `body` over a directory of its own, removed after it. @param {(dir: string) => Promise<void>} body */
const onDir = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(nodePath.dirname(dbPath)); }
  finally { cleanup(); }
};

/** Run `body` with two fresh schemas of its own, an admin client and a pool; drop the schemas after.
 * @param {(context: { admin: any, side: (schema: string) => any, schemas: string[] }) => Promise<void>} body */
async function withSchemas(body) {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const drop = SCHEMAS.map((schema) => `DROP SCHEMA IF EXISTS ${schema} CASCADE`).join('; ');
  try {
    await admin.query(`${drop}; ${SCHEMAS.map((schema) => `CREATE SCHEMA ${schema}`).join('; ')}`);
    await body({ admin, side: (schema) => ({ driver: postgresDriver(pool, { schema }) }), schemas: SCHEMAS });
  }
  finally {
    await pool.end();
    await admin.query(drop);
    await admin.end();
  }
}

/** The model's tables of a report, the job tables aside (their rows carry each run's clock). @param {any} report */
const modelRows = (report) => report.tables.filter((/** @type {any} */ t) => !t.kind.startsWith('job'));

/** Refused `JD0029` with `message`. @param {Promise<any>} call @param {RegExp} message */
async function refused(call, message) {
  const error = await call.then(() => assert.fail('transferred'), (/** @type {any} */ failure) => failure);
  assert.equal(error.code, 'JD0029', error.message);
  assert.match(error.message, message);
  return error;
}

/** Every row of a table in a SQLite file. @param {string} path @param {string} sql */
function sqliteRows(path, sql) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); }
  finally { db.close(); }
}

describe('transferStore between two SQLite files', () => {
  it('scans a store alone, copies it, and reads back on the target; the source bytes never change', () => onDir(async (dir) => {
    const source = { driver: nodeDriver(), path: nodePath.join(dir, 'source.db') };
    const target = { driver: nodeDriver(), path: nodePath.join(dir, 'target.db') };
    await prepare(source, sqliteDialect, seedWithJobs);
    await prepare(target, sqliteDialect);
    const before = bytesOf(source.path);
    const scan = await transferStore(source, null, { model: MODEL });
    assert.deepEqual([scan.format, scan.version, scan.from, scan.to, scan.namespace, scan.scanned, scan.refused, scan.refusedCount],
      ['jaren-transfer-report', 1, { dialect: 'sqlite' }, null, null, true, [], 0]);
    assert.deepEqual(scan.tables.map((/** @type {any} */ t) => [t.table, t.kind, t.rows]), [
      ['items', 'collection', 2], ['places', 'collection', 2], ['log', 'collection', 2],
      ['P', 'entity', 2], ['T', 'entity', 2], ['User', 'entity', 1], ['Label', 'entity', 2], ['Post', 'entity', 1], ['Label_User', 'join', 2],
      ['_jaren_jobs', 'jobs', 3], ['_jaren_job_checkpoints', 'job-checkpoints', 0]]);
    for (const table of scan.tables) assert.match(table.hash, /^[0-9a-f]{32}$/);
    assert.ok(scan.notCarried.some((/** @type {any} */ t) => t.table === '_jaren_migrations' && t.kind === 'history' && t.rows === 1));
    assert.ok(!JSON.stringify(scan).includes(dir), 'the report names no path');
    const report = await transferStore(source, target, { model: MODEL, batchSize: 1 });
    assert.deepEqual(bytesOf(source.path), before);
    assert.deepEqual(report.tables, scan.tables);
    assert.deepEqual(report.to, { dialect: 'sqlite' });
    assert.equal(report.scanned, false);
    assert.deepEqual((await transferStore(target, null, { model: MODEL })).tables, scan.tables);
    // the R*Tree was filled by the target's own triggers
    assert.deepEqual(sqliteRows(target.path, 'SELECT count(*) AS n FROM "places_gx_at_bbox_rtree"'), [{ n: 2 }]);
    const store = await openStore(MODEL, { ...target, jobs: true });
    try {
      assert.deepEqual(await store.collection('items').execute([{ $for: { it: '$[*]' }, $where: { $gt: ['$it.n', 2] }, $return: '$it.id' }]), ['i2']);
      assert.equal((await store.collection('log').insert({ seen: 3 })), 3);
    }
    finally { await store.close(); }
  }));
});

describe('transferStore on a SQLite source another connection is writing', () => {
  it('reads the frames its WAL holds, and leaves the file and the WAL as they were', () => onDir(async (dir) => {
    const source = { driver: nodeDriver(), path: nodePath.join(dir, 'source.db') };
    const target = { driver: nodeDriver(), path: nodePath.join(dir, 'target.db') };
    await prepare(source, sqliteDialect, seed);
    await prepare(target, sqliteDialect);
    // a writer that has not checkpointed: its last row lives in the WAL alone
    const writer = new DatabaseSync(source.path);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec(`INSERT INTO "items" ("key", "doc") VALUES ('w1', jsonb('{"id":"w1","n":9}'))`);
      assert.ok(fs.statSync(`${source.path}-wal`).size > 0, 'the WAL holds a frame');
      const before = bytesOf(source.path);
      const report = await transferStore(source, target, { model: MODEL });
      assert.deepEqual(bytesOf(source.path), before);
      assert.equal(report.tables.find((/** @type {any} */ t) => t.table === 'items')?.rows, 3);
    }
    finally { writer.close(); }
    assert.deepEqual(sqliteRows(target.path, 'SELECT "key" FROM "items" ORDER BY rowid').map((row) => row.key), ['i1', 'i2', 'w1']);
  }));
});

describe('transferStore with recurring schedules', () => {
  const every = compileRecurrence({ dtstart: utcValue('2026-03-01T05:00:00Z'), rrule: 'FREQ=DAILY' });
  const scheduling = { jobs: { schedules: jobSchedules() } };
  it('carries a schedule into a target whose store has written one, and refuses one whose store has not', () => onDir(async (dir) => {
    const source = { driver: nodeDriver(), path: nodePath.join(dir, 'source.db') };
    const bare = { driver: nodeDriver(), path: nodePath.join(dir, 'bare.db') };
    const target = { driver: nodeDriver(), path: nodePath.join(dir, 'target.db') };
    await prepare(source, sqliteDialect, async (store) => {
      await store.jobs.schedule({ id: 'nightly', kind: 'digest', series: every, missed: 'skip' });
    }, { open: scheduling });
    await prepare(bare, sqliteDialect, async () => {}, { open: scheduling });
    await refused(transferStore(source, bare, { model: MODEL }), /no table '_jaren_job_schedules'.*jobs\.schedule, then jobs\.unschedule/);
    await prepare(target, sqliteDialect, async (store) => {
      await store.jobs.schedule({ id: 'scratch', kind: 'digest', series: every, missed: 'skip' });
      await store.jobs.unschedule('scratch');
    }, { open: scheduling });
    const report = await transferStore(source, target, { model: MODEL });
    assert.deepEqual(report.tables.find((/** @type {any} */ t) => t.kind === 'job-schedules')?.rows, 1);
    const store = await openStore(MODEL, { ...target, ...scheduling });
    try { assert.deepEqual((await store.jobs.schedules()).map((/** @type {any} */ record) => record.id), ['nightly']); }
    finally { await store.close(); }
  }));
});

describe('transferStore in a store namespace', () => {
  it('copies one namespace of a shared file, the default namespace beside it left alone', () => onDir(async (dir) => {
    const source = { driver: nodeDriver(), path: nodePath.join(dir, 'source.db') };
    const target = { driver: nodeDriver(), path: nodePath.join(dir, 'target.db') };
    await prepare({ ...source, namespace: 'a' }, sqliteDialect, seed);
    await prepare(target, sqliteDialect, seed);
    await prepare({ ...target, namespace: 'a' }, sqliteDialect);
    const report = await transferStore(source, target, { model: MODEL, namespace: 'a' });
    assert.equal(report.namespace, 'a');
    assert.deepEqual(report.tables.map((/** @type {any} */ t) => t.table).slice(0, 3), ['items', 'places', 'log']);
    assert.deepEqual(report.tables, (await transferStore(target, null, { model: MODEL, namespace: 'a' })).tables);
    assert.deepEqual(modelRows(report), modelRows(await transferStore(target, null, { model: MODEL })));
    assert.deepEqual(sqliteRows(target.path, 'SELECT count(*) AS n FROM "a__items"'), [{ n: 2 }]);
  }));
});

describe('transferStore refusals on SQLite', () => {
  it('refuses a source with no history, another model, a physical layout, a replication row, '
    + 'a target holding rows or missing its job table, and one store for both; the source as it was', () => onDir(async (dir) => {
    const file = (/** @type {string} */ name) => ({ driver: nodeDriver(), path: nodePath.join(dir, name) });
    const source = file('source.db'), target = file('target.db');
    await prepare(source, sqliteDialect, seedWithJobs);
    await prepare(target, sqliteDialect);
    const before = bytesOf(source.path), targetBefore = bytesOf(target.path);

    const bare = file('bare.db');
    await prepare(bare, sqliteDialect, seed, { history: false });
    await refused(transferStore(bare, target, { model: MODEL }), /source records no migration history/);
    await refused(transferStore(source, target, { model: OTHER }), /source's history does not end at the given model/);
    const elsewhere = file('elsewhere.db');
    await prepare(elsewhere, sqliteDialect, async () => {}, { model: OTHER });
    await refused(transferStore(source, elsewhere, { model: MODEL }), /target's history does not end at the given model/);
    const physical = { $model: '0.1', entities: { Item: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } } } },
      physical: { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' } } } } } };
    await refused(transferStore(source, target, { model: physical }), /maps 'Item' to the application's own table/);
    await refused(transferStore(source, source, { model: MODEL }), /one store/);

    const captured = file('captured.db');
    await prepare(captured, sqliteDialect, seed, { open: { capture: { log: true } } });
    // a change log is listed with its rows, not refused: it feeds the source's own live queries
    const logged = await transferStore(captured, null, { model: MODEL });
    const log = logged.notCarried.find((/** @type {any} */ entry) => entry.kind === 'change-log');
    assert.ok(log !== undefined && log.rows > 0, `the change log is listed with its rows: ${JSON.stringify(logged.notCarried)}`);
    assert.equal(logged.refusedCount, 0);

    const replicated = file('replicated.db');
    await prepare(replicated, sqliteDialect, seed);
    const db = new DatabaseSync(replicated.path);
    db.exec('CREATE TABLE "_jaren_replica_outbox" ("seq" INTEGER PRIMARY KEY, "body" TEXT); INSERT INTO "_jaren_replica_outbox" VALUES (1, \'x\')');
    db.close();
    await refused(transferStore(replicated, target, { model: MODEL }), /table '_jaren_replica_outbox' holds 1 row/);

    const occupied = file('occupied.db');
    await prepare(occupied, sqliteDialect, async (store) => { await store.collection('items').insert({ id: 'x' }); });
    const occupiedBefore = bytesOf(occupied.path);
    await refused(transferStore(source, occupied, { model: MODEL }), /target's table\(s\) 'items' hold rows/);
    assert.deepEqual(bytesOf(occupied.path), occupiedBefore);

    const jobless = file('jobless.db');
    await prepare(jobless, sqliteDialect, async () => {}, { open: { jobs: false } });
    await refused(transferStore(source, jobless, { model: MODEL }), /holds no table '_jaren_jobs'/);
    assert.deepEqual(sqliteRows(jobless.path, 'SELECT count(*) AS n FROM "items"'), [{ n: 0 }]);

    assert.deepEqual(bytesOf(source.path), before);
    assert.deepEqual(bytesOf(target.path), targetBefore);
  }));
});

describe('transferStore between SQLite and PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('copies SQLite into PostgreSQL and back into SQLite, three equal reports; keys go on, jobs keep their state', () => onDir((dir) => withSchemas(async ({ admin, side }) => {
    const [a] = SCHEMAS;
    const first = { driver: nodeDriver(), path: nodePath.join(dir, 'first.db') };
    const last = { driver: nodeDriver(), path: nodePath.join(dir, 'last.db') };
    const pg = side(a);
    await prepare(first, sqliteDialect, seedWithJobs);
    await prepare(pg, postgresDialect({ searchPath: a }));
    await prepare(last, sqliteDialect);
    const before = bytesOf(first.path);
    const there = await transferStore(first, pg, { model: MODEL, batchSize: 2 });
    assert.deepEqual(bytesOf(first.path), before);
    assert.deepEqual([there.from, there.to], [{ dialect: 'sqlite' }, { dialect: 'postgres' }]);
    const back = await transferStore(pg, last, { model: MODEL, batchSize: 2 });
    const scan = await transferStore(last, null, { model: MODEL });
    assert.deepEqual(back.tables, there.tables);
    assert.deepEqual(scan.tables, there.tables);
    assert.ok(!JSON.stringify(there).includes(url ?? '\u0000') && !JSON.stringify(there).includes(dir), 'the report names no address');

    // the derived columns PostgreSQL stores were computed from each document
    const places = (await admin.query(`SELECT * FROM ${a}.places ORDER BY rid`)).rows;
    assert.deepEqual(places.map((/** @type {any} */ row) => row.key), ['p1', 'p2']);
    assert.ok(Object.keys(places[0]).length > 3, 'places holds derived columns beside key, doc and rid');
    for (const row of places) for (const [column, value] of Object.entries(row)) assert.notEqual(value, null, `places.${column}`);

    const store = await openStore(MODEL, { ...pg, jobs: true });
    try {
      // keys the database allocates go on above the copied ones
      assert.equal(await store.collection('log').insert({ seen: 3 }), 3);
      const created = await store.entity('T').create({ n: 5, ref: 1 });
      await store.saveChanges();
      assert.equal(created.id, 3);
      assert.deepEqual(await store.collection('items').execute([{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it' }]), [
        { id: 'i1', n: 1, tags: ['a', 'b'], deep: { x: [1, { y: 'z' }] } },
        { id: 'i2', n: 2.5, big: 1e21, text: 'é ☃ 😀', 'odd/key~': null }]);
      const dead = await store.jobs.get('job-dead');
      assert.deepEqual([dead?.state, dead?.lastError], ['dead', 'boom']);
      const leased = await store.jobs.get('job-leased');
      assert.deepEqual([leased?.state, leased?.leaseOwner], ['leased', 'w']);
      assert.equal((await store.jobs.get('job-pending'))?.state, 'pending');
      // the foreign key holds on the copy
      await assert.rejects(async () => { await store.entity('Post').create({ pid: 8, authorId: 'nobody' }); await store.saveChanges(); });
    }
    finally { await store.close(); }

    const reopened = await openStore(MODEL, { ...last, jobs: true });
    try {
      assert.equal(await reopened.collection('log').insert({ seen: 3 }), 3);
      assert.equal((await reopened.jobs.get('job-dead'))?.lastError, 'boom');
    }
    finally { await reopened.close(); }
    assert.deepEqual(sqliteRows(last.path, 'SELECT count(*) AS n FROM "places_gx_at_bbox_rtree"'), [{ n: 2 }]);
  })));

  it('hashes the same writes made on each engine alike', () => onDir((dir) => withSchemas(async ({ side }) => {
    const [a] = SCHEMAS;
    const file = { driver: nodeDriver(), path: nodePath.join(dir, 'native.db') };
    await prepare(file, sqliteDialect, seed);
    await prepare(side(a), postgresDialect({ searchPath: a }), seed);
    const [sqlite, postgres] = [await transferStore(file, null, { model: MODEL }), await transferStore(side(a), null, { model: MODEL })];
    assert.deepEqual(modelRows(postgres), modelRows(sqlite));
    assert.deepEqual(postgres.from, { dialect: 'postgres' });
  })));

  it('refuses, naming each, the values PostgreSQL cannot hold, as PostgreSQL itself refuses them', () => onDir((dir) => withSchemas(async ({ admin, side }) => {
    const [a] = SCHEMAS;
    // each class is one the server refuses on its own
    await assert.rejects(admin.query('SELECT $1::jsonb AS v', ['{"s":"a\\u0000b"}']), /unsupported Unicode escape sequence/);
    await assert.rejects(admin.query('SELECT $1::jsonb AS v', ['{"s":"\\ud800"}']), (/** @type {any} */ error) => /surrogate/i.test(error.detail));
    await assert.rejects(admin.query('SELECT $1::text AS v', ['a\u0000b']), /0x00/);
    const source = { driver: nodeDriver(), path: nodePath.join(dir, 'odd.db') };
    await prepare(source, sqliteDialect, async (store) => {
      await store.collection('items').insert({ id: 'nul', s: 'a\u0000b', ok: 'fine 😀' });
      await store.collection('items').insert({ id: 'key', inner: { 'k\u0000': 1 } });
      await store.collection('items').insert({ id: 'lone', list: ['x', '\ud800'] });
      await store.entity('P').create({ id: 1, k: 1, label: 'a\u0000b' });
      await store.saveChanges();
    });
    const pg = side(a);
    await prepare(pg, postgresDialect({ searchPath: a }));
    const before = bytesOf(source.path);
    const scan = await transferStore(source, null, { model: MODEL });
    const found = scan.refused.map((/** @type {any} */ r) => [r.table, r.key, r.column, r.path, r.reason]);
    assert.deepEqual(found.sort(), [
      ['P', 1, 'label', '', 'nul-character'],
      ['items', 'key', 'doc', '/inner/k\u0000', 'nul-character'],
      ['items', 'lone', 'doc', '/list/1', 'lone-surrogate'],
      ['items', 'nul', 'doc', '/s', 'nul-character'],
    ].sort());
    assert.equal(scan.refusedCount, 4);
    const error = await refused(transferStore(source, pg, { model: MODEL }), /4 value\(s\) the postgres target cannot hold/);
    assert.equal(error.report.refusedCount, 4);
    assert.equal(Number((await admin.query(`SELECT count(*) AS n FROM ${a}.items`)).rows[0].n), 0);
    assert.deepEqual(bytesOf(source.path), before);
    // a SQLite target holds them all
    const other = { driver: nodeDriver(), path: nodePath.join(dir, 'other.db') };
    await prepare(other, sqliteDialect);
    assert.deepEqual((await transferStore(source, other, { model: MODEL })).tables, scan.tables);
  })));

  it('refuses a PostgreSQL number a copy would round, and a target that holds rows; the target as it was', () => onDir((dir) => withSchemas(async ({ admin, side }) => {
    const [a, b] = SCHEMAS;
    const pg = side(a);
    await prepare(pg, postgresDialect({ searchPath: a }), seed);
    await admin.query(`UPDATE ${a}."P" SET k = 9007199254740993 WHERE id = 1`);
    const target = { driver: nodeDriver(), path: nodePath.join(dir, 'target.db') };
    await prepare(target, sqliteDialect);
    const before = bytesOf(target.path);
    const error = await refused(transferStore(pg, target, { model: MODEL }), /rounded-integer in table 'P' at key 1, column 'k'/);
    assert.deepEqual(error.report.refused, [{ table: 'P', key: 1, column: 'k', path: '', reason: 'rounded-integer' }]);
    // the number the copy would have written is another
    assert.notEqual(BigInt(Number('9007199254740993')), 9007199254740993n);
    assert.deepEqual(bytesOf(target.path), before);
    await admin.query(`UPDATE ${a}."P" SET k = 2 WHERE id = 1`);
    const occupied = side(b);
    await prepare(occupied, postgresDialect({ searchPath: b }), async (store) => { await store.collection('log').insert({ seen: 0 }); });
    await refused(transferStore(pg, occupied, { model: MODEL }), /target's table\(s\) 'log' hold rows/);
    assert.equal(Number((await admin.query(`SELECT count(*) AS n FROM ${b}.items`)).rows[0].n), 0);
  })));
});
