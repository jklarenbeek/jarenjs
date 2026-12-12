//@ts-check
/** @file Git history in source order, with a dashed link to a cherry-pick's source. */
import { svgRoot, group, rect, path, circle, textAt, num } from '@jarenjs/view/helpers';
import { TONES, toneTokens } from '../theme.js';

/** @param {any} scene @param {any} theme @param {string} hash */
export function renderGitGraph(scene, theme, hash) {
  const t = theme.tokens;
  /** @type {any[]} */
  const marks = [];
  /** @param {number} lane */
  const tone = (lane) => 'mm-tone-' + lane % TONES;
  /** @param {number} x @param {number} y @param {string} text @param {string} fill */
  const label = (x, y, text, fill) => textAt(x, y, text, scene.fontSize, { class: 'mm-text', 'text-anchor': 'middle', fill });
  if (scene.title !== null) {
    marks.push(['title', {}, scene.title], textAt(scene.width / 2, 32, scene.title, 18,
      { class: 'mm-text', 'font-weight': 'bold', 'text-anchor': 'middle', fill: t.nodeText }));
  }
  const descriptions = [];
  for (const { x, y, lane, name, end } of scene.branches) {
    const color = toneTokens(lane, t);
    marks.push(path(`M${num(x)},${num(y)} L${num(end.x)},${num(end.y)}`, {
      class: 'mm-stem', stroke: t.lifeline, 'stroke-dasharray': '4 4', fill: 'none' }));
    marks.push(group({ class: 'mm-branch ' + tone(lane) }, [
      rect(x - scene.branchWidth / 2, y - 15, scene.branchWidth, 30, { rx: 5, fill: color.fill, stroke: color.stroke }),
      label(x, y + 5, name, color.text),
    ]));
  }
  for (const { x, y, lane, parents, statement } of scene.commits) {
    for (const [i, parent] of parents.entries()) {
      const from = scene.commits[parent];
      const pick = i === 1 && statement.kind === 'cherry-pick';
      const bend = scene.vertical ? `C${num(from.x)},${num(y)} ${num(x)},${num(from.y)}`
        : `C${num(x)},${num(from.y)} ${num(from.x)},${num(y)}`;
      const color = i === 1 ? from.lane : lane;
      marks.push(group({ class: 'mm-parent ' + tone(color) }, [
        path(`M${num(from.x)},${num(from.y)} ${bend} ${num(x)},${num(y)}`, {
          class: 'mm-edge-line', stroke: toneTokens(color, t).stroke, 'stroke-width': 2, fill: 'none',
          ...(pick ? { 'stroke-dasharray': '3 4' } : {}),
        }),
      ]));
    }
  }
  for (const { x, y, lane, lines, statement, branch } of scene.commits) {
    const color = toneTokens(lane, t);
    const shape = { class: 'mm-node-shape', fill: color.fill, stroke: color.stroke, 'stroke-width': 2 };
    const detail = { class: 'mm-node-detail', stroke: color.stroke, 'stroke-width': 2, fill: 'none' };
    const parts = [statement.type === 'HIGHLIGHT' ? rect(x - 9, y - 9, 18, 18, shape) : circle(x, y, 9, shape)];
    if (statement.type === 'REVERSE') parts.push(path(`M${num(x - 4)},${num(y - 4)} l8,8 m0,-8 l-8,8`, detail));
    else if (statement.kind === 'merge') parts.push(circle(x, y, 4, detail));
    for (const [i, line] of lines.entries()) parts.push(label(x, y + 29 + i * scene.lineHeight, line, color.text));
    descriptions.push([branch, statement.kind, ...lines].join(' '));
    marks.push(group({ class: 'mm-commit ' + tone(lane) }, parts));
  }
  if (descriptions.length) marks.unshift(['desc', {}, descriptions.join('. ')]);
  return svgRoot('mermaid mm-svg mm-gitgraph', scene.width, scene.height, theme, marks, 'mmgit-' + hash);
}
