//@ts-check
/** Required live-server gate: an absent endpoint or skipped case is a failure. */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('../', import.meta.url));
const url = process.env.JAREN_PG_URL;
if (!url) {
  console.error('PostgreSQL qualification requires JAREN_PG_URL; no live coverage was run.');
  process.exit(1);
}
const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
try {
  await client.connect();
  const row = (await client.query(`SELECT current_setting('server_version') AS version,
    current_setting('server_version_num') AS version_num, current_setting('fsync') AS fsync,
    current_setting('full_page_writes') AS full_page_writes,
    current_setting('synchronous_commit') AS synchronous_commit`)).rows[0];
  const major = Math.floor(Number(row.version_num) / 10000);
  if (![16, 17, 18].includes(major)
    || (process.env.JAREN_PG_MAJOR && major !== Number(process.env.JAREN_PG_MAJOR)))
    throw new Error('the PostgreSQL server is outside the selected qualification matrix');
  if (process.env.JAREN_PG_DURABLE === '1'
    && [row.fsync, row.full_page_writes, row.synchronous_commit].some((value) => value !== 'on'))
    throw new Error('durable qualification requires fsync, full_page_writes and synchronous_commit on');
  const extensions = (await client.query(`SELECT e.extname, e.extversion, n.nspname AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname`)).rows;
  console.log(JSON.stringify({ postgres: row, extensions, node: process.version }));
}
finally { await client.end(); }
const testDirectory = new URL('../test/db/', import.meta.url);
// Portable host suites also contain live PostgreSQL cases. The required
// endpoint must exercise those, including migration identity suites whose
// shared host fixture owns the environment selection.
const files = readdirSync(testDirectory)
  .filter((name) => name.endsWith('.test.js') && (name.startsWith('postgres-') || name.startsWith('migration-identity-')
    || readFileSync(new URL(name, testDirectory), 'utf8').includes('JAREN_PG_URL'))).sort()
  .map((name) => `test/db/${name}`);
const result = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', '--test',
  '--test-isolation=none', '--test-timeout=120000', '--test-reporter=tap', ...files],
{ cwd: root, env: process.env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  // A test timeout cannot terminate a leaked client that keeps the child alive
  // after its cases finish. Bound the complete native gate as well — at about
  // twice what the whole suite takes (270 s on a hosted runner on 2026-10-16,
  // when a 300 s bound began to cut a healthy run short; 508-537 s per server
  // on eleven local cores on 2026-12-08, when 600 s cut a healthy run on eight).
  timeout: 1200000 });
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
// Setting the exit code lets asynchronous output pipes drain the complete
// assertion and summary; an immediate exit can hide the actual failure.
if (result.error || result.status !== 0) {
  console.error(`PostgreSQL test process failed (exit ${result.status}, signal ${result.signal ?? 'none'}).`);
  if (result.error) console.error(result.error);
  process.exitCode = 1;
}
else if (/# skipped [1-9]/.test(result.stdout)) {
  console.error('PostgreSQL qualification requires every selected case to run; skipped tests were reported.');
  process.exitCode = 1;
}
