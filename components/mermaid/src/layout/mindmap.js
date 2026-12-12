//@ts-check
/**
 * @file Mindmap layout: the root in the middle, its branches to its right
 * and its left, as many lines of them on each side as fit evenly, each node
 * beside its parent and its children in a column past it, centered on it.
 * Every node keeps a band of the height its subtree needs, so no node
 * reaches into another's band and none overlaps another. The scene is a
 * flowchart's (`renderFlowchart` draws it): each node a box of its shape,
 * each line from a parent to a child an edge, of the tone of its branch.
 */

import { readLabel } from '../label-text.js';
import { sizeNode, wrapLine } from './flowchart.js';

const MARGIN = 12;
/** Between a parent and its children's column, and between two bands. */
const GAP_X = 48;
const GAP_Y = 12;
/** Mermaid's `mindmap.maxNodeWidth`: the widest a line grows before it wraps. */
const WRAP = 200;
/** How many straight pieces draw a curve from a parent to a child. */
const STEPS = 8;
const FONT_SIZE = 14;

/** A mindmap shape as the flowchart renderer draws it. @type {Record<string, string>} */
const SHAPES = { __proto__: /** @type {any} */ (null), rect: 'rect', round: 'round', circle: 'circle', cloud: 'cloud', bang: 'bang', hexagon: 'hexagon' };

/**
 * @param {any} ast
 * @param {{ htmlLabels?: boolean, wrappingWidth?: number }} [options]
 * @returns {any} a flowchart scene
 */
export function layoutMindmap(ast, options = {}) {
  /** @type {any[]} */
  const nodes = ast.nodes;
  const wrapAt = options.wrappingWidth ?? WRAP;
  const boxes = nodes.map((node, i) => {
    const shape = SHAPES[node.shape] ?? 'mindmap';
    const box = sizeNode({ shape, label: node.label }, readLabel(node.label).flatMap((line) => wrapLine(line, wrapAt)), 'LR');
    return { ...box, id: String(i), label: node.label, shape, branch: -1, side: 1 };
  });
  /** @type {number[][]} */
  const children = nodes.map(() => []);
  nodes.forEach((node, i) => { if (node.parent !== null) children[node.parent].push(i); });
  // a band as tall as the node or its children's bands, whichever is taller;
  // a child comes after its parent, so walking back reads every child first
  const band = boxes.map((box) => box.h);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const below = children[i].reduce((sum, k) => sum + band[k], 0) + GAP_Y * Math.max(0, children[i].length - 1);
    band[i] = Math.max(boxes[i].h, below);
  }
  if (nodes.length > 0) {
    // the root's branches: to its right in their order until half its height is placed, the rest to its left
    const branches = children[0];
    const total = branches.reduce((sum, k) => sum + band[k], 0);
    let placed = 0;
    let left = false;
    /** @type {number[][]} the left side's, then the right side's */
    const sides = [[], []];
    branches.forEach((k, b) => {
      // the first stays on the right: half of it is no more than half of all
      left ||= placed + band[k] / 2 > total / 2;
      sides[left ? 0 : 1].push(k);
      if (!left) placed += band[k];
      boxes[k].branch = b;
    });
    const root = boxes[0];
    root.x = 0;
    root.y = -root.h / 2;
    /** @param {number[]} row @param {number} side @param {any} parent */
    const column = (row, side, parent) => {
      const height = row.reduce((sum, k) => sum + band[k], 0) + GAP_Y * Math.max(0, row.length - 1);
      let top = parent.y + parent.h / 2 - height / 2;
      for (const k of row) {
        const box = boxes[k];
        box.side = side;
        box.x = side > 0 ? parent.x + parent.w + GAP_X : parent.x - GAP_X - box.w;
        box.y = top + band[k] / 2 - box.h / 2;
        top += band[k] + GAP_Y;
      }
    };
    column(sides[1], 1, root);
    column(sides[0], -1, root);
    for (let i = 1; i < nodes.length; i++) {
      if (nodes[i].parent !== 0) boxes[i].branch = boxes[nodes[i].parent].branch;
      if (children[i].length > 0) column(children[i], boxes[i].side, boxes[i]);
    }
  }
  const minX = boxes.reduce((least, box) => Math.min(least, box.x), 0);
  const minY = boxes.reduce((least, box) => Math.min(least, box.y), 0);
  for (const box of boxes) {
    box.x += MARGIN - minX;
    box.y += MARGIN - minY;
  }
  const edges = [];
  for (let i = 1; i < nodes.length; i++) {
    const from = boxes[nodes[i].parent];
    const to = boxes[i];
    edges.push({ from: from.id, to: to.id, points: curve(from, to), label: null, labelPos: null, head: 'none', tail: 'none',
      stroke: nodes[i].parent === 0 ? 'thick' : 'normal', tone: tone(to) });
  }
  const round = (/** @type {number} */ v) => Math.round(v * 100) / 100;
  const scene = {
    type: 'mindmap',
    direction: 'LR',
    width: Math.ceil(boxes.reduce((most, box) => Math.max(most, box.x + box.w), 0) + MARGIN),
    height: Math.ceil(boxes.reduce((most, box) => Math.max(most, box.y + box.h), 0) + MARGIN),
    nodes: boxes.map(({ branch, side: _side, ...box }) => ({ ...box, x: round(box.x), y: round(box.y), w: round(box.w), h: round(box.h),
      ...(branch < 0 ? {} : { tone: tone({ branch }) }) })),
    edges: edges.map((edge) => ({ ...edge, points: edge.points.map((p) => ({ x: round(p.x), y: round(p.y) })) })),
    subgraphs: [],
    fontSize: FONT_SIZE,
  };
  if (options.htmlLabels === true) return { ...scene, htmlLabels: true };
  return scene;
}

/** A branch's tone: the root takes the node colours, its branches the three tones after. @param {{ branch: number }} box */
const tone = (box) => box.branch + 1;

/**
 * A curve from the side of a parent that faces its child to the child's side
 * that faces the parent, each end a little inside its node, which is drawn
 * over it.
 * @param {any} from @param {any} to
 * @returns {{ x: number, y: number }[]}
 */
function curve(from, to) {
  const right = to.x > from.x;
  const inset = (/** @type {any} */ box) => Math.min(8, box.w / 4);
  const x0 = right ? from.x + from.w - inset(from) : from.x + inset(from);
  const x3 = right ? to.x + inset(to) : to.x + to.w - inset(to);
  const y0 = from.y + from.h / 2;
  const y3 = to.y + to.h / 2;
  if (Math.abs(y3 - y0) < 0.5) return [{ x: x0, y: y0 }, { x: x3, y: y3 }];
  const mid = (x0 + x3) / 2;
  const points = [];
  for (let s = 0; s <= STEPS; s++) {
    const u = s / STEPS;
    const v = 1 - u;
    // a cubic Bézier through (mid, y0) and (mid, y3)
    points.push({ x: v * v * v * x0 + 3 * v * v * u * mid + 3 * v * u * u * mid + u * u * u * x3, y: v * v * v * y0 + 3 * v * v * u * y0 + 3 * v * u * u * y3 + u * u * u * y3 });
  }
  return points;
}
