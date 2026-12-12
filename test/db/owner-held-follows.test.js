//@ts-check
/**
 * @file A host-held store follows its thread's lease of its own id
 * (MODEL-FORMAT §5.1): where a lease store of the same id holds the same file
 * in the same thread, every call of the held store is admitted only as that
 * store's would be. After a freeze the first call — a held write — renews the
 * lease first and is refused `JD2061` for good once another holder took it,
 * or took it and went; a held store whose lease store closed refuses too.
 * The lease store tells the host once through `onLost`, and its close never
 * touches the new holder's row.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';
import { nodeProcessDriver } from '@jarenjs/db/node-process';

/** The Bun binding, read only under Bun. */
const bunDriver = process.versions.bun ? (await import('@jarenjs/db/bun')).bunDriver : () => null;
import * as nodePath from 'node:path';
import { symlinkOrSkip, tempDbPath } from './helpers.js';

const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const SUITE = { $model: '0.1', collections: { identities: collection() } };
const PRODUCT = { $model: '0.1', collections: { items: collection() } };

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};
/** The lease row as another connection reads it. @param {string} path */
const leaseRow = (path) => {
  const db = new DatabaseSync(path);
  try { return db.prepare('SELECT "owner" AS owner, "expires_at" AS at FROM "_jaren_owner"').get() ?? null; }
  finally { db.close(); }
};
/** A refusal naming the holder that took the lease, for good. @param {string | null} owner */
const takenBy = (owner) => (/** @type {any} */ error) => error.code === 'JD2061' && error.owner === owner && error.retryable === false;

/** The suite's lease store and a product's held store of its id on one file, the lease's clock movable. @param {string} path @param {any} [more] */
async function suiteAndProduct(path, more = {}) {
  const clock = { offset: 0 };
  /** @type {any[]} */
  const told = [];
  const lease = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite',
    owner: { id: 'A', leaseMs: 1000, onLost: (holder) => { told.push(holder); }, ...more },
    runtime: { now: () => Date.now() + clock.offset } });
  const held = await openStore(PRODUCT, { driver: nodeDriver(), path, namespace: 'product', owner: { held: true, id: 'A' } });
  return { lease, held, clock, told };
}

describe('a held store follows its thread\'s lease of its id', () => {
  it('refuses its first write after a freeze in which another holder took the lease, and the lease store tells the host once', () => onFile(async (path) => {
    const { lease, held, clock, told } = await suiteAndProduct(path);
    await held.collection('items').insert({ id: 'before' });
    // frozen past the lease: another suite, its clock an hour ahead, takes it
    clock.offset = 5000;
    const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
      runtime: { now: () => Date.now() + 3_600_000 } });
    try {
      // the first call on waking is the product's write: it renews the lease first, finds B, and runs nothing
      await assert.rejects(held.collection('items').insert({ id: 'after' }), takenBy('B'));
      // the refusal says the lease's own reason first, the new holder named near its start
      await assert.rejects(held.collection('items').get('before'), (/** @type {any} */ error) => takenBy('B')(error)
        && error.reason.indexOf("'B'") < 80 && error.reason.endsWith("(this host-held store follows its thread's lease of 'A')"));
      await assert.rejects(lease.collection('identities').get('x'), takenBy('B'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(told.map((holder) => holder.owner), ['B'], 'onLost once, naming the new holder');
      // the lost store's close leaves B's row as it was
      const row = leaseRow(path);
      await lease.close();
      await held.close();
      assert.deepEqual(leaseRow(path), row);
      assert.equal(/** @type {any} */ (row).owner, 'B');
      assert.equal(await other.collection('identities').get('x'), undefined);
    }
    finally { await other.close(); }
  }));

  it('refuses for good when the other holder took the lease and went before the freeze ended', () => onFile(async (path) => {
    const { lease, held, clock, told } = await suiteAndProduct(path);
    clock.offset = 5000;
    const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
      runtime: { now: () => Date.now() + 3_600_000 } });
    await other.collection('identities').insert({ id: 'b' });
    await other.close();
    await assert.rejects(held.collection('items').insert({ id: 'after' }), takenBy(null));
    await assert.rejects(held.collection('items').get('after'), takenBy(null));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(told.length, 1);
    await lease.close();
    await held.close();
  }));

  it('refuses for good once its lease store closed; a held store with no lease beside it holds the file on the host\'s word', () => onFile(async (path) => {
    const { lease, held } = await suiteAndProduct(path);
    await held.collection('items').insert({ id: 'a' });
    await lease.close();
    await assert.rejects(held.collection('items').insert({ id: 'b' }), takenBy(null));
    await held.close();
    const alone = await openStore(PRODUCT, { driver: nodeDriver(), path, namespace: 'product', owner: { held: true, id: 'A' } });
    await alone.collection('items').insert({ id: 'c' });
    await alone.close();
  }));

  it('renews a lapsed lease for a held call while no one took it, and the call runs', () => onFile(async (path) => {
    const { lease, held, clock, told } = await suiteAndProduct(path);
    clock.offset = 5000;
    await held.collection('items').insert({ id: 'woke' });
    assert.equal((await held.collection('items').get('woke'))?.id, 'woke');
    assert.equal(told.length, 0);
    await lease.close();
    await held.close();
  }));

  it('refuses, retryable, while the lapsed lease cannot renew, and runs once it can', () => onFile(async (path) => {
    const { lease, held, clock } = await suiteAndProduct(path, {});
    clock.offset = 5000;
    const writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA busy_timeout = 0');
      writer.exec('BEGIN IMMEDIATE');
      await assert.rejects(held.collection('items').insert({ id: 'blocked' }),
        (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === true && /lapsed/.test(error.message));
      writer.exec('ROLLBACK');
    }
    finally { writer.close(); }
    await held.collection('items').insert({ id: 'later' });
    assert.equal((await held.collection('items').get('later'))?.id, 'later');
    await lease.close();
    await held.close();
  }));

  it('reads onLost as a function of a lease only, and ignores one that throws', () => onFile(async (path) => {
    const refused = (/** @type {any} */ owner) => assert.rejects(openStore(SUITE, { driver: nodeDriver(), path, owner }),
      (/** @type {any} */ error) => error.code === 'JD0009');
    await refused({ held: true, id: 'A', onLost: () => null });
    await refused({ id: 'A', onLost: 'log' });
    const { lease, held, clock } = await suiteAndProduct(path, { onLost: () => { throw new Error('the host\'s own'); } });
    clock.offset = 5000;
    const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
      runtime: { now: () => Date.now() + 3_600_000 } });
    await assert.rejects(lease.collection('identities').get('x'), takenBy('B'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await other.close();
    await lease.close();
    await held.close();
  }));
});

/** The drivers a store of the one file may run its SQL through, each naming the file by its device and inode:
 * under Bun, `node:sqlite` beside `bun:sqlite`, as a Bun program whose suite and products chose apart. */
const HOSTS = /** @type {[string, () => any][]} */ (process.versions.bun
  ? [['node:sqlite in this thread', () => nodeDriver()],
    ['bun:sqlite in this thread', () => bunDriver()]]
  : [['node:sqlite in this thread', () => nodeDriver()],
    ['a worker thread', () => nodeWorkerDriver()],
    ['a worker pool', () => nodeWorkerPoolDriver()],
    ['a supervised process', () => nodeProcessDriver()]]);

describe('a held store follows its thread\'s lease whichever driver either store runs its SQL through', () => {
  for (const [leaseHost, leaseDriver] of HOSTS) for (const [heldHost, heldDriver] of HOSTS) {
    if (leaseHost === heldHost && leaseHost === HOSTS[0][0]) continue;
    it(`a lease over ${leaseHost}, the held store over ${heldHost}: refused for good once another holder took the lease`, () => onFile(async (path) => {
      const clock = { offset: 0 };
      const lease = await openStore(SUITE, { driver: /** @type {any} */ (leaseDriver)(), path, namespace: 'suite',
        owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + clock.offset } });
      const held = await openStore(PRODUCT, { driver: /** @type {any} */ (heldDriver)(), path, namespace: 'product',
        owner: { held: true, id: 'A' } });
      try {
        await held.collection('items').insert({ id: 'before' });
        clock.offset = 5000;
        const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
          runtime: { now: () => Date.now() + 3_600_000 } });
        // Opening B yields to timers: A may renew before B takes the row.
        // Wake past that renewal too, so the first held call must recheck it.
        clock.offset += 5000;
        try { await assert.rejects(held.collection('items').insert({ id: 'after' }), takenBy('B')); }
        finally { await other.close(); }
      }
      finally {
        await held.close().catch(() => undefined);
        await lease.close().catch(() => undefined);
      }
    }));
  }
});

describe('a held store follows its thread\'s lease of the same file however the path to it is spelled', () => {
  for (const [heldHost, heldDriver] of HOSTS.slice(0, 2)) {
    it(`over ${heldHost}: through a symbolic link to the data directory, and through a path with a ./ in it`, (t) => onFile(async (path) => {
      const dir = nodePath.dirname(path);
      const link = `${dir}-link`;
      if (!symlinkOrSkip(t, dir, link)) return;
      try {
        const spellings = [nodePath.join(link, nodePath.basename(path)), `${dir}${nodePath.sep}.${nodePath.sep}${nodePath.basename(path)}`];
        const clock = { offset: 0 };
        const lease = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite',
          owner: { id: 'A', leaseMs: 1000 }, runtime: { now: () => Date.now() + clock.offset } });
        const held = await Promise.all(spellings.map((spelled) => openStore(PRODUCT, { driver: /** @type {any} */ (heldDriver)(),
          path: spelled, namespace: 'product', owner: { held: true, id: 'A' } })));
        try {
          for (const store of held) await store.collection('items').get('x');
          clock.offset = 5000;
          const other = await openStore(SUITE, { driver: nodeDriver(), path, namespace: 'suite', owner: { id: 'B', leaseMs: 1000 },
            runtime: { now: () => Date.now() + 3_600_000 } });
          try { for (const store of held) await assert.rejects(store.collection('items').insert({ id: 'after' }), takenBy('B')); }
          finally { await other.close(); }
        }
        finally {
          for (const store of held) await store.close().catch(() => undefined);
          await lease.close().catch(() => undefined);
        }
      }
      finally { fs.rmSync(link, { force: true }); }
    }));
  }
});
