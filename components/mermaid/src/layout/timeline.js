//@ts-check
/**
 * @file Timeline and journey layout. Both are columns of one width under
 * the boxes of their sections, each box as tall as the text it wraps: a
 * timeline's periods stand over an axis and their events hang below it (or,
 * in a `TD` timeline, beside it in rows), and a journey's tasks stand over a
 * face as high as their score. Same tree, same geometry.
 */

import { textWidth } from '@jarenjs/view/helpers';
import { readTextLines, readLabel, lineText } from '../label-text.js';

const FONT_SIZE = 14;
const LINE_H = 18;
const MARGIN = 20;
/** Around a box's text. */
const PAD_X = 12;
const PAD_Y = 9;
/** A column's least width, and the gap between two. */
const COLUMN_W = 150;
const GAP = 16;
const TITLE_H = 36;
const TITLE_SIZE = 18;
/** Between the axis and the boxes on each side of it. */
const AXIS_GAP = 18;
/** A journey's face, and how far apart two scores stand. */
export const FACE_R = 14;
const SCORE_STEP = 26;
const TOP_SCORE = 5;

/**
 * A text's lines, each wrapped at its spaces to a width.
 * @param {string} text @param {number} width
 * @returns {string[]}
 */
function wrapText(text, width) {
  /** @type {string[]} */
  const out = [];
  for (const line of readTextLines(text)) {
    let current = '';
    for (const word of line.split(' ')) {
      const longer = current === '' ? word : `${current} ${word}`;
      if (current !== '' && textWidth(longer, FONT_SIZE) > width) {
        out.push(current);
        current = word;
      }
      else current = longer;
    }
    out.push(current);
  }
  return out;
}

/** The widest word of some texts, which no column is narrower than. @param {string[]} texts */
const widestWord = (texts) => texts.reduce((most, text) => readTextLines(text)
  .reduce((w, line) => line.split(' ').reduce((v, word) => Math.max(v, textWidth(word, FONT_SIZE)), w), most), 0);

/** @param {number} lines */
const boxHeight = (lines) => lines * LINE_H + 2 * PAD_Y;

/**
 * @typedef {object} TimelineBox
 * @property {number} x @property {number} y @property {number} w @property {number} h
 * @property {string[]} lines
 * @property {number} tone which of the drawing's colours it takes: its section's, or its own where no section has a name
 */

/**
 * What the columns of a tree share: their width, whether a section's box
 * stands over them, and how a text wraps over one or more of them.
 * @param {{ name: string | null }[]} sections
 * @param {string[]} texts every text a column holds
 */
function readColumns(sections, texts) {
  const width = Math.max(COLUMN_W, Math.ceil(widestWord(texts)) + 2 * PAD_X);
  const named = sections.some((section) => section.name !== null);
  const wrap = (/** @type {string} */ text, columns = 1) => wrapText(text, columns * width + (columns - 1) * GAP - 2 * PAD_X);
  return { width, named, wrap };
}

/** The title's place, over a drawing of a width. @param {string | null} title @param {number} width */
const titleOver = (title, width) => (title === null ? null : { x: width / 2, y: MARGIN + TITLE_SIZE, text: title, fontSize: TITLE_SIZE });

/** A title as one line. @param {string | null | undefined} title */
const titleText = (title) => (title == null || title === '' ? null : readLabel(title).map(lineText).join(' '));

/** How wide a drawing is, at least as its title. @param {number} content @param {string | null} title */
const drawingWidth = (content, title) => Math.ceil(Math.max(content, title === null ? 0 : textWidth(title, TITLE_SIZE, 700) + 2 * MARGIN));

/**
 * The section boxes and item boxes of columns side by side.
 * @param {{ name: string | null, items: string[][] }[]} sections each item its lines
 * @param {{ width: number, named: boolean, wrap: (text: string, columns?: number) => string[] }} columns
 * @param {number} top
 */
function placeColumns(sections, columns, top) {
  const { width, named, wrap } = columns;
  const heads = sections.map((section) => (section.name === null ? null : wrap(section.name, Math.max(1, section.items.length))));
  const headH = named ? Math.max(...heads.map((lines) => (lines === null ? 0 : boxHeight(lines.length)))) : 0;
  const y = top + (named ? headH + GAP : 0);
  const itemH = Math.max(0, ...sections.flatMap((section) => section.items.map((lines) => boxHeight(lines.length))));
  let x = MARGIN;
  let count = 0;
  /** @type {TimelineBox[]} */
  const boxes = [];
  /** @type {TimelineBox[]} */
  const items = [];
  sections.forEach((section, s) => {
    const lines = heads[s];
    const held = Math.max(1, section.items.length);
    if (lines !== null) boxes.push({ x, y: top, w: held * width + (held - 1) * GAP, h: headH, lines, tone: s });
    section.items.forEach((item, k) => {
      items.push({ x: x + k * (width + GAP), y, w: width, h: itemH, lines: item, tone: named ? s : count });
      count++;
    });
    x += held * (width + GAP);
  });
  return { boxes, items, right: Math.max(x - GAP, MARGIN), bottom: y + itemH };
}

/**
 * Lay out a timeline.
 * @param {any} ast
 * @param {string | null} [heading] its title where the tree has none
 * @returns {any}
 */
export function layoutTimeline(ast, heading = null) {
  const title = titleText(ast.title ?? heading);
  const top = MARGIN + (title === null ? 0 : TITLE_H);
  const texts = ast.sections.flatMap((/** @type {any} */ s) => [s.name ?? '', ...s.periods.flatMap((/** @type {any} */ p) => [p.text, ...p.events])]);
  const columns = readColumns(ast.sections, texts);
  const periods = ast.sections.flatMap((/** @type {any} */ s) => s.periods);
  return ast.direction === 'TD' ? downward(ast, title, top, columns) : across(ast, title, top, columns, periods);
}

/**
 * @param {any} ast @param {string | null} title @param {number} top @param {any} columns @param {any[]} periods
 * @returns {any}
 */
function across(ast, title, top, columns, periods) {
  const placed = placeColumns(ast.sections.map((/** @type {any} */ s) => ({ name: s.name, items: s.periods.map((/** @type {any} */ p) => columns.wrap(p.text)) })), columns, top);
  const axis = placed.bottom + AXIS_GAP;
  let bottom = axis + AXIS_GAP;
  /** @type {TimelineBox[]} */
  const events = [];
  const stems = [];
  placed.items.forEach((item, i) => {
    let y = axis + AXIS_GAP;
    for (const text of periods[i].events) {
      const lines = columns.wrap(text);
      events.push({ x: item.x, y, w: item.w, h: boxHeight(lines.length), lines, tone: item.tone });
      y += boxHeight(lines.length) + GAP / 2;
    }
    const x = item.x + item.w / 2;
    stems.push({ x1: x, y1: item.y + item.h, x2: x, y2: y - (periods[i].events.length === 0 ? AXIS_GAP : GAP / 2) });
    bottom = Math.max(bottom, y - GAP / 2);
  });
  const width = drawingWidth(placed.right + 2 * MARGIN, title);
  return { type: 'timeline', width, height: Math.ceil(bottom) + MARGIN, fontSize: FONT_SIZE, title: titleOver(title, width),
    sections: placed.boxes, items: placed.items, events, stems,
    axis: placed.items.length === 0 ? null : { x1: MARGIN, y1: axis, x2: placed.right + MARGIN, y2: axis } };
}

/**
 * @param {any} ast @param {string | null} title @param {number} top @param {any} columns
 * @returns {any}
 */
function downward(ast, title, top, columns) {
  const { width: w, named, wrap } = columns;
  const axis = MARGIN + w + AXIS_GAP;
  const x = axis + AXIS_GAP;
  const right = x + w;
  /** @type {TimelineBox[]} */
  const sections = [];
  /** @type {TimelineBox[]} */
  const items = [];
  /** @type {TimelineBox[]} */
  const events = [];
  const stems = [];
  let y = top;
  /** @type {number | null} where the axis begins */
  let from = null;
  ast.sections.forEach((/** @type {any} */ section, /** @type {number} */ s) => {
    if (section.name !== null) {
      const lines = wrapText(section.name, right - MARGIN - 2 * PAD_X);
      sections.push({ x: MARGIN, y, w: right - MARGIN, h: boxHeight(lines.length), lines, tone: s });
      y += boxHeight(lines.length) + GAP;
    }
    for (const period of section.periods) {
      const lines = wrap(period.text);
      const tone = named ? s : items.length;
      from ??= y;
      items.push({ x: MARGIN, y, w, h: boxHeight(lines.length), lines, tone });
      stems.push({ x1: MARGIN + w, y1: y + boxHeight(1) / 2, x2: period.events.length === 0 ? axis : x, y2: y + boxHeight(1) / 2 });
      let below = y;
      for (const text of period.events) {
        const said = wrap(text);
        events.push({ x, y: below, w, h: boxHeight(said.length), lines: said, tone });
        below += boxHeight(said.length) + GAP / 2;
      }
      y = Math.max(y + boxHeight(lines.length), below - GAP / 2) + GAP;
    }
  });
  const width = drawingWidth(right + MARGIN, title);
  return { type: 'timeline', width, height: Math.ceil(y - GAP) + 2 * MARGIN, fontSize: FONT_SIZE, title: titleOver(title, width),
    sections, items, events, stems, axis: from === null ? null : { x1: axis, y1: from, x2: axis, y2: y } };
}

/**
 * Lay out a journey.
 * @param {any} ast
 * @param {string | null} [heading] its title where the tree has none
 * @returns {any}
 */
export function layoutJourney(ast, heading = null) {
  const title = titleText(ast.title ?? heading);
  const top = MARGIN + (title === null ? 0 : TITLE_H);
  const tasks = ast.sections.flatMap((/** @type {any} */ s) => s.tasks);
  const names = (/** @type {any} */ task) => task.actors.join(', ');
  const columns = readColumns(ast.sections, [...ast.sections.map((/** @type {any} */ s) => s.name ?? ''), ...tasks.flatMap((/** @type {any} */ t) => [t.text, names(t)])]);
  const said = tasks.map((/** @type {any} */ t) => (t.actors.length === 0 ? [] : columns.wrap(names(t))));
  let at = 0;
  const placed = placeColumns(ast.sections.map((/** @type {any} */ s) => ({ name: s.name,
    items: s.tasks.map((/** @type {any} */ t) => [...columns.wrap(t.text), ...said[at++]]) })), columns, top);
  const high = placed.bottom + AXIS_GAP + FACE_R;
  const axis = high + TOP_SCORE * SCORE_STEP + FACE_R + AXIS_GAP / 2;
  const items = placed.items.map((item, i) => ({ ...item, lines: item.lines.slice(0, item.lines.length - said[i].length), actors: said[i] }));
  const width = drawingWidth(placed.right + 2 * MARGIN, title);
  return { type: 'journey', width, height: Math.ceil(tasks.length === 0 ? placed.bottom : axis) + MARGIN, fontSize: FONT_SIZE, title: titleOver(title, width),
    sections: placed.boxes, items,
    stems: items.map((item) => ({ x1: item.x + item.w / 2, y1: item.y + item.h, x2: item.x + item.w / 2, y2: axis })),
    faces: items.flatMap((item, i) => {
      const { score } = tasks[i];
      return score === null ? [] : [{ x: item.x + item.w / 2, score, y: high + (TOP_SCORE - Math.min(TOP_SCORE, Math.max(0, score))) * SCORE_STEP }];
    }),
    axis: items.length === 0 ? null : { x1: MARGIN, y1: axis, x2: placed.right + MARGIN, y2: axis } };
}
