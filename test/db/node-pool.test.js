//@ts-check
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '@jarenjs/db';
import { nodeWorkerPoolDriver } from '../../packages/db/src/drivers/node-pool.js';
import { workerQueue } from '../../packages/db/src/drivers/worker-queue.js';

async function fixture(options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'jaren-pool-'));
  const connection = await nodeWorkerPoolDriver(options).open(join(folder, 'db.sqlite'));
  return { connection, close: async () => { await connection.close(); await rm(folder, { recursive: true }); } };
}

describe('worker pool FIFO scheduler', () => {
  it('bounds queue depth, respects roles and records wait with an injected clock', async () => {
    let now = 0;
    const slots = [{ readOnly: false, healthy: true }, { readOnly: true, healthy: true }];
    const queue = workerQueue(slots, 1, () => now);
    const writer = await queue.acquire(false);
    const reader = await queue.acquire(true);
    const pending = queue.acquire(true);
    await assert.rejects(queue.acquire(false), { code: 'JD2091', depth: 1, retryable: true });
    assert.equal(queue.metrics().active, 2);
    assert.equal(queue.metrics().queued, 1);
    now = 20;
    reader.release();
    reader.release();
    const second = await pending;
    assert.equal(second.slot, slots[1]);
    second.release();
    writer.release();
    await queue.drain();
    assert.equal(queue.metrics().waitMs.p95, 20);
    queue.stop();
    await assert.rejects(queue.acquire(false), { code: 'JD2063' });
  });
  it('stops queued work without executing it while current leases drain', async () => {
    const queue = workerQueue([{ readOnly: false, healthy: true }], 2, () => 0);
    const lease = await queue.acquire(false);
    const rejected = assert.rejects(queue.acquire(false), { code: 'JD2063' });
    const drain = queue.drain();
    queue.stop();
    await rejected;
    lease.release();
    await drain;
    assert.equal(queue.metrics().active, 0);
  });
});

describe('worker pool lanes under a burst', () => {
  it('serves thousands of reads that may borrow the writer in arrival order, a write first, in time that grows with them', async () => {
    const slots = [{ readOnly: false, healthy: true }, { readOnly: true, healthy: true }, { readOnly: true, healthy: true }];
    const queue = workerQueue(slots, 10000, () => 0);
    const held = [await queue.acquire(false), await queue.acquire(true), await queue.acquire(true)];
    const burst = 3000;
    /** @type {(number | string)[]} */ const order = [];
    const reads = Array.from({ length: burst }, (_, i) => queue.acquire(true, { borrow: true })
      .then((/** @type {any} */ lease) => { order.push(i); lease.release(); }));
    // a write that arrives behind them takes the writer before any of them borrows it
    const write = queue.acquire(false).then((/** @type {any} */ lease) => { order.push('write'); lease.release(); });
    assert.equal(queue.metrics().queued, burst + 1);
    const started = performance.now();
    for (const lease of held) lease.release();
    await Promise.all([...reads, write]);
    const elapsed = performance.now() - started;
    assert.equal(order[0], 'write');
    assert.deepEqual(order.slice(1), Array.from({ length: burst }, (_, i) => i));
    assert.equal(queue.metrics().queued, 0);
    // each grant takes a lane's head: a scan of the waiters per grant took
    // seconds for a burst this size
    assert.ok(elapsed < 1000, `a burst of ${burst} took ${elapsed.toFixed(0)} ms`);
  });
});

describe('WAL worker pool', () => {
  it('uses one writer, holds reader cursor affinity, and refuses writes on readers', async () => {
    const { connection, close } = await fixture({ readers: 2, queueCapacity: 1 });
    try {
      assert.equal(connection.mustQueue, false);
      await connection.exec('CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1), (2)');
      const statement = connection.prepare('SELECT n FROM t', { readOnly: true, ephemeral: true });
      const first = await statement.iterate();
      const second = await statement.iterate();
      assert.equal(connection.metrics().active, 2);
      const waiting = statement.iterate();
      await assert.rejects(statement.iterate(), { code: 'JD2091', depth: 1 });
      await first.return();
      const third = await waiting;
      assert.equal((await second.next()).value.n, 1);
      await second.return();
      await third.return();
      await assert.rejects(connection.prepare('INSERT INTO t VALUES (3)', { readOnly: true }).run(),
        (error) => error.errcode === 8 || error.code === 'JD2083');
      assert.deepEqual(await connection.prepare('SELECT n FROM t').all(), [{ n: 1 }, { n: 2 }]);
      const metrics = connection.metrics();
      assert.equal(metrics.workers.filter((worker) => !worker.readOnly).length, 1);
      assert.ok(metrics.workers.filter((worker) => worker.readOnly).every((worker) => worker.executions > 0));
    }
    finally { await close(); }
  });
  it('pins nested transactions to the writer and checkpoints after releasing the readers', async () => {
    const { connection, close } = await fixture();
    try {
      await connection.exec('CREATE TABLE t (n INTEGER)');
      await connection.transaction(async (scope) => {
        await scope.exec('INSERT INTO t VALUES (1)');
        assert.deepEqual(await scope.prepare('SELECT n FROM t', { readOnly: true }).all(), [{ n: 1 }]);
        await assert.rejects(scope.transaction(async (inner) => {
          await inner.exec('INSERT INTO t VALUES (2)');
          throw new Error('nested rollback');
        }), /nested rollback/);
        assert.equal(connection.metrics().workers[0].active, true);
      });
      assert.deepEqual(await connection.prepare('SELECT n FROM t', { readOnly: true }).all(), [{ n: 1 }]);
      const result = await connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.equal(result.busy, 0);
    }
    finally { await close(); }
  });
  it('runs the Store lifecycle on file and memory, reporting the actual reader count', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'jaren-pool-store-'));
    try {
      for (const path of [':memory:', join(folder, 'db.sqlite')]) {
        const store = await openStore({ $model: '0.1', collections: {
          notes: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } } } },
        } }, { driver: nodeWorkerPoolDriver(), path, capture: { mode: 'journal', log: true } });
        try {
          await store.collection('notes').insert({ id: 'one', text: 'before' });
          await store.transaction(async (tx) => { await tx.collection('notes').put({ id: 'one', text: 'after' }); });
          assert.equal((await store.collection('notes').get('one')).text, 'after');
          assert.equal(store.capabilities.poolReaders, path === ':memory:' ? 0 : 2);
          assert.equal(store.capabilities.poolWriters, 1);
          assert.ok((await store.changesSince(0)).length > 0);
        }
        finally { await store.close(); }
      }
    }
    finally { await rm(folder, { recursive: true }); }
  });
  it('a root cursor that finds every read worker held refuses JD2091 at queueTimeout and gives the store back', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'jaren-pool-cursors-'));
    const store = await openStore({ $model: '0.1', collections: { items: { key: '/id', schema: { type: 'object' } } } },
      { driver: nodeWorkerPoolDriver({ readers: 1 }), path: join(folder, 'db.sqlite'), queueTimeout: 300 });
    const items = store.collection('items');
    const first = items.query('$[*]');
    const second = items.query('$[*]');
    try {
      for (let i = 0; i < 3; i++) await items.put({ id: `k${i}`, n: i });
      // the first cursor holds the pool's one read worker across its pulls
      assert.deepEqual(await first.next(), { done: false, value: { id: 'k0', n: 0 } });
      // the second's first pull waits for that worker at most queueTimeout, as a parallel read does
      const outcome = await Promise.race([second.next().then(() => 'answered', (error) => error.code),
        new Promise((resolve) => { setTimeout(resolve, 3000, 'still waiting'); })]);
      assert.equal(outcome, 'JD2091');
      // and the store is not held by it: unrelated reads and writes run, and the first cursor goes on
      assert.deepEqual(await items.get('k1'), { id: 'k1', n: 1 });
      await items.put({ id: 'k3', n: 3 });
      assert.deepEqual(await first.next(), { done: false, value: { id: 'k1', n: 1 } });
      await first.return();
      // the worker given back, a new cursor runs
      const ids = [];
      for await (const item of items.query('$[*]')) ids.push(item.id);
      assert.deepEqual(ids, ['k0', 'k1', 'k2', 'k3']);
    }
    finally {
      await first.return();
      await second.return();
      await store.close();
      await rm(folder, { recursive: true });
    }
  });
});

describe('a pool without readers', () => {
  it('a root write that finds the writer held by an open cursor refuses JD2091 at queueTimeout, and the cursor goes on', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'jaren-pool-noreaders-'));
    for (const [label, path, readers] of /** @type {[string, string, number][]} */ ([['memory', ':memory:', 2],
      ['readers: 0', join(folder, 'db.sqlite'), 0]])) {
      const store = await openStore({ $model: '0.1', collections: { items: { key: '/id', schema: { type: 'object' } } } },
        { driver: nodeWorkerPoolDriver({ readers }), path, queueTimeout: 300 });
      const items = store.collection('items');
      const cursor = items.query('$[*]');
      try {
        for (let i = 0; i < 3; i++) await items.put({ id: `k${i}` });
        // the cursor holds the one worker, the writer, across its pulls
        assert.deepEqual(await cursor.next(), { done: false, value: { id: 'k0' } }, label);
        // a write waits for it at most queueTimeout, and holds the store's gate no longer
        const outcome = await Promise.race([items.put({ id: 'x' }).then(() => 'written', (error) => error.code),
          new Promise((resolve) => { setTimeout(resolve, 3000, 'still waiting'); })]);
        assert.equal(outcome, 'JD2091', label);
        assert.deepEqual(await cursor.next(), { done: false, value: { id: 'k1' } }, label);
        await cursor.return();
        // the writer given back, the write runs
        await items.put({ id: 'x' });
        assert.deepEqual((await items.all()).map((item) => item.id), ['k0', 'k1', 'k2', 'x'], label);
      }
      finally {
        await cursor.return();
        await store.close();
      }
    }
    await rm(folder, { recursive: true });
  });
});

describe('pool recovery and commit settlement', () => {
  it('fences a lost reader and replaces it before the next lease without replay', async () => {
    const { workerPoolDriver } = await import('../../packages/db/src/drivers/worker-pool.js');
    const { nodeWorkerDriver } = await import('../../packages/db/src/drivers/node-worker.js');
    const folder = await mkdtemp(join(tmpdir(), 'jaren-pool-fault-'));
    const opened = [];
    const factory = () => {
      const driver = nodeWorkerDriver();
      return { open: async (...args) => { const connection = await driver.open(...args); opened.push(connection); return connection; } };
    };
    const pool = await workerPoolDriver({ readers: 1 }, factory).open(join(folder, 'db.sqlite'));
    let orphan;
    try {
      await pool.exec('CREATE TABLE t(n); INSERT INTO t VALUES(1)');
      const cursor = await pool.prepare('SELECT n FROM t', { readOnly: true }).iterate();
      const oldGeneration = pool.metrics().workers[1].generation;
      orphan = await opened[1].restart();
      await assert.rejects(cursor.next(), { code: 'JD2090', retryable: true });
      assert.equal(pool.metrics().workers[1].healthy, true);
      assert.ok(pool.metrics().workers[1].generation > oldGeneration);
      assert.deepEqual(await pool.prepare('SELECT n FROM t', { readOnly: true }).all(), [{ n: 1 }]);
    }
    finally { await orphan?.close(); await pool.close(); await rm(folder, { recursive: true }); }
  });

  it('never closes a writer while its submitted commit is awaiting acknowledgement', async () => {
    const { workerPoolDriver } = await import('../../packages/db/src/drivers/worker-pool.js');
    let commitResolve;
    let commitEntered;
    const entered = new Promise((resolve) => { commitEntered = resolve; });
    const commit = new Promise((resolve) => { commitResolve = resolve; });
    let closed = 0;
    const fake = { capabilities: {}, generation: 1, exec: (sql) => {
      if (sql.startsWith('RELEASE')) { commitEntered(); return commit; }
    }, close: () => { closed++; } };
    const pool = await workerPoolDriver({ readers: 0, graceMs: 1 }, () => ({ open: async () => fake })).open();
    const transaction = pool.transaction(async () => {});
    await entered;
    const closing = pool.close();
    // Drain the event loop past the explicit grace, while the commit remains held.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(closed, 0);
    commitResolve();
    await transaction;
    await closing;
    assert.equal(closed, 1);
  });
});

describe('pool close admission', () => {
  it('refuses queued reads, closes an abandoned reader after grace, and reports no healthy worker', async () => {
    const { connection, close } = await fixture({ readers: 1, graceMs: 1 });
    const statement = connection.prepare('SELECT 1 AS n', { readOnly: true });
    const cursor = await statement.iterate();
    // a cursor never borrows the free writer, so the second one queues for the reader
    const queued = assert.rejects(statement.iterate(), { code: 'JD2063' });
    await close();
    await queued;
    await assert.rejects(async () => cursor.next(), { code: 'JD2063' });
    assert.equal(connection.metrics().active, 0);
    assert.ok(connection.metrics().workers.every((worker) => !worker.healthy));
  });
});

describe('pool transaction loss and replacement failure', () => {
  it('holds a failed transaction on its old worker until rollback settles and never replays the body', async () => {
    const { workerPoolDriver } = await import('../../packages/db/src/drivers/worker-pool.js');
    const { nodeWorkerDriver } = await import('../../packages/db/src/drivers/node-worker.js');
    const folder = await mkdtemp(join(tmpdir(), 'jaren-pool-tx-fault-'));
    const opened = [];
    const driver = nodeWorkerDriver();
    const pool = await workerPoolDriver({ readers: 1 }, () => ({ open: async (...args) => {
      const connection = await driver.open(...args); opened.push(connection); return connection;
    } })).open(join(folder, 'db.sqlite'));
    let replacement;
    let bodies = 0;
    try {
      await pool.exec('CREATE TABLE t(n)');
      await assert.rejects(pool.transaction(async (scope) => {
        bodies++;
        await scope.exec('INSERT INTO t VALUES(1)');
        await scope.transaction(async (inner) => {
          replacement = await opened[0].restart();
          assert.equal(opened.length, 2, 'no pool replacement while the scope owns its failed lease');
          await inner.exec('INSERT INTO t VALUES(2)');
        });
      }), { code: 'JD2090', retryable: false });
      assert.equal(bodies, 1);
      assert.equal(opened.length, 3, 'replacement follows rollback settlement');
      assert.deepEqual(await pool.prepare('SELECT n FROM t', { readOnly: true }).all(), []);
    }
    finally { await replacement?.close(); await pool.close(); await rm(folder, { recursive: true }); }
  });
  it('refuses admission with the actual replacement error when a lost slot cannot reopen', async () => {
    const { workerPoolDriver } = await import('../../packages/db/src/drivers/worker-pool.js');
    let opens = 0;
    const unavailable = new Error('replacement unavailable');
    const lost = Object.assign(new Error('generation lost'), { code: 'JD2090' });
    const pool = await workerPoolDriver({ readers: 0 }, () => ({ open: async () => {
      if (opens++ > 0) throw unavailable;
      return { capabilities: {}, generation: 1, close: async () => {}, exec: async () => { throw lost; } };
    } })).open();
    await assert.rejects(pool.exec('SELECT 1'), (error) => error === lost);
    await assert.rejects(pool.exec('SELECT 1'), (error) => error === unavailable);
    assert.equal(pool.metrics().workers[0].healthy, false);
    await pool.close();
  });
});
