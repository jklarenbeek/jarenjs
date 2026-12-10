//@ts-check
/**
 * @file A deferred transaction of a host-held store with `check: 'lease'`
 * on SQLite reads the lease row once its first statement ran, in the
 * transaction's own snapshot (HOSTS.md, MODEL-FORMAT §5.1): another
 * connection's commit before its first write — the lease's renewal among
 * them — no longer refuses that write busy, a first write reads the row
 * under the write lock it took, a first read takes no write lock, and a
 * body that runs no statement reads the row at its end. A takeover the
 * row shows refuses the transaction for good, and nothing it wrote lands.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';
import { adaptBunDatabase } from '@jarenjs/db/bun';
import { tempDbPath, BunShapedDatabase } from './helpers.js';

const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const SUITE = { $model: '0.1', collections: { identities: collection() } };
const PRODUCT = { $model: '0.1', collections: { items: collection() } };
/** Each host the product's store runs on; `buffered`'s statements have no lazy iterator, so a cursor reads them all. */
const HOSTS = /** @type {const} */ ({ node: () => ({ driver: nodeDriver() }), worker: () => ({ driver: nodeWorkerDriver() }),
  pool: () => ({ driver: nodeWorkerPoolDriver(), reads: 'parallel' }),
  buffered: (/** @type {string} */ path) => ({ driver: /** @type {any} */ ({ name: 'bun-shaped', open: () => adaptBunDatabase(new BunShapedDatabase(path)) }) }) });

/**
 * A file with the suite's lease of id A, a product store held as A that
 * checks the lease, and a plain connection that commits beside them.
 * @param {keyof typeof HOSTS} host
 * @param {(world: { path: string, product: any, other: DatabaseSync }) => Promise<void>} body
 * @param {object} [more] - the product store's other options
 */
async function onHeldFile(host, body, more = {}) {
  const { dbPath: path, cleanup } = tempDbPath();
  const lease = await openStore(SUITE, { driver: nodeWorkerDriver(), path, namespace: 'suite', owner: { id: 'A', leaseMs: 60_000 } });
  const product = await openStore(PRODUCT, { ...HOSTS[host](path), ...more, path, namespace: 'product', owner: { held: true, id: 'A', check: 'lease' } });
  const other = new DatabaseSync(path);
  other.exec('PRAGMA busy_timeout = 0; CREATE TABLE beside (n INTEGER)');
  try { await body({ path, product, other }); }
  finally {
    other.close();
    await product.close().catch(() => undefined);
    await lease.close().catch(() => undefined);
    cleanup();
  }
}
/** Another program that takes the file over as B, its clock past A's lease. @param {string} path */
const takeOver = (path) => openStore(SUITE, { driver: nodeWorkerDriver(), path, namespace: 'suite',
  owner: { id: 'B', leaseMs: 60_000 }, runtime: { now: () => Date.now() + 3_600_000 } });
const takenByB = (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === false && error.owner === 'B';
/** @param {DatabaseSync} other @param {string} key */
const landed = (other, key) => /** @type {any} */ (other.prepare('SELECT count(*) AS n FROM "product__items" WHERE "key" = ?').get(key)).n;

describe('a deferred transaction of a held store that checks the lease', () => {
  for (const host of /** @type {const} */ (['node', 'worker'])) {
    it(`writes after another connection committed before its first write (${host})`, () => onHeldFile(host, async ({ product, other }) => {
      await product.transaction(async (/** @type {any} */ tx) => {
        other.exec('INSERT INTO beside VALUES (1)');
        await tx.collection('items').insert({ id: 'after-commit' });
      });
      assert.equal(landed(other, 'after-commit'), 1);
    }));

    it(`is refused for good when its first write finds the lease taken over, and writes nothing (${host})`, () => onHeldFile(host, async ({ path, product, other }) => {
      let reached = false;
      const taker = await (async () => {
        let store;
        await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
          store = await takeOver(path);
          await tx.collection('items').insert({ id: 'inside' });
          reached = true;
        }), takenByB);
        return /** @type {any} */ (store);
      })();
      try {
        assert.equal(reached, false, 'the write is refused before its answer reaches the body');
        assert.equal(landed(other, 'inside'), 0);
        await assert.rejects(product.collection('items').insert({ id: 'later' }), takenByB);
      }
      finally { await taker.close(); }
    }));
  }

  for (const host of /** @type {const} */ (['node', 'worker'])) {
    for (const [how, write] of /** @type {const} */ ([
      ['caught', async (/** @type {any} */ tx) => { await tx.collection('items').insert({ id: 'inside' }).catch(() => undefined); }],
      ['not waited for', async (/** @type {any} */ tx) => { tx.collection('items').insert({ id: 'inside' }).catch(() => undefined); }],
    ])) {
      it(`ends refused when the body's first write after a takeover is ${how}, and writes nothing (${host})`, () => onHeldFile(host, async ({ path, product, other }) => {
        /** @type {any} */
        let taker;
        try {
          await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
            taker = await takeOver(path);
            await write(tx);
          }), takenByB);
          assert.equal(landed(other, 'inside'), 0);
        }
        finally { await taker?.close(); }
      }));
    }
  }

  it('raises a caught retryable refusal at its own end only, never at a later transaction\'s', () => onHeldFile('node', async ({ product, other }) => {
    const { expires } = /** @type {any} */ (other.prepare('SELECT "expires_at" AS expires FROM "_jaren_owner"').get());
    await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
      other.exec('UPDATE "_jaren_owner" SET "expires_at" = 0');
      await tx.collection('items').insert({ id: 'lapsed' }).catch(() => undefined);
    }), (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true);
    // a body that failed on its own after it caught the refusal ends with its own failure
    await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
      await tx.collection('items').insert({ id: 'lapsed' }).catch(() => undefined);
      throw new Error('its own failure');
    }), /its own failure/);
    other.prepare('UPDATE "_jaren_owner" SET "expires_at" = ?').run(expires);
    await product.transaction(async (/** @type {any} */ tx) => { await tx.collection('items').insert({ id: 'live' }); });
    assert.deepEqual([landed(other, 'lapsed'), landed(other, 'live')], [0, 1]);
  }));

  it('with capture on, reads the lease at the end of a body that ran no statement', () => onHeldFile('node', async ({ path, product }) => {
    /** @type {any} */
    let taker;
    try {
      await assert.rejects(product.transaction(async () => { taker = await takeOver(path); }), takenByB);
    }
    finally { await taker?.close(); }
  }, { capture: true }));

  it('takes no write lock with a first read, and reads the lease in that read\'s snapshot', () => onHeldFile('node', async ({ path, product, other }) => {
    await product.transaction(async (/** @type {any} */ tx) => {
      assert.equal(await tx.collection('items').get('none'), undefined);
      other.exec('BEGIN IMMEDIATE; INSERT INTO beside VALUES (1); COMMIT');
    });
    await product.collection('items').insert({ id: 'stored' });
    /** @type {any} */
    let taker;
    /** @type {unknown[]} */
    const seen = [];
    try {
      await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
        taker = await takeOver(path);
        seen.push(await tx.collection('items').get('stored'));
      }), takenByB);
      assert.deepEqual(seen, []);
    }
    finally { await taker?.close(); }
  }));

  for (const host of /** @type {const} */ (['node', 'buffered'])) {
    it(`checks a first cursor before it opens: no row of it reaches the body (${host})`, () => onHeldFile(host, async ({ path, product }) => {
      await product.collection('items').insert({ id: 'stored' });
      /** @type {any} */
      let taker;
      /** @type {unknown[]} */
      const seen = [];
      try {
        await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
          taker = await takeOver(path);
          for await (const doc of tx.collection('items').query('$[*]')) seen.push(doc);
        }), takenByB);
        assert.deepEqual(seen, []);
      }
      finally { await taker?.close(); }
    }));
  }

  it('leaves the check to the transaction\'s own statement while a parallel read runs beside it', () => onHeldFile('pool', async ({ path, product, other }) => {
    await product.collection('items').insert({ id: 'stored' });
    // a read the transaction does not own: started outside its extent, on a reader of the pool
    /** @type {(value?: unknown) => void} */
    let go = () => undefined;
    const reading = new Promise((resolve) => { go = resolve; }).then(() => product.collection('items').get('stored'));
    /** @type {any} */
    let taker;
    try {
      await assert.rejects(product.transaction(async (/** @type {any} */ tx) => {
        go();
        assert.deepEqual(await reading, { id: 'stored' });
        taker = await takeOver(path);
        await tx.collection('items').insert({ id: 'beside-read' });
      }), takenByB);
      assert.equal(landed(other, 'beside-read'), 0);
    }
    finally { await taker?.close(); }
  }));

  it('drops the check of a body that failed before any statement', () => onHeldFile('node', async ({ product, other }) => {
    await assert.rejects(product.transaction(async () => { throw new Error('before any statement'); }), /before any statement/);
    other.exec('INSERT INTO beside VALUES (1)');
    await product.collection('items').insert({ id: 'next-call' });
    assert.equal(landed(other, 'next-call'), 1);
  }));

  it('reads the lease at the end of a body that ran no statement', () => onHeldFile('node', async ({ path, product }) => {
    /** @type {any} */
    let taker;
    try {
      await assert.rejects(product.transaction(async () => { taker = await takeOver(path); }), takenByB);
    }
    finally { await taker?.close(); }
  }));

  it('on the synchronous surface: writes after another connection\'s commit, and is refused once the lease was taken over', () => onHeldFile('node', async ({ path, product, other }) => {
    product.sync.transaction((/** @type {any} */ tx) => {
      other.exec('INSERT INTO beside VALUES (1)');
      tx.sync.collection('items').insert({ id: 'sync-after-commit' });
    });
    assert.equal(landed(other, 'sync-after-commit'), 1);
    const taker = await takeOver(path);
    try {
      assert.throws(() => product.sync.transaction((/** @type {any} */ tx) => { tx.sync.collection('items').insert({ id: 'sync-inside' }); }), takenByB);
      assert.equal(landed(other, 'sync-inside'), 0);
    }
    finally { await taker.close(); }
  }));
});
