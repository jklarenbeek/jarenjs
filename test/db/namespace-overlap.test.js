//@ts-check
/**
 * @file Namespaces whose names overlap as words (`a` and `a_b`) share one
 * file with the default namespace, each holding a collection `item`: a
 * name's namespace is its prefix up to the first `__`, so `a_b__item` is
 * never `a`'s and `a__item` never `a_b`'s. Each namespace's status, drift and
 * introspection read only its own objects; a move into `a` is not refused
 * for `a_b`'s objects; `dropNamespace('a')` leaves every object of `a_b` and
 * of the default namespace, and `dropNamespace` without a namespace is
 * refused before the file is opened.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import nodePath from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dropNamespace, migrate, migrationStatus, moveIntoNamespace, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id',
  indexes: [{ name: 'byId', path: '$.id' }] });
const ITEM = { $model: '0.1', collections: { item: collection() } };
const GENESIS = planModelMigration(ITEM, ITEM, { dialect: sqliteDialect, id: '0000-genesis' }).migration;
const ids = [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }];

/** Every object's name in the file, the engine's sequence table aside. @param {string} path */
const namesIn = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT name FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY name").all().map((row) => String(row.name)); }
  finally { db.close(); }
};

/** Run `body` over a directory of its own. @param {(files: { source: string, target: string }) => Promise<void>} body */
const onFiles = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body({ source: nodePath.join(nodePath.dirname(dbPath), 'product.db'), target: dbPath }); }
  finally { cleanup(); }
};

/** Open `ITEM` in `namespace` (the default one when undefined), insert `id`, record the genesis. @param {string} path @param {string | undefined} namespace @param {string} id */
async function seed(path, namespace, id) {
  const target = { driver: nodeDriver(), path, ...(namespace === undefined ? {} : { namespace }) };
  const store = await openStore(ITEM, target);
  try { await store.collection('item').insert({ id }); }
  finally { await store.close(); }
  await migrate(target, [GENESIS], { baseline: ITEM, model: ITEM });
  return target;
}

describe('namespaces whose names overlap as words', () => {
  it('each read only their own objects beside the default namespace', () => onFiles(async ({ target: path }) => {
    const plain = await seed(path, undefined, 'plain'), a = await seed(path, 'a', 'in-a'), ab = await seed(path, 'a_b', 'in-a-b');
    for (const [target, id] of /** @type {const} */ ([[plain, 'plain'], [a, 'in-a'], [ab, 'in-a-b']])) {
      const status = await migrationStatus(target, [GENESIS], { model: ITEM });
      assert.deepEqual([status.applied, status.upToDate, status.drift], [['0000-genesis'], true, null], target.namespace ?? 'default');
      const store = await openStore(ITEM, target);
      try {
        assert.deepEqual(await store.collection('item').execute(ids), [id]);
        assert.deepEqual(Object.keys((await store.introspect()).model.collections), ['item'], target.namespace ?? 'default');
      }
      finally { await store.close(); }
    }
  }));

  it('moves into a beside a_b, and dropping a leaves a_b and the default namespace whole', () => onFiles(async ({ source, target: path }) => {
    await seed(path, undefined, 'plain');
    await seed(path, 'a_b', 'in-a-b');
    await seed(source, undefined, 'moved');
    const before = namesIn(path);
    const report = await moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path },
      { namespace: 'a', migration: GENESIS, baseline: ITEM });
    assert.equal(report.namespace, 'a');
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    const store = await openStore(ITEM, a);
    try { assert.deepEqual(await store.collection('item').execute(ids), ['moved']); }
    finally { await store.close(); }
    assert.ok(namesIn(path).some((name) => name.startsWith('a__')));
    await dropNamespace({ driver: nodeDriver(), path }, 'a');
    assert.deepEqual(namesIn(path), before);
    for (const [target, id] of /** @type {const} */ ([[{ driver: nodeDriver(), path }, 'plain'], [{ driver: nodeDriver(), path, namespace: 'a_b' }, 'in-a-b']])) {
      const kept = await openStore(ITEM, target);
      try { assert.deepEqual(await kept.collection('item').execute(ids), [id]); }
      finally { await kept.close(); }
    }
  }));

  it('refuses dropNamespace without a namespace before the file is opened', async () => {
    await assert.rejects(dropNamespace({ driver: nodeDriver(), path: '/nonexistent/never-opened.db' }, /** @type {any} */ (undefined)),
      { name: 'TypeError', message: /the default namespace is never dropped/ });
  });
});
