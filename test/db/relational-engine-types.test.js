//@ts-check
/**
 * @file A relational document answers alike on SQLite and PostgreSQL where a
 * number value stands with nothing beside it to type it, and where an
 * upsert's update reads its own column bare. PostgreSQL reads a bound
 * parameter it cannot type as text, so a `CASE` of numbers summed or added, a
 * projected number and arithmetic over two numbers bind the number cast to
 * its type there (`bigint` for an integer, `numeric` otherwise), where SQLite's
 * text stays as it was. In `DO UPDATE SET` both the target's column and
 * `excluded`'s are in scope on PostgreSQL, so a bare column is the target's,
 * qualified by its name, as SQLite reads it; a subquery there reads its own.
 * An insert's source stands bare there, so each of its columns, a bound
 * parameter included, takes the type of the column it is assigned to, as
 * `VALUES` does; SQLite's source stays wrapped before `ON CONFLICT`. A
 * `coalesce` or `nullif` whose every argument is a number, NULL or a
 * parameter types its numbers so, and the server types the parameters by
 * them; beside a column or a string it is as it was.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sql, planRelational, relational } from '@jarenjs/db/relational';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';

const c = sql.column;
const b = sql.binary;
const on = b('=', c('ok'), 1);
/** The documents, each with the rows both engines answer. */
const READS = /** @type {[string, any, any[]][]} */ ([
  ['a sum of a CASE of numbers', { from: 'r', columns: { n: sql.call('sum', [sql.case([{ when: on, then: 1 }], 0)]) } }, [{ n: 1 }]],
  ['a CASE of numbers added to another', { from: 'r', columns: { n: b('+', sql.case([{ when: on, then: 1 }], 0), sql.case([{ when: on, then: 2.5 }])) },
    orderBy: [{ by: c('id') }] }, [{ n: 3.5 }, { n: null }]],
  ['a CASE of a number and NULL, as values', { from: 'r', columns: { n: sql.case([{ when: on, then: sql.value(7) }], sql.value(null)) },
    orderBy: [{ by: c('id') }] }, [{ n: 7 }, { n: null }]],
  ['projected numbers', { columns: { i: 1, f: 1.5, big: 2n ** 52n } }, [{ i: 1, f: 1.5, big: 2 ** 52 }]],
  ['arithmetic over two numbers', { columns: { n: b('*', 3, 0.5), m: b('-', 10, 4) } }, [{ n: 1.5, m: 6 }]],
  ['a number beside a column, typed by the column', { from: 'r', columns: { n: b('+', c('runs'), 1) }, where: b('>', c('runs'), 1) }, [{ n: 3 }]],
]);
const UPSERT = { op: 'insert', table: 'r', values: { id: 'a', runs: 5, ok: 1 }, conflict: { target: ['id'], action: 'update',
  set: { runs: b('+', b('+', c('runs'), c('runs', 'excluded')),
    sql.scalar({ from: 'r', columns: { n: sql.call('count', []) }, where: b('>=', c('runs'), 2) })) },
  updateWhere: b('>', c('runs'), 0) } };

/** An insert whose source binds a parameter and numbers into number columns, behind a premise. */
const LINK = { op: 'insert', table: 'r', columns: ['id', 'runs', 'ok'],
  source: { columns: { id: 'c', runs: sql.param('runs'), ok: 1 }, where: sql.exists({ from: 'r', columns: { one: 1 }, where: b('=', c('id'), 'a') }) },
  conflict: { target: ['id'], action: 'nothing' } };

/** A number column defaulted to a number, compared with a parameter defaulted alike. */
const MATCH = { from: 'r', columns: { id: c('id') }, where: b('=', sql.call('coalesce', [c('runs'), 0]), sql.call('coalesce', [sql.param('v'), 0])),
  orderBy: [{ by: c('id') }] };

/** @param {any} connection @param {string} create */
async function answers(connection, create) {
  await connection.exec(create);
  const engine = relational(connection);
  await engine.execute({ op: 'insert', table: 'r', values: { id: 'a', runs: 1, ok: 1 } });
  await engine.execute({ op: 'insert', table: 'r', values: { id: 'b', runs: 2, ok: 0 } });
  for (const [label, document, rows] of READS)
    assert.deepEqual((await engine.all(document)).map((row) => ({ ...row })), rows, label);
  // runs 1 + 5, plus the one other row whose runs is 2 or more
  await engine.execute(UPSERT);
  assert.deepEqual({ ...(await engine.get({ from: 'r', columns: { runs: c('runs') }, where: b('=', c('id'), 'a') })) }, { runs: 7 });
  await engine.execute(LINK, { externals: { runs: 4 } });
  assert.deepEqual({ ...(await engine.get({ from: 'r', columns: { runs: c('runs'), ok: c('ok') }, where: b('=', c('id'), 'c') })) }, { runs: 4, ok: 1 });
  // a parameter that may be null, defaulted to a number and compared with a number column defaulted alike
  await engine.execute({ op: 'insert', table: 'r', values: { id: 'd', runs: null, ok: 0 } });
  for (const [v, ids] of /** @type {const} */ ([[null, ['d']], [2, ['b']], [9, []]]))
    assert.deepEqual((await engine.all(MATCH, { externals: { v } })).map((row) => row.id), ids, String(v));
  for (const [v, n] of /** @type {const} */ ([[0, null], [3, 3], [null, null]]))
    assert.deepEqual({ ...(await engine.get({ columns: { n: sql.call('nullif', [sql.param('v'), 0]) } }, { externals: { v } })) }, { n }, String(v));
}

describe('a number with nothing to type it, and an upsert reading its own column', () => {
  it('bind the number cast on PostgreSQL and qualify the target there, SQLite\'s text unchanged', () => {
    const pg = { dialect: postgresDialect() };
    const cases = sql.call('sum', [sql.case([{ when: on, then: 1 }], 0)]);
    assert.equal(planRelational({ from: 'r', columns: { n: cases } }).sql,
      'SELECT SUM((CASE WHEN ("ok" = ?) THEN ? ELSE ? END)) AS "n" FROM "r"');
    assert.equal(planRelational({ from: 'r', columns: { n: cases } }, pg).sql,
      'SELECT pg_catalog.sum((CASE WHEN ("ok" = $1) THEN CAST($2 AS bigint) ELSE CAST($3 AS bigint) END)) AS "n" FROM "r"');
    assert.equal(planRelational({ columns: { f: 1.5, s: 'x', n: null } }, pg).sql, 'SELECT CAST($1 AS numeric) AS "f", $2 AS "s", $3 AS "n"');
    // a CASE with a result of another kind takes that kind's type, as before
    assert.equal(planRelational({ from: 'r', columns: { n: sql.case([{ when: on, then: c('id') }], 0) } }, pg).sql,
      'SELECT (CASE WHEN ("ok" = $1) THEN "id" ELSE $2 END) AS "n" FROM "r"');
    assert.equal(planRelational(UPSERT).sql, 'INSERT INTO "r" ("id", "runs", "ok") VALUES (?, ?, ?) ON CONFLICT ("id") DO UPDATE SET '
      + '"runs" = (("runs" + "excluded"."runs") + (SELECT COUNT(*) AS "n" FROM "r" WHERE ("runs" >= ?))) WHERE ("runs" > ?)');
    assert.equal(planRelational(UPSERT, pg).sql, 'INSERT INTO "r" ("id", "runs", "ok") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET '
      + '"runs" = (("r"."runs" + "excluded"."runs") + (SELECT pg_catalog.count(*) AS "n" FROM "r" WHERE ("runs" >= $4))) WHERE ("r"."runs" > $5)');
    // coalesce and nullif over numbers, NULL and parameters type their numbers; beside a column or a string they do not
    assert.equal(planRelational(MATCH, { ...pg, externals: { v: null } }).sql, 'SELECT "id" AS "id" FROM "r" '
      + 'WHERE (COALESCE("runs", $1) = COALESCE($2, CAST($3 AS bigint))) ORDER BY "id"');
    assert.equal(planRelational(MATCH, { externals: { v: null } }).sql, 'SELECT "id" AS "id" FROM "r" '
      + 'WHERE (COALESCE("runs", ?) = COALESCE(?, ?)) ORDER BY "id"');
    assert.equal(planRelational({ columns: { n: sql.call('nullif', [sql.param('v'), 1.5]), s: sql.call('coalesce', [sql.param('v'), 'x', 0]) } },
      { ...pg, externals: { v: null } }).sql, 'SELECT NULLIF($1, CAST($2 AS numeric)) AS "n", COALESCE($3, $4, $5) AS "s"');
    const externals = { externals: { runs: 4 } };
    assert.equal(planRelational(LINK, externals).sql, 'INSERT INTO "r" ("id", "runs", "ok") SELECT * FROM (SELECT ? AS "id", ? AS "runs", ? AS "ok" '
      + 'WHERE EXISTS (SELECT ? AS "one" FROM "r" WHERE ("id" = ?))) WHERE 1 ON CONFLICT ("id") DO NOTHING');
    assert.equal(planRelational(LINK, { ...pg, ...externals }).sql, 'INSERT INTO "r" ("id", "runs", "ok") SELECT $1 AS "id", $2 AS "runs", $3 AS "ok" '
      + 'WHERE EXISTS (SELECT CAST($4 AS bigint) AS "one" FROM "r" WHERE ("id" = $5)) ON CONFLICT ("id") DO NOTHING');
  });

  it('answer alike on SQLite', async () => {
    const connection = await nodeDriver().open(':memory:');
    try { await answers(connection, 'CREATE TABLE r(id TEXT PRIMARY KEY, runs INTEGER, ok INTEGER)'); }
    finally { await connection.close(); }
  });

  const url = process.env.JAREN_PG_URL;
  it('answer alike on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    const schema = `jaren_relational_types_${process.pid}`;
    /** @type {any} */
    let connection;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      connection = await postgresDriver(pool, { schema }).open();
      await answers(connection, 'CREATE TABLE r(id text PRIMARY KEY, runs bigint, ok bigint)');
    } finally {
      await connection?.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
});
