//@ts-check
/**
 * @file `parseMermaid`: detect the diagram type + config on the first
 * non-config line, dispatch to the type parser, and assemble the shared
 * `DiagramDocument` envelope.
 *
 * Flowchart and sequence are fully modeled. The remaining
 * first-class types (class, ER, state, gantt, pie, journey, timeline,
 * mindmap, gitGraph) plug in through `TYPE_PARSERS`; secondary types
 * (quadrantChart, requirement) parse-accept into a geometry-free `rawAst` and are
 * counted honestly in the coverage scorecard.
 */

import { diagramDocument, rawAst } from '../ast.js';
import { hashContent, firstToken } from '../utils.js';
import { readMermaidSource } from './config.js';
import { parseFlowchart } from './flowchart.js';
import { parseSequence } from './sequence.js';
import { parseClass } from './class.js';
import { parseState } from './state.js';
import { parseEr } from './er.js';
import { parseGantt } from './gantt.js';
import { parsePie } from './pie.js';
import { parseBlock } from './block.js';
import { legacyLabelBreaks } from '../label-text.js';
import { parseJourney, parseTimeline } from './timeline.js';
import { parseMindmap } from './mindmap.js';
import { parseGitGraph } from './gitgraph.js';
import { failWith } from '../errors.js';

/** Keyword → canonical diagram type. */
const KEYWORDS = {
  flowchart: 'flowchart',
  graph: 'flowchart',
  sequenceDiagram: 'sequence',
  classDiagram: 'class',
  'classDiagram-v2': 'class',
  stateDiagram: 'state',
  'stateDiagram-v2': 'state',
  erDiagram: 'er',
  gantt: 'gantt',
  pie: 'pie',
  mindmap: 'mindmap',
  gitGraph: 'gitGraph',
  journey: 'journey',
  timeline: 'timeline',
  quadrantChart: 'quadrantChart',
  requirementDiagram: 'requirement',
  'block-beta': 'block',
  block: 'block',
};

/** Fully/partly modeled type parsers. */
const TYPE_PARSERS = {
  class: parseClass,
  er: parseEr,
  gantt: parseGantt,
  pie: parsePie,
  block: parseBlock,
  journey: parseJourney,
  timeline: parseTimeline,
  mindmap: parseMindmap,
  gitGraph: parseGitGraph,
};

/**
 * Parse Mermaid source into a `DiagramDocument`.
 * @param {string} source
 * @param {{ legacyLineBreaks?: boolean, parseFrontmatter?: (text: string) => any,
 *   dateNames?: import('@jarenjs/core/dates').DateNames }} [options] -
 *   `dateNames` is the locale-name record a Gantt's `dateFormat` needs
 *   for a month name token; this engine ships none of its own
 * @returns {import('../ast.js').DiagramDocument}
 */
export function parseMermaid(source, options = {}) {
  // every line keeps its place, so a line number is the line in the source:
  // the front-matter, init directives and `%%` comments read as blank lines
  const { config, title, lines: kept } = readMermaidSource(source, options);
  const lines = kept.map((line) => line ?? '');

  // First non-blank line carries the diagram keyword.
  let start = 0;
  while (start < lines.length && lines[start].trim() === '') start++;
  if (start >= lines.length) failWith('mermaid/parse/empty', {}, 1);

  const header = lines[start].trim();
  // `gitGraph:` is the keyword and its colon
  const keyword = /^gitGraph:/.test(header) ? 'gitGraph' : firstToken(header);
  const type = KEYWORDS[keyword];
  if (type === undefined) {
    failWith('mermaid/parse/unknown-type', { keyword }, start + 1);
  }

  let direction = null;
  let ast;
  const bodyLines = lines.slice(start + 1);
  const bodyOffset = start + 1;

  if (type === 'flowchart') {
    direction = detectDirection(header, keyword);
    ast = parseFlowchart(bodyLines, bodyOffset, direction);
  }
  else if (type === 'sequence') {
    ast = parseSequence(bodyLines, bodyOffset);
  }
  else if (type === 'state') {
    // which lines Mermaid removes before it reads them (`%%` comments), as
    // the blank lines they read as here are not
    ast = parseState(bodyLines, bodyOffset, kept.slice(bodyOffset).map((line) => line === null));
  }
  else if (TYPE_PARSERS[type] !== undefined) {
    ast = TYPE_PARSERS[type](bodyLines, bodyOffset, header, options, config);
  }
  else {
    // Secondary: preserve the raw body so `toMermaid` round-trips and
    // the scorecard is honest.
    ast = rawAst(type, bodyLines.filter((l) => l.trim() !== ''));
  }

  return diagramDocument(type, config, options.legacyLineBreaks === true ? legacyLabelBreaks(ast) : ast, {
    hash: hashContent(source),
    direction,
    title,
  });
}

/**
 * Detect a flowchart direction from the header (`flowchart TD`).
 * @param {string} header
 * @param {string} keyword
 * @returns {string}
 */
function detectDirection(header, keyword) {
  const rest = header.slice(keyword.length).trim();
  // `graph LR` or `flowchart TD`; a trailing `:` occasionally appears.
  const dir = rest.replace(/:$/, '').trim().toUpperCase();
  const known = new Set(['TB', 'TD', 'BT', 'LR', 'RL']);
  return known.has(dir) ? dir : 'TB';
}
