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
const BEGINS = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|SAVEPOINT\s+"?[A-Za-z_][A-Za-z0-9_]*"?)\s*;?\s*$/i;

/**
 * The busy wait of a handle this binding opened. SQLite's own busy
 * handler sleeps on a lengthening timer (up to 100 ms a sleep) and keeps
 * no queue, so a writer among several processes on one file can lose the
 * lock to the others for seconds. Outside a transaction a statement that
 * met a busy file did nothing, so the binding retries it itself after a
 * random 0-2 ms, until `busy_timeout` has passed since the first refusal,
 * and the engine waits nothing there. Inside a transaction the engine
 * keeps the whole wait, since a statement there cannot be retried alone.
 * @param {any} db - a `DatabaseSync` whose `isTransaction` is a boolean
 * @param {number} initial - the wait the handle was opened with (ms)
 */
function busyWaiter(db, initial) {
  let wait = initial;
  /** @type {number | null} what the engine was last told */
  let engine = null;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const settle = () => {
    const want = db.isTransaction ? wait : 0;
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
        if (deadline < 0) deadline = now + wait;
        if (now >= deadline) throw error;
        Atomics.wait(pause, 0, 0, Math.random() * 2);
      }
    }
  };
  return {
    run,
    /** @param {string} sql */
    exec: (sql) => {
      const set = BUSY_SET.exec(sql);
      if (set !== null) { wait = Number(set[1]); settle(); return undefined; }
      // a transaction's start is one statement and safe to retry; any
      // other script may have committed a statement before the one refused,
      // so outside a transaction the engine waits for it, as it always did
      if (db.isTransaction || BEGINS.test(sql)) return run(() => db.exec(sql));
      db.exec(sqliteDialect.pragma.set('busy_timeout', wait));
      engine = wait;
      try { return db.exec(sql); }
      finally { settle(); }
    },
    /** A statement over the wait itself, or null for any other SQL.
     * @param {string} sql */
    pragma: (sql) => {
      const set = BUSY_SET.exec(sql);
      if (set !== null) {
        const apply = () => { wait = Number(set[1]); settle(); return { changes: 0, lastInsertRowid: 0 }; };
        return { run: apply, get: () => { apply(); return undefined; }, all: () => { apply(); return []; },
          iterate: () => { apply(); return [][Symbol.iterator](); }, columns: () => [] };
      }
      if (!BUSY_READ.test(sql)) return null;
      const row = () => ({ timeout: wait });
      return { run: () => ({ changes: 0, lastInsertRowid: 0 }), get: row, all: () => [row()],
        iterate: () => [row()][Symbol.iterator](), columns: () => [{ name: 'timeout' }] };
    },
  };
}

/**
 * Adapt an already-constructed `node:sqlite` `DatabaseSync` (or any
 * object with its shape) into a probed connection. Exported so the
 * adapter is exercisable without the builtin.
 * @param {any} db - A `DatabaseSync`-shaped database
 * @param {{ queueTimeout?: number, busyWait?: number,
 *   backup?: { copy: Function, rename: Function, remove: Function } }} [options]
 *   - `backup` is the online-backup primitive triple (the module-level
 *   `backup()` over this database, plus a rename and a removal); the
 *   connection declares the capability exactly when it is given.
 *   `busyWait` (ms) hands the busy wait to the binding (see
 *   {@link busyWaiter}): given only for a handle the binding opened, never
 *   for one a caller lends, whose engine wait stays the caller's
 * @returns {any} a Connection, or a promise of one
 */
export function adaptNodeDatabase(db, options) {
  const waiter = typeof options?.busyWait === 'number' && typeof db.isTransaction === 'boolean'
    ? busyWaiter(db, options.busyWait) : null;
  /** @type {<T>(fn: () => T) => T} */
  const guarded = waiter === null ? (fn) => fn() : waiter.run;
  const raw = {
    ...(options?.backup !== undefined ? { backup: options.backup } : undefined),
    /** @param {string} sql */
    exec: waiter === null ? (sql) => db.exec(sql) : waiter.exec,
    /** @param {string} sql */
    prepare: (sql) => {
      const own = waiter?.pragma(sql) ?? null;
      if (own !== null) return own;
      const statement = db.prepare(sql);
      // node:sqlite refuses every integer past ±(2^53 - 1), even one a
      // double holds exactly: a statement with a column that can hand one
      // back reads integers as bigints, which the shared decoder turns into
      // the numbers they are (or refuses as node:sqlite does); a statement
      // whose columns cannot reads as it always did, at no cost
      const names = typeof statement.columns === 'function' ? integerColumns(statement.columns()) : [];
      // a cursor is not retried: its first step may come long after the call
      if (names.length === 0) {
        return {
          run: (params = []) => guarded(() => statement.run(...params)),
          get: (params = []) => guarded(() => statement.get(...params)),
          all: (params = []) => guarded(() => statement.all(...params)),
          iterate: (params = []) => statement.iterate(...params),
        };
      }
      statement.setReadBigInts(true);
      return {
        run: (params = []) => decodeRunResult(guarded(() => statement.run(...params))),
        get: (params = []) => decodeIntegers(guarded(() => statement.get(...params)), names),
        all: (params = []) => {
          const rows = guarded(() => statement.all(...params));
          for (let i = 0; i < rows.length; i++) decodeIntegers(rows[i], names);
          return rows;
        },
        iterate: (params = []) => decodingIterator(statement.iterate(...params), names),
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
 *   queueTimeout?: number }} [options]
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
