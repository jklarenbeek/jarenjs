//@ts-check
/**
 * Browser-only worker host: each message runs one step against an
 * OPFS SAH-pool database opened through `sqlite3Handle`, the documented
 * browser recipe, and answers with what it observed.
 */
import init from '@sqlite.org/sqlite-wasm';
import { sqlite3Handle } from '@jarenjs/db/wasm';

const ROWS = 2000;
const WIDTH = 1024;
/** @param {number} factor */
const blobOf = (factor) => `CAST(printf('%0*d', ${WIDTH}, id * ${factor}) AS BLOB)`;

/** Wait for the previous owner's access handles to be released. */
async function installPool(sqlite3, name) {
  for (let attempt = 0; ; attempt++) {
    try { return await sqlite3.installOpfsSAHPoolVfs({ name, forceReinitIfPreviouslyFailed: true }); } catch (error) {
      if (attempt >= 40) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 + attempt * 25));
    }
  }
}

/** Count the rows whose blob is exactly the one `factor` writes. */
function census(raw, factor) {
  return {
    rows: raw.prepare('SELECT count(*) AS n FROM t').get().n,
    matching: raw.prepare(`SELECT count(*) AS n FROM t WHERE v = ${blobOf(factor)}`).get().n,
    integrity: raw.prepare('PRAGMA integrity_check').all().map((row) => Object.values(row)[0]).join(';'),
  };
}

/** Fill t with ROWS rows of factor-1 blobs and commit. */
function seed(raw) {
  raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v BLOB)');
  raw.exec(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < ${ROWS})
    INSERT INTO t SELECT id, ${blobOf(1)} FROM n`);
}

/** Rewrite every row inside an open transaction small enough to spill. */
function spill(raw, begin) {
  raw.exec('PRAGMA cache_size = 1');
  raw.exec(begin);
  raw.exec(`UPDATE t SET v = ${blobOf(7)}`);
}

let sqlite3;
globalThis.onmessage = async ({ data }) => {
  try {
    sqlite3 ??= await init({ locateFile: () => data.wasmUrl, print: () => {}, printErr: () => {} });
    const pool = await installPool(sqlite3, data.pool);
    const handle = sqlite3Handle(sqlite3, { DbClass: pool.OpfsSAHPoolDb });
    if (data.step === 'crash') {
      const raw = handle.open(data.path);
      seed(raw);
      const before = census(raw, 1);
      spill(raw, 'BEGIN');
      globalThis.postMessage({ step: 'spilled', before, files: pool.getFileNames() });
      // hold the open transaction until the page terminates this worker
      const until = Date.now() + 10_000;
      while (Date.now() < until) { /* terminated mid-transaction */ }
      return;
    }
    if (data.step === 'reopen') {
      const files = pool.getFileNames();
      const raw = handle.open(data.path);
      let after;
      try { after = census(raw, 1); } catch (error) { after = { error: String(error?.message ?? error) }; }
      globalThis.postMessage({ step: 'reopened', files, after, journal: pool.getFileNames().some((name) => name.endsWith('-journal')) });
      return;
    }
    if (data.step === 'live') {
      const writer = handle.open(data.path);
      seed(writer);
      spill(writer, 'BEGIN IMMEDIATE');
      const spilled = pool.getFileNames().some((name) => name.endsWith('-journal'));
      // the same file under another spelling the pool resolves to it
      const reader = handle.open(data.path.slice(1));
      let read;
      try { read = reader.prepare('SELECT count(*) AS n FROM t').get().n; } catch (error) { read = String(error?.message ?? error); }
      writer.exec('COMMIT');
      const committed = census(writer, 7);
      reader.close();
      writer.close();
      const fresh = handle.open(data.path);
      const reopened = census(fresh, 7);
      fresh.close();
      globalThis.postMessage({ step: 'live', spilled, read, committed, reopened });
      return;
    }
    throw new Error(`unknown step ${data.step}`);
  } catch (error) {
    globalThis.postMessage({ step: 'error', error: String(error?.stack ?? error) });
  }
};
