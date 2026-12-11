//@ts-check
/**
 * @file A writable open adds a declared non-unique index over member paths to
 * a collection's existing table in place — its generated columns, then the
 * index and the ones a fresh store creates beside it — where nothing else
 * differs: the stored rows stay, a query seeks the index, the next open and
 * `migrationStatus` verify the table against the model. A unique index, an
 * expression or a derived index, and an index beside any other difference,
 * stay the refusal (`JD0002`), which names the migration that adds them, and
 * the table is left as it was; a read-only open adds nothing. PostgreSQL runs
 * on a live server (`JAREN_PG_URL`; skipped without it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect } from '@jarenjs/db/postgres';
import { indexesAddedInPlace, planCollection } from '../../packages/db/src/ddl.js';
import { normalizeModel } from '../../packages/db/src/store.js';
import { tempDbPath } from './helpers.js';
import { ENGINES, PG_URL, skipFor, withPostgres } from './store-core-engines.js';

/** A collection `r` with `extra` members beside `id` and `name`, and `indexes`. @param {any} extra @param {any[]} indexes */
const role = (extra, indexes = []) => ({ schema: { type: 'object', required: ['id'],
  properties: { id: { type: 'string' }, name: { type: 'string' }, ...extra }, additionalProperties: false }, key: '/id', indexes });
/** @param {any} collection */
const modelOf = (collection) => ({ $model: '0.1', collections: { r: collection } });
const A = modelOf(role({}));
const TENANT = { tenant: { type: 'string' } };
const B = modelOf(role(TENANT, [{ name: 'by_tenant', path: '$.tenant' }]));
const UNIQUE = modelOf(role({}, [{ name: 'by_name', path: '$.name', unique: true }]));
const byTenant = { $for: { it: '$[*]' }, $where: { $eq: ['$it.tenant', 't1'] }, $return: '$it.id' };
const ROWS = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];

/**
 * A store's database on `engine`: `open` a model, `run` a statement over it
 * behind the store's back, and read the `indexes` and the `columns` of `r`.
 * @param {string} engine
 * @param {(db: { open: (model: any, options?: any) => Promise<any>, target: () => any,
 *   run: (sql: string) => Promise<void>, indexes: () => Promise<string[]>, columns: () => Promise<string[]>,
 *   plan: (explained: any) => Promise<string>, pool: any }) => Promise<void>} fn
 */
async function onEngine(engine, fn) {
  if (engine === 'sqlite') {
    const { dbPath: path, cleanup } = tempDbPath();
    /** @param {(db: DatabaseSync) => any} read */
    const raw = (read) => {
      const db = new DatabaseSync(path);
      try { return read(db); }
      finally { db.close(); }
    };
    return fn({ open: (model, options = {}) => openStore(model, { driver: nodeDriver(), path, ...options }),
      target: () => ({ driver: nodeDriver(), path }),
      run: async (sql) => raw((db) => db.exec(sql)),
      indexes: async () => raw((db) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'r' AND sql IS NOT NULL ORDER BY name")
        .all().map((row) => String(row.name))),
      columns: async () => raw((db) => db.prepare("SELECT name FROM pragma_table_xinfo('r') ORDER BY name").all().map((row) => String(row.name))),
      plan: async (explained) => explained.scanNarrative,
      pool: null, schema: 'main' }).finally(cleanup);
  }
  return withPostgres(({ pool, schema, driver }) => fn({ open: (model, options = {}) => openStore(model, { driver: driver(), ...options }),
    target: () => ({ driver: driver() }),
    run: async (sql) => { await pool.query(`SET search_path TO "${schema}"; ${sql}`); },
    indexes: async () => (await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'r' AND indexname <> 'r_pkey' ORDER BY 1",
      [schema])).rows.map((/** @type {any} */ row) => row.indexname),
    columns: async () => (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'r' ORDER BY 1",
      [schema])).rows.map((/** @type {any} */ row) => row.column_name),
    plan: async (explained) => {
      const admin = await pool.connect();
      try {
        await admin.query(`SET search_path TO "${schema}"; SET enable_seqscan = off`);
        return (await admin.query({ text: `EXPLAIN ${explained.sql}`, values: explained.params.map((/** @type {any} */ slot) => slot.literal) }))
          .rows.map((/** @type {any} */ row) => row['QUERY PLAN']).join('\n');
      }
      finally {
        await admin.query('RESET enable_seqscan; RESET search_path');
        admin.release();
      }
    },
    pool, schema }));
}

/** Open `model` on `db`, store `docs`, close. @param {any} db @param {any} model @param {any[]} docs */
const seeded = async (db, model, docs) => {
  const store = await db.open(model);
  for (const doc of docs) await store.collection('r').insert(doc);
  await store.close();
};

/** What an open of `model` refuses, or `'opens'`. @param {any} db @param {any} model @param {any} [options] */
const opening = (db, model, options = {}) => db.open(model, options).then(async (/** @type {any} */ store) => {
  await store.close();
  return 'opens';
}, (/** @type {any} */ error) => `${error.code}: ${error.reason}`);

const SEEKS = {
  sqlite: (/** @type {string} */ plan) => assert.equal(plan, 'SEARCH r USING INDEX r_by_tenant (gx_tenant=?)'),
  postgres: (/** @type {string} */ plan) => assert.match(plan, /Index (Only )?Scan using r_by_tenant on r\b|Bitmap Index Scan on r_by_tenant\b/, plan),
};
/** The refusal of a table that lacks `gx_<member>`, as the open words it. @param {string} engine @param {string} member */
const missing = (engine, member) => `collection 'r': the existing table does not match the declared model (${engine === 'sqlite' ? 2 : 3} columns exist, `
  + `the model declares ${engine === 'sqlite' ? 3 : 4}; missing: 'gx_${member}'); reshaping a live database is the migration story, and nothing was altered`;
/** What the refusal names of an index the table lacks. @param {string} name */
const lacks = (name) => `; the model declares the index '${name}', which the table does not hold: an open adds a non-unique index over member `
  + 'paths in place where nothing else differs, and a migration adds any other (planModelMigration, then migrate)';

for (const engine of ENGINES) {
  const skip = skipFor(engine);
  const dialect = () => (engine === 'sqlite' ? sqliteDialect : postgresDialect());

  describe(`a declared index added to a live collection on ${engine}`, () => {
    it('opens a new member with its index in place: rows kept, the index sought, the store current', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A, ROWS);
      // the model the open has not met yet: the database does not hold its index
      assert.notEqual((await migrationStatus(db.target(), [], { model: B })).drift, null);
      assert.equal(await opening(db, B, { readOnly: true }), `JD0002: ${missing(engine, 'tenant')}`);
      assert.deepEqual(await db.indexes(), []);
      const store = await db.open(B);
      try {
        const r = store.collection('r');
        assert.deepEqual(await r.all(), ROWS);
        await r.insert({ id: 'd', name: 'D', tenant: 't1' });
        await r.put({ id: 'a', name: 'A', tenant: 't1' });
        assert.deepEqual(await r.execute(byTenant), ['a', 'd']);
        const explained = await r.explain(byTenant);
        assert.deepEqual(explained.indexes, ['r_by_tenant']);
        SEEKS[engine](await db.plan(explained));
      }
      finally { await store.close(); }
      assert.deepEqual(await db.indexes(), ['r_by_tenant']);
      assert.ok((await db.columns()).includes('gx_tenant'));
      // the next open verifies the table it left, a read-only one too, and so does the status
      assert.equal((await migrationStatus(db.target(), [], { model: B })).drift, null);
      assert.equal(await opening(db, B), 'opens');
      assert.equal(await opening(db, B, { readOnly: true }), 'opens');
    }));

    it('adds an index declared between two the table holds, over members it stores', { skip }, () => onEngine(engine, async (db) => {
      const members = { ...TENANT, at: { type: 'integer' } };
      const before = modelOf(role(members, [{ name: 'by_name', path: '$.name' }, { name: 'by_at', path: '$.at' }]));
      const after = modelOf(role(members, [{ name: 'by_name', path: '$.name' }, { name: 'by_pair', path: ['$.tenant', '$.at'] },
        { name: 'by_tenant', path: '$.tenant', where: { $gt: ['$.at', 1] } }, { name: 'by_at', path: '$.at' }]));
      await seeded(db, before, [{ id: 'a', tenant: 't1', at: 2 }, { id: 'b', tenant: 't1', at: 1 }]);
      assert.equal(await opening(db, after), 'opens');
      assert.deepEqual(await db.indexes(), ['r_by_at', 'r_by_name', 'r_by_pair', 'r_by_tenant']);
      assert.equal((await migrationStatus(db.target(), [], { model: after })).drift, null);
      const store = await db.open(after);
      try {
        const r = store.collection('r');
        assert.deepEqual(await r.execute({ $for: { it: '$[*]' }, $where: { $and: [{ $eq: ['$it.tenant', 't1'] }, { $gt: ['$it.at', 1] }] }, $return: '$it.id' }), 'a');
      }
      finally { await store.close(); }
    }));

    it('refuses a unique index, names the migration, and leaves the table; the migration adds it', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A, ROWS);
      assert.equal(await opening(db, UNIQUE), `JD0002: ${missing(engine, 'name')}${lacks('by_name')}`);
      assert.deepEqual([await db.indexes(), (await db.columns()).includes('gx_name')], [[], false]);
      const link = planModelMigration(A, UNIQUE, { dialect: dialect(), id: 'by-name' }).migration;
      // PostgreSQL replays a chain on a shadow schema the host provisions (`shadowDriver`), or runs without it
      const shadow = engine === 'postgres' ? { shadow: false } : {};
      assert.deepEqual((await migrate(db.target(), [link], { baseline: A, model: UNIQUE, ...shadow })).applied, ['by-name']);
      assert.equal((await migrationStatus(db.target(), [link], { model: UNIQUE })).drift, null);
      const store = await db.open(UNIQUE);
      try { assert.deepEqual(await store.collection('r').all(), ROWS); }
      finally { await store.close(); }
    }));

    it('leaves the previous model refused once the index is added, as a link that adds it does', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A, ROWS);
      assert.equal(await opening(db, B), 'opens');
      const undeclared = `collection 'r': the existing table does not match the declared model (${engine === 'sqlite' ? 3 : 4} columns exist, `
        + `the model declares ${engine === 'sqlite' ? 2 : 3}; undeclared: 'gx_tenant'); reshaping a live database is the migration story, and nothing was altered`;
      assert.equal(await opening(db, A), `JD0002: ${undeclared}`);
      assert.equal(await opening(db, A, { readOnly: true }), `JD0002: ${undeclared}`);
    }));

    it('names no index the plan holds as a column alone, beside another difference', { skip }, () => onEngine(engine, async (db) => {
      const vectors = modelOf({ ...role({ e: { type: 'array', items: { type: 'number' } } }), indexes: [{ name: 'by_e', path: '$.e', derive: 'vector', dims: 3 }] });
      await (await db.open(vectors)).close();
      await db.run(`CREATE INDEX "x_extra" ON "r" (${engine === 'sqlite' ? '"key"' : '"rid"'})`);
      const refusal = await opening(db, vectors);
      assert.ok(refusal.startsWith('JD0002: ') && refusal.endsWith('reshaping a live database is the migration story, and nothing was altered'), refusal);
    }));

    it('refuses an index beside another difference, and adds nothing', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A, ROWS);
      await db.run('CREATE INDEX "x_extra" ON "r" ("doc")'.replace('"doc"', engine === 'sqlite' ? '"key"' : '"rid"'));
      const refusal = await opening(db, B);
      assert.ok(refusal.startsWith(`JD0002: ${missing(engine, 'tenant')}`), refusal);
      assert.ok(refusal.endsWith(lacks('by_tenant')), refusal);
      assert.deepEqual([await db.indexes(), (await db.columns()).includes('gx_tenant')], [['x_extra'], false]);
    }));
  });
}

const EXPRESSIONS = { lower: { arity: 1, deterministic: true, apply: String, sql: 'lower' } };

describe('a declared index added to a live collection on postgres, under a rival and a failure', () => {
  const skip = skipFor('postgres');

  it('opens where a rival open added the same index first, behind the lock it holds', { skip }, () => onEngine('postgres', async (db) => {
    const { default: pg } = await import('pg');
    await seeded(db, A, ROWS);
    const rival = new pg.Client({ connectionString: PG_URL });
    await rival.connect();
    try {
      // a lock that lets the open read the table and verify it, but not alter it
      await rival.query(`SET search_path TO "${db.schema}"; BEGIN; LOCK TABLE "r" IN SHARE MODE`);
      const opened = db.open(B);
      let waited = false;
      for (let i = 0; i < 3000 && !waited; i++) {
        const { rows } = await db.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'ALTER TABLE \"r\"%'");
        waited = rows[0].n > 0;
        if (!waited) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(waited, 'the open waits to add the column');
      // the rival adds the same column and index and commits first
      for (const step of planModelMigration(A, B, { dialect: postgresDialect(), id: 'rival' }).migration.steps) await rival.query(step.sql);
      await rival.query('COMMIT');
      const store = await opened;
      try {
        assert.deepEqual(await store.collection('r').all(), ROWS);
        assert.deepEqual((await store.collection('r').explain(byTenant)).indexes, ['r_by_tenant']);
      }
      finally { await store.close(); }
      assert.deepEqual(await db.indexes(), ['r_by_tenant']);
    }
    finally { await rival.end(); }
  }));

  it('refuses an index the stored rows cannot be indexed under, and leaves the table', { skip }, () => onEngine('postgres', async (db) => {
    const { randomBytes } = await import('node:crypto');
    // a value past the B-tree's row bound, which no compression shortens, under a member the
    // model bounds (a longer one's index keys a prefix of it)
    const bounded = { name: { type: 'string', maxLength: 100 } };
    await seeded(db, modelOf(role(bounded)), [{ id: 'a', name: randomBytes(6000).toString('base64') }]);
    const byName = modelOf(role(bounded, [{ name: 'by_name', path: '$.name' }]));
    await assert.rejects(db.open(byName), /index row size \d+ exceeds/);
    assert.deepEqual([await db.indexes(), (await db.columns()).includes('gx_name')], [[], false]);
  }));
});

describe('the statements an open adds an index with', () => {
  const members = { tenant: { type: 'string' }, any: { type: ['string', 'number'] }, at: { type: 'number' } };
  const from = modelOf(role(members, [{ name: 'by_at', path: '$.at' }]));
  const to = modelOf(role(members, [{ name: 'by_at', path: '$.at' }, { name: 'by_tenant', path: '$.tenant' },
    { name: 'by_any', path: '$.any' }, { name: 'by_pair', path: ['$.at', '$.tenant'], doubleOrder: true }]));
  /** The open's statements from `held` names to `model`'s plan. @param {any} dialect @param {any} model @param {string[]} held */
  const added = (dialect, model, held) => {
    const collection = normalizeModel(model).get('r');
    return indexesAddedInPlace(dialect, collection, planCollection('r', collection, dialect), new Set(held));
  };
  for (const [engine, dialect] of /** @type {[string, any][]} */ ([['sqlite', sqliteDialect], ['postgres', postgresDialect()]])) {
    it(`are the steps the migration plans on ${engine}`, () => {
      const steps = planModelMigration(from, to, { dialect, id: 'x' }).migration.steps.map((/** @type {any} */ step) => step.sql);
      const sql = added(dialect, to, ['r_by_at'])?.sql;
      assert.deepEqual([...(sql ?? [])].sort(), [...steps].sort());
      assert.ok((sql ?? []).length >= 5, 'two columns, three declared indexes and one beside');
    });

    it(`are none for a unique, an expression or a derived index on ${engine}`, () => {
      for (const index of [{ name: 'by_tenant', path: '$.tenant', unique: true },
        { name: 'by_tenant', expression: { call: 'lower', args: [{ member: '$.tenant' }] } },
        { name: 'by_tenant', path: '$.at', derive: 'geohash', precision: 6 }]) {
        const model = modelOf(role({ ...members, at: { type: 'array', items: { type: 'number' } } }, [index]));
        const collection = normalizeModel(model, EXPRESSIONS).get('r');
        const plan = planCollection('r', collection, dialect, { expressions: EXPRESSIONS, derived: 'stored' });
        assert.equal(indexesAddedInPlace(dialect, collection, plan, new Set()), null, JSON.stringify(index));
      }
      assert.equal(added(dialect, to, ['r_by_at', 'r_by_tenant', 'r_by_any', 'r_by_pair']), null, 'nothing absent');
    });
  }
});
