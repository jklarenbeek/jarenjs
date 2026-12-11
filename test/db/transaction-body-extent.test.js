//@ts-check
/**
 * @file A store-level call a transaction's body makes before it first awaits
 * joins the transaction (MODEL-FORMAT §5.1), whatever the transaction waited
 * for before its body started: a held store's read of the owner's lease or
 * lock (`check: 'lease'`), the migration notice's, the lock a captured write
 * takes on PostgreSQL. After the first await the call is a stranger's, and
 * waits for the transaction it is awaited in (`JD0012`).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const MODEL = { $model: '0.1', collections: { docs: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } } };
const CHECKED = { held: true, id: 'service', check: 'lease' };
const NOTICE = { everyMs: 10 };
/** What a store asks before its transaction's body starts. @type {Record<string, any>} */
const SETTINGS = {
  'nothing': {},
  'the owner\'s lease, checked': { owner: CHECKED },
  'the migration notice': { notice: NOTICE },
  'both': { owner: CHECKED, notice: NOTICE },
  'a captured write\'s lock': { capture: true },
  'a captured write\'s lock and the owner\'s lease': { capture: true, owner: CHECKED },
};

/** @param {() => { target: any, lease: any }} world - where the stores open, and the owner their lease is */
function bodies(world) {
  for (const [asked, options] of Object.entries(SETTINGS)) for (const mode of /** @type {const} */ (['deferred', 'immediate'])) {
    it(`${mode}, asking for ${asked}`, async () => {
      const { target, lease } = world();
      const owner = await openStore(MODEL, { ...target(), owner: lease });
      let store;
      try {
        store = await openStore(MODEL, { ...target(), ...options, queueTimeout: 200 });
        const docs = store.collection('docs');
        // a write, then a nested transaction, before the body's first await: part of it, so undone with it
        await assert.rejects(store.transaction(async (/** @type {any} */ tx) => {
          const writes = [docs.put({ id: 'joined' }), store.transaction((/** @type {any} */ inner) => inner.collection('docs').put({ id: 'nested' }))];
          await Promise.all(writes);
          assert.deepEqual(await tx.collection('docs').get('joined'), { id: 'joined' });
          assert.deepEqual(await tx.collection('docs').get('nested'), { id: 'nested' });
          throw new Error('undone');
        }, { mode }), /undone/);
        assert.equal(await docs.get('joined'), undefined);
        assert.equal(await docs.get('nested'), undefined);
        // a read whose transaction commits
        await store.transaction(async (/** @type {any} */ tx) => {
          assert.equal(await docs.get('kept'), undefined);
          await tx.collection('docs').put({ id: 'kept' });
        }, { mode });
        assert.deepEqual(await docs.get('kept'), { id: 'kept' });
        // past the first await it is a stranger's call
        await assert.rejects(store.transaction(async (/** @type {any} */ tx) => {
          await tx.collection('docs').get('kept');
          await docs.get('kept');
        }, { mode }), { code: 'JD0012' });
        await docs.delete('kept');
      }
      finally {
        await store?.close();
        await owner.close();
      }
    });
  }
}

const native = { skip: !('sqlite' in process.versions) && 'no node:sqlite' };
for (const [host, driver] of /** @type {const} */ ([['node', () => nodeDriver()], ['worker', () => nodeWorkerDriver()]])) {
  describe(`a store-level call before the body's first await joins the transaction (SQLite, ${host})`, native, () => {
    const { dbPath: path, cleanup } = tempDbPath();
    after(cleanup);
    bodies(() => ({ target: () => ({ driver: driver(), path }), lease: { id: 'service', leaseMs: 30_000 } }));
  });
}

const url = process.env.JAREN_PG_URL;
describe('a store-level call before the body\'s first await joins the transaction (PostgreSQL)', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  const schema = `jaren_body_extent_${process.pid}`;
  /** @type {any} */ let pool;
  before(async () => {
    const pg = (await import('pg')).default;
    pool = new pg.Pool({ connectionString: url, max: 4 });
    await pool.query(`CREATE SCHEMA "${schema}"`);
  });
  after(async () => {
    try { await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await pool?.end(); }
  });
  bodies(() => ({ target: () => ({ driver: postgresDriver(pool, { schema }) }), lease: { id: 'service' } }));
});
