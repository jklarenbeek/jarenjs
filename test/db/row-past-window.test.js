//@ts-check
/**
 * @file A store reads every row it wrote. A document larger than the
 * driver's `windowBytes` was written, and then every read of it refused
 * `JD2092`; on PostgreSQL a fetch whose rows passed the window refused too,
 * so a collection of mid-sized documents could not be listed. The worker
 * sends such a row in a frame of its own; a PostgreSQL cursor reads the fetch
 * and asks the next for fewer rows.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const model = { $model: '0.1', collections: {
  docs: { schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] } } };
const window = { windowRows: 8, windowBytes: 4096 };

/** @param {any} store */
const readsEveryRow = async (store) => {
  const docs = store.collection('docs');
  await docs.insert({ id: 'big', text: 'x'.repeat(3 * window.windowBytes) });
  await docs.insert({ id: 'small' });
  for (let i = 0; i < 20; i++) await docs.insert({ id: `m${String(i).padStart(2, '0')}`, text: 'y'.repeat(1000) });
  assert.equal((await docs.get('big')).text.length, 3 * window.windowBytes, 'a row past the window is read by its key');
  const all = await docs.all();
  assert.equal(all.length, 22, 'a listing reads the row past the window and the rows beside it');
  assert.equal(all.find((/** @type {any} */ doc) => doc.id === 'big').text.length, 3 * window.windowBytes);
};

describe('a row past the byte window', () => {
  it('is read on the worker driver, by its key and in a listing', async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      const store = await openStore(model, { driver: nodeWorkerDriver(window), path });
      try { await readsEveryRow(store); }
      finally { await store.close(); }
    }
    finally { cleanup(); }
  });
});

const url = process.env.JAREN_PG_URL;
describe('PostgreSQL: a row past the byte window', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  /** @type {any} */ let pool;
  const schema = `jaren_window_${process.pid}`;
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
  it('is read by its key, and a listing whose fetches pass the window reads every row', async () => {
    const store = await openStore(model, { driver: postgresDriver(pool, { schema, ...window }) });
    try { await readsEveryRow(store); }
    finally { await store.close(); }
  });
});
