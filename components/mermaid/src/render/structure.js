//@ts-check
/**
 * @file The class- and ER-diagram renderer: a laid-out scene
 * (`layout/structure.js`) to pure-vnode SVG. A class's or an entity's box is
 * a node of its name; a relation is an edge between the two it names,
 * marked as every type marks them (`marks.js`), with the end marks its
 * operator or cardinality names drawn inline, as the flowchart's arrowheads
 * are. An end a lollipop stands at names an interface, which is no node. A
 * class diagram's namespace is a frame, and its note a note, joined to the
 * class it is for by a dotted line.
 *
 * The drawing's `<title>` says what it is and its `<desc>` lists the
 * relations as the source words them, for a reader who is read the diagram.
 */

import { svgRoot, group, rect, path, circle, polygon, textLines, num } from '@jarenjs/view/helpers';
import { textBlock, readTextLines, decodeEntityCodes } from '../label-text.js';
import { layoutStructure } from '../layout/structure.js';
import { mermaidText } from '../messages.js';
import { nodeMark, edgeMark, noteMark, withTooltip, clickTooltips } from './marks.js';

/** How far each mark reaches along the line, and to each side of it. */
const REACH = 14;
const ASIDE = 7;

/**
 * @typedef {{ x: number, y: number }} Point
 */

/**
 * The mark at an edge's end: at `tip`, on a line that comes in from `from`.
 * @param {Point} tip @param {Point} from
 * @param {import('../layout/structure.js').EndMark} mark
 * @param {Record<string, string>} t
 * @returns {any}
 */
function endMark(tip, from, mark, t) {
  const length = Math.hypot(from.x - tip.x, from.y - tip.y) || 1;
  const ux = (from.x - tip.x) / length;
  const uy = (from.y - tip.y) / length;
  /** A point `along` the line from the tip and `aside` from it. */
  const at = (/** @type {number} */ along, /** @type {number} */ aside) => ({ x: tip.x + ux * along - uy * aside, y: tip.y + uy * along + ux * aside });
  const filled = { class: 'mm-arrowhead', fill: t.lineColor, stroke: t.lineColor };
  const hollow = { class: 'mm-end-hollow', fill: t.edgeLabelBg, stroke: t.lineColor, 'stroke-width': 1.5 };
  /** Straight strokes, each between two points. @param {Point[][]} strokes */
  const lines = (strokes) => path(strokes.map(([a, b]) => `M${num(a.x)},${num(a.y)} L${num(b.x)},${num(b.y)}`).join(' '),
    { class: 'mm-arrowhead-line', fill: 'none', stroke: t.lineColor, 'stroke-width': 1.5 });
  const bar = (/** @type {number} */ along) => [at(along, ASIDE), at(along, -ASIDE)];
  const ring = (/** @type {number} */ along) => {
    const c = at(along, 0);
    return circle(c.x, c.y, 4, hollow);
  };
  const foot = [[at(REACH, 0), at(0, ASIDE)], [at(REACH, 0), at(0, -ASIDE)]];
  switch (mark) {
    case 'extension': return polygon([tip, at(REACH, ASIDE), at(REACH, -ASIDE)], hollow);
    case 'composition':
    case 'aggregation':
      return polygon([tip, at(9, 6), at(18, 0), at(9, -6)], mark === 'composition' ? filled : hollow);
    case 'dependency': return polygon([tip, at(10, 4), at(10, -4)], filled);
    case 'lollipop': return circle(tip.x, tip.y, 6, hollow);
    case 'one': return lines([bar(8), bar(13)]);
    case 'zero-or-one': return group({}, [lines([bar(8)]), ring(16)]);
    case 'one-or-more': return lines([...foot, bar(18)]);
    default: return group({}, [lines(foot), ring(18)]);
  }
}

/**
 * @param {any} edge @param {number} i @param {any} scene @param {Record<string, string>} t
 * @returns {any}
 */
function renderEdge(edge, i, scene, t) {
  const { points } = edge;
  // an end no class or entity draws leaves nothing to draw it from
  if (points.length < 2) return null;
  const last = points.length - 1;
  const mark = edgeMark(i, edge.from, edge.to, 'rel-' + i);
  // a lollipop's end names an interface, never the class of that name
  if (edge.lollipop !== null) mark['data-lollipop'] = edge.lollipop;
  const parts = [path(points.map((/** @type {Point} */ p, /** @type {number} */ k) => `${k === 0 ? 'M' : 'L'}${num(p.x)},${num(p.y)}`).join(' '), {
    class: 'mm-edge-line', fill: 'none', stroke: t.lineColor, 'stroke-width': 1.5, ...(edge.dotted ? { 'stroke-dasharray': '4 3' } : {}) })];
  if (edge.marks[0] !== null) parts.push(endMark(points[0], points[1], edge.marks[0], t));
  if (edge.marks[1] !== null) parts.push(endMark(points[last], points[last - 1], edge.marks[1], t));
  for (const card of edge.cards) {
    parts.push(textBlock(card.x, card.y, card.lines, scene.fontSize, scene.rowHeight, { class: 'mm-cardinality', fill: t.edgeLabelText }));
  }
  if (edge.label !== null) {
    const { x, y, w, h, lines } = edge.label;
    parts.push(rect(x - w / 2, y - h / 2, w, h, { class: 'mm-edge-label-bg', fill: t.edgeLabelBg, stroke: 'none' }),
      textLines(x, y, lines, scene.labelSize, { class: 'mm-edge-label', fill: t.edgeLabelText }));
  }
  return group(mark, parts);
}

/**
 * @param {any} box @param {any} scene @param {Record<string, string>} t @param {string | undefined} tooltip
 * @returns {any}
 */
function renderBox(box, scene, t, tooltip) {
  const { x, y, w, h } = box;
  return group(nodeMark(box.id, 'panel-' + box.id), withTooltip([
    rect(x, y, w, h, { rx: 4, fill: t.nodeFill, stroke: t.nodeStroke, 'stroke-width': 1, class: 'mm-panel' }),
    ...box.rules.map((/** @type {number} */ at) => path(`M${num(x)},${num(y + at)} h${num(w)}`,
      { class: 'mm-panel-rule', stroke: t.nodeStroke, 'stroke-width': 1 })),
    ...box.texts.map((/** @type {import('../layout/structure.js').BoxText} */ text) => textBlock(x + text.x, y + text.y, text.lines, scene.fontSize, scene.rowHeight, {
      ...(text.kind === 'heading' ? { 'font-weight': 'bold', class: 'mm-label' } : { class: 'mm-text' }),
      ...(text.anchor === 'middle' ? { 'text-anchor': 'middle' } : {}), fill: t.nodeText })),
  ], tooltip));
}

/**
 * A namespace's frame, its title in the band above what it holds.
 * @param {any} frame @param {any} scene @param {Record<string, string>} t
 * @returns {any}
 */
function renderFrame(frame, scene, t) {
  const { x, y, w, h } = frame;
  return group({ class: 'mm-cluster', key: 'in-' + frame.id }, [
    rect(x, y, w, h, { rx: 6, class: 'mm-cluster-rect', fill: t.clusterFill, stroke: t.clusterStroke, 'stroke-width': 1 }),
    textBlock(x + w / 2, y + 15, [readTextLines(frame.label).join(' ')], scene.fontSize, scene.rowHeight,
      { 'text-anchor': 'middle', class: 'mm-cluster-label', fill: t.nodeText }),
  ]);
}

/**
 * @param {any} note @param {number} i @param {any} scene @param {Record<string, string>} t
 * @returns {any}
 */
function renderNote(note, i, scene, t) {
  const { x, y, w, h, points, lines } = note;
  return group(noteMark('note-' + i), [
    ...(points.length < 2 ? [] : [path(points.map((/** @type {Point} */ p, /** @type {number} */ k) => `${k === 0 ? 'M' : 'L'}${num(p.x)},${num(p.y)}`).join(' '),
      { class: 'mm-note-line', fill: 'none', stroke: t.noteStroke, 'stroke-width': 1, 'stroke-dasharray': '4 3' })]),
    rect(x, y, w, h, { fill: t.noteFill, stroke: t.noteStroke, 'stroke-width': 1 }),
    textLines(x + w / 2, y + h / 2, lines, scene.fontSize, { fill: t.noteText }),
  ]);
}

/**
 * The relations as the source words them, one after another.
 * @param {'class' | 'er'} diagram @param {any} ast
 * @returns {string[]}
 */
function relationWords(diagram, ast) {
  const rows = diagram === 'class'
    ? ast.relations.map((/** @type {any} */ r) => `${r.from} ${r.type} ${r.to}${r.label ? ' : ' + r.label : ''}`)
    // an empty label is drawn as nothing, as a class relation's is
    : ast.relationships.map((/** @type {any} */ r) => `${r.left} ${r.leftCard}--${r.rightCard} ${r.right}${r.label ? ' : ' + r.label : ''}`);
  return rows.map((/** @type {string} */ row) => readTextLines(row).join(' '));
}

/**
 * @param {'class' | 'er'} diagram
 * @param {any} ast
 * @param {any} theme
 * @param {string} hash
 * @param {Readonly<Record<string, unknown>> | null} [messages] the reader's
 *   compiled catalog, for the drawing's title and the relations' word
 * @returns {any}
 */
export function renderStructure(diagram, ast, theme, hash, messages = null) {
  const t = theme.tokens;
  const say = mermaidText(messages);
  const scene = layoutStructure(diagram, ast);
  const tooltips = clickTooltips(ast.clicks, decodeEntityCodes);
  const relations = relationWords(diagram, ast);
  const heading = diagram === 'class' ? 'mermaid/class/relations' : 'mermaid/er/relationships';
  return svgRoot('mermaid mm-svg', scene.width, scene.height, theme, [
    ['title', {}, say(diagram === 'class' ? 'mermaid/class/title' : 'mermaid/er/title')],
    ...(relations.length === 0 ? [] : [['desc', {}, `${say(heading)}: ${relations.join('; ')}`]]),
    ...scene.frames.map((/** @type {any} */ frame) => renderFrame(frame, scene, t)),
    ...scene.notes.map((/** @type {any} */ note, /** @type {number} */ i) => renderNote(note, i, scene, t)),
    ...scene.edges.map((/** @type {any} */ edge, /** @type {number} */ i) => renderEdge(edge, i, scene, t)),
    ...scene.interfaces.map((/** @type {any} */ at) => textLines(at.x + at.w / 2, at.y + at.h / 2, at.lines, scene.fontSize,
      { class: 'mm-text mm-interface', fill: t.nodeText })),
    ...scene.boxes.map((/** @type {any} */ box) => renderBox(box, scene, t, tooltips.get(box.id))),
  ], 'mmstruct-' + hash, { fit: false });
}
