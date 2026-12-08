//@ts-check
/**
 * @file Links an earlier release's planner spelled otherwise run pending in a
 * store namespace as in the default one (MIGRATION-FORMAT §6.2). The fixture
 * holds the steps the release it names planned for each link — a unique index
 * without its member's kind, a join table without the index over its second
 * key, a PostgreSQL rebuild without its key checks — under the endpoints this
 * release records (`identity`, `from`, `to`), as a product that carried its
 * documents forward holds them. Each chain runs pending from its first model,
 * in namespace `a` and in the default namespace, on SQLite and PostgreSQL;
 * the run's acceptance takes the shape it leaves, a second run finds nothing
 * to do, and a store opens on the last model — and where that release's text
 * does not run, it fails in a namespace as it fails outside one.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrate, migrationStatus, openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/earlier-planner-links.json', import.meta.url), 'utf8'));
const chains = /** @type {[string, { models: any[], documents: Record<string, any[]> }][]} */ (Object.entries(fixture.chains));

/** Run `documents` pending on `target` from the chain's first model, then again, and open the last. @param {any} target @param {any} chain @param {any[]} documents */
async function runPending(target, chain, documents) {
  const first = chain.models[0], last = chain.models.at(-1);
  await (await openStore(first, target)).close();
  const ids = documents.map((document) => document.id);
  assert.deepEqual((await migrate(target, documents, { baseline: first, model: last, shadow: false })).applied, ids);
  assert.deepEqual((await migrate(target, documents, { baseline: first, model: last, shadow: false })).applied, []);
  const status = /** @type {any} */ (await migrationStatus(target, documents, { model: last }));
  assert.deepEqual([status.applied, status.upToDate, status.drift], [ids, true, null]);
  await (await openStore(last, target)).close();
}

describe(`links release ${fixture.plannedBy}'s planner spelled`, () => {
  it('run pending on SQLite in a store namespace and in the default one', async () => {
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
describe(`links release ${fixture.plannedBy}'s planner spelled, on PostgreSQL`, { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */ let pg;
  /** @type {any} */ let admin;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    // two other files build the same schema: one at a time, until this session ends
    await admin.query('SELECT pg_advisory_lock(hashtext($1))', [fixture.schema]);
  });
  after(async () => { await admin?.end(); });

  // that release's PostgreSQL rebuild spells `CAST(… AS text COLLATE "C")`,
  // which PostgreSQL does not parse: no store ran it, and the run refuses it
  // in a namespace exactly as in the default namespace
  it('run pending in a store namespace as in the default one', async () => {
    /** @type {Record<string, string[]>} */
    const outcomes = {};
    for (const [name, chain] of chains) {
      for (const namespace of ['a', undefined]) {
        await admin.query(`DROP SCHEMA IF EXISTS "${fixture.schema}" CASCADE; CREATE SCHEMA "${fixture.schema}"`);
        const pool = new pg.Pool({ connectionString: url, max: 3 });
        try {
          const target = { driver: postgresDriver(pool, { schema: fixture.schema }), ...(namespace === undefined ? {} : { namespace }) };
          (outcomes[name] ??= []).push(await runPending(target, chain, chain.documents.postgres)
            .then(() => 'ran', (/** @type {any} */ error) => error.message));
        }
        finally {
          await pool.end();
          await admin.query(`DROP SCHEMA IF EXISTS "${fixture.schema}" CASCADE`);
        }
      }
    }
    assert.deepEqual(outcomes, {
      collections: ['ran', 'ran'],
      entities: Array(2).fill('JD0023: migration \'0001-entities\' step 0 (rebuild) failed: syntax error at or near "COLLATE"'),
    });
  });
});
