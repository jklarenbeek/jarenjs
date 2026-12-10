//@ts-check
/**
 * @file A migration on PostgreSQL given no shadow driver proves its chain in a
 * disposable namespace of the store's own schema: the baseline and every link
 * are replayed there inside one transaction that ends rolled back, so a host
 * that grants one schema keeps the proof on a copy, and the schema holds
 * nothing of the replay afterwards — whether it passed or refused.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, planModelMigration, planPhysicalMigration, migrate, migrationHistory, readSchema, physicalObjectKey } from '@jarenjs/db';
import { postgresDriver, postgresDialect } from '@jarenjs/db/postgres';

/** @type {any} */
const FROM = { $model: '0.1', entities: { T: { schema: { type: 'object', required: ['id'], properties: {
  id: { type: 'string', 'x-entity': { key: true } }, n: { type: 'integer' }, r: { type: 'integer' } } } } } };
const TO = structuredClone(FROM);
TO.entities.T.schema.properties.r = { type: 'string' };

/** The engine's plan between the two models. @param {string} schema @param {any[]} [extra] */
function plan(schema, extra = []) {
  const { migration } = planModelMigration(FROM, TO, { dialect: postgresDialect({ schema }), id: 'retype' });
  migration.steps = [...migration.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft)), ...extra];
  return migration;
}

let schemaNumber = 0;

describe('postgres: a migration replays in a disposable namespace of its own schema',
  { skip: !process.env.JAREN_PG_URL && 'JAREN_PG_URL is not set' }, () => {
    /** A schema holding FROM's store with two rows, and a driver that counts its opens.
     * @param {(context: { pool: any, schema: string, driver: (namespace?: string) => any, opens: () => number,
     *   relations: (prefix: string) => Promise<string[]> }) => Promise<void>} execute @param {string} [namespace] */
    async function withStore(execute, namespace = undefined) {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString: process.env.JAREN_PG_URL, max: 4 });
      const schema = `jaren_schema_shadow_${process.pid}_${schemaNumber++}`;
      await pool.query(`CREATE SCHEMA "${schema}"`);
      let opens = 0;
      const driver = () => {
        const inner = postgresDriver(pool, { schema, lockTimeoutMs: 5000 });
        return { ...inner, open: (/** @type {any[]} */ ...args) => { opens++; return inner.open(...args); } };
      };
      try {
        const store = await openStore(FROM, { driver: driver(), ...(namespace === undefined ? {} : { namespace }) });
        try {
          await store.entity('T').create({ id: '1', n: 1, r: 5 });
          await store.entity('T').create({ id: '2', n: 2 });
        } finally { await store.close(); }
        opens = 0;
        await execute({ pool, schema, driver, opens: () => opens,
          relations: async (prefix) => (await pool.query('SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
            + 'WHERE n.nspname = $1 AND left(c.relname, length($2)) = $2 ORDER BY 1', [schema, prefix])).rows.map((/** @type {any} */ row) => row.relname) });
      } finally {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await pool.end();
      }
    }

    it('replays on a second connection and leaves nothing of the replay behind', () => withStore(async ({ pool, schema, driver, opens, relations }) => {
      const result = await migrate({ driver: driver() }, [plan(schema)], { baseline: FROM, model: TO });
      assert.deepEqual(result.applied, ['retype']);
      assert.equal(opens(), 2, 'the primary and its shadow');
      assert.deepEqual(await relations('shadow'), []);
      const { rows } = await pool.query(`SELECT "id", "r" FROM "${schema}"."T" ORDER BY "id"`);
      assert.deepEqual(rows.map((/** @type {any} */ row) => [row.id, row.r]), [['1', '5'], ['2', null]]);
    }));

    it('takes the first namespace no relation of the schema is named behind', () => withStore(async ({ pool, schema, driver, relations }) => {
      // a table the replay's baseline would create in namespace 'shadow'
      await pool.query(`CREATE TABLE "${schema}"."shadow__T" (held integer); INSERT INTO "${schema}"."shadow__T" VALUES (7)`);
      await pool.query(`CREATE TABLE "${schema}"."shadow_1__x" (held integer)`);
      const result = await migrate({ driver: driver() }, [plan(schema)], { baseline: FROM, model: TO });
      assert.deepEqual(result.applied, ['retype']);
      assert.deepEqual(await relations('shadow'), ['shadow_1__x', 'shadow__T']);
      assert.deepEqual((await pool.query(`SELECT held FROM "${schema}"."shadow__T"`)).rows, [{ held: 7 }]);
    }));

    it('a link the replay refuses leaves the store and the schema as they were', () => withStore(async ({ pool, schema, driver, relations }) => {
      // a table of the host's beside the store: the store holds it, the replay's namespace does not
      await pool.query(`CREATE TABLE "${schema}"."witness" (n integer); INSERT INTO "${schema}"."witness" VALUES (0)`);
      const migration = plan(schema, [{ kind: 'sql', sql: 'UPDATE "witness" SET "n" = "n" + 1' }]);
      const before = await migrationHistory({ driver: driver() });
      const typeOfR = async () => (await pool.query('SELECT data_type FROM information_schema.columns '
        + "WHERE table_schema = $1 AND table_name = 'T' AND column_name = 'r'", [schema])).rows;
      const typed = await typeOfR();
      await assert.rejects(migrate({ driver: driver() }, [migration], { baseline: FROM, model: TO }),
        (/** @type {any} */ error) => error.code === 'JD0023' && /witness/.test(String(error.message) + String(error.cause?.message)));
      assert.deepEqual(await migrationHistory({ driver: driver() }), before);
      assert.deepEqual((await pool.query(`SELECT n FROM "${schema}"."witness"`)).rows, [{ n: 0 }]);
      assert.deepEqual(await typeOfR(), typed);
      assert.deepEqual(await relations('shadow'), []);
      // the same chain without the proof runs over the host's table
      const result = await migrate({ driver: driver() }, [migration], { baseline: FROM, model: TO, shadow: false });
      assert.deepEqual(result.applied, ['retype']);
      assert.deepEqual((await pool.query(`SELECT n FROM "${schema}"."witness"`)).rows, [{ n: 1 }]);
    }));

    it('refuses what it cannot move behind its prefix, before either connection writes', () => withStore(async ({ schema, driver, opens, relations }) => {
      const before = await migrationHistory({ driver: driver() });
      const host = plan(schema, [{ kind: 'host', run: 'touch', version: '1' }]);
      await assert.rejects(migrate({ driver: driver() }, [host], { baseline: FROM, model: TO, hosts: { touch: { version: '1', run() {} } } }),
        { code: 'JD0021', message: /migration 'retype' step \d+ is a host step, .*give shadowDriver a disposable schema, or run with shadow:false/ });
      // a physical plan's native SQL names the schema's objects as they are
      const connection = await driver().open();
      let receipt;
      try {
        const catalog = (await readSchema(connection)).catalog;
        receipt = await planPhysicalMigration(connection, FROM, FROM, { id: 'receipt', steps: [],
          physicalTarget: { dialect: 'postgres', schema, catalog },
          dispositions: Object.fromEntries(catalog.map((/** @type {any} */ object) => [physicalObjectKey(object), 'preserve'])) });
      } finally { await connection.close(); }
      await assert.rejects(migrate({ driver: driver() }, [receipt], { baseline: FROM, model: FROM }),
        { code: 'JD0021', message: /migration 'receipt' holds a physical plan, whose native SQL .*give shadowDriver a disposable schema/ });
      await assert.rejects(migrate({ driver: driver() }, [plan(schema)], { baseline: FROM, model: TO, shadowFixture: () => {} }),
        { code: 'JD0021', message: /a shadowFixture seeds a shadow of its own/ });
      // a shadow driver the host names is still a schema of its own, never the store's
      await assert.rejects(migrate({ driver: driver() }, [plan(schema)], { baseline: FROM, model: TO, shadowDriver: driver() }),
        { code: 'JD0021', message: /shadow replay requires independent database ownership/ });
      assert.deepEqual(await migrationHistory({ driver: driver() }), before);
      assert.deepEqual(await relations('shadow'), []);
      assert.ok(opens() >= 3);
    }));

    it('a store namespace replays in a namespace beside it', () => withStore(async ({ pool, schema, driver, relations }) => {
      const result = await migrate({ driver: driver(), namespace: 'a' }, [plan(schema)], { baseline: FROM, model: TO });
      assert.deepEqual(result.applied, ['retype']);
      assert.deepEqual(await relations('shadow'), []);
      const { rows } = await pool.query(`SELECT "id", "r" FROM "${schema}"."a__T" ORDER BY "id"`);
      assert.deepEqual(rows.map((/** @type {any} */ row) => [row.id, row.r]), [['1', '5'], ['2', null]]);
    }, 'a'));
  });
