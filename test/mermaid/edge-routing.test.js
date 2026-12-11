//@ts-check
/**
 * A flowchart or state edge never runs through a node it has nothing to do
 * with. An edge that spans more than one rank bends through a waypoint in
 * each rank between, in a slot of its own that the nodes of that rank step
 * aside for; a chart whose edges join neighbouring ranks keeps its straight
 * border-to-border lines; the order within a rank changes only where that
 * removes edge crossings; and the renderer draws an edge through every point
 * it is given, its arrowheads aimed along the end segments. Labels that would
 * overlap stand in rows across the gap between two ranks, each on its own
 * edge, and edges drawn twice between two nodes run on two lines.
 */
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import * as assert from 'node:assert/strict';

import { parseMermaid, layoutDiagram, renderMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

/** @param {string} source */
const sceneOf = (source) => layoutDiagram(parseMermaid(source));

/**
 * Whether the segment p→q enters the inside of box b (its border excluded).
 * @param {{x:number,y:number}} p @param {{x:number,y:number}} q
 * @param {{x:number,y:number,w:number,h:number}} b
 */
function segmentEnters(p, q, b) {
  const eps = 0.5;
  const x0 = b.x + eps, x1 = b.x + b.w - eps, y0 = b.y + eps, y1 = b.y + b.h - eps;
  let t0 = 0, t1 = 1;
  const dx = q.x - p.x, dy = q.y - p.y;
  for (const [pp, qq] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pp === 0) {
      if (qq < 0) return false;
      continue;
    }
    const t = qq / pp;
    if (pp < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    }
    else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
  }
  return t1 - t0 > 1e-9;
}

/** The nodes an edge's drawn path runs through, its own two ends aside. @param {any} scene @param {any} edge */
function nodesCrossed(scene, edge) {
  const crossed = [];
  for (const n of scene.nodes) {
    if (n.id === edge.from || n.id === edge.to) continue;
    for (let i = 1; i < edge.points.length; i++) {
      if (segmentEnters(edge.points[i - 1], edge.points[i], n)) {
        crossed.push(n.id);
        break;
      }
    }
  }
  return crossed;
}

/** @param {any} scene @param {string} from @param {string} to */
const edgeOf = (scene, from, to) => scene.edges.find((/** @type {any} */ e) => e.from === from && e.to === to);
/** @param {any} scene @param {string} id */
const nodeOf = (scene, id) => scene.nodes.find((/** @type {any} */ n) => n.id === id);

describe('an edge spanning ranks runs around the nodes between', function () {
  for (const dir of ['TD', 'LR', 'BT', 'RL']) {
    it(`A→C steps around B (${dir})`, () => {
      const scene = sceneOf(`flowchart ${dir}\n  A-->B\n  B-->C\n  A-->C`);
      const edge = edgeOf(scene, 'A', 'C');
      assert.deepEqual(nodesCrossed(scene, edge), []);
      assert.ok(edge.points.length > 2, 'the long edge bends');
      for (const e of scene.edges) assert.deepEqual(nodesCrossed(scene, e), [], `${e.from}→${e.to}`);
    });
  }

  it('steps around a tall node and a wide one', () => {
    for (const b of ['B["one<br>two<br>three<br>four"]', 'B["a label far wider than any other node here"]']) {
      for (const dir of ['TD', 'LR']) {
        const scene = sceneOf(`flowchart ${dir}\n  A-->${b}\n  B-->C\n  A-->C`);
        assert.deepEqual(nodesCrossed(scene, edgeOf(scene, 'A', 'C')), [], `${dir} ${b}`);
      }
    }
  });

  it('leaves both ends on the borders of its own nodes', () => {
    const scene = sceneOf('flowchart TD\n  A-->B\n  B-->C\n  A-->C');
    const edge = edgeOf(scene, 'A', 'C');
    const a = nodeOf(scene, 'A');
    const c = nodeOf(scene, 'C');
    const first = edge.points[0];
    const last = edge.points[edge.points.length - 1];
    assert.equal(first.y, a.y + a.h, 'leaves A through the side facing the next rank');
    assert.ok(first.x >= a.x && first.x <= a.x + a.w);
    assert.equal(last.y, c.y, 'enters C through the side facing the previous rank');
    assert.ok(last.x >= c.x && last.x <= c.x + c.w);
  });

  it('routes a back edge spanning ranks around the nodes between as well', () => {
    const scene = sceneOf('flowchart TD\n  A-->B\n  B-->C\n  C-->A');
    for (const e of scene.edges) assert.deepEqual(nodesCrossed(scene, e), [], `${e.from}→${e.to}`);
  });

  it('routes a state diagram the same way', () => {
    const scene = sceneOf('stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy\n  Busy --> Done\n  Idle --> Done\n  Done --> [*]');
    for (const e of scene.edges) assert.deepEqual(nodesCrossed(scene, e), [], `${e.from}→${e.to}`);
  });

  it('keeps every waypoint inside the canvas, after the frames shift it', () => {
    const scene = sceneOf('flowchart BT\n  subgraph S\n    A-->B\n  end\n  B-->C\n  A-->C\n  A-->D\n  D-->E\n  E-->C');
    for (const e of scene.edges) {
      for (const p of e.points) {
        assert.ok(p.x >= 0 && p.x <= scene.width && p.y >= 0 && p.y <= scene.height, JSON.stringify(p));
      }
    }
  });

  it('keeps the waypoints of an edge inside a subgraph inside its frame', () => {
    const scene = sceneOf('flowchart TD\n  subgraph S\n    A-->B\n    B-->C\n    A-->C\n  end\n  X-->B');
    const frame = scene.subgraphs[0];
    for (const p of edgeOf(scene, 'A', 'C').points) {
      assert.ok(p.x >= frame.x && p.x <= frame.x + frame.w && p.y >= frame.y && p.y <= frame.y + frame.h, JSON.stringify(p));
    }
  });

  it('keeps the label of a bent edge on the canvas', () => {
    const scene = sceneOf('flowchart TD\n  A-->B\n  B-->C\n  A-->|a label far wider than the chart is|C');
    const e = edgeOf(scene, 'A', 'C');
    assert.ok(e.labelPos.x - e.labelW / 2 >= 0 && e.labelPos.x + e.labelW / 2 <= scene.width, JSON.stringify(e.labelPos));
  });

  it('tells a waypoint from a node whose id looks like one', () => {
    // no reader spells such an id today; a document built by hand can
    const doc = parseMermaid('flowchart TD\n  A-->X\n  A-->B\n  B-->X');
    const odd = '\u00000:1';
    for (const n of doc.ast.nodes) if (n.id === 'X') n.id = odd;
    for (const e of doc.ast.edges) if (e.to === 'X') e.to = odd;
    const plain = sceneOf('flowchart TD\n  A-->X\n  A-->B\n  B-->X');
    assert.deepEqual(layoutDiagram(doc).edges.map((/** @type {any} */ e) => e.points), plain.edges.map((/** @type {any} */ e) => e.points));
  });

  it('keeps a chain of nodes with one feeder each on one line', () => {
    const scene = sceneOf('flowchart TD\n  observations([observations]) --> embed[[embed]]\n  embed --> novelty[[novelty]]\n'
      + '  novelty --> contradiction[[contradiction]]\n  contradiction --> crystallize[[crystallize]]\n  crystallize --> report(((report)))\n'
      + '  embed -->|embed| report\n  novelty -->|novelty| report\n  contradiction -->|contradiction| report\n  crystallize -->|crystallize| report');
    const axis = (/** @type {string} */ id) => nodeOf(scene, id).x + nodeOf(scene, id).w / 2;
    for (const id of ['embed', 'novelty', 'contradiction', 'crystallize', 'report']) {
      assert.ok(Math.abs(axis(id) - axis('observations')) < 0.05, `${id} at ${axis(id)}, observations at ${axis('observations')}`);
    }
    for (const e of scene.edges) assert.deepEqual(nodesCrossed(scene, e), [], `${e.from}→${e.to}`);
  });

  it('keeps a straight edge on its line, and its label with it, beside a long one', () => {
    const scene = sceneOf('flowchart LR\n  A -->|request| B\n  B -->|parse| C\n  C -->|store| D\n  A -->|shortcut| D');
    const centre = (/** @type {string} */ id) => nodeOf(scene, id).y + nodeOf(scene, id).h / 2;
    assert.ok(Math.abs(centre('A') - centre('B')) < 0.05, `A at ${centre('A')}, B at ${centre('B')}`);
    const distance = (/** @type {any} */ p, /** @type {any} */ edge) => {
      let best = Infinity;
      for (let i = 1; i < edge.points.length; i++) {
        const a = edge.points[i - 1];
        const b = edge.points[i];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy));
      }
      return best;
    };
    const request = edgeOf(scene, 'A', 'B');
    assert.ok(distance(request.labelPos, request) < distance(request.labelPos, edgeOf(scene, 'A', 'D')),
      JSON.stringify(request.labelPos));
  });

  it('moves the label of a bent edge to another of its segments when its longest is taken', () => {
    const scene = sceneOf('flowchart TD\n  n2 -->|a rather long label 1| n3\n  n0 -->|a rather long label 2| n2\n  n0 -->|a rather long label 4| n3');
    const boxes = scene.edges.map((/** @type {any} */ e) => ({ x: e.labelPos.x, y: e.labelPos.y, w: e.labelW, h: e.labelH }));
    const overlap = (/** @type {any} */ p, /** @type {any} */ q) => Math.abs(p.x - q.x) * 2 < p.w + q.w && Math.abs(p.y - q.y) * 2 < p.h + q.h;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlap(boxes[i], boxes[j]), `labels ${i} and ${j} overlap`);
    }
  });

  it('draws every edge straight past a bound on the waypoints', () => {
    // diagram text is untrusted: a thousand edges each spanning a thousand
    // ranks would ask for a million waypoints
    const lines = ['flowchart TD'];
    for (let i = 0; i < 999; i++) lines.push(`  n${i} --> n${i + 1}`);
    for (let k = 0; k < 1000; k++) lines.push('  n0 --> n999');
    const started = performance.now();
    const scene = sceneOf(lines.join('\n'));
    assert.ok(performance.now() - started < 2000);
    for (const e of scene.edges) assert.equal(e.points.length, 2);
  });


  it('lays out the same geometry every time', () => {
    const source = 'flowchart LR\n  A-->B\n  B-->C\n  C-->D\n  A-->D\n  B-->D\n  A-->C';
    assert.deepEqual(sceneOf(source), sceneOf(source));
  });
});

describe('a chart with nothing to step around keeps its straight edges', function () {
  it('draws an edge between neighbouring ranks as one clipped segment', () => {
    const scene = sceneOf('flowchart TD\n  A-->B\n  A-->C\n  B-->D\n  C-->D');
    for (const e of scene.edges) assert.equal(e.points.length, 2);
  });

  it('keeps the written order of a rank with no crossing to remove', () => {
    const scene = sceneOf('flowchart TD\n  A-->C\n  B-->D');
    assert.ok(nodeOf(scene, 'A').x < nodeOf(scene, 'B').x);
    assert.ok(nodeOf(scene, 'C').x < nodeOf(scene, 'D').x);
  });

});

describe('two edges each way and a self-loop show', function () {
  for (const dir of ['TD', 'LR', 'BT', 'RL']) {
    it(`draws A→B and B→A as two lines, each label on its own (${dir})`, () => {
      const scene = sceneOf(`flowchart ${dir}\n  A -->|go| B\n  B -->|back| A`);
      const [ab, ba] = scene.edges;
      assert.equal(ab.points.length, 2);
      assert.equal(ba.points.length, 2);
      // parallel, apart by twice the offset
      const across = (/** @type {any} */ p) => (dir === 'TD' || dir === 'BT' ? p.x : p.y);
      assert.ok(Math.abs(Math.abs(across(ab.points[0]) - across(ba.points[0])) - 12) < 0.05, JSON.stringify([ab.points, ba.points]));
      assert.ok(Math.abs(across(ab.points[0]) - across(ab.points[1])) < 0.05);
      // each end on its node's border
      for (const e of [ab, ba]) {
        const from = nodeOf(scene, e.from);
        const p = e.points[0];
        assert.ok(p.x >= from.x - 0.01 && p.x <= from.x + from.w + 0.01 && p.y >= from.y - 0.01 && p.y <= from.y + from.h + 0.01);
      }
      // each label nearer its own line, all on the canvas
      for (const [own, other] of [[ab, ba], [ba, ab]]) {
        assert.ok(Math.abs(across(own.labelPos) - across(own.points[0])) <= Math.abs(across(own.labelPos) - across(other.points[0])), `${own.label}`);
        assert.ok(own.labelPos.x - own.labelW / 2 >= 0 && own.labelPos.y - own.labelH / 2 >= 0
          && own.labelPos.x + own.labelW / 2 <= scene.width && own.labelPos.y + own.labelH / 2 <= scene.height, `${own.label} on the canvas`);
      }
    });

    it(`draws a self-loop on the side away from the flow, ends on the border (${dir})`, () => {
      const scene = sceneOf(`flowchart ${dir}\n  A --> B\n  B -->|again| B`);
      const b = nodeOf(scene, 'B');
      const loop = edgeOf(scene, 'B', 'B');
      assert.ok(loop.points.length > 3);
      const horizontal = dir === 'LR' || dir === 'RL';
      const first = loop.points[0];
      const last = loop.points[loop.points.length - 1];
      for (const p of [first, last]) {
        if (horizontal) assert.equal(p.y, b.y + b.h, 'on the bottom side');
        else assert.equal(p.x, b.x + b.w, 'on the right side');
      }
      for (const p of loop.points) {
        assert.ok(p.x >= 0 && p.y >= 0 && p.x <= scene.width && p.y <= scene.height, 'on the canvas');
        if (horizontal) assert.ok(p.y >= b.y + b.h - 0.01);
        else assert.ok(p.x >= b.x + b.w - 0.01);
      }
      const label = { x: loop.labelPos.x - loop.labelW / 2, y: loop.labelPos.y - loop.labelH / 2, w: loop.labelW, h: loop.labelH };
      assert.ok(label.x >= 0 && label.y >= 0 && label.x + label.w <= scene.width && label.y + label.h <= scene.height, 'label on the canvas');
      assert.ok(!(label.x < b.x + b.w && b.x < label.x + label.w && label.y < b.y + b.h && b.y < label.y + label.h), 'label off the node');
    });
  }

  it('renders a self-loop as a visible polyline with its arrowhead on the node', () => {
    const svg = renderToString(renderMermaid('flowchart TD\n  A-->A'));
    const d = /<path d="([^"]+)"/.exec(svg)?.[1] ?? '';
    assert.ok(d.split('L').length > 3, d);
  });
});

describe('the order within a rank removes crossings', function () {
  it('swaps a rank when that uncrosses two edges', () => {
    const scene = sceneOf('flowchart TD\n  A\n  B\n  C\n  D\n  A-->D\n  B-->C');
    const [ad, bc] = scene.edges;
    const ax = ad.points[0].x, dx = ad.points[1].x, bx = bc.points[0].x, cx = bc.points[1].x;
    assert.equal(Math.sign(ax - bx), Math.sign(dx - cx), 'the two edges no longer cross');
  });

  it('keeps the members of a subgraph side by side in their rank', () => {
    // uncrossing every edge would put R between P and Q; the order that
    // keeps them together still removes one of the two crossings
    const scene = sceneOf('flowchart TD\n  subgraph S\n    P\n    Q\n  end\n  R\n  X-->Q\n  Y-->R\n  Z-->P\n  X\n  Y\n  Z');
    const order = ['P', 'Q', 'R'].sort((a, b) => nodeOf(scene, a).x - nodeOf(scene, b).x);
    assert.deepEqual(order, ['Q', 'P', 'R']);
    const frame = scene.subgraphs[0];
    const r = nodeOf(scene, 'R');
    const inside = r.x < frame.x + frame.w && frame.x < r.x + r.w && r.y < frame.y + frame.h && frame.y < r.y + r.h;
    assert.equal(inside, false, 'the frame does not swallow R');
  });

  it('keeps a frame off another node in the order that uncrosses its edges', () => {
    // swapping n2 and n6 uncrosses the two edges, with S's frame, from n1 in
    // the first rank to n2 in the second, beside n6
    const scene = sceneOf('flowchart TD\n  subgraph S\n    n2\n    n1\n  end\n  n5 --> n6\n  n0 --> n2');
    assert.ok((nodeOf(scene, 'n2').x < nodeOf(scene, 'n6').x) === (nodeOf(scene, 'n0').x < nodeOf(scene, 'n5').x), 'the two edges do not cross');
    const frame = scene.subgraphs[0];
    const n = nodeOf(scene, 'n6');
    const inside = n.x < frame.x + frame.w && frame.x < n.x + n.w && n.y < frame.y + frame.h && frame.y < n.y + n.h;
    assert.equal(inside, false, 'the frame does not reach over n6');
  });
});

describe('the renderer draws an edge through every point', function () {
  it('draws the whole polyline and aims the arrowhead along the last segment', () => {
    const source = 'flowchart TD\n  A-->B\n  B-->C\n  A-->C';
    const edge = edgeOf(sceneOf(source), 'A', 'C');
    const svg = renderToString(renderMermaid(source));
    const group = svg.slice(svg.indexOf('data-edge="2"'));
    const d = /<path d="([^"]+)"/.exec(group)?.[1] ?? '';
    assert.equal(d.split('L').length, edge.points.length, `one segment per pair of points: ${d}`);
    const tip = edge.points[edge.points.length - 1];
    const before = edge.points[edge.points.length - 2];
    const polygon = /<polygon points="([^"]+)"/.exec(group)?.[1] ?? '';
    const [head, ...base] = polygon.trim().split(/\s+/).map((pt) => pt.split(',').map(Number));
    assert.deepEqual(head, [tip.x, tip.y]);
    // the base of the head sits back along the last segment, not toward A
    const mid = { x: (base[0][0] + base[1][0]) / 2, y: (base[0][1] + base[1][1]) / 2 };
    const along = { x: tip.x - before.x, y: tip.y - before.y };
    const back = { x: tip.x - mid.x, y: tip.y - mid.y };
    const cross = along.x * back.y - along.y * back.x;
    assert.ok(Math.abs(cross) < 0.05 * Math.hypot(along.x, along.y) * Math.hypot(back.x, back.y) + 0.05, polygon);
  });

  it('draws a two-point edge as it always has', () => {
    const svg = renderToString(renderMermaid('flowchart TD\n  A-->B'));
    assert.match(svg, /<path d="M\d+(\.\d+)?,\d+(\.\d+)? L\d+(\.\d+)?,\d+(\.\d+)?"/);
  });
});

describe('edges meeting at one node and labels beside other edges', function () {
  const PIPELINE = 'flowchart TD\nobservations([observations])\nembed[[embed]]\nnovelty[[novelty]]\n'
    + 'contradiction[[contradiction]]\ncrystallize[[crystallize]]\nreport(((report)))\n'
    + 'observations --> embed\nembed --> novelty\nnovelty --> contradiction\ncontradiction --> crystallize\n'
    + 'embed -->|embed| report\nnovelty -->|novelty| report\ncontradiction -->|contradiction| report\n'
    + 'crystallize -->|crystallize| report';

  /** Whether the segment p→q runs through the inside of a label box. @param {any} p @param {any} q @param {any} box */
  const crossesBox = (p, q, box) => segmentEnters(p, q, box);
  /** @param {any} e */
  const labelBox = (e) => ({ x: e.labelPos.x - e.labelW / 2, y: e.labelPos.y - e.labelH / 2, w: e.labelW, h: e.labelH });

  for (const dir of ['TD', 'LR', 'BT', 'RL']) {
    it(`spreads the ends of the edges into one node apart (${dir})`, () => {
      const scene = sceneOf(PIPELINE.replace('flowchart TD', `flowchart ${dir}`));
      const ends = scene.edges.filter((/** @type {any} */ e) => e.to === 'report').map((/** @type {any} */ e) => e.points[e.points.length - 1]);
      assert.equal(ends.length, 4);
      for (let i = 0; i < ends.length; i++) {
        for (let j = i + 1; j < ends.length; j++) {
          assert.ok(Math.hypot(ends[i].x - ends[j].x, ends[i].y - ends[j].y) >= 8, JSON.stringify(ends));
        }
      }
      // each end on the round node's outline, not in the air above it
      const report = nodeOf(scene, 'report');
      const r = report.w / 2;
      for (const p of ends) {
        const d = Math.hypot(p.x - (report.x + r), p.y - (report.y + report.h / 2));
        assert.ok(Math.abs(d - r) < 0.6, `${JSON.stringify(p)} is ${d} from the centre, radius ${r}`);
      }
      // and the edges do not cross one another on the way in
      const into = scene.edges.filter((/** @type {any} */ e) => e.to === 'report');
      for (let i = 0; i < into.length; i++) {
        for (let j = i + 1; j < into.length; j++) {
          const a = into[i].points.slice(-2);
          const b = into[j].points.slice(-2);
          const side = (/** @type {any} */ p, /** @type {any} */ q, /** @type {any} */ s) => Math.sign((q.x - p.x) * (s.y - p.y) - (q.y - p.y) * (s.x - p.x));
          const crossing = side(a[0], a[1], b[0]) * side(a[0], a[1], b[1]) < 0 && side(b[0], b[1], a[0]) * side(b[0], b[1], a[1]) < 0;
          assert.ok(!crossing, `${into[i].from} and ${into[j].from} cross`);
        }
      }
    });

    it(`keeps every label off the other edges (${dir})`, () => {
      const scene = sceneOf(PIPELINE.replace('flowchart TD', `flowchart ${dir}`));
      for (const e of scene.edges) {
        if (e.labelPos === null) continue;
        for (const other of scene.edges) {
          if (other === e) continue;
          for (let i = 1; i < other.points.length; i++) {
            assert.ok(!crossesBox(other.points[i - 1], other.points[i], labelBox(e)),
              `label "${e.label}" sits on ${other.from}→${other.to}`);
          }
        }
      }
    });
  }

  it('draws four separate arrowheads into report', async () => {
    const { compileMermaid } = await import('@jarenjs/mermaid');
    const svg = compileMermaid(PIPELINE).toSvgString();
    const tips = [];
    for (const m of svg.matchAll(/data-to="report"[^>]*>([\s\S]*?)<\/g>/g)) {
      const polygon = /<polygon points="([^"]+)"/.exec(m[1])?.[1];
      if (polygon !== undefined) tips.push(polygon.trim().split(/\s+/)[0]);
    }
    assert.equal(new Set(tips).size, 4, tips.join(' | '));
  });

  it('leaves a chart with no bent edge as it was: one shared end, straight labels', () => {
    // fan-in without a long edge: the edges still meet at the node's centre line
    const scene = sceneOf('flowchart TD\n  A --> D\n  B --> D\n  C --> D');
    const ends = scene.edges.map((/** @type {any} */ e) => e.points[1]);
    const d = nodeOf(scene, 'D');
    for (const p of ends) assert.equal(p.y, d.y);
  });
});

describe('labels that would overlap stand in rows, each on its own edge', function () {
  // ready fans out to three states, twice to one of them, and each of those
  // three meets both ends: every edge labelled, none spanning more than one rank
  const SWITCH = 'stateDiagram-v2\nready\nstate "run-stop" as run_stop\nstate "run-continue" as run_continue\n'
    + 'state "run-invalid" as run_invalid\nmerged\nfailed\n[*] --> ready\n'
    + 'ready --> run_stop : select […] / run-branch\nready --> run_continue : select […] / run-branch\n'
    + 'ready --> run_invalid : select […] / run-branch\nready --> run_invalid : select / run-branch\n'
    + 'run_stop --> merged : branch-committed\nrun_stop --> failed : branch-failed\n'
    + 'run_continue --> merged : branch-committed\nrun_continue --> failed : branch-failed\n'
    + 'run_invalid --> merged : branch-committed\nrun_invalid --> failed : branch-failed';
  const SWITCH_FLOW = 'flowchart TD\n'
    + '  ready -->|"select […] / run-branch"| run_stop[run-stop]\n'
    + '  ready -->|"select […] / run-branch"| run_continue[run-continue]\n'
    + '  ready -->|"select […] / run-branch"| run_invalid[run-invalid]\n'
    + '  ready -->|"select / run-branch"| run_invalid\n'
    + '  run_stop -->|branch-committed| merged\n  run_stop -->|branch-failed| failed\n'
    + '  run_continue -->|branch-committed| merged\n  run_continue -->|branch-failed| failed\n'
    + '  run_invalid -->|branch-committed| merged\n  run_invalid -->|branch-failed| failed';

  /** @param {any} e */
  const labelBox = (e) => ({ x: e.labelPos.x - e.labelW / 2, y: e.labelPos.y - e.labelH / 2, w: e.labelW, h: e.labelH });
  /** @param {any} a @param {any} b */
  const intersect = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  /** The distance from a point to an edge's drawn polyline. @param {any} p @param {any} edge */
  const offLine = (p, edge) => {
    let best = Infinity;
    for (let k = 1; k < edge.points.length; k++) {
      const a = edge.points[k - 1];
      const b = edge.points[k];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)));
    }
    return best;
  };
  /** @param {any} scene */
  const assertRows = (scene) => {
    const labelled = scene.edges.filter((/** @type {any} */ e) => e.labelPos !== null);
    for (let i = 0; i < labelled.length; i++) {
      for (let j = i + 1; j < labelled.length; j++) {
        const [a, b] = [labelled[i], labelled[j]];
        assert.ok(!intersect(labelBox(a), labelBox(b)),
          `"${a.label}" (${a.from}→${a.to}) and "${b.label}" (${b.from}→${b.to}) overlap`);
      }
    }
    for (const e of labelled) {
      const off = offLine(e.labelPos, e);
      assert.ok(off <= 1, `"${e.label}" (${e.from}→${e.to}) sits ${off} px off its own edge`);
    }
  };

  it('keeps the labels between ready and the three runs apart, each on its own edge', () => {
    const scene = sceneOf(SWITCH);
    const fan = scene.edges.filter((/** @type {any} */ e) => e.from === 'ready');
    assert.equal(fan.length, 4);
    assertRows({ edges: fan });
    // in rows across the gap, between ready and the runs
    const ready = nodeOf(scene, 'ready');
    const run = nodeOf(scene, 'run-stop');
    for (const e of fan) {
      const box = labelBox(e);
      assert.ok(box.y >= ready.y + ready.h && box.y + box.h <= run.y, `"${e.label}" stands in the gap`);
    }
  });

  it('keeps the six labels into merged and failed apart, each on its own edge', () => {
    const scene = sceneOf(SWITCH);
    const into = scene.edges.filter((/** @type {any} */ e) => e.to === 'merged' || e.to === 'failed');
    assert.equal(into.length, 6);
    assertRows({ edges: into });
    assertRows(scene);
  });

  it('draws the two edges from ready to run-invalid on two lines', () => {
    const scene = sceneOf(SWITCH);
    const twins = scene.edges.filter((/** @type {any} */ e) => e.from === 'ready' && e.to === 'run-invalid');
    assert.equal(twins.length, 2);
    const [a, b] = twins;
    assert.notDeepEqual(a.points, b.points);
    for (const end of [0, 1]) {
      const p = a.points[end === 0 ? 0 : a.points.length - 1];
      const q = b.points[end === 0 ? 0 : b.points.length - 1];
      assert.ok(Math.hypot(p.x - q.x, p.y - q.y) >= 8, `their ${end === 0 ? 'starts' : 'ends'} are apart`);
    }
    // each label nearer its own line than its twin's
    assert.ok(offLine(a.labelPos, a) < offLine(a.labelPos, b), `"${a.label}" sits on its own line`);
    assert.ok(offLine(b.labelPos, b) < offLine(b.labelPos, a), `"${b.label}" sits on its own line`);
  });

  it('spreads the three arrowheads into merged and into failed along the top side', () => {
    const scene = sceneOf(SWITCH);
    const boxes = scene.edges.filter((/** @type {any} */ e) => e.labelPos !== null).map(labelBox);
    for (const id of ['merged', 'failed']) {
      const node = nodeOf(scene, id);
      const tips = scene.edges.filter((/** @type {any} */ e) => e.to === id).map((/** @type {any} */ e) => e.points[e.points.length - 1]);
      assert.equal(tips.length, 3);
      for (const p of tips) {
        assert.ok(Math.abs(p.y - node.y) <= 0.5 && p.x > node.x && p.x < node.x + node.w,
          `${JSON.stringify(p)} meets the top side of ${id}`);
        for (const box of boxes) assert.ok(!intersect({ x: p.x - 4, y: p.y - 10, w: 8, h: 10 }, box), `a label covers an arrowhead into ${id}`);
      }
      for (let i = 0; i < tips.length; i++) {
        for (let j = i + 1; j < tips.length; j++) {
          assert.ok(Math.abs(tips[i].x - tips[j].x) >= 10, `${id}: ${JSON.stringify(tips)}`);
        }
      }
    }
  });

  for (const dir of ['TD', 'LR', 'BT', 'RL']) {
    it(`stands the labels of the same chart drawn as a flowchart in rows (${dir})`, () => {
      const scene = sceneOf(SWITCH_FLOW.replace('flowchart TD', `flowchart ${dir}`));
      assertRows(scene);
      const twins = scene.edges.filter((/** @type {any} */ e) => e.from === 'ready' && e.to === 'run_invalid');
      assert.notDeepEqual(twins[0].points, twins[1].points);
      for (const e of scene.edges) assert.deepEqual(nodesCrossed(scene, e), [], `${e.from}→${e.to}`);
    });
  }

  it('stands HTML labels in rows the same way', () => {
    const scene = layoutDiagram(parseMermaid(SWITCH), { htmlLabels: true });
    assert.equal(scene.htmlLabels, true);
    assertRows(scene);
  });

  for (const dir of ['TD', 'LR', 'BT', 'RL']) {
    it(`draws two edges one way and one back between the same nodes on three lines (${dir})`, () => {
      const scene = sceneOf(`flowchart ${dir}\n  A -->|first| B\n  A -->|second| B\n  B -->|back| A`);
      const lines = scene.edges.map((/** @type {any} */ e) => JSON.stringify(e.points));
      assert.equal(new Set(lines).size, 3, lines.join(' | '));
      assertRows(scene);
    });
  }

  it('keeps no rows in a gap past the bound on its labels', () => {
    let source = 'flowchart TD\n';
    for (let i = 0; i < 40; i++) source += `  A -->|label number ${i}| B\n`;
    const scene = sceneOf(source);
    const a = nodeOf(scene, 'A');
    const b = nodeOf(scene, 'B');
    assert.equal(b.y - (a.y + a.h), 54, 'the gap keeps its depth');
    assert.equal(new Set(scene.edges.map((/** @type {any} */ e) => JSON.stringify(e.points))).size, 40, 'every edge on its own line');
  });

  it('leaves a chart whose labels stand apart as it was, to the byte', async () => {
    const { compileMermaid } = await import('@jarenjs/mermaid');
    const charts = {
      // an invisible link beside a drawn one between the same nodes draws no second line
      '8c20c469ad0ab153': 'flowchart LR\n  A[[sub]] --> B[(db)]\n  B --o C(((two)))\n  C --x D{d}\n  D ~~~ E\n  D <--> E\n  E -.-> F([s])\n  F ==> G>a]',
      '7037f812e590c5f3': 'stateDiagram-v2\n  [*] --> idle\n  idle --> busy : start\n  busy --> idle : done\n  busy --> [*]',
      '051a31197791e480': 'flowchart TD\n  A -->|yes| B\n  A -->|no| C\n  A -->|maybe| D\n  B --> E\n  C --> E\n  D --> E',
      'c179d677734786fe': 'flowchart TD\nobservations([observations])\nembed[[embed]]\nnovelty[[novelty]]\n'
        + 'contradiction[[contradiction]]\ncrystallize[[crystallize]]\nreport(((report)))\n'
        + 'observations --> embed\nembed --> novelty\nnovelty --> contradiction\ncontradiction --> crystallize\n'
        + 'embed -->|embed| report\nnovelty -->|novelty| report\ncontradiction -->|contradiction| report\n'
        + 'crystallize -->|crystallize| report',
    };
    for (const [digest, source] of Object.entries(charts)) {
      const svg = compileMermaid(source).toSvgString();
      assert.equal(createHash('sha256').update(svg).digest('hex').slice(0, 16), digest, source.split('\n')[0]);
    }
  });
});
