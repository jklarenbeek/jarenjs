//@ts-check
/**
 * @file A commit has a place in source order along the time axis and a
 * lane for its branch. The label stays upright whichever way time runs.
 */
import { textWidth } from '@jarenjs/view/helpers';
import { commitGraph } from '../parser/gitgraph.js';

const PAD = 18;
const LINE = 18;
const FONT = 14;
/** @param {string} label */
const plain = (label) => label.replace(/[\n\r\t]+/g, ' ');
/** @param {string} label */
const widthOf = (label) => Math.ceil(textWidth(plain(label), FONT)) + 24;

/** @param {any} ast @param {Record<string, any>} [settings] @param {string|null} [heading] */
export function layoutGitGraph(ast, settings = {}, heading = null) {
  const { branches, nodes } = commitGraph(ast.statements, settings);
  const title = ast.title ?? heading;
  const vertical = ast.direction !== 'LR';
  const up = ast.direction === 'BT';
  let column = 76;
  let row = 68;
  const lanes = new Map();
  branches.forEach(({ name }, i) => {
    lanes.set(name, i);
    column = Math.max(column, widthOf(name));
  });
  const labels = nodes.map(({ index, statement: s }) => {
    const id = s.kind === 'cherry-pick' ? '↗ ' + s.id : s.id ?? String(index + 1);
    const parts = settings?.showCommitLabel === false ? [] : [id];
    if (s.message) parts.push(s.message);
    for (const tag of s.tags) parts.push('◆ ' + tag);
    for (const line of parts) column = Math.max(column, widthOf(line));
    row = Math.max(row, 46 + LINE * parts.length);
    return parts.map(plain);
  });
  const steps = Math.max(nodes.length, 1);
  const header = title === null ? 0 : 34;
  const content = (vertical ? lanes.size : steps + 1) * column;
  const width = PAD * 2 + Math.max(content, title === null ? 0 : textWidth(plain(title), 18));
  const height = header + PAD * 2 + (vertical ? steps + 1 : lanes.size) * row;
  /** @param {string} name @param {number} step */
  const place = (name, step) => {
    const lane = lanes.get(name);
    const col = vertical ? lane : step + 1;
    const line = vertical ? (up ? steps - 1 - step : step + 1) : lane;
    return { x: (width - content) / 2 + (col + 0.5) * column, y: header + PAD + line * row + 18, lane };
  };
  return {
    width, height, title, vertical, fontSize: FONT, lineHeight: LINE, branchWidth: column - 8,
    branches: branches.map(({ name }) => ({ name: plain(name), ...place(name, -1), end: place(name, steps - 1) })),
    commits: nodes.map((node) => ({ ...node, ...place(node.branch, node.index), lines: labels[node.index] })),
  };
}
