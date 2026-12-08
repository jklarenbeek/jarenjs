//@ts-check
/**
 * @file A migration run that joins the lease its caller already holds
 * (`migrate(target, migrations, { owner: { held: true, id, check? } })`,
 * HOSTS.md). A host holds one SQLite file under one lease store for its
 * whole run and walks its chains with held runs, its own steps between links
 * going through held stores: every run is admitted, and an owner that asks
 * meanwhile is refused. A run follows the lease store of its id on its file
 * in this thread: a link refuses `JD2061` for good once that store closed or
 * another id took the lease, rolling back whole while the links before it
 * stand, and each link extends the lease by the store's own length and clock,
 * so a link longer than the lease keeps it. A run fenced by nothing refuses
 * `JD0013` before it opens anything. On PostgreSQL, `check: 'lease'` reads
 * the schema's owner lock before each link.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const col = (/** @type {any} */ props = {}) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, ...props } }, key: '/id' });
const V1 = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }) } };
const V2 = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }), tags: col() } };
const V3 = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }), tags: col(), notes: col() } };
/** The host's own model, under its own namespace beside the product's tables. */
const SUITE = { $model: '0.1', collections: { identities: col() } };
/** The chain V1 → V2 → V3 for `dialect`, each link ending with a host step. @param {any} dialect */
const chainFor = (dialect) => [
  planModelMigration(V1, V2, { dialect, id: '0001-tags' }).migration,
  planModelMigration(V2, V3, { dialect, id: '0002-notes' }).migration,
].map((migration, at) => {
  migration.steps = [...migration.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft)),
    { kind: 'host', run: at === 0 ? 'first' : 'second', version: '1' }];
  return migration;
});
/** Hosts for both links, each running `during` if given. @param {{ first?: () => void, second?: () => void }} [during] */
const hostsFor = (during = {}) => ({ first: { version: '1', run() { during.first?.(); } },
  second: { version: '1', run() { during.second?.(); } } });
const HELD = /** @type {const} */ ({ held: true, id: 'A' });
/** @param {string} code @param {boolean} [retryable] */
const coded = (code, retryable = undefined) => (/** @type {any} */ error) => error.code === code
  && (retryable === undefined || error.retryable === retryable);
/** The lease row as another connection reads it. @param {string} path */
const leaseRow = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("SELECT name FROM sqlite_schema WHERE name = '_jaren_owner'").get() === undefined) return undefined;
    const row = db.prepare('SELECT "owner", "expires_at" AS "expiresAt" FROM "_jaren_owner" WHERE "slot" = 1').get();
    return row === undefined ? undefined : { owner: row.owner, expiresAt: Number(row.expiresAt) };
  }
  finally { db.close(); }
};

describe('migrate() with a held owner on SQLite', () => {
  const documents = chainFor(sqliteDialect);
  /** A file whose product tables are at V1, and the target over it. @param {(path: string, target: any) => Promise<void>} body */
  const onFile = async (body) => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      await (await openStore(V1, { driver: nodeDriver(), path: dbPath })).close();
      await body(dbPath, { driver: nodeDriver(), path: dbPath });
    }
    finally { cleanup(); }
  };
  /** The host's lease store of 'A'. @param {string} path @param {any} [more] */
  const leaseStore = (path, more = {}) => openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite',
    owner: { id: 'A', leaseMs: 60_000 }, ...more });

  it('walks a chain under the host\'s one lease: held run, a held store at the link\'s model, held run; an owner that asks between runs is refused', () => onFile(async (path, target) => {
    const lease = await leaseStore(path);
    try {
      assert.deepEqual((await migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: HELD,
        hosts: hostsFor() })).applied, ['0001-tags']);
      // the host's own step between links, through a held store at the link's model
      const step = await openStore(V2, { driver: nodeDriver(), path, owner: HELD });
      await step.collection('tags').insert({ id: 'between' });
      await step.close();
      // another owner asking between the runs is refused at its open, before it reads anything
      await assert.rejects(openStore(V2, { driver: nodeDriver(), path, owner: { id: 'B' } }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === 'A' && error.retryable === true);
      /** @type {any[]} */
      const seen = [];
      assert.deepEqual((await migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD,
        hosts: hostsFor({ second: () => { seen.push(leaseRow(path)?.owner); } }) })).applied, ['0002-notes']);
      assert.deepEqual(seen, ['A'], 'the link ran under the host\'s lease');
      // an atomic held run is admitted too, and nothing is left to apply
      assert.deepEqual((await migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, atomic: true,
        hosts: hostsFor() })).applied, []);
      // the runs took and released nothing: the lease store holds the file and keeps running
      assert.equal(leaseRow(path)?.owner, 'A');
      await lease.collection('identities').insert({ id: 'after' });
      assert.equal((await lease.collection('identities').get('after'))?.id, 'after');
    }
    finally { await lease.close(); }
    assert.equal(leaseRow(path), undefined, 'the lease store released its lease at close');
  }));

  it('refuses a link for good once the lease store it follows closed; the link rolls back and the one before it stands', () => onFile(async (path, target) => {
    // the lease store runs its SQL in a worker: its close, begun inside the
    // link, deletes its row once the link let the write lock go, never
    // waiting on this thread for the lock this thread holds
    const lease = await leaseStore(path, { driver: nodeWorkerDriver() });
    /** @type {any} */
    let closing = null;
    await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD,
      hosts: hostsFor({ second: () => { closing = lease.close(); } }) }),
    (/** @type {any} */ error) => coded('JD2061', false)(error) && /closed/.test(error.message));
    await closing;
    assert.equal(leaseRow(path), undefined, 'the lease store released its lease');
    assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, ['0001-tags']);
    // with no lease store left to follow, a held run is fenced by nothing; checking the lease, it finds none
    await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, hosts: hostsFor() }),
      (/** @type {any} */ error) => error.code === 'JD0013' && /fenced by nothing/.test(error.message));
    await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { ...HELD, check: 'lease' },
      hosts: hostsFor() }), coded('JD2061', true));
    assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, ['0001-tags']);
  }));

  it('refuses the next run for good once another owner took the lease, and the run runs nothing', () => onFile(async (path, target) => {
    const clock = { offset: 0 };
    const lease = await leaseStore(path, { owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + clock.offset } });
    try {
      // the host froze past its lease, and B, whose clock is an hour ahead, took it and went on running
      clock.offset = 5000;
      const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
        runtime: { now: () => Date.now() + 3_600_000 } });
      try {
        await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, hosts: hostsFor() }),
          (/** @type {any} */ error) => coded('JD2061', false)(error) && error.owner === 'B' && Number.isFinite(error.expiresAt));
        assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, [], 'the run ran nothing');
      }
      finally { await other.close(); }
    }
    finally { await lease.close(); }
  }));

  for (const [how, sql, refused] of /** @type {[string, string, (error: any) => boolean][]} */ ([
    ['took the lease', 'UPDATE "_jaren_owner" SET "owner" = \'B\', "holder" = \'b-token\', "expires_at" = ? WHERE "slot" = 1',
      (error) => coded('JD2061', false)(error) && error.owner === 'B' && /took/.test(error.message)],
    // B took it and went: no row names anyone, and the lease store does not know yet
    ['took the lease and released it', 'DELETE FROM "_jaren_owner" WHERE "slot" = 1 AND "expires_at" < ?',
      (error) => coded('JD2061', true)(error) && error.owner === null && /no lease of 'A'/.test(error.message)],
  ])) it(`refuses the link after another owner ${how} between links; that link rolls back whole and the one before it stands`, () => onFile(async (path, target) => {
    const lease = await leaseStore(path);
    try {
      // B acts the moment the first link commits, as an owner whose clock
      // passed A's expiry would: the run's clock is the hook between links
      let armed = false;
      const takeOver = () => {
        const db = new DatabaseSync(path);
        try {
          db.exec('PRAGMA busy_timeout = 0');
          db.prepare(sql).run(Date.now() + 3_600_000);
          armed = false;
        }
        catch (error) {
          // the link still holds the write lock: B waits for its commit
          if (!/locked|busy/i.test(String(/** @type {any} */ (error)?.message))) throw error;
        }
        finally { db.close(); }
      };
      const runtime = { now: () => { if (armed) takeOver(); return Date.now(); } };
      await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, runtime,
        deadline: Date.now() + 600_000, hosts: hostsFor({ first: () => { armed = true; } }) }), refused);
      assert.equal(armed, false, 'B acted between the links');
      const status = /** @type {any} */ (await migrationStatus(target, documents, { model: V3 }));
      assert.deepEqual(status.applied, ['0001-tags']);
    }
    finally { await lease.close(); }
  }));

  it('refuses the next run, retryable, when the lease it follows names no one: another owner took it and went', () => onFile(async (path, target) => {
    const clock = { offset: 0 };
    const lease = await leaseStore(path, { owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + clock.offset } });
    try {
      clock.offset = 5000;
      await (await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
        runtime: { now: () => Date.now() + 3_600_000 } })).close();
      await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, hosts: hostsFor() }),
        (/** @type {any} */ error) => coded('JD2061', true)(error) && error.owner === null && error.expiresAt === null);
      assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, []);
    }
    finally { await lease.close(); }
  }));

  it('extends the lease by the lease store\'s own length and clock, so a link longer than the lease keeps it', () => onFile(async (path, target) => {
    // the lease store's clock is fixed and moved by hand; the run's is the real one, far from it
    const clock = { at: 1_000_000 };
    const lease = await leaseStore(path, { owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => clock.at } });
    try {
      /** @type {number[]} */
      const during = [];
      await migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: HELD,
        // the link runs a minute by the lease's clock, sixty times its lease
        hosts: hostsFor({ first: () => { clock.at += 60_000; during.push(/** @type {any} */ (leaseRow(path)).expiresAt); } }) });
      assert.deepEqual(during, [1_001_000], 'the first extension, by the lease store\'s clock at the link\'s start');
      assert.equal(leaseRow(path)?.expiresAt, 1_061_000, 'extended to the lease\'s clock at the link\'s end plus its length');
      // an owner on the lease's clock finds the lease live, though the link outlasted it
      await assert.rejects(openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
        runtime: { now: () => clock.at } }),
      (/** @type {any} */ error) => coded('JD2061', true)(error) && error.owner === 'A' && error.expiresAt === 1_061_000);
      // and the lease store still holds it: its next call renews and runs
      await lease.collection('identities').insert({ id: 'kept' });
    }
    finally { await lease.close(); }
    assert.equal(leaseRow(path), undefined);
  }));

  it('extends by the default lease on the run\'s clock where the lease store it follows names neither (an older copy\'s entry)', () => onFile(async (path, target) => {
    const lease = await leaseStore(path, { owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => 1_000_000 } });
    try {
      const registry = /** @type {Map<string, any>} */ (/** @type {any} */ (globalThis)[Symbol.for('@jarenjs/db thread leases 1')]);
      const entries = [...registry.values()];
      assert.equal(entries.length, 1);
      for (const entry of entries) { delete entry.leaseMs; delete entry.now; }
      const before = Date.now();
      await migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: HELD, hosts: hostsFor() });
      assert.ok(/** @type {any} */ (leaseRow(path)).expiresAt >= before + 30_000);
    }
    finally { await lease.close(); }
  }));

  it('with check: \'lease\', follows a lease held in another thread or process by its row', () => onFile(async (path, target) => {
    const write = (/** @type {string} */ owner, /** @type {number} */ expiresAt) => {
      const db = new DatabaseSync(path);
      try {
        db.exec('CREATE TABLE IF NOT EXISTS "_jaren_owner" ("slot" INTEGER PRIMARY KEY CHECK ("slot" = 1), "owner" TEXT NOT NULL, "holder" TEXT NOT NULL, "expires_at" INTEGER NOT NULL)');
        db.prepare('INSERT OR REPLACE INTO "_jaren_owner" VALUES (1, ?, ?, ?)').run(owner, 'elsewhere', expiresAt);
      }
      finally { db.close(); }
    };
    const CHECKED = { ...HELD, check: /** @type {const} */ ('lease') };
    const run = () => migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: CHECKED, hosts: hostsFor() });
    await assert.rejects(run(), coded('JD2061', true), 'no lease row');
    write('B', Date.now() + 60_000);
    await assert.rejects(run(), (/** @type {any} */ error) => coded('JD2061', true)(error) && error.owner === 'B');
    write('A', Date.now() - 1000);
    await assert.rejects(run(), (/** @type {any} */ error) => coded('JD2061', true)(error) && /lapsed/.test(error.message));
    const before = Date.now();
    write('A', before + 5000);
    assert.deepEqual((await run()).applied, ['0001-tags']);
    assert.ok(/** @type {any} */ (leaseRow(path)).expiresAt >= before + 30_000, 'extended by the default lease from the run\'s clock');
  }));

  it('pauses the lease store\'s own renewal while a link holds the write lock, so a link that waits in this thread does not stall it', () => onFile(async (path) => {
    // a lease of one second renews every third of it: the link's step waits
    // past two renewals, each of which would wait on the link's write lock
    // in this one thread until the busy timeout ran out
    const lease = await leaseStore(path, { owner: { id: 'A', leaseMs: 1000 } });
    try {
      const wait = () => new Promise((resolve) => { setTimeout(resolve, 900); });
      const started = performance.now();
      // an asynchronous run, whose host step waits, beside a lease store on the synchronous driver
      const run = await migrate({ driver: nodeWorkerDriver(), path }, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: HELD,
        hosts: { first: { version: '1', run: wait }, second: { version: '1', run() {} } } });
      const took = performance.now() - started;
      assert.deepEqual(run.applied, ['0001-tags']);
      assert.ok(took < 2500, `the link took ${Math.round(took)} ms: a renewal waited on its write lock`);
      // the lease store renews again once the link committed, and still holds the file
      await new Promise((resolve) => { setTimeout(resolve, 700); });
      assert.equal(leaseRow(path)?.owner, 'A');
      await lease.collection('identities').insert({ id: 'after' });
    }
    finally { await lease.close(); }
  }));

  it('a lease store on a model of one of the file\'s collections opens on a file holding more, writes nothing but its lease, and keeps and releases the lease while held runs create and drop tables', () => onFile(async (path, target) => {
    /** The file's objects, by name, as another connection reads them. */
    const objects = () => {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return db.prepare('SELECT "type", "name", "sql" FROM sqlite_schema ORDER BY "name"').all().map((row) => `${row.type}:${row.name}:${row.sql}`); }
      finally { db.close(); }
    };
    // the file holds more than the lease store's model: another table beside the product's own
    const other = new DatabaseSync(path);
    other.exec('CREATE TABLE "elsewhere" ("id" INTEGER PRIMARY KEY, "note" TEXT); INSERT INTO "elsewhere" VALUES (1, \'kept\')');
    other.close();
    const before = objects();
    // the lease store declares only one of the file's collections, as a host's model of its own part does
    const lease = await openStore({ $model: '0.1', collections: { items: V1.collections.items } }, { driver: nodeDriver(), path,
      owner: { id: 'A', leaseMs: 1000 } });
    try {
      const added = objects().filter((object) => !before.includes(object));
      assert.deepEqual(added.map((object) => object.split(':').slice(0, 2).join(':')), ['table:_jaren_owner'],
        'the open wrote nothing but its lease');
      assert.deepEqual(before.filter((object) => !objects().includes(object)), [], 'the open dropped or changed nothing');
      // held runs create a table, then another, then drop one, while the lease store holds the file;
      // between them the lease store renews on its own timer, a link extending it while it runs
      const down = planModelMigration(V3, V2, { dialect: sqliteDialect, id: '0003-drop-notes' }).migration;
      down.steps = down.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft));
      await migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: HELD, hosts: hostsFor() });
      await new Promise((resolve) => { setTimeout(resolve, 1200); });
      await migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, hosts: hostsFor() });
      await new Promise((resolve) => { setTimeout(resolve, 1200); });
      await migrate(target, [...documents, down], { baseline: V1, model: V2, shadow: false, owner: HELD, hosts: hostsFor() });
      const names = objects().map((object) => object.split(':')[1]);
      assert.ok(names.includes('tags') && !names.includes('notes') && names.includes('elsewhere'), names.join(', '));
      await new Promise((resolve) => { setTimeout(resolve, 1200); });
      const row = leaseRow(path);
      assert.equal(row?.owner, 'A');
      assert.ok(/** @type {any} */ (row).expiresAt > Date.now(), 'the lease store kept renewing after the links');
      await lease.collection('items').insert({ id: 'after', n: 1 });
    }
    finally { await lease.close(); }
    assert.equal(leaseRow(path), undefined, 'the lease store released its lease at close');
  }));

  it('refuses a held owner it cannot fence or read, before it opens anything', () => onFile(async (path, target) => {
    const refused = (/** @type {any} */ owner, /** @type {RegExp} */ said) => assert.rejects(
      migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner, hosts: hostsFor() }),
      (/** @type {any} */ error) => error.code === 'JD0013' && said.test(error.message));
    await refused({ ...HELD }, /fenced by nothing/);
    // refused before the run opened a connection
    let opened = 0;
    const base = nodeDriver();
    const counting = Object.assign(Object.create(Object.getPrototypeOf(base)), base,
      { open: (/** @type {any[]} */ ...args) => { opened += 1; return base.open(...args); } });
    await assert.rejects(migrate({ driver: counting, path }, documents, { baseline: V1, model: V3, shadow: false, owner: HELD,
      hosts: hostsFor() }), coded('JD0013'));
    assert.equal(opened, 0);
    const lease = await leaseStore(path);
    try {
      await refused({ ...HELD, leaseMs: 1000 }, /held takes no leaseMs/);
      await refused({ held: false, id: 'A' }, /held is true/);
      await refused({ id: 'A', check: 'lease' }, /check is a held run's/);
      await refused({ ...HELD, check: 'always' }, /check is 'lease'/);
      await refused({ ...HELD, onLost: () => null }, /onLost/);
      // a lease store of the id on another file fences nothing here
      const { dbPath: elsewhere, cleanup } = tempDbPath();
      try {
        await (await openStore(V1, { driver: nodeDriver(), path: elsewhere })).close();
        await assert.rejects(migrate({ driver: nodeDriver(), path: elsewhere }, documents, { baseline: V1, model: V3, shadow: false,
          owner: HELD, hosts: hostsFor() }), (/** @type {any} */ error) => error.code === 'JD0013' && /fenced by nothing/.test(error.message));
      }
      finally { cleanup(); }
      const connection = await nodeDriver().open(path, {});
      try {
        assert.throws(() => migrate({ connection }, documents, { baseline: V1, model: V3, shadow: false, owner: /** @type {any} */ (HELD) }),
          (/** @type {any} */ error) => error.code === 'JD0013' && /borrowed connection/.test(error.message));
      }
      finally { await connection.close(); }
      assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, []);
    }
    finally { await lease.close(); }
  }));
});

const url = process.env.JAREN_PG_URL;
describe('migrate() with a held owner on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  const schema = `jaren_migrate_held_${process.pid}`;
  const documents = chainFor(postgresDialect({ searchPath: schema }));
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; CREATE SCHEMA "${schema}"`);
  });
  after(async () => {
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.end();
  });

  it('with check: \'lease\', runs while a store holds the schema\'s owner lock and refuses once it closed; without check it is refused', async () => {
    const pools = [new pg.Pool({ connectionString: url, max: 3 }), new pg.Pool({ connectionString: url, max: 3 })];
    try {
      const target = { driver: postgresDriver(pools[0], { schema }) };
      await (await openStore(V1, target)).close();
      const CHECKED = { ...HELD, check: /** @type {const} */ ('lease') };
      const lease = await openStore(V1, { driver: postgresDriver(pools[1], { schema }), owner: { id: 'A' } });
      try {
        await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: HELD, hosts: hostsFor() }),
          (/** @type {any} */ error) => error.code === 'JD0013' && /fenced by nothing/.test(error.message));
        assert.deepEqual((await migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: CHECKED,
          hosts: hostsFor() })).applied, ['0001-tags']);
      }
      finally { await lease.close(); }
      await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: CHECKED, hosts: hostsFor() }),
        coded('JD2061', true));
      assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, ['0001-tags']);
      // the lock read again at the link's end: its store closed during the link, which rolls back whole
      const again = await openStore(V2, { driver: postgresDriver(pools[1], { schema }), owner: { id: 'A' } });
      await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: CHECKED,
        hosts: { first: { version: '1', run() {} }, second: { version: '1', async run() { await again.close(); } } } }),
      (/** @type {any} */ error) => coded('JD2061', true)(error) && /no session holds the owner lock/.test(error.message));
      assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, ['0001-tags']);
    }
    finally { for (const pool of pools) await pool.end(); }
  });

  it('refuses a held run without check though a SQLite lease store of its id is open in this thread', async () => {
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    const { dbPath, cleanup } = tempDbPath();
    try {
      const lease = await openStore(SUITE, { driver: nodeDriver(), path: dbPath, owner: { id: 'A' } });
      try {
        await assert.rejects(migrate({ driver: postgresDriver(pool, { schema }) }, documents, { baseline: V1, model: V3, shadow: false,
          owner: HELD, hosts: hostsFor() }),
        (/** @type {any} */ error) => error.code === 'JD0013' && /PostgreSQL owner holds a session lock/.test(error.message));
      }
      finally { await lease.close(); }
    }
    finally {
      await pool.end();
      cleanup();
    }
  });
});
