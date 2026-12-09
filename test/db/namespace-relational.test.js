//@ts-check
/**
 * @file The relational engine of a Store opened in a namespace (MODEL-FORMAT
 * §5.3): a document names its tables by their own names, and every table it
 * names — a `from`, a join, a subquery's, an insert, update or delete target
 * — is the namespace's, stored behind its prefix; a column the document
 * qualifies by the table still names it, and the default namespace's table of
 * the same name is never read or written. A write a unique or primary-key
 * constraint refuses names the table as the document named it, and the
 * constraint's columns, on both engines.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, sql } from '@jarenjs/db';
import { sqliteEngine, postgresEngine } from './invariant-oracle.js';

const url = process.env.JAREN_PG_URL;
const ENGINES = /** @type {const} */ ([['sqlite', sqliteEngine, false], ['postgres', postgresEngine, !url && 'JAREN_PG_URL is not set']]);
const column = (/** @type {string} */ name, /** @type {string} */ codec) => ({ name, codec, null: 'reject' });
const MODEL = { $model: '0.1', entities: { Product: {
  schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } },
  physical: { table: 'products', columns: { id: column('id', 'integer'), name: column('name', 'text') } } } } };
/** The namespace's two tables and the default namespace's `products`, which holds one row of its own. */
const TABLES = {
  sqlite: 'CREATE TABLE shop__products(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE); '
    + 'CREATE TABLE shop__variants(id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL, sku TEXT, UNIQUE (product_id, sku)); '
    + "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO products VALUES (9, 'the default namespace''s');",
  postgres: 'CREATE TABLE shop__products(id integer PRIMARY KEY, name text NOT NULL UNIQUE); '
    + 'CREATE TABLE shop__variants(id integer PRIMARY KEY, product_id integer NOT NULL, sku text, UNIQUE (product_id, sku)); '
    + "CREATE TABLE products(id integer PRIMARY KEY, name text); INSERT INTO products VALUES (9, 'the default namespace''s');",
};
const eq = (/** @type {any} */ left, /** @type {any} */ right) => sql.binary('=', left, right);
const plain = (/** @type {any[]} */ rows) => rows.map((row) => ({ ...row }));

describe('the relational engine of a store in a namespace', () => {
  for (const [name, engine, skip] of ENGINES) {
    it(`on ${name}: names the namespace's tables by their own names, in every place a document names one`, { skip }, async () => {
      const fixture = await engine().fixture(TABLES);
      try {
        const store = await openStore(MODEL, { driver: fixture.target.driver, namespace: 'shop' });
        try {
          const relational = store.relational;
          await relational.execute({ op: 'insert', table: 'products', values: { id: 1, name: sql.value('chair') } });
          await relational.execute({ op: 'insert', table: 'products', values: { id: 2, name: sql.value('desk') } });
          await relational.execute({ op: 'insert', table: 'variants', values: { id: 1, product_id: 1, sku: sql.value('A') } });
          // a join, a column qualified by the table it names, and a subquery's table
          assert.deepEqual(plain(await relational.all({
            from: { table: 'variants', as: 'v' },
            joins: [{ source: { table: 'products' }, on: eq(sql.column('product_id', 'v'), sql.column('id', 'products')) }],
            columns: { sku: sql.column('sku', 'v'), name: sql.column('name', 'products') } })), [{ sku: 'A', name: 'chair' }]);
          assert.deepEqual(plain(await relational.all({ from: 'products', columns: { id: sql.column('id') },
            where: sql.in(sql.column('id'), { from: 'variants', columns: { id: sql.column('product_id') } }) })), [{ id: 1 }]);
          await relational.execute({ op: 'update', table: 'products', set: { name: sql.value('stool') }, where: eq(sql.column('id', 'products'), 1) });
          await relational.execute({ op: 'delete', table: 'products', where: eq(sql.column('id'), 2) });
          assert.deepEqual(plain(await relational.all({ from: 'products', columns: '*', orderBy: [{ by: sql.column('id') }] })), [{ id: 1, name: 'stool' }]);
          // the entity path reads the same table
          assert.deepEqual(await store.entity('Product').get(1), { id: 1, name: 'stool' });
          // a unique refusal names the table and columns as the document named them
          await assert.rejects(relational.execute({ op: 'insert', table: 'products', values: { id: 3, name: sql.value('stool') } }),
            (/** @type {any} */ error) => error.unique === true && error.table === 'products' && JSON.stringify(error.columns) === '["name"]');
          await assert.rejects(relational.execute({ op: 'insert', table: 'variants', values: { id: 2, product_id: 1, sku: sql.value('A') } }),
            (/** @type {any} */ error) => error.unique === true && error.table === 'variants' && JSON.stringify(error.columns) === '["product_id","sku"]');
          await assert.rejects(relational.execute({ op: 'insert', table: 'products', values: { id: 1, name: sql.value('other') } }),
            (/** @type {any} */ error) => error.unique === true && error.table === 'products' && JSON.stringify(error.columns) === '["id"]');
        }
        finally { await store.close(); }
        assert.deepEqual(plain(await fixture.all('SELECT id, name FROM products')), [{ id: 9, name: 'the default namespace\'s' }]);
      }
      finally { await fixture.dispose(); }
    });
  }
});
