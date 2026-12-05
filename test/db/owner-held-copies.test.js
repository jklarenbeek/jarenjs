//@ts-check
/**
 * @file A host-held store follows its thread's lease of its id across two
 * copies of this package (HOSTS.md): a program whose suite and product
 * resolve `@jarenjs/db` from their own installs loads it twice, and the held
 * store of one copy is still admitted only as the other copy's lease store
 * would be. The copy is the package's own sources, loaded from a second
 * place, so it shares no module with the first.
 */
import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const SUITE = { $model: '0.1', collections: { identities: collection() } };
const PRODUCT = { $model: '0.1', collections: { items: collection() } };
/** A refusal naming the holder that took the lease, for good. @param {string} owner */
const takenBy = (owner) => (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === owner && error.retryable === false;

/** The second copy, under the repository's own (ignored) `node_modules`, where its bare imports resolve. */
let copy = '';
/** @type {{ openStore: typeof openStore, nodeDriver: typeof nodeDriver }} */
let second;

describe('a held store follows its thread\'s lease from another copy of the package', () => {
  before(async () => {
    copy = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.jaren-db-copy-'));
    fs.cpSync(path.join(ROOT, 'packages', 'db', 'src'), path.join(copy, 'src'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'packages', 'db', 'package.json'), path.join(copy, 'package.json'));
    const [index, node] = await Promise.all([import(pathToFileURL(path.join(copy, 'src', 'index.js')).href),
      import(pathToFileURL(path.join(copy, 'src', 'drivers', 'node.js')).href)]);
    second = { openStore: index.openStore, nodeDriver: node.nodeDriver };
    assert.notEqual(second.openStore, openStore, 'the copy shares no module with the package');
  });
  after(() => { if (copy !== '') fs.rmSync(copy, { recursive: true, force: true }); });

  for (const [leaseCopy, heldCopy] of [['this copy', 'the other copy'], ['the other copy', 'this copy']]) {
    it(`a lease of ${leaseCopy}, a held store of ${heldCopy}: refused for good once another holder took the lease`, async () => {
      const { dbPath, cleanup } = tempDbPath();
      const leaseSide = leaseCopy === 'this copy' ? { openStore, nodeDriver } : second;
      const heldSide = heldCopy === 'this copy' ? { openStore, nodeDriver } : second;
      const clock = { offset: 0 };
      const lease = await leaseSide.openStore(SUITE, { driver: leaseSide.nodeDriver(), path: dbPath, namespace: 'suite',
        owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + clock.offset } });
      const held = await heldSide.openStore(PRODUCT, { driver: heldSide.nodeDriver(), path: dbPath, namespace: 'product',
        owner: { held: true, id: 'A' } });
      try {
        await held.collection('items').insert({ id: 'before' });
        clock.offset = 5000;
        const other = await openStore(SUITE, { driver: nodeDriver(), path: dbPath, namespace: 'suite',
          owner: { id: 'B', leaseMs: 1000 }, runtime: { now: () => Date.now() + 3_600_000 } });
        try { await assert.rejects(held.collection('items').insert({ id: 'after' }), takenBy('B')); }
        finally { await other.close(); }
      }
      finally {
        await held.close().catch(() => undefined);
        await lease.close().catch(() => undefined);
        cleanup();
      }
    });
  }

  it('a lease store of one copy closing leaves the entry a lease store of the other copy registered since', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      // the first lease store, of this copy, lapses; one of the other copy takes the file under the
      // same id and registers it; the first, waking, closes after it
      const first = await openStore(SUITE, { driver: nodeDriver(), path: dbPath, namespace: 'suite', owner: { id: 'A', leaseMs: 1000 } });
      const lease = await second.openStore(SUITE, { driver: second.nodeDriver(), path: dbPath, namespace: 'suite',
        owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + 3_600_000 } });
      await first.close();
      const held = await openStore(PRODUCT, { driver: nodeDriver(), path: dbPath, namespace: 'product', owner: { held: true, id: 'A' } });
      try {
        await held.collection('items').insert({ id: 'x' });
        await lease.close();
        // the held store found the second lease store, and refuses once it closed
        await assert.rejects(held.collection('items').get('x'), (/** @type {any} */ error) => error.code === 'JD2061'
          && /closed/.test(error.reason));
      }
      finally {
        await held.close().catch(() => undefined);
        await lease.close().catch(() => undefined);
      }
    }
    finally { cleanup(); }
  });
});
