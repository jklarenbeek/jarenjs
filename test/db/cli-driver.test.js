//@ts-check
/**
 * @file `jaren-db --driver <module>` without a server: a `--store` that is a
 * postgres:// URL is refused by name (JD0003) by every command that reads a
 * store, without `--driver` and with it, never echoing the URL (it can carry
 * a password) and creating nothing; a module that cannot be imported, or
 * exports no PostgreSQL driver, is refused by name (JD0003, exit 1); the
 * module's `driver` export, else its default one, is the driver the command
 * opens `--store` with; `plan --driver` without `--store` renders for that
 * driver's dialect; and the commands that read no store refuse the flag.
 * `apply --shadow-driver <module>` follows the same rules, and needs
 * `--driver`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { planModelMigration, sqliteDialect } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';
import { removeTempDirectory } from './helpers.js';

const CLI = resolve('packages/db/src/cli.js');
const DRIVER = resolve('test/db/fixtures/cli-postgres-driver.mjs');
const URL = 'postgres://app:secret@127.0.0.1:1/app';
const FROM = { $model: '0.1', collections: { items: { key: '/id', schema: { type: 'object' } } } };
const TO = { $model: '0.1', collections: { items: { key: '/id', schema: { type: 'object' }, indexes: [{ name: 'by_name', path: '$.name' }] } } };
const WITHOUT = 'jaren-db: JD0003: --store names a PostgreSQL server, which jaren-db reaches only through --driver <module>, a module '
  + 'exporting postgresDriver(pool, { schema }) over the host\'s client; --store then names the schema\n';
const WITH = 'jaren-db: JD0003: with --driver, --store names the schema the module\'s driver opens (or :memory: for the one it '
  + 'names), not a PostgreSQL server: the module\'s pool holds the connection\n';
const NO_DRIVER = (/** @type {string} */ specifier) => `jaren-db: JD0003: --driver '${specifier}' exports no PostgreSQL driver — its default or `
  + '\'driver\' export is what postgresDriver(pool, { schema }) from @jarenjs/db/postgres answers over the host\'s client\n';

/** A working directory with the model files and the modules the cases import. @param {(work: any) => void} fn */
function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'jaren-db-cli-driver-'));
  try {
    const files = {
      'from.json': JSON.stringify(FROM), 'to.json': JSON.stringify(TO), 'observed.json': '{}',
      'number.mjs': 'export default 42;\n',
      'empty.mjs': 'export const driver = {};\n',
      'sqlite.mjs': 'export default { name: \'node\', dialect: { name: \'sqlite\' }, open: async () => { throw new Error(\'opened\'); } };\n',
      'throws.mjs': 'throw new Error(\'the host module failed\');\n',
      // a named export is taken before the default one, and is opened with --store as written
      'named.mjs': 'export const driver = { name: \'postgres\', dialect: { name: \'postgres\' }, '
        + 'open: async (path) => { throw new Error(`opened \'${path}\'`); } };\nexport default 42;\n',
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    /** @param {string[]} args @param {Record<string, string>} [env] */
    const run = (args, env = {}) => {
      const result = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', CLI, ...args],
        { encoding: 'utf8', cwd: dir, input: '', timeout: 30000, env: { ...process.env, FORCE_COLOR: '0', ...env } });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    fn({ dir, run, listing: () => readdirSync(dir).sort() });
  }
  finally { removeTempDirectory(dir); }
}

/** Every command that reads --store, and the exit a misuse of its command line answers. */
const READERS = /** @type {[string[], number][]} */ ([
  [['status', '--model', 'to.json'], 1], [['check', '--model', 'to.json'], 1],
  [['plan', '--from', 'from.json', '--to', 'to.json'], 1], [['plan', '--model', 'to.json', '--upgrade-columns'], 1],
  [['plan', '--model', 'to.json', '--upgrade-programs'], 1],
  [['apply', '--baseline', 'from.json', '--migrations', '.'], 1], [['apply', '--baseline', 'from.json', '--migrations', '.', '--dry-run'], 1],
  [['history'], 2], [['introspect'], 2],
  [['adopt-history', '--migrations', '.', '--observed', 'observed.json', '--model', 'to.json', '--yes'], 2],
]);

describe('jaren-db --driver', () => {
  it('a postgres:// --store is refused by name without --driver and with it, naming no credential and creating nothing', () => withDir(({ run, listing }) => {
    const before = listing();
    for (const [args, misuse] of READERS) {
      assert.deepEqual(run([...args, '--store', URL]), { status: misuse, stdout: '', stderr: WITHOUT }, args.join(' '));
      assert.deepEqual(run([...args, '--store', URL, '--driver', 'number.mjs']), { status: misuse, stdout: '', stderr: WITH }, args.join(' '));
    }
    for (const store of [URL.replace('postgres', 'postgresql'), URL.toUpperCase()])
      assert.deepEqual(run(['history', '--store', store]), { status: 2, stdout: '', stderr: WITHOUT }, store);
    assert.deepEqual(listing(), before);
  }));

  it('a module that cannot be imported, or exports no PostgreSQL driver, is refused by name', () => withDir(({ run }) => {
    for (const [args] of READERS) {
      const missing = run([...args, '--store', 'app', '--driver', './missing.mjs']);
      assert.equal(missing.status, 1, args.join(' '));
      assert.ok(missing.stderr.startsWith('jaren-db: JD0003: --driver \'./missing.mjs\' cannot be imported: '), missing.stderr);
      assert.deepEqual(run([...args, '--store', 'app', '--driver', 'number.mjs']), { status: 1, stdout: '', stderr: NO_DRIVER('number.mjs') }, args.join(' '));
    }
    for (const module of ['empty.mjs', 'sqlite.mjs', '@jarenjs/db/postgres'])
      assert.deepEqual(run(['history', '--store', 'app', '--driver', module]), { status: 1, stdout: '', stderr: NO_DRIVER(module) }, module);
    assert.deepEqual(run(['history', '--store', 'app', '--driver', 'throws.mjs']), { status: 1, stdout: '',
      stderr: 'jaren-db: JD0003: --driver \'throws.mjs\' cannot be imported: the host module failed\n' });
    // a bare specifier that resolves nowhere is a module that cannot be imported
    const bare = run(['history', '--store', 'app', '--driver', 'no-such-driver-package']);
    assert.equal(bare.status, 1);
    assert.ok(bare.stderr.startsWith('jaren-db: JD0003: --driver \'no-such-driver-package\' cannot be imported: '), bare.stderr);
  }));

  it('the module\'s driver export is opened with --store as written', () => withDir(({ run, dir }) => {
    assert.deepEqual(run(['introspect', '--store', 'app', '--driver', 'named.mjs']), { status: 1, stdout: '', stderr: 'jaren-db: opened \'app\'\n' });
    assert.deepEqual(run(['plan', '--model', 'to.json', '--store', 'app', '--upgrade-columns', '--driver', join(dir, 'named.mjs')]),
      { status: 1, stdout: '', stderr: 'jaren-db: opened \'app\'\n' });
  }));

  it('plan --driver without --store renders for the driver\'s dialect, and ends with the pool it never used', () => withDir(({ run }) => {
    const planned = run(['plan', '--from', 'from.json', '--to', 'to.json', '--id', 'm1', '--driver', DRIVER], { JAREN_CLI_SCHEMA: 'app' });
    assert.equal(planned.status, 0, planned.stderr);
    const dialect = postgresDriver({ connect: () => null }, { schema: 'app' }).dialect;
    const expected = planModelMigration(FROM, TO, { dialect, id: 'm1' }).migration;
    assert.equal(planned.stdout, `${JSON.stringify(expected, null, 2)}\n`);
    const sqlite = run(['plan', '--from', 'from.json', '--to', 'to.json', '--id', 'm1']);
    assert.equal(sqlite.stdout, `${JSON.stringify(planModelMigration(FROM, TO, { dialect: sqliteDialect, id: 'm1' }).migration, null, 2)}\n`);
    assert.notEqual(planned.stdout, sqlite.stdout);
  }));

  it('apply --shadow-driver needs --driver, and is refused by name as --driver is; no other command takes it', () => withDir(({ run, listing }) => {
    const before = listing();
    const apply = ['apply', '--baseline', 'from.json', '--migrations', '.', '--yes'];
    for (const store of [':memory:', 'app.db'])
      assert.deepEqual(run([...apply, '--store', store, '--shadow-driver', DRIVER]), { status: 1, stdout: '',
        stderr: 'jaren-db: JD0003: --shadow-driver needs --driver: it names where a PostgreSQL store\'s pending work replays first, '
          + 'and a SQLite store\'s shadow is the runner\'s own private database\n' }, store);
    const served = [...apply, '--store', 'app', '--driver', DRIVER];
    const env = { JAREN_CLI_SCHEMA: 'app' };
    const missing = run([...served, '--shadow-driver', './missing.mjs'], env);
    assert.equal(missing.status, 1);
    assert.ok(missing.stderr.startsWith('jaren-db: JD0003: --shadow-driver \'./missing.mjs\' cannot be imported: '), missing.stderr);
    for (const module of ['number.mjs', 'sqlite.mjs'])
      assert.deepEqual(run([...served, '--shadow-driver', module], env), { status: 1, stdout: '',
        stderr: NO_DRIVER(module).replace('--driver', '--shadow-driver') }, module);
    assert.deepEqual(run(['status', '--model', 'to.json', '--store', 'app', '--driver', DRIVER, '--shadow-driver', DRIVER], env),
      { status: 1, stdout: '', stderr: 'jaren-db: status does not take \'--shadow-driver\'\n' });
    assert.deepEqual(run(['history', '--store', 'app', '--shadow-driver', DRIVER]), { status: 2, stdout: '', stderr: 'jaren-db: history does not take \'--shadow-driver\'\n' });
    assert.deepEqual(run([...served, '--shadow-driver']), { status: 1, stdout: '', stderr: 'jaren-db: --shadow-driver needs a value\n' });
    assert.deepEqual(listing(), before);
  }));

  it('the commands that read no store refuse --driver, and --driver needs a value', () => withDir(({ run }) => {
    assert.deepEqual(run(['shape', '--model', 'to.json', '--driver', DRIVER]), { status: 1, stdout: '', stderr: 'jaren-db: shape does not take \'--driver\'\n' });
    assert.deepEqual(run(['snapshot', '--model', 'to.json', '--driver', DRIVER]), { status: 1, stdout: '', stderr: 'jaren-db: snapshot does not take \'--driver\'\n' });
    assert.deepEqual(run(['documents', '--migrations', '.', '--in', 'from.json', '--check', '--driver', DRIVER]),
      { status: 2, stdout: '', stderr: 'jaren-db: documents does not take \'--driver\'\n' });
    assert.deepEqual(run(['status', '--model', 'to.json', '--store', 'app', '--driver']), { status: 1, stdout: '', stderr: 'jaren-db: --driver needs a value\n' });
    assert.deepEqual(run(['history', '--store', 'app', '--driver']), { status: 2, stdout: '', stderr: 'jaren-db: --driver needs a value\n' });
    assert.match(run(['--help']).stdout, /^--driver <module> reaches a PostgreSQL store/m);
    assert.match(run(['--help']).stdout, /^--shadow-driver <module> is where apply replays pending work first/m);
  }));
});
