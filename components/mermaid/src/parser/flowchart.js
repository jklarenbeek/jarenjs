//@ts-check
/**
 * @file Flowchart grammar → flowchart AST. Flowchart and sequence are
 * the two fully-modeled diagram types; this is the first.
 *
 * Char-code recursive descent over one statement at a time. Every
 * pattern regex is a module constant used with the sticky (`y`) flag so
 * there is no per-call `RegExp` allocation; the vertex/edge chain is a
 * hand-written scan. Produces the geometry-free flowchart AST from
 * `ast.js` — nodes, edges, subgraphs, classDef/class/style, click — preserving
 * shape, label and declaration order so `to-mermaid.js` is a fixed
 * point.
 */

import {
  flowNode, flowEdge, flowSubgraph, flowClassDef, flowClass, flowStyle, flowchartAst,
} from '../ast.js';
import { failWith } from '../errors.js';
import { MERMAID_LETTERS } from '../mermaid-letters.js';
import { readNodeClick } from './click.js';
import { countCharCode } from '@jarenjs/core/string';

/**
 * Shape opener sequences, longest first, each with the closer sequences
 * that terminate it and the resulting shape name.
 * @type {[string, [string, string][]][]}
 */
const SHAPE_OPENERS = [
  ['(((', [[')))', 'doublecircle']]],
  ['[[', [[']]', 'subroutine']]],
  ['[(', [[')]', 'cylinder']]],
  ['[/', [['/]', 'parallelogram'], ['\\]', 'trapezoid']]],
  ['[\\', [['\\]', 'parallelogram_alt'], ['/]', 'trapezoid_alt']]],
  ['([', [['])', 'stadium']]],
  ['((', [['))', 'circle']]],
  ['{{', [['}}', 'hexagon']]],
  ['[', [[']', 'rect']]],
  ['(', [[')', 'round']]],
  ['{', [['}', 'diamond']]],
  ['>', [[']', 'asymmetric']]],
];

/**
 * Sticky: a link Mermaid's lexer reads whole, its tail mark optional: a `-`
 * run of two or more and one more `-` or a head mark (`---`, `-->`, `--x`),
 * an `=` run likewise (`===`, `==>`), and a dotted run ended by a `-`
 * (`-.-`, `-.->`, `.-`). Where none stands, a `--`, `==` or `-.` opens an
 * inline label instead (`RE_LINK_TEXT_OPEN`), as Mermaid lexes it.
 */
const RE_LINK_WHOLE = /[<ox]?(?:-{2,}[-xo>]|={2,}[=xo>]|-?\.+-)/y;
/**
 * Sticky: what opens an inline label, its tail mark (the `<` of a two-way
 * link) and its opening run, the blanks after it optional (`A -- yes --> B`,
 * `A--yes-->B`).
 */
const RE_LINK_TEXT_OPEN = /(<|[ox])?(--|==|-\.)\s*/y;
/**
 * Where a line may open an inline label: a `--` or `==` run that ends no
 * link there, or a `-.` no dotted link continues; the chain reader decides.
 */
const RE_LINK_TEXT_MAY_OPEN = /(?<!-)--(?![-xo>])|(?<!=)==(?![=xo>])|(?<![-.])-\.(?!\.*-)/g;

/** A link run of each opening run's kind, which may end its text. */
const LINK_TEXT_MAY_CLOSE = /** @type {Record<string, RegExp>} */ ({ __proto__: null, '--': /--+[-xo>]/, '==': /==+[=xo>]/, '-.': /\.-/ });

/**
 * Whether `s` may hold an inline label no link of its kind ends: an opening
 * run with no run of its kind after it, quoted strings aside (a run in one is
 * text). A line whose every label ends on it is not scanned again.
 * @param {string} s
 * @returns {boolean}
 */
function mayOpenLinkText(s) {
  const text = s.replace(/"[^"]*"/g, (quoted) => ' '.repeat(quoted.length));
  for (const m of text.matchAll(RE_LINK_TEXT_MAY_OPEN)) {
    if (!LINK_TEXT_MAY_CLOSE[m[0]].test(text.slice(/** @type {number} */ (m.index) + 2))) return true;
  }
  return false;
}
/**
 * Sticky: a plain link operator as Mermaid's lexer reads one, or the
 * invisible `~~~`: a `-` run of two or more before one more `-` or a head
 * mark, an `=` run likewise, or a dotted run ended by a `-`; a tail mark `<`,
 * `o` or `x` before it (where a node's id ends, `idEnd` leaves such a letter
 * to the link). Other runs are no link (`A .. B`, `A =- B`).
 */
const RE_EDGE_PLAIN = /(<|[ox])?(-{2,}(?=[-xo>])-*|={2,}(?=[=xo>])=*|-?\.+-|~{3,})([>ox]?)/y;
/** Sticky: an edge id before its link, `e1@-->`; the tree keeps no edge ids. */
const RE_EDGE_ID = /[A-Za-z_][\w-]*@(?=[-=.~<ox])/y;
/** `e1@{ … }`: an edge id's animation or curve, which the tree does not keep. */
const RE_EDGE_META = /^([A-Za-z_][\w-]*)@\{[\s\S]*\}$/;
/**
 * One character of a run Mermaid's lexer reads as one token of a node id
 * (its `NODE_STRING`: letters, digits and `!"#$%&'*+.\`?\_/`); a `-` joins the
 * run too unless a `>`, `-` or `.` follows it (`a-b` is one id, `a-->b` a link).
 */
const RE_ID_RUN = /[A-Za-z0-9!"#$%&'*+.`?\\_/]/;
/**
 * A letter past ASCII in one UTF-16 unit, one token of a node id on its own
 * (`é`), as Mermaid's lexer reads one: a letter of its own table
 * (`MERMAID_LETTERS`), so no digit past ASCII (`٣`), mark, symbol (`→`,
 * `×`), blank, letter past U+FFFF (`𐐀`) or letter newer than the table
 * (`ՠ`), each of which Mermaid refuses in an id.
 */
const RE_ID_LETTER = new RegExp(`^[${MERMAID_LETTERS}]$`);
/**
 * Sticky: what Mermaid's lexer reads as a link where a token of a node id
 * would start, before any id token: a `--`, `==`, `-.` or dotted run, a tail
 * mark first or not (`1x-->b` is the node `1`).
 */
const RE_ID_LINK = /[xo<]?(?:--|==|-\.|\.+-)/y;
/**
 * Sticky: a keyword Mermaid's lexer reads first where a token of a node id
 * starts after its first (`a:end`, `1end`), which ends the id there.
 */
const RE_ID_KEYWORD = /(?:style|linkStyle|interpolate|classDef|class|graph|flowchart|subgraph|end|_self|_blank|_parent|_top)\b|(?:href|click|call)\s|(?:flowchart-elk|swimlane-beta)\b/y;
/** A line that is an accessible title or a one-line description. */
const RE_ACC_LINE = /^acc(?:Title|Descr)\s*:/;

/**
 * A link's run, which Mermaid's lexer reads as a link wherever it stands, so
 * never inside the id, class or link number a `style`, `class`, `classDef`
 * or `linkStyle` statement names (`style --> z`, `class a,--b c`); a lone
 * `-` is an id's character (`style -a fill:red`).
 */
const RE_LINK_RUN = /--|-\.|->|==|~~~/;
/** A line that opens an accessible description block, `accDescr {`. */
const RE_ACC_BLOCK = /^accDescr\s*\{/;

/**
 * Sticky: a keyword Mermaid's lexer reads where a node id would start, which
 * it refuses there: `end`, `style`, `class`, `subgraph`, `interpolate`,
 * `_self`, … before no ASCII letter, digit or `_` (`end:t`, `end-t`, `endé`;
 * `endx` and `End` are ids), `href`, `call` and `click` before a blank or the
 * line's end (`href:t` and `href;` are ids), and `accTitle:`, `accDescr:`,
 * `accDescr{`.
 */
const RE_VERTEX_KEYWORD = /(interpolate|end|_self|_blank|_parent|_top|style|linkStyle|classDef|class|graph|flowchart|subgraph|swimlane-beta)(?![A-Za-z0-9_])|(href|call|click)(?=\s|$)|(accTitle|accDescr)\s*:|(accDescr)\s*\{/y;
/** Sticky: an entity code, which Mermaid reads as no character of an id. */
const RE_ID_ENTITY = /#\w+;/y;

/**
 * Where a node id (or a class name after `:::`) that starts at `pos` ends,
 * as Mermaid's lexer reads one: the tokens it joins with no blank between —
 * runs of `RE_ID_RUN`, a `:` (but `:::`, which names a class), `,`, `*`, `&`,
 * `#`, a `-` no run takes, digits and Unicode letters — each new token
 * yielding to a link (`RE_ID_LINK`), a keyword after the first (`RE_ID_KEYWORD`),
 * a quote, an entity code or any other character. So `t:a`, `a-b`, `a.b`,
 * `a&b`, `` `t:a` `` and `-a` are ids, `A-->B`, `A-.->B`, `A:::c` and
 * `A--text-->B` read a link or a class after `A`.
 * @param {string} s
 * @param {number} pos
 * @returns {number} the index after the id, `pos` when none starts there
 */
function idEnd(s, pos) {
  let p = pos;
  while (p < s.length) {
    const c = s[p];
    // a token starts here: a link or a keyword first, as Mermaid's lexer
    // tries them before an id's (where the id starts, a tail mark's letter
    // stays the id's: `x-->y` reads the node `x`, which Mermaid refuses)
    RE_ID_LINK.lastIndex = p;
    if (RE_ID_LINK.test(s) && !(p === pos && (c === 'x' || c === 'o'))) break;
    RE_ID_KEYWORD.lastIndex = p;
    if (p > pos && RE_ID_KEYWORD.test(s)) break;
    RE_ID_ENTITY.lastIndex = p;
    if (c === '"' || RE_ID_ENTITY.test(s) || s.startsWith(':::', p)) break;
    if (c === ':' || c === ',' || c === '*' || c === '&' || c === '#' || RE_ID_LETTER.test(c)) { p++; continue; }
    if (c >= '0' && c <= '9') {
      while (p < s.length && s[p] >= '0' && s[p] <= '9') p++;
      continue;
    }
    if (c === '-' && (p + 1 >= s.length || '>-.'.includes(s[p + 1]))) { p++; continue; }
    if (!RE_ID_RUN.test(c) && c !== '-') break;
    // a run: its characters, a `-` not before `>`, `-` or `.`, an entity
    // code ending it
    for (p++; p < s.length; p++) {
      const r = s[p];
      if (r === '-' ? p + 1 < s.length && '>-.'.includes(s[p + 1]) : !RE_ID_RUN.test(r)) break;
      RE_ID_ENTITY.lastIndex = p;
      if (r === '#' && RE_ID_ENTITY.test(s)) break;
    }
  }
  return p;
}

/** Sticky: one character an identifier may end with, so a shape opener after it is the node's. */
const RE_ID_CHAR = new RegExp(`[\\w'!"#$%&*+.\`?\\\\/:,-]|[${MERMAID_LETTERS}]`, 'y');

/**
 * Parse a flowchart body (config already stripped) into the flowchart
 * AST. `keyword`/`firstLine` give the header; `direction` overrides.
 * @param {string[]} lines body lines
 * @param {number} lineOffset absolute line number of `lines[0]`
 * @param {string} direction detected direction
 * @returns {object}
 */
export function parseFlowchart(lines, lineOffset, direction) {
  /** @type {Map<string, object>} */
  const nodeMap = new Map();
  const nodeOrder = [];
  const edges = [];
  const subgraphs = [];
  const classDefs = [];
  const classes = [];
  const styles = [];
  /** @type {import('./click.js').NodeClick[]} */
  const clicks = [];
  /** @type {{ id: string|null, label: string, direction: string|null, nodes: string[], line: number }[]} */
  const subgraphStack = [];
  /** @type {Set<string>} */
  const edgeIds = new Set();

  const ensureNode = (id, label, shape) => {
    let node = nodeMap.get(id);
    if (node === undefined) {
      node = flowNode(id, label ?? id, shape ?? 'rect');
      nodeMap.set(id, node);
      nodeOrder.push(id);
    }
    else {
      if (label !== null && label !== undefined) node.label = label;
      // a shape comes with a label, or alone from a node's `@{ shape: … }`
      if (shape !== null && shape !== undefined) node.shape = shape;
    }
    if (subgraphStack.length > 0) {
      const group = subgraphStack[subgraphStack.length - 1];
      if (!group.nodes.includes(id)) group.nodes.push(id);
    }
    return node;
  };

  // A finished subgraph joins the list (an inner one before the one around
  // it) and, nested, is a member of the subgraph around it; one with no id
  // of its own is numbered in the order subgraphs finish, `subGraph0` on,
  // as Mermaid numbers it
  const closeSubgraph = () => {
    const group = /** @type {{ id: string|null, label: string, direction: string|null, nodes: string[], line: number }} */ (subgraphStack.pop());
    const id = group.id ?? `subGraph${subgraphs.length}`;
    subgraphs.push(flowSubgraph(id, group.label, group.direction, group.nodes));
    const outer = subgraphStack.at(-1);
    if (outer !== undefined && !outer.nodes.includes(id)) outer.nodes.push(id);
  };

  /**
   * Read a statement that opens with a keyword (`subgraph`, `end`,
   * `direction`, `classDef`, `class`, `style`, `click`, `linkStyle`).
   * @param {string} line
   * @param {number} lineNo
   * @returns {boolean} whether it was one
   */
  const readKeyword = (line, lineNo) => {
    // what a styling statement names, refused where it holds a link's run,
    // as Mermaid refuses it, where it read a statement on the id `-->`
    const named = (/** @type {string} */ word, /** @type {string} */ target) => {
      if (RE_LINK_RUN.test(target)) failWith('mermaid/flowchart/link-in-statement', { word, target }, lineNo);
      return target;
    };
    // subgraph … end
    if (line === 'end') {
      if (subgraphStack.length === 0) failWith('mermaid/flowchart/stray-end', {}, lineNo);
      closeSubgraph();
      return true;
    }
    // `subgraph` is a keyword only as a word of its own: `subgraph1` is a node
    if (line === 'subgraph' || RE_SUBGRAPH.test(line)) {
      const rest = line.slice('subgraph'.length).trim();
      // an empty bracketed title (`subgraph s []`, `subgraph s [""]`) Mermaid
      // refuses, and a `"` in a bracketed title it does not take as quotes (a
      // bare title it reads by its lexer's words, `bareTitle`)
      if (RE_EMPTY_TITLE.test(rest)) failWith('mermaid/flowchart/subgraph-empty-title', {}, lineNo);
      const title = bracketedTitle(rest);
      // a bracket, `<`, `>` or `|` in the id before a bracketed title that is
      // not quoted, as Mermaid refuses it (`subgraph a(b) [t]`)
      const id = title === null ? '' : rest.slice(0, rest.indexOf('[')).trim();
      if (RE_ID_BRACKET.test(afterQuotedUnit(id))) failWith('mermaid/flowchart/bracket-in-subgraph-id', { id }, lineNo);
      if (title !== null && strayQuote(title)) failWith('mermaid/flowchart/quote-in-title', {}, lineNo);
      // a bracket in a title that is not quoted, as Mermaid refuses it
      if (RE_BRACKET.test(title === null ? (rest.startsWith('"') ? '' : rest) : afterQuotedUnit(title))) {
        failWith('mermaid/flowchart/bracket-in-title', {}, lineNo);
      }
      const sg = parseSubgraphHeader(rest, lineNo);
      subgraphStack.push({ id: sg.id, label: sg.label, direction: null, nodes: [], line: lineNo });
      return true;
    }
    if (line.startsWith('direction ')) {
      const dir = line.slice('direction '.length).trim();
      if (subgraphStack.length > 0) subgraphStack[subgraphStack.length - 1].direction = dir;
      return true;
    }
    if (line.startsWith('classDef ')) {
      const rest = line.slice('classDef '.length).trim();
      const sp = rest.indexOf(' ');
      if (sp === -1) classDefs.push(flowClassDef(named('classDef', rest), ''));
      else classDefs.push(flowClassDef(named('classDef', rest.slice(0, sp).trim()), rest.slice(sp + 1).trim()));
      return true;
    }
    if (line.startsWith('class ')) {
      const rest = line.slice('class '.length).trim();
      const sp = rest.lastIndexOf(' ');
      if (sp === -1) { named('class', rest); return true; }
      const nodeList = named('class', rest.slice(0, sp).trim()).split(',').map((s) => s.trim()).filter(Boolean);
      const name = rest.slice(sp + 1).trim();
      for (const n of nodeList) classes.push(flowClass(n, name));
      return true;
    }
    if (line.startsWith('style ')) {
      const rest = line.slice('style '.length).trim();
      const sp = rest.indexOf(' ');
      named('style', sp === -1 ? rest : rest.slice(0, sp));
      if (sp !== -1) styles.push(flowStyle(rest.slice(0, sp).trim(), rest.slice(sp + 1).trim()));
      return true;
    }
    if (line.startsWith('click ')) {
      // a line that is none of Mermaid's click forms stays parse-accepted
      // and out of the tree, as every click line was before they were read
      const read = readNodeClick(line.endsWith(';') ? line.slice(0, -1).trimEnd() : line, true);
      if (read !== null) clicks.push(read);
      return true;
    }
    // parse-accept, not modeled in v1
    if (!line.startsWith('linkStyle ')) return false;
    named('linkStyle', line.slice('linkStyle '.length).trim().split(/\s/)[0]);
    return true;
  };

  // a chain of nodes reads on across lines, as Mermaid reads it: the last
  // node group of a chain that ends its line (no `;` after it), and a link
  // that ends its line, carry over blank and comment lines to the next line
  /** @type {ChainEnd | null} */
  let carry = null;
  for (let li = 0; li < lines.length; li++) {
    let line = lines[li].trim();
    if (line === '') continue;
    const lineNo = lineOffset + li + 1;
    const incoming = carry;
    carry = null;
    // a line no chain reads ends the chain; a link left open before it is
    // refused, as Mermaid refuses it
    const endChain = () => {
      if (incoming !== null && incoming.edge !== null) failWith('mermaid/flowchart/expected-node', {}, incoming.lineNo);
    };
    // an accessible title or description is read whole and set aside, as
    // Mermaid reads it (`accTitle: a --> b` is a title): `accTitle: …`,
    // `accDescr: …`, and `accDescr { … }` up to the line holding its `}`
    if (RE_ACC_LINE.test(line)) {
      endChain();
      continue;
    }
    if (RE_ACC_BLOCK.test(line)) {
      endChain();
      while (!lines[li].includes('}') && li + 1 < lines.length) li++;
      continue;
    }
    // a quoted label may run over lines (a markdown string's line breaks are
    // its own): a line no reading takes on its own, with a quote left open,
    // reads on to the line that closes it
    const joined = quotedLabelLines(lines, li, line, direction);
    if (joined !== null) {
      line = joined.line;
      li = joined.last;
    }
    // a bare `subgraph` (with at most one blank after it) names nothing, and
    // Mermaid refuses it; two blanks or more read as an untitled subgraph
    if (line === 'subgraph' && RE_BARE_SUBGRAPH.test(lines[li].trimStart())) {
      failWith('mermaid/flowchart/subgraph-unnamed', {}, lineNo);
    }
    // `subgraph ""` with nothing after it Mermaid refuses; with a blank after
    // it, it reads as an untitled subgraph
    if (line === 'subgraph ""' && lines[li].trimStart() === line) {
      failWith('mermaid/flowchart/subgraph-empty-title', {}, lineNo);
    }
    // a line that opens with a keyword is that one statement, read whole
    if (readKeyword(line, lineNo)) {
      endChain();
      continue;
    }
    // an inline label no link of its kind ends on its line reads on to the
    // line whose link ends it, as Mermaid lexes it (`A -- a` then `--> B`)
    const linked = linkTextLines(lines, li, line);
    if (linked !== null) {
      line = linked.line;
      li = linked.last;
    }
    // A node/edge chain: split on ';' first (multiple statements per line);
    // a statement after a ';' may be a keyword's, and a bare `subgraph`
    // ending the line is refused there as on a line of its own
    const stmts = splitStatements(line);
    const cutLast = line.endsWith(';');
    let into = incoming;
    for (let si = 0; si < stmts.length; si++) {
      const stmt = stmts[si];
      if (stmt === 'subgraph' && RE_BARE_SUBGRAPH_AFTER.test(lines[li])) {
        failWith('mermaid/flowchart/subgraph-unnamed', {}, lineNo);
      }
      const cut = si < stmts.length - 1 || cutLast;
      // an edge id's `e1@{ … }` styles that edge; any other `id@{ … }` is a node
      const meta = RE_EDGE_META.exec(stmt);
      if (readKeyword(stmt, lineNo) || (meta !== null && edgeIds.has(meta[1]))) {
        if (si === 0) endChain();
        into = null;
        continue;
      }
      const end = parseChain(stmt, lineNo, ensureNode, edges, classes, edgeIds, cut, into);
      into = null;
      carry = cut ? null : end;
    }
  }
  if (carry !== null && carry.edge !== null) failWith('mermaid/flowchart/expected-node', {}, carry.lineNo);

  // a subgraph no `end` closes Mermaid refuses
  const open = subgraphStack.at(-1);
  if (open !== undefined) failWith('mermaid/flowchart/subgraph-unclosed', { id: open.id ?? open.label }, open.line);

  const nodes = nodeOrder.map((id) => nodeMap.get(id));
  return flowchartAst(direction, nodes, edges, subgraphs, classDefs, classes, styles, clicks);
}

/** A `subgraph` line with no name, at most one blank after the keyword. */
const RE_BARE_SUBGRAPH = /^subgraph\s?$/;
/** A bare `subgraph` after a `;`, ending its line. */
const RE_BARE_SUBGRAPH_AFTER = /;\s*subgraph\s?$/;
/** A subgraph header whose bracketed title is empty: `s []` or `s [""]`. */
const RE_EMPTY_TITLE = /\[(?:"")?\]$/;
/** `subgraph` and a blank: the keyword, not a node id that begins with it. */
const RE_SUBGRAPH = /^subgraph\s/;
/** A subgraph header whose title opens with a quote: `subgraph s ["…`, `subgraph "…`. */
const RE_SUBGRAPH_QUOTED_TITLE = /^subgraph\s+(?:"|[^\s[]*\s*\[\s*")/;

/**
 * A statement whose quoted label runs over lines, as Mermaid reads it: the
 * line holds an odd number of `"` and is refused on its own, so the lines up
 * to the next one that closes the quote join it, each trimmed, at a line
 * break. Null when the line reads on its own or no later line closes it.
 * @param {string[]} lines
 * @param {number} li the line's index
 * @param {string} line the line, trimmed
 * @param {string} direction
 * @returns {{ line: string, last: number } | null}
 */
function quotedLabelLines(lines, li, line, direction) {
  // the last line has none to join (and a line read alone is the last)
  if (li === lines.length - 1 || countCharCode(line, 0x22 /* " */) % 2 === 0) return null;
  // a subgraph header reads alone with its title cut short, so one whose
  // quote opens its title (`subgraph s ["…`, `subgraph "…`) reads on
  if (RE_SUBGRAPH.test(line) ? !RE_SUBGRAPH_QUOTED_TITLE.test(line) : readsAlone(line, direction)) return null;
  let text = line;
  for (let next = li + 1; next < lines.length; next++) {
    const more = lines[next].trim();
    text += '\n' + more;
    if (countCharCode(more, 0x22) % 2 === 1) return { line: text, last: next };
  }
  return null;
}

/**
 * Does one line read as a flowchart on its own?
 * @param {string} line
 * @param {string} direction
 * @returns {boolean}
 */
function readsAlone(line, direction) {
  try {
    parseFlowchart([line], 0, direction);
    return true;
  }
  catch {
    return false;
  }
}

/**
 * A statement whose inline label runs over lines, as Mermaid lexes it: the
 * text of `--`, `==` or `-.` runs, line breaks and all, to the first link of
 * its kind, so the lines up to the one that ends it (or that holds a run
 * ending no such link, which the chain reader refuses) join the line, each
 * trimmed, at a line break; a label the joined line opens again reads on
 * the same way. Null when every label on the line ends on it, or no later
 * line ends it (the chain reader refuses it there).
 * @param {string[]} lines
 * @param {number} li the line's index
 * @param {string} line the line, trimmed
 * @returns {{ line: string, last: number } | null}
 */
function linkTextLines(lines, li, line) {
  let open = openLinkText(line, 0);
  /** @type {{ line: string, last: number } | null} */
  let joined = null;
  let text = line;
  // the label's text is scanned once: each scan goes on where the last one
  // stopped, or at the quote no later one has closed yet (a quote a later
  // line holds may close it), so a long label reads in linear time
  let quotes = open === null ? 0 : countCharCode(text.slice(open.from), 0x22 /* " */);
  let lastQuote = text.lastIndexOf('"');
  let resume = quotes % 2 === 1 ? lastQuote : text.length;
  for (let next = li + 1; open !== null && next < lines.length; next++) {
    const more = lines[next].trim();
    const at = text.length + 1;
    text += '\n' + more;
    const inMore = countCharCode(more, 0x22);
    if (inMore > 0) {
      quotes += inMore;
      lastQuote = at + more.lastIndexOf('"');
    }
    // only a run of the label's kind ends it or is refused in it
    if (!INLINE_TEXT[open.opening].run.test(more)) continue;
    const inline = inlineText(text, open.from, open.opening, resume);
    if (inline === null) {
      resume = quotes % 2 === 1 ? lastQuote : text.length;
      continue;
    }
    joined = { line: text, last: next };
    if (inline.run !== null) break;
    open = openLinkText(text, inline.end);
    if (open !== null) {
      quotes = countCharCode(text.slice(open.from), 0x22);
      resume = quotes % 2 === 1 ? lastQuote : text.length;
    }
  }
  return joined;
}

/**
 * The first inline label on `s`, from `from` on, that no link of its kind
 * ends: where its text starts and its opening run. Labels, shapes and quoted
 * strings are found as `splitStatements` finds them.
 * @param {string} s
 * @param {number} from
 * @returns {{ from: number, opening: string } | null}
 */
function openLinkText(s, from) {
  if (!mayOpenLinkText(from === 0 ? s : s.slice(from))) return null;
  /** @type {Map<[string, string][], number>} */
  const unclosed = new Map();
  for (let i = from; i < s.length;) {
    const c = s.charCodeAt(i);
    if (c === 0x2d /* - */ || c === 0x3d /* = */ || c === 0x3c /* < */) {
      const edge = readEdge(s, i);
      if (edge !== null && edge.unclosed) {
        RE_LINK_TEXT_OPEN.lastIndex = i;
        const open = /** @type {RegExpExecArray} */ (RE_LINK_TEXT_OPEN.exec(s));
        return { from: RE_LINK_TEXT_OPEN.lastIndex, opening: open[2] };
      }
      i = edge !== null && edge.pos > i ? edge.pos : i + 1;
      continue;
    }
    const end = labelEnd(s, i, unclosed);
    i = end > i ? end : i + 1;
  }
  return null;
}

/**
 * Split a line on its statement separators, the `;`s outside every label.
 *
 * A label is found as the chain reader finds it, so the two never disagree on
 * where one ends: a shape's brackets directly after an id, scanned by
 * `scanToCloser` (a `"` that opens the label runs to its partner wherever
 * it stands, and a `'` counts only where it opens the label and its partner
 * meets the closer, so the apostrophe in `A[it's]` is text), and a
 * link with its pipe or inline label, read by `readEdge`, and a quoted string
 * anywhere else (a click's `"https://e.com/?a=1;b=2"`). A `;` inside a label
 * or a string is text — `"fetch is injected; streaming via SSE"` is one
 * node, and so is `[a;b]` — and every other `;` separates.
 * @param {string} line
 * @returns {string[]}
 */
function splitStatements(line) {
  if (line.indexOf(';') === -1) return [line];
  const out = [];
  /** @type {Map<[string, string][], number>} */
  const unclosed = new Map();
  let start = 0;
  for (let i = 0; i < line.length;) {
    if (line.charCodeAt(i) !== 0x3b /* ; */) {
      const end = labelEnd(line, i, unclosed);
      i = end > i ? end : i + 1;
      continue;
    }
    const part = line.slice(start, i).trim();
    if (part !== '') out.push(part);
    start = ++i;
  }
  const tail = line.slice(start).trim();
  if (tail !== '') out.push(tail);
  return out;
}

/**
 * Where a label that opens at `at` ends, as the chain reader reads it: a
 * shape or a node's `@{ … }` metadata directly after an id character, a link
 * operator with its label, or a quoted string.
 * @param {string} s
 * @param {number} at
 * @param {Map<[string, string][], number>} unclosed per closer set, the index
 *   from which the line holds none of them: a shape that never closes is not
 *   scanned for again, so a line of unclosed shapes splits in linear time
 * @returns {number} the index after the label, or `at` when none opens there
 */
function labelEnd(s, at, unclosed) {
  RE_ID_CHAR.lastIndex = at - 1;
  if (at > 0 && RE_ID_CHAR.test(s)) {
    // an entity code after a word character is one unit, as Mermaid reads it
    // before it reads the line: its `;` separates nothing (`t#58;a`)
    RE_ID_ENTITY.lastIndex = at;
    if (s.charCodeAt(at) === 0x23 /* # */ && /\w/.test(s[at - 1]) && RE_ID_ENTITY.test(s)) return RE_ID_ENTITY.lastIndex;
    // a node's `@{ … }` metadata is one unit, as Mermaid reads it to its `}`
    if (s.charCodeAt(at) === 0x40 /* @ */ && s.charCodeAt(at + 1) === 0x7b /* { */) {
      const end = metadataEnd(s, at + 2);
      return end === -1 ? at : end;
    }
    const opened = matchOpener(s, at);
    if (opened !== null) {
      if (opened.contentStart >= (unclosed.get(opened.closers) ?? Infinity)) return at;
      const closed = scanToCloser(s, opened.contentStart, opened.closers);
      if (closed !== null) return closed.end;
      unclosed.set(opened.closers, opened.contentStart);
      return at;
    }
  }
  const c = s.charCodeAt(at);
  if (c === 0x2d /* - */ || c === 0x3d /* = */ || c === 0x3c /* < */) return readEdge(s, at)?.pos ?? at;
  // a quoted string of a statement (a click's link or tooltip) is one unit
  if (c === 0x22 /* " */) {
    const partner = s.indexOf('"', at + 1);
    return partner === -1 ? at : partner + 1;
  }
  return at;
}

/** A markdown string's text between its backticks. */
const RE_MARKDOWN_TITLE = /^`([\s\S]+)`$/;

/**
 * Parse `subgraph` header: `id`, `id[title]`, `"title"`, or `id [title]`.
 * A title that is also the id names the subgraph by its text (a quoted
 * markdown title without its backticks); one written with a blank in it
 * names none (nor does an empty one), and the subgraph is numbered when it
 * closes, as Mermaid numbers it.
 * @param {string} rest
 * @param {number} lineNo the header's line, for a refusal
 * @returns {{ id: string|null, label: string }}
 */
function parseSubgraphHeader(rest, lineNo) {
  if (rest === '') return { id: null, label: '' };
  // id[title] form
  const br = rest.indexOf('[');
  if (br !== -1 && rest.endsWith(']')) {
    const id = bareTitle(rest.slice(0, br).trim(), lineNo);
    const label = labelText(rest.slice(br + 1, -1).trim());
    return { id: id || label, label };
  }
  if (rest.startsWith('"') && rest.indexOf('"', 1) === rest.length - 1) {
    const label = lineBreaks(rest.slice(1, -1));
    const id = RE_MARKDOWN_TITLE.exec(label)?.[1] ?? label;
    return { id: id === '' || RE_BLANK.test(id) ? null : id, label };
  }
  const label = bareTitle(rest, lineNo);
  return { id: label === '' || RE_BLANK.test(rest) ? null : label, label };
}

/** Sticky: a word of Mermaid's lexer a `"` may stand inside (`a"b`, `-"x"`). */
const RE_TITLE_WORD = /(?:[A-Za-z0-9!"#$%&'*+.`?\\_/]|-(?=[^>\-.]))+/y;

/** Sticky: a number, which Mermaid's lexer reads before a word (`6"x"` is `6` and a string). */
const RE_TITLE_NUMBER = /[0-9]+/y;

/**
 * A bare subgraph title (or the id before a bracketed one) as Mermaid's
 * lexer reads it: a `"` that starts one
 * of its words opens a string the next `"` closes, which only the title's
 * first word may be (`"a"b` is `ab`, `"a" b` is `a b`); an empty `""` is no
 * word and is dropped (`s ""` is `s`); a `"` inside a word is text (`a"b`).
 * A string after the first word, or one never closed, is refused, as Mermaid
 * refuses it (`subgraph a "b" c`, `subgraph 6" pipes`).
 * @param {string} rest the header after `subgraph`, trimmed
 * @param {number} lineNo
 * @returns {string}
 */
function bareTitle(rest, lineNo) {
  if (!rest.includes('"')) return rest;
  let text = '';
  let first = true;
  for (let i = 0; i < rest.length;) {
    if (rest.charCodeAt(i) === 0x22 /* " */) {
      const close = rest.indexOf('"', i + 1);
      if (close === -1 || (close > i + 1 && !first)) failWith('mermaid/flowchart/quote-in-title', {}, lineNo);
      if (close > i + 1) first = false;
      text += rest.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    first = false;
    RE_TITLE_NUMBER.lastIndex = i;
    RE_TITLE_WORD.lastIndex = i;
    const end = RE_TITLE_NUMBER.test(rest) ? RE_TITLE_NUMBER.lastIndex : RE_TITLE_WORD.test(rest) ? RE_TITLE_WORD.lastIndex : i + 1;
    text += rest.slice(i, end);
    i = end;
  }
  return text.trim();
}

/**
 * A subgraph header's title in brackets, as written; null where it has none.
 * @param {string} rest the header after `subgraph`
 * @returns {string | null}
 */
function bracketedTitle(rest) {
  const br = rest.indexOf('[');
  return br !== -1 && rest.endsWith(']') ? rest.slice(br + 1, -1).trim() : null;
}

/**
 * Does a label as written hold a `"` Mermaid refuses: one outside the
 * `"…"` unit a label may open with (`'…'` is no quoting to Mermaid), but for
 * the empty `""` pairs it drops (`a"b`, `"a"b"c"` and `"a" "b"` are refused;
 * `a""b`, `"a"b` and `""a""` read)?
 * @param {string} written the label, trimmed
 * @returns {boolean}
 */
function strayQuote(written) {
  return afterQuotedUnit(written).replaceAll('""', '').includes('"');
}

/**
 * A label as written after the `"…"` unit it opens with, or the whole label
 * where it opens with none.
 * @param {string} written
 * @returns {string}
 */
function afterQuotedUnit(written) {
  return written.charCodeAt(0) === 0x22 ? written.slice(written.indexOf('"', 1) + 1) : written;
}

/**
 * A label as it reads, from the label as written, as Mermaid reads it: the
 * `"…"` unit it may open with joined to the text after it, without the
 * empty `""` pairs Mermaid drops (`"x"y` is `xy`, `"a] --> B["b` is
 * `a] --> B[b`, `a""b` is `ab`), then its `"…"` quotes stripped; `'…'`
 * is text.
 * @param {string} written the label, trimmed
 * @returns {string}
 */
function labelText(written) {
  const rest = afterQuotedUnit(written).replaceAll('""', '');
  // `'…'` is no quoting to Mermaid: `A['x']` is the text `'x'`
  if (written.charCodeAt(0) !== 0x22) return lineBreaks(rest);
  // the unit and the text after it, read as one quoted unit
  return stripQuotes(`"${written.slice(1, written.length - afterQuotedUnit(written).length - 1)}${rest}"`);
}

/** A blank anywhere in a title: such a title names no subgraph. */
const RE_BLANK = /\s/;

/** The most edges one flowchart may declare. */
const MAX_EDGES = 10000;

/**
 * Where a chain of nodes ended its line: its last node group, and the link
 * after it when a link ended the line (`A -->`, then `B`).
 * @typedef {{ ids: string[], edge: ReturnType<typeof readEdge>, lineNo: number }} ChainEnd
 */

/**
 * Parse one vertex/edge chain: `A[x] --> B & C -->|l| D`. A chain may go on
 * from the line before it (`carry`): its open link's target, or a link that
 * opens this line from its last node group (`A --> B`, then `--> C`). A line
 * that opens with a link and nothing to go on from is refused, as Mermaid
 * refuses it.
 * @param {string} stmt
 * @param {number} lineNo
 * @param {(id: string, label: string|null, shape: string|null) => object} ensureNode
 * @param {object[]} edges
 * @param {object[]} classes
 * @param {Set<string>} edgeIds the edge ids read so far
 * @param {boolean} cut whether a `;` ends the statement, not the line's end
 * @param {ChainEnd | null} [carry] where the chain on the line before ended
 * @returns {ChainEnd | null} where this chain ends, null for an empty statement
 */
function parseChain(stmt, lineNo, ensureNode, edges, classes, edgeIds, cut, carry = null) {
  const s = stmt;
  let pos = skipSpace(s, 0);
  /** @type {{ ids: string[], pos: number } | null} */
  let prevGroup = null;
  let pending = null;
  if (carry !== null && (carry.edge !== null || readEdge(s, pos) !== null)) {
    prevGroup = { ids: carry.ids, pos };
    pending = carry.edge;
  }
  else {
    prevGroup = readVertexGroup(s, pos, lineNo, ensureNode, classes, cut);
    if (prevGroup === null) {
      if (readEdge(s, pos) !== null) failWith('mermaid/flowchart/link-first', {}, lineNo);
      // a statement that opens with what no node's id holds, as Mermaid
      // refuses it (`→ --> b`, `ՠ`), where it read nothing
      if (pos < s.length) failWith('mermaid/flowchart/no-node', { char: String.fromCodePoint(/** @type {number} */ (s.codePointAt(pos))) }, lineNo);
      return null;
    }
    pos = prevGroup.pos;
  }

  // Standalone vertex (no edge): already ensured; done.
  for (;;) {
    let edge = pending;
    pending = null;
    if (edge === null) {
      pos = skipSpace(s, pos);
      if (pos >= s.length) break;
      RE_EDGE_ID.lastIndex = pos;
      if (RE_EDGE_ID.test(s)) {
        edgeIds.add(s.slice(pos, RE_EDGE_ID.lastIndex - 1));
        pos = RE_EDGE_ID.lastIndex;
      }
      edge = readEdge(s, pos);
      // what follows a node is a link or nothing, as in Mermaid: trailing text
      // is refused, where it was dropped without a word
      // and so is an inline label no link of its kind ends (`A -- a ==> B`,
      // `A -- B`), as Mermaid refuses it
      if (edge === null || edge.unclosed) failWith('mermaid/flowchart/expected-link', { rest: s.slice(pos) }, lineNo);
      // a `"` in a link's label that opens with no quote, and a label with
      // nothing in it, as Mermaid refuses them
      if (edge.stray) failWith('mermaid/flowchart/quote-in-link-label', { from: prevGroup.ids.join(' & ') }, lineNo);
      if (edge.empty) failWith('mermaid/flowchart/empty-link-label', { from: prevGroup.ids.join(' & ') }, lineNo);
      if (edge.bracket) failWith('mermaid/flowchart/bracket-in-link-label', { from: prevGroup.ids.join(' & ') }, lineNo);
      if (edge.run !== null) failWith('mermaid/flowchart/link-in-link-label', { from: prevGroup.ids.join(' & '), run: edge.run }, lineNo);
      pos = edge.pos;
      pos = skipSpace(s, pos);
      // a link that ends the line links to the next line's first node, but
      // one with a `|…|` label (`A -->|x|`, then `B`), which Mermaid refuses
      if (pos >= s.length && !cut && !s.trimEnd().endsWith('|')) return { ids: prevGroup.ids, edge, lineNo };
    }
    const nextGroup = readVertexGroup(s, pos, lineNo, ensureNode, classes, cut);
    if (nextGroup === null) failWith('mermaid/flowchart/expected-node', {}, lineNo);
    pos = nextGroup.pos;
    // `A & B & … --> C & D & …` is a link per pair, so a few kilobytes of
    // source can name millions of edges
    if (edges.length + prevGroup.ids.length * nextGroup.ids.length > MAX_EDGES) {
      failWith('mermaid/flowchart/too-many-edges', { max: MAX_EDGES }, lineNo);
    }
    for (const from of prevGroup.ids) {
      for (const to of nextGroup.ids) {
        edges.push(flowEdge(from, to, edge.stroke, edge.head, edge.tail, edge.length, edge.label));
      }
    }
    prevGroup = nextGroup;
  }
  return { ids: prevGroup.ids, edge: null, lineNo };
}

/**
 * Read a `&`-separated vertex group, ensuring each node.
 * @param {boolean} cut whether a `;` ends the statement (`readVertex`)
 * @returns {{ ids: string[], pos: number } | null}
 */
function readVertexGroup(s, pos, lineNo, ensureNode, classes, cut) {
  const ids = [];
  for (;;) {
    pos = skipSpace(s, pos);
    const v = readVertex(s, pos, lineNo, cut);
    if (v === null) {
      // an `&` with no node after it, as Mermaid refuses it (`a & x-->y`)
      if (ids.length > 0) failWith('mermaid/flowchart/expected-node', {}, lineNo);
      return null;
    }
    ensureNode(v.id, v.label, v.shape);
    if (v.className !== null) classes.push(flowClass(v.id, v.className));
    ids.push(v.id);
    pos = skipSpace(s, v.pos);
    // `&` joins a group with blanks on both sides, as Mermaid reads it (`A&B`
    // is one id, and `A &B` and `A[x]&B` are refused)
    if (s.charCodeAt(pos) === 0x26 /* & */ && pos > v.pos && (s[pos + 1] === ' ' || s[pos + 1] === '\t')) { pos++; continue; }
    return { ids, pos };
  }
}

/**
 * Read one vertex: id + optional shape/label + optional `:::class`. A
 * keyword where the id would start is refused (`RE_VERTEX_KEYWORD`), but
 * `href`, `call` or `click` that a `;` ends: Mermaid reads `href;` as an id.
 * @param {string} s
 * @param {number} pos
 * @param {number} lineNo
 * @param {boolean} [cut] whether a `;` ends the statement
 * @returns {{ id: string, label: string|null, shape: string|null, className: string|null, pos: number } | null}
 */
function readVertex(s, pos, lineNo, cut = false) {
  // a lone `x` or `o` before a link's run is that link's head mark, as
  // Mermaid lexes it (`x-->y` opens with a link), so no node starts there
  if ((s[pos] === 'x' || s[pos] === 'o') && readEdge(s, pos) !== null) return null;
  RE_VERTEX_KEYWORD.lastIndex = pos;
  const keyword = RE_VERTEX_KEYWORD.exec(s);
  if (keyword !== null && !(cut && keyword[2] !== undefined && RE_VERTEX_KEYWORD.lastIndex === s.length)) {
    failWith('mermaid/flowchart/keyword-id', { word: keyword[1] ?? keyword[2] ?? keyword[3] ?? keyword[4] }, lineNo);
  }
  let p = idEnd(s, pos);
  if (p === pos) return null;
  const id = s.slice(pos, p);

  let label = null;
  let shape = null;
  // Shape wrapper directly after the id (no space).
  const opened = matchOpener(s, p);
  if (opened !== null) {
    const closed = scanToCloser(s, opened.contentStart, opened.closers);
    if (closed === null) {
      // a quote that opens the label and nothing closes, as Mermaid refuses it
      if (s.slice(opened.contentStart).trimStart().startsWith('"') && countCharCode(s.slice(opened.contentStart), 0x22) % 2 === 1) {
        failWith('mermaid/flowchart/quote-unclosed', { id }, lineNo);
      }
      failWith('mermaid/flowchart/unterminated-shape', { opener: opened.opener, id }, lineNo);
    }
    const raw = s.slice(opened.contentStart, closed.at);
    // a label with nothing in it, but for the empty `""` pairs Mermaid drops,
    // is refused, as Mermaid refuses it (`A[]`, `A[""]`; `A[ ]` reads)
    if (raw.replaceAll('""', '') === '') failWith('mermaid/flowchart/empty-label', { id }, lineNo);
    const written = raw.trim();
    // a `"` in a label that opens with no quote is refused, as Mermaid
    // refuses it (in `'…'` too, no quoting to Mermaid), where it was read as
    // text; an empty `""` Mermaid drops
    if (strayQuote(written)) {
      failWith('mermaid/flowchart/quote-in-label', { id }, lineNo);
    }
    label = labelText(written);
    shape = closed.shape;
    p = closed.end;
  }

  // Inline class: A:::name
  let className = null;
  if (s.charCodeAt(p) === 0x3a && s.charCodeAt(p + 1) === 0x3a && s.charCodeAt(p + 2) === 0x3a) {
    const end = idEnd(s, p + 3);
    if (end > p + 3) {
      className = s.slice(p + 3, end);
      p = end;
    }
  }
  // `A@{ shape: …, label: … }`: the node's metadata sets its shape and label
  if (s.charCodeAt(p) === 0x40 /* @ */ && s.charCodeAt(p + 1) === 0x7b /* { */) {
    const end = metadataEnd(s, p + 2);
    if (end !== -1) {
      const meta = nodeMetadata(s.slice(p + 2, end - 1));
      if (meta.unknown !== null) failWith('mermaid/flowchart/unknown-shape', { id, shape: meta.unknown }, lineNo);
      if (meta.label !== null) label = meta.label;
      if (meta.shape !== null) shape = meta.shape;
      p = end;
    }
  }
  return { id, label, shape, className, pos: p };
}

/**
 * Mermaid's shape names (each short name and alias) for the shapes this tree
 * draws, as this tree names them: a shape with a bracket form by its
 * bracket form's name (`diamond`, `cylinder`, …), any other by Mermaid's
 * short name (`doc`, `flip-tri`, …), which `toMermaid` prints back.
 */
const METADATA_SHAPES = /** @type {Record<string, string>} */ ({
  __proto__: null,
  rect: 'rect', proc: 'rect', process: 'rect', rectangle: 'rect',
  rounded: 'round', event: 'round',
  stadium: 'stadium', terminal: 'stadium', pill: 'stadium',
  'fr-rect': 'subroutine', subprocess: 'subroutine', subproc: 'subroutine',
  'framed-rectangle': 'subroutine', subroutine: 'subroutine',
  cyl: 'cylinder', db: 'cylinder', database: 'cylinder', cylinder: 'cylinder',
  circle: 'circle', circ: 'circle',
  diam: 'diamond', decision: 'diamond', diamond: 'diamond', question: 'diamond',
  hex: 'hexagon', hexagon: 'hexagon', prepare: 'hexagon',
  'lean-r': 'parallelogram', 'lean-right': 'parallelogram', 'in-out': 'parallelogram',
  'lean-l': 'parallelogram_alt', 'lean-left': 'parallelogram_alt', 'out-in': 'parallelogram_alt',
  'trap-b': 'trapezoid', priority: 'trapezoid', 'trapezoid-bottom': 'trapezoid', trapezoid: 'trapezoid',
  'trap-t': 'trapezoid_alt', manual: 'trapezoid_alt', 'trapezoid-top': 'trapezoid_alt',
  'inv-trapezoid': 'trapezoid_alt',
  'dbl-circ': 'doublecircle', 'double-circle': 'doublecircle', doublecircle: 'doublecircle',
  odd: 'asymmetric',
  datastore: 'datastore', 'data-store': 'datastore',
  bang: 'bang', cloud: 'cloud', text: 'text',
  'notch-rect': 'notch-rect', card: 'notch-rect', 'notched-rectangle': 'notch-rect',
  'lin-rect': 'lin-rect', 'lined-rectangle': 'lin-rect', 'lined-process': 'lin-rect', 'lin-proc': 'lin-rect',
  'shaded-process': 'lin-rect',
  'sm-circ': 'sm-circ', start: 'sm-circ', 'small-circle': 'sm-circ',
  'fr-circ': 'fr-circ', stop: 'fr-circ', 'framed-circle': 'fr-circ',
  fork: 'fork', join: 'fork',
  hourglass: 'hourglass', collate: 'hourglass',
  brace: 'brace', comment: 'brace', 'brace-l': 'brace', 'brace-r': 'brace-r', braces: 'braces',
  bolt: 'bolt', 'com-link': 'bolt', 'lightning-bolt': 'bolt',
  doc: 'doc', document: 'doc',
  delay: 'delay', 'half-rounded-rectangle': 'delay',
  'h-cyl': 'h-cyl', das: 'h-cyl', 'horizontal-cylinder': 'h-cyl',
  'lin-cyl': 'lin-cyl', disk: 'lin-cyl', 'lined-cylinder': 'lin-cyl',
  'curv-trap': 'curv-trap', 'curved-trapezoid': 'curv-trap', display: 'curv-trap',
  'div-rect': 'div-rect', 'div-proc': 'div-rect', 'divided-rectangle': 'div-rect', 'divided-process': 'div-rect',
  tri: 'tri', extract: 'tri', triangle: 'tri',
  'win-pane': 'win-pane', 'internal-storage': 'win-pane', 'window-pane': 'win-pane',
  'f-circ': 'f-circ', junction: 'f-circ', 'filled-circle': 'f-circ',
  'notch-pent': 'notch-pent', 'loop-limit': 'notch-pent', 'notched-pentagon': 'notch-pent',
  'flip-tri': 'flip-tri', 'manual-file': 'flip-tri', 'flipped-triangle': 'flip-tri',
  'sl-rect': 'sl-rect', 'manual-input': 'sl-rect', 'sloped-rectangle': 'sl-rect',
  docs: 'docs', documents: 'docs', 'st-doc': 'docs', 'stacked-document': 'docs',
  'st-rect': 'st-rect', procs: 'st-rect', processes: 'st-rect', 'stacked-rectangle': 'st-rect',
  'bow-rect': 'bow-rect', 'stored-data': 'bow-rect', 'bow-tie-rectangle': 'bow-rect',
  'cross-circ': 'cross-circ', summary: 'cross-circ', 'crossed-circle': 'cross-circ',
  'tag-doc': 'tag-doc', 'tagged-document': 'tag-doc',
  'tag-rect': 'tag-rect', 'tagged-rectangle': 'tag-rect', 'tag-proc': 'tag-rect', 'tagged-process': 'tag-rect',
  flag: 'flag', 'paper-tape': 'flag',
  'lin-doc': 'lin-doc', 'lined-document': 'lin-doc',
});

/**
 * Mermaid's shape names this tree draws no shape of its own for: a node
 * that asks for one is drawn a rectangle.
 */
const UNDRAWN_SHAPES = new Set(['state', 'choice', 'note', 'icon', 'anchor']);

/** One `key: value` entry of a node's metadata; the value may be quoted. */
const RE_METADATA_ENTRY = /\s*([\w-]+)\s*:\s*("[^"]*"|'[^']*'|[^,]*?)\s*(?:,|$)/y;

/**
 * Read a node's `@{ … }` metadata as Mermaid does: its `label`, and its
 * `shape` by Mermaid's name for it. A shape name Mermaid does not know (it
 * refuses the diagram) is `unknown`, for the reader to refuse; the rest of
 * the entries (`icon`, `img`, `pos`, …) are not kept.
 * @param {string} body the text between `@{` and `}`
 * @returns {{ label: string|null, shape: string|null, unknown: string|null }}
 */
function nodeMetadata(body) {
  let label = null;
  let shape = null;
  let unknown = null;
  RE_METADATA_ENTRY.lastIndex = 0;
  for (let m; RE_METADATA_ENTRY.lastIndex < body.length && (m = RE_METADATA_ENTRY.exec(body)) !== null;) {
    if (m[0] === '') break;
    // an empty label is none: the node shows its id
    if (m[1] === 'label') label = stripQuotes(m[2]) || label;
    else if (m[1] === 'shape') {
      const name = stripQuotes(m[2]);
      shape = METADATA_SHAPES[name] ?? (UNDRAWN_SHAPES.has(name) ? 'rect' : null);
      unknown = shape === null && name !== '' ? name : null;
    }
  }
  return { label, shape, unknown };
}

/**
 * Where a node's `@{ … }` metadata ends: after the `}` that closes it,
 * outside its quoted values; -1 when none does.
 * @param {string} s
 * @param {number} from the index after the `@{`
 * @returns {number}
 */
function metadataEnd(s, from) {
  for (let i = from; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x7d /* } */) return i + 1;
    if (c === 0x22 /* " */) {
      const close = s.indexOf('"', i + 1);
      if (close === -1) return -1;
      i = close;
    }
  }
  return -1;
}

/**
 * Match a shape opener at `pos` (longest first).
 * @returns {{ opener: string, contentStart: number, closers: [string, string][] } | null}
 */
function matchOpener(s, pos) {
  for (let i = 0; i < SHAPE_OPENERS.length; i++) {
    const [opener, closers] = SHAPE_OPENERS[i];
    if (s.startsWith(opener, pos)) {
      return { opener, contentStart: pos + opener.length, closers };
    }
  }
  return null;
}

/** The closer of a pipe-form edge label. */
const PIPE_CLOSER = /** @type {[string, string][]} */ ([['|', 'edge']]);


/**
 * Scan for the earliest closer sequence from `from`. A label that opens
 * with a `"` reads as Mermaid reads it: each `"…"` is one unit, running to
 * the next `"` wherever it stands (past brackets and links:
 * `A["x] --> B[y"]` is one node), and one no `"` closes ends nothing (null,
 * for the reader to refuse). Any other label is scanned as written: `'…'` is
 * no quoting to Mermaid (`A['a]b']` closes at the first `]`).
 * @param {string} s
 * @param {number} from
 * @param {[string, string][]} closers
 * @returns {{ at: number, end: number, shape: string } | null}
 */
function scanToCloser(s, from, closers) {
  let start = from;
  while (start < s.length && (s.charCodeAt(start) === 0x20 || s.charCodeAt(start) === 0x09)) start++;
  const quote = s[start];
  if (quote === '"') return closerAfterQuotes(s, start, closers);
  return firstCloser(s, from, closers);
}

/**
 * The earliest closer of a label that opens with the `"` at `at`, outside
 * every `"…"` unit of it; null when a `"` is never closed.
 * @param {string} s
 * @param {number} at
 * @param {[string, string][]} closers
 * @returns {{ at: number, end: number, shape: string } | null}
 */
function closerAfterQuotes(s, at, closers) {
  for (let i = at; i < s.length; i++) {
    if (s.charCodeAt(i) === 0x22 /* " */) {
      i = s.indexOf('"', i + 1);
      if (i === -1) return null;
      continue;
    }
    for (let c = 0; c < closers.length; c++) {
      const [seq, shape] = closers[c];
      if (s.startsWith(seq, i)) return { at: i, end: i + seq.length, shape };
    }
  }
  return null;
}

/**
 * The earliest closer sequence from `from`.
 * @param {string} s
 * @param {number} from
 * @param {[string, string][]} closers
 * @returns {{ at: number, end: number, shape: string } | null}
 */
function firstCloser(s, from, closers) {
  for (let i = from; i < s.length; i++) {
    for (let c = 0; c < closers.length; c++) {
      const [seq, shape] = closers[c];
      if (s.startsWith(seq, i)) return { at: i, end: i + seq.length, shape };
    }
  }
  return null;
}

/**
 * A link's label as it reads, from the label as written: its quotes
 * stripped, the empty `""` pairs Mermaid drops dropped, whether it holds
 * a `"` Mermaid refuses (`strayQuote`), and whether it holds nothing else,
 * which Mermaid refuses (`||`, `|""|`, `-- "" -->`; a blank between pipes
 * reads, the blanks of the inline form are its markers'), and whether, between
 * pipes, it holds a bracket outside its quoted unit, which Mermaid refuses
 * (`|x(y)|`; the inline form `-- x(y) -->` reads).
 * @param {string} written
 * @param {boolean} [piped] written between pipes, where a blank is text
 * @returns {{ label: string, stray: boolean, empty: boolean, bracket: boolean }}
 */
function edgeLabel(written, piped = false) {
  const text = written.trim();
  return { label: labelText(text), stray: strayQuote(text), empty: (piped ? written : text).replaceAll('""', '') === '',
    bracket: piped && RE_BRACKET.test(afterQuotedUnit(text)) };
}

/** A bracket of a shape (`(`, `)`, `[`, `]`, `{`, `}`), which Mermaid refuses in a pipe label or title that is not quoted. */
const RE_BRACKET = /[()[\]{}]/;

/** What Mermaid's lexer reads as no part of a subgraph id: a bracket, `<`, `>` or `|`. */
const RE_ID_BRACKET = /[()[\]{}<>|]/;

/**
 * Read a link operator, plain or labeled; `stray` tells a label holding a
 * `"` Mermaid refuses, `empty` one holding nothing, `bracket` one holding
 * a bracket it refuses, `run` the run in an inline label's text that ends
 * no link of its kind (`--` in `A -- a -- b --> B`) and `unclosed` an inline
 * label no link of its kind ends (`A -- a ==> B`, `A -- B`), for the chain
 * reader to refuse.
 * @returns {{ stroke: string, head: string, tail: string, length: number, label: string|null, stray: boolean, empty: boolean, bracket: boolean, run: string|null, unclosed: boolean, pos: number } | null}
 */
function readEdge(s, pos) {
  let label = null;
  RE_LINK_WHOLE.lastIndex = pos;
  RE_LINK_TEXT_OPEN.lastIndex = pos;
  const open = RE_LINK_WHOLE.test(s) ? null : RE_LINK_TEXT_OPEN.exec(s);
  if (open !== null) {
    // the text runs to the first link of the opening run's kind, as Mermaid
    // lexes it, a `"…"` string in it one unit (`A -- "a --> b" --> B` is one
    // edge; `'…'` is no quoting to Mermaid: `A -- 'a --> b' --> B` is a link
    // labelled `'a` to a node `b'`); a run that ends no such link is refused,
    // as Mermaid refuses it (`A -- a -- b --> B`), and so is text no such link
    // ends (`A -- a ==> B`)
    const text = RE_LINK_TEXT_OPEN.lastIndex;
    const inline = inlineText(s, text, open[2]);
    const none = { stroke: 'solid', head: 'none', tail: 'none', length: 1, label: null, stray: false, empty: false, bracket: false };
    if (inline === null) return { ...none, run: null, unclosed: true, pos: s.length };
    if (inline.run !== null) return { ...none, run: inline.run, unclosed: false, pos: text };
    // the inline form's text reads as the pipe form's: quotes stripped and
    // `<br>` a line break, as Mermaid reads both
    const info = classifyLink(open[1] ?? '', inline.body, inline.head);
    return { ...info, ...edgeLabel(s.slice(text, inline.at)), run: null, unclosed: false, pos: inline.end };
  }
  RE_EDGE_PLAIN.lastIndex = pos;
  const m = RE_EDGE_PLAIN.exec(s);
  if (m === null || m.index !== pos) return null;
  const info = classifyLink(m[1] ?? '', m[2], m[3]);
  let p = RE_EDGE_PLAIN.lastIndex;
  let stray = false;
  let empty = false;
  let bracket = false;
  // Optional |label|, blanks before it allowed: a quoted label is one unit,
  // as in a node's brackets, so `|"x|y"|` reads `x|y`
  const pipe = skipSpace(s, p);
  if (s.charCodeAt(pipe) === 0x7c /* | */) {
    const close = scanToCloser(s, pipe + 1, PIPE_CLOSER);
    if (close !== null) {
      ({ label, stray, empty, bracket } = edgeLabel(s.slice(pipe + 1, close.at), true));
      p = close.end;
    }
  }
  return { ...info, label, stray, empty, bracket, run: null, unclosed: false, pos: p };
}

/**
 * Mermaid's lexer for an inline label's text, by the run that opens it: the
 * link that ends the text (`--` text ends at `---`, `-->`, `--x`, `--o`, a
 * longer run too), and the one character the text may hold (a `-` not before
 * another, no `=` in `==` text, no `.` in `-.` text), and what a line must
 * hold to end such text or be refused in it (`run`). A mark before the
 * closing run (`x-->`) is its own, not the text's.
 * @type {Record<string, { close: RegExp, text: RegExp, run: RegExp, kind: string }>}
 */
const INLINE_TEXT = {
  __proto__: null,
  '--': { close: /\s*[xo<]?(-{2,}(?=[-xo>])-*)([xo>]?)\s*/y, text: /[^-]|-(?!-)/y, run: /--/, kind: '--' },
  '==': { close: /\s*[xo<]?(={2,}(?=[=xo>])=*)([xo>]?)\s*/y, text: /[^=]/y, run: /=/, kind: '==' },
  '-.': { close: /\s*[xo<]?(-?\.+-)([xo>]?)\s*/y, text: /[^.]/y, run: /\./, kind: '-.' },
};

/**
 * Where an inline label's text, read from `from` as Mermaid's lexer reads
 * it, ends: at the first link of its opening run's kind (a `"…"` string in
 * it is one unit), the link's body and head mark; or the run it holds that
 * ends no such link (`--` in `--` text, `=` in `==` text, `.` in `-.`
 * text), which Mermaid refuses. Null when no link of its kind ends it.
 * @param {string} s
 * @param {number} from where the text starts, after the opening run's blanks
 * @param {string} opening the opening run (`--`, `==`, `-.`)
 * @param {number} [start] where to scan from, past text an earlier scan read
 * @returns {{ at: number, body: string, head: string, end: number, run: null } | { run: string } | null}
 */
function inlineText(s, from, opening, start = from) {
  const lexer = INLINE_TEXT[opening];
  for (let i = start; i < s.length;) {
    if (s.charCodeAt(i) === 0x22 /* " */) {
      const partner = s.indexOf('"', i + 1);
      if (partner !== -1) { i = partner + 1; continue; }
    }
    lexer.close.lastIndex = i;
    const close = lexer.close.exec(s);
    if (close !== null && i > from) return { at: i, body: close[1], head: close[2], end: lexer.close.lastIndex, run: null };
    lexer.text.lastIndex = i;
    if (lexer.text.test(s)) { i++; continue; }
    return { run: opening === '--' ? '--' : s[i] };
  }
  return null;
}

/**
 * Classify a link body into stroke/head/tail/length.
 * @param {string} tailMark leading `<`/`o`/`x` or ''
 * @param {string} body run of `-`/`.`/`=`, or of `~` (an invisible link)
 * @param {string} headMark trailing `>`/`o`/`x` or ''
 */
function classifyLink(tailMark, body, headMark) {
  const stroke = body.charCodeAt(0) === 0x7e /* ~ */ ? 'invisible'
    : body.indexOf('=') !== -1 ? 'thick'
      : body.indexOf('.') !== -1 ? 'dotted' : 'solid';
  const head = headMark === '>' ? 'arrow' : headMark === 'o' ? 'circle'
    : headMark === 'x' ? 'cross' : 'none';
  const tail = tailMark === '<' ? 'arrow' : tailMark === 'o' ? 'circle'
    : tailMark === 'x' ? 'cross' : 'none';
  let length;
  if (stroke === 'invisible') length = body.length;
  else if (stroke === 'thick') length = countCharCode(body, 0x3d);
  else if (stroke === 'dotted') length = countCharCode(body, 0x2e);
  else length = countCharCode(body, 0x2d);
  if (length < 1) length = 1;
  return { stroke, head, tail, length };
}

/**
 * @param {string} s @param {number} pos @returns {number}
 */
function skipSpace(s, pos) {
  while (pos < s.length) {
    const c = s.charCodeAt(pos);
    if (c !== 0x20 && c !== 0x09) break;
    pos++;
  }
  return pos;
}

/**
 * Strip surrounding matching quotes (`"…"` or `'…'`) from a label, its
 * `<br>`s read as line breaks (`lineBreaks`).
 * @param {string} s @returns {string}
 */
export function stripQuotes(s) {
  let out = s;
  if (out.length >= 2) {
    const a = out.charCodeAt(0);
    const b = out.charCodeAt(out.length - 1);
    if ((a === 0x22 && b === 0x22) || (a === 0x27 && b === 0x27)) out = out.slice(1, -1);
  }
  return lineBreaks(out);
}

/**
 * A label's `<br>`s as line breaks. `<br/>` is Mermaid's line break inside a
 * label. Normalizing it to a real newline where a label is read is what lets
 * both the text measurement and the renderer treat it as one, instead of
 * printing the tag and sizing the box for a single long line.
 * @param {string} s @returns {string}
 */
function lineBreaks(s) {
  return RE_BR.test(s) ? s.replace(RE_BR, '\n') : s;
}

/** `<br>`, `<br/>`, `<br />` — the spellings Mermaid accepts. */
const RE_BR = /<br\s*\/?>/gi;
