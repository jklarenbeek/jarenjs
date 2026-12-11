//@ts-check
/**
 * @file The mindmap grammar → its tree, as Mermaid 11 reads it: one node a
 * line, a node's parent the last node before it indented less, the first
 * node the root, which every later one is indented past.
 *
 * `{ nodes: [{ label, shape, parent, name?, icon?, class? }] }`, each node
 * after its parent, `parent` the parent's position (null for the root). A
 * node is its text (`shape: 'default'`) or a name and a text in brackets:
 * `[rect]`, `(round)`, `((circle))`, `)cloud(`, `))bang((`, `{{hexagon}}`,
 * the text in quotes where it holds a bracket. A `::icon(…)` line and a
 * `:::class` line decorate the node before them.
 */

import { failWith } from '../errors.js';

/** A bracket that opens a node's text, the longest first. */
const RE_OPEN = /-\)|\(-|\)\)|\(\(|\{\{|\)|\(|\[/y;
/** A bracket that closes it. */
const RE_CLOSE = /\)\)|\(\(|\(-|-\)|\}\}|\)|\]|\(/y;
/** A node's name, or the whole of a node without brackets. */
const RE_NAME = /[^([\n){}]+/y;
/** A text in brackets: up to the first closing bracket. */
const RE_TEXT = /[^)\](}]+/y;
/** A quoted text, a markdown string in backticks inside the quotes first. */
const RE_MARKDOWN = /"`([^`"]+)`"/y;
const RE_QUOTED = /"([^"]+)"/y;
/** What may end a statement's line: blanks, then a comment. */
const RE_END = /[ \t]*(?:%%[^\n]*)?(?:\n|$)/y;
const RE_ICON = /::icon\(([^)\n]*)\)/y;
const RE_CLASS = /:::([^\n]*)/y;
const RE_INDENT = /[ \t]*/y;

/** @param {string} open @param {string} close */
function shapeOf(open, close) {
  switch (open) {
    case '[': return 'rect';
    case '(': return close === ')' ? 'round' : 'cloud';
    case '((': return 'circle';
    case ')': return 'cloud';
    case '))': return 'bang';
    case '{{': return 'hexagon';
    default: return 'default';
  }
}

/**
 * @param {RegExp} re a sticky expression
 * @param {string} text
 * @param {number} at
 * @returns {RegExpExecArray | null}
 */
function readAt(re, text, at) {
  re.lastIndex = at;
  return re.exec(text);
}

/**
 * @param {string[]} lines
 * @param {number} lineOffset
 * @param {string} header
 * @returns {{ nodes: { label: string, shape: string, parent: number | null, name?: string, icon?: string, class?: string }[] }}
 */
export function parseMindmap(lines, lineOffset, header) {
  const text = [header.slice('mindmap'.length), ...lines].join('\n');
  /** @type {{ label: string, shape: string, parent: number | null, name?: string, icon?: string, class?: string }[]} */
  const nodes = [];
  /** each node's indent, which its children's exceeds */
  const levels = [];
  let line = lineOffset;
  let at = 0;
  /** @param {number} start @param {number} end */
  const advance = (start, end) => { for (let i = start; i < end; i++) if (text.charCodeAt(i) === 10) line++; };
  /** @type {(start: number) => never} */
  const refuse = (start) => {
    const end = text.indexOf('\n', start);
    return failWith('mermaid/parse/line', { line: text.slice(start, end < 0 ? text.length : end).trim(), type: 'mindmap' }, line);
  };
  while (at < text.length) {
    const lineStart = at;
    const indent = /** @type {RegExpExecArray} */ (readAt(RE_INDENT, text, at))[0].length;
    at += indent;
    const blank = readAt(RE_END, text, at);
    if (blank !== null) {
      at += blank[0].length;
      line++;
      continue;
    }
    const icon = readAt(RE_ICON, text, at) ?? readAt(RE_CLASS, text, at);
    let next = at;
    if (icon !== null) {
      if (nodes.length === 0) refuse(lineStart);
      const node = nodes[nodes.length - 1];
      // one of nothing gives nothing, as in Mermaid
      const said = icon[1].trim();
      if (said !== '') node[icon[0].startsWith(':::') ? 'class' : 'icon'] = said;
      next += icon[0].length;
    }
    else {
      if (/^mindmap\b/i.test(text.slice(at, at + 8))) refuse(lineStart);
      // a bracket where the line starts opens a node of no name
      const name = readAt(RE_OPEN, text, at) === null ? readAt(RE_NAME, text, at) : null;
      if (name !== null) next += name[0].length;
      const open = readAt(RE_OPEN, text, next);
      /** @type {{ label: string, shape: string, parent: number | null, name?: string }} */
      let node;
      if (open === null) {
        if (name === null) refuse(lineStart);
        node = { label: name[0].trim(), shape: 'default', parent: null };
      }
      else {
        next += open[0].length;
        // a quote and a backtick open a markdown string, and nothing else
        const said = text.startsWith('"`', next) ? readAt(RE_MARKDOWN, text, next) : readAt(RE_QUOTED, text, next) ?? readAt(RE_TEXT, text, next);
        if (said === null) refuse(lineStart);
        const label = said[0].startsWith('"`') ? `\`${said[1]}\`` : said[0].startsWith('"') ? said[1] : said[0];
        const close = readAt(RE_CLOSE, text, next + said[0].length);
        if (close === null) refuse(lineStart);
        advance(next, next + said[0].length);
        next += said[0].length + close[0].length;
        node = { label: label.trim(), shape: shapeOf(open[0], close[0]), parent: null, ...(name === null ? {} : { name: name[0].trim() }) };
      }
      // the parent: the last node indented less
      let parent = levels.length - 1;
      while (parent >= 0 && levels[parent] >= indent) parent--;
      if (nodes.length > 0 && parent < 0) failWith('mermaid/mindmap/root', { label: node.label, root: nodes[0].label }, line);
      node.parent = parent < 0 ? null : parent;
      nodes.push(node);
      levels.push(indent);
    }
    const end = readAt(RE_END, text, next);
    if (end === null) refuse(lineStart);
    at = next + end[0].length;
    line++;
  }
  return { nodes };
}
