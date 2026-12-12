//@ts-check
/**
 * A state diagram's notes, read as Mermaid 11.16.1 reads them, printed
 * back, and drawn: a box of its text where its state stands, joined to it.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

const S = (/** @type {string} */ body) => `stateDiagram-v2\n${body}`;
const astOf = (/** @type {string} */ body) => parseMermaid(S(body)).ast;
/** Each state as `id<parent`. @param {any} ast */
const ids = (ast) => ast.states.map((/** @type {any} */ s) => (s.parent === undefined ? s.id : `${s.id}<${s.parent}`));
/** Each note as its side, its state and its text. @param {any} ast */
const said = (ast) => (ast.notes ?? []).map((/** @type {any} */ n) => [n.side, n.for, n.text]);

describe('a state diagram\'s notes', () => {
  it('read as Mermaid reads them, each declaring the state it names', () => {
    for (const [body, states, notes] of /** @type {[string, string[], string[][]][]} */ ([
      ['note right of A : n', ['A'], [['right', 'A', 'n']]],
      ['A --> B\nNote LEFT of A:one<br/>two', ['A', 'B'], [['left', 'A', 'one<br/>two']]],
      ['note right of A : n\nnote left of A : m\nA : d', ['A'], [['right', 'A', 'n'], ['left', 'A', 'm']]],
      ['note right of A : a: b --> c # d %% e', ['A'], [['right', 'A', 'a: b --> c # d %% e']]],
      ['note right of A : n;B', ['A', ';B'], [['right', 'A', 'n']]],
      ['A : d; note right of A : #x # y', ['A', ';'], [['right', 'A', '#x # y']]],
      ['note right of A : %% x', ['A'], [['right', 'A', '%% x']]],
      ['note right of A : "q" }', ['A'], [['right', 'A', '"q" }']]],
      ['note right of A\n  one: x --> y\n\n%% gone\n   #two;\nend note', ['A'], [['right', 'A', 'one: x --> y\n\n#two;']]],
      ['note left of A\n x\nend note B --> C', ['A', 'B', 'C'], [['left', 'A', 'x']]],
      ['note right of A %% c : d\n x\nend note\nB', ['A', 'B'], [['right', 'A', 'x']]],
      ['state C {\n x --> y\n note right of x : in\n note right of z : new\n}\nnote left of C : on', ['C', 'x<C', 'y<C', 'z<C'],
        [['right', 'x', 'in'], ['right', 'z', 'new'], ['left', 'C', 'on']]],
      // one of no text declares its state and no more
      ['note right of A :\nB', ['A', 'B'], []],
      ['note right of A\nend note', ['A'], []],
    ])) {
      const ast = astOf(body);
      assert.deepEqual([ids(ast), said(ast)], [states, notes], body);
    }
    assert.equal('notes' in astOf('note right of A\nend note'), false);
  });

  it('and one that names no state Mermaid reads says nothing', () => {
    for (const body of ['note "free" as N', 'note right of [*] : x', 'note right of A B : x', 'note right of a-b : x', 'note right of A:::k : x', 'note right of "A"\nx\nend note']) {
      const ast = astOf(`Z\n${body}`);
      assert.deepEqual([ids(ast), said(ast)], [['Z'], []], body);
    }
  });

  it('refuse a block no line closes, on the line it opens', () => {
    assert.throws(() => astOf('A\nnote right of A\n x'), (/** @type {any} */ error) => error.msgid === 'mermaid/state/unclosed-note' && error.line === 3);
  });

  it('print back as the tree they came from', () => {
    for (const body of ['A --> B\nnote left of A : one<br/>two', 'note right of A : n #59; m', 'note right of A\n one: x\n\n #two;\nend note', 'state C {\n x --> y\n note right of x : in\n}\nnote left of C : on',
      'state "L" as A\nnote right of A : x', 'note right of A\n#101;nd note yet\n#37;% c\nend note', 'note right of A\nEnd notes\nend note']) {
      const doc = parseMermaid(S(body));
      const text = toMermaid(doc);
      assert.deepEqual([parseMermaid(text).ast, toMermaid(parseMermaid(text))], [doc.ast, text], body);
    }
    // a tree of another hand: a name no line spells, a text that would end
    // the block or be a comment in it, and notes that say nothing
    const tree = (/** @type {any} */ states, /** @type {any[]} */ notes) => toMermaid(/** @type {any} */ ({ ...parseMermaid(S('A')), ast: { states, transitions: [], notes } }));
    assert.match(tree([{ id: 'run-a', label: 'run-a' }], [{ text: 'x;y', for: 'run-a', side: 'left' }]), /^note left of run_a : x#59;y$/m);
    assert.match(tree([{ id: 'A', label: 'A' }], [{ text: 'x\nEnd note\n%% c', for: 'A', side: 'right' }]), /^note right of A\nx\n#69;nd note\n#37;% c\nend note$/m);
    assert.equal(tree([{ id: 'A', label: 'A' }], [{ text: '', for: 'A', side: 'right' }, { text: 'x', for: 'Gone', side: 'right' }]), 'stateDiagram-v2\nA\n');
  });

  it('are drawn where their states stand, before them in the flow or after', () => {
    for (const direction of ['TB', 'BT', 'LR', 'RL']) {
      const scene = compileMermaid(S(`direction ${direction}\nstate C {\n x --> y\n note right of y : after\n}\nnote left of C : before`)).toLayout();
      const [c] = scene.subgraphs;
      const node = (/** @type {string} */ label) => scene.nodes.find((/** @type {any} */ n) => n.label === label);
      const [after, before, y] = [node('after'), node('before'), node('y')];
      const flow = direction === 'TB' || direction === 'BT' ? 'y' : 'x';
      const sign = direction === 'TB' || direction === 'LR' ? 1 : -1;
      assert.ok(Math.sign(after[flow] - y[flow]) === sign && Math.sign(c[flow] - before[flow]) === sign, direction);
      const inside = (/** @type {any} */ n) => n.x > c.x && n.y > c.y && n.x + n.w < c.x + c.w && n.y + n.h < c.y + c.h;
      assert.deepEqual([inside(after), inside(before)], [true, false], direction);
    }
  });

  it('are no state and no transition of the drawing', () => {
    for (const htmlLabels of [false, true]) {
      const svg = renderToString(renderMermaid(S('A --> B\nnote right of A\n one\n t < o\\nthree\nend note'), { htmlLabels }));
      assert.equal(svg.split('data-id=').length - 1, 2);
      assert.equal(svg.split('data-edge=').length - 1, 1);
      assert.equal(svg.split('<g class="mm-note">').length - 1, 1);
      assert.equal(svg.split('class="mm-note-line"').length - 1, 1);
      assert.equal(svg.includes('class="mm-note-text"'), htmlLabels);
      for (const line of ['>one<', '>t &lt; o<', '>three<']) assert.ok(svg.includes(line), svg);
    }
    // a note for a state the tree has none of is not drawn
    const doc = parseMermaid(S('A'));
    doc.ast.notes = [{ text: 'x', for: 'Gone', side: 'left' }];
    const bare = renderToString(renderMermaid(doc));
    assert.deepEqual([bare.includes('data-id="A"'), bare.includes('<g class="mm-note">')], [true, false]);
    // a drawn name reads as the alias it prints by does
    assert.ok(renderToString(renderMermaid(S('state "run-a" as run_a\nnote left of run_a : x'))).includes('class="mm-note-line"'));
  });
});
