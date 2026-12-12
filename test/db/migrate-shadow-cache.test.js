//@ts-check
/**
 * @file A host's shadow cache (`createShadowCache`, `migrate({ shadowCache })`):
 * a store prepared through a chain another store was prepared through, with
 * the same inputs, does not replay the chain on the shadow again — its report
 * says so and the cache counts the hit — while every check of the real run
 * still runs. A replay that failed is never remembered, a change of what the
 * replay receives misses, a fixture always replays, and the cache keeps at
 * most `max` passed replays.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrationIdentity } from './migration-fixture.js';
import { openStore, migrate, migrationStatus, createShadowCache, createModelShape, planMigration, shapeHash, sqliteDialect } from '@jarenjs/db';
import { DatabaseSync } from 'node:sqlite';
import { nodeDriver } from '@jarenjs/db/node';
import { JarenValidator } from '@jarenjs/validate';
import { tempDbPath } from './helpers.js';
import { createShadowCache as createCache, referenceKey, shadowStateOf } from '../../packages/db/src/shadow-cache.js';

const compileSchema = (/** @type {any} */ schema) => {
  const validate = new JarenValidator({ collectErrors: true }).compile(schema);
  return (/** @type {any} */ doc) => validate(doc);
};
const V1 = { $model: '0.1', collections: { docs: { schema: { type: 'object', properties: { name: { type: 'string' } } }, key: '/id', indexes: [] } } };
const V2 = structuredClone(V1);
/** @type {any} */ (V2.collections.docs.schema.properties.name).maxLength = 3;
const V3 = structuredClone(V2);
/** @type {any} */ (V3.collections).notes = { schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] };
const REPAIR = { $migration: '0.2', identity: migrationIdentity(V1, V2), id: 'repair', from: shapeHash(V1), to: shapeHash(V2),
  steps: [{ kind: 'host', run: 'truncate', version: '1' }] };
const ADD = planMigration(V2, V3, { dialect: sqliteDialect, id: 'add' }).migration;

/** A truncating host, made fresh per call as a host that closes over its store makes it. @param {any[]} calls @param {boolean} [failShadow] */
const hosts = (calls, failShadow = false) => ({ truncate: { version: '1', run(/** @type {any} */ scope, /** @type {any} */ ctx) {
  calls.push(ctx.shadow);
  if (failShadow && ctx.shadow) throw new Error('the shadow refuses');
  return scope.collection('docs').update((/** @type {any} */ doc) => (doc.name.length > 3 ? { ...doc, name: doc.name.slice(0, 3) } : undefined));
} } });

/** The replay half of a cache's stats. @param {any} cache */
const replays = (cache) => { const { entries, max, hits, misses } = cache.stats(); return { entries, max, hits, misses }; };

/** A seeded file on V1. @param {import('node:test').TestContext} t */
async function seeded(t) {
  const { dbPath, cleanup } = tempDbPath();
  t.after(cleanup);
  const store = await openStore(V1, { driver: nodeDriver(), path: dbPath });
  await store.collection('docs').put({ id: 'a', name: 'abcdef' });
  await store.close();
  return dbPath;
}

/** Prepare a store one document at a time. @param {string} path @param {any} options @param {any[]} calls */
async function prepare(path, options, calls) {
  const reports = [];
  for (const [chain, model] of /** @type {const} */ ([[[REPAIR], V2], [[REPAIR, ADD], V3]])) {
    reports.push(await migrate({ driver: nodeDriver(), path }, chain, { baseline: V1, model, compileSchema, hosts: hosts(calls), ...options }));
  }
  return reports;
}

describe('a shadow cache remembers passed replays', () => {
  it('replays for the first store and remembers them for the second, whose real run still runs whole', async (t) => {
    const cache = createShadowCache();
    const first = [], second = [];
    const a = await prepare(await seeded(t), { shadowCache: cache }, first);
    assert.deepEqual(a.map((r) => /** @type {any} */ (r).shadowRemembered), [false, false]);
    assert.deepEqual(first, [true, false, true], 'each prefix replayed once; the second link runs no host on the store');
    const path = await seeded(t);
    const b = await prepare(path, { shadowCache: cache }, second);
    assert.deepEqual(b.map((r) => /** @type {any} */ (r).shadowRemembered), [true, true]);
    assert.deepEqual(b.map((r) => /** @type {any} */ (r).applied), [['repair'], ['add']]);
    assert.deepEqual(second, [false], 'no replay ran the host on the shadow; the real link ran it');
    assert.deepEqual(replays(cache), { entries: 2, max: 256, hits: 2, misses: 2 });
    const store = await openStore(V3, { driver: nodeDriver(), path });
    assert.deepEqual(await store.collection('docs').all(), [{ id: 'a', name: 'abc' }]);
    await store.close();
  });

  it('misses when what the replay receives changes', async (t) => {
    const cache = createShadowCache();
    await prepare(await seeded(t), { shadowCache: cache }, []);
    const calls = [];
    const other = await migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR], { baseline: V1, model: V2, hosts: hosts(calls), shadowCache: cache,
      compileSchema: (/** @type {any} */ schema) => compileSchema(schema) });
    assert.equal(/** @type {any} */ (other).shadowRemembered, false, 'another compileSchema function');
    const batch = await migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR], { baseline: V1, model: V2, hosts: hosts(calls), shadowCache: cache,
      compileSchema, batchSize: 7 });
    assert.equal(/** @type {any} */ (batch).shadowRemembered, false, 'another batch size');
    assert.deepEqual(calls, [true, false, true, false]);
  });

  it('never remembers a replay that failed, and a fixture always replays', async (t) => {
    const cache = createShadowCache();
    const calls = [];
    for (let i = 0; i < 2; i++) {
      await assert.rejects(migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR],
        { baseline: V1, model: V2, compileSchema, hosts: hosts(calls, true), shadowCache: cache }), /the shadow refuses/);
    }
    assert.deepEqual(calls, [true, true], 'the second run replayed again');
    assert.deepEqual(replays(cache), { entries: 0, max: 256, hits: 0, misses: 2 });
    const fixtureCalls = [];
    const shadowFixture = (/** @type {any} */ shadow) => createModelShape(shadow, V1);
    for (let i = 0; i < 2; i++) {
      const report = await migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR],
        { baseline: V1, model: V2, compileSchema, hosts: hosts(fixtureCalls), shadowCache: cache, shadowFixture });
      assert.equal(/** @type {any} */ (report).shadowRemembered, false);
    }
    assert.deepEqual(fixtureCalls, [true, false, true, false]);
    assert.deepEqual(replays(cache), { entries: 0, max: 256, hits: 0, misses: 2 }, 'a fixture run looks nothing up');
  });

  it('keeps at most max replays, the least recently used going first', async (t) => {
    const cache = createShadowCache({ max: 1 });
    await prepare(await seeded(t), { shadowCache: cache }, []);
    assert.equal(cache.stats().entries, 1);
    const calls = [];
    const again = await migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR], { baseline: V1, model: V2, compileSchema, hosts: hosts(calls), shadowCache: cache });
    assert.equal(/** @type {any} */ (again).shadowRemembered, false, 'the one-document chain was dropped for the two-document one');
    cache.clear();
    assert.equal(cache.stats().entries, 0);
  });

  it('builds a model\'s reference shape once for the statuses that compare to it, and still reports drift', async (t) => {
    const cache = createShadowCache();
    const paths = [await seeded(t), await seeded(t)];
    for (const path of paths) await prepare(path, { shadowCache: cache }, []);
    const status = (/** @type {string} */ path) => migrationStatus({ driver: nodeDriver(), path }, [REPAIR, ADD], { model: V3, shadowDriver: nodeDriver(), shadowCache: cache });
    assert.deepEqual(await status(paths[0]).then((s) => [s.upToDate, s.drift]), [true, null]);
    const before = cache.stats();
    assert.deepEqual(await status(paths[1]).then((s) => [s.upToDate, s.drift]), [true, null]);
    const after = cache.stats();
    assert.deepEqual([after.referenceHits - before.referenceHits, after.referenceMisses - before.referenceMisses, after.references - before.references],
      [1, 0, 0], 'the second store\'s status read the shape the first one\'s made');
    // a hand-made index is drift, whatever the cache remembers of the model
    const raw = new DatabaseSync(paths[1]);
    raw.exec('CREATE INDEX "by_hand" ON "notes" ("key")');
    raw.close();
    const drifted = await migrationStatus({ driver: nodeDriver(), path: paths[1] }, [REPAIR, ADD], { model: V3, shadowDriver: nodeDriver(), shadowCache: cache });
    assert.equal(drifted.upToDate, false);
    assert.match(String(drifted.drift), /by_hand/);
  });

  it('compares the same model independently in two tenant namespaces sharing a cache', async (t) => {
    const { dbPath, cleanup } = tempDbPath();
    t.after(cleanup);
    const cache = createShadowCache();
    const status = (/** @type {string} */ namespace) => migrationStatus({ driver: nodeDriver(), path: dbPath, namespace },
      [ADD], { model: V3, shadowCache: cache });
    for (const namespace of ['tenant_one', 'tenant_two']) {
      const target = { driver: nodeDriver(), path: dbPath, namespace };
      await (await openStore(V2, target)).close();
      await migrate(target, [ADD], { baseline: V2, model: V3 });
      const result = await status(namespace);
      assert.equal(result.drift, null);
      assert.equal(result.upToDate, true);
    }
    const raw = new DatabaseSync(dbPath);
    try { raw.exec('CREATE INDEX "tenant_two__by_hand" ON "tenant_two__notes" ("key")'); }
    finally { raw.close(); }
    assert.match(String((await status('tenant_two')).drift), /by_hand/);
    assert.equal((await status('tenant_one')).drift, null);
  });

  it('keys a reference shape by what the file holds, whatever order its holdings were read in', () => {
    const state = /** @type {any} */ (shadowStateOf(createCache()));
    const inputs = (/** @type {any} */ legacy) => ({ dialect: 'sqlite', model: V3, legacy, registerFunctions: undefined, expressions: undefined });
    const held = (/** @type {string[]} */ tables) => ({
      columns: new Map(tables.map((table) => [table, new Map([['b', 'TEXT'], ['a', 'INTEGER']])])),
      bareJoins: new Set([...tables].reverse()),
      earlierKeys: new Map(), containers: new Map(tables.map((table) => [table, new Set(['y', 'x'])])),
    });
    const one = referenceKey(state, inputs(held(['docs', 'notes'])));
    assert.equal(referenceKey(state, inputs(held(['notes', 'docs']))), one, 'the same holdings read in another order');
    assert.notEqual(referenceKey(state, inputs(held(['docs']))), one, 'other holdings');
  });

  it('refuses what is not a cache, and reports nothing without one', async (t) => {
    await assert.rejects(migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR],
      { baseline: V1, model: V2, compileSchema, hosts: hosts([]), shadowCache: /** @type {any} */ ({ stats() {}, clear() {} }) }),
    (error) => error.code === 'JD0013' && /shadowCache/.test(error.message));
    assert.throws(() => createShadowCache({ max: 0 }), TypeError);
    assert.throws(() => createShadowCache(/** @type {any} */ ({ size: 1 })), (error) => error.code === 'JD0013');
    const report = await migrate({ driver: nodeDriver(), path: await seeded(t) }, [REPAIR], { baseline: V1, model: V2, compileSchema, hosts: hosts([]) });
    assert.equal(Object.hasOwn(/** @type {any} */ (report), 'shadowRemembered'), false);
  });
});
