//@ts-check
/**
 * @file Shared db test doubles: a bun:sqlite-shaped Database over
 * node:sqlite (so the Bun adapter's whole open path runs under Node),
 * an all-asynchronous injected wasm handle (so every driver method is
 * exercised returning promises), an injected handle whose capability
 * DECLARATION the caller picks (so a declaration-selected branch runs
 * under Node), a driver that records the statements it executes, a
 * temp-file helper for the file-backed reopen scenarios, a queue poll
 * that fails on a stall rather than on a slow host, and a planned link as
 * the previous program spelling holds its rule functions.
 */

import * as assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { chain, explainMapping, rtreeDdl, openStore } from '@jarenjs/db';
import { adaptNodeDatabase, nodeDriver } from '@jarenjs/db/node';
import { compareCodePoints } from '@jarenjs/core/string';
import { planEntity } from '../../packages/db/src/ddl.js';
import { CURRENT_SPELLING } from '../../packages/db/src/dialects/program-spellings.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** A bun:sqlite-shaped Database over node:sqlite. */
export class BunShapedDatabase {
  /** @param {string} dbPath */
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
  }
  /** @param {string} sql */
  run(sql) {
    this.db.exec(sql);
  }
  /** @param {string} sql */
  prepare(sql) {
    const statement = this.db.prepare(sql);
    return {
      /** @param {any[]} params */
      run: (...params) => statement.run(...params),
      // real bun:sqlite answers NULL for a missing row (node:sqlite
      // answers undefined) — the double mimics bun so the adapter's
      // normalization is pinned by the packed run
      /** @param {any[]} params */
      get: (...params) => statement.get(...params) ?? null,
      /** @param {any[]} params */
      all: (...params) => statement.all(...params),
    };
  }
  close() {
    this.db.close();
  }
}

/**
 * An injected wasm handle whose EVERY method returns a promise —
 * exactly the shape a main-thread OPFS build has — backed by
 * node:sqlite underneath.
 * @returns {any}
 */
export function asyncWasmHandle() {
  return {
    synchronous: false,
    open: async (dbPath) => {
      const db = new DatabaseSync(dbPath);
      return {
        exec: async (sql) => db.exec(sql),
        prepare: async (sql) => {
          const statement = db.prepare(sql);
          return {
            run: async (params = []) => statement.run(...params),
            get: async (params = []) => statement.get(...params),
            all: async (params = []) => statement.all(...params),
          };
        },
        close: async () => db.close(),
      };
    },
  };
}

/**
 * An injected wasm handle over `node:sqlite` whose CAPABILITY
 * DECLARATION the caller chooses. It exists to run the branch a
 * driver's declaration selects — most of all the physical mapping of
 * derived index columns — under Node, without needing the runtime that
 * declares it: `bun:sqlite` exposes no `function`, so its columns are
 * stored rather than generated, and the same code path is what runs
 * here. The binding still EXPOSES `registerFunction`, so the branch
 * under test is the declaration and nothing else.
 * @param {{ userFunctions?: boolean,
 *   deterministicIndexableFunctions?: boolean, sessions?: boolean,
 *   pragmas?: readonly string[],
 *   maintenance?: Record<string, boolean> }} declares - `pragmas` narrows
 *   the configurable-pragma declaration (the whole closed set when
 *   absent); `maintenance` narrows the maintenance operations (all four
 *   when absent)
 * @returns {any}
 */
export function declaringWasmHandle(declares) {
  return {
    synchronous: true,
    declares,
    /** @param {string} dbPath */
    open: (dbPath) => {
      const db = new DatabaseSync(dbPath);
      return {
        /** @param {string} sql */
        exec: (sql) => db.exec(sql),
        /** @param {string} sql */
        prepare: (sql) => {
          const statement = db.prepare(sql);
          return {
            run: (params = []) => statement.run(...params),
            get: (params = []) => statement.get(...params),
            all: (params = []) => statement.all(...params),
            iterate: (params = []) => statement.iterate(...params),
          };
        },
        close: () => db.close(),
        registerFunction: (name, options, fn) => db.function(name, options, fn),
      };
    },
  };
}

/**
 * A driver wrapper that records every statement EXECUTED through it —
 * the two-run check needs to prove a second open runs no DDL, and
 * counting is the only way to say so by exit code.
 *
 * A transaction hands its callback a SCOPE whose `exec` reaches the raw
 * binding directly, so wrapping the connection alone would miss every
 * statement inside a transaction — which is where the shape work runs.
 * The scope is wrapped too, at every nesting depth.
 * @param {any} driver
 * @returns {{ driver: any, executed: string[] }}
 */
export function recordingDriver(driver) {
  /** @type {string[]} */
  const executed = [];
  /** @param {any} target @returns {any} */
  const recording = (target) => Object.freeze({
    ...target,
    /** @param {string} sql */
    exec: (sql) => {
      executed.push(String(sql));
      return target.exec(sql);
    },
    /** @param {(scope: any) => any} fn @param {any[]} rest - the signal and the mode, forwarded */
    transaction: (fn, ...rest) => target.transaction((scope) => fn(recording(scope)), ...rest),
  });
  return {
    executed,
    driver: {
      name: driver.name,
      dialect: driver.dialect,
      /** @param {string} dbPath @param {any} options */
      open: (dbPath, options) => chain(driver.open(dbPath, options), recording),
    },
  };
}

const removalRetryCodes = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

/**
 * Enforce the same finite removal budget even when a host accepts but
 * ignores rmSync's retry options. Windows may retain a deleted directory
 * entry briefly after its last handle closes. Ten linear 100ms retries
 * cover that race; a persistent handle still fails. Do not lengthen this
 * budget to hide a missing close or an undrained worker.
 * @param {string} dir
 * @param {typeof fs.rmSync} [remove]
 * @param {(milliseconds: number) => void} [wait]
 */
export function removeTempDirectory(dir, remove = fs.rmSync,
  wait = (milliseconds) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); }) {
  for (let retries = 0; ; retries++) {
    try {
      remove(dir, { recursive: true, force: true, maxRetries: 0 });
      return;
    }
    catch (error) {
      if (retries === 10 || !removalRetryCodes.has(error?.code)) throw error;
      wait((retries + 1) * 100);
    }
  }
}

/**
 * Poll a queue until `total` jobs are done. The test fails when the queue
 * stops progressing, not when a loaded host is slow: the window restarts
 * whenever another job completes, so only `windowMs` without a completion
 * reads as a stall.
 * @param {() => Promise<{ done: number }>} counts - the queue's counts
 * @param {number} total - the jobs the queue must complete
 * @param {string} what - the failure message's prefix
 * @param {number} [windowMs] - how long the queue may go without a completion
 * @returns {Promise<{ done: number }>} the final counts
 */
export async function untilJobsDone(counts, total, what, windowMs = 20_000) {
  let done = -1;
  let deadline = 0;
  for (;;) {
    const now = await counts();
    if (now.done === total) return now;
    if (now.done > done) {
      done = now.done;
      deadline = Date.now() + windowMs;
    }
    assert.ok(Date.now() < deadline, `${what}: stalled at ${JSON.stringify(now)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * A fresh temp database path plus its cleanup.
 * @returns {{ dbPath: string, cleanup: () => void }}
 */
export function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jaren-db-'));
  return { dbPath: path.join(dir, 'store.db'), cleanup: () => removeTempDirectory(dir) };
}

/**
 * Make `link` a symbolic link to `target`, or skip the running test where
 * this host may not make one: Windows refuses a symbolic link (`EPERM`) to a
 * process without the privilege, and a junction, which needs none, cannot
 * link a file. Any other failure throws.
 * @param {{ skip: (message?: string) => void }} t - the running test's context
 * @param {string} target
 * @param {string} link
 * @returns {boolean} whether the link exists: `false` once the test is skipped
 */
export function symlinkOrSkip(t, target, link) {
  try {
    fs.symlinkSync(target, link);
    return true;
  }
  catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EPERM') throw error;
    t.skip('this host does not let an unprivileged user create a symbolic link');
    return false;
  }
}

/**
 * The key a unique index adds on SQLite after the typed generated column of
 * the top-level member `member`: `''` for a value of the column's own kind,
 * a value of another kind as its text (a number as its double, a string
 * quoted, any other as its JSON type).
 * @param {string} member
 * @param {'TEXT' | 'REAL' | 'INTEGER'} type - the column's SQL type
 * @param {string} [doc] - the document column as the statement reads it
 * @returns {string}
 */
export function kindKey(member, type, doc = '"doc"') {
  const at = `${doc}, '$."${member}"'`;
  const number = `printf('%!.17g', CAST(json_extract(${at}) AS REAL) + 0.0)`;
  return type === 'TEXT'
    ? `(CASE json_type(${at}) WHEN 'text' THEN '' WHEN 'integer' THEN ${number} WHEN 'real' THEN ${number} ELSE json_type(${at}) END)`
    : `(CASE json_type(${at}) WHEN 'integer' THEN '' WHEN 'real' THEN '' WHEN 'text' THEN quote(json_extract(${at})) ELSE json_type(${at}) END)`;
}

/**
 * Open an adopted store over a fresh SQLite file prepared by `ddl`.
 * @param {string} ddl @param {Record<string, any>} entities
 * @returns {Promise<{ store: any, dbPath: string, close: () => Promise<void> }>}
 */
export async function adopted(ddl, entities) {
  const { dbPath, cleanup } = tempDbPath();
  const db = new DatabaseSync(dbPath);
  db.exec(ddl);
  db.close();
  const store = await openStore({ $model: '0.1', entities }, { driver: nodeDriver(), path: dbPath, adopt: true });
  return { store, dbPath, close: async () => { await store.close(); cleanup(); } };
}

/** How many schemas this process has created on the PostgreSQL server. */
let postgresSchemas = 0;

/**
 * The PostgreSQL twin of {@link adopted}: a schema of this test's own on
 * the server `JAREN_PG_URL` names, prepared by `ddl` with that schema as
 * the search path, every entity's layout qualified by it, and a pool of
 * at most two connections the store opens on (a test's own statements
 * share it); `close` drops the schema. `adopt: false` lets the store
 * create managed tables; `open` wraps the driver's open, for a test that
 * scripts what the catalog answers; `statements` collects the text of
 * every statement any session sends, the test's own included.
 * @param {string} ddl @param {Record<string, any>} entities
 * @param {{ label?: string, adopt?: boolean, statements?: string[],
 *   open?: (open: (...args: any[]) => any) => (...args: any[]) => any }} [options]
 * @returns {Promise<{ store: any, schema: string, pool: any, close: () => Promise<void> }>}
 */
export async function adoptedPostgres(ddl, entities, { label = 'keyset', adopt = true, statements = undefined, open = undefined } = {}) {
  const { default: pg } = await import('pg');
  const { postgresDriver } = await import('@jarenjs/db/postgres');
  const schema = `jaren_${label}_${process.pid}_${++postgresSchemas}`;
  const pool = new pg.Pool({ connectionString: process.env.JAREN_PG_URL, max: 2 });
  if (statements !== undefined) {
    pool.on('connect', (/** @type {any} */ client) => {
      const query = client.query.bind(client);
      client.query = (/** @type {any[]} */ ...args) => {
        statements.push(typeof args[0] === 'string' ? args[0] : String(args[0]?.text ?? ''));
        return query(...args);
      };
    });
  }
  const drop = async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await pool.end();
  };
  let store;
  try {
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      if (ddl.trim() !== '') {
        await client.query(`SET search_path TO "${schema}"`);
        await client.query(ddl);
      }
    }
    finally {
      await client.query('RESET search_path').catch(() => {});
      client.release();
    }
    const qualified = Object.fromEntries(Object.entries(entities).map(([name, entity]) => [name,
      entity.physical === undefined ? entity : { ...entity, physical: { schema, ...entity.physical } }]));
    const base = postgresDriver(pool, { schema });
    const driver = open === undefined ? base : { ...base, open: open((...args) => base.open(...args)) };
    store = await openStore({ $model: '0.1', entities: qualified }, { driver, adopt });
  }
  catch (error) {
    await drop();
    throw error;
  }
  return { store, schema, pool, close: async () => { await store.close(); await drop(); } };
}

/**
 * Every page of `spec` at `limit`, following continuations.
 * @param {any} set @param {any} spec @param {number} limit
 * @returns {Promise<{ items: any[], snapshots: boolean[] }>}
 */
export async function everyPage(set, spec, limit) {
  const items = [];
  const snapshots = [];
  /** @type {any} */
  let after;
  for (let pages = 0; pages < 100; pages++) {
    const page = await set.page(spec, { limit, ...(after === undefined ? {} : { after }) });
    items.push(...page.items);
    snapshots.push(page.snapshot);
    if (!page.hasMore) return { items, snapshots };
    after = page.continuation;
  }
  throw new Error('a hundred pages: the continuation does not advance');
}

/**
 * The order the engine gives decoded key values — code point for a
 * string (a text key, a uuid's lowercase text), BigInt for a bigint's
 * decimal string, numeric otherwise — over the keys in their declared
 * order: the oracle a page sequence over the key must equal.
 * @param {{ property: string, codec: string }[]} keys
 * @returns {(a: any, b: any) => number}
 */
export function keyComparator(keys) {
  const one = (/** @type {string} */ codec, /** @type {any} */ a, /** @type {any} */ b) => {
    if (codec === 'bigint') return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
    return typeof a === 'string' ? compareCodePoints(a, b) : a - b;
  };
  return (a, b) => {
    for (const { property, codec } of keys) {
      const order = one(codec, a[property], b[property]);
      if (order !== 0) return order;
    }
    return 0;
  };
}

/**
 * The FULL test-double dialect for the query layer: every spelling
 * primitive foreign (brackets, `@pN` refs, alien JSON functions), so a
 * plan rendered through it and through SQLite differ correspondingly —
 * the dialect proof repeated at the query layer.
 * @param {any} createDialect - `createDialect` from @jarenjs/db
 * @returns {any}
 */
/** The foreign spelling's own R*Tree shape: a different module name and
 * a different column order, so a mapping that reached for SQLite's
 * would show up as the wrong SQL rather than as the same SQL. */
/** The foreign spelling's own identifier quoting: brackets, with the
 * closing one doubled — an identifier that could close its own quoting
 * is the hole every dialect has to be proved not to have. */
const quoteIdentifier = (name) => `[${String(name).replace(/]/g, ']]')}]`;

/** The foreign spelling's guard on its configuration vocabulary: a
 * closed word, never interpolated caller text. */
const pragmaWord = (word) => {
  if (!/^[a-z_0-9-]+$/i.test(String(word)))
    throw new TypeError(`not a configuration keyword: '${word}'`);
  return String(word);
};

const DOUBLE_RTREE = Object.freeze({
  module: 'BOXTREE',
  columns: Object.freeze(['rid', 'x0', 'x1', 'y0', 'y1']),
});

export function fullDoubleDialect(createDialect) {
  return createDialect({
    name: 'double',
    // the foreign spelling has everything SQLite has except a binary
    // JSON type and an in-place ALTER — declared in full, because a
    // dialect that answers half the set is what the conformance kit
    // exists to catch
    capabilities: {
      jsonb: false,
      generatedColumns: true,
      indexableGeneratedColumns: true,
      untypedColumns: true,
      returning: true,
      upsert: true,
      savepoints: true,
      savepointStartsTransaction: true,
      immediateTransactions: true,
      groupByAlias: true,
      alterTableFull: false,
      virtualTables: true,
      triggers: true,
      pragmas: true,
      declaredSqlText: true,
      foreignKeysAlwaysOn: false,
      rowIdentity: true,
    },
    tableSuffix: '',
    generatedStorage: 'LAZY',
    epochFromRfc3339: (v) => `EPOCHMS(${v})`,
    docColumnType: 'JSONDOC',
    packedVectorType: 'VECBYTES',
    quoteIdentifier,
    parameterRef: (i) => `@p${i}`,
    stringLiteral: (s) => `'${String(s).replace(/'/g, "''")}'`,
    booleanLiteral: (b) => (b ? 'TRUE' : 'FALSE'),
    typeFor: (schemaType, hint) => (hint === 'key' ? 'KEYTYPE' : 'VALTYPE'),
    limitClause: (limit, offset) => `FETCH ${limit ?? 'ALL'} SKIP ${offset ?? 0}`,
    jsonPathText: (segments) => segments
      .map((s) => ('name' in s ? `/${s.name}` : `/#${s.index}`)).join(''),
    jsonExtract: (column, pathText) => `JX(${column}, '${pathText}')`,
    // exhaustive over the kind, exactly as the real spec is: a spelling
    // spec that answers SOMETHING for a kind it does not know is how a
    // new derive kind ships as silently wrong SQL, and a double that did
    // not mirror the refusal would hide that shape from every test that
    // uses it
    derivedExpression: (member, column) => {
      switch (column.derive) {
        case 'geohash':
          return `CELL(${member}, ${column.precision})`;
        case 'bbox':
          return `BOX_${column.component.toUpperCase()}(${member})`;
        case 'vector':
          throw new TypeError(
            'double dialect: a derive: \'vector\' column is stored on every driver'
            + ' and has no generated expression');
        default:
          throw new TypeError(
            `double dialect: no generated-column expression for derive kind '${column.derive}'`);
      }
    },
    jsonSet: (expr, pathText, value) => `JS(${expr}, '${pathText}', ${value})`,
    jsonRemove: (expr, pathText) => `JR(${expr}, '${pathText}')`,
    jsonAppend: (expr, pathText, value) => `JA(${expr}, '${pathText}', ${value})`,
    jsonEncode: (param) => `JENC(${param})`,
    jsonText: (column) => `JTEXT(${column})`,
    jsonAgg: (expr) => `JAGG(${expr})`,
    jsonTypeOf: (column, pathText) => `JTYPE(${column}, '${pathText}')`,
    jsonTypeName: (column, pathText) => `JTYPE(${column}, '${pathText}')`,
    integerBounds: ({ docColumnSql, start, end }) =>
      `WHOLE(JX(${docColumnSql}, '${start.pathText}')) AND WHOLE(JX(${docColumnSql}, '${end.pathText}'))`,
    numericTypeNames: ['integer', 'real'],
    jsonObject: (pairs) => `JOBJ(${pairs})`,
    schemaTypeOf: (declaredType) => (declaredType === 'KEYTYPE' ? 'string' : undefined),
    expressionOf: () => null,
    memberPathOf: (expression) => {
      const match = /JX\([^,]*,\s*'([^']*)'\)/.exec(String(expression));
      return match === null
        ? null
        : match[1].split('/').filter((part) => part.length > 0)
          .map((part) => (part.startsWith('#')
            ? { index: Number(part.slice(1)) } : { name: part }));
    },
    readGenerated: (rows) => rows.map((row) => ({
      name: String(row.name), expression: String(row.expression ?? ''),
    })),
    jsonEmbed: (column) => `JEMBED(${column})`,
    jsonInteger: (column) => `JINT(${column})`,
    valueTypeOf: (param) => `VTYPE(${param})`,
    strStartsWith: (value, lower, upper) => `SW(${value}, ${lower}, ${upper})`,
    strStartsWithExact: (value, a, b) => `SWX(${value}, ${a}, ${b})`,
    strEndsWith: (value, a, b, c) => `EW(${value}, ${a}, ${b}, ${c})`,
    strContains: (value, p) => `CT(${value}, ${p})`,
    orderNulls: (nullsFirst) => (nullsFirst ? ' EMPTIES HIGH' : ' EMPTIES LOW'),
    timeBucket: (at, origin, everyA, everyB, everyC) =>
      `LADDER(${at}, ${origin}, ${everyA}, ${everyB}, ${everyC})`,
    groupAggregate: (fn, value) => (value === null
      ? 'TALLY(*)' : `ROLLUP_${fn.toUpperCase()}(${value})`),
    rowIdentity: () => '[rid]',
    identityIn: (identity, params) => `${identity} AMONG (${params.join(', ')})`,
    rtree: DOUBLE_RTREE,
    rtreeDdl: rtreeDdl({
      quoteIdentifier,
      rowIdentity: () => '[rid]',
      rtree: DOUBLE_RTREE,
    }),
    explainQuery: (sql) => `PLANFOR ${sql}`,
    explainLines: (rows) => rows.map((row) => String(row.detail)),
    isFullScan: (line, tables) => tables.some((table) => line === `READALL ${table}`),
    usesIndex: (line, index) => line.includes(`VIA ${index}`),
    excludedRef: (column) => `NEW.${column}`,
    legacyNumericKeyText: (ref) => `LEGACYTEXT(${ref})`,
    tx: {
      begin: 'BEGIN', beginImmediate: 'GRAB', commit: 'COMMIT', rollback: 'ROLLBACK', deferForeignKeys: 'DEFER CHECKS',
      isolationLevels: ['serializable'],
      savepoint: (n) => `MARK ${quoteIdentifier(n)}`,
      release: (n) => `UNMARK ${quoteIdentifier(n)}`,
      rollbackTo: (n) => `BACKTO ${quoteIdentifier(n)}`,
    },
    pragma: {
      set: (name, value) => `SET ${pragmaWord(name)} ${pragmaWord(String(value))}`,
      foreignKeys: (on) => `SET fk ${on ? 'on' : 'off'}`,
      foreignKeyCheck: () => 'CHECK fk',
      walCheckpoint: (mode) => `FLUSH ${mode}`,
      integrityCheck: (limit) => `CHECK integrity ${limit ?? 'all'}`,
      optimize: () => 'TUNE',
    },
    introspect: {
      version: () => 'GET version',
      compileOptions: () => 'GET options',
      pragma: (name) => `GET pragma ${pragmaWord(name)}`,
      tableExists: () => 'GET table @p1',
      tableKind: () => 'GET table-kind @p1',
      columns: (t) => `GET columns ${t}`,
      indexes: (t) => `GET indexes ${t}`,
      indexColumns: (i) => `GET indexcolumns ${i}`,
      foreignKeysOn: () => 'GET fkon',
      foreignKeyList: (t) => `GET fklist ${t}`,
      declaredSql: (t) => `GET declared ${t}`,
      tables: () => 'GET tables',
      generated: (t) => `GET generated ${t}`,
      checks: (t) => `GET checks ${t}`,
      dataVersion: () => 'GET data-version',
      schemaDump: () => 'GET schema-dump',
      objects: () => 'GET objects',
      // the per-table reads over a set of tables at once
      namespace: Object.freeze(Object.fromEntries(['tableExists', 'columns', 'indexes', 'indexColumns', 'foreignKeyList',
        'generated', 'checks', 'declaredSql'].map((kind) => [kind, () => `GET namespace ${kind} @p1`]))),
    },
  });
}

/**
 * A driver that counts what a cursor does to a statement: every
 * `iterate()` opened, every `next()` pulled through it, every `return()`
 * that released it — and every `all()` that materialised. The counters
 * are the caller's, so a suite resets them after seeding.
 * @param {{ iterate: number, next: number, return: number, all: number }} counters
 * @returns {{ open: () => any }}
 */
export function statementCountingDriver(counters) {
  const db = new DatabaseSync(':memory:');
  return {
    /** @param {{ queueTimeout?: number }} [options] - the store's open options; `queueTimeout` is honoured */
    open: (options) => adaptNodeDatabase({
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const statement = db.prepare(sql);
        return {
          run: (...p) => statement.run(...p),
          get: (...p) => statement.get(...p),
          all: (...p) => {
            counters.all++;
            return statement.all(...p);
          },
          iterate: (...p) => {
            counters.iterate++;
            const iterator = statement.iterate(...p);
            return {
              next: () => {
                counters.next++;
                return iterator.next();
              },
              return: (value) => {
                counters.return++;
                return iterator.return(value);
              },
              [Symbol.iterator]() { return this; },
            };
          },
        };
      },
      function: (name, options, fn) => db.function(name, options, fn),
      aggregate: (name, spec) => db.aggregate(name, spec),
      createSession: (sessionOptions) => (sessionOptions === undefined ? db.createSession() : db.createSession(sessionOptions)),
      close: () => db.close(),
    }, { queueTimeout: options?.queueTimeout }),
  };
}

/**
 * A TCP proxy in front of a PostgreSQL server that can lose a reply: once
 * armed with a command tag (`'UPDATE'`, `'COMMIT'`), it lets the server
 * finish that command — so whatever it committed is committed — then
 * drops the session without passing the reply on. How a test makes "the
 * connection went after the server acted" happen on demand.
 * @param {number} [target] - the server's port
 * @returns {Promise<{ port: number, arm: (tag: string) => void, close: () => void }>}
 */
export async function pgLossProxy(target = 55432) {
  const net = await import('node:net');
  /** @type {string | null} */
  let armedTag = null;
  const proxy = net.createServer((client) => {
    const server = net.connect(target, '127.0.0.1');
    client.pipe(server);
    let buffered = Buffer.alloc(0);
    let dropping = false;
    server.on('data', (chunk) => {
      if (armedTag === null && !dropping) { client.write(chunk); return; }
      buffered = Buffer.concat([buffered, chunk]);
      /** @type {Buffer[]} */
      const out = [];
      while (buffered.length >= 5) {
        const type = String.fromCharCode(buffered[0]);
        const length = buffered.readInt32BE(1);
        if (buffered.length < 1 + length) break;
        const message = buffered.subarray(0, 1 + length);
        buffered = buffered.subarray(1 + length);
        if (type === 'C' && armedTag !== null && message.subarray(5).toString().startsWith(armedTag)) {
          dropping = true;
          armedTag = null;
        }
        if (dropping) {
          if (type === 'Z') {
            if (out.length) client.write(Buffer.concat(out));
            client.destroy();
            server.destroy();
            return;
          }
          continue;
        }
        out.push(message);
      }
      if (out.length) client.write(Buffer.concat(out));
    });
    server.on('error', () => client.destroy());
    client.on('error', () => server.destroy());
    client.on('close', () => server.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  return {
    port: /** @type {import('node:net').AddressInfo} */ (proxy.address()).port,
    arm: (tag) => { armedTag = tag; },
    close: () => { proxy.close(); },
  };
}

/**
 * A link this release planned, with each rule function whose text this
 * release changed (`program-spellings.js`) in the text the spelling before
 * planned for `model`, the link's target: how a link the previous release
 * planned holds it. A step that creates or replaces such a function is
 * matched by its body after `CREATE FUNCTION`; every other step, and every
 * SQLite step, whose programs read alike at every spelling, stays as it is.
 * @param {any} migration @param {any} model @param {any} dialect
 * @returns {any} the link, its steps replaced
 */
export function spelledBefore(migration, model, dialect) {
  const mapping = explainMapping(model);
  /** Each changed function's body as this spelling plans it, to the body the one before planned. @type {Map<string, string>} */
  const bodies = new Map();
  for (const [name, entity] of Object.entries(mapping.entities)) {
    const plan = /** @type {any} */ (planEntity(name, entity, mapping, dialect));
    const now = (plan.physical ? plan.physical.triggers : plan.programs) ?? [];
    const then = (plan.physical ? plan.physical.triggersAt(CURRENT_SPELLING - 1) : plan.programsAt?.(CURRENT_SPELLING - 1)) ?? [];
    now.forEach((/** @type {any} */ item, /** @type {number} */ i) => {
      if (item.type === 'function' && item.sql !== then[i].sql) bodies.set(item.sql.replace(/^CREATE FUNCTION /, ''), then[i].sql.replace(/^CREATE FUNCTION /, ''));
    });
  }
  return { ...migration, steps: migration.steps.map((/** @type {any} */ step) => {
    const head = /^CREATE (OR REPLACE )?FUNCTION /.exec(step.sql ?? '')?.[0];
    const body = head === undefined ? undefined : bodies.get(step.sql.slice(head.length));
    return body === undefined ? step : { ...step, sql: head + body };
  }) };
}
