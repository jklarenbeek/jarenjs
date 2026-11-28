//@ts-check
// A transform told what changed since the previous one (`{ previous,
// changedPaths }`) re-matches only where a changed path reaches and
// answers what a transform without them answers: pinned on the shapes
// whose matches a change moves outside the changed path (an append under
// a negative index or slice, a filter on an ancestor, a location that
// held no match), on the inputs that reuse nothing, and by a differential
// over the matcher corpus under random copy-on-write and in-place edits.
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { compileJsltStylesheet } from '@jarenjs/json/jslt';
import { applyJSONPatch } from '@jarenjs/json/patch';
import { CASES, INPUTS, OPTION_SETS, compileTypeTest } from './matcher-corpus.js';

/** Items whose `on` member counts the reads a match-path filter makes. */
function counted(n, on) {
  const counter = { reads: 0 };
  const item = (i, value) => new Proxy({ id: i, on: value }, {
    get(target, key) {
      if (key === 'on')
        counter.reads++;
      return target[/** @type {'id'} */ (key)];
    },
  });
  const items = Array.from({ length: n }, (_, i) => item(i, on(i)));
  return { counter, item, data: { items } };
}

/** A copy-on-write replace of item `i` of `data.items`. */
function withItem(data, i, value) {
  const items = data.items.slice();
  items[i] = value;
  return { ...data, items };
}

describe('JSLT pre-pass reuse from changed paths', function () {
  it('re-matches only the changed item of a copy-on-write frame', function () {
    const stylesheet = [{ match: '$.items[?@.on == true]', body: 'hit' }];
    const transform = compileJsltStylesheet(stylesheet, { memo: true });
    const { counter, item, data } = counted(64, (i) => i % 2 === 0);
    transform(data, undefined, { previous: undefined, changedPaths: null });
    assert.strictEqual(counter.reads, 64);
    const next = withItem(data, 7, item(7, true));
    counter.reads = 0;
    const out = transform(next, undefined, { previous: data, changedPaths: ['/items/7'] });
    assert.strictEqual(counter.reads, 1);
    assert.strictEqual(out.items[7], 'hit');
    assert.strictEqual(out.items[9], next.items[9]);
    assert.strictEqual(out.items[8], 'hit');
  });

  it('matches whole when nothing can be reused', function () {
    const stylesheet = [{ match: '$.items[?@.on == true]', body: 'hit' }];
    const fallbacks = [
      ['no previous transform named', () => ({ previous: { items: [] }, changedPaths: [] })],
      ['unknown changes', (data) => ({ previous: data, changedPaths: null })],
      ['the root changed', (data) => ({ previous: data, changedPaths: ['/items/3', ''] })],
      ['a path that is no JSON Pointer', (data) => ({ previous: data, changedPaths: ['items/3'] })],
      ['an escape RFC 6901 refuses', (data) => ({ previous: data, changedPaths: ['/items/~2'] })],
      ['changed paths that are no array', (data) => ({ previous: data, changedPaths: '/items/3' })],
      ['an array index that is not canonical', (data) => ({ previous: data, changedPaths: ['/items/03'] })],
    ];
    fallbacks.push(['(control) the previous input, one changed path', (data) => ({ previous: data, changedPaths: ['/items/3'] })]);
    for (const [name, optionsOf] of fallbacks) {
      const transform = compileJsltStylesheet(stylesheet);
      const { counter, item, data } = counted(16, (i) => i === 0);
      transform(data, undefined, {});
      const next = withItem(data, 3, item(3, true));
      counter.reads = 0;
      const out = transform(next, undefined, optionsOf(data));
      assert.strictEqual(counter.reads, name.startsWith('(control)') ? 1 : 16, name);
      assert.strictEqual(out.items[3], 'hit', name);
    }
  });

  it('answers a transform without options after reusing nothing from it', function () {
    const transform = compileJsltStylesheet([{ match: '$.items[?@.on == true]', body: 'hit' }]);
    const { counter, item, data } = counted(8, (i) => i === 0);
    transform(data, undefined, {});
    const other = withItem(data, 1, item(1, true));
    // a transform without options keeps nothing and drops nothing
    assert.strictEqual(transform(other).items[1], 'hit');
    const next = withItem(data, 2, item(2, true));
    counter.reads = 0;
    const out = transform(next, undefined, { previous: data, changedPaths: ['/items/2'] });
    assert.strictEqual(counter.reads, 1);
    assert.deepStrictEqual(out.items.map((x) => x === 'hit'), [true, false, true, false, false, false, false, false]);
  });

  it('keeps nothing from a transform that threw', function () {
    const transform = compileJsltStylesheet([
      { match: '$.items[?@.on == true]', body: 'hit' },
      { match: '$.items[?@.on == 2]', body: { $mul: ['$.id', 'x'] } },
    ]);
    const { counter, item, data } = counted(8, (i) => i === 0);
    transform(data, undefined, {});
    const bad = withItem(data, 4, item(4, 2));
    assert.throws(() => transform(bad, undefined, { previous: data, changedPaths: ['/items/4'] }), { code: 'JT2004' });
    // the matches the throwing transform patched toward `bad` are gone:
    // naming the input before it matches whole
    const next = withItem(data, 5, item(5, true));
    counter.reads = 0;
    let out = transform(next, undefined, { previous: data, changedPaths: ['/items/5'] });
    // both rules' filters read every item again
    assert.strictEqual(counter.reads, 16);
    assert.strictEqual(out.items[5], 'hit');
    assert.strictEqual(out.items[4], next.items[4]);
    // and the input it threw on was never kept
    assert.throws(() => transform(bad, undefined, { previous: next, changedPaths: ['/items/4', '/items/5'] }), { code: 'JT2004' });
    const fixed = withItem(bad, 4, item(4, true));
    counter.reads = 0;
    out = transform(fixed, undefined, { previous: bad, changedPaths: ['/items/4'] });
    assert.strictEqual(counter.reads, 16);
    assert.strictEqual(out.items[4], 'hit');
  });

  it('re-matches the siblings an append moves a negative index or slice to', function () {
    const transform = compileJsltStylesheet([
      { match: '$.items[-1]', body: 'last' },
      { match: '$.items[-3:-1]', body: 'near' },
      { match: '$.items[0]', body: 'first' },
    ]);
    const data = { items: [0, 1, 2, 3] };
    assert.deepStrictEqual(transform(data, undefined, {}), { items: ['first', 'near', 'near', 'last'] });
    const appended = applyJSONPatch(data, [{ op: 'add', path: '/items/-', value: 4 }], { changes: true });
    assert.deepStrictEqual(appended.changes, ['/items/4']);
    const out = transform(appended.doc, undefined, { previous: data, changedPaths: appended.changes });
    assert.deepStrictEqual(out, { items: ['first', 1, 'near', 'near', 'last'] });
  });

  it('an append under a negative index re-matches only the elements it moves', function () {
    const transform = compileJsltStylesheet([
      { match: '$.items[?@.on == true]', body: 'hit' },
      { match: '$.items[-1]', body: 'last' },
      { match: '$.items[-3]', body: 'third' },
    ]);
    const { counter, item, data } = counted(8, (i) => i === 0);
    transform(data, undefined, {});
    const appended = { items: [...data.items, item(8, false), item(9, true)] };
    counter.reads = 0;
    const out = transform(appended, undefined, { previous: data, changedPaths: ['/items/8', '/items/9'] });
    // the two new items, and items 5 and 7 (`[-3]` and `[-1]` at the
    // previous length; item 7 is `[-3]` at the new one), each read once;
    // a later rule outranks an earlier one of equal priority
    assert.strictEqual(counter.reads, 4);
    assert.deepStrictEqual(out.items.map((x) => typeof x === 'string' ? x : x.id),
      ['hit', 1, 2, 3, 4, 5, 6, 'third', 8, 'last']);
    const shorter = { items: appended.items.slice(0, 7) };
    counter.reads = 0;
    // a removal the patch engine would name as the array: named as the
    // elements instead, items 6 and 4 move
    const again = transform(shorter, undefined, { previous: appended, changedPaths: ['/items/7', '/items/8', '/items/9'] });
    assert.strictEqual(counter.reads, 2);
    assert.deepStrictEqual(again.items.map((x) => typeof x === 'string' ? x : x.id),
      ['hit', 1, 2, 3, 'third', 5, 'last']);
  });

  it('an array whose length moved under a slice is matched whole', function () {
    const transform = compileJsltStylesheet([
      { match: '$.items[?@.on == true]', body: 'hit' },
      { match: '$.items[-2:]', body: 'tail' },
    ]);
    const { counter, item, data } = counted(8, (i) => i === 0);
    transform(data, undefined, {});
    const appended = { items: [...data.items, item(8, false)] };
    counter.reads = 0;
    const out = transform(appended, undefined, { previous: data, changedPaths: ['/items/8'] });
    assert.strictEqual(counter.reads, 9);
    assert.deepStrictEqual(out.items.slice(6).map((x) => typeof x === 'string' ? x : x.id), [6, 'tail', 'tail']);
  });

  it('walks the elements past an array\'s previous end, named or not', function () {
    const transform = compileJsltStylesheet([{ match: '$.items[*].v', body: { $mul: ['$', 10] } }]);
    const data = { items: [{ v: 1 }, { v: 2 }] };
    transform(data, undefined, {});
    const shorter = { items: [data.items[0]] };
    assert.deepStrictEqual(transform(shorter, undefined, { previous: data, changedPaths: ['/items/1'] }),
      { items: [{ v: 10 }] });
    const longer = { items: [...shorter.items, { v: 3 }, { v: 4 }] };
    assert.deepStrictEqual(transform(longer, undefined, { previous: shorter, changedPaths: ['/items/1'] }),
      { items: [{ v: 10 }, { v: 30 }, { v: 40 }] });
  });

  it('records an append: the next frame re-matches only its own change', function () {
    const transform = compileJsltStylesheet([{ match: '$.items[?@.on == true]', body: 'hit' }]);
    const { counter, item, data } = counted(8, (i) => i === 0);
    transform(data, undefined, {});
    const appended = { items: [...data.items, item(8, true)] };
    counter.reads = 0;
    assert.strictEqual(transform(appended, undefined, { previous: data, changedPaths: ['/items/8'] }).items[8], 'hit');
    assert.strictEqual(counter.reads, 1);
    const next = withItem(appended, 3, item(3, true));
    counter.reads = 0;
    const out = transform(next, undefined, { previous: appended, changedPaths: ['/items/3'] });
    assert.strictEqual(counter.reads, 1);
    assert.deepStrictEqual(out.items.map((x) => x === 'hit'), [true, false, false, true, false, false, false, false, true]);
  });

  it('re-matches below an ancestor whose filter a change flips', function () {
    // the wildcard rule keeps a node at every item: the flip changes the
    // states alive there, not whether a node exists
    const transform = compileJsltStylesheet([
      { match: '$.items[*].rows[*]', body: 'r' },
      { match: '$.items[?@.on == true].rows[*]', body: 'row' },
    ]);
    const data = { items: [{ on: false, rows: [1, 2] }, { on: true, rows: [3] }] };
    assert.deepStrictEqual(transform(data, undefined, {}),
      { items: [{ on: false, rows: ['r', 'r'] }, { on: true, rows: ['row'] }] });
    const flipped = applyJSONPatch(data, [{ op: 'replace', path: '/items/0/on', value: true },
      { op: 'replace', path: '/items/1/on', value: false }], { changes: true });
    assert.deepStrictEqual(transform(flipped.doc, undefined, { previous: data, changedPaths: flipped.changes }),
      { items: [{ on: true, rows: ['row', 'row'] }, { on: false, rows: ['r'] }] });
  });

  it('walks a changed location that held no match', function () {
    const transform = compileJsltStylesheet([{ match: '$.groups[*].items[?@.on == true]', body: 'hit' }]);
    const data = { groups: [{ items: [{ on: false }] }, { items: [{ on: true }] }] };
    transform(data, undefined, {});
    const next = applyJSONPatch(data, [{ op: 'replace', path: '/groups/0/items/0/on', value: true },
      { op: 'add', path: '/groups/0/items/-', value: { on: true } }], { changes: true });
    assert.deepStrictEqual(transform(next.doc, undefined, { previous: data, changedPaths: next.changes }),
      { groups: [{ items: ['hit', 'hit'] }, { items: ['hit'] }] });
  });

  it('follows added and removed members', function () {
    const transform = compileJsltStylesheet([{ match: '$.byId.*.v', body: { $mul: ['$', 2] } }]);
    const data = { byId: { a: { v: 1 }, b: { v: 2 } } };
    transform(data, undefined, {});
    const next = applyJSONPatch(data, [{ op: 'remove', path: '/byId/a' },
      { op: 'add', path: '/byId/c~1d', value: { v: 5 } }], { changes: true });
    assert.deepStrictEqual(transform(next.doc, undefined, { previous: data, changedPaths: next.changes }),
      { byId: { b: { v: 4 }, 'c/d': { v: 10 } } });
  });

  it('answers right for an input mutated in place whose changes are named', function () {
    const transform = compileJsltStylesheet([{ match: '$.items[?@.on == true].label', body: { $concat: ['*', '$'] } }]);
    const data = { items: [{ on: true, label: 'a' }, { on: false, label: 'b' }, { on: true, label: 'c' }] };
    transform(data, undefined, {});
    const { doc, changes } = applyJSONPatch(data, [{ op: 'replace', path: '/items/1/on', value: true },
      { op: 'replace', path: '/items/0/on', value: false }], { mutate: true, changes: true });
    assert.strictEqual(doc, data);
    assert.deepStrictEqual(transform(doc, undefined, { previous: data, changedPaths: changes }),
      { items: [{ on: false, label: 'a' }, { on: true, label: '*b' }, { on: true, label: '*c' }] });
  });

  it('matches a mode again whose filter reads the root', function () {
    const transform = compileJsltStylesheet([
      { match: '$.items[*].v', body: 'v' },
      { match: '$.items[?@.v == $.pick]', body: 'picked' },
    ]);
    const data = { pick: 1, items: [{ v: 1 }, { v: 2 }] };
    assert.deepStrictEqual(transform(data, undefined, {}), { pick: 1, items: ['picked', { v: 'v' }] });
    const next = applyJSONPatch(data, [{ op: 'replace', path: '/pick', value: 2 }], { changes: true });
    assert.deepStrictEqual(transform(next.doc, undefined, { previous: data, changedPaths: next.changes }),
      { pick: 2, items: [{ v: 'v' }, 'picked'] });
  });

  it('matches a mode again whose filter calls a host function', function () {
    const calls = [];
    const pathFunctions = {
      on: { params: ['value'], returns: 'logical', evaluate: (v) => { calls.push(v); return v === true; } },
    };
    const transform = compileJsltStylesheet([{ match: '$.items[?on(@.on)]', body: 'hit' }], { pathFunctions });
    const data = { items: [{ on: false }, { on: false }, { on: true }] };
    transform(data, undefined, {});
    const next = applyJSONPatch(data, [{ op: 'replace', path: '/items/0/on', value: true }], { changes: true });
    calls.length = 0;
    assert.deepStrictEqual(transform(next.doc, undefined, { previous: data, changedPaths: next.changes }),
      { items: ['hit', { on: false }, 'hit'] });
    assert.strictEqual(calls.length, 3);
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
const NAMES = ['price', 'title', 'b', '0', 'on', "it's", 'x', 'k3', 'list', 'a', 'isbn', 'category'];

function randomValue(next) {
  const n = Math.floor(next() * 20);
  switch (Math.floor(next() * 7)) {
    case 0: return n;
    case 1: return next() < 0.5 ? 'fiction' : `t${n}`;
    case 2: return next() < 0.5 ? true : null;
    case 3: return { price: n, title: `t${n}` };
    case 4: return [n, { price: n, b: n }];
    case 5: return { b: n, x: { price: n }, list: [n, n + 1] };
    default: return { category: 'fiction', isbn: 'i', price: n };
  }
}

/** Every location of a JSON value: its pointer and its value. */
function locations(value, pointer, out) {
  out.push({ pointer, value });
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value))
      locations(value[key], `${pointer}/${escapeSegment(key)}`, out);
  }
  return out;
}

/** One random RFC 6902 operation on `doc`. */
function randomOp(next, doc) {
  const all = locations(doc, '', []);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const at = pick(all);
  const containers = all.filter((l) => typeof l.value === 'object' && l.value !== null);
  const kind = next();
  if (kind < 0.05)
    return { op: 'replace', path: '', value: randomValue(next) };
  if (kind < 0.4 && at.pointer !== '')
    return { op: 'replace', path: at.pointer, value: randomValue(next) };
  if (kind < 0.55 && at.pointer !== '')
    return { op: 'remove', path: at.pointer };
  if (containers.length !== 0) {
    const into = pick(containers);
    const slot = Array.isArray(into.value)
      ? `${into.pointer}/${next() < 0.5 ? '-' : Math.floor(next() * (into.value.length + 1))}`
      : `${into.pointer}/${escapeSegment(pick(NAMES))}`;
    if (kind < 0.8)
      return { op: 'add', path: slot, value: randomValue(next) };
    if (at.pointer !== '' && !into.pointer.startsWith(at.pointer))
      return { op: kind < 0.9 ? 'move' : 'copy', from: at.pointer, path: slot };
  }
  return { op: 'replace', path: at.pointer, value: randomValue(next) };
}

// Every input container by reference, named by its first location.
function inputRefs(value, path, refs) {
  if (typeof value !== 'object' || value === null || refs.has(value))
    return refs;
  refs.set(value, path);
  for (const key of Object.keys(value))
    inputRefs(value[key], `${path}/${key}`, refs);
  return refs;
}

// The output with every container returned from the input by reference
// replaced by that input location.
function described(value, refs) {
  if (typeof value !== 'object' || value === null)
    return value;
  if (refs.has(value))
    return { shared: refs.get(value) };
  if (Array.isArray(value))
    return value.map((item) => described(item, refs));
  const out = {};
  for (const key of Object.keys(value))
    Object.defineProperty(out, key, { value: described(value[key], refs), enumerable: true });
  return out;
}

function outcome(run, input) {
  try {
    return { value: described(run(), inputRefs(input, '', new Map())) };
  }
  catch (error) {
    return { code: error.code, message: error.message };
  }
}

// Each path rule's body replaced by a record of its location that goes on
// dispatching the children: every location a rule matches shows.
function probeOf(stylesheet) {
  if (!Array.isArray(stylesheet))
    return null;
  return stylesheet.map((rule, i) => ({ ...rule, body: { r: i, at: '$path', c: [{ $apply: '$.*' }] } }));
}

const FRAMES = 24;

describe('JSLT pre-pass reuse: a differential over the matcher corpus', function () {
  let seed = 1;
  for (const testCase of CASES) {
    const stylesheets = [testCase.stylesheet, probeOf(testCase.stylesheet)].filter((s) => s !== null);
    const optionSets = (testCase.options ?? [{}]).flatMap((own) => OPTION_SETS.map((set) => ({ ...own, ...set })));
    for (const options of optionSets) {
      it(`${testCase.name} ${JSON.stringify(options)}`, function () {
        for (const stylesheet of stylesheets) {
          for (let k = 0; k < INPUTS.length; k++) {
            const next = mulberry32(seed++);
            const reused = compileJsltStylesheet(stylesheet, { compileTypeTest, ...options });
            const whole = compileJsltStylesheet(stylesheet, { compileTypeTest, ...options });
            let doc = structuredClone(INPUTS[k]);
            let previous;
            let changedPaths = null;
            // a copy shares its subtree with the source: an in-place write
            // to one would change the other, which no changed path names
            let aliased = false;
            for (let frame = 0; frame < FRAMES; frame++) {
              const input = doc;
              const expected = outcome(() => whole(input, testCase.externals), input);
              const actual = outcome(() => reused(input, testCase.externals, { previous, changedPaths }), input);
              assert.deepStrictEqual(actual, expected, `input ${k}, frame ${frame}`);
              previous = input;
              const ops = [randomOp(next, doc)];
              if (next() < 0.3)
                ops.push(randomOp(next, doc));
              const mutate = !aliased && next() < 0.25;
              aliased ||= ops.some((op) => op.op === 'copy');
              try {
                const applied = applyJSONPatch(doc, ops, { changes: true, mutate });
                doc = applied.doc;
                changedPaths = applied.changes;
              }
              catch {
                // an operation the document refuses (a move into its own
                // subtree, a shifted index): unchanged copied on write, but
                // an in-place patch may have written its first operations
                changedPaths = mutate ? null : [];
              }
            }
          }
        }
      });
    }
  }
});

//#endregion
