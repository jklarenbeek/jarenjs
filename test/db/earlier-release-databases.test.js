//@ts-check
/**
 * @file Databases an earlier release left migrate on this one. Each fixture is
 * a database as the release it names wrote it — its tables, rows, indexes
 * and triggers, the engine's history and identity among them — with part of
 * a chain applied, in a store namespace or in the default one: a SQLite file,
 * and a PostgreSQL schema as `pg_dump` wrote it (store namespaces reached
 * PostgreSQL in 0.264.0). This release reads the receipts that release
 * recorded as they stand, runs the rest of the chain the earlier release
 * planned (test/db/fixtures/earlier-release-plans.json), keeps the rows, and
 * a second run finds nothing to do.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { migrate, migrationStatus, openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';
import { tempDbPath } from './helpers.js';

const plans = JSON.parse(readFileSync(new URL('./fixtures/earlier-release-plans.json', import.meta.url), 'utf8'));
const databases = JSON.parse(readFileSync(new URL('./fixtures/earlier-release-databases.json', import.meta.url), 'utf8'));
const postgresDatabases = JSON.parse(readFileSync(new URL('./fixtures/earlier-release-databases-postgres.json', import.meta.url), 'utf8'));
const url = process.env.JAREN_PG_URL;

/**
 * Run the rest of `database`'s chain on `target` as this release, twice, and
 * read its rows back. @param {any} database @param {any} target @param {any[]} documents
 */
async function finish(database, target, documents) {
  const chain = plans.chains[database.chain];
  const last = chain.models.at(-1);
  const ids = documents.map((/** @type {any} */ document) => document.id);
  const before = /** @type {any} */ (await migrationStatus(target, documents.slice(0, database.applied), { model: chain.models[database.applied] }));
  assert.deepEqual([before.applied, before.upToDate, before.drift], [ids.slice(0, database.applied), true, null]);
  assert.deepEqual((await migrate(target, documents, { baseline: chain.models[0], model: last, shadow: false })).applied, ids.slice(database.applied));
  assert.deepEqual((await migrate(target, documents, { baseline: chain.models[0], model: last, shadow: false })).applied, []);
  const status = /** @type {any} */ (await migrationStatus(target, documents, { model: last }));
  assert.deepEqual([status.applied, status.upToDate, status.drift], [ids, true, null]);
  const store = await openStore(last, target);
  try {
    if (database.chain === 'collections') {
      assert.deepEqual([await store.collection('items').get('i1'), await store.collection('tags').get('t1')], [{ id: 'i1', n: 1 }, { id: 't1' }]);
    }
    else {
      const read = (/** @type {string} */ query) => store.execute(JSON.parse(query));
      assert.deepEqual(await read('{"$for":{"u":"$.User[*]"},"$return":"$u.name"}'), 'u1');
      assert.deepEqual(await read('{"$for":{"p":"$.Post[*]"},"$return":"$p.stars"}'), '5');
    }
  }
  finally { await store.close(); }
}

for (const database of databases) {
  const where = database.namespace === null ? 'the default namespace' : `namespace '${database.namespace}'`;
  it(`finishes the ${database.chain} chain on a database release ${database.writtenBy} left in ${where}, ${database.applied} link(s) applied`, async () => {
    const { dbPath: path, cleanup } = tempDbPath();
    try {
      const db = new DatabaseSync(path);
      try { db.exec(database.statements.join('\n')); }
      finally { db.close(); }
      await finish(database, { driver: nodeDriver(), path, ...(database.namespace === null ? {} : { namespace: database.namespace }) },
        plans.chains[database.chain].documents.sqlite);
    }
    finally { cleanup(); }
  });
}

for (const database of postgresDatabases) {
  const where = database.namespace === null ? 'the default namespace' : `namespace '${database.namespace}'`;
  it(`finishes the ${database.chain} chain on a PostgreSQL schema release ${database.writtenBy} left in ${where}, ${database.applied} link(s) applied`,
    { skip: !url && 'JAREN_PG_URL is not set' }, async () => {
      // the documents name the schema their release planned them for: a rule program is qualified by it
      const pg = (await import('pg')).default;
      const admin = new pg.Client({ connectionString: url });
      await admin.connect();
      try {
        // other files build the same schema, their documents planned for it too: one at a time, until this session ends
        await admin.query('SELECT pg_advisory_lock(hashtext($1))', [plans.schema]);
        await admin.query(`DROP SCHEMA IF EXISTS "${plans.schema}" CASCADE; CREATE SCHEMA "${plans.schema}"`);
        await admin.query(database.statements.join('\n'));
        const pool = new pg.Pool({ connectionString: url, max: 3 });
        try {
          await finish(database, { driver: postgresDriver(pool, { schema: plans.schema }), ...(database.namespace === null ? {} : { namespace: database.namespace }) },
            plans.chains[database.chain].documents.postgres);
        }
        finally { await pool.end(); }
      }
      finally {
        await admin.query(`DROP SCHEMA IF EXISTS "${plans.schema}" CASCADE`);
        await admin.end();
      }
    });
}
