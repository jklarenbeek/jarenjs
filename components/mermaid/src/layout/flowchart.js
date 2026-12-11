//@ts-check
/**
 * @file Flowchart layout: a compact "dagre-lite" — longest-path rank
 * assignment, a waypoint in every rank an edge passes, crossing reduction
 * within the ranks, banded coordinate assignment, and border-clipped edge
 * routing: an edge between neighbouring ranks is one straight segment (two
 * each way between the same nodes side by side), one spanning more ranks a
 * polyline through its waypoints, a self-loop a small arc. Pure and
 * deterministic (same AST → identical geometry), so the golden-JSON
 * tests catch any drift. Output is a host-free `PositionedDiagram`.
 */

import { measureText, textWidth } from '@jarenjs/view/helpers';
import { coord as round } from '../utils.js';
import { readLabel, lineText, appendRun } from '../label-text.js';

import { resolveNodeStyles } from '../styles.js';

const FONT_SIZE = 14;
const PAD_X = 14;
const PAD_Y = 9;
const MIN_W = 48;
const MIN_H = 34;
const RANK_SEP = 54;
const NODE_SEP = 40;
const MARGIN = 12;
const SUBGRAPH_PAD = 18;
const SUBGRAPH_LABEL_H = 22;
/** The gap between two waypoint slots in a rank; a slot and a node keep the
 * mean of this and NODE_SEP. */
const EDGE_SEP = 20;
/** How many barycenter sweeps (alternately down and up) may reorder the ranks. */
const ORDER_SWEEPS = 8;
/** The most waypoints one chart lays out: diagram text is untrusted, and ten
 * thousand edges each spanning a thousand ranks would ask for ten million.
 * Past it every edge of the chart is drawn straight, as one segment. */
const MAX_WAYPOINTS = 5000;
/** How far each of two edges between the same two nodes, one each way,
 * runs beside the line between their centres. */
const PAIR_OFFSET = 6;
/** A self-loop: its radius along the node, how far out it reaches (in
 * radii), the points it is drawn with, and the gap to its label. */
const LOOP_RADIUS = 12;
const LOOP_REACH = 1.4;
const LOOP_STEPS = 6;
const LOOP_LABEL_GAP = 4;
/** How far from each corner of a node's side its spread ends stay, as a
 * share of the side. */
const PORT_MARGIN = 0.1;
/** The least gap between two spread ends that leaves a lone straight edge
 * the middle of its side; closer, all spread evenly. */
const PORT_GAP = 10;
/** The key of an edge's waypoint in a rank (made unlike every node id where
 * it is used). */
const waypointKey = (/** @type {number} */ edge, /** @type {number} */ r) => `\u0000${edge}:${r}`;
/** Mermaid's default `flowchart.wrappingWidth`: the widest an HTML label
 * line grows before it wraps. */
const WRAPPING_WIDTH = 200;

/**
 * How the labels are drawn, which decides how they are measured.
 * @typedef {object} FlowchartLayoutOptions
 * @property {boolean} [htmlLabels] the labels are HTML (`foreignObject`):
 *   each line wraps at `wrappingWidth`, the scene carries the wrapped
 *   `lines` of every node and edge label, and the boxes are sized for them
 * @property {number} [wrappingWidth] the widest an HTML label line grows
 *   before it wraps, in px (default 200, Mermaid's)
 * @property {ReadonlyMap<string, { w: number, h: number }>} [sizes] the size
 *   of each node the caller measured itself (a class or entity box), in
 *   place of one sized for its label
 * @property {number} [rankSep] the gap between two ranks (default 54)
 * @property {(label: string) => import('../label-text.js').LabelLine[]} [readLines]
 *   how an SVG label reads into lines, where not as a flowchart's
 */

/**
 * Lay out a flowchart. A chart whose edge labels overlap or whose edges run
 * on one line is laid out again with its labels in rows (see `layoutPass`),
 * and keeps that layout where it is less crowded; any other chart keeps the
 * first.
 * @param {any} ast flowchart AST
 * @param {FlowchartLayoutOptions} [options]
 * @returns {any} PositionedDiagram
 */
export function layoutFlowchart(ast, options = {}) {
  const scene = layoutPass(ast, options, false);
  const crowded = crowding(scene);
  if (crowded === 0) return scene;
  const rowed = layoutPass(ast, options, true);
  return crowding(rowed) < crowded ? rowed : scene;
}

/**
 * How crowded a scene's edges are: the pairs of labels whose boxes overlap,
 * and the pairs of drawn edges that run on one line (an invisible link draws
 * none, and a self-loop is its own).
 * @param {any} scene
 * @returns {number}
 */
function crowding(scene) {
  let count = 0;
  const labelled = scene.edges.filter((/** @type {any} */ e) => e.labelPos !== null);
  for (let i = 0; i < labelled.length; i++) {
    const a = labelled[i];
    for (let j = i + 1; j < labelled.length; j++) {
      const b = labelled[j];
      if (Math.abs(a.labelPos.x - b.labelPos.x) * 2 < a.labelW + b.labelW
        && Math.abs(a.labelPos.y - b.labelPos.y) * 2 < a.labelH + b.labelH) count++;
    }
  }
  /** @type {Map<string, number>} */
  const lines = new Map();
  for (const e of scene.edges) {
    if (e.from === e.to || e.stroke === 'invisible' || e.points.length < 2) continue;
    const key = e.points.map((/** @type {any} */ p) => p.x + ',' + p.y).join(' ');
    const seen = lines.get(key) ?? 0;
    count += seen;
    lines.set(key, seen + 1);
  }
  return count;
}

/**
 * Each node's rank: one past the last of those that lead to it. An edge that
 * closes a cycle leads back, and counts for none: the one that returns to a
 * node the walk is still under, the walk starting at the nodes nothing leads
 * to and then at the rest, in the source's order, along its edges in theirs.
 * @param {any} ast flowchart AST
 * @returns {Map<string, number>}
 */
function rankNodes(ast) {
  /** @type {Map<string, { to: string[], next: number, seen: 0 | 1 | 2 }>} a node's edges out, and how far the walk is through them */
  const walk = new Map();
  for (const node of ast.nodes) walk.set(node.id, { to: [], next: 0, seen: 0 });
  /** @type {Map<string, number>} */
  const rank = new Map();
  const led = new Set();
  for (const e of ast.edges) {
    if (e.from === e.to || !walk.has(e.to)) continue;
    led.add(e.to);
    const from = walk.get(e.from);
    if (from !== undefined) from.to.push(e.to);
    // an edge out of no node stands in the rank above
    else rank.set(e.to, 1);
  }
  /** @type {string[]} every node before those that lead to it */
  const done = [];
  const ids = ast.nodes.map((/** @type {any} */ node) => node.id);
  for (const root of [...ids.filter((/** @type {string} */ id) => !led.has(id)), ...ids]) {
    const stack = walk.get(root)?.seen === 0 ? [root] : [];
    while (stack.length > 0) {
      const id = stack[stack.length - 1];
      const at = /** @type {{ to: string[], next: number, seen: 0 | 1 | 2 }} */ (walk.get(id));
      at.seen = 1;
      if (at.next === at.to.length) {
        at.seen = 2;
        done.push(id);
        stack.pop();
        continue;
      }
      const to = at.to[at.next];
      const seen = walk.get(to)?.seen;
      if (seen === 0) stack.push(to);
      // the walk is still under it: the edge leads back
      if (seen === 1) at.to.splice(at.next, 1);
      else at.next++;
    }
  }
  for (const id of done.reverse()) {
    const r = rank.get(id) ?? 0;
    rank.set(id, r);
    for (const to of walk.get(id)?.to ?? []) rank.set(to, Math.max(rank.get(to) ?? 0, r + 1));
  }
  return rank;
}

/**
 * One layout of a flowchart. With `rows`, the labels of the edges between
 * two neighbouring ranks (a bent edge's where it leaves its node, unless its
 * first waypoint keeps it a room) stand in rows across the gap between them,
 * each on its own edge's line where no other label stands, the gap as deep
 * as its rows; the ends of the edges meeting one side of a node spread along
 * it; and edges drawn between the same two nodes the same way run side by
 * side.
 * @param {any} ast flowchart AST
 * @param {FlowchartLayoutOptions} options
 * @param {boolean} rows
 * @returns {any} PositionedDiagram
 */
function layoutPass(ast, options, rows) {
  const nodeStyles = resolveNodeStyles(ast);
  const dir = ast.direction || 'TB';
  const horizontal = dir === 'LR' || dir === 'RL';
  // The label's lines as they are drawn (label-text.js, the renderers'
  // reading too): SVG text breaks only where the author did; an HTML label
  // also wraps at the wrapping width, measured with the same advance table,
  // so a box fits its label with no DOM to ask.
  const html = options.htmlLabels === true;
  const wrapAt = options.wrappingWidth ?? WRAPPING_WIDTH;
  const linesOf = html
    ? (/** @type {string} */ label) => readLabel(label).flatMap((line) => wrapLine(line, wrapAt))
    : options.readLines ?? readLabel;
  const rankSep = options.rankSep ?? RANK_SEP;

  // 1. Node boxes from label metrics.
  /** @type {Map<string, any>} */
  const boxes = new Map();
  for (const node of ast.nodes) {
    const size = options.sizes?.get(node.id);
    boxes.set(node.id, size === undefined ? sizeNode(node, linesOf(node.label), dir)
      : { x: 0, y: 0, w: size.w, h: size.h, lines: [] });
  }

  // 2. Rank assignment (longest path, a cycle's closing edges left out).
  const rank = rankNodes(ast);

  // 3. Group by rank in AST order. An edge spanning more than one rank (either
  // way) gets a waypoint in each rank between: a slot of its own in that
  // rank's order, so the nodes there step aside for it.
  /** @type {Map<number, string[]>} */
  const ranks = new Map();
  let maxRank = 0;
  for (const node of ast.nodes) {
    const r = rank.get(node.id);
    if (!ranks.has(r)) ranks.set(r, []);
    ranks.get(r).push(node.id);
    if (r > maxRank) maxRank = r;
  }
  /** @type {any[]} the item keys each edge passes, rank by rank, or null */
  const chains = ast.edges.map((e) => {
    if (!boxes.has(e.from) || !boxes.has(e.to)) return null;
    return rank.get(e.from) === rank.get(e.to) ? null : [e.from, e.to];
  });
  let wanted = 0;
  for (const chain of chains) if (chain !== null) wanted += Math.abs(rank.get(chain[1]) - rank.get(chain[0])) - 1;
  if (wanted > MAX_WAYPOINTS) {
    chains.forEach((chain, i) => {
      if (chain !== null && Math.abs(rank.get(chain[1]) - rank.get(chain[0])) > 1) chains[i] = null;
    });
  }
  /** @type {Map<string, any>} a waypoint's box: no extent along the flow, a
   * rank of its own; the first waypoint of a labelled edge is as wide across
   * the flow as its label, which sits there, in a room no other line enters
   * (a label no wider than the wrapping width: a longer one would widen the
   * whole chart, and finds its place among the lines instead) */
  const slots = new Map();
  chains.forEach((chain, i) => {
    if (chain === null) return;
    const from = rank.get(chain[0]);
    const to = rank.get(chain[1]);
    const step = to > from ? 1 : -1;
    const label = ast.edges[i].label;
    const room = label == null || Math.abs(to - from) < 2 ? null : measureLines(linesOf(label));
    for (let r = from + step; r !== to; r += step) {
      let key = waypointKey(i, r);
      while (boxes.has(key)) key += '\u0000';
      const holds = room !== null && r === from + step && room.width <= wrapAt;
      slots.set(key, {
        x: 0, y: 0,
        w: holds && !horizontal ? room.width + LABEL_PAD : 0,
        h: holds && horizontal ? room.height + LABEL_PAD / 2 : 0,
        rank: r, edge: i, label: holds,
      });
      chain.splice(chain.length - 1, 0, key);
      // first into its rank where the item before it on the chain stands
      // in its own: the sweeps below take it from there
      const before = chain[chain.length - 3];
      const prev = ranks.get(r - step) ?? [];
      if (!ranks.has(r)) ranks.set(r, []);
      const here = ranks.get(r);
      const at = (prev.indexOf(before) + 0.5) / Math.max(prev.length, 1);
      here.splice(Math.round(at * here.length), 0, key);
    }
  });
  const itemBox = (/** @type {string} */ key) => boxes.get(key) ?? slots.get(key);
  const rankOfItem = (/** @type {string} */ key) => slots.get(key)?.rank ?? rank.get(key);
  const crossExtentOf = (/** @type {any} */ b) => (horizontal ? b.h : b.w);

  // 4. Cross-axis extent per rank and the along-axis band offsets. A
  // waypoint's main-axis extent is none, so the bands are the nodes'.
  const gapOf = (/** @type {string} */ a, /** @type {string} */ b) =>
    (slots.has(a) ? EDGE_SEP : NODE_SEP) / 2 + (slots.has(b) ? EDGE_SEP : NODE_SEP) / 2;
  const sepOf = (/** @type {string[]} */ ids, /** @type {number} */ i) =>
    i === 0 ? 0 : slots.size === 0 ? NODE_SEP : gapOf(ids[i - 1], ids[i]);
  // In a chart with waypoints, the gap after a rank also fits the label of
  // an edge from it to the next rank, as wide as it runs along the flow, so
  // the label stays on its own line rather than stepping aside onto
  // another edge's.
  /** @type {number[]} */
  const gapAfter = [];
  if (slots.size > 0) {
    ast.edges.forEach((e, i) => {
      const chain = chains[i];
      if (chain === null || chain.length !== 2 || e.label == null) return;
      const r = Math.min(rank.get(e.from), rank.get(e.to));
      const m = measureLines(linesOf(e.label));
      const along = horizontal ? m.width + LABEL_PAD : m.height + LABEL_PAD / 2;
      gapAfter[r] = Math.max(gapAfter[r] ?? rankSep, along + 2 * LABEL_PAD);
    });
  }
  const bandStart = []; // cumulative main-axis position per rank
  const bandSize = []; // main-axis size (height for TB, width for LR) per rank
  let mainCursor = MARGIN;
  for (let r = 0; r <= maxRank; r++) {
    let mainMax = 0;
    for (const id of ranks.get(r) ?? []) {
      const b = itemBox(id);
      const main = horizontal ? b.w : b.h;
      if (main > mainMax) mainMax = main;
    }
    bandStart[r] = mainCursor;
    bandSize[r] = mainMax;
    mainCursor += mainMax + (r < maxRank ? gapAfter[r] ?? rankSep : rankSep);
  }
  let mainTotal = mainCursor - rankSep + MARGIN;
  const bandEnd = (/** @type {number} */ r) => bandStart[r] + bandSize[r];

  // 5. Place nodes and waypoints: center each rank on the cross axis. Each
  // keeps its unflipped main-axis start and cross-axis center, which the
  // edge routes are drawn from.
  let maxCross = 0;
  const place = () => {
    maxCross = 0;
    for (let r = 0; r <= maxRank; r++) {
      const ids = ranks.get(r) ?? [];
      let crossTotal = 0;
      for (let i = 0; i < ids.length; i++) crossTotal += crossExtentOf(itemBox(ids[i])) + sepOf(ids, i);
      if (crossTotal > maxCross) maxCross = crossTotal;
    }
    for (let r = 0; r <= maxRank; r++) {
      const ids = ranks.get(r) ?? [];
      let crossTotal = 0;
      for (let i = 0; i < ids.length; i++) crossTotal += crossExtentOf(itemBox(ids[i])) + sepOf(ids, i);
      let cross = MARGIN + (maxCross - crossTotal) / 2;
      for (let i = 0; i < ids.length; i++) {
        const b = itemBox(ids[i]);
        const main = horizontal ? b.w : b.h;
        const crossExtent = crossExtentOf(b);
        const mainPos = bandStart[r] + (bandSize[r] - main) / 2;
        if (horizontal) {
          b.x = mainPos;
          b.y = cross;
        }
        else {
          b.x = cross;
          b.y = mainPos;
        }
        b.main = mainPos;
        b.cross = cross + crossExtent / 2;
        cross += crossExtent + (i + 1 < ids.length ? sepOf(ids, i + 1) : NODE_SEP);
      }
    }
  };
  // The sweeps' order is kept only if its frames swallow no more nodes
  // than the written order's do: each rank keeps a subgraph's members side
  // by side, but a frame spans its members' ranks and may still reach over
  // a node another rank centred under it.
  const written = new Map([...ranks].map(([r, ids]) => [r, ids.slice()]));
  const reordered = ast.edges.length > 1
    && reduceCrossings(ranks, maxRank, chains, rankOfItem, clusterPaths(ast, chains, slots));
  place();
  if (reordered && ast.subgraphs.length > 0) {
    const swallowed = () => frameOverlaps(ast, boxes, horizontal);
    const after = swallowed();
    const sorted = new Map(ranks);
    for (const [r, ids] of written) ranks.set(r, ids);
    place();
    if (after <= swallowed()) {
      for (const [r, ids] of sorted) ranks.set(r, ids);
      place();
    }
  }

  // In a chart with waypoints, each node then moves (rank by rank, top
  // down) onto the mean of the nodes right above that feed it, so a node
  // with one feeder sits on its feeder's axis and a chain of them on one
  // line; the nodes of a rank
  // keep their order and gaps, with room left for the waypoints between
  // them, which then take the places nearest their own feeders that the
  // nodes leave. The whole drawing then moves back to the margin. As with
  // the order, frames may not come to reach over more nodes than before.
  const centred = slots.size > 0 && ast.subgraphs.length > 0
    ? { swallowed: frameOverlaps(ast, boxes, horizontal), maxCross, at: [...boxes.values(), ...slots.values()].map((b) => [b, b.x, b.y, b.cross]) }
    : null;
  if (slots.size > 0) {
    /** @type {Map<string, string[]>} */
    const up = new Map();
    for (const chain of chains) {
      if (chain === null) continue;
      for (let k = 1; k < chain.length; k++) {
        const [hi, lo] = rankOfItem(chain[k - 1]) < rankOfItem(chain[k]) ? [chain[k - 1], chain[k]] : [chain[k], chain[k - 1]];
        if (up.has(lo)) up.get(lo).push(hi);
        else up.set(lo, [hi]);
      }
    }
    for (let r = 1; r <= maxRank; r++) {
      const ids = ranks.get(r) ?? [];
      if (ids.length === 0) continue;
      const items = ids.map((key) => itemBox(key));
      // each item's least distance past the first one's center: placed as
      // `at - offset`, an order that never decreases keeps every gap
      const offset = [0];
      for (let i = 1; i < ids.length; i++) {
        offset.push(offset[i - 1] + crossExtentOf(items[i - 1]) / 2 + gapOf(ids[i - 1], ids[i]) + crossExtentOf(items[i]) / 2);
      }
      // a node follows the nodes right above it that feed it, or, fed by
      // long edges alone, their waypoints; a waypoint the item before it
      const want = (/** @type {number} */ i) => {
        const above = up.get(ids[i]) ?? [];
        const nodesAbove = above.filter((key) => !slots.has(key));
        const feeders = nodesAbove.length > 0 ? nodesAbove : above;
        if (feeders.length === 0) return items[i].cross - offset[i];
        let at = 0;
        for (const other of feeders) at += itemBox(other).cross;
        return at / feeders.length - offset[i];
      };
      const placed = ids.map(() => 0);
      const nodeAt = [];
      for (let i = 0; i < ids.length; i++) if (!slots.has(ids[i])) nodeAt.push(i);
      fitInOrder(nodeAt.map((i) => ({ at: want(i), weight: 1 }))).forEach((y, k) => { placed[nodeAt[k]] = y; });
      // the waypoints of each run between two nodes, within the room left
      for (let i = 0; i < ids.length;) {
        if (!slots.has(ids[i])) {
          i++;
          continue;
        }
        let j = i;
        while (j < ids.length && slots.has(ids[j])) j++;
        const low = i === 0 ? -Infinity : placed[i - 1];
        const high = j === ids.length ? Infinity : placed[j];
        const run = fitInOrder(ids.slice(i, j).map((_, k) => ({ at: want(i + k), weight: 1 })));
        run.forEach((y, k) => { placed[i + k] = Math.min(Math.max(y, low), high); });
        i = j;
      }
      ids.forEach((_, i) => { items[i].cross = placed[i] + offset[i]; });
    }
    let low = Infinity;
    let high = -Infinity;
    for (const ids of ranks.values()) {
      for (const key of ids) {
        const b = itemBox(key);
        low = Math.min(low, b.cross - crossExtentOf(b) / 2);
        high = Math.max(high, b.cross + crossExtentOf(b) / 2);
      }
    }
    maxCross = high - low;
    for (const ids of ranks.values()) {
      for (const key of ids) {
        const b = itemBox(key);
        b.cross += MARGIN - low;
        if (horizontal) b.y = b.cross - b.h / 2;
        else b.x = b.cross - b.w / 2;
      }
    }
    if (centred !== null && frameOverlaps(ast, boxes, horizontal) > centred.swallowed) {
      maxCross = centred.maxCross;
      for (const [b, x, y, cross] of centred.at) {
        b.x = x;
        b.y = y;
        b.cross = cross;
      }
    }
  }

  /** @type {Set<string>} the straight edges, as `from NUL to` */
  const straight = new Set();
  ast.edges.forEach((e, i) => {
    const chain = chains[i];
    if (e.from !== e.to && boxes.has(e.from) && boxes.has(e.to) && (chain === null || chain.length === 2)) {
      straight.add(e.from + '\u0000' + e.to);
    }
  });
  /** @type {Set<string>} the straight edges with a straight edge back */
  const twoWay = new Set([...straight].filter((key) => {
    const [from, to] = key.split('\u0000');
    return straight.has(to + '\u0000' + from);
  }));
  // Ports: where several edges meet one side of a node and one of them is
  // bent, their ends spread along that side in the order of where each
  // comes from (the waypoint or node next along it), so neither their lines
  // nor their arrowheads meet. A lone straight edge among them keeps the
  // middle where the others still fit in the halves it leaves them. A chart
  // with no bent edge keeps one shared end per side, unless its labels stand
  // in rows: then the ends at every side met by several spread.
  /** @type {Map<string, number>} `<edge>:0` (its start) or `<edge>:1` (its end) → cross position */
  const ports = new Map();
  if (slots.size > 0 || rows) {
    /** @type {Map<string, { port: string, from: number, bent: boolean, edge: number }[]>} */
    const sides = new Map();
    ast.edges.forEach((e, i) => {
      const chain = chains[i];
      if (chain === null || e.from === e.to || twoWay.has(e.from + '\u0000' + e.to)) return;
      for (const end of [0, 1]) {
        const node = end === 0 ? e.from : e.to;
        const next = end === 0 ? chain[1] : chain[chain.length - 2];
        const key = node + '\u0000' + (rankOfItem(next) > rank.get(node) ? 'after' : 'before');
        if (!sides.has(key)) sides.set(key, []);
        sides.get(key).push({ port: i + ':' + end, from: itemBox(next).cross, bent: chain.length > 2, edge: i });
      }
    });
    for (const [key, list] of sides) {
      if (list.length < 2 || (!rows && !list.some((end) => end.bent))) continue;
      const box = boxes.get(key.slice(0, key.lastIndexOf('\u0000')));
      list.sort((p, q) => p.from - q.from || p.edge - q.edge);
      const reach = crossExtentOf(box) / 2 - crossExtentOf(box) * PORT_MARGIN;
      const lone = list.filter((end) => !end.bent);
      const middle = lone.length === 1 ? list.indexOf(lone[0]) : -1;
      const crowded = Math.max(middle, list.length - 1 - middle);
      if (middle >= 0 && reach / crowded >= PORT_GAP) {
        // the straight edge keeps the middle; the rest share the two halves
        list.forEach((end, k) => {
          const offset = k < middle ? -reach * (middle - k) / middle : k > middle ? reach * (k - middle) / (list.length - 1 - middle) : 0;
          ports.set(end.port, box.cross + offset);
        });
      }
      else {
        list.forEach((end, k) => ports.set(end.port, box.cross - reach + (2 * reach * (k + 0.5)) / list.length));
      }
    }
  }
  // With rows, each straight edge between the same two nodes the same way
  // as an earlier one counts how many came before it (`twins`), and a pair
  // each way runs that many offsets further out.
  /** @type {number[]} */
  const twins = ast.edges.map(() => 0);
  if (rows) {
    /** @type {Map<string, number>} */
    const seen = new Map();
    ast.edges.forEach((e, i) => {
      const key = e.from + '\u0000' + e.to;
      if (!straight.has(key) || e.stroke === 'invisible') return;
      twins[i] = seen.get(key) ?? 0;
      seen.set(key, twins[i] + 1);
    });
  }
  /** How far each edge of a pair each way runs beside the centre line. */
  const pairApart = (/** @type {any} */ a, /** @type {any} */ b, /** @type {number} */ i) =>
    Math.min(PAIR_OFFSET, 0.4 * Math.min(a.w, a.h, b.w, b.h)) * (1 + 2 * twins[i]);

  // Rows: the labels of the edges across the gap between two neighbouring
  // ranks, as many rows deep as it takes for no two in one row to overlap
  // (or one more, where that frees more than one line), each label in the
  // row whose box runs across the fewest other lines there (the first row of
  // equals) and centred on its own edge's line. The gap grows to hold the
  // rows, and every rank past it moves on.
  /** @type {Map<number, number>} edge → the unflipped main position of its label */
  const rowOf = new Map();
  if (rows) {
    /** @type {Map<number, { gap: number, at: number }>} edge → its row, from the end of the gap's first rank */
    const rowIn = new Map();
    const extent = (/** @type {any} */ box) => (horizontal ? box.w : box.h);
    /** @type {Map<number, { edge: number, step: number, label: boolean }[]>}
     * the stretches of the edges across each gap: the `step`-th of the edge's
     * chain, and whether its label stands in that gap's rows (a straight
     * edge's, and a bent edge's that has no room at its first waypoint, on
     * the stretch it leaves its node by) */
    const across = new Map();
    ast.edges.forEach((e, i) => {
      const chain = chains[i];
      if (chain === null || e.from === e.to) return;
      for (let step = 1; step < chain.length; step++) {
        const r = Math.min(rankOfItem(chain[step - 1]), rankOfItem(chain[step]));
        const label = step === 1 && e.label != null && !slots.get(chain[1])?.label;
        if (!across.has(r)) across.set(r, []);
        /** @type {any[]} */ (across.get(r)).push({ edge: i, step, label });
      }
    });
    // The line a stretch across gap `r` is drawn on, as two (main, cross)
    // points, main measured from the end of rank r, for a gap `depth` deep. A
    // straight edge runs from a spread end at its side, or from a node's
    // centre, a pair each way set off to its own right; a bent one runs from
    // the edge of one band to the next, at its ends' places across.
    const lineOf = (/** @type {{ edge: number, step: number }} */ stretch, /** @type {number} */ r, /** @type {number} */ depth) => {
      const i = stretch.edge;
      const e = ast.edges[i];
      const chain = /** @type {string[]} */ (chains[i]);
      const anchor = (/** @type {number} */ k) => {
        const key = chain[k];
        const top = rankOfItem(key) === r;
        const end = k === 0 ? 0 : k === chain.length - 1 ? 1 : -1;
        const port = end < 0 ? undefined : ports.get(i + ':' + end);
        if (chain.length > 2) return [top ? 0 : depth, slots.get(key)?.cross ?? port ?? itemBox(key).cross];
        const box = boxes.get(key);
        const offset = top ? box.main - bandEnd(r) : depth + box.main - bandStart[r + 1];
        if (port === undefined) return [offset + extent(box) / 2, box.cross];
        return [offset + (top ? extent(box) : 0), port];
      };
      const p = anchor(stretch.step - 1);
      const q = anchor(stretch.step);
      if (chain.length > 2 || !twoWay.has(e.to + '\u0000' + e.from)) return [p, q];
      const length = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      const apart = pairApart(boxes.get(e.from), boxes.get(e.to), i) / length;
      // the drawn right of the line, in (main, cross): the flips mirror it
      const turn = dir === 'BT' || dir === 'LR' ? -1 : 1;
      const dm = turn * (q[1] - p[1]) * apart;
      const dc = -turn * (q[0] - p[0]) * apart;
      return [[p[0] + dm, p[1] + dc], [q[0] + dm, q[1] + dc]];
    };
    const crossAt = (/** @type {number[][]} */ line, /** @type {number} */ main) => {
      const [p, q] = line;
      return q[0] === p[0] ? p[1] : p[1] + ((q[1] - p[1]) * (main - p[0])) / (q[0] - p[0]);
    };
    let grew = false;
    for (const [r, list] of across) {
      const labelled = list.filter((stretch) => stretch.label);
      // past the bound, the gap's labels find their places as in any chart
      if (labelled.length === 0 || labelled.length > MAX_ROW_LABELS || list.length > MAX_ROW_LINES) continue;
      const size = new Map(labelled.map((stretch) => {
        const m = measureLines(linesOf(ast.edges[stretch.edge].label));
        const w = m.width + LABEL_PAD;
        const h = m.height + LABEL_PAD / 2;
        return [stretch, horizontal ? [w, h] : [h, w]];
      }));
      const row = Math.max(...labelled.map((stretch) => size.get(stretch)[0]));
      const before = gapAfter[r] ?? rankSep;
      // The labels in `count` rows (each as deep as the deepest label, or as
      // its own `deep`), each in the free row (or the one `given`) whose box
      // runs across the fewest other lines; null where one finds no free row.
      const fill = (/** @type {number} */ count, /** @type {Map<any, number> | null} */ given, /** @type {number[] | null} */ deep = null) => {
        const sizes = Array.from({ length: count }, (_, k) => deep?.[k] ?? row);
        const total = sizes.reduce((sum, d) => sum + d, 0) + (count - 1) * ROW_GAP;
        const depth = Math.max(before, total + 2 * LABEL_PAD);
        const starts = [(depth - total) / 2];
        for (let k = 1; k < count; k++) starts.push(starts[k - 1] + sizes[k - 1] + ROW_GAP);
        const at = (/** @type {number} */ k) => starts[k] + sizes[k] / 2;
        const lines = new Map(list.map((stretch) => [stretch, lineOf(stretch, r, depth)]));
        /** @type {any[][]} the label boxes in each row */
        const taken = Array.from({ length: count }, () => []);
        /** @type {Map<any, number>} */
        const chosen = new Map();
        let crossings = 0;
        for (const i of labelled) {
          const [w, h] = size.get(i);
          let best = -1;
          let fewest = Infinity;
          for (let k = 0; k < count; k++) {
            if (given !== null && given.get(i) !== k) continue;
            const box = { x: at(k), y: crossAt(lines.get(i), at(k)), w, h };
            if (taken[k].some((other) => labelsOverlap(box, other))) continue;
            let crossed = 0;
            for (const j of list) {
              if (j.edge === i.edge) continue;
              const [p, q] = lines.get(j);
              if (segmentInBox({ x: p[0], y: p[1] }, { x: q[0], y: q[1] }, box)) crossed++;
            }
            if (crossed < fewest) {
              fewest = crossed;
              best = k;
            }
          }
          if (best < 0) return null;
          crossings += fewest;
          taken[best].push({ x: at(best), y: crossAt(lines.get(i), at(best)), w, h });
          chosen.set(i, best);
        }
        // a row more is worth it where it frees more than one line
        return { depth, at, chosen, score: crossings + count, crossings };
      };
      /** @type {{ depth: number, at: (k: number) => number, chosen: Map<any, number>, score: number, crossings: number } | null} */
      let kept = null;
      // no count of rows past the best score so far can beat it
      for (let count = 1; count <= labelled.length && (kept === null || count < kept.score); count++) {
        let found = fill(count, null);
        if (found === null) continue;
        // a row the labels left empty goes, where the rest still fit
        const used = [...new Set(found.chosen.values())].sort((a, b) => a - b);
        if (used.length < count) {
          const tighter = fill(used.length, new Map([...found.chosen].map(([i, k]) => [i, used.indexOf(k)])));
          if (tighter !== null && tighter.score <= found.score) found = tighter;
        }
        // and each row only as deep as its deepest label
        const deep = Array.from({ length: found.chosen.size === 0 ? 0 : Math.max(...found.chosen.values()) + 1 }, () => 0);
        for (const [stretch, k] of found.chosen) deep[k] = Math.max(deep[k], size.get(stretch)[0]);
        if (deep.some((d) => d < row)) {
          const tighter = fill(deep.length, found.chosen, deep);
          if (tighter !== null && tighter.score <= found.score) found = tighter;
        }
        if (kept === null || found.score < kept.score) kept = found;
        if (found.crossings === 0) break;
      }
      if (kept === null) continue;
      if (kept.depth !== before) {
        gapAfter[r] = kept.depth;
        grew = true;
      }
      for (const [stretch, k] of kept.chosen) rowIn.set(stretch.edge, { gap: r, at: kept.at(k) });
    }
    if (grew) {
      const was = bandStart.slice();
      mainCursor = MARGIN;
      for (let r = 0; r <= maxRank; r++) {
        bandStart[r] = mainCursor;
        mainCursor += bandSize[r] + (r < maxRank ? gapAfter[r] ?? rankSep : rankSep);
      }
      mainTotal = mainCursor - rankSep + MARGIN;
      for (const ids of ranks.values()) {
        for (const key of ids) {
          const b = itemBox(key);
          const shift = bandStart[rankOfItem(key)] - was[rankOfItem(key)];
          b.main += shift;
          if (horizontal) b.x += shift;
          else b.y += shift;
        }
      }
    }
    for (const [i, { gap, at }] of rowIn) rowOf.set(i, bandEnd(gap) + at);
  }

  let width = horizontal ? mainTotal : maxCross + 2 * MARGIN;
  let height = horizontal ? maxCross + 2 * MARGIN : mainTotal;

  // 6. Flip for BT / RL.
  if (dir === 'BT') {
    for (const b of boxes.values()) b.y = height - b.y - b.h;
  }
  else if (dir === 'RL') {
    for (const b of boxes.values()) b.x = width - b.x - b.w;
  }

  // 7. Positioned nodes.
  const nodes = ast.nodes.map((node) => {
    const b = boxes.get(node.id);
    const styles = nodeStyles.get(node.id);
    const box = { id: node.id, x: b.x, y: b.y, w: b.w, h: b.h, shape: node.shape, label: node.label };
    // Carried on the positioned node so the scene stays self-describing: a
    // renderer never has to reach back into the AST to know how to paint.
    if (styles !== undefined) box.styles = styles;
    if (html) box.lines = b.lines;
    return box;
  });

  // 8. Edges, clipped to node borders: one straight segment between
  // neighbouring ranks, and a polyline through the waypoints for one spanning
  // more. That one leaves its node through the side facing the next rank and
  // runs along the main axis across each rank it passes, inside its slot, so
  // it crosses no node there.
  /** A point in unflipped (main, cross) coordinates, flipped for BT / RL. */
  const toPoint = (/** @type {number} */ main, /** @type {number} */ cross) => (horizontal
    ? { x: dir === 'RL' ? width - main : main, y: cross }
    : { x: cross, y: dir === 'BT' ? height - main : main });
  /** A point just outside a node's side facing the next rank (`after`) or
   * the one before, at a cross position: where a spread end comes in from. */
  const outward = (/** @type {any} */ box, /** @type {boolean} */ after, /** @type {number} */ cross) =>
    toPoint(after ? box.main + (horizontal ? box.w : box.h) + 1 : box.main - 1, cross);
  /** @type {Map<any, {x:number,y:number}[]>} the segment a label kept room on */
  const labelHomes = new Map();
  /** @type {Set<any>} the edges whose label stands in a row, placed already */
  const rowed = new Set();
  /** @type {Map<string, string>} */
  const shapes = new Map(ast.nodes.map((/** @type {any} */ n) => [n.id, n.shape]));
  const edges = ast.edges.map((e, i) => {
    const a = boxes.get(e.from);
    const b = boxes.get(e.to);
    if (a === undefined || b === undefined) {
      return { from: e.from, to: e.to, points: [], label: e.label, labelPos: null, stroke: e.stroke, head: e.head, tail: e.tail };
    }
    const chain = chains[i];
    let points;
    if (chain !== null && chain.length > 2) {
      const forward = rank.get(e.to) > rank.get(e.from);
      const extent = (/** @type {any} */ box) => (horizontal ? box.w : box.h);
      const route = [];
      const pass = (/** @type {number} */ r, /** @type {number} */ cross) => {
        route.push(forward ? [bandStart[r], cross] : [bandEnd(r), cross]);
        route.push(forward ? [bandEnd(r), cross] : [bandStart[r], cross]);
      };
      const start = ports.get(i + ':0') ?? a.cross;
      const end = ports.get(i + ':1') ?? b.cross;
      route.push([forward ? a.main + extent(a) : a.main, start]);
      route.push(forward ? [bandEnd(rank.get(e.from)), start] : [bandStart[rank.get(e.from)], start]);
      for (let k = 1; k < chain.length - 1; k++) {
        const slot = slots.get(chain[k]);
        pass(slot.rank, slot.cross);
      }
      route.push(forward ? [bandStart[rank.get(e.to)], end] : [bandEnd(rank.get(e.to)), end]);
      route.push([forward ? b.main : b.main + extent(b), end]);
      points = simplify(route).map(([main, cross]) => toPoint(main, cross));
      // a spread end meets the node's own outline at its place on the side,
      // not its box
      if (ports.has(i + ':0')) points[0] = clipToShape(shapes.get(e.from), a, points[0], outward(a, forward, start));
      if (ports.has(i + ':1')) points[points.length - 1] = clipToShape(shapes.get(e.to), b, points[points.length - 1], outward(b, !forward, end));
      // a stub too short to survive the rounding goes, so each marker keeps
      // a segment to aim along
      points = points.filter((p, k, all) => k === 0 || round(p.x) !== round(all[k - 1].x) || round(p.y) !== round(all[k - 1].y));
    }
    else if (e.from === e.to) {
      // a loop on the node's side away from the flow (its right in TB, its
      // bottom in LR), from border to border
      const along = horizontal ? a.w : a.h;
      const middle = a.main + along / 2;
      const side = a.cross + crossExtentOf(a) / 2;
      const radius = Math.min(LOOP_RADIUS, along * 0.35);
      points = [];
      for (let k = 0; k <= LOOP_STEPS; k++) {
        const turn = (Math.PI * k) / LOOP_STEPS;
        points.push(toPoint(middle - radius * Math.cos(turn), side + LOOP_REACH * radius * Math.sin(turn)));
      }
    }
    else {
      const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
      const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
      if (twoWay.has(e.to + '\u0000' + e.from)) {
        // one of a pair of edges each way between two nodes: each runs beside
        // the line between their centres, on its own right, so the two show
        const length = Math.hypot(bc.x - ac.x, bc.y - ac.y) || 1;
        const apart = pairApart(a, b, i);
        const dx = (-(bc.y - ac.y) / length) * apart;
        const dy = ((bc.x - ac.x) / length) * apart;
        const from = { x: ac.x + dx, y: ac.y + dy };
        const to = { x: bc.x + dx, y: bc.y + dy };
        points = [clipFrom(from, to, a), clipFrom(to, from, b)];
      }
      else if (ports.has(i + ':0') || ports.has(i + ':1')) {
        // a straight edge at a side whose ends spread: from its port (or,
        // at an end that does not spread, its node's border toward the other)
        const forward = rank.get(e.to) > rank.get(e.from);
        const along = (/** @type {any} */ box) => (horizontal ? box.w : box.h);
        const portA = ports.has(i + ':0') ? toPoint(forward ? a.main + along(a) : a.main, /** @type {number} */ (ports.get(i + ':0'))) : null;
        const portB = ports.has(i + ':1') ? toPoint(forward ? b.main : b.main + along(b), /** @type {number} */ (ports.get(i + ':1'))) : null;
        const p1 = portA ?? clipToBox(/** @type {any} */ (portB), ac, a);
        const p2 = portB ?? clipToBox(/** @type {any} */ (portA), bc, b);
        points = [
          portA === null ? p1 : clipToShape(shapes.get(e.from), a, p1, outward(a, forward, /** @type {number} */ (ports.get(i + ':0')))),
          portB === null ? p2 : clipToShape(shapes.get(e.to), b, p2, outward(b, !forward, /** @type {number} */ (ports.get(i + ':1')))),
        ];
      }
      else points = [clipToBox(bc, ac, a), clipToBox(ac, bc, b)];
    }
    const edge = {
      from: e.from, to: e.to, points, label: e.label,
      labelPos: null, stroke: e.stroke, head: e.head, tail: e.tail,
    };
    if (e.label != null) {
      // Measured, not estimated from the character count: the renderer used to
      // guess the background width and a wide label overflowed its own box.
      const lines = linesOf(e.label);
      const m = measureLines(lines);
      edge.labelW = m.width + LABEL_PAD;
      edge.labelH = m.height + LABEL_PAD / 2;
      if (html) edge.lines = lines;
      if (e.from === e.to) {
        // beside the loop, past its outermost point
        const along = horizontal ? a.w : a.h;
        const radius = Math.min(LOOP_RADIUS, along * 0.35);
        const reach = a.cross + crossExtentOf(a) / 2 + LOOP_REACH * radius + LOOP_LABEL_GAP
          + (horizontal ? edge.labelH : edge.labelW) / 2;
        edge.labelPos = toPoint(a.main + along / 2, reach);
      }
      else {
        // across the rank of its first waypoint, in the room kept there; or
        // the middle of its only segment, or of a bent edge's first, where it
        // leaves its node (several long edges into one node would crowd
        // their labels where they meet)
        const slot = chain === null || chain.length < 3 ? undefined : slots.get(chain[1]);
        const home = slot?.label ? [toPoint(bandStart[slot.rank], slot.cross), toPoint(bandEnd(slot.rank), slot.cross)] : null;
        if (home !== null) labelHomes.set(edge, home);
        const [p1, p2] = home ?? labelSegments(points)[0];
        edge.labelPos = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
        const at = rowOf.get(i);
        if (at !== undefined) {
          // on its own line where it crosses its row
          const flip = dir === 'BT' ? height : dir === 'RL' ? width : null;
          const unflip = (/** @type {{x:number,y:number}} */ p) => {
            const [main, cross] = horizontal ? [p.x, p.y] : [p.y, p.x];
            return [flip === null ? main : flip - main, cross];
          };
          for (let k = 1; k < points.length; k++) {
            const [m1, c1] = unflip(points[k - 1]);
            const [m2, c2] = unflip(points[k]);
            if ((at - m1) * (at - m2) > 0 || m1 === m2) continue;
            edge.labelPos = toPoint(at, c1 + ((c2 - c1) * (at - m1)) / (m2 - m1));
            rowed.add(edge);
            break;
          }
        }
      }
    }
    return edge;
  });

  // In a chart whose edges bend, pair up or loop, a label also keeps off
  // the other edges' lines and counts in the canvas; any other chart places
  // its labels as it always has.
  const routed = rows || slots.size > 0 || twoWay.size > 0 || edges.some((e) => e.from === e.to);
  placeEdgeLabels(edges, nodes, labelHomes, routed, rowed);

  // 9. Subgraph bounding boxes around their members, and around the
  // waypoints of an edge between two of them.
  const subgraphs = ast.subgraphs.map((sg) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of sg.nodes) {
      const b = boxes.get(id);
      if (b === undefined) continue;
      minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
    }
    if (slots.size > 0) {
      for (const e of edges) {
        if (e.points.length <= 2 || !sg.nodes.includes(e.from) || !sg.nodes.includes(e.to)) continue;
        for (let k = 1; k < e.points.length - 1; k++) {
          const p = e.points[k];
          minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
          maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
        }
      }
    }
    if (!isFinite(minX)) return { id: sg.id, label: sg.label, x: 0, y: 0, w: 0, h: 0 };
    return {
      id: sg.id,
      label: sg.label,
      x: minX - SUBGRAPH_PAD,
      y: minY - SUBGRAPH_PAD - SUBGRAPH_LABEL_H,
      w: maxX - minX + 2 * SUBGRAPH_PAD,
      h: maxY - minY + 2 * SUBGRAPH_PAD + SUBGRAPH_LABEL_H,
    };
  });

  // A frame reaches SUBGRAPH_PAD past its members and its title band above
  // them, so a subgraph holding a node of the first rank (or of the first
  // column) starts above (left of) the canvas: move everything until every
  // drawn frame keeps the canvas margin, as the right and bottom edges do.
  // In a chart whose edges bend, pair up or loop, every label counts as a
  // frame does (it may have stepped aside from the other edges, toward the
  // canvas's edge), and so does a self-loop.
  const spills = () => {
    const out = [];
    for (const e of edges) {
      if (!routed) continue;
      if (e.labelPos !== null) out.push({ x: e.labelPos.x - e.labelW / 2, y: e.labelPos.y - e.labelH / 2, w: e.labelW, h: e.labelH });
      if (e.from === e.to) {
        // a self-loop reaches out past its node
        const xs = e.points.map((/** @type {any} */ p) => p.x);
        const ys = e.points.map((/** @type {any} */ p) => p.y);
        const x = Math.min(...xs);
        const y = Math.min(...ys);
        out.push({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y });
      }
    }
    return out;
  };
  let frameX = Infinity;
  let frameY = Infinity;
  for (const s of [...subgraphs, ...spills()]) {
    if (s.w === 0) continue;
    frameX = Math.min(frameX, s.x);
    frameY = Math.min(frameY, s.y);
  }
  const shiftX = frameX < MARGIN ? MARGIN - frameX : 0;
  const shiftY = frameY < MARGIN ? MARGIN - frameY : 0;
  if (shiftX !== 0 || shiftY !== 0) {
    const move = (/** @type {{x:number,y:number}} */ p) => { p.x += shiftX; p.y += shiftY; };
    for (const n of nodes) move(n);
    for (const e of edges) {
      for (const p of e.points) move(p);
      if (e.labelPos !== null) move(e.labelPos);
    }
    for (const s of subgraphs) if (s.w !== 0) move(s);
    width += shiftX;
    height += shiftY;
  }

  // Expand canvas for subgraph frames (and those labels) that spill past the
  // content box.
  for (const s of [...subgraphs, ...spills()]) {
    width = Math.max(width, s.x + s.w + MARGIN);
    height = Math.max(height, s.y + s.h + MARGIN);
  }

  const scene = {
    type: 'flowchart',
    direction: dir,
    width: round(width),
    height: round(height),
    nodes: nodes.map(roundBox),
    edges: edges.map(roundEdge),
    subgraphs: subgraphs.map(roundBox),
    fontSize: FONT_SIZE,
  };
  // Only an HTML-label scene says so: the SVG-text scene stays as it was.
  if (html) scene.htmlLabels = true;
  return scene;
}

/**
 * The advance width of one drawn line: a markdown line's bold runs measure
 * bold.
 * @param {import('../label-text.js').LabelLine} line
 * @returns {number}
 */
function lineWidth(line) {
  if (typeof line === 'string') return textWidth(line, FONT_SIZE);
  let w = 0;
  for (const run of line) w += textWidth(run.text, FONT_SIZE, run.type === 'strong' ? 700 : 400);
  return w;
}

/**
 * The size of a label's drawn lines: the widest line, and a line height each.
 * @param {import('../label-text.js').LabelLine[]} lines
 * @returns {{ width: number, height: number }}
 */
function measureLines(lines) {
  const m = measureText(lines.map(lineText).join('\n'), FONT_SIZE);
  if (lines.every((line) => typeof line === 'string')) return m;
  return { width: Math.max(...lines.map(lineWidth)), height: m.height };
}

/**
 * One line wrapped at its spaces wherever it is wider than `width`,
 * greedily, as a browser wraps an HTML label at its maximum width. A word
 * wider than `width` keeps its line, as a browser lets it overflow; a
 * markdown line keeps each word's style.
 * @param {import('../label-text.js').LabelLine} line
 * @param {number} width
 * @returns {import('../label-text.js').LabelLine[]}
 */
function wrapLine(line, width) {
  if (lineWidth(line) <= width) return [line];
  if (typeof line === 'string') {
    const out = [];
    let current = '';
    for (const word of line.split(' ')) {
      const candidate = current === '' ? word : current + ' ' + word;
      if (current !== '' && textWidth(candidate, FONT_SIZE) > width) {
        out.push(current);
        current = word;
      }
      else current = candidate;
    }
    out.push(current);
    return out;
  }
  // a markdown line: the same greedy walk over its words, each measured in
  // its own weights, and a break drops the spaces it falls on. A word ends
  // only at a space: one whose style changes inside it (`**three**four`) is
  // one word of several runs, as a browser keeps it on one line
  /** @type {import('../label-text.js').LabelRun[][]} */
  const out = [];
  /** @type {import('../label-text.js').LabelRun[]} */
  let current = [];
  let currentW = 0;
  /** @type {import('../label-text.js').LabelRun[]} */
  let gap = [];
  /** @type {import('../label-text.js').LabelRun[]} */
  let word = [];
  const place = () => {
    if (word.length === 0) return;
    const gapW = current.length === 0 ? 0 : lineWidth(gap);
    const wordW = lineWidth(word);
    if (current.length !== 0 && currentW + gapW + wordW > width) {
      out.push(current);
      current = [];
      currentW = 0;
    }
    else if (current.length !== 0) {
      for (const g of gap) appendRun(current, g);
      currentW += gapW;
    }
    for (const piece of word) appendRun(current, piece);
    currentW += wordW;
    gap = [];
    word = [];
  };
  for (const run of line) {
    const words = run.text.split(' ');
    for (let i = 0; i < words.length; i++) {
      if (i > 0) {
        place();
        gap.push({ text: ' ', type: run.type });
      }
      if (words[i] !== '') word.push({ text: words[i], type: run.type });
    }
  }
  place();
  if (current.length !== 0) out.push(current);
  return out;
}

/**
 * The box of each mark Mermaid draws without its label (a node's
 * `@{ shape: … }`), as `[width, height]`.
 * @type {Record<string, [number, number]>}
 */
const MARKER_SIZES = {
  __proto__: null,
  'sm-circ': [14, 14], 'f-circ': [14, 14], 'fr-circ': [22, 22], fork: [70, 10],
  hourglass: [30, 30], bolt: [24, 36], 'cross-circ': [30, 30],
};

/**
 * @param {any} node
 * @param {import('../label-text.js').LabelLine[]} lines the label as it is drawn
 * @param {string} dir the chart's direction
 * @returns {any}
 */
function sizeNode(node, lines, dir) {
  const shape = node.shape;
  // The state-diagram pseudo-states are fixed-size markers, never
  // label-sized boxes. An empty-labeled doublecircle cannot come from
  // flowchart source (the parser defaults a missing label to the id),
  // so the branch only fires for the state layout's synthetic end node.
  if (shape === 'statedot') {
    return { x: 0, y: 0, w: 14, h: 14, lines: [] };
  }
  if (shape === 'doublecircle' && node.label === '') {
    return { x: 0, y: 0, w: 22, h: 22, lines: [] };
  }
  // the marks Mermaid draws without their label
  if (Object.hasOwn(MARKER_SIZES, shape)) {
    const [w, h] = MARKER_SIZES[shape];
    // a fork stands across the flow in a left-to-right chart, as Mermaid
    // turns it there (and only there: right to left it stays a bar)
    return shape === 'fork' && dir === 'LR' ? { x: 0, y: 0, w: h, h: w, lines: [] } : { x: 0, y: 0, w, h, lines: [] };
  }
  const m = measureLines(lines);
  let w = m.width + 2 * PAD_X;
  let h = m.height + 2 * PAD_Y;
  if (shape === 'circle' || shape === 'doublecircle') {
    const d = Math.max(w, h, MIN_H + 8);
    w = d; h = d;
  }
  else if (shape === 'diamond') {
    w = Math.max(w * 1.4, MIN_W + 20);
    h = Math.max(h * 1.4, MIN_H + 8);
  }
  else if (shape === 'hexagon') {
    w += 20;
  }
  else if (shape === 'stadium' || shape === 'round') {
    w += 10;
  }
  else if (shape === 'tri' || shape === 'flip-tri') {
    // the label sits in the wide half of the triangle
    w = w * 2;
    h += 2 * PAD_Y;
  }
  else if (shape === 'brace' || shape === 'brace-r' || shape === 'braces' || shape === 'cloud' || shape === 'bang') {
    w += 16;
  }
  return {
    x: 0, y: 0,
    w: Math.max(w, MIN_W),
    h: Math.max(h, MIN_H),
    lines,
  };
}

/** The shapes whose outline is an ellipse in their box. */
const ROUND_SHAPES = new Set(['circle', 'doublecircle', 'statedot', 'sm-circ', 'f-circ', 'fr-circ', 'cross-circ']);

/**
 * Whether a point lies inside a node's outline: an ellipse, a diamond or a
 * stadium where the node is drawn so, its box otherwise.
 * @param {string | undefined} shape
 * @param {any} box
 * @param {{x:number,y:number}} p
 * @returns {boolean}
 */
function insideShape(shape, box, p) {
  const dx = p.x - (box.x + box.w / 2);
  const dy = p.y - (box.y + box.h / 2);
  const rx = box.w / 2;
  const ry = box.h / 2;
  if (Math.abs(dx) > rx || Math.abs(dy) > ry) return false;
  if (shape !== undefined && ROUND_SHAPES.has(shape)) return (dx / rx) ** 2 + (dy / ry) ** 2 <= 1;
  if (shape === 'diamond') return Math.abs(dx) / rx + Math.abs(dy) / ry <= 1;
  if (shape === 'stadium') {
    const r = Math.min(rx, ry);
    const ex = Math.max(0, Math.abs(dx) - (rx - r));
    const ey = Math.max(0, Math.abs(dy) - (ry - r));
    return ex * ex + ey * ey <= r * r;
  }
  return true;
}

/**
 * An edge's end on its node's box, moved on along the line from a point
 * outside until it meets the node's outline (a round node's, a diamond's):
 * a spread end off the middle of a side would otherwise stop in the air.
 * @param {string | undefined} shape
 * @param {any} box
 * @param {{x:number,y:number}} end on the box's border
 * @param {{x:number,y:number}} before a point outside, the way the end comes in from
 * @returns {{x:number,y:number}}
 */
function clipToShape(shape, box, end, before) {
  if (insideShape(shape, box, end) || (shape !== 'diamond' && shape !== 'stadium' && !(shape !== undefined && ROUND_SHAPES.has(shape)))) return end;
  const length = Math.hypot(end.x - before.x, end.y - before.y) || 1;
  const ux = (end.x - before.x) / length;
  const uy = (end.y - before.y) / length;
  const reach = box.w + box.h;
  const at = (/** @type {number} */ t) => ({ x: end.x + ux * t, y: end.y + uy * t });
  let outside = 0;
  let inside = -1;
  for (let t = 0.5; t <= reach; t += 0.5) {
    if (insideShape(shape, box, at(t))) {
      inside = t;
      break;
    }
    outside = t;
  }
  if (inside < 0) return end;
  for (let k = 0; k < 24; k++) {
    const mid = (outside + inside) / 2;
    if (insideShape(shape, box, at(mid))) inside = mid;
    else outside = mid;
  }
  return at(inside);
}

/**
 * Where the segment from a point inside the box toward another point leaves
 * the box.
 * @param {{x:number,y:number}} inside
 * @param {{x:number,y:number}} toward
 * @param {any} box
 * @returns {{x:number,y:number}}
 */
function clipFrom(inside, toward, box) {
  const dx = toward.x - inside.x;
  const dy = toward.y - inside.y;
  let t = Infinity;
  if (dx > 0) t = Math.min(t, (box.x + box.w - inside.x) / dx);
  if (dx < 0) t = Math.min(t, (box.x - inside.x) / dx);
  if (dy > 0) t = Math.min(t, (box.y + box.h - inside.y) / dy);
  if (dy < 0) t = Math.min(t, (box.y - inside.y) / dy);
  return Number.isFinite(t) ? { x: inside.x + dx * t, y: inside.y + dy * t } : { x: inside.x, y: inside.y };
}

/**
 * Intersect the segment from an external point `from` to the box center
 * with the box border.
 * @param {{x:number,y:number}} from
 * @param {{x:number,y:number}} to box center
 * @param {any} box
 * @returns {{x:number,y:number}}
 */
function clipToBox(from, to, box) {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = from.x - cx;
  const dy = from.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const hw = box.w / 2;
  const hh = box.h / 2;
  const scaleX = dx === 0 ? Infinity : hw / Math.abs(dx);
  const scaleY = dy === 0 ? Infinity : hh / Math.abs(dy);
  const scale = Math.min(scaleX, scaleY);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

/**
 * The values nearest the wanted ones, by weighted squares, that never
 * decrease: pool adjacent violators.
 * @param {{ at: number, weight: number }[]} wants
 * @returns {number[]}
 */
function fitInOrder(wants) {
  /** @type {{ sum: number, weight: number, count: number }[]} */
  const pools = [];
  for (const want of wants) {
    pools.push({ sum: want.at * want.weight, weight: want.weight, count: 1 });
    while (pools.length > 1) {
      const last = pools[pools.length - 1];
      const before = pools[pools.length - 2];
      if (before.sum / before.weight <= last.sum / last.weight) break;
      before.sum += last.sum;
      before.weight += last.weight;
      before.count += last.count;
      pools.pop();
    }
  }
  return pools.flatMap((pool) => Array(pool.count).fill(pool.sum / pool.weight));
}

/**
 * A route without its repeated points and the points in the middle of a
 * straight run.
 * @param {number[][]} route [main, cross] pairs
 * @returns {number[][]}
 */
function simplify(route) {
  const out = [];
  for (const p of route) {
    const last = out[out.length - 1];
    if (last !== undefined && last[0] === p[0] && last[1] === p[1]) continue;
    if (out.length >= 2) {
      const q = out[out.length - 2];
      const turn = (last[0] - q[0]) * (p[1] - last[1]) - (last[1] - q[1]) * (p[0] - last[0]);
      const ahead = (last[0] - q[0]) * (p[0] - last[0]) + (last[1] - q[1]) * (p[1] - last[1]);
      if (Math.abs(turn) < 1e-9 && ahead > 0) out.pop();
    }
    out.push(p);
  }
  return out;
}

/**
 * The subgraphs each node and waypoint sits in, outermost first: a node in
 * the innermost subgraph that lists it and every subgraph around that one, a
 * waypoint in those its edge's two ends share.
 * @param {any} ast
 * @param {(string[] | null)[]} chains
 * @param {Map<string, any>} slots
 * @returns {(key: string) => string[]}
 */
function clusterPaths(ast, chains, slots) {
  if (ast.subgraphs.length === 0) return () => [];
  const ids = new Set(ast.subgraphs.map((/** @type {any} */ sg) => sg.id));
  /** @type {Map<string, string>} */
  const parent = new Map();
  /** @type {Map<string, string>} the innermost subgraph listing a node */
  const home = new Map();
  // an inner subgraph comes before the one around it
  for (const sg of ast.subgraphs) {
    for (const id of sg.nodes) {
      if (ids.has(id) && id !== sg.id && !parent.has(id)) parent.set(id, sg.id);
      else if (!home.has(id)) home.set(id, sg.id);
    }
  }
  /** @type {Map<string, string[]>} */
  const paths = new Map();
  const pathOf = (/** @type {string | undefined} */ sg) => {
    if (sg === undefined) return [];
    const known = paths.get(sg);
    if (known !== undefined) return known;
    const path = [sg];
    const seen = new Set(path);
    for (let up = parent.get(sg); up !== undefined && !seen.has(up); up = parent.get(up)) {
      path.unshift(up);
      seen.add(up);
    }
    paths.set(sg, path);
    return path;
  };
  return (key) => {
    const slot = slots.get(key);
    if (slot === undefined) return pathOf(home.get(key));
    const chain = /** @type {string[]} */ (chains[slot.edge]);
    const a = pathOf(home.get(chain[0]));
    const b = pathOf(home.get(chain[chain.length - 1]));
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return a.slice(0, n);
  };
}

/**
 * Reorder the ranks, in place, to lower the number of edge crossings between
 * neighbouring ranks: barycenter sweeps, alternately down and up, each item
 * moving to the mean position of its neighbours in the rank before, the
 * members of a subgraph moving as one block. The written order (with the
 * waypoints where step 3 put them) is the start and breaks every tie, and an
 * order is kept only when it crosses strictly fewer edges than the best so
 * far: a chart with no crossing, or none the sweeps can remove, keeps its
 * order.
 * @param {Map<number, string[]>} ranks the item keys of each rank, reordered in place
 * @param {number} maxRank
 * @param {(string[] | null)[]} chains the items each edge passes, rank by rank
 * @param {(key: string) => number} rankOf
 * @param {(key: string) => string[]} clusterOf the subgraphs an item sits in, outermost first
 * @returns {boolean} whether the ranks were reordered
 */
function reduceCrossings(ranks, maxRank, chains, rankOf, clusterOf) {
  /** @type {string[][]} */
  let order = [];
  for (let r = 0; r <= maxRank; r++) order.push((ranks.get(r) ?? []).slice());
  /** @type {[string, string][][]} each segment between rank r and r + 1, upper end first */
  const segments = order.map(() => []);
  /** @type {Map<string, string[]>} */
  const above = new Map();
  /** @type {Map<string, string[]>} */
  const below = new Map();
  const link = (/** @type {Map<string, string[]>} */ map, /** @type {string} */ key, /** @type {string} */ other) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [other]);
    else list.push(other);
  };
  for (const chain of chains) {
    if (chain === null) continue;
    for (let k = 1; k < chain.length; k++) {
      const [u, v] = rankOf(chain[k - 1]) < rankOf(chain[k]) ? [chain[k - 1], chain[k]] : [chain[k], chain[k - 1]];
      segments[rankOf(u)].push([u, v]);
      link(below, u, v);
      link(above, v, u);
    }
  }
  const count = (/** @type {string[][]} */ layers) => {
    /** @type {Map<string, number>} */
    const pos = new Map();
    for (const layer of layers) layer.forEach((key, i) => pos.set(key, i));
    let total = 0;
    for (let r = 0; r < maxRank; r++) {
      const pairs = segments[r].map(([u, v]) => [/** @type {number} */ (pos.get(u)), /** @type {number} */ (pos.get(v))]);
      if (pairs.length < 2) continue;
      pairs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
      // a Fenwick tree over the lower rank: the earlier segments that end
      // to the right of this one cross it
      const tree = new Array(layers[r + 1].length + 1).fill(0);
      let seen = 0;
      for (const [, v] of pairs) {
        let atOrLeft = 0;
        for (let i = v + 1; i > 0; i -= i & -i) atOrLeft += tree[i];
        total += seen - atOrLeft;
        for (let i = v + 1; i < tree.length; i += i & -i) tree[i]++;
        seen++;
      }
    }
    return total;
  };
  let best = count(order);
  if (best === 0) return false;
  /** @type {Map<string, number>} */
  const written = new Map();
  for (const layer of order) layer.forEach((key, i) => written.set(key, i));
  let kept = null;
  /** @type {string[][] | null} the order a down sweep started from */
  let started = null;
  for (let sweep = 0; sweep < ORDER_SWEEPS && best > 0; sweep++) {
    const down = sweep % 2 === 0;
    if (down) {
      // a down and an up sweep that changed nothing will change nothing again
      if (started !== null && started.every((layer, r) => layer.every((key, i) => key === order[r][i]))) break;
      started = order;
    }
    const next = order.map((layer) => layer.slice());
    for (let step = 1; step <= maxRank; step++) {
      const r = down ? step : maxRank - step;
      const fixed = next[down ? r - 1 : r + 1];
      /** @type {Map<string, number>} */
      const pos = new Map();
      fixed.forEach((key, i) => pos.set(key, i));
      const neighbours = down ? above : below;
      const bary = (/** @type {string} */ key) => {
        const list = neighbours.get(key);
        if (list === undefined) return null;
        let sum = 0;
        for (const other of list) sum += /** @type {number} */ (pos.get(other));
        return sum / list.length;
      };
      next[r] = arrangeRank(next[r], 0, bary, clusterOf, written);
    }
    order = next;
    const crossings = count(order);
    if (crossings < best) {
      best = crossings;
      kept = order;
    }
  }
  if (kept === null) return false;
  kept.forEach((layer, r) => ranks.set(r, layer));
  return true;
}

/**
 * One rank's items ordered by barycenter, the members of each subgraph (at
 * this depth) as one block keyed by its members' mean. An item or block with
 * no neighbour in the rank swept from keeps its place; ties keep the written
 * order.
 * @param {string[]} items in their current order
 * @param {number} depth how many subgraphs deep this block is
 * @param {(key: string) => number | null} bary
 * @param {(key: string) => string[]} clusterOf
 * @param {Map<string, number>} written each item's place in the written order
 * @returns {string[]}
 */
function arrangeRank(items, depth, bary, clusterOf, written) {
  /** @type {{ items: string[], cluster: string | null, key: number | null, tie: number }[]} */
  const entries = [];
  /** @type {Map<string, any>} */
  const blocks = new Map();
  for (const key of items) {
    const cluster = clusterOf(key)[depth];
    if (cluster === undefined) entries.push({ items: [key], cluster: null, key: null, tie: 0 });
    else if (blocks.has(cluster)) blocks.get(cluster).items.push(key);
    else {
      const block = { items: [key], cluster, key: null, tie: 0 };
      blocks.set(cluster, block);
      entries.push(block);
    }
  }
  for (const entry of entries) {
    if (entry.cluster !== null && entry.items.length > 1) {
      entry.items = arrangeRank(entry.items, depth + 1, bary, clusterOf, written);
    }
    let sum = 0;
    let n = 0;
    let tie = Infinity;
    for (const key of entry.items) {
      const b = bary(key);
      if (b !== null) {
        sum += b;
        n++;
      }
      tie = Math.min(tie, /** @type {number} */ (written.get(key)));
    }
    entry.key = n === 0 ? null : sum / n;
    entry.tie = tie;
  }
  const moving = entries.filter((entry) => entry.key !== null)
    .sort((p, q) => /** @type {number} */ (p.key) - /** @type {number} */ (q.key) || p.tie - q.tie);
  let m = 0;
  return entries.flatMap((entry) => (entry.key === null ? entry : moving[m++]).items);
}

/**
 * How many times a subgraph frame, drawn around its members, reaches over a
 * node that is not one of them.
 * @param {any} ast
 * @param {Map<string, any>} boxes the placed nodes
 * @param {boolean} horizontal
 * @returns {number}
 */
function frameOverlaps(ast, boxes, horizontal) {
  const ids = new Set(ast.subgraphs.map((/** @type {any} */ sg) => sg.id));
  /** @type {Map<string, Set<string>>} */
  const members = new Map();
  const membersOf = (/** @type {string} */ id, /** @type {Set<string>} */ seen) => {
    const known = members.get(id);
    if (known !== undefined) return known;
    const out = new Set();
    seen.add(id);
    const sg = ast.subgraphs.find((/** @type {any} */ s) => s.id === id);
    for (const m of sg?.nodes ?? []) {
      if (ids.has(m)) {
        if (!seen.has(m)) for (const n of membersOf(m, seen)) out.add(n);
      }
      else out.add(m);
    }
    members.set(id, out);
    return out;
  };
  // the title band stands on one side, which the flip decides: count it on both
  const padX = SUBGRAPH_PAD + (horizontal ? SUBGRAPH_LABEL_H : 0);
  const padY = SUBGRAPH_PAD + (horizontal ? 0 : SUBGRAPH_LABEL_H);
  let count = 0;
  for (const sg of ast.subgraphs) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of sg.nodes) {
      const b = boxes.get(id);
      if (b === undefined) continue;
      minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
    }
    if (!isFinite(minX)) continue;
    const inside = membersOf(sg.id, new Set());
    for (const [id, b] of boxes) {
      if (inside.has(id)) continue;
      if (b.x < maxX + padX && minX - padX < b.x + b.w && b.y < maxY + padY && minY - padY < b.y + b.h) count++;
    }
  }
  return count;
}

const roundBox = (b) => ({ ...b, x: round(b.x), y: round(b.y), w: round(b.w), h: round(b.h) });

/** Horizontal breathing room around an edge label's background. */
const LABEL_PAD = 10;

/** The gap between two rows of labels across one gap between ranks. */
const ROW_GAP = 4;
/** The most labels, and the most lines, one gap between ranks stands in
 * rows: diagram text is untrusted, and the search for the rows grows with
 * the fourth power of the labels. Past either, the gap's labels are placed
 * as in a chart without rows. */
const MAX_ROW_LABELS = 32;
const MAX_ROW_LINES = 96;

/** How far along an edge a label may sit, nearest the middle first. */
const LABEL_SLOTS = [0.5, 0.42, 0.58, 0.34, 0.66];

/** Sideways steps, in label-heights, tried when sliding alone cannot free a
 * label. Perpendicular to a near-vertical edge is horizontal, which is where
 * the space actually is when two edges leave one node. */
const LABEL_OFFSETS = [0, 1, -1, 2, -2];

/** Whether two label boxes overlap, with a small gap required between them. */
function labelsOverlap(a, b) {
  const gap = 2;
  return Math.abs(a.x - b.x) * 2 < a.w + b.w + gap * 2
    && Math.abs(a.y - b.y) * 2 < a.h + b.h + gap * 2;
}

/**
 * Place each edge label so it does not cover one already placed, along the
 * segment of its edge it sits on (an edge between neighbouring ranks has only
 * one) or, when nothing there is free, along its other segments.
 *
 * Two edges leaving the same node land their midpoints at the same height, so
 * with any pair of long labels the second one's opaque background covered the
 * first — the reason the bundled diagrams had to keep edge labels short.
 *
 * Candidates are tried in order of how far they stray from the natural
 * midpoint: first slide ALONG the edge (which keeps the label on its line),
 * then step sideways. A label with nowhere free keeps the midpoint rather than
 * drifting somewhere arbitrary — an honest overlap beats a confusing one.
 *
 * Deterministic by construction: edges are visited in document order and the
 * candidate list is fixed, so a diagram always lays out the same way.
 * Node boxes are seeded as obstacles too: a label that lands on top of a box
 * it has nothing to do with reads as that box's text. With `avoidEdges`, a
 * label also keeps off the lines of other edges: the first free place that
 * crosses none, or else the free place that crosses the fewest (its opaque
 * background would hide a stretch of each line it sits on).
 * @param {any[]} edges positioned edges, mutated in place
 * @param {any[]} nodes positioned nodes, treated as obstacles
 * @param {Map<any, {x:number,y:number}[]>} homes the segment a label kept room on, tried first
 * @param {boolean} avoidEdges whether labels keep off other edges' lines
 * @param {Set<any>} [fixed] the edges whose label is placed already, which the others keep off
 */
function placeEdgeLabels(edges, nodes, homes, avoidEdges, fixed = new Set()) {
  const placed = nodes.map((n) => ({
    x: n.x + n.w / 2, y: n.y + n.h / 2, w: n.w, h: n.h,
  }));
  for (const e of fixed) placed.push({ x: e.labelPos.x, y: e.labelPos.y, w: e.labelW, h: e.labelH });
  /** How many segments of other edges a candidate box runs across. */
  const across = (/** @type {any} */ box, /** @type {any} */ own) => {
    let count = 0;
    for (const other of edges) {
      if (other === own) continue;
      for (let k = 1; k < other.points.length; k++) {
        if (segmentInBox(other.points[k - 1], other.points[k], box)) count++;
      }
    }
    return count;
  };
  for (const e of edges) {
    if (e.labelPos === null || e.points.length < 2 || fixed.has(e)) continue;
    let chosen = null;
    let fallback = null;
    let fewest = Infinity;
    /** Take a free box that crosses no other edge; remember the least crossed. */
    const consider = (/** @type {any} */ candidate) => {
      if (placed.some((other) => labelsOverlap(candidate, other))) return false;
      if (!avoidEdges) {
        chosen = candidate;
        return true;
      }
      const crossed = across(candidate, e);
      if (crossed === 0) {
        chosen = candidate;
        return true;
      }
      if (crossed < fewest) {
        fewest = crossed;
        fallback = candidate;
      }
      return false;
    };
    // a self-loop's label stays beside the loop where that is free
    if (e.from === e.to) consider({ x: e.labelPos.x, y: e.labelPos.y, w: e.labelW, h: e.labelH });
    // then along each of its segments, stepping sideways: never further, so
    // a label stays by its own line (crossing the fewest others if it must)
    const home = homes.get(e);
    const segments = home === undefined ? labelSegments(e.points) : [home, ...labelSegments(e.points)];
    search: for (const [p1, p2] of chosen === null ? segments : []) {
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const len = Math.hypot(dx, dy) || 1;
      // The unit normal: sideways relative to this edge, whichever way it runs.
      const nx = -dy / len;
      const ny = dx / len;
      for (const off of LABEL_OFFSETS) {
        for (const t of LABEL_SLOTS) {
          const step = off * (e.labelH + 4);
          if (consider({
            x: p1.x + dx * t + nx * step,
            y: p1.y + dy * t + ny * step,
            w: e.labelW, h: e.labelH,
          })) break search;
        }
      }
    }
    chosen ??= fallback;
    if (chosen === null) continue;   // keep the midpoint; nothing is free
    e.labelPos = { x: chosen.x, y: chosen.y };
    placed.push(chosen);
  }
}

/**
 * Whether the segment p→q runs through the inside of a (centered) label box.
 * @param {{x:number,y:number}} p @param {{x:number,y:number}} q @param {any} box
 * @returns {boolean}
 */
function segmentInBox(p, q, box) {
  const x0 = box.x - box.w / 2;
  const x1 = box.x + box.w / 2;
  const y0 = box.y - box.h / 2;
  const y1 = box.y + box.h / 2;
  let t0 = 0;
  let t1 = 1;
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  for (const [pp, qq] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pp === 0) {
      if (qq <= 0) return false;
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

/**
 * The segments a label may sit on, in the order they are tried: a bent
 * edge's first (where it leaves its node), then the others from the longest
 * down (the first of equals first).
 * @param {{x:number,y:number}[]} points at least two
 * @returns {{x:number,y:number}[][]}
 */
function labelSegments(points) {
  if (points.length === 2) return [[points[0], points[1]]];
  const segments = [];
  for (let i = 1; i < points.length; i++) segments.push([points[i - 1], points[i]]);
  const length = (/** @type {{x:number,y:number}[]} */ s) => Math.hypot(s[1].x - s[0].x, s[1].y - s[0].y);
  const rest = segments.slice(1).map((s, i) => ({ s, i, l: length(s) }))
    .sort((p, q) => q.l - p.l || p.i - q.i)
    .map((entry) => entry.s);
  return [segments[0], ...rest];
}

const roundEdge = (e) => ({
  ...e,
  points: e.points.map((p) => ({ x: round(p.x), y: round(p.y) })),
  labelPos: e.labelPos ? { x: round(e.labelPos.x), y: round(e.labelPos.y) } : null,
});
