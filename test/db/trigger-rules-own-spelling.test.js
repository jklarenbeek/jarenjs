//@ts-check
/**
 * @file The trigger reader reads the SQL the library's own trigger writer
 * spells: `planTableMigration` quotes `"NEW"` and `"OLD"`, aliases a scalar
 * subquery's column to itself and parenthesizes each condition. Each trigger
 * it writes reads back as the rule the same trigger reads back as when
 * written by hand (`NEW.order_id`, no alias, no parentheses), whose families
 * the trigger-rules oracle proves equal to their triggers.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { introspectModel } from '@jarenjs/db';
import { sql, defineTable, planTableMigration, applyTableMigration } from '@jarenjs/db/relational';
import { nodeDriver } from '@jarenjs/db/node';
import { sqliteTriggers } from '@jarenjs/db/trigger-rules';

const c = sql.column;
const abort = (/** @type {string} */ message) => [{ raise: { action: 'abort', message } }];
/** The parent's status, as a scalar subquery keyed by the child's `record`
 * columns, its second key written value first.
 * @param {string} record @param {boolean} [twoKeys] */
const parentStatus = (record, twoKeys = false) => sql.scalar({ from: { table: 'orders' }, columns: { status: c('status') },
  where: twoKeys ? sql.binary('AND', sql.binary('=', c('id'), c('order_id', record)), sql.binary('=', c('site', record), c('site')))
    : sql.binary('=', c('id'), c('order_id', record)) });
const ORDERS = defineTable({ name: 'orders', columns: [{ name: 'id', type: 'INTEGER', nullable: false },
  { name: 'site', type: 'INTEGER', nullable: false }, { name: 'status', type: 'TEXT', nullable: false }], primaryKey: ['id'],
triggers: [
  { name: 'orders_immutable_update', timing: 'before', event: 'update', when: sql.binary('<>', c('status', 'OLD'), 'draft'), steps: abort('immutable') },
  { name: 'orders_immutable_delete', timing: 'before', event: 'delete', when: sql.binary('<>', c('status', 'OLD'), 'draft'), steps: abort('immutable') },
  { name: 'orders_status_kept', timing: 'before', event: 'update',
    when: sql.binary('AND', sql.binary('<>', c('status', 'NEW'), c('status', 'OLD')), sql.binary('=', c('status', 'OLD'), 'void')), steps: abort('kept') },
] });
const LINES = defineTable({ name: 'lines', columns: [{ name: 'id', type: 'INTEGER', nullable: false },
  { name: 'order_id', type: 'INTEGER', nullable: false }, { name: 'site', type: 'INTEGER', nullable: false }], primaryKey: ['id'],
triggers: [
  { name: 'lines_draft_insert', timing: 'before', event: 'insert', when: sql.binary('<>', parentStatus('NEW'), 'draft'), steps: abort('draft') },
  { name: 'lines_draft_delete', timing: 'before', event: 'delete', when: sql.binary('<>', parentStatus('OLD'), 'draft'), steps: abort('draft') },
  { name: 'lines_draft_site', timing: 'before', event: 'insert', when: sql.binary('<>', parentStatus('NEW', true), 'draft'), steps: abort('draft') },
] });
/** A bump's row keyed by the new row's value first, as an application may write it. */
const SITES = defineTable({ name: 'sites', columns: [{ name: 'id', type: 'INTEGER', nullable: false },
  { name: 'revision', type: 'INTEGER', nullable: false, default: 1 }], primaryKey: ['id'],
triggers: [{ name: 'sites_bump', timing: 'after', event: 'update', when: sql.binary('=', c('revision', 'NEW'), c('revision', 'OLD')),
  steps: [{ op: 'update', table: 'sites', set: { revision: sql.binary('+', c('revision', 'OLD'), 1) }, where: sql.binary('=', c('id', 'NEW'), c('id')) }] }] });
const COUNTERS = defineTable({ name: 'counters', columns: [{ name: 'id', type: 'INTEGER', nullable: false },
  { name: 'n', type: 'INTEGER', nullable: false }, { name: 'revision', type: 'INTEGER', nullable: false, default: 1 }], primaryKey: ['id'],
triggers: [{ name: 'counters_bump', timing: 'after', event: 'update', when: sql.binary('=', c('revision', 'NEW'), c('revision', 'OLD')),
  steps: [{ op: 'update', table: 'counters', set: { revision: sql.binary('+', c('revision', 'OLD'), 1) }, where: sql.binary('=', c('id'), c('id', 'NEW')) }] }] });
/** The same triggers as written by hand. */
const BY_HAND = [
  "CREATE TABLE orders(id INTEGER NOT NULL PRIMARY KEY, site INTEGER NOT NULL, status TEXT NOT NULL)",
  "CREATE TABLE lines(id INTEGER NOT NULL PRIMARY KEY, order_id INTEGER NOT NULL, site INTEGER NOT NULL)",
  "CREATE TABLE counters(id INTEGER NOT NULL PRIMARY KEY, n INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1)",
  "CREATE TRIGGER counters_bump AFTER UPDATE ON counters WHEN NEW.revision = OLD.revision BEGIN UPDATE counters SET revision = OLD.revision + 1 WHERE id = NEW.id; END",
  "CREATE TABLE sites(id INTEGER NOT NULL PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1)",
  "CREATE TRIGGER sites_bump AFTER UPDATE ON sites WHEN NEW.revision = OLD.revision BEGIN UPDATE sites SET revision = OLD.revision + 1 WHERE NEW.id = id; END",
  "CREATE TRIGGER orders_immutable_update BEFORE UPDATE ON orders WHEN OLD.status <> 'draft' BEGIN SELECT RAISE(ABORT, 'immutable'); END",
  "CREATE TRIGGER orders_immutable_delete BEFORE DELETE ON orders WHEN OLD.status <> 'draft' BEGIN SELECT RAISE(ABORT, 'immutable'); END",
  "CREATE TRIGGER orders_status_kept BEFORE UPDATE ON orders WHEN NEW.status <> OLD.status AND OLD.status = 'void' BEGIN SELECT RAISE(ABORT, 'kept'); END",
  "CREATE TRIGGER lines_draft_insert BEFORE INSERT ON lines WHEN (SELECT status FROM orders WHERE id = NEW.order_id) <> 'draft' BEGIN SELECT RAISE(ABORT, 'draft'); END",
  "CREATE TRIGGER lines_draft_delete BEFORE DELETE ON lines WHEN (SELECT status FROM orders WHERE id = OLD.order_id) <> 'draft' BEGIN SELECT RAISE(ABORT, 'draft'); END",
  "CREATE TRIGGER lines_draft_site BEFORE INSERT ON lines WHEN (SELECT status FROM orders WHERE id = NEW.order_id AND NEW.site = site) <> 'draft' BEGIN SELECT RAISE(ABORT, 'draft'); END",
];
const NAMES = ['counters_bump', 'sites_bump', 'orders_immutable_update', 'orders_immutable_delete', 'orders_status_kept', 'lines_draft_insert', 'lines_draft_delete', 'lines_draft_site'];

/** Each trigger's rule as the reader reads the database back, and the triggers it left unmapped. @param {any} db */
const readBack = async (db) => {
  const { model, report } = await introspectModel(db, { triggers: sqliteTriggers });
  const rules = Object.fromEntries(NAMES.map((name) => [name, Object.values(model.entities ?? {})
    .flatMap((/** @type {any} */ entity) => entity.invariants ?? []).find((/** @type {any} */ rule) => rule.name === name) ?? null]));
  return { rules, unmapped: report.filter((/** @type {any} */ row) => row.code === 'unmapped-object').map((/** @type {any} */ row) => row.object ?? row) };
};

describe('the trigger reader reads its own writer', () => {
  it('reads each trigger planTableMigration writes as the rule its hand spelling reads as', async () => {
    const written = await nodeDriver().open(':memory:');
    const byHand = await nodeDriver().open(':memory:');
    try {
      for (const [table, id] of /** @type {[any, string][]} */ ([[ORDERS, 'orders'], [LINES, 'lines'], [COUNTERS, 'counters'], [SITES, 'sites']]))
        applyTableMigration(written, planTableMigration(written, table, { id }));
      // the writer's own spelling, as this reader must read it
      const triggers = written.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all().map((/** @type {any} */ row) => row.sql).join('\n');
      assert.match(triggers, /"OLD"\."status"/);
      assert.match(triggers, /SELECT "status" AS "status" FROM "orders" WHERE \("id" = "NEW"\."order_id"\)/);
      for (const statement of BY_HAND) byHand.exec(statement);
      const [ours, theirs] = [await readBack(written), await readBack(byHand)];
      assert.deepEqual(theirs.unmapped, []);
      assert.deepEqual(ours.unmapped, []);
      for (const name of NAMES) {
        assert.notEqual(theirs.rules[name], null, name);
        assert.deepEqual(ours.rules[name], theirs.rules[name], name);
      }
    }
    finally { written.close(); byHand.close(); }
  });
});
