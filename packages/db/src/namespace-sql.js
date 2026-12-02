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
import { isEngineTable, logicalName, physicalName } from './engine-metadata.js';
import { DbCompileError } from './errors.js';

/** The words after which a quoted identifier names a schema object. */
const NAMING = new Set(['TABLE', 'INDEX', 'TRIGGER', 'VIEW', 'INTO', 'FROM', 'JOIN', 'UPDATE', 'REFERENCES']);

/** @param {any} token @param {string} word */
const isWord = (token, word) => token?.kind === 'word' && token.value.toUpperCase() === word;

/**
 * Whether the identifier at `i` names a schema object.
 * @param {{ kind: string, value: string }[]} tokens @param {number} i
 * @returns {boolean}
 */
function namesObject(tokens, i) {
  const before = tokens[i - 1], after = tokens[i + 1];
  // a qualifier (`"t"."c"`) is an alias or a table spelled with its column: never renamed
  if (after?.kind === 'symbol' && after.value === '.') return false;
  if (before?.kind !== 'word') return false;
  const word = before.value.toUpperCase();
  if (NAMING.has(word)) return true;
  if (word === 'EXISTS') return isWord(tokens[i - 2], 'IF') || isWord(tokens[i - 2], 'NOT');
  if (word === 'TO') return isWord(tokens[i - 2], 'RENAME');
  // an index's or a trigger's table, never a join condition's column
  if (word === 'ON') return after === undefined || after.kind === 'word' || (after.kind === 'symbol' && after.value === '(');
  return false;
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
 * names behind the namespace's prefix (the engine's own tables keep theirs).
 * The default namespace's text is its own.
 * @param {string | undefined} namespace @param {string} sql @returns {string}
 */
export function physicalSql(namespace, sql) {
  if (namespace === undefined) return sql;
  refuseUnmappedNames(namespace, sql);
  return renameObjects(sql, (name) => (isEngineTable(name) ? name : physicalName(namespace, name)));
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
    if (token.kind !== 'word' || NOT_NAMES.has(token.value.toUpperCase()) || !namesObject(tokens, i)) return;
    const after = tokens[i + 1], before = tokens[i - 1].value.toUpperCase();
    // a qualifier (`t.c`) names no schema object, nor a table-valued function where rows are read
    // (`FROM json_each(…)`); after `ON`, `INTO`, `TABLE` or `REFERENCES` a `(` opens the column list
    if (after?.kind === 'symbol' && (after.value === '.' || (after.value === '(' && (before === 'FROM' || before === 'JOIN')))) return;
    refuse(`names '${token.value}' without quotes where an object is named`);
  });
}

/**
 * Catalog text of a namespace's object as its logical names spell it: each
 * object it names without the namespace's prefix.
 * @param {string | undefined} namespace @param {string} sql @returns {string}
 */
export function logicalSql(namespace, sql) {
  return namespace === undefined ? sql : renameObjects(sql, (name) => logicalName(namespace, name));
}
