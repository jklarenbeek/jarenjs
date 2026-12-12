//@ts-check
/**
 * @file Store namespaces on PostgreSQL: one schema holds several namespaces,
 * each naming every object its model and its bookkeeping own
 * `<namespace>__<name>`, as one SQLite file does (MIGRATION-FORMAT §6), and
 * the default namespace beside them keeps every name it had.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, migrationStatus, openStore, planInvariants, planModelMigration, planPhysicalMigration, planTableMigration, applyTableMigration, readSchema } from '@jarenjs/db';
import { tablePlanDifference } from '../../packages/db/src/table-migration.js';
import { postgresDriver } from '@jarenjs/db/postgres';
import { preservationSchemaOf, physicalObjectKey } from '../../packages/db/src/migration-target.js';

const url = process.env.JAREN_PG_URL;
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const A0 = { $model: '0.1', collections: { a_items: collection() } };
const A1 = { $model: '0.1', collections: { a_items: collection(), a_tags: collection() } };
const B0 = { $model: '0.1', collections: { b_notes: collection() } };
const B1 = { $model: '0.1', collections: { b_notes: collection(), b_more: collection() } };

/** A model of every kind of object a namespace's model owns: a collection
 * with an index, entities with a foreign key, a many-to-many join table and
 * a database rule. */
const KINDS0 = {
  $model: '0.1',
  collections: { items: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n: { type: 'number' } } },
    key: '/id', indexes: [{ name: 'byN', path: '$.n' }] } },
  entities: {
    User: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } },
      name: { type: 'string', 'x-entity': { index: true } },
      posts: { 'x-entity': { relation: { to: 'Post', many: true, via: 'authorId', onDelete: 'cascade' } } },
      groups: { 'x-entity': { relation: { to: 'Group', many: true } } },
    } }, invariants: [{ name: 'named', on: ['insert', 'update'], enforcement: 'database', assert: { $ne: ['$.new.name', ''] } }] },
    Post: { schema: { type: 'object', required: ['pid'], properties: {
      pid: { type: 'integer', 'x-entity': { key: true } }, stars: { type: 'integer' }, authorId: { type: 'string' } } } },
    Group: { schema: { type: 'object', required: ['gid'], properties: { gid: { type: 'string', 'x-entity': { key: true } } } } },
  },
};
const KINDS1 = structuredClone(KINDS0);
/** @type {any} */ (KINDS1.collections).tags = structuredClone(KINDS0.collections.items);
const KINDS2 = structuredClone(KINDS1);
/** @type {any} */ (KINDS2.entities.Post.schema.properties).stars = { type: 'string' };

/** Write one row of each kind, all named for `tag`. @param {any} store @param {string} tag */
async function seed(store, tag) {
  await store.collection('items').insert({ id: `${tag}1`, n: 1 });
  await store.collection('tags').insert({ id: `${tag}2`, n: 2 });
  await store.entity('User').create({ id: `${tag}-u`, name: 'ada' });
  await store.entity('Group').create({ gid: `${tag}-g` });
  await store.entity('Post').create({ pid: 1, stars: 5, authorId: `${tag}-u` });
  await store.saveChanges();
  store.entity('User').link(`${tag}-u`, 'groups', `${tag}-g`);
  await store.saveChanges();
}
/** @param {any} answer */
const listOf = (answer) => [answer].flat();
/** @param {any} store */
async function readBack(store) {
  const all = [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }];
  const byN = { $for: { it: '$[*]' }, $where: { $eq: ['$it.n', 1] }, $return: '$it.id' };
  return {
    items: await store.collection('items').execute(all), tags: await store.collection('tags').execute(all),
    byN: await store.collection('items').execute([byN]), byNMode: (await store.collection('items').explain([byN])).mode,
    users: listOf(await store.execute({ $for: { u: '$.User[*]' }, $return: { id: '$u.id', name: '$u.name' } })),
    posts: listOf(await store.execute({ $for: { p: '$.Post[*]' }, $return: { pid: '$p.pid', stars: '$p.stars', authorId: '$p.authorId' } })),
    memberships: listOf(await store.execute({ $for: { j: '$.Group_User[*]' }, $return: '$j' })),
  };
}
/** @param {string} tag @param {any} [stars] */
const expected = (tag, stars = 5) => ({
  items: [`${tag}1`], tags: [`${tag}2`], byN: [`${tag}1`], byNMode: 'native',
  users: [{ id: `${tag}-u`, name: 'ada' }], posts: [{ pid: 1, stars, authorId: `${tag}-u` }],
  memberships: [{ Group_key: `${tag}-g`, User_key: `${tag}-u` }],
});

describe('PostgreSQL: store namespaces in one schema', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let pg;
  /** @type {any} */
  let admin;
  /** @type {any[]} */
  const pools = [];
  let n = 0;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
  });
  after(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => {});
    await admin?.end();
  });
  /** A fresh schema for `body`, dropped after it. @param {(target: (namespace?: string) => any, schema: string) => Promise<void>} body */
  const onSchema = async (body) => {
    const schema = `jaren_ns_${process.pid}_${++n}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    pools.push(pool);
    try {
      await body((namespace) => ({ driver: postgresDriver(pool, { schema }), ...(namespace === undefined ? {} : { namespace }) }), schema);
    }
    finally { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); }
  };
  /** @param {any} from @param {any} to @param {string} id @param {any} target */
  const link = (from, to, id, target) => {
    const migration = planModelMigration(from, to, { dialect: target.driver.dialect, id }).migration;
    migration.steps = migration.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft));
    return migration;
  };
  /** Every `kind:name` the schema holds, in name order. @param {string} schema */
  const objectsOf = async (schema) => (await admin.query(`
    SELECT 'table:' || tablename AS o FROM pg_catalog.pg_tables WHERE schemaname = $1
    UNION ALL SELECT 'index:' || indexname FROM pg_catalog.pg_indexes WHERE schemaname = $1
    UNION ALL SELECT 'view:' || viewname FROM pg_catalog.pg_views WHERE schemaname = $1
    UNION ALL SELECT 'trigger:' || t.tgname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND NOT t.tgisinternal
    UNION ALL SELECT 'sequence:' || sequencename FROM pg_catalog.pg_sequences WHERE schemaname = $1
    UNION ALL SELECT 'constraint:' || k.conname FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
      JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1
    UNION ALL SELECT 'function:' || p.proname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname = $1
    ORDER BY 1`, [schema])).rows.map((/** @type {any} */ row) => row.o);

  it('migrates one chain per namespace, and each status reads its own chain', () => onSchema(async (target, schema) => {
    const a = target('a'), b = target('b');
    const chainA = [link(A0, A1, 'a-001', a)], chainB = [link(B0, B1, 'b-001', b)];
    await (await openStore(A0, a)).close();
    await (await openStore(B0, b)).close();
    assert.deepEqual((await migrate(a, chainA, { baseline: A0, model: A1, shadow: false })).applied, ['a-001']);
    assert.deepEqual((await migrate(b, chainB, { baseline: B0, model: B1, shadow: false })).applied, ['b-001']);
    const statusA = await migrationStatus(a, chainA), statusB = await migrationStatus(b, chainB);
    assert.deepEqual([statusA.applied, statusA.pending, statusA.upToDate], [['a-001'], [], true]);
    assert.deepEqual([statusB.applied, statusB.pending, statusB.upToDate], [['b-001'], [], true]);
    const plain = await migrationStatus(target(), []);
    assert.deepEqual([plain.applied, plain.pending], [[], []]);
    assert.deepEqual((await migrate(a, chainA, { baseline: A0, model: A1, shadow: false })).skipped, ['a-001']);
    await (await openStore(A1, a)).close();
    await (await openStore(B1, b)).close();
    const objects = await objectsOf(schema);
    for (const name of ['a___jaren_migrations', 'a___jaren_migration_identity', 'b___jaren_migrations', 'b__b_more', 'a__a_tags'])
      assert.ok(objects.includes(`table:${name}`), `${name} in ${objects.join(', ')}`);
    assert.ok(!objects.some((object) => /^table:_jaren_migration/.test(object)), objects.join(', '));
  }));

  it('keeps one change log and one job queue per namespace', () => onSchema(async (target) => {
    const a = await openStore(A0, { ...target('a'), capture: { log: true }, jobs: true });
    const b = await openStore(B0, { ...target('b'), capture: { log: true }, jobs: true });
    try {
      await a.collection('a_items').insert({ id: '1' });
      await a.collection('a_items').insert({ id: '2' });
      await b.collection('b_notes').insert({ id: '3' });
      assert.deepEqual((await a.changes.page({ after: 0, limit: 10 })).items.map((/** @type {any} */ r) => r.seq), [1, 2]);
      assert.deepEqual((await b.changes.page({ after: 0, limit: 10 })).items.map((/** @type {any} */ r) => r.seq), [1]);
      await a.jobs.enqueue('mail', { to: 'ada' }, { id: 'job-1' });
      assert.equal(await b.jobs.get('job-1'), undefined);
      assert.equal((await a.jobs.claim({ kinds: ['mail'], owner: 'w' }))?.id, 'job-1');
    }
    finally { await a.close(); await b.close(); }
  }));

  it('leaves a namespace\'s bookkeeping and the other namespaces out of its drift and its introspection', () => onSchema(async (target) => {
    const a = target('a');
    const chainA = [link(A0, A1, 'a-001', a)];
    await (await openStore(B1, target('b'))).close();
    await (await openStore(A0, a)).close();
    await migrate(a, chainA, { baseline: A0, model: A1, shadow: false });
    const store = await openStore(A1, { ...a, capture: { log: true }, jobs: true });
    try {
      await store.jobs.enqueue('mail', null, { id: 'job-1' });
      await store.collection('a_items').insert({ id: '1' });
      const introspected = await store.introspect();
      assert.deepEqual(Object.keys(introspected.model?.collections ?? introspected.collections ?? {}).sort(), ['a_items', 'a_tags']);
    }
    finally { await store.close(); }
    const status = await migrationStatus(a, chainA, { model: A1 });
    assert.deepEqual([status.applied, status.drift, status.upToDate], [['a-001'], null, true]);
  }));

  it('runs a default-namespace rebuild beside a namespace whose table its temporary name would take', () => onSchema(async (target, schema) => {
    // namespace 'post' keeps a table 'rebuild': `post__rebuild`, the name the default table 'post' rebuilds through
    const P1 = { $model: '0.1', entities: { post: { schema: { type: 'object', required: ['pid'], properties: {
      pid: { type: 'integer', 'x-entity': { key: true } }, stars: { type: 'integer' } } } } } };
    const P2 = structuredClone(P1);
    /** @type {any} */ (P2.entities.post.schema.properties).stars = { type: 'string' };
    const kept = await openStore({ $model: '0.1', collections: { rebuild: collection() } }, target('post'));
    try { await kept.collection('rebuild').insert({ id: 'stays' }); }
    finally { await kept.close(); }
    const plain = target();
    const store = await openStore(P1, plain);
    try { await store.entity('post').create({ pid: 1, stars: 5 }); await store.saveChanges(); }
    finally { await store.close(); }
    const p2 = link(P1, P2, 'p2', plain);
    assert.ok(p2.steps.some((/** @type {any} */ step) => step.kind === 'rebuild' && step.table === 'post'));
    assert.deepEqual((await migrate(plain, [p2], { baseline: P1, model: P2, shadow: false })).applied, ['p2']);
    assert.equal((await migrationStatus(plain, [p2], { model: P2 })).drift, null);
    const keys = (await admin.query(`SELECT c.relname FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class c ON c.oid = x.indexrelid
      JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND x.indisprimary ORDER BY 1`, [schema])).rows.map((/** @type {any} */ row) => row.relname).filter((name) => !name.startsWith('_jaren_'));
    assert.deepEqual(keys, ['post__rebuild_pkey', 'post_pkey']);
    const after = await openStore(P2, plain);
    try {
      await after.entity('post').create({ pid: 2, stars: '7' });
      await after.saveChanges();
      assert.deepEqual(listOf(await after.execute({ $for: { p: '$.post[*]' }, $orderby: ['$p.pid'], $return: { pid: '$p.pid', stars: '$p.stars' } })),
        [{ pid: 1, stars: '5' }, { pid: 2, stars: '7' }]);
      // the key the rebuild named reads as the table's, so a duplicate is the entity's
      await assert.rejects(async () => { await after.entity('post').create({ pid: 2, stars: '8' }); await after.saveChanges(); },
        (/** @type {any} */ error) => error.code === 'JD2001' && /post/.test(String(error.message)));
    }
    finally { await after.close(); }
    const again = await openStore({ $model: '0.1', collections: { rebuild: collection() } }, target('post'));
    try { assert.deepEqual(await again.collection('rebuild').execute([{ $for: { it: '$[*]' }, $return: '$it.id' }]), ['stays']); }
    finally { await again.close(); }
  }));

  it('runs the blocks that drop a referencing key and give a key a sequence on each namespace\'s own tables', () => onSchema(async (target, schema) => {
    const model = (/** @type {string} */ rank, /** @type {boolean} */ auto) => ({ $model: '0.1', entities: {
      // the rank an index reads, whose retype rebuilds the referenced table
      User: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string', 'x-entity': { key: true } }, rank: { type: rank },
        posts: { 'x-entity': { relation: { to: 'Post', many: true, via: 'authorId', onDelete: 'cascade' } } } } },
      indexes: [{ name: 'by_rank', path: '$.rank' }] },
      Post: { schema: { type: 'object', properties: { pid: { type: 'integer', 'x-entity': auto ? { key: true, default: 'auto' } : { key: true } },
        authorId: { type: 'string' } } } } } });
    const D0 = model('integer', false), D1 = model('string', true);
    const stores = { a: target('a'), b: target('b'), d: target() };
    for (const [tag, t] of Object.entries(stores)) {
      const store = await openStore(D0, t);
      try { await store.entity('User').create({ id: `${tag}u`, rank: 1 }); await store.entity('Post').create({ pid: 10, authorId: `${tag}u` }); await store.saveChanges(); }
      finally { await store.close(); }
    }
    const d1 = link(D0, D1, 'd1', stores.a);
    // namespace 'a' replays its chain on a shadow database first, behind the same prefix
    const database = `jaren_ns_shadow_${process.pid}_${n}`;
    await admin.query(`CREATE DATABASE "${database}"`);
    const endpoint = new URL(/** @type {string} */ (url)); endpoint.pathname = `/${database}`;
    const shadowPool = new pg.Pool({ connectionString: endpoint.href, max: 2 });
    // a session the run gave up may still be closing when the database is dropped under it
    shadowPool.on('error', () => {});
    try {
      await shadowPool.query(`CREATE SCHEMA "${schema}"`);
      const shadowDriver = postgresDriver(shadowPool, { schema });
      assert.deepEqual((await migrate(stores.a, [d1], { baseline: D0, model: D1, shadowDriver })).applied, ['d1']);
      const shadowed = (await shadowPool.query(`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = $1 ORDER BY 1`, [schema])).rows
        .map((/** @type {any} */ row) => row.tablename);
      assert.ok(shadowed.includes('a__Post') && !shadowed.includes('Post'), shadowed.join(', '));
    }
    finally {
      await shadowPool.end();
      const open = async () => (await admin.query('SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE datname = $1', [database])).rows[0].n;
      for (let waited = 0; await open() > 0 && waited < 5000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    const blocks = d1.steps.flatMap((/** @type {any} */ step) => [step.sql, ...(step.create ?? [])]).filter((sql) => /^DO /.test(String(sql)));
    assert.ok(blocks.some((sql) => sql.includes('"unreference"')) && blocks.some((sql) => sql.includes('"ensure"')), blocks.join('\n'));
    for (const tag of ['a', 'b', 'd']) {
      const t = /** @type {any} */ (stores)[tag];
      if (tag !== 'a') assert.deepEqual((await migrate(t, [d1], { baseline: D0, model: D1, shadow: false })).applied, ['d1'], tag);
      assert.equal((await migrationStatus(t, [d1], { model: D1 })).drift, null, tag);
      const store = await openStore(D1, t);
      try {
        const made = await store.entity('Post').create({ authorId: `${tag}u` });
        await store.saveChanges();
        assert.equal(made.pid, 11, tag);
        await assert.rejects(async () => { await store.entity('Post').create({ authorId: 'nobody' }); await store.saveChanges(); }, tag);
        assert.deepEqual(listOf(await store.execute({ $for: { u: '$.User[*]' }, $return: { id: '$u.id', rank: '$u.rank' } })), [{ id: `${tag}u`, rank: '1' }], tag);
      }
      finally { await store.close(); }
    }
    // each namespace holds the objects the default namespace holds, behind its prefix, each sequence its own
    const objects = await objectsOf(schema);
    const own = (/** @type {string} */ prefix) => objects.filter((o) => !o.includes('_jaren_') && (prefix === ''
      ? !/:[ab]__/.test(o) : o.includes(`:${prefix}`))).map((o) => o.replace(`:${prefix}`, ':')).sort();
    assert.deepEqual(own('a__'), own(''));
    assert.deepEqual(own('b__'), own(''));
  }));

  it('opens a physical layout in each namespace on the table and index the host spelled behind its prefix, and on no other', () => onSchema(async (target, schema) => {
    const layout = { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' } },
      indexes: [{ name: 'item_name', terms: [{ by: { $sql: 'column', name: 'name' } }] }] };
    const PHYSICAL = { $model: '0.1', entities: { Item: { schema: { type: 'object', properties: {
      id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } }, physical: layout } } };
    const spell = (/** @type {string} */ table, /** @type {string} */ index, /** @type {number} */ id) => admin.query(
      `CREATE TABLE "${schema}"."${table}" ("id" bigint PRIMARY KEY, "name" text); CREATE INDEX "${index}" ON "${schema}"."${table}" ("name");
       INSERT INTO "${schema}"."${table}" VALUES (${id}, '${table}')`);
    await spell('a__item', 'a__item_name', 1);
    await spell('b__item', 'b__item_name', 2);
    await spell('item', 'item_name', 3);
    for (const [tag, t] of /** @type {[string, any][]} */ ([['a', target('a')], ['b', target('b')], ['default', target()]])) {
      const store = await openStore(PHYSICAL, t);
      try {
        await store.entity('Item').create({ id: 10, name: `${tag} new` });
        await store.saveChanges();
        assert.deepEqual(listOf(await store.execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it.name' })),
          [tag === 'default' ? 'item' : `${tag}__item`, `${tag} new`]);
      }
      finally { await store.close(); }
    }
    // an index left under its default name is the namespace's missing one
    await admin.query(`CREATE TABLE "${schema}"."c__item" ("id" bigint PRIMARY KEY, "name" text); CREATE INDEX "item_name_c" ON "${schema}"."c__item" ("name")`);
    await assert.rejects(openStore(PHYSICAL, target('c')), (/** @type {any} */ error) => error.code === 'JD0002' && /c__item_name/.test(String(error.message)));
  }));

  it('adds, changes and drops database rules in one namespace as a fresh open there installs them, the others untouched', () => onSchema(async (target, schema) => {
    const ruled = (/** @type {any} */ userRules, /** @type {any} */ postRules, /** @type {string} */ rank) => ({ $model: '0.1', entities: {
      User: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string', 'x-entity': { key: true } },
        name: { type: 'string', 'x-entity': { index: true } }, rank: { type: rank } } }, ...(userRules ? { invariants: userRules } : {}) },
      Post: { schema: { type: 'object', required: ['pid'], properties: { pid: { type: 'integer', 'x-entity': { key: true } }, by: { type: 'string' } } },
        ...(postRules ? { invariants: postRules } : {}) } } });
    const named = (/** @type {string} */ refused) => [{ name: 'named', on: ['insert', 'update'], enforcement: 'database', assert: { $ne: ['$.new.name', refused] } }];
    // a rule whose program probes another table
    const known = [{ name: 'known', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'User', match: { name: '$.new.by' } } } }];
    // R0 -> R1 changes a rule, adds a probing one and rebuilds the ruled table; R1 -> R2 drops both
    const R0 = ruled(named(''), undefined, 'integer'), R1 = ruled(named('x'), known, 'string'), R2 = ruled(undefined, undefined, 'string');
    const stores = { a: target('a'), b: target('b'), d: target() };
    for (const t of Object.values(stores)) {
      const store = await openStore(R0, t);
      try { await store.entity('User').create({ id: 'w', name: 'writer', rank: 1 }); await store.saveChanges(); }
      finally { await store.close(); }
    }
    /** Each program of `prefix`'s tables (the default namespace's for ''), its trigger, function and source with the prefix taken out.
     * @param {string} prefix */
    const programs = async (prefix) => (await admin.query(`SELECT c.relname AS table, t.tgname AS trigger, p.proname AS name, p.prosrc AS source
      FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace
      JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid WHERE s.nspname = $1 AND NOT t.tgisinternal ORDER BY 2`, [schema])).rows
      .filter((/** @type {any} */ row) => (prefix === '' ? !/^[a-z][a-z0-9]*__/.test(row.table) : row.table.startsWith(prefix)))
      .map((/** @type {any} */ row) => {
        const logical = (/** @type {string} */ name) => name.replace(`_${prefix}`, '_')
          .replace(/^_jaren_rule_(\d+)_/, (/** @type {string} */ _, /** @type {string} */ n) => `_jaren_rule_${Number(n) - prefix.length}_`);
        return `${logical(row.trigger)} ${logical(row.name)} ${row.table.slice(prefix.length)}:${String(row.source).replaceAll(`"${prefix}`, '"')}`;
      });
    const others = { b: await programs('b__'), d: await programs('') };
    assert.equal(others.b.length, 2, others.b.join('\n'));
    assert.deepEqual(others.d, others.b);
    const r1 = link(R0, R1, 'r1', stores.a), r2 = link(R1, R2, 'r2', stores.a);
    for (const [step, model, chain] of /** @type {[string, any, any[]][]} */ ([['r1', R1, [r1]], ['r2', R2, [r1, r2]]])) {
      assert.deepEqual((await migrate(stores.a, chain, { baseline: R0, model, shadow: false })).applied, [step]);
      assert.equal((await migrationStatus(stores.a, chain, { model })).drift, null, step);
      // a fresh namespace opened on the same model installs the same programs
      const fresh = target(`c${step}`);
      await (await openStore(model, fresh)).close();
      const installed = await programs('a__');
      assert.equal(installed.length, step === 'r1' ? 3 : 0, installed.join('\n'));
      assert.deepEqual(installed, await programs(`c${step}__`), step);
      assert.deepEqual({ b: await programs('b__'), d: await programs('') }, others, step);
    }
    // R1's rules held in the namespace between the two links: checked on a copy of the chain in namespace e
    const e = target('e');
    await (await openStore(R0, e)).close();
    await migrate(e, [r1], { baseline: R0, model: R1, shadow: false });
    const store = await openStore(R1, e);
    try {
      await store.entity('User').create({ id: 'u', name: '' }); await store.entity('User').create({ id: 'v', name: 'writer' }); await store.saveChanges();
      await assert.rejects(async () => { await store.entity('User').create({ id: 'x', name: 'x' }); await store.saveChanges(); },
        (/** @type {any} */ error) => error.code === 'JD2096' && /named/.test(String(error.message)));
      await store.entity('Post').create({ pid: 1, by: 'writer' }); await store.saveChanges();
      await assert.rejects(async () => { await store.entity('Post').create({ pid: 2, by: 'stranger' }); await store.saveChanges(); },
        (/** @type {any} */ error) => error.code === 'JD2096' && /known/.test(String(error.message)));
    }
    finally { await store.close(); }
    // the default namespace still refuses its empty name
    const plain = await openStore(R0, stores.d);
    try { await assert.rejects(async () => { await plain.entity('User').create({ id: 'z', name: '' }); await plain.saveChanges(); }, { code: 'JD2096' }); }
    finally { await plain.close(); }
  }));

  it('names a long table\'s rule program by its hash in a namespace as its open does, and changes it there', () => onSchema(async (target, schema) => {
    // 40 characters: its program's full name fits PostgreSQL's 63 bytes, behind the prefix it does not
    const entity = 'AuditedLedgerEntryWithADescriptiveName40';
    const ruled = (/** @type {string} */ refused) => ({ $model: '0.1', entities: { [entity]: { schema: { type: 'object', required: ['id'],
      properties: { id: { type: 'string', 'x-entity': { key: true } }, name: { type: 'string' } } },
    invariants: [{ name: 'named', on: ['insert'], enforcement: 'database', assert: { $ne: ['$.new.name', refused] } }] } } });
    const R0 = ruled(''), R1 = ruled('x');
    const a = target('a');
    await (await openStore(R0, a)).close();
    const r1 = link(R0, R1, 'r1', a);
    assert.ok(r1.steps.some((/** @type {any} */ step) => /_jaren_rule_\d+_AuditedLedger/.test(String(step.sql))), 'the logical program is the full form');
    assert.deepEqual((await migrate(a, [r1], { baseline: R0, model: R1, shadow: false })).applied, ['r1']);
    assert.equal((await migrationStatus(a, [r1], { model: R1 })).drift, null);
    const names = (await admin.query(`SELECT t.tgname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1 AND NOT t.tgisinternal`, [schema])).rows.map((/** @type {any} */ row) => row.tgname);
    assert.equal(names.length, 1, names.join());
    assert.match(names[0], /^_jaren_rule_[^_]+_insert$/);
    const store = await openStore(R1, a);
    try {
      await store.entity(entity).create({ id: 'e', name: '' }); await store.saveChanges();
      await assert.rejects(async () => { await store.entity(entity).create({ id: 'f', name: 'x' }); await store.saveChanges(); }, { code: 'JD2096' });
    }
    finally { await store.close(); }
  }));

  it('holds two namespaces and the default one in one schema, every kind of object apart, and migrates each', () => onSchema(async (target, schema) => {
    const stores = { a: target('a'), b: target('b'), d: target() };
    for (const [tag, t] of Object.entries(stores)) {
      await (await openStore(KINDS0, t)).close();
      assert.deepEqual((await migrate(t, [link(KINDS0, KINDS1, 'k1', t)], { baseline: KINDS0, model: KINDS1, shadow: false })).applied, ['k1'], tag);
      const store = await openStore(KINDS1, t);
      try { await seed(store, tag); assert.deepEqual(await readBack(store), expected(tag), tag); }
      finally { await store.close(); }
    }
    // the rule holds in each, and a duplicate key is the namespace's entity's
    const store = await openStore(KINDS1, stores.a);
    try {
      await assert.rejects(async () => { await store.entity('User').create({ id: 'a-u', name: 'again' }); await store.saveChanges(); },
        (/** @type {any} */ error) => error.code === 'JD2001' && /User/.test(String(error.message)) && !/a__/.test(String(error.message)));
      await assert.rejects(store.collection('items').insert({ id: 'a1', n: 3 }),
        (/** @type {any} */ error) => error.code === 'JD2001' && !/a__/.test(String(error.message)));
      await assert.rejects(async () => { await store.entity('User').create({ id: 'a-v', name: '' }); await store.saveChanges(); },
        (/** @type {any} */ error) => error.code === 'JD2096' && /named/.test(String(error.message)));
    }
    finally { await store.close(); }
    // a retyped column rebuilds the namespace's table, keeping its rows, the others untouched
    const k2 = link(KINDS1, KINDS2, 'k2', stores.a);
    const chainA = [link(KINDS0, KINDS1, 'k1', stores.a), k2];
    await migrate(stores.a, chainA, { baseline: KINDS0, model: KINDS2, shadow: false });
    assert.equal((await migrationStatus(stores.a, chainA, { model: KINDS2 })).drift, null);
    const rebuilt = await openStore(KINDS2, stores.a);
    try { assert.deepEqual(await readBack(rebuilt), expected('a', '5')); }
    finally { await rebuilt.close(); }
    const other = await openStore(KINDS1, stores.b);
    try { assert.deepEqual(await readBack(other), expected('b')); }
    finally { await other.close(); }
    const objects = await objectsOf(schema);
    assert.ok(objects.includes('table:a__User') && objects.includes('table:b__User') && objects.includes('table:User'), objects.join(', '));
    // the rebuilt namespace's objects are named as the untouched one's are, its primary key
    // included: no temporary left, and none of the default namespace's taken. A sequence and a
    // constraint keep the name they were created under, as they do in the default namespace
    const behind = (/** @type {string} */ prefix) => objects.filter((o) => o.split(':')[1]?.startsWith(prefix))
      .map((o) => o.replace(`:${prefix}`, ':')).filter((o) => !o.includes('_jaren_migration') && !/^(?:sequence|constraint):/.test(o));
    assert.deepEqual(behind('a__'), behind('b__'));
    // the rebuilt table's sequence and constraints keep the temporary table's name, behind the prefix
    // (PostgreSQL 18 lists each NOT NULL among them too)
    const leftover = objects.filter((o) => o.includes('rebuild'));
    assert.ok(leftover.every((o) => /^(?:constraint|sequence):a__Post__rebuild_/.test(o)), leftover.join(', '));
    assert.ok(['constraint:a__Post__rebuild_authorId_fkey', 'constraint:a__Post__rebuild_pid_check', 'sequence:a__Post__rebuild_rid_seq']
      .every((o) => leftover.includes(o)), leftover.join(', '));
  }));
  it('adopts each namespace\'s spelled objects by its own baseline receipt, which names no namespace, and each status reads its own drift', () => onSchema(async (target, schema) => {
    const PHYSICAL = { $model: '0.1', entities: { Item: { schema: { type: 'object', properties: {
      id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' } } },
      physical: { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' } } } } } };
    /** The objects a host spelled for `p` ('' for the default namespace): a table with an index, a
     * check, a serial and a default, another table referencing it, a view, a sequence and a trigger.
     * @param {string} p */
    const spell = (p) => admin.query(`
      CREATE TABLE "${schema}"."${p}item" ("id" bigint PRIMARY KEY, "name" text CHECK ("name" <> ''), "seen" bigserial);
      CREATE INDEX "${p}item_name" ON "${schema}"."${p}item" ("name");
      CREATE TABLE "${schema}"."${p}Tag" ("tid" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        "item" bigint REFERENCES "${schema}"."${p}item" ("id") ON DELETE CASCADE, "label" text DEFAULT 'none');
      CREATE SEQUENCE "${schema}"."${p}counter";
      CREATE VIEW "${schema}"."${p}names" AS SELECT "name" FROM "${schema}"."${p}item";
      CREATE FUNCTION "${schema}"."${p}stamp"() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW."label" := (SELECT "name" FROM "${schema}"."${p}item" WHERE "id" = NEW."item"); RETURN NEW; END $$;
      CREATE TRIGGER "${p}Tag_stamp" BEFORE INSERT ON "${schema}"."${p}Tag" FOR EACH ROW EXECUTE FUNCTION "${schema}"."${p}stamp"();
      INSERT INTO "${schema}"."${p}item" ("id", "name") VALUES (1, 'one'), (2, 'two');`);
    for (const p of ['a__', 'b__', '']) await spell(p);
    /** The zero-step receipt reviewed in `namespace` (the default namespace's without one): every object
     * of its inventory preserved, the inventory its own target. @param {string | undefined} namespace */
    const receiptOf = async (namespace) => {
      const connection = await target(namespace).driver.open(undefined, {});
      try {
        const catalog = await preservationSchemaOf(connection, namespace);
        return /** @type {any} */ (await planPhysicalMigration(connection, PHYSICAL, PHYSICAL, { id: '0000-baseline', steps: [],
          dispositions: Object.fromEntries(catalog.map((/** @type {any} */ o) => [physicalObjectKey(o), 'preserve'])),
          physicalTarget: { dialect: 'postgres', schema, catalog }, ...(namespace === undefined ? {} : { namespace }) }));
      }
      finally { await connection.close(); }
    };
    const receipts = { a: await receiptOf('a'), b: await receiptOf('b') };
    assert.doesNotMatch(JSON.stringify(receipts.a), /a__/);
    // the same objects in two namespaces: one document
    assert.equal(JSON.stringify(receipts.a), JSON.stringify(receipts.b));
    // and, the schema itself aside, the default namespace's own inventory of them
    const plain = await receiptOf(undefined);
    assert.deepEqual(receipts.a.physical.source, plain.physical.source.filter((/** @type {any} */ o) => o.type !== 'schema'));
    assert.ok(plain.physical.source.some((/** @type {any} */ o) => o.type === 'schema'));
    const kinds = new Set(receipts.a.physical.source.map((/** @type {any} */ o) => o.type));
    for (const kind of ['table', 'column', 'index', 'constraint', 'sequence', 'view', 'function', 'trigger', 'dependency']) assert.ok(kinds.has(kind), kind);
    for (const namespace of /** @type {const} */ (['a', 'b'])) {
      assert.deepEqual((await migrate(target(namespace), [receipts[namespace]], { baseline: PHYSICAL, model: PHYSICAL, shadow: false })).applied, ['0000-baseline']);
    }
    for (const namespace of /** @type {const} */ (['a', 'b'])) {
      const status = /** @type {any} */ (await migrationStatus(target(namespace), [receipts[namespace]], { model: PHYSICAL }));
      assert.deepEqual([status.applied, status.upToDate, status.baseline], [['0000-baseline'], true, '0000-baseline'], namespace);
      const store = await openStore(PHYSICAL, target(namespace));
      try { assert.deepEqual(listOf(await store.execute({ $for: { it: '$.Item[*]' }, $orderby: ['$it.id'], $return: '$it.name' })), ['one', 'two']); }
      finally { await store.close(); }
    }
    // the default namespace keeps no history of theirs
    assert.deepEqual((await migrationStatus(target(), [])).applied, []);
    // a receipt reviewed in `a` refuses `b` once `b`'s objects changed, naming the object by its logical name
    await admin.query(`DROP INDEX "${schema}"."b__item_name"; CREATE INDEX "b__item_name" ON "${schema}"."b__item" ("name", "id")`);
    const again = structuredClone(receipts.a);
    again.id = '0001-again';
    await assert.rejects(migrate(target('b'), [receipts.b, again], { baseline: PHYSICAL, model: PHYSICAL, shadow: false }),
      (/** @type {any} */ error) => error.code === 'JD0020' && /item_name/.test(String(error.message)) && !/b__/.test(String(error.message)));
    // an index of a namespace's table left without the prefix is refused, by its logical table
    await admin.query(`CREATE INDEX "plain_name" ON "${schema}"."a__item" ("id", "name")`);
    const connection = await target('a').driver.open(undefined, {});
    try {
      await assert.rejects(Promise.resolve().then(() => planPhysicalMigration(connection, PHYSICAL, PHYSICAL,
        { id: 'x', steps: [], dispositions: {}, physicalTarget: { dialect: 'postgres', schema, catalog: [] }, namespace: 'a' })),
        (/** @type {any} */ error) => error.code === 'JD0021' && /index:plain_name of table 'item' is not named behind namespace 'a'/.test(String(error.message)));
    }
    finally { await connection.close(); }
  }));
  it('plans a guarded table step in one namespace from its logical catalog, and runs it there and in another as each renders it again', () => onSchema(async (target, schema) => {
    const item = (/** @type {boolean} */ extra) => ({ $model: '0.1', entities: { Item: { schema: { type: 'object', properties: {
      id: { type: 'integer', 'x-entity': { key: true } }, name: { type: 'string' }, ...(extra ? { extra: { type: 'integer' } } : {}) } },
      physical: { table: 'item', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, name: { name: 'name', codec: 'text', null: 'null' },
        ...(extra ? { extra: { name: 'extra', codec: 'integer', null: 'null' } } : {}) } } } } });
    const MODEL = item(false), REVISED = item(true);
    for (const p of ['a__', 'b__'])
      await admin.query(`CREATE TABLE "${schema}"."${p}item" ("id" bigint PRIMARY KEY, "name" text); CREATE INDEX "${p}item_name" ON "${schema}"."${p}item" ("name");
        INSERT INTO "${schema}"."${p}item" VALUES (1, 'one')`);
    const preserve = (/** @type {any[]} */ catalog) => Object.fromEntries(catalog.map((o) => [physicalObjectKey(o), 'preserve']));
    const sql = 'ALTER TABLE "item" ADD COLUMN "extra" integer DEFAULT 7';
    const connection = await target('a').driver.open(undefined, {});
    let baseline, plan, upgrade;
    try {
      const before = /** @type {any[]} */ ((await readSchema(connection, undefined, 'a')).catalog);
      assert.doesNotMatch(JSON.stringify(before), /a__/);
      baseline = await planPhysicalMigration(connection, MODEL, MODEL, { id: '0000-baseline', steps: [], namespace: 'a',
        dispositions: preserve(before), physicalTarget: { dialect: 'postgres', schema, catalog: before } });
      // the reviewed target: the statement run behind the prefix once, its catalog read under the logical names, rolled back
      /** @type {any} */
      let after;
      await assert.rejects(connection.transaction(async (/** @type {any} */ tx) => {
        await tx.exec('ALTER TABLE "a__item" ADD COLUMN "extra" integer DEFAULT 7');
        after = (await readSchema(tx, undefined, 'a')).catalog;
        throw new Error('review only');
      }), /review only/);
      plan = await planTableMigration(connection, { dialect: 'postgres', schema, catalog: after },
        { id: 'widen', table: 'item', statements: [sql], dispositions: preserve(before), namespace: 'a' });
      assert.doesNotMatch(JSON.stringify(plan), /a__/);
      // a plan whose recorded options cannot be planned again over the source it names is told apart, not run
      assert.match(String(await tablePlanDifference(connection, { ...plan, options: { ...plan.options, statements: 42 } }, 'a')),
        /^cannot be planned again from its definition and options \(/);
      upgrade = await planPhysicalMigration(connection, MODEL, REVISED, { id: '0001-widen', steps: [{ kind: 'table', plan }], namespace: 'a',
        dispositions: preserve(before),
        physicalTarget: { dialect: 'postgres', schema, catalog: after } });
    }
    finally { await connection.close(); }
    for (const namespace of ['a', 'b']) {
      assert.deepEqual((await migrate(target(namespace), [baseline, upgrade], { baseline: MODEL, model: REVISED, shadow: false })).applied,
        ['0000-baseline', '0001-widen'], namespace);
      const status = /** @type {any} */ (await migrationStatus(target(namespace), [baseline, upgrade], { model: REVISED }));
      assert.deepEqual([status.upToDate, status.drift], [true, null], namespace);
      const store = await openStore(REVISED, target(namespace));
      try { assert.deepEqual(listOf(await store.execute({ $for: { it: '$.Item[*]' }, $return: '$it.extra' })), [7]); }
      finally { await store.close(); }
    }
    // applied directly, a plan of one namespace runs in another as it renders there; a second run changes nothing
    await admin.query(`CREATE TABLE "${schema}"."c__item" ("id" bigint PRIMARY KEY, "name" text); CREATE INDEX "c__item_name" ON "${schema}"."c__item" ("name")`);
    const direct = await target('c').driver.open(undefined, {});
    try {
      assert.deepEqual(await applyTableMigration(direct, plan, { namespace: 'c' }), { changed: 1 });
      assert.deepEqual(await applyTableMigration(direct, plan, { namespace: 'c' }), { changed: 0 });
    }
    finally { await direct.close(); }
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'extra'`, [schema])).rows[0].n, 3);
    // the default namespace holds no item of theirs, and a plan made in a namespace names no physical table
    assert.equal((await admin.query(`SELECT to_regclass($1) AS t`, [`"${schema}"."item"`])).rows[0].t, null);
  }));
  // A named rule, a name only its suffix pushes past PostgreSQL's bound, and one
  // hashed even on the logical table. The namespace may change which spelling fits.
  for (const table of ['items', 'historical_accounting_adjustments', 'historical_accounting_adjustments_grouped']) {
    it(`installs the store's rule names in native table plans for ${table}, on creation and upgrade`, () => onSchema(async (target, schema) => {
      const model = { $model: '0.1', entities: { Item: {
        schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } } } },
        physical: { table, columns: { id: { name: 'id', codec: 'integer', null: 'reject' } } },
        invariants: [{ name: 'keep', on: ['delete'], enforcement: 'database', assert: false }],
      } } };
      const create = `CREATE TABLE "${table}" ("id" bigint PRIMARY KEY)`;
      const connection = await target().driver.open(undefined, {});
      try {
        const programs = planInvariants(model, { dialect: connection.dialect }).map((/** @type {any} */ item) => item.sql);
        for (const text of [create, ...programs]) await connection.exec(text);
        const catalog = (await readSchema(connection)).catalog.filter((/** @type {any} */ o) => o.type !== 'schema');
        for (const namespace of ['archive', 'existing']) {
          const qualified = `"${schema}"."${namespace}__${table}"`;
          const upgrade = namespace === 'existing';
          if (upgrade) await admin.query(`CREATE TABLE ${qualified} ("id" bigint PRIMARY KEY); INSERT INTO ${qualified} VALUES (1)`);
          const before = /** @type {any[]} */ ((await readSchema(connection, undefined, namespace)).catalog);
          const plan = await planTableMigration(connection, { dialect: 'postgres', schema, catalog }, {
            id: 'keep', table, namespace, statements: upgrade ? programs : [create, ...programs],
            dispositions: Object.fromEntries(before.map((o) => [physicalObjectKey(o), 'preserve'])),
          });
          if (upgrade) {
            const { schema: shape, physical } = model.entities.Item;
            const original = { $model: model.$model, entities: { Item: { schema: shape, physical } } };
            const baseline = await planPhysicalMigration(connection, original, original, { id: 'existing', namespace, steps: [],
              dispositions: plan.physical.dispositions, physicalTarget: { dialect: 'postgres', schema, catalog: before } });
            const link = await planPhysicalMigration(connection, original, model, { id: 'guard', namespace, steps: [{ kind: 'table', plan }],
              dispositions: plan.physical.dispositions, physicalTarget: { dialect: 'postgres', schema, catalog } });
            const options = { baseline: original, model, shadow: false };
            const preview = await migrate(target(namespace), [baseline, link], { ...options, dryRun: true });
            const installed = connection.dialect.ruleProgramName(`${namespace}__${table}`, 'delete');
            assert.ok(preview.statements.some((/** @type {string} */ sql) => sql.startsWith(`CREATE TRIGGER "${installed}"`)));
            assert.deepEqual((await migrate(target(namespace), [baseline, link], options)).applied, ['existing', 'guard']);
            assert.equal((await migrationStatus(target(namespace), [baseline, link], { model })).drift, null);
          }
          else assert.ok((await applyTableMigration(connection, plan, { namespace })).changed > 0);
          assert.deepEqual(await applyTableMigration(connection, plan, { namespace }), { changed: 0 });
          const store = await openStore(model, target(namespace));
          await store.close();
          if (!upgrade) await admin.query(`INSERT INTO ${qualified} VALUES (1)`);
          await assert.rejects(admin.query(`DELETE FROM ${qualified}`), /jaren invariant:keep/);
          if (!upgrade && table === 'items') {
            // A legacy pair can read back under the right logical name while
            // the physical store cannot open it. Only an explicit repair counts.
            const correct = connection.dialect.ruleProgramName(`${namespace}__${table}`, 'delete');
            const legacy = `${namespace}__${connection.dialect.ruleProgramName(table, 'delete')}`;
            const rename = (/** @type {string} */ from, /** @type {string} */ to) =>
              admin.query(`ALTER FUNCTION "${schema}"."${from}"() RENAME TO "${to}"; ALTER TRIGGER "${from}" ON ${qualified} RENAME TO "${to}"`);
            await rename(correct, legacy);
            await assert.rejects(applyTableMigration(connection, plan, { namespace }), { code: 'JD0021', message: /explicit migration/ });
            await rename(legacy, correct);
            assert.deepEqual(await applyTableMigration(connection, plan, { namespace }), { changed: 0 });
          }
          assert.deepEqual((await admin.query(`SELECT id::int FROM ${qualified}`)).rows, [{ id: 1 }]);
        }
      }
      finally { await connection.close(); }
    }));
  }
});
