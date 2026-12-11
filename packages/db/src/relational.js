//@ts-check
/** Structural native SQL over an existing connection. One emitter owns the
 * expression grammar; the dialect declares its operators, types and functions. */
import { DbCompileError, DbRuntimeError, uniqueViolationOf, wrapDriverError } from './errors.js';
import { sqliteDialect } from './dialects/sqlite.js';
import { sqliteRelationalVocabulary } from './dialects/sqlite-relational.js';
import { chain, attempt, abortReason } from './driver.js';
import { createCursor, createSyncCursor, admitCursor, rowClassOf } from './cursor.js';
import { readOptions, readControls, readYieldEvery, refuseYieldEvery } from './options.js';
import { isJsonObject } from '@jarenjs/core/object';

/** @typedef {{ sql: string, params: any[], access: 'read'|'write' }} RelationalPlan */
const fail = (message) => { throw new DbCompileError('JD0038', message); };
const own = (o, key) => Object.hasOwn(o, key);
const check = (value, members, label) => {
  if (!isJsonObject(value)) fail(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!members.includes(key)) fail(`unknown ${label} member '${key}'`);
};
/** Quote one identifier; a dot is part of the name, never SQL syntax.
 * @param {string} name @returns {string} */
export function relationalIdentifier(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) fail('a SQL identifier must be nonempty and contain no NUL');
  return sqliteDialect.quoteIdentifier(name);
}
const binary = new Set(['=', '<>', '<', '<=', '>', '>=', 'IS', 'IS NOT', '+', '-', '*', '/', '%', '||', 'AND', 'OR', 'LIKE', 'NOT LIKE', 'GLOB']);
/** The operators of arithmetic, whose two number operands PostgreSQL types from nothing else. */
const ARITHMETIC = new Set(['+', '-', '*', '/', '%']);
const { functions, types, collations } = sqliteRelationalVocabulary;
const node = (kind, spec) => ({ $sql: kind, ...spec });

/** Structural authoring with explicitly selected native SQL semantics. */
export const sql = Object.freeze({
  /** @param {string} name @param {string} [table] */
  column: (name, table) => node('column', { name, ...(table === undefined ? {} : { table }) }),
  /** @param {string|number|boolean|bigint|Uint8Array|null} value */
  value: (value) => node('value', { value }),
  /** @param {string} name */
  param: (name) => node('param', { name }),
  /** Two operands. `AND` and `OR`, being associative, take any number,
   * nested from the left as SQL reads `a AND b AND c` (so the 64-level
   * nesting limit bounds the count); every other operator refuses a third
   * (`JD0038`), which would otherwise be left out of the statement.
   * @param {'='|'<>'|'<'|'<='|'>'|'>='|'IS'|'IS NOT'|'+'|'-'|'*'|'/'|'%'|'||'|'AND'|'OR'|'LIKE'|'NOT LIKE'|'GLOB'} op
   * @param {any} left @param {any} right @param {...any} more */
  binary: (op, left, right, ...more) => {
    if (more.length && op !== 'AND' && op !== 'OR')
      fail(`sql.binary('${String(op)}') takes two operands, not ${more.length + 2}: an operand past the second would be left out of the statement; nest the expression (only AND and OR take more)`);
    return more.reduce((tree, operand) => node('binary', { op, left: tree, right: operand }), node('binary', { op, left, right }));
  },
  /** `LIKE` (`NOT LIKE` when `negate`), with an optional one-character
   * `escape` that makes `%`, `_` and itself literal in `pattern`. Case
   * follows each engine's LIKE: SQLite folds ASCII letters, PostgreSQL
   * folds none.
   * @param {any} value @param {any} pattern @param {{escape?: string, negate?: boolean}} [options] */
  like: (value, pattern, options = {}) => {
    check(options, ['escape', 'negate'], 'LIKE options');
    if (options.negate !== undefined && typeof options.negate !== 'boolean') fail('LIKE negate must be boolean');
    return node('binary', { op: options.negate ? 'NOT LIKE' : 'LIKE', left: value, right: pattern,
      ...(options.escape === undefined ? {} : { escape: options.escape }) });
  },
  /** Whether `text` occurs in `value`, every character compared as itself
   * (`%` and `_` included), with one answer on every engine: case-sensitive,
   * or with `caseInsensitive` folding ASCII letters and no others.
   * @param {any} value @param {any} text @param {{caseInsensitive?: boolean}} [options] */
  contains: (value, text, options = {}) => {
    check(options, ['caseInsensitive'], 'contains options');
    return node('contains', { value, text,
      ...(options.caseInsensitive === undefined ? {} : { caseInsensitive: options.caseInsensitive }) });
  },
  /** @param {any} value */
  not: (value) => node('not', { value }),
  /** @param {any} value @param {any[]|object} values @param {boolean} [negate] */
  in: (value, values, negate = false) => node('in', { value, values, negate }),
  /** A function call; its options are checked, so none names `name` or
   * `args` over the call's own.
   * @param {string} name @param {any[]} args @param {{distinct?:boolean}} [options] */
  call: (name, args, options = {}) => {
    check(options, ['distinct'], 'call options');
    return node('call', { name, args, ...(options.distinct === undefined ? {} : { distinct: options.distinct }) });
  },
  /** @param {any} value @param {string} type */
  cast: (value, type) => node('cast', { value, type }),
  /** @param {any} value @param {'BINARY'|'NOCASE'|'RTRIM'|'C'|'POSIX'} collation */
  collate: (value, collation) => node('collate', { value, collation }),
  /** @param {{when:any,then:any}[]} branches @param {any} [otherwise] */
  case: (branches, otherwise = null) => node('case', { branches, otherwise }),
  /** @param {any} query */
  scalar: (query) => node('scalar', { query }),
  /** @param {any} query */
  exists: (query) => node('exists', { query }),
  /**
   * A member of a JSON document, read alike on every engine: `path` is
   * `'$.a.b[0]'` text or a list of member names and array positions, and
   * `as` what it reads — `'text'`, `'number'` (a double), `'integer'` (a
   * whole number within ±(2^53 − 1), as an integer), `'boolean'` (1 or 0),
   * `'json'` (the member as JSON text) or `'type'` (its JSON type:
   * `'string'`, `'number'`, `'boolean'`, `'null'`, `'object'` or `'array'`).
   * A member that is absent, or of another type than `as` reads, is NULL.
   * With `text: true` a `'number'` or `'integer'` read also takes a string
   * whose whole text is a JSON number (`"5"`, `"22.0000"`), as a provider
   * may send one; any other string is NULL, and no string raises.
   * @param {any} value @param {string | (string | number)[]} path
   * @param {'text' | 'number' | 'integer' | 'boolean' | 'json' | 'type'} [as]
   * @param {{ text?: boolean }} [options]
   */
  json: (value, path, as = 'json', options = {}) => {
    check(options, ['text'], 'JSON read options');
    return node('json', { value, path, as, ...(options.text === undefined ? {} : { text: options.text }) });
  },
  /**
   * `value` with its ASCII letters lowered and no others, alike on every
   * engine: SQLite's `lower`, and PostgreSQL's under the `C` collation.
   * Compare, order or group two folded values for what SQLite's `NOCASE`
   * does, which PostgreSQL has no collation of.
   * @param {any} value
   */
  foldCase: (value) => node('foldCase', { value }),
});

const JSON_READS = Object.freeze(['text', 'number', 'integer', 'boolean', 'json', 'type']);
/** A JSON read's path as segments: `$` then `.name`, `."name"` or `[n]`, or a
 * list of names and nonnegative positions. @param {unknown} path */
function jsonPathSegments(path) {
  /** @type {({ name: string } | { index: number })[]} */
  const segments = [];
  if (Array.isArray(path)) {
    for (const step of path) {
      if (typeof step === 'string' && step !== '') segments.push({ name: step });
      else if (Number.isSafeInteger(step) && step >= 0) segments.push({ index: step });
      else fail('a JSON path lists member names and nonnegative array positions');
    }
    return segments;
  }
  if (typeof path !== 'string' || path[0] !== '$') return fail("a JSON path is '$' text or a list of steps");
  const step = /\.([A-Za-z_][A-Za-z0-9_]*)|\."((?:[^"\\]|\\.)*)"|\[(\d+)\]/y;
  for (let at = 1; at < path.length;) {
    step.lastIndex = at;
    const match = step.exec(path);
    if (match === null) return fail(`a JSON path step at ${at} of '${path}' is not .name, ."name" or [n]`);
    if (match[3] !== undefined) segments.push({ index: Number(match[3]) });
    else segments.push({ name: match[1] ?? match[2].replace(/\\(.)/g, '$1') });
    at = step.lastIndex;
  }
  return segments;
}

/** Compile expressions once, sharing parameter ordering with nested statements.
 * Inline mode is for schema expressions, where SQLite disallows placeholders.
 * `tableName` gives the name a document's table is stored under (a store
 * namespace's prefix): such a table is written under that name with its own
 * as the alias, so a column the document qualifies by the table still names it.
 * @param {{externals?:Record<string,any>, inline?:boolean, dialect?:any, parameterOffset?:number,
 *   tableName?: (table: string) => string,
 *   conflictKeys?: (table: string, columns: string[]) => string[] | undefined}} [options] - `conflictKeys`
 *   spells the keys of the unique index a conflict target's columns name, where the index keys them
 *   otherwise than by name (`text-prefix.js`) */
export function relationalEmitter(options = {}) {
  const dialect = options.dialect ?? sqliteDialect;
  const stored = options.tableName ?? ((/** @type {string} */ table) => table);
  const strategy = dialect.relational;
  if (dialect.name !== 'sqlite' && !strategy) fail('this dialect has no qualified relational strategy');
  const q = (name) => { relationalIdentifier(name); return dialect.quoteIdentifier(name); };
  const params = [];
  // within an operand a read repeats (`sql.json` names its document once for
  // the type and again for the value), SQLite's numbered placeholder, where
  // a bare `?` would take the next parameter at each repeat; a bare `?` that
  // follows a `?N` takes N + 1, so the statement around keeps its order
  let repeated = 0;
  const parameterRef = (/** @type {number} */ at) => (repeated > 0 && dialect.name === 'sqlite' ? `?${at}` : dialect.parameterRef(at));
  const parameterOffset = options.parameterOffset ?? 0;
  if (!Number.isSafeInteger(parameterOffset) || parameterOffset < 0) fail('parameter offset must be a nonnegative safe integer');
  const literal = (value) => {
    if (!(value === null || typeof value === 'string' || typeof value === 'bigint'
      || (typeof value === 'number' && Number.isFinite(value)) || value instanceof Uint8Array
      || strategy?.booleans && typeof value === 'boolean'))
      return fail('SQL values are null, strings, finite numbers, integers or bytes');
    if (!options.inline) { params.push(value); return parameterRef(parameterOffset + params.length); }
    if (value === null) return 'NULL';
    if (typeof value === 'string') {
      if (value.includes('\0')) fail('NUL text defaults require a data operation');
      return dialect.stringLiteral(value);
    }
    if (value instanceof Uint8Array) return fail('binary schema defaults are not supported');
    if (typeof value === 'boolean') return dialect.booleanLiteral(value);
    return String(value);
  };
  // both engines take exactly one character (PostgreSQL's empty escape, which
  // turns escaping off, is an error on SQLite)
  /** A number the document writes as a value: bare, or as `sql.value`. @param {any} value */
  const numberOf = (value) => {
    const held = isJsonObject(value) && value.$sql === 'value' ? value.value : value;
    return typeof held === 'bigint' || (typeof held === 'number' && Number.isFinite(held)) ? held : undefined;
  };
  /** @param {any} value */
  const isNull = (value) => value === null || value === undefined || (isJsonObject(value) && value.$sql === 'value' && value.value === null);
  /**
   * A number value where nothing beside it gives it a type: a projected
   * column, a `CASE` whose every result is a number or NULL, an operand of
   * arithmetic over two numbers, an argument of `coalesce` or `nullif` whose
   * every argument is a number, NULL or a parameter. PostgreSQL reads a bound parameter there as
   * text, so it is cast to the number's type; anywhere else the server takes
   * the type of what it meets, as SQLite's affinity does.
   * @param {any} value @param {number} depth
   */
  const typedNumber = (value, depth) => {
    const text = expr(value, depth);
    const number = numberOf(value);
    return number === undefined || options.inline || !strategy?.numberType ? text : `CAST(${text} AS ${strategy.numberType(number)})`;
  };
  /**
   * The target table a bare column of an upsert's `DO UPDATE` names: on
   * PostgreSQL the target's own column and `excluded`'s are both in scope
   * there, so a bare name is qualified by the target, as SQLite reads it.
   * A subquery inside the assignment reads its own tables.
   * @type {string | null}
   */
  let conflictTarget = null;
  /** @param {any} spec @param {number} depth */
  const subquery = (spec, depth) => {
    const saved = conflictTarget;
    conflictTarget = null;
    try { return select(spec, depth); } finally { conflictTarget = saved; }
  };
  const likeEscape = (value) => {
    if (value.op !== 'LIKE' && value.op !== 'NOT LIKE') return fail('ESCAPE applies to LIKE and NOT LIKE only');
    if (typeof value.escape !== 'string' || [...value.escape].length !== 1 || value.escape === '\0') return fail('a LIKE escape is one character other than NUL');
    return literal(value.escape);
  };
  const expr = (value, depth = 0) => {
    if (depth > 64) return fail('SQL expression nesting exceeds 64');
    if (!isJsonObject(value) || value instanceof Uint8Array) return literal(value);
    const next = (child) => expr(child, depth + 1);
    switch (value.$sql) {
      case 'column':
        check(value, ['$sql', 'name', 'table'], 'column');
        return (value.table === undefined ? (conflictTarget === null ? '' : `${conflictTarget}.`) : `${q(value.table)}.`) + q(value.name);
      case 'value': check(value, ['$sql', 'value'], 'value'); return literal(value.value);
      case 'param':
        check(value, ['$sql', 'name'], 'parameter');
        if (options.inline || !own(options.externals ?? {}, value.name)) return fail(`missing or unavailable SQL parameter '${value.name}'`);
        return literal(options.externals[value.name]);
      case 'binary': {
        check(value, ['$sql', 'op', 'left', 'right', 'escape'], 'binary expression');
        if (!binary.has(value.op) || strategy?.refusedOperators.includes(value.op)) return fail('unsupported SQL operator');
        const arithmetic = ARITHMETIC.has(value.op) && numberOf(value.left) !== undefined && numberOf(value.right) !== undefined;
        const operand = (/** @type {any} */ side) => (arithmetic ? typedNumber(side, depth + 1) : next(side));
        return `(${operand(value.left)} ${strategy?.operators[value.op] ?? value.op} ${operand(value.right)}${
          value.escape === undefined ? '' : ` ESCAPE ${likeEscape(value)}`})`;
      }
      case 'contains': {
        check(value, ['$sql', 'value', 'text', 'caseInsensitive'], 'contains');
        if (value.caseInsensitive !== undefined && typeof value.caseInsensitive !== 'boolean') fail('contains caseInsensitive must be boolean');
        // the dialect's own substring test, the one query predicates use;
        // folded, each side is lowered under the collation in which `lower`
        // folds ASCII letters only, which SQLite's always does
        const side = (term) => next(value.caseInsensitive ? sql.foldCase(term) : term);
        return `(${dialect.strContains(side(value.value), side(value.text))})`;
      }
      case 'foldCase':
        check(value, ['$sql', 'value'], 'case fold');
        return next(sql.call('lower', [strategy?.asciiCase ? sql.collate(value.value, strategy.asciiCase) : value.value]));
      case 'not': check(value, ['$sql', 'value'], 'not'); return `(NOT ${next(value.value)})`;
      case 'in': {
        check(value, ['$sql', 'value', 'values', 'negate'], 'in');
        if (value.negate !== undefined && typeof value.negate !== 'boolean') fail('IN negate must be boolean');
        if (strategy && Array.isArray(value.values) && value.values.length === 0) return dialect.booleanLiteral(value.negate === true);
        const left = next(value.value);
        const right = Array.isArray(value.values) ? value.values.map(next).join(', ') : subquery(value.values, depth + 1);
        return `(${left} ${value.negate ? 'NOT IN' : 'IN'} (${right}))`;
      }
      case 'call': {
        check(value, ['$sql', 'name', 'args', 'distinct'], 'function');
        if (!(strategy?.functions ?? functions).has(value.name) || !Array.isArray(value.args)) return fail('unsupported SQL function');
        if (value.distinct !== undefined && typeof value.distinct !== 'boolean') fail('DISTINCT must be boolean');
        if (value.distinct && value.args.length !== 1) fail('DISTINCT functions require one argument');
        if (!value.args.length && value.name !== 'count') fail('SQL function requires arguments');
        if (value.name === 'json_type' && value.args.length > 2) fail('json_type requires one or two arguments');
        // `coalesce` and `nullif` answer their arguments' common type: where
        // each is a number, NULL or a parameter, nothing gives one a type, so
        // the numbers are typed as a CASE of numbers types them, and the
        // server types the parameters beside them by those
        const typed = (value.name === 'coalesce' || value.name === 'nullif')
          && value.args.some((arg) => numberOf(arg) !== undefined)
          && value.args.every((arg) => numberOf(arg) !== undefined || isNull(arg) || (isJsonObject(arg) && arg.$sql === 'param'));
        const argument = (/** @type {any} */ arg) => (typed && numberOf(arg) !== undefined ? typedNumber(arg, depth + 1) : next(arg));
        return `${strategy?.functionName(value.name) ?? value.name.toUpperCase()}(${value.distinct ? 'DISTINCT ' : ''}${value.args.length ? value.args.map(argument).join(', ') : '*'})`;
      }
      case 'cast':
        check(value, ['$sql', 'value', 'type'], 'cast');
        if (!(strategy?.types ?? types).has(value.type)) return fail(`unsupported ${dialect.name} cast type`);
        return `CAST(${next(value.value)} AS ${value.type})`;
      case 'collate':
        check(value, ['$sql', 'value', 'collation'], 'collation');
        if (!(strategy?.collations ?? collations).has(value.collation)) return fail(`unsupported ${dialect.name} collation`);
        return `(${next(value.value)} COLLATE ${strategy ? q(value.collation) : value.collation})`;
      case 'case': {
        check(value, ['$sql', 'branches', 'otherwise'], 'case');
        if (!Array.isArray(value.branches) || !value.branches.length) return fail('CASE requires branches');
        const results = [...value.branches.map((/** @type {any} */ b) => b?.then), value.otherwise];
        const numbers = results.some((result) => numberOf(result) !== undefined)
          && results.every((result) => numberOf(result) !== undefined || isNull(result));
        const result = (/** @type {any} */ term) => (numbers ? typedNumber(term ?? null, depth + 1) : next(term ?? null));
        return `(CASE ${value.branches.map((b) => {
          check(b, ['when', 'then'], 'case branch');
          return `WHEN ${next(b.when)} THEN ${result(b.then)}`;
        }).join(' ')} ELSE ${result(value.otherwise)} END)`;
      }
      case 'json': {
        check(value, ['$sql', 'value', 'path', 'as', 'text'], 'JSON read');
        const as = value.as ?? 'json';
        if (!JSON_READS.includes(as)) return fail(`a JSON read reads as ${JSON_READS.join(', ')}`);
        if (value.text !== undefined && typeof value.text !== 'boolean') return fail('a JSON read\'s text must be boolean');
        if (value.text !== undefined && as !== 'number' && as !== 'integer')
          return fail(`a JSON read takes a number from text as 'number' or 'integer', not as '${as}'`);
        const segments = jsonPathSegments(value.path);
        const pathText = dialect.jsonPathText(segments);
        if (pathText === null) return fail(`the JSON path cannot be spelled on ${dialect.name}`);
        repeated++;
        let operand;
        try { operand = next(value.value); }
        finally { repeated--; }
        return (strategy ?? sqliteRelationalVocabulary).jsonRead(operand, dialect.stringLiteral(pathText), as,
          (/** @type {string} */ documentSql) => dialect.queryGuard(documentSql, segments), value.text === true);
      }
      case 'scalar': case 'exists':
        check(value, ['$sql', 'query'], 'subquery');
        return `${value.$sql === 'exists' ? 'EXISTS ' : ''}(${subquery(value.query, depth + 1)})`;
      default: return fail('SQL expressions require a supported $sql node');
    }
  };
  const order = (term, depth) => {
    check(term, ['by', 'direction', 'nulls'], 'order');
    if (term.direction !== undefined && !['asc', 'desc'].includes(term.direction)) fail('order direction is asc or desc');
    if (term.nulls !== undefined && !['first', 'last'].includes(term.nulls)) fail('null order is first or last');
    return expr(term.by, depth) + (term.direction ? ` ${term.direction.toUpperCase()}` : '')
      + (term.nulls ? ` NULLS ${term.nulls.toUpperCase()}` : '');
  };
  /** A table under the name it is stored by, aliased by `as` or else by its own name where they differ. @param {string} table @param {string} [as] */
  const tableRef = (table, as = undefined) => {
    q(table);
    const name = stored(table);
    return q(name) + (as !== undefined ? ` AS ${q(as)}` : name !== table ? ` AS ${q(table)}` : '');
  };
  const source = (s, depth) => {
    if (typeof s === 'string') return tableRef(s);
    check(s, ['table', 'query', 'as'], 'source');
    if (own(s, 'table') === own(s, 'query')) return fail('a source names one table or subquery');
    return own(s, 'table') ? tableRef(s.table, s.as) : `(${select(s.query, depth + 1)})` + (s.as === undefined ? '' : ` AS ${q(s.as)}`);
  };
  /** @param {any} columns @param {number} depth @param {boolean} [assigned] - the columns an insert assigns
   * to its target's, which types each as `VALUES` does: no number is cast there */
  const projection = (columns, depth, assigned = false) => {
    if (columns === undefined || columns === '*') return '*';
    if (!isJsonObject(columns) || !Object.keys(columns).length) return fail('columns must be a nonempty projection or *');
    return Object.entries(columns).map(([name, value]) => `${assigned ? expr(value, depth) : typedNumber(value, depth)} AS ${q(name)}`).join(', ');
  };
  const window = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 0) fail(`${name} must be a nonnegative safe integer`);
    return value;
  };
  /** @param {any} spec @param {number} [depth] @param {boolean} [assigned] - an insert's source: its columns are assigned */
  const select = (spec, depth = 0, assigned = false) => {
    if (depth > 64) return fail('SQL query nesting exceeds 64');
    check(spec, ['from', 'columns', 'where', 'joins', 'groupBy', 'having', 'orderBy', 'limit', 'offset', 'distinct', 'union', 'all'], 'select');
    let out;
    if (spec.union !== undefined) {
      if (!Array.isArray(spec.union) || spec.union.length < 2) return fail('UNION requires at least two queries');
      if (Object.keys(spec).some((key) => !['union', 'all', 'orderBy', 'limit', 'offset'].includes(key))) fail('UNION cannot also declare a selection');
      if (spec.all !== undefined && typeof spec.all !== 'boolean') fail('UNION all must be boolean');
      out = spec.union.map((part) => `SELECT * FROM (${select(part, depth + 1)})`).join(spec.all ? ' UNION ALL ' : ' UNION ');
    }
    else {
      if (spec.all !== undefined) fail('all requires UNION');
      if (spec.distinct !== undefined && typeof spec.distinct !== 'boolean') fail('distinct must be boolean');
      out = `SELECT ${spec.distinct ? 'DISTINCT ' : ''}${projection(spec.columns, depth, assigned)}`;
      if (spec.from !== undefined) out += ` FROM ${source(spec.from, depth)}`;
      if (spec.joins !== undefined) {
        if (spec.from === undefined || !Array.isArray(spec.joins)) fail('joins require a FROM source and a list');
        for (const join of spec.joins) {
          check(join, ['source', 'type', 'on'], 'join');
          const type = join.type ?? 'inner';
          if (!['inner', 'left', 'cross'].includes(type)) fail('unsupported join type');
          if (type === 'cross' ? own(join, 'on') : !own(join, 'on')) fail('inner/left joins require ON; cross joins have no ON');
          out += ` ${type.toUpperCase()} JOIN ${source(join.source, depth)}`;
          if (type !== 'cross') out += ` ON ${expr(join.on, depth)}`;
        }
      }
      if (own(spec, 'where')) out += ` WHERE ${expr(spec.where, depth)}`;
      if (spec.groupBy !== undefined) {
        if (!Array.isArray(spec.groupBy) || !spec.groupBy.length) fail('groupBy must be nonempty');
        out += ` GROUP BY ${spec.groupBy.map((v) => expr(v, depth)).join(', ')}`;
      }
      if (own(spec, 'having')) out += ` HAVING ${expr(spec.having, depth)}`;
    }
    if (spec.orderBy !== undefined) {
      if (!Array.isArray(spec.orderBy) || !spec.orderBy.length) fail('orderBy must be nonempty');
      out += ` ORDER BY ${spec.orderBy.map((term) => order(term, depth)).join(', ')}`;
    }
    if (spec.limit !== undefined) out += ` LIMIT ${window(spec.limit, 'limit')}`;
    if (spec.offset !== undefined) out += `${spec.limit === undefined && !strategy ? ' LIMIT -1' : ''} OFFSET ${window(spec.offset, 'offset')}`;
    return out;
  };
  const mutation = (spec) => {
    check(spec, ['op', 'table', 'set', 'where', 'values', 'source', 'columns', 'conflict', 'ignore', 'returning', 'reporting'], 'mutation');
    const table = tableRef(spec.table);
    let out;
    if (spec.op === 'update' || spec.op === 'delete') {
      if (!own(spec, 'where')) fail('update/delete require an explicit where (use 1 for all rows)');
      for (const key of ['values', 'source', 'columns', 'conflict', 'ignore']) if (own(spec, key)) fail(`${key} requires insert`);
      if (spec.op === 'delete' && (own(spec, 'set') || own(spec, 'reporting'))) fail('delete has no assignments or reporting policy');
      if (spec.reporting !== undefined && !['matched', 'changed'].includes(spec.reporting)) fail('reporting is matched or changed');
      if (spec.op === 'update') {
        if (!isJsonObject(spec.set) || !Object.keys(spec.set).length) fail('update requires assignments');
        out = `UPDATE ${table} SET ${Object.entries(spec.set).map(([name, v]) => `${q(name)} = ${expr(v)}`).join(', ')}`;
      }
      else out = `DELETE FROM ${table}`;
      out += ` WHERE ${expr(spec.where)}`;
      if (spec.reporting === 'changed') out += ` AND (${Object.entries(spec.set).map(([name, v]) =>
        `${q(name)} ${strategy?.distinct ?? 'COLLATE BINARY IS NOT'} ${expr(v)}`).join(' OR ')})`;
    }
    else if (spec.op === 'insert') {
      for (const key of ['set', 'where', 'reporting']) if (own(spec, key)) fail(`${key} is not an insert member`);
      if (spec.ignore !== undefined && typeof spec.ignore !== 'boolean') fail('ignore must be boolean');
      if (own(spec, 'values') === own(spec, 'source')) fail('insert requires values or a source query');
      let names;
      let input;
      if (own(spec, 'source')) {
        names = spec.columns;
        if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length) fail('insert-select requires distinct target columns');
        // SQLite reads a bare SELECT before ON CONFLICT as a join, so its source is wrapped; PostgreSQL types a
        // parameter or a literal of the insert's own select list by the target column it is assigned to,
        // as it types VALUES, where a subquery's would be text: there the source stands bare
        input = strategy ? select(spec.source, 0, true) : `SELECT * FROM (${select(spec.source)}) WHERE ${dialect.booleanLiteral(true)}`;
      }
      else {
        if (own(spec, 'columns')) fail('literal inserts take column names from values');
        if (!isJsonObject(spec.values)) fail('insert values must be an object');
        names = Object.keys(spec.values);
        input = names.length ? `VALUES (${names.map((name) => expr(spec.values[name])).join(', ')})` : 'DEFAULT VALUES';
      }
      if (strategy && spec.ignore && spec.conflict !== undefined) fail('native ignore and explicit conflict policies cannot be combined');
      out = `INSERT${spec.ignore && !strategy ? ' OR IGNORE' : ''} INTO ${table}`
        + (names.length ? ` (${names.map(q).join(', ')})` : '') + ` ${input}`;
      if (strategy && spec.ignore) out += ' ON CONFLICT DO NOTHING';
      if (spec.conflict !== undefined) {
        if (!names.length) fail('DEFAULT VALUES cannot carry an upsert clause');
        const conflict = spec.conflict;
        check(conflict, ['target', 'where', 'action', 'set', 'updateWhere'], 'conflict');
        if (!['nothing', 'update'].includes(conflict.action)) fail('conflict action is nothing or update');
        out += ' ON CONFLICT';
        if (conflict.target !== undefined) {
          if (!Array.isArray(conflict.target) || !conflict.target.length) fail('conflict target must be nonempty');
          // Conflict predicates and index expressions must be literal
          // schema expressions, otherwise SQLite cannot match the index.
          const schema = relationalEmitter({ inline: true, dialect });
          const keyed = conflict.target.every((term) => typeof term === 'string') ? options.conflictKeys?.(stored(spec.table), conflict.target) : undefined;
          out += keyed !== undefined ? ` (${keyed.join(', ')})` : ` (${conflict.target.map((term) => typeof term === 'string' ? q(term) : schema.expr(term)).join(', ')})`;
          if (own(conflict, 'where')) out += ` WHERE ${schema.expr(conflict.where)}`;
        }
        else if (own(conflict, 'where')) fail('a conflict predicate requires a target');
        if (conflict.action === 'nothing') {
          if (own(conflict, 'set') || own(conflict, 'updateWhere')) fail('DO NOTHING has no update assignments');
          out += ' DO NOTHING';
        }
        else {
          if (!isJsonObject(conflict.set) || !Object.keys(conflict.set).length) fail('conflict update requires assignments');
          conflictTarget = strategy ? q(spec.table) : null;
          try {
            out += ` DO UPDATE SET ${Object.entries(conflict.set).map(([name, v]) => `${q(name)} = ${expr(v)}`).join(', ')}`;
            if (own(conflict, 'updateWhere')) out += ` WHERE ${expr(conflict.updateWhere)}`;
          } finally { conflictTarget = null; }
        }
      }
    }
    else return fail('mutation op is insert, update or delete');
    if (spec.returning !== undefined) out += ` RETURNING ${projection(spec.returning, 0)}`;
    return out;
  };
  return { expr, select, mutation, order, params };
}

/** Produce reviewable, bound native SQL; the default dialect remains SQLite.
 * The signal belongs to execution; planning is synchronous and does not poll it.
 * @param {any} document @param {{externals?:Record<string,any>,dialect?:any,signal?:AbortSignal}} [options]
 * @returns {RelationalPlan} */
export function planRelational(document, options) {
  readOptions(options, ['externals', 'dialect', 'signal'], 'planRelational()');
  readControls(options, 'planRelational()');
  return planDocument(document, options);
}

/** @param {any} document @param {{ externals?: any, dialect?: any, tableName?: (table: string) => string,
 *   conflictKeys?: (table: string, columns: string[]) => string[] | undefined }} [options] */
function planDocument(document, options) {
  const emitter = relationalEmitter({ externals: options?.externals, dialect: options?.dialect, tableName: options?.tableName,
    conflictKeys: options?.conflictKeys });
  const writing = isJsonObject(document) && own(document, 'op');
  return { sql: writing ? emitter.mutation(document) : emitter.select(document),
    params: emitter.params, access: writing ? 'write' : 'read' };
}

/**
 * Where each relational operation runs, and the rules around its writes.
 * The engine owns planning, emission, execution, the result shape and the
 * classification of every driver failure; a policy owns only admission —
 * the connection's own for {@link relational}, the Store's root,
 * synchronous and transaction policies for the Store-bound engines.
 * @typedef {object} RelationalPolicy
 * @property {any} dialect - what documents are planned for
 * @property {any} connection - whose capabilities classify a cursor (`rowClassOf`)
 * @property {() => void} available - throws when the engine may not run
 * @property {(run: (scope: any) => any, signal?: AbortSignal) => any} read -
 *   runs a read where it is admitted; `run` prepares on the scope it is given
 * @property {(spec: any) => any} cursor - builds and admits a cursor; the
 *   spec's `open(scope)` prepares on the scope it is given
 * @property {(run: (scope: any) => any, signal?: AbortSignal) => any} write -
 *   runs a write inside a transaction (its own, or a savepoint of the one open)
 * @property {(table: string) => string} [tableName] - the name a document's
 *   table is stored under (a store namespace's prefix); its own by default
 * @property {(table: string, columns: string[]) => string[] | undefined} [conflictKeys] -
 *   the keys of the unique index a conflict target's columns name on a stored
 *   table, where the index keys them otherwise than by name
 * @property {(table: string) => void} [beforeWrite] - the write rules,
 *   checked inside the write's transaction before its statement
 * @property {(table: string) => void} [afterWrite] - bookkeeping once the
 *   statement ran (tracked entities it may have changed)
 * @property {boolean} [lift] - answer `all`/`get`/`execute` refusals as
 *   rejections, as every asynchronous Store member does
 * @property {boolean} [readsYieldEvery] - the Store's root: `iterate` reads
 *   `yieldEvery` and hands it to `cursor` on the spec (MODEL-FORMAT §5.1);
 *   every other policy refuses it (`JD0013`)
 * @property {(scope: any, sql: string, metadata?: any) => any} [prepare] -
 *   how a reusable statement is prepared: the Store shares one bounded cache
 *   across its engines; by default every call prepares its own
 */

/** A driver failure met by a relational operation, classified — never raw. */
const classified = (error) => wrapDriverError(error, { docPath: '/relational' });

/**
 * A write refused by a unique or primary-key constraint, with `unique:
 * true`, the table the document named as `table` and the constraint's
 * columns as `columns`, read from the driver's report: SQLite's `UNIQUE
 * constraint failed: t.a, t.b` (result codes 2067, 1555), PostgreSQL's
 * `Key (a, b)=(…)` (`23505`). A table stored under another name (a store
 * namespace's) is still named as the document named it, so a caller matches
 * these members, never the engine's text. Its code and class are the
 * classifier's (`JD2005`, `constraint`).
 * @param {any} error @param {string} table @param {string} stored
 */
function namedUnique(error, table, stored) {
  const violation = uniqueViolationOf(error?.cause);
  if (violation === null || typeof table !== 'string') return error;
  error.unique = true;
  error.table = table;
  // SQLite names each member by the table it stores, which a namespace prefixes
  error.columns = violation.engine === 'sqlite'
    ? violation.columns.map((member) => member.startsWith(`${stored}.`) ? member.slice(stored.length + 1) : member)
    : violation.columns;
  return error;
}

/** What a relational call reads from its options: a closed set (`JD0013`). */
const CALL_OPTIONS = Object.freeze(['externals', 'signal']);
/** What `iterate` reads: a call's, and the `yieldEvery` the Store's root
 * paces its cursor by — refused by every other policy, by name. */
const CURSOR_OPTIONS = Object.freeze([...CALL_OPTIONS, 'yieldEvery']);

/**
 * The one relational engine: every relational surface — a bare
 * connection's and the Store's — is this engine over an admission policy.
 * @param {RelationalPolicy} policy
 */
export function relationalEngine(policy) {
  const { dialect } = policy;
  const planFor = (document, options, members = CALL_OPTIONS) => {
    readOptions(options, members, 'relational');
    readControls(options, 'relational');
    return planDocument(document, { externals: options?.externals, dialect, tableName: policy.tableName, conflictKeys: policy.conflictKeys });
  };
  const readPlan = (document, options, members = CALL_OPTIONS) => {
    policy.available();
    const plan = planFor(document, options, members);
    if (plan.access !== 'read') fail('a read method requires a select document');
    return plan;
  };
  const prepare = policy.prepare ?? ((scope, sql, metadata) => scope.prepare(sql, metadata));
  const answer = policy.lift === true
    ? (fn) => { try { return Promise.resolve(fn()); } catch (error) { return Promise.reject(error); } }
    : (fn) => fn();
  /**
   * Whether a table keeps rowids — an ordinary or virtual table (FTS5, an
   * R*Tree) not declared WITHOUT ROWID. SQLite's last insert rowid belongs
   * to the CONNECTION, so after an insert into a table without rowids it is
   * some other row's. Read from the catalog on every reported insert: a
   * table dropped and created again may have changed its mind.
   */
  const keepsRowids = (scope, table) =>
    chain(prepare(scope, dialect.introspect.tableKind()), (statement) =>
      chain(statement.all([table]), (rows) => {
        const row = rows.find((r) => r.schema === 'temp') ?? rows.find((r) => r.schema === 'main') ?? rows[0];
        return row !== undefined && (row.type === 'table' || row.type === 'virtual') && Number(row.wr) === 0;
      }));
  const selected = (method, document, options) => {
    const plan = readPlan(document, options);
    return policy.read((scope) => attempt(() =>
      chain(prepare(scope, plan.sql, { readOnly: true }), (statement) => statement[method](plan.params)), classified),
    options?.signal);
  };
  return Object.freeze({
    plan: (document, options = undefined) => planFor(document, options),
    all: (document, options = undefined) => answer(() => selected('all', document, options)),
    get: (document, options = undefined) => answer(() => selected('get', document, options)),
    iterate(document, options = undefined) {
      const plan = readPlan(document, options, CURSOR_OPTIONS);
      if (policy.readsYieldEvery === true) readYieldEvery(options, 'relational');
      else refuseYieldEvery(options, 'relational');
      return policy.cursor({ ...rowClassOf(policy.connection), signal: options?.signal, yieldEvery: options?.yieldEvery,
        wrap: classified,
        open: (scope) => chain(scope.prepare(plan.sql, { readOnly: true, ephemeral: true }), (statement) => statement.iterate(plan.params)),
        items: (row) => [row],
      });
    },
    execute: (document, options = undefined) => answer(() => {
      policy.available();
      const plan = planFor(document, options);
      if (plan.access !== 'write') fail('execute requires a mutation document');
      const { table } = document;
      // only an insert that inserted has a rowid of its own, and an upsert
      // cannot say whether it inserted or updated (`returning` names its row)
      const insertion = document.op === 'insert' && document.conflict?.action !== 'update' && dialect.name === 'sqlite';
      return policy.write((scope) => attempt(() => {
        policy.beforeWrite?.(table);
        return chain(prepare(scope, plan.sql), (statement) => (document.returning !== undefined
          ? chain(statement.all(plan.params), (rows) => { policy.afterWrite?.(table); return { affected: rows.length, rows }; })
          : chain(statement.run(plan.params), (result) => {
            policy.afterWrite?.(table);
            const affected = Number(result.changes);
            if (!insertion || affected === 0 || result.lastInsertRowid === undefined) return { affected };
            return chain(keepsRowids(scope, policy.tableName?.(table) ?? table), (rowid) => (rowid ? { affected, lastInsertRowid: result.lastInsertRowid } : { affected }));
          })));
      }, (error) => namedUnique(classified(error), table, policy.tableName?.(table) ?? table)), options?.signal);
    }),
  });
}

/** Native operations without a model store. The caller owns the connection;
 * dispose drains this engine's cursors. Async operations share its admission.
 * @param {any} connection */
export function relational(connection) {
  if (connection.dialect.name !== 'sqlite' && !connection.dialect.relational) fail('this connection has no qualified relational strategy');
  if (connection.dialect.name === 'sqlite' && !connection.synchronous) fail('relational operations require a synchronous SQLite connection');
  let disposed = false;
  const owners = new Set();
  const available = () => {
    if (disposed) throw new DbRuntimeError('JD2063', 'the relational engine is disposed');
  };
  // a synchronous connection answers values, so it cannot wait for another
  // caller's open transaction: that is contention, refused as the Store refuses it
  const unqueued = (what) => {
    if (connection.synchronous && connection.mustQueue) {
      throw new DbCompileError('JD0012', `another caller's transaction owns this connection and ${what} `
        + 'answers values, so it cannot wait for the commit; run it inside that transaction');
    }
  };
  const admit = (fn, what, signal) => (connection.exclusively ? connection.exclusively(fn, what, signal) : fn(connection));
  // a synchronous engine answers values: an aborted signal is a throw, never
  // a rejected promise nothing awaits
  const unaborted = (signal) => {
    if (connection.synchronous && signal?.aborted === true) throw abortReason(signal);
  };
  const engine = relationalEngine({
    dialect: connection.dialect,
    connection,
    available,
    read: (run, signal) => { unqueued('a synchronous read'); unaborted(signal); return admit(run, 'relational read', signal); },
    cursor: (spec) => {
      if (connection.synchronous) {
        return createSyncCursor({ ...spec, open: () => { available(); unqueued('synchronous iteration'); return spec.open(connection); } });
      }
      const cursor = createCursor({ ...spec, open: () => { available(); return spec.open(connection); } });
      return admitCursor(cursor, (fn, what, signal) => admit(() => fn(), what, signal), spec.signal,
        'relational cursor', { owners, max: connection.capabilities.postgres.maxCursors,
          holdMs: connection.capabilities.postgres.cursorLifetimeMs });
    },
    write: (run, signal) => { unqueued('a synchronous mutation'); unaborted(signal); return connection.transaction(run, signal); },
  });
  return Object.freeze({
    ...engine,
    dispose() { disposed = true; return connection.synchronous ? undefined : Promise.all([...owners].map((cursor) => cursor.return())).then(() => undefined); },
  });
}
