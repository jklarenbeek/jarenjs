//@ts-check
/** Acquisition and complete physical acceptance for migration entry points. */
import { isThenable } from '@jarenjs/core/function';
import { chain, toPromise, useStatementOnce } from './driver.js';
import { DbCompileError } from './errors.js';
import { readSchema } from './introspect.js';
import { isEngineTable, checkNamespace } from './engine-metadata.js';
import { comparableDeclaredSql } from './schema-sql.js';
import { canonicalizeJson } from '@jarenjs/json/canonical';
import { isJsonObject } from '@jarenjs/core/object';

const migrationOwners = new WeakMap();
/** Preserve borrowed-handle identity through an exclusively owned facade.
 * @param {any} connection @returns {any} */
export const migrationOwnerOf = (connection) => migrationOwners.get(connection) ?? connection;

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
  try {
    return toPromise(chain(target.driver.open(target.path ?? ':memory:', { timeout: target.busyTimeout ?? 5000 }), (connection) => {
      const finish = (value) => chain(connection.close(), () => value);
      const fail = (error) => {
        const both = (closeError) => { throw new AggregateError([error, closeError], 'migration failed and its connection could not close', { cause: error }); };
        let closed;
        try { closed = connection.close(); }
        catch (closeError) { return both(closeError); }
        if (isThenable(closed)) return closed.then(() => { throw error; }, both);
        throw error;
      };
      let result;
      try { result = chain(enforceForeignKeys(connection), () => ownedRun(connection)); }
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

/** One acceptance owner for apply, repeated startup and status. Exact quoted
 * programs and physical column order remain significant; unrelated tables stay
 * outside the reviewed ownership set.
 * @param {any} connection @param {any} target @returns {any} */
export function comparePhysicalTarget(connection, target) {
  const wanted = physicalTargetOf(target);
  if (wanted.dialect !== undefined) {
    if (connection.dialect.name !== wanted.dialect || connection.dialect.schema !== wanted.schema)
      throw new DbCompileError('JD0021', 'native physical target must match the driver-owned dialect and schema');
    return chain(readSchema(connection), (schema) => {
      const actual = new Map(schema.catalog.map((object) => [physicalObjectKey(object), object]));
      for (const object of wanted.catalog) {
        const key = physicalObjectKey(object), have = actual.get(key);
        if (!have) return `missing ${key}`;
        if (canonicalizeJson(object) !== canonicalizeJson(have)) return `different ${key}`;
        actual.delete(key);
      }
      return actual.size ? `unexpected ${actual.keys().next().value}` : null;
    });
  }
  if (connection.dialect.name !== 'sqlite') throw new DbCompileError('JD0021', 'native physical targets require their complete catalog');
  const selection = [...new Set([...wanted.tables, ...wanted.objects.map((o) => o.name)])];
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
 * @param {any} connection @returns {any} */
export function preservationSchemaOf(connection) {
  return chain(readSchema(connection), (schema) => (schema.catalog ?? schema.objects)
    .filter((object) => !isEngineTable(object.name) && !isEngineTable(object.owner)));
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
 * @param {any} connection @param {any} physical @param {boolean} after
 * @param {any[]} [allocations] @returns {any} */
export function verifyPreservation(connection, physical, after, allocations = []) {
  return chain(preservationSchemaOf(connection), (whole) => {
    // a scoped plan sees its own tables and their programs; an unrelated
    // table another installation keeps is none of its business
    const actual = physical.scope === undefined ? whole : whole.filter((object) => physical.scope.tables.includes(object.owner));
    if (!after && canonicalizeJson(actual) !== canonicalizeJson(physical.source))
      throw new DbCompileError('JD0020', `the physical source schema changed after the plan was prepared: ${sourceDifference(actual, physical.source)}`);
    if (after) {
      for (const object of physical.source) {
        const key = physicalObjectKey(object);
        const current = actual.find((o) => physicalObjectKey(o) === key);
        if (physical.dispositions[key] === 'preserve' && canonicalizeJson(current ?? null) !== canonicalizeJson(object))
          throw new DbCompileError('JD0023', `preserved object '${key}' was changed or lost`);
        if (physical.dispositions[key] === 'drop' && current) throw new DbCompileError('JD0023', `declared drop '${key}' remains`);
      }
    }
    const next = (i) => i >= physical.assertions.length ? null
      : chain(useStatementOnce(connection, physical.assertions[i].sql,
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
        return chain(useStatementOnce(connection, connection.dialect.migration.sequence(object), (s) => s.get([])), (state) => {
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
  if (new Set(keys).size !== keys.length || Object.keys(physical.dispositions).some((key) => !keys.includes(key))
    || keys.some((key) => !['preserve', 'replace', 'drop'].includes(physical.dispositions[key]))) fail();
  for (const assertion of physical.assertions)
    if (!assertion || typeof assertion.sql !== 'string' || !/^SELECT\b/i.test(assertion.sql.trim())
      || !Array.isArray(assertion.expected) || (assertion.params !== undefined && !Array.isArray(assertion.params))) fail();
}
