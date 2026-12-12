//@ts-check
/**
 * A subgraph is a frame around its members: a column of its own over their
 * ranks, so nothing else stands in it and no two frames overlap unless one
 * holds the other; and a link to a subgraph ends at its frame.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, layoutDiagram, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

const layoutOf = (/** @type {string} */ source) => compileMermaid(source).toLayout();
const by = (/** @type {any[]} */ list) => new Map(list.map((item) => [item.id, item]));
/** @param {any} a @param {any} b */
const apart = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
/** @param {any} outer @param {any} inner */
const within = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
/** A point on a box's border, to the hundredth. @param {any} p @param {any} b */
const onBorder = (p, b) => {
  const inset = [p.x - b.x, b.x + b.w - p.x, p.y - b.y, b.y + b.h - p.y];
  return inset.every((d) => d >= -0.02) && inset.some((d) => Math.abs(d) <= 0.02);
};

/** Whose frame holds which nodes and frames, from the source's own words. @param {any} ast */
function holdings(ast) {
  const inner = by(ast.subgraphs);
  const of = (/** @type {any} */ sg) => sg.nodes.flatMap((/** @type {string} */ id) => (inner.has(id) ? [id, ...of(inner.get(id))] : [id]));
  return new Map(ast.subgraphs.map((/** @type {any} */ sg) => [sg.id, new Set(of(sg))]));
}

/** Every frame stands where the drawing says it must. @param {string} source */
function checkFrames(source) {
  const { ast } = parseMermaid(source);
  const held = holdings(ast);
  const scene = layoutOf(source);
  const frames = scene.subgraphs.filter((/** @type {any} */ sg) => sg.w > 0);
  for (const frame of frames) {
    const inside = held.get(frame.id);
    for (const node of scene.nodes) {
      assert.ok(inside.has(node.id) ? within(frame, node) : apart(frame, node), `${frame.id} and ${node.id} in ${source}`);
    }
    for (const other of frames) {
      if (other === frame) continue;
      const ok = inside.has(other.id) ? within(frame, other) : held.get(other.id).has(frame.id) ? within(other, frame) : apart(frame, other);
      assert.ok(ok, `${frame.id} and ${other.id} in ${source}`);
    }
    assert.ok(frame.x >= 0 && frame.y >= 0 && frame.x + frame.w <= scene.width && frame.y + frame.h <= scene.height, source);
  }
  return scene;
}

const CHARTS = [
  // side by side, linked across
  'subgraph one\n a1 --> a2\n end\n subgraph two\n b1 --> b2\n end\n subgraph three\n c1 --> c2\n end\n c1 --> a2\n one --> two\n three --> two\n two --> c2',
  // one after another
  'subgraph a\n x\n end\n subgraph b\n y\n end\n x --> y\n y --> z',
  // in one another, beginning and ending at once
  'subgraph o\n subgraph i\n subgraph j\n x --> y\n end\n end\n z\n end\n p --> x\n y --> q\n z --> q',
  // a frame over ranks a node outside it stands in
  'A --> B --> C --> D\n subgraph s\n A\n D\n end\n B --> E\n C --> F',
  // a frame with members of one rank far apart in the written order
  'r --> a\n r --> b\n r --> c\n r --> d\n subgraph s\n a\n d\n end\n subgraph t\n b\n end',
  // a title wider than what is under it
  'subgraph s [A very much longer title than its members]\n x\n end\n subgraph t\n y\n end',
  'subgraph G [Gateway]\n R --> Au\n R --> L\n end\n subgraph S\n subgraph O\n Or --> Od\n end\n subgraph P\n Pr --> Pd\n end\n end\n U --> G\n G --> O\n G --> P\n Or --> Pr\n S --> M\n U --> M',
];

describe('a subgraph is a frame of its own', () => {
  for (const direction of ['TB', 'BT', 'LR', 'RL']) {
    it(`around its members and nothing else (${direction})`, () => {
      for (const chart of CHARTS) checkFrames(`flowchart ${direction}\n ${chart}`);
    });
  }

  it('around its members and nothing else, in charts drawn at random', () => {
    let seed = 7;
    const next = (/** @type {number} */ n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let run = 0; run < 60; run++) {
      const count = 4 + next(9);
      const groups = 1 + next(4);
      /** @type {string[][]} */
      const members = Array.from({ length: groups }, () => []);
      for (let n = 0; n < count; n++) {
        const at = next(groups + 1);
        if (at < groups) members[at].push(`n${n}`);
      }
      // each in one before it in the list, or in none
      const around = members.map((_, k) => (k === 0 ? -1 : next(k + 1) - 1));
      const print = (/** @type {number} */ k) => [`subgraph g${k}`, ...members[k], ...members.flatMap((_, j) => (around[j] === k ? print(j) : [])), 'end'];
      const lines = members.flatMap((_, k) => (around[k] === -1 ? print(k) : []));
      const links = Array.from({ length: count + next(count) }, () => `n${next(count)} --> ${next(6) === 0 ? `g${next(groups)}` : `n${next(count)}`}`);
      checkFrames(`flowchart ${['TB', 'LR', 'BT', 'RL'][run % 4]}\n ${[...lines, ...links].join('\n ')}`);
    }
  });

  it('as wide as its title', () => {
    const { subgraphs: [s] } = layoutOf('flowchart TB\n subgraph s [A very much longer title than its members]\n x\n end');
    assert.ok(s.w > 270, String(s.w));
  });

  it('drawn after the one around it, which names how deep it is', () => {
    const source = 'flowchart TB\n subgraph o\n subgraph i\n x\n end\n y\n end';
    const { subgraphs } = layoutOf(source);
    assert.deepEqual(subgraphs.map((/** @type {any} */ sg) => [sg.id, sg.depth]), [['i', 1], ['o', undefined]]);
    const svg = renderToString(renderMermaid(source));
    const drawn = ['i', 'o'].map((id) => svg.indexOf(`<rect x="${by(subgraphs).get(id).x}" y="${by(subgraphs).get(id).y}"`));
    assert.ok(drawn[1] > 0 && drawn[1] < drawn[0]);
  });

  it('nothing, for a subgraph that holds no node', () => {
    const scene = layoutOf('flowchart TB\n subgraph s\n end\n A --> B');
    assert.deepEqual(scene.subgraphs.map((/** @type {any} */ sg) => [sg.id, sg.w]), [['s', 0]]);
    assert.ok(!renderToString(renderMermaid('flowchart TB\n subgraph s\n end\n A --> B')).includes('mm-cluster"'));
  });

  it('read from a tree that lists them in any order, and in a ring', () => {
    const { ast, ...doc } = parseMermaid('flowchart TB\n subgraph o\n subgraph i\n x\n end\n y\n end');
    const turned = { ...doc, ast: { ...ast, subgraphs: ast.subgraphs.slice().reverse() } };
    const outer = layoutDiagram(turned).subgraphs;
    assert.ok(within(by(outer).get('o'), by(outer).get('i')));
    const ring = { ...doc, ast: { ...ast, subgraphs: [{ id: 'o', label: 'o', direction: null, nodes: ['i', 'y'] }, { id: 'i', label: 'i', direction: null, nodes: ['o', 'x'] }] } };
    const { subgraphs } = layoutDiagram(ring);
    assert.equal(subgraphs.length, 2);
    assert.ok(within(subgraphs[1], subgraphs[0]) || within(subgraphs[0], subgraphs[1]));
    // two of one name, and a node two list
    const twice = { ...doc, ast: { ...ast, subgraphs: [{ id: 's', label: 's', direction: null, nodes: ['x'] }, { id: 's', label: 's', direction: null, nodes: ['x', 'y'] }] } };
    const pair = layoutDiagram(twice).subgraphs;
    const x = layoutDiagram(twice).nodes[0];
    assert.deepEqual([x.id, pair.length], ['x', 2]);
    assert.ok(apart(pair[0], pair[1]) && within(pair[0], x) && apart(pair[1], x));
  });
});

describe('a link to a subgraph ends at its frame', () => {
  it('as one from a subgraph does, and draws no node for it', () => {
    for (const direction of ['TB', 'BT', 'LR', 'RL']) {
      const scene = checkFrames(`flowchart ${direction}\n subgraph s [Core]\n A --> B\n A --> B2\n end\n D -->|goes to what it holds| s\n s --> C`);
      const s = scene.subgraphs[0];
      assert.deepEqual(scene.nodes.map((/** @type {any} */ n) => n.id), ['A', 'B', 'B2', 'D', 'C']);
      const [, , into, out] = scene.edges;
      assert.deepEqual([into.from, into.to, out.from, out.to], ['D', 's', 's', 'C']);
      assert.ok(onBorder(into.points.at(-1), s) && onBorder(into.points[0], by(scene.nodes).get('D')), direction);
      assert.ok(onBorder(out.points[0], s) && onBorder(out.points.at(-1), by(scene.nodes).get('C')), direction);
      // its label beside the frame, not over it
      assert.ok(apart({ x: into.labelPos.x - into.labelW / 2, y: into.labelPos.y - into.labelH / 2, w: into.labelW, h: into.labelH }, s), direction);
    }
  });

  it('every node the frame begins with past it, and every one it ends with before', () => {
    const { nodes } = layoutOf('flowchart TB\n subgraph s\n A\n B --> B2\n end\n D --> s\n s --> C');
    const y = new Map(nodes.map((/** @type {any} */ n) => [n.id, n.y]));
    for (const id of ['A', 'B', 'B2']) assert.ok(y.get('D') < y.get(id) && y.get(id) < y.get('C'), id);
  });

  it('moves the frame to where its links come from', () => {
    const { nodes } = layoutOf('flowchart TB\n r --> D\n r --> E\n r --> F\n D --> A\n subgraph s\n A --> B --> C --> X\n end');
    const middle = new Map(nodes.map((/** @type {any} */ n) => [n.id, n.x + n.w / 2]));
    for (const id of ['A', 'B', 'C', 'X']) assert.equal(middle.get(id), middle.get('D'), id);
    assert.equal(middle.get('r'), middle.get('E'));
  });

  it('between two frames, one in another too', () => {
    const scene = checkFrames('flowchart TB\n subgraph o\n subgraph i\n x\n end\n z\n end\n subgraph t\n y\n end\n o --> t\n t --> i');
    const frames = by(scene.subgraphs);
    for (const edge of scene.edges) {
      assert.ok(onBorder(edge.points[0], frames.get(edge.from)) && onBorder(edge.points.at(-1), frames.get(edge.to)), `${edge.from} to ${edge.to}`);
    }
  });

  it('stays in the frame where it joins what the frame holds', () => {
    const scene = checkFrames('flowchart TB\n subgraph s\n A --> B\n end\n A --> s\n s --> B');
    assert.equal(scene.nodes.length, 2);
    assert.ok(scene.edges.every((/** @type {any} */ e) => e.points.every((/** @type {any} */ p) => within(scene.subgraphs[0], { ...p, w: 0, h: 0 }))));
    // with nothing else in it, from the node to itself
    assert.ok(layoutOf('flowchart TB\n subgraph s\n A\n end\n A --> s').edges[0].points.length > 2);
    assert.ok(layoutOf('flowchart TB\n subgraph s\n A\n end\n s --> A').edges[0].points.length > 2);
    const nested = layoutOf('flowchart TB\n subgraph o\n subgraph i\n x\n end\n y\n end\n o --> i\n i --> o');
    assert.ok(nested.edges.every((/** @type {any} */ e) => e.points.length >= 2));
  });

  it('is drawn to the node of a subgraph that holds none', () => {
    const { nodes, edges } = layoutOf('flowchart TB\n subgraph o\n subgraph s\n end\n end\n A --> s');
    assert.deepEqual(nodes.map((/** @type {any} */ n) => n.id).sort(), ['A', 's']);
    assert.equal(edges[0].points.length, 2);
  });

  it('is a node of its id, with the text its click gives it, and prints as it read', () => {
    const source = 'flowchart TB\n  subgraph s [Core]\n    A\n  end\n  D --> s\n';
    const svg = renderToString(renderMermaid(source));
    assert.ok(svg.includes('data-from="D" data-to="s"') && svg.includes('<g class="mm-cluster mm-node" data-id="s">'), svg);
    const clicked = renderToString(renderMermaid('flowchart TB\n  subgraph s\n    A\n  end\n  D --> s\n  click s "https://example.test" "What it is"'));
    assert.ok(clicked.includes('data-id="s"><desc>What it is</desc>'), clicked);
    // one no link names is none
    assert.ok(renderToString(renderMermaid('flowchart TB\n  subgraph s\n    A\n  end')).includes('<g class="mm-cluster">'));
    assert.deepEqual(parseMermaid(toMermaid(parseMermaid(source))).ast, parseMermaid(source).ast);
  });

  it('keeps the tree it lays out as it was', () => {
    const doc = parseMermaid('flowchart TB\n subgraph s\n A --> B\n end\n D --> s');
    const before = JSON.stringify(doc);
    layoutDiagram(doc);
    assert.equal(JSON.stringify(doc), before);
  });

  it('ranks one node of each frame past twenty thousand pairs', () => {
    const many = (/** @type {string} */ name) => `subgraph ${name}\n ${Array.from({ length: 150 }, (_, i) => `${name}${i}`).join('\n ')}\n end`;
    const { nodes, edges } = layoutOf(`flowchart TB\n ${many('p')}\n ${many('q')}\n p --> q`);
    const y = new Map(nodes.map((/** @type {any} */ n) => [n.id, n.y]));
    assert.ok(y.get('p0') < y.get('q0') && y.get('p1') === y.get('q1'));
    assert.equal(edges.length, 1);
  });
});

describe('a composite state is a frame of its own', () => {
  const SOURCE = 'stateDiagram-v2\n [*] --> Idle\n Idle --> Active : start\n state Active {\n [*] --> Running\n Running --> Paused\n state Paused {\n'
    + ' [*] --> Soft\n }\n Running --> [*]\n }\n Active --> Idle : stop\n Active --> [*]';

  it('around its states and the dots of its own transitions', () => {
    for (const direction of ['TB', 'BT', 'LR', 'RL']) {
      const scene = layoutOf(SOURCE.replace('v2', `v2\n direction ${direction}`));
      const frames = by(scene.subgraphs);
      const nodes = by(scene.nodes);
      assert.deepEqual([...nodes.keys()], ['__start', '__start:Active', '__start:Paused', 'Idle', 'Running', 'Soft', '__end:Active', '__end']);
      const held = { Active: ['__start:Active', 'Running', '__end:Active', '__start:Paused', 'Soft'], Paused: ['__start:Paused', 'Soft'] };
      for (const [id, inside] of Object.entries(held)) {
        for (const [name, node] of nodes) assert.ok(inside.includes(name) ? within(frames.get(id), node) : apart(frames.get(id), node), `${id} and ${name}, ${direction}`);
      }
      assert.ok(within(frames.get('Active'), frames.get('Paused')));
      for (const edge of scene.edges) {
        for (const [id, p] of [[edge.from, edge.points[0]], [edge.to, edge.points.at(-1)]]) {
          if (frames.has(id)) assert.ok(onBorder(p, frames.get(id)), `${edge.from} to ${edge.to}, ${direction}`);
        }
      }
    }
  });

  it('drawn as a node of its name, which an alias keeps', () => {
    const svg = renderToString(renderMermaid('stateDiagram-v2\n state "run-a" as run_a {\n x --> y\n }\n z --> run_a'));
    assert.ok(svg.includes('<g class="mm-cluster mm-node" data-id="run-a">') && svg.includes('data-to="run-a"'), svg);
    assert.ok(!svg.includes('data-id="run_a"'));
  });

  it('and where two frames have one name, one of them is the node', () => {
    const { subgraphs } = layoutOf('flowchart TB\n x --> S\n subgraph S\n a\n end\n subgraph S\n b\n end');
    assert.deepEqual(subgraphs.map((/** @type {any} */ g) => [g.id, g.node ?? false]).sort(), [['S', false], ['S', true]]);
  });

  it('and a diagram without one keeps one start and one end', () => {
    const { nodes, subgraphs } = layoutOf('stateDiagram-v2\n [*] --> a\n [*] --> b\n a --> [*]\n b --> [*]');
    assert.deepEqual([nodes.map((/** @type {any} */ n) => n.id), subgraphs], [['__start', 'a', 'b', '__end'], []]);
  });
});
