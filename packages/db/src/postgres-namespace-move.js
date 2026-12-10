//@ts-check
/**
 * @file Moving a PostgreSQL store's schema into a namespace of another
 * schema of the same database (MIGRATION-FORMAT §6.3).
 *
 * The source is never written. Its owner lock is taken without waiting and
 * held for the move, so a store that holds it is refused, and nothing a
 * store of this release does while it holds the lock can be lost. One
 * transaction on the target, at REPEATABLE READ so every read of the source
 * sees one snapshot, takes both schemas' migration locks, reads the
 * source's catalog, and creates each of its objects again behind the
 * namespace's prefix: its sequences, its tables (each column's type,
 * collation, default, identity and generation), their rows, the sequences'
 * positions, the tables' constraints and indexes, then the functions and the
 * triggers, so no trigger fires on the copy. A rule program is named after
 * its physical table (`ruleProgramName`), and every other name is
 * `<namespace>__<name>`. Names are replaced where they stand in the text
 * PostgreSQL writes back: an index's, a trigger's and a foreign key's by
 * their place in the statement, a relation a string cast to `regclass`
 * names, and, in a function's body, a word that names one of the source's
 * relations — a word that names a relation and a column both is refused,
 * since nothing tells the two apart. The migration history, its identity,
 * the owner lease and the migration notice are not carried (the baseline
 * replaces the history; the target's owner holds the target's lock, and its
 * runs give notice there). A session holding the
 * namespace's own owner lock (`scope: 'namespace'`) refuses the move
 * (`JD2061`). Before the commit the namespace's catalog,
 * read under its logical names, is compared with the source's, and each
 * table's row count with its source's; a difference rolls everything back.
 * The baseline document is then recorded in the namespace, which refuses a
 * source of another shape than the baseline, and a status that is not up
 * to date or reads drift drops the namespace again.
 */
import { useStatementOnce } from './driver.js';
import { DbCompileError, wrapDriverError } from './errors.js';
import {
  engineNames, isEngineTable, namespaceOfName, ownsName, physicalName,
  FENCE_TABLE, HISTORY_TABLE, MIGRATION_IDENTITY_TABLE, OWNER_TABLE,
} from './engine-metadata.js';
import { sqlTokens, quotedSqlToken } from './dialects/check-read.js';
import { postgresCatalog } from './dialects/postgres-catalog.js';
import { POSTGRES_LOCK_CLASSES, OWNER_LOCK } from './dialects/postgres-locks.js';
import { refuseNamespaceLeases } from './owner.js';
import { postgresNamespaceCatalog } from './dialects/postgres-namespace-catalog.js';
import { canonicalizeJson } from '@jarenjs/json/canonical';
import { clipToBytes, composedIndexName, keyCheckName, naturalNameSql } from './ddl.js';
import { utf8ByteLength } from '@jarenjs/core/string';
import { migrate, migrationStatus } from './migrate.js';
import { dropPostgresNamespace } from './postgres-namespace-drop.js';

/** The engine tables a move leaves behind: the history and its identity, which the
 * baseline document replaces, and the owner lease, which is one per schema. */
const DROPPED = Object.freeze([HISTORY_TABLE, MIGRATION_IDENTITY_TABLE, OWNER_TABLE, FENCE_TABLE]);

/** PostgreSQL's identifier limit, in bytes. */
const IDENTIFIER_BYTES = 63;

/**
 * The name PostgreSQL gives an object it names after its table
 * (`makeObjectName`): the table's name, the columns' and the label joined by
 * `_`, the longer of the two names cut a byte at a time until the whole fits
 * the identifier limit, each on a character's boundary.
 * @param {string} table @param {string | undefined} columns @param {string} label
 */
function engineName(table, columns, label) {
  const room = IDENTIFIER_BYTES - (columns === undefined ? 0 : 1) - label.length - 1;
  let [kept, keptColumns] = [utf8ByteLength(table), columns === undefined ? 0 : utf8ByteLength(columns)];
  while (kept + keptColumns > room) {
    if (kept > keptColumns) kept -= 1;
    else keptColumns -= 1;
  }
  return [clipToBytes(table, kept), ...(columns === undefined ? [] : [clipToBytes(columns, keptColumns)]), label].join('_');
}

/**
 * The name PostgreSQL chooses on table `to` for an object it named `name` on
 * table `from` after the table and one of `columns` under one of `labels`, or
 * undefined where `name` is none of those.
 * @param {string} name @param {string} from @param {string} to @param {(string | undefined)[]} columns @param {string[]} labels
 */
function chosenAgain(name, from, to, columns, labels) {
  for (const label of labels) for (const column of columns)
    if (engineName(from, column, label) === name) return engineName(to, column, label);
  return undefined;
}

/** @param {string} name */
const q = (name) => `"${name.replaceAll('"', '""')}"`;
/** @param {string} text */
const literal = (text) => `'${text.replaceAll("'", "''")}'`;

/** @param {string} reason */
const refuse = (reason) => new DbCompileError('JD0021', reason);

/** Every row `sql` answers. @param {any} scope @param {string} sql @param {any[]} [params] @returns {Promise<any[]>} */
const rowsOf = async (scope, sql, params = []) => /** @type {any[]} */ (await useStatementOnce(scope, sql, (statement) => statement.all(params)));

/** The session's database and server, which two sessions of one database share. @param {any} connection */
const placeOf = async (connection) => (await rowsOf(connection,
  'SELECT pg_catalog.current_database() AS db, pg_catalog.pg_postmaster_start_time()::text AS started, '
  + 'pg_catalog.current_schema() AS schema'))[0];

/**
 * A schema's catalog rows, as `postgresCatalog` answers them, read with the
 * schema alone on the search path, so its own names are written unqualified
 * and every other schema's qualified. Inside the caller's transaction.
 * @param {any} scope @param {string} schema @returns {Promise<any[]>}
 */
async function catalogOf(scope, schema) {
  const [{ path }] = await rowsOf(scope, "SELECT pg_catalog.current_setting('search_path') AS path");
  await scope.exec(`SET LOCAL search_path TO ${q(schema)}`);
  try {
    return (await rowsOf(scope, postgresCatalog(`n.nspname = ${literal(schema)}`)))
      .map((row) => ({ ...row, metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata }));
  }
  finally { await scope.exec(`SET LOCAL search_path TO ${path}`); }
}

/** Whether token `i` of `tokens` is a name (a word, or a quoted identifier). @param {any[]} tokens @param {number} i */
const isName = (tokens, i) => tokens[i]?.kind === 'word' || tokens[i]?.kind === 'identifier';
/** The name token `i` stands for, as PostgreSQL resolves it (an unquoted word folds to lower case). @param {any} token */
const nameOf = (token) => (token.kind === 'word' ? token.value.toLowerCase() : token.value);
/** The end of token `i` in `sql`. @param {string} sql @param {any} token */
const endOf = (sql, token) => (token.kind === 'identifier' ? quotedSqlToken(sql, token.at)?.end : token.at + token.value.length);

/**
 * `sql` with edits applied, each replacing `[at, end)` by `text`, last first.
 * @param {string} sql @param {{ at: number, end: number, text: string }[]} edits
 */
function applyEdits(sql, edits) {
  let out = sql;
  for (const edit of [...edits].sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.end);
  return out;
}

/**
 * The renamer of one move: each source relation, sequence, index,
 * constraint and function name to the name it takes in the namespace.
 */
class Renamer {
  /** @param {string} source @param {string} target @param {Map<string, string>} names @param {Set<string>} columns
   * @param {Set<string>} [only] - the names a free-text rename may replace: relations, sequences, functions */
  constructor(source, target, names, columns, only = undefined) {
    this.source = source;
    this.target = target;
    this.names = names;
    this.columns = columns;
    this.only = only;
  }

  /** The namespace's name for a source name. @param {string} name */
  to(name) {
    const renamed = this.names.get(name);
    if (renamed === undefined) throw refuse(`the source's '${name}' has no name in the namespace`);
    return renamed;
  }

  /**
   * The edit renaming the (maybe schema-qualified) name that starts at token
   * `i`, and the index after it; `null` where no name of the source stands there.
   * @param {string} sql @param {any[]} tokens @param {number} i
   * @returns {{ edit: { at: number, end: number, text: string }, next: number } | null}
   */
  qualifiedAt(sql, tokens, i) {
    if (!isName(tokens, i)) return null;
    const qualified = tokens[i + 1]?.kind === 'symbol' && tokens[i + 1].value === '.' && isName(tokens, i + 2);
    if (qualified && nameOf(tokens[i]) !== this.source) return null;
    const at = tokens[i].at, last = tokens[qualified ? i + 2 : i];
    const name = nameOf(last);
    const to = this.names.get(name);
    if (to === undefined || (this.only !== undefined && !this.only.has(name))) return null;
    const end = endOf(sql, last);
    if (end === undefined) return null;
    return { edit: { at, end, text: qualified ? `${q(this.target)}.${q(to)}` : q(to) }, next: qualified ? i + 3 : i + 1 };
  }

  /**
   * `sql` with the name after each keyword in `after` (in order, each once)
   * renamed, and every relation a string cast to `regclass` names.
   * @param {string} sql @param {string[][]} after - keyword sequences, each followed by a name
   * @param {string} what - for a refusal
   */
  positional(sql, after, what) {
    const tokens = /** @type {any[]} */ (sqlTokens(sql));
    const edits = [];
    let from = 0;
    for (const words of after) {
      let found = -1;
      for (let i = from; i < tokens.length && found < 0; i++)
        if (words.every((word, k) => tokens[i + k]?.kind === 'word' && tokens[i + k].value.toUpperCase() === word)) found = i + words.length;
      if (found < 0) continue;
      while (tokens[found]?.kind === 'word' && ['ONLY', 'IF', 'NOT', 'EXISTS', 'CONCURRENTLY'].includes(tokens[found].value.toUpperCase())) found++;
      const renamed = this.qualifiedAt(sql, tokens, found);
      if (renamed === null) throw refuse(`the source's ${what} cannot be read: no name of the source follows ${words.join(' ')}`);
      edits.push(renamed.edit);
      from = renamed.next;
    }
    return applyEdits(sql, [...edits, ...this.regclassEdits(sql, tokens)]);
  }

  /** The edits renaming each relation a string cast to `regclass` names. @param {string} sql @param {any[]} tokens */
  regclassEdits(sql, tokens) {
    const edits = [];
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].kind !== 'string' || tokens[i + 1]?.value !== '::') continue;
      const cast = tokens[i + 2]?.kind === 'word' && tokens[i + 2].value.toLowerCase() === 'regclass';
      if (!cast) continue;
      const inner = /** @type {any[]} */ (sqlTokens(tokens[i].value));
      const renamed = this.qualifiedAt(tokens[i].value, inner, 0);
      if (renamed === null) continue;
      const end = quotedSqlToken(sql, tokens[i].at)?.end;
      if (end === undefined) throw refuse(`a relation named in '${sql}' cannot be read`);
      const text = applyEdits(tokens[i].value, [renamed.edit]);
      edits.push({ at: tokens[i].at, end, text: literal(text) });
    }
    return edits;
  }

  /**
   * A function's whole definition with its own name and every relation its
   * body names renamed: a name not after `.` (a field of a row or a table's
   * column), and refused where it names a column too.
   * @param {string} sql @param {string} what
   */
  body(sql, what) {
    if (this.only === undefined) throw new Error('a body rename needs the names it may replace');
    const tokens = /** @type {any[]} */ (sqlTokens(sql));
    const edits = [];
    for (let i = 0; i < tokens.length; i++) {
      if (!isName(tokens, i)) continue;
      if (tokens[i - 1]?.kind === 'symbol' && tokens[i - 1].value === '.') continue;
      const renamed = this.qualifiedAt(sql, tokens, i);
      if (renamed === null) continue;
      const last = tokens[renamed.next - 1];
      if (this.columns.has(nameOf(last)))
        throw refuse(`the source's ${what} names '${nameOf(last)}', a relation and a column both, which a move cannot tell apart`);
      edits.push(renamed.edit);
      i = renamed.next - 1;
    }
    return applyEdits(sql, [...edits, ...this.regclassEdits(sql, tokens)]);
  }
}

/**
 * One column's definition, from its catalog row and, for an identity, its sequence's.
 * @param {any} column @param {any} identitySequence @param {Renamer} names
 */
function columnSql(column, identitySequence, names) {
  const m = column.metadata;
  if (m.typeSchema !== 'pg_catalog' && m.typeSchema === names.source)
    throw refuse(`the source's column '${column.owner}.${column.name}' is of type '${m.typeName}', declared in the source schema`);
  const parts = [q(column.name), m.type];
  // the storage and compression the column holds, which a type's default need not be
  const storage = ({ p: 'PLAIN', e: 'EXTERNAL', m: 'MAIN', x: 'EXTENDED' })[/** @type {'p'} */ (m.storage)];
  if (storage !== undefined) parts.push(`STORAGE ${storage}`);
  const compression = ({ p: 'pglz', l: 'lz4' })[/** @type {'p'} */ (m.compression)];
  if (compression !== undefined) parts.push(`COMPRESSION ${compression}`);
  if (m.collation !== null && m.collation !== undefined && m.collation !== 'default')
    parts.push(`COLLATE ${q(m.collationSchema)}.${q(m.collation)}`);
  if (m.generated === 's' || m.generated === 'v')
    parts.push(`GENERATED ALWAYS AS (${column.sql}) ${m.generated === 's' ? 'STORED' : 'VIRTUAL'}`);
  else if (m.identity === 'a' || m.identity === 'd') {
    if (identitySequence === undefined) throw refuse(`the identity of '${column.owner}.${column.name}' names no sequence`);
    const s = identitySequence.metadata;
    // an identity's sequence takes the column's type: PostgreSQL refuses an AS among its options
    parts.push(`GENERATED ${m.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY (SEQUENCE NAME ${q(names.to(identitySequence.name))} `
      + `START WITH ${s.start} INCREMENT BY ${s.increment} MINVALUE ${s.min} MAXVALUE ${s.max} CACHE ${s.cache} ${s.cycle ? 'CYCLE' : 'NO CYCLE'})`);
  }
  else if (column.sql !== null) parts.push(`DEFAULT ${names.positional(column.sql, [], `default of '${column.owner}.${column.name}'`)}`);
  if (m.nullable === false) parts.push('NOT NULL');
  return parts.join(' ');
}

/**
 * The source's objects as the statements that create them in the namespace,
 * in the order they run, with the rows copied between the tables and their
 * constraints. Refuses what a move does not carry.
 * @param {any} dialect @param {any[]} rows - the source's catalog
 * @param {string} source @param {string} target @param {string} namespace
 */
function planMove(dialect, rows, source, target, namespace) {
  const dropped = (/** @type {string} */ name) => DROPPED.includes(name);
  const of = (/** @type {string} */ type) => rows.filter((row) => row.type === type && !dropped(row.owner));
  const tables = of('table');
  for (const table of tables) {
    const m = table.metadata;
    if (table.name !== table.owner) continue;
    if (m.kind !== 'r') throw refuse(`the source's relation '${table.name}' is ${m.kind === 'v' || m.kind === 'm' ? 'a view' : 'not a plain table'}, which a move on PostgreSQL does not carry`);
    if (m.inherits !== null || m.partitionKey !== null) throw refuse(`the source's table '${table.name}' inherits or is partitioned, which a move does not carry`);
    if (m.rls || m.forceRls) throw refuse(`the source's table '${table.name}' has row-level security, which a move does not carry`);
    if (m.accessMethod !== null && m.accessMethod !== 'heap') throw refuse(`the source's table '${table.name}' uses access method '${m.accessMethod}'`);
  }
  for (const row of rows) {
    if (row.type === 'view') throw refuse(`the source's relation '${row.name}' is a view, which a move on PostgreSQL does not carry`);
    if (row.type === 'policy') throw refuse(`the source's table '${row.owner}' holds policy '${row.name}', which a move does not carry`);
    if (row.type === 'type') throw refuse(`the source declares type '${row.name}', which a move does not carry`);
    if (row.type === 'function' && row.metadata.extension !== null) throw refuse(`the source holds extension '${row.metadata.extension}''s function '${row.name}': install the extension in another schema`);
    if (row.type !== 'schema' && row.type !== 'dependency' && row.type !== 'column' && namespaceOfName(row.name) !== undefined)
      throw refuse(`the source holds ${row.type}:${row.name}, a name of a namespace's form ('${namespaceOfName(row.name)}__…'); a schema moves from the default namespace only`);
  }
  const triggers = of('trigger');
  const functions = rows.filter((row) => row.type === 'function');
  // a rule program is named after its physical table, by the trigger that calls it
  const programs = new Map();
  for (const trigger of triggers) {
    const program = programName(dialect, trigger.owner, trigger.name, namespace);
    if (program !== null) {
      programs.set(trigger.name, program);
      if (trigger.metadata.function === trigger.name && trigger.metadata.functionSchema === source) programs.set(trigger.metadata.function, program);
    }
  }
  /** @type {Map<string, string>} */
  const names = new Map();
  /** The name an index the store named after its table (`<table>_<name>`, whole) has after it: `undefined` for
   * any other, an index beside a declared one (`<index>$<kind>`) among them, which keeps its own rule.
   * @param {any} row @returns {string | undefined} */
  const ownIndexName = (row) => {
    const name = String(row.name);
    const own = name.startsWith(`${row.owner}_`) ? name.slice(String(row.owner).length + 1) : '';
    return own !== '' && !own.includes('$') ? own : undefined;
  };
  /** Such an index named after the table's name in the namespace, as an open there names it
   * ({@link composedIndexName}); `undefined` for any other row. @param {any} row */
  const indexInNamespace = (row) => {
    const own = row.type === 'index' ? ownIndexName(row) : undefined;
    return own === undefined ? undefined : composedIndexName(dialect, prefixed(row.owner), own);
  };
  // a name past the identifier limit is cut as PostgreSQL cuts the one a store opened in the namespace creates
  const prefixed = (/** @type {string} */ from) => clipToBytes(physicalName(namespace, from), IDENTIFIER_BYTES);
  // a name PostgreSQL or the store chose after its table's is chosen again after the table's name in the
  // namespace, as an open there chooses it: a key, a CHECK, a sequence its column owns
  const chosen = (/** @type {any} */ row) => {
    if (row.type === 'sequence') {
      const m = row.metadata;
      return m.table === null || m.column === null ? undefined : chosenAgain(row.name, m.table, prefixed(m.table), [m.column], ['seq']);
    }
    if (row.type !== 'constraint') return undefined;
    const columns = /** @type {string[]} */ (row.metadata.columns ?? []);
    const key = columns.find((column) => keyCheckName(dialect, row.owner, column) === row.name);
    if (key !== undefined) return keyCheckName(dialect, prefixed(row.owner), key);
    return chosenAgain(row.name, row.owner, prefixed(row.owner), [undefined, ...columns, ...(columns.length > 1 ? [columns.join('_')] : [])],
      ['pkey', 'key', 'check', 'fkey', 'excl']);
  };
  const renamed = rows.filter((row) => (row.type === 'function' && !dropped(row.owner))
    || (['table', 'sequence', 'index', 'constraint', 'trigger'].includes(row.type) && !dropped(row.owner)));
  // a key's index carries its constraint's name: the constraint names both
  const later = (/** @type {any} */ row) => (row.type === 'constraint' || row.type === 'sequence' ? 0 : 1);
  for (const row of renamed.sort((a, b) => later(a) - later(b))) {
    const from = row.type === 'function' ? row.owner : row.name;
    if (!names.has(from)) names.set(from, programs.get(from) ?? chosen(row) ?? indexInNamespace(row) ?? prefixed(from));
  }
  const columns = new Set(of('column').map((column) => column.name));
  const renamer = new Renamer(source, target, names, columns);
  // a function's body names relations, sequences and functions; a constraint's, an index's or a trigger's name stays
  const bodies = new Renamer(source, target, names, columns, new Set(rows.filter((row) => row.type === 'table' || row.type === 'sequence')
    .map((row) => String(row.name)).concat(functions.map((fn) => String(fn.owner)))));

  const sequences = of('sequence').filter((s) => !dropped(s.metadata.table ?? ''));
  const identity = new Map(sequences.filter((s) => s.metadata.dependency === 'i').map((s) => [`${s.metadata.table}.${s.metadata.column}`, s]));
  const plan = { sequences: /** @type {string[]} */ ([]), tables: /** @type {string[]} */ ([]), copies: /** @type {any[]} */ ([]),
    positions: /** @type {string[]} */ ([]), constraints: /** @type {string[]} */ ([]), indexes: /** @type {string[]} */ ([]),
    functions: /** @type {string[]} */ ([]), triggers: /** @type {string[]} */ ([]), renamed: /** @type {any[]} */ ([]), names };
  for (const s of sequences) {
    const to = renamer.to(s.name);
    plan.positions.push(`SELECT pg_catalog.setval(${literal(`${q(target)}.${q(to)}`)}, s.last_value, s.is_called) FROM ${q(source)}.${q(s.name)} AS s`);
    plan.renamed.push({ type: 'sequence', from: s.name, to });
    if (s.metadata.dependency === 'i') continue;
    const m = s.metadata;
    plan.sequences.push(`CREATE SEQUENCE ${q(to)} AS ${m.type} INCREMENT BY ${m.increment} MINVALUE ${m.min} MAXVALUE ${m.max} `
      + `START WITH ${m.start} CACHE ${m.cache} ${m.cycle ? 'CYCLE' : 'NO CYCLE'}`);
  }
  const plainTables = tables.filter((table) => table.name === table.owner);
  const allColumns = of('column');
  for (const table of plainTables) {
    const to = renamer.to(table.name);
    const cols = allColumns.filter((c) => c.owner === table.name).sort((a, b) => a.metadata.ordinal - b.metadata.ordinal);
    const m = table.metadata;
    const options = Array.isArray(m.options) && m.options.length > 0 ? ` WITH (${m.options.join(', ')})` : '';
    plan.tables.push(`CREATE ${m.persistence === 'u' ? 'UNLOGGED ' : ''}TABLE ${q(to)} (`
      + `${cols.map((c) => columnSql(c, identity.get(`${table.name}.${c.name}`), renamer)).join(', ')})${options}`);
    const copied = cols.filter((c) => c.metadata.generated !== 's' && c.metadata.generated !== 'v').map((c) => q(c.name)).join(', ');
    plan.copies.push({ table: table.name, to, sql: copied === '' ? null
      : `INSERT INTO ${q(to)} (${copied}) OVERRIDING SYSTEM VALUE SELECT ${copied} FROM ${q(source)}.${q(table.name)}` });
    plan.renamed.push({ type: 'table', from: table.name, to });
  }
  for (const s of sequences.filter((x) => x.metadata.dependency === 'a' && x.metadata.table !== null))
    plan.constraints.push(`ALTER SEQUENCE ${q(renamer.to(s.name))} OWNED BY ${q(renamer.to(s.metadata.table))}.${q(s.metadata.column)}`);
  // keys first, then checks and exclusions, then foreign keys, which name the keys
  const constraints = of('constraint').filter((c) => c.metadata.kind !== 'n');
  const rank = (/** @type {any} */ c) => ({ p: 0, u: 1, x: 2, c: 3, f: 4 })[/** @type {'p'} */ (c.metadata.kind)] ?? 5;
  for (const c of [...constraints].sort((a, b) => rank(a) - rank(b))) {
    const definition = c.metadata.kind === 'f' ? renamer.positional(c.sql, [['REFERENCES']], `constraint '${c.name}'`)
      : renamer.positional(c.sql, [], `constraint '${c.name}'`);
    // pg_get_constraintdef prints NOT VALID for a constraint not validated
    plan.constraints.push(`ALTER TABLE ${q(renamer.to(c.owner))} ADD CONSTRAINT ${q(renamer.to(c.name))} ${definition}`);
    plan.renamed.push({ type: 'constraint', from: c.name, to: renamer.to(c.name) });
  }
  const keyed = new Set(constraints.filter((c) => ['p', 'u', 'x'].includes(c.metadata.kind)).map((c) => `${c.owner}.${c.name}`));
  for (const index of of('index').filter((i) => !keyed.has(`${i.owner}.${i.name}`))) {
    plan.indexes.push(renamer.positional(index.sql, [['INDEX'], ['ON']], `index '${index.name}'`));
    // the name it was shortened from, where the namespace's prefix made it too long to keep, as an open there records it
    const own = ownIndexName(index);
    const recorded = own === undefined ? null : naturalNameSql(dialect, prefixed(index.owner), own);
    if (recorded !== null) plan.indexes.push(recorded);
    plan.renamed.push({ type: 'index', from: index.name, to: renamer.to(index.name) });
  }
  for (const fn of functions) {
    if (fn.sql === null) throw refuse(`the source's function '${fn.name}' is an aggregate or a window function, which a move does not carry`);
    const config = JSON.stringify(fn.metadata.config ?? []);
    if (config.includes(source)) throw refuse(`the source's function '${fn.name}' sets a search path naming the source schema`);
    plan.functions.push(bodies.body(fn.sql, `function '${fn.name}'`));
    plan.renamed.push({ type: 'function', from: fn.owner, to: renamer.to(fn.owner) });
  }
  for (const trigger of triggers) {
    plan.triggers.push(renamer.positional(trigger.sql, [['TRIGGER'], ['ON'], ['EXECUTE', 'FUNCTION']], `trigger '${trigger.name}'`));
    if (trigger.metadata.enabled !== 'O')
      plan.triggers.push(`ALTER TABLE ${q(renamer.to(trigger.owner))} ${({ D: 'DISABLE', R: 'ENABLE REPLICA', A: 'ENABLE ALWAYS' })[/** @type {'D'} */ (trigger.metadata.enabled)] ?? 'ENABLE'} TRIGGER ${q(renamer.to(trigger.name))}`);
    plan.renamed.push({ type: 'trigger', from: trigger.name, to: renamer.to(trigger.name) });
  }
  return plan;
}

/**
 * The name a trigger's rule program takes in the namespace, or `null` where
 * the trigger is not one the store names after its table.
 * @param {any} dialect @param {string} table @param {string} name @param {string} namespace
 */
function programName(dialect, table, name, namespace) {
  if (typeof dialect.ruleProgramName !== 'function' || !name.startsWith('_jaren_rule_')) return null;
  const counted = `_jaren_rule_${table.length}_${table}_`;
  const suffix = name.startsWith(counted) ? name.slice(counted.length) : name.slice(dialect.ruleProgramName(table, '').length);
  if (suffix === '' || dialect.ruleProgramName(table, suffix) !== name) return null;
  return dialect.ruleProgramName(physicalName(namespace, table), suffix);
}

/** `sql` without the schema `schema` qualifying a name. @param {string} sql @param {string} schema */
function unqualified(sql, schema) {
  const tokens = /** @type {any[]} */ (sqlTokens(sql));
  const edits = [];
  for (let i = 0; i + 1 < tokens.length; i++)
    if (isName(tokens, i) && nameOf(tokens[i]) === schema && tokens[i + 1].kind === 'symbol' && tokens[i + 1].value === '.' && isName(tokens, i + 2))
      edits.push({ at: tokens[i].at, end: tokens[i + 2].at, text: '' });
  return applyEdits(sql, edits);
}

/**
 * The source's catalog as its namespace reads it back: each name as the move
 * names it in the namespace (`names`), the prefix stripped again — in the
 * object's name, its owner's and its text.
 * @param {any[]} rows @param {string} namespace @param {Map<string, string>} names
 */
function asNamespaceReads(rows, namespace, names) {
  const prefix = physicalName(namespace, '');
  const cut = (/** @type {string} */ name) => {
    const to = names.get(name);
    return to !== undefined && to.startsWith(prefix) ? to.slice(prefix.length) : name;
  };
  const renamed = new Map();
  for (const row of rows) for (const name of [row.name, row.owner]) if (typeof name === 'string' && cut(name) !== name) renamed.set(name, cut(name));
  if (renamed.size === 0) return rows;
  /** @param {string} sql @returns {string} */
  const text = (sql) => {
    const tokens = /** @type {any[]} */ (sqlTokens(sql));
    const edits = tokens.filter((t) => (t.kind === 'word' || t.kind === 'identifier') && renamed.has(t.value))
      .map((t) => ({ at: t.at, end: /** @type {number} */ (endOf(sql, t)), text: t.kind === 'word' ? renamed.get(t.value) : q(renamed.get(t.value)) }));
    // a relation a string cast to regclass names
    tokens.forEach((t, i) => {
      if (t.kind !== 'string' || tokens[i + 1]?.value !== '::' || tokens[i + 2]?.value?.toLowerCase?.() !== 'regclass') return;
      const inner = text(t.value), end = quotedSqlToken(sql, t.at)?.end;
      if (inner !== t.value && end !== undefined) edits.push({ at: t.at, end, text: literal(inner) });
    });
    return applyEdits(sql, edits);
  };
  return rows.map((row) => ({ ...row, name: renamed.get(row.name) ?? row.name, owner: renamed.get(row.owner) ?? row.owner,
    sql: typeof row.sql === 'string' ? text(row.sql) : row.sql }));
}

/** Catalog objects as compared across two schemas: the schema's name set aside, dependencies left out,
 * and a NOT NULL constraint (PostgreSQL 18 keeps one per column, named from its table) left to the
 * column that carries it, whose nullability is compared with the table: the namespace's takes the name
 * its own table gives it, which a table's long name clips apart from the source's.
 * @param {any[]} objects @param {string} schema */
function comparable(objects, schema) {
  const blank = (/** @type {any} */ value) => {
    if (value === schema) return '';
    if (Array.isArray(value)) return value.map(blank);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blank(v)]));
    return value;
  };
  return new Map(objects.filter((o) => o.type !== 'dependency' && o.type !== 'schema' && !isEngineTable(o.owner) && !isEngineTable(o.name)
    && !(o.type === 'constraint' && o.metadata?.kind === 'n'))
    .map((o) => [`${o.type}:${o.owner}:${o.name}`, canonicalizeJson(blank({ type: o.type, name: o.name, owner: o.owner,
      sql: typeof o.sql === 'string' ? unqualified(o.sql, schema) : o.sql, metadata: o.metadata }))]));
}

/** @param {string | undefined} text */
const clip = (text) => (text === undefined || text.length <= 400 ? String(text) : `${text.slice(0, 400)}…`);

/** The first difference between two comparable catalogs, or `null`. @param {Map<string, string>} want @param {Map<string, string>} have */
function differenceOf(want, have) {
  for (const [key, value] of want) {
    if (!have.has(key)) return `the namespace lacks ${key}`;
    if (have.get(key) !== value) return `the namespace's ${key} is not the source's (${clip(have.get(key))} where the source holds ${clip(value)})`;
  }
  for (const key of have.keys()) if (!want.has(key)) return `the namespace holds ${key}, which the source does not`;
  return null;
}

/**
 * Move a PostgreSQL store's schema into a namespace of another schema of the
 * same database. See the module comment and MIGRATION-FORMAT §6.3.
 * @param {{ driver: any }} source - never written
 * @param {{ driver: any }} target
 * @param {any} options - `moveIntoNamespace`'s, read by the caller
 * @param {Record<string, any>} runOptions - passed to the run that records the baseline
 * @param {Record<string, any>} statusOptions
 * @returns {Promise<any>} the report
 */
export async function movePostgresNamespace(source, target, options, runOptions, statusOptions) {
  const { namespace, migration } = options;
  const model = options.model ?? options.baseline;
  /** @type {any} */ let held = null;
  /** @type {any} */ let connection = null;
  let committed = false;
  let phase = 'opening the source';
  try {
    held = await source.driver.open(undefined);
    phase = 'opening the target';
    connection = await target.driver.open(undefined);
    if (held.dialect?.name !== 'postgres' || connection.dialect?.name !== 'postgres')
      throw refuse('a move names a SQLite file by its path: { driver, path }, for the source and the target both');
    const [from, to] = [await placeOf(held), await placeOf(connection)];
    if (from.db !== to.db || from.started !== to.started) throw refuse('the source and the target are schemas of two databases: a move copies within one');
    if (from.schema === null || to.schema === null) throw refuse('the source or the target names no schema');
    if (from.schema === to.schema) throw refuse('the source and the target are one schema: a move copies a schema into another');
    const [lock] = await rowsOf(held, OWNER_LOCK.acquire);
    // the driver reads a boolean as 1 or 0, as SQLite spells one
    if (lock?.held !== true && lock?.held !== 1) throw refuse(`a store holds the owner lock of schema '${from.schema}': close the store that writes the source, then move it`);
    const sourceSchema = String(from.schema), targetSchema = String(to.schema);
    phase = 'copying into the target';
    const report = await connection.transaction(async (/** @type {any} */ scope) => {
      // taken without waiting: the snapshot the copy reads is the first statement's, and it must not
      // be one a migration that held the lock commits past
      const [locks] = await rowsOf(scope, `SELECT pg_catalog.pg_try_advisory_xact_lock(${POSTGRES_LOCK_CLASSES.migration}, pg_catalog.hashtext($1)) AS target, `
        + `pg_catalog.pg_try_advisory_xact_lock(${POSTGRES_LOCK_CLASSES.migration}, pg_catalog.hashtext($2)) AS source`, [targetSchema, sourceSchema]);
      for (const [side, schema] of /** @type {const} */ ([['target', targetSchema], ['source', sourceSchema]]))
        if (locks?.[side] !== true && locks?.[side] !== 1) throw refuse(`a migration runs on schema '${schema}': move once it has finished`);
      // a store that owns the namespace by a lock of its own writes beside the move: its
      // lock is looked up by its key, since a namespace with no table yet may hold one
      await refuseNamespaceLeases(scope, Date.now, `a move into namespace '${namespace}'`, [namespace]);
      const before = await catalogOf(scope, targetSchema);
      const occupied = before.filter((row) => row.type !== 'schema' && row.type !== 'dependency' && row.type !== 'column'
        && (ownsName(namespace, row.name) || ownsName(namespace, row.owner)));
      if (occupied.length > 0)
        throw refuse(`namespace '${namespace}' already holds ${occupied.length} object(s) in schema '${targetSchema}' `
          + `(${occupied.slice(0, 5).map((o) => `${o.type}:${o.name}`).join(', ')}${occupied.length > 5 ? ', …' : ''}); `
          + 'drop it with dropNamespace() or choose another namespace; nothing was written');
      const rows = await catalogOf(scope, sourceSchema);
      const plan = planMove(connection.dialect, rows, sourceSchema, targetSchema, namespace);
      for (const sql of [...plan.sequences, ...plan.tables]) await scope.exec(sql);
      for (const copy of plan.copies) if (copy.sql !== null) await scope.exec(copy.sql);
      for (const sql of [...plan.positions]) await rowsOf(scope, sql);
      for (const sql of [...plan.constraints, ...plan.indexes, ...plan.functions, ...plan.triggers]) await scope.exec(sql);
      // the namespace, read under its logical names, is the source
      const after = (await catalogOf(scope, targetSchema)).filter((row) => row.schema === targetSchema);
      const logical = postgresNamespaceCatalog(connection.dialect, namespace, after);
      if (logical.misnamed.length > 0) throw refuse(`the copy names ${logical.misnamed[0].type}:${logical.misnamed[0].name} outside the namespace`);
      const difference = differenceOf(comparable(asNamespaceReads(rows.filter((row) => !DROPPED.includes(row.owner)), namespace, plan.names), sourceSchema),
        comparable(logical.objects, targetSchema));
      if (difference !== null) throw new DbCompileError('JD0023', `the copy into namespace '${namespace}' was rolled back: ${difference}; the target schema is as it was`);
      const tables = [];
      for (const copy of plan.copies) {
        const [counts] = await rowsOf(scope, `SELECT (SELECT count(*) FROM ${q(sourceSchema)}.${q(copy.table)})::text AS want, `
          + `(SELECT count(*) FROM ${q(copy.to)})::text AS have`);
        if (counts.want !== counts.have)
          throw new DbCompileError('JD0023', `the copy into namespace '${namespace}' was rolled back: table '${copy.to}' holds ${counts.have} row(s) `
            + `where the source holds ${counts.want}; the target schema is as it was`);
        tables.push({ name: copy.table, table: copy.to, sourceRows: Number(counts.want), targetRows: Number(counts.have) });
      }
      return { tables, renamed: plan.renamed, carried: plan.copies.map((c) => c.table).filter(isEngineTable).map((name) => physicalName(namespace, name)),
        dropped: rows.filter((row) => row.type === 'table' && DROPPED.includes(row.name)).map((row) => row.name) };
    }, undefined, 'deferred', { isolation: 'repeatable read' });
    committed = true;

    phase = 'recording the baseline in the namespace';
    const recorded = await migrate({ driver: target.driver, namespace }, [migration], { baseline: options.baseline, model, ...runOptions });
    phase = 'reading the namespace\'s status';
    const status = await migrationStatus({ driver: target.driver, namespace }, [migration], { model, ...statusOptions });
    if (status.upToDate !== true || (status.drift ?? null) !== null)
      throw new DbCompileError('JD0023', `namespace '${namespace}' does not read as its baseline after the copy `
        + `(${status.drift ?? 'not up to date'}); the namespace was dropped and the target schema is as it was`);
    const names = engineNames(namespace);
    return {
      namespace,
      source: sourceSchema,
      target: targetSchema,
      backupPath: null,
      baseline: migration.id,
      applied: recorded.applied,
      tables: report.tables.filter((/** @type {any} */ t) => !isEngineTable(t.name)),
      renamed: report.renamed,
      engine: { carried: report.carried, dropped: report.dropped, recorded: [names.history, names.identity] },
    };
  }
  catch (error) {
    const failure = error instanceof DbCompileError && !committed ? error
      : wrapDriverError(error, { code: error instanceof DbCompileError ? error.code : 'JD0023',
        reason: `the move into namespace '${namespace}' failed while ${phase}${committed ? '' : '; the target schema is as it was'}`, always: true });
    if (committed) {
      try { await dropPostgresNamespace(target, namespace); }
      catch (dropError) { throw new AggregateError([failure, dropError], `the move failed after its copy, and dropping namespace '${namespace}' failed too`, { cause: failure }); }
    }
    throw failure;
  }
  finally {
    // a session that cannot release its lock or close is discarded with it: the move's outcome stands
    if (held !== null) {
      try { await rowsOf(held, OWNER_LOCK.release); }
      catch { /* the session closes below, and its lock with it */ }
      try { await held.close({ discard: true }); }
      catch { /* nothing the move wrote depends on it */ }
    }
    try { await connection?.close(); }
    catch { /* nothing the move wrote depends on it */ }
  }
}
