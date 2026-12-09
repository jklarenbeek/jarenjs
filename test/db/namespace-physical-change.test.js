//@ts-check
/**
 * @file A model with physical layouts (MODEL-FORMAT §12) changing inside a
 * store namespace after its tables were adopted there (MIGRATION-FORMAT
 * §6.2): a guarded `table` step planned with `planTableMigration(…, {
 * namespace })` names the namespace's objects by their logical names and
 * records the definition and options it was planned from, so the document
 * and its checksum name no namespace; the run plans it again over what the
 * namespace holds, admits it only when that is the step, and executes its
 * statements, its rebuild temporary and its finish behind the namespace's
 * prefix. A physical plan whose steps are such table steps runs there too,
 * its saved target compared under the logical names.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hashContent } from '@jarenjs/core/string';
import { canonicalizeJson } from '@jarenjs/json/canonical';

import { openStore, planPhysicalMigration, planTableMigration, applyTableMigration, migrate, migrationStatus, readSchema, sql } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { migrationIdentity } from './migration-fixture.js';
import { tempDbPath } from './helpers.js';

const SCHEMA = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } };
const LAYOUT = { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' } } };
const MODEL = { $model: '0.1', entities: { Item: { schema: SCHEMA, physical: LAYOUT } } };
/** The model once its table holds `revision`. */
const REVISED = { $model: '0.1', entities: { Item: {
  schema: { ...SCHEMA, properties: { ...SCHEMA.properties, revision: { type: 'integer' } } },
  physical: { ...LAYOUT, columns: { ...LAYOUT.columns, revision: { name: 'revision', codec: 'integer', null: 'null' } } } } } };

/** The revised model once its table answers by `revision` too: the same shape, described. */
const INDEXED_MODEL = { $model: '0.1', entities: { Item: { ...REVISED.entities.Item,
  schema: { ...REVISED.entities.Item.schema, description: 'an item, found by its revision' } } } };

/** The table an application spelled by hand, with an index of its own. */
const HAND = 'create table item ( id integer primary key , name text ); create index item_name on item ( name );';
/** The table `item` with a `revision` column, every row starting at 1. */
const WIDER = { name: 'item', primaryKey: ['id'], columns: [
  { name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }, { name: 'revision', type: 'INTEGER', default: 1 }] };

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};

/** The rows a query reads from the file. @param {string} path @param {string} sql */
function rows(path, sql) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); }
  finally { db.close(); }
}

/** The names and stored text of every object the file holds. @param {string} path */
const storedObjects = (path) => rows(path, 'SELECT type, name, sql FROM sqlite_schema ORDER BY name');

/**
 * Spell the hand-written table in the file with `values`, and move it into
 * `namespace` as a host does: SQLite renames the table, and its index is
 * created again behind the prefix from the text SQLite left, its name bare.
 * `move: false` leaves it in the default namespace.
 * @param {string} path @param {string} namespace @param {{ values?: string, move?: boolean }} [options]
 */
function spell(path, namespace, { values = "(1, 'a'), (2, 'b')", move = true } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec(HAND);
    db.exec(`INSERT INTO item VALUES ${values};`);
    if (!move) return;
    db.exec(`ALTER TABLE item RENAME TO "${namespace}__item";`);
    const index = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'item_name'").get()?.sql);
    db.exec(`DROP INDEX item_name; ${index.replace('item_name', `${namespace}__item_name`)};`);
  }
  finally { db.close(); }
}

/** Run `body` with a connection to the file, closed after it. @template T @param {string} path @param {(connection: any) => T} body */
async function connected(path, body) {
  const connection = await nodeDriver().open(path, {});
  try { return await body(connection); }
  finally { connection.close(); }
}

/** The objects of `item` as `namespace` reads them. @param {any} connection @param {string} namespace */
const itemObjects = async (connection, namespace) => (await readSchema(connection, undefined, namespace)).objects
  .filter((/** @type {any} */ object) => object.owner === 'item');

/** The zero-step physical receipt adopting `namespace`'s `item` as it stands. @param {string} path @param {string} namespace */
const baselineOf = (path, namespace) => connected(path, async (connection) => {
  const objects = await itemObjects(connection, namespace);
  return /** @type {any} */ (await planPhysicalMigration(connection, MODEL, MODEL, { id: '0000-baseline', steps: [], namespace,
    dispositions: Object.fromEntries(objects.map((/** @type {any} */ o) => [`${o.type}:${o.name}`, 'preserve'])),
    physicalTarget: { objects }, scope: { tables: ['item'] } }));
});

/** The guarded plan that gives `namespace`'s `item` its `revision` column. @param {string} path @param {string} namespace */
const widenIn = (path, namespace) => connected(path, (connection) =>
  /** @type {any} */ (planTableMigration(connection, WIDER, { id: 'revision', allowRebuild: true, namespace })));

/** The document from `MODEL` to `REVISED` running `plan`. @param {any} plan */
function revisionOf(plan) {
  const identity = migrationIdentity(MODEL, REVISED);
  return { $migration: '0.2', identity, id: 'revision', from: hashContent(identity.from), to: hashContent(identity.to),
    steps: [{ kind: 'table', plan }] };
}

/** The items the store of `namespace` reads, on the revised model. @param {string} path @param {string} namespace */
async function readBack(path, namespace) {
  const store = await openStore(REVISED, { driver: nodeDriver(), path, namespace });
  // a query answering one item answers it alone, not in a list
  try { return [await store.entity('Item').execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it' })].flat(); }
  finally { await store.close(); }
}

/** Adopt `namespace`'s `item` through its baseline receipt; the status after it reads no drift. @param {string} path @param {string} namespace */
async function adopt(path, namespace) {
  const target = { driver: nodeDriver(), path, namespace };
  const baseline = await baselineOf(path, namespace);
  assert.deepEqual((await migrate(target, [baseline], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['0000-baseline']);
  assert.equal((await migrationStatus(target, [baseline], { model: MODEL })).drift, null, namespace);
  return baseline;
}

describe('a guarded table step in a namespace', () => {
  it('gives an adopted table a column, keeping its rows and its index, under the namespace\'s names', () => onFile(async (path) => {
    spell(path, 'shop');
    const baseline = await adopt(path, 'shop');
    const plan = await widenIn(path, 'shop');
    assert.equal(plan.table, 'item');
    assert.equal(plan.rebuild, true);
    assert.doesNotMatch(JSON.stringify(plan), /shop/);
    const target = { driver: nodeDriver(), path, namespace: 'shop' };
    const chain = [baseline, revisionOf(plan)];
    assert.deepEqual((await migrate(target, chain, { baseline: MODEL, model: REVISED, shadow: false })).applied, ['revision']);
    assert.equal((await migrationStatus(target, chain, { model: REVISED })).drift, null);
    assert.deepEqual(rows(path, 'SELECT id, name, revision FROM "shop__item" ORDER BY id'),
      [{ id: 1, name: 'a', revision: 1 }, { id: 2, name: 'b', revision: 1 }]);
    // the index the plan preserved is behind the prefix again, and no temporary is left
    const names = storedObjects(path).map((object) => String(object.name));
    assert.ok(names.includes('shop__item_name'), names.join());
    assert.ok(!names.some((name) => /rebuild|^item/.test(name)), names.join());
    assert.deepEqual(await readBack(path, 'shop'), [{ id: 1, name: 'a', revision: 1 }, { id: 2, name: 'b', revision: 1 }]);
  }));

  it('runs the same change in two namespaces of one file from byte-identical documents, the default namespace\'s table untouched', () => onFile(async (path) => {
    spell(path, 'a', { values: "(1, 'a1'), (2, 'a2')" });
    spell(path, 'b', { values: "(1, 'b1')" });
    spell(path, 'a', { values: "(1, 'd1')", move: false });
    const baselines = { a: await adopt(path, 'a'), b: await adopt(path, 'b') };
    // both planned before either runs
    const plans = { a: await widenIn(path, 'a'), b: await widenIn(path, 'b') };
    const documents = { a: revisionOf(plans.a), b: revisionOf(plans.b) };
    assert.equal(JSON.stringify(documents.a), JSON.stringify(documents.b));
    assert.doesNotMatch(JSON.stringify(documents.a), /a__|b__/);
    const untouched = rows(path, "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'item'");
    for (const namespace of /** @type {const} */ (['a', 'b'])) {
      const target = { driver: nodeDriver(), path, namespace };
      const chain = [baselines[namespace], documents[namespace]];
      assert.deepEqual((await migrate(target, chain, { baseline: MODEL, model: REVISED, shadow: false })).applied, ['revision'], namespace);
      assert.equal((await migrationStatus(target, chain, { model: REVISED })).drift, null, namespace);
    }
    assert.deepEqual(await readBack(path, 'a'), [{ id: 1, name: 'a1', revision: 1 }, { id: 2, name: 'a2', revision: 1 }]);
    assert.deepEqual(await readBack(path, 'b'), [{ id: 1, name: 'b1', revision: 1 }]);
    assert.deepEqual(rows(path, "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'item'"), untouched);
    assert.deepEqual(rows(path, 'SELECT * FROM item'), [{ id: 1, name: 'd1' }]);
  }));

  it('refuses to plan over an object of the namespace\'s table that is not named behind its prefix', () => onFile(async (path) => {
    spell(path, 'shop');
    const db = new DatabaseSync(path);
    try { db.exec('CREATE INDEX bare_name ON shop__item ( name );'); }
    finally { db.close(); }
    await assert.rejects(widenIn(path, 'shop'),
      /cannot be read under its logical names: index:bare_name of table 'item' is not named behind namespace 'shop' \('shop__bare_name'\)/);
  }));

  it('refuses a hand-edited table step, naming it, and runs nothing', () => onFile(async (path) => {
    spell(path, 'shop');
    const baseline = await adopt(path, 'shop');
    const plan = await widenIn(path, 'shop');
    // a statement added to the finish, and the plan sealed again as the planner seals one
    const { checksum: _checksum, ...body } = plan;
    const edited = { ...body, finish: [...body.finish, 'UPDATE "item" SET "name" = \'x\''] };
    const sealed = { ...edited, checksum: canonicalizeJson(edited) };
    const before = storedObjects(path);
    const target = { driver: nodeDriver(), path, namespace: 'shop' };
    await assert.rejects(migrate(target, [baseline, revisionOf(sealed)], { baseline: MODEL, model: REVISED, shadow: false }), {
      code: 'JD0021',
      message: /^JD0021: migration 'revision' step 0 \(table\) is not what planTableMigration renders for its definition and options \(its finish differs\), which namespace 'shop' does not run: in a namespace a chain holds only declared steps/,
    });
    // a plan made outside the namespace, over the table as the file names it, records nothing to plan it again from
    const foreign = await connected(path, (connection) => planTableMigration(connection, { ...WIDER, name: 'shop__item' }, { id: 'revision', allowRebuild: true }));
    await assert.rejects(migrate(target, [baseline, revisionOf(foreign)], { baseline: MODEL, model: REVISED, shadow: false }), {
      code: 'JD0021', message: /^JD0021: migration 'revision' step 0 \(table\) was not planned in the namespace: planTableMigration with \{ namespace \}/,
    });
    assert.deepEqual(storedObjects(path), before);
    assert.deepEqual(rows(path, 'SELECT id, name FROM "shop__item" ORDER BY id'), [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    assert.deepEqual((await migrationStatus(target, [baseline], { model: MODEL })).applied, ['0000-baseline']);
  }));

  it('runs a plan made in a namespace only there, and names the namespace a plan made outside one lacks', () => onFile(async (path) => {
    spell(path, 'shop');
    // the default namespace holds the same table, by the same names, as the namespace does
    spell(path, 'shop', { values: "(1, 'd1')", move: false });
    const inShop = await widenIn(path, 'shop');
    await assert.rejects(connected(path, async (connection) => applyTableMigration(connection, inShop)),
      /the plan was made in a store namespace .*so it runs only there: applyTableMigration\(connection, plan, \{ namespace \}\)/);
    // the default namespace's table holds an index the namespace's does not, so the two sources differ
    const db = new DatabaseSync(path);
    try { db.exec('CREATE INDEX item_by_id ON item ( id );'); }
    finally { db.close(); }
    const outside = await connected(path, (connection) => /** @type {any} */ (planTableMigration(connection, WIDER, { id: 'revision', allowRebuild: true })));
    await assert.rejects(connected(path, async (connection) => applyTableMigration(connection, outside, { namespace: 'shop' })),
      /source schema changed after planning: the plan was made outside a namespace, so namespace 'shop' holds no source it was planned from/);
    assert.deepEqual(rows(path, 'SELECT id, name FROM "shop__item" ORDER BY id'), [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    assert.deepEqual(rows(path, 'SELECT * FROM item'), [{ id: 1, name: 'd1' }]);
  }));

  it('runs an index added to its table alone, and a pending plan that spelled the addition as a rebuild still', () => onFile(async (path) => {
    spell(path, 'shop');
    const baseline = await adopt(path, 'shop');
    const target = { driver: nodeDriver(), path, namespace: 'shop' };
    const revision = revisionOf(await widenIn(path, 'shop'));
    assert.deepEqual((await migrate(target, [baseline, revision], { baseline: MODEL, model: REVISED, shadow: false })).applied, ['revision']);
    const INDEXED = { ...WIDER, indexes: [{ name: 'item_by_revision', terms: [{ by: sql.column('revision') }] }] };
    const options = { id: 'by-revision', allowRebuild: true, namespace: 'shop' };
    const added = await connected(path, (connection) => /** @type {any} */ (planTableMigration(connection, INDEXED, options)));
    assert.equal(added.rebuild, false);
    assert.deepEqual(added.statements, ['CREATE INDEX "item_by_revision" ON "item" ("revision")']);
    // the spelling a release before this one planned for the same definition and options
    const earlier = await connected(path, (connection) => /** @type {any} */ (planTableMigration)(connection, INDEXED, options, true));
    assert.equal(earlier.rebuild, true);
    /** The document from `REVISED` to `INDEXED_MODEL` running `plan`. @param {any} plan */
    const indexedOf = (plan) => {
      const identity = migrationIdentity(REVISED, INDEXED_MODEL);
      return { $migration: '0.2', identity, id: 'by-revision', from: hashContent(identity.from), to: hashContent(identity.to),
        steps: [{ kind: 'table', plan }] };
    };
    // the earlier spelling, edited and sealed again, is neither plan
    const { checksum: _checksum, ...body } = earlier;
    const edited = { ...body, finish: [...body.finish, 'UPDATE "item" SET "name" = \'x\''] };
    const before = storedObjects(path);
    await assert.rejects(migrate(target, [baseline, revision, indexedOf({ ...edited, checksum: canonicalizeJson(edited) })],
      { baseline: MODEL, model: INDEXED_MODEL, shadow: false }), { code: 'JD0021', message: /\(table\) is not what planTableMigration renders/ });
    assert.deepEqual(storedObjects(path), before);
    const chain = [baseline, revision, indexedOf(earlier)];
    assert.deepEqual((await migrate(target, chain, { baseline: MODEL, model: INDEXED_MODEL, shadow: false })).applied, ['by-revision']);
    const names = storedObjects(path).map((object) => String(object.name));
    assert.ok(names.includes('shop__item_by_revision') && names.includes('shop__item_name'), names.join());
    assert.deepEqual(await readBack(path, 'shop'), [{ id: 1, name: 'a', revision: 1 }, { id: 2, name: 'b', revision: 1 }]);
  }));
});

describe('a physical plan of steps in a namespace', () => {
  it('runs its table step behind the prefix and verifies its saved target under logical names', () => onFile(async (path) => {
    spell(path, 'shop');
    const baseline = await adopt(path, 'shop');
    const plan = await widenIn(path, 'shop');
    // the target the plan reaches, read from a reference file where it ran in the same namespace
    const physicalTarget = await onReference(async (reference) => {
      spell(reference, 'shop');
      await connected(reference, (connection) => applyTableMigration(connection, plan, { namespace: 'shop' }));
      return connected(reference, async (connection) => ({ objects: await itemObjects(connection, 'shop') }));
    });
    assert.doesNotMatch(JSON.stringify(physicalTarget), /shop/);
    const upgrade = await connected(path, (connection) => planPhysicalMigration(connection, MODEL, REVISED, {
      id: 'revision', steps: [{ kind: 'table', plan }], namespace: 'shop', scope: { tables: ['item'] },
      dispositions: { 'table:item': 'replace', 'index:item_name': 'preserve' }, physicalTarget }));
    assert.doesNotMatch(JSON.stringify(upgrade), /shop/);
    const target = { driver: nodeDriver(), path, namespace: 'shop' };
    const chain = [baseline, upgrade];
    assert.deepEqual((await migrate(target, chain, { baseline: MODEL, model: REVISED, shadow: false })).applied, ['revision']);
    const status = /** @type {any} */ (await migrationStatus(target, chain, { model: REVISED }));
    assert.deepEqual([status.drift, status.upToDate], [null, true]);
    assert.deepEqual(await readBack(path, 'shop'), [{ id: 1, name: 'a', revision: 1 }, { id: 2, name: 'b', revision: 1 }]);
  }));

  it('builds a namespace\'s first tables from a model that declares nothing, each table step planned after the one before', () => onFile(async (path) => {
    const NOTHING = { $model: '0.1' };
    const TAG = { name: 'tag', primaryKey: ['id'], columns: [{ name: 'id', type: 'INTEGER' }, { name: 'label', type: 'TEXT' }] };
    const TAGGED = { $model: '0.1', entities: { ...REVISED.entities, Tag: {
      schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, label: { type: 'string' } } },
      physical: { table: 'tag', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, label: { name: 'label', codec: 'text', null: 'null' } } } } } };
    // each plan pins the namespace as the steps before it leave it: planned in order on a reference file, applied there as it goes
    const steps = await onReference((reference) => connected(reference, (connection) => [WIDER, TAG].map((definition) => {
      const plan = planTableMigration(connection, definition, { id: '0001-part', namespace: 'shop' });
      applyTableMigration(connection, plan, { namespace: 'shop' });
      return { kind: 'table', plan };
    })));
    // the namespace holds nothing yet, so no object needs a disposition
    const part = await onReference((empty) => connected(empty, (connection) =>
      planPhysicalMigration(connection, NOTHING, TAGGED, { id: '0001-part', steps, dispositions: {}, namespace: 'shop' })));
    const target = { driver: nodeDriver(), path, namespace: 'shop' };
    assert.deepEqual((await migrate(target, [part], { baseline: NOTHING, model: TAGGED, shadow: false })).applied, ['0001-part']);
    const status = /** @type {any} */ (await migrationStatus(target, [part], { model: TAGGED }));
    assert.deepEqual([status.drift, status.upToDate], [null, true]);
    assert.deepEqual(storedObjects(path).filter((object) => object.type === 'table' && !/_jaren_/.test(object.name)).map((object) => object.name),
      ['shop__item', 'shop__tag']);
    const store = await openStore(TAGGED, { driver: nodeDriver(), path, namespace: 'shop' });
    try {
      await store.entity('Tag').create({ id: 1, label: 'new' });
      assert.deepEqual(await store.entity('Tag').get(1), { id: 1, label: 'new' });
    }
    finally { await store.close(); }
  }));
});

/** Run `body` over a second fresh file, removed after it. @template T @param {(path: string) => Promise<T>} body */
async function onReference(body) {
  const { dbPath, cleanup } = tempDbPath();
  try { return await body(dbPath); }
  finally { cleanup(); }
}
