//@ts-check
/**
 * @file A patch path written as an EXPRESSION — `op('$concat', […])`, a
 * payload read — is the pointer the expression evaluates to at dispatch,
 * exactly as APP-FORMAT §3.2 reads an op member: the builder action
 * lowers to the document an author writes by hand, byte for byte, and
 * the two run to the same state. A path read off the STATE stays
 * refused: as an expression it is the value held there, not its
 * location, and the lambda is what names a location.
 */

import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import {
  action, add, append, copy, defineApp, move, remove, replace, test as testOp, transition, when,
} from '@jarenjs/linq/app';
import { op, rule } from '@jarenjs/linq/jslt';
import { createApp } from '@jarenjs/app';

import { createStubHost } from '../view/dom.stub.js';

/** The bytes a document is: JSON text, member order included. @param {any} doc */
const bytes = (doc) => JSON.stringify(doc);

/** Synchronous render scheduler, for deterministic assertions. */
const sync = (flush) => flush();

/** @param {(s: any, x: any) => any} fn */
const patchOf = (fn) => /** @type {any} */ (action((s, x) => transition({ patch: fn(s, x) })).document);

describe('the app pen — a patch path written as an expression', () => {
  it('lowers op() to the document the raw form holds, byte for byte', () => {
    const built = action((_st, x) => transition({
      patch: [add(op('$concat', ['/ui/', x.payload.pointer]), x.payload.value)],
    })).document;
    const raw = { patch: [{ op: 'add', path: { $concat: ['/ui/', '$payload.pointer'] }, value: '$payload.value' }] };
    assert.strictEqual(bytes(built), bytes(raw));
  });

  it('takes a payload read as the pointer itself', () => {
    assert.strictEqual(bytes(patchOf((_s, x) => [replace(x.payload.pointer, 1)])),
      bytes({ patch: [{ op: 'replace', path: '$payload.pointer', value: 1 }] }));
    // a member named like a host method is still a member read
    assert.strictEqual(bytes(patchOf((_s, x) => [remove(x.payload.indexOf)])),
      bytes({ patch: [{ op: 'remove', path: '$payload.indexOf' }] }));
  });

  it('lowers every operation that takes a path, from included', () => {
    const doc = patchOf((_s, x) => [
      add(x.payload.a, 1),
      replace(op('$concat', ['/b/', x.payload.k]), 2),
      remove(x.payload.c),
      move(x.payload.from, op('$concat', ['/d/', x.payload.k])),
      copy(op('$concat', ['/e/', x.payload.k]), x.payload.to),
      testOp(x.payload.t, 3),
    ]);
    assert.strictEqual(bytes(doc), bytes({ patch: [
      { op: 'add', path: '$payload.a', value: 1 },
      { op: 'replace', path: { $concat: ['/b/', '$payload.k'] }, value: 2 },
      { op: 'remove', path: '$payload.c' },
      { op: 'move', from: '$payload.from', path: { $concat: ['/d/', '$payload.k'] } },
      { op: 'copy', from: { $concat: ['/e/', '$payload.k'] }, path: '$payload.to' },
      { op: 'test', path: '$payload.t', value: 3 },
    ] }));
  });

  it("appends '/-' to an expression pointer, inside its own $concat", () => {
    assert.strictEqual(bytes(patchOf((_s, x) => [
      append(op('$concat', ['/lists/', x.payload.k]), 1),
      append(op('$concat', ['/lists/', x.payload.k, '/items']), 2),
      append(x.payload.list, 3),
    ])), bytes({ patch: [
      { op: 'add', path: { $concat: ['/lists/', '$payload.k', '/-'] }, value: 1 },
      { op: 'add', path: { $concat: ['/lists/', '$payload.k', '/items/-'] }, value: 2 },
      { op: 'add', path: { $concat: ['$payload.list', '/-'] }, value: 3 },
    ] }));
  });

  it('runs to the same state as the raw form', () => {
    const built = action((_st, x) => transition({
      patch: [
        add(op('$concat', ['/ui/', x.payload.key]), x.payload.value),
        append(op('$concat', ['/lists/', x.payload.list]), x.payload.value),
        replace(x.payload.counter, 7),
        copy(op('$concat', ['/ui/', x.payload.key]), op('$concat', ['/copied/', x.payload.key])),
        move(x.payload.drop, '/moved'),
        remove(op('$concat', ['/lists/', x.payload.list, '/0'])),
        testOp(op('$concat', ['/ui/', x.payload.key]), x.payload.value),
      ],
    }));
    const raw = { patch: [
      { op: 'add', path: { $concat: ['/ui/', '$payload.key'] }, value: '$payload.value' },
      { op: 'add', path: { $concat: ['/lists/', '$payload.list', '/-'] }, value: '$payload.value' },
      { op: 'replace', path: '$payload.counter', value: 7 },
      { op: 'copy', from: { $concat: ['/ui/', '$payload.key'] }, path: { $concat: ['/copied/', '$payload.key'] } },
      { op: 'move', from: '$payload.drop', path: '/moved' },
      { op: 'remove', path: { $concat: ['/lists/', '$payload.list', '/0'] } },
      { op: 'test', path: { $concat: ['/ui/', '$payload.key'] }, value: '$payload.value' },
    ] };
    assert.strictEqual(bytes(built.document), bytes(raw));
    const { document } = defineApp({
      state: { ui: {}, lists: { a: ['first'] }, copied: {}, n: 0, gone: 'x' },
      view: [rule('$', () => ['p', {}, 'x'])],
      actions: { set: built },
    });
    const payload = { key: 'theme', value: 'dark', list: 'a', counter: '/n', drop: '/gone' };
    const finals = [document, { ...document, actions: { set: raw } }].map((doc) => {
      const { document: host, container } = createStubHost();
      const app = createApp(/** @type {any} */ (doc), { node: container, document: host, schedule: sync });
      app.dispatch('set', payload);
      const state = app.getState();
      app.destroy();
      return state;
    });
    assert.deepStrictEqual(finals[0], {
      ui: { theme: 'dark' }, lists: { a: ['dark'] }, copied: { theme: 'dark' }, n: 7, moved: 'x',
    });
    assert.deepStrictEqual(finals[1], finals[0]);
  });

  it('keeps a lambda path lowered as before', () => {
    assert.strictEqual(bytes(patchOf(() => [replace((st, y) => st.todos.at(y.payload.i).done, true)])),
      bytes({ patch: [{ op: 'replace', path: { $concat: ['/todos/', '$payload.i', '/done'] }, value: true }] }));
  });

  it('refuses a path read off the state: that expression is the value held there', () => {
    for (const path of [(st) => st.todos, (st) => st, (st, x) => st.todos.at(x.payload.i)]) {
      assert.throws(() => action((st, x) => transition({ patch: [replace(path(st, x), 1)] })), (e) => e.code === 'JL0101'
        && e.docPath === '/path'
        && /read off the state is the VALUE held there/.test(e.message)
        && /\(st\) => st\.todos/.test(e.message) && /op\('\$concat', \[st\.focus\]\)/.test(e.message));
    }
  });

  it('takes a pointer the state holds through an operator', () => {
    assert.strictEqual(bytes(patchOf((st, x) => [add(op('$concat', [st.focus]), x.payload.v)])),
      bytes({ patch: [{ op: 'add', path: { $concat: ['$.focus'] }, value: '$payload.v' }] }));
    const { document } = defineApp({
      state: { focus: '/ui/name', ui: {} },
      view: [rule('$', () => ['p', {}, 'x'])],
      actions: { set: action((st, x) => transition({ patch: [add(op('$concat', [st.focus]), x.payload.v)] })) },
    });
    const { document: host, container } = createStubHost();
    const app = createApp(document, { node: container, document: host, schedule: sync });
    app.dispatch('set', { v: 'Ada' });
    assert.deepStrictEqual(app.getState(), { focus: '/ui/name', ui: { name: 'Ada' } });
    app.destroy();
  });

  it('refuses a when() as a path, under append() too', () => {
    for (const write of [add, append]) {
      assert.throws(() => action((_st, x) => transition({
        patch: [write(when(x.payload.ok, transition({})), 1)],
      })), (e) => e.code === 'JL0101' && /got a when\(\)/.test(e.message));
    }
  });

  it('names all three forms when the path is none of them', () => {
    assert.throws(() => replace(7, 1), (e) => e.code === 'JL0101' && e.docPath === '/path'
      && /lambda over the state/.test(e.message) && /JSON Pointer string/.test(e.message)
      && /an expression that evaluates to a pointer/.test(e.message));
  });

  it('points a lambda that is not a state chain at the expression form', () => {
    assert.throws(() => replace((_st, y) => y.payload.pointer, 1), (e) => e.code === 'JL0102'
      && /cannot be written as one/.test(e.message) && /pass the expression itself/.test(e.message));
  });
});
