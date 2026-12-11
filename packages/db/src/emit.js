//@ts-check
/**
 * @file Plan → SQL through a dialect. This is the query layer's shared
 * emitter, the same division of labour as `createDialect`'s DDL/DML
 * builders: structural SQL composition lives here, every
 * dialect-varying spelling (identifiers, parameters, string literals,
 * JSON access, `json_type`, `typeof`, string-operator forms, NULLS
 * placement, EXPLAIN phrasing) comes from the dialect. Values are
 * NEVER interpolated into the text: every literal and every external
 * becomes an ordered parameter slot, which is what makes injection
 * structurally impossible.
 *
 * Every emitted predicate is TOTAL (two-valued) by construction — the
 * `json_type` guards from the truth table in ARCHITECTURE.md, or, on an
 * engine whose extraction at a kind is typed (`typedExtract`), the
 * value's own `IS NOT NULL` — so `NOT`/`AND`/`OR` compose classically
 * and SQL's three-valued NULL logic never decides a row.
 */

import { codePointPrefixSuccessor } from '@jarenjs/core/string';
import { plainFamily, bindsText, ranksGroupsApart, inequalityKey, pairKey } from './algebra.js';
import { physicalSelection, physicalRead, integerParameter } from './physical.js';
import { columnKindFor } from './scalar-types.js';
import { isNumericType } from './types.js';
import { PREFIX_CHARACTERS, shorterThanPrefix } from './text-prefix.js';
import { decimalEdge, decimalIntervals, INTERVAL_EDGES } from './double-interval.js';

/**
 * Join boolean terms with `op`, nesting long chains in halves — depth
 * log2 n. A flat chain of n terms parses as n nested expressions, and
 * SQLite refuses an expression tree deeper than a thousand; a short
 * chain keeps its flat spelling. The terms keep their order, so the
 * parameters they bound stay in statement-text order.
 * @param {string[]} parts @param {'AND' | 'OR'} op @returns {string}
 */
function balancedJoin(parts, op) {
  if (parts.length <= 8) return `(${parts.join(` ${op} `)})`;
  const middle = Math.ceil(parts.length / 2);
  return `(${balancedJoin(parts.slice(0, middle), op)} ${op} ${balancedJoin(parts.slice(middle), op)})`;
}

/**
 * A conjunction's items with every two or more `$ne` literals over one
 * member — or `$ne` externals over one string column, where the dialect
 * gathers externals into one list (`externalsIn`) — regrouped as the
 * member's presence and ONE negated membership in their list
 * ({@link inequalityKey}) — the engine's answer exactly: a `$ne` is true
 * for a present member that equals none of the values, of another type
 * included, and false for an absent one; the list's forms are total, so the
 * `NOT` never meets a NULL, and its items of another kind than the column's
 * are no member of it. It is for a dialect that bounds a statement's terms,
 * where every leaf is compiled (PostgreSQL's JIT) and a chain of hundreds of
 * `<>` compiles for seconds; the list is one leaf however long, and the
 * planner counts it as one term (`predicateTerms`). The regrouped leaf takes
 * the place of the member's first `$ne`, so the parameters stay in
 * statement-text order.
 * @param {any} dialect @param {any[]} items @returns {any[]}
 */
function regroupInequalities(dialect, items) {
  if (dialect.maxPredicateTerms === null) return items;
  // a literal the server holds in no JSON value keeps the route and the
  // refusal a lone `$ne` has; an external folds only where the dialect
  // gathers externals into one list
  const keys = items.map((item) => {
    const key = inequalityKey(item, (literal) => serverHolds(dialect, literal, true));
    return key !== null && key.startsWith('ext:') && dialect.externalsIn === undefined ? null : key;
  });
  /** @type {Map<string, any[]>} */
  const lists = new Map();
  keys.forEach((key, i) => {
    if (key === null) return;
    const operand = 'ext' in items[i].operand ? items[i].operand.ext : items[i].operand.lit;
    const list = lists.get(key);
    if (list === undefined) lists.set(key, [operand]);
    else list.push(operand);
  });
  if (![...lists.values()].some((list) => list.length > 1)) return items;
  /** @type {any[]} */
  const out = [];
  const placed = new Set();
  keys.forEach((key, i) => {
    const list = key === null ? undefined : lists.get(key);
    if (list === undefined || list.length < 2) out.push(items[i]);
    else if (!placed.has(key)) {
      placed.add(key);
      const { ref } = items[i];
      out.push({ p: 'and', items: [{ p: 'typeIs', ref, types: [], positive: true },
        { p: 'not', item: { p: 'in', ref, operand: key.startsWith('ext:') ? { exts: list } : { list } } }] });
    }
  });
  return out;
}

/**
 * The ONE membership emission: a value in a list bound as one JSON
 * parameter, one kind at a time (the dialect spells the list, `inList`).
 * Every membership test and the `cellIn` neighbourhood go through it.
 * @param {any} dialect
 * @param {string} valueSql
 * @param {string} listSql - the list's parameter
 * @param {'text' | 'number'} kind
 * @param {boolean} [branched] - one kind's branch of an external list's membership, beside the other's in an `OR`
 * @returns {string}
 */
export function inListSql(dialect, valueSql, listSql, kind, branched = false) {
  return dialect.inList(valueSql, listSql, kind, branched);
}

/**
 * Whether a comparison's number is an integer past ±(2^53 - 1). The engine
 * compares the doubles both sides are, where SQLite reads an integer text
 * as the exact integer it names — and a document spells a double past 2^53
 * by its shortest digits (`1152921504606847000` is 2^60 to the engine and
 * 2^60 + 24 to SQLite). Where one side is a safe integer or a fraction the
 * exact comparison and the double one agree, so only such a number reads
 * the member as the double (`numberRead`) and no other statement changes.
 * @param {unknown} value
 * @returns {boolean}
 */
const beyondSafeInteger = (value) => typeof value === 'number' && Number.isInteger(value)
  && !Number.isSafeInteger(value);

/**
 * A member read by its decimal digits (`dialect.decimalDigits`) compared with
 * a double. The member holds any decimal a writer spelled, which may lie
 * anywhere in the interval of decimals that round to the double — on an edge
 * of it, or within a half-unit of one — for every double, not only an
 * integer past 2^53 (`5.00000000000000000001` is 5 to the engine, `1e-400`
 * is 0): each edge binds with the bound a member must lie strictly beyond
 * besides (`decimalEdge`), which is the edge itself where its tie rounds
 * away. `edgeOf` spells one bound: an external's slot, a literal's, or a
 * column of a list's edges. Where the tie side is known as the statement is
 * written (`closed`, a literal's), each bound is the one comparison that
 * side asks for. A difference (`ne`) is the equality, for the caller to
 * negate.
 * @param {(edge: 'low' | 'high' | 'lowExclusive' | 'highExclusive') => string} edgeOf
 * @param {string} op
 * @param {string} member
 * @param {boolean} [closed] - whether the interval holds its edges, where known
 * @returns {string}
 */
function decimalComparison(edgeOf, op, member, closed = undefined) {
  if (closed !== undefined) {
    const atLeast = () => `${member} ${closed ? '>=' : '>'} ${edgeOf('low')}`;
    const atMost = () => `${member} ${closed ? '<=' : '<'} ${edgeOf('high')}`;
    if (op === 'lt') return `${member} ${closed ? '<' : '<='} ${edgeOf('low')}`;
    if (op === 'le') return atMost();
    if (op === 'gt') return `${member} ${closed ? '>' : '>='} ${edgeOf('high')}`;
    if (op === 'ge') return atLeast();
    return `${atLeast()} AND ${atMost()}`;
  }
  // each a function: a slot is taken where its placeholder is written
  const fromLow = () => `${member} >= ${edgeOf('low')} AND ${member} > ${edgeOf('lowExclusive')}`;
  const toHigh = () => `${member} <= ${edgeOf('high')} AND ${member} < ${edgeOf('highExclusive')}`;
  if (op === 'lt') return `(${member} < ${edgeOf('low')} OR ${member} <= ${edgeOf('lowExclusive')})`;
  if (op === 'le') return toHigh();
  if (op === 'gt') return `(${member} > ${edgeOf('high')} OR ${member} >= ${edgeOf('highExclusive')})`;
  if (op === 'ge') return fromLow();
  return `${fromLow()} AND ${toHigh()}`;
}

/**
 * The bounds an external's double binds for {@link decimalComparison}: its
 * slots, in the dialect's external number form, each a guarded
 * comparison's (an integer past 2^53 and an infinity bind their interval).
 * @param {any} dialect @param {(slot: any) => string} param @param {string} external - the external's name
 * @returns {(edge: 'low' | 'high' | 'lowExclusive' | 'highExclusive') => string}
 */
const externalEdges = (dialect, param, external) => (edge) =>
  dialect.externalRef(param({ external, json: true, decimal: edge, compared: true }), 'number');

/**
 * One bound of the decimals that round to a number ({@link decimalEdge}) as
 * the text a `numeric` parameter takes, what a slot marked `numeric` binds: an
 * infinity's open side is the infinity itself, and an external that is no
 * number binds `null`, which its comparison's type guard has already ruled out.
 * @param {unknown} value
 * @param {'low' | 'high' | 'lowExclusive' | 'highExclusive'} edge
 * @returns {string | null}
 */
export function numericEdge(value, edge) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  const bound = decimalEdge(value, edge);
  return bound === 'true' ? 'Infinity' : bound === 'null' ? '-Infinity' : bound;
}

/**
 * Whether a list external holds an item of a kind — an array's elements, an
 * object's member values — as the JSON a slot marked `holds` binds.
 * @param {unknown} value
 * @param {'text' | 'number'} kind
 * @returns {string}
 */
export function listHolds(value, kind) {
  const items = Array.isArray(value) ? value : value !== null && typeof value === 'object' ? Object.values(value) : [];
  const type = kind === 'text' ? 'string' : 'number';
  return JSON.stringify(items.some((item) => typeof item === type));
}

/** A slot of a disjunct read for its pair shape (`foldPairs`), as its comparisons spell it: NUL, which
 * no identifier and no text the server holds carries. */
// eslint-disable-next-line no-control-regex
const PLACEHOLDER = /\u0000(\d+)\u0000/g;

/** The SQL operator of each comparison. @type {Record<string, string>} */
const SYMBOLS = { eq: '=', ne: '<>', lt: '<', le: '<=', gt: '>', ge: '>=' };

/**
 * A member compared with a literal: a number, on an engine that reads the
 * member by its decimal digits, against the interval of decimals that round
 * to it ({@link decimalComparison}), its edges bound as literals the
 * member's own type takes, so a column still seeks; anything else as itself.
 * An infinity's interval runs from the decimal at which numbers round to it
 * to the infinity a `numeric` holds, both edges closed, so a member a writer
 * spelled past the double range compares as the engine's infinity does.
 * `ne` answers the difference.
 * @param {any} dialect @param {(slot: any) => string} param
 * @param {string} op @param {string} member @param {unknown} lit
 * @returns {string}
 */
function literalComparison(dialect, param, op, member, lit) {
  if (!(dialect.decimalDigits && typeof lit === 'number' && !Number.isNaN(lit)))
    return `${member} ${SYMBOLS[op]} ${param({ literal: lit })}`;
  const infinite = !Number.isFinite(lit);
  // a tie the double keeps leaves its edge outside the bound beyond it
  const closed = infinite || decimalEdge(lit, 'low') !== decimalEdge(lit, 'lowExclusive');
  const edgeOf = (/** @type {'low' | 'high' | 'lowExclusive' | 'highExclusive'} */ edge) => (infinite && (edge === 'low') !== (lit > 0)
    ? String(lit) : decimalEdge(lit, edge));
  const compared = decimalComparison((edge) => param({ literal: edgeOf(edge) }), op === 'ne' ? 'eq' : op, member, closed);
  return op === 'ne' ? `NOT (${compared})` : compared;
}

/**
 * A member's membership in a list's numbers, on an engine that reads the
 * member by its decimal digits (`dialect.decimalDigits`): in the interval of
 * decimals that round to one of them, as {@link decimalComparison} reads one.
 * A list over a column of a table the statement names, or over the read an
 * index beside its column keys (`seek`), binds each
 * number's edges (an external's through its slot, `intervals`), so the
 * column's index still seeks (`dialect.intervalIn`); any other member is
 * read as the double the engine holds (`doubleRead`) against the list's
 * doubles — the same answer, hashed once per row, where an interval test
 * would cost one per row and item. A column that holds its member as JSON
 * (`seek.json`) is compared with each edge read as a JSON number. No list here holds an infinity, which
 * its JSON would spell `null`: a literal list's is compared on its own (the
 * planner's membership plan), and an external list holding one runs in the
 * engine.
 * @param {any} dialect @param {(slot: any) => string} param @param {string} value - the member
 * @param {{ numbers: number[] } | { external: string }} list
 * @param {{ table: string, column: string | ((row: string) => string), json?: boolean, branched?: boolean } | null} seek -
 *   `column` a column's name, or the read of an expression an index keys off the joined row; `branched`:
 *   the membership is one kind's branch of an external list's, beside the other kind's in an `OR`
 * @returns {string}
 */
function decimalMembership(dialect, param, value, list, seek) {
  if (seek !== null && dialect.intervalIn !== undefined) {
    const tuples = 'numbers' in list ? param({ literal: decimalIntervals(list.numbers) })
      : param({ external: list.external, json: true, list: true, intervals: true });
    return dialect.intervalIn(value, tuples, seek.table, seek.column,
      (/** @type {string} */ member, /** @type {(index: number) => string} */ edgeAt) =>
        decimalComparison((edge) => edgeAt(INTERVAL_EDGES.indexOf(edge)), 'eq', member), seek.json === true,
      seek.branched === true);
  }
  const listSql = 'numbers' in list ? param({ literal: numberList(list.numbers) })
    : param({ external: list.external, json: true, list: true });
  return inListSql(dialect, dialect.doubleRead(value), listSql, 'double');
}

/**
 * Whether an entity column is compared with a literal or a list by the
 * intervals of decimals that round to its numbers: a `number` or `integer`
 * column the store made (no codec), on an engine that reads it by its
 * decimal digits — but not a key or a column referencing one, which may be
 * declared as the allocation a database-allocated key takes (`bigserial`),
 * where an interval's fractional edge is no value the column's type reads
 * and a safe integer's interval holds no integer but itself; such a column
 * keeps the exact comparison, which the server types from the column, and
 * its index order ({@link entityOrderRead} orders every other one by the
 * double), unless the open read it as held by its storage without the key's
 * CHECK (`keyDigits`: a `numeric` an earlier release created, where another
 * writer may have spelled a key by any digits; under the CHECK it holds only
 * digits whose exact comparison is the double's). Its comparison with a
 * literal or a list, its order and its comparison with another column are
 * then every other number column's. Under the CHECK (`keyDigits: 'unsafe'`)
 * only a literal or a literal list holding a number at or past 2^53, whose
 * digits the CHECK leaves the writer's, and an external list, which may hold
 * one, compare so.
 * @param {any} dialect @param {any} ref - the column's ref
 * @param {readonly number[] | null} [numbers] - the literals it is compared with, where the statement holds them;
 *   `null` for an external list, whose numbers it does not hold, any of which may lie at or past 2^53
 * @returns {boolean}
 */
const decimalColumn = (dialect, ref, numbers) => dialect.decimalDigits && ref.codec === undefined
  && (ref.holdsKey !== true || ref.keyDigits === true
    || ref.keyDigits === 'unsafe' && (numbers === null || numbers !== undefined && numbers.some(pastSafeDigits)))
  && (ref.storage === 'number' || ref.storage === 'integer');

/**
 * Whether a column holding a key compares with another key exactly: a key,
 * or a column referencing one, that the open did not read without the key's
 * CHECK (`keyDigits: true`, a writer's digits, which compare as doubles).
 * @param {{ holdsKey?: boolean, keyDigits?: true | 'unsafe' }} ref @returns {boolean}
 */
const exactKey = (ref) => ref.holdsKey === true && ref.keyDigits !== true;

/** A number at or past 2^53 in magnitude, where a key's CHECK leaves a writer's digits its own (`keyDigits: 'unsafe'`).
 * @param {number} value @returns {boolean} */
const pastSafeDigits = (value) => Math.abs(value) >= 2 ** 53;

/**
 * The member a comparison reads: as the double the engine holds where the
 * other side holds an integer past 2^53 ({@link beyondSafeInteger}), as
 * itself otherwise — and so through its index.
 * @param {any} dialect @param {string} valueSql @param {boolean} wide
 * @returns {string}
 */
const comparedAs = (dialect, valueSql, wide) => (wide ? dialect.numberRead(valueSql) : valueSql);

/**
 * A membership list's numbers as one JSON parameter. A list holding an
 * integer past 2^53 spells each such integer with an exponent
 * (`1.152921504606847e+18`), which SQLite's JSON reads as the double and
 * not as the integer the shortest digits name (PostgreSQL reads both
 * spellings as one `numeric`); the member is then read as a double too
 * ({@link comparedAs}).
 * @param {number[]} numbers
 * @returns {string}
 */
const numberList = (numbers) => (numbers.some(beyondSafeInteger)
  ? `[${numbers.map((value) => (beyondSafeInteger(value) ? value.toExponential() : JSON.stringify(value))).join(',')}]`
  : JSON.stringify(numbers));

/** Physical text expressions must not inherit an application's collation:
 * the one rule every comparison and ordering over a mapped column follows
 * (a uuid column is text there, compared by the spelling it stores).
 * A load's order and keyset terms pass their mapping column, which lets a
 * dialect spell the bare column where that seeks; no other caller does.
 * @param {{ codec?: string }} ref @param {string} sql @param {any} dialect @param {any} [column] @returns {string} */
export const physicalComparable = (ref, sql, dialect, column = undefined) => ref.codec !== undefined
  ? dialect.physicalCompare?.(ref.codec, sql, column)
    ?? (['text', 'date', 'datetime', 'uuid'].includes(ref.codec) ? dialect.codepoint(sql) : sql) : sql;
const physicalValueType = (ref, sql, dialect) => ref.codec !== undefined
  ? dialect.physicalValueType?.(ref.codec, sql) ?? dialect.valueTypeOf(sql) : dialect.valueTypeOf(sql);

/** The narrowest column a PostgreSQL `integer` codec maps is a `smallint`. */
const SMALLINT_MAX = 32767;

/**
 * A literal's parameter against an `integer`-codec column: one outside
 * `smallint`, the narrowest column the codec maps, is spelled as
 * {@link integerParameter} spells it, so PostgreSQL does not refuse it for
 * the column's width; a literal within `smallint`, which every such column
 * takes, binds as itself. The planner has folded a fraction, an infinity and
 * a magnitude past 64 bits already, so what reaches here is an integer
 * `bigint` holds.
 * @param {any} dialect @param {{ codec?: string }} ref @param {unknown} lit @param {string} paramSql
 * @returns {string}
 */
const integerColumnLiteral = (dialect, ref, lit, paramSql) => (typeof lit === 'number'
  && (lit > SMALLINT_MAX || lit < -SMALLINT_MAX - 1) ? integerParameter(dialect, ref.codec, paramSql) : paramSql);

/**
 * A promoted path the dialect's JSON path grammar cannot spell (a
 * member name holding a double quote or a control character) — or, in
 * a collection's statement, a fold over a member the schema does not
 * type on an engine with no untyped column, or, in a collection's or an
 * entity query's statement, a string literal the server cannot hold
 * ({@link serverHolds}). The planner promotes by
 * SCHEMA, not by grammar, so the query engines catch this and run the
 * document in the set residual instead; a statement that has no
 * residual (a graph load) refuses it with its own code.
 */
export class UnrepresentablePath extends Error {}

/**
 * Whether the server behind a dialect holds a string bound as a value.
 * PostgreSQL's text and jsonb hold no U+0000 (the server refuses the
 * statement), and its jsonb refuses the escape of a lone surrogate, which
 * a membership list's JSON text spells one as; no document it stores
 * holds either. SQLite holds both. A lone surrogate bound as text reaches
 * either server as U+FFFD, which the planner keeps out of the statement.
 * @param {any} dialect
 * @param {string} text
 * @param {boolean} asJson - bound inside a JSON value
 * @returns {boolean}
 */
function serverHolds(dialect, text, asJson) {
  if (dialect.name !== 'postgres') return true;
  return !text.includes('\u0000') && (!asJson || text.isWellFormed());
}

/**
 * Whether the database receives a string bound as a value as it was
 * written: as text, a lone surrogate reaches either server as U+FFFD (a
 * driver encodes UTF-8), which the database would compare in its place;
 * inside a JSON value it crosses as its escape, which SQLite reads back
 * as written and PostgreSQL refuses ({@link serverHolds}). The bind-time
 * rule for an external, whose value the planner never sees.
 * @param {any} dialect
 * @param {string} text
 * @param {boolean} asJson - bound inside a JSON value
 * @returns {boolean}
 */
export function bindsAsWritten(dialect, text, asJson) {
  return (asJson || text.isWellFormed()) && serverHolds(dialect, text, asJson);
}

/**
 * Whether a planned predicate binds a string literal the server behind a
 * dialect cannot hold ({@link serverHolds}): a statement with no engine
 * path — a profile's mandatory predicate, a graph load, a native mutation —
 * refuses it by its own code, where a query document runs in the residual.
 * @param {any} dialect @param {any} pred @returns {boolean}
 */
export function bindsUnheldText(dialect, pred) {
  return bindsText(pred, (text, listed) => !serverHolds(dialect, text, listed));
}

/** What a literal the server cannot hold is. */
const UNHELD_TEXT = 'a string literal holding U+0000, or a list item holding U+0000 or a lone surrogate, '
  + 'is not a value this server holds';

/** The reason a statement with no engine path refuses such a literal. */
export const UNHELD_TEXT_REFUSAL = `${UNHELD_TEXT}, and this statement has no engine path to compare it; `
  + 'select the rows through execute(), which answers it in the engine';

/** The reason a literal the server cannot hold sends a collection's or an
 * entity's document to the set residual. */
const SERVER_TEXT = `${UNHELD_TEXT}; the call runs in the residual over every row it reads`;

/**
 * A membership list's string items as the JSON text one slot binds, refused
 * when the server holds one of them in no JSON value ({@link serverHolds}),
 * which the query engines catch to run the document in the set residual.
 * @param {any} dialect @param {string[]} texts @returns {string}
 */
function textList(dialect, texts) {
  if (texts.some((text) => !serverHolds(dialect, text, true))) throw new UnrepresentablePath(SERVER_TEXT);
  return JSON.stringify(texts);
}

/**
 * Refuse a slot whose string literal the server cannot hold
 * ({@link serverHolds}), which the query engines catch to run the
 * document in the set residual.
 * @param {any} dialect @param {ParamSlot} slot
 */
function refuseUnheldLiteral(dialect, slot) {
  if ('literal' in slot && typeof slot.literal === 'string' && !serverHolds(dialect, slot.literal, false))
    throw new UnrepresentablePath(SERVER_TEXT);
}

/**
 * A table that takes every spelling of the dialect's row identity as a
 * column name (SQLite's `rowid`, `oid` and `_rowid_`) has no row identity
 * to order its rows by, so a statement that must reproduce the engine's
 * order of the rows runs in the residual instead.
 */
export class UnrepresentableIdentity extends Error {}

/**
 * The rows of a grouping, numbered in the order the engine meets them: a
 * derived table that carries what the statement reads of each row and the
 * number of the row under `order`. A group's first row is the least number
 * among its rows, so the groups come out in the order of their first
 * appearance when the statement orders them by {@link firstRowNumber}. The
 * database refuses a window function inside an aggregate, which is why the
 * number is made one level down. The table's name starts with a digit, so that
 * no table's name prefixes it in a scan narrative.
 * @param {(name: string) => string} q - the dialect's identifier quoting
 * @param {{ columns: string[], from: string, where: string, order: string[] }} rows -
 *   what each row carries, the source and its `WHERE` clause (with its leading
 *   space, or empty), and the terms that number the rows
 * @returns {string} the derived table with its alias, for a `FROM` clause
 */
function numberedRows(q, { columns, from, where, order }) {
  return `(SELECT ${[...columns, `ROW_NUMBER() OVER (ORDER BY ${order.join(', ')}) AS ${q('_rn')}`].join(', ')} `
    + `FROM ${from}${where}) AS ${q('0rows')}`;
}

/** The term that puts the groups of {@link numberedRows} in the order of their first rows. */
const firstRowNumber = (/** @type {(name: string) => string} */ q) => `MIN(${q('_rn')})`;

/**
 * The `GROUP BY` and `ORDER BY` terms of a grouping whose keys the selection
 * named `vk<i>`/`tk<i>` and whose aggregates `a<i>`. Tied groups come out by
 * their first row (`firstRow`). An order that ranks every two groups apart
 * ({@link ranksGroupsApart}) leaves no tie to break, and its keys alone order
 * the groups: they are grouped in the order's sequence and each is ordered
 * with its type beside it, so the order is the grouping's own sequence and a
 * database that groups by sorting reads the groups off that sort rather than
 * sorting them again. `ranks` is false where the rows are numbered, whose
 * first row is the order.
 * @param {(name: string) => string} q - the dialect's identifier quoting
 * @param {any} dialect
 * @param {{ keys: any[], order: 'first-seen' | { index?: number, aggregate?: number, desc: boolean, nullsFirst: boolean }[] }} group
 * @param {(index: number) => string} keyOrder - what orders the key of an index
 * @param {() => string[]} firstRow - the terms that order groups by their first row
 * @param {boolean} ranks - whether an order that ranks the groups apart may stand alone
 * @returns {{ groupBy: string, orderBy: string }}
 */
function groupingClauses(q, dialect, group, keyOrder, firstRow, ranks) {
  const ranked = ranks && ranksGroupsApart(group);
  const sequence = ranked
    ? [...new Set(/** @type {any[]} */ (group.order).flatMap((term) => term.aggregate === undefined ? [term.index] : []))]
    : group.keys.map((_, i) => i);
  const order = group.order === 'first-seen' ? [] : group.order.flatMap((term) => {
    const direction = term.desc ? 'DESC' : 'ASC';
    return term.aggregate === undefined
      ? [`${keyOrder(/** @type {number} */ (term.index))} ${direction}${dialect.orderNulls(term.nullsFirst)}`,
        ...(ranked ? [`${q(`tk${term.index}`)} ${direction}`] : [])]
      : [`${q(`a${term.aggregate}`)} ${direction}${dialect.orderNulls(term.nullsFirst)}`];
  });
  if (!ranked) order.push(...firstRow());
  return { groupBy: sequence.map((i) => `${q(`vk${i}`)}, ${q(`tk${i}`)}`).join(', '), orderBy: order.join(', ') };
}

/**
 * The names of the columns an entity's table has: its mapped members, its
 * foreign keys and, unless it has none, its document. A name a row
 * identity must not share, since the database resolves a name to a column
 * before it resolves it to the row.
 * @param {{ columns: { name: string, physical?: string }[], foreignKeys?: { column: string }[], document?: boolean }} entityMapping
 * @returns {string[]}
 */
export function entityTableColumns(entityMapping) {
  return [...entityMapping.columns.map((column) => column.physical ?? column.name),
    ...(entityMapping.foreignKeys ?? []).map((key) => key.column),
    ...(entityMapping.document === false ? [] : ['doc'])];
}

/**
 * The columns of an entity's row a row residual's tuple fetches, under the
 * names a fetch of the whole row reads them by: every column of the table
 * but its document, which rides as text beside them — on an adopted table
 * its mapped columns, what {@link physicalSelection} selects, since a column
 * layout declares no relation and so no foreign key of its own. The
 * statement names each by its position and the decoder restores these
 * names, so the merge reads the row the set residual's fetch reads.
 * @param {{ columns: { name: string, physical?: string }[], foreignKeys?: { column: string }[] }} entityMapping
 * @returns {string[]}
 */
export function entityRowColumns(entityMapping) {
  return entityTableColumns({ ...entityMapping, document: false });
}

/**
 * The one spelling of a promoted ref's member path, for every emitter:
 * the dialect's path text, or {@link UnrepresentablePath}.
 * @param {any} dialect
 * @param {{ segments: import('./dialect.js').JsonPathSegment[] }} ref
 * @returns {string}
 */
function pathTextOf(dialect, ref) {
  const text = dialect.jsonPathText(ref.segments);
  if (text === null) {
    throw new UnrepresentablePath('a member name the dialect\'s JSON path grammar cannot '
      + 'carry (a double quote or a control character) runs in the residual');
  }
  return text;
}

/**
 * The comparison kind a member's DECLARED schema type implies — what a
 * fold or an ordering over it reads the member as, on every emitter. An
 * undeclared type has none, and the member is read whole. A document
 * member read at another kind is no value at all on an engine whose JSON
 * extraction is typed (PostgreSQL's text form of a number is `NULL`).
 * @param {{ type?: string } | null | undefined} ref
 * @returns {'number' | 'text' | 'boolean' | 'any'}
 */
export function kindOf(ref) {
  return columnKindFor(ref?.type) ?? 'any';
}

/**
 * A document member read as its declared type, the way an ordering over it
 * reads it: a number numerically, a string by code point.
 * @param {any} dialect
 * @param {string} docSql - the document column, qualified
 * @param {{ segments: import('./dialect.js').JsonPathSegment[], type?: string }} ref
 * @returns {string}
 */
export function documentMemberOf(dialect, docSql, ref) {
  return dialect.jsonExtract(dialect.queryDocument(docSql, ref.segments), pathTextOf(dialect, ref), kindOf(ref));
}

/**
 * An entity's order term read as the engine orders it: a number as the
 * double it holds (`doubleRead`), so two spellings of one double tie and the
 * next term decides between them — a document member's, and a `number` or
 * `integer` column's where it holds a writer's digits (`decimalDigits`, the
 * {@link decimalColumn}s and a `number` key). A column holding a key (an
 * `integer` key or a reference to one) is read bare and keeps its index
 * order: it may be the `bigserial` a database-allocated key takes, and two
 * keys are two values the store wrote — unless the open read it without the
 * key's CHECK (`keyDigits: true`), where another writer's digits order as
 * the double too. On SQLite an `integer` column holds
 * no integer the engine reads but as its own double, and a physical table's
 * column orders as its codec; both read bare. A query's order terms, a
 * load's order and keyset terms and an include's order terms read one term
 * alike.
 * @param {any} dialect
 * @param {any} ref - an entity column's (`flavor: 'entity-column'`, or a
 *   load's mapping column, which names no flavor: `storage`, `codec`,
 *   `holdsKey`) or a document member's
 * @param {string} sql - the column as it compares, or the document column
 * @returns {string}
 */
export function entityOrderRead(dialect, ref, sql) {
  if (ref.flavor === 'entity-column' || ref.flavor === undefined)
    return (decimalColumn(dialect, ref) && (ref.holdsKey !== true || ref.keyDigits === true))
      || (ref.storage === 'number' && ref.codec === undefined && dialect.decimalDigits)
      ? dialect.doubleRead(sql) : sql;
  const member = documentMemberOf(dialect, sql, ref);
  return kindOf(ref) === 'number' ? dialect.doubleRead(member) : member;
}

/**
 * How a statement reads each column an index of its table keys by a prefix
 * of its string (`text-prefix.js`, `ddl.js` `prefixed`), by the read it
 * spells: a column's quoted name, or the member an index beside a declared
 * one reads ({@link textComparison}). `'folded'` seeks the prefix and tests
 * the string where the prefix does not answer; `'both'` always tests the
 * string itself too, where an index of the table keys it whole (a table an
 * earlier release created, part of it respelled) or a condition of an index
 * reads it, which the planner proves from the comparison. A column whose
 * every such index is held whole (`ddl.js` `heldWholeOf`) is read as that
 * release read it. Read when a statement is planned, after the open.
 * @param {any} dialect
 * @param {any} plan - the table's DDL plan, as the open verified it
 * @returns {Map<string, 'folded' | 'both'>}
 */
export function prefixReadsOf(dialect, plan) {
  /** @type {Map<string, 'folded' | 'both'>} */
  const reads = new Map();
  if (dialect.textPrefix === undefined || plan == null) return reads;
  /** @type {Map<string, Set<string>>} */
  const whole = plan.heldWhole ?? new Map();
  /** @type {Set<string>} */
  const exact = new Set([...plan.conditionReads ?? []].map((column) => dialect.quoteIdentifier(column)));
  const keyed = [
    ...(plan.expected?.indexes ?? []).flatMap((/** @type {any} */ index) =>
      (index.prefixed ?? []).map((/** @type {string} */ column) => ({ index, sql: dialect.quoteIdentifier(column) }))),
    ...(plan.kindIndexes ?? []).filter((/** @type {any} */ index) => !plan.heldPlain?.has(index.name)).flatMap((/** @type {any} */ index) =>
      index.keys.filter((/** @type {any} */ key) => key.prefixed === true)
        .map((/** @type {any} */ key) => ({ index, sql: 'column' in key ? dialect.quoteIdentifier(key.column) : key.expression }))),
    ...(plan.orderIndexes ?? []).filter((/** @type {any} */ index) => !plan.heldPlain?.has(index.name)).flatMap((/** @type {any} */ index) =>
      index.keys.filter((/** @type {any} */ key) => key.prefixed === true)
        .map((/** @type {any} */ key) => ({ index, sql: dialect.quoteIdentifier(key.column) }))),
  ];
  for (const { index, sql } of keyed) {
    if (whole.get(index.name)?.has(sql) === true) exact.add(sql);
    else reads.set(sql, 'folded');
  }
  for (const sql of reads.keys()) if (exact.has(sql)) reads.set(sql, 'both');
  return reads;
}

/** Each comparison as a prefix of the string answers it ({@link textComparison}). */
const PREFIX_SYMBOLS = Object.freeze({ eq: '=', lt: '<=', le: '<=', gt: '>=', ge: '>=' });

/**
 * A string compared with another through its prefix, which an index keys
 * ({@link prefixReadsOf}): the comparison of the prefixes, a bound the index
 * seeks, and the comparison of the strings. A string shorter than a prefix
 * is its own, so against one the prefixes' comparison is the strings': a
 * literal's is spelled alone, and a bound value's leaves the strings'
 * comparison to a test of its length, a constant of the call, which the
 * planner folds away — a second condition it would price as independent of
 * the first hides how many rows the first finds.
 * @param {any} dialect @param {'folded' | 'both'} mode
 * @param {string} op - any comparison but a difference
 * @param {string} value - the read
 * @param {string} other - what it is compared with, spelled as often as the comparison reads it
 * @param {string} [literal] - the string `other` binds, where the statement is planned for it
 * @returns {string}
 */
export function textComparison(dialect, mode, op, value, other, literal = undefined) {
  const { prefix, length } = dialect.textPrefix;
  const symbol = SYMBOLS[op];
  const exact = `${value} ${symbol} ${other}`;
  if (literal !== undefined && shorterThanPrefix(literal)) {
    const alone = `${prefix(value)} ${symbol} ${other}`;
    return mode === 'both' ? `${alone} AND ${exact}` : alone;
  }
  const bound = `${prefix(value)} ${PREFIX_SYMBOLS[op]} ${prefix(other)}`;
  if (literal !== undefined || mode === 'both') return `${bound} AND ${exact}`;
  const short = `${length(other)} < ${PREFIX_CHARACTERS}`;
  return op === 'lt' || op === 'gt'
    ? `${bound} AND CASE WHEN ${short} THEN ${prefix(value)} ${symbol} ${other} ELSE ${exact} END`
    : `${bound} AND (${short} OR ${exact})`;
}

/**
 * A string's membership in a list through its prefix ({@link
 * textComparison}): among the items' prefixes, and where the string may be
 * longer than one, among the items.
 * @param {any} dialect @param {'folded' | 'both'} mode
 * @param {string} value @param {string} listSql - the list's parameter, spelled as often as the membership reads it
 * @param {boolean} short - whether every item is shorter than a prefix
 * @param {boolean} branched - as {@link inListSql}'s
 * @returns {string}
 */
function textMembership(dialect, mode, value, listSql, short, branched) {
  const { prefix, length } = dialect.textPrefix;
  const among = dialect.inList(prefix(value), listSql, 'text', branched, !short);
  if (short && mode === 'folded') return among;
  const exact = inListSql(dialect, value, listSql, 'text', branched);
  return `${among} AND ${mode === 'both' ? exact : `(${length(value)} < ${PREFIX_CHARACTERS} OR ${exact})`}`;
}

/**
 * Whether a value an index may key by a prefix is NULL, which its prefix is
 * exactly where it is ({@link prefixReadsOf}).
 * @param {any} dialect @param {'folded' | 'both' | undefined} mode @param {string} value @param {string} [test]
 * @returns {string}
 */
function nullTest(dialect, mode, value, test = 'IS NULL') {
  const alone = `${value} ${test}`;
  if (mode === undefined) return alone;
  const keyed = `${dialect.textPrefix.prefix(value)} ${test}`;
  return mode === 'folded' ? keyed : `${keyed} AND ${alone}`;
}

/**
 * What an order term reads, in order: a value no index keys by a prefix as
 * it is; one an index does, by the prefix and then the string (`'full'`),
 * by the prefix alone (`'short'`, {@link prefixWindow}), or as it is
 * (`'plain'`, a read of every row, which the index's order saves nothing).
 * @param {any} dialect @param {Map<string, 'folded' | 'both'>} reads - {@link prefixReadsOf}'s
 * @param {string} value @param {'plain' | 'short' | 'full'} spelling
 * @param {string} [read] - the value as `reads` names it, where a statement reads it under an alias
 * @returns {string[]}
 */
export function prefixOrder(dialect, reads, value, spelling, read = value) {
  return spelling === 'plain' || !reads.has(read) ? [value]
    : [dialect.textPrefix.prefix(value), ...(spelling === 'full' ? [value] : [])];
}

/** The column of a window read in the order of its strings' prefixes that is
 * 1 where a row of it holds a string its prefix does not order alone
 * ({@link prefixWindow}); the statement beside it (`fallback`) answers then. */
export const LONG_FLAG = '_jaren_long';

/**
 * A window ordered by strings an index keys by their prefix: the rows the
 * prefixes' order reads, which the index gives, ordered by the strings and
 * flagged ({@link LONG_FLAG}) where one of them is as long as a prefix or
 * longer. The flag clear, they are the window of the strings' order: every
 * row of a prefix's tie holds the one string, so the terms after it decided
 * the tie. Set, the strings decide among rows the statement did not read,
 * and the caller reads the window again by the strings — which sorts a
 * prefix's every row, the first of them in a column of few values the whole
 * of its tie, where the index stops at the window's end.
 * @param {any} dialect
 * @param {{ selection: string, from: string, alias: string, short: string[], full: string[], long: string[],
 *   window: string }} spec - the rows (`from`, a FROM item and its WHERE), the name they are read by, both
 *   orders, the reads by prefix, and the LIMIT
 * @returns {string}
 */
export function prefixWindow(dialect, { selection, from, alias, short, full, long, window }) {
  const test = long.map((value) => `${dialect.textPrefix.length(value)} >= ${PREFIX_CHARACTERS}`).join(' OR ');
  return `SELECT ${selection}, MAX(CASE WHEN ${test} THEN 1 ELSE 0 END) OVER () AS ${dialect.quoteIdentifier(LONG_FLAG)} `
    + `FROM (SELECT * FROM ${from} ORDER BY ${short.join(', ')} ${window}) AS ${alias} ORDER BY ${full.join(', ')}`;
}

/**
 * Whether a statement may read an ordering's rows in two branches
 * ({@link emptyApartFrom}): the engine's indexes are keyed `NULLS FIRST`
 * with the row identity after (`capabilities.orderedIndexes`), and its
 * parameters are numbered, so a condition spelled in both branches binds
 * one value.
 * @param {any} dialect
 * @returns {boolean}
 */
export function readsEmptyApart(dialect) {
  return dialect.capabilities?.orderedIndexes === true && dialect.parameterRef(1, 'v') !== dialect.parameterRef(2, 'v');
}

/**
 * The columns of a table an index the store creates keys first over every
 * row, `NULLS FIRST` with the row identity after (`ddl.js` `ordersIndex`,
 * its plan's `ordered`), each with what it keys: `'column'`, the column as it
 * stands, or `'double'`, the double the engine holds of a number column
 * whose index declares `doubleOrder` (the index beside, `orderIndexes`).
 * An index the open found held plain, or an index beside it found missing
 * (`ddl.js` `heldPlainOf`: a table an earlier release created, not yet
 * respelled), leads nothing: its statements read the table as that release
 * did. An ordering of such a column whose empty key goes where the index does
 * not place it reads it in two branches ({@link emptyApartFrom}). A column an
 * index keys by a prefix of its string (`'prefix'`) is ordered by it first.
 * @param {any} dialect
 * @param {any} plan - the table's DDL plan, as the open verified it
 * @returns {Map<string, 'column' | 'double' | 'prefix'>}
 */
export function orderedLeadsOf(dialect, plan) {
  /** @type {Map<string, 'column' | 'double' | 'prefix'>} */
  const leads = new Map();
  if (!readsEmptyApart(dialect) || plan == null) return leads;
  /** @type {Set<string>} */
  const plain = plan.heldPlain ?? new Set();
  for (const index of plan.expected?.indexes ?? []) {
    if (index.ordered !== true || index.where !== undefined || plain.has(index.name)) continue;
    const prefixed = (index.prefixed ?? []).includes(index.columns[0])
      && plan.heldWhole?.get(index.name)?.has(dialect.quoteIdentifier(index.columns[0])) !== true;
    // of two indexes a column leads, one held whole, the statements read the prefix
    if (prefixed || leads.get(index.columns[0]) !== 'prefix') leads.set(index.columns[0], prefixed ? 'prefix' : 'column');
  }
  // an index beside one led by another member keys that member as it stands, not a double
  for (const index of plan.orderIndexes ?? []) if (!plain.has(index.name) && 'expression' in index.keys[0]) leads.set(index.column, 'double');
  return leads;
}

/**
 * The FROM item an ordering reads its leading term's index through where
 * that index places the empty key apart from where the ordering does: an
 * ascending ordering with the empty key greatest (`NULLS LAST`), which an
 * index keyed `NULLS FIRST` places first, and a descending one with the
 * empty key greatest (`NULLS FIRST`), which the index read backward places
 * last. Two ordered branches, each limited to the rows the statement can
 * keep: those that hold the key, in the index's order (an `IS NOT NULL`
 * seek, under `bound`, a keyset continuation's leading bound, where
 * given), then those that hold none, by the terms after it (an `IS NULL`
 * seek). The statement orders their union as it ordered the table and
 * keeps its limit, so it answers the same rows; it sorts at most twice
 * `limit` rows. The branch's columns are the table's, under `alias`. The
 * empty rows are ordered as the index holds them, by the row identity, where
 * the terms after the leading one start with it; by those terms alone
 * (`keyed`: a page's, which a tie orders by the key) the key's own index can
 * read them, where the index the term leads holds them by the row.
 * @param {any} dialect
 * @param {{ from: string, alias: string, where: string[], lead: string, desc: boolean, rest: string[],
 *   emptyRest?: string[], limit: number, bound?: string, keyed?: boolean }} spec - the table as the statement names it (`from`,
 *   with its alias), its conditions, the leading term's value and direction, the terms after it as the
 *   statement spells them (of a row without the key, `emptyRest`, where the string a leading prefix is of
 *   orders nothing), and how many rows (its limit plus its offset) the statement can keep
 * @returns {string}
 */
export function emptyApartFrom(dialect, { from, alias, where, lead, desc, rest, emptyRest = rest, limit, bound, keyed = false }) {
  const branch = (/** @type {boolean} */ empty) => `(SELECT * FROM ${from} WHERE `
    + `${[...where, ...(empty || bound === undefined ? [] : [bound]), `${lead} IS ${empty ? '' : 'NOT '}NULL`].join(' AND ')} `
    + `ORDER BY ${[...(empty && keyed ? [] : [`${lead} ${desc && !empty ? 'DESC NULLS LAST' : 'ASC NULLS FIRST'}`]), ...(empty ? emptyRest : rest)].join(', ')} `
    + `${dialect.limitClause(limit)})`;
  return `(${branch(false)} UNION ALL ${branch(true)}) AS ${alias}`;
}

/**
 * An entity column of the number family compared with another member, read
 * as the double the engine holds where the column holds the digits a writer
 * spelled (`decimalDigits`: a `number` or `integer` column the store made,
 * which `5.00000000000000000001` and `5` leave two values and the engine
 * one), so two spellings of one double compare equal. A codec's column
 * holds its own SQL type — a `double precision` the double, an integer type
 * an integer — and an engine whose column holds a number as an integer or a
 * double holds no integer the engine reads but its own double; either
 * compares bare.
 * @param {any} dialect @param {{ codec?: string }} ref @param {string} sql - the column as it compares
 * @returns {string}
 */
const numberColumnRead = (dialect, ref, sql) => (dialect.decimalDigits && ref.codec === undefined ? dialect.doubleRead(sql) : sql);

/**
 * Two entity columns a join or a hop's correlation compares. Two numbers
 * compare as the doubles the engine holds (`doubles`, {@link
 * numberColumnRead}) — an equality of two columns that both hold a
 * writer's digits through `doubleEqual`, which keeps either column's index
 * in reach, and where one side alone holds a key (`key`), that key exactly
 * against the other's double, through the key's index — and anything else,
 * two key columns among them, as stored.
 * @param {any} dialect @param {string} op
 * @param {{ codec?: string, indexed?: boolean, holdsKey?: boolean }} left @param {string} leftSql - the column as it compares
 * @param {{ codec?: string, indexed?: boolean, holdsKey?: boolean }} right @param {string} rightSql
 * @param {boolean} doubles
 * @param {'left' | 'right'} [key] - the side that alone holds a key
 * @param {{ left?: 'folded' | 'both', right?: 'folded' | 'both' }} [prefixes] - how each side is read by its prefix
 *   ({@link prefixReadsOf})
 * @returns {string}
 */
function columnPairComparison(dialect, op, left, leftSql, right, rightSql, doubles, key = undefined, prefixes = {}) {
  if (!doubles && op !== 'ne' && (prefixes.left !== undefined || prefixes.right !== undefined)) {
    // the strings' own equality beside the prefixes' where an index keys a side whole, which it seeks
    const mode = op !== 'eq' || prefixes.left !== 'folded' && left.indexed === true || prefixes.right !== 'folded' && right.indexed === true
      || prefixes.left === 'both' || prefixes.right === 'both' || left.holdsKey === true || right.holdsKey === true ? 'both' : 'folded';
    return textComparison(dialect, mode, op, leftSql, rightSql);
  }
  if (doubles && op === 'eq' && dialect.doubleEqual !== undefined && left.codec === undefined && right.codec === undefined)
    return dialect.doubleEqual(leftSql, rightSql, key);
  const read = (/** @type {{ codec?: string }} */ ref, /** @type {string} */ sql) => (doubles ? numberColumnRead(dialect, ref, sql) : sql);
  return `${read(left, leftSql)} ${SYMBOLS[op]} ${read(right, rightSql)}`;
}

/**
 * Whether an integer sum over `valueSql` is exact in double arithmetic,
 * as a column beside the aggregate: every partial sum is exact when the
 * largest magnitude times the number of terms fits in ±(2^53 - 1). The
 * magnitude is read as a double, so the guard itself cannot overflow an
 * integer; a query engine answers a group or total that fails it from the
 * engine instead. A JSON number past the double range, which only a writer
 * other than the store can put in a document, has no double to be read
 * as: PostgreSQL refuses that cast, where SQLite reads an infinity.
 * @param {any} dialect
 * @param {string} valueSql
 * @returns {string}
 */
function exactSum(dialect, valueSql, asDouble = dialect.numberCast) {
  return `(COUNT(${valueSql}) = 0 OR `
    + `MAX(ABS(${asDouble(valueSql)})) <= 9007199254740991 / COUNT(${valueSql}))`;
}

/**
 * One aggregate of a grouping as the select list carries it. A sum over no
 * values is the engine's `0`, so the statement answers `0` there too: the
 * groups ordered by it place a group with no value where the engine does,
 * and what the decoder reads is what the order saw. Naming that value also
 * works in a PostgreSQL ORDER BY.
 * @param {{ empty: string }} entry
 * @param {string} aggregateSql
 * @returns {string}
 */
function groupedAggregate(entry, aggregateSql) {
  return entry.empty === 'zero' ? `COALESCE(${aggregateSql}, 0)` : aggregateSql;
}

/**
 * One term of an integer sum or average, folded as a double. A term past
 * ±(2^53 - 1) is left out of the fold: {@link exactSum} reads the term
 * itself, so a run holding one fails its guard and is answered by the
 * engine, and the accumulator never meets a magnitude that could overflow
 * it — PostgreSQL raises that overflow, aborting an open transaction,
 * where SQLite answers an infinity. Inside the guard every term passes
 * unchanged, so an answer the guard admits is the plain double sum.
 * @param {any} dialect
 * @param {string} valueSql
 * @returns {string}
 */
function exactTerm(dialect, valueSql) {
  return dialect.numberCast(
    `CASE WHEN ${valueSql} BETWEEN -9007199254740991 AND 9007199254740991 THEN ${valueSql} END`);
}

/**
 * The exactness guards of a native temporal bucket, by aggregate: a column
 * name for each sum or average over an `integer` member, `null` for every
 * other aggregate (a floating one keeps the database's own sum). The
 * bucket's members are named by the document, so the names are clear of
 * every one of them rather than fixed.
 * @param {{ as: string, aggregates: { fn: string, ref: any, as: string }[] }} bucket
 * @returns {(string | null)[]}
 */
export function bucketGuards(bucket) {
  const taken = new Set([bucket.as, ...bucket.aggregates.map((entry) => entry.as)]);
  let prefix = '_safe';
  while (bucket.aggregates.some((_, i) => taken.has(`${prefix}${i}`))) prefix = `_${prefix}`;
  return bucket.aggregates.map((entry, i) => ((entry.fn === 'sum' || entry.fn === 'avg')
    && entry.ref?.type === 'integer' ? `${prefix}${i}` : null));
}

/**
 * The name of the column that counts the rows of a native bucket whose
 * reading is absent, or `null` when the plan asks for none. It is clear of
 * every name the document gave the bucket's members.
 * @param {{ as: string, aggregates: { as: string }[], reading?: any }} bucket
 * @returns {string | null}
 */
export function bucketAbsentGuard(bucket) {
  if (bucket.reading === undefined) return null;
  const taken = new Set([bucket.as, ...bucket.aggregates.map((entry) => entry.as)]);
  let name = '_absent';
  while (taken.has(name)) name = `_${name}`;
  return name;
}

/** A comparison of schema-compatible paths is false if either is absent.
 * @param {any} pred @param {(ref: any) => { value: string, present: string }} read */
function compareRefs(pred, read) {
  const left = read(pred.left);
  const right = read(pred.right);
  const symbol = SYMBOLS[pred.op];
  return `(${left.present} AND ${right.present} AND ${left.value} ${symbol} ${right.value})`;
}

/**
 * The TOTAL form of a literal or list comparison, or of a string
 * operator, on an engine whose extraction at a kind is typed
 * (`typedExtract`): the value's own SQL NULL already says "absent, null
 * or another JSON type", so the comparison needs no discriminator
 * beside it — the value's presence IS the type guard, and a row the
 * form cannot answer is FALSE, never NULL.
 * @param {string} valueSql - the member read at the comparison's kind
 * @param {string} form - the comparison over `valueSql`, its slots bound
 * @returns {string}
 */
function typedTotal(valueSql, form) {
  return `(${valueSql} IS NOT NULL AND ${form})`;
}

/**
 * The typed `ne`: presence is kept through the member's JSON value,
 * which is NULL only for an ABSENT member, so a stored null and a value
 * of another JSON type are present and differ while an absent member
 * answers false — exactly the engine's answer.
 * @param {string} presentSql - the member as JSON
 * @param {string} valueSql - the member read at the literal's kind
 * @param {string} differsSql - the member's difference from the literal,
 *   over `valueSql` ({@link literalComparison})
 * @returns {string}
 */
function typedDiffers(presentSql, valueSql, differsSql) {
  return `(${presentSql} IS NOT NULL AND (${valueSql} IS NULL OR ${differsSql}))`;
}

/**
 * @typedef {{ external: string, nullable?: boolean, json?: boolean, list?: boolean, intervals?: boolean, digits?: 'low' | 'high',
 *     decimal?: 'low' | 'high' | 'lowExclusive' | 'highExclusive', numeric?: boolean, compared?: boolean,
 *     holds?: 'text' | 'number' } | { literal: unknown } |
 *   { derived: { kind: 'bboxAxis', external: string,
 *     axis: 'w' | 's' | 'e' | 'n' } } |
 *   { derived: { kind: 'circleAxis', centre: { external: string } | { literal: unknown },
 *     radius: { external: string } | { literal: unknown }, axis: 'w' | 's' | 'e' | 'n' } } |
 *   { typed: { seek: string, type: 'number' | 'text' } }} ParamSlot
 *   Four kinds, closed. A DERIVED slot is the escape for a value SQL
 *   cannot bind at all: a GeoJSON region arrives as an external object,
 *   and what the statement needs is one edge of its bounding box, so
 *   the binder computes that edge from the bound value. It is the same
 *   shape the prefix successor uses — compute in JavaScript what SQL
 *   cannot, bind an ordinary parameter — and it stays closed on
 *   purpose: a general expression slot would be a second query language
 *   living in the emitter. An external slot marked `digits` binds one
 *   edge (`low`, `high`) of the interval of integers that round to a
 *   number past 2^53, for a member the database reads by its digits
 *   (`dialect.integerDigits`); one marked `decimal` binds one bound of
 *   the interval of decimals that round to it, as JSON text, for a member
 *   the database reads by its decimal digits (`dialect.decimalDigits`,
 *   `decimalEdge`), and marked `numeric` too, binds that bound as the
 *   decimal text a `numeric` parameter takes (an infinity's open side
 *   as the infinity, `null` where the external is no number), so that a
 *   number column compares with it bare and seeks; a membership list's
 *   marked `intervals` binds the
 *   edge tuples of its numbers' intervals (`decimalIntervals`) instead of
 *   its JSON, and one marked `holds` binds whether the list holds an item
 *   of that kind, as JSON `true` or `false`; any other value binds as
 *   itself. Every
 *   slot of a guarded external comparison is marked `compared`: it
 *   answers as the engine does for a number past 2^53 too.
 *
 *   A TYPED slot is the other direction: a scalar whose JSON type is
 *   PROVEN before the statement binds — the database's own answer to
 *   one of the plan's seeks, read from a column of declared type. An
 *   external's type is only knowable at bind time, so its comparison
 *   carries a text branch beside a number branch; a typed slot carries
 *   one guarded comparison, the same shape a literal gets, and the
 *   binder refuses a value of the wrong type before any SQL runs.
 */

/**
 * The SQL for one string predicate. The prefix case is the only one
 * with an index-usable spelling: a function of the value (`substr`) or
 * a pattern match (`LIKE`) can only be scanned, while the half-open
 * range `value >= p AND value < successor(p)` is a seek, and holds
 * exactly the values beginning with `p` under a code-point ordering.
 * The planner reaches here only with a non-empty literal pattern, so
 * the successor is computable at emit time and needs no slot kind of
 * its own; the one pattern that has no successor keeps the scannable
 * form, which is correct, merely slow.
 * @param {any} dialect
 * @param {(slot: ParamSlot) => string} param
 * @param {string} valueSql
 * @param {any} pred
 * @param {'folded' | 'both'} [mode] - how the value is read by its prefix ({@link prefixReadsOf})
 * @returns {string}
 */
function stropForm(dialect, param, valueSql, pred, mode = undefined) {
  const pattern = pred.operand.lit;
  const bind = () => param({ literal: pattern });
  if (pred.kind === 'ends')
    return dialect.strEndsWith(valueSql, bind(), bind(), bind());
  if (pred.kind === 'contains')
    return dialect.strContains(valueSql, bind());
  const upper = codePointPrefixSuccessor(pattern);
  if (upper === null) return dialect.strStartsWithExact(valueSql, bind(), bind());
  const lower = bind(), beyond = param({ literal: upper });
  return mode === undefined ? dialect.strStartsWith(valueSql, lower, beyond)
    : `(${textComparison(dialect, mode, 'ge', valueSql, lower, pattern)} AND ${textComparison(dialect, mode, 'lt', valueSql, beyond, upper)})`;
}

/**
 * {@link literalComparison}, of a value an index keys by a prefix of its
 * string through that prefix ({@link textComparison}).
 * @param {any} dialect @param {(slot: any) => string} param
 * @param {string} op @param {string} value @param {unknown} lit
 * @param {'folded' | 'both'} [mode]
 * @returns {string}
 */
function scalarComparison(dialect, param, op, value, lit, mode = undefined) {
  return mode === undefined || op === 'ne' || typeof lit !== 'string' ? literalComparison(dialect, param, op, value, lit)
    : textComparison(dialect, mode, op, value, param({ literal: lit }), lit);
}

/**
 * The name a dialect uses for one slot's parameter reference.
 * @param {ParamSlot} slot
 * @returns {string}
 */
function slotName(slot) {
  if ('external' in slot) return slot.external;
  if ('derived' in slot) return slot.derived.kind === 'bboxAxis' ? slot.derived.external : 'circle';
  if ('typed' in slot) return slot.typed.seek;
  return 'value';
}

/** Where each edge sits in a `[west, south, east, north]` box. */
const BOX_AT = { w: 0, s: 1, e: 2, n: 3 };


/**
 * Bind one edge of the probe box: a plan-time literal box binds its own
 * number, an external one binds a derived slot the binder computes from
 * the value at call time.
 *
 * A positional dialect numbers parameters by the statement's TEXT
 * order, so this is called in the order the placeholders appear and
 * never in the order the box carries its edges.
 * @param {any} probe
 * @param {(slot: ParamSlot) => string} param
 * @param {'w' | 's' | 'e' | 'n'} axis
 * @returns {string}
 */
function probeEdge(probe, param, axis) {
  if ('circle' in probe)
    return param({ derived: { kind: 'circleAxis', ...probe.circle, axis } });
  return 'box' in probe
    ? param({ literal: probe.box[BOX_AT[axis]] })
    : param({ derived: { kind: 'bboxAxis', external: probe.ext, axis } });
}

/**
 * Emit one plan as SQL plus its ordered parameter slots.
 * @param {import('./algebra.js').Plan} plan
 * @param {any} dialect
 * @param {{ table: string, keyColumn: string, docColumn: string, doubleColumns?: Set<string>,
 *   safeIntegerColumns?: Set<string>, indexedColumns?: Map<string, 'leads' | 'follows'>, kindExpressions?: Set<string>,
 *   typedColumns?: Map<string, { kind: string, pathText: string }>,
 *   prefixReads?: Map<string, 'folded' | 'both'>, orderedLeads?: Map<string, 'column' | 'double' | 'prefix'> }} physical - the
 *   table's names, the generated columns that hold a number as a double, those whose integers the
 *   schema bounds within ±(2^53 − 1), those a B-tree index keys (leading one that holds every row,
 *   or otherwise), and those an index the store keys `NULLS FIRST` leads over every row, by what
 *   it keys ({@link orderedLeadsOf}), and the reads an index keys by a prefix ({@link prefixReadsOf})
 * @param {boolean} [probeWide] - whether an ordering may read an integer column bare behind
 *   the dialect's `windowUnlessWide`, or a string by its prefix alone ({@link prefixWindow}); `false`
 *   emits the statement that orders by the double and the string
 * @returns {{ sql: string, slots: ParamSlot[], seeks?: any[], columns: string[],
 *   fallback?: { sql: string, slots: ParamSlot[] }, wide?: string[] }} `columns` are the generated
 *   columns the statements spell; `fallback`, beside a statement that orders an integer column bare
 *   behind the dialect's probe, is the one that answers when the probe finds a number past
 *   ±(2^53 − 1), and `wide` the columns that statement answers beside the window's own: its flag
 *   ({@link WIDE_FLAG}) first, the keys it orders by and the row identity ({@link WIDE_ROW}); of a
 *   window read by its strings' prefixes, its own flag ({@link LONG_FLAG}) alone
 */
/** The column of a probed window's statement that is 1 when its probe found a
 * number past ±(2^53 − 1), and the row identity its window selects, NULL on
 * the one row an empty window answers ({@link emitPlan}'s `wide`). */
export const WIDE_FLAG = '_jaren_wide';
export const WIDE_ROW = '_jaren_row';

export function emitPlan(plan, dialect, physical, probeWide = true) {
  if (plan.group !== null && plan.aggregate?.fn === 'count') {
    const inner = emitPlan({ ...plan, aggregate: null }, dialect, physical);
    return { ...inner, sql: `SELECT COUNT(*) AS ${dialect.quoteIdentifier('value')} `
      + `FROM (${inner.sql}) AS ${dialect.quoteIdentifier('_groups')}` };
  }
  const q = dialect.quoteIdentifier;
  const docColumn = q(physical.docColumn);
  /** @type {Map<string, 'folded' | 'both'>} */
  const prefixReads = physical.prefixReads ?? new Map();
  /** The generated columns the statements spell, which is what an index is
   * read through. @type {Set<string>} */
  const spelled = new Set();
  /** A generated column's name in SQL, noted as read. @param {string} name */
  const col = (name) => {
    spelled.add(name);
    return q(name);
  };
  /** @type {ParamSlot[]} */
  const slots = [];
  // the statement being emitted owns its slots: a positional dialect
  // numbers by that statement's own text order, so a SEEK emitted
  // beside the main statement numbers from one again
  let sink = slots;
  /** While a disjunct is read for its pair shape ({@link pairShape}), the slots it binds, each spelled as a
   * placeholder in their place; `null` binds them. @type {ParamSlot[] | null} */
  let shaping = null;
  const param = (slot) => {
    if (shaping !== null) {
      shaping.push(slot);
      return `\u0000${shaping.length - 1}\u0000`;
    }
    refuseUnheldLiteral(dialect, slot);
    sink.push(slot);
    return dialect.parameterRef(sink.length, slotName(slot));
  };

  /**
   * SQL for a ref's VALUE: the generated column when one exists AND
   * this dialect can compare that column's declared type against a
   * value of `kind`. Where it cannot — an engine whose columns carry a
   * real SQL type, asked to compare a text column with a number — the
   * member is read out of the document instead. Same answer, unindexed,
   * and never a type error the row's own type guard already excludes.
   * A member the schema lets hold more than one kind has a column that
   * is either untyped (`wholeColumn`), which holds the member as the
   * document does and answers every kind, or of its FIRST type, which a
   * value of another kind does not survive intact (a TEXT column holds the
   * number 2 as '2') and which therefore answers its own kind alone. A
   * column spelled by a path text that reads a step off the wrong kind of
   * container (`unpinned`: the schema leaves the container open, and the
   * table holds the column unguarded) gives way to the guarded document
   * where the dialect guards one.
   * @param {any} ref
   * @param {'any' | 'text' | 'number' | 'boolean'} [kind]
   */
  const valueOf = (ref, kind = 'any') => (readsColumn(ref, kind) ? col(ref.column) : documentRead(ref, kind));
  /** Whether {@link valueOf} reads a ref's generated column at a kind.
   * @param {any} ref @param {'any' | 'text' | 'number' | 'boolean'} kind */
  const readsColumn = (ref, kind) => ref.column !== null && dialect.columnUsableFor(ref.type, kind)
    && !(ref.mixed === true && ref.wholeColumn !== true && kind !== 'any' && kind !== kindOf(ref))
    && !(ref.unpinned === true && docOf(ref) !== docColumn);
  /** A ref's member read off the document at a kind.
   * @param {any} ref @param {'any' | 'text' | 'number' | 'boolean'} kind */
  const documentRead = (ref, kind) => dialect.jsonExtract(docOf(ref), pathText(ref), kind);
  /**
   * Whether a comparison at `kind` that {@link valueOf} answers by a ref's
   * own column reads there a member of that kind held as the column's type,
   * on an engine whose column converts what it holds (`typedExtract` off): a
   * `TEXT` column holds the number 7 as '7' and 7.0 as '7.0', and a `REAL` or
   * `INTEGER` one the string '07' as 7, as a store that validates nothing
   * may hold them. Such a comparison reads the member off the document, as
   * the engine does, and the column bounds the rows it reads where it can:
   * a number among {@link numberTexts}, a string's equality at its own seek.
   * @param {any} ref @param {'text' | 'number'} kind
   */
  const heldAcross = (ref, kind) => {
    if (dialect.typedExtract === true || !readsColumn(ref, kind)) return false;
    const typed = physical.typedColumns?.get(ref.column);
    return typed !== undefined && typed.pathText === pathText(ref)
      && (kind === 'number' ? typed.kind === 'text' : typed.kind !== 'text');
  };
  /** The range of a `TEXT` column that holds every JSON number it may hold,
   * as its text: a minus sign or a digit first ('-7', '7.0', '1.0e+21', a
   * finite number's every text), which the column's index seeks.
   * @param {any} ref */
  const numberTexts = (ref) => `${col(ref.column)} >= ${sl('-')} AND ${col(ref.column)} < ${sl(':')}`;
  /** A string a `REAL` or `INTEGER` column holds converted, as that column
   * holds it: the double nearest its digits in a `REAL` one (where an integer
   * text past 2^53 compared bare reads as the exact integer, which no double
   * equals), the number it spells in an `INTEGER` one. @param {any} ref
   * @param {string} text */
  const heldAs = (ref, text) => `CAST(${text} AS ${ref.type === 'number' ? 'REAL' : 'NUMERIC'})`;
  /** The rows a condition over each row's own document holds for, by the
   * row's identity, which a disjunction seeks beside its other branches; a
   * condition led by a constant of the call (the bound value's kind) reads
   * no row where that constant is false. @param {string} condition */
  const rowsWhere = (condition) => `${dialect.rowIdentity()} IN (SELECT ${dialect.rowIdentity()} `
    + `FROM ${q(physical.table)} WHERE ${condition})`;
  /**
   * A ref's value read as a comparison beside an integer past 2^53 reads it
   * (`wide`, {@link comparedAs}): a generated column that holds a number as
   * the double already (`physical.doubleColumns`) is compared bare, so that
   * it still seeks.
   * @param {any} ref @param {'text' | 'number'} kind @param {boolean} wide
   */
  const comparedValue = (ref, kind, wide) => {
    const value = valueOf(ref, kind);
    return comparedAs(dialect, value, wide && !readsDouble(ref, value));
  };
  /** Whether a ref's read is a generated column that holds a number as the
   * double already (`physical.doubleColumns`).
   * @param {any} ref @param {string} value - the read {@link valueOf} spells */
  const readsDouble = (ref, value) => value === q(ref.column) && physical.doubleColumns?.has(ref.column) === true;
  /** Whether a number compares with a ref's generated column as JSON
   * (`physical.jsonColumns`), on an engine that reads a member by its decimal
   * digits: the column holds the member as the document does, and a number
   * in it orders against an edge spelled as a JSON number as its `numeric`
   * does, which the column's index serves — where the read at the number
   * kind is the document's (the column's type is no number's), which scans.
   * A column a guarded document stands in for is not read.
   * @param {any} ref */
  const comparesAsJson = (ref) => dialect.decimalDigits === true && ref.column !== null
    && physical.jsonColumns?.has(ref.column) === true && !(ref.unpinned === true && docOf(ref) !== docColumn);
  /** A JSON column's test that it holds a number, TOTAL: false where it holds
   * nothing ({@link comparesAsJson}). @param {string} member */
  const jsonNumberAt = (member) => `${member} IS NOT NULL AND ${dialect.valueTypeOf(member)} IN ${NUMERIC()}`;
  /** Whether a ref's read holds the double the engine reads, bare: a
   * {@link readsDouble} column, or one whose integers the schema bounds
   * within ±(2^53 − 1) (`physical.safeIntegerColumns`), each its own double
   * — either orders and compares as the engine does, and keeps its index
   * order.
   * @param {any} ref @param {string} value - the read {@link valueOf} spells */
  const holdsDouble = (ref, value) => readsDouble(ref, value)
    || (value === q(ref.column) && physical.safeIntegerColumns?.has(ref.column) === true);
  /** A number a comparison of two members reads: as the double the engine
   * holds (`doubleRead`), so that two spellings of one double compare equal
   * (`1152921504606846976` and `1152921504606847000`, and on an engine that
   * reads a member by its decimal digits `5.00000000000000000001` and `5`),
   * unless the read holds that double already ({@link holdsDouble}).
   * @param {any} ref @param {string} value - the read {@link valueOf} spells */
  const comparedDouble = (ref, value) => (holdsDouble(ref, value) ? value : dialect.doubleRead(value));
  const pathText = (ref) => pathTextOf(dialect, ref);
  /** The document a query reads a ref's member from: guarded where the
   * engine's path text would read the member off the wrong container. */
  const docOf = (ref) => dialect.queryDocument(docColumn, ref.segments);
  /** The presence/type discriminator, always over the document column. */
  const typeOf = (ref) => dialect.jsonTypeOf(docOf(ref), pathText(ref));
  /** One projected member: its value beside its JSON type, under a
   * suffixed pair of names the decoder reads back. A group KEY that may hold
   * a number is read as the number the engine holds, so that values it holds
   * equal group together however they were written (`2` and `2.0`, an integer
   * text past 2^53): its type names the JSON number once (`integer` and `real`
   * are one number), a member that holds numbers and nothing else is read as
   * the double itself, and one that may hold other scalars reads a number so
   * and every other scalar as it is stored. */
  const projectedPair = (ref, suffix, groupKey = false) => {
    const numeric = groupKey && isNumericType(ref.type);
    const holdsNumber = numeric || (groupKey && ref.mixed === true);
    const type = holdsNumber ? numberOnce(typeOf(ref)) : typeOf(ref);
    if (numeric && ref.mixed !== true)
      return `${dialect.jsonExtract(docOf(ref), pathText(ref), 'double')} AS ${q(`v${suffix}`)}, ${type} AS ${q(`t${suffix}`)}`;
    const read = `CASE WHEN ${typeOf(ref)} IN (${sl('object')}, ${sl('array')}) `
      + `THEN ${dialect.jsonText(dialect.jsonExtract(docOf(ref), pathText(ref)))} `
      // a SCALAR leaf comes back as the value the decoder reads: the
      // engine's own scalar where it has one, its text where every
      // member is one JSON type and a CASE could not answer two
      + `ELSE ${dialect.jsonExtract(docOf(ref), pathText(ref), holdsNumber ? 'key' : 'scalar')} `
      + 'END';
    // a member that holds numbers and nothing else comes back as the
    // double the engine holds, where the driver cannot return the integer
    // text past 2^53 it is stored as
    const wide = !groupKey && ref.mixed !== true && isNumericType(ref.type);
    return `${wide ? dialect.numberRead(read) : read} AS ${q(`v${suffix}`)}, ${type} AS ${q(`t${suffix}`)}`;
  };

  const sl = dialect.stringLiteral;
  /** The discriminator's spellings for a JSON NUMBER, as this engine
   * answers them: SQLite keeps `integer` and `real` apart, an engine
   * with one JSON number type answers one name. */
  const NUMERIC = () => `(${dialect.numericTypeNames.map(sl).join(', ')})`;
  /** A JSON type read so that every JSON number has one name. */
  const numberOnce = (/** @type {string} */ typeSql) => (dialect.numericTypeNames.length === 1 ? typeSql
    : `CASE WHEN ${typeSql} IN ${NUMERIC()} THEN ${sl(dialect.numericTypeNames[0])} ELSE ${typeSql} END`);

  /**
   * One aggregate's argument, read at the kind the FOLD needs rather
   * than at the member's own: a sum or an average is arithmetic
   * whatever the schema says, an extreme is the member's own ordering.
   *
   * An engine whose columns carry a real SQL type has no fold over a
   * member with no declared type — there is no `SUM` of a JSON value —
   * so the whole document runs in the set residual, named, rather than
   * reaching the database as SQL it will refuse.
   * @param {string} fn
   * @param {any} ref
   * @returns {string | null}
   */
  const foldValue = (fn, ref) => {
    if (ref === null || ref === undefined) return null;
    const kind = fn === 'sum' || fn === 'avg' ? 'number' : kindOf(ref);
    if (kind === 'any' && dialect.capabilities.untypedColumns !== true) {
      throw new UnrepresentablePath(
        `a ${fn} over a member the schema does not type has no fold on this engine`);
    }
    return valueOf(ref, kind);
  };

  /**
   * An extreme of a member that holds numbers and nothing else, read back
   * as the double the engine compares: a stored integer text past 2^53 is
   * no number every driver can hand back. Cast beside the aggregate, so
   * the index that answers it is still the one the statement uses.
   * @param {string} fn
   * @param {any} ref
   * @param {string} aggregateSql
   * @returns {string}
   */
  const extremeRead = (fn, ref, aggregateSql) => ((fn === 'min' || fn === 'max')
    && ref.mixed !== true && isNumericType(ref.type) ? dialect.numberRead(aggregateSql) : aggregateSql);

  /**
   * A whole or grouped aggregate's argument: a sum or an average folds
   * its terms as doubles ({@link exactTerm}), as the entity emitter folds
   * them. Inside the exactness guard every partial sum is exact in
   * doubles, so an answer the guard admits is unchanged; outside it, over
   * the values the store writes, the statement still raises nothing — no
   * integer accumulator overflows, no double one either, and no integer
   * comes back that the host cannot read — and the engine answers the call.
   * @param {string} fn
   * @param {any} ref
   * @returns {string | null}
   */
  const accumulated = (fn, ref) => {
    const value = foldValue(fn, ref);
    return value !== null && (fn === 'sum' || fn === 'avg') ? exactTerm(dialect, value) : value;
  };

  /**
   * One reference to an EXTERNAL's bound value. The slot carries the
   * dialect's encoding with it, because the binder has no dialect: a
   * `json` slot binds the value's JSON text, which is the one encoding
   * a placeholder can hold whatever the member's type turns out to be.
   * Its one reader is the guarded comparison, every slot of which answers
   * as the engine does for any number (`compared`): a text branch a number
   * fails, a number branch read by digits against the interval, and a
   * column of doubles compared as one.
   * @param {string} name
   * @returns {string}
   */
  const externalSlot = (name) => param(dialect.externalEncoding === 'json'
    ? { external: name, json: true, compared: true }
    : { external: name, compared: true });

  /** The slot a bare column comparison binds through: a plan-time
   * literal, or the scalar one of the plan's own seeks answers. An
   * external is not among them — its type is unknowable at plan time,
   * which is exactly what the guarded form exists for. */
  const slotFor = (operand) => {
    if ('lit' in operand) return { literal: operand.lit };
    const seek = (plan.seeks ?? []).find((entry) => entry.name === operand.seek);
    return { typed: { seek: seek.name, type: seek.kind } };
  };

  /**
   * The guarded, total comparison forms of the truth table.
   * @param {any} pred
   * @returns {string}
   */
  const emitCmp = (pred) => {
    const jt = typeOf(pred.ref);
    const symbol = SYMBOLS[pred.op];
    if ('lit' in pred.operand) {
      const lit = pred.operand.lit;
      // a finite number against a JSON column: the interval of decimals that
      // round to it, its edges JSON numbers, between which the column holds
      // numbers alone; a one-sided bound is kept to numbers by the test. A
      // difference seeks nothing and reads the member as any other does
      if (typeof lit === 'number' && Number.isFinite(lit) && pred.op !== 'ne' && comparesAsJson(pred.ref)) {
        const member = col(pred.ref.column);
        return `(${jsonNumberAt(member)} AND ${literalComparison(dialect, param, pred.op, member, lit)})`;
      }
      const kind = typeof lit === 'number' ? 'number' : 'text';
      const across = heldAcross(pred.ref, kind);
      const value = across ? comparedAs(dialect, documentRead(pred.ref, kind), beyondSafeInteger(lit))
        : comparedValue(pred.ref, kind, beyondSafeInteger(lit));
      const compared = () => scalarComparison(dialect, param, pred.op, value, lit, prefixReads.get(value));
      if (dialect.typedExtract === true) {
        return pred.op === 'ne'
          ? typedDiffers(dialect.jsonExtract(docOf(pred.ref), pathText(pred.ref)), value, compared())
          : typedTotal(value, compared());
      }
      const typeGuard = kind === 'number'
        ? `${jt} IN ${NUMERIC()}`
        : `${jt} = ${sl('text')}`;
      if (pred.op === 'ne') {
        // present AND (other type OR value differs): cross-type ne is
        // true for a PRESENT value, false for a missing one
        const notType = kind === 'number'
          ? `${jt} NOT IN ${NUMERIC()}`
          : `${jt} <> ${sl('text')}`;
        return `(${jt} IS NOT NULL AND (${notType} OR ${compared()}))`;
      }
      // a member read off the document beside a column that holds its kind
      // converted: a number among the column's number texts, a string's
      // equality where the column equals it too, an ordering of strings
      // over every row
      const bound = !across ? '' : kind === 'number' ? `${numberTexts(pred.ref)} AND `
        : pred.op === 'eq' ? `${col(pred.ref.column)} = ${heldAs(pred.ref, param({ literal: lit }))} AND ` : '';
      // the presence prefix keeps the form TOTAL: `NULL IN (...)` is
      // NULL, and a NULL escaping through a NOT flips a row's fate
      return `(${jt} IS NOT NULL AND ${typeGuard} AND ${bound}${compared()})`;
    }
    // a seek operand never reaches here: the planner binds a seek against
    // the column that answers it (`colCmp`, through `slotFor`)
    // external operand: its JSON type is only knowable at bind time —
    // guard BOTH sides per branch (text with text, number with number),
    // and read the member at the branch's own kind. Both sides go
    // through the dialect's external forms, because on an engine whose
    // parameters carry a type the guard does not stop the coercion: the
    // value is bound as JSON there and compared in JSON space
    const name = pred.operand.ext;
    const external = () => externalSlot(name);
    // a member its column holds converted is read off the document ({@link heldAcross})
    const compare = (kind) => dialect.externalCompare(heldAcross(pred.ref, kind) ? documentRead(pred.ref, kind)
      : valueOf(pred.ref, kind), kind);
    // a member read by its digits compares with an external past 2^53 as
    // the engine does against the interval of integers that round to the
    // external's double, bound as its two edges (`digits`,
    // `dialect.integerDigits`): equal inside it, less below its low edge,
    // greater above its high one, whatever digits the document spells the
    // number by. A safe integer or a fraction binds as itself at both edges,
    // which is equality. A column that holds the double compares with the
    // number as it is
    const digits = dialect.integerDigits && !readsDouble(pred.ref, valueOf(pred.ref, 'number'));
    /** @param {'low' | 'high'} edge */
    const edgeOf = (edge) => dialect.externalRef(param({ external: name, digits: edge, compared: true }), 'number');
    /** @param {string} member */
    const numberTest = (member) => {
      if (dialect.decimalDigits) return decimalTest(member);
      if (!digits) return `${member} ${pred.op === 'ne' ? '=' : symbol} ${dialect.externalRef(external(), 'number')}`;
      if (pred.op === 'lt') return `${member} < ${edgeOf('low')}`;
      if (pred.op === 'le') return `${member} <= ${edgeOf('high')}`;
      if (pred.op === 'gt') return `${member} > ${edgeOf('high')}`;
      if (pred.op === 'ge') return `${member} >= ${edgeOf('low')}`;
      return `${member} BETWEEN ${edgeOf('low')} AND ${edgeOf('high')}`;
    };
    /** @param {string} member */
    const decimalTest = (member) => decimalComparison(externalEdges(dialect, param, name), pred.op, member);
    /** One bound of the external's interval as a `numeric` parameter, which a number column compares with bare.
     * @param {'low' | 'high' | 'lowExclusive' | 'highExclusive'} edge */
    const numericEdge = (edge) => dialect.externalRef(param({ external: name, json: true, decimal: edge, numeric: true, compared: true }), 'decimal');
    /** @param {string} member */
    const textTest = (member) => {
      const mode = pred.op === 'ne' ? undefined : prefixReads.get(member);
      const other = dialect.externalRef(external(), 'text');
      return mode === undefined ? `${member} ${pred.op === 'ne' ? '=' : symbol} ${other}`
        : textComparison(dialect, mode, pred.op, member, other);
    };
    // a string a number column holds converted: an equality at the column's
    // own seek and on the document, a difference on the document alone (no
    // seek serves it), an ordering over the rows that hold a string there,
    // which a number bound reads none of
    const textAcross = () => (pred.op === 'eq'
      ? `${col(pred.ref.column)} = ${heldAs(pred.ref, dialect.externalRef(external(), 'text'))} AND ${textTest(compare('text'))}`
      : pred.op === 'ne' ? textTest(compare('text'))
      : rowsWhere(`${dialect.valueTypeOf(external())} = ${sl('text')} AND ${jt} = ${sl('text')} AND ${textTest(compare('text'))}`));
    const textBranch = `(${jt} IS NOT NULL AND ${jt} = ${sl('text')} AND `
      + `${dialect.valueTypeOf(external())} = ${sl('text')} AND `
      + `${heldAcross(pred.ref, 'text') ? textAcross() : textTest(compare('text'))})`;
    // a JSON column compares as JSON with the external's edges, which
    // the guards keep to a number on both sides
    // a member read at the number kind by its decimal digits is NULL for any
    // other JSON type (`typedExtract`), so it compares with the interval's
    // `numeric` bounds bare, as a literal does, and its column seeks: the
    // external's JSON type is a constant of the call, so the branch it rules
    // out folds away
    const member = valueOf(pred.ref, 'number');
    const numberBranch = dialect.decimalDigits && dialect.typedExtract === true && !comparesAsJson(pred.ref)
      ? `(${dialect.valueTypeOf(external())} IN ${NUMERIC()} AND `
        + `${typedTotal(member, decimalComparison(numericEdge, pred.op, member))})`
      : `(${jt} IS NOT NULL AND ${jt} IN ${NUMERIC()} AND `
        + `${dialect.valueTypeOf(external())} IN ${NUMERIC()} AND `
        + `${heldAcross(pred.ref, 'number') ? `${numberTexts(pred.ref)} AND ` : ''}`
        + `${numberTest(comparesAsJson(pred.ref) ? col(pred.ref.column) : compare('number'))})`;
    const equalInSomeBranch = `(${textBranch} OR ${numberBranch})`;
    return pred.op === 'ne'
      ? `(${jt} IS NOT NULL AND NOT ${equalInSomeBranch})`
      : equalInSomeBranch;
  };

  /**
   * Membership: the member in a list, branch by kind — text with text,
   * number with number, each guarded by the member's JSON type exactly as
   * an equality is, and TOTAL through its presence test. A list of
   * literals binds each kind's items as one JSON value; an external's
   * items bind the external itself, once per branch, and the list's own
   * type filter keeps each branch to its kind.
   * @param {any} pred
   * @returns {string}
   */
  const emitIn = (pred) => {
    const jt = typeOf(pred.ref);
    /**
     * The member's own column, where a branch reads the member off the
     * document and that column reads it at another kind alone
     * (`physical.typedColumns`): NULL wherever the document holds the
     * branch's kind, so the branch stands beside the column's NULL and seeks
     * its index there. It answers as the branch alone does, every row of the
     * branch's kind included, which a store that validates nothing may hold.
     * @param {'text' | 'number'} kind @param {string} value - the branch's read
     * @returns {string | null}
     */
    const otherKindColumn = (kind, value) => {
      const column = pred.ref.column;
      if (dialect.typedExtract !== true || column === null || value === q(column)) return null;
      const typed = physical.typedColumns?.get(column);
      return typed !== undefined && typed.kind !== kind && typed.pathText === pathText(pred.ref) ? col(column) : null;
    };
    /**
     * @param {'text' | 'number'} kind
     * @param {() => string} listSql - the list's slot, taken where it is written
     * @param {{ numbers: number[] } | { external: string }} list
     */
    const branch = (kind, listSql, list, wide = false) => {
      // a JSON column holds a number of the list's intervals as JSON
      const json = kind === 'number' && comparesAsJson(pred.ref);
      // a member its column holds converted is read off the document
      // ({@link heldAcross}): a number among the column's number texts, which
      // an external's list without a number reads none of, a string in the
      // list at the column's own seek too, each item as the column holds it
      // ({@link heldAs}), in the list SQLite's JSON binds
      const across = !json && heldAcross(pred.ref, kind);
      const value = json ? col(pred.ref.column) : across ? comparedAs(dialect, documentRead(pred.ref, kind), wide)
        : comparedValue(pred.ref, kind, wide);
      const bound = !across ? '' : kind === 'text'
        ? `${col(pred.ref.column)} IN (SELECT ${heldAs(pred.ref, 'value')} FROM json_each(${listSql()}) WHERE key IS NOT NULL AND type = ${sl('text')}) AND `
        : `${'ext' in pred.operand ? `${param({ external: pred.operand.ext, json: true, list: true, holds: kind })} = ${sl('true')} AND ` : ''}`
          + `${numberTexts(pred.ref)} AND `;
      const seeksKind = kind === 'number' && dialect.decimalDigits === true
        && physical.kindExpressions?.has(value) === true && docOf(pred.ref) === docColumn;
      const membership = kind === 'number' && dialect.decimalDigits
        ? decimalMembership(dialect, param, value, list,
          pred.ref.column !== null && value === q(pred.ref.column)
            ? { table: q(physical.table), column: value, json, branched: 'ext' in pred.operand }
            // a member of several types read at the number kind, where the
            // index beside its column keys that read: the intervals join it
            // there, so the list seeks that index as a column's list does
            : seeksKind
              ? { table: q(physical.table), column: (/** @type {string} */ row) => dialect.jsonExtract(`${row}.${docColumn}`, pathText(pred.ref), 'number'),
                json: false, branched: 'ext' in pred.operand }
              : null)
        : prefixReads.has(value)
          ? textMembership(dialect, /** @type {'folded' | 'both'} */ (prefixReads.get(value)), value, listSql(),
            'list' in pred.operand && pred.operand.list.every((/** @type {any} */ item) => typeof item !== 'string' || shorterThanPrefix(item)),
            // a literal list of both kinds is a branch beside the numbers' too
            dialect.decimalDigits === true && ('ext' in pred.operand || pred.operand.list.some((/** @type {any} */ item) => typeof item === 'number')))
        : inListSql(dialect, value, listSql(), kind, 'ext' in pred.operand && dialect.decimalDigits === true);
      const other = seeksKind ? null : otherKindColumn(kind, value);
      const beside = other === null ? null : nullTest(dialect, prefixReads.get(other), other);
      // an external's list is typed per branch by its own filter; the
      // member keeps the discriminator beside it, as every external does
      if (dialect.typedExtract === true && !('ext' in pred.operand))
        return beside === null ? typedTotal(value, membership) : `(${beside} AND ${typedTotal(value, membership)})`;
      const guard = kind === 'number' ? `${jt} IN ${NUMERIC()}` : `${jt} = ${sl('text')}`;
      return `(${jt} IS NOT NULL AND ${guard}${beside === null ? '' : ` AND ${beside}`} AND ${bound}${membership})`;
    };
    if ('ext' in pred.operand) {
      const list = { external: pred.operand.ext };
      const slot = () => param({ external: pred.operand.ext, json: true, list: true });
      // a member a store's validated writes keep to one kind is tested at that kind alone
      if (pred.kinds?.length === 1) return branch(pred.kinds[0], slot, list);
      if (dialect.decimalDigits !== true) return `(${branch('text', slot, list)} OR ${branch('number', slot, list)})`;
      // whether the list holds an item of a branch's kind is a constant of
      // the call, so a branch it holds none of folds away, and the other one
      // seeks alone where the text branch beside it read every document
      /** @param {'text' | 'number'} kind */
      const holds = (kind) => `${dialect.valueTypeOf(param({ external: pred.operand.ext, json: true, list: true, holds: kind }))} = ${sl('true')}`;
      return `((${holds('text')} AND ${branch('text', slot, list)}) OR (${holds('number')} AND ${branch('number', slot, list)}))`;
    }
    const texts = pred.operand.list.filter((value) => typeof value === 'string');
    const numbers = pred.operand.list.filter((value) => typeof value === 'number');
    const branches = [];
    if (texts.length > 0) branches.push(branch('text', () => param({ literal: textList(dialect, texts) }), { numbers: [] }));
    if (numbers.length > 0)
      branches.push(branch('number', () => param({ literal: numberList(numbers) }), { numbers }, numbers.some(beyondSafeInteger)));
    return branches.length === 1 ? branches[0] : `(${branches.join(' OR ')})`;
  };

  /**
   * A comparison of two member paths the schema types as scalars. Of two
   * present values an equality holds when both are of one family and
   * equal there — numbers as numbers, strings by code point, booleans by
   * value, two nulls — a difference is its negation, and an ordering
   * holds only between two numbers or two strings; every other pairing
   * is false, the engine's answer. A family a side can hold beside others
   * is tested on the side (a value read at another kind is no value at
   * all), and one it holds alone needs no test — except on an engine whose
   * typed read is NULL for every other family, where each side is tested,
   * so that a term is never NULL. Every family's term is true or false,
   * so the negation composes. On a store that validates nothing either side
   * may hold any family (`structures`), and two objects or two arrays are
   * equal as the engine finds them, members in any order
   * (`containersEqual`).
   * @param {any} pred
   * @returns {string}
   */
  const emitRefCmp = (pred) => {
    const { left, right } = pred;
    // two members of one family, neither able to hold another: the plain
    // comparison of their values — of two numbers, the doubles the engine
    // compares
    const family = plainFamily(pred);
    if (family !== null) {
      return compareRefs(pred, (ref) => {
        const value = valueOf(ref, kindOf(ref));
        return { value: family === 'number' ? comparedDouble(ref, value) : value, present: `${typeOf(ref)} IS NOT NULL` };
      });
    }
    const typed = dialect.typedExtract === true;
    const present = (ref) => `${typed ? dialect.jsonExtract(docOf(ref), pathText(ref)) : typeOf(ref)} IS NOT NULL`;
    const is = (ref, family) => {
      if (family === 'null') return `${dialect.jsonTypeName(docOf(ref), pathText(ref))} = ${sl('null')}`;
      // a typed read is NULL for every other JSON type
      if (typed) return `${valueOf(ref, family)} IS NOT NULL`;
      return family === 'number' ? `${typeOf(ref)} IN ${NUMERIC()}`
        : family === 'text' ? `${typeOf(ref)} = ${sl('text')}`
          : `${typeOf(ref)} IN (${sl('true')}, ${sl('false')})`;
    };
    const symbol = { eq: '=', ne: '=', lt: '<', le: '<=', gt: '>', ge: '>=' }[pred.op];
    const ordering = pred.op !== 'eq' && pred.op !== 'ne';
    const sharing = left.families.filter((/** @type {string} */ family) => right.families.includes(family)
      && (!ordering || family === 'number' || family === 'text'));
    const within = (/** @type {string} */ family) => {
      const terms = [left, right].filter((side) => typed || side.families.length > 1)
        .map((side) => is(side, family));
      const read = (/** @type {any} */ side) => (family === 'number'
        ? comparedDouble(side, valueOf(side, family)) : valueOf(side, family));
      if (family !== 'null') terms.push(`${read(left)} ${symbol} ${read(right)}`);
      return terms.length === 0 ? dialect.booleanLiteral(true)
        : terms.length === 1 ? terms[0] : `(${terms.join(' AND ')})`;
    };
    const terms = sharing.map(within);
    if (pred.structures === true && !ordering) {
      const container = (/** @type {any} */ side) => `${typeOf(side)} IN (${sl('object')}, ${sl('array')})`;
      const json = (/** @type {any} */ side) => dialect.jsonExtract(docOf(side), pathText(side), 'json');
      terms.push(`(${container(left)} AND ${container(right)} AND ${dialect.containersEqual(json(left), json(right))})`);
    }
    // a difference holds wherever both are present and no family's term does,
    // an equality or an ordering where one does
    const decided = pred.op === 'ne'
      ? (terms.length === 0 ? [] : [`NOT (${terms.join(' OR ')})`])
      : [terms.length === 0 ? dialect.booleanLiteral(false)
        : terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`];
    return `(${[present(left), present(right), ...decided].join(' AND ')})`;
  };

  /**
   * @param {import('./algebra.js').PlanPredicate} pred
   * @returns {string}
   */
  const emitPred = (pred) => {
    switch (pred.p) {
      case 'refCmp':
        return emitRefCmp(pred);
      case 'and':
        return balancedJoin(regroupInequalities(dialect, pred.items).map(emitPred), 'AND');
      case 'or':
        // pairs of one shape as one membership ({@link foldPairs}), each comparison a
        // typed read of a member of one kind, its number no integer past 2^53
        return balancedJoin(foldPairs(dialect, pred.items, (item) => pairShape(dialect, item, (slots) => { shaping = slots; },
          (leaf) => (dialect.typedExtract !== true || beyondSafeInteger(leaf.operand.lit)
            || (typeof leaf.operand.lit === 'number' && comparesAsJson(leaf.ref)) ? null : emitPred(leaf)),
          (leaf) => {
            const value = comparedValue(leaf.ref, 'text', false);
            return prefixReads.has(value) ? dialect.textPrefix.prefix(value) : value;
          }), emitPred, param) ?? pred.items.map(emitPred), 'OR');
      case 'not':
        return `NOT ${emitPred(pred.item)}`;
      case 'const':
        return pred.value ? dialect.booleanLiteral(true) : dialect.booleanLiteral(false);
      case 'cmp':
        return emitCmp(pred);
      case 'in':
        return emitIn(pred);
      case 'colCmp': {
        const column = col(pred.column);
        const symbol = { eq: '=', lt: '<', le: '<=', gt: '>', ge: '>=' }[pred.op];
        const mode = prefixReads.get(column);
        const other = param(slotFor(pred.operand));
        const compared = mode === undefined ? `${column} ${symbol} ${other}`
          : textComparison(dialect, mode, pred.op, column, other, typeof pred.operand.lit === 'string' ? pred.operand.lit : undefined);
        return `(${column} IS NOT NULL AND ${compared})`;
      }
      case 'interval': {
        // the declared bounds ARE the values (§8.16's precondition is a
        // schema one), so no `json_type` guard reads the document per
        // row; `IS NOT NULL` keeps the form total for a row with no span
        const start = col(pred.columns.start);
        const end = col(pred.columns.end);
        const guard = `${start} IS NOT NULL AND ${end} IS NOT NULL AND `;
        // a bounded duration bounds the start from below as well, and
        // first, so the start's two bounds sit side by side for its index
        // to seek between
        const floor = pred.declared === true && typeof pred.lower === 'number'
          ? `${start} > ${param({ literal: pred.lower })} AND ` : '';
        const meets = `${start} < ${param({ literal: pred.probe.to })} `
          + `AND ${end} > ${param({ literal: pred.probe.from })}`;
        // a span whose container the schema leaves open is read by the
        // bound columns off either kind of it where the dialect's path text
        // cannot tell them apart: the document is held to the container
        // the span's path means
        const container = pred.unpinned === undefined ? null : dialect.queryGuard(docColumn, pred.unpinned);
        const held = container === null ? '' : ` AND ${container}`;
        // a declared interval holds no empty or reversed span, so the
        // conjunction is the operator; undeclared, the rows §8.16 raises
        // on are kept for the engine to raise on
        return pred.declared === true
          ? `(${guard}${floor}${meets}${held})`
          : `(${guard}((${meets}) OR ${start} >= ${end}))`;
      }
      case 'typeIs': {
        const jt = typeOf(pred.ref);
        if (pred.types.length === 0) {
          // bare existence: positive is $exists, negative is $empty
          return pred.positive ? `${jt} IS NOT NULL` : `${jt} IS NULL`;
        }
        const list = pred.types.map(sl).join(', ');
        return pred.positive
          ? (pred.types.length === 1
            ? `(${jt} IS NOT NULL AND ${jt} = ${sl(pred.types[0])})`
            : `(${jt} IS NOT NULL AND ${jt} IN (${list}))`)
          : `(${jt} IS NOT NULL AND ${jt} NOT IN (${list}))`;
      }
      case 'udf':
        // the registered deterministic predicate: reads the row's
        // document as JSON text, answers 1 or 0 (always total); the
        // second argument is the conjunct's place in the caller's
        // document, a literal the function reports an engine error at
        return `${pred.name}(${dialect.jsonText(docColumn)}, ${sl(pred.mount ?? '/$where')})`;
      case 'strop': {
        const jt = typeOf(pred.ref);
        const value = valueOf(pred.ref, 'text');
        const form = stropForm(dialect, param, value, pred, prefixReads.get(value));
        if (dialect.typedExtract === true) return typedTotal(value, form);
        return `(${jt} IS NOT NULL AND ${jt} = ${sl('text')} AND ${form})`;
      }
      case 'bboxOverlap': {
        // Two boxes meet when neither is wholly past the other, and
        // TOUCHING counts (`bboxIntersects`), so these are `<=`/`>=`:
        // a strict comparison would disagree with the engine on every
        // shared edge. Emitted in the index's covered column order —
        // (w, e, s, n) — so the leading longitude bound sits in front.
        // The leading `IS NOT NULL` keeps the form TOTAL — a row with no
        // box answers FALSE, not NULL, so a negation over an exact box
        // test still composes classically — and it is also what makes
        // the term SEEKABLE: it bounds the leading column from below,
        // and a one-sided range alone loses to a table scan in SQLite's
        // cost model, which prices a virtual generated column as a free
        // column read when it is a host function call per row.
        const c = pred.columns;
        const edge = (axis) => probeEdge(pred.probe, param, axis);
        return `(${col(c.w)} IS NOT NULL AND ${col(c.w)} <= ${edge('e')}`
          + ` AND ${col(c.e)} >= ${edge('w')}`
          + ` AND ${col(c.s)} <= ${edge('n')} AND ${col(c.n)} >= ${edge('s')})`;
      }
      case 'bboxRtree': {
        // The same box test, over the same box, in the shape a
        // `physical: 'rtree'` column set stores it: a LIST subquery over
        // the virtual table, which is a conjunct on the collection table
        // — so the FROM clause, the residual machinery and `prefilters`
        // are all untouched, and only this one case knows the mapping.
        //
        // Total by construction: a row with no box was never inserted
        // into the virtual table (the sync trigger's `IS NOT NULL`
        // guard), so it is simply not in the list — the same answer the
        // column mapping's leading `IS NOT NULL` produces.
        const [id, minx, maxx, miny, maxy] = [dialect.rtree.columns[0], ...pred.columns];
        const edge = (axis) => probeEdge(pred.probe, param, axis);
        return `${dialect.rowIdentity()} IN (SELECT ${q(id)} FROM ${q(pred.table)}`
          + ` WHERE ${q(minx)} <= ${edge('e')} AND ${q(maxx)} >= ${edge('w')}`
          + ` AND ${q(miny)} <= ${edge('n')} AND ${q(maxy)} >= ${edge('s')})`;
      }
      case 'cellIn': {
        // The cells are whole values of the column, so this is an
        // equality set — and `IN` is the spelling that keeps it one:
        // nine OR-ed ranges defeat SQLite's multi-index OR optimization
        // (it gives up past a handful of terms) and fall back to a scan,
        // which for a virtual generated column is a host function call
        // per row.
        const column = col(pred.column);
        // the one membership emission: the cells bound as one JSON list
        const member = () => inListSql(dialect, column, param({ literal: JSON.stringify(pred.cells) }), 'text');
        // An empty membership search item raises in the query engine. The
        // candidate fetch must retain it for the original row predicate.
        if (pred.keepEmpty === true) return pred.cells.length === 0 ? `${column} IS NULL`
          : `(${column} IS NULL OR ${member()})`;
        return `(${column} IS NOT NULL AND ${member()})`;
      }
      case 'cellPrefix': {
        // A cell SHORTER than the column's own: the half-open range an
        // index seeks. Every cell is base-32, so the code-point
        // successor always exists.
        const column = col(pred.column);
        const upper = codePointPrefixSuccessor(pred.prefix);
        if (upper === null)
          throw new Error('emit: a geohash cell has no code-point successor');
        const range = dialect.strStartsWith(column, param({ literal: pred.prefix }),
          param({ literal: upper }));
        return `(${column} IS NOT NULL AND ${range})`;
      }
      default:
        throw new Error(`emit: unknown predicate node '${/** @type {any} */ (pred).p}'`);
    }
  };

  // The temporal bucket's ladder, written ONCE and named: the SELECT
  // list carries it, and the grouping and the ordering name the alias.
  // Writing it three times would triple its parameters, and a bucket
  // start is exactly the kind of value the caller wants to read back.
  const bucketSql = plan.bucket === null ? null
    : dialect.timeBucket(valueOf(plan.bucket.ref),
      param({ literal: plan.bucket.origin }),
      param({ literal: plan.bucket.every }),
      param({ literal: plan.bucket.every }),
      param({ literal: plan.bucket.every }));
  const bucketGuardNames = plan.bucket === null ? [] : bucketGuards(plan.bucket);
  const bucketAbsentName = plan.bucket === null ? null : bucketAbsentGuard(plan.bucket);

  // a whole extreme of a string an index keys by its prefix: the extreme
  // prefix, which the index answers, where it is the string's own, else the
  // extreme of the strings that have it
  const extremeByPrefix = extremeOf();
  const selection = plan.rank !== null
    // the k-nearest fetch: the row identity and the packed column
    // under the pushed WHERE, and nothing that orders or limits — the
    // engine scores, cuts and ranks (measured: every SQL spelling of
    // the rank loses to fetching the column and ranking in the engine,
    // and none of them runs where no function can be registered)
    // one alternative per emitted statement: the caller emits the plan
    // once per declared width, and each carries its own column
    ? `${dialect.rowIdentity()} AS ${q('rid')}, `
      + `${col(plan.rank.alternatives[0].column)} AS ${q('vec')}`
    : plan.group !== null
      ? [...plan.group.keys.map((key, i) => projectedPair(key.ref, `k${i}`, true)),
        ...plan.group.aggregates.map((entry, i) =>
          `${groupedAggregate(entry, extremeRead(entry.fn, entry.ref,
            dialect.groupAggregate(entry.fn, accumulated(entry.fn, entry.ref))))} AS ${q(`a${i}`)}`),
        // an integer sum or average answers only beside its exactness guard
        ...plan.group.aggregates.flatMap((entry, i) => (entry.fn === 'sum' || entry.fn === 'avg'
          ? [`${exactSum(dialect, foldValue(entry.fn, entry.ref))} AS ${q(`_safe${i}`)}`] : []))].join(', ')
      : plan.bucket !== null
        ? [`${bucketSql} AS ${q(plan.bucket.as)}`,
        ...plan.bucket.aggregates.map((entry, i) =>
          `${extremeRead(entry.fn, entry.ref, dialect.groupAggregate(entry.fn, bucketGuardNames[i] === null
            ? foldValue(entry.fn, entry.ref) : accumulated(entry.fn, entry.ref)))} `
          + `AS ${q(entry.as)}`),
        // an integer sum or average answers only beside its exactness
        // guard, as it does in any other grouping
        ...plan.bucket.aggregates.flatMap((entry, i) => (bucketGuardNames[i] === null ? []
          : [`${exactSum(dialect, foldValue(entry.fn, entry.ref))} AS ${q(bucketGuardNames[i])}`])),
        // and a reading the kernel requires of every row is counted where it
        // is absent: SQL skips the NULL it reads there, the kernel refuses it
        ...(bucketAbsentName === null ? []
          : [`COUNT(CASE WHEN ${typeOf(plan.bucket.reading)} IS NULL THEN 1 END) AS ${q(bucketAbsentName)}`])].join(', ')
      : plan.aggregate === null
        ? (plan.project === 'document'
          ? `${dialect.jsonText(docColumn)} AS ${q('doc')}`
          // one member path: its value and its JSON type. A scalar is
          // the extracted SQL value itself; an object or array is
          // rendered to JSON text, since the binary extraction of a
          // compound is a blob. `NULL` type is an absent member (no
          // item), 'null' a present null, 'true'/'false' a boolean the
          // integer rendering would otherwise lose
          : 'path' in plan.project
            ? projectedPair(plan.project.path, '')
            // a projection TREE: the same value/type pair per DISTINCT
            // leaf, numbered, and nothing else — the document blob is
            // never selected, and a leaf named twice is fetched once
            : (plan.project.leaves.map((ref, i) => projectedPair(ref, String(i))).join(', ')
              || `1 AS ${q('_row')}`))
        : plan.aggregate.fn === 'count' || plan.aggregate.fn === 'exists'
          ? `COUNT(*) AS ${q('value')}`
          // a REGISTERED aggregate calls the function the store
          // registered under the plan's name; the fold is the pack's own
          : plan.aggregate.fn === 'registered'
            ? `${plan.aggregate.sql}(${valueOf(plan.aggregate.ref,
              kindOf(plan.aggregate.ref))}) AS ${q('value')}`
            : extremeByPrefix !== null ? extremeByPrefix.selection
            : `${extremeRead(plan.aggregate.fn, plan.aggregate.ref, `${plan.aggregate.fn.toUpperCase()}(`
              + `${accumulated(plan.aggregate.fn, plan.aggregate.ref)})`)} AS ${q('value')}`
              + (plan.aggregate.fn === 'sum' || plan.aggregate.fn === 'avg'
                ? `, ${exactSum(dialect, foldValue(plan.aggregate.fn, plan.aggregate.ref))} AS ${q('_safe')}` : '');

  /** {@link extremeByPrefix}: its selection and the FROM item it reads, or `null` for any other plan. */
  function extremeOf() {
    const { aggregate } = plan;
    if (aggregate === null || (aggregate.fn !== 'min' && aggregate.fn !== 'max') || plan.group !== null || plan.rank !== null
      || plan.bucket !== null || kindOf(aggregate.ref) !== 'text') return null;
    const value = valueOf(aggregate.ref, 'text');
    if (!prefixReads.has(value)) return null;
    const { prefix, length } = dialect.textPrefix;
    const fold = aggregate.fn.toUpperCase();
    const [found, best] = [q('_extreme'), q('_prefix')];
    const inner = plan.filter === null ? '' : ` AND ${emitPred(plan.filter)}`;
    return { selection: `CASE WHEN ${length(best)} < ${PREFIX_CHARACTERS} THEN ${best} ELSE (SELECT ${fold}(${value}) `
      + `FROM ${q(physical.table)} WHERE ${prefix(value)} = ${best}${inner}) END AS ${q('value')}`,
    from: (/** @type {string} */ condition) => `(SELECT ${fold}(${prefix(value)}) AS ${best} FROM ${q(physical.table)}${condition}) AS ${found}` };
  }
  /** The terms that put the rows in the order the engine meets them: the
   * declared ordering, then the row identity. The collection is a SEQUENCE:
   * its order is insertion (row identity) order, and the engine's sort is
   * stable — the identity tiebreaker reproduces both, and without it the
   * database is free to answer in index order.
   * @param {boolean} [probed] @param {'plain' | 'short' | 'full'} [spelling] - of a string an index keys by its prefix
   *   ({@link prefixOrder}) */
  const rowOrder = (probed = false, spelling = 'plain') => [...(plan.order ?? []).flatMap((term) => {
    // Jaren's default sorts an empty key least: NULLS FIRST when
    // ascending, NULLS LAST when descending — and mirrored for
    // $empty: 'greatest' (probed against the engine)
    const nullsFirst = term.emptyGreatest === term.desc;
    return prefixOrder(dialect, prefixReads, orderValue(term, probed), spelling)
      .map((value) => `${value} ${term.desc ? 'DESC' : 'ASC'}${dialect.orderNulls(nullsFirst)}`);
  }), dialect.rowIdentity()];
  /** What an order term sorts by. A number orders as the double the engine
   * holds, so two spellings of one double tie and the next term decides
   * between them, as the engine's do; a column that holds the double
   * already, or only safe integers, orders bare and through its index, and
   * so does a probed integer column, which holds only safe integers when the
   * probe is false. @param {any} term @param {boolean} probed */
  const orderValue = (term, probed) => {
    const value = valueOf(term.ref, kindOf(term.ref));
    return ordersByDouble(term) && !(probed && probesWide(term)) ? dialect.doubleRead(value) : value;
  };
  /** Whether an order term reads its number through `doubleRead`. @param {any} term */
  const ordersByDouble = (term) => kindOf(term.ref) === 'number'
    && !holdsDouble(term.ref, valueOf(term.ref, 'number'));
  /** Whether an order term the double read would sort is a generated
   * column an index keys, which the dialect's `windowUnlessWide` probes
   * instead: one no index keys is sorted either way. @param {any} term */
  const probesWide = (term) => valueOf(term.ref, 'number') === q(term.ref.column)
    && physical.indexedColumns?.has(term.ref.column) === true;
  const filterOf = () => (plan.filter === null ? '' : ` WHERE ${emitPred(plan.filter)}`);
  const ordered = plan.aggregate === null && plan.rank === null && plan.bucket === null && plan.group === null;
  // a window of a few rows over an ordering of indexed integer columns reads
  // them bare, in their index order, and stops after them, when no row the
  // filter selects (the window cuts the sorted whole) holds a number past
  // ±(2^53 − 1), two of which can be one double the engine ties. The probe is
  // read once in the statement's snapshot before any row: over the whole
  // column from the end of an index it leads (a row the filter drops only
  // costs the fallback read), else through the filter. The statement answers
  // the probe's row alone when it is true, and the window is read again with
  // the double order (the fallback); else the window's rows, or the one row
  // that says it holds none, so an empty window costs one statement. A read
  // of every row gains nothing from the index order a sort does not give,
  // and sorts
  const where = filterOf();
  // an existence test counts the selection's first row: no order decides
  // whether one exists, and the probe stops at it
  if (plan.aggregate?.fn === 'exists') {
    return { sql: `SELECT COUNT(*) AS ${q('value')} FROM (SELECT 1 AS ${q('_row')} FROM ${q(physical.table)}${where} `
      + `${dialect.limitClause(1, 0)}) AS ${q('_exists')}`, slots,
    seeks: emitSeeks(), columns: [...spelled] };
  }
  const probes = probeWide && ordered && plan.window !== null && plan.window.limit !== null
    && dialect.windowUnlessWide !== undefined
    ? (plan.order ?? []).filter((term) => ordersByDouble(term) && probesWide(term)).map((term) => ({
      column: valueOf(term.ref, 'number'),
      where: physical.indexedColumns?.get(term.ref.column) === 'leads' ? () => '' : filterOf,
    }))
    : [];
  // a grouping that keeps an ordering is a distinct of rows ordered by other paths than the one it
  // projects: its rows are numbered in that order, and a group stands where its first row does
  const numbered = plan.group !== null && plan.order !== null;
  if (numbered && plan.group.aggregates.length > 0)
    throw new Error('emit: a grouping that numbers its rows by an ordering folds no aggregate');
  // a window whose leading term places the empty key where the index that
  // term leads does not ({@link emptyApartFrom}) reads that index in two
  // branches, the rows that hold the key and then those that hold none
  const lead = plan.order?.[0];
  const apart = ordered && !numbered && probes.length === 0 && plan.window !== null && plan.window.limit !== null
    && lead !== undefined && lead.emptyGreatest === true && readsEmptyApart(dialect)
    && (physical.orderedLeads?.get(lead.ref.column) === (ordersByDouble(lead) ? 'double' : 'column')
      || physical.orderedLeads?.get(lead.ref.column) === 'prefix' && !ordersByDouble(lead))
    && valueOf(lead.ref, ordersByDouble(lead) ? 'number' : kindOf(lead.ref)) === q(lead.ref.column);
  // a window ordered by strings an index keys by their prefix reads the
  // prefixes' order, flagged where a string is longer than one, or, the flag
  // set, that order and the strings' ({@link prefixWindow}). A count of a
  // window's rows reads no order
  const windowed = ordered && probes.length === 0 && plan.window !== null && plan.window.limit !== null;
  const longs = !windowed ? [] : (plan.order ?? []).map((term) => orderValue(term, false)).filter((value) => prefixReads.has(value));
  /** @type {'plain' | 'short' | 'full'} */
  const spelling = longs.length === 0 ? 'plain' : probeWide ? 'short' : 'full';
  /** The terms after the leading one, and after what it reads of a row without it. @param {'plain' | 'short' | 'full'} spelled */
  const apartRest = (spelled) => {
    const terms = rowOrder(false, spelled);
    const own = prefixOrder(dialect, prefixReads, orderValue(lead, false), spelled).length;
    return { lead: prefixOrder(dialect, prefixReads, orderValue(lead, false), spelled)[0], rest: terms.slice(1), emptyRest: terms.slice(own) };
  };
  let sql = numbered
    ? `SELECT ${plan.group.keys.flatMap((_, i) => [q(`vk${i}`), q(`tk${i}`)]).join(', ')} FROM ${numberedRows(q, {
      columns: [selection], from: q(physical.table), where, order: rowOrder() })}`
    : apart
      ? `SELECT ${selection} FROM ${emptyApartFrom(dialect, { from: q(physical.table), alias: q(physical.table),
        where: plan.filter === null ? [] : [where.slice(' WHERE '.length)], desc: lead.desc === true,
        ...apartRest(spelling), limit: plan.window.limit + (plan.window.offset ?? 0) })}`
      : extremeByPrefix !== null ? `SELECT ${selection} FROM ${extremeByPrefix.from(where)}`
      : `SELECT ${selection} FROM ${q(physical.table)}${where}`;
  if (plan.group !== null) {
    // BY THE ALIASES the selection named, not by a second spelling of
    // the same member. Two reasons, and the second is the load-bearing
    // one: a key is a value/type PAIR (a JSON `1` and a JSON `"1"` are
    // different keys and render the same text), and an engine that
    // checks its grouping refuses a selected expression the GROUP BY
    // does not cover — which every key's type discriminator would be.
    //
    // The groups' order: the engine's own order of first appearance —
    // over a collection, each group's earliest row identity — or the
    // key ordering an `$orderby` declared. An engine whose scalar read is
    // TEXT (`typedExtract`) projects a key as text that orders a number by
    // its digits and a string by the database collation, so an ordered key
    // is read at its own kind, as every other ordering reads one: a group
    // has one key, so the minimum of it is the key
    const keyOrder = (/** @type {number} */ index) => {
      const ref = plan.group.keys[index].ref;
      return dialect.typedExtract === true
        ? dialect.groupAggregate('min', valueOf(ref, kindOf(ref)))
        : q(`vk${index}`);
    };
    const { groupBy, orderBy } = groupingClauses(q, dialect, plan.group, keyOrder,
      () => [numbered ? firstRowNumber(q) : dialect.groupAggregate('min', dialect.rowIdentity())], !numbered);
    sql += ` GROUP BY ${groupBy} ORDER BY ${orderBy}`;
  }
  if (plan.bucket !== null) {
    // `first-seen` is the engine's own group order (§6.5, first
    // appearance), which over a collection is the group's earliest row
    // identity — the same tiebreaker the ungrouped fetch appends
    const alias = q(plan.bucket.as);
    const order = plan.bucket.order === 'first-seen'
      ? dialect.groupAggregate('min', dialect.rowIdentity())
      : `${alias} ${plan.bucket.order === 'desc' ? 'DESC' : 'ASC'}`;
    sql += ` GROUP BY ${alias} ORDER BY ${order}`;
  }
  if (probes.length > 0) {
    // the window selects the keys it orders by, so the statement orders its
    // few rows again by them (an engine keeps no subquery's order): each
    // order term, then the row identity, under names no selection spells
    const keys = [...(plan.order ?? []).map((term, i) => ({ sql: orderValue(term, true), name: `_jaren_key${i}`,
      direction: ` ${term.desc ? 'DESC' : 'ASC'}${dialect.orderNulls(term.emptyGreatest === term.desc)}` })),
    { sql: dialect.rowIdentity(), name: WIDE_ROW, direction: '' }];
    const before = slots.length;
    sql = dialect.windowUnlessWide({ probes, from: q(physical.table),
      select: [selection, ...keys.map((key) => `${key.sql} AS ${q(key.name)}`)].join(', '), where,
      order: rowOrder(true), limit: plan.window.limit, offset: plan.window.offset,
      outer: keys.map((key) => `${q(key.name)}${key.direction}`) });
    // the probe's text comes first, so its parameters bind first
    slots.unshift(...slots.splice(before));
    const seeks = emitSeeks();
    const fallback = emitPlan(plan, dialect, physical, false);
    return { sql, slots, seeks, columns: [...spelled], fallback: { sql: fallback.sql, slots: fallback.slots },
      wide: [WIDE_FLAG, ...keys.map((key) => key.name)] };
  }
  if (spelling === 'short') {
    const seeks = emitSeeks();
    const fallback = emitPlan(plan, dialect, physical, false);
    return { sql: prefixWindow(dialect, { selection, from: sql.slice(`SELECT ${selection} FROM `.length), alias: q(physical.table),
      short: rowOrder(false, 'short'), full: rowOrder(), long: longs,
      window: dialect.limitClause(plan.window.limit, plan.window.offset) }), slots, seeks, columns: [...spelled],
    fallback: { sql: fallback.sql, slots: fallback.slots }, wide: [LONG_FLAG] };
  }
  if (ordered) sql += ` ORDER BY ${rowOrder(false, spelling).join(', ')}`;
  if (plan.window !== null && plan.aggregate === null)
    sql += ` ${dialect.limitClause(plan.window.limit, plan.window.offset)}`;
  const seeks = emitSeeks();
  return { sql, slots, seeks, columns: [...spelled] };

  /** The statements of the plan's seeks, each {@link emitSeek}'s. */
  function emitSeeks() {
    return (plan.seeks ?? []).map((seek) => emitSeek(seek));
  }

  /**
   * One seek statement: the extreme instant each group carries on the
   * near side of the probe, folded to the one scalar every group's
   * answer is beyond. Ungrouped, the inner fold IS the answer.
   * @param {import('./algebra.js').PlanSeek} seek
   * @returns {{ name: string, kind: 'number' | 'text',
   *   sql: string, slots: ParamSlot[] }}
   */
  function emitSeek(seek) {
    /** @type {ParamSlot[]} */
    const own = [];
    const outer = sink;
    sink = own;
    try {
      // the seek reads the same declared columns the bound it fills does
      const colCmp = (column, op, lit) =>
        ({ p: 'colCmp', op, column, operand: { lit } });
      /** @type {import('./algebra.js').PlanPredicate} */
      let filter = colCmp(seek.ref.column, seek.bound.op, seek.bound.lit);
      if (seek.group !== null && seek.keys !== null && seek.keys.length > 0) {
        // the keys are one membership list, however many the probes name
        filter = { p: 'and', items: [filter, seek.keys.length === 1
          ? colCmp(seek.group.column, 'eq', seek.keys[0])
          : { p: 'in', ref: seek.group, operand: { list: seek.keys } }] };
      }
      const inner = `${seek.inner.toUpperCase()}(${valueOf(seek.ref, seek.kind)})`;
      const where = ` FROM ${q(physical.table)} WHERE ${emitPred(filter)}`;
      const text = seek.group === null
        ? `SELECT ${inner} AS ${q('anchor')}${where}`
        : `SELECT ${seek.outer.toUpperCase()}(${q('a')}) AS ${q('anchor')} FROM `
          + `(SELECT ${inner} AS ${q('a')}${where} `
          + `GROUP BY ${valueOf(seek.group, kindOf(seek.group))})`;
      // a seek that finds nothing binds its own probe: it proved there
      // is no row on that side, so the bound excludes only what is absent
      return { name: seek.name, kind: seek.kind, fallback: seek.bound.lit,
        sql: text, slots: own };
    }
    finally {
      sink = outer;
    }
  }
}

/**
 * An `$or`'s disjuncts with every two or more of one pair shape
 * ({@link pairKey}) whose comparisons the statement spells alike — the
 * same SQL over other values: a number's interval edges, which its
 * literal decides, can set two disjuncts of one shape apart — spelled as
 * ONE table-driven membership (`dialect.pairsIn`): each disjunct a row of
 * the values its comparisons bind, all of them one JSON parameter, and
 * the comparisons once, reading the row's values in their place, each
 * typed as the column it is compared with. The engine's answer exactly:
 * a row matches where every comparison of its disjunct holds, and the
 * membership is total, as the disjunction is where a NULL column decides
 * none of its comparisons. It is for a dialect that bounds a statement's
 * terms, where every leaf is compiled (PostgreSQL's JIT) and a
 * disjunction of hundreds of pairs compiles per leaf; the membership is
 * compiled once however many rows it holds, and the planner counts it as
 * one term (`predicateTerms`). It takes the place of the shape's first
 * disjunct, so the parameters stay in statement-text order; every other
 * disjunct is the caller's (`emitItem`). `null` where nothing folds.
 * @param {any} dialect @param {any[]} items
 * @param {(item: any) => PairShape | null} shapeOf - a disjunct of a pair shape as the statement spells it ({@link pairShape})
 * @param {(item: any) => string} emitItem - every other disjunct
 * @param {(slot: ParamSlot) => string} param
 * @returns {string[] | null}
 */
function foldPairs(dialect, items, shapeOf, emitItem, param) {
  if (dialect.pairsIn === undefined) return null;
  const keys = items.map(pairKey);
  if (!keys.some((key, i) => key !== null && keys.indexOf(key) !== i)) return null;
  const shapes = items.map((item, i) => (keys[i] === null ? null : shapeOf(item)));
  /** @type {Map<string, number[]>} */
  const groups = new Map();
  shapes.forEach((shape, i) => {
    if (shape === null) return;
    const group = groups.get(shape.key);
    if (group === undefined) groups.set(shape.key, [i]);
    else group.push(i);
  });
  if (![...groups.values()].some((group) => group.length > 1)) return null;
  /** @type {string[]} */
  const out = [];
  items.forEach((item, i) => {
    const shape = shapes[i];
    const group = shape === null ? undefined : groups.get(shape.key);
    if (shape === null || group === undefined || group.length < 2) out.push(emitItem(item));
    else if (group[0] === i) {
      const rows = param({ literal: JSON.stringify(group.map((at) => /** @type {PairShape} */ (shapes[at]).values)) });
      /** @param {string} sql @returns {(read: (at: number, kind: 'text' | 'number') => string) => string} */
      const reading = (sql) => (read) => sql.replace(PLACEHOLDER, (/** @type {string} */ _, /** @type {string} */ at) =>
        read(Number(at), shape.kinds[Number(at)]));
      const { seek } = shape;
      out.push(dialect.pairsIn(rows, reading(shape.template), seek.range === undefined ? seek
        : { column: seek.column, at: seek.at, range: { ...seek.range, within: reading(seek.range.within) } }));
    }
  });
  return out;
}

/**
 * @typedef {{ key: string, template: string, kinds: ('text' | 'number')[],
 *   seek: { column: string, at: number, prefixed?: boolean, range?: { table: string, alias: string, inner: string, within: string } },
 *   values: unknown[] }} PairShape
 */

/**
 * A disjunct of a pair shape ({@link pairKey}) as the statement spells it
 * ({@link foldPairs}): its comparisons over placeholders, the kind of each
 * slot (its comparison's literal's), the values they bind, and the read its
 * first string equality compares with the slot that equality binds, which
 * the membership seeks; the key two disjuncts spelled alike share. Without
 * a string equality, a number's equality over a column an index leads
 * (`seekRange`) is the seek: the interval of decimals its literal names, two
 * slots, the column's values in it found through the index (`range`: the
 * comparison over the joined row). `null` where a comparison is none the
 * membership reads (`emitLeaf` answers `null`), a value is none a JSON value
 * carries to the server, or nothing seeks.
 * @param {any} dialect @param {any} item
 * @param {(slots: ParamSlot[] | null) => void} capture - reads each slot the emitter binds as a placeholder,
 *   pushed into `slots`, and binds them again given `null`
 * @param {(leaf: any) => string | null} emitLeaf
 * @param {(leaf: any) => string} seekColumn - the read a string equality compares
 * @param {(leaf: any) => { table: string, outer: string, name: string } | null} [seekRange] - a number
 *   equality's table, and its column as the statement reads it (`outer`) and by its quoted name, or
 *   `null` where no index the membership seeks leads it; none where the membership seeks by no
 *   number (a collection's members)
 * @returns {PairShape | null}
 */
function pairShape(dialect, item, capture, emitLeaf, seekColumn, seekRange) {
  /** @type {ParamSlot[]} */
  const slots = [];
  /** @type {('text' | 'number')[]} */
  const kinds = [];
  /** @type {PairShape['seek'] | undefined} */
  let seek;
  /** @type {PairShape['seek'] | undefined} */
  let range;
  /** @type {string[]} */
  const leaves = [];
  capture(slots);
  try {
    for (const leaf of item.items) {
      const from = slots.length;
      const sql = emitLeaf(leaf);
      if (sql === null) return null;
      const kind = typeof leaf.operand.lit === 'string' ? 'text' : 'number';
      for (let at = from; at < slots.length; at++) kinds.push(kind);
      // a string longer than the prefix an index keys is compared by its own, which the seek reads
      if (seek === undefined && kind === 'text' && leaf.op === 'eq' && slots.length === from + 1) {
        seek = { column: seekColumn(leaf), at: from,
          ...(dialect.textPrefix !== undefined && sql.includes(dialect.textPrefix.prefix(`\u0000${from}\u0000`)) ? { prefixed: true } : {}) };
      }
      // a number's equality binds its interval's two edges
      const column = range === undefined && seekRange !== undefined && kind === 'number' && leaf.op === 'eq' && slots.length === from + 2
        ? seekRange(leaf) : null;
      if (column !== null && sql.includes(column.outer)) {
        const alias = dialect.quoteIdentifier('pair_row');
        const inner = `${alias}.${column.name}`;
        range = { column: column.outer, at: from, range: { table: column.table, alias, inner, within: sql.split(column.outer).join(inner) } };
      }
      leaves.push(sql);
    }
  }
  finally { capture(null); }
  seek ??= range;
  // a value a JSON parameter carries: a string the server holds in a JSON value, or a number
  const values = slots.map((slot) => (Object.keys(slot).length === 1 && 'literal' in slot ? slot.literal : undefined));
  if (seek === undefined || !values.every((value) => (typeof value === 'number' ? Number.isFinite(value)
    : typeof value === 'string' && serverHolds(dialect, value, true)))) return null;
  const template = balancedJoin(leaves, 'AND');
  return { key: `${kinds.join(',')}|${seek.at}|${template}`, template, kinds, seek, values };
}

// ————— The entity document kind (one emitter layer, two kinds) —————

/**
 * The entity predicate emitters, shared by the entity plan emitter
 * and the graph-load builder: given an alias and its document column,
 * emit one predicate with the flavor-correct forms. A plan that reads a
 * related entity through a hop also names where the hop finds it:
 * `related` spells an entity's table and a binding's alias (a statement
 * over one root, whose hops correlate only with the row judged, needs no
 * aliases). `prefixesOf` says how the columns of a table are read by their
 * prefixes ({@link prefixReadsOf}), by the table as a statement names it;
 * `entityOf`, the entity of a binding a hop's edge names.
 * @param {any} dialect
 * @param {(slot: ParamSlot) => string} bindParam
 * @param {{ tableOf?: (entity: string) => string, aliasOf?: (binding: string) => string, entityOf?: (binding: string) => string,
 *   prefixesOf?: (table: string) => Map<string, 'folded' | 'both'> }} [related]
 * @returns {{ emitPred: (aliasSql: string, docSql: string, pred: any, tableSql?: string) => string,
 *   hopFrom: (hop: any, outer?: string, outerTable?: string) => { alias: string, sql: string },
 *   foldPairs: (aliasSql: string, docSql: string, items: any[], tableSql: string | undefined, emitItem: (item: any) => string) => string[] | null }}
 */
export function createEntityPredicateEmitters(dialect, bindParam, related = undefined) {
  /** While a disjunct is read for its shape ({@link pairShape}), the slots it binds, each spelled as a
   * placeholder in their place; `null` binds them. @type {ParamSlot[] | null} */
  let shaping = null;
  /** @param {ParamSlot} slot @returns {string} */
  const param = (slot) => {
    if (shaping === null) return bindParam(slot);
    shaping.push(slot);
    return `\u0000${shaping.length - 1}\u0000`;
  };
  const q = dialect.quoteIdentifier;
  const sl = dialect.stringLiteral;
  const NUMERIC = () => `(${dialect.numericTypeNames.map(sl).join(', ')})`;
  const externalSlot = (name) => param(dialect.externalEncoding === 'json'
    ? { external: name, json: true }
    : { external: name });

  const pathText = (ref) => pathTextOf(dialect, ref);

  /** How a column of a table is read by its prefix ({@link prefixReadsOf}), where the caller names the table.
   * @param {string | undefined} tableSql @param {{ column: string, codec?: string }} ref */
  const prefixOf = (tableSql, ref) => (tableSql === undefined || ref.codec !== undefined ? undefined
    : related?.prefixesOf?.(tableSql).get(q(ref.column)));

  /** The document a ref's member is read from: the document under the
   * condition an engine whose path text cannot tell a name from an index
   * holds (`dialect.queryDocument`, the read the collection emitters use). */
  const documentOf = (docSql, ref) => dialect.queryDocument(docSql, ref.segments);

  /** The member at a ref, read as the SQL a comparison of that KIND
   * needs. On a dynamically typed engine every kind is the same read;
   * on one whose columns carry a real type they are four. */
  const memberAt = (docSql, ref, kind) =>
    dialect.jsonExtract(documentOf(docSql, ref), pathText(ref), kind);

  /**
   * Two members of which a document member may hold several families
   * (`dispatch`): of two present values an equality holds where both are of
   * one family and equal there, a difference is its negation, and an
   * ordering holds only between two numbers or two strings: the engine's
   * answer. A column holds its one family and is read as it is; a document
   * member is tested per family (on an engine whose typed read is NULL for
   * every other family, by that read), and two such members that may hold
   * an object or an array are equal as the engine finds them (`structures`).
   * @param {string} aliasSql @param {string} docSql @param {any} pred
   */
  const dispatchRefs = (aliasSql, docSql, pred) => {
    const typed = dialect.typedExtract === true;
    /** @param {any} ref @returns {{ present: string, is: (family: string) => string | null,
     *   value: (family: string) => string, json?: () => string, container?: () => string }} */
    const sideOf = (ref) => {
      if (ref.flavor === 'entity-column') {
        const value = physicalComparable(ref, `${aliasSql}.${q(ref.column)}`, dialect);
        return { present: `${value} IS NOT NULL`, is: () => null,
          value: (family) => (family === 'number' ? numberColumnRead(dialect, ref, value) : value) };
      }
      const doc = documentOf(docSql, ref), path = pathText(ref);
      const jt = dialect.jsonTypeOf(doc, path);
      return {
        present: `${jt} IS NOT NULL`,
        is: (family) => (family === 'null' ? `${dialect.jsonTypeName(doc, path)} = ${sl('null')}`
          : typed ? `${memberAt(docSql, ref, family)} IS NOT NULL`
            : family === 'number' ? `${jt} IN ${NUMERIC()}`
              : family === 'text' ? `${jt} = ${sl('text')}` : `${jt} IN (${sl('true')}, ${sl('false')})`),
        value: (family) => (family === 'number'
          ? dialect.doubleRead(memberAt(docSql, ref, 'number')) : memberAt(docSql, ref, family)),
        json: () => dialect.jsonExtract(doc, path, 'json'),
        container: () => `${jt} IN (${sl('object')}, ${sl('array')})`,
      };
    };
    const left = sideOf(pred.left), right = sideOf(pred.right);
    const symbol = SYMBOLS[pred.op === 'ne' ? 'eq' : pred.op];
    const ordering = pred.op !== 'eq' && pred.op !== 'ne';
    const sharing = pred.left.families.filter((/** @type {string} */ family) => pred.right.families.includes(family)
      && (!ordering || family === 'number' || family === 'text'));
    const terms = sharing.map((/** @type {string} */ family) => {
      const parts = [left.is(family), right.is(family)].filter((part) => part !== null);
      if (family !== 'null') parts.push(`${left.value(family)} ${symbol} ${right.value(family)}`);
      return parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`;
    });
    if (pred.structures === true && !ordering && left.json !== undefined && right.json !== undefined
      && left.container !== undefined && right.container !== undefined)
      terms.push(`(${left.container()} AND ${right.container()} AND ${dialect.containersEqual(left.json(), right.json())})`);
    const decided = pred.op === 'ne'
      ? (terms.length === 0 ? [] : [`NOT (${terms.join(' OR ')})`])
      : [terms.length === 0 ? dialect.booleanLiteral(false) : terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`];
    return `(${[left.present, right.present, ...decided].join(' AND ')})`;
  };

  const emitDocPred = (docSql, pred) => {
    const jt = dialect.jsonTypeOf(documentOf(docSql, pred.ref), pathText(pred.ref));
    const typed = dialect.typedExtract === true;
    if (pred.p === 'in') {
      // the collection's membership form, over the entity's document
      /** @param {'text' | 'number'} kind @param {() => string} listSql @param {number[]} numbers */
      const branch = (kind, listSql, numbers, wide = false) => {
        const value = comparedAs(dialect, memberAt(docSql, pred.ref, kind), wide);
        const membership = kind === 'number' && dialect.decimalDigits
          ? decimalMembership(dialect, param, value, { numbers }, null) : inListSql(dialect, value, listSql(), kind);
        if (typed) return typedTotal(value, membership);
        const guard = kind === 'number' ? `${jt} IN ${NUMERIC()}` : `${jt} = ${sl('text')}`;
        return `(${jt} IS NOT NULL AND ${guard} AND ${membership})`;
      };
      const texts = pred.operand.list.filter((/** @type {any} */ value) => typeof value === 'string');
      const numbers = pred.operand.list.filter((/** @type {any} */ value) => typeof value === 'number');
      const branches = [];
      if (texts.length > 0) branches.push(branch('text', () => param({ literal: textList(dialect, texts) }), []));
      if (numbers.length > 0)
        branches.push(branch('number', () => param({ literal: numberList(numbers) }), numbers, numbers.some(beyondSafeInteger)));
      return branches.length === 1 ? branches[0] : `(${branches.join(' OR ')})`;
    }
    if (pred.p === 'typeIs') {
      if (pred.types.length === 0)
        return pred.positive ? `${jt} IS NOT NULL` : `${jt} IS NULL`;
      const list = pred.types.map(sl).join(', ');
      return pred.positive
        ? `(${jt} IS NOT NULL AND ${pred.types.length === 1
          ? `${jt} = ${sl(pred.types[0])}` : `${jt} IN (${list})`})`
        : `(${jt} IS NOT NULL AND ${jt} NOT IN (${list}))`;
    }
    if (pred.p === 'strop') {
      const value = memberAt(docSql, pred.ref, 'text');
      const form = stropForm(dialect, param, value, pred);
      if (typed) return typedTotal(value, form);
      return `(${jt} IS NOT NULL AND ${jt} = ${sl('text')} AND ${form})`;
    }
    const lit = pred.operand.lit;
    const kind = typeof lit === 'number' ? 'number' : 'text';
    const value = comparedAs(dialect, memberAt(docSql, pred.ref, kind), beyondSafeInteger(lit));
    const compared = () => literalComparison(dialect, param, pred.op, value, lit);
    if (typed) {
      return pred.op === 'ne'
        ? typedDiffers(memberAt(docSql, pred.ref, undefined), value, compared())
        : typedTotal(value, compared());
    }
    if (pred.op === 'ne') {
      const notType = kind === 'number'
        ? `${jt} NOT IN ${NUMERIC()}` : `${jt} <> ${sl('text')}`;
      return `(${jt} IS NOT NULL AND (${notType} OR ${compared()}))`;
    }
    const typeGuard = kind === 'number'
      ? `${jt} IN ${NUMERIC()}` : `${jt} = ${sl('text')}`;
    return `(${jt} IS NOT NULL AND ${typeGuard} AND ${compared()})`;
  };

  /** @param {string} aliasSql @param {any} pred @param {string} [tableSql] - the table `aliasSql` reads, where the caller names it */
  const emitColumnPred = (aliasSql, pred, tableSql = undefined) => {
    const column = physicalComparable(pred.ref, `${aliasSql}.${q(pred.ref.column)}`, dialect);
    const presentNull = pred.ref.nullPolicy === 'null';
    const mode = prefixOf(tableSql, pred.ref);
    const present = presentNull ? dialect.booleanLiteral(true) : `${column} IS NOT NULL`;
    if (pred.p === 'typeIs') {
      if (pred.types.length === 0)
        return presentNull ? dialect.booleanLiteral(pred.positive) : nullTest(dialect, mode, column, pred.positive ? 'IS NOT NULL' : 'IS NULL');
      if (pred.types[0] === 'null')
        return pred.positive ? presentNull ? `${column} IS NULL` : dialect.booleanLiteral(false) : `${column} IS NOT NULL`;
      if (pred.ref.storage !== 'boolean')
        return pred.positive ? dialect.booleanLiteral(false) : present;
      const wanted = pred.types[0] === 'true' ? 1 : 0;
      return pred.positive
        ? `(${column} IS NOT NULL AND ${column} = ${param({ literal: wanted })})`
        : presentNull ? dialect.distinct(column, param({ literal: wanted }))
          : `(${column} IS NOT NULL AND ${column} <> ${param({ literal: wanted })})`;
    }
    if (pred.p === 'strop') {
      const form = stropForm(dialect, param, column, pred, mode);
      return `(${column} IS NOT NULL AND ${form})`;
    }
    if (pred.p === 'in') {
      // a typed column holds one kind: the list's items of the other kind
      // could never match it, so they are not bound at all; a boolean
      // column holds no string or number
      const kind = pred.ref.storage === 'string' ? 'text' : pred.ref.storage === 'boolean' ? null : 'number';
      if (kind === null) return dialect.booleanLiteral(false);
      if (decimalColumn(dialect, pred.ref, 'ext' in pred.operand || 'exts' in pred.operand ? null
        : pred.operand.list.filter((/** @type {any} */ value) => typeof value === 'number'))) {
        // a number column holds the decimal digits a writer spelled, as a
        // document member does; it seeks where the caller names its table
        const list = 'ext' in pred.operand ? { external: pred.operand.ext }
          : { numbers: pred.operand.list.filter((/** @type {any} */ value) => typeof value === 'number') };
        if ('numbers' in list && list.numbers.length === 0) return dialect.booleanLiteral(false);
        return `(${column} IS NOT NULL AND ${decimalMembership(dialect, param, column, list,
          tableSql === undefined ? null : { table: tableSql, column: q(pred.ref.column) })})`;
      }
      if ('ext' in pred.operand) {
        const list = param({ external: pred.operand.ext, json: true, list: true });
        return `(${column} IS NOT NULL AND ${mode === undefined ? inListSql(dialect, column, list, kind)
          : textMembership(dialect, mode, column, list, false, false)})`;
      }
      // a conjunction's `$ne` externals over one string column, gathered
      // (regroupInequalities): each bound once as the comparison binds it
      if ('exts' in pred.operand) {
        return `(${column} IS NOT NULL AND ${dialect.externalsIn(column,
          pred.operand.exts.map((/** @type {string} */ name) => externalSlot(name)))})`;
      }
      const values = pred.operand.list.filter((/** @type {any} */ value) =>
        (kind === 'text' ? typeof value === 'string' : typeof value === 'number'));
      if (values.length === 0) return dialect.booleanLiteral(false);
      const list = param({ literal: kind === 'text' ? textList(dialect, values) : numberList(values) });
      return `(${column} IS NOT NULL AND ${mode === undefined ? inListSql(dialect, column, list, kind)
        : textMembership(dialect, mode, column, list, values.every(shorterThanPrefix), false)})`;
    }
    const symbol = SYMBOLS[pred.op];
    if ('ext' in pred.operand) {
      if (dialect.name === 'sqlite') {
        // SQL NULL is a present Jaren null only for an explicit null
        // policy. Keep type guards: SQLite affinity must not turn a
        // numeric lookup into a string lookup, or invert inequality.
        const value = () => param({ external: pred.operand.ext, nullable: true });
        const kind = pred.ref.storage === 'string' ? 'text' : 'number';
        const guard = () => kind === 'text'
          ? `${dialect.valueTypeOf(value())} = ${sl('text')}`
          : pred.ref.storage === 'boolean' ? dialect.booleanLiteral(false)
            : `${dialect.valueTypeOf(value())} IN ${NUMERIC()}`;
        if (pred.op === 'eq') {
          const nullCase = presentNull ? `(${column} IS NULL AND ${value()} IS NULL) OR ` : '';
          return `(${nullCase}(${column} IS NOT NULL AND ${guard()} AND ${column} = ${value()}))`;
        }
        if (pred.op === 'ne') {
          const nullCase = presentNull ? `(${column} IS NULL AND ${value()} IS NOT NULL) OR ` : '';
          return `(${nullCase}(${column} IS NOT NULL AND (NOT (${guard()}) OR ${column} <> ${value()})))`;
        }
        return `(${column} IS NOT NULL AND ${guard()} AND ${column} ${symbol} ${value()})`;
      }
      const kind = pred.ref.storage === 'string' ? 'text' : 'number';
      // a column that reads a NULL as a present `null` equals a `null` external there, and differs from any other
      /** @param {string} form */
      const withNull = (form) => (!presentNull || (pred.op !== 'eq' && pred.op !== 'ne') ? form
        : `((${column} IS NULL AND ${dialect.valueTypeOf(externalSlot(pred.operand.ext))} ${pred.op === 'eq' ? '=' : '<>'} `
          + `${sl('null')}) OR ${form})`);
      if (kind === 'number' && pred.ref.storage !== 'boolean' && dialect.decimalDigits) {
        // a number column holds the decimal digits a writer spelled, so it
        // compares with the interval of decimals that round to the
        // external's double, as a document member does; each slot is a
        // guarded comparison's, which answers as the engine does for an
        // integer past 2^53 and an infinity too
        const typeIsNumber = () => `${dialect.valueTypeOf(param({ external: pred.operand.ext, json: true, compared: true }))} IN ${NUMERIC()}`;
        const test = () => decimalComparison(externalEdges(dialect, param, pred.operand.ext), pred.op,
          dialect.externalCompare(column, 'number'));
        return withNull(pred.op === 'ne'
          ? `(${column} IS NOT NULL AND (NOT (${typeIsNumber()}) OR NOT (${test()})))`
          : `(${column} IS NOT NULL AND ${typeIsNumber()} AND ${test()})`);
      }
      // a boolean column holds neither a string nor a number, so nothing it
      // holds equals or orders against an external that binds; the
      // comparison keeps the external's slot, which is how a boolean, null
      // or object external still sends the call to the engine
      const guard = () => (pred.ref.storage === 'boolean' ? dialect.booleanLiteral(false)
        : kind === 'text'
          ? `${dialect.valueTypeOf(externalSlot(pred.operand.ext))} = ${sl('text')}`
          : `${dialect.valueTypeOf(externalSlot(pred.operand.ext))} IN ${NUMERIC()}`);
      const compare = () => {
        const value = dialect.externalCompare(column, kind);
        const other = dialect.externalRef(externalSlot(pred.operand.ext), kind);
        return mode === undefined || kind !== 'text' || pred.op === 'ne' ? `${value} ${symbol} ${other}`
          : textComparison(dialect, mode, pred.op, value, other);
      };
      // `ne` is true for a present value of the external's other type: the
      // cross-type answer
      if (pred.op === 'ne') return withNull(`(${column} IS NOT NULL AND (NOT (${guard()}) OR ${compare()}))`);
      return withNull(`(${column} IS NOT NULL AND ${guard()} AND ${compare()})`);
    }
    const lit = pred.operand.lit;
    const litKind = typeof lit === 'number' ? 'number' : typeof lit === 'string' ? 'string' : 'other';
    const storageKind = pred.ref.storage === 'string' ? 'string'
      : pred.ref.storage === 'boolean' ? 'boolean' : 'number';
    if (storageKind === 'boolean' || litKind === 'other' || storageKind !== litKind)
      return pred.op === 'ne' ? present : dialect.booleanLiteral(false);
    if (decimalColumn(dialect, pred.ref, [lit])) {
      // a number column the store made holds the decimal digits a writer
      // spelled, as a document member does (only a mapped column, which
      // carries a codec, reads a NULL as a present null)
      return `(${column} IS NOT NULL AND ${literalComparison(dialect, param, pred.op, column, lit)})`;
    }
    if (mode !== undefined && pred.op !== 'ne')
      return `(${column} IS NOT NULL AND ${scalarComparison(dialect, param, pred.op, column, lit, mode)})`;
    const value = integerColumnLiteral(dialect, pred.ref, lit, param({ literal: lit }));
    if (presentNull && pred.op === 'ne') return dialect.distinct(column, value);
    return `(${column} IS NOT NULL AND ${column} ${symbol} ${value})`;
  };

  // an epoch comparison: the derived integer column narrows through
  // its index with ±1s slack (Z-normalized strings sharing a second
  // prefix sit within one second, so the range is a superset of the
  // codepoint comparison), and the document string decides exactly —
  // the engine's lexicographic semantics, whatever precision the
  // stored values carry
  const emitEpochPred = (aliasSql, docSql, pred) => {
    const column = `${aliasSql}.${q(pred.ref.column)}`;
    // the stored TEXT decides: an instant's codepoint comparison is
    // exactly the engine's, whatever precision the value carries
    const value = memberAt(docSql, pred.ref, 'text');
    const symbol = { eq: '=', lt: '<', le: '<=', gt: '>', ge: '>=' }[pred.op];
    const range = pred.op === 'gt' || pred.op === 'ge'
      ? `${column} >= ${param({ literal: pred.epoch - 1000 })}`
      : pred.op === 'lt' || pred.op === 'le'
        ? `${column} <= ${param({ literal: pred.epoch + 1000 })}`
        : `${column} >= ${param({ literal: pred.epoch - 1000 })} AND ${column} <= ${param({ literal: pred.epoch + 1000 })}`;
    return `(${column} IS NOT NULL AND ${range} AND ${value} ${symbol} ${param({ literal: pred.operand.lit })})`;
  };

  let hops = 0;
  /**
   * The FROM and WHERE of a hop's subselect: the related entity under an
   * alias of its own, the correlation compared as a join compares it (a
   * text column in code-point order) — an equality, or the operator a
   * refinement carries — then the hop's own filter. Called
   * once for every place the SQL reads the hop, so each reading carries
   * its own parameters, in the order of the text. An edge end whose
   * binding is `null` reads the row the predicate holding the hop is
   * judged on (`outer`) — a bound that belongs to a root, not to a binding
   * of one document.
   * @param {{ entity: string, binding: string, edges: any[], filter: any }} hop
   * @param {string} [outer] - the alias of the row the predicate is judged on
   * @param {string} [outerTable] - the table it is of, where the caller names it
   */
  const hopFrom = (hop, outer, outerTable) => {
    const alias = q(`h${hops++}`);
    const side = (/** @type {{ binding: string | null, ref: any }} */ end) => physicalComparable(end.ref,
      `${end.binding === hop.binding ? alias : end.binding === null ? outer
        : related.aliasOf(end.binding)}.${q(end.ref.column)}`, dialect);
    /** How an edge's end is read by its prefix. */
    const prefixed = (/** @type {{ binding: string | null, ref: any }} */ end) => {
      const entity = end.binding === hop.binding ? hop.entity : end.binding === null ? undefined : related.entityOf?.(end.binding);
      return prefixOf(end.binding === null ? outerTable : entity === undefined ? undefined : related.tableOf(entity), end.ref);
    };
    const conditions = hop.edges.map((/** @type {any} */ edge) => columnPairComparison(dialect, edge.op ?? 'eq',
      edge.left.ref, side(edge.left), edge.right.ref, side(edge.right), edge.doubles === true, edge.key,
      { left: prefixed(edge.left), right: prefixed(edge.right) }));
    if (hop.filter !== null) conditions.push(emitPred(alias, `${alias}.${q('doc')}`, hop.filter, related.tableOf(hop.entity)));
    return { alias, sql: `FROM ${related.tableOf(hop.entity)} AS ${alias} WHERE ${conditions.join(' AND ')}` };
  };

  /** An `$or`'s disjuncts of one pair shape as one membership ({@link foldPairs}), each comparison an
   * entity column's. @param {string} aliasSql @param {string} docSql @param {any[]} items
   * @param {string | undefined} tableSql @param {(item: any) => string} emitItem @returns {string[] | null} */
  const foldEntityPairs = (aliasSql, docSql, items, tableSql, emitItem) => foldPairs(dialect, items,
    (item) => pairShape(dialect, item, (slots) => { shaping = slots; }, (leaf) => emitPred(aliasSql, docSql, leaf, tableSql),
      (leaf) => {
        const column = physicalComparable(leaf.ref, `${aliasSql}.${q(leaf.ref.column)}`, dialect);
        return prefixOf(tableSql, leaf.ref) === undefined ? column : dialect.textPrefix.prefix(column);
      },
      (leaf) => (tableSql === undefined || leaf.ref.indexed !== true ? null
        : { table: tableSql, outer: `${aliasSql}.${q(leaf.ref.column)}`, name: q(leaf.ref.column) })),
    emitItem, param);

  /** @param {string} aliasSql @param {string} docSql @param {any} pred
   * @param {string} [tableSql] - the table `aliasSql` reads, where the caller names it: a membership in its
   *   number column then seeks through the column's index on an engine that reads it by its decimal digits */
  const emitPred = (aliasSql, docSql, pred, tableSql = undefined) => {
    if (pred.p === 'hop') return `EXISTS (SELECT 1 ${hopFrom(pred.hop, aliasSql, tableSql).sql})`;
    if (pred.p === 'hopCount') {
      const { sql } = hopFrom(pred.hop, undefined, tableSql);
      const symbol = SYMBOLS[pred.op];
      return `((SELECT COUNT(*) ${sql}) ${symbol} ${param({ literal: pred.lit })})`;
    }
    if (pred.p === 'refCmp' && pred.dispatch === true) return dispatchRefs(aliasSql, docSql, pred);
    if (pred.p === 'refCmp') {
      // two numbers compare as the doubles the engine holds, but two key
      // columns (a key and a reference to one) exactly, as a join does —
      // unless one holds a writer's digits without the key's CHECK (`keyDigits`)
      const doubles = plainFamily(pred) === 'number' && !(exactKey(pred.left) && exactKey(pred.right));
      return compareRefs(pred, (ref) => {
        if (ref.flavor === 'entity-column') {
          const value = physicalComparable(ref, `${aliasSql}.${q(ref.column)}`, dialect);
          return { value: doubles ? numberColumnRead(dialect, ref, value) : value, present: `${value} IS NOT NULL` };
        }
        // Epoch columns retain the document's lexical comparison rule.
        const value = memberAt(docSql, ref, ref.type === 'string' ? 'text' : 'number');
        return { value: doubles ? dialect.doubleRead(value) : value,
          present: `${dialect.jsonTypeOf(documentOf(docSql, ref), pathText(ref))} IS NOT NULL` };
      });
    }
    if (pred.p === 'and')
      return balancedJoin(regroupInequalities(dialect, pred.items).map((item) => emitPred(aliasSql, docSql, item, tableSql)), 'AND');
    if (pred.p === 'or') {
      const emit = (/** @type {any} */ item) => emitPred(aliasSql, docSql, item, tableSql);
      return balancedJoin(foldEntityPairs(aliasSql, docSql, pred.items, tableSql, emit) ?? pred.items.map(emit), 'OR');
    }
    if (pred.p === 'not') return `NOT ${emitPred(aliasSql, docSql, pred.item, tableSql)}`;
    if (pred.p === 'const')
      return pred.value ? dialect.booleanLiteral(true) : dialect.booleanLiteral(false);
    if (pred.p === 'colCmp') {
      // a bound over a declared calendar member's key column (`temporal.js`),
      // which holds no NULL for a present member: an absent one holds none
      const column = `${aliasSql}.${q(pred.column)}`;
      return `(${column} IS NOT NULL AND ${column} ${SYMBOLS[pred.op]} ${param({ literal: pred.operand.lit })})`;
    }
    if (pred.ref?.flavor === 'entity-column')
      return emitColumnPred(aliasSql, pred, tableSql);
    if (pred.ref?.flavor === 'entity-epoch') {
      // only an instant comparison uses the column; presence, type
      // tests, string operators and non-instant literals ride the
      // guarded document forms, which stay sound for any stored value
      if (pred.p === 'cmp' && 'epoch' in pred)
        return emitEpochPred(aliasSql, docSql, pred);
      return emitDocPred(docSql, pred);
    }
    return emitDocPred(docSql, pred);
  };
  return { emitPred, hopFrom, foldPairs: foldEntityPairs };
}

/**
 * Emit an entity plan (`entity-select` or `entity-join`) as SQL plus
 * ordered parameter slots. Entity-COLUMN refs compare real typed
 * columns with TOTAL forms and no `json_type` guard — a column-mapped
 * property has no present-`null` (§9.3), so presence IS `IS NOT
 * NULL`; entity-EPOCH refs compare the derived integer column against
 * a plan-time epoch translation; entity-DOC refs ride the guarded truth
 * table over the entity's JSONB column — the `json_type` guards, or the
 * typed value's own `IS NOT NULL` where the dialect's extraction is
 * typed. Join emission
 * appends BOTH bindings' row identities in binding order, which is
 * exactly the engine's nested-loop order — determinism the oracle
 * depends on. A navigation hop is a correlated subselect over the related
 * entity's table (`EXISTS`, `COUNT(*)`, or one scalar read), and a root
 * quantifier wraps the statement in `EXISTS`. A row residual's tuple
 * (`plan.row`) selects every binding's row beside the others.
 * @param {any} plan - from `planEntityQuery`
 * @param {any} dialect
 * @param {(entity: string) => { table: string, schema?: string }} physicalOf - an entity's
 *   table; the engine's also says whether it keeps a document (`document`), an
 *   adopted table's mapping (`mapping`), and the columns a tuple fetches of its
 *   row (`rowColumns`, {@link entityRowColumns}), how its columns are read by their prefixes
 *   (`prefixReads`, {@link prefixReadsOf})
 * @param {boolean} [short] - whether a window may read a string by its prefix alone ({@link prefixWindow})
 * @returns {{ sql: string, slots: ParamSlot[], fallback?: { sql: string, slots: ParamSlot[] } }} `fallback`, beside a
 *   window read so, is the statement that answers where a row of it is flagged ({@link LONG_FLAG})
 */
export function emitEntityPlan(plan, dialect, physicalOf, short = true) {
  // a count over a window counts the rows the windowed statement selects:
  // the same statement, its selection one constant, under `COUNT(*)`
  if (plan.aggregate === 'count' && plan.window !== null && plan.group === null && plan.quantifier === undefined) {
    const windowed = emitEntityPlan({ ...plan, aggregate: null, project: { tree: null, leaves: [] } }, dialect, physicalOf, false);
    return { sql: `SELECT COUNT(*) AS ${dialect.quoteIdentifier('value')} FROM (${windowed.sql}) AS ${dialect.quoteIdentifier('w')}`,
      slots: windowed.slots };
  }
  const q = dialect.quoteIdentifier;
  const sl = dialect.stringLiteral;
  /** @type {ParamSlot[]} */
  const slots = [];
  // a literal the server cannot hold sends the document to the set
  // residual, as a collection's does
  const param = (slot) => {
    refuseUnheldLiteral(dialect, slot);
    slots.push(slot);
    return dialect.parameterRef(slots.length, slotName(slot));
  };

  const aliases = new Map(plan.bindings.map((binding, i) => [
    binding.name, { alias: q(`t${i}`), entity: binding.entity },
  ]));
  const aliasOf = (bindingName) => aliases.get(bindingName).alias;
  const docOf = (bindingName) => `${aliasOf(bindingName)}.${q('doc')}`;
  const pathText = (ref) => pathTextOf(dialect, ref);

  const entityOf = new Map(plan.bindings.map((binding) => [binding.name, binding.entity]));
  const tableNamed = (/** @type {string} */ entity) => dialect.tableName(physicalOf(entity).table, physicalOf(entity).schema);
  /** How each root's columns are read by their prefixes, by its table as the statement names it.
   * @type {Map<string, Map<string, 'folded' | 'both'>>} */
  const prefixes = new Map();
  const prefixesOf = (/** @type {string} */ entity) => {
    const table = tableNamed(entity);
    let reads = prefixes.get(table);
    if (reads === undefined) prefixes.set(table, reads = physicalOf(entity).prefixReads ?? new Map());
    return reads;
  };
  const emitters = createEntityPredicateEmitters(dialect, param, {
    aliasOf,
    tableOf: (entity) => {
      prefixesOf(entity);
      return tableNamed(entity);
    },
    entityOf: (binding) => /** @type {string} */ (entityOf.get(binding)),
    prefixesOf: (table) => prefixes.get(table) ?? new Map(),
  });
  for (const entity of new Set(entityOf.values())) prefixesOf(entity);
  const emitPred = (bindingName, pred) => {
    if (pred.p === 'binding') return emitPred(pred.binding, pred.filter);
    if (pred.p === 'and')
      return balancedJoin(regroupInequalities(dialect, pred.items).map((item) => emitPred(bindingName, item)), 'AND');
    if (pred.p === 'not') return `NOT (${emitPred(bindingName, pred.item)})`;
    const { table, schema } = physicalOf(entityOf.get(bindingName));
    if (pred.p === 'or') {
      return balancedJoin(emitters.foldPairs(aliasOf(bindingName), docOf(bindingName), pred.items, dialect.tableName(table, schema),
        (item) => emitPred(bindingName, item)) ?? pred.items.map((item) => emitPred(bindingName, item)), 'OR');
    }
    return emitters.emitPred(aliasOf(bindingName), docOf(bindingName), pred, dialect.tableName(table, schema));
  };

  /**
   * One projected member of a binding: its value beside its JSON type,
   * under a suffixed pair of names the decoder reads back.
   *
   * Which SOURCE the pair reads is the entity mapping's rule (§9.3),
   * not a choice: a mapped scalar lives in its COLUMN and is absent
   * from the document, so reading the document for it would answer
   * nothing; an epoch column keeps its string IN the document, because
   * the integer is derived; everything else is document only. The type
   * of a column value is the column's declared storage — SQL has no
   * `json_type` for it — with `NULL` meaning the member is absent,
   * which is exactly what the merge reads back.
   */
  const projectedPair = (leaf, suffix, groupKey = false) => {
    const names = `${q(`v${suffix}`)}`;
    const typeName = `${q(`t${suffix}`)}`;
    if (leaf.count) {
      return `(SELECT COUNT(*) ${emitters.hopFrom(leaf.count).sql}) AS ${names}, ${sl('integer')} AS ${typeName}`;
    }
    if (leaf.hop) {
      // the member of the one related row, and its type beside it: a
      // subselect for each, which finds the row again and no row at all
      // where the hop reaches none
      const read = (pick) => {
        const { alias, sql } = emitters.hopFrom(leaf.hop);
        return `(SELECT ${pick(readLeaf(leaf.ref, alias, `${alias}.${q('doc')}`, true))} ${sql})`;
      };
      return `${read((member) => member.value)} AS ${names}, ${read((member) => member.type)} AS ${typeName}`;
    }
    const { value, type } = readLeaf(leaf.ref, aliasOf(leaf.binding), docOf(leaf.binding));
    // a group's key on a store's number column is the double the engine reads,
    // so two spellings of one double are one group, as the engine groups them
    const keyed = groupKey && leaf.ref.flavor === 'entity-column' ? entityOrderRead(dialect, leaf.ref, value) : value;
    return `${keyed} AS ${names}, ${type} AS ${typeName}`;
  };
  /**
   * A leaf's value and its JSON type, as expressions over the alias of the
   * row that holds it. `related` marks a row a hop reaches: the hop that
   * reaches none sends NULL for the value AND the type, so a NULL the row
   * does hold must say `null` in its type unless its column's policy makes
   * the member absent — the decoder takes the missing type for the missing
   * row, and answers a column that rejects a NULL as it always does.
   */
  const readLeaf = (ref, aliasSql, docSql, related = false) => {
    if (ref.flavor === 'entity-column') {
      const raw = `${aliasSql}.${q(ref.column)}`;
      const column = physicalComparable(ref,
        ref.codec === 'integer'
          ? `CASE WHEN ${physicalValueType(ref, raw, dialect)} = ${sl('integer')} THEN ${dialect.numberCast(raw)} ELSE ${raw} END`
          : raw, dialect);
      const emptyType = ref.nullPolicy === 'null' || (related && ref.nullPolicy === 'reject')
        ? sl('null') : 'NULL';
      const type = ref.storage === 'boolean'
        ? `CASE WHEN ${column} IS NULL THEN ${emptyType} WHEN ${column} = 0 `
          + `THEN ${sl('false')} ELSE ${sl('true')} END`
        : `CASE WHEN ${column} IS NULL THEN ${emptyType} ELSE ${sl(
          ref.storage === 'string' ? 'text'
            : ref.storage === 'integer'
              ? dialect.numericTypeNames[0]
              : dialect.numericTypeNames[dialect.numericTypeNames.length - 1])} END`;
      return { value: column, type };
    }
    const text = pathText(ref);
    const document = dialect.queryDocument(docSql, ref.segments);
    const type = dialect.jsonTypeOf(document, text);
    return {
      value: `CASE WHEN ${type} IN (${sl('object')}, ${sl('array')}) `
        + `THEN ${dialect.jsonText(dialect.jsonExtract(document, text))} `
        + `ELSE ${dialect.jsonExtract(document, text, 'scalar')} END`,
      type,
    };
  };

  const ret = plan.ret;
  /**
   * A row residual's tuple (`plan.row`): every binding's row, each column
   * named by its binding's and its own position (`r<i>_<j>`, the document
   * text `r<i>_doc`) — two bindings share column names, a self-join every
   * one, and a name of the row's own could meet one the statement adds —
   * then each related leaf as a projection reads it (`vh<k>`, `th<k>`).
   * @returns {string}
   */
  const tupleSelection = () => [
    ...plan.bindings.flatMap((/** @type {any} */ binding, /** @type {number} */ i) => {
      const physical = physicalOf(binding.entity);
      const alias = aliasOf(binding.name);
      // an adopted table's column is read through its codec, as its row read whole reads it
      const columns = physical.rowColumns.map((/** @type {string} */ name, /** @type {number} */ j) => {
        const mapped = physical.mapping?.columns.find((/** @type {any} */ column) => (column.physical ?? column.name) === name);
        return `${mapped === undefined ? `${alias}.${q(name)}` : physicalRead(mapped, dialect, `${alias}.`)} AS ${q(`r${i}_${j}`)}`;
      });
      return physical.document === false ? columns
        : [...columns, `${dialect.jsonText(docOf(binding.name))} AS ${q(`r${i}_doc`)}`];
    }),
    ...plan.row.leaves.map((/** @type {any} */ leaf, /** @type {number} */ k) => projectedPair(leaf, `h${k}`)),
  ].join(', ');
  // every returned column plus the document rendered to text; the
  // caller merges them back into the entity shape — or, for a projected
  // shape, one value/type pair per DISTINCT leaf and no document at all
  const group = plan.group;
  // A grouping over a join reads a derived table of the join, whose rows carry
  // their number in the engine's nested-loop order: the columns its keys and
  // aggregates read are named once each there, and every read above goes by
  // that name
  const joined = group !== null && plan.bindings.length > 1;
  const bindingOf = (entry) => entry.binding ?? plan.bindings[0].name;
  /** @type {Map<string, { name: string, source: string }>} */
  const inputs = new Map();
  const groupColumn = (binding, ref) => {
    const source = `${aliasOf(binding)}.${q(ref.column)}`;
    if (!joined) return source;
    if (!inputs.has(source)) inputs.set(source, { name: q(`x${inputs.size}`), source });
    return /** @type {any} */ (inputs.get(source)).name;
  };
  const groupValue = (entry) => physicalComparable(entry.ref, groupColumn(bindingOf(entry), entry.ref), dialect);
  // A sum or an average folds its terms as doubles past which nothing
  // overflows, so even a group its guard rejects raises nothing first.
  const numericGroup = (entry) => ['sum', 'avg'].includes(entry.fn);
  // a store's number column on an engine that keeps a writer's digits
  // (`decimalDigits`): read as the double the engine holds, which no digits
  // past the double range make the database raise on
  const digitsHeld = (entry) => entry.ref?.flavor === 'entity-column' && decimalColumn(dialect, entry.ref)
    && (entry.ref.holdsKey !== true || entry.ref.keyDigits === true);
  const groupTerm = (entry) => exactTerm(dialect, groupValue(entry));
  const groupSafe = (entry) => exactSum(dialect, groupValue(entry), digitsHeld(entry) ? dialect.doubleRead : dialect.numberCast);
  // the rows whose digits the double does not hold as the engine reads them:
  // a NaN, and in an integer column an integer past 2^53, which the engine
  // reads by its own rule — a group holding one is answered by the engine
  const digitsKept = (entry) => {
    const value = groupValue(entry);
    return `(${value} IS NULL OR ${value} <> 'NaN'${entry.ref.storage === 'integer'
      ? ` AND (ABS(${value}) <= 9007199254740991 OR ${value} <> TRUNC(${value}))` : ''})`;
  };
  const groupValid = (entry) => {
    const { ref } = entry;
    const value = groupValue(entry);
    const type = physicalValueType(ref, value, dialect);
    const valid = ref.codec === 'text' ? `${type} = ${sl('text')}`
      : ref.codec === 'boolean' ? `${type} = ${sl('integer')} AND ${value} IN (0, 1)`
        : `${type} ${ref.codec === 'integer' ? `= ${sl('integer')}` : `IN (${sl('integer')}, ${sl('real')})`}`
          + ` AND ABS(${dialect.numberCast(value)}) <= 9007199254740991`;
    return `(MIN(CASE WHEN ${ref.nullPolicy === 'reject' ? '' : `${value} IS NULL OR `}(${valid}) THEN 1 ELSE 0 END) = 1)`;
  };
  // the rows of a group whose NULL a SQL aggregate skips and the engine refuses
  const nullCount = (entry) => `COUNT(*) - COUNT(${groupValue(entry)})`;
  const groupEntries = group ? [...group.keys, ...group.aggregates].filter((entry) => entry.ref?.codecColumn) : [];
  const digitEntries = group && !joined ? [...group.keys, ...group.aggregates].filter(digitsHeld) : [];
  const keyPairs = group ? group.keys.map((key, i) => projectedPair({ binding: bindingOf(key), ref: key.ref }, `k${i}`, true)) : [];
  const selection = group
    ? [...(joined ? group.keys.flatMap((_, i) => [q(`vk${i}`), q(`tk${i}`)]) : keyPairs),
      ...group.aggregates.map((entry, i) => `${groupedAggregate(entry, entry.fn === 'rows' ? 'COUNT(*)'
        : dialect.groupAggregate(entry.fn, numericGroup(entry) ? groupTerm(entry) : entry.ref.codec === 'integer'
          ? dialect.numberCast(groupValue(entry)) : digitsHeld(entry) ? dialect.doubleRead(groupValue(entry)) : groupValue(entry)))} AS ${q(`a${i}`)}`),
      ...group.aggregates.flatMap((entry, i) => numericGroup(entry) ? [`${groupSafe(entry)} AS ${q(`_safe${i}`)}`] : []),
      ...group.aggregates.flatMap((entry, i) => entry.countsNulls ? [`${nullCount(entry)} AS ${q(`_nulls${i}`)}`] : []),
      ...(groupEntries.length ? [`${groupEntries.map(groupValid).join(' AND ')} AS ${q('_valid')}`] : []),
      ...(digitEntries.length ? [`MIN(CASE WHEN ${digitEntries.map(digitsKept).join(' AND ')} THEN 1 ELSE 0 END) AS ${q('_digits')}`] : [])].join(', ')
    : plan.scalarAggregate
    ? `${dialect.groupAggregate(plan.scalarAggregate.fn, plan.scalarAggregate.ref.type === 'string'
      ? groupValue(plan.scalarAggregate) : numericGroup(plan.scalarAggregate) ? groupTerm(plan.scalarAggregate)
        : dialect.numberCast(groupValue(plan.scalarAggregate)))} AS ${q('value')}, `
      + `${groupValid(plan.scalarAggregate)} AS ${q('_valid')}, `
      + `${plan.scalarAggregate.ref.nullPolicy === 'null' ? nullCount(plan.scalarAggregate) : '0'} AS ${q('_nulls')}, `
      + `${numericGroup(plan.scalarAggregate) ? groupSafe(plan.scalarAggregate) : '1'} AS ${q('_safe')}`
    : plan.aggregate === 'count'
    ? (plan.quantifier === undefined ? `COUNT(*) AS ${q('value')}` : '1')
    : plan.row !== undefined
      ? tupleSelection()
    : plan.project != null
      // `p`-prefixed, because a bare `t0` would collide with this
      // plan's own binding aliases
      ? (plan.project.leaves.map((leaf, i) => projectedPair(leaf, `p${i}`)).join(', ')
        || `1 AS ${q('_row')}`)
      // a join-table root IS its two key columns: it has no document
      // column, so the merge is handed an empty one
      : physicalOf(entityOf.get(ret)).document === false
        ? physicalOf(entityOf.get(ret)).mapping
          ? physicalSelection(physicalOf(entityOf.get(ret)).mapping, dialect, `${aliasOf(ret)}.`)
          : `${aliasOf(ret)}.*, ${sl('{}')} AS ${q('__doc')}`
        : `${aliasOf(ret)}.*, ${dialect.jsonText(docOf(ret))} AS ${q('__doc')}`;

  const tableOf = (name) =>
    `${dialect.tableName(physicalOf(entityOf.get(name)).table, physicalOf(entityOf.get(name)).schema)} AS ${aliasOf(name)}`;
  const onSql = (edge) => {
    const side = (/** @type {any} */ end) => physicalComparable(end, `${aliasOf(end.binding)}.${q(end.column)}`, dialect);
    const prefixed = (/** @type {any} */ end) => (end.codec !== undefined ? undefined
      : prefixesOf(/** @type {string} */ (entityOf.get(end.binding))).get(q(end.column)));
    return columnPairComparison(dialect, edge.op ?? 'eq', edge.left, side(edge.left), edge.right, side(edge.right),
      edge.doubles === true, edge.key, { left: prefixed(edge.left), right: prefixed(edge.right) });
  };

  /** What orders one binding's rows as the engine meets them: its physical key columns, else its row identity. */
  const identityTerms = (binding) => {
    const { keys, mapping, columns } = physicalOf(binding.entity);
    if (keys) {
      return keys.map((key) => physicalComparable(mapping.columns.find((c) => c.physical === key),
        `${aliasOf(binding.name)}.${q(key)}`, dialect));
    }
    const identity = columns === undefined ? dialect.rowIdentity() : dialect.rowIdentity(columns);
    if (identity === null) {
      throw new UnrepresentableIdentity('a table with columns named rowid, oid and _rowid_ has no row '
        + 'identity to order its rows by: the document runs in the residual');
    }
    return [`${aliasOf(binding.name)}.${identity}`];
  };

  // the JOIN order the planner settled: the first binding, then each
  // one an edge attaches to what is already joined. A binding nothing
  // attached never reaches here — that graph is the residual
  const fromSql = plan.joins.length === 0
    ? tableOf(plan.bindings[0].name)
    : plan.joins.map((join, i) => (i === 0
      ? tableOf(join.binding)
      : `${tableOf(join.binding)} ON ${join.on.map(onSql).join(' AND ')}`)).join(' JOIN ');
  const filterSql = plan.filters
    .filter((entry) => entry.filter !== null)
    .map((entry) => emitPred(entry.binding, entry.filter));
  const whereSql = filterSql.length > 0 ? ` WHERE ${filterSql.join(' AND ')}` : '';
  let sql;
  if (joined) {
    // the rows of the join, numbered in the engine's nested-loop order (every
    // binding's identity, in binding order)
    sql = `SELECT ${selection} FROM ${numberedRows(q, {
      columns: [...keyPairs, ...[...inputs.values()].map(({ name, source }) => `${source} AS ${name}`)],
      from: fromSql, where: whereSql, order: plan.bindings.flatMap(identityTerms) })}`;
  }
  else sql = `SELECT ${selection} FROM ${fromSql}${whereSql}`;
  /** The values the order terms sort by, and the terms as spelled. @type {string[]} */
  const orderValues = [];
  /** The values an index keys by their prefix, of a window ({@link prefixWindow}). @type {string[]} */
  const longs = [];
  /** Each order term as the window's rows are read: the prefix, and beside it the string (`full`). @type {{ short: string[], full: string[] }[]} */
  const spelled = [];
  // a quantifier's window asks whether it holds a row, which no order decides
  const limited = plan.window !== null && plan.window.limit !== null && plan.quantifier === undefined && !joined;
  const orderTerms = group || plan.aggregate !== null ? [] : (plan.order ?? []).map((term) => {
    // only a plain mapped column orders by its column; an epoch
    // path orders by the document string — codepoint order, exactly
    // the engine's — because mixed stored precisions would let the
    // integer column sort differently; any other document member
    // orders as its declared type, a number numerically
    // a number orders as the double the engine holds ({@link entityOrderRead})
    const read = (alias) => entityOrderRead(dialect, term.ref, term.ref.flavor === 'entity-column'
      ? physicalComparable(term.ref, `${alias}.${q(term.ref.column)}`, dialect) : `${alias}.${q('doc')}`);
    // a hop key is the member of the one related row: no value, which
    // the empty placement orders, where the hop finds none
    let value;
    if (term.hop === undefined) value = read(aliasOf(term.binding));
    else {
      const { alias, sql: from } = emitters.hopFrom(term.hop);
      value = `(SELECT ${read(alias)} ${from})`;
    }
    orderValues.push(value);
    const nullsFirst = term.emptyGreatest === term.desc;
    // a column that holds no NULL places none, which a hop's missing row is
    const notNull = term.hop === undefined && term.ref.flavor === 'entity-column' && term.ref.notNull === true;
    const reads = limited && term.hop === undefined && term.ref.flavor === 'entity-column' && term.ref.codec === undefined
      && entityOf.has(term.binding) ? prefixesOf(/** @type {string} */ (entityOf.get(term.binding))) : new Map();
    const placed = (/** @type {string} */ sql) => `${sql} ${term.desc ? 'DESC' : 'ASC'}${dialect.orderNulls(nullsFirst, notNull)}`;
    const readBy = (/** @type {'short' | 'full'} */ spelling) => prefixOrder(dialect, reads, value, spelling, q(term.ref.column)).map(placed);
    spelled.push({ short: readBy('short'), full: readBy('full') });
    if (spelled[spelled.length - 1].full.length > 1) longs.push(value);
    return placed(value);
  });

  if (group) {
    const { groupBy, orderBy } = groupingClauses(q, dialect, group, (index) => q(`vk${index}`),
      () => (joined ? [firstRowNumber(q)] : identityTerms(plan.bindings[0]).map((term) => `MIN(${term})`)), !joined);
    sql += ` GROUP BY ${groupBy} ORDER BY ${orderBy}`;
    if (plan.window !== null) sql += ` ${dialect.limitClause(plan.window.limit, plan.window.offset)}`;
  }
  else if (plan.aggregate === null) {
    /** Every binding's row identity, after the order's own terms. @type {string[]} */
    const identities = [];
    // the engine's nested-loop order: binding-order row identities, each
    // descending where the plan reads the order inverted (a `$reverse`)
    for (const binding of plan.bindings)
      identities.push(...identityTerms(binding).map((term) => (plan.reverse === true ? `${term} DESC` : term)));
    // a window over one root whose leading term places the empty key where
    // the index that column leads does not reads that index in two
    // branches ({@link emptyApartFrom})
    const terms = [...orderTerms, ...identities];
    /** The terms as the window's rows are read. @type {'short' | 'full'} */
    const spelling = short && plan.bindings.length === 1 ? 'short' : 'full';
    const read = longs.length === 0 ? terms : [...spelled.flatMap((term) => term[spelling]), ...identities];
    const lead = plan.order?.[0];
    const keyed = lead === undefined || lead.hop !== undefined || lead.ref.flavor !== 'entity-column' || !entityOf.has(lead.binding)
      ? undefined : physicalOf(entityOf.get(lead.binding)).orderedLeads?.get(lead.ref.column);
    if (keyed !== undefined && !joined && plan.bindings.length === 1 && plan.quantifier === undefined && plan.window !== null
      && plan.window.limit !== null && lead.emptyGreatest === true && lead.ref.notNull !== true) {
      const bare = physicalComparable(lead.ref, `${aliasOf(lead.binding)}.${q(lead.ref.column)}`, dialect);
      if (orderValues[0] === (keyed === 'double' ? dialect.doubleRead(bare) : bare)) {
        sql = `SELECT ${selection} FROM ${emptyApartFrom(dialect, { from: fromSql, alias: aliasOf(lead.binding),
          where: filterSql, lead: keyed === 'prefix' ? dialect.textPrefix.prefix(bare) : orderValues[0], desc: lead.desc === true,
          rest: read.slice(1), emptyRest: read.slice(longs.length === 0 ? 1 : spelled[0][spelling].length),
          limit: plan.window.limit + (plan.window.offset ?? 0) })}`;
      }
    }
    if (longs.length > 0 && spelling === 'short') {
      const fallback = emitEntityPlan(plan, dialect, physicalOf, false);
      return { sql: prefixWindow(dialect, { selection, from: sql.slice(`SELECT ${selection} FROM `.length), alias: aliasOf(plan.bindings[0].name),
        short: read, full: terms, long: longs, window: dialect.limitClause(plan.window.limit, plan.window.offset) }), slots, fallback };
    }
    sql += ` ORDER BY ${read.join(', ')}`;
    if (plan.window !== null)
      sql += ` ${dialect.limitClause(plan.window.limit, plan.window.offset)}`;
  }
  // `$some` finds a row the condition selects; `$every` finds none that its
  // negation selects. The statement answers which, as one boolean
  if (plan.quantifier !== undefined)
    sql = `SELECT ${plan.quantifier === 'every' ? 'NOT ' : ''}EXISTS (${sql}) AS ${q('value')}`;
  return { sql, slots };
}
