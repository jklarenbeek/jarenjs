//@ts-check
/**
 * The busy wait of a handle the Node binding opened: outside a transaction
 * the binding retries a statement a busy file refused after a random
 * 0-2 ms, until `busy_timeout` has passed, and the engine waits nothing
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

/** Writes back to back through the binding until argv[3] (epoch ms), then
 * says how many writes it made. */
const WRITER = `import { nodeDriver } from '@jarenjs/db/node';
const connection = await nodeDriver().open(process.argv[2], { timeout: 5000 });
const insert = connection.prepare('INSERT INTO t(who) VALUES (?)');
process.stdout.write('ready\\n');
let n = 0;
while (Date.now() < Number(process.argv[3])) { insert.run(['busy']); n++; }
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
  const proc = spawn(process.execPath, [program, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return { exited, output: () => stdout, kill: () => proc.kill('SIGKILL') };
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

it('a writer that writes now and then beside two at full rate gets every write through in a bounded time', native, () => withFile(async (file) => {
  const until = Date.now() + 1000 + 3000;
  const writers = [await child(WRITER, [file, String(until)], 'ready'), await child(WRITER, [file, String(until)], 'ready')];
  const connection = await nodeDriver().open(file, { timeout: 5000 });
  const insert = connection.prepare('INSERT INTO t(who) VALUES (?)');
  /** @type {number[]} */
  const waits = [];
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
