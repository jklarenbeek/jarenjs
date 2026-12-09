//@ts-check
/**
 * @file A burst of calls on one store is queued on every host: the store's
 * admission holds every waiting call, each for at most `queueTimeout`. A pool
 * with `reads: 'parallel'` and a PostgreSQL store refused the 65th waiting
 * call `JD2091`, where a store on the Node driver answered 2,000.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const model = { $model: '0.1', collections: {
  docs: { schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] } } };
const burst = 500;

/** @param {any} store */
const answersBurst = async (store) => {
  const docs = store.collection('docs');
  for (let i = 0; i < 10; i++) await docs.insert({ id: `d${i}` });
  const read = await Promise.all(Array.from({ length: burst }, (_, i) => docs.get(`d${i % 10}`)));
  assert.deepEqual(read.map((/** @type {any} */ doc) => doc.id), Array.from({ length: burst }, (_, i) => `d${i % 10}`));
};

describe('a burst of calls on one store', () => {
  it('is queued on a pool that reads in parallel, unless the pool sets a depth', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      const store = await openStore(model, { driver: nodeWorkerPoolDriver({ readers: 2 }), path, reads: 'parallel' });
      try { await answersBurst(store); }
      finally { await store.close(); }
      const bounded = await openStore(model, { driver: nodeWorkerPoolDriver({ readers: 2, queueCapacity: 4 }), path, reads: 'parallel' });
      try {
        const outcomes = await Promise.allSettled(Array.from({ length: 50 }, () => bounded.collection('docs').get('d0')));
        const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
        assert.ok(refused.length > 0, 'a depth the pool sets still refuses past it');
        for (const outcome of refused) assert.equal(/** @type {any} */ (outcome).reason.code, 'JD2091');
      }
      finally { await bounded.close(); }
    }
    finally { cleanup(); }
  });
});

const url = process.env.JAREN_PG_URL;
describe('PostgreSQL: a burst of calls on one store', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  /** @type {any} */ let pool;
  const schema = `jaren_burst_${process.pid}`;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new pg.Pool({ connectionString: url, max: 2 });
  });
  after(async () => {
    await pool?.end().catch(() => {});
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  });
  it('is queued, as on SQLite', async () => {
    const store = await openStore(model, { driver: postgresDriver(pool, { schema }) });
    try { await answersBurst(store); }
    finally { await store.close(); }
  });
});
