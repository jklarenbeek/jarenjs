//@ts-check
/**
 * @file A migration run that takes the owner lease (`migrate(target,
 * migrations, { owner })`, MODEL-FORMAT §5.1). Without it a run goes ahead,
 * one that finds nothing to do as well, while another process's store owns
 * the database. With it the run refuses (`JD2061`) and runs nothing
 * while another owner holds the lease, holds the lease itself for the run —
 * an owner that asks meanwhile is refused — and releases it however the run
 * ends. On SQLite the lease is the engine table's row, extended by each
 * link's own transaction; on PostgreSQL the schema's owner lock, held by the
 * run's session.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const col = (/** @type {any} */ props = {}) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, ...props } }, key: '/id' });
const V1 = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }) } };
const V2 = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }), tags: col() } };
const V3 = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }), tags: col(), notes: col() } };
/** The chain V1 → V2 → V3 for `dialect`, its second link with a host step. @param {any} dialect */
const chainFor = (dialect) => [
  planModelMigration(V1, V2, { dialect, id: '0001-tags' }).migration,
  (() => {
    const migration = planModelMigration(V2, V3, { dialect, id: '0002-notes' }).migration;
    migration.steps = [...migration.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft)), { kind: 'host', run: 'probe', version: '1' }];
    return migration;
  })(),
];
const coded = (/** @type {string} */ code) => (/** @type {any} */ error) => error.code === code;
/** @param {string} path */
const leaseRow = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("SELECT name FROM sqlite_schema WHERE name = '_jaren_owner'").get() === undefined) return undefined;
    const row = db.prepare('SELECT "owner" FROM "_jaren_owner" WHERE "slot" = 1').get();
    return row === undefined ? undefined : { ...row };
  }
  finally { db.close(); }
};

describe('migrate() with { owner } on SQLite', () => {
  const documents = chainFor(sqliteDialect);
  /** @param {(path: string) => Promise<void>} body */
  const onFile = async (body) => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      await (await openStore(V1, { driver: nodeDriver(), path: dbPath })).close();
      await body(dbPath);
    }
    finally { cleanup(); }
  };
  const probe = (/** @type {(() => void) | undefined} */ during = undefined) => ({ probe: { version: '1', run() { during?.(); } } });

  it('refuses while another store owns the file and runs nothing, a run with nothing to do too; once it closes, the run goes ahead', () => onFile(async (path) => {
    const target = { driver: nodeDriver(), path };
    const store = await openStore(V1, { ...target, owner: { id: 'app' } });
    try {
      await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy' }, hosts: probe() }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === 'app' && /ran nothing/.test(error.message));
      const status = /** @type {any} */ (await migrationStatus(target, documents, { model: V3 }));
      assert.deepEqual(status.applied, []);
      // without owner the run does not ask: the store's lease is cooperative
      assert.deepEqual((await migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false })).applied, ['0001-tags']);
      await assert.rejects(migrate(target, documents.slice(0, 1), { baseline: V1, model: V2, shadow: false, owner: { id: 'deploy' } }), coded('JD2061'));
    }
    finally { await store.close(); }
    assert.deepEqual((await migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy' }, hosts: probe() })).applied, ['0002-notes']);
    assert.equal(leaseRow(path), undefined, 'the run released its lease');
  }));

  it('holds the lease for the run, so an owner that asks meanwhile is refused, and releases it after', () => onFile(async (path) => {
    const target = { driver: nodeDriver(), path };
    /** @type {any[]} */
    const seen = [];
    await migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy', leaseMs: 60_000 },
      hosts: probe(() => { seen.push(leaseRow(path)); }) });
    assert.deepEqual(seen, [{ owner: 'deploy' }]);
    assert.equal(leaseRow(path), undefined);
    const store = await openStore(V3, { ...target, owner: { id: 'app' } });
    await store.close();
  }));

  it('extends the lease as each link\'s last write, so it holds for leaseMs from the link\'s commit', () => onFile(async (path) => {
    const target = { driver: nodeDriver(), path };
    let clock = 1_000_000;
    // the first link's host moves the clock past the lease; the second reads what the first committed
    const first = planModelMigration(V1, V2, { dialect: sqliteDialect, id: '0001-tags' }).migration;
    first.steps.push({ kind: 'host', run: 'jump', version: '1' });
    /** @type {number[]} */
    const committed = [];
    await migrate(target, [first, documents[1]], { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy', leaseMs: 1000 },
      runtime: { now: () => clock },
      hosts: { jump: { version: '1', run() { clock += 60_000; } }, probe: { version: '1', run() {
        const db = new DatabaseSync(path, { readOnly: true });
        try { committed.push(Number(/** @type {any} */ (db.prepare('SELECT "expires_at" AS "at" FROM "_jaren_owner"').get()).at)); }
        finally { db.close(); }
      } } } });
    assert.deepEqual(committed, [1_061_000]);
    assert.equal(leaseRow(path), undefined);
  }));

  it('releases the lease when a link fails, and the links before it stand', () => onFile(async (path) => {
    const target = { driver: nodeDriver(), path };
    const failing = { probe: { version: '1', run() { throw new Error('the host refused'); } } };
    await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy' }, hosts: failing }));
    assert.equal(leaseRow(path), undefined);
    const status = /** @type {any} */ (await migrationStatus(target, documents, { model: V3 }));
    assert.deepEqual(status.applied, ['0001-tags']);
  }));

  it('takes a lease its holder left to expire', () => onFile(async (path) => {
    const db = new DatabaseSync(path);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS "_jaren_owner" ("slot" INTEGER PRIMARY KEY CHECK ("slot" = 1), "owner" TEXT NOT NULL, "holder" TEXT NOT NULL, "expires_at" INTEGER NOT NULL)');
      db.prepare('INSERT INTO "_jaren_owner" VALUES (1, ?, ?, ?)').run('crashed', 'gone', Date.now() - 1000);
    }
    finally { db.close(); }
    assert.deepEqual((await migrate({ driver: nodeDriver(), path }, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy' }, hosts: probe() })).applied,
      ['0001-tags', '0002-notes']);
    assert.equal(leaseRow(path), undefined);
  }));

  it('refuses an owner it cannot take, before it opens anything', () => onFile(async (path) => {
    const target = { driver: nodeDriver(), path };
    for (const owner of [{ id: '' }, { id: 'deploy', leaseMs: 10 }, { id: 'deploy', held: true }, 'deploy']) {
      await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: /** @type {any} */ (owner) }), coded('JD0013'));
    }
    const connection = await nodeDriver().open(path, {});
    try {
      assert.throws(() => migrate({ connection }, documents, { baseline: V1, model: V3, shadow: false, owner: /** @type {any} */ ({ id: 'deploy' }) }),
        (/** @type {any} */ error) => error.code === 'JD0013' && /borrowed connection/.test(error.message));
    }
    finally { await connection.close(); }
    assert.equal(leaseRow(path), undefined);
  }));
});

const url = process.env.JAREN_PG_URL;
describe('migrate() with { owner } on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  const schema = `jaren_migrate_owner_${process.pid}`;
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

  it('refuses while a store owns the schema, holds the schema\'s owner lock for the run, and releases it', async () => {
    const pools = [new pg.Pool({ connectionString: url, max: 3 }), new pg.Pool({ connectionString: url, max: 3 })];
    try {
      const target = { driver: postgresDriver(pools[0], { schema }) };
      await (await openStore(V1, target)).close();
      const store = await openStore(V1, { driver: postgresDriver(pools[1], { schema }), owner: { id: 'app' } });
      try {
        await assert.rejects(migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy' }, hosts: { probe: { version: '1', run() {} } } }),
          (/** @type {any} */ error) => error.code === 'JD2061' && /ran nothing/.test(error.message));
        assert.deepEqual((/** @type {any} */ (await migrationStatus(target, documents, { model: V3 }))).applied, []);
      }
      finally { await store.close(); }
      /** @type {boolean[]} */
      const refused = [];
      await migrate(target, documents, { baseline: V1, model: V3, shadow: false, owner: { id: 'deploy' }, hosts: { probe: { version: '1', async run() {
        refused.push(await openStore(V3, { driver: postgresDriver(pools[1], { schema }), owner: { id: 'app' } })
          .then(async (other) => { await other.close(); return false; }, (error) => error.code === 'JD2061'));
      } } } });
      assert.deepEqual(refused, [true]);
      const again = await openStore(V3, { driver: postgresDriver(pools[1], { schema }), owner: { id: 'app' } });
      await again.close();
    }
    finally { for (const pool of pools) await pool.end(); }
  });

  // a release the server does not confirm leaves the lock with the run's
  // session: the run closes that session rather than pooling it, and the
  // server lets the lock go as the session ends
  // (the driver reads a statement through a cursor declared over its text)
  for (const [how, answer] of /** @type {[string, (client: any, config: any, values: any) => Promise<any>][]} */ ([
    ['answers that it released nothing', (client, config, values) =>
      client.query({ ...config, text: config.text.replace(postgresDialect().owner.release, 'SELECT false AS released') }, values)],
    ['runs past the statement timeout', async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); }],
  ])) {
    it(`closes the run's session instead of pooling it when the owner lock's release ${how}`, async () => {
      const own = `${schema}_r`;
      const release = postgresDialect().owner.release;
      const pools = [new pg.Pool({ connectionString: url, max: 3 }), new pg.Pool({ connectionString: url, max: 3 })];
      /** @type {unknown[]} */
      const returned = [];
      const driver = postgresDriver({ connect: async () => {
        const client = await pools[0].connect();
        return new Proxy(client, { get(target, key) {
          if (key === 'query') {
            return (/** @type {any} */ config, /** @type {any} */ values) =>
              (typeof config === 'object' && config.text.includes(release) ? answer(target, config, values) : target.query(config, values));
          }
          if (key === 'release') return (/** @type {any} */ error) => { returned.push(error); return target.release(error); };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      } }, { schema: own });
      await admin.query(`DROP SCHEMA IF EXISTS "${own}" CASCADE; CREATE SCHEMA "${own}"`);
      try {
        await (await openStore(V1, { driver: postgresDriver(pools[1], { schema: own }) })).close();
        const documents = chainFor(postgresDialect({ searchPath: own })).slice(0, 1);
        assert.deepEqual((await migrate({ driver }, documents, { baseline: V1, model: V2, shadow: false, owner: { id: 'deploy' } })).applied, ['0001-tags']);
        const destroyed = returned.filter((error) => error !== undefined);
        assert.equal(destroyed.length, 1, 'one session, the run\'s, goes back destroyed; every other one is pooled');
        assert.match(String(/** @type {any} */ (destroyed[0])?.message), /still holds the store's owner lock/);
        // the server releases the lock as that session ends
        const { rows: [{ objid }] } = await admin.query('SELECT ((n.oid::int8 - 2147483648)::int4::int8 & 4294967295)::text AS objid '
          + 'FROM pg_catalog.pg_namespace n WHERE n.nspname = $1', [own]);
        const held = async () => (await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND granted "
          + 'AND classid = $1::oid AND objsubid = 2 AND objid = $2::oid', [1246907985, objid])).rows[0].n;
        for (let waited = 0; await held() > 0 && waited < 5000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(await held(), 0);
        await (await openStore(V2, { driver: postgresDriver(pools[1], { schema: own }), owner: { id: 'app' } })).close();
      }
      finally {
        for (const pool of pools) await pool.end();
        await admin.query(`DROP SCHEMA IF EXISTS "${own}" CASCADE`);
      }
    });
  }
});
