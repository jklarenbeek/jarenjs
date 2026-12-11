//@ts-check
import { utf8ByteLength } from '@jarenjs/core/string';
import { CHANGES_TABLE, CHANGES_STATE_TABLE, DEFAULT_ENGINE_NAMES } from './engine-metadata.js';
export { CHANGES_TABLE, CHANGES_STATE_TABLE };
/**
 * @file Change capture: committed writes become an observable,
 * ordered stream of RFC 6902 patches — derived from SQLite's own
 * session changesets where the binding has them, from a write-path
 * journal where it does not (`bun:sqlite` has no `createSession`), or
 * off entirely. One diff format then runs end to end: store → patch →
 * live query → patch → O(k) render.
 *
 * The pointer contract (LIVE-FORMAT §2): `/<table>/<key>/<path…>`,
 * every token escaped per RFC 6901. A single key renders as its
 * scalar text (integers in decimal); a composite key renders as the
 * JSON text of its parts array. Join-table rows are tiny documents
 * under the join table's name — membership changes are part of the
 * stream, not a blind spot.
 *
 * Session facts this file is built on (probed, 3.51.2):
 * - a changeset carries ONE NET OP PER ROW (insert+update coalesce;
 *   insert+delete vanish; a no-op update is absent), and within-table
 *   order is NOT statement order — every row op targets a distinct
 *   pointer, so application order across rows cannot matter;
 * - `ROLLBACK TO` a savepoint removes the undone rows from the
 *   session (pinned by test — the classic caveat does NOT hold here);
 * - a rolled-back transaction yields an empty changeset;
 * - virtual generated columns are invisible;
 * - an UPDATE's old record carries the primary key and the CHANGED
 *   columns only — which is exactly enough for property-level ops,
 *   and why the doc column's old/new blobs make a minimal nested
 *   diff possible (`SELECT json(?)` turns JSONB back into text).
 */

import { createJSONPatch } from '@jarenjs/json/patch';
import { encodeJSONPointerSegment, decodeJSONPointerSegment } from '@jarenjs/json/pointer';
import { setObjectMember } from '@jarenjs/core/object';

import { DbCompileError, DbRuntimeError, wrapDriverError, storedIntegerNumber } from './errors.js';
import { chain, attempt, useStatementOnce } from './driver.js';
import { createCursor, drainPage, PAGE_LIMIT_DEFAULT } from './cursor.js';
import { readOptionsOrNull } from './options.js';
import { CATALOG_READ } from './namespace-catalog.js';

/** The persisted change log (LIVE-FORMAT §5). */

/**
 * The log's durable state: one row holding the highest sequence ever
 * allocated for this file, so the high watermark survives a log that
 * retention or maintenance has emptied (LIVE-FORMAT §5).
 */

export const DEFAULT_RETENTION = 1000;

/** A driver failure met by the change reader, classified — never raw. */
const captureFailure = (error) => wrapDriverError(error, { docPath: '/capture' });

//#region the binary changeset parser

const OP_INSERT = 18;
const OP_UPDATE = 23;
const OP_DELETE = 9;

/**
 * Parse one SQLite varint (1–9 bytes, big-endian 7-bit groups, the
 * ninth byte carrying 8 bits).
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {{ value: number, next: number }}
 */
function readVarint(bytes, at) {
  let value = 0;
  for (let i = 0; i < 8; i++) {
    const byte = bytes[at + i];
    if ((byte & 0x80) === 0) return { value: value * 128 + byte, next: at + i + 1 };
    value = value * 128 + (byte & 0x7f);
  }
  return { value: value * 256 + bytes[at + 8], next: at + 9 };
}

const utf8 = new TextDecoder();

/**
 * Read one value record. `undefined` means "not present in this
 * record" (an unchanged column); `null` is SQL NULL.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {{ value: any, next: number }}
 */
function readValue(bytes, at) {
  const type = bytes[at];
  at += 1;
  if (type === 0) return { value: undefined, next: at };
  if (type === 5) return { value: null, next: at };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 1) {
    // a changeset's integer reads as every SQLite driver reads a stored one
    return { value: storedIntegerNumber(view.getBigInt64(at)), next: at + 8 };
  }
  if (type === 2) return { value: view.getFloat64(at), next: at + 8 };
  const { value: length, next } = readVarint(bytes, at);
  const slice = bytes.subarray(next, next + length);
  if (type === 3) return { value: utf8.decode(slice), next: next + length };
  if (type === 4) return { value: slice.slice(), next: next + length };
  throw new DbRuntimeError('JD2050',
    `unknown changeset value type ${type} at offset ${at - 1}`);
}

/**
 * Decode a binary changeset into row operations.
 * @param {Uint8Array} bytes
 * @returns {{ table: string, pk: boolean[], op: 'insert'|'update'|'delete',
 *   indirect: boolean, oldValues: any[] | null, newValues: any[] | null }[]}
 */
export function parseChangeset(bytes) {
  /** @type {any[]} */
  const operations = [];
  let at = 0;
  let table = '';
  let columnCount = 0;
  /** @type {boolean[]} */
  let pk = [];
  const readRecord = () => {
    const values = [];
    for (let i = 0; i < columnCount; i++) {
      const read = readValue(bytes, at);
      values.push(read.value);
      at = read.next;
    }
    return values;
  };
  while (at < bytes.length) {
    const marker = bytes[at];
    if (marker === 0x54 /* 'T' */ || marker === 0x50 /* 'P' */) {
      at += 1;
      const n = readVarint(bytes, at);
      columnCount = n.value;
      at = n.next;
      pk = [];
      for (let i = 0; i < columnCount; i++) pk.push(bytes[at + i] !== 0);
      at += columnCount;
      let end = at;
      while (bytes[end] !== 0) end += 1;
      table = utf8.decode(bytes.subarray(at, end));
      at = end + 1;
      continue;
    }
    const op = bytes[at];
    const indirect = bytes[at + 1] !== 0;
    at += 2;
    if (op === OP_INSERT) {
      operations.push({ table, pk, op: 'insert', indirect,
        oldValues: null, newValues: readRecord() });
    }
    else if (op === OP_DELETE) {
      operations.push({ table, pk, op: 'delete', indirect,
        oldValues: readRecord(), newValues: null });
    }
    else if (op === OP_UPDATE) {
      const oldValues = readRecord();
      operations.push({ table, pk, op: 'update', indirect,
        oldValues, newValues: readRecord() });
    }
    else {
      throw new DbRuntimeError('JD2050',
        `unknown changeset op ${op} at offset ${at - 2}`);
    }
  }
  return operations;
}

//#endregion

//#region the pointer contract

/**
 * The key token (LIVE-FORMAT §2): a single key is its scalar text;
 * a composite key is the JSON text of its parts array.
 * @param {any[]} parts
 * @returns {string}
 */
export function keyToken(parts) {
  return parts.length === 1 ? String(parts[0]) : JSON.stringify(parts);
}

const pointerOf = (table, token, path = '') =>
  `/${encodeJSONPointerSegment(table)}/${encodeJSONPointerSegment(token)}${path}`;

//#endregion

//#region translation

/**
 * @typedef {{ kind: 'collection' | 'entity' | 'join', table?: string,
 *   columns: { name: string, role: 'key'|'doc'|'scalar'|'fk'|'epoch',
 *     storage?: string, epoch?: boolean }[],
 *   keyIndexes: number[], docIndex: number }} TableShape
 * A shape is keyed by the collection's, entity's or join table's name, and
 * `table` names the table its rows live in, where that is another (a store
 * namespace's, `<namespace>__<name>`).
 * An `epoch` column — a key or a foreign key flagged `epoch` among them —
 * holds the epoch of an instant its document keeps as a string.
 */

/** Whether a column derives from the document's instant string. @param {any} column */
const derivedEpoch = (column) => column.role === 'epoch' || column.epoch === true;

/**
 * The pointer token a row goes by: an instant key kept as an epoch column as
 * its document spells the instant — the string journal capture records it
 * under, never the epoch the column holds (LIVE-FORMAT §2) — and every other
 * key part as `parts` holds it. One instant has many spellings, so a write
 * that stores a row again under another one renames its pointer.
 * @param {TableShape} shape @param {any} doc @param {any[]} parts
 */
const documentToken = (shape, doc, parts) => keyToken(shape.keyIndexes.map((index, i) => {
  const name = shape.columns[index].name;
  return shape.columns[index].epoch === true && typeof doc?.[name] === 'string' ? doc[name] : parts[i];
}));

/** Decode one stored column value to its DOCUMENT-level value. */
function documentValue(column, value) {
  if (value === null || value === undefined) return value;
  if (column.storage === 'boolean') return value === 1;
  return value;
}

/**
 * Translate parsed row operations into RFC 6902 ops, resolving JSONB
 * blobs through the connection (`SELECT json(?)`).
 * @param {any} connection
 * @param {Map<string, TableShape>} shapes
 * @param {any[]} operations
 * @returns {any} value-or-promise of RFC 6902 ops
 */
export function translateOperations(connection, shapes, operations) {
  const jsonOf = (blob) => (blob === undefined || blob === null
    ? blob
    : chain(connection.prepare('SELECT json(?) AS t'), (statement) =>
      chain(statement.get([blob]), (row) => JSON.parse(row.t))));

  /** @type {any[]} */
  const ops = [];
  /** Each shape's name by the table it lives in. @type {Map<string, string>} */
  const named = new Map([...shapes].map(([name, shape]) => [shape.table ?? name, name]));
  /** Translate ONE operation, mutating `ops`; value-or-promise. The
   * caller drives ITERATIVELY — a self-recursive walk overflowed the
   * stack on a 10k-row transaction (found by the live-query
   * measurement, fixed here). */
  const translateOne = (operation) => {
    // a changeset names the table, the patch the collection, entity or join
    // table it holds (one name in the default namespace)
    const name = named.get(operation.table) ?? operation.table;
    const shape = shapes.get(name);
    if (shape === undefined) return null; // an internal table
    const record = operation.newValues ?? operation.oldValues ?? [];
    const keyValues = shape.keyIndexes.map((index) =>
      (operation.op === 'update'
        ? operation.oldValues?.[index]
        : record[index]));
    const token = keyToken(keyValues);

    if (shape.kind === 'join') {
      // membership rows are tiny documents under the join table's name
      if (operation.op === 'insert') {
        const value = {};
        for (let c = 0; c < shape.columns.length; c++)
          value[shape.columns[c].name] = record[c];
        ops.push({ op: 'add', path: pointerOf(name, token), value });
      }
      else if (operation.op === 'delete') {
        ops.push({ op: 'remove', path: pointerOf(name, token) });
      }
      return null;
    }

    // an instant key kept as an epoch column is rendered as its document
    // keeps it ({@link documentToken})
    const epochKeyed = shape.keyIndexes.some((index) => shape.columns[index].epoch === true);
    /** The row's key token, read from its document. @param {any} doc */
    const tokenOf = (doc) => documentToken(shape, doc, keyValues);
    /** Read the row an update leaves stored by its key: `selection` is the
     * list the statement selects. @param {string} selection */
    const readStored = (selection) => {
      const q = connection.dialect.quoteIdentifier;
      const where = shape.keyIndexes.map((index, i) =>
        `${q(shape.columns[index].name)} = ${connection.dialect.parameterRef(i + 1, 'v')}`).join(' AND ');
      return useStatementOnce(connection, `SELECT ${selection} FROM ${q(operation.table)} WHERE ${where}`,
        (statement) => statement.get(keyValues));
    };
    /** The document an update leaves stored, for its key token: the
     * changeset carries the document only where the update changed it. */
    const storedDocument = () => {
      const q = connection.dialect.quoteIdentifier;
      return chain(readStored(`${connection.dialect.jsonText(q(shape.columns[shape.docIndex].name))} AS ${q('t')}`),
        (row) => (row === undefined ? null : JSON.parse(row.t)));
    };
    /** The whole row an update leaves stored, as its document. */
    const storedRow = () => chain(
      readStored(shape.columns.map((column) => connection.dialect.quoteIdentifier(column.name)).join(', ')),
      (row) => buildDocument(shape.columns.map((column) => row[column.name])));

    const buildDocument = (values) => chain(
      jsonOf(values[shape.docIndex]), (doc) => {
        const out = doc ?? {};
        for (let c = 0; c < shape.columns.length; c++) {
          const column = shape.columns[c];
          if (column.role === 'doc' || derivedEpoch(column)) continue;
          // a collection's key column is physical bookkeeping — the
          // document carries its own key member per the model
          if (shape.kind === 'collection' && column.role === 'key') continue;
          const value = values[c];
          if (value === null || value === undefined) continue;
          setObjectMember(out, column.name, documentValue(column, value));
        }
        return out;
      });

    if (operation.op === 'insert') {
      return chain(buildDocument(record), (doc) => {
        ops.push({ op: 'add', path: pointerOf(name, epochKeyed ? tokenOf(doc) : token), value: doc });
        return null;
      });
    }
    if (operation.op === 'delete') {
      if (epochKeyed) {
        return chain(jsonOf(record[shape.docIndex]), (doc) => {
          ops.push({ op: 'remove', path: pointerOf(name, tokenOf(doc)) });
          return null;
        });
      }
      ops.push({ op: 'remove', path: pointerOf(name, token) });
      return null;
    }
    // update: property-level ops from the CHANGED columns; the doc
    // column diffs old against new for a minimal nested patch
    const columnOps = (rowToken) => {
      for (let c = 0; c < shape.columns.length; c++) {
        const column = shape.columns[c];
        const newValue = operation.newValues[c];
        if (newValue === undefined || column.role === 'doc') continue;
        if (derivedEpoch(column)) continue; // derived; the doc string decides
        if (shape.kind === 'collection' && column.role === 'key') continue;
        const oldValue = operation.oldValues[c];
        const path = pointerOf(name, rowToken, `/${encodeJSONPointerSegment(column.name)}`);
        if (newValue === null) {
          if (oldValue !== null) ops.push({ op: 'remove', path });
        }
        else if (oldValue === null) {
          ops.push({ op: 'add', path, value: documentValue(column, newValue) });
        }
        else {
          ops.push({ op: 'replace', path, value: documentValue(column, newValue) });
        }
      }
    };
    const newDocBlob = operation.newValues[shape.docIndex];
    if (newDocBlob === undefined) {
      if (epochKeyed) {
        return chain(storedDocument(), (doc) => {
          columnOps(tokenOf(doc));
          return null;
        });
      }
      columnOps(token);
      return null;
    }
    return chain(jsonOf(operation.oldValues[shape.docIndex]), (oldDoc) =>
      chain(jsonOf(newDocBlob), (newDoc) => {
        const rowToken = epochKeyed ? tokenOf(oldDoc) : token;
        if (epochKeyed && tokenOf(newDoc) !== rowToken) {
          // stored again under another spelling of its instant: the row goes
          // by another pointer, so it is removed under the one it had and
          // added, whole, under the new one — as journal capture records it
          ops.push({ op: 'remove', path: pointerOf(name, rowToken) });
          return chain(storedRow(), (doc) => {
            ops.push({ op: 'add', path: pointerOf(name, tokenOf(newDoc)), value: doc });
            return null;
          });
        }
        columnOps(rowToken);
        const prefix = pointerOf(name, rowToken);
        for (const op of createJSONPatch(oldDoc ?? {}, newDoc ?? {})) {
          ops.push({ ...op, path: `${prefix}${op.path}`,
            ...(op.from !== undefined ? { from: `${prefix}${op.from}` } : {}) });
        }
        return null;
      }));
  };
  let index = 0;
  const drive = () => {
    while (index < operations.length) {
      const outcome = translateOne(operations[index]);
      index += 1;
      if (outcome instanceof Promise) return outcome.then(drive);
    }
    return ops;
  };
  return drive();
}

//#endregion

//#region the capture engine

/**
 * @param {{ connection: any, shapes: Map<string, TableShape>,
 *   mode: 'session' | 'journal',
 *   log: boolean, retention: number,
 *   now?: () => number,
 *   bracket?: (fn: () => any) => any,
 *   beforeCommit?: (patch: any[], context: any) => any,
 *   names?: import('./engine-metadata.js').EngineNames }} options - `now` is the clock a
 *   delivery is stamped with (the store's runtime record); the platform's
 *   when absent. `bracket` runs the first-open DDL (the store's immediate
 *   transaction on a writable store); bare when absent. `names` are the
 *   change log's tables, the store namespace's; the default ones when absent
 * @returns {any}
 */
export function createCaptureEngine(options) {
  const { connection, shapes, mode } = options;
  const names = options.names ?? DEFAULT_ENGINE_NAMES;
  const changesTable = names.changes, stateTable = names.changesState;
  const clock = options.now ?? Date.now;
  const bracket = options.bracket ?? ((/** @type {() => any} */ fn) => fn());
  const dialect = connection.dialect;
  const q = dialect.quoteIdentifier;
  const afterSql = dialect.numberCast(dialect.parameterRef(1, 'v'));
  dialect.capture?.check(options);
  if (options.log && !(Number.isInteger(options.retention) && options.retention >= 1)) {
    // a retention of 0 pruned every record the moment it was written,
    // with the log reported as enabled
    throw new TypeError('capture.log.retention must be a positive integer (records kept)');
  }

  /** @type {Set<Function>} */
  const observers = new Set();
  // the last sequence THIS process delivered: the per-process sequence
  // when no log is kept, and otherwise the file's allocation read back
  // from the durable row — never an answer to a watermark question
  let seq = 0;
  /**
   * The capture scope of the CALLING context: how deeply it is nested
   * (`depth`), which outermost wrap owns it (`generation` — `abandon()`
   * moves it on), its metadata (`context`), the open SQLite session
   * (`session`) and the journal buffer (`journal`). A store that serves
   * one owner at a time has one; a store with several sessions answers
   * each transaction's own through `stateOf`.
   * @type {() => { depth: number, generation: number, context: any, session: any, journal: any[] }}
   */
  const st = options.stateOf ?? ((own) => () => own)({ depth: 0, generation: 0, context: null, session: null, journal: [] });
  /** @type {any[]} */
  const pendingDeliveries = [];

  const logStatements = options.log ? {
    create: dialect.ddl.createPlainTable({
      table: changesTable,
      columns: [
        { name: 'seq', type: dialect.typeFor('integer', 'key'), primaryKey: true },
        { name: 'at', type: dialect.typeFor('integer', 'key') },
        { name: 'source', type: dialect.typeFor('string', 'key') },
        { name: 'patch', type: dialect.typeFor('string', 'key') },
      ],
    }),
    // the durable high watermark: a singleton row the file keeps, so an
    // emptied log still knows the highest sequence it ever allocated
    createState: dialect.ddl.createPlainTable({
      table: stateTable,
      columns: [
        { name: 'id', type: dialect.typeFor('integer', 'key'), primaryKey: true },
        { name: 'high', type: dialect.typeFor('integer', 'key') },
      ],
    }),
    // idempotent: an existing file is upgraded ONCE from its surviving
    // maximum (a file that never held a row seeds 0); a second open, or
    // a second store on the same file, changes nothing
    hasState: `SELECT 1 AS ${q('present')} FROM ${q(stateTable)} WHERE ${q('id')} = 1`,
    seedState: `INSERT INTO ${q(stateTable)} (${q('id')}, ${q('high')}) `
      + `SELECT 1, (SELECT COALESCE(MAX(${q('seq')}), 0) FROM ${q(changesTable)}) `
      + `WHERE NOT EXISTS (SELECT 1 FROM ${q(stateTable)} WHERE ${q('id')} = 1) `
      + `ON CONFLICT (${q('id')}) DO NOTHING`,
    // the sequence is allocated by ONE statement against the durable
    // row, inside the write's own transaction: the next value is one
    // past the higher of the durable watermark and whatever survives in
    // the log (so a state row that went missing can never lower it), and
    // a rolled-back write takes its allocation back with the row. A
    // process counter seeded once at open collided with another store's
    // writes to the same file; the durable row is the file's fact, so two
    // stores allocate distinct, increasing sequences.
    allocate: `INSERT INTO ${q(stateTable)} (${q('id')}, ${q('high')}) `
      + `VALUES (1, (SELECT COALESCE(MAX(${q('seq')}), 0) + 1 FROM ${q(changesTable)})) `
      + `ON CONFLICT (${q('id')}) DO UPDATE SET ${q('high')} = CASE `
      + `WHEN ${q(stateTable)}.${q('high')} + 1 > ${dialect.excludedRef(q('high'))} `
      + `THEN ${q(stateTable)}.${q('high')} + 1 ELSE ${dialect.excludedRef(q('high'))} END `
      + `RETURNING ${q('high')} AS ${q('seq')}`,
    insert: `INSERT INTO ${q(changesTable)} `
      + `(${['seq', 'at', 'source', 'patch'].map(q).join(', ')}) `
      + `VALUES (${[1, 2, 3, 4].map((i) => dialect.parameterRef(i, 'v')).join(', ')})`,
    prune: `DELETE FROM ${q(changesTable)} WHERE ${q('seq')} <= ${dialect.parameterRef(1, 'v')}`,
    read: `SELECT ${['seq', 'at', 'source', 'patch'].map(q).join(', ')} `
      + `FROM ${q(changesTable)} WHERE ${q('seq')} > ${afterSql} `
      + `ORDER BY ${q('seq')}`,
    // the bounded read: a page of records after a cursor, one more than
    // the page so `hasMore` is a fact and not a guess
    readPage: `SELECT ${['seq', 'at', 'source', 'patch'].map(q).join(', ')} `
      + `FROM ${q(changesTable)} WHERE ${q('seq')} > ${afterSql} `
      + `ORDER BY ${q('seq')} LIMIT ${dialect.parameterRef(2, 'v')}`,
    // the two watermarks are the FILE's facts: the earliest surviving
    // row, and the durable high (falling back to the surviving maximum
    // only for a file whose state row is absent — never to this process)
    bounds: `SELECT (SELECT MIN(${q('seq')}) FROM ${q(changesTable)}) AS ${q('lo')}, `
      + `COALESCE((SELECT ${q('high')} FROM ${q(stateTable)} WHERE ${q('id')} = 1), `
      + `(SELECT MAX(${q('seq')}) FROM ${q(changesTable)}), 0) AS ${q('hi')}`,
  } : null;

  /**
   * Whether the log, its state table and the state row are all there: read
   * holding no write lock, so an open beside a live writer takes the bracket
   * only where it has a table to create or the row to seed.
   * @returns {any} value-or-promise of a boolean
   */
  const provisioned = () => {
    const held = (/** @type {string} */ sql, /** @type {any[]} */ params) =>
      useStatementOnce(connection, sql, (statement) => chain(statement.get(params), (row) => row !== undefined && row !== null), CATALOG_READ);
    const exists = (/** @type {string} */ table) => held(dialect.introspect.tableExists(), [table]);
    return chain(exists(changesTable), (log) => log && chain(exists(stateTable), (state) =>
      state && held(logStatements.hasState, [])));
  };
  const ready = logStatements === null
    ? null
    // the seed is written only when the row is absent: a read-only open
    // of an already-upgraded file reads the row and writes nothing; a lock
    // the bracket could not take is the store's busy failure, retryable,
    // and not a log it cannot open
    : chain(attempt(() => chain(provisioned(), (done) => (done ? null : bracket(() => chain(connection.exec(logStatements.create), () =>
      chain(connection.exec(logStatements.createState), () =>
        chain(connection.prepare(logStatements.hasState), (probe) => chain(probe.get([]), (row) =>
          (row === undefined || row === null
            ? chain(connection.prepare(logStatements.seedState), (statement) => statement.run([]))
            : null)))))))),
    (error) => {
      const wrapped = wrapDriverError(error, { docPath: '/capture' });
      if (/** @type {any} */ (wrapped)?.class === 'busy') return wrapped;
      return new DbCompileError('JD0002',
        `the change log table could not be created (${error?.message ?? String(error)}) — `
        + 'a read-only store creates nothing; open it read-write once, or without capture.log',
        '/capture', error);
    }), () => null);

  /** A patch value must be JSON: a `{ ...doc, m: undefined }` write
   * stores the member ABSENT, and the journal must record the JSON
   * reality, not the JavaScript artifact. `undefined`/`null` sentinels
   * pass through untouched. */
  const jsonReality = (doc) => (doc === undefined || doc === null
    ? doc
    : JSON.parse(JSON.stringify(doc)));

  /**
   * A write path's record of one row write: the whole patch in journal
   * mode. In session mode the changeset is the patch, and the buffer keeps
   * only what a changeset cannot show — a row deleted and stored again in
   * one transaction, whose net change is no change when the document is
   * the one it had, yet which the table now holds last: every delete, an
   * insert once it deleted any row (a row a foreign-key action removed is
   * stored again by an insert), and every write after to a key it deleted
   * or so inserted. In both modes the keys it deleted ride on the buffer,
   * so a buffer given up takes them along. `before` is unread in session
   * mode but for `null`, which marks an insert.
   * @param {string} table
   * @param {any[]} keyParts
   * @param {any} before - `null` for a write that found no row (an insert)
   * @param {any} after - `null` for a delete
   * @param {any[]} [moved] - for a row write a call or a save names (a
   *   collection's `insert`, `put`, `patch` and `delete`, an entity's
   *   `create`, `update` and `delete`, a unit of work's inserts, updates,
   *   removals and membership rows, a foreign-key action's rows), the key
   *   as the values it names, one value however the key is spelled: the
   *   writes a row deleted and stored again is told from, alike in both modes
   */
  const record = (table, keyParts, before, after, moved = undefined) => {
    if (st().depth === 0) return;
    const journal = st().journal;
    const row = moved === undefined ? null : `${table}\u0000${keyToken(moved)}`;
    if (row !== null && after === null) (journal.removed ??= new Set()).add(row);
    if (mode === 'journal') {
      journal.push({ table, keyParts, before: jsonReality(before), after: jsonReality(after), moved });
      return;
    }
    if (row === null) return;
    const inserted = before === null && after !== null && journal.removed !== undefined;
    if (inserted) (journal.inserted ??= new Set()).add(row);
    if (after !== null && !inserted && !journal.removed?.has(row) && !journal.inserted?.has(row)) return;
    journal.push({ table, keyParts, before: before === null ? null : undefined, after: jsonReality(after), moved });
  };

  /**
   * The ops a transaction's rows deleted and stored again add to its
   * patch: a row whose last write follows a delete of it, or an insert of
   * it, and which the patch names nowhere — the document it holds is the
   * one it had — is a `replace` of its whole document, because the table
   * now holds it last and a query that ties by position reads it there
   * (LIVE-FORMAT §3). An insert found no row, so a row it stored that the
   * patch names nowhere was there when the transaction began and was
   * removed since, by whatever removed it (a foreign-key action included).
   * A row stored again with another document is in the patch already.
   * @param {any[]} ops - the patch the changeset or journal answered
   * @param {any[]} journal - the transaction's buffer
   */
  const withRestored = (ops, journal) => {
    // a transaction that deleted no row a call or a save names removed none,
    // a foreign-key action's included, so stored none again
    if (journal.removed === undefined) return ops;
    /** @type {Map<string, { table: string, token: string, removed: boolean, restored: boolean, after: any }>} */
    const rows = new Map();
    for (const entry of journal) {
      if (entry.moved === undefined) continue;
      const key = `${entry.table}\u0000${keyToken(entry.moved)}`;
      const row = rows.get(key) ?? { table: entry.table, token: '', removed: false, restored: false, after: null };
      if (entry.after === null) row.removed = true;
      else {
        if (row.removed || entry.before === null) row.restored = true;
        // the pointer is the key the write stored, as every op names it
        row.token = keyToken(entry.keyParts);
      }
      row.after = entry.after;
      rows.set(key, row);
    }
    const restored = [...rows.values()].filter((row) => row.restored && row.after !== null);
    if (restored.length === 0) return ops;
    const named = new Set(ops.map((op) => op.path.split('/', 3).join('/')));
    for (const row of restored) {
      const path = pointerOf(row.table, row.token);
      if (!named.has(path)) ops.push({ op: 'replace', path, value: row.after });
    }
    return ops;
  };

  /** @param {any[]} journal */
  const journalOps = (journal) => {
    // ONE NET OP PER ROW (§2), the same discipline sessions get for
    // free: fold every entry for one (table, key) into first-before /
    // last-after, so insert+update coalesces, insert+delete vanishes,
    // and an update back to the original emits nothing. Found by the
    // wasm parity suite — the original differential script never wrote
    // the same row twice in one transaction.
    /** @type {Map<string, any>} */
    const netted = new Map();
    /** @type {string[]} */
    const order = [];
    for (const entry of journal) {
      const token = keyToken(entry.keyParts);
      const key = `${entry.table}\u0000${token}`;
      const existing = netted.get(key);
      if (existing === undefined) {
        netted.set(key, {
          table: entry.table, token, parts: entry.keyParts,
          before: entry.before, after: entry.after,
        });
        order.push(key);
      }
      else {
        existing.after = entry.after;
      }
    }
    /** @type {any[]} */
    const ops = [];
    for (const key of order) {
      const entry = netted.get(key);
      const prefix = pointerOf(entry.table, entry.token);
      if (entry.before === null && entry.after === null) continue;
      if (entry.before === null) {
        ops.push({ op: 'add', path: prefix, value: entry.after });
      }
      else if (entry.after === null) {
        ops.push({ op: 'remove', path: prefix });
      }
      else {
        const shape = shapes.get(entry.table);
        const parts = entry.parts;
        const from = shape === undefined ? entry.token : documentToken(shape, entry.before, parts);
        const to = shape === undefined ? entry.token : documentToken(shape, entry.after, parts);
        if (from !== to) {
          // stored again under another spelling of its instant (see the
          // session translation): removed under one pointer, added under the other
          ops.push({ op: 'remove', path: pointerOf(entry.table, from) },
            { op: 'add', path: pointerOf(entry.table, to), value: entry.after });
          continue;
        }
        for (const op of createJSONPatch(entry.before, entry.after)) {
          ops.push({ ...op, path: `${prefix}${op.path}`,
            ...(op.from !== undefined ? { from: `${prefix}${op.from}` } : {}) });
        }
      }
    }
    return ops;
  };

  /** Collect this commit's patch (inside the transaction). */
  const collect = () => {
    const journal = st().journal;
    st().journal = [];
    if (mode === 'session') {
      const changeset = st().session.changeset();
      st().session.close();
      st().session = null;
      if (changeset.length === 0) return withRestored([], journal);
      return chain(translateOperations(connection, shapes, parseChangeset(changeset)),
        (ops) => withRestored(ops, journal));
    }
    return withRestored(journalOps(journal), journal);
  };

  // Every log statement is prepared for one use and released after it,
  // one at a time: a binding that keeps each preparation until told
  // otherwise (a worker, up to its `maxStatements`) would otherwise hold
  // three more slots per commit for good, and a reader's per poll.
  const persist = (patch, at) => {
    if (logStatements === null || patch.length === 0) return null;
    return chain(useStatementOnce(connection, logStatements.allocate, (allocate) => allocate.get([])), (row) => {
      seq = Number(row.seq);
      if (!Number.isSafeInteger(seq) || seq < 1)
        throw new DbRuntimeError('JD2005', 'change sequence exceeds the safe positive integer range');
      return chain(useStatementOnce(connection, logStatements.insert, (insert) =>
        insert.run([seq, at, mode, JSON.stringify(patch)])), () =>
        chain(useStatementOnce(connection, logStatements.prune, (prune) => prune.run([seq - options.retention])), () =>
          dialect.capture?.afterLog?.(connection)));
    });
  };

  /** The collections a patch touches, in first-seen order. */
  const collectionsOf = (patch) => [...new Set(patch.map(
    (op) => decodeJSONPointerSegment(op.path.split('/')[1])))];

  let delivering = false;
  const deliver = () => {
    // never re-entered: an observer that WRITES commits a further record
    // from inside this loop, and delivering that record here handed it to
    // every sibling before the older one — commit order inverted for
    // them, and a maintained view kept a stale row for good. The nested
    // call queues its record; this loop drains it after the current one.
    if (delivering) return;
    delivering = true;
    try {
      while (pendingDeliveries.length > 0) {
        const delivery = pendingDeliveries.shift();
        for (const observer of [...observers]) {
          // error isolation: a throwing observer must never affect the
          // write (the app.observe discipline)
          try {
            observer(delivery);
          }
          catch {
            // deliberately swallowed; the write already committed
          }
        }
      }
    }
    finally {
      delivering = false;
    }
  };

  /**
   * Run `fn` inside the capture scope: the OUTERMOST scope opens a
   * session (or journal buffer) plus a transaction, translates and
   * persists inside it, and delivers to observers after commit.
   *
   * The transaction's scope arguments are FORWARDED to `fn`: the store
   * pins a transaction view to the exact scope its callback runs in,
   * and with capture that is the scope this wrap opens, not the one
   * around it. Callers that need no scope simply ignore the arguments.
   */
  /** Give the open session up. A closed database has already discarded
   * it, and closing it again throws — which must not replace the failure
   * that brought the capture scope down. */
  const closeSession = () => {
    if (st().session === null) return;
    const open = st().session;
    st().session = null;
    try {
      open.close();
    }
    catch {
      // the database closed first: the session went with it
    }
  };

  const wrap = (fn) => {
    if (st().depth > 0) return fn();
    st().depth = 1;
    // this wrap's claim on the engine: `abandon()` moves the generation on,
    // and a continuation of an abandoned wrap then touches nothing — the
    // engine may already be serving the next transaction
    const mine = ++st().generation;
    const abandoned = () => st().generation !== mine;
    const cleanupFailure = () => {
      if (abandoned()) return;
      st().depth = 0;
      st().context = null;
      closeSession();
      st().journal = [];
    };
    let outcome;
    try {
      if (mode === 'session') st().session = connection.session();
      st().journal = [];
      // a captured write reads before it writes (the journal's before-image,
      // a key's spellings), so a transaction it opens takes the writer lock
      // up front: a deferred one met the read→write upgrade busy the busy
      // handler cannot wait out whenever another connection wrote
      outcome = connection.transaction((...scopeArgs) =>
        // the body starts on a synchronous extent of its own where that waited
        // (a lock on PostgreSQL), so a store-level call it makes before it
        // first awaits still joins the transaction (`startBody`)
        chain(dialect.capture?.beforeWrite(connection), () =>
        chain(scopeArgs[0].startBody(() => fn(...scopeArgs)), (result) =>
          chain(collect(), (patch) => chain(options.beforeCommit?.(patch, st().context), () => {
            if (patch.length === 0) return { result, delivery: null };
            const at = clock();
            return chain(persist(patch, at), () => ({
              result,
              delivery: {
                seq: logStatements === null ? (seq += 1) : seq,
                at,
                source: mode,
                collections: collectionsOf(patch),
                patch,
              },
            }));
          })))), 'immediate');
    }
    catch (error) {
      cleanupFailure();
      throw error;
    }
    // an abandoned wrap never gets here: its hold limit rejected the body
    // it wraps, so only the failure path runs, and that one gives up
    // nothing that is no longer this wrap's (`cleanupFailure`)
    const finish = (bundle) => {
      st().depth = 0;
      st().context = null;
      if (bundle.delivery !== null) pendingDeliveries.push(bundle.delivery);
      deliver();
      return bundle.result;
    };
    if (outcome instanceof Promise) {
      return outcome.then(finish, (error) => {
        cleanupFailure();
        throw error;
      });
    }
    return finish(outcome);
  };

  /**
   * Give the engine up for the transaction that holds it: a hold limit
   * rolled that transaction back while its body still runs. The session
   * (or journal) is discarded, the engine is free for the next owner, and
   * the abandoned wrap's continuation — whenever its body settles —
   * collects, persists and delivers nothing.
   */
  const abandon = () => {
    st().generation++;
    st().depth = 0;
    st().context = null;
    closeSession();
    st().journal = [];
  };

  /**
   * A NESTED transaction scope: records buffered by an inner transaction
   * that rolls back (and whose failure the caller CATCHES) must vanish
   * exactly as a session drops rows undone by ROLLBACK TO — checkpoint
   * the buffer and truncate on failure. In session mode the buffer holds
   * only the deletes and the rows stored again after them.
   */
  const nest = (fn) => {
    if (st().depth === 0) return wrap(fn);
    const mark = st().journal.length;
    // a hold limit may give the engine up while this scope still runs:
    // the journal is then the NEXT owner's, and a late failure here must
    // not truncate what that owner buffered
    const mine = st().generation;
    const undo = () => { if (st().generation === mine) st().journal.length = mark; };
    let outcome;
    try {
      outcome = fn();
    }
    catch (error) {
      undo();
      throw error;
    }
    if (outcome instanceof Promise) {
      return outcome.then((value) => value, (error) => {
        undo();
        throw error;
      });
    }
    return outcome;
  };

  /**
   * The journal's checkpoint pair for NAMED partial rollback
   * (MODEL-FORMAT §5.2). A named `SAVEPOINT` takes a mark; a
   * `ROLLBACK TO` truncates the buffer to it, so records the engine
   * undid vanish from the commit's patch exactly as a session drops
   * rows undone by `ROLLBACK TO`. In session mode SQLite's own
   * changeset already excludes the undone rows, and the buffer the pair
   * truncates holds only the deletes and the rows stored again after them.
   */
  const mark = () => st().journal.length;
  /** Whether this transaction holds a row an insert stored after a delete,
   * whose last document a foreign-key action of a later delete may change:
   * a session-mode delete then reads the rows its actions reach, as the
   * journal always does, so the buffer holds that write too. */
  const restoring = () => st().depth > 0 && st().journal.inserted !== undefined;
  /** @param {number | null} at - a value {@link mark} answered */
  const truncate = (at) => {
    if (at !== null && st().journal.length > at) st().journal.length = at;
  };

  return {
    mode,
    ready,
    wrap,
    abandon,
    nest,
    mark,
    truncate,
    record,
    restoring,
    // Metadata belongs to this capture transaction and is cleared on every
    // settlement, including a failure while collecting or persisting changes.
    setContext(value) {
      if (st().depth === 0) throw new TypeError('capture context needs an active transaction');
      st().context = value;
    },
    observe(fn) {
      if (typeof fn !== 'function')
        throw new TypeError('observe needs a function');
      observers.add(fn);
      return () => observers.delete(fn);
    },
    /**
     * Read the persisted log forward from `after` — EVERY surviving
     * record, in one array, with no bound and no watermark: a
     * reconnecting consumer whose cursor fell below the retention floor
     * receives the surviving suffix and cannot tell it from the whole.
     * Kept for its callers; `changes.page()` is the bounded reader that
     * reports the gap instead (LIVE-FORMAT §5).
     * @param {number} after - the last seq seen
     */
    changesSince(after) {
      requireLog('changesSince');
      requireCursor(after, 'changesSince');
      return chain(useStatementOnce(connection, logStatements.read, (statement) =>
        attempt(() => statement.all([after]), captureFailure)), (rows) => rows.map(recordOf));
    },
    /** Whether the persisted log exists — what decides whether the
     * bounded reader is offered at all. */
    logged: logStatements !== null,
    bounds: () => readBounds(),
    page: (options) => readPage(options),
  };

  /** @param {string} member */
  function requireLog(member) {
    if (logStatements !== null) return;
    throw new DbRuntimeError('JD2051',
      `${member}: the change log is not enabled — open the store with capture.log`);
  }
  /** @param {any} after @param {string} member */
  function requireCursor(after, member) {
    if (typeof after === 'number' && Number.isFinite(after)) return;
    throw new TypeError(`${member} takes the last seq seen as a number (after), got ${
      after === undefined ? 'undefined' : JSON.stringify(after)}`);
  }
  /** The record shape observers receive, `collections` included. */
  function recordOf(row) {
    const patch = JSON.parse(row.patch);
    return {
      seq: Number(row.seq),
      at: Number(row.at),
      source: String(row.source),
      collections: collectionsOf(patch),
      patch,
    };
  }
  /**
   * The log's two watermarks: the earliest surviving sequence (`null`
   * when nothing survives) and the highest ever allocated, read from the
   * durable state row. Both are the FILE's facts, never this process's:
   * an emptied log, a reopened file and a second store over the same
   * file all answer the same high watermark, so a stale consumer meets a
   * reset rather than a plausible empty history.
   */
  function readBounds() {
    requireLog('changes.bounds');
    return chain(useStatementOnce(connection, logStatements.bounds, (statement) =>
      attempt(() => statement.get([]), captureFailure)), (row) => ({
      earliestAvailable: row?.lo === null || row?.lo === undefined ? null : Number(row.lo),
      highWatermark: Number(row?.hi ?? 0),
    }));
  }
  /**
   * One bounded page of the log after `after`: never more than `limit`
   * records or `maxBytes` serialised patch bytes (the one page drain,
   * cursor.js — a record larger than `maxBytes` is its `JD2074`, the
   * cursor not advanced), `hasMore` by one peek, `signal` honoured at a
   * record boundary. The watermarks are read AFTER the rows: a floor
   * that rose during the read can only make the reset verdict stricter,
   * never let a pruned gap pass as a continuation. A cursor below the
   * floor — the record after `after` no longer survives — is a TOTAL
   * refusal: `resetRequired: true`, no items, no `next`, because a
   * partial suffix beside a reset flag invites a consumer to use both.
   * @param {{ after: number, limit?: number, maxBytes?: number | null,
   *   signal?: AbortSignal }} options
   */
  function readPage(options) {
    requireLog('changes.page');
    readOptionsOrNull(options, ['after', 'limit', 'maxBytes', 'deadline', 'signal'], 'changes.page');
    const after = options?.after;
    requireCursor(after, 'changes.page');
    const limit = options?.limit ?? PAGE_LIMIT_DEFAULT;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('changes.page: limit must be a positive integer');
    const declaredBytes = options?.maxBytes;
    const maxBytes = declaredBytes === undefined || declaredBytes === null || declaredBytes === Infinity
      ? null : declaredBytes;
    if (maxBytes !== null && !(Number.isSafeInteger(maxBytes) && maxBytes >= 1))
      throw new TypeError('changes.page: maxBytes must be a positive integer, or Infinity for no byte bound');
    const deadline = options?.deadline;
    if (deadline !== undefined && (typeof deadline !== 'number' || !Number.isFinite(deadline)))
      throw new TypeError('changes.page: deadline is an epoch-millisecond number');
    // the deadline is read against the store's clock at every record
    // boundary, as on every other page (JD2075); the page's statement is
    // held for exactly the drain, which returns its cursor on every path
    const page = useStatementOnce(connection, logStatements.readPage, (statement) => {
      const cursor = createCursor({ streaming: 'row', barrier: null, signal: options?.signal, deadline, now: clock,
        open: () => statement.iterate([after, limit + 1]),
        wrap: captureFailure,
        items: (row) => [{ record: recordOf(row), bytes: utf8ByteLength(String(row.patch)) }] });
      return drainPage(cursor, {
        limit, maxBytes, after,
        sizeOf: (item) => item.bytes,
        continuationOf: (item) => item.record.seq,
      });
    });
    return chain(page, (page) => chain(readBounds(), (bounds) => {
      const first = bounds.earliestAvailable ?? bounds.highWatermark + 1;
      if (after + 1 < first) {
        return { items: [], ...bounds, hasMore: false, resetRequired: true };
      }
      return {
        items: page.items.map((item) => item.record),
        next: page.continuation ?? after,
        ...bounds,
        hasMore: page.hasMore,
        resetRequired: false,
      };
    }));
  }
}

//#endregion
