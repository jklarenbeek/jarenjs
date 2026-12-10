//@ts-check
/**
 * @file The migration notice (MODEL-FORMAT §5.4): one row a migration run
 * that gives notice writes before its first link, and every store opened
 * with `notice` reads in the background.
 *
 * The row holds an epoch, raised by each run that gives notice, and the
 * time until which that run migrates (0 once it ended). A store records the
 * epoch it opened at, and once a read finds it raised refuses every call
 * for good — its model and what its open read of the tables may no longer be
 * the database's — until it is opened again; an open while a run migrates
 * refuses retryably. The run waits two of the stores' read periods after its
 * announcement before its first link, so a store that reads on time has
 * seen it before anything changes; a store whose reads fell behind reads the
 * row before its next call instead. A store asks nothing of the database per
 * call while its reads are on time.
 */

import { DEFAULT_ENGINE_NAMES } from './engine-metadata.js';
import { chain } from '@jarenjs/core/function';
import { useStatementOnce } from './driver.js';
import { DbCompileError, DbRuntimeError } from './errors.js';

/**
 * The notice's statements on a dialect, over the fence table of a namespace.
 * @param {any} dialect @param {import('./engine-metadata.js').EngineNames} [names]
 */
export function fenceStatements(dialect, names = DEFAULT_ENGINE_NAMES) {
  const q = dialect.quoteIdentifier, table = q(names.fence);
  const integer = dialect.typeFor('integer', 'key');
  /** @type {{ shared: string, exclusive: string } | undefined} */
  const lock = dialect.fenceLock?.(names.fence);
  return {
    table: names.fence,
    create: dialect.ddl.createPlainTable({ table: names.fence, columns: [
      { name: 'slot', type: integer, primaryKey: true },
      { name: 'epoch', type: integer },
      { name: 'migrating_until', type: integer },
    ] }),
    read: `SELECT ${q('epoch')} AS ${q('epoch')}, ${q('migrating_until')} AS ${q('until')} FROM ${table} WHERE ${q('slot')} = 1`,
    // the run's announcement: the epoch raised, and the time it migrates until
    announce: `INSERT INTO ${table} (${q('slot')}, ${q('epoch')}, ${q('migrating_until')}) VALUES (1, 1, ${dialect.parameterRef(1, 'until')}) `
      + `ON CONFLICT (${q('slot')}) DO UPDATE SET ${q('epoch')} = ${table}.${q('epoch')} + 1, `
      + `${q('migrating_until')} = excluded.${q('migrating_until')}`,
    clear: `UPDATE ${table} SET ${q('migrating_until')} = 0 WHERE ${q('slot')} = 1`,
    // a transaction's read: where the engine has the notice's lock, taken
    // shared by the same statement, so the row and the lock are one read
    readShared: lock === undefined ? undefined
      : `SELECT ${q('l')}.${q('locked')} AS ${q('locked')}, ${q('f')}.${q('epoch')} AS ${q('epoch')}, `
        + `${q('f')}.${q('migrating_until')} AS ${q('until')} FROM (SELECT ${lock.shared} AS ${q('locked')}) AS ${q('l')} `
        + `LEFT JOIN ${table} AS ${q('f')} ON ${q('f')}.${q('slot')} = 1`,
    lock,
  };
}

/**
 * The notice as a row reads: the epoch (0 where the table or its row is
 * absent) and the time a run migrates until (0 when none does).
 * @param {any} row @returns {{ epoch: number, until: number }}
 */
export function noticeOf(row) {
  if (row === undefined || row === null) return { epoch: 0, until: 0 };
  return { epoch: Number(row.epoch), until: Number(row.until) };
}

/** Whether a value is a well-formed `notice` option. @param {any} value */
export const isNotice = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every((key) => key === 'everyMs')
  && Number.isSafeInteger(value.everyMs) && value.everyMs >= 10 && value.everyMs <= 60_000;

/**
 * Read a `notice` option — `{ everyMs }`, how often the stores that heed a
 * migration's notice read it: a whole number of milliseconds from 10 to
 * 60,000 (`JD0013` otherwise). `undefined` where it is absent.
 * @param {any} value @param {string} where @returns {number | undefined}
 */
export function readNotice(value, where) {
  if (value === undefined) return undefined;
  if (!isNotice(value))
    throw new DbCompileError('JD0013', `${where} option 'notice' is { everyMs }, a whole number of milliseconds from 10 to 60000`);
  return value.everyMs;
}

/**
 * A store's watch over the notice (`notice: { everyMs }`). `open` reads the
 * epoch the store opens at. `admitted` runs once the gate admitted a call, on
 * its connection: a call outside a transaction reads the row only when the
 * last read that found no run is `everyMs` old or older, and a transaction
 * reads it as it begins — on SQLite that read pins the transaction's
 * snapshot, or its shared lock, before any run's first link; on PostgreSQL
 * it takes the notice's lock shared, which a run takes exclusive. `stale`
 * says whether a call that met a busy file must read the row again before it
 * tries once more. Each answers `undefined` or a promise of it, or throws
 * `JD2107` — for good once the epoch moved; at open, retryably while a run
 * migrates.
 * @param {{ dialect: any, names?: import('./engine-metadata.js').EngineNames,
 *   everyMs: number, now: () => number }} options
 */
export function createNoticeWatch({ dialect, names = DEFAULT_ENGINE_NAMES, everyMs, now }) {
  const statements = fenceStatements(dialect, names);
  /** @type {number | null} the epoch the store opened at */
  let opened = null;
  /** When the last read that found no run under way was taken. */
  let fineAt = -Infinity;
  /** Set once the epoch moved: every later call refuses with it. @type {any} */
  let moved = null;
  /** Whether the fence table was seen: a table is never dropped under a store. */
  let present = false;
  /** @param {any} on @returns {any} the row, or undefined where the table or its row is absent */
  const rowOn = (on, sql) => (present ? useStatementOnce(on, sql, (statement) => statement.get([]))
    : chain(useStatementOnce(on, dialect.introspect.tableExists(), (statement) => statement.get([statements.table])),
      (table) => {
        if (table === undefined) return undefined;
        present = true;
        return useStatementOnce(on, sql, (statement) => statement.get([]));
      }));
  /** @param {any} row */
  const judge = (row) => {
    const { epoch, until } = noticeOf(row);
    const at = now();
    if (opened === null) { opened = epoch; }
    else if (epoch !== opened) {
      throw (moved = Object.assign(new DbRuntimeError('JD2107', `a migration ran since this store opened (notice epoch ${opened}, `
        + `now ${epoch}): its model and what its open read may no longer be the database's — open the store again, `
        + 'which waits for a run still under way'),
      { class: 'error', retryable: false }));
    }
    if (until > at) {
      throw Object.assign(new DbRuntimeError('JD2107', 'a migration that gave notice is under way: this store runs '
        + `nothing until it ends (at the latest ${new Date(until).toISOString()}) — retry the call`),
        { class: 'busy', retryable: true });
    }
    fineAt = at;
    return undefined;
  };
  // a transaction's read where no table holds the notice yet still takes the lock
  const sharedOn = (/** @type {any} */ scope) => (statements.readShared === undefined ? rowOn(scope, statements.read)
    : chain(useStatementOnce(scope, dialect.introspect.tableExists(), (statement) => statement.get([statements.table])),
      (table) => (table === undefined
        ? chain(useStatementOnce(scope, `SELECT ${statements.lock?.shared}`, (statement) => statement.get([])), () => undefined)
        : useStatementOnce(scope, statements.readShared, (statement) => statement.get([])))));
  return {
    everyMs,
    /** @param {any} connection */
    open: (connection) => chain(rowOn(connection, statements.read), judge),
    /** Refuse at once where a read already found the epoch moved; read nothing. */
    refusedForGood: () => { if (moved !== null) throw moved; },
    /** @param {any} scope @param {boolean} inTransaction */
    admitted: (scope, inTransaction) => {
      if (moved !== null) throw moved;
      if (inTransaction) return chain(sharedOn(scope), judge);
      if (now() - fineAt < everyMs) return undefined;
      return chain(rowOn(scope, statements.read), judge);
    },
    /** Whether a call outside a transaction that met a busy file reads the row before it tries again. */
    stale: () => moved !== null || now() - fineAt >= everyMs,
    /** The read such a call makes: `undefined`, or throws `JD2107`. @param {any} connection */
    check: (connection) => chain(rowOn(connection, statements.read), judge),
  };
}