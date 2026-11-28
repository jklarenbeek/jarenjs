//@ts-check
/**
 * @file `migrationStatus(…, { model })` reads a physical layout (MODEL-FORMAT
 * §12) as its open reads it, on both engines: an application table the open
 * refuses — a column retyped or dropped, the table absent, a rule program a
 * hand edit changed — is drift, in the open's words, and a layout the open
 * opens is none. A model whose plan calls the host's index functions is
 * refused `JD0004` without them (`expressions`), on both engines, as its open
 * refuses it, and read with them on PostgreSQL. The layouts are read from
 * one read of the namespace's catalog and of its rule programs: 8 times the
 * layouts send no more statements.
 * PostgreSQL runs on a live server (`JAREN_PG_URL`; skipped without it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrationStatus, openStore, planInvariants } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect } from '@jarenjs/db/postgres';
import { column } from './invariant-oracle.js';
import { tempDbPath } from './helpers.js';
import { PG_URL, withPostgres } from './store-core-engines.js';

const skip = !PG_URL && 'JAREN_PG_URL is not set';
const ID = { type: 'integer', 'x-entity': { key: true } };
/** One application table, `child`, under a physical layout. */
const LAYOUT = { $model: '0.1', entities: { Child: { schema: { type: 'object', properties: { id: ID, ref: { type: 'integer' } } },
  physical: { table: 'child', columns: { id: column('id'), ref: column('ref') } } } } };
const LOWER = { call: 'lower', args: [{ member: '$.tag' }] };
const EXPRESSIONS = { lower: { arity: 1, deterministic: true, apply: (/** @type {any} */ v) => (v === null ? null : String(v).toLowerCase()), sql: 'lower' } };
/** A collection whose index calls the host's `lower`. */
const EXPRESSED = { $model: '0.1', collections: { c: { key: '/id',
  schema: { type: 'object', properties: { id: { type: 'string' }, tag: { type: 'string' } } }, indexes: [{ name: 'by_tag', expression: LOWER }] } } };

/** What an open of `model` on `target` answers: `opens`, or its refusal's message. @param {any} model @param {any} target */
const opened = (model, target) => openStore(model, target).then(async (store) => { await store.close(); return 'opens'; },
  (/** @type {any} */ error) => error.message);

describe('PostgreSQL status over a physical layout', () => {
  /** Each alteration of `child`, and the difference both the status and the open name. */
  const CASES = [
    ['a column retyped', 'ALTER TABLE child ALTER COLUMN ref TYPE text', "physical 'child': 'ref' type TEXT cannot guarantee codec integer"],
    ['a column dropped', 'ALTER TABLE child DROP COLUMN ref', "physical 'child': column 'ref' does not exist"],
    ['the table dropped', 'DROP TABLE child', "physical 'child': declared table does not exist"],
  ];
  for (const [name, sql, difference] of CASES) {
    it(`names ${name} as the open refuses it`, { skip }, () => withPostgres(async ({ pool, schema, driver }) => {
      await pool.query(`CREATE TABLE "${schema}".child(id integer PRIMARY KEY, ref integer)`);
      const status = async () => { const read = await migrationStatus({ driver: driver() }, [], { model: LAYOUT }); return [read.drift, read.upToDate]; };
      assert.deepEqual([await status(), await opened(LAYOUT, { driver: driver() })], [[null, true], 'opens']);
      await pool.query(`SET search_path TO "${schema}"; ${sql}`);
      assert.deepEqual([await status(), await opened(LAYOUT, { driver: driver() })], [[difference, false], `JD0002: ${difference}`]);
    }));
  }

  it('names a rule program a hand edit changed as the open refuses it', { skip }, () => withPostgres(async ({ pool, schema, driver }) => {
    const layout = /** @type {any} */ ({ $model: '0.1', entities: {
      Parent: { schema: { type: 'object', properties: { id: ID } }, physical: { schema, table: 'parent', columns: { id: column('id') } } },
      Child: { ...LAYOUT.entities.Child, physical: { ...LAYOUT.entities.Child.physical, schema },
        invariants: [{ name: 'insert', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'Parent', match: { id: '$.new.ref' } } } }] } } });
    await pool.query(`SET search_path TO "${schema}"; CREATE TABLE parent(id integer PRIMARY KEY); CREATE TABLE child(id integer PRIMARY KEY, ref integer)`);
    const [fn] = planInvariants(layout, { dialect: postgresDialect({ searchPath: schema }) });
    for (const item of planInvariants(layout, { dialect: postgresDialect({ searchPath: schema }) })) await pool.query(item.sql);
    const target = { driver: driver(), adopt: true };
    assert.deepEqual([(await migrationStatus(target, [], { model: layout })).drift, await opened(layout, target)], [null, 'opens']);
    await pool.query(fn.sql.replace(/^CREATE FUNCTION /, 'CREATE OR REPLACE FUNCTION ').replace('BEGIN', 'BEGIN\n  PERFORM 1;'));
    const drift = (await migrationStatus(target, [], { model: layout })).drift;
    assert.equal(drift, "physical 'child': invariant trigger '_jaren_rule_5_child_insert' is missing or changed (function.source); "
      + "apply an explicit migration (planProgramUpgrade's repair: ['child._jaren_rule_5_child_insert'] plans the link that reinstalls it)");
    assert.equal(await opened(layout, target), `JD0002: ${drift}`);
  }));

  it('reads the namespace\'s catalog and its rule programs once: 8 times the layouts send no more queries', { skip }, async () => {
    const { default: pg } = await import('pg');
    const { postgresDriver } = await import('@jarenjs/db/postgres');
    /** Layouts each holding a database rule. @param {number} n @param {string} schema */
    const modelOf = (n, schema) => ({ $model: '0.1', entities: Object.fromEntries(Array.from({ length: n }, (_, i) => [`P${i}`, {
      schema: { type: 'object', properties: { id: ID, ref: { type: 'integer' } } },
      physical: { schema, table: `p${i}`, columns: { id: column('id'), ref: column('ref') } },
      invariants: [{ name: 'positive', on: ['insert'], enforcement: 'database', assert: { $gt: ['$.new.ref', -1] } }] }])) });
    const pool = new pg.Pool({ connectionString: PG_URL, max: 2 });
    // A query counts; a cursor page does not: the catalog is read once, a
    // page of rows at a time, and its rows grow with the layouts (and with
    // the server: PostgreSQL 18 records NOT NULL constraints in pg_constraint).
    let statements = 0;
    /** @param {any} sql */
    const counted = (sql) => { if (!/^\s*FETCH\b/i.test(String(sql?.text ?? sql))) statements++; };
    const counting = { on: () => {}, options: pool.options, query: (/** @type {any[]} */ ...args) => { counted(args[0]); return pool.query(...args); },
      connect: async () => {
        const client = await pool.connect();
        return new Proxy(client, { get: (target, key) => (key === 'query'
          ? (/** @type {any[]} */ ...args) => { counted(args[0]); return target.query(...args); }
          : typeof target[key] === 'function' ? target[key].bind(target) : target[key]) });
      } };
    /** @type {number[]} */
    const counts = [];
    try {
      for (const n of [4, 32]) {
        const schema = `jaren_status_physical_${process.pid}_${n}`;
        await pool.query(`CREATE SCHEMA "${schema}"`);
        try {
          const model = modelOf(n, schema);
          await pool.query(Array.from({ length: n }, (_, i) => `CREATE TABLE "${schema}".p${i}(id integer PRIMARY KEY, ref integer)`).join('; '));
          for (const item of planInvariants(model, { dialect: postgresDialect({ searchPath: schema }) })) await pool.query(item.sql);
          statements = 0;
          assert.equal((await migrationStatus({ driver: postgresDriver(counting, { schema }) }, [], { model })).drift, null);
          counts.push(statements);
        }
        finally { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      }
    }
    finally { await pool.end(); }
    assert.equal(counts[1], counts[0], `status sent ${counts[0]} queries over 4 layouts and ${counts[1]} over 32`);
  });
});

describe('SQLite status over the same physical layout', () => {
  const CASES = [
    ['a column dropped', 'ALTER TABLE child DROP COLUMN ref', "physical 'child': column 'ref' does not exist"],
    ['the table dropped', 'DROP TABLE child', "physical 'child': declared table does not exist"],
  ];
  for (const [name, sql, difference] of CASES) {
    it(`names ${name} as the open refuses it`, async () => {
      const { dbPath, cleanup } = tempDbPath();
      try {
        const exec = (/** @type {string} */ text) => { const raw = new DatabaseSync(dbPath); try { raw.exec(text); } finally { raw.close(); } };
        exec('CREATE TABLE child(id INTEGER PRIMARY KEY, ref INTEGER)');
        const target = { driver: nodeDriver(), path: dbPath };
        const status = async () => { const read = await migrationStatus(target, [], { model: LAYOUT }); return [read.drift, read.upToDate]; };
        assert.deepEqual([await status(), await opened(LAYOUT, target)], [[null, true], 'opens']);
        exec(sql);
        assert.deepEqual([await status(), await opened(LAYOUT, target)], [[difference, false], `JD0002: ${difference}`]);
      }
      finally { cleanup(); }
    });
  }
});

describe('status over a model whose plan calls the host\'s index functions', () => {
  it('is refused JD0004 without them on both engines, as the open refuses it, and read with them on PostgreSQL', async () => {
    const { dbPath, cleanup } = tempDbPath();
    /** @type {string[]} */
    const messages = [];
    try {
      await (await openStore(EXPRESSED, { driver: nodeDriver(), path: dbPath, expressions: EXPRESSIONS })).close();
      const target = { driver: nodeDriver(), path: dbPath };
      const refusal = await opened(EXPRESSED, target);
      await assert.rejects(migrationStatus(target, [], { model: EXPRESSED }), { code: 'JD0004', message: refusal });
      messages.push(refusal);
    }
    finally { cleanup(); }
    if (skip) return;
    await withPostgres(async ({ driver }) => {
      await (await openStore(EXPRESSED, { driver: driver(), expressions: EXPRESSIONS })).close();
      const refusal = await opened(EXPRESSED, { driver: driver() });
      await assert.rejects(migrationStatus({ driver: driver() }, [], { model: EXPRESSED }), { code: 'JD0004', message: refusal });
      assert.equal((await migrationStatus({ driver: driver() }, [], { model: EXPRESSED, expressions: EXPRESSIONS })).drift, null);
      messages.push(refusal);
    });
    // one answer on both engines
    assert.equal(new Set(messages).size, 1);
    assert.match(messages[0], /^JD0004: the index expression names the function 'lower', which this store was not given/);
  });
});
