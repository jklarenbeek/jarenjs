//@ts-check
/**
 * @file A store namespace's PostgreSQL catalog read under its logical names
 * refuses a read that is not the namespace's alone: text that still names
 * something behind the namespace's prefix after every name of its own
 * objects is renamed, which no object of the namespace holds.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { postgresDialect } from '@jarenjs/db/postgres';
import { postgresNamespaceCatalog } from '../../packages/db/src/dialects/postgres-namespace-catalog.js';

const table = { type: 'table', name: 'a__t', owner: 'a__t', schema: 's', sql: null, metadata: {} };
const index = (/** @type {string} */ sql) => ({ type: 'index', name: 'a__t_i', owner: 'a__t', schema: 's', sql, metadata: {} });

describe('a store namespace\'s PostgreSQL catalog under its logical names', () => {
  it('reads its own objects under their logical names', () => {
    const { objects, misnamed } = postgresNamespaceCatalog(postgresDialect(), 'a', [table, index('CREATE INDEX a__t_i ON a__t USING btree (k)')]);
    assert.deepEqual([objects.map((o) => [o.type, o.name, o.owner, o.sql]), misnamed],
      [[['table', 't', 't', null], ['index', 't_i', 't', 'CREATE INDEX t_i ON t USING btree (k)']], []]);
  });

  it('refuses text that names something behind the prefix no object of the namespace holds', () => {
    assert.throws(() => postgresNamespaceCatalog(postgresDialect(), 'a', [table, index('CREATE INDEX a__t_i ON a__t USING btree (a__gone)')]),
      (/** @type {any} */ error) => error.code === 'JD0021'
        && /cannot be read under its logical names: index:a__t_i of 't' names 'a__gone', which namespace 'a' holds no object of/.test(error.message));
  });
});
