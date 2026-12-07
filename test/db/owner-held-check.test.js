//@ts-check
/**
 * @file A host-held store with `check: 'lease'` (HOSTS.md) reads the lease
 * row before each call, so it follows the lease of its id from any thread or
 * process: a store in a child process runs while the lease of its id is
 * live, refuses `JD2061` (retryable) while it is lapsed or no lease holds the
 * file, and for good once another id took the file over. A takeover cannot
 * land inside the child's write transaction: it waits for SQLite's write
 * lock, the transaction commits, and the child's next call refuses.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { createOwnerLease } from '../../packages/db/src/owner.js';
import { tempDbPath } from './helpers.js';

const CHILD = fileURLToPath(new URL('./fixtures/held-check-child.mjs', import.meta.url));
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const SUITE = { $model: '0.1', collections: { identities: collection() } };
const PRODUCT = { $model: '0.1', collections: { items: collection() } };

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};

/** The product's process: `call(op, arg)` answers its { ok, value } or { code, retryable, owner }. @param {string} path */
async function product(path, id = 'A', host = 'node') {
  const child = fork(CHILD, [path, id, host], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let seq = 0;
  /** @type {Map<number, (answer: any) => void>} */
  const waiting = new Map();
  const ready = new Promise((resolve) => {
    child.on('message', (/** @type {any} */ message) => {
      if (message.ready) return resolve(undefined);
      waiting.get(message.seq)?.(message);
      waiting.delete(message.seq);
    });
  });
  await ready;
  /** @param {string} op @param {unknown} [arg] @returns {Promise<any>} */
  const call = (op, arg) => new Promise((resolve) => {
    const at = ++seq;
    waiting.set(at, resolve);
    child.send({ seq: at, op, arg });
  });
  const end = async () => {
    if (child.connected) await call('close');
    if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
  };
  return { call, end };
}

/** Ask until the answer matches, for a lease whose renewal runs on its own timer. @param {() => Promise<any>} ask @param {(answer: any) => boolean} until */
async function eventually(ask, until, ms = 4000) {
  const deadline = Date.now() + ms;
  let answer;
  do {
    answer = await ask();
    if (until(answer)) return answer;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(`no matching answer within ${ms} ms; the last was ${JSON.stringify(answer)}`);
}
const ran = (/** @type {any} */ answer) => answer.ok === true;
const lapsedOrNone = (/** @type {any} */ answer) => answer.code === 'JD2061' && answer.retryable === true;
const takenBy = (/** @type {string} */ owner) => (/** @type {any} */ answer) =>
  answer.code === 'JD2061' && answer.retryable === false && answer.owner === owner;

/** The suite's lease store of id A, its clock movable. Its SQL runs in a worker where a
 * child holds the write lock: a renewal on the synchronous driver would wait for that lock on
 * this thread, up to the busy timeout, and hold back the message that lets the child commit.
 * @param {string} path @param {() => any} [driver] */
async function suite(path, driver = () => nodeDriver()) {
  const clock = { offset: 0 };
  const lease = await openStore(SUITE, { driver: driver(), path, namespace: 'suite', owner: { id: 'A', leaseMs: 1000 },
    runtime: { now: () => Date.now() + clock.offset } });
  return { lease, clock };
}
/** Another program that takes the file over as B, its clock an hour on, its SQL in a worker so its wait for the write lock blocks no one here. @param {string} path */
const takeOver = (path) => openStore(SUITE, { driver: nodeWorkerDriver(), path, namespace: 'suite',
  owner: { id: 'B', leaseMs: 1000 }, runtime: { now: () => Date.now() + 3_600_000 } });

describe('a held store that checks the lease row before each call', () => {
  it('reads check only beside held, and only as \'lease\'', async () => {
    const refused = (/** @type {any} */ owner, /** @type {RegExp} */ said) => assert.rejects(
      openStore(PRODUCT, { driver: nodeDriver(), path: ':memory:', owner }),
      (/** @type {any} */ error) => error.code === 'JD0009' && said.test(error.message));
    await refused({ id: 'A', check: 'lease' }, /check is a held owner's/);
    await refused({ held: true, id: 'A', check: 'row' }, /check is 'lease'/);
    await refused({ held: true, id: 'A', check: true }, /check is 'lease'/);
  });

  it('is refused by name where the dialect keeps no owner lease to read (PostgreSQL reads its session lock)', () => {
    const dialect = { name: 'other', owner: { kind: 'other' } };
    assert.throws(() => createOwnerLease(/** @type {any} */ ({ dialect, owner: { id: 'A', held: true, check: 'lease' },
      now: Date.now, connection: null })), (/** @type {any} */ error) => error.code === 'JD0009' && /keeps none/.test(error.message));
  });

  it('on a session lock, refuses by name an open whose session has no current schema to name the lock', async () => {
    const dialect = { name: 'postgres', owner: { kind: 'session', locate: 'locate', holder: () => 'holder' } };
    const connection = { prepare: () => ({ get: () => ({ objid: null, schema: null }) }) };
    const lease = createOwnerLease(/** @type {any} */ ({ dialect, owner: { id: 'A', held: true, check: 'lease' }, now: Date.now, connection }));
    await assert.rejects(async () => lease.acquire(),
      (/** @type {any} */ error) => error.code === 'JD0003' && /no current schema/.test(error.message));
  });

  it('opens only under a live lease of its id: none, or another id\'s, refuses retryable', () => onFile(async (path) => {
    // no lease table yet
    await assert.rejects(openStore(PRODUCT, { driver: nodeDriver(), path, namespace: 'product', owner: { held: true, id: 'A', check: 'lease' } }),
      (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true && /no lease of 'A'/.test(error.message));
    const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 } });
    try {
      await assert.rejects(openStore(PRODUCT, { driver: nodeDriver(), path, namespace: 'product', owner: { held: true, id: 'A', check: 'lease' } }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true && error.owner === 'B');
    }
    finally { await other.close(); }
    // the lease closed: no row names an owner
    await assert.rejects(openStore(PRODUCT, { driver: nodeDriver(), path, namespace: 'product', owner: { held: true, id: 'A', check: 'lease' } }),
      (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true);
  }));

  it('in a child process: runs under the lease, waits out a lapse, and refuses for good once another id took the file over', () => onFile(async (path) => {
    const { lease, clock } = await suite(path);
    const child = await product(path);
    try {
      assert.deepEqual(await child.call('open'), { seq: 1, ok: true, value: null });
      assert.equal((await child.call('insert', 'one')).ok, true);
      assert.equal((await child.call('syncInsert', 'two')).ok, true);
      // the suite's renewals write a lease already past: the child waits, retryable, and runs again once renewed
      clock.offset = -5000;
      await eventually(() => child.call('insert', `lapsed-${Date.now()}`), lapsedOrNone);
      assert.equal((await child.call('get', 'one')).retryable, true, 'a read waits too');
      clock.offset = 0;
      await eventually(() => child.call('insert', `renewed-${Date.now()}`), ran);
      // frozen past the lease, another program takes the file
      clock.offset = -5000;
      await eventually(() => child.call('get', 'one'), lapsedOrNone);
      const other = await takeOver(path);
      try {
        assert.ok(takenBy('B')(await child.call('insert', 'after')), 'its write');
        assert.ok(takenBy('B')(await child.call('get', 'one')), 'its read');
        assert.ok(takenBy('B')(await child.call('syncInsert', 'after-sync')), 'its synchronous write');
        assert.ok(takenBy('B')(await child.call('begin', 'after-tx')), 'its transaction');
      }
      finally { await other.close(); }
      // for good: the taker gone, and the suite's lease of A back, it still runs nothing
      clock.offset = 0;
      const again = await suite(path);
      try { assert.ok(takenBy('B')(await child.call('get', 'one'))); }
      finally { await again.lease.close(); }
    }
    finally {
      await child.end();
      await lease.close().catch(() => undefined);
    }
    const rows = new DatabaseSync(path);
    try {
      const ids = rows.prepare('SELECT count(*) AS n FROM "product__items" WHERE "key" IN (\'after\', \'after-sync\', \'after-tx\')').get();
      assert.equal(/** @type {any} */ (ids).n, 0, 'nothing the child was refused reached the file');
    }
    finally { rows.close(); }
  }));

  it('in a child process reading in parallel on a pool: each read and each cursor pull checks the lease', () => onFile(async (path) => {
    const { lease, clock } = await suite(path);
    const child = await product(path, 'A', 'pool');
    try {
      assert.equal((await child.call('open')).ok, true);
      for (const key of ['one', 'two']) assert.equal((await child.call('insert', key)).ok, true);
      assert.deepEqual([(await child.call('get', 'one')).ok, (await child.call('list')).value], [true, 2]);
      clock.offset = -5000;
      await eventually(() => child.call('list'), lapsedOrNone);
      const other = await takeOver(path);
      try {
        assert.ok(takenBy('B')(await child.call('get', 'one')), 'its parallel read');
        assert.ok(takenBy('B')(await child.call('list')), 'its cursor');
      }
      finally { await other.close(); }
    }
    finally {
      await child.end();
      await lease.close().catch(() => undefined);
    }
  }));

  // a takeover, once seen, refuses every later call before it is admitted:
  // so each surface is asked first here, where only its own check can see it
  for (const [host, op, surface] of [['node', 'insert', 'a store-level write'], ['node', 'get', 'a store-level read'],
    ['node', 'begin', 'a transaction'], ['node', 'syncInsert', 'the synchronous surface'],
    ['pool', 'get', 'a parallel read'], ['pool', 'list', 'a parallel cursor\'s pull']]) {
    it(`in a child process: ${surface} is the first call after a takeover, and refuses${host === 'pool' ? ' (on a pool)' : ''}`, () => onFile(async (path) => {
      const { lease, clock } = await suite(path);
      const child = await product(path, 'A', host);
      try {
        assert.equal((await child.call('open')).ok, true);
        assert.equal((await child.call('insert', 'one')).ok, true);
        clock.offset = -5000;
        const other = await takeOver(path);
        try { assert.ok(takenBy('B')(await child.call(op, op === 'get' ? 'one' : 'first')), JSON.stringify(op)); }
        finally { await other.close(); }
      }
      finally {
        await child.end();
        await lease.close().catch(() => undefined);
      }
    }));
  }

  it('in a child process: refuses while the suite\'s store is closed, retryable, and runs once it opens again', () => onFile(async (path) => {
    const first = await suite(path);
    const child = await product(path);
    try {
      assert.equal((await child.call('open')).ok, true);
      await first.lease.close();
      const closed = await child.call('insert', 'closed');
      assert.ok(lapsedOrNone(closed) && /no lease of 'A'/.test(closed.message), JSON.stringify(closed));
      const reopened = await suite(path);
      try { assert.equal((await child.call('insert', 'reopened')).ok, true); }
      finally { await reopened.lease.close(); }
    }
    finally { await child.end(); }
  }));

  it('in a child process: a takeover waits for the child\'s write transaction, which commits; its next call refuses', () => onFile(async (path) => {
    const { lease, clock } = await suite(path, () => nodeWorkerDriver());
    const child = await product(path);
    try {
      assert.equal((await child.call('open')).ok, true);
      // the transaction is admitted under the live lease and holds the write lock
      assert.equal((await child.call('begin', 'inside')).ok, true);
      clock.offset = -5000;
      let landed = false;
      const taking = takeOver(path).then((store) => { landed = true; return store; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(landed, false, 'the takeover waits for the write lock the transaction holds');
      assert.equal((await child.call('commit')).ok, true, 'the transaction commits under the lease it began under');
      const other = await taking;
      try {
        assert.ok(takenBy('B')(await child.call('insert', 'after')));
        const rows = new DatabaseSync(path);
        try { assert.equal(/** @type {any} */ (rows.prepare('SELECT count(*) AS n FROM "product__items" WHERE "key" = \'inside\'').get()).n, 1); }
        finally { rows.close(); }
      }
      finally { await other.close(); }
    }
    finally {
      await child.end();
      await lease.close().catch(() => undefined);
    }
  }));
});
