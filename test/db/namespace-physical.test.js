//@ts-check
/**
 * @file A store namespace holding a model with physical layouts (MODEL-FORMAT
 * §12), and the zero-step baseline receipt that adopts such tables in a
 * namespace (MIGRATION-FORMAT §6.2). A hand-spelled table moves into a
 * namespace as a host moves it: SQLite's own `ALTER TABLE … RENAME` renames
 * the table and rewrites every reference to it, double-quoted, and each index
 * and trigger of the table is created again behind the namespace's prefix in
 * the host's spelling. The namespace's store and its receipts read those
 * objects under their declared names; a name of one of the namespace's
 * objects compares however its text quotes it, and nothing else of the text
 * is relaxed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { openStore, planPhysicalMigration, planInvariants, migrate, migrationStatus, readSchema, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { logicalSql, sameCatalogSql } from '../../packages/db/src/namespace-sql.js';
import { tempDbPath } from './helpers.js';

const LAYOUT = { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' } } };
const SCHEMA = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } };
const MODEL = { $model: '0.1', entities: { Item: { schema: SCHEMA, physical: LAYOUT } } };
/** The same layout declaring its index. */
const INDEXED = { $model: '0.1', entities: { Item: { schema: SCHEMA,
  physical: { ...LAYOUT, indexes: [{ name: 'item_name', terms: [{ by: { $sql: 'column', name: 'name' } }] }] } } } };
/** The same layout with a rule the database enforces, by a trigger the engine plans. */
const RULED = { $model: '0.1', entities: { Item: { schema: SCHEMA, physical: LAYOUT,
  invariants: [{ name: 'positive', enforcement: 'database', on: ['update'], assert: { $ge: ['$.new.id', 0] } }] } } };

/** The table an application spelled by hand. */
const HAND = 'create table item ( id integer primary key , name text ); create index item_name on item ( name );';

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};

/** Execute `sql` on the file. @param {string} path @param {string} sql */
function exec(path, sql) {
  const db = new DatabaseSync(path);
  try { db.exec(sql); }
  finally { db.close(); }
}

/** The rows a query reads from the file. @param {string} path @param {string} sql */
function rows(path, sql) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); }
  finally { db.close(); }
}

/** The names and stored text of every object the file holds. @param {string} path */
const storedObjects = (path) => rows(path, 'SELECT type, name, sql FROM sqlite_schema ORDER BY name');

/**
 * Spell the hand-written table `sql` in the file with `values` in `item`, and
 * move it into `namespace` as a host does: SQLite renames the table, and each
 * of its indexes and triggers is created again behind the prefix from the
 * text SQLite left, its name bare. `move: false` leaves the table in the
 * default namespace; `recreate: false` renames the table alone.
 * @param {string} path @param {string} namespace @param {string} sql
 * @param {{ values?: string, move?: boolean, recreate?: boolean }} [options]
 */
function spell(path, namespace, sql, { values = "(1, 'a'), (2, 'b')", move = true, recreate = true } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
    db.exec(`INSERT INTO item VALUES ${values};`);
    if (!move) return;
    db.exec(`ALTER TABLE item RENAME TO "${namespace}__item";`);
    if (!recreate) return;
    const owned = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL")
      .all(`${namespace}__item`).map((row) => ({ type: String(row.type), name: String(row.name), sql: String(row.sql) }));
    for (const object of owned) {
      db.exec(`DROP ${object.type.toUpperCase()} "${object.name}";`);
      // the stored text names the object first, quoted or bare
      const named = object.sql.replace(object.sql.includes(`"${object.name}"`) ? `"${object.name}"` : object.name, `${namespace}__${object.name}`);
      db.exec(named);
    }
  }
  finally { db.close(); }
}

/** The declared names the store reads, in key order. @param {any} store */
const namesOf = (store) => store.entity('Item').execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it.name' });

/**
 * The baseline receipt reviewed on the file: the objects of `item` as
 * `namespace` reads them are its target. Without a namespace, the default
 * namespace's.
 * @param {string} path @param {string | undefined} namespace @param {string} [id]
 */
async function baselineOf(path, namespace, id = '0000-baseline') {
  const connection = await nodeDriver().open(path, {});
  try {
    const objects = (await readSchema(connection, undefined, namespace)).objects.filter((/** @type {any} */ object) => object.owner === 'item');
    return /** @type {any} */ (await planPhysicalMigration(connection, MODEL, MODEL, { id, steps: [],
      dispositions: Object.fromEntries(objects.map((/** @type {any} */ o) => [`${o.type}:${o.name}`, 'preserve'])),
      physicalTarget: { objects }, scope: { tables: ['item'] }, ...(namespace === undefined ? {} : { namespace }) }));
  }
  finally { connection.close(); }
}

describe('a store namespace holding physical layouts', () => {
  it('opens a hand-spelled table moved into the namespace, reading and writing it under its declared names', () => onFile(async (path) => {
    spell(path, 'a', HAND);
    const target = { driver: nodeDriver(), path, namespace: 'a' };
    const store = await openStore(MODEL, target);
    try {
      assert.deepEqual(await namesOf(store), ['a', 'b']);
      await store.entity('Item').create({ id: 3, name: 'c' });
      const introspected = JSON.stringify(await store.introspect());
      assert.match(introspected, /"item"/);
      assert.doesNotMatch(introspected, /a__/);
    }
    finally { await store.close(); }
    assert.deepEqual(rows(path, 'SELECT id, name FROM "a__item" ORDER BY id'), [{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }]);
    assert.deepEqual(rows(path, "SELECT name FROM sqlite_schema WHERE name = 'item'"), []);
    assert.equal((await migrationStatus(target, [], { model: MODEL })).drift, null);
  }));

  it('verifies a declared index behind the prefix, and refuses one left under its default name', () => onFile(async (path) => {
    spell(path, 'a', HAND);
    spell(path, 'b', HAND, { recreate: false });
    const store = await openStore(INDEXED, { driver: nodeDriver(), path, namespace: 'a' });
    try { assert.deepEqual(await namesOf(store), ['a', 'b']); }
    finally { await store.close(); }
    // `b` holds its table but its index keeps the default namespace's name
    await assert.rejects(openStore(INDEXED, { driver: nodeDriver(), path, namespace: 'b' }),
      { code: 'JD0002', message: /index 'b__item_name' is missing/ });
  }));

  it('verifies the rule trigger the engine plans, created again behind the prefix in a host\'s spelling', () => onFile(async (path) => {
    const programs = /** @type {any[]} */ (planInvariants(RULED, { dialect: sqliteDialect })).map((item) => item.sql).join(';\n');
    spell(path, 'a', `${HAND} ${programs};`);
    // the trigger SQLite rewrote is created again under a bare name of the namespace's
    assert.match(String(rows(path, "SELECT sql FROM sqlite_schema WHERE type = 'trigger'")[0]?.sql),
      /^CREATE TRIGGER a___jaren_rule_\d+_item_update AFTER UPDATE ON "a__item" /);
    const store = await openStore(RULED, { driver: nodeDriver(), path, namespace: 'a' });
    try { assert.deepEqual(await namesOf(store), ['a', 'b']); }
    finally { await store.close(); }
    // a trigger that tests another bound is no longer the planned one
    const changed = String(rows(path, "SELECT sql FROM sqlite_schema WHERE type = 'trigger'")[0]?.sql).replace('>= 0', '>= 1');
    exec(path, `DROP TRIGGER ${/^CREATE TRIGGER (\S+)/.exec(changed)?.[1]}; ${changed};`);
    await assert.rejects(openStore(RULED, { driver: nodeDriver(), path, namespace: 'a' }), { code: 'JD0002', message: /invariant trigger .* is missing or changed/ });
  }));

  it('keeps two namespaces\' tables of one name apart on one file, and the default namespace\'s beside them', () => onFile(async (path) => {
    spell(path, 'a', HAND, { values: "(1, 'a1'), (2, 'a2')" });
    spell(path, 'b', HAND, { values: "(1, 'b1'), (2, 'b2'), (3, 'b3')" });
    spell(path, 'a', HAND, { values: "(1, 'd1'), (2, 'd2')", move: false });
    for (const [namespace, wanted] of [['a', ['a1', 'a2']], ['b', ['b1', 'b2', 'b3']], [undefined, ['d1', 'd2']]]) {
      const store = await openStore(MODEL, { driver: nodeDriver(), path, ...(namespace === undefined ? {} : { namespace }) });
      try { assert.deepEqual(await namesOf(store), wanted, String(namespace)); }
      finally { await store.close(); }
    }
  }));
});

describe('the zero-step baseline receipt in a namespace', () => {
  it('adopts each namespace\'s table by its own receipt, which names no namespace, and each status is up to date', () => onFile(async (path) => {
    spell(path, 'a', HAND);
    spell(path, 'b', HAND);
    const receipts = { a: await baselineOf(path, 'a'), b: await baselineOf(path, 'b') };
    assert.doesNotMatch(JSON.stringify(receipts.a), /a__/);
    assert.deepEqual(receipts.a.physical.scope, { tables: ['item'] });
    assert.deepEqual(receipts.a.physical.source.map((/** @type {any} */ o) => `${o.type}:${o.name}`), ['index:item_name', 'table:item']);
    // the same tables in two namespaces: one document
    assert.equal(JSON.stringify(receipts.a), JSON.stringify(receipts.b));
    for (const namespace of /** @type {const} */ (['a', 'b'])) {
      const target = { driver: nodeDriver(), path, namespace };
      assert.deepEqual((await migrate(target, [receipts[namespace]], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['0000-baseline']);
    }
    for (const namespace of /** @type {const} */ (['a', 'b'])) {
      const status = /** @type {any} */ (await migrationStatus({ driver: nodeDriver(), path, namespace }, [receipts[namespace]], { model: MODEL }));
      assert.deepEqual([status.applied, status.drift, status.upToDate, status.baseline], [['0000-baseline'], null, true, '0000-baseline'], namespace);
      const store = await openStore(MODEL, { driver: nodeDriver(), path, namespace });
      try { assert.deepEqual(await namesOf(store), ['a', 'b']); }
      finally { await store.close(); }
    }
    // the default namespace keeps no history of theirs
    assert.deepEqual((await migrationStatus({ driver: nodeDriver(), path }, [])).applied, []);
    // a namespace's status reads its own table: `b`'s, changed, is `b`'s drift alone
    exec(path, 'DROP INDEX b__item_name; CREATE INDEX b__item_name ON "b__item" (name, id);');
    assert.equal((await migrationStatus({ driver: nodeDriver(), path, namespace: 'a' }, [receipts.a], { model: MODEL })).drift, null);
    assert.equal((await migrationStatus({ driver: nodeDriver(), path, namespace: 'b' }, [receipts.b], { model: MODEL })).drift, 'different index:item_name');
  }));

  it('refuses, when the plan is made, an assertion the namespace cannot run over its own tables', () => onFile(async (path) => {
    spell(path, 'a', HAND);
    const connection = await nodeDriver().open(path, {});
    try {
      assert.throws(() => planPhysicalMigration(connection, MODEL, MODEL, { id: 'x', steps: [], namespace: 'a',
        dispositions: { 'index:item_name': 'preserve', 'table:item': 'preserve' },
        scope: { tables: ['item'] }, assertions: [{ sql: 'SELECT count(*) AS n FROM item', expected: [{ n: 2 }] }] }),
      { code: 'JD0021', message: /names 'item' without quotes/ });
    }
    finally { connection.close(); }
  }));

  it('refuses a namespace of an older shape than the reviewed one, naming the object by its declared name, and records nothing', () => onFile(async (reference) => {
    spell(reference, 'a', HAND);
    const baseline = await baselineOf(reference, 'a');
    for (const [sql, options, named] of /** @type {const} */ ([
      ['create table item ( id integer primary key , name text );', {}, 'index:item_name is missing'],
      ['create table item ( id integer primary key , name text not null ); create index item_name on item ( name );', {}, 'table:item differs'],
      [`${HAND} create index item_extra on item ( id , name );`, {}, 'index:item_extra is not in the plan'],
      [HAND, { recreate: false }, "index:item_name of table 'item' is not named behind namespace 'a' ('a__item_name')"],
    ])) {
      await onFile(async (path) => {
        spell(path, 'a', sql, options);
        const before = storedObjects(path);
        await assert.rejects(migrate({ driver: nodeDriver(), path, namespace: 'a' }, [baseline], { baseline: MODEL, model: MODEL, shadow: false }),
          { code: 'JD0020', message: `JD0020: the physical source schema changed after the plan was prepared: ${named}` });
        assert.deepEqual(storedObjects(path), before);
      });
    }
  }));

  it('runs a receipt reviewed before the move: a name the namespace moved compares however SQLite requoted it', () => onFile(async (path) => {
    spell(path, 'a', HAND, { move: false });
    const reviewed = await baselineOf(path, undefined);
    assert.equal(reviewed.physical.source.find((/** @type {any} */ o) => o.type === 'index').sql, 'CREATE INDEX item_name on item ( name )');
    exec(path, 'ALTER TABLE item RENAME TO "a__item"; DROP INDEX item_name; CREATE INDEX a__item_name on "a__item" ( name );');
    const target = { driver: nodeDriver(), path, namespace: 'a' };
    assert.deepEqual((await migrate(target, [reviewed], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['0000-baseline']);
    assert.equal((await migrationStatus(target, [reviewed], { model: MODEL })).drift, null);
  }));

  it('refuses a hand-written step of a physical plan in a namespace, and plans no receipt over an object it cannot name', () => onFile(async (path) => {
    spell(path, 'a', HAND);
    const baseline = await baselineOf(path, 'a');
    const stepped = { ...baseline, steps: [{ kind: 'ddl', sql: 'CREATE INDEX "item_extra" ON "item" ("id")' }] };
    await assert.rejects(migrate({ driver: nodeDriver(), path, namespace: 'a' }, [stepped], { baseline: MODEL, model: MODEL, shadow: false }),
      { code: 'JD0021', message: /^JD0021: migration '0000-baseline' step 0 \(ddl\) is not the planner's rendering of the document's endpoints, which namespace 'a' does not run/ });
    // `b`'s table keeps an index under the default namespace's name, and `c`'s view reads the default namespace's table
    spell(path, 'c', HAND);
    spell(path, 'b', HAND, { recreate: false });
    exec(path, 'CREATE TABLE item ( id integer primary key ); CREATE TRIGGER c__item_copy AFTER INSERT ON "c__item" BEGIN INSERT INTO item VALUES (new.id); END;');
    await assert.rejects(baselineOf(path, 'b'), { code: 'JD0021', message: /index:item_name of table 'item' is not named behind namespace 'b'/ });
    await assert.rejects(baselineOf(path, 'c'), { code: 'JD0021', message: /trigger:item_copy names 'item', which namespace 'c' does not spell as one of its objects/ });
  }));
});

describe('catalog text under a namespace\'s logical names', () => {
  it('reads every name of the namespace\'s objects without its prefix: bare, quoted, a qualifier and a FROM list\'s', () => {
    for (const [held, logical] of [
      ['CREATE INDEX a__item_name on "a__item" ( name )', 'CREATE INDEX "item_name" on "item" ( name )'],
      ['CREATE VIEW a__v AS SELECT "a__item".name FROM "a__item", a__part WHERE "a__item".id = a__part.item',
        'CREATE VIEW "v" AS SELECT "item".name FROM "item", "part" WHERE "item".id = "part".item'],
      ['CREATE TRIGGER a__t AFTER UPDATE OF name, id ON "a__item" BEGIN UPDATE a__part SET item = new.id; END',
        'CREATE TRIGGER "t" AFTER UPDATE OF name, id ON "item" BEGIN UPDATE "part" SET item = new.id; END'],
      // a join's condition, a column and another namespace's name are not the namespace's objects
      ['CREATE VIEW a__w AS SELECT a__x FROM "a__item" JOIN b__item ON a__flag AND 1', 'CREATE VIEW "w" AS SELECT a__x FROM "item" JOIN b__item ON a__flag AND 1'],
    ]) assert.equal(logicalSql('a', held), logical, held);
  });

  it('compares a name the namespace moved however it is quoted, and nothing else', () => {
    const same = (/** @type {string} */ saved, /** @type {string} */ held) => sameCatalogSql('a', saved, held);
    assert.ok(same('CREATE INDEX item_name on item ( name )', 'CREATE INDEX a__item_name on "a__item" ( name )'));
    assert.ok(same('CREATE INDEX "Item_Name" on "item" ( name )', 'CREATE INDEX A__item_name on "a__ITEM" ( name )'));
    // another spacing, a column of the prefix's form, the default namespace's table and another namespace's are other text
    assert.ok(!same('CREATE INDEX item_name on item (name)', 'CREATE INDEX a__item_name on "a__item" ( name )'));
    assert.ok(!same('CREATE INDEX item_name on item ( name )', 'CREATE INDEX a__item_name on "a__item" ( a__name )'));
    assert.ok(!same('CREATE VIEW v AS SELECT name FROM item', 'CREATE VIEW a__v AS SELECT name FROM item'));
    assert.ok(!same('CREATE VIEW v AS SELECT name FROM item', 'CREATE VIEW a__v AS SELECT name FROM "item"'));
    assert.ok(!same('CREATE VIEW v AS SELECT name FROM item', 'CREATE VIEW a__v AS SELECT name FROM b__item'));
  });
});
