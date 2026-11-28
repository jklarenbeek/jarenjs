//@ts-check
/**
 * @file `collection.list(document, options)` answers the document's result
 * items ALWAYS as an array — every item its cursor yields, in order — where
 * `execute` answers a sequence: `undefined` for none, the bare item for one,
 * and for one array-valued item exactly what several items give. It takes
 * `execute`'s options, is gated as `all()` is, and has a synchronous twin.
 * PostgreSQL runs on a live server (`JAREN_PG_URL`; skipped without it).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { ENGINES, skipFor, withStore } from './store-core-engines.js';

const MODEL = { $model: '0.1', collections: { r: { key: '/id', indexes: [{ name: 'by_t', path: '$.t' }],
  schema: { type: 'object', properties: { id: { type: 'string' }, t: { type: 'string' }, n: { type: 'integer' }, tags: { type: 'array' } } } } } };
const DOCS = [{ id: 'a', t: 'x', n: 2, tags: ['p', 'q'] }, { id: 'b', t: 'y', n: 1, tags: [] }, { id: 'c', t: 'x', n: 3, tags: ['p'] }];
/** The ids of the documents whose `t` is `t`, by `n` descending. @param {string} t */
const idsOf = (t) => ({ $for: { it: '$[*]' }, $where: { $eq: ['$it.t', t] }, $orderby: [{ $key: '$it.n', $dir: 'desc' }], $return: '$it.id' });
const TAGS_OF_A = { $for: { it: '$[*]' }, $where: { $eq: ['$it.id', 'a'] }, $return: '$it.tags' };

for (const engine of ENGINES) {
  describe(`collection.list on ${engine}`, () => {
    it('answers an array for none, one and many items, an array-valued item kept one', { skip: skipFor(engine) }, () =>
      withStore(engine, MODEL, async (store) => {
        const r = store.collection('r');
        for (const doc of DOCS) await r.insert(doc);
        assert.deepEqual([await r.execute(idsOf('z')), await r.list(idsOf('z'))], [undefined, []]);
        assert.deepEqual([await r.execute(idsOf('y')), await r.list(idsOf('y'))], ['b', ['b']]);
        assert.deepEqual([await r.execute(idsOf('x')), await r.list(idsOf('x'))], [['c', 'a'], ['c', 'a']]);
        // one item that is an array: the sequence cannot tell it from two items, the list can
        assert.deepEqual([await r.execute(TAGS_OF_A), await r.list(TAGS_OF_A)], [['p', 'q'], [['p', 'q']]]);
        // an aggregate is one item, and a chain's element window is one item, the array
        assert.deepEqual(await r.list({ $count: idsOf('x') }), [2]);
        assert.deepEqual(await r.list([idsOf('x')]), [['c', 'a']]);
        // the store's paging, cut in the store
        assert.deepEqual(await r.list({ $subsequence: [{ $for: { it: '$[*]' }, $orderby: [{ $key: '$it.n' }], $return: '$it.id' }, 1, 1] }), ['a']);
        // execute's options, the whole set and no more
        assert.deepEqual(await r.list({ $for: { it: '$[*]' }, $where: { $eq: ['$it.t', '$t'] }, $return: '$it.id' }, { externals: { t: 'y' } }), ['b']);
        await assert.rejects(r.list(idsOf('x'), { yieldEvery: { rows: 1 } }), { code: 'JD0013',
          message: "JD0013: collection('r').list option 'yieldEvery' is not one it reads; the options are externals, strictStreaming, strict, profile, pushdown, signal, deadline" });
        // inside a transaction, as outside it
        assert.deepEqual(await store.transaction((tx) => tx.collection('r').list(idsOf('y'))), ['b']);
      }));
  });
}

describe('collection.list on a synchronous store', () => {
  it('answers the array synchronously', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver() });
    try {
      for (const doc of DOCS) await store.collection('r').insert(doc);
      const r = store.sync.collection('r');
      assert.deepEqual([r.list(idsOf('z')), r.list(idsOf('y')), r.list(TAGS_OF_A)], [[], ['b'], [['p', 'q']]]);
    }
    finally { await store.close(); }
  });
});
