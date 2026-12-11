// Under Bun, the busy wait of a handle the Bun binding opened: outside a
// transaction the binding retries what a busy file refused and the engine
// waits nothing, inside one the engine waits the whole of it, and a store
// that heeds a migration's notice reads it before a retry. The lock is held
// by a process of its own, since the wait holds this thread. One JSON line
// the spawning test reads.
import { openStore } from '@jarenjs/db';
import { adaptBunDatabase, bunDriver } from '@jarenjs/db/bun';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'jaren-busy-wait-'));
/** @type {Record<string, any>} */
const report = { runtime: typeof Bun === 'undefined' ? 'node' : 'bun' };
const program = join(directory, 'holder.mjs');
writeFileSync(program, `import { Database } from 'bun:sqlite';
const [, , file, begin, ms] = process.argv;
const db = new Database(file);
for (const sql of begin.split(';')) db.query(sql).all();
process.stdout.write('held\\n');
setTimeout(() => { db.run('COMMIT'); db.close(); process.exit(0); }, Number(ms));
`);
/** Hold a lock on `file` for `ms`: answers once it is held. */
const hold = async (file, begin, ms) => {
  const held = globalThis.Bun.spawn([process.execPath, program, file, begin, String(ms)], { stdout: 'pipe', stderr: 'inherit' });
  await held.stdout.getReader().read();
  return held;
};
/** How long `fn` took, and what it answered or the code it was refused. */
const timed = (fn) => {
  const started = Date.now();
  try { return { answer: fn(), ms: Date.now() - started }; }
  catch (error) { return { code: /** @type {any} */ (error).code, ms: Date.now() - started }; }
};
/** A file with one table under journal mode `mode`. */
const fileOf = (name, mode) => {
  const file = join(directory, `${name}.db`);
  const db = new Database(file);
  db.run(`PRAGMA journal_mode = ${mode}`);
  db.run("CREATE TABLE t(id INTEGER PRIMARY KEY, who TEXT); INSERT INTO t(who) VALUES ('first')");
  db.close();
  return file;
};
const WRITER = 'BEGIN IMMEDIATE';
const ALL = 'BEGIN EXCLUSIVE';
const READER = 'BEGIN;SELECT count(*) FROM t';

try {
  // what the engine is told
  const wal = fileOf('wal', 'wal');
  const owned = new Database(wal);
  const engine = (db) => db.prepare('PRAGMA busy_timeout').get().timeout;
  let asked = 0;
  const told = adaptBunDatabase(owned, { busyWait: 750, beforeBusyRetry: () => { if (++asked === 3) throw new Error('refused by the hook'); } });
  report.engine = [engine(owned)];
  told.exec('BEGIN');
  report.engine.push(engine(owned));
  told.exec('COMMIT');
  told.exec('PRAGMA busy_timeout = 900');
  report.engine.push(engine(owned), told.prepare('PRAGMA busy_timeout').get([]).timeout);
  const writing = told.prepare("INSERT INTO t(who) VALUES ('a'), ('b') RETURNING id").iterate([]);
  writing.next();
  report.engine.push(engine(owned));
  writing.return();
  report.engine.push(engine(owned));
  const asks = await hold(wal, WRITER, 400);
  try { told.prepare("INSERT INTO t(who) VALUES ('hooked')").run([]); }
  catch (error) { report.hook = [/** @type {any} */ (error).message, asked]; }
  await asks.exited;
  told.close();
  const lent = new Database(wal);
  lent.run('PRAGMA busy_timeout = 321');
  const borrowed = adaptBunDatabase(lent);
  borrowed.exec('BEGIN');
  borrowed.exec('COMMIT');
  report.lent = [engine(lent), borrowed.prepare('PRAGMA busy_timeout').get([]).timeout];
  borrowed.close();

  // what waits, and how long
  const connection = await bunDriver().open(wal, { timeout: 2000 });
  /** @type {Record<string, any>} */
  const waits = {};
  for (const [name, fn] of /** @type {[string, () => any][]} */ ([
    ['statement', () => connection.prepare("INSERT INTO t(who) VALUES ('statement')").run([]).changes],
    ['transaction', () => { connection.exec('BEGIN IMMEDIATE'); connection.exec('COMMIT'); return 1; }],
    ['script', () => { connection.exec("INSERT INTO t(who) VALUES ('s'); INSERT INTO t(who) VALUES ('s')"); return 1; }],
  ])) {
    const holder = await hold(wal, WRITER, 300);
    const { answer, ms } = timed(fn);
    waits[name] = [answer, ms >= 150];
    await holder.exited;
  }
  connection.exec('PRAGMA busy_timeout = 300');
  const long = await hold(wal, WRITER, 3000);
  const late = timed(() => connection.prepare("INSERT INTO t(who) VALUES ('late')").run([]));
  waits.late = [late.code, late.ms >= 250 && late.ms < 2500];
  long.kill();
  await long.exited;
  connection.close();

  // a rollback journal, where an exclusive lock keeps readers out too
  const rollback = fileOf('rollback', 'delete');
  let holder = await hold(rollback, ALL, 300);
  const opening = Date.now();
  const reader = await bunDriver().open(rollback, { timeout: 2000 });
  waits.open = Date.now() - opening >= 150;
  await holder.exited;
  const select = reader.prepare('SELECT who FROM t');
  for (const [name, fn] of /** @type {[string, () => any][]} */ ([
    ['get', () => select.get([]).who],
    ['all', () => select.all([]).length],
    ['cursor', () => [...select.iterate([])].map((row) => row.who)],
  ])) {
    holder = await hold(rollback, ALL, 300);
    const { answer, ms } = timed(fn);
    waits[name] = [answer, ms >= 150];
    await holder.exited;
  }
  // a commit a reader refuses is rolled back whole: its retry writes once
  holder = await hold(rollback, READER, 300);
  const commit = timed(() => reader.prepare("INSERT INTO t(who) VALUES ('once')").run([]).changes);
  await holder.exited;
  waits.commit = [commit.answer, commit.ms >= 150, reader.prepare("SELECT count(*) AS n FROM t WHERE who = 'once'").get([]).n];
  reader.close();
  report.waits = waits;

  // a store that heeds the notice is fenced during the wait
  const path = join(directory, 'store.db');
  const setup = new Database(path);
  setup.run('PRAGMA journal_mode = wal');
  setup.run('CREATE TABLE _jaren_fence (slot INTEGER PRIMARY KEY, epoch INTEGER, migrating_until INTEGER); INSERT INTO _jaren_fence VALUES (1, 0, 0)');
  const store = await openStore({ $model: '0.1', collections: { docs: {
    schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] } } },
  { driver: bunDriver(), path, busyTimeout: 5000, notice: { everyMs: 200 } });
  await store.collection('docs').get('none');
  setup.run(`UPDATE _jaren_fence SET epoch = 1, migrating_until = ${Date.now() + 60_000}`);
  holder = await hold(path, WRITER, 1500);
  const started = Date.now();
  const refused = await store.collection('docs').insert({ id: 'late' }).then(() => 'written', (error) => error.code);
  report.notice = [refused, Date.now() - started < 1300];
  await holder.exited;
  report.notice.push(setup.query('SELECT count(*) AS n FROM docs').get().n);
  setup.close();
  await store.close();
}
finally {
  rmSync(directory, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(report)}\n`);
