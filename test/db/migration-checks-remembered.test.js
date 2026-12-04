//@ts-check
/**
 * A chain checked again answers as the first check did: an endpoint text
 * found canonical is not parsed and hashed once more, yet a fingerprint that
 * does not match it is still refused; and a run's private copies of the
 * documents are frozen with their canonical text, while the caller's own
 * documents stay as the caller wrote them.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkMigrationDocument, shapeHash, migrationChecksum, migrate, migrationStatus, planMigration, sqliteDialect, openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { canonicalizeJson } from '@jarenjs/json/canonical';
import { tempDbPath } from './helpers.js';
import { receiptText, admittedDocument } from '../../packages/db/src/migration-history.js';
import { deepFreeze } from '@jarenjs/core/object';

const model = (n) => ({ $model: '0.1', collections: Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, {
  key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'integer' } } },
}])) });
const identity = (from, to) => ({ version: 1, from: canonicalizeJson(from), to: canonicalizeJson(to) });
const exact = (from, to) => ({ $migration: '0.2', id: 'exact', from: shapeHash(from), to: shapeHash(to), identity: identity(from, to), steps: [] });

describe('migration checks remembered across calls', () => {
  it('refuses a fingerprint that does not match an endpoint text checked before', () => {
    const doc = exact(model(1), model(2));
    checkMigrationDocument(doc);
    checkMigrationDocument(doc);
    assert.throws(() => checkMigrationDocument({ ...doc, from: shapeHash(model(3)) }),
      (error) => error.code === 'JD0023' && /from fingerprint does not match identity\.from/.test(error.message));
    assert.throws(() => checkMigrationDocument({ ...doc, to: doc.from }),
      (error) => error.code === 'JD0023' && /to fingerprint does not match identity\.to/.test(error.message));
    // a text that is not canonical is refused, the same text as a canonical one's or not
    const loose = { ...doc, identity: { ...doc.identity, to: JSON.stringify(model(2), null, 1) } };
    assert.throws(() => checkMigrationDocument(loose), (error) => error.code === 'JD0023' && /identity\.to/.test(error.message));
    checkMigrationDocument(doc);
  });

  it('builds a receipt exactly as the canonical text of its document and row', () => {
    const doc = { ...exact(model(1), model(2)), id: 'naïve "quoted" \\ \u2028 \u{1F600} \n' };
    const row = canonicalizeJson({ id: doc.id, applied_at: '1', steps: '0', checksum: migrationChecksum(doc), from_hash: doc.from, to_hash: doc.to });
    const expected = canonicalizeJson({ document: canonicalizeJson(doc), row });
    assert.equal(receiptText(doc, row), expected);
    assert.equal(receiptText(admittedDocument(structuredClone(doc)), row), expected, 'from an admitted copy, its quoted text remembered');
  });

  it('reuses a frozen chain\'s copies and still refuses a caller\'s document edited in place', async (t) => {
    const { dbPath: path, cleanup } = tempDbPath();
    t.after(cleanup);
    await (await openStore(model(1), { driver: nodeDriver(), path })).close();
    const frozen = [1, 2].map((n) => deepFreeze(planMigration(model(n), model(n + 1), { dialect: sqliteDialect, id: `f${n}` }).migration));
    await migrate({ driver: nodeDriver(), path }, frozen.slice(0, 1), { baseline: model(1), model: model(2), shadowDriver: nodeDriver() });
    await migrate({ driver: nodeDriver(), path }, frozen, { baseline: model(1), model: model(3), shadowDriver: nodeDriver() });
    for (let i = 0; i < 2; i++) {
      const status = await migrationStatus({ driver: nodeDriver(), path }, frozen, { model: model(3), shadowDriver: nodeDriver() });
      assert.deepEqual([status.upToDate, status.applied], [true, ['f1', 'f2']]);
    }
    // the same documents, not frozen: an edit made in place after a run is seen at the next
    const loose = frozen.map((doc) => structuredClone(doc));
    assert.equal((await migrationStatus({ driver: nodeDriver(), path }, loose, { model: model(3), shadowDriver: nodeDriver() })).upToDate, true);
    loose[0].steps.push({ kind: 'sql', sql: 'SELECT 1', note: 'edited in place' });
    await assert.rejects(migrationStatus({ driver: nodeDriver(), path }, loose, { model: model(3), shadowDriver: nodeDriver() }),
      (error) => error.code === 'JD0022');
  });

  it('runs a chain twice on its private frozen copies and leaves the caller\'s documents untouched', async (t) => {
    const { dbPath: path, cleanup } = tempDbPath();
    t.after(cleanup);
    const docs = [1, 2, 3].map((n) => planMigration(model(n), model(n + 1), { dialect: sqliteDialect, id: `m${n}` }).migration);
    const sums = docs.map((doc) => migrationChecksum(doc));
    await (await openStore(model(1), { driver: nodeDriver(), path })).close();
    for (const k of [1, 2, 3]) {
      const chain = docs.slice(0, k);
      const status = await migrationStatus({ driver: nodeDriver(), path }, chain, { model: model(k + 1), shadowDriver: nodeDriver() });
      assert.equal(status.upToDate, false);
      await migrate({ driver: nodeDriver(), path }, chain, { baseline: model(1), model: model(k + 1), shadowDriver: nodeDriver() });
      const after = await migrationStatus({ driver: nodeDriver(), path }, chain, { model: model(k + 1), shadowDriver: nodeDriver() });
      assert.deepEqual([after.upToDate, after.applied], [true, chain.map((doc) => doc.id)]);
    }
    for (const doc of docs) assert.equal(Object.isFrozen(doc) || Object.isFrozen(doc.steps), false, 'the caller\'s documents are not frozen');
    assert.deepEqual(docs.map((doc) => migrationChecksum(doc)), sums, 'checksums answer as before');
    // an applied document edited after the fact is still refused
    const edited = docs.map((doc, i) => i === 1 ? { ...doc, steps: [...doc.steps, { kind: 'sql', sql: 'SELECT 1', note: 'x' }] } : doc);
    await assert.rejects(migrationStatus({ driver: nodeDriver(), path }, edited, { model: model(4), shadowDriver: nodeDriver() }),
      (error) => error.code === 'JD0022');
  });
});
