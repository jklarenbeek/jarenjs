//@ts-check
/** Reviewable schema changes guarded by the observed physical schema. */
import { hashContent } from '@jarenjs/core/string';
import { canonicalizeJson } from '@jarenjs/json/canonical';
import { DbCompileError } from './errors.js';
import { defineTable, planTable, schemaChangeSql } from './dialects/sqlite-schema.js';
import { relationalEmitter, relationalIdentifier as q, sql } from './relational.js';
import { sqliteDialect as dialect, sqliteTableMigration } from './dialects/sqlite.js';
import { sqlTokens } from './dialects/check-read.js';
import { isKeyword } from './sql.js';
import { isEngineTable, namespaceOfName, physicalName, logicalName, ownsName, checkNamespace, ruleProgramSuffix } from './engine-metadata.js';
import { logicalSql, physicalSql, unspelledName, qualifiedOwnName } from './namespace-sql.js';
import { withForeignKeySettings } from './foreign-key-scope.js';
import { chain } from './driver.js';
import { isThenable } from '@jarenjs/core/function';
import { withMigrationConnection, physicalTargetOf, preservationSchemaOf, checkPhysicalPreservation,
  verifyPreservation, lockMigration, nativeCatalogDifference } from './migration-target.js';
import { isJsonObject } from '@jarenjs/core/object';

const refuse = (message) => { throw new DbCompileError('JD0021', message); };
const fingerprint = (v) => canonicalizeJson(v);
const schema = (connection) => connection.prepare(sqliteTableMigration.schema()).all([])
  .filter((v) => !isEngineTable(v.name) && !isEngineTable(v.tbl_name)).map((v) => ({ ...v }));
const createdSql = (text) => text.replace(/^CREATE (TABLE|(?:UNIQUE )?INDEX|TRIGGER) IF NOT EXISTS /i, 'CREATE $1 ');
const owned = (objects, table) => objects.filter((o) => o.tbl_name === table).map((o) => [o.type, o.name, o.sql]).sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
const sync = (connection) => {
  if (connection.dialect.name !== 'sqlite' || !connection.synchronous || connection.mustQueue) refuse('table migration requires an available synchronous SQLite connection');
};

/** Refuse a store namespace on an engine whose names it does not move: SQLite and a native catalog (PostgreSQL) move them.
 * @param {any} connection @param {string | undefined} namespace */
const sqliteNamespace = (connection, namespace) => {
  if (namespace !== undefined && connection.dialect.name !== 'sqlite' && !connection.dialect.migration)
    refuse(`a store namespace's tables are named on SQLite and PostgreSQL only, not on ${connection.dialect.name}`);
};

/**
 * A store namespace's own catalog rows, in the shape {@link schema} reads
 * them, under their logical names: each object of a table behind the
 * namespace's prefix, named without it, its text as {@link logicalSql}
 * spells it, so a plan names no namespace and two namespaces holding the
 * same tables plan the same one. An object of such a table that is not
 * itself named behind the prefix, and text naming an object outside the
 * namespace, cannot be read so and are refused. `held` keeps each row's
 * catalog text by its logical `type:name`.
 * @param {any} connection @param {string} namespace
 * @returns {{ rows: any[], held: Map<string, string> }}
 */
function namespaceSchema(connection, namespace) {
  const rows = [], held = new Map();
  const unread = (/** @type {string} */ why) => refuse(`the namespace's source cannot be read under its logical names: ${why}`);
  for (const row of schema(connection)) {
    if (!ownsName(namespace, row.tbl_name)) continue;
    const table = logicalName(namespace, row.tbl_name);
    if (!ownsName(namespace, row.name))
      unread(`${row.type}:${row.name} of table '${table}' is not named behind namespace '${namespace}' ('${physicalName(namespace, row.name)}')`);
    const name = logicalName(namespace, row.name), unspelled = unspelledName(namespace, row.sql);
    if (unspelled !== null) {
      unread(`${row.type}:${name} names '${unspelled}', ${unspelled === '(unreadable)' ? 'text the scanner cannot read'
        : `which namespace '${namespace}' does not spell as one of its objects`}`);
    }
    rows.push({ type: row.type, name, tbl_name: table, sql: logicalSql(namespace, row.sql) });
    held.set(`${row.type}:${name}`, row.sql);
  }
  return { rows, held };
}

/** The planner's own inputs a namespace's plan records beside it, the id and the namespace aside. @param {any} options */
const inputsOf = (options) => Object.fromEntries(Object.entries(options)
  .filter(([key, value]) => key !== 'id' && key !== 'namespace' && value !== undefined).map(([key, value]) => [key, structuredClone(value)]));

/** Connection settings that govern the meaning of an additive/drop/rename plan. */
function schemaSettings(connection) {
  return ['foreign_keys', 'legacy_alter_table', 'schema_version'].map((name) =>
    connection.prepare(dialect.introspect.pragma(name)).get([])[name]);
}

/** Review one native main-schema change without changing the database.
 * Plans describe one source snapshot; callers own durable migration receipts.
 * @param {any} connection @param {any} operation */
export function planSchemaChange(connection, operation) {
  if (connection.dialect.migration) {
    if (!operation || operation.op !== 'native' || typeof operation.sql !== 'string' || !operation.sql
      || Object.keys(operation).some((key) => !['op', 'table', 'sql', 'target', 'dispositions', 'assertions'].includes(key)))
      refuse('native schema changes require reviewed SQL, target and dispositions');
    return chain(planTableMigration(connection, operation.target, {
      id: `schema_${hashContent(operation.sql)}`, table: operation.table, statements: [operation.sql],
      dispositions: operation.dispositions, assertions: operation.assertions,
    }), (plan) => {
      const { checksum: _checksum, ...body } = plan;
      const result = { ...body, operation: structuredClone(operation), sql: operation.sql };
      return { ...result, checksum: fingerprint(result) };
    });
  }
  sync(connection);
  const text = schemaChangeSql(operation);
  const body = { version: 1, operation: structuredClone(operation), sql: text,
    source: schema(connection), settings: schemaSettings(connection) };
  return { ...body, checksum: fingerprint({ ...body, operation: text }) };
}

/** Apply a reviewed native change atomically, refusing schema/settings drift.
 * Replan after any schema change; only explicit drop ifExists handles absence.
 * @param {any} connection @param {ReturnType<typeof planSchemaChange>} plan */
export function applySchemaChange(connection, plan) {
  if (connection.dialect.migration) {
    if (plan.operation?.op !== 'native' || plan.operation.table !== plan.table
      || plan.sql !== plan.operation.sql || fingerprint(plan.statements) !== fingerprint([plan.sql])
      || fingerprint(plan.physical?.target) !== fingerprint(plan.operation.target)
      || fingerprint(plan.physical?.dispositions) !== fingerprint(plan.operation.dispositions)
      || fingerprint(plan.physical?.assertions) !== fingerprint(plan.operation.assertions ?? []))
      refuse('native schema change differs from its reviewed table plan');
    return applyTableMigration(connection, plan);
  }
  sync(connection);
  const { checksum, ...body } = plan;
  if (body.version !== 1 || checksum !== fingerprint({ ...body, operation: plan.sql }) || plan.sql !== schemaChangeSql(plan.operation)) refuse('schema change checksum or statement differs');
  return connection.transaction(() => {
    const before = schema(connection);
    if (fingerprint(before) !== fingerprint(plan.source) || fingerprint(schemaSettings(connection)) !== fingerprint(plan.settings))
      refuse('source schema or connection settings changed after planning');
    connection.exec(plan.sql);
    return { changed: fingerprint(before) === fingerprint(schema(connection)) ? 0 : 1 };
  }, undefined, 'immediate');
}

/**
 * A PostgreSQL store names its rule programs after the physical table. Only
 * rename the trigger and matching function the reviewed source or target
 * actually pairs. Other schema objects keep the usual namespace prefix.
 * @param {any} dialect @param {string | undefined} namespace @param {any} physical
 * @returns {(sql: string) => string}
 */
export function tableStatementSql(dialect, namespace, physical) {
  if (namespace === undefined || typeof dialect.ruleProgramName !== 'function') return (text) => physicalSql(namespace, text);
  /** @type {Map<string, string>} */
  const programs = new Map();
  for (const { type, name, owner, metadata } of [...physical.source, ...physical.target.catalog]) {
    if (type !== 'trigger' || metadata?.function !== name) continue;
    const suffix = ruleProgramSuffix(dialect, owner, name);
    if (suffix !== undefined) programs.set(name, dialect.ruleProgramName(physicalName(namespace, owner), suffix));
  }
  return (text) => physicalSql(namespace, text, (name) => programs.get(name));
}

/** Inspect a live schema and generate a table plan without changing it.
 * Rebuilds require explicit opt-in. Unlisted indexes and triggers are preserved.
 * A table whose every object stays as it is, and which only gains indexes or
 * triggers, is no rebuild: the plan creates those objects alone, so a filled
 * table is not copied and an added trigger fires on no row the table holds.
 * @param {any} connection @param {any} definition
 * @param {any} options
 * @param {boolean} [rebuildAdditions] - plan an addition as the rebuild an
 *   earlier release planned it as, which a namespace's run of such a plan
 *   renders again ({@link tablePlanDifference}) */
export function planTableMigration(connection, definition, options, rebuildAdditions = false) {
  sqliteNamespace(connection, options?.namespace);
  if (connection.dialect.migration) return withMigrationConnection({ connection }, (scope) => {
    const target = physicalTargetOf(definition);
    if (!options || typeof options.id !== 'string' || !options.id || typeof options.table !== 'string'
      || target.dialect !== scope.dialect.name || target.schema !== scope.dialect.schema
      || !Array.isArray(options.statements)
      || Object.keys(options).some((key) => !['id', 'table', 'statements', 'dispositions', 'assertions', 'namespace'].includes(key)))
      refuse('native table planning requires id, table, statements, dispositions and a complete native target');
    // in a store namespace the plan, its source and its target name the logical objects, and each
    // statement runs behind the prefix: one the namespace cannot move is refused now
    const namespace = checkNamespace(options.namespace, "planTableMigration() option 'namespace'");
    if (namespace !== undefined && namespaceOfName(options.table) !== undefined)
      refuse(`a plan in namespace '${namespace}' names its table by its logical name, not '${options.table}'`);
    return chain(preservationSchemaOf(scope, namespace), (source) => {
      if (![...source, ...target.catalog].some((object) => object.type === 'table' && object.name === options.table))
        refuse('native table planning requires an inventoried source or target table');
      if (options.statements.length && (namespace === undefined ? fingerprint(source) === fingerprint(target.catalog)
        : nativeCatalogDifference(source, target.catalog) === null))
        refuse('a table plan needs a catalog change; use a receipt-bearing migration for data-only steps');
      const physical = { dialect: target.dialect, schema: target.schema, source,
        target, dispositions: options.dispositions, assertions: options.assertions ?? [] };
      checkPhysicalPreservation(physical, scope.dialect);
      const render = tableStatementSql(scope.dialect, namespace, physical);
      for (const text of options.statements) scope.dialect.migration.checkSql(render(text));
      const body = { version: 1, id: options.id, table: options.table, source, after: target.catalog,
        backend: target.dialect, physical, rebuild: false,
        temporary: physicalName(namespaceOfName(options.table), `_jaren_native_${hashContent(options.id)}`),
        unchanged: [], statements: [...options.statements], finish: [],
        // a namespace's plan records what it was planned from, so a run renders it again ({@link tablePlanDifference})
        ...(namespace === undefined ? {} : { definition: structuredClone(definition), options: inputsOf(options) }) };
      return { ...body, checksum: fingerprint(body) };
    });
  });
  sync(connection);
  if (!options || typeof options.id !== 'string' || !options.id) refuse('table migration requires an id');
  for (const key of Object.keys(options)) if (!['id', 'allowRebuild', 'copy', 'dropColumns', 'dropObjects', 'namespace'].includes(key)) refuse(`unknown table migration option '${key}'`);
  const namespace = checkNamespace(options.namespace, "planTableMigration() option 'namespace'");
  if (options.allowRebuild !== undefined && typeof options.allowRebuild !== 'boolean') refuse('allowRebuild must be boolean');
  if (options.dropColumns !== undefined && (!Array.isArray(options.dropColumns)
    || options.dropColumns.some((name) => typeof name !== 'string')
    || new Set(options.dropColumns).size !== options.dropColumns.length)) refuse('dropColumns must be a distinct list of names');
  const target = defineTable(definition);
  // a namespace's plan names its table, and every object, by its logical name
  if (namespace !== undefined && namespaceOfName(target.name) !== undefined)
    refuse(`a plan in namespace '${namespace}' names its table by its logical name, not '${target.name}'`);
  const { rows: source, held } = namespace === undefined ? { rows: schema(connection), held: null } : namespaceSchema(connection, namespace);
  // the table as the catalog names it
  const table = physicalName(namespace, target.name);
  const before = source.filter((o) => o.tbl_name === target.name);
  const existing = before.find((o) => o.type === 'table');
  if (!existing && source.some((o) => o.name === target.name)) refuse('the target name belongs to a non-table schema object');
  const plan = planTable(target);
  const after = plan.createSql.map((text, index) => ({
    type: index === 0 ? 'table' : /^CREATE (?:UNIQUE )?INDEX/.test(text) ? 'index' : 'trigger',
    name: index === 0 ? target.name : (index <= (target.indexes?.length ?? 0)
      ? target.indexes[index - 1].name : target.triggers[index - 1 - (target.indexes?.length ?? 0)].name),
    tbl_name: target.name, sql: createdSql(text),
  }));
  const dropObjects = options.dropObjects ?? [];
  if (!Array.isArray(dropObjects) || new Set(dropObjects).size !== dropObjects.length
    || dropObjects.some((name) => !before.some((o) => o.name === name && o.type !== 'table') || after.some((o) => o.name === name))) refuse('dropObjects must name distinct existing indexes/triggers absent from the target');
  const preserved = before.filter((o) => o.type !== 'table' && !dropObjects.includes(o.name) && !after.some((a) => a.name === o.name));
  after.push(...preserved);
  const equal = fingerprint(owned(before, target.name)) === fingerprint(owned(after, target.name));
  // every object the table holds, the table's own text included, is in the
  // target as it stands: the difference is objects the target adds
  const kept = new Set(owned(after, target.name).map((object) => fingerprint(object)));
  const additions = !!existing && !equal && !rebuildAdditions
    && owned(before, target.name).every((object) => kept.has(fingerprint(object)));
  const rebuild = !!existing && !equal && !additions;
  if (rebuild && options.allowRebuild !== true) refuse('the table differs; review a plan with allowRebuild:true');
  // the temporary of a namespace's table is that namespace's, behind its prefix
  const temporary = physicalName(namespaceOfName(target.name), `_jaren_rebuild_${hashContent(fingerprint([options.id, target.name]))}`);
  if (source.some((o) => o.name === temporary)) refuse('the rebuild temporary name already exists');
  if (rebuild && held !== null) {
    // a preserved object is created again from its logical text, in which a qualifier stays outside the namespace
    for (const object of preserved) {
      const qualifier = qualifiedOwnName(/** @type {string} */ (namespace), /** @type {string} */ (held.get(`${object.type}:${object.name}`)));
      if (qualifier !== null) {
        refuse(`${object.type}:${object.name} qualifies a column with '${qualifier}', which a rebuild in namespace '${namespace}' `
          + 'would create again naming the default namespace\'s table; spell the object without the qualifier before planning');
      }
    }
  }
  const oldColumns = existing ? connection.prepare(dialect.introspect.columns(table)).all([]) : [];
  const oldKey = oldColumns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  if (rebuild && sqlTokens(existing.sql).some((t) => isKeyword(t, 'AUTOINCREMENT'))
    && !target.columns.some((c) => c.identity === 'autoincrement')) refuse('rebuild must preserve AUTOINCREMENT allocation');
  if (rebuild && (oldKey.length !== (target.primaryKey?.length ?? 0)
    || oldKey.some((name) => !target.primaryKey.includes(name)))) refuse('rebuild must preserve every primary-key column');
  const dropped = oldColumns.filter((c) => !target.columns.some((t) => t.name === c.name)).map((c) => c.name);
  if (fingerprint([...dropped].sort()) !== fingerprint([...(options.dropColumns ?? [])].sort())) refuse('every removed source column needs an explicit dropColumns disposition');
  const copy = options.copy ?? {};
  if (!isJsonObject(copy)) refuse('copy must be an assignment object');
  for (const key of Object.keys(copy)) if (!target.columns.some((c) => c.name === key && c.generated === undefined) || oldKey.includes(key)) refuse('copy targets a writable non-key column');
  const writable = target.columns.filter((c) => c.generated === undefined
    && (Object.hasOwn(copy, c.name) || oldColumns.some((old) => old.name === c.name)));
  if (rebuild && !writable.length) refuse('rebuild needs columns to copy');
  const names = writable.map((c) => c.name);
  const expressions = writable.map((c) => Object.hasOwn(copy, c.name) ? copy[c.name] : sql.column(c.name));
  const unchanged = writable.filter((c) => !Object.hasOwn(copy, c.name)).map((c) => c.name);
  // Preserve hidden rowids too, including text/composite-key rowid tables.
  const tableInfo = existing ? connection.prepare(sqliteTableMigration.tableList()).all([]).find((t) => t.schema === 'main' && t.name === table) : null;
  if (rebuild && !!tableInfo.wr !== !!target.withoutRowid) refuse('rebuild cannot change rowid ownership');
  // INTEGER PRIMARY KEY DESC has a separate primary-key index and a hidden
  // rowid. The declared type alone cannot establish rowid ownership.
  const sourceAlias = rebuild && !tableInfo.wr && oldKey.length === 1
    && oldColumns.find((c) => c.name === oldKey[0]).type.toUpperCase() === 'INTEGER'
    && !connection.prepare(dialect.introspect.indexes(table)).all([]).some((index) => index.origin === 'pk');
  const targetAlias = !target.withoutRowid && target.primaryKey?.length === 1
    && target.columns.find((c) => c.name.toLowerCase() === target.primaryKey[0].toLowerCase()).type === 'INTEGER';
  if (rebuild && sourceAlias !== !!targetAlias) refuse('rebuild cannot change rowid ownership');
  if (rebuild && !tableInfo.wr && !sourceAlias) {
    const rowid = ['rowid', '_rowid_', 'oid'].find((name) => !oldColumns.some((c) => c.name.toLowerCase() === name)
      && !target.columns.some((c) => c.name.toLowerCase() === name));
    if (!rowid) refuse('the source shadows every rowid alias');
    names.unshift(rowid); expressions.unshift(sql.column(rowid)); unchanged.unshift(rowid);
  }
  const emitter = relationalEmitter({ inline: true });
  const statements = equal ? [] : !existing ? [...plan.createSql]
    : additions ? after.filter((object) => object.type !== 'table' && !before.some((held) => held.type === object.type && held.name === object.name))
      .map((object) => object.sql) : [
    planTable({ ...target, name: temporary, indexes: [], triggers: [] }).createSql[0],
    `INSERT INTO ${q(temporary)} (${names.map(q).join(', ')}) SELECT ${expressions.map((v) => emitter.expr(v)).join(', ')} FROM ${q(target.name)}`,
  ];
  const finish = rebuild ? [`DROP TABLE ${q(target.name)}`, `ALTER TABLE ${q(temporary)} RENAME TO ${q(target.name)}`,
    ...plan.createSql.slice(1), ...preserved.map((o) => o.sql)] : [];
  // a namespace's plan records what it was planned from, so a run renders it again ({@link tablePlanDifference})
  const body = { version: 1, id: options.id, table: target.name, source, after, rebuild, temporary, unchanged, statements, finish,
    ...(namespace === undefined ? {} : { definition: target, options: inputsOf(options) }) };
  return { ...body, checksum: fingerprint(body) };
}

/**
 * Why a guarded table plan is not the one {@link planTableMigration} renders
 * in a store namespace for the definition and options it records, over the
 * catalog the namespace holds; `null` when it is, and when the namespace no
 * longer holds the plan's source (applying it then finds it done, or refuses
 * the changed source). A plan made without the namespace records neither.
 * Reads only.
 * @param {any} connection @param {any} plan @param {string} namespace @returns {string | null}
 */
export function tablePlanDifference(connection, plan, namespace) {
  if (!isJsonObject(plan?.definition) || !isJsonObject(plan?.options))
    return 'was not planned in a namespace: planTableMigration with { namespace } records the definition and options a run renders again';
  if (connection.dialect.migration) {
    return chain(preservationSchemaOf(connection, namespace), (source) => {
      if (fingerprint(source) !== fingerprint(plan.source)) return null;
      return chain(attemptPlan(() => planTableMigration(connection, plan.definition, { ...plan.options, id: plan.id, table: plan.table, namespace })),
        (again) => planDifference(again, plan));
    });
  }
  if (fingerprint(namespaceSchema(connection, namespace).rows) !== fingerprint(plan.source)) return null;
  let again;
  try { again = planTableMigration(connection, plan.definition, { ...plan.options, id: plan.id, namespace }); }
  catch (error) { return `cannot be planned again from its definition and options (${error?.message ?? error})`; }
  const difference = planDifference({ again }, plan);
  // a table that only gains indexes or triggers was a rebuild before this
  // release planned the additions alone: a pending plan of that spelling is
  // still the plan its definition and options rendered
  if (difference !== null && plan.rebuild === true && again.rebuild === false) {
    try {
      if (planDifference({ again: planTableMigration(connection, plan.definition, { ...plan.options, id: plan.id, namespace }, true) }, plan) === null)
        return null;
    }
    catch { /* the earlier spelling cannot be planned either: the first difference stands */ }
  }
  return difference;
}

/** A plan rendered again, or why it cannot be, as `{ again }` or `{ error }`, synchronous or not. @param {() => any} plan */
function attemptPlan(plan) {
  const failed = (/** @type {any} */ error) => ({ error });
  try {
    const again = plan();
    return isThenable(again) ? again.then((value) => ({ again: value }), failed) : { again };
  }
  catch (error) { return failed(error); }
}

/** Why `plan` is not the plan rendered again, or `null`. @param {{ again?: any, error?: any }} rendered @param {any} plan @returns {string | null} */
function planDifference({ again, error }, plan) {
  if (again === undefined) return `cannot be planned again from its definition and options (${error?.message ?? error})`;
  if (fingerprint(again) === fingerprint(plan)) return null;
  const member = [...new Set([...Object.keys(again), ...Object.keys(plan)])]
    .find((key) => key !== 'checksum' && fingerprint(again[key] ?? null) !== fingerprint(plan[key] ?? null)) ?? 'checksum';
  return `is not what planTableMigration renders for its definition and options (its ${member} differs)`;
}

/** Run a generated plan atomically. A repeated completed plan changes nothing.
 * A rebuild with enabled foreign keys must start outside a transaction; call
 * withForeignKeysSuspended for an outer scope containing nested rebuilds.
 * `namespace` runs a plan made in a store namespace over that namespace's
 * objects: it reads them under their logical names, and executes each
 * statement, its temporary's included, behind the namespace's prefix.
 * @param {any} connection @param {ReturnType<typeof planTableMigration>} plan
 * @param {{ namespace?: string }} [options] */
export function applyTableMigration(connection, plan, options = undefined) {
  if (options !== undefined && (!isJsonObject(options) || Object.keys(options).some((key) => key !== 'namespace')))
    refuse('applyTableMigration options are { namespace }');
  const namespace = checkNamespace(options?.namespace, "applyTableMigration() option 'namespace'");
  sqliteNamespace(connection, namespace);
  const native = !!connection.dialect.migration;
  if (native && typeof connection.exclusively === 'function')
    return withMigrationConnection({ connection }, (scope) => applyTableMigration(scope, plan, options));
  if (!native) sync(connection);
  const { checksum, ...body } = plan;
  if (body.version !== 1 || checksum !== fingerprint(body)) refuse('table migration checksum differs');
  // a plan made in a namespace names its objects by their logical names, which
  // the default namespace may hold too: it runs in a namespace, never there
  const inNamespace = isJsonObject(plan.definition) && isJsonObject(plan.options);
  if (inNamespace && namespace === undefined)
    refuse('the plan was made in a store namespace (it records its definition and options), so it runs only there: '
      + 'applyTableMigration(connection, plan, { namespace })');
  if (native) {
    if (!Array.isArray(plan.statements) || !Array.isArray(plan.finish) || !Array.isArray(plan.unchanged)
      || plan.backend !== connection.dialect.name || plan.physical?.dialect !== plan.backend || plan.rebuild
      || plan.finish.length || plan.unchanged.length || fingerprint(plan.source) !== fingerprint(plan.physical.source)
      || fingerprint(plan.after) !== fingerprint(plan.physical.target?.catalog)) refuse('native table plan ownership differs');
    checkPhysicalPreservation(plan.physical, connection.dialect);
  }
  else if (plan.backend !== undefined) refuse('table plan belongs to another backend');
  const render = tableStatementSql(connection.dialect, namespace, plan.physical);
  if (native) for (const text of plan.statements) connection.dialect.migration.checkSql(render(text));
  const read = (scope) => native ? preservationSchemaOf(scope, namespace) : namespace === undefined ? schema(scope) : namespaceSchema(scope, namespace).rows;
  // a table and a statement as the namespace holds and runs them
  const named = (/** @type {string} */ name) => physicalName(namespace, name);
  const same = (objects) => native && namespace !== undefined ? nativeCatalogDifference(objects, plan.after) === null
    : fingerprint(native ? objects : owned(objects, plan.table)) === fingerprint(native ? plan.after : owned(plan.after, plan.table));
  const execute = (scope, statements) => statements.reduce((work, text) => chain(work, () => scope.exec(render(text))), null);
  const run = () => connection.transaction((transaction) => {
    // Synchronous SQLite retains the caller's instrumented connection. Native
    // async work must use the admitted scope rather than queue behind itself.
    const scope = native ? transaction : connection;
    return chain(lockMigration(scope), () => chain(read(scope), (actual) => {
    if (same(actual)) return { changed: 0 };
    if (fingerprint(actual) !== fingerprint(plan.source)) {
      refuse(`source schema changed after planning${!inNamespace && namespace !== undefined && !native
          ? `: the plan was made outside a namespace, so namespace '${namespace}' holds no source it was planned from: plan it with { namespace }`
          : ''}`);
    }
    const sequenceExists = native ? false : scope.prepare(sqliteTableMigration.sequenceExists()).get([]);
    const sequence = sequenceExists ? scope.prepare(sqliteTableMigration.sequence()).get([named(plan.table)]) : null;
    let allocations;
    let work = native ? chain(verifyPreservation(scope, plan.physical, false, [], namespace), (state) => { allocations = state; }) : null;
    work = chain(work, () => execute(scope, plan.statements));
    work = chain(work, () => {
      if (!plan.rebuild) return;
      const from = q(named(plan.table)), to = q(named(plan.temporary));
      const counts = scope.prepare(`SELECT (SELECT count(*) FROM ${from}) AS a,(SELECT count(*) FROM ${to}) AS b`).get([]);
      if (counts.a !== counts.b) refuse('rebuild changed the row count');
      if (plan.unchanged.length) {
        // Both values and storage classes survive, independent of inherited collation.
        const values = plan.unchanged.flatMap((name) => [`${q(name)} COLLATE BINARY`, `typeof(${q(name)})`]).join(', ');
        const difference = scope.prepare(`SELECT 1 FROM (SELECT ${values} FROM ${from} EXCEPT SELECT ${values} FROM ${to}) LIMIT 1`).get([]);
        if (difference) refuse('rebuild changed a preserved value or storage class');
      }
    });
    work = chain(work, () => execute(scope, plan.finish));
    work = chain(work, () => {
      if (sequence && plan.rebuild) {
        scope.prepare(sqliteTableMigration.raiseSequence()).run([sequence.seq, named(plan.table)]);
        scope.prepare(sqliteTableMigration.seedSequence()).run([named(plan.table), sequence.seq, named(plan.table)]);
      }
      if (!native && scope.prepare(dialect.pragma.foreignKeyCheck()).get([])) refuse('migration violates foreign-key references');
      return native ? verifyPreservation(scope, plan.physical, true, allocations, namespace) : null;
    });
    return chain(work, () => chain(read(scope), (after) => {
      if (!same(after)) refuse('migrated schema differs from the reviewed target');
      return { changed: plan.statements.length + plan.finish.length };
    }));
    }));
  }, undefined, 'immediate');
  if (native) return run();
  if (same(read(connection))) return { changed: 0 };
  return plan.rebuild ? withForeignKeysSuspended(connection, run) : run();
}

/** Explicit outer migration scope for SQLite's foreign-key transition.
 * Always restore the connection settings, including failure and nested scopes.
 * @param {any} connection @param {() => any} fn @returns {any} */
export function withForeignKeysSuspended(connection, fn) {
  sync(connection);
  if (typeof fn !== 'function' || Object.prototype.toString.call(fn) === '[object AsyncFunction]')
    refuse('a physical migration scope requires a synchronous callback');
  return withForeignKeySettings(connection, () => connection.transaction(() => {
      const result = fn();
      if (result != null && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        refuse('a physical migration scope must settle synchronously');
      }
      if (connection.prepare(dialect.pragma.foreignKeyCheck()).get([])) refuse('migration violates foreign-key references');
      return result;
  }, undefined, 'immediate'));
}
