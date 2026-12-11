//@ts-check
/**
 * @file The Node binding: `node:sqlite` behind the driver contract.
 * The builtin is imported lazily inside `open()` — never at module
 * scope — so this module itself loads under any runtime; on a runtime
 * without `node:sqlite` the open fails with the coded `JD0003`.
 */

import { chain, lazyOpen, openConnection } from '../driver.js';
import { sqliteDialect } from '../dialects/sqlite.js';
import { PRAGMA_NAMES } from '../pragmas.js';
import { busyWaiter } from './busy-wait.js';
import { nativeDatabaseIdentity, pinDatabaseIdentity } from './file-identity.js';
import { mainFileOf, publishSqliteFile, removeSqliteFile } from './snapshot.js';
import { integerColumns, decodeIntegers, decodeRunResult, decodingIterator } from './sqlite-integers.js';

/**
 * Adapt an already-constructed `node:sqlite` `DatabaseSync` (or any
 * object with its shape) into a probed connection. Exported so the
 * adapter is exercisable without the builtin.
 * @param {any} db - A `DatabaseSync`-shaped database
 * @param {{ queueTimeout?: number, busyWait?: number, beforeBusyRetry?: () => void,
 *   backup?: { copy: Function, rename: Function, remove: Function } }} [options]
 *   - `backup` is the online-backup primitive triple (the module-level
 *   `backup()` over this database, plus a rename and a removal); the
 *   connection declares the capability exactly when it is given.
 *   `busyWait` (ms) hands the busy wait to the binding (see
 *   {@link busyWaiter}): given only for a handle the binding opened, never
 *   for one a caller lends, whose engine wait stays the caller's;
 *   `beforeBusyRetry` runs before each of its retries
 * @returns {any} a Connection, or a promise of one
 */
export function adaptNodeDatabase(db, options) {
  const waiter = typeof options?.busyWait === 'number' && typeof db.isTransaction === 'boolean'
    ? busyWaiter({ exec: (sql) => db.exec(sql), inTransaction: () => db.isTransaction }, options.busyWait, options.beforeBusyRetry) : null;
  /** @type {<T>(fn: () => T) => T} */
  const guarded = waiter === null ? (fn) => fn() : waiter.run;
  /** @type {(iterator: Iterator<any>, sql: string) => Iterator<any>} */
  const cursor = waiter === null ? (iterator) => iterator : waiter.cursor;
  const raw = {
    ...(options?.backup !== undefined ? { backup: options.backup } : undefined),
    /** @param {string} sql */
    exec: waiter === null ? (sql) => db.exec(sql) : waiter.exec,
    /** @param {string} sql */
    prepare: (sql) => {
      const own = waiter?.pragma(sql) ?? null;
      if (own !== null) return own;
      // a preparation that reads the schema meets a busy file as a statement does
      const statement = guarded(() => db.prepare(sql));
      /** @type {<T>(fn: () => T) => T} */
      const call = waiter === null ? (fn) => fn() : waiter.calls(sql);
      // node:sqlite refuses every integer past ±(2^53 - 1), even one a
      // double holds exactly: a statement with a column that can hand one
      // back reads integers as bigints, which the shared decoder turns into
      // the numbers they are (or refuses as node:sqlite does); a statement
      // whose columns cannot reads as it always did, at no cost
      const names = typeof statement.columns === 'function' ? integerColumns(statement.columns()) : [];
      if (names.length === 0) {
        return {
          run: (params = []) => call(() => statement.run(...params)),
          get: (params = []) => call(() => statement.get(...params)),
          all: (params = []) => call(() => statement.all(...params)),
          iterate: (params = []) => cursor(statement.iterate(...params), sql),
        };
      }
      statement.setReadBigInts(true);
      return {
        run: (params = []) => decodeRunResult(call(() => statement.run(...params))),
        get: (params = []) => decodeIntegers(call(() => statement.get(...params)), names),
        all: (params = []) => {
          const rows = call(() => statement.all(...params));
          for (let i = 0; i < rows.length; i++) decodeIntegers(rows[i], names);
          return rows;
        },
        iterate: (params = []) => decodingIterator(cursor(statement.iterate(...params), sql), names),
      };
    },
    close: () => db.close(),
    transactionState: () => typeof db.isTransaction === 'boolean' ? db.isTransaction : null,
    // each optional primitive is exposed only when the HANDLE has it, so
    // a substitute that carries less than `node:sqlite` reports less —
    // a declared capability the handle cannot honour is a TypeError at
    // the first call instead of a `false` the planner can read
    ...(typeof db.function === 'function'
      ? { registerFunction: (name, options, fn) => db.function(name, options, fn) } : undefined),
    ...(typeof db.aggregate === 'function'
      ? { registerAggregate: (name, spec) => db.aggregate(name, spec) } : undefined),
    ...(typeof db.createSession === 'function'
      ? { session: (table) => (table === undefined
        ? db.createSession() : db.createSession({ table })) } : undefined),
  };
  return openConnection(raw, {
    dialect: sqliteDialect,
    synchronous: true,
    queueTimeout: options?.queueTimeout,
    declared: {
      sessions: true,
      userFunctions: true,
      deterministicIndexableFunctions: true,
      aggregateFunctions: true,
      // every configuration pragma of the closed set: a core SQLite
      // library applies them all, and the read-back catches a build
      // that compiled one out
      pragmas: PRAGMA_NAMES,
      backup: options?.backup !== undefined,
    },
  });
}

/**
 * Construct and adapt the database from a loaded `node:sqlite` module.
 * The seam {@link nodeDriver} feeds through `lazyOpen`; exported so the
 * whole open path runs under any runtime with a substitute module.
 * @param {any} mod - The `node:sqlite` module (or a substitute)
 * @param {string} path
 * @param {{ timeout?: number, readOnly?: boolean,
 *   queueTimeout?: number, beforeBusyRetry?: () => void }} [options]
 * @returns {any}
 */
export function fromNodeModule(mod, path, options) {
  /** @type {any} */
  const open = {};
  if (options?.timeout !== undefined) open.timeout = options.timeout;
  if (options?.readOnly === true) open.readOnly = true;
  const db = Object.keys(open).length > 0
    ? new mod.DatabaseSync(path, open)
    : new mod.DatabaseSync(path);
  // the online-backup primitives: the module's own `backup()` over this
  // database, and the shared SQLite-file publication (which refuses a
  // target colliding with this database's own files) and removal, whose
  // file system is imported lazily on first use, never at module scope,
  // for the same reason the builtin itself is
  const backup = typeof mod.backup === 'function'
    ? {
      copy: (target, backupOptions) => mod.backup(db, target, backupOptions),
      rename: (from, to) => publishSqliteFile(from, to, mainFileOf(db)),
      remove: removeSqliteFile,
    }
    : undefined;
  // the handle is this binding's own: it owns the busy wait too
  const busyWait = options?.readOnly === true ? undefined : options?.timeout ?? 0;
  return adaptNodeDatabase(db, { ...options, ...(backup === undefined ? {} : { backup }),
    ...(busyWait === undefined ? {} : { busyWait }) });
}

/**
 * The Node driver: `{ name, dialect, open }` over `node:sqlite`.
 * @returns {any}
 */
export function nodeDriver() {
  return Object.freeze({
    name: 'node-sqlite',
    supportsSharedReads: false,
    dialect: sqliteDialect,
    databaseIdentity: nativeDatabaseIdentity,
    /**
     * @param {string} path
     * @param {{ timeout?: number, readOnly?: boolean,
     *   queueTimeout?: number }} [options]
     * @returns {Promise<any>}
     */
    open: (path, options) => chain(lazyOpen('node:sqlite',
      "the Node SQLite binding ('node:sqlite') is unavailable on this runtime",
      fromNodeModule, [path, options]), pinDatabaseIdentity),
  });
}

export { snapshotDatabase } from './snapshot.js';

export {
  readDocuments, readJsonDocuments, readJsonlDocuments, readCollectionBundle,
  openAtomicTarget, openStreamTarget, openNullTarget,
  formatOf, DOCUMENT_FORMATS,
} from '../document-files.js';
