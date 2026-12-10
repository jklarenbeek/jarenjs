//@ts-check
/**
 * @file `sql.json(value, path, 'number' | 'integer', { text: true })`: a
 * member a provider sent as a string reads as a number where its whole text
 * is an RFC 8259 number, and as NULL otherwise, alike on SQLite and on
 * PostgreSQL, through a real query over a table whose JSON column holds each
 * string. No string raises on either engine: PostgreSQL casts a text only
 * once it is known to convert, and a number reads only where its nearest
 * double lies within ±[1e-307, 1e308). An integer is whole by its digits, so
 * a fraction past a double's precision is not rounded away on SQLite. A JSON
 * number reads as the strict read does, and without `text` the read renders
 * the SQL it always did.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sql, planRelational, relational } from '@jarenjs/db/relational';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';
import { DbCompileError } from '@jarenjs/db';

const c = sql.column;
const pg = { dialect: postgresDialect() };
/** The strings no read takes. */
const NOT_NUMBERS = ['', '-', '--1', '1.2.3', '.', '1.', '.5', ' 1', '1 ', '+1', '1,5', '01', '0x10', 'NaN', 'Infinity', '1e', 'abc',
  '1\n', '\t1', '-01', '00', '1e+', '[1]', '"1"'];
/** Each string and what a `'number'` read answers on every engine. @type {[string, number | null][]} */
const NUMBERS = [
  ['5', 5], ['22.0000', 22], ['-0.5', -0.5], ['1e2', 100], ['1E-2', 0.01], ['1e+2', 100], ['1E+02', 100], ['-7', -7],
  // a mantissa of zeros is 0, never a negative zero, whatever its exponent
  ['0', 0], ['-0', 0], ['-0.0', 0], ['0e99999999999999999999', 0], ['0.000e-5', 0],
  // a double's range, bounded where PostgreSQL's conversion would raise
  ['1e400', null], ['-1e400', null], ['1e-400', null], ['-1e-400', null], ['1e-307', 1e-307], ['-1e-307', -1e-307],
  ['1e-308', null], ['9.99e307', 9.99e307], ['9.99999999999999999999e307', null], ['1e308', null], ['9e308', null],
  // a power of -308 whose nearest double is 1e-307
  ['0.99999999999999999999e-307', 1e-307], ['-99999999999999999999e-327', -1e-307],
  // a provider's doubles of 17 significant digits, and an exponent of leading zeros
  ['0.30000000000000004', 0.30000000000000004], ['19.999999999999998', Number('19.999999999999998')], ['1e00000000000002', 100],
  ['-1E-00000000000002', -0.01],
  // digits past any number's precision, and exponents past any text's length
  [`1.${'0'.repeat(20000)}`, 1], [`0.${'0'.repeat(20000)}1e20000`, 0.1], [`1e${'9'.repeat(30)}`, null],
  [`1e-${'9'.repeat(30)}`, null], [`1${'0'.repeat(20)}e-20`, 1],
  ...NOT_NUMBERS.map((text) => /** @type {[string, null]} */ ([text, null])),
];
/** Each string and what an `'integer'` read answers on every engine. @type {[string, number | null][]} */
const INTEGERS = [
  ['5', 5], ['22.0000', 22], ['-7', -7], ['1e2', 100], ['9007199254740991', 9007199254740991], ['-9007199254740991', -9007199254740991],
  ['50e-1', 5], ['-0', 0], ['0', 0], ['0.000e5', 0], ['0e-99999999999999999999', 0], [`1${'0'.repeat(20)}e-20`, 1], [`1.${'0'.repeat(20000)}`, 1],
  ['9007199254740991.000000000000', 9007199254740991], ['0.9007199254740991e16', 9007199254740991],
  ['900719925474099100000000000000e-14', 9007199254740991], ['1e00000000000002', 100], ['1e15', 1e15],
  ['1.5', null], ['9007199254740992', null], ['-9007199254740992', null], ['1.0000000000000000001', null], ['1e16', null],
  ['-0.5', null], ['1E-2', null], ['15e-1', null], ['1e400', null], ['1e-400', null], [`1e${'9'.repeat(30)}`, null],
  [`1e-${'9'.repeat(30)}`, null], [`0.${'0'.repeat(20000)}1e20000`, null],
  ...NOT_NUMBERS.map((text) => /** @type {[string, null]} */ ([text, null])),
];
/** JSON numbers, which `text` reads as the strict read does. */
const JSON_NUMBERS = [5, 22.5, -7, 100, 0, 1e-5, 9007199254740991, 9007199254740992, -1.5, 1e300];

/** A query of every row's read, in order. @param {'number' | 'integer'} as @param {object} [options] */
const reads = (as, options) => ({ from: 'd', columns: { n: sql.json(c('body'), '$.n', as, options) }, orderBy: [{ by: c('id') }] });

/** @param {any} connection @param {string} create @param {boolean} postgres - whether the connection is PostgreSQL's */
async function answers(connection, create, postgres) {
  await connection.exec(create);
  const engine = relational(connection);
  // the read is immutable, so an index may hold it, and the index computes
  // it for every row written below without raising
  for (const as of /** @type {const} */ (['number', 'integer'])) {
    const key = planRelational({ from: 'd', columns: { v: sql.json(c('body'), '$.n', as, { text: true }) } }, postgres ? pg : {}).sql
      .slice('SELECT '.length, -' AS "v" FROM "d"'.length);
    await connection.exec(`CREATE INDEX "d_${as}" ON "d" ((${key}))`);
  }
  let id = 0;
  /** @param {any[]} values */
  const fill = async (values) => {
    await engine.execute({ op: 'delete', table: 'd', where: 1 });
    for (const value of values) await engine.execute({ op: 'insert', table: 'd', values: { id: ++id, body: JSON.stringify({ n: value }) } });
  };
  for (const [as, table] of /** @type {const} */ ([['number', NUMBERS], ['integer', INTEGERS]])) {
    await fill(table.map(([text]) => text));
    const rows = (await engine.all(reads(as, { text: true }))).map((row) => row.n);
    for (const [at, [text, expected]] of table.entries())
      assert.equal(rows[at], expected, `${as} of ${JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}...` : text)}`);
    // without text, a string is NULL as it always was
    assert.deepEqual((await engine.all(reads(as))).map((row) => row.n), table.map(() => null));
  }
  await fill([...JSON_NUMBERS, true, null, { a: 1 }, ['1']]);
  for (const as of /** @type {const} */ (['number', 'integer'])) {
    const strict = (await engine.all(reads(as))).map((row) => row.n);
    assert.deepEqual((await engine.all(reads(as, { text: true }))).map((row) => row.n), strict, as);
    assert.deepEqual((await engine.all(reads(as, { text: false }))).map((row) => row.n), strict, as);
  }
  // a document bound as a parameter, which PostgreSQL's planner may fold as
  // a constant, and still casts no text before it is known to convert; on
  // SQLite the read names it once for its type and once for its value, each
  // by the one parameter
  for (const text of ['1e400', '-1e400', '1e-400', '9e308', `1e${'9'.repeat(30)}`, `1.${'0'.repeat(20000)}`, 'abc', '1 ']) {
    const body = sql.value(JSON.stringify({ n: text }));
    const row = await engine.get({ columns: { n: sql.json(body, ['n'], 'number', { text: true }), i: sql.json(body, ['n'], 'integer', { text: true }) } });
    assert.deepEqual({ ...row }, { n: text.startsWith('1.') ? 1 : null, i: text.startsWith('1.') ? 1 : null }, text.slice(0, 12));
  }
  // every read of a bound document, a number and a provider's string, and a
  // bound value after it that keeps its own place
  for (const [n, number] of /** @type {const} */ ([[12, 12], ['12', null]])) {
    const body = sql.value(JSON.stringify({ n }));
    const row = await engine.get({ columns: { n: sql.json(body, ['n'], 'number'), i: sql.json(body, ['n'], 'integer'),
      s: sql.json(body, ['n'], 'text'), b: sql.json(body, ['n'], 'boolean'), t: sql.json(body, ['n'], 'type'),
      after: sql.value('after') } });
    assert.deepEqual({ ...row }, { n: number, i: number, s: number === null ? '12' : null, b: null,
      t: number === null ? 'string' : 'number', after: 'after' }, JSON.stringify(n));
  }
  // compared in a condition, a provider's string orders as its number
  await fill(['5', 3, '22.0000', 'x', '1e1']);
  const over = await engine.all({ from: 'd', columns: { n: sql.json(c('body'), '$.n', 'integer', { text: true }) },
    where: sql.binary('>', sql.json(c('body'), '$.n', 'number', { text: true }), 4), orderBy: [{ by: c('id') }] });
  assert.deepEqual(over.map((row) => row.n), [5, 22, 10]);
}

describe('a JSON number a provider sent as text', () => {
  it('renders the strict read unchanged without text, and with text false on a number or an integer read', () => {
    const plan = (/** @type {any} */ as, /** @type {any} */ options, /** @type {any} */ dialect) =>
      planRelational({ from: 'd', columns: { v: sql.json(c('body'), '$.n', as, options) } }, dialect).sql;
    assert.equal(plan('number', undefined, {}), 'SELECT (CASE WHEN json_type("body", \'$."n"\') IN (\'integer\', \'real\') '
      + 'THEN CAST(json_extract("body", \'$."n"\') AS REAL) END) AS "v" FROM "d"');
    assert.equal(plan('number', undefined, pg), 'SELECT (CASE WHEN pg_catalog.jsonb_typeof((("body")::jsonb #> \'{"n"}\')) = \'number\' '
      + 'THEN ((("body")::jsonb #> \'{"n"}\'))::float8 END) AS "v" FROM "d"');
    assert.equal(plan('integer', undefined, {}), 'SELECT (CASE WHEN json_type("body", \'$."n"\') IN (\'integer\', \'real\') '
      + 'THEN (CASE WHEN json_extract("body", \'$."n"\') BETWEEN -9007199254740991 AND 9007199254740991 '
      + 'AND json_extract("body", \'$."n"\') = CAST(json_extract("body", \'$."n"\') AS INTEGER) '
      + 'THEN CAST(json_extract("body", \'$."n"\') AS INTEGER) END) END) AS "v" FROM "d"');
    assert.equal(plan('integer', undefined, pg), 'SELECT (CASE WHEN pg_catalog.jsonb_typeof((("body")::jsonb #> \'{"n"}\')) = \'number\' '
      + 'THEN (CASE WHEN ((("body")::jsonb #> \'{"n"}\'))::numeric BETWEEN -9007199254740991 AND 9007199254740991 '
      + 'AND ((("body")::jsonb #> \'{"n"}\'))::numeric = pg_catalog.trunc(((("body")::jsonb #> \'{"n"}\'))::numeric) '
      + 'THEN (((("body")::jsonb #> \'{"n"}\'))::numeric)::int8 END) END) AS "v" FROM "d"');
    for (const as of ['number', 'integer'])
      for (const dialect of [{}, pg]) assert.equal(plan(as, { text: false }, dialect), plan(as, undefined, dialect), as);
    // the text read renders the store's own pattern test: a regex on
    // PostgreSQL, SQLite's JSON parser there
    assert.match(plan('number', { text: true }, pg), / ~ '\^-\?\(0\|\[1-9\]\[0-9\]\*\)/);
    assert.match(plan('integer', { text: true }, {}), /json_valid\(json_extract\("body", '\$\."n"'\)\)/);
  });

  it('refuses text with a read other than a number or an integer, and text that is not boolean', () => {
    const refused = (/** @type {any} */ term) => {
      for (const dialect of [{}, pg])
        assert.throws(() => planRelational({ columns: { v: term } }, dialect), (error) => error instanceof DbCompileError && error.code === 'JD0038');
    };
    for (const as of ['text', 'boolean', 'json', 'type'])
      for (const text of [true, false]) {
        refused(sql.json(c('body'), '$.n', /** @type {any} */ (as), { text }));
        refused({ $sql: 'json', value: c('body'), path: '$.n', as, text });
      }
    refused({ $sql: 'json', value: c('body'), path: '$.n', as: 'number', text: 'yes' });
    assert.throws(() => sql.json(c('body'), '$.n', 'number', /** @type {any} */ ({ strings: true })), { code: 'JD0038' });
    assert.throws(() => sql.json(c('body'), '$.n', 'number', /** @type {any} */ (null)), { code: 'JD0038' });
  });

  it('answer alike on SQLite', async () => {
    const connection = await nodeDriver().open(':memory:');
    try { await answers(connection, 'CREATE TABLE d(id INTEGER PRIMARY KEY, body TEXT)', false); }
    finally { await connection.close(); }
  });

  const url = process.env.JAREN_PG_URL;
  it('answer alike on PostgreSQL', { skip: !url && 'JAREN_PG_URL is not set' }, async () => {
    const { default: pgClient } = await import('pg');
    const pool = new pgClient.Pool({ connectionString: url, max: 1 });
    const schema = `jaren_relational_text_numbers_${process.pid}`;
    /** @type {any} */
    let connection;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      connection = await postgresDriver(pool, { schema }).open();
      await answers(connection, 'CREATE TABLE d(id bigint PRIMARY KEY, body jsonb)', true);
    } finally {
      await connection?.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
});
