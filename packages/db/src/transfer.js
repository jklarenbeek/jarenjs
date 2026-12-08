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
 * The source is never written: a SQLite file is opened read-only, and a
 * PostgreSQL schema is read in one REPEATABLE READ transaction. Both sides
 * must record the given model as the head of their history, and hold the
 * shape it plans ({@link checkAtHead}).
 *
 * Tables are mapped by the model, never by a catalog scan: each collection,
 * owned entity and join table as the open plans it on each engine, and the
 * job queue, its checkpoints and its schedules. Each table's columns are the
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
import { useStatementOnce } from './driver.js';
import { DbCompileError, ROUNDED_INTEGERS, wrapDriverError } from './errors.js';
import { readOptions } from './options.js';
import { checkNamespace, engineNames, logicalName } from './engine-metadata.js';
import { creationOrder, DOC_COLUMN, KEY_COLUMN } from './ddl.js';
import { derivedValue, memberAt, registerDeriveFunctions } from './derive.js';
import { readMigrationHistory } from './migration-history.js';
import { modelIdentity } from './migration-identity.js';
import { advancedSequenceSql, modelShapeDrift, shapeHash, transferTablesOf } from './migrate.js';

/** The options `transferStore` reads. */
const TRANSFER_OPTIONS = Object.freeze(['model', 'namespace', 'expressions', 'registerFunctions', 'batchSize']);

/** The report's format name and version: a reader that meets another refuses it. */
const TRANSFER_REPORT_FORMAT = 'jaren-transfer-report';
const TRANSFER_REPORT_VERSION = 1;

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

/** Bytes as lower-case hex. @param {Uint8Array} bytes */
const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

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
    if (ArrayBuffer.isView(value)) return JSON.stringify({ bytes: hexOf(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) });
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
    return `sqlite:${(await rowsOf(connection, 'PRAGMA database_list')).find((row) => row.name === 'main')?.file ?? ''}`;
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
 * @param {any} model @param {string | undefined} namespace @param {any} options
 */
async function checkAtHead(connection, side, which, model, namespace, options) {
  const names = engineNames(namespace);
  const observed = await readMigrationHistory(connection, false, names);
  const rows = observed.history.rows;
  const where = namespace === undefined ? '' : ` in namespace '${namespace}'`;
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
  const drift = await modelShapeDrift(side.driver, connection, model, namespace, options.registerFunctions, options.expressions);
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
 * @param {any} connection @param {any} owned - `transferTablesOf(...).tables`
 * @param {string | undefined} namespace
 */
function modelTables(connection, owned, namespace) {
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
  // parents first: a foreign key's table, and the entity a rule's insert program finds a row of
  const referencesOf = (/** @type {string} */ name) => {
    const plan = owned.entityPlans.get(name);
    if (plan === undefined) return [];
    const rules = owned.mapping?.entities?.[name]?.invariants ?? [];
    return [...(plan.expectedForeignKeys ?? []).map((/** @type {any} */ fk) => logicalName(namespace, fk.references)),
      ...rules.flatMap((/** @type {any} */ rule) => probedEntities(rule.assert))];
  };
  const order = [...owned.plans.keys(), ...creationOrder([...owned.entityPlans.keys()], referencesOf)];
  return order.map((name) => tables.get(name));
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
 * @param {any} scope @param {any} spec @param {string[]} columns @param {number} size
 * @param {(rows: any[]) => Promise<void>} onRows
 */
async function eachWindow(scope, spec, columns, size, onRows) {
  const dialect = scope.dialect, q = dialect.quoteIdentifier;
  const select = columns.map((name) => (spec.json.has(name) ? `${dialect.jsonText(q(name))} AS ${q(name)}` : q(name))).join(', ');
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
 * @param {any[]} from @param {any[]} to
 */
function pairTables(from, to) {
  const byName = new Map(to.map((spec) => [spec.name, spec]));
  return from.map((spec) => {
    const twin = byName.get(spec.name);
    if (twin === undefined) return { from: spec, to: undefined };
    const missing = spec.logical.filter((/** @type {string} */ name) => !twin.logical.includes(name));
    const extra = twin.logical.filter((/** @type {string} */ name) => !spec.logical.includes(name));
    if (missing.length > 0 || extra.length > 0)
      throw refuse(`table '${spec.name}' holds other columns on the two sides (${[...missing.map((/** @type {string} */ n) => `${n} on the source only`),
        ...extra.map((/** @type {string} */ n) => `${n} on the target only`)].join(', ')}); upgrade the table that an earlier release created, then transfer`);
    return { from: spec, to: twin };
  });
}

/**
 * Copy a store's rows from one engine to another, or scan them with no
 * target. See the module comment and MIGRATION-FORMAT §6.5.
 * @param {{ driver: any, path?: string, busyTimeout?: number }} source - never written
 * @param {{ driver: any, path?: string, busyTimeout?: number } | null} target - opened and
 *   migrated to the model on its own engine beforehand, its model tables empty; `null` scans
 * @param {{ model: any, namespace?: string, expressions?: Record<string, any>,
 *   registerFunctions?: (connection: any) => any, batchSize?: number }} options
 * @returns {Promise<any>} the report
 */
export async function transferStore(source, target, options) {
  checkSide(source, 'source');
  if (target !== null) checkSide(target, 'target');
  readOptions(options, TRANSFER_OPTIONS, 'transferStore()');
  if (options === undefined || options.model === undefined || options.model === null || typeof options.model !== 'object')
    throw new TypeError('transferStore() needs { model }: the model both stores are at');
  const namespace = checkNamespace(options.namespace, "transferStore() option 'namespace'");
  const size = options.batchSize ?? WINDOW_ROWS;
  if (!Number.isSafeInteger(size) || size < 1) throw new TypeError("transferStore() option 'batchSize' must be a positive integer");
  const model = options.model;
  const names = engineNames(namespace);
  const where = namespace === undefined ? '' : ` in namespace '${namespace}'`;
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
    phase = 'reading the model\'s tables';
    const sourcePlan = transferTablesOf(from, model, namespace, options.expressions);
    if (sourcePlan.tables === null)
      throw refuse(`the model maps ${sourcePlan.physical.map((name) => `'${name}'`).join(', ')} to the application's own `
        + 'table (a physical layout), whose rows a transfer does not carry: copy those tables with the application, '
        + 'or transfer a model without them');
    const targetPlan = to === null ? null : transferTablesOf(to, model, namespace, options.expressions);
    phase = 'checking the source\'s history';
    await checkAtHead(from, source, 'source', model, namespace, options);
    if (to !== null && target !== null) {
      phase = 'checking the target\'s history';
      await checkAtHead(to, target, 'target', model, namespace, options);
    }
    const sourceIsSqlite = from.dialect.name === 'sqlite';
    // a value PostgreSQL cannot hold is looked for where it can come from: a SQLite source, scanned or copied to PostgreSQL
    const checks = { strings: sourceIsSqlite && (to === null || to.dialect.name === 'postgres') };
    phase = 'reading the source';
    return await from.transaction(async (/** @type {any} */ scope) => {
      const sourceTables = [...modelTables(from, sourcePlan.tables, namespace), ...await engineTables(scope, namespace)];
      // what the target keeps of its own, and what a source may not hold
      const notCarried = [];
      for (const { member, kind, refused } of [...ENGINE_NOT_CARRIED,
        ...Object.keys(names.replication).map((member) => ({ member, kind: 'replication', refused: true }))]) {
        const table = member in names.replication ? /** @type {any} */ (names.replication)[member] : /** @type {any} */ (names)[member];
        if ((await rowsOf(scope, scope.dialect.introspect.tableExists(), [table])).length === 0) continue;
        const rows = await countOf(scope, table);
        if (refused && rows > 0)
          throw refuse(`the source's table '${logicalName(namespace, table)}'${where} holds ${rows} row(s), which a transfer does not `
            + `carry (replication state names the source's own rows: detach the replica first); nothing was written`);
        notCarried.push({ table: logicalName(namespace, table), kind, rows });
      }
      // pass one: count, hash and scan every row in the one snapshot
      const sums = new Map();
      /** @type {any[]} */ const refused = [];
      let refusedCount = 0;
      for (const spec of sourceTables) {
        const sum = new TableSum();
        sums.set(spec.name, sum);
        await eachWindow(scope, spec, spec.logical, size, async (rows) => {
          for (const row of rows) {
            const logical = Object.fromEntries(spec.logical.map((/** @type {string} */ name) => [name, logicalValue(spec, name, row[name])]));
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
        version: TRANSFER_REPORT_VERSION,
        from: { dialect: from.dialect.name },
        to: to === null ? null : { dialect: to.dialect.name },
        namespace: namespace ?? null,
        scanned: to === null,
        tables: sourceTables.map((spec) => ({ table: spec.name, kind: spec.kind, rows: sums.get(spec.name).rows, hash: sums.get(spec.name).hash })),
        notCarried,
        refused,
        refusedCount,
      };
      if (to === null || targetPlan === null || targetPlan.tables === null) return report;
      if (refusedCount > 0) {
        const first = refused.slice(0, 3).map((r) => `${r.reason} in table '${r.table}' at key ${JSON.stringify(r.key)}, `
          + `column '${r.column}'${r.path === '' ? '' : ` path '${r.path}'`}`).join('; ');
        throw Object.assign(refuse(`the source holds ${refusedCount} value(s) the ${to.dialect.name} target cannot hold as read `
          + `(${first}${refusedCount > 3 ? '; …' : ''}); the error's report names each — change them in the source, then transfer; `
          + 'nothing was written'), { report });
      }
      phase = 'copying into the target';
      return await copyInto(scope, to, targetPlan.tables, sourceTables, sums, report, { namespace, where, size, options });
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
 * Copy every source table into the target inside one target transaction,
 * then read the target back and refuse, rolling back, any table whose rows
 * or hash differ from the source's.
 * @param {any} scope - the source's read transaction
 * @param {any} to - the target connection
 * @param {any} owned - the target's planned tables
 * @param {any[]} sourceTables @param {Map<string, TableSum>} sums @param {any} report
 * @param {{ namespace: string | undefined, where: string, size: number, options: any }} context
 */
async function copyInto(scope, to, owned, sourceTables, sums, report, { namespace, where, size, options }) {
  const dialect = to.dialect, q = dialect.quoteIdentifier, postgres = dialect.name === 'postgres';
  if (!postgres) {
    // an index or a trigger the insert runs may call the engine's functions, or the host's
    await registerDeriveFunctions(to);
    await options.registerFunctions?.(to);
  }
  return to.transaction(async (/** @type {any} */ write) => {
    const targetTables = [...modelTables(to, owned, namespace), ...await engineTables(write, namespace)];
    const pairs = pairTables(sourceTables, targetTables);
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
    // foreign keys are checked once every table is copied: a cycle has no order of its own
    await write.exec(postgres ? 'SET CONSTRAINTS ALL DEFERRED' : 'PRAGMA defer_foreign_keys = ON');
    for (const { from: spec, to: twin } of pairs) {
      if (twin === undefined) continue;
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
        return `INSERT INTO ${q(twin.table)} (${columns.map(q).join(', ')}) VALUES ${Array.from({ length: count }, row).join(', ')}`;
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
    if (postgres) {
      // a foreign key the copy left unmet refuses here, inside the transaction, rather than at its commit
      await write.exec('SET CONSTRAINTS ALL IMMEDIATE');
      // a key the database allocates goes on above the highest copied one
      for (const { to: twin } of pairs)
        if (twin?.allocated) await rowsOf(write, advancedSequenceSql(dialect, twin.table, twin.allocated));
    }
    else {
      for (const { to: twin } of pairs) {
        if (twin === undefined) continue;
        const violations = await rowsOf(write, 'SELECT "parent" FROM pragma_foreign_key_check(?)', [twin.table]);
        if (violations.length > 0)
          throw refuse(`the copy was rolled back: table '${twin.name}' holds ${violations.length} row(s) whose foreign key `
            + `names no row of '${logicalName(namespace, String(violations[0].parent))}'; the target is as it was`);
      }
    }
    // the target, read back in its own transaction, holds what the source holds
    for (const { from: spec, to: twin } of pairs) {
      if (twin === undefined) continue;
      const sum = new TableSum();
      await eachWindow(write, twin, spec.logical, size, async (rows) => {
        for (const row of rows)
          await sum.add(Object.fromEntries(spec.logical.map((/** @type {string} */ name) => [name, logicalValue(twin, name, row[name])])));
      });
      const want = /** @type {TableSum} */ (sums.get(spec.name));
      if (sum.rows !== want.rows || sum.hash !== want.hash)
        throw refuse(`the copy was rolled back: table '${spec.name}' reads back ${sum.rows} row(s) hashing ${sum.hash} where the `
          + `source holds ${want.rows} hashing ${want.hash}; the target is as it was`);
    }
    return report;
  }, undefined, postgres ? 'deferred' : 'immediate');
}
