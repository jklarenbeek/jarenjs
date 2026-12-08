//@ts-check
/**
 * @file The owner lease (MODEL-FORMAT §5.1): a Store opened with
 * `owner: { id, leaseMs }` is its database's single writable owner, and a
 * second Store that asks for ownership is refused by name (`JD2061`)
 * instead of writing beside it.
 *
 * SQLite keeps the lease in one row of an engine table — the owner's id,
 * the holding Store's random token, the expiry — taken in an immediate
 * bracket at open, renewed every third of the lease as a write of the
 * store's own that takes the gate's next turn and waits for the holder
 * however long it holds, and deleted at close; a
 * holder that crashed leaves the row to expire. A renewal that finds
 * another holder's token marks the lease lost, and every later call of the
 * Store refuses. A lease that lapsed on the holder's own clock (a suspended
 * process, a starved event loop) is renewed before the next call runs, and
 * that call is refused only when the renewal cannot confirm the lease is
 * still this Store's. A call is checked again once the gate admits it: one
 * that waited in the queue past the lease's expiry refuses rather than
 * write beside the next owner.
 *
 * PostgreSQL holds a session advisory lock of its own class instead: no
 * table, and no expiry — it is held for exactly as long as the Store's
 * session, so it is released at close (explicitly: a pooled session
 * outlives the Store) or when the session ends; a session whose release
 * could not run is destroyed rather than pooled.
 *
 * The lease is cooperative: only an open that asks for `owner` takes or
 * checks it. A read-only open never does.
 *
 * A host-held owner (`owner: { held: true, id }`) takes no lease at all:
 * the host vouches that its process owns the database, so the Store writes
 * no row, starts no renewal and holds no lock, and opens from any thread of
 * that process. Its open reads the lease once and refuses (`JD2061`) while
 * a live lease of another id is held; a lease asked for after it cannot see
 * it, so keeping lease holders away from a host-held database is the host's.
 * With `check: 'lease'` it reads the owner before each call instead: the
 * lease row on SQLite, the schema's owner lock on PostgreSQL.
 */

import { chain, isThenable } from '@jarenjs/core/function';
import { platformUuid } from '@jarenjs/core/runtime';

import { DbCompileError, DbRuntimeError } from './errors.js';
import { useStatementOnce } from './driver.js';

/** The lease's default length, in milliseconds. */
export const OWNER_LEASE_DEFAULT_MS = 30_000;
/** The shortest lease: a renewal every third of it must be able to run. */
export const OWNER_LEASE_MIN_MS = 1_000;

/**
 * How an expiry reads in a refusal.
 * @param {number | null} at
 */
const printed = (at) => (at === null || !Number.isFinite(at) ? 'an unknown time' : new Date(at).toISOString());

/**
 * The refusal of a Store that is not, or is no longer, the owner.
 * @param {string} reason
 * @param {{ owner: string | null, expiresAt: number | null }} holder
 * @param {boolean} retryable
 */
function notOwner(reason, holder, retryable) {
  const error = new DbRuntimeError('JD2061', reason);
  Object.assign(error, { owner: holder.owner, expiresAt: holder.expiresAt, class: 'busy', retryable });
  return error;
}

/**
 * The lease stores of this thread that hold their database, by the file they
 * hold and their owner id. A host-held store of the same id on the same file
 * follows the lease store here (`heldOwner`): it is admitted only as that
 * store would be, so a lease taken over or lapsed fences both. A worker
 * thread has a registry of its own, as it has its own stores.
 *
 * The registry is the thread's, not this module's: it lives on `globalThis`
 * under one registered symbol, so a program that loads two copies of this
 * package — a suite and a product resolving it from their own installs —
 * still links a held store of one copy to the lease store of the other. The
 * symbol names the entry's shape and the key's spelling below; a release
 * that changes either changes the symbol, and copies on either side of that
 * change link no more.
 * An entry may name its lease's length (`leaseMs`) and its store's clock
 * (`now`): a migration run that joins the lease (`migrate()` with
 * `owner: { held: true }`) extends the row by that length and judges it live
 * by that clock. Both are optional, so an entry registered by an older copy
 * still links, and the run falls back to the default length and its own clock.
 * @type {Map<string, { guard: (synchronous: boolean) => any, admitted: () => void, released: () => boolean,
 *   leaseMs?: number, now?: () => number }>}
 */
const THREAD_LEASES = (() => {
  const slot = Symbol.for('@jarenjs/db thread leases 1');
  const shared = /** @type {any} */ (globalThis)[slot];
  if (shared instanceof Map) return shared;
  const created = new Map();
  Object.defineProperty(globalThis, slot, { value: created, configurable: false, enumerable: false, writable: false });
  return created;
})();
/** The registry key: the file's identity (its device and inode where the
 * driver names it so) and the owner id, apart. @param {string} file @param {string} id */
const leaseKey = (file, id) => `${file}\u0000${id}`;

/**
 * Tell the host once that this store's lease is gone, outside the store's
 * gate: a callback that throws or rejects is the host's, and changes nothing.
 * @param {((holder: { owner: string | null, expiresAt: number | null }) => unknown) | undefined} onLost
 * @param {{ owner: string | null, expiresAt: number | null }} holder
 */
function tellLost(onLost, holder) {
  if (onLost === undefined) return;
  queueMicrotask(() => {
    try {
      const out = onLost({ ...holder });
      if (isThenable(out)) out.then(undefined, () => undefined);
    }
    catch {
      // the host's own failure, never the store's
    }
  });
}

/** Answer `undefined` whatever `fn` does: a release is best effort.
 * @param {() => any} fn @returns {any} */
const quietly = (fn) => {
  try {
    const out = fn();
    return isThenable(out) ? out.then(() => undefined, () => undefined) : undefined;
  }
  catch {
    return undefined;
  }
};

/**
 * The lease of one Store. `acquire()` runs in the open sequence, before
 * any table of the model is created or verified; `guard()` runs at every
 * admission — a store-level call, a transaction's begin — and answers
 * `undefined` (value-or-promise) or throws the refusal; `admitted()` runs
 * once the gate has admitted the call, and only throws; `release()` never
 * fails, and `holds()` says whether a session lock outlived it.
 * @param {{
 *   dialect: any,
 *   owner: { id: string, leaseMs: number, onLost?: (holder: { owner: string | null, expiresAt: number | null }) => unknown }
 *     | { id: string, held: true },
 *   adopt: boolean,
 *   now: () => number,
 *   bracket: (fn: () => any) => any,
 *   exclusively: (fn: (scope: any) => any, what: string,
 *     options?: { first?: boolean, unbounded?: boolean, signal?: AbortSignal }) => any,
 *   renewsInline: () => boolean,
 *   connection: any,
 *   identify?: (connection: any) => any,
 * }} context - `bracket` is the open path's immediate bracket; `exclusively`
 *   holds the connection for one call (the store gate, never refusing to
 *   wait; `first` takes the gate's next turn, `unbounded` waits past
 *   `queueTimeout` until `signal` takes it off the queue); `renewsInline`
 *   says whether a renewal may run from the caller's own extent — never from
 *   inside a transaction's synchronous body, whose rollback would take the
 *   renewal with it; `identify` answers the file the connection holds (null
 *   for none), which a lease store registers under and a held store looks up
 * @returns {{ mode: 'lease' | 'session' | 'held', acquire: () => any, guard: (synchronous: boolean) => any,
 *   admitted: (scope?: any) => any, release: () => any, holds: () => boolean }}
 */
export function createOwnerLease(context) {
  const { dialect, owner, now, connection } = context;
  const strategy = dialect.owner;
  if (strategy === undefined || strategy === null) {
    throw new DbCompileError('JD0003',
      `this driver's ${dialect.name} dialect has no owner strategy, so a store on it cannot be opened with { owner }`);
  }
  if ('held' in owner) {
    if (owner.check === 'lease' && strategy.kind === 'session') return heldSessionCheck(strategy, owner, connection);
    if (owner.check === 'lease' && strategy.kind !== 'lease') {
      throw new DbCompileError('JD0009', `openStore option 'owner' check 'lease' reads the database's owner lease, `
        + `and the ${dialect.name} dialect keeps none`);
    }
    return heldOwner(strategy, owner, now, connection, context.identify);
  }
  return strategy.kind === 'session'
    ? sessionLock(strategy, context, /** @type {{ id: string, onLost?: any }} */ (owner), connection)
    : tableLease(strategy, context, /** @type {{ id: string, leaseMs: number }} */ (owner), now);
}

/**
 * A host-held owner: the host's word that its process owns the database, so
 * nothing is taken, renewed or released, and no call is refused for want of
 * a lease. On SQLite the open reads the lease row once, never creating its
 * table: a live lease of another id refuses the open (`JD2061`), as a lease
 * request would be. A PostgreSQL session lock is not read here
 * (`check: 'lease'` reads it: `heldSessionCheck`).
 *
 * Where a lease store of this thread holds the same file under the same id
 * (`THREAD_LEASES`), the held store follows it from its first call on: each
 * call is admitted only as that store's would be — a lapsed lease is renewed
 * first and refuses while it cannot be, a lease taken over or released
 * refuses `JD2061` for good — so the
 * host's word is that store's lease. A held store of another thread or
 * process follows nothing.
 * @param {any} strategy @param {{ id: string }} owner @param {() => number} now @param {any} connection
 * @param {((connection: any) => any) | undefined} identify
 */
function heldOwner(strategy, owner, now, connection, identify) {
  /** Whether every admitted call reads the lease row itself (`check: 'lease'`). */
  const checks = owner.check === 'lease';
  /** The key this store's file and id are registered under, once read. @type {string | null} */
  let key = null;
  /** The lease store this one follows, from the first call that found it. @type {any} */
  let followed = null;
  /** The lease this store followed, refusing for good once it refused. @type {any} */
  let refusal = null;
  /** The lease store to follow, or null. */
  const lease = () => {
    if (followed === null && key !== null) followed = THREAD_LEASES.get(key) ?? null;
    return followed;
  };
  /** The followed lease's refusal said as this store's: kept for good once the
   * lease was taken over, passed on while it is only lapsed and may renew. @param {any} error */
  const refused = (error) => {
    if (error?.code !== 'JD2061') throw error;
    const said = notOwner(`${error.reason ?? error.message} (this host-held store follows its thread's lease of `
      + `'${owner.id}')`, { owner: error.owner ?? null, expiresAt: error.expiresAt ?? null }, error.retryable === true);
    if (error.retryable !== true) refusal = said;
    throw said;
  };
  const released = () => notOwner(`this host-held store followed its thread's lease of '${owner.id}', whose store `
    + 'closed: it no longer holds the database — close this store too', { owner: null, expiresAt: null }, false);
  /**
   * The lease row as `check: 'lease'` reads it, from any thread or process:
   * a row of this id, live, admits; a row of another id refuses for good
   * (the database was taken over); no row, or this id's lapsed one,
   * refuses while it lasts — its holder may be renewing, starting or
   * opening again. The row's holder token is not read: one owner id is one
   * owner, as the host vouches.
   * @param {any} row
   */
  const leaseRow = (row) => {
    if (row === undefined || row === null) {
      throw notOwner(`no lease of '${owner.id}' holds this database: this host-held store reads the lease `
        + 'before each call and runs nothing while none does (its holder has closed, or not opened yet)',
      { owner: null, expiresAt: null }, true);
    }
    const current = { owner: String(row.owner), expiresAt: Number(row.expiresAt) };
    if (current.owner !== owner.id) {
      throw (refusal = notOwner(`'${current.owner}' took this database over: it holds the lease until `
        + `${printed(current.expiresAt)}, and this host-held store of '${owner.id}' runs nothing more — close it`,
      current, false));
    }
    if (!(current.expiresAt > now())) {
      throw notOwner(`the lease of '${owner.id}' lapsed at ${printed(current.expiresAt)} and is not renewed yet: `
        + 'this host-held store runs nothing until its holder renews it', current, true);
    }
    return undefined;
  };
  /** The lease row read on the connection the call was admitted on. @param {any} scope */
  const checkRow = (scope) => useStatementOnce(scope, strategy.read, (statement) => chain(statement.get([]), leaseRow));
  const acquire = () => {
    if (strategy.kind !== 'lease') return undefined;
    return chain(identify === undefined ? null : identify(connection), (file) => {
      if (typeof file === 'string' && file !== '') key = leaseKey(file, owner.id);
      return chain(connection.prepare(connection.dialect.introspect.tableExists()), (exists) =>
      chain(exists.get([strategy.table]), (table) => (table === undefined ? (checks ? leaseRow(undefined) : undefined)
        : chain(connection.prepare(strategy.read), (statement) => chain(statement.get([]), (row) => {
          const live = row !== undefined && row !== null && Number(row.expiresAt) > now();
          // a checked store opens under a lease of its id; another id's live
          // lease refuses as below, and its lapsed one names no lease of this id
          if (checks && (!live || String(row.owner) === owner.id))
            return leaseRow(live || String(row?.owner ?? owner.id) === owner.id ? row : undefined);
          if (row === undefined || row === null || String(row.owner) === owner.id || !live)
            return undefined;
          const current = { owner: String(row.owner), expiresAt: Number(row.expiresAt) };
          throw notOwner(`another owner holds this database: '${current.owner}' holds the lease until `
            + `${printed(current.expiresAt)}, so the host cannot hold it as '${owner.id}' — wait for that lease to `
            + 'expire or for its store to close', current, true);
        })))));
    });
  };
  return {
    mode: /** @type {const} */ ('held'),
    acquire,
    /** @param {boolean} synchronous */
    guard: (synchronous) => {
      if (refusal !== null) throw refusal;
      const followedLease = lease();
      if (followedLease === null) return undefined;
      if (followedLease.released()) throw (refusal = released());
      let out;
      try { out = followedLease.guard(synchronous); }
      catch (error) { return refused(error); }
      return isThenable(out) ? Promise.resolve(out).then(undefined, refused) : out;
    },
    /** @param {any} [scope] - the connection the call was admitted on, which `check: 'lease'` reads the row on */
    admitted: (scope) => {
      if (refusal !== null) throw refusal;
      const followedLease = lease();
      if (followedLease !== null) {
        if (followedLease.released()) throw (refusal = released());
        try { followedLease.admitted(); }
        catch (error) { refused(error); }
      }
      return checks && scope !== undefined ? checkRow(scope) : undefined;
    },
    release: () => undefined,
    holds: () => false,
  };
}

/** How a held store's refusals name it. */
const HELD_STORE_WORDS = Object.freeze({ subject: 'this host-held store', each: 'call', began: 'opened',
  more: 'this store runs nothing more — close it' });
/** How a held migration run's refusals name it: a refused link rolled back whole. */
const HELD_RUN_WORDS = Object.freeze({ subject: 'this held migration run', each: 'link', began: 'started',
  more: 'this run applies nothing more — a link in flight rolled back whole, and the links before it stand' });

/**
 * A host-held owner with `check: 'lease'` on PostgreSQL, whose owner is a
 * session lock: no row, no id and no expiry to read. The open finds the
 * backend that holds the schema's owner lock (pg_locks) and refuses while
 * none does; each admitted call reads the lock again and runs only while
 * that same backend holds it. No holder refuses while it lasts — the
 * owner's session may take the lock again, as a pooled one does; another
 * backend refuses for good: the schema's owner changed. The lock names no
 * id, so this store's id is not compared with its owner's, and an owner
 * that restarts under the same id holds it from another backend: this
 * store refuses then, where SQLite's would follow the id. Read at
 * admission only: an owner that takes the lock does not wait for this
 * store's open transaction, as a SQLite takeover waits for its write.
 * @param {any} strategy @param {{ id: string }} owner @param {any} connection
 * @param {{ subject: string, each: string, began: string, more: string }} [said] - how the refusals name
 *   what reads the lock: a held store, or a held migration run
 */
function heldSessionCheck(strategy, owner, connection, said = HELD_STORE_WORDS) {
  /** The lock's key and the schema it names, once the open read them. @type {{ objid: string, schema: string } | null} */
  let located = null;
  /** The backend that held the lock at open. @type {string | null} */
  let holder = null;
  /** The refusal kept for good once the lock changed hands. @type {any} */
  let refusal = null;
  /** @param {any} on @param {string} sql */
  const one = (on, sql) => useStatementOnce(on, sql, (statement) => statement.get([]), { buffered: true });
  const none = () => notOwner(`no session holds the owner lock of schema "${located?.schema}": ${said.subject} `
    + `of '${owner.id}' reads that lock before each ${said.each} and runs nothing while none does (its owner's store has `
    + 'closed, or not opened yet)', { owner: null, expiresAt: null }, true);
  /** @param {any} row */
  const pidOf = (row) => (row === undefined || row === null ? null : String(row.pid));
  /** @param {any} row */
  const held = (row) => {
    const pid = pidOf(row);
    if (pid === null) throw none();
    if (pid !== holder) {
      throw (refusal = notOwner(`another session took the owner lock of schema "${located?.schema}" (backend ${pid}; `
        + `${said.subject} of '${owner.id}' ${said.began} under backend ${holder}): the schema's owner changed, and `
        + said.more, { owner: null, expiresAt: null }, false));
    }
    return undefined;
  };
  return {
    mode: /** @type {const} */ ('held'),
    acquire: () => chain(one(connection, strategy.locate), (row) => {
      const objid = row?.objid;
      if (typeof objid !== 'string' || !/^\d+$/.test(objid)) {
        throw new DbCompileError('JD0003',
          'the PostgreSQL session has no current schema, so there is no owner lock for { owner } to check');
      }
      located = { objid, schema: String(row.schema) };
      return chain(one(connection, strategy.holder(objid)), (found) => {
        holder = pidOf(found);
        if (holder === null) throw none();
      });
    }),
    guard: () => {
      if (refusal !== null) throw refusal;
      return undefined;
    },
    /** @param {any} [scope] - the session the call was admitted on, which reads the lock */
    admitted: (scope) => {
      if (refusal !== null) throw refusal;
      if (scope === undefined || located === null) return undefined;
      return chain(one(scope, strategy.holder(located.objid)), held);
    },
    release: () => undefined,
    holds: () => false,
  };
}

/**
 * PostgreSQL: one session lock per schema.
 * @param {any} strategy @param {any} context
 * @param {{ id: string, onLost?: (holder: any) => unknown }} owner @param {any} connection
 */
function sessionLock(strategy, context, owner, connection) {
  let held = false;
  /** Whether the host was told the lock went with its session. */
  let told = false;
  const tell = () => {
    if (!held || told) return;
    told = true;
    tellLost(owner.onLost, { owner: null, expiresAt: null });
  };
  // the host hears the session end when the driver does, before a call fails
  context.whenLost?.(() => { if (context.lost?.() === true) tell(); });
  const refuseLost = () => {
    if (held && context.lost?.() === true) {
      tell();
      throw notOwner(`the session that held the owner lock of this store ('${owner.id}') ended, and the lock with it: `
        + 'this store no longer owns its database', { owner: null, expiresAt: null }, false);
    }
    return undefined;
  };
  /** @param {any} on @param {string} sql */
  const one = (on, sql) => chain(on.prepare(sql, { buffered: true }), (statement) => statement.get([]));
  return {
    mode: /** @type {const} */ ('session'),
    acquire: () => (held ? undefined : chain(one(connection, strategy.acquire), (row) => {
      // the driver reads a boolean as 1 or 0, as SQLite spells one
      if (row?.held === true || row?.held === 1) {
        held = true;
        return undefined;
      }
      // a strict function of a NULL key answers NULL: the session has no
      // current schema to own
      if (row?.held !== false && row?.held !== 0) {
        throw new DbCompileError('JD0003',
          'the PostgreSQL session has no current schema, so there is nothing for { owner } to hold');
      }
      throw notOwner(`another session owns schema "${row.schema}": it holds the store's owner lock until its `
        + `store closes or its session ends (this store asked as '${owner.id}')`, { owner: null, expiresAt: null }, true);
    })),
    // the lock cannot be lost without its session: once that session is
    // lost (`context.lost`, the first on a store of several) every call
    // refuses, since the store no longer owns its database
    guard: () => refuseLost(),
    admitted: () => refuseLost(),
    // under the store gate, so it follows whatever the session is still
    // doing, and before the driver restores the session's search path —
    // the key is the current schema. `held` clears only once the server
    // says the lock is released: a release that failed, or outwaited the
    // gate behind a body that never settled, leaves it held, and the
    // store's close then destroys the session rather than pool it
    release: () => {
      if (!held) return undefined;
      return quietly(() => chain(context.exclusively((/** @type {any} */ scope) => one(scope, strategy.release),
        'the owner lock release'), (/** @type {any} */ row) => {
        if (row?.released === true || row?.released === 1) held = false;
      }));
    },
    holds: () => held,
  };
}

/**
 * SQLite: one engine-table row.
 * @param {any} strategy @param {any} context
 * @param {{ id: string, leaseMs: number, onLost?: (holder: any) => unknown }} owner @param {() => number} now
 */
function tableLease(strategy, context, owner, now) {
  const { connection, bracket, exclusively, renewsInline, adopt, identify } = context;
  /** The key this store is registered under in `THREAD_LEASES`, once it holds the lease. @type {string | null} */
  let registered = null;
  /** This store's entry under `registered`. @type {any} */
  let entry = null;
  // A token of this Store alone: two Stores of one process are two owners,
  // under one id or not. The platform's own generator, never an injected
  // one — a deterministic identifier can repeat across processes.
  const holder = platformUuid();
  const renewEvery = Math.max(1, Math.floor(owner.leaseMs / 3));
  /** This holder's expiry, as last written. */
  let expiresAt = 0;
  /** Who holds the lease once another holder took it, or `null`. @type {{ owner: string | null, expiresAt: number | null } | null} */
  let lost = null;
  /** @type {any} */
  let timer = null;
  let stopped = false;
  /** The timer's renewal in flight, or `null`. @type {Promise<void> | null} */
  let renewing = null;
  /** Takes the timer's renewal off the gate's queue when the store closes. */
  const closing = new AbortController();

  // each renewal's statement is prepared for that one use and released
  // after it: a binding that keeps every preparation (a worker, up to its
  // `maxStatements`) would otherwise hold one more slot per renewal
  /** @param {any} scope @param {string} sql @param {any[]} params */
  const run = (scope, sql, params) => useStatementOnce(scope, sql, (statement) => statement.run(params));
  /** @param {any} scope */
  const read = (scope) => useStatementOnce(scope, strategy.read, (statement) => statement.get([]));
  /** @param {any} row */
  const holderOf = (row) => (row === undefined || row === null
    ? { owner: null, expiresAt: null }
    : { owner: String(row.owner), expiresAt: Number(row.expiresAt) });

  const lostRefusal = () => {
    const current = /** @type {{ owner: string | null, expiresAt: number | null }} */ (lost);
    return notOwner(current.owner === null
      ? `this store's lease was taken over, and the database no longer names an owner; this store is not `
        + `its owner any more ('${owner.id}') — close it and open again`
      : `this store's lease was taken over: '${current.owner}' holds it until ${printed(current.expiresAt)}; `
        + `this store is not the database's owner any more ('${owner.id}') — close it`, current, false);
  };

  /**
   * One renewal, on the scope that holds the connection: extend this
   * holder's row, or find that another holder's replaced it.
   * @param {any} scope
   */
  const renewOn = (scope) => {
    const until = now() + owner.leaseMs;
    return chain(run(scope, strategy.renew, [until, holder]), (result) => {
      if (Number(result?.changes ?? 0) > 0) {
        expiresAt = until;
        return undefined;
      }
      return chain(read(scope), (row) => {
        lost = holderOf(row);
        tellLost(owner.onLost, lost);
      });
    });
  };

  /**
   * One renewal under the store gate, at its next turn — it waits for the
   * call that holds the connection, never behind every caller queued after
   * it. A failure leaves the lease to lapse (the next renewal, or the next
   * call, tries again).
   * @param {{ unbounded?: boolean, signal?: AbortSignal }} [options]
   * @returns {any} value-or-promise
   */
  const renewOnce = (options = undefined) => {
    if (stopped || lost !== null) return undefined;
    let out;
    try {
      out = exclusively((scope) => renewOn(scope), 'the owner lease renewal', { ...options, first: true });
    }
    catch {
      return undefined;
    }
    return isThenable(out) ? Promise.resolve(out).then(() => undefined, () => undefined) : undefined;
  };

  /** The timer's renewal: it waits for the holder however long the holder
   * holds, not `queueTimeout` — a renewal that gave up behind a transaction
   * still running would come back a third of the lease later, past the
   * expiry `leaseMs` above 1.5 × `holdTimeoutMs` keeps it clear of. Closing
   * the store takes it off the queue. @returns {any} value-or-promise */
  const renewInBackground = () => {
    if (renewing !== null) return renewing;
    const out = renewOnce({ unbounded: true, signal: closing.signal });
    if (!isThenable(out)) return undefined;
    renewing = out.finally(() => { renewing = null; });
    return renewing;
  };

  /** How many held migration links of this thread hold the write lock now
   * (`heldMigration`'s `within`): each extends the lease row from its own
   * transaction, and a renewal of this store's own would wait on that lock
   * in the very thread the link needs, so the timer leaves it to them. */
  let extendedByLinks = 0;
  const arm = () => {
    if (stopped || lost !== null) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (extendedByLinks > 0) return arm();
      const out = renewInBackground();
      if (isThenable(out)) void out.then(arm);
      else arm();
    }, renewEvery);
    // a Store never kept its process alive: a lease left behind expires
    timer.unref?.();
  };

  /** The refusal of a lease that lapsed and could not be renewed. */
  const lapsed = () => notOwner(`this store's lease lapsed: its clock passed the lease's expiry `
    + `(${printed(expiresAt)}) before a renewal, and renewing it did not succeed yet; nothing ran — try again`,
  { owner: owner.id, expiresAt }, true);

  const lease = {
    mode: /** @type {const} */ ('lease'),
    acquire: () => chain(bracket(() => chain(adopt
      ? chain(connection.prepare(connection.dialect.introspect.tableExists()), (statement) =>
        chain(statement.get([strategy.table]), (row) => {
          if (row === undefined) {
            throw new DbCompileError('JD0015',
              `an adopted store creates no table, and this database has no owner table for { owner } — `
              + `create it once (${strategy.create}), or open once without adopt, which creates it`);
          }
          return undefined;
        }))
      : connection.exec(strategy.ensure), () =>
      chain(connection.prepare(strategy.read), (statement) => chain(statement.get([]), (row) => {
        const at = now();
        if (row !== undefined && String(row.holder) !== holder && Number(row.expiresAt) > at) {
          const current = holderOf(row);
          throw notOwner(`another owner holds this database: '${current.owner}' holds the lease until `
            + `${printed(current.expiresAt)} — wait for it to expire or for that store to close, or open read-only`,
          current, true);
        }
        const until = at + owner.leaseMs;
        return chain(connection.prepare(strategy.take), (take) => chain(take.run([owner.id, holder, until]), () => {
          expiresAt = until;
        }));
      })))), () => {
      arm();
      // a held store of this id on this file follows this lease from now on
      return chain(identify === undefined ? null : identify(connection), (file) => {
        if (typeof file !== 'string' || file === '' || stopped) return;
        registered = leaseKey(file, owner.id);
        entry = { guard: (synchronous) => lease.guard(synchronous), admitted: () => lease.admitted(),
          released: () => stopped, leaseMs: owner.leaseMs, now,
          pause: (/** @type {boolean} */ on) => { extendedByLinks = Math.max(0, extendedByLinks + (on ? 1 : -1)); } };
        THREAD_LEASES.set(registered, entry);
      });
    }),
    /** @param {boolean} synchronous - the caller cannot wait for a renewal */
    guard: (synchronous) => {
      if (lost !== null) throw lostRefusal();
      if (now() < expiresAt) return undefined;
      // lapsed on this holder's own clock: confirm and extend before
      // anything runs — unless the call is inside a transaction's own
      // synchronous body, whose rollback would undo the renewal
      if (!renewsInline()) throw lapsed();
      // the call's own renewal asks once, as long as the call would queue
      const renewal = renewOnce();
      // a caller that answers values cannot wait for a renewal that queued
      if (synchronous && isThenable(renewal)) throw lapsed();
      return chain(renewal, () => {
        if (lost !== null) throw lostRefusal();
        if (now() >= expiresAt) throw lapsed();
        return undefined;
      });
    },
    // the call the gate admitted, checked again: it may have waited in
    // the queue past the lease's expiry, and another holder may own the
    // database by now. It never renews — the renewal is a write of its
    // own, and this call holds the connection it would wait for
    admitted: () => {
      if (lost !== null) throw lostRefusal();
      if (now() >= expiresAt) throw lapsed();
    },
    // after the calls already queued, which were admitted under the lease;
    // a body that never settles holds the gate, and a release that
    // outwaits it leaves the row to expire
    release: () => {
      stopped = true;
      // a held store already following this lease learns it closed
      // (`released`); one that looks after this finds no lease to follow
      // only its own entry: a lease store of another copy may have
      // registered the same file and id since
      if (registered !== null && THREAD_LEASES.get(registered) === entry) THREAD_LEASES.delete(registered);
      registered = null;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      closing.abort();
      if (lost !== null || expiresAt === 0) return undefined;
      return quietly(() => chain(renewing, () =>
        exclusively((scope) => run(scope, strategy.release, [holder]), 'the owner lease release')));
    },
    holds: () => false,
  };
  return lease;
}

/**
 * The owner lease a migration run holds (`migrate(target, migrations,
 * { owner })`): taken on the run's own connection before it reads its
 * history, so a run refuses (`JD2061`) while another owner holds the
 * database, and an owner that asks while the run holds it is refused as a
 * second owner is. No timer renews it: on SQLite each link's transaction
 * extends it as its first write and again as its last, so it holds for
 * `leaseMs` from each commit, and a link that finds another holder there
 * rolls back — a run's shadow replay, or the gap before the first link, that
 * outlasts `leaseMs` lets it lapse, and only a holder that took it meanwhile
 * refuses the run. On PostgreSQL it is the session lock a store's owner holds, for as
 * long as the run's session. It is released when the run ends, however it
 * ends.
 *
 * A held run (`owner: { held: true, id }`) takes nothing and releases
 * nothing: it joins the lease its caller holds ({@link heldMigration}).
 * @param {any} connection - the run's own connection
 * @param {{ id: string, leaseMs: number } | { id: string, held: true, check?: 'lease' }} owner
 * @param {() => number} now
 * @param {(connection: any) => void} [discard] - closes the run's connection
 *   without pooling its session, once a session lock's release went unconfirmed
 * @param {(connection: any) => any} [identify] - the file the connection
 *   holds, as a lease store registers it; a held run looks its lease store up by it
 * @returns {{ acquire: () => any, renew: (scope: any) => any, release: () => any }}
 */
export function migrationLease(connection, owner, now, discard = undefined, identify = undefined) {
  const strategy = connection.dialect.owner;
  if (strategy === undefined || strategy === null) {
    throw new DbCompileError('JD0003',
      `this driver's ${connection.dialect.name} dialect has no owner strategy, so migrate() cannot take { owner } on it`);
  }
  if ('held' in owner) return heldMigration(connection, strategy, owner, now, identify);
  const leased = /** @type {{ id: string, leaseMs: number }} */ (owner);
  /** @param {any} on @param {string} sql */
  const one = (on, sql) => useStatementOnce(on, sql, (statement) => statement.get([]));
  if (strategy.kind === 'session') {
    let held = false;
    return {
      acquire: () => chain(one(connection, strategy.acquire), (row) => {
        if (row?.held === true || row?.held === 1) {
          held = true;
          return undefined;
        }
        if (row?.held !== false && row?.held !== 0) {
          throw new DbCompileError('JD0003',
            'the PostgreSQL session has no current schema, so there is nothing for { owner } to hold');
        }
        throw notOwner(`another session owns schema "${row.schema}": it holds the store's owner lock until its `
          + `store closes or its session ends, so this migration ran nothing (it asked as '${owner.id}')`,
        { owner: null, expiresAt: null }, true);
      }),
      renew: () => undefined,
      // a release the server does not confirm leaves the lock with the
      // session, which is then closed rather than pooled (`discard`)
      release: () => {
        if (!held) return undefined;
        const unconfirmed = () => discard?.(connection);
        return quietly(() => {
          let out;
          try { out = chain(one(connection, strategy.release), (row) => {
            if (row?.released === true || row?.released === 1) held = false;
            else unconfirmed();
          }); }
          catch (error) { unconfirmed(); throw error; }
          return isThenable(out) ? out.catch((error) => { unconfirmed(); throw error; }) : out;
        });
      },
    };
  }
  const holder = platformUuid();
  let taken = false;
  /** @param {any} scope @param {string} sql @param {any[]} params */
  const run = (scope, sql, params) => useStatementOnce(scope, sql, (statement) => statement.run(params));
  /** @param {any} row */
  const holderOf = (row) => (row === undefined || row === null
    ? { owner: null, expiresAt: null }
    : { owner: String(row.owner), expiresAt: Number(row.expiresAt) });
  return {
    acquire: () => connection.transaction((/** @type {any} */ scope) => chain(scope.exec(strategy.ensure), () =>
      chain(one(scope, strategy.read), (row) => {
        const at = now();
        if (row !== undefined && row !== null && String(row.holder) !== holder && Number(row.expiresAt) > at) {
          const current = holderOf(row);
          throw notOwner(`another owner holds this database: '${current.owner}' holds the lease until `
            + `${printed(current.expiresAt)}, so this migration ran nothing — wait for it to expire or for that store to close`,
          current, true);
        }
        return chain(run(scope, strategy.take, [owner.id, holder, at + leased.leaseMs]), () => { taken = true; });
      })), undefined, 'immediate'),
    renew: (/** @type {any} */ scope) => chain(run(scope, strategy.renew, [now() + leased.leaseMs, holder]), (result) => {
      if (Number(result?.changes ?? 0) > 0) return undefined;
      return chain(one(scope, strategy.read), (row) => {
        const current = holderOf(row);
        throw notOwner(current.owner === null
          ? `this migration's lease (as '${owner.id}') lapsed and was taken and released by another owner; `
            + 'the link rolled back whole, and the links before it stand'
          : `this migration's lease (as '${owner.id}') lapsed and '${current.owner}' holds it until `
            + `${printed(current.expiresAt)}; the link rolled back whole, and the links before it stand`, current, true);
      });
    }),
    release: () => (taken ? quietly(() => chain(run(connection, strategy.release, [holder]), () => { taken = false; })) : undefined),
  };
}

/**
 * Whether a lease store of this thread holds some file under `id`: a held
 * migration run with no `check` is fenced only by such a store, so a run that
 * finds none is refused before it opens anything.
 * @param {string} id
 */
export function threadLeaseOf(id) {
  for (const key of THREAD_LEASES.keys()) if (key.slice(key.indexOf('\u0000') + 1) === id) return true;
  return false;
}

/**
 * A migration run that joins the lease its caller already holds
 * (`migrate(target, migrations, { owner: { held: true, id, check? } })`): a
 * host holding one file under one lease for its whole run walks its chains
 * without giving the lease up between them. The run takes nothing and
 * releases nothing; it is admitted as a held store of the id is, and fenced
 * by something or refused (`JD0013`), since waiting would not fence it:
 *
 * - SQLite, a lease store of this id holding this file in this thread
 *   (`THREAD_LEASES`): the run follows it. Its acquire reads the lease row
 *   once, never creating its table. Each link's `renew`, first and last in
 *   the link's own transaction, refuses `JD2061` for good once that store
 *   closed or the row names another id (the link rolls back whole, and the
 *   links before it stand), and retryable while no row is there; a row of
 *   this id, live or lapsed but not taken, is extended in the link's scope to
 *   the store's own clock plus its lease, never shortened, so a link longer
 *   than the lease cannot lose it while it runs. The followed store's own
 *   renewal is never called from a link: it writes on another connection,
 *   which would wait for the write lock the link holds.
 * - SQLite with `check: 'lease'` and no such store (its holder is another
 *   thread or process): the row is read as a checked held store reads it,
 *   by the run's clock — none, another id's, or this id's lapsed refuses —
 *   and a link extends a row of this id by the default lease.
 * - PostgreSQL with `check: 'lease'`: each link reads the schema's owner
 *   lock as a checked held store reads it (`heldSessionCheck`). Without
 *   `check` a PostgreSQL run follows nothing, since lease stores there hold a
 *   session lock and register nowhere, and is refused.
 * @param {any} connection @param {any} strategy
 * @param {{ id: string, check?: 'lease' }} owner @param {() => number} now
 * @param {((connection: any) => any) | undefined} identify
 * @returns {{ acquire: () => any, renew: (scope: any) => any, release: () => any }}
 */
function heldMigration(connection, strategy, owner, now, identify) {
  const checks = owner.check === 'lease';
  /** @param {string} why */
  const unfenced = (why) => new DbCompileError('JD0013', `migrate() option 'owner' { held: true, id: '${owner.id}' } `
    + `is fenced by nothing here: ${why}, so another owner could take the database between links — open the `
    + `lease store of '${owner.id}' on this file in this thread first, or pass check: 'lease'`);
  if (strategy.kind === 'session') {
    if (!checks) {
      throw unfenced('a PostgreSQL owner holds a session lock that a run of this thread cannot follow');
    }
    const session = heldSessionCheck(strategy, owner, connection, HELD_RUN_WORDS);
    return {
      acquire: () => session.acquire(),
      renew: (/** @type {any} */ scope) => {
        session.guard();
        return session.admitted(scope);
      },
      release: () => undefined,
    };
  }
  /** The lease store this run follows, found at acquire. @type {any} */
  let followed = null;
  /** The lease's clock: the followed store's own, which wrote the stamps it judges. */
  const clock = () => (typeof followed?.now === 'function' ? followed.now() : now());
  /** How far a link extends the lease: the followed store's own length. */
  const span = () => (Number.isInteger(followed?.leaseMs) && followed.leaseMs > 0 ? followed.leaseMs : OWNER_LEASE_DEFAULT_MS);
  /** The lease row on `on`, or undefined where the database has no owner table. @param {any} on */
  const readRow = (on) => chain(useStatementOnce(on, connection.dialect.introspect.tableExists(),
    (statement) => statement.get([strategy.table])), (table) => (table === undefined ? undefined
    : useStatementOnce(on, strategy.read, (statement) => statement.get([]))));
  const nothingMore = 'this run applies nothing more — a link in flight rolled back whole, and the links before it stand';
  const closed = () => notOwner(`the lease store of '${owner.id}' this held migration run follows closed, and the `
    + `database's lease with it: ${nothingMore}; open the lease store again, then run again`,
  { owner: null, expiresAt: null }, false);
  const none = () => notOwner(`no lease of '${owner.id}' holds this database (${followed === null
    ? 'its holder closed, or has not opened yet'
    : 'the lease store this run follows was taken over and its taker released it'}): this held migration run `
    + 'applies nothing while none does — a link in flight rolled back whole, and the links before it stand',
  { owner: null, expiresAt: null }, true);
  /** @param {{ owner: string, expiresAt: number }} current */
  const taken = (current) => notOwner(`'${current.owner}' took this database over: it holds the lease until `
    + `${printed(current.expiresAt)}, and this held migration run of '${owner.id}' follows that lease no more: `
    + nothingMore, current, false);
  /** @param {any} row */
  const holderOf = (row) => ({ owner: String(row.owner), expiresAt: Number(row.expiresAt) });
  return {
    acquire: () => chain(identify === undefined ? null : identify(connection), (file) => {
      if (typeof file === 'string' && file !== '') followed = THREAD_LEASES.get(leaseKey(file, owner.id)) ?? null;
      // a closed lease store has left the registry, so one found here is open
      if (followed === null && !checks) throw unfenced(`no lease store of '${owner.id}' in this thread holds this file`);
      return chain(readRow(connection), (row) => {
        if (row === undefined || row === null) throw none();
        const current = holderOf(row);
        const live = current.expiresAt > clock();
        if (current.owner !== owner.id) {
          // the store this run follows held the lease, and another id holds it now
          if (followed !== null) throw taken(current);
          if (!live) throw none();
          throw notOwner(`another owner holds this database: '${current.owner}' holds the lease until `
            + `${printed(current.expiresAt)}, so this held migration run of '${owner.id}' ran nothing — wait for `
            + 'that lease to expire or for its store to close', current, true);
        }
        // a followed lease that lapsed is extended by the first link; a lease
        // only checked is its holder's to renew, as a checked held store reads it
        if (followed === null && !live) {
          throw notOwner(`the lease of '${owner.id}' lapsed at ${printed(current.expiresAt)} and is not renewed `
            + 'yet: this held migration run ran nothing — run it again once its holder renews it', current, true);
        }
        return undefined;
      });
    }),
    renew: (/** @type {any} */ scope) => {
      if (followed !== null && followed.released()) throw closed();
      return chain(readRow(scope), (row) => {
        if (row === undefined || row === null) throw none();
        const current = holderOf(row);
        if (current.owner !== owner.id) throw taken(current);
        // this id's, live or lapsed: no one took it, and while the link holds
        // the write lock no one can, so it is extended from the link's own
        // scope — after a link longer than the lease it is still this id's
        return chain(useStatementOnce(scope, strategy.extend,
          (statement) => statement.run([clock() + span(), owner.id])), () => undefined);
      });
    },
    /** Run one link's transaction with the followed store's background
     * renewal paused: the link extends the row itself, and that renewal
     * would wait on the link's write lock in the link's own thread. */
    within: (/** @type {() => any} */ fn) => {
      const pause = typeof followed?.pause === 'function' ? followed.pause : null;
      if (pause === null) return fn();
      pause(true);
      let out;
      try { out = fn(); }
      catch (error) { pause(false); throw error; }
      if (!isThenable(out)) { pause(false); return out; }
      return Promise.resolve(out).finally(() => pause(false));
    },
    release: () => undefined,
  };
}
