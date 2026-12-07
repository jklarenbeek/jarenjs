//@ts-check
/**
 * @file A host-held store with `check: 'lease'` on PostgreSQL (HOSTS.md),
 * whose owner is the schema's session lock: the open finds the backend
 * that holds the lock and refuses `JD2061` (retryable) while none does;
 * each call reads the lock again and runs while that backend holds it,
 * refuses retryable while none does, and refuses for good once another
 * backend took it — the schema's owner changed.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';
import { POSTGRES_LOCK_CLASSES } from '../../packages/db/src/dialects/postgres-locks.js';

const url = process.env.JAREN_PG_URL;
const MODEL = {
  $model: '0.1',
  collections: {
    docs: {
      schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      key: '/id',
      indexes: [],
    },
  },
};
const CHECKED = { held: true, id: 'service', check: 'lease' };

describe('PostgreSQL: a held store that checks the owner lock before each call', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let pg;
  /** @type {any} */
  let admin;
  const schema = `jaren_held_check_${process.pid}`;
  /** @type {any[]} */
  const pools = [];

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

  const pool = () => {
    const made = new pg.Pool({ connectionString: url, max: 1 });
    pools.push(made);
    return made;
  };
  /** @param {any} source @param {any} owner */
  const open = (source, owner) => openStore(MODEL, { driver: postgresDriver(source, { schema }), owner });
  const openOwner = (/** @type {any} */ source = pool()) => open(source, { id: 'service' });
  const openChecked = () => open(pool(), CHECKED);
  /** The backends holding the owner lock on this schema. */
  const holding = async () => (await admin.query("SELECT l.pid FROM pg_catalog.pg_locks l "
    + "WHERE l.locktype = 'advisory' AND l.granted AND l.classid = $1::oid AND l.objsubid = 2 "
    + 'AND l.objid = (((SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = $2)::int8 - 2147483648) '
    + '& 4294967295)::oid', [POSTGRES_LOCK_CLASSES.owner, schema])).rows.map((/** @type {any} */ row) => row.pid);
  const none = (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true
    && /no session holds the owner lock/.test(error.message) && error.message.includes(schema);
  const changed = (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === false
    && /another session took the owner lock/.test(error.message);
  /** A key no other write of this file used. */
  let written = 0;
  const fresh = () => `doc-${++written}`;
  /** Each surface a call is admitted on. @type {Record<string, (store: any) => Promise<unknown>>} */
  const SURFACES = {
    write: (store) => store.collection('docs').insert({ id: fresh() }),
    read: (store) => store.collection('docs').get('doc-1'),
    cursor: async (store) => { for await (const doc of store.collection('docs').query('$[*]')) void doc; },
    transaction: (store) => store.transaction(async (/** @type {any} */ tx) => tx.collection('docs').insert({ id: fresh() })),
  };

  it('opens only while a session holds the owner lock', async () => {
    await assert.rejects(openChecked(), none);
    const owner = await openOwner();
    const held = await openChecked();
    try {
      assert.equal(held.capabilities.owner, 'held');
      // it takes no lock of its own
      assert.equal((await holding()).length, 1);
    }
    finally {
      await held.close();
      await owner.close();
    }
    await assert.rejects(openChecked(), none);
  });

  it('runs every surface under the owner, and refuses retryable once the owner closed', async () => {
    const owner = await openOwner();
    const held = await openChecked();
    try {
      for (const [name, call] of Object.entries(SURFACES)) await assert.doesNotReject(call(held), name);
      await owner.close();
      for (const [name, call] of Object.entries(SURFACES)) await assert.rejects(call(held), none, name);
    }
    finally {
      await held.close();
      await owner.close().catch(() => {});
    }
  });

  for (const [name, call] of Object.entries(SURFACES)) {
    it(`refuses for good on its first ${name} after another session took the lock`, async () => {
      const first = await openOwner();
      const held = await openChecked();
      /** @type {any} */
      let second = null;
      try {
        await SURFACES.write(held);
        await first.close();
        second = await openOwner();
        await assert.rejects(call(held), changed);
        // and so does every later call, whatever the lock does next
        await second.close();
        second = null;
        await assert.rejects(SURFACES.read(held), changed);
      }
      finally {
        await held.close();
        await second?.close();
        await first.close().catch(() => {});
      }
    });
  }

  it('on several sessions, checks each call on the session it runs on, and refuses for good after a takeover', async () => {
    const first = await openOwner();
    const source = new pg.Pool({ connectionString: url, max: 2 });
    pools.push(source);
    const held = await openStore(MODEL, { driver: postgresDriver(source, { schema }), owner: CHECKED, sessions: 2 });
    /** @type {any} */
    let second = null;
    try {
      assert.equal(held.capabilities.connections, 2);
      // calls at once, so both sessions run them
      await Promise.all(Object.values(SURFACES).flatMap((call) => [call(held), call(held)]));
      await first.close();
      second = await openOwner();
      const refusals = await Promise.allSettled(Object.values(SURFACES).map((call) => call(held)));
      for (const refusal of refusals) assert.ok(refusal.status === 'rejected' && changed(refusal.reason), String(refusal.status));
    }
    finally {
      await held.close();
      await second?.close();
      await first.close().catch(() => {});
    }
  });

  it('refuses retryable once the owner\'s session ended', async () => {
    const owner = await openOwner();
    const held = await openChecked();
    try {
      await SURFACES.write(held);
      const [pid] = await holding();
      await admin.query('SELECT pg_catalog.pg_terminate_backend($1)', [pid]);
      for (let i = 0; i < 200 && (await holding()).length > 0; i++) await delay(10);
      await assert.rejects(SURFACES.write(held), none);
    }
    finally {
      await held.close();
      await owner.close().catch(() => {});
    }
  });

  it('follows the session, not the store: a later owner on the same pooled session holds the lock from the same backend', async () => {
    const shared = pool();
    const first = await openOwner(shared);
    const held = await openChecked();
    /** @type {any} */
    let second = null;
    try {
      await first.close();
      second = await openOwner(shared);
      await assert.doesNotReject(SURFACES.write(held));
    }
    finally {
      await held.close();
      await second?.close();
    }
  });

  it('a held store without check still opens with no owner, and reads no lock', async () => {
    const held = await open(pool(), { held: true, id: 'service' });
    try { await SURFACES.write(held); }
    finally { await held.close(); }
  });
});
