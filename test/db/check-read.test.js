//@ts-check
/**
 * @file The one index-condition reader, in both spellings: PostgreSQL's
 * stored form of a condition (what `pg_get_expr` deparses, every form
 * measured on a PostgreSQL 17 server) and the text the predicate rendering
 * writes, which SQLite keeps verbatim. Both read into the query grammar,
 * flattened and with a one-item list read as equality; anything the spelling
 * does not cover reads as nothing, which the open treats as drift. The reading
 * is exact: a `COALESCE` stands exactly where the rendering writes one, and a
 * number must spell the double it reads as. Rendering what was read reproduces
 * a rendered condition byte for byte. A generated column's expression is read
 * into one form shared by the planned text and the server's deparse.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sqliteDialect } from '@jarenjs/db';
import { postgresDialect } from '@jarenjs/db/postgres';
import { POSTGRES_PREDICATE, POSTGRES_PREDICATE_ESCAPED, SQLITE_PREDICATE, decimalText, readIntervalCheck, readPredicate } from '../../packages/db/src/dialects/check-read.js';
import { conditionForm, expressionForm, postgresReadBack } from '../../packages/db/src/dialects/postgres-read-back.js';
import { rowPaths, rowPredicate } from '../../packages/db/src/dialects/row-predicate.js';
import { SQLITE } from '../../packages/db/src/dialects/invariant-sql.js';
import { POSTGRES } from '../../packages/db/src/dialects/postgres-invariants.js';

const COLUMNS = [['id', 'text', 'reject'], ['status', 'text'], ['employeeId', 'text'], ['day', 'text'], ['n', 'number'], ['i', 'integer'], ['flag', 'boolean']]
  .map(([name, codec, nul = 'absent']) => ({ name, physical: name, codec, null: nul }));
/** The member a column reads, by its physical name. @param {string} identifier */
const member = (identifier) => {
  const column = COLUMNS.find((c) => c.physical === identifier);
  return column === undefined ? null : { path: `$.${column.name}`, codec: column.codec };
};
const status = { $eq: ['$.status', 'a'] };

describe('reading a PostgreSQL stored condition', () => {
  it('reads every deparsed form back into the query grammar', () => {
    for (const [sql, where] of [
      ["(status = ANY (ARRAY['active'::text, 'pending'::text]))", { $eq: ['$.status', { $seq: ['active', 'pending'] }] }],
      ["(status = 'active'::text)", { $eq: ['$.status', 'active'] }],
      ["(status <> 'active'::text)", { $ne: ['$.status', 'active'] }],
      ["(NOT COALESCE((status = ANY (ARRAY['a'::text, 'b'::text])), false))", { $not: { $eq: ['$.status', { $seq: ['a', 'b'] }] } }],
      ["((status = 'a'::text) AND (n > 1.5) AND (i < (5)::numeric))", { $and: [status, { $gt: ['$.n', 1.5] }, { $lt: ['$.i', 5] }] }],
      ["((status = 'a'::text) AND ((n > 1.5) AND (i < (5)::numeric)))", { $and: [status, { $gt: ['$.n', 1.5] }, { $lt: ['$.i', 5] }] }],
      ["((status = 'a'::text) OR ((n >= ('-2'::integer)::numeric) OR (i <= ('-7'::integer)::numeric)))",
        { $or: [status, { $ge: ['$.n', -2] }, { $le: ['$.i', -7] }] }],
      ["(n = '-0.25'::numeric)", { $eq: ['$.n', -0.25] }],
      ["(i = ('12345678901234'::bigint)::numeric)", { $eq: ['$.i', 12345678901234] }],
      ['(n > 0.0000001)', { $gt: ['$.n', 1e-7] }],
      ['(status IS NOT NULL)', { $exists: '$.status' }],
      ['(NOT (status IS NOT NULL))', { $not: { $exists: '$.status' } }],
      ["(status = 'it''s'::text)", { $eq: ['$.status', "it's"] }],
      ["(status = 'back\\slash'::text)", { $eq: ['$.status', 'back\\slash'] }],
      ["(status = E'back\\\\slash'::text)", { $eq: ['$.status', 'back\\slash'] }],
      ["(status = '$x'::text)", { $eq: ['$.status', '$$x'] }],
      ['((5)::numeric = n)', { $eq: [5, '$.n'] }],
      ['("employeeId" < day)', { $lt: ['$.employeeId', '$.day'] }],
      ['(NOT COALESCE(("employeeId" < day), false))', { $not: { $lt: ['$.employeeId', '$.day'] } }],
      ["(i = ANY (ARRAY[(1)::numeric, (2)::numeric, ('-3'::integer)::numeric]))", { $eq: ['$.i', { $seq: [1, 2, -3] }] }],
      ['(n = ANY (ARRAY[1.5, (2)::numeric]))', { $eq: ['$.n', { $seq: [1.5, 2] }] }],
      ["(NOT (NOT COALESCE((status = 'a'::text), false)))", { $not: { $not: status } }],
      ['(flag = 1)', { $eq: ['$.flag', true] }],
      ['(NOT COALESCE((flag = 0), false))', { $not: { $eq: ['$.flag', false] } }],
      ["((status = 'a'::text) AND true)", { $and: [status, true] }],
      ['false', false],
    ]) assert.deepEqual(readPredicate(String(sql), POSTGRES_PREDICATE, member), where, String(sql));
  });

  it('reads what the PostgreSQL rendering writes as what the server stores', () => {
    const dialect = postgresDialect({ searchPath: 'tenant' });
    for (const [where, stored] of [
      [{ $eq: ['$.status', { $seq: ['active', 'pending'] }] }, "(status = ANY (ARRAY['active'::text, 'pending'::text]))"],
      [{ $eq: ['$.status', { $seq: ['active'] }] }, "(status = 'active'::text)"],
      [{ $not: { $eq: ['$.status', { $seq: ['a', 'b'] }] } }, "(NOT COALESCE((status = ANY (ARRAY['a'::text, 'b'::text])), false))"],
      [{ $and: [{ $and: [status, { $gt: ['$.n', 1.5] }] }, { $lt: ['$.i', 5] }] }, "((status = 'a'::text) AND (n > 1.5) AND (i < (5)::numeric))"],
      [{ $eq: ['$.status', 'back\\slash'] }, "(status = 'back\\slash'::text)"],
      [{ $eq: ['$.i', { $seq: [1, 2, -3] }] }, "(i = ANY (ARRAY[(1)::numeric, (2)::numeric, ('-3'::integer)::numeric]))"],
      [{ $eq: ['$.flag', true] }, '(flag = 1)'],
    ]) {
      const rendered = rowPredicate({ rendering: 'predicate', flavor: POSTGRES, dialect, resolve: rowPaths(COLUMNS, dialect.quoteIdentifier),
        fail: (reason) => { throw new Error(reason); } }).predicate(where);
      assert.deepEqual(readPredicate(rendered, POSTGRES_PREDICATE, member), readPredicate(String(stored), POSTGRES_PREDICATE, member), rendered);
      assert.notEqual(readPredicate(rendered, POSTGRES_PREDICATE, member), null, rendered);
    }
  });

  it('reads anything else as nothing', () => {
    for (const sql of [
      "(status ~~ 'a%'::text)", "(lower(status) = 'a'::text)", "(nope = 'a'::text)", '(status IS NULL)', "(status = E'a\\nb'::text)",
      "(status = 'a'::character varying)", "(status = 'a'::text) junk", '(flag = 2)', '(status = ANY (ARRAY[status]))',
      "(status = ANY ('{a,b}'::text[]))", "(status IS DISTINCT FROM 'a'::text)", '', '()', 'NOT', "COALESCE((status = 'a'::text), true)",
      "(status = 'a'", "(status = 'a'::text) AND", "(status = 'a\u0000'::text)",
      // NOT x and NOT COALESCE(x, false) hold for different rows where x is NULL
      "(NOT (status = ANY (ARRAY['cancelled'::text, 'void'::text])))", "COALESCE((status = 'a'::text), false)",
      '(NOT COALESCE((status IS NOT NULL), false))', "(NOT COALESCE(((status = 'a'::text) AND (day = 'b'::text)), false))",
      // a number that is not the shortest decimal of one double
      '(n = 0.300000000000000044)', "(n = '0.300000000000000044'::numeric)", '(i = 12345678901234567890)',
    ]) assert.equal(readPredicate(sql, POSTGRES_PREDICATE, member), null, sql);
  });

  it('reads a backslash as the session that deparsed it spells one', () => {
    // standard_conforming_strings off: the server doubles a backslash in a plain string
    assert.deepEqual(readPredicate("(status = 'back\\\\slash'::text)", POSTGRES_PREDICATE_ESCAPED, member), { $eq: ['$.status', 'back\\slash'] });
    assert.deepEqual(readPredicate("(status = 'back\\slash'::text)", POSTGRES_PREDICATE, member), { $eq: ['$.status', 'back\\slash'] });
    assert.equal(readPredicate("(status = 'back\\slash'::text)", POSTGRES_PREDICATE_ESCAPED, member), null);
  });

  it('compares numbers as exact decimals', () => {
    for (const [a, b] of [['1e-7', '0.0000001'], ['1.50', '1.5'], ['-0.25', '-.25'], ['12345678901234', '12345678901234.000'], ['0', '-0.0']])
      assert.equal(decimalText(a), decimalText(b), `${a} ${b}`);
    for (const [a, b] of [['0.30000000000000004', '0.300000000000000044'], ['1', '10'], ['-1', '1']])
      assert.notEqual(decimalText(a), decimalText(b), `${a} ${b}`);
    assert.equal(decimalText('1.2.3'), null);
  });
});

describe('reading a SQLite stored condition', () => {
  it('reads the rendering SQLite keeps verbatim, and reads nothing else', () => {
    for (const [sql, where] of [
      ["\"status\" IN ('active', 'pending')", { $eq: ['$.status', { $seq: ['active', 'pending'] }] }],
      ["(NOT (COALESCE(\"status\" IN ('a', 'b'), 0)))", { $not: { $eq: ['$.status', { $seq: ['a', 'b'] }] } }],
      ["(\"i\" = 7 AND \"status\" <> 'cancelled' AND \"day\" >= '2026-01-01')", { $and: [{ $eq: ['$.i', 7] }, { $ne: ['$.status', 'cancelled'] }, { $ge: ['$.day', '2026-01-01'] }] }],
      ['("status" = "day" OR 1)', { $or: [{ $eq: ['$.status', '$.day'] }, true] }],
      ['"flag" = 1', { $eq: ['$.flag', true] }],
      ['"n" > -1.5', { $gt: ['$.n', -1.5] }],
      ["\"status\" = 'back\\slash'", { $eq: ['$.status', 'back\\slash'] }],
      ['"status" IS NOT NULL', { $exists: '$.status' }],
      ['0', false],
    ]) assert.deepEqual(readPredicate(String(sql), SQLITE_PREDICATE, member), where, String(sql));
    for (const sql of ['"status" LIKE \'a%\'', '"status" IS NULL', '"x" = 1', '"status" = TRUE', "\"status\" = 'a'::text", '"status" = ANY (ARRAY[1])'])
      assert.equal(readPredicate(sql, SQLITE_PREDICATE, member), null, sql);
  });
});

describe('a rendered condition survives its own reading', () => {
  it('rendering what was read reproduces the rendering, on both dialects', () => {
    const WHERES = [
      { $eq: ['$.status', { $seq: ['active', 'pending'] }] }, { $eq: ['$.status', { $seq: ['active'] }] }, { $not: { $eq: ['$.status', { $seq: ['a', 'b'] }] } },
      { $and: [{ $and: [status, { $gt: ['$.n', 1.5] }] }, { $or: [{ $lt: ['$.i', -5] }, { $or: [{ $exists: '$.day' }, { $not: { $exists: '$.day' } }] }] }] },
      { $and: [status] }, { $eq: ['$.flag', false] }, { $ne: ['$.status', '$$x'] }, { $eq: ['$.status', { $const: '$y' }] }, { $le: ['$.employeeId', '$.day'] },
      { $not: { $ge: ['$.n', 0.0000001] } }, { $eq: ['$.status', "it's back\\slash é😀"] }, { $or: [status, { $ne: ['$.status', 3] }] },
      // a lone operand in place of its wrapper, joined into the enclosing kind
      { $and: [{ $or: [{ $and: [status, { $eq: ['$.day', 'y'] }] }] }, { $eq: ['$.employeeId', 'z'] }] },
      { $or: [{ $and: [{ $or: [status, { $lt: ['$.i', 2] }] }] }, { $not: { $and: [{ $exists: '$.n' }] } }] },
    ];
    for (const [dialect, flavor, spelling] of /** @type {const} */ ([[sqliteDialect, SQLITE, SQLITE_PREDICATE], [postgresDialect(), POSTGRES, POSTGRES_PREDICATE]])) {
      const render = (/** @type {any} */ where) => rowPredicate({ rendering: 'predicate', flavor, dialect, resolve: rowPaths(COLUMNS, dialect.quoteIdentifier),
        fail: (reason) => { throw new Error(reason); } }).predicate(where);
      for (const where of WHERES) {
        const sql = render(where);
        const read = readPredicate(sql, spelling, member);
        assert.notEqual(read, null, `${dialect.name} ${sql}`);
        assert.equal(render(read), sql, `${dialect.name} ${JSON.stringify(where)}`);
      }
    }
  });
});

describe("reading a generated column's expression back", () => {
  const dialect = postgresDialect();
  /** The expression the dialect plans for a member path column. @param {string} pathText @param {string} kind */
  const planned = (pathText, kind) => dialect.jsonExtract(dialect.quoteIdentifier('doc'), pathText, kind);
  // the deparse a PostgreSQL 17 server hands back for each planned form
  const STORED = [
    [planned('{"s"}', 'text'), '(\nCASE\n    WHEN (jsonb_typeof((doc #> \'{s}\'::text[])) = \'string\'::text) THEN (doc #>> \'{s}\'::text[])\n    ELSE NULL::text\nEND COLLATE "C")'],
    [planned('{"n"}', 'number'), '\nCASE\n    WHEN (jsonb_typeof((doc #> \'{n}\'::text[])) = \'number\'::text) THEN ((doc #> \'{n}\'::text[]))::numeric\n    ELSE NULL::numeric\nEND'],
    [planned('{"b"}', 'boolean'), '\nCASE\n    WHEN (jsonb_typeof((doc #> \'{b}\'::text[])) = \'boolean\'::text) THEN\n    CASE\n        WHEN ((doc #> \'{b}\'::text[]))::boolean THEN 1\n        ELSE 0\n    END\n    ELSE NULL::integer\nEND'],
    [planned('{"u"}', undefined), "(doc #> '{u}'::text[])"],
    // a member named like an array index: one path text, read as its elements
    [planned('{"123"}', 'text'), '(\nCASE\n    WHEN (jsonb_typeof((doc #> \'{123}\'::text[])) = \'string\'::text) THEN (doc #>> \'{123}\'::text[])\n    ELSE NULL::text\nEND COLLATE "C")'],
    [planned('{"first name","a,b","x{y}"}', undefined), '(doc #> \'{"first name","a,b","x{y}"}\'::text[])'],
    ['left(("doc" #>> \'{"nested","deep"}\'), 3)', '"left"((doc #>> \'{nested,deep}\'::text[]), 3)'],
    ['left(("doc" #>> \'{"a"}\'), -3)', '"left"((doc #>> \'{a}\'::text[]), \'-3\'::integer)'],
    ["replace((\"doc\" #>> '{\"s\"}'), 'it''s', 'x')", "replace((doc #>> '{s}'::text[]), 'it''s'::text, 'x'::text)"],
  ];

  it('reads the planned text and the deparse of each form as one', () => {
    for (const [plannedSql, stored] of STORED) {
      assert.notEqual(expressionForm(plannedSql, true), null, plannedSql);
      assert.deepEqual(expressionForm(stored, true), expressionForm(plannedSql, true), stored);
      assert.equal(postgresReadBack(undefined).expression(stored, plannedSql, true), null, stored);
    }
  });

  it('reads every other expression as different: a path, a guard, an operator, a collation', () => {
    const text = planned('{"a"}', 'text');
    for (const stored of [
      "(CASE WHEN (jsonb_typeof((doc #> '{a}'::text[])) = 'string'::text) THEN (doc #>> '{b}'::text[]) ELSE NULL::text END COLLATE \"C\")",
      "(CASE WHEN (jsonb_typeof((doc #> '{a}'::text[])) = 'number'::text) THEN (doc #>> '{a}'::text[]) ELSE NULL::text END COLLATE \"C\")",
      "((doc #>> '{a}'::text[]) COLLATE \"C\")",
      "CASE WHEN (jsonb_typeof((doc #> '{a}'::text[])) = 'string'::text) THEN (doc #>> '{a}'::text[]) ELSE NULL::text END",
      "(CASE WHEN (jsonb_typeof((doc #> '{a}'::text[])) = 'string'::text) THEN ((doc #>> '{a}'::text[]) || 'x'::text) ELSE NULL::text END COLLATE \"C\")",
      "(CASE WHEN (jsonb_typeof((doc #> '{a}'::text[])) = 'string'::text) THEN (doc #>> '{a}'::text[]) ELSE 'x'::text END COLLATE \"C\")",
      "(CASE WHEN (jsonb_typeof((doc #> '{a,0}'::text[])) = 'string'::text) THEN (doc #>> '{a,0}'::text[]) ELSE NULL::text END COLLATE \"C\")",
      "lower((doc #>> '{a}'::text[]))", '', 'CASE',
    ]) assert.notEqual(postgresReadBack(undefined).expression(stored, text, true), null, stored);
    assert.notEqual(postgresReadBack(undefined).expression("\"left\"((doc #>> '{a}'::text[]), 4)", 'left(("doc" #>> \'{"a"}\'), 3)', true), null);
  });
});

describe("comparing a layout index's condition read back", () => {
  /** @type {Record<string, string>} */
  const TYPES = { s: 'text', v: 'character varying(10)', n: 'integer', sm: 'smallint', bi: 'bigint', m: 'numeric', d: 'double precision', b: 'boolean', dt: 'date',
    u: 'uuid', ts: 'timestamp without time zone', tz: 'timestamp with time zone' };
  /** @param {string} column */
  const typeOf = (column) => TYPES[column];
  /** @param {string} stored @param {string} planned @param {boolean} [conforming] */
  const differs = (stored, planned, conforming = true, condition = true) => postgresReadBack(undefined).layoutConditionDiffers(stored, planned, typeOf, conforming, condition);
  // the deparse PostgreSQL 16, 17 and 18 hand back for each condition, beside the PostgreSQL rendering of a declared one
  const SAME = [
    ["(s = ANY (ARRAY['a'::text, 'b'::text]))", "(\"s\" IN ('b', 'a'))"],
    ["((s = 'a'::text) OR (s = 'b'::text))", "(\"s\" IN ('a', 'b'))"],
    ["(s <> ALL (ARRAY['a'::text, 'b'::text]))", "((\"s\" <> 'b') AND (\"s\" <> 'a'))"],
    ["(NOT (s = ANY (ARRAY['a'::text, 'b'::text])))", "(\"s\" NOT IN ('a', 'b'))"],
    ["((s = 'a'::text) AND (n > 5))", "((\"n\" > 5) AND (\"s\" = 'a'))"],
    ['(5 < n)', '("n" > 5)'],
    ['(n <= 5)', '(NOT ("n" > 5))'],
    ["((v)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))", "(\"v\" IN ('a', 'b'))"],
    ['((n)::numeric > 5.5)', '("n" > 5.5)'],
    ['(m > (5)::numeric)', '("m" > 5)'],
    ['(m > 1.50)', '("m" > 1.5)'],
    ["(m > '100'::numeric)", '("m" > 100)'],
    ['(d > (0.1)::double precision)', '("d" > 0.1)'],
    ["(n > '-5'::integer)", '("n" > -5)'],
    ["(bi > '9007199254740991'::bigint)", '("bi" > 9007199254740991)'],
    ['(n > 5)', "(\"n\" > '5')"],
    ['(n = ANY (ARRAY[1, 2]))', "(\"n\" IN ('2', '1'))"],
    ['(b = true)', "(\"b\" = 't')"],
    ['b', "(\"b\" = 'yes')"],
    ['(NOT b)', "(\"b\" = 'off')"],
    ['(s IS NULL)', '("s" IS NOT DISTINCT FROM NULL)'],
    ['(s IS NOT NULL)', '(NOT ("s" IS NOT DISTINCT FROM NULL))'],
    ["(NOT (s IS DISTINCT FROM 'a'::text))", "(\"s\" IS NOT DISTINCT FROM 'a')"],
    ["(s !~~ 'a%'::text)", "(NOT (\"s\" LIKE 'a%'))"],
    ["(lower((v)::text) = 'a'::text)", "(pg_catalog.lower(\"v\") = 'a')"],
    ['((n)::bigint > 5)', '("n" > 5)'],
    ["(NULLIF(s, ''::text) IS NOT NULL)", "(NULLIF(\"s\", '') IS DISTINCT FROM NULL)"],
    ['(\nCASE\n    WHEN (n > 5) THEN \'big\'::text\n    ELSE NULL::text\nEND IS NOT NULL)', "((CASE WHEN (\"n\" > 5) THEN 'big' ELSE NULL END) IS DISTINCT FROM NULL)"],
    ['((n > 1) AND (n < 9) AND (b OR (s IS NOT NULL)))', '(((("n" > 1) AND ("n" < 9)) AND ("b" OR ("s" IS DISTINCT FROM NULL))))'],
    ['(n > 5)', '(("n" > 5) AND ("n" > 5))'],
    // `trim`, `btrim`, `ltrim` and `rtrim` as the server writes them
    ["(TRIM(BOTH FROM s) = 'a'::text)", "(TRIM(\"s\") = 'a')"],
    ["(TRIM(BOTH FROM s) = 'a'::text)", "(btrim(\"s\") = 'a')"],
    ["(TRIM(LEADING FROM s) = 'a'::text)", "(ltrim(\"s\") = 'a')"],
    ["(TRIM(TRAILING 'x'::text FROM s) = 'a'::text)", "(rtrim(\"s\", 'x') = 'a')"],
    // a literal the server writes by its type: an ISO date, a uuid in lower case
    ["(dt > '2024-01-01'::date)", "(\"dt\" > '2024-01-01')"],
    ["(u = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid)", "(\"u\" = 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11')"],
    ["(u = ANY (ARRAY['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12'::uuid]))",
      "(\"u\" IN ('A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A12', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'))"],
    // a truth test, the null-safe comparison with the truth constant the rendering writes, and its negation;
    // in a condition, where a NULL and false select alike, `IS TRUE` holds for the rows the boolean does
    ['(b IS NOT TRUE)', '("b" IS DISTINCT FROM true)'],
    ['(b IS NOT TRUE)', '(NOT ("b" IS TRUE))'],
    ['(b IS NOT FALSE)', '(NOT ("b" IS NOT DISTINCT FROM false))'],
    ['(b IS TRUE)', '"b"'],
    ['(b IS FALSE)', '(NOT "b")'],
    ["((b IS TRUE) AND (s = 'a'::text))", "(\"b\" AND (\"s\" = 'a'))"],
    // another quantified comparison over literals: an OR (ANY) or an AND (ALL) of the comparisons with each item
    ['(n > ANY (ARRAY[6, 7]))', '(("n" > 7) OR ("n" > 6))'],
    ['(n > 5)', '("n" > ANY (ARRAY[5]))'],
    ["(s < ALL (ARRAY['b'::text, 'c'::text]))", "((\"s\" < 'c') AND (\"s\" < 'b'))"],
  ];
  it('reads every spelling of one condition into one form', () => {
    for (const [stored, planned] of SAME) {
      assert.notEqual(conditionForm(stored, true, typeOf), null, stored);
      assert.deepEqual(conditionForm(stored, true, typeOf, true), conditionForm(planned, true, typeOf, true), `${stored} beside ${planned}`);
      assert.equal(differs(stored, planned), false, stored);
    }
    // a session whose standard_conforming_strings is off doubles the backslash
    assert.equal(differs("(s = 'a\\\\b'::text)", "(\"s\" = 'a\\b')", false), false);
    assert.equal(differs("(s = 'a\\\\b'::text)", "(\"s\" = 'a\\b')", true), true);
  });

  it('reads a changed literal, operator, conjunct, column or cast as another condition', () => {
    for (const [stored, planned] of [
      ['(n > 6)', '("n" > 5)'], ['(n >= 5)', '("n" > 5)'], ["(s = ANY (ARRAY['a'::text, 'c'::text]))", "(\"s\" IN ('a', 'b'))"],
      ["((n > 5) AND (s = 'a'::text))", '("n" > 5)'], ['(n > 5)', "((\"n\" > 5) AND (\"s\" = 'a'))"],
      ["((n > 5) OR (s = 'a'::text))", "((\"n\" > 5) AND (\"s\" = 'a'))"], ['(sm > 5)', '("n" > 5)'], ["(s = 'A'::text)", "(\"s\" = 'a')"],
      ['(s IS NOT NULL)', '("s" IS NOT DISTINCT FROM NULL)'], ['(NOT b)', '"b"'], ['((m)::integer > 5)', '("m" > 5)'],
      ["(s ~~ 'a%'::text)", "(\"s\" NOT LIKE 'a%')"], ['(5 > n)', '("n" > 5)'],
      // each form the server rewrites, beside another condition
      ["(TRIM(BOTH FROM s) = 'a'::text)", "(TRIM(\"s\") = 'b')"], ["(TRIM(LEADING FROM s) = 'a'::text)", "(TRIM(\"s\") = 'a')"],
      ["(dt > '2025-01-01'::date)", "(\"dt\" > '2024-01-01')"],
      ["(u = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12'::uuid)", "(\"u\" = 'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11')"],
      ["(ts > '2025-01-01 10:00:00'::timestamp without time zone)", "(\"ts\" > '2024-01-01 10:00:00')"],
      ["(tz > '2024-01-01 11:00:00+01'::timestamp with time zone)", "(\"tz\" > '2024-01-01 10:00:00.000001Z')"],
      ['(b IS NOT TRUE)', '"b"'], ['(b IS NOT TRUE)', '(NOT "b")'], ['(b IS TRUE)', '(b IS NOT FALSE)'], ['(NOT (b IS TRUE))', '(NOT "b")'],
      ['(n > ANY (ARRAY[6, 7]))', '("n" > 5)'], ['(n > ANY (ARRAY[6, 7]))', '("n" > ALL (ARRAY[6, 7]))'], ['(n > ANY (ARRAY[6, 7]))', '("n" >= ANY (ARRAY[6, 7]))'],
    ]) assert.equal(differs(stored, planned), true, `${stored} beside ${planned}`);
    // a key under an expression term shares the reader, but there `b IS TRUE` is false where `b` is NULL: two keys
    assert.equal(differs('(b IS TRUE)', '"b"', true, false), true);
    assert.equal(differs('(b IS NOT TRUE)', '("b" IS DISTINCT FROM true)', true, false), false);
  });

  it('compares nothing it cannot read: a literal in another spelling of its type, an unknown type or function, a list that is no literals', () => {
    for (const [stored, planned] of [
      // a date or a timestamp a session under another DateStyle writes, a date that is no day, a time
      // zone's timestamp with no offset (the session's zone decides it), a uuid in braces
      ["(dt > '01-01-2025'::date)", "(\"dt\" > '2024-01-01')"],
      ["(dt > '2025-01-01'::date)", "(\"dt\" > '2024-02-30')"],
      ["(ts > '01/01/2025 10:00:00'::timestamp without time zone)", "(\"ts\" > '2024-01-01 10:00:00')"],
      ["(tz > '2025-01-01 10:00:00+00'::timestamp with time zone)", "(\"tz\" > '2024-01-01 10:00:00')"],
      ["(u = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12'::uuid)", "(\"u\" = '{A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11}')"],
      // a quantified comparison over no list of literals, a truth test of a literal
      ['(n > ANY (ARRAY[s, 7]))', '("n" > 5)'], ['(n > ANY (ARRAY[NULL::integer, 7]))', '("n" > 5)'],
      ["(jsonb_typeof(j) = 'object'::text)", "(pg_catalog.jsonb_typeof(\"j\") = 'array')"],
      ["(n > 'x'::integer)", "(\"n\" > 'y')"],
      ['(abs(q) > 2)', "(pg_catalog.abs(\"q\") > '3')"],
      ['(n > 5)', '("t"."n" > 5)'],
      ['', '("n" > 5)'],
    ]) {
      assert.ok(conditionForm(stored, true, typeOf) === null || conditionForm(planned, true, typeOf) === null, `${stored} beside ${planned}`);
      assert.equal(differs(stored, planned), false, stored);
    }
  });
});

describe('reading an interval CHECK back', () => {
  const SAFE = '9007199254740991';
  /** The two branches of PostgreSQL's deparse of the interval CHECK (16, 17 and 18 agree). */
  const ABSENT = "(jsonb_typeof((doc #> '{span}'::text[])) IS NULL)";
  const OBJECT = (/** @type {string} */ duration) => "((jsonb_typeof((doc #> '{span}'::text[])) = 'object'::text) "
    + 'AND (gx_span_start IS NOT NULL) AND (gx_span_end IS NOT NULL) AND (gx_span_start = trunc(gx_span_start)) AND (gx_span_end = trunc(gx_span_end)) '
    + `AND ((gx_span_start >= ('-${SAFE}'::bigint)::numeric) AND (gx_span_start <= ('${SAFE}'::bigint)::numeric)) `
    + `AND ((gx_span_end >= ('-${SAFE}'::bigint)::numeric) AND (gx_span_end <= ('${SAFE}'::bigint)::numeric)) AND (gx_span_start < gx_span_end)${duration})`;
  /** The deparse, with the duration clause as given. @param {string} [duration] */
  const deparsed = (duration = '') => `(${ABSENT} OR ${OBJECT(duration)})`;
  /** The text the PostgreSQL dialect writes, which the server deparses as the above. @param {string} [duration] */
  const written = (duration = '') => 'jsonb_typeof(("doc" #> \'{"span"}\')) IS NULL OR (jsonb_typeof(("doc" #> \'{"span"}\')) = \'object\' '
    + 'AND "gx_span_start" IS NOT NULL AND "gx_span_end" IS NOT NULL AND "gx_span_start" = trunc("gx_span_start") AND "gx_span_end" = trunc("gx_span_end") '
    + `AND "gx_span_start" BETWEEN -${SAFE} AND ${SAFE} AND "gx_span_end" BETWEEN -${SAFE} AND ${SAFE} AND "gx_span_start" < "gx_span_end"${duration})`;
  /** The text the SQLite dialect writes, kept verbatim in the CREATE text. @param {string} [duration] */
  const sqlite = (duration = '') => 'json_type("doc", \'$."span"\') IS NULL OR (json_type("doc", \'$."span"\') = \'object\' '
    + 'AND json_type("doc", \'$."span"."start"\') IS \'integer\' AND json_type("doc", \'$."span"."end"\') IS \'integer\' '
    + `AND "gx_span_start" BETWEEN -${SAFE} AND ${SAFE} AND "gx_span_end" BETWEEN -${SAFE} AND ${SAFE} AND "gx_span_start" < "gx_span_end"${duration})`;
  const reading = (maxDuration = null) => ({ column: 'doc', span: [{ name: 'span' }], start: 'gx_span_start', end: 'gx_span_end', maxDuration });
  const postgres = postgresDialect().intervalSpelling(true);
  const sqliteSpelling = sqliteDialect.intervalSpelling();

  it('reads the deparse and the written text as one declaration, with and without a duration', () => {
    assert.deepEqual(readIntervalCheck(deparsed(), postgres), reading());
    assert.deepEqual(readIntervalCheck(written(), postgres), reading());
    assert.deepEqual(readIntervalCheck(deparsed(' AND ((gx_span_end - gx_span_start) <= (28800000)::numeric)'), postgres), reading(28800000));
    assert.deepEqual(readIntervalCheck(written(' AND "gx_span_end" - "gx_span_start" <= 28800000'), postgres), reading(28800000));
    assert.deepEqual(readIntervalCheck(sqlite(), sqliteSpelling), reading());
    assert.deepEqual(readIntervalCheck(sqlite(' AND "gx_span_end" - "gx_span_start" <= 28800000'), sqliteSpelling), reading(28800000));
    // a nested span member, and the conjuncts in another order
    assert.deepEqual(readIntervalCheck(deparsed().replaceAll("'{span}'", "'{booking,span}'"), postgres),
      { ...reading(), span: [{ name: 'booking' }, { name: 'span' }] });
    assert.deepEqual(readIntervalCheck(`(${OBJECT('')} OR ${ABSENT})`, postgres), reading());
  });

  it('reads anything else as nothing: a missing, altered, doubled or foreign conjunct', () => {
    for (const [label, text] of [
      ['a bound left unchecked', deparsed().replace(' AND (gx_span_end IS NOT NULL)', '')],
      ['no whole-number test', deparsed().replace(' AND (gx_span_start = trunc(gx_span_start))', '')],
      ['a closed comparison', deparsed().replace('(gx_span_start < gx_span_end)', '(gx_span_start <= gx_span_end)')],
      ['a narrower range', deparsed().replace(`(gx_span_start <= ('${SAFE}'::bigint)::numeric)`, "(gx_span_start <= ('1'::bigint)::numeric)")],
      ['a bound tested twice', deparsed().replace('(gx_span_end IS NOT NULL)', '(gx_span_start IS NOT NULL)')],
      ['another JSON type', deparsed().replace("'object'::text", "'array'::text")],
      ['two different spans', deparsed().replace("IS NULL) OR ((jsonb_typeof((doc #> '{span}'", "IS NULL) OR ((jsonb_typeof((doc #> '{other}'")],
      ['a foreign conjunct', deparsed().replace('(gx_span_start < gx_span_end)', '(gx_span_start < gx_span_end) AND (gx_span_start > (0)::numeric)')],
      ['a non-integer duration', deparsed(' AND ((gx_span_end - gx_span_start) <= (1.5)::numeric)')],
      ['a duration over the wrong pair', deparsed(' AND ((gx_span_start - gx_span_end) <= (28800000)::numeric)')],
      ['a duration twice', deparsed(' AND ((gx_span_end - gx_span_start) <= (1)::numeric) AND ((gx_span_end - gx_span_start) <= (2)::numeric)')],
      ['no absent branch', OBJECT('')],
      ['a third branch', `(${ABSENT} OR ${OBJECT('')} OR (gx_span_start IS NULL))`],
      ['text', 'CHECK'], ['nothing', ''],
    ]) assert.equal(readIntervalCheck(text, postgres), null, label);
    assert.equal(readIntervalCheck(sqlite().replace("IS 'integer'", "= 'integer'"), sqliteSpelling), null, 'an equality a NULL satisfies');
    assert.equal(readIntervalCheck(deparsed(), sqliteSpelling), null, 'one engine\'s spelling under the other\'s');
  });
});
