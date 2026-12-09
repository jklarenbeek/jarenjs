//@ts-check
/**
 * @file Moving a standalone SQLite file into one namespace of a shared file,
 * and dropping a namespace again (MIGRATION-FORMAT §6.3).
 *
 * `moveIntoNamespace(source, target, options)` never writes the source. It
 * copies the source once through the driver's online backup into a kept
 * backup beside it, and copies that backup into a working copy beside the
 * target. On the working copy SQLite's own `ALTER TABLE … RENAME TO
 * "<namespace>__<name>"` renames every table and rewrites every reference
 * to it (foreign keys, trigger bodies, views), so no SQL text of the
 * source is rewritten here; each index, trigger and view is created again
 * under `<namespace>__<name>`, only its own name changed. The engine's
 * migration history, its identity and the owner lease are dropped (the
 * baseline document replaces the history; the target's owner holds the
 * target's lease), and
 * the change log, its state, the job queue, its checkpoints and schedules
 * and the replication tables are carried. The zero-step baseline document
 * is then recorded on the working copy under the namespace, which refuses
 * a source of another shape than the baseline before the target is
 * touched. The target takes the working copy's objects and rows in one
 * immediate transaction with foreign keys off: the tables, their rows and
 * their `sqlite_sequence` rows first, then the indexes, then the views and
 * triggers, so no trigger fires on the copy; each table's foreign keys are
 * checked and each object's text and each table's row count compared with
 * the working copy's before the commit, and any difference rolls the whole
 * transaction back. A status that is not up to date, or that reads drift,
 * drops the namespace again. A move is refused (`JD2061`) while the
 * namespace has a live owner lease of its own in the target (`scope:
 * 'namespace'`), read when the move begins and again inside the target's
 * transaction; its lease table with no live row is not an object the
 * namespace holds. The answer is a report as data.
 *
 * `dropNamespace(target, namespace)` drops every object a named namespace
 * owns, its bookkeeping and its owner lease table included, in one immediate
 * transaction, refused (`JD2061`) while that namespace's lease is live. It
 * never touches another namespace's objects or the default namespace's.
 */
import { resolveRuntime } from '@jarenjs/core/runtime';
import { useStatementOnce } from './driver.js';
import { DbCompileError, wrapDriverError } from './errors.js';
import { readOptions } from './options.js';
import { temporaryPathFor, checkSqliteTargetPath } from './backup.js';
import {
  checkNamespace, engineNames, ownsName, namespaceOfName, physicalName,
  ENGINE_TABLES, FENCE_TABLE, HISTORY_TABLE, MIGRATION_IDENTITY_TABLE, OWNER_TABLE,
} from './engine-metadata.js';
import { sqlTokens, quotedSqlToken } from './dialects/check-read.js';
import { unspelledName } from './namespace-sql.js';
import { sqliteNamespaceMove as statements } from './dialects/sqlite.js';
import { migrate, migrationStatus } from './migrate.js';
import { registerDeriveFunctions } from './derive.js';
import { dropPostgresNamespace } from './postgres-namespace-drop.js';
import { movePostgresNamespace } from './postgres-namespace-move.js';
import { ownedNamespace, readNamespaceLeases, refuseNamespaceLeases } from './owner.js';

/** The options `moveIntoNamespace` reads. */
const MOVE_OPTIONS = Object.freeze(['namespace', 'migration', 'baseline', 'model', 'shadow', 'shadowDriver',
  'physicalTarget', 'expressions', 'registerFunctions', 'compileSchema', 'backupPath', 'runtime']);

/** The engine tables a move drops: the history and its identity, which the
 * baseline document replaces, and the owner lease and the migration notice,
 * which the target's owner and runs hold in the target. */
const DROPPED = Object.freeze([HISTORY_TABLE, MIGRATION_IDENTITY_TABLE, OWNER_TABLE, FENCE_TABLE]);

/** The virtual table modules whose rows a move copies through the table itself. */
const VIRTUAL_MODULES = Object.freeze(['rtree', 'fts5']);

/** The schema name the target attaches the working copy under. */
const WORK = 'jaren_move';

/** @param {string} name */
const q = (name) => `"${name.replaceAll('"', '""')}"`;

/** @param {string} code @param {string} reason @param {unknown} [cause] */
const refuse = (code, reason, cause = undefined) => new DbCompileError(code, reason, undefined, cause);

/** Every row `sql` answers. @param {any} connection @param {string} sql @param {any[]} [params] */
const rowsOf = async (connection, sql, params = []) =>
  /** @type {any[]} */ (await useStatementOnce(connection, sql, (statement) => statement.all(params)));

/** @param {any} connection @param {string} sql @param {any[]} [params] */
const run = (connection, sql, params = []) => useStatementOnce(connection, sql, (statement) => statement.run(params));

/** The objects of one schema of a connection, in catalog order, with each table's kind
 * (`table`, `virtual`, `shadow`) and whether it is WITHOUT ROWID; SQLite's own names left out.
 * @param {any} connection @param {string} schema */
async function objectsOf(connection, schema) {
  const kinds = new Map((await rowsOf(connection, statements.tableList(schema)))
    .filter((row) => row.schema === schema).map((row) => [String(row.name), { kind: String(row.type), wr: Number(row.wr) === 1 }]));
  return (await rowsOf(connection, statements.catalog(schema)))
    .filter((row) => !String(row.name).toLowerCase().startsWith('sqlite_'))
    .map((row) => ({ type: String(row.type), name: String(row.name), table: String(row.tbl_name),
      sql: row.sql === null ? null : String(row.sql), kind: kinds.get(String(row.name))?.kind ?? null,
      withoutRowid: kinds.get(String(row.name))?.wr === true }));
}

/** Run `fn` with the connection's foreign keys and legacy renames off, restoring both after it.
 * Outside any transaction: SQLite ignores the foreign-key setting inside one.
 * @template T @param {any} connection @param {() => Promise<T>} fn @returns {Promise<T>} */
async function withSettingsOff(connection, fn) {
  const { dialect } = connection;
  const read = async (/** @type {string} */ name) => Number((await rowsOf(connection, dialect.introspect.pragma(name)))[0]?.[name]);
  const foreignKeys = await read('foreign_keys'), legacy = await read('legacy_alter_table');
  await connection.exec(dialect.pragma.foreignKeys(false));
  await connection.exec(dialect.pragma.set('legacy_alter_table', 'OFF'));
  try { return await fn(); }
  finally {
    await connection.exec(dialect.pragma.set('legacy_alter_table', legacy === 1 ? 'ON' : 'OFF'));
    await connection.exec(dialect.pragma.foreignKeys(foreignKeys === 1));
  }
}

/** Refuse an owned target of another form: `{ driver, path, busyTimeout? }` with a file path.
 * @param {any} target @param {string} what */
function checkFileTarget(target, what) {
  if (!target || typeof target !== 'object' || typeof target.driver?.open !== 'function' || target.connection !== undefined)
    throw new TypeError(`${what} needs { driver, path }: a driver and a database file`);
  checkSqliteTargetPath(target.path, `${what}: path`);
  if (target.namespace !== undefined) throw new TypeError(`${what} names no namespace: the namespace is an option of the call`);
}

/** Open a file target on its driver, refusing one that is not SQLite.
 * @param {any} target @param {any} [options] */
async function openSqlite(target, options = {}) {
  const connection = await target.driver.open(target.path, { timeout: target.busyTimeout ?? 5000, ...options });
  if (connection.dialect?.name !== 'sqlite') {
    await connection.close();
    throw refuse('JD0021', 'a namespace move or drop runs on SQLite files only');
  }
  return connection;
}

/** The main file a connection opened, as SQLite names it. @param {any} connection */
const mainFile = async (connection) => (await rowsOf(connection, statements.databaseList())).find((row) => row.name === 'main')?.file ?? '';

/** The names a namespace owns in a catalog: by its own name or by its table's. @param {string} namespace @param {any[]} objects */
const ownedBy = (namespace, objects) => objects.filter((o) => ownsName(namespace, o.name) || ownsName(namespace, o.table));

/** Refuse a namespace that already holds an object (its history among them) in the target. Its
 * owner lease table is not one: a live lease of its own was refused before (`JD2061`), and the
 * table outlives the store that closed.
 * @param {any} connection @param {string} namespace @param {string} [schema] */
async function refuseOccupied(connection, namespace, schema = 'main') {
  const lease = `${namespace}__${OWNER_TABLE}`;
  const held = ownedBy(namespace, await objectsOf(connection, schema)).filter((o) => o.name !== lease && o.table !== lease);
  if (held.length > 0)
    throw refuse('JD0021', `namespace '${namespace}' already holds ${held.length} object(s) in the target file `
      + `(${held.slice(0, 5).map((o) => `${o.type}:${o.name}`).join(', ')}${held.length > 5 ? ', …' : ''}); `
      + 'drop it with dropNamespace() or choose another namespace; nothing was written');
}

/**
 * `sql`, the stored text of an index, trigger or view, with its own name
 * spelled `name` (double-quoted); `null` where its name is not where SQLite
 * keeps it (`CREATE [UNIQUE|TEMP] INDEX|TRIGGER|VIEW [IF NOT EXISTS] name`)
 * or is qualified by a schema.
 * @param {string} sql @param {string} type @param {string} held @param {string} name @returns {string | null}
 */
export function renamedCreate(sql, type, held, name) {
  const tokens = sqlTokens(sql);
  const isWord = (/** @type {any} */ token, /** @type {string} */ word) => token?.kind === 'word' && token.value.toUpperCase() === word;
  let i = tokens.findIndex((token) => isWord(token, type.toUpperCase()));
  if (i < 1 || tokens.slice(0, i).some((token) => token.kind !== 'word')) return null;
  i += 1;
  if (isWord(tokens[i], 'IF')) {
    if (!isWord(tokens[i + 1], 'NOT') || !isWord(tokens[i + 2], 'EXISTS')) return null;
    i += 3;
  }
  const token = tokens[i], after = tokens[i + 1];
  if (token === undefined || (token.kind !== 'word' && token.kind !== 'identifier')) return null;
  if (after?.kind === 'symbol' && after.value === '.') return null;
  if (token.value.toLowerCase() !== held.toLowerCase()) return null;
  const end = token.kind === 'word' ? token.at + token.value.length : quotedSqlToken(sql, token.at)?.end;
  if (end === undefined) return null;
  return `${sql.slice(0, token.at)}${q(name)}${sql.slice(end)}`;
}

/**
 * The refusals a source meets before anything is copied: an object of a
 * namespace's form (`<ns>__<name>`), which a moved name would read as a
 * logical name no model may hold, and a virtual table whose rows a move
 * cannot carry through the table.
 * @param {any[]} objects
 */
function refuseSource(objects) {
  // SQLite renames tables alone: a name of an index or a view in another object's text keeps its old spelling
  const renamedByUs = new Map(objects.filter((o) => (o.type === 'index' && o.sql !== null) || o.type === 'view')
    .map((o) => [o.name.toLowerCase(), o]));
  for (const object of objects.filter((o) => (o.type === 'trigger' || o.type === 'view') && o.sql !== null)) {
    for (const token of sqlTokens(/** @type {string} */ (object.sql))) {
      const named = token.kind === 'word' || token.kind === 'identifier' ? renamedByUs.get(token.value.toLowerCase()) : undefined;
      if (named !== undefined && named.name !== object.name)
        throw refuse('JD0021', `the source's ${object.type} '${object.name}' names ${named.type} '${named.name}', which SQLite `
          + 'does not rename with a table, so a move would leave the name behind; spell it so the object names tables only');
    }
  }
  for (const object of objects) {
    if (namespaceOfName(object.name) !== undefined)
      throw refuse('JD0021', `the source holds ${object.type}:${object.name}, a name of a namespace's form `
        + `('${namespaceOfName(object.name)}__…'); a source file moves from the default namespace only`);
    if (object.kind !== 'virtual') continue;
    const module = /\bUSING\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(object.sql ?? '')?.[1]?.toLowerCase();
    if (module === undefined || !VIRTUAL_MODULES.includes(module))
      throw refuse('JD0021', `the source's virtual table '${object.name}' uses module '${module ?? '(unread)'}', whose rows `
        + `a move does not carry (it carries ${VIRTUAL_MODULES.join(', ')})`);
    if (module === 'fts5' && /\bcontent\s*=\s*(?:''|"")/i.test(object.sql ?? ''))
      throw refuse('JD0021', `the source's virtual table '${object.name}' is a contentless fts5 table, whose rows `
        + 'read back without their text, so a move cannot carry them');
  }
}

/** The columns a row copy names: every column but a generated or hidden one, and the rowid where
 * the table keeps one under a name no column takes. @param {any} connection @param {string} schema @param {any} object */
async function copyColumns(connection, schema, object) {
  const columns = (await rowsOf(connection, statements.columns(schema, q(object.name))))
    .filter((row) => Number(row.hidden) === 0).map((row) => String(row.name));
  const module = object.kind === 'virtual' ? /\bUSING\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(object.sql ?? '')?.[1]?.toLowerCase() : undefined;
  const keepsRowid = object.kind === 'table' ? !object.withoutRowid : module === 'fts5';
  const taken = new Set(columns.map((name) => name.toLowerCase()));
  const rowid = keepsRowid ? ['rowid', '_rowid_', 'oid'].find((name) => !taken.has(name)) : undefined;
  return [...(rowid === undefined ? [] : [rowid]), ...columns].map(q).join(', ');
}

/**
 * Rename every object of the working copy behind the namespace's prefix
 * (see the module comment), dropping the engine tables {@link DROPPED} names.
 * @param {any} connection @param {string} namespace @param {any[]} objects
 * @returns {Promise<{ renamed: any[], carried: string[], dropped: string[] }>}
 */
async function renameInto(connection, namespace, objects) {
  const renamed = [], carried = [], dropped = [];
  const tables = objects.filter((o) => o.type === 'table' && o.kind !== 'shadow');
  const failed = (/** @type {string} */ what, /** @type {any} */ error) =>
    refuse('JD0021', `the source's schema cannot move into namespace '${namespace}': ${what}: ${error?.message ?? error}`, error);
  await connection.transaction(async (/** @type {any} */ scope) => {
    for (const table of tables) {
      if (DROPPED.includes(table.name)) {
        await scope.exec(`DROP TABLE ${q(table.name)}`);
        dropped.push(table.name);
        continue;
      }
      const to = physicalName(namespace, table.name);
      try { await scope.exec(`ALTER TABLE ${q(table.name)} RENAME TO ${q(to)}`); }
      catch (error) { throw failed(`renaming table '${table.name}'`, error); }
      if (ENGINE_TABLES.has(table.name)) carried.push(table.name);
      renamed.push({ type: table.kind === 'virtual' ? 'virtual table' : 'table', from: table.name, to });
    }
    // each index, trigger and view again under its namespace's name, its text as SQLite rewrote it
    const named = (await objectsOf(scope, 'main'))
      .filter((o) => ['index', 'trigger', 'view'].includes(o.type) && o.sql !== null && !ownsName(namespace, o.name));
    const planned = named.map((object) => {
      const to = physicalName(namespace, object.name);
      const sql = renamedCreate(/** @type {string} */ (object.sql), object.type, object.name, to);
      if (sql === null) throw refuse('JD0021', `the source's ${object.type} '${object.name}' cannot move into namespace `
        + `'${namespace}': its stored text does not name it where SQLite keeps the name`);
      const stray = unspelledName(namespace, sql);
      if (stray !== null) throw refuse('JD0021', `the source's ${object.type} '${object.name}' cannot move into namespace `
        + `'${namespace}': its text names '${stray}', which SQLite does not rename with a table (a view, an index `
        + 'or an object outside the file); spell it so the object names tables only');
      return { ...object, to, sql };
    });
    for (const type of ['trigger', 'view', 'index'])
      for (const object of planned.filter((o) => o.type === type)) await scope.exec(`DROP ${type.toUpperCase()} ${q(object.name)}`);
    for (const type of ['view', 'index', 'trigger'])
      for (const object of planned.filter((o) => o.type === type)) {
        try { await scope.exec(object.sql); }
        catch (error) { throw failed(`creating ${type} '${object.to}'`, error); }
        renamed.push({ type, from: object.name, to: object.to });
      }
    const left = (await objectsOf(scope, 'main')).filter((o) => !ownsName(namespace, o.name));
    if (left.length > 0) throw refuse('JD0021', `the source's ${left[0].type} '${left[0].name}' cannot move into namespace '${namespace}'`);
  }, undefined, 'immediate');
  return { renamed, carried, dropped };
}

/**
 * Copy every object and row of the attached working copy into the target's
 * main schema, inside the caller's transaction, and verify the copy: each
 * table's foreign keys, each object's text and each table's row count.
 * @param {any} scope @param {string} namespace @param {any[]} objects - the working copy's
 * @returns {Promise<Map<string, number>>} each table's rows in the target
 */
async function importInto(scope, namespace, objects) {
  const failed = (/** @type {string} */ why) => refuse('JD0023', `the copy into namespace '${namespace}' was rolled back: ${why}; `
    + 'the target file is as it was');
  await refuseOccupied(scope, namespace);
  const tables = objects.filter((o) => o.type === 'table' && o.kind !== 'shadow');
  for (const table of tables) await scope.exec(/** @type {string} */ (table.sql));
  for (const table of tables) {
    const columns = await copyColumns(scope, WORK, table);
    await scope.exec(`INSERT INTO main.${q(table.name)} (${columns}) SELECT ${columns} FROM ${WORK}.${q(table.name)}`);
  }
  if ((await rowsOf(scope, statements.sequenceExists(WORK))).length > 0) {
    for (const row of await rowsOf(scope, statements.sequences(WORK))) {
      if (!ownsName(namespace, String(row.name))) continue;
      await run(scope, statements.clearSequence(), [row.name]);
      await run(scope, statements.setSequence(), [row.name, row.seq]);
    }
  }
  for (const type of ['index', 'view', 'trigger'])
    for (const object of objects.filter((o) => o.type === type && o.sql !== null)) await scope.exec(object.sql);
  for (const table of tables.filter((t) => t.kind === 'table')) {
    const violations = await rowsOf(scope, statements.foreignKeyCheck(q(table.name)));
    if (violations.length > 0)
      throw failed(`table '${table.name}' holds ${violations.length} row(s) whose foreign key names no row of '${violations[0].parent}'`);
  }
  const held = new Map((await objectsOf(scope, 'main')).map((o) => [o.name, o]));
  for (const object of objects) {
    const have = held.get(object.name);
    // a virtual table's shadow tables are its module's, which spells them as it creates them
    if (have === undefined || have.type !== object.type || have.table !== object.table
      || (object.kind !== 'shadow' && have.sql !== object.sql))
      throw failed(`the target's ${object.type} '${object.name}' is not the working copy's`);
  }
  const counts = new Map();
  for (const table of tables) {
    const count = async (/** @type {string} */ schema) =>
      Number((await rowsOf(scope, `SELECT count(*) AS n FROM ${schema}.${q(table.name)}`))[0]?.n);
    const want = await count(WORK), have = await count('main');
    if (want !== have) throw failed(`table '${table.name}' holds ${have} row(s) where the source holds ${want}`);
    counts.set(table.name, have);
  }
  return counts;
}

/**
 * Move a standalone SQLite file into one namespace of a shared file. See
 * the module comment and MIGRATION-FORMAT §6.3.
 * @param {{ driver: any, path: string, busyTimeout?: number }} source - never written
 * @param {{ driver: any, path: string, busyTimeout?: number }} target - the shared file
 * @param {{ namespace: string, migration: any, baseline: any, model?: any, shadow?: boolean,
 *   shadowDriver?: any, physicalTarget?: any, expressions?: any, registerFunctions?: Function,
 *   compileSchema?: Function, backupPath?: string, runtime?: any }} options - `migration` the
 *   zero-step baseline document the namespace's history starts with; `baseline` and `model`
 *   its model (`model` defaults to `baseline`); `backupPath` where the kept backup goes
 *   (`<source>.before-move-<epoch ms>.db` by default)
 * @returns {Promise<any>} the report
 */
export async function moveIntoNamespace(source, target, options) {
  // a PostgreSQL store's schema is named by its driver, not by a path
  const schemas = [source, target].every((side) => side !== null && typeof side === 'object' && side.path === undefined
    && side.connection === undefined && side.namespace === undefined && typeof side.driver?.open === 'function');
  if (!schemas) {
    checkFileTarget(source, 'moveIntoNamespace() source');
    checkFileTarget(target, 'moveIntoNamespace() target');
  }
  readOptions(options, MOVE_OPTIONS, 'moveIntoNamespace()');
  if (options === undefined || options.namespace === undefined)
    throw new TypeError('moveIntoNamespace() needs { namespace }: the namespace the source moves into');
  const namespace = /** @type {string} */ (checkNamespace(options.namespace, "moveIntoNamespace() option 'namespace'"));
  const migration = options.migration;
  if (migration === null || typeof migration !== 'object' || !Array.isArray(migration.steps) || typeof migration.id !== 'string')
    throw new TypeError('moveIntoNamespace() needs { migration }: the zero-step baseline document the namespace starts its history with');
  if (options.baseline === undefined) throw new TypeError('moveIntoNamespace() needs { baseline }: the model the source holds');
  if (options.backupPath !== undefined && schemas)
    throw new TypeError('moveIntoNamespace() keeps no backup on PostgreSQL: the source is never written and the copy is one transaction');
  if (options.backupPath !== undefined) checkSqliteTargetPath(options.backupPath, 'moveIntoNamespace() backupPath');
  const runtime = resolveRuntime(options.runtime);
  if (migration.steps.length > 0)
    throw refuse('JD0021', `migration '${migration.id}' holds ${migration.steps.length} step(s): a move records a zero-step `
      + 'baseline document (planModelMigration(model, model) or a zero-step physical receipt) and runs no step');
  const model = options.model ?? options.baseline;
  const runOptions = Object.fromEntries(['shadow', 'shadowDriver', 'physicalTarget', 'expressions', 'registerFunctions', 'compileSchema']
    .filter((name) => options[name] !== undefined).map((name) => [name, options[name]]));
  const statusOptions = Object.fromEntries(Object.entries(runOptions).filter(([name]) => !['shadow', 'compileSchema'].includes(name)));
  if (options.runtime !== undefined) {
    runOptions.runtime = options.runtime;
    statusOptions.runtime = options.runtime;
  }
  if (schemas) {
    // the baseline is recorded after the copy commits: a run that cannot record it is refused before
    if (options.shadow !== false && options.shadowDriver === undefined)
      throw new TypeError('moveIntoNamespace() on PostgreSQL records its baseline with { shadow: false } or a shadowDriver');
    return movePostgresNamespace(source, target, { ...options, namespace }, runOptions, statusOptions);
  }

  const workPath = temporaryPathFor(target.path, runtime.random);
  const backupPath = options.backupPath ?? `${source.path}.before-move-${runtime.now()}.db`;
  /** The files this call wrote, removed on a failure; the working copy always. */
  let backupWritten = false, workWritten = false, committed = false;
  /** @type {any} */ let remover = null;
  /** @type {any} */ let targetConnection = null;
  /** Whether the target file was there before the move opened it, which creates it; and whether to remove it again. */
  let targetCreated = false, removeTarget = false;
  /** What the move was doing, for a failure that is not one of its refusals. */
  let phase = 'opening the target';
  try {
    try { await (await target.driver.open(target.path, { readOnly: true })).close(); }
    catch { targetCreated = true; }
    targetConnection = await openSqlite(target);
    // a store that owns the namespace by a lease of its own writes beside the move
    await refuseNamespaceLeases(targetConnection, runtime.now, `a move into namespace '${namespace}'`, [namespace]);
    await refuseOccupied(targetConnection, namespace);
    phase = 'reading the source';
    const sourceConnection = await openSqlite(source, { readOnly: true });
    let sourceObjects;
    try {
      if (await mainFile(sourceConnection) === await mainFile(targetConnection))
        throw refuse('JD0021', 'the source and the target are one file: a move copies a file into another');
      sourceObjects = await objectsOf(sourceConnection, 'main');
      refuseSource(sourceObjects);
      // a store still holding the source's lease keeps writing to it after the copy
      if (sourceObjects.some((o) => o.type === 'table' && o.name === OWNER_TABLE)) {
        const [lease] = await rowsOf(sourceConnection, `SELECT "owner", "expires_at" AS "expiresAt" FROM ${q(OWNER_TABLE)} WHERE "slot" = 1`);
        if (lease !== undefined && Number(lease.expiresAt) > runtime.now())
          throw refuse('JD0021', `'${String(lease.owner)}' holds the source's owner lease until `
            + `${new Date(Number(lease.expiresAt)).toISOString()}: close the store that writes the source, then move it`);
      }
      const files = sourceConnection.backup;
      if (files === null || files === undefined)
        throw refuse('JD0021', "the source's driver declares no backup primitive, which the move copies the source with");
      remover = files;
      // the kept backup never replaces a file
      let existing = null;
      try { existing = await source.driver.open(backupPath, { readOnly: true }); }
      catch { existing = null; }
      if (existing !== null) {
        await existing.close();
        throw refuse('JD0021', `the backup path '${backupPath}' already exists; choose another backupPath`);
      }
      const temporary = temporaryPathFor(backupPath, runtime.random);
      phase = 'backing up the source';
      try {
        await files.copy(temporary, {});
        await files.rename(temporary, backupPath);
      }
      catch (error) {
        await files.remove(temporary);
        throw error;
      }
      backupWritten = true;
    }
    finally { await sourceConnection.close(); }

    // the working copy is the kept backup's copy, so what moves is what was kept
    phase = 'copying the backup into the working copy';
    const backupConnection = await openSqlite({ driver: source.driver, path: backupPath }, { readOnly: true });
    try {
      workWritten = true;
      await backupConnection.backup.copy(workPath, {});
    }
    finally { await backupConnection.close(); }

    phase = 'renaming the working copy\'s objects';
    const work = await openSqlite({ driver: source.driver, path: workPath });
    /** @type {Map<string, number>} */ const sourceRows = new Map();
    let moved;
    try {
      // an index the rename creates again may call the engine's functions, or the host's
      await registerDeriveFunctions(work);
      await options.registerFunctions?.(work);
      for (const object of sourceObjects.filter((o) => o.type === 'table' && o.kind !== 'shadow' && !DROPPED.includes(o.name)))
        sourceRows.set(object.name, Number((await rowsOf(work, `SELECT count(*) AS n FROM main.${q(object.name)}`))[0]?.n));
      moved = await withSettingsOff(work, () => renameInto(work, namespace, sourceObjects));
    }
    finally { await work.close(); }

    // the baseline is recorded on the working copy first: a source of another shape is refused here
    phase = 'recording the baseline on the working copy';
    const recorded = await migrate({ driver: source.driver, path: workPath, namespace }, [migration],
      { baseline: options.baseline, model, ...runOptions });

    let targetRows;
    phase = 'copying into the target';
    // an index or a trigger the copy creates may call the engine's functions, or the host's
    await registerDeriveFunctions(targetConnection);
    await options.registerFunctions?.(targetConnection);
    await run(targetConnection, `ATTACH DATABASE ? AS ${WORK}`, [workPath]);
    try {
      const objects = await objectsOf(targetConnection, WORK);
      targetRows = await withSettingsOff(targetConnection, () =>
        targetConnection.transaction(async (/** @type {any} */ scope) => {
          // read again under the write lock: an owner that opened since the move began holds it off
          await refuseNamespaceLeases(scope, runtime.now, `a move into namespace '${namespace}'`, [namespace]);
          return importInto(scope, namespace, objects);
        }, undefined, 'immediate'));
      committed = true;
    }
    finally { await targetConnection.exec(`DETACH DATABASE ${WORK}`); }

    phase = 'reading the namespace\'s status';
    const status = await migrationStatus({ driver: target.driver, path: target.path, namespace,
      ...(target.busyTimeout === undefined ? {} : { busyTimeout: target.busyTimeout }) }, [migration], { model, ...statusOptions });
    if (status.upToDate !== true || (status.drift ?? null) !== null)
      throw refuse('JD0023', `namespace '${namespace}' does not read as its baseline after the copy `
        + `(${status.drift ?? 'not up to date'}); the namespace was dropped and the target file is as it was`);

    const names = engineNames(namespace);
    return {
      namespace,
      source: source.path,
      target: target.path,
      backupPath,
      baseline: migration.id,
      applied: recorded.applied,
      tables: [...sourceRows].map(([name, rows]) => ({ name, table: physicalName(namespace, name), sourceRows: rows,
        targetRows: targetRows.get(physicalName(namespace, name)) ?? null })),
      renamed: moved.renamed,
      engine: {
        carried: moved.carried.map((name) => physicalName(namespace, name)),
        dropped: moved.dropped,
        recorded: [names.history, names.identity].filter((name) => targetRows.has(name)),
      },
    };
  }
  catch (error) {
    // a failure that is none of the move's refusals is classified as the driver's, under the move's code
    const failure = wrapDriverError(error, { code: 'JD0023', reason: `the move into namespace '${namespace}' failed while ${phase}`
      + `${committed ? '' : '; the target file is as it was'}`, always: true });
    if (committed) {
      try { await dropNamespace(target, namespace); }
      catch (dropError) { throw new AggregateError([failure, dropError], `the move failed after its copy, and dropping namespace '${namespace}' failed too`, { cause: failure }); }
    }
    if (backupWritten) await remover.remove(backupPath);
    // a target file the move created, and that still holds nothing, goes with it
    if (targetCreated && !committed && targetConnection !== null) {
      try { removeTarget = (await rowsOf(targetConnection, statements.catalog('main'))).length === 0; }
      catch { removeTarget = false; }
    }
    throw failure;
  }
  finally {
    const files = targetConnection?.backup;
    await targetConnection?.close();
    if (workWritten && remover !== null) await remover.remove(workPath);
    if (removeTarget && files) await files.remove(target.path);
  }
}

/**
 * Drop every object a named namespace owns, its bookkeeping and its owner
 * lease table included, in one immediate transaction with foreign keys off;
 * never another namespace's object or the default namespace's. A live lease
 * of the namespace refuses the drop (`JD2061`): its owner still writes there.
 * @param {{ driver: any, path: string, busyTimeout?: number }} target
 * @param {string} namespace
 * @returns {Promise<{ namespace: string, dropped: string[] }>} each dropped object as `type:name`
 */
export async function dropNamespace(target, namespace) {
  // a PostgreSQL store's schema is named by its driver, not by a path
  const schema = target !== null && typeof target === 'object' && target.path === undefined && target.connection === undefined
    && typeof target.driver?.open === 'function';
  if (!schema) checkFileTarget(target, 'dropNamespace() target');
  else if (target.namespace !== undefined) throw new TypeError('dropNamespace() target names no namespace: the namespace is an argument of the call');
  if (namespace === undefined) throw new TypeError('dropNamespace() needs a namespace: the default namespace is never dropped');
  checkNamespace(namespace, "dropNamespace() 'namespace'");
  if (schema) return dropPostgresNamespace(target, namespace);
  /** @type {any} */ let connection = null;
  try {
    connection = await openSqlite(target);
    return await withSettingsOff(connection, () => connection.transaction(async (/** @type {any} */ scope) => {
      const held = /** @type {any[]} */ (await readNamespaceLeases(scope, resolveRuntime(undefined).now, [namespace]));
      if (held.length > 0) throw ownedNamespace(namespace, held, 'nothing was dropped');
      const owned = (await objectsOf(scope, 'main')).filter((o) => ownsName(namespace, o.name) && o.kind !== 'shadow' && o.sql !== null);
      const dropped = [];
      for (const type of ['trigger', 'view', 'index', 'table'])
        for (const object of owned.filter((o) => o.type === type)) {
          await scope.exec(`DROP ${type.toUpperCase()} IF EXISTS ${q(object.name)}`);
          dropped.push(`${type}:${object.name}`);
        }
      return { namespace, dropped };
    }, undefined, 'immediate'));
  }
  catch (error) { throw wrapDriverError(error, { code: 'JD0023', reason: `dropping namespace '${namespace}' failed; nothing was dropped`, always: true }); }
  finally { await connection?.close(); }
}
