//@ts-check
/**
 * @file An owner lock per store namespace on PostgreSQL (MODEL-FORMAT §5.1,
 * POSTGRESQL.md): a store opened with `namespace` and `owner: { scope:
 * 'namespace' }` holds a session lock of the `namespaceOwner` class keyed by
 * its schema and namespace, so owners of several namespaces of one schema
 * hold at once, while an owner without `scope` takes the schema's lock with
 * the class and the key it always had — which still holds every namespace: a
 * namespace's owner takes it shared, the schema's owner exclusive, so each
 * refuses the other. `transferStore` into or out of a schema and
 * `moveIntoNamespace` into it are refused `JD2061` while a namespace they
 * work on holds a lock of its own, looked up by its key, and not for the
 * schema's lock or another namespace's; `dropNamespace` while the dropped
 * namespace's is; and
 * `liveLeases` names the namespaces whose locks are held. The SQLite half is
 * `namespace-leases.test.js`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  openStore, liveLeases, transferStore, moveIntoNamespace, dropNamespace, planModelMigration,
} from '@jarenjs/db';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { POSTGRES_LOCK_CLASSES } from '../../packages/db/src/dialects/postgres-locks.js';

const url = process.env.JAREN_PG_URL;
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

describe('PostgreSQL: an owner lock per store namespace', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let pg;
  /** @type {any} */
  let admin;
  const schema = `jaren_nslease_${process.pid}`;
  const elsewhere = `jaren_nslease_other_${process.pid}`;
  /** @type {any[]} */
  const pools = [];
  /** @type {any[]} */
  const stores = [];

  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`CREATE SCHEMA "${elsewhere}"`);
  });
  after(async () => {
    for (const store of stores.splice(0)) await store.close().catch(() => {});
    for (const pool of pools.splice(0)) await pool.end().catch(() => {});
    if (admin) {
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await admin.query(`DROP SCHEMA IF EXISTS "${elsewhere}" CASCADE`);
      }
      finally { await admin.end(); }
    }
  });

  /** A pool of one session: each store its own backend. */
  const pool = () => {
    const made = new pg.Pool({ connectionString: url, max: 1 });
    pools.push(made);
    return made;
  };
  /** @param {string} [inSchema] */
  const driver = (inSchema = schema) => postgresDriver(pool(), { schema: inSchema });
  /** A namespace's own owner (`scope: 'namespace'`), or without a namespace the schema's.
   * @param {string | undefined} namespace @param {string} id @param {string} [inSchema] */
  const owning = async (namespace, id, inSchema = schema) => {
    const store = await openStore(MODEL, { driver: driver(inSchema), ...(namespace === undefined ? {} : { namespace }),
      owner: namespace === undefined ? { id } : { id, scope: 'namespace' } });
    stores.push(store);
    return store;
  };
  /** The backends holding the schema's owner lock (the database lease) of `inSchema` in `mode`: the schema's OID key, as always;
   * exclusive for its owner, shared for each namespace's. @param {string} inSchema @param {string} [mode] */
  const defaultHolders = async (inSchema, mode = 'ExclusiveLock') => (await admin.query('SELECT l.pid FROM pg_catalog.pg_locks l '
    + "WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.classid = $1::oid "
    + 'AND l.objid = (((SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = $2)::int8 - 2147483648) '
    + '& 4294967295)::oid AND l.mode = $3', [POSTGRES_LOCK_CLASSES.owner, inSchema, mode])).rows.length;
  /** The backends holding `namespace`'s owner lock of `inSchema`: keyed by the schema's OID and the namespace.
   * @param {string} inSchema @param {string} namespace */
  const namespaceHolders = async (inSchema, namespace) => (await admin.query('SELECT l.pid FROM pg_catalog.pg_locks l '
    + "WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.classid = $1::oid "
    + "AND l.objid = (pg_catalog.hashtext((SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = $2)::text || ':' || $3)::int8 "
    + '& 4294967295)::oid', [POSTGRES_LOCK_CLASSES.namespaceOwner, inSchema, namespace])).rows.length;
  /** Whether a refusal is the live-lock refusal naming `namespace`. @param {string} namespace @param {RegExp} [said] */
  const heldOff = (namespace, said = /./) => (/** @type {any} */ error) => {
    assert.equal(error.code, 'JD2061', error.message);
    assert.equal(error.namespace, namespace);
    assert.equal(error.owner, null);
    assert.equal(error.retryable, true);
    assert.ok(error.leases.some((/** @type {any} */ lease) => lease.namespace === namespace), JSON.stringify(error.leases));
    assert.match(error.message, said);
    return true;
  };
  /** Close every store opened here; one a test closed already closes again as a no-op. */
  const closeAll = async () => { for (const store of stores.splice(0)) await store.close().catch(() => {}); };

  it('owners of three namespaces hold one schema at once, each refusing a second owner of its own namespace, and the schema\'s owner refuses and is refused by them', async () => {
    const a = await owning('a', 'svc-a');
    const b = await owning('b', 'svc-b');
    const c = await owning('c', 'svc-c');
    for (const store of [a, b, c]) {
      assert.equal(store.capabilities.owner, 'session');
      await store.collection('docs').insert({ id: 'x', n: 1 });
    }
    // each namespace's lock is keyed by schema and namespace, beside the default lock held shared
    for (const namespace of ['a', 'b', 'c']) assert.equal(await namespaceHolders(schema, namespace), 1, namespace);
    assert.equal(await defaultHolders(schema, 'ShareLock'), 3);
    assert.equal(await defaultHolders(schema), 0);
    await assert.rejects(owning('a', 'svc-a2'), (/** @type {any} */ error) => error.code === 'JD2061' && error.namespace === 'a'
      && error.retryable === true && error.message.includes(`namespace 'a' of schema "${schema}"`));
    // the database lease holds every namespace: refused while one has an owner
    await assert.rejects(owning(undefined, 'svc'), (/** @type {any} */ error) => error.code === 'JD2061' && !('namespace' in error)
      && error.message.includes(`another session owns schema "${schema}"`));
    // so is a store of a namespace without scope: it asks for the schema's lock, as it always did
    await assert.rejects(openStore(MODEL, { driver: driver(), namespace: 'q', owner: { id: 'svc' } }),
      (/** @type {any} */ error) => error.code === 'JD2061' && !('namespace' in error));
    const leases = await liveLeases({ driver: driver() });
    assert.deepEqual(leases.map((lease) => [lease.namespace, lease.owner, lease.expiresAt]),
      [['a', null, null], ['b', null, null], ['c', null, null]]);
    // one namespace's owner closing frees that namespace alone, and gives its shared hold back
    await b.close();
    assert.equal(await namespaceHolders(schema, 'b'), 0);
    assert.equal(await defaultHolders(schema, 'ShareLock'), 2);
    const b2 = await owning('b', 'svc-b2');
    await b2.collection('docs').insert({ id: 'y', n: 2 });
    assert.deepEqual((await liveLeases({ driver: driver() })).map((lease) => lease.namespace), ['a', 'b', 'c']);
    await closeAll();
    assert.deepEqual(await liveLeases({ driver: driver() }), []);
    assert.equal(await defaultHolders(schema, 'ShareLock'), 0);
    // the schema's owner, once no namespace has one, holds them all: a namespace's owner is refused and holds nothing
    const plain = await owning(undefined, 'svc');
    assert.equal(await defaultHolders(schema), 1);
    // the refusal names the lock that held it off: the schema's, which names no namespace
    await assert.rejects(owning('a', 'svc-a'), (/** @type {any} */ error) => error.code === 'JD2061' && !('namespace' in error)
      && error.message.includes(`another session owns schema "${schema}": it holds the schema's owner lock`)
      && error.message.includes("asked for namespace 'a'"));
    assert.equal(await namespaceHolders(schema, 'a'), 0, 'a refused namespace owner gave its own lock back');
    assert.equal(await defaultHolders(schema, 'ShareLock'), 0, 'and took no shared hold');
    assert.deepEqual((await liveLeases({ driver: driver() })).map((lease) => lease.namespace), [null]);
    await plain.close();
    await closeAll();
  });

  it('keys a namespace\'s lock by its schema too: one namespace in two schemas has two owners', async () => {
    const here = await owning('a', 'svc-a');
    const there = await owning('a', 'svc-a', elsewhere);
    await here.collection('docs').insert({ id: 'here', n: 1 });
    await there.collection('docs').insert({ id: 'there', n: 1 });
    assert.equal(await namespaceHolders(schema, 'a'), 1);
    assert.equal(await namespaceHolders(elsewhere, 'a'), 1);
    await closeAll();
  });

  it('refuses transferStore of a namespace whose own lock is held, and not for another namespace\'s or the schema\'s', async () => {
    await owning('a', 'svc-a');
    await assert.rejects(transferStore({ driver: driver(elsewhere) }, { driver: driver() }, { model: MODEL, namespace: 'a' }),
      heldOff('a', /a transfer into this database works on namespace 'a' of this schema/));
    await assert.rejects(transferStore({ driver: driver() }, { driver: driver(elsewhere) }, { model: MODEL, namespace: 'a' }),
      heldOff('a', /a transfer out of this database/));
    // namespace 'b' is no lock's: whatever else refuses it here, the lease does not
    const other = await transferStore({ driver: driver(elsewhere) }, { driver: driver() }, { model: MODEL, namespace: 'b' })
      .then(() => null, (/** @type {any} */ error) => error);
    assert.ok(other === null || other.code !== 'JD2061', other?.message);
    await closeAll();
    // nor for the schema's owner lock, as before
    await owning(undefined, 'host');
    const beside = await transferStore({ driver: driver(elsewhere) }, { driver: driver() }, { model: MODEL, namespace: 'b' })
      .then(() => null, (/** @type {any} */ error) => error);
    assert.ok(beside === null || beside.code !== 'JD2061', beside?.message);
    await closeAll();
  });

  it('refuses moveIntoNamespace while the namespace\'s own lock is held, even before it has a table, and not for the schema\'s lock or another namespace\'s', async () => {
    const source = `jaren_nslease_source_${process.pid}`;
    await admin.query(`CREATE SCHEMA "${source}"`);
    try {
      const seeded = await openStore(MODEL, { driver: driver(source) });
      await seeded.collection('docs').insert({ id: 's', n: 1 });
      await seeded.close();
      const GENESIS = planModelMigration(MODEL, MODEL, { dialect: postgresDialect(), id: '0000-baseline' }).migration;
      const move = () => moveIntoNamespace({ driver: driver(source) }, { driver: driver() },
        { namespace: 'm', migration: GENESIS, baseline: MODEL, shadow: false });
      const left = async () => (await admin.query("SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
        + "WHERE n.nspname = $1 AND c.relname LIKE 'm\\_\\_%'", [schema])).rows;
      // a session holding the lock of 'm', which has no table yet: found by its key
      const session = new pg.Client({ connectionString: url });
      await session.connect();
      try {
        await session.query(`SET search_path TO "${schema}"`);
        await session.query(`SELECT pg_catalog.pg_try_advisory_lock(${POSTGRES_LOCK_CLASSES.namespaceOwner}, `
          + "pg_catalog.hashtext((SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = pg_catalog.current_schema())::text || ':' || 'm'))");
        await assert.rejects(move(), heldOff('m', /a move into namespace 'm' works on namespace 'm' of this schema/));
        assert.deepEqual(await left(), [], 'the refused move wrote nothing');
      }
      finally { await session.end(); }
      // the schema's owner lock does not refuse a move, as before, nor does another namespace's
      await owning(undefined, 'host');
      const besideHost = await move().then(() => null, (/** @type {any} */ error) => error);
      assert.ok(besideHost === null || besideHost.code !== 'JD2061', besideHost?.message);
      await closeAll();
      await owning('a', 'svc-a');
      const outcome = await move().then(() => null, (/** @type {any} */ error) => error);
      assert.ok(outcome === null || outcome.code !== 'JD2061', outcome?.message);
      await closeAll();
    }
    finally { await admin.query(`DROP SCHEMA IF EXISTS "${source}" CASCADE`); }
  });

  it('refuses dropNamespace of a namespace whose lock is held, even before it has a table, and drops another', async () => {
    await (await openStore(MODEL, { driver: driver(), namespace: 'b' })).close();
    const a = await owning('a', 'svc-a');
    await a.collection('docs').insert({ id: 'kept', n: 1 });
    await assert.rejects(dropNamespace({ driver: driver() }, 'a'), heldOff('a', /namespace 'a' has a live owner.*nothing was dropped/));
    const dropped = await dropNamespace({ driver: driver() }, 'b');
    assert.ok(dropped.dropped.includes('table:b__docs'), dropped.dropped.join(', '));
    // a namespace's lock held by a session whose namespace has no table yet is found by its key
    const session = new pg.Client({ connectionString: url });
    await session.connect();
    try {
      await session.query(`SET search_path TO "${schema}"`);
      const [{ held }] = (await session.query(`SELECT pg_catalog.pg_try_advisory_lock(${POSTGRES_LOCK_CLASSES.namespaceOwner}, `
        + "pg_catalog.hashtext((SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = pg_catalog.current_schema())::text || ':' || 'z')) AS held")).rows;
      assert.equal(held, true);
      await assert.rejects(dropNamespace({ driver: driver() }, 'z'), heldOff('z'));
    }
    finally { await session.end(); }
    await closeAll();
    const gone = await dropNamespace({ driver: driver() }, 'a');
    assert.ok(gone.dropped.includes('table:a__docs'), gone.dropped.join(', '));
  });

  it('a held store with check: \'lease\' reads its own namespace\'s lock, or where none holds it the schema owner\'s', async () => {
    const a = await owning('a', 'svc-a');
    const checked = await openStore(MODEL, { driver: driver(), namespace: 'a', owner: { held: true, id: 'svc-a', check: 'lease' } });
    try {
      await checked.collection('docs').insert({ id: 'checked', n: 1 });
      // another namespace's owner is not this store's: with no owner of its namespace or of the schema it is refused
      await assert.rejects(openStore(MODEL, { driver: driver(), namespace: 'b', owner: { held: true, id: 'svc-a', check: 'lease' } }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true
          && error.message.includes(`namespace 'b' of schema "${schema}"`));
      await a.close();
      await assert.rejects(checked.collection('docs').insert({ id: 'after', n: 1 }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true);
    }
    finally { await checked.close(); await closeAll(); }
    // the schema's owner holds every namespace, as before: a checked held store of a namespace runs under it
    const host = await owning(undefined, 'host');
    const under = await openStore(MODEL, { driver: driver(), namespace: 'b', owner: { held: true, id: 'host', check: 'lease' } });
    try {
      await under.collection('docs').insert({ id: 'under', n: 1 });
      await host.close();
      await assert.rejects(under.collection('docs').insert({ id: 'gone', n: 1 }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true);
    }
    finally { await under.close(); await closeAll(); }
  });
});
