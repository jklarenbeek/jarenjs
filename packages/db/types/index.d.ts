/**
 * Hand-authored declarations for @jarenjs/db — the deliberate public
 * type surface (hand-authored declarations rather than emitted ones —
 * the same decision linq made): the implementation stays plain JSDoc'd
 * JavaScript, and this
 * file is the contract. Anti-drift: the adopter surface is exercised
 * value-position in `test/consumer/types.ts`, and the generated-types
 * pipeline has its own committed oracle (`db-generated.ts`).
 *
 * THE LINE (same as linq's): the common path is precisely typed; the
 * exotic path is honestly `unknown`, never a lie. Query documents,
 * plans and dialect internals are `unknown` on purpose — they are
 * data with their own formats — while the store, entity and
 * unit-of-work surfaces the adopter lives on are exact. Entity-shaped
 * precision (generated `T`s, include-widened loads) layers on top via
 * `@jarenjs/db/typed`.
 */

import type { Runtime } from '@jarenjs/core/runtime';
import type { RelationalEngine, AsyncRelationalEngine } from './relational.js';
import { CodedError } from '@jarenjs/core/errors';

// ————— errors —————

export declare const DB_CODES: Readonly<Record<string, string>>;

export declare class DbCompileError extends CodedError {
  constructor(code: string, reason: string, docPath?: string, cause?: Error);
  readonly code: string;
  readonly reason: string;
  readonly docPath: string | undefined;
  /** Present on a `JD0002` raised by a driver failure at open: the
   * classifier's class and verdict (MODEL-FORMAT §7). */
  readonly class?: DriverErrorClass;
  readonly retryable?: boolean;
}

/** The stable classes `classifyDriverError` assigns (MODEL-FORMAT §7). */
export type DriverErrorClass = 'busy' | 'full' | 'readonly' | 'io' | 'corrupt' | 'cantopen'
  | 'constraint' | 'duplicate' | 'overflow' | 'connection' | 'aborted' | 'cancelled' | 'data' | 'error';

/** Classify a SQLite driver failure: the class, the runtime code it is
 * raised under (`null` for `overflow`, which has no code of its own and is
 * wrapped as `JD2005`), whether a retry can succeed, and the sentence the
 * wrapped error leads with. With `unique`, the key's own collision is
 * `duplicate`: on SQLite a PRIMARY KEY conflict on that table or a UNIQUE
 * conflict naming every key column, on PostgreSQL a unique violation of the
 * constraint named by `unique.constraint` (one name, or the names of every
 * partition of a partitioned table) and of no other (without it, none is). */
export declare function classifyDriverError(error: unknown,
  unique?: { table: string; column: string | string[]; constraint?: string | string[] }):
  { class: DriverErrorClass; code: string | null; retryable: boolean; reason: string };
/** Wrap a driver failure as the coded runtime error its class calls
 * for, `class`/`retryable`/`cause` attached; anything that is not a
 * driver's own error is returned as it is. */
export declare function wrapDriverError(error: unknown, details?: {
  docPath?: string; collection?: string; key?: string | number;
  unique?: { table: string; column: string | string[]; constraint?: string | string[] }; duplicateReason?: string;
  code?: string; reason?: string;
  /** Wrap even a failure that is not a driver's under `code`, with
   * `class: 'error'` — for a lifecycle that promises a coded failure. */
  always?: boolean }): Error;
/** Whether an error is a SQLite driver's own (a numeric result code, or
 * node:sqlite's error shape). */
export declare function isDriverError(error: unknown): boolean;
/** A failure to take a PostgreSQL connection, as the store keeps it: the
 * bare code (a socket errno, a SQLSTATE) and node-postgres's own
 * sentences, but no host, port, database or role, and no cause that
 * carries them. A coded failure is returned as it is. */
export declare function connectFailure(error: unknown): Error & { code?: string; errno?: number | string; syscall?: string };

export declare class DbRuntimeError extends CodedError {
  constructor(code: string, reason: string, options?: {
    docPath?: string;
    collection?: string;
    key?: unknown;
    errors?: unknown[];
    cause?: unknown;
  });
  readonly code: string;
  readonly reason: string;
  readonly docPath: string | undefined;
  readonly collection?: string;
  readonly key?: unknown;
  readonly errors?: unknown[];
  /** Present on an error the driver-failure classifier wrapped
   * (MODEL-FORMAT §7): the stable class and whether a retry can succeed. */
  readonly class?: DriverErrorClass;
  readonly retryable?: boolean;
}

// ————— shared shapes —————

/** A single-column key, or the `{ prop: value, … }` composite form. */
export type EntityKeyArg = string | number | Readonly<Record<string, string | number>>;

/**
 * What `execute` answers: the ENGINE's result shape (QUERY-FORMAT §1,
 * "singleton ≡ item"). The empty sequence is `undefined`, a sequence of
 * exactly one item IS that item, and anything longer is an array. A
 * single array-valued item is therefore indistinguishable from many
 * items — a consumer whose items may themselves be arrays reads them
 * through `query()`, which answers one item per pull and never
 * unwraps.
 */
export type SequenceResult<T = unknown> = T[] | T | undefined;

/** The provider contract: a synchronous driver answers the value
 * itself and an asynchronous one a promise of it, so a linq chain over
 * a synchronous driver stays synchronous; `await` reads both. */
export type ValueOrPromise<T> = T | Promise<T>;

/**
 * The item cursor `query()` answers: one result item per `next()`,
 * never singleton-unwrapped, so `for await` walks a result whose
 * shape `SequenceResult` cannot say. `return()` releases the
 * underlying statement early. Native and row modes stream row by row;
 * a set residual materializes first (a barrier `explain()` names).
 */
export interface QueryCursor<T = unknown> {
  next(): Promise<IteratorResult<T, undefined>>;
  /** Release the statement, exactly once, at the row boundary the
   * cursor is on; idempotent, and what `for await`'s break, throw and
   * exhaustion all reach. */
  return(): Promise<IteratorResult<T, undefined>>;
  [Symbol.asyncIterator](): QueryCursor<T>;
  /** What this cursor will do for the externals it was given: pull one
   * database row per `next()`, or fill a buffer on the first pull. */
  readonly streaming: 'row' | 'buffered';
  /** What forces the buffer, `null` when the cursor streams. */
  readonly barrier: CursorBarrier | null;
}

/** Why a cursor buffers: `construct` is the stable identifier (a
 * planner construct such as `$orderby` or `$let`, or `external`,
 * `window`, `pushdown`), `reason` the sentence for a person. */
export interface CursorBarrier {
  readonly construct: string;
  readonly reason: string;
}

/**
 * The safe execution profile (MODEL-FORMAT §8): five independent bounds
 * — engine limits, a row bound, reference containment, mandatory
 * predicates, a member allow-list — plus the graph bounds. Every member
 * is optional over the `'safe'` defaults. A budget the engine can count is ENFORCED; one it
 * cannot count on SQLite (visited rows, elapsed statement time) is
 * refused at preflight on plan shape (`refuseFullScan`) or reported as
 * unavailable (`explain().budget`), never approximated.
 */
export interface ProfileSpec {
  limits?: { sequenceItems?: number; resultItems?: number; steps?: number; depth?: number };
  /** Rows a fetch may return, materialise or feed a residual, per call
   * (`JD2007` when crossed). */
  maxRows?: number;
  externals?: readonly string[];
  functions?: readonly string[];
  collations?: readonly string[];
  /** The names a document may read — collections AND entity roots;
   * `null` allows all of the store's. */
  collections?: readonly string[] | null;
  /** A predicate conjoined into every plan over the named collection or
   * entity, at its root, after translation. */
  predicates?: Readonly<Record<string, unknown>>;
  /** Refuse a plan whose shape is a full-table scan — including the
   * whole-root fetch an entity residual needs (`JD0011`). */
  refuseFullScan?: boolean;
  /** A cap on any include's per-root rows, on the include depth, and on
   * one item's serialised bytes (`JD2076`); `null` for none. */
  maxIncludedRows?: number | null;
  maxDepth?: number | null;
  maxBytes?: number | null;
  /** Per ROOT (a collection or an entity), the members a document may
   * READ, as the model's own singular index-path spelling (`'$.name'`,
   * `'$.address.city'`). Allowing a member allows everything under it
   * and none of its siblings. A root the list does not name is
   * unrestricted; a root the MODEL does not declare is `JD0011` before
   * any statement. Reading a root item whole — the bare binding, an
   * alias of it, a wildcard with no singular prefix — is refused rather
   * than narrowed, and so is a graph `load()` of a policed entity, which
   * answers whole documents by definition. */
  members?: Readonly<Record<string, readonly string[]>>;
}

export interface ExecuteOptions {
  externals?: Readonly<Record<string, unknown>>;
  strict?: boolean;
  /** `false` forces the set residual — the oracle's harness switch. */
  pushdown?: boolean;
  /** The safety profile for THIS call. On a store opened with a profile it
   * narrows the store's, which is a floor: a member left out is the store's,
   * predicates are conjoined with the store's, and a member that would
   * widen it is `JD0011`; on a store with none it is normalized over the
   * `'safe'` defaults (MODEL-FORMAT §8). Applies to collection, entity,
   * graph, include and store-root execution alike. */
  profile?: 'safe' | ProfileSpec;
  /** Cancellation: a call already aborted runs no statement (`JD2072`);
   * a cursor or page is released at its next row boundary. */
  signal?: AbortSignal;
  /** An epoch-millisecond deadline, checked before a statement runs and
   * at every row boundary of a cursor or page (`JD2075`). NOT a
   * statement timeout: the shipped SQLite drivers expose no interrupt
   * (`capabilities.statementTimeout` is `false`), so a single statement
   * runs to its end — `explain().budget.time` says so. */
  deadline?: number;
  /** On a cursor: a plan that would buffer — a set residual, a
   * k-nearest cut, a native group, a chain's window, an external the
   * database cannot bind — is the refusal `JD0037` naming the barrier,
   * raised before any statement runs; the plan is declined, never run
   * with its memory behaviour quietly changed. On `execute()` it is
   * `JD0013`: a whole answer has no stream to hold to. */
  strictStreaming?: boolean;
}

/** When a root cursor gives the event loop a turn (MODEL-FORMAT §5.1):
 * after every `rows` items delivered and/or every `ms` milliseconds, on
 * the monotonic clock, whichever comes first. At least one is named;
 * `rows` is a whole number from 1, `ms` a positive finite number. */
export interface YieldEvery {
  rows?: number;
  ms?: number;
}

/** What a cursor takes: `execute`'s options, `signal` honoured at every
 * row boundary — an aborted cursor releases its statement and every
 * later pull is `JD2072`. */
export interface CursorOptions extends ExecuteOptions {
  /** On an in-thread (synchronous) driver a root cursor's pulls settle in
   * microtasks, so no timer or I/O callback runs until it ends; with this
   * the cursor awaits one macrotask before its next pull, outside the
   * store gate. Off by default. On an asynchronous host (a worker, a
   * process, a pool, PostgreSQL) it is accepted and changes nothing. A
   * transaction view's cursor does not read it (`JD0013`), nor does
   * `execute()`; a malformed value is `JD0013`. */
  yieldEvery?: YieldEvery;
}

/** One precondition of a collection write (MODEL-FORMAT §5): the stored
 * document holds `value` at the JSON Pointer `path`, compared with the
 * engine's JSON equality inside the write's own transaction. */
export interface Expectation {
  path: string;
  value: unknown;
}

/** A collection write's options — a closed set (`JD0013`). `expect` is
 * one precondition or a non-empty list of them: a document that does not
 * hold them — or nothing stored — refuses the write `JD2040` and writes
 * nothing. */
export interface WriteOptions {
  expect?: Expectation | readonly Expectation[];
}

/** `all()`'s options: the cursor's own, and nothing a fixed document
 * cannot use (`JD0013`). Its `externals` bind the store profile's
 * predicate, as a query's do. */
export type AllOptions = Pick<CursorOptions, 'externals' | 'signal' | 'deadline' | 'profile' | 'strictStreaming'>;

/** An entity cursor's options. `tracking: true` registers every yielded
 * entity document with the unit of work — a snapshot per row, so the
 * tracker grows with the result and is bounded by nothing but it; off
 * by default for exactly that reason. The document must then return a
 * bare entity binding (`JD0034` for a projection, a count or a window). */
export interface EntityCursorOptions extends CursorOptions {
  tracking?: boolean;
}

/** An include's clauses: the root's without `after` — a keyset cursor
 * paginates the root alone; an include windows with `skip`/`take`. */
export interface LoadInclude extends Omit<LoadSpec, 'after'> {
  /** Project the related-row COUNT instead of the rows. */
  count?: boolean;
  /** The per-root bounds (MODEL-FORMAT §10.4): rows of this relation
   * per parent (default `INCLUDE_ROWS_DEFAULT`, or the include's own
   * `take`), and serialised bytes per parent (default
   * `INCLUDE_BYTES_DEFAULT`). Crossing one is the refusal `JD2073`,
   * never a truncated graph. `Infinity` (`null` in JSON) is the
   * unbounded case, spelled. */
  maxRows?: number | null;
  maxBytes?: number | null;
}

export interface LoadSpec {
  /** A query expression over `$it` (translatable clauses only). */
  where?: unknown;
  orderBy?: unknown;
  take?: number;
  skip?: number;
  /** The keyset cursor (MODEL-FORMAT §10.5): the structural continuation
   * a page emitted, over the declared ordering with the primary key
   * appended; or, the single-column form, one value of a unique
   * ordering column. */
  after?: string | number | LoadContinuation;
  maxDepth?: number;
  include?: Readonly<Record<string, boolean | LoadInclude>>;
}

/** One term of a keyset ordering's identity: the mapped column, its
 * direction, and where its nulls sort. */
export interface OrderIdentity {
  readonly column: string;
  readonly desc: boolean;
  readonly nullsFirst: boolean;
  /** Set only on a term that resumes from the text its table stores (a SQLite uuid). */
  readonly stored?: true;
}

/** One term of the order a statement actually executes under. `source`
 * is closed: a mapped `column`, a `document` path the dialect extracts,
 * the `group` key of a bucketed plan, or the row `identity` an emitter
 * appends so a sequence answers in insertion order. Only a `column`
 * term carries a column name, only a `document` term a path; the
 * identity term carries neither, and its `nullsFirst` is `null` because
 * a row identity is never absent. `tieBreaker` marks a term the plan
 * appended rather than one the caller declared. */
export interface EffectiveOrderTerm {
  readonly source: 'column' | 'document' | 'group' | 'identity';
  readonly binding: string | null;
  readonly column: string | null;
  readonly path: readonly (string | number)[] | null;
  readonly desc: boolean;
  readonly nullsFirst: boolean | null;
  readonly tieBreaker: boolean;
}

/**
 * The continuation a page emits (MODEL-FORMAT §10.5): unsigned,
 * structural, opaque — the ordering's identity, so it cannot be
 * replayed against another ordering (`JD0035`); the last row's declared
 * order-key values as the document carries them; and the row's primary
 * key, the tie-breaker the plan appends. Signing, tenant scoping, expiry
 * and wire encoding are the HOST's: the store has no principal and no
 * key, and a continuation handed to an untrusted client unsigned is the
 * host's mistake, not a store guarantee.
 */
export interface LoadContinuation {
  readonly order: readonly OrderIdentity[];
  readonly keys: readonly unknown[];
  readonly key: EntityKeyArg;
}

/** A page's options: `limit` roots at most (default `PAGE_LIMIT_DEFAULT`),
 * `maxBytes` serialised bytes at most (`Infinity`/absent for no byte
 * bound), the continuation to resume from, and `consistency` —
 * `'snapshot'` is refused (`JD0036`) over an ordering whose keys a
 * write may change; `'live'` (the default) reports the truth in
 * `snapshot`. A page is a graph load — one native statement that binds no
 * externals — so a cursor's `externals`, `strict`, `pushdown` and
 * `strictStreaming` are not among its options (`JD0013`). */
export interface PageOptions<C = LoadContinuation> extends Pick<EntityCursorOptions, 'signal' | 'deadline' | 'profile' | 'tracking'> {
  /** False admits no lookahead row; a full page reports hasMore: null. */
  lookahead?: boolean;
  limit?: number;
  after?: C;
  maxBytes?: number | null;
  consistency?: 'live' | 'snapshot';
}

/** One page: never more than `limit` items or `maxBytes` bytes; the
 * continuation of the last delivered item (or the one resumed from, when
 * nothing fit); `hasMore` by one peek past the page; `snapshot` true
 * only over an immutable ordering — otherwise LIVE pagination, where a
 * row whose order key changes can move across the cursor. */
export interface Page<T, C = LoadContinuation> {
  readonly items: T[];
  readonly continuation: C | null;
  readonly hasMore: boolean | null;
  readonly snapshot: boolean;
  /** Present with lookahead:false; includes a row consumed at the byte boundary.
   * Bytes count the serialized payloads consumed, excluding array punctuation. */
  readonly work?: { readonly rows: number; readonly bytes: number };
}

export interface LoadExplanation {
  sql: string;
  pagination: 'keyset' | 'offset' | 'none';
  includes: ReadonlyArray<{ path: string; kind: string; count: boolean }>;
  /** The per-root bounds every row-projecting include runs under;
   * `null` is the unbounded case a caller spelled. */
  bounds: ReadonlyArray<{ path: string; maxRows: number | null; maxBytes: number | null }>;
  /** The effective deterministic order the statement executes under, in
   * every load mode: the declared terms, then the tie-breaker the clause
   * appends — the primary key in keyset mode, the row identity
   * otherwise. */
  order: readonly EffectiveOrderTerm[];
  /** The keyset ordering's IDENTITY: the value a continuation carries and
   * is checked against (`JD0035`); `null` for a load outside keyset
   * mode, which has no continuation to emit. Whether a page over it is a
   * snapshot is `snapshot`. */
  identity: readonly OrderIdentity[] | null;
  snapshot: boolean | null;
  /** One root graph per statement row; drivers without an incremental
   * cursor buffer those rows and name that barrier. */
  streaming: 'row' | 'buffered';
  barrier: CursorBarrier | null;
  /** The resolved profile, its provenance and the bounds the call enforces. */
  budget: {
    profile: { source: 'call' | 'store'; name: 'safe' | 'custom' } | null;
    rows: number | null;
    includedRows: number | null;
    depth: number | null;
    bytes: number | null;
    limits: Required<NonNullable<ProfileSpec['limits']>> | null;
    scan: 'refused-by-shape' | 'unbounded';
    time: 'enforced' | 'unavailable';
    /** The database planner's own row estimate for the statement, with the
     * label that says whose number it is — an estimate, never a count; or
     * `'unavailable'` (SQLite, a plan the engine answers, a statement some
     * slot of which could not be bound to its real value). */
    estimatedRows: { rows: number; source: 'postgresql-planner' } | 'unavailable';
  };
}

/** What `saveChanges()` returns: data, not a boolean (§11.6). */
export interface SaveReport {
  inserted: number;
  updated: number;
  deleted: number;
  joinInserted: number;
  joinDeleted: number;
  /** Whole-row writes for untranslatable diffs — counted, never silent. */
  fallbacks: number;
  statements: ReadonlyArray<{ sql: string; rows: number }>;
  concurrency: { checked: number; unversioned: readonly string[] };
  elapsedMs: number;
}

export interface StoreStats {
  statementCache: { hits: number; misses: number; evictions: number };
  udfRegistrations: number;
  tracker: {
    tracked: number;
    pendingInserts: number;
    pendingDeletes: number;
    /** Pending `link`/`unlink` records: one per entity, own key and member (§11.7). */
    pendingMemberships: number;
  } | null;
  liveQueries: number;
}

/**
 * The connection pragmas in effect, read back from the connection after
 * the open sequence applied them — never the requested values. `null`
 * where the driver's binding declares the pragma absent or the engine
 * answers nothing (a `:memory:` database's `mmapSize`).
 */
export interface StorePragmas {
  readonly busyTimeout: number | null;
  readonly journalMode: 'delete' | 'truncate' | 'persist' | 'memory' | 'wal' | 'off' | null;
  readonly synchronous: 'off' | 'normal' | 'full' | 'extra' | null;
  readonly walAutocheckpoint: number | null;
  readonly journalSizeLimit: number | null;
  readonly cacheSize: number | null;
  readonly mmapSize: number | null;
  readonly tempStore: 'default' | 'file' | 'memory' | null;
}

export interface MaintenanceCapabilities {
  readonly checkpoint: boolean;
  readonly integrityCheck: boolean;
  readonly foreignKeyCheck: boolean;
  readonly optimize: boolean;
  /** The online backup (`backupTo`): the Node and Bun drivers'; `false`
   * for every other binding (the wasm build, the worker hosts,
   * PostgreSQL), where the call is refused `JD2077`. */
  readonly backup: boolean;
}

/** One step's progress, delivered after a step that leaves pages to copy
 * (`remainingPages >= 1`): never after the final step, never synthesized,
 * and never equal to the event delivered before it. A copy of one step
 * reports nothing; completion is the resolved call. */
export interface BackupProgress {
  readonly totalPages: number;
  readonly remainingPages: number;
}

/** A closed set: an unknown member or a malformed value is a `TypeError`
 * coded `JD0013`, naming the member, before the backup waits for anything. */
export interface BackupOptions {
  /** Pages copied per step (the platform's `rate`, a whole number from 1
   * to 2,147,483,647, 100 by default); progress and the cancellation
   * check happen between steps. On Bun the copy runs in a worker, and
   * `onProgress` is called on the calling thread as its steps report. */
  rate?: number;
  /** A throw from it fails the backup `JD2078`, the throw as `cause`. */
  onProgress?: (progress: BackupProgress) => void;
  /** Cancels between pages, and while the backup waits for the store
   * gate: `JD2079`, the temporary file removed, the target untouched —
   * an abort raised by a timer or an I/O callback included, on Bun as on
   * Node. */
  signal?: AbortSignal;
  /** An epoch-millisecond deadline on the store's clock, honoured before
   * the copy, between its pages and before publication (`JD2075`, same
   * cleanup). */
  deadline?: number;
  /** The checkpoint that fixes the snapshot boundary (default
   * `'passive'`; `false` skips it; a read-only store skips it by
   * default and refuses an explicit one `JD2077`). The default is
   * skipped, and the result's `checkpoint` is `null`, when the connection
   * cannot checkpoint now (an open cursor); a named mode then fails. */
  checkpoint?: 'passive' | 'full' | 'restart' | 'truncate' | false;
}

export interface BackupResult {
  readonly path: string;
  /** The page total the platform answered. */
  readonly pages: number;
  readonly checkpoint: CheckpointResult | null;
}

/** Cancellation of a maintenance operation: checked once, before the
 * one statement it issues (`JD2081` / `JD2075`, on the store's clock). */
export interface MaintenanceCallOptions {
  signal?: AbortSignal;
  /** An epoch-millisecond deadline on the runtime record's clock. */
  deadline?: number;
}

export interface CheckpointOptions extends MaintenanceCallOptions {
  /** `PRAGMA wal_checkpoint` mode (default `'passive'`). */
  mode?: 'passive' | 'full' | 'restart' | 'truncate';
}

/** The engine's own checkpoint row: `-1` frames on a database that is
 * not in WAL mode. A second passive checkpoint reports the same counts
 * as the first; a second `truncate` reports zeros. */
export interface CheckpointResult {
  readonly busy: boolean;
  readonly logFrames: number;
  readonly checkpointedFrames: number;
}

export interface IntegrityCheckOptions extends MaintenanceCallOptions {
  /** At most this many problem rows (`PRAGMA integrity_check(N)`). */
  limit?: number;
}

/** `ok` for the engine's single `ok` row; otherwise its problem rows
 * verbatim. Corruption is the result, never a throw. */
export interface IntegrityCheckResult {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

export interface ForeignKeyViolation {
  readonly table: string;
  readonly rowId: number | null;
  readonly parent: string;
  readonly fkid: number;
}

export interface ForeignKeyCheckResult {
  readonly ok: boolean;
  readonly violations: readonly ForeignKeyViolation[];
}

/** `PRAGMA optimize` reports nothing; the honest result is that it ran. */
export interface OptimizeResult {
  readonly ran: true;
}

/** The granularity at which each lifecycle honours `signal`/`deadline`:
 * the boundaries the driver actually has. `midStatement` is a filled
 * slot — `false` on every shipped SQLite binding, which exposes no
 * interrupt. */
export interface CancellationCapabilities {
  readonly query: 'row';
  readonly queue: true;
  readonly migration: 'step';
  readonly maintenance: 'statement';
  readonly backup: 'page';
  readonly midStatement: boolean;
}

/** A transaction isolation level, weakest first. A level asked for is a
 * FLOOR: the backend runs it or a stronger one (MODEL-FORMAT §5.1). */
export type IsolationLevel = 'read committed' | 'repeatable read' | 'serializable';

export interface StoreCapabilities {
  readonly version: string;
  readonly readOnly: boolean;
  /** `mode: 'immediate'` takes the store's writer lock before the body
   * runs — SQLite's `BEGIN IMMEDIATE`, PostgreSQL's advisory lock after
   * `BEGIN`. */
  readonly immediateTransactions: boolean;
  /** The isolation levels a transaction can run here, weakest first
   * (SQLite: `serializable` alone). */
  readonly isolation: readonly IsolationLevel[];
  /** How the store owns its database: `'none'` (opened without `owner`),
   * `'lease'` (SQLite's renewed engine-table row), `'session'`
   * (PostgreSQL's session lock) or `'held'` (`owner: { held: true, id }`:
   * the host's word, no lease and no lock). */
  readonly owner: 'none' | 'lease' | 'session' | 'held';
  /** How classified root reads are admitted (MODEL-FORMAT §5.1):
   * `'parallel'` on the pool's readers, each in a committed snapshot of
   * its own (`reads: 'parallel'`), or `'serialized'` through the one gate
   * every other call takes. */
  readonly parallelReads: 'parallel' | 'serialized';
  /** The sessions root calls and transactions run on (`sessions`; 1 unless asked). */
  readonly connections: number;
  readonly validated: boolean;
  readonly profiled: boolean;
  /** The read-back connection configuration (MODEL-FORMAT §4). */
  readonly pragmas: StorePragmas;
  /** `pragmas.busyTimeout` under its long-published name. */
  readonly busyTimeoutMs: number | null;
  /** `pragmas.journalMode` under its long-published name. */
  readonly journalMode: string | null;
  /** The configuration pragmas the driver's binding declares it can
   * apply, by option name; a request outside them is `JD0007`. */
  readonly configurablePragmas: readonly string[];
  /** Per-operation availability of the maintenance surface: `false`
   * where the driver's binding does not declare an operation and, for
   * the two that write, on a read-only store; a call is refused
   * `JD2077` exactly where this says `false`. */
  readonly maintenance: MaintenanceCapabilities;
  /** Where a cancellation takes effect, per lifecycle (MODEL-FORMAT §4). */
  readonly cancellation: CancellationCapabilities;
  /** Whether the binding's statements carry a lazy row iterator; when
   * `false` every cursor reports `streaming: 'buffered'` with a
   * `{ construct: 'driver' }` barrier. Probed at open. */
  readonly lazyIteration: boolean;
  /** Effective server statement timeout, independent of query AbortSignal. */
  readonly statementTimeout: boolean;
  /** Present on PostgreSQL connections; values come from its resource owner. */
  readonly postgres?: Readonly<Omit<Partial<import('@jarenjs/db/postgres').PostgresLimits>, 'statementTimeoutMs' | 'lockTimeoutMs'> & {
    statementTimeoutMs: number | null; lockTimeoutMs: number | null;
    cursorMode: 'native' | 'buffered'; poolMode: 'session'; prepared: 'named' | 'unnamed';
    cursorCancel: boolean;
    /** What a transaction that asks for no level runs: the session's
     * `default_transaction_isolation`, read at open. */
    defaultIsolation: IsolationLevel;
  }>;
  readonly sessions: boolean;
  readonly sessionReason: string | null;
  readonly worker: boolean;
  readonly process: boolean;
  readonly ownerTermination: boolean;
  readonly pooling: boolean;
  readonly poolReaders: number;
  readonly poolWriters: number;
  readonly capture: 'session' | 'journal' | 'none';
  readonly captureLog: boolean;
  readonly live: boolean;
  readonly liveModes: readonly ('incremental' | 'rerun' | 'resnapshot')[];
  /** Whether dataVersion() can detect commits from other connections. */
  readonly dataVersion: boolean;
  readonly jobs: boolean;
  /** Whether a temporal spec naming a ZONE compiles here (the
   * injected clock was supplied at open). Without it such a document
   * is refused rather than answered in UTC. */
  readonly zoneProvider: boolean;
  readonly [capability: string]: unknown;
}

// ————— collections (the phase-A storage subset) —————

export interface Collection<T = unknown> {
  stats(): unknown;
  /** Insert; `options` reads nothing (a new document holds no
   * precondition), and any member is `JD0013`. */
  insert(doc: T, options?: Record<string, never>): Promise<string | number>;
  /** The row of `key`, or `undefined` when none is stored or the store
   * profile's predicate for this root does not keep it; `externals` binds
   * the externals that predicate names, and a read that binds too few is
   * `JD0011` (MODEL-FORMAT §8). */
  get(key: string | number, options?: Pick<ExecuteOptions, 'externals'>): Promise<T | undefined>;
  put(doc: T, key?: string | number, options?: WriteOptions): Promise<string | number>;
  /** RFC 6902, read and written in one write transaction: a leading
   * `test` is a compare-and-set, the result is validated before it is
   * written, and a patch that changes nothing writes nothing. */
  patch(key: string | number, ops: readonly unknown[], options?: WriteOptions): Promise<T>;
  delete(key: string | number, options?: WriteOptions): Promise<boolean>;
  /** Every stored document — always an array, one entry per document,
   * in the order `execute('$[*]')` visits them (which answers a
   * sequence: `undefined`, one bare value, or an array). */
  all(options?: AllOptions): Promise<T[]>;
  /** Run a query document and answer in the engine's result shape.
   * `R` is what the document's `$return` produces — a document, a
   * projected value, an aggregate's number — and only the caller knows
   * it, so it is stated per call and defaults to `unknown` rather than
   * to a guess. The provider: value-or-promise so a linq chain over
   * a synchronous driver stays synchronous. */
  execute<R = unknown>(document: unknown, options?: ExecuteOptions): ValueOrPromise<SequenceResult<R>>;
  /** The same document's result items, ALWAYS as an array: every item
   * `query()` yields, in order — `[]` for none, `[item]` for one, one
   * entry per item however each is shaped — where `execute` answers a
   * sequence (`undefined`, the bare item, or an array, which one
   * array-valued item gives too). A chain's element window is one item,
   * the array. Takes `execute`'s options. */
  list<R = unknown>(document: unknown, options?: ExecuteOptions): Promise<R[]>;
  /** The same document as an item cursor — one item per pull. */
  query<R = unknown>(document: unknown, options?: CursorOptions): QueryCursor<R>;
  explain(document: unknown, options?: ExecuteOptions): Promise<unknown>;
  /** Write the store's zone provider's key and stamp on every row whose
   * declared zoned member another provider keyed, or none did (MODEL-FORMAT
   * §2, `temporals`); answers how many rows it keyed. */
  rekey(): Promise<number>;
  /** Register a live query (LIVE-FORMAT §7); requires capture. */
  live(document: unknown, options?: LiveOptions): Promise<LiveQuery>;
}

export interface SyncCollection<T = unknown> {
  stats(): unknown;
  insert(doc: T, options?: Record<string, never>): string | number;
  get(key: string | number, options?: Pick<ExecuteOptions, 'externals'>): T | undefined;
  put(doc: T, key?: string | number, options?: WriteOptions): string | number;
  patch(key: string | number, ops: readonly unknown[], options?: WriteOptions): T;
  delete(key: string | number, options?: WriteOptions): boolean;
  all(options?: AllOptions): T[];
  execute<R = unknown>(document: unknown, options?: ExecuteOptions): SequenceResult<R>;
  /** `Collection.list`, synchronously. */
  list<R = unknown>(document: unknown, options?: ExecuteOptions): R[];
  explain(document: unknown, options?: ExecuteOptions): unknown;
  rekey(): number;
}

// ————— entities (phase B) —————

/** One row of an entity's relation table (MODEL-FORMAT §10.1): the
 * declared relation as plain data a query producer can lower a hop
 * from — never a document dialect. For a foreign-key relation `via`
 * names the key property, `fkEntity` the entity holding it, `fkTargets`
 * the entity it references and `targetKey` the key property it
 * references there (the column a hop's equality compares `via` with);
 * `kind` says which side holds the key (`oneToOne`: the declaring
 * entity; `oneToMany`: the target). A many-to-many carries its
 * `joinTable` and the target's `targetKey`. */
export interface RelationEntry {
  readonly to: string;
  readonly kind: 'oneToOne' | 'oneToMany' | 'manyToMany';
  readonly via?: string;
  readonly fkEntity?: string;
  readonly fkTargets?: string;
  readonly joinTable?: string;
  readonly targetKey: string;
}

/** An entity's relation table: one entry per declared relation member. */
export type RelationTable = Readonly<Record<string, RelationEntry>>;

/** The identity every entity set of one store shares — two sets with one
 * `scope` may be joined in one document — carrying the relation tables
 * of every root, keyed by entity name, so a hop can chain into another
 * root of the same scope. */
export interface EntityScope {
  readonly relations: Readonly<Record<string, RelationTable>>;
}

export interface UntrackedReads<T = unknown> {
  get(key: EntityKeyArg, options?: Pick<ExecuteOptions, 'externals'>): Promise<T | undefined>;
  load(spec?: LoadSpec, options?: Pick<ExecuteOptions, 'profile' | 'signal' | 'deadline'>): Promise<T[]>;
}

/** Closed native mutation forms over declared SQLite column layouts. */
export type EntityMutation = {
  returning?: readonly string[]; maxRows?: number; maxBytes?: number;
} & ({ op: 'update'; key?: EntityKeyArg; where?: unknown; expectedRevision?: number; set?: Readonly<Record<string, unknown>>;
    expressions?: Readonly<Record<string, import('./relational.js').SqlInput>>; reporting?: 'matched' | 'changed' }
  | { op: 'delete'; key?: EntityKeyArg; where?: unknown; expectedRevision?: number }
  | { op: 'upsert'; values: Readonly<Record<string, unknown>>; conflict: readonly string[]; update?: readonly string[];
      conflictWhere?: import('./relational.js').SqlInput; onConflict?: 'nothing' | 'update'; reporting?: 'matched' | 'changed' }
  | { op: 'insert-select'; source: string; where?: unknown; select: Readonly<Record<string, string | { $literal: unknown }>>;
      conflict: readonly string[]; onConflict: 'nothing' });
export interface MutationResult {
  readonly mode: 'native'; readonly affected: number; readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly admitted: { readonly statements: number; readonly rows: number; readonly bytes: number };
}

export interface EntitySet<T = unknown, I = unknown> {
  /** The provider phantom: a chain over this set infers its item type. */
  readonly __item?: T;
  create(doc: I): Promise<Readonly<T>>;
  get(key: EntityKeyArg, options?: Pick<ExecuteOptions, 'externals'>): Promise<Readonly<T> | undefined>;
  update(key: EntityKeyArg, changes: Partial<T>): Promise<Readonly<T>>;
  /** One bounded native SQLite column mutation; unsupported shapes refuse JD0038. */
  mutate(document: EntityMutation): Promise<MutationResult>;
  delete(key: EntityKeyArg): Promise<boolean>;
  /** Materialize root graphs; signal/deadline are checked before execution. */
  load(spec?: LoadSpec, options?: Pick<ExecuteOptions, 'profile' | 'signal' | 'deadline'>): Promise<ReadonlyArray<Readonly<T>>>;
  /** The graph cursor: one root graph per pull, its includes attached
   * and bounded (§10.4), from the same one statement `load` runs;
   * `return()` releases it. Untracked unless `tracking: true`. */
  loadCursor(spec?: LoadSpec, options?: EntityCursorOptions): QueryCursor<Readonly<T>>;
  /** One bounded page over the composite keyset (§10.5). A `take` or
   * `skip` in the spec is refused: the page windows by its limit. */
  page(spec?: LoadSpec, options?: PageOptions): Promise<Page<Readonly<T>>>;
  /** A plain value where the connection gives no row estimate (SQLite); a
   * promise where the database is asked for one (PostgreSQL). */
  explainLoad(spec?: LoadSpec, options?: Pick<ExecuteOptions, 'profile'>): ValueOrPromise<LoadExplanation>;
  /** Track a pending insert (local, synchronous — no round trip). */
  add(doc: I): Readonly<T>;
  /** Register the next version of a tracked entity. */
  put(next: T): Readonly<T>;
  /** Schedule a delete (local, synchronous). */
  remove(key: EntityKeyArg | T): void;
  /** Drop tracking without scheduling anything — conflict recovery. */
  discard(key: EntityKeyArg | T): void;
  /** Attach / detach one many-to-many membership through the unit of
   * work (§11.7): local bookkeeping, written by `saveChanges()` as join
   * rows against the join table as it stands then — idempotent. `own`
   * and `target` are each a key or a document carrying the key. */
  link(own: EntityKeyArg | T, member: string, target: EntityKeyArg | object): void;
  unlink(own: EntityKeyArg | T, member: string, target: EntityKeyArg | object): void;
  asNoTracking(): UntrackedReads<T>;
  /** The provider contract over this entity's root (MODEL-FORMAT §10.1):
   * the document is over the multi-entity root and arrives whole; the
   * answer is the engine's result shape, value-or-promise. */
  execute<R = unknown>(document: unknown, options?: ExecuteOptions): ValueOrPromise<SequenceResult<R>>;
  /** The same document as an item cursor: one row per pull from an open
   * statement, released on `return()`; a set residual materialises the
   * fetched root first and says so (`streaming: 'buffered'`). A chain's
   * `for await` over this set is this cursor. Untracked unless
   * `tracking: true`. */
  cursor<R = T>(document: unknown, options?: EntityCursorOptions): QueryCursor<R>;
  explain(document: unknown, options?: ExecuteOptions): Promise<unknown>;
  /** The root expression this set's rows are bound through (`$.<Name>[*]`). */
  readonly root: string;
  /** The identity every entity set of one store shares: two sets with one
   * `scope` may be joined in one document; it carries every root's
   * relation table. */
  readonly scope: EntityScope;
  /** This entity's relation table (MODEL-FORMAT §10.1) — what a query
   * producer lowers a relation hop from. */
  readonly relations: RelationTable;
}

export interface SyncUntrackedReads<T = unknown> {
  get(key: EntityKeyArg, options?: Pick<ExecuteOptions, 'externals'>): T | undefined;
  load(spec?: LoadSpec, options?: Pick<ExecuteOptions, 'profile' | 'signal' | 'deadline'>): T[];
}

export interface SyncEntitySet<T = unknown, I = unknown> {
  /** The provider phantom: a chain over this set infers its item type. */
  readonly __item?: T;
  create(doc: I): Readonly<T>;
  get(key: EntityKeyArg, options?: Pick<ExecuteOptions, 'externals'>): Readonly<T> | undefined;
  update(key: EntityKeyArg, changes: Partial<T>): Readonly<T>;
  delete(key: EntityKeyArg): boolean;
  load(spec?: LoadSpec, options?: Pick<ExecuteOptions, 'profile' | 'signal' | 'deadline'>): ReadonlyArray<Readonly<T>>;
  loadCursor(spec?: LoadSpec, options?: Omit<EntityCursorOptions, 'yieldEvery'>): SyncQueryCursor<Readonly<T>>;
  page(spec?: LoadSpec, options?: PageOptions): Page<Readonly<T>>;
  cursor<R = T>(document: unknown, options?: Omit<EntityCursorOptions, 'yieldEvery'>): SyncQueryCursor<R>;
  explainLoad(spec?: LoadSpec, options?: Pick<ExecuteOptions, 'profile'>): LoadExplanation;
  add(doc: I): Readonly<T>;
  put(next: T): Readonly<T>;
  remove(key: EntityKeyArg | T): void;
  discard(key: EntityKeyArg | T): void;
  link(own: EntityKeyArg | T, member: string, target: EntityKeyArg | object): void;
  unlink(own: EntityKeyArg | T, member: string, target: EntityKeyArg | object): void;
  asNoTracking(): SyncUntrackedReads<T>;
  /** The provider contract over this entity's root, answering values. */
  execute<R = unknown>(document: unknown, options?: ExecuteOptions): SequenceResult<R>;
  explain(document: unknown, options?: ExecuteOptions): unknown;
  readonly root: string;
  readonly scope: EntityScope;
  readonly relations: RelationTable;
}

/** A lazy synchronous cursor; return, disposal, errors and close release its source. */
export interface SyncQueryCursor<T = unknown> extends IterableIterator<T> {
  readonly streaming: 'row' | 'buffered';
  readonly barrier: CursorBarrier | null;
  return(): IteratorResult<T, undefined>;
  [Symbol.iterator](): SyncQueryCursor<T>;
  [Symbol.dispose](): void;
}

// ————— the store —————

export interface SyncStore {
  /** Native statements over any table, answering values (MODEL-FORMAT
   * §5.3): the relational engine under the synchronous gate. */
  readonly relational: import('./relational.js').SyncStoreRelational;
  /** `T` is the collection's document shape — the model's schema in
   * the consumer's words; the handle's writes take it and reads answer it. */
  collection<T = unknown>(name: string): SyncCollection<T>;
  entity(name: string): SyncEntitySet;
  /** The synchronous root transaction: the root's closed option set
   * (`JD0013`); it never queues, so a contended call is `JD0012` and an
   * aborted `signal` refuses it before it begins. */
  transaction<R>(fn: (store: TransactionStore) => R, options?: SyncTransactionOptions): R;
  execute?<R = unknown>(document: unknown, options?: ExecuteOptions): SequenceResult<R>;
  explain?(document: unknown, options?: ExecuteOptions): unknown;
  /** The entity roots this store-level provider serves (present with
   * entities): it has no single root of its own, so a chain over it is
   * refused by name — chain over `entity(name)` instead. */
  readonly roots?: readonly string[];
  /** The relation tables of every entity, keyed by entity name (present
   * with entities; MODEL-FORMAT §10.1). */
  readonly relations?: Readonly<Record<string, RelationTable>>;
  saveChanges?(): SaveReport;
}

/** A database rule's program a store holds as an earlier release planned
 * it (`Store.earlierPrograms`). */
export interface EarlierProgram {
  /** The table it is installed on. */
  readonly table: string;
  /** The program's name: its trigger's, and on PostgreSQL its function's. */
  readonly program: string;
  /** The spelling that release planned, `0` the oldest. */
  readonly spelling: number;
}

export interface Store {
  readonly replication?: Replication;
  /** Native statements over any table (MODEL-FORMAT §5.3): the relational
   * engine admitted by the store — at the root through the gate, on a
   * transaction view as that exact scope. */
  readonly relational: import('./relational.js').StoreRelational;
  readonly capabilities: StoreCapabilities;
  readonly dialect: Dialect;
  stats(): StoreStats;
  /** `T` is the collection's document shape — the model's schema in
   * the consumer's words; the handle's writes take it and reads answer it. */
  collection<T = unknown>(name: string): Collection<T>;
  entity(name: string): EntitySet;
  /** Entity documents over the multi-entity root (§10.1); present
   * only when the model declares entities. Value-or-promise,
   * in the engine's result shape. */
  execute?<R = unknown>(document: unknown, options?: ExecuteOptions): ValueOrPromise<SequenceResult<R>>;
  explain?(document: unknown, options?: ExecuteOptions): Promise<unknown>;
  /** The entity roots this store-level provider serves (present with
   * entities): it has no single root of its own, so a chain over it is
   * refused by name — chain over `entity(name)` instead. */
  readonly roots?: readonly string[];
  /** The relation tables of every entity, keyed by entity name (present
   * with entities; MODEL-FORMAT §10.1). */
  readonly relations?: Readonly<Record<string, RelationTable>>;
  /** The database rules' programs the open found as an earlier release
   * planned them (MODEL-FORMAT §13.4): each keeps judging writes as that
   * release's did until a reviewed link replaces it (`planProgramUpgrade`).
   * Empty when every program is this release's; taken once, at open. */
  readonly earlierPrograms: readonly EarlierProgram[];
  /** The unit of work (§11); present only with entities. */
  saveChanges?(): Promise<SaveReport>;
  /**
   * A top-level transaction. The callback receives a
   * {@link TransactionStore} whose handles are INSIDE it; this store's
   * own handles are an unrelated caller and wait for the commit.
   *
   * `signal` abandons the call while it is still QUEUED — the callback
   * then never runs and no statement is issued (`JD2064`). A transaction
   * that has already taken the connection runs to its own end.
   *
   * `unitOfWork: 'own'` gives the callback a tracker of its own, so two
   * concurrent handlers hold two records for one entity key and neither
   * sees the other's pending state; `'shared'` (the default) writes
   * through the store's, which is what lets a caller `add()` a document
   * outside the transaction and save it inside. Both behave identically
   * with and without capture.
   */
  transaction<R>(fn: (store: TransactionStore) => R | Promise<R>,
    options?: TransactionScopeOptions): Promise<Awaited<R>>;
  /** Register a change observer; requires capture. Returns unsubscribe. */
  observe(fn: (record: ChangeRecord) => void): () => void;
  /** Read the persisted log forward from `after` (`JD2051` without
   * `capture.log`) — EVERY surviving record in one array, UNBOUNDED, with
   * no watermark: a reconnecting consumer whose cursor fell below the
   * retention floor receives the surviving suffix and cannot tell it
   * from the whole. Unsafe for a reconnecting consumer; `changes.page()`
   * is the supported path (LIVE-FORMAT §5). */
  changesSince?(after: number): Promise<ChangeRecord[]>;
  /** The bounded change reader: the log's watermarks and pages that
   * never exceed their bounds and report a retention gap explicitly;
   * present exactly when the log is enabled. */
  readonly changes?: ChangesReader;
  /** PRAGMA data_version — the coarse cross-connection signal. */
  dataVersion(): Promise<number>;
  /** Read every open live query again (LIVE-FORMAT §6): the host's hint
   * that another connection or process committed, which leaves this
   * process no capture record. An incremental or rerun query re-reads its
   * result under the store gate and emits what moved (`refreshed: true`,
   * no `seq`); a resnapshot reads the durable log as its poll does. A
   * store with no live query open answers at once. */
  refreshLive(): Promise<void>;
  /** `PRAGMA wal_checkpoint(<mode>)` under the store gate (MODEL-FORMAT
   * §4). Refused `JD2077` on a read-only store or a binding that does
   * not declare it; a driver failure is `JD2078`. */
  checkpoint(options?: CheckpointOptions): Promise<CheckpointResult>;
  /** `PRAGMA integrity_check` under the store gate; corruption is the
   * RESULT (`ok: false`), never a throw. */
  integrityCheck(options?: IntegrityCheckOptions): Promise<IntegrityCheckResult>;
  /** `PRAGMA foreign_key_check` under the store gate. */
  foreignKeyCheck(options?: MaintenanceCallOptions): Promise<ForeignKeyCheckResult>;
  /** `PRAGMA optimize` under the store gate; refused `JD2077` on a
   * read-only store. */
  optimize(options?: MaintenanceCallOptions): Promise<OptimizeResult>;
  /** An online backup published whole or not at all (MODEL-FORMAT §4):
   * copied to a temporary sibling, renamed onto `targetPath` only at
   * verified completion; a cancelled (`JD2079`) or failed (`JD2078`)
   * copy leaves neither file, nor the temporary's journal. Publication is
   * refused `JD2078` while the `-wal` beside `targetPath` holds frames or
   * its `-journal` is hot — never back up onto a database another
   * connection has open — and a `targetPath` that begins `file:` is a
   * `TypeError`. On Node writers proceed during the copy; on Bun the
   * store's calls wait for it, and the copy is the store as it stood when
   * the copy began. */
  backupTo(targetPath: string, options?: BackupOptions): Promise<BackupResult>;
  /** Register a live query over an entity-root document; `live.mode`
   * names the strategy — `join`, `graph` or a named `rerun`, and
   * `resnapshot` where the connection or the demanded mode calls for it.
   * Present only with entities. */
  live?(document: unknown, options?: LiveOptions): Promise<LiveQuery>;
  /** Close the store. Job workers are asked to stop and given
   * `graceMs` to wind up; the connection closes whether or not they
   * did, and a handler still in flight is reported as JD2062. */
  close(options?: { graceMs?: number }): Promise<void>;
  /** The queue surface; present when opened with `jobs` (JOBS-FORMAT).
   * Root calls here take the store gate — an unrelated enqueue, claim,
   * checkpoint or settlement never joins an open application
   * transaction's fate. The transactional-outbox spelling is the
   * `tx.jobs` a transaction callback receives, which runs as the exact
   * scope and co-commits with the domain transaction. */
  readonly jobs?: JobsApi & JobsAdminApi & JobSchedulesApi;
  /** Present exactly when the driver is synchronous — never stubs. */
  readonly sync?: SyncStore;
}

/** The options a transaction takes — a CLOSED set on every surface
 * (MODEL-FORMAT §5.1): an unknown member or a malformed value is a
 * compile error here and `JD0013` at runtime, before the body runs. */
export interface TransactionScopeOptions {
  /** Abandons the call while it is still QUEUED (`JD2064`); a
   * transaction that has taken the connection runs to its own end. On
   * the synchronous twin and a nested transaction, which never queue, a
   * signal that has already aborted refuses the transaction before it
   * begins. */
  signal?: AbortSignal;
  /** `'own'` gives the callback an independent tracker; `'shared'`
   * (the default) writes through the store's. The root's to choose: a
   * nested transaction refuses it (`JD0014`). */
  unitOfWork?: 'own' | 'shared';
  /** `'immediate'` takes the write lock up front (`BEGIN IMMEDIATE`), so
   * a body that reads before it writes never meets the read→write
   * upgrade `SQLITE_BUSY` the busy handler cannot retry — what a claim
   * needs under concurrent writers; `'deferred'` (the default) is the
   * savepoint as always. A nested `tx.transaction()` is a savepoint
   * whichever mode the root chose, and refuses `'immediate'` inside a
   * root that did not take the lock (`JD0014`); the root synchronous
   * twin accepts the same mode. */
  mode?: 'deferred' | 'immediate';
  /** Re-run the whole transaction after a failure that says it may be
   * retried (`class: 'busy'`, `retryable: true`, a known commit outcome):
   * each attempt through the gate, on a fresh own unit of work, with the
   * suite's full-jitter backoff between; `tx.attempt` is the number. The
   * error that ends it carries `attempts`. The asynchronous root only
   * (`JD0014` on the synchronous twin, nested, or with `unitOfWork:
   * 'shared'`). */
  retry?: TransactionRetry;
  /** Bound how long the body may hold the connection, from the moment
   * it starts (after queue admission and after the transaction began):
   * at the limit the transaction is rolled back and the connection handed
   * on; its handles refuse `JD2098`, and the caller hears `JD2098` once the
   * body settles. Overrides the store's `holdTimeoutMs`. The asynchronous
   * root only (`JD0014` on the synchronous twin or nested). */
  holdTimeoutMs?: number;
  /** The isolation floor: the level asked for, or the session's stronger
   * default, runs, and `tx.isolation` reports it. Overrides the store's
   * `isolation`. SQLite runs every transaction `serializable`. The root
   * only (`JD0014` nested — a savepoint runs at its root's level). */
  isolation?: IsolationLevel;
}

/** A transaction's retry policy: `attempts` 1–32 (1 is no retry); the
 * backoff between attempts is full jitter between `baseMs` (default 5)
 * and `maxMs` (default 250, or `baseMs` when that is larger). */
export interface TransactionRetry {
  attempts: number;
  baseMs?: number;
  maxMs?: number;
}

/** What an open with `owner` rejects with while another Store holds the
 * lease, and what every call of a Store that lost its lease rejects with
 * (`JD2061`). */
export interface OwnerError extends Error {
  readonly code: 'JD2061';
  /** The holder's id — `null` on PostgreSQL, whose lock names no one. */
  readonly owner: string | null;
  /** When the holder's lease ends (epoch ms) — `null` on PostgreSQL. */
  readonly expiresAt: number | null;
  readonly class: 'busy';
  /** `true` while waiting may help (a live lease, a lapse); `false` once
   * another holder took this Store's lease. */
  readonly retryable: boolean;
}

/** What a transaction that held its connection past its limit rejects
 * with (`JD2098`). */
export interface HoldTimeoutError extends Error {
  readonly code: 'JD2098';
  readonly holdTimeoutMs: number;
  /** When the rollback began, measured from the body's start. */
  readonly elapsedMs: number;
}

/** A nested transaction's options: the root's, less what only the root
 * transaction chooses — the unit of work every savepoint in it writes
 * through, its retry, its hold limit and its isolation level (`JD0014` at
 * runtime). */
export type NestedTransactionOptions = Omit<TransactionScopeOptions, 'unitOfWork' | 'retry' | 'holdTimeoutMs' | 'isolation'>;

/** The synchronous twin's options: the root's, less what needs a wait —
 * `retry` and `holdTimeoutMs` (`JD0014` at runtime). */
export type SyncTransactionOptions = Omit<TransactionScopeOptions, 'retry' | 'holdTimeoutMs'>;

/**
 * The named-savepoint group a live transaction view carries
 * (MODEL-FORMAT §5.2): checkpoint-and-continue without a sentinel
 * exception. The label is a map key and diagnostic for that exact
 * transaction — never SQL; the driver generates the identifier. A
 * blank, duplicate or unknown label is `JD2071`; a stale or
 * cross-scope view is `JD2070` first. `rollbackTo` keeps the target
 * active (repeated rollback is defined) and invalidates every later
 * checkpoint; `release` removes the target and every later checkpoint,
 * keeping their rows — the engine's own semantics, exactly.
 */
export interface SavepointController {
  create(label: string): Promise<void>;
  rollbackTo(label: string): Promise<void>;
  release(label: string): Promise<void>;
}

/** The synchronous twin of {@link SavepointController}, answering
 * values (present under `tx.sync` on a synchronous driver). */
export interface SyncSavepointController {
  create(label: string): void;
  rollbackTo(label: string): void;
  release(label: string): void;
}

/** The synchronous surface a transaction view carries: the store's,
 * plus the transaction-only savepoint group. */
export interface TransactionSyncStore extends SyncStore {
  readonly sql: TrustedSyncSql;
  readonly savepoints: SyncSavepointController;
  /** The attempt of the retried transaction this callback runs in (1-based). */
  readonly attempt: number;
  /** The isolation level the transaction runs at. */
  readonly isolation: IsolationLevel;
  /** Nest through this scope's savepoint, synchronously — the nested
   * option set (`JD0014` for `unitOfWork` or an immediate the root did
   * not take). */
  transaction<R>(fn: (store: TransactionStore) => R, options?: NestedTransactionOptions): R;
}

/**
 * The store a transaction callback receives: the same surface, with
 * every handle bound to THIS transaction's exact scope.
 *
 * `tx.collection(...)`, `tx.entity(...)`, `tx.sync`, `tx.jobs` and
 * `tx.saveChanges()` run as the transaction's owner, and
 * `tx.transaction(...)` nests through its savepoint. The outer store's
 * handles are, by construction, an unrelated caller: they wait for the
 * commit, and one awaited from inside the callback is a self-wait that
 * `JD0012` names rather than a hang.
 *
 * The view lives exactly as long as its own scope: any stateful member
 * used after the transaction settled, or while an async inner savepoint
 * is current, refuses `JD2070` before touching tracker state or the
 * database. There is deliberately no `close` — a transaction view does
 * not own the store lifetime; the root store remains the only owner of
 * the connection. It is therefore not a `Store`: code that runs inside
 * a transaction takes a `TransactionStore`, and a boundary that both a
 * root store and a transaction's view pass through takes a
 * `Pick<Store, …>` of the members it reads, which both satisfy.
 */
export interface TransactionStore extends Omit<Store,
  'close' | 'transaction' | 'sync' | 'checkpoint' | 'integrityCheck' | 'foreignKeyCheck' | 'optimize' | 'backupTo'
  | 'jobs' | 'replication' | 'refreshLive'> {
  /** The transactional outbox (JOBS-FORMAT §3): no administration here —
   * an admin operation is a root call. */
  readonly sql: TrustedSql;
  readonly jobs?: JobsApi;
  /** The attempt of the retried transaction this callback runs in —
   * 1-based; always 1 without `retry`. */
  readonly attempt: number;
  /** The isolation level the transaction runs at — the level asked for,
   * or the session's stronger default (SQLite: always `serializable`). */
  readonly isolation: IsolationLevel;
  /** Nest through this scope's savepoint. Its options are the root's
   * closed set less `unitOfWork` (a savepoint writes through the unit of
   * work around it); `mode: 'immediate'` inside a root that did not take
   * the writer lock is `JD0014`. */
  transaction<R>(fn: (store: TransactionStore) => R | Promise<R>,
    options?: NestedTransactionOptions): Promise<Awaited<R>>;
  /** Named partial rollback over the transaction's one savepoint stack
   * (MODEL-FORMAT §5.2). Root stores, clients, workers and checkpoint
   * stores expose none of it. */
  readonly savepoints: SavepointController;
  /** Present exactly when the driver is synchronous, as on the store. */
  readonly sync?: TransactionSyncStore;
}

/** The log's two watermarks (LIVE-FORMAT §5): the earliest surviving
 * sequence (`null` when nothing survives) and the highest sequence the
 * FILE ever allocated — durable across an emptied log, a reopen and a
 * second store over the same file, never a process counter. */
export interface ChangeBounds {
  readonly earliestAvailable: number | null;
  readonly highWatermark: number;
}

/** A change page's options: `after` is the last sequence seen and is
 * required — there is no legitimate "give me everything" for a change
 * log; `limit` records at most (default `PAGE_LIMIT_DEFAULT`),
 * `maxBytes` serialised patch bytes at most (none unless given),
 * `signal` honoured at a record boundary (`JD2072`). */
export interface ChangePageOptions {
  after: number;
  limit?: number;
  maxBytes?: number | null;
  signal?: AbortSignal;
  /** An epoch-millisecond deadline, read against the store's clock at every record boundary (`JD2075`). */
  deadline?: number;
}

/**
 * One page of the log. `resetRequired: true` means the record after
 * `after` no longer survives: `items` is EMPTY and `next` absent — a
 * total refusal, never a partial suffix — and the consumer re-seeds
 * from a snapshot and resumes at `highWatermark`. Otherwise `next` is
 * the sequence to continue from (`after` itself when nothing was
 * delivered), `hasMore` says whether records remain above it, and the
 * watermarks are the log's as read after the page.
 */
export interface ChangePage {
  readonly items: ChangeRecord[];
  readonly next?: number;
  readonly earliestAvailable: number | null;
  readonly highWatermark: number;
  readonly hasMore: boolean;
  readonly resetRequired: boolean;
}

/** The bounded change reader (LIVE-FORMAT §5). A record larger than
 * `maxBytes` is `JD2074` without advancing `next` — the same rule, the
 * same implementation, as an entity page. */
export interface ChangesReader {
  bounds(): Promise<ChangeBounds>;
  page(options: ChangePageOptions): Promise<ChangePage>;
}

/** One committed transaction's change record (LIVE-FORMAT §§1–5). */
export interface ChangeRecord {
  /** Monotonic; continues across reopens when the log is enabled. */
  seq: number;
  at: number;
  source: 'session' | 'journal';
  collections: readonly string[];
  /** RFC 6902 ops with `/<table>/<key>/<path…>` pointers. */
  patch: ReadonlyArray<{ op: string; path: string; value?: unknown; from?: string }>;
}

export interface CaptureOptions {
  /** 'auto' (default) picks sessions where the driver has them. */
  mode?: 'auto' | 'session' | 'journal';
  log?: boolean | { retention?: number };
}

// ————— live queries (LIVE-FORMAT §§7–12) —————

export interface LiveOptions {
  /** Fixed at registration; a query whose inputs change is a new
   * registration. */
  externals?: Record<string, unknown>;
  /** 'incremental' DEMANDS incrementality (JD0051 when the shape
   * re-runs); 'rerun' forces the re-run strategy. */
  mode?: 'auto' | 'incremental' | 'rerun' | 'resnapshot';
  /** Event time for a `$resample` / `$rolling` view (LIVE-FORMAT §13).
   * Its members are closed: anything else is JD0053. */
  eventTime?: LiveEventTime;
}

export interface LiveEventTime {
  /** A singular row selector naming the instant member, e.g. '$.at'.
   * It must be the member the spec aggregates by. */
  path: string;
  /** A finite epoch in milliseconds. Never a clock reading — the host
   * supplies it, and `advance()` is the only way it moves. */
  watermark: number;
  /** How far behind the watermark a reading may still be applied
   * (default 0). Older readings emit `lateData` and re-run. */
  allowedLateness?: number;
  /** The horizon this view claims, in milliseconds. It must cover the
   * window (or bucket) width plus `allowedLateness`, or the view is
   * classified as a re-run. */
  retention: number;
}

export interface LiveMode {
  readonly strategy: 'rows' | 'window' | 'accumulator' | 'group' | 'distinct'
    | 'bucket' | 'rolling' | 'join' | 'graph' | 'nested-group' | 'rerun' | 'resnapshot';
  readonly mode: 'incremental' | 'rerun' | 'resnapshot';
  /** Present exactly when the strategy is 'rerun' or 'resnapshot': the
   * named reason (a resnapshot's is `durable-feed asynchronous resnapshot`). */
  readonly reason?: string;
}

export interface LiveEvent {
  /** RFC 6902 ops against the `{ rows }` result document. */
  patch?: ReadonlyArray<{ op: string; path: string; value?: unknown }>;
  seq?: number;
  /** A maintenance failure (JD2060 …): the query closed after this. */
  error?: unknown;
  /** Resnapshot recovered from a retained gap or an oversized log record. */
  resetRequired?: boolean;
  /** Snapshot validation exhausted this cycle's finite attempt credits. */
  lag?: boolean;
  /** A slow observer received the latest complete replacement. */
  coalesced?: boolean;
  /** The query read the store again (`store.refreshLive()` or the
   * `pollMs` poll) and this is what moved; no capture record carried it,
   * so there is no `seq` (LIVE-FORMAT §6). */
  refreshed?: boolean;
  /** Present when a reading behind the lateness boundary forced this
   * emission: the view re-read, and the row was never folded in as
   * though it had arrived on time (LIVE-FORMAT §13). */
  lateData?: {
    reason: 'late-data';
    at: number;
    key: string;
    watermark: number;
    allowedLateness: number;
    boundary: number;
  };
}

export interface LiveStats {
  dependencyReads?: number;
  refreshedRoots?: number;
  refreshedGroups?: number;
  records: number;
  /** records that produced an emission, so always `emissions`: a record a
   * strategy read that changed nothing counts in `records` alone. */
  matched: number;
  emissions: number;
  /** re-reads `store.refreshLive()` or the `pollMs` poll made of an
   * incremental or rerun query, whether or not they emitted. */
  refreshes: number;
  /** min/max extremum-removal recomputes (accumulator strategy). */
  fallbacks?: number;
  /** whole-query re-executions (re-run strategy, and the re-read a
   * late reading forces). */
  reruns?: number;
  /** readings that arrived behind the lateness boundary (event time). */
  lateData?: number;
  /** buckets or window stretches folded again (event time). */
  recomputes?: number;
  /** the current watermark (event time). */
  watermark?: number;
  checkpoint?: number;
  lag?: boolean;
  pending?: number;
  subscriptions?: number;
  resets?: number;
  coalesced?: number;
  reads?: number;
  inputRows?: number;
  inputBytes?: number;
  observerPending?: number;
}

export interface LiveQuery {
  /** The maintained result document; a fresh object per emission with
   * unaffected rows REFERENCE-IDENTICAL (§9). */
  readonly result: { readonly rows: readonly unknown[] };
  readonly state: 'live' | 'closed' | 'errored';
  readonly error: unknown;
  readonly mode: LiveMode;
  stats(): LiveStats;
  subscribe(observer: (event: LiveEvent) => void): () => void;
  /** Move the event-time watermark forward. Present only on a view
   * registered with `eventTime`; a non-finite or backward value is a
   * TypeError. */
  advance?(watermark: number): void;
  /** Wake the durable reader; present on resnapshot mode. Calls coalesce. */
  refresh?(): Promise<void>;
  close(): void | Promise<void>;
}

export interface LiveBounds {
  /** Serialized input/output cache credit for join, graph and nested-group strategies. */
  maxBytes?: number;
  /** Registrations beyond it are JD0052 (default 64). */
  maxQueries?: number;
  /** Per-query ceiling on maintained entries — rows, window entries
   * and contributions all count (default 10 000; JD2060 beyond). */
  maxMaintained?: number;
  /** The period, in milliseconds, at which live queries look for another
   * connection's commits (LIVE-FORMAT §6). Absent, an incremental or rerun
   * query sees them only through `store.refreshLive()`; set, a SQLite
   * store reads `dataVersion()` this often while such a query is open and
   * reads the queries again when it moved. A resnapshot (`asyncLive()`,
   * default 1000) reads the durable log at this period. A positive safe
   * integer up to 2^31 − 1; JD0009 otherwise. */
  pollMs?: number;
}

/** How a Store owns its database (MODEL-FORMAT §5.1): a lease
 * ({@link StoreOwnerLease}) or the host's word ({@link StoreOwnerHeld}). */
export type StoreOwner = StoreOwnerLease | StoreOwnerHeld;

/** The owner lease a Store opens under: `id` names the owner in every
 * refusal; `leaseMs` (1,000 to 2^31 − 1, default 30,000) is how long the
 * lease outlives its last renewal — on SQLite it must exceed the longest
 * transaction the host allows plus a third of itself. */
export interface StoreOwnerLease {
  id: string;
  leaseMs?: number;
  /** `'database'` (the default): the whole database's lease, whatever the
   * store's namespace, as it always was. `'namespace'`: the lease of the
   * store's namespace alone (`<namespace>___jaren_owner`; on PostgreSQL a
   * session lock keyed by the schema and the namespace), so several
   * processes each own a namespace of one file; it needs `namespace` (a
   * `TypeError` without one). The database lease and a namespace's own
   * exclude each other across holders. */
  scope?: 'database' | 'namespace';
  held?: undefined;
  /** Called once, outside the store's gate, when the store learns its lease
   * was taken over (SQLite: a renewal finds another holder; PostgreSQL: the
   * driver hears the owning session end, with no call made, or a call finds
   * it gone). The store does not close itself and
   * refuses every later call `JD2061`; a throw or rejection here is ignored. */
  onLost?: (holder: { owner: string | null; expiresAt: number | null }) => unknown;
}

/** A host-held owner: the host vouches that its process owns the
 * database, so the Store takes no lease, writes no lease row, starts no
 * renewal and holds no lock, and opens from any thread. On SQLite the open
 * refuses `JD2061` while a live lease of another id is held; a lease asked
 * for later cannot see a host-held store, which the host keeps away. Where a
 * lease store of the same id holds the same file in the same thread, the
 * held store follows it: every call is admitted only as that store's would
 * be — refused while the lease is lapsed and cannot renew, and for good once
 * it is taken over or its store closes. A held store in another
 * thread or process follows nothing (unless it reads the lease itself,
 * `check: 'lease'`); the thread is the one the store was
 * opened in, whichever driver runs its SQL and whichever copy of the
 * package opened it. */
export interface StoreOwnerHeld {
  held: true;
  id: string;
  /** A host-held owner takes no lease (`JD0009`). */
  leaseMs?: never;
  /** A host-held owner has no lease to lose (`JD0009`). */
  onLost?: never;
  /** A host-held owner follows the lease of its id — its namespace's own
   * where its holder took one, else the database lease — and names none (`JD0009`). */
  scope?: never;
  /** `'lease'`: read the lease row before each call, on the call's own
   * connection, so a held store in any thread or process follows the lease
   * of its id — refused `JD2061` (retryable) while that lease is lapsed or
   * absent, and for good once another id holds it. On PostgreSQL, whose
   * owner is the schema's session lock with no id, it reads that lock
   * (`pg_locks`): the backend that held it at open must still hold it —
   * refused (retryable) while none does, and for good once another does. */
  check?: 'lease';
}

export interface OpenStoreOptions {
  /** Verify existing objects and create no schema or infrastructure. */
  adopt?: boolean;
  replication?: ReplicationOptions;
  driver: Driver;
  path?: string;
  /**
   * What a store-level call does while another caller's transaction owns
   * the connection. `'wait'` (the default) queues behind it under
   * `queueTimeout` and then refuses `JD0012`; `'strict'` refuses at once,
   * for a host that would rather see the contention than pay for it.
   * Either way the call never joins the transaction.
   */
  transactions?: 'wait' | 'strict';
  /**
   * How classified root reads are admitted (MODEL-FORMAT §5.1).
   * `'serialized'` (the default) takes the one gate every store-level call
   * takes; `'parallel'` runs them on the pool's readers, each in a read
   * transaction of its own — a committed snapshot that never waits for an
   * open transaction or sees its rows. Accepted only on the pool host
   * with readers (`@jarenjs/db/node-pool` on a file); elsewhere `JD0009`.
   * Writes, transactions and tracked reads keep the gate.
   */
  reads?: 'serialized' | 'parallel';
  /**
   * How many PostgreSQL sessions the store runs root calls and
   * transactions on (MODEL-FORMAT §5.1), from 1 (the default: one
   * session, one caller at a time) to the driver's `maxConnections`. With
   * several, each root call or transaction checks out a session of its own
   * and the database settles what two of them do to each other; every
   * transaction has a unit of work of its own, and the store's own unit of
   * work is served on the first session, one call at a time. Accepted only
   * on `@jarenjs/db/postgres`, and without replication; elsewhere `JD0009`.
   */
  sessions?: number;
  /** Change capture (LIVE-FORMAT): off unless requested. */
  capture?: boolean | CaptureOptions;
  /** Live-query bounds (LIVE-FORMAT §12). */
  live?: LiveBounds;
  /** The durable job queue (JOBS-FORMAT); off unless requested. */
  jobs?: boolean | JobsOptions;
  /** The injected validation hook; absent means unvalidated,
   * declared through `capabilities.validated`. */
  compileSchema?: (schema: unknown) => (doc: unknown) => unknown;
  /** The injected clock — `{ toParts(epoch, zone), toEpoch(parts, zone,
   * disambiguation) }`. A temporal spec naming a zone
   * (`{ "every": "P1M", "zone": "Europe/Amsterdam" }`) compiles only
   * where one was injected; without it the document is refused rather
   * than answered in UTC. No time-zone database is bundled. */
  zoneProvider?: unknown;
  /** The temporal seam, `storeTemporals()` of `@jarenjs/db/temporals`: a
   * model declaring a temporal member (`temporals`) opens only with it
   * (`JD0017`), and a query's `$instant` and `$wall` compile only with it
   * (`JQ0003`). */
  temporals?: import('./temporals.js').StoreTemporals;
  /** The host's runtime record (`@jarenjs/core/runtime`): the clock the
   * capture log and the job queue stamp, the identifier a `uuid`
   * identity and a `default: 'uuid'` allocate, the job queue's backoff
   * jitter and the zone provider — each read only where the explicit
   * option (`zoneProvider`, `jobs.now`, `jobs.random`) is absent, and
   * handed on to the job engine. */
  runtime?: Partial<Runtime>;
  /** How long work waits for an open transaction to settle before
   * `JD0012` (MODEL-FORMAT §5.1); reaches every driver. */
  queueTimeout?: number;
  /** The default hold limit of every `store.transaction` (a call's own
   * `holdTimeoutMs` overrides it): milliseconds from 1 to 2^31 − 1. */
  holdTimeoutMs?: number;
  /** The default isolation floor of every `store.transaction` (a call's
   * own `isolation` overrides it). */
  isolation?: IsolationLevel;
  /** Open as the database's single writable owner (MODEL-FORMAT §5.1): a
   * second Store that asks while this one holds the lease is refused
   * `JD2061`. Not with `readOnly`; an adopted SQLite store needs the owner
   * table (`JD0015`). */
  owner?: StoreOwner;
  /**
   * The connection pragmas — a closed, validated set (MODEL-FORMAT §4).
   * An option naming any other pragma is `JD0006`; a pragma the driver
   * or the store kind cannot apply is `JD0007`; every value is read back
   * after the open sequence and reported on `capabilities.pragmas`, and
   * one the engine did not take is `JD0008`.
   */
  /** `PRAGMA busy_timeout`, in milliseconds (default 5000). */
  busyTimeout?: number;
  /** `PRAGMA journal_mode` (default `'wal'` on a writable file; a
   * read-only store keeps the file's mode and refuses an explicit one). */
  journalMode?: 'delete' | 'truncate' | 'persist' | 'memory' | 'wal' | 'off';
  /** `PRAGMA synchronous`. */
  synchronous?: 'off' | 'normal' | 'full' | 'extra';
  /** `PRAGMA wal_autocheckpoint`, in pages; `0` disables. */
  walAutocheckpoint?: number;
  /** `PRAGMA journal_size_limit`, in bytes; `-1` for none. */
  journalSizeLimit?: number;
  /** `PRAGMA cache_size`: pages, or negative KiB. */
  cacheSize?: number;
  /** `PRAGMA mmap_size`, in bytes. */
  mmapSize?: number;
  /** `PRAGMA temp_store`. */
  tempStore?: 'default' | 'file' | 'memory';
  statementCacheBound?: number;
  /** The store-level safety profile (MODEL-FORMAT §8). */
  profile?: 'safe' | ProfileSpec;
  readOnly?: boolean;
  /** The store namespace: lower-case ASCII words joined by single
   * underscores (`'shop'`, `'shop_t1'`; a `TypeError` otherwise). Every
   * table of the model — its collections, entities and join tables, and
   * each index, trigger and rule program named from one — and the store's
   * change log, job queue, schedules and replication tables are named
   * `<namespace>__<name>`, so stores in different namespaces keep apart on
   * one file, a collection name in each. Queries, the change log and
   * introspection keep the model's names. Absent, every name is the
   * default one. An `owner` takes the database lease, which holds every
   * namespace; with `scope: 'namespace'` it takes its namespace's own lease
   * instead (`<namespace>___jaren_owner`; on PostgreSQL a session lock keyed
   * by the schema and the namespace), so stores of several namespaces own
   * one file from several processes. The two exclude each other on one
   * file. On PostgreSQL the names are the
   * same, in the store's one schema. A
   * physical layout's table, its declared indexes and its rule programs
   * are named so too. */
  namespace?: string;
  /** Heed a migration's notice (MODEL-FORMAT §5.4): the open reads the
   * namespace's fence table, a transaction reads it as it begins, and a call
   * outside one once the last read is `everyMs` old; once a run that gave
   * notice raised the epoch the store opened at, every call refuses
   * `JD2107` for good, and an open while a run migrates refuses it
   * retryable. */
  notice?: MigrationNotice;
  /** A `createJsltRegistry()` registry (Ring 2/3): the operators a
   * query may use, and the pushable subset. */
  operators?: unknown;
  /** Raw registry-free operators; never pushed. */
  functions?: Record<string, unknown>;
  extensions?: Record<string, unknown>;
}

export declare function openStore(model: unknown, options: OpenStoreOptions): Promise<Store>;
export declare function normalizeModel(model: unknown, expressions?: Record<string, ExpressionFunction>, temporals?: object | null): Map<string, unknown>;
/** The brand only `prepareModel` gives: a hand-made `{ model }` is not one. */
declare const preparedModelBrand: unique symbol;
/**
 * A model prepared once to open many stores from: `openStore` (and `open`
 * from `@jarenjs/linq/db`) take it in place of the model document. Frozen;
 * `model` is a frozen copy of the document it was prepared from.
 */
export interface PreparedModel<M = unknown> {
  readonly model: M;
  readonly [preparedModelBrand]: true;
}
/**
 * Normalize and check a model once, for every store opened from it. The
 * same refusals as a plain open (`JD0005`, `JD0004`); `expressions` is part
 * of the prepared value, and an open whose `expressions` declare a function
 * the model calls otherwise is `JD0009`. A
 * value another copy of the package prepared, or a hand-made one, is
 * refused at open (`JD0005`).
 */
export declare function prepareModel<const M>(model: M,
  options?: { expressions?: Record<string, ExpressionFunction>; temporals?: import('./temporals.js').StoreTemporals }): PreparedModel<M>;
export declare const MODEL_VERSION: string;
/**
 * The member every collection and entity view of a store carries its own
 * source under: `{ kind: 'collection' | 'entity', name, store }`, where
 * `store` names the database the view's store reads (a string: a SQLite
 * file's canonical name, a PostgreSQL server, database and schema), or is
 * a symbol of the store's own for a private in-memory database. A chain
 * built over a view reports it, so a reader handed the chain can tell
 * which rows its document names, and of which database.
 */
export declare const STORE_SOURCE: unique symbol;

// ————— the dialect and driver seams —————

/** A dialect is data plus spelling primitives; consumers treat it as
 * opaque beyond the members shown. */
export interface Dialect {
  readonly name: string;
  quoteIdentifier(name: string): string;
  stringLiteral(value: string): string;
  readonly [primitive: string]: unknown;
}

export interface Driver {
  readonly name: string;
  readonly dialect: Dialect;
  /** Optional construction-time hint for parallel read admission. False refuses
   * before opening; undefined leaves the decision to the opened connection.
   * True never bypasses verification of its actual shared readers. */
  readonly supportsSharedReads?: boolean | ((path: string, options?: { readOnly?: boolean }) => boolean | undefined);
  /** Optional storage identity for shadow isolation. Equal non-null values
   * identify the same database; private memory databases return null. Native
   * SQLite bindings use filesystem device/inode identity, pinned at open (the
   * Node worker, pool and process hosts at the first identity call): a
   * path that no longer names the pinned file is refused (`JD0021`). */
  databaseIdentity?(connection: unknown): string | null | Promise<string | null>;
  /** Open a connection (value-or-promise) at `path` (`':memory:'` for
   * none) with the driver's own options. */
  open(path: string, options?: unknown): unknown;
}

export declare const sqliteDialect: Dialect;
export declare function createDialect(spec: unknown): Dialect;
/** The closed set of dialect capabilities, each with the answer a
 * spelling spec that says nothing gets. `createDialect` refuses a name
 * outside it, so a misspelling cannot read as a quiet `false`. */
export declare const DIALECT_CAPABILITIES: Readonly<Record<string, boolean>>;
/** The R*Tree mapping's DDL group for one spelling spec — the virtual
 * table and the three row triggers that keep it in sync. Composed into
 * a dialect whose `capabilities.virtualTables` is true. */
export declare function rtreeDdl(spec: unknown): Record<string, Function>;
export declare const SQLITE_FLOOR: string;
/** Assemble the connection contract around a raw binding whose
 * capabilities a probe has already answered. */
export declare function finishConnection(
  raw: unknown, dialect: Dialect, synchronous: boolean,
  capabilities: Readonly<Record<string, unknown>>, queueTimeout?: number,
): unknown;
/** The default probe: SQLite's version report, its compile options and
 * what the binding declares. */
export declare function sqliteProbe(
  raw: unknown, dialect: Dialect, declared: unknown,
): unknown;
/** The capability answers every connection carries, each defaulted to
 * the conservative one — what a probe for another engine fills in. */
export declare function baseCapabilities(): Record<string, unknown>;
/** The option names of the closed configurable-pragma set, in the
 * order the open sequence applies them (MODEL-FORMAT §4). */
export declare const PRAGMA_NAMES: readonly string[];
/** The `PRAGMA wal_checkpoint` modes, closed. */
export declare const CHECKPOINT_MODES: readonly string[];
/** The maintenance operations, in the order `capabilities.maintenance`
 * lists them. */
export declare const MAINTENANCE_OPERATIONS: readonly string[];

// ————— entities: models, mapping, generated types —————

/** The options of a model read: `temporals`, the temporal seam whose
 * calendar an entity's `{ query }` defaults and invariants compile with
 * (`$instant` and `$wall` there are `JD0005` without it). */
export interface EntityModelOptions {
  temporals?: import('./temporals.js').StoreTemporals;
}
/** The options of a mapping: a model read's, and `namespace`, the store
 * namespace whose tables it names (`<namespace>__<name>`). */
export interface EntityMappingOptions extends EntityModelOptions {
  namespace?: string;
}
export declare function normalizeEntities(model: unknown, options?: EntityModelOptions): Map<string, unknown>;
export declare function explainMapping(model: unknown, options?: EntityMappingOptions): unknown;
/** One normalization shared by the entity engine and its physical mapping. */
export declare function compileEntityModel(model: unknown, options?: EntityMappingOptions): { entities: Map<string, unknown>; mapping: unknown };
/** The relation tables of normalized entities, keyed by entity name
 * then by relation member (MODEL-FORMAT §10.1) — what every entity set
 * exposes as `relations` and every scope carries for all its roots. */
export declare function relationTables(
  entities: Map<string, unknown>,
): Readonly<Record<string, RelationTable>>;

/**
 * Build the EMIT-FORMAT model document for a model's entities.
 * `compile` is `compileEmitModel` from `@jarenjs/emit`, injected so db
 * never depends on emit; render the result with `renderTypeScript`.
 */
export declare function entityEmitModel(model: unknown, options: {
  compile: (schema: unknown, options?: unknown) => unknown;
  source?: string;
  reserved?: string[];
  temporals?: import('./temporals.js').StoreTemporals;
}): unknown;

// ————— the unit of work —————

export declare function createTracker(context: unknown): unknown;
export declare function parseChangeset(bytes: Uint8Array): unknown[];
export declare function translateOperations(
  connection: unknown, shapes: Map<string, unknown>, operations: unknown[],
): unknown;
export declare function keyToken(parts: readonly unknown[]): string;
export declare function createCaptureEngine(options: unknown): unknown;
export declare const CHANGES_TABLE: string;
/** The change log's durable state table: the highest sequence the file ever allocated (LIVE-FORMAT §5). */
export declare const CHANGES_STATE_TABLE: string;
export declare const DEFAULT_RETENTION: number;
/** Deep-freeze a JSON value in place and return it (idempotent). */
export declare function deepFreeze<T>(value: T): T;
export declare const BATCH_PARAM_BUDGET: number;
export declare const BATCH_ROW_BOUND: number;

// ————— migrations —————

/** Where a migration runs: the driver, the file (`':memory:'` when
 * absent) and the busy timeout the run opens with. */
export interface MigrationTarget {
  driver: Driver;
  path?: string;
  /** `PRAGMA busy_timeout` for the run's connection, ms (default 5000). */
  busyTimeout?: number;
  /** The store namespace whose migration history the run reads and writes:
   * `<namespace>___jaren_migrations` and its identity table. Its steps run
   * over that namespace's tables (`<namespace>__<name>`), and its status
   * compares them alone. Absent, the default history tables. */
  namespace?: string;
  connection?: never;
}

/** A caller-owned connection, never closed or reopened by migration entry points. */
export interface BorrowedMigrationTarget {
  connection: unknown;
  /** The store namespace whose migration history the run reads and writes. */
  namespace?: string;
  driver?: never;
  path?: never;
  busyTimeout?: never;
}

/** One physical catalog object. Some dialects cannot supply declaration text. */
export interface SchemaObject {
  readonly type: 'table' | 'view' | 'index' | 'trigger';
  readonly name: string;
  readonly owner: string;
  readonly sql: string | null;
}

export interface SchemaInventory {
  readonly tables: readonly unknown[];
  readonly views: readonly string[];
  readonly objects: readonly SchemaObject[];
  /** Native PostgreSQL definitions and metadata; preservation inventory, not executable migration authority. */
  readonly catalog?: readonly NativeCatalogObject[];
}
export interface NativeCatalogObject {
  readonly type: string;
  readonly schema: string;
  readonly name: string;
  readonly owner: string;
  readonly sql: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** Complete reviewed SQLite objects in an explicitly owned scope.
 * Every object must carry SQL text; missing declaration text refuses at runtime. */
export interface SqlitePhysicalMigrationTarget {
  readonly dialect?: never;
  readonly schema?: never;
  readonly catalog?: never;
  readonly objects: readonly SchemaObject[];
  /** Defaults to the object owners; an absent named table records an intended drop. */
  readonly tables?: readonly string[];
}
/** A complete native namespace snapshot. SQL and metadata retain native meaning. */
export interface PostgresPhysicalMigrationTarget {
  readonly dialect: 'postgres';
  readonly schema: string;
  readonly catalog: readonly NativeCatalogObject[];
  readonly objects?: never;
  readonly tables?: never;
}
export type PhysicalMigrationTarget = SqlitePhysicalMigrationTarget | PostgresPhysicalMigrationTarget;
/** Stable disposition key; native keys include schema, kind, owner and name. */
export declare function physicalObjectKey(object: SchemaObject | NativeCatalogObject): string;

/** One progress event: the migration and collection a data step is
 * walking, and the running count of the rows it has transformed,
 * derived or asserted so far (one of the three counters per event). */
export interface MigrationProgress {
  readonly migration: string;
  readonly collection: string;
  readonly transformed?: number;
  readonly derived?: number;
  readonly asserted?: number;
}

/** One row of an introspection's loss report: what the physical shape
 * does not carry, by a stable code, once, sorted. */
export interface IntrospectReportRow {
  readonly code: string;
  /** The physical object it is about (`users`, `users.gx_age`). */
  readonly object: string;
  readonly detail: string;
  /** A trigger's or another object's source SQL, and the table it belongs to. */
  readonly sql?: string | null;
  readonly owner?: string;
  /** An `unmapped-object` SQLite trigger: the first construct the reader does not map (MODEL-FORMAT §13.6). */
  readonly reason?: string;
  /** A `trigger-rule` row: the entity and rule the trigger was read back as, the trigger's own
   * `RAISE` text (`null` for a revision bump) and its timing. */
  readonly entity?: string;
  readonly rule?: string;
  readonly message?: string | null;
  readonly timing?: 'before' | 'after';
}

/** Every code the loss report uses, with what it means. */
export declare const INTROSPECT_CODES: Readonly<Record<string, string>>;

/**
 * Database → model, read-only. Answers the `jaren-model` document this
 * database's shape says it is, beside a report of everything the shape
 * cannot carry. `strict` refuses instead of returning a partial model.
 */
export declare function introspectModel(connection: unknown, options?: {
  strict?: boolean;
  /** Narrow the read to a named set of tables. */
  tables?: readonly string[];
  /** The document pointer a text key column cannot record, per table. */
  keys?: Record<string, string>;
  /** Read application triggers, and a store-owned table's own rule programs, back as database rules: `sqliteTriggers` from `@jarenjs/db/trigger-rules`. */
  triggers?: { read(dialect: unknown, schema: unknown, joinTables: ReadonlySet<string>): unknown;
    programs?(connection: unknown, namespace: string | undefined): unknown };
  /** Read a declared temporal member's CHECK back as its declaration: `storeTemporals()` from `@jarenjs/db/temporals`. */
  temporals?: import('./temporals.js').StoreTemporals;
}): unknown;

/** The neutral IR one read produces: tables with their columns,
 * generated expressions, indexes and foreign keys, plus the views a
 * model cannot declare. Supply the namespace to inventory one store under
 * its logical names. */
export declare function readSchema(connection: unknown, options?: {
  tables?: readonly string[];
}, namespace?: string): SchemaInventory | Promise<SchemaInventory>;

export interface AssertionBounds {
  maxRows?: number | null;
  maxBytes?: number | null;
  /** Opt into a distinct fold with at most this many unique items. */
  maxDistinct?: number;
}

export interface AssertionPlan {
  migration: string;
  step: number;
  collection: string;
  strategy: 'provider' | 'perDocument' | 'fold' | 'materialize';
  shape: string | null;
  reason: string;
  bounds: AssertionBounds | null;
}

/** PostgreSQL migration writes require effective READ COMMITTED (JD0021);
 * the runner never changes the caller's isolation level. */
/** A migration's notice period: a whole number of milliseconds from 10 to
 * 60,000 (MODEL-FORMAT §5.4). */
export interface MigrationNotice {
  everyMs: number;
}

export interface MigrateOptions {
  baseline: unknown;
  model?: unknown;
  compileSchema?: (schema: unknown) => (doc: unknown) => unknown;
  dryRun?: boolean;
  batchSize?: number;
  shadow?: boolean;
  /** Complete owned target; also checked when there are no pending steps. */
  physicalTarget?: PhysicalMigrationTarget;
  /** Initialize the disposable shadow with the actual historical schema and rows. */
  shadowFixture?: (connection: unknown) => unknown;
  /** Where the shadow replay runs (default `':memory:'`). */
  shadowPath?: string;
  /** The host's declared index-expression functions, by name — the same
   * declarations `openStore` is given, resolved into the planned DDL. */
  expressions?: Record<string, ExpressionFunction>;
  /** The driver the shadow replay opens through (default the target's).
   * A file engine's shadow is another file. On PostgreSQL, without one, the
   * replay runs in a disposable namespace of the store's own schema, inside a
   * transaction rolled back when it ends; with one, in that driver's schema,
   * never the store's own. A chain with a physical link or a host step needs
   * one: native physical artifacts require an independent database with the
   * same schema name, roles and extensions. */
  shadowDriver?: Driver;
  /** Passed shadow replays this host remembers (`createShadowCache`): a run
   * whose replay would receive exactly what a remembered one received does
   * not replay the chain again, and its report says `shadowRemembered`.
   * Passing one states that each host's `version` names its code and that a
   * function passed again is the same function, for the cache's life. A
   * `shadowFixture`, a `shadowPath` other than `':memory:'`, an adopted
   * legacy boundary or a PostgreSQL run always replays; a cache serves one
   * kind of shadow driver. */
  shadowCache?: ShadowCache;
  /** Called once per batch a data step walks (transform, derive, or a
   * per-document assertion). */
  onProgress?: (progress: MigrationProgress) => void;
  /** Re-register declared deterministic functions on every connection
   * the migration opens (real, shadow, reference) — §10. */
  registerFunctions?: (connection: unknown) => unknown;
  /** The host's runtime record: the clock every applied migration is
   * stamped with and the deadline is read against; the platform's own
   * when absent. */
  runtime?: Partial<Runtime>;
  /** Cancels between migrations, steps and batches (`JD2080`); the
   * migration in flight rolls back whole. */
  signal?: AbortSignal;
  /** An epoch-millisecond deadline on `runtime`'s clock (`JD2075`). */
  deadline?: number;
  /** What a MATERIALIZING assertion may hold. A per-document predicate
   * and a supported ordered aggregate over independent rows are answered in
   * batches and are never bounded by this; anything else must hold the
   * collection at once and crosses these bounds before the excess is
   * held (`JD2007` rows, `JD2076` bytes). Defaults to
   * {@link ASSERTION_BOUNDS_DEFAULT}; `null` on either member removes
   * that bound, deliberately. */
  assertionBounds?: AssertionBounds;
  onAssertionPlan?: (plan: AssertionPlan) => void;
  /** The application code `host` steps name, by host name, each at the
   * version its steps name (`JD0025` otherwise) — every host step the run
   * executes: the pending ones, and on the shadow the whole chain. */
  hosts?: Readonly<Record<string, MigrationHost>>;
  /** Run every pending link in ONE immediate transaction — a savepoint per
   * link, the final checks once at the end — so the chain commits whole or
   * not at all; a cancellation rolls the whole chain back. A link that
   * rebuilds a table cannot be held (`JD0026`). */
  atomic?: boolean;
  /** Give notice (MODEL-FORMAT §5.4): raise the namespace's epoch before the
   * first link, wait `2 × everyMs`, migrate, then clear the run's time.
   * `everyMs` is at least every heeding store's. */
  notice?: MigrationNotice;
  /** Take the database's owner lease for the run (MODEL-FORMAT §5.1), as
   * `openStore(model, { owner })` takes it: the run refuses (`JD2061`) and
   * runs nothing while another owner holds it, an owner that asks while the
   * run holds it is refused, and the run releases it however it ends. On
   * SQLite each link extends it in its own transaction; on PostgreSQL it is
   * the schema's owner lock, held by the run's session. Only on a target
   * the run opens (`{ driver, path }`). `{ held: true, id }` joins a lease
   * the caller already holds instead ({@link MigrationOwnerHeld}). */
  owner?: MigrationOwner | MigrationOwnerHeld;
}

/** `migrate()`'s `owner`: who the run takes the owner lease as, and for how
 * long each extension holds it (milliseconds, 1,000 to 2^31 − 1; 30,000 by
 * default). */
export interface MigrationOwner {
  id: string;
  leaseMs?: number;
  /** As a store's ({@link StoreOwnerLease}): the database lease by default,
   * or with `'namespace'` the target namespace's own. */
  scope?: 'database' | 'namespace';
  held?: never;
  check?: never;
}

/** `migrate()`'s held `owner`: the run joins the lease its caller already
 * holds as `id`, taking and releasing nothing, as a held store does. On
 * SQLite it follows the lease store of `id` that holds the same file in this
 * thread: each link checks the lease in its own transaction, first and last,
 * and extends it there by that store's own lease and clock, so a link longer
 * than the lease keeps it. A link is refused `JD2061` — rolled back whole,
 * the links before it standing — for good once that store closed or another
 * id holds the lease, and retryable while no lease row is there. A run that
 * follows no such store and has no `check` is fenced by nothing and refused
 * `JD0013` before it opens anything; so is one on PostgreSQL without
 * `check`, whose lease stores hold a session lock no run can follow. */
export interface MigrationOwnerHeld {
  held: true;
  id: string;
  /** A held run takes no lease, so it sets no length (`JD0013`). */
  leaseMs?: never;
  /** A held run follows the lease of its id and names none (`JD0013`). */
  scope?: never;
  /** `'lease'`: read the lease before each link, as a held store with
   * `check: 'lease'` reads it — the lease row on SQLite (refused `JD2061`,
   * retryable, while it is absent or lapsed, and for good once another id
   * holds it), the schema's owner lock on PostgreSQL (retryable while no
   * session holds it, for good once another session took it). */
  check?: 'lease';
}

/** One host a `host` step runs: its version, and the code. `run` works
 * through `scope` alone, inside the step's savepoint; synchronous on a
 * synchronous connection, and possibly async on an asynchronous one. */
export interface MigrationHost {
  readonly version: string;
  run(scope: MigrationHostScope, ctx: MigrationHostContext): unknown;
}
/** What a host step reaches: the migration transaction's document
 * collections and a relational engine bound to it. Nothing outlives the
 * step (`JD0025`). */
export interface MigrationHostScope {
  collection(name: string): MigrationHostCollection;
  readonly relational: Omit<RelationalEngine, 'dispose'> | Omit<AsyncRelationalEngine, 'dispose'>;
}
/** A collection or document-carrying entity as the transaction holds it:
 * `all()` every document (an entity row whole), `update(fn)` replaces each
 * document `fn` answers for (`undefined` keeps it) and answers how many. */
export interface MigrationHostCollection {
  all(): unknown[] | Promise<unknown[]>;
  update(fn: (doc: any) => unknown): number | Promise<number>;
}
export interface MigrationHostContext {
  readonly migration: string;
  readonly step: number;
  readonly version: string;
  /** True on the shadow's replay, which runs every host step too. */
  readonly shadow: boolean;
}

/** The finite defaults a materializing assertion runs under when the
 * caller declares none: 100,000 rows and 64 MiB. */
export declare const ASSERTION_BOUNDS_DEFAULT: {
  readonly maxRows: number;
  readonly maxBytes: number;
};

/** How a host must run an assertion, and why. `perDocument` walks in
 * batches; `fold` accumulates query items in order; `materialize` needs every document at once and is bounded. */
export declare function classifyAssertion(query: unknown, options?: { expect?: string; maxDistinct?: number; calendar?: object }): {
  strategy: 'perDocument' | 'fold' | 'materialize';
  shape: string | null;
  reason: string;
};

/** The options a borrowed connection's run takes: every one of
 * {@link MigrateOptions} but `owner`, since the owner lease is the owned
 * form's (a borrowed connection's session is its caller's). A builder typed
 * with it passes to either overload. */
export type BorrowedMigrateOptions = Omit<MigrateOptions, 'owner'> & { owner?: never };

export declare function migrate(
  target: MigrationTarget, migrations: readonly unknown[], options: MigrateOptions,
): Promise<MigrationResult>;
/** Borrowed synchronous work stays synchronous when shadow replay is disabled;
 * async connections or hooks retain their promise boundary. */
export declare function migrate(
  target: BorrowedMigrationTarget, migrations: readonly unknown[], options: BorrowedMigrateOptions,
): MigrationResult | Promise<MigrationResult>;

/** Render a chain planned for one dialect for another (MIGRATION-FORMAT
 * §6.4): each link planned on `target` from the two models its identity
 * carries, its `jslt` and `host` steps carried as its transform, or
 * `transforms[id]` (`null`: the drafts go) in their place. A link whose
 * source settled a draft by a statement with no entry, or that cannot be
 * planned on `target`, is refused (`JD0021`) unless `supplied` holds its
 * twin, which must name the same `id`, `from`, `to` and `identity`.
 * `differs` names the source steps today's planner does not render, for
 * review: the twin does not hold them. */
export declare function renderMigrationChain(
  documents: readonly unknown[],
  options: { source: Dialect; target: Dialect; transforms?: Readonly<Record<string, MigrationTransform | null>>;
    supplied?: readonly unknown[]; expressions?: unknown; derived?: unknown },
): { documents: unknown[]; rendered: string[]; supplied: string[]; differs: { id: string; steps: number[] }[] };
/** Where two chains are not twins: per link, the first of `id`, `from`, `to`
 * and `identity` that differs, or `length` for a link one chain lacks. An
 * empty list proves each link connects the same two models on both. */
export declare function compareMigrationChains(
  a: readonly unknown[], b: readonly unknown[],
): { link: number; id: string | null; field: 'id' | 'from' | 'to' | 'identity' | 'length' }[];

export interface AppliedMigrationReport {
  applied: string[];
  skipped: string[];
  shape: string;
  /** The applied links recorded without running their steps: the database already
   * held each one's target model, which a writable open of it reaches ahead of the
   * link (MIGRATION-FORMAT §3). */
  held: string[];
  /** With a `shadowCache`: whether the shadow replay was skipped because the
   * cache remembered it passing with these very inputs. */
  shadowRemembered?: boolean;
}

/** Passed shadow replays a host keeps for `migrate({ shadowCache })`. */
export interface ShadowCache {
  /** Remembered replays, the bound, and lookups that found one or none. */
  stats(): { entries: number; max: number; hits: number; misses: number;
    /** Reference shapes remembered for model comparisons, and lookups that found one or none. */
    references: number; referenceHits: number; referenceMisses: number };
  /** Forget every remembered replay. */
  clear(): void;
}
/** A cache of passed shadow replays, at most `max` (default 256) kept; the
 * least recently used goes first. */
export declare function createShadowCache(options?: { max?: number }): ShadowCache;
export interface UpToDateMigrationReport {
  applied: [];
  skipped: string[];
  upToDate: true;
}
export interface DryRunMigrationReport {
  dryRun: true;
  pending: string[];
  statements: string[];
  /** Current rows by transform collection; null when its mapped relation does
   * not exist yet. These are not predictions after pending SQL runs. */
  counts: Record<string, number | null>;
  shadowValidated: boolean;
  /** With a `shadowCache`: whether the replay was remembered, not run. */
  shadowRemembered?: boolean;
}
export type MigrationResult = AppliedMigrationReport | UpToDateMigrationReport | DryRunMigrationReport;
/** Whether an assertion step is a per-document predicate (a FLWOR over
 * `$[*]` whose body reads only its binding), which the runner evaluates
 * per batch; anything else reads the collection whole. */
export declare function isPerDocumentAssertion(query: unknown): boolean;
/** The options of `planMigration` / `planModelMigration`. `dialect` is
 * required: the dialect renders the DDL (a `TypeError` without it). */
export interface PlanMigrationOptions {
  readonly dialect: Dialect;
  /** The plan's id; default `to-${shapeHash(to).slice(0, 8)}` (base 36). */
  readonly id?: string;
  /** The physical mapping of a derived index column — the driver that will
   * run the plan decides it; default `'virtual'`. */
  readonly derived?: 'virtual' | 'stored';
  /** Plan R-tree spatial indexes where the model asks for them; default `true`. */
  readonly rtree?: boolean;
  /** The functions an index expression names (a plan is DDL, so DDL over
   * a function the planner was not told about is refused). */
  readonly expressions?: Readonly<Record<string, unknown>>;
  /** What a narrowing's repair is, in place of the draft the planner would
   * write: steps (every draft's place, at the first), or a map of them by
   * collection or entity name — a `jslt`, a `host` or an `sql` step. A transform no
   * draft asks for is a `TypeError`. */
  readonly transform?: MigrationTransform;
}
/** A narrowing's repair step: a filled-in `jslt` transform, a `host` step, or
 * an `sql` statement in the plan's dialect. */
export type MigrationTransformStep =
  | { readonly kind: 'jslt'; readonly collection: string; readonly stylesheet: readonly unknown[]; readonly note?: string; readonly model?: unknown }
  | { readonly kind: 'host'; readonly run: string; readonly version: string; readonly note?: string; readonly model?: unknown }
  | { readonly kind: 'sql'; readonly sql: string; readonly params?: readonly unknown[]; readonly note?: string };
export type MigrationTransform = MigrationTransformStep | readonly MigrationTransformStep[]
  | Readonly<Record<string, MigrationTransformStep | readonly MigrationTransformStep[]>>;

/** One step of a planned migration: `ddl` and `sql` statements, and the
 * `jslt` document transform (a `draft` refuses to run until filled in);
 * `host` runs a registered host's code (`MigrateOptions.hosts`). */
export interface MigrationStep {
  readonly kind: string;
  readonly note?: string;
  readonly [member: string]: unknown;
}

/** Exact model endpoints after removing only model rename planning hints. */
export interface MigrationIdentity {
  readonly version: 1;
  readonly from: string;
  readonly to: string;
}
/** Historical 0.1 input. Database histories require explicit adoption;
 * newly pending 0.1 work refuses JD0028. Storeless document runs retain it. */
export interface LegacyMigrationDocument {
  readonly $migration: '0.1';
  readonly id: string;
  /** Compatibility fingerprint; not an exact model identity. */
  readonly from: string;
  readonly to: string;
  readonly note?: string;
  readonly steps: readonly MigrationStep[];
  readonly physical?: MigrationPhysicalHeader;
  readonly identity?: never;
}
/** Current planner output. Endpoint strings are canonical model JSON;
 * `from`/`to` retain their compatible shape fingerprints. */
export interface ExactMigrationDocument {
  readonly $migration: '0.2';
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly identity: MigrationIdentity;
  readonly note?: string;
  readonly steps: readonly MigrationStep[];
  readonly physical?: MigrationPhysicalHeader;
  /** What an upgrade planned in a store namespace was planned from, so a run
   * in a namespace renders it again from that namespace's catalog before its
   * first step (MIGRATION-FORMAT §6.2). Absent from every other link. */
  readonly upgrade?: MigrationUpgradeRecord;
}
/** The record of an upgrade `planColumnUpgrade` or `planProgramUpgrade`
 * planned with `{ namespace }`: the planner, the model as given (its identity
 * the document's at both endpoints) and the planner's own options but `id`,
 * `namespace` and `expressions`, which each run gives. */
export interface MigrationUpgradeRecord {
  readonly plan: 'columns' | 'programs';
  readonly model: unknown;
  readonly options: { readonly spelling?: number };
}
/** Structural input: legacy history/storeless documents or current exact work. */
export type MigrationDocument = LegacyMigrationDocument | ExactMigrationDocument;

/** What a plan changes. `widened` names the collections and entities
 * whose document schema changed by a widening alone (new optional
 * members, fewer required ones), so every stored document still
 * validates and no draft transform is planned for them; they are in
 * `schemaChanged` too, never in `drafts`. */
export interface MigrationPlanReport {
  renamed: { from: string; to: string }[];
  added: string[];
  removed: string[];
  schemaChanged: string[];
  drafts: string[];
  widened: string[];
  /** The names whose draft the `transform` option replaced. */
  transformed: string[];
  destructive: boolean;
}

export interface MigrationPlan {
  migration: ExactMigrationDocument;
  report: MigrationPlanReport;
}

/** Plan a migration between two model documents (MIGRATION-FORMAT §9):
 * the physical plans are diffed and rendered as DDL, a changed schema
 * gets a draft transform, renames are declared (`x-rename`), never
 * guessed. */
export declare function planMigration(from: unknown, to: unknown, options: PlanMigrationOptions): MigrationPlan;
/** The whole-model diff — collections AND entities (MIGRATION-FORMAT §9);
 * the same function as `planMigration`. */
export declare function planModelMigration(from: unknown, to: unknown, options: PlanMigrationOptions): MigrationPlan;
/** The options of `planColumnUpgrade`. */
export interface ColumnUpgradeOptions {
  /** The link's name in the history; `upgrade-<hash>` by default. */
  id?: string;
  /** The host's declared index-expression functions. */
  expressions?: Record<string, unknown>;
  /** The store namespace whose tables the plan reads, behind its prefix; the
   * link names the logical tables, records what it was planned from, and runs
   * in that namespace, rendered again from its catalog before its first step
   * (MIGRATION-FORMAT §6.2). The default namespace without it. */
  namespace?: string;
}
export interface ColumnUpgradePlan {
  /** A link from the model to itself; no step when the tables are current. */
  migration: ExactMigrationDocument;
  /** Each definition the link rebuilds or creates: `<table>.<column>`, `<table>.<constraint>` or `<table>.<index>`. */
  report: { upgraded: string[] };
}
/** Plan the link that rebuilds the generated columns, index expressions and
 * interval CHECKs a database's collection tables hold in an earlier
 * release's definition, and creates the index over the second key column a
 * join table an earlier release created lacks, read from the catalog
 * (MIGRATION-FORMAT §3).
 * A value on a synchronous connection, a promise on an asynchronous one. */
export declare function planColumnUpgrade(connection: unknown, model: unknown,
  options?: ColumnUpgradeOptions): ColumnUpgradePlan | Promise<ColumnUpgradePlan>;
/** The options of `planProgramUpgrade` (a closed set: `JD0013` names another). */
export interface ProgramUpgradeOptions {
  /** The link's name in the history; `programs-<spelling>-<hash>` by default,
   * suffixed `-2`, `-3`, … past the ids the history holds. */
  id?: string;
  /** The host's declared index-expression functions. */
  expressions?: Record<string, unknown>;
  /** The reviewed target of a link that replaces a physical layout's
   * program; computed (SQLite) or read in a rolled-back transaction
   * (PostgreSQL) when omitted. */
  physicalTarget?: unknown;
  /** The spelling to install, this release's by default; an earlier one
   * plans a link back, after which the release that planned it opens the
   * store. */
  spelling?: number;
  /** The programs to reinstall over a hand edit, by `<table>.<program>`:
   * each one the open refuses as missing or changed. A name that is no such
   * program refuses the plan (`JD0013`); a drift not named still refuses it
   * (`JD0002`). */
  repair?: string[];
  /** The store namespace whose programs the plan reads, as for
   * `ColumnUpgradeOptions.namespace`; refused (`JD0013`) beside
   * `physicalTarget` or `repair`, and for a model whose physical layout holds
   * a database rule. */
  namespace?: string;
}
export interface ProgramUpgradePlan {
  /** A link from the model to itself; no step when the programs are this
   * release's. A physical layout's carries its preservation plan. */
  migration: ExactMigrationDocument;
  /** `<table>.<program>`: each program the link replaces, each one the
   * model plans on a table that holds none of it — a planned migration
   * installs those (MIGRATION-FORMAT §9), not this link, unless `repair`
   * names one — and each drifted one `repair` names, which the link
   * reinstalls. */
  report: { upgraded: string[]; absent: string[]; repaired: string[] };
}
/** Plan the reviewed link that replaces the database rules' programs a
 * database holds as an earlier release planned them, read from the catalog
 * (MIGRATION-FORMAT §3); a program holding a text no release planned refuses
 * the plan (`JD0002`, naming each) unless `repair` names it.
 * A value on a synchronous connection, a promise on an asynchronous one. */
export declare function planProgramUpgrade(connection: unknown, model: unknown,
  options?: ProgramUpgradeOptions): ProgramUpgradePlan | Promise<ProgramUpgradePlan>;
export interface MigrationStatusReport {
  applied: string[];
  pending: string[];
  /** A one-line difference when the database drifted; null in sync. */
  drift: string | null;
  upToDate: boolean;
  /** The first applied zero-step receipt when its model endpoints are equal,
   * or null. Version 0.2 compares exact identities; historical 0.1 retains
   * the original short-fingerprint classification, not recovered exact models. */
  baseline: string | null;
}
export interface MigrationStatusOptions {
  model?: unknown;
  physicalTarget?: PhysicalMigrationTarget;
  /** Reference driver required by borrowed model-only comparison. */
  shadowDriver?: Driver;
  /** A host's `createShadowCache()`: the model's reference shape, once made
   * from the same model, held definitions and functions, is read from it
   * rather than built again in a throwaway database. */
  shadowCache?: ShadowCache;
  registerFunctions?: (connection: unknown) => unknown;
  /** The host's declared index-expression functions, which the model's
   * shape is planned with. */
  expressions?: Record<string, unknown>;
  signal?: AbortSignal;
  deadline?: number;
  runtime?: Partial<Runtime>;
}
/** Read and verify exact migration authority without creating metadata.
 * Unadopted legacy history or newly pending 0.1 work refuses JD0028.
 * `model` enables drift comparison once the chain is fully applied: every
 * physical layout and, on PostgreSQL, every table the store owns is read as
 * the open verifies it; a model whose index calls a function `expressions`
 * does not declare is refused JD0004, as its open refuses it.
 * A borrowed PostgreSQL transaction retains its own read view. */
export declare function migrationStatus(
  target: MigrationTarget,
  migrations: readonly unknown[],
  options?: MigrationStatusOptions,
): Promise<MigrationStatusReport>;
export declare function migrationStatus(
  target: BorrowedMigrationTarget,
  migrations: readonly unknown[],
  options?: MigrationStatusOptions,
): MigrationStatusReport | Promise<MigrationStatusReport>;
/** Raw database observation, not proof that a historical document ran.
 * Numeric fields are projected to SQL TEXT before decoding; NULL and invalid
 * payload strings remain visible for diagnosis. Adoption validates authority. */
export interface ObservedMigrationRow {
  readonly id: string | null;
  readonly applied_at: string | null;
  readonly from_hash: string | null;
  readonly to_hash: string | null;
  readonly checksum: string | null;
  readonly steps: string | null;
}
export interface ObservedMigrationIdentity {
  readonly present: boolean;
  readonly rows: readonly { readonly key: string | null; readonly value: string | null }[];
}
export type MigrationHistoryObservation = {
  readonly version: 1;
  readonly dialect: 'sqlite';
  readonly order: 'rowid';
  readonly history: { readonly present: boolean;
    readonly rows: readonly (ObservedMigrationRow & { readonly rowid: string | null })[] };
  readonly identity: ObservedMigrationIdentity;
} | {
  readonly version: 1;
  readonly dialect: 'postgres';
  readonly order: 'rid';
  readonly history: { readonly present: boolean;
    readonly rows: readonly (ObservedMigrationRow & { readonly rid: string | null })[] };
  readonly identity: ObservedMigrationIdentity;
};
export interface MigrationHistoryOptions {
  signal?: AbortSignal;
  deadline?: number;
  runtime?: Partial<Runtime>;
}
/** Observe full ordered history and raw side metadata without creating either
 * table. A borrowed PostgreSQL transaction retains its own read view. */
export declare function migrationHistory(target: MigrationTarget, options?: MigrationHistoryOptions): Promise<MigrationHistoryObservation>;
export declare function migrationHistory(target: BorrowedMigrationTarget, options?: MigrationHistoryOptions): MigrationHistoryObservation | Promise<MigrationHistoryObservation>;
export interface AdoptMigrationHistoryOptions extends MigrationHistoryOptions {
  observed: MigrationHistoryObservation;
  /** Explicit attestation of the current model, not recovery from old hashes. */
  model: unknown;
  physicalTarget?: PhysicalMigrationTarget;
  shadowDriver?: Driver;
  registerFunctions?: (connection: unknown) => unknown;
  /** Enables logical validation of stored documents; absent means no such claim. */
  compileSchema?: (schema: unknown) => (doc: unknown) => unknown;
  expressions?: Record<string, ExpressionFunction>;
  batchSize?: number;
}
export interface AdoptMigrationHistoryResult {
  /** Number of legacy receipts newly attested. No migration steps execute. */
  adopted: number;
  /** Number already covered by this exact complete attestation. */
  unchanged: number;
}
/** Attest exactly the complete nonempty applied 0.1 prefix against an observed
 * snapshot. Repeating it returns 0/N without rewriting history; stale state
 * refuses. PostgreSQL writes require effective READ COMMITTED (JD0021). */
export declare function adoptMigrationHistory(target: MigrationTarget, migrations: readonly unknown[],
  options: AdoptMigrationHistoryOptions): Promise<AdoptMigrationHistoryResult>;
export declare function adoptMigrationHistory(target: BorrowedMigrationTarget, migrations: readonly unknown[],
  options: AdoptMigrationHistoryOptions): AdoptMigrationHistoryResult | Promise<AdoptMigrationHistoryResult>;
/** Create a model's whole physical shape on a connection. */
export declare function createModelShape(connection: unknown, model: unknown): unknown;
/** The declared schema, preserving physical column order unless explicitly relaxed:
 * one store namespace's objects, the default one's unless `namespace` names another. */
export declare function schemaShapeOf(connection: unknown, options?: DeclaredSqlOptions, namespace?: string):
  Promise<Array<{ type: string; name: string; owner: string; sql: string }>>
  | Array<{ type: string; name: string; owner: string; sql: string }>;
/** Null when the database's shape equals a fresh build of the model, or a
 * one-line difference: each physical layout verified as its open verifies
 * it, then on SQLite the stored CREATE texts compared, on PostgreSQL every
 * table the store owns verified as the open verifies it (the driver is then
 * not used). `expressions` are the host's declared index-expression
 * functions, which the model's shape is planned with; without one the model
 * calls, it is refused JD0004. A `shadowCache` keeps the reference shape
 * it made from the same model, held definitions and functions. */
export declare function compareShapeToModel(
  driver: Driver | undefined, connection: unknown, model: unknown,
  registerFunctions?: (connection: unknown) => unknown,
  expressions?: Record<string, unknown>,
  shadowCache?: ShadowCache,
): Promise<string | null> | string | null;
export declare function shapeHash(model: unknown): string;
export declare function migrationChecksum(migration: unknown): string;
export declare const MIGRATION_VERSION: '0.2';
export declare const HISTORY_TABLE: string;

/** The counters a storeless run reports for one collection. */
export interface DocumentMigrationCounts {
  readonly read: number;
  readonly transformed: number;
  readonly asserted: number;
}

/** What a storeless run did, per collection: `materialized` held the
 * documents and ran the steps as a Store does; `streamed` carried each
 * batch through every step in one pass. */
export type DocumentMigrationStrategy = 'materialized' | 'streamed';

export interface DocumentMigrationReport {
  /** The migration ids this run applied, in order. */
  readonly applied: string[];
  /** Always empty: a storeless run has no history to skip against. */
  readonly skipped: string[];
  /** The last migration's target shape hash, or null for no migrations. */
  readonly shape: string | null;
  readonly counts: Record<string, DocumentMigrationCounts>;
  readonly strategy: Record<string, DocumentMigrationStrategy>;
}

export interface DocumentMigrationOptions {
  /** What a MATERIALIZING assertion may hold; the same bounds, and the
   * same refusals, a Store applies. Defaults to
   * {@link ASSERTION_BOUNDS_DEFAULT}. */
  assertionBounds?: AssertionBounds;
  onAssertionPlan?: (plan: AssertionPlan) => void;
  /** Documents per assertion batch and per progress event (default 500). */
  batchSize?: number;
  onProgress?: (progress: MigrationProgress) => void;
  /** The key members of a collection's documents, which a transform may
   * keep but never move; a Store reads these from its model. */
  keys?: Record<string, readonly string[]>;
  /** The JSLT compiler a `jslt` step is compiled with (the suite's own
   * when absent). */
  compileJslt?: (stylesheet: unknown) => (document: unknown) => unknown;
  /** The query compiler a `query` step is compiled with. */
  compileQuery?: (query: unknown) => unknown;
  runtime?: Partial<Runtime>;
  /** Cancels between steps and batches (`JD2080`). */
  signal?: AbortSignal;
  /** An epoch-millisecond deadline on `runtime`'s clock (`JD2075`). */
  deadline?: number;
}

/** Apply a migration's document steps to documents held in memory. The
 * source is rewindable, so the steps run exactly as a Store runs them —
 * every step over the whole collection, in step order — which is what
 * makes the answer, and the refusal, identical to the Store's. A step
 * that needs tables (`ddl`, `sql`, `rebuild`, `derive`, `table`) is refused
 * (`JD0023`) before the first document is read. */
export declare function migrateDocuments(
  collections: Record<string, readonly unknown[]>,
  migrations: readonly unknown[],
  options?: DocumentMigrationOptions,
): Promise<{ documents: Record<string, unknown[]>; report: DocumentMigrationReport }>;

/** Apply a migration's document steps to a source that can be walked
 * only once, writing each document out as it finishes: the input is
 * consumed exactly once and nothing beyond one batch is held. A
 * cross-document assertion, which needs every document at once, is
 * refused by name rather than silently buffering the collection. */
export declare function streamDocuments(
  sources: Record<string, Iterable<unknown> | AsyncIterable<unknown>>,
  migrations: readonly unknown[],
  options: DocumentMigrationOptions & {
    write: (collection: string, document: unknown) => unknown;
  },
): Promise<DocumentMigrationReport>;

/** The step kinds that act on documents, and so run on any host. */
export declare const DOCUMENT_STEP_KINDS: ReadonlySet<string>;
/** The step kinds that need a physical database and are refused without one. */
export declare const PHYSICAL_STEP_KINDS: ReadonlySet<string>;
/** Compile one document step into the operation every host runs. */
export declare function compileDocumentStep(
  step: unknown, index: number, context: {
    migrationId: string;
    compileJslt: (stylesheet: unknown) => (document: unknown) => unknown;
    compileQuery: (query: unknown) => unknown;
    keys?: readonly string[];
    assertionBounds?: { maxRows: number | null; maxBytes: number | null; maxDistinct?: number };
  },
): unknown;
/** Structural validation of one migration document (`JD0023`/`JD0021`). */
export declare function checkMigrationDocument(migration: unknown): void;
/** The refusal a failing step raises, spelled the one way every host spells it. */
export declare function stepFailure(
  migrationId: string, index: number, kind: string, reason: string, cause?: Error,
): DbCompileError;

// ————— the machinery exports —————
// The planner/emitter/residual/profile internals are public for tools
// and tests; their documents have their own formats, so their types
// are deliberately WIDE (unknown), never wrong.

export declare function planCollection(name: string, collection: unknown, dialect: Dialect): unknown;
export declare function compileIndexPath(expression: string, docPath: string): unknown;
/** Conservative declaration comparison policy. Index, trigger and constraint order is always preserved. */
export interface DeclaredSqlOptions {
  /** Preserve physical order by default; ignore only safe managed named-column order. */
  columnOrder?: 'preserve' | 'ignore';
}
export declare function normalizeDeclaredSql(sql: string): string;
export declare function comparableDeclaredSql(sql: string, options?: DeclaredSqlOptions): string;
/** The comparison kind a declared schema type implies — what a column
 * over that member holds, and how its expression must read it. */
export declare function columnKindFor(
  schemaType: string | undefined,
): 'text' | 'number' | 'boolean' | undefined;
export declare function schemaTypeAt(schema: unknown, segments: unknown): unknown;
export declare const KEY_COLUMN: string;
export declare const DOC_COLUMN: string;
export declare function planQuery(document: unknown, shape: unknown, options?: unknown): unknown;
export declare function assertDecidedKind(node: unknown): void;
/** The planner's reason vocabulary: every cause a plan can name for work
 * it left in the engine, under a stable identifier. Most entries are the
 * whole sentence; the four that quote the caller's own values carry the
 * stable opening they begin with. */
export declare const PLANNER_REASONS: Readonly<Record<string,
  { readonly text: string } | { readonly prefix: string }>>;
/** The vocabulary identifier of one reason sentence, or `null` when no
 * entry claims it. */
export declare function reasonId(reason: string): string | null;
export declare function entityShape(entity: unknown, entityMapping: unknown): unknown;
export declare function entityPathRef(node: unknown, slot: number, shape: unknown): unknown;
export declare function planEntityPredicate(node: unknown, slot: number, shape: unknown): unknown;
export declare function planEntityQuery(document: unknown, entities: unknown, mapping: unknown): unknown;
export declare function emitPlan(plan: unknown, dialect: Dialect, physical: unknown): unknown;
export declare function createEntityPredicateEmitters(dialect: Dialect, param: unknown, related?: unknown): unknown;
export declare function emitEntityPlan(plan: unknown, dialect: Dialect, physicalOf: unknown): unknown;
export declare function mergeEntityRow(entityMapping: unknown, row: unknown, docField?: string): unknown;
export declare function parseGraphRow(node: unknown, row: unknown, docField?: string, exactIntegers?: boolean): unknown;
export declare function selectPlan(collection: string): unknown;
export declare function conjoin(plan: unknown, predicate: unknown): unknown;
export declare function assertNoSqlText(plan: unknown): void;
/** Whether an order term reads its value from a mapped column rather
 * than the document. */
export declare function ordersByColumn(ref: unknown): boolean;
/** The effective order a set of declared terms executes under: the terms,
 * then the tie-breaker the emitter appends — the primary key when
 * `keyColumns` is given (keyset mode), one row identity per binding
 * otherwise. */
export declare function effectiveOrder(
  terms: unknown, options?: { bindings?: (string | null)[]; keyColumns?: readonly string[] },
): EffectiveOrderTerm[];
/** The effective order of one plan, in the same normalized form its
 * emitter renders; `null` for a statement that orders nothing. */
export declare function planOrder(plan: unknown): EffectiveOrderTerm[] | null;
export declare const PLAN_VERSION: number;
export declare function typeOfPath(shape: unknown, segments: unknown): unknown;
export declare function isNumericType(type: unknown): boolean;
export declare function compileSetResidual(document: unknown, limits?: unknown): unknown;
export declare function compileRowResidual(rowReturn: unknown, limits?: unknown): unknown;
export declare function compilePackedResidual(document: unknown, limits?: unknown): unknown;
/** The one cursor mechanism every engine builds on: a row source pulled
 * one row per `next()` and released exactly once, or a materialised
 * source that says so. */
export declare function createCursor<T = unknown>(spec: {
  streaming: 'row' | 'buffered';
  barrier?: CursorBarrier | null;
  signal?: AbortSignal;
  materialize?: () => unknown;
  open?: () => unknown;
  items?: (row: unknown) => T[];
}): QueryCursor<T>;
export declare function sequenceResult(items: unknown[]): unknown;
// ————— model-declared index expressions —————

/** The three node kinds, closed: `member`, `value`, `call`. */
export declare const EXPRESSION_KINDS: readonly string[];
/** How deep a declared expression may nest. */
export declare const EXPRESSION_DEPTH: number;
/** One host declaration for a function a model's index expression may
 * name. An engine that registers functions needs `apply`; one that
 * cannot needs the `sql` name of an IMMUTABLE function it already has. */
export interface ExpressionFunction {
  arity: number;
  /** Required, and never inferred: an index over a function that may
   * answer differently for one row is an index that lies. */
  deterministic: true;
  apply?: (...args: any[]) => unknown;
  sql?: string;
}
/** Resolve one expression against the host's declarations, refusing an
 * unknown, wrong-arity or non-deterministic function with `JD0004`. */
export declare function normalizeExpression(
  node: unknown, docPath: string, declarations: Record<string, ExpressionFunction>,
  depth?: number,
): unknown;
/** The identity two declarations of one expression share. */
export declare function canonicalExpression(node: unknown): string;
/** Every member path an expression reads, in order. */
export declare function expressionMembers(node: unknown, out?: string[]): string[];
/** Every function an expression calls, sorted. */
export declare function expressionFunctions(node: unknown, out?: Set<string>): string[];
/** The SQL an expression compiles to on one dialect. `context` carries
 * `docColumnSql`, `declarations`, `registered`, `docPath`, `segmentsOf` and,
 * optionally, `unpinnedOf(segments)`: the segments of a member the dialect
 * reads under its guard because the schema leaves a container of its path
 * open (a member is read unguarded when it is absent). */
export declare function expressionSql(
  node: unknown, dialect: Dialect, context: unknown,
): string;
/** A short, stable column stem for one expression. */
export declare function expressionStem(node: unknown): string;
/** The SQL name a declared function is registered under. */
export declare function registeredName(name: string): string;
/** Register every function a set of expressions calls, on one connection. */
export declare function registerExpressionFunctions(
  connection: unknown, names: readonly string[],
  declarations: Record<string, ExpressionFunction>,
): unknown;

export declare function deterministicFragment(fragment: unknown): unknown;
export declare function registerFragment(connection: unknown, registered: Set<string>, fragment: unknown): void;
export declare function createQueryEngine(context: unknown): unknown;
export declare function createQueryState(bound?: number): unknown;
export declare function createEntityQueryEngine(context: unknown): unknown;
export declare function createLoadEngine(context: unknown, entityName: string): unknown;
export declare const INCLUDE_DEPTH_DEFAULT: number;
export declare const INCLUDE_ROWS_DEFAULT: number;
export declare const INCLUDE_BYTES_DEFAULT: number;
export declare const PAGE_LIMIT_DEFAULT: number;
export declare function normalizeProfile(profile: unknown): unknown;
export declare const SAFE_PROFILE: unknown;
export declare function translateProfilePredicate(predicate: unknown, shape: unknown): unknown;
export declare function applyMandatoryPredicate(plan: unknown, predicate: unknown): unknown;
export declare function applyRowBound(plan: unknown, maxRows: number): unknown;
export declare function translatePatch(ops: readonly unknown[], doc: unknown, dialect: Dialect): unknown;
/** Plan an entity's table. `expressions` are the host's declared index
 * functions an entity index over an expression calls (MODEL-FORMAT §7A);
 * `temporalHooks`, the `hooks` of `storeTemporals()`, plan the key columns
 * and CHECK of a member declared a calendar kind (§9.3), `JD0017` without. */
export declare function planEntity(name: string, entityMapping: unknown, mapping: unknown, dialect: Dialect,
  options?: { deferCycles?: boolean; expressions?: Record<string, ExpressionFunction>;
    temporalHooks?: import('./temporals.js').StoreTemporals['hooks'] }): unknown;
export declare function planJoinTable(name: string, joinTable: unknown, mapping: unknown, dialect: Dialect): unknown;
export declare function entityCore(connection: unknown, entity: unknown, entityMapping: unknown, validate: unknown): unknown;
export declare function chain<T, R>(value: T | Promise<T>, next: (value: T) => R): R | Promise<R>;
export declare function toPromise<T>(value: T | Promise<T>): Promise<T>;
export declare function isThenable(value: unknown): boolean;
export declare function compareVersions(a: string, b: string): number;
export declare function openConnection(raw: unknown, options: unknown): unknown;
export declare function wrapStatement(statement: unknown): unknown;
export declare function lazyOpen(spec: unknown, reason: string, use: unknown, args?: unknown): unknown;
export declare function classifyLiveQuery(
  document: unknown, queryShape: unknown, keyed: boolean, eventTime?: unknown): unknown;
export declare function createLiveRegistry(
  bounds: { maxQueries: number; maxMaintained: number }): unknown;
export declare function diffRows(oldRows: readonly unknown[], newRows: readonly unknown[]):
  Array<{ op: string; path: string; value?: unknown }>;
export declare const LIVE_DEFAULTS: { maxQueries: number; maxMaintained: number; maxBytes: number };
export declare function createSortedWindow(
  terms: unknown[], limit: number | null): unknown;
export declare function compareCodepoint(a: string, b: string): number;
export declare function collectEntityRoots(
  document: unknown, entities: ReadonlyMap<string, unknown>): Set<string>;
/** The root expression an entity's rows are bound through (`$.<Name>[*]`) —
 * what an entity set exposes as `root` and what `collectEntityRoots` reads. */
export declare function entityRoot(name: string): string;

// ————— the derived-index and k-nearest machinery —————
// Constants carry their real shapes; the functions take and answer the
// planner's own records, which have no published type — WIDE, never
// wrong (the line at the top of this file).

export declare const DERIVE_KINDS: ReadonlySet<string>;
export declare const DERIVE_MAPPING: Readonly<Record<string, string | null>>;
export declare const PHYSICAL_KINDS: ReadonlySet<string>;
export declare const BBOX_COMPONENTS: readonly ['w', 's', 'e', 'n'];
export declare const BBOX_INDEX_ORDER: readonly ['w', 'e', 's', 'n'];
export declare const PRECISION_MIN: number;
export declare const PRECISION_MAX: number;
export declare const DIMS_MIN: number;
export declare const DIMS_MAX: number;
export declare function derivedMappingFor(kind: string, driverMapping: unknown): unknown;
export declare function deriveGeohash(value: unknown, precision: number): unknown;
export declare function deriveBboxEdge(value: unknown, component: 'w' | 's' | 'e' | 'n'): unknown;
export declare function deriveVector(member: unknown, dims: number): unknown;
export declare function storedMemberForm(member: unknown): unknown;
export declare function derivedValue(column: unknown, member: unknown): unknown;
export declare function memberAt(doc: unknown, segments: unknown): unknown;
export declare function registerDeriveFunctions(connection: unknown): unknown;
export declare function probeVector(value: unknown, dims: number): unknown;
export declare function columnScore(bytes: unknown, dims: number, probe: unknown): unknown;
export declare const KNN_MARGIN: number;
export declare const IDENTITY_CHUNK: number;
export declare function cutCandidates(rows: unknown[], m: number, margin: number): unknown;
export declare function identityBatches(identities: unknown[]): unknown;

// ————— the job queue (JOBS-FORMAT) —————

/** A job's state: `cancelled` is terminal like `done` and `dead` and
 * is set only by `cancel()` (JOBS-FORMAT §10). */
export type JobState = 'pending' | 'leased' | 'done' | 'failed' | 'dead' | 'cancelled';

export interface JobRecord {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly state: JobState;
  readonly runAt: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly leaseUntil: number | null;
  readonly leaseOwner: string | null;
  /** How many times this job has been claimed. It identifies the
   * ATTEMPT, which the owner cannot: one worker reuses one owner. */
  readonly leaseGeneration: number;
  readonly lastError: string | null;
  readonly result: unknown;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * The capability one claim mints: the right to settle THIS attempt of
 * this job, for as long as the lease is valid.
 *
 * It is a token rather than an owner, because an owner is reused by
 * every attempt one worker makes and so cannot say which attempt is
 * speaking. It is immutable: `renew` answers a NEW lease and retires
 * this one, so a reference kept across a renewal can never quietly
 * become valid again.
 *
 * Only `claim` and `renew` hand one out. `get` does not — a record
 * anyone can read must not carry the capability to settle it.
 */
export interface JobLease {
  readonly jobId: string;
  readonly token: string;
  readonly generation: number;
  readonly attempt: number;
  /** Diagnostics only: never a guard. */
  readonly owner: string | null;
  readonly expiresAt: number;
}

/** What `claim` answers: the record, and the lease to settle it with. */
export interface ClaimedJob extends JobRecord {
  readonly lease: JobLease;
}

export interface JobCounts {
  pending: number;
  leased: number;
  done: number;
  failed: number;
  dead: number;
  cancelled: number;
  /** Pending/failed totals per kind — how a handler-less kind REPORTS. */
  pendingKinds: Record<string, number>;
}

/** What became of one attempt. A LOST settlement is its own outcome:
 * counting it as a completion is what let a corpse report success over
 * work another attempt was still doing, and counting it as a failure
 * would burn a retry the job never spent. */
export interface JobOutcome {
  /** `cancelled`: the attempt was taken from this worker by `cancel()`
   * with its lease — neither a completion, a failure nor a loss. */
  readonly outcome: 'completed' | 'failed' | 'lost' | 'cancelled';
  /** Where the loss was noticed: settling the result, or settling the
   * failure that came before it. Absent on the other two outcomes. */
  readonly phase?: 'completion' | 'failure';
  readonly jobId: string;
  readonly kind: string;
  readonly attempt: number;
  readonly generation: number;
  /** The refusal code a lost settlement carries (`JD2065`/`JD2066`/
   * `JD2067`); `null` when the lease was lost some other way. */
  readonly code?: string | null;
  readonly reason?: string;
}

export interface JobWorker {
  start(): JobWorker;
  /** Stop claiming, signal in-flight handlers, and wait up to `graceMs`
   * (JOBS-FORMAT §6): the record says whether every loop drained. */
  stop(options?: { graceMs?: number }): Promise<{ drained: boolean; inFlight: number }>;
  stats(): { claims: number; completions: number; failures: number;
    polls: number; wakes: number; claimErrors: number; inFlight: number;
    /** Leases replaced while a handler was still running. */
    renewals: number;
    /** Attempts whose lease was lost mid-flight — never a completion,
     * never a failure. */
    lostSettlements: number;
    /** Attempts cancelled through `cancel()` while their handler ran. */
    cancellations: number;
    /** Schedule ticks run before a claim (`tick`), and the ones that failed. */
    ticks: number; tickErrors: number };
  /** The leases this worker holds right now: one per in-flight attempt,
   * each the newest that attempt has been given. */
  leases(): readonly JobLease[];
}

export interface JobWorkerOptions {
  /** Admit only when current durable effect policy returns true. */
  effectSafety?: (job: ClaimedJob, context: { lease(): JobLease; signal: AbortSignal }) => boolean | Promise<boolean>;
  /**
   * `checkpoints` is bound to THIS attempt and follows its current
   * lease, so a renewal does not strand it. `signal` aborts for either
   * reason a handler must wind up for: the worker is stopping, or the
   * job is no longer this attempt's to finish — in which case the
   * signal's `reason` is the coded refusal that says which.
   */
  handlers: Record<string, (payload: unknown, context: {
    job: ClaimedJob;
    lease(): JobLease;
    /** Pause as cancelled, permitting explicit requeue for reconciliation. */
    pause(): Promise<boolean>;
    checkpoints: { load(runId: string): unknown;
      save(runId: string, nodeId: string, value: unknown): unknown;
      complete(runId: string, result: unknown): unknown };
    signal: AbortSignal }) => unknown>;
  /** A positive integer; the loops claiming concurrently. */
  concurrency?: number;
  /** How long an idle loop sleeps; also how soon a settlement the store's
   * gate refused as contended (`JD0012`) is tried again — at most a third
   * of `leaseMs` (JOBS-FORMAT §6). */
  pollInterval?: number;
  leaseMs?: number;
  owner?: string;
  /** Renew each attempt's lease while its handler runs (the default).
   * `false` for a handler that must not outlive its lease. */
  renew?: boolean;
  /** Called once per settled attempt, including the lost ones. An
   * observer that throws never affects the loop. */
  onOutcome?: (event: JobOutcome) => void;
  backoffBase?: number;
  backoffCap?: number;
  /** How long `stop()` waits for in-flight handlers by default. */
  stopGraceMs?: number;
  /** Fire the due recurring schedules before each claim (JOBS-FORMAT §6,
   * §11): `true`, or the tick's own `{ limit }`. Needs `jobs.schedules`
   * (`JD0016` otherwise). */
  tick?: boolean | { limit?: number };
}

export interface JobsApi {
  enqueue(kind: string, payload?: unknown,
    options?: { id?: string; runAt?: number; maxAttempts?: number }): Promise<string>;
  /** One job by id. `{ lock: true }` reads it row-locked until the
   * transaction ends (PostgreSQL's `FOR UPDATE`, as `assertLease` takes):
   * inside `tx.jobs`, no other store's claim can lease the job between
   * the read and the commit. SQLite's writer already keeps a claim out,
   * so there it is the plain read. */
  get(id: string, options?: { lock?: boolean }): Promise<JobRecord | undefined>;
  /** The jobs of each state and the pending or failed ones of each kind:
   * the whole store's, or with `kinds` only those of the kinds named
   * (exact names, a non-empty array), as a host sharing a store counts
   * its own queue. */
  counts(options?: { kinds?: string[] }): Promise<JobCounts>;
  /** The low-level guarded claim the worker itself uses (§3). It mints
   * the fence: a fresh token and the next generation. */
  claim(options: { kinds: string[]; owner: string; leaseMs?: number }):
    Promise<ClaimedJob | undefined>;
  /**
   * Replace a lease with a later one (§3). A handler that runs longer
   * than its lease renews rather than hoping; the lease it is given
   * back supersedes the one it passed in, which then settles nothing.
   *
   * Refuses `JD2065` (the job is not leased — unknown, or already
   * settled), `JD2066` (the lease was superseded) or `JD2067` (it
   * expired), never a silent `false`.
   */
  renew(lease: JobLease, options?: { leaseMs?: number }): Promise<JobLease>;
  /** Check the existing token/expiry fence without writing. */
  assertLease(lease: JobLease): Promise<boolean>;
  /** Settle the attempt this lease holds. `true`, or one of the three
   * coded refusals above — a caller that cannot tell "already done"
   * from "you are stale" guesses, and guesses wrong. */
  complete(lease: JobLease, result?: unknown): Promise<boolean>;
  fail(lease: JobLease, error: unknown): Promise<boolean>;
  /** The per-attempt flow checkpoint store binding (§7). Rows are
   * stamped with the attempt's generation: `load` reads what was
   * written up to it, and a settlement prunes no further, so a stale
   * attempt cannot erase a live one's work. */
  checkpointsFor(job: ClaimedJob): {
    inspect(runId: string, nodeId: string): unknown;
    load(runId: string): unknown;
    save(runId: string, nodeId: string, value: unknown): unknown;
    complete(runId: string, result: unknown): unknown;
  };
  createWorker(options: JobWorkerOptions): JobWorker;
}

export interface JobPageOptions {
  /** A closed state; every job when absent. */
  state?: JobState;
  kind?: string;
  /** The id to continue past (keyset by id). */
  after?: string;
  /** At most this many items (default 100). */
  limit?: number;
  /** Row-boundary cancellation, as every cursor (`JD2072` / `JD2075`). */
  signal?: AbortSignal;
  deadline?: number;
  /** A turn for the event loop between pulls, as every root cursor's. */
  yieldEvery?: YieldEvery;
}

/**
 * Job administration (JOBS-FORMAT §10) — root-only mechanism, never a
 * schedule: WHEN to sweep or cancel is the host's call.
 */
export interface JobsAdminApi {
  /** Discard an inactive run's checkpoints and restart its attempts, atomically.
   * Requires its observed generation; refuses done jobs and live leases.
   * External effects are not undone. */
  reset(id: string, options: { expectedGeneration: number; signal?: AbortSignal; deadline?: number }):
    Promise<{ reset: true; discarded: number; generation: number }>;
  /** A keyset cursor over the queue by id, admitted per pull under the
   * store gate; each item is the record `get` answers. */
  page(options?: JobPageOptions): QueryCursor<JobRecord>;
  /** Cancel a queued job by its identity, or a claimed one through its
   * CURRENT lease (the fence's rule): the row settles as `cancelled`,
   * a local attempt's handler signal aborts, and the call resolves once
   * that attempt wound up. `true` when this call cancelled it, `false`
   * when it already was; `JD2065`/`JD2066`/`JD2067`/`JD2068` as a
   * settling call refuses. */
  cancel(id: string, options?: { lease?: JobLease; signal?: AbortSignal; deadline?: number }): Promise<boolean>;
  /** Return a failed, dead, cancelled or lease-expired job to the queue
   * with its attempt history intact; `false` when it already was
   * pending; a live lease refuses `JD2068`, unknown or done `JD2065`. */
  requeue(id: string, options?: { signal?: AbortSignal; deadline?: number }): Promise<boolean>;
  /** Delete settled jobs (done, dead, cancelled) last changed before
   * `settledBefore`, of the `kinds` named when given (exact names, a
   * non-empty array; every kind otherwise), oldest first, at most
   * `limit`, with their checkpoints; a second identical sweep answers
   * `{ removed: 0 }`. */
  sweep(options: { settledBefore: number; kinds?: string[]; limit?: number; signal?: AbortSignal; deadline?: number }):
    Promise<{ removed: number }>;
}

/** What `jobs.schedule()` reads (JOBS-FORMAT §11). */
export interface JobScheduleDefinition {
  /** The schedule's identity; each fired job's id is `${id}@${recurrenceId}`. */
  id: string;
  /** The handler name every fired job carries. */
  kind: string;
  /** JSON; every fired job carries it. */
  payload?: unknown;
  /** A compiled recurrence (`compileRecurrence`) or a series (`defineSeries`)
   * from `@jarenjs/core/calendar`, or either one's JSON, of any frequency
   * the calendar enumerates (SECONDLY through YEARLY). A rule the calendar
   * refuses refuses with its code, at schedule time. */
  series: unknown;
  /** The zone a date or floating series is bound in. Without one such a
   * schedule is `unresolved` and never fires: no zone is assumed. A utc or
   * zoned series takes none. */
  zone?: string | null;
  /** Where the zone came from (`'location'`, `'tenant'`, `'explicit'`, …). */
  zoneSource?: string;
  /** How a gap or fold resolves: a date or floating series' binding policy;
   * for a utc or zoned series it must be the rule's own. Default: the rule's. */
  policy?: 'rfc5545' | 'later' | 'reject';
  /** Occurrences a later one superseded before a tick saw them:
   * fire none, the latest one, or the latest n. */
  missed: 'skip' | 'once' | { catchUp: number };
  /** The calendar's expansion limits for each search; a search a limit stops
   * leaves the schedule `stalled`. */
  limits?: { maxOccurrences?: number; maxWork?: number; maxProviderCalls?: number; maxHorizonDays?: number } | null;
  /** How late a due occurrence may fire, in whole milliseconds: one due
   * longer before the tick is skipped under every `missed` policy. */
  latenessMs?: number | null;
}

/** A stored schedule, as `schedule()` and `schedules()` answer it. */
export interface JobScheduleRecord {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly series: unknown;
  readonly zone: string | null;
  readonly zoneSource: string | null;
  readonly policy: 'rfc5545' | 'later' | 'reject';
  readonly missed: 'skip' | 'once' | { catchUp: number };
  readonly limits: Record<string, number> | null;
  readonly latenessMs: number | null;
  /** `active` waits for `nextRunAt`; `unresolved` has no zone; `stalled` was
   * stopped by a limit or its data (see `stall`); `ended` has no occurrence left. */
  readonly state: 'active' | 'unresolved' | 'stalled' | 'ended';
  readonly nextRunAt: number | null;
  readonly nextRecurrenceId: string | null;
  readonly lastRunAt: number | null;
  readonly lastRecurrenceId: string | null;
  /** The zone provider's revision the instants were computed under. */
  readonly providerRevision: string | null;
  /** The occurrences fired and skipped; `uncounted`, absent until it happens, is how
   * many ticks passed a backlog longer than one search reads without counting
   * the occurrences before the span they read from the tick backwards (a series
   * whose occurrences that count does not reach: JOBS-FORMAT §11). */
  readonly counts: { readonly fired: number; readonly skipped: number; readonly uncounted?: number };
  readonly stall: null
    | { readonly limit: string; readonly counts: { readonly emitted: number; readonly work: number; readonly providerCalls: number } }
    | { readonly code: string; readonly message: string; readonly recurrenceId?: string };
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * Recurring schedules over the queue (JOBS-FORMAT §11) — root-only.
 * `schedule()` and `tick()` need `jobs: { schedules: jobSchedules() }` from
 * `@jarenjs/db/schedules` (`JD0016` otherwise).
 */
export interface JobSchedulesApi {
  /** Validate, compute and store a schedule; an existing id is replaced and keeps its history. */
  schedule(definition: JobScheduleDefinition): Promise<JobScheduleRecord>;
  /** Remove a schedule; the jobs it fired stay. `false` when there was none. */
  unschedule(id: string): Promise<boolean>;
  /** Every schedule, by id. */
  schedules(): Promise<readonly JobScheduleRecord[]>;
  /** Fire the due schedules, earliest first, at most `limit` (default 100) in one transaction. */
  tick(options?: { limit?: number }): Promise<{ readonly fired: readonly string[]; readonly skipped: number;
    readonly advanced: number; readonly more: boolean }>;
}

export interface JobsOptions {
  maxAttempts?: number;
  leaseMs?: number;
  pollInterval?: number;
  backoffBase?: number;
  backoffCap?: number;
  stopGraceMs?: number;
  /** Injectable clock and randomness — every test injects both. */
  now?: () => number;
  random?: () => number;
  /** Recurring schedules: what `jobSchedules()` from `@jarenjs/db/schedules` answers. */
  schedules?: import('./schedules.js').JobSchedules;
}

export declare function createDagJobRunner(store: Store, options: {
  effectSafety?: JobWorkerOptions['effectSafety'];
  compileDag: Function;
  documents: Record<string, unknown>;
  tasks?: Record<string, Function | { run: Function; version?: string; taskVersions?: Record<string, string> }>;
  /** The host's own task resources (a plain object). Every task receives
   * them as its third argument, frozen and merged with the attempt's
   * `jobId`, `assertLease(tx)` and `signal` — `assertLease` checks the
   * attempt's current lease inside the transaction that writes (`JD2066`
   * superseded, `JD2067` expired, `JD0014` for a value with no `jobs`); a
   * member with one of those three names is `JD0013`. Never input, never
   * checkpoint identity. */
  resources?: Record<string | symbol, unknown>;
  /** An operator registry (`createJsltRegistry().use(pack)` from
   * `@jarenjs/json/jslt`), handed to `compileDag` with every document so
   * its queries, stylesheets, task `with` and edge `select` compile with
   * the registry's operators and `$call` functions. */
  operators?: { toOptions: () => { extensions?: Record<string, unknown>; functions?: Record<string, unknown> } } | null;
  /** A type-test compiler (`createTypeTestCompiler()` from
   * `@jarenjs/validate/query`), handed to `compileDag` the same way, so
   * the schema operators (`$valid`) and stylesheet schema matches compile. */
  compileTypeTest?: ((schemaJson: unknown, docPath: string) => (value: unknown) => boolean) | null;
  concurrency?: number;
  pollInterval?: number;
  leaseMs?: number;
  owner?: string;
  renew?: boolean;
  onOutcome?: (event: JobOutcome) => void;
  backoffBase?: number;
  backoffCap?: number;
  stopGraceMs?: number;
}): JobWorker;

/** The checkpoint row a run's identity lives in — the workflow revision
 * and a hash of the input a resume must agree with (`JD2069` when it
 * does not). Pruned with the run it belongs to. */
export declare const RUN_IDENTITY_NODE: string;

export declare function createJobEngine(options: {
  connection: unknown; now?: () => number; random?: () => number;
  defaults?: JobsOptions; runtime?: Partial<Runtime> }): unknown;
export declare const JOBS_TABLE: string;
export declare const JOB_CHECKPOINTS_TABLE: string;
export declare const JOB_SCHEDULES_TABLE: string;
export declare const JOB_DEFAULTS: Readonly<{
  maxAttempts: number; leaseMs: number; pollInterval: number;
  backoffBase: number; backoffCap: number; stopGraceMs: number }>;
/** A total diagnostic string for any value, including ones that fight back. */
export declare function describeValue(value: unknown): string;
/** A job result as the queue stores it: JSON text, or the reason it could not be. */
export declare function serializeResult(value: unknown): unknown;

/** Transport-neutral, net logical operations in a single transaction. */
export interface ReplicationOperation {
  table: string;
  key: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}
export type ReplicationFrontier = Record<string, number>;
export interface ReplicationEnvelope {
  $replication: '0.1'; replica: string; seq: number; model: string;
  frontier: ReplicationFrontier; operations: ReplicationOperation[];
}
export interface ReplicationConflict {
  envelope: string; table: string; key: string;
  base: Record<string, unknown> | null;
  local: { value: Record<string, unknown> | null; frontier: ReplicationFrontier };
  remote: { value: Record<string, unknown> | null; replica: string; seq: number; frontier: ReplicationFrontier };
  resolver: string | null;
  resolution: { action: 'local' | 'remote' | 'merged'; value: Record<string, unknown> | null } | null;
}
export interface ReplicationOptions {
  /** Host-issued writer lineage. SQLite session/journal and PostgreSQL managed
   * journal hosts share this protocol; native replication requires bounded cursors. */
  replica: string; retention?: number; maxOperations?: number; maxBytes?: number;
  resolver?: { id: string; resolve(conflict: Readonly<ReplicationConflict>):
    { action: 'local' | 'remote' } | { action: 'merged'; value: Record<string, unknown> | null } };
}
export interface ReplicationRequest { signal?: AbortSignal; deadline?: number }
export interface Replication {
  snapshot(request?: ReplicationRequest & { maxBytes?: number }): Promise<ReplicationSnapshot>;
  reset(snapshot: ReplicationSnapshot, request?: ReplicationRequest): Promise<{ status: 'reset'; frontier: ReplicationFrontier }>;
  frontier(): Promise<ReplicationFrontier>;
  apply(envelope: ReplicationEnvelope, request?: ReplicationRequest): Promise<{
    status: 'applied' | 'duplicate' | 'conflict'; frontier: ReplicationFrontier; conflicts: ReplicationConflict[];
  }>;
  page(request?: ReplicationRequest & { after?: number; limit?: number; maxBytes?: number }): Promise<{
    items: ReplicationEnvelope[]; earliestAvailable: number | null; highWatermark: number;
    next?: number; bytes?: number; hasMore: boolean; resetRequired: boolean;
  }>;
  conflicts(request?: ReplicationRequest & { limit?: number; maxBytes?: number }): Promise<ReplicationConflict[]>;
}
export declare const REPLICATION_VERSION: '0.1';
export declare const REPLICATION_DEFAULTS: Readonly<{ retention: number; maxOperations: number; maxBytes: number }>;
export declare function normalizeFrontier(value: unknown): ReplicationFrontier;
export declare function replicationIdentity(replica: string, seq: number): string;
export declare function normalizeReplication(document: unknown): ReplicationEnvelope;
export declare function encodeReplication(document: unknown): string;
export interface ReplicationSnapshot {
  $replicationSnapshot: '0.1'; model: string; frontier: ReplicationFrontier;
  rows: { table: string; key: string; value: Record<string, unknown> | null; frontier: ReplicationFrontier }[];
  receipts: ReplicationEnvelope[];
}
export declare function normalizeReplicationSnapshot(document: unknown): ReplicationSnapshot;

/** Trusted prepared SQL; statements belong to one transaction scope. */
export interface TrustedSql {
  prepare(sql: string, options: { access: 'read' | 'write'; affects?: readonly string[] }): {
    run(params?: readonly unknown[]): unknown;
    get(params?: readonly unknown[]): Record<string, any> | undefined | Promise<Record<string, any> | undefined>;
    all(params?: readonly unknown[]): Record<string, any>[] | Promise<Record<string, any>[]>;
    close(): void;
  };
}
export interface TrustedSyncSql {
  prepare(sql: string, options: { access: 'read' | 'write'; affects?: readonly string[] }): {
    run(params?: readonly unknown[]): unknown;
    get(params?: readonly unknown[]): Record<string, any> | undefined;
    all(params?: readonly unknown[]): Record<string, any>[];
    close(): void;
  };
}
/** What an installed rule program does, as the PostgreSQL catalog reports it:
 * the trigger's timing, events, level, `UPDATE OF` columns, `WHEN` presence,
 * enablement and deferral, and its function — verified field by field at open.
 * A row program judges each row; the one statement program refuses `TRUNCATE`
 * of a table whose deletes a rule judges. Every function's `config` fixes its
 * search path (`search_path=pg_catalog, pg_temp`). */
export interface InvariantProgram {
  timing: 'BEFORE' | 'AFTER';
  events: ('INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE')[];
  level: 'ROW' | 'STATEMENT';
  columns: string[];
  condition: boolean;
  enabled: string;
  deferrable: boolean;
  deferred: boolean;
  function: {
    schema: string; name: string; language: 'plpgsql'; returns: 'trigger'; arguments: string;
    securityDefiner: boolean; config: string[] | null; source: string;
  };
}
/** One statement of a planned database rule (MODEL-FORMAT §13), in install
 * order: SQLite plans a trigger per table and operation; PostgreSQL a trigger
 * function, then the trigger that calls it, carrying its `program`. */
export type PlannedInvariant =
  | { type: 'function'; name: string; owner: string; rule: string; sql: string }
  | { type: 'trigger'; name: string; owner: string; rule: string; sql: string; program?: InvariantProgram };
export declare function planInvariants(model: unknown, options: { dialect: Dialect; expressions?: Record<string, ExpressionFunction>; temporals?: import('./temporals.js').StoreTemporals }): PlannedInvariant[];
/** A reviewed preservation document. The supplied steps retain their types;
 * untyped saved steps remain unknown until the caller validates them. */
export interface MigrationPhysicalHeader {
    readonly source: readonly (SchemaObject | NativeCatalogObject)[];
    readonly dialect?: 'postgres';
    readonly schema?: string;
    readonly dispositions: Readonly<Record<string, 'preserve' | 'replace' | 'drop'>>;
    readonly assertions: readonly { readonly sql: string; readonly params?: readonly unknown[]; readonly expected: readonly unknown[] }[];
    readonly target?: PhysicalMigrationTarget;
    /** The tables a scoped plan inventories, and their programs. */
    readonly scope?: { readonly tables: readonly string[] };
}
export type LegacyPhysicalMigrationDocument<Steps extends readonly unknown[] = readonly unknown[]> =
  Omit<LegacyMigrationDocument, 'steps'> & { readonly steps: Steps; readonly physical: MigrationPhysicalHeader };
/** Current reviewed physical plan; supplied step types remain intact. */
export type PhysicalMigrationDocument<Steps extends readonly unknown[] = readonly unknown[]> =
  Omit<ExactMigrationDocument, 'steps'> & { readonly steps: Steps; readonly physical: MigrationPhysicalHeader };
/** Planning retains a synchronous connection's value boundary. */
export declare function planPhysicalMigration<const Steps extends readonly unknown[]>(connection: unknown, fromModel: unknown, toModel: unknown,
  options: { id: string; steps: Steps; dispositions: Readonly<Record<string, 'preserve' | 'replace' | 'drop'>>;
    assertions?: readonly { sql: string; params?: readonly unknown[]; expected: readonly unknown[] }[];
    physicalTarget?: PhysicalMigrationTarget;
    /** Inventory these owned tables and their programs alone (`JD0027`
     * when malformed or not owned); SQLite. */
    scope?: { readonly tables: readonly string[] };
    /** Inventory a store namespace's objects (SQLite, or PostgreSQL's native
     * catalog) under their logical names, so the document names no namespace;
     * a plan of no steps runs in that namespace (`JD0021` for an object it
     * cannot read so). */
    namespace?: string }): PhysicalMigrationDocument<Steps> | Promise<PhysicalMigrationDocument<Steps>>;

/** A SQLite file a namespace move reads or writes: a driver and a path. */
export interface NamespaceFile {
  driver: Driver;
  path: string;
  /** `PRAGMA busy_timeout` for the connection the call opens, ms (default 5000). */
  busyTimeout?: number;
}
/** What `moveIntoNamespace` reads (MIGRATION-FORMAT §6.3). */
export interface MoveIntoNamespaceOptions extends Pick<MigrateOptions,
  'shadow' | 'shadowDriver' | 'physicalTarget' | 'expressions' | 'registerFunctions' | 'compileSchema' | 'runtime'> {
  /** The namespace the source moves into; it holds no object in the target. */
  namespace: string;
  /** The zero-step baseline document the namespace's history starts with:
   * `planModelMigration(model, model)` or a zero-step physical receipt. */
  migration: unknown;
  /** The model the source holds. */
  baseline: unknown;
  /** The model the namespace's status is read against (default `baseline`). */
  model?: unknown;
  /** Where the kept backup of the source goes (default
   * `<source>.before-move-<epoch ms>.db`); it must not exist. */
  backupPath?: string;
}
/** A move's report: what was copied, renamed, carried and recorded. */
export interface NamespaceMoveReport {
  readonly namespace: string;
  readonly source: string;
  readonly target: string;
  /** The kept copy of the source, as it was copied; `null` on PostgreSQL,
   * where the source is never written and the copy is one transaction. */
  readonly backupPath: string | null;
  /** The baseline document's id, and what the run recorded. */
  readonly baseline: string;
  readonly applied: readonly string[];
  /** Each table of the source (the dropped engine tables aside): its name
   * there, its name in the target, and the rows each holds. */
  readonly tables: readonly { readonly name: string; readonly table: string; readonly sourceRows: number; readonly targetRows: number | null }[];
  /** Each object renamed: a table or virtual table by SQLite's rename, an
   * index, trigger or view created again under its new name. */
  readonly renamed: readonly { readonly type: 'table' | 'virtual table' | 'index' | 'trigger' | 'view' | 'sequence' | 'constraint' | 'function'; readonly from: string; readonly to: string }[];
  readonly engine: {
    /** The engine tables carried, by their names in the namespace. */
    readonly carried: readonly string[];
    /** The engine tables dropped: the history, its identity, the owner lease. */
    readonly dropped: readonly string[];
    /** The namespace's history tables the baseline was recorded in. */
    readonly recorded: readonly string[];
  };
}
/** Move a standalone SQLite file into one namespace of a shared file,
 * never writing the source: a kept backup, SQLite's own renames on a
 * working copy, one verified transaction on the target, and the zero-step
 * baseline recorded (MIGRATION-FORMAT §6.3). A refusal leaves the target
 * as it was: `JD0021` before the copy, `JD0023` when the copy does not
 * verify, `JD0020` when the source is not at its baseline. */
export declare function moveIntoNamespace(source: NamespaceFile, target: NamespaceFile,
  options: MoveIntoNamespaceOptions): Promise<NamespaceMoveReport>;
/** Move the store in one PostgreSQL schema (the source driver's) into a
 * namespace of another schema of the same database (the target driver's),
 * never writing the source: its owner lock held, one REPEATABLE READ
 * transaction that creates every object behind the prefix, copies the
 * rows and compares the namespace's catalog with the source's before it
 * commits, then the baseline recorded (MIGRATION-FORMAT §6.3). No backup:
 * `backupPath` is refused. */
export declare function moveIntoNamespace(source: { readonly driver: Driver }, target: { readonly driver: Driver },
  options: Omit<MoveIntoNamespaceOptions, 'backupPath'>): Promise<NamespaceMoveReport>;
/** One side of a transfer: a SQLite file by `{ driver, path }`, or a
 * PostgreSQL store's schema by `{ driver }` (the driver names the schema). */
export interface TransferSide {
  driver: Driver;
  path?: string;
  /** `PRAGMA busy_timeout` for a SQLite file's connection, ms (default 5000). */
  busyTimeout?: number;
}
/** The namespace a transfer copies: one namespace, the same on both sides, or `{ from, to }`, the
 * source read under `from` and the target written under `to`, each `null` for the default namespace. */
export type TransferNamespace = string | { readonly from: string | null; readonly to: string | null };
/** What `transferStore` reads to copy one store namespace (MIGRATION-FORMAT §6.5). */
export interface TransferStoreOptions extends Pick<MigrateOptions, 'expressions' | 'registerFunctions'> {
  /** The model both stores are at: the head of each side's history. */
  model: unknown;
  /** The store namespace copied (the default namespace when absent), or `{ from, to }`. */
  namespace?: TransferNamespace;
  /** Rows read per window (default 1000). */
  batchSize?: number;
  /** The list form's; refused beside `model`. */
  stores?: never;
}
/** One store of a list transfer: the namespace it stands in and the model it is at there. */
export interface TransferStoreEntry extends Pick<MigrateOptions, 'expressions' | 'registerFunctions'> {
  /** The model both stores are at in this namespace: the head of each side's history there. */
  model: unknown;
  /** The store namespace (the default namespace when absent), or `{ from, to }`; each target
   * namespace is written by one entry of a list. */
  namespace?: TransferNamespace;
}
/** What `transferStore` reads to copy several store namespaces of one database in one call:
 * one source snapshot and one target transaction for all of them. Each store's options are
 * given in its entry, so the single form's are refused beside `stores`. */
export interface TransferStoresOptions {
  /** The stores copied, in this order; at least one, each namespace once. */
  stores: readonly TransferStoreEntry[];
  /** Rows read per window (default 1000). */
  batchSize?: number;
  model?: never;
  namespace?: never;
  expressions?: never;
  registerFunctions?: never;
}
/** A value the target cannot hold as read, named by where it stands. */
export interface TransferRefusal {
  readonly table: string;
  /** The row's key: one value, or the parts of a composite key. */
  readonly key: unknown;
  readonly column: string;
  /** A JSON Pointer into the column's document, `''` for the column itself. */
  readonly path: string;
  /** `nul-character`: U+0000, which PostgreSQL's `text` and `jsonb` refuse;
   * `lone-surrogate`: an unpaired surrogate in a document, which `jsonb` refuses;
   * `rounded-integer`: a PostgreSQL `numeric` integer a double does not hold. */
  readonly reason: 'nul-character' | 'lone-surrogate' | 'rounded-integer';
}
/** A transfer's report: a stable, versioned record that names tables only. Version 1 names the one
 * namespace both sides stand in; version 2, a copy from one namespace into another, names both. */
export type TransferReport = TransferReportOneNamespace | TransferReportNamespaceChange;
/** The report of a transfer that reads and writes one namespace. */
export interface TransferReportOneNamespace extends TransferReportBody {
  readonly version: 1;
  /** `null` for the default namespace. */
  readonly namespace: string | null;
}
/** The report of a copy from one namespace into another: `from` the source's, `to` the target's,
 * each `null` for the default namespace. */
export interface TransferReportNamespaceChange extends TransferReportBody {
  readonly version: 2;
  readonly namespace: { readonly from: string | null; readonly to: string | null };
}
/** The members every version of a transfer's report holds. */
export interface TransferReportBody {
  readonly format: 'jaren-transfer-report';
  readonly from: { readonly dialect: 'sqlite' | 'postgres' };
  /** `null` for a scan, which has no target. */
  readonly to: { readonly dialect: 'sqlite' | 'postgres' } | null;
  /** Whether the call only scanned the source. */
  readonly scanned: boolean;
  /** Each table carried, by its name in the model (a physical layout's by its table; an engine table by the engine's, unprefixed):
   * its rows and an order-independent hash of their data, the same on either engine. */
  readonly tables: readonly { readonly table: string; readonly kind: 'collection' | 'entity' | 'join' | 'physical' | 'jobs' | 'job-checkpoints' | 'job-schedules';
    readonly rows: number; readonly hash: string }[];
  /** The engine tables the source holds that a transfer does not carry, under its namespace. */
  readonly notCarried: readonly { readonly table: string; readonly kind: 'history' | 'history-identity' | 'owner' | 'change-log' | 'change-log-state' | 'replication';
    readonly rows: number }[];
  /** The first 1000 values the target cannot hold (a scan's; a copy refuses instead). */
  readonly refused: readonly TransferRefusal[];
  readonly refusedCount: number;
}
/** A list transfer's report: a format of its own, holding each store's report in the
 * order the stores were given, each the record a call for that store alone answers. */
export interface TransferStoresReport {
  readonly format: 'jaren-transfer-stores-report';
  readonly version: 1;
  readonly from: { readonly dialect: 'sqlite' | 'postgres' };
  /** `null` for a scan, which has no target. */
  readonly to: { readonly dialect: 'sqlite' | 'postgres' } | null;
  /** Whether the call only scanned the source. */
  readonly scanned: boolean;
  readonly stores: readonly TransferReport[];
}
/** Copy the rows of one store namespace into a store of another engine (or
 * another database of the same one) that the host opened and migrated to
 * `model` beforehand, its tables empty, in one transaction of the target;
 * or, with a `null` target, scan the source alone. The source is never
 * written: a SQLite file opens read-only, a PostgreSQL schema is read in one
 * REPEATABLE READ transaction. The transfer's own refusals are `JD0029`; a
 * failure the target's engine raises while the rows go in keeps its own code
 * (a rule's `JD2096`, a driver's). Either way the target is as it was, and a
 * copy refused for a value the target cannot hold carries the scan's report
 * as `error.report` (MIGRATION-FORMAT §6.5). */
export declare function transferStore(source: TransferSide, target: TransferSide | null,
  options: TransferStoreOptions): Promise<TransferReport>;
/** Copy several store namespaces of one database, each at its own model, in
 * one source snapshot and ONE target transaction: every check of every store
 * is made before the first row is written and every store is read back before
 * the commit, so a refusal in any store leaves all of them as they were. A
 * `null` target scans them all. A copy refused for a value the target cannot
 * hold carries the list's scan report as `error.report`. */
export declare function transferStore(source: TransferSide, target: TransferSide | null,
  options: TransferStoresOptions): Promise<TransferStoresReport>;
/** Drop every object a named namespace owns, its bookkeeping included, in
 * one transaction: never another namespace's, the default namespace's or
 * the owner lease. Each dropped object as `type:name`. A SQLite file is
 * `{ driver, path }`; a PostgreSQL store's schema is `{ driver }`, where
 * the namespace's rule programs go too and an object outside that depends
 * on one of its objects refuses the drop (MIGRATION-FORMAT §6.3). */
export declare function dropNamespace(target: NamespaceFile | { readonly driver: Driver }, namespace: string):
  Promise<{ readonly namespace: string; readonly dropped: readonly string[] }>;
/** One live owner lease, as `liveLeases` answers it: `namespace` `null` for
 * the database lease; on PostgreSQL `owner` and `expiresAt`
 * are `null`, since a session lock names neither. */
export interface LiveLease {
  readonly namespace: string | null;
  readonly owner: string | null;
  readonly expiresAt: number | null;
}
/** Which namespaces of a SQLite file (`{ driver, path }`) or a PostgreSQL
 * store's schema (`{ driver }`) hold a live owner lease, in namespace order,
 * the database lease first; read without taking or writing anything. A
 * transfer or a move is refused (`JD2061`) while a namespace it works on
 * holds a lease of its own, and such a refusal names those leases
 * (`leases`); the database lease does not refuse them. `runtime.now` is the clock
 * a SQLite lease's expiry is read against (MODEL-FORMAT §5.1). */
export declare function liveLeases(target: NamespaceFile | { readonly driver: Driver },
  options?: { runtime?: Partial<Runtime> }): Promise<readonly LiveLease[]>;

export { sql, relational, planRelational, defineTable, planTable, planTableMigration, applyTableMigration, withForeignKeysSuspended, planSchemaChange, applySchemaChange } from './relational.js';
