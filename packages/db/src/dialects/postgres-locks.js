//@ts-check
/**
 * @file The advisory locks of a PostgreSQL store: one family of classes
 * (`0x4A524E__`), each lock's first key, and a second key naming the
 * session's current schema — the store's own once the driver has set its
 * search path. One store's locks of different classes never collide. The
 * writer and owner locks key the schema by its OID, which no two schemas
 * share, so two stores in two schemas never contend for them. A store
 * namespace's own owner lock (`scope: 'namespace'`) is a class of its own,
 * keyed by the hash of the schema's OID and the namespace's name together;
 * the schema's owner lock keeps the schema's own key, and holds every
 * namespace, so a namespace's owner also takes it shared: it waits on no
 * other namespace's owner, and the schema's owner, who takes that lock
 * exclusive, refuses while one holds it, and is refused by them. The
 * migration, capture and jobs locks key it by `hashtext`, a 32-bit hash
 * two schema names can share: a store of an earlier release takes those
 * locks by that key, and two releases migrating one schema must meet on
 * one lock — so two colliding schemas wait for each other there, and
 * nothing worse. POSTGRESQL.md lists every class; a test holds the two
 * equal.
 */

/** Every class the store takes, by what it guards. */
export const POSTGRES_LOCK_CLASSES = Object.freeze({
  /** A native migration run (held for its transaction). */
  migration: 1246907982,
  /** The capture journal's high-water allocation (held for its transaction). */
  capture: 1246907983,
  /** `mode: 'immediate'` — the store's writer lock (held for its transaction). */
  writer: 1246907984,
  /** `owner` — the schema's single owner (held for the store's session); a namespace's own owner holds it shared. */
  owner: 1246907985,
  /** `namespaceOwner` — the single owner of one store namespace of the schema, `scope: 'namespace'` (held for the store's session). */
  namespaceOwner: 1246907986,
  /** The job queue's catalog initialization (held for its transaction). */
  jobs: 1246907990,
  /** `notice` — a store's transaction holds it shared; a migration run that gives notice, exclusive while it migrates. */
  fence: 1246907991,
});

/** The schema by the hash of its name: the key of the classes a store of
 * an earlier release takes too. */
const SCHEMA_HASH_KEY = 'pg_catalog.hashtext(current_schema())';
/** The schema by its OID, shifted into `int4`, the type a two-key lock
 * takes: looked up by exact name, because a cast through `regnamespace`
 * parses the name as an identifier and folds its case. NULL — no lock
 * taken — for a session with no current schema, as the hash is. */
const SCHEMA_OID_KEY = '((SELECT n.oid FROM pg_catalog.pg_namespace n '
  + 'WHERE n.nspname = pg_catalog.current_schema())::int8 - 2147483648)::int4';
/** Each class's second key. @param {number} lockClass */
const schemaKeyOf = (lockClass) => (lockClass === POSTGRES_LOCK_CLASSES.writer
  || lockClass === POSTGRES_LOCK_CLASSES.owner ? SCHEMA_OID_KEY : SCHEMA_HASH_KEY);

/**
 * Take one class's lock for the rest of the transaction, waiting for it
 * under the session's `lock_timeout` (55P03 past it).
 * @param {number} lockClass
 * @returns {string}
 */
export const transactionLock = (lockClass) =>
  `SELECT pg_catalog.pg_advisory_xact_lock(${lockClass}, ${schemaKeyOf(lockClass)})`;

/** The current schema's OID as text, NULL without a current schema. */
const SCHEMA_OID_TEXT = '(SELECT n.oid FROM pg_catalog.pg_namespace n '
  + 'WHERE n.nspname = pg_catalog.current_schema())::text';

/**
 * The second key of a store namespace's owner lock: the hash of the schema's
 * OID and the namespace's name (lower-case words and underscores, so spelled
 * as a literal as it is). Two namespaces' keys can share a hash, as two
 * schema names can share the migration lock's: those two owners then refuse
 * each other — a refusal, never two owners of one namespace. NULL without a
 * current schema.
 * @param {string} namespace @param {string} [name] - the SQL that answers the
 *   namespace's name, in place of the literal
 */
const namespaceKey = (namespace, name = `'${namespace}'`) =>
  `pg_catalog.hashtext(${SCHEMA_OID_TEXT} || ':' || ${name})`;

/** The schema's owner lock (the database lease), as its first and second keys. */
const DEFAULT_OWNER = `${POSTGRES_LOCK_CLASSES.owner}, ${SCHEMA_OID_KEY}`;

/**
 * One owner lock: taken without waiting (`held` false when another session
 * holds it, NULL without a current schema), and released explicitly — a
 * session lock outlives every transaction, and a pooled session outlives the
 * store. A store namespace's takes the schema's owner lock shared first, and
 * gives it back when its own is refused, answering which of the two refused
 * it (`outcome`); its release gives both back, and says released only when
 * both were.
 * @param {number} lockClass @param {string} key @param {string | undefined} namespace
 */
function ownerLock(lockClass, key, namespace) {
  const own = `pg_catalog.pg_try_advisory_lock(${lockClass}, ${key})`;
  // a store namespace's take answers which lock refused it (`outcome`): the
  // schema's owner lock ('database') or its own ('namespace'); each lock is
  // tried once, in the inner select
  const outcome = `CASE WHEN (${SCHEMA_OID_KEY}) IS NULL THEN NULL::text `
    + `WHEN pg_catalog.pg_try_advisory_lock_shared(${DEFAULT_OWNER}) `
    + `THEN (CASE WHEN ${own} THEN 'held' WHEN pg_catalog.pg_advisory_unlock_shared(${DEFAULT_OWNER}) THEN 'namespace' `
    + `ELSE 'namespace' END) ELSE 'database' END`;
  const release = namespace === undefined ? `pg_catalog.pg_advisory_unlock(${lockClass}, ${key})`
    : `(pg_catalog.pg_advisory_unlock(${lockClass}, ${key})::int + pg_catalog.pg_advisory_unlock_shared(${DEFAULT_OWNER})::int) = 2`;
  return {
    kind: 'session',
    namespace,
    acquire: namespace === undefined ? `SELECT ${own} AS held, current_schema() AS schema`
      : `SELECT (t.outcome = 'held') AS held, t.outcome, t.schema FROM (SELECT ${outcome} AS outcome, `
        + 'current_schema() AS schema OFFSET 0) t',
    release: `SELECT ${release} AS released`,
    // where a held store with `check: 'lease'` finds the lock: the second
    // key as pg_locks shows it (unsigned), read once at open on the store's
    // own session, whose current schema is the store's — NULL without one
    locate: `SELECT ((${key})::int8 & 4294967295)::text AS objid, pg_catalog.current_schema() AS schema`,
    /** The backend that holds the lock at that key, read before each call:
     * granted exclusive, in the two-key form, in this database — the shared
     * hold a namespace's owner takes of the default lock is not its owner.
     * @param {string} objid */
    holder: (/** @type {string} */ objid) => `${HELD_LOCKS} AND l.classid = ${lockClass}::oid AND l.objsubid = 2 `
      + `AND l.objid = ${objid}::oid AND l.mode = 'ExclusiveLock'`,
  };
}

/** The granted advisory locks of this database, each with the backend that holds it. */
const HELD_LOCKS = 'SELECT l.pid FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_database d ON d.oid = l.database '
  + "WHERE d.datname = pg_catalog.current_database() AND l.locktype = 'advisory' AND l.granted";

/** Each store namespace's owner lock, once built. @type {Map<string, any>} */
const NAMESPACE_LOCKS = new Map();

/** The schema's owner lock (the database lease), keyed by the schema's OID
 * as before store namespaces had locks of their own; `inNamespace` answers
 * a store namespace's own one. */
export const OWNER_LOCK = Object.freeze({
  ...ownerLock(POSTGRES_LOCK_CLASSES.owner, SCHEMA_OID_KEY, undefined),
  /** @param {string} namespace */
  inNamespace: (namespace) => {
    let lock = NAMESPACE_LOCKS.get(namespace);
    if (lock === undefined) {
      lock = Object.freeze(ownerLock(POSTGRES_LOCK_CLASSES.namespaceOwner, namespaceKey(namespace), namespace));
      NAMESPACE_LOCKS.set(namespace, lock);
    }
    return lock;
  },
  /** The tables of the current schema, whose names say which store namespaces it holds. */
  relations: 'SELECT c.relname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace '
    + "WHERE n.nspname = pg_catalog.current_schema() AND c.relkind IN ('r', 'p')",
  /**
   * Which of the schema's owner lock and the owner locks of `namespaces`
   * are held in the current schema, and by which backend: one row each, its
   * `namespace` NULL for the schema's. @param {string[]} namespaces
   */
  held: (/** @type {string[]} */ namespaces) => {
    const granted = "JOIN pg_catalog.pg_database d ON d.oid = l.database AND d.datname = pg_catalog.current_database() "
      + "WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2 AND l.mode = 'ExclusiveLock'";
    const named = namespaces.length === 0 ? '' : ` UNION ALL SELECT ns.name, l.pid FROM (VALUES ${
      namespaces.map((namespace) => `('${namespace}')`).join(', ')}) AS ns(name), pg_catalog.pg_locks l ${granted} `
      + `AND l.classid = ${POSTGRES_LOCK_CLASSES.namespaceOwner}::oid `
      + `AND l.objid = ((${namespaceKey('', 'ns.name')})::int8 & 4294967295)::oid`;
    return `SELECT NULL::text AS namespace, l.pid FROM pg_catalog.pg_locks l ${granted} `
      + `AND l.classid = ${POSTGRES_LOCK_CLASSES.owner}::oid AND l.objid = ((${SCHEMA_OID_KEY})::int8 & 4294967295)::oid${named}`;
  },
});

/**
 * The migration notice's lock (MODEL-FORMAT §5.4), keyed by the schema's
 * OID and the fence table's name: a transaction of a store opened with
 * `notice` takes it shared as it reads the notice, so a run that gives
 * notice, which takes it exclusive in each link's transaction, waits for
 * every such transaction already open, and those that begin while a link
 * runs wait for it — and then read the notice the run gave. NULL — no lock taken — without a current schema.
 * @param {string} table - the fence table's physical name
 */
export function fenceLock(table) {
  const key = `${POSTGRES_LOCK_CLASSES.fence}, pg_catalog.hashtext(${SCHEMA_OID_TEXT} || ':' || '${table.replaceAll("'", "''")}')`;
  return Object.freeze({
    /** the shared take, as an expression of the notice's read */
    shared: `pg_catalog.pg_advisory_xact_lock_shared(${key})`,
    /** a link's exclusive take, for its transaction, waited for under the session's `lock_timeout` */
    exclusive: `SELECT pg_catalog.pg_advisory_xact_lock(${key})`,
  });
}
