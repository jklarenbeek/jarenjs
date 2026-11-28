//@ts-check
/**
 * @file The array provider's `arrange` and `arrangementSpec`'s store spelling answer one table
 * state alike: the same rows, sorted and filtered by the same state ending with the key, come
 * back in the same order from the resident array and from a store-backed range provider (SQLite).
 * Without the key last, ties differ: the array keeps source order, the store its own (by key here).
 * The ids run against insertion order, so neither rule can pass for the other.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createArrayRangeProvider, arrangementSpec } from '@jarenjs/core/range';
import { open, createDbRangeProvider } from '@jarenjs/linq/db';
import { nodeDriver } from '@jarenjs/db/node';

const names = ['ada', 'Ada', 'bob', 'Bob', 'zoë', 'émile', '\u{1F600}smile', 'private', 'ada', 'Zed', 'amsterdam', 'b'];
const cities = ['Amsterdam', 'amsterdam', 'Rotterdam', 'Delft', undefined, 'Den Haag', 'Utrecht', undefined, 'Amstelveen', 'delft'];
const rows = Array.from({ length: 40 }, (_, i) => ({ id: `r${String(39 - i).padStart(2, '0')}`, name: names[i % names.length],
  ...(cities[i % cities.length] === undefined ? {} : { city: cities[i % cities.length] }), ...(i % 7 === 3 ? {} : { score: (i * 37) % 11 }) }));
const states = [
  { sort: [{ field: 'name', direction: 'ascending' }] },
  { sort: [{ field: 'name', direction: 'descending' }] },
  { sort: [{ field: 'score', direction: 'ascending' }] },
  { sort: [{ field: 'score', direction: 'descending' }] },
  { sort: [{ field: 'city', direction: 'ascending' }, { field: 'score', direction: 'descending' }] },
  { sort: [{ field: 'city', direction: 'descending' }, { field: 'name', direction: 'ascending' }] },
  { filters: [{ field: 'city', value: 'dam' }] },
  { filters: [{ field: 'city', value: 'Am' }, { field: 'name', value: 'a' }], sort: [{ field: 'score', direction: 'ascending' }] },
  { filters: [{ field: 'name', value: '\u{1F600}' }] },
  { filters: [{ field: 'city', value: 'nowhere' }], sort: [{ field: 'name', direction: 'ascending' }] },
];
const request = (provider, end) => ({ generation: 1, requestId: 'all', query: provider.query, snapshot: provider.snapshot,
  range: { start: 0, end }, credits: { pages: 1, rows: end, bytes: 1 << 20, work: 1000 } });

describe('a table state answers alike from the array provider and a store', () => {
  it('orders and filters 40 rows identically for every state', async () => {
    const client = await open({ $model: '0.1', entities: { Row: { schema: { type: 'object', properties: {
      id: { type: 'string', 'x-entity': { key: true } }, name: { type: 'string' }, city: { type: 'string' }, score: { type: 'integer' } } } } } },
    { driver: nodeDriver(), capture: true });
    try {
      for (const row of rows) await client.entities.Row.create(row);
      const array = createArrayRangeProvider(rows);
      for (const given of states) {
        const state = { ...given, sort: [...(given.sort ?? []), { field: 'id', direction: 'ascending' }] };
        const db = await createDbRangeProvider(client.store, 'Row', arrangementSpec(state), { keys: ['id'], resident: true, maxRows: 100 });
        try {
          const stored = await db.request(request(db, 40));
          array.arrange(state);
          const resident = await array.request(request(array, 40));
          assert.equal(stored.state, 'ready', JSON.stringify(state)); assert.equal(resident.state, 'ready');
          assert.deepEqual(resident.keys, stored.keys, JSON.stringify(state));
          assert.deepEqual(resident.total, stored.total);
        } finally { await db.dispose(); }
      }
      const tie = { sort: [{ field: 'name', direction: 'ascending' }] };
      const db = await createDbRangeProvider(client.store, 'Row', arrangementSpec(tie), { keys: ['id'], resident: true, maxRows: 100 });
      array.arrange(tie);
      const [stored, resident] = [await db.request(request(db, 40)), await array.request(request(array, 40))];
      assert.deepEqual([stored.keys.slice(0, 3), resident.keys.slice(0, 3)], [['r02', 'r14', 'r26'], ['r38', 'r26', 'r14']]);
      await db.dispose(); await array.dispose();
    } finally { await client.close(); }
  });
});
