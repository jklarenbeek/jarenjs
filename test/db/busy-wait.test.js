//@ts-check
/**
 * The busy wait of a handle the Node binding opened: outside a transaction
 * the binding retries a statement a busy file refused in bounded bursts,
 * with random 0-2 ms sleeps between them, until `busy_timeout` has passed,
 * and the engine waits nothing
 * there; inside one the engine keeps the whole wait. A writer that writes
 * now and then beside writers at full rate gets its writes through in a
 * bounded time, where SQLite's lengthening sleeps lose the lock for seconds.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { nodeDriver, adaptNodeDatabase } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const native = { skip: !!process.versions.bun };

/** Holds the writer lock for argv[3] ms, saying `held` once it has it. */
const HOLDER = `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
process.stdout.write('held\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, Number(process.argv[3]));
`;

/** Holds every lock of a rollback-journal file, readers' included, for
 * argv[3] ms, saying `held` once it has it. */
const EXCLUDER = `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('BEGIN EXCLUSIVE');
process.stdout.write('held\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, Number(process.argv[3]));
`;

/** Holds a read of argv[2] open for argv[3] ms, saying `held` once it has it. */
const READER = `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('BEGIN');
db.prepare('SELECT count(*) AS n FROM t').get();
process.stdout.write('held\\n');
setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, Number(process.argv[3]));
`;

/** Announces readiness, then writes until the deadline received on stdin.
 * argv[3] optionally simulates a coarse sleep clock. */
const WRITER = `import { nodeDriver } from '@jarenjs/db/node';
const resolution = Number(process.argv[3] ?? 0);
const atomicWait = Atomics.wait;
if (resolution) Atomics.wait = (buffer, index, value, timeout) => atomicWait(buffer, index, value, Math.max(timeout, resolution));
const connection = await nodeDriver().open(process.argv[2], { timeout: 5000 });
const insert = connection.prepare('INSERT INTO t(who) VALUES (?)');
process.stdout.write('ready\\n');
const until = Number(await new Promise(resolve => process.stdin.once('data', data => resolve(data.toString()))));
process.stdin.destroy();
let n = 0;
while (Date.now() < until) { insert.run(['busy']); n++; }
connection.close();
process.stdout.write('wrote ' + n + '\\n');
`;

/**
 * Start a child program and wait for its first word.
 * @param {string} source @param {string[]} args @param {string} word
 */
async function child(source, args, word) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dir = fs.mkdtempSync(path.join(root, 'node_modules', '.cache-busy-wait-'));
  const program = path.join(dir, 'child.mjs');
  fs.writeFileSync(program, source);
  const proc = spawn(process.execPath, [program, ...args], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk; });
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => proc.on('close', (status) => resolve(status)))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 1000 && !stdout.includes(word); i++) {
    if (proc.exitCode !== null) throw new Error(`the child exited: ${stderr}`);
    await delay(10);
  }
  if (!stdout.includes(word)) throw new Error(`the child never said ${word}: ${stderr}`);
  return { exited, output: () => stdout, kill: () => proc.kill('SIGKILL'), start: (value) => proc.stdin.end(String(value)) };
}

/** A WAL file with one table. @param {(file: string) => Promise<void>} body */
async function withFile(body) {
  const { dbPath, cleanup } = tempDbPath();
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = wal; CREATE TABLE t(id INTEGER PRIMARY KEY, who TEXT)');
  db.close();
  try { await body(dbPath); }
  finally { cleanup(); }
}

/** @param {any} connection */
const count = (connection) => Number(connection.prepare('SELECT count(*) AS n FROM t').get([]).n);

it('a statement and a transaction start wait out another process\'s writer lock, and give up at busy_timeout', native, () => withFile(async (file) => {
  const connection = await nodeDriver().open(file, { timeout: 2000 });
  try {
    assert.deepEqual({ ...connection.prepare('PRAGMA busy_timeout').get([]) }, { timeout: 2000 });
    let holder = await child(HOLDER, [file, '300'], 'held');
    let started = Date.now();
    connection.prepare('INSERT INTO t(who) VALUES (?)').run(['statement']);
    assert.ok(Date.now() - started >= 200, 'the insert waited for the lock');
    await holder.exited;
    holder = await child(HOLDER, [file, '300'], 'held');
    started = Date.now();
    connection.exec('BEGIN IMMEDIATE');
    assert.ok(Date.now() - started >= 200, 'the transaction start waited for the lock');
    connection.exec("INSERT INTO t(who) VALUES ('transaction')");
    connection.exec('COMMIT');
    await holder.exited;
    assert.equal(count(connection), 2);
    // a lock held past the wait: refused busy once busy_timeout has passed
    connection.exec('PRAGMA busy_timeout = 300');
    assert.deepEqual({ ...connection.prepare('PRAGMA busy_timeout').get([]) }, { timeout: 300 });
    holder = await child(HOLDER, [file, '3000'], 'held');
    started = Date.now();
    assert.throws(() => connection.prepare('INSERT INTO t(who) VALUES (?)').run(['late']),
      (/** @type {any} */ error) => (error.errcode & 0xff) === 5);
    const waited = Date.now() - started;
    assert.ok(waited >= 250 && waited < 2500, `gave up after ${waited} ms`);
    holder.kill();
    await holder.exited;
    assert.equal(count(connection), 2, 'the refused insert left nothing');
  }
  finally { connection.close(); }
}));

it('the engine waits nothing outside a transaction and the whole wait inside one; a lent handle keeps its own', native, () => withFile(async (file) => {
  const engine = (/** @type {DatabaseSync} */ db) => Number(Object.values(/** @type {any} */ (db.prepare('PRAGMA busy_timeout').get()))[0]);
  const owned = new DatabaseSync(file);
  const connection = adaptNodeDatabase(owned, { busyWait: 750 });
  try {
    assert.equal(engine(owned), 0);
    connection.exec('BEGIN');
    assert.equal(engine(owned), 750);
    connection.exec('COMMIT');
    assert.equal(engine(owned), 0);
    connection.exec('PRAGMA busy_timeout = 900');
    assert.equal(engine(owned), 0);
    connection.exec('SAVEPOINT s');
    assert.equal(engine(owned), 900);
    connection.exec('RELEASE s');
    assert.equal(engine(owned), 0);
    // a cursor that writes holds the engine's wait from its first step until
    // it is done, ended or failing; a checkpoint holds it for its call; a
    // cursor that only reads never does
    const writing = connection.prepare('INSERT INTO t(who) VALUES (?), (?) RETURNING id').iterate(['a', 'b']);
    writing.next();
    assert.equal(engine(owned), 900);
    writing.next();
    assert.equal(writing.next().done, true);
    assert.equal(engine(owned), 0);
    const ended = connection.prepare('INSERT INTO t(who) VALUES (?) RETURNING id').iterate(['c']);
    ended.next();
    assert.equal(engine(owned), 900);
    ended.return?.(undefined);
    assert.equal(engine(owned), 0);
    assert.throws(() => [...connection.prepare('INSERT INTO t(id) VALUES (?) RETURNING id').iterate([1])], /UNIQUE/);
    assert.equal(engine(owned), 0);
    connection.prepare('PRAGMA wal_checkpoint(PASSIVE)').all([]);
    assert.equal(engine(owned), 0);
    const reading = connection.prepare('SELECT who FROM t').iterate([]);
    reading.next();
    assert.equal(engine(owned), 0);
    reading.return?.(undefined);
  }
  finally { connection.close(); }
  const lent = new DatabaseSync(file);
  lent.exec('PRAGMA busy_timeout = 321');
  const borrowed = adaptNodeDatabase(lent);
  try {
    borrowed.exec('BEGIN');
    borrowed.exec('COMMIT');
    assert.equal(engine(lent), 321);
    assert.deepEqual({ ...borrowed.prepare('PRAGMA busy_timeout').get([]) }, { timeout: 321 });
  }
  finally { borrowed.close(); }
}));

it('a script of several statements outside a transaction is not retried: the engine waits for it', native, () => withFile(async (file) => {
  const connection = await nodeDriver().open(file, { timeout: 2000 });
  try {
    const holder = await child(HOLDER, [file, '300'], 'held');
    connection.exec("INSERT INTO t(who) VALUES ('one'); INSERT INTO t(who) VALUES ('two')");
    await holder.exited;
    assert.deepEqual(connection.prepare('SELECT who FROM t ORDER BY id').all([]).map((row) => row.who), ['one', 'two']);
  }
  finally { connection.close(); }
}));

for (const resolution of [0, 16]) it(`a writer that writes now and then beside two at full rate gets every write through in a bounded time (${resolution ? 'coarse' : 'native'} sleep clock)`, native, (t) => withFile(async (file) => {
  if (resolution) {
    const atomicWait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (buffer, index, value, timeout) => atomicWait(buffer, index, value, Math.max(timeout, resolution)));
  }
  const writers = [await child(WRITER, [file, String(resolution)], 'ready'), await child(WRITER, [file, String(resolution)], 'ready')];
  const connection = await nodeDriver().open(file, { timeout: 5000 });
  const insert = connection.prepare('INSERT INTO t(who) VALUES (?)');
  /** @type {number[]} */
  const waits = [];
  // Process startup and connection setup must not consume the contention window.
  const until = Date.now() + 4000;
  for (const writer of writers) writer.start(until);
  try {
    while (Date.now() < until - 200) {
      const started = Date.now();
      insert.run(['rare']);
      waits.push(Date.now() - started);
      await delay(100);
    }
  }
  finally {
    await Promise.all(writers.map((writer) => writer.exited));
  }
  try {
    assert.ok(waits.length >= 10, `the rare writer wrote ${waits.length} times`);
    const longest = Math.max(...waits);
    assert.ok(longest < 1000, `the rare writer's longest wait was ${longest} ms (waits: ${waits.join(', ')})`);
    // and neither full-rate writer starves the other
    const wrote = writers.map((writer) => Number(/wrote (\d+)/.exec(writer.output())?.[1] ?? 0));
    assert.ok(Math.min(...wrote) * 4 > Math.max(...wrote), `the full-rate writers' shares: ${wrote}`);
    assert.equal(count(connection), waits.length + wrote[0] + wrote[1], 'every acknowledged write is on the file');
  }
  finally { connection.close(); }
}));

it('a prepared busy_timeout statement sets and reads the binding\'s wait through every method a statement has', native, () => withFile(async (file) => {
  const connection = await nodeDriver().open(file, { timeout: 2000 });
  try {
    const read = () => ({ ...connection.prepare('PRAGMA busy_timeout').get([]) });
    // each method of the setting sets the wait once, and answers nothing
    const set = (/** @type {number} */ ms) => connection.prepare(`PRAGMA busy_timeout = ${ms}`);
    set(110).run([]);
    assert.deepEqual(read(), { timeout: 110 });
    assert.equal(set(120).get([]), undefined);
    assert.deepEqual(read(), { timeout: 120 });
    assert.deepEqual(set(130).all([]), []);
    assert.deepEqual(read(), { timeout: 130 });
    assert.deepEqual([...set(140).iterate([])], []);
    assert.deepEqual(read(), { timeout: 140 });
    // the read answers the wait through every method, and runs as a no-op
    const reading = connection.prepare('PRAGMA busy_timeout');
    assert.deepEqual({ changes: reading.run([]).changes }, { changes: 0 });
    assert.deepEqual(reading.all([]).map((/** @type {any} */ row) => ({ ...row })), [{ timeout: 140 }]);
    assert.deepEqual([...reading.iterate([])].map((/** @type {any} */ row) => ({ ...row })), [{ timeout: 140 }]);
  }
  finally { connection.close(); }
}));

it('a fresh open reading the schema and a cursor\'s first step wait out a lock that shuts readers out', native, async () => {
  const { dbPath: file, cleanup } = tempDbPath();
  const setup = new DatabaseSync(file);
  setup.exec("PRAGMA journal_mode = delete; CREATE TABLE t(id INTEGER PRIMARY KEY, who TEXT); INSERT INTO t(who) VALUES ('first')");
  setup.close();
  try {
    // the open's first preparation reads the schema under the holder's lock
    let holder = await child(EXCLUDER, [file, '300'], 'held');
    let started = Date.now();
    const connection = await nodeDriver().open(file, { timeout: 2000 });
    try {
      assert.ok(Date.now() - started >= 200, 'the open waited for the lock');
      await holder.exited;
      const select = connection.prepare('SELECT who FROM t');
      holder = await child(EXCLUDER, [file, '300'], 'held');
      started = Date.now();
      assert.deepEqual([...select.iterate([])].map((/** @type {any} */ row) => row.who), ['first']);
      assert.ok(Date.now() - started >= 200, 'the cursor\'s first step waited for the lock');
      await holder.exited;
      // a cursor over a column that can hold a large integer steps the same way
      const ids = connection.prepare('SELECT id FROM t');
      holder = await child(EXCLUDER, [file, '300'], 'held');
      started = Date.now();
      assert.deepEqual([...ids.iterate([])].map((/** @type {any} */ row) => row.id), [1]);
      assert.ok(Date.now() - started >= 200, 'the decoding cursor\'s first step waited for the lock');
      await holder.exited;
      // a cursor left after its first row ends without another step
      const cursor = select.iterate([]);
      assert.equal(cursor.next().value.who, 'first');
      assert.equal(cursor.return?.(undefined)?.done, true);
      assert.equal(cursor.next().done, true);
    }
    finally { connection.close(); }
  }
  finally { cleanup(); }
});

it('a write whose commit a reader refuses is retried whole and lands once; a cursor that writes waits to its last step', native, async () => {
  const { dbPath: file, cleanup } = tempDbPath();
  const setup = new DatabaseSync(file);
  setup.exec('PRAGMA journal_mode = delete; CREATE TABLE t(id INTEGER PRIMARY KEY, who TEXT)');
  setup.close();
  try {
    const connection = await nodeDriver().open(file, { timeout: 2000 });
    try {
      // a rollback journal's commit needs every reader gone
      let holder = await child(READER, [file, '300'], 'held');
      let started = Date.now();
      connection.prepare('INSERT INTO t(who) VALUES (?)').run(['statement']);
      assert.ok(Date.now() - started >= 200, 'the write waited for the reader');
      await holder.exited;
      assert.equal(count(connection), 1, 'the refused commit left nothing, and the retry wrote once');
      // a cursor that writes commits at its last step, after its rows
      holder = await child(READER, [file, '300'], 'held');
      started = Date.now();
      const rows = [...connection.prepare('INSERT INTO t(who) VALUES (?) RETURNING who').iterate(['cursor'])];
      assert.ok(Date.now() - started >= 200, 'the cursor waited for the reader at its commit');
      assert.deepEqual(rows.map((/** @type {any} */ row) => row.who), ['cursor']);
      await holder.exited;
      assert.equal(count(connection), 2);
      // and the binding waits for the next statement as before
      holder = await child(HOLDER, [file, '300'], 'held');
      started = Date.now();
      connection.prepare('INSERT INTO t(who) VALUES (?)').run(['after']);
      assert.ok(Date.now() - started >= 200, 'the next write waited for the lock');
      await holder.exited;
      // a writing cursor ended early, or failing, leaves the binding's wait as it was
      const ended = connection.prepare('INSERT INTO t(who) VALUES (?) RETURNING id').iterate(['ended']);
      assert.equal(typeof ended.next().value.id, 'number');
      assert.equal(ended.return?.(undefined)?.done, true);
      assert.throws(() => [...connection.prepare('INSERT INTO t(id) VALUES (?) RETURNING id').iterate([1])],
        /UNIQUE/);
      assert.deepEqual({ ...connection.prepare('PRAGMA busy_timeout').get([]) }, { timeout: 2000 });
    }
    finally { connection.close(); }
  }
  finally { cleanup(); }
});

it('a checkpoint that waits for readers waits under the engine, and answers busy only past the wait', native, () => withFile(async (file) => {
  const connection = await nodeDriver().open(file, { timeout: 2000 });
  try {
    connection.prepare('INSERT INTO t(who) VALUES (?)').run(['logged']);
    let holder = await child(READER, [file, '300'], 'held');
    let started = Date.now();
    const [row] = connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all([]);
    assert.ok(Date.now() - started >= 200, 'the checkpoint waited for the reader');
    assert.equal(Number(row.busy), 0);
    await holder.exited;
    connection.prepare('INSERT INTO t(who) VALUES (?)').run(['logged again']);
    connection.exec('PRAGMA busy_timeout = 200');
    holder = await child(READER, [file, '3000'], 'held');
    started = Date.now();
    const cursor = connection.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').iterate([]);
    assert.equal(Number(cursor.next().value.busy), 1, 'busy past the wait');
    assert.ok(Date.now() - started >= 150, 'and only after the wait');
    assert.equal(cursor.next().done, true);
    holder.kill();
    await holder.exited;
  }
  finally { connection.close(); }
}));
