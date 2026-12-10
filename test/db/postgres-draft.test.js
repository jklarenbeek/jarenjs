//@ts-check
/**
 * @file A table definition's PostgreSQL draft. The definition `planTable`
 * writes for SQLite is drafted as PostgreSQL DDL with the types a column
 * layout's codecs verify: PostgreSQL creates every draft, a layout over the
 * drafted tables opens on it, and the drafted keys, checks, defaults, foreign
 * keys and indexes refuse and fill as SQLite's do. What PostgreSQL cannot hold
 * as SQLite does is left out and named, and the draft says it is incomplete.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { sql, defineTable } from '@jarenjs/db/relational';
import { draftPostgresTable } from '@jarenjs/db/postgres';
import { postgresEngine, column } from './invariant-oracle.js';

const skip = !process.env.JAREN_PG_URL && 'JAREN_PG_URL is not set';
const c = sql.column;
const SUPPLIERS = defineTable({ name: 'suppliers', primaryKey: ['id'], columns: [
  { name: 'id', type: 'INTEGER', nullable: false, identity: 'autoincrement' },
  { name: 'code', type: 'TEXT', nullable: false, check: sql.binary('<>', c('code'), '') },
  { name: 'name', type: 'TEXT', nullable: false },
  { name: 'rating', type: 'REAL', default: 0, check: sql.binary('>=', c('rating'), 0) },
  { name: 'profile', type: 'TEXT', nullable: false, default: '{}' },
  { name: 'logo', type: 'BLOB' },
], constraints: [{ kind: 'unique', name: 'suppliers_code', columns: ['code'] }],
indexes: [
  { name: 'suppliers_name_folded', unique: true, terms: [{ by: sql.foldCase(c('name')) }] },
  { name: 'suppliers_rated', terms: [{ by: c('rating'), direction: 'desc' }], where: sql.binary('>', c('rating'), 0) },
] });
const LINES = defineTable({ name: 'lines', primaryKey: ['supplier_id', 'n'], columns: [
  { name: 'supplier_id', type: 'INTEGER', nullable: false, references: { table: 'suppliers', columns: ['id'], onDelete: 'cascade' } },
  { name: 'n', type: 'INTEGER', nullable: false },
  { name: 'qty', type: 'NUMERIC', nullable: false, default: 1 },
] });

describe('a PostgreSQL draft of a table definition', () => {
  it('names what it leaves out, and what differs from SQLite', () => {
    const draft = draftPostgresTable(defineTable({ name: 't', primaryKey: ['id'], columns: [
      { name: 'id', type: 'INTEGER' }, { name: 'tag', type: 'TEXT', collation: 'NOCASE' }, { name: 'any', type: 'ANY' },
      { name: 'stamp', type: 'TEXT', default: sql.call('datetime', ['now']) }, { name: 'flag', type: 'INTEGER', default: 0 },
    ], indexes: [{ name: 't_tag', unique: true, terms: [{ by: sql.collate(c('tag'), 'NOCASE') }] }],
    triggers: [{ name: 't_guard', timing: 'before', event: 'delete', steps: [{ raise: { action: 'abort', message: 'kept' } }] }] }),
    { codecs: { flag: 'boolean' } });
    assert.equal(draft.complete, false);
    assert.deepEqual(draft.review.map(({ at, kind }) => [at, kind]), [
      ['column id', 'note'], ['column id', 'note'], ['column tag collation', 'omitted'], ['column any', 'omitted'],
      ['column stamp default', 'omitted'], ['column flag', 'note'], ['index t_tag', 'omitted'], ['trigger t_guard', 'omitted']]);
    assert.match(draft.review[2].reason, /no NOCASE collation.*sql\.foldCase/);
    assert.match(draft.review[6].reason, /sql\.foldCase/);
    assert.match(draft.review[7].reason, /sqliteTriggers.*planInvariants/);
    assert.equal(draft.statements.length, 1);
    assert.equal(draft.statements[0], 'CREATE TABLE "t" (\n  "id" bigint,\n  "tag" text,\n  "stamp" text COLLATE "C",\n  "flag" boolean DEFAULT (0),\n  PRIMARY KEY ("id")\n)');
    // two foreign keys over one column, each named as PostgreSQL would name the first
    assert.deepEqual(draftPostgresTable(defineTable({ name: 'u', columns: [
      { name: 'a', type: 'INTEGER', references: { table: 'p', columns: ['id'] } }],
    constraints: [{ kind: 'foreignKey', columns: ['a'], table: 'q', references: ['id'] }] })).foreignKeys, [
      'ALTER TABLE "u" ADD CONSTRAINT "u_a_fkey" FOREIGN KEY ("a") REFERENCES "p" ("id")',
      'ALTER TABLE "u" ADD CONSTRAINT "u_a_fkey1" FOREIGN KEY ("a") REFERENCES "q" ("id")']);
    // a B-tree key over a column of any length is named: PostgreSQL refuses a long entry only when it is written
    const keyed = (/** @type {any} */ found) => found.review.filter((/** @type {any} */ entry) => /B-tree/.test(entry.reason))
      .map((/** @type {any} */ entry) => [entry.at, entry.kind, /'(\w+)'/.exec(entry.reason)?.[1]]);
    assert.deepEqual(keyed(draftPostgresTable(SUPPLIERS, { codecs: { profile: 'json' } })),
      [['constraint suppliers_code', 'note', 'code'], ['index suppliers_name_folded', 'note', 'name']]);
    assert.deepEqual(keyed(draftPostgresTable(defineTable({ name: 'k', primaryKey: ['k'], columns: [
      { name: 'k', type: 'TEXT', nullable: false }, { name: 'b', type: 'BLOB' }, { name: 'j', type: 'TEXT' }, { name: 'n', type: 'INTEGER' }],
    indexes: [{ name: 'k_b', terms: [{ by: c('b') }, { by: c('n') }] }, { name: 'k_n', terms: [{ by: c('n') }] }, { name: 'k_j', terms: [{ by: c('j') }] }] }),
    { codecs: { j: 'json' } })), [['primary key', 'note', 'k'], ['index k_b', 'note', 'b'], ['index k_j', 'note', 'j']]);
    assert.throws(() => draftPostgresTable(SUPPLIERS, { codecs: { nope: 'text' } }), { code: 'JD0005' });
    assert.throws(() => draftPostgresTable(SUPPLIERS, { codecs: { code: 'varchar' } }), { code: 'JD0005' });
  });

  it('drafts tables PostgreSQL creates, a layout over them opens on, and whose rules hold as on SQLite', { skip }, async () => {
    const drafts = [draftPostgresTable(SUPPLIERS, { codecs: { profile: 'json' } }), draftPostgresTable(LINES)];
    for (const draft of drafts) assert.deepEqual([draft.complete, draft.review.filter((entry) => entry.kind === 'omitted')], [true, []]);
    assert.deepEqual(drafts[1].foreignKeys, ['ALTER TABLE "lines" ADD CONSTRAINT "lines_supplier_id_fkey" FOREIGN KEY ("supplier_id") '
      + 'REFERENCES "suppliers" ("id") ON DELETE CASCADE']);
    // every table first, then the foreign keys between them
    const fixture = await postgresEngine().fixture({ postgres: [...drafts.flatMap((draft) => draft.statements), ...drafts.flatMap((draft) => draft.foreignKeys)].join(';\n') });
    try {
      const model = { $model: '0.1', entities: {
        suppliers: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true, default: 'auto' } },
          code: { type: 'string' }, name: { type: 'string' }, rating: { type: ['number', 'null'] }, profile: { type: 'object' },
          logo: { type: ['string', 'null'] } } },
        physical: { table: 'suppliers', columns: { id: column('id'), code: column('code', 'text'), name: column('name', 'text'),
          rating: { ...column('rating', 'number', 'null'), default: 'database' }, profile: { ...column('profile', 'json'), default: 'database' },
          logo: column('logo', 'blob-hex', 'null') },
        indexes: [{ name: 'suppliers_name_folded', unique: true, terms: [{ by: sql.foldCase(c('name')) }] },
          { name: 'suppliers_rated', terms: [{ by: c('rating'), direction: 'desc' }], where: sql.binary('>', c('rating'), 0) }] } },
        lines: { schema: { type: 'object', properties: { supplier_id: { type: 'integer', 'x-entity': { key: true } },
          n: { type: 'integer', 'x-entity': { key: true } } } },
        physical: { table: 'lines', keys: ['supplier_id', 'n'], columns: { supplier_id: column('supplier_id'), n: column('n') } } },
      } };
      const store = await openStore(model, { driver: fixture.target.driver });
      try {
        const supplier = await store.entity('suppliers').create({ code: 'A1', name: 'Acme', profile: { tier: 2 } });
        assert.equal(typeof supplier.id, 'number');
        await store.entity('lines').create({ supplier_id: supplier.id, n: 1 });
        // the drafted rules refuse as SQLite's do: a folded duplicate, a check, an unknown parent
        await assert.rejects(store.entity('suppliers').create({ code: 'A2', name: 'ACME', profile: {} }));
        await assert.rejects(store.entity('suppliers').create({ code: '', name: 'Other', profile: {} }));
        await assert.rejects(store.entity('lines').create({ supplier_id: supplier.id + 99, n: 1 }));
        const [row] = await fixture.all('SELECT rating, qty FROM suppliers, lines');
        assert.deepEqual([Number(row.rating), Number(row.qty)], [0, 1]);
        await store.entity('suppliers').delete(supplier.id);
        assert.deepEqual(await fixture.all('SELECT count(*)::int AS n FROM lines'), [{ n: 0 }]);
        // what the note names: a code of a few kilobytes is refused at its first write, by the unique key's B-tree
        await assert.rejects(fixture.all("INSERT INTO suppliers (code, name) SELECT string_agg(md5(g::text), ''), 'long' FROM generate_series(1, 200) g"),
          /index row size/);
      }
      finally { await store.close(); }
    }
    finally { await fixture.dispose(); }
  });
});
