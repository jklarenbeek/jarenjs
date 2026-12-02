//@ts-check
/**
 * @file The host-held owner (MODEL-FORMAT §5.1): `owner: { held: true, id }`
 * is the host's word that its process owns the database, so the Store takes
 * no lease — no `_jaren_owner` row, no renewal timer, no lock — and opens
 * as often as the host asks, from any thread: two namespaces of one file in
 * one process, and a worker thread beside them. It reports
 * `capabilities.owner: 'held'`, and its open refuses `JD2061` while a live
 * lease of another id holds the file. A malformed owner is still `JD0009`
 * before a file exists.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { openStore, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';
import { createOwnerLease } from '../../packages/db/src/owner.js';
import { OWNER_LOCK } from '../../packages/db/src/dialects/postgres-locks.js';

/** A keyed collection of plain documents. */
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const A = { $model: '0.1', collections: { items: collection() } };
const B = { $model: '0.1', collections: { notes: collection() } };
const ids = [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }];

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};

/** Read the file through a connection of its own. @param {string} path @param {(db: DatabaseSync) => any} read */
const probe = (path, read) => {
  const db = new DatabaseSync(path);
  try { return read(db); }
  finally { db.close(); }
};
/** Whether the file holds the owner lease's table. @param {string} path */
const hasOwnerTable = (path) => probe(path, (db) => db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = '_jaren_owner'").get() !== undefined);

describe('a host-held owner', () => {
  it('opens two namespaces of one file in one process, each writing rows and jobs, and takes no lease', () => onFile(async (path) => {
    const a = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', jobs: true, owner: { held: true, id: 'host' } });
    const b = await openStore(B, { driver: nodeDriver(), path, namespace: 'b', jobs: true, owner: { held: true, id: 'host' } });
    try {
      assert.deepEqual([a.capabilities.owner, b.capabilities.owner], ['held', 'held']);
      await a.collection('items').insert({ id: 'a1' });
      await b.collection('notes').insert({ id: 'b1' });
      await a.jobs.enqueue('mail', null, { id: 'job-a' });
      await b.jobs.enqueue('mail', null, { id: 'job-b' });
      await a.transaction(async (tx) => { await tx.collection('items').insert({ id: 'a2' }); });
      assert.deepEqual(await a.collection('items').execute(ids), ['a1', 'a2']);
      assert.deepEqual(await b.collection('notes').execute(ids), ['b1']);
      assert.equal((await a.jobs.claim({ kinds: ['mail'], owner: 'w' }))?.id, 'job-a');
      assert.equal((await b.jobs.claim({ kinds: ['mail'], owner: 'w' }))?.id, 'job-b');
      // a second store of one namespace under the host's word opens too: the host vouches for both
      const again = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', owner: { held: true, id: 'host' } });
      await again.close();
    }
    finally { await a.close(); await b.close(); }
    assert.equal(hasOwnerTable(path), false);
  }));

  it('opens namespace b in a worker thread while the main thread holds namespace a', () => onFile(async (path) => {
    const a = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', jobs: true, owner: { held: true, id: 'host' } });
    try {
      await a.collection('items').insert({ id: 'a1' });
      const worker = new Worker(new URL('./owner-held-worker-fixture.js', import.meta.url), { workerData: { path, id: 'host' } });
      const [answer] = await once(worker, 'message');
      await once(worker, 'exit');
      assert.deepEqual(answer, { owner: 'held', rows: ['from-worker'], job: 'worker-job' });
      // the main thread's store goes on writing beside it
      await a.collection('items').insert({ id: 'a2' });
      await a.jobs.enqueue('mail', null, { id: 'job-a' });
      assert.deepEqual(await a.collection('items').execute(ids), ['a1', 'a2']);
    }
    finally { await a.close(); }
    const b = await openStore(B, { driver: nodeDriver(), path, namespace: 'b', jobs: true });
    try {
      assert.deepEqual(await b.collection('notes').execute(ids), ['from-worker']);
      assert.equal((await b.jobs.get('worker-job'))?.id, 'worker-job');
    }
    finally { await b.close(); }
    assert.equal(hasOwnerTable(path), false);
  }));

  it('writes nothing to the owner table and starts no renewal, however long it stays open', (t) => onFile(async (path) => {
    // the owner table, emptied by a lease holder's close, with every write to it logged
    await (await openStore(A, { driver: nodeDriver(), path, namespace: 'a', owner: { id: 'lease', leaseMs: 3000 } })).close();
    probe(path, (db) => db.exec(`CREATE TABLE "probe__log" ("what" TEXT NOT NULL);
      CREATE TRIGGER "probe__in" AFTER INSERT ON "_jaren_owner" BEGIN INSERT INTO "probe__log" VALUES ('insert'); END;
      CREATE TRIGGER "probe__up" AFTER UPDATE ON "_jaren_owner" BEGIN INSERT INTO "probe__log" VALUES ('update'); END;
      CREATE TRIGGER "probe__del" AFTER DELETE ON "_jaren_owner" BEGIN INSERT INTO "probe__log" VALUES ('delete'); END;`));
    const writes = () => probe(path, (db) => db.prepare('SELECT "what" FROM "probe__log" ORDER BY rowid').all().map((row) => row.what));
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const held = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', owner: { held: true, id: 'host' } });
    try {
      // an hour on the store's clock: a lease would have been renewed over a thousand times
      for (let minute = 0; minute < 60; minute++) {
        t.mock.timers.tick(60_000);
        await held.collection('items').insert({ id: `m${minute}` });
      }
      assert.equal(/** @type {any[]} */ (await held.collection('items').execute(ids)).length, 60);
    }
    finally { await held.close(); }
    assert.deepEqual(writes(), []);
    // the probe sees a lease's own writes: its take, a renewal a third of its lease on, its release
    const leased = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', owner: { id: 'lease', leaseMs: 3000 } });
    t.mock.timers.tick(1000);
    await leased.collection('items').insert({ id: 'leased' });
    await leased.close();
    t.mock.timers.reset();
    assert.deepEqual([...new Set(writes())].sort(), ['delete', 'insert', 'update']);
  }));

  it('refuses its open JD2061 while a live lease of another id holds the file, and opens beside one of its own id', () => onFile(async (path) => {
    const leased = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', owner: { id: 'other', leaseMs: 30000 } });
    try {
      await assert.rejects(openStore(B, { driver: nodeDriver(), path, namespace: 'b', owner: { held: true, id: 'host' } }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === 'other' && error.retryable === true
          && /'other' holds the lease/.test(error.message));
      const same = await openStore(B, { driver: nodeDriver(), path, namespace: 'b', owner: { held: true, id: 'other' } });
      await same.close();
    }
    finally { await leased.close(); }
    // the lease given back, the host holds the file
    const held = await openStore(B, { driver: nodeDriver(), path, namespace: 'b', owner: { held: true, id: 'host' } });
    await held.close();
  }));

  it('leaves a lease holder its lease while another thread holds the file\'s write lock past several renewals', () => onFile(async (path) => {
    const leased = await openStore(A, { driver: nodeDriver(), path, namespace: 'a', owner: { id: 'host', leaseMs: 1000 } });
    try {
      // a raw writer on its own thread holds BEGIN IMMEDIATE for 3 s: nine renewal ticks of a 1 s lease
      const worker = new Worker(`const { DatabaseSync } = require('node:sqlite');
        const { parentPort, workerData } = require('node:worker_threads');
        const db = new DatabaseSync(workerData.path);
        db.exec('BEGIN IMMEDIATE'); parentPort.postMessage('locked');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
        db.exec('COMMIT'); db.close();`, { eval: true, workerData: { path } });
      const [message] = await once(worker, 'message');
      assert.equal(message, 'locked');
      await once(worker, 'exit');
      await leased.collection('items').insert({ id: 'after' });
      assert.deepEqual(await leased.collection('items').execute(ids), ['after']);
      // the lease is still the holder's: another owner is refused
      await assert.rejects(openStore(B, { driver: nodeDriver(), path, namespace: 'b', owner: { held: true, id: 'other' } }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === 'host');
    }
    finally { await leased.close(); }
  }));

  it('a malformed owner is JD0009 before a file exists', () => onFile(async (path) => {
    for (const owner of [{ held: true }, { held: true, id: '' }, { held: false, id: 'a' }, { held: 'yes', id: 'a' },
      { held: true, id: 'a', leaseMs: 30000 }, { held: true, id: 'a', hold: true }]) {
      await assert.rejects(openStore(A, { driver: nodeDriver(), path, owner: /** @type {any} */ (owner) }),
        (/** @type {any} */ error) => error.code === 'JD0009' && /owner/.test(error.message), JSON.stringify(owner));
      assert.equal(fs.existsSync(path), false);
    }
    await assert.rejects(openStore(A, { driver: nodeDriver(), path, readOnly: true, owner: { held: true, id: 'a' } }),
      (/** @type {any} */ error) => error.code === 'JD0009' && /read-only/.test(error.message));
    assert.equal(fs.existsSync(path), false);
  }));

  it('takes, renews and releases nothing through the strategy: a PostgreSQL session lock is never asked for', () => {
    /** @type {string[]} */
    const statements = [];
    const connection = { prepare: (/** @type {string} */ sql) => { statements.push(sql); throw new Error('no statement runs'); } };
    const refuseAll = () => { throw new Error('nothing goes through the gate'); };
    const owner = createOwnerLease({
      dialect: { name: 'postgres', owner: { kind: 'session', ...OWNER_LOCK } },
      owner: { held: true, id: 'service' }, adopt: false, now: () => 0,
      bracket: refuseAll, exclusively: refuseAll, renewsInline: () => true, connection,
    });
    assert.equal(owner.mode, 'held');
    assert.equal(owner.acquire(), undefined);
    assert.equal(owner.guard(false), undefined);
    assert.equal(owner.guard(true), undefined);
    assert.equal(owner.admitted(), undefined);
    assert.equal(owner.release(), undefined);
    assert.equal(owner.holds(), false);
    assert.deepEqual(statements, []);
  });

  it('on SQLite only reads: whether the lease table exists, and then its row', () => {
    /** @type {string[]} */
    const statements = [];
    const rows = [{ x: 1 }, { owner: 'other', holder: 'h', expiresAt: 10 }];
    const connection = { dialect: sqliteDialect, prepare: (/** @type {string} */ sql) => {
      statements.push(sql);
      return { get: () => rows.shift(), run: () => { throw new Error('nothing is written'); } };
    } };
    const refuseAll = () => { throw new Error('nothing goes through the gate'); };
    const owner = createOwnerLease({ dialect: sqliteDialect, owner: { held: true, id: 'host' }, adopt: false, now: () => 5,
      bracket: refuseAll, exclusively: refuseAll, renewsInline: () => true, connection });
    assert.throws(() => owner.acquire(), (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === 'other' && error.expiresAt === 10);
    const dialect = /** @type {any} */ (sqliteDialect);
    assert.deepEqual(statements, [dialect.introspect.tableExists(), dialect.owner.read]);
    // an expired lease is no one's
    rows.push({ x: 1 }, { owner: 'other', holder: 'h', expiresAt: 5 });
    assert.equal(owner.acquire(), undefined);
  });
});
