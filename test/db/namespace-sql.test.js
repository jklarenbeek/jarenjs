//@ts-check
/**
 * @file The text a namespace runs for a migration step: every schema object
 * the planner's quoted text names moves behind the namespace's prefix, and
 * text whose objects cannot be moved is refused (`JD0021`) rather than run,
 * because it would reach the default namespace's objects of those names: a
 * bare word where an object is named, and text the scanner cannot read.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { physicalSql, logicalSql } from '../../packages/db/src/namespace-sql.js';
import { sql, defineTable } from '@jarenjs/db/relational';
import { draftPostgresTable } from '@jarenjs/db/postgres';

describe('the text a namespace runs', () => {
  it('moves each quoted object name behind the prefix, and leaves columns, qualifiers and clauses alone', () => {
    const cases = [
      ['CREATE TABLE IF NOT EXISTS "items" ("key" TEXT PRIMARY KEY, "doc" BLOB NOT NULL) STRICT',
        'CREATE TABLE IF NOT EXISTS "a__items" ("key" TEXT PRIMARY KEY, "doc" BLOB NOT NULL) STRICT'],
      ['CREATE INDEX "items_by_s" ON "items" ("gx_s")', 'CREATE INDEX "a__items_by_s" ON "a__items" ("gx_s")'],
      ['CREATE TABLE "lines" ("id" INTEGER, "order" INTEGER REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE NO ACTION)',
        'CREATE TABLE "lines" ("id" INTEGER, "order" INTEGER REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE NO ACTION)'
          .replace('"lines"', '"a__lines"').replace('"orders"', '"a__orders"')],
      ['INSERT INTO "items" ("key", "doc") SELECT "key", "doc" FROM "old" ON CONFLICT DO NOTHING',
        'INSERT INTO "a__items" ("key", "doc") SELECT "key", "doc" FROM "a__old" ON CONFLICT DO NOTHING'],
      ['SELECT "name" FROM sqlite_master WHERE "type" = \'table\'', 'SELECT "name" FROM sqlite_master WHERE "type" = \'table\''],
      ['SELECT "j"."value" FROM "items", json_each("items"."doc") AS "j"', 'SELECT "j"."value" FROM "a__items", json_each("items"."doc") AS "j"'],
    ];
    for (const [logical, physical] of cases) {
      assert.equal(physicalSql('a', logical), physical, logical);
      assert.equal(logicalSql('a', physical), logical, physical);
      assert.equal(physicalSql(undefined, logical), logical);
    }
  });

  it('moves a relation PostgreSQL reads from text behind the prefix, and leaves every other string alone', () => {
    const cases = [
      ['SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence(\'"Post__rebuild"\', \'rid\'), 1, false)',
        'SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence(\'"a__Post__rebuild"\', \'rid\'), 1, false)'],
      ['SELECT 1 WHERE pg_catalog.to_regclass(\'"it\'\'s"\') IS NOT NULL', 'SELECT 1 WHERE pg_catalog.to_regclass(\'"a__it\'\'s"\') IS NOT NULL'],
      ['SELECT \'"items"\'::regclass', 'SELECT \'"a__items"\'::regclass'],
      ['SELECT \'"items"\'::pg_catalog.regclass', 'SELECT \'"a__items"\'::pg_catalog.regclass'],
      ['UPDATE "items" SET "doc" = \'"items"\'', 'UPDATE "a__items" SET "doc" = \'"items"\''],
      // the engine's own tables keep their names, as they do quoted
      ['SELECT pg_catalog.pg_get_serial_sequence(\'"_jaren_jobs"\', \'seq\')', 'SELECT pg_catalog.pg_get_serial_sequence(\'"_jaren_jobs"\', \'seq\')'],
    ];
    for (const [logical, physical] of cases) assert.equal(physicalSql('a', logical), physical, logical);
    // a relation spelled bare in text would reach the default namespace's
    for (const sql of ["SELECT pg_catalog.to_regclass('items')", "SELECT 'items'::regclass"])
      assert.throws(() => physicalSql('a', sql), (/** @type {any} */ error) => error.code === 'JD0021' && /as text/.test(error.message), sql);
  });

  it('moves a schema-qualified object behind the prefix, the schema and a qualified column kept', () => {
    const cases = [
      ['DROP TRIGGER "t1" ON "s"."User"', 'DROP TRIGGER "a__t1" ON "s"."a__User"'],
      ['CREATE TRIGGER "t1" AFTER INSERT ON "s"."User" FOR EACH ROW EXECUTE FUNCTION "s"."f1"()',
        'CREATE TRIGGER "a__t1" AFTER INSERT ON "s"."a__User" FOR EACH ROW EXECUTE FUNCTION "s"."a__f1"()'],
      ['CREATE FUNCTION "s"."f1"() RETURNS trigger LANGUAGE plpgsql AS $j$ BEGIN PERFORM 1 FROM "s"."User" AS "r" WHERE "r"."id" = NEW."id"; END; $j$',
        'CREATE FUNCTION "s"."a__f1"() RETURNS trigger LANGUAGE plpgsql AS $j$ BEGIN PERFORM 1 FROM "s"."a__User" AS "r" WHERE "r"."id" = NEW."id"; END; $j$'],
      ['SELECT 1 FROM "a" JOIN "b" ON "a"."id" = "b"."id"', 'SELECT 1 FROM "a__a" JOIN "a__b" ON "a"."id" = "b"."id"'],
    ];
    for (const [logical, physical] of cases) assert.equal(physicalSql('a', logical), physical, logical);
  });

  it('reads no relation after the FROM of a comparison or of a call that takes one, as a PostgreSQL draft spells them', () => {
    const cases = [
      // the check a draft spells for SQLite's `IS NULL`, and its foreign key's action
      ['CREATE TABLE "p" ("q" double precision CHECK ((("q" IS NOT DISTINCT FROM NULL) OR ("q" >= 0))))',
        'CREATE TABLE "a__p" ("q" double precision CHECK ((("q" IS NOT DISTINCT FROM NULL) OR ("q" >= 0))))'],
      ['ALTER TABLE "p" ADD CONSTRAINT "p_s_fkey" FOREIGN KEY ("s") REFERENCES "s" ("id") ON DELETE SET NULL ON UPDATE SET DEFAULT',
        'ALTER TABLE "a__p" ADD CONSTRAINT "p_s_fkey" FOREIGN KEY ("s") REFERENCES "a__s" ("id") ON DELETE SET NULL ON UPDATE SET DEFAULT'],
      // a column after such a FROM is a column, never a table
      ['CREATE TABLE "x" ("a" text, "b" text, CHECK ("a" IS DISTINCT FROM "b"))', 'CREATE TABLE "a__x" ("a" text, "b" text, CHECK ("a" IS DISTINCT FROM "b"))'],
      ['CREATE TABLE "x" ("d" timestamptz CHECK (EXTRACT(YEAR FROM "d") > 2000))', 'CREATE TABLE "a__x" ("d" timestamptz CHECK (EXTRACT(YEAR FROM "d") > 2000))'],
      ['CREATE TABLE "x" ("s" text CHECK (SUBSTRING("s" FROM 1 FOR 2) <> \'\' AND TRIM(BOTH \' \' FROM "s") <> \'\' AND OVERLAY("s" PLACING \'z\' FROM 1) <> \'\'))',
        'CREATE TABLE "a__x" ("s" text CHECK (SUBSTRING("s" FROM 1 FOR 2) <> \'\' AND TRIM(BOTH \' \' FROM "s") <> \'\' AND OVERLAY("s" PLACING \'z\' FROM 1) <> \'\'))'],
      // a query inside such a call, or beside such a comparison, still reads its relations
      ['SELECT 1 FROM "t" WHERE "t"."a" IS DISTINCT FROM (SELECT "b" FROM "u") AND TRIM((SELECT "c" FROM "v")) <> \'\'',
        'SELECT 1 FROM "a__t" WHERE "t"."a" IS DISTINCT FROM (SELECT "b" FROM "a__u") AND TRIM((SELECT "c" FROM "a__v")) <> \'\''],
    ];
    for (const [logical, physical] of cases) {
      assert.equal(physicalSql('a', logical), physical, logical);
      assert.equal(logicalSql('a', physical), logical, physical);
    }
    // a draft's own text runs in a namespace as it is drafted
    const draft = draftPostgresTable(defineTable({ name: 'prices', primaryKey: ['id'], columns: [{ name: 'id', type: 'TEXT' },
      { name: 'qty', type: 'REAL', check: sql.binary('OR', sql.binary('IS', sql.column('qty'), null), sql.binary('>=', sql.column('qty'), 0)) },
      { name: 'sup', type: 'TEXT', references: { table: 'suppliers', columns: ['id'], onDelete: 'set null' } }] }));
    for (const statement of [...draft.statements, ...draft.foreignKeys]) {
      assert.equal(physicalSql('a', statement), statement.replace('"prices"', '"a__prices"').replace('"suppliers"', '"a__suppliers"'), statement);
    }
  });

  it('refuses a bare word where an object is named, and text it cannot read: both would reach the default namespace', () => {
    for (const sql of ['CREATE INDEX "by_s" ON items ("s")', 'DROP TABLE items', 'UPDATE items SET "a" = 1', 'DELETE FROM items',
      'INSERT INTO items VALUES (1)', 'SELECT 1 FROM items JOIN "b" ON 1'])
      assert.throws(() => physicalSql('a', sql), (/** @type {any} */ error) => error.code === 'JD0021' && /without quotes/.test(error.message), sql);
    assert.throws(() => physicalSql('a', 'SELECT \'unterminated'), { code: 'JD0021', message: /cannot be read/ });
    // the default namespace runs its text as it is
    assert.equal(physicalSql(undefined, 'DROP TABLE items'), 'DROP TABLE items');
  });
});
