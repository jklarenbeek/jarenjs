//@ts-check
/**
 * @file A planned link as the previous program spelling holds its rule
 * functions, for the tests that read an earlier release's plans. It reads
 * the planner's own modules, so it stays out of the shared helpers a packed
 * consumer copies.
 */

import { explainMapping } from '@jarenjs/db';
import { planEntity } from '../../packages/db/src/ddl.js';
import { CURRENT_SPELLING } from '../../packages/db/src/dialects/program-spellings.js';

/**
 * A link this release planned, with each rule function whose text this
 * release changed (`program-spellings.js`) in the text the spelling before
 * planned for `model`, the link's target: how a link the previous release
 * planned holds it. A step that creates or replaces such a function is
 * matched by its body after `CREATE FUNCTION`. A unique index on PostgreSQL,
 * which this release keys `NULLS FIRST` as a statement reads it, is the plain
 * index the earlier release planned. Every other step, and every SQLite step,
 * whose programs read alike at every spelling, stays as it is.
 * @param {any} migration @param {any} model @param {any} dialect
 * @returns {any} the link, its steps replaced
 */
export function spelledBefore(migration, model, dialect) {
  const mapping = explainMapping(model);
  /** Each changed function's body as this spelling plans it, to the body the one before planned. @type {Map<string, string>} */
  const bodies = new Map();
  for (const [name, entity] of Object.entries(mapping.entities)) {
    const plan = /** @type {any} */ (planEntity(name, entity, mapping, dialect));
    const now = (plan.physical ? plan.physical.triggers : plan.programs) ?? [];
    const then = (plan.physical ? plan.physical.triggersAt(CURRENT_SPELLING - 1) : plan.programsAt?.(CURRENT_SPELLING - 1)) ?? [];
    now.forEach((/** @type {any} */ item, /** @type {number} */ i) => {
      if (item.type === 'function' && item.sql !== then[i].sql) bodies.set(item.sql.replace(/^CREATE FUNCTION /, ''), then[i].sql.replace(/^CREATE FUNCTION /, ''));
    });
  }
  return { ...migration, steps: migration.steps.map((/** @type {any} */ step) => {
    if (dialect.name === 'postgres' && /^CREATE UNIQUE INDEX /.test(step.sql ?? ''))
      return { ...step, sql: step.sql.replaceAll(' NULLS FIRST', '') };
    const head = /^CREATE (OR REPLACE )?FUNCTION /.exec(step.sql ?? '')?.[0];
    const body = head === undefined ? undefined : bodies.get(step.sql.slice(head.length));
    return body === undefined ? step : { ...step, sql: head + body };
  }) };
}
