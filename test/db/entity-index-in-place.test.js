//@ts-check
/**
 * @file A writable open adds a declared non-unique index to an entity's
 * existing table in place — a member's `index`, a foreign key's own, an
 * entity-level one, compound or partial — where nothing else differs: the
 * rows stay, a query seeks the index, the next open and `migrationStatus`
 * verify the table against the model, and an index dropped behind the
 * store's back is created again. A unique index, an expression index, and an
 * index beside any other difference stay the refusal (`JD0002`), which names
 * the migration that adds them, and the table is left as it was; a
 * read-only open adds nothing. A join table's index over its second key
 * column is not one: a table an earlier release created opens without it
 * (test/db/join-index.test.js). PostgreSQL runs on a live server
 * (`JAREN_PG_URL`; skipped without it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { explainMapping, migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect } from '@jarenjs/db/postgres';
import { entityIndexesAddedInPlace, planEntity } from '../../packages/db/src/ddl.js';
import { tempDbPath } from './helpers.js';
import { ENGINES, skipFor, withPostgres } from './store-core-engines.js';

const ID = { type: 'string', 'x-entity': { key: true } };
/** Users with `age`, `v` and `w` (`members` replace them), their `indexes`, and posts by author. @param {any} [members] @param {any[]} [indexes] */
const modelOf = (members = {}, indexes = []) => ({ $model: '0.1', entities: {
  User: { schema: { type: 'object', required: ['id'], properties: { id: ID, age: { type: 'integer' }, v: { type: 'string' }, w: { type: 'string' },
    posts: { 'x-entity': { relation: { to: 'Post', many: true, via: 'authorId', onDelete: 'restrict' } } }, ...members } }, indexes },
  Post: { schema: { type: 'object', required: ['id'], properties: { id: ID, authorId: { type: 'string' } } } } } });
const A = modelOf();
const B = modelOf({ age: { type: 'integer', 'x-entity': { index: true } } },
  [{ name: 'by_v', path: '$.v' }, { name: 'by_wv', path: ['$.w', '$.v'] }, { name: 'by_old', path: '$.w', where: { $gt: ['$.age', 30] } }]);
const ADDED = ['User_age', 'User_by_old', 'User_by_v', 'User_by_wv'];
const UNIQUE = modelOf({}, [{ name: 'by_age', path: '$.age', unique: true }]);
const USERS = [{ id: 'u1', age: 40, v: 'x', w: 'p' }, { id: 'u2', age: 20, v: 'y', w: 'q' }, { id: 'u3', age: 50, v: 'x', w: 'q' }];
const byV = { $for: { u: '$.User[*]' }, $where: { $eq: ['$u.v', 'x'] }, $return: '$u.id' };

/**
 * A store's database on `engine`: `open` a model, `run` a statement behind
 * the store's back, read the indexes of `User`, and the plan of a statement
 * over one parameter, `'x'`.
 * @param {string} engine
 * @param {(db: { open: (model: any, options?: any) => Promise<any>, target: () => any,
 *   run: (sql: string) => Promise<void>, indexes: (table?: string) => Promise<string[]>,
 *   plan: (sql: string) => Promise<string> }) => Promise<void>} fn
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
      indexes: async (table = 'User') => raw((db) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name")
        .all(table).map((row) => String(row.name))),
      plan: async (sql) => raw((db) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('x').map((row) => row.detail).join('\n')),
    }).finally(cleanup);
  }
  return withPostgres(({ pool, schema, driver }) => fn({ open: (model, options = {}) => openStore(model, { driver: driver(), ...options }),
    target: () => ({ driver: driver() }),
    // the statements on their own, so one PostgreSQL refuses in a transaction block runs
    run: async (sql) => {
      const admin = await pool.connect();
      try {
        await admin.query(`SET search_path TO "${schema}"`);
        await admin.query(sql);
        await admin.query('RESET search_path');
      }
      finally { admin.release(); }
    },
    indexes: async (table = 'User') => (await pool.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname <> $3 ORDER BY 1',
      [schema, table, `${table}_pkey`])).rows.map((/** @type {any} */ row) => row.indexname),
    plan: async (sql) => {
      const admin = await pool.connect();
      try {
        await admin.query(`SET search_path TO "${schema}"; SET enable_seqscan = off`);
        return (await admin.query({ text: `EXPLAIN ${sql}`, values: ['x'] }))
          .rows.map((/** @type {any} */ row) => row['QUERY PLAN']).join('\n');
      }
      finally {
        await admin.query('RESET enable_seqscan; RESET search_path');
        admin.release();
      }
    } }));
}

/** Open `model` on `db`, store the users and one post, close. @param {any} db @param {any} model */
const seeded = async (db, model) => {
  const store = await db.open(model);
  try {
    for (const user of USERS) await store.entity('User').create(user);
    await store.entity('Post').create({ id: 'p1', authorId: 'u1' });
    await store.saveChanges();
  }
  finally { await store.close(); }
};

/** What an open of `model` refuses, or `'opens'`. @param {any} db @param {any} model @param {any} [options] */
const opening = (db, model, options = {}) => db.open(model, options).then(async (/** @type {any} */ store) => {
  await store.close();
  return 'opens';
}, (/** @type {any} */ error) => `${error.code}: ${error.reason}`);

/** The open's refusal of a table that lacks `names` of `declared` indexes. @param {number} held @param {number} declared @param {string[]} names */
const lacking = (held, declared, names) => `entity 'User': the existing table does not match the declared model (${held} declared indexes exist, `
  + `the model declares ${declared} — the model declares ${names.join(', ')}, which the database does not have); `
  + 'reshaping a live database is the migration story, and nothing was altered';
const HINT = '; an open adds a non-unique index over member paths in place where nothing else differs, and a migration adds any other '
  + '(planModelMigration, then migrate)';
const SEEKS = {
  sqlite: (/** @type {string} */ plan) => assert.equal(plan, 'SEARCH t0 USING INDEX User_by_v (v=?)'),
  postgres: (/** @type {string} */ plan) => assert.match(plan, /Index (Only )?Scan using "User_by_v" on "User" t0|Bitmap Index Scan on "User_by_v"/, plan),
};
/** The users' ids. @param {any} store */
const ids = async (store) => [await store.execute({ $for: { u: '$.User[*]' }, $return: '$u.id' })].flat().sort();

for (const engine of ENGINES) {
  const skip = skipFor(engine);
  const dialect = () => (engine === 'sqlite' ? sqliteDialect : postgresDialect());

  describe(`a declared index added to a live entity table on ${engine}`, () => {
    it('opens with a member\'s, an entity-level, a compound and a partial index added in place: rows kept, the index sought, the store current', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A);
      assert.deepEqual(await db.indexes(), []);
      // SQLite's status names the first object the CREATE text comparison misses
      assert.equal((await migrationStatus(db.target(), [], { model: B })).drift, engine === 'sqlite' ? 'missing index:User_age'
        : `entity 'User': 0 declared indexes exist, the model declares 4 — the model declares ${ADDED.join(', ')}, which the database does not have`);
      assert.equal(await opening(db, B, { readOnly: true }), `JD0002: ${lacking(0, 4, ADDED)}`);
      assert.deepEqual(await db.indexes(), []);
      const store = await db.open(B);
      try {
        assert.deepEqual(await ids(store), ['u1', 'u2', 'u3']);
        assert.deepEqual([await store.execute(byV)].flat().sort(), ['u1', 'u3']);
        SEEKS[engine](await db.plan((await store.explain(byV)).sql));
        await store.entity('User').create({ id: 'u4', age: 1, v: 'x', w: 'r' });
        await store.saveChanges();
        assert.deepEqual([await store.execute(byV)].flat().sort(), ['u1', 'u3', 'u4']);
      }
      finally { await store.close(); }
      assert.deepEqual(await db.indexes(), ADDED);
      assert.equal((await migrationStatus(db.target(), [], { model: B })).drift, null);
      assert.equal(await opening(db, B), 'opens');
      assert.equal(await opening(db, B, { readOnly: true }), 'opens');
    }));

    it('creates again an index dropped behind the store\'s back, a foreign key\'s own too', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, B);
      await db.run('DROP INDEX "User_by_v"; DROP INDEX "Post_authorId"');
      assert.equal(await opening(db, B, { readOnly: true }), `JD0002: ${lacking(3, 4, ['User_by_v'])}`);
      assert.equal(await opening(db, B), 'opens');
      assert.deepEqual([await db.indexes(), await db.indexes('Post')], [ADDED, ['Post_authorId']]);
      assert.equal((await migrationStatus(db.target(), [], { model: B })).drift, null);
    }));

    it('refuses a unique index, leaves the table as it was, and the link adds it', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A);
      assert.equal(await opening(db, UNIQUE), `JD0002: ${lacking(0, 1, ['User_by_age'])}${HINT}`);
      assert.deepEqual(await db.indexes(), []);
      const link = planModelMigration(A, UNIQUE, { dialect: dialect(), id: 'l1' }).migration;
      assert.deepEqual((await migrate(db.target(), [link], { baseline: A, model: UNIQUE, ...(engine === 'postgres' ? { shadow: false } : {}) })).applied, ['l1']);
      assert.deepEqual(await db.indexes(), ['User_by_age']);
      assert.equal((await migrationStatus(db.target(), [link], { model: UNIQUE })).upToDate, true);
      assert.equal(await opening(db, UNIQUE), 'opens');
    }));

    it('refuses an addable index beside an undeclared one, adding nothing', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A);
      await db.run('CREATE INDEX "User_extra" ON "User" ("w")');
      const refusal = await opening(db, B);
      assert.match(refusal, /^JD0002: entity 'User': /);
      assert.ok(refusal.endsWith(HINT), refusal);
      assert.deepEqual(await db.indexes(), ['User_extra']);
    }));

    it('once the index is added, the previous model refuses the store, read-only too', { skip }, () => onEngine(engine, async (db) => {
      await seeded(db, A);
      assert.equal(await opening(db, B), 'opens');
      const previous = `JD0002: entity 'User': the existing table does not match the declared model (4 declared indexes exist, the model declares 0`;
      for (const options of [{}, { readOnly: true }]) assert.ok((await opening(db, A, options)).startsWith(previous), JSON.stringify(options));
      assert.deepEqual(await db.indexes(), ADDED);
    }));
  });

  describe(`the in-place statements on ${engine}`, () => {
    it('are the CREATE statements a fresh store runs, and the ones the planned link runs', () => {
      const mapping = explainMapping(B);
      const plan = planEntity('User', mapping.entities.User, mapping, dialect());
      const adding = entityIndexesAddedInPlace(dialect(), plan, new Set());
      assert.ok(adding !== null);
      assert.deepEqual(adding.sql.every((sql) => plan.createSql.includes(sql)), true);
      assert.deepEqual(adding.held.expected.indexes, []);
      const steps = planModelMigration(A, B, { dialect: dialect(), id: 'l1' }).migration.steps.map((/** @type {any} */ step) => step.sql);
      assert.deepEqual([...adding.sql].sort(), [...steps].sort());
      // a unique index and one the table holds add nothing
      const unique = planEntity('User', explainMapping(UNIQUE).entities.User, explainMapping(UNIQUE), dialect());
      assert.equal(entityIndexesAddedInPlace(dialect(), unique, new Set()), null);
      assert.equal(entityIndexesAddedInPlace(dialect(), plan, new Set(ADDED)), null);
    });
  });
}

describe('an entity\'s expression index and double-ordered index on PostgreSQL', () => {
  const skip = skipFor('postgres');
  it('opens beside a rival that creates the same index and commits while the open waits on it', { skip, timeout: 60_000 }, () => withPostgres(async ({ pool, schema, driver }) => {
    await (await openStore(A, { driver: driver() })).close();
    const { default: pg } = await import('pg');
    const rival = new pg.Client({ connectionString: process.env.JAREN_PG_URL });
    await rival.connect();
    /** @type {Promise<any> | undefined} */
    let opened;
    try {
      await rival.query(`SET lock_timeout = '20s'; SET search_path TO "${schema}"; BEGIN; CREATE INDEX "User_by_v" ON "User" ("v")`);
      opened = openStore(B, { driver: driver() });
      // the open waits on the rival's index of the same name
      let waiting = false;
      for (let i = 0; i < 500 && !waiting; i += 1) {
        const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' "
          + 'AND pid <> $1 AND query LIKE $2', [rival.processID, 'CREATE INDEX "User_by_v"%']);
        waiting = rows[0].n > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(waiting, true);
      await rival.query('COMMIT');
    }
    finally {
      await rival.end();
      // the open settles once the rival is gone: its store is closed whatever the test met
      await opened?.then((/** @type {any} */ store) => store.close(), () => {});
    }
    assert.equal(await opened?.then(() => 'opens', (/** @type {any} */ error) => error.code), 'opens');
    const { rows } = await pool.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'User' AND indexname <> 'User_pkey' ORDER BY 1", [schema]);
    assert.deepEqual(rows.map((/** @type {any} */ row) => row.indexname), ADDED);
  }));

  it('opens on an index a host built beforehand with CREATE INDEX CONCURRENTLY under the model\'s name, adding nothing', { skip }, () => onEngine('postgres', async (db) => {
    await seeded(db, A);
    const ONE = modelOf({}, [{ name: 'by_v', path: '$.v' }]);
    await db.run('CREATE INDEX CONCURRENTLY "User_by_v" ON "User" ("v")');
    assert.equal(await opening(db, ONE, { readOnly: true }), 'opens');
    assert.equal((await migrationStatus(db.target(), [], { model: ONE })).drift, null);
  }));

  it('adds a doubleOrder index with the index beside it that keys the double', { skip }, () => onEngine('postgres', async (db) => {
    const score = { score: { type: 'number' } };
    await seeded(db, modelOf(score));
    const DOUBLED = modelOf(score, [{ name: 'by_score', path: '$.score', doubleOrder: true }]);
    assert.equal(await opening(db, DOUBLED), 'opens');
    assert.deepEqual(await db.indexes(), ['User_by_score', 'User_by_score$double']);
    assert.equal((await migrationStatus(db.target(), [], { model: DOUBLED })).drift, null);
    assert.equal(await opening(db, DOUBLED, { readOnly: true }), 'opens');
  }));

  const LOWER = { lower: { arity: 1, deterministic: true, apply: String, sql: 'lower' } };
  const EXPRESSION = modelOf({}, [{ name: 'by_lv', expression: { call: 'lower', args: [{ member: '$.v' }] } }]);
  it('stays the refusal, and the table is left as it was', { skip }, () => onEngine('postgres', async (db) => {
    await seeded(db, A);
    assert.equal(await opening(db, EXPRESSION, { expressions: LOWER }), `JD0002: ${lacking(0, 1, ['User_by_lv'])}${HINT}`);
    assert.deepEqual(await db.indexes(), []);
  }));
});
