//@ts-check
/**
 * A class diagram's namespaces and notes, read as Mermaid 11.16.1 reads
 * them, printed back, and drawn: a namespace as a frame around what stands in
 * it, a note as a box of its text joined to the class it is for.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, layoutDiagram, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

const C = (/** @type {string} */ body) => `classDiagram\n${body}`;
const astOf = (/** @type {string} */ body) => parseMermaid(C(body)).ast;
/** Each class as `name<namespace`. @param {any} ast */
const homes = (ast) => ast.classes.map((/** @type {any} */ c) => (c.namespace === undefined ? c.name : `${c.name}<${c.namespace}`));
/** Each namespace as `path` or `path=label`. @param {any} ast */
const spaces = (ast) => (ast.namespaces ?? []).map((/** @type {any} */ n) => (n.label === n.id.split('.').at(-1) ? n.id : `${n.id}=${n.label}`));
/** @param {any} a @param {any} b */
const apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
/** @param {any} outer @param {any} inner */
const within = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

describe('a class diagram\'s namespaces', () => {
  it('hold the classes their blocks write, the last block that writes one', () => {
    for (const [body, classes, named] of /** @type {[string, string[], string[]][]} */ ([
      ['namespace N {\n class A\n class B { +x }\n}\nA --> C', ['A<N', 'B<N', 'C'], ['N']],
      ['namespace N{\nclass A~T~\n}', ['A<N'], ['N']],
      ['class A\nnamespace N {\n class A\n}\nclass A { +y }', ['A<N'], ['N']],
      ['namespace N {\n class A\n}\nnamespace M {\n class A\n}', ['A<M'], ['N', 'M']],
      ['namespace N {\n class A\n}\nnamespace N {\n class B\n}', ['A<N', 'B<N'], ['N']],
      ['namespace N.M {\n class A\n}', ['A<N.M'], ['N', 'N.M']],
      ['namespace N {\n namespace M {\n class A\n }\n class B\n}\nclass C', ['A<N.M', 'B<N', 'C'], ['N', 'N.M']],
      ['namespace N {\n namespace N {\n class A\n }\n}', ['A<N.N'], ['N', 'N.N']],
      ['namespace A {\n class A\n}', ['A<A'], ['A']],
      ['namespace `a b.c` {\n class A\n}\nnamespace a b {\n class B\n}', ['A<a b.c', 'B<ab'], ['a b', 'a b.c', 'ab']],
      ['namespace N["The n"] {\n class A\n}\nnamespace N.M ["The m"] {\n class B\n}', ['A<N', 'B<N.M'], ['N=The n', 'N.M=The m']],
      ['namespace N["L"] {\n namespace M {\n class A\n }\n}\nnamespace N {\n class B\n}', ['A<N.M', 'B<N'], ['N=L', 'N.M']],
      ['namespace style {\n class A\n}', ['A<style'], ['style']],
    ])) assert.deepEqual([homes(astOf(body)), spaces(astOf(body))], [classes, named], body);
  });

  it('read on a line with what they hold', () => {
    for (const body of ['namespace N { class A }', 'namespace N { class A\n}', 'namespace N {\n class A }', 'namespace N { class A { +x } }', 'namespace N { class A {\n+x\n} }',
      'namespace N { class A["x}"] }']) {
      const ast = astOf(`${body}\nB --> A`);
      assert.deepEqual([homes(ast), ast.relations.length], [['A<N', 'B'], 1], body);
    }
    assert.deepEqual(homes(astOf('namespace N { namespace M { class A } }\nclass B')), ['A<N.M', 'B']);
    // a note's text holds a `}`
    assert.deepEqual(astOf('namespace N {\n note "a }\nb"\n}').notes, [{ text: 'a }\nb', namespace: 'N' }]);
    // a class's own body keeps its lines
    assert.deepEqual(astOf('namespace N {\n class A {\n +x\n }\n}').classes[0].members.length, 1);
  });

  it('are kept where they hold something, and the tree says so only then', () => {
    for (const body of ['class A', 'namespace N {\n}\nclass A', 'namespace N { }\nclass A', 'namespace . { class A }']) {
      const ast = astOf(body);
      assert.deepEqual([homes(ast), 'namespaces' in ast, 'notes' in ast], [['A'], false, false], body);
    }
    // a relation in a block names its classes and puts none there
    assert.deepEqual(homes(astOf('namespace N {\n class A\n A --> B\n}')), ['A<N', 'B']);
  });

  it('refuse the line they are written on', () => {
    for (const [body, line] of /** @type {[string, number][]} */ ([['namespace N { class A }\nclass B', 0], ['namespace N { class A }\nnamespace M {\nclass B', 3],
      ['namespace N { class A {\n+x\n} }\nA --> B : x:y', 5], ['namespace note {\nclass A\n}', 2], ['namespace N { class A~B~C~ }', 2]])) {
      if (line === 0) astOf(body);
      else assert.throws(() => astOf(body), (/** @type {any} */ error) => error.line === line, body);
    }
    // a member's line is none
    assert.throws(() => astOf('namespace : x {y'), (/** @type {any} */ error) => error.msgid === 'mermaid/class/backtick-lead');
  });

  it('print back as the tree they came from', () => {
    for (const body of ['namespace N {\n class A\n class B { +x }\n}\nA --> C', 'namespace N["L \' x"] {\n namespace M.K["J"] {\n class A\n }\n class B\n}\nclass C',
      'namespace `a b.c` {\n class `x y`\n}', 'namespace N {\n class A\n}\nclass B\nnamespace N {\n class C\n}', 'class A { }\nA : +x}\nnamespace N {\n class A\n class B\n}',
      'class A\nnote "free"\nnote for A "one<br/>two #quot;x#quot;"\nnamespace N.M {\n note for A "in"\n}', 'note "a\nb"\nclass `style`\nnote for `style` "x"', 'class `A b`\nnote for `A b` "x;y"']) {
      const doc = parseMermaid(C(body));
      const text = toMermaid(doc);
      assert.deepEqual([parseMermaid(text).ast, toMermaid(parseMermaid(text))], [doc.ast, text], body);
    }
    // a block of its whole path, or one in another that has a label of its own
    assert.match(toMermaid(parseMermaid(C('namespace N.M.K {\n class A\n}'))), /^namespace N\.M\.K \{\nclass A\n\}$/m);
    assert.match(toMermaid(parseMermaid(C('namespace N["L"] {\n namespace M.K {\n class A\n }\n}'))), /^namespace N\["L"\] \{\nnamespace M\.K \{\nclass A\n\}\n\}$/m);
    // a tree of another hand: a namespace no list names, a note of no text
    const made = { ...parseMermaid(C('class A')), ast: { classes: [{ name: 'A', label: 'A', members: [], namespace: 'N.M' }], relations: [], clicks: [], notes: [{ text: '' }] } };
    assert.equal(toMermaid(/** @type {any} */ (made)), 'classDiagram\nnamespace N.M {\nclass A\n}\n');
  });

  it('are drawn as frames around what they hold', () => {
    for (const direction of ['TB', 'BT', 'LR', 'RL']) {
      const scene = compileMermaid(C(`direction ${direction}\nnamespace Order["All"] {\n namespace Data {\n class Order\n note for Order "kept"\n }\n class Line\n}\n`
        + 'class Out\nOrder --> Line\nLine --> Out\nOut --> Order')).toLayout();
      const frames = new Map(scene.frames.map((/** @type {any} */ f) => [f.label, f]));
      assert.deepEqual([...frames.keys()], ['All', 'Data']);
      const drawn = [...scene.boxes, { ...scene.notes[0], id: 'note' }];
      for (const [label, held] of /** @type {[string, string[]][]} */ ([['All', ['Order', 'Line', 'note']], ['Data', ['Order', 'note']]])) {
        for (const box of drawn) assert.ok(held.includes(box.id) ? within(frames.get(label), box) : apart(frames.get(label), box), `${label} and ${box.id}, ${direction}`);
      }
      assert.ok(within(frames.get('All'), frames.get('Data')));
    }
    // a class of a namespace's name that stands elsewhere is no frame
    const { frames: [n], boxes, edges: [edge] } = compileMermaid(C('namespace N {\n class A\n}\nB --> N')).toLayout();
    const at = (/** @type {string} */ id) => boxes.find((/** @type {any} */ box) => box.id === id);
    assert.ok(within(n, at('A')) && apart(n, at('N')) && apart(n, at('B')));
    assert.equal(edge.points.at(-1).y, at('N').y);
    // a tree of another hand: a namespace that holds nothing, one no list names
    const doc = parseMermaid(C('class A'));
    doc.ast.namespaces = [{ id: 'Empty', label: 'Empty' }];
    doc.ast.classes[0].namespace = 'P.Q';
    assert.deepEqual(layoutDiagram(doc).frames.map((/** @type {any} */ f) => f.label), ['P', 'Q']);
    const svg = renderToString(renderMermaid(C('namespace N["A & b"] {\n class A\n}')));
    assert.ok(svg.includes('class="mm-cluster"') && svg.includes('>A &amp; b</text>'), svg);
    assert.ok(!renderToString(renderMermaid(C('class A'))).includes('class="mm-cluster"'));
  });
});

describe('a class diagram\'s notes', () => {
  it('read as Mermaid reads them', () => {
    for (const [body, notes] of /** @type {[string, any[]][]} */ ([
      ['note "free"', [{ text: 'free' }]],
      ['note"x"\nnote for A"y"', [{ text: 'x' }, { text: 'y', for: 'A' }]],
      ['note for  A   "x;y" %% c', [{ text: 'x;y', for: 'A' }]],
      ['note for `A b` "x"\nnote for A.B "y"', [{ text: 'x', for: 'A b' }, { text: 'y', for: 'A.B' }]],
      ['note for A~T~ "x"', [{ text: 'x', for: 'A' }]],
      ['note "a\n  b\nc" ', [{ text: 'a\nb\nc' }]],
      ['namespace N { note "x" }', [{ text: 'x', namespace: 'N' }]],
      ['namespace N {\n note for A "x\ny" }', [{ text: 'x\ny', for: 'A', namespace: 'N' }]],
    ])) {
      const ast = astOf(`${body}\nclass Z`);
      assert.deepEqual([ast.notes, homes(ast)], [notes, ['Z']], body);
    }
  });

  it('and nothing else is one', () => {
    for (const body of ['note a', 'note ""', 'note "a" for A', 'note for "A" "x"', 'note "x" class A', 'note "never closed', 'notes : x']) assert.equal('notes' in astOf(`class A\n${body}`), false, body);
    assert.throws(() => astOf('note for style "x"'));
  });

  it('are drawn as boxes of their lines, joined to the class they are for', () => {
    const scene = compileMermaid(C('class A\nnote for A "one<br/>two\\nthree"\nnote "free"\nnote for Nobody "alone"\nA --> B')).toLayout();
    const [tied, free, alone] = scene.notes;
    const a = scene.boxes.find((/** @type {any} */ b) => b.id === 'A');
    assert.deepEqual([tied.lines, free.lines, alone.lines], [['one', 'two', 'three'], ['free'], ['alone']]);
    assert.deepEqual([tied.points.length, free.points, alone.points], [2, [], []]);
    assert.ok(tied.y + tied.h < a.y && tied.points[1].y === a.y, 'in the rank above it');
    assert.deepEqual(scene.edges.map((/** @type {any} */ e) => [e.from, e.to]), [['A', 'B']], 'and its line is no relation');
    for (const [i, one] of scene.notes.entries()) for (const other of [...scene.notes.slice(i + 1), ...scene.boxes]) assert.ok(apart(one, other));
    const svg = renderToString(renderMermaid(C('class A\nnote for A "x < y"')));
    assert.ok(/<g class="mm-note"><path[^>]* class="mm-note-line"/.test(svg) && svg.includes('x &lt; y'), svg);
    assert.equal(renderToString(renderMermaid(C('class A\nnote "x"'))).includes('class="mm-note-line"'), false);
  });

});
