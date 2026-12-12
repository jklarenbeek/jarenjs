//@ts-check
/**
 * @file State-diagram grammar (`stateDiagram-v2`) → state AST. Models
 * the finite state machine faithfully: states, transitions
 * (`A --> B : label`), the `[*]` start/end pseudo-states, `state "x" as
 * s` descriptions and `s : desc` labels. This is the AST the flagship
 * `state ⇄ workflow` JSLT projection consumes.
 *
 * A transition carries its verbatim `label` — what renderers draw and
 * `toMermaid` prints — plus the label's UML reading, parsed into
 * `event [guard] / effect` parts (each null when absent). A label that
 * fits no UML pattern reads whole as the event, so plain labels keep
 * their historical meaning byte for byte.
 *
 * Composite states (`state Foo { … }`, the `{` on the head's line or a
 * later one) stay in a flat table with parent ids on both states and
 * transitions, at arbitrary nesting depth.
 */

import { failWith } from '../errors.js';
import { commentStart, directionOf, firstToken } from '../utils.js';

/**
 * Read a transition label's UML parts: `event [guard] / effect`, every
 * part optional. The first `[` opens the guard (nesting counted), and
 * the effect starts at the first `/` after the guard (or the first `/`
 * at all when there is none). Anything that breaks the pattern — an
 * unmatched `[`, or text between `]` and `/` — reads whole as the
 * event, which is exactly the historical meaning of a plain label.
 * @param {string|null} label
 * @returns {{ event: string|null, guard: string|null, effect: string|null }}
 */
function parseTransitionLabel(label) {
  const part = (s) => {
    const t = s.trim();
    return t === '' ? null : t;
  };
  if (label === null) return { event: null, guard: null, effect: null };
  const open = label.indexOf('[');
  if (open === -1) {
    const slash = label.indexOf('/');
    if (slash === -1) return { event: part(label), guard: null, effect: null };
    return { event: part(label.slice(0, slash)), guard: null, effect: part(label.slice(slash + 1)) };
  }
  let depth = 0;
  let close = -1;
  for (let i = open; i < label.length; i++) {
    if (label[i] === '[') depth++;
    else if (label[i] === ']') {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close === -1) return { event: part(label), guard: null, effect: null };
  const after = label.slice(close + 1);
  const slash = after.indexOf('/');
  const between = slash === -1 ? after : after.slice(0, slash);
  if (between.trim() !== '') return { event: part(label), guard: null, effect: null };
  return {
    event: part(label.slice(0, open)),
    guard: part(label.slice(open + 1, close)),
    effect: slash === -1 ? null : part(after.slice(slash + 1)),
  };
}
/** `state "long description" as id`. */
const RE_STATE_AS = /^state\s+"([^"]*)"\s+as\s+(\S+)\s*$/;
/**
 * A label's, a description's or a note's text as Mermaid's lexer reads it
 * after its `:`: up to a `;`, which ends it (an entity code's aside, which
 * Mermaid reads as the character it codes); what follows the `;` reads on
 * as names (`A --> B : x;y` is the label `x` and a state `;y`).
 */
const TEXT = '(?:#[A-Za-z0-9]+;|[^;])*';
/** `id : description`, the id's `:::class` dropped, and what follows a `;` that ends the description. */
const RE_STATE_DESC = new RegExp(`^(\\S+?)(?::::[\\w;-]+)?\\s*:(?!::)\\s*(${TEXT})(.*)$`);

/**
 * The body of a state name as Mermaid's state lexer reads one
 * (`[^:\n\s\-{]+`): no `-` or `{` (so `A-->B` reads `A`, `B`, and
 * `run-a --> b` and `a{b --> c` read as no transition), a `"` anywhere but
 * first (`a"b`), and a `;` anywhere: Mermaid ends no statement at a `;`,
 * so `B;`, `;a`, `a;b` and a lone `;` are each a state's name.
 */
const NAME = '[^\\s:"{-][^\\s:{-]*';
/** A state name in a line holding `-->`, `[*]` or a `NAME`, its `:::class` optional (a class's name may hold a `;`, as a name may). */
const STRICT_ID = `(\\[\\*\\]|${NAME})(?::::[\\w;-]+)?`;
/** Sticky: one transition, `From --> To`, its label (`: …` up to a `;` or the end of the line) optional. */
const RE_TRANSITION_AT = new RegExp(`${STRICT_ID}\\s*-->\\s*${STRICT_ID}(?:\\s*:(?!::)(${TEXT}))?`, 'y');
/** Sticky: one state named on its own in a line holding `-->`, ended by a blank or the end of the line. */
const RE_STATE_AT = new RegExp(`${STRICT_ID}(?=\\s|$)`, 'y');
/**
 * A state name after `state` on a line without `-->`: the head's run, which
 * may also hold a `-`, a `"` past its first character and a `;` (`state
 * run-a` declares `run-a`, as Mermaid reads it).
 */
const LONE_ID = '(\\[\\*\\]|[^\\s:"-](?:(?:(?!-->)[^\\s:])*[^\\s:-])?)(?::::[\\w;-]+)?';
/**
 * Sticky: one state named on its own in a line without `-->`, a name as a
 * line holding `-->` writes it: Mermaid's lexer reads a `-` or a `{` as no
 * character of a name (`run-a` and `a{b` alone on a line are refused).
 */
const RE_LONE_STATE_AT = new RegExp(`${STRICT_ID}(?=\\s|$)`, 'y');
/**
 * Sticky: a state named after another statement on its line and described
 * there, its `:::class` optional and apart or not (`a --> b c : x`,
 * `a b :::k : x`): the description runs up to a `;` or the end of the line,
 * `-->` and all, as Mermaid reads it.
 */
const RE_DESCRIBED_AT = new RegExp(`${STRICT_ID}(?:\\s*:::[\\w;-]+)?\\s*:(?!::)(${TEXT})`, 'y');
/** A whole state name as a line holding `-->` writes it, `[*]` aside. */
const RE_NAME = new RegExp(`^${NAME}$`);
/**
 * A description as Mermaid's lexer reads one after its `:`, `-->` and all: no
 * `;` (which ends it) but an entity code's, and no `:` beside another `:` or
 * ending it (`t:a:::c --> b` and `a: --> a:` it refuses).
 */
const RE_DESCRIPTION = /^(?:#[A-Za-z0-9]+;|[^:;]|:[^:;])+$/;
/** A quoted `state "…"` label at the start of a line, which keeps a `%%` it holds. */
const RE_QUOTED_HEAD = /^state\s+"[^"]*"/;
/** `state X <<choice>>` (the fork/join/choice kind is not kept), `state X:::class <<fork>>`, and what follows it on its line (`<<fork>>;` a state `;`). */
const RE_STATE_DECL = new RegExp(`^state\\s+${LONE_ID}\\s+<<\\w+>>\\s*(.*)$`);
/** A composite head that names a kind: `state X <<choice>>`, its id and its kind. */
const RE_STEREOTYPE_HEAD = /^state\s+(\S+?)(?::::\S+)?\s+<<(\w+)>>$/;
/** `state X` or `state X:::class` with nothing after it, which Mermaid reads as no state. */
const RE_STATE_PLAIN = new RegExp(`^state\\s+${LONE_ID}$`);
/** Lines Mermaid reads as styling or accessibility text, which this tree does not keep. */
const RE_DIRECTIVE = /^(?:classDef|class|style|click|accTitle|accDescr)(?=[\s:{]|$)/;
/** A note line: `note left of A : text`, a block up to `end note`, or `note "text" as N`. */
const RE_NOTE_LINE = /^note\s/i;
/** A note that opens a block: `note left of A` / `note right of A` with no `:`. */
const RE_NOTE_BLOCK = /^note\s+(left|right)\s+of\s+([^:]+)$/i;
/** A one-line note: a `:` text, or a floating `note "text" as N`. */
const RE_NOTE_ONE_LINE = /^note\s+(?:(?:left|right)\s+of\s+[^:]+:|")/i;
/** A one-line note: its side, its state, its text up to a `;` that ends it, and what follows that `;` (`: n;B` reads the state `;B`). */
const RE_NOTE_TEXT_END = new RegExp(`^note\\s+(left|right)\\s+of\\s+([^:]+):(?!:)(${TEXT})(.*)$`, 'i');
/** What closes a block note; a statement may follow it on the same line (`end note;` a state `;`). */
const RE_END_NOTE = /^end note\b/i;
/** `hide empty description`, and what follows it on its line. */
const RE_HIDE_EMPTY = /^hide empty description\b(.*)$/i;

/**
 * Read a statement holding `-->` as Mermaid does: transitions and lone
 * state names follow one another, separated by blanks (`A --> B C --> D` is
 * two transitions, `A B --> C` a state and a transition), and a label runs to
 * the end of the line, as does a description of a state named after another
 * item (`A --> B C : x` is a transition and the state `C` described `x`). A
 * line holding `-->` names its states as Mermaid's lexer reads them
 * (`NAME`); a line without one names them as `RE_LONE_STATE_AT` does.
 * @param {string} line
 * @returns {{ from?: string, to?: string, label?: string|null, state?: string, rest?: string }[] | null}
 *   null when a piece of the line reads as neither; a label or a description
 *   a `;` ends is followed by `{ rest }`, the line from that `;` on, which
 *   Mermaid's lexer reads afresh
 */
function transitionsOf(line) {
  const arrow = line.includes('-->');
  const transitionAt = arrow ? RE_TRANSITION_AT : null;
  const stateAt = arrow ? RE_STATE_AT : RE_LONE_STATE_AT;
  const out = [];
  let at = 0;
  while (at < line.length) {
    while (line.charCodeAt(at) === 0x20 || line.charCodeAt(at) === 0x09) at++;
    if (at >= line.length) break;
    if (transitionAt !== null) transitionAt.lastIndex = at;
    const tr = transitionAt === null ? null : transitionAt.exec(line);
    if (tr !== null) {
      at = /** @type {RegExp} */ (transitionAt).lastIndex;
      // a `:` the `;` ends at once opens no label, which Mermaid refuses (`A --> B :;`)
      if (tr[3] === '' && line[at] === ';') return null;
      out.push({ from: tr[1], to: tr[2], label: tr[3] === undefined ? null : tr[3].trim() });
      if (line[at] === ';') return [...out, { rest: line.slice(at) }];
      continue;
    }
    if (out.length > 0) {
      RE_DESCRIBED_AT.lastIndex = at;
      const described = RE_DESCRIBED_AT.exec(line);
      if (described !== null) {
        // a description of blanks reads empty (`c : ;`); one of no character at all is refused
        const text = described[2].trim();
        if (described[2] === '' || (text !== '' && !RE_DESCRIPTION.test(text))) return null;
        out.push({ state: described[1], label: text });
        at = RE_DESCRIBED_AT.lastIndex;
        if (line[at] === ';') return [...out, { rest: line.slice(at) }];
        continue;
      }
    }
    stateAt.lastIndex = at;
    const st = stateAt.exec(line);
    if (st === null) return null;
    out.push({ state: st[1] });
    at = stateAt.lastIndex;
  }
  return out;
}

/**
 * A statement that opens a composite state and what follows its `{` on the
 * line, which reads inside it (`state x { y --> z }`): the head, a quoted
 * `state "…" as X` or a name without a `{`, with an optional `<<kind>>`,
 * as Mermaid's lexer reads a head up to its `{`.
 */
const RE_OPEN_COMPOSITE = /^(state\s+(?:"[^"]*"\s+as\s+[^\s{]+|[^\s{"]+)(?:\s+<<\w+>>)?)\s*\{(.*)$/;

/**
 * Where a `}` closes the composite state a statement stands in, as Mermaid's
 * lexer reads one: a `}` that opens a token (the start, or after a blank;
 * `y }`, `}a`), outside quotes and before any description or label, whose
 * `:` reads to the end of the line (`y : d }` keeps its `}`); -1 where none
 * does (`z}` is a name).
 * @param {string} line
 * @returns {number}
 */
function closingBraceAt(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === ':') {
      // a `:::class` or `::` is no description's `:`
      if (line[i + 1] !== ':') return -1;
      i += line.startsWith(':::', i) ? 2 : 1;
    }
    else if (ch === '}' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) return i;
  }
  return -1;
}

/** A line Mermaid's lexer reads to its end as styles, a `#` in it a colour's. */
const RE_STYLE_LINE = /^(?:style|classDef)\s/;

/**
 * Where a `#` comment starts on a state line, as Mermaid's lexer reads one:
 * a `#` that opens a token (the line's first character, or after a blank),
 * outside quotes and before a lone `:`, which opens a label or a description
 * whose `#` is text (`a --> b : x #y`); a `#` inside a name is the name's
 * (`a#b`). -1 when the line holds none.
 * @param {string} line
 * @returns {number}
 */
function hashCommentStart(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === ':') {
      if (!line.startsWith(':::', i)) return -1;
      i += 2;
    }
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return i;
  }
  return -1;
}

/** First words a line of its own does not read as a state name. */
const KEYWORDS = new Set(['state', 'note', 'direction', 'classDef', 'class', 'style', 'click',
  'accTitle', 'accDescr', 'hide', 'scale']);

/**
 * How a state with no transition and no label is declared: its name on a
 * line of its own, as Mermaid reads it, or `state "X" as X` where the name
 * alone would read as a keyword or as something else (Mermaid, and this
 * reader, read `state X` with no `{` after it as no state at all).
 * @param {string} id
 * @returns {string}
 */
export function stateDeclaration(id) {
  const one = KEYWORDS.has(id) ? null : transitionsOf(id);
  if (one !== null && one.length === 1 && one[0].state === id) return id;
  return id.includes('"') ? `state ${id}` : `state "${id}" as ${id}`;
}

/**
 * The line after `lines[at]` that opens with the `{` of a composite state,
 * past blank and comment lines; -1 when the next line with a statement does
 * not open with one, or an empty line stands before it, as Mermaid reads it
 * once it has removed its comments (each with the blank lines just before
 * it): `state X`, an empty line, `{` is refused, a line of blanks or a
 * comment between them reads.
 * @param {string[]} lines
 * @param {number} at
 * @param {boolean[]} removed which lines Mermaid removes before it reads them
 * @returns {number}
 */
function braceLineAfter(lines, at, removed) {
  let empty = false;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (removed[i] === true || line.startsWith('%%')) { empty = false; continue; }
    if (line === '') { empty ||= lines[i] === ''; continue; }
    return line.startsWith('{') && !empty ? i : -1;
  }
  return -1;
}

/** The longest parent chain walked to decide whether a re-declared state is an ancestor. */
const MAX_ANCESTOR_WALK = 1000;

/**
 * @param {string[]} lines
 * @param {number} [lineOffset] absolute line number of `lines[0]`
 * @param {boolean[]} [removed] which lines Mermaid removes before it reads
 *   them (its `%%` comments), which reach this reader blank
 * @returns {object}
 */
export function parseState(lines, lineOffset = 0, removed = []) {
  /** @type {Map<string, { id: string, label: string }>} */
  const stateMap = new Map();
  const order = [];
  const transitions = [];
  /** @type {string | null} the way the drawing runs, where a line outside every composite says */
  let direction = null;
  /** @type {string[]} */
  const parentStack = [];
  /** @type {number[]} the line each composite still open opened on */
  const openedOn = [];

  // A state cannot sit inside itself or inside one of its own descendants:
  // re-declaring an ancestor from within keeps it where it was. Only a state
  // that already exists can be an ancestor, and the walk up from the new
  // parent is bounded, so hostile nesting costs linear time; a chain longer
  // than any real diagram is refused as if it contained the state.
  const insideItself = (id, under) => {
    let at = under;
    for (let steps = 0; at !== undefined; at = stateMap.get(at)?.parent) {
      if (at === id || ++steps > MAX_ANCESTOR_WALK) return true;
    }
    return false;
  };
  const ensure = (id, label, declaration = false) => {
    if (id === '[*]') return;
    let st = stateMap.get(id);
    if (st === undefined) {
      // a new state cannot be an ancestor of anything yet
      st = { id, label: label ?? id,
        ...(parentStack.length ? { parent: parentStack.at(-1) } : {}) };
      stateMap.set(id, st);
      order.push(id);
      return;
    }
    if (label != null) st.label = label;
    if (declaration && parentStack.length && !insideItself(id, parentStack.at(-1))) {
      st.parent = parentStack.at(-1);
    }
  };

  /**
   * Open a composite state: the state its `state …` head names (a
   * `state "description" as X` head names X), whose `{` follows the head.
   * @param {string} head the opener without its `{`
   * @param {number} lineNo the line it opens on
   */
  const openComposite = (head, lineNo) => {
    // a choice, fork or join holds no states: Mermaid refuses its `{`
    const kind = RE_STEREOTYPE_HEAD.exec(head);
    if (kind !== null) failWith('mermaid/state/stereotype-composite', { id: kind[1], kind: kind[2] }, lineNo);
    const sa = RE_STATE_AS.exec(head);
    const id = sa !== null ? sa[2] : head.slice('state '.length).trim().split(/\s+/)[0];
    ensure(id, sa !== null ? sa[1] : null, true);
    parentStack.push(id);
    openedOn.push(lineNo);
  };
  const closeComposite = () => {
    parentStack.pop();
    openedOn.pop();
  };

  /**
   * Read one statement.
   * @param {string} line
   * @param {number} lineNo
   */
  const read = (line, lineNo) => {
    // a `}` outside every composite is a state's name, and so is `end`
    // anywhere, as Mermaid reads them
    if (line === '}' && parentStack.length > 0) { closeComposite(); return; }
    // a `{` that follows no `state X` (on its line or the next) opens
    // nothing, and Mermaid refuses it, where it was read as a state `{`
    if (line.startsWith('{')) failWith('mermaid/state/brace-unopened', {}, lineNo);

    const sa = RE_STATE_AS.exec(line);
    if (sa !== null) { ensure(sa[2], sa[1], true); return; }

    const decl = RE_STATE_DECL.exec(line);
    if (decl !== null) {
      if (decl[1] !== '[*]') ensure(decl[1], null, true);
      // what follows the kind reads as the statements after it (`state a <<fork>> b`)
      if (decl[2] !== '') readText(decl[2], lineNo);
      return;
    }
    // any other `state` line Mermaid's grammar reads as words it drops,
    // declaring nothing (`state X`, `state a b`, `state a : d`, `state a --> b`)
    if (line.startsWith('state ')) return;

    if (RE_DIRECTIVE.test(line)) return;
    const hide = RE_HIDE_EMPTY.exec(line);
    if (hide !== null) {
      if (hide[1].trim() !== '') readText(hide[1].trim(), lineNo);
      return;
    }

    // a name and a lone `:` open a description that runs to the end of the
    // statement, `-->` and all: `t:a --> t:b` is the state `t` described
    // `a --> t:b`, as Mermaid reads it
    const described = line.includes('-->') ? RE_STATE_DESC.exec(line) : null;
    if (described !== null && (described[1] === '[*]' || RE_NAME.test(described[1])) && RE_DESCRIPTION.test(described[2])) {
      // a description of `[*]`, Mermaid's start or end, which this tree keeps no state for
      if (described[1] !== '[*]') ensure(described[1], described[2].trim());
      if (described[3] !== '') readRest(described[3], lineNo);
      return;
    }

    if (line.includes('-->')) {
      const read = transitionsOf(line);
      // a transition no form reads is refused, as Mermaid refuses it, where
      // it was dropped without a word
      if (read === null) failWith('mermaid/state/transition', { line }, lineNo);
      for (const item of read) {
        if (item.rest !== undefined) { readRest(item.rest, lineNo); continue; }
        if (item.state !== undefined) { ensure(item.state, item.label ?? null); continue; }
        const { from, to } = /** @type {{ from: string, to: string }} */ (item);
        ensure(from, null);
        ensure(to, null);
        const label = item.label === '' ? null : item.label ?? null;
        const parts = parseTransitionLabel(label);
        transitions.push({
          from,
          to,
          label,
          event: parts.event,
          guard: parts.guard,
          effect: parts.effect,
          parent: parentStack.length ? parentStack[parentStack.length - 1] : null,
        });
      }
      return;
    }


    // a state named on its own line declares it, and so does each of
    // several names on one (`y z`), as Mermaid reads them; a line of words
    // that opens with a keyword (`direction LR`, `hide empty description`) is that keyword's
    const named = transitionsOf(line);
    if (named !== null && (named.length === 1 || (named.length > 1 && !KEYWORDS.has(firstToken(line))))) {
      for (const item of named) {
        if (item.rest !== undefined) readRest(item.rest, lineNo);
        else ensure(/** @type {string} */ (item.state), item.label ?? null, true);
      }
      return;
    }

    const sd = RE_STATE_DESC.exec(line);
    if (sd !== null && (sd[1] === '[*]' || RE_NAME.test(sd[1]))) {
      // a `:` the `;` ends at once opens no description, which Mermaid refuses (`A :;`)
      if (sd[2] === '' && sd[3] !== '' && line[line.length - sd[3].length - 1] === ':') {
        failWith('mermaid/state/statement', { line }, lineNo);
      }
      if (sd[1] !== '[*]') ensure(sd[1], sd[2].trim());
      if (sd[3] !== '') readRest(sd[3], lineNo);
      return;
    }
    // a line no form reads is refused, as Mermaid refuses it, where it was
    // dropped without a word (`run-a`, `a{b : c`, `a - b`); a line that opens
    // with a keyword is that keyword's
    if (!KEYWORDS.has(firstToken(line))) failWith('mermaid/state/statement', { line }, lineNo);
    // a composite's own direction is not drawn
    if (parentStack.length === 0) direction = directionOf(line) ?? direction;
  };

  /**
   * Read one line's statements, a composite opened and closed on it in
   * turn: `state X {` opens X and what follows its `{` reads inside it, and a
   * `}` that opens a token closes the composite open there, what follows it
   * reading after (`state x { y --> z } w`), as Mermaid's lexer reads them.
   * @param {string} line
   * @param {number} lineNo
   */
  const readLine = (line, lineNo) => {
    let rest = line;
    while (rest !== '') {
      const open = RE_OPEN_COMPOSITE.exec(rest);
      if (open !== null) {
        openComposite(open[1], lineNo);
        rest = open[2].trim();
        continue;
      }
      const close = parentStack.length > 0 ? closingBraceAt(rest) : -1;
      if (close === -1) break;
      const before = rest.slice(0, close).trim();
      if (before !== '') read(before, lineNo);
      closeComposite();
      rest = rest.slice(close + 1).trim();
    }
    if (rest !== '') read(rest, lineNo);
  };

  /**
   * Read what follows the `;` that ended a label, a description or a note's
   * text, as Mermaid's lexer reads it: the `;` opens a name (`;`, `;y`), and
   * what follows that name reads as a line of its own does — a keyword, a
   * comment, a note, a `}` (`A --> B : x; }` closes the composite) — unless
   * it continues the name's own statement (`;y --> z`, `;y : d`).
   * @param {string} rest - from the `;` on
   * @param {number} lineNo
   */
  const readRest = (rest, lineNo) => {
    const name = /** @type {RegExpExecArray} */ (/^[^\s:{-]+/.exec(rest))[0];
    const after = rest.slice(name.length).trimStart();
    if (after.startsWith('-->') || (after.startsWith(':') && !after.startsWith(':::'))) {
      readLine(rest, lineNo);
      return;
    }
    read(name, lineNo);
    if (after !== '') readText(after, lineNo);
  };

  /** @type {{ lineNo: number, side: string, of: string, lines: string[] } | null} the block note still open, and where it opened */
  let noteOpen = null;
  /** @type {{ text: string, for: string, side: 'left' | 'right' }[]} */
  const notes = [];
  // a note declares the state it names, as Mermaid reads it; one that names
  // none a line can write (`[*]`, two words) says nothing
  const note = (/** @type {string} */ side, /** @type {string} */ of, /** @type {string} */ text) => {
    const id = of.trim();
    if (id === '[*]' || !RE_NAME.test(id)) return;
    ensure(id, null);
    if (text !== '') notes.push({ text, for: id, side: side.toLowerCase() === 'left' ? 'left' : 'right' });
  };
  let inDescription = false;

  /**
   * A line's text with its comments cut, as Mermaid's lexer reads them: a
   * `%%` outside a quoted `state "…"` label, and a `#` that opens a token
   * (`#a --> b`, `a --> b #c`), but on a `style` or `classDef` line, whose
   * colours keep theirs (`fill: #f00`).
   * @param {string} line
   * @returns {string}
   */
  const uncommented = (line) => {
    const quoted = RE_QUOTED_HEAD.exec(line)?.[0].length ?? 0;
    const comment = commentStart(line.slice(quoted));
    let out = comment === -1 ? line : line.slice(0, quoted + comment).trim();
    if (!RE_STYLE_LINE.test(out)) {
      const hash = hashCommentStart(out);
      if (hash !== -1) out = out.slice(0, hash).trim();
    }
    return out;
  };

  /**
   * Read a note line or an accessible description's opening, if the line is
   * one: a block note opens until `end note`, a one-line note's text ends at
   * a `;` and what follows reads on (`: n;B`).
   * @param {string} line
   * @param {number} lineNo
   * @returns {boolean} whether the line was one
   */
  const noteOrDescription = (line, lineNo) => {
    if (RE_NOTE_LINE.test(line)) {
      const block = RE_NOTE_BLOCK.exec(line);
      if (block !== null) noteOpen = { lineNo, side: block[1], of: block[2], lines: [] };
      else if (!RE_NOTE_ONE_LINE.test(line)) {
        failWith('mermaid/state/note', { line }, lineNo);
      }
      const said = RE_NOTE_TEXT_END.exec(line);
      if (said !== null) {
        note(said[1], said[2], said[3].trim());
        if (said[4] !== '') readRest(said[4], lineNo);
      }
      return true;
    }
    // a multi-line accessible description: `accDescr {` up to `}`
    if (/^accDescr\s*\{/.test(line)) {
      inDescription = !line.includes('}');
      return true;
    }
    return false;
  };

  /**
   * Read text that stands where a line starts, Mermaid's lexer reading it
   * afresh: its comments cut, then a note, or its statements.
   * @param {string} text
   * @param {number} lineNo
   */
  const readText = (text, lineNo) => {
    const line = uncommented(text);
    if (line === '' || noteOrDescription(line, lineNo)) return;
    readLine(line, lineNo);
  };
  for (let li = 0; li < lines.length; li++) {
    let line = lines[li].trim();
    const lineNo = lineOffset + li + 1;
    // a note's text is its own: a one-line note ends at its line, a block
    // note at `end note`, and a statement may follow that on its line
    if (noteOpen !== null && !RE_END_NOTE.test(line)) {
      if (removed[li] !== true) noteOpen.lines.push(line);
      continue;
    }
    if (line === '' || line.startsWith('%%')) continue;
    if (noteOpen !== null) {
      note(noteOpen.side, noteOpen.of, noteOpen.lines.join('\n').trim());
      noteOpen = null;
      line = line.slice('end note'.length).trim();
      if (line === '') continue;
    }
    if (inDescription) { inDescription = !line.includes('}'); continue; }
    line = uncommented(line);
    if (line === '' || noteOrDescription(line, lineNo)) continue;
    // `state X` (or `state "…" as X`) whose `{` opens a later line, with
    // only comment lines between, opens X as `state X {` does
    const brace = RE_STATE_PLAIN.test(line) || RE_STATE_AS.test(line) ? braceLineAfter(lines, li, removed) : -1;
    if (brace !== -1) {
      openComposite(line, lineNo);
      li = brace;
      line = lines[li].trim().slice(1).trim();
      if (line === '') continue;
    }
    readLine(line, lineOffset + li + 1);
  }
  if (noteOpen !== null) failWith('mermaid/state/unclosed-note', {}, noteOpen.lineNo);
  // a composite no `}` closes is refused, as Mermaid refuses it
  if (parentStack.length > 0) {
    failWith('mermaid/state/composite-unclosed', { id: /** @type {string} */ (parentStack.at(-1)) }, /** @type {number} */ (openedOn.at(-1)));
  }

  return { ...(direction === null ? {} : { direction }), states: order.map((id) => stateMap.get(id)), transitions,
    ...(notes.length === 0 ? {} : { notes }) };
}
