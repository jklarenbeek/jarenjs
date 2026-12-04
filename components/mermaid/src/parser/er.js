//@ts-check
/**
 * @file ER-diagram grammar → ER AST. Entity blocks
 * (`CUSTOMER { string name PK }`, an alias as `p[Person]`) and
 * relationships (`CUSTOMER ||--o{ ORDER : places`, or with Mermaid's word
 * aliases: `CAR 1 to zero or more DRIVER : allows`), whose label is the one
 * word or quoted string after the `:`, the rest of the line read as the
 * statements after it, as Mermaid reads them. A word Mermaid's lexer reads
 * as a keyword (`one`, `to`, `class`, …) or a number is no label, and a
 * keyword no entity name; a name holding a bracket (`a(b)`, an alias on a
 * relationship's name) is refused, as Mermaid refuses each. Cardinality
 * tokens are preserved verbatim for a faithful, geometry-free model.
 */

import { collectBraceBody } from '../utils.js';
import { failWith } from '../errors.js';

/** An entity name: a run of non-space characters, or a quoted name that may hold spaces. */
const NAME = '("[^"]*"|\\S+)';
/** One of Mermaid's cardinality symbols, which either end may write (`o{--||` reads), its `o` in either case. */
const CARD = '(\\|o|o\\||\\|\\||\\}o|o\\{|\\}\\||\\|\\{)';
/** `LEFT <cardl>--<cardr> RIGHT : label` (relationship); a missing label is caught after. */
const RE_REL = new RegExp(`^${NAME}\\s+${CARD}(--|\\.\\.)${CARD}\\s+${NAME}(?:\\s*:\\s*(.*))?$`, 'i');

/** A cardinality's word aliases, as Mermaid lists them (each is one of the four symbol pairs: `one` is `||`, `many` is `}o`). */
const CARD_WORDS = 'one or zero|zero or one|one or more|one or many|many\\(1\\)|1\\+|zero or more|zero or many'
  + '|many\\(0\\)|0\\+|only one|1|one|many';
/**
 * The same relationship with every spelling Mermaid reads: the symbol pairs
 * with or without blanks around them (`A||--o{B`), the word aliases
 * (`zero or more`, `1+`, `only one`, `one`, `many`, …), and `to` /
 * `optionally to` for `--` / `..`, each in any case, as Mermaid's lexer reads
 * them (`A One TO Many B`, `A ||--O{ B`). The names are the shortest that
 * let the rest read, and hold no cardinality character, so a long line of
 * connectors reads in linear time.
 */
const RE_REL_ANY = new RegExp(`^${NAME.replace('\\S+', '[^\\s"|{}]+?')}\\s*(\\|o|\\|\\||\\}o|\\}\\||(?<=\\s)(?:${CARD_WORDS}))`
  + '(\\s*(?:--|\\.\\.)\\s*|\\s+(?:to|optionally\\s+to)\\s+)'
  + `(o\\||\\|\\||o\\{|\\|\\{|(?:${CARD_WORDS})(?=\\s))\\s*${NAME.replace('\\S+', '[^\\s":|{}]+')}(?:\\s*:\\s*(.*))?$`, 'i');

/** One of Mermaid's connectors, a cardinality pair around `--` or `..` (`A--` is a name). */
const RE_CONNECTOR = /(?:\|o|\|\||\}o|\}\|)(?:--|\.\.)(?:o\||\|\||o\{|\|\{)/i;

/** A spaced connector of cardinality characters, Mermaid's or not (`A }}--{{ B : x`). */
const RE_LOOSE_REL = new RegExp(`^${NAME}\\s+[|}{oO]{1,2}(?:--|\\.\\.)[|}{oO]{1,2}\\s+${NAME}(?:\\s*:.*)?$`);

/**
 * An alias as Mermaid's lexer reads one after a name, blanks before it or
 * not: quoted, or one word that opens with no digit, its padding not kept
 * (`a[b]`, `a [b]`, `a[ b ]`, `a["b c"]`; `a[b c]`, `a[]` and `a[2x]` it
 * refuses).
 */
const ALIAS = '\\s*\\[\\s*(?:"[^"]*"|[^\\]"\\s0-9][^\\]"\\s]*)\\s*\\]';
/** One entity as a line of names writes it: its name, an optional alias and `:::class`. */
const NAME_UNIT = `(?:[\\w*.\\u0080-\\uffff-]+|"[^"]*")(?:${ALIAS})?(?::::[\\w-]+(?:,[\\w-]+)*)?`;

/**
 * A line of entity names Mermaid reads one by one (`A B C`, `A o--o B`,
 * `a[b] c`): each a run of word characters, `-`, `*` and `.`, or quoted,
 * with an optional alias, one standing against the next with no blank after
 * a quote or an alias, or before a quote (`"b"c`, `a[b]c`); a line opening
 * with a directive's word (`direction TB`) is that directive.
 */
const RE_NAMES = new RegExp(`^(?!(?:direction|classDef|class|style|accTitle|accDescr)\\s)${NAME_UNIT}(?:(?:\\s+|(?<=["\\]])|(?="))${NAME_UNIT})+$`);

/** A line of two or more words, quoted or not, which a line of names would be. */
const RE_WORDS = /^(?:"[^"]*"|[^\s"])+(?:\s+(?:"[^"]*"|[^\s"])+)+$/;

/** An accessible title or description on its line (`accTitle: …`, `accDescr: …`), which Mermaid reads to the line's end. */
const RE_ACC_LINE = /^acc(?:Title|Descr)\s*:/;

/** A line that opens an accessible description Mermaid reads up to its `}`. */
const RE_ACC_BLOCK = /^accDescr\s*\{/;

/** A `:` that is no `:::style`'s. */
const RE_LABEL_COLON = /(?<!:):(?!:)/;

/** A line opening with a statement's word, which is that statement (`direction TB`, `style a fill:#f00`). */
const RE_ER_DIRECTIVE = /^(?:direction|classDef|class|style|accTitle|accDescr)\s/;

/** Each entity of a line of names. */
const RE_NAME_UNITS = new RegExp(NAME_UNIT, 'g');

/** A line that is just one entity name, with an optional alias and `:::class`. */
const RE_BARE = new RegExp(`^((?:"[^"]*"|[^\\s"[]+)(?:${ALIAS})?(?::::[\\w-]+(?:,[\\w-]+)*)?)$`);

/**
 * An entity as a line names it: `NAME`, `NAME[alias]` or `NAME["an alias"]`,
 * with an optional `:::class` this tree does not keep.
 * @param {string} written
 * @returns {{ name: string, alias: string|null, written: string }} `written`
 *   the name as written, quotes and all
 */
function entityName(written) {
  const bare = written.replace(/:::[\w-]+(?:,[\w-]+)*$/, '');
  const m = /^([^[]+?)\s*\[\s*(?:"([^"]*)"|([^\]"]*?))\s*\]$/.exec(bare);
  if (m === null) return { name: unquote(bare), alias: null, written: bare };
  return { name: unquote(m[1]), alias: m[2] ?? m[3], written: m[1] };
}

/**
 * An entity name or a relationship label as written, without the quotes
 * that spell it.
 * @param {string} name
 * @returns {string}
 */
function unquote(name) {
  return name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name;
}

/**
 * What Mermaid's ER lexer, case-insensitive and taking the first of its rules
 * that matches, reads as a keyword where a word starts: a cardinality word
 * (`one`, `many`, `only one`, `zero or more`, …; `many(0)` and `one or more`
 * open with one), `to` and `optionally to`, a statement's word (`class`,
 * `classDef`, `style`, `erDiagram`), a `u` before `.`, `-` or `|`, and a run
 * of a connector (`--`, `-.`, `..`, `.-`). A word that opens with one is no
 * entity name and no label (`one`, `to-x`; `onex`, `toy` and `one_x` are
 * words).
 */
export const RE_ER_KEYWORD = /^(?:(?:one|many|to|only one|optionally to|zero or (?:one|more|many)|style|classDef|class|erDiagram)\b|u(?=[.|-])|--|-\.|\.\.|\.-)/i;

/**
 * The keywords of `RE_ER_KEYWORD` that open a statement (`class A c`, `style A
 * fill:#f00`), which may follow a label or a name on its line: there they are
 * no name, but the statement after it.
 */
const RE_STATEMENT_KEYWORD = /^(?:style|classDef|class)\b/i;

/**
 * Whether a word where a statement may start (the rest of a line after a
 * label, a name of a line of names) opens with a keyword that opens no
 * statement there.
 * @param {string} text
 * @returns {boolean}
 */
function opensWithKeyword(text) {
  return RE_ER_KEYWORD.test(text) && !RE_STATEMENT_KEYWORD.test(text);
}

/** A word opening with a digit, which Mermaid's lexer reads as a number first (`2nd` is `2`, then `nd`). */
const RE_NUMBER_LEAD = /^[0-9]/;

/**
 * A number that opens a word outside quotes and an alias, which Mermaid's
 * lexer reads as a token of its own, the rest of the word the next
 * (`2nd` is `2` and `nd`, `1.2.3` is `1.2` and `.3`): the quoted strings and
 * aliases a line holds, kept, or such a number, with what follows it.
 */
const RE_NUMBER_SPLIT = /"[^"]*"|\[[^\]]*\]|(?<![^\s])([0-9]+(?:\.[0-9]+)?)/g;

/**
 * What `numbersApart` sets between a number and the rest of its word: a
 * blank to the name patterns, which no line holds, so a `1` it parts from
 * its word is told from a `1` a blank follows (`1x` is `1` and `x`, where
 * `1 x` holds the cardinality `1`).
 */
const NUMBER_APART = '\v';

/**
 * A line with `NUMBER_APART` after each number that opens a word, as
 * Mermaid's lexer reads the number as a token of its own (`2nd x` reads
 * `2`, `nd`, `x`).
 * @param {string} line
 * @returns {string}
 */
function numbersApart(line) {
  // the number is taken whole before what follows it is looked at, so `2.5`
  // stays one number where `2.x` is `2` and `.x`
  return line.replace(RE_NUMBER_SPLIT, (whole, number, at) => (
    number === undefined || at + number.length >= line.length || /\s/.test(line[at + number.length]) ? whole : number + NUMBER_APART));
}

/** What opens the text that makes a lone `1` the cardinality `1` for Mermaid's lexer. */
const RE_ONE_BEFORE = /^[A-Za-z0-9_"]/;

/** A number Mermaid reads as an entity name of its own (`2`, `1.5`). */
const RE_NUMBER_NAME = /^[0-9]+(?:\.[0-9]+)?$/;

/** A bracket Mermaid's ER lexer reads in no name: a parenthesis, or a square one outside the alias it closes. */
const RE_NAME_BRACKET = /[()[\]]/;

/** A parenthesis, which no ER statement this reader reads holds outside quotes (but `many(0)`, `many(1)`). */
const RE_PAREN = /[()]/;

/** A quoted string, masked where a line is looked into outside its quotes. */
const RE_QUOTED = /"[^"]*"/g;

/**
 * Refuse an entity name as written, unquoted, that Mermaid's lexer reads as
 * no name: one opening with a keyword (`one`, `to`), one holding a bracket
 * outside quotes (`a(b)`; on a relationship's line an alias too, `a[b]`), and,
 * after the connector, one opening with a digit that is no number (`2nd`:
 * Mermaid reads `2`, then expects the `:`).
 * @param {string} written the name as written
 * @param {boolean} right whether it stands after the connector
 * @param {string} line the line, for a refusal
 * @param {number} lineNo
 */
function refuseRelName(written, right, line, lineNo) {
  const bare = written.replace(/:::[\w-]+(?:,[\w-]+)*$/, '');
  if (unreadName(bare) || RE_NAME_BRACKET.test(bare.replace(RE_QUOTED, '')) || (!bare.startsWith('"') && (RE_ER_KEYWORD.test(bare)
    || (right && RE_NUMBER_LEAD.test(bare) && !RE_NUMBER_NAME.test(bare))))) {
    failWith('mermaid/er/relationship', { line }, lineNo);
  }
}

/** A bare name as Mermaid's ER lexer reads one: word characters, `*`, `.`, `-`, non-ASCII characters and entity codes. */
const RE_WORD_NAME = /^(?:#\w+;|[\w*.\u0080-\uffff-])+$/;

/** A character Mermaid's lexer reads in no quoted name, as its quoted string excludes it. */
const RE_UNQUOTED_CHAR = /[%\\]/;

/**
 * Whether Mermaid's lexer reads a name as written as no name: a bare one
 * holding a character outside its words (`a,b`, `a&b`, `a;b`), a quoted one
 * holding `%` or `\` (`"a%b"`). A bracket is left to the callers, which
 * name it.
 * @param {string} name
 * @returns {boolean}
 */
function unreadName(name) {
  if (name.startsWith('"')) return RE_UNQUOTED_CHAR.test(name);
  return !RE_WORD_NAME.test(name.replace(/[()[\]]/g, 'x'));
}

/**
 * Refuse an entity's name and alias as a line of its own writes them
 * (`NAME`, `NAME[alias]`, `NAME {`) where Mermaid's lexer reads no name: the
 * name opening with a keyword or holding a bracket, the alias holding a
 * parenthesis.
 * @param {string} written
 * @param {string} line the line, for a refusal
 * @param {number} lineNo
 */
function refuseEntityName(written, line, lineNo) {
  const bare = written.replace(/:::[\w-]+(?:,[\w-]+)*$/, '');
  const alias = /^((?:"[^"]*"|[^"[])*)\[(?:"[^"]*"|([^\]"]*))\]$/.exec(bare);
  const name = alias === null ? bare : alias[1];
  if (unreadName(name.trim()) || (!name.startsWith('"') && RE_ER_KEYWORD.test(name)) || RE_NAME_BRACKET.test(name.replace(RE_QUOTED, ''))
    || (alias !== null && RE_PAREN.test(alias[2] ?? ''))) {
    failWith('mermaid/er/relationship', { line }, lineNo);
  }
}

/** Sticky: one word of Mermaid's ER lexer: letters, digits, `_`, `-`, `*`, `.`, any non-ASCII character, an entity code. */
const RE_ROLE_WORD = /(?:#\w+;|[\w*.-]|[\u0080-\uffff])+/y;

/** What opens a statement after a label on its line: a quoted name, or a word. */
const RE_STATEMENT_START = /^(?:"|#\w+;|[\w*.-]|[\u0080-\uffff])/;

/**
 * A relationship's label as Mermaid reads it: the one quoted string or word
 * after the `:` (`places`, `"places order"`), and the rest of the line,
 * which Mermaid reads as the statements after it (`A ||--o{ B : places
 * order` adds an entity `order`; `say"hi"` is `say` and an entity `hi`). A
 * label that opens with neither, or with a keyword or a number of Mermaid's
 * lexer (`one`, `to`, `2nd`, `zero or more`), or a rest that opens no
 * statement (`a(b)`, `a, b`, `a"b`) or opens with a keyword (`places
 * many`), is refused, as Mermaid refuses it.
 * @param {string} written what follows the `:`
 * @param {string} line the line, for a refusal
 * @param {number} lineNo
 * @returns {{ label: string, rest: string }}
 */
function roleOf(written, line, lineNo) {
  const text = written.trim();
  if (text === '') return { label: '', rest: '' };
  let end;
  if (text.charCodeAt(0) === 0x22 /* " */) {
    end = text.indexOf('"', 1) + 1;
    if (end === 0) failWith('mermaid/er/relationship', { line }, lineNo);
  }
  else {
    RE_ROLE_WORD.lastIndex = 0;
    end = RE_ROLE_WORD.test(text) ? RE_ROLE_WORD.lastIndex : 0;
    if (end === 0 || RE_ER_KEYWORD.test(text) || RE_NUMBER_LEAD.test(text)) failWith('mermaid/er/relationship', { line }, lineNo);
  }
  const rest = text.slice(end).trim();
  if (rest !== '' && (!RE_STATEMENT_START.test(rest) || opensWithKeyword(rest)
    || (rest.charCodeAt(0) === 0x22 && rest.indexOf('"', 1) === -1))) {
    failWith('mermaid/er/relationship', { line }, lineNo);
  }
  return { label: unquote(text.slice(0, end)), rest };
}

/**
 * @param {string[]} lines
 * @returns {object}
 */
export function parseEr(lines, lineOffset = 0) {
  /** @type {Map<string, { name: string, attributes: object[] }>} */
  const entityMap = new Map();
  const order = [];
  const relationships = [];

  const ensure = (/** @type {string} */ written) => {
    const { name, alias } = entityName(written);
    let ent = entityMap.get(name);
    if (ent === undefined) {
      ent = { name, attributes: [] };
      entityMap.set(name, ent);
      order.push(name);
    }
    if (alias !== null) ent.alias = alias;
    return ent;
  };

  /**
   * Each of several names an entity, as Mermaid reads them, a keyword where
   * one starts refused, as Mermaid refuses it (`A one`, `zero or more`), and
   * so is a name its lexer spells no way.
   * @param {string} text the names, each a keyword's start to the end of the text
   * @param {number} lineNo
   * @param {string} line
   * @param {boolean} [last] whether the text's last name is read too
   * @returns {string} the last name as written
   */
  const readNames = (text, lineNo, line, last = true) => {
    const names = [...text.matchAll(RE_NAME_UNITS)];
    if (names.some((m) => (m[0][0] !== '"' && opensWithKeyword(text.slice(m.index))) || unreadName(entityName(m[0]).written)
      || (m[0] === '1' && cardinalityOne(text.slice(/** @type {number} */ (m.index) + 1), lineNo)))) {
      failWith('mermaid/er/relationship', { line }, lineNo);
    }
    for (const [written] of last ? names : names.slice(0, -1)) if (entityName(written).name !== '') ensure(written);
    return names.at(-1)?.[0] ?? text;
  };

  /**
   * Whether a name `1` is the cardinality `1` (only one), as Mermaid's lexer
   * reads it before an ASCII letter, a digit, `_` or a quote, on its line or
   * the next that holds a statement (`1 A`, `1` then `A`), where no
   * relationship follows it; before anything else, or nothing, it is a name.
   * @param {string} rest what follows the `1` on its line
   * @param {number} lineNo the line's number
   * @returns {boolean}
   */
  const cardinalityOne = (rest, lineNo) => {
    if (rest.startsWith(NUMBER_APART)) return false;
    let next = rest.trim();
    for (let i = lineNo - lineOffset; next === '' && i < lines.length; i++) {
      const later = lines[i].trim();
      if (!later.startsWith('%%')) next = later;
    }
    return RE_ONE_BEFORE.test(next);
  };

  // what follows a relationship's label on its line, read as the statements
  // after it, as Mermaid reads them
  /** @type {string | null} */
  let after = null;
  for (let li = 0; li < lines.length; li++) {
    let line = after ?? lines[li].trim();
    after = null;
    if (line === '' || line.startsWith('%%')) continue;
    // an accessible title or description, which this tree does not keep: a
    // line, or an `accDescr { … }` block up to its `}`
    if (RE_ACC_LINE.test(line)) continue;
    if (RE_ACC_BLOCK.test(line)) {
      li = collectBraceBody(lines, li, line.slice(line.indexOf('{') + 1)).li;
      continue;
    }

    // Relationships are matched BEFORE the '{' entity-block check: a
    // cardinality token can itself contain a brace (`CUSTOMER ||--o{ ORDER`),
    // so `indexOf('{')` alone would misread the relationship as an entity
    // block. An entity opener (`CUSTOMER {`) has no `--`/`..` connector, so
    // it can never match RE_REL.
    const spaced = RE_REL.exec(line);
    const rel = spaced ?? RE_REL_ANY.exec(line);
    // a relationship without `: label` is refused, as Mermaid refuses it
    if (rel !== null && rel[6] === undefined) failWith('mermaid/er/relationship', { line }, lineOffset + li + 1);
    if (rel !== null) {
      const left = entityName(rel[1]).name;
      const right = entityName(rel[5]).name;
      if (left === '' || right === '') continue; // an empty name names nothing
      refuseRelName(rel[1], false, line, lineOffset + li + 1);
      refuseRelName(rel[5], true, line, lineOffset + li + 1);
      ensure(rel[1]);
      ensure(rel[5]);
      const connector = rel[3].trim().toLowerCase();
      const role = roleOf(rel[6], line, lineOffset + li + 1);
      relationships.push({
        left,
        right,
        leftCard: rel[2],
        rightCard: rel[4],
        identifying: connector === '--' || connector === 'to',
        label: role.label,
      });
      if (role.rest !== '') {
        after = role.rest;
        li--;
      }
      continue;
    }

    // a line holding a connector outside quotes is a relationship or
    // nothing: read as an entity block, its brace in `o{` would swallow the
    // lines after it; a connector in a quoted name or comment is text
    const masked = line.replace(/"[^"]*"/g, (quoted) => '"' + ' '.repeat(quoted.length - 2) + '"');
    const brace = masked.indexOf('{');
    const head = brace === -1 ? line : line.slice(0, brace);
    // so is one spaced like a relationship around a connector Mermaid has
    // not (`A |--| B : x`), unless it is names alone (`A o--o B`)
    if (RE_CONNECTOR.test(masked) || (RE_LOOSE_REL.test(line) && !RE_NAMES.test(line))) {
      failWith('mermaid/er/relationship', { line }, lineOffset + li + 1);
    }

    if (brace !== -1) {
      const opened = lineOffset + li + 1;
      // names before the block's own are entities of their own (`a b {`,
      // `2x {` is `2` and `x`), as Mermaid reads them
      const names = numbersApart(head.trim());
      const own = RE_NAMES.test(names) ? readNames(names, opened, line, false).replaceAll(NUMBER_APART, '') : head.trim();
      refuseEntityName(own, line, opened);
      const ent = ensure(own);
      const block = collectBraceBody(lines, li, line.slice(brace + 1));
      li = block.li;
      // a block no `}` closes is refused, as Mermaid refuses it
      if (!block.closed) failWith('mermaid/er/block-unclosed', { entity: ent.name }, opened);
      readAttributes(ent, block.body, opened);
      continue;
    }

    // a number that opens a word is a name of its own (`2nd` is `2`, `nd`)
    const written = line;
    line = numbersApart(line);
    // a bare entity line: one name (quoted or not) and nothing else
    const bare = RE_BARE.exec(line);
    if (bare !== null && entityName(bare[1]).name !== '') {
      refuseEntityName(bare[1], written, lineOffset + li + 1);
      if (bare[1] === '1' && cardinalityOne('', lineOffset + li + 1)) failWith('mermaid/er/relationship', { line: written }, lineOffset + li + 1);
      ensure(bare[1]);
    }
    // several names, each an entity, as Mermaid reads them, a keyword
    // where one starts refused, as Mermaid refuses it (`A one`, `zero or more`)
    else if (RE_NAMES.test(line)) {
      readNames(line, lineOffset + li + 1, written);
    }
    // a line of words, one of which no name of Mermaid's lexer spells
    // (`a,b c`), is refused, as Mermaid refuses it, where it read nothing
    else if (!line.includes(':') && RE_WORDS.test(line) && !RE_ER_DIRECTIVE.test(line)) {
      failWith('mermaid/er/relationship', { line: written }, lineOffset + li + 1);
    }
    // any other line holding a parenthesis outside quotes is names holding a
    // bracket (`a b(c)`, `"a"(b)`), and one holding a square bracket an alias
    // Mermaid refuses (`a[b c]`, `a[]`, `a[b`), as Mermaid refuses them
    else if (!line.includes(':') && /[()[\]]/.test(line.replace(RE_QUOTED, ''))) {
      failWith('mermaid/er/relationship', { line: written }, lineOffset + li + 1);
    }
    // a line holding a `:` outside quotes that no statement reads is
    // refused, as Mermaid refuses it (`a : x`, `A one to manyB : x`,
    // `A ||-- B : x`), where it read nothing; a statement's word keeps its own
    else if (RE_LABEL_COLON.test(line.replace(RE_QUOTED, '')) && !RE_ER_DIRECTIVE.test(line)) {
      failWith('mermaid/er/relationship', { line: written }, lineOffset + li + 1);
    }
  }

  return { entities: order.map((n) => entityMap.get(n)), relationships };
}

/**
 * Sticky: one token of an entity's block as Mermaid's lexer reads it, blanks
 * and line breaks between them: a key (`PK`, `FK`, `UK`, in any case, a word
 * of its own), a word (opening with a letter, `_`, `*` or a character past
 * ASCII, then those, digits, `-`, `[`, `]`, `(`, `)`, `.`, `,` and a
 * `~…~` generic), a quoted comment, or a comma.
 */
const RE_ATTRIBUTE_TOKEN = /\s+|\b(PK|FK|UK)\b|([*A-Za-z_\u0080-\uffff](?:[\w\-[\]().,*\u0080-\uffff]|~[^~\n]*~)*)|"([^"]*)"|(,)/iy;

/**
 * Read an entity's block as Mermaid does, a run of attributes over its lines:
 * each a type and a name, then any keys joined by commas (kept as written,
 * `PK, fk`), then a quoted comment (`string x PK "id"`; `string x, string y`
 * is two attributes, the first named `x,`); a block holding anything else is
 * refused (`a{b}`, `string x y`, `string x "c" PK`), as Mermaid refuses it,
 * where it was read line by line.
 * @param {{ name: string, attributes: object[] }} ent
 * @param {string} body the block between its braces
 * @param {number} lineNo the line the block opens on, for a refusal
 */
function readAttributes(ent, body, lineNo) {
  /** @type {{ kind: 'key'|'word'|'comment'|'comma', text: string }[]} */
  const tokens = [];
  // a line that opens a comment is not read, as Mermaid removes it first
  const text = body.split('\n').filter((l) => !l.trim().startsWith('%%')).join('\n');
  for (let at = 0; at < text.length;) {
    RE_ATTRIBUTE_TOKEN.lastIndex = at;
    const m = RE_ATTRIBUTE_TOKEN.exec(text);
    if (m === null) failWith('mermaid/er/attribute', { entity: ent.name }, lineNo);
    at = RE_ATTRIBUTE_TOKEN.lastIndex;
    if (m[1] !== undefined) tokens.push({ kind: 'key', text: m[1] });
    else if (m[2] !== undefined) tokens.push({ kind: 'word', text: m[2] });
    else if (m[3] !== undefined) tokens.push({ kind: 'comment', text: m[3] });
    else if (m[4] !== undefined) tokens.push({ kind: 'comma', text: ',' });
  }
  for (let i = 0; i < tokens.length;) {
    if (tokens[i].kind !== 'word' || tokens[i + 1]?.kind !== 'word') failWith('mermaid/er/attribute', { entity: ent.name }, lineNo);
    const type = tokens[i].text;
    const name = tokens[i + 1].text;
    i += 2;
    const keys = [];
    if (tokens[i]?.kind === 'key') {
      keys.push(tokens[i++].text);
      while (tokens[i]?.kind === 'comma') {
        if (tokens[i + 1]?.kind !== 'key') failWith('mermaid/er/attribute', { entity: ent.name }, lineNo);
        keys.push(tokens[i + 1].text);
        i += 2;
      }
    }
    if (tokens[i]?.kind === 'comment') ent.attributes.push({ type, name, keys, comment: tokens[i++].text });
    else ent.attributes.push({ type, name, keys });
  }
}
