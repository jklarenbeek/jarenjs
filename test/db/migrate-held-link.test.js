//@ts-check
/**
 * @file A link whose target model the database already holds — a writable
 * open of that model created a table or added a declared non-unique index
 * in place ahead of it — is recorded by `migrate` without running its steps,
 * with the history and identity rows a run writes, and named in the result's
 * `held`; the chain goes on after it, link by link or atomically, and
 * `migrationStatus` reads it applied. A link with a sql step over such a
 * database runs as it always did, and its failure says what the open added;
 * a link to its own model (a repair) is never held; a link whose target the
 * database holds only in part, or whose index beside a declared one the table
 * goes without, runs, and fails, as it always did. Collections and entities,
 * on SQLite and on PostgreSQL (`JAREN_PG_URL`; skipped without it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, migrationHistory, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';
import { ENGINES, skipFor, withPostgres } from './store-core-engines.js';

/** A collection `r` keyed by `/id`, with `indexes` over its members. @param {any[]} [indexes] */
const collectionModel = (indexes = []) => ({ $model: '0.1', collections: { r: { key: '/id', schema: { type: 'object', required: ['id'],
  properties: { id: { type: 'string' }, runId: { type: 'string' }, tag: { type: 'string' } } }, indexes } } });
const A = collectionModel();
const B = collectionModel([{ name: 'by_run', path: '$.runId' }]);
const C = collectionModel([{ name: 'by_run', path: '$.runId' }, { name: 'by_tag', path: '$.tag' }]);
const ID = { type: 'string', 'x-entity': { key: true } };
/** An entity `User` with `indexes`. @param {any[]} [indexes] */
const entityModel = (indexes = []) => ({ $model: '0.1', entities: { User: { schema: { type: 'object', required: ['id'],
  properties: { id: ID, v: { type: 'string' } } }, indexes } } });
const EA = entityModel();
const EB = entityModel([{ name: 'by_v', path: '$.v' }]);
const CLOCK = { now: () => 1_767_225_600_000 };

/**
 * Two databases on `engine` (`one`, `two`), each with `target()`, `open(model)`,
 * `shadow()` (the run's shadow options), `run(sql)` behind the store's back
 * and `indexes(table)`.
 * @param {string} engine
 * @param {(one: any, two: any) => Promise<void>} fn
 */
async function onEngine(engine, fn) {
  if (engine === 'sqlite') {
    const made = [tempDbPath(), tempDbPath()];
    const { DatabaseSync } = await import('node:sqlite');
    const db = ({ dbPath: path }) => ({ target: () => ({ driver: nodeDriver(), path }),
      open: (/** @type {any} */ model, options = {}) => openStore(model, { driver: nodeDriver(), path, ...options }),
      shadow: () => ({ shadowDriver: nodeDriver() }),
      run: async (/** @type {string} */ sql) => {
        const raw = new DatabaseSync(path);
        try { raw.exec(sql); }
        finally { raw.close(); }
      },
      indexes: async (/** @type {string} */ table) => {
        const raw = new DatabaseSync(path, { readOnly: true });
        try { return raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name").all(table).map((row) => String(row.name)); }
        finally { raw.close(); }
      } });
    try { return await fn(db(made[0]), db(made[1])); }
    finally { for (const { cleanup } of made) cleanup(); }
  }
  return withPostgres(async ({ pool, schema }) => {
    const schemas = [schema, `${schema}_two`, `${schema}_shadow`];
    for (const name of schemas.slice(1)) await pool.query(`CREATE SCHEMA "${name}"`);
    try {
      let shadows = 0;
      const db = (/** @type {string} */ name) => ({ target: () => ({ driver: postgresDriver(pool, { schema: name }) }),
        open: (/** @type {any} */ model, options = {}) => openStore(model, { driver: postgresDriver(pool, { schema: name }), ...options }),
        shadow: async () => {
          const shadow = `${schemas[2]}_${++shadows}`;
          await pool.query(`CREATE SCHEMA "${shadow}"`);
          schemas.push(shadow);
          return { shadowDriver: postgresDriver(pool, { schema: shadow }) };
        },
        run: async (/** @type {string} */ sql) => { await pool.query(`SET search_path TO "${name}"; ${sql}; RESET search_path`); },
        indexes: async (/** @type {string} */ table) => (await pool.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname <> $3 ORDER BY 1',
          [name, table, `${table}_pkey`])).rows.map((/** @type {any} */ row) => row.indexname) });
      return await fn(db(schemas[0]), db(schemas[1]));
    }
    finally {
      for (const name of schemas.slice(1)) await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`).catch(() => {});
    }
  });
}

/** Open `model` writable on `db`, run `write` over it, close. @param {any} db @param {any} model @param {(store: any) => Promise<void>} [write] */
const opened = async (db, model, write = async () => {}) => {
  const store = await db.open(model);
  try { await write(store); }
  finally { await store.close(); }
};
/** The consumer's row. @param {any} store */
const row = async (store) => { await store.collection('r').insert({ id: 'a', runId: 'r1', tag: 't' }); };
/** The ids `r` holds. @param {any} db */
const ids = async (db) => {
  const store = await db.open(C, { readOnly: true }).catch(() => db.open(B, { readOnly: true }));
  try { return (await store.collection('r').all()).map((/** @type {any} */ doc) => doc.id); }
  finally { await store.close(); }
};

for (const engine of ENGINES) {
  const skip = skipFor(engine);
  const dialect = () => (engine === 'sqlite' ? sqliteDialect : postgresDialect());

  describe(`a link whose target the store already holds, on ${engine}`, () => {
    it('is recorded without running its steps, as a run records it, after a writable open added its index (the consumer\'s sequence)', { skip }, () => onEngine(engine, async (db, control) => {
      await opened(db, A, row);
      const link = planModelMigration(A, B, { dialect: dialect(), id: 'x' }).migration;
      await opened(db, B);
      assert.deepEqual(await db.indexes('r'), ['r_by_run']);
      assert.deepEqual(await migrate(db.target(), [link], { baseline: A, model: B, ...await db.shadow(), runtime: CLOCK }),
        { applied: ['x'], skipped: [], shape: link.to, held: ['x'] });
      assert.deepEqual(await migrationStatus(db.target(), [link], { model: B }),
        { applied: ['x'], pending: [], drift: null, upToDate: true, baseline: null });
      // the same history and identity rows a run of the link writes
      await opened(control, A, row);
      assert.deepEqual(await migrate(control.target(), [link], { baseline: A, model: B, ...await control.shadow(), runtime: CLOCK }),
        { applied: ['x'], skipped: [], shape: link.to, held: [] });
      assert.deepEqual(await migrationHistory(db.target()), await migrationHistory(control.target()));
      assert.deepEqual([await ids(db), await db.indexes('r')], [['a'], ['r_by_run']]);
      assert.deepEqual(await migrate(db.target(), [link], { baseline: A, model: B, ...await db.shadow() }), { applied: [], skipped: ['x'], upToDate: true });
    }));

    it('goes on to the next link of the chain, which runs, link by link and atomically', { skip }, () => onEngine(engine, async (db, atomic) => {
      const first = planModelMigration(A, B, { dialect: dialect(), id: 'x' }).migration;
      const second = planModelMigration(B, C, { dialect: dialect(), id: 'y' }).migration;
      for (const [on, options] of [[db, {}], [atomic, { atomic: true }]]) {
        await opened(on, A, row);
        await opened(on, B);
        assert.deepEqual(await migrate(on.target(), [first, second], { baseline: A, model: C, ...await on.shadow(), ...options }),
          { applied: ['x', 'y'], skipped: [], shape: second.to, held: ['x'] });
        assert.deepEqual([await on.indexes('r'), await ids(on)], [['r_by_run', 'r_by_tag'], ['a']]);
        assert.equal((await migrationStatus(on.target(), [first, second], { model: C })).upToDate, true);
      }
    }));

    it('is recorded for an entity whose index the open added, and for a collection the open created', { skip }, () => onEngine(engine, async (db) => {
      await opened(db, EA, async (store) => {
        await store.entity('User').create({ id: 'u1', v: 'x' });
        await store.saveChanges();
      });
      const index = planModelMigration(EA, EB, { dialect: dialect(), id: 'e1' }).migration;
      const both = { ...EB, collections: B.collections };
      const collection = planModelMigration(EB, both, { dialect: dialect(), id: 'e2' }).migration;
      await opened(db, both);
      assert.deepEqual(await db.indexes('User'), ['User_by_v']);
      assert.deepEqual(await migrate(db.target(), [index, collection], { baseline: EA, model: both, ...await db.shadow() }),
        { applied: ['e1', 'e2'], skipped: [], shape: collection.to, held: ['e1', 'e2'] });
      assert.equal((await migrationStatus(db.target(), [index, collection], { model: both })).upToDate, true);
    }));

    it('is recorded for an index over a member of several kinds, with the indexes beside it the open added', { skip }, () => onEngine(engine, async (db) => {
      const kinds = (/** @type {any[]} */ indexes) => ({ $model: '0.1', collections: { k: { key: '/id', schema: { type: 'object', required: ['id'],
        properties: { id: { type: 'string' }, q: { type: ['string', 'number', 'boolean'] } } }, indexes } } });
      const before = kinds([]), after = kinds([{ name: 'by_q', path: '$.q' }]);
      await opened(db, before, async (store) => { await store.collection('k').insert({ id: 'a', q: 1 }); });
      const link = planModelMigration(before, after, { dialect: dialect(), id: 'k1' }).migration;
      await opened(db, after);
      const indexes = await db.indexes('k');
      assert.deepEqual(indexes, engine === 'sqlite' ? ['k_by_q'] : ['k_by_q', 'k_by_q$boolean', 'k_by_q$number']);
      assert.deepEqual((await migrate(db.target(), [link], { baseline: before, model: after, ...await db.shadow() })).held, ['k1']);
      assert.deepEqual(await db.indexes('k'), indexes);
    }));

    // PostgreSQL alone indexes a member of several kinds by kind: a case
    // registered only where it exists, since a qualification run refuses a skip
    if (engine === 'postgres') {
      it('runs a link whose index beside a declared one the table goes without, though the table verifies as its target', { skip }, () => onEngine(engine, async (db) => {
        const kinds = (/** @type {any[]} */ indexes) => ({ $model: '0.1', collections: { k: { key: '/id', schema: { type: 'object', required: ['id'],
          properties: { id: { type: 'string' }, q: { type: ['string', 'number', 'boolean'] } } }, indexes } } });
        const before = kinds([]), after = kinds([{ name: 'by_q', path: '$.q' }]);
        await opened(db, before);
        const link = planModelMigration(before, after, { dialect: dialect(), id: 'k1' }).migration;
        await opened(db, after);
        // a table may go without the index beside and still verify; the link would create it, so it is not recorded unrun
        await db.run('DROP INDEX "k_by_q$number"');
        assert.equal((await migrationStatus(db.target(), [], { model: after })).drift, null);
        await assert.rejects(migrate(db.target(), [link], { baseline: before, model: after, ...await db.shadow() }), { code: 'JD0023' });
        assert.deepEqual(await db.indexes('k'), ['k_by_q', 'k_by_q$boolean']);
      }));
    }

    it('runs a link with a sql step, whose failure says what the open added; dropped, the link applies', { skip }, () => onEngine(engine, async (db) => {
      await opened(db, A, row);
      const link = planModelMigration(A, B, { dialect: dialect(), id: 'x' }).migration;
      link.steps.push({ kind: 'sql', sql: 'DELETE FROM "r" WHERE 1 = 0', note: 'a data step' });
      await opened(db, B);
      const hint = "; the database held the link's target model before its steps ran, which a writable open of it reaches ahead of the link, "
        + "and a link with steps other than planned ones is not recorded unrun: drop what the open added (what the link's planned steps create) "
        + 'and run the link again';
      await assert.rejects(migrate(db.target(), [link], { baseline: A, model: B, ...await db.shadow() }), (/** @type {any} */ error) => {
        assert.equal(error.code, 'JD0023');
        assert.match(error.message, /^JD0023: migration 'x' step 0 \(ddl\) failed: .*gx_runId/);
        assert.ok(error.message.endsWith(hint), error.message);
        return true;
      });
      assert.deepEqual(await migrationStatus(db.target(), [link], { model: B }),
        { applied: [], pending: ['x'], drift: null, upToDate: false, baseline: null });
      await db.run('DROP INDEX "r_by_run"; ALTER TABLE "r" DROP COLUMN "gx_runId"');
      assert.deepEqual(await migrate(db.target(), [link], { baseline: A, model: B, ...await db.shadow() }),
        { applied: ['x'], skipped: [], shape: link.to, held: [] });
      assert.deepEqual([await db.indexes('r'), await ids(db)], [['r_by_run'], ['a']]);
    }));

    it('runs a link to its own model, which an open never reaches ahead of: a repair that drops and creates an index', { skip }, () => onEngine(engine, async (db) => {
      await opened(db, B, row);
      const link = planModelMigration(B, B, { dialect: dialect(), id: 'reindex' }).migration;
      const create = planModelMigration(A, B, { dialect: dialect(), id: 'x' }).migration.steps.at(-1).sql;
      link.steps.push({ kind: 'sql', sql: 'DROP INDEX "r_by_run"', note: 'repair' }, { kind: 'ddl', sql: create, note: 'repair' });
      assert.deepEqual(await migrate(db.target(), [link], { baseline: B, model: B, ...await db.shadow() }),
        { applied: ['reindex'], skipped: [], shape: link.to, held: [] });
      assert.deepEqual(await db.indexes('r'), ['r_by_run']);
    }));

    it('runs a link whose target the store holds in part, which fails as it always did; an open of the target then lets it be recorded', { skip }, () => onEngine(engine, async (db) => {
      await opened(db, A, row);
      const link = planModelMigration(A, C, { dialect: dialect(), id: 'x' }).migration;
      await opened(db, B);
      await assert.rejects(migrate(db.target(), [link], { baseline: A, model: C, ...await db.shadow() }),
        (/** @type {any} */ error) => error.code === 'JD0023' && /^JD0023: migration 'x' step 0 \(ddl\) failed: .*gx_runId/.test(error.message));
      assert.deepEqual((await migrationStatus(db.target(), [link], { model: C })).pending, ['x']);
      await opened(db, C);
      assert.deepEqual((await migrate(db.target(), [link], { baseline: A, model: C, ...await db.shadow() })).held, ['x']);
    }));
  });
}
