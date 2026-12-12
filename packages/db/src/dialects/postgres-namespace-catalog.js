//@ts-check
/**
 * @file A store namespace's PostgreSQL catalog under its logical names.
 *
 * PostgreSQL writes catalog text back from its own parse trees: a table, a
 * sequence or a function is named unquoted or quoted, bare or qualified by
 * its schema, inside a function's body as its author spelled it, and inside
 * a string cast to `regclass`. The same name stands in a row's metadata (a
 * foreign key's table, a sequence's table, a trigger's function) and in the
 * identity strings and JSON of a dependency row. A namespace's catalog read
 * under its logical names renames each of them where it stands, and only a
 * name one of the namespace's own objects holds, so the inventory a plan in
 * one namespace records is the one any namespace of the same objects reads.
 *
 * A name keeps the quoting it was read with. A rule program the store
 * installed is named after its physical table (`ruleProgramName`); its
 * logical name is the one the logical table gives it. A name PostgreSQL
 * truncated to its identifier limit, from a long physical table, reads as
 * truncated, behind the prefix stripped.
 */
import { DbCompileError } from '../errors.js';
import { isEngineTable, logicalName, ownsName, ruleProgramSuffix } from '../engine-metadata.js';
import { sqlTokens, quotedSqlToken } from './check-read.js';

/** The object types PostgreSQL names schema-wide, which a namespace's table
 * holds only behind the namespace's prefix. */
const SCHEMA_WIDE = new Set(['index', 'sequence']);

/** @param {string} why */
const unread = (why) => new DbCompileError('JD0021', `the namespace's source cannot be read under its logical names: ${why}`);

/** @param {string} name */
const quoteIdentifier = (name) => `"${name.replaceAll('"', '""')}"`;

/**
 * The physical program name `name` of physical table `table` as its logical
 * table names it, or `null` when `name` is no program the store names after
 * that table.
 * @param {any} dialect @param {string} namespace @param {string} table @param {string} name
 * @returns {string | null}
 */
function logicalProgram(dialect, namespace, table, name) {
  const suffix = ruleProgramSuffix(dialect, table, name);
  return suffix === undefined ? null : dialect.ruleProgramName(logicalName(namespace, table), suffix);
}

/**
 * Catalog text with every name `renamed` maps renamed where it stands: an
 * identifier, bare or quoted (its quoting kept), and a relation a string
 * cast to `regclass` names. `null` when the text cannot be read.
 * @param {string} sql @param {Map<string, string>} renamed @returns {string | null}
 */
function renameText(sql, renamed) {
  const tokens = sqlTokens(sql);
  if (tokens.length === 0 && sql.trim() !== '') return null;
  /** @type {{ at: number, end: number, text: string }[]} */
  const edits = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = /** @type {any} */ (tokens[i]);
    if (token.kind === 'word' && renamed.has(token.value))
      edits.push({ at: token.at, end: token.at + token.value.length, text: /** @type {string} */ (renamed.get(token.value)) });
    else if (token.kind === 'identifier' && renamed.has(token.value)) {
      const end = quotedSqlToken(sql, token.at)?.end;
      if (end === undefined) return null;
      edits.push({ at: token.at, end, text: quoteIdentifier(/** @type {string} */ (renamed.get(token.value))) });
    }
    else if (token.kind === 'string' && castsToRegclass(tokens, i)) {
      const relation = renameRelationText(token.value, renamed);
      if (relation === null) return null;
      if (relation !== token.value) {
        const end = quotedSqlToken(sql, token.at)?.end;
        if (end === undefined) return null;
        edits.push({ at: token.at, end, text: `'${relation.replaceAll("'", "''")}'` });
      }
    }
  }
  let out = sql;
  for (const edit of edits.reverse()) out = out.slice(0, edit.at) + edit.text + out.slice(edit.end);
  return out;
}

/** Whether string token `i` is cast to `regclass` (`'x'::regclass`, `'x'::pg_catalog.regclass`).
 * @param {any[]} tokens @param {number} i */
function castsToRegclass(tokens, i) {
  if (tokens[i + 1]?.kind !== 'symbol' || tokens[i + 1].value !== '::') return false;
  const next = tokens[i + 2];
  if (next?.kind === 'word' && next.value.toLowerCase() === 'regclass') return true;
  return next?.kind === 'word' && next.value.toLowerCase() === 'pg_catalog' && tokens[i + 3]?.value === '.'
    && tokens[i + 4]?.kind === 'word' && tokens[i + 4].value.toLowerCase() === 'regclass';
}

/** A relation's text (`name`, `"Name"`, `schema.name`) with its relation's name renamed, or `null` when unreadable.
 * @param {string} text @param {Map<string, string>} renamed @returns {string | null} */
function renameRelationText(text, renamed) {
  const tokens = sqlTokens(text);
  const last = /** @type {any} */ (tokens.at(-1));
  if (last === undefined || (last.kind !== 'word' && last.kind !== 'identifier')) return null;
  if (!renamed.has(last.value)) return text;
  const name = /** @type {string} */ (renamed.get(last.value));
  return text.slice(0, last.at) + (last.kind === 'word' ? name : quoteIdentifier(name));
}

/** A dependency row's JSON text with each string value renamed: a name `renamed` maps, or identity text.
 * @param {string} json @param {Map<string, string>} renamed @returns {string | null} */
function renameJsonText(json, renamed) {
  let failed = false;
  const out = json.replace(/"(?:[^"\\]|\\.)*"/g, (whole) => {
    const value = JSON.parse(whole);
    const next = renamed.get(value) ?? renameText(value, renamed);
    if (next === null) { failed = true; return whole; }
    return next === value ? whole : JSON.stringify(next);
  });
  return failed ? null : out;
}

/** A metadata value with each string renamed: a name `renamed` maps whole, and identity text.
 * @param {any} value @param {Map<string, string>} renamed @param {string} [key] @returns {any} */
function renameMetadata(value, renamed, key = undefined) {
  if (typeof value === 'string') {
    if (renamed.has(value)) return renamed.get(value);
    if (key === 'identity' || key === 'referencedSql') {
      const text = renameText(value, renamed);
      if (text === null) throw unread(`'${value}' cannot be read`);
      return text;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => renameMetadata(item, renamed));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renameMetadata(v, renamed, k)]));
  return value;
}

/** Each name of `text` behind the namespace's prefix: what a complete rename leaves none of.
 * @param {string} namespace @param {string} text @returns {string | undefined} */
function leftOver(namespace, text) {
  for (const token of /** @type {any[]} */ (sqlTokens(text)))
    if ((token.kind === 'word' || token.kind === 'identifier') && ownsName(namespace, token.value)) return token.value;
  return undefined;
}

/**
 * The objects of one store namespace in a PostgreSQL catalog inventory, each
 * named, owned, spelled and described under its logical names. The
 * namespace's objects are its tables and views, each object of theirs, the
 * functions and sequences behind the prefix, and the store's rule programs
 * on its tables;
 * a schema-wide object of a namespace's table not named behind the prefix
 * is `misnamed`. Refused (`JD0021`) when a name behind the prefix survives
 * the rename: the read would not be the namespace's alone.
 * @param {any} dialect @param {string} namespace @param {any[]} rows - the dialect's `introspect.catalog()` rows
 * @returns {{ objects: any[], misnamed: { type: string, name: string, owner: string }[] }}
 */
export function postgresNamespaceCatalog(dialect, namespace, rows) {
  const ours = (/** @type {string} */ name) => ownsName(namespace, name) && !isEngineTable(name);
  const tables = new Set(rows.filter((row) => (row.type === 'table' || row.type === 'view') && ours(row.name)).map((row) => row.name));
  /** @type {Map<string, string>} physical name → logical name */
  const renamed = new Map();
  const programs = new Set();
  /** @type {{ type: string, name: string, owner: string }[]} */
  const misnamed = [];
  for (const table of tables) renamed.set(table, logicalName(namespace, table));
  for (const row of rows) {
    if (!tables.has(row.owner) || row.type === 'table' || row.type === 'view' || row.type === 'column' || row.type === 'dependency') continue;
    if (ownsName(namespace, row.name)) {
      const logical = logicalName(namespace, row.name);
      // Older native table plans prefixed the logical program verbatim. Simply
      // stripping that prefix would accept a target the store cannot open.
      if (row.type === 'trigger' && row.metadata?.function === row.name) {
        const suffix = ruleProgramSuffix(dialect, logicalName(namespace, row.owner), logical);
        if (suffix !== undefined)
          throw unread(`rule program '${row.name}' needs an explicit migration of its trigger and function to '${dialect.ruleProgramName(row.owner, suffix)}'`);
      }
      renamed.set(row.name, logical);
      continue;
    }
    const program = row.type === 'trigger' ? logicalProgram(dialect, namespace, row.owner, row.name) : null;
    if (program !== null) {
      renamed.set(row.name, program);
      programs.add(row.name);
      const called = row.metadata?.function;
      if (typeof called === 'string' && called === row.name) programs.add(called);
    }
    else if (SCHEMA_WIDE.has(row.type)) misnamed.push({ type: row.type, name: row.name, owner: logicalName(namespace, row.owner) });
  }
  // an object standing alone (a function, a sequence no column owns) is its own owner
  for (const row of rows) if (ours(row.owner)) renamed.set(row.owner, logicalName(namespace, row.owner));
  const owners = new Set([...programs, ...rows.filter((row) => ours(row.owner)).map((row) => row.owner)]);
  const objects = [];
  for (const row of rows) {
    if (!owners.has(row.owner) || isEngineTable(row.owner) || isEngineTable(row.name)) continue;
    if (misnamed.some((object) => object.type === row.type && object.name === row.name)) continue;
    const name = row.type === 'dependency' ? renameJsonText(row.name, renamed)
      : row.type === 'function' ? (renamed.get(row.owner) ?? row.owner) + row.name.slice(row.owner.length)
        : row.type === 'column' ? row.name : renamed.get(row.name) ?? row.name;
    const sql = typeof row.sql === 'string' ? renameText(row.sql, renamed) : row.sql;
    if (name === null || (sql === null && row.sql !== null)) throw unread(`${row.type}:${row.name} of '${logicalName(namespace, row.owner)}' cannot be read`);
    const object = { type: row.type, name, owner: /** @type {string} */ (renamed.get(row.owner) ?? row.owner), schema: row.schema, sql,
      metadata: renameMetadata(row.metadata, renamed) };
    const left = leftOver(namespace, `${row.type === 'dependency' ? '' : name} ${typeof sql === 'string' ? sql : ''}`)
      ?? leftOverIn(namespace, object.metadata);
    if (left !== undefined)
      throw unread(`${row.type}:${row.name} of '${logicalName(namespace, row.owner)}' names '${left}', which namespace '${namespace}' holds no object of`);
    objects.push(object);
  }
  return { objects, misnamed };
}

/**
 * A store namespace's rule program rows (the dialect's
 * `introspect.invariantPrograms`) under its logical names, as the default
 * namespace's read: each of its tables by its logical name, and each program
 * the store names after one of them (`ruleProgramName`) by the name the
 * logical table gives it, its function's source naming the namespace's tables
 * by their logical names, and holding the name it has (`physical`), which
 * its trigger keeps. Any other row of the namespace keeps its name (it
 * is not the store's program, and is not read back); a program whose source
 * cannot be read under its logical names keeps its physical name, so it plans
 * nothing. Rows of other namespaces are left out.
 * @param {any} dialect @param {string} namespace @param {any[]} rows
 * @returns {any[]}
 */
export function postgresNamespacePrograms(dialect, namespace, rows) {
  const ours = (/** @type {string} */ name) => ownsName(namespace, name) && !isEngineTable(name);
  /** @type {Map<string, string>} physical table → logical table */
  const renamed = new Map();
  for (const row of rows) if (ours(String(row.owner))) renamed.set(String(row.owner), logicalName(namespace, String(row.owner)));
  return rows.filter((row) => renamed.has(String(row.owner))).map((row) => {
    const owner = /** @type {string} */ (renamed.get(String(row.owner)));
    const name = row.kind === 'trigger' ? logicalProgram(dialect, namespace, String(row.owner), String(row.name)) : null;
    const program = name === null ? null : typeof row.program === 'string' ? JSON.parse(row.program) : row.program;
    const source = typeof program?.function?.source === 'string' ? renameText(program.function.source, renamed) : null;
    if (name === null || source === null || leftOver(namespace, source) !== undefined) return { ...row, owner };
    const called = program.function.name === row.name ? name : program.function.name;
    return { ...row, owner, name, physical: row.name, program: { ...program, function: { ...program.function, name: called, source } } };
  });
}

/** A metadata name behind the namespace's prefix that no rename reached. @param {string} namespace @param {any} value @returns {string | undefined} */
function leftOverIn(namespace, value) {
  if (typeof value === 'string') return ownsName(namespace, value) ? value : undefined;
  if (Array.isArray(value)) { for (const item of value) { const left = leftOverIn(namespace, item); if (left !== undefined) return left; } return undefined; }
  if (value !== null && typeof value === 'object') return leftOverIn(namespace, Object.values(value));
  return undefined;
}
