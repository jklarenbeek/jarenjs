//@ts-check
/**
 * @file Live queries and another process's commits (LIVE-FORMAT §6): a
 * commit made elsewhere leaves this process no capture record, so a live
 * query reads the store again when the host says so (`store.refreshLive()`)
 * or when the opt-in poll (`live: { pollMs }`) finds the engine's commit
 * counter moved. Each case's other writer is a child process on the same
 * file, and each result is held against a fresh `execute`.
 */

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { asyncLive } from '@jarenjs/db/async-live';
import { tempDbPath } from './helpers.js';

const T0 = 1_767_225_600_000;
const MINUTE = 60_000;

const MODEL = {
  $model: '0.1',
  collections: {
    notes: {
      key: '/id',
      schema: { type: 'object', properties: {
        id: { type: 'string' }, tag: { type: 'string' }, n: { type: 'integer' }, at: { type: 'integer' },
      } },
    },
  },
  entities: {
    Item: { schema: { type: 'object', properties: {
      id: { type: 'string', 'x-entity': { key: true } }, title: { type: 'string' },
    } } },
    Author: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } }, name: { type: 'string' },
    } } },
    Post: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } },
      author: { type: 'string', 'x-entity': { index: true } }, title: { type: 'string' },
    } } },
  },
};

const ROWS = [{ $for: { it: '$[*]' }, $where: { $eq: ['$it.tag', 'a'] }, $return: '$it' }];
const WINDOW = [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it' }];
const COUNT = { $count: '$[*]' };
const SUM = { $sum: { $for: { it: '$[*]' }, $return: '$it.n' } };
const GROUPS = [{ $for: { it: '$[*]' }, $groupby: { tag: '$it.tag' }, $return: { tag: '$tag', count: { $count: '$it' } } }];
const BUCKETS = [{ $resample: ['$[*]', { every: MINUTE, aggregate: 'sum', value: '$.n' }] }];
const ROLLING = [{ $rolling: ['$[*]', { width: 5 * MINUTE, aggregate: 'sum', value: '$.n' }] }];
const ITEMS = [{ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it' }];
const JOIN = [{ $for: { p: '$.Post[*]', a: '$.Author[*]' },
  $where: { $eq: ['$p.author', '$a.id'] }, $return: { id: '$p.id', title: '$p.title', author: '$a.name' } }];
const EVENT_TIME = { path: '$.at', watermark: T0, allowedLateness: 10 * MINUTE, retention: 60 * MINUTE };

/** The child: opens the store on argv[2], runs the writes in argv[3], and says `done`. */
const WRITER = `import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
const model = ${JSON.stringify(MODEL)};
const store = await openStore(model, { driver: nodeDriver(), path: process.argv[2], capture: { mode: 'journal', log: true } });
for (const [op, ...args] of JSON.parse(process.argv[3])) {
  if (op === 'item' || op === 'post' || op === 'author')
    await store.entity({ item: 'Item', post: 'Post', author: 'Author' }[op]).create(args[0]);
  else await store.collection('notes')[op](...args);
}
await store.close();
process.stdout.write('done\\n');
`;

/** The child: opens the store with a poll, opens a live query, and never closes either. */
const LINGERER = `import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
const store = await openStore(${JSON.stringify(MODEL)}, { driver: nodeDriver(), path: process.argv[2], capture: true, live: { pollMs: 5 } });
await store.collection('notes').live(${JSON.stringify(WINDOW)});
process.stdout.write('open\\n');
`;

/**
 * Run a child program to its end and answer what it wrote.
 * @param {string} source @param {string[]} args @param {number} [withinMs]
 */
async function runChild(source, args, withinMs = 20_000) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = fs.mkdtempSync(path.join(root, 'node_modules', '.cache-live-refresh-'));
  const program = path.join(dir, 'child.mjs');
  fs.writeFileSync(program, source);
  const proc = spawn(process.execPath, [program, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk; });
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => proc.kill('SIGKILL'), withinMs);
  try {
    const status = await new Promise((resolve) => proc.on('close', (code, signal) => resolve(signal ?? code)));
    return { status, stdout, stderr };
  }
  finally {
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Another process's writes on `file`. @param {string} file @param {any[]} writes */
async function elsewhere(file, writes) {
  const { status, stdout, stderr } = await runChild(WRITER, [file, JSON.stringify(writes)]);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /done/);
}

/**
 * A node driver whose connection counts the commit-counter reads it is asked to spell.
 * @param {{ reads: number }} counter
 */
function countingDriver(counter) {
  const driver = nodeDriver();
  return {
    name: driver.name,
    dialect: driver.dialect,
    /** @param {string} file @param {any} options */
    open: async (file, options) => {
      const connection = await driver.open(file, options);
      const { dialect } = connection;
      const introspect = { ...dialect.introspect, dataVersion: () => {
        counter.reads++;
        return dialect.introspect.dataVersion();
      } };
      return Object.freeze({ ...connection, dialect: { ...dialect, introspect } });
    },
  };
}

/** Wait until `done()` holds, or fail after `withinMs`. @param {() => boolean | Promise<boolean>} done @param {number} withinMs */
async function until(done, withinMs) {
  const deadline = Date.now() + withinMs;
  while (!(await done())) {
    if (Date.now() > deadline) return false;
    await delay(10);
  }
  return true;
}

/** @param {(file: string) => Promise<void>} body */
async function withFile(body) {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
}

const open = (/** @type {string} */ file, /** @type {any} */ options = {}) =>
  openStore(MODEL, { driver: nodeDriver(), path: file, capture: { mode: 'journal', log: true }, ...options });

describe('store.refreshLive(): another process\'s commits', () => {
  it('reads every maintained shape again — inserts, updates and deletes — and emits only what moved', () => withFile(async (file) => {
    const store = await open(file);
    try {
      const notes = store.collection('notes');
      await notes.insert({ id: 'a', tag: 'a', n: 1, at: T0 - 3 * MINUTE });
      await notes.insert({ id: 'b', tag: 'b', n: 2, at: T0 - 2 * MINUTE });
      await notes.insert({ id: 'c', tag: 'a', n: 3, at: T0 - MINUTE });
      const lives = {
        rows: await notes.live(ROWS),
        window: await notes.live(WINDOW),
        count: await notes.live(COUNT),
        sum: await notes.live(SUM),
        groups: await notes.live(GROUPS),
        rerun: await notes.live(WINDOW, { mode: 'rerun' }),
        buckets: await notes.live(BUCKETS, { eventTime: EVENT_TIME }),
        rolling: await notes.live(ROLLING, { eventTime: EVENT_TIME }),
        items: await store.live(ITEMS),
      };
      const documents = { rows: ROWS, window: WINDOW, count: [COUNT], sum: [SUM], groups: GROUPS,
        rerun: WINDOW, buckets: BUCKETS, rolling: ROLLING };
      assert.deepEqual(Object.fromEntries(Object.entries(lives).map(([name, live]) => [name, live.mode.mode])),
        { rows: 'incremental', window: 'incremental', count: 'incremental', sum: 'incremental', groups: 'incremental',
          rerun: 'rerun', buckets: 'incremental', rolling: 'incremental', items: 'rerun' });
      lives.buckets.advance(T0 + MINUTE);
      await notes.patch('c', [{ op: 'replace', path: '/n', value: 30 }]);
      /** @type {Record<string, any[]>} */
      const events = {};
      for (const [name, live] of Object.entries(lives)) {
        events[name] = [];
        live.subscribe((event) => events[name].push(event));
      }
      const rerunsBefore = lives.rerun.stats().reruns;
      assert.equal(rerunsBefore, 1);

      await elsewhere(file, [['insert', { id: 'd', tag: 'a', n: 4, at: T0 - 4 * MINUTE }],
        ['insert', { id: 'f', tag: 'b', n: 6, at: T0 - 2 * MINUTE }], ['patch', 'a', [{ op: 'replace', path: '/n', value: 10 }]], ['delete', 'b'], ['item', { id: 'i1', title: 'tea' }]]);
      for (const live of Object.values(lives)) assert.equal(live.stats().refreshes, 0);
      assert.notDeepEqual(lives.window.result.rows, await notes.execute(WINDOW), 'no record reached this process');

      await store.refreshLive();
      for (const [name, document] of Object.entries(documents))
        assert.deepEqual(lives[name].result.rows, await notes.execute(document), name);
      assert.deepEqual(lives.items.result.rows, await store.execute(ITEMS));
      for (const [name, list] of Object.entries(events)) {
        assert.equal(list.length, 1, name);
        assert.equal(list[0].refreshed, true, name);
        assert.equal(list[0].seq, undefined, `${name}: no capture record carried it`);
      }
      assert.equal(lives.buckets.stats().watermark, T0 + MINUTE, 'the watermark the host advanced is kept');
      assert.equal(lives.buckets.stats().lateData, 0);
      assert.equal(lives.rerun.stats().reruns, rerunsBefore, 'a replaced strategy\'s counters carry over');

      // nothing moved: a re-read that changes nothing emits nothing
      await store.refreshLive();
      for (const [name, list] of Object.entries(events)) assert.equal(list.length, 1, name);
      assert.equal(lives.window.stats().refreshes, 2);

      // and maintenance goes on from the re-read state
      await notes.insert({ id: 'e', tag: 'a', n: 5, at: T0 - MINUTE });
      await notes.delete('c');
      for (const [name, document] of Object.entries(documents))
        assert.deepEqual(lives[name].result.rows, await notes.execute(document), `${name} after a local write`);
      assert.equal(lives.count.mode.mode, 'incremental');
    }
    finally { await store.close(); }
  }));

  it('keeps each unchanged row\'s reference through a re-read, so the next local write emits one op', () => withFile(async (file) => {
    const store = await open(file);
    try {
      const notes = store.collection('notes');
      for (const [id, tag] of [['a', 'a'], ['b', 'a'], ['c', 'b']]) await notes.insert({ id, tag, n: 1 });
      await store.entity('Author').create({ id: 'x', name: 'Ada' });
      for (const id of ['p', 'q']) await store.entity('Post').create({ id, author: 'x', title: id });
      const lives = { rows: await notes.live(ROWS), groups: await notes.live(GROUPS), join: await store.live(JOIN) };
      assert.deepEqual(Object.values(lives).map((live) => live.mode.strategy), ['rows', 'group', 'join']);
      await elsewhere(file, [['insert', { id: 'd', tag: 'a', n: 1 }], ['post', { id: 'r', author: 'x', title: 'r' }]]);
      await store.refreshLive();
      /** @type {Record<string, any[]>} */
      const before = {};
      /** @type {Record<string, any[]>} */
      const events = {};
      for (const [name, live] of Object.entries(lives)) {
        before[name] = live.result.rows;
        events[name] = [];
        live.subscribe((event) => events[name].push(event));
      }
      await notes.insert({ id: 'e', tag: 'a', n: 1 });
      await store.entity('Post').create({ id: 's', author: 'x', title: 's' });
      for (const [name, live] of Object.entries(lives)) {
        assert.equal(events[name].length, 1, name);
        assert.equal(events[name][0].patch.length, 1, `${name}: one op, not a replacement of every row`);
        const kept = before[name].filter((row) => live.result.rows.includes(row)).length;
        assert.ok(kept >= before[name].length - 1, `${name}: ${kept} of ${before[name].length} rows kept their reference`);
      }
    }
    finally { await store.close(); }
  }));

  it('keeps a registration handed over to re-running a re-run after a re-read', () => withFile(async (file) => {
    const store = await open(file);
    try {
      const notes = store.collection('notes');
      await notes.insert({ id: 'a', tag: 'a', n: 1 });
      await notes.insert({ id: 'b', tag: 'a', n: 2 });
      const sum = await notes.live(SUM);
      assert.equal(sum.mode.mode, 'incremental');
      await notes.put({ id: 'b', tag: 'a', n: Number.MAX_SAFE_INTEGER });
      assert.equal(sum.mode.mode, 'rerun', 'past the exactness bound');
      // back inside the bound by another process's write
      await elsewhere(file, [['delete', 'b']]);
      await store.refreshLive();
      assert.deepEqual(sum.result.rows, [1]);
      const reruns = sum.stats().reruns;
      await notes.insert({ id: 'c', tag: 'a', n: 3 });
      assert.deepEqual(sum.result.rows, [4]);
      assert.equal(sum.stats().reruns, reruns + 1, 'the write re-ran it');
      assert.equal(sum.mode.mode, 'rerun');
    }
    finally { await store.close(); }
  }));

  it('closes a registration whose re-read crosses its bound, with the error delivered, and refreshes the rest', () => withFile(async (file) => {
    const store = await open(file, { live: { maxMaintained: 2 } });
    try {
      const notes = store.collection('notes');
      await notes.insert({ id: 'a', tag: 'a', n: 1 });
      const window = await notes.live(WINDOW);
      const count = await notes.live({ $count: { $for: { it: '$[*]' }, $where: { $eq: ['$it.tag', 'b'] }, $return: '$it' } });
      /** @type {any[]} */
      const events = [];
      window.subscribe((event) => events.push(event));
      await elsewhere(file, [['insert', { id: 'b', tag: 'a', n: 2 }], ['insert', { id: 'c', tag: 'b', n: 3 }]]);
      await store.refreshLive();
      assert.equal(window.state, 'errored');
      assert.equal(/** @type {any} */ (window.error).code, 'JD2060');
      assert.equal(events.at(-1).error, window.error);
      assert.deepEqual(window.result.rows, [{ id: 'a', tag: 'a', n: 1 }], 'the last verified result stays readable');
      assert.deepEqual(count.result.rows, [1]);
      assert.equal(store.stats().liveQueries, 1);
    }
    finally { await store.close(); }
  }));

  it('reads a resnapshot through the durable log, and answers at once on a store with no live query', () => withFile(async (file) => {
    const store = await open(file, { live: asyncLive({ pollMs: 60_000 }) });
    try {
      const notes = store.collection('notes');
      await store.refreshLive();
      await notes.insert({ id: 'a', tag: 'a', n: 1 });
      // a refresh beside a registration still taking its first snapshot
      const registering = notes.live(WINDOW, { mode: 'resnapshot' });
      await store.refreshLive();
      const live = await registering;
      assert.deepEqual(live.result.rows, [{ id: 'a', tag: 'a', n: 1 }]);
      await elsewhere(file, [['insert', { id: 'b', tag: 'a', n: 1 }]]);
      await store.refreshLive();
      assert.deepEqual(live.result.rows, await notes.execute(WINDOW));
      assert.equal(live.result.rows.length, 2);
    }
    finally { await store.close(); }
    const plain = await openStore(MODEL, { driver: nodeDriver() });
    try { assert.equal(await plain.refreshLive(), undefined); }
    finally { await plain.close(); }
  }));
});

describe('live: { pollMs }: the poll', () => {
  it('sees another process\'s commit within a few periods, with no hint from the host', () => withFile(async (file) => {
    const store = await open(file, { live: { pollMs: 20 } });
    try {
      const notes = store.collection('notes');
      const window = await notes.live(WINDOW);
      const count = await notes.live(COUNT);
      await elsewhere(file, [['insert', { id: 'a', tag: 'a', n: 1 }], ['insert', { id: 'b', tag: 'b', n: 2 }]]);
      const started = Date.now();
      assert.ok(await until(() => count.result.rows[0] === 2, 2000), 'the poll saw the commit');
      assert.ok(Date.now() - started < 2000);
      assert.deepEqual(window.result.rows, await notes.execute(WINDOW));
      await elsewhere(file, [['delete', 'a']]);
      assert.ok(await until(() => count.result.rows[0] === 1, 2000), 'and the next one');
      assert.deepEqual(window.result.rows, await notes.execute(WINDOW));
    }
    finally { await store.close(); }
  }));

  it('reads nothing while no maintained live query is open, and stops with the last close and with close()', () => withFile(async (file) => {
    const counter = { reads: 0 };
    const store = await openStore(MODEL, { driver: countingDriver(counter), path: file, capture: true, live: { pollMs: 5 } });
    let closed = false;
    try {
      await delay(60);
      assert.equal(counter.reads, 0, 'no live query: no timer, no read');
      const live = await store.collection('notes').live(WINDOW);
      assert.ok(await until(() => counter.reads >= 3, 2000), 'an open query: the poll reads');
      assert.equal(live.stats().refreshes, 0, 'the counter read before its registration: nothing to re-read');
      await live.close();
      await delay(20);
      const after = counter.reads;
      await delay(60);
      assert.equal(counter.reads, after, 'the last close stops it');
      await store.collection('notes').live(COUNT);
      assert.ok(await until(() => counter.reads >= after + 3, 2000), 'a new query starts it again');
      await store.close();
      closed = true;
      const atClose = counter.reads;
      await delay(60);
      assert.equal(counter.reads, atClose, 'close() stops it');
    }
    finally { if (!closed) await store.close(); }
  }));

  it('leaves a resnapshot to its own log poll: no counter read while only resnapshots are open', () => withFile(async (file) => {
    const counter = { reads: 0 };
    const store = await openStore(MODEL, { driver: countingDriver(counter), path: file,
      capture: { mode: 'journal', log: true }, live: asyncLive({ pollMs: 5 }) });
    try {
      await store.collection('notes').live(WINDOW, { mode: 'resnapshot' });
      await delay(60);
      assert.equal(counter.reads, 0);
    }
    finally { await store.close(); }
  }));

  it('never reads an open transaction\'s rows: a tick waits for the gate, and a strict store\'s refused tick reads again later', () => withFile(async (file) => {
    for (const transactions of /** @type {const} */ (['wait', 'strict'])) {
      const store = await open(file, { live: { pollMs: 5 }, transactions });
      const other = await open(file);
      try {
        const notes = store.collection('notes');
        const count = await notes.live({ $count: { $for: { it: '$[*]' }, $where: { $eq: ['$it.tag', transactions] }, $return: '$it' } });
        // the other connection's commit and this transaction's write land
        // before any timer turns, so every tick that finds the counter moved
        // meets the open transaction
        await other.collection('notes').insert({ id: `${transactions}-1`, tag: transactions, n: 1 });
        await assert.rejects(store.transaction(async (tx) => {
          await tx.collection('notes').insert({ id: `${transactions}-2`, tag: transactions, n: 2 });
          await delay(80);
          throw new Error('rolled back');
        }), /rolled back/);
        assert.ok(await until(() => count.result.rows[0] === 1, 2000), `${transactions}: the other connection's row`);
        await delay(40);
        assert.deepEqual(count.result.rows, [1], `${transactions}: and never the rolled-back one`);
      }
      finally { await store.close(); await other.close(); }
    }
  }));

  it('never keeps a process alive: a process that leaves a polled live query open exits on its own', () => withFile(async (file) => {
    const store = await open(file);
    await store.close();
    const { status, stdout, stderr } = await runChild(LINGERER, [file], 10_000);
    assert.match(stdout, /open/, stderr);
    assert.equal(status, 0, stderr);
  }));

  it('refuses a period that is not a positive safe integer within the timer range (JD0009)', async () => {
    for (const pollMs of [0, -1, 1.5, '20', 2147483648]) {
      await assert.rejects(openStore(MODEL, { driver: nodeDriver(), capture: true, live: { pollMs } }),
        (error) => /** @type {any} */ (error).code === 'JD0009' && /pollMs/.test(/** @type {any} */ (error).message),
        String(pollMs));
    }
  });
});
