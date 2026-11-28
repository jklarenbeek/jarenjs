//@ts-check
/**
 * @file A value that holds itself is no JSON tree, so a capture cannot
 * embed it: every pen that walks a value — the app pen's patch, state,
 * effect props, when() branches, an awaiting action's `with`, a task
 * slot's start props and a view's binding payload, `op()` operands, a
 * chain's folded constant — answers the capture's coded `JL0005` instead
 * of walking the cycle until the stack runs out, and a bound parameter
 * answers its own `JL0004`. A subtree SHARED by two members is no cycle
 * and still embeds, once per place.
 */

import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import {
  action, awaiting, bind, defineApp, effect, replace, taskSlot, transition, when,
} from '@jarenjs/linq/app';
import { op, rule } from '@jarenjs/linq/jslt';
import { from } from '@jarenjs/linq';

/** A fresh object that holds itself. */
const selfObject = () => { /** @type {any} */ const o = { a: 1 }; o.self = o; return o; };
/** A fresh array that holds itself, one level down. */
const selfArray = () => { /** @type {any[]} */ const a = [1]; a.push({ list: a }); return a; };

/** @param {any} e */
const cyclic = (e) => e.code === 'JL0005' && /cyclic value/.test(e.message);

describe('a capture refuses a cyclic value with JL0005', () => {
  for (const [name, make] of /** @type {const} */ ([['object', selfObject], ['array', selfArray]])) {
    it(`in the app pen — a cyclic ${name}`, () => {
      assert.throws(() => action(() => transition({ patch: [replace((st) => st.a, make())] })), cyclic);
      assert.throws(() => action(() => transition({ state: make() })), cyclic);
      assert.throws(() => action(() => transition({ effects: [effect('log', make())] })), cyclic);
      assert.throws(() => action((_st, x) => when(x.payload.ok, transition({ state: make() }))), cyclic);
      assert.throws(() => action(() => transition({ state: { v: op('$x', [make()]) } })), cyclic);
      assert.throws(() => awaiting({ run: 'http', with: () => make() }), cyclic);
      assert.throws(() => taskSlot('scan', { at: (st) => st.scan }).start('http', { v: make() }), cyclic);
      assert.throws(() => defineApp({
        state: { a: 1 },
        actions: { go: action(() => transition({})) },
        view: [rule('$', () => ['button', { on: { click: bind('go', { payload: make() }) } }, 'go'])],
      }), cyclic);
    });

    it(`in a chain — a cyclic ${name}`, () => {
      assert.throws(() => from([{ a: 1 }]).where((r) => r.a.eq(make())), cyclic);
      assert.throws(() => from([{ a: 1 }]).select((r) => ({ a: r.a, v: make() })), cyclic);
      assert.throws(() => from([{ a: 1 }]).params({ p: make() }).where((r, p) => r.a.in(p.p)).toArray(),
        (e) => e.code === 'JL0004' && /parameter 'p' is bound to/.test(e.message));
    });
  }

  it('still embeds a subtree two members share', () => {
    const shared = { k: [1, 2] };
    assert.deepStrictEqual(action(() => transition({ state: { a: shared, b: [shared, shared] } })).document,
      { state: { a: { k: [1, 2] }, b: [{ k: [1, 2] }, { k: [1, 2] }] } });
    assert.deepStrictEqual(from([{ a: 1 }]).select(() => ({ a: shared, b: shared })).toArray(),
      [{ a: { k: [1, 2] }, b: { k: [1, 2] } }]);
  });
});
