//@ts-check
/**
 * A mindmap, read as Mermaid 11.16.1 reads it, printed back, and drawn: the
 * root in the middle, its branches to both sides, each node beside its
 * parent and no node over another.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

const nodesOf = (/** @type {string} */ body) => parseMermaid(`mindmap\n${body}`).ast.nodes;
/** Each node as its label, its shape and its parent's label. @param {string} body */
const read = (body) => {
  const nodes = nodesOf(body);
  return nodes.map((/** @type {any} */ n) => [n.label, n.shape, n.parent === null ? null : nodes[n.parent].label,
    ...[n.name, n.icon, n.class].filter((x) => x !== undefined)]);
};
const layoutOf = (/** @type {string} */ source) => compileMermaid(source).toLayout();
/** Whether two boxes keep clear of each other. @param {any} a @param {any} b */
const clear = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;

const TOOLS = `mindmap
  root((mindmap))
    Origins
      Long history
      ::icon(fa fa-book)
      Popularisation
        British popular psychology author Tony Buzan
    Research
      On effectiveness<br/>and features
      On Automatic creation
        Uses
            Creative techniques
            Strategic planning
            Argument mapping
    Tools
      Pen and paper
      Mermaid
`;

describe('a mindmap', () => {
  it('reads as Mermaid reads it', () => {
    for (const [body, expected] of /** @type {[string, any[]][]} */ ([
      ['root\n  a\n    b\n  c', [['root', 'default', null], ['a', 'default', 'root'], ['b', 'default', 'a'], ['c', 'default', 'root']]],
      // a parent is the last node before it indented less, however much
      ['  root\n\t  a\n      b\n     c', [['root', 'default', null], ['a', 'default', 'root'], ['b', 'default', 'a'], ['c', 'default', 'a']]],
      ['r\n id1[rect] \n (round)\n ((circle))\n )cloud(\n ))bang((\n {{hexagon}}\n (open]\n -)plain(-\n a(-b-)',
        [['r', 'default', null], ['rect', 'rect', 'r', 'id1'], ['round', 'round', 'r'], ['circle', 'circle', 'r'], ['cloud', 'cloud', 'r'], ['bang', 'bang', 'r'],
          ['hexagon', 'hexagon', 'r'], ['open', 'cloud', 'r'], ['plain', 'default', 'r'], ['b-', 'default', 'r', 'a']]],
      // a text in quotes holds brackets; a markdown string keeps its backticks
      ['r\n a["x (y) [z]"]\n b["`**bold** c`"]\n c[a "q" b]\n d[x\n   y]', [['r', 'default', null], ['x (y) [z]', 'rect', 'r', 'a'], ['`**bold** c`', 'rect', 'r', 'b'],
        ['a "q" b', 'rect', 'r', 'c'], ['x\n   y', 'rect', 'r', 'd']]],
      ['r\n a\n ::icon(fa fa-book)\n :::urgent large\n b %% not a comment\n c[x] %% a comment', [['r', 'default', null], ['a', 'default', 'r', 'fa fa-book', 'urgent large'],
        ['b %% not a comment', 'default', 'r'], ['x', 'rect', 'r', 'c']]],
      ['r\n a[ x ]\n b((  y ))', [['r', 'default', null], ['x', 'rect', 'r', 'a'], ['y', 'circle', 'r', 'b']]],
      ['r\n a\n ::icon()\n :::\n ::icon( )', [['r', 'default', null], ['a', 'default', 'r']]],
      ['%% c\nr\n\n  a #59; b:::c', [['r', 'default', null], ['a #59; b:::c', 'default', 'r']]],
      ['', []],
    ])) assert.deepEqual(read(body), expected, body);
    assert.deepEqual(parseMermaid('mindmap root\n  a').ast.nodes.map((/** @type {any} */ n) => n.parent), [null, 0]);
  });

  it('refuses a line Mermaid reads no way, on its line', () => {
    for (const [body, line] of /** @type {[string, number][]} */ ([
      ['r\n a[x] b', 3], ['r\n a{x}', 3], ['r\n a[]', 3], ['r\n a[x', 3], ['r\n a(x (y))', 3], ['r\n ["x"y]', 3], ['::icon(x)\nr', 2], [':::c', 2],
      ['r\n mindmap', 3], ['r\n a[x\n\n y', 3], ['r\n a["`x"]', 3],
    ])) {
      assert.throws(() => parseMermaid(`mindmap\n${body}`), (/** @type {any} */ e) => e.msgid === 'mermaid/parse/line' && e.line === line, body);
    }
    assert.throws(() => parseMermaid('mindmap\n  r\n    a[x\ny]\n  b'), (/** @type {any} */ e) => e.msgid === 'mermaid/mindmap/root' && e.line === 5
      && e.params.label === 'b' && e.params.root === 'r');
    assert.throws(() => parseMermaid('mindmap\n  r\n    a\n s'), (/** @type {any} */ e) => e.msgid === 'mermaid/mindmap/root' && e.line === 4);
  });

  it('prints back as the tree it came from', () => {
    for (const source of [TOOLS, 'mindmap\nr\n id1["x (y) [z]"]\n b["`**bold** #34;c`"]\n -)plain(-\n a(-b-)\n ("-x")\n {{x\n   y}}\n %% c\n ("a ]b")\n  x#40;\n']) {
      const doc = parseMermaid(source);
      const text = toMermaid(doc);
      assert.deepEqual([parseMermaid(text).ast, toMermaid(parseMermaid(text))], [doc.ast, text], source);
    }
    const tree = (/** @type {any[]} */ nodes) => toMermaid(/** @type {any} */ ({ ...parseMermaid('mindmap\nr'), ast: { nodes } }));
    assert.equal(tree([{ label: 'mindmap (x)', shape: 'default', parent: null }, { label: '', shape: 'rect', parent: 0, name: ':::c' },
      { label: '"q', shape: 'default', parent: 1, name: 'n' }, { label: '`m`', shape: 'circle', parent: 0, icon: 'i', class: 'k' },
      { label: '', shape: 'default', parent: 0 }, { label: '`x', shape: 'rect', parent: 0 }]),
    'mindmap\n  #109;indmap #40;x#41;\n    #58;::c[" "]\n      n(-"#34;q"-)\n    (("`m`"))\n    ::icon(i)\n    :::k\n    #32;\n    ["#96;x"]\n');
  });

  it('stands its root in the middle and its branches on both sides, no node over another', () => {
    const scene = layoutOf(TOOLS);
    const [root, ...rest] = scene.nodes;
    assert.equal(root.shape, 'circle');
    const right = rest.filter((/** @type {any} */ n) => n.x > root.x + root.w);
    const left = rest.filter((/** @type {any} */ n) => n.x + n.w < root.x);
    assert.ok(right.length > 0 && left.length > 0 && right.length + left.length === rest.length);
    scene.nodes.forEach((/** @type {any} */ a, /** @type {number} */ i) => scene.nodes.slice(i + 1).forEach((/** @type {any} */ b) => assert.ok(clear(a, b), `${a.label} / ${b.label}`)));
    assert.ok(scene.nodes.every((/** @type {any} */ n) => n.x >= 0 && n.y >= 0 && n.x + n.w <= scene.width && n.y + n.h <= scene.height));
    // each edge from a parent to a child, the branch's tone on both, the root's lines thicker
    const { nodes } = parseMermaid(TOOLS).ast;
    assert.deepEqual(scene.edges.map((/** @type {any} */ e) => [e.from, e.to]), nodes.slice(1).map((/** @type {any} */ n, /** @type {number} */ i) => [String(n.parent), String(i + 1)]));
    assert.deepEqual(scene.edges.map((/** @type {any} */ e) => e.stroke === 'thick'), nodes.slice(1).map((/** @type {any} */ n) => n.parent === 0));
    assert.deepEqual([root.tone, ...['Origins', 'Long history', 'Research', 'Mermaid'].map((label) => scene.nodes.find((/** @type {any} */ n) => n.label === label).tone)], [undefined, 1, 1, 2, 3]);
    // a child in a column past its parent, centered on it where it is alone
    const uses = scene.nodes.find((/** @type {any} */ n) => n.label === 'Uses');
    const automatic = scene.nodes.find((/** @type {any} */ n) => n.label === 'On Automatic creation');
    assert.ok(uses.x + uses.w + 48 === automatic.x || automatic.x + automatic.w + 48 === uses.x);
    const buzan = scene.nodes.find((/** @type {any} */ n) => n.label.startsWith('British'));
    const popular = scene.nodes.find((/** @type {any} */ n) => n.label === 'Popularisation');
    assert.ok(Math.abs(buzan.y + buzan.h / 2 - (popular.y + popular.h / 2)) < 0.02);
    // a long text wraps at Mermaid's width
    assert.ok(buzan.lines.length > 1 && buzan.w <= 200 + 2 * 14, JSON.stringify(buzan));
  });

  it('is drawn as nodes and the lines between them, each of its branch\'s colour', () => {
    for (const htmlLabels of [false, true]) {
      const svg = renderToString(renderMermaid(TOOLS, { htmlLabels }));
      assert.equal(svg.split('data-id=').length - 1, 15, svg);
      assert.equal(svg.split('data-edge=').length - 1, 14);
      assert.equal(svg.split('mm-node mm-tone-1').length - 1, 4);
      assert.equal(svg.split('mm-edge mm-tone-1').length - 1, 4);
      assert.equal(svg.split('class="mm-node-shape mm-node-plain"').length - 1, 14);
      assert.ok(svg.includes('mm-svg mm-mindmap') && !svg.includes('NaN'));
      assert.ok(svg.includes('>On effectiveness<') && svg.includes('>and features<'), svg);
      // a long text draws the lines it was wrapped to
      assert.ok(svg.includes('>author Tony Buzan<'), svg);
    }
    assert.ok(renderToString(renderMermaid('mindmap')).includes('<svg'));
    assert.ok(renderToString(renderMermaid('mindmap\n  one')).includes('data-id="0"'));
  });
});
