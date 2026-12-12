//@ts-check
/**
 * @file Class-diagram grammar → class AST. Supports `class Foo { … }`
 * bodies (`class Foo["label"]` sets the label), `Foo : +member` line form,
 * relations (`<|--`, `*--`, `o--`, `-->`, `..>`, `..|>`, the lollipop
 * `()--`, …; blanks around the operator optional) with optional quoted
 * cardinalities on either side and an optional `: label`, a class's generic
 * (`Foo~T~`, named `Foo` wherever it is written, the first one written kept
 * as `generic`; one nested in a bare name is refused, as Mermaid refuses it,
 * and a backtick-quoted name keeps the first two parts its `~`s split it
 * into, as Mermaid does: `` `Grid~List~int~~` `` is `Grid` of `List`), and `click`
 * statements (a link or a call, with the tooltip text); a class's
 * `<<annotation>>`s (a body line `<<any text>>`, a head's `class A
 * <<interface>>`, a statement `<<interface>> A`) are kept as `annotations`,
 * in the order written, and are no members. A bare name that opens with a
 * keyword of Mermaid's class lexer (`note`, `link`, `_self`) or holds an
 * entity code, a relation label holding a `:` and an annotation after a
 * `:::style` are refused, as Mermaid refuses each. Geometry-free: members
 * and relations preserve declaration order.
 */

import { collectBraceBody, commentStart, directionOf } from '../utils.js';
import { readNodeClick } from './click.js';
import { failWith } from '../errors.js';

/**
 * Sticky: a relation operator — a `--` or `..` line with an optional end
 * mark on each side (`<|`, `*`, `o`, `<`, `()` before it; `|>`, `*`, `o`,
 * `>`, `()` after it). An `o` mark stands next to a blank (or a cardinality
 * after the line), so the `o` that ends a name (`Fooo--Bar`) stays the name's.
 */
const RE_OPERATOR_AT = /(?:<\||\(\)|\*|<|(?<=\s)o)?(?:--|\.\.)(?:\|>|\(\)|\*|>|o(?=[\s"]))?/y;
/** A class name: a backtick-quoted name, or words Mermaid joins without their blanks. */
const NAME = '(`[^`]+`|[^\\s"`:;<>*|()-]+(?:\\s+[^\\s"`:;<>*|()-]+)*)';
/** What stands before the operator: the name and an optional quoted cardinality. */
const RE_FROM = new RegExp(`^${NAME}(?:\\s*"([^"]*)")?$`);
/** What follows the operator: an optional quoted cardinality, the name, an optional `: label`. */
const RE_TO = new RegExp(`^(?:"([^"]*)"\\s*)?${NAME}(?:\\s*:\\s*(.*))?$`);
/** `ClassName : member` line form. */
const RE_MEMBER_LINE = /^(\S+)\s*:\s*(.+)$/;
/** A class annotation on a body line of its own, any text in it: `<<interface>>`, `<<enumeration>>`. */
const RE_ANNOTATION = /^<<.*>>$/;
/**
 * An annotation outside a body, in a class statement's head (`class A
 * <<interface>>`) or a statement of its own (`<<interface>> A`): one word
 * of Mermaid's lexer between the marks, then the class it annotates.
 */
const RE_ANNOTATION_WORD = /^<<\s*(\w+|[\u0080-\uffff])\s*>>\s*(.*)$/;
/**
 * A statement's word where a relation or a member line names a class, which
 * Mermaid's lexer reads as no statement there: `direction`, `accTitle` and
 * `accDescr` name a class (`direction --> B`, `direction : x`), and the
 * others are refused as names (`note --> B`, `style : x`).
 */
const RE_WORD_AS_NAME = /^(?:note|classDef|cssClass|style|link|callback|direction|namespace|accTitle|accDescr)\s*(?:"[^"]*"\s*)?(?:<\||<|\*|o|\(\))?(?:--|\.\.)|^(?:note|classDef|cssClass|style|link|callback|direction|namespace)\s*:/;

/**
 * The words a class statement takes as a class's name (`class style`) and
 * Mermaid's lexer reads as a statement where a relation or a member line
 * names one (`B --> style`); backticks spell them (`` `style` ``).
 */
export const RE_STATEMENT_WORD = /^(?:style|classDef|namespace)\b/;

/** What may hold a `:` Mermaid reads in a class statement's head: a backtick name, a quoted label, a `:::style`. */
const RE_HEAD_COLON_HOLDER = /`[^`]*`|"[^"]*"|:::[\w-]+/g;

/** What may hold one in a `Name : member` line: a backtick name, a `:::style` (a quoted member keeps none). */
const RE_MEMBER_COLON_HOLDER = /`[^`]*`|:::[\w-]+/g;

/**
 * Refuse a `:` Mermaid reads in no class statement: one in a class
 * statement's head (`class A : x`), and a second in a `Name : member` line
 * (`A : +x:int`, `A : "x:y"`), whose member takes none, where the class read
 * a name or a member holding it; a member in a class's body keeps its `:`s.
 * @param {string} text the head, or the member line
 * @param {number} colons how many the text may hold
 * @param {RegExp} holders what may hold a `:` Mermaid reads
 * @param {string} line
 * @param {number} lineNo
 */
function refuseColon(text, colons, holders, line, lineNo) {
  const masked = text.replace(holders, (held) => '_'.repeat(held.length));
  if (masked.split(':').length - 1 > colons) failWith('mermaid/class/colon', { line }, lineNo);
}

/** A class statement's word, a word of its own. */
const RE_CLASS_STATEMENT = /^class\s/;

/** A namespace's head, `namespace N {` or `namespace N["label"] {`, with what follows its `{`. */
const RE_NAMESPACE_OPEN = /^namespace\s+(`[^`]+`|[^\s[{`][^[{`]*?)\s*(?:\["([^"]*)"\])?\s*\{(.*)$/;

/** A note, `note "text"` or `note for A "text"`, up to its closing `"` or the end of its first line. */
const RE_NOTE = /^note\b\s*(?:for\s+(`[^`]+`|[^\s"`][^"`]*?)\s*)?"([^"]*)("?)$/;

/** Lines Mermaid reads as styling, links or grouping, which this tree does not keep. */
const RE_DIRECTIVE = /^(?:note|classDef|cssClass|style|link|callback|direction|namespace|accTitle|accDescr)(?=[\s:{<]|$)|^\}$/;

/**
 * A bare word Mermaid's class lexer reads as a keyword where a name starts,
 * not as the name (`note`, `link`, `_self`; `notes`, `A_self` are names).
 */
export const RE_KEYWORD_NAME = /^(?:cssClass|callback|link|click|note|href|_self|_blank|_parent|_top)\b/;

/**
 * A keyword of Mermaid's class lexer where a later word of a bare name starts,
 * after a character that ends a word (`A-note`, `énote`, `x._self`), which
 * it reads as that keyword there; `A_note`, `A-notes` and `A-NOTE` are words.
 */
export const RE_INNER_KEYWORD = /[^\w~`](cssClass|callback|link|click|note|href|_self|_blank|_parent|_top)(?!\w)/;

/** A keyword the lexer reads where a bare name's generic starts (`A~note~`). */
export const RE_GENERIC_KEYWORD = /^(cssClass|callback|link|click|note|href)(?!\w)/;

/** An entity code (`#59;`), which Mermaid's class lexer reads in no bare name. */
const RE_ENTITY_CODE = /#\w+;/;

/**
 * A name as the tree keeps it, as Mermaid reads it, its generic (if any)
 * written `Name~T~` after it: a backtick-quoted name without its backticks,
 * split at its `~`s with the first two parts kept (`` `Grid~List~int~~` `` is
 * `Grid` of `List`); words without the blanks between them, each empty `~~`
 * dropped (`A~~B~~` is `AB`), a generic keeping its own (`A~T note~`). A bare name that opens with a keyword of
 * Mermaid's lexer, or holds an entity code before its generic, is refused, as
 * Mermaid refuses it; backticks spell either (`` `#110;ote` ``, `` `_self` ``,
 * `` `A#59;` ``).
 * @param {string} name
 * @param {number} lineNo the line it is written on
 * @param {string} line the line, for a refusal
 * @param {boolean} [statement] whether a class statement names it, which
 *   takes a statement's word as a name (`class style`)
 * @returns {string}
 */
function className(name, lineNo, line, statement = false) {
  if (name.startsWith('`')) {
    const close = name.indexOf('`', 1);
    // a backtick no other closes stays as written
    if (close === -1) return name;
    const text = backtickText(name.slice(1, close), name, lineNo) + name.slice(close + 1);
    if (text.indexOf('~') <= 0) return text;
    const [base, generic] = text.split('~');
    return `${base}~${generic}~`;
  }
  const keyword = RE_KEYWORD_NAME.exec(name) ?? (statement ? null : RE_STATEMENT_WORD.exec(name));
  if (keyword !== null) {
    // the spelling that reads: in backticks, the first character of a keyword
    // Mermaid reads there too as its entity code
    const coded = RE_BACKTICK_KEYWORD.test(name) ? `#${name.charCodeAt(0)};${name.slice(1)}` : name;
    failWith('mermaid/class/backtick-lead', { name, lead: keyword[0], coded: `\`${coded}\`` }, lineNo);
  }
  if (RE_ENTITY_CODE.test(name.split('~')[0])) failWith('mermaid/class/semicolon', { line }, lineNo);
  // a `#` outside an entity code, which Mermaid's lexer reads in no bare name
  if (name.split('~')[0].includes('#')) failWith('mermaid/class/hash-name', { name }, lineNo);
  // a keyword where a later word starts, or where the generic starts, which
  // Mermaid's lexer reads as that keyword; backticks around the name read
  const [base, generic] = name.split('~');
  const inner = RE_INNER_KEYWORD.exec(base) ?? (generic === undefined ? null : RE_GENERIC_KEYWORD.exec(generic));
  if (inner !== null) failWith('mermaid/class/keyword-inside', { name, word: inner[1], coded: `\`${name}\`` }, lineNo);
  refuseNestedGeneric(name, lineNo);
  // the words of a name join (`A B` is `AB`), and a generic keeps its blanks
  // as written (`A~T note~` is `A` of `T note`), as Mermaid reads them
  const tilde = name.indexOf('~');
  const joined = tilde === -1 ? name.replace(/\s+/g, '') : name.slice(0, tilde).replace(/\s+/g, '') + name.slice(tilde);
  return bareName(joined, lineNo);
}

/**
 * What Mermaid's lexer reads as syntax, not as a name, where a backtick
 * name's text starts: a keyword of a class statement, `<<`/`>>` or a `"`.
 */
export const RE_BACKTICK_KEYWORD = /^(?:(?:cssClass|callback|link|click|note|href)\b|<<|>>|")/;

/**
 * A backtick name's text as Mermaid reads it. Where the text starts,
 * Mermaid's lexer reads its own tokens before a name: each leading `~~` is
 * an empty generic it drops (`` `~~A` `` is `A`); a `~` left over opens a
 * generic before any name, and a keyword (`` `note A` ``), `<<`, `>>` or a
 * `"` is syntax, so each such name, and one with nothing after its `~~`s, is
 * refused, as Mermaid refuses it. An entity code spells such a first
 * character (`` `#126;A` ``, `` `#110;ote A` ``, `` `#60;#60;A` ``).
 * @param {string} inner the text between the backticks
 * @param {string} written the name as written, for a refusal
 * @param {number} lineNo
 * @returns {string}
 */
function backtickText(inner, written, lineNo) {
  let at = 0;
  while (inner.startsWith('~~', at)) at += 2;
  const text = inner.slice(at);
  if (text === '' || text.startsWith('~')) failWith('mermaid/class/generic-tilde', { name: written }, lineNo);
  const lead = RE_BACKTICK_KEYWORD.exec(text);
  if (lead !== null) {
    // the spelling to write instead: `<<` and `>>` coded whole, a keyword's first character
    const coded = lead[0] === '<<' || lead[0] === '>>' ? lead[0].replace(/./g, (c) => `#${c.charCodeAt(0)};`)
      : `#${text.charCodeAt(0)};${lead[0].slice(1)}`;
    failWith('mermaid/class/backtick-lead', { name: written, lead: lead[0], coded }, lineNo);
  }
  return text;
}

/**
 * A bare class name as Mermaid reads it: each `~` opens a generic its next
 * `~` closes, an empty one dropped; a generic is the name's last part and
 * follows a name. A `~` never closed, or text or a generic after the generic,
 * is refused, as Mermaid refuses it.
 * @param {string} name the name without its blanks
 * @param {number} lineNo
 * @returns {string}
 */
function bareName(name, lineNo) {
  if (!name.includes('~')) return name;
  let base = '';
  /** @type {string|null} */
  let generic = null;
  for (let i = 0; i < name.length;) {
    const close = name[i] === '~' ? name.indexOf('~', i + 1) : i;
    if (close === -1 || (close === i && generic !== null) || (close > i + 1 && (generic !== null || base === ''))) {
      failWith('mermaid/class/generic-tilde', { name }, lineNo);
    }
    if (close === i) base += name[i++];
    else {
      if (close > i + 1) generic = name.slice(i + 1, close);
      i = close + 1;
    }
  }
  return generic === null ? base : `${base}~${generic}~`;
}

/**
 * A class name whose generic nests another: a name, then two or more
 * `~`-led words, then the `~`s that close them (`List~List~int~~`,
 * `A~B~C~`). Mermaid refuses each such name; it reads some other runs of
 * `~` (`A~~B~~` is a class `AB`, as `bareName` reads it).
 */
const RE_NESTED_GENERIC = /^[^~]+(?:~[^~]+){2,}~+$/;

/**
 * Refuse a bare class name whose generic nests another, as Mermaid refuses
 * it, where it was read; a member's type may nest.
 * @param {string} written the name as written
 * @param {number} lineNo
 */
function refuseNestedGeneric(written, lineNo) {
  if (RE_NESTED_GENERIC.test(written)) {
    failWith('mermaid/class/nested-generic', { name: written }, lineNo);
  }
}

/** A name's generic, as `className` writes it: `Square~Shape~` is `Square` of `Shape`. */
const RE_GENERIC = /^([^~]+)~(.*)~$/;

/**
 * A written class name without its generic, as Mermaid names the class, and
 * the generic it gives it (null without one).
 * @param {string} name a name as `className` keeps it
 * @returns {{ name: string, generic: string|null }}
 */
function genericOf(name) {
  const m = RE_GENERIC.exec(name);
  return m === null ? { name, generic: null } : { name: m[1], generic: m[2] };
}

/**
 * Where the first relation operator outside a quoted cardinality or a
 * backtick-quoted name starts, and how long it is.
 * @param {string} line
 * @returns {{ at: number, end: number } | null}
 */
function operatorIn(line) {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' || c === '`') {
      const close = line.indexOf(c, i + 1);
      if (close === -1) return null;
      i = close;
      continue;
    }
    RE_OPERATOR_AT.lastIndex = i;
    if (RE_OPERATOR_AT.test(line)) return { at: i, end: RE_OPERATOR_AT.lastIndex };
  }
  return null;
}

/**
 * Read a relation line: `From ["card"] <operator> ["card"] To [: label]`,
 * blanks around the operator optional.
 * @param {string} line
 * @param {number} lineNo the line's number, for a refusal
 * @returns {{ from: string, to: string, type: string, label: string|null,
 *   fromCardinality?: string, toCardinality?: string } | null}
 */
function relationOf(line, lineNo) {
  const op = operatorIn(line);
  if (op === null) return null;
  const from = RE_FROM.exec(line.slice(0, op.at).trim());
  const to = RE_TO.exec(line.slice(op.end).trim());
  if (from === null || to === null) return null;
  // a label is one token of Mermaid's lexer, up to a `:`, so one holding
  // another `:` is refused, quoted or not, as Mermaid refuses it (its code
  // `#58;` reads)
  if (to[3] !== undefined && to[3].includes(':')) failWith('mermaid/class/relation', { line }, lineNo);
  return {
    from: className(from[1], lineNo, line),
    to: className(to[2], lineNo, line),
    type: line.slice(op.at, op.end),
    label: to[3] ? to[3].trim() : null,
    ...(from[2] === undefined ? {} : { fromCardinality: from[2] }),
    ...(to[1] === undefined ? {} : { toCardinality: to[1] }),
  };
}

/**
 * A `class` statement's name and label: `Name`, `` `Name` ``,
 * `Name["label"]`, with an optional `:::style` this tree does not keep.
 * @param {string} head the statement after `class`, up to any `{`
 * @param {number} lineNo the line's number, for a refusal
 * @param {string} line the line, for a refusal
 * @returns {{ name: string, label: string|null }}
 */
function classHead(head, lineNo, line) {
  const m = /^(`[^`]+`|[^[`]+?)(?:\["([^"]*)"\])?(?::::[\w-]+)?$/.exec(head.trim());
  if (m === null) return { name: head.trim(), label: null };
  return { name: className(m[1].trim(), lineNo, line, true), label: m[2] ?? null };
}

/**
 * The text of a `class` statement up to its body, its `<<annotation>>` and
 * anything after one dropped, its generic kept; a `<` inside a quoted label
 * or a backtick-quoted name is text.
 * @param {string} rest the statement after `class`
 * @returns {string}
 */
function classStatementHead(rest) {
  const brace = rest.indexOf('{');
  const head = brace === -1 ? rest : rest.slice(0, brace);
  for (let i = 0; i < head.length; i++) {
    const c = head[i];
    if (c === '"' || c === '`') {
      const close = head.indexOf(c, i + 1);
      if (close === -1) return head;
      i = close;
    }
    else if (c === '<') return head.slice(0, i);
  }
  return head;
}

/**
 * @param {string[]} lines
 * @returns {object}
 */
export function parseClass(lines, lineOffset = 0) {
  /** @type {Map<string, { name: string, label: string, members: object[] }>} */
  const classMap = new Map();
  const order = [];
  const relations = [];
  /** @type {string | null} the way the drawing runs, where a line says: the last one's, as in Mermaid */
  let direction = null;
  /** @type {import('./click.js').NodeClick[]} */
  const clicks = [];
  /** @type {{ id: string, label: string | null, lineNo: number }[]} the namespaces still open, where each opened */
  const open = [];
  /** @type {Map<string, { id: string, label: string }>} the namespaces that hold something, by their paths */
  const namespaces = new Map();
  /** @type {{ text: string, for?: string, namespace?: string }[]} */
  const notes = [];
  // a class or a note stands in the innermost namespace open, which Mermaid
  // refuses with nothing in it: one is kept once it holds something
  const settle = (/** @type {{ namespace?: string }} */ held) => {
    const inner = open.at(-1);
    if (inner === undefined || inner.id === '') return;
    held.namespace = inner.id;
    const paths = inner.id.split('.').map((_, i, names) => names.slice(0, i + 1).join('.'));
    for (const id of paths) if (!namespaces.has(id)) namespaces.set(id, { id, label: id.slice(id.lastIndexOf('.') + 1) });
    for (const { id, label } of open) if (label !== null && id !== '') namespaces.get(id).label = label;
  };

  // a class is named without its generic (`Square~Shape~` is `Square`),
  // wherever the generic is written, and keeps the generic it is first
  // written with as `generic`, as Mermaid keeps it
  const ensure = (written) => {
    const { name, generic } = genericOf(written);
    let cls = classMap.get(name);
    if (cls === undefined) {
      cls = { name, label: name, members: [] };
      if (generic !== null) cls.generic = generic;
      classMap.set(name, cls);
      order.push(name);
    }
    return cls;
  };

  // a line's number, and what is left of a line once a statement on it is read
  lines = lines.slice();
  const numbers = lines.map((_, i) => lineOffset + i + 1);
  const readOn = (/** @type {number} */ at, /** @type {string} */ rest) => {
    lines.splice(at + 1, 0, rest);
    numbers.splice(at + 1, 0, numbers[at]);
  };

  for (let li = 0; li < lines.length; li++) {
    let line = lines[li].trim();
    if (line === '' || line.startsWith('%%')) continue;
    // a `%%` outside a label or a `{ … }` body starts a comment, as in Mermaid
    const comment = commentStart(line);
    if (comment !== -1 && !line.slice(0, comment).includes('{')) line = line.slice(0, comment).trim();

    // the `}` after a namespace's last statement closes it (`namespace N { class A }`)
    while (open.length > 0 && line !== '}' && line.endsWith('}') && !/["{]/.test(line.replace(RE_NOT_SEPARATOR, ''))) {
      readOn(li, '}');
      line = line.slice(0, -1).trim();
    }

    // class Foo { ... } (single or multi-line body)
    if (line.startsWith('class ')) {
      const rest = line.slice('class '.length).trim();
      const brace = rest.indexOf('{');
      const written = classStatementHead(rest);
      refuseSemicolon(written, line, numbers[li]);
      refuseColon(written, 0, RE_HEAD_COLON_HOLDER, line, numbers[li]);
      const head = classHead(written, numbers[li], line);
      const cls = ensure(head.name);
      settle(cls);
      if (head.label !== null) cls.label = head.label;
      // `class A <<interface>>`: the one annotation the head may end with,
      // which may not follow a `:::style` (`class A:::c <<x>>`), as Mermaid
      // refuses it there
      const tail = (brace === -1 ? rest : rest.slice(0, brace)).slice(written.length).trim();
      if (tail !== '') {
        const annotation = RE_ANNOTATION_WORD.exec(tail);
        if (annotation === null || annotation[2] !== '' || written.replace(RE_NOT_SEPARATOR, '').includes(':::')) {
          failWith('mermaid/class/annotation', { line }, numbers[li]);
        }
        annotate(cls, annotation[1]);
      }
      if (brace === -1) continue;
      // Consume until closing brace across lines; a body no `}` closes is
      // refused, as Mermaid refuses it
      const opened = numbers[li];
      const block = collectBraceBody(lines, li, rest.slice(brace + 1));
      if (!block.closed) failWith('mermaid/class/body-unclosed', { name: cls.name }, opened);
      const body = block.body;
      li = block.li;
      for (const raw of body.split('\n')) {
        const mem = raw.trim();
        // an `<<enumeration>>` line annotates the class, as in its header,
        // and is no member
        if (RE_ANNOTATION.test(mem)) annotate(cls, mem.slice(2, -2));
        else if (mem !== '') cls.members.push(member(mem));
      }
      // a `}` after the body's closes the namespace around it
      const after = lines[li].slice(lines[li].indexOf('}') + 1).trim();
      if (open.length > 0 && after.startsWith('}')) readOn(li, after);
      continue;
    }

    // a click names a class and declares none; a line that is not one of
    // Mermaid's class click forms reads on as it always did
    const click = line.startsWith('click ') ? readNodeClick(line, false) : null;
    if (click !== null) {
      clicks.push(click);
      continue;
    }

    // `<<interface>> A` annotates a class written before it; one that names
    // no such class is refused, as Mermaid fails on it
    if (line.startsWith('<<')) {
      const annotation = RE_ANNOTATION_WORD.exec(line);
      if (annotation === null || annotation[2] === '') failWith('mermaid/class/annotation', { line }, numbers[li]);
      const { name } = genericOf(className(annotation[2], numbers[li], line));
      const annotated = classMap.get(name);
      if (annotated === undefined) failWith('mermaid/class/annotation-unwritten', { line, name }, numbers[li]);
      annotate(annotated, annotation[1]);
      continue;
    }

    // a statement's word before a relation or a member's `:` reads as a
    // name there, which the name's own reading takes or refuses
    // a namespace's `{` and the `}` that closes it, which Mermaid refuses unclosed
    const space = RE_WORD_AS_NAME.test(line) ? null : RE_NAMESPACE_OPEN.exec(line);
    if (space !== null) {
      const path = genericOf(className(space[1], numbers[li], line, true)).name.split('.').filter((name) => name !== '').join('.');
      // one inside another is named in it
      open.push({ id: [open.at(-1)?.id ?? '', path].filter((id) => id !== '').join('.'), label: space[2] || null, lineNo: numbers[li] });
      if (space[3].trim() !== '') readOn(li, space[3]);
      continue;
    }
    if (line === '}') { open.pop(); continue; }
    const noted = RE_NOTE.exec(line);
    if (noted !== null) {
      const of = noted[1] === undefined ? null : genericOf(className(noted[1], numbers[li], line)).name;
      let text = noted[2];
      // a text its line does not close runs on to the line that does
      const close = noted[3] === '"' ? -1 : lines.findIndex((other, i) => i > li && other.includes('"'));
      if (close !== -1) {
        const last = lines[close];
        text = [text, ...lines.slice(li + 1, close).map((other) => other.trim()), last.slice(0, last.indexOf('"')).trim()].join('\n').trim();
        li = close;
        readOn(li, last.slice(last.indexOf('"') + 1));
      }
      if (text !== '' && (close !== -1 || noted[3] === '"')) {
        const note = { text, ...(of === null ? {} : { for: of }) };
        settle(note);
        notes.push(note);
      }
      continue;
    }
    if (RE_DIRECTIVE.test(line) && !RE_WORD_AS_NAME.test(line)) {
      direction = directionOf(line) ?? direction;
      continue;
    }

    const rel = relationOf(line, numbers[li]);
    if (rel !== null) {
      refuseSemicolon(line, line, numbers[li]);
      // the end at a lollipop (`bar ()-- foo`) names an interface, not a class
      const lollipop = rel.type.startsWith('()') !== rel.type.endsWith('()');
      if (!lollipop || !rel.type.startsWith('()')) rel.from = ensure(rel.from).name;
      if (!lollipop || !rel.type.endsWith('()')) rel.to = ensure(rel.to).name;
      relations.push(rel);
      continue;
    }

    const ml = RE_MEMBER_LINE.exec(line);
    // a class statement is no member line, but a name that opens with `class` is (`classA : x`)
    if (ml !== null && !RE_CLASS_STATEMENT.test(line)) {
      refuseSemicolon(line, line, numbers[li]);
      refuseColon(line, 1, RE_MEMBER_COLON_HOLDER, line, numbers[li]);
      ensure(className(ml[1], numbers[li], line)).members.push(member(ml[2].trim()));
      continue;
    }

    // a relation no form reads is refused, as Mermaid refuses it, where it
    // was dropped without a word
    if (operatorIn(line) !== null) {
      failWith('mermaid/class/relation', { line }, numbers[li]);
    }
  }

  const unclosed = open.at(-1);
  if (unclosed !== undefined) failWith('mermaid/class/body-unclosed', { name: unclosed.id }, unclosed.lineNo);
  return { ...(direction === null ? {} : { direction }), classes: order.map((n) => classMap.get(n)), relations, clicks,
    ...(namespaces.size === 0 ? {} : { namespaces: [...namespaces.values()] }), ...(notes.length === 0 ? {} : { notes }) };
}

/** What may hold a `;` Mermaid reads: a quoted string, a backtick name, an entity code (`#59;`). */
const RE_NOT_SEPARATOR = /"[^"]*"|`[^`]*`|#\w+;/g;

/**
 * Refuse a `;` outside a quoted string, a backtick name or an entity code, which Mermaid's
 * class lexer reads nowhere outside a class body (`A --> B : a;b`,
 * `A : +x;y`, `class A;`), where it was read as text.
 * @param {string} text the statement's text to look in
 * @param {string} line the line, for the refusal
 * @param {number} lineNo
 */
function refuseSemicolon(text, line, lineNo) {
  if (text.indexOf(';') !== -1 && text.replace(RE_NOT_SEPARATOR, '').indexOf(';') !== -1) {
    failWith('mermaid/class/semicolon', { line }, lineNo);
  }
}

/**
 * Add an annotation to a class, after any it holds: a class holds
 * `annotations` only once it is annotated, in the order they are written
 * (Mermaid draws the first above the name).
 * @param {{ annotations?: string[] }} cls
 * @param {string} text
 */
function annotate(cls, text) {
  (cls.annotations ??= []).push(text);
}

/**
 * Classify a member as a method (has `()`) or attribute, capturing a
 * leading visibility marker.
 * @param {string} text
 * @returns {object}
 */
function member(text) {
  let visibility = null;
  const first = text.charCodeAt(0);
  if (first === 0x2b || first === 0x2d || first === 0x23 || first === 0x7e) {
    visibility = text[0];
    text = text.slice(1);
  }
  const kind = text.indexOf('(') !== -1 ? 'method' : 'attribute';
  return { kind, visibility, text: text.trim() };
}
