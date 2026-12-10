//@ts-check
/**
 * @file The migration notice (MODEL-FORMAT §5.4): a run with `notice`
 * raises the fence table's epoch, says until when it migrates, and waits two
 * of the stores' read periods before its first link. A store opened with
 * `notice` that reads the raised epoch refuses `JD2107` for good — open it
 * again — and an open while the run migrates refuses it retryably. A store
 * without `notice` is not fenced. The Node binding asks a hook before each busy retry, which
 * is where such a store reads the notice again once its last read is old.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { openStore, migrate, planMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver, adaptNodeDatabase } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const native = { skip: !!process.versions.bun };

const M0 = { $model: '0.1', collections: {
  docs: { schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] } } };
const M1 = { $model: '0.1', collections: { docs: M0.collections.docs,
  events: { schema: { type: 'object' }, key: null, identity: 'integer' } } };
const link = () => planMigration(M0, M1, { dialect: sqliteDialect, id: '0001-add-events' }).migration;

/** @param {() => any} fn */
const refusal = async (fn) => {
  try { await fn(); }
  catch (error) { const e = /** @type {any} */ (error); return { code: e.code, retryable: e.retryable, class: e.class }; }
  return null;
};

describe('the migration notice', native, () => {
  it('refuses a malformed notice by name', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      for (const notice of [{}, { everyMs: 5 }, { everyMs: 60_001 }, { everyMs: 1.5 }, { everyMs: 50, more: 1 }, null]) {
        await assert.rejects(async () => openStore(M0, { driver: nodeDriver(), path, notice }),
          { code: 'JD0009', message: /'notice' is \{ everyMs \}/ });
        await assert.rejects(async () => migrate({ driver: nodeDriver(), path }, [link()], { baseline: M0, notice }),
          { code: 'JD0013', message: /'notice' is \{ everyMs \}/ });
      }
    }
    finally { cleanup(); }
  });

  it('fences a store that heeds it while the run migrates, and for good once it ran', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      const heeds = await openStore(M0, { driver: nodeDriver(), path, notice: { everyMs: 20 } });
      const plain = await openStore(M0, { driver: nodeDriver(), path });
      await heeds.collection('docs').insert({ id: 'd0' });
      const run = migrate({ driver: nodeDriver(), path }, [link()], { baseline: M0, model: M1, shadow: false, notice: { everyMs: 500 } });
      const raw = new DatabaseSync(path);
      try {
        let row;
        for (let i = 0; i < 200 && row === undefined; i++) {
          const table = raw.prepare("SELECT name FROM sqlite_schema WHERE name = '_jaren_fence'").get();
          row = table === undefined ? undefined : raw.prepare('SELECT epoch, migrating_until FROM _jaren_fence').get();
          if (row === undefined) await delay(5);
        }
        assert.equal(row?.epoch, 1, 'the run announced epoch 1');
        // a transaction reads the notice as it begins; a call outside one
        // once its last read is a period old — and the store opened before
        // the run is fenced for good
        const later = await openStore(M0, { driver: nodeDriver(), path, notice: { everyMs: 20 } }).then(() => null, (error) => error);
        assert.deepEqual(later && { code: later.code, retryable: later.retryable, class: later.class },
          { code: 'JD2107', retryable: true, class: 'busy' }, 'an open while the run migrates waits for it');
        assert.deepEqual(await refusal(() => heeds.transaction(async (/** @type {any} */ tx) => tx.collection('docs').get('d0'))),
          { code: 'JD2107', retryable: false, class: 'error' });
        // a store that did not ask for the notice is not fenced
        assert.deepEqual(await plain.collection('docs').get('d0'), { id: 'd0' });
        assert.deepEqual((await run).applied, ['0001-add-events']);
        assert.equal(raw.prepare('SELECT migrating_until FROM _jaren_fence').get()?.migrating_until, 0, 'the run cleared its notice');
      }
      finally { raw.close(); }
      await delay(30);
      assert.deepEqual(await refusal(() => heeds.collection('docs').get('d0')), { code: 'JD2107', retryable: false, class: 'error' });
      assert.deepEqual(await refusal(() => heeds.transaction(async () => undefined)), { code: 'JD2107', retryable: false, class: 'error' });
      await heeds.close();
      await plain.close();
      const again = await openStore(M1, { driver: nodeDriver(), path, notice: { everyMs: 20 } });
      assert.deepEqual(await again.collection('docs').get('d0'), { id: 'd0' });
      // a run with nothing pending gives no notice
      assert.deepEqual((await migrate({ driver: nodeDriver(), path }, [link()], { baseline: M0, model: M1, shadow: false,
        notice: { everyMs: 500 } })).applied, []);
      await delay(30);
      assert.deepEqual(await again.transaction(async (/** @type {any} */ tx) => tx.collection('docs').get('d0')), { id: 'd0' });
      await again.close();
    }
    finally { cleanup(); }
  });

  it('clears its notice when the run fails after giving it, and the epoch stays raised', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      const store = await openStore(M0, { driver: nodeDriver(), path });
      await store.collection('docs').insert({ id: 'd0' });
      await store.close();
      const cancel = new AbortController();
      const run = migrate({ driver: nodeDriver(), path }, [link()], { baseline: M0, model: M1, shadow: false,
        notice: { everyMs: 100 }, signal: cancel.signal }).then(() => null, (error) => error);
      const raw = new DatabaseSync(path);
      try {
        let row;
        for (let i = 0; i < 200 && row === undefined; i++) {
          const table = raw.prepare("SELECT name FROM sqlite_schema WHERE name = '_jaren_fence'").get();
          row = table === undefined ? undefined : raw.prepare('SELECT epoch, migrating_until FROM _jaren_fence').get();
          if (row === undefined) await delay(5);
        }
        assert.equal(row?.epoch, 1, 'the run announced epoch 1');
        // cancelled while it waits out the notice: its first link refuses
        cancel.abort();
        const error = await run;
        assert.equal(error?.code, 'JD2080', 'the run refuses its next step once cancelled');
        assert.deepEqual({ ...raw.prepare('SELECT epoch, migrating_until FROM _jaren_fence').get() }, { epoch: 1, migrating_until: 0 },
          'the failed run cleared its notice and left the epoch raised');
        assert.equal(raw.prepare("SELECT name FROM sqlite_schema WHERE name = 'events'").get(), undefined, 'no link ran');
      }
      finally { raw.close(); }
    }
    finally { cleanup(); }
  });

  it('admits a call within a period of its last read without reading again', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      const store = await openStore(M0, { driver: nodeDriver(), path, notice: { everyMs: 60_000 } });
      await store.collection('docs').insert({ id: 'd0' });
      // a notice written behind the store's back is read only once the period passed
      const raw = new DatabaseSync(path);
      raw.exec('CREATE TABLE _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER)');
      raw.exec(`INSERT INTO _jaren_fence VALUES (1, 1, ${Date.now() + 60_000})`);
      raw.close();
      assert.deepEqual(await store.collection('docs').get('d0'), { id: 'd0' });
      assert.deepEqual(await refusal(() => store.transaction(async () => undefined)), { code: 'JD2107', retryable: false, class: 'error' });
      await store.close();
    }
    finally { cleanup(); }
  });
});

/**
 * A store that heeds the notice over a fresh file, and a plain connection
 * that commits beside it.
 * @param {() => any} driver
 * @param {(world: { store: any, other: DatabaseSync }) => Promise<void>} body
 */
async function heedingBeside(driver, body) {
  const { dbPath: path, cleanup } = tempDbPath();
  const store = await openStore(M0, { driver: driver(), path, notice: { everyMs: 60_000 } });
  const other = new DatabaseSync(path);
  other.exec('PRAGMA busy_timeout = 0; CREATE TABLE beside (n INTEGER)');
  try { await body({ store, other }); }
  finally {
    other.close();
    await store.close().catch(() => undefined);
    cleanup();
  }
}
/** Raise the epoch behind the store's back, as a run that gave notice and migrated did. @param {DatabaseSync} other */
const raised = (other) => other.exec('CREATE TABLE IF NOT EXISTS _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); '
  + 'INSERT OR REPLACE INTO _jaren_fence VALUES (1, 1, 0)');
const movedForGood = (/** @type {any} */ error) => error.code === 'JD2107' && error.retryable === false;
/** @param {DatabaseSync} other @param {string} id */
const stored = (other, id) => /** @type {any} */ (other.prepare('SELECT count(*) AS n FROM docs WHERE "key" = ?').get(id)).n;
const HOSTS = /** @type {const} */ ([['node', () => nodeDriver()], ['worker', () => nodeWorkerDriver()]]);

describe('a deferred SQLite transaction of a store that heeds the notice reads it once its first statement ran', native, () => {
  for (const [host, driver] of HOSTS) {
    it(`writes after another connection committed before its first write (${host})`, () => heedingBeside(driver, async ({ store, other }) => {
      await store.transaction(async (/** @type {any} */ tx) => {
        other.exec('INSERT INTO beside VALUES (1)');
        await tx.collection('docs').insert({ id: 'after-commit' });
      });
      assert.equal(stored(other, 'after-commit'), 1);
    }));

    it(`refuses for good a first write that finds the epoch raised, caught or not, and writes nothing (${host})`, () => heedingBeside(driver, async ({ store, other }) => {
      let reached = false;
      await assert.rejects(store.transaction(async (/** @type {any} */ tx) => {
        raised(other);
        await tx.collection('docs').insert({ id: 'inside' }).catch(() => undefined);
        reached = true;
      }), movedForGood);
      assert.equal(reached, true, 'the body caught the refusal and ended');
      assert.equal(stored(other, 'inside'), 0);
      await assert.rejects(store.collection('docs').get('inside'), movedForGood);
      // fenced for good: a later transaction refuses before its body runs
      let ran = false;
      await assert.rejects(store.transaction(async () => { ran = true; }), movedForGood);
      assert.equal(ran, false);
    }));
  }

  for (const [host, driver] of HOSTS) {
    for (const warm of [true, false]) {
      it(`answers a first statement that failed under a migrated table with the notice's refusal (${host}, ${warm ? 'prepared before' : 'prepared there'})`, () => heedingBeside(driver, async ({ store, other }) => {
        if (warm) assert.equal(await store.collection('docs').get('none'), undefined);
        await assert.rejects(store.transaction(async (/** @type {any} */ tx) => {
          raised(other);
          other.exec('ALTER TABLE docs RENAME TO docs_before');
          await tx.collection('docs').get('none');
        }), movedForGood);
      }));

      it(`answers a first statement that failed with nothing migrated with its own failure (${host}, ${warm ? 'prepared before' : 'prepared there'})`, () => heedingBeside(driver, async ({ store, other }) => {
        if (warm) assert.equal(await store.collection('docs').get('none'), undefined);
        await assert.rejects(store.transaction(async (/** @type {any} */ tx) => {
          other.exec('ALTER TABLE docs RENAME TO docs_before');
          await tx.collection('docs').get('none');
        }), (/** @type {any} */ error) => !movedForGood(error) && /no such table/.test(String(error?.message)));
      }));
    }
  }

  it('takes no write lock with a first read, and a body that ran no statement reads the notice at its end', () => heedingBeside(() => nodeDriver(), async ({ store, other }) => {
    await store.transaction(async (/** @type {any} */ tx) => {
      assert.equal(await tx.collection('docs').get('none'), undefined);
      other.exec('BEGIN IMMEDIATE; INSERT INTO beside VALUES (1); COMMIT');
    });
    await assert.rejects(store.transaction(async () => { raised(other); }), movedForGood);
  }));

  it('on the synchronous surface: writes after another connection\'s commit, and refuses once the epoch was raised', () => heedingBeside(() => nodeDriver(), async ({ store, other }) => {
    store.sync.transaction((/** @type {any} */ tx) => {
      other.exec('INSERT INTO beside VALUES (1)');
      tx.sync.collection('docs').insert({ id: 'sync-after-commit' });
    });
    assert.equal(stored(other, 'sync-after-commit'), 1);
    assert.throws(() => store.sync.transaction((/** @type {any} */ tx) => {
      raised(other);
      tx.sync.collection('docs').insert({ id: 'sync-inside' });
    }), movedForGood);
    assert.equal(stored(other, 'sync-inside'), 0);
  }));

  it('waits out a held write lock at its first write without reading the notice before it, and writes', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    const setup = new DatabaseSync(path);
    setup.exec('CREATE TABLE _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); INSERT INTO _jaren_fence VALUES (1, 0, 0)');
    setup.close();
    // on a word, holds the write lock for 300 ms and commits a write of its own
    const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', '--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('CREATE TABLE IF NOT EXISTS beside (n INTEGER)');
      process.stdout.write('ready\\n');
      process.stdin.once('data', () => {
        db.exec('BEGIN IMMEDIATE; INSERT INTO beside VALUES (1)');
        process.stdout.write('held\\n');
        setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, 300);
      });`, path], { stdio: ['pipe', 'pipe', 'inherit'] });
    let said = '';
    child.stdout.on('data', (chunk) => { said += chunk; });
    const exited = new Promise((resolve) => child.on('close', resolve));
    const heard = async (/** @type {string} */ word) => { while (!said.includes(word)) await delay(2); };
    try {
      await heard('ready');
      const store = await openStore(M0, { driver: nodeDriver(), path, busyTimeout: 5000, notice: { everyMs: 20 } });
      try {
        // the last read of the notice is older than a period: a busy retry would read it again
        await delay(50);
        child.stdin.write('go\n');
        await heard('held');
        await store.transaction(async (/** @type {any} */ tx) => { await tx.collection('docs').insert({ id: 'after-wait' }); });
      }
      finally { await store.close(); }
      await exited;
      const raw = new DatabaseSync(path);
      try { assert.equal(/** @type {any} */ (raw.prepare('SELECT count(*) AS n FROM docs').get()).n, 1); }
      finally { raw.close(); }
    }
    finally {
      if (child.exitCode === null) child.kill();
      cleanup();
    }
  });

  it('checks the lease it holds as it begins only: a transaction begun under the lease commits past its expiry', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    const clock = { offset: 0 };
    const store = await openStore(M0, { driver: nodeDriver(), path, notice: { everyMs: 60_000 },
      owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + clock.offset } });
    try {
      await store.transaction(async (/** @type {any} */ tx) => {
        clock.offset = 5000;
        await tx.collection('docs').insert({ id: 'past-expiry' });
      });
      clock.offset = 0;
      assert.deepEqual(await store.collection('docs').get('past-expiry'), { id: 'past-expiry' });
    }
    finally { clock.offset = 0; await store.close(); cleanup(); }
  });

  it('reads it as an immediate transaction begins, as before', () => heedingBeside(() => nodeDriver(), async ({ store, other }) => {
    raised(other);
    let ran = false;
    await assert.rejects(store.transaction(async () => { ran = true; }, { mode: 'immediate' }), movedForGood);
    assert.equal(ran, false);
  }));
});

describe('a store that heeds the notice reads it again while a busy wait outlasts its period', native, () => {
  it('refuses JD2107 once the epoch rose during the wait, before the holder lets go, and writes nothing', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    const setup = new DatabaseSync(path);
    setup.exec('CREATE TABLE _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER)');
    setup.exec('INSERT INTO _jaren_fence VALUES (1, 0, 0)');
    setup.close();
    // on a word, announces a run (the epoch raised) and then holds the write lock for a second
    const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', '--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      process.stdout.write('ready\\n');
      process.stdin.once('data', () => {
        db.exec('UPDATE _jaren_fence SET epoch = epoch + 1, migrating_until = ' + (Date.now() + 60000));
        db.exec('BEGIN IMMEDIATE');
        process.stdout.write('held\\n');
        setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, 1000);
      });`, path], { stdio: ['pipe', 'pipe', 'inherit'] });
    let said = '';
    child.stdout.on('data', (chunk) => { said += chunk; });
    const exited = new Promise((resolve) => child.on('close', resolve));
    const heard = async (/** @type {string} */ word) => { while (!said.includes(word)) await delay(2); };
    try {
      await heard('ready');
      const store = await openStore(M0, { driver: nodeDriver(), path, busyTimeout: 5000, notice: { everyMs: 200 } });
      try {
        child.stdin.write('go\n');
        await heard('held');
        const started = Date.now();
        // admitted on the open's read, a period not yet old: it meets the held lock and retries
        assert.deepEqual(await refusal(() => store.collection('docs').insert({ id: 'late' })),
          { code: 'JD2107', retryable: false, class: 'error' });
        const waited = Date.now() - started;
        assert.ok(waited < 900, `refused after ${waited} ms, before the holder let go`);
      }
      finally { await store.close(); }
      await exited;
      const raw = new DatabaseSync(path);
      try { assert.equal(/** @type {any} */ (raw.prepare('SELECT count(*) AS n FROM docs').get()).n, 0, 'nothing was written'); }
      finally { raw.close(); }
    }
    finally {
      if (child.exitCode === null) child.kill();
      cleanup();
    }
  });
});

describe('the Node binding asks before each busy retry', native, () => {
  it('runs the hook between retries, and its refusal ends the wait', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    const holder = new DatabaseSync(path);
    try {
      holder.exec('CREATE TABLE t (v INTEGER)');
      let asked = 0;
      const connection = await adaptNodeDatabase(new DatabaseSync(path), { busyWait: 5000, beforeBusyRetry: () => {
        asked++;
        if (asked === 3) holder.exec('COMMIT');
      } });
      holder.exec('BEGIN IMMEDIATE');
      connection.prepare('INSERT INTO t VALUES (1)').run([]);
      assert.equal(asked, 3, 'asked before each retry until the holder committed');

      holder.exec('BEGIN IMMEDIATE');
      const refused = Object.assign(new Error('refused'), { code: 'X' });
      const another = await adaptNodeDatabase(new DatabaseSync(path), { busyWait: 5000, beforeBusyRetry: () => { throw refused; } });
      assert.throws(() => another.prepare('INSERT INTO t VALUES (2)').run([]), (error) => error === refused);
      holder.exec('COMMIT');
      another.close();
      connection.close();
    }
    finally { holder.close(); cleanup(); }
  });
});

const url = process.env.JAREN_PG_URL;
describe('PostgreSQL: a link of a run that gives notice waits for the transactions that heed it', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  const schema = `jaren_notice_${process.pid}`;
  /** @type {any[]} */ const pools = [];
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
  });
  after(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => {});
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  });
  const target = () => {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(pool);
    return { driver: postgresDriver(pool, { schema }) };
  };

  it('holds the link until the open transaction ends, and the store is fenced after it', async () => {
    const pgLink = planMigration(M0, M1, { dialect: postgresDialect(), id: '0001-add-events' }).migration;
    const heeds = await openStore(M0, { ...target(), notice: { everyMs: 10 } });
    try {
      await heeds.collection('docs').insert({ id: 'd0' });
      /** @type {() => void} */ let release = () => {};
      const held = new Promise((resolve) => { release = () => resolve(undefined); });
      /** @type {() => void} */ let begun = () => {};
      const open = new Promise((resolve) => { begun = () => resolve(undefined); });
      const transaction = heeds.transaction(async (/** @type {any} */ tx) => {
        const row = await tx.collection('docs').get('d0');
        begun();
        await held;
        return row;
      });
      await open;
      let ran = false;
      const run = migrate(target(), [pgLink], { baseline: M0, model: M1, shadow: false, notice: { everyMs: 10 } })
        .then((result) => { ran = true; return result; });
      try {
        await delay(400);
        const { rows } = await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname = $1 AND tablename = 'events'`, [schema]);
        assert.equal(ran, false, 'the link waits for the transaction that holds the notice lock shared');
        assert.equal(rows[0].n, 0, 'no link ran while the transaction was open');
      }
      // a failed check still ends the transaction, so the file does not wait on it
      finally { release(); }
      assert.deepEqual(await transaction, { id: 'd0' });
      assert.deepEqual((await run).applied, ['0001-add-events']);
      assert.deepEqual(await refusal(() => heeds.collection('docs').get('d0')), { code: 'JD2107', retryable: false, class: 'error' });
      // a store opened after the run reads the notice, now in its table, as its transactions begin
      const again = await openStore(M1, { ...target(), notice: { everyMs: 10 } });
      try { assert.deepEqual(await again.transaction(async (/** @type {any} */ tx) => tx.collection('docs').get('d0')), { id: 'd0' }); }
      finally { await again.close(); }
    }
    // a failed check still closes the store, so its pool can end
    finally { await heeds.close().catch(() => {}); }
  });
});
