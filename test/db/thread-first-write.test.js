//@ts-check
/**
 * @file A deferred transaction that began while its SQLite file was free,
 * beside another store's transaction of the same file and thread that has
 * since taken the write lock (MODEL-FORMAT §4). Its first statement waits
 * for that transaction's end without holding the thread — Node's driver
 * here, Bun's in thread-writers.test.js — bounded by its store's busy
 * timeout; one that read first holds a snapshot no wait can save, and is
 * refused at once, naming what it met; a call that answers a value is
 * refused at once, naming it, where such a transaction holds the lock, and
 * waits on the thread for another process's; and a call nobody awaited,
 * whose transaction settled while it waited, writes nothing.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const native = { skip: !!process.versions.bun };

const collection = () => ({ schema: { type: 'object', required: ['id'],
  properties: { id: { type: 'string' }, n: { type: 'integer' } } }, key: '/id' });
const A = { $model: '0.1', collections: { items: collection() } };
const B = { $model: '0.1', collections: { items: collection() },
  entities: { Note: { schema: { type: 'object', required: ['id'],
    properties: { id: { type: 'string', 'x-entity': { key: true } }, text: { type: 'string' } } } } } };

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Resolves once the event loop turned. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The longest time the event loop stood still: a 10 ms interval, read by `stop()`. */
function longestGap() {
  let last = performance.now();
  let gap = 0;
  const look = () => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  };
  const timer = setInterval(look, 10);
  timer.unref();
  return { stop: () => { clearInterval(timer); look(); return gap; } };
}

/**
 * Store `a` (namespace `a`) and store `b` (namespace `b`) over one fresh
 * file, with a relational table of `b`'s; or two plain stores of A's model
 * with `same`.
 * @param {(a: any, b: any, path: string) => Promise<void>} body
 * @param {{ busyTimeout?: number, same?: boolean, a?: object, b?: object, before?: (path: string) => void }} [options]
 */
async function twoStores(body, options = {}) {
  const { dbPath, cleanup } = tempDbPath();
  const busyTimeout = options.busyTimeout ?? 2000;
  options.before?.(dbPath);
  const a = await openStore(A, { driver: nodeDriver(), path: dbPath, busyTimeout, ...(options.same === true ? {} : { namespace: 'a' }), ...options.a });
  const b = await openStore(options.same === true ? A : B, { driver: nodeDriver(), path: dbPath, busyTimeout,
    ...(options.same === true ? {} : { namespace: 'b', jobs: true }), ...options.b });
  try {
    if (options.same !== true) {
      const raw = new DatabaseSync(dbPath);
      raw.exec('CREATE TABLE b__lines (id INTEGER PRIMARY KEY, text TEXT)');
      raw.close();
    }
    await body(a, b, dbPath);
    assert.ok(!registry().has(fileOf(dbPath)), 'no record outlives its transaction');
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

/**
 * `late`'s deferred transaction begins, `holder`'s then takes the write lock
 * and holds it `ms` across awaits, and `late`'s body goes on meanwhile.
 * @param {any} holder @param {any} late @param {(tx: any) => any} body
 * @param {{ ms?: number, fails?: boolean, options?: object }} [how]
 */
async function beside(holder, late, body, { ms = 150, fails = false, options } = {}) {
  const begun = Promise.withResolvers();
  const held = Promise.withResolvers();
  /** @type {string[]} */
  const order = [];
  const loop = longestGap();
  const outcome = late.transaction(async (/** @type {any} */ tx) => {
    begun.resolve(undefined);
    await held.promise;
    return body(tx);
  }, options).then((/** @type {any} */ value) => { order.push('late'); return { value }; },
    (/** @type {any} */ error) => { order.push('late'); return { error }; });
  await begun.promise;
  const held2 = holder.transaction(async (/** @type {any} */ tx) => {
    await tx.collection('items').put({ id: 'held' });
    held.resolve(undefined);
    await sleep(ms);
    order.push('holder');
    if (fails) throw new Error('the holder gives up');
  }).catch((/** @type {any} */ error) => { if (!fails) throw error; });
  const started = performance.now();
  await held2;
  const { value, error } = /** @type {any} */ (await outcome);
  return { value, error, order, elapsed: performance.now() - started, gap: loop.stop() };
}

/** Both waited their turn, the loop turning: well under the 2 s busy timeout.
 * @param {{ order: string[], elapsed: number, gap: number, error?: any }} run */
const waitedTurning = (run) => {
  assert.equal(run.error, undefined, String(run.error?.stack));
  assert.deepEqual(run.order, ['holder', 'late']);
  assert.ok(run.elapsed < 1200, `both settled in ${Math.round(run.elapsed)} ms`);
  assert.ok(run.gap < 700, `the loop stood still ${Math.round(run.gap)} ms`);
};

describe('the first write of a deferred transaction beside another store\'s of the thread', native, () => {
  for (const same of [false, true]) {
    it(`waits for it and lands, whichever of the two began first (${same ? 'one namespace' : 'two namespaces'})`, async () => {
      for (const [first, second] of [['a', 'b'], ['b', 'a']]) {
        await twoStores(async (a, b) => {
          const stores = /** @type {any} */ ({ a, b });
          const loop = longestGap();
          const started = performance.now();
          const one = (/** @type {string} */ name) => stores[name].transaction(async (/** @type {any} */ tx) => {
            await turn();
            await tx.collection('items').put({ id: `${name}1` });
            await sleep(50);
            await tx.collection('items').put({ id: `${name}2` });
          });
          await Promise.all([one(first), one(second)]);
          const elapsed = performance.now() - started;
          const gap = loop.stop();
          assert.ok(elapsed < 1200, `both committed in ${Math.round(elapsed)} ms`);
          assert.ok(gap < 700, `the loop stood still ${Math.round(gap)} ms`);
          for (const name of ['a', 'b'])
            for (const n of [1, 2]) assert.deepEqual(await stores[name].collection('items').get(`${name}${n}`), { id: `${name}${n}` });
        }, { same });
      }
    });
  }

  it('waits for a holder that rolls back too', async () => {
    await twoStores(async (a, b) => {
      waitedTurning(await beside(a, b, (tx) => tx.collection('items').put({ id: 'b1' }), { fails: true }));
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
      assert.equal(await a.collection('items').get('held'), undefined);
    });
  });

  /** @type {Array<[string, (tx: any) => any, (b: any) => any]>} */
  const writers = [
    ['an entity\'s create', (tx) => tx.entity('Note').create({ id: 'n1', text: 'x' }), (b) => b.entity('Note').get('n1')],
    ['saveChanges', (tx) => { tx.entity('Note').add({ id: 'n1', text: 'x' }); return tx.saveChanges(); }, (b) => b.entity('Note').get('n1')],
    ['a relational insert', (tx) => tx.relational.execute({ op: 'insert', table: 'lines', values: { id: 1 } }),
      (b) => b.relational.get({ from: { table: 'lines' }, columns: '*' })],
    ['a job\'s enqueue', (tx) => tx.jobs.enqueue('k', {}, { id: 'j1' }), (b) => b.jobs.get('j1')],
    ['a nested transaction\'s insert', (tx) => tx.transaction((/** @type {any} */ inner) => inner.collection('items').insert({ id: 'n1' })),
      (b) => b.collection('items').get('n1')],
  ];
  for (const [what, write, read] of writers) {
    it(`waits as ${what}`, async () => {
      await twoStores(async (a, b) => {
        waitedTurning(await beside(a, b, write));
        assert.notEqual(await read(b), undefined);
      });
    });
  }

  it('waits with the calls made after it, not awaited, in the order they were made', async () => {
    await twoStores(async (a, b) => {
      const run = await beside(a, b, (tx) => Promise.all([
        tx.collection('items').put({ id: 'b1', n: 1 }),
        tx.collection('items').put({ id: 'b1', n: 2 }),
        tx.transaction((/** @type {any} */ inner) => inner.collection('items').put({ id: 'b1', n: 3 }))]));
      waitedTurning(run);
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1', n: 3 });
    });
  });

  it('waits under capture too, its changes recorded', async () => {
    await twoStores(async (a, b) => {
      waitedTurning(await beside(a, b, (tx) => tx.collection('items').insert({ id: 'b1' })));
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
      assert.equal((await b.changesSince(0)).length, 1);
    }, { b: { capture: { log: true } } });
  });

  it('refuses as itself once the lock let it run', async () => {
    await twoStores(async (a, b) => {
      await b.collection('items').insert({ id: 'b1' });
      const run = await beside(a, b, (tx) => tx.collection('items').insert({ id: 'b1' }));
      assert.equal(run.error?.code, 'JD2001', String(run.error));
      assert.deepEqual(run.order, ['holder', 'late']);
    });
  });

  it('waits as long as an earlier call of the transaction was refused, and only until one ran', async () => {
    await twoStores(async (a, b) => {
      await b.collection('items').insert({ id: 'b1' });
      const run = await beside(a, b, async (tx) => {
        // refused past 300 ms; the transaction goes on, and its next write waits again
        const refused = await tx.collection('items').put({ id: 'b2' }).catch((/** @type {any} */ error) => error);
        assert.equal(refused.code, 'JD2005', String(refused));
        await tx.collection('items').put({ id: 'b3' });
      }, { ms: 450 });
      waitedTurning(run);
      assert.equal(await b.collection('items').get('b2'), undefined);
      assert.deepEqual(await b.collection('items').get('b3'), { id: 'b3' });
    }, { busyTimeout: 300 });
  });

  it('a call made while a write\'s own savepoint waits is made once that one is refused, and waits too', async () => {
    await twoStores(async (a, b) => {
      const run = await beside(a, b, async (tx) => {
        const [first, second] = await Promise.allSettled([
          tx.relational.execute({ op: 'insert', table: 'lines', values: { id: 1 } }),
          tx.collection('items').put({ id: 'b1' })]);
        assert.equal(/** @type {any} */ (first).reason?.code, 'JD2005');
        if (second.status === 'rejected') throw second.reason;
      }, { ms: 450 });
      waitedTurning(run);
      assert.ok(run.gap < 200, `the loop stood still ${Math.round(run.gap)} ms`);
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
    }, { busyTimeout: 300 });
  });

  it('writes once beside a transaction still open that holds no lock, or no longer does', async () => {
    await twoStores(async (_a, b, path) => {
      const raw = new DatabaseSync(path);
      const { entry, end } = openEntry(path);
      try {
        const began = (/** @type {string} */ id) => b.transaction(async (/** @type {any} */ tx) => {
          await turn();
          entry();
          if (id === 'waited') raw.exec('BEGIN IMMEDIATE');
          const insert = tx.collection('items').insert({ id });
          if (id === 'waited') raw.exec('ROLLBACK');
          await insert;
        });
        for (const id of ['at once', 'waited']) {
          await began(id);
          await assert.rejects(began(id), (/** @type {any} */ error) => error.code === 'JD2001', `${id} again`);
          assert.deepEqual(await b.collection('items').get(id), { id });
        }
      }
      finally { end(); raw.close(); }
    });
  });

  it('a transaction that ran nothing leaves nothing to the next one', async () => {
    await twoStores(async (a, b) => {
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('items').get('none');
        assert.equal(await b.transaction(async () => 'ran nothing'), 'ran nothing');
        await b.transaction((/** @type {any} */ inner) => inner.collection('items').put({ id: 'b1' }), { mode: 'immediate' });
      });
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
    });
  });

  it('waits on for a lock another process holds once the thread\'s own transactions ended', async () => {
    await twoStores(async (_a, b, path) => {
      const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1]);
db.exec('BEGIN IMMEDIATE');
process.stdout.write('held\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`, path], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = new Promise((resolve) => holder.on('close', resolve));
      await new Promise((resolve) => holder.stdout.once('data', resolve));
      const { entry, end } = openEntry(path);
      const write = b.transaction(async (/** @type {any} */ tx) => {
        // entered only now: the transaction began beside no other
        entry();
        await tx.collection('items').put({ id: 'b1' });
      });
      setTimeout(end, 100);
      await write;
      await exited;
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
    });
  });
});

/** An open transaction of the thread on a file, entered and ended by hand. @param {string} path */
function openEntry(path) {
  const file = fileOf(path);
  const { promise: ended, resolve } = Promise.withResolvers();
  const record = { holder: {}, name: 'a transaction of a test', ended };
  return {
    entry: () => { registry().set(file, [...(registry().get(file) ?? []), record]); },
    end: () => {
      const left = (registry().get(file) ?? []).filter((open) => open !== record);
      if (left.length === 0) registry().delete(file);
      else registry().set(file, left);
      resolve(undefined);
    },
  };
}

/** A refusal of a call that answers a value, at once. @param {any} error @param {string} namespace - the holder's */
const heldByThread = (error, namespace) => {
  assert.equal(error?.code, 'JD2005', String(error?.stack));
  assert.equal(error.class, 'busy');
  assert.match(error.message, new RegExp(`a (transaction|call) of the store of namespace '${namespace}' holds the write lock on the same file in this thread, `
    + 'and a call that answers a value cannot wait'));
};

describe('no wait can save it, or none is left', native, () => {
  it('a transaction that read first is refused at once, naming the holder, and a retry lands after it', async () => {
    await twoStores(async (a, b) => {
      for (const fails of [false, true]) {
        let waited = -1;
        const run = await beside(a, b, async (tx) => {
          await tx.collection('items').get('none');
          // the lock is taken already: the read's snapshot is older than its commit
          const started = performance.now();
          try { await tx.collection('items').put({ id: 'b1' }); }
          finally { waited = performance.now() - started; }
        }, { fails });
        assert.equal(run.error?.code, 'JD2005', String(run.error));
        assert.equal(run.error.class, 'busy');
        assert.equal(run.error.retryable, true);
        assert.match(run.error.message, /a transaction of the store of namespace 'a' was open on the same file in this thread/);
        assert.deepEqual(run.order, ['late', 'holder']);
        assert.ok(waited < 100, `refused after ${Math.round(waited)} ms`);
        assert.ok(run.gap < 700, `the loop stood still ${Math.round(run.gap)} ms`);
      }
      const run = await beside(a, b, async (tx) => {
        await tx.collection('items').get('none');
        await tx.collection('items').put({ id: 'b1' });
        return tx.attempt;
      }, { options: { retry: { attempts: 2 } } });
      waitedTurning(run);
      assert.equal(run.value, 2);
    });
  });

  it('a write refused for anything else names no transaction: a commit already made, another program\'s lock, the body\'s own error', async () => {
    await twoStores(async (a, b, path) => {
      const raw = new DatabaseSync(path);
      const { entry, end } = openEntry(path);
      const refusing = (/** @type {() => any} */ between, /** @type {(error: any) => any} */ thrown = (error) => error) =>
        b.transaction(async (/** @type {any} */ tx) => {
          await tx.collection('items').get('none');
          await between();
          await tx.collection('items').put({ id: 'b1' }).catch((/** @type {any} */ error) => { throw thrown(error); });
        }).catch((/** @type {any} */ error) => error);
      try {
        const stale = await refusing(async () => {
          await a.collection('items').put({ id: 'a1' });
          entry();
        });
        assert.equal(stale.cause.errcode, 517);
        raw.exec('BEGIN IMMEDIATE');
        const own = await refusing(() => undefined, (error) => new Error('the body\'s own', { cause: error.cause }));
        assert.equal(own.message, 'the body\'s own');
        end();
        const foreign = await refusing(() => undefined);
        assert.equal(foreign.cause.errcode, 5);
        for (const error of [stale, foreign]) {
          assert.equal(error.code, 'JD2005');
          assert.doesNotMatch(error.message, /in this thread/);
        }
      }
      finally { end(); raw.close(); }
    }, { busyTimeout: 150 });
  });
  it('a transaction the holder awaits is refused past its busy timeout, the loop turning, and the holder commits', async () => {
    await twoStores(async (a, b) => {
      const held = Promise.withResolvers();
      const begun = Promise.withResolvers();
      const loop = longestGap();
      let wrote = -1;
      // begun while the file was free
      const early = b.transaction(async (/** @type {any} */ tx) => {
        begun.resolve(undefined);
        await held.promise;
        const started = performance.now();
        try { await tx.collection('items').put({ id: 'early' }); }
        finally { wrote = performance.now() - started; }
      }).catch((/** @type {any} */ error) => error);
      await begun.promise;
      /** @type {any} */
      let late;
      let waited = -1;
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('items').put({ id: 'a1' });
        held.resolve(undefined);
        await early;
        // begun beside the lock: its begin waits the busy timeout out, and its write waits no second one
        const started = performance.now();
        late = await b.transaction((/** @type {any} */ inner) => inner.collection('items').put({ id: 'late' }))
          .catch((/** @type {any} */ error) => error);
        waited = performance.now() - started;
      });
      for (const refused of [await early, late]) {
        assert.equal(refused?.code, 'JD2005', String(refused));
        assert.equal(refused.retryable, true);
        assert.match(refused.message, /waited 400 ms for a transaction of the store of namespace 'a' on the same file in this thread/);
      }
      assert.ok(wrote >= 390 && wrote < 700, `the early one's write was refused after ${Math.round(wrote)} ms`);
      assert.ok(waited >= 390 && waited < 700, `the late one was refused after ${Math.round(waited)} ms`);
      const gap = loop.stop();
      assert.ok(gap < 300, `the loop stood still ${Math.round(gap)} ms`);
      assert.deepEqual(await a.collection('items').get('a1'), { id: 'a1' });
      assert.deepEqual(await b.collection('items').all(), []);
    }, { busyTimeout: 400 });
  });

  it('a call that answers a value is refused at once, naming the holder', async () => {
    await twoStores(async (a, b) => {
      /** @type {Array<[string, (tx: any) => any]>} */
      const calls = [
        ['tx.sync', (tx) => tx.sync.collection('items').put({ id: 'b1' })],
        ['tx.sql', (tx) => tx.sql.prepare('INSERT INTO b__lines (id) VALUES (1)', { access: 'write' }).run()],
        ['tx.sync.transaction', (tx) => tx.sync.transaction((/** @type {any} */ inner) => inner.sync.collection('items').put({ id: 'b1' }))],
      ];
      for (const [what, call] of calls) {
        let waited = -1;
        const run = await beside(a, b, (tx) => {
          const started = performance.now();
          try { call(tx); }
          finally { waited = performance.now() - started; }
        });
        heldByThread(run.error, 'a');
        assert.equal(run.error.retryable, true);
        assert.ok(waited < 100, `${what} was refused after ${Math.round(waited)} ms`);
      }
      // nor does a promise made inside a synchronous body, which ends before it could wait
      /** @type {any} */
      let refused;
      await beside(a, b, async (tx) => {
        tx.sync.transaction((/** @type {any} */ inner) => {
          inner.sync.transaction(() => undefined);
          refused = inner.collection('items').put({ id: 'b1' }).catch((/** @type {any} */ error) => error);
        });
        refused = await refused;
      });
      heldByThread(refused, 'a');
      assert.deepEqual(await b.collection('items').all(), []);
    });
  });

  it('a call inline on the transaction\'s own synchronous extent waits on the thread, as it always did', async () => {
    await twoStores(async (_a, b, path) => {
      const raw = new DatabaseSync(path);
      const { entry, end } = openEntry(path);
      /** @type {Array<(tx: any) => any>} */
      const calls = [
        () => b.collection('items').put({ id: 'b1' }),
        () => {
          /** @type {any} */
          let put;
          b.sync.transaction((/** @type {any} */ inner) => { put = inner.collection('items').put({ id: 'b1' }); });
          return put;
        },
      ];
      try {
        // a transaction's own call, over before
        await b.transaction((/** @type {any} */ tx) => tx.collection('items').get('none'));
        for (const call of calls) {
          const refused = await b.transaction((/** @type {any} */ tx) => {
            raw.exec('BEGIN IMMEDIATE');
            entry();
            return call(tx).catch((/** @type {any} */ error) => error);
          });
          assert.equal(refused.code, 'JD2005', String(refused));
          assert.doesNotMatch(refused.message, /waited/);
          raw.exec('ROLLBACK');
          end();
        }
      }
      finally { end(); raw.close(); }
      assert.deepEqual(await b.collection('items').all(), []);
    }, { busyTimeout: 100 });
  });

  it('a read that answers a value answers no promise where the file refuses reads too', async () => {
    const { dbPath, cleanup } = tempDbPath();
    const b = await openStore(B, { driver: nodeDriver(), path: dbPath, busyTimeout: 100, journalMode: 'delete' });
    const raw = new DatabaseSync(dbPath);
    const { entry, end } = openEntry(dbPath);
    try {
      await b.transaction(async (/** @type {any} */ tx) => {
        await turn();
        raw.exec('BEGIN EXCLUSIVE');
        entry();
        assert.throws(() => tx.execute('$.Note[*]'), (/** @type {any} */ error) => error.code === 'JD2005');
        raw.exec('ROLLBACK');
      });
    }
    finally { end(); raw.close(); await b.close(); cleanup(); }
  });

  it('a hold limit that passes while it waits rolls it back, nothing written', async () => {
    await twoStores(async (a, b) => {
      const run = await beside(a, b, (tx) => tx.collection('items').put({ id: 'b1' }), { ms: 300, options: { holdTimeoutMs: 60 } });
      assert.equal(run.error?.code, 'JD2098', String(run.error));
      assert.equal(await b.collection('items').get('b1'), undefined);
      assert.ok(run.gap < 700, `the loop stood still ${Math.round(run.gap)} ms`);
    });
  });
});

describe('a call nobody awaited', native, () => {
  /** `b`'s write left waiting for a lock taken by hand while `leave` runs,
   * the lock then freed with the record still open (`open`) or ended; what
   * the write met. `leave` answers what ends what it left open.
   * @param {(b: any, put: (tx: any) => void) => Promise<(() => any) | void>} leave @param {boolean} open */
  const left = async (leave, open) => {
    /** @type {any} */
    let outcome;
    await twoStores(async (_a, b, path) => {
      const raw = new DatabaseSync(path);
      const { entry, end } = openEntry(path);
      try {
        const over = await leave(b, (tx) => {
          raw.exec('BEGIN IMMEDIATE');
          entry();
          outcome = tx.collection('items').put({ id: 'b1' }).then(() => 'wrote', (/** @type {any} */ error) => error);
        });
        raw.exec('ROLLBACK');
        if (!open) end();
        outcome = await outcome;
        await over?.();
        assert.deepEqual(raw.prepare('SELECT * FROM b__items').all(), []);
      }
      finally { raw.close(); end(); }
    });
    return outcome;
  };

  for (const open of [true, false]) {
    const how = open ? 'the other still open' : 'the other ended';
    it(`of a transaction that settled meanwhile writes nothing (${how})`, async () => {
      const refused = await left((b, put) => b.transaction(async (/** @type {any} */ tx) => { await turn(); put(tx); }), open);
      assert.equal(refused.code, 'JD2070', String(refused));
    });

    it(`of a savepoint rolled back meanwhile writes nothing (${how})`, async () => {
      const refused = await left(async (b, put) => {
        const rolledBack = Promise.withResolvers();
        const done = Promise.withResolvers();
        const outer = b.transaction(async (/** @type {any} */ tx) => {
          await tx.transaction(async (/** @type {any} */ inner) => {
            await turn();
            put(inner);
            throw new Error('rolled back');
          }).catch(() => undefined);
          rolledBack.resolve(undefined);
          await done.promise;
        });
        await rolledBack.promise;
        return () => { done.resolve(undefined); return outer; };
      }, open);
      assert.equal(refused.code, 'JD2070', String(refused));
    });
  }

  it('of a store closed meanwhile is refused as closed', async () => {
    const { dbPath, cleanup } = tempDbPath();
    const b = await openStore(A, { driver: nodeDriver(), path: dbPath });
    const raw = new DatabaseSync(dbPath);
    const { entry, end } = openEntry(dbPath);
    try {
      const refused = b.transaction(async (/** @type {any} */ tx) => {
        await turn();
        raw.exec('BEGIN IMMEDIATE');
        entry();
        await tx.collection('items').put({ id: 'b1' });
      }).catch((/** @type {any} */ error) => error);
      await sleep(30);
      await b.close();
      raw.exec('ROLLBACK');
      end();
      assert.equal((await refused).code, 'JD2063', String(await refused));
      assert.deepEqual(raw.prepare('SELECT * FROM items').all(), []);
    }
    finally { end(); raw.close(); cleanup(); }
  });
});

/** A fence table, its epoch not raised. @param {string} path */
const fenced = (path) => {
  const raw = new DatabaseSync(path);
  raw.exec('CREATE TABLE _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); INSERT INTO _jaren_fence VALUES (1, 0, 0)');
  raw.close();
};
/** `b` without a namespace, heeding a migration's notice. */
const HEEDING = { before: fenced, b: { namespace: undefined, jobs: undefined, notice: { everyMs: 60_000 } } };

describe('the checks due at a transaction\'s first statement', native, () => {
  it('read the notice once the write that waited ran: kept where nothing moved, refused for good where the epoch rose', async () => {
    await twoStores(async (a, b) => {
      waitedTurning(await beside(a, b, (tx) => tx.collection('items').put({ id: 'b1' })));
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
      const refused = await besideMoved(a, b, 'UPDATE _jaren_fence SET epoch = epoch + 1');
      assert.equal(refused.code, 'JD2107', String(refused));
    }, HEEDING);
  });

  it('read the lease of a held store that checks it, once the write that waited ran', async () => {
    await twoStores(async (a, b) => {
      waitedTurning(await beside(a, b, (tx) => tx.collection('items').put({ id: 'b1' })));
      assert.deepEqual(await b.collection('items').get('b1'), { id: 'b1' });
      const refused = await besideMoved(a, b, 'UPDATE _jaren_owner SET holder = \'taken over\', owner = \'B\'');
      assert.equal(refused.code, 'JD2061', String(refused));
    }, { a: { owner: { id: 'A', leaseMs: 60_000 } }, b: { owner: { held: true, id: 'A', check: 'lease' } } });
  });

  /** What `b`'s first write met that waited for a transaction of `a` running `move`.
   * @param {any} a @param {any} b @param {string} move */
  const besideMoved = async (a, b, move) => {
    const begun = Promise.withResolvers();
    const held = Promise.withResolvers();
    const late = b.transaction(async (/** @type {any} */ tx) => {
      begun.resolve(undefined);
      await held.promise;
      await tx.collection('items').put({ id: 'b2' });
    }).catch((/** @type {any} */ error) => error);
    await begun.promise;
    await a.transaction(async (/** @type {any} */ tx) => {
      tx.sql.prepare(move, { access: 'write' }).run();
      held.resolve(undefined);
      await sleep(100);
    });
    return late;
  };

  it('a write refused past its wait read the notice: the next one, with a snapshot, waits no second time', async () => {
    await twoStores(async (a, b) => {
      const held = Promise.withResolvers();
      const begun = Promise.withResolvers();
      let again = -1;
      const late = b.transaction(async (/** @type {any} */ tx) => {
        begun.resolve(undefined);
        await held.promise;
        await tx.collection('items').put({ id: 'b1' }).catch(() => undefined);
        const started = performance.now();
        try { await tx.collection('items').put({ id: 'b1' }); }
        finally { again = performance.now() - started; }
      }).catch((/** @type {any} */ error) => error);
      await begun.promise;
      await a.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('items').put({ id: 'a1' });
        held.resolve(undefined);
        await late;
      });
      assert.equal((await late).code, 'JD2005', String(await late));
      assert.ok(again < 100, `refused again after ${Math.round(again)} ms`);
    }, { busyTimeout: 300, ...HEEDING });
  });

  it('of a transaction that settled meanwhile are never the next one\'s', async () => {
    await twoStores(async (a, b, path) => {
      const raw = new DatabaseSync(path);
      const { entry, end } = openEntry(path);
      try {
        /** @type {any} */
        let left;
        await b.transaction(async (/** @type {any} */ tx) => {
          await turn();
          raw.exec('BEGIN IMMEDIATE');
          entry();
          left = tx.collection('items').put({ id: 'left' }).catch((/** @type {any} */ error) => error);
          raw.exec('ROLLBACK');
        });
        await b.transaction(async (/** @type {any} */ tx) => {
          assert.equal((await left).code, 'JD2070', String(await left));
          // a check of this transaction run by that refusal would have read a snapshot this commit makes stale
          raw.exec("INSERT INTO a__items (key, doc) VALUES ('x', jsonb('{\"id\":\"x\"}'))");
          await tx.collection('items').put({ id: 'b1' });
        });
        assert.deepEqual(await b.collection('items').all(), [{ id: 'b1' }]);
        assert.deepEqual(await a.collection('items').get('x'), { id: 'x' });
      }
      finally { end(); raw.close(); }
    }, HEEDING);
  });
});
