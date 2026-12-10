//@ts-check
/**
 * A draft of a SQLite table definition's PostgreSQL DDL, for review. The
 * same structural definition `planTable` writes as SQLite SQL is written as
 * PostgreSQL SQL through PostgreSQL's relational rendering, its column types
 * as a column layout's codecs verify them (MODEL-FORMAT §12). What PostgreSQL
 * cannot hold as SQLite does — a trigger, a `NOCASE` or `RTRIM` collation, an
 * `ANY` column, an expression its vocabulary does not spell — is left out and
 * named, so a draft is never mistaken for a translation.
 */
import { planTable } from './sqlite-schema.js';
import { relationalEmitter, relationalIdentifier as q } from '../relational.js';
import { postgresDialect } from './postgres.js';
import { DbCompileError } from '../errors.js';

/** Each SQLite column type as a PostgreSQL column of the codec that type verifies as. */
const TYPES = Object.freeze({ INTEGER: 'bigint', REAL: 'double precision', TEXT: 'text', BLOB: 'bytea', NUMERIC: 'numeric' });
/** The PostgreSQL column each layout codec verifies against (MODEL-FORMAT §12). */
const CODEC_TYPES = Object.freeze({ text: 'text', datetime: 'text', integer: 'bigint', bigint: 'bigint', 'epoch-ms': 'bigint',
  number: 'double precision', boolean: 'boolean', json: 'jsonb', 'blob-hex': 'bytea', uuid: 'uuid', date: 'date',
  'local-timestamp': 'timestamp', instant: 'timestamptz', decimal: 'numeric' });

/**
 * Draft the PostgreSQL DDL of a table definition. `statements` create the
 * table and its indexes; `foreignKeys` add its foreign keys, to run after
 * every table they reference exists; `review` names what was left out
 * (`omitted`) or differs from SQLite and wants a reviewer's eye (`note`), and
 * `complete` is whether nothing was left out. `codecs` names the codec a
 * column layout declares for a column, by the column's name, and the column
 * takes the PostgreSQL type that codec verifies against (`json` as `jsonb`,
 * `boolean` as `boolean`); every other column takes its SQLite type's.
 * @param {any} definition - a table definition, as `defineTable` takes it
 * @param {{ codecs?: Record<string, string> }} [options]
 * @returns {{ table: string, statements: string[], foreignKeys: string[],
 *   review: { at: string, kind: 'omitted' | 'note', reason: string }[], complete: boolean }}
 */
export function draftPostgresTable(definition, options = {}) {
  // the definition SQLite would take, refused as SQLite refuses it
  planTable(definition);
  const codecs = options.codecs ?? {};
  for (const [name, codec] of Object.entries(codecs)) {
    if (!definition.columns.some((/** @type {any} */ column) => column.name === name))
      throw new DbCompileError('JD0005', `codecs names '${name}', which the table does not declare`);
    if (!Object.hasOwn(CODEC_TYPES, codec)) throw new DbCompileError('JD0005', `codecs names '${codec}', which is no layout codec`);
  }
  const emitter = relationalEmitter({ inline: true, dialect: postgresDialect() });
  /** @type {{ at: string, kind: 'omitted' | 'note', reason: string }[]} */
  const review = [];
  const omit = (/** @type {string} */ at, /** @type {string} */ reason) => { review.push({ at, kind: 'omitted', reason }); };
  const note = (/** @type {string} */ at, /** @type {string} */ reason) => { review.push({ at, kind: 'note', reason }); };
  /** An expression in PostgreSQL's spelling, or `null` (and an omission) where it has none. @param {any} value @param {string} at */
  const spelled = (value, at) => {
    try { return emitter.expr(value); }
    catch (error) {
      omit(at, `PostgreSQL's relational vocabulary does not spell it: ${/** @type {any} */ (error).message}`);
      return null;
    }
  };
  const table = q(definition.name);
  const keys = definition.primaryKey ?? [];
  /** The drafted type of each column. @type {Map<string, string>} */
  const typed = new Map();
  /** A B-tree key over a column of a type of any length: PostgreSQL refuses an
   * entry past about 2,700 bytes, and only when a long value is first written.
   * @param {string} at @param {string[]} columns */
  const keyed = (at, columns) => {
    for (const name of new Set(columns)) {
      const type = typed.get(name);
      if (type === 'text' || type === 'bytea' || type === 'jsonb')
        note(at, `keys the ${type} column '${name}', which holds a value of any length: PostgreSQL's B-tree refuses an entry `
          + 'past about 2,700 bytes, at the first write of such a value, where SQLite keys any length; bound the column '
          + '(a CHECK on octet_length) or key a digest of it');
    }
  };
  /** The columns an expression reads. @param {any} value @returns {string[]} */
  const columnsOf = (value) => (value === null || typeof value !== 'object' ? []
    : value.$sql === 'column' ? [value.name] : Object.values(value).flatMap(columnsOf));
  const lines = [];
  /** @type {string[]} */
  const foreignKeys = [];
  /** @type {Set<string>} */
  const constraintNames = new Set();
  const foreignKey = (/** @type {string | undefined} */ name, /** @type {string[]} */ columns, /** @type {any} */ reference) => {
    let constraint = name ?? `${definition.name}_${columns.join('_')}_fkey`;
    for (let n = 1; name === undefined && constraintNames.has(constraint); n++) constraint = `${definition.name}_${columns.join('_')}_fkey${n}`;
    constraintNames.add(constraint);
    foreignKeys.push(`ALTER TABLE ${table} ADD CONSTRAINT ${q(constraint)} FOREIGN KEY (${columns.map(q).join(', ')}) `
      + `REFERENCES ${q(reference.table)} (${reference.columns.map(q).join(', ')})`
      + (reference.onDelete === undefined ? '' : ` ON DELETE ${reference.onDelete.toUpperCase()}`)
      + (reference.onUpdate === undefined ? '' : ` ON UPDATE ${reference.onUpdate.toUpperCase()}`)
      + (reference.deferred ? ' DEFERRABLE INITIALLY DEFERRED' : ''));
  };
  for (const column of definition.columns) {
    const at = `column ${column.name}`;
    if (column.type === 'ANY') {
      omit(at, 'a column of type ANY holds a value of any type, which no PostgreSQL column does');
      continue;
    }
    const plain = TYPES[/** @type {keyof typeof TYPES} */ (column.type)];
    const type = Object.hasOwn(codecs, column.name) ? CODEC_TYPES[/** @type {keyof typeof CODEC_TYPES} */ (codecs[column.name])] : plain;
    if (type !== plain) note(at, `a ${column.type} column on SQLite, ${type} for its ${codecs[column.name]} codec: a default or check written for SQLite's values may not hold`);
    typed.set(column.name, type);
    let out = `${q(column.name)} ${type}`;
    if (column.identity !== undefined) out += ' GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY';
    else if (column.type === 'INTEGER' && keys.length === 1 && keys[0] === column.name && !definition.withoutRowid)
      note(at, 'SQLite assigns this key where an insert leaves it out (the row id); add GENERATED BY DEFAULT AS IDENTITY if the program relies on that');
    if (column.nullable === false) out += ' NOT NULL';
    else if (keys.includes(column.name) && column.identity === undefined)
      note(at, 'SQLite admits NULL in this key column; PostgreSQL\'s primary key refuses it');
    if (column.collation === 'NOCASE' || column.collation === 'RTRIM')
      omit(`${at} collation`, `PostgreSQL has no ${column.collation} collation; compare the column through sql.foldCase or a lower(... COLLATE "C") index`);
    // SQLite's BINARY compares and orders by bytes, as "C" does, whatever
    // the database's own collation
    else if (type === 'text') out += ' COLLATE "C"';
    if (Object.hasOwn(column, 'default')) {
      const value = spelled(column.default, `${at} default`);
      if (value !== null) out += ` DEFAULT (${value})`;
    }
    if (column.check !== undefined) {
      const value = spelled(column.check, `${at} check`);
      if (value !== null) out += ` CHECK (${value})`;
    }
    if (column.generated !== undefined) {
      const value = spelled(column.generated, `${at} generated`);
      if (value !== null) {
        out += ` GENERATED ALWAYS AS (${value}) STORED`;
        if (column.stored !== true) note(at, 'SQLite computes this column on read; PostgreSQL stores it');
      }
    }
    if (column.references !== undefined) foreignKey(undefined, [column.name], column.references);
    lines.push(out);
  }
  if (keys.length > 0 && !definition.columns.some((/** @type {any} */ column) => column.identity !== undefined)) {
    lines.push(`PRIMARY KEY (${keys.map(q).join(', ')})`);
    keyed('primary key', keys);
  }
  for (const [i, constraint] of (definition.constraints ?? []).entries()) {
    const prefix = constraint.name === undefined ? '' : `CONSTRAINT ${q(constraint.name)} `;
    const at = `constraint ${constraint.name ?? i + 1}`;
    if (constraint.kind === 'unique') {
      lines.push(`${prefix}UNIQUE (${constraint.columns.map(q).join(', ')})`);
      keyed(at, constraint.columns);
    }
    else if (constraint.kind === 'check') {
      const value = spelled(constraint.expression, at);
      if (value !== null) lines.push(`${prefix}CHECK (${value})`);
    }
    else foreignKey(constraint.name, constraint.columns, { ...constraint, columns: constraint.references });
  }
  const statements = [`CREATE TABLE ${table} (\n  ${lines.join(',\n  ')}\n)`];
  for (const index of definition.indexes ?? []) {
    const at = `index ${index.name}`;
    try {
      statements.push(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${table} `
        + `(${index.terms.map((/** @type {any} */ term) => emitter.order(term, 0)).join(', ')})`
        + (index.where === undefined ? '' : ` WHERE ${emitter.expr(index.where)}`));
      keyed(at, index.terms.flatMap((/** @type {any} */ term) => columnsOf(term.by)));
    }
    catch (error) {
      omit(at, `PostgreSQL's relational vocabulary does not spell it: ${/** @type {any} */ (error).message}; a case-insensitive key is sql.foldCase(column)`);
    }
  }
  for (const trigger of definition.triggers ?? [])
    omit(`trigger ${trigger.name}`, 'a trigger: read it back as a database rule (sqliteTriggers) and plan the rule for PostgreSQL (planInvariants)');
  return { table: definition.name, statements, foreignKeys, review, complete: review.every((entry) => entry.kind !== 'omitted') };
}
