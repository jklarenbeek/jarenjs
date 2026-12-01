//@ts-check
/** Inert metadata: inspecting a schema must not load its runtime owners. */
import { REPLICATION_TABLES } from './replication-tables.js';
/** The grammar of a name the model gives a table, a column, an index, a rule or a function: an ASCII identifier. */
export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Current model document version. */
export const MODEL_VERSION = '0.1';
/** Migration receipt table. */
export const HISTORY_TABLE = '_jaren_migrations';
/** Exact document and full-row migration authority. */
export const MIGRATION_IDENTITY_TABLE = '_jaren_migration_identity';
/** Change ledger table. */
export const CHANGES_TABLE = '_jaren_changes';
/** Change ledger retention state. */
export const CHANGES_STATE_TABLE = '_jaren_changes_state';
/** Durable job queue. */
export const JOBS_TABLE = '_jaren_jobs';
/** Durable job checkpoints. */
export const JOB_CHECKPOINTS_TABLE = '_jaren_job_checkpoints';
/** Recurring job schedules: created by the first schedule a store writes. */
export const JOB_SCHEDULES_TABLE = '_jaren_job_schedules';
/** The owner lease: one row naming the store that owns the file. */
export const OWNER_TABLE = '_jaren_owner';
/** Tables excluded from model adoption and schema drift comparisons: the default namespace's. */
export const ENGINE_TABLES = new Set([HISTORY_TABLE, MIGRATION_IDENTITY_TABLE, CHANGES_TABLE, CHANGES_STATE_TABLE,
  JOBS_TABLE, JOB_CHECKPOINTS_TABLE, JOB_SCHEDULES_TABLE, OWNER_TABLE, ...Object.values(REPLICATION_TABLES)]);

/** The grammar of a store namespace: lower-case ASCII words joined by single underscores. */
export const NAMESPACE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/**
 * @typedef {{
 *   namespace: string | undefined,
 *   history: string, identity: string, changes: string, changesState: string,
 *   jobs: string, jobCheckpoints: string, jobSchedules: string, owner: string,
 *   replication: Readonly<Record<keyof typeof REPLICATION_TABLES, string>>,
 *   engine: ReadonlySet<string>,
 * }} EngineNames
 */

/** The bookkeeping names a namespace owns, one record per namespace. @type {Map<string | undefined, EngineNames>} */
const NAMES = new Map();

/**
 * Refuse a namespace outside {@link NAMESPACE}, or one that is not a string,
 * with a `TypeError` naming the option.
 * @param {unknown} namespace @param {string} [where]
 * @returns {string | undefined}
 */
export function checkNamespace(namespace, where = 'namespace') {
  if (namespace === undefined) return undefined;
  if (typeof namespace !== 'string' || !NAMESPACE.test(namespace))
    throw new TypeError(`${where} must be lower-case ASCII words joined by single underscores `
      + `(${NAMESPACE.source}), not ${typeof namespace === 'string' ? JSON.stringify(namespace) : String(namespace)}`);
  return namespace;
}

/**
 * The names of the engine's own tables in a namespace: each is
 * `<namespace>__<name>`, except the owner lease, which is one per file and
 * keeps its name. Without a namespace every name is the default one
 * ({@link HISTORY_TABLE}, {@link CHANGES_TABLE}, …).
 * @param {string} [namespace] @returns {EngineNames}
 */
export function engineNames(namespace = undefined) {
  checkNamespace(namespace);
  let names = NAMES.get(namespace);
  if (names !== undefined) return names;
  const physical = (/** @type {string} */ name) => namespace === undefined ? name : `${namespace}__${name}`;
  const replication = Object.freeze(/** @type {Record<keyof typeof REPLICATION_TABLES, string>} */ (
    Object.fromEntries(Object.entries(REPLICATION_TABLES).map(([key, name]) => [key, physical(name)]))));
  const record = {
    namespace,
    history: physical(HISTORY_TABLE), identity: physical(MIGRATION_IDENTITY_TABLE),
    changes: physical(CHANGES_TABLE), changesState: physical(CHANGES_STATE_TABLE),
    jobs: physical(JOBS_TABLE), jobCheckpoints: physical(JOB_CHECKPOINTS_TABLE),
    jobSchedules: physical(JOB_SCHEDULES_TABLE), owner: OWNER_TABLE, replication,
  };
  names = Object.freeze({ ...record, engine: Object.freeze(new Set([record.history, record.identity,
    record.changes, record.changesState, record.jobs, record.jobCheckpoints, record.jobSchedules,
    OWNER_TABLE, ...Object.values(replication)])) });
  NAMES.set(namespace, names);
  return names;
}

/** The default namespace's names. */
export const DEFAULT_ENGINE_NAMES = engineNames();

/** The engine tables a namespace prefixes: every one but the owner lease. */
const NAMESPACED = [...ENGINE_TABLES].filter((name) => name !== OWNER_TABLE);

/**
 * Whether `name` is one of the engine's own tables, in any namespace: a
 * default name, or a default name but the owner lease's behind one
 * `<namespace>__` prefix.
 * @param {unknown} name @returns {boolean}
 */
export function isEngineTable(name) {
  if (typeof name !== 'string') return false;
  if (ENGINE_TABLES.has(name)) return true;
  return NAMESPACED.some((base) => name.length > base.length + 2 && name.endsWith(`__${base}`)
    && NAMESPACE.test(name.slice(0, -base.length - 2)));
}
