//@ts-check
/**
 * @file The migration notice where a store's busy wait runs out of its
 * thread (MODEL-FORMAT §5.4): on the Node worker, pool and process drivers
 * the endpoint gives a statement outside a transaction back once its busy
 * wait ran half a period, nothing run; the store reads the notice where its
 * last read is old and sends the statement again with what is left of its
 * busy timeout. A raised epoch refuses `JD2107` for good before the holder
 * of the write lock lets go; a holder that never lets go still ends in the
 * busy refusal at the busy timeout; an uncontended statement asks nothing.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';
import { nodeProcessDriver } from '@jarenjs/db/node-process';
import { tempDbPath } from './helpers.js';

const native = { skip: !!process.versions.bun };
const M0 = { $model: '0.1', collections: {
  docs: { schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] } } };
const HOSTS = /** @type {const} */ ([
  ['worker', () => ({ driver: nodeWorkerDriver() })],
  ['pool', () => ({ driver: nodeWorkerPoolDriver(), reads: 'parallel' })],
  ['process', () => ({ driver: nodeProcessDriver() })],
]);
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A file with the fence table, a store that heeds the notice on `host`, and
 * a connection of this thread that holds the write lock when asked.
 * @param {() => object} host @param {{ busyTimeout: number, everyMs?: number, capture?: boolean }} at
 * @param {(world: { store: any, holder: DatabaseSync }) => Promise<void>} body
 */
async function heeding(host, at, body) {
  const { dbPath: path, cleanup } = tempDbPath();
  const setup = new DatabaseSync(path);
  setup.exec('PRAGMA journal_mode = WAL; CREATE TABLE _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); '
    + 'INSERT INTO _jaren_fence VALUES (1, 0, 0)');
  setup.close();
  const store = await openStore(M0, { ...host(), path, busyTimeout: at.busyTimeout,
    ...(at.everyMs === undefined ? {} : { notice: { everyMs: at.everyMs } }), ...(at.capture === true ? { capture: true } : {}) });
  const holder = new DatabaseSync(path);
  try { await body({ store, holder }); }
  finally {
    if (holder.isTransaction) holder.exec('ROLLBACK');
    holder.close();
    await store.close().catch(() => undefined);
    cleanup();
  }
}
/** Hold the write lock for `ms`, then commit. @param {DatabaseSync} holder @param {number} ms */
const holdFor = (holder, ms) => {
  holder.exec('BEGIN IMMEDIATE');
  return sleep(ms).then(() => holder.exec('COMMIT'));
};
/** @param {DatabaseSync} holder @param {string} id */
const stored = (holder, id) => /** @type {any} */ (holder.prepare('SELECT count(*) AS n FROM docs WHERE "key" = ?').get(id)).n;

describe('a store that heeds the notice on a driver whose busy wait runs elsewhere', native, () => {
  for (const [name, host] of HOSTS) {
    it(`refuses JD2107 for good once the epoch rose during the wait, before the holder lets go, and writes nothing (${name})`, () =>
      heeding(host, { busyTimeout: 5000, everyMs: 200 }, async ({ store, holder }) => {
        assert.deepEqual(await store.collection('docs').get('none'), undefined);
        holder.exec(`UPDATE _jaren_fence SET epoch = 1, migrating_until = ${Date.now() + 60_000}`);
        const held = holdFor(holder, 1000);
        const started = Date.now();
        await assert.rejects(store.collection('docs').insert({ id: 'late' }),
          (/** @type {any} */ error) => error.code === 'JD2107' && error.retryable === false);
        const waited = Date.now() - started;
        assert.ok(waited < 900, `refused after ${waited} ms, before the holder let go`);
        await held;
        assert.equal(stored(holder, 'late'), 0);
        // fenced for good: a later call refuses at once, a read on a reader of the pool too
        await assert.rejects(store.collection('docs').get('none'), (/** @type {any} */ error) => error.code === 'JD2107');
      }));

    // a patch, and any write under capture, runs in a transaction of the store's own, whose start waits
    for (const [what, capture, write] of /** @type {const} */ ([
      ['a patch', false, (/** @type {any} */ docs) => docs.patch('seed', [{ op: 'add', path: '/n', value: 1 }])],
      ['a captured insert', true, (/** @type {any} */ docs) => docs.insert({ id: 'late' })],
    ])) {
      it(`refuses ${what}, whose transaction's start waits, JD2107 before the holder lets go (${name})`, () =>
        heeding(host, { busyTimeout: 5000, everyMs: 200, capture }, async ({ store, holder }) => {
          await store.collection('docs').insert({ id: 'seed' });
          holder.exec(`UPDATE _jaren_fence SET epoch = 1, migrating_until = ${Date.now() + 60_000}`);
          const held = holdFor(holder, 1000);
          const started = Date.now();
          await assert.rejects(write(store.collection('docs')), (/** @type {any} */ error) => error.code === 'JD2107');
          const waited = Date.now() - started;
          assert.ok(waited < 900, `refused after ${waited} ms, before the holder let go`);
          await held;
          assert.deepEqual([stored(holder, 'late'), /** @type {any} */ (holder.prepare('SELECT json_extract(doc, \'$.n\') AS n FROM docs WHERE "key" = ?').get('seed')).n],
            [0, null], 'nothing was written');
        }));
    }

    it(`waits out a holder that lets go, and writes (${name})`, () =>
      heeding(host, { busyTimeout: 5000, everyMs: 40 }, async ({ store, holder }) => {
        const held = holdFor(holder, 300);
        await store.collection('docs').insert({ id: 'after' });
        await held;
        assert.equal(stored(holder, 'after'), 1);
      }));

    it(`refuses busy at its busy timeout under a holder that never lets go (${name})`, () =>
      heeding(host, { busyTimeout: 600, everyMs: 100 }, async ({ store, holder }) => {
        const held = holdFor(holder, 2500);
        const started = Date.now();
        await assert.rejects(store.collection('docs').insert({ id: 'never' }),
          (/** @type {any} */ error) => error.code === 'JD2005' && error.retryable === true);
        const waited = Date.now() - started;
        assert.ok(waited >= 550 && waited < 1500, `refused after ${waited} ms, at its 600 ms busy timeout`);
        await held;
      }));
  }
});

describe('the worker connection asks before it sends a given-back statement again', native, () => {
  it('asks every half period of a store\'s notice, and a store without the notice waits as before', async () => {
    /** @type {any} */
    let opened;
    const recording = () => ({ driver: { ...nodeDriver(), open: (/** @type {string} */ path, /** @type {any} */ options) => {
      opened = options;
      return nodeDriver().open(path, options);
    } } });
    await heeding(recording, { busyTimeout: 500, everyMs: 100 }, async () => {
      assert.equal(opened.beforeBusyRetryMs, 50);
      assert.equal(typeof opened.beforeBusyRetry, 'function');
    });
    await heeding(() => ({ driver: nodeWorkerDriver() }), { busyTimeout: 5000 }, async ({ store, holder }) => {
      const held = holdFor(holder, 300);
      await store.collection('docs').insert({ id: 'after' });
      await held;
      assert.equal(stored(holder, 'after'), 1);
    });
  });

  it('asks nothing of an uncontended statement, and asks every half period on this side while the file is busy', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    /** @type {number[]} */
    const asked = [];
    /** @type {any[]} */
    const on = [];
    const connection = await nodeWorkerDriver().open(path, { timeout: 5000, beforeBusyRetryMs: 40,
      beforeBusyRetry: (/** @type {any} */ reader) => { asked.push(Date.now()); on.push(reader); } });
    const holder = new DatabaseSync(path);
    // In rollback-journal mode a retry can briefly hold a shared read lock.
    // The fixture's COMMIT must wait for it just as the worker's writes do.
    holder.exec('PRAGMA busy_timeout = 5000');
    try {
      await connection.exec('CREATE TABLE t (v INTEGER)');
      const insert = await connection.prepare('INSERT INTO t VALUES (?)');
      for (let i = 0; i < 5; i++) await insert.run([i]);
      assert.equal(asked.length, 0, 'an uncontended statement asks nothing');
      holder.exec('BEGIN IMMEDIATE');
      const started = Date.now();
      const released = sleep(400).then(() => holder.exec('COMMIT'));
      await insert.run([5]);
      await released;
      assert.ok(asked.length >= 3, `asked ${asked.length} times in 400 ms`);
      assert.ok(asked[0] - started >= 30, 'the first ask comes once the wait ran its half period');
      const gaps = asked.flatMap((at, i) => (i === 0 ? [] : [at - asked[i - 1]]));
      assert.ok(gaps.every((gap) => gap < 200), `asked at gaps of ${gaps.join(', ')} ms`);
      // the hook reads on this connection, below its gate
      const row = await (await on[0].prepare('SELECT count(*) AS n FROM t')).get([]);
      assert.equal(row.n, 6);
    }
    finally {
      if (holder.isTransaction) holder.exec('ROLLBACK');
      holder.close();
      await connection.close();
      cleanup();
    }
  });
});
