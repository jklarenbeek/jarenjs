//@ts-check
/**
 * @file Dropping a store namespace from a PostgreSQL schema
 * (MIGRATION-FORMAT §6.3).
 *
 * A namespace owns, in the store's one schema, every table, view, sequence,
 * index, type and function named behind its prefix (`<namespace>__<name>`),
 * and the rule programs its tables' triggers call: a program is named after
 * its physical table (`_jaren_rule_<length>_<table>_<suffix>`, or by the
 * table's hash where that name would pass PostgreSQL's identifier limit), so
 * it is found through the trigger that calls it, or by that name where its
 * trigger is already gone. Everything is dropped in one transaction under
 * the migration lock, without CASCADE: an object outside the namespace that
 * depends on one of its objects (a view, a foreign key, a trigger) makes
 * PostgreSQL refuse the drop, and nothing is dropped. Indexes, constraints,
 * triggers and owned sequences go with their tables. A session that holds
 * the namespace's owner lock refuses the drop (`JD2061`): its store still
 * writes there.
 */
import { useStatementOnce } from './driver.js';
import { DbCompileError, wrapDriverError } from './errors.js';
import { ownsName } from './engine-metadata.js';
import { withMigrationConnection, lockMigration } from './migration-target.js';
import { ownedNamespace, readNamespaceLeases } from './owner.js';

/** The store's schema, as the session's current one: looked up by exact name. */
const SCHEMA = '(SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = pg_catalog.current_schema())';

/** The schema's relations, their kinds and, for an index, its table. */
const RELATIONS = 'SELECT c.relname AS name, c.relkind AS kind, t.relname AS "table" FROM pg_catalog.pg_class c '
  + 'LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid LEFT JOIN pg_catalog.pg_class t ON t.oid = i.indrelid '
  + `WHERE c.relnamespace = ${SCHEMA} AND c.relkind IN ('r','p','f','v','m','S','i','I') ORDER BY c.relname`;

/** The user triggers of the schema's tables, with the function each calls when it is the schema's. */
const TRIGGERS = 'SELECT t.tgname AS name, c.relname AS "table", p.oid::pg_catalog.regprocedure::text AS function, '
  + '(p.pronamespace = c.relnamespace) AS local FROM pg_catalog.pg_trigger t '
  + 'JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid '
  + `WHERE NOT t.tgisinternal AND c.relnamespace = ${SCHEMA} ORDER BY t.tgname`;

/** The schema's functions, procedures and aggregates, each by the signature a DROP names. */
const FUNCTIONS = 'SELECT p.proname AS name, p.prokind AS kind, p.oid::pg_catalog.regprocedure::text AS signature '
  + `FROM pg_catalog.pg_proc p WHERE p.pronamespace = ${SCHEMA} ORDER BY p.proname, signature`;

/** The schema's types no relation or array declares: enums, domains, ranges. */
const TYPES = 'SELECT t.typname AS name, t.typtype AS kind FROM pg_catalog.pg_type t '
  + `WHERE t.typnamespace = ${SCHEMA} AND t.typrelid = 0 AND t.typtype IN ('e','d','r') ORDER BY t.typname`;

/** @param {string} name */
const q = (name) => `"${name.replaceAll('"', '""')}"`;

/** Run `DROP <what> <names>` for the rows given, one statement, when there are any. @param {any} scope @param {string} what @param {any[]} rows */
async function dropAll(scope, what, rows) {
  if (rows.length > 0) await scope.exec(`DROP ${what} ${rows.map((row) => q(String(row.name))).join(', ')}`);
}

/** Every row `sql` answers on `scope`. @param {any} scope @param {string} sql @returns {Promise<any[]>} */
const rowsOf = async (scope, sql) => /** @type {any[]} */ (await useStatementOnce(scope, sql, (statement) => statement.all([])));

/** Whether `name` is a rule program the store names after `table` (its suffix any). @param {any} dialect @param {string} table @param {string} name */
function programOf(dialect, table, name) {
  if (!name.startsWith('_jaren_rule_') || typeof dialect.ruleProgramName !== 'function') return false;
  const counted = `_jaren_rule_${table.length}_${table}_`;
  const suffix = name.startsWith(counted) ? name.slice(counted.length) : name.slice(dialect.ruleProgramName(table, '').length);
  return suffix !== '' && dialect.ruleProgramName(table, suffix) === name;
}

/**
 * Drop the namespace's objects on an open PostgreSQL connection, inside one
 * transaction under the migration lock.
 * @param {any} connection @param {string} namespace
 * @returns {Promise<{ namespace: string, dropped: string[] }>}
 */
function dropOn(connection, namespace) {
  return connection.transaction(async (/** @type {any} */ scope) => {
    await lockMigration(scope);
    // the namespace's owner lock, looked up by its key: a namespace with no table yet may hold one
    const held = /** @type {any[]} */ (await readNamespaceLeases(scope, Date.now, [namespace]));
    if (held.length > 0) throw ownedNamespace(namespace, held, 'nothing was dropped');
    const relations = await rowsOf(scope, RELATIONS);
    const owned = (/** @type {string} */ name) => ownsName(namespace, name);
    const tables = relations.filter((r) => ['r', 'p', 'f'].includes(r.kind) && owned(r.name));
    const tableNames = new Set(tables.map((t) => String(t.name)));
    const triggers = (await rowsOf(scope, TRIGGERS)).filter((t) => tableNames.has(String(t.table)));
    // a program a trigger of the namespace calls, and one named after a table the namespace holds
    const programs = new Set(triggers.filter((t) => (t.local === true || t.local === 1) && String(t.function).includes('_jaren_rule_')).map((t) => String(t.function)));
    const functions = (await rowsOf(scope, FUNCTIONS)).filter((f) => owned(String(f.name)) || programs.has(String(f.signature))
      || [...tableNames].some((table) => programOf(connection.dialect, table, String(f.name))));
    const types = (await rowsOf(scope, TYPES)).filter((t) => owned(String(t.name)));
    const views = relations.filter((r) => (r.kind === 'v' || r.kind === 'm') && owned(r.name));
    const indexes = relations.filter((r) => (r.kind === 'i' || r.kind === 'I') && (owned(r.name) || tableNames.has(String(r.table))));
    const dropped = [
      ...triggers.map((t) => `trigger:${t.name}`),
      ...views.map((v) => `view:${v.name}`),
      ...indexes.map((i) => `index:${i.name}`),
      ...tables.map((t) => `table:${t.name}`),
    ];
    // views first, then every table in one statement (a foreign key between two of them is no dependent outside)
    const kinds = (/** @type {any[]} */ rows, /** @type {string[]} */ wanted) => rows.filter((r) => wanted.includes(r.kind));
    await dropAll(scope, 'VIEW', kinds(views, ['v']));
    await dropAll(scope, 'MATERIALIZED VIEW', kinds(views, ['m']));
    await dropAll(scope, 'TABLE', kinds(tables, ['r', 'p']));
    await dropAll(scope, 'FOREIGN TABLE', kinds(tables, ['f']));
    // what the tables did not take with them: a sequence of its own, an index on another's table
    const left = (await rowsOf(scope, RELATIONS)).filter((r) => owned(String(r.name)));
    await dropAll(scope, 'SEQUENCE', kinds(left, ['S']));
    for (const sequence of kinds(relations, ['S']).filter((r) => owned(String(r.name)))) dropped.push(`sequence:${sequence.name}`);
    await dropAll(scope, 'INDEX', kinds(left, ['i', 'I']));
    for (const fn of functions) {
      const what = fn.kind === 'p' ? 'PROCEDURE' : fn.kind === 'a' ? 'AGGREGATE' : 'FUNCTION';
      await scope.exec(`DROP ${what} ${fn.signature}`);
      dropped.push(`function:${fn.name}`);
    }
    for (const type of types) {
      await scope.exec(`DROP ${type.kind === 'd' ? 'DOMAIN' : 'TYPE'} ${q(type.name)}`);
      dropped.push(`type:${type.name}`);
    }
    return { namespace, dropped };
  }, undefined, 'immediate');
}

/**
 * Drop every object a store namespace owns from a PostgreSQL store's schema
 * (`target`: `{ driver }`, the schema the driver's). See the module comment.
 * @param {{ driver: any }} target @param {string} namespace
 * @returns {Promise<{ namespace: string, dropped: string[] }>}
 */
export async function dropPostgresNamespace(target, namespace) {
  try {
    return await withMigrationConnection({ driver: target.driver }, (/** @type {any} */ connection) => {
      if (connection.dialect?.name !== 'postgres')
        throw new DbCompileError('JD0021', 'a namespace drop names a SQLite file by its path: { driver, path }');
      return dropOn(connection, namespace);
    });
  }
  catch (error) {
    if (error instanceof DbCompileError) throw error;
    throw wrapDriverError(error, { code: 'JD0023', reason: `dropping namespace '${namespace}' failed; nothing was dropped`, always: true });
  }
}
