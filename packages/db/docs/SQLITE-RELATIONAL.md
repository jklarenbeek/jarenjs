# Native SQLite programs on an existing connection

`@jarenjs/db/relational` provides structural SQL authoring, physical table DDL,
and guarded migrations. `relational(connection)` requires an available
synchronous SQLite connection from `@jarenjs/db/node` or `@jarenjs/db/bun`.
The shared `relational` expression/execution entry also supports asynchronous
PostgreSQL connections with a native vocabulary and bounded cursors; its scalar
adoption contract is described in [MODEL-FORMAT](MODEL-FORMAT.md#postgresql-column-adoption).
The schema creation and migration procedures below describe SQLite.
The same migration entry points also accept explicitly reviewed PostgreSQL SQL
and complete native catalog targets; see
[native preservation](MIGRATION-FORMAT.md#postgresql-native-preservation) for
their asynchronous ownership, schema policy and receipt composition.
It opens no store and uses the supplied connection and transaction; a store
carries the same engine as `store.relational` (see [Through a store](#through-a-store)). Expressions
are closed `$sql` nodes built by `sql`; strings are bound values, never SQL
fragments. Identifiers are quoted as single names. `planRelational` returns
`{ sql, params, access }` for review without reading the database.

## Choose the expression semantics

| Surface | Null, text and numeric semantics | Execution |
|---|---|---|
| LINQ / JSON query over mapped entities | Jaren equality, codepoint text comparison, declared codecs; present null remains null | Qualified native plan; `strict: true` refuses any required residual, including unsupported external bindings |
| `sql` expressions and `relational` | SQLite three-valued logic, native affinities, explicit BINARY/NOCASE/RTRIM, native aggregates | One native statement; no decoded-row fallback |

For example, Jaren equality regards two present nulls as equal, while SQLite
`=` yields SQL NULL and `IS` supplies a null-safe comparison. Jaren sum over an
empty sequence is zero and a present null is a type error. SQLite `sum` skips
null and returns null without inputs; `total` returns floating zero. SQLite
floating accumulation and ASCII NOCASE are deliberate choices on this surface.
No mapping must omit a null member to use native SQL.

```js
import { relational, sql } from '@jarenjs/db/relational';
const r = relational(connection);
const c = sql.column;
const query = {
  from: { table: 'staging', as: 's' },
  columns: {
    id: c('id', 's'), raw: c('body', 's'),
    price: sql.json(c('body', 's'), '$.price', 'number'),
  },
  where: sql.binary('IS', c('supplier', 's'), sql.param('supplier')),
  orderBy: [{ by: sql.collate(c('sku', 's'), 'NOCASE'), nulls: 'first' }],
};
for (const row of r.iterate(query, { externals: { supplier: null } })) {
  consume(row); // original raw text and native byte values are preserved
}
```

`all`, `get`, `iterate` and `execute` settle synchronously. `iterate` uses the
shared cursor lifecycle, releases its statement on early return or failure,
and reports `streaming`/`barrier` from the driver. `all` intentionally collects
the result. SQLite may itself sort or build temporary query structures.

Selections support table and subquery sources, inner/left/cross joins, correlated
`sql.scalar`/`sql.exists`, CASE, IN/NOT IN, DISTINCT, grouped and distinct
aggregates, HAVING, UNION/UNION ALL and ordered windows. The declaration file
lists the closed operators and functions, including trim/coalesce, LIKE, substring
position (`instr`), JSON extraction/type inspection, casts and SQLite date functions.
Neither arbitrary function names nor a raw-expression escape hatch is accepted.

`sql.call('json_type', [document, path])` distinguishes a missing path (SQL NULL)
from JSON null (text `'null'`) and reports SQLite's native scalar/container type
names. Omitting the path inspects the whole document. SQL-null input stays null;
malformed JSON raises SQLite's error. It composes with CASE and synchronous
cursors without decoding or rewriting the original column. See
[SQLite JSON type inspection](https://www.sqlite.org/json1.html#the_json_type_function).

`sql.json(document, path, as)` reads a member the same way on SQLite and on
PostgreSQL, where `json_extract` and `json_type` are SQLite's own. `path` is
`'$.a."b c"[0]'` text or a list of steps (`['a', 'b c', 0]`). `as` is one of:

- `'text'`: a string.
- `'number'`: a double.
- `'integer'`: a whole number, however the JSON writes it (`12`, `12.0`,
  `1e2`), as an integer. A fraction, or a whole number past ±(2^53 − 1),
  reads as NULL, and so does a string that holds digits (`"12"`) unless the
  read takes `{ text: true }` (below).
- `'boolean'`: 1 or 0, so a JSON `false` reads as 0 and any other member as
  NULL, where `json_extract` answered 0 for a JSON `0` too. A test that took
  0 for "not true" reads `sql.call('coalesce', [read, 0])`.
- `'json'` (the default): the member as JSON text. Parse it before you
  compare it, because each engine spaces it its own way.
- `'type'`: one of `'string'`, `'number'`, `'boolean'`, `'null'`, `'object'`
  or `'array'`. These are JSON's names, not `json_type`'s (`'text'`,
  `'integer'`, `'real'`, `'true'`, `'false'`): a literal compared with the
  type changes with the move.

An absent member reads as NULL, and so does a member of another type than `as`.
An index step reads an array's element and a name step an object's member, on
PostgreSQL too, where `#>` spells the two alike. A member name that holds a
double quote has no spelling in SQLite's path and is refused there (`JD0038`).
On PostgreSQL the document column may be `jsonb`, `json` or `text`.

A provider may send a number as a string (`"5"`, `"22.0000"`).
`sql.json(document, path, 'number', { text: true })`, or `'integer'` with the
same option, reads such a string too, alike on both engines, and no string
ever raises or ends the statement:

- A JSON number reads as it does without the option.
- A string reads only when its whole text is a JSON number by RFC 8259:
  `-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?`. No space around it, no
  `+`, no leading zero, no comma, no `.5` or `1.`, no `0x10`, `NaN` or
  `Infinity`. Any other string is NULL.
- `'number'` reads the string's nearest double, but only where that double's
  magnitude is at least 1e-307 and below 1e308. A string past that range
  (`"1e400"`, `"1e-400"`, and `"9.99999999999999999999e307"`, whose nearest
  double is 1e308) is NULL. The bound sits inside a double's normal range,
  so PostgreSQL's conversion, which raises past a double's range, never
  meets such a string. Zero digits read 0 whatever the exponent (`"-0"`,
  `"0e400"`), never a negative zero. A string of more than 19 significant
  digits can read a double one unit in the last place apart on the two
  engines, as a JSON number of that many digits does: SQLite rounds what
  lies past its first 19 digits.
- `'integer'` reads a whole number within ±(2^53 − 1). Whole means whole by
  the digits, decided from the text on both engines: `"22.0000"`, `"1e2"`
  and `"50e-1"` are whole; `"1.5"` and `"1.0000000000000000001"` are not,
  though a double rounds the last to 1. `"9007199254740992"` is past the
  bound and reads NULL.
- `text` applies to `'number'` and `'integer'` only. With any other `as`,
  `text: false` included, or as anything but a boolean, the read is refused
  (`JD0038`). `text: false` is the read without the option, the same SQL.

The document may be a bound value (`sql.value('{"n": 12}')`) as well as a
column. A read names its document more than once — for its type and for
its value — and on SQLite each of those names the one parameter
(`?N`), so every `as` reads a bound document as it reads a column.

The store renders the test itself: a regular expression on PostgreSQL, and
SQLite's JSON parser with a check of the first and last character on SQLite.
A document has no regex operator to write such a test with.

`sql.binary(op, left, right)` takes two operands. `AND` and `OR`, being
associative, take any number: `sql.binary('AND', a, b, c)` is
`((a AND b) AND c)`, nested from the left as SQL reads `a AND b AND c`. Each
operand past the second nests one level deeper, so the 64-level nesting limit
bounds the count (64 comparisons in a top-level `where`; `sql.in` takes a
longer list of values). Every other operator refuses a third operand with
`JD0038` when the expression is built.

Three expressions match text. They differ in what `%` and `_` mean and in
how case is compared:

| Expression | `%` and `_` in the needle | Case |
|---|---|---|
| `sql.contains(value, text)` | characters like any other | compared exactly, on both engines |
| `sql.contains(value, text, { caseInsensitive: true })` | characters like any other | ASCII letters fold, every other character compared exactly, on both engines |
| `sql.like(value, pattern, { escape: '!' })` | wildcards, characters after the escape | SQLite folds ASCII letters; PostgreSQL folds none |

`sql.contains` is the dialect's own substring test, the one a query's
substring predicate uses: `instr(value, text) > 0` on SQLite and
`strpos(value, text::text) > 0` on PostgreSQL. One document therefore answers the
same on both engines. An empty needle matches every non-null value.
`caseInsensitive` lowers both sides where `lower` folds ASCII letters only:
SQLite's `lower` always does, and on PostgreSQL both sides take
`COLLATE "C"`, whatever collation the column or the database declares.

`sql.foldCase(value)` is that fold on its own: ASCII letters lowered, every
other character kept, on both engines. PostgreSQL has no `NOCASE`
collation, so compare, order or group folded values instead:

- `sql.binary('=', sql.foldCase(c('sku')), sql.foldCase(sql.param('sku')))`
  is what `sku = ? COLLATE NOCASE` does on SQLite.
- `orderBy: [{ by: sql.foldCase(c('sku')) }]` orders as `NOCASE` does.

A folded value orders by code point on both engines, and so does `NOCASE`.

`sql.like` writes `LIKE … ESCAPE` (`NOT LIKE` with `negate: true`). The escape
is one character other than NUL, and it makes `%`, `_` and itself literal. A
pattern that ends in its escape matches nothing on SQLite and is the server's
error on PostgreSQL. To get the position itself, call `instr` on SQLite or
`strpos` on PostgreSQL: each dialect names the function as its engine does.
The builders' option bags are closed: `sql.like` reads `escape` and
`negate`, `sql.contains` `caseInsensitive`, and `sql.call` `distinct`, and
any other member is refused `JD0038` by name — so an option named like the
call's own `name` or `args` cannot replace it.

## Exact writes and bytes

```js
const result = r.execute({
  op: 'update', table: 'claims',
  set: { revision: sql.binary('+', c('revision'), 1), status: 'done' },
  where: sql.binary('AND',
    sql.binary('=', c('revision'), sql.param('expected')),
    sql.binary('=', c('owner'), sql.param('owner'))),
}, { externals: { expected: 3, owner: 'worker-1' } });
// result.affected is SQLite's direct statement count, excluding trigger writes.
```

`lastInsertRowid` is present only after an insert that inserted a row of a
rowid table. SQLite's last rowid belongs to the connection, so after an insert
that inserted nothing (`ignore`, a `nothing` conflict), after an upsert (which
may have updated instead — `returning` names its row) or after an insert into a
`WITHOUT ROWID` table it would be another row's, and the result omits it. A
driver failure is classified like every store failure — `JD2005` with its
`class` (`constraint` for a key or CHECK conflict), the driver's error as
`cause` and its text in the message — and a synchronous engine used while
another caller's transaction owns the connection refuses `JD0012`; a disposed
one refuses `JD2063`.

UPDATE emits exactly the supplied assignments. `reporting: 'matched'` is the
native surface's default and executes identical assignments, so UPDATE OF and
immutability triggers run. `reporting: 'changed'` adds a BINARY, null-safe
comparison to suppress unchanged rows. UPDATE and DELETE require an explicit
`where`; literal `1` authorizes every row. Predicates and arithmetic belong to
one statement. The existing entity updater retains changed-row behavior;
`entity.mutate` adds explicit matched reporting and expression assignments.

INSERT accepts `values` or a `source` selection with ordered target `columns`.
A source may read another table or an intermediate legacy shape. On SQLite a
source is wrapped (`SELECT * FROM (…) WHERE 1`), which SQLite needs before
`ON CONFLICT`; on PostgreSQL it stands bare, so each of its columns — a bound
parameter or a number included — takes the type of the column it is assigned
to, as `VALUES` does. `ignore: true`
uses INSERT OR IGNORE. `conflict` accepts ordered column/expression targets, an
optional partial-index `where`, and `action: 'nothing'` or `'update'` with an
exact `set` and optional `updateWhere`. Use `sql.column(name, 'excluded')` for
incoming values. A bare column there is the target's own, as SQLite reads it;
on PostgreSQL, where `excluded`'s column of that name is in scope too, the
statement qualifies it by the target's name (a subquery there reads its own
tables). Conflict-target expressions contain literal schema values so
SQLite can match its index. No read-then-write emulation occurs.

A number value is bound as a parameter. PostgreSQL types a parameter by what
it meets (`"runs" + 1` adds to the column's type), and reads one it cannot type
as text; where nothing beside a number types it — a projected column, a
`CASE` whose every result is a number or NULL, arithmetic over two numbers, a
`coalesce` or `nullif` whose every argument is a number, NULL or a parameter —
the statement casts it on PostgreSQL to `bigint` (an integer the column holds as
one) or `numeric`, so `sum(CASE WHEN … THEN 1 ELSE 0 END)` and a number
projected answer as numbers on both engines. A `CASE` that mixes a number with
a text result is text on PostgreSQL, whose `CASE` has one type, where SQLite
answers each row's own.

`Uint8Array` and Node `Buffer` values bind as bytes; returned binary values stay
bytes. Subarray offsets and zero bytes survive without hex strings or JSON
arrays. Combine metadata, image, conflict and history writes inside the existing
synchronous transaction; failure rolls back all of them. Optional `returning`
collects rows using SQLite RETURNING timing, before subsequent AFTER-trigger
changes. Unlike bounded entity mutation documents, this explicit native surface
has no automatic result row/byte limit; use a bounded selection or streaming read
when handling large results.

## Through a store

`store.relational` is this engine admitted by the store
([MODEL-FORMAT §5.3](MODEL-FORMAT.md#53-relational-statements-through-the-store)):
root reads take the store gate, prepared read-only so a pool reader can serve
them; a root cursor is admitted per pull, so other calls run between pulls —
on an in-thread driver only those already waiting, since its pulls settle in
microtasks, unless `yieldEvery` gives timers and I/O a turn; a
root write runs in a top-level `immediate` transaction of its own. The same
engine on a transaction view, `tx.relational`, runs as that exact scope, and
its writes are savepoints of the transaction. `store.sync.relational` and
`tx.sync.relational` answer values on a synchronous driver. The engine works on
every store host — the in-thread drivers, `node-worker` and `node-pool`, where
the bare `relational(connection)` requires a synchronous SQLite connection —
and on PostgreSQL.

```js
const r = store.relational;
await r.execute({ op: 'insert', table: 'staging', values: { sku: 'a-1', body } });
for await (const row of r.iterate({ from: 'staging', columns: { sku: sql.column('sku') } })) consume(row);
await store.transaction(async (tx) => {
  await tx.relational.execute({ op: 'delete', table: 'staging', where: 1 });
  await tx.entity('Item').create(item);        // one transaction, one commit
});
```

Its writes follow the rules trusted SQL follows: pending tracked changes
refuse, a store-only invariant refuses a write to its own entity's table,
journal capture refuses and session capture records the write on a store
table. The store owns the engine's lifetime, so there is no `dispose`.

## Physical schema ownership

```js
import { defineTable, planTable, planTableMigration, applyTableMigration } from '@jarenjs/db/relational';
const history = defineTable({
  name: 'history', primaryKey: ['id'],
  columns: [
    { name: 'id', type: 'INTEGER', identity: 'autoincrement', nullable: false },
    { name: 'body', type: 'TEXT', nullable: false },
    { name: 'revision', type: 'INTEGER', default: 1, nullable: false },
  ],
  indexes: [{ name: 'history_revision', terms: [{ by: c('revision'), direction: 'desc' }] }],
  triggers: [{ name: 'history_immutable', timing: 'before', event: 'update',
    steps: [{ raise: { action: 'abort', message: 'immutable history' } }] }],
});
const ddl = planTable(history).createSql;
const migration = planTableMigration(connection, history, { id: 'history-v2', allowRebuild: true });
// Inspect migration.statements and migration.finish before applying the plan.
applyTableMigration(connection, migration);
```

Columns retain declaration order and exact INTEGER/REAL/TEXT/BLOB/NUMERIC/ANY
types. Definitions support ordered primary keys, rowid or AUTOINCREMENT identity,
nullability, database defaults, generated columns, STRICT/WITHOUT ROWID, named
UNIQUE/CHECK/foreign-key constraints and delete/update actions. A column can also
declare `references: { table, columns: [name], onDelete, onUpdate, deferred }`.
Index terms
support expressions, direction and collation, with an optional partial predicate.
Triggers support BEFORE/AFTER, INSERT/UPDATE/DELETE, UPDATE OF, OLD/NEW conditions,
mutation steps and RAISE. Schema expressions use the same structural emitter,
with quoted inline literals because SQLite disallows schema parameters.

Entity `.physical(...)` metadata can also supply column `type`, `defaultValue`,
`collation`, `identity`, `check`, `generatedExpression` and `stored`, plus table
`constraints`, `indexes`, `triggers`, `strict` and `withoutRowid`.
`planEntity(...).createSql` now emits explicit table DDL for complete writable
declarations; views and incomplete generated/default definitions remain adoption
metadata. `openStore` still verifies physical tables without creating them.
Identical physical models produce an empty `planModelMigration`. Changed
physical declarations remain a specific `JD0021` policy refusal; use the
live-schema `planTableMigration` API and review the resulting structural plan.
The model diff does not infer application-owned DDL or business backfills.

## Guarded upgrades

Planning inspects the existing schema without modifying it. A differing existing
table requires `allowRebuild: true` when using `planTableMigration`; use the narrow
schema operations below to append a column without rebuilding. A table whose
every object stays as it is and which only gains indexes or triggers is no
rebuild: the plan creates those objects alone (`rebuild: false`, no `finish`), so
a filled table is not copied and an added trigger fires on none of its rows. In a
store namespace, a pending plan an earlier release made of such an addition, a
rebuild, still runs as it was planned. Every removed
column needs `dropColumns`; removing an existing explicit
index/trigger requires `dropObjects`. Unmentioned indexes and triggers survive.
An optional `copy` maps writable non-key target columns to structural expressions;
new columns otherwise use their defaults. The plan retains the source schema and
an exact canonical checksum. Applying an edited plan or a stale source refuses.
A target already matching the reviewed plan is a no-op on repeat.

Execution creates a replacement, copies natively, verifies row counts and
unchanged values/storage classes, drops/renames atomically, restores indexes and
triggers, and checks foreign keys and the target schema. Primary-key columns,
unshadowed hidden rowids, raw text, bytes and AUTOINCREMENT high-water marks are
preserved. A key change, rowid-ownership change or ambiguous rowid alias refuses.
This includes converting an `INTEGER PRIMARY KEY DESC` with an independent
hidden rowid into an ordinary INTEGER primary key that owns the rowid.
No migration history table or model adoption is needed.

Rebuilds require SQLite's foreign-key transition outside a transaction. For a
nested upgrade use `withForeignKeysSuspended(connection, () => { ... })` as the
outer scope, then nested `connection.transaction`/migration calls share savepoints.
The helper owns an IMMEDIATE transaction, checks references, and restores
`foreign_keys` and `legacy_alter_table` after success or failure. Its callback must
settle synchronously. A rebuild inside an already open FK-enabled transaction
refuses before DDL. Node/Bun regressions cover populated history and references,
failed copies, repeat reopening, nested rollback, and process death after DROP
with WAL recovery. These tests do not establish power-loss durability.

### Composing a guarded plan with migration history

Pass the complete saved table artifact as `{ kind: 'table', plan }` in
`planPhysicalMigration` or `.step({ kind: 'table', plan })` in the migration
pen. It retains `version`, `id`, `table`, `source`, `after`, `rebuild`,
`temporary`, `unchanged`, `statements`, `finish` and `checksum`; incomplete
plans refuse. Do not flatten its SQL arrays into separate DDL steps: the
guarded executor also preserves storage classes and allocated identities.

`migrate` supplies the existing history/receipt transaction around that
executor. It admits the writer with IMMEDIATE semantics before source reads,
uses savepoints for nested work and restores FK/legacy settings exactly.
`{ connection }` borrows the same driver handle; `{ driver, path? }` owns its
resource and switches foreign-key enforcement on when it opens. Both compose
with optional historical transforms/assertions, `host` steps, and a
complete `physicalTarget` copied from a disposable target fixture. A plan
scoped to the tables it owns (`scope: { tables }`) applies to every
installation whatever unrelated tables it keeps
([adopting history](MIGRATION-FORMAT.md#adopting-history-on-an-existing-populated-schema)). With
`shadowFixture`, replay uses the same migration and history executor.
The [runnable example](MIGRATION-FORMAT.md#runnable-physical-lifecycle) proves
this composition and a checked second run.

Complete physical targets retain physical column and constraint order,
quoted text, index predicates/collations and trigger programs. Only token
whitespace/comments and CREATE-prefix `IF NOT EXISTS` are formatting;
quote styles and case are not inferred equivalent. The separate exact
source snapshot/checksum remains the stale-plan guard.

## Additive and object operations

`planSchemaChange(connection, operation)` returns a reviewable
`{ version, operation, sql, source, settings, checksum }`. It reads the main schema
and relevant connection settings without executing DDL. `applySchemaChange`
checks that source and settings again under an IMMEDIATE transaction before
executing the single statement. It returns `{ changed }`, the number of schema
operations that changed the catalog, rather than the number of affected rows.
Both methods require the same available synchronous SQLite ownership as rebuilds.

```js
import { planSchemaChange, applySchemaChange, sql } from '@jarenjs/db/relational';
const addition = planSchemaChange(connection, {
  op: 'addColumn', table: 'entries', column: {
    name: 'revision', type: 'INTEGER', nullable: false, default: 1,
    check: sql.binary('>=', sql.column('revision'), 1),
  },
});
// Review addition.sql and addition.source before execution.
applySchemaChange(connection, addition);
applySchemaChange(connection, planSchemaChange(connection, {
  op: 'dropIndex', name: 'obsolete_index', ifExists: true,
}));
```

The closed operations are `addColumn` (`table`, `column`), `dropIndex` (`name`,
optional `ifExists`), `renameTable` (`table`, `to`) and `dropTable` (`table`,
optional `ifExists`). Identifiers address **main** explicitly; a temporary table
with the same spelling cannot redirect an operation. A dot inside a name is a
literal character. Attached database operations are not part of this surface.
The column definition and expression renderer are shared with `planTable`.

ADD COLUMN appends a declaration and preserves existing rowids, values, storage
classes, column order, indexes and triggers. It does not derive a complete table
definition, normalize unknown constraints or copy the table. Literal defaults
are supported; identity columns, STORED generated columns and expression defaults
refuse. Ordinary NOT NULL additions require a non-null default. REFERENCES
additions require a NULL default (or no default), and a single referenced column.
SQLite checks existing rows for a new CHECK or generated NOT NULL constraint;
those checks can scan the table even though the operation does not copy it.
See [SQLite ADD COLUMN restrictions](https://www.sqlite.org/lang_altertable.html#alter_table_add_column).

Drop operations fail on absence unless `ifExists: true` is supplied. A missing
object then returns `changed: 0`. DROP INDEX affects the named index, not its
table or triggers. DROP TABLE removes the table and its owned indexes/triggers;
SQLite's active foreign-key actions still apply. RENAME follows SQLite's current
dependency rewriting behavior and the reviewed `legacy_alter_table` setting.
See [DROP TABLE](https://www.sqlite.org/lang_droptable.html) and
[RENAME TABLE](https://www.sqlite.org/lang_altertable.html#alter_table_rename).

These are **single-source plans**, not durable migration receipts. Replan after
any schema change. Reapplying a successful ADD/RENAME plan refuses as stale;
it does not infer completion from a same-named object. An ordered migration must
check its trusted schema/version receipt before planning the next operation and
record completion in the same transaction. Unknown members or unsupported column
declarations refuse with `JD0005`; modified/stale plans refuse with `JD0021`.
Native object, data-constraint and dependency errors are left to SQLite. A
checksum detects accidental plan edits; it does not authorize untrusted plans.

## Explicit identity-changing upgrades

The ordinary rebuild planner continues to refuse key reassignment or row loss.
A reviewed upgrade can use the primitive operations under
`withForeignKeysSuspended`, with its own explicit data policy:

1. Check the durable migration receipt or the exact supported legacy schema.
2. Create a distinct replacement table with `planTable`.
3. Use relational insert-select with a scoped correlated selection, deterministic
   identity choice and explicit exclusion predicate. Assert selected, inserted
   and excluded counts, and any business-specific preservation requirements.
4. Plan/apply `dropTable` for the original and then `renameTable` for the
   replacement. Create the required indexes/triggers and validate dependents.
5. Record completion inside the same transaction so another opening does no work.

Create the replacement before dropping the original; renaming the original first
can redirect dependent references. Plan each primitive inside the FK scope, after
the preceding schema operation. The helper checks references before commit and
restores connection settings. The caller must review incoming key references,
views, triggers, immutable neighbors and each row disposition. Conflicts fail and
roll back; there is no inferred permission to discard rows. The installed native
[qualification fixture](../../../test/db/fixtures/schema-upgrade.mjs) demonstrates
scoped minimum-ID selection, explicit exclusions, rollback, repeated reopening
and recovery after actual process death at DROP.

## Read-only inspection and disk snapshots

`readSchema` from `@jarenjs/db/model` inventories tables without adopting them,
but excludes engine bookkeeping. For a scanner that must include framework tables,
select table names directly from `sqlite_schema` with `relational`, or use the
public `connection.dialect.introspect.tables()` statement. A native selection can use `sql.call('typeof', [sql.column(name)])` and
`sql.column('rowid')` to inspect actual text storage in otherwise unknown shapes.
Declared affinity does not determine a value's storage class. WITHOUT ROWID tables
and shadowed rowid aliases require an explicit different identity selection.

A table's physical columns can be read for any table, mapped or not, a table
without a key included: read SQLite's `pragma_table_info` as a table. Its
hidden `arg` column names the table to list. The statement runs wherever the
engine does: at a store's root under its gate and inside a transaction view,
on the store's own connection.

```js
const c = sql.column;
const columns = (table) => ({
  from: 'pragma_table_info',
  columns: { name: c('name'), type: c('type'), notnull: c('notnull'), pk: c('pk') },
  where: sql.binary('=', c('arg'), table),
  orderBy: [{ by: c('cid') }],
});
await store.relational.all(columns('legacy'));
// [{ name: 'a', type: 'TEXT', notnull: 0, pk: 0 }, { name: 'b', type: 'INTEGER', notnull: 1, pk: 0 }]
```

`pk` is the column's position in the primary key, and `0` outside it. A table
that does not exist answers no rows. The call spellings
(`from: { table, args }`, `sql.call('pragma_table_info', …)`) are refused with
`JD0038`. On PostgreSQL the same read joins the catalog:

```js
const columns = (schema, table) => ({
  from: { table: 'pg_attribute', as: 'a' },
  joins: [
    { source: { table: 'pg_class', as: 't' }, on: sql.binary('=', c('attrelid', 'a'), c('oid', 't')) },
    { source: { table: 'pg_namespace', as: 's' }, on: sql.binary('=', c('relnamespace', 't'), c('oid', 's')) },
  ],
  columns: { name: sql.cast(c('attname', 'a'), 'TEXT'), notnull: c('attnotnull', 'a'), position: c('attnum', 'a') },
  where: sql.binary('AND',
    sql.binary('=', sql.cast(c('nspname', 's'), 'TEXT'), schema),
    sql.binary('=', sql.cast(c('relname', 't'), 'TEXT'), table),
    sql.binary('>', c('attnum', 'a'), 0), sql.not(c('attisdropped', 'a'))),
  orderBy: [{ by: c('attnum', 'a') }],
});
```

`attnum > 0` leaves out the system columns, and `attisdropped` leaves out a
dropped column. A dropped column keeps its number, so `position` is the
column's own number, not a count. PostgreSQL keeps a key's columns in an array
(`pg_index.indkey`), and the grammar has no operator for arrays, so this read
gives no key positions on PostgreSQL.

Both host driver entries export `snapshotDatabase(connection, newPath)`. It
reserves a new destination, refuses any existing file (even empty), copies
through the connection's own online backup, syncs the output and removes a
failed copy — or one that left the reservation without a database (`JD2078`)
— with every side file it left. A name SQLite reads as something else is a
`TypeError` before the call waits for the connection: a path that begins
`file:` (a URI, which can name another file; write `./file:…` for such a
relative path), `:memory:`, and one holding a NUL byte. A target that collides
with the database being copied — its file or one of its side files, by any
spelling or link, or a path one of whose own side files would be one of those
(SQLite deletes a journal it finds beside an empty file) — is refused `JD2078`
before anything is written. A relative target is relative to the working
directory when the call is made. It takes no progress or cancellation options
and allocates no database-sized JavaScript image; SQLite page caches and its
temporary storage govern native working memory. The copy is written in place:
a process killed mid-copy leaves the target as a valid but empty database
beside a hot `-journal` (the next open rolls it back), and a retry refuses it
(`EEXIST`) until both are removed.

Inside an open transaction it refuses with `JD0038` before touching the file
system: called from a transaction callback before its first `await`, or after
a `BEGIN` issued on the connection. The check runs once the call owns the
connection, so a call that waits for another caller's transaction copies once
that transaction ends. A call from an awaited part of a transaction callback
waits the same way, for its own transaction, and fails `JD0012` once the queue
timeout passes: take the snapshot after the transaction. A transaction scope
passed as the connection has no backup primitive and fails with SQLite's own
`VACUUM` error. A statement in progress on the connection (an open iterator)
neither stops a snapshot nor is stopped by one. On Node a write issued through
the connection while the copy runs (an ungated statement) is refused —
`attempt to write a readonly database` — rather than joining the copy's read
transaction, where it would hold every step busy and never commit; on Bun the
copy reads on a connection of its own in a worker, so such a write meets the
copy's read transaction as another connection's would: under WAL it commits
outside the copy, under a rollback journal it fails `database is locked` once
its busy timeout passes.

A connection the Node or Bun driver opened copies inside one read transaction
(on Node the connection's own, on Bun a dedicated read-only `node:sqlite`
connection's), so the copy is the committed database as it stood when the copy
began, committed WAL data included: another connection's commits cannot
restart it (under WAL they proceed; under a rollback journal they wait for the
copy, up to their busy timeout), and a source another connection has locked
fails busy (`database is locked`). Every page is copied in place, so unaliased rowids, explicit keys,
retained histories and bytes are the source's and free pages are kept, though
under a rollback journal the Node copy may carry the connection's own image of
a free page, whose unused bytes then differ from the file's. Of page 1's
header, the change counter and version-valid-for number may differ, SQLite's
backup gives every new copy the schema cookie 1 — its `PRAGMA schema_version`
is not the source's, so a schema-change plan reviewed against one refuses
`JD0021` on the other — and a copy of a WAL database is made a rollback-journal
file (header bytes 18–19), so it opens read-only anywhere, read-only media
included, without creating `-wal` or `-shm` beside it. On Bun the page copy runs
in a worker, so the calling thread stays free until it ends. A connection without the backup primitive (one a
caller adapted itself) — and on Bun a database without a file, a runtime
without `node:sqlite` or a `bun:sqlite` on another SQLite library — copies with
one [`VACUUM INTO`](https://www.sqlite.org/lang_vacuum.html) statement instead:
compacted, its free pages dropped, not page for page.

## Lightweight engines

Use `@jarenjs/db/query`, `/model` and `/entity` for existing-connection consumers;
`/relational` needs neither entity normalization nor a query plan cache.
`compileEntityModel(model)` returns `{ entities, mapping }` from one normalization,
avoiding the duplicated work of separate `normalizeEntities` and `explainMapping`
calls. No global strong model cache is introduced. Keep connection/query caches
bounded and reuse compiled metadata. Smaller import graphs alone do not prove
the complete application meets its RSS budget; measure application memory with
representative workloads.

Entity mutation engines retain prepared statements by their complete emitted SQL
in the bounded core LRU cache. Bound values, output projections and row/byte limits
belong to each execution; changing a payload does not retain another document and
another copy of the same statement. Distinct SQL stays isolated. This reduces
retained payload memory, at the cost of rebinding/compiling an identical mutation
document on each call. The synthetic retention probe at
`test/db/fixtures/mutation-memory.mjs` reports both varying-payload and identical
mutation timings, heap and RSS on Node (`--expose-gc`) and Bun. Such samples do not
replace a complete application's resource gate. Metadata remains caller-owned;
keep one compiled mapping per used model, one query state per connection, and
release facade/cache references on close. Driver cursors remain ephemeral.
