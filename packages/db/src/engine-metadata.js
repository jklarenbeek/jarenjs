//@ts-check
/** Inert metadata: inspecting a schema must not load its runtime owners. */
import { hashContent, utf8ByteLength } from '@jarenjs/core/string';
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
/** The owner lease: one row naming the store that owns the file (the database lease). */
export const OWNER_TABLE = '_jaren_owner';
/** The migration notice: one row a migration run that gives notice writes before its first link. */
export const FENCE_TABLE = '_jaren_fence';
/** Tables excluded from model adoption and schema drift comparisons: the default namespace's. */
export const ENGINE_TABLES = new Set([HISTORY_TABLE, MIGRATION_IDENTITY_TABLE, CHANGES_TABLE, CHANGES_STATE_TABLE,
  JOBS_TABLE, JOB_CHECKPOINTS_TABLE, JOB_SCHEDULES_TABLE, OWNER_TABLE, FENCE_TABLE, ...Object.values(REPLICATION_TABLES)]);

/** The grammar of a store namespace: lower-case ASCII words joined by single underscores. */
export const NAMESPACE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** The dialects a store namespace names its tables on. */
export const NAMESPACE_DIALECTS = new Set(['sqlite', 'postgres']);

/**
 * @typedef {{
 *   namespace: string | undefined,
 *   history: string, identity: string, changes: string, changesState: string,
 *   jobs: string, jobCheckpoints: string, jobSchedules: string, owner: string, fence: string,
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
 * `<namespace>__<name>`, the owner lease's among them (each namespace's owner
 * holds a lease of its own). Without a namespace every name is the default
 * one ({@link HISTORY_TABLE}, {@link CHANGES_TABLE}, {@link OWNER_TABLE}, …).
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
    jobSchedules: physical(JOB_SCHEDULES_TABLE), owner: physical(OWNER_TABLE), fence: physical(FENCE_TABLE), replication,
  };
  names = Object.freeze({ ...record, engine: Object.freeze(new Set([record.history, record.identity,
    record.changes, record.changesState, record.jobs, record.jobCheckpoints, record.jobSchedules,
    record.owner, record.fence, ...Object.values(replication)])) });
  NAMES.set(namespace, names);
  return names;
}

/** The default namespace's names. */
export const DEFAULT_ENGINE_NAMES = engineNames();

/** The engine tables a namespace prefixes: every one. */
const NAMESPACED = [...ENGINE_TABLES];

/**
 * Whether `name` is one of the engine's own tables, in any namespace: a
 * default name, or a default name behind one `<namespace>__` prefix.
 * @param {unknown} name @returns {boolean}
 */
export function isEngineTable(name) {
  if (typeof name !== 'string') return false;
  if (ENGINE_TABLES.has(name)) return true;
  return NAMESPACED.some((base) => name.length > base.length + 2 && name.endsWith(`__${base}`)
    && NAMESPACE.test(name.slice(0, -base.length - 2)));
}

/**
 * The physical name of an object a namespace owns: `<namespace>__<name>`,
 * or `name` itself in the default namespace. Every table, index, trigger and
 * temporary of a namespace's model takes it, as its bookkeeping does.
 * @param {string | undefined} namespace @param {string} name @returns {string}
 */
export function physicalName(namespace, name) {
  return namespace === undefined ? name : `${namespace}__${name}`;
}

/**
 * The longest prefix of `text` that is whole characters and at most `bytes`
 * bytes of UTF-8 — how an engine that bounds an identifier in bytes clips a
 * name it derives, so no character is split.
 * @param {string} text @param {number} bytes
 * @returns {string}
 */
export function clipToBytes(text, bytes) {
  let kept = '', used = 0;
  for (const character of text) {
    used += utf8ByteLength(character);
    if (used > bytes) break;
    kept += character;
  }
  return kept;
}

/**
 * A name the store composes, as an engine that keeps `limit` bytes of an
 * identifier can hold it: the name itself where it fits, or else clipped at a
 * character boundary beside a short hash of it whole, so two such names never
 * become one as the engine's own truncation would make them. A namespace's
 * prefix on an index named after its table gives the same name whichever is
 * prefixed: `<ns>__<table>_<name>` is one string.
 * @param {string} natural @param {number} limit - `Infinity` where the engine keeps any length
 * @returns {string}
 */
export function boundedName(natural, limit) {
  if (!Number.isFinite(limit) || utf8ByteLength(natural) <= limit) return natural;
  const suffix = `_${hashContent(natural)}`;
  return clipToBytes(natural, limit - suffix.length) + suffix;
}

/**
 * The namespace a physical name is of: the text before its first `__`, ASCII
 * case folded as SQLite compares table names, where that is a namespace id
 * ({@link NAMESPACE}) and a name follows; `undefined` for a name of the
 * default namespace. A namespace id has no `__` of its own, so the first one
 * ends it.
 * @param {string} name @returns {string | undefined}
 */
export function namespaceOfName(name) {
  const at = name.indexOf('__');
  if (at <= 0 || at + 2 >= name.length) return undefined;
  const prefix = name.slice(0, at).replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  return NAMESPACE.test(prefix) ? prefix : undefined;
}

/**
 * The logical name of a physical one in `namespace`: the name without its
 * `<namespace>__` prefix (a name of no such prefix is its own).
 * @param {string | undefined} namespace @param {string} name @returns {string}
 */
export function logicalName(namespace, name) {
  return namespace !== undefined && namespaceOfName(name) === namespace ? name.slice(namespace.length + 2) : name;
}

/**
 * Whether a catalog name is one `namespace` owns. A named namespace owns the
 * names behind its own prefix. The default namespace owns every name that is
 * no namespace's ({@link namespaceOfName}): a model of any namespace is
 * refused a logical name of that form (`JD0004`), so no object of the default
 * namespace is ever named so, and an object named so is another namespace's
 * even before that namespace keeps a table of the engine's.
 * @param {string | undefined} namespace @param {string} name @returns {boolean}
 */
export function ownsName(namespace, name) {
  return namespaceOfName(name) === namespace;
}
