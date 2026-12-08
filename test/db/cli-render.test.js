//@ts-check
/**
 * @file `jaren-db render` (MIGRATION-FORMAT §6.4): a SQLite chain rendered
 * for the --driver module's PostgreSQL dialect into a directory, a file per
 * link under its source file's name, and back with --to-sqlite; `--twins`
 * compares two chains and exits 1 where a link differs; a link it cannot
 * render without a transform exits 1, and `--transforms` settles it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { planModelMigration, sqliteDialect } from '@jarenjs/db';
import { postgresDialect } from '@jarenjs/db/postgres';
import { spelledBefore } from './spelled-before.js';

const CLI = resolve('packages/db/src/cli.js');
const DRIVER = resolve('test/db/fixtures/cli-render-driver.mjs');
const fixture = JSON.parse(readFileSync(resolve('test/db/fixtures/earlier-release-plans.json'), 'utf8'));
const run = (/** @type {string[]} */ args, /** @type {string} */ cwd) =>
  spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', CLI, ...args], { cwd, encoding: 'utf8' });
/** A directory of `documents`, a file per link. @param {string} dir @param {any[]} documents */
const write = (dir, documents) => {
  mkdirSync(dir, { recursive: true });
  for (const document of documents) writeFileSync(join(dir, `${document.id}.json`), JSON.stringify(document));
};
const read = (/** @type {string} */ dir) => readdirSync(dir).sort().map((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')));

describe('jaren-db render', () => {
  it('renders a SQLite chain for PostgreSQL and back, and a second run writes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jaren-db-render-'));
    try {
      const { sqlite, postgres } = fixture.chains.entities.documents;
      write(join(dir, 'sqlite'), sqlite);
      const out = run(['render', '--migrations', 'sqlite', '--driver', DRIVER, '--out', 'postgres'], dir);
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, new RegExp(`rendered ${sqlite.length} link\\(s\\) for postgres, took 0 supplied; ${sqlite.length} file\\(s\\) written`));
      // a rule function whose probe locks, which this release spells anew and the fixture holds as the previous spelling did
      const spelled = postgresDialect({ searchPath: fixture.schema });
      assert.deepEqual(read(join(dir, 'postgres')).map((document, i) => spelledBefore(document, fixture.chains.entities.models[i + 1], spelled)), postgres);
      assert.match(run(['render', '--migrations', 'sqlite', '--driver', DRIVER, '--out', 'postgres'], dir).stdout, /; 0 file\(s\) written/);
      const back = run(['render', '--migrations', 'postgres', '--driver', DRIVER, '--to-sqlite', '--out', 'again'], dir);
      assert.equal(back.status, 0, back.stderr);
      assert.deepEqual(read(join(dir, 'again')), sqlite);
      const twins = run(['render', '--migrations', 'sqlite', '--twins', 'postgres'], dir);
      assert.deepEqual([twins.status, twins.stdout], [0, `${sqlite.length} link(s): the two chains are twins\n`]);
      write(join(dir, 'short'), postgres.slice(0, -1));
      const short = run(['render', '--migrations', 'sqlite', '--twins', 'short'], dir);
      assert.deepEqual([short.status, short.stdout], [1, `link ${sqlite.length} (${sqlite.at(-1).id}): length differs\n`]);
    }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a draft settled by a statement until --transforms names the target\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jaren-db-render-'));
    try {
      const col = (/** @type {any} */ n) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n } }, key: '/id' });
      const from = { $model: '0.1', collections: { items: col({ type: 'number' }) } };
      const to = { $model: '0.1', collections: { items: col({ type: 'integer' }) } };
      write(join(dir, 'sqlite'), [planModelMigration(from, to, { dialect: sqliteDialect, id: '0001-whole',
        transform: { kind: 'sql', sql: 'UPDATE "items" SET "doc" = json_set("doc", \'$.n\', 0)' } }).migration]);
      const refused = run(['render', '--migrations', 'sqlite', '--driver', DRIVER, '--out', 'postgres'], dir);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /JD0021: migration '0001-whole' settles a draft/);
      writeFileSync(join(dir, 'transforms.json'), JSON.stringify({ '0001-whole': { kind: 'sql', sql: 'UPDATE "items" SET "doc" = jsonb_set("doc", \'{n}\', \'0\')' } }));
      const settled = run(['render', '--migrations', 'sqlite', '--driver', DRIVER, '--out', 'postgres', '--transforms', 'transforms.json'], dir);
      assert.equal(settled.status, 0, settled.stderr);
      assert.match(settled.stdout, /^review 0001-whole: step\(s\) \d+ are not what today's planner renders on sqlite/m);
    }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('takes the flags it reads and no other', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jaren-db-render-'));
    try {
      assert.match(run(['render', '--migrations', '.', '--store', 'x.db'], dir).stderr, /render does not take '--store'/);
      assert.match(run(['render', '--migrations', 'a', '--twins', 'b', '--out', 'c'], dir).stderr, /takes no --driver/);
      assert.equal(run(['render', '--help'], dir).status, 0);
    }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
