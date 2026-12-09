//@ts-check
/**
 * A unique layout index that folds case on PostgreSQL. The server deparses
 * an index key without its collation, and has no `NOCASE`: a unique index
 * declared over a column under `NOCASE` would verify against one that tells
 * `Ab` and `aB` apart, so the open refuses it (`JD0002`) and names
 * `sql.foldCase`, whose key the server holds and reads back.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from '@jarenjs/db/relational';
import { postgresEngine, openRefusal, column } from './invariant-oracle.js';

const skip = !process.env.JAREN_PG_URL && 'JAREN_PG_URL is not set';
const TABLE = 'CREATE TABLE t(id integer PRIMARY KEY, s text)';
/** A layout over `t` declaring one index keyed by `by`. @param {any} by @param {boolean} unique */
const layout = (by, unique) => ({ $model: '0.1', entities: { T: {
  schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, s: { type: ['string', 'null'] } } },
  physical: { table: 't', columns: { id: column('id'), s: column('s', 'text', 'null') },
    indexes: [{ name: 't_fold', unique, terms: [{ by }] }] } } } });

describe('a unique layout index that folds case on PostgreSQL', { skip }, () => {
  it('opens over sql.foldCase and refuses NOCASE over a value it does not fold', async () => {
    const fixture = await postgresEngine().fixture({ postgres: TABLE });
    try {
      /** @param {string} key @param {any} by @param {boolean} [unique] */
      const reopen = async (key, by, unique = true) => {
        await fixture.exec(`DROP INDEX IF EXISTS t_fold; CREATE ${unique ? 'UNIQUE ' : ''}INDEX t_fold ON t(${key})`);
        return openRefusal(layout(by, unique), { driver: fixture.target.driver });
      };
      const s = sql.column('s');
      assert.equal(await reopen('lower(s COLLATE "C")', sql.foldCase(s)), null);
      assert.equal(await reopen('lower(s COLLATE "C")', sql.collate(sql.foldCase(s), 'NOCASE')), null);
      // a value already folded keeps its collation out of the comparison, as before
      assert.equal(await reopen('lower(s)', sql.collate(sql.call('lower', [s]), 'NOCASE')), null);
      // an index that only orders: nothing it holds apart is declared equal
      assert.equal(await reopen('s', sql.collate(s, 'NOCASE'), false), null);
      for (const [key, by] of /** @type {[string, any][]} */ ([['s', sql.collate(s, 'NOCASE')], ['s', sql.collate(s, 'RTRIM')],
        ['lower(s)', sql.collate(sql.call('upper', [s]), 'RTRIM')]])) {
        const error = await reopen(key, by);
        assert.equal(error?.code, 'JD0002', `${key}: ${error?.message}`);
        assert.match(error.message, /has no collation of.*sql\.foldCase/s);
      }
    }
    finally { await fixture.dispose(); }
  });
});
