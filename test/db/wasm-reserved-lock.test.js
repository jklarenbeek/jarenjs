//@ts-check
/**
 * @file The reserved-lock correction `sqlite3Handle` applies to the
 * SAH-pool OPFS VFS, proven in Node on a double of that VFS (one shared
 * io-methods struct, no-op locks, a reserved lock always reported): a
 * hot journal left by a connection that vanished mid-transaction is
 * rolled back on the next open, a live journal of another connection on
 * the same file is left alone, and every other database is untouched.
 */

import { describe, it, before } from 'node:test';
import * as assert from 'node:assert/strict';
import init from '@sqlite.org/sqlite-wasm';
import { openStore } from '@jarenjs/db';
import { wasmDriver, sqlite3Handle } from '@jarenjs/db/wasm';
import { correctReservedLockHint } from '../../packages/db/src/drivers/wasm-reserved-lock.js';
import { installPoolDouble } from './wasm-pool-double.js';

/** @type {any} */
let sqlite3;
before(async () => { sqlite3 = await init({ print: () => {}, printErr: () => {} }); });

let pools = 0;
const pool = (disk) => installPoolDouble(sqlite3, `reserved-lock-${++pools}`, disk);
const blob = (factor) => `CAST(printf('%0*d', 1024, id * ${factor}) AS BLOB)`;
const census = (raw, factor) => ({
  rows: raw.prepare('SELECT count(*) AS n FROM t').get().n,
  matching: raw.prepare(`SELECT count(*) AS n FROM t WHERE v = ${blob(factor)}`).get().n,
  integrity: raw.prepare('PRAGMA integrity_check').all().map((row) => Object.values(row)[0]).join(';'),
});
const seed = (raw) => {
  raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v BLOB)');
  raw.exec(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 2000)
    INSERT INTO t SELECT id, ${blob(1)} FROM n`);
};
const spill = (raw, begin) => {
  raw.exec('PRAGMA cache_size = 1');
  raw.exec(begin);
  raw.exec(`UPDATE t SET v = ${blob(7)}`);
};
/** The main file of an oo1 database, as SQLite hands it to its VFS. */
const mainFile = (db) => sqlite3.wasm.pstack.call(() => {
  const out = sqlite3.wasm.pstack.allocPtr();
  sqlite3.capi.sqlite3_file_control(db.pointer, 'main', sqlite3.capi.SQLITE_FCNTL_FILE_POINTER, out);
  return sqlite3.wasm.peekPtr(out);
});
/** What the io methods answer to xCheckReservedLock for this database. */
const reservedHint = (db) => sqlite3.wasm.pstack.call(() => {
  const { wasm, capi } = sqlite3;
  const pFile = mainFile(db);
  const at = wasm.peekPtr(pFile) + capi.sqlite3_io_methods.structInfo.members.xCheckReservedLock.offset;
  const out = wasm.pstack.alloc(4);
  assert.equal(wasm.functionEntry(wasm.peekPtr(at))(pFile, out), 0);
  return wasm.peek32(out);
});
const checkPointer = (db) => sqlite3.wasm.peekPtr(sqlite3.wasm.peekPtr(mainFile(db))
  + sqlite3.capi.sqlite3_io_methods.structInfo.members.xCheckReservedLock.offset);

describe('sqlite3Handle on a SAH-pool-shaped VFS', () => {
  it('rolls back the hot journal a vanished connection left mid-transaction', () => {
    const first = pool();
    const writer = sqlite3Handle(sqlite3, { DbClass: first.DbClass }).open('/crash.db');
    seed(writer);
    assert.deepEqual(census(writer, 1), { rows: 2000, matching: 2000, integrity: 'ok' });
    spill(writer, 'BEGIN');
    assert.ok(first.disk.has('/crash.db-journal'));
    // the files exactly as a terminated worker leaves them, in a fresh pool
    const second = pool(new Map([...first.disk].map(([path, bytes]) => [path, bytes.slice()])));
    const reopened = sqlite3Handle(sqlite3, { DbClass: second.DbClass }).open('/crash.db');
    assert.deepEqual(census(reopened, 1), { rows: 2000, matching: 2000, integrity: 'ok' });
    assert.equal(second.disk.has('/crash.db-journal'), false);
    reopened.close();
    writer.exec('ROLLBACK');
    writer.close();
  });

  it('recovers a store on the next writable open; a read-only open keeps the journal', async () => {
    const model = { $model: '0.1', collections: { notes: { key: '/id', schema: {
      type: 'object', properties: { id: { type: 'string' }, body: { type: 'string' } },
    } } } };
    const first = pool();
    const handle = sqlite3Handle(sqlite3, { DbClass: first.DbClass });
    const store = await openStore(model, { driver: wasmDriver(handle), path: '/store.db' });
    for (let n = 0; n < 400; n++) await store.collection('notes').put({ id: `n${n}`, body: 'x'.repeat(1000) });
    await store.close();
    const raw = handle.open('/store.db');
    raw.exec('PRAGMA cache_size = 1');
    raw.exec('BEGIN');
    raw.exec("UPDATE notes SET doc = jsonb_set(doc, '$.body', 'y')");
    const left = pool(new Map([...first.disk].map(([path, bytes]) => [path, bytes.slice()])));
    const leftHandle = sqlite3Handle(sqlite3, { DbClass: left.DbClass });
    const reader = await openStore(model, { driver: wasmDriver(leftHandle), path: '/store.db', readOnly: true });
    await reader.close();
    assert.equal(left.disk.has('/store.db-journal'), true);
    const recovered = await openStore(model, { driver: wasmDriver(leftHandle), path: '/store.db' });
    const bodies = await recovered.collection('notes').execute([{ $for: { n: '$[*]' }, $return: '$n.body' }]);
    assert.deepEqual([bodies.length, [...new Set(bodies)]], [400, ['x'.repeat(1000)]]);
    assert.equal(left.disk.has('/store.db-journal'), false);
    await recovered.close();
    raw.exec('ROLLBACK');
    raw.close();
  });

  it('reads a journal whose pages never reached the file read-only, as before', () => {
    let armed = false;
    /** @type {Map<string, Uint8Array> | null} */
    let snapshot = null;
    const disk = new Map();
    const copy = () => new Map([...disk].map(([path, bytes]) => [path, bytes.slice()]));
    // the files the instant before the transaction first writes the database:
    // its journal is complete and synced, the database file is untouched
    const first = installPoolDouble(sqlite3, `reserved-lock-${++pools}`, disk, {
      beforeWrite: (path) => { if (armed && snapshot === null && path === '/window.db') snapshot = copy(); },
    });
    const writer = sqlite3Handle(sqlite3, { DbClass: first.DbClass }).open('/window.db');
    seed(writer);
    writer.exec('PRAGMA cache_size = 1');
    writer.exec('BEGIN');
    armed = true;
    writer.exec(`UPDATE t SET v = ${blob(7)}`);
    armed = false;
    assert.ok(snapshot?.has('/window.db-journal'));
    const left = pool(snapshot ?? undefined);
    const readOnly = sqlite3Handle(sqlite3, { DbClass: left.DbClass }).open('/window.db', { readOnly: true });
    assert.deepEqual(census(readOnly, 1), { rows: 2000, matching: 2000, integrity: 'ok' });
    readOnly.close();
    assert.equal(left.disk.has('/window.db-journal'), true);
    const writable = sqlite3Handle(sqlite3, { DbClass: left.DbClass }).open('/window.db');
    assert.deepEqual(census(writable, 1), { rows: 2000, matching: 2000, integrity: 'ok' });
    assert.equal(left.disk.has('/window.db-journal'), false);
    writable.close();
    writer.exec('ROLLBACK');
    writer.close();
  });

  it('leaves the live journal of another connection to the same file alone', () => {
    const { DbClass, disk } = pool();
    const handle = sqlite3Handle(sqlite3, { DbClass });
    const writer = handle.open('/live.db');
    seed(writer);
    spill(writer, 'BEGIN IMMEDIATE');
    assert.ok(disk.has('/live.db-journal'));
    // the pool resolves names as URL paths: `live.db` is the writer's file
    const reader = handle.open('live.db');
    assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get().n, 2000);
    assert.ok(disk.has('/live.db-journal'));
    writer.exec('COMMIT');
    assert.deepEqual(census(writer, 7), { rows: 2000, matching: 2000, integrity: 'ok' });
    reader.close();
    writer.close();
    const fresh = handle.open('/live.db');
    assert.deepEqual(census(fresh, 7), { rows: 2000, matching: 2000, integrity: 'ok' });
    fresh.close();
  });

  it('answers from the locks the worker holds: same file, other pool, unregistered connection', () => {
    const left = pool();
    const right = pool();
    const one = new left.DbClass('/a.db', 'c');
    const two = new left.DbClass('/a.db', 'c');
    const elsewhere = new right.DbClass('/a.db', 'c');
    for (const db of [one, two, elsewhere]) assert.equal(correctReservedLockHint(sqlite3, db), true);
    one.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    assert.deepEqual([reservedHint(one), reservedHint(two), reservedHint(elsewhere)], [0, 0, 0]);
    one.exec('BEGIN IMMEDIATE');
    // two shares one's file; the same path in another pool is another file
    assert.deepEqual([reservedHint(one), reservedHint(two), reservedHint(elsewhere)], [0, 1, 0]);
    one.exec('COMMIT');
    assert.deepEqual([reservedHint(two), reservedHint(elsewhere)], [0, 0]);
    // a connection nobody registered keeps the pool's own answer and,
    // while it writes, counts as holding any registered file
    const foreign = new right.DbClass('/b.db', 'c');
    assert.equal(reservedHint(foreign), 1);
    foreign.exec('CREATE TABLE u (id INTEGER PRIMARY KEY)');
    foreign.exec('BEGIN IMMEDIATE');
    assert.deepEqual([reservedHint(one), reservedHint(elsewhere)], [1, 1]);
    foreign.exec('COMMIT');
    assert.deepEqual([reservedHint(one), reservedHint(elsewhere)], [0, 0]);
    for (const db of [one, two, elsewhere, foreign]) db.close();
  });

  it('installs one correction per io-methods struct, shared by every pool', () => {
    const left = pool();
    const right = pool();
    assert.equal(left.ioMethods, right.ioMethods);
    const a = sqlite3Handle(sqlite3, { DbClass: left.DbClass }).open('/once.db');
    const first = checkPointer(new left.DbClass('/probe.db', 'c'));
    const b = sqlite3Handle(sqlite3, { DbClass: right.DbClass }).open('/once.db');
    assert.equal(checkPointer(new right.DbClass('/probe.db', 'c')), first);
    a.close();
    b.close();
  });
});

describe('sqlite3Handle on every other database', () => {
  it('leaves an in-memory database, a C-VFS file and a key-value VFS database untouched', () => {
    const memory = new sqlite3.oo1.DB(':memory:');
    assert.equal(correctReservedLockHint(sqlite3, memory), false);
    memory.close();
    // the build's own in-memory filesystem, under its default C VFS
    const path = `/tmp/reserved-lock-plain-${++pools}.db`;
    const probe = new sqlite3.oo1.DB(path, 'c');
    const before = checkPointer(probe);
    const raw = sqlite3Handle(sqlite3).open(path);
    raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    assert.equal(checkPointer(probe), before);
    assert.equal(correctReservedLockHint(sqlite3, probe), false);
    raw.close();
    probe.close();
    // the key-value VFS: a JavaScript VFS whose own file object is larger
    const kv = new sqlite3.oo1.DB({ filename: `reserved-lock-kv-${pools}`, vfs: 'kvvfs', flags: 'c' });
    const kvBefore = checkPointer(kv);
    assert.equal(correctReservedLockHint(sqlite3, kv), false);
    assert.equal(checkPointer(kv), kvBefore);
    kv.close();
  });

  it('leaves a JavaScript VFS that already answers no lock held untouched', () => {
    const honest = installPoolDouble(sqlite3, `reserved-lock-honest-${++pools}`, new Map(), { reports: 0 });
    const db = new honest.DbClass('/h.db', 'c');
    const before = checkPointer(db);
    assert.equal(correctReservedLockHint(sqlite3, db), false);
    assert.equal(checkPointer(db), before);
    assert.equal(reservedHint(db), 0);
    db.close();
  });
});
