//@ts-check
/**
 * @file What a PostgreSQL open reads back of the CREATE text the server does
 * not keep — each index condition and each generated column's expression —
 * compared exactly with the plan. The server stores a parsed form and hands
 * back its deparse (`pg_get_expr`), which differs from the planned text only
 * cosmetically: names quoted where they must be, a type on every literal,
 * `ELSE NULL` spelled out, parentheses around every operator, and literals
 * written as the session's `standard_conforming_strings` reads them. Both
 * texts are read into one form that undoes exactly those differences and
 * nothing else, so any other difference — a path, a guard, an operator, a
 * collation, a `COALESCE`, a literal's value — is drift, and a text neither
 * side reads is drift too, never a match. A layout's index condition and the
 * key under each of its expression terms are the one exception: the
 * application, not the plan, created them, so each is read into a form
 * shared by every spelling the server keeps of one expression
 * (`conditionForm`), and one either side does not read is not compared.
 * Only the PostgreSQL dialect imports this module.
 */
import { modelPath } from '../model-path.js';
import { POSTGRES_PREDICATE, POSTGRES_PREDICATE_ESCAPED, READ_DEPTH, decimalText, postgresStrings, readPredicate, sqlTokens } from './check-read.js';

/** The string types a literal of text keeps its value under. */
const STRING_TYPES = new Set(['text', 'character varying', 'varchar', 'character', 'bpchar', 'name', 'unknown']);
/** The type names a deparse writes in two words, by their first. */
const TWO_WORD_TYPES = new Map([['double', 'PRECISION'], ['character', 'VARYING']]);
/** The type names a planned text spells by an alias the server deparses by its name. */
const TYPE_ALIASES = new Map([['float8', 'double precision'], ['timestamp', 'timestamp without time zone'],
  ['timestamptz', 'timestamp with time zone']]);
/** The type names a deparse follows with a time zone clause (`timestamp without time zone`). */
const ZONED_TYPES = new Set(['timestamp', 'time']);
/** The numeric types a literal keeps its value under. */
const NUMBER_TYPES = new Set(['integer', 'bigint', 'smallint', 'numeric', 'real', 'double precision']);

/**
 * The elements of a PostgreSQL array literal (`{a,"b c"}`), or `null` for a
 * text that spells none: what `#>` and `#>>` read, compared as values so a
 * quoting style never differs from another.
 * @param {string} text @returns {(string | null)[] | null}
 */
function arrayElements(text) {
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  const body = text.slice(1, -1);
  /** @type {(string | null)[]} */
  const out = [];
  if (body.trim() === '') return out;
  for (let i = 0; ;) {
    while (body[i] === ' ') i++;
    if (body[i] === '"') {
      let value = '';
      for (i++; i < body.length && body[i] !== '"'; i++) {
        if (body[i] === '\\') i++;
        if (i >= body.length) return null;
        value += body[i];
      }
      if (body[i] !== '"') return null;
      out.push(value);
      i++;
    }
    else {
      let end = i;
      while (end < body.length && body[end] !== ',') end++;
      const raw = body.slice(i, end).trim();
      if (raw === '' || /["\\{}]/.test(raw)) return null;
      out.push(raw.toUpperCase() === 'NULL' ? null : raw);
      i = end;
    }
    while (body[i] === ' ') i++;
    if (i >= body.length) return out;
    if (body[i] !== ',') return null;
    i++;
  }
}

/**
 * An expression read into the one form the planned text and the server's
 * deparse share: a literal of a string or a numeric type is its value (a
 * number as its exact decimal), an `ELSE NULL` is no `ELSE`, the path a `#>`
 * or `#>>` reads is its elements, a bare name is folded to lower case.
 * Everything else — every operator, call, cast of a non-literal, `CASE`
 * branch and collation — is kept as written. A condition (`condition`) also
 * reads the forms the relational rendering writes and the server rewrites:
 * `CAST(x AS type)` (the server's `x::type`), `IN` and `NOT IN` lists, `LIKE`
 * and `NOT LIKE` (the server's `~~` and `!~~`) and `IS [NOT] DISTINCT FROM`.
 * @param {string} sql
 * @param {boolean} conforming - how the text spells a backslash in a plain string
 * @param {boolean} [condition] - whether to read a condition's forms too
 * @returns {any | null} the form, or `null` for text it does not read
 */
export function expressionForm(sql, conforming, condition = false) {
  const tokens = sqlTokens(String(sql), postgresStrings(conforming));
  if (tokens.length === 0) return null;
  let at = 0;
  /** @param {string} value */
  const take = (value) => {
    const token = tokens[at];
    if (token && token.kind !== 'string' && token.kind !== 'identifier' && token.value.toUpperCase() === value) { at++; return true; }
    return false;
  };
  /** An operator: a run of adjacent operator symbols. */
  const operator = () => {
    const first = tokens[at];
    if (first?.kind !== 'symbol' || !/^[-+*/<>=~!@#%^&|`?]$/.test(first.value)) return undefined;
    let text = first.value, end = at + 1;
    while (tokens[end]?.kind === 'symbol' && /^[-+*/<>=~!@#%^&|`?]$/.test(tokens[end].value)
      && tokens[end].at === /** @type {number} */ (tokens[end - 1].at) + 1) text += tokens[end++].value;
    return { text, end };
  };
  /** A name: words or quoted identifiers joined by dots; a bare word folded. */
  const name = () => {
    const parts = [];
    do {
      const token = tokens[at];
      if (token?.kind !== 'word' && token?.kind !== 'identifier') return undefined;
      parts.push(token.kind === 'word' ? token.value.toLowerCase() : token.value);
      at++;
    } while (tokens[at]?.value === '.' && tokens[at]?.kind === 'symbol' && ++at);
    return parts.join('.');
  };
  /** A type name — one word, or `double precision` and `character varying`,
   * the two-word names a deparse writes, or `timestamp` and `time` with their
   * time zone clause — possibly an array of it. */
  const typeName = () => {
    const first = tokens[at];
    if (first?.kind !== 'word' && first?.kind !== 'identifier') return undefined;
    at++;
    const words = [first.kind === 'word' ? first.value.toLowerCase() : first.value];
    const second = first.kind === 'word' ? TWO_WORD_TYPES.get(words[0]) : undefined;
    if (second !== undefined && take(second)) words.push(second.toLowerCase());
    if (first.kind === 'word' && ZONED_TYPES.has(words[0])) {
      const zone = take('WITHOUT') ? 'without' : take('WITH') ? 'with' : undefined;
      if (zone !== undefined) {
        if (!take('TIME') || !take('ZONE')) return undefined;
        words.push(zone, 'time', 'zone');
      }
    }
    if (take('[')) { if (!take(']')) return undefined; words.push('[]'); }
    const type = words.join(' ');
    return TYPE_ALIASES.get(type) ?? type;
  };
  /** A cast, its literal operand read as the value it keeps. @param {any} of @param {string} type */
  const cast = (of, type) => {
    if (Object.hasOwn(of, 'null')) return of;
    if (Object.hasOwn(of, 's') && (STRING_TYPES.has(type) || type === 'text []')) return of;
    if (Object.hasOwn(of, 's') && NUMBER_TYPES.has(type)) {
      const n = decimalText(of.s);
      return n === null ? { cast: type, of } : { n };
    }
    if (Object.hasOwn(of, 'n') && NUMBER_TYPES.has(type)) return of;
    if (Object.hasOwn(of, 'b') && type === 'boolean') return of;
    return { cast: type, of };
  };
  /** Whether a `TRIM(` at `from` holds a `FROM` of its own parentheses
   * (`TRIM(BOTH FROM s)`, `TRIM('x' FROM s)`), rather than being a call (`trim(s)`).
   * @param {number} from @returns {boolean} */
  const trimFrom = (from) => {
    if (tokens[from]?.kind !== 'word' || tokens[from].value.toUpperCase() !== 'TRIM' || tokens[from + 1]?.value !== '(') return false;
    for (let i = from + 2, open = 1; i < tokens.length; i++) {
      if (tokens[i].kind === 'symbol' && tokens[i].value === '(') open++;
      else if (tokens[i].kind === 'symbol' && tokens[i].value === ')' && --open === 0) return false;
      else if (open === 1 && tokens[i].kind === 'word' && tokens[i].value.toUpperCase() === 'FROM') return true;
    }
    return false;
  };
  /** @param {number} depth @returns {any} */
  const primary = (depth) => {
    const token = tokens[at];
    if (token === undefined || depth > READ_DEPTH) return undefined;
    if (take('(')) {
      const inner = expression(depth + 1);
      return inner !== undefined && take(')') ? inner : undefined;
    }
    // `TRIM([BOTH | LEADING | TRAILING] [characters] FROM x)`, the server's spelling of
    // `trim`, `ltrim` and `rtrim` (and of `btrim`): the call it is, its characters last
    if (condition && trimFrom(at)) {
      at += 2;
      const side = take('LEADING') ? 'ltrim' : take('TRAILING') ? 'rtrim' : (take('BOTH'), 'trim');
      const characters = take('FROM') ? undefined : expression(depth + 1);
      if (characters !== undefined && !take('FROM')) return undefined;
      const of = expression(depth + 1);
      return of !== undefined && take(')') ? { call: side, args: characters === undefined ? [of] : [of, characters] } : undefined;
    }
    if (condition && take('CAST')) {
      if (!take('(')) return undefined;
      const of = expression(depth + 1);
      const type = of !== undefined && take('AS') ? typeName() : undefined;
      return type !== undefined && take(')') ? cast(of, type) : undefined;
    }
    if (take('CASE')) {
      const branches = [];
      while (take('WHEN')) {
        const when = expression(depth + 1);
        if (when === undefined || !take('THEN')) return undefined;
        const then = expression(depth + 1);
        if (then === undefined) return undefined;
        branches.push([when, then]);
      }
      const otherwise = take('ELSE') ? expression(depth + 1) : { null: true };
      if (branches.length === 0 || otherwise === undefined || !take('END')) return undefined;
      // no ELSE and ELSE NULL are one CASE
      return Object.hasOwn(otherwise, 'null') ? { case: branches } : { case: branches, else: otherwise };
    }
    if (token.kind === 'string') { at++; return { s: token.value }; }
    if (token.kind === 'number') { at++; return { n: /** @type {string} */ (decimalText(token.value)) }; }
    if (token.kind === 'word' && /^(true|false)$/i.test(token.value)) { at++; return { b: token.value.toLowerCase() === 'true' }; }
    if (token.kind === 'word' && token.value.toUpperCase() === 'NULL') { at++; return { null: true }; }
    if (take('ARRAY')) {
      if (!take('[')) return undefined;
      const items = [];
      if (!take(']')) {
        do {
          const item = expression(depth + 1);
          if (item === undefined) return undefined;
          items.push(item);
        } while (take(','));
        if (!take(']')) return undefined;
      }
      return { array: items };
    }
    const called = name();
    if (called === undefined) return undefined;
    if (!take('(')) return { id: called };
    const args = [];
    if (!take(')')) {
      do {
        const arg = expression(depth + 1);
        if (arg === undefined) return undefined;
        args.push(arg);
      } while (take(','));
      if (!take(')')) return undefined;
    }
    return { call: called, args };
  };
  /** A primary with its casts and collations. @param {number} depth @returns {any} */
  const postfix = (depth) => {
    let node = primary(depth);
    while (node !== undefined) {
      if (take('::')) {
        const type = typeName();
        node = type === undefined ? undefined : cast(node, type);
      }
      else if (take('COLLATE')) {
        const collation = name();
        node = collation === undefined ? undefined : { collate: collation, of: node };
      }
      else return node;
    }
    return undefined;
  };
  /** A minus where an operand starts is a sign: of a number, part of it, as
   * the server keeps a negative constant. @param {number} depth @returns {any} */
  const prefix = (depth) => {
    if (depth > READ_DEPTH) return undefined;
    const sign = tokens[at];
    if (sign?.kind !== 'symbol' || sign.value !== '-') return postfix(depth);
    at++;
    const of = prefix(depth + 1);
    if (of === undefined) return undefined;
    if (Object.hasOwn(of, 'n')) return { n: of.n === '0' ? '0' : of.n.startsWith('-') ? of.n.slice(1) : `-${of.n}` };
    return { op: '-', args: [of] };
  };
  /** Operators, left to right: the deparse brackets every one, so no precedence is read. @param {number} depth @returns {any} */
  const infix = (depth) => {
    let left = prefix(depth);
    for (let found = operator(); left !== undefined && found !== undefined; found = operator()) {
      at = found.end;
      const right = prefix(depth + 1);
      if (right === undefined) return undefined;
      // the path a #> or #>> reads is its elements, however the literal quotes them
      const path = (found.text === '#>' || found.text === '#>>') && Object.hasOwn(right, 's') ? arrayElements(right.s) : null;
      left = { op: found.text, args: [left, path === null ? right : { path }] };
    }
    return left;
  };
  /** The items of a parenthesised list. @param {number} depth @returns {any[] | undefined} */
  const items = (depth) => {
    if (!take('(')) return undefined;
    const out = [];
    do {
      const item = expression(depth + 1);
      if (item === undefined) return undefined;
      out.push(item);
    } while (take(','));
    return take(')') ? out : undefined;
  };
  /** A condition's word operator after its left operand: `[NOT] IN`, `[NOT] LIKE`.
   * @param {any} left @param {number} depth @returns {any} */
  const worded = (left, depth) => {
    const negated = tokens[at]?.kind === 'word' && tokens[at].value.toUpperCase() === 'NOT'
      && tokens[at + 1]?.kind === 'word' && /^(IN|LIKE)$/i.test(tokens[at + 1].value) && ++at > 0;
    if (take('IN')) {
      const list = items(depth);
      return list === undefined ? undefined : { op: negated ? 'not in' : 'in', args: [left, ...list] };
    }
    if (take('LIKE')) {
      const right = infix(depth + 1);
      return right === undefined ? undefined : { op: negated ? '!~~' : '~~', args: [left, right] };
    }
    return left;
  };
  /** @param {number} depth @returns {any} */
  const test = (depth) => {
    const read = infix(depth);
    const left = condition && read !== undefined ? worded(read, depth) : read;
    if (left === undefined || !take('IS')) return left;
    const not = take('NOT');
    if (condition && take('DISTINCT')) {
      const right = take('FROM') ? infix(depth + 1) : undefined;
      return right === undefined ? undefined : { op: not ? 'not distinct' : 'distinct', args: [left, right] };
    }
    // a truth test, which a NULL fails (`IS TRUE`) or passes (`IS NOT TRUE`): no spelling of the boolean itself
    for (const truth of condition ? ['TRUE', 'FALSE'] : [])
      if (take(truth)) return { op: `is ${not ? 'not ' : ''}${truth.toLowerCase()}`, args: [left] };
    return take('NULL') ? { op: not ? 'is not null' : 'is null', args: [left] } : undefined;
  };
  /** @param {number} depth @returns {any} */
  const negation = (depth) => {
    if (!take('NOT')) return test(depth);
    const of = depth > READ_DEPTH ? undefined : negation(depth + 1);
    return of === undefined ? undefined : { op: 'not', args: [of] };
  };
  /** @param {string} word @param {(depth: number) => any} next @param {number} depth @returns {any} */
  const joined = (word, next, depth) => {
    const first = next(depth);
    if (first === undefined || !take(word)) return first;
    const args = [first];
    do {
      const arg = next(depth);
      if (arg === undefined) return undefined;
      args.push(arg);
    } while (take(word));
    return { op: word.toLowerCase(), args };
  };
  /** @param {number} depth @returns {any} */
  const expression = (depth) => joined('OR', (d) => joined('AND', negation, d), depth);
  const form = expression(0);
  return form !== undefined && at === tokens.length ? form : null;
}

/** What a value of each type compares as: a literal beside it is read as one. */
const CATEGORIES = new Map([...[...STRING_TYPES].map((type) => [type, 'string']), ...[...NUMBER_TYPES].map((type) => [type, 'number']),
  ['boolean', 'boolean'], ['date', 'date'], ['uuid', 'uuid'],
  ['timestamp without time zone', 'timestamp'], ['timestamp with time zone', 'timestamptz']]);
/** A date as the server writes one under the ISO `DateStyle` (a session under another writes it otherwise, which is not read). */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A uuid as the server writes one, in either case. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A timestamp as the server reads one in ISO form: a day, then a time of day (after a space or a
 * `T`) of hours and minutes, perhaps seconds and up to six digits of their fraction, then a zone
 * (`Z`, or an offset of hours, perhaps minutes and seconds), each part after the day optional. */
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(?:\s*(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?))?$/i;
/**
 * The instant a timestamp's text names, as one text for every spelling of
 * it, which reads as itself again: the day and the time to the microsecond,
 * and for a time zone's (`zoned`) the instant in UTC, marked `Z` — or `null`
 * for a text the server reads otherwise or not at all: a day or time no
 * calendar holds, another `DateStyle`'s order, `infinity`, an era, a fraction
 * past the microsecond (which the server rounds), a zone named by its name, a
 * timestamp of a time zone with no offset (which the session's zone decides),
 * and an offset beside one without (which the server drops).
 * @param {string} text @param {boolean} zoned @returns {string | null}
 */
function timestampText(text, zoned) {
  const parts = ISO_TIMESTAMP.exec(text.trim());
  if (parts === null || (parts[8] === undefined) === zoned) return null;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map((part) => Number(part ?? 0));
  if (typedText(`${parts[1]}-${parts[2]}-${parts[3]}`, 'date') === null || hour > 23 || minute > 59 || second > 59) return null;
  // the day set by its year as written: `Date.UTC` reads a year below 100 as one of the 1900s
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  let micros = BigInt(date.getTime()) * 1000n + BigInt((parts[7] ?? '').padEnd(6, '0'));
  if (zoned && parts[8].toUpperCase() !== 'Z') {
    const offset = /^([+-])(\d{2}):?(\d{2})?:?(\d{2})?$/.exec(parts[8]);
    if (offset === null) return null;
    const [hours, minutes, seconds] = offset.slice(2).map((part) => Number(part ?? 0));
    if (minutes > 59 || seconds > 59) return null;
    micros -= (offset[1] === '-' ? -1n : 1n) * BigInt(((hours * 60 + minutes) * 60 + seconds) * 1000000);
  }
  let ms = micros / 1000n, fraction = micros % 1000n;
  if (fraction < 0n) { ms -= 1n; fraction += 1000n; }
  const at = new Date(Number(ms));
  if (at.getUTCFullYear() < 1 || at.getUTCFullYear() > 9999) return null;
  const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${String(at.getUTCFullYear()).padStart(4, '0')}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())} `
    + `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}:${two(at.getUTCSeconds())}.`
    + `${String(at.getUTCMilliseconds() * 1000 + Number(fraction)).padStart(6, '0')}${zoned ? 'Z' : ''}`;
}
/** The text of a date or uuid literal as the server reads and writes it back — a date in ISO
 * form that is a day of the calendar, a uuid in lower case — or `null` for one it is not.
 * @param {string} text @param {'date' | 'uuid'} as @returns {string | null} */
function typedText(text, as) {
  if (as === 'uuid') return UUID.test(text) ? text.toLowerCase() : null;
  const parts = ISO_DATE.exec(text);
  if (parts === null) return null;
  const [year, month, day] = parts.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return year > 0 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? text : null;
}
/**
 * The casts the server writes around a column it compares under a wider type
 * of its own family, by the column's type: the condition the server keeps
 * for `n > 5.5` over an integer `n` is `(n)::numeric > 5.5`, the same one.
 * Only a cast that holds every value of the column exactly is one: an
 * integer past 2^24 has no `real`, a bigint past 2^53 no `double precision`,
 * and a numeric neither, so a condition comparing such a cast keeps other
 * rows than the column compared as it stands, and reads as another condition.
 */
const WIDER = new Map([
  ['smallint', ['integer', 'bigint', 'numeric', 'real', 'double precision']],
  ['integer', ['bigint', 'numeric', 'double precision']],
  ['bigint', ['numeric']],
  ['real', ['double precision']],
  ['character varying', ['text']], ['character', ['text']], ['name', ['text']],
]);
/** The text a boolean reads from, as the server reads a quoted literal beside a boolean. */
const BOOLEAN_TEXT = new Map([['t', true], ['true', true], ['y', true], ['yes', true], ['on', true], ['1', true],
  ['f', false], ['false', false], ['n', false], ['no', false], ['off', false], ['0', false]]);
/** The comparison each spelling is, and each with its operands swapped and negated. */
const COMPARISONS = new Map([['=', '='], ['<>', '<>'], ['!=', '<>'], ['<', '<'], ['<=', '<='], ['>', '>'], ['>=', '>=']]);
const SWAPPED = new Map([['=', '='], ['<>', '<>'], ['<', '>'], ['>', '<'], ['<=', '>='], ['>=', '<=']]);
const NEGATED = new Map([['=', '<>'], ['<>', '='], ['<', '>='], ['>=', '<'], ['>', '<='], ['<=', '>'],
  ['in', 'not in'], ['not in', 'in'], ['is null', 'is not null'], ['is not null', 'is null'], ['distinct', 'not distinct'], ['not distinct', 'distinct'],
  ['~~', '!~~'], ['!~~', '~~']]);

/** The functions a condition may call, by what each returns: `null` for the type of its arguments. */
const RETURNS = new Map([['lower', 'string'], ['upper', 'string'], ['ltrim', 'string'], ['rtrim', 'string'], ['trim', 'string'],
  ['length', 'number'], ['octet_length', 'number'], ['abs', null], ['round', null], ['coalesce', null], ['nullif', null]]);
/** The argument types of a function a condition calls, where the result's type does not say them. */
const TAKES = new Map([['length', 'string'], ['octet_length', 'string']]);
const UNREAD = Symbol('a condition the reader does not compare');
const isLiteral = (/** @type {any} */ node) => ['s', 'n', 'b', 'null'].some((key) => Object.hasOwn(node, key));
const keyOf = (/** @type {any} */ node) => JSON.stringify(node);
const byKey = (/** @type {any} */ a, /** @type {any} */ b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0);

/**
 * A condition read into one form for every spelling the server keeps of it:
 * `AND` and `OR` operands flattened, deduplicated and in one order; a list —
 * `IN`, `= ANY (ARRAY[…])`, an `OR` of equalities — one membership, and its
 * `NOT IN`, `<> ALL` and `AND` of inequalities one exclusion; a comparison
 * with its literal, or its lesser operand, on the right; `NOT` taken into a
 * comparison, a NULL test and a list; a NULL test spelled `IS [NOT] DISTINCT
 * FROM NULL` the test; a boolean compared with `true` or `false` the boolean
 * or its `NOT`; the server's cast of a column to a wider type of its family
 * the column; a quoted literal beside a number or a boolean the number or the
 * boolean it reads as; a catalog function's `pg_catalog.` prefix dropped.
 * Every rewrite holds for the same rows under SQL's three-valued logic, so
 * two forms differ only where the conditions do — and a literal the server
 * rewrites by its type (a date, a uuid), a type it does not compare, a name
 * that is no column of the table (a qualified one), or a form the expression
 * reader does not read, is no form at all.
 * @param {string} sql
 * @param {boolean} conforming - how the text spells a backslash in a plain string
 * @param {(column: string) => string | undefined} typeOf - a column's catalog type (`format_type`)
 * @param {boolean} [condition] - whether `sql` is an index's condition, where a NULL and false select
 *   alike: there `x IS TRUE` (at its top, or an `AND`'s or `OR`'s operand of it) is `x`, and `x IS FALSE` is `NOT x`
 * @returns {any | null} the form, or `null` for a condition it does not compare
 */
export function conditionForm(sql, conforming, typeOf, condition = false) {
  const read = expressionForm(sql, conforming, true);
  if (read === null) return null;
  const unread = () => { throw UNREAD; };
  /** A column's type, its length or precision dropped. @param {string} column */
  const baseType = (column) => typeOf(column)?.toLowerCase().replace(/\([^)]*\)/g, '');
  /** What a node compares as, `undefined` where that is unknown. @param {any} node @returns {string | undefined} */
  const category = (node) => {
    if (Object.hasOwn(node, 'n')) return 'number';
    if (Object.hasOwn(node, 'b')) return 'boolean';
    if (Object.hasOwn(node, 'id')) return CATEGORIES.get(baseType(node.id) ?? '');
    if (Object.hasOwn(node, 'cast')) return CATEGORIES.get(node.cast);
    if (Object.hasOwn(node, 'collate')) return 'string';
    if (Object.hasOwn(node, 'call')) {
      const returns = RETURNS.get(node.call);
      return returns === null ? node.args.map(category).find((found) => found !== undefined) : returns;
    }
    if (Object.hasOwn(node, 'case')) {
      // the server types a CASE of quoted literals alone as text
      const results = [...node.case.map((/** @type {any[]} */ branch) => branch[1]), ...(node.else ? [node.else] : [])];
      return results.map(category).find((found) => found !== undefined) ?? (results.some((result) => Object.hasOwn(result, 's')) ? 'string' : undefined);
    }
    if (!Object.hasOwn(node, 'op')) return undefined;
    if (node.op === '||') return 'string';
    return /^[-+*/%]$/.test(node.op) ? node.args.map(category).find((/** @type {any} */ found) => found !== undefined) : 'boolean';
  };
  /** A literal as the server reads it beside a value that compares as `as`. @param {any} node @param {string | undefined} as */
  const coerce = (node, as) => {
    if (!Object.hasOwn(node, 's') || as === 'string') return node;
    if (as === 'number') { const n = decimalText(node.s); return n === null ? unread() : { n }; }
    if (as === 'boolean') { const b = BOOLEAN_TEXT.get(node.s.toLowerCase()); return b === undefined ? unread() : { b }; }
    if (as === 'date' || as === 'uuid') { const text = typedText(node.s, as); return text === null ? unread() : { s: text }; }
    if (as === 'timestamp' || as === 'timestamptz') {
      const text = timestampText(node.s, as === 'timestamptz');
      return text === null ? unread() : { s: text };
    }
    return unread();
  };
  /** Values that compare alike: each quoted literal read beside the rest. @param {any[]} nodes */
  const unify = (nodes) => {
    const as = nodes.map(category).find((found) => found !== undefined) ?? (nodes.every((node) => Object.hasOwn(node, 's') || Object.hasOwn(node, 'null')) ? 'string' : undefined);
    return nodes.map((node) => coerce(node, as));
  };
  /** A boolean compared with one boolean literal is the boolean or its NOT. @param {any} node */
  const boolean = (node) => {
    if ((node.op !== 'in' && node.op !== 'not in') || node.args.length !== 2 || !Object.hasOwn(node.args[1], 'b')) return node;
    return node.args[1].b === (node.op === 'in') ? node.args[0] : negate(node.args[0]);
  };
  /** A membership (`in`) or an exclusion (`not in`) of literals. @param {string} op @param {any} subject @param {any[]} values */
  const membership = (op, subject, values) => {
    if (isLiteral(subject)) return unread();
    const as = category(subject);
    const read = values.map((value) => coerce(value, as));
    if (!read.every(isLiteral)) return unread();
    const unique = [...new Map(read.map((value) => [keyOf(value), value])).values()].sort(byKey);
    return boolean({ op, args: [subject, ...unique] });
  };
  /** @param {any} node @returns {any} */
  const negate = (node) => {
    if (Object.hasOwn(node, 'b')) return { b: !node.b };
    if (Object.hasOwn(node, 'null')) return node;
    if (node.op === 'not') return node.args[0];
    if (NEGATED.has(node.op)) return boolean({ op: NEGATED.get(node.op), args: node.args });
    return { op: 'not', args: [node] };
  };
  /** @param {string} op @param {any} left @param {any} right */
  const comparison = (op, left, right) => {
    if (op === '=' && right.call === 'any' && right.args.length === 1 && Object.hasOwn(right.args[0], 'array'))
      return membership('in', left, right.args[0].array);
    if (op === '<>' && right.call === 'all' && right.args.length === 1 && Object.hasOwn(right.args[0], 'array'))
      return membership('not in', left, right.args[0].array);
    // another quantified comparison over a list of literals none of which is NULL: an `OR` of the
    // comparisons with each item (`ANY`), or an `AND` (`ALL`) — the same rows under three-valued logic
    if ((right.call === 'any' || right.call === 'all') && right.args.length === 1 && Object.hasOwn(right.args[0], 'array')) {
      const items = right.args[0].array;
      if (items.length === 0 || items.some((/** @type {any} */ item) => !isLiteral(item) || Object.hasOwn(item, 'null'))) return unread();
      const each = items.map((/** @type {any} */ item) => comparison(op, left, item));
      return each.length === 1 ? each[0] : joined(right.call === 'any' ? 'or' : 'and', each);
    }
    if (right.call === 'any' || right.call === 'all') return unread();
    const [a, b] = unify([left, right]);
    if ((op === '=' || op === '<>') && isLiteral(a) !== isLiteral(b)) return membership(op === '=' ? 'in' : 'not in', isLiteral(a) ? b : a, [isLiteral(a) ? a : b]);
    const swap = isLiteral(a) ? !isLiteral(b) : !isLiteral(b) && byKey(a, b) > 0;
    return swap ? { op: SWAPPED.get(op), args: [b, a] } : { op, args: [a, b] };
  };
  /** Operands of one `AND` or `OR`, flattened, a list's items gathered, deduplicated, ordered. @param {string} op @param {any[]} args */
  const joined = (op, args) => {
    const flat = args.flatMap((arg) => (arg.op === op ? arg.args : [arg]));
    const gather = op === 'or' ? 'in' : 'not in';
    /** @type {Map<string, any[]>} */
    const lists = new Map();
    const rest = [];
    for (const arg of flat) {
      if (arg.op !== gather) { rest.push(arg); continue; }
      const key = keyOf(arg.args[0]);
      lists.set(key, [...(lists.get(key) ?? [arg.args[0]]), ...arg.args.slice(1)]);
    }
    const all = [...rest, ...[...lists.values()].map(([subject, ...values]) => membership(gather, subject, values))];
    const unique = [...new Map(all.map((arg) => [keyOf(arg), arg])).values()].sort(byKey);
    return unique.length === 1 ? unique[0] : { op, args: unique };
  };
  /** @param {any} node @returns {any} */
  const form = (node) => {
    // a name the table has no column under — a qualified one, which the server never writes — is not compared
    if (Object.hasOwn(node, 'id')) return typeOf(node.id) === undefined ? unread() : node;
    if (isLiteral(node) || Object.hasOwn(node, 'path')) return node;
    if (Object.hasOwn(node, 'array')) return { array: node.array.map(form) };
    if (Object.hasOwn(node, 'collate')) return { collate: node.collate, of: form(node.of) };
    if (Object.hasOwn(node, 'cast')) {
      const of = form(node.cast.endsWith(' []') && Object.hasOwn(node.of, 'array')
        ? { array: node.of.array.map((/** @type {any} */ item) => ({ cast: node.cast.slice(0, -3), of: item })) } : node.of);
      if (Object.hasOwn(of, 'array') && node.cast.endsWith(' []')) return of;
      if (Object.hasOwn(of, 'id') && WIDER.get(baseType(of.id) ?? '')?.includes(node.cast)) return of;
      // a literal the server rewrites by its type (a date, a uuid) is compared by no text
      if (isLiteral(of)) {
        const as = CATEGORIES.get(node.cast);
        return Object.hasOwn(of, 'null') || (as !== undefined && (Object.hasOwn(of, 's') || category(of) === as)) ? coerce(of, as) : unread();
      }
      return { cast: node.cast, of };
    }
    if (Object.hasOwn(node, 'case')) {
      const branches = node.case.map((/** @type {any[]} */ [when, then]) => [form(when), form(then)]);
      const otherwise = node.else === undefined ? [] : [form(node.else)];
      const results = unify([...branches.map((/** @type {any[]} */ branch) => branch[1]), ...otherwise]);
      return { case: branches.map((/** @type {any[]} */ [when], /** @type {number} */ i) => [when, results[i]]),
        ...(node.else === undefined ? {} : { else: results[branches.length] }) };
    }
    if (Object.hasOwn(node, 'call')) {
      const qualified = node.call.startsWith('pg_catalog.') ? node.call.slice('pg_catalog.'.length) : node.call;
      // `btrim` of one argument is the `trim` the server writes `TRIM(BOTH FROM …)`
      const name = qualified === 'btrim' ? 'trim' : qualified;
      // the list a quantified comparison reads, which the comparison takes apart
      if (name === 'any' || name === 'all') return { call: name, args: node.args.map(form) };
      if (!RETURNS.has(name)) return unread();
      const args = node.args.map(form);
      const takes = TAKES.get(name) ?? RETURNS.get(name);
      return { call: name, args: takes === null ? unify(args) : args.map((/** @type {any} */ arg) => coerce(arg, takes)) };
    }
    // a truth test is a null-safe comparison with the truth constant: `IS TRUE` is
    // `IS NOT DISTINCT FROM true`, `IS NOT FALSE` is `IS DISTINCT FROM false`
    const truth = /^is (not )?(true|false)$/.exec(node.op);
    if (truth !== null) return form({ op: truth[1] === undefined ? 'not distinct' : 'distinct', args: [node.args[0], { b: truth[2] === 'true' }] });
    const args = node.args.map(form);
    if (node.op === 'and' || node.op === 'or') return joined(node.op, args);
    if (node.op === 'not') return negate(args[0]);
    if (node.op === 'is null' || node.op === 'is not null') return isLiteral(args[0]) ? unread() : { op: node.op, args };
    if (node.op === 'in' || node.op === 'not in') return args.length === 2 ? comparison(node.op === 'in' ? '=' : '<>', args[0], args[1]) : membership(node.op, args[0], args.slice(1));
    if (node.op === 'distinct' || node.op === 'not distinct') {
      const [a, b] = unify(args);
      if (Object.hasOwn(a, 'null') !== Object.hasOwn(b, 'null')) return { op: node.op === 'distinct' ? 'is not null' : 'is null', args: [Object.hasOwn(a, 'null') ? b : a] };
      return { op: node.op, args: [a, b].sort(byKey) };
    }
    if (COMPARISONS.has(node.op)) return comparison(/** @type {string} */ (COMPARISONS.get(node.op)), args[0], args[1]);
    return { op: node.op, args: unify(args) };
  };
  /** A condition's form where a NULL and false select alike — the condition itself, and each
   * operand of an `AND` or an `OR` of it: `x IS NOT DISTINCT FROM true` holds for the rows `x`
   * does, and `… FROM false` for the rows `NOT x` does. @param {any} node @returns {any} */
  const selecting = (node) => {
    if (node.op === 'and' || node.op === 'or') return joined(node.op, node.args.map(selecting));
    const constant = node.op === 'not distinct' ? node.args.findIndex((/** @type {any} */ arg) => Object.hasOwn(arg, 'b')) : -1;
    if (constant < 0 || Object.hasOwn(node.args[1 - constant], 'b')) return node;
    return node.args[constant].b ? node.args[1 - constant] : negate(node.args[1 - constant]);
  };
  try { return condition ? selecting(form(read)) : form(read); }
  catch (error) {
    if (error === UNREAD) return null;
    throw error;
  }
}

/** The member a column of the table holds, by its physical name.
 * @param {{ name: string, physical: string, codec: string }[]} columns */
const memberOf = (columns) => (/** @type {string} */ identifier) => {
  const column = columns.find((c) => c.physical === identifier);
  return column === undefined ? null : { path: modelPath([{ name: column.name }]), codec: column.codec };
};

/** A stored condition read into the query grammar ({@link postgresReadBack}'s `read`).
 * @param {string} stored @param {{ name: string, physical: string, codec: string }[]} columns
 * @param {boolean} conforming @returns {any} */
const readStored = (stored, columns, conforming) =>
  readPredicate(stored, conforming ? POSTGRES_PREDICATE : POSTGRES_PREDICATE_ESCAPED, memberOf(columns));

/**
 * A function's name as a deparse and the plan both name it. The server folds
 * an unquoted name to lower case, and writes a call's schema only where the
 * bare name would not find the function on the reading session's search
 * path: never `pg_catalog`, which every path searches first, and not the
 * store's own schema (`schema`) — the one a schema-bound store's path holds —
 * unless a `pg_catalog` function of that name shadows it. So `pg_catalog.`
 * and the store's own schema are set aside on both sides, and every schema
 * where the path is the connection's own (`schema` undefined), whose schemas
 * the open does not know: there a call compares by its bare name.
 * @param {string} name - a name as written (`pg_catalog.lower`, `LOWER`)
 * @param {string | undefined} schema - the store's own schema, if it names one
 * @returns {string}
 */
export function functionNameKey(name, schema) {
  const parts = name.toLowerCase().split('.');
  return parts.length > 1 && (schema === undefined || parts[0] === 'pg_catalog' || parts[0] === schema)
    ? parts.slice(1).join('.') : parts.join('.');
}

/**
 * An expression's form ({@link expressionForm}) with each call named by its
 * {@link functionNameKey}, so a deparse and a plan that call one function
 * are one form however each qualifies it.
 * @param {any} form @param {string | undefined} schema
 * @returns {any}
 */
function namedCalls(form, schema) {
  if (Array.isArray(form)) return form.map((item) => namedCalls(item, schema));
  if (form === null || typeof form !== 'object') return form;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(form))
    out[key] = key === 'call' && typeof value === 'string' ? functionNameKey(value, schema) : namedCalls(value, schema);
  return out;
}

/**
 * The read-back the PostgreSQL dialect hands the open (`dialect.readBack`),
 * for a store in `schema` (`undefined`: the connection's own search path).
 * The planner asks first whether a planned condition or expression reads back
 * at all, and refuses one that does not (`JD0004`) rather than meet it as
 * drift; the open then compares the catalog's deparse with the plan.
 * @param {string | undefined} schema
 * @returns {any}
 */
export const postgresReadBack = (schema) => Object.freeze({
  /** Whether a planned index condition reads back.
   * @param {string} planned @param {{ name: string, physical: string, codec: string }[]} columns */
  conditionReads: (planned, columns) => readPredicate(planned, POSTGRES_PREDICATE, memberOf(columns)) !== null,
  /**
   * A stored condition read into the query grammar, or `null` where the
   * reader does not cover it — what introspection derives an index `where` from.
   * @param {string} stored - the deparse
   * @param {{ name: string, physical: string, codec: string }[]} columns - the members it may read
   * @param {boolean} conforming - the reading session's `standard_conforming_strings`
   * @returns {any}
   */
  read: readStored,
  /**
   * How an index's stored condition differs from the planned one, or `null`.
   * @param {string | null} stored - the deparse, `null` for none
   * @param {string | undefined} planned - the rendered condition, `undefined` for none
   * @param {{ name: string, physical: string, codec: string }[]} columns - the members it may read
   * @param {boolean} conforming - the reading session's `standard_conforming_strings`
   * @returns {string | null}
   */
  condition(stored, planned, columns, conforming) {
    if (stored === null) return planned === undefined ? null : `has no condition, and the model declares WHERE ${planned}`;
    if (planned === undefined) return `has the condition ${stored}, which the model does not declare`;
    const have = readStored(stored, columns, conforming);
    const want = readPredicate(planned, POSTGRES_PREDICATE, memberOf(columns));
    return have !== null && want !== null && JSON.stringify(have) === JSON.stringify(want)
      ? null : `has the condition ${stored}, and the model declares WHERE ${planned}`;
  },
  /**
   * Whether a layout index's stored condition, or the key it holds under an
   * expression term, is another expression than the declared one: `true` only
   * where both read into one form ({@link conditionForm}) and the forms
   * differ, so one either side does not read is never drift.
   * @param {string} stored - the deparse
   * @param {string} planned - the declared condition or term, rendered for PostgreSQL
   * @param {(column: string) => string | undefined} typeOf - a column's catalog type
   * @param {boolean} conforming - the reading session's `standard_conforming_strings`
   * @param {boolean} [condition] - whether it is the index's condition, where a NULL and false select alike
   *   (`b IS TRUE` holds for the rows `b` does), rather than a key, where they are two values
   * @returns {boolean}
   */
  layoutConditionDiffers(stored, planned, typeOf, conforming, condition = false) {
    const have = conditionForm(stored, conforming, typeOf, condition);
    const want = conditionForm(planned, true, typeOf, condition);
    return have !== null && want !== null && JSON.stringify(have) !== JSON.stringify(want);
  },
  /**
   * How a declared temporal member's stored CHECK differs from the planned
   * one, or `null`: both read into one form, with a condition's forms
   * (`IS [NOT] DISTINCT FROM`, casts), so a text either side does not read is
   * drift, never a match.
   * @param {string} stored - the deparse @param {string} planned - the planned expression
   * @param {boolean} conforming - the reading session's `standard_conforming_strings`
   * @returns {string | null}
   */
  check(stored, planned, conforming) {
    const have = namedCalls(expressionForm(stored, conforming, true), schema);
    const want = namedCalls(expressionForm(planned, true, true), schema);
    return have !== null && want !== null && JSON.stringify(have) === JSON.stringify(want)
      ? null : `is declared as\n  ${stored}\nand the model declares\n  ${planned}`;
  },
  /** Whether a planned generated column's expression reads back. @param {string} planned */
  expressionReads: (planned) => expressionForm(planned, true) !== null,
  /**
   * How a generated column's stored expression differs from the planned one, or `null`.
   * @param {string} stored - the deparse @param {string} planned - the planned expression
   * @param {boolean} conforming - the reading session's `standard_conforming_strings`
   * @returns {string | null}
   */
  expression(stored, planned, conforming) {
    const have = namedCalls(expressionForm(stored, conforming), schema);
    const want = namedCalls(expressionForm(planned, true), schema);
    return have !== null && want !== null && JSON.stringify(have) === JSON.stringify(want)
      ? null : `computes ${stored}, and the model declares ${planned}`;
  },
  /**
   * How the key an index holds under an expression differs from the planned
   * expression, or `null`. The server deparses a key without its collation
   * (`pg_get_indexdef` of one key), so the planned expression's own outer
   * `COLLATE` is set aside, as a layout index's term is compared.
   * @param {string} stored - the key's deparse @param {string} planned - the planned key expression
   * @param {boolean} conforming - the reading session's `standard_conforming_strings`
   * @returns {string | null}
   */
  indexKey(stored, planned, conforming) {
    const have = namedCalls(expressionForm(stored, conforming), schema);
    const form = namedCalls(expressionForm(planned, true), schema);
    const want = form !== null && form.collate !== undefined ? form.of : form;
    return have !== null && want !== null && JSON.stringify(have) === JSON.stringify(want)
      ? null : `keys ${stored}, and the model declares ${planned}`;
  },
});
