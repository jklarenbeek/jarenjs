//@ts-check
/**
 * @file Copying a store from one engine to another: SQLite to PostgreSQL,
 * PostgreSQL to SQLite, or between two databases of one engine
 * (MIGRATION-FORMAT §6.5).
 *
 * `transferStore(source, target, options)` copies the ROWS of one store
 * namespace into a store the host opened and migrated beforehand on the
 * target's own chain, so the target already holds the model's tables, its
 * indexes, its rule programs and its own migration history; only rows move.
 * Given `stores`, a list of namespaces each with its own model, it copies
 * every one of them in the same one source snapshot and one target
 * transaction, every check of every namespace made before the first row is
 * written, so a database holding several namespaces moves whole or not at
 * all. The single form is the list form's case of one store.
 * A store's `namespace` is one namespace, read on the source and written on
 * the target alike, or `{ from, to }`: the source's rows are read under
 * `from` and written under `to`, each a namespace or `null` for the default
 * namespace. Tables pair by the names the model gives them, so a row hashes
 * alike under either namespace.
 * The source is never written: a SQLite file is opened read-only, and a
 * PostgreSQL schema is read in one REPEATABLE READ transaction. A copy is
 * refused (`JD2061`) while, on either side, a store namespace it reads or
 * writes (its `from` on the source, its `to` on the target) has a live
 * owner lease of its own (`scope: 'namespace'`): that
 * store would write beside the copy. It is read before the copy and again
 * inside the target's write transaction. The database lease does not refuse
 * a copy, a lease of another namespace does not, and a scan never is. Both sides
 * must record the given model as the head of their history, and hold the
 * shape it plans ({@link checkAtHead}).
 *
 * Tables are mapped by the model, never by a catalog scan: each collection,
 * owned entity and join table as the open plans it on each engine, each
 * entity the model maps to the application's own table (a physical layout),
 * and the job queue, its checkpoints and its schedules. A physical layout's
 * table is the application's, created on the target by its own chain, and
 * only the columns the layout declares are read and written: each value is
 * read as the source's store reads it, decoded by its column's codec to the
 * value the entity answers, and encoded by the same codec as the target's
 * store writes it, so an epoch, a boolean or a blob moves as what it means,
 * not as the bytes one engine keeps it in. Each table's columns are the
 * stored columns both plans declare; what a target makes itself is left to
 * it: PostgreSQL's `rid`, SQLite's container keys and R*Tree rows (filled by
 * the triggers the insert fires), generated columns, and a derived column the
 * target stores where the source computes it, which is computed here from
 * the document as the store's own write computes it.
 *
 * The source is read three times inside its one snapshot: once to count,
 * hash and scan every row for a value the target cannot hold, which refuses
 * before the target is touched; once to copy, in windows ordered by the row
 * identity (so the target's rows keep their insertion order); and the
 * target is then read back inside its one transaction and hashed again, and
 * any table whose rows or hash differ rolls the whole copy back. Without a
 * target the first read is the whole call: the scan.
 *
 * The answer is a report: a stable, versioned JSON record naming tables
 * only, never a path or an address.
 */
import { sha256Hex } from '@jarenjs/core/string';
import { resolveRuntime } from '@jarenjs/core/runtime';
import { useStatementOnce } from './driver.js';
import { DbCompileError, ROUNDED_INTEGERS, wrapDriverError } from './errors.js';
import { readOptions } from './options.js';
import { OWNER_TABLE, checkNamespace, engineNames, logicalName } from './engine-metadata.js';
import { creationOrder, DOC_COLUMN, KEY_COLUMN } from './ddl.js';
import { derivedValue, memberAt, registerDeriveFunctions } from './derive.js';
import { readMigrationHistory } from './migration-history.js';
import { modelIdentity } from './migration-identity.js';
import { advancedSequenceSql, modelShapeDrift, shapeHash, transferTablesOf } from './migrate.js';
import { columnCodec, physicalRead } from './physical.js';
import { refuseNamespaceLeases } from './owner.js';
import { sqliteNamespaceMove } from './dialects/sqlite.js';

/** The options `transferStore` reads: one store's, or `stores`, a list of them. */
const TRANSFER_OPTIONS = Object.freeze(['model', 'namespace', 'expressions', 'registerFunctions', 'batchSize', 'stores']);
/** The members of an entry of `stores`: what one store's copy reads. */
const STORE_OPTIONS = Object.freeze(['model', 'namespace', 'expressions', 'registerFunctions']);

/** The report's format name and version: a reader that meets another refuses it. */
const TRANSFER_REPORT_FORMAT = 'jaren-transfer-report';
const TRANSFER_REPORT_VERSION = 1;
/** A copy from one namespace into another names both in its `namespace`, `{ from, to }`, where
 * version 1 names one: a reader of version 1 refuses it rather than read one namespace there. */
const TRANSFER_REPORT_MOVED_VERSION = 2;
/** The list form's report has a format of its own, so a reader of one store's report never
 * mistakes it for one; it holds one report of the single form per store, unchanged. */
const TRANSFER_STORES_REPORT_FORMAT = 'jaren-transfer-stores-report';
const TRANSFER_STORES_REPORT_VERSION = 1;

/** Rows read per window, unless `batchSize` says otherwise. */
const WINDOW_ROWS = 1000;
/** The most parameters one multi-row INSERT binds: below SQLite's 32766 and PostgreSQL's 65535. */
const MAX_PARAMETERS = 30000;
/** The most refusals a scan names; the count is always whole. */
const MAX_REFUSALS = 1000;
/** A row hash is the first 128 bits of a SHA-256, and a table's hash their sum modulo 2^128. */
const HASH_MASK = (1n << 128n) - 1n;

/** The engine tables a transfer copies, each with the key its rows are named and ordered by. */
const ENGINE_COPIED = Object.freeze([
  { member: 'jobs', kind: 'jobs', keys: ['id'] },
  { member: 'jobCheckpoints', kind: 'job-checkpoints', keys: ['run_id', 'node_id'] },
  { member: 'jobSchedules', kind: 'job-schedules', keys: ['id'] },
]);
/** The engine tables a transfer never copies: the target keeps its own history, its own lease
 * and its own capture state. A change log only feeds the source's own live queries and readers,
 * and a retained one never drains, so its rows are listed with their count rather than refused:
 * the target's live queries start from their own snapshot. A source whose replication tables hold
 * rows is refused, since they name the source's rows to another store. */
const ENGINE_NOT_CARRIED = Object.freeze([
  { member: 'history', kind: 'history', refused: false },
  { member: 'identity', kind: 'history-identity', refused: false },
  { member: 'owner', kind: 'owner', refused: false },
  { member: 'changes', kind: 'change-log', refused: false },
  { member: 'changesState', kind: 'change-log-state', refused: false },
]);

/** @param {string} reason */
const refuse = (reason) => new DbCompileError('JD0029', reason);

/** Every row `sql` answers. @param {any} scope @param {string} sql @param {any[]} [params] @param {any} [metadata] @returns {Promise<any[]>} */
const rowsOf = async (scope, sql, params = [], metadata = undefined) =>
  /** @type {any[]} */ (await useStatementOnce(scope, sql, (statement) => statement.all(params), metadata));

/** Whether a declared column type is PostgreSQL's `jsonb`. @param {unknown} type */
const isJsonType = (type) => typeof type === 'string' && /^\s*jsonb\b/i.test(type);

/**
 * The text a row is hashed by: JSON with every object's members in code-unit
 * order, which is canonical JSON (`canonicalizeJson`) for every value it
 * accepts. A document may hold a lone surrogate, which canonical JSON
 * refuses and `JSON.stringify` escapes, so the hash text is written here and
 * a document a SQLite store holds is hashed whatever it holds.
 * @param {any} value @returns {string}
 */
function hashText(value) {
  if (Array.isArray(value)) return `[${value.map(hashText).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${hashText(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** A table's running count and hash. */
class TableSum {
  constructor() { this.rows = 0; this.sum = 0n; }
  /** @param {any} logical */
  async add(logical) {
    const digest = await sha256Hex(hashText(logical));
    this.sum = (this.sum + BigInt(`0x${digest.slice(0, 32)}`)) & HASH_MASK;
    this.rows += 1;
  }
  get hash() { return this.sum.toString(16).padStart(32, '0'); }
}

/**
 * Refuse a side of another form: `{ driver }` for a PostgreSQL store's
 * schema (the driver names it), `{ driver, path }` for a SQLite file.
 * @param {any} side @param {string} what
 */
function checkSide(side, what) {
  if (side === null || typeof side !== 'object' || typeof side.driver?.open !== 'function' || side.connection !== undefined)
    throw new TypeError(`transferStore() ${what} needs { driver } for a PostgreSQL schema or { driver, path } for a SQLite file`);
  if (side.path !== undefined && (typeof side.path !== 'string' || side.path === '' || side.path === ':memory:'))
    throw new TypeError(`transferStore() ${what} path must name a database file`);
  if (side.namespace !== undefined) throw new TypeError(`transferStore() ${what} names no namespace: the namespace is an option of the call`);
}

/**
 * Open one side: a SQLite file by its path (the source read-only), a
 * PostgreSQL store's schema by its driver.
 * @param {any} side @param {boolean} readOnly
 */
async function openSide(side, readOnly) {
  const connection = side.path === undefined ? await side.driver.open(undefined)
    : await side.driver.open(side.path, { timeout: side.busyTimeout ?? 5000, ...(readOnly ? { readOnly: true } : {}) });
  const dialect = connection.dialect?.name;
  if (dialect !== 'sqlite' && dialect !== 'postgres') {
    await connection.close();
    throw refuse(`a transfer runs between SQLite and PostgreSQL stores, not on ${String(dialect)}`);
  }
  if ((dialect === 'sqlite') !== (side.path !== undefined)) {
    await connection.close();
    throw refuse('a SQLite store is named by { driver, path } and a PostgreSQL store\'s schema by { driver } alone');
  }
  return connection;
}

/** Where a connection reads: a SQLite file, or a PostgreSQL database and schema. @param {any} connection */
async function placeOf(connection) {
  if (connection.dialect.name === 'sqlite')
    return `sqlite:${(await rowsOf(connection, connection.dialect.introspect.pragma('database_list'))).find((row) => row.name === 'main')?.file ?? ''}`;
  const [row] = await rowsOf(connection, 'SELECT pg_catalog.current_database() AS db, '
    + 'pg_catalog.pg_postmaster_start_time()::text AS started, pg_catalog.current_schema() AS schema');
  return `postgres:${row.db}:${row.started}:${row.schema}`;
}

/**
 * Refuse a side whose history does not end at `model`, or whose tables do
 * not hold the shape `model` plans. The history's last row must carry the
 * model's fingerprint (`shapeHash`), and where the side keeps exact
 * authority its last receipt's document must end at the model exactly: a
 * 0.2 document's `identity.to`, or an adopted legacy prefix's model. A side
 * with no history is refused: the target's chain is how its tables came to
 * be, and the source's says which model its rows were written under. The
 * shape is then compared as a status read compares it.
 * @param {any} connection @param {any} side @param {string} which
 * @param {any} store - one store's copy ({@link storeOf})
 * @param {{ namespace: string | undefined, names: any, where: string }} at - the store's namespace on this side
 */
async function checkAtHead(connection, side, which, store, at) {
  const { model } = store;
  const { namespace, names, where } = at;
  const observed = await readMigrationHistory(connection, false, names);
  const rows = observed.history.rows;
  if (rows.length === 0)
    throw refuse(`the ${which} records no migration history${where}: migrate it to the model through its chain `
      + '(a zero-step baseline, planModelMigration(model, model), records one), then transfer');
  const last = rows[rows.length - 1];
  const notAtHead = (/** @type {string} */ why) => refuse(`the ${which}'s history${where} does not end at the given model `
    + `(${why}): bring it to the model through its chain, or give the model it is at`);
  if (last.to_hash !== shapeHash(model))
    throw notAtHead(`its last migration '${last.id}' ends at shape ${last.to_hash}, the model is ${shapeHash(model)}`);
  if (observed.identity.present) {
    const receipts = new Map(observed.identity.rows.map((/** @type {any} */ row) => [row.key, row.value]));
    let endpoint = null;
    try {
      const receipt = JSON.parse(String(receipts.get(`receipt:${rows.length - 1}`)));
      const document = JSON.parse(receipt.document);
      if (document.$migration === '0.2') endpoint = document.identity.to;
      else {
        const header = JSON.parse(String(receipts.get('header')));
        endpoint = header.legacyCount === rows.length ? header.legacyModel : null;
      }
    }
    catch { throw notAtHead('its identity receipts cannot be read'); }
    if (endpoint !== null && endpoint !== modelIdentity(model))
      throw notAtHead(`its last migration '${last.id}' ends at another model of the same fingerprint`);
  }
  const drift = await modelShapeDrift(side.driver, connection, model, namespace, store.registerFunctions, store.expressions);
  if (drift !== null) throw refuse(`the ${which}'s tables${where} do not hold the model's shape (${drift}); nothing was written`);
}

/**
 * The entities a rule's assertion finds a row of (`$exists-row`), as the
 * model declares it: a rule program judges an inserted row against them,
 * so their rows are copied first.
 * @param {any} node @returns {string[]}
 */
function probedEntities(node) {
  if (Array.isArray(node)) return node.flatMap(probedEntities);
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => (key === '$exists-row' && typeof value?.entity === 'string'
    ? [value.entity, ...probedEntities(value)] : probedEntities(value)));
}

/**
 * Each table the model's store owns on a connection, with how a copy reads
 * and writes it there: `logical` the stored columns that carry the data
 * (hashed and copied), `derived` the stored columns the store computes from
 * the document, `made` what the engine makes itself (the row identity, a
 * container key, a generated column), and `order` the columns a window
 * keeps the rows' order by.
 * A physical layout's table is read by its declared columns alone, each
 * through its codec ({@link physicalTable}), and ordered by its key.
 * @param {any} connection @param {any} owned - `transferTablesOf(...).tables`
 * @param {string | undefined} namespace
 * @param {{ name: string, layout: any }[]} physical - `transferTablesOf(...).physical`
 * @param {Map<string, string[]>} [physicalReferences] - each physical table's foreign keys' tables, as the
 *   source's catalog reads them: the application declares them, not the model
 */
function modelTables(connection, owned, namespace, physical, physicalReferences = new Map()) {
  const dialect = connection.dialect;
  const rid = dialect.identityColumn?.name;
  const tables = new Map();
  const add = (/** @type {string} */ name, /** @type {string} */ kind, /** @type {any} */ plan) => {
    const made = new Set([...(rid === undefined ? [] : [rid]), ...(plan.containerKeys ?? []).map((/** @type {any} */ key) => key.column)]);
    const derivedSpecs = new Map((kind === 'collection' ? plan.derived ?? [] : plan.generated ?? [])
      .map((/** @type {any} */ column) => [column.name, column]));
    const stored = plan.expected.columns.filter((/** @type {any} */ column) => column.generated !== true && !made.has(column.name));
    tables.set(name, {
      name, kind, table: plan.table,
      keys: kind === 'collection' ? [KEY_COLUMN] : [...(plan.keys ?? [])],
      all: plan.expected.columns.map((/** @type {any} */ column) => column.name),
      logical: stored.filter((/** @type {any} */ column) => !derivedSpecs.has(column.name)).map((/** @type {any} */ column) => column.name).sort(),
      derived: stored.filter((/** @type {any} */ column) => derivedSpecs.has(column.name)).map((/** @type {any} */ column) => column.name).sort(),
      derivedSpecs,
      json: new Set(plan.expected.columns.filter((/** @type {any} */ column) => column.name === DOC_COLUMN || isJsonType(column.type))
        .map((/** @type {any} */ column) => column.name)),
      order: rid === undefined ? null : [rid],
      // a key the database allocates from a sequence, which a copy moves past the copied keys
      allocated: kind === 'collection' ? (dialect.autoKeyType !== undefined && plan.keyType === dialect.autoKeyType ? KEY_COLUMN : null)
        : plan.autoKey ?? null,
    });
  };
  for (const [name, plan] of owned.plans) add(name, 'collection', plan);
  const joins = new Set(Object.keys(owned.mapping?.joinTables ?? {}));
  for (const [name, plan] of owned.entityPlans) add(name, joins.has(name) ? 'join' : 'entity', plan);
  // a physical table is named by its table, which the application's own foreign keys name too
  /** @type {Map<string, string>} */ const byEntity = new Map();
  /** @type {Map<string, string>} */ const byTable = new Map();
  /** @type {Map<string, any>} */ const layouts = new Map();
  for (const { name: entity, layout } of physical) {
    const spec = physicalTable(connection, entity, layout, namespace);
    tables.set(spec.name, spec);
    layouts.set(spec.name, layout);
    byEntity.set(entity, spec.name);
    byTable.set(layout.table, spec.name);
  }
  const named = (/** @type {string} */ name) => byEntity.get(name) ?? name;
  // parents first: a foreign key's table, and the entity a rule's insert program finds a row of
  const referencesOf = (/** @type {string} */ name) => {
    const layout = layouts.get(name);
    if (layout !== undefined)
      return [...(physicalReferences.get(name) ?? []).map((table) => byTable.get(table) ?? logicalName(namespace, table)),
        ...(layout.invariants ?? []).flatMap((/** @type {any} */ rule) => probedEntities(rule.assert)).map(named)];
    const plan = owned.entityPlans.get(name);
    if (plan === undefined) return [];
    const rules = owned.mapping?.entities?.[name]?.invariants ?? [];
    return [...(plan.expectedForeignKeys ?? []).map((/** @type {any} */ fk) => named(logicalName(namespace, fk.references))),
      ...rules.flatMap((/** @type {any} */ rule) => probedEntities(rule.assert)).map(named)];
  };
  const order = [...owned.plans.keys(), ...creationOrder([...owned.entityPlans.keys(), ...byEntity.values()], referencesOf)];
  return order.map((name) => tables.get(name));
}

/**
 * A physical layout's table as a copy reads and writes it on a connection:
 * named by its table (as the application names it), its columns the ones
 * the layout declares that the database does not generate, each with the
 * codec the entity reads and writes it by (`columnCodec`, the one the
 * store's entity uses), its rows ordered by its key columns. A single
 * integer key may be one the database allocates: on PostgreSQL its sequence,
 * if it owns one, is moved past the copied keys.
 * @param {any} connection @param {string} entity @param {any} layout - the mapping's layout
 * @param {string | undefined} namespace
 */
function physicalTable(connection, entity, layout, namespace) {
  const name = logicalName(namespace, layout.table);
  if (layout.kind === 'view')
    throw refuse(`the model maps '${entity}' to the view '${name}', whose rows live in the tables it reads: map those tables, `
      + 'or transfer a model without the view');
  const columns = layout.columns.filter((/** @type {any} */ column) => !column.generated)
    .map((/** @type {any} */ column) => ({ ...column, codecPlan: columnCodec(column) }));
  const byMember = new Map(columns.map((/** @type {any} */ column) => [column.name, column]));
  const keyColumns = layout.keys.map((/** @type {string} */ key) => layout.columns.find((/** @type {any} */ c) => c.name === key).physical);
  const key = layout.keys.length === 1 ? byMember.get(layout.keys[0]) : undefined;
  return {
    name, kind: 'physical', table: layout.table, entity,
    keys: [...layout.keys],
    all: layout.columns.map((/** @type {any} */ column) => column.physical),
    logical: columns.map((/** @type {any} */ column) => column.name).sort(),
    derived: [], derivedSpecs: new Map(), json: new Set(),
    order: keyColumns,
    allocated: key !== undefined && ['integer', 'bigint'].includes(key.codec) ? key.physical : null,
    physical: { columns, byMember, select: columns.map((/** @type {any} */ column) =>
      `${physicalRead(column, connection.dialect)} AS ${connection.dialect.quoteIdentifier(column.name)}`) },
  };
}

/**
 * The tables each physical table's foreign keys name, as the source's
 * catalog holds them: the application declares those keys, so a copy reads
 * them to write a parent's rows before its children's.
 * @param {any} scope @param {{ name: string, layout: any }[]} physical @param {string | undefined} namespace
 * @returns {Promise<Map<string, string[]>>}
 */
async function physicalReferencesOf(scope, physical, namespace) {
  const references = new Map();
  const list = scope.dialect.introspect.foreignKeyList;
  if (list === undefined) return references;
  for (const { layout } of physical)
    references.set(logicalName(namespace, layout.table), (await rowsOf(scope, list(layout.table))).map((row) => String(row.target)));
  return references;
}

/**
 * The engine's job tables a connection holds, read from its catalog: the
 * columns of each (its row identity aside), all of them the data.
 * @param {any} connection @param {string | undefined} namespace
 */
async function engineTables(connection, namespace) {
  const dialect = connection.dialect;
  const names = engineNames(namespace);
  const rid = dialect.identityColumn?.name;
  const tables = [];
  for (const { member, kind, keys } of ENGINE_COPIED) {
    const table = /** @type {string} */ (/** @type {any} */ (names)[member]);
    if ((await rowsOf(connection, dialect.introspect.tableExists(), [table])).length === 0) continue;
    const columns = (await rowsOf(connection, dialect.introspect.columns(table)))
      .filter((row) => Number(row.hidden) === 0 && row.name !== rid).map((row) => String(row.name));
    tables.push({ name: logicalName(namespace, table), kind, table, keys, all: columns, logical: [...columns].sort(), derived: [],
      derivedSpecs: new Map(), json: new Set(), order: dialect.name === 'postgres' ? keys : null, allocated: null });
  }
  return tables;
}

/**
 * The triggers a database holds on `tables`, by their names as the catalog
 * holds them; the internal ones PostgreSQL keeps for a constraint are none.
 * @param {any} scope @param {string[]} tables @returns {Promise<{ name: string, table: string }[]>}
 */
async function triggersOn(scope, tables) {
  if (tables.length === 0) return [];
  const postgres = scope.dialect.name === 'postgres';
  const sql = postgres
    ? 'SELECT t.tgname AS name, c.relname AS tbl FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal '
      + `AND t.tgrelid IN (${tables.map((_, index) => `to_regclass($${index + 1}::text)`).join(', ')})`
    : `SELECT name, tbl_name AS tbl FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN (${tables.map(() => '?').join(', ')})`;
  const rows = await rowsOf(scope, sql, postgres ? tables.map((table) => scope.dialect.quoteIdentifier(table)) : tables);
  return rows.map((row) => ({ name: String(row.name), table: String(row.tbl) }))
    .sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Whether a table holds a row. @param {any} scope @param {string} table */
const holdsRows = async (scope, table) =>
  (await rowsOf(scope, `SELECT 1 AS ${scope.dialect.quoteIdentifier('one')} FROM ${scope.dialect.quoteIdentifier(table)} LIMIT 1`)).length > 0;
/** A table's row count. @param {any} scope @param {string} table */
const countOf = async (scope, table) =>
  Number((await rowsOf(scope, `SELECT count(*) AS ${scope.dialect.quoteIdentifier('n')} FROM ${scope.dialect.quoteIdentifier(table)}`))[0]?.n ?? 0);

let cursorCount = 0;

/**
 * Hand `onRows` every row of a table in windows of `size`, in the order of
 * its row identity: on SQLite by a seek past the last `rowid` read (an
 * index of the table itself); on PostgreSQL through one cursor of the
 * transaction (`rid` keeps no index, so a seek would sort the table again
 * for every window), ordered by `rid`, or by the key for an engine table.
 * A physical layout's table is read by its declared columns, each as its
 * codec reads it (`physicalRead`), in the order of its key: on PostgreSQL
 * through the cursor, on SQLite by a seek past the last key read, which its
 * primary key indexes (a table WITHOUT ROWID has no row identity to seek by).
 * @param {any} scope @param {any} spec @param {string[]} columns @param {number} size
 * @param {(rows: any[]) => Promise<void>} onRows
 */
async function eachWindow(scope, spec, columns, size, onRows) {
  const dialect = scope.dialect, q = dialect.quoteIdentifier;
  const select = spec.physical !== undefined ? spec.physical.select.join(', ')
    : columns.map((name) => (spec.json.has(name) ? `${dialect.jsonText(q(name))} AS ${q(name)}` : q(name))).join(', ');
  if (dialect.name === 'postgres') {
    const cursor = `jaren_transfer_${++cursorCount}`;
    await scope.exec(`DECLARE ${q(cursor)} NO SCROLL CURSOR FOR SELECT ${select} FROM ${q(spec.table)} `
      + `ORDER BY ${spec.order.map(q).join(', ')}`);
    let failed = false;
    try {
      for (;;) {
        const rows = await rowsOf(scope, `FETCH FORWARD ${size} FROM ${q(cursor)}`, [], { ephemeral: true, buffered: true });
        if (rows.length > 0) await onRows(rows);
        if (rows.length < size) break;
      }
    }
    catch (error) { failed = true; throw error; }
    // an aborted transaction refuses the CLOSE too, and its rollback closes the cursor
    finally { if (!failed) await scope.exec(`CLOSE ${q(cursor)}`); }
    return;
  }
  if (spec.physical !== undefined) {
    // the key as the table holds it, which the seek compares, beside the values as the codecs read them
    const keys = spec.order.map((/** @type {string} */ column, /** @type {number} */ i) => `${q(column)} AS ${q(`_jaren_key_${i}`)}`);
    const base = `SELECT ${keys.join(', ')}, ${select} FROM ${q(spec.table)}`;
    const order = ` ORDER BY ${spec.order.map(q).join(', ')} LIMIT ${size}`;
    const past = `(${spec.order.map(q).join(', ')}) > (${spec.order.map(() => '?').join(', ')})`;
    /** @type {unknown[] | undefined} */ let after;
    for (;;) {
      /** @type {any[]} */ const rows = after === undefined ? await rowsOf(scope, `${base}${order}`)
        : await rowsOf(scope, `${base} WHERE ${past}${order}`, after);
      if (rows.length > 0) await onRows(rows);
      if (rows.length < size) return;
      const last = rows[rows.length - 1];
      after = spec.order.map((/** @type {string} */ _, /** @type {number} */ i) => last[`_jaren_key_${i}`]);
    }
  }
  const rid = dialect.rowIdentity(spec.all);
  if (rid === null) throw refuse(`table '${spec.name}' names a column after each of SQLite's row identities (rowid, oid, _rowid_)`);
  const base = `SELECT ${rid} AS ${q('_jaren_order')}${select === '' ? '' : `, ${select}`} FROM ${q(spec.table)}`;
  /** @type {unknown} */ let after;
  for (;;) {
    /** @type {any[]} */ const rows = after === undefined ? await rowsOf(scope, `${base} ORDER BY ${rid} LIMIT ${size}`)
      : await rowsOf(scope, `${base} WHERE ${rid} > ? ORDER BY ${rid} LIMIT ${size}`, [after]);
    if (rows.length > 0) await onRows(rows);
    if (rows.length < size) return;
    after = rows[rows.length - 1]._jaren_order;
  }
}

/** A row's key, as its key columns read: one value, or the parts of a composite. @param {any} spec @param {any} row */
const keyOf = (spec, row) => (spec.keys.length === 1 ? row[spec.keys[0]] ?? null : spec.keys.map((/** @type {string} */ name) => row[name] ?? null));

/** The value a column of a row carries, a JSON column's parsed. @param {any} spec @param {string} name @param {any} value */
const logicalValue = (spec, name, value) => (spec.json.has(name) && typeof value === 'string' ? JSON.parse(value) : value);

/**
 * The row a table's columns carry, as a copy hashes it: each column's value,
 * a JSON column's parsed; a physical layout's each decoded by its codec to
 * the value the entity answers (an absent one as null), so both engines hash
 * one row alike whatever each keeps it as. A value the codec refuses is
 * refused by name: the store itself would refuse to read it.
 * @param {any} spec @param {any} row @returns {any}
 */
function logicalRow(spec, row) {
  if (spec.physical === undefined)
    return Object.fromEntries(spec.logical.map((/** @type {string} */ name) => [name, logicalValue(spec, name, row[name])]));
  /** @type {any} */ const out = {};
  for (const name of spec.logical) {
    const column = spec.physical.byMember.get(name);
    try { out[name] = column.codecPlan.decode(row[name]) ?? null; }
    catch {
      throw refuse(`table '${spec.name}' holds, at key ${JSON.stringify(keyOf(spec, row))}, a value of column '${column.physical}' `
        + `that its ${column.codec} codec does not read; correct the row in the source, then transfer; nothing was written`);
    }
  }
  return out;
}

/**
 * The refusals a row meets, appended to `out`: a value PostgreSQL cannot
 * hold, read from a SQLite source — U+0000 in any string (a text column, a
 * document's string or member name), which neither `text` nor `jsonb`
 * holds, and a lone surrogate in a document, which `jsonb` refuses as its
 * escape; and, read from a PostgreSQL source, a `numeric` integer a double
 * does not hold, which a copy would round.
 * @param {any} spec @param {any} row @param {any} logical @param {{ strings: boolean }} checks @param {any[]} out
 */
function refusalsOf(spec, row, logical, checks, out) {
  const key = keyOf(spec, row);
  const rounded = row[ROUNDED_INTEGERS];
  if (rounded !== undefined)
    for (const column of Object.keys(rounded))
      out.push({ table: spec.name, key, column, path: '', reason: 'rounded-integer' });
  if (!checks.strings) return;
  const walk = (/** @type {any} */ value, /** @type {string} */ column, /** @type {string} */ path) => {
    if (typeof value === 'string') {
      if (value.includes('\u0000')) out.push({ table: spec.name, key, column, path, reason: 'nul-character' });
      else if (!value.isWellFormed()) out.push({ table: spec.name, key, column, path, reason: 'lone-surrogate' });
      return;
    }
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return;
    if (Array.isArray(value)) { value.forEach((item, i) => walk(item, column, `${path}/${i}`)); return; }
    for (const name of Object.keys(value)) {
      const pointer = `${path}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (name.includes('\u0000')) out.push({ table: spec.name, key, column, path: pointer, reason: 'nul-character' });
      else if (!name.isWellFormed()) out.push({ table: spec.name, key, column, path: pointer, reason: 'lone-surrogate' });
      walk(value[name], column, pointer);
    }
  };
  for (const column of spec.logical) walk(logical[column], column, '');
}

/**
 * Pair each source table with the target's of the same name, refusing a
 * column one holds and the other does not: a model planned alike on both
 * engines declares the same data columns, so a difference is a table an
 * earlier release created, which the host upgrades before it transfers.
 * @param {any[]} from @param {any[]} to @param {string} where - the store's namespace, as a refusal names it
 */
function pairTables(from, to, where) {
  const byName = new Map(to.map((spec) => [spec.name, spec]));
  return from.map((spec) => {
    const twin = byName.get(spec.name);
    if (twin === undefined) return { from: spec, to: undefined };
    const missing = spec.logical.filter((/** @type {string} */ name) => !twin.logical.includes(name));
    const extra = twin.logical.filter((/** @type {string} */ name) => !spec.logical.includes(name));
    if (missing.length > 0 || extra.length > 0)
      throw refuse(`table '${spec.name}'${where} holds other columns on the two sides (${[...missing.map((/** @type {string} */ n) => `${n} on the source only`),
        ...extra.map((/** @type {string} */ n) => `${n} on the target only`)].join(', ')}); upgrade the table that an earlier release created, then transfer`);
    return { from: spec, to: twin };
  });
}

/**
 * The namespaces one store's copy reads and writes: a namespace, the same on
 * both sides (absent, the default namespace), or `{ from, to }`, each a
 * namespace or `null` for the default namespace.
 * @param {any} option @param {string} at - how a bad namespace is named
 * @returns {{ from: string | undefined, to: string | undefined }}
 */
function namespacesOf(option, at) {
  if (option === null || typeof option !== 'object') {
    const namespace = checkNamespace(option, at);
    return { from: namespace, to: namespace };
  }
  const members = Object.keys(option);
  if (Array.isArray(option) || members.length !== 2 || option.from === undefined || option.to === undefined)
    throw new TypeError(`${at} is a namespace, or { from, to } with each a namespace or null for the default namespace, `
      + `not ${Array.isArray(option) ? 'an array' : `{ ${members.join(', ')} }`}`);
  const sideOf = (/** @type {'from' | 'to'} */ member) => (option[member] === null ? undefined
    : checkNamespace(option[member], `${at} member '${member}'`));
  return { from: sideOf('from'), to: sideOf('to') };
}

/** How a message names a namespace. @param {string | undefined} namespace */
const namespaceWords = (namespace) => (namespace === undefined ? 'the default namespace' : `namespace '${namespace}'`);

/**
 * One store's copy, read from its options: its model, the namespace it reads
 * on the source and the one it writes on the target, the engine's table
 * names in each, and how a refusal names where it stands. The single form's
 * default namespace goes unnamed, as it always has, where both sides are
 * one namespace; a list, or a copy from one namespace into another, names
 * the store of every refusal, the default namespace among them.
 * @param {any} options @param {string} namespaceAt - how a bad namespace is named
 * @param {boolean} list
 */
function storeOf(options, namespaceAt, list) {
  const { from, to } = namespacesOf(options.namespace, namespaceAt);
  const moved = from !== to;
  const sideOf = (/** @type {string | undefined} */ namespace) => ({
    namespace, names: engineNames(namespace),
    where: namespace !== undefined || list || moved ? ` in ${namespaceWords(namespace)}` : '',
  });
  const source = sideOf(from), target = sideOf(to);
  return {
    model: options.model, expressions: options.expressions, registerFunctions: options.registerFunctions,
    source, target, moved,
    // a refusal of the pair: the source's table and the target's
    where: moved ? ` from ${namespaceWords(from)} into ${namespaceWords(to)}` : source.where,
  };
}

/**
 * The stores a call copies, each read and checked before anything opens:
 * the single form's one store, or each entry of `stores`. The list form
 * takes every store's options in its own entry, so a call giving `stores`
 * and one store's options beside it is refused rather than guessed at; and
 * each namespace is written by one entry, since a second entry would copy
 * its rows again into the tables the first has just filled.
 * @param {any} options @returns {any[]}
 */
function storesOf(options) {
  if (options?.stores === undefined) {
    if (options === undefined || options.model === undefined || options.model === null || typeof options.model !== 'object')
      throw new TypeError('transferStore() needs { model }: the model both stores are at, or { stores } to copy several namespaces');
    return [storeOf(options, "transferStore() option 'namespace'", false)];
  }
  for (const name of STORE_OPTIONS)
    if (options[name] !== undefined)
      throw new TypeError(`transferStore() takes { stores } or { model, namespace? }, not both: give option '${name}' `
        + "in each entry of 'stores'");
  if (!Array.isArray(options.stores) || options.stores.length === 0)
    throw new TypeError("transferStore() option 'stores' must be a non-empty array of "
      + '{ model, namespace?, expressions?, registerFunctions? }, one per namespace');
  const seen = new Set();
  return options.stores.map((/** @type {any} */ entry, /** @type {number} */ i) => {
    const at = `transferStore() stores[${i}]`;
    readOptions(entry, STORE_OPTIONS, at);
    if (entry === undefined || entry.model === undefined || entry.model === null || typeof entry.model !== 'object')
      throw new TypeError(`${at} needs { model }: the model both stores are at in its namespace`);
    const store = storeOf(entry, `${at} member 'namespace'`, true);
    // a second entry writing a namespace would copy its rows again into the tables the first has just filled
    if (seen.has(store.target.namespace))
      throw new TypeError(`${at} names ${namespaceWords(store.target.namespace)} a second time as the namespace it writes: `
        + 'give each namespace one entry');
    seen.add(store.target.namespace);
    return store;
  });
}

/** @typedef {string | { from: string | null, to: string | null }} TransferNamespace */

/**
 * Copy a store's rows from one engine to another, or scan them with no
 * target; given `stores`, several namespaces of one database in the same one
 * snapshot and one target transaction. See the module comment and
 * MIGRATION-FORMAT §6.5.
 * @param {{ driver: any, path?: string, busyTimeout?: number }} source - never written
 * @param {{ driver: any, path?: string, busyTimeout?: number } | null} target - opened and
 *   migrated to the model on its own engine beforehand, its model tables empty; `null` scans
 * @param {{ model?: any, namespace?: TransferNamespace, expressions?: Record<string, any>,
 *   registerFunctions?: (connection: any) => any, batchSize?: number,
 *   stores?: { model: any, namespace?: TransferNamespace, expressions?: Record<string, any>,
 *     registerFunctions?: (connection: any) => any }[] }} options
 * @returns {Promise<any>} the report: one store's, or the list form's record of each
 */
export async function transferStore(source, target, options) {
  checkSide(source, 'source');
  if (target !== null) checkSide(target, 'target');
  readOptions(options, TRANSFER_OPTIONS, 'transferStore()');
  const stores = storesOf(options);
  const list = options.stores !== undefined;
  const size = options.batchSize ?? WINDOW_ROWS;
  if (!Number.isSafeInteger(size) || size < 1) throw new TypeError("transferStore() option 'batchSize' must be a positive integer");
  /** @type {any} */ let from = null;
  /** @type {any} */ let to = null;
  let phase = 'opening the source';
  try {
    from = await openSide(source, true);
    if (target !== null) {
      phase = 'opening the target';
      to = await openSide(target, false);
      if (await placeOf(from) === await placeOf(to)) throw refuse('the source and the target are one store: a transfer copies a store into another');
    }
    // a store that owns a namespace the copy reads or writes, by a lease of
    // its own, keeps writing beside it; a scan copies nothing
    const leasedOn = (/** @type {'source' | 'target'} */ side) => /** @type {string[]} */ ([...new Set(stores
      .map((store) => store[side].namespace).filter((namespace) => namespace !== undefined))]);
    const read = leasedOn('source'), written = leasedOn('target');
    const { now } = resolveRuntime(undefined);
    if (to !== null) {
      phase = 'reading the owner leases';
      await refuseNamespaceLeases(from, now, 'a transfer out of this database', read);
      await refuseNamespaceLeases(to, now, 'a transfer into this database', written);
    }
    /** @type {any[]} */ const plans = [];
    for (const store of stores) {
      phase = `reading the model's tables${store.where}`;
      const sourcePlan = transferTablesOf(from, store.model, store.source.namespace, store.expressions);
      const targetPlan = to === null ? null : transferTablesOf(to, store.model, store.target.namespace, store.expressions);
      plans.push({ ...store, sourceOwned: sourcePlan.tables, sourcePhysical: sourcePlan.physical,
        targetOwned: targetPlan?.tables ?? null, targetPhysical: targetPlan?.physical ?? null });
    }
    for (const store of plans) {
      phase = `checking the source's history${store.source.where}`;
      await checkAtHead(from, source, 'source', store, store.source);
      if (to !== null && target !== null) {
        phase = `checking the target's history${store.target.where}`;
        await checkAtHead(to, target, 'target', store, store.target);
      }
    }
    const sourceIsSqlite = from.dialect.name === 'sqlite';
    // a value PostgreSQL cannot hold is looked for where it can come from: a SQLite source, scanned or copied to PostgreSQL
    const checks = { strings: sourceIsSqlite && (to === null || to.dialect.name === 'postgres') };
    const sides = { from: { dialect: from.dialect.name }, to: to === null ? null : { dialect: to.dialect.name } };
    phase = 'reading the source';
    return await from.transaction(async (/** @type {any} */ scope) => {
      // pass one, for every store before any is copied: count, hash and scan every row in the one snapshot
      /** @type {any[]} */ const scans = [];
      for (const store of plans) scans.push(await scanStore(scope, store, checks, size, sides));
      const reports = scans.map((scan) => scan.report);
      const answer = !list ? reports[0] : {
        format: TRANSFER_STORES_REPORT_FORMAT,
        version: TRANSFER_STORES_REPORT_VERSION,
        from: sides.from,
        to: sides.to,
        scanned: to === null,
        stores: reports,
      };
      if (to === null) return answer;
      const refusedCount = reports.reduce((count, report) => count + report.refusedCount, 0);
      if (refusedCount > 0) {
        const first = scans.flatMap((scan) => scan.report.refused.map((/** @type {any} */ r) => `${r.reason} in table '${r.table}'`
          + `${scan.store.source.where} at key ${JSON.stringify(r.key)}, column '${r.column}'${r.path === '' ? '' : ` path '${r.path}'`}`))
          .slice(0, 3).join('; ');
        throw Object.assign(refuse(`the source holds ${refusedCount} value(s) the ${to.dialect.name} target cannot hold as read `
          + `(${first}${refusedCount > 3 ? '; …' : ''}); the error's report names each — change them in the source, then transfer; `
          + 'nothing was written'), { report: answer });
      }
      phase = 'copying into the target';
      await copyInto(scope, to, scans, size, (/** @type {any} */ write) =>
        refuseNamespaceLeases(write, now, 'a transfer into this database', written));
      return answer;
    }, undefined, 'deferred', from.dialect.name === 'postgres' ? { isolation: 'repeatable read' } : undefined);
  }
  catch (error) {
    if (error instanceof DbCompileError) throw error;
    throw wrapDriverError(error, { code: 'JD0029', reason: `the transfer failed while ${phase}; the target is as it was`, always: true });
  }
  finally {
    for (const connection of [to, from]) {
      try { await connection?.close(); }
      catch { /* nothing the transfer wrote depends on it */ }
    }
  }
}

/**
 * Read one store of the source inside the source's snapshot: refuse a
 * replication row, list what is not carried, and count, hash and scan every
 * row of its tables. Answers the store's report (the single form's shape)
 * with the tables and sums its copy needs.
 * @param {any} scope - the source's read transaction
 * @param {any} store - one store's copy, with `sourceOwned`
 * @param {{ strings: boolean }} checks @param {number} size
 * @param {{ from: any, to: any }} sides - the report's dialects
 */
async function scanStore(scope, store, checks, size, sides) {
  const { namespace, names, where } = store.source;
  const sourceTables = [...modelTables(scope, store.sourceOwned, namespace, store.sourcePhysical,
    await physicalReferencesOf(scope, store.sourcePhysical, namespace)), ...await engineTables(scope, namespace)];
  // a SQLite AUTOINCREMENT table's next key, which may lie past its highest row (a deleted row's key is never reused)
  /** @type {Map<string, number>} */ const sequences = new Map();
  if (scope.dialect.name === 'sqlite' && sourceTables.some((spec) => spec.kind === 'physical')
    && (await rowsOf(scope, sqliteNamespaceMove.sequenceExists('main'))).length > 0) {
    const counters = new Map((await rowsOf(scope, sqliteNamespaceMove.sequences('main'))).map((row) => [String(row.name), Number(row.seq)]));
    for (const spec of sourceTables)
      if (spec.kind === 'physical' && spec.allocated !== null && counters.has(spec.table))
        sequences.set(spec.name, /** @type {number} */ (counters.get(spec.table)));
  }
  // what the target keeps of its own, and what a source may not hold
  const notCarried = [];
  for (const { member, kind, refused } of [...ENGINE_NOT_CARRIED,
    ...Object.keys(names.replication).map((member) => ({ member, kind: 'replication', refused: true }))]) {
    // the owner lease: the database lease's table, and a store namespace's own beside it where the file holds one
    const tables = member === 'owner' ? [OWNER_TABLE, ...(namespace === undefined ? [] : [names.owner])]
      : [member in names.replication ? /** @type {any} */ (names.replication)[member] : /** @type {any} */ (names)[member]];
    for (const table of tables) {
      if ((await rowsOf(scope, scope.dialect.introspect.tableExists(), [table])).length === 0) continue;
      const rows = await countOf(scope, table);
      if (refused && rows > 0)
        throw refuse(`the source's table '${logicalName(namespace, table)}'${where} holds ${rows} row(s), which a transfer does not `
          + `carry (replication state names the source's own rows: detach the replica first); nothing was written`);
      notCarried.push({ table: table === names.owner && table !== OWNER_TABLE ? table : logicalName(namespace, table), kind, rows });
    }
  }
  /** @type {Map<string, TableSum>} */ const sums = new Map();
  /** @type {any[]} */ const refused = [];
  let refusedCount = 0;
  for (const spec of sourceTables) {
    const sum = new TableSum();
    sums.set(spec.name, sum);
    await eachWindow(scope, spec, spec.logical, size, async (rows) => {
      for (const row of rows) {
        const logical = logicalRow(spec, row);
        /** @type {any[]} */ const found = [];
        refusalsOf(spec, row, logical, checks, found);
        refusedCount += found.length;
        refused.push(...found.slice(0, Math.max(0, MAX_REFUSALS - refused.length)));
        await sum.add(logical);
      }
    });
  }
  const report = {
    format: TRANSFER_REPORT_FORMAT,
    version: store.moved ? TRANSFER_REPORT_MOVED_VERSION : TRANSFER_REPORT_VERSION,
    from: sides.from,
    to: sides.to,
    namespace: store.moved ? { from: namespace ?? null, to: store.target.namespace ?? null } : namespace ?? null,
    scanned: sides.to === null,
    tables: sourceTables.map((spec) => {
      const sum = /** @type {TableSum} */ (sums.get(spec.name));
      return { table: spec.name, kind: spec.kind, rows: sum.rows, hash: sum.hash };
    }),
    notCarried,
    refused,
    refusedCount,
  };
  return { store, sourceTables, sums, sequences, report };
}

/**
 * Copy every store's tables into the target inside ONE target transaction,
 * then read the target back and refuse, rolling back, any table whose rows
 * or hash differ from the source's. Every store's tables are paired and
 * checked before the first row goes in, and every one is read back before
 * the commit, so a refusal in any store leaves all of them as they were.
 * @param {any} scope - the source's read transaction
 * @param {any} to - the target connection
 * @param {any[]} scans - each store's scan ({@link scanStore})
 * @param {number} size
 * @param {(write: any) => any} leases - refuses, inside the target's write
 *   transaction, while a namespace's own lease taken since the copy began is live
 */
async function copyInto(scope, to, scans, size, leases) {
  const dialect = to.dialect, postgres = dialect.name === 'postgres';
  if (!postgres) {
    // an index or a trigger the insert runs may call the engine's functions, or the host's: each host's once, as stores may share one
    await registerDeriveFunctions(to);
    for (const register of new Set(scans.map((scan) => scan.store.registerFunctions))) await register?.(to);
  }
  await to.transaction(async (/** @type {any} */ write) => {
    await leases(write);
    /** @type {{ store: any, sums: Map<string, TableSum>, pairs: any[] }[]} */ const copies = [];
    for (const { store, sourceTables, sums, sequences } of scans) {
      const { namespace, where } = store.target;
      const targetTables = [...modelTables(to, store.targetOwned, namespace, store.targetPhysical), ...await engineTables(write, namespace)];
      const pairs = pairTables(sourceTables, targetTables, store.where);
      for (const { to: twin } of pairs) if (twin?.kind === 'physical') await checkPhysicalTarget(write, twin, where);
      const occupied = [];
      for (const spec of targetTables) if (await holdsRows(write, spec.table)) occupied.push(spec.name);
      if (occupied.length > 0)
        throw refuse(`the target's table(s) ${occupied.map((n) => `'${n}'`).join(', ')}${where} hold rows: a transfer copies into `
          + 'a store whose tables are empty; nothing was written');
      for (const { from: spec, to: twin } of pairs)
        if (twin === undefined && sums.get(spec.name)?.rows)
          throw refuse(`the target holds no table '${spec.name}'${where}, which the source's ${sums.get(spec.name)?.rows} row(s) need: `
            + (spec.kind === 'job-schedules'
              ? 'the first schedule a store writes creates it, so write one on the target store and unschedule it '
                + '(jobs.schedule, then jobs.unschedule), then transfer'
              : 'open the target store once with jobs, so its tables exist, then transfer'));
      copies.push({ store, sums, sequences, pairs });
    }
    // a trigger of the target's runs for every row the copy writes: read now, as a
    // failed PostgreSQL transaction answers nothing, so a failed copy names them
    const fired = [];
    for (const { store, pairs } of copies) {
      const tables = pairs.flatMap((/** @type {any} */ pair) => (pair.to === undefined ? [] : [pair.to.table]));
      for (const trigger of await triggersOn(write, tables))
        fired.push(`'${logicalName(store.target.namespace, trigger.name)}' on '${logicalName(store.target.namespace, trigger.table)}'`
          + store.target.where);
    }
    // foreign keys are checked once every table is copied: a cycle has no order of its own
    await write.exec(postgres ? 'SET CONSTRAINTS ALL DEFERRED' : dialect.tx.deferForeignKeys);
    try {
      for (const { pairs } of copies)
        for (const pair of pairs) if (pair.to !== undefined) await copyTable(scope, write, pair, size);
    }
    catch (error) {
      if (fired.length === 0 || error instanceof DbCompileError) throw error;
      throw wrapDriverError(error, { code: 'JD0029', always: true, reason: 'the transfer failed while copying into the target; the target '
        + `is as it was. Its trigger(s) ${fired.join(', ')} ran for every copied row, and one that writes a table the copy also fills `
        + 'fails it: create such a trigger after the transfer' });
    }
    if (postgres) {
      // a foreign key the copy left unmet refuses here, inside the transaction, rather than at its commit
      await write.exec('SET CONSTRAINTS ALL IMMEDIATE');
      // a key the database allocates goes on above the highest copied one
      for (const { pairs } of copies)
        for (const { to: twin } of pairs)
          if (twin?.allocated) await rowsOf(write, advancedSequenceSql(dialect, twin.table, twin.allocated));
    }
    else {
      for (const { sequences, pairs } of copies)
        for (const { from: spec, to: twin } of pairs)
          if (twin?.kind === 'physical' && sequences.has(spec.name)) await raiseSequence(write, twin, /** @type {number} */ (sequences.get(spec.name)));
      for (const { store, pairs } of copies) {
        for (const { to: twin } of pairs) {
          if (twin === undefined) continue;
          const violations = await rowsOf(write, sqliteNamespaceMove.foreignKeyCheck(dialect.quoteIdentifier(twin.table)));
          if (violations.length > 0)
            throw refuse(`the copy was rolled back: table '${twin.name}'${store.target.where} holds ${violations.length} row(s) whose foreign key `
              + `names no row of '${logicalName(store.target.namespace, String(violations[0].parent))}'; the target is as it was`);
        }
      }
    }
    // the target, read back in its own transaction, holds what the source holds
    for (const { store, sums, pairs } of copies) {
      for (const { from: spec, to: twin } of pairs) {
        if (twin === undefined) continue;
        const sum = new TableSum();
        await eachWindow(write, twin, spec.logical, size, async (rows) => {
          for (const row of rows)
            await sum.add(logicalRow(twin, row));
        });
        const want = /** @type {TableSum} */ (sums.get(spec.name));
        if (sum.rows !== want.rows || sum.hash !== want.hash)
          throw refuse(`the copy was rolled back: table '${spec.name}'${store.where} reads back ${sum.rows} row(s) hashing ${sum.hash} `
            + `where the source holds ${want.rows} hashing ${want.hash}; the target is as it was`);
      }
    }
  }, undefined, postgres ? 'deferred' : 'immediate');
}

/**
 * Copy one table's rows from the source's snapshot into the target's
 * transaction, a window at a time, in multi-row inserts.
 * @param {any} scope - the source's read transaction
 * @param {any} write - the target's transaction
 * @param {{ from: any, to: any }} pair - the source's table and the target's twin
 * @param {number} size
 */
async function copyTable(scope, write, { from: spec, to: twin }, size) {
  const dialect = write.dialect;
  if (twin.physical !== undefined) { await copyPhysicalTable(scope, write, spec, twin, size); return; }
  // the target's stored derived columns: copied where the source stores them too, else computed from the document
  const computed = twin.derived.filter((/** @type {string} */ name) => !spec.derived.includes(name));
  const copied = [...twin.logical, ...twin.derived.filter((/** @type {string} */ name) => spec.derived.includes(name))];
  const columns = [...copied, ...computed];
  const read = [...copied];
  if (computed.length > 0 && !read.includes(DOC_COLUMN)) read.push(DOC_COLUMN);
  const perStatement = Math.max(1, Math.min(size, Math.floor(MAX_PARAMETERS / Math.max(1, columns.length))));
  const insertSql = (/** @type {number} */ count) => {
    let at = 0;
    const row = () => `(${columns.map((name) => {
      const ref = dialect.parameterRef(++at, name);
      return twin.json.has(name) ? dialect.jsonEncode(ref) : ref;
    }).join(', ')})`;
    return `INSERT INTO ${dialect.quoteIdentifier(twin.table)} (${columns.map(dialect.quoteIdentifier).join(', ')}) `
      + `VALUES ${Array.from({ length: count }, row).join(', ')}`;
  };
  const valueOf = (/** @type {any} */ row, /** @type {string} */ name) => {
    const value = row[name];
    if (value === null || value === undefined) return null;
    if (twin.json.has(name) && !spec.json.has(name)) return JSON.stringify(value);
    if (spec.json.has(name) && !twin.json.has(name)) {
      const parsed = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' ? value : parsed;
    }
    return value;
  };
  await eachWindow(scope, spec, read, size, async (rows) => {
    for (let start = 0; start < rows.length; start += perStatement) {
      const chunk = rows.slice(start, start + perStatement);
      /** @type {any[]} */ const params = [];
      for (const row of chunk) {
        const doc = computed.length > 0 && typeof row[DOC_COLUMN] === 'string' ? JSON.parse(row[DOC_COLUMN]) : undefined;
        for (const name of copied) params.push(valueOf(row, name));
        for (const name of computed) {
          const derive = twin.derivedSpecs.get(name);
          params.push(doc === undefined || derive?.segments === undefined ? null : derivedValue(derive, memberAt(doc, derive.segments)));
        }
      }
      await useStatementOnce(write, insertSql(chunk.length), (statement) => statement.run(params));
    }
  });
}

/**
 * Refuse a target whose physical table cannot take the copy, before a row
 * is written: the table is the application's, created by the target's own
 * chain, so a copy never creates it or a column of it. It must hold every
 * column the layout declares, and a column the layout does not declare,
 * which the copy leaves to the table, must take a value of its own: a
 * NOT NULL one needs a default, an identity or a generated expression.
 * @param {any} write - the target's transaction @param {any} twin - the target's table
 * @param {string} where - the store's namespace, as a refusal names it
 */
async function checkPhysicalTarget(write, twin, where) {
  const introspect = write.dialect.introspect;
  if ((await rowsOf(write, introspect.tableExists(), [twin.table])).length === 0)
    throw refuse(`the target holds no table '${twin.name}'${where}, which the model maps '${twin.entity}' to: the table is the `
      + "application's, so create it on the target through the target's own chain, then transfer; nothing was written");
  const held = await rowsOf(write, introspect.columns(twin.table));
  const names = new Set(held.map((row) => String(row.name)));
  const missing = twin.physical.columns.filter((/** @type {any} */ column) => !names.has(column.physical));
  if (missing.length > 0)
    throw refuse(`the target's table '${twin.name}'${where} holds no column ${missing.map((/** @type {any} */ c) => `'${c.physical}'`).join(', ')}, `
      + `which the model declares for '${twin.entity}': add it on the target through the target's own chain, then transfer; nothing was written`);
  const declared = new Set(twin.all);
  const unfilled = held.filter((row) => !declared.has(String(row.name)) && Number(row.hidden ?? 0) === 0 && Number(row.not_null) !== 0
    && (row.default_value === null || row.default_value === undefined) && !row.identity);
  if (unfilled.length > 0)
    throw refuse(`the target's table '${twin.name}'${where} holds the NOT NULL column(s) ${unfilled.map((row) => `'${row.name}'`).join(', ')} `
      + 'with no default, which the model does not declare, so a copied row has no value for it: declare the column in the '
      + 'layout, or give it a default on the target, then transfer; nothing was written');
}

/**
 * Copy a physical layout's rows: each declared column read as the source's
 * store reads it, decoded by its codec to the value the entity answers,
 * then encoded by the target's codec of the same member and written to the
 * column the target's layout names. On PostgreSQL an identity column
 * GENERATED ALWAYS takes the copied key (`OVERRIDING SYSTEM VALUE`, which a
 * table without one ignores).
 * @param {any} scope - the source's read transaction @param {any} write - the target's transaction
 * @param {any} spec - the source's table @param {any} twin - the target's table @param {number} size
 */
async function copyPhysicalTable(scope, write, spec, twin, size) {
  const dialect = write.dialect;
  const columns = twin.logical.map((/** @type {string} */ name) => twin.physical.byMember.get(name));
  const perStatement = Math.max(1, Math.min(size, Math.floor(MAX_PARAMETERS / Math.max(1, columns.length))));
  const overriding = dialect.name === 'postgres' ? ' OVERRIDING SYSTEM VALUE' : '';
  const insertSql = (/** @type {number} */ count) => {
    let at = 0;
    const row = () => `(${columns.map((/** @type {any} */ column) => dialect.parameterRef(++at, column.physical)).join(', ')})`;
    return `INSERT INTO ${dialect.quoteIdentifier(twin.table)} (${columns.map((/** @type {any} */ c) => dialect.quoteIdentifier(c.physical)).join(', ')})`
      + `${overriding} VALUES ${Array.from({ length: count }, row).join(', ')}`;
  };
  await eachWindow(scope, spec, spec.logical, size, async (rows) => {
    for (let start = 0; start < rows.length; start += perStatement) {
      const chunk = rows.slice(start, start + perStatement);
      /** @type {any[]} */ const params = [];
      for (const row of chunk) {
        const logical = logicalRow(spec, row);
        for (const column of columns) params.push(column.codecPlan.encode(logical[column.name]));
      }
      await useStatementOnce(write, insertSql(chunk.length), (statement) => statement.run(params));
    }
  });
}

/**
 * Raise a SQLite target's AUTOINCREMENT counter to the source's, which may
 * lie past the highest copied key: SQLite raises it itself to the highest
 * key a copy inserts, but a key the source handed out and then deleted is
 * one AUTOINCREMENT never hands out again, so the target does not either.
 * @param {any} write - the target's transaction @param {any} twin - the target's table @param {number} seq - the source's counter
 */
async function raiseSequence(write, twin, seq) {
  // only a table declared AUTOINCREMENT keeps a counter, and SQLite creates the counters' table with the first such table
  const created = (await rowsOf(write, sqliteNamespaceMove.catalog('main')))
    .find((row) => row.type === 'table' && row.name === twin.table)?.sql;
  if (typeof created !== 'string' || !/\bautoincrement\b/i.test(created)
    || (await rowsOf(write, sqliteNamespaceMove.sequenceExists('main'))).length === 0) return;
  const held = (await rowsOf(write, sqliteNamespaceMove.sequences('main'))).find((row) => row.name === twin.table);
  if (held !== undefined && Number(held.seq) >= seq) return;
  await useStatementOnce(write, sqliteNamespaceMove.clearSequence(), (statement) => statement.run([twin.table]));
  await useStatementOnce(write, sqliteNamespaceMove.setSequence(), (statement) => statement.run([twin.table, seq]));
}
