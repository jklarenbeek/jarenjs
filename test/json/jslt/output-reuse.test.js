//@ts-check
// A memoizing transform told what changed since the previous one
// (`{ previous, changedPaths }`) answers each sibling no changed path
// reaches with the output it kept on that location's pre-pass node,
// without dispatching it: pinned by dispatch counts (a path rule over
// every item whose schema test never passes counts each dispatch at an
// item location), on the shapes that fall back, on the memo it leaves
// warm, and by a differential against a plain transform under random
// copy-on-write edits. Also pins the memo's own eligibility: a match path
// that reads an ancestor of the location it selects is not memoized.
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { compileJsltStylesheet } from '@jarenjs/json/jslt';
import { applyJSONPatch } from '@jarenjs/json/patch';

/**
 * A type-test compiler: `{ counted: true }` counts each call and never
 * passes; `{ always: true }` counts and always passes.
 */
function counter() {
  const box = { calls: 0 };
  /** @param {any} schema */
  box.compileTypeTest = (schema) => () => {
    box.calls++;
    return schema.always === true;
  };
  return box;
}

/** `n` items, every third one done. */
function list(n) {
  return { items: Array.from({ length: n }, (_, i) => ({ id: i, label: `item ${i}`, done: i % 3 === 0 })) };
}

/** A copy-on-write toggle of item `k`'s `done`. */
function toggled(data, k) {
  const items = data.items.slice();
  items[k] = { ...items[k], done: !items[k].done };
  return { ...data, items };
}

const COUNT_ITEMS = { match: { path: '$.items[*]', schema: { counted: true } }, priority: 10, body: 'never' };
const VIEW = [
  COUNT_ITEMS,
  { match: '$', body: ['ul', {}, { $apply: '$.items[*]' }] },
  { match: '$.items[?@.done == true]', body: ['li', { class: 'done' }, '$.label'] },
  { match: '$.items[*]', priority: -1, body: ['li', {}, '$.label'] },
];
// no rule at the root or the list: the built-in rule rebuilds them
const SHARE = [
  COUNT_ITEMS,
  { match: '$.items[?@.done == true]', body: { mark: 'x', id: '$.id' } },
  { match: '$.items[*]', priority: -1, body: { mark: 'o', id: '$.id' } },
];

/**
 * Item dispatches of the second frame: a one-item toggle given its
 * changed path, after a first frame given options.
 */
function secondFrame(stylesheet, n, { memo = true, k = 7, changed = [`/items/${k}`], externals = undefined, ...rest } = {}) {
  const count = counter();
  const transform = compileJsltStylesheet(stylesheet, { memo, compileTypeTest: count.compileTypeTest });
  const data = list(n);
  const first = transform(data, externals, {});
  const next = toggled(data, k);
  count.calls = 0;
  const output = transform(next, externals, { previous: data, changedPaths: changed, ...rest });
  const plain = compileJsltStylesheet(stylesheet, { compileTypeTest: counter().compileTypeTest })(next, externals);
  assert.deepStrictEqual(output, plain);
  return { dispatches: count.calls, first, output };
}

describe('JSLT output reuse from changed paths', function () {
  it('dispatches only the changed item of a located $apply, at any length', function () {
    assert.strictEqual(secondFrame(VIEW, 1000).dispatches, 1);
    assert.strictEqual(secondFrame(VIEW, 8000).dispatches, 1);
  });

  it('dispatches only the changed item of a built-in rebuild, at any length', function () {
    assert.strictEqual(secondFrame(SHARE, 1000).dispatches, 1);
    assert.strictEqual(secondFrame(SHARE, 8000).dispatches, 1);
  });

  it('returns each unchanged sibling\'s previous output by reference', function () {
    const { first, output } = secondFrame(VIEW, 50);
    for (let i = 0; i < 50; i++) {
      if (i === 7)
        assert.notStrictEqual(output[2 + i], first[2 + i]);
      else
        assert.strictEqual(output[2 + i], first[2 + i]);
    }
  });

  it('dispatches only the changed item of a selector run as a path query', function () {
    const stylesheet = [
      COUNT_ITEMS,
      { match: '$', body: ['ul', {}, { $apply: '$.items[?@.id >= 0]' }] },
      { match: '$.items[*]', body: ['li', {}, '$.label'] },
    ];
    assert.strictEqual(secondFrame(stylesheet, 1000).dispatches, 1);
  });

  it('dispatches one row and one cell for a change two levels down', function () {
    const count = counter();
    const stylesheet = [
      { match: { path: '$.rows[*]', schema: { always: true } }, body: { cells: [{ $apply: '$.cells[*]' }] } },
      { match: { path: '$.rows[*].cells[*]', schema: { always: true } }, body: { v: '$.v' } },
    ];
    const transform = compileJsltStylesheet(stylesheet, { memo: true, compileTypeTest: count.compileTypeTest });
    const rows = Array.from({ length: 30 }, (_, r) => ({ cells: Array.from({ length: 30 }, (_, c) => ({ v: r * 30 + c })) }));
    const data = { rows };
    transform(data, undefined, {});
    const row = { cells: rows[4].cells.slice() };
    row.cells[9] = { v: -1 };
    const next = { rows: rows.slice() };
    next.rows[4] = row;
    count.calls = 0;
    const output = transform(next, undefined, { previous: data, changedPaths: ['/rows/4/cells/9'] });
    assert.strictEqual(count.calls, 2);
    assert.deepStrictEqual(output.rows[4].cells[9], { v: -1 });
    assert.deepStrictEqual(output.rows[3].cells[9], { v: 99 });
  });

  it('re-dispatches the elements an append under a negative index moves', function () {
    const stylesheet = [
      COUNT_ITEMS,
      { match: '$', body: ['ul', {}, { $apply: '$.items[*]' }] },
      { match: '$.items[-1]', body: ['li', { class: 'last' }, '$.label'] },
      { match: '$.items[*]', priority: -1, body: ['li', {}, '$.label'] },
    ];
    const count = counter();
    const transform = compileJsltStylesheet(stylesheet, { memo: true, compileTypeTest: count.compileTypeTest });
    const data = list(100);
    transform(data, undefined, {});
    const next = { items: [...data.items, { id: 100, label: 'item 100', done: false }] };
    count.calls = 0;
    const output = transform(next, undefined, { previous: data, changedPaths: ['/items/100'] });
    // the previous last item and the appended one
    assert.strictEqual(count.calls, 2);
    assert.deepStrictEqual(output.slice(-2), [['li', {}, 'item 99'], ['li', { class: 'last' }, 'item 100']]);
  });

  it('re-dispatches every item below an ancestor whose filter a change flips', function () {
    const stylesheet = [
      { match: { path: '$.list.items[*]', schema: { counted: true } }, priority: 10, body: 'never' },
      { match: '$', body: { $apply: '$.list.items[*]' } },
      { match: '$[?@.on == true].items[*]', body: 'on' },
      { match: '$.list.items[*]', priority: -1, body: 'off' },
    ];
    const count = counter();
    const transform = compileJsltStylesheet(stylesheet, { memo: true, compileTypeTest: count.compileTypeTest });
    const data = { list: { on: false, items: [1, 2, 3, 4] } };
    transform(data, undefined, {});
    const next = { list: { ...data.list, on: true } };
    count.calls = 0;
    assert.deepStrictEqual(transform(next, undefined, { previous: data, changedPaths: ['/list/on'] }), ['on', 'on', 'on', 'on']);
    assert.strictEqual(count.calls, 4);
  });

  it('dispatches every item where no output is kept for the call', function () {
    const n = 200;
    // the memo off: the pre-pass is reused, the outputs are not kept
    assert.strictEqual(secondFrame(VIEW, n, { memo: false }).dispatches, n);
    // nothing said about what changed, or a previous that is not the last input
    assert.strictEqual(secondFrame(VIEW, n, { changed: null }).dispatches, n);
    assert.strictEqual(secondFrame(VIEW, n, { previous: list(n) }).dispatches, n);
    // the item rule reads $root, $path or an external
    for (const body of [['li', {}, '$root.title'], ['li', {}, '$path'], ['li', {}, '$who']]) {
      const stylesheet = [...VIEW.slice(0, 2), { match: '$.items[*]', body }];
      assert.strictEqual(secondFrame(stylesheet, n, { externals: { who: 'w' } }).dispatches, n, JSON.stringify(body));
    }
    // the item mode holds a filter querying the root: matched whole
    const rooted = [...VIEW, { match: '$.items[?@.id == $.pick]', body: 'picked' }];
    assert.strictEqual(secondFrame(rooted, n).dispatches, n);
  });

  it('keeps an output per mode where two modes share one pre-pass', function () {
    const count = counter();
    const rule = (path, rest) => ({ match: { path, schema: { always: true } }, ...rest });
    const stylesheet = [
      { match: '$', body: { toc: [{ $apply: ['$.items[*]', 'toc'] }], page: [{ $apply: ['$.items[?@.id >= 0]', 'page'] }] } },
      rule('$.items[?@.done == true]', { mode: 'toc', body: { toc: '$.id' } }),
      rule('$.items[*]', { mode: 'toc', priority: -1, body: { toc: '$.label' } }),
      rule('$.items[?@.done == true]', { mode: 'page', body: { page: '$.label' } }),
      rule('$.items[*]', { mode: 'page', priority: -1, body: { page: '$.id' } }),
    ];
    const transform = compileJsltStylesheet(stylesheet, { memo: true, compileTypeTest: count.compileTypeTest });
    const data = list(100);
    transform(data, undefined, {});
    const next = toggled(data, 4);
    count.calls = 0;
    const output = transform(next, undefined, { previous: data, changedPaths: ['/items/4'] });
    // item 4 once in each mode
    assert.strictEqual(count.calls, 2);
    assert.deepStrictEqual(output.toc[4], { toc: 4 });
    assert.deepStrictEqual(output.page[4], { page: 'item 4' });
  });

  it('dispatches every item of a mode reaching another mode\'s match paths', function () {
    const stylesheet = [
      COUNT_ITEMS,
      { match: '$', body: ['ul', {}, { $apply: '$.items[*]' }] },
      { match: '$.items[*]', body: ['li', {}, { $apply: ['$.label', 'text'] }] },
      { match: '$.items[*].label', mode: 'text', body: '$' },
    ];
    assert.strictEqual(secondFrame(stylesheet, 100).dispatches, 100);
  });

  it('keeps reusing outputs across a call without options between', function () {
    const count = counter();
    const transform = compileJsltStylesheet(VIEW, { memo: true, compileTypeTest: count.compileTypeTest });
    const data = list(100);
    transform(data, undefined, {});
    transform(list(3));
    const next = toggled(data, 5);
    count.calls = 0;
    transform(next, undefined, { previous: data, changedPaths: ['/items/5'] });
    assert.strictEqual(count.calls, 1);
  });

  it('keeps nothing from a call that threw', function () {
    const stylesheet = [
      COUNT_ITEMS,
      { match: '$', body: ['ul', {}, { $apply: '$.items[*]' }] },
      { match: '$.items[?@.bad == true]', body: { $error: ['bad item'] } },
      { match: '$.items[*]', priority: -1, body: ['li', {}, '$.label'] },
    ];
    const count = counter();
    const transform = compileJsltStylesheet(stylesheet, { memo: true, compileTypeTest: count.compileTypeTest });
    const data = list(50);
    transform(data, undefined, {});
    const bad = { items: data.items.map((item, i) => (i === 9 ? { ...item, bad: true } : item)) };
    assert.throws(() => transform(bad, undefined, { previous: data, changedPaths: ['/items/9'] }),
      { code: 'JT2004', message: /^JT2004: rule \/2 failed at location \$\['items'\]\[9\]: / });
    count.calls = 0;
    // a new root: the root rule's memo does not answer the whole call
    transform({ ...data }, undefined, { previous: bad, changedPaths: ['/items/9'] });
    assert.strictEqual(count.calls, 50);
  });

  it('refuses a sequence a rebuilt member answers that an $apply answered first', function () {
    const stylesheet = [
      { match: '$', body: { first: [{ $apply: ['$.p', 'r'] }], second: [{ $apply: ['$.p', 'm'] }] } },
      { match: '$.p', mode: 'r', body: [{ $apply: ['$.*', 'm'] }] },
      { match: '$.p.x', mode: 'm', body: '$.v[*]' },
    ];
    const data = { p: { x: { v: [1, 2] } } };
    const refusal = { code: 'JT2002', message: /^JT2002: member 'x' at \$\['p'\]\['x'\] produced 2 items/ };
    assert.throws(() => compileJsltStylesheet(stylesheet, { memo: true })(data), refusal);
    assert.throws(() => compileJsltStylesheet(stylesheet, { memo: true })(data, undefined, {}), refusal);
  });

  it('refuses a dispatch past maxDepth that another depth already answered', function () {
    const stylesheet = [
      { match: '$', body: { near: { $apply: '$.a.b' }, far: { $apply: '$.a' } } },
      { match: '$.a', body: { $apply: '$.b' } },
      { match: '$.a.b', body: 'b' },
    ];
    const data = { a: { b: 1 } };
    const plain = compileJsltStylesheet(stylesheet, { memo: true, maxDepth: 1 });
    const given = compileJsltStylesheet(stylesheet, { memo: true, maxDepth: 1 });
    assert.throws(() => plain(data), { code: 'JT2001' });
    assert.throws(() => given(data, undefined, {}), { code: 'JT2001' });
    // a selector run as a path query, past maxDepth before its mode's pre-pass is built
    const query = [
      { match: '$', body: { $apply: ['$.a', 'm'] } },
      { match: '$.a', mode: 'm', body: { $apply: ['$[?@ == 1]', 'n'] } },
      { match: '$.a.b', mode: 'n', body: 'b' },
    ];
    for (const options of [undefined, {}]) {
      assert.throws(() => compileJsltStylesheet(query, { memo: true, maxDepth: 1 })(data, undefined, options),
        { code: 'JT2001', message: /dispatch depth 2 exceeded maxDepth 1/ });
    }
  });

  it('leaves the memo warm for a later call that matches whole', function () {
    let reads = 0;
    const item = (i) => new Proxy({ id: i, label: `item ${i}`, done: false }, {
      get(target, key) {
        if (key === 'label')
          reads++;
        return target[/** @type {'id'} */ (key)];
      },
    });
    const transform = compileJsltStylesheet(VIEW.slice(1), { memo: true });
    let data = { items: Array.from({ length: 100 }, (_, i) => item(i)) };
    let output = transform(data, undefined, {});
    for (let frame = 0; frame < 5; frame++) {
      const items = data.items.slice();
      items[frame] = item(frame);
      const next = { items };
      output = transform(next, undefined, { previous: data, changedPaths: [`/items/${frame}`] });
      data = next;
    }
    const before = output;
    const items = data.items.slice();
    items[50] = item(50);
    const next = { items };
    reads = 0;
    const whole = transform(next, undefined, { previous: data, changedPaths: null });
    // one body evaluated (the replaced item); every other answered by its memo
    assert.strictEqual(reads, 1);
    for (let i = 0; i < 100; i++) {
      if (i !== 50)
        assert.strictEqual(whole[2 + i], before[2 + i]);
    }
  });

  it('retires memo entries a long run of reusing calls stops using', function () {
    let reads = 0;
    const entry = (v) => new Proxy({ v }, {
      get(target, key) {
        if (key === 'v')
          reads++;
        return target[/** @type {'v'} */ (key)];
      },
    });
    const stylesheet = [
      { match: '$', body: { $apply: '$.byId.*' } },
      { match: '$.byId.*', body: { v: '$.v' } },
    ];
    const transform = compileJsltStylesheet(stylesheet, { memo: true });
    let data = { byId: { kept: entry(0) } };
    transform(data, undefined, {});
    for (let i = 0; i < 1100; i++) {
      // each frame adds a member and removes the previous frame's one
      const byId = { kept: data.byId.kept, [`k${i}`]: entry(i) };
      const changedPaths = [`/byId/k${i}`, ...(i === 0 ? [] : [`/byId/k${i - 1}`])];
      const next = { byId };
      transform(next, undefined, { previous: data, changedPaths });
      data = next;
    }
    reads = 0;
    transform({ byId: { kept: data.byId.kept } }, undefined, { previous: data, changedPaths: null });
    // the kept member's entry retired: its body is evaluated again
    assert.strictEqual(reads, 1);
  });
});

describe('JSLT memo eligibility: a match path reading an ancestor', function () {
  /** @param {any} stylesheet @param {any[]} frames */
  function bothWays(stylesheet, frames) {
    const memo = compileJsltStylesheet(stylesheet, { memo: true });
    const plain = compileJsltStylesheet(stylesheet);
    return frames.map((frame) => [memo(frame), plain(frame)]);
  }

  it('a filter above the last segment is re-read, not memoized', function () {
    const b = { c: 1 };
    const [, [memo, plain]] = bothWays([
      { match: '$.a.b', body: { kids: { $apply: '$.*' } } },
      { match: '$[?@.flag == true].b.c', body: 'FLAGGED' },
    ], [{ a: { flag: false, b } }, { a: { flag: true, b } }]);
    assert.deepStrictEqual(memo, { a: { flag: true, b: { kids: 'FLAGGED' } } });
    assert.deepStrictEqual(memo, plain);
  });

  it('a negative index above the last segment is re-read after an append', function () {
    const r0 = { cells: [1] };
    const [, [memo, plain]] = bothWays([
      { match: '$.rows[*]', body: { cells: { $apply: '$.cells[*]' } } },
      { match: '$.rows[-1].cells[*]', body: 'LAST' },
    ], [{ rows: [r0] }, { rows: [r0, { cells: [2] }] }]);
    assert.deepStrictEqual(memo, { rows: [{ cells: 1 }, { cells: 'LAST' }] });
    assert.deepStrictEqual(memo, plain);
  });

  it('a negative slice bound above the last segment is re-read after an append', function () {
    const r0 = { cells: [1] };
    const [, [memo, plain]] = bothWays([
      { match: '$.rows[*]', body: { cells: { $apply: '$.cells[*]' } } },
      { match: '$.rows[-1:].cells[*]', body: 'LAST' },
    ], [{ rows: [r0] }, { rows: [r0, { cells: [2] }] }]);
    assert.deepStrictEqual(memo, { rows: [{ cells: 1 }, { cells: 'LAST' }] });
    assert.deepStrictEqual(memo, plain);
  });

  it('a filter on the parent of a location a body dispatches itself is re-read', function () {
    const b = { c: 1 };
    const [, [memo, plain]] = bothWays([
      { match: '$.a.b', body: { $apply: ['$', 'm'] } },
      { match: '$[?@.flag == true].b', mode: 'm', body: 'FLAGGED' },
      { match: '$..*', mode: 'm', priority: -1, body: 'plain' },
    ], [{ a: { flag: false, b } }, { a: { flag: true, b } }]);
    assert.deepStrictEqual(memo, { a: { flag: true, b: 'FLAGGED' } });
    assert.deepStrictEqual(memo, plain);
  });

  it('a last segment\'s negative index is re-read where a body dispatches itself', function () {
    const r0 = { v: 0 };
    const [, [memo, plain]] = bothWays([
      { match: '$.rows[*]', body: { $apply: ['$', 'm'] } },
      { match: '$.rows[-1]', mode: 'm', body: 'LAST' },
      { match: '$.rows[*]', mode: 'm', priority: -1, body: 'row' },
    ], [{ rows: [r0] }, { rows: [r0, { v: 1 }] }]);
    assert.deepStrictEqual(memo, { rows: ['row', 'LAST'] });
    assert.deepStrictEqual(memo, plain);
  });

  it('still memoizes a filter on the last segment and a negative index below a row', function () {
    let reads = 0;
    const stylesheet = [
      { match: '$.rows[*]', body: { cells: [{ $apply: '$.cells[*]' }] } },
      { match: '$.rows[*].cells[?@.v > 0]', body: { pos: '$.v' } },
      { match: '$.rows[*].cells[-1]', priority: -1, body: { last: '$.v' } },
      { match: '$.rows[*].cells[*]', priority: -2, body: { v: '$.v' } },
    ];
    const cell = (v) => new Proxy({ v }, {
      get(target, key) {
        if (key === 'v')
          reads++;
        return target[/** @type {'v'} */ (key)];
      },
    });
    const rows = Array.from({ length: 10 }, (_, r) => ({ cells: [cell(r), cell(-r)] }));
    const next = rows.slice();
    next[3] = { cells: [cell(3), cell(-3)] };
    const readsOf = (options) => {
      const transform = compileJsltStylesheet(stylesheet, options);
      transform({ rows });
      reads = 0;
      transform({ rows: next });
      return reads;
    };
    // the filter reads all 20 cells; the bodies read the replaced row's
    // two cells under the memo (the other rows hit it), all 20 without
    assert.strictEqual(readsOf({ memo: true }), 22);
    assert.strictEqual(readsOf({}), 40);
  });
});

//#region differential

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const escapeSegment = (key) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const NAMES = ['done', 'label', 'on', 'flag', 'price', 'x', '0', "it's", 'items', 'cells'];

/** A random value, often item- or row-shaped. */
function randomValue(next) {
  const n = Math.floor(next() * 9);
  switch (Math.floor(next() * 8)) {
    case 0: return n;
    case 1: return next() < 0.5;
    case 2: return `t${n}`;
    case 3: return { id: n, label: `l${n}`, done: next() < 0.5, price: n };
    case 4: return { cells: [{ v: n, on: next() < 0.5 }, { v: -n }] };
    case 5: return [{ id: n, done: true }, n];
    case 6: return { flag: next() < 0.5, b: { c: n }, items: [n] };
    default: return null;
  }
}

function locations(value, pointer, out) {
  out.push({ pointer, value });
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value))
      locations(value[key], `${pointer}/${escapeSegment(key)}`, out);
  }
  return out;
}

/** One random RFC 6902 operation on `doc`, never the root. */
function randomOp(next, doc) {
  const all = locations(doc, '', []).filter((l) => l.pointer !== '');
  const pick = (list) => list[Math.floor(next() * list.length)];
  const containers = locations(doc, '', []).filter((l) => typeof l.value === 'object' && l.value !== null);
  const kind = next();
  if (kind < 0.45 && all.length !== 0)
    return { op: 'replace', path: pick(all).pointer, value: randomValue(next) };
  if (kind < 0.6 && all.length !== 0)
    return { op: 'remove', path: pick(all).pointer };
  const into = pick(containers);
  const slot = Array.isArray(into.value)
    ? `${into.pointer}/${next() < 0.5 ? '-' : Math.floor(next() * (into.value.length + 1))}`
    : `${into.pointer}/${escapeSegment(pick(NAMES))}`;
  if (kind < 0.85 || all.length === 0)
    return { op: 'add', path: slot, value: randomValue(next) };
  const from = pick(all).pointer;
  if (slot.startsWith(from))
    return { op: 'add', path: slot, value: randomValue(next) };
  return { op: kind < 0.93 ? 'move' : 'copy', from, path: slot };
}

function outcome(run) {
  try {
    return { value: run() };
  }
  catch (error) {
    return { code: error.code, message: error.message };
  }
}

const ITEM = (on) => ({ id: 1, label: 'a', done: on, price: 3 });
const INPUT = {
  items: [ITEM(true), ITEM(false), { id: 2, label: 'b', done: false }, ITEM(true)],
  rows: [{ cells: [{ v: 1, on: true }, { v: 2 }] }, { cells: [{ v: 3 }] }, { cells: [] }],
  list: { on: false, items: [1, 2, 3] },
  a: { flag: false, b: { c: 1 } },
  byId: { x: ITEM(false), "it's": ITEM(true) },
};

// Memoizable stylesheets over the shapes output reuse distinguishes.
const SHEETS = {
  list: [
    { match: '$', body: ['ul', {}, { $apply: '$.items[*]' }] },
    { match: '$.items[?@.done == true]', body: ['li', { class: 'done' }, '$.label'] },
    { match: '$.items[*]', priority: -1, body: ['li', {}, '$.label'] },
  ],
  lastItem: [
    { match: '$', body: { $apply: '$.items[*]' } },
    { match: '$.items[-1]', body: { last: '$.id' } },
    { match: '$.items[0:2]', body: { head: '$.id' } },
    { match: '$.items[*]', priority: -1, body: { id: '$.id' } },
  ],
  rows: [
    { match: '$', body: { rows: [{ $apply: '$.rows[*]' }], keyed: [{ $apply: '$.byId.*' }] } },
    { match: '$.rows[*]', body: { cells: [{ $apply: '$.cells[*]' }] } },
    { match: '$.rows[*].cells[?@.on == true]', body: { on: '$.v' } },
    { match: '$.rows[*].cells[-1]', priority: -1, body: { last: '$.v' } },
    { match: '$.rows[*].cells[*]', priority: -2, body: { v: '$.v' } },
    { match: '$.byId.*', body: { k: '$.label' } },
  ],
  share: [
    { match: '$.items[?@.done == true]', body: { mark: 'x', id: '$.id' } },
    { match: '$..price', body: { price: '$' } },
    { match: '$.rows[*].cells[*]', body: { cell: '$.v' } },
  ],
  fresh: {
    $jslt: '0.1',
    unmatched: 'fresh',
    rules: [
      { match: '$.items[*]', body: { id: '$.id' } },
      { match: '$.a.b', body: { kids: [{ $apply: '$.*' }] } },
      { match: '$[?@.flag == true].b.c', body: 'FLAGGED' },
    ],
  },
  ancestor: [
    { match: '$', body: { l: [{ $apply: '$.list.items[*]' }], a: [{ $apply: '$.a.b' }] } },
    { match: '$[?@.on == true].items[*]', body: 'on' },
    { match: '$.list.items[*]', priority: -1, body: 'off' },
    { match: '$.a.b', body: { kids: [{ $apply: '$.*' }] } },
    { match: '$[?@.flag == true].b.c', body: 'FLAGGED' },
  ],
  // modes sharing one pre-pass (the same match paths), a mode that does not
  modes: [
    { match: '$', body: { a: [{ $apply: ['$.items[*]', 'a'] }], b: [{ $apply: ['$.items[*]', 'b'] }], c: [{ $apply: ['$.items[*]', 'c'] }] } },
    { match: '$.items[?@.done == true]', mode: 'a', body: { a: '$.id' } },
    { match: '$.items[*]', mode: 'a', priority: -1, body: { a: '$.label' } },
    { match: '$.items[?@.done == true]', mode: 'b', body: { b: '$.label' } },
    { match: '$.items[*]', mode: 'b', priority: -1, body: { b: { $apply: ['$.label', 'a'] } } },
    { match: '$.items[*]', mode: 'c', body: { c: { $apply: ['$.label', 't'] } } },
    { match: '$..label', mode: 't', body: 'T' },
  ],
  // a mode of schema rules only, reached from a path rule
  schema: [
    { match: '$', body: { $apply: '$.items[*]' } },
    { match: '$.items[*]', body: { s: [{ $apply: ['$.*', 's'] }] } },
    { match: { schema: { type: 'boolean' } }, mode: 's', body: 'bool' },
    { match: { schema: { type: 'number' } }, mode: 's', body: { $mul: ['$', 10] } },
  ],
  selfApply: [
    { match: '$', body: { $apply: '$.items[*]' } },
    { match: '$.items[*]', body: { $apply: ['$', 'm'] } },
    { match: '$.items[-1]', mode: 'm', body: 'LAST' },
    { match: '$.items[*]', mode: 'm', priority: -1, body: { m: '$.id' } },
  ],
  queries: [
    { match: '$', body: { f: [{ $apply: '$.items[?@.done == true]' }], d: [{ $apply: '$..price' }], w: [{ $apply: '$.byId[*]' }] } },
    { match: '$..price', body: { p: '$' } },
    { match: '$.items[*]', body: { i: '$.id' } },
    { match: '$.byId.*', body: { k: '$.label' } },
  ],
};

/** A type-test compiler counting every test a schema rule makes. */
function schemaCounter() {
  const box = { calls: 0 };
  /** @param {any} schema */
  box.compileTypeTest = (schema) => (value) => {
    box.calls++;
    return schema.type === 'number' ? typeof value === 'number' : typeof value === schema.type;
  };
  return box;
}

// every path rule also carries a schema the counting compiler always passes
/** @param {any} sheet */
function counted(sheet) {
  const always = { $always: true };
  const rules = Array.isArray(sheet) ? sheet : sheet.rules;
  const mapped = rules.map((rule) => (typeof rule.match === 'string'
    ? { ...rule, match: { path: rule.match, schema: always } } : rule));
  return Array.isArray(sheet) ? mapped : { ...sheet, rules: mapped };
}

const FRAMES = 40;
const RUNS = 6;

describe('JSLT output reuse: a differential against a plain transform', function () {
  for (const [name, sheet] of Object.entries(SHEETS)) {
    it(name, function () {
      let saved = 0;
      for (let run = 0; run < RUNS; run++) {
        const next = mulberry32(run * 7919 + name.length);
        const reusedCount = schemaCounter();
        const wholeCount = schemaCounter();
        const wrap = (box) => (schema) => (schema.$always ? (() => { box.calls++; return true; }) : box.compileTypeTest(schema));
        const reused = compileJsltStylesheet(counted(sheet), { memo: true, compileTypeTest: wrap(reusedCount) });
        const memoWhole = compileJsltStylesheet(counted(sheet), { memo: true, compileTypeTest: wrap(wholeCount) });
        const plain = compileJsltStylesheet(sheet, { compileTypeTest: schemaCounter().compileTypeTest });
        let doc = structuredClone(INPUT);
        let values = 0;
        let previous;
        let changedPaths = null;
        for (let frame = 0; frame < FRAMES; frame++) {
          const input = doc;
          const expected = outcome(() => plain(input));
          if ('value' in expected)
            values++;
          const before = { reused: reusedCount.calls, whole: wholeCount.calls };
          assert.deepStrictEqual(outcome(() => memoWhole(input)), expected, `memo, run ${run}, frame ${frame}`);
          assert.deepStrictEqual(outcome(() => reused(input, undefined, { previous, changedPaths })), expected,
            `reused, run ${run}, frame ${frame}`);
          saved += (wholeCount.calls - before.whole) - (reusedCount.calls - before.reused);
          previous = input;
          const ops = [randomOp(next, doc)];
          if (next() < 0.3)
            ops.push(randomOp(next, doc));
          try {
            const applied = applyJSONPatch(doc, ops, { changes: true });
            doc = applied.doc;
            changedPaths = next() < 0.05 ? null : applied.changes;
          }
          catch {
            changedPaths = [];
          }
        }
        assert.ok(values > FRAMES / 2, `${name}: run ${run} answered ${values} of ${FRAMES} frames`);
      }
      // the dispatches output reuse saved over the plain transform's memo
      assert.ok(saved > 0, `${name}: no dispatch saved`);
    });
  }
});

//#endregion
