//@ts-check
/**
 * @file A migration run beside a store's open transaction of the same SQLite
 * file and thread (MIGRATION-FORMAT, MODEL-FORMAT §4): the run waits for the
 * transaction's end without holding the thread that transaction needs to
 * commit — each link, an atomic run, the notice's announcement, the owner's
 * lease and an adoption — and is refused, busy, past its own busy timeout.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { adoptMigrationHistory, migrate, migrationHistory, migrationStatus, openStore, planMigration, sqliteDialect } from '@jarenjs/db';
import { tempDbPath } from './helpers.js';
import { legacy, seedLegacy } from './migration-identity-helpers.js';

const bun = !!process.versions.bun;
const driver = async () => (bun ? (await import('@jarenjs/db/bun')).bunDriver() : (await import('@jarenjs/db/node')).nodeDriver());

/** @param {string[]} members */
const model = (members) => ({ $model: '0.1', collections: { items: { key: '/id',
  schema: { type: 'object', properties: Object.fromEntries(['id', ...members].map((name) => [name, { type: 'string' }])) },
  indexes: members.map((name) => ({ name: `by_${name}`, path: `$.${name}` })) } } });
const M0 = model([]), M1 = model(['a']), M2 = model(['a', 'b']);
/** A link whose documents need no change. @param {any} from @param {any} to @param {string} id */
const link = (from, to, id) => {
  const { migration } = planMigration(from, to, { id, dialect: sqliteDialect });
  return { ...migration, steps: migration.steps.filter((/** @type {any} */ step) => step.draft !== true) };
};
const L1 = link(M0, M1, '1'), L2 = link(M1, M2, '2');
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The longest time the event loop stood still. */
function longestGap() {
  let last = performance.now(), gap = 0;
  const look = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; };
  const timer = setInterval(look, 10);
  return () => { clearInterval(timer); look(); return gap; };
}

/**
 * A store of the default namespace on a fresh file holds its write lock in a
 * transaction for `ms`, and `run` begins meanwhile against the file, whose
 * namespace `m` a store on M0 created.
 * @param {(path: string) => any} run @param {{ ms?: number, before?: (path: string) => any }} [how]
 */
async function beside(run, { ms = 300, before } = {}) {
  const { dbPath, cleanup } = tempDbPath();
  const other = await openStore(M0, { driver: await driver(), path: dbPath });
  try {
    await (await openStore(M0, { driver: await driver(), path: dbPath, namespace: 'm' })).close();
    await before?.(dbPath);
    /** @type {string[]} */
    const order = [];
    const held = Promise.withResolvers();
    const holder = other.transaction(async (/** @type {any} */ tx) => {
      await tx.collection('items').put({ id: 'held' });
      held.resolve(undefined);
      await sleep(ms);
      order.push('holder');
    });
    await held.promise;
    const gap = longestGap();
    const started = performance.now();
    const outcome = await Promise.resolve(run(dbPath)).then((value) => ({ value }), (error) => ({ error }));
    order.push('run');
    const elapsed = performance.now() - started;
    await holder;
    return { .../** @type {any} */ (outcome), order, elapsed, gap: gap(), status: await migrationStatus({ driver: await driver(), path: dbPath, namespace: 'm' }, [L1, L2]) };
  }
  finally {
    await other.close();
    cleanup();
  }
}

/** It ran after the transaction, the loop turning meanwhile. @param {any} run */
const waitedTurning = (run) => {
  assert.equal(run.error, undefined, String(run.error?.stack));
  assert.deepEqual(run.order, ['holder', 'run']);
  assert.ok(run.gap < 250, `the loop stood still ${Math.round(run.gap)} ms`);
  assert.ok(run.elapsed < 3000, `it took ${Math.round(run.elapsed)} ms`);
};
const target = async (/** @type {string} */ path, /** @type {any} */ rest = {}) => ({ driver: await driver(), path, namespace: 'm', ...rest });

describe('a migration run beside a store\'s transaction of its thread', () => {
  for (const [what, options] of /** @type {[string, any][]} */ ([['link by link', {}], ['atomic', { atomic: true }], ['with notice', { notice: { everyMs: 50 } }],
    ['with the owner\'s lease', { owner: { id: 'm1' } }], ['with the namespace\'s own lease', { owner: { id: 'm1', scope: 'namespace' } }]])) {
    it(`waits for its end without holding the thread: ${what}`, async () => {
      const run = await beside(async (path) => migrate(await target(path), [L1, L2], { baseline: M0, model: M2, ...options }));
      waitedTurning(run);
      assert.deepEqual(run.value.applied, ['1', '2']);
      assert.equal(run.status.pending.length, 0);
    });
  }

  it('waits to adopt a history', async () => {
    /** @type {any} */
    let observed;
    const old = legacy('old', [], M0);
    const run = await beside(async (path) => adoptMigrationHistory({ driver: await driver(), path }, [old], { observed, model: M0 }), {
      before: async (path) => {
        const connection = await (await driver()).open(path, {});
        try {
          await seedLegacy(connection, [old]);
          observed = await migrationHistory({ connection });
        }
        finally { await connection.close(); }
      },
    });
    waitedTurning(run);
    assert.deepEqual(run.value, { adopted: 1, unchanged: 0 });
  });

  it('is refused, busy, past its own busy timeout, naming the transaction, the loop turning and nothing run', async () => {
    const run = await beside(async (path) => migrate(await target(path, { busyTimeout: 100 }), [L1, L2], { baseline: M0, model: M2 }));
    assert.equal(run.error?.code, 'JD0023', String(run.error?.stack));
    assert.equal(run.error.class, 'busy');
    assert.equal(run.error.retryable, true);
    assert.match(run.error.message, /the run waited 100 ms for a transaction of another store on the same file in this thread/);
    assert.deepEqual(run.order, ['run', 'holder']);
    assert.ok(run.gap < 90, `the loop stood still ${Math.round(run.gap)} ms`);
    assert.equal(run.status.pending.length, 2);
  });

  it('runs at once beside a transaction that holds no lock, and on a file no other store of the thread has', async () => {
    const { dbPath, cleanup } = tempDbPath();
    const other = await openStore(M0, { driver: await driver(), path: dbPath });
    try {
      await (await openStore(M0, { driver: await driver(), path: dbPath, namespace: 'm' })).close();
      await other.transaction(async (/** @type {any} */ tx) => {
        await tx.collection('items').get('none');
        assert.deepEqual((await migrate(await target(dbPath), [L1], { baseline: M0, model: M1 })).applied, ['1']);
      });
      assert.deepEqual((await migrate(await target(dbPath), [L1, L2], { baseline: M0, model: M2 })).applied, ['2']);
    }
    finally {
      await other.close();
      cleanup();
    }
  });
});
