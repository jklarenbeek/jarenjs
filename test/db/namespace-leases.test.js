//@ts-check
/**
 * @file A lease per store namespace on SQLite (MODEL-FORMAT §5.1, HOSTS.md):
 * a store opened with `namespace` and `owner: { scope: 'namespace' }` takes
 * its namespace's own lease (`<namespace>___jaren_owner`), so several
 * processes own one file at once, one namespace each, and a killed holder's
 * lease expires for its namespace alone. Without `scope` an owner takes the
 * database lease (`_jaren_owner`) as it always did, whatever its namespace,
 * and the two exclude each other across holders. `transferStore` and
 * `moveIntoNamespace` are refused `JD2061` while a namespace they work on
 * has a live lease of its own, never for the database lease, as before;
 * `dropNamespace` while the dropped namespace's is; an online backup never
 * is, and `liveLeases` names them. A holder whose namespace was dropped
 * while its lease had lapsed finds the lease lost.
 * The PostgreSQL half is `postgres-namespace-leases.test.js`.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

import {
  openStore, liveLeases, migrate, transferStore, moveIntoNamespace, dropNamespace, planModelMigration, sqliteDialect,
} from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const MODEL = {
  $model: '0.1',
  collections: {
    docs: {
      schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'integer' } }, required: ['id'] },
      key: '/id',
      indexes: [],
    },
  },
};

/** The lease table as an earlier release created it: the database lease keeps this shape. */
const DEFAULT_LEASE_SQL = 'CREATE TABLE "_jaren_owner" ("slot" INTEGER PRIMARY KEY CHECK ("slot" = 1), "owner" TEXT NOT NULL, '
  + '"holder" TEXT NOT NULL, "expires_at" INTEGER NOT NULL) STRICT';

/** A child that opens namespace `namespace` of the file as owner `id`, says
 * `ready`, then writes one document after another, saying `wrote <n>` after
 * each commit, until it reads `close` (then closes and says `closed`) or is
 * killed. A write that fails says `failed` and ends the child. It is a module
 * file under `node_modules`, so its bare specifiers resolve as a consumer's do. */
const CHILD = `
  import { openStore } from '@jarenjs/db';
  import { nodeDriver } from '@jarenjs/db/node';
  const [dbPath, namespace, id, leaseMs] = process.argv.slice(2);
  const store = await openStore(${JSON.stringify(MODEL)}, { driver: nodeDriver(), path: dbPath, namespace,
    busyTimeout: 10000, owner: { id, leaseMs: Number(leaseMs), scope: 'namespace' } });
  let n = 0;
  let stopping = false;
  const write = async () => {
    if (stopping) return;
    const key = id + '-' + (n + 1);
    try { await store.collection('docs').put({ id: key, n: n + 1 }, key); }
    catch (error) {
      process.stdout.write('failed ' + String(error?.code) + ' ' + String(error?.message) + '\\n');
      process.exit(1);
    }
    n += 1;
    process.stdout.write('wrote ' + n + '\\n');
    setTimeout(write, 5);
  };
  process.stdout.write('ready ' + store.capabilities.owner + '\\n');
  void write();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (text) => {
    if (!text.includes('close')) return;
    stopping = true;
    await store.close();
    process.stdout.write('closed\\n');
    process.exit(0);
  });
`;

/**
 * Start a writing owner of `namespace` in a process of its own and wait for its `ready`.
 * @param {string} dbPath @param {string} namespace @param {string} id @param {number} leaseMs
 */
async function writer(dbPath, namespace, id, leaseMs) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = fs.mkdtempSync(path.join(root, 'node_modules', '.cache-namespace-leases-'));
  const program = path.join(dir, 'writer.mjs');
  fs.writeFileSync(program, CHILD);
  const child = spawn(process.execPath, [program, dbPath, namespace, id, String(leaseMs)],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('close', (status, signal) => resolve({ status, signal })))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failed = () => (stdout.includes('failed') ? `${id} failed: ${stdout.slice(stdout.indexOf('failed'))}` : null);
  /** @param {string} word */
  const said = async (word) => {
    for (let i = 0; i < 2000 && !stdout.includes(word); i++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${id} exited: ${failed() ?? stderr}`);
      await delay(10);
    }
    if (!stdout.includes(word)) throw new Error(`${id} never said ${word}: ${stderr}`);
  };
  await said('ready');
  return {
    /** The writes this child saw commit. */
    count: () => {
      const all = [...stdout.matchAll(/wrote (\d+)/g)];
      return all.length === 0 ? 0 : Number(all[all.length - 1][1]);
    },
    failed,
    ready: () => stdout.slice(0, stdout.indexOf('\n')),
    close: async () => { child.stdin.write('close\n'); await said('closed'); await exited; },
    kill: async () => { child.kill('SIGKILL'); await exited; },
  };
}

/** Wait until `done()` holds, failing on a child's failed write or after 60 s.
 * @param {() => boolean} done @param {() => string} what @param {{ failed: () => string | null }[]} watched */
async function until(done, what, watched) {
  const started = Date.now();
  while (!done()) {
    for (const child of watched) {
      const failure = child.failed();
      if (failure !== null) throw new Error(failure);
    }
    if (Date.now() - started > 60_000) throw new Error(`timed out waiting for ${what()}`);
    await delay(20);
  }
}

/** The live leases of a file as `[namespace, owner]` pairs. @param {string} dbPath */
const leasesOf = async (dbPath) => (await liveLeases({ driver: nodeDriver(), path: dbPath }))
  .map((lease) => [lease.namespace, lease.owner]);

/** The rows of a table, read by another connection. @param {string} dbPath @param {string} table */
const rowsIn = (dbPath, table) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return Number(/** @type {any} */ (db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()).n); }
  finally { db.close(); }
};

/** The SQL each table of a file was created with, by name. @param {string} dbPath */
const tablesOf = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return new Map(db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()
      .map((row) => [String(row.name), String(row.sql)]));
  }
  finally { db.close(); }
};

/** Whether a refusal is the live-lease refusal naming namespace `namespace` held by `owner`.
 * @param {string} namespace @param {string} owner @param {RegExp} [said] */
const heldOff = (namespace, owner, said = /./) => (/** @type {any} */ error) => {
  assert.strictEqual(error.code, 'JD2061', error.message);
  assert.strictEqual(error.namespace, namespace);
  assert.strictEqual(error.owner, owner);
  assert.strictEqual(error.retryable, true);
  assert.strictEqual(error.class, 'busy');
  assert.ok(Array.isArray(error.leases) && error.leases.some((/** @type {any} */ lease) => lease.namespace === namespace
    && lease.owner === owner && typeof lease.expiresAt === 'number'), JSON.stringify(error.leases));
  assert.match(error.message, said);
  return true;
};

describe('a lease per namespace across processes', () => {
  it('three processes own three namespaces of one file at once; a killed one\'s lease expires, a new process takes its namespace, and the other two write throughout', async () => {
    const { dbPath, cleanup } = tempDbPath();
    /** @type {any[]} */
    const children = [];
    try {
      const a = await writer(dbPath, 'a', 'svc-a', 1500);
      children.push(a);
      const b = await writer(dbPath, 'b', 'svc-b', 1500);
      children.push(b);
      const c = await writer(dbPath, 'c', 'svc-c', 1500);
      children.push(c);
      for (const child of [a, b, c]) assert.strictEqual(child.ready(), 'ready lease');
      // all three write at once, each in its own namespace
      await until(() => a.count() >= 20 && b.count() >= 20 && c.count() >= 20, () => 'every writer to write 20 documents', [a, b, c]);
      assert.deepStrictEqual(await leasesOf(dbPath), [['a', 'svc-a'], ['b', 'svc-b'], ['c', 'svc-c']]);

      await b.kill();
      const killedAt = { a: a.count(), b: b.count(), c: c.count() };
      // an owner that asks for the killed process's namespace while its lease lasts is refused, by name
      /** @type {number} */
      let expiresAt = 0;
      await assert.rejects(openStore(MODEL, { driver: nodeDriver(), path: dbPath, namespace: 'b', owner: { id: 'svc-b2', leaseMs: 1500, scope: 'namespace' } }),
        (/** @type {any} */ error) => {
          assert.strictEqual(error.code, 'JD2061', error.message);
          assert.strictEqual(error.owner, 'svc-b');
          assert.strictEqual(error.namespace, 'b');
          expiresAt = error.expiresAt;
          return true;
        });
      await delay(Math.max(0, expiresAt - Date.now()) + 100);
      await until(() => a.count() > killedAt.a + 20 && c.count() > killedAt.c + 20,
        () => 'the two others to keep writing while the killed lease lapsed', [a, c]);
      assert.deepStrictEqual(await leasesOf(dbPath), [['a', 'svc-a'], ['c', 'svc-c']], 'the killed lease expired alone');

      // a new process takes the namespace, and the others go on
      const b2 = await writer(dbPath, 'b', 'svc-b2', 1500);
      children.push(b2);
      const takenAt = { a: a.count(), c: c.count() };
      await until(() => b2.count() >= 20 && a.count() > takenAt.a + 20 && c.count() > takenAt.c + 20,
        () => 'the new owner and the two others to write', [a, b2, c]);
      assert.deepStrictEqual(await leasesOf(dbPath), [['a', 'svc-a'], ['b', 'svc-b2'], ['c', 'svc-c']]);

      for (const child of [a, b2, c]) await child.close();
      assert.deepStrictEqual(await leasesOf(dbPath), [], 'each closed owner released its own lease');
      // every write a writer saw commit is there; the killed one may have committed one more
      assert.strictEqual(rowsIn(dbPath, 'a__docs'), a.count());
      assert.strictEqual(rowsIn(dbPath, 'c__docs'), c.count());
      const inB = rowsIn(dbPath, 'b__docs');
      assert.ok(inB >= killedAt.b + b2.count() && inB <= killedAt.b + 1 + b2.count(), `${inB} rows in b`);
      const tables = tablesOf(dbPath);
      for (const namespace of ['a', 'b', 'c'])
        assert.strictEqual(tables.get(`${namespace}___jaren_owner`), DEFAULT_LEASE_SQL.replace('"_jaren_owner"', `"${namespace}___jaren_owner"`));
      assert.ok(!tables.has('_jaren_owner'), 'no database lease was taken, so no database lease table');
    }
    finally {
      for (const child of children) await child.kill().catch(() => {});
      cleanup();
    }
  });
});

describe('the database lease and a namespace\'s own lease exclude each other', () => {
  it('without scope an owner takes the database lease whatever its namespace, as it always did; with scope \'namespace\' its namespace\'s own; across holders the two exclude each other', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      await (await openStore(MODEL, { driver: nodeDriver(), path: dbPath })).close();
      // the owner table an earlier release created, with a lapsed lease in it
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(DEFAULT_LEASE_SQL);
        db.prepare('INSERT INTO "_jaren_owner" VALUES (1, ?, ?, ?)').run('earlier', 'gone', Date.now() - 1000);
      }
      finally { db.close(); }
      /** @param {Record<string, any>} options */
      const open = (options) => openStore(MODEL, { driver: nodeDriver(), path: dbPath, ...options });
      const heldBySvc = (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true && error.owner === 'svc'
        && !('namespace' in error) && /another owner holds this database/.test(error.message);
      // a host of namespace 'suite' without scope holds the whole file, as before
      const host = await open({ namespace: 'suite', owner: { id: 'svc', leaseMs: 30_000 } });
      try {
        assert.deepStrictEqual(await leasesOf(dbPath), [[null, 'svc']]);
        await assert.rejects(open({ owner: { id: 'other', leaseMs: 30_000 } }), heldBySvc);
        // a namespace's own lease is refused while the database lease is live, under another id or the holder's own
        await assert.rejects(open({ namespace: 'a', owner: { id: 'other', leaseMs: 30_000, scope: 'namespace' } }), heldBySvc);
        await assert.rejects(open({ namespace: 'a', owner: { id: 'svc', leaseMs: 30_000, scope: 'namespace' } }), heldBySvc);
        // the holder's held stores, unchecked and checked, work every namespace under it
        const a = await open({ namespace: 'a', owner: { held: true, id: 'svc' } });
        const b = await open({ namespace: 'b', owner: { held: true, id: 'svc', check: 'lease' } });
        try {
          await host.collection('docs').put({ id: 'h', n: 1 }, 'h');
          await a.collection('docs').put({ id: 'a', n: 1 }, 'a');
          await b.collection('docs').put({ id: 'b', n: 1 }, 'b');
        }
        finally { await a.close(); await b.close(); }
        // another id's held store, checked or not, is refused in any namespace, naming the holder
        await assert.rejects(open({ namespace: 'b', owner: { held: true, id: 'other' } }), heldBySvc);
        await assert.rejects(open({ namespace: 'b', owner: { held: true, id: 'other', check: 'lease' } }), heldBySvc);
      }
      finally { await host.close(); }
      // the database lease given back, each namespace takes an owner of its own
      const a = await open({ namespace: 'a', owner: { id: 'svc', leaseMs: 30_000, scope: 'namespace' } });
      const b = await open({ namespace: 'b', owner: { id: 'other', leaseMs: 30_000, scope: 'namespace' } });
      try {
        await a.collection('docs').put({ id: 'a2', n: 2 }, 'a2');
        await b.collection('docs').put({ id: 'b2', n: 2 }, 'b2');
        assert.deepStrictEqual(await leasesOf(dbPath), [['a', 'svc'], ['b', 'other']]);
        // a held store follows its namespace's own lease where its holder took one
        const followsA = await open({ namespace: 'a', owner: { held: true, id: 'svc', check: 'lease' } });
        try { await followsA.collection('docs').put({ id: 'a3', n: 3 }, 'a3'); }
        finally { await followsA.close(); }
        await assert.rejects(open({ namespace: 'b', owner: { held: true, id: 'svc' } }), (/** @type {any} */ error) =>
          error.code === 'JD2061' && error.owner === 'other' && error.namespace === 'b');
        // the database lease is refused while a namespace's own is live, whichever namespace asks
        for (const namespace of [undefined, 'c']) {
          await assert.rejects(open({ namespace, owner: { id: 'svc', leaseMs: 30_000 } }), (/** @type {any} */ error) =>
            error.code === 'JD2061' && error.owner === 'svc' && error.namespace === 'a' && /another owner holds namespace 'a'/.test(error.message));
        }
      }
      finally { await a.close(); await b.close(); }
      const tables = tablesOf(dbPath);
      assert.strictEqual(tables.get('_jaren_owner'), DEFAULT_LEASE_SQL, 'the database lease table kept its shape');
      assert.deepStrictEqual([...tables.keys()].filter((name) => name.endsWith('_jaren_owner')),
        ['_jaren_owner', 'a___jaren_owner', 'b___jaren_owner']);
      // scope is read before anything opens
      await assert.rejects(open({ owner: { id: 'svc', scope: 'namespace' } }), TypeError);
      await assert.rejects(open({ namespace: 'a', owner: { id: 'svc', scope: 'file' } }), (/** @type {any} */ error) => error.code === 'JD0009');
      await assert.rejects(open({ namespace: 'a', owner: { held: true, id: 'svc', scope: 'namespace' } }),
        (/** @type {any} */ error) => error.code === 'JD0009');
    }
    finally { cleanup(); }
  });

  it('a take clears a lapsed lease it excludes, so that holder\'s renewal finds it lost and never renews beside the taker', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      /** @param {Record<string, any>} options @param {number} [ahead] - how far this store's clock runs ahead */
      const open = (options, ahead = 0) => openStore(MODEL, { driver: nodeDriver(), path: dbPath,
        runtime: { now: () => Date.now() + ahead }, ...options });
      const lost = (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === false;
      // the database lease's holder, lapsed on a clock ahead of its own: a namespace's owner takes over
      const host = await open({ owner: { id: 'host', leaseMs: 1000 } });
      try {
        const x = await open({ namespace: 'x', owner: { id: 'p', leaseMs: 30_000, scope: 'namespace' } }, 5000);
        try {
          await delay(1000);
          await assert.rejects(host.collection('docs').put({ id: 'h', n: 1 }, 'h'), lost);
          await x.collection('docs').put({ id: 'x', n: 1 }, 'x');
          assert.deepStrictEqual(await leasesOf(dbPath), [['x', 'p']]);
        }
        finally { await x.close(); }
      }
      finally { await host.close(); }
      // and a namespace's lapsed holder, taken over by the database lease's
      const y = await open({ namespace: 'y', owner: { id: 'q', leaseMs: 1000, scope: 'namespace' } });
      try {
        const whole = await open({ owner: { id: 'host', leaseMs: 30_000 } }, 5000);
        try {
          await delay(1000);
          await assert.rejects(y.collection('docs').put({ id: 'y', n: 1 }, 'y'), lost);
          await whole.collection('docs').put({ id: 'w', n: 1 }, 'w');
          assert.deepStrictEqual(await leasesOf(dbPath), [[null, 'host']]);
        }
        finally { await whole.close(); }
      }
      finally { await y.close(); }
    }
    finally { cleanup(); }
  });

  it('a migration run takes its namespace\'s own lease with scope \'namespace\', by the same rule; a held run follows the lease of its namespace or the database', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      const GENESIS = planModelMigration(MODEL, MODEL, { dialect: sqliteDialect, id: '0000-baseline' }).migration;
      /** @param {string | undefined} namespace @param {any} owner */
      const run = (namespace, owner) => migrate({ driver: nodeDriver(), path: dbPath, ...(namespace === undefined ? {} : { namespace }) },
        [GENESIS], { baseline: MODEL, model: MODEL, shadow: false, owner });
      await assert.rejects(run(undefined, { id: 'p', scope: 'namespace' }), TypeError);
      const host = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, owner: { id: 'host', leaseMs: 30_000 } });
      try {
        await assert.rejects(run('x', { id: 'p', leaseMs: 30_000, scope: 'namespace' }),
          (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === 'host' && !('namespace' in error)
            && /this migration ran nothing/.test(error.message));
        assert.ok(!tablesOf(dbPath).has('x___jaren_owner'), 'the refused run took no lease');
      }
      finally { await host.close(); }
      const own = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, namespace: 'x',
        owner: { id: 'p', leaseMs: 30_000, scope: 'namespace' } });
      try {
        // a held run of namespace 'x' follows the lease of 'x' its holder took in this thread
        await run('x', { held: true, id: 'p' });
        // a held run of namespace 'y' has no lease of 'y' or of the database to follow
        await assert.rejects(run('y', { held: true, id: 'p' }), (/** @type {any} */ error) => error.code === 'JD0013');
        // a database lease row another id wrote beside it, as a release before
        // namespace leases would: live, it refuses the held run; lapsed, it does not
        const raw = new DatabaseSync(dbPath);
        try {
          raw.exec(`${DEFAULT_LEASE_SQL.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')}`);
          raw.prepare('INSERT INTO "_jaren_owner" ("slot", "owner", "holder", "expires_at") VALUES (1, ?, ?, ?)')
            .run('older', 'h-older', Date.now() + 60_000);
          await assert.rejects(run('x', { held: true, id: 'p' }), (/** @type {any} */ error) =>
            error.code === 'JD2061' && error.owner === 'older' && /another owner holds/.test(error.message));
          raw.prepare('UPDATE "_jaren_owner" SET "expires_at" = ?').run(Date.now() - 1);
          await run('x', { held: true, id: 'p' });
        }
        finally { raw.close(); }
      }
      finally { await own.close(); }
    }
    finally { cleanup(); }
  });
});

describe('work on the file while a namespace lease is live', () => {
  /** A file whose namespace 'a' a store owns, and a second file beside it.
   * @param {(files: { dbPath: string, other: string, dir: string, owner: any }) => Promise<void>} body */
  const withOwner = async (body) => {
    const { dbPath, cleanup } = tempDbPath();
    const dir = path.dirname(dbPath);
    const other = path.join(dir, 'other.db');
    await (await openStore(MODEL, { driver: nodeDriver(), path: other })).close();
    const owner = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, namespace: 'a', owner: { id: 'svc-a', leaseMs: 30_000, scope: 'namespace' } });
    try { await body({ dbPath, other, dir, owner }); }
    finally {
      await owner.close().catch(() => {});
      cleanup();
    }
  };

  it('liveLeases names the live leases, reads a lapsed one as none, and writes nothing', () => withOwner(async ({ dbPath }) => {
    const before = tablesOf(dbPath);
    const leases = await liveLeases({ driver: nodeDriver(), path: dbPath });
    assert.strictEqual(leases.length, 1);
    assert.strictEqual(leases[0].namespace, 'a');
    assert.strictEqual(leases[0].owner, 'svc-a');
    assert.ok(typeof leases[0].expiresAt === 'number' && leases[0].expiresAt > Date.now());
    assert.ok(Object.isFrozen(leases) && Object.isFrozen(leases[0]));
    // on a clock past the expiry the lease is no longer live
    assert.deepStrictEqual(await liveLeases({ driver: nodeDriver(), path: dbPath }, { runtime: { now: () => Date.now() + 3_600_000 } }), []);
    assert.deepStrictEqual(tablesOf(dbPath), before);
    await assert.rejects(liveLeases({ driver: nodeDriver(), path: dbPath }, /** @type {any} */ ({ clock: 1 })),
      (/** @type {any} */ error) => error.code === 'JD0013');
    await assert.rejects(liveLeases(/** @type {any} */ ({ driver: nodeDriver(), path: dbPath, namespace: 'a' })), TypeError);
  }));

  it('runs an online backup from any store beside a live lease', () => withOwner(async ({ dbPath, dir }) => {
    const plain = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, namespace: 'b' });
    try {
      const target = path.join(dir, 'backup.db');
      assert.strictEqual((await plain.backupTo(target)).path, target);
      assert.ok(tablesOf(target).has('a__docs'), 'the copy holds the leased namespace too');
    }
    finally { await plain.close(); }
  }));

  it('refuses transferStore of a namespace whose own lease is live, read again inside the target\'s transaction; copies beside the database lease and another namespace\'s; never refuses a scan', () => withOwner(async ({ dbPath, other, dir }) => {
    const target = { driver: nodeDriver(), path: dbPath };
    const outside = { driver: nodeDriver(), path: other };
    const GENESIS = planModelMigration(MODEL, MODEL, { dialect: sqliteDialect, id: '0000-baseline' }).migration;
    /** Namespace `namespace` of `side`, its tables created and its baseline recorded. @param {any} side @param {string} namespace @param {boolean} [seeded] */
    const ready = async (side, namespace, seeded = false) => {
      const store = await openStore(MODEL, { ...side, namespace });
      try { if (seeded) await store.collection('docs').put({ id: 'x', n: 1 }, 'x'); }
      finally { await store.close(); }
      await migrate({ ...side, namespace }, [GENESIS], { baseline: MODEL, model: MODEL, shadow: false });
    };
    await ready(outside, 'b', true);
    await ready(outside, 'c', true);
    await ready(target, 'b');
    await ready(target, 'c');
    const before = tablesOf(dbPath);
    // namespace 'a' is the lease's: a copy into it or out of it is refused, and writes nothing
    await assert.rejects(transferStore(outside, target, { model: MODEL, namespace: 'a' }),
      heldOff('a', 'svc-a', /a transfer into this database works on namespace 'a' of this file, and its own owner lease is live/));
    await assert.rejects(transferStore(target, outside, { model: MODEL, namespace: 'a' }),
      heldOff('a', 'svc-a', /a transfer out of this database/));
    assert.deepStrictEqual(tablesOf(dbPath), before);
    // a scan copies nothing: it is refused for what it reads (no history here), never for the lease
    await assert.rejects(transferStore(target, null, { model: MODEL, namespace: 'a' }),
      (/** @type {any} */ error) => error.code !== 'JD2061');
    // namespace 'b' is no lease's: it copies beside the live lease of 'a'
    await transferStore(outside, target, { model: MODEL, namespace: 'b' });
    assert.strictEqual(rowsIn(dbPath, 'b__docs'), 1);
    // a lease of 'c' taken once the copy began: the target's write transaction reads it again
    const lateLease = () => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(DEFAULT_LEASE_SQL.replace('CREATE TABLE "_jaren_owner"', 'CREATE TABLE IF NOT EXISTS "c___jaren_owner"'));
        db.prepare('INSERT OR REPLACE INTO "c___jaren_owner" VALUES (1, ?, ?, ?)').run('late', 'late-token', Date.now() + 3_600_000);
      }
      finally { db.close(); }
    };
    await assert.rejects(transferStore(outside, target, { model: MODEL, namespace: 'c', registerFunctions: lateLease }),
      heldOff('c', 'late', /a transfer into this database works on namespace 'c'/));
    assert.strictEqual(rowsIn(dbPath, 'c__docs'), 0, 'the refused copy wrote nothing');
    // the database lease holds a copy off no more than before: one out of 'b' copies beside it, and the
    // report lists the database lease's table as not carried, and the namespace's own where the file holds one
    const ownerOfB = await openStore(MODEL, { ...outside, namespace: 'b', owner: { id: 'svc-b', leaseMs: 30_000, scope: 'namespace' } });
    await ownerOfB.close();
    const third = { driver: nodeDriver(), path: path.join(dir, 'third.db') };
    await ready(third, 'b');
    const host = await openStore(MODEL, { ...outside, owner: { id: 'host', leaseMs: 30_000 } });
    // a run in 'b' that gave notice left its fence table, which a transfer leaves behind
    const fenced = new DatabaseSync(outside.path);
    try { fenced.exec('CREATE TABLE "b___jaren_fence" (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); INSERT INTO "b___jaren_fence" VALUES (1, 2, 0)'); }
    finally { fenced.close(); }
    try {
      const report = await transferStore(outside, third, { model: MODEL, namespace: 'b' });
      assert.deepStrictEqual(report.notCarried.filter((/** @type {any} */ entry) => entry.kind === 'owner'),
        [{ table: '_jaren_owner', kind: 'owner', rows: 1 }, { table: 'b___jaren_owner', kind: 'owner', rows: 0 }]);
      assert.deepStrictEqual(report.notCarried.filter((/** @type {any} */ entry) => entry.kind === 'migration-notice'),
        [{ table: '_jaren_fence', kind: 'migration-notice', rows: 1 }]);
      assert.strictEqual(rowsIn(third.path, 'b__docs'), 1);
    }
    finally { await host.close(); }
  }));

  it('moves beside the database lease and another namespace\'s, refuses while the namespace\'s own lease is live, read again inside its transaction, and never counts its empty lease table as occupying it', () => withOwner(async ({ dbPath, other, dir }) => {
    const GENESIS = planModelMigration(MODEL, MODEL, { dialect: sqliteDialect, id: '0000-baseline' }).migration;
    const source = { driver: nodeDriver(), path: other };
    const move = (/** @type {string} */ into, /** @type {string} */ namespace, /** @type {any} */ more = {}) =>
      moveIntoNamespace(source, { driver: nodeDriver(), path: into }, { namespace, migration: GENESIS, baseline: MODEL, ...more });
    /** A lease row of namespace `namespace` in `file`, written by another connection. @param {string} file @param {string} namespace @param {number} expiresAt */
    const leaseRow = (file, namespace, expiresAt) => {
      const db = new DatabaseSync(file);
      try {
        db.exec(DEFAULT_LEASE_SQL.replace('CREATE TABLE "_jaren_owner"', `CREATE TABLE IF NOT EXISTS "${namespace}___jaren_owner"`));
        db.prepare(`INSERT OR REPLACE INTO "${namespace}___jaren_owner" VALUES (1, ?, ?, ?)`).run('svc-m', 'token', expiresAt);
      }
      finally { db.close(); }
    };
    // the lease of 'a' does not hold 'm'
    await move(dbPath, 'm');
    assert.ok(tablesOf(dbPath).has('m__docs'));
    // a file whose database lease is held: the move copies beside it, as it always did
    const owned = path.join(dir, 'owned.db');
    const host = await openStore(MODEL, { driver: nodeDriver(), path: owned, owner: { id: 'host', leaseMs: 30_000 } });
    try {
      await move(owned, 'm');
      assert.ok(tablesOf(owned).has('m__docs'));
    }
    finally { await host.close(); }
    // namespace 'n' has a live lease of its own and no table else: refused JD2061 before the occupied check, writing nothing
    const leased = path.join(dir, 'leased.db');
    await (await openStore(MODEL, { driver: nodeDriver(), path: leased })).close();
    // a namespace whose owner holds its lease and its tables: the lease refuses first, JD2061 rather than JD0021
    const ownerOfP = await openStore(MODEL, { driver: nodeDriver(), path: leased, namespace: 'p',
      owner: { id: 'svc-p', leaseMs: 30_000, scope: 'namespace' } });
    try { await assert.rejects(move(leased, 'p'), heldOff('p', 'svc-p', /a move into namespace 'p'/)); }
    finally { await ownerOfP.close(); }
    leaseRow(leased, 'n', Date.now() + 3_600_000);
    const before = { tables: tablesOf(leased), files: fs.readdirSync(dir).sort() };
    await assert.rejects(move(leased, 'n'), heldOff('n', 'svc-m', /a move into namespace 'n' works on namespace 'n' of this file, and its own owner lease is live/));
    assert.deepStrictEqual({ tables: tablesOf(leased), files: fs.readdirSync(dir).sort() }, before);
    // its lease row gone, the empty lease table does not occupy the namespace
    const db = new DatabaseSync(leased);
    try { db.exec('DELETE FROM "n___jaren_owner"'); }
    finally { db.close(); }
    await move(leased, 'n');
    assert.ok(tablesOf(leased).has('n__docs') && tablesOf(leased).has('n___jaren_owner'));
    // a lease of the namespace taken after the move began: the move's own transaction holds it off
    const late = path.join(dir, 'late.db');
    await (await openStore(MODEL, { driver: nodeDriver(), path: late })).close();
    await assert.rejects(move(late, 'm', { registerFunctions: () => leaseRow(late, 'm', Date.now() + 3_600_000) }),
      heldOff('m', 'svc-m', /a move into namespace 'm'/));
    assert.ok(!tablesOf(late).has('m__docs'), 'the refused move wrote nothing into the namespace');
  }));

  it('refuses dropNamespace of a namespace whose lease is live, drops another, and drops it with its lease table once its store closed', () => withOwner(async ({ dbPath, owner }) => {
    await (await openStore(MODEL, { driver: nodeDriver(), path: dbPath, namespace: 'b' })).close();
    await assert.rejects(dropNamespace({ driver: nodeDriver(), path: dbPath }, 'a'),
      heldOff('a', 'svc-a', /namespace 'a' has a live owner.*nothing was dropped/));
    assert.ok(tablesOf(dbPath).has('a__docs'), 'nothing of namespace a was dropped');
    const dropped = await dropNamespace({ driver: nodeDriver(), path: dbPath }, 'b');
    assert.ok(dropped.dropped.includes('table:b__docs'), dropped.dropped.join(', '));
    await owner.collection('docs').put({ id: 'still', n: 1 }, 'still');
    await owner.close();
    const gone = await dropNamespace({ driver: nodeDriver(), path: dbPath }, 'a');
    assert.ok(gone.dropped.includes('table:a__docs') && gone.dropped.includes('table:a___jaren_owner'), gone.dropped.join(', '));
  }));

  it('a holder whose namespace was dropped while its lease had lapsed finds the lease lost at its next renewal', () => withOwner(async ({ dbPath }) => {
    /** @type {any[]} */ const told = [];
    // a holder whose clock runs behind: its lease reads as lapsed to every other clock, as a paused process's does
    const paused = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, namespace: 'd', runtime: { now: () => Date.now() - 10_000 },
      owner: { id: 'svc-d', leaseMs: 1000, scope: 'namespace', onLost: (/** @type {any} */ holder) => { told.push(holder); } } });
    try {
      const gone = await dropNamespace({ driver: nodeDriver(), path: dbPath }, 'd');
      assert.ok(gone.dropped.includes('table:d___jaren_owner'), gone.dropped.join(', '));
      await until(() => told.length > 0, () => 'the holder told its lease lost', []);
      assert.deepStrictEqual(told, [{ owner: null, expiresAt: null }]);
      await assert.rejects(paused.collection('docs').put({ id: 'd', n: 1 }, 'd'), (/** @type {any} */ error) =>
        error.code === 'JD2061' && error.retryable === false && error.namespace === 'd' && /namespace was dropped/.test(error.message));
    }
    finally { await paused.close(); }
  }));
});
