//@ts-check
/**
 * @file The Bun binding: `bun:sqlite` behind the driver contract. The
 * builtin is imported lazily inside `open()` — never at module scope —
 * so this module itself loads under any runtime; on a runtime that
 * cannot resolve `bun:` specifiers the open fails with the coded
 * `JD0003`.
 *
 * Probed reality this binding declares rather than papers over:
 * `bun:sqlite`'s `Database` exposes no `function`, no `aggregate` and
 * no `createSession` — on Bun the UDF hatch does not exist and there
 * is no session-based change capture. The capability table says so.
 *
 * What it DOES expose is a native lazy row iterator, forwarded below.
 * Without it the driver's generic fallback composes a cursor over
 * `all()`, which materialises every row first — so a query that streams
 * on Node would spike memory in a compiled Bun binary, on the same code
 * and the same data. A cursor that is not lazy is not a cursor.
 *
 * A backup copies pages through SQLite's online backup on a dedicated
 * read-only `node:sqlite` connection to the same file — Bun ships it on
 * the same SQLite library — inside a worker: Bun's `backup()` runs every
 * step before it returns, so the copy holds the worker's thread, never
 * the caller's. It reports progress between steps, and an abort or a
 * passed deadline stops it between pages, whatever raised it — a timer
 * and an I/O callback run while it copies. A database without a file
 * (memory, temporary), a runtime without `node:sqlite`, and a
 * `bun:sqlite` on another SQLite library than `node:sqlite`'s copy with
 * one `VACUUM INTO` instead, on the calling thread: no progress, free
 * pages dropped.
 */

import { chain, lazyOpen, openConnection } from '../driver.js';
import { sqliteDialect } from '../dialects/sqlite.js';
import { PRAGMAS, PRAGMA_NAMES } from '../pragmas.js';
import { copyBunDatabase, mainFileOf, publishSqliteFile, removeSqliteFile } from './snapshot.js';
import { busyWaiter } from './busy-wait.js';
import { nativeDatabaseIdentity, pinDatabaseIdentity } from './file-identity.js';
import { decodeIntegers, decodeRunResult } from './sqlite-integers.js';
export { snapshotDatabase } from './snapshot.js';

/**
 * Adapt an already-constructed `bun:sqlite` `Database` (or any object
 * with its shape) into a probed connection. Exported so the adapter is
 * exercisable without the builtin.
 * @param {any} db - A Bun `Database`-shaped database
 * @param {{ queueTimeout?: number, busyWait?: number, beforeBusyRetry?: () => void, backup?: any }} [options] -
 *   `busyWait` (ms) hands the busy wait to the binding ({@link busyWaiter}):
 *   given only for a handle the binding opened, never for one a caller
 *   lends, whose engine wait stays the caller's; `beforeBusyRetry` runs
 *   before each of its retries
 * @returns {any} a Connection, or a promise of one
 */
export function adaptBunDatabase(db, options) {
  const waiter = typeof options?.busyWait === 'number' && typeof db.inTransaction === 'boolean'
    ? busyWaiter({ exec: (sql) => db.run(sql), inTransaction: () => db.inTransaction }, options.busyWait, options.beforeBusyRetry) : null;
  /** @type {<T>(fn: () => T) => T} */
  const guarded = waiter === null ? (fn) => fn() : waiter.run;
  /**
   * The native cursor of a statement, waiting as the binding does: Bun's
   * iterator is done once a step throws, so a first step a busy file refused
   * is taken again on an iterator of its own.
   * @param {() => Iterator<any>} start @param {string} sql @returns {Iterable<any>}
   */
  const cursor = (start, sql) => {
    let rows = start();
    if (waiter === null) return /** @type {any} */ (rows);
    let stepped = false;
    return waiter.cursor({
      next: () => {
        if (stepped) return rows.next();
        try {
          const step = rows.next();
          stepped = true;
          return step;
        }
        catch (error) { rows = start(); throw error; }
      },
      return: (value) => rows.return?.(value) ?? { done: true, value },
    }, sql);
  };
  // bun:sqlite hands an integer past ±(2^53 - 1) back as the nearest double
  // without a word: every statement reads integers as bigints, which the
  // shared decoder turns into the numbers they are, or refuses as
  // node:sqlite refuses one. Bun names a statement's columns before it runs
  // but declares their types only after, so every column is decoded.
  /** @param {any} statement */
  const exactIntegers = (statement) => {
    if (typeof statement.safeIntegers === 'function') statement.safeIntegers(true);
    return statement;
  };
  /** @param {any} statement @returns {string[]} */
  const columnNamesOf = (statement) => (Array.isArray(statement.columnNames) ? statement.columnNames : []);
  // Bun closes its query cache, but prepare() creates uncached statements
  // that keep the SQLite file open until finalized. Track only weak
  // references: a long-lived connection must not retain every past query.
  /** @type {Set<WeakRef<any>>} */
  const statements = new Set();
  const collected = new FinalizationRegistry((ref) => statements.delete(ref));
  let changesStatement;
  const raw = {
    // the copy reads the wait off the handle, and may run on it
    ...(!options?.backup ? {} : { backup: waiter === null ? options.backup
      : { ...options.backup, copy: (/** @type {any[]} */ ...args) => waiter.during(() => options.backup.copy(...args)) } }),
    /** @param {string} sql */
    exec: waiter === null ? (sql) => db.run(sql) : waiter.exec,
    /** @param {string} sql */
    prepare: (sql) => {
      const own = waiter?.pragma(sql) ?? null;
      if (own !== null) return own;
      // a preparation that reads the schema meets a busy file as a statement does
      const statement = exactIntegers(guarded(() => db.prepare(sql)));
      /** @type {<T>(fn: () => T) => T} */
      const call = waiter === null ? (fn) => fn() : waiter.calls(sql);
      /** @type {WeakRef<any> | null} */
      let ref = null;
      if (typeof statement.finalize === 'function') {
        ref = new WeakRef(statement);
        statements.add(ref);
        collected.register(statement, ref, ref);
      }
      const names = columnNamesOf(statement);
      return {
        // the release a one-use statement ends with (an explain's plan, a
        // scan check's): Bun has no reset, and an EXPLAIN it read to the
        // end still counts as active, which keeps the connection's read
        // transaction open past every later statement, so the store reads
        // the snapshot it took then and a rollback journal's writer beside
        // it is refused busy. Finalizing ends it
        finalize: () => {
          if (ref !== null) {
            statements.delete(ref);
            collected.unregister(ref);
          }
          statement.finalize?.();
        },
        run: (params = []) => {
          const result = decodeRunResult(call(() => statement.run(...params)));
          // Bun's result can include trigger side effects. The driver
          // contract counts the data statement's own affected rows.
          changesStatement ??= db.prepare('SELECT changes() AS changes');
          return { ...result, changes: changesStatement.get().changes };
        },
        // the driver contract says a missing row reads UNDEFINED;
        // bun:sqlite answers null — normalize at the seam, or every
        // create-or-verify and absence check misfires
        get: (params = []) => decodeIntegers(call(() => statement.get(...params)) ?? undefined, names),
        all: (params = []) => {
          const rows = call(() => statement.all(...params));
          for (let i = 0; i < rows.length; i++) decodeIntegers(rows[i], names);
          return rows;
        },
        // the native lazy iterator when this build has one; the
        // driver-level wrapper composes one over `all` when it does not,
        // and `iterate` stays absent here so that fallback is reached
        ...(typeof statement.iterate === 'function'
          ? { *iterate(params = []) {
            // Bun's iterator.return() does not reset the native statement.
            // Give each cursor its own statement and finalize on every exit;
            // cached queries and concurrent cursors remain independently usable.
            const cursorStatement = exactIntegers(guarded(() => db.prepare(sql)));
            try { for (const row of cursor(() => cursorStatement.iterate(...params), sql)) yield decodeIntegers(row, names); }
            finally { cursorStatement.finalize?.(); }
          } }
          : undefined),
      };
    },
    close: () => {
      const errors = [];
      try { changesStatement?.finalize?.(); }
      catch (error) { errors.push(error); }
      for (const ref of statements) {
        collected.unregister(ref);
        try {
          ref.deref()?.finalize();
        }
        catch (error) {
          errors.push(error);
        }
      }
      statements.clear();
      try {
        // Weak targets can disappear before their native statements drain.
        // Immediate close finalizes those statements at the database owner.
        db.close(true);
      }
      catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(errors, 'finalizing Bun statements and closing the database failed');
    },
    // true inside BEGIN and inside a bare SAVEPOINT alike
    transactionState: () => (typeof db.inTransaction === 'boolean' ? db.inTransaction : null),
  };
  return openConnection(raw, {
    dialect: sqliteDialect,
    synchronous: true,
    queueTimeout: options?.queueTimeout,
    declared: {
      backup: options?.backup !== undefined,
      sessions: false,
      userFunctions: false,
      deterministicIndexableFunctions: false,
      aggregateFunctions: false,
      // the configuration pragmas are the library's, not the binding's:
      // bun:sqlite applies every one of the closed set
      pragmas: PRAGMA_NAMES,
    },
  });
}

/**
 * Construct and adapt the database from a loaded `bun:sqlite` module.
 * Exported so the whole open path runs under any runtime with a
 * substitute module.
 * @param {any} mod - The `bun:sqlite` module (or a substitute)
 * @param {string} path
 * @param {{ timeout?: number, readOnly?: boolean, queueTimeout?: number, beforeBusyRetry?: () => void }} [options]
 * @returns {any}
 */
export function fromBunModule(mod, path, options) {
  const timeout = options?.timeout === undefined ? undefined
    : PRAGMAS.busyTimeout.normalize(options.timeout, 'timeout');
  const db = options?.readOnly === true ? new mod.Database(path, { readonly: true }) : new mod.Database(path);
  // the handle is this binding's own: it owns the busy wait too. Where the
  // engine keeps it, Bun has no constructor option for it: it is set before
  // probing; adapting a caller-owned handle preserves its settings
  const busyWait = options?.readOnly === true || typeof db.inTransaction !== 'boolean' ? undefined : timeout ?? 0;
  if (busyWait === undefined && timeout !== undefined) {
    try { db.run(sqliteDialect.pragma.set('busy_timeout', timeout)); }
    catch (error) { db.close(); throw error; }
  }
  // the backup copies on a connection of its own (`snapshot`: the store
  // holds its gate for the whole copy, which is therefore point-in-time);
  // publication refuses a target colliding with this database's own files
  const backup = {
    snapshot: true,
    copy: (target, copyOptions) => copyBunDatabase(db, target, copyOptions),
    rename: (from, to) => publishSqliteFile(from, to, mainFileOf(db)),
    remove: removeSqliteFile,
  };
  return adaptBunDatabase(db, { ...options, backup, ...(busyWait === undefined ? {} : { busyWait }) });
}

/**
 * The Bun driver: `{ name, dialect, open }` over `bun:sqlite`.
 * @returns {any}
 */
export function bunDriver() {
  return Object.freeze({
    name: 'bun-sqlite',
    supportsSharedReads: false,
    dialect: sqliteDialect,
    databaseIdentity: nativeDatabaseIdentity,
    /**
     * @param {string} path
     * @param {{ timeout?: number, readOnly?: boolean, queueTimeout?: number }} [options]
     * @returns {Promise<any>}
     */
    open: (path, options) => chain(lazyOpen('bun:sqlite',
      "the Bun SQLite binding ('bun:sqlite') is unavailable on this runtime",
      fromBunModule, [path, options]), pinDatabaseIdentity),
  });
}
