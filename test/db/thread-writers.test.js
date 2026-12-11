//@ts-check
/**
 * @file Two stores of one SQLite file on one thread, each with a connection
 * of its own that waits for a busy file on the calling thread (Node's driver
 * here, Bun's in a child under Bun). A write of one store — outside a
 * transaction, a transaction's begin, the owner lease's timer renewal — that
 * finds a transaction of the other holding the file's write lock across an
 * `await` waits for its end without holding the thread: the event loop
 * turns, the transaction commits, and the write lands after it. A
 * transaction that awaits that very write would wait for itself: the write
 * is refused `JD2005` (busy, retryable) past its store's busy timeout, naming
 * the transaction, and the transaction then commits. A transaction that only
 * read holds no write lock, and a write beside it waits for nothing; the
 * synchronous surface waits as it always did.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';
import { childReport } from '../lib/child-report.js';

const native = { skip: !!process.versions.bun };

const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const A = { $model: '0.1', collections: { a_items: collection() } };
const B = { $model: '0.1', collections: { b_items: collection() } };

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Open store A (namespace `a`) and store B (namespace `b`, or none and A's
 * model with `same`) over one fresh file, run `body`, close both.
 * @param {(a: any, b: any, path: string) => Promise<void>} body
 * @param {{ busyTimeout?: number, owner?: any, same?: boolean }} [options]
 */
async function twoStores(body, options = {}) {
  const { dbPath, cleanup } = tempDbPath();
  const busyTimeout = options.busyTimeout ?? 2000;
  const a = await openStore(A, { driver: nodeDriver(), path: dbPath, busyTimeout,
    ...(options.same === true ? {} : { namespace: 'a' }) });
  const b = await openStore(options.same === true ? A : B, { driver: nodeDriver(), path: dbPath, busyTimeout,
    ...(options.same === true ? {} : { namespace: 'b' }), ...(options.owner === undefined ? {} : { owner: options.owner }) });
  try {
    await body(a, b, dbPath);
    // every transaction and call ended its record once it settled
    assert.equal(registry().get(fileOf(dbPath)), undefined, 'no record outlives its transaction');
  }
  finally {
    await b.close();
    await a.close();
    cleanup();
  }
}

/** The thread's open transactions by file. @returns {Map<string, any[]>} */
const registry = () => /** @type {any} */ (globalThis)[Symbol.for('@jarenjs/db thread transactions 1')] ?? new Map();
/** A file's key there: its device and inode. @param {string} path */
const fileOf = (path) => {
  const stat = fs.statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};

/** Count the event loop's turns: a 5 ms interval, stopped by `stop()`. */
function loopTurns() {
  let turns = 0;
  const timer = setInterval(() => { turns++; }, 5);
  // a failing test must not keep the process alive on it
  timer.unref();
  return { stop: () => { clearInterval(timer); return turns; } };
}

describe('two stores of one file on one thread', native, () => {
  it('a write outside a transaction waits for the other store\'s transaction to commit, the loop turning', async () => {
    await twoStores(async (a, b) => {
      /** @type {string[]} */
      const order = [];
      /** @type {Promise<unknown> | undefined} */
      let write;
      const turns = loopTurns();
      const started = performance.now();
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').insert({ id: 'a1' });
        write = b.collection('b_items').insert({ id: 'b1' }).then(() => { order.push('b wrote'); });
        await sleep(300);
        order.push('a commits');
      });
      await write;
      const elapsed = performance.now() - started;
      const turned = turns.stop();
      assert.deepEqual(order, ['a commits', 'b wrote']);
      assert.ok(turned >= 20, `the loop turned ${turned} times in ${Math.round(elapsed)} ms`);
      assert.ok(elapsed < 1500, `both settled in ${Math.round(elapsed)} ms`);
      assert.deepEqual(await b.collection('b_items').get('b1'), { id: 'b1' });
      assert.deepEqual(await a.collection('a_items').get('a1'), { id: 'a1' });
    });
  });

  it('a write called in the transaction body before its first await waits too, and so does a transaction', async () => {
    await twoStores(async (a, b) => {
      /** @type {string[]} */
      const order = [];
      /** @type {Promise<unknown>[]} */
      const writes = [];
      await a.transaction(async () => {
        writes.push(b.transaction(async (/** @type {any} */ tx) => { await tx.collection('b_items').insert({ id: 'deferred' }); })
          .then(() => { order.push('b deferred'); }));
        writes.push(b.transaction(async (/** @type {any} */ tx) => { await tx.collection('b_items').insert({ id: 'immediate' }); },
          { mode: 'immediate' }).then(() => { order.push('b immediate'); }));
        await sleep(200);
        order.push('a commits');
      }, { mode: 'immediate' });
      await Promise.all(writes);
      assert.deepEqual(order, ['a commits', 'b deferred', 'b immediate']);
      assert.equal((await b.collection('b_items').all()).length, 2);
    });
  });

  it('a write the transaction awaits is refused JD2005 past its busy timeout, naming the transaction, and the transaction commits', async () => {
    await twoStores(async (a, b) => {
      /** @type {any} */
      let refused;
      let waited = 0;
      const turns = loopTurns();
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').insert({ id: 'a1' });
        const started = performance.now();
        refused = await b.collection('b_items').insert({ id: 'b1' }).then(() => null, (error) => error);
        waited = performance.now() - started;
      });
      const turned = turns.stop();
      assert.equal(refused?.code, 'JD2005', String(refused));
      assert.equal(refused.class, 'busy');
      assert.equal(refused.retryable, true);
      assert.match(refused.message, /waited 400 ms for a transaction of the store of namespace 'a' on the same file in this thread/);
      assert.ok(waited >= 390 && waited < 2000, `refused after ${Math.round(waited)} ms`);
      assert.ok(turned >= 20, `the loop turned ${turned} times`);
      assert.deepEqual(await a.collection('a_items').get('a1'), { id: 'a1' });
      assert.equal(await b.collection('b_items').get('b1'), undefined);
    }, { busyTimeout: 400 });
  });

  it('an immediate transaction the holder awaits is refused; a deferred one begins at the timeout, as it always did', async () => {
    await twoStores(async (a, b) => {
      /** @type {any} */
      let immediate;
      /** @type {any} */
      let deferred;
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').insert({ id: 'a1' });
        immediate = await b.transaction(async () => 'ran', { mode: 'immediate' }).then(() => null, (error) => error);
        const started = performance.now();
        deferred = await b.transaction(async (/** @type {any} */ inner) => inner.collection('a_items').all());
        deferred = { rows: deferred, waited: performance.now() - started };
      });
      assert.equal(immediate?.code, 'JD2005', String(immediate));
      assert.match(immediate.message, /a transaction of another store on the same file in this thread/);
      // it began once the busy timeout passed, still beside the open transaction: a1 is not committed
      assert.deepEqual(deferred.rows, []);
      assert.ok(deferred.waited >= 290, `the read-only transaction began after ${Math.round(deferred.waited)} ms`);
      assert.deepEqual(await a.collection('a_items').get('a1'), { id: 'a1' });
    }, { busyTimeout: 300, same: true });
  });

  it('a transaction that only read holds no write lock: a write beside it waits for nothing', async () => {
    await twoStores(async (a, b) => {
      let wroteAt = -1;
      const started = performance.now();
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').get('none');
        await b.collection('b_items').insert({ id: 'b1' });
        wroteAt = performance.now() - started;
        await sleep(300);
      });
      assert.ok(wroteAt >= 0 && wroteAt < 200, `the write landed after ${Math.round(wroteAt)} ms`);
      assert.deepEqual(await b.collection('b_items').get('b1'), { id: 'b1' });
    });
  });

  it('the synchronous surface answers values: it is refused at once, naming the transaction', async () => {
    await twoStores(async (a, b) => {
      /** @type {any} */
      let refused;
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').insert({ id: 'a1' });
        assert.throws(() => b.sync.transaction((/** @type {any} */ inner) => inner.collection('b_items').insert({ id: 'b1' }),
          { mode: 'immediate' }), (error) => { refused = error; return true; });
      });
      assert.equal(refused?.code, 'JD2005', String(refused));
      assert.equal(refused.class, 'busy');
      assert.match(refused.message, /a transaction of .* holds the write lock on the same file in this thread/);
    });
  });

  it('the owner lease\'s timer renewal waits for the other store\'s transaction and lands after it', async () => {
    const leaseMs = 1000;
    await twoStores(async (a, b, path) => {
      const turns = loopTurns();
      const started = performance.now();
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').insert({ id: 'a1' });
        // the renewal's timer fires every third of the lease, twice in here
        await sleep(800);
      });
      const held = performance.now() - started;
      const committedAt = Date.now();
      await sleep(100);
      const turned = turns.stop();
      assert.ok(held < 1300, `the transaction held ${Math.round(held)} ms`);
      assert.ok(turned >= 50, `the loop turned ${turned} times`);
      const probe = new DatabaseSync(path);
      try {
        const row = /** @type {any} */ (probe.prepare('SELECT "expires_at" AS "expiresAt" FROM "_jaren_owner"').get());
        // renewed after the commit: a renewal refused, or made before it, expires earlier
        assert.ok(Number(row.expiresAt) >= committedAt + leaseMs - 50, `the lease expires at ${row.expiresAt}, committed at ${committedAt}`);
      }
      finally { probe.close(); }
      assert.deepEqual(await b.collection('b_items').all(), []);
    }, { owner: { id: 'host', leaseMs } });
  });

  it('an entry another copy of the package wrote, with no end to wait on and no name, is looked at again on a timer', async () => {
    await twoStores(async (_a, b, path) => {
      // another copy's transaction: the write lock held on a connection of its
      // own in this thread, recorded under the file's device and inode alone
      const file = fileOf(path);
      const open = registry();
      const other = new DatabaseSync(path);
      const entry = { holder: {} };
      const settle = () => {
        other.exec('COMMIT');
        other.close();
        const entries = open.get(file) ?? [];
        entries.splice(entries.indexOf(entry), 1);
        if (entries.length === 0) open.delete(file);
      };
      try {
        other.exec('BEGIN IMMEDIATE');
        open.set(file, [...(open.get(file) ?? []), entry]);
        const refused = await b.collection('b_items').insert({ id: 'b0' }).then(() => null, (error) => error);
        assert.equal(refused?.code, 'JD2005', String(refused));
        assert.match(refused.message, /waited 300 ms for a transaction on the same file in this thread/);
        const started = performance.now();
        setTimeout(settle, 150);
        await b.collection('b_items').insert({ id: 'b1' });
        const waited = performance.now() - started;
        assert.ok(waited >= 140 && waited < 290, `the write landed after ${Math.round(waited)} ms`);
        assert.deepEqual(await b.collection('b_items').get('b1'), { id: 'b1' });
      }
      finally {
        if (other.isOpen) settle();
      }
    }, { busyTimeout: 300 });
  });

  it('a transaction with a synchronous body, the synchronous surface and a body that throws leave no record', async () => {
    await twoStores(async (a, _b, path) => {
      assert.equal(await a.transaction(() => 'kept'), 'kept');
      assert.equal(registry().get(fileOf(path)), undefined);
      assert.equal(a.sync.transaction((/** @type {any} */ tx) => { tx.collection('a_items').insert({ id: 's1' }); return 'kept'; }), 'kept');
      assert.equal(registry().get(fileOf(path)), undefined);
      await assert.rejects(a.transaction(() => { throw new Error('boom'); }), /boom/);
      assert.equal(registry().get(fileOf(path)), undefined);
      assert.throws(() => a.sync.transaction(() => { throw new Error('boom'); }), /boom/);
      assert.equal(registry().get(fileOf(path)), undefined);
    });
  });

  it('a write that waited keeps its busy timeout for the next busy file another process holds', async () => {
    await twoStores(async (a, b, path) => {
      // a write that waited for the other store's commit: the lock asked under a zero timeout
      /** @type {Promise<unknown> | undefined} */
      let write;
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').insert({ id: 'a1' });
        write = b.collection('b_items').insert({ id: 'b1' });
        await sleep(50);
      });
      await write;
      // another process holds the write lock for 200 ms: the store waits it out
      const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1]);
db.exec('BEGIN IMMEDIATE');
process.stdout.write('held\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, 200);`, path], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = new Promise((resolve) => holder.on('close', resolve));
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      const started = performance.now();
      await b.collection('b_items').insert({ id: 'b2' });
      const waited = performance.now() - started;
      await exited;
      assert.ok(waited >= 100, `the write waited ${Math.round(waited)} ms for the other process`);
      assert.deepEqual(await b.collection('b_items').get('b2'), { id: 'b2' });
    });
  });

  it('a store-level call made inside its own store\'s transaction joins it, whatever the other store holds', async () => {
    await twoStores(async (a, b) => {
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('a_items').get('none');
        await b.transaction(async () => {
          // called on the transaction's synchronous extent: it runs inside it
          const inline = b.collection('b_items').insert({ id: 'b1' });
          await inline;
        });
      });
      assert.deepEqual(await b.collection('b_items').get('b1'), { id: 'b1' });
    });
  });

  it('the writes of two stores waiting for one transaction run after it in the order they came', async () => {
    await twoStores(async (a, b, path) => {
      const c = await openStore({ $model: '0.1', collections: { c_items: collection() } },
        { driver: nodeDriver(), path, namespace: 'c', busyTimeout: 2000 });
      try {
        /** @type {string[]} */
        const order = [];
        /** @type {Promise<unknown>[]} */
        const writes = [];
        await a.transaction(async (/** @type {any} */ tx) => {
          await tx.collection('a_items').insert({ id: 'a1' });
          writes.push(b.collection('b_items').insert({ id: 'b1' }).then(() => { order.push('b'); }));
          await sleep(30);
          writes.push(c.collection('c_items').insert({ id: 'c1' }).then(() => { order.push('c'); }));
          await sleep(100);
          order.push('a');
        });
        await Promise.all(writes);
        assert.deepEqual(order, ['a', 'b', 'c']);
      }
      finally { await c.close(); }
    });
  });

  it('under Bun the same writes, and a deferred transaction\'s first, wait without holding the thread', (t) => {
    const which = spawnSync('bun', ['--version'], { encoding: 'utf8' });
    if (which.error !== undefined || which.status !== 0) return t.skip('no bun binary on PATH');
    const fixture = fileURLToPath(new URL('./fixtures/thread-writers-bun.mjs', import.meta.url));
    const run = spawnSync('bun', ['run', fixture], { encoding: 'utf8', timeout: 60000,
      cwd: fileURLToPath(new URL('../..', import.meta.url)) });
    const report = childReport(run);
    assert.equal(report?.runtime, 'bun', run.stderr);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(report.order, ['a commits', 'b wrote'], JSON.stringify(report));
    assert.ok(report.turns >= 20, JSON.stringify(report));
    assert.equal(report.refused, 'JD2005', JSON.stringify(report));
    assert.ok(report.waited >= 390, JSON.stringify(report));
    assert.equal(report.committed, true, JSON.stringify(report));
    assert.deepEqual(report.together.outcomes, ['ok', 'ok'], JSON.stringify(report));
    assert.ok(report.together.gap < 300, JSON.stringify(report));
    assert.equal(report.read.outcomes[0], 'ok', JSON.stringify(report));
    assert.match(report.read.outcomes[1], /JD2005.*a transaction of the store of namespace 'a' was open on the same file in this thread/);
  });
});
