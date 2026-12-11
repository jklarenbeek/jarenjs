//@ts-check
/**
 * @file The subgraphs of a flowchart as frames: which node stands in which,
 * which nodes a link to a subgraph joins, and where each frame stands across
 * the flow. Along the flow a frame holds the ranks of its members; across it
 * a frame is a column of its own over those ranks, so no node outside it
 * stands inside it and no two frames overlap unless one holds the other.
 * The flowchart engine (`flowchart.js`) ranks, orders and routes.
 */

import { coord } from '../utils.js';

/** A frame's room around what it holds, and the band its title stands in. */
export const FRAME_PAD = 18;
export const FRAME_TITLE = 22;
/** The least gap between a frame and what stands beside it across the flow. */
const FRAME_SEP = 20;
/** The least gap between two frames, one after the other along the flow. */
const FRAME_GAP = 14;
/** What a link that ends at a frame needs of that gap, for its arrowhead (beside its label). */
const LINK_GAP = 20;
/** How often the nodes and frames move toward what they are linked to. */
const ALIGN_SWEEPS = 3;

/**
 * A subgraph that holds at least one drawn node, or a frame that does.
 * @typedef {object} Frame
 * @property {number} index its place in the tree's `subgraphs`
 * @property {string} id
 * @property {Frame | null} parent the frame around it
 * @property {number} depth how many frames are around it
 * @property {Frame[]} frames the frames in it
 * @property {string[]} nodes the ids of the nodes in it and in no frame in it
 * @property {number} first @property {number} last the ranks it runs over
 * @property {number} start @property {number} extent where it stands across the flow
 */

/**
 * @typedef {object} Frames
 * @property {Frame[]} list every frame, each before those around it
 * @property {Map<string, Frame>} byId the frame a link's end names
 * @property {Map<string, Frame>} home the innermost frame a node stands in
 * @property {Set<string>} named the nodes the tree lists because a link names
 *   a frame, which are no nodes of the drawing
 */

/**
 * The frames of a flowchart, or null where it has none.
 * @param {any} ast flowchart AST
 * @returns {Frames | null}
 */
export function readFrames(ast) {
  if (ast.subgraphs.length === 0) return null;
  const nodes = new Set(ast.nodes.map((/** @type {any} */ node) => node.id));
  /** @type {Map<string, number[]>} */
  const byName = new Map();
  ast.subgraphs.forEach((/** @type {any} */ sg, /** @type {number} */ k) => {
    const at = byName.get(sg.id);
    if (at === undefined) byName.set(sg.id, [k]);
    else at.push(k);
  });
  /** @type {number[]} the subgraph around each, or -1 */
  const parent = ast.subgraphs.map(() => -1);
  const isIn = (/** @type {number} */ inner, /** @type {number} */ outer) => {
    for (let up = inner; up !== -1; up = parent[up]) if (up === outer) return true;
    return false;
  };
  // a member that names a subgraph is the nearest listed before this one (the
  // reader lists an inner one first), or else another that is in none yet
  /** @type {string[][]} */
  const listed = ast.subgraphs.map((/** @type {any} */ sg, /** @type {number} */ k) => sg.nodes.filter((/** @type {string} */ id) => {
    const at = (byName.get(id) ?? []).filter((j) => parent[j] === -1 && !isIn(k, j));
    const inner = at.filter((j) => j < k).pop() ?? at[0];
    if (inner === undefined) return nodes.has(id);
    parent[inner] = k;
    return false;
  }));
  const depthOf = (/** @type {number} */ k) => {
    let depth = 0;
    for (let up = parent[k]; up !== -1; up = parent[up]) depth++;
    return depth;
  };
  /** @type {Frame[]} */
  const all = ast.subgraphs.map((/** @type {any} */ sg, /** @type {number} */ k) => ({ index: k, id: sg.id, parent: null, depth: depthOf(k),
    frames: [], nodes: [], first: Infinity, last: -Infinity, start: 0, extent: 0 }));
  // the deepest first: each frame after those in it
  all.sort((a, b) => b.depth - a.depth || a.index - b.index);
  const at = new Map(all.map((frame) => [frame.index, frame]));
  /** @type {Map<string, Frame>} */
  const home = new Map();
  const list = [];
  /** @type {Map<string, Frame>} */
  const byId = new Map();
  for (const frame of all) {
    const take = (/** @type {string} */ id) => {
      if (home.has(id)) return;
      home.set(id, frame);
      frame.nodes.push(id);
    };
    listed[frame.index].forEach(take);
    if (frame.nodes.length > 0 || frame.frames.length > 0) {
      const around = at.get(parent[frame.index]);
      frame.parent = around ?? null;
      around?.frames.push(frame);
      list.push(frame);
      byId.set(frame.id, frame);
    }
    // a subgraph of no nodes is a node, where a link names it
    else if (parent[frame.index] !== -1 && nodes.has(frame.id)) listed[parent[frame.index]].push(frame.id);
  }
  if (list.length === 0) return null;
  // a subgraph that lists a node of its own name holds that node
  const named = new Set([...byId.keys()].filter((id) => nodes.has(id) && !home.has(id)));
  return { list, byId, home, named };
}

/** Whether a frame is, or holds, another. @param {Frame} outer @param {Frame | null} inner */
function holds(outer, inner) {
  for (let up = inner; up !== null; up = up.parent) if (up === outer) return true;
  return false;
}

/** Every node in a frame, its frames' too. @param {Frame} frame @returns {string[]} */
function nodesIn(frame) {
  const out = [];
  const open = [frame];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    out.push(...at.nodes);
    open.push(...at.frames);
  }
  return out;
}

/** The most pairs of nodes the links to and from frames rank: past it a link
 * ranks one node of its frame (diagram text is untrusted). */
const MAX_PAIRS = 20000;

/**
 * Each link's ends as nodes, and the pairs of nodes the links rank. A link
 * to a frame goes to a node the frame begins with, one no link in the frame
 * leads to (any, in a cycle), and each of those ranks past the link's other
 * end; a link from a frame leaves one it ends with, likewise.
 * @param {any} ast flowchart AST @param {Frames} frames
 * @returns {{ ends: { from: string[], to: string[] }[], pairs: { from: string, to: string }[] }}
 */
export function linkFrames(ast, frames) {
  const frameOf = (/** @type {string} */ id) => frames.home.get(id) ?? null;
  // how deep the deepest frame is in which a link leads to, or from, a node
  /** @type {Map<string, number>} */
  const led = new Map();
  /** @type {Map<string, number>} */
  const leads = new Map();
  for (const e of ast.edges) {
    if (e.from === e.to) continue;
    const depth = sharedFrame(frameOf(e.from), frameOf(e.to))?.depth ?? -1;
    led.set(e.to, Math.max(led.get(e.to) ?? -1, depth));
    leads.set(e.from, Math.max(leads.get(e.from) ?? -1, depth));
  }
  const free = (/** @type {Frame} */ frame, /** @type {Map<string, number>} */ linked) => {
    const inside = nodesIn(frame);
    const out = inside.filter((id) => (linked.get(id) ?? -1) < frame.depth);
    return out.length > 0 ? out : inside;
  };
  const named = (/** @type {string} */ id) => (frames.named.has(id) ? frames.byId.get(id) : undefined);
  /** @type {{ from: string, to: string }[]} */
  const pairs = [];
  const ends = ast.edges.map((/** @type {any} */ e) => {
    const from = named(e.from);
    const to = named(e.to);
    let starts = from === undefined ? [e.from] : free(from, leads);
    let stops = to === undefined ? [e.to] : free(to, led);
    // a link between a frame and what it holds joins two nodes in it
    if (from !== undefined && holds(from, to ?? frameOf(e.to))) {
      const inner = new Set(to === undefined ? stops : nodesIn(to));
      starts = nodesIn(from).filter((id) => !inner.has(id));
    }
    else if (to !== undefined && holds(to, from ?? frameOf(e.from))) {
      const inner = new Set(from === undefined ? starts : nodesIn(from));
      stops = nodesIn(to).filter((id) => !inner.has(id));
    }
    else if (starts.length * stops.length + pairs.length <= MAX_PAIRS) {
      for (const a of starts) for (const b of stops) pairs.push({ from: a, to: b });
    }
    else pairs.push({ from: starts[0], to: stops[0] });
    // with nothing else in it, the link joins the one node to itself
    return { from: starts.length > 0 ? starts : stops, to: stops.length > 0 ? stops : starts };
  });
  return { ends, pairs };
}

/** The innermost frame that holds both of two, or null. @param {Frame | null} a @param {Frame | null} b @returns {Frame | null} */
export function sharedFrame(a, b) {
  let one = a;
  let other = b;
  while (one !== other) {
    if (other === null || (one !== null && one.depth >= other.depth)) one = /** @type {Frame} */ (one).parent;
    else other = other.parent;
  }
  return one;
}

/** The frames around one and itself, outermost first. @param {Frame | null} frame @returns {Frame[]} */
export function framesAround(frame) {
  const out = [];
  for (let up = frame; up !== null; up = up.parent) out.push(up);
  return out.reverse();
}

/**
 * The ranks each frame runs over, and the room the gap after each rank
 * needs for the frames that end before it and begin after it.
 * @param {any} ast flowchart AST @param {Frames} frames
 * @param {Map<string, number>} rank
 * @param {string} direction
 * @param {(edge: any) => number} labelRoom what a link's label needs of a gap
 * @returns {Map<number, number>} by rank, the least gap after it
 */
export function frameGaps(ast, frames, rank, direction, labelRoom) {
  const before = FRAME_PAD + (direction === 'TB' || direction === 'TD' ? FRAME_TITLE : 0);
  const after = FRAME_PAD + (direction === 'BT' ? FRAME_TITLE : 0);
  /** @type {Map<number, number>} the most frames, one in another, that begin at a rank */
  const begins = new Map();
  /** @type {Map<number, number>} */
  const ends = new Map();
  /** @type {Map<Frame, [number, number]>} */
  const counts = new Map();
  for (const frame of frames.list) {
    const ranks = frame.nodes.map((id) => /** @type {number} */ (rank.get(id)));
    frame.first = Math.min(Infinity, ...frame.frames.map((inner) => inner.first));
    frame.last = Math.max(-Infinity, ...frame.frames.map((inner) => inner.last));
    for (const r of ranks) {
      frame.first = Math.min(frame.first, r);
      frame.last = Math.max(frame.last, r);
    }
    let first = 1;
    let last = 1;
    for (const inner of frame.frames) {
      const [f, l] = /** @type {[number, number]} */ (counts.get(inner));
      if (inner.first === frame.first) first = Math.max(first, f + 1);
      if (inner.last === frame.last) last = Math.max(last, l + 1);
    }
    counts.set(frame, [first, last]);
    begins.set(frame.first, Math.max(begins.get(frame.first) ?? 0, first));
    ends.set(frame.last, Math.max(ends.get(frame.last) ?? 0, last));
  }
  /** @type {Map<number, number>} */
  const gaps = new Map();
  const need = (/** @type {number} */ r, /** @type {number} */ more) => {
    const room = (ends.get(r) ?? 0) * after + (begins.get(r + 1) ?? 0) * before + FRAME_GAP + more;
    gaps.set(r, Math.max(gaps.get(r) ?? 0, room));
  };
  for (const r of ends.keys()) need(r, 0);
  for (const r of begins.keys()) need(r - 1, 0);
  for (const e of ast.edges) {
    const from = frames.named.has(e.from) ? frames.byId.get(e.from) : undefined;
    const to = frames.named.has(e.to) ? frames.byId.get(e.to) : undefined;
    const room = LINK_GAP + labelRoom(e);
    if (from !== undefined) need(from.last, room);
    if (to !== undefined) need(to.first - 1, room);
  }
  return gaps;
}

/**
 * A node, a waypoint or a frame where it stands in the frame around it.
 * @typedef {object} Piece
 * @property {string | null} key the node or waypoint, or null for a frame
 * @property {Frame | null} frame
 * @property {number} first @property {number} last the ranks it stands in
 * @property {number} extent @property {number} start across the flow
 * @property {number} want where its order in the frame comes from
 * @property {string[]} keys every node and waypoint in it
 * @property {Set<Piece>} prev @property {Set<Piece>} next what stands right beside it, in any of its ranks
 */

/**
 * Where each node and waypoint stands across the flow, each frame a column
 * of its own over the ranks it runs over. The order of each rank is kept as
 * far as that allows; each rank is centred in what is around it, and nodes
 * and frames then move toward what they are linked to.
 * @param {Frames} frames
 * @param {object} chart
 * @param {Map<number, string[]>} chart.ranks the nodes and waypoints of each rank, in order
 * @param {(key: string) => number} chart.crossOf where each stands now, its middle
 * @param {(key: string) => number} chart.extentOf
 * @param {(a: string, b: string) => number} chart.gapOf between two side by side
 * @param {(key: string) => Frame | null} chart.frameOf the innermost frame of each
 * @param {[string, string][]} chart.links what each line joins, the earlier rank's end first
 * @param {(frame: Frame) => number} chart.titleOf the width a frame's title needs across the flow
 * @param {boolean} chart.horizontal
 * @param {number} chart.margin
 * @returns {{ cross: Map<string, number>, total: number }} the middles, and the extent of it all
 */
export function placeFrames(frames, { ranks, crossOf, extentOf, gapOf, frameOf, links, titleOf, horizontal, margin }) {
  const padBefore = FRAME_PAD + (horizontal ? FRAME_TITLE : 0);
  /** @type {Map<Frame | null, Piece[]>} */
  const within = new Map([[null, []], ...frames.list.map((frame) => /** @type {[Frame, Piece[]]} */ ([frame, []]))]);
  const join = (/** @type {Frame | null} */ frame, /** @type {Omit<Piece, 'start' | 'prev' | 'next'>} */ piece) =>
    within.get(frame)?.push({ ...piece, start: 0, prev: new Set(), next: new Set() });
  for (const [r, keys] of ranks) {
    for (const key of keys) {
      join(frameOf(key), { key, frame: null, first: r, last: r, extent: extentOf(key), want: crossOf(key), keys: [key] });
    }
  }
  const sepOf = (/** @type {Piece} */ a, /** @type {Piece} */ b) =>
    (a.key === null || b.key === null ? FRAME_SEP : gapOf(a.key, b.key));
  // each in its order, as far to the one side and as far to the other as it
  // goes, and then in the middle of the two, which keeps every gap
  const pack = (/** @type {Piece[]} */ pieces, /** @type {number} */ least) => {
    pieces.sort((a, b) => a.want - b.want);
    /** @type {Map<number, Piece>} the last one placed in a rank */
    const end = new Map();
    let extent = least;
    for (const piece of pieces) {
      for (let r = piece.first; r <= piece.last; r++) {
        const prev = end.get(r);
        if (prev !== undefined && !piece.prev.has(prev)) {
          piece.prev.add(prev);
          prev.next.add(piece);
          piece.start = Math.max(piece.start, prev.start + prev.extent + sepOf(prev, piece));
        }
        end.set(r, piece);
      }
      extent = Math.max(extent, piece.start + piece.extent);
    }
    /** @type {Map<Piece, number>} */
    const far = new Map();
    for (const piece of pieces.slice().reverse()) {
      let at = extent - piece.extent;
      for (const next of piece.next) at = Math.min(at, /** @type {number} */ (far.get(next)) - sepOf(piece, next) - piece.extent);
      far.set(piece, at);
    }
    for (const piece of pieces) piece.start = (piece.start + /** @type {number} */ (far.get(piece))) / 2;
    return extent;
  };
  /** @type {Map<Frame, Piece>} */
  const pieceOf = new Map();
  for (const frame of frames.list) {
    const pieces = /** @type {Piece[]} */ (within.get(frame));
    frame.extent = pack(pieces, horizontal ? 0 : titleOf(frame) - 2 * FRAME_PAD) + padBefore + FRAME_PAD;
    const keys = pieces.flatMap((piece) => piece.keys);
    const want = keys.reduce((sum, key) => sum + crossOf(key), 0) / keys.length;
    join(frame.parent, { key: null, frame, first: frame.first, last: frame.last, extent: frame.extent, want, keys });
    pieceOf.set(frame, /** @type {Piece} */ (within.get(frame.parent)?.at(-1)));
  }
  pack(/** @type {Piece[]} */ (within.get(null)), 0);

  // from the outermost in, where each stands in the drawing
  /** @type {Map<string, number>} */
  const cross = new Map();
  const outward = frames.list.slice().reverse();
  const settle = (/** @type {Piece[]} */ pieces, /** @type {number} */ base) => {
    for (const piece of pieces) {
      piece.start += base;
      if (piece.frame !== null) piece.frame.start = piece.start;
      else cross.set(/** @type {string} */ (piece.key), piece.start + piece.extent / 2);
    }
  };
  settle(/** @type {Piece[]} */ (within.get(null)), 0);
  for (const frame of outward) settle(/** @type {Piece[]} */ (within.get(frame)), frame.start + padBefore);

  /** @type {Map<string, string[]>} */
  const up = new Map();
  /** @type {Map<string, string[]>} */
  const down = new Map();
  const link = (/** @type {Map<string, string[]>} */ map, /** @type {string} */ key, /** @type {string} */ other) => {
    const list = map.get(key);
    if (list === undefined) map.set(key, [other]);
    else list.push(other);
  };
  for (const [a, b] of links) {
    link(up, b, a);
    link(down, a, b);
  }
  const shift = (/** @type {Piece} */ piece, /** @type {number} */ by) => {
    piece.start += by;
    if (piece.frame === null) cross.set(/** @type {string} */ (piece.key), /** @type {number} */ (cross.get(/** @type {string} */ (piece.key))) + by);
    else {
      piece.frame.start += by;
      for (const inner of /** @type {Piece[]} */ (within.get(piece.frame))) shift(inner, by);
    }
  };
  const align = (/** @type {Piece} */ piece, /** @type {Map<string, string[]>} */ linked, /** @type {number} */ low, /** @type {number} */ high) => {
    let sum = 0;
    let count = 0;
    for (const key of piece.keys) {
      for (const other of linked.get(key) ?? []) {
        // a link within a frame moves with it
        if (piece.frame !== null && holds(piece.frame, frameOf(other))) continue;
        sum += /** @type {number} */ (cross.get(other)) - /** @type {number} */ (cross.get(key));
        count++;
      }
    }
    if (count === 0) return;
    let from = low;
    let to = high - piece.extent;
    for (const prev of piece.prev) from = Math.max(from, prev.start + prev.extent + sepOf(prev, piece));
    for (const next of piece.next) to = Math.min(to, next.start - sepOf(piece, next) - piece.extent);
    const at = Math.max(from, Math.min(to, piece.start + sum / count));
    if (Math.abs(at - piece.start) > 0.01) shift(piece, at - piece.start);
  };
  for (let sweep = 0; sweep < ALIGN_SWEEPS; sweep++) {
    const linked = sweep % 2 === 0 ? up : down;
    for (const frame of [null, ...outward]) {
      const pieces = /** @type {Piece[]} */ (within.get(frame));
      const low = frame === null ? -Infinity : frame.start + padBefore;
      const high = frame === null ? Infinity : frame.start + frame.extent - FRAME_PAD;
      for (const piece of pieces) align(piece, linked, low, high);
      for (let k = pieces.length - 1; k >= 0; k--) align(pieces[k], linked, low, high);
    }
  }

  // and all of it back to the margin
  let low = Infinity;
  let high = -Infinity;
  for (const piece of /** @type {Piece[]} */ (within.get(null))) {
    low = Math.min(low, piece.start);
    high = Math.max(high, piece.start + piece.extent);
  }
  for (const [key, at] of cross) cross.set(key, at + margin - low);
  for (const frame of frames.list) frame.start += margin - low;
  return { cross, total: high - low };
}

/**
 * Each frame's box in the drawing: across the flow where it was placed,
 * along it around what it holds.
 * @param {Frames} frames
 * @param {Map<string, { x: number, y: number, w: number, h: number }>} boxes the placed nodes
 * @param {boolean} horizontal
 * @returns {Map<Frame, { x: number, y: number, w: number, h: number }>}
 */
export function frameBoxes(frames, boxes, horizontal) {
  /** @type {Map<Frame, { x: number, y: number, w: number, h: number }>} */
  const out = new Map();
  for (const frame of frames.list) {
    let low = Infinity;
    let high = -Infinity;
    const take = (/** @type {{ x: number, y: number, w: number, h: number }} */ b) => {
      low = Math.min(low, horizontal ? b.x : b.y);
      high = Math.max(high, horizontal ? b.x + b.w : b.y + b.h);
    };
    for (const id of frame.nodes) take(/** @type {any} */ (boxes.get(id)));
    for (const inner of frame.frames) take(/** @type {any} */ (out.get(inner)));
    low -= FRAME_PAD + (horizontal ? 0 : FRAME_TITLE);
    const size = high + FRAME_PAD - low;
    out.set(frame, horizontal ? { x: low, y: frame.start, w: size, h: frame.extent } : { x: frame.start, y: low, w: frame.extent, h: size });
  }
  return out;
}

/**
 * A line that ends at a node in a frame, ended at the frame: where it last
 * comes in. A line that starts in the frame stays as it is.
 * @param {{ x: number, y: number }[]} points
 * @param {{ x: number, y: number, w: number, h: number } | undefined} box
 * @returns {{ x: number, y: number }[]}
 */
export function endAtFrame(points, box) {
  if (box === undefined) return points;
  const outside = (/** @type {{ x: number, y: number }} */ p) => p.x <= box.x || p.x >= box.x + box.w || p.y <= box.y || p.y >= box.y + box.h;
  let k = points.length - 2;
  while (k >= 0 && !outside(points[k])) k--;
  if (k < 0) return points;
  const p = points[k];
  const q = points[k + 1];
  // how far along the segment it is past the side it comes in by
  let t = 0;
  if (p.x < box.x && q.x > p.x) t = Math.max(t, (box.x - p.x) / (q.x - p.x));
  if (p.x > box.x + box.w && q.x < p.x) t = Math.max(t, (box.x + box.w - p.x) / (q.x - p.x));
  if (p.y < box.y && q.y > p.y) t = Math.max(t, (box.y - p.y) / (q.y - p.y));
  if (p.y > box.y + box.h && q.y < p.y) t = Math.max(t, (box.y + box.h - p.y) / (q.y - p.y));
  return [...points.slice(0, k + 1), { x: coord(p.x + (q.x - p.x) * t), y: coord(p.y + (q.y - p.y) * t) }];
}
