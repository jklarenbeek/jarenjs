//@ts-check
/**
 * @file One chain of models, a document per dialect (MIGRATION-FORMAT §6.4).
 * `renderMigrationChain` renders a chain planned for SQLite for PostgreSQL
 * from the two models each link's identity carries: it renders exactly what
 * the planner plans on PostgreSQL for those endpoints, carries a jslt or host
 * transform an author wrote where the planner's draft stood, takes the
 * target's statement for a draft the source settled by SQL, names the source
 * steps the planner does not render, and holds a supplied twin to the link's
 * endpoints. `compareMigrationChains` proves two
 * chains twins link by link.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareMigrationChains, planModelMigration, renderMigrationChain, sqliteDialect } from '@jarenjs/db';
import { postgresDialect } from '@jarenjs/db/postgres';
import { spelledBefore } from './spelled-before.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/earlier-release-plans.json', import.meta.url), 'utf8'));
const postgres = postgresDialect({ searchPath: fixture.schema });
const coded = (/** @type {string} */ code, /** @type {RegExp} */ pattern) => (/** @type {any} */ error) => error.code === code && pattern.test(error.message);

describe('a chain planned for SQLite, rendered for PostgreSQL', () => {
  it('is what the planner plans on PostgreSQL for each link\'s two models, and the chains are twins', () => {
    for (const [name, chain] of Object.entries(fixture.chains)) {
      const out = renderMigrationChain(chain.documents.sqlite, { source: sqliteDialect, target: postgres });
      // a rule function whose probe locks, which this release spells anew and the fixture holds as the previous spelling did
      assert.deepEqual(out.documents.map((/** @type {any} */ document, /** @type {number} */ i) => spelledBefore(document, chain.models[i + 1], postgres)),
        chain.documents.postgres, name);
      assert.deepEqual(out.rendered, chain.documents.sqlite.map((/** @type {any} */ document) => document.id));
      assert.deepEqual(compareMigrationChains(chain.documents.sqlite, out.documents), []);
      // and back again
      assert.deepEqual(renderMigrationChain(out.documents, { source: postgres, target: sqliteDialect }).documents, chain.documents.sqlite);
    }
  });

  it('names every link that needs a twin in one refusal', () => {
    // a column layout changed between two models: the host plans it, never the planner
    const layout = (/** @type {string} */ type) => ({ $model: '0.1', entities: { T: {
      schema: { type: 'object', properties: { id: { type: 'integer', 'x-entity': { key: true } }, v: { type } } },
      physical: { table: 't', columns: { id: { name: 'id', codec: 'integer', null: 'reject' }, v: { name: 'v', codec: type === 'string' ? 'text' : 'integer', null: 'reject' } } } } } });
    const link = (/** @type {string} */ id, /** @type {any} */ from, /** @type {any} */ to) =>
      ({ version: 1, id, from: 'x', to: 'y', identity: { from: JSON.stringify(from), to: JSON.stringify(to) }, steps: [] });
    const chain = [link('0001-text', layout('integer'), layout('string')), link('0002-back', layout('string'), layout('integer')),
      { version: 1, id: '0003-bare', steps: [] }];
    assert.throws(() => renderMigrationChain(chain, { source: sqliteDialect, target: postgres }), (/** @type {any} */ error) => {
      assert.equal(error.code, 'JD0021');
      assert.match(error.message, /^JD0021: 3 links need a twin on postgres:\n {2}- migration '0001-text' is not planned from its two models \(.*planTableMigration.*\): supply its twin\n {2}- migration '0002-back' .*\n {2}- migration '0003-bare' carries no identity/s);
      return true;
    });
    // one is refused as it was alone
    assert.throws(() => renderMigrationChain([chain[0]], { source: sqliteDialect, target: postgres }), coded('JD0021', /^JD0021: migration '0001-text' is not planned from its two models/));
    // a malformed link is no missing twin: it fails as it is
    const items = { $model: '0.1', collections: { items: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' } } };
    const grown = { $model: '0.1', collections: { ...items.collections, more: items.collections.items } };
    const plain = planModelMigration(items, grown, { dialect: sqliteDialect, id: '0004-plain' }).migration;
    assert.throws(() => renderMigrationChain([chain[0], { ...plain, steps: null }], { source: sqliteDialect, target: postgres }), TypeError);
    // a supplied twin settles its link, and the rest are still named
    assert.throws(() => renderMigrationChain(chain, { source: sqliteDialect, target: postgres, supplied: [chain[0]] }), coded('JD0021', /^JD0021: 2 links need a twin/));
  });

  it('keeps the transform an author wrote in place of the planner\'s draft', () => {
    const col = (/** @type {any} */ n) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n } }, key: '/id' });
    const from = { $model: '0.1', collections: { items: col({ type: 'number' }) } };
    const to = { $model: '0.1', collections: { items: col({ type: 'integer' }) } };
    const transform = { kind: 'jslt', collection: 'items', stylesheet: [{ match: '$', body: { id: '$.id', n: 0 } }] };
    const document = planModelMigration(from, to, { dialect: sqliteDialect, id: '0001-whole', transform }).migration;
    const twin = planModelMigration(from, to, { dialect: postgres, id: '0001-whole', transform }).migration;
    assert.deepEqual(renderMigrationChain([document], { source: sqliteDialect, target: postgres }).documents, [twin]);
    const host = { kind: 'host', run: 'repair', version: '1' };
    assert.deepEqual(renderMigrationChain([planModelMigration(from, to, { dialect: sqliteDialect, id: '0001-whole', transform: host }).migration],
      { source: sqliteDialect, target: postgres }).documents, [planModelMigration(from, to, { dialect: postgres, id: '0001-whole', transform: host }).migration]);
  });

  it('takes what settles a draft on the target by link, and refuses a draft settled by a statement it cannot render', () => {
    const col = (/** @type {any} */ n) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n } }, key: '/id' });
    const from = { $model: '0.1', collections: { items: col({ type: 'number' }) } };
    const to = { $model: '0.1', collections: { items: col({ type: 'integer' }) } };
    const settle = { kind: 'sql', sql: 'UPDATE "items" SET "doc" = json_set("doc", \'$.n\', 0)' };
    const document = planModelMigration(from, to, { dialect: sqliteDialect, id: '0001-whole', transform: settle }).migration;
    assert.throws(() => renderMigrationChain([document], { source: sqliteDialect, target: postgres }),
      coded('JD0021', /'0001-whole' settles a draft .*transforms\['0001-whole'\]/));
    const own = { kind: 'sql', sql: 'UPDATE "items" SET "doc" = jsonb_set("doc", \'{n}\', \'0\')' };
    const out = renderMigrationChain([document], { source: sqliteDialect, target: postgres, transforms: { '0001-whole': own } });
    assert.deepEqual(out.documents, [planModelMigration(from, to, { dialect: postgres, id: '0001-whole', transform: own }).migration]);
    assert.deepEqual(out.differs, [{ id: '0001-whole', steps: [document.steps.findIndex((/** @type {any} */ step) => step.kind === 'sql' && step.sql === settle.sql)] }]);
    // a draft the source deleted goes on the target too; null says so where the source holds a statement as well
    const deleted = { ...document, steps: planModelMigration(from, to, { dialect: sqliteDialect, id: '0001-whole' }).migration.steps.filter((/** @type {any} */ step) => step.draft !== true) };
    const twin = planModelMigration(from, to, { dialect: postgres, id: '0001-whole' }).migration;
    const withoutDraft = { ...twin, steps: twin.steps.filter((/** @type {any} */ step) => step.draft !== true) };
    assert.deepEqual(renderMigrationChain([deleted], { source: sqliteDialect, target: postgres }).documents, [withoutDraft]);
    assert.deepEqual(renderMigrationChain([document], { source: sqliteDialect, target: postgres, transforms: { '0001-whole': null } }).documents, [withoutDraft]);
  });

  it('renders a link whose source holds a step today\'s planner does not, names that step, and holds a supplied twin to the link\'s endpoints', () => {
    const chain = fixture.chains.collections;
    const edited = structuredClone(chain.documents.sqlite);
    // the first link plans no draft: a statement added there is no draft's settlement
    edited[0].steps.push({ kind: 'sql', sql: 'UPDATE "items" SET "doc" = json_set("doc", \'$.n\', 0)' });
    const out = renderMigrationChain(edited, { source: sqliteDialect, target: postgres });
    assert.deepEqual([out.documents.map((/** @type {any} */ document, /** @type {number} */ i) => spelledBefore(document, chain.models[i + 1], postgres)), out.differs],
      [chain.documents.postgres, [{ id: '0001-collections', steps: [edited[0].steps.length - 1] }]]);
    const own = structuredClone(chain.documents.postgres[0]);
    own.steps.push({ kind: 'sql', sql: 'UPDATE "items" SET "doc" = jsonb_set("doc", \'{n}\', \'0\')' });
    const mixed = renderMigrationChain(edited, { source: sqliteDialect, target: postgres, supplied: [own] });
    assert.deepEqual([mixed.rendered, mixed.supplied, mixed.documents[0]], [['0002-collections'], ['0001-collections'], own]);
    assert.deepEqual(compareMigrationChains(edited, mixed.documents), []);
    assert.throws(() => renderMigrationChain(edited, { source: sqliteDialect, target: postgres, supplied: [{ ...own, to: chain.documents.postgres[1].to }] }), coded('JD0021', /another 'to'/));
    assert.throws(() => renderMigrationChain(edited, { source: sqliteDialect, target: postgres, supplied: [{ ...own, id: 'elsewhere' }] }), coded('JD0021', /no link of the chain/));
    // a statement added to a link that deleted its draft settles that draft: the target's is named
    const settled = structuredClone(chain.documents.sqlite);
    settled[1].steps.push({ kind: 'sql', sql: 'UPDATE "items" SET "doc" = json_set("doc", \'$.s\', \'\')' });
    assert.throws(() => renderMigrationChain(settled, { source: sqliteDialect, target: postgres }), coded('JD0021', /'0002-collections' settles a draft/));
  });

  it('renders a link an earlier release spelled otherwise, its draft deleted, and names the older step for review', () => {
    const col = (/** @type {any} */ props, /** @type {any} */ extra = {}) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, ...props } }, key: '/id', ...extra });
    const from = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }, { indexes: [{ name: 'byN', path: '$.n' }] }), tags: col({}) } };
    const to = { $model: '0.1', collections: { items: col({ n: { type: 'number' }, s: { type: 'string' } },
      { indexes: [{ name: 'byN', path: '$.n' }, { name: 'byS', path: '$.s', unique: true }] }) } };
    // the steps an earlier planner wrote for this pair: its unique index without the member's kind
    const document = { ...planModelMigration(from, to, { dialect: sqliteDialect, id: '0002-items' }).migration, steps: [
      { kind: 'ddl', sql: 'ALTER TABLE "items" ADD COLUMN "gx_s" TEXT GENERATED ALWAYS AS (jsonb_extract("doc", \'$."s"\')) VIRTUAL' },
      { kind: 'ddl', sql: 'CREATE UNIQUE INDEX "items_byS" ON "items" ("gx_s")' },
      { kind: 'ddl', sql: 'DROP TABLE "tags"' }] };
    const twin = planModelMigration(from, to, { dialect: postgres, id: '0002-items' }).migration;
    const out = renderMigrationChain([document], { source: sqliteDialect, target: postgres });
    assert.deepEqual(out.documents, [{ ...twin, steps: twin.steps.filter((/** @type {any} */ step) => step.draft !== true) }]);
    assert.deepEqual(out.differs, [{ id: '0002-items', steps: [1] }]);
  });

  it("refuses a link the planner plans nothing for from its models, naming it with every other link that needs a twin", () => {
    const col = (/** @type {any} */ props) => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, ...props } }, key: '/id' });
    const model = { $model: '0.1', collections: { items: col({ n: { type: 'number' } }) } };
    // the author's own statements over two equal models: a trigger and its drop
    const triggers = { ...planModelMigration(model, model, { dialect: sqliteDialect, id: '0002-triggers' }).migration, steps: [
      { kind: 'sql', sql: 'CREATE TRIGGER "items_audit" AFTER INSERT ON "items" BEGIN SELECT 1; END' },
      { kind: 'sql', sql: 'DROP TRIGGER IF EXISTS "items_old"' }] };
    assert.throws(() => renderMigrationChain([triggers], { source: sqliteDialect, target: postgres }),
      coded('JD0021', /^JD0021: migration '0002-triggers' holds 2 step\(s\) on sqlite, and the planner plans none from its two models: supply its twin on postgres$/));
    // beside another link that needs a twin, both are named in one refusal
    const other = { ...triggers, id: '0003-more' };
    assert.throws(() => renderMigrationChain([triggers, other], { source: sqliteDialect, target: postgres }),
      coded('JD0021', /2 links need a twin on postgres:\n {2}- migration '0002-triggers'[^\n]*\n {2}- migration '0003-more'/));
    // its twin supplied, the chain renders, and a link that holds no step of its own still renders as nothing
    const twin = { ...triggers, steps: [{ kind: 'sql', sql: 'SELECT 1' }] };
    const empty = { ...triggers, id: '0003-more', steps: [] };
    const out = renderMigrationChain([triggers, empty], { source: sqliteDialect, target: postgres, supplied: [twin] });
    assert.deepEqual(out.documents.map((/** @type {any} */ document) => document.steps), [[{ kind: 'sql', sql: 'SELECT 1' }], []]);
    assert.deepEqual(out.differs, []);
  });

  it('names where two chains are not twins', () => {
    const { sqlite, postgres: pg } = fixture.chains.entities.documents;
    assert.deepEqual(compareMigrationChains(sqlite, pg), []);
    assert.deepEqual(compareMigrationChains(sqlite, pg.slice(0, -1)), [{ link: 5, id: sqlite[5].id, field: 'length' }]);
    const swapped = [pg[1], pg[0], ...pg.slice(2)];
    assert.deepEqual(compareMigrationChains(sqlite, swapped).map((difference) => difference.link), [0, 1]);
  });
});
