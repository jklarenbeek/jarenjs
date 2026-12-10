/** Structural authoring with explicit native dialect semantics. */
import type { Dialect, QueryCursor, SyncQueryCursor, PhysicalMigrationDocument, PostgresPhysicalMigrationTarget, YieldEvery } from './index.js';
export type SqlValue = string | number | bigint | boolean | Uint8Array | null;
export type SqlInput = SqlValue | SqlExpression;
export type SqlOperator = '=' | '<>' | '<' | '<=' | '>' | '>=' | 'IS' | 'IS NOT'
  | '+' | '-' | '*' | '/' | '%' | '||' | 'AND' | 'OR' | 'LIKE' | 'NOT LIKE' | 'GLOB';
export type SqlFunction = 'coalesce' | 'nullif' | 'trim' | 'ltrim' | 'rtrim' | 'lower' | 'upper'
  | 'length' | 'instr' | 'strpos' | 'abs' | 'round' | 'typeof' | 'json_extract' | 'json_valid' | 'json_type'
  | 'count' | 'sum' | 'total' | 'avg' | 'min' | 'max'
  | 'date' | 'time' | 'datetime' | 'julianday' | 'unixepoch' | 'strftime'
  | 'jsonb_typeof' | 'json_typeof' | 'octet_length';
export type SqlType = 'INTEGER' | 'REAL' | 'TEXT' | 'BLOB' | 'NUMERIC' | 'SMALLINT' | 'BIGINT'
  | 'DOUBLE PRECISION' | 'BYTEA' | 'BOOLEAN' | 'UUID' | 'JSON' | 'JSONB' | 'DATE' | 'TIMESTAMP' | 'TIMESTAMPTZ';
export type SqlCollation = 'BINARY' | 'NOCASE' | 'RTRIM' | 'C' | 'POSIX';
export type SqlExpression =
  | { readonly $sql: 'column'; readonly name: string; readonly table?: string }
  | { readonly $sql: 'value'; readonly value: SqlValue }
  | { readonly $sql: 'param'; readonly name: string }
  | { readonly $sql: 'binary'; readonly op: SqlOperator; readonly left: SqlInput; readonly right: SqlInput; readonly escape?: string }
  | { readonly $sql: 'contains'; readonly value: SqlInput; readonly text: SqlInput; readonly caseInsensitive?: boolean }
  | { readonly $sql: 'not'; readonly value: SqlInput }
  | { readonly $sql: 'in'; readonly value: SqlInput; readonly values: readonly SqlInput[] | SqlSelect; readonly negate?: boolean }
  | { readonly $sql: 'call'; readonly name: SqlFunction; readonly args: readonly SqlInput[]; readonly distinct?: boolean }
  | { readonly $sql: 'cast'; readonly value: SqlInput; readonly type: SqlType }
  | { readonly $sql: 'collate'; readonly value: SqlInput; readonly collation: SqlCollation }
  | { readonly $sql: 'case'; readonly branches: readonly { when: SqlInput; then: SqlInput }[]; readonly otherwise?: SqlInput }
  | { readonly $sql: 'scalar' | 'exists'; readonly query: SqlSelect }
  | { readonly $sql: 'json'; readonly value: SqlInput; readonly path: SqlJsonPath; readonly as?: SqlJsonRead; readonly text?: boolean }
  | { readonly $sql: 'foldCase'; readonly value: SqlInput };
/** A JSON path: `'$'` then `.name`, `."name"` or `[n]` steps, or a list of
 * member names and nonnegative array positions. */
export type SqlJsonPath = string | readonly (string | number)[];
/** What `sql.json` reads a member as. */
export type SqlJsonRead = 'text' | 'number' | 'integer' | 'boolean' | 'json' | 'type';
export interface SqlOrder { readonly by: SqlInput; readonly direction?: 'asc' | 'desc'; readonly nulls?: 'first' | 'last' }
export type SqlProjection = '*' | Readonly<Record<string, SqlInput>>;
export type SqlSource = string | { readonly table: string; readonly as?: string } | { readonly query: SqlSelect; readonly as?: string };
export interface SqlSelect {
  readonly from?: SqlSource;
  readonly columns?: SqlProjection;
  readonly joins?: readonly { source: SqlSource; type?: 'inner' | 'left' | 'cross'; on?: SqlInput }[];
  readonly where?: SqlInput;
  readonly groupBy?: readonly SqlInput[];
  readonly having?: SqlInput;
  readonly orderBy?: readonly SqlOrder[];
  readonly distinct?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly union?: readonly SqlSelect[];
  readonly all?: boolean;
}
export type SqlConflict = { readonly target?: readonly (string | SqlExpression)[]; readonly where?: SqlInput } & (
  { readonly action: 'nothing' } | { readonly action: 'update'; readonly set: Readonly<Record<string, SqlInput>>; readonly updateWhere?: SqlInput });
export type SqlMutation = { readonly table: string; readonly returning?: SqlProjection } & (
  | { readonly op: 'update'; readonly set: Readonly<Record<string, SqlInput>>; readonly where: SqlInput; readonly reporting?: 'matched' | 'changed' }
  | { readonly op: 'delete'; readonly where: SqlInput }
  | ({ readonly op: 'insert'; readonly conflict?: SqlConflict; readonly ignore?: boolean } & (
    { readonly values: Readonly<Record<string, SqlInput>> } | { readonly source: SqlSelect; readonly columns: readonly string[] })));
export interface RelationalOptions { readonly externals?: Readonly<Record<string, SqlValue>>; readonly signal?: AbortSignal }
/** `store.relational.iterate`'s options: a call's, and the root cursor's
 * turn for the event loop (MODEL-FORMAT §5.1). A transaction view's
 * `iterate`, the synchronous twin and the bare engine refuse
 * `yieldEvery` (`JD0013`). */
export interface RelationalCursorOptions extends RelationalOptions { readonly yieldEvery?: YieldEvery }
export interface RelationalPlan { readonly sql: string; readonly params: readonly SqlValue[]; readonly access: 'read' | 'write' }
/** `lastInsertRowid` is present only after an insert that inserted a row of
 * a rowid table on SQLite: never after an insert that inserted nothing, an
 * upsert (it may have updated — `returning` names the row), an insert into
 * a WITHOUT ROWID table, or on PostgreSQL. */
export interface RelationalMutationResult { readonly affected: number; readonly rows?: readonly Record<string, unknown>[]; readonly lastInsertRowid?: number | bigint }
export interface RelationalEngine {
  plan(document: SqlSelect | SqlMutation, options?: RelationalOptions): RelationalPlan;
  all<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): T[];
  get<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): T | undefined;
  iterate<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): IterableIterator<T>;
  execute(document: SqlMutation, options?: RelationalOptions): RelationalMutationResult;
  dispose(): void;
}
export interface AsyncRelationalEngine {
  plan(document: SqlSelect | SqlMutation, options?: RelationalOptions): RelationalPlan;
  all<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): Promise<T[]>;
  get<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): Promise<T | undefined>;
  iterate<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): QueryCursor<T>;
  execute(document: SqlMutation, options?: RelationalOptions): Promise<RelationalMutationResult>;
  dispose(): Promise<void>;
}
/**
 * The relational engine bound to a Store (MODEL-FORMAT §5.3): the same
 * documents, results and codes as {@link relational}, admitted by the
 * Store. At the root (`store.relational`) a read takes the gate, prepared
 * read-only so a pool reader can serve it; a cursor is admitted per pull;
 * a write runs in a top-level transaction of its own that takes the writer
 * lock. On a transaction view (`tx.relational`) every call runs as that
 * exact scope (`JD2070` once it settled, `JD2098` after a hold limit) and a
 * write is a savepoint of the transaction. A write is refused while
 * tracked changes are pending (`JD2041`), when its table belongs to an entity
 * with a store-only invariant (`JD2095`), and under journal capture (`JD0051`);
 * session capture records it. The Store owns its lifetime: there is no
 * `dispose`.
 */
export interface StoreRelational {
  plan(document: SqlSelect | SqlMutation, options?: RelationalOptions): RelationalPlan;
  all<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): Promise<T[]>;
  get<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): Promise<T | undefined>;
  iterate<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalCursorOptions): QueryCursor<T>;
  execute(document: SqlMutation, options?: RelationalOptions): Promise<RelationalMutationResult>;
}
/** The synchronous twin of {@link StoreRelational} (`store.sync.relational`,
 * `tx.sync.relational`): values, and a contended call is `JD0012`. */
export interface SyncStoreRelational {
  plan(document: SqlSelect | SqlMutation, options?: RelationalOptions): RelationalPlan;
  all<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): T[];
  get<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): T | undefined;
  iterate<T = Record<string, unknown>>(document: SqlSelect, options?: RelationalOptions): SyncQueryCursor<T>;
  execute(document: SqlMutation, options?: RelationalOptions): RelationalMutationResult;
}
export declare const sql: {
  column(name: string, table?: string): SqlExpression;
  value(value: SqlValue): SqlExpression;
  param(name: string): SqlExpression;
  /** `AND` and `OR` take any number of operands, nested from the left as SQL
   * reads `a AND b AND c` (within the 64-level nesting limit); every other
   * operator takes two, and a third is refused `JD0038`. */
  binary(op: 'AND' | 'OR', left: SqlInput, right: SqlInput, ...more: SqlInput[]): SqlExpression;
  binary(op: SqlOperator, left: SqlInput, right: SqlInput): SqlExpression;
  /** `LIKE` (`NOT LIKE` when `negate`); a one-character `escape` makes `%`,
   * `_` and itself literal in `pattern`. Case follows each engine's LIKE:
   * SQLite folds ASCII letters, PostgreSQL folds none. */
  like(value: SqlInput, pattern: SqlInput, options?: { readonly escape?: string; readonly negate?: boolean }): SqlExpression;
  /** Whether `text` occurs in `value`, each character compared as itself
   * (`%` and `_` included), with one answer on every engine: case-sensitive,
   * or with `caseInsensitive` folding ASCII letters and no others. */
  contains(value: SqlInput, text: SqlInput, options?: { readonly caseInsensitive?: boolean }): SqlExpression;
  not(value: SqlInput): SqlExpression;
  in(value: SqlInput, values: readonly SqlInput[] | SqlSelect, negate?: boolean): SqlExpression;
  call(name: SqlFunction, args: readonly SqlInput[], options?: { distinct?: boolean }): SqlExpression;
  cast(value: SqlInput, type: SqlType): SqlExpression;
  collate(value: SqlInput, collation: SqlCollation): SqlExpression;
  case(branches: readonly { when: SqlInput; then: SqlInput }[], otherwise?: SqlInput): SqlExpression;
  scalar(query: SqlSelect): SqlExpression;
  exists(query: SqlSelect): SqlExpression;
  /** A member of a JSON document, read alike on SQLite and PostgreSQL:
   * `'text'`, `'number'` (a double), `'boolean'` (1 or 0), `'json'` (the
   * member as JSON text, the default) or `'type'` (`'string'`, `'number'`,
   * `'boolean'`, `'null'`, `'object'` or `'array'`). An absent member, or one
   * of another type than the read, is NULL. With `text: true` a `'number'`
   * or `'integer'` read also takes a string whose whole text is a JSON number
   * (`"5"`, `"22.0000"`); any other string is NULL, and none raises. */
  json(value: SqlInput, path: SqlJsonPath, as: 'number' | 'integer', options?: { readonly text?: boolean }): SqlExpression;
  json(value: SqlInput, path: SqlJsonPath, as?: SqlJsonRead): SqlExpression;
  /** `value` with its ASCII letters lowered and no others, alike on SQLite and
   * PostgreSQL: compare, order or group folded values for what SQLite's
   * `NOCASE` does, which PostgreSQL has no collation of. */
  foldCase(value: SqlInput): SqlExpression;
};
export declare function planRelational(document: SqlSelect | SqlMutation, options?: RelationalOptions & { dialect?: Dialect }): RelationalPlan;
/** PostgreSQL returns asynchronous operations and native bounded cursors. */
export declare function relational(connection: { readonly synchronous: false }): AsyncRelationalEngine;
/** Legacy untyped connections require synchronous SQLite; use a typed PostgreSQL connection for its async surface. */
export declare function relational(connection: unknown): RelationalEngine;

export interface TableColumn {
  readonly name: string; readonly type: SqlType | 'ANY'; readonly nullable?: boolean;
  readonly default?: SqlInput; readonly collation?: SqlCollation;
  readonly identity?: 'rowid' | 'autoincrement'; readonly check?: SqlInput;
  readonly generated?: SqlInput; readonly stored?: boolean;
  readonly references?: ColumnReference;
}
export type ForeignKeyAction = 'cascade' | 'restrict' | 'no action' | 'set null' | 'set default';
export interface ColumnReference {
  readonly table: string; readonly columns: readonly [string];
  readonly onDelete?: ForeignKeyAction; readonly onUpdate?: ForeignKeyAction; readonly deferred?: boolean;
}
export type TableConstraint = { readonly name?: string } & (
  { readonly kind: 'unique'; readonly columns: readonly string[] }
  | { readonly kind: 'check'; readonly expression: SqlInput }
  | { readonly kind: 'foreignKey'; readonly columns: readonly string[]; readonly table: string; readonly references: readonly string[];
      readonly onDelete?: ForeignKeyAction; readonly onUpdate?: ForeignKeyAction; readonly deferred?: boolean });
export interface TableIndex { readonly name: string; readonly terms: readonly Omit<SqlOrder, 'nulls'>[]; readonly unique?: boolean; readonly where?: SqlInput }
export type TriggerRaise = { readonly raise: { readonly action: 'abort' | 'fail' | 'rollback'; readonly message: string } | { readonly action: 'ignore' } };
export interface TableTrigger {
  readonly name: string; readonly timing: 'before' | 'after'; readonly event: 'insert' | 'update' | 'delete';
  readonly of?: readonly string[]; readonly when?: SqlInput; readonly steps: readonly (SqlMutation | TriggerRaise)[];
}
export interface TableDefinition {
  readonly name: string; readonly columns: readonly TableColumn[]; readonly primaryKey?: readonly string[];
  readonly constraints?: readonly TableConstraint[]; readonly indexes?: readonly TableIndex[]; readonly triggers?: readonly TableTrigger[];
  readonly strict?: boolean; readonly withoutRowid?: boolean;
}
export interface TablePlan { readonly table: string; readonly createSql: readonly string[]; readonly expected: unknown }
export declare function defineTable(definition: TableDefinition): TableDefinition;
export declare function planTable(definition: TableDefinition): TablePlan;
export interface TableMigrationOptions {
  readonly id: string; readonly allowRebuild?: boolean; readonly copy?: Readonly<Record<string, SqlInput>>;
  readonly dropColumns?: readonly string[]; readonly dropObjects?: readonly string[];
  /** Plan over this store namespace's objects, under their logical names; the plan records `definition` and `options`. */
  readonly namespace?: string;
}
export interface TableMigrationPlan {
  readonly version: 1; readonly id: string; readonly table: string; readonly checksum: string;
  readonly source: readonly unknown[]; readonly after: readonly unknown[]; readonly rebuild: boolean;
  readonly temporary: string; readonly unchanged: readonly string[]; readonly statements: readonly string[]; readonly finish: readonly string[];
  /** A plan made in a store namespace: the definition and the options (id and namespace aside) a run plans it again from. */
  readonly definition?: TableDefinition; readonly options?: Omit<TableMigrationOptions, 'id' | 'namespace'>;
}
export interface PostgresTableMigrationOptions {
  readonly id: string; readonly table: string; readonly statements: readonly string[];
  readonly dispositions: Readonly<Record<string, 'preserve' | 'replace' | 'drop'>>;
  readonly assertions?: PhysicalMigrationDocument['physical']['assertions'];
  /** Plan over this store namespace's objects, under their logical names; the statements name the logical tables, quoted, and run behind the prefix. */
  readonly namespace?: string;
}
export interface PostgresTableMigrationPlan extends Omit<TableMigrationPlan, 'definition' | 'options'> {
  readonly backend: 'postgres'; readonly physical: PhysicalMigrationDocument['physical'];
  /** A plan made in a store namespace: the target and the options (id and namespace aside) a run plans it again from. */
  readonly definition?: PostgresPhysicalMigrationTarget; readonly options?: Omit<PostgresTableMigrationOptions, 'id' | 'namespace'>;
}
/** Native planning reads a complete catalog; target DDL is never previewed on the primary. */
export declare function planTableMigration(connection: unknown, target: PostgresPhysicalMigrationTarget, options: PostgresTableMigrationOptions): Promise<PostgresTableMigrationPlan>;
export declare function planTableMigration(connection: unknown, definition: TableDefinition, options: TableMigrationOptions): TableMigrationPlan;
export declare function applyTableMigration(connection: unknown, plan: PostgresTableMigrationPlan, options?: { readonly namespace?: string }): Promise<{ changed: number }>;
export declare function applyTableMigration(connection: unknown, plan: TableMigrationPlan, options?: { readonly namespace?: string }): { changed: number };
export declare function withForeignKeysSuspended<T>(connection: unknown, fn: () => T): T;
export type SchemaChange =
  | { readonly op: 'addColumn'; readonly table: string; readonly column: TableColumn }
  | { readonly op: 'dropIndex'; readonly name: string; readonly ifExists?: boolean }
  | { readonly op: 'renameTable'; readonly table: string; readonly to: string }
  | { readonly op: 'dropTable'; readonly table: string; readonly ifExists?: boolean };
export interface SchemaChangePlan {
  readonly version: 1; readonly operation: SchemaChange; readonly sql: string;
  readonly source: readonly unknown[]; readonly settings: readonly number[]; readonly checksum: string;
}
export interface PostgresSchemaChange {
  readonly op: 'native'; readonly table: string; readonly sql: string;
  readonly target: PostgresPhysicalMigrationTarget;
  readonly dispositions: PostgresTableMigrationOptions['dispositions'];
  readonly assertions?: PostgresTableMigrationOptions['assertions'];
}
export interface PostgresSchemaChangePlan extends PostgresTableMigrationPlan {
  readonly operation: PostgresSchemaChange; readonly sql: string;
}
export declare function planSchemaChange(connection: unknown, operation: PostgresSchemaChange): Promise<PostgresSchemaChangePlan>;
/** Main-schema snapshot; does not execute SQL or infer replay/disposition policy. */
export declare function planSchemaChange(connection: unknown, operation: SchemaChange): SchemaChangePlan;
export declare function applySchemaChange(connection: unknown, plan: PostgresSchemaChangePlan): Promise<{ changed: number }>;
/** Refuses stale source/settings under an immediate transaction. */
export declare function applySchemaChange(connection: unknown, plan: SchemaChangePlan): { changed: number };
export { sqliteDialect } from './index.js';
