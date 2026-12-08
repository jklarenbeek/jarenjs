//@ts-check
/**
 * @file Links an earlier release planned run on this one. A database several
 * releases behind holds them pending, and a store namespace runs a pending
 * link only when it is what this release's planner renders for its endpoints
 * (MIGRATION-FORMAT §6.2), while a database that applied a link is bound to
 * its receipt, so planning the link again is no way out. The fixture holds two
 * chains as the release it names planned them, for SQLite and PostgreSQL:
 * collections and indexes, and entities through a retyped column, a
 * many-to-many relation, database rules added, changed and dropped, and an
 * automatic key. This release renders each link exactly so — but for the
 * PostgreSQL function of a rule whose probe locks, which this release spells
 * anew (`program-spellings.js`) and the link holds as the previous spelling
 * did — and runs each chain pending from its first model, in a namespace and
 * in the default one, and once more as a run that finds nothing to do.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect, postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';
import { spelledBefore } from './spelled-before.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/earlier-release-plans.json', import.meta.url), 'utf8'));
const chains = /** @type {[string, { models: any[], documents: Record<string, any[]> }][]} */ (Object.entries(fixture.chains));

/** Run `chain`'s documents pending on `target` from its first model, then again, and read its status. @param {any} target @param {{ models: any[] }} chain @param {any[]} documents */
async function runPending(target, chain, documents) {
  const first = chain.models[0], last = chain.models.at(-1);
  await (await openStore(first, target)).close();
  const ids = documents.map((document) => document.id);
  assert.deepEqual((await migrate(target, documents, { baseline: first, model: last, shadow: false })).applied, ids);
  assert.deepEqual((await migrate(target, documents, { baseline: first, model: last, shadow: false })).applied, []);
  const status = /** @type {any} */ (await migrationStatus(target, documents, { model: last }));
  assert.deepEqual([status.applied, status.upToDate, status.drift], [ids, true, null]);
}

describe(`links release ${fixture.plannedBy} planned`, () => {
  it('are what this release renders for their endpoints, on SQLite and PostgreSQL', () => {
    const dialects = { sqlite: sqliteDialect, postgres: postgresDialect({ searchPath: fixture.schema }) };
    for (const [name, chain] of chains) {
      for (const [dialect, documents] of Object.entries(chain.documents)) {
        documents.forEach((document, i) => {
          const spelled = dialects[/** @type {'sqlite' | 'postgres'} */ (dialect)];
          const migration = planModelMigration(chain.models[i], chain.models[i + 1], { dialect: spelled, id: document.id }).migration;
          migration.steps = migration.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft));
          // a rule function whose probe locks, which the link holds as the previous spelling planned it; SQLite spells it alike
          assert.deepEqual(spelledBefore(migration, chain.models[i + 1], spelled), document, `${name} ${dialect} ${document.id}`);
        });
      }
    }
  });

  it('run pending on SQLite in a store namespace and in the default one, and a second run finds nothing to do', async () => {
    for (const [name, chain] of chains) {
      for (const namespace of ['a', undefined]) {
        const { dbPath: path, cleanup } = tempDbPath();
        try { await runPending({ driver: nodeDriver(), path, ...(namespace === undefined ? {} : { namespace }) }, chain, chain.documents.sqlite); }
        catch (error) { throw Object.assign(new Error(`${name} in ${namespace ?? 'the default namespace'}: ${/** @type {any} */ (error).message}`), { cause: error }); }
        finally { cleanup(); }
      }
    }
  });
});

const url = process.env.JAREN_PG_URL;
describe(`links release ${fixture.plannedBy} planned, on PostgreSQL`, { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    // other files build the same schema, their documents planned for it too: one at a time, until this session ends
    await admin.query('SELECT pg_advisory_lock(hashtext($1))', [fixture.schema]);
  });
  after(async () => { await admin?.end(); });

  it('run pending in a store namespace and in the default one, in the schema they were planned for', async () => {
    for (const [name, chain] of chains) {
      for (const namespace of ['a', undefined]) {
        await admin.query(`DROP SCHEMA IF EXISTS "${fixture.schema}" CASCADE; CREATE SCHEMA "${fixture.schema}"`);
        const pool = new pg.Pool({ connectionString: url, max: 3 });
        try {
          await runPending({ driver: postgresDriver(pool, { schema: fixture.schema }), ...(namespace === undefined ? {} : { namespace }) },
            chain, chain.documents.postgres);
        }
        catch (error) { throw Object.assign(new Error(`${name} in ${namespace ?? 'the default namespace'}: ${/** @type {any} */ (error).message}`), { cause: error }); }
        finally {
          await pool.end();
          await admin.query(`DROP SCHEMA IF EXISTS "${fixture.schema}" CASCADE`);
        }
      }
    }
  });
});
