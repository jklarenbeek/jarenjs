//@ts-check
/**
 * @file A first run that verifies its end against a model starts where its
 * baseline's store left the database: the first link is recorded only when
 * the database holds every table
 * its baseline model owns: a file no store on that model ever opened is
 * `JD0020`, with no history written, in the default namespace and in a named
 * one alike. A chain that starts at today's model (one zero-step document
 * from that model to itself) is how a fresh namespace begins: a store opens
 * on the model, which creates its tables, the run records the zero-step
 * document, and every later link runs from there.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { migrate, migrationStatus, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

/** A keyed collection of plain documents. */
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const TODAY = { $model: '0.1', collections: { items: collection() } };
const NEXT = { $model: '0.1', collections: { items: collection(), tags: collection() } };
const genesis = planModelMigration(TODAY, TODAY, { dialect: sqliteDialect, id: '0000-genesis' }).migration;
const later = planModelMigration(TODAY, NEXT, { dialect: sqliteDialect, id: '0001-tags' }).migration;

/** Run `body` over a fresh file, removed after it. @param {(path: string) => Promise<void>} body */
const onFile = async (body) => {
  const { dbPath, cleanup } = tempDbPath();
  try { await body(dbPath); }
  finally { cleanup(); }
};

for (const namespace of [undefined, 'ledger']) {
  const label = namespace === undefined ? 'the default namespace' : `namespace '${namespace}'`;
  describe(`a first run in ${label}`, () => {
    /** @param {string} path */
    const targetOf = (path) => ({ driver: nodeDriver(), path, ...(namespace === undefined ? {} : { namespace }) });

    it('is refused JD0020 on a file no store on its baseline opened, and records nothing', () => onFile(async (path) => {
      const target = targetOf(path);
      for (const chain of [[genesis], [genesis, later]]) {
        await assert.rejects(migrate(target, chain, { baseline: TODAY, model: chain.at(-1) === later ? NEXT : TODAY }),
          (/** @type {any} */ error) => error.code === 'JD0020' && /baseline model's table 'items' does not exist/.test(error.message)
            && /no step ran/.test(error.message));
        const status = await migrationStatus(target, chain);
        assert.deepEqual(status.applied, []);
      }
    }));

    it('starts from a zero-step document at today\'s model once a store opened on it, and runs every later link', () => onFile(async (path) => {
      const target = targetOf(path);
      await (await openStore(TODAY, target)).close();
      assert.deepEqual((await migrate(target, [genesis], { baseline: TODAY, model: TODAY })).applied, ['0000-genesis']);
      assert.deepEqual((await migrate(target, [genesis, later], { baseline: TODAY, model: NEXT })).applied, ['0001-tags']);
      const status = await migrationStatus(target, [genesis, later], { model: NEXT });
      assert.deepEqual([status.applied, status.upToDate, status.drift, status.baseline], [['0000-genesis', '0001-tags'], true, null, '0000-genesis']);
      const store = await openStore(NEXT, target);
      try {
        await store.collection('tags').insert({ id: 't1' });
        assert.deepEqual(await store.collection('tags').execute([{ $for: { it: '$[*]' }, $return: '$it.id' }]), ['t1']);
      }
      finally { await store.close(); }
    }));
  });
}
