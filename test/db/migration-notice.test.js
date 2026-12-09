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
