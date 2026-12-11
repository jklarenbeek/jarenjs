//@ts-check
/**
 * Class and ER diagrams drawn as diagrams: a box of compartments per class
 * or entity, an edge per relation carrying the marks its operator or its
 * cardinalities name, the words beside its ends and its label, all where
 * the layout puts them.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';
import { textWidth } from '@jarenjs/view/helpers';

const layoutOf = (/** @type {string} */ source) => compileMermaid(source).toLayout();
const svgOf = (/** @type {string} */ source) => renderToString(renderMermaid(source));
/** The vnodes of a drawing that carry a class. @param {any} node @param {string} name @returns {any[]} */
const marked = (node, name) => (!Array.isArray(node) ? []
  : [...(String(node[1]?.class ?? '').split(' ').includes(name) ? [node] : []), ...node.slice(2).flatMap((child) => marked(child, name))]);
/** @param {any} a @param {any} b */
const apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

const CLASSES = `classDiagram
  class Animal {
    <<abstract>>
    +String name
    #List~Leg~ legs
    ~pack
    +eat(food) bool
  }
  class Dog["Good dog"] {
    +bark()
  }
  class Box~T~
  Animal <|-- Dog
  Animal <|-- Cat : purrs
  Cat "1" *-- "0..*" Whisker : has
  Dog o-- Bone
  Dog ..> Owner : depends on
  Cat ..|> Pet
  Serializable ()-- Owner
`;
const ENTITIES = `erDiagram
  CUSTOMER ||--o{ ORDER : places
  ORDER ||--|{ LINE_ITEM : contains
  CUSTOMER }|..|{ ADDRESS : uses
  p[Person] {
    string name PK, UK "the full name"
    int age
  }
`;

describe('a class or an entity is a box of compartments', () => {
  it('holds its annotation and name, then its attributes, then its methods', () => {
    const [animal, dog, box] = layoutOf(CLASSES).boxes;
    assert.deepEqual(animal.texts.map((/** @type {any} */ t) => [t.kind, t.anchor, t.lines]), [
      ['annotation', 'middle', ['«abstract»']], ['heading', 'middle', ['Animal']],
      ['row', 'start', ['+String name']], ['row', 'start', ['#List<Leg> legs']], ['row', 'start', ['~pack']],
      ['row', 'start', ['+eat(food) bool']]]);
    assert.equal(animal.rules.length, 2);
    // a class named by a label is drawn by it, and answers to its name
    assert.deepEqual([dog.id, dog.texts[0].lines, dog.rules.length], ['Dog', ['Good dog'], 1]);
    assert.deepEqual([box.id, box.texts[0].lines, box.rules], ['Box', ['Box<T>'], []]);
    const ys = animal.texts.map((/** @type {any} */ t) => t.y);
    assert.deepEqual(ys, [...ys].sort((a, b) => a - b));
    assert.ok(ys.at(-1) < animal.h && animal.texts.every((/** @type {any} */ t) => t.x < animal.w));
  });

  it('lines an entity\'s types, names, keys and comments up in columns, and draws it by its alias', () => {
    const person = layoutOf(ENTITIES).boxes.find((/** @type {any} */ b) => b.id === 'p');
    const texts = person.texts.map((/** @type {any} */ t) => [t.lines[0], t.x]);
    assert.deepEqual(texts.map((/** @type {any[]} */ t) => t[0]), ['Person', 'string', 'name', 'PK,UK', 'the full name', 'int', 'age']);
    const at = new Map(texts);
    assert.deepEqual([at.get('string'), at.get('name')], [at.get('int'), at.get('age')]);
    assert.ok(at.get('name') < at.get('PK,UK') && at.get('PK,UK') < at.get('the full name'));
  });

  it('is a node of its name, in a drawing that says what it is and lists its relations', () => {
    const svg = svgOf(CLASSES);
    for (const name of ['Animal', 'Dog', 'Cat', 'Whisker', 'Bone', 'Owner', 'Pet', 'Box']) assert.ok(svg.includes(`data-id="${name}"`), name);
    assert.ok(svg.includes('<title>Class diagram</title><desc>relations: Animal &lt;|-- Dog; Animal &lt;|-- Cat : purrs; '), svg.slice(0, 900));
    assert.ok(svgOf(ENTITIES).includes('<title>Entity–relationship</title><desc>relationships: CUSTOMER ||--o{ ORDER : places; '));
    assert.ok(!svgOf('classDiagram\n  class A').includes('<desc>'));
    assert.ok(compileMermaid(CLASSES).toSvgString().startsWith('<svg'));
  });

  it('stands apart from every other box', () => {
    for (const source of [CLASSES, ENTITIES]) {
      const { boxes, interfaces, width, height } = layoutOf(source);
      const all = [...boxes, ...interfaces];
      all.forEach((a, i) => all.slice(i + 1).forEach((b) => assert.ok(apart(a, b), `${a.id ?? a.name} and ${b.id ?? b.name}`)));
      assert.ok(all.every((b) => b.x >= 0 && b.y >= 0 && b.x + b.w <= width && b.y + b.h <= height));
    }
  });
});

describe('a relation is an edge with the marks its ends name', () => {
  it('reads each class operator, and its line', () => {
    const ends = (/** @type {string} */ type) => {
      const [edge] = layoutOf(`classDiagram\n  A ${type} B`).edges;
      return [...edge.marks, edge.dotted];
    };
    assert.deepEqual(ends('<|--'), ['extension', null, false]);
    assert.deepEqual(ends('..|>'), [null, 'extension', true]);
    assert.deepEqual(ends('*--'), ['composition', null, false]);
    assert.deepEqual(ends('--*'), [null, 'composition', false]);
    assert.deepEqual(ends('o--o'), ['aggregation', 'aggregation', false]);
    assert.deepEqual(ends('<..>'), ['dependency', 'dependency', true]);
    assert.deepEqual(ends('--'), [null, null, false]);
    assert.deepEqual(ends('()--()'), ['lollipop', 'lollipop', false]);
    const svg = svgOf(CLASSES);
    // two hollow triangles, a realization's, an aggregation's diamond and the lollipop's ring
    assert.equal(svg.match(/mm-end-hollow/g)?.length, 5);
    assert.equal(svg.match(/mm-arrowhead"/g)?.length, 2, 'a composition\'s diamond and a dependency\'s head');
    assert.equal(svg.match(/stroke-dasharray/g)?.length, 2);
  });

  it('reads each ER cardinality, in symbols and in words', () => {
    for (const [left, right, marks] of /** @type {[string, string, string[]][]} */ ([
      ['|o', 'o|', ['zero-or-one', 'zero-or-one']], ['||', '||', ['one', 'one']],
      ['}o', 'o{', ['zero-or-more', 'zero-or-more']], ['}|', '|{', ['one-or-more', 'one-or-more']],
    ])) {
      const [edge] = layoutOf(`erDiagram\n  A ${left}--${right} B : x`).edges;
      assert.deepEqual([edge.marks, edge.dotted], [marks, false]);
    }
    for (const [words, mark] of [['one or zero', 'zero-or-one'], ['zero or one', 'zero-or-one'], ['only one', 'one'], ['one', 'one'], ['1', 'one'],
      ['one or more', 'one-or-more'], ['one or many', 'one-or-more'], ['many(1)', 'one-or-more'], ['1+', 'one-or-more'],
      ['zero or more', 'zero-or-more'], ['zero or many', 'zero-or-more'], ['many(0)', 'zero-or-more'], ['0+', 'zero-or-more'], ['many', 'zero-or-more']]) {
      const [edge] = layoutOf(`erDiagram\n  A ${words} optionally to ${words} B : x`).edges;
      assert.deepEqual([edge.marks, edge.dotted], [[mark, mark], true], words);
    }
    // a crow's foot, a bar or a ring at each of the six ends
    const drawing = renderMermaid('erDiagram\n  A |o--o| B : x\n  C ||--|| D : y\n  E }o--|{ F : z');
    assert.deepEqual([marked(drawing, 'mm-arrowhead-line').length, marked(drawing, 'mm-end-hollow').length], [6, 3]);
  });

  it('ends at the boxes it joins', () => {
    const { boxes, edges } = layoutOf(ENTITIES);
    const byId = new Map(boxes.map((/** @type {any} */ b) => [b.id, b]));
    for (const edge of edges) {
      for (const [id, p] of [[edge.from, edge.points[0]], [edge.to, edge.points.at(-1)]]) {
        const b = byId.get(id);
        const inset = [p.x - b.x, b.x + b.w - p.x, p.y - b.y, b.y + b.h - p.y];
        assert.ok(inset.every((d) => d >= -0.02) && inset.some((d) => Math.abs(d) < 0.02), `${edge.from} to ${edge.to} at ${id}: ${inset}`);
      }
    }
  });

  it('keeps the words beside its ends off the boxes, the labels and each other, on the drawing', () => {
    const source = `classDiagram
  Order "1" --> "1..*" Line : holds
  Order "a very long cardinality" --> "0..1" Payment
  Line "x" --> "y" Line : itself
  Line "0..*" --> "1" Product`;
    const { edges, width, boxes } = layoutOf(source);
    const cards = edges.flatMap((/** @type {any} */ e) => e.cards);
    assert.deepEqual(cards.map((/** @type {any} */ c) => c.lines[0]), ['1', '1..*', 'a very long cardinality', '0..1', 'x', 'y', '0..*', '1']);
    for (const card of cards) {
      assert.ok(card.x >= 0 && card.x + textWidth(card.lines[0], 13) < width, `${card.lines[0]} at ${card.x} of ${width}`);
      for (const box of boxes) {
        assert.ok(!(card.x >= box.x && card.x < box.x + box.w && card.y - 4 >= box.y && card.y - 4 < box.y + box.h), `${card.lines[0]} in ${box.id}`);
      }
    }
    assert.equal(marked(renderMermaid(source), 'mm-cardinality').length, 8);
    // none for an end that says nothing
    assert.deepEqual(layoutOf('classDiagram\n  A "" --> B').edges[0].cards, []);
  });

  it('finds the words beside its ends a place of their own where several meet', () => {
    let seed = 5;
    const next = (/** @type {number} */ n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    let words = 0;
    let covered = 0;
    for (let run = 0; run < 60; run++) {
      const count = 3 + next(5);
      const lines = Array.from({ length: count + next(4) }, () => `  C${next(count)} "${['1', '0..*', 'many of them', 'a'][next(4)]}" --> "${
        ['1', '0..1', 'some words', '*'][next(4)]}" C${next(count)}${next(2) === 1 ? ' : label' : ''}`);
      const { edges } = layoutOf('classDiagram\n' + lines.join('\n'));
      const cards = edges.flatMap((/** @type {any} */ e) => e.cards.map((/** @type {any} */ c) => ({ x: c.x, y: c.y - 14, w: textWidth(c.lines[0], 13), h: 20 })));
      const labels = edges.flatMap((/** @type {any} */ e) => (e.label === null ? [] : [{ x: e.label.x - e.label.w / 2, y: e.label.y - e.label.h / 2, w: e.label.w, h: e.label.h }]));
      cards.forEach((/** @type {any} */ card, /** @type {number} */ i) => {
        words++;
        if ([...cards.slice(i + 1), ...labels].some((other) => !apart(card, other))) covered++;
      });
    }
    // one in twelve, where one in five would at its first place
    assert.ok(covered < words / 8, `${covered} of ${words}`);
  });

  it('gives a lollipop an interface of its own, no class of that name', () => {
    const source = 'classDiagram\n  class bar\n  foo --() bar\n  bar ()-- baz';
    const { boxes, interfaces, edges } = layoutOf(source);
    assert.deepEqual(boxes.map((/** @type {any} */ b) => b.id), ['bar', 'foo', 'baz']);
    assert.deepEqual(interfaces.map((/** @type {any} */ b) => b.name), ['bar', 'bar']);
    assert.deepEqual(edges.map((/** @type {any} */ e) => [e.from, e.to, e.lollipop, e.marks]),
      [['foo', 'bar', 'to', [null, 'lollipop']], ['bar', 'baz', 'from', ['lollipop', null]]]);
    // one at each end names two classes
    const both = layoutOf('classDiagram\n  A ()--() B');
    assert.deepEqual([both.boxes.length, both.interfaces.length, both.edges[0].lollipop], [2, 0, null]);
    const drawing = renderMermaid(source);
    assert.equal(marked(drawing, 'mm-interface').length, 2);
    assert.equal(marked(drawing, 'mm-node').length, 3);
    // the interface a class offers stands above it, and one a class names below
    const at = (/** @type {string} */ id) => boxes.find((/** @type {any} */ b) => b.id === id).y;
    assert.ok(interfaces[0].y > at('foo') && interfaces[1].y < at('baz'));
  });

  it('draws nothing for a relation between classes the tree does not hold', () => {
    const doc = compileMermaid('classDiagram\n  A --> B').doc;
    const torn = { ...doc, ast: { ...doc.ast, classes: [] } };
    assert.equal(marked(renderMermaid(torn), 'mm-edge').length, 0);
    assert.equal(marked(renderMermaid(torn), 'mm-error').length, 0);
  });

  it('a drawing of nothing but its head renders', () => {
    for (const source of ['classDiagram', 'erDiagram']) {
      assert.deepEqual([layoutOf(source).boxes, layoutOf(source).edges], [[], []]);
      assert.ok(svgOf(source).includes('<title>'), source);
    }
  });

  it('the same source draws the same bytes', () => {
    for (const source of [CLASSES, ENTITIES]) assert.equal(svgOf(source), svgOf(source));
  });
});

describe('a direction line turns a class, an ER or a state drawing', () => {
  const sources = /** @type {[string, (direction: string) => string, (scene: any) => any[]][]} */ ([
    ['class', (line) => `classDiagram\n  ${line}\n  A --> B : x`, (scene) => scene.boxes],
    ['er', (line) => `erDiagram\n  ${line}\n  A ||--o{ B : x`, (scene) => scene.boxes],
    ['state', (line) => `stateDiagram-v2\n  ${line}\n  A --> B : x`, (scene) => scene.nodes],
  ]);
  for (const [type, source, boxesOf] of sources) {
    it(`of type ${type}`, () => {
      const at = (/** @type {string} */ line) => {
        const { ast } = parseMermaid(source(line));
        const [a, b] = boxesOf(layoutOf(source(line)));
        return [ast.direction, Math.sign(Math.round(b.x - a.x)) * (Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? 1 : 0),
          Math.sign(Math.round(b.y - a.y)) * (Math.abs(b.y - a.y) > Math.abs(b.x - a.x) ? 1 : 0)];
      };
      assert.deepEqual(at('direction LR'), ['LR', 1, 0]);
      assert.deepEqual(at('direction   RL'), ['RL', -1, 0]);
      assert.deepEqual(at('direction BT'), ['BT', 0, -1]);
      assert.deepEqual(at('direction TB'), ['TB', 0, 1]);
      assert.deepEqual(at('%% none'), [undefined, 0, 1]);
      // the last line says
      assert.deepEqual(at('direction LR\n  direction BT'), ['BT', 0, -1]);
      assert.ok(!('direction' in parseMermaid(source('%% none')).ast));
      const text = toMermaid(parseMermaid(source('direction LR')));
      assert.match(text, /^\S+\n\s*direction LR\n/);
      assert.deepEqual(parseMermaid(text).ast, parseMermaid(source('direction LR')).ast);
    });
  }

  it('a composite state\'s own turns nothing', () => {
    const { ast } = parseMermaid('stateDiagram-v2\n  state X {\n    direction LR\n    a --> b\n  }');
    assert.ok(!('direction' in ast));
  });

  it('an edge that runs across carries its words above or below it', () => {
    const { edges: [edge] } = layoutOf('classDiagram\n  direction LR\n  A "1" --> "*" B : x');
    const [from, to] = [edge.points[0], edge.points.at(-1)];
    assert.ok(Math.abs(to.x - from.x) > Math.abs(to.y - from.y));
    assert.ok(edge.cards.every((/** @type {any} */ card) => card.y < from.y - 4 || card.y > from.y + 14), JSON.stringify(edge));
  });
});
