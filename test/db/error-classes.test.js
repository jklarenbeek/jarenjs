//@ts-check
/**
 * @file One classification of SQLite driver failures, consulted by
 * every path: the query path no longer leaks a raw driver error (the
 * pushed `SUM` that overflows int64 becomes a coded residual re-run in
 * the engine, answering the double), a locked, read-only, corrupt or
 * unopenable database arrives under a stable `class` with a
 * `retryable` verdict from the write, entity, job, maintenance and
 * open paths alike, the duplicate-key `JD2001` is a row of the same
 * table, and a pushed user function's engine error carries the
 * caller's document path, not the hatch's wrapper path.
 */

import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  openStore, classifyDriverError, wrapDriverError, isDriverError, DbRuntimeError, sqliteDialect, DB_CODES,
} from '@jarenjs/db';
import { nodeDriver, adaptNodeDatabase } from '@jarenjs/db/node';
import { queryJson } from '@jarenjs/json/query';

import { tempDbPath } from './helpers.js';
import { TransactionFailure, keyUndecided } from '../../packages/db/src/errors.js';

const MODEL = {
  $model: '0.1',
  collections: {
    m: {
      schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'integer' }, s: { type: 'string' } } },
      key: '/id',
      indexes: [{ name: 'by_n', path: '$.n' }],
    },
  },
  entities: {
    Item: {
      schema: { type: 'object', properties: {
        id: { type: 'string', 'x-entity': { key: true } }, n: { type: 'integer' } } },
    },
  },
};

/** A driver over ONE DatabaseSync the test also holds. */
const sharedDriver = (db) => ({ name: 'node-sqlite', dialect: sqliteDialect, open: () => adaptNodeDatabase(db) });

describe('the table', () => {
  for (const alreadyWrapped of [false, true]) {
    it(`preserves a ${alreadyWrapped ? 'coded' : 'raw'} transaction failure's class and cause beside its cleanup error`, () => {
      const raw = Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
      const details = { docPath: '/collections/m', collection: 'm', key: 'k' };
      const primary = alreadyWrapped ? wrapDriverError(raw, details) : raw;
      const cleanup = new Error('release failed');
      const failure = new TransactionFailure(primary, cleanup);
      const wrapped = wrapDriverError(failure, details);
      assert.strictEqual(wrapped, failure);
      assert.ok(wrapped instanceof AggregateError);
      assert.strictEqual(wrapped.code, 'JD2085');
      assert.strictEqual(wrapped.class, 'corrupt');
      assert.strictEqual(wrapped.retryable, false);
      assert.strictEqual(wrapped.cause, raw);
      assert.strictEqual(wrapped.docPath, details.docPath);
      assert.strictEqual(wrapped.collection, 'm');
      assert.strictEqual(wrapped.key, 'k');
      assert.deepStrictEqual(wrapped.errors, [primary, cleanup]);
    });
  }

  it('does not reinterpret aggregates supplied by a caller', () => {
    const failure = new AggregateError([
      Object.assign(new Error('malformed'), { errcode: 11 }), new Error('another failure'),
    ], 'the caller controls this failure');
    assert.strictEqual(wrapDriverError(failure), failure);
    assert.strictEqual(Object.hasOwn(failure, 'code'), false);
    assert.strictEqual(Object.hasOwn(failure, 'cause'), false);
  });

  it('does not recurse through a cyclic settlement error supplied back by a caller', () => {
    const failure = new TransactionFailure(new Error('first'), new Error('cleanup'));
    failure.errors[0] = failure;
    assert.strictEqual(wrapDriverError(failure), failure);
    assert.strictEqual(Object.hasOwn(failure, 'code'), false);
  });

  it('classes every primary result code the store meets, extended codes by their low byte', () => {
    const cases = [
      [{ errcode: 5, message: 'database is locked' }, 'busy', 'JD2005', true],
      [{ errcode: 261, message: 'database is locked' }, 'busy', 'JD2005', true],
      [{ errcode: 6, message: 'database table is locked' }, 'busy', 'JD2005', true],
      [{ errcode: 13, message: 'database or disk is full' }, 'full', 'JD2082', false],
      [{ errcode: 8, message: 'attempt to write a readonly database' }, 'readonly', 'JD2083', false],
      [{ errcode: 1032, message: 'attempt to write a readonly database' }, 'readonly', 'JD2083', false],
      [{ errcode: 10, message: 'disk I/O error' }, 'io', 'JD2084', false],
      [{ errcode: 3850, message: 'disk I/O error' }, 'io', 'JD2084', false],
      [{ errcode: 11, message: 'database disk image is malformed' }, 'corrupt', 'JD2085', false],
      [{ errcode: 26, message: 'file is not a database' }, 'corrupt', 'JD2085', false],
      [{ errcode: 14, message: 'unable to open database file' }, 'cantopen', 'JD2005', false],
      [{ errcode: 787, message: 'FOREIGN KEY constraint failed' }, 'constraint', 'JD2005', false],
      [{ errcode: 1, message: 'integer overflow' }, 'overflow', null, false],
      [{ errcode: 1, message: 'no such table: nope' }, 'error', 'JD2005', false],
      // bun:sqlite and the wasm build spell the code differently
      [{ errno: 5, code: 'SQLITE_BUSY', message: 'database is locked' }, 'busy', 'JD2005', true],
      [{ resultCode: 11, message: 'database disk image is malformed' }, 'corrupt', 'JD2085', false],
      // a binding that attaches no code at all
      [{ message: 'database is locked' }, 'busy', 'JD2005', true],
    ];
    for (const [error, cls, code, retryable] of cases) {
      const out = classifyDriverError(error);
      assert.deepStrictEqual({ class: out.class, code: out.code, retryable: out.retryable },
        { class: cls, code, retryable }, JSON.stringify(error));
    }
  });

  it('a unique-key collision on the named column is the duplicate row; on another column it stays a constraint', () => {
    const dup = { errcode: 1555, message: 'UNIQUE constraint failed: m.key' };
    assert.strictEqual(classifyDriverError(dup, { table: 'm', column: 'key' }).class, 'duplicate');
    assert.strictEqual(classifyDriverError(dup, { table: 'm', column: 'key' }).code, 'JD2001');
    assert.strictEqual(classifyDriverError(dup).class, 'constraint');
    const other = { errcode: 2067, message: 'UNIQUE constraint failed: m.gx_email' };
    assert.strictEqual(classifyDriverError(other, { table: 'm', column: 'key' }).class, 'constraint',
      'a unique INDEX over another column is a constraint failure, not the key collision');
    const keyed = { errcode: 2067, message: 'UNIQUE constraint failed: m.key' };
    assert.strictEqual(classifyDriverError(keyed, { table: 'm', column: 'key' }).class, 'duplicate');
    const longer = { errcode: 2067, message: 'UNIQUE constraint failed: m.key_seq' };
    assert.strictEqual(classifyDriverError(longer, { table: 'm', column: 'key' }).class, 'constraint',
      'a column whose name merely begins with the key column is another column');
    const composite = { errcode: 2067, message: 'UNIQUE constraint failed: m.a, m.key' };
    assert.strictEqual(classifyDriverError(composite, { table: 'm', column: 'key' }).class, 'duplicate',
      'the key column among several named ones is still named');
  });

  it('a composite key is the PRIMARY KEY conflict, or a message listing every key column', () => {
    const unique = { table: 'p', column: ['a', 'b'] };
    const key = { errcode: 1555, message: 'UNIQUE constraint failed: p.a, p.b' };
    assert.strictEqual(classifyDriverError(key, unique).class, 'duplicate');
    assert.strictEqual(classifyDriverError(key, { table: 'p', column: 'a' }).class, 'duplicate', 'a PRIMARY KEY conflict is the key whatever columns were named');
    const listed = { errcode: 2067, message: 'UNIQUE constraint failed: p.b, p.a, p.s' };
    assert.strictEqual(classifyDriverError(listed, unique).class, 'duplicate', 'every key column named, in any order');
    const partial = { errcode: 2067, message: 'UNIQUE constraint failed: p.a, p.s' };
    assert.strictEqual(classifyDriverError(partial, unique).class, 'constraint', 'one key column among others is another constraint');
    const member = { errcode: 2067, message: 'UNIQUE constraint failed: p.s' };
    assert.strictEqual(classifyDriverError(member, unique).class, 'constraint');
  });

  it('a PRIMARY KEY conflict is the key\'s own only on the table the write inserts into', () => {
    const unique = { table: 'item', column: 'id' };
    // a trigger inserting into another table meets that table's key: the failure names it
    const foreign = { errcode: 1555, message: 'UNIQUE constraint failed: audit.id' };
    assert.strictEqual(classifyDriverError(foreign, unique).class, 'constraint', 'another table\'s key is a constraint failure');
    assert.strictEqual(classifyDriverError(foreign, unique).code, 'JD2005');
    assert.strictEqual(keyUndecided(foreign, unique), true, 'whether this table\'s key is stored too is for the read to say');
    // a table whose name merely begins with this one's, and a composite key of another table
    assert.strictEqual(classifyDriverError({ errcode: 1555, message: 'UNIQUE constraint failed: item2.id' }, unique).class, 'constraint');
    assert.strictEqual(classifyDriverError({ errcode: 1555, message: 'UNIQUE constraint failed: audit.a, audit.b' }, unique).class, 'constraint');
    // the table's own key, a composite one, and a failure whose message carries no listing at all
    assert.strictEqual(classifyDriverError({ errcode: 1555, message: 'UNIQUE constraint failed: item.id' }, unique).class, 'duplicate');
    assert.strictEqual(classifyDriverError({ errcode: 1555, message: 'UNIQUE constraint failed: item.a, item.b' }, { table: 'item', column: ['a', 'b'] }).class, 'duplicate');
    assert.strictEqual(classifyDriverError({ errcode: 1555, message: 'sqlite3 result code 1555' }, unique).class, 'duplicate',
      'a binding that names no table leaves the primary-key code as the answer');
    assert.strictEqual(keyUndecided({ errcode: 1555, message: 'UNIQUE constraint failed: item.id' }, unique), false);
  });

  it('a key is undecided only after a SQLite UNIQUE failure that is not its own', () => {
    const unique = { table: 'p', column: 'pid' };
    const member = { errcode: 2067, message: 'UNIQUE constraint failed: p.slug' };
    assert.strictEqual(keyUndecided(member, unique), true);
    assert.strictEqual(keyUndecided(member, undefined), false, 'no key in play');
    assert.strictEqual(keyUndecided({ errcode: 1555, message: 'UNIQUE constraint failed: p.pid' }, unique), false, 'the key\'s own');
    assert.strictEqual(keyUndecided({ errcode: 2067, message: 'UNIQUE constraint failed: p.pid, p.slug' }, unique), false, 'a failure naming the key');
    assert.strictEqual(keyUndecided({ errcode: 1299, message: 'NOT NULL constraint failed: p.slug' }, unique), false, 'another constraint');
    assert.strictEqual(keyUndecided({ message: 'UNIQUE constraint failed: p.slug' }, unique), true, 'a binding that attaches no code');
    assert.strictEqual(keyUndecided({ code: '23505', constraint: 'p_slug', message: 'UNIQUE constraint failed: p.slug' }, unique), false,
      'a PostgreSQL failure names its constraint, and its transaction is aborted');
  });

  it('wrapDriverError attaches class, retryable and cause, keeps a lifecycle code, and passes non-driver errors through', () => {
    const wrapped = wrapDriverError({ errcode: 8, message: 'attempt to write a readonly database' },
      { docPath: '/collections/m', collection: 'm', key: 'k' });
    assert.ok(wrapped instanceof DbRuntimeError);
    assert.strictEqual(wrapped.code, 'JD2083');
    assert.strictEqual(wrapped.class, 'readonly');
    assert.strictEqual(wrapped.retryable, false);
    assert.strictEqual(wrapped.cause.errcode, 8);
    assert.strictEqual(wrapped.collection, 'm');
    const kept = wrapDriverError({ errcode: 11, message: 'malformed' }, { code: 'JD2078' });
    assert.strictEqual(kept.code, 'JD2078');
    assert.strictEqual(kept.class, 'corrupt');
    const coded = new DbRuntimeError('JD2063', 'closed');
    assert.strictEqual(wrapDriverError(coded), coded);
    const engine = Object.assign(new Error('JQ2001: bad at /$where'), { code: 'JQ2001', docPath: '/$where' });
    assert.strictEqual(wrapDriverError(engine), engine);
    const misuse = new TypeError('nope');
    assert.strictEqual(wrapDriverError(misuse), misuse);
  });

  it("a database invariant's refusal is its own code and text, never a message that quotes the marker", () => {
    const refusal = (/** @type {any} */ error) => wrapDriverError(error).code;
    // PostgreSQL: the dedicated SQLSTATE; an input-syntax error quoting the marker is not one
    assert.strictEqual(refusal(Object.assign(new Error('jaren invariant:ordered'), { code: '23J01' })), 'JD2096');
    assert.strictEqual(refusal(Object.assign(new Error('invalid input syntax for type integer: "jaren invariant:spoof"'),
      { code: '22P02' })), 'JD2005');
    assert.strictEqual(refusal(Object.assign(new Error('another check failed'), { code: '23J01' })), 'JD2005');
    // SQLite: a trigger's RAISE whose own text starts with the marker, as each binding reports it
    assert.strictEqual(refusal(Object.assign(new Error('jaren invariant:x'), { code: 'ERR_SQLITE_ERROR', errcode: 1811 })), 'JD2096');
    assert.strictEqual(refusal(Object.assign(new Error('jaren invariant:x'), { code: 'SQLITE_CONSTRAINT_TRIGGER', errno: 1811 })), 'JD2096');
    assert.strictEqual(refusal(Object.assign(new Error('SQLITE_CONSTRAINT_TRIGGER: sqlite3 result code 1811: jaren invariant:x'),
      { resultCode: 1811, name: 'SQLite3Error' })), 'JD2096');
    assert.strictEqual(refusal(Object.assign(new Error('a trigger said: jaren invariant:x'), { code: 'ERR_SQLITE_ERROR', errcode: 1811 })), 'JD2005');
    assert.strictEqual(refusal(Object.assign(new Error('CHECK constraint failed: jaren invariant:x'), { code: 'ERR_SQLITE_ERROR', errcode: 275 })), 'JD2005');
    // and a real trigger's refusal through a real binding
    const db = new DatabaseSync(':memory:');
    db.exec("CREATE TABLE t(a); CREATE TRIGGER g BEFORE INSERT ON t BEGIN SELECT RAISE(ABORT, 'jaren invariant:x'); END;");
    assert.throws(() => db.exec('INSERT INTO t VALUES (1)'), (/** @type {any} */ e) => refusal(e) === 'JD2096');
    db.close();
  });

  it("a database rule's program that found its row only unlocked is JD2099, the store rule's own text, never a message that quotes the marker", () => {
    const raised = Object.assign(new Error('jaren unlockable:r:Parent'), { code: '23J02' });
    const wrapped = /** @type {any} */ (wrapDriverError(raised, { collection: 'Child' }));
    assert.deepStrictEqual([wrapped.code, wrapped.class, wrapped.retryable, wrapped.collection, wrapped.cause],
      ['JD2099', 'constraint', false, 'Child', raised]);
    assert.strictEqual(wrapped.reason, "persistence invariant 'r' found the 'Parent' row it needs only by an unlocked read: "
      + "the writer may read the row but not lock it, which the row-level security UPDATE policy of 'Parent' refuses");
    // an entity's name may hold a colon: the rule's, an identifier, ends at the first one
    assert.match(wrapDriverError(Object.assign(new Error('jaren unlockable:r:a:b'), { code: '23J02' })).message, /found the 'a:b' row/);
    const refusal = (/** @type {any} */ error) => wrapDriverError(error).code;
    // the marker under another SQLSTATE, another text under this one, a quoted marker, and a marker naming no rule or entity
    assert.strictEqual(refusal(Object.assign(new Error('jaren unlockable:r:Parent'), { code: '23J01' })), 'JD2005');
    assert.strictEqual(refusal(Object.assign(new Error('another check failed'), { code: '23J02' })), 'JD2005');
    assert.strictEqual(refusal(Object.assign(new Error('invalid input syntax for type integer: "jaren unlockable:r:Parent"'), { code: '22P02' })), 'JD2005');
    for (const message of ['jaren unlockable:r', 'jaren unlockable::Parent', 'jaren unlockable:r:'])
      assert.strictEqual(refusal(Object.assign(new Error(message), { code: '23J02' })), 'JD2005', message);
    // SQLite raises none: its programs spell no lock
    assert.strictEqual(refusal(Object.assign(new Error('jaren unlockable:r:Parent'), { code: 'ERR_SQLITE_ERROR', errcode: 1811 })), 'JD2005');
  });

  it('exactly one module reads result codes or the overflow text', () => {
    const root = path.resolve('packages/db/src');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(file); continue; }
        if (!entry.name.endsWith('.js') || entry.name === 'errors.js') continue;
        // the Bun backup worker travels as a `data:` URL that imports only
        // builtins, so it cannot reach errors.js: it reads one result code
        // (SQLITE_BUSY, to retry its first read) itself, and nothing else
        if (path.relative(root, file) === path.join('drivers', 'backup-worker.js')) {
          const own = fs.readFileSync(file, 'utf8').split('\n').filter((line) => /\berrcode\b/.test(line));
          assert.ok(own.every((line) => /& 0xff\) !== 5/.test(line)), `the worker reads a result code beyond SQLITE_BUSY: ${own.join(' | ')}`);
          continue;
        }
        const code = fs.readFileSync(file, 'utf8').split('\n')
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
        if (code.some((line) => /\berrcode\b|\berrno\b|\bresultCode\b|integer overflow|UNIQUE constraint/.test(line)))
          offenders.push(path.relative(root, file));
      }
    };
    walk(root);
    assert.deepStrictEqual(offenders, []);
  });
});

describe('the query path', () => {
  it('a pushed SUM past int64 answers the engine\'s double as a coded residual, and explain records the fallback', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver() });
    const m = store.collection('m');
    await m.insert({ id: 'a', n: 2 ** 62 });
    await m.insert({ id: 'b', n: 2 ** 62 });
    const document = { $sum: { $for: { it: '$[*]' }, $return: '$it.n' } };
    const engine = queryJson(document, [{ n: 2 ** 62 }, { n: 2 ** 62 }]);
    assert.strictEqual(engine, 9223372036854776000);
    assert.strictEqual(await m.execute(document), engine);
    assert.strictEqual(await m.execute(document, { pushdown: false }), engine);
    const explained = await m.explain(document);
    assert.strictEqual(explained.mode, 'native', 'the plan still pushes the aggregate');
    // the sum folds as a double, so the database never overflows: its
    // exactness guard sends the run to the engine
    assert.deepStrictEqual(explained.fallback, {
      construct: 'accumulation', runs: 1,
      reason: 'integer accumulation exceeded its runtime exactness bound',
    });
    // the cursor form answers the same single item
    const items = [];
    for await (const item of m.query(document)) items.push(item);
    assert.deepStrictEqual(items, [engine]);
    assert.strictEqual((await m.explain(document)).fallback.runs, 2);
    // strict mode refuses the residual such a run needs
    await assert.rejects(Promise.resolve().then(() => m.execute(document, { strict: true })), { code: 'JD0010' });
    // a document that never left its bound records no fallback
    assert.strictEqual((await m.explain({ $count: { $for: { it: '$[*]' }, $return: '$it' } })).fallback, null);
    await store.close();
  });

  it('a corrupt page met by a query arrives as JD2085 corrupt, never a raw driver error', async () => {
    const source = tempDbPath();
    const copy = tempDbPath();
    try {
      const store = await openStore(MODEL, { driver: nodeDriver(), path: source.dbPath });
      for (let i = 0; i < 300; i++) await store.collection('m').insert({ id: `k${i}`, n: i, s: 'x'.repeat(300) });
      await store.checkpoint({ mode: 'truncate' });
      await store.close();
      fs.copyFileSync(source.dbPath, copy.dbPath);
      // page 1 (the schema) stays intact so the store opens; the root
      // page of the table gets an impossible header, which every read of
      // the table meets as SQLITE_CORRUPT
      const fd = fs.openSync(copy.dbPath, 'r+');
      fs.writeSync(fd, Buffer.alloc(8, 0xff), 0, 8, 4096);
      fs.closeSync(fd);
      const corrupted = await openStore(MODEL, { driver: nodeDriver(), path: copy.dbPath });
      const rows = corrupted.collection('m');
      const read = async () => {
        const out = [];
        for await (const row of rows.query({ $for: { it: '$[*]' }, $return: '$it' })) out.push(row);
        return out;
      };
      await assert.rejects(read(), (error) => error.code === 'JD2085' && error.class === 'corrupt'
        && error.retryable === false && error.cause?.errcode === 11);
      // a synchronous driver's execute throws synchronously: the async
      // function is what turns that into a rejection to assert on
      await assert.rejects(async () => rows.execute({ $for: { it: '$[*]' }, $return: '$it' }),
        (error) => error.code === 'JD2085' && error.class === 'corrupt');
      await corrupted.close();
    }
    finally {
      source.cleanup();
      copy.cleanup();
    }
  });

  it('a pushed user function\'s engine error names the caller\'s path in both modes', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver() });
    const m = store.collection('m');
    await m.insert({ id: 'a', n: 7 });
    const single = { $for: { it: '$[*]' }, $where: { $match: ['$it.n', 'x'] }, $return: '$it' };
    assert.deepStrictEqual((await m.explain(single)).udfs.length, 1, 'the conjunct rides the hatch');
    // execute on a synchronous driver throws synchronously; the async
    // function turns that into the rejection to assert on
    for (const options of [undefined, { pushdown: false }]) {
      // relocated or not, it keeps its message as data, so it still
      // renders in another language
      await assert.rejects(async () => m.execute(single, options),
        (error) => error.code === 'JQ2001' && error.docPath === '/$where/$match/0'
          && error.message.endsWith(' at /$where/$match/0')
          && error.messageId === 'query/expected-string'
          && error.params.got?.messageId === 'query/item/number', JSON.stringify(options));
    }
    const conjoined = { $for: { it: '$[*]' },
      $where: { $and: [{ $gt: ['$it.n', 0] }, { $match: ['$it.n', 'x'] }] }, $return: '$it' };
    for (const options of [undefined, { pushdown: false }]) {
      await assert.rejects(async () => m.execute(conjoined, options),
        (error) => error.code === 'JQ2001' && error.docPath === '/$where/$and/1/$match/0', JSON.stringify(options));
    }
    // one registration serves both documents: the mount rides the call
    assert.strictEqual(store.stats().udfRegistrations, 1);
    await store.close();
  });
});

describe('the write, entity, job, maintenance and open paths', () => {
  it('a locked database is JD2005 class busy, retryable, from the collection, entity and job paths', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      const store = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, busyTimeout: 30, jobs: true });
      const holder = new DatabaseSync(dbPath);
      holder.exec('BEGIN EXCLUSIVE');
      const expectBusy = (error) => error.code === 'JD2005' && error.class === 'busy'
        && error.retryable === true && error.cause?.errcode !== undefined;
      await assert.rejects(store.collection('m').insert({ id: 'x', n: 1 }), expectBusy);
      await assert.rejects(store.entity('Item').create({ id: 'i1', n: 1 }), expectBusy);
      await assert.rejects(store.jobs.enqueue('kind', {}), expectBusy);
      holder.exec('ROLLBACK');
      holder.close();
      assert.strictEqual(await store.collection('m').insert({ id: 'x', n: 1 }), 'x');
      await store.close();
    }
    finally {
      cleanup();
    }
  });

  it('a read-only database is JD2083 class readonly from the collection and entity paths', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      const writer = await openStore(MODEL, { driver: nodeDriver(), path: dbPath });
      await writer.close();
      const reader = await openStore(MODEL, { driver: nodeDriver(), path: dbPath, readOnly: true });
      const expectReadonly = (error) => error.code === 'JD2083' && error.class === 'readonly'
        && error.retryable === false;
      await assert.rejects(reader.collection('m').insert({ id: 'x', n: 1 }), expectReadonly);
      await assert.rejects(reader.entity('Item').create({ id: 'i1', n: 1 }), expectReadonly);
      await reader.close();
    }
    finally {
      cleanup();
    }
  });

  it('a duplicate key is still JD2001 from both write paths, unchanged', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver() });
    await store.collection('m').insert({ id: 'a', n: 1 });
    await assert.rejects(store.collection('m').insert({ id: 'a', n: 2 }),
      (error) => error.code === 'JD2001' && error.class === 'duplicate' && error.key === 'a');
    await store.entity('Item').create({ id: 'i', n: 1 });
    await assert.rejects(store.entity('Item').create({ id: 'i', n: 2 }),
      (error) => error.code === 'JD2001' && error.class === 'duplicate');
    await store.close();
  });

  it('a maintenance failure keeps JD2078 and carries the class', async () => {
    const db = new DatabaseSync(':memory:');
    const store = await openStore(MODEL, { driver: sharedDriver(db) });
    db.close();
    await assert.rejects(store.integrityCheck(),
      (error) => error.code === 'JD2078' && typeof error.class === 'string' && error.cause instanceof Error);
  });

  it('a driver error during open is JD0002 carrying class and retryable', async () => {
    const { dbPath, cleanup } = tempDbPath();
    try {
      fs.writeFileSync(dbPath, 'this is a file, not a directory');
      await assert.rejects(openStore(MODEL, { driver: nodeDriver(), path: path.join(dbPath, 'child.db') }),
        (error) => error.code === 'JD0002' && error.class === 'cantopen' && error.retryable === false
          && error.cause?.errcode === 14);
      // a corrupt file met by the shape probe is the same code, classed
      fs.writeFileSync(dbPath, Buffer.alloc(8192, 0x7f));
      await assert.rejects(openStore(MODEL, { driver: nodeDriver(), path: dbPath }),
        (error) => error.code === 'JD0002' && error.class === 'corrupt');
    }
    finally {
      cleanup();
    }
  });
});

describe('the paths beside the query engines', () => {
  const ENTITIES = {
    $model: '0.1',
    collections: MODEL.collections,
    entities: MODEL.entities,
  };

  /** A store on a corrupt copy: the collection's root page overwritten. */
  async function corruptCopy(options = {}) {
    const source = tempDbPath();
    const copy = tempDbPath();
    const store = await openStore(ENTITIES, { driver: nodeDriver(), path: source.dbPath, ...options });
    for (let i = 0; i < 300; i++) await store.collection('m').insert({ id: `k${i}`, n: i, s: 'x'.repeat(300) });
    for (let i = 0; i < 300; i++) await store.entity('Item').create({ id: `i${i}`, n: i });
    await store.checkpoint({ mode: 'truncate' });
    await store.close();
    fs.copyFileSync(source.dbPath, copy.dbPath);
    return { source, copy };
  }
  const corruptPage = (file, page) => {
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.alloc(8, 0xff), 0, 8, 4096 * (page - 1));
    fs.closeSync(fd);
  };
  const rootPageOf = (file, table) => {
    const db = new DatabaseSync(file, { readOnly: true });
    const page = Number(db.prepare('SELECT rootpage FROM sqlite_schema WHERE name = ?').get(table).rootpage);
    db.close();
    return page;
  };

  it('a point read and every captured write arrive classed, never raw', async () => {
    const { source, copy } = await corruptCopy({ capture: { log: true } });
    let store;
    try {
      corruptPage(copy.dbPath, rootPageOf(copy.dbPath, 'm'));
      store = await openStore(ENTITIES, { driver: nodeDriver(), path: copy.dbPath, capture: { log: true } });
      const m = store.collection('m');
      const corrupt = (error) => error.code === 'JD2085' && error.class === 'corrupt' && error.cause?.errcode === 11;
      await assert.rejects(m.get('k1'), (error) => corrupt(error) && error.collection === 'm' && error.key === 'k1');
      await assert.rejects(m.insert({ id: 'zz', n: 1 }), corrupt);
      await assert.rejects(m.put({ id: 'k1', n: 1 }), corrupt);
      await assert.rejects(m.patch('k1', [{ op: 'replace', path: '/n', value: 2 }]), corrupt);
      await assert.rejects(m.delete('k1'), corrupt);
      // the change reader over an intact log still answers
      assert.strictEqual(typeof (await store.changes.bounds()).highWatermark, 'number');
    }
    finally {
      await store?.close();
      source.cleanup();
      copy.cleanup();
    }
  });

  it('the change reader over a corrupt change log arrives classed', async () => {
    const { source, copy } = await corruptCopy({ capture: { log: true } });
    try {
      corruptPage(copy.dbPath, rootPageOf(copy.dbPath, '_jaren_changes'));
      const store = await openStore(ENTITIES, { driver: nodeDriver(), path: copy.dbPath, capture: { log: true } });
      const corrupt = (error) => error.code === 'JD2085' && error.class === 'corrupt' && error.docPath === '/capture';
      await assert.rejects(store.changes.bounds(), corrupt);
      await assert.rejects(store.changes.page({ after: 0 }), corrupt);
      await assert.rejects(store.changesSince(0), corrupt);
      await store.close();
    }
    finally {
      source.cleanup();
      copy.cleanup();
    }
  });

  it('an entity read over a corrupt entity table arrives classed', async () => {
    const { source, copy } = await corruptCopy();
    try {
      corruptPage(copy.dbPath, rootPageOf(copy.dbPath, 'Item'));
      const store = await openStore(ENTITIES, { driver: nodeDriver(), path: copy.dbPath });
      await assert.rejects(store.entity('Item').get('i1'),
        (error) => error.code === 'JD2085' && error.class === 'corrupt' && error.collection === 'Item');
      await assert.rejects(store.entity('Item').load({}), (error) => error.code === 'JD2085');
      await store.close();
    }
    finally {
      source.cleanup();
      copy.cleanup();
    }
  });
});

describe('one classifier, two engines: a SQLSTATE lands in the same classes', () => {
  /**
   * A PostgreSQL driver error as the wire reports it: a five-character
   * SQLSTATE on `code`, and — for an integrity violation — the name of
   * the constraint the server rejected against.
   * @param {string} state
   * @param {Record<string, any>} [extra]
   */
  const pgError = (state, extra = {}) =>
    Object.assign(new Error(`postgres refused: ${state}`), { code: state, ...extra });

  it('a SQLSTATE-carrying error IS a driver error', () => {
    assert.strictEqual(isDriverError(pgError('23505')), true);
    assert.strictEqual(isDriverError(pgError('40P01')), true);
    // and a coded refusal of this package still is not one, whatever it
    // looks like: its code is not a SQLSTATE
    assert.strictEqual(isDriverError(new DbRuntimeError('JD2005', 'no')), false);
    assert.strictEqual(isDriverError(new Error('plain')), false);
    assert.strictEqual(isDriverError({ code: 'ENOENT' }), false);
  });

  it('the key\'s own collision is the constraint the catalog names for the key, and no other', () => {
    const unique = { table: 'users', column: 'key', constraint: 'users_pkey' };
    assert.deepStrictEqual(
      classifyDriverError(pgError('23505', { constraint: 'users_pkey' }), unique),
      { class: 'duplicate', code: 'JD2001', retryable: false,
        reason: 'the key is already present' });
    // a unique INDEX over another column is a constraint failure, not a
    // duplicate key — exactly as it is on SQLite
    const other = classifyDriverError(pgError('23505', { constraint: 'users_by_email' }), unique);
    assert.strictEqual(other.class, 'constraint');
    assert.strictEqual(other.code, 'JD2005');
    // the verdict is the catalog's name, never a pattern: the names a key
    // is usually given, and a number appended to a taken one, are other
    // constraints unless the catalog says the key holds them
    for (const named of ['users_pkey1', 'users__rebuild_pkey', 'users_key_key', 'Users_pkey', 'users_pkey ']) {
      assert.strictEqual(classifyDriverError(pgError('23505', { constraint: named }), unique).class, 'constraint', named);
      assert.strictEqual(classifyDriverError(pgError('23505', { constraint: named }),
        { table: 'users', column: 'key', constraint: named }).class, 'duplicate', `${named} as the catalog's name`);
    }
    // a caller that did not read the key constraint (outside the store)
    // gets a plain constraint failure, whatever the name looks like
    assert.strictEqual(
      classifyDriverError(pgError('23505', { constraint: 'users_pkey' }), { table: 'users', column: 'key' }).class, 'constraint');
    assert.strictEqual(
      classifyDriverError(pgError('23505', { constraint: 'users_pkey' })).class, 'constraint');
    // a composite key names its columns the same way, and the constraint decides
    assert.strictEqual(classifyDriverError(pgError('23505', { constraint: 'pair_pkey' }),
      { table: 'pair', column: ['a', 'b'], constraint: 'pair_pkey' }).class, 'duplicate');
    // a partitioned table's key lives in every partition, each under a name of its own: any of them, and no other
    const partitioned = { table: 'parts', column: 'id', constraint: ['parts_pkey', 'parts_1_pkey', 'parts_2_pkey'] };
    for (const named of partitioned.constraint)
      assert.strictEqual(classifyDriverError(pgError('23505', { constraint: named }), partitioned).class, 'duplicate', named);
    for (const named of ['parts_3_pkey', 'parts_1_pkey1', 'parts_slug_key'])
      assert.strictEqual(classifyDriverError(pgError('23505', { constraint: named }), partitioned).class, 'constraint', named);
    assert.strictEqual(classifyDriverError(pgError('23505'), partitioned).class, 'constraint', 'a violation naming no constraint');
    assert.strictEqual(classifyDriverError(pgError('23505', { constraint: 'parts_pkey' }), { ...partitioned, constraint: [] }).class, 'constraint');
  });

  it('contention is busy and retryable, whichever engine reported it', () => {
    for (const state of ['40001', '40P01', '55P03', '55006', '53300', '40003']) {
      const classified = classifyDriverError(pgError(state));
      assert.strictEqual(classified.class, 'busy', state);
      assert.strictEqual(classified.retryable, true, state);
      assert.strictEqual(classified.code, 'JD2005', state);
    }
    // the same verdict a locked SQLite file gets, so a caller that
    // already retries on `busy` needs no new branch
    const sqlite = classifyDriverError(Object.assign(new Error('locked'), { errcode: 5 }));
    assert.strictEqual(sqlite.class, 'busy');
    assert.strictEqual(sqlite.retryable, true);
  });

  it('the conditions a single-writer file database does not have get their own codes', () => {
    assert.deepStrictEqual(classifyDriverError(pgError('57014')),
      { class: 'cancelled', code: 'JD2089', retryable: false,
        reason: 'the statement was cancelled by the server' });
    assert.deepStrictEqual(classifyDriverError(pgError('25P02')),
      { class: 'aborted', code: 'JD2088', retryable: false,
        reason: 'the transaction was aborted by an earlier failure in it' });
    for (const state of ['08006', '08003', '08P01', '57P01', '57P02', '57P03']) {
      const classified = classifyDriverError(pgError(state));
      assert.strictEqual(classified.class, 'connection', state);
      assert.strictEqual(classified.code, 'JD2087', state);
      assert.strictEqual(classified.retryable, true, state);
    }
  });

  it('resource, permission and corruption states reuse the SQLite classes', () => {
    const rows = [
      ['53100', 'full', 'JD2082'],
      ['58030', 'io', 'JD2084'],
      ['25006', 'readonly', 'JD2083'],
      ['42501', 'readonly', 'JD2083'],
      ['3D000', 'cantopen', 'JD2005'],
      ['3F000', 'cantopen', 'JD2005'],
      ['XX001', 'corrupt', 'JD2085'],
      ['XX002', 'corrupt', 'JD2085'],
      ['XX000', 'corrupt', 'JD2085'],
      ['58P01', 'io', 'JD2084'],
      ['23503', 'constraint', 'JD2005'],
      ['23514', 'constraint', 'JD2005'],
    ];
    for (const [state, expectedClass, expectedCode] of rows) {
      const classified = classifyDriverError(pgError(state));
      assert.strictEqual(classified.class, expectedClass, state);
      assert.strictEqual(classified.code, expectedCode, state);
    }
  });

  it('an out-of-memory server is not a full disk, and names the lock table setting its hint names', async () => {
    // the lock table a first open of a large model outgrows, as the server
    // reports it (its message and hint are localized; the setting is not)
    const locks = pgError('53200', { message: 'out of shared memory',
      hint: 'You might need to increase "max_locks_per_transaction".' });
    assert.deepStrictEqual(classifyDriverError(locks),
      { class: 'full', code: 'JD2082', retryable: false,
        reason: 'the server\'s lock table is full, which max_locks_per_transaction sizes' });
    assert.deepStrictEqual(classifyDriverError(pgError('53200', { message: 'out of shared memory',
      hint: 'Sie müssen möglicherweise „max_pred_locks_per_transaction“ erhöhen.' })),
    { class: 'full', code: 'JD2082', retryable: false,
      reason: 'the server\'s lock table is full, which max_pred_locks_per_transaction sizes' });
    // a backend's own allocation names no setting
    for (const other of [pgError('53200', { message: 'out of memory', detail: 'Failed on request of size 1024.' }),
      pgError('53200', { hint: 'You might need to increase "max_locks_per_transactions".' })]) {
      assert.deepStrictEqual(classifyDriverError(other),
        { class: 'full', code: 'JD2082', retryable: false, reason: 'the server ran out of memory' });
    }
    // a full disk keeps its own sentence
    assert.strictEqual(classifyDriverError(pgError('53100')).reason, 'the database or its disk is full');
    assert.strictEqual(wrapDriverError(locks, { collection: 'rows' }).message,
      'JD2082: the server\'s lock table is full, which max_locks_per_transaction sizes: out of shared memory');
    // the first open that meets it is refused JD0002 under that reason
    const driver = { name: 'stub', dialect: sqliteDialect, open: () => { throw locks; } };
    // a synchronous driver refuses synchronously: the thunk catches both
    await assert.rejects(async () => openStore(MODEL, { driver, path: 'unused.db' }), (error) => {
      assert.strictEqual(error.code, 'JD0002');
      assert.strictEqual(error.message, 'JD0002: the store could not be opened (the server\'s lock table is full, '
        + 'which max_locks_per_transaction sizes): out of shared memory');
      assert.strictEqual(error.class, 'full');
      assert.strictEqual(error.retryable, false);
      assert.strictEqual(error.cause, locks);
      return true;
    });
  });

  it('a resource outside the disk is not a full disk: a configured limit and any other resource read as themselves', () => {
    const full = (reason) => ({ class: 'full', code: 'JD2082', retryable: false, reason });
    // a sort that spills past temp_file_limit, as PostgreSQL 17 reports it
    const limit = pgError('53400', { message: 'temporary file size exceeds temp_file_limit (64kB)' });
    assert.deepStrictEqual(classifyDriverError(limit),
      full('the operation exceeded a limit the server\'s configuration sets'));
    assert.strictEqual(wrapDriverError(limit, { collection: 'rows' }).message,
      'JD2082: the operation exceeded a limit the server\'s configuration sets: temporary file size exceeds temp_file_limit (64kB)');
    // insufficient_resources, and a class-53 code nobody enumerated
    for (const state of ['53000', '53999']) {
      assert.deepStrictEqual(classifyDriverError(pgError(state, { message: 'could not start background process' })),
        full('the server ran out of a resource the operation needs'), state);
    }
    // the disk, the memory and too many connections keep their own rows
    assert.deepStrictEqual(classifyDriverError(pgError('53100')), full('the database or its disk is full'));
    assert.deepStrictEqual(classifyDriverError(pgError('53200')), full('the server ran out of memory'));
    assert.deepStrictEqual(classifyDriverError(pgError('53300')),
      { class: 'busy', code: 'JD2005', retryable: true, reason: 'the database is busy or locked' });
    // SQLite's full disk keeps the sentence its engine reports
    assert.strictEqual(classifyDriverError({ errcode: 13, message: 'database or disk is full' }).reason,
      'the database or its disk is full');
    // the catalogue sentence covers every reason the code carries
    assert.strictEqual(DB_CODES.JD2082,
      'the database or its server ran out of a resource');
  });

  it('an out-of-range number is the overflow row the query path re-runs', () => {
    const classified = classifyDriverError(pgError('22003'));
    assert.strictEqual(classified.class, 'overflow');
    assert.strictEqual(classified.code, null,
      'the overflow row is never raised: the query path answers the double');
  });

  it('a SQLSTATE nobody enumerated still lands somewhere honest', () => {
    // an unknown member of a known family takes the family's verdict
    assert.strictEqual(classifyDriverError(pgError('23999')).class, 'constraint');
    // and one outside every family is the fallback, never a silent pass
    const unknown = classifyDriverError(pgError('22P02'));
    assert.strictEqual(unknown.class, 'error');
    assert.strictEqual(unknown.code, 'JD2005');
    assert.strictEqual(unknown.retryable, false);
  });

  it('an index entry the server refuses for its size names the index, its member and the collection', () => {
    const btree = pgError('54000', { message: 'index row size 3024 exceeds btree version 4 maximum 2704 for index "notes_byTitle"',
      routine: '_bt_check_third_page', constraint: 'notes_byTitle' });
    // still the fallback's verdict: a value too long is no retry and no constraint
    assert.deepStrictEqual(classifyDriverError(btree), { class: 'error', code: 'JD2005', retryable: false, reason: 'the database rejected the operation' });
    const named = wrapDriverError(btree, { collection: 'notes',
      indexes: (name) => (name === 'notes_byTitle' ? "index 'byTitle' over '$.title'" : undefined) });
    assert.strictEqual(named.code, 'JD2005');
    assert.strictEqual(named.class, 'error');
    assert.strictEqual(named.retryable, false);
    assert.match(named.message, /^JD2005: the value is longer than an entry of index 'byTitle' over '\$\.title' of 'notes' holds on PostgreSQL \(at most 2704 bytes\), where SQLite indexes a value of any length: bound the indexed member's length, or leave it unindexed: index row size 3024/);
    // an index the path did not create keeps the server's name; the routine and the constraint are read in any language
    const localized = pgError('54000', { message: 'la taille de la ligne index dépasse le maximum', routine: '_bt_check_third_page', constraint: 'other_ix' });
    assert.match(wrapDriverError(localized, { indexes: () => undefined }).message, /^JD2005: the value is longer than an entry of index 'other_ix' holds on PostgreSQL, where SQLite/);
    // a driver that drops the routine and the constraint: the message alone
    assert.match(wrapDriverError(pgError('54000', { message: btree.message })).message, /an entry of index 'notes_byTitle' holds on PostgreSQL \(at most 2704 bytes\)/);
    // any index row past 8191 bytes: the server names no index
    const row = pgError('54000', { message: 'index row requires 9024 bytes, maximum size is 8191', routine: 'index_form_tuple_context' });
    assert.match(wrapDriverError(row, { collection: 'Person' }).message, /^JD2005: the value is longer than an index entry of 'Person' holds on PostgreSQL \(at most 8191 bytes\)/);
    assert.match(wrapDriverError(pgError('54000', { message: 'la ligne index requiert 9024 octets', routine: 'index_form_tuple' })).message,
      /^JD2005: the value is longer than an index entry holds on PostgreSQL, where SQLite/);
    // another limit of the class keeps the generic reason, and so does a size refusal on another class
    assert.match(wrapDriverError(pgError('54000', { message: 'target lists can have at most 1664 entries' })).message,
      /^JD2005: the database rejected the operation: target lists/);
    assert.match(wrapDriverError(pgError('54001', { message: btree.message })).message, /^JD2005: the database rejected the operation: index row size/);
  });

  it('the wrap carries class, retryability and the cause, and leaks no credential', () => {
    const cause = pgError('40P01', {
      message: 'deadlock detected while connecting to postgres://jaren:hunter2@host/db',
    });
    const wrapped = wrapDriverError(cause, { collection: 'rows' });
    assert.strictEqual(wrapped.code, 'JD2005');
    assert.strictEqual(wrapped.class, 'busy');
    assert.strictEqual(wrapped.retryable, true);
    assert.strictEqual(wrapped.cause, cause);
    assert.strictEqual(wrapped.collection, 'rows');
    // the wrap composes the DRIVER's message; a driver that puts a
    // password in one is the driver's problem, and the store's own
    // sentences never carry a connection string
    assert.ok(!wrapped.message.startsWith('postgres://'));
    const own = wrapDriverError(pgError('57014'), { code: 'JD2078', reason: 'maintenance failed' });
    assert.strictEqual(own.code, 'JD2078', 'a lifecycle keeps its own code');
    assert.strictEqual(own.class, 'cancelled', 'and still takes the class from the one table');
  });
});
