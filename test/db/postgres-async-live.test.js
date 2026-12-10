//@ts-check
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { asyncLive } from '@jarenjs/db/async-live';
import { createDbSearch, createDbSearchStorage } from '@jarenjs/db/search';
import { postgresDriver } from '@jarenjs/db/postgres';
import { compileLexical } from '@jarenjs/core/search';

const url = process.env.JAREN_PG_URL;
const model = { $model: '0.1', collections: {
  notes: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } } },
  snapshots: { key: '/id', schema: { type: 'object' } },
}, entities: { Item: { schema: { type: 'object', properties: {
  id: { type: 'string', 'x-entity': { key: true } }, title: { type: 'string' },
} } } } };
const all = [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it' }];
const items = [{ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it' }];

describe('PostgreSQL asynchronous live and lexical freshness', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  let pg, sequence = 0;
  before(async () => { pg = (await import('pg')).default; });
  async function fixture(fn) {
    const schema = `jaren_async_live_${process.pid}_${sequence++}`;
    const pool = new pg.Pool({ connectionString: url, max: 6 }), stores = [];
    const open = async (options = {}, source = pool) => {
      const store = await openStore(model, { driver: postgresDriver(source, { schema }),
        capture: { mode: 'journal', log: { retention: 2 } }, live: asyncLive({ pollMs: 60000 }), ...options });
      stores.push(store); return store;
    };
    try { await pool.query(`CREATE SCHEMA "${schema}"`); await fn({ pool, schema, open }); }
    finally {
      try { for (const store of stores) await store.close(); }
      finally { try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); } }
    }
  }

  it('resumes other Store commits, resets retention gaps and keeps collection/entity snapshots exact', async () => {
    await fixture(async ({ open }) => {
      const reader = await open(), writer = await open();
      await writer.collection('notes').insert({ id: 'a', title: 'tea' });
      const live = await reader.collection('notes').live(all), entity = await reader.live(items);
      const events = []; live.subscribe((event) => events.push(event));
      await live.refresh(); await entity.refresh();
      await writer.collection('notes').put({ id: 'a', title: 'coffee' });
      await writer.collection('notes').put({ id: 'a', title: 'cocoa' });
      await writer.entity('Item').create({ id: 'a', title: 'tea' });
      await live.refresh(); await entity.refresh();
      assert.deepEqual(live.result.rows, await reader.collection('notes').execute(all));
      assert.deepEqual(entity.result.rows, await reader.execute(items));
      assert.equal(events.at(-1).resetRequired, true);
      assert.equal(live.stats().checkpoint, 4);
      assert.equal(live.stats().resets, 1);
      const before = events.length;
      await assert.rejects(writer.transaction(async (tx) => {
        await tx.collection('notes').put({ id: 'a', title: 'rollback' }); throw new Error('rollback');
      }), /rollback/);
      await live.refresh(); assert.equal(events.length, before);
      await reader.close();
      assert.equal(live.state, 'closed'); assert.equal(entity.state, 'closed');
      const reopened = await open();
      const fresh = await reopened.collection('notes').live(all);
      assert.deepEqual(fresh.result.rows, [{ id: 'a', title: 'cocoa' }]);
    });
  });

  it('store.refreshLive() and the poll show another session\'s commit to every open live query', async () => {
    await fixture(async ({ open }) => {
      const reader = await open(), writer = await open(), polled = await open({ live: asyncLive({ pollMs: 50 }) });
      const live = await reader.collection('notes').live(all), entity = await reader.live(items);
      const watched = await polled.collection('notes').live(all);
      const events = []; live.subscribe((event) => events.push(event));
      await reader.refreshLive();
      assert.equal(events.length, 0, 'nothing committed: nothing emitted');
      await writer.collection('notes').insert({ id: 'a', title: 'tea' });
      await writer.entity('Item').create({ id: 'a', title: 'tea' });
      await reader.refreshLive();
      assert.deepEqual(live.result.rows, [{ id: 'a', title: 'tea' }]);
      assert.deepEqual(entity.result.rows, await reader.execute(items));
      assert.equal(entity.result.rows.length, 1);
      const deadline = Date.now() + 2000;
      while (watched.result.rows.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(watched.result.rows, [{ id: 'a', title: 'tea' }], 'the poll saw it within 2 s');
    });
  });

  it('catches a real commit between the query snapshot and its final feed watermark', async () => {
    await fixture(async ({ pool, open }) => {
      const writer = await open();
      await writer.collection('notes').insert({ id: 'a', title: 'before' });
      let armed = false, intercepted = 0;
      const source = { connect: async () => {
        const client = await pool.connect(); let cursor;
        return { release: (error) => client.release(error), query: async (query, values) => {
          const text = typeof query === 'string' ? query : query.text;
          const result = await client.query(query, values);
          if (armed && text.startsWith('DECLARE ') && text.includes('FROM "notes"'))
            cursor = text.match(/^DECLARE "([^"]+)"/)[1];
          if (armed && cursor && text.startsWith('FETCH ') && text.endsWith(`"${cursor}"`)) {
            armed = false; intercepted++;
            await writer.collection('notes').put({ id: 'a', title: 'after' });
          }
          return result;
        } };
      } };
      const reader = await open({}, source); armed = true;
      const live = await reader.collection('notes').live(all);
      assert.equal(intercepted, 1);
      assert.deepEqual(live.result.rows, [{ id: 'a', title: 'after' }]);
      assert.equal(live.stats().checkpoint, 2);
      assert.equal(live.stats().reruns, 2, 'the mixed revision is never published');
      assert.equal(reader.stats().liveQueries, 1);
    });
  });

  it('keeps the shared ranker fresh across clients and makes external SQL coverage explicit', async () => {
    await fixture(async ({ pool, schema, open }) => {
      const reader = await open(), writer = await open();
      const definition = { version: 1, fields: ['title'] };
      const docs = [{ id: 'a', title: 'tea tea' }, { id: 'b', title: 'tea' }];
      for (const doc of docs) await writer.entity('Item').create(doc);
      const storage = createDbSearchStorage(reader, 'snapshots');
      let source = await createDbSearch(reader, 'Item', definition, { source: 'native', storage });
      let authoritative;
      const oracle = compileLexical(definition).create(); oracle.rebuild(docs);
      try {
        assert.deepEqual((await source.search('tea')).hits, oracle.search('tea').hits);
        assert.equal(source.explain().revision, 'capture');
        assert.equal(source.explain().nativeFTS, false);
        await writer.entity('Item').update('b', { title: 'coffee' });
        assert.deepEqual((await source.search('tea')).hits.map((hit) => hit.id), ['a']);
        // Persisting that derived cache also advances the global enrolled log.
        // Consume its revision before isolating an otherwise unenrolled edit.
        await source.refresh();
        await pool.query(`UPDATE "${schema}"."Item" SET title='coffee' WHERE id='a'`);
        assert.deepEqual((await source.search('tea')).hits.map((hit) => hit.id), ['a'], 'unenrolled SQL is outside capture freshness');
        authoritative = await createDbSearch(reader, 'Item', definition,
          { source: 'external', revision: 'authoritative' });
        assert.equal((await authoritative.search('tea')).total, 0);
        await source.dispose();
        source = await createDbSearch(reader, 'Item', definition, { source: 'native', storage });
        assert.equal((await source.search('tea')).total, 0, 'reopen hashes authoritative source content');
        const writes = source.stats().writes;
        assert.equal((await source.refresh()).changes, 0); assert.equal(source.stats().writes, writes);
      }
      finally { oracle.dispose(); await source.dispose(); await authoritative?.dispose(); }
    });
  });

  it('bounds repeated revision races, reports lag and catches up without publishing mixed reads', async () => {
    await fixture(async ({ pool, open }) => {
      const writer = await open();
      await writer.collection('notes').insert({ id: 'a', title: 'stable' });
      let churn = false, writes = 0;
      const source = { connect: async () => {
        const client = await pool.connect(); let cursor;
        return { release: (error) => client.release(error), query: async (query, values) => {
          const text = typeof query === 'string' ? query : query.text;
          const result = await client.query(query, values);
          if (text.startsWith('DECLARE ') && text.includes('FROM "notes"'))
            cursor = text.match(/^DECLARE "([^"]+)"/)[1];
          if (churn && cursor && text.startsWith('FETCH ') && text.endsWith(`"${cursor}"`)) {
            cursor = null;
            await writer.collection('notes').put({ id: 'a', title: `churn ${++writes}` });
          }
          return result;
        } };
      } };
      const reader = await open({ live: asyncLive({ pollMs: 60000, maxAttempts: 2 }) }, source);
      const live = await reader.collection('notes').live(all); await live.refresh();
      const events = []; live.subscribe((event) => events.push(event));
      await writer.collection('notes').put({ id: 'a', title: 'trigger' }); churn = true;
      await live.refresh();
      assert.equal(writes, 2);
      assert.deepEqual(live.result.rows, [{ id: 'a', title: 'stable' }]);
      assert.equal(live.stats().checkpoint, 1); assert.equal(live.stats().lag, true);
      assert.equal(events.length, 1); assert.equal(events[0].lag, true);
      churn = false;
      await writer.collection('notes').put({ id: 'a', title: 'stable' });
      await live.refresh();
      assert.deepEqual(live.result.rows, [{ id: 'a', title: 'stable' }]);
      assert.equal(live.stats().lag, false); assert.equal(live.stats().checkpoint, 5);
      assert.equal(events.at(-1).lag, false, 'lag recovery is observable even when rows return to the same value');
      await live.close(); churn = true;
      const before = writes;
      await assert.rejects(reader.collection('notes').live(all), { code: 'JD2060' });
      assert.equal(writes - before, 2); assert.equal(reader.stats().liveQueries, 0);
    });
  });

  it('joins a bounded busy refresh, then catches up in a fresh round after writers settle', async () => {
    await fixture(async ({ open }) => {
      const bounds = asyncLive({ pollMs: 60000 });
      const entered = Array.from({ length: 3 }, () => Promise.withResolvers());
      const released = Array.from({ length: 3 }, () => Promise.withResolvers());
      let round = 0;
      const reader = await open({ sessions: 4, capture: { mode: 'journal', log: { retention: 100 } },
        live: { ...bounds, resnapshot(context) {
          return bounds.resnapshot({ ...context, async run(read, signal, initial) {
            const result = await context.run(read, signal, initial);
            if (!initial && round < 3) {
              const index = round++;
              entered[index].resolve();
              await released[index].promise;
            }
            return result;
          } });
        } },
      });
      try {
        const live = await reader.collection('notes').live(all);
        let next = 1;
        for (let index = 0; index < 3; index++) {
          await entered[index].promise;
          const writes = [];
          for (const last = [3, 6, 8][index]; next <= last; next++)
            writes.push(reader.collection('notes').put({ id: `c${next}`, title: String(next) }));
          await Promise.all(writes);
          if (index < 2) released[index].resolve();
        }
        // The explicit request shares the final background attempt's credits.
        const joined = live.refresh();
        released[2].resolve();
        await joined;
        assert.equal(live.state, 'live', live.error?.message);
        assert.deepEqual(live.result.rows, []);
        assert.equal(live.stats().reads, 3);
        assert.equal(live.stats().checkpoint, 0);
        assert.equal(live.stats().lag, true);
        assert.equal(live.stats().pending, 0);
        await live.refresh();
        assert.equal(live.state, 'live', live.error?.message);
        assert.equal(live.stats().reads, 4);
        assert.equal(live.stats().checkpoint, 8);
        assert.equal(live.stats().lag, false);
        assert.deepEqual(live.result.rows, await reader.collection('notes').execute(all));
        assert.equal(live.result.rows.length, 8);
      }
      finally { for (const release of released) release.resolve(); }
    });
  });

  it('drains an initial registration when the Store closes and never lends an active cursor', async () => {
    await fixture(async ({ pool, open }) => {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      let held = false, armed = false;
      const source = { connect: async () => {
        const client = await pool.connect();
        return { release: (error) => client.release(error), query: async (query, values) => {
          const text = typeof query === 'string' ? query : query.text;
          const result = await client.query(query, values);
          if (armed && !held && text.startsWith('FETCH ')) {
            held = true; entered.resolve(); await release.promise;
          }
          return result;
        } };
      } };
      const reader = await open({}, source); armed = true;
      const registration = reader.collection('notes').live(all);
      const rejected = assert.rejects(registration);
      try {
        await entered.promise;
        assert.equal(reader.stats().liveQueries, 1);
        const closing = reader.close();
        release.resolve(); await rejected; await closing;
        assert.equal(reader.stats().liveQueries, 0);
        const clients = (await pool.query('SELECT 1 AS ready')).rows;
        assert.deepEqual(clients, [{ ready: 1 }]);
        const fresh = await open();
        const live = await fresh.collection('notes').live(all);
        assert.deepEqual(live.result.rows, []);
      }
      finally { release.resolve(); }
    });
  });

  it('polls other clients without a notification and preserves the native scan policy', async () => {
    await fixture(async ({ open, pool, schema }) => {
      const writer = await open();
      const reader = await open({ live: asyncLive({ pollMs: 10 }) });
      const live = await reader.collection('notes').live(all); await live.refresh();
      const changed = Promise.withResolvers();
      const stop = live.subscribe((event) => { if (event.seq === 1) changed.resolve(); });
      await writer.collection('notes').put({ id: 'a', title: 'polled' });
      await changed.promise;
      assert.deepEqual(live.result.rows, [{ id: 'a', title: 'polled' }]);
      stop(); await live.close();
      const restricted = await open({ profile: { refuseFullScan: true } });
      await assert.rejects(restricted.collection('notes').live(all), { code: 'JD0011' });
      assert.equal(restricted.stats().liveQueries, 0);
      const buffered = await open({ driver: postgresDriver(pool, { schema, cursorMode: 'buffered' }) });
      assert.equal(buffered.capabilities.live, false); assert.deepEqual(buffered.capabilities.liveModes, []);
      await assert.rejects(buffered.collection('notes').live(all), { code: 'JD0051' });
    });
  });

  it('re-reads the tie order of a row deleted and stored again with the document it had, in one transaction', async () => {
    await fixture(async ({ open }) => {
      const store = await open();
      const notes = store.collection('notes');
      for (const id of ['p', 'q', 'r']) await notes.insert({ id, title: 'same' });
      const ordered = [{ $for: { it: '$[*]' }, $orderby: { $key: '$it.title' }, $return: '$it.id' }];
      const live = await notes.live(ordered), entity = await store.live(items);
      await store.entity('Item').create({ id: 'a', title: 'tea' });
      await live.refresh(); await entity.refresh();
      assert.deepEqual(live.result.rows, ['p', 'q', 'r']);
      const records = []; store.observe((record) => records.push(record.patch));
      for (const storeAgain of [(c) => c.insert({ id: 'p', title: 'same' }), (c) => c.put({ id: 'q', title: 'same' })]) {
        const id = records.length === 0 ? 'p' : 'q';
        await store.transaction(async (tx) => { await tx.collection('notes').delete(id); await storeAgain(tx.collection('notes')); });
        await live.refresh();
        assert.deepEqual(live.result.rows, await notes.execute(ordered));
      }
      assert.deepEqual(live.result.rows, ['r', 'p', 'q']);
      assert.deepEqual(records, [[{ op: 'replace', path: '/notes/p', value: { id: 'p', title: 'same' } }],
        [{ op: 'replace', path: '/notes/q', value: { id: 'q', title: 'same' } }]]);
      // an update to the document a row holds keeps its place and records nothing
      await notes.put({ id: 'r', title: 'same' }, 'r');
      await store.transaction(async (tx) => tx.collection('notes').put({ id: 'r', title: 'same' }, 'r'));
      await live.refresh();
      assert.deepEqual(live.result.rows, ['r', 'p', 'q']);
      assert.equal(records.length, 2);
      // a delete, then the same document stored again in the next transaction
      await notes.delete('r');
      await notes.insert({ id: 'r', title: 'same' });
      await live.refresh();
      assert.deepEqual(live.result.rows, ['p', 'q', 'r']);
      assert.deepEqual(live.result.rows, await notes.execute(ordered));
      await store.transaction(async (tx) => { await tx.entity('Item').delete('a'); await tx.entity('Item').create({ id: 'a', title: 'tea' }); });
      await entity.refresh();
      assert.deepEqual(records.at(-1), [{ op: 'replace', path: '/Item/a', value: { id: 'a', title: 'tea' } }]);
      assert.deepEqual(entity.result.rows, await store.execute(items));
    });
  });

  it('a resnapshot follows a computed zero\'s sign as a fresh run answers it', async () => {
    await fixture(async ({ open }) => {
      const store = await open();
      const notes = store.collection('notes');
      const product = [{ $for: { it: '$[*]' }, $return: { $mul: ['$it.age', '$it.pay'] } }];
      await notes.put({ id: 'a', age: 0, pay: 1 });
      const live = await notes.live(product);
      let events = 0; live.subscribe(() => { events++; });
      for (const [pay, rows] of [[-1, [-0]], [1, [0]], [-1, [-0]]]) {
        await notes.put({ id: 'a', age: 0, pay });
        await live.refresh();
        assert.deepStrictEqual(await notes.execute(product, { pushdown: false }), rows);
        assert.deepStrictEqual(live.result.rows, rows);
      }
      assert.strictEqual(events, 3);
    });
  });
});
