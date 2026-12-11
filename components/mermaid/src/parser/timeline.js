//@ts-check
/**
 * @file Timeline and journey grammars → their trees, as Mermaid 11 reads
 * them: both are lines under a keyword that may name sections, a `title`
 * among them, and a line of neither form is refused, as Mermaid refuses it.
 *
 * A timeline is periods with what happened in each:
 * `{ title, direction, sections: [{ name, periods: [{ text, events }] }] }`.
 * A journey is tasks with a score and who takes part:
 * `{ title, sections: [{ name, tasks: [{ text, score, actors }] }] }`.
 * What stands before the first `section` line is in one whose name is null.
 */

import { failWith } from '../errors.js';
import { RE_ACC_BLOCK, RE_ACC_LINE, accBlockEnd } from '../utils.js';

/** A statement's text up to a `#`, a `:` or a `;`, an entity code (`#59;`) aside. */
const TEXT = '(?:#\\w+;|[^#:;])+';
/** A comment after a statement. */
const COMMENT = '(?:#.*)?$';
const RE_JOURNEY_TITLE = new RegExp(`^title\\s((?:#\\w+;|[^#;])+)${COMMENT}`, 'i');
const RE_JOURNEY_SECTION = new RegExp(`^section\\s(${TEXT})${COMMENT}`, 'i');
/** `Make tea: 5: Me, Cat`: the task, then its score and, after another `:`, who takes part. */
const RE_JOURNEY_TASK = new RegExp(`^(?!section\\s)(${TEXT}):((?:#\\w+;|[^#;])+)${COMMENT}`);

/** A keyword alone on its line, whose text is the next line. */
const RE_JOURNEY_RUNS = /^(?:title|section)$/i;
/** The same in a timeline, or a `:` at a line's end, whose event is the next line. */
const RE_TIMELINE_RUNS = /^(?:title|section)$|:$/i;

/** The way a timeline runs, after its keyword, and what else stands on that line. */
const RE_TIMELINE = /^timeline(?:[ \t]+(LR|TD)\b)?(.*)$/i;
const RE_TIMELINE_TITLE = /^title\s(.+)$/i;
const RE_TIMELINE_SECTION = /^section\s([^:]+)(.*)$/i;
/** A period's text, up to a `:` or a comment, an entity code aside. */
const RE_PERIOD = /^((?:#\w+;|[^#:])+)(.*)$/;
/** One event, up to a `:` before a blank (`: at 12:30 : later` is two). */
const RE_EVENT = /^:\s((?:[^:]|:(?!\s|$))+)/;

/**
 * The statements under a diagram's keyword, each with its line's number:
 * blank, comment and accessibility lines left out.
 * @param {string[]} lines
 * @param {number} lineOffset
 * @param {string} rest what stands after the keyword on its own line
 * @param {RegExp} runs a statement the next line is a part of
 * @param {(line: string, lineNo: number) => void} read
 */
function readStatements(lines, lineOffset, rest, runs, read) {
  const all = [rest, ...lines];
  for (let i = 0; i < all.length; i++) {
    // a line keeps the blanks it ends with, where an event may stand
    let line = all[i].trimStart();
    const lineNo = lineOffset + i;
    // a `%`, or a `#` that opens no entity code, comments its line out
    if (line.trim() === '' || /^(?:%|#(?!\w+;))/.test(line)) continue;
    if (RE_ACC_BLOCK.test(line)) { i = accBlockEnd(all, i); continue; }
    if (RE_ACC_LINE.test(line)) continue;
    while (runs.test(line.trimEnd()) && i + 1 < all.length && all[i + 1].trim() !== '') line = `${line.trimEnd()} ${all[++i].trimStart()}`;
    read(line, lineNo);
  }
}

/**
 * @param {string[]} lines
 * @param {number} lineOffset
 * @param {string} header
 * @returns {{ title: string | null, sections: { name: string | null, tasks: { text: string, score: number | null, actors: string[] }[] }[] }}
 */
export function parseJourney(lines, lineOffset, header) {
  /** @type {string | null} */
  let title = null;
  /** @type {{ name: string | null, tasks: { text: string, score: number | null, actors: string[] }[] }[]} */
  const sections = [];
  readStatements(lines, lineOffset, header.slice('journey'.length), RE_JOURNEY_RUNS, (line, lineNo) => {
    const titled = RE_JOURNEY_TITLE.exec(line);
    if (titled !== null) { title = titled[1].trim() || null; return; }
    const section = RE_JOURNEY_SECTION.exec(line);
    if (section !== null) { sections.push({ name: section[1].trim(), tasks: [] }); return; }
    const task = RE_JOURNEY_TASK.exec(line);
    if (task === null) failWith('mermaid/parse/line', { line: line.trimEnd(), type: 'journey' }, lineNo);
    const [score, actors] = task[2].split(':');
    if (sections.length === 0) sections.push({ name: null, tasks: [] });
    const value = Number(score);
    sections[sections.length - 1].tasks.push({ text: task[1].trim(), score: Number.isFinite(value) ? value : null,
      actors: actors === undefined ? [] : actors.split(',').map((actor) => actor.trim()).filter((actor) => actor !== '') });
  });
  return { title, sections };
}

/**
 * @param {string[]} lines
 * @param {number} lineOffset
 * @param {string} header
 * @returns {{ title: string | null, direction: 'LR' | 'TD', sections: { name: string | null, periods: { text: string, events: string[] }[] }[] }}
 */
export function parseTimeline(lines, lineOffset, header) {
  const [, direction, rest] = /** @type {RegExpExecArray} */ (RE_TIMELINE.exec(header));
  /** @type {string | null} */
  let title = null;
  /** @type {{ name: string | null, periods: { text: string, events: string[] }[] }[]} */
  const sections = [];
  /** @type {{ text: string, events: string[] } | null} the last period, which takes the events after it */
  let period = null;
  readStatements(lines, lineOffset, rest, RE_TIMELINE_RUNS, (line, lineNo) => {
    const titled = RE_TIMELINE_TITLE.exec(line);
    if (titled !== null) { title = titled[1].trim(); return; }
    const section = RE_TIMELINE_SECTION.exec(line);
    const named = section !== null || line.startsWith(':') ? null : RE_PERIOD.exec(line);
    let events = section?.[2] ?? named?.[2] ?? line;
    if (section !== null) sections.push({ name: section[1].trim(), periods: [] });
    if (named !== null) {
      if (sections.length === 0) sections.push({ name: null, periods: [] });
      period = { text: named[1].trim(), events: [] };
      sections[sections.length - 1].periods.push(period);
    }
    while (events !== '' && !events.startsWith('#')) {
      const event = RE_EVENT.exec(events);
      if (event === null || period === null) failWith('mermaid/parse/line', { line: line.trimEnd(), type: 'timeline' }, lineNo);
      if (event[1].trim() !== '') period.events.push(event[1].trim());
      events = events.slice(event[0].length);
    }
  });
  return { title, direction: direction?.toUpperCase() === 'TD' ? 'TD' : 'LR', sections };
}
