//@ts-check
/**
 * @file The Node binding: `node:sqlite` behind the driver contract.
 * The builtin is imported lazily inside `open()` — never at module
 * scope — so this module itself loads under any runtime; on a runtime
 * without `node:sqlite` the open fails with the coded `JD0003`.
 */

import { chain, lazyOpen, openConnection } from '../driver.js';
import { isSqliteBusy } from '../errors.js';
import { sqliteDialect } from '../dialects/sqlite.js';
import { PRAGMA_NAMES } from '../pragmas.js';
import { nativeDatabaseIdentity, pinDatabaseIdentity } from './file-identity.js';
import { mainFileOf, publishSqliteFile, removeSqliteFile } from './snapshot.js';
import { integerColumns, decodeIntegers, decodeRunResult, decodingIterator } from './sqlite-integers.js';

/** `PRAGMA busy_timeout = N` and its read, exactly as one statement each:
 * on a handle this binding opened they set and answer the wait it owns. */
const BUSY_SET = /^\s*PRAGMA\s+busy_timeout\s*=\s*(\d+)\s*;?\s*$/i;
const BUSY_READ = /^\s*PRAGMA\s+busy_timeout\s*;?\s*$/i;
/** A transaction's start: `BEGIN [DEFERRED|IMMEDIATE|EXCLUSIVE]` or a first `SAVEPOINT`, alone. */
/** A checkpoint: in its waiting modes it meets a busy file inside the
 * engine and answers `busy` in its row, never as an error to retry. */
const CHECKPOINT = /^\s*PRAGMA\s+(?:"?[A-Za-z_][A-Za-z0-9_]*"?\s*\.\s*)?wal_checkpoint\b/i;
/** SQL that may write: a cursor over it commits at its last step. */
const WRITES = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const BEGINS = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|SAVEPOINT\s+"?[A-Za-z_][A-Za-z0-9_]*"?)\s*;?\s*$/i;

/**
 * The busy wait of a handle this binding opened. SQLite's own busy
 * handler sleeps on a lengthening timer (up to 100 ms a sleep) and keeps
 * no queue, so a writer among several processes on one file can lose the
 * lock to the others for seconds. Outside a transaction a statement that
 * met a busy file did nothing, so the binding retries it in bursts of at
 * most 1 ms, then sleeps a random 0-2 ms between bursts, until
 * `busy_timeout` has passed since the first refusal. The burst still samples
 * short lock-release windows when the OS rounds sleeps up to a clock tick,
 * and the engine waits nothing there; a preparation and a cursor's first
 * step wait the same way. Inside a transaction the engine keeps the whole
 * wait, since a statement there cannot be retried alone; so does a script,
 * a checkpoint, and a cursor that may write, from its first step to its
 * last, since the commit at its last step comes after rows were handed out.
 * `beforeRetry` runs before each retry and may refuse it by throwing — a
 * store that heeds a migration's notice reads the notice there once its
 * last read is old; a statement it runs meets no hook of its own.
 * @param {any} db - a `DatabaseSync` whose `isTransaction` is a boolean
 * @param {number} initial - the wait the handle was opened with (ms)
 * @param {(() => void) | undefined} beforeRetry
 */
function busyWaiter(db, initial, beforeRetry) {
  let wait = initial;
  /** @type {number | null} what the engine was last told */
  let engine = null;
  /** how many calls and cursors run under the engine's wait right now */
  let held = 0;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  /** Whether the hook is running: its own statements retry without it. */
  let hooked = false;
  const settle = () => {
    const want = db.isTransaction || held > 0 ? wait : 0;
    if (engine !== want) { db.exec(sqliteDialect.pragma.set('busy_timeout', want)); engine = want; }
  };
  settle();
  /** @template T @param {() => T} fn @returns {T} */
  const run = (fn) => {
    if (db.isTransaction) {
      try { return fn(); }
      finally { settle(); }
    }
    let deadline = -1;
    let retryUntil = 0;
    for (;;) {
      try {
        const out = fn();
        settle();
        return out;
      }
      catch (error) {
        // a statement refused busy outside a transaction left nothing behind
        if (!isSqliteBusy(error) || db.isTransaction) throw error;
        const now = Date.now();
        if (deadline < 0) { deadline = now + wait; retryUntil = performance.now() + 1; }
        if (now >= deadline) throw error;
        if (performance.now() >= retryUntil) {
          Atomics.wait(pause, 0, 0, Math.random() * 2);
          retryUntil = performance.now() + 1;
        }
        if (beforeRetry !== undefined && !hooked) {
          hooked = true;
          try { beforeRetry(); }
          finally { hooked = false; }
        }
      }
    }
  };
  /** @template T @param {() => T} fn @returns {T} */
  const owned = (fn) => {
    held++;
    settle();
    try { return fn(); }
    finally { held--; settle(); }
  };
  return {
    run,
    /** How a statement over `sql` runs: under the binding's retry, or a
     * checkpoint under the engine's wait. @param {string} sql */
    calls: (sql) => (CHECKPOINT.test(sql) ? owned : run),
    /**
     * A cursor over `sql`. One that only reads waits at its first step as
     * a statement does: a refused first step read nothing and the engine
     * steps it again from the start; once it has stepped it holds its read
     * and steps on without a wait. One that may write, or checkpoints, runs
     * under the engine's wait from its first step until it is done, ended,
     * or fails; a cursor dropped unfinished leaves the engine waiting, as
     * it did before the binding waited.
     * @param {Iterator<any>} iterator @param {string} sql
     */
    cursor: (iterator, sql) => {
      const engineWaits = WRITES.test(sql) || CHECKPOINT.test(sql);
      /** 0 not stepped, 1 stepping under the engine's wait, 2 waits no more */
      let state = 0;
      const finish = () => {
        if (state === 1) { held--; settle(); }
        state = 2;
      };
      const cursor = {
        next: () => {
          if (state === 2) return iterator.next();
          if (!engineWaits) {
            try { return run(() => iterator.next()); }
            finally { state = 2; }
          }
          if (state === 0) { state = 1; held++; settle(); }
          try {
            const step = iterator.next();
            if (step.done === true) finish();
            return step;
          }
          catch (error) { finish(); throw error; }
        },
        /** @param {any} [value] */
        return: (value) => { finish(); return iterator.return?.(value) ?? { done: true, value }; },
      };
      return cursor;
    },
    /** @param {string} sql */
    exec: (sql) => {
      const set = BUSY_SET.exec(sql);
      if (set !== null) { wait = Number(set[1]); settle(); return undefined; }
      // a transaction's start is one statement and safe to retry; any
      // other script may have committed a statement before the one refused,
      // so outside a transaction the engine waits for it, as it always did
      if (db.isTransaction || BEGINS.test(sql)) return run(() => db.exec(sql));
      return owned(() => db.exec(sql));
    },
    /** A statement over the wait itself, or null for any other SQL.
     * @param {string} sql */
    pragma: (sql) => {
      const set = BUSY_SET.exec(sql);
      if (set !== null) {
        const apply = () => { wait = Number(set[1]); settle(); return { changes: 0, lastInsertRowid: 0 }; };
        return { run: apply, get: () => { apply(); return undefined; }, all: () => { apply(); return []; },
          iterate: () => { apply(); return [][Symbol.iterator](); } };
      }
      if (!BUSY_READ.test(sql)) return null;
      const row = () => ({ timeout: wait });
      return { run: () => ({ changes: 0, lastInsertRowid: 0 }), get: row, all: () => [row()],
        iterate: () => [row()][Symbol.iterator]() };
    },
  };
}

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
    ? busyWaiter(db, options.busyWait, options.beforeBusyRetry) : null;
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
