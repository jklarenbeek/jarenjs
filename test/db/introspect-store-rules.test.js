//@ts-check
/**
 * `introspect({ triggers: sqliteTriggers })` reads a store-owned table's own
 * rule programs (`_jaren_rule_*`) back as the database rules that plan them,
 * on SQLite from each trigger's CREATE text and on PostgreSQL from each
 * trigger function's source: each program's checks read as candidate rules,
 * kept only where `planInvariants` over the derived model with them plans
 * exactly the programs the table holds — a column read whose spelling shows
 * its codec types the member so, where its column holds both types (a
 * PostgreSQL `numeric` integer, a `smallint` or SQLite `INTEGER` boolean).
 * The oracle is a reopen of the model read back over the same database,
 * which verifies every program and refuses the writes the rules refuse. A
 * table whose programs read otherwise — a hand edit, an assertion the reader
 * does not read — keeps every program an `unmapped-object` row, with its
 * reason, and another table reads back still. A store namespace's programs
 * read back under its logical names, on SQLite and on PostgreSQL, where the
 * store names them after the physical table (MODEL-FORMAT §13.6).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { introspectModel, openStore, planInvariants, planMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDialect } from '@jarenjs/db/postgres';
import { sqliteTriggers } from '@jarenjs/db/trigger-rules';

import { bookingModel } from './invariant-oracle.js';
import { removeTempDirectory } from './helpers.js';
import { PG_URL, withPostgres } from './store-core-engines.js';

const T = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, n: { type: 'integer' },
  s: { type: 'string' }, x: { type: 'number' }, ref: { type: 'integer' }, m: { type: 'integer' }, b: { type: 'boolean' } } };
const P = { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, status: { type: 'string' }, k: { type: 'integer' } } };
const RULES = [
  { name: 'pos', on: ['insert', 'update'], enforcement: 'database', assert: { $gt: ['$.new.n', 0] } },
  { name: 'str', on: ['update'], when: 'assigned', enforcement: 'database', assert: { $and: [{ $ne: ['$.new.s', ''] }, { $eq: ['$.old.s', 'a'] }] } },
  { name: 'ref', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'P', match: { id: '$.new.ref', status: 'open', k: 3 } } } },
  { name: 'gone', on: ['update'], enforcement: 'database', assert: { $not: { '$exists-row': { entity: 'P', match: { id: '$.new.n' } } } } },
  { name: 'seq', on: ['insert'], enforcement: 'database', assert: { $eq: ['$.new.s', { $seq: ['a', 'b', 'it\'s', 'back\\slash'] }] } },
  { name: 'num', on: ['insert'], enforcement: 'database', assert: { $or: [{ $le: ['$.new.x', 1.5] }, { $not: { $eq: ['$.new.s', 'z'] } }] } },
  { name: 'some', on: ['insert'], enforcement: 'database', assert: { $or: [{ $exists: '$.new.s' }, { $lt: ['$.new.n', -3] }] } },
  { name: 'dollar', on: ['insert'], enforcement: 'database', assert: { $ne: ['$.new.s', '$$x'] } },
  { name: 'flag', on: ['insert'], enforcement: 'database', assert: { $ne: ['$.new.b', false] } },
  { name: 'sum', on: ['insert'], enforcement: 'database', assert: { $gt: [{ $add: ['$.new.n', 1] }, { $neg: { $sub: ['$.new.m', -2] } }] } },
  { name: 'kept', on: ['delete'], enforcement: 'database', assert: false },
];
/** @param {any[]} [rules] @param {Record<string, any>} [more] - further entities */
const modelOf = (rules = RULES, more = {}) => ({ $model: '0.1', entities: { P: { schema: P }, T: { schema: T, invariants: rules }, ...more } });
/** A second ruled table beside T. */
const U = { U: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } }, w: { type: 'integer' } } },
  invariants: [{ name: 'small', on: ['insert', 'update'], enforcement: 'database', assert: { $lt: ['$.new.w', 10] } }] } };
/** The rules by name, each as declared: the order of two rules no program shares is not recorded. @param {any[]} rules */
const byName = (rules) => Object.fromEntries(rules.map((rule) => [rule.name, rule]));
/** The report's unmapped programs, with their reasons. @param {any[]} report */
const unmappedPrograms = (report) => report.filter((row) => row.code === 'unmapped-object' && row.object.startsWith('_jaren_rule_'))
  .map((row) => [row.object, row.reason]);
/** @param {string} why */
const reason = (why) => `the store names a declared rule's program so, and it is not read back as one: ${why}`;
const NOT_PLANNED = reason('its programs are not the text the rules they read as plan (a hand edit, or a rule the reader reads otherwise)');
/** An assertion the reader does not read: a `$seq` that lists `null`. */
const NULL_ITEM = [{ name: 'nil', on: ['insert'], enforcement: 'database', assert: { $eq: ['$.new.id', { $seq: [1, null] }] } }];

/**
 * The model read back plans the programs `model` planned, reads every rule
 * back as declared, and plans no statement against itself; nor against
 * `model` where `exact` (on PostgreSQL a `numeric` key no rule reads reads
 * back as a number, a member type the plan of its table's programs follows).
 * @param {any} model @param {any} derived @param {any[]} report @param {any} dialect @param {boolean} [exact]
 */
function assertReadBack(model, derived, report, dialect, exact = true) {
  for (const [name, entity] of Object.entries(model.entities))
    assert.deepEqual(byName(derived.entities[name].invariants ?? []), byName(/** @type {any} */ (entity).invariants ?? []), name);
  assert.deepEqual(unmappedPrograms(report), []);
  // the derived model lists its entities by name, so its programs come in that order
  const programs = (/** @type {any} */ source) => planInvariants(source, { dialect }).map((item) => item.sql).sort();
  assert.deepEqual(programs(derived), programs(model));
  const ddl = (/** @type {any} */ target) => planMigration(derived, target, { dialect }).migration.steps.filter((/** @type {any} */ step) => step.kind === 'ddl');
  assert.deepEqual(ddl(derived), []);
  if (exact) assert.deepEqual(ddl(model), []);
}

/** The writes the rules refuse, on a store opened with the model read back. @param {any} store @param {any} model */
async function assertRefuses(store, model) {
  if (model.entities.T !== undefined) {
    await store.entity('P').create({ id: 1, status: 'open', k: 3 });
    const row = { n: 2, s: 'a', ref: 1, x: 1, m: 0, b: true };
    await store.entity('T').create({ ...row, id: 1 });
    await assert.rejects(store.entity('T').create({ ...row, id: 2, n: 0 }), { code: 'JD2096', message: /jaren invariant:pos/ });
    await assert.rejects(store.entity('T').create({ ...row, id: 3, ref: 9 }), { code: 'JD2096', message: /jaren invariant:ref/ });
    await assert.rejects(store.entity('T').create({ ...row, id: 4, s: 'c' }), { code: 'JD2096', message: /jaren invariant:seq/ });
    await assert.rejects(store.entity('T').create({ ...row, id: 5, b: false }), { code: 'JD2096', message: /jaren invariant:flag/ });
    await assert.rejects(store.entity('T').create({ ...row, id: 6, m: -10 }), { code: 'JD2096', message: /jaren invariant:sum/ });
    await assert.rejects(store.entity('T').update(1, { n: 1 }), { code: 'JD2096', message: /jaren invariant:gone/ });
    await assert.rejects(store.entity('T').delete(1), { code: 'JD2096', message: /jaren invariant:kept/ });
  }
  else {
    await store.entity('Booking').create({ id: 'b', startsAt: 1, endsAt: 2, room: 'held' });
    await assert.rejects(store.entity('Booking').create({ id: 'c', startsAt: 3, endsAt: 2 }), { code: 'JD2096', message: /jaren invariant:ordered/ });
  }
}

/** A SQLite file of `model` in a fresh directory. @param {any} model @param {(file: string) => Promise<void>} fn */
async function withFile(model, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'jaren-db-store-rules-'));
  try {
    const file = join(dir, 'store.db');
    await (await openStore(model, { driver: nodeDriver(), path: file })).close();
    await fn(file);
  }
  finally { removeTempDirectory(dir); }
}
/** @param {string} file @param {any} [options] */
const introspected = async (file, options = { triggers: sqliteTriggers }) => {
  const connection = await nodeDriver().open(file, {});
  try { return await introspectModel(connection, options); }
  finally { await connection.close(); }
};

describe('introspect() of a store-owned table\'s own rule programs on SQLite', () => {
  it('reads them back as the rules that plan them, and the model read back reopens the file and refuses what they refuse', async () => {
    for (const model of [modelOf(), bookingModel()]) {
      await withFile(model, async (file) => {
        const { model: derived, report } = await introspected(file);
        assertReadBack(model, derived, report, sqliteDialect);
        // the boolean member its program reads `IN (0, 1)` is a boolean again
        if (model.entities.T !== undefined) assert.equal(derived.entities.T.schema.properties.b.type, 'boolean');
        const reopened = await openStore(derived, { driver: nodeDriver(), path: file });
        try { await assertRefuses(reopened, model); }
        finally { await reopened.close(); }
      });
    }
  });

  it('reads a store namespace\'s programs back under its logical names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jaren-db-store-rules-'));
    try {
      const path = join(dir, 'store.db');
      await (await openStore(bookingModel(), { driver: nodeDriver(), path })).close();
      const store = await openStore(modelOf(), { driver: nodeDriver(), path, namespace: 'a' });
      try {
        const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
        assertReadBack(modelOf(), derived, report, sqliteDialect);
        assert.deepEqual(Object.keys(derived.entities).sort(), ['P', 'T']);
      }
      finally { await store.close(); }
    }
    finally { removeTempDirectory(dir); }
  });

  it('reads them back only through the triggers option', async () => {
    await withFile(modelOf(), async (file) => {
      const { model: derived, report } = await introspected(file, {});
      assert.equal(derived.entities.T.invariants, undefined);
      assert.deepEqual(unmappedPrograms(report).map(([object]) => object), ['_jaren_rule_1_T_delete', '_jaren_rule_1_T_insert', '_jaren_rule_1_T_update']);
    });
  });

  it('keeps every program of a table unmapped, with its reason, where one reads otherwise, and reads another table back still', async () => {
    // a hand edit of one program; a formatting-only edit reads back, as the open opens it
    await withFile(modelOf(RULES, U), async (file) => {
      const [insert] = planInvariants(modelOf(), { dialect: sqliteDialect });
      const raw = new DatabaseSync(file);
      try { raw.exec(`${/** @type {any} */ (insert).drop}; ${insert.sql.replace(' BEGIN ', '\n  BEGIN\n    ')}`); }
      finally { raw.close(); }
      assert.deepEqual(unmappedPrograms((await introspected(file)).report), []);
      const edited = new DatabaseSync(file);
      try { edited.exec(`${/** @type {any} */ (insert).drop}; ${insert.sql.replace('BEGIN', 'BEGIN SELECT 1;')}`); }
      finally { edited.close(); }
      const { model: derived, report } = await introspected(file);
      assert.equal(derived.entities.T.invariants, undefined);
      assert.deepEqual(unmappedPrograms(report).map(([, why]) => why), Array(3).fill(reason("'_jaren_rule_1_T_insert': a statement of its program is no "
        + 'check the rule lowering writes (a store-owned layout\'s rules write no row)')));
      assert.deepEqual(derived.entities.U.invariants, U.U.invariants);
    });
    // an edit that reads as a check the rules plan otherwise
    await withFile(modelOf(), async (file) => {
      const [insert] = planInvariants(modelOf(), { dialect: sqliteDialect });
      const edited = new DatabaseSync(file);
      try { edited.exec(`${/** @type {any} */ (insert).drop}; ${insert.sql.replace(' IN (0, 1)', ' IN (0, 1, 2)')}`); }
      finally { edited.close(); }
      assert.deepEqual([...new Set(unmappedPrograms((await introspected(file)).report).map(([, why]) => why))], [NOT_PLANNED]);
    });
    // an assertion the reader does not read
    await withFile(modelOf(NULL_ITEM), async (file) => {
      const { report } = await introspected(file);
      assert.deepEqual(unmappedPrograms(report), [['_jaren_rule_1_T_insert', reason("'_jaren_rule_1_T_insert': the check of the rule 'nil' is not an assertion the reader reads")]]);
    });
  });
});

describe('introspect() of a store-owned table\'s own rule programs on PostgreSQL', { skip: !PG_URL && 'JAREN_PG_URL is not set' }, () => {
  /** The rule programs' reads and the store's introspection, on a fresh schema.
   * @param {any} model @param {(context: { store: any, pool: any, schema: string, driver: (options?: any) => any, dialect: any }) => Promise<void>} fn */
  const onSchema = (model, fn) => withPostgres(async ({ pool, schema, driver }) => {
    const store = await openStore(model, { driver: driver() });
    try { await fn({ store, pool, schema, driver, dialect: postgresDialect({ searchPath: schema }) }); }
    finally { await store.close(); }
  });
  /** Replace a rule function's source as a hand edit would. @param {any} pool @param {string} schema @param {string} name
   * @param {(source: string) => string} edit */
  const editProgram = async (pool, schema, name, edit) => {
    const { rows } = await pool.query('SELECT p.prosrc FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace '
      + 'WHERE n.nspname = $1 AND p.proname = $2', [schema, name]);
    await pool.query(`CREATE OR REPLACE FUNCTION "${schema}"."${name}"() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$${edit(rows[0].prosrc)}$f$`);
  };

  it('reads them back as the rules that plan them, and the model read back reopens the schema and refuses what they refuse', async () => {
    for (const model of [modelOf(), bookingModel()]) {
      await onSchema(model, async ({ store, driver, dialect }) => {
        const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
        assertReadBack(model, derived, report, dialect, false);
        if (model.entities.T !== undefined) {
          // a numeric column its programs read as an integer, a smallint one as a boolean, typed so and no choice
          assert.deepEqual(Object.fromEntries(['n', 'ref', 'x', 'b'].map((member) => [member, derived.entities.T.schema.properties[member].type])),
            { n: 'integer', ref: 'integer', x: 'number', b: 'boolean' });
          assert.equal(derived.entities.P.schema.properties.k.type, 'integer');
          assert.deepEqual(report.filter((row) => row.code === 'lossy-type').map((row) => row.object), ['P.id', 'T.id']);
        }
        await store.close();
        const reopened = await openStore(derived, { driver: driver() });
        try { await assertRefuses(reopened, model); }
        finally { await reopened.close(); }
      });
    }
  });

  it('types a member the programs of two tables read, whichever reads it first', async () => {
    const integer = { type: 'integer' }, key = { type: 'integer', 'x-entity': { key: true } };
    /** @param {string} name @param {any} match */
    const probing = (name, match) => ({ schema: { type: 'object', properties: { id: key, r: integer } },
      invariants: [{ name: 'parent', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'Q', match } } }] });
    // two tables match the parent's two members by value; a table probes a key whose own rule reads it after the probe was read
    const model = { $model: '0.1', entities: { Q: { schema: { type: 'object', properties: { id: key, k: integer, j: integer } },
      invariants: [{ name: 'positive', on: ['insert'], enforcement: 'database', assert: { $gt: ['$.new.id', 0] } }] },
    A: probing('A', { id: '$.new.r' }), K: probing('K', { id: '$.new.r', k: 3 }), J: probing('J', { id: '$.new.r', j: 4 }) } };
    await onSchema(model, async ({ store, dialect }) => {
      const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
      assertReadBack(model, derived, report, dialect, false);
      assert.deepEqual(derived.entities.Q.schema.properties, model.entities.Q.schema.properties);
    });
  });

  it('reads back a probe keyed by a string, which a program compares by the prefix its index keys where nothing bounds it', async () => {
    const key = { type: 'integer', 'x-entity': { key: true } };
    /** @param {any} code */
    const keyed = (code) => ({ $model: '0.1', entities: { Q: { schema: { type: 'object', properties: { id: key, code: { ...code, 'x-entity': { unique: true } }, j: { type: 'integer' } } } },
      A: { schema: { type: 'object', properties: { id: key, r: { type: 'string' } } }, invariants: [
        { name: 'parent', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'Q', match: { code: '$.new.r', j: 3 } } } },
        { name: 'open', on: ['update'], enforcement: 'database', assert: { '$exists-row': { entity: 'Q', match: { code: 'open' } } } }] } } });
    const model = keyed({ type: 'string' });
    await onSchema(model, async ({ store, dialect }) => {
      const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
      assertReadBack(model, derived, report, dialect, false);
      assert.match(planInvariants(model, { dialect })[0].sql, /left\("_jaren_row"\."code", 128\) = left\(NEW\."r", 128\)/);
    });
    // a bounded one reads back as any string, so the rules read are the model's though its programs are an earlier text of theirs
    const bounded = keyed({ type: 'string', maxLength: 40 });
    await onSchema(bounded, async ({ store, driver }) => {
      const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
      assert.deepEqual(unmappedPrograms(report), []);
      assert.deepEqual(byName(derived.entities.A.invariants), byName(bounded.entities.A.invariants));
      const reopened = await openStore(derived, { driver: driver() });
      try { assert.deepEqual(reopened.earlierPrograms.map((/** @type {any} */ program) => program.spelling), [2, 2]); }
      finally { await reopened.close(); }
    });
    // a bounded one beside one nothing bounds, in one probe and in two of one program, is compared by its prefix too, so its programs read back as they are
    const text = { type: 'string' }, short = { type: 'string', maxLength: 40 };
    const mixed = { $model: '0.1', entities: { Q: { schema: { type: 'object', properties: { id: key, code: { ...text, 'x-entity': { unique: true } },
      brief: { ...short, 'x-entity': { unique: true } }, a: text, b: short } }, indexes: [{ name: 'q_ab', path: ['$.a', '$.b'], unique: true }] },
    A: { schema: { type: 'object', properties: { id: key, r: text } }, invariants: [
      { name: 'one', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'Q', match: { a: '$.new.r', b: 'x' } } } },
      { name: 'two', on: ['update'], enforcement: 'database', assert: { $and: [{ '$exists-row': { entity: 'Q', match: { code: '$.new.r' } } },
        { '$exists-row': { entity: 'Q', match: { brief: '$.new.r' } } }] } },
      { name: 'three', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'Q', match: { brief: '$.new.r' } } } }] } } };
    await onSchema(mixed, async ({ store, driver }) => {
      const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
      assert.deepEqual(unmappedPrograms(report), []);
      assert.deepEqual(byName(derived.entities.A.invariants), byName(mixed.entities.A.invariants));
      const reopened = await openStore(derived, { driver: driver() });
      try { assert.deepEqual(reopened.earlierPrograms, []); }
      finally { await reopened.close(); }
    });
  });

  it('reads back a table whose programs take the hashed name', () => {
    const table = `L${'x'.repeat(55)}`;
    const rules = [{ name: 'pos', on: ['insert', 'update'], enforcement: 'database', assert: { $gt: ['$.new.v', 0] } },
      { name: 'kept', on: ['delete'], enforcement: 'database', assert: { $ne: ['$.old.v', 7] } }];
    const model = { $model: '0.1', entities: { [table]: { schema: { type: 'object', properties: { id: { type: 'string', 'x-entity': { key: true } },
      v: { type: 'integer' } } }, invariants: rules } } };
    return onSchema(model, async ({ store, pool, schema, dialect }) => {
      const { rows } = await pool.query('SELECT t.tgname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid '
        + 'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1', [schema]);
      assert.equal(rows.length, 4);
      assert.ok(rows.every((/** @type {any} */ row) => /^_jaren_rule_[^_]+_(insert|update|delete|truncate)$/.test(row.tgname)), JSON.stringify(rows));
      const { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
      assertReadBack(model, derived, report, dialect);
    });
  });

  it('reads them back only through the triggers option', () => onSchema(modelOf(), async ({ store }) => {
    const { model: derived, report } = await store.introspect();
    assert.equal(derived.entities.T.invariants, undefined);
    assert.deepEqual(unmappedPrograms(report).map(([object]) => object),
      ['_jaren_rule_1_T_delete', '_jaren_rule_1_T_insert', '_jaren_rule_1_T_truncate', '_jaren_rule_1_T_update']);
  }));

  it('keeps every program of a table unmapped, with its reason, where one reads otherwise, and reads another table back still', async () => {
    await onSchema(modelOf(RULES, U), async ({ store, pool, schema }) => {
      // the catalog keeps a function's source verbatim, and the open compares it so: a formatting-only edit is one too
      await editProgram(pool, schema, '_jaren_rule_1_T_insert', (source) => source.replace('\n  IF', '\n    IF'));
      let { model: derived, report } = await store.introspect({ triggers: sqliteTriggers });
      assert.equal(derived.entities.T.invariants, undefined);
      assert.deepEqual([...new Set(unmappedPrograms(report).map(([, why]) => why))], [NOT_PLANNED]);
      assert.deepEqual(derived.entities.U.invariants, U.U.invariants);
      await editProgram(pool, schema, '_jaren_rule_1_T_insert', (source) => source.replace('BEGIN', 'BEGIN\n  PERFORM 1;'));
      ({ model: derived, report } = await store.introspect({ triggers: sqliteTriggers }));
      assert.deepEqual(unmappedPrograms(report).map(([, why]) => why), Array(4).fill(reason("'_jaren_rule_1_T_insert': it is not a program the rule lowering writes")));
      assert.deepEqual(derived.entities.U.invariants, U.U.invariants);
      assert.equal(derived.entities.T.schema.properties.n.type, 'number');
    });
    // a trigger the server keeps otherwise than the plan: disabled
    await onSchema(modelOf(), async ({ store, pool, schema }) => {
      await pool.query(`ALTER TABLE "${schema}"."T" DISABLE TRIGGER "_jaren_rule_1_T_delete"`);
      const { report } = await store.introspect({ triggers: sqliteTriggers });
      assert.deepEqual([...new Set(unmappedPrograms(report).map(([, why]) => why))], [NOT_PLANNED]);
    });
    // an assertion the reader does not read
    await onSchema(modelOf(NULL_ITEM), async ({ store }) => {
      const { report } = await store.introspect({ triggers: sqliteTriggers });
      assert.deepEqual(unmappedPrograms(report),
        [['_jaren_rule_1_T_insert', reason("'_jaren_rule_1_T_insert': the check of the rule 'nil' is not an assertion the reader reads")]]);
    });
  });

  it('reads a store namespace\'s programs back under its logical names, and the model read back reopens the namespace', () => withPostgres(async ({ driver, schema }) => {
    // the default namespace holds ruled tables of its own beside the namespace's
    await (await openStore(bookingModel(), { driver: driver() })).close();
    let store = await openStore(modelOf(), { driver: driver(), namespace: 'a' });
    let derived;
    try {
      const read = await store.introspect({ triggers: sqliteTriggers });
      derived = read.model;
      assertReadBack(modelOf(), derived, read.report, postgresDialect({ searchPath: schema }), false);
      assert.deepEqual(Object.keys(derived.entities).sort(), ['P', 'T']);
    }
    finally { await store.close(); }
    store = await openStore(derived, { driver: driver(), namespace: 'a' });
    try { await assertRefuses(store, modelOf()); }
    finally { await store.close(); }
  }));
});
