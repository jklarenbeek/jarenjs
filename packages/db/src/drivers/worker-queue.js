//@ts-check
/**
 * Bounded FIFO admission per lane, with a deterministic clock and
 * inspectable leases. Each lane (the writer, the readers) keeps its own
 * arrival order: a write waiting for the writer never waits behind reads
 * waiting for a reader, and a read never jumps an earlier read. A read
 * that is over when it answers may BORROW (`borrow: true`): it takes a
 * free writer when every reader is busy — never while a write waits for
 * it — so readers held by open cursors do not stall it, at the price that
 * a long read on the borrowed writer delays a write that arrives during it.
 */
import { DbRuntimeError } from '../errors.js';
import { queueFailure } from './worker-protocol.js';

/** @param {any[]} slots @param {number} capacity @param {() => number} now */
export function workerQueue(slots, capacity, now) {
  // each lane's waiters in arrival order: a grant takes a lane's head, so a
  // burst is served in time that grows with it
  /** @type {any[]} */ const writes = [];
  /** @type {any[]} */ const reads = [];
  const lane = (/** @type {boolean} */ readOnly) => (readOnly ? reads : writes);
  // the waiting reads that may borrow the writer
  let borrowers = 0;
  /** Take `entry` out of its lane. @param {any} entry @param {number} index */
  const take = (entry, index) => {
    lane(entry.readOnly).splice(index, 1);
    if (entry.borrow) borrowers--;
    return entry;
  };
  const waits = [];
  const observers = new Set();
  let stopped = null;
  const idle = () => { if (slots.every((slot) => !slot.active)) for (const fn of observers) fn(); };
  const choose = (readOnly) => slots.find((slot) => !slot.active && slot.healthy
    && (readOnly ? slot.readOnly : !slot.readOnly));
  const grant = (slot, entry) => {
    entry.cleanup?.();
    slot.active = true;
    const wait = Math.max(0, now() - entry.at);
    if (waits.length === 1024) waits.shift();
    waits.push(wait);
    let released = false;
    entry.resolve({ slot, release: () => {
      if (released) return;
      released = true;
      slot.active = false;
      pump();
      idle();
    } });
  };
  /** A free writer a read may borrow. The write lane is served first, so
   * no write waits while a writer is free. */
  const borrowable = () => choose(false);
  const pump = () => {
    // the head of each lane gets that lane's free slot
    for (let slot = writes.length > 0 ? choose(false) : undefined; slot !== undefined;
      slot = writes.length > 0 ? choose(false) : undefined) grant(slot, take(writes[0], 0));
    for (let slot = reads.length > 0 ? choose(true) : undefined; slot !== undefined;
      slot = reads.length > 0 ? choose(true) : undefined) grant(slot, take(reads[0], 0));
    // then a free writer no write waits for goes to the first read that may borrow it
    for (let slot = borrowers > 0 ? borrowable() : undefined; slot !== undefined;
      slot = borrowers > 0 ? borrowable() : undefined) {
      const index = reads.findIndex((entry) => entry.borrow);
      grant(slot, take(reads[index], index));
    }
  };
  return {
    acquire: (readOnly, options = {}) => new Promise((resolve, reject) => {
      if (stopped !== null) { reject(stopped); return; }
      if (options.signal?.aborted) {
        reject(new DbRuntimeError('JD2064', 'the queued lease was aborted before acquisition'));
        return;
      }
      let timer;
      const borrow = readOnly && options.borrow === true;
      const entry = { readOnly, borrow, resolve, reject, at: now(), cleanup: () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
      } };
      const abandon = (error) => {
        const index = lane(readOnly).indexOf(entry);
        if (index < 0) return;
        take(entry, index);
        entry.cleanup();
        reject(error);
        pump();
      };
      const abort = () => abandon(new DbRuntimeError('JD2064',
        'the queued lease was aborted before acquisition', { cause: options.signal?.reason }));
      const slot = (lane(readOnly).length > 0 ? undefined : choose(readOnly)) ?? (borrow ? borrowable() : undefined);
      if (slot !== undefined) { grant(slot, entry); return; }
      if (writes.length + reads.length >= capacity) {
        reject(queueFailure(`lease queue capacity ${capacity} exceeded`, writes.length + reads.length));
        return;
      }
      lane(readOnly).push(entry);
      if (borrow) borrowers++;
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.timeoutMs !== undefined) timer = setTimeout(() =>
        abandon(queueFailure(`lease acquisition exceeded ${options.timeoutMs}ms`, writes.length + reads.length)), options.timeoutMs);
    }),
    stop(error = new DbRuntimeError('JD2063', 'the worker pool closed before the queued work ran')) {
      stopped = error;
      borrowers = 0;
      for (const entry of [...writes.splice(0), ...reads.splice(0)]) { entry.cleanup?.(); entry.reject(error); }
    },
    drain: () => slots.every((slot) => !slot.active) ? Promise.resolve()
      : new Promise((resolve) => { const done = () => { observers.delete(done); resolve(undefined); }; observers.add(done); }),
    wake: pump,
    metrics: () => {
      const values = [...waits].sort((a, b) => a - b);
      return Object.freeze({ active: slots.filter((s) => s.active).length,
        idle: slots.filter((s) => !s.active && s.healthy).length, queued: writes.length + reads.length,
        waitMs: Object.freeze({ p50: values[Math.floor(values.length * 0.5)] ?? 0,
          p95: values[Math.min(values.length - 1, Math.floor(values.length * 0.95))] ?? 0 }) });
    },
  };
}
