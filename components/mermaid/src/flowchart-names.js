//@ts-check
/**
 * @file Flowchart node names and the aliases a flowchart's text spells them
 * by. A node id holding what no id Mermaid's lexer reads holds (a blank, a
 * `;`, an `@`, a bracket, a link run such as `-->`, a keyword where a token
 * ends, a character that is no letter or digit past ASCII) cannot be written
 * by its name: `toMermaid` prints it as `a_b["a b"]` and uses the alias
 * `a_b` everywhere else (`flowchartAliases`). Read back, that node's id is
 * the alias and its label the name; `flowchartNames` gives the name back
 * where the id is an alias the label prints by, so a drawing names the node
 * as its source did (`namedFlowchart`), and
 * `stylesheets/flowchart-to-dag.jslt.json` applies the same rule (a test
 * holds them equal).
 */

import { parseFlowchart } from './parser/flowchart.js';

/** An id Mermaid reads as itself in every place the printer writes one. */
const RE_PLAIN_ID = /^[A-Za-z0-9_]+$/;

/** A word that opens a statement or ends a token in Mermaid's lexer. */
const RE_KEYWORD_WORD = /end|style|link|interpolate|class|graph|flowchart|subgraph|click|call|href|direction|default|_self|_blank|_parent|_top/i;

/**
 * A first token Mermaid's lexer reads as a keyword where the reader reads an
 * id: `href`, `call`, `end`, … before no letter, digit or `_` (`end:t`,
 * `end-t`; `endx` and `end_` are ids).
 */
const RE_FIRST_KEYWORD = /^(?:href|call|interpolate|end|_self|_blank|_parent|_top|style|linkStyle|classDef|class|click|graph|flowchart|subgraph)(?!\w)/;

/** A character past ASCII that is no letter, mark or digit (`→`, `×`). */
const RE_NON_WORD_WIDE = /[^\p{L}\p{M}\p{N}\p{ASCII}]/u;

/**
 * A name Mermaid reads as an id however it stands: words of letters, decimal
 * digits and `_`, each joined to the next by one `-`, `.`, `:` or `/`
 * (`run-a`, `t:a`, `a.b`), with no keyword in it (`RE_KEYWORD_WORD`). The
 * printer never aliases one (a test holds every such name read as an id), so
 * no id is an alias of one: `run_a[run-a]` is the node `run_a`.
 */
const RE_PLAIN_NAME = /^[\p{L}\p{Nd}_]+(?:[-.:/][\p{L}\p{Nd}_]+)*$/u;

/** The numbering `flowchartAliases` adds where an alias is taken: `_2`, `_3`, …. */
const RE_ALIAS_NUMBER = /^(?:[2-9]|[1-9][0-9]+)$/;

/**
 * Whether the printer may write `id` as it stands: a node of that id, its
 * bracketed label, a link from it to itself, its class, its style, a click on
 * it and a subgraph's member line each read back naming that id alone.
 * @param {string} id
 * @returns {boolean}
 */
export function readsAsFlowchartId(id) {
  if (id === '') return false;
  if (RE_PLAIN_ID.test(id) && !RE_KEYWORD_WORD.test(id)) return true;
  if (RE_FIRST_KEYWORD.test(id) || RE_NON_WORD_WIDE.test(id) || /[\n\r]/.test(id)) return false;
  let a;
  try {
    a = /** @type {any} */ (parseFlowchart([
      `${id}["p"]`,
      `${id} --> ${id}`,
      'subgraph probe_group_',
      id,
      'end',
      `class ${id} probe_class_`,
      `style ${id} fill:#fff`,
      `click ${id} href "u"`,
    ], 1, 'TB'));
  }
  catch {
    return false;
  }
  return a.nodes.length === 1 && a.nodes[0].id === id && a.nodes[0].label === 'p'
    && a.edges.length === 1 && a.edges[0].from === id && a.edges[0].to === id
    && a.subgraphs.length === 1 && a.subgraphs[0].nodes.length === 1 && a.subgraphs[0].nodes[0] === id
    && a.classes.length === 1 && a.classes[0].node === id
    && a.styles.length === 1 && a.styles[0].node === id
    && a.clicks.length === 1 && a.clicks[0].ids.length === 1 && a.clicks[0].ids[0] === id;
}

/**
 * The two spellings an alias is made from: the name with each character that
 * is no letter, digit or `_` as `_`, and the same past ASCII too.
 * @param {string} name
 * @returns {[string, string]}
 */
function aliasBases(name) {
  return [name.replace(/[^\p{L}\p{N}_]/gu, '_'), name.replace(/[^A-Za-z0-9_]/g, '_')];
}

/**
 * The alias a node name prints by, before any numbering: the first of the
 * name spelled with letters, digits and `_` (`aliasBases`), then with a `_`
 * before it, after it, or both, that `readsAsFlowchartId`; null for a name
 * Mermaid reads as an id.
 * @param {string} name
 * @returns {string | null}
 */
export function flowchartAlias(name) {
  if (readsAsFlowchartId(name)) return null;
  for (const base of aliasBases(name)) {
    for (const alias of [base, `_${base}`, `${base}_`, `_${base}_`]) {
      if (alias !== name && readsAsFlowchartId(alias)) return alias;
    }
  }
  // an ASCII spelling with a `_` at both ends holds no keyword where a token
  // ends, so the loop returns before here
  /* c8 ignore next */
  return `_${aliasBases(name)[1]}_`;
}

/**
 * The alias each node id Mermaid cannot read prints as (`flowchartAlias`),
 * with `_2`, `_3`, … after it where that names another node, a subgraph or an
 * earlier alias, in the order the nodes are listed. Empty for a flowchart
 * whose ids Mermaid reads.
 * @param {{ nodes: { id: string }[], subgraphs?: { id: string | null }[] }} ast
 * @returns {Map<string, string>}
 */
export function flowchartAliases(ast) {
  /** @type {Map<string, string>} */
  const aliases = new Map();
  const taken = new Set([...ast.nodes.map((n) => n.id),
    ...(ast.subgraphs ?? []).flatMap((sg) => (sg.id == null ? [] : [sg.id]))]);
  for (const { id } of ast.nodes) {
    if (aliases.has(id)) continue;
    const base = flowchartAlias(id);
    if (base === null) continue;
    let alias = base;
    for (let n = 2; taken.has(alias); n++) alias = `${base}_${n}`;
    taken.add(alias);
    aliases.set(id, alias);
  }
  return aliases;
}

/**
 * The name a label spells as the printer writes a label: its `#34;` a `"`,
 * and a `#96;` that opens it a backtick.
 * @param {string} label
 * @returns {string}
 */
function uncoded(label) {
  return (label.startsWith('#96;') ? '`' + label.slice(4) : label).replaceAll('#34;', '"');
}

/**
 * Whether `id` is an alias `name` may print by, `name` no plain name
 * (`RE_PLAIN_NAME`): one of its `aliasBases`,
 * with a `_` before it, after it, or both, and `_2`, `_3`, … after that; a
 * base that is the name itself only with a `_` beside it, as the printer
 * aliases such a name only where Mermaid reads it as a keyword (`task_2`
 * labelled `task` is no alias).
 * @param {string} id
 * @param {string} name
 * @returns {boolean}
 */
function aliasOf(id, name) {
  if (id === name || name === '' || (RE_PLAIN_NAME.test(name) && !RE_KEYWORD_WORD.test(name))) return false;
  return aliasBases(name).some((base) => {
    for (const lead of ['', '_']) {
      for (const trail of ['', '_']) {
        if (base === name && lead === '' && trail === '') continue;
        const alias = lead + base + trail;
        if (id === alias) return true;
        if (id.startsWith(`${alias}_`) && RE_ALIAS_NUMBER.test(id.slice(alias.length + 1))) return true;
      }
    }
    return false;
  });
}

/**
 * The name of each node whose id is an alias its label prints by
 * (`aliasOf`), its label no other than its id: its label, or the label with its `#34;` a `"` and an opening
 * `#96;` a backtick, by its id (`a_b` labelled `a b` is `a b`, and so is a
 * hand-written `a_b["a b"]`). A name another node takes too, as its name or
 * as its id, is no node's: those nodes keep their ids. Empty for a flowchart
 * with no such node.
 * @param {{ nodes: { id: string, label?: string }[] }} ast
 * @returns {Map<string, string>}
 */
export function flowchartNames(ast) {
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const node of ast.nodes) {
    const label = node.label ?? node.id;
    if (label === node.id) continue;
    for (const name of [label, uncoded(label)]) {
      if (aliasOf(node.id, name)) {
        names.set(node.id, name);
        break;
      }
    }
  }
  if (names.size === 0) return names;
  /** @type {Map<string, number>} */
  const taking = new Map();
  for (const node of ast.nodes) {
    const name = names.get(node.id) ?? node.id;
    taking.set(name, (taking.get(name) ?? 0) + 1);
  }
  const ids = new Set(ast.nodes.map((n) => n.id));
  for (const [id, name] of names) if (taking.get(name) !== 1 || ids.has(name)) names.delete(id);
  return names;
}

/**
 * The flowchart with each node `flowchartNames` names renamed to that name,
 * in its links, subgraph lines, classes, styles and clicks too, so a drawing
 * marks the node `a b` printed as `a_b["a b"]` by `data-id="a b"`, as a host
 * that marks the nodes of a jaren-dag by name finds them. A name that is a
 * subgraph's id is no node's. The flowchart itself where no node is named.
 * @param {any} ast
 * @returns {any}
 */
export function namedFlowchart(ast) {
  const names = flowchartNames(ast);
  for (const sg of ast.subgraphs ?? []) {
    for (const [id, name] of names) if (name === sg.id) names.delete(id);
  }
  if (names.size === 0) return ast;
  const named = (/** @type {string} */ id) => names.get(id) ?? id;
  return {
    ...ast,
    nodes: ast.nodes.map((/** @type {any} */ n) => (names.has(n.id) ? { ...n, id: named(n.id) } : n)),
    edges: ast.edges.map((/** @type {any} */ e) => ({ ...e, from: named(e.from), to: named(e.to) })),
    subgraphs: (ast.subgraphs ?? []).map((/** @type {any} */ sg) => ({ ...sg, nodes: sg.nodes.map(named) })),
    classes: (ast.classes ?? []).map((/** @type {any} */ c) => ({ ...c, node: named(c.node) })),
    styles: (ast.styles ?? []).map((/** @type {any} */ st) => ({ ...st, node: named(st.node) })),
    ...(ast.clicks === undefined ? {} : { clicks: ast.clicks.map((/** @type {any} */ c) => ({ ...c, ids: c.ids.map(named) })) }),
  };
}
