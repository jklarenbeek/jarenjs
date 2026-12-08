//@ts-check
/**
 * @file Store namespaces on one SQLite file: `openStore`, `migrate` and
 * `migrationStatus` take an optional `namespace` (`^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$`;
 * anything else, or a non-string, is a `TypeError` naming the option). Under a
 * namespace every bookkeeping table but the owner lease is named
 * `<namespace>__<name>`: the migration history and its identity, the change
 * log and its state, the job queue and its checkpoints. So are the model's own
 * tables, and every index, trigger, rule program, R*Tree and temporary named
 * from one, while queries, the change log, live queries and introspection keep
 * the model's names; a run executes its planned statements under the
 * namespace's names, and a status compares that namespace's objects alone. So
 * two namespaces each migrate their own chain on one file, a collection name
 * in each, read their own status, keep their own change sequence and their own
 * queue. A logical name of a namespace's form (`<ns>__<name>`, case folded) is
 * `JD0004` in every namespace. Without a namespace every name is exactly what
 * it was, so a file written before namespaces opens unchanged, and the default
 * namespace sees no other namespace's objects.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { adoptMigrationHistory, migrate, migrationHistory, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { jobSchedules } from '@jarenjs/db/schedules';
import { compileRecurrence, floatingValue } from '@jarenjs/core/calendar';
import { scenarioClock, ZONE } from './schedules-scenario.js';
import { tempDbPath } from './helpers.js';
import { physicalSql } from '../../packages/db/src/namespace-sql.js';
import { migrationChecksum, shapeHash } from '../../packages/db/src/migrate.js';
import { historyStatements } from '../../packages/db/src/migration-history.js';
import { engineNames } from '../../packages/db/src/engine-metadata.js';

/** A keyed collection of plain documents. */
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const A0 = { $model: '0.1', collections: { a_items: collection() } };
const A1 = { $model: '0.1', collections: { a_items: collection(), a_tags: collection() } };
const B0 = { $model: '0.1', collections: { b_notes: collection() } };
const B1 = { $model: '0.1', collections: { b_notes: collection(), b_more: collection() } };
/** @param {any} from @param {any} to @param {string} id */
const link = (from, to, id) => planModelMigration(from, to, { dialect: sqliteDialect, id }).migration;

/** The `type:name` of every object the file holds, in name order. @param {string} path */
const objectsOf = (path) => {
  const db = new DatabaseSync(path);
  try {
    return db.prepare('SELECT type, name FROM sqlite_master ORDER BY name, type').all()
      .map((row) => `${row.type}:${row.name}`);
  }
  finally { db.close(); }
};

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};

describe('store namespaces on one file', () => {
  it('migrates one chain per namespace, and each status reads its own chain', () => onFile(async (path) => {
    const a = { driver: nodeDriver(), path, namespace: 'a' }, b = { driver: nodeDriver(), path, namespace: 'b' };
    const chainA = [link(A0, A1, 'a-001')], chainB = [link(B0, B1, 'b-001')];
    await (await openStore(A0, a)).close();
    await (await openStore(B0, b)).close();
    assert.deepEqual((await migrate(a, chainA, { baseline: A0, model: A1 })).applied, ['a-001']);
    assert.deepEqual((await migrate(b, chainB, { baseline: B0, model: B1 })).applied, ['b-001']);
    const statusA = await migrationStatus(a, chainA), statusB = await migrationStatus(b, chainB);
    assert.deepEqual([statusA.applied, statusA.pending, statusA.upToDate], [['a-001'], [], true]);
    assert.deepEqual([statusB.applied, statusB.pending, statusB.upToDate], [['b-001'], [], true]);
    // the default namespace holds no history at all
    const plain = await migrationStatus({ driver: nodeDriver(), path }, []);
    assert.deepEqual([plain.applied, plain.pending], [[], []]);
    // a second run of each chain finds it applied
    assert.deepEqual((await migrate(a, chainA, { baseline: A0, model: A1 })).skipped, ['a-001']);
    assert.deepEqual((await migrate(b, chainB, { baseline: B0, model: B1 })).skipped, ['b-001']);
    // each namespace's store opens on its migrated model
    await (await openStore(A1, a)).close();
    await (await openStore(B1, b)).close();

    const objects = objectsOf(path);
    for (const name of ['a___jaren_migrations', 'a___jaren_migration_identity', 'b___jaren_migrations', 'b___jaren_migration_identity'])
      assert.ok(objects.includes(`table:${name}`), `${name} in ${objects.join(', ')}`);
    assert.ok(!objects.some((object) => /^table:_jaren_migration/.test(object)), objects.join(', '));
  }));

  it('keeps one change log per namespace', () => onFile(async (path) => {
    const a = await openStore(A0, { driver: nodeDriver(), path, namespace: 'a', capture: { log: true } });
    const b = await openStore(B0, { driver: nodeDriver(), path, namespace: 'b', capture: { log: true } });
    try {
      await a.collection('a_items').insert({ id: '1' });
      await a.collection('a_items').insert({ id: '2' });
      await b.collection('b_notes').insert({ id: '3' });
      const pageA = await a.changes.page({ after: 0, limit: 10 });
      const pageB = await b.changes.page({ after: 0, limit: 10 });
      assert.deepEqual(pageA.items.map((record) => record.seq), [1, 2]);
      assert.deepEqual(pageB.items.map((record) => record.seq), [1]);
      assert.ok(!JSON.stringify(pageA.items).includes('b_notes') && !JSON.stringify(pageB.items).includes('a_items'));
      assert.deepEqual(await a.changes.bounds(), { earliestAvailable: 1, highWatermark: 2 });
      assert.deepEqual(await b.changes.bounds(), { earliestAvailable: 1, highWatermark: 1 });
    }
    finally { await a.close(); await b.close(); }
    const objects = objectsOf(path);
    for (const name of ['a___jaren_changes', 'a___jaren_changes_state', 'b___jaren_changes', 'b___jaren_changes_state'])
      assert.ok(objects.includes(`table:${name}`), `${name} in ${objects.join(', ')}`);
    assert.ok(!objects.some((object) => /^table:_jaren_changes/.test(object)), objects.join(', '));
  }));

  it('keeps the owner lease one per file, unprefixed', () => onFile(async (path) => {
    const store = await openStore(A0, { driver: nodeDriver(), path, namespace: 'a', owner: { id: 'a', leaseMs: 30000 } });
    await store.close();
    const objects = objectsOf(path);
    assert.ok(objects.includes('table:_jaren_owner'), objects.join(', '));
    assert.ok(!objects.includes('table:a___jaren_owner'), objects.join(', '));
  }));

  it('keeps one job queue per namespace', () => onFile(async (path) => {
    const a = await openStore(A0, { driver: nodeDriver(), path, namespace: 'a', jobs: true });
    const b = await openStore(B0, { driver: nodeDriver(), path, namespace: 'b', jobs: true });
    try {
      await a.jobs.enqueue('mail', { to: 'ada' }, { id: 'job-1' });
      assert.equal((await a.jobs.counts()).pending, 1);
      assert.equal(await b.jobs.get('job-1'), undefined);
      assert.equal((await b.jobs.counts()).pending, 0);
      assert.equal(await b.jobs.claim({ kinds: ['mail'], owner: 'w' }), undefined);
      assert.equal((await a.jobs.claim({ kinds: ['mail'], owner: 'w' }))?.id, 'job-1');
    }
    finally { await a.close(); await b.close(); }
    const objects = objectsOf(path);
    for (const name of ['table:a___jaren_jobs', 'table:a___jaren_job_checkpoints', 'index:a___jaren_jobs_claim',
      'table:b___jaren_jobs', 'table:b___jaren_job_checkpoints', 'index:b___jaren_jobs_claim'])
      assert.ok(objects.includes(name), `${name} in ${objects.join(', ')}`);
    assert.ok(!objects.some((object) => /^(?:table|index):_jaren_job/.test(object)), objects.join(', '));
  }));

  it('names its schedule and replication tables for the namespace', () => onFile(async (path) => {
    const { options } = scenarioClock();
    const scheduled = await openStore(A0, { driver: nodeDriver(), path, namespace: 'a', ...options() });
    try {
      await scheduled.jobs.schedule({ id: 'd', kind: 'digest', zone: ZONE, missed: 'skip',
        series: compileRecurrence({ dtstart: floatingValue('2026-03-01', '09:00'), rrule: 'FREQ=DAILY' }) });
      assert.deepEqual((await scheduled.jobs.schedules()).map((schedule) => schedule.id), ['d']);
    }
    finally { await scheduled.close(); }
    // the default namespace's queue on the same file has no schedule table of its own
    const plain = await openStore(B0, { driver: nodeDriver(), path, jobs: { schedules: jobSchedules() } });
    try { assert.deepEqual(await plain.jobs.schedules(), []); }
    finally { await plain.close(); }
    const replicated = await openStore(A0, { driver: nodeDriver(), path, namespace: 'a', capture: { mode: 'journal' }, replication: { replica: 'r' } });
    try { await replicated.collection('a_items').insert({ id: '1' }); }
    finally { await replicated.close(); }
    const objects = objectsOf(path);
    for (const name of ['table:a___jaren_job_schedules', 'index:a___jaren_job_schedules_due', 'table:a___jaren_replica',
      'table:a___jaren_replica_rows', 'table:a___jaren_replica_receipts', 'table:a___jaren_replica_outbox',
      'table:a___jaren_replica_conflicts', 'table:a___jaren_replica_claims'])
      assert.ok(objects.includes(name), `${name} in ${objects.join(', ')}`);
    assert.ok(!objects.some((object) => /^(?:table|index):_jaren_(?:job_schedules|replica)/.test(object)), objects.join(', '));
  }));

  it('leaves a namespace\'s bookkeeping out of its drift and its introspection', () => onFile(async (path) => {
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    const chainA = [link(A0, A1, 'a-001')];
    await (await openStore(A0, a)).close();
    await migrate(a, chainA, { baseline: A0, model: A1 });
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

  it('shares one file between the default namespace and a named one', () => onFile(async (path) => {
    const M0 = { $model: '0.1', collections: { items: collection() } };
    const M1 = { $model: '0.1', collections: { items: collection(), tags: collection() } };
    const plain = { driver: nodeDriver(), path }, a = { driver: nodeDriver(), path, namespace: 'a' };
    const chainPlain = [link(M0, M1, 'm1')], chainA = [link(A0, A1, 'a-001')];
    await (await openStore(M0, plain)).close();
    assert.deepEqual((await migrate(plain, chainPlain, { baseline: M0, model: M1 })).applied, ['m1']);
    await (await openStore(A0, a)).close();
    assert.deepEqual((await migrate(a, chainA, { baseline: A0, model: A1 })).applied, ['a-001']);
    assert.deepEqual((await migrationStatus(plain, chainPlain)).applied, ['m1']);
    assert.deepEqual((await migrationStatus(a, chainA)).applied, ['a-001']);
    const first = await openStore(M1, { ...plain, capture: { log: true }, jobs: true });
    const second = await openStore(A1, { ...a, capture: { log: true }, jobs: true });
    try {
      await first.collection('items').insert({ id: '1' });
      await first.jobs.enqueue('mail', null, { id: 'job-1' });
      await second.collection('a_items').insert({ id: '2' });
      await second.collection('a_items').insert({ id: '3' });
      assert.deepEqual((await first.changes.page({ after: 0 })).items.map((record) => record.seq), [1]);
      assert.deepEqual((await second.changes.page({ after: 0 })).items.map((record) => record.seq), [1, 2]);
      assert.equal(await second.jobs.get('job-1'), undefined);
      assert.equal((await first.jobs.get('job-1'))?.id, 'job-1');
    }
    finally { await first.close(); await second.close(); }
  }));

  it('refuses a namespace outside its grammar, naming the option', async () => {
    const path = ':memory:';
    for (const namespace of ['A', 'a__b', 'a_', '_a', '1a', 'a-b', '', 7, null]) {
      const refused = { name: 'TypeError', message: /namespace/ };
      await assert.rejects(async () => openStore(A0, { driver: nodeDriver(), path, namespace }), refused, String(namespace));
      await assert.rejects(async () => migrate({ driver: nodeDriver(), path, namespace }, [], { baseline: A0 }), refused, String(namespace));
      await assert.rejects(async () => migrationStatus({ driver: nodeDriver(), path, namespace }, []), refused, String(namespace));
    }
    for (const namespace of ['a', 'shop', 'shop_t1', 'a1_2b']) {
      await (await openStore(A0, { driver: nodeDriver(), path, namespace })).close();
      await migrationStatus({ driver: nodeDriver(), path, namespace }, []);
    }
  });

  it('keeps every name of the default namespace as it was', () => onFile(async (path) => {
    const M0 = { $model: '0.1', collections: { items: collection() } };
    const M1 = { $model: '0.1', collections: { items: collection(), tags: collection() } };
    const target = { driver: nodeDriver(), path };
    await (await openStore(M0, target)).close();
    await migrate(target, [link(M0, M1, 'm1')], { baseline: M0, model: M1 });
    const store = await openStore(M1, { ...target, capture: { log: true }, jobs: true, owner: { id: 'x', leaseMs: 30000 } });
    await store.jobs.enqueue('k', null, { id: 'j1' });
    await store.collection('items').insert({ id: '1' });
    await store.close();
    assert.deepEqual(objectsOf(path), [
      'table:_jaren_changes', 'table:_jaren_changes_state', 'table:_jaren_job_checkpoints', 'table:_jaren_jobs',
      'index:_jaren_jobs_claim', 'table:_jaren_migration_identity', 'table:_jaren_migrations', 'table:_jaren_owner',
      'table:items', 'index:sqlite_autoindex__jaren_job_checkpoints_1', 'index:sqlite_autoindex__jaren_jobs_1',
      'index:sqlite_autoindex__jaren_migration_identity_1', 'index:sqlite_autoindex__jaren_migrations_1',
      'index:sqlite_autoindex_items_1', 'index:sqlite_autoindex_tags_1', 'table:tags',
    ]);
  }));
});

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
/** KINDS0 and a second collection with an index. */
const KINDS1 = structuredClone(KINDS0);
/** @type {any} */ (KINDS1.collections).tags = structuredClone(KINDS0.collections.items);
/** KINDS1 with a retyped column, which rebuilds the entity's table. */
const KINDS2 = structuredClone(KINDS1);
KINDS2.entities.Post.schema.properties.stars = { type: 'string' };
/** A planned link without its draft transforms. @param {any} from @param {any} to @param {string} id */
const linkOf = (from, to, id) => {
  const migration = link(from, to, id);
  migration.steps = migration.steps.filter((/** @type {any} */ step) => !(step.kind === 'jslt' && step.draft));
  return migration;
};
const K1 = linkOf(KINDS0, KINDS1, 'k1'), K2 = linkOf(KINDS1, KINDS2, 'k2');

/** Every `type:name:table` row of the file, the engine's own lease left out, in name order. @param {string} path */
const catalogOf = (path) => {
  const db = new DatabaseSync(path);
  try {
    return db.prepare("SELECT type, name, tbl_name AS owner FROM sqlite_master WHERE name <> '_jaren_owner' ORDER BY name, type").all()
      .map((row) => `${row.type}:${row.name}:${row.owner}`);
  }
  finally { db.close(); }
};
/** The CREATE text of each object of `prefix`, by name. @param {string} path @param {string} prefix */
const textsOf = (path, prefix) => {
  const db = new DatabaseSync(path);
  try {
    return Object.fromEntries(db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE ? ESCAPE '\\' ORDER BY name")
      .all(`${prefix.replaceAll('_', '\\_')}%`).map((row) => [row.name, row.sql]));
  }
  finally { db.close(); }
};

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
/** A query's answer as a list: a single item is answered as itself. @param {any} answer */
const listOf = (answer) => [answer].flat();
/** What a store reads back of every kind. @param {any} store */
async function readBack(store) {
  const all = [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }];
  const byN = { $for: { it: '$[*]' }, $where: { $eq: ['$it.n', 1] }, $return: '$it.id' };
  return {
    items: await store.collection('items').execute(all), tags: await store.collection('tags').execute(all),
    byN: await store.collection('items').execute([byN]), byNMode: (await store.collection('items').explain([byN])).mode,
    users: listOf(await store.execute({ $for: { u: '$.User[*]' }, $return: { id: '$u.id', name: '$u.name' } })),
    posts: listOf(await store.execute({ $for: { p: '$.Post[*]' }, $return: { pid: '$p.pid', stars: '$p.stars', authorId: '$p.authorId' } })),
    memberships: listOf(await store.execute({ $for: { j: '$.Group_User[*]' }, $return: '$j' })),
    joinMode: (await store.explain({ $for: { j: '$.Group_User[*]' }, $where: { $eq: ['$j.User_key', 'x'] }, $return: '$j' })).mode,
  };
}
/** What `readBack` answers for a store seeded with `tag`. @param {string} tag @param {any} [stars] */
const expected = (tag, stars = 5) => ({
  items: [`${tag}1`], tags: [`${tag}2`], byN: [`${tag}1`], byNMode: 'native',
  users: [{ id: `${tag}-u`, name: 'ada' }], posts: [{ pid: 1, stars, authorId: `${tag}-u` }],
  memberships: [{ Group_key: `${tag}-g`, User_key: `${tag}-u` }], joinMode: 'native',
});

/** A model of the objects named from a table: an R*Tree and its triggers, container keys and the
 * indexes beside a unique one, an interval CHECK, and rule programs that probe another table. */
const RICH = {
  $model: '0.1',
  collections: {
    places: { schema: { type: 'object', properties: { id: { type: 'string' }, at: { type: ['array', 'object'] } } }, key: '/id',
      indexes: [{ name: 'by_box', path: '$.at', derive: 'bbox', physical: 'rtree' }, { name: 'by_cell', path: '$.at', derive: 'geohash', precision: 6 }] },
    c: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' },
      q: { type: ['number', 'string'] }, n: { type: ['integer', 'string'] }, k: { type: 'string' } } },
    indexes: [{ name: 'by_q', path: '$.q' }, { name: 'by_nk', path: ['$.n', '$.k'], unique: true }] },
    wins: { schema: { type: 'object', properties: { w: { type: 'object', required: ['start', 'end'],
      properties: { start: { type: 'integer' }, end: { type: 'integer' } } } } }, identity: 'integer',
    intervals: [{ name: 'w', path: '$.w' }], indexes: [{ name: 'w_start', path: '$.w.start' }, { name: 'w_end', path: '$.w.end' }] },
  },
  entities: {
    P: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, status: { type: 'string' } } } },
    T: { schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, n: { type: 'integer' },
      s: { type: 'string' }, ref: { type: 'integer' } } },
    invariants: [
      { name: 'pos', on: ['insert', 'update'], enforcement: 'database', assert: { $gt: ['$.new.n', 0] } },
      { name: 'str', on: ['update'], when: 'assigned', enforcement: 'database', assert: { $ne: ['$.new.s', ''] } },
      { name: 'ref', on: ['insert'], enforcement: 'database', assert: { '$exists-row': { entity: 'P', match: { id: '$.new.ref', status: 'open' } } } },
    ] },
  },
};

describe('the objects of a namespace\'s model', () => {
  it('names each object as the default namespace does, behind its prefix, with the same text', () => onFile(async (path) => {
    const { dbPath: other, cleanup } = tempDbPath();
    try {
      await (await openStore(RICH, { driver: nodeDriver(), path: other })).close();
      await (await openStore(RICH, { driver: nodeDriver(), path, namespace: 'a' })).close();
      const rows = (/** @type {string} */ file) => {
        const db = new DatabaseSync(file);
        try { return db.prepare('SELECT type, name, tbl_name AS owner, sql FROM sqlite_master ORDER BY name, type').all(); }
        finally { db.close(); }
      };
      const physical = (/** @type {string} */ name) => (name.startsWith('sqlite_autoindex_') ? `sqlite_autoindex_a__${name.slice(17)}` : `a__${name}`);
      const wanted = rows(other).map((row) => ({ type: row.type, name: physical(String(row.name)), owner: physical(String(row.owner)),
        sql: row.sql === null ? null : physicalSql('a', String(row.sql)) })).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
      const held = rows(path).map((row) => ({ ...row })).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
      assert.ok(wanted.some((row) => row.type === 'trigger' && /rtree/.test(String(row.name))), JSON.stringify(wanted.map((row) => row.name)));
      assert.ok(wanted.some((row) => row.type === 'trigger' && /_jaren_rule_/.test(String(row.name))));
      assert.ok(wanted.some((row) => /\$container/.test(String(row.name))));
      assert.deepEqual(held, wanted);
      // and a link that creates them in another namespace executes the same text behind its own prefix
      const SEED = { $model: '0.1', collections: { seed: collection() } };
      const TARGET = { ...RICH, collections: { ...RICH.collections, seed: collection() } };
      const b = { driver: nodeDriver(), path, namespace: 'b' };
      await (await openStore(SEED, b)).close();
      const grow = linkOf(SEED, TARGET, 'grow');
      assert.deepEqual((await migrate(b, [grow], { baseline: SEED, model: TARGET })).applied, ['grow']);
      assert.deepEqual((await migrationStatus(b, [grow], { model: TARGET })).drift, null);
      const of = (/** @type {string} */ namespace) => rows(path).filter((row) => String(row.owner).startsWith(`${namespace}__`)
        && !/_jaren_migration|__seed/.test(String(row.owner))).map((row) => JSON.stringify(row).replaceAll(`${namespace}__`, ''))
        .sort();
      assert.deepEqual(of('b'), of('a'));
    }
    finally { cleanup(); }
  }));

  it('keeps every name of the default namespace as it was, for a model of every kind of object', () => onFile(async (path) => {
    const target = { driver: nodeDriver(), path };
    await (await openStore(KINDS0, target)).close();
    assert.deepEqual((await migrate(target, [K1, K2], { baseline: KINDS0, model: KINDS2 })).applied, ['k1', 'k2']);
    const store = await openStore(KINDS2, { ...target, capture: { log: true } });
    try { await seed(store, 'x'); }
    finally { await store.close(); }
    assert.deepEqual(catalogOf(path), [
      'table:Group:Group', 'table:Group_User:Group_User', 'index:Group_User_User_key:Group_User', 'table:Post:Post',
      'index:Post_authorId:Post', 'table:User:User', 'index:User_name:User', 'table:_jaren_changes:_jaren_changes',
      'table:_jaren_changes_state:_jaren_changes_state', 'table:_jaren_migration_identity:_jaren_migration_identity',
      'table:_jaren_migrations:_jaren_migrations', 'trigger:_jaren_rule_4_User_insert:User',
      'trigger:_jaren_rule_4_User_update:User', 'table:items:items', 'index:items_byN:items',
      'index:sqlite_autoindex_Group_1:Group', 'index:sqlite_autoindex_Group_User_1:Group_User',
      'index:sqlite_autoindex_User_1:User', 'index:sqlite_autoindex__jaren_migration_identity_1:_jaren_migration_identity',
      'index:sqlite_autoindex__jaren_migrations_1:_jaren_migrations', 'index:sqlite_autoindex_items_1:items',
      'index:sqlite_autoindex_tags_1:tags', 'table:tags:tags', 'index:tags_byN:tags',
    ]);
  }));

  it('runs the statements a chain changes a shape with as the default namespace runs them, behind its prefix', () => onFile(async (path) => {
    const doc = (/** @type {any} */ extra = {}) => ({ schema: { type: 'object', required: ['id'],
      properties: { id: { type: 'string' }, n: { type: 'number' }, ...extra } }, key: '/id' });
    const W0 = {
      $model: '0.1',
      collections: { places: RICH.collections.places, items: { ...doc(), indexes: [{ name: 'byN', path: '$.n' }] }, docs: doc() },
      entities: {
        User: KINDS0.entities.User, Group: KINDS0.entities.Group,
        Post: { schema: { type: 'object', required: ['pid'], properties: { pid: { type: 'integer', 'x-entity': { key: true } },
          stars: { type: 'integer' }, authorId: { type: 'string' } } } },
      },
    };
    // a collection and an entity renamed (its rule programs and its join table with it), a
    // collection with an R*Tree dropped, an index added and an entity column added
    const W1 = {
      $model: '0.1',
      collections: { things: { ...W0.collections.items, 'x-rename': 'items' }, docs: { ...doc(), indexes: [{ name: 'byN', path: '$.n' }] } },
      entities: {
        Member: { ...KINDS0.entities.User, 'x-rename': 'User' }, Group: KINDS0.entities.Group,
        Post: { schema: { type: 'object', required: ['pid'], properties: { ...W0.entities.Post.schema.properties,
          title: { type: 'string' } } } },
      },
    };
    // and the index dropped again
    const W2 = { ...W1, collections: { things: W0.collections.items, docs: doc() },
      entities: { ...W1.entities, Member: KINDS0.entities.User } };
    const chain = [linkOf(W0, W1, 'w1'), linkOf(W1, W2, 'w2')];
    const { dbPath: other, cleanup } = tempDbPath();
    try {
      for (const target of [{ driver: nodeDriver(), path: other }, { driver: nodeDriver(), path, namespace: 'a' },
        { driver: nodeDriver(), path, namespace: 'b' }]) {
        await (await openStore(W0, target)).close();
        assert.deepEqual((await migrate(target, chain, { baseline: W0, model: W2 })).applied, ['w1', 'w2']);
        assert.deepEqual((await migrationStatus(target, chain, { model: W2 })).drift, null);
      }
      const rows = (/** @type {string} */ file) => {
        const db = new DatabaseSync(file);
        try { return db.prepare('SELECT type, name, tbl_name AS owner, sql FROM sqlite_master ORDER BY name, type').all(); }
        finally { db.close(); }
      };
      const named = (/** @type {string} */ namespace, /** @type {string} */ name) => (name.startsWith('sqlite_autoindex_')
        ? `sqlite_autoindex_${namespace}__${name.slice(17)}` : `${namespace}__${name}`);
      for (const namespace of ['a', 'b']) {
        // the migration history is the bookkeeping's, named for the namespace on its own
        const model = (/** @type {any} */ row) => !/_jaren_migration/.test(String(row.owner));
        const wanted = rows(other).filter(model).map((row) => JSON.stringify({ type: row.type, name: named(namespace, String(row.name)),
          owner: named(namespace, String(row.owner)), sql: row.sql === null ? null : physicalSql(namespace, String(row.sql)) })).sort();
        const held = rows(path).filter((row) => model(row) && String(row.owner).startsWith(`${namespace}__`))
          .map((row) => JSON.stringify({ type: row.type, name: row.name, owner: row.owner, sql: row.sql })).sort();
        assert.deepEqual(held, wanted, namespace);
      }
      // nothing stays under a name the chain renamed or dropped
      assert.ok(!rows(path).some((row) => /places|items|(?:^|_)User(?:_|$)/.test(String(row.name))),
        JSON.stringify(rows(path).map((row) => row.name)));
    }
    finally { cleanup(); }
  }));

  it('names every object of a namespace for it, so two namespaces hold the same names on one file', () => onFile(async (path) => {
    for (const namespace of ['a', 'b']) {
      const target = { driver: nodeDriver(), path, namespace };
      await (await openStore(KINDS0, target)).close();
      assert.deepEqual((await migrate(target, [K1], { baseline: KINDS0, model: KINDS1 })).applied, ['k1']);
    }
    const a = await openStore(KINDS1, { driver: nodeDriver(), path, namespace: 'a' });
    const b = await openStore(KINDS1, { driver: nodeDriver(), path, namespace: 'b' });
    try {
      await seed(a, 'a');
      await seed(b, 'b');
      assert.deepEqual(await readBack(a), expected('a'));
      assert.deepEqual(await readBack(b), expected('b'));
      // a foreign key and a rule hold within a namespace
      await assert.rejects(async () => a.entity('Post').create({ pid: 2, authorId: 'b-u' }), { code: 'JD2005' });
      await assert.rejects(async () => b.entity('User').create({ id: 'b-v', name: '' }));
    }
    finally { await a.close(); await b.close(); }
    const rows = catalogOf(path);
    const of = (/** @type {string} */ namespace) => rows.filter((row) => row.split(':')[2].startsWith(`${namespace}__`));
    assert.equal(of('a').length + of('b').length, rows.length, rows.join('\n'));
    for (const namespace of ['a', 'b']) {
      for (const row of of(namespace)) {
        const [, name] = row.split(':');
        assert.ok(name.startsWith(`${namespace}__`) || name.startsWith(`sqlite_autoindex_${namespace}__`), row);
      }
    }
    // the same objects, each under its own namespace's name
    assert.deepEqual(of('a').map((row) => row.replaceAll('a__', '')), of('b').map((row) => row.replaceAll('b__', '')));
    assert.ok(rows.includes('trigger:a___jaren_rule_4_User_insert:a__User'), rows.join('\n'));
    assert.ok(rows.includes('index:b__Group_User_User_key:b__Group_User'), rows.join('\n'));
  }));

  it('reads each namespace\'s status and drift alone, and the default namespace sees none of theirs', () => onFile(async (path) => {
    for (const namespace of ['a', 'b']) {
      const target = { driver: nodeDriver(), path, namespace };
      await (await openStore(KINDS0, target)).close();
      await migrate(target, [K1], { baseline: KINDS0, model: KINDS1 });
      const store = await openStore(KINDS1, { ...target, capture: { log: true }, jobs: true });
      try { await seed(store, namespace); }
      finally { await store.close(); }
    }
    for (const namespace of ['a', 'b']) {
      const status = await migrationStatus({ driver: nodeDriver(), path, namespace }, [K1], { model: KINDS1 });
      assert.deepEqual([status.applied, status.drift, status.upToDate], [['k1'], null, true], namespace);
      const store = await openStore(KINDS1, { driver: nodeDriver(), path, namespace });
      try {
        const introspected = await store.introspect();
        assert.deepEqual(Object.keys(introspected.model.collections).sort(), ['items', 'tags'], namespace);
        assert.deepEqual(Object.keys(introspected.model.entities).sort(), ['Group', 'Post', 'User'], namespace);
      }
      finally { await store.close(); }
    }
    // the default namespace on the same file: its own model, no drift, none of theirs
    const NOTES = { $model: '0.1', collections: { notes: collection() } };
    const plain = { driver: nodeDriver(), path };
    const store = await openStore(NOTES, plain);
    try {
      await store.collection('notes').insert({ id: '1' });
      const introspected = await store.introspect();
      assert.deepEqual(Object.keys(introspected.model.collections), ['notes']);
      assert.equal(introspected.model.entities, undefined);
    }
    finally { await store.close(); }
    const status = await migrationStatus(plain, [], { model: NOTES });
    assert.deepEqual([status.drift, status.upToDate], [null, true]);
    // a namespace that never migrated nor kept any table of the engine's is unseen too
    await (await openStore(B0, { driver: nodeDriver(), path, namespace: 'c' })).close();
    assert.deepEqual((await migrationStatus(plain, [], { model: NOTES })).drift, null);
    assert.deepEqual((await migrationStatus({ driver: nodeDriver(), path, namespace: 'a' }, [K1], { model: KINDS1 })).drift, null);
  }));

  it('reports logical names in its change log and its live queries', () => onFile(async (path) => {
    const store = await openStore(KINDS1, { driver: nodeDriver(), path, namespace: 'a', capture: { log: true } });
    try {
      const live = await store.collection('items').live([{ $for: { it: '$[*]' }, $return: '$it.id' }]);
      /** @type {any[]} */
      const events = [];
      live.subscribe((/** @type {any} */ event) => events.push(event.patch));
      await seed(store, 'a');
      assert.deepEqual(live.result.rows, ['a1']);
      assert.deepEqual(events, [[{ op: 'add', path: '/rows/0', value: 'a1' }]]);
      live.close();
      const page = await store.changes.page({ after: 0, limit: 100 });
      const text = JSON.stringify(page.items);
      assert.ok(!text.includes('a__'), text);
      for (const name of ['/items/', '/tags/', '/User/', '/Post/', '/Group/', '/Group_User/'])
        assert.ok(text.includes(`"${name}`) || text.includes(`"path":"${name}`), `${name} in ${text}`);
    }
    finally { await store.close(); }
    const session = await openStore(KINDS1, { driver: nodeDriver(), path, namespace: 'b', capture: true });
    try {
      const live = await session.collection('items').live([{ $for: { it: '$[*]' }, $return: '$it.id' }]);
      await seed(session, 'b');
      assert.deepEqual(live.result.rows, ['b1']);
      live.close();
    }
    finally { await session.close(); }
  }));

  it('rebuilds a table of one namespace, keeping its rows, and leaves the other namespace untouched', () => onFile(async (path) => {
    for (const namespace of ['a', 'b']) {
      const target = { driver: nodeDriver(), path, namespace };
      await (await openStore(KINDS0, target)).close();
      await migrate(target, [K1], { baseline: KINDS0, model: KINDS1 });
      const store = await openStore(KINDS1, target);
      try { await seed(store, namespace); }
      finally { await store.close(); }
    }
    const before = textsOf(path, 'b__');
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    assert.ok(K2.steps.some((/** @type {any} */ step) => step.kind === 'rebuild' && step.table === 'Post'));
    assert.deepEqual((await migrate(a, [K1, K2], { baseline: KINDS0, model: KINDS2 })).applied, ['k2']);
    assert.deepEqual(textsOf(path, 'b__'), before);
    assert.ok(!Object.keys(textsOf(path, '')).some((name) => /rebuild/.test(name)));
    assert.deepEqual((await migrationStatus(a, [K1, K2], { model: KINDS2 })).drift, null);
    assert.deepEqual((await migrationStatus({ ...a, namespace: 'b' }, [K1], { model: KINDS1 })).drift, null);
    const storeA = await openStore(KINDS2, a), storeB = await openStore(KINDS1, { ...a, namespace: 'b' });
    try {
      assert.deepEqual(await readBack(storeA), expected('a', '5'));
      assert.deepEqual(await readBack(storeB), expected('b'));
    }
    finally { await storeA.close(); await storeB.close(); }
  }));

  it('refuses a logical name a namespace would give one of its objects, in every namespace', async () => {
    const named = (/** @type {string} */ name) => ({ $model: '0.1', collections: { [name]: collection() } });
    const user = { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string', 'x-entity': { key: true } },
      groups: { 'x-entity': { relation: { to: 'Group', many: true, through: 'a__members' } } } } } };
    const group = { schema: { type: 'object', required: ['gid'], properties: { gid: { type: 'string', 'x-entity': { key: true } } } } };
    for (const namespace of [undefined, 'a', 'b']) {
      const options = { driver: nodeDriver(), path: ':memory:', ...(namespace === undefined ? {} : { namespace }) };
      // SQLite compares table names with ASCII case folded: 'A__x' is namespace 'a''s 'x'
      for (const model of [named('a__x'), named('A__x'), named('Shop_T1__x'), { $model: '0.1', entities: { a__User: group } },
        { $model: '0.1', entities: { User: user, Group: group } }])
        await assert.rejects(async () => openStore(model, options), { code: 'JD0004', message: /namespace/ }, `${namespace} ${JSON.stringify(model)}`);
      // a name of no namespace's form is an ordinary one
      for (const name of ['a_x', '_a__x', 'x__', 'a1x__', 'a_b'])
        await (await openStore(named(name), options)).close();
    }
  });
});

/** The tables, history included, a namespace keeps on the file. @param {string} path @param {string} namespace */
const tablesOf = (path, namespace) => objectsOf(path).filter((object) => object.startsWith(`table:${namespace}__`));
/** The ids of a collection's documents, in id order. @param {any} store @param {string} name */
const idsOf = (store, name) => store.collection(name).execute([{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.id' }]);

describe('the contract-only chain of a namespace', () => {
  /** A link that also carries `steps` after the planner's own. @param {any[]} steps */
  const withSteps = (...steps) => {
    const migration = link(A0, A1, 'a-001');
    migration.steps.push(...steps);
    return migration;
  };
  const extraDdl = { kind: 'ddl', sql: 'CREATE TABLE IF NOT EXISTS "a_tags" ("key" TEXT PRIMARY KEY, "doc" BLOB NOT NULL) STRICT', note: 'by hand' };

  it('runs ddl over the link\'s own tables as the default namespace does, and refuses ddl that names another table, before anything runs', () => onFile(async (path) => {
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    await (await openStore(A0, a)).close();
    const before = objectsOf(path);
    const RULE = "namespace 'a' does not run: in a namespace a chain holds only declared steps: the planner's own sql and "
      + "derive steps for each document's endpoints (identity.from -> identity.to), ddl and rebuild steps over those "
      + "endpoints' own tables (as any release's planner spelled them), table steps planTableMigration renders again in "
      + "the namespace, upgrades planColumnUpgrade and planProgramUpgrade render again in the namespace, and jslt and "
      + "query steps; host steps, hand-written sql or table steps, and a physical plan's "
      + 'hand-written steps are refused';
    for (const [sql, table] of [['CREATE INDEX "a_elsewhere" ON "elsewhere" ("key")', 'another table'],
      ['CREATE INDEX "a_owner" ON "_jaren_owner" ("slot")', 'an engine table']]) {
      for (const dryRun of [false, true]) {
        await assert.rejects(migrate(a, [withSteps({ kind: 'ddl', sql })], { baseline: A0, model: A1, dryRun }), {
          code: 'JD0021',
          message: "JD0021: migration 'a-001' step 1 (ddl) is not the planner's rendering of the document's endpoints, "
            + `nor a ddl or rebuild step over their own tables alone, which ${RULE}`,
        }, table);
      }
    }
    assert.deepEqual(objectsOf(path), before);
    // an earlier spelling of a step over the link's own table runs, as outside a namespace
    assert.deepEqual((await migrate(a, [withSteps(extraDdl)], { baseline: A0, model: A1 })).applied, ['a-001']);
    assert.ok(objectsOf(path).includes('table:a__a_tags'));
    const { dbPath: other, cleanup } = tempDbPath();
    try {
      const target = { driver: nodeDriver(), path: other };
      await (await openStore(A0, target)).close();
      assert.deepEqual((await migrate(target, [withSteps(extraDdl)], { baseline: A0, model: A1 })).applied, ['a-001']);
    }
    finally { cleanup(); }
  }));

  it('leaves a planner step a link left out to the acceptance, as the default namespace does', () => onFile(async (path) => {
    const lacking = link(A0, A1, 'a-001');
    lacking.steps = [];
    /** @type {any[]} */
    const outcomes = [];
    for (const namespace of ['a', undefined]) {
      const target = { driver: nodeDriver(), path, ...(namespace === undefined ? {} : { namespace }) };
      await (await openStore(A0, target)).close();
      outcomes.push(await migrate(target, [lacking], { baseline: A0, model: A1 }).then(() => 'applied', (error) => error.code));
    }
    assert.equal(outcomes[0], outcomes[1]);
  }));

  it('refuses a sql step and a host step in a namespace, naming the step and the rule', () => onFile(async (path) => {
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    await (await openStore(A0, a)).close();
    const before = objectsOf(path);
    const touch = { kind: 'sql', sql: 'UPDATE "a_items" SET "doc" = "doc"', note: 'touch every row' };
    await assert.rejects(migrate(a, [withSteps(touch)], { baseline: A0, model: A1 }),
      { code: 'JD0021', message: /^JD0021: migration 'a-001' step 1 \(sql\) is not the planner's rendering .*hand-written sql or table steps, and a physical plan's hand-written steps are refused$/ });
    const host = { kind: 'host', run: 'fill', version: '1' };
    const hosts = { fill: { version: '1', run: () => undefined } };
    await assert.rejects(migrate(a, [withSteps(host)], { baseline: A0, model: A1, hosts }),
      { code: 'JD0021', message: /^JD0021: migration 'a-001' step 1 is a host step, which namespace 'a' does not run: in a namespace a chain holds only declared steps/ });
    assert.deepEqual(objectsOf(path), before);
  }));

  it('runs a planner chain with jslt and query steps in a namespace, from a zero-step baseline', () => onFile(async (path) => {
    const named = (/** @type {string[]} */ required) => ({ schema: { type: 'object', required,
      properties: { id: { type: 'string' }, name: { type: 'string' } } }, key: '/id' });
    const N0 = { $model: '0.1', collections: { people: named(['id']) } };
    const N1 = { $model: '0.1', collections: { people: named(['id', 'name']), teams: collection() } };
    const baseline = planModelMigration(N0, N0, { dialect: sqliteDialect, id: 'a-000' }).migration;
    assert.deepEqual(baseline.steps, []);
    const grow = link(N0, N1, 'a-001');
    const draft = grow.steps.findIndex((/** @type {any} */ step) => step.kind === 'jslt' && step.draft === true);
    assert.ok(draft >= 0 && grow.steps.some((/** @type {any} */ step) => step.kind === 'ddl'), JSON.stringify(grow.steps));
    grow.steps.splice(draft, 1,
      { kind: 'jslt', collection: 'people', stylesheet: [{ match: '$', body: { id: '$.id', name: { $concat: [{ $default: ['$.name', 'nobody'] }, '!'] } } }] },
      { kind: 'query', collection: 'people', assert: { $for: { it: '$[*]' }, $where: { $empty: '$it.name' }, $return: '$it.id' } });
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    const first = await openStore(N0, a);
    try {
      await first.collection('people').insert({ id: 'p1', name: 'ada' });
      await first.collection('people').insert({ id: 'p2' });
    }
    finally { await first.close(); }
    assert.deepEqual((await migrate(a, [baseline], { baseline: N0, model: N0 })).applied, ['a-000']);
    assert.equal((await migrationStatus(a, [baseline])).baseline, 'a-000');
    assert.deepEqual((await migrate(a, [baseline, grow], { baseline: N0, model: N1 })).applied, ['a-001']);
    assert.deepEqual((await migrationStatus(a, [baseline, grow], { model: N1 })).drift, null);
    const store = await openStore(N1, a);
    try {
      assert.deepEqual(await store.collection('people').execute([{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: '$it.name' }]), ['ada!', 'nobody!']);
      await store.collection('teams').insert({ id: 't1' });
      assert.deepEqual(await idsOf(store, 'teams'), ['t1']);
    }
    finally { await store.close(); }
    assert.deepEqual(tablesOf(path, 'a').filter((name) => !/_jaren_/.test(name)), ['table:a__people', 'table:a__teams']);
  }));

  it('runs the planner\'s own rebuild and rename steps in a namespace, its columns in the order the model declares them', () => onFile(async (path) => {
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    await (await openStore(KINDS0, a)).close();
    assert.deepEqual((await migrate(a, [K1, K2], { baseline: KINDS0, model: KINDS2 })).applied, ['k1', 'k2']);
    // an entity whose members are declared out of name order, added and then renamed
    const zed = { schema: { type: 'object', required: ['zid'], properties: { zid: { type: 'string', 'x-entity': { key: true } },
      name: { type: 'string', 'x-entity': { index: true } }, age: { type: 'integer' } } } };
    const Z1 = { ...KINDS2, entities: { ...KINDS2.entities, Zed: zed } };
    const Z2 = { ...KINDS2, entities: { ...KINDS2.entities, Zee: { ...zed, 'x-rename': 'Zed' } } };
    const chain = [K1, K2, link(KINDS2, Z1, 'z1'), link(Z1, Z2, 'z2')];
    assert.match(chain[2].steps[0].sql, /\("zid" TEXT PRIMARY KEY, "name" TEXT, "age" INTEGER/);
    assert.deepEqual((await migrate(a, chain, { baseline: KINDS0, model: Z2 })).applied, ['z1', 'z2']);
    assert.deepEqual((await migrationStatus(a, chain, { model: Z2 })).drift, null);
  }));

  it('adopts a legacy history in a namespace only when its runs can extend it', () => onFile(async (path) => {
    const a = { driver: nodeDriver(), path, namespace: 'a' };
    await (await openStore(A0, a)).close();
    // a legacy history in the namespace's own history table, as an earlier runtime recorded one
    const seed = async (/** @type {any} */ legacy) => {
      const connection = await nodeDriver().open(path);
      try {
        const sql = historyStatements(connection.dialect, engineNames('a'));
        await connection.exec(sql.create);
        await connection.exec(`DELETE FROM "${engineNames('a').history}"`);
        const insert = connection.prepare(sql.insert);
        insert.run([legacy.id, 1234, legacy.from, legacy.to, migrationChecksum(legacy), legacy.steps.length]);
        insert.finalize?.();
      }
      finally { await connection.close(); }
    };
    const hosted = { $migration: '0.1', id: 'a-legacy', from: shapeHash(A0), to: shapeHash(A0), steps: [{ kind: 'host', run: 'fill', version: '1' }] };
    await seed(hosted);
    const before = objectsOf(path);
    await assert.rejects(async () => adoptMigrationHistory(a, [hosted], { observed: await migrationHistory(a), model: A0 }),
      { code: 'JD0021', message: /^JD0021: migration 'a-legacy' step 0 is a host step, which namespace 'a' does not run: / });
    assert.deepEqual(objectsOf(path), before, 'nothing recorded');
    const plain = { $migration: '0.1', id: 'a-legacy', from: shapeHash(A0), to: shapeHash(A0), steps: [] };
    await seed(plain);
    assert.deepEqual(await adoptMigrationHistory(a, [plain], { observed: await migrationHistory(a), model: A0 }), { adopted: 1, unchanged: 0 });
    const next = link(A0, A1, 'a-001');
    assert.deepEqual((await migrate(a, [plain, next], { baseline: A0, model: A1 })).applied, ['a-001']);
    assert.deepEqual((await migrationStatus(a, [plain, next], { model: A1 })).upToDate, true);
  }));
});

describe('the rebuild temporary', () => {
  it('runs a default-namespace rebuild beside a namespace whose table its old temporary name would take', () => onFile(async (path) => {
    // namespace 'post' keeps a table 'rebuild': `post__rebuild`, the name SQLite compares 'Post__rebuild' to
    const other = { driver: nodeDriver(), path, namespace: 'post' };
    const kept = await openStore({ $model: '0.1', collections: { rebuild: collection() } }, other);
    try { await kept.collection('rebuild').insert({ id: 'stays' }); }
    finally { await kept.close(); }
    const plain = { driver: nodeDriver(), path };
    const store = await openStore(KINDS1, plain);
    try { await seed(store, 'x'); }
    finally { await store.close(); }
    assert.ok(K2.steps.some((/** @type {any} */ step) => step.kind === 'rebuild' && step.table === 'Post' && step.create[0].includes('"Post__rebuild"')));
    const dry = await migrate(plain, [K2], { baseline: KINDS1, model: KINDS2, dryRun: true });
    assert.ok(dry.statements.includes('ALTER TABLE "_jaren_rebuild_Post" RENAME TO "Post"'), dry.statements.join('\n'));
    assert.ok(!dry.statements.some((/** @type {string} */ sql) => sql.includes('Post__rebuild')), dry.statements.join('\n'));
    assert.deepEqual((await migrate(plain, [K2], { baseline: KINDS1, model: KINDS2 })).applied, ['k2']);
    assert.deepEqual((await migrationStatus(plain, [K2], { model: KINDS2 })).drift, null);
    const after = await openStore(KINDS2, plain);
    try { assert.deepEqual(await readBack(after), expected('x', '5')); }
    finally { await after.close(); }
    const again = await openStore({ $model: '0.1', collections: { rebuild: collection() } }, other);
    try { assert.deepEqual(await idsOf(again, 'rebuild'), ['stays']); }
    finally { await again.close(); }
    assert.ok(!objectsOf(path).some((object) => /_jaren_rebuild/.test(object)), objectsOf(path).join(', '));
  }));
});
