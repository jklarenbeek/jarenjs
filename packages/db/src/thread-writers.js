//@ts-check
/**
 * @file The transactions a thread holds open on each SQLite file, for the
 * stores of that thread over the same file. A connection that answers values
 * (Node's and Bun's) waits for a busy file on the calling thread: a write of
 * one store that met the write lock of another store's transaction in the
 * same thread waited out its whole busy timeout while that transaction could
 * not go on to commit. A store records here each top-level transaction or
 * store-level call of its own that goes on across an `await`, and a write of
 * another store of the thread that finds one open on its file, and the
 * file's write lock taken, waits for it to end without holding the thread:
 * a write outside a transaction, a transaction's begin, and the first
 * statement of a deferred transaction that began while the lock was free. So
 * does a migration run's transaction. A write that answers a value cannot
 * wait so, and is refused at once where the lock is such a transaction's.
 */
import { classifyDriverError } from './errors.js';

/**
 * The open transactions of this thread, by file (its device and inode). The
 * registry is the thread's, not this module's: it lives on `globalThis` under
 * one registered symbol, so two copies of this package in one program — a
 * suite and a product resolving it from their own installs — still see each
 * other's transactions. The symbol names the entry's shape below; a release
 * that changes it changes the symbol. Every member but `holder` may be
 * missing in an entry another copy wrote: without `ended` a waiter only
 * looks again on its timer, without `name` the refusal names "a transaction",
 * and without `writing` nobody knows that it holds the file's write lock.
 * @type {Map<string, Array<{ holder: object, name?: string, ended?: Promise<unknown>, writing?: () => boolean }>>}
 */
const THREAD_TRANSACTIONS = (() => {
  const slot = Symbol.for('@jarenjs/db thread transactions 1');
  const shared = /** @type {any} */ (globalThis)[slot];
  if (shared instanceof Map) return shared;
  const created = new Map();
  Object.defineProperty(globalThis, slot, { value: created, configurable: false, enumerable: false, writable: false });
  return created;
})();

/** How long a waiter sleeps before it looks at the lock again when none of the
 * transactions it waits for has ended: the lock may be another process's. */
const LOOK_AGAIN_MS = 20;

/**
 * Record that `holder` (a store's connection) holds a transaction open on
 * `file` across an `await`; the function answered ends the record, once,
 * after the transaction committed or rolled back and its connection was
 * handed on.
 * @param {string} file @param {object} holder @param {string} name - what the transaction is, for a refusal
 * @param {() => boolean} writing - whether it is known to hold the file's write lock right now
 * @returns {() => void}
 */
export function openThreadTransaction(file, holder, name, writing) {
  const { promise: ended, resolve: end } = Promise.withResolvers();
  const entry = { holder, name, ended, writing };
  let list = THREAD_TRANSACTIONS.get(file);
  if (list === undefined) THREAD_TRANSACTIONS.set(file, list = []);
  list.push(entry);
  return () => {
    const open = THREAD_TRANSACTIONS.get(file);
    const at = open === undefined ? -1 : open.indexOf(entry);
    if (at < 0) return;
    /** @type {any[]} */ (open).splice(at, 1);
    if (/** @type {any[]} */ (open).length === 0) THREAD_TRANSACTIONS.delete(file);
    end(undefined);
  };
}

/**
 * What the transactions open on `file` in this thread are, those of `holder`
 * (a store's connection) left out: empty when no other store has one open.
 * @param {string} file @param {object} holder
 * @returns {string[]}
 */
export function threadTransactionsBeside(file, holder) {
  return beside(file, holder).map(nameOf);
}

/**
 * Whether a transaction of another store of this thread than `holder` is
 * open on `file`: what a write of a store alone on its file asks, and all.
 * @param {string} file @param {object} holder
 * @returns {boolean}
 */
export function threadTransactionOpen(file, holder) {
  const open = THREAD_TRANSACTIONS.get(file);
  if (open !== undefined) for (const entry of open) if (entry.holder !== holder) return true;
  return false;
}

/**
 * The transactions of other stores of this thread than `holder` that are
 * known to hold `file`'s write lock, which a file has one of: one at most,
 * and none where the lock is another process's, or a transaction's that is
 * not known to have written.
 * @param {string} file @param {object} holder
 * @returns {string[]}
 */
export function threadWritersBeside(file, holder) {
  return beside(file, holder).filter((entry) => entry.writing?.() === true).map(nameOf);
}

/**
 * Whether the write lock of a connection's file is free right now, asked on
 * that connection — nothing open on it — without a busy wait: a `BEGIN
 * IMMEDIATE` under a zero timeout, rolled back at once. Only a busy file
 * answers no: a begin refused for any other reason (a handle lent to two
 * stores, already inside the other's transaction) leaves the write to meet
 * that reason as it always did.
 * @param {any} scope - the connection, or a scope on it
 * @param {number} busyTimeout - the connection's own, set again
 * @returns {boolean}
 */
export function writeLockFree(scope, busyTimeout) {
  const { pragma, tx } = scope.dialect;
  scope.exec(pragma.set('busy_timeout', 0));
  try {
    try {
      scope.exec(tx.beginImmediate);
    }
    catch (error) {
      return classifyDriverError(error).class !== 'busy';
    }
    scope.exec(tx.rollback);
    return true;
  }
  finally {
    scope.exec(pragma.set('busy_timeout', busyTimeout));
  }
}

/** The entries of other holders on a file.
 * @param {string} file @param {object} holder
 * @returns {Array<{ name?: string, ended?: Promise<unknown>, writing?: () => boolean }>} */
const beside = (file, holder) => (THREAD_TRANSACTIONS.get(file) ?? []).filter((entry) => entry.holder !== holder);

/** What a refusal calls an entry. @param {{ name?: string }} entry */
const nameOf = (entry) => entry.name ?? 'a transaction';

/**
 * Run `then` once no transaction of another store of this thread holds
 * `file`'s write lock. With none open on the file, or the lock free,
 * `then` runs at once and its value is answered as it is; otherwise the
 * answer is a promise, and the wait holds no thread: it looks at the lock
 * again whenever one of those transactions ends, and every
 * `LOOK_AGAIN_MS`. A waiter hears a transaction's end once, from the
 * first look that found it open, so the waiters of a transaction's end
 * look again in the order they came to it. `free` asks the lock without
 * waiting for it — or does the write itself that way, and answers whether
 * the lock let it; a waiter that finds it free runs `then` in the same
 * turn, so no other work takes the lock in between. Past `timeoutMs` from
 * the first look `expired` answers in place of `then`, with the names of
 * the transactions still open: a transaction that awaits this very write
 * waits for itself.
 * @template T
 * @param {string} file @param {object} holder - the waiting store's connection
 * @param {() => boolean} free @param {number} timeoutMs
 * @param {() => T} then @param {(names: string[]) => T} expired
 * @returns {T | Promise<T>}
 */
export function afterThreadWriters(file, holder, free, timeoutMs, then, expired) {
  if (!threadTransactionOpen(file, holder) || free()) return then();
  const deadline = Date.now() + timeoutMs;
  /** the transactions whose end this waiter already hears */
  const heard = new Set();
  return new Promise((resolve, reject) => {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** set once the wait settled: a later end or timer looks no more */
    let settled = false;
    const look = () => {
      if (settled) return;
      clearTimeout(timer);
      try {
        const open = beside(file, holder);
        if (open.length === 0 || free()) { settled = true; resolve(then()); return; }
        const left = deadline - Date.now();
        if (left <= 0) { settled = true; resolve(expired(open.map(nameOf))); return; }
        timer = setTimeout(look, Math.min(left, LOOK_AGAIN_MS));
        for (const entry of open) {
          if (heard.has(entry)) continue;
          heard.add(entry);
          entry.ended?.then(look);
        }
      }
      catch (error) {
        settled = true;
        reject(error);
      }
    };
    look();
  });
}

/** What a connection's `writeTransaction` runs before it begins.
 * @type {WeakMap<object, (scope: any, start: () => any) => any>} */
const BEFORE_WRITING = new WeakMap();

/**
 * Have each `writeTransaction` on `connection` run `before` first, as a
 * transaction's `before` (`driver.js`).
 * @param {object} connection @param {(scope: any, start: () => any) => any} before
 */
export const waitBeforeWriting = (connection, before) => { BEFORE_WRITING.set(connection, before); };

/**
 * A transaction that takes the write lock as it begins, after what
 * `waitBeforeWriting` gave its connection.
 * @param {any} connection @param {(scope: any) => any} body @param {AbortSignal} [signal]
 * @returns {any} value-or-promise
 */
export const writeTransaction = (connection, body, signal = undefined) =>
  connection.transaction(body, signal, 'immediate', undefined, BEFORE_WRITING.get(connection));
