//@ts-check
/**
 * @file What adopting an existing database through a zero-step baseline
 * receipt promises (MIGRATION-FORMAT "Adopting history on an existing
 * populated schema", §12 Drift). The receipt carries the reviewed objects as
 * its saved target, so a database of an older shape than the one reviewed is
 * refused and nothing is recorded. An adopted table keeps the spelling its
 * database stored: a later model change that leaves it alone plans no step
 * for it, the database is no drift after that change, and the stored text is
 * unchanged.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { openStore, planPhysicalMigration, planCollection, normalizeModel, migrate, migrationStatus, readSchema, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const MODEL = { $model: '0.1', entities: { Item: { schema: { type: 'object', properties: {
  id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } },
physical: { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' } } } } } };
/** The same model and one collection more, a change that leaves the adopted table alone. */
const NEXT = { ...MODEL, collections: { notes: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, text: { type: 'string' } } }, key: '/id' } } };

/** A database holding the given SQL, with two rows in `item`. @param {string} sql */
function database(sql) {
  const temp = tempDbPath();
  const db = new DatabaseSync(temp.dbPath);
  db.exec(sql);
  db.exec("INSERT INTO item VALUES (1, 'a'), (2, 'b');");
  db.close();
  return temp;
}

/** The baseline receipt reviewed on the database at `dbPath`: its own objects of `item` are the target. @param {string} dbPath */
async function baselineOf(dbPath) {
  const connection = await nodeDriver().open(dbPath, {});
  try {
    const objects = readSchema(connection).objects.filter((/** @type {any} */ object) => object.owner === 'item');
    return /** @type {any} */ (planPhysicalMigration(connection, MODEL, MODEL, { id: '0000-baseline', steps: [],
      dispositions: Object.fromEntries(objects.map((/** @type {any} */ o) => [`${o.type}:${o.name}`, 'preserve'])),
      physicalTarget: { objects }, scope: { tables: ['item'] } }));
  }
  finally { connection.close(); }
}

/** The names and stored text of every object a database holds. @param {string} dbPath */
function storedObjects(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all().map((row) => ({ ...row })); }
  finally { db.close(); }
}

const CURRENT = 'CREATE TABLE item(id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX item_name ON item(name);';

describe('adopting a database through a baseline receipt', () => {
  it('refuses a database of an older shape than the reviewed one, naming the object that differs, and records nothing', async () => {
    const reference = database(CURRENT);
    try {
      const baseline = await baselineOf(reference.dbPath);
      for (const [sql, named] of [
        ['CREATE TABLE item(id INTEGER PRIMARY KEY, name TEXT);', 'index:item_name is missing'],
        ['CREATE TABLE item(id INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE INDEX item_name ON item(name);', 'table:item differs'],
        [`${CURRENT} CREATE INDEX item_extra ON item(id, name);`, 'index:item_extra is not in the plan'],
      ]) {
        const other = database(sql);
        try {
          const before = storedObjects(other.dbPath);
          await assert.rejects(migrate({ driver: nodeDriver(), path: other.dbPath }, [baseline], { baseline: MODEL, model: MODEL, shadow: false }),
            { code: 'JD0020', message: `JD0020: the physical source schema changed after the plan was prepared: ${named}` });
          assert.deepEqual(storedObjects(other.dbPath), before);
        }
        finally { other.cleanup(); }
      }
    }
    finally { reference.cleanup(); }
  });

  it('keeps an adopted table in the spelling its database stored: an unrelated change plans no step for it and is no drift', async () => {
    const spelled = 'create table "item" ( id integer primary key , name text ); create index item_name on item ( name );';
    const adopted = database(spelled);
    try {
      const baseline = await baselineOf(adopted.dbPath);
      const target = { driver: nodeDriver(), path: adopted.dbPath };
      assert.deepEqual((await migrate(target, [baseline], { baseline: MODEL, model: MODEL, shadow: false })).applied, ['0000-baseline']);
      const before = storedObjects(adopted.dbPath).filter((/** @type {any} */ o) => o.name.startsWith('item'));
      // the new collection's DDL, as the store plans the collection
      const steps = planCollection('notes', normalizeModel(NEXT).get('notes'), sqliteDialect).createSql
        .map((/** @type {string} */ sql) => ({ kind: 'ddl', sql }));
      const connection = await nodeDriver().open(adopted.dbPath, {});
      let next;
      try {
        const objects = readSchema(connection).objects.filter((/** @type {any} */ object) => object.owner === 'item');
        next = /** @type {any} */ (await planPhysicalMigration(connection, MODEL, NEXT, { id: '0001-notes', steps,
          dispositions: Object.fromEntries(objects.map((/** @type {any} */ o) => [`${o.type}:${o.name}`, 'preserve'])),
          scope: { tables: ['item', 'notes'] } }));
      }
      finally { connection.close(); }
      for (const step of next.steps) assert.doesNotMatch(JSON.stringify(step), /\bitem\b/, `a step touches the adopted table: ${JSON.stringify(step)}`);
      assert.deepEqual((await migrate(target, [baseline, next], { baseline: MODEL, model: NEXT, shadow: false })).applied, ['0001-notes']);
      const status = /** @type {any} */ (await migrationStatus(target, [baseline, next], { model: NEXT }));
      assert.equal(status.drift, null);
      assert.equal(status.upToDate, true);
      assert.deepEqual(storedObjects(adopted.dbPath).filter((/** @type {any} */ o) => o.name.startsWith('item')), before);
      const store = await openStore(NEXT, target);
      try { assert.deepEqual(await store.entity('Item').execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it.name' }), ['a', 'b']); }
      finally { await store.close(); }
    }
    finally { adopted.cleanup(); }
  });
});
