//@ts-check
/**
 * @file The wasm binding: an INJECTED handle behind the driver
 * contract. This module imports no runtime builtin at all — the host
 * (a browser, a worker) supplies the SQLite build, and this driver
 * only adapts it. Every handle method may return a value or a promise;
 * a main-thread OPFS-backed build is asynchronous and that is exactly
 * why the public store surface is.
 *
 * The injected contract:
 *
 *   handle = {
 *     open(path, options) -> raw | Promise<raw>,
 *     synchronous?: boolean,           // default false
 *     declares?: { userFunctions?, deterministicIndexableFunctions?,
 *                  sessions?,          // default all false
 *                  pragmas?,           // default: the whole closed set
 *                  maintenance? }      // default: all four operations
 *   }
 *   raw = { exec(sql), prepare(sql) -> { run, get, all, iterate? },
 *           close(), registerFunction?, registerAggregate?, session? }
 *
 * Capability truth still comes from the probe: whatever the handle
 * declares is intersected with what the loaded library actually
 * compiled in.
 *
 * `sqlite3Handle` also corrects the SAH-pool OPFS VFS's reserved-lock
 * answer before the database runs its first statement, so a rollback
 * journal left by a worker terminated mid-transaction is rolled back on
 * the next writable open instead of leaving that transaction's
 * half-written pages in the file (`wasm-reserved-lock.js`).
 */

import { chain, openConnection } from '../driver.js';
import { sqliteDialect } from '../dialects/sqlite.js';
import { DbCompileError } from '../errors.js';
import { PRAGMA_NAMES } from '../pragmas.js';
import { adaptOo1Database } from './wasm-oo1.js';
import { correctReservedLockHint } from './wasm-reserved-lock.js';
export { adaptOo1Database } from './wasm-oo1.js';

/**
 * Build the injected HANDLE from a loaded sqlite3 module — the
 * recipe: the host loads the wasm build and picks the database class
 * (`sqlite3.oo1.DB` for `:memory:`, the SAH-pool util's `OpfsSAHPoolDb`
 * for OPFS persistence), and this package only adapts it.
 *
 * A database on the SAH-pool OPFS VFS gets that VFS's reserved-lock
 * answer corrected before its first statement, so the hot journal a
 * terminated worker leaves is rolled back on the next writable open; a
 * read-only open, and every other database, is opened exactly as the
 * class opens it.
 *
 * Session support is observed by creating, attaching, reading and deleting
 * a disposable session on the opened database. A missing or failed API
 * leaves the journal fallback available with a named capability reason.
 * @param {any} sqlite3 - the loaded sqlite3 module
 * @param {{ DbClass?: any }} [handleOptions] - the database class to
 *   construct (default `sqlite3.oo1.DB`)
 * @returns {any} a handle for {@link wasmDriver}
 */
export function sqlite3Handle(sqlite3, handleOptions) {
  if (sqlite3 === null || typeof sqlite3 !== 'object'
    || typeof sqlite3?.oo1?.DB !== 'function') {
    throw new DbCompileError('JD0003',
      'sqlite3Handle needs a loaded sqlite3 module exposing oo1.DB');
  }
  const DbClass = handleOptions?.DbClass ?? sqlite3.oo1.DB;
  return {
    synchronous: true,
    declares: {
      userFunctions: true,
      deterministicIndexableFunctions: true,
      sessions: true,
    },
    /**
     * @param {string} path
     * @param {{ readOnly?: boolean }} [options]
     */
    open: (path, options) => {
      const db = new DbClass(path ?? ':memory:', options?.readOnly === true ? 'r' : 'c');
      correctReservedLockHint(sqlite3, db);
      return adaptOo1Database(sqlite3, db);
    },
  };
}

/**
 * The wasm driver over an injected handle.
 * @param {any} handle - The host-supplied SQLite handle (see the file
 *   header for the contract)
 * @returns {any}
 */
export function wasmDriver(handle) {
  if (handle === null || typeof handle !== 'object'
    || typeof handle.open !== 'function') {
    throw new DbCompileError('JD0003',
      'wasmDriver needs an injected handle exposing open(path, options)');
  }
  return Object.freeze({
    name: 'wasm-sqlite',
    supportsSharedReads: false,
    dialect: sqliteDialect,
    /**
     * @param {string} path
     * @param {any} [options]
     * @returns {any}
     */
    open: (path, options) => chain(handle.open(path, options), (raw) =>
      openConnection(raw, {
        dialect: sqliteDialect,
        synchronous: handle.synchronous === true,
        queueTimeout: options?.queueTimeout,
        declared: {
          sessions: handle.declares?.sessions === true,
          userFunctions: handle.declares?.userFunctions === true,
          deterministicIndexableFunctions:
            handle.declares?.deterministicIndexableFunctions === true,
          aggregateFunctions: handle.declares?.aggregateFunctions === true,
          // a handle that knows its build narrows the set; the default
          // is the whole closed set, because the pragmas are the
          // library's and the read-back refuses one a build lacks
          pragmas: handle.declares?.pragmas ?? PRAGMA_NAMES,
          maintenance: handle.declares?.maintenance,
        },
      })),
  });
}

export { indexedDbSnapshotHandle, openSnapshotStorage } from './indexeddb-snapshot.js';
