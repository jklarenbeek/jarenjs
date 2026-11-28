//@ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createArrayRangeProvider, arrangementSpec } from '@jarenjs/core/range';
import { createCollectionCoordinator } from '@jarenjs/app';

const rows = [
  { id: 'a', name: 'pear', city: 'Delft', score: 3 }, { id: 'b', name: 'Apple', city: 'Amsterdam', score: 10 },
  { id: 'c', name: 'apple', score: 3 }, { id: 'd', name: '', city: 'Amstelveen', score: null },
  { id: 'e', name: '\u{1F600}', city: 'amsterdam' }, { id: 'f', name: 'apple', city: 'Rotterdam', score: 10 },
];
const credits = { pages: 1, rows: 10, bytes: 1 << 16, work: 10 };
const all = (provider) => provider.request({ generation: 1, requestId: 'r', query: provider.query, snapshot: provider.snapshot, range: { start: 0, end: 10 }, credits });

describe('array range provider arrangement', () => {
  it('sorts numbers numerically and strings by code point, empties least, ties in source order', async () => {
    const p = createArrayRangeProvider(rows);
    p.arrange({ sort: [{ field: 'name', direction: 'ascending' }] });
    assert.deepEqual((await all(p)).keys, ['b', 'c', 'f', 'a', 'd', 'e']);
    p.arrange({ sort: [{ field: 'name', direction: 'descending' }] });
    assert.deepEqual((await all(p)).keys, ['e', 'd', 'a', 'c', 'f', 'b']);
    p.arrange({ sort: [{ field: 'score', direction: 'ascending' }, { field: 'id', direction: 'descending' }] });
    assert.deepEqual((await all(p)).keys, ['e', 'd', 'c', 'a', 'f', 'b']);
    p.arrange({ sort: [{ field: 'score', direction: 'descending' }] });
    assert.deepEqual((await all(p)).keys, ['b', 'f', 'a', 'c', 'd', 'e']);
    await p.dispose();
  });
  it('filters by case-sensitive containment, conjoined, and serves only the kept rows', async () => {
    const p = createArrayRangeProvider(rows);
    const identity = p.arrange({ filters: [{ field: 'city', value: 'Ams' }, { field: 'name', value: '' }], sort: [{ field: 'id', direction: 'none' }] });
    assert.deepEqual(p.arrangement(), { sort: [], filters: [{ field: 'city', value: 'Ams' }] });
    const reply = await all(p);
    assert.deepEqual([reply.keys, reply.total], [['b', 'd'], { kind: 'known', value: 2 }]);
    assert.deepEqual([p.indexOf('d'), p.indexOf('a')], [1, -1]);
    assert.deepEqual(p.stats().rows, 6);
    assert.deepEqual(identity, { query: p.query, snapshot: p.snapshot });
    const pages = []; for await (const page of p.export({ query: p.query, snapshot: p.snapshot, pageRows: 1 })) pages.push(page.keys ?? page.total);
    assert.deepEqual(pages, [['b'], ['d'], 2]);
    p.arrange({ filters: [{ field: 'city', value: 'Ams' }, { field: 'name', value: 'A' }] });
    assert.deepEqual((await all(p)).keys, ['b']);
    await p.dispose();
  });
  it('makes each arrangement its own query identity and fences requests of the previous one', async () => {
    const p = createArrayRangeProvider(rows, { query: 'people', snapshot: 's1' });
    const stale = { generation: 1, requestId: 'old', query: 'people', snapshot: 's1', range: { start: 0, end: 2 }, credits };
    const sorted = p.arrange({ sort: [{ field: 'name', direction: 'ascending' }] });
    assert.deepEqual(sorted, { query: 'people' + String.fromCharCode(35) + '{"sort":[{"field":"name","direction":"ascending"}],"filters":[]}', snapshot: 's1' });
    assert.deepEqual(p.arrange({ sort: [{ field: 'name', direction: 'ascending' }] }), sorted);
    assert.deepEqual((await p.request(stale)).reason, 'source-changed');
    assert.deepEqual(p.arrange(null), { query: 'people', snapshot: 's1' });
    assert.deepEqual(p.arrange({ sort: [], filters: [{ field: 'city', value: '' }] }), { query: 'people', snapshot: 's1' });
    assert.deepEqual((await p.request({ ...stale, generation: 2 })).keys, ['a', 'b']);
    p.arrange({ filters: [{ field: 'city', value: 'dam' }] });
    p.replace([...rows, { id: 'g', city: 'Edam' }], 's2');
    assert.deepEqual((await p.request({ ...stale, generation: 3, query: p.query, snapshot: 's2', range: { start: 0, end: 10 } })).keys, ['b', 'e', 'f', 'g']);
    await p.dispose();
    assert.throws(() => p.arrange(null), /Provider disposed/);
  });
  it('refuses a malformed arrangement or values it cannot order, changing nothing', async () => {
    const p = createArrayRangeProvider([...rows, { id: 'x', name: 7, flag: true, tag: 1 }]);
    p.arrange({ sort: [{ field: 'score', direction: 'ascending' }] });
    const query = p.query, before = (await all(p)).keys;
    for (const bad of [{ sort: {} }, { sort: [{ field: '', direction: 'ascending' }] }, { sort: [{ field: 'a', direction: 'up' }] },
      { sort: [{ field: 'a', direction: 'ascending' }, { field: 'a', direction: 'descending' }] }, { filters: [{ field: 'a', value: 1 }] },
      { filters: [{ field: 'a', value: 'x' }, { field: 'a', value: 'y' }] }, 'name',
      { sort: [{ field: 'name', direction: 'ascending' }] }, { sort: [{ field: 'flag', direction: 'ascending' }] },
      { filters: [{ field: 'tag', value: '1' }] }])
      assert.throws(() => p.arrange(bad), { name: 'RangeError', message: 'Invalid arrangement' }, JSON.stringify(bad));
    assert.equal(p.query, query); assert.deepEqual((await all(p)).keys, before);
    await p.dispose();
  });
  it('spells the same state as a store range spec', () => {
    assert.deepEqual(arrangementSpec(null), {});
    assert.deepEqual(arrangementSpec({ sort: [{ field: 'name', direction: 'none' }] }), {});
    assert.deepEqual(arrangementSpec({ sort: [{ field: 'city', direction: 'ascending' }, { field: 'score', direction: 'descending' }] }),
      { orderBy: [{ $key: '$it.city', $dir: 'asc' }, { $key: '$it.score', $dir: 'desc' }] });
    assert.deepEqual(arrangementSpec({ filters: [{ field: 'city', value: '$x' }] }, { item: 'r' }),
      { where: { $contains: ['$r.city', { $const: '$x' }] } });
    assert.deepEqual(arrangementSpec({ filters: [{ field: 'city', value: 'a' }, { field: 'name', value: 'b' }] }).where,
      { $and: [{ $contains: ['$it.city', { $const: 'a' }] }, { $contains: ['$it.name', { $const: 'b' }] }] });
    for (const bad of [[{ sort: [{ field: 'a.b', direction: 'ascending' }] }, {}], [null, { item: '9' }], [{ filters: 'x' }, {}]])
      assert.throws(() => arrangementSpec(bad[0], bad[1]), { name: 'RangeError', message: 'Invalid arrangement' });
  });
  it('reaches a coordinator through its reset with the identity arrange returns', async () => {
    const p = createArrayRangeProvider(rows), c = createCollectionCoordinator(p, { pageRows: 4 });
    await c.requestRange({ start: 0, end: 4 });
    assert.deepEqual([c.keyAt(0), c.logicalCount()], ['a', 6]);
    c.reset(p.arrange({ filters: [{ field: 'name', value: 'pple' }], sort: [{ field: 'city', direction: 'descending' }] }));
    assert.equal(c.observation().query, p.query);
    assert.equal((await c.requestRange({ start: 0, end: 4 })).state, 'ready');
    assert.deepEqual([[0, 1, 2].map((i) => c.keyAt(i)), c.logicalCount()], [['f', 'b', 'c'], 3]);
    await c.dispose();
  });
});
