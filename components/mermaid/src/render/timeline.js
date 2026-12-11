//@ts-check
/**
 * @file The timeline and journey renderer: a laid-out scene
 * (`layout/timeline.js`) to pure-vnode SVG. Every text is drawn whole, so
 * neither draws a node or an edge (`marks.js`): the drawing's `<title>` is
 * the diagram's own and its `<desc>` lists what it holds, in the source's
 * order, for a reader who is read the diagram.
 *
 * A section, or a period where no section has a name, takes one of three
 * colours of the theme in turn, the classes `mm-tone-0` to `mm-tone-2`.
 */

import { svgRoot, group, rect, path, circle, polygon, textAt, textLines, num } from '@jarenjs/view/helpers';
import { readTextLines } from '../label-text.js';
import { layoutTimeline, layoutJourney, FACE_R } from '../layout/timeline.js';
import { TONES, toneTokens } from '../theme.js';

const ARROW = 10;

/**
 * @param {any} box @param {string} kind its class @param {any} scene @param {Record<string, string>} t
 * @returns {any}
 */
function renderBox(box, kind, scene, t) {
  const tone = toneTokens(box.tone, t);
  const { x, y, w, h, lines, actors = [] } = box;
  const said = [...lines, ...actors];
  const el = textLines(x + w / 2, y + h / 2, said, scene.fontSize, {
    class: 'mm-text', fill: kind === 'mm-event' ? t.edgeLabelText : tone.text, ...(kind === 'mm-section' ? { 'font-weight': 'bold' } : {}) });
  // who takes part, under what they do
  actors.forEach((/** @type {string} */ _, /** @type {number} */ i) => { el[2 + lines.length + i][1]['font-style'] = 'italic'; });
  return group({ class: `${kind} mm-tone-${box.tone % TONES}` }, [
    rect(x, y, w, h, { rx: 4, fill: kind === 'mm-event' ? t.edgeLabelBg : tone.fill, stroke: tone.stroke, 'stroke-width': 1 }),
    el,
  ]);
}

/** @param {any} line @param {Record<string, any>} props */
const straight = (line, props) => path(`M${num(line.x1)},${num(line.y1)} L${num(line.x2)},${num(line.y2)}`, { fill: 'none', ...props });

/** The axis, an arrow where it ends. @param {any} axis @param {Record<string, string>} t */
function renderAxis({ x1, y1, x2, y2 }, t) {
  const down = x1 === x2;
  return group({ class: 'mm-axis' }, [
    straight({ x1, y1, x2, y2 }, { class: 'mm-edge-line', stroke: t.lineColor, 'stroke-width': 2 }),
    polygon(down ? [{ x: x2, y: y2 + ARROW }, { x: x2 - 5, y: y2 }, { x: x2 + 5, y: y2 }]
      : [{ x: x2 + ARROW, y: y2 }, { x: x2, y: y2 - 5 }, { x: x2, y: y2 + 5 }], { class: 'mm-arrowhead', fill: t.lineColor }),
  ]);
}

/** A task's face, glad or sad as its score is, and the score beside it. @param {any} face @param {any} scene @param {Record<string, string>} t */
function renderFace({ x, y, score }, scene, t) {
  const bend = score > 3 ? 6 : score < 3 ? -6 : 0;
  const mouth = bend < 0 ? y + 8 : y + 5;
  const eye = (/** @type {number} */ at) => circle(at, y - 4, 1.5, { class: 'mm-face-eye', fill: t.noteText });
  return group({ class: 'mm-face' }, [
    circle(x, y, FACE_R, { fill: t.noteFill, stroke: t.noteStroke, 'stroke-width': 1.5 }),
    eye(x - 5), eye(x + 5),
    path(`M${num(x - 6)},${num(mouth)} q6,${bend} 12,0`, { class: 'mm-face-mouth', fill: 'none', stroke: t.noteText, 'stroke-width': 1.5 }),
    textAt(x + FACE_R + 6, y + 5, String(score), scene.fontSize, { class: 'mm-text', fill: t.nodeText }),
  ]);
}

/** @param {string} text */
const plain = (text) => readTextLines(text).join(' ');

/** What a section holds, after its name where it has one. @param {string | null} name @param {string[]} held */
const listed = (name, held) => (name === null ? held.join('; ') : held.length === 0 ? plain(name) : `${plain(name)} — ${held.join('; ')}`);

/**
 * @param {'timeline' | 'journey'} type
 * @param {any} ast
 * @param {any} theme
 * @param {string} hash
 * @param {string | null} [heading] the document's title, where the tree has none
 * @returns {any}
 */
export function renderTimeline(type, ast, theme, hash, heading = null) {
  const t = theme.tokens;
  const scene = type === 'timeline' ? layoutTimeline(ast, heading) : layoutJourney(ast, heading);
  const words = ast.sections.map((/** @type {any} */ s) => listed(s.name, type === 'timeline'
    ? s.periods.map((/** @type {any} */ p) => [plain(p.text), ...(p.events.length === 0 ? [] : [p.events.map(plain).join(', ')])].join(': '))
    : s.tasks.map((/** @type {any} */ k) => [plain(k.text), ...(k.score === null ? [] : [k.score]), ...(k.actors.length === 0 ? [] : [k.actors.map(plain).join(', ')])].join(': '))))
    .filter((/** @type {string} */ text) => text !== '');
  return svgRoot('mermaid mm-svg', scene.width, scene.height, theme, [
    ...(scene.title === null ? [] : [['title', {}, scene.title.text]]),
    ...(words.length === 0 ? [] : [['desc', {}, words.join('. ')]]),
    ...(scene.title === null ? [] : [textAt(scene.title.x, scene.title.y, scene.title.text, scene.title.fontSize,
      { 'text-anchor': 'middle', 'font-weight': 'bold', class: 'mm-text', fill: t.nodeText })]),
    ...scene.stems.map((/** @type {any} */ stem) => straight(stem, { class: 'mm-stem', stroke: t.lifeline, 'stroke-width': 1, 'stroke-dasharray': '4 3' })),
    ...(scene.axis === null ? [] : [renderAxis(scene.axis, t)]),
    ...scene.sections.map((/** @type {any} */ box) => renderBox(box, 'mm-section', scene, t)),
    ...scene.items.map((/** @type {any} */ box) => renderBox(box, 'mm-item', scene, t)),
    ...(scene.events ?? []).map((/** @type {any} */ box) => renderBox(box, 'mm-event', scene, t)),
    ...(scene.faces ?? []).map((/** @type {any} */ face) => renderFace(face, scene, t)),
  ], 'mmtime-' + hash);
}
