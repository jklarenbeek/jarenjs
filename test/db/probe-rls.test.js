//@ts-check
/**
 * @file A probe under row-level security on PostgreSQL. PostgreSQL applies a
 * table's UPDATE policy to a locking read, so for a writer whose UPDATE policy
 * is narrower than its SELECT policy a locking probe misses a row the writer
 * may read. A strictly positive probe — the one that locks, a store rule's and
 * a database rule's program alike — therefore refuses a write whose row exists
 * outside the UPDATE policy (MODEL-FORMAT §13.3: a writer references only rows
 * it may also lock): a store rule asks its missed probe once more unlocked, on
 * the refusal alone, and a database rule's program asks the same in its own
 * text, and both refuse `JD2099`, naming the rule and the first probed entity
 * whose row only that read finds, where that read finds the row and the rule
 * passes on it. A negated probe reads unlocked, through the SELECT policy, and
 * refuses the write a row it may read forbids. A store whose programs an
 * earlier release installed, whose program refused such a write in the rule's
 * name, opens and refuses as before until the reviewed link
 * (`planProgramUpgrade`) brings it to this release's programs, in the default
 * namespace and in a store namespace. Live server only (`JAREN_PG_URL`;
 * skipped without it, or where its role creates no roles): one role created
 * and dropped per test, three connections at most.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import { explainMapping, migrate, openStore, planProgramUpgrade } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect } from '@jarenjs/db/postgres';
import { sqliteTriggers } from '@jarenjs/db/trigger-rules';
import { planEntity } from '../../packages/db/src/ddl.js';
import { CURRENT_SPELLING } from '../../packages/db/src/dialects/program-spellings.js';
import { PG_URL, withPostgres } from './store-core-engines.js';

const skip = !PG_URL && 'JAREN_PG_URL is not set';
const CHILD = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, ref: { type: 'integer' } } };
/** A child whose rule of `enforcement` requires its parent by the key, or forbids a blocked parent. @param {string} enforcement @param {boolean} negated */
const child = (enforcement, negated) => ({ schema: CHILD, invariants: [{ name: 'r', on: ['insert'], enforcement, assert: negated
  ? { $not: { '$exists-row': { entity: 'Parent', match: { id: '$.new.ref', status: 'blocked' } } } }
  : { '$exists-row': { entity: 'Parent', match: { id: '$.new.ref' } } } }] });
/** A child whose rule of `enforcement` requires its parent by the key and a ref other than 2, which a found parent 2 does not pass. @param {string} enforcement */
const and = (enforcement) => ({ schema: CHILD, invariants: [{ name: 'r', on: ['insert'], enforcement,
  assert: { $and: [{ '$exists-row': { entity: 'Parent', match: { id: '$.new.ref' } } }, { $ne: ['$.new.ref', 2] }] } }] });
/** A child whose rule of `enforcement` requires a row of Other and then its parent, both by the key: two probes that lock. @param {string} enforcement */
const two = (enforcement) => ({ schema: CHILD, invariants: [{ name: 'r', on: ['insert'], enforcement,
  assert: { $and: [{ '$exists-row': { entity: 'Other', match: { id: '$.new.ref' } } }, { '$exists-row': { entity: 'Parent', match: { id: '$.new.ref' } } }] } }] });
const KEYED = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } } } };
const model = { $model: '0.1', entities: {
  Parent: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, tenant: { type: 'string' }, status: { type: 'string' } } } },
  Other: { schema: KEYED },
  DatabaseKey: child('database', false), DatabaseNot: child('database', true), StoreKey: child('store', false), StoreNot: child('store', true),
  StoreAnd: and('store'), DatabaseAnd: and('database'), StoreTwo: two('store'), DatabaseTwo: two('database'),
} };
const CHILDREN = ['DatabaseKey', 'DatabaseNot', 'StoreKey', 'StoreNot', 'StoreAnd', 'DatabaseAnd', 'StoreTwo', 'DatabaseTwo'];
/** The database rules whose programs lock, and so ask again unlocked. */
const RECHECKED = ['DatabaseAnd', 'DatabaseKey', 'DatabaseTwo'];
/** The reason both a store rule and a database rule's program give where the writer may read the parent but not lock it. */
const UNLOCKABLE = "persistence invariant 'r' found the 'Parent' row it needs only by an unlocked read: "
  + "the writer may read the row but not lock it, which the row-level security UPDATE policy of 'Parent' refuses";

describe('a refused store rule on SQLite, whose probe takes no lock', () => {
  it('runs its probe once: an unlocked read would answer as the probe did', async () => {
    // each run of a statement, by its text
    const recorded = /** @type {string[]} */ ([]);
    const get = StatementSync.prototype.get;
    const store = await openStore(model, { driver: nodeDriver() });
    try {
      await store.entity('Parent').create({ id: 1, tenant: 'a', status: 'open' });
      StatementSync.prototype.get = function (/** @type {any[]} */ ...rest) {
        recorded.push(this.sourceSQL);
        return get.apply(this, rest);
      };
      assert.equal(await store.entity('StoreKey').create({ id: 1, ref: 2 }).then(() => 'ok', (/** @type {any} */ error) => error.code), 'JD2096');
    }
    finally {
      StatementSync.prototype.get = get;
      await store.close();
    }
    assert.equal(recorded.filter((sql) => sql.includes('"_jaren_row"')).length, 1, recorded.join('\n'));
  });
});

describe('a probe under row-level security on PostgreSQL', () => {
  it('locks only where it decides that a write passes: a negated probe reads through the SELECT policy, a positive one through the UPDATE policy', { skip }, (t) =>
    withPostgres(async ({ pool, schema, driver }) => {
      const { default: pg } = await import('pg');
      const { postgresDriver } = await import('@jarenjs/db/postgres');
      const can = (await pool.query('SELECT rolcreaterole OR rolsuper AS can FROM pg_roles WHERE rolname = current_user')).rows[0]?.can;
      if (!can) return t.skip('the server role creates no roles');
      const role = `jaren_probe_rls_${process.pid}`;
      const store = await openStore(model, { driver: driver() });
      try {
        // tenant a's parents the writer may update; tenant b's it may read alone; parent 3 is blocked
        for (const [id, tenant, status] of [[1, 'a', 'open'], [2, 'b', 'open'], [3, 'b', 'blocked']]) await store.entity('Parent').create({ id, tenant, status });
        for (const id of [1, 2]) await store.entity('Other').create({ id });
      }
      finally { await store.close(); }
      const tables = CHILDREN.map((name) => `"${schema}"."${name}"`).join(', ');
      await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'jaren-probe'`);
      try {
        await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${schema}" TO "${role}";
          GRANT SELECT, UPDATE (status) ON "${schema}"."Parent" TO "${role}"; GRANT SELECT, UPDATE ON "${schema}"."Other" TO "${role}";
          GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables} TO "${role}";
          ALTER TABLE "${schema}"."Parent" ENABLE ROW LEVEL SECURITY;
          CREATE POLICY reads ON "${schema}"."Parent" FOR SELECT TO "${role}" USING (true);
          CREATE POLICY updates ON "${schema}"."Parent" FOR UPDATE TO "${role}" USING (tenant = 'a')`);
        const url = new URL(/** @type {string} */ (PG_URL));
        url.username = role;
        url.password = 'jaren-probe';
        const writerPool = new pg.Pool({ connectionString: url.href, max: 1 });
        // the probes each write runs, counted by the write's label
        /** @type {string[]} */
        let recorded = [];
        writerPool.on('connect', (/** @type {any} */ client) => {
          const query = client.query.bind(client);
          client.query = (/** @type {any} */ q, /** @type {any[]} */ ...rest) => {
            const sql = typeof q === 'string' ? q : q?.text ?? '';
            if (sql.includes('"_jaren_row"')) recorded.push(sql.includes(' FOR KEY SHARE) AS') ? 'locked' : 'unlocked');
            return query(q, ...rest);
          };
        });
        try {
          const writer = await openStore(model, { driver: postgresDriver(writerPool, { schema }) });
          try {
            /** @type {Record<string, string>} */
            const verdicts = {};
            /** @type {Record<string, any>} */
            const refusals = {};
            /** @type {Record<string, string[]>} */
            const probes = {};
            let id = 0;
            for (const [name, ref] of /** @type {[string, number][]} */ ([['DatabaseKey', 1], ['DatabaseKey', 2], ['StoreKey', 1], ['StoreKey', 2],
              ['DatabaseNot', 1], ['DatabaseNot', 3], ['StoreNot', 1], ['StoreNot', 3], ['StoreAnd', 1], ['StoreAnd', 2], ['DatabaseAnd', 1], ['DatabaseAnd', 2],
              ['StoreKey', 4], ['DatabaseKey', 4], ['StoreTwo', 1], ['StoreTwo', 2], ['DatabaseTwo', 1], ['DatabaseTwo', 2]])) {
              recorded = [];
              verdicts[`${name} ${ref}`] = await writer.entity(name).create({ id: ++id, ref }).then(() => 'ok', (/** @type {any} */ error) => {
                refusals[`${name} ${ref}`] = error;
                return error.code;
              });
              if (name.startsWith('Store')) probes[`${name} ${ref}`] = recorded;
            }
            assert.deepEqual(verdicts, {
              'DatabaseKey 1': 'ok', 'StoreKey 1': 'ok',
              // the parent exists and the writer may read it, but not lock it: a store rule and a program alike say so
              'DatabaseKey 2': 'JD2099', 'StoreKey 2': 'JD2099',
              'DatabaseNot 1': 'ok', 'StoreNot 1': 'ok',
              // the blocked parent the writer may read refuses the write
              'DatabaseNot 3': 'JD2096', 'StoreNot 3': 'JD2096',
              // the unlocked read finds parent 2, but the rule refuses it anyway: the rule's own refusal
              'StoreAnd 1': 'ok', 'StoreAnd 2': 'JD2096', 'DatabaseAnd 1': 'ok', 'DatabaseAnd 2': 'JD2096',
              // no parent 4 at all: the rule's own refusal, after the one unlocked read
              'StoreKey 4': 'JD2096', 'DatabaseKey 4': 'JD2096',
              // two probes that lock: the row of Other is locked and found, the parent's only unlocked
              'StoreTwo 1': 'ok', 'StoreTwo 2': 'JD2099', 'DatabaseTwo 1': 'ok', 'DatabaseTwo 2': 'JD2099',
            });
            // one text for both, naming the rule and the parent, not the first probe that locks
            for (const key of ['DatabaseKey 2', 'StoreKey 2', 'DatabaseTwo 2', 'StoreTwo 2'])
              assert.deepEqual([refusals[key].reason, refusals[key].class, refusals[key].retryable], [UNLOCKABLE, 'constraint', false], key);
            // the program's refusal is the store's reading of the program's own, which the error keeps as its cause
            assert.deepEqual([refusals['DatabaseKey 2'].cause?.code, refusals['DatabaseKey 2'].cause?.message], ['23J02', 'jaren unlockable:r:Parent']);
            assert.match(refusals['DatabaseKey 4'].message, /jaren invariant:r/);
            // a write that passes runs its probe once; only a refused one asks again, unlocked; a negated probe reads unlocked once
            assert.deepEqual(probes, {
              'StoreKey 1': ['locked'], 'StoreKey 2': ['locked', 'unlocked'], 'StoreNot 1': ['unlocked'], 'StoreNot 3': ['unlocked'],
              'StoreAnd 1': ['locked'], 'StoreAnd 2': ['locked', 'unlocked'], 'StoreKey 4': ['locked', 'unlocked'],
              'StoreTwo 1': ['locked', 'locked'], 'StoreTwo 2': ['locked', 'locked', 'unlocked'],
            });
          }
          finally { await writer.close(); }
        }
        finally { await writerPool.end(); }
      }
      finally {
        await pool.query(`DROP OWNED BY "${role}"; DROP ROLE IF EXISTS "${role}"`);
      }
    }));
});

/**
 * Run `fn` as a writer role over the schema's tables — a store namespace's
 * behind its `prefix` — whose SELECT policy on the parents shows every row and
 * whose UPDATE policy only tenant a's: it may read parent 2 but not lock it.
 * One role, created and dropped; one connection of its own.
 * @template T
 * @param {any} pool @param {string} schema @param {string} prefix
 * @param {(driver: () => any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function asWriter(pool, schema, prefix, fn) {
  const { default: pg } = await import('pg');
  const { postgresDriver } = await import('@jarenjs/db/postgres');
  const role = `jaren_probe_rls_${process.pid}_${prefix === '' ? 'default' : prefix.replace(/_+$/, '')}`;
  await pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'jaren-probe'`);
  try {
    await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${schema}" TO "${role}";
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}";
      ALTER TABLE "${schema}"."${prefix}Parent" ENABLE ROW LEVEL SECURITY;
      CREATE POLICY reads ON "${schema}"."${prefix}Parent" FOR SELECT TO "${role}" USING (true);
      CREATE POLICY updates ON "${schema}"."${prefix}Parent" FOR UPDATE TO "${role}" USING (tenant = 'a')`);
    const url = new URL(/** @type {string} */ (PG_URL));
    url.username = role;
    url.password = 'jaren-probe';
    const writerPool = new pg.Pool({ connectionString: url.href, max: 1 });
    try { return await fn(() => postgresDriver(writerPool, { schema })); }
    finally { await writerPool.end(); }
  }
  finally {
    await pool.query(`DROP OWNED BY "${role}"; DROP ROLE IF EXISTS "${role}"`);
  }
}

/** Each program of the rules that lock, `<entity>.<program>`, as a report and the store name them. */
const RECHECKED_PROGRAMS = RECHECKED.map((name) => `${name}._jaren_rule_${name.length}_${name}_insert`);
const RECHECK_NOTE = 'a check whose locking probe refuses the write reads it once more unlocked, and where the rule passes on that read refuses '
  + 'JD2099, naming the probed entity: the writer may read the row but not lock it';

describe('a database rule\'s program an earlier release installed, under row-level security on PostgreSQL', () => {
  for (const namespace of [undefined, 'a']) {
    it(`opens and refuses in the rule's name until the reviewed link brings it to this release's text${namespace === undefined ? '' : ', in a store namespace'}`, { skip }, (t) =>
      withPostgres(async ({ pool, schema, driver }) => {
        const can = (await pool.query('SELECT rolcreaterole OR rolsuper AS can FROM pg_roles WHERE rolname = current_user')).rows[0]?.can;
        if (!can) return t.skip('the server role creates no roles');
        const scope = namespace === undefined ? {} : { namespace };
        const prefix = namespace === undefined ? '' : `${namespace}__`;
        const owner = await openStore(model, { driver: driver(), ...scope });
        try {
          for (const [id, tenant, status] of [[1, 'a', 'open'], [2, 'b', 'open']]) await owner.entity('Parent').create({ id, tenant, status });
          for (const id of [1, 2]) await owner.entity('Other').create({ id });
        }
        finally { await owner.close(); }
        // the programs of the rules that lock, as the previous release installed them
        const mapping = explainMapping(model, namespace === undefined ? undefined : { namespace });
        for (const name of RECHECKED) {
          const plan = /** @type {any} */ (planEntity(name, mapping.entities[name], mapping, postgresDialect({ searchPath: schema })));
          for (const item of plan.programsAt(CURRENT_SPELLING - 1))
            if (item.type === 'function') await pool.query(item.sql.replace(/^CREATE FUNCTION /, 'CREATE OR REPLACE FUNCTION '));
        }
        /** The programs the store reports earlier — in a namespace, which names them physically, their spellings — and in
         * the default namespace the rules introspection reads back from them. */
        const opened = async () => {
          const store = await openStore(model, { driver: driver(), ...scope });
          try {
            if (namespace !== undefined) return { earlier: store.earlierPrograms.map((/** @type {any} */ entry) => entry.spelling) };
            const earlier = store.earlierPrograms.map((/** @type {any} */ entry) => `${entry.table}.${entry.program}:${entry.spelling}`).sort();
            const { model: derived } = await store.introspect({ triggers: sqliteTriggers });
            return { earlier, rules: RECHECKED.map((name) => derived.entities[name]?.invariants?.map((/** @type {any} */ rule) => rule.name)) };
          }
          finally { await store.close(); }
        };
        const read = (/** @type {boolean} */ held) => (namespace === undefined
          ? { earlier: held ? RECHECKED_PROGRAMS.map((name) => `${name}:${CURRENT_SPELLING - 1}`) : [], rules: RECHECKED.map(() => ['r']) }
          : { earlier: held ? RECHECKED.map(() => CURRENT_SPELLING - 1) : [] });
        assert.deepEqual(await opened(), read(true));
        let id = 0;
        /** Each write's refusal as the writer meets it. */
        const writes = () => asWriter(pool, schema, prefix, async (writerDriver) => {
          const writer = await openStore(model, { driver: writerDriver(), ...scope });
          try {
            /** @type {Record<string, any>} */
            const out = {};
            for (const [name, ref] of /** @type {[string, number][]} */ ([['DatabaseKey', 1], ['DatabaseKey', 2], ['DatabaseKey', 4], ['DatabaseAnd', 2], ['DatabaseTwo', 2]]))
              out[`${name} ${ref}`] = await writer.entity(name).create({ id: ++id, ref }).then(() => 'ok', (/** @type {any} */ error) => [error.code, error.reason]);
            return out;
          }
          finally { await writer.close(); }
        });
        // a program's own refusal, as the store reports the text the program raised
        const refused = /** @type {[string, string]} */ (['JD2096', 'jaren invariant:r']);
        // as the previous release refused it: in the rule's name, though the writer may read the parent
        assert.deepEqual(await writes(), {
          'DatabaseKey 1': 'ok', 'DatabaseKey 2': refused, 'DatabaseKey 4': refused, 'DatabaseAnd 2': refused, 'DatabaseTwo 2': refused,
        });
        // the reviewed link, planned and applied by the owner, names the logical programs and what changes
        const connection = await driver().open();
        const link = await Promise.resolve(planProgramUpgrade(connection, model, scope)).finally(() => connection.close());
        assert.deepEqual([...link.report.upgraded].sort(), RECHECKED_PROGRAMS);
        assert.equal(link.migration.steps.length, RECHECKED.length);
        for (const step of link.migration.steps) {
          assert.ok(step.note.endsWith(`as this release plans it: ${RECHECK_NOTE}`), step.note);
          assert.match(step.sql, /^CREATE OR REPLACE FUNCTION .*jaren unlockable:r:/s);
        }
        await migrate({ driver: driver(), ...scope }, [link.migration], { baseline: model, model, shadow: false });
        assert.deepEqual(await opened(), read(false));
        const connectionAfter = await driver().open();
        const again = await Promise.resolve(planProgramUpgrade(connectionAfter, model, scope)).finally(() => connectionAfter.close());
        assert.deepEqual(again.migration.steps, []);
        // this release's text: the row the writer may read but not lock is named, in the logical names a namespace's store gives
        const unlockable = /** @type {[string, string]} */ (['JD2099', UNLOCKABLE]);
        assert.deepEqual(await writes(), {
          'DatabaseKey 1': 'ok', 'DatabaseKey 2': unlockable, 'DatabaseKey 4': refused, 'DatabaseAnd 2': refused, 'DatabaseTwo 2': unlockable,
        });
      }));
  }
});
