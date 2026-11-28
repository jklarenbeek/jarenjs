//@ts-check
// The view stylesheet is told what changed since its previous run: the
// committed transitions' changed paths (coalesced across transitions),
// so its match pre-pass re-matches only there and its rule dispatch
// answers every sibling no changed path reaches with the output it kept
// for it. A whole-state transition, a viewModel, a run no transition
// preceded and a backlog past the cap match the whole state again; every
// frame answers what a transform of the state without changed paths
// answers.
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { createApp } from '@jarenjs/app';
import { compileJsltStylesheet } from '@jarenjs/json/jslt';

const sync = (flush) => flush();

const VIEW = [
  { match: '$', body: ['ul', {}, { $apply: '$.items[*]' }] },
  { match: '$.items[?@.on == true]', body: ['li', { class: 'on' }, '$.label'] },
  { match: '$.items[-1]', priority: -1, body: ['li', { class: 'last' }, '$.label'] },
  { match: '$.items[*]', priority: -2, body: ['li', {}, '$.label'] },
];

// the list view without the rule a negative index selects (an append
// moves `[-1]` to another element, re-matching the previous last one)
const PLAIN_VIEW = VIEW.filter((rule) => rule.match !== '$.items[-1]');

const at = (field) => ({ $concat: ['/items/', { $string: '$payload.i' }, field] });
const ACTIONS = {
  set: { patch: [{ op: 'replace', path: at('/on'), value: '$payload.on' }] },
  label: { patch: [{ op: 'replace', path: at('/label'), value: '$payload.label' }] },
  append: { patch: [{ op: 'add', path: '/items/-', value: { on: '$payload.on', label: '$payload.label' } }] },
  insert: { patch: [{ op: 'add', path: at(''), value: { on: '$payload.on', label: '$payload.label' } }] },
  remove: { patch: [{ op: 'remove', path: at('') }] },
  swap: { state: { items: { $reverse: '$.items' } } },
};

/** A state whose items count the reads the view's filter makes of `on`. */
function countedState(n) {
  const counter = { reads: 0 };
  const items = Array.from({ length: n }, (_, i) => new Proxy({ on: i === 0, label: `i${i}` }, {
    get(target, key) {
      if (key === 'on')
        counter.reads++;
      return target[/** @type {'on'} */ (key)];
    },
  }));
  return { counter, state: { items } };
}

function countedApp(n, options = {}, view = PLAIN_VIEW) {
  const { counter, state } = countedState(n);
  const app = createApp({ state, view, actions: ACTIONS }, { schedule: sync, ...options });
  app.getVnode();
  assert.strictEqual(counter.reads, n, 'the first run matches every item');
  counter.reads = 0;
  return { app, counter };
}

describe('the view stylesheet re-matches only what transitions changed', function () {
  it('a patch transition re-matches only the item it wrote', function () {
    const { app, counter } = countedApp(16);
    app.dispatch('set', { i: 3, on: true });
    // the patch copies item 3 on write, reading its `on` once
    assert.strictEqual(counter.reads, 1);
    const vnode = app.getVnode();
    // the written item is a new plain object: no counted item is read
    assert.strictEqual(counter.reads, 1);
    // the vnode's children start past its tag and attributes
    assert.deepStrictEqual(vnode[5], ['li', { class: 'on' }, 'i3']);
    assert.deepStrictEqual(vnode[6], ['li', {}, 'i4']);
  });

  it('coalesces the transitions committed between two runs', function () {
    const { app, counter } = countedApp(16);
    app.dispatch('set', { i: 3, on: true });
    app.dispatch('label', { i: 5, label: 'five' });
    app.dispatch('append', { on: false, label: 'new' });
    // the two copies on write; the view reads no counted item again
    assert.strictEqual(counter.reads, 2);
    const vnode = app.getVnode();
    assert.strictEqual(counter.reads, 2);
    assert.deepStrictEqual(vnode.slice(2), [
      ['li', { class: 'on' }, 'i0'], ['li', {}, 'i1'], ['li', {}, 'i2'], ['li', { class: 'on' }, 'i3'],
      ['li', {}, 'i4'], ['li', {}, 'five'], ...Array.from({ length: 10 }, (_, k) => ['li', {}, `i${k + 6}`]),
      ['li', {}, 'new'],
    ]);
  });

  it('dispatches only the item a patch wrote, answering the others with their kept outputs', function () {
    let dispatches = 0;
    // a path rule over every item whose schema test never passes counts each item dispatch
    const compileTypeTest = () => () => {
      dispatches++;
      return false;
    };
    const view = [{ match: { path: '$.items[*]', schema: { counted: true } }, priority: 10, body: 'never' }, ...PLAIN_VIEW];
    const { state } = countedState(64);
    const app = createApp({ state, view, actions: ACTIONS }, { schedule: sync, compileTypeTest });
    const first = app.getVnode();
    assert.strictEqual(dispatches, 64);
    dispatches = 0;
    app.dispatch('set', { i: 3, on: true });
    const vnode = app.getVnode();
    assert.strictEqual(dispatches, 1);
    assert.deepStrictEqual(vnode[5], ['li', { class: 'on' }, 'i3']);
    assert.strictEqual(vnode[6], first[6]);
  });

  it('matches the whole state after a whole-state transition or setState', function () {
    const { app, counter } = countedApp(8);
    app.dispatch('swap');
    app.getVnode();
    assert.strictEqual(counter.reads, 8);
    counter.reads = 0;
    app.setState({ items: [...app.getState().items] });
    app.getVnode();
    assert.strictEqual(counter.reads, 8);
  });

  it('matches the whole state when no transition preceded the run', function () {
    const { app, counter } = countedApp(8);
    app.getVnode();
    assert.strictEqual(counter.reads, 8);
  });

  it('re-matches the previous last item beside an append under a negative index', function () {
    const { app, counter } = countedApp(8, {}, VIEW);
    app.dispatch('append', { on: false, label: 'new' });
    const vnode = app.getVnode();
    // item 7 leaves `[-1]`: its `on` is read once; the new item is plain
    assert.strictEqual(counter.reads, 1);
    assert.deepStrictEqual(vnode.slice(-2), [['li', {}, 'i7'], ['li', { class: 'last' }, 'new']]);
  });

  it('matches the whole state behind a viewModel', function () {
    const { app, counter } = countedApp(8, { viewModel: (state) => ({ items: state.items }) });
    app.dispatch('set', { i: 3, on: true });
    app.getVnode();
    // one copy on write, then the seven counted items left
    assert.strictEqual(counter.reads, 8);
  });

  it('matches the whole state once the changed paths pass their cap', function () {
    const { app, counter } = countedApp(8);
    for (let k = 0; k < 1025; k++)
      app.dispatch('label', { i: 1, label: `l${k}` });
    // one copy on write of item 1, then the seven counted items left
    const vnode = app.getVnode();
    assert.strictEqual(counter.reads, 8);
    assert.deepStrictEqual(vnode[3], ['li', {}, 'l1024']);
  });
});

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the view stylesheet told what changed: a differential over random transitions', function () {
  for (let seed = 1; seed <= 12; seed++) {
    it(`seed ${seed}`, function () {
      const next = mulberry32(seed);
      const reference = compileJsltStylesheet(VIEW, { memo: true });
      const items = Array.from({ length: 12 }, (_, i) => ({ on: next() < 0.3, label: `i${i}` }));
      const app = createApp({ state: { items }, view: VIEW, actions: ACTIONS }, { schedule: sync });
      for (let frame = 0; frame < 60; frame++) {
        const runs = 1 + Math.floor(next() * 3);
        for (let r = 0; r < runs; r++) {
          const length = app.getState().items.length;
          const i = Math.floor(next() * Math.max(length, 1));
          const on = next() < 0.5;
          const kind = next();
          if (kind < 0.35 && length > 0) app.dispatch('set', { i, on });
          else if (kind < 0.5 && length > 0) app.dispatch('label', { i, label: `f${frame}` });
          else if (kind < 0.65) app.dispatch('append', { on, label: `a${frame}` });
          else if (kind < 0.75) app.dispatch('insert', { i: Math.min(i, length), on, label: `n${frame}` });
          else if (kind < 0.9 && length > 1) app.dispatch('remove', { i });
          else if (kind < 0.95) app.dispatch('swap');
          else app.setState({ items: app.getState().items.slice(0, 6) });
        }
        assert.deepStrictEqual(app.getVnode(), reference(app.getState()), `frame ${frame}`);
      }
    });
  }
});
