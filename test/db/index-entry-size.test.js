//@ts-check
/**
 * @file A value longer than a PostgreSQL index entry holds. SQLite indexes a
 * value of any length, so a long string under an indexed member is written
 * there; PostgreSQL refuses a B-tree entry past about a third of a page and
 * any index row past 8191 bytes. An index the store creates there keys a
 * prefix of a string the model does not bound, so it is written too; a
 * member the model bounds is keyed whole, and a value that breaks its bound
 * (a store that validates nothing takes one) is refused: `JD2005` naming the
 * collection, and for a B-tree entry the index and the member it keys, on
 * a collection's declared index and on an entity's indexed column alike.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';

/** @param {any} text - the schema of each string */
const modelOf = (text) => ({ $model: '0.1',
  collections: { notes: { schema: { type: 'object', properties: { title: text } }, identity: 'uuid',
    indexes: [{ name: 'byTitle', path: '$.title' }] } },
  entities: { Person: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } },
    bio: { ...text, 'x-entity': { index: true } }, motto: text } },
  indexes: [{ name: 'byMotto', path: ['$.motto', '$.id'] }] } } });
const MODEL = modelOf({ type: 'string' }), BOUNDED = modelOf({ type: 'string', maxLength: 100 });
/** Random hex, which no compression shortens: 3000 characters pass a B-tree entry, 9000 any index row. @param {number} length */
const text = (length) => randomBytes(length / 2).toString('hex');

/**
 * Write a long value under each index.
 * @param {any} store @param {number} length
 * @returns {Promise<[any, any]>} what each write settled to: its result or its error
 */
const writeLong = (store, length) => Promise.all([
  store.collection('notes').insert({ title: text(length) }).catch((/** @type {any} */ error) => error),
  store.entity('Person').create({ id: length, bio: text(length) }).catch((/** @type {any} */ error) => error),
]);

describe('a value longer than a PostgreSQL index entry holds', () => {
  it('is written on SQLite, which indexes a value of any length', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver(':memory:') });
    try {
      for (const length of [3000, 9000]) {
        const [note, person] = await writeLong(store, length);
        assert.ok(!(note instanceof Error) && !(person instanceof Error), String(note?.message ?? person?.message));
      }
    } finally { await store.close(); }
  });

  const url = process.env.JAREN_PG_URL;
  it('is written on PostgreSQL under an index over a string the model does not bound', { skip: !url && 'JAREN_PG_URL is not set' }, async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    const schema = `jaren_entry_size_long_${process.pid}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    /** @type {any} */
    let store;
    try {
      store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
      for (const length of [3000, 9000]) {
        const [note, person] = await writeLong(store, length);
        assert.ok(!(note instanceof Error) && !(person instanceof Error), String(note?.message ?? person?.message));
      }
      await store.entity('Person').create({ id: 2, motto: text(9000) });
    } finally {
      await store?.close();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  });

  it('is refused on PostgreSQL past a bound, naming the collection, and for a B-tree entry the index and its member', { skip: !url && 'JAREN_PG_URL is not set' }, async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url, max: 2 });
    const schema = `jaren_entry_size_${process.pid}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    /** @type {any} */
    let store;
    try {
      store = await openStore(BOUNDED, { driver: postgresDriver(pool, { schema }) });
      const refused = (/** @type {any} */ error, /** @type {RegExp} */ reason) => {
        assert.ok(error instanceof Error, 'the write was refused');
        assert.equal(error.code, 'JD2005');
        assert.equal(error.retryable, false);
        assert.match(error.message, reason);
      };
      const [note, person] = await writeLong(store, 3000);
      refused(note, /^JD2005: the value is longer than an entry of index 'byTitle' over '\$\.title' of 'notes' holds on PostgreSQL \(at most \d+ bytes\), where SQLite indexes a value of any length: bound the indexed member's length, or leave it unindexed: /);
      refused(person, /^JD2005: the value is longer than an entry of the index over 'bio' of 'Person' holds on PostgreSQL /);
      // an entity's declared index, by its name and the members it keys
      refused(await store.entity('Person').create({ id: 2, motto: text(3000) }).catch((/** @type {any} */ error) => error),
        /^JD2005: the value is longer than an entry of index 'byMotto' over 'motto', 'id' of 'Person' holds on PostgreSQL /);
      // past any index row's limit the server names no index
      const [longNote, longPerson] = await writeLong(store, 9000);
      refused(longNote, /^JD2005: the value is longer than an index entry of 'notes' holds on PostgreSQL \(at most \d+ bytes\)/);
      refused(longPerson, /^JD2005: the value is longer than an index entry of 'Person' holds on PostgreSQL /);
      // nothing was written, and a value an entry holds still is
      assert.deepEqual(await store.collection('notes').all(), []);
      await store.entity('Person').create({ id: 1, bio: text(2000) });
    } finally {
      await store?.close();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  });
});
