//@ts-check
/**
 * @file A write of `store.sync`, which answers a value, beside another
 * store's transaction of the same SQLite file and thread (MODEL-FORMAT §4):
 * it cannot wait for that transaction, which needs the thread to go on, so
 * it is refused at once where the transaction is known to hold the file's
 * write lock — begun immediate, or a statement of it changed a row — and
 * waits on the thread otherwise, since the lock may be another process's.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

import { openStore } from '@jarenjs/db';
import { tempDbPath } from './helpers.js';

const bun = !!process.versions.bun;
const driver = async () => (bun ? (await import('@jarenjs/db/bun')).bunDriver() : (await import('@jarenjs/db/node')).nodeDriver());

const MODEL = { $model: '0.1',
  collections: { items: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n: { type: 'integer' } } } } },
  entities: { Note: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string', 'x-entity': { key: true } }, text: { type: 'string' } } } } } };
/** Every write of the surface that answers a value. @type {Array<[string, (store: any, id: string) => any]>} */
const WRITES = [
  ['insert', (store, id) => store.sync.collection('items').insert({ id })],
  ['put', (store, id) => store.sync.collection('items').put({ id, n: 1 })],
  ['patch', (store) => store.sync.collection('items').patch('one', [{ op: 'add', path: '/n', value: 2 }])],
  ['delete', (store) => store.sync.collection('items').delete('one')],
  ['a create', (store, id) => store.sync.entity('Note').create({ id, text: 'x' })],
  ['a saveChanges', (store, id) => { store.entity('Note').add({ id, text: 'x' }); return store.sync.saveChanges(); }],
  ['a relational update', (store) => store.sync.relational.execute({ op: 'update', table: 'Note', set: { text: 'y' }, where: 1 })],
  ['a transaction', (store, id) => store.sync.transaction((/** @type {any} */ tx) => tx.sync.collection('items').put({ id }))],
  ['an immediate transaction', (store, id) => store.sync.transaction((/** @type {any} */ tx) => tx.sync.collection('items').put({ id }), { mode: 'immediate' })],
];
const READS = [
  (/** @type {any} */ store) => store.sync.collection('items').get('one'),
  (/** @type {any} */ store) => store.sync.entity('Note').get('none'),
  (/** @type {any} */ store) => store.sync.transaction((/** @type {any} */ tx) => tx.sync.collection('items').all()),
];

/** Stores of namespaces `a` and `b` over one fresh file. @param {(a: any, b: any, path: string) => Promise<void>} body @param {number} [busyTimeout] */
async function twoStores(body, busyTimeout = 3000) {
  const { dbPath, cleanup } = tempDbPath();
  const stores = [];
  try {
    for (const namespace of ['a', 'b']) stores.push(await openStore(MODEL, { driver: await driver(), path: dbPath, busyTimeout, namespace }));
    await stores[0].collection('items').insert({ id: 'one' });
    await body(stores[0], stores[1], dbPath);
  }
  finally {
    for (const store of stores) await store.close();
    cleanup();
  }
}

/** What a call answered or threw, and how long it took. @param {() => any} call */
function timed(call) {
  const started = performance.now();
  /** @type {any} */
  let error;
  try { call(); }
  catch (thrown) { error = thrown; }
  return { error, elapsed: performance.now() - started };
}

/** `holder`'s transaction, its lock taken by `take`, open while `meanwhile` runs. @param {any} holder @param {(tx: any) => any} take @param {() => any} meanwhile @param {any} [options] */
const holding = (holder, take, meanwhile, options = undefined) => holder.transaction(async (/** @type {any} */ tx) => {
  await take(tx);
  await new Promise((resolve) => setImmediate(resolve));
  await meanwhile();
}, options);

describe('a write that answers a value beside another store\'s transaction of the thread', () => {
  for (const [how, take, options] of /** @type {[string, (tx: any) => any, any][]} */ ([
    ['a deferred one that wrote', (tx) => tx.collection('items').put({ id: 'held' }), undefined],
    ['an immediate one', () => undefined, { mode: 'immediate' }]])) {
    it(`is refused at once, naming it: ${how}`, async () => {
      await twoStores(async (a, b) => {
        await holding(b, take, () => {
          for (const [what, write] of WRITES) {
            const { error, elapsed } = timed(() => write(a, `during ${what}`));
            assert.equal(error?.code, 'JD2005', `${what}: ${error?.stack}`);
            assert.equal(error.class, 'busy', what);
            assert.equal(error.retryable, true, what);
            assert.match(error.message, /a transaction of the store of namespace 'b' holds the write lock on the same file in this thread/, what);
            assert.ok(elapsed < 500, `${what} was refused after ${Math.round(elapsed)} ms`);
          }
          for (const read of READS) read(a);
        }, options);
        assert.deepEqual(await a.collection('items').all(), [{ id: 'one' }]);
        // once it ended, the unit of work the refused saveChanges kept is saved too
        for (const [what, write] of WRITES) write(a, `after ${what}`);
        assert.equal((await a.collection('items').all()).length, 4);
        assert.deepEqual((await a.entity('Note').asNoTracking().load()).map((/** @type {any} */ note) => note.id).sort(),
          ['after a create', 'after a saveChanges', 'during a saveChanges']);
      });
    });
  }

  it('runs beside one that only read, and one whose write was rolled back with its savepoint never waits long', async () => {
    await twoStores(async (a, b) => {
      let at = 0;
      await holding(b, (tx) => tx.collection('items').get('none'), () => {
        for (const [, write] of WRITES.slice(0, 2)) write(a, `beside ${at++}`);
      });
      assert.equal((await a.collection('items').all()).length, 3);
      // a savepoint rolled back keeps the transaction's lock
      await holding(b, (tx) => tx.transaction(async (/** @type {any} */ inner) => {
        await inner.collection('items').put({ id: 'gone' });
        throw new Error('rolled back');
      }).catch(() => undefined), () => {
        const { error, elapsed } = timed(() => WRITES[0][1](a, 'refused'));
        assert.match(String(error?.message), /holds the write lock on the same file in this thread/);
        assert.ok(elapsed < 500);
      });
    });
  });

  it('forgets what an earlier transaction of the other store wrote', async () => {
    await twoStores(async (a, b) => {
      for (const mode of ['deferred', 'immediate']) {
        await b.transaction((/** @type {any} */ tx) => tx.collection('items').put({ id: mode }), { mode });
        await holding(b, (tx) => tx.collection('items').get('none'), () => WRITES[1][1](a, mode));
      }
      assert.equal((await a.collection('items').all()).length, 3);
    });
  });

  it('waits on the thread for another process\'s lock, whatever the thread holds open', { skip: bun }, async () => {
    await twoStores(async (a, b, path) => {
      // what the other store's last transaction wrote says nothing of its next one
      await b.transaction((/** @type {any} */ tx) => tx.collection('items').put({ id: 'before' }));
      const process_ = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1]);
db.exec('BEGIN IMMEDIATE');
process.stdout.write('held\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, 250);`, path], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = new Promise((resolve) => process_.on('close', resolve));
      await holding(b, (tx) => tx.collection('items').get('none'), async () => {
        await new Promise((resolve) => process_.stdout.once('data', resolve));
        const { error, elapsed } = timed(() => a.sync.collection('items').insert({ id: 'waited' }));
        assert.equal(error, undefined, String(error?.stack));
        assert.ok(elapsed > 50, `it waited ${Math.round(elapsed)} ms`);
      });
      await exited;
    });
  });
});
