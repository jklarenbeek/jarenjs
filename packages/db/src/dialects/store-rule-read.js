//@ts-check
/** The checks of a store-owned table's rule programs read back as candidate
 * rules (MODEL-FORMAT §13.6): the text the rule lowering wrote for each
 * (`invariant-sql.js`, `row-predicate.js`), read out of either engine's
 * spelling of it (`SQLITE_PROGRAM`, `POSTGRES_PROGRAM`). A narrow reader,
 * not a SQL engine, and never the decision itself: a reading is kept only
 * where the rules it gives plan exactly the programs the table holds. Each
 * column read the reader meets names the codec its spelling shows, where it
 * shows one, so the caller can type a member its derivation could not tell
 * apart (a PostgreSQL `numeric` column holds an integer or a number). */
import { PREFIX_CHARACTERS } from '../text-prefix.js';
import { postgresStrings, sqlTokens } from './check-read.js';

/** Two-character operators the catalog scanner reads as two symbols. */
const PAIRS = new Set(['<>', '<=', '>=', '==', '!=', '||', '<<', '>>', '->']);
const COMPARISONS = new Map([['=', '$eq'], ['==', '$eq'], ['<>', '$ne'], ['!=', '$ne'], ['<', '$lt'], ['<=', '$le'], ['>', '$gt'], ['>=', '$ge']]);

/**
 * Catalog tokens with each two-character operator the scanner split joined.
 * @param {{ kind: string, value: string, at: number }[]} tokens
 * @returns {{ kind: string, value: string, at: number }[]}
 */
export function joinPairs(tokens) {
  const out = [];
  for (const token of tokens) {
    const last = out[out.length - 1];
    if (token.kind === 'symbol' && last?.kind === 'symbol' && last.at + last.value.length === token.at
      && PAIRS.has(last.value + token.value)) { out[out.length - 1] = { ...last, value: last.value + token.value }; continue; }
    out.push(token);
  }
  return out;
}

/**
 * The parenthesised tree of a token run: each `(`…`)` one nested array.
 * `null` where the parentheses do not balance.
 * @param {{ kind: string, value: string }[]} tokens
 * @returns {any[] | null}
 */
export function groupsOf(tokens) {
  /** @type {any[][]} */
  const stack = [[]];
  for (const token of tokens) {
    if (token.kind === 'symbol' && token.value === '(') { stack.push([]); continue; }
    if (token.kind === 'symbol' && token.value === ')') {
      if (stack.length === 1) return null;
      const group = /** @type {any[]} */ (stack.pop());
      stack[stack.length - 1].push(group);
      continue;
    }
    stack[stack.length - 1].push(token);
  }
  return stack.length === 1 ? stack[0] : null;
}

/** @param {any} item @param {string} word */
export const isWordItem = (item, word) => !Array.isArray(item) && item?.kind === 'word' && item.value.toUpperCase() === word;
/** @param {any} item @param {string} symbol */
export const isSymbolItem = (item, symbol) => !Array.isArray(item) && item?.kind === 'symbol' && item.value === symbol;

/**
 * The items of a run split at each top-level keyword or symbol (`AND`, `OR`,
 * `,`, `;`).
 * @param {any[]} items @param {string} at @returns {any[][]}
 */
export function splitAt(items, at) {
  /** @type {any[][]} */
  const parts = [[]];
  for (const item of items) {
    if (isSymbolItem(item, at) || isWordItem(item, at)) parts.push([]);
    else parts[parts.length - 1].push(item);
  }
  return parts;
}

/**
 * A column of the row a check judges, `NEW."x"` or `OLD."x"`.
 * @typedef {{ record: string, physical: string }} Reference
 */

/** @param {any[]} run @returns {Reference | undefined} */
const referenceOf = (run) => (run.length === 3 && (isWordItem(run[0], 'NEW') || isWordItem(run[0], 'OLD')) && isSymbolItem(run[1], '.')
  && run[2]?.kind === 'identifier' ? { record: run[0].value.toLowerCase(), physical: run[2].value } : undefined);

/** A column of the probed row, `"_jaren_row"."x"`: its name. @param {any[]} run @returns {string | undefined} */
const probedColumn = (run) => (run.length === 3 && run[0]?.kind === 'identifier' && run[0].value === '_jaren_row' && isSymbolItem(run[1], '.')
  && run[2]?.kind === 'identifier' ? run[2].value : undefined);

/** A run without its items' places in the text. @param {any[]} run @returns {any[]} */
const bare = (run) => run.map((item) => (Array.isArray(item) ? bare(item) : [item.kind, item.value]));

/** The comparison of two strings whose leading characters `left(x, n) =
 * left(y, n)` compares, `x = y`. @param {any[]} run @returns {any[] | undefined} */
function prefixComparison(run) {
  if (run.length !== 5 || !isWordItem(run[0], 'LEFT') || !isSymbolItem(run[2], '=') || !isWordItem(run[3], 'LEFT')) return undefined;
  const sides = [run[1], run[4]].map((group) => (Array.isArray(group) ? splitAt(group, ',') : []));
  return sides.every((parts) => parts.length === 2 && parts[1].length === 1 && parts[1][0].kind === 'number' && parts[1][0].value === String(PREFIX_CHARACTERS))
    ? [...sides[0][0], run[2], ...sides[1][0]] : undefined;
}

/**
 * A column's domain check, `(NEW."x" IS [NOT] NULL …)`: the column, the
 * words it spells, and whether it holds the list `IN (0, 1)` a boolean's
 * domain does.
 * @param {any[]} run @returns {{ reference: Reference, words: Set<string>, bits: boolean } | undefined}
 */
function domainOf(run) {
  if (run.length !== 1 || !Array.isArray(run[0])) return undefined;
  const inner = run[0];
  const reference = referenceOf(inner.slice(0, 3));
  if (reference === undefined || !isWordItem(inner[3], 'IS')) return undefined;
  /** @type {Set<string>} */
  const words = new Set();
  let bits = false;
  const walk = (/** @type {any[]} */ items) => items.forEach((item, i) => {
    if (Array.isArray(item)) { walk(item); return; }
    if (item.kind === 'word') words.add(item.value.toUpperCase());
    const list = items[i + 1];
    if (isWordItem(item, 'IN') && Array.isArray(list) && list.length === 3 && list[0]?.value === '0' && isSymbolItem(list[1], ',') && list[2]?.value === '1') bits = true;
  });
  walk(inner);
  return { reference, words, bits };
}

/**
 * How one engine spells what the rule lowering writes, as the reader reads it.
 * @typedef {{
 *   truth: (item: any) => boolean | undefined,
 *   equality: (run: any[], at: number) => { key: string, length: number } | undefined,
 *   read: (run: any[]) => { reference: Reference, codec: string | undefined } | undefined,
 *   probeFrom: (select: any[]) => { table: string, where: any[] } | undefined,
 *   unkeyed: (run: any[]) => { column: string, value: any[], codec: string | undefined } | undefined,
 *   domain: (run: any[]) => { reference: Reference, codec: string } | undefined,
 * }} ProgramSpelling
 * `truth` a truth value; `equality` the null-safe equality or inequality whose
 * `IS` stands at `at`, and how many items it spells; `read` a column read as
 * a comparison's operand, with the codec its spelling shows; `probeFrom` a
 * probe's table and its conditions; `unkeyed` the inside of a probe's
 * null-safe match of a member it is not keyed by; `domain` the codec a
 * column's domain check shows, where it shows one.
 */

/** SQLite's spelling (`SQLITE` of `invariant-sql.js`): the truth values 1 and
 * 0, `IS` and `IS NOT`, every column read `(NEW."x" COLLATE BINARY)`, which
 * shows no codec, a boolean's domain `IN (0, 1)`, and a probe of the table by
 * its bare name. @type {ProgramSpelling} */
export const SQLITE_PROGRAM = Object.freeze({
  truth: (/** @type {any} */ item) => (!Array.isArray(item) && item?.kind === 'number' && (item.value === '1' || item.value === '0') ? item.value === '1' : undefined),
  equality: (/** @type {any[]} */ run, /** @type {number} */ at) => (isWordItem(run[at + 1], 'NOT') ? { key: '$ne', length: 2 } : { key: '$eq', length: 1 }),
  read(/** @type {any[]} */ run) {
    if (run.length === 1 && Array.isArray(run[0])) {
      const inner = run[0];
      const reference = inner.length === 5 && isWordItem(inner[3], 'COLLATE') && isWordItem(inner[4], 'BINARY') ? referenceOf(inner.slice(0, 3)) : undefined;
      return reference === undefined ? undefined : { reference, codec: undefined };
    }
    const reference = referenceOf(run);
    return reference === undefined ? undefined : { reference, codec: undefined };
  },
  probeFrom: (/** @type {any[]} */ select) => (isWordItem(select[0], 'SELECT') && select[1]?.value === '1' && isWordItem(select[2], 'FROM')
    && select[3]?.kind === 'identifier' && isWordItem(select[4], 'AS') && select[5]?.value === '_jaren_row' && isWordItem(select[6], 'WHERE')
    ? { table: select[3].value, where: select.slice(7) } : undefined),
  unkeyed(/** @type {any[]} */ run) {
    const column = probedColumn(run.slice(0, 3));
    return column !== undefined && isWordItem(run[3], 'IS') && isWordItem(run[4], 'NOT') && isWordItem(run.at(-2), 'COLLATE') && isWordItem(run.at(-1), 'BINARY')
      ? { column, value: run.slice(5, -2), codec: undefined } : undefined;
  },
  domain(/** @type {any[]} */ run) {
    const read = domainOf(run);
    return read?.bits ? { reference: read.reference, codec: 'boolean' } : undefined;
  },
});

/** The codec a PostgreSQL cast to a probed column's type compares as (`postgresPhysicalDifferent`). */
const CAST_CODECS = new Map([['bigint', 'integer'], ['double precision', 'number'], ['boolean', 'boolean'], ['text', 'text']]);

/** PostgreSQL's spelling (`POSTGRES` of `postgres-invariants.js`): `TRUE` and
 * `FALSE`, `IS [NOT] DISTINCT FROM`, a column read as the store declares it —
 * an integer bare, a number through its `float8` CASE, a boolean `= 1`, text
 * `COLLATE "C"` — a probe of the schema-qualified table that may lock the row
 * it finds, and its unkeyed match compared through casts to the probed
 * column's type. @type {ProgramSpelling} */
export const POSTGRES_PROGRAM = Object.freeze({
  truth: (/** @type {any} */ item) => (isWordItem(item, 'TRUE') ? true : isWordItem(item, 'FALSE') ? false : undefined),
  equality(/** @type {any[]} */ run, /** @type {number} */ at) {
    const negated = isWordItem(run[at + 1], 'NOT');
    const from = at + (negated ? 2 : 1);
    return isWordItem(run[from], 'DISTINCT') && isWordItem(run[from + 1], 'FROM') ? { key: negated ? '$eq' : '$ne', length: from + 2 - at } : undefined;
  },
  read(/** @type {any[]} */ run) {
    const bare = referenceOf(run);
    if (bare !== undefined) return { reference: bare, codec: 'integer' };
    if (run.length !== 1 || !Array.isArray(run[0])) return undefined;
    const inner = run[0];
    const reference = referenceOf(inner.slice(0, 3)) ?? (isWordItem(inner[0], 'CASE') && isWordItem(inner[1], 'WHEN') ? referenceOf(inner.slice(2, 5)) : undefined);
    if (reference === undefined) return undefined;
    if (inner.length === 5 && isWordItem(inner[3], 'COLLATE') && inner[4]?.kind === 'identifier' && inner[4].value === 'C') return { reference, codec: 'text' };
    if (inner.length === 5 && isSymbolItem(inner[3], '=') && inner[4]?.kind === 'number' && inner[4].value === '1') return { reference, codec: 'boolean' };
    if (isWordItem(inner[0], 'CASE') && isWordItem(inner.at(-1), 'END') && inner.some((item) => isWordItem(item, 'FLOAT8'))) return { reference, codec: 'number' };
    return undefined;
  },
  probeFrom(/** @type {any[]} */ select) {
    if (!isWordItem(select[0], 'SELECT') || select[1]?.value !== '1' || !isWordItem(select[2], 'FROM') || select[3]?.kind !== 'identifier'
      || !isSymbolItem(select[4], '.') || select[5]?.kind !== 'identifier' || !isWordItem(select[6], 'AS') || select[7]?.value !== '_jaren_row'
      || !isWordItem(select[8], 'WHERE')) return undefined;
    // the lock a probe that decides a write passes takes on the row it finds
    const lock = isWordItem(select.at(-1), 'SHARE') ? isWordItem(select.at(-2), 'KEY') && isWordItem(select.at(-3), 'FOR') ? 3
      : isWordItem(select.at(-2), 'FOR') ? 2 : -1 : 0;
    return lock < 0 ? undefined : { table: select[5].value, where: select.slice(9, select.length - lock) };
  },
  unkeyed(/** @type {any[]} */ run) {
    /** `((x)::type)`, a text one `((x)::text COLLATE "C")`: the run and the codec. @param {any} item */
    const cast = (item) => {
      if (!Array.isArray(item) || item.length < 3 || !Array.isArray(item[0]) || !isSymbolItem(item[1], '::')) return undefined;
      const collated = isWordItem(item.at(-2), 'COLLATE') && item.at(-1)?.kind === 'identifier' && item.at(-1).value === 'C';
      const words = item.slice(2, collated ? -2 : undefined);
      if (words.some((/** @type {any} */ word) => Array.isArray(word) || word.kind !== 'word')) return undefined;
      const type = words.map((/** @type {any} */ word) => word.value.toLowerCase()).join(' ');
      const codec = CAST_CODECS.get(type);
      return codec === undefined || collated !== (codec === 'text') ? undefined : { run: item[0], codec };
    };
    if (run.length !== 5 || !isWordItem(run[1], 'IS') || !isWordItem(run[2], 'DISTINCT') || !isWordItem(run[3], 'FROM')) return undefined;
    const left = cast(run[0]), right = cast(run[4]);
    const column = left === undefined ? undefined : probedColumn(left.run);
    return column === undefined || right === undefined || right.codec !== left?.codec ? undefined : { column, value: right.run, codec: left.codec };
  },
  domain(/** @type {any[]} */ run) {
    const read = domainOf(run);
    const codec = read === undefined ? undefined : read.words.has('TRUNC') ? 'integer' : read.words.has('BETWEEN') ? 'number' : read.bits ? 'boolean' : undefined;
    return codec === undefined ? undefined : { reference: /** @type {any} */ (read).reference, codec };
  },
});

/**
 * The member a column read stands for, typed: its path and codec, or `null`
 * where the derived model holds no such member, or holds it as a type the
 * spelling's codec (`undefined` where it shows none) cannot be.
 * @typedef {(record: string, physical: string, codec: string | undefined) => { path: string, codec: string } | null} MemberOf
 * The member a probed table's column maps, or `null`, likewise.
 * @typedef {(table: string, physical: string, codec: string | undefined) => string | null} ProbedOf
 */

/**
 * A rule's assertion read back from the text the rule lowering wrote for it.
 * @param {any[]} items - the assertion's parenthesised tree
 * @param {ProgramSpelling} spelling @param {MemberOf} member @param {ProbedOf} probed
 * @returns {any} the assertion, `undefined` for a text it does not read
 */
function storeAssertion(items, spelling, member, probed) {
  /** @param {Reference | undefined} reference @param {string | undefined} codec */
  const resolved = (reference, codec) => {
    const read = reference === undefined ? null : member(reference.record, reference.physical, codec);
    return read === null ? undefined : { kind: 'member', ...read };
  };
  /** A literal: text, `NULL`, a number, or a truth value the engine spells as a word. @param {any[]} run @returns {any} */
  const literal = (run) => {
    if (run.length === 1 && run[0]?.kind === 'string') return { kind: 'literal', value: run[0].value.startsWith('$') ? `$${run[0].value}` : run[0].value };
    if (run.length === 1 && isWordItem(run[0], 'NULL')) return { kind: 'literal', value: null };
    if (run.length === 1 && run[0]?.kind === 'word' && spelling.truth(run[0]) !== undefined) return { kind: 'literal', value: spelling.truth(run[0]) };
    const negative = isSymbolItem(run[0], '-');
    const digits = run[negative ? 1 : 0];
    if (run.length !== (negative ? 2 : 1) || digits?.kind !== 'number') return undefined;
    const value = Number(digits.value);
    return Number.isFinite(value) ? { kind: 'literal', value: negative ? -value : value, number: true } : undefined;
  };
  /** An operand of a rule's arithmetic: an integer column read as stored, a safe-integer literal, or arithmetic. @param {any[]} run @returns {any} */
  const integer = (run) => {
    if (run.length === 1 && Array.isArray(run[0])) return arithmetic(run[0]);
    const reference = referenceOf(run);
    if (reference !== undefined) {
      const read = resolved(reference, 'integer');
      return read?.codec === 'integer' ? read.path : undefined;
    }
    const value = literal(run);
    return value?.number === true && Number.isSafeInteger(value.value) ? value.value : undefined;
  };
  /** A sum `(a + b)`, a difference `(a - b)` or a negation `(-(a))`. @param {any[]} inner @returns {any} */
  const arithmetic = (inner) => {
    if (inner.length === 2 && isSymbolItem(inner[0], '-') && Array.isArray(inner[1])) {
      const operand = integer(inner[1]);
      return operand === undefined ? undefined : { $neg: operand };
    }
    for (let at = 1; at < inner.length - 1; at++) {
      if (!isSymbolItem(inner[at], '+') && !isSymbolItem(inner[at], '-')) continue;
      const left = integer(inner.slice(0, at)), right = integer(inner.slice(at + 1));
      if (left !== undefined && right !== undefined) return { [inner[at].value === '+' ? '$add' : '$sub']: [left, right] };
    }
    return undefined;
  };
  /** A comparison's operand: a column read, arithmetic, or a literal; `kind` says which. @param {any[]} run @returns {any} */
  const operand = (run) => {
    const read = spelling.read(run);
    if (read !== undefined) return resolved(read.reference, read.codec);
    if (run.length === 1 && Array.isArray(run[0])) {
      const node = arithmetic(run[0]);
      return node === undefined ? undefined : { kind: 'arithmetic', node };
    }
    return literal(run);
  };
  /** A probe's match value: a column read as stored, or a literal. @param {any[]} run */
  const matched = (run) => (referenceOf(run) === undefined ? literal(run) : resolved(referenceOf(run), undefined));
  /** A literal beside a member of a boolean column is its stored `1` or `0`. @param {any} side @param {any} other */
  const valueOf = (side, other) => {
    if (side.kind === 'member') return side.path;
    if (side.kind === 'arithmetic') return side.node;
    if (side.number === true && other?.codec === 'boolean') return side.value === 1 ? true : side.value === 0 ? false : undefined;
    return side.value;
  };
  /** `L IS [NOT] R` (or the engine's spelling of it), `L op R` or `L IN (…)` @param {any[]} run @returns {any} */
  const comparison = (run) => {
    const isAt = run.findIndex((item) => isWordItem(item, 'IS'));
    if (isAt > 0) {
      const equality = spelling.equality(run, isAt);
      if (equality === undefined) return undefined;
      const left = operand(run.slice(0, isAt)), right = operand(run.slice(isAt + equality.length));
      if (left === undefined || right === undefined) return undefined;
      const sides = [valueOf(left, right), valueOf(right, left)];
      return sides.includes(undefined) ? undefined : { [equality.key]: sides };
    }
    const inAt = run.findIndex((item) => isWordItem(item, 'IN'));
    if (inAt > 0 && inAt === run.length - 2 && Array.isArray(run[inAt + 1])) {
      const left = operand(run.slice(0, inAt));
      if (left?.kind !== 'member') return undefined;
      const values = splitAt(run[inAt + 1], ',').map((part) => literal(part));
      if (values.some((value) => value === undefined)) return undefined;
      const list = values.map((value) => valueOf(value, left));
      return list.includes(undefined) ? undefined : { $eq: [left.path, { $seq: list }] };
    }
    const opAt = run.findIndex((item) => !Array.isArray(item) && item.kind === 'symbol' && COMPARISONS.has(item.value));
    if (opAt <= 0) return undefined;
    const key = COMPARISONS.get(run[opAt].value);
    const left = operand(run.slice(0, opAt)), right = operand(run.slice(opAt + 1));
    if (left === undefined || right === undefined || key === '$eq' || key === '$ne') return undefined;
    const sides = [valueOf(left, right), valueOf(right, left)];
    return sides.includes(undefined) ? undefined : { [/** @type {string} */ (key)]: sides };
  };
  /** `EXISTS (SELECT 1 FROM … AS "_jaren_row" WHERE …)` @param {any[]} select @returns {any} */
  const probe = (select) => {
    const from = spelling.probeFrom(select);
    if (from === undefined) return undefined;
    /** @type {Record<string, any>} */
    const match = {};
    const conditions = splitAt(from.where, 'AND');
    for (let i = 0; i < conditions.length; i++) {
      // a keyed string's leading characters, which its whole comparison follows (`textPrefix`)
      const prefix = prefixComparison(conditions[i]);
      if (prefix !== undefined && JSON.stringify(bare(prefix)) !== JSON.stringify(bare(conditions[++i] ?? []))) return undefined;
      const condition = conditions[i];
      const keyed = !isWordItem(condition[0], 'NOT');
      const column = keyed ? probedColumn(condition.slice(0, 3)) : undefined;
      const read = keyed ? (column !== undefined && isSymbolItem(condition[3], '=') ? { column, value: condition.slice(4), codec: undefined } : undefined)
        : condition.length === 2 && Array.isArray(condition[1]) ? spelling.unkeyed(condition[1]) : undefined;
      if (read === undefined) return undefined;
      const name = probed(from.table, read.column, read.codec);
      if (name === null || Object.hasOwn(match, name)) return undefined;
      const value = matched(read.value);
      if (value === undefined) return undefined;
      match[name] = value.kind === 'member' ? value.path : value.value;
    }
    return { '$exists-row': { entity: from.table, match } };
  };
  /** One operand of a conjunction or disjunction. @param {any[]} run @returns {any} */
  const primary = (run) => {
    if (run.length === 1 && spelling.truth(run[0]) !== undefined) return spelling.truth(run[0]);
    if (run.length === 1 && Array.isArray(run[0])) return group(run[0]);
    if (run.length === 2 && isWordItem(run[0], 'COALESCE') && Array.isArray(run[1])) {
      const [inner, fallback] = splitAt(run[1], ',');
      return fallback?.length === 1 && spelling.truth(fallback[0]) === false && inner.length === 1 && Array.isArray(inner[0]) ? comparison(inner[0]) : undefined;
    }
    if (run.length === 2 && isWordItem(run[0], 'EXISTS') && Array.isArray(run[1])) return probe(run[1]);
    return undefined;
  };
  /** A parenthesised predicate. @param {any[]} inner @returns {any} */
  const group = (inner) => {
    if (inner.length === 1 && Array.isArray(inner[0])) return group(inner[0]);
    if (inner.length === 2 && isWordItem(inner[0], 'NOT') && Array.isArray(inner[1])) {
      const negated = group(inner[1]);
      return negated === undefined ? undefined : { $not: negated };
    }
    const ors = splitAt(inner, 'OR');
    if (ors.length > 1) {
      const operands = ors.map(primary);
      return operands.includes(undefined) ? undefined : { $or: operands };
    }
    const ands = splitAt(inner, 'AND');
    // a guard: bare presence tests of the columns an absent member leaves SQL NULL, then the comparison they guard
    const presence = (/** @type {any[]} */ run) => run.length === 6 && referenceOf(run.slice(0, 3)) !== undefined
      && isWordItem(run[3], 'IS') && isWordItem(run[4], 'NOT') && isWordItem(run[5], 'NULL');
    if (ands.length === 1) {
      // a negated probe or ordered comparison stands in parentheses of its own
      if (!presence(ands[0])) return comparison(ands[0]) ?? (ands[0].length === 2 ? primary(ands[0]) : undefined);
      const read = resolved(referenceOf(ands[0].slice(0, 3)), undefined);
      return read === undefined ? undefined : { $exists: read.path };
    }
    if (ands.slice(0, -1).every(presence)) {
      const last = ands[ands.length - 1];
      return last.length === 1 && Array.isArray(last[0]) ? comparison(last[0]) ?? primary(last) : primary(last);
    }
    const operands = ands.map(primary);
    return operands.includes(undefined) ? undefined : { $and: operands };
  };
  return primary(items);
}

/**
 * One check the rule lowering writes, `[(<changed>) AND ](<domains> AND
 * <assertion>) IS NOT TRUE`, read as a candidate: whether the assignment
 * guard (`changed`) judges it, and its assertion — `undefined` where the
 * reader does not read it. Each domain a column read collected may show the
 * column's codec (`spelling.domain`), which types the member as the
 * assertion's reads do; the domains are otherwise the re-planning's to check.
 * `null` where the text is no such check.
 * @param {any[]} when - the condition's parenthesised tree
 * @param {ProgramSpelling} spelling @param {MemberOf} member @param {ProbedOf} probed
 * @returns {{ guarded: boolean, assert: any } | null}
 */
export function storeCheck(when, spelling, member, probed) {
  const tail = when.slice(-3);
  if (tail.length !== 3 || !isWordItem(tail[0], 'IS') || !isWordItem(tail[1], 'NOT') || !isWordItem(tail[2], 'TRUE')) return null;
  const guard = when.slice(0, -3);
  const guarded = guard.length === 3 && Array.isArray(guard[0]) && isWordItem(guard[1], 'AND') && Array.isArray(guard[2]);
  const body = guarded ? guard[2] : guard.length === 1 && Array.isArray(guard[0]) ? guard[0] : null;
  if (body === null) return { guarded, assert: undefined };
  // the domains the reads collect come first; the assertion is the last operand
  const operands = splitAt(body, 'AND');
  for (const domain of operands.slice(0, -1)) {
    const read = spelling.domain(domain);
    if (read !== undefined && member(read.reference.record, read.reference.physical, read.codec) === null) return { guarded, assert: undefined };
  }
  return { guarded, assert: storeAssertion(/** @type {any[]} */ (operands.at(-1)), spelling, member, probed) };
}

/**
 * The index just past the `END IF ;` that closes the `IF` at `at`, the blocks
 * it nests counted, or -1 where the items end first. A parenthesised group is
 * one item, so a word inside a condition never counts.
 * @param {any[]} items @param {number} at @returns {number}
 */
function endOfBlock(items, at) {
  let depth = 0;
  for (let i = at; i < items.length; i++) {
    if (isWordItem(items[i], 'END') && isWordItem(items[i + 1], 'IF') && isSymbolItem(items[i + 2], ';')) {
      depth--;
      i += 2;
      if (depth === 0) return i + 1;
    }
    else if (isWordItem(items[i], 'IF')) depth++;
  }
  return -1;
}

/**
 * The rule checks of a store-owned table's PostgreSQL rule program, read from
 * its function's source (`postgresInvariantTriggers`) as candidates
 * (`storeCheck`): per `IF … THEN RAISE EXCEPTION USING MESSAGE = 'jaren
 * invariant:<rule>'` block, the rule, whether its update check is guarded by
 * an assignment, and its assertion — or a reason. A check whose probes lock
 * asks them again unlocked before that refusal, in an `IF … END IF;` block of
 * its own (`unlockedRecheck`, `program-spellings.js`): the reader passes over
 * it, since that block is the assertion read again, which the plan the rules
 * read back give renders and compares whole.
 * @param {string} source - the function's body, as the catalog keeps it
 * @param {MemberOf} member @param {ProbedOf} probed
 * @returns {{ checks: { rule: string, guarded: boolean, assert: any }[] } | { reason: string }}
 */
export function postgresStoreProgram(source, member, probed) {
  const tokens = sqlTokens(source, postgresStrings(true));
  const items = tokens.length === 0 ? null : groupsOf(joinPairs(tokens));
  if (items === null) return { reason: 'its text is not one the reader tokenizes' };
  const shape = 'it is not a program the rule lowering writes';
  if (!isWordItem(items[0], 'BEGIN')) return { reason: shape };
  /** @type {{ rule: string, guarded: boolean, assert: any }[]} */
  const checks = [];
  let at = 1;
  while (isWordItem(items[at], 'IF')) {
    const then = items.findIndex((item, i) => i > at && isWordItem(item, 'THEN'));
    // the unlocked recheck, where the check holds one, ends before the refusal
    const start = then < 0 || !isWordItem(items[then + 1], 'IF') ? then + 1 : endOfBlock(items, then + 1);
    const raise = start < 0 ? [] : items.slice(start, start + 12);
    const words = ['RAISE', 'EXCEPTION', 'USING', 'MESSAGE', '=', null, ',', 'ERRCODE', '=', null, ';', 'END'];
    if (then < 0 || raise.length !== words.length || !isWordItem(items[start + 12], 'IF') || !isSymbolItem(items[start + 13], ';')
      || words.some((word, i) => (word === null ? raise[i]?.kind !== 'string' : !(isWordItem(raise[i], word) || isSymbolItem(raise[i], word))))
      || !raise[5].value.startsWith('jaren invariant:'))
      return { reason: 'a statement of its program is no check the rule lowering writes (a store-owned layout\'s rules write no row)' };
    const rule = raise[5].value.slice('jaren invariant:'.length);
    const read = storeCheck(items.slice(at + 1, then), POSTGRES_PROGRAM, member, probed);
    if (read === null) return { reason: 'a check is not the lowering\'s `… IS NOT TRUE`' };
    if (read.assert === undefined) return { reason: `the check of the rule '${rule}' is not an assertion the reader reads` };
    checks.push({ rule, ...read });
    at = start + 14;
  }
  const end = ['RETURN', 'NULL', ';', 'END', ';'];
  if (items.length !== at + end.length || end.some((word, i) => !(isWordItem(items[at + i], word) || isSymbolItem(items[at + i], word)))) return { reason: shape };
  return { checks };
}
