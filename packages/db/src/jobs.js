//@ts-check
import { JOBS_TABLE, JOB_CHECKPOINTS_TABLE, JOB_SCHEDULES_TABLE, DEFAULT_ENGINE_NAMES } from './engine-metadata.js';
export { JOBS_TABLE, JOB_CHECKPOINTS_TABLE, JOB_SCHEDULES_TABLE };
/**
 * @file The durable job queue (JOBS-FORMAT): enqueue, the
 * single-statement guarded claim (§3 — one statement is one
 * transaction, so no double-claim without any distributed lock),
 * retry with exponential backoff and jitter (§4), recovery as
 * re-claim of expired leases (§5), polling workers with same-process
 * wake-on-enqueue (§6), and the per-job flow checkpoint store the DAG
 * composition binds (§7) — completion marks the job done and records
 * the result in ONE guarded transaction.
 *
 * Every settling transition is guarded by a FENCE — the opaque token
 * one claim mints, plus a lease that is still valid — never by the
 * owner, which one worker reuses for every attempt it ever makes and
 * which therefore cannot say which attempt is speaking. Execution is
 * at-least-once; settlement is exactly-once AGAINST THE STORE, and a
 * guard that matches nothing is a coded refusal naming which of the
 * three reasons applied, never a silent `false`. `now` and `random`
 * are injectable — explicitly, or through the host's runtime record,
 * which also mints every identifier — and the platform defaults are the
 * clock and `Math.random`; every test injects.
 *
 * The worker LIFECYCLE holds two invariants that a long-running process
 * depends on, and neither is a detail:
 *
 *  - **No handler value can break the loop.** A handler is host code and
 *    may resolve with something JSON cannot express, or reject with a
 *    value whose own `message` throws when read. Both are normalized
 *    totally, and `runOne` is isolated inside the loop, so the worst a
 *    single job can do is fail its own attempt. A rejected claim-execute
 *    loop would stop draining the queue silently.
 *  - **Shutdown is bounded.** Handlers receive an `AbortSignal` and
 *    `stop()` takes a deadline, so a handler that never settles cannot
 *    hold `stop()` — and therefore `store.close()`, and therefore the
 *    database file — open forever. A loop the deadline could not drain
 *    is CANCELLED, not merely left behind: when its handler finally
 *    settles it exits without another claim, store write or poll
 *    timer, and its abandoned job recovers by lease expiry (§5).
 */

import { resolveRuntime } from '@jarenjs/core/runtime';
import { backoffDelay } from '@jarenjs/core/retry';
import { chain, attempt, iterateStatementOnce, useStatementOnce } from './driver.js';
import { DbCompileError, DbRuntimeError, wrapDriverError } from './errors.js';
import { createCursor, rowClassOf, PAGE_LIMIT_DEFAULT } from './cursor.js';
import { refuseCancelled } from './cancellation.js';
import { readOptions, readOptionsOrNull, readYieldEvery } from './options.js';
import { jobStatements } from './dialects/jobs.js';
import { CATALOG_READ } from './namespace-catalog.js';
/** What `enqueue` reads from its options (§2). */
const ENQUEUE_OPTIONS = ['id', 'runAt', 'maxAttempts'];
/** What `claim`, `renew` and `createWorker` read from theirs (§3, §6). */
const CLAIM_OPTIONS = ['kinds', 'owner', 'leaseMs'];
const RENEW_OPTIONS = ['leaseMs'];
/** What the administration calls read (§10): filters and bounds, then the call's own controls. */
const PAGE_OPTIONS = ['state', 'kind', 'after', 'limit', 'signal', 'deadline', 'yieldEvery'];
const CANCEL_OPTIONS = ['lease', 'signal', 'deadline'];
const REQUEUE_OPTIONS = ['signal', 'deadline'];
const RESET_OPTIONS = ['expectedGeneration', 'signal', 'deadline'];
const SWEEP_OPTIONS = ['settledBefore', 'kinds', 'limit', 'signal', 'deadline'];
const COUNTS_OPTIONS = ['kinds'];
const WORKER_OPTIONS = ['handlers', 'concurrency', 'pollInterval', 'leaseMs', 'owner', 'renew', 'onOutcome',
  'effectSafety', 'backoffBase', 'backoffCap', 'stopGraceMs', 'tick'];
/** What a worker's `tick` object reads: the tick's own (§11). */
const WORKER_TICK_OPTIONS = ['limit'];
/**
 * How many of its polls a ticking worker passes between two probes for a
 * schedule table it has not seen (§6): the bound on how late it finds a
 * table another process creates, and one statement per that many idle
 * polls.
 */
const SCHEDULE_PROBE_EVERY = 16;
/** The longest delay a timer keeps: a longer one fires at once. */
const TIMER_MAX = 2 ** 31 - 1;

/**
 * Refuse (`TypeError`) a duration option that is not a finite number of
 * milliseconds, before it is stored or armed: a `NaN` lease stored a NULL
 * expiry that no claim could recover, and a `NaN` or overlarge timer delay
 * fires every millisecond.
 * @param {string} owner - the call, for the message
 * @param {string} name - the option
 * @param {unknown} value
 * @param {{ positive?: boolean, timer?: boolean }} [rule] - `positive`: above zero;
 *   `timer`: no longer than a timer keeps. `null` is as good as absent: the default holds.
 */
function requireMilliseconds(owner, name, value, rule = {}) {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (rule.positive === true && value === 0)
    || (rule.timer === true && value > TIMER_MAX)) {
    throw new TypeError(`${owner}: "${name}" is ${rule.positive === true ? 'a positive' : 'a non-negative'} finite number `
      + `of milliseconds${rule.timer === true ? ` up to ${TIMER_MAX}` : ''}`);
  }
}
/**
 * Refuse what `stop` (and `close`, which passes its options to every worker's
 * `stop`) would read, before anything is stopped or closed.
 * @param {unknown} stopOptions
 */
export function checkStopOptions(stopOptions) {
  readOptionsOrNull(stopOptions, ['graceMs'], 'jobs worker stop');
  requireMilliseconds('stop', 'graceMs', /** @type {any} */ (stopOptions)?.graceMs, { timer: true });
}

/** §4 defaults: each is overridable per worker except `maxAttempts`, which belongs to the job. */
export const JOB_DEFAULTS = Object.freeze({
  maxAttempts: 5,
  leaseMs: 30_000,
  pollInterval: 500,
  backoffBase: 1_000,
  backoffCap: 60_000,
  /** How long `stop()` waits for in-flight handlers after signalling
   * abort, before it stops waiting and reports what is still running.
   * Bounded on purpose: an unbounded wait makes one stuck handler
   * indistinguishable from a hung process. */
  stopGraceMs: 5_000,
});

/**
 * A diagnostic string for ANY value, including ones that fight back — a
 * getter that throws, a null-prototype object, a revoked proxy, a
 * symbol. Total by construction: an error report is never the thing that
 * fails.
 * @param {any} value
 * @returns {string}
 */
export function describeValue(value) {
  try {
    if (value === null || value === undefined) return String(value);
    if (typeof value === 'symbol') return value.toString();
    if (typeof value !== 'object') return String(value);
    const message = /** @type {any} */ (value).message;
    if (typeof message === 'string') return message;
    return String(value);
  }
  catch {
    return '[unreportable value]';
  }
}

/**
 * JSON text for a job result, or `null` when the value cannot be
 * expressed — a BigInt, a cycle, a `toJSON` that throws. The caller
 * treats that as a failed attempt, never as a broken worker.
 * @param {any} value
 * @returns {{ text: string | null } | { reason: string }}
 */
export function serializeResult(value) {
  if (value === undefined || value === null) return { text: null };
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return { reason: 'the result is not representable as JSON' };
    return { text };
  }
  catch (error) {
    return { reason: `the result could not be serialized: ${describeValue(error)}` };
  }
}

/**
 * JSON text for a value a job stores (a payload, a checkpoint): the text
 * `JSON.stringify` makes, or a `TypeError` for the value it makes none of (a
 * function, a symbol or `undefined`, which would otherwise reach the driver as an
 * unbindable `undefined`), as a BigInt or a cycle already is.
 * @param {any} value @param {string} what - the stored value's name, for the message
 * @returns {string}
 */
function storedJson(value, what) {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError(`${what} is not representable as JSON (undefined, a function or a symbol)`);
  return text;
}

/** Map a raw row to the frozen public record (§2). The lease token is
 * deliberately absent: a record anyone can read must not carry the
 * capability to settle the job it describes. */
function publicJob(row) {
  return Object.freeze({
    id: row.id,
    kind: row.kind,
    payload: row.payload === null ? null : JSON.parse(row.payload),
    state: row.state,
    runAt: Number(row.run_at),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    leaseUntil: row.lease_until === null ? null : Number(row.lease_until),
    leaseOwner: row.lease_owner,
    leaseGeneration: Number(row.lease_generation ?? 0),
    lastError: row.last_error,
    result: row.result === null ? null : JSON.parse(row.result),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  });
}

/**
 * The capability one claim mints: the right to settle THIS attempt of
 * this job, for as long as the lease is valid.
 *
 * It is a token, never an owner. One worker reuses one owner for
 * its whole life, so an owner cannot tell two attempts of one job apart
 * — which is how a corpse completed a job another attempt was still
 * running. And it is immutable: `renew` answers a NEW lease, so a
 * reference someone kept can never become valid again behind their back.
 */
function leaseOf(row) {
  return Object.freeze({
    jobId: row.id,
    token: row.lease_token,
    generation: Number(row.lease_generation),
    attempt: Number(row.attempts),
    owner: row.lease_owner,
    expiresAt: Number(row.lease_until),
  });
}

/** Whether a value is a lease this engine minted, rather than the
 * `(id, owner)` pair the pre-fence surface took. */
function isLease(value) {
  return value !== null && typeof value === 'object'
    && typeof value.token === 'string' && typeof value.jobId === 'string';
}

/**
 * The queue engine over one open connection.
 * @param {{ connection: any, now?: () => number,
 *   random?: () => number, adopt?: boolean,
 *   gate?: (fn: () => any, what?: string, signal?: AbortSignal) => any,
 *   bracket?: (fn: () => any) => any,
 *   schedules?: any,
 *   defaults?: Partial<typeof JOB_DEFAULTS>,
 *   names?: import('./engine-metadata.js').EngineNames,
 *   runtime?: Partial<import('@jarenjs/core/runtime').Runtime> }} options
 *   `names` are the queue's tables, the store namespace's; the default
 *   ones when absent.
 *   `runtime` is the host's runtime record: its `now` and `random` apply
 *   where the explicit `now` and `random` options are absent, and its
 *   `uuid` mints every job id, lease token and default worker owner.
 *   `bracket` runs the first-open DDL (the store's immediate transaction
 *   on a writable store); bare when absent. `schedules` is what
 *   `jobSchedules()` from `@jarenjs/db/schedules` answers: the calendar
 *   recurring schedules compute with (§11).
 */
export function createJobEngine(options) {
  const { connection } = options;
  const names = options.names ?? DEFAULT_ENGINE_NAMES;
  const sql = jobStatements(connection.dialect, names);
  const schema = sql.schema;
  const bracket = options.bracket ?? ((/** @type {() => any} */ fn) => fn());
  const runtime = resolveRuntime(options.runtime);
  const now = options.now ?? runtime.now;
  const random = options.random ?? runtime.random;
  const uuid = runtime.uuid;
  /**
   * The store gate a WORKER's control-plane I/O takes: a worker is a
   * root-owned long-lived component, so its claims, renewals,
   * checkpoint stores and settlements are unrelated callers that wait
   * for an open application transaction instead of joining its fate —
   * even when the worker was created through a transaction view. The
   * engine's bare operations stay ungated here: the STORE decides per
   * handle (root `store.jobs` gates them, `tx.jobs` runs as the exact
   * scope, which is the transactional outbox).
   */
  const gate = options.gate ?? ((/** @type {() => any} */ fn) => fn());
  const defaults = { ...JOB_DEFAULTS, ...options.defaults };

  /** Every queue statement failure rides the store's own wrap (§9):
   * a read-only file, a locked database, a constraint — never the
   * driver's raw error. */
  const wrapJobs = (error) => wrapDriverError(error, { docPath: '/jobs', collection: names.jobs });
  /** A transaction whose work reads before it writes takes the write lock
   * up front (`immediate`): a deferred one, upgraded from read to write
   * while another connection holds the write lock, meets the `SQLITE_BUSY`
   * no busy handler is asked to wait out, so `busyTimeout` never applies.
   * Its own BEGIN — the statement that waits — rides the same wrap.
   * Inside an open transaction it is that transaction's savepoint.
   * @param {(scope: any) => any} fn */
  const writing = (fn) => attempt(() => connection.transaction(fn, 'immediate'), wrapJobs);
  /** @type {Map<string, any>} */
  const statements = new Map();
  const prepared = (key, text = sql[key]) => {
    let statement = statements.get(key);
    if (statement === undefined) {
      const raw = attempt(() => connection.prepare(text), (error) => {
        // A failed preparation owns no statement and must not poison retries.
        statements.delete(key);
        return wrapJobs(error);
      });
      const invoke = (method, params) => attempt(
        () => chain(raw, (resolved) => resolved[method](params)), wrapJobs);
      statement = {
        run: (params) => invoke('run', params),
        get: (params) => invoke('get', params),
        all: (params) => invoke('all', params),
      };
      statements.set(key, statement);
    }
    return statement;
  };

  /** Same-process wake-on-enqueue (§6). */
  const wakers = new Set();
  const wakeAll = () => {
    for (const wake of [...wakers]) wake();
  };

  /**
   * Add whatever this database is missing, in place. `CREATE TABLE IF
   * NOT EXISTS` leaves a table written before the fence exactly as it
   * was, so the columns are added one at a time behind a presence
   * check — jobs rows are live work, and a rebuild would drop a queue.
   * Forward-only: nothing is ever removed here.
   */
  const upgradeColumns = () => {
    const dialect = connection.dialect;
    const next = (i) => {
      if (i >= schema.added.length) return null;
      const { table, name, sql: upgrade } = schema.added[i];
      return chain(connection.prepare(dialect.introspect.columns(table)), (statement) =>
        chain(statement.all([]), (rows) => {
          if (rows.some((/** @type {any} */ row) => row.name === name)) return next(i + 1);
          return chain(
            connection.exec(upgrade),
            () => next(i + 1));
        }));
    };
    return next(0);
  };

  // the tables are created here, or refused here: a read-only store
  // leaked the driver's "attempt to write a readonly database"
  // Adoption accepts the current engine-owned schema without provisioning or
  // upgrading it. The DDL remains the single schema declaration; differently
  // shaped historical queues need an explicit upgrade before adoption.
  const verifyExisting = () => connection.dialect.jobs?.verify
    ? connection.dialect.jobs.verify(connection, schema)
    : chain(connection.prepare(connection.dialect.introspect.objects()), (statement) => chain(statement.all([]), (objects) => {
    const normalize = (sql) => sql.replace(/'[^']*'|\bIF\s+NOT\s+EXISTS\b|[\s";]/g, (part) => part.startsWith("'") ? part : '');
    for (const sql of schema.create.split(';').filter((part) => part.trim())) {
      const name = sql.match(/(?:TABLE|INDEX) IF NOT EXISTS "([^"]+)"/)[1];
      const object = objects.find((value) => value.name === name);
      if (!object?.sql || normalize(object.sql) !== normalize(sql))
        throw new Error(`existing job object ${name} needs an explicit schema migration`);
    }
  }));
  /**
   * Whether the first-open DDL would change nothing: every job table, every
   * index and every column an upgrade adds is there by name. Read holding
   * no write lock, so an open beside a live writer takes the bracket only
   * where it has a table, an index or a column to create.
   * @returns {any} value-or-promise of a boolean
   */
  const provisioned = () => {
    const dialect = connection.dialect;
    const rows = (/** @type {string} */ sql) => useStatementOnce(connection, sql, (statement) => statement.all([]), CATALOG_READ);
    const tables = (/** @type {number} */ i) => {
      if (i >= schema.tables.length) return indexes(0);
      const table = schema.tables[i].name;
      return chain(rows(dialect.introspect.columns(table)), (columns) => {
        const held = new Set(columns.map((/** @type {any} */ row) => String(row.name)));
        return held.size > 0 && schema.added.every((/** @type {any} */ column) => column.table !== table || held.has(column.name))
          && tables(i + 1);
      });
    };
    const indexes = (/** @type {number} */ i) => (i >= schema.indexes.length ? true
      : chain(rows(dialect.introspect.indexes(schema.indexes[i].table)), (held) =>
        held.some((/** @type {any} */ row) => String(row.name) === schema.indexes[i].name) && indexes(i + 1)));
    return tables(0);
  };
  // an adopted queue is verified and never provisioned; any other is created
  // or upgraded under the bracket, which a provisioned one does not take. A
  // lock the bracket could not take is the store's busy failure, retryable,
  // and not a model it cannot open
  const ready = attempt(() => (options.adopt === true ? verifyExisting()
    : chain(provisioned(), (done) => (done ? null : bracket(() => chain(connection.dialect.jobs?.initialize?.(connection),
      () => chain(connection.exec(schema.create), upgradeColumns)))))),
  (error) => {
    const wrapped = wrapJobs(error);
    if (/** @type {any} */ (wrapped)?.class === 'busy') return wrapped;
    return new DbCompileError('JD0002',
      `the job tables could not be opened (${error?.message ?? String(error)}) — `
      + 'a read-only store creates nothing; open it read-write once, or without jobs',
      '/jobs', error);
  });

  const enqueue = (kind, payload, enqueueOptions) => {
    if (typeof kind !== 'string' || kind === '') {
      throw new TypeError('enqueue: "kind" must be a non-empty string');
    }
    // a closed option set (§2): a misspelt `runAt` was dropped, and the job
    // it should have deferred ran at once
    readOptions(enqueueOptions, ENQUEUE_OPTIONS, 'jobs.enqueue');
    if (enqueueOptions?.id !== undefined && (typeof enqueueOptions.id !== 'string' || enqueueOptions.id === '')) {
      throw new DbCompileError('JD0013',
        `jobs.enqueue option 'id' must be a non-empty string — the job's idempotency key — got ${JSON.stringify(enqueueOptions.id)}`);
    }
    const id = enqueueOptions?.id ?? uuid();
    // a `runAt` that is not a number stored as NaN and left the job
    // pending forever; a Date could not even be bound
    if (enqueueOptions?.runAt !== undefined && !Number.isFinite(enqueueOptions.runAt)) {
      throw new TypeError('enqueue: "runAt" is an epoch in milliseconds (a finite number)');
    }
    if (enqueueOptions?.maxAttempts !== undefined
      && !(Number.isInteger(enqueueOptions.maxAttempts) && enqueueOptions.maxAttempts >= 1)) {
      throw new TypeError('enqueue: "maxAttempts" is a positive integer');
    }
    const at = now();
    return chain(prepared('enqueue').run([
      id, kind,
      payload === undefined || payload === null ? null : storedJson(payload, 'enqueue: "payload"'),
      enqueueOptions?.runAt ?? at,
      enqueueOptions?.maxAttempts ?? defaults.maxAttempts,
      at, at,
    ]), () => {
      wakeAll();
      return id;
    });
  };

  /** One job by id. `{ lock: true }` reads it row-locked until the
   * transaction ends (PostgreSQL's `FOR UPDATE`, as `assertLease` takes),
   * so inside `tx.jobs` no other store's claim can lease it between the
   * read and the commit; SQLite's writer already keeps a claim out.
   * @param {string} id @param {{ lock?: boolean }} [options] */
  const get = (id, options) => chain(
    prepared(options?.lock === true ? 'getLocked' : 'get').get([id]),
    (row) => (row === undefined ? undefined : publicJob(row)));

  /**
   * A `kinds` option read: undefined for every kind, else its distinct
   * names. A non-array, an empty array or a name that is not a non-empty
   * string is a TypeError: an empty list would answer nothing, never
   * what a host meant.
   * @param {string} what @param {unknown} kinds @returns {string[] | undefined}
   */
  const kindsOption = (what, kinds) => {
    if (kinds === undefined) return undefined;
    if (!Array.isArray(kinds) || kinds.length === 0 || !kinds.every((kind) => typeof kind === 'string' && kind !== ''))
      throw new TypeError(`${what}: "kinds" is a non-empty array of job kinds`);
    return [...new Set(kinds)];
  };

  /**
   * The jobs of each state, and the pending or failed ones of each kind:
   * the whole store's, or with `{ kinds }` only those of the kinds it
   * names (exact names), as a host that shares a store with others counts
   * its own queue.
   * @param {{ kinds?: string[] }} [countsOptions]
   */
  const counts = (countsOptions) => {
    readOptionsOrNull(countsOptions, COUNTS_OPTIONS, 'jobs.counts');
    const kinds = kindsOption('counts', countsOptions?.kinds);
    const n = kinds?.length ?? 0;
    return chain(
      (n === 0 ? prepared('counts') : prepared(`counts:${n}`, sql.countsOf(n))).all(kinds ?? []),
      (states) => chain(
        (n === 0 ? prepared('pendingKinds') : prepared(`pendingKinds:${n}`, sql.pendingKindsOf(n))).all(kinds ?? []),
        (kindRows) => {
          const out = {
            pending: 0, leased: 0, done: 0, failed: 0, dead: 0, cancelled: 0,
            /** @type {Record<string, number>} */
            pendingKinds: {},
          };
          for (const row of states) out[row.state] = Number(row.n);
          for (const row of kindRows) out.pendingKinds[row.kind] = Number(row.n);
          return out;
        }));
  };

  /**
   * §3: the single guarded claim; expired leases are claimable — the
   * next claim IS crash recovery — unless the attempt budget is spent,
   * where the claim dead-letters the job (§4) and takes the next one.
   * @param {{ kinds: string[], owner: string, leaseMs?: number }} claimOptions
   */
  const claim = (claimOptions) => {
    readOptionsOrNull(claimOptions, CLAIM_OPTIONS, 'jobs.claim');
    const owner = claimOptions?.owner;
    if (!Array.isArray(claimOptions?.kinds) || claimOptions.kinds.length === 0
      || typeof owner !== 'string' || owner === '') {
      throw new TypeError('claim: needs a non-empty "kinds" array and an "owner"');
    }
    // a kind no enqueue accepts (an empty or non-string name) is refused as
    // counts and sweep refuse it: bound as a parameter, a number matched a
    // text kind on one engine and nothing on the other
    const kinds = /** @type {string[]} */ (kindsOption('claim', claimOptions.kinds));
    requireMilliseconds('claim', 'leaseMs', claimOptions.leaseMs, { positive: true });
    const at = now();
    // the claim MINTS the fence: a fresh token for this attempt, and a
    // generation one higher than whatever ran before it. Both come back
    // through the RETURNING the claim already had, so the attempt that
    // holds them is the only one that can settle the job
    const statement = prepared(`claim:${kinds.length}`, sql.claim(kinds.length));
    // a crashed final attempt (lease expired, budget spent) comes back from
    // the same statement already dead-lettered; claim again past it
    const next = () => chain(statement.get([
      owner, at + (claimOptions.leaseMs ?? defaults.leaseMs), uuid(),
      at, at, at, ...kinds,
    ]), (row) => {
      if (row === undefined) return undefined;
      if (row.state === 'dead') return next();
      return Object.freeze({ ...publicJob(row), lease: leaseOf(row) });
    });
    return next();
  };

  /** The states each settling call leaves a job in. */
  const COMPLETE_WRITES = Object.freeze(['done']);
  const FAIL_WRITES = Object.freeze(['failed', 'dead']);
  const CANCEL_WRITES = Object.freeze(['cancelled']);

  /**
   * Why a settling call matched no row. A guard that answers zero is not
   * `false` — a caller that cannot tell "already done" from "you are
   * stale" guesses, and guesses wrong. The row itself says which of
   * the three it was.
   * @param {any} lease
   * @param {string} verb
   * @param {readonly string[]} [writes] the states `verb` settles a job
   *   in; absent for a call that settles nothing (a renewal, a check)
   */
  const refuseSettlement = (lease, verb, writes) => chain(
    prepared('fenceRow').get([lease.jobId]),
    (row) => {
      const at = now();
      // THIS attempt already settled it — a §7 handler that completed
      // transactionally, then the worker's own completion behind it.
      // Settling twice from one attempt is idempotent, not a refusal;
      // the generation says whose settlement the row carries, and the
      // state whether it was this verb's: a completion over the
      // attempt's own cancellation did not complete anything.
      if (row !== undefined && row.state !== 'leased'
        && Number(row.lease_generation) === lease.generation) {
        if (writes === undefined || writes.includes(row.state)) return null;
        return new DbRuntimeError('JD2065',
          `${verb} refused: job '${lease.jobId}' is already '${row.state}' — this attempt's `
          + `lease settled it so, and ${verb} does not`,
          { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
      }
      if (row === undefined || row.state !== 'leased') {
        return new DbRuntimeError('JD2065',
          `${verb} refused: job '${lease.jobId}' is ${row === undefined
            ? 'unknown' : `'${row.state}'`}, not leased — it was settled by someone else, `
          + 'or never existed',
          { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
      }
      if (row.lease_token !== lease.token) {
        return new DbRuntimeError('JD2066',
          `${verb} refused: the lease on job '${lease.jobId}' was superseded — `
          + `this one is generation ${lease.generation}, the job is on `
          + `generation ${Number(row.lease_generation)}. Another attempt holds it now; `
          + 'stop writing on its behalf',
          { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
      }
      if (Number(row.lease_until) <= at) {
        return new DbRuntimeError('JD2067',
          `${verb} refused: the lease on job '${lease.jobId}' expired `
          + `${at - Number(row.lease_until)}ms ago — renew() while a handler runs longer `
          + 'than its lease, or claim it with a longer leaseMs',
          { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
      }
      // the row agrees on every guard, so the update matched nothing for
      // a reason this engine does not know: report it rather than retry
      return new DbRuntimeError('JD2065',
        `${verb} refused: job '${lease.jobId}' did not accept the settlement`,
        { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
    });

  /**
   * Check the lease a settling call was given, before it is used. The
   * pre-fence `(id, owner)` spelling cannot stay a settling call — it is
   * the defect — so it is refused by name rather than silently accepted.
   * @param {any} lease
   * @param {string} verb
   */
  const requireLease = (lease, verb) => {
    if (isLease(lease)) return null;
    return new DbRuntimeError('JD2068',
      `${verb} takes the lease the claim returned (job.lease), not an id and an owner. `
      + 'An owner is reused by every attempt one worker makes, so it cannot say WHICH '
      + 'attempt is settling; the lease can.',
      { docPath: '/jobs', collection: names.jobs });
  };

  /** Verify current execution authority without renewing or writing a checkpoint.
   * Inside tx.jobs this check and mapped record writes share the same lock.
   * @param {any} lease */
  const assertLease = (lease) => {
    const misuse = requireLease(lease, 'assertLease()');
    if (misuse !== null) throw misuse;
    return chain(prepared('assertLease')
      .get([lease.jobId, lease.token, now()]), (row) => {
      if (row !== undefined) return true;
      return chain(refuseSettlement(lease, 'assertLease()'), (error) => {
        throw error ?? new DbRuntimeError('JD2065', 'the job is already settled', { docPath: '/jobs' });
      });
    });
  };

  /** §4: the jittered exponential backoff — the suite's one backoff
   * (`@jarenjs/core/retry`), its equal-jitter policy: never under half the
   * capped delay, so a busy queue still spreads its retries. */
  const backoffOf = (attempts, workerDefaults) => Math.round(backoffDelay({
    policy: 'equal',
    baseMs: workerDefaults?.backoffBase ?? defaults.backoffBase,
    maxMs: workerDefaults?.backoffCap ?? defaults.backoffCap,
    random,
  }, attempts));

  /**
   * Renew a lease: a NEW token, a later expiry, the same attempt
   * and the same generation — a renewal is not a new attempt. The lease
   * it answers replaces the one it was given, and that one then fails
   * every settling call, so a reference kept across a renewal can never
   * quietly come back to life.
   * @param {any} lease - the lease the claim (or the last renew) returned
   * @param {{ leaseMs?: number }} [renewOptions]
   */
  const renew = (lease, renewOptions) => {
    const misuse = requireLease(lease, 'renew()');
    if (misuse !== null) throw misuse;
    readOptionsOrNull(renewOptions, RENEW_OPTIONS, 'jobs.renew');
    requireMilliseconds('renew', 'leaseMs', renewOptions?.leaseMs, { positive: true });
    const at = now();
    return chain(prepared('renew').get([
      at + (renewOptions?.leaseMs ?? defaults.leaseMs), uuid(),
      at, lease.jobId, lease.token, at,
      ]), (row) => (row === undefined
      ? chain(refuseSettlement(lease, 'renew()'), (error) => {
        // a settled job cannot be renewed, whoever settled it
        throw error ?? new DbRuntimeError('JD2065',
          `renew() refused: job '${lease.jobId}' is already settled`,
          { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
      })
      : leaseOf(row)));
  };

  /** A successful or already landed settlement has the same public answer.
   * @param {any} out @param {any} lease @param {string} verb
   * @param {readonly string[]} writes the states `verb` settles a job in */
  const settled = (out, lease, verb, writes) => Number(out.changes ?? 0) > 0
    ? true : chain(refuseSettlement(lease, verb, writes), (error) => {
      if (error !== null) throw error;
      return true;
    });

  /**
   * Complete a leased job — guarded by the fence, exactly-once against
   * the store (§3). A result JSON cannot express is refused HERE, before
   * any write, so the caller can fail the attempt instead of the worker.
   * @param {any} lease
   * @param {any} result
   * @throws {TypeError} when the result is not representable
   */
  const complete = (lease, result) => {
    const misuse = requireLease(lease, 'complete()');
    if (misuse !== null) throw misuse;
    const serialized = serializeResult(result);
    if (!('text' in serialized)) throw new TypeError(serialized.reason);
    const at = now();
    return chain(
      prepared('complete').run([
        serialized.text, at, lease.jobId, lease.token, at,
      ]), (out) => settled(out, lease, 'complete()', COMPLETE_WRITES));
  };

  /** Fail a leased job: schedule the retry or dead-letter (§4). */
  const fail = (lease, error, workerDefaults) => {
    const misuse = requireLease(lease, 'fail()');
    if (misuse !== null) throw misuse;
    return chain(get(lease.jobId), (job) => {
      if (job === undefined) {
        return chain(refuseSettlement(lease, 'fail()'), (refusal) => {
          throw refusal ?? new DbRuntimeError('JD2065',
            `fail() refused: job '${lease.jobId}' is unknown`,
            { docPath: '/jobs', collection: names.jobs, key: lease.jobId });
        });
      }
      const terminal = job.attempts >= job.maxAttempts;
      const at = now();
      const statement = terminal
        ? prepared('dead')
        : prepared('retry');
      // host code decides what it throws; reading it must not throw back
      const message = describeValue(error);
      const params = terminal
        ? [message, at, lease.jobId, lease.token, at]
        : [message, at + backoffOf(job.attempts, workerDefaults), at,
          lease.jobId, lease.token, at];
      return chain(statement.run(params), (out) => settled(out, lease, 'fail()', FAIL_WRITES));
    });
  };

  /**
   * §7: the flow checkpoint store bound to ONE claimed attempt. Every
   * row it writes is stamped with that attempt's generation, and that
   * is what keeps a corpse from erasing the living:
   *
   *  - `save` carries the same fence as any other settling call, so a
   *    superseded or expired attempt writes nothing;
   *  - `load` reads what was written up to and including this
   *    generation, so a re-claimed attempt resumes from its
   *    predecessor's work rather than from nothing;
   *  - `complete`'s prune deletes only generations at or below the
   *    settling lease's, so a stale settlement cannot take a newer
   *    attempt's checkpoints with it.
   *
   * @param {{ id: string, lease?: any, leaseOwner?: string | null }} job -
   *   a claim result, which carries its own lease
   */
  const checkpointsFor = (job) => {
    const lease = job?.lease;
    const generation = isLease(lease) ? lease.generation : 0;
    return {
      inspect: (runId, nodeId) => chain(
        prepared('cpIdentity').get([runId, nodeId, generation]),
        (row) => chain(prepared('cpHasValues').get([runId, nodeId, generation]),
        (other) => ({ value: row === undefined ? undefined : JSON.parse(row.value), hasValues: other !== undefined }))),
      load: (runId) => chain(
        prepared('cpLoad').all([runId, generation]),
        (rows) => (rows.length === 0
          ? null
          : {
            values: Object.fromEntries(
              rows.map((row) => [row.node_id, JSON.parse(row.value)])),
          })),
      save: (runId, nodeId, value) => writing(() => {
        const misuse = requireLease(lease, 'checkpoint save()');
        if (misuse !== null) throw misuse;
        const at = now();
        return chain(
          prepared('cpFence').get([runId, lease.token, at]),
          (row) => {
            if (row === undefined) {
              return chain(refuseSettlement({ ...lease, jobId: runId }, 'checkpoint save()'),
                (error) => {
                  // a checkpoint is not a settlement: writing one after the
                  // job is settled is still refused, whoever settled it
                  throw error ?? new DbRuntimeError('JD2065',
                    `checkpoint save() refused: job '${runId}' is already settled`,
                    { docPath: '/jobs', collection: names.jobs, key: runId });
                });
            }
            return prepared('cpSave')
              .run([runId, nodeId, storedJson(value, 'checkpoint save(): the value'), generation]);
          });
      }),
      complete: (runId, result) => connection.transaction(() => chain(
        complete(lease, result),
        () => prepared('cpPrune').run([runId, generation]))),
    };
  };

  /** @type {Set<any>} */
  const workers = new Set();

  /**
   * The attempts in flight in THIS process, by job id: what `cancel`
   * aborts and waits on. One attempt per job at a time — the fence
   * guarantees it — so the job id is the key, and it follows renewals
   * where a token would not.
   * @type {Map<string, { controller: AbortController, cancelled: boolean, done: Promise<void> }>}
   */
  const attemptsByJob = new Map();

  // ————— administration (§10): mechanism, never schedule —————

  const JOB_STATES = Object.freeze(['pending', 'leased', 'done', 'failed', 'dead', 'cancelled']);
  /** The states a job has when nothing more will happen to it on its own. */

  /**
   * A keyset cursor over the queue, by job id: one record per pull, the
   * record `get` answers. Filters are a closed state and a kind;
   * `after` continues past an id; `limit` bounds the items. The cursor
   * is the store's own — cancellation at row boundaries (`JD2072` /
   * `JD2075`), the driver's streaming class, every driver failure
   * classified — and the store admits it per pull, giving the event loop
   * a turn between pulls by `yieldEvery`.
   * @param {{ state?: string, kind?: string, after?: string, limit?: number,
   *   signal?: AbortSignal, deadline?: number, yieldEvery?: { rows?: number, ms?: number } }} [pageOptions]
   */
  const page = (pageOptions = undefined) => {
    readOptionsOrNull(pageOptions, PAGE_OPTIONS, 'jobs.page');
    // the store's root admission paces the cursor by it (MODEL-FORMAT §5.1)
    readYieldEvery(pageOptions, 'jobs.page');
    const state = pageOptions?.state;
    if (state !== undefined && !JOB_STATES.includes(state)) {
      throw new TypeError(`page: state is one of ${JOB_STATES.map((s) => `'${s}'`).join(', ')}, got ${
        JSON.stringify(state)}`);
    }
    const kind = pageOptions?.kind;
    if (kind !== undefined && (typeof kind !== 'string' || kind === ''))
      throw new TypeError('page: kind is a non-empty string');
    const after = pageOptions?.after;
    if (after !== undefined && typeof after !== 'string')
      throw new TypeError('page: after is the id to continue past');
    const limit = pageOptions?.limit ?? PAGE_LIMIT_DEFAULT;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('page: limit is a positive integer');
    const page = sql.page(state, kind, after, limit);
    // a statement of its own per cursor: two live iterators over one
    // cached statement invalidate each other at the driver. It is given
    // back when the cursor ends — exhausted, returned or aborted — so a
    // binding that keeps every preparation (a worker, up to its
    // `maxStatements`) holds no more slots however many pages are drained
    return createCursor({
      ...rowClassOf(connection),
      signal: pageOptions?.signal, deadline: pageOptions?.deadline, now,
      wrap: wrapJobs,
      open: () => iterateStatementOnce(connection, page.sql, page.params),
      items: (row) => [publicJob(row)],
    });
  };

  /**
   * Cancel a job. Queued (pending or failed): the enqueue-time identity
   * authorises, and the row settles as `cancelled` in one write. Claimed:
   * the CURRENT lease authorises, exactly as every settling call (§3) —
   * the fenced write settles the row, and an attempt of this process is
   * aborted through its signal. Answers `true` when this call cancelled
   * it, `false` when it already was; refuses `JD2065` (unknown or
   * settled), `JD2068` (claimed, no lease given), or the lease's own
   * `JD2066`/`JD2067`. The wind-up of a local attempt is awaited by the
   * store, outside the gate the handler's own settlement needs.
   * @param {string} id
   * @param {{ lease?: any, signal?: AbortSignal, deadline?: number }} [cancelOptions]
   */
  const cancel = (id, cancelOptions = undefined) => {
    if (typeof id !== 'string' || id === '') throw new TypeError('cancel: id is a non-empty string');
    readOptionsOrNull(cancelOptions, CANCEL_OPTIONS, 'jobs.cancel');
    refuseCancelled(cancelOptions, now, { abortCode: 'JD2081', aborted: 'cancel() ran', passed: 'cancel() ran' });
    const lease = cancelOptions?.lease;
    const at = now();
    /** Abort a local attempt, so its handler winds up with a coded reason. */
    const abortLocal = () => {
      const attempt = attemptsByJob.get(id);
      if (attempt === undefined) return;
      attempt.cancelled = true;
      attempt.controller.abort(new DbRuntimeError('JD2065',
        `job '${id}' was cancelled; this attempt no longer speaks for it`,
        { docPath: '/jobs', collection: names.jobs, key: id }));
    };
    if (lease === undefined) {
      return chain(prepared('cancelQueued').run([at, id]), (out) => {
        if (Number(out.changes ?? 0) > 0) return true;
        return chain(get(id), (job) => {
          if (job === undefined) {
            throw new DbRuntimeError('JD2065', `cancel() refused: job '${id}' is unknown`,
              { docPath: '/jobs', collection: names.jobs, key: id });
          }
          if (job.state === 'cancelled') return false;
          if (job.state === 'leased') {
            throw new DbRuntimeError('JD2068',
              `cancel() refused: job '${id}' is claimed — cancelling a claimed job takes the lease `
              + 'its attempt holds (cancel(id, { lease })), so no stranger settles another\'s work',
              { docPath: '/jobs', collection: names.jobs, key: id });
          }
          throw new DbRuntimeError('JD2065',
            `cancel() refused: job '${id}' is '${job.state}', already settled`,
            { docPath: '/jobs', collection: names.jobs, key: id });
        });
      });
    }
    const misuse = requireLease(lease, 'cancel()');
    if (misuse !== null) throw misuse;
    if (lease.jobId !== id) throw new TypeError('cancel: the lease belongs to another job');
    return chain(prepared('cancelLeased').run([at, id, lease.token, at]), (out) => {
      if (Number(out.changes ?? 0) > 0) {
        abortLocal();
        return true;
      }
      return chain(refuseSettlement(lease, 'cancel()', CANCEL_WRITES), (error) => {
        if (error !== null) throw error;
        // this attempt already settled it as cancelled: idempotent
        abortLocal();
        return false;
      });
    });
  };

  /** The wind-up of a local in-flight attempt of `id`, or nothing. */
  const settledLocally = (id) => attemptsByJob.get(id)?.done ?? null;

  /**
   * Return a failed, dead, cancelled or lease-expired job to the queue
   * at the clock's instant — the queue's own ordering. The attempt
   * history is kept: a requeued job's `attempts` counts every claim it
   * ever had, and the next claim increments it, so `maxAttempts` still
   * bounds what follows. Answers `true` when the row moved, `false` when
   * it already was pending; a live lease refuses `JD2068` (requeue is
   * not a steal), unknown or done `JD2065`.
   * @param {string} id
   * @param {{ signal?: AbortSignal, deadline?: number }} [requeueOptions]
   */
  const requeue = (id, requeueOptions = undefined) => {
    if (typeof id !== 'string' || id === '') throw new TypeError('requeue: id is a non-empty string');
    readOptionsOrNull(requeueOptions, REQUEUE_OPTIONS, 'jobs.requeue');
    refuseCancelled(requeueOptions, now, { abortCode: 'JD2081', aborted: 'requeue() ran', passed: 'requeue() ran' });
    const at = now();
    return chain(prepared('requeue').run([at, at, id, at]), (out) => {
      if (Number(out.changes ?? 0) > 0) {
        wakeAll();
        return true;
      }
      return chain(get(id), (job) => {
        if (job === undefined) {
          throw new DbRuntimeError('JD2065', `requeue() refused: job '${id}' is unknown`,
            { docPath: '/jobs', collection: names.jobs, key: id });
        }
        if (job.state === 'pending') return false;
        if (job.state === 'leased') {
          throw new DbRuntimeError('JD2068',
            `requeue() refused: job '${id}' holds a live lease — requeue is not a steal; cancel the `
            + 'attempt with its lease, or wait for the lease to expire',
            { docPath: '/jobs', collection: names.jobs, key: id });
        }
        throw new DbRuntimeError('JD2065',
          `requeue() refused: job '${id}' is '${job.state}' — a completed job is not re-run`,
          { docPath: '/jobs', collection: names.jobs, key: id });
      });
    });
  };

  /**
   * Explicitly discard one inactive run's checkpoints and start a new attempt
   * budget. The caller must name the observed generation; a concurrent claim
   * or reset invalidates that authorization. External task effects are not undone.
   * @param {string} id
   * @param {{ expectedGeneration: number, signal?: AbortSignal, deadline?: number }} resetOptions
   */
  const reset = (id, resetOptions) => {
    if (typeof id !== 'string' || id === '') throw new TypeError('reset: id is a non-empty string');
    readOptionsOrNull(resetOptions, RESET_OPTIONS, 'jobs.reset');
    const expected = resetOptions?.expectedGeneration;
    if (!Number.isSafeInteger(expected) || expected < 0)
      throw new TypeError('reset: expectedGeneration is the observed non-negative lease generation');
    refuseCancelled(resetOptions, now, { abortCode: 'JD2081', aborted: 'reset() ran', passed: 'reset() ran' });
    const at = now();
    return connection.transaction(() => chain(
      prepared('resetJob').run([at, at, id, expected, at]),
      (out) => {
        if (Number(out.changes ?? 0) === 0) return chain(get(id), (job) => {
          const code = job?.state === 'leased' && job.leaseUntil > at ? 'JD2068'
            : job !== undefined && job.leaseGeneration !== expected ? 'JD2066' : 'JD2065';
          throw new DbRuntimeError(code,
            `reset() refused: job '${id}' is unknown, completed, actively leased, or its generation changed; read it again before resetting`,
            { docPath: '/jobs', collection: names.jobs, key: id });
        });
        return chain(prepared('resetCheckpoints').run([id]),
          (removed) => { wakeAll(); return { reset: true, discarded: Number(removed.changes ?? 0), generation: expected + 1 }; });
      }));
  };

  /**
   * Delete settled jobs (done, dead, cancelled) whose last change is
   * older than `settledBefore`, of the `kinds` it names when it names
   * some (exact names; every kind otherwise), oldest first, at most
   * `limit` of them, with their checkpoints — one transaction. The horizon is required:
   * a sweep with none is retention policy, which is the host's. A
   * second identical sweep answers `{ removed: 0 }`.
   * @param {{ settledBefore: number, kinds?: string[], limit?: number, signal?: AbortSignal, deadline?: number }} sweepOptions
   */
  const sweep = (sweepOptions) => {
    readOptionsOrNull(sweepOptions, SWEEP_OPTIONS, 'jobs.sweep');
    const horizon = sweepOptions?.settledBefore;
    if (typeof horizon !== 'number' || !Number.isFinite(horizon))
      throw new TypeError('sweep: settledBefore is required — an epoch in milliseconds before which a settled job is swept');
    const limit = sweepOptions?.limit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
      throw new TypeError('sweep: limit is a positive integer');
    const kinds = kindsOption('sweep', sweepOptions?.kinds) ?? [];
    refuseCancelled(sweepOptions, now, { abortCode: 'JD2081', aborted: 'sweep() ran', passed: 'sweep() ran' });
    const statements = sql.sweep(limit !== undefined, kinds.length);
    const params = [horizon, ...kinds, ...(limit === undefined ? [] : [limit])];
    const next = (i) => chain(prepared(`sweep:${limit !== undefined}:${kinds.length}:${i}`, statements[i]).run(params),
      (out) => i + 1 < statements.length ? next(i + 1) : { removed: Number(out.changes ?? 0) });
    return connection.transaction(() => next(0));
  };

  // ---- recurring schedules (§11) ----
  // The calendar half is `@jarenjs/db/schedules`: a store opened without it
  // carries no calendar, and every schedule call refuses by name.
  const scheduling = options.schedules?.attach({
    connection, prepared, now, bracket, writing, wake: wakeAll, storedJson, names,
    adopt: options.adopt === true, maxAttempts: defaults.maxAttempts,
    // the zone provider is the runtime's: never a host default
    provider: runtime.zoneProvider ?? null,
  }) ?? null;
  /** The refusal of a schedule call on a store opened without them. @param {string} what */
  const unscheduled = (what) => new DbCompileError('JD0016', `jobs.${what} needs recurring schedules enabled: open the store with `
    + "jobs: { schedules: jobSchedules() } from '@jarenjs/db/schedules'", `/jobs/${what}`);
  /** @param {'schedule' | 'unschedule' | 'schedules' | 'tick'} what */
  const scheduleCall = (what) => (/** @type {any[]} */ ...args) => {
    if (scheduling === null) throw unscheduled(what);
    return scheduling[what](...args);
  };

  /**
   * A worker's `tick` option read: `null` for none (absent, `null` or
   * `false`, as every other worker option reads `null`),
   * else the tick's own options. `true` is a tick at
   * its default limit. Refused at `createWorker`: without `jobs.schedules`
   * `JD0016`, as every schedule call is; a malformed one `TypeError`, or
   * `JD0013` for a member the tick does not read.
   * @param {unknown} tick
   * @returns {{ limit?: number } | null}
   */
  const workerTick = (tick) => {
    if (tick === undefined || tick === null || tick === false) return null;
    const object = tick !== null && typeof tick === 'object' && !Array.isArray(tick);
    if (tick !== true && !object) throw new TypeError('createWorker: "tick" is true, false or { limit }');
    if (scheduling === null) throw unscheduled('createWorker({ tick })');
    if (tick === true) return {};
    readOptions(tick, WORKER_TICK_OPTIONS, 'jobs.createWorker tick');
    const { limit } = /** @type {{ limit?: unknown }} */ (tick);
    // `tick()` reads a null limit as its default, and so does this
    if (limit === undefined || limit === null) return {};
    if (!Number.isSafeInteger(limit) || /** @type {number} */ (limit) < 1)
      throw new TypeError('tick: limit is a positive integer');
    return { limit: /** @type {number} */ (limit) };
  };

  /** A settling refusal, as opposed to a storage failure: the three
   * the fence raises mean this attempt no longer holds the job, and no
   * amount of retrying will change that. */
  const LOST_CODES = new Set(['JD2065', 'JD2066', 'JD2067']);
  const isLeaseLost = (error) => LOST_CODES.has(/** @type {any} */ (error)?.code);
  /** The store's gate refused the call because another caller holds the
   * connection — a transaction, or a store-level call still in flight:
   * at once under `transactions: 'strict'`, after `queueTimeout` in the
   * queue under `'wait'`. `JD0012` means exactly that on a worker's path,
   * and the call never ran, so it decided nothing. */
  const isContended = (error) => /** @type {any} */ (error)?.code === 'JD0012';

  /**
   * §6: N claim-execute loops over one handler registry.
   * @param {{ handlers: Record<string, Function>, concurrency?: number,
   *   pollInterval?: number, leaseMs?: number, owner?: string,
   *   backoffBase?: number, backoffCap?: number, renew?: boolean,
   *   onOutcome?: (event: any) => void, effectSafety?: (job: any, context: any) => any,
   *   tick?: boolean | { limit?: number } }} workerOptions - `tick` fires the due
   *   recurring schedules before each claim (§11), as `jobs.tick()` would
   */
  const createWorker = (workerOptions) => {
    const handlers = workerOptions?.handlers;
    if (workerOptions?.effectSafety !== undefined && typeof workerOptions.effectSafety !== 'function') throw new TypeError('effectSafety must be a function');
    if (handlers === null || typeof handlers !== 'object'
      || Object.keys(handlers).length === 0
      || Object.values(handlers).some((handler) => typeof handler !== 'function')) {
      throw new TypeError(
        'createWorker: "handlers" must be a non-empty object of functions');
    }
    readOptions(workerOptions, WORKER_OPTIONS, 'jobs.createWorker');
    const kinds = Object.keys(handlers);
    if (kinds.includes('')) throw new TypeError('createWorker: a handler\'s kind is a non-empty string, as enqueue reads one');
    if (workerOptions.owner != null && (typeof workerOptions.owner !== 'string' || workerOptions.owner === ''))
      throw new TypeError('createWorker: "owner" is a non-empty string');
    if (workerOptions.renew != null && typeof workerOptions.renew !== 'boolean')
      throw new TypeError('createWorker: "renew" is true or false');
    if (workerOptions.onOutcome != null && typeof workerOptions.onOutcome !== 'function')
      throw new TypeError('createWorker: "onOutcome" is a function');
    requireMilliseconds('createWorker', 'pollInterval', workerOptions.pollInterval, { timer: true });
    requireMilliseconds('createWorker', 'leaseMs', workerOptions.leaseMs, { positive: true });
    requireMilliseconds('createWorker', 'backoffBase', workerOptions.backoffBase);
    requireMilliseconds('createWorker', 'backoffCap', workerOptions.backoffCap);
    requireMilliseconds('createWorker', 'stopGraceMs', workerOptions.stopGraceMs, { timer: true });
    const tickOptions = workerTick(workerOptions.tick);
    const owner = workerOptions.owner ?? uuid();
    const concurrency = workerOptions.concurrency ?? 1;
    if (!(Number.isInteger(concurrency) && concurrency >= 1)) {
      // `Array.from({ length: 0 })` started a worker that never claimed
      throw new TypeError('createWorker: "concurrency" is a positive integer');
    }
    const pollInterval = workerOptions.pollInterval ?? defaults.pollInterval;
    const leaseMs = workerOptions.leaseMs ?? defaults.leaseMs;
    // three renewals fit inside one lease, so two may fail — to a
    // stalled event loop or a busy database — before the attempt is
    // actually at risk. A handler that must not outlive its lease says
    // `renew: false` and gets the old behaviour, deliberately.
    const renewing = workerOptions.renew !== false;
    // a third of the lease, and no longer than a timer keeps: a longer delay fires
    // every millisecond
    const renewEvery = Math.min(TIMER_MAX, Math.max(1, Math.floor(leaseMs / 3)));
    // a settlement the gate refused as contended is tried again at the
    // worker's own poll cadence, and never less often than it renews, so
    // a retry lands inside the lease it is made under while there is one
    const settleRetryMs = Math.min(pollInterval, renewEvery);
    const stats = {
      claims: 0, completions: 0, failures: 0, polls: 0, wakes: 0, claimErrors: 0,
      /** Attempts cancelled through `cancel()` while their handler ran. */
      cancellations: 0,
      /** Leases replaced while a handler was still running. */
      renewals: 0,
      /** Schedule ticks run before a claim (`tick`), and the ones that failed. */
      ticks: 0,
      tickErrors: 0,
      /** Attempts whose lease was lost mid-flight: aborted, and NEVER
       * counted as a completion or a failure, because this attempt no
       * longer speaks for the job. */
      lostSettlements: 0,
    };

    /** Tell the host what became of one attempt. An observer that throws
     * must never affect the loop (the app.observe discipline). */
    const notify = (event) => {
      const observer = workerOptions.onOutcome;
      if (typeof observer !== 'function') return;
      try {
        observer(Object.freeze(event));
      }
      catch {
        // deliberately swallowed; the attempt has already settled
      }
    };

    /**
     * The attempts this worker has in flight, keyed by the FENCE TOKEN.
     * Never by owner and never by job id: one worker reuses one owner for
     * every attempt it makes, and a re-claim of the same job is a
     * different attempt that must not collide with its predecessor's
     * bookkeeping.
     * @type {Map<string, any>}
     */
    const attempts = new Map();

    /**
     * Every store operation this worker itself starts — claims,
     * renewals, its checkpoint stores, settlements — while it is in
     * flight. `stop()` waits for the set to drain after the timers are
     * disarmed, so no worker-started database operation can still be
     * running when the caller closes the store: the quiescence half of
     * shutdown, separate from (and never sharing a promise with) the
     * grace-bounded handler drain.
     * @type {Set<Promise<any>>}
     */
    const controlIo = new Set();
    /**
     * Run one worker-owned store operation through the root gate,
     * tracked for quiescence. A `signal` (the worker's shutdown) takes
     * a still-queued call off the connection's queue, so a stop never
     * waits out a stranger's transaction just to cancel a claim.
     * @param {() => any} fn
     * @param {string} what
     * @param {AbortSignal} [signal]
     * @returns {Promise<any>}
     */
    const io = (fn, what, signal) => {
      const running = Promise.resolve().then(() => gate(fn, what, signal));
      controlIo.add(running);
      const done = () => controlIo.delete(running);
      running.then(done, done);
      return running;
    };

    let running = false;
    /** @type {Promise<void>[]} */
    let loops = [];
    /** @type {Set<{ timer: any, wake: () => void }>} */
    const sleepers = new Set();

    const sleep = () => new Promise((resolve) => {
      /** @type {{ timer: any, wake: () => void }} */
      const sleeper = {
        timer: setTimeout(() => {
          sleepers.delete(sleeper);
          stats.polls += 1;
          resolve(undefined);
        }, pollInterval),
        wake: () => {
          clearTimeout(sleeper.timer);
          sleepers.delete(sleeper);
          stats.wakes += 1;
          resolve(undefined);
        },
      };
      sleepers.add(sleeper);
    });
    const onWake = () => {
      for (const sleeper of [...sleepers]) sleeper.wake();
    };

    /** Aborted when `stop()` is called: the handler's cue to wind up. */
    let shutdown = new AbortController();
    /**
     * The per-`start()` loop session. When a `stop()` grace deadline
     * expires the session is cancelled: a loop that could not be
     * drained must abandon its job — no completion or failure write,
     * no further claim, no re-armed poll timer — because the store it
     * would touch is the one the caller is about to close. The
     * abandoned lease expires and the next claim re-runs the job, or
     * dead-letters it when this was its final attempt (§5).
     * A later `start()` opens a NEW session, so a cancelled loop can
     * never be revived.
     */
    let session = { cancelled: false };
    /**
     * Set while a `stop()` runs, and `start()` refused until it resolves:
     * the stopping loops test `running`, so a new session started under
     * them would revive them beside its own loops, and the stop would then
     * cancel the new session and unregister the worker.
     */
    let stopping = false;
    /** In-flight handler count, so `stop()` can report what it left. */
    let inFlight = 0;

    /**
     * The lease this attempt LOST, and everything that follows from it:
     * the renewal timer stops, the handler's signal aborts so it writes
     * nothing else, and the attempt is barred from settling — because
     * another attempt holds the job now, and a settlement from here
     * would discard its work.
     */
    const loseLease = (attempt, error) => {
      if (attempt.lost !== null) return;
      attempt.lost = error;
      clearTimeout(attempt.timer);
      attempt.timer = null;
      attempt.controller.abort(error);
    };

    /** Arm the next renewal. Each one REPLACES the lease (a lease is immutable), so the
     * attempt's newest lease is the only one that settles anything.
     * Never re-armed once the worker is stopping: after `stop()`
     * resolves, no control path may arm a timer. */
    const armRenewal = (attempt) => {
      if (!renewing || !running || attempt.lost !== null || attempt.settled) return;
      attempt.timer = setTimeout(() => {
        if (attempt.lost !== null || attempt.settled) return;
        io(() => chain(renew(attempt.lease, { leaseMs }), (next) => {
          // adopted INSIDE the gated call: when it ends, the gate hands the
          // connection straight to the next queued call, and a settlement
          // queued behind this renewal must read the lease it just minted —
          // with the old one the fence refuses it as superseded
          if (!attempt.settled) {
            attempts.delete(attempt.lease.token);
            attempt.lease = next;
            attempts.set(next.token, attempt);
            stats.renewals += 1;
          }
          return next;
        }), 'a lease renewal', shutdown.signal)
          .then(() => armRenewal(attempt))
          .catch((error) => {
            // Only the fence's three codes (LOST_CODES) prove this
            // attempt no longer holds the job. Anything else — a busy
            // database, a queue refusal, the shutdown cancelling a
            // queued renewal — is a storage problem the NEXT renewal may
            // well survive: the current immutable lease stays in force,
            // the handler's signal stays live, and the next renewal is
            // armed while there is time. If the lease truly expires
            // first, the next fenced call answers JD2067 and THAT is the
            // one lost outcome; no uncoded "maybe lost" is ever minted.
            if (isLeaseLost(error)) loseLease(attempt, error);
            else armRenewal(attempt);
          });
      }, renewEvery);
      attempt.timer.unref?.();
    };

    /** Everything one in-flight attempt owns, filed under its token. */
    const beginAttempt = (job) => {
      const controller = new AbortController();
      // what a cancelling caller waits on, resolved by `endAttempt`
      const { promise: done, resolve: finish } = Promise.withResolvers();
      const attempt = {
        job, lease: job.lease, controller, lost: null, settled: false, timer: null,
        // the stop of the session that claimed it: once aborted, never again
        // this attempt's to settle, whatever a later start() does
        shutdown: shutdown.signal,
        // the handler winds up for either reason: the worker is stopping,
        // or the job is no longer this attempt's to finish
        signal: AbortSignal.any([shutdown.signal, controller.signal]),
        /** Set by `cancel()`: the attempt's outcome is a cancellation. */
        cancelled: false,
        finish,
        done,
      };
      attemptsByJob.set(job.id, attempt);
      // the checkpoint store follows the attempt's CURRENT lease: a
      // renewal replaced the token, and a store bound to the old one
      // would be refused by the fence it is supposed to satisfy. Its
      // operations are worker control I/O — root-gated and tracked —
      // so a checkpoint can neither join an unrelated application
      // transaction nor still be writing when stop() has resolved
      attempt.checkpoints = {
        inspect: (runId, nodeId) => io(() =>
          checkpointsFor({ ...job, lease: attempt.lease }).inspect(runId, nodeId), 'a checkpoint identity read'),
        load: (runId) => io(() =>
          checkpointsFor({ ...job, lease: attempt.lease }).load(runId), 'a checkpoint read'),
        save: (runId, nodeId, value) => io(() =>
          checkpointsFor({ ...job, lease: attempt.lease }).save(runId, nodeId, value),
        'a checkpoint save'),
        complete: (runId, result) => io(() =>
          checkpointsFor({ ...job, lease: attempt.lease }).complete(runId, result),
        'a checkpoint settlement'),
      };
      attempts.set(job.lease.token, attempt);
      armRenewal(attempt);
      return attempt;
    };

    const endAttempt = (attempt) => {
      attempt.settled = true;
      clearTimeout(attempt.timer);
      attempt.timer = null;
      attempts.delete(attempt.lease.token);
      if (attemptsByJob.get(attempt.job.id) === attempt) attemptsByJob.delete(attempt.job.id);
      attempt.finish();
    };

    /** The outcome of an attempt `cancel()` settled: neither a
     * completion nor a failure, and not a loss — the job was taken
     * from this attempt on purpose, by name. */
    const recordCancelled = (attempt) => {
      stats.cancellations += 1;
      notify({
        outcome: 'cancelled',
        jobId: attempt.job.id, kind: attempt.job.kind,
        attempt: attempt.lease.attempt, generation: attempt.lease.generation,
      });
    };

    /**
     * An attempt that no longer holds its job. It is its OWN outcome:
     * counting it as a completion is what let a corpse report success
     * over work another attempt was still doing, and counting it as a
     * failure would burn a retry the job never spent.
     */
    const recordLost = (attempt, phase, error) => {
      stats.lostSettlements += 1;
      notify({
        outcome: 'lost', phase,
        jobId: attempt.job.id, kind: attempt.job.kind,
        attempt: attempt.lease.attempt, generation: attempt.lease.generation,
        code: /** @type {any} */ (error)?.code ?? null,
        reason: describeValue(error),
      });
    };

    /** Wait `settleRetryMs` before settling again. The attempt's signal cuts
     * it short: it aborts on `stop()`, on a cancellation and on a lost
     * lease — each an outcome the next turn of `settle` records. */
    const settleLater = (attempt) => new Promise((resolve) => {
      const { signal } = attempt;
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve(undefined);
      };
      // already aborted, still one timer turn: two tries never follow each
      // other inside one turn of the event loop, whatever decides the next
      const timer = setTimeout(done, signal.aborted ? 0 : settleRetryMs);
      if (!signal.aborted) signal.addEventListener('abort', done, { once: true });
    });

    /**
     * Write one attempt's settlement — `write(lease)` under the attempt's
     * CURRENT lease — reading a contended gate as "not yet", exactly as a
     * renewal does: the write never ran, so it is tried again after
     * `settleRetryMs` until the gate admits it. Admitted, it lands once,
     * or the fence answers that the lease was lost meanwhile and that is
     * the attempt's one loss; any other refusal is thrown, as before.
     * Between tries an outcome decided elsewhere wins: `stop()` abandons
     * the settlement — no outcome, the leased row recovers by expiry
     * (§5), as a cancelled loop's does — and a cancellation or a lost
     * lease is recorded as itself.
     * @param {any} attempt
     * @param {{ cancelled: boolean }} loopSession
     * @param {'completion' | 'failure'} phase
     * @param {(lease: any) => any} write
     * @returns {Promise<boolean>} whether the write landed (`false`: another
     *   outcome was recorded instead, or none was)
     */
    const settle = async (attempt, loopSession, phase, write) => {
      for (;;) {
        try {
          await io(() => write(attempt.lease), 'a job settlement');
          return true;
        }
        catch (error) {
          if (isLeaseLost(error)) {
            // a cancellation that landed first took the job on purpose
            if (attempt.cancelled) recordCancelled(attempt);
            else recordLost(attempt, phase, error);
            return false;
          }
          if (!isContended(error)) throw error;
        }
        // the attempt's own session decides, not `running`: a start() made
        // before this stop() drained must not revive the write, whose signal
        // stays aborted, so its pause would shrink to one timer turn
        if (!attempt.shutdown.aborted && !loopSession.cancelled) await settleLater(attempt);
        if (attempt.shutdown.aborted || loopSession.cancelled) return false;
        if (attempt.cancelled) {
          recordCancelled(attempt);
          return false;
        }
        if (attempt.lost !== null) {
          recordLost(attempt, phase, attempt.lost);
          return false;
        }
      }
    };

    /**
     * Record one failed attempt. Reporting a failure must never itself
     * fail the loop, so a storage error here is swallowed after the
     * attempt count has already been incremented by the claim — but a
     * FENCE refusal is not a storage error: it says this attempt does
     * not hold the job, and that is a lost settlement, not a failure.
     * Nor is a contended gate one: `settle` waits it out, and a failure
     * whose write was never admitted is never reported.
     * @param {any} attempt
     * @param {unknown} error
     * @param {{ cancelled: boolean }} loopSession
     */
    const recordFailure = async (attempt, error, loopSession) => {
      try {
        if (!await settle(attempt, loopSession, 'failure', (lease) => fail(lease, error, workerOptions))) return;
      }
      catch {
        // the lease will expire and the job will be re-claimed, or dead-lettered
        // when this was its final attempt (§5);
        // a worker must not die because the failure write failed
      }
      stats.failures += 1;
      notify({
        outcome: 'failed',
        jobId: attempt.job.id, kind: attempt.job.kind,
        attempt: attempt.lease.attempt, generation: attempt.lease.generation,
        reason: describeValue(error),
      });
    };

    /** @param {{ cancelled: boolean }} loopSession */
    const runOne = async (job, loopSession) => {
      stats.claims += 1;
      inFlight += 1;
      const attempt = beginAttempt(job);
      try {
        let result;
        try {
          const context = { job, lease: () => attempt.lease, checkpoints: attempt.checkpoints, signal: attempt.signal,
            pause: () => io(() => cancel(job.id, { lease: attempt.lease }), 'a durable effect pause') };
          const admitted = workerOptions.effectSafety === undefined || await workerOptions.effectSafety(job, context) === true;
          if (!admitted) { await context.pause(); recordCancelled(attempt); return; }
          result = await handlers[job.kind](job.payload, context);
        }
        catch (error) {
          // past cancellation the store is closing: leave the leased
          // row to expiry-based recovery (§5) instead of racing it
          if (loopSession.cancelled) return;
          if (attempt.cancelled) {
            recordCancelled(attempt);
            return;
          }
          if (attempt.lost !== null) {
            recordLost(attempt, 'failure', attempt.lost);
            return;
          }
          await recordFailure(attempt, error, loopSession);
          return;
        }
        if (loopSession.cancelled) return;
        if (attempt.cancelled) {
          // it may have produced a result; the job was cancelled under it
          recordCancelled(attempt);
          return;
        }
        if (attempt.lost !== null) {
          // it may have produced a perfectly good result; it is simply
          // not this attempt's to record any more
          recordLost(attempt, 'completion', attempt.lost);
          return;
        }
        let landed;
        try {
          // a §7 handler may have completed transactionally already;
          // settling twice from ONE attempt is idempotent
          landed = await settle(attempt, loopSession, 'completion', (lease) => complete(lease, result ?? null));
        }
        catch (error) {
          // an unrepresentable result, or a storage failure at the
          // completion write: this attempt failed, the worker did not
          await recordFailure(attempt, error, loopSession);
          return;
        }
        if (!landed) return;
        stats.completions += 1;
        notify({
          outcome: 'completed',
          jobId: job.id, kind: job.kind,
          attempt: attempt.lease.attempt, generation: attempt.lease.generation,
        });
      }
      finally {
        endAttempt(attempt);
        inFlight -= 1;
      }
    };

    /**
     * The polls since this worker last probed for the schedule table, while
     * it is unknown: a `start()` probes at its first poll and again every
     * {@link SCHEDULE_PROBE_EVERY}th, so a table another process creates is
     * found within that many polls, and the idle polls between run exactly
     * the statements they would without `tick`. The store's own
     * `schedule()`, `schedules()` and `tick()` make the table known without
     * a probe.
     */
    let sinceProbe = 0;
    /** The tick in flight, which every loop polling meanwhile shares. @type {Promise<void> | null} */
    let ticking = null;
    /** Fire the due schedules before a claim. Never throws: a failure is counted, and the claim goes ahead. */
    const tickSchedules = async () => {
      const schedules = /** @type {any} */ (scheduling);
      try {
        if (!schedules.known()) {
          if (sinceProbe > 0) {
            sinceProbe = (sinceProbe + 1) % SCHEDULE_PROBE_EVERY;
            return;
          }
          sinceProbe = 1;
          let present;
          try { present = await io(() => schedules.present(), 'a worker schedule probe', shutdown.signal); }
          catch (error) {
            sinceProbe = 0; // unknown still: the next poll asks again
            throw error;
          }
          if (!present) return;
        }
        await io(() => schedules.tick(tickOptions), 'a worker tick', shutdown.signal);
        stats.ticks += 1;
      }
      catch (error) {
        // a tick the shutdown cancelled out of the queue is the stop working
        if (/** @type {any} */ (error)?.code !== 'JD2064') stats.tickErrors += 1;
      }
    };
    const tickBeforeClaim = () => {
      if (ticking === null) ticking = tickSchedules().finally(() => { ticking = null; });
      return ticking;
    };

    /** @param {{ cancelled: boolean }} loopSession */
    const loop = async (loopSession) => {
      while (running && !loopSession.cancelled) {
        if (tickOptions !== null) {
          await tickBeforeClaim();
          if (!running || loopSession.cancelled) return;
        }
        let job;
        try {
          job = await io(() => claim({ kinds, owner, leaseMs }),
            'a worker claim', shutdown.signal);
        }
        catch (error) {
          // a storage failure backs off to the poll — COUNTED, so a
          // worker on a read-only store is not silently idle forever.
          // A claim the shutdown cancelled out of the queue (JD2064) is
          // the stop working, not a storage error, and counts nothing.
          if (/** @type {any} */ (error)?.code !== 'JD2064') stats.claimErrors += 1;
          job = undefined;
        }
        if (!running || loopSession.cancelled) return;
        if (job === undefined) {
          await sleep();
          continue;
        }
        try {
          await runOne(job, loopSession);
        }
        catch {
          // `runOne` normalizes every handler outcome, so reaching here
          // means the normalization itself broke. The loop still must not
          // die: a stopped claim-execute loop drains nothing, silently.
          stats.failures += 1;
        }
      }
    };

    const worker = {
      stats: () => ({ ...stats, inFlight }),
      /** The leases this worker holds right now, newest token first. A
       * diagnostic, and the shape a test reads to prove the bookkeeping
       * is keyed by token rather than by owner. */
      leases: () => [...attempts.values()].map((attempt) => attempt.lease),
      start() {
        if (stopping) throw new TypeError('the worker is stopping: await stop() before starting it again');
        if (running) throw new TypeError('the worker is already started');
        running = true;
        shutdown = new AbortController();
        session = { cancelled: false };
        sinceProbe = 0;
        loops = Array.from({ length: concurrency }, () => loop(session));
        // a restart re-registers what stop() removed: the
        // wake-on-enqueue hook and the stopAll membership
        wakers.add(onWake);
        workers.add(worker);
        return worker;
      },
      /**
       * Stop claiming, signal in-flight handlers to abort, and wait for
       * the loops — but only up to `graceMs`. A handler that ignores its
       * signal cannot hold the process open; the resolved record says so
       * instead, and the lease expiry (§5) lets another worker re-claim
       * (or dead-letter a final attempt).
       * A loop the grace period could not drain is cancelled outright:
       * when its handler finally settles it exits without another
       * claim, store write or poll timer.
       *
       * Two obligations, never sharing one unresolved promise:
       *
       *  1. handler DRAIN is bounded by `graceMs` — a hostile handler is
       *     reported through `{ drained: false, inFlight }` rather than
       *     waited out;
       *  2. QUIESCENCE is unconditional — every claim, renewal,
       *     checkpoint and settlement this worker started is cancelled
       *     (a queued call leaves the connection queue on the shutdown
       *     signal) or drained before `stop()` resolves, and no timer is
       *     left armed, so the caller may close the store knowing no
       *     control path still touches it. A grace timeout may detach a
       *     handler; it may not leave a database operation behind it.
       * @param {{ graceMs?: number }} [stopOptions]
       * @returns {Promise<{ drained: boolean, inFlight: number }>}
       */
      async stop(stopOptions) {
        checkStopOptions(stopOptions);
        stopping = true;
        try {
          return await stopSession(stopOptions);
        }
        finally {
          stopping = false;
        }
      },
    };

    /** {@link worker}'s `stop()`, held while `stopping` is set.
     * @param {{ graceMs?: number } | undefined} stopOptions */
    const stopSession = async (stopOptions) => {
      running = false;
      shutdown.abort();
      onWake();
      const graceMs = stopOptions?.graceMs
        ?? workerOptions.stopGraceMs ?? defaults.stopGraceMs;
      /** @type {any} */
      let timer;
      const drained = await Promise.race([
        Promise.all(loops).then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), graceMs); }),
      ]);
      clearTimeout(timer);
      if (drained) loops = [];
      else {
        session.cancelled = true; // cancel what could not be drained
        // …and bar it from settling. §6.1's whole point is that a
        // cancelled loop touches the store the caller is about to
        // close no further. The abandoned lease then expires and the
        // job recovers by re-claim (a final attempt dead-letters, §5),
        // which is exactly what the cancellation means.
        for (const abandoned of attempts.values()) abandoned.settled = true;
      }
      // quiescence, on BOTH paths: no renewal timer stays armed (and
      // none re-arms — armRenewal refuses once `running` is false)…
      for (const attempt of attempts.values()) {
        clearTimeout(attempt.timer);
        attempt.timer = null;
      }
      // …and whatever control I/O is still in flight — a cancelled
      // queued claim, a renewal a timer fired before the stop, a
      // settlement the grace deadline raced — settles before stop()
      // does. Each is signal-cancelled or bounded by the connection's
      // own timeouts, so this wait is bounded too; the loop re-checks
      // because a settling failure may record itself with one more
      // write.
      while (controlIo.size > 0) await Promise.allSettled([...controlIo]);
      wakers.delete(onWake);
      workers.delete(worker);
      return { drained: drained === true, inFlight };
    };
    wakers.add(onWake);
    workers.add(worker);
    return worker;
  };

  return {
    ready,
    enqueue,
    get,
    counts,
    claim,
    renew,
    assertLease,
    complete,
    fail,
    checkpointsFor,
    createWorker,
    page,
    cancel,
    settledLocally,
    requeue,
    reset,
    sweep,
    schedule: scheduleCall('schedule'),
    unschedule: scheduleCall('unschedule'),
    schedules: scheduleCall('schedules'),
    tick: scheduleCall('tick'),
    /** Stop every worker, bounded. Resolves to the per-worker outcome so
     * `close()` can report a handler it could not wait out rather than
     * hanging on it. */
    stopAll: (stopOptions) =>
      Promise.all([...workers].map((worker) => worker.stop(stopOptions))),
  };
}
