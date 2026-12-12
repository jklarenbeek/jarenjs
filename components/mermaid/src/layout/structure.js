//@ts-check
/**
 * @file Class- and ER-diagram layout: the flowchart engine's, over boxes of
 * their own. A class is a box of compartments (its annotation and name, its
 * attributes, its methods), an entity a box of its name over a grid of its
 * attributes (type, name, keys, comment), and each relation an edge whose
 * ends carry the marks its operator or cardinality names. `layoutFlowchart`
 * does the ranking, the ordering and the routing; this module measures the
 * boxes and places the words beside an edge's ends. Same tree, same
 * geometry. An interface a lollipop names (`foo --() bar`) is no class: it
 * is a name at the lollipop's end, under an id no source can spell. So is a
 * class diagram's note, a box of its text in the rank above the class it is
 * for, and a namespace, a frame around what stands in it (`frames.js`).
 *
 * Every text is read as every type's is (`label-text.js`: broken at `<br>`,
 * entity codes decoded) and measured in the lines it is drawn in.
 */

import { textWidth } from '@jarenjs/view/helpers';
import { layoutFlowchart } from './flowchart.js';
import { readTextLines, decodeEntityCodes, genericText } from '../label-text.js';
import { classNamespaces, namespaceAround } from '../class-namespaces.js';
import { coord } from '../utils.js';

const FONT_SIZE = 13;
/** The advance from one line of a box to the next. */
const ROW_H = 20;
/** Above and below a compartment's lines. */
const PAD_Y = 6;
const PAD_X = 12;
const COLUMN_GAP = 14;
const MIN_W = 90;
/** The gap between two ranks: a mark and a cardinality at each end, and the label between them. */
const RANK_SEP = 88;
/** How far from an edge's end its cardinality stands, the nearest first, and how far beside the line. */
const CARD_ALONG = [22, 36, 50];
const CARD_ASIDE = 6;

/**
 * What an end of a relation is drawn with: `extension` (a hollow triangle),
 * `composition` and `aggregation` (a filled and a hollow diamond),
 * `dependency` (an arrowhead), `lollipop` (a ring at an interface's name),
 * and an ER cardinality's `one`, `zero-or-one`, `one-or-more` and
 * `zero-or-more` (crow's feet).
 * @typedef {'extension' | 'composition' | 'aggregation' | 'dependency' | 'lollipop'
 *   | 'one' | 'zero-or-one' | 'one-or-more' | 'zero-or-more'} EndMark
 */

/**
 * @typedef {object} BoxText
 * @property {'annotation' | 'heading' | 'row'} kind
 * @property {number} x from the box's left
 * @property {number} y the first line's baseline, from the box's top
 * @property {'start' | 'middle'} anchor
 * @property {string[]} lines
 */

/**
 * @typedef {object} StructureBox
 * @property {number} w @property {number} h
 * @property {number[]} rules the lines between its compartments, from its top
 * @property {BoxText[]} texts
 */

/** The mark each half of a class relation's operator names. @type {Map<string, EndMark>} */
const CLASS_MARKS = new Map([
  ['<|', 'extension'], ['|>', 'extension'], ['*', 'composition'], ['o', 'aggregation'],
  ['<', 'dependency'], ['>', 'dependency'], ['()', 'lollipop'],
]);

/**
 * A class relation's operator as the mark at each end and its line.
 * @param {string} type @returns {{ from: EndMark | null, to: EndMark | null, dotted: boolean }}
 */
function classEnds(type) {
  const at = type.search(/--|\.\./);
  return { from: CLASS_MARKS.get(type.slice(0, at)) ?? null, to: CLASS_MARKS.get(type.slice(at + 2)) ?? null,
    dotted: type[at] === '.' };
}

/**
 * The crow's foot of an ER cardinality, in symbols or in Mermaid's words.
 * @param {string} card @returns {EndMark}
 */
function erEnd(card) {
  const text = card.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^[|o{}]{2}$/.test(text)) {
    const many = /[{}]/.test(text);
    return text.includes('o') ? many ? 'zero-or-more' : 'zero-or-one' : many ? 'one-or-more' : 'one';
  }
  if (/^(?:one or zero|zero or one)$/.test(text)) return 'zero-or-one';
  if (/^(?:only one|one|1)$/.test(text)) return 'one';
  return /^(?:one or more|one or many|many\(1\)|1\+)$/.test(text) ? 'one-or-more' : 'zero-or-more';
}

/** @param {string[]} lines @param {number} [weight] */
const widest = (lines, weight) => Math.max(0, ...lines.map((line) => textWidth(line, FONT_SIZE, weight)));

/**
 * A box of a heading over compartments, each a grid of rows whose columns
 * line up.
 * @param {string | null} annotation
 * @param {string} heading
 * @param {string[][][]} compartments each a list of rows, each a list of cells
 * @returns {StructureBox}
 */
function boxOf(annotation, heading, compartments) {
  const above = annotation === null ? [] : [`\u00ab${decodeEntityCodes(annotation)}\u00bb`];
  const title = readTextLines(heading);
  const grids = compartments.filter((rows) => rows.length > 0).map((rows) => {
    const cells = rows.map((row) => row.map(readTextLines));
    const columns = Math.max(...cells.map((row) => row.length));
    /** @type {number[]} */
    const widths = [];
    for (let c = 0; c < columns; c++) widths.push(Math.max(0, ...cells.map((row) => widest(row[c] ?? []))));
    // a column no row fills takes no room
    return { cells, widths, w: widths.reduce((sum, w) => sum + (w === 0 ? 0 : w + COLUMN_GAP), -COLUMN_GAP) };
  });
  const w = Math.max(MIN_W, widest(above) + 2 * PAD_X, widest(title, 700) + 2 * PAD_X, ...grids.map((grid) => grid.w + 2 * PAD_X));
  /** @type {BoxText[]} */
  const texts = [];
  /** @type {number[]} */
  const rules = [];
  // a baseline 14 below the top of its line
  let y = PAD_Y;
  const line = (/** @type {'annotation' | 'heading'} */ kind, /** @type {string[]} */ lines) => {
    if (lines.length === 0) return;
    texts.push({ kind, x: w / 2, y: y + 14, anchor: 'middle', lines });
    y += lines.length * ROW_H;
  };
  line('annotation', above);
  line('heading', title);
  y += PAD_Y;
  for (const grid of grids) {
    rules.push(y);
    y += PAD_Y;
    for (const row of grid.cells) {
      let x = PAD_X;
      row.forEach((lines, c) => {
        if (grid.widths[c] === 0) return;
        if (lines.some((text) => text !== '')) texts.push({ kind: 'row', x, y: y + 14, anchor: 'start', lines });
        x += grid.widths[c] + COLUMN_GAP;
      });
      y += Math.max(...row.map((lines) => lines.length)) * ROW_H;
    }
    y += PAD_Y;
  }
  return { w: Math.ceil(w), h: y, rules, texts };
}

/** A member's text that names a generic. */
const RE_GENERIC = /~.*~/;

/** @param {any} c a class of the tree */
const classBox = (c) => {
  const name = c.label ?? c.name;
  const cells = (/** @type {string} */ kind) => c.members.filter((/** @type {any} */ m) => m.kind === kind)
    .map((/** @type {any} */ m) => [(m.visibility ?? '') + (RE_GENERIC.test(m.text) ? genericText(m.text, '<', '>') : m.text)]);
  // Mermaid draws a class's first annotation, and only that one
  return boxOf(c.annotations?.[0] ?? null, c.generic == null ? name : `${name}<${genericText(c.generic, '<', '>')}>`,
    [cells('attribute'), cells('method')]);
};

/** @param {any} e an entity of the tree */
const entityBox = (e) => boxOf(null, e.alias ?? e.name,
  [e.attributes.map((/** @type {any} */ a) => [a.type, a.name, a.keys.join(','), a.comment ?? ''])]);

/**
 * @typedef {object} StructureEdge
 * @property {string} from @property {string} to the ends as the tree names them
 * @property {string | null} label
 * @property {boolean} dotted
 * @property {(EndMark | null)[]} marks its first end's, its last's
 * @property {(string | null)[]} cards the words beside its ends
 */

/**
 * The boxes and edges a tree draws.
 * @param {'class' | 'er'} diagram @param {any} ast
 * @returns {{ boxes: Map<string, StructureBox>, edges: StructureEdge[] }}
 */
function readStructure(diagram, ast) {
  if (diagram === 'class') {
    return {
      boxes: new Map(ast.classes.map((/** @type {any} */ c) => [c.name, classBox(c)])),
      edges: ast.relations.map((/** @type {any} */ r) => {
        const { from, to, dotted } = classEnds(r.type);
        return { from: r.from, to: r.to, label: r.label || null, dotted, marks: [from, to],
          cards: [r.fromCardinality ?? null, r.toCardinality ?? null] };
      }),
    };
  }
  return {
    boxes: new Map(ast.entities.map((/** @type {any} */ e) => [e.name, entityBox(e)])),
    edges: ast.relationships.map((/** @type {any} */ r) => ({ from: r.left, to: r.right, label: r.label || null,
      dotted: r.identifying === false, marks: [erEnd(r.leftCard), erEnd(r.rightCard)], cards: [null, null] })),
  };
}

/**
 * @typedef {object} StructureNote
 * @property {string} id
 * @property {string[]} lines
 * @property {number} w @property {number} h
 * @property {string | null} to the class it is for
 * @property {string | null} namespace
 */

/**
 * A class tree's notes: each a box of its text, whose lines break where
 * the source's do, at a `<br>` and at a `\n` in it.
 * @param {any} ast @returns {StructureNote[]}
 */
function readNotes(ast) {
  return (ast.notes ?? []).map((/** @type {any} */ note, /** @type {number} */ i) => {
    const lines = readTextLines(note.text.replace(/\\n|\n/g, '<br/>'));
    return { id: `\u0000note:${i}`, lines, w: Math.ceil(widest(lines)) + 2 * PAD_X, h: lines.length * ROW_H + 2 * PAD_Y,
      // one for a class the tree has none of has no line drawn
      to: note.for ?? null, namespace: note.namespace ?? null };
  });
}

/**
 * The namespaces of a class tree as the flowchart engine's subgraphs, under
 * ids no source can spell: a class may have a namespace's name.
 * @param {any} ast @param {StructureNote[]} notes
 * @returns {{ id: string, label: string, nodes: string[] }[]}
 */
function readNamespaces(ast, notes) {
  const id = (/** @type {string} */ path) => `\u0000in:${path}`;
  const spaces = new Map([...classNamespaces(ast)].map(([path, label]) => [path, { id: id(path), label, nodes: /** @type {string[]} */ ([]) }]));
  for (const path of spaces.keys()) {
    const around = namespaceAround(path);
    if (around !== null) spaces.get(around)?.nodes.push(id(path));
  }
  for (const c of ast.classes) spaces.get(c.namespace)?.nodes.push(c.name);
  for (const note of notes) if (note.namespace !== null) spaces.get(note.namespace)?.nodes.push(note.id);
  return [...spaces.values()];
}

/** Whether two boxes overlap. @param {any} a @param {any} b */
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Where the words beside an edge's end stand: past its mark along the edge,
 * to the right of a line that runs down or above one that runs across, or
 * on its other side, or further along, where fewer of the things drawn there
 * lie under them.
 * @param {{ x: number, y: number }} tip @param {{ x: number, y: number }} next
 * @param {string} text
 * @param {{ x: number, y: number, w: number, h: number }[]} drawn
 */
function beside(tip, next, text, drawn) {
  const length = Math.hypot(next.x - tip.x, next.y - tip.y) || 1;
  const lines = readTextLines(text);
  const w = widest(lines);
  const h = lines.length * ROW_H;
  const across = Math.abs(next.x - tip.x) > Math.abs(next.y - tip.y);
  const places = CARD_ALONG.flatMap((far) => {
    const along = Math.min(far, length / 2);
    const x = tip.x + ((next.x - tip.x) / length) * along;
    const y = tip.y + ((next.y - tip.y) / length) * along;
    return across ? [[x - w / 2, y - CARD_ASIDE - h], [x - w / 2, y + CARD_ASIDE]]
      : [[x + CARD_ASIDE, y - h / 2], [x - CARD_ASIDE - w, y - h / 2]];
  }).map(([left, top]) => ({ x: left, y: top, w, h }));
  const under = places.map((box) => drawn.filter((other) => overlaps(box, other)).length);
  const box = places[under.indexOf(Math.min(...under))];
  return { box, x: coord(box.x), y: coord(box.y + 14), lines };
}

/**
 * Lay out a class or ER tree.
 * @param {'class' | 'er'} diagram
 * @param {any} ast
 * @returns {any} a scene: positioned `boxes`, the `interfaces` lollipops
 *   name, and `edges` in the tree's order with their marks and words
 */
export function layoutStructure(diagram, ast) {
  const { boxes, edges } = readStructure(diagram, ast);
  const notes = diagram === 'class' ? readNotes(ast) : [];
  const spaces = diagram === 'class' ? readNamespaces(ast, notes) : [];
  /** @type {Map<string, { w: number, h: number }>} */
  const sizes = new Map(boxes);
  /** @type {Map<string, string>} an interface's id and its name as written */
  const interfaces = new Map();
  const ends = edges.map((edge, i) => {
    const at = edge.marks.map((mark) => mark === 'lollipop');
    return [edge.from, edge.to].map((name, end) => {
      // two lollipops name two classes, as one operator with neither does
      if (!at[end] || at[1 - end]) return name;
      const id = `\u0000${i}:${end}`;
      interfaces.set(id, name);
      sizes.set(id, { w: Math.ceil(widest(readTextLines(name))) + 2 * PAD_X, h: ROW_H + 2 * PAD_Y });
      return id;
    });
  });
  for (const note of notes) sizes.set(note.id, note);
  // an interface above its class stands in a rank above it, and so does a note
  const nodes = [...interfaces.keys(), ...notes.map((note) => note.id), ...boxes.keys()].map((id) => ({ id, label: '', shape: 'rect' }));
  const attached = notes.filter((note) => note.to !== null);
  const flat = layoutFlowchart({
    direction: ast.direction ?? 'TB', nodes, classDefs: [], classes: [], styles: [],
    subgraphs: spaces.map((space) => ({ ...space, direction: null })),
    edges: [...edges.map((edge, i) => ({ from: ends[i][0], to: ends[i][1], label: edge.label,
      stroke: edge.dotted ? 'dotted' : 'solid', head: 'none', tail: 'none', length: 2 })),
    ...attached.map((note) => ({ from: note.id, to: note.to, label: null, stroke: 'dotted', head: 'none', tail: 'none', length: 2 }))],
  }, { sizes, rankSep: RANK_SEP, readLines: readTextLines });
  const placed = new Map(flat.nodes.map((/** @type {any} */ node) => [node.id, node]));
  let width = flat.width;
  // what the words beside the ends keep off: the boxes, the labels and each other
  const taken = [...flat.nodes, ...flat.edges.flatMap((/** @type {any} */ line) => (line.labelPos === null ? []
    : [{ x: line.labelPos.x - line.labelW / 2, y: line.labelPos.y - line.labelH / 2, w: line.labelW, h: line.labelH }]))];
  const drawn = flat.edges.slice(0, edges.length).map((/** @type {any} */ line, /** @type {number} */ i) => {
    const edge = edges[i];
    const { points } = line;
    const cards = edge.cards.flatMap((text, end) => {
      if (text === null || text === '' || points.length < 2) return [];
      const card = end === 0 ? beside(points[0], points[1], text, taken)
        : beside(points[points.length - 1], points[points.length - 2], text, taken);
      taken.push(card.box);
      width = Math.max(width, Math.ceil(card.box.x + card.box.w) + PAD_X);
      return [{ x: card.x, y: card.y, lines: card.lines }];
    });
    return { from: edge.from, to: edge.to, points, dotted: edge.dotted, marks: edge.marks,
      lollipop: interfaces.has(ends[i][0]) ? 'from' : interfaces.has(ends[i][1]) ? 'to' : null,
      label: line.labelPos === null ? null : { lines: readTextLines(line.label), x: line.labelPos.x, y: line.labelPos.y, w: line.labelW, h: line.labelH },
      cards };
  });
  return {
    type: diagram, width, height: flat.height, fontSize: FONT_SIZE, rowHeight: ROW_H, labelSize: flat.fontSize,
    boxes: [...boxes].map(([id, box]) => ({ id, x: placed.get(id).x, y: placed.get(id).y, ...box })),
    interfaces: [...interfaces].map(([id, name]) => {
      const at = placed.get(id);
      return { name, x: at.x, y: at.y, w: at.w, h: at.h, lines: readTextLines(name) };
    }),
    edges: drawn,
    notes: notes.map((note) => {
      const at = placed.get(note.id);
      const line = attached.indexOf(note);
      return { x: at.x, y: at.y, w: at.w, h: at.h, lines: note.lines, points: line === -1 ? [] : flat.edges[edges.length + line].points };
    }),
    // one around another before it
    frames: flat.subgraphs.filter((/** @type {any} */ frame) => frame.w > 0),
  };
}
