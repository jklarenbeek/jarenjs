//@ts-check
/**
 * @file Two retypes on PostgreSQL. A self-referencing entity whose key is
 * retyped (into text, or by gaining or dropping its allocation) is rebuilt as
 * any referenced entity is: its temporary table is created without the key
 * to its own entity, which would reference the old table and its old type,
 * and the key is added to the rebuilt table, validated, in the same
 * transaction; the rows' references are kept and retyped, and the store reads
 * the table back as a fresh create of the target model reads it. An entity
 * that gains a reference to itself is rebuilt with it the same way. SQLite's
 * rebuild still creates the temporary table with the reference. A number or an
 * integer retyped into text in a column that qualifies for an in-place retype
 * (no key, no foreign key's column, read by no index, on a table another table
 * references) changes in place, through a function in the store's schema
 * that holds the rebuild's spelling, created and dropped by the link: the
 * text is byte for byte the rebuild's, and the store's spelling SQLite's
 * rebuild gives, in the default namespace and in store namespaces (two of
 * one schema at once among them), by a role without the `TEMPORARY`
 * privilege too, and no such function is left after a link. On the server
 * `JAREN_PG_URL` names, a schema per case, dropped after.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { openStore, planModelMigration, migrate, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const PG_URL = process.env.JAREN_PG_URL;
const skip = !PG_URL && 'JAREN_PG_URL is not set';
let schemaNumber = 0;

/** @param {(context: { pool: any, schema: string, driver: (namespace?: string) => any }) => Promise<void>} run */
async function withSchema(run) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: PG_URL, max: 4 });
  const schema = `jaren_retype_${process.pid}_${schemaNumber++}`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  try { await run({ pool, schema, driver: () => postgresDriver(pool, { schema }) }); }
  finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

/** @template T @param {(context: { pool: any, schema: string, driver: () => any }) => Promise<T>} run @returns {Promise<T>} */
const withSchemaResult = async (run) => {
  /** @type {any} */
  let result;
  await withSchema(async (context) => { result = await run(context); });
  return result;
};

/** The link from `from` to `to` on PostgreSQL, without its draft steps. @param {any} from @param {any} to @param {string} schema */
function planned(from, to, schema) {
  const { migration } = planModelMigration(from, to, { dialect: postgresDialect({ schema }), id: 'r' });
  migration.steps = migration.steps.filter((/** @type {any} */ step) => step.draft !== true);
  return migration;
}

/** Every foreign key of `table` in `schema`: its name, whether it is validated, and its definition. @param {any} pool @param {string} schema @param {string} table */
const foreignKeys = async (pool, schema, table) => (await pool.query('SELECT c.conname AS name, c.convalidated AS validated, '
  + 'pg_catalog.pg_get_constraintdef(c.oid) AS definition FROM pg_catalog.pg_constraint c '
  + "WHERE c.contype = 'f' AND c.conrelid = pg_catalog.to_regclass($1) ORDER BY 1", [`"${schema}"."${table}"`])).rows
  .map((/** @type {any} */ row) => ({ ...row, definition: row.definition.replaceAll(`${schema}.`, '') }));

/** The model `store` reads back, as JSON whose member order does not count. @param {any} store */
const readBack = async (store) => {
  const sorted = (/** @type {any} */ value) => (Array.isArray(value) ? value.map(sorted) : value !== null && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);
  return JSON.stringify(sorted((await store.introspect()).model));
};

/** What a fresh create of `model` reads back as, and the foreign keys of `table`. @param {any} model @param {string} table */
const freshly = (model, table) => withSchemaResult(async ({ pool, schema, driver }) => {
  const store = await openStore(model, { driver: driver() });
  try { return { model: await readBack(store), keys: await foreignKeys(pool, schema, table) }; }
  finally { await store.close(); }
});

/** What a write answers: `'ok'`, or the code it is refused with. @param {Promise<any>} write */
const verdict = (write) => write.then(() => 'ok', (/** @type {any} */ error) => error.code);

/** An entity `P` keyed by `id` of `type`, whose `up` references a `P` by `pid`, cleared where it is deleted. @param {string} type */
const linked = (type) => ({ $model: '0.1', entities: { P: { schema: { type: 'object', properties: {
  id: { type, 'x-entity': { key: true } }, up: { 'x-entity': { relation: { to: 'P', via: 'pid', onDelete: 'setNull' } } } } } } } });

describe('postgres: a self-referencing entity whose key is retyped', { skip }, () => {
  it('rebuilds, its temporary table without the key to itself, and keeps every reference, retyped', async () => {
    const [from, to] = [linked('number'), linked('string')];
    const fresh = await freshly(to, 'P');
    await withSchema(async ({ pool, schema, driver }) => {
      let store = await openStore(from, { driver: driver() });
      try {
        await store.entity('P').create({ id: 1 });
        await store.entity('P').create({ id: 2, pid: 1 });
        await store.entity('P').create({ id: 2.5, pid: 2 });
      }
      finally { await store.close(); }
      const migration = planned(from, to, schema);
      assert.deepEqual(migration.steps.map((/** @type {any} */ step) => step.kind), ['rebuild']);
      const temporary = migration.steps[0].create.find((/** @type {string} */ sql) => sql.startsWith('CREATE TABLE "P__rebuild" '));
      assert.ok(temporary !== undefined && !temporary.includes('REFERENCES'), temporary);
      await migrate({ driver: driver() }, [migration], { baseline: from, model: to, shadow: false });
      assert.deepEqual((await pool.query(`SELECT "id", "pid" FROM "${schema}"."P" ORDER BY rid`)).rows,
        [{ id: '1', pid: null }, { id: '2', pid: '1' }, { id: '2.5', pid: '2' }]);
      // the key is back, validated, under the name and with the action a fresh create gives it
      assert.deepEqual(await foreignKeys(pool, schema, 'P'), fresh.keys);
      assert.equal(fresh.keys.length, 1);
      assert.equal(fresh.keys[0].validated, true);
      store = await openStore(to, { driver: driver() });
      try {
        assert.equal(await readBack(store), fresh.model);
        assert.equal(await verdict(store.entity('P').create({ id: 'x', pid: 'nobody' })), 'JD2005');
        assert.equal(await verdict(store.entity('P').create({ id: 'y', pid: '2.5' })), 'ok');
        await store.entity('P').delete('1');
        assert.equal((await store.entity('P').asNoTracking().get('2'))?.pid, undefined);
      }
      finally { await store.close(); }
    });
  });

  for (const gain of [true, false]) {
    it(`rebuilds where its key ${gain ? 'gains' : 'drops'} its allocation, the column that references it retyped with it`, async () => {
      const key = (/** @type {boolean} */ auto) => ({ type: 'integer', 'x-entity': auto ? { key: true, default: 'auto' } : { key: true } });
      const children = { 'x-entity': { relation: { to: 'Category', many: true, via: 'parentId', onDelete: 'cascade' } } };
      // the name's enum is a change only a rebuild makes
      const tree = (/** @type {boolean} */ auto, /** @type {boolean} */ closed) => ({ $model: '0.1', entities: { Category: { schema: {
        type: 'object', properties: { cid: key(auto), name: closed ? { type: 'string', enum: ['a', 'b', 'c'] } : { type: 'string' },
          parentId: { type: 'integer' }, children } } } } });
      const [from, to] = [tree(!gain, false), tree(gain, true)];
      const fresh = await freshly(to, 'Category');
      await withSchema(async ({ pool, schema, driver }) => {
        let store = await openStore(from, { driver: driver() });
        try {
          await store.entity('Category').create(gain ? { cid: 1, name: 'a' } : { name: 'a' });
          await store.entity('Category').create(gain ? { cid: 2, name: 'b', parentId: 1 } : { name: 'b', parentId: 1 });
        }
        finally { await store.close(); }
        const migration = planned(from, to, schema);
        assert.deepEqual(migration.steps.filter((/** @type {any} */ step) => step.kind === 'rebuild').map((/** @type {any} */ step) => step.table),
          ['Category']);
        await migrate({ driver: driver() }, [migration], { baseline: from, model: to, shadow: false });
        const types = (await pool.query('SELECT column_name AS c, data_type AS d FROM information_schema.columns '
          + "WHERE table_schema = $1 AND table_name = 'Category' AND column_name IN ('cid', 'parentId') ORDER BY 1", [schema])).rows;
        const kind = gain ? 'bigint' : 'numeric';
        assert.deepEqual(types, [{ c: 'cid', d: kind }, { c: 'parentId', d: kind }]);
        assert.deepEqual(await foreignKeys(pool, schema, 'Category'), fresh.keys);
        store = await openStore(to, { driver: driver() });
        try {
          assert.equal(await readBack(store), fresh.model);
          const third = await store.entity('Category').create(gain ? { name: 'c', parentId: 2 } : { cid: 3, name: 'c', parentId: 2 });
          assert.equal(third.cid, 3);
          // the cascade holds through the rebuilt key
          await store.entity('Category').delete(1);
          assert.deepEqual((await pool.query(`SELECT count(*)::int AS n FROM "${schema}"."Category"`)).rows, [{ n: 0 }]);
        }
        finally { await store.close(); }
      });
    });
  }

  it('an entity that gains a reference to itself is rebuilt with the key added to the finished table', async () => {
    const plain = { $model: '0.1', entities: { P: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } } } } } } };
    const to = linked('string');
    const fresh = await freshly(to, 'P');
    await withSchema(async ({ pool, schema, driver }) => {
      let store = await openStore(plain, { driver: driver() });
      try { await store.entity('P').create({ id: 'a' }); }
      finally { await store.close(); }
      const migration = planned(plain, to, schema);
      assert.deepEqual(migration.steps.filter((/** @type {any} */ step) => step.kind === 'rebuild').map((/** @type {any} */ step) => step.table), ['P']);
      await migrate({ driver: driver() }, [migration], { baseline: plain, model: to, shadow: false });
      assert.deepEqual(await foreignKeys(pool, schema, 'P'), fresh.keys);
      store = await openStore(to, { driver: driver() });
      try {
        assert.equal(await readBack(store), fresh.model);
        assert.equal(await verdict(store.entity('P').create({ id: 'b', pid: 'a' })), 'ok');
        assert.equal(await verdict(store.entity('P').create({ id: 'c', pid: 'nobody' })), 'JD2005');
      }
      finally { await store.close(); }
    });
  });
});

describe('sqlite: a self-referencing entity whose key is retyped', () => {
  it('rebuilds as it did, its temporary table referencing the table by name, and keeps every reference, retyped', async () => {
    const [from, to] = [linked('number'), linked('string')];
    const { migration } = planModelMigration(from, to, { dialect: sqliteDialect, id: 'r' });
    migration.steps = migration.steps.filter((/** @type {any} */ step) => step.draft !== true);
    const rebuild = migration.steps.find((/** @type {any} */ step) => step.kind === 'rebuild');
    assert.match(rebuild.create[0], /REFERENCES "P"/);
    const { dbPath, cleanup } = tempDbPath();
    try {
      let store = await openStore(from, { driver: nodeDriver(), path: dbPath });
      try {
        await store.entity('P').create({ id: 1 });
        await store.entity('P').create({ id: 2.5, pid: 1 });
      }
      finally { await store.close(); }
      await migrate({ driver: nodeDriver(), path: dbPath }, [migration], { baseline: from, model: to });
      store = await openStore(to, { driver: nodeDriver(), path: dbPath });
      try {
        assert.equal((await store.entity('P').asNoTracking().get('2.5'))?.pid, '1');
        assert.equal(await verdict(store.entity('P').create({ id: 'x', pid: 'nobody' })), 'JD2005');
      }
      finally { await store.close(); }
    }
    finally { cleanup(); }
  });
});

const comments = { 'x-entity': { relation: { to: 'Comment', many: true, via: 'postId', onDelete: 'cascade' } } };
const comment = { schema: { type: 'object', properties: {
  cid: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, postId: { type: 'integer' } } } };
/** A post another entity references, whose `n` is of `type`: its retype changes in place. @param {string} type */
const referenced = (type) => ({ $model: '0.1', entities: { Post: { schema: { type: 'object', properties: {
  pid: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, n: { type }, comments } } }, Comment: comment } });
/** A post nothing references: its retype rebuilds the table. @param {string} type */
const alone = (type) => ({ $model: '0.1', entities: { Post: { schema: { type: 'object', properties: {
  pid: { type: 'integer', 'x-entity': { key: true, default: 'auto' } }, n: { type } } } } } });

/** The numbers each engine's store writes and then spells, with the text `String()` gives each. */
const NUMBERS = [0, -0, 1, -1.5, 0.1, 123.456, 1e-6, 1e-7, 5e-324, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, -(2 ** 53),
  1e20, 1e21, 1.5e300, 1.7976931348623157e308, undefined];
const INTEGERS = [0, 12, -7, 2 ** 53 - 1, 2 ** 53, -(2 ** 53), undefined];
/** Values only a statement writes, which PostgreSQL's numeric holds as written. */
const WRITTEN = { number: ['12.0', '9007199254740993', '1e400', '-1e400', '1e-400', '0.30000000000000004'],
  integer: ['12.0', '9007199254740993', '1e21', '-1e21', '123456789012345678901234'] };

/** The text each row's `n` holds once `make`'s `n` is retyped from `type` into text on PostgreSQL, and the link's steps;
 * `shadowed`, the link replayed first behind a prefix, as a run does by default.
 * @param {(type: string) => any} make @param {string} type @param {any[]} values @param {string[]} written
 * @param {string} [namespace] @param {boolean} [shadowed] */
const spelledOnPostgres = (make, type, values, written, namespace = undefined, shadowed = false) => withSchemaResult(async ({ pool, schema, driver }) => {
  const [from, to] = [make(type), make('string')];
  const table = namespace === undefined ? 'Post' : `${namespace}__Post`;
  const store = await openStore(from, { driver: driver(), ...(namespace === undefined ? {} : { namespace }) });
  try { for (const n of values) await store.entity('Post').create(n === undefined ? {} : { n }); }
  finally { await store.close(); }
  for (const text of written) await pool.query(`INSERT INTO "${schema}"."${table}" ("n", "doc") VALUES ($1::numeric, '{}')`, [text]);
  const migration = planned(from, to, schema);
  await migrate({ driver: driver(), ...(namespace === undefined ? {} : { namespace }) }, [migration],
    { baseline: from, model: to, ...(shadowed ? {} : { shadow: false }) });
  const texts = (await pool.query(`SELECT "n" FROM "${schema}"."${table}" ORDER BY "pid"`)).rows.map((/** @type {any} */ row) => row.n);
  return { texts, left: await leftFunctions(pool), steps: migration.steps };
});

/** The functions a link that spells a number as text left in the database, under any name a namespace
 * could give one: the link drops the one it created. @param {any} pool @returns {Promise<number>} */
const leftFunctions = async (pool) =>
  (await pool.query("SELECT count(*)::int AS n FROM pg_catalog.pg_proc WHERE proname LIKE '%jaren\\_number\\_text%'")).rows[0].n;

/** The same on SQLite, which rebuilds either table. @param {(type: string) => any} make @param {string} type @param {any[]} values */
const spelledOnSqlite = async (make, type, values) => {
  const [from, to] = [make(type), make('string')];
  const { dbPath, cleanup } = tempDbPath();
  try {
    const store = await openStore(from, { driver: nodeDriver(), path: dbPath });
    try { for (const n of values) await store.entity('Post').create(n === undefined ? {} : { n }); }
    finally { await store.close(); }
    const { migration } = planModelMigration(from, to, { dialect: sqliteDialect, id: 'r' });
    migration.steps = migration.steps.filter((/** @type {any} */ step) => step.draft !== true);
    assert.ok(migration.steps.some((/** @type {any} */ step) => step.kind === 'rebuild'), 'SQLite rebuilds');
    await migrate({ driver: nodeDriver(), path: dbPath }, [migration], { baseline: from, model: to });
    const raw = new DatabaseSync(dbPath);
    try { return raw.prepare('SELECT "n" FROM "Post" ORDER BY "pid"').all().map((row) => row.n); }
    finally { raw.close(); }
  }
  finally { cleanup(); }
};

describe('postgres: a number or an integer retyped into text in place', { skip }, () => {
  for (const [type, values] of /** @type {[string, any[]][]} */ ([['number', NUMBERS], ['integer', INTEGERS]])) {
    it(`${type === 'integer' ? 'an' : 'a'} ${type} column: no rebuild, and the text the rebuild and SQLite's rebuild spell, byte for byte`, async () => {
      const expected = values.map((value) => (value === undefined ? null : String(value)));
      const inPlace = await spelledOnPostgres(referenced, type, values, WRITTEN[/** @type {'number' | 'integer'} */ (type)]);
      const rebuilt = await spelledOnPostgres(alone, type, values, WRITTEN[/** @type {'number' | 'integer'} */ (type)]);
      assert.ok(inPlace.steps.every((/** @type {any} */ step) => step.kind !== 'rebuild'), 'no rebuild');
      assert.deepEqual(rebuilt.steps.map((/** @type {any} */ step) => step.kind), ['rebuild']);
      const sql = inPlace.steps.map((/** @type {any} */ step) => step.sql);
      const created = sql.findIndex((/** @type {string} */ text) => text.startsWith('CREATE FUNCTION "_jaren_number_text"(numeric) RETURNS text '));
      const retyped = sql.findIndex((/** @type {string} */ text) => text.startsWith('ALTER TABLE "Post" ALTER COLUMN "n" TYPE text COLLATE "C" USING '));
      const dropped = sql.indexOf('DROP FUNCTION "_jaren_number_text"(numeric)');
      assert.ok(created > 0 && retyped > created && dropped > retyped, JSON.stringify(sql));
      assert.match(sql[retyped], type === 'number' ? / USING "_jaren_number_text"\("n"\)$/ : / ELSE "_jaren_number_text"\("n"\) END$/);
      assert.deepEqual([inPlace.left, rebuilt.left], [0, 0]);
      assert.deepEqual(inPlace.texts, rebuilt.texts);
      assert.deepEqual(inPlace.texts.filter((_, at) => at < values.length), expected);
      assert.deepEqual(await spelledOnSqlite(alone, type, values), expected);
      assert.deepEqual(await spelledOnSqlite(referenced, type, values), expected);
    });
  }

  it('the values only a statement writes read as the rebuild spells them', async () => {
    // replayed first behind a prefix, as a run does by default
    const inPlace = await spelledOnPostgres(referenced, 'number', [], WRITTEN.number, undefined, true);
    assert.deepEqual(inPlace.texts, (await spelledOnPostgres(alone, 'number', [], WRITTEN.number)).texts);
    assert.deepEqual(inPlace.texts, ['12', '9007199254740993', 'Infinity', '-Infinity', '0', '0.30000000000000004']);
    const integers = await spelledOnPostgres(referenced, 'integer', [], WRITTEN.integer);
    assert.deepEqual(integers.texts, (await spelledOnPostgres(alone, 'integer', [], WRITTEN.integer)).texts);
    assert.deepEqual(integers.texts, ['12', '9007199254740993', '1e+21', '-1e+21', '1.2345678901234568e+23']);
  });

  it('in a store namespace, the same text, through the same function', async () => {
    const inNamespace = await spelledOnPostgres(referenced, 'number', NUMBERS, [], 'tenant');
    assert.deepEqual(inNamespace.texts, NUMBERS.map((value) => (value === undefined ? null : String(value))));
    assert.equal(inNamespace.left, 0);
  });

  it('two namespaces of one schema, each retyping in place in a link of its own run at once', () => withSchema(async ({ pool, schema, driver }) => {
    const [from, to] = [referenced('number'), referenced('string')];
    const values = { a: [0.1, 1e21], b: [-1.5, 5e-324, 2 ** 53] };
    for (const [namespace, numbers] of Object.entries(values)) {
      const store = await openStore(from, { driver: driver(), namespace });
      try { for (const n of numbers) await store.entity('Post').create({ n }); }
      finally { await store.close(); }
    }
    const migration = planned(from, to, schema);
    await Promise.all(Object.keys(values).map((namespace) =>
      migrate({ driver: driver(), namespace }, [migration], { baseline: from, model: to, shadow: false })));
    for (const [namespace, numbers] of Object.entries(values)) {
      const texts = (await pool.query(`SELECT "n" FROM "${schema}"."${namespace}__Post" ORDER BY "pid"`)).rows.map((/** @type {any} */ row) => row.n);
      assert.deepEqual(texts, numbers.map(String), namespace);
    }
    assert.equal(await leftFunctions(pool), 0);
  }));
});

describe('postgres: a role without the TEMPORARY privilege', { skip }, () => {
  it('retypes a number into text in place, the function in the store\'s schema', async (t) => {
    const { default: pg } = await import('pg');
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    try {
      // a database of its own whose TEMPORARY no role holds, and a role that owns the store's schema there and no more
      const [me] = (await admin.query('SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user')).rows;
      if (me.rolsuper !== true) {
        t.skip('making a database whose TEMPORARY privilege is revoked and acting as a role of its own takes a superuser');
        return;
      }
      const role = `jaren_retype_role_${process.pid}`, database = `jaren_retype_${process.pid}`;
      await admin.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
      try {
        await admin.query(`CREATE DATABASE "${database}"`);
        try {
          await admin.query(`REVOKE TEMPORARY ON DATABASE "${database}" FROM PUBLIC`);
          const endpoint = new URL(/** @type {string} */ (PG_URL));
          endpoint.pathname = `/${database}`;
          const owner = new pg.Pool({ connectionString: endpoint.href, max: 1 });
          try { await owner.query(`CREATE SCHEMA "s" AUTHORIZATION "${role}"`); }
          finally { await owner.end(); }
          const pool = new pg.Pool({ connectionString: endpoint.href, max: 2, options: `-c role=${role}` });
          try {
            assert.deepEqual((await pool.query("SELECT current_user AS who, pg_catalog.has_database_privilege(current_database(), 'TEMPORARY') AS temp")).rows,
              [{ who: role, temp: false }]);
            const driver = () => postgresDriver(pool, { schema: 's' });
            const [from, to] = [referenced('number'), referenced('string')];
            const store = await openStore(from, { driver: driver() });
            try { for (const n of [0.1, 1e21, -0]) await store.entity('Post').create({ n }); }
            finally { await store.close(); }
            const migration = planned(from, to, 's');
            assert.ok(migration.steps.every((/** @type {any} */ step) => step.kind !== 'rebuild'), 'no rebuild');
            await migrate({ driver: driver() }, [migration], { baseline: from, model: to, shadow: false });
            assert.deepEqual((await pool.query('SELECT "n" FROM "s"."Post" ORDER BY "pid"')).rows.map((/** @type {any} */ row) => row.n),
              ['0.1', '1e+21', '0']);
            assert.equal(await leftFunctions(pool), 0);
          }
          finally { await pool.end(); }
        }
        finally { await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`); }
      }
      finally { await admin.query(`DROP ROLE IF EXISTS "${role}"`); }
    }
    finally { await admin.end(); }
  });
});
