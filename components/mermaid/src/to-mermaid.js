//@ts-check
/**
 * @file Canonical Mermaid printer: AST → text (MERMAID-FORMAT §5).
 * The reverse arrow of `parseMermaid`, mirroring
 * `@jarenjs/md`'s `to-md.js`: one specialized closure per diagram type,
 * a **round-trip fixed point** — `parseMermaid(toMermaid(doc))`
 * deep-equals `doc.ast` for the fully-modeled types (but for text holding a
 * character Mermaid reads nowhere it stands, which reads back spelled with
 * its entity code: a label's or tooltip's `"` as `#34;` (`labelSource`,
 * `inQuotes`), a `;` in sequence text or a class relation label as `#59;`
 * (`semicolonsCoded`), a `#` in sequence text as `#35;`
 * (`sequenceTextCoded`), a class generic's nesting as `#lt;`/`#gt;`; and for
 * a flowchart node or a state whose id Mermaid reads nowhere, which reads
 * back with an alias for its id and its name for its label:
 * `flowchartAliases`, `stateAliases`).
 *
 * The printer is *canonical*, not verbatim: it does not preserve source
 * whitespace or comments (the stored Markdown fence `value` gives
 * verbatim round-trip while a node is untransformed). Its job is
 * to re-emit an edited AST as editable Mermaid text.
 */

import { parseState, stateDeclaration } from './parser/state.js';
import { printClick, printNodeClick } from './parser/click.js';
import { RE_BACKTICK_KEYWORD, RE_GENERIC_KEYWORD, RE_INNER_KEYWORD, RE_KEYWORD_NAME, RE_STATEMENT_WORD } from './parser/class.js';
import { RE_ER_KEYWORD } from './parser/er.js';
import { RE_ID_BRACKET } from './parser/flowchart.js';
import { classNamespaces } from './class-namespaces.js';
import { stateAliases } from './state-names.js';
import { flowchartAliases } from './flowchart-names.js';
import { isMarkdownString, genericText } from './label-text.js';
import { FLOW_NAMED_SHAPES } from './ast.js';

//#region public ----------------------------------------------------

/** @type {Record<string, (ast: any) => string>} */
const PRINTERS = {
  flowchart: printFlowchart,
  sequence: printSequence,
  class: printClass,
  state: printState,
  er: printEr,
  gantt: printGantt,
  pie: printPie,
  block: printBlock,
  journey: printJourney,
  timeline: printTimeline,
  mindmap: printMindmap,
  gitGraph: printGitGraph,
};

/** @param {any} ast @returns {string} */
function printBlock(ast) {
  const lines = ['block-beta'];
  const visit = (node, indent) => {
    lines.push(indent + 'columns ' + node.columns);
    for (const child of node.children) {
      const label = child.label.replaceAll('"', '#34;').replaceAll('\n', '<br/>');
      lines.push(indent + (child.children === undefined ? '' : 'block:') + child.id + '["' + label + '"]');
      if (child.children !== undefined) {
        visit(child, indent + '  ');
        lines.push(indent + 'end');
      }
    }
  };
  visit(ast, '  ');
  return lines.join('\n') + '\n';
}

/**
 * Print a `DiagramDocument` (or a bare AST with a `diagram` field) to
 * canonical Mermaid text. Config re-emits as a `%%{init}%%` header when
 * present.
 * @param {any} docOrAst
 * @returns {string}
 */
export function toMermaid(docOrAst) {
  const doc = docOrAst && typeof docOrAst === 'object' && docOrAst.$mermaid !== undefined
    ? docOrAst
    : null;
  const diagram = doc ? doc.diagram : docOrAst?.diagram;
  const ast = doc ? doc.ast : docOrAst;
  const config = doc ? doc.config : undefined;
  const title = doc ? doc.meta?.title : undefined;

  let head = '';
  if (title != null && title !== '') {
    head += '---\ntitle: ' + title + '\n---\n';
  }
  if (config && typeof config === 'object' && Object.keys(config).length > 0) {
    head += '%%{init: ' + JSON.stringify(config) + '}%%\n';
  }

  const printer = PRINTERS[diagram];
  if (printer !== undefined) return head + printer(ast);
  // Secondary/raw diagram: keyword + preserved body lines.
  if (ast && Array.isArray(ast.lines)) {
    return head + ast.diagram + '\n' + ast.lines.join('\n') + '\n';
  }
  return head + String(diagram ?? '') + '\n';
}

//#endregion
//#region flowchart -------------------------------------------------

/**
 * What a node label needs its quotes for: delimiters, literal quotes and an
 * `@` (Mermaid refuses one in an unquoted label of any shape). A
 * slash or backslash at either end would join the shape's own brackets
 * (`[/x` opens a parallelogram), and outer whitespace is trimmed on the way
 * back in.
 */
const RE_NEEDS_QUOTE = /[[\](){}<>|"';@]|^[\s/\\]|[\s/\\]$/;

/**
 * What a pipe-form edge label needs its quotes for: a `|` (which ends it), a
 * `;` (quoted, so the label is one unit to a reader that splits statements
 * before it reads labels), a bracket or an `@` (Mermaid refuses either in an
 * unquoted label), and a quote or a space at either end (stripped or trimmed on the
 * way back in).
 */
const RE_EDGE_NEEDS_QUOTE = /[|;[\](){}@]|^[\s"']|[\s"']$/;

/**
 * What a subgraph title, which runs to its line's last `]`, needs its quotes
 * for: a bracket or an `@` (Mermaid refuses either in an unquoted title), a
 * `;` (as an
 * entity code ends with one, so a coded title prints as it did when it held
 * the quote), and a quote or a space at either end.
 */
const RE_TITLE_NEEDS_QUOTE = /[[\](){};@]|^[\s"']|[\s"']$/;


/**
 * A label as source text that reads back as the same label. A line break
 * prints as `<br/>` (printed raw it would end the statement), but in a
 * markdown string as itself, the quoted label running on to the next line. A label that
 * `needsQuote` matches, and a markdown string (unquoted, its backticks are
 * plain text), print in `"…"`; a quoted label is one unit, so its delimiters
 * are text.
 *
 * Mermaid reads a `"` in no label (it has no escape inside a quoted one, and
 * refuses one in an unquoted one; `'…'` is no quoting to it), so a label
 * holding a `"` prints in `"…"` with each `"` as its entity code `#34;`,
 * which renders as the quote and reads back as the code; so does a
 * backtick that opens a quoted label which is no markdown string, as `#96;`
 * (Mermaid refuses ``"`x;"``, and reads ``[`x]``). An empty label
 * prints as a blank, which reads back empty (Mermaid refuses `A[]`).
 * @param {string} label
 * @param {RegExp} needsQuote what the label needs its quotes for where it stands
 * @returns {string}
 */
function labelSource(label, needsQuote) {
  if (label === '') return ' ';
  // a markdown string breaks its lines as Mermaid writes it, at a newline
  // inside its quotes (one with a quote of its own prints `<br/>`)
  let text = isMarkdownString(label) && !/["']/.test(label) ? label : label.replace(/\n/g, '<br/>');
  const markdown = isMarkdownString(text);
  if (!text.includes('"') && !needsQuote.test(text) && !markdown) return text;
  // Mermaid refuses a quoted text that opens with a backtick it does not
  // close as a markdown string, so that backtick prints as its code `#96;`
  if (!markdown && text.startsWith('`')) text = '#96;' + text.slice(1);
  return '"' + text.replaceAll('"', '#34;') + '"';
}

/**
 * Text in `"…"`, where Mermaid has no escape: each `"` it holds written as
 * its entity code `#34;`, which renders as the quote and reads back as the
 * code.
 * @param {string} text
 * @returns {string}
 */
function inQuotes(text) {
  return `"${text.replaceAll('"', '#34;')}"`;
}

/**
 * Which subgraph each subgraph holds, by the member id that names it: the
 * nearest subgraph before it in the list with that id (the reader lists an
 * inner subgraph before the one around it) that no other subgraph holds
 * yet, then the nearest after it. A node of the same id stays declared on
 * its own line, so it reads back too.
 * @param {any} ast a flowchart tree
 * @returns {Map<object, Map<string, object>>}
 */
function nestedSubgraphs(ast) {
  /** @type {Map<object, Map<string, object>>} */
  const inner = new Map();
  const held = new Set();
  const list = ast.subgraphs;
  for (let at = 0; at < list.length; at++) {
    for (const id of list[at].nodes) {
      const pick = (/** @type {number} */ i) => i !== at && list[i].id === id && !held.has(list[i]) && !holds(inner, list[i], list[at]);
      let found = -1;
      for (let i = at - 1; i >= 0 && found === -1; i--) if (pick(i)) found = i;
      for (let i = at + 1; i < list.length && found === -1; i++) if (pick(i)) found = i;
      if (found === -1) continue;
      held.add(list[found]);
      let children = inner.get(list[at]);
      if (children === undefined) inner.set(list[at], children = new Map());
      children.set(id, list[found]);
    }
  }
  return inner;
}

/**
 * Whether `outer` holds `sg`, directly or through the subgraphs it holds.
 * @param {Map<object, Map<string, object>>} inner
 * @param {object} outer
 * @param {object} sg
 * @returns {boolean}
 */
function holds(inner, outer, sg) {
  const seen = new Set();
  const stack = [outer];
  while (stack.length > 0) {
    const at = /** @type {object} */ (stack.pop());
    if (at === sg) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const child of inner.get(at)?.values() ?? []) stack.push(child);
  }
  return false;
}

/**
 * @param {any} ast
 * @returns {string}
 */
function printFlowchart(ast) {
  const out = ['flowchart ' + (ast.direction || 'TB')];
  // a node id Mermaid cannot read prints by an alias, its name the label
  // (`flowchartAliases`)
  const aliases = flowchartAliases(ast);
  const idOf = (/** @type {string} */ id) => aliases.get(id) ?? id;

  // 1. Every node declared once, in AST order — this fixes node order
  //    on the round trip. Default nodes emit a bare id line.
  for (const node of ast.nodes) {
    out.push(nodeDecl(aliases.has(node.id) ? { ...node, id: idOf(node.id) } : node));
  }

  // 2. Subgraphs: reference members by bare id (membership only); a member
  //    that names another subgraph is that subgraph, written inside this one
  const inner = nestedSubgraphs(ast);
  const printSubgraph = (/** @type {any} */ sg, /** @type {string} */ indent) => {
    out.push(indent + (sg.label && sg.label !== ''
      ? `subgraph ${RE_ID_BRACKET.test(sg.id) ? `"${sg.id}"` : sg.id} [${labelSource(sg.label, RE_TITLE_NEEDS_QUOTE)}]`
      : `subgraph ${sg.id}`));
    if (sg.direction) out.push(indent + '  direction ' + sg.direction);
    for (const id of sg.nodes) {
      const child = inner.get(sg)?.get(id);
      if (child === undefined) out.push(indent + '  ' + idOf(id));
      else printSubgraph(child, indent + '  ');
    }
    out.push(indent + 'end');
  };
  const nested = new Set([...inner.values()].flatMap((children) => [...children.values()]));
  for (const sg of ast.subgraphs) if (!nested.has(sg)) printSubgraph(sg, '');

  // 3. Edges in AST order.
  for (const e of ast.edges) {
    const op = edgeOp(e);
    const label = e.label != null ? `|${labelSource(e.label, RE_EDGE_NEEDS_QUOTE)}|` : '';
    out.push(`${idOf(e.from)} ${op}${label} ${idOf(e.to)}`);
  }

  // 4. classDef / class / style, each in AST order.
  for (const cd of ast.classDefs) out.push(`classDef ${cd.name} ${cd.styles}`);
  for (const c of ast.classes) out.push(`class ${idOf(c.node)} ${c.name}`);
  for (const s of ast.styles) out.push(`style ${idOf(s.node)} ${s.styles}`);

  // 5. click statements in AST order; a tree written before they were read
  //    has no `clicks`
  for (const click of ast.clicks ?? []) {
    out.push(printNodeClick(aliases.size === 0 ? click : { ...click, ids: click.ids.map(idOf) }));
  }

  return out.join('\n') + '\n';
}

/**
 * @param {any} node
 * @returns {string}
 */
function nodeDecl(node) {
  if (node.shape === 'rect' && node.label === node.id) return node.id;
  if (!FLOW_NAMED_SHAPES.has(node.shape)) return node.id + wrapShape(node.shape, node.label);
  // a shape with no bracket form is named by its metadata, after the label
  // in brackets where the label is not the id (`A["x"]@{ shape: doc }`)
  return node.id + (node.label === node.id ? '' : wrapShape('rect', node.label)) + `@{ shape: ${node.shape} }`;
}

/**
 * Each bracket shape's opening and closing delimiters; a shape only metadata
 * names prints as metadata (`nodeDecl`), and any other as a rectangle.
 */
const SHAPE_DELIMITERS = /** @type {Record<string, [string, string]>} */ ({
  round: ['(', ')'],
  stadium: ['([', '])'],
  subroutine: ['[[', ']]'],
  cylinder: ['[(', ')]'],
  circle: ['((', '))'],
  doublecircle: ['(((', ')))'],
  diamond: ['{', '}'],
  hexagon: ['{{', '}}'],
  parallelogram: ['[/', '/]'],
  parallelogram_alt: ['[\\', '\\]'],
  trapezoid: ['[/', '\\]'],
  trapezoid_alt: ['[\\', '/]'],
  asymmetric: ['>', ']'],
});

/**
 * @param {string} shape
 * @param {string} label
 * @returns {string}
 */
function wrapShape(shape, label) {
  const [open, close] = Object.hasOwn(SHAPE_DELIMITERS, shape) ? SHAPE_DELIMITERS[shape] : ['[', ']'];
  return open + labelSource(label, RE_NEEDS_QUOTE) + close;
}

/**
 * Reconstruct the canonical link operator (the exact inverse of
 * `classifyLink` in the parser). A `-` or `=` run is two long before a head
 * mark and three long without one, as Mermaid reads a link (`--` and `==`
 * alone open an inline label).
 * @param {any} e
 * @returns {string}
 */
function edgeOp(e) {
  const tail = e.tail === 'arrow' ? '<' : e.tail === 'circle' ? 'o' : e.tail === 'cross' ? 'x' : '';
  const head = e.head === 'arrow' ? '>' : e.head === 'circle' ? 'o' : e.head === 'cross' ? 'x' : '';
  const n = Math.max(1, e.length | 0);
  const run = Math.max(head === '' ? 3 : 2, n);
  let mid;
  if (e.stroke === 'invisible') return '~'.repeat(Math.max(3, n));
  if (e.stroke === 'thick') mid = '='.repeat(run);
  else if (e.stroke === 'dotted') mid = '-' + '.'.repeat(n) + '-';
  else mid = '-'.repeat(run);
  return tail + mid + head;
}

//#endregion
//#region sequence --------------------------------------------------

/**
 * @param {any} ast
 * @returns {string}
 */
function printSequence(ast) {
  const out = ['sequenceDiagram'];
  if (ast.autonumber) out.push('autonumber');
  for (const p of ast.participants) {
    const decl = p.kind === 'actor' ? 'actor' : 'participant';
    const type = p.type == null ? '' : `@{ "type": "${p.type}" }`;
    out.push(p.label === p.id ? `${decl} ${p.id}${type}` : `${decl} ${p.id}${type} as ${sequenceTextCoded(p.label)}`);
  }
  printSeqStatements(ast.statements, out, 0);
  return out.join('\n') + '\n';
}

/**
 * @param {any[]} statements
 * @param {string[]} out
 * @param {number} depth
 */
function printSeqStatements(statements, out, depth) {
  const pad = '  '.repeat(depth);
  for (const stmt of statements) {
    if (stmt.kind === 'message') {
      const arrow = arrowToken(stmt.line, stmt.head);
      const act = stmt.activation === 'activate' ? '+' : stmt.activation === 'deactivate' ? '-' : '';
      const fromMark = stmt.central === 'from' || stmt.central === 'both' ? '()' : '';
      const toMark = stmt.central === 'to' || stmt.central === 'both' ? '()' : '';
      out.push(`${pad}${stmt.from}${fromMark}${arrow}${act}${toMark}${stmt.to}: ${sequenceTextCoded(stmt.text)}`);
    }
    else if (stmt.kind === 'note') {
      out.push(`${pad}note ${stmt.placement} ${stmt.actors.join(',')}: ${sequenceTextCoded(stmt.text)}`);
    }
    else if (stmt.kind === 'activate' || stmt.kind === 'deactivate') {
      out.push(`${pad}${stmt.kind} ${stmt.actor}`);
    }
    else if (stmt.kind === 'block') {
      const branchWord = stmt.blockType === 'par' ? 'and'
        : stmt.blockType === 'critical' ? 'option' : 'else';
      const b0 = stmt.branches[0];
      out.push(`${pad}${stmt.blockType}${b0.label ? ' ' + sequenceTextCoded(b0.label) : ''}`);
      printSeqStatements(b0.statements, out, depth + 1);
      for (let i = 1; i < stmt.branches.length; i++) {
        const b = stmt.branches[i];
        out.push(`${pad}${branchWord}${b.label ? ' ' + sequenceTextCoded(b.label) : ''}`);
        printSeqStatements(b.statements, out, depth + 1);
      }
      out.push(`${pad}end`);
    }
  }
}

/**
 * Text whose every `;` prints as `#59;`, which the drawing decodes, an
 * entity code it holds kept: Mermaid refuses a `;` in a sequence message,
 * note, block label or participant alias and in a class relation label or
 * `Name : member` line, and ends a state's transition label or description
 * at one.
 * @param {string} text
 * @returns {string}
 */
function semicolonsCoded(text) {
  return text.replace(/(#[A-Za-z0-9]+;)|;/g, (m, code) => code ?? '#59;');
}

/**
 * A sequence message's, note's, block label's or participant alias's text:
 * every `;` prints as `#59;` and every `#` outside an entity code as `#35;`,
 * which the drawing decodes, since Mermaid ends the statement at a `;` and
 * reads a comment from such a `#` (MERMAID-FORMAT §4.2).
 * @param {string} text
 * @returns {string}
 */
function sequenceTextCoded(text) {
  return text.replace(/(#[A-Za-z0-9]+;)|[;#]/g, (m, code) => code ?? (m === ';' ? '#59;' : '#35;'));
}

/** Each half-arrow head's marks, written after the line or (`-reverse`) before it. */
const HALF_HEAD_MARKS = /** @type {Record<string, string>} */ ({
  __proto__: null,
  'half-top': '|\\', 'half-bottom': '|/', 'stick-top': '\\\\', 'stick-bottom': '//',
  'half-top-reverse': '/|', 'half-bottom-reverse': '\\|', 'stick-top-reverse': '//', 'stick-bottom-reverse': '\\\\',
});

/**
 * The exact inverse of `classifyArrow`.
 * @param {'solid'|'dotted'} line
 * @param {import('./ast.js').SeqHead} head
 * @returns {string}
 */
function arrowToken(line, head) {
  const dash = line === 'dotted' ? '--' : '-';
  if (head === 'both') return `<<${dash}>>`;
  const marks = HALF_HEAD_MARKS[head];
  if (marks !== undefined) return head.endsWith('-reverse') ? marks + dash : dash + marks;
  const tip = head === 'arrow' ? '>>' : head === 'cross' ? 'x' : head === 'point' ? ')' : '>';
  return dash + tip;
}

//#endregion
//#region class / state / er / gantt / pie (best effort) ------------

/**
 * Can this class member not stand on a line of a `{ … }` body?
 * @param {{ visibility: string|null, text: string }} member
 * @returns {boolean}
 */
function isUnbracedMember(member) {
  return member.text.includes('}') || (member.visibility === null && member.text.startsWith('%%'));
}

/** A class name only words spell, which is written bare (a `#` of an entity code reads only in backticks). */
const RE_BARE_CLASS = /^[^\s"`:;<>*|()\-[\]{}~#]+$/;

/** A generic written bare after a bare name: words and entity codes (`#lt;`), its nesting written as codes. */
const RE_BARE_GENERIC = /^[^\s"`:;<>*|()\-[\]{}]+$/;

/**
 * A class name as it is written between backticks: each `~` as `#126;`
 * (Mermaid splits a backtick name at its `~`s) and a first character
 * Mermaid's lexer reads as syntax there (`note`, `<<`, a `"`) as its entity
 * code, both of which the drawing decodes.
 * @param {string} name
 * @returns {string}
 */
function backtickClassName(name) {
  const text = name.replaceAll('~', '#126;');
  const lead = RE_BACKTICK_KEYWORD.exec(text);
  if (lead === null) return text;
  // `<<` and `>>` are two characters of syntax, a keyword is one word
  const coded = lead[0] === '<<' || lead[0] === '>>' ? 2 : 1;
  return [...text.slice(0, coded)].map((c) => `#${c.codePointAt(0)};`).join('') + text.slice(coded);
}

/** An entity code, which Mermaid reads before it reads a line. */
const RE_ENTITY_CODE = /#\w+;/g;

/**
 * The lines that open and close a namespace's block: one block of its whole
 * path, or one in another where a name above it has a label of its own.
 * @param {string} id
 * @param {Map<string, string>} spaces each namespace's label
 * @param {(name: string) => string} spelled a name as a class statement writes it
 * @returns {{ open: string[], close: string[] }}
 */
function namespaceLines(id, spaces, spelled) {
  const names = id.split('.');
  /** @type {string[]} */
  const open = [];
  let from = 0;
  names.forEach((last, i) => {
    const label = spaces.get(names.slice(0, i + 1).join('.')) ?? last;
    if (label === last && i < names.length - 1) return;
    const path = names.slice(from, i + 1).join('.');
    open.push(`namespace ${spelled(path)}${label === last ? '' : `[${inQuotes(label)}]`} {`);
    from = i + 1;
  });
  return { open, close: open.map(() => '}') };
}

/**
 * @param {any} ast
 * @returns {string}
 */
function printClass(ast) {
  const out = ['classDiagram', ...directionLine(ast)];
  // a name only words may spell is written bare; any other in backticks
  const bare = (/** @type {string} */ n) => RE_BARE_CLASS.test(n) && !RE_KEYWORD_NAME.test(n) && !RE_INNER_KEYWORD.test(n);
  const name = (/** @type {string} */ n) => (bare(n) ? n : `\`${backtickClassName(n)}\``);
  // a relation or a member line reads a statement's word as that statement,
  // where a class statement reads it as a name (`class style`, `` `style` --> B ``)
  const named = (/** @type {string} */ n) => (RE_STATEMENT_WORD.test(n) && bare(n) ? `\`${n}\`` : name(n));
  // a class stands in its namespace's block, its lines alone there: one
  // after another of the same namespace share a block, so each keeps its place
  const spaces = classNamespaces(ast);
  /** @type {string | null} */
  let space = null;
  const enter = (/** @type {string | null | undefined} */ wanted) => {
    const next = wanted == null || wanted === '' ? null : wanted;
    if (next === space) return;
    if (space !== null) out.push(...namespaceLines(space, spaces, name).close);
    if (next !== null) out.push(...namespaceLines(next, spaces, name).open);
    space = next;
  };
  for (const cls of ast.classes) {
    enter(cls.namespace);
    // a generic follows its name, both inside the backticks of a quoted
    // one; a generic it nests is written with `#lt;`/`#gt;`, which no reader
    // splits the name at and both draw nested (Mermaid reads
    // `Grid~List~int~~` as no class, and `` `Grid~List~int~~` `` as `Grid` of
    // `List`)
    const generic = cls.generic == null ? null : genericText(cls.generic, '#lt;', '#gt;');
    const written = generic === null ? name(cls.name)
      : bare(cls.name) && RE_BARE_GENERIC.test(generic.replace(RE_ENTITY_CODE, '')) && !RE_GENERIC_KEYWORD.test(generic)
        ? `${cls.name}~${generic}~`
        : `\`${backtickClassName(cls.name)}~${generic}~\``;
    const head = `class ${written}${cls.label !== cls.name ? `[${inQuotes(cls.label)}]` : ''}`;
    // an annotation is a body line, which takes any text but the `}` that
    // ends the body (written as its code)
    const annotations = (cls.annotations ?? []).map((/** @type {string} */ a) => `  <<${a.replaceAll('}', '#125;')}>>`);
    if (cls.members.length === 0 && annotations.length === 0) {
      out.push(head);
    }
    else if (cls.members.some(isUnbracedMember)) {
      // a body ends at its first `}` and drops comment-looking lines, so
      // such a member can only be written as a `Name : member` line
      out.push(...(annotations.length === 0 ? [head] : [`${head} {`, ...annotations, '}']));
      enter(null);
      // and a `;` or `:` there is refused, so each prints as its code
      for (const m of cls.members) out.push(`${named(cls.name)} : ${semicolonsCoded(`${m.visibility ?? ''}${m.text}`).replaceAll(':', '#58;')}`);
    }
    else {
      out.push(`${head} {`, ...annotations);
      for (const m of cls.members) out.push(`  ${m.visibility ?? ''}${m.text}`);
      out.push('}');
    }
  }
  for (const note of ast.notes ?? []) {
    if (note.text === '') continue;
    enter(note.namespace);
    out.push(`note ${note.for == null ? '' : `for ${named(note.for)} `}${inQuotes(note.text)}`);
  }
  enter(null);
  for (const r of ast.relations) {
    const fromCard = r.fromCardinality === undefined ? '' : ` ${inQuotes(r.fromCardinality)}`;
    const toCard = r.toCardinality === undefined ? '' : `${inQuotes(r.toCardinality)} `;
    // a label's `:` prints as its code, as Mermaid reads none in a label
    out.push(`${named(r.from)}${fromCard} ${r.type} ${toCard}${named(r.to)}${r.label ? ' : ' + semicolonsCoded(r.label).replaceAll(':', '#58;') : ''}`);
  }
  for (const click of ast.clicks ?? []) out.push(printNodeClick(click));
  return out.join('\n') + '\n';
}

/**
 * Print a state diagram. The states keep the order the AST lists them in
 * (layout reads it); when the plain spelling would introduce them in
 * another order — a labelled state used before its label line, a child
 * listed before its parent — every state is declared up front instead.
 * @param {any} ast
 * @returns {string}
 */
function printState(ast) {
  // a state whose id Mermaid's state lexer cannot read is written by an
  // alias, its name the alias line's label; the read-back check compares
  // the states as they print, through those aliases
  const aliases = stateAliases(ast);
  const printed = aliases.size === 0 ? ast : aliasedStates(ast, aliases);
  const text = printStateLines(printed, false, aliases);
  if (sameStates(text, printed)) return text;
  const declared = printStateLines(printed, true, aliases);
  return sameStates(declared, printed) ? declared : text;
}

/**
 * The tree as it prints: each aliased id replaced by its alias, an aliased
 * state labelled with its own label or, where it has none, its id.
 * @param {any} ast
 * @param {Map<string, string>} aliases
 * @returns {any}
 */
function aliasedStates(ast, aliases) {
  const as = (/** @type {any} */ id) => (id == null ? id : aliases.get(id) ?? id);
  return {
    ...ast,
    states: ast.states.map((/** @type {any} */ st) => {
      const out = { ...st, id: as(st.id), label: st.label == null || st.label === '' ? st.id : st.label };
      if (st.parent != null) out.parent = as(st.parent);
      return out;
    }),
    transitions: ast.transitions.map((/** @type {any} */ t) => ({ ...t, from: as(t.from), to: as(t.to), parent: as(t.parent) })),
    ...(ast.notes === undefined ? {} : { notes: ast.notes.map((/** @type {any} */ note) => ({ ...note, for: as(note.for) })) }),
  };
}

/**
 * An aliased state's line, `state "label" as alias`: its label's `"` written
 * as `#quot;` and a line break as `<br/>`, which the quoted form cannot hold.
 * @param {{ id: string, label: string }} st
 * @returns {string}
 */
function stateAliasLine(st) {
  return `state "${st.label.replaceAll('"', '#quot;').replaceAll('\n', '<br/>')}" as ${st.id}`;
}

/**
 * Does this printed diagram introduce the AST's states in the AST's order?
 * @param {string} text
 * @param {any} ast
 * @returns {boolean}
 */
function sameStates(text, ast) {
  const read = /** @type {any} */ (parseState(text.split('\n').slice(1)));
  return read.states.length === ast.states.length
    && read.states.every((/** @type {any} */ s, /** @type {number} */ i) => s.id === ast.states[i].id);
}

/**
 * A labelled state's line: `X : label`, or `state "label" as X` for a label
 * holding a `;`, which would end the `:` form's label there (its `;` as
 * `#59;` where the quoted form cannot hold the label).
 * @param {{ id: string, label: string }} s
 * @returns {string}
 */
function stateLabelLine(s) {
  return s.label.includes(';') && !/["\n]/.test(s.label) ? `state "${s.label}" as ${s.id}`
    : `${s.id} : ${semicolonsCoded(s.label)}`;
}

/**
 * A note's lines: one, its every `;` as `#59;`, or a block where its text has
 * lines, a line of them that ends the block or reads as a comment coded.
 * @param {{ text: string, for: string, side: string }} note
 * @returns {string[]}
 */
function noteLines(note) {
  const head = `note ${note.side} of ${note.for}`;
  if (!note.text.includes('\n')) return [`${head} : ${semicolonsCoded(note.text)}`];
  return [head, ...note.text.split('\n').map((line) => line.replace(/^e(?=nd note\b)/i, (e) => `#${e.charCodeAt(0)};`).replace(/^%(?=%)/, '#37;')), 'end note'];
}

/**
 * One transition's line: its label's every `;` as `#59;`, since Mermaid
 * ends a label at a `;` and reads what follows as states.
 * @param {any} t
 * @returns {string}
 */
function transitionLine(t) {
  return t.label ? `${t.from} --> ${t.to} : ${semicolonsCoded(t.label)}` : `${t.from} --> ${t.to}`;
}

/** The line that says which way a class, ER or state drawing runs, if its tree says. @param {any} ast */
const directionLine = (ast) => (ast.direction == null ? [] : [`direction ${ast.direction}`]);

/**
 * @param {any} ast
 * @param {boolean} declareAll declare every state at the top level first
 * @param {Map<string, string>} aliases the alias each state id Mermaid cannot read prints as, by that id
 * @returns {string}
 */
function printStateLines(ast, declareAll, aliases) {
  const out = ['stateDiagram-v2', ...directionLine(ast)];
  const nested = ast.states.some((s) => s.parent != null) || ast.transitions.some((t) => t.parent != null);
  const aliased = new Set(aliases.values());
  // the notes come last: one naming no state before it would declare it
  const ids = new Set(ast.states.map((/** @type {any} */ s) => s.id));
  const notes = (ast.notes ?? []).filter((/** @type {any} */ note) => note.text !== '' && ids.has(note.for)).flatMap(noteLines);
  // an aliased state is declared by its alias line before its first use
  const labelLine = (/** @type {any} */ s) => (aliased.has(s.id) ? stateAliasLine(s) : stateLabelLine(s));
  if (declareAll) {
    for (const s of ast.states) out.push(s.label !== s.id || aliased.has(s.id) ? labelLine(s) : stateDeclaration(s.id));
  }
  if (nested) {
    const states = new Map(ast.states.map((s) => [s.id, s]));
    let opened = [];
    const scope = (parent) => {
      const target = [];
      for (let id = parent; id != null; id = states.get(id)?.parent) {
        if (target.includes(id)) throw new TypeError('cyclic state-diagram parent');
        target.unshift(id);
      }
      let shared = 0;
      while (shared < opened.length && opened[shared] === target[shared]) shared++;
      for (let i = opened.length; i > shared; i--) out.push('  '.repeat(i - 1) + '}');
      for (let i = shared; i < target.length; i++) out.push('  '.repeat(i) + `state ${target[i]} {`);
      opened = target;
    };
    // Declare every id first, then retain transition document order even
    // when that requires reopening a compound scope. Priority survives print.
    for (const s of ast.states) {
      // a state declared up front is moved under its parent by naming it there
      if (declareAll && s.parent == null) continue;
      scope(s.parent);
      out.push('  '.repeat(opened.length)
        + (aliased.has(s.id) && !declareAll ? labelLine(s)
          : declareAll || s.label === s.id ? stateDeclaration(s.id) : stateLabelLine(s)));
    }
    for (const t of ast.transitions) {
      scope(t.parent);
      out.push('  '.repeat(opened.length) + transitionLine(t));
    }
    scope(null);
    out.push(...notes);
    return out.join('\n') + '\n';
  }
  if (!declareAll) {
    // an id-only state no transition mentions must still be DECLARED, or
    // the canonical round trip silently drops it (its name on a line of
    // its own, which Mermaid reads too, or `state x` where that would not
    // read back)
    const mentioned = new Set();
    for (const t of ast.transitions) {
      mentioned.add(t.from);
      mentioned.add(t.to);
    }
    for (const s of ast.states) {
      if (s.label !== s.id || aliased.has(s.id)) out.push(labelLine(s));
      else if (!mentioned.has(s.id)) out.push(stateDeclaration(s.id));
    }
  }
  for (const t of ast.transitions) {
    out.push(transitionLine(t));
  }
  out.push(...notes);
  return out.join('\n') + '\n';
}

/** A label of Mermaid's word characters (letters, digits, `_`, `-`, `*`, `.`, any non-ASCII one). */
const RE_ER_BARE_LABEL = /^[\w*.\u0080-\uffff-]+$/;

/**
 * A word Mermaid reads as one name or label only quoted: it opens with a
 * keyword of its lexer (`one`, `to`, `class`, `u-`, `--`; `RE_ER_KEYWORD`)
 * or a digit (`2nd` reads as `2`, then `nd`).
 * @param {string} word
 * @returns {boolean}
 */
function erKeywordOrNumber(word) {
  return RE_ER_KEYWORD.test(word) || /^[0-9]/.test(word);
}

/**
 * A relationship label as Mermaid reads it: one word (`RE_ER_BARE_LABEL`,
 * opening with no keyword or digit) as it stands, anything else (more than
 * one word, a quote, nothing at all) in quotes (`inQuotes`), as Mermaid
 * reads only one word or one quoted string as the label, so a coded label
 * prints as it did when it held the quote.
 * @param {string} label
 * @returns {string}
 */
function erLabel(label) {
  return RE_ER_BARE_LABEL.test(label) && !erKeywordOrNumber(label) ? label : inQuotes(label);
}

/**
 * @param {any} ast
 * @returns {string}
 */
function printEr(ast) {
  const out = ['erDiagram', ...directionLine(ast)];
  // a name with a space must be quoted to read back as one name, and one
  // with a quote is quoted with the quote as its code (a `;` quoted too, so
  // a coded name prints as it did when it held the quote); so is one Mermaid
  // reads only quoted: holding a bracket, a `,` or a `:`, or opening with a
  // keyword or a digit (`"one"`, `"a(b)"`, `"2nd"`), and an alias holding a
  // bracket
  const name = (/** @type {string} */ n) => (/[\s";:,()[\]{}]/.test(n) || erKeywordOrNumber(n) ? inQuotes(n) : n);
  for (const e of ast.entities) {
    const head = name(e.name) + (e.alias === undefined ? '' : /^[^\s"[\];(){}]+$/.test(e.alias) ? `[${e.alias}]` : `[${inQuotes(e.alias)}]`);
    if (e.attributes.length === 0) { out.push(head); continue; }
    out.push(`${head} {`);
    for (const a of e.attributes) {
      out.push(`  ${a.type} ${a.name}${a.keys.length ? ' ' + a.keys.join(', ') : ''}${a.comment === undefined ? '' : ` ${inQuotes(a.comment)}`}`);
    }
    out.push('}');
  }
  for (const r of ast.relationships) {
    out.push(`${name(r.left)} ${r.leftCard}${r.identifying ? '--' : '..'}${r.rightCard} ${name(r.right)} : ${erLabel(r.label)}`);
  }
  return out.join('\n') + '\n';
}

/**
 * @param {any} ast
 * @returns {string}
 */
function printGantt(ast) {
  const out = ['gantt'];
  for (const key of Object.keys(ast.meta)) out.push(`${key} ${ast.meta[key]}`.trim());
  for (const section of ast.sections) {
    if (section.name) out.push(`section ${section.name}`);
    for (const t of section.tasks) out.push(`${t.name} : ${t.info}`);
  }
  // a tree written before `click` existed has no `clicks`
  for (const click of ast.clicks ?? []) out.push(printClick(click));
  return out.join('\n') + '\n';
}

/** What opens a line as a comment or a keyword. */
const RE_LINE_LEAD = /^(?:%|(?:title|section)(?=\s)|accTitle(?=\s*:)|accDescr(?=\s*[:{]))/i;

/**
 * A text as one line of a timeline or a journey holds it: a line break as
 * `<br>`, each character that would end it as its code.
 * @param {string} text
 * @param {RegExp} ends what ends it there, an entity code aside
 * @returns {string}
 */
function lineTextCoded(text, ends) {
  return text.replaceAll('\n', '<br>').replace(ends, (c) => (c.length > 1 ? c : `#${c.charCodeAt(0)};`));
}

/** What opens a section or a period, a keyword or a comment there coded. @param {string} text */
const leadCoded = (text) => (RE_LINE_LEAD.test(text) ? `#${text.charCodeAt(0)};${text.slice(1)}` : text);

/**
 * @param {any} ast
 * @returns {string}
 */
function printJourney(ast) {
  const out = ['journey'];
  const text = (/** @type {string} */ words) => lineTextCoded(words, /#\w+;|[#:;]/g);
  if (ast.title != null) out.push(`title ${lineTextCoded(ast.title, /#\w+;|[#;]/g)}`);
  for (const section of ast.sections) {
    if (section.name !== null) out.push(`section ${text(section.name)}`);
    for (const task of section.tasks) {
      // who takes part is read up to a `,`, and a score that is none as `?`
      const actors = task.actors.map((/** @type {string} */ actor) => lineTextCoded(actor, /#\w+;|[#:;,]/g)).join(', ');
      out.push(`${leadCoded(text(task.text))}: ${task.score ?? '?'}${actors === '' ? '' : `: ${actors}`}`);
    }
  }
  return out.join('\n') + '\n';
}

/** A mindmap node's brackets, by its shape. @type {Record<string, [string, string]>} */
const MINDMAP_BRACKETS = {
  __proto__: /** @type {any} */ (null),
  rect: ['[', ']'], round: ['(', ')'], circle: ['((', '))'], cloud: [')', '('], bang: ['))', '(('], hexagon: ['{{', '}}'], default: ['(-', '-)'],
};

/** What opens a mindmap line as another statement than a node. */
const RE_MINDMAP_LEAD = /^(?:mindmap\b|::|%%|-\)|\(-)/i;

/**
 * A mindmap's nodes, one a line, each indented two blanks past its parent.
 * @param {any} ast
 * @returns {string}
 */
function printMindmap(ast) {
  const out = ['mindmap'];
  /** @type {number[]} */
  const depths = [];
  ast.nodes.forEach((/** @type {any} */ node, /** @type {number} */ i) => {
    depths[i] = node.parent === null ? 1 : depths[node.parent] + 1;
    const indent = '  '.repeat(depths[i]);
    // a name or a text with no brackets ends at a bracket, and a line break is `<br>`
    const bare = (/** @type {string} */ text) => {
      const coded = text.replaceAll('\n', '<br>').replace(/[()[\]{}]/g, (c) => `#${c.charCodeAt(0)};`);
      return coded === '' ? '#32;' : RE_MINDMAP_LEAD.test(coded) ? `#${coded.charCodeAt(0)};${coded.slice(1)}` : coded;
    };
    let line;
    if (node.shape === 'default' && node.name === undefined) line = bare(node.label);
    else {
      const [open, close] = MINDMAP_BRACKETS[node.shape] ?? MINDMAP_BRACKETS.rect;
      const { label } = node;
      // a text in brackets is quoted where it holds one, opens with a quote
      // or with a mark its bracket would take, or is none
      const plain = label !== '' && !/[()\]}]|^["`-]/.test(label) && node.shape !== 'default';
      const text = plain ? label : isMarkdownString(label)
        ? `"\`${label.slice(1, -1).replaceAll('"', '#34;').replaceAll('`', '#96;')}\`"`
        : `"${(label === '' ? ' ' : label).replaceAll('"', '#34;').replace(/^`/, '#96;')}"`;
      line = `${node.name === undefined ? '' : bare(node.name)}${open}${text}${close}`;
    }
    out.push(indent + line);
    if (node.icon !== undefined) out.push(`${indent}::icon(${node.icon})`);
    if (node.class !== undefined) out.push(`${indent}:::${node.class}`);
  });
  return out.join('\n') + '\n';
}

/**
 * @param {any} ast
 * @returns {string}
 */
function printTimeline(ast) {
  const out = [ast.direction === 'TD' ? 'timeline TD' : 'timeline'];
  if (ast.title != null) out.push(`title ${ast.title.replaceAll('\n', '<br>')}`);
  for (const section of ast.sections) {
    if (section.name !== null) out.push(`section ${lineTextCoded(section.name, /#\w+;|:/g)}`);
    for (const period of section.periods) {
      // an event's `:` ends it before a blank, or at its end
      out.push([leadCoded(lineTextCoded(period.text, /#\w+;|[#:]/g)),
        ...period.events.map((/** @type {string} */ event) => lineTextCoded(event, /#\w+;|:(?=\s|$)/g))].join(' : '));
    }
  }
  return out.join('\n') + '\n';
}

/**
 * @param {any} ast
 * @returns {string}
 */
function printPie(ast) {
  const out = ['pie' + (ast.showData ? ' showData' : '')];
  if (ast.title) out.push('title ' + ast.title);
  for (const s of ast.slices) {
    // the reader decodes a slice's entity codes, so a `#` that would open one
    // is written as its code `#35;`
    const label = s.label.replace(/\n/g, '<br/>').replace(RE_CODE_HASH, '#35;');
    // a label holding a `"` (and no `'`) is written in `'…'`, which Mermaid
    // reads; one holding both kinds in `"…"`, each `"` as its code `#34;`
    // (Mermaid has no escape inside the quotes)
    const quoted = label.includes('"') && !label.includes("'") ? `'${label}'` : inQuotes(label);
    out.push(`${quoted} : ${plainDecimal(s.value)}`);
  }
  return out.join('\n') + '\n';
}

/** A `#` that opens an entity code (`#34;`, `#quot;`). */
const RE_CODE_HASH = /#(?=\w+;)/g;

/**
 * A number as the plain decimal a pie row reads (`1e-7` is not one).
 * @param {number} value
 * @returns {string}
 */
function plainDecimal(value) {
  if (value < 0) return '-' + plainDecimal(-value);
  const text = String(value);
  const at = text.indexOf('e');
  if (at === -1) return text;
  const [whole, fraction = ''] = text.slice(0, at).split('.');
  const digits = whole + fraction;
  const point = whole.length + Number(text.slice(at + 1));
  if (point <= 0) return '0.' + '0'.repeat(-point) + digits;
  return point >= digits.length
    ? digits + '0'.repeat(point - digits.length)
    : digits.slice(0, point) + '.' + digits.slice(point);
}

//#endregion

/** One statement a line. Quoting also preserves a branch named like a keyword.
 * @param {any} ast @returns {string} */
function printGitGraph(ast) {
  const out = ['gitGraph ' + ast.direction + ':'];
  if (ast.title !== null) out.push('  title ' + ast.title);
  /** @param {string} text */
  const quote = (text) => '"' + text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t') + '"';
  for (const statement of ast.statements) {
    const words = [statement.kind];
    if (statement.name != null) words.push(quote(statement.name));
    if (statement.order != null) words.push('order: ' + statement.order);
    if (statement.id != null) words.push('id: ' + quote(statement.id));
    if (statement.parent != null) words.push('parent: ' + quote(statement.parent));
    if (statement.message != null) words.push('msg: ' + quote(statement.message));
    if (statement.type != null) words.push('type: ' + statement.type);
    for (const tag of statement.tags ?? []) words.push('tag: ' + quote(tag));
    out.push('  ' + words.join(' '));
  }
  return out.join('\n') + '\n';
}
