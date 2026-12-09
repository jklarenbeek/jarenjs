//@ts-check
/**
 * @file Moving a standalone SQLite file into one namespace of a shared file
 * (`moveIntoNamespace`, MIGRATION-FORMAT §6.3), and `dropNamespace`, which
 * undoes a move. The source file is never written: its bytes are the same
 * after a move, a refused move and a rolled-back one. A moved product opens
 * in its namespace with its rows, its queued jobs and its change sequence,
 * its history the one zero-step baseline document the move recorded; a
 * hand-spelled one is adopted by its zero-step physical receipt. A move into
 * a namespace that holds anything, a copy that does not verify and a source
 * SQLite cannot rename are refused with the target as it was.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import nodePath from 'node:path';

import { chain, dropNamespace, migrationStatus, moveIntoNamespace, openStore, planModelMigration,
  planPhysicalMigration, readSchema, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';
import { engineNames } from '../../packages/db/src/engine-metadata.js';

/** A product the planner renders: a collection with an index, one with an R*Tree, entities with a
 * foreign key and a database rule. */
const PRODUCT = {
  $model: '0.1',
  collections: {
    items: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n: { type: 'number' } } },
      key: '/id', indexes: [{ name: 'byN', path: '$.n' }] },
    places: { schema: { type: 'object', properties: { id: { type: 'string' }, at: { type: ['array', 'object'] } } }, key: '/id',
      indexes: [{ name: 'by_box', path: '$.at', derive: 'bbox', physical: 'rtree' }, { name: 'by_cell', path: '$.at', derive: 'geohash', precision: 6 }] },
  },
  entities: {
    User: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } },
      name: { type: 'string', 'x-entity': { index: true } },
      posts: { 'x-entity': { relation: { to: 'Post', many: true, via: 'authorId', onDelete: 'cascade' } } },
    } }, invariants: [{ name: 'named', on: ['insert', 'update'], enforcement: 'database', assert: { $ne: ['$.new.name', ''] } }] },
    Post: { schema: { type: 'object', required: ['pid'], properties: {
      pid: { type: 'integer', 'x-entity': { key: true } }, authorId: { type: 'string' } } } },
  },
};
const GENESIS = planModelMigration(PRODUCT, PRODUCT, { dialect: sqliteDialect, id: '0000-baseline' }).migration;
/** Another product, already in the shared file. */
const OTHER = { $model: '0.1', collections: { notes: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' } } };

/** A hand-spelled product: a table, its index, and a trigger naming its tables bare. */
const HAND = `create table item ( id integer primary key , name text ); create index item_name on item ( name );
create table item_log ( item integer );
create trigger item_logged after insert on item begin insert into item_log ( item ) values ( new.id ); end;`;
const LAYOUT = { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' } } };
/** Tables beside the hand-spelled product's model: a full-text table and a counter whose top row was deleted. */
const EXTRA = `create virtual table item_text using fts5 ( body ); insert into item_text ( rowid , body ) values ( 5 , 'hello moved world' );
create table counter ( id integer primary key autoincrement , v text ); insert into counter ( v ) values ( 'x' ) , ( 'y' ) , ( 'z' );
delete from counter where id = 3;`;
const PHYSICAL = { $model: '0.1', entities: { Item: { schema: { type: 'object',
  properties: { id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } }, physical: LAYOUT } } };

/** Run `body` over a directory of its own holding the source's and the target's paths, removed after it.
 * @param {(files: { dir: string, source: string, target: string }) => Promise<void>} body */
const onFiles = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  const dir = nodePath.dirname(dbPath);
  try { await body({ dir, source: nodePath.join(dir, 'product.db'), target: dbPath }); }
  finally { cleanup(); }
};

/** The SHA-256 of a file's bytes. @param {string} path */
const hashOf = (path) => createHash('sha256').update(fs.readFileSync(path)).digest('hex');

/** The rows a query reads from the file. @param {string} path @param {string} sql */
function rows(path, sql) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); }
  finally { db.close(); }
}

/** Every object of the file but SQLite's own sequence table, with its text, in name order. @param {string} path */
const catalogOf = (path) => rows(path, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY name, type");

/** Spell the hand-written product in a fresh file. @param {string} path @param {string} values @param {string} [sql] */
function spell(path, values, sql = HAND) {
  const db = new DatabaseSync(path);
  try { db.exec(`${sql} INSERT INTO item VALUES ${values};`); }
  finally { db.close(); }
}

/** The zero-step physical receipt reviewed on the product's own file: its table, index and trigger.
 * @param {string} path */
async function receiptOf(path) {
  const connection = await nodeDriver().open(path, {});
  try {
    const objects = (await readSchema(connection)).objects.filter((/** @type {any} */ object) => object.owner === 'item');
    return /** @type {any} */ (await planPhysicalMigration(connection, PHYSICAL, PHYSICAL, { id: '0000-receipt', steps: [],
      dispositions: Object.fromEntries(objects.map((/** @type {any} */ o) => [`${o.type}:${o.name}`, 'preserve'])),
      physicalTarget: { objects }, scope: { tables: ['item'] } }));
  }
  finally { connection.close(); }
}

/** Write the planner product's rows, a queued job and its change log into `path`. @param {string} path */
async function seedProduct(path) {
  const store = await openStore(PRODUCT, { driver: nodeDriver(), path, capture: { log: true }, jobs: true });
  try {
    await store.collection('items').insert({ id: 'i1', n: 1 });
    await store.collection('items').insert({ id: 'i2', n: 2 });
    await store.collection('places').insert({ id: 'p1', at: [4.9, 52.4] });
    await store.entity('User').create({ id: 'u1', name: 'ada' });
    await store.entity('Post').create({ pid: 7, authorId: 'u1' });
    await store.saveChanges();
    await store.jobs.enqueue('mail', { to: 'ada' }, { id: 'job-1' });
    return (await store.changes.page({ after: 0, limit: 100 })).items.map((/** @type {any} */ record) => record.seq);
  }
  finally { await store.close(); }
}

/** Open the shared file's other product and the default namespace's beside it. @param {string} path */
async function seedShared(path) {
  const other = await openStore(OTHER, { driver: nodeDriver(), path, namespace: 'z' });
  try { await other.collection('notes').insert({ id: 'n1' }); }
  finally { await other.close(); }
  const plain = await openStore(OTHER, { driver: nodeDriver(), path });
  try { await plain.collection('notes').insert({ id: 'd1' }); }
  finally { await plain.close(); }
}

/** The files in a directory, sorted: a WAL file's empty log and its index, which any reader of it
 * may leave beside it, aside. @param {string} dir */
const filesIn = (dir) => fs.readdirSync(dir).filter((name) => !(/-(?:wal|shm)$/.test(name)
  && (name.endsWith('-shm') || fs.statSync(nodePath.join(dir, name)).size === 0))).sort();

describe('moveIntoNamespace', () => {
  it('moves a planner-rendered product into a namespace with its rows, its queued jobs and its change sequence', () => onFiles(async ({ dir, source, target }) => {
    const sequence = await seedProduct(source);
    // a run that gave notice left the source its fence table, which the target's runs keep there
    const fenced = new DatabaseSync(source);
    try { fenced.exec('CREATE TABLE "_jaren_fence" (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); INSERT INTO "_jaren_fence" VALUES (1, 3, 0)'); }
    finally { fenced.close(); }
    await seedShared(target);
    const before = hashOf(source);
    const held = rows(source, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => String(row.name));
    const report = await moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT, model: PRODUCT });
    assert.equal(hashOf(source), before);
    assert.equal(report.baseline, '0000-baseline');
    assert.deepEqual(report.applied, ['0000-baseline']);
    assert.ok(fs.existsSync(report.backupPath) && report.backupPath.startsWith(`${source}.before-move-`));
    assert.deepEqual(rows(report.backupPath, 'SELECT count(*) AS n FROM "_jaren_jobs"'), [{ n: 1 }]);
    for (const table of report.tables) assert.equal(table.targetRows, table.sourceRows, table.name);
    assert.deepEqual(report.tables.find((/** @type {any} */ t) => t.name === 'items'), { name: 'items', table: 'a__items', sourceRows: 2, targetRows: 2 });
    assert.deepEqual([...report.engine.dropped].sort(), held.filter((name) => ['_jaren_fence', '_jaren_migration_identity', '_jaren_migrations', '_jaren_owner'].includes(name)));
    assert.ok(held.includes('_jaren_fence') && !report.engine.carried.includes('a___jaren_fence'), 'the notice is dropped, not carried');
    assert.ok(report.engine.carried.includes('a___jaren_jobs') && report.engine.carried.includes('a___jaren_changes'), report.engine.carried);
    assert.deepEqual(report.engine.recorded, ['a___jaren_migrations', 'a___jaren_migration_identity']);
    assert.ok(report.renamed.some((/** @type {any} */ r) => r.type === 'index' && r.from === 'items_byN' && r.to === 'a__items_byN'));
    assert.ok(report.renamed.some((/** @type {any} */ r) => r.type === 'virtual table'));
    // nothing else is left beside the files
    assert.deepEqual(filesIn(dir).filter((name) => !name.startsWith('store.db') && !name.startsWith('product.db')), []);

    const ns = { driver: nodeDriver(), path: target, namespace: 'a' };
    const status = await migrationStatus(ns, [GENESIS], { model: PRODUCT });
    assert.deepEqual([status.applied, status.upToDate, status.drift], [['0000-baseline'], true, null]);
    const store = await openStore(PRODUCT, { ...ns, capture: { log: true }, jobs: true });
    try {
      assert.deepEqual(await store.collection('items').execute([{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }]), ['i1', 'i2']);
      assert.deepEqual([await store.execute({ $for: { p: '$.Post[*]' }, $return: { pid: '$p.pid', authorId: '$p.authorId' } })].flat(),
        [{ pid: 7, authorId: 'u1' }]);
      assert.equal((await store.jobs.get('job-1'))?.id, 'job-1');
      assert.equal((await store.jobs.counts()).pending, 1);
      assert.deepEqual((await store.changes.page({ after: 0, limit: 100 })).items.map((/** @type {any} */ r) => r.seq), sequence);
      await store.collection('items').insert({ id: 'i3', n: 3 });
      assert.deepEqual((await store.changes.page({ after: sequence.at(-1), limit: 10 })).items.map((/** @type {any} */ r) => r.seq),
        [/** @type {number} */ (sequence.at(-1)) + 1]);
      // the foreign key and the rule still hold
      await assert.rejects(async () => { await store.entity('User').create({ id: 'u2', name: '' }); await store.saveChanges(); });
    }
    finally { await store.close(); }
    // the other namespace and the default one read as they did
    for (const [namespace, wanted] of [['z', 'n1'], [undefined, 'd1']]) {
      const other = await openStore(OTHER, { driver: nodeDriver(), path: target, ...(namespace === undefined ? {} : { namespace }) });
      try { assert.deepEqual(await other.collection('notes').execute([{ $for: { it: '$[*]' }, $return: '$it.id' }]), [wanted]); }
      finally { await other.close(); }
    }
  }));

  it('adopts a hand-spelled product by its zero-step physical receipt, its trigger naming its tables bare', () => onFiles(async ({ source, target }) => {
    spell(source, "(1, 'a'), (2, 'b')", `${HAND} ${EXTRA}`);
    const receipt = await receiptOf(source);
    assert.deepEqual(receipt.physical.source.map((/** @type {any} */ o) => `${o.type}:${o.name}`).sort(),
      ['index:item_name', 'table:item', 'trigger:item_logged']);
    const before = hashOf(source);
    const report = await moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: receipt, baseline: PHYSICAL, model: PHYSICAL, shadow: false });
    assert.equal(hashOf(source), before);
    assert.deepEqual(report.tables.map((/** @type {any} */ t) => [t.name, t.sourceRows, t.targetRows]),
      [['item', 2, 2], ['item_log', 2, 2], ['item_text', 1, 1], ['counter', 2, 2]]);
    // the full-text table answers its query, and the counter goes on from its sequence, not its top row
    assert.deepEqual(rows(target, `SELECT rowid AS id FROM "a__item_text" WHERE "a__item_text" MATCH 'moved'`), [{ id: 5 }]);
    assert.deepEqual(rows(target, `SELECT seq FROM sqlite_sequence WHERE name = 'a__counter'`), [{ seq: 3 }]);
    assert.deepEqual(rows(target, "SELECT name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name"), [
      { name: 'a__item_logged', sql: 'CREATE TRIGGER "a__item_logged" after insert on "a__item" begin insert into "a__item_log" ( item ) values ( new.id ); end' },
      { name: 'a__item_name', sql: 'CREATE INDEX "a__item_name" on "a__item" ( name )' },
    ]);
    const ns = { driver: nodeDriver(), path: target, namespace: 'a' };
    const status = await migrationStatus(ns, [receipt], { model: PHYSICAL });
    assert.deepEqual([status.applied, status.upToDate, status.drift], [['0000-receipt'], true, null]);
    const store = await openStore(PHYSICAL, ns);
    try {
      await store.entity('Item').create({ id: 3, name: 'c' });
      await store.saveChanges();
      assert.deepEqual(await store.entity('Item').execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it.name' }), ['a', 'b', 'c']);
    }
    finally { await store.close(); }
    const db = new DatabaseSync(target);
    try { db.exec(`INSERT INTO "a__counter" ( v ) VALUES ( 'w' )`); }
    finally { db.close(); }
    assert.deepEqual(rows(target, 'SELECT id FROM "a__counter" ORDER BY id'), [{ id: 1 }, { id: 2 }, { id: 4 }]);
    // the trigger fired on the source's two rows and once more, for the row written after the move
    assert.deepEqual(rows(target, 'SELECT item FROM "a__item_log" ORDER BY item'), [{ item: 1 }, { item: 2 }, { item: 3 }]);
  }));

  it('moves two products that each hold a table item into two namespaces of one file', () => onFiles(async ({ dir, target }) => {
    const sources = { a: nodePath.join(dir, 'first.db'), b: nodePath.join(dir, 'second.db') };
    spell(sources.a, "(1, 'a1'), (2, 'a2')");
    spell(sources.b, "(1, 'b1'), (2, 'b2'), (3, 'b3')");
    for (const namespace of /** @type {const} */ (['a', 'b'])) {
      const receipt = await receiptOf(sources[namespace]);
      await moveIntoNamespace({ driver: nodeDriver(), path: sources[namespace] }, { driver: nodeDriver(), path: target },
        { namespace, migration: receipt, baseline: PHYSICAL, shadow: false });
    }
    for (const [namespace, wanted] of /** @type {const} */ ([['a', ['a1', 'a2']], ['b', ['b1', 'b2', 'b3']]])) {
      const store = await openStore(PHYSICAL, { driver: nodeDriver(), path: target, namespace });
      try { assert.deepEqual(await store.entity('Item').execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it.name' }), wanted); }
      finally { await store.close(); }
    }
    assert.deepEqual(rows(target, "SELECT name FROM sqlite_master WHERE name = 'item'"), []);
  }));

  it('refuses a source of an older shape than its baseline when the baseline is recorded, before the target is touched', () => onFiles(async ({ dir, source, target }) => {
    const reviewed = nodePath.join(dir, 'reviewed.db');
    spell(reviewed, "(1, 'a')");
    const receipt = await receiptOf(reviewed);
    fs.rmSync(reviewed);
    // the source lacks the index the receipt reviewed
    spell(source, "(1, 'a')", HAND.replace('create index item_name on item ( name );', ''));
    await seedShared(target);
    const before = { source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) };
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: receipt, baseline: PHYSICAL, shadow: false }),
    { code: 'JD0020', message: /index:item_name is missing/ });
    assert.deepEqual({ source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) }, before);
  }));

  it('copies a source a writer holds open, its rows still in the write-ahead log, writing neither its file nor its log', () => onFiles(async ({ source, target }) => {
    spell(source, "(1, 'a'), (2, 'b')");
    const receipt = await receiptOf(source);
    const writer = new DatabaseSync(source);
    try {
      writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO item VALUES (3, 'c');");
      assert.ok(fs.statSync(`${source}-wal`).size > 0);
      const before = { main: hashOf(source), log: hashOf(`${source}-wal`) };
      const report = await moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
        { namespace: 'a', migration: receipt, baseline: PHYSICAL, shadow: false });
      assert.deepEqual({ main: hashOf(source), log: hashOf(`${source}-wal`) }, before);
      assert.deepEqual(report.tables[0], { name: 'item', table: 'a__item', sourceRows: 3, targetRows: 3 });
      assert.deepEqual(rows(target, 'SELECT name FROM "a__item" ORDER BY id'), [{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    }
    finally { writer.close(); }
  }));

  it('classifies a failure that is none of its refusals, leaving the target as it was', () => onFiles(async ({ dir, source, target }) => {
    await seedShared(target);
    const before = { catalog: catalogOf(target), files: filesIn(dir) };
    // no source file
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    { code: 'JD0023', message: /the move into namespace 'a' failed while reading the source; the target file is as it was/ });
    // a statement of the copy the target refuses
    await seedProduct(source);
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source },
      { driver: tamperingDriver(nodeDriver(), { failOn: /^CREATE INDEX "a__items_byN"/ }), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    (/** @type {any} */ error) => error.code === 'JD0023' && /failed while copying into the target; the target file is as it was/.test(error.message)
      && typeof error.class === 'string');
    assert.deepEqual({ catalog: catalogOf(target), files: filesIn(dir).filter((name) => !name.startsWith('product.db')) },
      { ...before, files: before.files.filter((name) => !name.startsWith('product.db')) });
  }));

  it('drops the namespace again when its status after the copy does not read as its baseline, leaving the target as it was', () => onFiles(async ({ dir, source, target }) => {
    await seedShared(target);
    await seedProduct(source);
    const before = { catalog: catalogOf(target), files: filesIn(dir).filter((name) => !name.startsWith('product.db')) };
    const { history, identity } = engineNames('a');
    // the namespace's bookkeeping, changed between the copy and the status read
    const changing = (/** @type {string} */ verb, /** @type {string[]} */ tables) => (/** @type {string} */ path) => {
      if (path !== target) return;
      const db = new DatabaseSync(path);
      try {
        for (const table of tables)
          if (db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').all(table).length > 0) db.exec(`${verb} "${table}"`);
      }
      finally { db.close(); }
    };
    const move = (/** @type {string} */ verb, /** @type {string[]} */ tables) => moveIntoNamespace({ driver: nodeDriver(), path: source },
      { driver: tamperingDriver(nodeDriver(), { beforeOpen: changing(verb, tables) }), path: target }, { namespace: 'a', migration: GENESIS, baseline: PRODUCT });
    // a status that answers: the baseline is pending
    await assert.rejects(move('DROP TABLE', [history, identity]),
      { code: 'JD0023', message: /namespace 'a' does not read as its baseline after the copy \(not up to date\); the namespace was dropped and the target file is as it was/ });
    assert.deepEqual({ catalog: catalogOf(target), files: filesIn(dir).filter((name) => !name.startsWith('product.db')) }, before);
    // a status that refuses the history it reads
    await assert.rejects(move('DELETE FROM', [history]), { code: 'JD0022' });
    assert.deepEqual({ catalog: catalogOf(target), files: filesIn(dir).filter((name) => !name.startsWith('product.db')) }, before);
  }));

  it('refuses a namespace that already holds an object, leaving the target and the source as they were', () => onFiles(async ({ dir, source, target }) => {
    await seedProduct(source);
    await (await openStore(OTHER, { driver: nodeDriver(), path: target, namespace: 'a' })).close();
    const before = { source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) };
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    { code: 'JD0021', message: /namespace 'a' already holds \d+ object\(s\) in the target file \(.*table:a__notes/ });
    assert.deepEqual({ source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) }, before);
  }));

  it('refuses a source whose store still holds its owner lease, writing nothing, and moves it once that store closed', () => onFiles(async ({ dir, source, target }) => {
    await seedProduct(source);
    await seedShared(target);
    const running = await openStore(PRODUCT, { driver: nodeDriver(), path: source, owner: { id: 'product', leaseMs: 30000 } });
    try {
      const before = { catalog: catalogOf(target), files: filesIn(dir) };
      await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
        { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
      { code: 'JD0021', message: /'product' holds the source's owner lease until .*close the store that writes the source/ });
      assert.deepEqual({ catalog: catalogOf(target), files: filesIn(dir) }, before);
    }
    finally { await running.close(); }
    const report = await moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT });
    assert.equal(report.namespace, 'a');
  }));

  it('removes a target file the refused move created, and keeps a target that was there, empty or not', () => onFiles(async ({ dir, source, target }) => {
    await seedProduct(source);
    const running = await openStore(PRODUCT, { driver: nodeDriver(), path: source, owner: { id: 'product', leaseMs: 30000 } });
    const move = () => moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT });
    try {
      const before = filesIn(dir);
      assert.ok(!fs.existsSync(target));
      await assert.rejects(move(), { code: 'JD0021', message: /holds the source's owner lease/ });
      assert.ok(!fs.existsSync(target), 'the refused move left the target file it created');
      assert.deepEqual(filesIn(dir), before);
      // a target that was there stays, even one that holds nothing
      new DatabaseSync(target).close();
      await assert.rejects(move(), { code: 'JD0021' });
      assert.ok(fs.existsSync(target), 'the refused move removed a target it did not create');
    }
    finally { await running.close(); }
    fs.rmSync(target);
    // a move that succeeds into a missing target creates it
    assert.equal((await move()).namespace, 'a');
    assert.deepEqual(rows(target, "SELECT name FROM sqlite_master WHERE name = 'a__items'"), [{ name: 'a__items' }]);
  }));

  it('rolls the copy back when a table\'s foreign keys do not hold, and when a row count differs', () => onFiles(async ({ dir, source, target }) => {
    await seedProduct(source);
    await seedShared(target);
    // a post whose author is gone, written with the source's foreign keys off
    const db = new DatabaseSync(source);
    try { db.exec('PRAGMA foreign_keys = OFF; UPDATE "Post" SET "authorId" = \'ghost\';'); }
    finally { db.close(); }
    const before = { source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) };
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    { code: 'JD0023', message: /rolled back: table 'a__Post' holds 1 row\(s\) whose foreign key names no row of 'a__User'.*target file is as it was/ });
    assert.deepEqual({ source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) }, before);

    // a target that counts one row more than it holds
    const db2 = new DatabaseSync(source);
    try { db2.exec('UPDATE "Post" SET "authorId" = \'u1\';'); }
    finally { db2.close(); }
    const counting = tamperingDriver(nodeDriver(), { miscount: true });
    const again = { source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) };
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: counting, path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    { code: 'JD0023', message: /rolled back: table '\w+' holds \d+ row\(s\) where the source holds \d+/ });
    assert.deepEqual({ source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) }, again);
  }));

  it('refuses a source SQLite itself cannot rename, naming the rename, writing nothing', () => onFiles(async ({ dir, source, target }) => {
    await seedProduct(source);
    await seedShared(target);
    // a view over a table the file does not hold: SQLite refuses every table rename while it stands
    const db = new DatabaseSync(source);
    try { db.exec('CREATE VIEW broken AS SELECT * FROM missing;'); }
    finally { db.close(); }
    const before = { source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) };
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    { code: 'JD0021', message: /cannot move into namespace 'a': renaming table '\w+': error in view broken: no such table: main\.missing/ });
    assert.deepEqual({ source: hashOf(source), catalog: catalogOf(target), files: filesIn(dir) }, before);
  }));

  it('refuses a source whose view reads another view, which SQLite does not rename, writing nothing', () => onFiles(async ({ dir, source, target }) => {
    const db = new DatabaseSync(source);
    try { db.exec('CREATE TABLE t ( x integer primary key ); CREATE VIEW v1 AS SELECT x FROM t; CREATE VIEW v2 AS SELECT x FROM v1;'); }
    finally { db.close(); }
    await seedShared(target);
    const before = { source: hashOf(source), files: filesIn(dir) };
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT }),
    { code: 'JD0021', message: /the source's view 'v2' names view 'v1', which SQLite does not rename with a table/ });
    assert.deepEqual({ source: hashOf(source), files: filesIn(dir) }, before);
  }));

  it('refuses a document that runs steps, before anything is opened', async () => {
    const stepped = planModelMigration(OTHER, PRODUCT, { dialect: sqliteDialect, id: 'grow' }).migration;
    await assert.rejects(moveIntoNamespace({ driver: nodeDriver(), path: 'never.db' }, { driver: nodeDriver(), path: 'never-either.db' },
      { namespace: 'a', migration: stepped, baseline: OTHER, model: PRODUCT }),
    { code: 'JD0021', message: /migration 'grow' holds \d+ step\(s\): a move records a zero-step baseline document/ });
    assert.ok(!fs.existsSync('never.db') && !fs.existsSync('never-either.db'));
  });
});

describe('dropNamespace', () => {
  it('restores the target to the objects it held before a move, and keeps every other namespace and the owner lease', () => onFiles(async ({ source, target }) => {
    await seedProduct(source);
    await seedShared(target);
    const before = catalogOf(target);
    await moveIntoNamespace({ driver: nodeDriver(), path: source }, { driver: nodeDriver(), path: target },
      { namespace: 'a', migration: GENESIS, baseline: PRODUCT });
    assert.notDeepEqual(catalogOf(target), before);
    const { dropped } = await dropNamespace({ driver: nodeDriver(), path: target }, 'a');
    assert.ok(dropped.includes('table:a__items') && dropped.includes('table:a___jaren_migrations') && dropped.includes('index:a__items_byN'), dropped.join(', '));
    assert.ok(!dropped.some((name) => /_jaren_owner|:z__|:notes/.test(name)), dropped.join(', '));
    assert.deepEqual(catalogOf(target), before);
    assert.deepEqual(rows(target, 'SELECT key FROM "z__notes"'), [{ key: 'n1' }]);
    // and a namespace dropped again holds nothing to drop
    assert.deepEqual((await dropNamespace({ driver: nodeDriver(), path: target }, 'a')).dropped, []);
    await assert.rejects(dropNamespace({ driver: nodeDriver(), path: target }, /** @type {any} */ (undefined)), TypeError);
  }));
});

/**
 * A driver whose row counts in the main schema answer one row more than
 * the table holds (`miscount`), so a copy that verifies against it fails
 * its count, or whose statements matching `failOn` fail as SQLite fails one,
 * or that hands each file it opens to `beforeOpen` first.
 * @param {any} driver @param {{ miscount?: boolean, failOn?: RegExp, beforeOpen?: (path: string) => void }} tamper
 */
function tamperingDriver(driver, { miscount = false, failOn = undefined, beforeOpen = undefined }) {
  /** @param {any} statement */
  const miscounting = (statement) => ({ ...statement,
    all: (/** @type {any[]} */ params) => chain(statement.all(params), (/** @type {any[]} */ answer) => answer.map((row) => ({ n: Number(row.n) + 1 }))) });
  /** @param {any} connection @returns {any} */
  const wrapped = (connection) => ({ ...connection,
    exec: (/** @type {string} */ sql) => {
      if (failOn?.test(sql)) throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10, errstr: 'disk I/O error' });
      return connection.exec(sql);
    },
    prepare: (/** @type {string} */ sql, /** @type {any[]} */ ...rest) => chain(connection.prepare(sql, ...rest),
      (/** @type {any} */ statement) => (miscount && /^SELECT count\(\*\) AS n FROM main\./.test(sql) ? miscounting(statement) : statement)),
    transaction: (/** @type {(scope: any) => any} */ fn, /** @type {any[]} */ ...rest) => connection.transaction((/** @type {any} */ scope) => fn(wrapped(scope)), ...rest),
  });
  return { name: driver.name, dialect: driver.dialect, open: (/** @type {string} */ path, /** @type {any} */ options) => {
    beforeOpen?.(path);
    return chain(driver.open(path, options), wrapped);
  } };
}
