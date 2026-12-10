//@ts-check
/**
 * @file `jaren-db` over a PostgreSQL store through `--driver <module>`: the
 * module exports the driver `postgresDriver(pool, { schema })` answers over
 * the host's own `pg` pool (test/db/fixtures/cli-postgres-driver.mjs), and
 * `--store` names the schema it opens. `plan` renders for that store's
 * dialect, with or without `--store`; `status`, `check`, `history`,
 * `introspect`, `apply` and `adopt-history` answer what the API answers
 * over the same driver, and the reading commands change nothing in the
 * schema's catalog or history. `apply --shadow-driver <module>` replays
 * pending work in a disposable schema of the host's
 * (test/db/fixtures/cli-postgres-shadow-driver.mjs) and applies it, the
 * history what `migrate` writes with the same shadow. Each command ends when it is done, though
 * the module's pool is never ended.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { introspectModel, migrate, migrationChecksum, migrationHistory, migrationStatus, openStore, planModelMigration,
  shapeHash } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';
import { storeTemporals } from '@jarenjs/db/temporals';
import { historyStatements } from '../../packages/db/src/migration-history.js';
import { removeTempDirectory } from './helpers.js';

const url = process.env.JAREN_PG_URL;
const CLI = resolve('packages/db/src/cli.js');
const DRIVER = resolve('test/db/fixtures/cli-postgres-driver.mjs');
const SHADOW = resolve('test/db/fixtures/cli-postgres-shadow-driver.mjs');
const item = (/** @type {Record<string, any>} */ extra) => ({ $model: '0.1', entities: { Item: { schema: { type: 'object',
  required: ['id', 'name'], properties: { id: { type: 'string', 'x-entity': { key: true } }, name: { type: 'string' }, ...extra } } } } });
const V1 = item({});
const V2 = item({ kind: { type: 'string' } });
/** A database rule, whose program status reads for its upgrade line over a second open. */
const RULED = { $model: '0.1', entities: { Ruled: { schema: { type: 'object', required: ['id'], properties: {
  id: { type: 'string', 'x-entity': { key: true } }, n: { type: 'number' } } },
invariants: [{ name: 'kept', on: ['update'], enforcement: 'database', assert: { $gt: ['$.old.n', -1] } }] } } };

describe('jaren-db over PostgreSQL through --driver', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let pool;
  let schemas = 0;
  before(async () => {
    const { default: pg } = await import('pg');
    // an idle client closes at once, so a command's own pools (two clients and a shadow's one) keep the server at three
    pool = new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 1 });
  });
  after(async () => { await pool?.end(); });

  /** A schema of this test's own holding a store at V1, the model files, and a CLI runner over the fixture module.
   * @param {(work: any) => Promise<void>} fn @param {{ create?: boolean }} [options] */
  async function withSchema(fn, { create = true } = {}) {
    const schema = `jaren_cli_${process.pid}_${++schemas}`;
    const shadow = `${schema}_shadow`;
    const dir = mkdtempSync(join(tmpdir(), 'jaren-db-cli-postgres-'));
    const file = (/** @type {string} */ name) => join(dir, name);
    const driver = () => postgresDriver(pool, { schema });
    try {
      writeFileSync(file('v1.json'), JSON.stringify(V1));
      writeFileSync(file('v2.json'), JSON.stringify(V2));
      writeFileSync(file('ruled.json'), JSON.stringify(RULED));
      mkdirSync(file('migrations'));
      if (create) {
        await pool.query(`CREATE SCHEMA "${schema}"`);
        await (await openStore(V1, { driver: driver(), path: schema })).close();
      }
      /** @param {string[]} args @param {Record<string, string>} [env] */
      const run = (args, env = {}) => {
        const result = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', CLI, ...args, '--driver', DRIVER],
          { encoding: 'utf8', cwd: dir, input: '', timeout: 60000,
            env: { ...process.env, JAREN_PG_URL: url, JAREN_CLI_SCHEMA: schema, JAREN_CLI_SHADOW_SCHEMA: shadow, FORCE_COLOR: '0', ...env } });
        // the fixture pool's idle client never times out, so a command that waited for it would never end
        assert.equal(result.signal, null, `${args.join(' ')} did not end: ${result.stderr}`);
        return { status: result.status, stdout: result.stdout, stderr: result.stderr };
      };
      /** The schema's catalog and history, as a read must leave them. */
      const catalog = async () => (await pool.query(`
        SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS entry
          FROM information_schema.columns WHERE table_schema = $1
        UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = $1
        UNION ALL SELECT 'constraint ' || c.conname || ' ' || pg_get_constraintdef(c.oid)
          FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1
        UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname = $1
        ORDER BY 1`, [schema])).rows.map((/** @type {any} */ row) => row.entry);
      const history = async () => (await pool.query(`SELECT to_regclass($1) AS t`, [`"${schema}"._jaren_migrations`])).rows[0].t === null ? null
        : (await pool.query(`SELECT id, from_hash, to_hash, checksum FROM "${schema}"._jaren_migrations ORDER BY id`)).rows;
      // a command that opened --store as a SQLite path would leave the file in the working directory
      const state = async () => ({ catalog: await catalog(), history: await history(), files: readdirSync(dir).sort() });
      await fn({ schema, shadow, file, run, driver, state });
    }
    finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
      removeTempDirectory(dir);
    }
  }

  /** The planned link with its draft transform deleted, as its author does for a pure widening. @param {string} text */
  const reviewed = (text) => { const migration = JSON.parse(text); migration.steps = migration.steps.filter((/** @type {any} */ step) => !step.draft); return migration; };

  it('plan renders for the store\'s dialect; status, check, a dry apply, history and introspect read it and change nothing, and apply proves it in the store\'s own schema', () => withSchema(async ({ schema, file, run, driver, state }) => {
    const expected = planModelMigration(V1, V2, { dialect: driver().dialect, id: '0001-kind' }).migration;
    const planned = run(['plan', '--from', file('v1.json'), '--to', file('v2.json'), '--store', schema, '--id', '0001-kind']);
    assert.equal(planned.status, 0, planned.stderr);
    assert.deepEqual(JSON.parse(planned.stdout), expected);
    assert.equal(expected.steps[0].sql, 'ALTER TABLE "Item" ADD COLUMN "kind" text COLLATE "C"');
    // without --store, the plan renders for the --driver's dialect all the same
    const unread = run(['plan', '--from', file('v1.json'), '--to', file('v2.json'), '--id', '0001-kind']);
    assert.equal(unread.stdout, planned.stdout);
    const migration = reviewed(planned.stdout);
    writeFileSync(file('migrations/0001.json'), JSON.stringify(migration));
    const chain = ['--migrations', file('migrations')];
    const held = await state();

    const status = run(['status', '--model', file('v2.json'), '--store', schema, ...chain]);
    assert.deepEqual(status, { status: 0, stdout: 'applied:  (none)\npending:  0001-kind\n', stderr: '' });
    assert.deepEqual(await migrationStatus({ driver: driver(), path: schema }, [migration], { model: V2 }),
      { applied: [], pending: ['0001-kind'], drift: null, upToDate: false, baseline: null });
    assert.deepEqual(run(['check', '--model', file('v2.json'), '--store', schema, ...chain]), { status: 1,
      stdout: 'applied:  (none)\npending:  0001-kind\n', stderr: 'jaren-db: 1 pending migration(s) — run jaren-db apply\n' });
    const apply = ['apply', '--store', schema, '--baseline', file('v1.json'), ...chain, '--model', file('v2.json')];
    assert.deepEqual(run([...apply, '--dry-run']), { status: 0, stderr: '',
      stdout: `pending: 0001-kind\n-- 0001-kind (${migration.from.slice(0, 8)} → ${migration.to.slice(0, 8)})\n  ${expected.steps[0].sql}\n` });

    const history = run(['history', '--store', schema]);
    assert.equal(history.status, 0, history.stderr);
    assert.deepEqual(JSON.parse(history.stdout), await migrationHistory({ driver: driver(), path: schema }));
    assert.equal(JSON.parse(history.stdout).dialect, 'postgres');

    const introspected = run(['introspect', '--store', schema]);
    const connection = await driver().open(schema, {});
    let derived;
    try { derived = await introspectModel(connection, { temporals: storeTemporals() }); }
    finally { await connection.close(); }
    assert.deepEqual({ status: introspected.status, stdout: introspected.stdout }, { status: 0, stdout: `${JSON.stringify(derived.model, null, 2)}\n` });
    assert.equal(introspected.stderr, derived.report.map((/** @type {any} */ row) => `${row.code} ${row.object}: ${row.detail}\n`).join(''));
    assert.deepEqual(await state(), held);

    // given no shadow, pending work replays first in a disposable namespace of
    // the store's own schema, which keeps nothing of it
    const applied = run([...apply, '--yes']);
    assert.equal(applied.status, 0, applied.stderr);
    const after = await state();
    assert.deepEqual(after.history?.map((/** @type {any} */ row) => row.id), ['0001-kind']);
    assert.deepEqual(after.catalog.filter((/** @type {string} */ entry) => entry.includes('shadow')), []);
  }));

  it('an applied store is in sync, an undeclared CHECK reads back as what it states, and plan --store verifies the from-model', () => withSchema(async ({ schema, file, run, driver, state }) => {
    const migration = reviewed(run(['plan', '--from', file('v1.json'), '--to', file('v2.json'), '--id', '0001-kind']).stdout);
    writeFileSync(file('migrations/0001.json'), JSON.stringify(migration));
    await migrate({ driver: driver(), path: schema }, [migration], { baseline: V1, model: V2, shadow: false });
    const chain = ['--migrations', file('migrations')];
    const held = await state();
    const synced = 'applied:  0001-kind\npending:  (none)\ndrift:    none — in sync\n';
    assert.deepEqual(run(['status', '--model', file('v2.json'), '--store', schema, ...chain]), { status: 0, stdout: synced, stderr: '' });
    assert.deepEqual(run(['check', '--model', file('v2.json'), '--store', schema, ...chain]), { status: 0, stdout: `${synced}in sync\n`, stderr: '' });
    assert.deepEqual(run(['apply', '--store', schema, '--baseline', file('v1.json'), ...chain, '--model', file('v2.json'), '--yes']),
      { status: 0, stdout: 'nothing to apply — up to date\n', stderr: '' });
    assert.deepEqual(run(['plan', '--from', file('v1.json'), '--to', file('v2.json'), '--store', schema]), { status: 1, stdout: '',
      stderr: 'jaren-db: the store does not match the from-model (entity \'Item\': 5 columns exist, the model declares 4; undeclared: \'kind\') — is this really the previous model?\n' });
    for (const flag of ['--upgrade-columns', '--upgrade-programs']) {
      const upgrade = run(['plan', '--model', file('v2.json'), '--store', schema, flag]);
      assert.equal(upgrade.status, 0, upgrade.stderr);
      assert.match(upgrade.stdout, new RegExp(`^no upgrade — the (tables|rule programs) of ${schema} `));
    }
    assert.deepEqual(await state(), held);

    // a CHECK behind the store's back: the open keeps it apart from the model, so status
    // answers as migrationStatus does, and introspect, which reads no model, reads what it states
    await pool.query(`ALTER TABLE "${schema}"."Item" ADD CONSTRAINT kind_enum CHECK (kind IN ('x', 'y'))`);
    assert.equal((await migrationStatus({ driver: driver(), path: schema }, [migration], { model: V2 })).drift, null);
    assert.deepEqual(run(['check', '--model', file('v2.json'), '--store', schema, ...chain]), { status: 0, stdout: `${synced}in sync\n`, stderr: '' });
    const introspected = run(['introspect', '--store', schema, '--triggers']);
    assert.equal(introspected.status, 0, introspected.stderr);
    assert.deepEqual(JSON.parse(introspected.stdout).entities.Item.schema.properties.kind, { type: 'string', enum: ['x', 'y'] });
  }));

  it('status reads a database rule\'s program over the same driver, and names no upgrade for one this release planned', () => withSchema(async ({ schema, file, run, driver, state }) => {
    await (await openStore(RULED, { driver: driver(), path: schema })).close();
    const held = await state();
    assert.deepEqual(run(['status', '--model', file('ruled.json'), '--store', schema]),
      { status: 0, stdout: 'applied:  (none)\npending:  (none)\ndrift:    none — in sync\n', stderr: '' });
    assert.deepEqual(await state(), held);
  }));

  it('apply --shadow-driver replays pending work in the host\'s disposable schema and applies it, as migrate does', () => withSchema(async ({ schema, shadow, file, run, driver, state }) => {
    const migration = reviewed(run(['plan', '--from', file('v1.json'), '--to', file('v2.json'), '--id', '0001-kind']).stdout);
    writeFileSync(file('migrations/0001.json'), JSON.stringify(migration));
    const apply = ['apply', '--store', schema, '--baseline', file('v1.json'), '--migrations', file('migrations'), '--model', file('v2.json'),
      '--shadow-driver', SHADOW];
    const tables = async (/** @type {string} */ name) => (await pool.query('SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY 1',
      [name])).rows.map((/** @type {any} */ row) => row.tablename);
    // the store's own schema is not a shadow: refused, nothing applied
    const held = await state();
    assert.deepEqual(run([...apply, '--yes'], { JAREN_CLI_SHADOW_SCHEMA: schema }), { status: 1,
      stdout: `pending: 0001-kind\n-- 0001-kind (${migration.from.slice(0, 8)} → ${migration.to.slice(0, 8)})\n  ${migration.steps[0].sql}\n`,
      stderr: 'jaren-db: JD0021: shadow replay requires independent database ownership\n' });
    assert.deepEqual(await state(), held);
    await pool.query(`CREATE SCHEMA "${shadow}"`);
    // a dry run replays nothing, in the shadow either
    assert.equal(run([...apply, '--dry-run']).status, 0);
    assert.deepEqual(await tables(shadow), []);
    const applied = run([...apply, '--yes']);
    assert.deepEqual(applied, { status: 0, stderr: '',
      stdout: `pending: 0001-kind\n-- 0001-kind (${migration.from.slice(0, 8)} → ${migration.to.slice(0, 8)})\n  ${migration.steps[0].sql}\napplied: 0001-kind\n` });
    assert.ok((await state()).catalog.includes(`column Item.kind text YES`));
    assert.deepEqual(run(['check', '--model', file('v2.json'), '--store', schema, '--migrations', file('migrations')]),
      { status: 0, stdout: 'applied:  0001-kind\npending:  (none)\ndrift:    none — in sync\nin sync\n', stderr: '' });
    // the shadow holds the replayed chain, so it is the host's to empty before the next apply with pending work
    assert.deepEqual(await tables(shadow), ['Item', '_jaren_migration_identity', '_jaren_migrations']);
    assert.deepEqual(run([...apply, '--yes']), { status: 0, stdout: 'nothing to apply — up to date\n', stderr: '' });

    // the same link through migrate with the same kind of shadow writes the same history
    const twin = `${schema}_twin`, twinShadow = `${schema}_twin_shadow`;
    const { default: pg } = await import('pg');
    const shadowPool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await pool.query(`CREATE SCHEMA "${twin}"; CREATE SCHEMA "${twinShadow}"`);
      const twinDriver = postgresDriver(pool, { schema: twin });
      await (await openStore(V1, { driver: twinDriver, path: twin })).close();
      await migrate({ driver: twinDriver, path: twin }, [migration], { baseline: V1, model: V2,
        shadowDriver: postgresDriver(shadowPool, { schema: twinShadow }) });
      const observed = JSON.parse(run(['history', '--store', schema]).stdout);
      const expected = await migrationHistory({ driver: twinDriver, path: twin });
      // the clock's reading is the one difference, in each row and in each receipt that copies it
      const clockless = (/** @type {any} */ history) => JSON.stringify(history).replace(/(applied_at[\\"]*:[\\"]*)[0-9]+/g, '$1T');
      assert.equal(clockless(observed), clockless(expected));
      assert.notEqual(clockless(observed), JSON.stringify(observed));
      assert.deepEqual(observed.history.rows.map((/** @type {any} */ row) => row.id), ['0001-kind']);
    }
    finally {
      await shadowPool.end();
      await pool.query(`DROP SCHEMA IF EXISTS "${twin}" CASCADE; DROP SCHEMA IF EXISTS "${twinShadow}" CASCADE`);
    }
    assert.deepEqual(await migrationHistory({ driver: driver(), path: schema }), JSON.parse(run(['history', '--store', schema]).stdout));

    // a second link meets the shadow the first left: refused by name, nothing applied
    const next = item({ kind: { type: 'string' }, size: { type: 'number' } });
    writeFileSync(file('v3.json'), JSON.stringify(next));
    const link = reviewed(run(['plan', '--from', file('v2.json'), '--to', file('v3.json'), '--id', '0002-size']).stdout);
    writeFileSync(file('migrations/0002.json'), JSON.stringify(link));
    const before = await state();
    const reused = run([...apply.map((arg) => (arg === file('v2.json') ? file('v3.json') : arg)), '--yes']);
    assert.equal(reused.status, 1);
    assert.ok(reused.stderr.endsWith('jaren-db: JD0022: shadow replay requires empty migration history and no identity metadata before and after its fixture\n'), reused.stderr);
    assert.deepEqual(await state(), before);
  }));

  it('adopt-history attests a legacy PostgreSQL history it observed, once', () => withSchema(async ({ schema, file, run, driver, state }) => {
    const document = { $migration: '0.1', id: '0001-reviewed', from: shapeHash(V1), to: shapeHash(V1),
      steps: [{ kind: 'sql', sql: `INSERT INTO "Item" ("id", "name", "doc") VALUES ('one', 'Ada', '{}')` }] };
    writeFileSync(file('migrations/0001.json'), JSON.stringify(document));
    const statements = historyStatements(driver().dialect);
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(statements.create);
      await client.query(statements.insert, [document.id, '1', document.from, document.to, migrationChecksum(document), '1']);
    }
    finally {
      await client.query('RESET search_path');
      client.release();
    }
    assert.equal(run(['history', '--store', schema, '--out', file('observed.json')]).status, 0);
    const held = await state();
    const adopt = () => run(['adopt-history', '--store', schema, '--migrations', file('migrations'), '--observed', file('observed.json'),
      '--model', file('v1.json'), '--yes']);
    assert.deepEqual(adopt(), { status: 0, stdout: '{"adopted":1,"unchanged":0}\n', stderr: '' });
    assert.deepEqual(adopt(), { status: 0, stdout: '{"adopted":0,"unchanged":1}\n', stderr: '' });
    // the legacy row stays as it was, and its SQL never ran
    assert.deepEqual((await state()).history, held.history);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM "${schema}"."Item"`)).rows[0].n, 0);
    assert.deepEqual(run(['status', '--model', file('v1.json'), '--store', schema, '--migrations', file('migrations')]),
      { status: 0, stdout: 'applied:  0001-reviewed\npending:  (none)\ndrift:    none — in sync\n', stderr: '' });
  }));

  it('a schema that does not exist is refused by every reading command and not created', () => withSchema(async ({ schema, file, run }) => {
    for (const args of [['status', '--model', file('v1.json')], ['check', '--model', file('v1.json')], ['history'], ['introspect'],
      ['plan', '--from', file('v1.json'), '--to', file('v2.json')], ['plan', '--model', file('v1.json'), '--upgrade-columns'],
      ['apply', '--baseline', file('v1.json'), '--migrations', file('migrations'), '--dry-run']]) {
      const result = run([...args, '--store', schema]);
      assert.deepEqual(result, { status: 1, stdout: '',
        stderr: `jaren-db: JD2005: the database could not be opened: schema "${schema}" does not exist\n` }, args[0]);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = $1', [schema])).rows[0].n, 0, args[0]);
    }
  }, { create: false }));
});
