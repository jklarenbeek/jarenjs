//@ts-check
/** Trigger programs for a table's database rules. One compiler reads the rules
 * into per-operation programs, each assertion lowered by the row-predicate
 * module over the old/new columns; each dialect spells a column read, a
 * comparison and a truth value its own way and renders the programs as its
 * triggers. */
import { hashContent } from '@jarenjs/core/string';
import { DbCompileError, INVARIANT_MARKER } from '../errors.js';
import { existsRowSql, keyColumnsOnly, probeKeys, probeTarget, sameTable } from '../invariants.js';
import { CURRENT_SPELLING, PROGRAM_SPELLINGS } from './program-spellings.js';
import { logicalName, physicalName } from '../engine-metadata.js';
import { rowPredicate, rulePaths, safeRange } from './row-predicate.js';

/** SQLite's flavor of the row-predicate lowering. SQLite spells types by
 * storage class, so a rule's operand carries its own storage check: a value
 * the codec could not read refuses the write. */
export const SQLITE = {
  true: '1',
  false: '0',
  equal: 'IS',
  different: 'IS NOT',
  /** @param {any} column @param {string} ref */
  column(column, ref) {
    const type = `typeof(${ref})`;
    let valid = ['integer', 'number', 'boolean'].includes(column.codec)
      ? column.codec === 'number' ? `${type} IN ('integer', 'real') AND ${safeRange(ref)}`
        : `${type} = 'integer' AND ${column.codec === 'boolean' ? `${ref} IN (0, 1)` : safeRange(ref)}`
      : `${type} = 'text'`;
    // SQL NULL is a JSON null or an absent member, where the column admits it
    if (column.null !== 'reject') valid = `${ref} IS NULL OR (${valid})`;
    return { value: `(${ref} COLLATE BINARY)`, domain: `(${valid})` };
  },
  /** @param {any} column @param {(name: string) => string} q */
  changed: (column, q) => `OLD.${q(column.physical)} IS NOT NEW.${q(column.physical)}`,
  /** @param {string} table @param {(name: string) => string} q */
  table: (table, q) => q(table),
};

/** The refusal of a rule the lowering cannot read (`JD0005`). @param {string} why @returns {never} */
const refuseRule = (why) => { throw new DbCompileError('JD0005', `database invariant: ${why}`); };

/**
 * A rule's `$exists-row` lowering: a probe of another table, keyed as the
 * model check keyed it (the target's key, or an index its open verifies
 * covering the match), its match values read as the rule reads them: a keyed
 * one may read a column whose SQL NULL is a missing member, which matches no
 * row as the store's probe answers. Where writers do not serialize and
 * `locks` says so, a probe that an even number of `$not`s encloses locks the
 * row it finds as the store's does (`keyColumnsOnly`): that row decides that
 * the write passes. A negated probe's found row refuses the write, and no lock
 * holds an absence, so it reads unlocked, through the writer's SELECT policy.
 * SQLite spells no lock. Each probe that locks is handed to `locked`, with
 * the same probe read unlocked, so the check can ask it again (`recheckOf`).
 * `prefixed` compares a keyed unbounded string by its index's key as well
 * (the spelling's `prefixedProbe`, `program-spellings.js`); each string that
 * keys a probe is handed to `keyed`.
 * @param {any} all @param {any} dialect @param {(why: string) => never} fail @param {boolean} locks @param {boolean | 'every'} prefixed
 * @param {(probe: { entity: string, locked: string, unlocked: string }) => void} [locked]
 * @param {(column: any) => void} [keyed]
 * @returns {(args: any, value: (expression: any, keyed: boolean) => string, positive: boolean) => string}
 */
const prober = (all, dialect, fail, locks, prefixed, locked = undefined, keyed = undefined) => (args, value, positive) => {
  const target = probeTarget(all.entities[args.entity]);
  const matched = Object.keys(args.match);
  const keys = probeKeys(target.keys, target.indexes, matched, args.entity, fail);
  const lock = !locks || !positive ? ''
    : keyColumnsOnly(target.keys, target.indexes, matched) ? dialect.rowKeyShareLockSuffix : dialect.rowShareLockSuffix;
  const read = (/** @type {string} */ suffix) => existsRowSql({ match: args.match, target, keys }, dialect,
    (expression, column) => value(expression, keys.includes(column.name)), suffix, prefixed);
  const sql = read(lock);
  if (keyed !== undefined) for (const column of target.columns) if (keys.includes(column.name)) keyed(column);
  if (lock !== '' && locked !== undefined) locked({ entity: args.entity, locked: sql, unlocked: read('') });
  return sql;
};

/**
 * What a check whose probes lock asks once it refuses a write (the spelling's
 * `unlockedRecheck`, `program-spellings.js`): `passes`, the rule's condition
 * with every probe read unlocked, true where the rule passes on what the
 * writer may read; and each locking probe, in the order the assertion reads
 * them, whose row only the unlocked read may find. On PostgreSQL a locking
 * read sees a row through the table's row-level security UPDATE policy as well
 * as its SELECT policy, so a refusal that the unlocked read turns into a pass
 * is a row the writer may read but not lock, which the store reports as such
 * (`JD2099`) as it does for its own probe. The unlocked condition is lowered
 * anew, its domains the locked one's: a domain reads the rule's own row,
 * never a probe. `null` where no probe of the check locks.
 * @param {{ entity: string, locked: string, unlocked: string }[]} probes - the check's locking probes
 * @param {() => string} unlocked - the rule's assertion lowered with every probe unlocked
 * @param {Iterable<string>} domains - the check's domains
 * @returns {{ passes: string, probes: { entity: string, locked: string, unlocked: string }[] } | null}
 */
function recheckOf(probes, unlocked, domains) {
  if (probes.length === 0) return null;
  const distinct = probes.filter((probe, i) => probes.findIndex((other) => other.locked === probe.locked) === i);
  return { passes: `(${[...domains, unlocked()].join(' AND ')}) IS TRUE`, probes: distinct };
}

/** The alias a stored row is read under when a link judges it (`storedRowChecks`). */
export const STORED_ROW = '_jaren_stored';

/**
 * What a link that gives a table a database rule over rows it already holds
 * judges each of them by: per rule that judges an insert, the condition its
 * insert program refuses a row on — the same lowering, its domains and its
 * assertion — read from a row of the table under the alias `STORED_ROW`
 * instead of `NEW`, its probes unlocked (the link's own transaction reads
 * them). A stored row was inserted; an update or delete rule judges a change,
 * which no stored row is.
 * @param {any} mapping @param {any} all @param {any} dialect @param {any} flavor
 * @returns {{ rule: string, when: string }[]}
 */
export function storedRowChecks(mapping, all, dialect, flavor) {
  const q = dialect.quoteIdentifier;
  const fail = refuseRule;
  const resolve = rulePaths(mapping.columns, 'insert', q, q(STORED_ROW));
  // a probe per row of the table, which the string alone lets the engine answer from one read of the table it probes;
  // a link carries the check's text, so it stays the one every release planned
  const probe = prober(all, dialect, fail, false, false);
  return (mapping.invariants ?? []).filter((rule) => rule.enforcement === 'database' && rule.on.includes('insert')).map((rule) => {
    const lowering = rowPredicate({ flavor, dialect, resolve, fail, probe, releasedText: true });
    const assertion = lowering.predicate(rule.assert);
    return { rule: rule.name, when: `(${[...lowering.domains, assertion].join(' AND ')}) IS NOT TRUE` };
  });
}

/**
 * Compile one table's database rules into programs, one per operation and
 * `UPDATE OF` column set, in insert, update, delete order: the checks (each a
 * condition that is true when the write must be refused), the audit inserts
 * and the increments, in declaration order. A program's `name` is its suffix
 * after the table: the operation, or `update_of_<hash of its columns>`.
 * `spelling` picks the text a release planned (`program-spellings.js`): this
 * release's by default, an earlier one to recognize what a store holds. A
 * check whose probes lock carries `recheck` where the spelling asks again
 * unlocked (`recheckOf`); a dialect that spells no lock never meets one. Where
 * a string no schema bounds keys one of the table's probes, every string that
 * keys one is compared by its leading characters as well (`prefixed`), so the
 * programs read the same planned from a model read back from the database,
 * which holds no bound (`introspect()`).
 * @param {any} mapping @param {any} all @param {any} dialect @param {any} flavor @param {number} [spelling]
 * @param {boolean | 'every'} [prefixed] - which keyed strings a probe compares so: the spelling's, unless given
 * @returns {{ op: string, name: string, columns: string[], rules: string[],
 *   checks: { rule: string, when: string, recheck?: ReturnType<typeof recheckOf> & {} }[],
 *   audits: { rule: string, table: string, names: string[], values: string[], when: string }[],
 *   increments: { rule: string, column: string, when: string }[] }[]}
 */
export function compileInvariants(mapping, all, dialect, flavor, spelling = CURRENT_SPELLING, prefixed = PROGRAM_SPELLINGS[spelling].prefixedProbe) {
  const q = dialect.quoteIdentifier;
  const spelled = PROGRAM_SPELLINGS[spelling];
  const fail = refuseRule;
  const rules = mapping.invariants ?? [];
  const columns = mapping.columns;
  /** The locking probes the assertion being lowered reads, for its recheck. @type {{ entity: string, locked: string, unlocked: string }[]} */
  let locking = [];
  let bounded = false, unbounded = false;
  const probe = prober(all, dialect, fail, spelled.lockedProbe, prefixed, (found) => { locking.push(found); }, (column) => {
    bounded ||= column.bounded === true;
    unbounded ||= column.unbounded === true;
  });
  const unlockedProbe = prober(all, dialect, fail, false, prefixed);
  // an incremented member is the database's, like a version: never a change;
  // a store-owned table's document column holds the rest of the row
  const incremented = new Set(rules.flatMap((rule) => rule.enforcement === 'database' ? (rule.effects ?? []).map((e) => e.increment) : []));
  const changed = [...columns.filter((c) => c.name !== mapping.version && !c.generated && !incremented.has(c.name)),
    ...(mapping.documentColumn === undefined ? [] : [mapping.documentColumn])]
    .map((c) => flavor.changed(c, q, dialect)).join(' OR ') || flavor.false;
  const physicalOf = (member) => /** @type {any} */ (columns.find((c) => c.name === member)).physical;
  /** @type {Map<string, any>} */
  const programs = new Map();
  const programOf = (op, of = []) => {
    const name = of.length === 0 ? op : `${op}_of_${hashContent(of.join('\0'))}`;
    const known = programs.get(name);
    // a short hash names the column set: two sets that meet in it would
    // merge into one program that one of them never fires
    if (known !== undefined && known.columns.join('\0') !== of.join('\0'))
      fail(`the column sets ${JSON.stringify(known.columns)} and ${JSON.stringify(of)} name one program '${name}'; give one rule another set`);
    if (known === undefined) programs.set(name, { op, name, columns: of, rules: [], checks: [], audits: [], increments: [] });
    return programs.get(name);
  };
  for (const rule of rules) {
    if (rule.enforcement !== 'database') continue;
    if (mapping.document !== false || mapping.kind === 'view') fail('database rules require a writable explicit column layout');
    for (const op of rule.on) {
      const resolve = rulePaths(columns, op, q);
      // one lowering per operation: the domains its reads collect guard this check alone
      const lowering = rowPredicate({ flavor, dialect, resolve, fail, probe, releasedText: true });
      const of = op === 'update' && rule.columns !== undefined ? rule.columns.map(physicalOf).sort() : [];
      // a rule fires on assignment when it says so or names its columns
      const guarded = op === 'update' && rule.when !== 'assigned' && of.length === 0;
      locking = [];
      const assertion = lowering.predicate(rule.assert);
      const probes = locking;
      if (rule.audit !== undefined) {
        const target = all.entities[rule.audit.entity];
        if (!target || target.document !== false || target.kind === 'view') fail('audit target must be a mapped application table');
        // two entities can map one table: the table decides, not the entity
        if (sameTable(target, mapping) || Object.values(all.entities).some((other) => sameTable(other, target)
          && (other.invariants ?? []).some((r) => r.audit !== undefined))) fail('recursive or chained audit effects are refused');
        const names = [], values = [];
        for (const [member, expression] of Object.entries(rule.audit.values)) {
          const column = target.columns.find((c) => c.name === member);
          if (!column || column.generated || !['text', 'integer', 'number', 'boolean'].includes(column.codec)) fail(`audit member '${member}' needs a writable scalar codec`);
          const expected = column.codec === 'text' ? 'string' : column.codec === 'boolean' ? 'boolean' : 'number';
          const actual = lowering.typeOf(expression);
          if (actual !== expected && actual !== 'null') fail(`audit member '${member}' needs a matching scalar type`);
          flavor.auditValue?.(column, expression, (/** @type {string} */ path) => resolve(path).column, fail);
          const value = lowering.scalar(expression);
          if (column.null === 'reject') lowering.domains.add(`(${value} IS NOT NULL)`);
          names.push(q(column.physical)); values.push(value);
        }
        if (!names.length) fail('audit values cannot be empty');
        programOf(op, of).audits.push({ rule: rule.name, table: flavor.table(target.table, q, dialect), names, values,
          when: guarded ? `(${changed})` : '' });
      }
      const program = programOf(op, of);
      program.rules.push(rule.name);
      // the condition the rule passes on, read unlocked, lowered as the locked one was
      const unlocked = () => rowPredicate({ flavor, dialect, resolve, fail, probe: unlockedProbe, releasedText: true }).predicate(rule.assert);
      const recheck = spelled.unlockedRecheck ? recheckOf(probes, unlocked, lowering.domains) : null;
      program.checks.push({ rule: rule.name,
        when: `${guarded ? `(${changed}) AND ` : ''}(${[...lowering.domains, assertion].join(' AND ')}) IS NOT TRUE`,
        ...(recheck === null ? {} : { recheck }) });
      if (op === 'update') for (const effect of rule.effects ?? [])
        program.increments.push({ rule: rule.name, column: physicalOf(effect.increment), when: guarded ? `(${changed})` : '' });
    }
  }
  if (prefixed === true && bounded && unbounded && dialect.textPrefix !== undefined) return compileInvariants(mapping, all, dialect, flavor, spelling, 'every');
  const order = ['insert', 'update', 'delete'];
  return [...programs.values()].sort((a, b) => order.indexOf(a.op) - order.indexOf(b.op)
    || a.columns.length - b.columns.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** An increment is the trigger's last statement, a guarded update of its own
 * row: a trigger never fires itself while `recursive_triggers` is off, which
 * the store asserts at open. Each program carries the statement that drops it,
 * and the list its `storedRows()`: the rules' checks of a stored row
 * (`storedRowChecks`), which a link that adds a rule runs.
 * @param {any} mapping @param {any} all @param {any} dialect @param {number} [spelling] @returns {any[]} */
export function sqliteInvariantTriggers(mapping, all, dialect, spelling = CURRENT_SPELLING) {
  const q = dialect.quoteIdentifier;
  const sl = dialect.stringLiteral;
  // the row an increment updates, by its key columns
  const row = () => mapping.keys.map((key) => {
    const column = q(/** @type {any} */ (mapping.columns.find((c) => c.name === key)).physical);
    return `${column} = NEW.${column}`;
  }).join(' AND ');
  return withStoredRows(compileInvariants(mapping, all, dialect, SQLITE, spelling).map((program) => {
    const bodies = [
      ...program.checks.map((check) => `SELECT RAISE(ABORT, ${sl(`${INVARIANT_MARKER}${check.rule}`)}) WHERE ${check.when};`),
      ...program.audits.map((audit) => `INSERT INTO ${audit.table} (${audit.names.join(', ')}) SELECT ${audit.values.join(', ')}${audit.when ? ` WHERE ${audit.when}` : ''};`),
      ...program.increments.map((increment) => `UPDATE ${q(mapping.table)} SET ${q(increment.column)} = OLD.${q(increment.column)} + 1 `
        + `WHERE ${row()} AND NEW.${q(increment.column)} IS OLD.${q(increment.column)}${increment.when ? ` AND ${increment.when}` : ''};`)];
    // named for the table's logical name, behind its namespace's prefix
    const logical = logicalName(all.namespace, mapping.table);
    const name = physicalName(all.namespace, `_jaren_rule_${logical.length}_${logical}_${program.name}`);
    const event = `${program.op.toUpperCase()}${program.columns.length ? ` OF ${program.columns.map(q).join(', ')}` : ''}`;
    return { type: 'trigger', name, owner: mapping.table, rule: program.rules.join(','),
      ...(program.increments.length ? { selfUpdate: true } : {}),
      sql: `CREATE TRIGGER ${q(name)} AFTER ${event} ON ${q(mapping.table)} BEGIN ${bodies.join(' ')} END`,
      drop: `DROP TRIGGER ${q(name)}` };
  }), mapping, all, dialect, SQLITE);
}

/**
 * A table's program items, carrying `storedRows()`, the checks of its stored
 * rows under `flavor` (`storedRowChecks`), compiled when a link asks for
 * them; not an item, so no list of the programs counts or compares it.
 * @param {any[]} items @param {any} mapping @param {any} all @param {any} dialect @param {any} flavor
 * @returns {any[]}
 */
export function withStoredRows(items, mapping, all, dialect, flavor) {
  return Object.defineProperty(items, 'storedRows', { value: () => storedRowChecks(mapping, all, dialect, flavor) });
}
