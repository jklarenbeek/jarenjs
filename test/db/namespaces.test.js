//@ts-check
/**
 * @file Store namespaces on one SQLite file: `openStore`, `migrate` and
 * `migrationStatus` take an optional `namespace` (`^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$`;
 * anything else, or a non-string, is a `TypeError` naming the option). Under a
 * namespace every bookkeeping table but the owner lease is named
 * `<namespace>__<name>`: the migration history and its identity, the change
 * log and its state, the job queue and its checkpoints. So two namespaces each
 * migrate their own chain on one file, read their own status, keep their own
 * change sequence and their own queue. Without a namespace every name is
 * exactly what it was, so a file written before namespaces opens unchanged.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { jobSchedules } from '@jarenjs/db/schedules';
import { compileRecurrence, floatingValue } from '@jarenjs/core/calendar';
import { scenarioClock, ZONE } from './schedules-scenario.js';
import { tempDbPath } from './helpers.js';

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
