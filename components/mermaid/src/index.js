//@ts-check
/**
 * @file `@jarenjs/mermaid` — a native, headless Mermaid clone. This is
 * the **engine** (part one): pure functions over data — text ⇄ AST ⇄
 * pure-vnode SVG — that know only the `@jarenjs/view` vnode shape. It
 * imports nothing from the component, `@jarenjs/app`, the DOM or
 * `@jarenjs/md` (the two-layer rule).
 *
 * The pipeline mirrors `@jarenjs/md`:
 *
 *   source ──parseMermaid──▶ DiagramDocument (geometry-free JSON AST)
 *                              │
 *            ┌─────────────────┼───────────────────┐
 *            ▼                 ▼                   ▼
 *       toMermaid()      layoutDiagram()      JSLT / query
 *       (canonical        → diagramToVnode()  (the AST is an
 *        round-trip)       (pure-vnode SVG)    ordinary document)
 */

import { renderToString, createDomRenderer } from '@jarenjs/view';
import { parseMermaid } from './parser/index.js';
import { toMermaid } from './to-mermaid.js';
import { diagramToVnode, layoutDiagram } from './render/index.js';
import { hashContent } from './utils.js';

export { parseMermaid } from './parser/index.js';
export { toMermaid } from './to-mermaid.js';
export { parseMermaidConfig } from './parser/config.js';
export { layoutDiagram, diagramToVnode } from './render/index.js';
export { createTheme, THEMES, HOST_VARS } from './theme.js';
export { sanitizeHref } from '@jarenjs/view/helpers';
export { MermaidParseError } from './errors.js';
export { mermaidMessagesEn, mermaidText, mermaidErrorText } from './messages.js';
export { hashContent } from './utils.js';
export {
  MERMAID_VERSION, diagramDocument, walkSequence,
  flowNode, flowEdge, sequenceAst, flowchartAst,
} from './ast.js';

/**
 * Convenience: parse → layout → render, error-safe, in one call.
 * @param {string} source
 * @param {{ theme?: any, htmlLabels?: boolean, safe?: boolean, legacyLineBreaks?: boolean,
 *   font?: import('./label-text.js').DiagramFont, dateNames?: import('@jarenjs/core/dates').DateNames,
 *   parseFrontmatter?: (text: string) => any, messages?: Readonly<Record<string, unknown>> | null }} [options] - `dateNames`
 *   is the locale-name record a Gantt's `dateFormat`/`axisFormat` needs
 *   for a month or weekday token (`compileDateLocale(pack).names`);
 *   this engine ships none of its own. `htmlLabels: true` draws flowchart
 *   and state labels as HTML in `foreignObject` unless the diagram's config
 *   turns them off (the diagram alone cannot turn them on); `safe: true`
 *   keeps them SVG text whatever either says, for output a host renders
 *   through the `@jarenjs/view` safe policy (which drops `foreignObject`).
 *   `messages`, the reader's compiled catalog (`compileMessageCatalog` over a
 *   locale pack), translates the error card, a parse diagnostic and the words
 *   the render adds, falling back to English (`mermaidMessagesEn`) per id
 * @returns {any} an SVG vnode
 */
export function renderMermaid(source, options = {}) {
  return diagramToVnode(source, options);
}

/**
 * @typedef {object} CompiledMermaid
 * @property {import('./ast.js').DiagramDocument | null} doc the parsed
 *   document, or null when the source did not parse
 * @property {unknown} parseError the error the parse raised, or null
 * @property {() => any} toVnode cached pure-vnode SVG
 * @property {() => string} toSvgString cached standalone SVG string (SSR)
 * @property {() => string} toText canonical Mermaid text (`toMermaid`)
 * @property {() => any} toLayout cached positioned scene (null for types
 *   without a geometric layout and for sources that did not parse)
 * @property {(visitor: (stmt: any) => void) => void} walk walk the AST
 */

/**
 * Parse once and return a bundle of cached projections.
 * `toVnode`/`toSvgString`/`toText` each compute at most once; the
 * vnode is returned by reference on repeat calls, so an unchanged
 * document patches in O(1) through the view reconciler.
 *
 * @param {string} source
 * @param {{ theme?: any, htmlLabels?: boolean, safe?: boolean, [k: string]: any }} [options] as {@link renderMermaid}
 * @returns {CompiledMermaid}
 */
export function compileMermaid(source, options = {}) {
  let doc = null;
  let parseError = null;
  try {
    doc = parseMermaid(source, options);
  }
  catch (err) {
    parseError = err;
  }
  let vnode;
  let svg;
  let text;
  let layout;
  return {
    doc,
    parseError,
    toVnode() {
      // Error-safe: a parse failure renders the error vnode, which
      // `diagramToVnode` produces when handed the original source.
      if (vnode === undefined) vnode = diagramToVnode(doc ?? source, options);
      return vnode;
    },
    toSvgString() {
      if (svg === undefined) svg = renderToString(this.toVnode());
      return svg;
    },
    toText() {
      if (text === undefined) text = doc !== null ? toMermaid(doc) : source;
      return text;
    },
    toLayout() {
      // The editor's hit-testing substrate: the pure PositionedDiagram
      // (nodes with x/y/w/h, edges with routed points), cached like the
      // other projections — same compiled document, reference-equal
      // scene, laid out with the options it is drawn with. Null for types
      // without a geometric layout, and for documents that failed to parse.
      if (layout === undefined) layout = doc !== null ? layoutDiagram(doc, options) : null;
      return layout;
    },
    walk(visitor) {
      if (doc !== null) walkDoc(doc, visitor);
    },
  };
}

/**
 * A host-DOM renderer (mirrors `@jarenjs/md`'s `createMdRenderer`).
 * Owns a `@jarenjs/view` DOM renderer over `container` and patches the
 * rendered SVG on each `render(docOrSource)` call. `createDomRenderer`
 * touches no DOM until it is handed a container, so importing it keeps
 * the engine host-agnostic.
 *
 * @param {{ container: any, document?: any, theme?: any, htmlLabels?: boolean, safe?: boolean,
 *   [k: string]: any }} config
 *   the container and document, then the render options of {@link renderMermaid}
 * @returns {(docOrSource: any) => void}
 */
export function createMermaidRenderer(config) {
  const render = createDomRenderer(config.container, { document: config.document });
  return (docOrSource) => {
    render(diagramToVnode(docOrSource, config));
  };
}

/**
 * Walk a document's AST statements (sequence blocks descend).
 * @param {import('./ast.js').DiagramDocument} doc
 * @param {(stmt: any) => void} visitor
 */
function walkDoc(doc, visitor) {
  const ast = doc.ast;
  if (doc.diagram === 'sequence') {
    const walk = (stmts) => {
      for (const s of stmts) {
        visitor(s);
        if (s.kind === 'block') for (const b of s.branches) walk(b.statements);
      }
    };
    walk(ast.statements);
  }
  else if (doc.diagram === 'flowchart') {
    for (const n of ast.nodes) visitor(n);
    for (const e of ast.edges) visitor(e);
  }
  else {
    visitor(ast);
  }
}

export { hashContent as contentHash };
