//@ts-check
/**
 * @file `jaren-db introspect --model <model>` reads the tables that model's
 * store owns against the CHECKs it declares there, as the store's own
 * `introspect()` reads them: an enum or interval CHECK the model does not
 * declare is an `unmapped-constraint` line on standard error, not a
 * declaration in the printed model, which equals what `store.introspect()`
 * answers over the same tables. Without `--model` the command reads the
 * CHECK as the declaration it spells. It reads a database the open refuses,
 * and changes nothing. A model it cannot read or plan is refused as `status`
 * refuses it, exit 1. SQLite always; PostgreSQL through `--driver` where
 * `JAREN_PG_URL` names a server.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { sqliteTriggers } from '@jarenjs/db/trigger-rules';
import { removeTempDirectory } from './helpers.js';

const url = process.env.JAREN_PG_URL;
const CLI = resolve('packages/db/src/cli.js');
const DRIVER = resolve('test/db/fixtures/cli-postgres-driver.mjs');
const window = { type: 'object', properties: { start: { type: 'integer' }, end: { type: 'integer' } } };
const MODEL = { $model: '0.1',
  collections: { wins: { schema: { type: 'object', properties: { w: window } }, identity: 'integer',
    indexes: [{ name: 'w_start', path: '$.w.start' }, { name: 'w_end', path: '$.w.end' }] } },
  entities: { E: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, kind: { type: 'string' },
    status: { type: 'string', enum: ['a', 'b'] } } } } } };
/** The same collection declaring its `w` interval: the CHECK it plans is the one added behind a store's back. */
const DONOR = { $model: '0.1', collections: { wins: { ...MODEL.collections.wins,
  schema: { type: 'object', properties: { w: { ...window, required: ['start', 'end'] } } }, intervals: [{ name: 'w', path: '$.w' }] } } };
/** A collection whose index calls the host's `lower`, which the command line cannot pass. */
const EXPRESSED = { $model: '0.1', collections: { c: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, tag: { type: 'string' } } },
  indexes: [{ name: 'by_tag', expression: { call: 'lower', args: [{ member: '$.tag' }] } }] } } };
/** An application's table beside the store's, with a trigger the SQLite reader reads back as a rule. */
const APPLICATION = `CREATE TABLE owner(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER PRIMARY KEY, ref INTEGER NOT NULL);
  CREATE TRIGGER child_ref BEFORE INSERT ON child WHEN NOT EXISTS (SELECT 1 FROM owner WHERE id = NEW.ref)
  BEGIN SELECT RAISE(ABORT, 'no parent'); END`;
const NOT_DECLARED = 'a CHECK the store\'s own model does not declare: it is not read back as a declaration';

/** The report as the command prints it. @param {any[]} report */
const lines = (report) => report.map((row) => `${row.code} ${row.object}: ${row.detail}`
  + `${row.reason === undefined || row.detail.includes(row.reason) ? '' : ` (${row.reason})`}\n`).join('');
/** The unmapped-constraint lines of a command's standard error. @param {string} stderr */
const unmapped = (stderr) => stderr.split('\n').filter((line) => line.startsWith('unmapped-constraint '));

/** A directory holding the model files, and a CLI runner in it. @param {(work: any) => Promise<void>} fn */
async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'jaren-db-cli-introspect-model-'));
  const file = (/** @type {string} */ name) => join(dir, name);
  try {
    writeFileSync(file('model.json'), JSON.stringify(MODEL));
    writeFileSync(file('expressed.json'), JSON.stringify(EXPRESSED));
    /** @param {string[]} args @param {Record<string, string>} [env] */
    const run = (args, env = {}) => {
      const result = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', CLI, ...args],
        { encoding: 'utf8', cwd: dir, input: '', timeout: 60000, env: { ...process.env, FORCE_COLOR: '0', ...env } });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    await fn({ file, run });
  }
  finally { removeTempDirectory(dir); }
}

describe('jaren-db introspect --model on SQLite', () => {
  it('answers what store.introspect() answers over a table rebuilt with CHECKs the model does not declare, with and without --triggers', () =>
    withDir(async ({ file, run }) => {
      const store = await openStore(MODEL, { driver: nodeDriver(), path: file('app.db') });
      let own, ownTriggers;
      try {
        const raw = new DatabaseSync(file('app.db'));
        try {
          const { sql } = /** @type {any} */ (raw.prepare('SELECT sql FROM sqlite_master WHERE name = \'E\'').get());
          raw.exec(`DROP TABLE "E"; ${String(sql).replace(/\)(\s*STRICT)?\s*$/, (_, strict) =>
            `, CONSTRAINT kind_enum CHECK ("kind" IN ('x', 'y')), CONSTRAINT status_narrow CHECK ("status" IN ('a')))${strict ?? ''}`)}; ${APPLICATION}`);
        }
        finally { raw.close(); }
        own = await store.introspect();
        ownTriggers = await store.introspect({ triggers: sqliteTriggers });
      }
      finally { await store.close(); }
      const bytes = () => createHash('sha256').update(readFileSync(file('app.db'))).digest('hex');
      const before = bytes();
      const read = run(['introspect', '--store', 'app.db', '--model', 'model.json']);
      assert.deepEqual(read, { status: 0, stdout: `${JSON.stringify(own.model, null, 2)}\n`, stderr: lines(own.report) });
      assert.deepEqual(unmapped(read.stderr), [`unmapped-constraint E.kind_enum: ${NOT_DECLARED}`, `unmapped-constraint E.status_narrow: ${NOT_DECLARED}`]);
      assert.deepEqual(JSON.parse(read.stdout).entities.E.schema.properties.kind, { type: 'string' });
      const triggers = run(['introspect', '--store', 'app.db', '--model', 'model.json', '--triggers']);
      assert.deepEqual(triggers, { status: 0, stdout: `${JSON.stringify(ownTriggers.model, null, 2)}\n`, stderr: lines(ownTriggers.report) });
      assert.deepEqual(JSON.parse(triggers.stdout).entities.child.invariants.map((/** @type {any} */ rule) => rule.name), ['child_ref']);
      assert.equal(unmapped(triggers.stderr).length, 2);
      // without the model, the CHECKs are what the table declares
      const bare = run(['introspect', '--store', 'app.db']);
      assert.equal(bare.status, 0, bare.stderr);
      assert.deepEqual([JSON.parse(bare.stdout).entities.E.schema.properties.kind, JSON.parse(bare.stdout).entities.E.schema.properties.status,
        unmapped(bare.stderr)], [{ type: 'string', enum: ['x', 'y'] }, { type: 'string', enum: ['a'] }, []]);
      assert.equal(bytes(), before);
      // a database the open refuses: the command reads it all the same
      await assert.rejects(openStore(MODEL, { driver: nodeDriver(), path: file('app.db') }), { code: 'JD0002' });
    }));

  it('refuses a model it cannot read or plan as status refuses it, exit 1, printing no model', () => withDir(async ({ file, run }) => {
    await (await openStore(MODEL, { driver: nodeDriver(), path: file('app.db') })).close();
    for (const model of ['missing.json', 'expressed.json']) {
      const read = run(['introspect', '--store', 'app.db', '--model', model]);
      const status = run(['status', '--store', 'app.db', '--model', model]);
      assert.deepEqual([read.status, read.stdout, read.stderr], [1, '', status.stderr], model);
      assert.equal(status.status, 1);
    }
    assert.match(run(['introspect', '--store', 'app.db', '--model', 'missing.json']).stderr, /^jaren-db: cannot read model 'missing\.json': /);
    assert.match(run(['introspect', '--store', 'app.db', '--model', 'expressed.json']).stderr,
      /^jaren-db: JD0004: the index expression names the function 'lower', which this store was not given/);
  }));
});

describe('jaren-db introspect --model on PostgreSQL through --driver', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  it('answers what store.introspect() answers over a store CHECKs were added to behind its back', () => withDir(async ({ run }) => {
    const { default: pg } = await import('pg');
    const { postgresDriver } = await import('@jarenjs/db/postgres');
    // the open store's client and one for the edits behind its back; idle, they close before a command's own two open
    const pool = new pg.Pool({ connectionString: url, max: 2, idleTimeoutMillis: 1 });
    const schema = `jaren_cli_introspect_model_${process.pid}`;
    const donor = `${schema}_donor`;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"; CREATE SCHEMA "${donor}"`);
      await (await openStore(DONOR, { driver: postgresDriver(pool, { schema: donor }) })).close();
      const { rows: [{ interval }] } = await pool.query('SELECT pg_get_constraintdef(oid) AS interval FROM pg_constraint '
        + 'WHERE conname = \'w_interval\' AND connamespace = $1::regnamespace', [donor]);
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
      let own;
      try {
        await pool.query(`ALTER TABLE "${schema}"."E" ADD CONSTRAINT kind_enum CHECK (kind IN ('x', 'y')); `
          + `ALTER TABLE "${schema}"."E" ADD CONSTRAINT status_narrow CHECK (status IN ('a')); `
          + `ALTER TABLE "${schema}".wins ADD CONSTRAINT w_interval ${interval}`);
        own = await store.introspect();
      }
      finally { await store.close(); }
      const env = { JAREN_PG_URL: /** @type {string} */ (url), JAREN_CLI_SCHEMA: schema };
      const read = run(['introspect', '--store', schema, '--driver', DRIVER, '--model', 'model.json'], env);
      assert.deepEqual(read, { status: 0, stdout: `${JSON.stringify(own.model, null, 2)}\n`, stderr: lines(own.report) });
      assert.deepEqual(unmapped(read.stderr), [`unmapped-constraint E.kind_enum: ${NOT_DECLARED}`,
        `unmapped-constraint E.status_narrow: ${NOT_DECLARED}`, `unmapped-constraint wins.w_interval: ${NOT_DECLARED}`]);
      const bare = run(['introspect', '--store', schema, '--driver', DRIVER], env);
      assert.equal(bare.status, 0, bare.stderr);
      const derived = JSON.parse(bare.stdout);
      assert.deepEqual([derived.entities.E.schema.properties.kind, derived.collections.wins.intervals, unmapped(bare.stderr)],
        [{ type: 'string', enum: ['x', 'y'] }, [{ name: 'w', path: '$.w' }], []]);
      // a model it cannot plan, as status refuses it through the same driver
      const refused = run(['introspect', '--store', schema, '--driver', DRIVER, '--model', 'expressed.json'], env);
      const status = run(['status', '--store', schema, '--driver', DRIVER, '--model', 'expressed.json'], env);
      assert.deepEqual([refused.status, refused.stdout, refused.stderr, status.status], [1, '', status.stderr, 1]);
      assert.match(refused.stderr, /^jaren-db: JD0004: the index expression names the function 'lower', which this store was not given/);
    }
    finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP SCHEMA IF EXISTS "${donor}" CASCADE`);
      await pool.end();
    }
  }));
});
