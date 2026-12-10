//@ts-check
/**
 * @file The schema-object names of SQL text the engine renders, moved
 * between a store namespace's logical names and its physical ones. A
 * migration document keeps the logical text its planner rendered (its
 * checksum never names a namespace); a run in a namespace executes the same
 * text with every table, index, trigger and view it names behind the
 * namespace's prefix, and a namespace's introspection reads its catalog text
 * back under the logical names. The rendered text quotes every name, so a
 * name is a quoted identifier in a position that names a schema object:
 * after `TABLE`, `INDEX`, `TRIGGER`, `VIEW`, `INTO`, `FROM`, `JOIN`,
 * `UPDATE`, `REFERENCES`, `IF [NOT] EXISTS` and `RENAME TO`, and after `ON`
 * where an index or a trigger names its table (no comparison or qualifier
 * follows). A column, an alias, a string, a qualified column and a common
 * table expression's name (`WITH RECURSIVE "n"(…) … FROM "n"`) are never one.
 */
import { sqlTokens, quotedSqlToken } from './dialects/check-read.js';
import { boundedName, isEngineTable, logicalName, physicalName, namespaceOfName, NUMBER_TEXT_FUNCTION } from './engine-metadata.js';
import { DbCompileError } from './errors.js';

/** The words after which a quoted identifier names a schema object. */
const NAMING = new Set(['TABLE', 'INDEX', 'TRIGGER', 'VIEW', 'INTO', 'FROM', 'JOIN', 'UPDATE', 'REFERENCES', 'FUNCTION']);

/** @param {any} token @param {string} word */
const isWord = (token, word) => token?.kind === 'word' && token.value.toUpperCase() === word;

/** The calls whose arguments a `FROM` separates, naming no relation: `EXTRACT(field FROM v)`,
 * `SUBSTRING(v FROM n)`, `TRIM(BOTH c FROM v)`, `OVERLAY(v PLACING s FROM n)`. */
const FROM_CALLS = new Set(['EXTRACT', 'SUBSTRING', 'TRIM', 'OVERLAY']);

/**
 * Whether the `FROM` at `at` opens a list of the relations rows are read
 * from: not the `FROM` of a comparison (`IS [NOT] DISTINCT FROM`), nor one
 * between the arguments of a call that takes it ({@link FROM_CALLS}).
 * @param {{ kind: string, value: string }[]} tokens @param {number} at
 * @returns {boolean}
 */
function readsRelations(tokens, at) {
  if (isWord(tokens[at - 1], 'DISTINCT')) return false;
  for (let k = at - 1, depth = 0; k >= 0; k--) {
    const token = tokens[k];
    if (token.kind !== 'symbol') continue;
    if (token.value === ')') depth++;
    else if (token.value === '(' && depth > 0) depth--;
    else if (token.value === '(') {
      const callee = tokens[k - 1];
      return !(callee?.kind === 'word' && FROM_CALLS.has(callee.value.toUpperCase()));
    }
  }
  return true;
}

/**
 * Whether the identifier at `i` names a schema object.
 * @param {{ kind: string, value: string }[]} tokens @param {number} i
 * @returns {boolean}
 */
function namesObject(tokens, i) {
  const before = tokens[i - 1], after = tokens[i + 1];
  // a qualifier (`"t"."c"`) is an alias or a table spelled with its column: never renamed
  if (after?.kind === 'symbol' && after.value === '.') return false;
  // a schema-qualified name (`"s"."t"`, as PostgreSQL's rule programs spell theirs) stands where its schema does
  if (before?.kind === 'symbol' && before.value === '.' && tokens[i - 2]?.kind === 'identifier') return namingAt(tokens, i - 2, after);
  return namingAt(tokens, i, after);
}

/**
 * Whether the name at `i` (followed by `after`) stands where a schema object is named.
 * @param {{ kind: string, value: string }[]} tokens @param {number} i @param {{ kind: string, value: string } | undefined} after
 * @returns {boolean}
 */
function namingAt(tokens, i, after) {
  const before = tokens[i - 1];
  if (before?.kind !== 'word') return false;
  const word = before.value.toUpperCase();
  // `RETURNS trigger` is a function's return type
  if (word === 'TRIGGER' && isWord(tokens[i - 2], 'RETURNS')) return false;
  if (word === 'FROM') return readsRelations(tokens, i - 1);
  if (NAMING.has(word)) return true;
  if (word === 'EXISTS') return isWord(tokens[i - 2], 'IF') || isWord(tokens[i - 2], 'NOT');
  if (word === 'TO') return isWord(tokens[i - 2], 'RENAME');
  // an index's or a trigger's table, never a join condition's column
  if (word === 'ON') return after === undefined || after.kind === 'word' || (after.kind === 'symbol' && after.value === '(');
  return false;
}

/** The functions whose first argument names a relation as text, as PostgreSQL's `regclass` input reads it. */
const RELATION_TEXT = new Set(['PG_GET_SERIAL_SEQUENCE', 'TO_REGCLASS']);

/**
 * Whether the string at `i` names a relation as text: the first argument of
 * a function that reads one ({@link RELATION_TEXT}), or a `::regclass` cast.
 * @param {{ kind: string, value: string }[]} tokens @param {number} i
 * @returns {boolean}
 */
function namesRelationText(tokens, i) {
  const before = tokens[i - 1], after = tokens[i + 1], callee = tokens[i - 2];
  if (after?.kind === 'symbol' && after.value === '::') {
    // `::regclass`, or `::pg_catalog.regclass`
    const type = isWord(tokens[i + 2], 'PG_CATALOG') && tokens[i + 3]?.kind === 'symbol' && tokens[i + 3].value === '.' ? tokens[i + 4] : tokens[i + 2];
    if (isWord(type, 'REGCLASS')) return true;
  }
  return before?.kind === 'symbol' && before.value === '(' && callee?.kind === 'word'
    && RELATION_TEXT.has(callee.value.toUpperCase());
}

/** The name a relation text spells as one double-quoted identifier, or `null`. @param {string} text */
function quotedRelation(text) {
  const match = /^"((?:[^"]|"")+)"$/.exec(text);
  return match === null ? null : /** @type {string} */ (match[1]).replaceAll('""', '"');
}

/**
 * The names the text's common table expressions take: an identifier after
 * `WITH` or `WITH RECURSIVE`, and one after a comma that `AS (` follows.
 * @param {{ kind: string, value: string }[]} tokens @returns {Set<string>}
 */
function commonTableNames(tokens) {
  const names = new Set();
  tokens.forEach((token, i) => {
    if (token.kind !== 'identifier') return;
    const before = tokens[i - 1];
    if (isWord(before, 'WITH') || isWord(before, 'RECURSIVE')
      || (before?.kind === 'symbol' && before.value === ',' && isWord(tokens[i + 1], 'AS')
        && tokens[i + 2]?.kind === 'symbol' && tokens[i + 2].value === '('))
      names.add(token.value);
  });
  return names;
}

/**
 * `sql` with each schema-object name `rename` gives another name spelled
 * with that name (double-quoted); text it cannot read is returned as it is.
 * @param {string} sql @param {(name: string) => string} rename @returns {string}
 */
export function renameObjects(sql, rename) {
  const tokens = sqlTokens(sql);
  const local = commonTableNames(tokens);
  let out = '', from = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = /** @type {{ kind: string, value: string, at: number }} */ (tokens[i]);
    if (token.kind === 'string' && namesRelationText(tokens, i)) {
      // a relation named as text (`'"t"'::regclass`): the identifier inside the string
      const name = quotedRelation(token.value);
      if (name === null || local.has(name)) continue;
      const renamed = rename(name);
      const quoted = quotedSqlToken(sql, token.at);
      if (renamed === name || quoted === null) continue;
      out += `${sql.slice(from, token.at)}'${`"${renamed.replaceAll('"', '""')}"`.replaceAll("'", "''")}'`;
      from = quoted.end;
      continue;
    }
    if (token.kind !== 'identifier' || local.has(token.value) || !namesObject(tokens, i)) continue;
    const renamed = rename(token.value);
    if (renamed === token.value) continue;
    const quoted = quotedSqlToken(sql, token.at);
    if (quoted === null) continue;
    out += `${sql.slice(from, token.at)}"${renamed.replaceAll('"', '""')}"`;
    from = quoted.end;
  }
  return from === 0 ? sql : out + sql.slice(from);
}

/** The words after which a schema object's name is a table's: the rest name an index, a trigger, a view or a function. */
const TABLE_WORDS = new Set(['TABLE', 'REFERENCES', 'INTO', 'FROM', 'JOIN', 'UPDATE', 'ON', 'TO']);

/**
 * The names `sql` gives schema objects, as {@link renameObjects} reads them,
 * each with whether it stands where a table is named (after `TABLE`,
 * `REFERENCES`, `INTO`, `FROM`, `JOIN`, `UPDATE`, an index's or trigger's
 * `ON`, or `RENAME TO`) and a relation named as text among them; `null` for
 * text the scanner cannot read.
 * @param {string} sql @returns {{ name: string, table: boolean }[] | null}
 */
export function namedObjects(sql) {
  const tokens = sqlTokens(sql);
  if (tokens.length === 0 && sql.trim() !== '') return null;
  const local = commonTableNames(tokens);
  /** @type {{ name: string, table: boolean }[]} */
  const names = [];
  tokens.forEach((token, i) => {
    if (token.kind === 'string' && namesRelationText(tokens, i)) {
      const name = quotedRelation(token.value);
      if (name !== null && !local.has(name)) names.push({ name, table: true });
      return;
    }
    if (token.kind !== 'identifier' || local.has(token.value) || !namesObject(tokens, i)) return;
    // the word that names it: before a schema qualifier, and before `IF [NOT] EXISTS`
    let at = tokens[i - 1]?.kind === 'symbol' && tokens[i - 1].value === '.' ? i - 3 : i - 1;
    while (at > 0 && ['IF', 'NOT', 'EXISTS'].some((word) => isWord(tokens[at], word))) at--;
    const word = tokens[at]?.kind === 'word' ? tokens[at].value.toUpperCase() : '';
    names.push({ name: token.value, table: TABLE_WORDS.has(word) });
  });
  return names;
}

/** A name as SQLite compares it: ASCII letters case folded. @param {string} name */
const folded = (name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * Whether every spelling of `name` in `sql` (ASCII case folded, as SQLite
 * compares names) is a quoted identifier where a schema object is named,
 * so {@link renameObjects} renames each one: a bare word, a qualifier or a
 * column of that name is not, and neither is text the scanner cannot read.
 * @param {string} sql @param {string} name @returns {boolean}
 */
export function namesOnlyAsObject(sql, name) {
  const tokens = sqlTokens(sql);
  if (tokens.length === 0 && sql.trim() !== '') return false;
  const wanted = folded(name), local = commonTableNames(tokens);
  return tokens.every((token, i) => {
    if ((token.kind !== 'identifier' && token.kind !== 'word') || folded(token.value) !== wanted) return true;
    return token.kind === 'identifier' && !local.has(token.value) && namesObject(tokens, i);
  });
}

/**
 * The text a namespace executes for planner-rendered `sql`: every object it
 * names behind the namespace's prefix (the engine's own tables keep theirs, as
 * does the function a retype into text calls, `NUMBER_TEXT_FUNCTION`).
 * The default namespace's text is its own. `rename` names an object of its
 * own (a PostgreSQL rule program), `undefined` for the prefix. A prefixed
 * name longer than the engine keeps (`limit`, in bytes) is clipped beside a
 * hash of it whole (`boundedName`), as the store names such an index.
 * @param {string | undefined} namespace @param {string} sql
 * @param {(name: string) => string | undefined} [rename] @param {number} [limit]
 * @returns {string}
 */
export function physicalSql(namespace, sql, rename = undefined, limit = Infinity) {
  if (namespace === undefined) return sql;
  refuseUnmappedNames(namespace, sql);
  return renameObjects(sql, (name) => rename?.(name)
    ?? (isEngineTable(name) || name === NUMBER_TEXT_FUNCTION ? name : boundedName(physicalName(namespace, name), limit)));
}

/** The words a naming position may hold that name no schema object: clauses that follow one of the
 * naming words (`TABLE IF NOT EXISTS`, `UPDATE OF`, `ON CONFLICT`, `ON DELETE CASCADE`, …) and
 * SQLite's own catalog tables. */
const NOT_NAMES = new Set(['IF', 'NOT', 'EXISTS', 'OF', 'OR', 'ON', 'CONFLICT', 'DELETE', 'UPDATE', 'INSERT',
  'CASCADE', 'SET', 'RESTRICT', 'NO', 'ACTION', 'DEFAULT', 'VALUES', 'SELECT', 'TEMP', 'TEMPORARY', 'DO', 'NOTHING',
  'WHERE', 'NEW', 'OLD', 'SQLITE_MASTER', 'SQLITE_SCHEMA', 'SQLITE_SEQUENCE', 'SQLITE_TEMP_MASTER', 'SQLITE_TEMP_SCHEMA']);

/**
 * Refuse, in a namespace, text whose objects the namespace cannot move behind its prefix: text the
 * scanner cannot read, and a bare (unquoted) word where a schema object is named. Either would run
 * against the default namespace's objects of that name.
 * @param {string} namespace @param {string} sql
 */
function refuseUnmappedNames(namespace, sql) {
  const tokens = sqlTokens(sql);
  const refuse = (/** @type {string} */ why) => {
    throw new DbCompileError('JD0021', `a statement run in namespace '${namespace}' ${why}, so it would reach `
      + `the default namespace's objects: ${sql.length > 120 ? `${sql.slice(0, 117)}...` : sql}`);
  };
  if (tokens.length === 0 && sql.trim() !== '') refuse('cannot be read for the objects it names');
  tokens.forEach((token, i) => {
    if (token.kind === 'string' && namesRelationText(tokens, i) && quotedRelation(token.value) === null)
      refuse(`names the relation '${token.value}' as text without a quoted identifier`);
    if (token.kind !== 'word' || NOT_NAMES.has(token.value.toUpperCase()) || !namesObject(tokens, i)) return;
    const after = tokens[i + 1], before = tokens[i - 1].value.toUpperCase();
    // a qualifier (`t.c`) names no schema object, nor a table-valued function where rows are read
    // (`FROM json_each(…)`); after `ON`, `INTO`, `TABLE` or `REFERENCES` a `(` opens the column list
    if (after?.kind === 'symbol' && (after.value === '.' || (after.value === '(' && (before === 'FROM' || before === 'JOIN')))) return;
    refuse(`names '${token.value}' without quotes where an object is named`);
  });
}

/** The words that close a FROM list at its own depth: the clauses that may follow one. */
const FROM_ENDS = new Set(['WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT', 'WINDOW', 'UNION', 'INTERSECT', 'EXCEPT',
  'RETURNING', 'END', 'SELECT', 'VALUES', 'SET', 'DO', 'CONFLICT', 'BEGIN']);

/**
 * The names SQLite reads catalog text's schema objects by, as the catalog
 * holds them: the text of a table, an index, a trigger or a view, spelled by
 * an application as well as by the planner, so a name may be a bare word.
 * Each is the index of its token and its kind: `object` where the text names
 * a table, an index, a trigger or a view — after the words that name one
 * ({@link namesObject}), after the `ON` of an index's or a trigger's own
 * header (never a join's), and after a comma of a FROM list — and `qualifier`
 * where a name qualifies a column (`"t".c`). A common table expression's
 * name, a table-valued function (`FROM json_each(…)`) and a clause word are
 * none.
 * @param {{ kind: string, value: string }[]} tokens
 * @returns {Map<number, 'object' | 'qualifier'>} in token order
 */
function catalogNames(tokens) {
  /** @type {Map<number, 'object' | 'qualifier'>} */
  const names = new Map();
  const local = commonTableNames(tokens);
  const symbol = (/** @type {any} */ token, /** @type {string} */ value) => token?.kind === 'symbol' && token.value === value;
  const named = (/** @type {any} */ token) => token?.kind === 'identifier'
    || (token?.kind === 'word' && !NOT_NAMES.has(token.value.toUpperCase()));
  // the header ON of `CREATE [UNIQUE|TEMP] INDEX|TRIGGER …`: its first ON outside parentheses
  let header = -1;
  let at = isWord(tokens[0], 'CREATE') ? 1 : -1;
  while (at > 0 && ['UNIQUE', 'TEMP', 'TEMPORARY'].some((word) => isWord(tokens[at], word))) at++;
  if (at > 0 && (isWord(tokens[at], 'INDEX') || isWord(tokens[at], 'TRIGGER'))) {
    for (let i = at, depth = 0; i < tokens.length && header < 0; i++) {
      if (symbol(tokens[i], '(')) depth++;
      else if (symbol(tokens[i], ')')) depth--;
      else if (depth === 0 && isWord(tokens[i], 'BEGIN')) break;
      else if (depth === 0 && isWord(tokens[i], 'ON')) header = i;
    }
  }
  // the items of each FROM list after its commas, at the depth the list opened
  /** @type {Set<number>} */
  const items = new Set();
  /** @type {number[]} */
  const open = [];
  for (let i = 0, depth = 0; i < tokens.length; i++) {
    const token = /** @type {any} */ (tokens[i]);
    if (symbol(token, '(')) depth++;
    else if (symbol(token, ')')) {
      depth--;
      while (open.length > 0 && /** @type {number} */ (open.at(-1)) > depth) open.pop();
    }
    else if (symbol(token, ';')) open.length = 0;
    else if (isWord(token, 'FROM') && !isWord(tokens[i - 1], 'DISTINCT')) open.push(depth);
    else if (token.kind === 'word' && FROM_ENDS.has(token.value.toUpperCase()) && open.at(-1) === depth) open.pop();
    else if (symbol(token, ',') && open.at(-1) === depth) items.add(i + 1);
  }
  tokens.forEach((token, i) => {
    if (!named(token) || local.has(token.value)) return;
    const before = tokens[i - 1], after = tokens[i + 1];
    if (symbol(before, '.')) return;
    if (symbol(after, '.')) {
      if (named(tokens[i + 2]) || symbol(tokens[i + 2], '*')) names.set(i, 'qualifier');
      return;
    }
    const word = before?.kind === 'word' ? before.value.toUpperCase() : '';
    // a table-valued function where rows are read
    if (symbol(after, '(') && (word === 'FROM' || word === 'JOIN' || items.has(i))) return;
    const object = items.has(i) || (header >= 0 && i - 1 === header)
      || (NAMING.has(word) && (word !== 'FROM' || !isWord(tokens[i - 2], 'DISTINCT')))
      || (word === 'EXISTS' && (isWord(tokens[i - 2], 'IF') || isWord(tokens[i - 2], 'NOT')))
      || (word === 'TO' && isWord(tokens[i - 2], 'RENAME'));
    if (object) names.set(i, 'object');
  });
  return names;
}

/**
 * Catalog text with each name {@link catalogNames} finds spelled as `spell`
 * answers for it (the name as the text spells it, unquoted, and its kind),
 * or left as it is where `spell` answers `null`; `null` for text the scanner
 * cannot read.
 * @param {string} sql
 * @param {(name: string, kind: 'object' | 'qualifier') => string | null} spell
 * @returns {string | null}
 */
function spellCatalogNames(sql, spell) {
  const tokens = sqlTokens(sql);
  if (tokens.length === 0 && sql.trim() !== '') return null;
  let out = '', from = 0;
  for (const [i, kind] of catalogNames(tokens)) {
    const token = /** @type {{ kind: string, value: string, at: number }} */ (tokens[i]);
    const spelled = spell(token.value, kind);
    if (spelled === null) continue;
    const end = token.kind === 'identifier' ? quotedSqlToken(sql, token.at)?.end : token.at + token.value.length;
    if (end === undefined) return null;
    out += sql.slice(from, token.at) + spelled;
    from = end;
  }
  return out + sql.slice(from);
}

/** A name double-quoted. @param {string} name */
const quoted = (name) => `"${name.replaceAll('"', '""')}"`;

/**
 * Catalog text of a namespace's object as its logical names spell it: each
 * name of one of the namespace's objects ({@link catalogNames}: an object's
 * and a qualifier's, quoted or bare, as an application or SQLite's own
 * `ALTER TABLE … RENAME` left it) without the namespace's prefix, and
 * double-quoted. Text the scanner cannot read is returned as it is.
 * @param {string | undefined} namespace @param {string} sql @returns {string}
 */
export function logicalSql(namespace, sql) {
  if (namespace === undefined) return sql;
  return spellCatalogNames(sql, (name) => (namespaceOfName(name) === namespace ? quoted(logicalName(namespace, name)) : null)) ?? sql;
}

/** Whether a name is SQLite's own or the engine's, which no namespace moves. @param {string} name */
const reserved = (name) => isEngineTable(name) || /^sqlite_/i.test(name);

/**
 * Whether catalog text a namespace holds (`held`, under its physical names)
 * spells what `saved` spells under the namespace's logical names: the same
 * text, as `normalize` reads both, but where a name of one of the
 * namespace's objects stands ({@link catalogNames}). There a held name
 * behind the namespace's prefix and a saved name of the same logical name,
 * ASCII case folded as SQLite compares names, are one name however each is
 * quoted: SQLite's `ALTER TABLE … RENAME` rewrites every reference to a
 * table it moves, double-quoted, and an index or trigger moved behind the
 * prefix is created again in its mover's spelling. A held name the
 * namespace does not own is never a saved name of the namespace's (each
 * saved name but SQLite's and the engine's is one), and a qualifier compares
 * as its name. Text either side cannot read is not the same.
 * @param {string} namespace @param {string} saved @param {string} held
 * @param {(sql: string) => string} [normalize]
 * @returns {boolean}
 */
export function sameCatalogSql(namespace, saved, held, normalize = (sql) => sql) {
  // a name of the namespace's, spelled one way: backquoted, its letters folded
  const own = (/** @type {string} */ name) => `\`${folded(name).replaceAll('`', '``')}\``;
  const want = spellCatalogNames(saved, (name, kind) => (kind === 'qualifier' || !reserved(name) ? own(name) : quoted(name)));
  const have = spellCatalogNames(held, (name, kind) => (namespaceOfName(name) === namespace ? own(logicalName(namespace, name))
    : kind === 'qualifier' ? own(name) : quoted(name)));
  if (want === null || have === null) return false;
  try { return normalize(want) === normalize(have); }
  catch { return false; }
}

/**
 * The first name of the namespace's objects that `held`, catalog text of one
 * of its objects, qualifies a column with (`"a__item".id`), or `null`. Its
 * logical text spells that qualifier `"item"`, and {@link physicalSql} never
 * moves a qualifier behind the prefix (it may be an alias), so that text
 * created again in the namespace would read the default namespace's `item`.
 * @param {string} namespace @param {string} held @returns {string | null}
 */
export function qualifiedOwnName(namespace, held) {
  const tokens = sqlTokens(held);
  for (const [i, kind] of catalogNames(tokens)) {
    const name = /** @type {{ value: string }} */ (tokens[i]).value;
    if (kind === 'qualifier' && namespaceOfName(name) === namespace) return name;
  }
  return null;
}

/**
 * The first name of `held`, catalog text of a namespace's object, that its
 * logical text cannot spell ({@link logicalSql}), or `null`: an object it
 * names outside the namespace (neither behind its prefix nor SQLite's or the
 * engine's own), which the logical text would read as the namespace's own,
 * and a name behind the prefix where the text names no object, which the
 * logical text would keep. `'(unreadable)'` for text the scanner cannot read.
 * @param {string} namespace @param {string} held @returns {string | null}
 */
export function unspelledName(namespace, held) {
  const tokens = sqlTokens(held);
  if (tokens.length === 0 && held.trim() !== '') return '(unreadable)';
  for (const [i, kind] of catalogNames(tokens)) {
    const name = /** @type {{ value: string }} */ (tokens[i]).value;
    if (kind === 'object' && namespaceOfName(name) !== namespace && !reserved(name)) return name;
  }
  const left = sqlTokens(logicalSql(namespace, held))
    .find((token) => (token.kind === 'identifier' || token.kind === 'word') && namespaceOfName(token.value) === namespace);
  return left === undefined ? null : left.value;
}
