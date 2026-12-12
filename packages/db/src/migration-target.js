//@ts-check
/** Acquisition and complete physical acceptance for migration entry points. */
import { isThenable } from '@jarenjs/core/function';
import { chain, toPromise, useStatementOnce } from './driver.js';
import { DbCompileError } from './errors.js';
import { readSchema } from './introspect.js';
import { isEngineTable, checkNamespace, ownsName, logicalName, physicalName } from './engine-metadata.js';
import { logicalSql, physicalSql, sameCatalogSql, unspelledName } from './namespace-sql.js';
import { comparableDeclaredSql } from './schema-sql.js';
import { canonicalizeJson } from '@jarenjs/json/canonical';
import { isJsonObject } from '@jarenjs/core/object';
import { afterThreadWriters, waitBeforeWriting, writeLockFree } from './thread-writers.js';

const migrationOwners = new WeakMap();
/** Preserve borrowed-handle identity through an exclusively owned facade.
 * @param {any} connection @returns {any} */
export const migrationOwnerOf = (connection) => migrationOwners.get(connection) ?? connection;
/** The connections a run opened whose session must not go back to a pool. */
const discarded = new WeakSet();
/** Close the connection a run opened (`connection`, or its facade) by
 * discarding its session: one that may still hold a session lock the run
 * could not release. @param {any} connection */
export const discardAtClose = (connection) => { discarded.add(migrationOwnerOf(connection)); };

/**
 * Have the transactions of a connection a run opened wait for another
 * store's transaction of this thread that holds the file's write lock,
 * without holding the thread that transaction needs to go on: only where
 * the connection waits for a busy file on the thread (Node's and Bun's),
 * and its driver names the file. Past the busy timeout the run is refused,
 * busy, as its own wait for the lock would have been.
 * @param {any} driver @param {any} connection @param {number} busyTimeout
 * @returns {any} value-or-promise
 */
function waitForThreadWriters(driver, connection, busyTimeout) {
  if (connection.synchronous !== true || typeof driver.databaseIdentity !== 'function') return null;
  return chain(driver.databaseIdentity(connection), (/** @type {string | null} */ file) => {
    if (file === null || file === undefined) return;
    waitBeforeWriting(connection, (scope, start) => afterThreadWriters(file, connection, () => writeLockFree(scope, busyTimeout), busyTimeout, start, (names) => {
      throw Object.assign(new DbCompileError('JD0023', `the database is busy or locked: the run waited ${busyTimeout} ms for `
        + `${names.join(' and ')} on the same file in this thread, which held the write lock all that time — a transaction that `
        + 'awaits this run waits for itself'), { class: 'busy', retryable: true });
    }));
  });
}

/** Catalog-local names include their owner; column/policy names can repeat.
 * @param {any} object @returns {string} */
export function physicalObjectKey(object) {
  return object.schema === undefined ? `${object.type}:${object.name}`
    : JSON.stringify([object.schema, object.type, object.owner, object.name]);
}

/**
 * An owned SQLite connection enforces foreign keys whatever its binding's
 * default: node:sqlite switches them on, bun:sqlite and a wasm build leave
 * them off, and a migration's cascade must mean what the schema declares on
 * every driver — a delete under Bun would leave the orphan Node removes.
 * The setting belongs outside any transaction, so it is made once, at open,
 * and read back. A borrowed connection keeps its caller's setting; the
 * foreign-key check each link ends with refuses what it would leave behind.
 * @param {any} connection @returns {any} value-or-promise
 */
function enforceForeignKeys(connection) {
  const dialect = connection.dialect;
  if (dialect?.capabilities?.foreignKeysAlwaysOn === true || typeof dialect?.pragma?.foreignKeys !== 'function') return null;
  return chain(connection.exec(dialect.pragma.foreignKeys(true)), () =>
    useStatementOnce(connection, dialect.introspect.pragma('foreign_keys'), (statement) => chain(statement.get([]), (row) => {
      if (Number(row?.foreign_keys) !== 1)
        throw new DbCompileError('JD0021', 'the migration connection could not switch foreign-key enforcement on');
    })));
}

/** The two ownership forms a migration target takes: owned `{ driver, path?,
 * busyTimeout? }` or borrowed `{ connection }`, never a mix; either may name
 * the store `namespace` whose history it reads and writes. A target of
 * neither form, or with a namespace outside its grammar, has no promise
 * boundary to answer through, so it is a `TypeError`, thrown before anything
 * else about the call is read.
 * @param {any} target @returns {void} */
export function checkMigrationTarget(target) {
  if (!target || typeof target !== 'object' || (target.connection !== undefined
    ? target.driver !== undefined || target.path !== undefined || target.busyTimeout !== undefined
      || typeof target.connection?.prepare !== 'function' || typeof target.connection?.transaction !== 'function'
    : typeof target.driver?.open !== 'function'))
    throw new TypeError('migration target needs { driver, path? } or { connection }');
  checkNamespace(target.namespace, "migration target option 'namespace'");
}

/** Keep synchronous borrowed work synchronous; close only acquired resources.
 * Cleanup failures retain the original failure as well as the close failure.
 * An owned connection enforces foreign keys before anything runs on it.
 * An owned target always answers a promise: a driver whose `open()` answers
 * synchronously runs the whole chain synchronously, so a refusal it meets, or
 * an `open()` that throws, is turned into the rejection the target promises.
 * @param {any} target @param {(connection:any)=>any} run @returns {any} */
export function withMigrationConnection(target, run) {
  checkMigrationTarget(target);
  const borrowed = target.connection !== undefined;
  const ownedRun = (connection) => connection.dialect?.migration && typeof connection.exclusively === 'function'
    ? connection.exclusively((scope) => {
      const facade = { ...connection, ...scope, mustQueue: false, exclusively: undefined };
      migrationOwners.set(facade, migrationOwnerOf(connection));
      return run(facade);
    }, 'a migration')
    : run(connection);
  if (borrowed) return ownedRun(target.connection);
  const busyTimeout = target.busyTimeout ?? 5000;
  try {
    return toPromise(chain(target.driver.open(target.path ?? ':memory:', { timeout: busyTimeout }), (connection) => {
      const close = () => connection.close(discarded.has(connection) ? { discard: true } : undefined);
      const finish = (value) => chain(close(), () => value);
      const fail = (error) => {
        const both = (closeError) => { throw new AggregateError([error, closeError], 'migration failed and its connection could not close', { cause: error }); };
        let closed;
        try { closed = close(); }
        catch (closeError) { return both(closeError); }
        if (isThenable(closed)) return closed.then(() => { throw error; }, both);
        throw error;
      };
      let result;
      try {
        result = chain(enforceForeignKeys(connection), () =>
          chain(waitForThreadWriters(target.driver, connection, busyTimeout), () => ownedRun(connection)));
      }
      catch (error) { return fail(error); }
      return isThenable(result) ? result.then(finish, fail) : finish(result);
    }));
  }
  catch (error) { return Promise.reject(error); }
}

/** SQLite supplies the main database's canonical filename; private in-memory
 * databases have no filename and cannot be identified by an empty string.
 * @param {any} connection @returns {any} value-or-promise of string or null */
export function sqliteDatabasePath(connection) {
  return useStatementOnce(connection, connection.dialect.introspect.pragma('database_list'), (statement) =>
    chain(statement.all([]), (rows) => rows.find((row) => row.name === 'main')?.file || null));
}

/** Reject an alias before any shadow callback or replay statement can write.
 * Native bindings identify files by device/inode; injected SQLite drivers may
 * supply the same hook, with the engine's canonical filename as the fallback.
 * @param {any} primary @param {any} shadow @param {any} driver
 * @param {boolean} [independentDatabase] @returns {any} */
export function verifyShadowOwnership(primary, shadow, driver, independentDatabase = false) {
  if (primary.dialect.migration?.identity) {
    if (primary.dialect.name !== shadow.dialect.name)
      throw new DbCompileError('JD0021', 'shadow replay requires the same database dialect');
    const identify = (connection) => useStatementOnce(connection, connection.dialect.migration.identity, (s) => s.get([]));
    return chain(identify(primary), (source) => chain(identify(shadow), (target) => {
      const keys = independentDatabase ? ['database', 'address', 'port'] : ['database', 'address', 'port', 'schema'];
      if (keys.every((key) => source[key] === target[key]))
        throw new DbCompileError('JD0021', 'shadow replay requires independent database ownership');
    }));
  }
  if (primary.dialect.name !== 'sqlite' || shadow.dialect.name !== 'sqlite') return null;
  const identify = typeof driver.databaseIdentity === 'function'
    ? (connection) => driver.databaseIdentity(connection) : sqliteDatabasePath;
  return chain(identify(primary), (source) => chain(identify(shadow), (target) => {
    if (source !== null && source !== undefined && source === target)
      throw new DbCompileError('JD0021', 'shadow replay needs a different database from the primary');
  }));
}

/** Validate a complete owned-program inventory. Omitted tables are derived from
 * object owners; explicit absent table names express reviewed drops.
 * @param {any} target @returns {any} */
export function physicalTargetOf(target) {
  const fail = () => { throw new DbCompileError('JD0021', 'physicalTarget requires complete objects and optional owned tables'); };
  if (target?.dialect === 'postgres') {
    if (typeof target.schema !== 'string' || !target.schema || !Array.isArray(target.catalog)
      || Object.keys(target).some((key) => !['dialect', 'schema', 'catalog'].includes(key))) fail();
    const names = new Set();
    for (const object of target.catalog) {
      if (!object || object.schema !== target.schema
        || Object.keys(object).some((key) => !['schema', 'type', 'name', 'owner', 'sql', 'metadata'].includes(key))
        || ['type', 'name', 'owner'].some((key) => typeof object[key] !== 'string' || !object[key])
        || object.sql !== null && typeof object.sql !== 'string'
        || !isJsonObject(object.metadata)
        || isEngineTable(object.owner) || isEngineTable(object.name)) fail();
      const key = physicalObjectKey(object);
      if (names.has(key)) fail();
      names.add(key);
    }
    canonicalizeJson(target);
    return structuredClone(target);
  }
  if (!target || typeof target !== 'object' || !Array.isArray(target.objects)
    || Object.keys(target).some((k) => !['objects', 'tables'].includes(k))) fail();
  const names = new Set();
  const objects = target.objects.map((object) => {
    if (!object || !['table', 'view', 'index', 'trigger'].includes(object.type)
      || typeof object.name !== 'string' || !object.name || typeof object.owner !== 'string' || !object.owner
      || typeof object.sql !== 'string' || isEngineTable(object.name) || isEngineTable(object.owner)
      || names.has(`${object.type}:${object.name}`)) fail();
    names.add(`${object.type}:${object.name}`);
    return { type: object.type, name: object.name, owner: object.owner,
      sql: comparableDeclaredSql(object.sql) };
  });
  const tables = target.tables ?? [...new Set(objects.map((o) => o.owner))];
  if (!Array.isArray(tables) || new Set(tables).size !== tables.length
    || tables.some((t) => typeof t !== 'string' || !t || isEngineTable(t))
    || objects.some((o) => !tables.includes(o.owner))) fail();
  if (objects.some((o) => ['index', 'trigger'].includes(o.type)
    && !objects.some((t) => ['table', 'view'].includes(t.type) && t.name === o.owner))) fail();
  return { objects, tables };
}

/**
 * A store namespace's own objects on SQLite, as a physical plan inventories
 * them and its target compares them: every table, view, index and trigger of
 * a table behind the namespace's prefix (never the engine's), by its logical
 * name and its table's, with the text the catalog holds (`held`) and that
 * text under its logical names (`sql`, {@link logicalSql}), in catalog order.
 * An index or trigger of such a table whose own name is not behind the
 * prefix is none of the namespace's objects, and is answered apart
 * (`misnamed`, as the catalog names it): its name is the default namespace's.
 * @param {any} connection @param {string} namespace
 * @returns {any} value-or-promise of `{ objects: any[], misnamed: any[] }`
 */
export function namespaceObjectsOf(connection, namespace) {
  return useStatementOnce(connection, connection.dialect.introspect.objects(), (statement) => chain(statement.all([]), (rows) => {
    const objects = [], misnamed = [];
    for (const row of rows) {
      const name = String(row.name), owner = String(row.owner), sql = row.sql ?? null;
      if (isEngineTable(name) || isEngineTable(owner) || !ownsName(namespace, owner)) continue;
      if (!ownsName(namespace, name)) misnamed.push({ type: String(row.type), name, owner: logicalName(namespace, owner) });
      else objects.push({ type: String(row.type), name: logicalName(namespace, name), owner: logicalName(namespace, owner),
        sql: sql === null ? null : logicalSql(namespace, String(sql)), held: sql === null ? null : String(sql) });
    }
    return { objects, misnamed };
  }));
}

/** Why an object of a namespace's table is none of the namespace's: its own name is not behind the prefix.
 * @param {string} namespace @param {{ type: string, name: string, owner: string }} object @returns {string} */
const misnamedObject = (namespace, object) => `${object.type}:${object.name} of table '${object.owner}' is not named behind `
  + `namespace '${namespace}' ('${physicalName(namespace, object.name)}')`;

/** Whether a namespace holds a saved object: its type, logical name and table, and its text as the
 * namespace spells its names ({@link sameCatalogSql}).
 * @param {string} namespace @param {any} saved @param {any} held @param {(sql: string) => string} [normalize] */
const holdsObject = (namespace, saved, held, normalize = undefined) => saved.type === held.type && saved.name === held.name
  && saved.owner === held.owner && (saved.sql === null || held.held === null ? saved.sql === held.held
  : sameCatalogSql(namespace, saved.sql, held.held, normalize));

/** Index only an unambiguous inventory. A repeated key must never hide an
 * earlier row, even when both definitions agree.
 * @param {any[]} objects @returns {Map<string, any>} */
function physicalObjectsByKey(objects) {
  const byKey = new Map();
  for (const object of objects) {
    const key = physicalObjectKey(object);
    if (byKey.has(key)) throw new DbCompileError('JD0021', `duplicate physical object ${key}`);
    byKey.set(key, object);
  }
  return byKey;
}

/**
 * Compare every native object under its reviewed key. PostgreSQL orders the
 * catalog by physical names, so a namespace's hashed rule names can reverse
 * two rows without changing either object under its logical name.
 * @param {any[]} catalog @param {any[]} wanted
 * @returns {string | null}
 */
export function nativeCatalogDifference(catalog, wanted) {
  const actual = physicalObjectsByKey(catalog);
  for (const object of wanted) {
    const key = physicalObjectKey(object), have = actual.get(key);
    if (!have) return `missing ${key}`;
    if (canonicalizeJson(object) !== canonicalizeJson(have)) return `different ${key}`;
    actual.delete(key);
  }
  return actual.size ? `unexpected ${actual.keys().next().value}` : null;
}

/** One acceptance owner for apply, repeated startup and status. Exact quoted
 * programs and physical column order remain significant; unrelated tables stay
 * outside the reviewed ownership set. In a store `namespace` the target's
 * objects are its logical ones: each is compared with the namespace's object
 * of that name, by the text it holds, the namespace's names aside
 * ({@link namespaceObjectsOf}).
 * @param {any} connection @param {any} target @param {string} [namespace] @returns {any} */
export function comparePhysicalTarget(connection, target, namespace = undefined) {
  const wanted = physicalTargetOf(target);
  if (wanted.dialect !== undefined) {
    if (connection.dialect.name !== wanted.dialect || connection.dialect.schema !== wanted.schema)
      throw new DbCompileError('JD0021', 'native physical target must match the driver-owned dialect and schema');
    // a namespace's target is its inventory under its logical names
    const read = namespace === undefined ? chain(readSchema(connection), (schema) => schema.catalog) : preservationSchemaOf(connection, namespace);
    return chain(read, (/** @type {any[]} */ catalog) => nativeCatalogDifference(catalog, wanted.catalog));
  }
  if (connection.dialect.name !== 'sqlite') throw new DbCompileError('JD0021', 'native physical targets require their complete catalog');
  const selection = [...new Set([...wanted.tables, ...wanted.objects.map((o) => o.name)])];
  if (namespace !== undefined) {
    const selected = new Set(selection);
    return chain(namespaceObjectsOf(connection, namespace), ({ objects, misnamed }) => {
      const stray = misnamed.find((/** @type {any} */ object) => selected.has(object.owner));
      if (stray !== undefined) return misnamedObject(namespace, stray);
      const actual = new Map(objects.filter((/** @type {any} */ o) => selected.has(o.owner) || selected.has(o.name))
        .map((/** @type {any} */ o) => [`${o.type}:${o.name}`, o]));
      for (const object of wanted.objects) {
        const key = `${object.type}:${object.name}`, have = actual.get(key);
        if (!have) return `missing ${key}`;
        if (!holdsObject(namespace, object, have, comparableDeclaredSql)) return `different ${key}`;
        actual.delete(key);
      }
      return actual.size ? `unexpected ${actual.keys().next().value}` : null;
    });
  }
  return chain(readSchema(connection, { tables: selection }), (schema) => {
    const actual = new Map(schema.objects.map((o) => [`${o.type}:${o.name}`, o]));
    for (const object of wanted.objects) {
      const key = `${object.type}:${object.name}`, have = actual.get(key);
      if (!have) return `missing ${key}`;
      if (object.owner !== have.owner || object.sql !== comparableDeclaredSql(have.sql)) return `different ${key}`;
      actual.delete(key);
    }
    return actual.size ? `unexpected ${actual.keys().next().value}` : null;
  });
}

/** Read the effective transaction view before a migration/adoption can write.
 * A stronger snapshot cannot observe a competing commit after waiting for the
 * writer lock. The caller's isolation is never changed implicitly.
 * @param {any} connection @returns {any} */
export function migrationWriterSettings(connection, check = undefined) {
  const strategy = connection.dialect.migration;
  if (!strategy) { check?.(); return null; }
  return useStatementOnce(connection, strategy.settings, (statement) => chain(statement.get([]), (settings) => {
    check?.();
    if (settings?.isolation !== 'read committed')
      throw new DbCompileError('JD0021', 'migration and adoption writers require effective PostgreSQL READ COMMITTED; provide a dedicated read-committed connection or transaction scope');
    if (settings.strings !== 'on' || !settings.lock_timeout || settings.lock_timeout === '0')
      throw new DbCompileError('JD0021', 'native migrations require standard_conforming_strings and a finite nonzero lock_timeout');
    return settings;
  }));
}

/** Acquire the transaction-scoped backend lock only with a fresh-read view.
 * @param {any} connection @returns {any} */
export function lockMigration(connection, check = undefined) {
  const strategy = connection.dialect.migration;
  if (!strategy) { check?.(); return null; }
  return chain(migrationWriterSettings(connection, check), () =>
    useStatementOnce(connection, strategy.lock, (lock) => chain(lock.get([]), (value) => { check?.(); return value; })));
}

/** Preservation compares exact source programs, including whitespace in SQL literals.
 * A store `namespace`'s source is its own objects under their logical names
 * ({@link namespaceObjectsOf}), so the plan names no namespace; an object it
 * cannot spell so is refused (`JD0021`): an index or trigger of its tables
 * not named behind its prefix, and text that names an object outside the
 * namespace or keeps a name behind the prefix where no object is named.
 * @param {any} connection @param {string} [namespace] @returns {any} */
export function preservationSchemaOf(connection, namespace = undefined) {
  if (namespace !== undefined && connection.dialect.migration) return nativeNamespaceSchemaOf(connection, namespace);
  if (namespace !== undefined) {
    return chain(namespaceObjectsOf(connection, namespace), ({ objects, misnamed }) => {
      if (misnamed.length > 0)
        throw new DbCompileError('JD0021', `the namespace's source cannot be read under its logical names: ${misnamedObject(namespace, misnamed[0])}`);
      return objects.map((/** @type {any} */ object) => {
        const name = object.held === null ? null : unspelledName(namespace, object.held);
        if (name !== null) {
          throw new DbCompileError('JD0021', `the namespace's source cannot be read under its logical names: ${object.type}:${object.name} `
            + `names '${name}', ${name === '(unreadable)' ? 'text the scanner cannot read' : `which namespace '${namespace}' does not spell as one of its objects`}`);
        }
        return { type: object.type, name: object.name, owner: object.owner, sql: object.sql };
      });
    });
  }
  return chain(readSchema(connection), (schema) => (schema.catalog ?? schema.objects)
    .filter((object) => !isEngineTable(object.name) && !isEngineTable(object.owner)));
}

/**
 * A store namespace's objects in a native catalog inventory (PostgreSQL),
 * under their logical names (the dialect's `introspect.namespaceCatalog`): what a
 * preservation plan in the namespace records and what its run compares,
 * exactly, as the default namespace's inventory is compared. An object of
 * the namespace's tables PostgreSQL names schema-wide without the prefix,
 * and two objects one logical key would name, are refused (`JD0021`).
 * @param {any} connection @param {string} namespace @returns {any}
 */
function nativeNamespaceSchemaOf(connection, namespace) {
  return useStatementOnce(connection, connection.dialect.introspect.catalog(), (statement) => chain(statement.all([]), (rows) => {
    const native = rows.map((/** @type {any} */ row) => ({ type: String(row.type), name: String(row.name), owner: String(row.owner),
      schema: String(row.schema), sql: row.sql ?? null, metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata }));
    const { objects, misnamed } = connection.dialect.introspect.namespaceCatalog(connection.dialect, namespace, native);
    if (misnamed.length > 0)
      throw new DbCompileError('JD0021', `the namespace's source cannot be read under its logical names: ${misnamedObject(namespace, misnamed[0])}`);
    const keys = new Set();
    for (const object of objects) {
      const key = physicalObjectKey(object);
      if (keys.has(key))
        throw new DbCompileError('JD0021', `the namespace's source cannot be read under its logical names: two objects read as ${object.type}:${object.name} of '${object.owner}'`);
      keys.add(key);
    }
    return objects;
  }));
}

/**
 * {@link sourceDifference} in a store namespace: by the objects' logical
 * keys, each held object compared as the namespace spells its names.
 * @param {string} namespace @param {any[]} actual - {@link namespaceObjectsOf}'s objects
 * @param {any[]} misnamed @param {any[]} source @returns {string | null}
 */
function namespaceSourceDifference(namespace, actual, misnamed, source) {
  if (misnamed.length > 0) return misnamedObject(namespace, misnamed[0]);
  if (actual.length === source.length && source.every((object, i) => holdsObject(namespace, object, actual[i]))) return null;
  const held = new Map(actual.map((object) => [physicalObjectKey(object), object]));
  for (const object of source) {
    const key = physicalObjectKey(object), have = held.get(key);
    if (have === undefined) return `${key} is missing`;
    if (!holdsObject(namespace, object, have)) return `${key} differs`;
    held.delete(key);
  }
  const extra = held.keys().next();
  return extra.done ? 'its objects are listed in another order' : `${extra.value} is not in the plan`;
}

/**
 * The first object by which a schema read differs from a plan's source
 * inventory, by its key ({@link physicalObjectKey}): one the plan holds that
 * the schema has not (`index:item_name is missing`), one both hold that
 * differs (`table:item differs`), or one the schema holds that the plan has
 * not (`index:x is not in the plan`).
 * @param {any[]} actual @param {any[]} source @returns {string}
 */
function sourceDifference(actual, source) {
  const held = new Map(actual.map((object) => [physicalObjectKey(object), object]));
  for (const object of source) {
    const key = physicalObjectKey(object), have = held.get(key);
    if (have === undefined) return `${key} is missing`;
    if (canonicalizeJson(have) !== canonicalizeJson(object)) return `${key} differs`;
    held.delete(key);
  }
  const extra = held.keys().next();
  return extra.done ? 'its objects are listed in another order' : `${extra.value} is not in the plan`;
}

/** Verify source identity before destructive steps, and every preserved object
 * and fact before publication. The migration transaction owns all these reads.
 * In a store `namespace` the plan's objects, its scope and its dispositions
 * are the namespace's logical ones, compared with the namespace's objects as
 * it spells their names ({@link namespaceObjectsOf}), and each assertion runs
 * over the namespace's tables ({@link physicalSql}).
 * @param {any} connection @param {any} physical @param {boolean} after
 * @param {any[]} [allocations] @param {string} [namespace] @returns {any} */
export function verifyPreservation(connection, physical, after, allocations = [], namespace = undefined) {
  // a native catalog's namespace reads under its logical names and compares as the default namespace does
  const exact = namespace === undefined || !!connection.dialect.migration;
  const read = exact ? chain(preservationSchemaOf(connection, namespace), (whole) => ({ whole, misnamed: [] }))
    : chain(namespaceObjectsOf(connection, namespace), ({ objects, misnamed }) => ({ whole: objects, misnamed }));
  return chain(read, ({ whole, misnamed }) => {
    // a scoped plan sees its own tables and their programs; an unrelated
    // table another installation keeps is none of its business
    const inScope = (/** @type {any} */ object) => physical.scope === undefined || physical.scope.tables.includes(object.owner);
    const actual = whole.filter(inScope);
    if (!after) {
      const difference = exact
        ? (canonicalizeJson(actual) === canonicalizeJson(physical.source) ? null : sourceDifference(actual, physical.source))
        : namespaceSourceDifference(namespace, actual, misnamed.filter(inScope), physical.source);
      if (difference !== null)
        throw new DbCompileError('JD0020', `the physical source schema changed after the plan was prepared: ${difference}`);
    }
    if (after) {
      // Index the complete live inventory once per step.
      const byKey = physicalObjectsByKey(actual);
      for (const object of physical.source) {
        const key = physicalObjectKey(object);
        const current = byKey.get(key);
        const kept = exact ? canonicalizeJson(current ?? null) === canonicalizeJson(object)
          : current !== undefined && holdsObject(namespace, object, current);
        if (physical.dispositions[key] === 'preserve' && !kept)
          throw new DbCompileError('JD0023', `preserved object '${key}' was changed or lost`);
        if (physical.dispositions[key] === 'drop' && current) throw new DbCompileError('JD0023', `declared drop '${key}' remains`);
      }
    }
    const next = (i) => i >= physical.assertions.length ? null
      : chain(useStatementOnce(connection, physicalSql(namespace, physical.assertions[i].sql),
        (s) => s.all(physical.assertions[i].params ?? []), { readOnly: true }), (rows) => {
        if (canonicalizeJson(rows) !== canonicalizeJson(physical.assertions[i].expected))
          throw new DbCompileError('JD0023', `preservation assertion ${i} disagrees ${after ? 'after' : 'before'} migration`);
        return next(i + 1);
      });
    return chain(next(0), () => {
      const sequences = connection.dialect.migration?.sequence
        ? physical.source.filter((object) => object.type === 'sequence' && physical.dispositions[physicalObjectKey(object)] === 'preserve') : [];
      const observed = [];
      const read = (i) => {
        if (i === sequences.length) return observed;
        const object = sequences[i];
        if (object.metadata.cycle) throw new DbCompileError('JD0021', 'cyclic sequence allocation requires an explicit replacement policy');
        const held = namespace === undefined ? object : { ...object, name: physicalName(namespace, object.name) };
        return chain(useStatementOnce(connection, connection.dialect.migration.sequence(held), (s) => s.get([])), (state) => {
          if (after) {
            const before = allocations[i];
            const direction = BigInt(object.metadata.increment) > 0n ? 1n : -1n;
            if (!before || (BigInt(state.value) - BigInt(before.value)) * direction < 0n
              || state.value === before.value && before.called === 'true' && state.called !== 'true')
              throw new DbCompileError('JD0023', `preserved sequence '${physicalObjectKey(object)}' allocation moved backwards`);
          }
          observed.push(state);
          return read(i + 1);
        });
      };
      return read(0);
    });
  });
}

/** Validate serialized preservation independently of the step runner.
 * @param {any} physical @param {any} dialect @returns {void} */
export function checkPhysicalPreservation(physical, dialect) {
  if (physical === undefined) return;
  const fail = () => { throw new DbCompileError('JD0021', 'invalid physical source, dispositions, assertions or steps'); };
  if (!physical || !Array.isArray(physical.source) || !physical.dispositions || !Array.isArray(physical.assertions)) fail();
  if (physical.target !== undefined) physicalTargetOf(physical.target);
  if (physical.scope !== undefined) {
    const tables = physical.scope?.tables;
    if (!isJsonObject(physical.scope)
      || Object.keys(physical.scope).some((key) => key !== 'tables') || !Array.isArray(tables) || tables.length === 0
      || new Set(tables).size !== tables.length || tables.some((table) => typeof table !== 'string' || table === '' || isEngineTable(table)))
      throw new DbCompileError('JD0027', 'a physical scope is { tables: [...] }, a non-empty list of distinct table names');
    if (physical.dialect !== undefined)
      throw new DbCompileError('JD0021', 'a physical scope is qualified on SQLite; a PostgreSQL plan inventories its schema whole');
    const outside = physical.source.find((object) => !tables.includes(object?.owner));
    if (outside !== undefined)
      throw new DbCompileError('JD0027', `the scoped source holds '${physicalObjectKey(outside)}', which belongs to no table of its scope`);
  }
  if (physical.dialect !== undefined) {
    if (physical.dialect !== dialect?.name || physical.schema !== dialect.schema
      || physical.target?.dialect !== physical.dialect || physical.target?.schema !== physical.schema) fail();
    physicalTargetOf({ dialect: physical.dialect, schema: physical.schema, catalog: physical.source });
    if ([...physical.source, ...physical.target.catalog].some((object) =>
      object.type === 'table' && object.metadata.kind === 'f'
      || object.type === 'function' && !['f', 'p'].includes(object.metadata.kind)))
      throw new DbCompileError('JD0021', 'native preservation does not qualify foreign tables, aggregates or window-function definitions');
  }
  const keys = physical.source.map((object) => {
    if (!object || typeof object.name !== 'string' || physical.dialect === undefined && !['table', 'view', 'index', 'trigger'].includes(object.type)) fail();
    return physicalObjectKey(object);
  });
  const sourceKeys = new Set(keys);
  if (sourceKeys.size !== keys.length || Object.keys(physical.dispositions).some((key) => !sourceKeys.has(key))
    || keys.some((key) => !['preserve', 'replace', 'drop'].includes(physical.dispositions[key]))) fail();
  for (const assertion of physical.assertions)
    if (!assertion || typeof assertion.sql !== 'string' || !/^SELECT\b/i.test(assertion.sql.trim())
      || !Array.isArray(assertion.expected) || (assertion.params !== undefined && !Array.isArray(assertion.params))) fail();
}
