//@ts-check
/**
 * @file The gitGraph grammar → its tree, as Mermaid 11 reads it: one
 * statement a line (`commit`, `branch`, `checkout` or `switch`, `merge`,
 * `cherry-pick`), each with its options in any order, a `title` among them;
 * and the graph they build checked as Mermaid checks it, so a statement
 * Mermaid refuses (a branch written twice, a merge of a branch into itself,
 * a cherry-pick of no commit) is refused here, on its line.
 *
 * `{ title, direction, statements }`, each statement one of
 * `{ kind: 'commit', id, message, type, tags }`,
 * `{ kind: 'branch', name, order }`, `{ kind: 'checkout', name }`,
 * `{ kind: 'merge', name, id, type, tags }` and
 * `{ kind: 'cherry-pick', id, parent, tags }`; what the source leaves out is
 * null (`tags` an empty list).
 */

import { failWith } from '../errors.js';

/** The branch a graph starts on, Mermaid's `gitGraph.mainBranchName`. */
export const MAIN_BRANCH = 'main';

const RE_BLANK = /(?:[\t ]+|%%[^\n\r]*)+/y;
const RE_NEWLINE = /\r?\n/y;
const RE_STRING = /"((?:[^"\\]|\\[^])*)"|'((?:[^'\\]|\\[^])*)'/y;
/** A word: a keyword, or a branch's name (Mermaid's `REFERENCE`). */
const RE_WORD = /\w(?:[-./\w]*[-\w])?/y;
const RE_OPTION = /(id|msg|tag|type|order|parent):/y;
const RE_INT = /0(?![\d.])|[1-9]\d*(?![\d.])/y;
const RE_HEADER = /(?:[\t ]*(LR|TB|BT))?[\t ]*:/y;
const RE_TITLE = /title(?:[\t ]([^\n\r]*?)(?=%%)|[\t ]([^\n\r]*)|(?![-./\w]))/y;
const RE_ACC = /acc(?:Title[\t ]*:[^\n\r]*|Descr(?:[\t ]*:[^\n\r]*|\s*\{[^}]*\}))/y;

/** The words Mermaid reads as keywords, which no bare name is. */
export const GIT_KEYWORDS = new Set(['gitGraph', 'commit', 'branch', 'merge', 'checkout', 'switch', 'cherry-pick',
  'NORMAL', 'REVERSE', 'HIGHLIGHT', 'LR', 'TB', 'BT', 'true', 'false']);
const TYPES = new Set(['NORMAL', 'REVERSE', 'HIGHLIGHT']);

/**
 * What a string's escapes stand for, as Mermaid's reader takes them.
 * @param {string} text
 */
function unescape(text) {
  return text.replace(/\\([^])/g, (_, c) => ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', 0: '\0' })[c] ?? c);
}

/**
 * @param {string[]} lines
 * @param {number} lineOffset
 * @param {string} header
 * @param {unknown} _options
 * @param {Record<string, any>} [config] the diagram's own, whose `gitGraph.mainBranchName` names the first branch
 * @returns {any}
 */
export function parseGitGraph(lines, lineOffset, header, _options, config) {
  const text = [header.slice('gitGraph'.length), ...lines].join('\n');
  let at = 0;
  let line = lineOffset;
  /** @param {RegExp} re */
  const read = (re) => {
    re.lastIndex = at;
    const m = re.exec(text);
    if (m !== null) at += m[0].length;
    return m;
  };
  const lineAt = (/** @type {number} */ from) => {
    const start = text.lastIndexOf('\n', from - 1) + 1;
    const end = text.indexOf('\n', from);
    return text.slice(start, end < 0 ? text.length : end).trim();
  };
  /** @type {(from: number) => never} */
  const refuse = (from) => failWith('mermaid/parse/line', { line: lineAt(from), type: 'gitGraph' }, line);
  const blank = () => { read(RE_BLANK); };
  /** a string's value, or null where none stands */
  const string = () => {
    blank();
    const m = read(RE_STRING);
    if (m === null) return null;
    for (const c of m[0]) if (c === '\n') line++;
    return unescape(m[1] ?? m[2]);
  };
  // the header's colon, and the way the graph runs, which only a colon ends
  const direction = read(RE_HEADER)?.[1] ?? 'LR';
  /** @type {string | null} */
  let title = null;
  /** @type {any[]} */
  const statements = [];
  /** @type {number[]} the line each statement stands on */
  const where = [];
  for (;;) {
    blank();
    if (at >= text.length) break;
    if (read(RE_NEWLINE) !== null) { line++; continue; }
    const start = at;
    const first = line;
    const titled = read(RE_TITLE);
    if (titled !== null) {
      title = (titled[1] ?? titled[2] ?? '').trim();
      eol(start);
      continue;
    }
    const acc = read(RE_ACC);
    if (acc !== null) {
      for (const c of acc[0]) if (c === '\n') line++;
      eol(start);
      continue;
    }
    const word = read(RE_WORD)?.[0];
    /** @type {any} */
    let statement;
    if (word === 'commit' || word === 'merge' || word === 'cherry-pick') {
      statement = word === 'commit' ? { kind: 'commit', id: null, message: null, type: null, tags: [] }
        : word === 'merge' ? { kind: 'merge', name: name(start), id: null, type: null, tags: [] }
          : { kind: 'cherry-pick', id: null, parent: null, tags: [] };
      for (;;) {
        blank();
        const option = read(RE_OPTION)?.[1];
        if (option === undefined) {
          // a commit's message may stand bare
          if (word !== 'commit') break;
          const said = string();
          if (said === null) break;
          statement.message = said;
          continue;
        }
        const allowed = { commit: ['id', 'msg', 'tag', 'type'], merge: ['id', 'tag', 'type'], 'cherry-pick': ['id', 'tag', 'parent'] }[word];
        if (!allowed.includes(option)) refuse(start);
        if (option === 'type') {
          blank();
          const type = read(RE_WORD)?.[0];
          if (type === undefined || !TYPES.has(type)) refuse(start);
          statement.type = type;
          continue;
        }
        const said = string();
        if (said === null) refuse(start);
        if (option === 'tag') statement.tags.push(said);
        else if (option === 'msg') statement.message = said;
        else statement[option] = said;
      }
    }
    else if (word === 'branch') {
      statement = { kind: 'branch', name: name(start), order: null };
      blank();
      const property = read(RE_OPTION)?.[1];
      if (property !== undefined && property !== 'order') refuse(start);
      if (property === 'order') {
        blank();
        const order = read(RE_INT);
        if (order === null) refuse(start);
        statement.order = Number(order[0]);
        if (!Number.isSafeInteger(statement.order)) refuse(start);
      }
    }
    else if (word === 'checkout' || word === 'switch') statement = { kind: 'checkout', name: name(start) };
    else refuse(start);
    eol(start);
    statements.push(statement);
    where.push(first);
  }
  commitGraph(statements, config?.gitGraph, where);
  return { title, direction, statements };

  /** A branch's name: a word that is no keyword, or a string. @param {number} start */
  function name(start) {
    blank();
    const word = read(RE_WORD);
    if (word !== null) {
      if (GIT_KEYWORDS.has(word[0])) refuse(start);
      return word[0];
    }
    const said = string();
    if (said === null) refuse(start);
    return said;
  }

  /** The end of a statement's line: blanks and a comment, then a new line or the end. @param {number} start */
  function eol(start) {
    blank();
    if (at >= text.length) { line++; return; }
    if (read(RE_NEWLINE) === null) refuse(start);
    line++;
  }
}

/**
 * Walk the statements as Mermaid builds its graph, refusing each it refuses.
 * @param {any[]} statements
 * @param {Record<string, any>} [settings]
 * @param {number[]} [lines] each statement's line
 */
export function commitGraph(statements, settings = {}, lines = []) {
  const main = typeof settings?.mainBranchName === 'string' ? settings.mainBranchName : MAIN_BRANCH;
  const branches = [{ name: main, order: Number.isSafeInteger(settings?.mainBranchOrder) ? settings.mainBranchOrder : 0 }];
  /** @type {any[]} */
  const nodes = [];
  /** @type {Map<string, string | number | null>} each branch's last commit */
  const heads = new Map([[main, null]]);
  /** @type {Map<string | number, { branch: string, merge: boolean, parents: (string | number)[], index: number }>} */
  const commits = new Map();
  let branch = main;
  statements.forEach((s, i) => {
    /** @param {string | number} id @param {boolean} merge @param {(string | number)[]} parents */
    const add = (id, merge, parents) => {
      if (commits.has(id)) failWith('mermaid/gitgraph/duplicate-id', { id }, lines[i]);
      const index = nodes.length;
      commits.set(id, { branch, merge, parents, index });
      nodes.push({ branch, index, statement: s, parents: parents.map((parent) => commits.get(parent)?.index) });
      heads.set(branch, id);
    };
    const at = lines[i];
    const head = heads.get(branch) ?? null;
    // a commit no id names is told apart by its place
    const auto = nodes.length;
    if (s.kind === 'commit') add(s.id ?? auto, false, head === null ? [] : [head]);
    else if (s.kind === 'branch') {
      if (heads.has(s.name)) failWith('mermaid/gitgraph/branch-exists', { name: s.name }, at);
      branches.push({ name: s.name, order: s.order ?? branches.length });
      heads.set(s.name, head);
      branch = s.name;
    }
    else if (s.kind === 'checkout') {
      if (!heads.has(s.name)) failWith('mermaid/gitgraph/no-branch', { name: s.name }, at);
      branch = s.name;
    }
    else if (s.kind === 'merge') {
      const other = heads.get(s.name) ?? null;
      if (s.name === branch || (head !== null && other !== null && commits.get(head)?.branch === s.name)) {
        failWith('mermaid/gitgraph/merge-self', { name: s.name }, at);
      }
      if (head === null) failWith('mermaid/gitgraph/no-commit', { name: branch, word: 'merge' }, at);
      if (!heads.has(s.name)) failWith('mermaid/gitgraph/no-branch', { name: s.name }, at);
      if (other === null) failWith('mermaid/gitgraph/no-commit', { name: s.name, word: 'merge' }, at);
      if (other === head) failWith('mermaid/gitgraph/same-head', { name: s.name }, at);
      add(s.id ?? auto, true, [head, other]);
    }
    else {
      const source = s.id === null ? undefined : commits.get(s.id);
      if (source === undefined) failWith('mermaid/gitgraph/pick-unknown', { id: s.id ?? '' }, at);
      if (s.parent !== null && !source.parents.includes(s.parent)) failWith('mermaid/gitgraph/pick-parent', { id: s.id, parent: s.parent }, at);
      if (source.merge && s.parent === null) failWith('mermaid/gitgraph/pick-merge', { id: s.id }, at);
      if (source.branch === branch) failWith('mermaid/gitgraph/pick-here', { id: s.id }, at);
      if (head === null) failWith('mermaid/gitgraph/no-commit', { name: branch, word: 'cherry-pick' }, at);
      add(auto, false, [head, s.id]);
    }
  });
  return { branches: branches.sort((a, b) => a.order - b.order), nodes };
}
