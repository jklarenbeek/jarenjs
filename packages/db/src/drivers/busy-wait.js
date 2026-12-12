//@ts-check
/**
 * @file The busy wait the Node and Bun bindings own: how a statement a busy
 * file refused outside a transaction is retried on the store's thread.
 */

import { isSqliteBusy } from '../errors.js';
import { sqliteDialect } from '../dialects/sqlite.js';

/** `PRAGMA busy_timeout = N` and its read, exactly as one statement each:
 * on a handle a binding opened they set and answer the wait it owns. */
const BUSY_SET = /^\s*PRAGMA\s+busy_timeout\s*=\s*(\d+)\s*;?\s*$/i;
const BUSY_READ = /^\s*PRAGMA\s+busy_timeout\s*;?\s*$/i;
/** A checkpoint: in its waiting modes it meets a busy file inside the
 * engine and answers `busy` in its row, never as an error to retry. */
const CHECKPOINT = /^\s*PRAGMA\s+(?:"?[A-Za-z_][A-Za-z0-9_]*"?\s*\.\s*)?wal_checkpoint\b/i;
/** SQL that may write: a cursor over it commits at its last step. */
const WRITES = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
/** A transaction's start: `BEGIN [DEFERRED|IMMEDIATE|EXCLUSIVE]` or a first `SAVEPOINT`, alone. */
const BEGINS = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|SAVEPOINT\s+"?[A-Za-z_][A-Za-z0-9_]*"?)\s*;?\s*$/i;

/**
 * The busy wait of a handle a binding opened. SQLite's own busy
 * handler sleeps on a lengthening timer (up to 100 ms a sleep) and keeps
 * no queue, so a writer among several processes on one file can lose the
 * lock to the others for seconds. Outside a transaction a statement that
 * met a busy file did nothing, so the binding retries in bursts of at most
 * 1 ms with a random 0-2 ms sleep between them until `busy_timeout`
 * has passed since the first refusal. This catches short lock releases
 * even when a platform rounds each sleep up to a clock tick,
 * and the engine waits nothing there; a preparation and a cursor's first
 * step wait the same way. Inside a transaction the engine keeps the whole
 * wait, since a statement there cannot be retried alone; so does a script,
 * a checkpoint, and a cursor that may write, from its first step to its
 * last, since the commit at its last step comes after rows were handed out.
 * `beforeRetry` runs before each retry and may refuse it by throwing — a
 * store that heeds a migration's notice reads the notice there once its
 * last read is old; a statement it runs meets no hook of its own.
 * @param {{ exec(sql: string): any, inTransaction(): boolean }} handle
 * @param {number} initial - the wait the handle was opened with (ms)
 * @param {(() => void) | undefined} beforeRetry
 */
export function busyWaiter(handle, initial, beforeRetry) {
  let wait = initial;
  /** @type {number | null} what the engine was last told */
  let engine = null;
  /** how many calls and cursors run under the engine's wait right now */
  let held = 0;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  /** Whether the hook is running: its own statements retry without it. */
  let hooked = false;
  const settle = () => {
    const want = handle.inTransaction() || held > 0 ? wait : 0;
    if (engine !== want) { handle.exec(sqliteDialect.pragma.set('busy_timeout', want)); engine = want; }
  };
  settle();
  /** @template T @param {() => T} fn @returns {T} */
  const run = (fn) => {
    if (handle.inTransaction()) {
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
        if (!isSqliteBusy(error) || handle.inTransaction()) throw error;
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
    /** A call under the engine's wait until it settles: one that reads the
     * wait off the handle, or runs statements on it, beside the binding.
     * @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
    during: async (fn) => {
      held++;
      settle();
      try { return await fn(); }
      finally {
        held--;
        // closed meanwhile, the handle has no wait to hand back, and the
        // call's own outcome stands
        try { settle(); }
        catch { /* the next call settles it, or there is none */ }
      }
    },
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
        [Symbol.iterator]: () => cursor,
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
      if (handle.inTransaction() || BEGINS.test(sql)) return run(() => handle.exec(sql));
      return owned(() => handle.exec(sql));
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
