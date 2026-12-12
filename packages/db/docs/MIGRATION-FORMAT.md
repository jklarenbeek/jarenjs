# The Jaren migration format (`jaren-migration`)

This document is normative. The key words MUST, MUST NOT, SHOULD and
MAY are to be interpreted as described in RFC 2119.

Canonical schema: [`schemas/jaren-migration.schema.json`](../schemas/jaren-migration.schema.json)
(draft 2020-12), with the mechanically derived draft-07 twin beside it.

## 1. Scope

A store evolves without hand-written SQL: two model documents diff into
a **migration document** whose ordered steps are rendered DDL, JSLT
data transforms and query assertions. The migration replays on a
shadow database before the real store is touched; a history table
records what ran, in what order, with compatible fingerprints and exact side receipts; rolling forward is
deterministic and inspectable, and the generated SQL is always shown
before it is executed.

This is the phase-A payoff for storing documents rather than rows: a
shape change is a **transformation of values**, not a table rebuild.

## 2. The migration document

```json
{
  "$migration": "0.2",
  "id": "0002-normalize-name",
  "from": "sifn5m",
  "to": "sifn5m",
  "identity": {
    "version": 1,
    "from": "{\"$model\":\"0.1\",\"collections\":{\"users\":{\"key\":\"/id\",\"schema\":{\"properties\":{\"id\":{\"type\":\"string\"},\"name\":{\"type\":\"string\"}},\"type\":\"object\"}}}}",
    "to": "{\"$model\":\"0.1\",\"collections\":{\"users\":{\"key\":\"/id\",\"schema\":{\"properties\":{\"id\":{\"type\":\"string\"},\"name\":{\"type\":\"string\"}},\"type\":\"object\"}}}}"
  },
  "steps": [
    {
      "kind": "jslt",
      "collection": "users",
      "stylesheet": [
        {
          "match": "$",
          "body": {
            "id": "$.id",
            "name": {
              "$upper": "$.name"
            }
          }
        }
      ]
    },
    {
      "kind": "query",
      "collection": "users",
      "assert": {
        "$for": {
          "it": "$[*]"
        },
        "$where": {
          "$empty": "$it.name"
        },
        "$return": "$it.id"
      }
    }
  ]
}
```

New documents use `$migration: "0.2"`; historical `0.1` documents remain
structurally readable, with the database admission limits in §5. The example
rewrites names without changing the model, so both endpoints are equal.

- `identity` is required on 0.2: `{ version: 1, from, to }`, whose two
  strings are the complete canonical JSON of the endpoint models after
  `withoutModelRenameHints` removes only an own `x-rename` on each
  collection/entity declaration. Root annotations, nested schema annotations
  and literal or named members stay part of the exact identity, including
  own `__proto__` members. Canonicalization belongs to `@jarenjs/json`;
  normalization is shared by DB and LINQ in `@jarenjs/core/model`.
- `from`/`to` retain `hashContent` of those canonical strings, in base 36,
  for compatibility and display. They MUST agree with `identity`, but a
  fingerprint match is not exact authority. A wrong baseline, adjacent
  endpoint or supplied final model refuses `JD0020`, including a no-op run.
- A first run (no history yet) that verifies its end against a `model`
  starts where a store on its baseline left the database: every table the
  baseline model owns exists. A file no store on that model opened refuses
  `JD0020` before any link is recorded. So a
  fresh database begins with a store opened on today's model, then a chain
  whose first document is the zero-step one from that model to itself.
- A 0.1 artifact has no `identity`. Keep its applied bytes unchanged;
  adding an identity or changing its version is not an upgrade procedure.
- `kind: "ddl"` executes one rendered statement. The planner produces
  these through the dialect; they are ordinary text in the document so
  a reviewer reads exactly what will run.
- `kind: "jslt"` rewrites every document of a collection through a
  compiled JSLT stylesheet, in batches, inside the migration's
  transaction, each with the values of the collection's stored derived
  columns (§2.1). The empty stylesheet (`[]`) is the identity transform.
  Over an ENTITY table the stylesheet sees the whole row — the mapped
  columns merged into the document under `step.model`, when supplied,
  or the target model otherwise. A hybrid row is split back into columns
  and document by that mapping. A column-only physical entity is read
  and written through its declared codecs, without a `doc` column, on
  SQLite and PostgreSQL alike, in pages by its key (text by code point),
  as a link's final check reads each such row against the target schema.
  Key members omitted by the stylesheet are retained; a changed key is
  `JD0023`. Physical transforms assign only changed writable columns,
  preserve omitted database-default/generated values, and refuse changed
  generated fields, read-only views and unknown output fields. A step carrying `"draft": true` is a planner placeholder
  and MUST refuse to run (`JD0021`) until the author fills it in.
- `kind: "query"` is an assertion: the query runs over the
  collection's documents and MUST answer an empty sequence (`expect:
  "empty"`, the default) or an EBV-true value (`expect: "ebv"`) for
  the migration to proceed. This is how a migration states its own
  precondition — "no user has a null email before the NOT NULL
  index" — and it is checked on the shadow first. Over an entity table
  the assertion reads the same merged rows a `jslt` step sees.
- `kind: "derive"` recomputes named STORED derived index columns from
  the documents already in a collection — the backfill described in
  §2.1. It is idempotent: a derived value is a pure function of the
  document, so a replay writes what the first run wrote.
- `kind: "sql"` executes one rendered DATA statement — a fold of a
  column into the document, a backfill, an `INSERT … SELECT` — §9.4; a
  dry run always prints it with its note.
- `kind: "rebuild"` is the restructure of §10 — an entity's, or on SQLite
  a collection's whose interval declaration changes or whose container keys
  change (below) — self-contained: the `CREATE` of the new shape, the copy
  and the index DDL.
- `kind: "table"` carries `{ plan }`, the COMPLETE saved artifact from
  `planTableMigration`. It delegates to the guarded table executor,
  retaining source/checksum, row/storage, identity and object checks.
  `statements` and `finish` are review output; flattening them into DDL
  steps loses those guards and is not an equivalent migration.
- `kind: "host"` runs application code inside the migration's
  transaction. `{ "kind": "host", "run": "<name>", "version": "<v>" }`
  (with an optional `note` and `model`) names a host the run registers —
  `migrate(target, migrations, { hosts: { <name>: { version, run(scope,
  ctx) } } })` — and the version it was reviewed at. The host runs in the
  step's savepoint of its link's transaction, and on the shadow's replay
  first (`ctx` is `{ migration, step, version, shadow }`).
  `scope.collection(name)` answers the transaction's documents: `all()`,
  and `update(fn)`, whose `fn(doc)` answers the replacement document or
  `undefined` to keep it — an entity row whole, as a `jslt` step sees it,
  under the step's `model` when it carries one — and whose replacement is
  checked as a stylesheet's is: a non-document refuses the step
  (`JD0023`), a key member it leaves out is kept, and one it rewrites
  refuses the step. A replacement is written as a stylesheet's is, with
  the values of the collection's stored derived columns (§2.1).
  `scope.relational` is the
  relational engine (MODEL-FORMAT §5.3) bound to the transaction, whose
  writes are savepoints of it. Nothing the scope holds outlives the step
  (`JD0025`): the step's end returns every cursor the scope opened, so no
  statement stays open past it, and a later pull refuses `JD0025` — and a
  host must perform no effect outside it: a crash rolls
  back only what the transaction holds. On a synchronous connection `run`
  is synchronous — a promise there is `JD0025`, because it would settle
  after the savepoint closed — and on an asynchronous one it may be
  async. The document carries `run` and `version`, so the checksum covers
  them: a changed version is a different migration. A missing host, a host
  of another version, or a host step in a documents-only run (§6.1) is
  `JD0025` before anything runs; a host that throws is `JD0023` naming the
  step, with its error as `cause` and its `class`/`retryable` kept — except
  what the scope raised itself, which passes as it is: a cancellation its
  walk met (`JD2080`, `JD2075`), a scope used after its step (`JD0025`), a
  replacement refused (`JD0023`). Every
  host step the run executes needs its host: the pending ones, and — since
  the shadow replays the whole chain from the baseline — every one on the
  shadow, so a host whose version moved on keeps the old version registered
  for its applied steps, or the run passes `shadow: false`. Before host
  steps, the only host code a migration could run was a function
  registered through `registerFunctions` and called from a `sql` step:
  node and wasm only, a synchronous scalar per row, and outside the
  checksum.
- `jslt`, `query` and `host` may carry an immutable `$model` 0.1 `model` describing
  the layout at that step, including names absent from the final model.
  An assertion before structural DDL can use the old model, and one after
  it can use the new model. The selected mapping is verified before reads.
- Steps are ordered, and the order is the contract.

### 2.1 Derived spatial columns and the backfill

MODEL-FORMAT §3.1 gives a derived index (`derive: 'geohash' | 'bbox'`)
two physical mappings, chosen by what the driver declares. That choice
belongs to the migration DOCUMENT, because the two mappings really are
different columns: `planMigration(from, to, { dialect, derived })`
takes `'virtual'` (the default: a generated column) or `'stored'`, and
a document planned for one is not the document the other needs.

The difference the runner sees is one step. A generated column arrives
POPULATED — SQLite computes it from every existing row. A stored one
arrives `NULL`, and a query pushed to a `NULL` column silently returns
fewer rows, so the planner emits an explicit `derive` step after the
`ALTER TABLE … ADD COLUMN`:

```json
{ "kind": "derive", "collection": "places",
  "columns": [ { "name": "gx_at_gh7", "derive": "geohash", "precision": 7,
                 "segments": [ { "name": "at" } ] } ] }
```

A `jslt` transform on such a collection gets the same treatment for the
same reason: it rewrites the documents the columns are computed from,
so the planner follows it with a `derive` step that recomputes them.

A document a `jslt` or `host` step writes to a collection carries its
stored derived values itself, as a store's write does, so a step written
by hand leaves no column stale (a nearest-neighbour search over a stale
vector column would rank by the old embedding). The runner computes them
from the replacement as it is stored, for every derived column that the
model in force at the step declares — the step's `model`, else the run's
`model` — and the table holds as an ordinary column at that point: not a
generated column, which the engine computes, nor one a later step of the
link adds, which the backfill after that step computes. A run given
neither model cannot know them, so a hand-written step there is followed
by a `derive` step. The planner's `derive` step after a transform it
plans stays, and writes the same values again.

A `derive: 'vector'` column (MODEL-FORMAT §2.1) is stored under BOTH
mappings, so the planner emits its backfill whatever `derived` says,
and the column entry carries the width the value is packed to:

```json
{ "kind": "derive", "collection": "items",
  "columns": [ { "name": "gx_embedding_v768", "derive": "vector", "dims": 768,
                 "segments": [ { "name": "embedding" } ] } ] }
```

## 3. Planning and the widening/narrowing rule

### Repairing a legacy spatial member expression

SQLite derived spatial columns read members as JSON values, preserving strings
and booleans as well as geometry objects and coordinate arrays. A legacy column
declared with `json(jsonb_extract(...))` has different SQL and remains a
`JD0002` at open; opening never rewrites a column a table holds. Rebuild those
derived columns through an ordinary migration. The intermediate model below
removes only spatial indexes; the two plans are combined into one transaction,
including any R\*Tree trigger removal and backfill:

```js
const withoutSpatial = structuredClone(model);
for (const collection of Object.values(withoutSpatial.collections ?? {})) {
  collection.indexes = (collection.indexes ?? [])
    .filter((index) => !['geohash', 'bbox'].includes(index.derive));
}
const remove = planMigration(model, withoutSpatial, { dialect: sqliteDialect }).migration;
const restore = planMigration(withoutSpatial, model, { dialect: sqliteDialect }).migration;
const repair = {
  ...remove, id: 'spatial-member-json', to: restore.to,
  steps: [...remove.steps, ...restore.steps],
};
await migrate({ driver, path }, [...previousMigrations, repair], { baseline, model });
```

Keep the historical baseline and full migration list. With no previous migrations,
`baseline` is `model`. The logical model hash stays the same; the explicit
artifact changes the physical expression. Shadow verification and final shape
validation run normally, stored documents remain intact, and replay skips the
recorded repair. The stored-column mapping does not need this repair.

### Model differences

`planModelMigration` returns an empty migration for identical physical
models. A changed physical declaration remains a specific `JD0021` policy
refusal: use `planTableMigration` against the live schema and compose its
saved artifact through `planPhysicalMigration`. The model diff does not
infer application-owned DDL, key rewrites or business backfills.

`planMigration(fromModel, toModel, { dialect, id, derived })` produces
`{ migration, report }` by diffing the two models' PHYSICAL plans. The
from-model is the previous model — the previous model FILE, or, under
the CLI's snapshot discipline (§11), the committed `model.snapshot.json`
the last `plan` advanced: the previous reviewed model remains the planning input,
so the previous shape lives beside the code, where a diff can read it.

Without `id`, the document's id is `to-` followed by the target fingerprint
(`to`) alone. Two links that reach one shape — a revert and its redo, or two
targets whose 32-bit fingerprints collide — therefore get the same default id,
and ids are distinct within a migration list (§5): plan such a chain with an
explicit `id` (`jaren-db plan --id`).

- An added collection becomes its full CREATE DDL; a removed
  collection becomes a `DROP TABLE` step whose note says
  **DESTRUCTIVE** plainly, and `report.destructive` is `true` — the
  planner never guesses at data loss.
- A rename cannot be inferred from a diff. It is DECLARED with
  `"x-rename": "oldName"` on the target collection; the planner emits
  the rename first and rebuilds the indexes (a renamed SQLite table
  keeps its old index names — probed). Without the hint, a rename is
  a drop plus a create and the report says so. The hint is not part of
  the shape: `x-rename` is stripped before the shape hash is computed,
  so a model that keeps carrying a satisfied hint hashes the same as
  one without it and plans nothing — a rename is idempotent across
  `plan` runs. An entity rename carries its join tables with it, by
  the endpoints the mapping records rather than by splitting the
  table's name (an entity name may itself contain `_`); where the
  rename flips the sorted endpoint order the join table is rebuilt
  (create, `INSERT … SELECT`, drop) under its new name and no
  membership is lost; a join table named by `through` keeps its name, so
  the rebuilt table is built as `<through>__rebuild` and renamed once the
  old one is dropped (PostgreSQL: its primary key takes the name a create
  gives it). A link that also rebuilds a table runs SQLite under
  `legacy_alter_table`, where a rename leaves the other tables'
  `REFERENCES` spelling the old name, so a join table renamed with its
  endpoint is rebuilt there too. A relation that goes takes its join table
  first, under the name the table still has (before any entity is dropped
  or rebuilt, which a table that references it would block on PostgreSQL),
  and a join table name given to another pair of entities is a table that
  goes and one that is created, never one that stays.
- Added, removed and changed indexes become index DDL — reusing the
  store's own DDL generator, never a second implementation. An index is
  changed when its uniqueness, its columns (in order) or its condition
  (`where`, as the store renders it) differ, and a changed index is a
  `DROP INDEX` then a `CREATE INDEX`: neither engine alters an index
  condition in place. A changed generated column (type or path) is a drop
  plus an add, with its dependent indexes — those over it and those whose
  condition reads it — dropped first and recreated after; an expression
  index changes with its column.
- A changed schema gets a `jslt` step with the identity stylesheet and
  `"draft": true`. The planner **cannot** infer a data transform and
  MUST NOT pretend to — a silent identity transform is how data gets
  quietly lost. The author fills in the stylesheet.
- **Unless the change is a WIDENING**, which the planner recognises
  structurally and reports as `report.widened`. A widening is a change
  where every stored document still validates by construction: the two
  schemas are identical except that the new one adds properties none
  of which it requires, and/or requires fewer of them; the added
  properties are admitted only under a CLOSED schema
  (`additionalProperties: false`), since an open one may already store
  that member with some other shape. Such a plan carries NO `jslt`
  step at all — the `ADD COLUMN` is the whole of it — so it applies
  unattended instead of waiting for a person to delete a placeholder.
  Anything the rule does not understand is not a widening, and drafts:
  a keyword only one of the two schemas carries — a constraint such as
  `minProperties` or an annotation such as `description` that appeared
  or disappeared — is such a change, on both dialects.
  An author who wants a transform anyway — to FILL a new member for
  the rows that predate it, rather than leave it absent — writes the
  step: `{ "kind": "jslt", "collection": "<name>", "stylesheet": [ … ] }`.
- A `version` property added to an entity that already holds rows is
  STARTED at `0` for those rows (an `sql` step on the additive path, a
  literal in the rebuild's copy), never left SQL `NULL`. §9.6 of
  MODEL-FORMAT states the first value; a `NULL` token is one no save's
  `WHERE version = ?` guard can match, so every update of a row that
  predates the token would refuse `JD2040` forever — re-reading
  included, because the re-read carries the `NULL` back.
- **The widening/narrowing rule runs against real data, not schema
  comparison**: the run's LAST pending link ends — inside its
  transaction — by validating every stored document against the target
  schema through the injected `compileSchema` hook. A document that no
  longer validates is `JD0021`, and that link rolls back. Each link
  commits on its own (§6), so an EARLIER link of the same run — a
  narrowing without its transform, followed by another link — is already
  committed and recorded when the last link refuses: `migrationStatus`
  reports it applied, and a store opened on the file serves what it
  narrowed. `atomic: true` (§6) runs the chain in one transaction, so it
  commits whole or not at all, and a repair link after a narrowing lands
  before the check. A narrowing's repair can also be planned up front:
  `planModelMigration(from, to, { transform })` puts the supplied `jslt`,
  `host` or `sql` step (a statement in the plan's dialect) where the drafts
  would be — one step or a list in place
  of every draft, run once after every structural step of the link (an
  `ADD COLUMN` a later entity plans included) and followed by the
  derived-column backfills those drafts would have run, or a map of them
  by collection or entity name, each in its own draft's place — and
  reports the names as `report.transformed`, so the plan applies
  unattended; a transform no draft asks for is a `TypeError`, on a pair of
  column-layout models too.
  A widening needs no transform, and passes this check by fact. For an entity
  the validated document is the whole row — columns merged back under
  the target mapping — so a pure widening of a column-mapped member
  passes and a narrowing of one is caught.
- Changing a collection's key declaration is not planned (a rebuild);
  the planner refuses with a `TypeError` naming the non-goal.
- Adding, changing or removing a collection's interval declaration
  (`intervals[]`, [MODEL-FORMAT §2](MODEL-FORMAT.md#2-the-model-document))
  is planned. On PostgreSQL an added declaration is one `ALTER TABLE …
  ADD CONSTRAINT "<name>_interval" CHECK (…)`, placed after every column
  and index the link adds, since the CHECK reads the bound columns; the
  engine checks every stored row as it adds the constraint, so there is no
  `NOT VALID`. A removed one is one `DROP CONSTRAINT`, placed before every
  index and column drop; a changed one is the two. On SQLite, which has no
  `ADD CONSTRAINT`, any of the three is ONE `rebuild` step of the
  collection (§10), which makes every other column and index step of that
  collection the rebuild's own (an R*Tree the target no longer has is
  still dropped in steps of its own before it); a rename in the same link
  still runs first. Before any step of the link runs, the stored rows of every
  collection whose declaration is new or changed are counted against the
  target CHECK (§6): a non-zero count is `JD0021`, naming the collection,
  the interval, the count and the first keys, and nothing changes.
  Identical declarations plan nothing.
- On SQLite a unique index over a member the untyped column holds keys a
  container by a plain column two triggers write (`kx_q`, MODEL-FORMAT §3).
  A link that adds such a column plans `ALTER TABLE … ADD COLUMN "kx_q" TEXT`,
  its two triggers, the `UPDATE` that writes it for every stored document and
  then the unique index over it. A link that drops one, renames its collection,
  or creates an index over one the from-model already keys plans ONE `rebuild`
  step of the collection instead: a table an earlier release created does not
  hold the column, SQLite has no `DROP COLUMN IF EXISTS`, and the rebuild
  creates the target shape from the key and the document, writing every
  copied row's key, whatever the table held.

### Adding an index to a live table

A writable `openStore` adds a declared index to a collection's existing
table itself where that is the only difference: a non-unique index over
member paths (one path or several, with or without `where`) the table does
not hold by name. Inside its write transaction the open verifies the table
as the model without those indexes declares it, adds the generated column
each new path needs, then the index and the ones a fresh store creates
beside it — the statements `planModelMigration` plans for the same change —
and verifies the table as the model declares it, so the next open and
`migrationStatus` read the store as current. A member added with its index
is the common case: the member alone needs nothing, and its index arrives
with it. Every stored document stays. A read-only or adopted open adds
nothing (`JD0002`), and `migrationStatus` reports the index as drift until a
writable open adds it. On PostgreSQL the column is `STORED`: adding it
rewrites the table under an `ACCESS EXCLUSIVE` lock and the index is built
under it, both within the session's lock and statement timeouts, so a large
table takes the change through a link run in a maintenance window instead. An
open that meets a rival open adding the same index waits for it, then
verifies what it committed.

An entity's table takes the same in place: a non-unique index over the
columns it maps — a member's `index`, an entity-level index (one path or
several, with or without `where`), a foreign key's own — that the table
does not hold by name, with the index beside it that keys a number's double
(`doubleOrder`), verified first as the model without them declares the
table and then as it declares it, in the open's write transaction. Its
columns are there already, so the open only creates indexes: on PostgreSQL
`CREATE INDEX` takes a `SHARE` lock on the table, which lets readers through
and holds writers until the open's transaction commits; it cannot be
`CONCURRENTLY`, which PostgreSQL refuses inside a transaction, and the open
verifies and creates in one transaction so that a refusal leaves the table
as it was. A table too large to hold its writers that long takes the index
from the host first, built `CONCURRENTLY` outside any transaction under the
name and over the columns the model gives it, which the open then finds and
verifies, adding nothing. A join table's index over its second key
column is not added at open: a join table an earlier release created opens
and answers without it, and `planColumnUpgrade` plans the statement that
creates it (below).

An index dropped behind the store's back is created again by the next
writable open, as the model declares it. What the open does not add stays
`JD0002`, whose reason names the index and this route: a unique index (the
stored rows may already duplicate one another), an `expression` or a
`derive` index (a stored column's backfill, an R\*Tree, a function the open
does not verify in place), an index beside any other difference, and the
removal of an index. It is one link:

```js
const link = planModelMigration(previousModel, model, { dialect: sqliteDialect, id: 'r-by-name' }).migration;
await migrate({ driver: nodeDriver(), path }, [...previousLinks, link], { baseline, model });
```

On PostgreSQL the dialect is `postgresDialect()`, and the run replays the
chain on a shadow schema the host provisions (`shadowDriver`, §4) or passes
`shadow: false`.

A writable open of a link's target model can reach that target ahead of the
link: it creates a table the database lacks and adds an index as above.
`migrate` then records the link without running its steps, with the history
row and identity receipt a run of it writes, and names it in the result's
`held` (`{ applied: ['x'], skipped: [], shape, held: ['x'] }`, `held: []`
otherwise); the links after it run as ever, in an atomic run too, and
`migrationStatus` reads it applied. A link is held where it is of this
format (its target model in `identity.to`) and leads to another model than
its own, declares no physical layout, every step is a planned `ddl`
statement a fresh store of the target model runs (an index a table may go
without and still open — a join table's index over its second key column,
an index beside a declared one that keys a kind or a double — only where the
table holds it), and every table the target's store owns verifies as its
next open verifies it. A link to its own model is never held: an open never
gets ahead of it, and such a link (a repair, `planColumnUpgrade`'s) exists
to change what a table holds while it verifies.

A link that holds such steps beside a `sql`, `host` or data step runs as it
always did, over a database that holds its target too: no reading of the
tables answers for what its other steps do to rows, or whether one makes
room for a planned step. Where its first planned step then fails (`JD0023`,
the column or the index exists), the refusal adds that the database held the
link's target before its steps ran and says the way on: drop what the open
added — what the link's planned steps create — and run the link again. A
link whose target the database holds only in part — an open added one of
its indexes, not the other — runs, and its first step fails there as it
always did: open the store writable with the link's target, which adds the
rest where it can, and run it again, which records it held.
`migrationStatus` reads only the history, so such a link is pending until
the next `migrate` records it.

Either way the change is a migration's in one respect: once the table holds the
index, a store opened with the previous model meets an undeclared column and
index and refuses `JD0002` (read-only too), so an instance still running the
previous model, or a rolled-back deploy, opens that store only with the new
model.

### Upgrading the definitions a table holds

A plan compares two models, so it cannot see what a table holds. A table an
earlier release created opens and answers as it did while it holds the
definitions that release wrote, and a plan between identical models plans
nothing for it. `planColumnUpgrade(connection, model, { id?, expressions?, namespace? })`
reads the catalog instead: per collection table of `model`, it compares each
generated column, index expression and interval CHECK the table holds with what
a fresh store of the same model creates, and plans a link from `model` to itself
that rebuilds exactly the ones that differ:

- on SQLite, the generated column of an indexed member of several types
  (`['number', 'string']`) held in one of those types (`REAL`, `TEXT`,
  `INTEGER`), which refuses a conforming document of another kind (`JD2005`)
  and reads the document for a comparison of that kind; it becomes the untyped
  column a fresh store creates (MIGRATION-UPGRADE §18);
- on PostgreSQL, a generated column, index expression or interval CHECK over a
  path with a digit step held in the other spelling of the guard a query reads
  the path under (MIGRATION-UPGRADE §21): a table an earlier release created
  holds them unguarded, and so does one whose model stopped declaring the
  container (`type: 'array'` to none), which a plan between the two models
  accepts as it is. A model that declares the container gets the unguarded
  spelling a fresh store creates for it, but for a member name the path text
  spells as an index (`'0'`), which a fresh store reads under the object guard
  however the container is declared: a table an earlier release created for
  such a name over a declared object, or for the document's own `$['0']`,
  holds it unguarded, and `introspect()` reads it back as the index until the
  link rebuilds it;
- on PostgreSQL, the `jsonb` generated column of an indexed member the schema
  does not type, types `object` or `array` alone, or whose union lists a
  container first, held as an earlier
  release created it: it keys a JSON `null` as a value, so a unique index over
  it refuses a second document with `q: null`, which a fresh store, reading the
  `null` as SQL `NULL`, stores (MIGRATION-UPGRADE §70). It becomes the column a
  fresh store creates, every index over it with it; `report.upgraded` names it
  `<table>.<column>` (`c.gx_q`), beside a unique index or not;
- on both engines, a many-to-many join table without the index over its
  second key column (`Label_User_User_key` on `Label_User`), which no earlier
  release created: a filter on that column, and the cascade from its entity,
  read the whole table. The link creates the index and changes nothing else;
  `report.upgraded` names it `<table>.<index>` (`Label_User.Label_User_User_key`);
- on PostgreSQL, a collection table without an index a fresh store creates
  beside a declared index over a member of several scalar kinds, one per kind
  besides the column's (`c_by_q$text` beside `c_by_q` over `['number',
  'string']`, POSTGRESQL.md), unique beside a unique index, which also has one
  per container kind the union lists (`c_by_q$object`, `c_by_q$array`): no
  earlier release created them, and a link that gives a member another kind
  beside a non-unique index it keeps plans none. A comparison of that kind reads
  every row, and a unique index refuses a duplicate of the column's kind alone,
  until the link creates the index; the link changes nothing else, and
  `report.upgraded` names it `c.c_by_q$text`. Where the table already holds
  documents a unique one would refuse — two `q: 'b'`, or two equal objects,
  that the earlier table stored — the plan
  refuses `JD0023` (`class: 'constraint'`) before any step, naming them in
  `duplicates` (`[['a', 'b']]`) beside `collection` and `index`; change or
  remove all but one of each and plan again. A duplicate written between the
  plan and the apply fails the link `JD0023` (`class: 'constraint'`), as any
  unique index created over violating rows does;
- on SQLite, a unique index over a member the untyped column holds (a member of
  several types, or of none) without the key a fresh store adds after its
  columns, whether the member is a boolean (`(json_type("doc", '$."q"') IN
  ('true', 'false'))`): the column holds `true` as `1`, so it refuses `true`
  beside `1`, two values the query engine compares unequal, until the link drops
  the index and creates it with that key (MIGRATION-UPGRADE §49). The column
  stays as it is. The new index refuses only pairs the earlier one refused, so
  the link refuses no table and plans no duplicate check; `report.upgraded`
  names it `c.c_by_q`;
- on SQLite, a unique index over a member whose column has a type (`REAL`,
  `INTEGER`, `TEXT`) without the key a fresh store adds after that column, the
  member's kind (`''` for a value of the column's own kind, any other as its
  text; MODEL-FORMAT §3), or one that keys an untyped column's boolean key
  without it: the column holds `true` and `"1"` as `1.0`, so it refuses one
  beside `1`, values the query engine compares unequal, until the link drops
  the index and creates it with that key (MIGRATION-UPGRADE §51). As above, the
  new index refuses only pairs the earlier one refused, so the link plans no
  duplicate check; `report.upgraded` names it `c.c_by_q`;
- on SQLite, a collection table without the column a unique index over such a
  member keys a container by (`kx_q`), its two triggers and the unique index
  beside the declared one over it (`c_by_q$container`, MODEL-FORMAT §3): no
  earlier release created them, so its unique index keys a container by the
  bytes it was written in and stores `{"b": 2, "a": 1}` beside `{"a": 1,
  "b": 2}` (MIGRATION-UPGRADE §50). The link adds the column, the triggers, the
  `UPDATE` that writes the key of every stored document and the index;
  `report.upgraded` names `c.kx_q` and `c.c_by_q$container`. Where the table
  already holds documents the index would refuse, the plan refuses `JD0023`
  (`class: 'constraint'`) before any step, naming them in `duplicates`, as
  above;
- on PostgreSQL, a `numeric` column of an entity or a join table without the
  `CHECK (col <> 'NaN')` a fresh store gives it ([POSTGRESQL](POSTGRESQL.md)),
  which no earlier release created: another writer could store a `NaN`, which
  a comparison or an order of the column reads otherwise than the engine. The
  link adds the CHECK (`ALTER TABLE "E" ADD CHECK ("a" <> 'NaN')`) and changes
  nothing else; `report.upgraded` names the column, `E.a`. Where the table holds
  a row whose column is `NaN`, the plan refuses `JD0023` (`class:
  'constraint'`) before any step, naming `table`, `columns` and the `rows` by
  their key read as text (`[['b']]`); write a number or NULL in its place and
  plan again. A migration that rebuilds such a table before the upgrade fails
  `JD0023` naming the CHECK its copy breaks, with nothing changed;
- on PostgreSQL, a `numeric` column holding a key (a key the caller writes, a
  reference to one, a join table's side) without the CHECK a fresh store gives
  it beside its `NaN` CHECK ([POSTGRESQL](POSTGRESQL.md)), which holds a key
  below 2^53 to its double's digits, so every comparison, order and page of
  the key is exact and the engine's: another writer could re-key a row
  `6.00000000000000000001`, which the engine reads as 6. The link adds the
  CHECK under its name (`ALTER TABLE "Post" ADD CONSTRAINT "Post_pid_jaren_key"
  CHECK (…)`) and changes nothing else; an earlier release's key CHECK, which
  the server named, is read as the CHECK and plans nothing. The key CHECK as
  the server rewrote it across a change of the column's type, which over the
  `numeric` again no longer holds the key to its double's digits, is dropped
  by its name (`ALTER TABLE "Post" DROP CONSTRAINT "Post_pid_check1"`) before
  the CHECK is added where the column lacks it; `report.upgraded` names the column once,
  whether it gains this CHECK or both (`Post.pid`). Where the table holds a
  row whose key column another writer spelled otherwise, the plan refuses
  `JD0023` (`class: 'constraint'`) before any step, naming `table`, `columns`
  and the `rows` by their key read as text (`[['6.00000000000000000001']]`),
  with the statement that writes each as the number it reads as; where that
  number keys another row, give the row a key of its own, with the rows
  referencing it, and plan again;
- on PostgreSQL, an index the store creates over columns — of a collection or
  an entity table — held plain, as an earlier release created it, where this
  release keys each column `NULLS FIRST`, and a non-unique one the row identity
  after them (POSTGRESQL.md, "Indexes in the order a statement reads"), and a
  table without the index beside one that declares `doubleOrder` (MODEL-FORMAT
  §2), which keys its number's double (`c_by_n$double`) and which no earlier
  release created, or a link gave the declaration without: an ordering over
  such a member, and a join's equality of two number columns, read every row
  until the link drops the plain index and creates it again under its name,
  and creates the index beside. The indexes refuse nothing and key the same
  columns, so the link refuses no table; `report.upgraded` names each
  (`c.c_by_s`, `c.c_by_n$double`). Like every index step of a link, the drop
  takes an `ACCESS EXCLUSIVE` lock of the table and the create a `SHARE` lock,
  held until the link commits: the table's readers and writers wait for the
  link. The release before this one refuses a table this release created
  (`JD0002`, an index it does not declare or reads as not plain), and a model
  that declares `doubleOrder` (`JD0005`); no link plans the way back, which is
  SQL the host runs (POSTGRESQL.md, "Indexes in the order a statement reads");
- on PostgreSQL, an index the store creates over a string the model does not
  bound — a declared index of a collection or an entity, or the index beside
  one over a member's strings (`c_by_q$text`) — held over the whole string, as
  an earlier release created it, where this release keys the string's first 128
  characters and a unique one a digest of a longer string after them
  (POSTGRESQL.md, "SQLite indexes a value of any length"): a string past the
  index entry's limit is refused `JD2005` until the link drops the index and
  creates it again under its name, over the same columns. It refuses what it
  refused, so the link refuses no table, and takes the locks an index step
  takes; `report.upgraded` names each (`c.c_by_s`, `c.c_by_q$text`).

The steps are the ones a model change plans for the same column: drop the
indexes over it (and the CHECK that reads it), drop the column, add it as a fresh
store creates it, create the indexes, add the CHECK. Every stored document stays
and the database computes the column again; the link runs in one transaction
like any other, and a table that refuses the rebuilt definition (a stored document
of the other container kind that collides in a unique index over the rebuilt
column) fails the link `JD0023` with nothing changed: migrate the documents first. `report.upgraded` names each rebuilt definition
(`c.gx_q`, `rows.slot_interval`). A definition that is neither spelling is left
as it is for the open path to refuse (`JD0002`). An entity table's other
definitions, the document schema and every other difference between models are
not planned here.

The upgrade is a plan of its own, never a side effect of `planMigration` or
`migrate()`: a plan between models stays a function of the models, so the plan
from a model read back by `introspect()` is what it was. The upgrade is how a
host learns that a store is behind: it plans no step for a database that holds
what this release creates. Apply it as the next link of the chain:

```js
const connection = await driver.open(path, {});
let upgrade;
try { upgrade = (await planColumnUpgrade(connection, model)).migration; }
finally { await connection.close(); }
if (upgrade.steps.length > 0)
  await migrate({ driver, path }, [...previousMigrations, upgrade], { baseline, model });
```

The link's `id` defaults to `upgrade-<hash of the model>`, suffixed past the
ids the history holds (`upgrade-<hash>-2`, …) as a program upgrade's is, so a
later release's upgrade of the same model is a link of its own and not the
`JD0013` an existing name meets; planned again after it applies, it plans no
step. At the command line, `jaren-db plan --model <model>
--store <db> --upgrade-columns` prints or writes the same link (§11). A migration document a previous release planned
carries the DDL it planned and keeps creating that release's definitions when it
applies; planning the link again creates this release's, and the upgrade after
it rebuilds what it created.

### Upgrading the programs a table holds

A database rule's programs (MODEL-FORMAT §13.4) carry no mark of the release
that installed them, so the open recognizes one only as the exact text a
release planned for the model: this release's, an earlier release's, or none.
A program an earlier release installed opens unchanged and keeps judging writes
as that release's did — on PostgreSQL its probes lock no row, or, a release
later, a locking probe's miss of a row the writer may read but not lock
refuses in the rule's name rather than as `JD2099` (MODEL-FORMAT §13.3), or a probe
keyed by a string the model does not bound compares it without the prefix its
index keys, so it finds its row by reading the table — and the store
names it in `store.earlierPrograms`; a text no release planned is refused
(`JD0002`). Nothing is replaced at open. `planProgramUpgrade(connection, model,
options?)` reads the catalog and plans the reviewed link that replaces each
earlier program as this release plans it:

- On PostgreSQL, a program whose trigger stays as it is is replaced by
  `CREATE OR REPLACE FUNCTION` alone: no table lock, so it waits for no open
  reader or writer of the table, keeps the function's owner and grants, and
  every statement that starts after the link commits runs the new body. A
  program whose trigger changes is dropped and created again, which takes the
  table's ACCESS EXCLUSIVE lock (the step's note says so).
- On SQLite, a program is dropped and created again inside the link's
  transaction, under the writer lock. No SQLite text has changed between
  releases yet, so a SQLite store plans no step.
- A program that holds a text no release planned refuses the plan (`JD0002`,
  naming each): a link would overwrite a hand edit. Restore it, or name it in
  `repair` (below), and plan again. The open compares a program as this plan
  does: on SQLite by its CREATE text formatting and comments aside — for a
  table the store owns and a physical layout's alike — and on PostgreSQL field
  by field from the catalog.
- A program the model plans on a table that holds none of it — a rule added to
  a populated table — is not this link's: a planned migration installs it (§9),
  and `report.absent` names it. A table the database does not hold is left to
  the open, which creates it with its programs.
- `repair: ['<table>.<program>', …]` is the reviewed route out of the open's
  refusal of a program as "missing or changed; apply an explicit migration",
  which names it. Each named program that holds a text no release planned, or
  that its table lacks, is reinstalled as the link's spelling plans it, by the
  steps an upgrade takes — on PostgreSQL its function `CREATE OR REPLACE`d
  where its trigger's own fields are as planned, its trigger dropped and
  created otherwise; on SQLite its trigger dropped and created — and
  `report.repaired` names it. It is an explicit opt-in, by name, to overwrite
  a hand edit: a drift it does not name still refuses the plan (`JD0002`), and
  a name that is no drifted or missing program refuses it (`JD0013`). The
  reinstalled program judges the writes after the link commits; an insert
  program a table the store owns lacked also judges, once created, the rows
  the table holds, as a migration that adds its rules does (§9: `JD0023`,
  naming the rule and the key of the first row it refuses), where a drifted
  one reinstalled, and a physical layout's, judges no row stored before it. The command line takes no `repair`: `plan --store`
  compares the store with the model first, and a drifted program refuses it.

Tables the store owns take a link from the model to itself, applied with
`{ model }`; its acceptance reads back the programs of every table that
declares database rules, as the next open reads them, and refuses the link
(`JD0023`) before it commits where one holds a text no release planned — a
program the link names, or one an earlier hand edit left that the link does
not touch. A link that replaces a
physical layout's program is planned as `planPhysicalMigration` plans one: every
other source object `preserve`d, the replaced ones `replace`d, and its target the
host's `physicalTarget`, else the catalog its steps leave — computed from the
CREATE texts on SQLite, read inside a transaction the plan rolls back on
PostgreSQL. A database whose programs are this release's plans no step, so the
plan is the probe:

```js
const connection = await driver.open();
let upgrade;
try { upgrade = await planProgramUpgrade(connection, model); }
finally { await connection.close(); }
if (upgrade.migration.steps.length > 0)
  await migrate({ driver }, [...previousMigrations, upgrade.migration], { baseline, model });
```

The link's `id` defaults to `programs-<spelling>-<hash of the model>`, suffixed
`-2`, `-3`, … past the ids the history already holds. `report.upgraded` names each
program it replaces, `<table>.<program>`. Grant every writer role what the new
programs need before applying the link (MIGRATION-UPGRADE, §69): on PostgreSQL a
probe's lock needs the `UPDATE` privilege on a column of the table it probes.
`{ spelling: 0 }` plans the link back to the programs the releases before the
probe's lock installed, and `{ spelling: 1 }` to the ones the releases before
the unlocked recheck installed, and `{ spelling: 2 }` to the ones the releases
whose indexes keyed a string of any length whole installed, after which such a
release opens the store again: a forward link, recorded like any other (MIGRATION-UPGRADE, §93). At the command line, `jaren-db plan
--model <model> --store <db> --upgrade-programs` prints or writes the same link
(§11).

### Upgrading the definitions a namespace's tables hold

Both upgrades take `namespace`, a store namespace (MODEL-FORMAT §5.1):
`planColumnUpgrade(connection, model, { namespace })` and
`planProgramUpgrade(connection, model, { namespace, spelling? })`
read only that namespace's held definitions, under its physical names (its
table `a__c`, its index `a__c_by_q`, on PostgreSQL its rule program
`_jaren_rule_7_a__Child_insert`), and plan from them as above. The default
namespace and every other namespace on the file or in the schema are not
read, and the link never touches them. The link names the logical objects,
as a link the default namespace's planner renders (`ALTER TABLE "c" …`,
`_jaren_rule_5_Child_insert`), so it runs in the namespace as §6.2 runs every
step there, each object behind the prefix; a statement the plan cannot spell
so — one a run would not execute as the plan read it — refuses the plan
(`JD0021`). The report names each definition by its logical name
(`c.gx_q`, `Child._jaren_rule_5_Child_insert`), and the default `id` is
suffixed past the ids the namespace's own history holds.

The link records what it was planned from, under `upgrade`: the planner
(`plan: 'columns'` or `'programs'`), the model as given, whose identity the
document holds at both endpoints, and the planner's own options but `id`,
`namespace` and `expressions` (`spelling`, where given); the
host's `expressions` are code, which each run gives. A link planned without
`namespace` carries no such record and is the document it always was. A run
in a namespace renders the link again from that record over the
namespace's catalog when it reaches it, inside the link's transaction and
before its first step, as a guarded `table` step is rendered again, and runs
it only where the planner renders its steps (their notes aside). So a link
planned on one file runs on another file holding the namespace with the
same definitions, and where the namespace holds others — already current,
or another release's — it is refused before any step runs, the link rolled
back whole: `JD0021`, *migration 'programs-1-…' is not what
planProgramUpgrade renders for the definitions namespace 'a' holds (it
renders 0 step(s) where the document holds 2, the first it does not render
being step 0): the link was planned over other definitions than the
namespace's tables hold, or changed since; plan the upgrade again in
namespace 'a' on this database*. A step added to the link, left out or
changed is refused the same way.
A program holding a text no release planned refuses the run as it refuses the
plan (`JD0002`). The shadow replays the link as it stands. On PostgreSQL a
program upgrade's statements name the schema they were planned in, as in the
default namespace, so the link runs in that schema.

```js
const connection = await driver.open(path, {});
let upgrade;
try { upgrade = (await planColumnUpgrade(connection, model, { namespace: 'a' })).migration; }
finally { await connection.close(); }
if (upgrade.steps.length > 0)
  await migrate({ driver, path, namespace: 'a' }, [...previousMigrations, upgrade], { baseline, model });
```

A physical layout's programs are replaced by a physical plan, its
preservation contract reviewed against its own source, which a namespace
does not render again: `planProgramUpgrade` with `namespace` refuses a model
whose physical layout holds a database rule, and `physicalTarget` beside
`namespace` (`JD0013`). It refuses `repair` beside `namespace` too
(`JD0013`): the open names a drifted program by its physical name, so a
drift in a namespace is restored, or repaired in the default namespace
before the file moves into a namespace. Such a layout's later change runs in a namespace as
a guarded `table` step or a physical plan of such steps (§6.2).

## 4. The shadow database

When pending work exists and `shadow` is not `false`, the whole chain
replays on a disposable shadow before real migration writes. The default
initializer builds the baseline model into an empty database, each
many-to-many join table as the earliest release created it, without the
index over its second key column (a link an earlier release planned neither
creates, renames nor drops that index; one this release plans creates it,
and the shadow's acceptance takes a join table with it or without it), and
each collection without the indexes beside its declared ones over a member of
several kinds (PostgreSQL) and without its container key columns, their
triggers and the indexes over them (SQLite) — the upgrade link creates them,
and a link that needs a held one rebuilds the table; a supplied
`shadowFixture(connection)` instead creates the historical schema and
fixture rows. Physical preservation plans require that initializer or an
explicit `shadow: false`, because a query mapping cannot recreate all
application-owned programs.

Replay uses the same step and receipt owners with recursive replay disabled.
For an adopted legacy prefix, private verified authority replays every original
step on a shadow proved history/identity-empty before and after fixture
initialization. It records the shadow's own rows and exact receipts, then
publishes its adopted boundary after that boundary passes acceptance. It never
copies primary receipts into an empty shadow or exposes a public legacy bypass.
The 0.2 tail then follows ordinary exact admission. Guarded table steps,
per-step mappings, preservation checks and target acceptance all run there.
Old starting/intermediate exact models are unknown: the original baseline can
meet only legacy fingerprints and physical checks; adoption attests the exact
current boundary from which the new tail proceeds.
`shadowDriver` defaults to the owned target's driver; borrowed targets need
an explicit independent driver. `shadowPath` defaults to `':memory:'` and
must name a disposable database independent of the primary. The acquired
shadow closes after success, initialization failure or replay failure.

Before shadow registration, fixture callbacks or replay, Node and Bun (and
the Node worker, pool and process hosts, which pin at the first identity
call) compare the opened files by device and inode, rejecting relative-path, dot-path, symlink
and hardlink aliases of the primary, including borrowed primary connections.
Separate private `:memory:` connections are allowed. The identity is the file a
connection opened: the driver pins its device and inode at `open()` (a
connection it did not open, at its first identity call), and each comparison
re-reads the connection's filename and refuses with `JD0021` when that path no
longer names the pinned file (replaced or removed since), rather than compare
the file now at the path, which the connection does not read. The precondition
is an unchanged path while a database opens: `node:sqlite` and `bun:sqlite`
expose no file descriptor to identify, so a path replaced between the native
open and the pin's stat is pinned as the replacement, on every platform alike. An injected SQLite driver's
optional `databaseIdentity(connection)` hook can provide the same guarantee;
without it, the runner compares SQLite's canonical main filenames. Such a custom
driver owns alias detection beyond that filename comparison. An opener returning
the actual primary handle is refused without closing it.

PostgreSQL compares server address/port, database and schema before fixture
initialization. Managed model replay can use an independent schema. Native
physical artifacts require an independent **database** with the same schema
name: qualified identifiers and function bodies remain byte-for-byte SQL and
are never rewritten for a temporary namespace. The host provisions that
disposable database, matching roles, extensions and database locale settings.
This identity check assumes the host's injected sources identify their actual
servers; it does not establish isolation across arbitrary proxy aliases.

Given no `shadowDriver`, a run on PostgreSQL replays in the store's own
schema. It takes a second connection from the store's driver, chooses a
disposable store namespace — `shadow`, or the first of `shadow_1`,
`shadow_2`, … that no table, index or sequence of the schema is named
behind — and replays inside one transaction that always ends rolled back.
The baseline is created in that namespace and every link runs there with
each object behind its prefix, as a namespace's run executes it (§6.2): a
statement whose objects cannot be moved behind the prefix is refused
(`JD0021`), and a step over a table the baseline does not create fails, as
it would in an empty shadow schema. Whatever the replay created is gone
when it ends, whether it passed, failed or lost its connection, so the host
empties nothing, and the role's `USAGE` and `CREATE` on the store's one
schema are enough. The replay's names are longer than the store's by the
namespace's prefix. It holds the schema's migration lock until it rolls
back, so the store's own links begin after it. A store namespace replays the
same way, in a disposable namespace beside its own. Before either
connection writes, the run refuses (`JD0021`) what such a replay cannot
move behind a prefix: a link with a physical plan, whose native SQL names
the schema's objects as they are; a host step, whose statements are the
host's own; and a `shadowFixture`, which seeds a shadow by its own names.
Such a chain names a `shadowDriver`, or runs with `shadow: false`.

A `shadowDriver` is a schema or database of its own: the store's own schema
given as one is refused (`JD0021`). The runner never empties such a shadow.
It refuses one that holds migration history (`JD0022`), and a replay that
succeeds leaves the chain's tables and history in it, so the host drops the
shadow's objects before the next run with pending work. A shadow schema
needs `USAGE` and `CREATE` for the role. `{ shadow: false }` skips the proof
on a copy: every check before a write still runs, and with `atomic: true`
the whole chain commits or none of it does.
`migrationStatus` on PostgreSQL opens no shadow: it compares the catalog with
the model, so the store's own driver is enough.

Fixture initialization is a callback outside the saved migration artifact.
Use synthetic or appropriately isolated fixtures; do not put application
row snapshots into a shared plan. Empty default replay proves structure;
populated replay also exercises its fixture facts. Real-data validation
and assertions still run inside the primary migration transaction.
Batched work includes negative integer keys and visits every declared
entity, even after an empty entity table.

`registerFunctions` runs on the primary, shadow and independent reference
connections before their DDL. No replay or fixture initialization is needed
when the full chain is already applied; a supplied complete target is still
checked at repeated startup.

### 4.1 Remembering a passed replay

A host that prepares many stores through one chain — each a document at a
time, as a store per tenant is — replays every prefix of the chain on the
shadow for every store. A replay's outcome depends only on what it receives,
so a host may keep the replays it has seen pass and pass them as
`shadowCache`:

```js
import { migrate, createShadowCache } from '@jarenjs/db';

const shadowCache = createShadowCache({ max: 256 });     // the host's, for the process
for (const tenant of tenants) {
  for (let k = 1; k <= chain.length; k++) {
    const report = await migrate({ driver, path: tenant.path }, chain.slice(0, k),
      { baseline, model: models[k], hosts, shadowCache });
    // the first tenant replays each prefix; the next ones say report.shadowRemembered === true
  }
}
shadowCache.stats();                                      // { entries, max, hits, misses }
```

A run whose replay would receive exactly what a remembered one received
does not replay again: the engine, the namespace, the baseline and target
models, the physical target, `batchSize`, the assertion bounds, each host's
name and `version`, the `compileSchema`, `registerFunctions` and
`expressions` it would call (the same function, by identity) and every
document's canonical text. Only the replay is skipped: every refusal before
it, the real run's history checks, its steps and its model acceptance run as
always, and its report says `shadowRemembered: true`. On such a run the shadow's
hooks are not called — no `onProgress` or `onAssertionPlan` for the shadow, and
no host `run` with `shadow: true`.

Passing a cache is the host's statement, for the cache's life, that a host's
`version` names its code (as the version check already reads it) and that a
function passed again is the same function. A replay that failed is never
remembered, and a `shadowFixture`, a `shadowPath` other than `':memory:'`, an
adopted legacy boundary or a PostgreSQL run (whose shadow is a schema or database
the host provisions, outside what the cache can key) always replays. A cache
serves one kind of shadow driver — the replay's outcome is the engine's — and
the `runtime` a run passes is part of the key by identity. The cache keeps at most `max` passed
replays (default 256), the least recently used going first; it numbers each
text it has seen once, up to four times `max` texts before it starts over, so
its keys compare exactly and nothing is digested.

The same cache serves the model comparison of `migrationStatus` (and of a
run's model acceptance, where it compares): passed as `shadowCache`, the
reference shape a comparison builds in a throwaway database — from the model,
what the file already holds of earlier releases' shapes, and the functions the
creation calls — is kept, and a comparison with the same inputs reads it
rather than building it again. The file's own shape is read every time, so
drift is reported as without the cache. `stats()` counts these apart as
`references`, `referenceHits` and `referenceMisses`.

## 5. History and checksums

```
_jaren_migrations(id TEXT PRIMARY KEY, applied_at INTEGER,
                  from_hash TEXT, to_hash TEXT, checksum TEXT, steps INTEGER)
```

`checksum` is `hashContent(canonicalizeJson(migration))`: a persisted 32-bit
FNV-1a fingerprint of the canonical JSON document, written in base 36. It is
not a cryptographic signature or collision-free identity. On every
run, the supplied migration list MUST contain every applied migration,
in order, with matching ids, checksums, from/to hashes and step counts.
A disagreement is `JD0022`; the writer checks these fields again after
acquiring its lock, before executing any pending step. These comparisons
do not rewrite existing receipts or normalize their stored values.
Ids are distinct within a list: a history row is keyed by its id, so
`migrate`, `migrationStatus` and `adoptMigrationHistory` refuse a list that
repeats one (`JD0013`, naming the id and both positions) before any link runs
or any connection opens.
The six normal fields and SQLite rowid/PostgreSQL rid ordering remain unchanged.
PostgreSQL stores `applied_at` and `steps` as numeric and adds a BIGSERIAL `rid`;
no upgrade rewrites old columns or adjusts their sequences.

`applied_at` is the run's `runtime.now()` in integer epoch milliseconds, read
when each link records its receipt. A clock that answers anything else — a
fraction (`performance.timeOrigin + performance.now()`, say), a non-finite
value, or one of 2^63 or more in magnitude, which SQLite's 64-bit INTEGER
cannot hold — is refused `JD0013` on SQLite and PostgreSQL alike. The clock is
read immediately before the run's first link, so one that cannot stamp refuses
before any step runs, and every receipt's own stamp is checked before its
insert. Without the shadow (`shadow: false`), a clock that stops answering an
integer mid-run refuses that link, rolled back whole, while the links before
it stand (an atomic run rolls the whole chain back, §6). With the shadow (the
default), its replay is a run of its own, on the shadow, before the
database's: it reads the clock first, before its first link and for each of
its receipts, so a clock it cannot use is refused before the database runs
any step, and one that stops answering an integer only during the database's
own run refuses as without the shadow. A run that stamps nothing
(nothing pending, or a dry run without the shadow) does not read it. Below 2^53
both dialects store the stamp exactly; beyond it SQLite stores the number's own
integer and PostgreSQL's numeric the shortest decimal that reads back as the
same number (`2^60` is `1152921504606846976` on SQLite and
`1152921504606847000` on PostgreSQL).

`_jaren_migration_identity` separately records a canonical version-1 header and
ordinal receipts. The header pins the adopted legacy count and exact model and
selected physical target, or a zero-legacy boundary for a fresh chain. Model
equality uses canonical text; the admitted model source also retains declaration
order for replay, because generated program identities can depend on that order. Each
receipt binds the complete canonical admitted document to the complete actual
stored normal row, including timestamp and ordering value. A newly applied link
inserts both row families atomically; link/atomic rollback rules remain §6's.
Missing, extra, partial, malformed or unsupported authority refuses `JD0022`.
The runner never silently repairs it. Engine metadata is excluded centrally
from application schema inventories.

The current exact endpoint is the last 0.2 `identity.to`, or the explicitly
attested legacy boundary. Normal status/apply refuse unadopted legacy history
and any newly pending 0.1 artifact with `JD0028`, including CLI print-only
previews. An applied 0.2 document with missing exact metadata is a mismatch,
not an invitation to legacy adoption. Structural parsing, both schemas and
storeless document runners still accept historical 0.1 documents.

`migrationChecksum(migration)` is that checksum, exported: the hash of
the WHOLE canonical document — every step, its SQL text, a host step's
`run` and `version`, a physical plan's source, dispositions and scope.
The runner admits a private JSON snapshot of the migration list,
baseline, target model and explicit physical target before callbacks or
asynchronous admission. The canonicalizer checks the JSON domain; the copy
preserves declaration order. Shadow replay, execution and receipt creation use
that snapshot. Changing a caller's objects during the run cannot change
what later steps execute or what the receipt describes; the runner leaves
the caller's objects untouched. Status takes the same input snapshot.

Exact canonical documents and endpoints establish authority; the short hashes
remain compatible fingerprints. Neither the exact metadata nor an observation
is authentication against a database operator, or proof of arbitrary host side
effects. Keep the reviewed artifacts in version control.

### Observing and adopting a legacy history

`migrationHistory(target, { signal?, deadline?, runtime? })` returns one version-1
observation and creates neither table. `dialect` is `sqlite` or `postgres` and
`order` is respectively `rowid` or `rid`. `history` contains `present` and every
ordered row: its ordering member, `id`, `applied_at`, `from_hash`, `to_hash`,
`checksum`, and `steps`. `identity` contains `present` and deterministic raw
`{ key, value }` rows. All raw fields are nullable strings for diagnosis;
observation alone grants no execution authority.

The ordering value, timestamp and step count use SQL `CAST(... AS TEXT)` before
decoding, never a round-trip through JavaScript Number. Rows remain ordered by
the original numeric SQL expression. JSON export preserves decimal strings and
NULL exactly, including integers beyond 2^53. Authority requires canonical
signed integer ordering values, nonnegative integer step counts equal to the
document length, and finite decimal timestamp text. Fractional timestamps retain
their exact text; invalid or unsupported fields refuse rather than normalize.

`adoptMigrationHistory(target, migrations, { observed, model, ...controls })`
requires exactly the complete nonempty applied 0.1 prefix and an explicitly
reviewed current model. It snapshots JSON inputs, compares the complete observed
state again under the writer lock, verifies existing model/physical acceptance,
and writes only the exact side metadata in one transaction. No migration step
runs and no normal history row is updated, removed, reordered or restamped.
A physical mapping requires a complete selected target, supplied as
`physicalTarget` or by the last reviewed saved legacy physical target.
Logical stored-document validation runs only when `compileSchema` is supplied.

Supported controls are `physicalTarget`, `shadowDriver`, `registerFunctions`,
`compileSchema`, `expressions`, `batchSize`, `runtime`, `signal` and `deadline`.
No `allowLegacy`, replay token or adoption dry-run exists. First adoption answers
`{ adopted: N, unchanged: 0 }`; an identical repeat answers
`{ adopted: 0, unchanged: N }`. These count receipts attested, not steps run.
Repeating the original pre-adoption observation is allowed only when normal
history is unchanged and the entire side state equals the expected attestation.
An appended tail, changed model/target/document or stale metadata refuses.

Adoption is operator attestation: a legacy checksum cannot reveal which
colliding artifact originally ran or recover old exact model endpoints.
Follow the [legacy upgrade guide](MIGRATION-UPGRADE.md), including immutable JSON
capture under the pinned old toolchain before upgrading code-first artifacts.
`openStore({ adopt: true })` verifies physical mappings; it never attests migration
history. A new zero-step physical baseline (§13) and legacy-history adoption are
separate operations.

**Planner output is not promised stable across releases before 1.0.** A
release may plan a different document for an unchanged pair of models —
a better DDL spelling, a step the old one missed. So persist the
documents you plan (`jaren-db plan --out`, or the plan's `migration`
written to your migrations directory) and never re-plan an applied link:
the history holds each applied link to its exact document (`JD0022`). A host
that re-plans at load for comparison compares full canonical documents and
treats a difference as that release's planner change, not as database drift. The plan is typed:
`planModelMigration` answers a `MigrationPlan`, an `ExactMigrationDocument`
and its `MigrationPlanReport`. Every release that changes the planner's
output for an unchanged pair says so in its release notes, and
`test/db/planner-goldens.test.js` — a corpus of pairs (additive,
widening, a narrowing with and without its transform, a rename, an
index, an entity rebuild, a physical plan, and a constraint and an
annotation keyword added and removed on each dialect) compared with committed
documents — makes such a change impossible to ship unnoticed.

## 6. Running and batching

`migrate(target, migrations, options)` accepts two distinct ownership forms:

| Target | Ownership and return boundary |
|---|---|
| `{ driver, path?, busyTimeout? }` | Opens and closes its own connection; returns a Promise, and answers every refusal by rejecting it: admission refusals, a refusal met after a driver whose `open()` answers synchronously, and an `open()` that throws. On a SQLite driver a target without `path` is a private in-memory database (`':memory:'`), so nothing persists between calls, and a `path` that does not exist is created by the driver's open. A PostgreSQL driver's target is the schema the driver names, which persists between calls; a `path` other than `':memory:'` or that schema is refused (`JD0003`) and creates nothing. Acquired resources close even if function registration or initialization fails. |
| `{ connection }` | Borrows an existing driver connection and leaves it open on success or failure; returns a value or Promise, and throws an admission refusal synchronously. Synchronous work with `shadow: false` stays synchronous when its connection and hooks do. |

A borrowed target cannot also carry `driver`, `path` or `busyTimeout`; a target
of neither form is a `TypeError`, thrown before anything else is read.
`migrationStatus`, `migrationHistory` and `adoptMigrationHistory` use the same ownership forms. Borrowed model-only status
comparison needs `shadowDriver`; a complete `physicalTarget` needs no
fresh reference database. Temporary history and physical-inspection statements
are released after each operation, including refusal. A physical row walk holds
its statements through the complete walk; a transform releases its own cached
reads and writes after settlement. Cleanup preserves the original outcome and
never closes a borrowed connection. Async transforms drain bulk cleanup before
returning to their transaction, so finalization cannot flood the request queue
ahead of commit. Document and derived-column transforms await every write before
checking the target, recording the receipt or reporting completion; a rejected
write rolls back its link.

**The interval precondition.** A link whose target model declares an
interval its from-model does not, or declares it differently, reaches its
steps only once the stored rows pass the CHECK the link installs. In the
link's transaction, before its first step, the runner counts the rows the
target CHECK refuses — read from the link's exact identity
(`identity.from` and `identity.to`; a `0.1` document carries none and is
checked by nothing here), under the from-side table where the link renames
the collection, through the bound columns' generating expressions where the
link is the one adding those columns — and answers `JD0021` naming the
collection, the interval, the count and the first ten keys in row order:
`collection 'booking': 2 stored document(s) violate interval 'slot' (first
keys: 'a', 'b')`. Nothing has run: the link rolls back whole, the links
before it stand, and `migrationStatus` keeps the id pending. The rows are
the operator's to repair in a link of their own, before the declaration —
never dropped, rewritten or skipped on the operator's behalf. A writer that
lands between the count and the DDL meets the CHECK instead (`JD0023`,
class `constraint`), still a refusal. A dry run lists each precondition as
`-- precondition: interval '<name>' on '<collection>'` and counts nothing;
`migrationStatus` counts nothing. The count reads the whole table once per
declaration, as the CHECK's own validation does when PostgreSQL adds it; on
SQLite any change to a declaration copies the whole table (one rebuild,
§10).

For a nested rebuild, enter
`withForeignKeysSuspended(connection, callback)` before the migration so
the driver can bracket FK settings outside the transaction and use nested
savepoints inside it. Each acquired connection has one cleanup owner;
if the operation and cleanup both fail, both errors are retained.

PostgreSQL migration/adoption writes require effective `READ COMMITTED`.
An already-started borrowed transaction or an owned connection whose effective
isolation is stronger refuses `JD0021` before application/metadata work. The
runner never lowers caller isolation; supply an explicitly configured dedicated
connection when needed. Read-only status/history retain their caller's transaction
view and do not claim to bypass PostgreSQL MVCC.

Migration planner, runner, status, observation and adoption options are closed plain objects. A
misspelled or unknown member refuses with `JD0013` before acquiring a
connection or applying a step; for example, `atomik: true` cannot silently
disable an intended atomic run. The runner, status, observation and adoption
entry points admit the values they read the same way: signals must be
AbortSignal-compatible and deadlines finite timestamps; the hooks
`registerFunctions`, `compileSchema`, `onProgress`, `onAssertionPlan` and
`shadowFixture` must be functions, `expressions` a plain object of
declarations, `shadowDriver` a driver with `open()`, `dryRun` and `shadow`
booleans and `shadowPath` a path, each refused `JD0013` otherwise. An explicit
`physicalTarget` is admitted as given, `JD0021` when it is not a complete
target: `null` is refused, never read as an absent target. All of these refuse
before a connection is acquired, so a refused owned call creates no file and
runs no hook. Omit an optional member to use its default.

The run options include:

- `options.baseline` (REQUIRED) — the model the store was FIRST
  created with: the chain's anchor and the shadow's starting shape.
- `options.model` (RECOMMENDED) — the target model. When present, the
  exact final endpoint MUST equal its normalized canonical model (`JD0020`
  otherwise), the physical end shape is verified, and, with `compileSchema`,
  the real-data validation of §3 runs.
- `physicalTarget: { objects, tables? }` supplies the complete reviewed
  application schema, using `readSchema(reference, { tables }).objects`.
  It overrides the last plan's saved `physical.target` for final acceptance
  and is also checked when there are no pending migrations. Each pending
  plan's selected target is checked before its receipt is inserted.
- `shadowFixture`, `shadowDriver` and `shadowPath` configure the disposable
  replay described in §4.
- `dryRun: true` prints every statement and current row counts by transform
  collection. A count is `null` when that step's mapped table/view does not
  exist yet. Counts describe the current database, not predicted affected
  rows after pending SQL runs. It validates the chain on the shadow unless `shadow: false`, and
  reports whether shadow validation ran. It writes NOTHING — not
  even the history table: it PROBES for one and reads an absent one as
  an empty history, so a dry run may be pointed at a production
  database and leave its file byte-identical. The API default is to
  run; a CLI SHOULD default to the dry run.
- `migrationStatus` (and the CLI's `status`/`check`) write nothing
  either: the history table is probed, never created, and an absent one
  reads as an empty history, so an existing file without one answers
  `applied: (none)` and stays byte for byte what it was. The history table
  is created by the real run alone, before its first migration is recorded.
  An owned SQLite target opens its `path` through its driver, which creates
  a file that does not exist (a PostgreSQL target is its driver's schema);
  the CLI's read commands refuse a `--store` that does not exist instead
  (§11).
- Each pending migration runs in ONE exclusive transaction
  (`BEGIN IMMEDIATE` on SQLite — concurrent writers wait or time out
  under the busy timeout, and the run itself waits for a store's transaction
  in its own thread without holding the thread, MODEL-FORMAT §4) with a savepoint per step; any failure rolls
  back the whole migration including its earlier steps. Where a driver
  cannot open exclusively, the transaction still isolates; the busy
  policy of MODEL-FORMAT §4 governs contention. Each link commits on its
  own: when a later link fails, the run's earlier links stand (§3).
- `atomic: true` runs every pending link in ONE immediate transaction —
  a savepoint per link, each link's history row inside it, and the final
  checks (§3's validation, the physical target, the model's shape) once
  after the last — so the chain commits whole or not at all, a repair
  link after a narrowing lands before the check, and a cancellation rolls
  the whole chain back. On SQLite a link that rebuilds a table changes the
  connection's foreign-key setting outside any transaction (§10), so it
  cannot be held: an atomic run with one is `JD0026`, before anything
  runs. PostgreSQL has no such setting to change, and an atomic run holds
  its rebuilds like any other step. The shadow replays link by link either
  way; its last link makes the same final check.
- `notice: { everyMs }` gives notice to every store opened with `notice`
  (MODEL-FORMAT §5.4): before its first link the run raises the epoch in
  the namespace's fence table and records until when it migrates, waits
  `2 × everyMs`, runs its links — each, on PostgreSQL, holding the fence
  lock exclusive — and clears the time once it ended, failed or not. A
  store that heeds it refuses `JD2107` from then on until it is opened
  again. `everyMs` is a whole number of milliseconds from 10 to 60,000, at
  least every heeding store's (`JD0013` otherwise); the shadow's replay
  gives no notice, and a run with nothing pending gives none either.
- `owner: { id, leaseMs? }` takes the database's owner lease for the run
  (MODEL-FORMAT §5.1), as `openStore(model, { owner })` takes it. Without
  it a run does not ask: the lease is cooperative, so a run goes ahead,
  one that finds nothing to do as well, while another process's store owns
  the database. With it the run takes the lease on its own connection
  before it reads its history, and refuses `JD2061` (`retryable`, the
  holder in `owner` and `expiresAt`), running nothing, while another owner
  holds it; an owner that asks while the run holds it is refused as a
  second owner is; the run releases it however it ends, a refusal or a
  failed link included. The lease is the whole database's, whatever the
  run's namespace; with `owner: { id, scope: 'namespace' }` a run of a store
  namespace takes that namespace's own lease instead (MODEL-FORMAT §5.1),
  which the database lease of another holder excludes. On SQLite the lease is the `_jaren_owner` row
  (`<namespace>___jaren_owner` with `scope: 'namespace'`), taken
  in an immediate transaction and extended by each link's own transaction
  as its first write and again as its last, so it holds for `leaseMs`
  (30,000 by default, 1,000 to 2^31 − 1) from each link's commit, and no
  other writer can take it while a link runs; no timer renews it, so a
  shadow replay that outlasts `leaseMs` before the first link lets it
  lapse, and a holder that took it meanwhile refuses the next link
  `JD2061`, which rolls back whole while the links before it stand. On PostgreSQL it is the schema's owner lock (the namespace's own with `scope: 'namespace'`), held by the run's
  session for the whole run. A dry run takes and releases it too. Only a
  target the run opens (`{ driver, path }`) takes it: with a borrowed
  `connection`, whose lease is its holder's, `owner` is `JD0013`. A
  process that runs its migrations and then opens its store as owner runs
  `migrate()` with the same `owner` first: between the run's release and
  the open, another owner may take the lease, and the open is then refused
  as it would be without the run — or opens its lease store first and runs
  its migrations held, below.
- `owner: { held: true, id, check? }` joins the lease the caller already
  holds instead of taking one (HOSTS.md, "A host's migration runs join its
  lease"): the run takes nothing and releases nothing, a dry run included.
  On SQLite it follows the lease store of `id` that holds the same file in
  the caller's thread — the run's namespace's own lease where its holder
  took one, else the database lease: its acquire reads the lease row once,
  never creating the table; each link, as its first write and again as its last, refuses
  `JD2061` for good once that store closed or another `id` holds the row,
  retryable while there is no row — the link rolling back whole while the
  links before it stand — and otherwise extends the row of `id`, live or
  lapsed, to the store's own clock plus its own `leaseMs`, never shortening
  it. With `check: 'lease'` (the closed set a held store's `check` reads) it
  reads the row as a checked held store does, with no store to follow; on
  PostgreSQL each link reads the schema's owner lock instead (its namespace's
  own where a session holds one). A held run
  with no store to follow and no `check`, and any held run on PostgreSQL
  without `check`, is fenced by nothing and refused `JD0013`; so are `held`
  with `leaseMs` and a held run on a borrowed `connection`.
- **Foreign keys are enforced on every driver.** A migration's own
  connection — `{ driver, path }`, and the shadow's — switches enforcement
  ON when it opens, whatever the binding's default (`bun:sqlite` leaves it
  off, so a cascade the schema declares used to leave an orphan under Bun
  that Node removed), and every link ends with the database's foreign-key
  check before its history row: a reference a step broke refuses the link
  `JD0023` (`class: 'constraint'`), listing the violations. The check reads
  the whole database, so the link runs it twice — before its first step
  and after its last, in its own transaction — and refuses only the
  violations it introduced: an orphan an earlier, unenforced write left is
  not the link's doing (a violation is the same one when its table, rowid,
  parent and constraint are, the table and the parent read under the names
  the link's `ALTER TABLE … RENAME TO` steps leave them — renaming the
  child or the parent of an old orphan does not make it the link's; a
  rebuild that renumbers a table's rows counts that table's as new). A borrowed
  connection keeps its caller's setting, and the check still refuses the
  orphan an unenforced delete would leave.
- **Every failure is classified** (MODEL-FORMAT §7): a step's is `JD0023`
  naming the migration and the step, with `class`, `retryable` and the
  driver's error as `cause` — a transform that meets a UNIQUE index is a
  `constraint`, not a raw driver error, and a held writer at the begin is
  `busy`, retryable, as opening a store answers it. A refusal that owns a
  code keeps it. `migrationStatus` reads the history the same way: a file
  it cannot open, or one that is not a database, is `JD0023` with the
  driver's class (`cantopen`, `corrupt`).
- A run is cancellable: `migrate(target, migrations, { signal,
  deadline })` checks both BETWEEN migrations, between steps and
  between the batches of a data step — never inside a statement, which
  runs to its end — with the deadline read against `options.runtime`'s
  clock. An abort is `JD2080` and a passed deadline `JD2075`; the
  migration in flight rolls back whole (its savepoints, its history
  row), the migrations already committed stand, and a rerun resumes
  from the recorded position. The shadow replay is cancellable at the
  same boundaries. `migrationStatus` refuses a call already cancelled
  or past its deadline before it opens anything.
- **An assertion is classified before it runs, and the classification
  decides what it costs.** One classifier answers for every host — a
  Store, an array, a file — so they cannot disagree about the price:

  | strategy | which assertions | what it costs |
  |---|---|---|
  | provider | a collection `$count` that the existing query planner proves native without a typed intermediate schema, over a database whose text order is code point order (not a UTF-16 SQLite file) | one aggregate result, with no assertion document fetch |
  | per-document | an independent, unwindowed FLWOR over `$[*]`, with the default empty-sequence expectation | one keyset batch; fails at the first violation |
  | fold | `$count`, `$sum`, `$avg`, `$min`, `$max` over a partition-independent operand; sequence EBV of an independent FLWOR | one batch plus fixed accumulator state |
  | fold with bounds | `$distinct` over such an operand with an explicit positive `maxDistinct` | one batch plus unique items under cardinality and byte bounds |
  | materialize | global or positional operands, nested scans, unsupported shapes, or unbounded distinct | the collection under `assertionBounds` |

  Folds feed the operand's sequence items, in original order, into the
  query engine's shared accumulator. Floating-point addition is **not
  associative**: combining batch totals changes answers. The ordered state
  preserves the whole-query result, including singleton arrays, negative
  zero, NaN, mixed-type refusals and Unicode code-point ordering. Sequence
  EBV is checked once across all batches, including an empty source.
  `$[0]`, root-dependent filters and positional bindings never qualify as
  independent merely because they occur inside an aggregate.

  `classifyAssertion(query, { expect, maxDistinct })` exposes the portable
  strategy. `onAssertionPlan(plan)` reports migration, step, collection,
  strategy, shape, reason and bounds before the assertion reads documents;
  Store dry-run query statements also expose strategy and reason. Provider
  promotion reuses the query planner with no assumed typed columns. A
  native count compares text by the SQLite file's BINARY order, which is
  code point order only over UTF-8, so over a UTF-16 file (`migrate` runs
  on one; a store refuses to open it) the `$count` takes its fold and
  reads the documents instead. It used to take the native count there:
  `'Ā' > 'ÿ'` counted no row on a UTF-16le file (the file orders U+0100
  before U+00FF) and `'😀' < '\uFFFD'` one on UTF-16le and UTF-16be alike,
  so an assertion that held refused its migration and one that did not
  let it run. An
  aggregate other than a collection `$count` is not promoted to typed SQL,
  and that is by design: typing it needs a schema for the documents between
  transform steps, which neither the migration's baseline nor its target
  describes, and a schema inferred from either endpoint can be wrong about
  the documents a step has half-transformed — a typed `SUM` over a member a
  step turned from a number into a string would answer where the engine
  refuses. The ordered fold answers what the engine answers in one batch
  plus fixed state, so it runs instead. No intermediate-schema contract is
  planned until a migration needs the SQL speed.

  **A materializing assertion is bounded.** `options.assertionBounds`
  defaults to `{ maxRows: 100000, maxBytes: 67108864 }` and is crossed
  BEFORE the excess is held — the walk stops at the row that would break
  it, refusing `JD2007` (rows) or `JD2076` (bytes) and naming the two
  assertion strategies that are answered in batches instead. `null` on either
  member removes that bound, which a caller must ask for: an unbounded
  read nobody declared is exactly what this classification removes. This
  is a deliberate behavior change — a migration that used to read a very
  large collection whole now refuses until its bound is raised or its
  assertion is rewritten.
- JSLT steps walk the collection in bounded batches
  (`options.batchSize`, default 500) ordered by row identity, report
  progress through `options.onProgress` (`{ migration, collection,
  transformed | derived | asserted }`, one event per batch), and never
  hold the whole collection in memory. A PER-DOCUMENT assertion — a
  FLWOR over `$[*]` whose `$where` and `$return` read only the binding
  — with the default empty expectation walks the same batches and fails
  fast. Other assertions follow the classification table above.
  `batchSize` must be a positive safe integer. `maxDistinct` opts into a
  distinct fold and bounds retained unique items; `maxBytes` applies to
  those items. Duplicates do not consume additional cardinality.
- A transform MUST NOT change a caller-keyed document's key member —
  the key column would go stale; the run refuses (`JD0023`). A stored
  key matches a numeric member only as its canonical text or as the
  spelling SQLite stores for that float (`'7.0'`, `'1.0e+21'`): text that
  merely parses to the number (`'0042'`, `'1e3'`, `'7.00'`) is another
  key, and the run refuses.

### 6.1 Running without a database

(A `host` step needs the transaction a database run gives it: in a
documents-only run it is `JD0025`, before the first document is read.)

A migration's `jslt` and `query` steps act on DOCUMENTS, so they do not
need tables. Two surfaces run them against documents a caller already
holds, sharing one implementation of what a step means with the Store —
the same transform rule, the same key rule, the same classification of
an assertion, the same refusals in the same words.

- `migrateDocuments({ collection: [...] }, migrations, options)` answers
  `{ documents, report }`. The source is REWINDABLE, so every step runs
  over the whole collection before the next begins, exactly as a Store
  runs it. This is what makes its answer — and its refusal, on the same
  step — identical to the Store's for the same documents.
- `streamDocuments({ collection: iterable }, migrations, { write })`
  walks a source that can be read only once, writing each document out
  as it finishes. The input is consumed exactly once and nothing beyond
  one batch is held, so a collection larger than memory still migrates.

These file-only runners accept both 0.1 and 0.2 structural documents; they have
no database history to attest. Both refuse, BEFORE asking for the first document, any step this host
cannot honour (`JD0023`, classified as a failing step's is: `class:
'error'`, not retryable — as is a malformed migration document):

| Step kind | Without a database |
|---|---|
| `jslt`, `query` | runs |
| `ddl`, `sql`, `rebuild`, `derive` | refused by name — no tables to change |

A step naming a collection the caller did not supply is refused the same
way. Nothing is half-applied: a runner without a transaction cannot take
a partial write back, so the whole refusal happens before the first read.

Two limits are the single pass's, and are stated rather than hidden:

- A CROSS-DOCUMENT assertion needs every document at once, which one
  pass does not hold. `streamDocuments` refuses it by name; run that
  collection through `migrateDocuments`, whose source it can re-read.
- When two different steps would each refuse, `migrateDocuments` and the
  Store name the EARLIER step, because each step finishes before the
  next begins. `streamDocuments` carries a batch through every step, so
  it can name the later one. Both refuse, with the same code and the
  same words; only which step is named can differ.

### 6.2 A chain in a store namespace

A target that names a `namespace` (`migrate({ driver, path, namespace },
…)`, MODEL-FORMAT §5.1) runs a **contract-only** chain: it holds only
declared steps, so nothing a reviewer did not get from the planner reaches
the tables of one namespace among several on one SQLite file or in one
PostgreSQL schema.

| Step kind | In a namespace |
|---|---|
| `jslt`, `query` | runs |
| `ddl`, `sql`, `rebuild`, `derive` | runs when it is the planner's own rendering of the document's endpoints |
| `table` | runs when `planTableMigration` renders it again in the namespace, from the definition and options it records |
| an upgrade's `ddl` and `sql` steps | run when `planColumnUpgrade` or `planProgramUpgrade` renders the link again from the namespace's catalog, from the `upgrade` record it holds (§3) |
| `host` | refused, in every document of the chain, and by `adoptMigrationHistory` in the namespace before it records one |

A document's `sql` and `derive` steps must be what `planModelMigration`
renders for its `identity.from` → `identity.to` on the run's dialect, with
the run's `expressions` and the derived-column and R*Tree mapping of the
connection that runs it or the dialect's own — each as many times as it
renders it, `note` aside. Its `ddl` and `rebuild` steps are that rendering,
or text over the endpoints' own tables alone: every statement readable,
every table it names (after `TABLE`, `REFERENCES`, `INTO`, `FROM`, `JOIN`,
`UPDATE`, an index's or a trigger's `ON`, `RENAME TO`) one the endpoints
own or a rebuild's temporary of one, and no engine table among the objects
it names. That is how an earlier release's planner spelled a link — another
column order, a unique index without its member's kind, a join table
without the index over its second key — and such a link runs pending in a
namespace as it does in the default one: a step it does not hold that
today's planner renders is the acceptance's to judge, in both. A `ddl` step
that creates or replaces a rule program's function as an earlier release
spelled it for the endpoints (§3, "Upgrading the programs a table holds")
is that rendering too, and leaves a program the open reports among
`store.earlierPrograms`. The document stays in the default namespace's logical
names; the run executes each statement with every object behind the
namespace's prefix. On PostgreSQL that includes a relation a statement
names as text (`pg_get_serial_sequence('"Post"', …)`, `to_regclass(…)`,
`'"Post"'::regclass`), and each allocation block (`DO`) is rendered again
for the namespace's tables, as it is exactly the one the planner renders
for its key; the rebuilt table's primary key takes `<namespace>__<table>_pkey`.
A schema-qualified name (`"s"."User"`) moves behind the prefix too, and a
rule program a step creates, replaces or drops takes the name the
namespace's open gives it, its table's physical name in it
(`_jaren_rule_4_User_insert` runs as `_jaren_rule_7_a__User_insert`, or the
hash form PostgreSQL's identifier bound needs). A `table` step and a
physical baseline receipt are planned in a namespace on PostgreSQL too,
below. A hand-written `sql` statement, a `ddl` or `rebuild` step that
names a table outside its endpoints' or an engine table, and a document
the planner rendered under options it does not record — a `derived` or
`rtree` mapping other than those two, an upgrade planned from a database's
held definitions without `namespace` (`planColumnUpgrade`,
`planProgramUpgrade`) — are refused. An upgrade planned with `namespace`
records what it was planned from (§3, "Upgrading the definitions a
namespace's tables hold"): its record is checked — its planner, its model's
identity at both endpoints, its options — and so are its steps, `ddl` and
`sql` alone; then, when the run reaches it, the planner renders it again
from the namespace's catalog, and it runs only where that is the link.
Each refusal is `JD0021`, before any step runs on the shadow or the
database, naming the migration, the step and its kind, and ending with the
rule: *in a namespace a chain holds only declared steps: the planner's own
sql and derive steps for each document's endpoints (identity.from ->
identity.to), ddl and rebuild steps over those endpoints' own tables (as
any release's planner spelled them), table steps planTableMigration
renders again in the namespace, upgrades planColumnUpgrade and
planProgramUpgrade render again in the namespace, and jslt and query steps;
host steps, hand-written sql or table steps, and a physical plan's
hand-written steps are refused*.

Endpoints that hold a physical layout (MODEL-FORMAT §12) are planned by
no `ddl`, `sql`, `rebuild` or `derive` step: the planner renders none for
them and leaves a changed layout to a guarded `table` step, so such a
step in their document is refused as hand-written. A `table` step in a
namespace is planned there: `planTableMigration(connection, definition, {
id, allowRebuild, copy, dropColumns, dropObjects, namespace })` reads the
namespace's own objects under their logical names — its `source`, its
`after`, its `table` and its rebuild temporary name no namespace — and
records the `definition` and the options it was planned from in the plan,
under its checksum, so two namespaces holding the same table plan the same
step. A pending document's table step is admitted when it records them,
names only logical names and plans a table the document's endpoints map;
otherwise it is refused before anything runs (`step 0 (table) was not
planned in the namespace: …`). A namespace's first link may start from a
model that declares nothing (`{ $model: '0.1' }`), which maps no table, and
create every table its target maps by table steps: each plan's `source` is
the namespace as the steps before it leave it, so the steps are planned in
order on a file whose namespace starts as the target's does, each applied
there (`applyTableMigration(connection, plan, { namespace })`) before the
next is planned, and the link is `planPhysicalMigration` over an empty
namespace with those steps and no disposition. A later link's
`planPhysicalMigration` inventories what the namespace then holds, so it
names a disposition for every object there (`preserve` for each it leaves
as it is), or `scope: { tables }` limits the inventory to the tables its
steps touch and their indexes and triggers. Before the step runs, on the
primary, it is planned again from what it records over the source the namespace holds,
and runs only when that is the step exactly: a statement added, left out
or changed, even under a checksum sealed again, is refused (`JD0021`,
`step 0 (table) is not what planTableMigration renders for its definition
and options (its finish differs)`) and the link rolls back whole. The run
then executes the plan's statements, its rebuild temporary and its
`finish` behind the namespace's prefix, and checks its source and its
`after` against the namespace's objects under their logical names. A
rebuild creates the objects it preserves again from their logical text,
in which a column qualified by one of the namespace's tables (`"a__item".id`)
would name the default namespace's: planning such a rebuild is refused,
naming the object and the qualifier, until the object is spelled without
it. The shadow replays the admitted plan as it stands.

A physical plan with steps runs in a namespace the same way:
`planPhysicalMigration(connection, from, to, { id, steps, dispositions,
scope, physicalTarget, namespace })`, its steps such `table` steps (and
`jslt` or `query` ones), plans the same document in every namespace; its
source and preserved objects are compared with the namespace's before and
after the steps, and its saved target under the namespace's logical names,
as the zero-step receipt below is.

The identity holds each model as canonical text — members sorted, rename
hints dropped — while the planner renders declaration order (an entity's
columns) and plans a rename from its hint. So the check rebuilds the
planner's input from the document: an `ALTER TABLE "a" RENAME TO "b"` it
holds from a table the from-model declares to one the to-model declares
gives `b` its `x-rename` back, collections and entities take the order the
document first names them in, and an entity's members the order of the
statement over its table that names the most of them (its `CREATE`, or a
rule program that compares every column), the canonical order being tried
too. Neither changes the identity; what it plans must still equal the
document, so a member order neither restores is refused, never let through. The steps are
compared as a whole set, not in order: the shadow replay and the model
acceptance after each link check what the order produces.

The rule reads **pending** documents. An applied one is bound to its
receipt (§5) and is not rendered again, so a release whose planner spells
a statement differently never refuses a chain already run. A pending one
may have been planned several releases ago, on a database that fell
behind, and planning it again is no way out while another database holds
its receipt; so the planner keeps rendering every link an earlier release
planned exactly as it was planned. Chains release 0.240.0 planned for
SQLite and PostgreSQL — collections and indexes; entities through a
retyped column, a many-to-many relation, database rules added, changed
and dropped, and an automatic key — are rendered so by every release and
run pending in a namespace and in the default one
([earlier-release plans](../../../test/db/earlier-release-plans.test.js)).
A release that changes how a step is spelled keeps the earlier spelling a
namespace runs, as a rule program's earlier spellings are kept. A zero-step
baseline (`planModelMigration(model, model)`, `steps: []`) passes it as
it stands, and the chain after it is the namespace's history.

So does the zero-step **physical** baseline receipt of "Adopting history
on an existing populated schema", which adopts a namespace's hand-spelled
tables (physical layouts, MODEL-FORMAT §12) as they stand:
`planPhysicalMigration(connection, model, model, { id, steps: [],
dispositions, physicalTarget, scope, namespace })` inventories the
namespace's own objects under their logical names — `scope.tables`, the
source, the disposition keys and the target name `item`, never
`<namespace>__item` — so the document and its checksum name no
namespace, and two namespaces holding the same tables plan the same
document. `migrate` and `migrationStatus` with the namespace as their
target compare that source and target with what the namespace holds,
object by logical name: an older shape is still refused before anything
is recorded (`JD0020`, naming the object, `index:item_name is missing`),
and once applied the status reads `drift: null` and `upToDate: true`. The
text of each object is compared as SQLite keeps it, with one rule for the
names a namespace moved: where the text names one of the namespace's
tables, indexes, triggers or views (after `TABLE`, `INDEX`, `TRIGGER`,
`VIEW`, `INTO`, `FROM`, `JOIN`, `UPDATE`, `REFERENCES`, an index's or a
trigger's own `ON`, and a FROM list's comma) or qualifies a column with
one, a held name behind the prefix and a saved name of the same logical
name are one name, quoted or bare, ASCII case folded. That is what
SQLite's own `ALTER TABLE item RENAME TO "a__item"` leaves — every
reference rewritten, double-quoted — and what creating an index or a
trigger again behind the prefix in the host's own spelling leaves, so a
receipt reviewed before the move also runs after it. Nothing else is
relaxed: a held name outside the namespace is never a saved name of its
own, a column keeps its spelling, and an index or trigger of the
namespace's table still named without the prefix is no object of the
namespace (`index:item_name of table 'item' is not named behind namespace
'a' ('a__item_name')`). Planning refuses (`JD0021`) a source it cannot
read under logical names: such an object, and text naming an object
outside the namespace. A later change to such a model runs in the
namespace as a guarded `table` step or a physical plan of such steps,
above; a `host` step stays refused there (`JD0021`). A table the store
owns in a namespace takes an upgrade of its held definitions planned in that
namespace (`planColumnUpgrade`, `planProgramUpgrade` with `namespace`, §3),
which a run renders again from the namespace's catalog; a file an earlier
release wrote may also take those upgrades in its own default namespace
before it moves into a namespace (§6.3).

On PostgreSQL the inventory is the schema's native catalog (§10), read
for the namespace's objects under their logical names: its tables and
views, each object of theirs, the functions and sequences behind the
prefix, and the rule programs the store installs on its tables, named as
the logical table names them. Every place the catalog spells a name is
read so — the object's own name and its table, an index's, a view's or a
function's text however PostgreSQL quotes or qualifies the name (a
function's body included), a relation a string cast to `regclass` names
(`nextval('"item_id_seq"'::regclass)`), a foreign key's table, a
sequence's table, a trigger's function, and the identities in each
dependency row — a name keeping its quoting. An object is compared
exactly, as in the default namespace, and a namespace's inventory is the
default namespace's of the same objects, the schema itself aside, except
a name PostgreSQL cut at its identifier bound from the longer physical
name. Planning refuses (`JD0021`) an index or sequence of the namespace's
table named without the prefix, two objects one logical name would name,
and a name behind the prefix the read leaves where no object of the
namespace is named. `readSchema(connection, options, namespace)` returns
that inventory as its `catalog`, so a host reviews a native `table`
step's target in the namespace: it runs the statement behind the prefix
once, reads the catalog, and rolls back. The plan's statements name the
logical tables quoted (`ALTER TABLE "item" ADD COLUMN …`) and run behind
the prefix; `planTableMigration(connection, target, { id, table,
statements, dispositions, assertions, namespace })` records the target
and its options, a run in any namespace plans it again over its own
source, and `applyTableMigration(connection, plan, { namespace })` runs it
directly. Such a plan runs only in a namespace: applied without one it is
refused before it reads anything, since the default namespace of a shared
file may hold tables by the same logical names. A plan made outside a
namespace and applied in one is refused where the namespace's source
differs, the message naming the cause.

For a native table step that installs a PostgreSQL rule, include both
statements from `planInvariants` and review the complete catalog. The dry run
and the application name each function and trigger after its physical table,
including the event suffix when checking PostgreSQL's identifier limit.
The namespace can change the order of the catalog rows when a name becomes
a hash. Target acceptance compares each object under its logical key.

Adding a rule to an existing table requires a new migration. Preserve the
objects already in the source and verify existing rows before relying on
the rule. A pair installed by an earlier native table step may have the
namespace prefix on the logical program name. The catalog refuses that
pair (`JD0021`) and reports the expected name. Review the function body and
trigger binding before explicitly renaming both in one transaction. Reopen
the store to verify the result. Replaying a completed plan does not repair
an existing pair.

### 6.3 Moving a file into a namespace

`moveIntoNamespace(source, target, { namespace, migration, baseline,
model?, backupPath?, … })` brings a product's standalone SQLite file
(`source`, `{ driver, path }`) into one namespace of a shared file
(`target`), and `dropNamespace(target, namespace)` undoes it. Both are
exported from `@jarenjs/db` and run on both engines: on PostgreSQL the
source and the target are two schemas of one database, each `{ driver }`
(below). `migration` is the zero-step
baseline document the namespace's history starts with —
`planModelMigration(model, model)` for a product the planner renders, the
zero-step physical receipt (§6.2) for hand-spelled tables, reviewed on the
source before the move — and `baseline` the model the source holds
(`model` defaults to it). `shadow`, `shadowDriver`, `physicalTarget`,
`expressions`, `registerFunctions`, `compileSchema` and `runtime` are
passed to the run that records it; a physical receipt runs with `shadow:
false`.

The source's main file is never written. A move:

1. refuses a namespace that already holds any object in the target, its
   history among them, and a source whose owner lease a store still holds
   (that store would go on writing the source after the copy) (`JD0021`),
   and a target on which the namespace has a live owner lease of its own
   (`scope: 'namespace'`; `JD2061`, busy and retryable, its `leases` naming
   it), read before the occupied check — the namespace's lease table with
   no live row is not an object it holds — and again inside the target's
   transaction at step 5, so an owner that opened meanwhile refuses the
   move there; the database lease and another namespace's lease do not
   refuse it;
2. copies the source through the driver's online backup into a kept backup
   (`backupPath`, `<source>.before-move-<epoch ms>.db` by default; a path
   that exists is refused), and that backup into a working copy beside the
   target;
3. on the working copy, with foreign keys and legacy renames off and the
   engine's functions and the host's (`registerFunctions`) registered,
   renames every table to `<namespace>__<name>` with SQLite's own `ALTER TABLE …
   RENAME TO`, which rewrites every reference to it — foreign keys, trigger
   bodies, views — so no text of the source is rewritten; each index,
   trigger and view is created again under `<namespace>__<name>` with only
   its own name changed. The change log and its state, the job queue, its
   checkpoints and schedules and the replication tables are carried; the
   migration history and its identity (which the baseline replaces) and
   the owner lease (the database's, or a namespace's own) are dropped;
4. records `migration` on the working copy under the namespace, so a
   source that does not hold its baseline is refused (`JD0020`) before the
   target is touched;
5. copies the working copy into the target in one immediate transaction
   with foreign keys off: the tables (a virtual table by its `CREATE
   VIRTUAL TABLE`, its shadow tables with it), their rows (the rowid kept,
   generated columns left to SQLite) and their `sqlite_sequence` rows,
   then the indexes, then the views and triggers, so no trigger fires on
   the copy. Before the commit each table's foreign keys are checked and
   each object's text (a virtual table's shadow tables by their presence:
   the module spells them) and each table's row count compared with the
   working copy's; any difference rolls the whole transaction back
   (`JD0023`);
6. reads the namespace's status: one that is not up to date or reads drift
   drops the namespace again (`JD0023`).

A refused or failed move leaves the target as it was and removes its
backup and working copy. A failure that is none of these refusals — a
source that cannot be opened, a statement the target refuses — is
`JD0023` naming what the move was doing, classified as the driver's
failure (`class`, `retryable`, the driver's error as `cause`). The answer
is a report as data: each table's rows in the source and the target, each object renamed, the engine tables
carried, dropped and recorded, the backup's path and the baseline's id.
The product's own open-and-read check after the move is the product's; on
its failure `dropNamespace` restores the target. A source a writer holds
open is copied with the rows its write-ahead log holds, and neither its
file nor its log is written; reading a WAL-mode source no writer holds
may leave its empty log and its index beside it, as any reader does, and
so may the kept backup, which the move reads to make the working copy.
The target file is created when it does not exist, and a refused or
failed move removes that file again while it holds no object; a target
that was there stays, empty or not.

A source is refused (`JD0021`) where SQLite cannot rename it: an object
already named in a namespace's form (`x__name`), a view or trigger whose
text names a view or an index (SQLite renames tables only, so a view that
reads another view, a trigger `INSTEAD OF` one or an `INDEXED BY` would
keep the old name), and a virtual table of a module other than `rtree`
and `fts5`, or a contentless `fts5` table, whose rows read back without
their text. A document that runs steps is refused too (`JD0021`): a move records
a baseline and runs nothing.

On PostgreSQL `moveIntoNamespace({ driver }, { driver }, options)` moves
the store in the source driver's schema into a namespace of the target
driver's schema, in the same database (two databases, or one schema for
both, are refused, `JD0021`). There is no backup and no working copy: the
source is never written, and the copy is one transaction. A move:

1. takes the source's owner lock without waiting and holds it to the end,
   so a store holding it is refused (`JD0021`), and refuses a namespace
   that already holds an object in the target, and a target schema in which
   a session holds the namespace's own owner lock (`JD2061`, read inside
   the target's transaction at step 2 by the lock's key, so a namespace
   with no table yet is found too); the schema's owner lock does not refuse
   it;
2. in one transaction on the target, at REPEATABLE READ so every read of
   the source sees one snapshot, takes the migration lock of both schemas
   without waiting — a migration running on either is refused (`JD0021`),
   since the snapshot is taken before any wait would end — and reads the
   source's catalog;
3. creates each object again behind the namespace's prefix: the
   sequences, the tables (each column's type, storage, compression,
   collation, default, identity, generation and `NOT NULL`), then the rows, the sequences'
   positions, the constraints (keys, checks, then foreign keys), the
   indexes, the functions and last the triggers, so no rule fires on the
   copy. A rule program takes the name the store gives it after its
   physical table (`ruleProgramName`, hashed where the name would pass
   the identifier limit). A name PostgreSQL chose after the table's (its
   key's `_pkey`, a column's `_check`, `_key`, `_fkey` or `_excl`, the
   `_seq` of a sequence a column owns), or the store did (a key column's
   `_jaren_key` CHECK), is chosen again after the table's name in the
   namespace, as an open there chooses it: where the name would pass 63
   bytes PostgreSQL shortens the longer of the table's and the columns'
   parts and keeps the suffix. An index the store named after its table
   (`<table>_<name>`) is named after the table's name in the namespace, as
   an open there names it: where `<namespace>__<table>_<name>` passes 63
   bytes, clipped beside a hash of it whole, with the name it was shortened
   from recorded as its comment. Every other name is
   `<namespace>__<name>`, cut as PostgreSQL cuts a name past 63 bytes, as
   a store opened in the namespace names it. A name is replaced where it stands: an index's, a
   trigger's and a foreign key's by its place in the statement, a
   relation a string cast to `regclass` names, and, in a function's body,
   a word naming one of the source's relations (not after a `.`). The
   history, its identity, the owner lease and the migration notice are not
   carried;
4. before the commit compares the namespace's catalog, read under its
   logical names, with the source's, and each table's rows with its
   source's; any difference rolls the transaction back (`JD0023`, the
   difference named);
5. records `migration` in the namespace (`JD0020` for a source not at its
   baseline) and reads its status; a failure there drops the namespace
   again (`JD0023`).

A source is refused (`JD0021`) where a move would not carry it whole: a
view, a partitioned, inherited or foreign table, row-level security or a
policy, a type declared in the source schema, an extension's function in
it, a function that sets a search path naming it, and a function body
naming a relation that is also a column's name, which nothing tells
apart. A privilege granted on a source object is not carried: the
comparison names the object and rolls the copy back (`JD0023`); grant it
again after a move of the source without it. A store with database rules plans its baseline with the target's
dialect (`postgresDialect({ searchPath })`), and a move records it with
`shadow: false` or a `shadowDriver`; without either the call is a
`TypeError` before anything is read. Each statement of the copy runs
under the target driver's statement deadline (`statementTimeoutMs`): a
table whose rows, keys or indexes take longer than it to copy and build
needs a target driver with a longer one. The report's
`backupPath` is `null`; `renamed` lists sequences, tables, constraints,
indexes, functions and triggers.

`dropNamespace(target, namespace)` drops every object whose name is the
namespace's (`<namespace>__…`, its bookkeeping and history included) in
one immediate transaction with foreign keys off, and answers each as
`type:name`, the namespace's owner lease table (`<namespace>___jaren_owner`)
among them. It never touches another namespace's object or the default
namespace's, and it is refused `JD2061` (busy, retryable, nothing dropped)
while the namespace's owner lease is live: its store still writes there. On
PostgreSQL a session holding the namespace's owner lock refuses it so, found
by the lock's key even before the namespace holds a table. SQLite's own `sqlite_sequence` table
stays, without the namespace's rows. A call without a namespace is a
`TypeError`: the default namespace is never dropped.

On PostgreSQL `target` is `{ driver }`, the store's schema its driver's.
The drop runs in one transaction under the migration lock and drops every
table, view, sequence, index, type and function named behind the
namespace's prefix, and the rule programs its tables' triggers call:
those are named after the physical table, by its hash where the name
would pass the identifier limit, so the drop finds them through their
triggers, or by name where a trigger is already gone. Indexes,
constraints, triggers and owned sequences go with their tables. Nothing
is dropped with CASCADE: an object outside the namespace that depends on
one of its objects (a view, a foreign key, a trigger) makes PostgreSQL
refuse, and the drop answers `JD0023` with nothing dropped. A second drop
of the same namespace drops nothing.

### 6.4 One chain on both engines

A product that runs one model on SQLite and on PostgreSQL keeps one chain
of models and a document per dialect for each link. A document holds the
SQL its dialect applies, and a database's receipt is that text's
checksum, so the text a run applies is the text a person reviewed;
nothing is rendered at apply time. Every planned document carries its two
models (`identity.from` and `identity.to`, each model's canonical text),
and `id`, `from`, `to` and `identity` read alike on both dialects: they
name the link, not its SQL. A link's twin is therefore planned from the
same two models, and two chains whose links agree on those four fields
connect the same models link by link.

```js
import { renderMigrationChain, compareMigrationChains, sqliteDialect } from '@jarenjs/db';
import { postgresDialect } from '@jarenjs/db/postgres';

const { documents, differs } = renderMigrationChain(sqliteChain, {
  source: sqliteDialect, target: postgresDialect({ searchPath: 'app' }),
  transforms: settledOnPostgres,       // { '0001-…': the statement that settles its draft there }
});
compareMigrationChains(sqliteChain, documents); // [] — each link connects the same two models
```

`renderMigrationChain(documents, { source, target, transforms?, supplied?,
expressions?, derived? })` plans each link on `target`, from the two models
its identity carries, as the planner renders it there today. What an author
decided in a draft's place goes with it: the link's `jslt` and `host` steps
are carried as its transform (`planModelMigration`'s `transform`, §3), and
`transforms` names, by link id, what settles that link's drafts on
`target` instead — a transform in the target's dialect, an `sql` step
among them, or `null` where every stored document already validates and the
drafts go. A link whose source settled a draft by a statement, with no
entry for it, is refused `JD0021` by its id: SQL is one dialect's, so a
statement both engines accept is written in both. A link whose source
deleted its draft deletes it on `target` too. `supplied` holds whole twins
instead, matched by `id` and refused unless they name the same `from`, `to`
and `identity`.

A link the planner plans no form of from its two models needs a twin: a
changed column layout (a host plans it with `planTableMigration` or
`planPhysicalMigration`, on either engine), a link with no `identity`, a
draft settled by a statement. The render reads every link first and refuses
once (`JD0021`), naming each link that needs a twin, so one run lists every
twin to supply. For a SQLite table definition, `draftPostgresTable` (from
`@jarenjs/db/postgres`) drafts the PostgreSQL DDL a twin's reviewed steps
start from (POSTGRESQL.md).

The source document's other steps are never re-derived to be accepted: a
document an earlier release planned, spelled otherwise (another step order,
another column order), renders its twin as any other. `differs` names, per
link, the source steps today's planner does not render on `source` from the
link's endpoints with what it carries — an older spelling, or a
hand-written step the twin does not hold — for a person to review; the
answer is `{ documents, rendered, supplied, differs }`. A PostgreSQL
document names its schema only where a rule program is qualified (an
entity invariant enforced by the database), so a chain with one runs on
databases that keep the schema it was rendered for; a store namespace
changes nothing, since documents are logical (§6.2).

A twin is rendered while no store has applied it. Once one has, it is
frozen as every applied document is — its receipt is its checksum — and a
later release's planner, which may spell a statement otherwise, renders
only the links no store holds yet.

At the command line, `jaren-db render --migrations <dir> --driver <module>
--out <dir>` renders a SQLite chain for the PostgreSQL dialect of the
`--driver` module's driver (`--to-sqlite` the other way), a JSON file per
link under its source file's name, written only where its text changed;
`--transforms <file>` is the map above (a JSON file or a module), and
`--supplied <dir>` the whole twins. Each link in `differs` is printed as a
`review` line. `jaren-db render --migrations <dir> --twins <dir>` compares
two chains and prints a line per difference; exit 1 for a link it cannot
render or chains that are not twins.

`compareMigrationChains(a, b)` answers where two chains are not twins: per
link, the first of `id`, `from`, `to` and `identity` that differs, or
`length` for a link one chain lacks. An empty list is the proof a product's
gate can hold: a database at link N on either engine is at the same model.
Each engine's `migrationStatus(target, documents, { model })` then reports
no drift where its database reached that model.

### 6.5 Copying a store to another engine

`transferStore(source, target, { model, namespace?, expressions?,
registerFunctions?, batchSize? })`, exported from `@jarenjs/db`, copies the
rows of one store namespace from one engine to the other — SQLite to
PostgreSQL or back, or between two databases of one engine. Each side is a
SQLite file (`{ driver, path, busyTimeout? }`) or a PostgreSQL store's
schema (`{ driver }`, the driver naming the schema). `namespace` is the
store namespace copied, the default namespace when absent; only the copied
namespace's tables need be empty on the target.

`namespace` may also be `{ from, to }`: the source's rows are read under
`from` and written under `to`, each a namespace or `null` for the default
namespace, in the same one snapshot and one target transaction. An
application's own file, its default namespace, is copied into a namespace of
a shared file by `{ from: null, to: 'stock' }`. A plain namespace is the
same on both sides, as `{ from: 'stock', to: 'stock' }` is. The target is
opened and migrated beforehand under `to`; every check below reads the
source under `from` and the target under `to`. Tables pair by the names the
model gives them, so a row hashes alike under either namespace. A
`{ from, to }` of another form — a member missing, `undefined` or unknown, a
namespace outside the grammar — is a `TypeError`, before either side is
opened. The source and the target are two databases whichever namespaces
the copy names: a copy within one file or one schema is refused.

A database that holds several store namespaces — a default store and one per
product, in one SQLite file or one PostgreSQL schema — is copied in ONE call
by its list form, `transferStore(source, target, { stores: [{ model,
namespace?, expressions?, registerFunctions? }, …], batchSize? })`: each
entry is one namespace at its own model, migrated on its own chain on each
side. Every namespace is read in the one source snapshot and written in the
one target transaction, every check below is made for every namespace before
the first row is written, and every namespace is read back before the
commit, so a refusal in any namespace leaves none of them written. Each
target namespace is written by one entry (the default namespace by an entry
without `namespace`, or with `to: null`), and a store's options are given in
its entry: a call giving `stores` beside `model`, `namespace`, `expressions`
or `registerFunctions` is refused, as is an empty list or two entries
writing one namespace — a `TypeError`, before either side is opened. Two
entries may read one source namespace into two target namespaces. The single form is the list form's case of one
store, and answers that store's report alone.

**What the host does first.** The target is opened as a store of `model` on
its own engine (with `jobs`, so the queue's tables exist; where the source
holds schedules, the target store writes one schedule and unschedules it,
since a store's first schedule creates their table) and migrated on its own
chain — the twin
the planner renders for that engine (§6.4), or a zero-step baseline
`planModelMigration(model, model)`. The target's tables, indexes, rule
programs and migration history are therefore its own; a transfer copies
rows only, and never the source's history, whose checksums are the source
engine's. Writers to the source are stopped: the source is read in one
snapshot, and a write after it is not carried. A copy is refused `JD2061`
(busy, retryable, its `leases` naming each) while a namespace it reads on
the source (`from`) or writes on the target (`to`) holds an owner lease of
its own (`scope: 'namespace'`, MODEL-FORMAT §5.1), read again inside the
target's write
transaction; the database lease and another namespace's lease do not
refuse it, and a scan (`target` `null`) writes nothing and is never
refused.

**What is checked before anything is written** (each refusal `JD0029`; in
the list form, for every namespace, and a refusal names the namespace it
stands in):

- each side's history ends at `model`: its last row's `to` fingerprint is
  the model's, and where the side keeps exact authority (§5) its last
  receipt's document ends at the model exactly — a 0.2 document's
  `identity.to`, or an adopted legacy prefix's model. A side with no history
  is refused. Each side's tables then hold the shape `model` plans there,
  compared as a status read compares them (§12);
- each entity the model maps to the application's own table (a physical
  layout, MODEL-FORMAT §12) maps to a table, not a view: a view's rows live in
  the tables it reads. The target holds that table, created by its own chain
  (a transfer never creates it, nor a column of it), with every column the
  layout declares; and every column the layout does not declare takes a value
  of its own there — a NOT NULL one has a default, an identity or a generated
  expression. A table or column the target lacks is named;
- the source's replication tables hold no rows (each named): they name the
  source's own rows to another store, which a copy cannot carry. The change
  log is not carried either, but it does not refuse the copy: it feeds the
  source's own live queries and readers, and a retained log never drains, so
  it is listed in the report as not carried with its row count. A host whose
  readers must not miss a change reads that count before it switches over;
  the target's live queries start from their own snapshot. The change log's
  state, the history, its identity, the owner lease and the migration notice
  are left behind and listed in the report as not carried as well;
- every table the target's store owns, the job tables among them, holds no
  rows, and the target holds each job table whose rows the source has;
- no value is one the target cannot hold as read (below).

**The copy.** The source is never written: a SQLite file opens read-only (a
reader of a WAL file may leave an empty log and its index beside it, as any
reader does; no page changes), and a PostgreSQL schema is read in one
REPEATABLE READ transaction. Inside that one snapshot the source is read
three times, a window of `batchSize` rows (1000 by default) at a time, in the
order of its row identity — `rowid` on SQLite, by a seek; `rid` on
PostgreSQL, through one cursor — so a large store streams without being held
in memory:

1. every row is counted, hashed and scanned. A value the target cannot hold
   refuses the call here, before the target is touched;
2. every table — of every namespace, in the list form — is copied into the
   target in ONE transaction (immediate on SQLite), in multi-row inserts. Tables are mapped by the model, never by a
   catalog scan: each collection, each owned entity and each join table as
   the open plans it on each engine, each physical layout's table, then the
   job queue, its checkpoints and its schedules. Entity tables, a physical
   layout's among them, go after the tables their foreign keys (a physical
   table's as the source's catalog holds them) and their rules'
   `$exists-row` name, and foreign keys are checked once every
   row is in (`SET CONSTRAINTS ALL DEFERRED`, then `IMMEDIATE` before the
   checks below, on PostgreSQL; `PRAGMA defer_foreign_keys` and
   `foreign_key_check` on SQLite);
3. the target is read back inside its transaction and hashed again; a table
   whose rows or hash differ from the source's rolls the whole copy back,
   every namespace's rows with it.

The transfer's own refusals are `JD0029`; a failure the target's engine
raises while the rows go in (a rule's `JD2096`, below; a driver's) keeps its
own code. Either way the target transaction rolls back and the target is as
it was. The target's own triggers on the tables the copy fills run for every
copied row: one that writes another table the copy fills writes rows the
source's copy then brings again, and fails it. A failed copy into a target
that holds such triggers names each of them in its `JD0029`, so create a
trigger of that kind after the transfer. On PostgreSQL every statement runs under the driver's
`statementTimeoutMs` (30 s by default) — the first window of a table sorts
it by `rid` — and a window's rows under its `allMaxBytes` (16 MiB): for a
large store, raise the first and choose a `batchSize` whose window of
documents fits the second.

A table's copied columns are the stored data columns both engines' plans
declare: a collection's key and document, an entity's member columns, its
foreign keys and its document, a join table's two keys, a job table's
columns. A physical layout's table (kind `physical` in the report, named by
its table) is copied by the columns the layout declares and no other, mapped
by member and ordered by its key columns: a column the layout does not
declare is neither read nor written, so it takes the target's default, and
neither its values nor the hash depend on it. Each value is read as the
source's store reads it, decoded by its column's codec (MODEL-FORMAT §12) to
the value the entity answers, and encoded by the same codec as the target's
store writes it — an `epoch-ms` stays the instant it names, a `blob-hex` the
bytes, a `decimal` or `bigint` the exact text, a `boolean` true or false —
and its row is hashed as those decoded values, so both engines hash it
alike. A value the codec does not read refuses the copy, naming the table,
the key and the column. A document is copied as the JSON text the source holds (SQLite's
`json(doc)` written `jsonb(?)`; PostgreSQL's `doc::text` written
`$n::jsonb`); a boolean is 1 or 0 on both; bytes pass as bytes. A table that
holds a data column on one side only — one an earlier release created — is
refused, naming the column.

**What the target makes itself.** PostgreSQL's `rid` is allocated afresh, in
the source's row order, so insertion order is kept. Generated columns, SQLite's
container keys and R\*Tree rows are made by the target's own definitions and
triggers as the rows go in. A derived column the target stores where the
source computes it (a `bbox` or `geohash` column, stored on PostgreSQL) is
computed from the document as the store's own write computes it. A key the
database allocates (an integer-identity collection's, an entity's `auto`
key, a physical layout's single integer key the database allocates) goes on
above the highest copied key: on PostgreSQL its sequence — a serial or
identity column's — is advanced past it; SQLite allocates past the highest
key itself. Between two SQLite files a physical table declared `AUTOINCREMENT`
also keeps the source's counter where it lies past the highest copied key,
so a key the source handed out and deleted is not handed out again. Otherwise
a sequence's position is not carried, only advanced; so a key PostgreSQL had
handed out and its row since deleted may be handed out again on SQLite.
On PostgreSQL a physical table's identity column `GENERATED ALWAYS` takes the
copied key (`OVERRIDING SYSTEM VALUE`).

A rule's insert program (MODEL-FORMAT §13) fires on each copied row, judging
it against the rows already copied: a rule that held when its row was written
but does not hold on the whole data refuses the copy, rolled back. A rule that
reads another entity's row (`$exists-row`) finds it, since that table is
copied first.

**Jobs.** Every job row is carried as it stands: pending, done, failed,
dead and cancelled jobs with their `last_error`, their results, their
checkpoints, and each schedule. A job
that was claimed when the source was last written is carried leased: its
lease expires on the target and the job is claimed again — at least once,
as a lease that expires anywhere is (JOBS-FORMAT).

**Values the target cannot hold.** Scanned on a SQLite source copied to
PostgreSQL, or scanned alone:

- `nul-character` — U+0000 in any string: a text column, a document's string
  or member name. PostgreSQL's `text` refuses the byte, `jsonb` the escape;
- `lone-surrogate` — an unpaired surrogate in a document (a store keeps it as
  its JSON escape, SQLite holds that text), which `jsonb` refuses.

On a PostgreSQL source, `rounded-integer` — a `numeric` column's integer a
double does not hold — is refused on every target, since the copy reads it
as the double nearest to it. A copy refused here carries the scan's report as
the error's `report`.

**The report** is a record a host stores and compares, naming tables only —
never a path, a URL or an address:

```json
{
  "format": "jaren-transfer-report",
  "version": 1,
  "from": { "dialect": "sqlite" },
  "to": { "dialect": "postgres" },
  "namespace": null,
  "scanned": false,
  "tables": [
    { "table": "items", "kind": "collection", "rows": 2, "hash": "0f3a9c0d2b7e4a51c6d8e9f0a1b2c3d4" },
    { "table": "_jaren_jobs", "kind": "jobs", "rows": 3, "hash": "5e1d2c3b4a5f6e7d8c9b0a1f2e3d4c5b" }
  ],
  "notCarried": [{ "table": "_jaren_migrations", "kind": "history", "rows": 1 }],
  "refused": [],
  "refusedCount": 0
}
```

`kind` is `collection`, `entity`, `join`, `jobs`, `job-checkpoints` or
`job-schedules`, and a table is named as the model names it (an engine
table by its unprefixed name; in `notCarried`, a store namespace's own owner
lease table, listed beside `_jaren_owner` where the source holds one, by its
full name `<namespace>___jaren_owner`). `notCarried` names the source's
tables, under `from`.

`namespace` is the one namespace both sides stand in, `null` for the default
namespace, in a report of `version` 1. A copy from one namespace into
another answers `version` 2, whose one difference is `namespace`: `{ "from":
null, "to": "stock" }`, each `null` for the default namespace. A reader of
version 1 refuses it rather than take one namespace for both sides. A scan
given `{ from, to }` answers the same report with `to: null`, so a scan
before a copy equals the copy's report but for `to` and `scanned`. A table's `hash` is 32 hex digits: the sum,
modulo 2^128, of the first 128 bits of the SHA-256 of each row's data as
canonical JSON (its columns by name, a document parsed), so it does not
depend on the order rows are read in, and the same data hashes alike on
either engine — a copy's tables equal a scan of its target under `to`, and a store
written the same way on each engine scans alike. Derived columns, the row
identity and what the target makes itself are not hashed. A scan (a `null`
target) answers the same report with `to: null` and `scanned: true`, its
`refused` naming up to 1000 values (`table`, `key`, `column`, a JSON Pointer
`path` into the column's document, `reason`) and `refusedCount` all of
them.

The list form answers a report of a format of its own, so a reader of one
store's report never takes it for one. `stores` holds each namespace's
report, in the order the entries were given, each the record above — the
same record a call for that namespace alone answers:

```json
{
  "format": "jaren-transfer-stores-report",
  "version": 1,
  "from": { "dialect": "sqlite" },
  "to": { "dialect": "postgres" },
  "scanned": false,
  "stores": [
    {
      "format": "jaren-transfer-report", "version": 1,
      "from": { "dialect": "sqlite" }, "to": { "dialect": "postgres" }, "namespace": null, "scanned": false,
      "tables": [{ "table": "items", "kind": "collection", "rows": 2, "hash": "0f3a9c0d2b7e4a51c6d8e9f0a1b2c3d4" }],
      "notCarried": [{ "table": "_jaren_migrations", "kind": "history", "rows": 1 }], "refused": [], "refusedCount": 0
    },
    {
      "format": "jaren-transfer-report", "version": 1,
      "from": { "dialect": "sqlite" }, "to": { "dialect": "postgres" }, "namespace": "shop", "scanned": false,
      "tables": [{ "table": "orders", "kind": "collection", "rows": 2, "hash": "7c2e4b1a9d3f5e6c8b0a1d2e3f4a5b6c" }],
      "notCarried": [{ "table": "_jaren_migrations", "kind": "history", "rows": 1 }], "refused": [], "refusedCount": 0
    }
  ]
}
```

A scan of the list (a `null` target) answers it with `to: null` and
`scanned: true`. The list report stays `version` 1 when an entry copies one
namespace into another: each entry is a record of its own format and
version, version 2 where its namespace changes. A list copy refused for a value the target cannot hold
carries this list report as the error's `report`: each namespace's `refused`
and `refusedCount` stand in its own entry.

## 7. Non-goals

- **Down migrations are not shipped.** A JSLT transform is not
  generally invertible, and a reverse step that silently loses data is
  worse than a restore from backup. The recommended path: branch the
  shape (a new collection or a new store), migrate forward, drop the
  old collection once verified. `down` is not planned for this format
  version; if it ever arrives it will be an explicit author-written
  document, never an inferred inverse.
- **Inferred renames.** A diff cannot distinguish a rename from a drop
  plus a create; guessing risks silent data loss. Renames are declared
  with `x-rename`, or they are what they look like.
- **Key-declaration changes** (see §3) — a rebuild, not a migration
  step.

## 8. Error codes

| code | raised when |
|---|---|
| `JD0020` | a baseline, adjacent exact endpoint or supplied final model disagrees |
| `JD0021` | a required data transform is missing, target acceptance fails, stored rows violate an interval the link declares (§6), a PostgreSQL writer scope is not READ COMMITTED, or a chain run in a store namespace holds a step other than declared ones: a host step, an sql or derive step the planner does not render for the document's endpoints, a ddl or rebuild step that names a table outside them or an engine table, or a table step not planned in the namespace or not what `planTableMigration` renders again there, or an upgrade planned in the namespace whose record is malformed or that `planColumnUpgrade` or `planProgramUpgrade` does not render again from the namespace's catalog (§6.2), or a namespace's physical source cannot be read under its logical names (§6.2), or a move into a namespace meets a namespace that holds objects, a source SQLite cannot rename or a document that runs steps (§6.3), or a chain rendered for another dialect holds a link that cannot be planned there, or one whose source settled a draft by a statement with no entry in `transforms`, or a supplied twin names other endpoints (§6.4) |
| `JD0022` | an exact document/receipt or full history observation disagrees, or side authority is missing/partial/unsupported |
| `JD0023` | a migration step failed (classified: `class` and `retryable`, the driver's error as `cause`), or a move into a namespace failed or its copy did not verify, rolled back (§6.3) |
| `JD0024` | a document source or target could not be read or written |
| `JD0025` | a migration host step is unknown, its version differs, or it appears where it cannot run |
| `JD0026` | an atomic migration run on SQLite contains a rebuild link |
| `JD0027` | a physical scope is malformed or names a table the plan does not own |
| `JD0028` | legacy history needs explicit observation/adoption, or newly pending work is 0.1 |
| `JD0029` | a store transfer between engines refused a side whose history does not end at the given model or whose tables do not hold its shape, a physical layout mapped to a view, a source whose replication tables hold rows, a target whose tables hold rows or lack a job table the source's rows need, a target lacking a physical layout's table or one of its declared columns or holding an undeclared NOT NULL column without a default, or a value the target cannot hold; or its copy read back otherwise than the source and was rolled back whole (§6.5) |

These live in the same runtime `DB_CODES` table as the storage codes
(MODEL-FORMAT §7); the union of both documents is proven in sync with
the runtime table by a test. An entry point refuses a malformed call with the
store's option code, `JD0013`: a misspelt option or a malformed control named
in §6, and a list that repeats an id (§5), before any connection is acquired;
a receipt clock the history cannot store (§5), before the run's first link, or
before the receipt of the link it can no longer stamp, which rolls back whole
(the whole chain in an atomic run; in the shadow's replay, before the database
runs any step).
A malformed `batchSize`, `atomic`, `hosts`, `assertionBounds` or runtime
record is still a `TypeError`, as is a target of neither form or a list that
is not an array, and a document that is not a valid migration is `JD0023`.

## 9. Relational changes (entities)

`planModelMigration(fromModel, toModel, { dialect })` extends the §3
planner to models with `entities`. The strategy table is the design;
every row has a test that migrates seeded data (shadow-verified on SQLite), and
the rows that move a value between its column and the document, or change a
key's allocation, have a PostgreSQL twin that reads back the values the SQLite
run keeps, run without the shadow, which a PostgreSQL target replays on a
database of its own
([entity migration tests](../../../test/db/postgres-entity-migration.test.js)):

| Change | Strategy |
|---|---|
| add mapped column (property added, or moved out of the document) | `ALTER TABLE ADD COLUMN` — always nullable (absent reads back absent, MODEL-FORMAT §9.3) — plus a `sql` data step when the property's values already live in the document |
| drop mapped column (property removed, or moved into the document) | fold the column back into the document first (`sql` step) when the property survives — a `NULL` column folds to ABSENT, never to JSON `null`, so §9.3's rule survives the fold, in the rebuild copy too, which names the document once however many columns it folds; drop its index, then `DROP COLUMN` where SQLite's conditions hold, else rebuild |
| change type / enum CHECK / key / epoch flavor | **rebuild** (§10); a type change meets the stored values first: one that the new type cannot hold refuses the migration when it runs (§10) |
| add, drop or change an index (`unique`/`index`/version, an entry of the entity's `indexes`, its `where`) | plain DDL — a changed index (uniqueness, columns or condition) is a `DROP INDEX` then a `CREATE INDEX`; a rebuild (§10) recreates every index with its condition |
| add, drop or change a database rule of a store-owned layout (MODEL-FORMAT §13.4) | its programs as plain DDL: an added program is its `CREATE` (on PostgreSQL its function, then its trigger), a removed one its `DROP` (a trigger before its function), a changed one both, an unchanged one nothing — but on PostgreSQL a changed one whose trigger stays as it is (its function's source alone changed) is replaced by one `CREATE OR REPLACE FUNCTION` at the end of the migration, which takes no table lock, where the table's own work is only its indexes, so no row the link writes meets the program it held. Every `DROP` goes before the table's other steps and every `CREATE` of a table that already exists comes last in the migration, after its transform steps: a renamed or a rebuilt table's programs are dropped before the rename or the rebuild (§10) and created again at the end; a new entity's table is created with its programs. After the programs of a table that already exists, one `sql` step per rule that judges an insert and that the link adds or changes (its insert program's check, read from each stored row) judges the rows the table holds: the first row the rule refuses fails the step (`JD0023`, naming the rule and the row's key) and the migration rolls back whole, as an added unique index fails over a duplicate. On PostgreSQL an `ALTER TABLE … ENABLE TRIGGER` of the insert program's trigger, as it is, goes first: it takes the `SHARE ROW EXCLUSIVE` lock a `CREATE TRIGGER` takes, so where the program's function alone was replaced in place the table's writers too wait until the link commits, and no row they commit escapes both the check and the program, while readers go on. Where the link rebuilds the table or transforms its documents, whose rows it writes while the programs are down, every rule that judges an insert judges them. A rule that judges only updates or deletes judges no row, and neither does one the link leaves as it was on a table it neither rebuilds nor transforms |
| add or drop a relation (foreign-key column, join table) | foreign keys **rebuild** the holder — an inferred foreign-key column the target model no longer declares is folded into the document when the target declares the property, else named in `report.lost` and the plan is destructive; join tables create (with the index over their second key column) and drop directly |
| entity added / dropped | create / `DROP TABLE` (destructive, named), children before parents so no foreign key dangles mid-migration |
| entity renamed | declared with `x-rename` on the target entity — never inferred; join tables renamed mechanically with their endpoints, and the index over a join table's second key column dropped where the table has one (`DROP INDEX IF EXISTS`) and created under the name a fresh build gives it; a join table rebuilt in its endpoint order is indexed after it takes its final name |
| scalar ⇄ JSONB move (`column: "json"` toggled) | the first two rows: `ADD COLUMN` plus a `sql` lift out of the document, or a `sql` fold plus `DROP COLUMN` — a rebuild only where SQLite cannot drop the column in place. A value keeps its JSON type on both engines: a fold writes the column's JSON value (on PostgreSQL `to_jsonb` of a number or a text, `true` or `false` of a boolean), a lift reads the member as the JSON type its column holds, an absent member stays absent, and on PostgreSQL a member the document holds as another JSON type than its column's refuses the lift (`JD0023`, naming the member and the type found) before any row changes, as SQLite's STRICT column refuses a text in an integer column (SQLite takes a boolean as 1 where PostgreSQL refuses it). An instant moves between a plain column, an epoch column and the document as the string it began as; an epoch column retyped to a number keeps the epoch |
| key allocation (`default: "auto"`) added or removed | PostgreSQL, where allocation is a column property: steps of their own, right after the entity renames and ahead of every other step. Gaining: the key's table locked against every other session (a block that runs `LOCK TABLE … IN ACCESS EXCLUSIVE MODE`), a check under that lock that no stored key is a number a `bigint` would round (`JD0023`, naming the key and the value; a key stored as text, or retyped into the integer by the same edit, is read as the number it spells), the key CHECK of the key and of every referencing column dropped by its name (`DROP CONSTRAINT IF EXISTS "<table>_<column>_jaren_key"`, which no `bigint` takes), every referencing column and then the key `ALTER … TYPE bigint`, a sequence the key owns as its default (an identity allocates by itself and takes none), `setval` past the highest stored key, and the rule functions of the converted tables replaced. Dropping: the key's identity, if it is one, and its default removed, the key and then every referencing column `TYPE numeric`, the sequence the key owned dropped, then each of those columns given the CHECKs a fresh store gives it — the CHECK that refuses a `NaN` where the column holds none (a block that reads the catalog), and the key CHECK dropped by its name and added again (the server's rewrite of one kept through the `bigint` holds no key to its double's digits) — and the rule functions replaced; a `bigint` holds integers alone, so neither CHECK refuses a stored row. A table the same edit rebuilds takes the lock and the check for a gain, and nothing for a drop: the rebuild carries the sequence, or leaves it with the old table. SQLite: no step, the rowid allocates either way |

**A new unique index meets the stored rows.** Adding a unique or a partial
unique index — or changing a condition so that it covers more rows — over
rows that already violate it is the engine's own refusal: the step
fails `JD0023` with class `constraint`, the migration rolls back, and
`migrationStatus` keeps it pending. Nothing is dropped or merged on the
operator's behalf. Find the colliding groups first, with the index's
columns and its condition, and resolve them in a step of their own before
the index arrives:

```sql
SELECT "employeeId", "day", count(*) FROM "Shift"
WHERE "status" IN ('active', 'pending')
GROUP BY "employeeId", "day" HAVING count(*) > 1
```

**A new rule judges writes, not rows.** A rule's trigger judges the
statements that write a row, so a migration that adds a rule judges no
row already stored: a row the rule would refuse stays, and meets the rule
when it is next written (an update that changes nothing the rule counts
passes, MODEL-FORMAT §13.1). A transform in the same migration runs before
the programs arrive, so a row it rewrites into conformance is kept and a
row it leaves violating stays, as any stored row does. Find such rows with
the rule's condition before the rule arrives, as the colliding groups of a
unique index are found above.

**Key allocation is converted ahead of everything else.** The steps of the
last row go right after the entity renames and before every other step the
migration plans (a join table's rename or rebuild included), so a table the
same migration creates or rebuilds meets the converted key whichever order the
model declares them in. PostgreSQL implements a reference from a
`bigint` column to a `numeric` key and never the reverse, so the type changes
run in the order that never meets the reverse: referencing columns first when
the key gains allocation, the key first when it drops it. Every column that
references the key in the database as the source model has it is converted,
a table the migration drops later included. Each step is plain text in the
document, and the steps hold over the starting states of the key's column the
store opens (a sequence the column already owns is kept, one it does not own is
not dropped, an identity is its own allocation), so a database an earlier
release left with or without a sequence is converted too. Three of them are
`DO` blocks, because a sequence's name is the catalog's to say and a lock is
taken inside one: the statement check admits a `DO` only as the exact text the
planner renders for the key its first line names, never as a statement of any
other shape, and a bare `LOCK` stays refused (`JD0021`; an allocation block
this release would render differently, from a document planned by another
release, is refused with the advice to plan the migration again). The lock is
asked for ahead of everything else: the check and the conversions then see the same
keys (a session cannot commit a fractional key between them), and a session
that wrote the key's table before the migration began finishes its work on the
tables that reference it before any of them is touched. A conversion locks
several tables in turn, so a session that takes them in another order can still
deadlock with it: PostgreSQL ends one of the two (`JD0023`, `deadlock
detected`, retryable, nothing changed) and a rerun lands. A conversion rewrites
its tables under exclusive locks, and a session that connected before it keeps
what it prepared or compiled against the old column type: a rule function of a
converted table it ran is refused until the function is replaced, which the plan
does for every converted table, and a write it prepared that returns the
converted key (a `create()` without a key, after the key dropped `auto`) fails
`JD2005` (`cached plan must not change result type`) until the session
reconnects; reads and writes that carry their key go on. Close or restart the
application's other sessions around the migration.

Two rules keep the diff honest:

- **Document comparison removes mapping keywords only at schema positions.**
  The entity planner excludes `x-entity` and `x-rename` annotations from this
  comparison, so a pure mapping change (an index or column toggle) needs no
  document transform. Named members of `properties`, `patternProperties`,
  `$defs`, `definitions`, `dependentSchemas` and `dependencies` keep their names;
  `const`, `enum`, `default`, `examples` and other annotation data remain intact.
  A property or literal member named `x-entity`, `x-rename` or `__proto__`
  therefore still participates in the diff. A real narrowing leaves the §3
  draft-`jslt` step. This comparison does not strip the exact model identity.
- **Epoch columns populate in SQL** via
  `(julianday(value) − 2440587.5) × 86 400 000`, rounded to the
  millisecond — fractional seconds beyond that are the write
  contract's business (MODEL-FORMAT §10.3), not the migration's.

### 9.4 The `sql` step

```json
{ "kind": "sql", "sql": "UPDATE …", "note": "why" }
```

A data step spelled directly — for row-shuffling that is more honest
as SQL than as a stylesheet. Runs like `ddl` (inside the migration's
transaction, its own savepoint), but a dry run ALWAYS prints it with
its note, and reviewers read intent from the kind.

## 10. The rebuild procedure

SQLite's `ALTER TABLE` cannot drop a constraint, change a type or
reorder columns; the documented procedure for "making other kinds of
table schema changes" (sqlite.org/lang_altertable.html §7) is followed
literally, as one implementation used by every rebuilding strategy:

```json
{ "kind": "rebuild", "table": "User",
  "create": ["CREATE TABLE \"User__rebuild\" (…)"],
  "copy": "INSERT INTO \"User__rebuild\" (…) SELECT … FROM \"User\"",
  "indexes": ["CREATE INDEX …"], "note": "…" }
```

The step is SELF-CONTAINED rendered SQL — reviewable in the migration
document, mechanical to run: create the new shape under the temporary
name (on SQLite the run executes the document's `<table>__rebuild` as
`_jaren_rebuild_<table>`, and a join table the planner rebuilds beside
itself the same way, so the temporary never takes the name of a store
namespace's table — `Items__rebuild` is namespace `items`' table
`rebuild` as SQLite compares names; on PostgreSQL, which compares a
quoted name exactly, only the temporary of a table whose name is a
namespace id runs so — `items__rebuild` is namespace `items`' table
`rebuild` — and `Post__rebuild` keeps its name; the document, its checksum
and the table it leaves are unchanged, a dry run prints the name that runs,
and a temporary a document spells other than as a quoted object name keeps
its spelling), copy (the planner renders the column mapping: surviving columns
verbatim, a column whose type changes through `CAST(<column> AS <type>)` —
the type's name alone, the target column carries its own collation — new
ones from the document read as the JSON type their column holds, dropped
ones already folded, and an epoch column that becomes a plain string column as
the string the document holds, which then leaves the document; one retyped to
a number, an integer or a boolean keeps copying the epoch),
`DROP` the old table, `RENAME` the new one into place, recreate every
index from the target model (a store-owned table's rule programs are not
the step's: they are dropped in steps of their own before the rebuild —
the old table's triggers would go with it, a PostgreSQL function would
not — and created in steps of their own at the end of the migration,
after its transform steps, §9), then **`PRAGMA foreign_key_check` inside
the transaction** — a reference the rebuild broke fails the migration
rather than shipping (compared against the same check taken before it
began, as a link's is, §6; a parent an earlier step of the link renamed
counts under its new name, which the rebuilt `REFERENCES` clause spells).

**A retype meets the stored values first.** The copy casts a column whose type
changes, and a cast changes a value its target cannot hold instead of refusing
it: SQLite reads the text `abc` as `0` and `12.5` as the integer `12`, and
PostgreSQL keeps `0.5` in an integer column and rounds it into a boolean. The
step therefore carries, in `create`, one check for each cast that can change a
value, right after the statement that creates the new table (on PostgreSQL after
the lock, so no write slips a value in between the check and the copy): a
text into an integer, a number or a boolean; a number into an integer or a
boolean; an integer into a boolean, and into a number on SQLite. A copy that
changes nothing — into text, out of a boolean, an epoch column into a number —
has none. The check fails the step `JD0023`, naming the member, the table and
the first value in order that would change, and the migration rolls back with
every row as it was; no stored value, and a missing member, fail nothing. A
value is refused only where the cast would change its number or invent one, so
a spelling the cast reads right retypes as it always did:

| into | a value is refused when |
|---|---|
| integer | it is not a whole number within 64 bits: a fraction (`12.5`, `.5`), a text that names no number (`abc`, `true`, `NaN`, the empty or a blank text), a number beyond the 64 bits (`9223372036854775808`, `-9223372036854775809`; a double is judged as the double it is, so `-2^63` is held and `2^63` is not). `007`, `+5`, ` 12`, `12.0` and `5.` are held |
| number | it is a text that names no finite number (`abc`, `Infinity`, `NaN`, `1e999`, `1_000`, `-0x10`, the empty or a blank text); `.5`, `5.`, `+5`, `007` and ` 12` are held, and so is a text below the double range (`1e-400`), which lands as `0` on both engines, as `Number()` reads it: SQLite stores `0.0`, PostgreSQL's numeric column keeps the decimal and the store reads it as `0`. On SQLite also a whole number a double does not hold exactly (past 2^53, for most), a text of one included |
| boolean | it is not `0` or `1`; a text only as digits (`01` and `+1` are held, `1.0`, `true` and the empty or a blank text are not) |

A text is read as `Number()` reads the number it spells: without the blanks
`Number()` trims at either end, the ASCII ones both casts skip and the others
neither cast skips (a no-break space, U+FEFF, U+3000, every space separator,
U+2028 and U+2029), so `'\u00a05'` retypes as `5` on both engines. A text that
is blank once they are gone (the empty text, `'   '`, a no-break space alone)
is refused into each type, though `Number()` reads it as `0` and SQLite's cast
as `0.0`: it names no number a writer meant, and a retype that turned it into
`0` would hide every missing value among the zeros. Give such a row the number
it stands for, or remove the member, before the retype. A key another table's
foreign key references, and the column that references it, are read alike, so
`'\u00a05'` retypes as `5` in both (below).

Where the engines' own casts differ, so do the verdicts: SQLite reads only the
digits before a fraction or an exponent of a text (`1e3` is `1` there, and is
refused), PostgreSQL reads `1e3` as `1000` and keeps it; SQLite reads an unsigned
hexadecimal, octal or binary integer (`0x10`, `0o20`, `0b101`) as `0`, and is
refused, where PostgreSQL reads it as `Number()` does (`16`) and keeps it — a
sign, a fraction or digits grouped by `_`, which PostgreSQL's cast also reads,
are refused there, for `Number()` reads them as `NaN`; PostgreSQL's numeric
column keeps an integer past 2^53, or a text of one, exactly, so an integer into a
number plans no check there and a text of one is held.

**Into text, a value is spelled as the store reads it.** A number, an integer or
a boolean retyped into text is copied as the text JavaScript's `String()` spells
for the value the store read, on both engines: `5`, `0.1`, `1e+21`, `1e-7`,
`5e-324`, negative zero as `0`, a boolean as `true` or `false`. A cast alone
would write `5.0`, `1.0e+21` and `1` on SQLite and `1000000000000000000000` and
`0.0000001` on PostgreSQL. The copy finds the shortest digits that read back as
the stored double — the engine's own rounding of 1 to 17 significant digits, and
the one on either side of it — and writes them out in full from `1e-6` up to
below `1e21` and with an exponent outside it. An integer keeps its digits, a
scale a retype from text left on PostgreSQL dropped (`12.0` is `12`); one past
2^53 that no double holds is not rounded. On PostgreSQL, whose numeric column
holds what a double does not, `NaN` and the infinities spell as themselves, a
value past the double range as `Infinity`, and one below it as `0`. A column
PostgreSQL retypes in place instead (a referenced entity's, below) is spelled by
the same select, byte for byte. A key
another table's foreign key references and the column that references it are
spelled alike (`5` in both). The link rebuilds the key's table first and then
every table that references it: one whose foreign-key property is declared, one
whose column the relation infers (no property of its own), and a many-to-many
join table, which is rebuilt after every entity (its memberships copied, on
PostgreSQL with their `rid`, and its index created under its final name). While
only the first is rebuilt the reference need not match its key (SQLite compares
a reference as its key's type reads it: the text `5` meets the number `5`, but
the number `5` is the text `5.0`). So a rebuild's `foreign_key_check` passes
over a broken reference from a table a later rebuild of the same link spells
anew, or a later step drops; that reference is judged after the later rebuild,
against the check taken before the first, and fails the link there if the two
still do not match (one still broken when the link ends fails the link's own
check, §6). On PostgreSQL the key's rebuild drops each foreign key that
references the key, and the referencing table's rebuild creates it again,
which judges every row it copies (below). One limit stays: on SQLite a number
whose shortest spelling takes 16 or 17 significant digits can end in the
neighbour of `String()`'s last digit, and the text still reads back as the
same number. The copy chooses among the candidates that read back the one
SQLite's own formatter rounds to, and that formatter rounds from an inexact
decimal of its own; an exact choice needs the double's exact decimal in SQL
(a multi-precision expansion per value) or a function the migration
registers, which a migration document cannot rely on (`bun:sqlite` registers
none). PostgreSQL rounds the exact decimal its numeric column holds and spells
such a number as `String()` does. The spelled copy costs more than a cast,
under the rebuild's lock, and most for numbers of 16 or 17 digits.
The plan reads no row, so it cannot know: `report.destructive` stays false, and
the refusal comes when the migration runs. Correct the values it names and run
again.

A collection rebuilds through the same step where its interval declaration
is added, changed or removed on SQLite (§3): `create` is the target
collection's table under the temporary name, the copy names the row
identity, the key and the document — `"rowid", "key", "doc"`, so the
collection's order survives, and with it the ids of an R*Tree, which are
rowids — and every stored derived column both shapes hold unchanged (a
generated column is computed, never inserted; one the target adds or
changes is backfilled by a `derive` step after the rebuild), and `indexes`
recreates the target's indexes and the sync triggers of an R*Tree the
table keeps — `DROP TABLE` takes a table's triggers with it, not the
virtual table — creating and filling one the target adds. A link holding
such a rebuild changes the connection's foreign-key setting outside any
transaction, as an entity's does, so an atomic run cannot hold it
(`JD0026`, §6). As for an entity, the step recreates only what the target
plans: a trigger or another object added to the table by hand goes with
the dropped table and is not recreated (a view over it survives the
rename) — a database the store refuses to open beforehand (`JD0002`, an
undeclared object), since a migration verifies the target shape after its
steps, not the source shape before them.

On PostgreSQL the step keeps what the old table held, where a new table can:

- **Writers wait.** The step's first statement is
  `LOCK TABLE "<table>" IN SHARE ROW EXCLUSIVE MODE` — the one `LOCK` the
  statement check admits, and only there; a dry run prints it first. From then
  until the link commits (the whole chain, in an atomic run) every write to
  the table waits, while reads go on until the old table is dropped, so no
  write another session commits is dropped with the old table: one committed
  before the lock is granted is in the copy, and a waiting one continues once
  the link commits, against the rebuilt table (PostgreSQL resolves the name
  again). A waiting writer's own `lock_timeout` may end its wait first: through
  a store, whose PostgreSQL driver sets it (`lockTimeoutMs`, 5000 by default),
  the write is refused `JD2005` with `class: 'busy'`, `retryable: true`, and
  its retry lands. The migration's own wait for the lock is bounded the same
  way: a write transaction that holds the table past it fails the step
  `JD0023`, `class: 'busy'`, `retryable: true`, with nothing changed.
- **Allocation continues.** Every serial column — an allocated
  (`default: "auto"`) key, and the `rid` every table carries — continues from
  the old table's sequence. A statement of `create` carries the old sequence's
  next value to the temporary table's while both exist: it asks the old
  sequence with `nextval` and sets that value back as its next, so the old
  sequence hands out the same value next, also when the step rolls back. A
  statement of `indexes` then sets the next value to the greatest of that
  value, the highest copied value plus one, and 1. A key the table handed out
  is not handed out again, through any number of rebuilds, and the next value
  is never below 1, so a table holding only explicit keys at or below zero
  rebuilds too. A key that gains `default: "auto"` in the same edit is locked
  and checked first as an in-place gain is (§9): a stored key a `bigint` would
  round refuses the migration; one that drops it takes its sequence with the
  old table.
- **Rows keep their `rid`.** The copy carries it, so an entity read with no
  ordering answers its rows in the order they were written, as before.
- **The primary key takes `<table>_pkey`** where no other relation of the
  schema holds that name. PostgreSQL names the temporary table's key after the
  temporary table (`<table>__rebuild_pkey`, with a number appended where that
  name is taken), and no statement can rename only to a free name, so once
  the table is in place the runner looks the name up and renames the key —
  its own work, as SQLite's `foreign_key_check` is; a dry run prints it as a
  comment. Where the name is held, by the key of a table renamed away from
  this name for instance, the key keeps its name, which the store reads from
  the catalog as this table's key when it opens.
- **Every other generated name keeps the temporary table's.** Its constraints
  (`<table>__rebuild_<column>_check`, `<table>__rebuild_<column>_fkey`), its
  sequences (`<table>__rebuild_<column>_seq`) and the column defaults that name
  them keep `__rebuild` (`_jaren_rebuild_<table>_…` where the table's name is
  a namespace id, whose temporary runs under that name), and a later rebuild that finds such a name taken
  appends a number to it. The managed path never addresses them by name, but
  a native acceptance reference (`physicalTarget`,
  [PostgreSQL native preservation](#postgresql-native-preservation)) prepared
  by a fresh create of the target model does not match them: prepare the
  reference by replaying the same chain from the same baseline instead.
- **A referenced entity rebuilds with the foreign keys that reference it.**
  PostgreSQL refuses to drop a table another table's foreign key references.
  Right after the lock the step drops each such key: an allocation block
  (`["unreference", table, column, referenced]`) drops every foreign key of
  that column alone that references the table, under whatever name the server
  or an earlier rebuild gave it. The temporary table is created without its
  references to its own entity, which would name the old table and its key in
  the type it had. Once the table is in place each key the target declares is
  added again (`ALTER TABLE … ADD FOREIGN KEY`, with its action, under the
  name a create gives it), which the server validates over every row that
  references the table — except a key of a table a later rebuild of the same
  link spells anew (a retyped key's referencing table, above), whose rebuild
  creates it. A key of the table to itself is always added there, a key the
  target declares anew included, so a self-referencing entity whose key is
  retyped (into another type, or by its allocation gained or dropped) is
  rebuilt with each row's reference copied in the key's new type and judged
  against the rebuilt table. On SQLite the temporary table keeps its
  reference to the table's name, as before. The link is one
  transaction: a reference to no row fails the link `JD0023` and it rolls back
  whole, every key as it was. Dropping a foreign key takes an `ACCESS
  EXCLUSIVE` lock on both tables, so readers of the rebuilt table and of each
  table that references it wait too, from the step's second statement until
  the link commits; a key added `NOT VALID` and validated in the same
  transaction holds the same locks, so it is added validated at once. A
  rename of a referenced entity rebuilds each table that references it, and
  one of those that another table references rebuilds the same way.
- **An entity that another object depends on cannot be rebuilt.** An
  application's view over the table, a foreign key from a table the model
  does not declare, or any other object the server keeps on the table beyond
  the model's own foreign keys, keeps the old table from being dropped: the
  step fails `JD0023`, naming the dependent as the server's detail does
  (`view post_titles depends on table "Post"`), and the link rolls back whole.
- **A referenced entity's column changes in place where it can.** For an
  entity another entity's foreign key references, its own included, the
  planner makes two changes without a rebuild: a column's `enum` declared,
  changed or removed, and a column retyped as its copy would retype it (a
  text into a number, an integer or a boolean; a number into an integer; an
  integer into a number; a number or an integer into text; a boolean into
  any type). Such a column is no key and
  no foreign key's column, is computed alike on both sides (an epoch column
  rebuilds), and no index of the table reads it; every other change of the
  table in the same link must be one an unrebuilt table takes. The steps are
  `ddl` and `sql` steps: an allocation block (`["lock", table, column]`)
  locks the table in `ACCESS EXCLUSIVE` mode, so from the link's first
  statement on until it commits readers wait too, not only writers as under
  a rebuild's lock; an allocation block (`["uncheck", table, column]`) drops
  each CHECK that reads the column alone, under whatever name the server or
  an earlier rebuild gave it; a retype's check of the stored values runs (the
  same check, and the same refusal, as a rebuild's, above), then `ALTER TABLE
  … ALTER COLUMN … TYPE … USING` the rebuild's cast or spelling; and `ALTER TABLE … ADD
  CHECK` adds the column's CHECK as the target plans it, which the server
  validates over the stored rows (a value outside a new `enum` fails the link
  `JD0023`, `class: 'constraint'`, as the rebuild's copy does). The table's
  rule programs are dropped before and created after the migration's
  transform steps, as for a rebuild, and a rule function of a table that
  references it is compiled again against a retyped column. The referencing
  rows, their foreign key and its action stay as they are. A retype into text
  from a number or an integer spells each value as the rebuild's copy does,
  through a select of its own, which `ALTER COLUMN … TYPE … USING` cannot
  hold: a step after the lock creates a function that holds that select in
  the store's schema, where the link creates its tables, `CREATE FUNCTION
  "_jaren_number_text"(numeric) RETURNS text LANGUAGE sql AS '…'`, the retype
  calls it (`USING "_jaren_number_text"("n")`, for an integer below `1e21`
  its digits as the copy keeps them), and a last step drops it (`DROP
  FUNCTION "_jaren_number_text"(numeric)`), so each value's text is byte for
  byte the rebuild's. It exists only inside the link's transaction, which no
  other session sees, and needs no privilege beyond the one that creates the
  tables (no `TEMPORARY`). In a store namespace it keeps this name, as the
  engine's own tables keep theirs: the schema's migrations take one lock, so
  two namespaces' links never hold it at once. A change of a referenced
  entity's key (a retype, or its allocation gained or dropped: every column
  that references it is rebuilt with it) or of its foreign keys stays a
  rebuild, and the rebuild drops and adds again the keys that reference the
  table (above). An entity nothing references rebuilds as before.
- **The temporary table's name must fit too.** Planning a rebuild names the
  temporary table `<entity>__rebuild`; where that passes PostgreSQL's 63
  bytes, planning is refused `JD0004`, naming the temporary entity (`docPath`
  `/entities/<entity>__rebuild/…`). The step creates the indexes only under
  their final names, `<entity>_<member>`, after the rename, and an index name
  past 63 bytes is shortened as an open shortens it (MODEL-FORMAT §3), so no
  index name refuses a rebuild.

Two deviations from the cited twelve steps, recorded: (1) the
procedure's `PRAGMA foreign_keys=OFF/ON` bracket is honoured
literally, OUTSIDE the transaction (inside one the pragma is a no-op):
`node:sqlite` enables enforcement by default, and with it on a parent
table could not even be dropped, so a migration holding a rebuild
step turns enforcement off before `BEGIN IMMEDIATE` and back on after
it settles, and `foreign_key_check` inside the transaction provides
the guarantee the bracket suspended; (2) this hybrid-model rebuild does
not recreate arbitrary application triggers or views. Existing physical
programs use reviewed `table` steps and preservation dispositions instead.

**Shape equality is the acceptance criterion.** A managed hybrid-model
migration compares the database with a fresh `createModelShape(toModel)`,
including indexes, foreign keys and constraints. Physical mappings verify
their declared columns and invariants; complete application schema acceptance
requires a reviewed `physicalTarget`, including retained programs. The
shadow and primary use the same selected acceptance rule before publication.
PostgreSQL keeps no CREATE text to compare, so there the acceptance verifies
every table the store owns as the next open verifies it, the reading
`migrationStatus` gives (§12): a link that would leave one the open refuses
(`JD0002`) — an entity's index, column or foreign key a `sql` step dropped or
changed, a collection's, a rule program no release planned, a trigger the
model does not declare — fails `JD0023` before it commits (`the migrated shape does not equal the target model's: <difference>;
the next open would refuse the table (JD0002), so nothing was changed`), as
SQLite's comparison fails it, and the link rolls back whole; a table the
database does not hold is the next open's to create, as it was. A join table's
index a rename an earlier release planned left under the table's old name is
named with its repair (plan the link again with this release). The
acceptance reads each catalog once for every table, so its queries do not
grow with the tables the store owns (only the pages of a catalog's rows do);
it reads no physical layout, which its own verification reads.

**UDF-expression indexes.** An index over a registered deterministic
function is invisible to any connection that has not registered the
function (probed): `migrate(…, { registerFunctions })` re-registers
every declared function on the real, shadow AND reference connections
before any DDL runs — without it, a rebuild would fail (or silently
drop the index) on a schema the store accepts.

## 11. The CLI

`jaren-db` drives the workflow (mirroring `jaren-emit`):

```
jaren-db plan     --from <model> --to <model> [--store <db>] [--driver <module>] [--id x] [--out file]
jaren-db plan     --model <model> [--snapshot <file>] [--store <db>] [--driver <module>] [--id x] --out file
jaren-db plan     --model <model> --store <db> --upgrade-columns [--driver <module>] [--id x] [--out file]
jaren-db plan     --model <model> --store <db> --upgrade-programs [--driver <module>] [--id x] [--out file]
jaren-db snapshot --model <model> [--snapshot <file>] [--types <file>]
jaren-db status   --model <model> --store <db> [--driver <module>] [--migrations <dir>] [--snapshot <file>]
jaren-db apply    --store <db> --baseline <model> --migrations <dir> [--driver <module> [--shadow-driver <module>]]
                  [--model <m>] [--dry-run] [--yes]
jaren-db check    --model <model> --store <db> [--driver <module>] [--migrations <dir>] [--snapshot <file>]
jaren-db shape    --model <model>
jaren-db history  --store <db> [--driver <module>] [--out <observation.json>]
jaren-db introspect --store <db> [--driver <module>] [--model <model>] [--triggers] [--out <model.json>]
jaren-db adopt-history --store <db> [--driver <module>] --migrations <applied-prefix-dir> --observed <observation.json>
                       --model <model> [--physical-target <json>] [--yes]
jaren-db documents --migrations <dir> --in <file|-> (--out <file|-> | --in-place --yes | --check)
                   [--format json|jsonl|collections] [--out-format json|jsonl|collections]
                   [--in collection=file ...] [--collection <name>] [--batch-size <n>]
                   [--max-rows <n|none>] [--max-bytes <n|none>] [--max-distinct <n>]
jaren-db render   --migrations <dir> --driver <module> [--to-sqlite] --out <dir>
                  [--transforms <file>] [--supplied <dir>]
jaren-db render   --migrations <dir> --twins <dir>
```

- **A flag that takes a value is given one.** `--store` as the last word,
  or followed by another `--flag`, is refused by name (`jaren-db: --store
  needs a value`, exit 1; exit 2 for `documents`, `history`,
  `adopt-history` and `introspect`) before any file is read or written — the next flag is
  never taken for its value, and a missing value is never read as an absent
  option.
- **A flag is the command's own.** Each command reads the flags its synopsis
  lists (`status` and `check` also accept `--baseline`, which they do not
  use); a flag only another command reads is refused by name (`jaren-db:
  snapshot does not take '--out'`, exit 1; exit 2 for `documents`, `history`,
  `adopt-history` and `introspect`), never taken and ignored.
- **`--driver <module>` reaches a PostgreSQL store.** Without it every
  command reads `--store` as a SQLite database with the Node driver. With
  it, the command imports the module once — a path (relative, absolute, or
  a file that exists) resolved against the working directory and imported
  by its file URL, anything else a module specifier, resolved as
  `@jarenjs/db` resolves its own imports — and opens `--store` with the
  driver the module exports as `driver`, or else as its default export:
  what `postgresDriver(pool, { schema })` from `@jarenjs/db/postgres`
  answers over the host's own client, the driver `openStore` takes
  ([POSTGRESQL.md](POSTGRESQL.md), "Run jaren-db against a PostgreSQL
  store"). The module holds the connection (it reads its own configuration
  or environment), so `--store` names the schema that driver opens, or
  `:memory:` for the one it names; the driver refuses any other (`JD0003`).
  `plan` renders for that driver's dialect, with `--store` or without it.
  Four refusals are `JD0003`, by name: a `--store` that is a `postgres://`
  or `postgresql://` URL, without `--driver` (the command line holds no
  PostgreSQL client) and with it (the module's pool holds the connection),
  neither echoing the URL, which can carry a password (exit 1; exit 2 for
  `history`, `adopt-history` and `introspect`); a module that cannot be
  imported, with the import's own message; and a module that exports no
  PostgreSQL driver (exit 1). The command ends when it is done, though the
  module's pool still holds idle clients: once standard output and standard
  error have flushed, the process exits with the command's code.
- **`--shadow-driver <module>` names where `apply` replays pending work on
  PostgreSQL.** A real `apply` with pending work replays the chain on a
  shadow before it touches the store (§4). On SQLite the shadow is the
  runner's own private database. On PostgreSQL, without `--shadow-driver`,
  it is a disposable namespace of the store's own schema, rolled back when
  the replay ends; with it, it is the driver this second module exports,
  under `--driver`'s rules (the `driver` export, else the default one; the
  same `JD0003` refusals, naming `--shadow-driver`), handed to the runner
  as `shadowDriver`. That shadow is a disposable schema the host
  provisions, owned apart from the store: another schema, or another
  database, never the store's own, which the runner refuses
  (`JD0021: shadow replay requires independent database ownership`). It is
  empty when the replay begins: the replay leaves the chain behind in it,
  and a shadow that holds a history is refused (`JD0022`), so the host
  empties or recreates it before the next `apply` with pending work. A
  chain with a physical link or a host step names one (§4). Nothing is
  applied when the shadow is refused. `--shadow-driver` needs `--driver` (`JD0003`, exit 1),
  and only `apply` takes it; `apply --dry-run`, and `apply` with nothing
  pending, replay nothing.
- **A model or a migration is a `.json` file or a MODULE.** `--model`,
  `--from`, `--to` and `--baseline` accept a `.json` file or a module
  (`.js`, `.mjs`, `.cjs` — and `.ts` where the host strips types: Node
  ≥ 24 does by default, and `--no-strip-types` is refused by name)
  loaded through `@jarenjs/json/node` — the suite's one document loader,
  shared with `jaren-contract` — and read as its `default` export or its `model`
  export — the model pen's document, or any object whose `toJSON()`
  emits one; `--migrations <dir>` reads `.json` files and modules
  (`default` or `migration` — the migration pen's builder), sorted by
  file name. A module whose export is not a document, or whose emission
  is not JSON, fails with the module named. **Modules are pure:** the
  CLI loads every module TWICE (two `import()`s under distinct
  cache-busting queries) and refuses one whose two emissions differ —
  no clock, no env, no randomness — because a migration that hashes
  differently per load can never match its own history.
- `plan` diffs two reviewed model FILES into 0.2 documents, or, with
  `--model`, the committed SNAPSHOT against the model: `--snapshot`
  names it and defaults to `model.snapshot.json` beside the model; a
  model whose normalized canonical shape equals the snapshot's plans nothing and exits 0;
  equal short fingerprints alone do not suppress a plan;
  otherwise the migration is written (`--out`) and the snapshot is
  advanced to the model — without `--out` the plan is printed and the
  snapshot stays, and the CLI says so. With `--store` it first compares
  the from-model's physical shape with the database itself — never
  with the history, which would refuse every database that has applied
  a migration — as `openStore` reads it: a table the store owns by its
  stored CREATE text, a physical layout (MODEL-FORMAT §12) by its shape,
  as its open verifies it, so a table the application spelled its own way
  and the open adopts is not refused for its text. A model that matches
  its snapshot plans nothing and reads no store: no migration's from-shape
  is asserted, and a store a written plan has not been applied to yet is
  rightly behind its snapshot.
- `introspect` reads a model back from `--store`: the `{ model, report }`
  `introspectModel(connection, options)` answers (MODEL-FORMAT §1), the model
  printed as JSON on stdout, or written with `--out` (`wrote <file>`, and
  `unchanged <file>` when the file already holds it), and each report row a
  line on stderr, `<code> <object>: <detail>`, with the row's `reason` after
  it where the detail does not already say it. It reads with the CLI's
  temporal seam, so a declared temporal member's CHECK comes back as its
  declaration; `--triggers` passes the SQLite trigger reader (`triggers:
  sqliteTriggers` from `@jarenjs/db/trigger-rules`, MODEL-FORMAT §13.6),
  loaded only then, so an application trigger it reads comes back as the
  database rule it equals (a `trigger-rule` line), and a store-owned
  table's rule programs, on SQLite and PostgreSQL, as the rules that plan
  them. With `--model`, the
  tables that model's store owns — each collection's, each entity's, each
  join table, planned as `status` plans them — are read against the CHECKs
  the model declares there, as a store's own `introspect()` reads them
  (MODEL-FORMAT §1): an interval or enum CHECK the model does not declare is
  an `unmapped-constraint` line, not a declaration in the printed model,
  where without `--model` it comes back as the declaration it spells. It
  reads the tables as they stand, also where the open refuses them for that
  CHECK, and a model it cannot read or plan is refused as `status` refuses
  it. The command line passes
  no index functions: an index over a declared expression comes back as its
  `expression` entry only where `expressions` reads its key back by the
  declarations, through the API (`store.introspect(options)` or
  `introspectModel`), which also takes `keys`, `tables` and `strict`, and a
  `--model` declaring one is refused `JD0004`. A report row exits nothing: the command
  exits 0 with the model derived, 2 for a misuse of its flags, 1 for a
  database or a model that cannot be read.
- `plan --upgrade-columns` plans the link `planColumnUpgrade` plans from the
  catalog (§3, "Upgrading the definitions a table holds"): `--model` is the
  model the database holds, which `--store` is first compared with as
  `plan --store` compares the from-model, and the link goes from that model
  to itself. It is printed, or written with `--out` (`--id` names it,
  `upgrade-<hash>` by default, suffixed past the history's ids), and stderr names each definition it rebuilds;
  apply it as the next file of `--migrations`. The snapshot is neither read
  nor advanced (`--from`, `--to` and `--snapshot` are refused beside the
  flag), and a database that holds what this release creates plans no step:
  the CLI says so and writes nothing. The command line passes no functions,
  so a model that declares an index expression is refused `JD0004`, as by
  `plan --store`; plan its upgrade through the API with `{ expressions }`.
- `plan --upgrade-programs` plans, the same way, the link `planProgramUpgrade`
  plans (§3, "Upgrading the programs a table holds"): stderr names each program
  it replaces and each one the model plans on a table that holds none of it,
  for a planned migration; a program that holds a text no release planned is
  refused, naming it; the two upgrade flags are refused together. A store whose
  programs are this release's plans no step, and nothing is written.
- `snapshot` writes the model's snapshot (`--snapshot`, the same
  default) — from the model the store was created with, before the
  first `plan --model`; with `--types <file>` it also writes emit's
  TypeScript declaration for the model (`entityEmitModel` rendered by
  `@jarenjs/emit`, loaded lazily — `@jarenjs/db` does not depend on emit,
  and a host without it is told exactly what `--types` needs), so a
  transform over a JSON snapshot can be typed by annotation. Two runs on
  one input write nothing the second time.
- `check` is the CI command: exit 1 on an UNPLANNED MODEL CHANGE (a
  snapshot in use whose shape is not the model's — the model moved and
  nobody planned; named as such, never as the database's drift), when
  migrations are pending, OR when the database drifted; 0 in sync.
  `--model` is required — without it drift cannot be measured, and
  `check` refuses rather than print `in sync`. `status` reports the same
  verdict on its `model:` line. Snapshot/model comparison uses exact normalized
  canonical shapes, so colliding fingerprints still name an unplanned change.
  When that comparison differs, status verifies history authority without
  treating the unplanned model as the chain's target and reports physical drift
  as not checked. `check` then refuses the unplanned change by name.
- `apply` prints every statement, then asks; destructive steps (drop
  table/column, rebuild) print what is lost and ask for that
  separately. `--yes` answers both, `--dry-run` stops after the
  printout. Without an interactive terminal there is nobody to ask, so
  `apply` without `--yes` exits 1 after the printout with nothing
  applied — a CI job passes `--yes` deliberately, never by default.
  `apply --dry-run` is the CLI's printout, not §6's `dryRun: true`: it
  reads the history the way `status` does — probed, never created — and
  does NOT replay the chain on the shadow, so a draft step still prints
  instead of refusing. The shadow's verdict comes with the real `apply`.
  With nothing pending, real `apply` checks the supplied model or saved
  physical target for drift and passes the chain through the runner before
  reporting `up to date`. With pending work it applies, reports
  `applied: …`, then runs the same drift check: the links stay committed,
  and a database that drifted from the target exits 1 with the message the
  identical no-op rerun gives (`the database drifted from the target: …`),
  so one database state gets one verdict. A no-op needs no confirmation and
  changes no history or application rows. A no-pending `--dry-run` reports
  only the preview; it does not claim target acceptance.
- `status` lists applied/pending and reports drift (§12); on a
  database without a history table it creates nothing (§6). With `--model`,
  `status` and `check` add a `programs:` line naming each rule program the
  database holds as an earlier release planned it; the line changes no exit
  code. Normal status,
  check and apply (including `--dry-run`) refuse unverifiable legacy history
  and pending 0.1 with `JD0028`; a printout is not a legacy bypass.
- `status`, `check`, `history`, `introspect`, `apply --dry-run`, `plan --store` (with or
  without `--upgrade-columns` or `--upgrade-programs`) and `adopt-history` never create a `--store` database named by a plain path: a
  `--store` naming a file that does not exist is refused (`the database file
  does not exist: <path>`, exit 1) and no file is left behind, because opening
  it would create an empty file and report it as an empty history. They open
  an existing file without the right to create it (a `file:` URI with
  `mode=rw`), so a file removed in between fails the open instead of coming
  back empty. `:memory:` is an empty database. A `--store` that is already a
  `file:` URI reaches SQLite as written, so its own `mode` decides: without
  `mode=ro` or `mode=rw` every command opens it with the right to create, and
  a missing file is created. Through `--driver` the store is a schema, which
  no command creates: one that does not exist is refused as the driver's
  open refuses it (`JD2005`). A real `apply` reads a plain-path store that does
  not exist yet as the empty database it is about to create, so an apply that
  is only printed or declined creates nothing, and neither does one without
  `--yes` that finds nothing pending (the chain is then empty, and the report
  is all it does); confirmed, or given `--yes`, it may create the new store.
- `history` emits one JSON observation to stdout, or writes exactly that
  JSON with `--out`. It creates neither history table.
- `adopt-history` requires the reviewed complete applied prefix, observation
  and current model. `--physical-target` loads a complete target JSON file.
  It requires `--yes` or interactive confirmation, executes no migration
  steps, and prints `{ "adopted": N, "unchanged": M }`. No `--dry-run`
  exists. Irrelevant/missing flags on these two new commands exit 2;
  runtime/authority failures exit 1. The CLI supplies no `compileSchema`
  hook, so it does not claim full logical document validation. The
  [upgrade guide](MIGRATION-UPGRADE.md) gives the review and capture flow.
- `shape` prints the physical mapping a model produces.
- `documents` runs a migration's DOCUMENT steps over a file instead of a
  database — §6.1's runners, given a path or stdio. `--in`/`--out` take
  a file or `-`; the encoding follows the extension (`.jsonl`/`.ndjson`
  line-delimited, everything else one JSON array) unless `--format` /
  `--out-format` says otherwise, and stdio defaults to JSONL. Input and
  output encodings are independent, so this is also the converter.
  - **Named sources share one collection bundle.** Repeat
    `--in users=users.json --in events=events.jsonl --out migrated.json`.
    Output defaults to `--out-format collections`: a standard JSON object
    mapping collection names to arrays, including empty collections.
    Publication is one atomic rename after every collection succeeds.
    Multiple source files cannot use `--in-place`, because separate
    renames cannot give this guarantee. Single-source `--collection`
    still asserts the collection name and refuses a mismatch.
  - **A bundle can be read explicitly** with `--format collections`, then
    replaced using `--in-place --yes`. Bundle input is materialized under
    a whole-file `maxBytes` ceiling before parsing and per-collection
    `maxRows` validation after parsing. JSON and JSONL single-collection
    sources remain streaming. `--max-rows`, `--max-bytes`, and
    `--max-distinct` configure assertion admission too; the first two
    accept `none` to remove their limit deliberately. A materializing
    file run admits rows before retaining them. Physical-step and query
    compilation refusals precede every input read.
  - **`--out` writes elsewhere; `--in-place` replaces the input and
    needs `--yes`.** Either way the documents land in a sibling
    temporary that is renamed over the target only once every document
    has survived every step. A failure — a step, a malformed source, a
    cancelled run — removes the temporary and leaves the target byte for
    byte as it was.
  - **`--check` transforms and validates everything and writes nothing**,
    which is the CI shape: it answers whether this chain still applies
    to this data.
  - **Three exit codes, three meanings:** `0` the chain applies and every
    assertion holds; `1` the run failed (a step refused, the source was
    malformed, the file was missing, a step needs a database); `2` the
    command line itself was wrong (a missing or contradictory flag, an
    unknown format). A script can tell "you asked for the wrong thing"
    from "what you asked for does not hold".
  - The report names the strategy §6.1 chose — `streamed`, or
    `materialized` when a cross-document assertion needs the collection
    at once.

## 12. Drift

Drift is a database that disagrees with its expected schema. Once the
chain is fully applied, `migrationStatus` compares the explicit
`options.physicalTarget`, or the last migration's saved `physical.target`.
Without either target, `options.model` enables comparison with a fresh
model build (`options.expressions` the host's index-expression functions it
is built with): on SQLite every stored CREATE text; on PostgreSQL, which
keeps none, every table the store owns — each collection's, each entity's,
each join table — verified as the open verifies it: its columns, indexes,
the CHECK of each declared interval or temporal member, foreign keys, rule
programs and any trigger the model does not declare. The first table the open would refuse is the drift, in the open's
words (`entity 'User': column 'age' is TEXT, the model declares 'age'
NUMERIC`), and a table the database does not hold is drift too
(`collection 'items': the table does not exist`), as on SQLite, so a
column, an index or a program a hand edit left is drift on both engines. A
shape the open opens is no drift on PostgreSQL: a join table an earlier
release created without the index over its second key column, a rule
program an earlier release planned, a number column without the CHECK the
store creates over it. A table whose plan calls the host's
index functions is read with `expressions`; without them the status is
refused `JD0004` on both engines, as the open refuses such a model. A
physical layout (MODEL-FORMAT §12), the application's table, is read first
on both engines, by its shape as its open verifies it, not by its CREATE
text: a table the application spelled its own way is no drift, and a column
retyped or dropped, the table absent or a rule program no release planned is
drift in the open's words (`physical 'child': column 'ref' does not exist`).
PostgreSQL's status reads each catalog once for every table, and the
physical layouts' catalog and rule programs once for every layout, as the
open does, so its statements do not grow with the tables the model owns. With neither a target nor a model it reports history only.
An already-applied `migrate` call also checks a supplied complete target.

`comparableDeclaredSql` is the single conservative declaration comparator;
`normalizeDeclaredSql` and `schemaShapeOf` delegate to it. Ordinary SQLite
token whitespace, comments and a CREATE-prefix `IF NOT EXISTS` are
formatting. String contents, quoted identifiers and escapes retain their
bytes. Quote style and SQL/identifier case are not silently canonicalized.
Physical column order, constraint order, index term order/collations/
predicates and trigger programs remain significant. Malformed or unsupported
lexical input refuses with `TypeError`; this is not a general SQL-equivalence
proof.

Managed named-column comparison explicitly selects
`{ columnOrder: 'ignore' }`. It may reorder ordinary column declarations,
but retains table constraints and falls back to strict order for unfamiliar
forms. Columns with an inline `DEFAULT`, `CHECK`, `UNIQUE`, `REFERENCES`,
`COLLATE` or `CONFLICT` clause keep their order relative to each other, and an
ordinary column may sit anywhere among them: it evaluates nothing, so an
appended `ADD COLUMN` on a table with foreign keys compares equal to a fresh
build while two swapped foreign keys never do. Even static defaults retain
their relative order; expression purity is not inferred. Direct public comparison and
complete physical targets default to `{ columnOrder: 'preserve' }`.
Exact saved source snapshots and checksums never use this relaxed policy.

Down migrations REMAIN a non-goal (§7's reasoning is unchanged): a
down migration is a data-loss generator wearing a seatbelt; recovery
is a backup restored plus the forward chain.

## Existing physical files and forward recovery

`planPhysicalMigration(connection, fromModel, toModel, options)` returns
a migration document or Promise, preserving the supplied step types in its
`PhysicalMigrationDocument<Steps>` declaration. Its `options` contain `id`,
ordered `steps`, and a disposition for EVERY observed application source
`type:name`: `preserve`, `replace` or `drop`. Steps may be `ddl`, `sql`,
`rebuild`, guarded `table`, `jslt`, `query` or `host`. Engine-owned metadata is
excluded from source snapshots; arbitrary user objects are not.

Optional `{ sql, params, expected }` preservation assertions are SELECTs
checked before and after the steps. Use them for portable committed facts
that must survive. A changed exact source is `JD0020`, a lost preserved
object/fact or mismatched target is `JD0023`, and an edited applied
migration is `JD0022`. SQL steps cannot take transaction or connection
ownership; each step carries one statement or one complete trigger program.

`options.physicalTarget` is copied into `physical.target`. Its `objects`
must be the complete declarations for its owned scope: tables/views and
their indexes/triggers, each with `{ type, name, owner, sql }` and SQL text.
`tables` defaults to object owners. Include an absent table name explicitly
when the plan requires a dropped table to remain absent. Extra objects
attached to owned tables are drift; unrelated tables outside the scope
are allowed. Keep the inventory scoped with `readSchema(reference,
{ tables: [...] })`; never silently discard unknown objects within it.
A physical model's column mapping alone is not this complete target.

### Adopting history on an existing populated schema

An application whose SQLite schema predates Jaren adopts versioned
history with a **baseline receipt**: a physical plan from the model to
itself, with no steps, every inventoried object preserved and the
reviewed target saved.

```js
const baseline = await planPhysicalMigration(connection, model, model, {
  id: '0000-baseline', steps: [], dispositions,
  physicalTarget: { objects }, scope: { tables },
}); // 0.2, with exact equal model endpoints and the reviewed physical header
```

`planPhysicalMigration(connection, model, model, { id: '0000-baseline',
steps: [], dispositions, physicalTarget: { objects }, scope: { tables }
})` writes it: `from` equals `to`, `migrate(target, [baseline], {
baseline: model, model, shadow: false })` records one history row and
also records its exact side receipt, and every later run with the same list is `{
applied: [], upToDate: true }`, checking the saved target on the way.
`migrationStatus` names it: `baseline: '0000-baseline'`. For 0.2 this label
requires the first applied document to have zero steps and equal exact model
endpoints; equal short fingerprints alone do not qualify. Historical 0.1
receipts retain their original short-fingerprint classification, which cannot
recover unavailable exact starting models. Guarded `table` plans follow the
baseline as ordinary migrations, and an applied document is never rewritten
(`JD0022`).

**The scope** is what lets ONE reviewed plan ship to every installation.
Unscoped, a plan's source inventory is the whole schema, so an
installation that differs by one unrelated table refuses the plan
(`JD0020`). `scope: { tables }` limits the source snapshot, the
dispositions and the source check to the named tables and their programs
(their indexes and triggers); every other table is none of the plan's
business, and the target acceptance above already reads only the target's
own tables. A scope names tables the plan owns — those its two models map
(an entity's table, a join table, a collection) and its `table` steps
name; anything else, or a malformed scope, is `JD0027`. The scope rides in
the document (`physical.scope`), so the checksum covers it and a saved
plan is checked again when it runs. PostgreSQL plans inventory their
schema whole (`JD0021` for a scope).

### PostgreSQL native preservation

The same public planning, `migrate` and `migrationStatus` entries accept
`physicalTarget: { dialect: 'postgres', schema, catalog }`. Obtain `catalog`
from `readSchema(reference).catalog` on an independently prepared target;
the planner reads the primary and never executes target DDL to discover its
effect. Use the complete driver-owned namespace, including unrelated objects
that must survive. Each row retains its native SQL and metadata. Native
disposition keys come from `physicalObjectKey(object)` and include schema,
kind, owner and name, so equal column or policy names on different tables do
not collide. SQLite's existing object keys and CREATE-text comparison remain
unchanged.

The inventory includes schema ownership/ACL and locale context, constraints
with deferral and validation, identity/sequence configuration, generated
columns, indexes, views, triggers, functions, RLS policies and recorded
dependency edges. Extension membership records installed version and namespace;
installation or upgrading an extension is a separately owned administrative
operation. Incoming cross-schema view dependencies retain their definition.
Every source row requires an explicit preservation disposition; no absent
policy, program or dependency is interpreted as permission to drop it.
PostgreSQL does not record every reference inside dynamic SQL or procedural
bodies. Hosts must review those opaque programs and supply bounded SELECT
assertions for application facts; this catalog is not a universal dependency
analyzer or a sandbox for privileged SQL.
Foreign tables and aggregate/window-function definitions refuse native
preservation planning with `JD0021`; their external server and transition-state
contracts need a separately qualified inventory.

Application takes a transaction-scoped advisory lock for the owned namespace
before checking history again. A waiting runner with stale history refuses
`JD0022` without replaying writes; rerunning with the saved artifact checks the
committed receipt. The driver's finite `lockTimeoutMs` bounds admission to the
lock. Native migrations also require `standard_conforming_strings=on` and a
nonzero `lock_timeout`. Dollar-quoted bodies, escaped strings and nested
comments retain native token boundaries. Concurrent index builds, transaction
control, and database/role/extension administration refuse `JD0021` in this
atomic runner. Use ordinary transactional index creation here.

Before commit, preserved noncycling sequences must retain their catalog
configuration and their allocated high-water state. Both positive and negative
increments are compared as exact integers, including `is_called`. Cyclic
sequences require an explicit replacement policy (`JD0021`); a detected rewind
is `JD0023`. Allocation gaps from `nextval`, caching or an aborted transaction
remain PostgreSQL behavior. Arbitrary `setval` calls and external effects of
host-supplied functions are not made transactional by the migration wrapper.
Transactional DDL, declared data steps and the receipt commit together. A lost
COMMIT reply remains unknown until a new connection checks the durable receipt.

Native table and individual schema changes use the same guarded executor:

```js
import { readSchema, physicalObjectKey, planPhysicalMigration } from '@jarenjs/db';
import { planTableMigration, planSchemaChange } from '@jarenjs/db/relational';

const source = await readSchema(connection);
const target = { dialect: 'postgres', schema, catalog: (await readSchema(reference)).catalog };
const dispositions = Object.fromEntries(source.catalog.map((object) =>
  [physicalObjectKey(object), 'preserve']));
const sql = 'ALTER TABLE items ADD COLUMN note text';
const table = await planTableMigration(connection, target, {
  id: 'items-note', table: 'items', statements: [sql], dispositions,
});
const change = await planSchemaChange(connection, {
  op: 'native', table: 'items', sql, target, dispositions,
});
const migration = await planPhysicalMigration(connection, fromModel, toModel, {
  id: 'items-note', steps: [{ kind: 'table', plan: table }],
  dispositions, physicalTarget: target,
});
```

Review and persist one chosen artifact before execution. The async
`applyTableMigration`/`applySchemaChange` checks its full source, checksum and
target; repeating a completed native plan reports `{ changed: 0 }`. A table
plan requires a catalog change when it contains statements. Data-only changes
belong in `migrate`, which owns receipts. Composing the table plan as a `table`
step also adds the existing ordered receipt and checked restart contract.
The SQLite structural `defineTable`/`planTable` vocabulary remains SQLite SQL;
native PostgreSQL plans take explicitly reviewed SQL and native catalog targets.

A `TableTrigger` in that vocabulary stays SQLite SQL too. It is an arbitrary
trigger program over the relational grammar, which no oracle can prove means
the same on PostgreSQL — its `NEW`/`OLD` references render as quoted
identifiers, which PostgreSQL does not read as the trigger's records. A rule
both engines must keep is a persistence invariant instead (MODEL-FORMAT §13): a
guard with `when` or `columns`, a parent read with `$exists-row`, a revision with
an `increment` effect, planned for either engine by `planInvariants` and held to
one differential oracle.

### Installing database rules

`planInvariants(model, { dialect })` returns the statements in install order;
each is one `ddl` step. A SQLite trigger is one statement. A PostgreSQL program
is two items, its function and then its trigger, and a native plan takes the
complete target catalog: read it from a reference schema where the statements
were applied, or inside a transaction on the primary that applies them and
rolls back.

```js
import { planInvariants, planPhysicalMigration, migrate, readSchema, physicalObjectKey } from '@jarenjs/db';
import { postgresDialect } from '@jarenjs/db/postgres';

const steps = planInvariants(model, { dialect: postgresDialect({ searchPath: schema }) })
  .map((statement) => ({ kind: 'ddl', sql: statement.sql }));
const source = (await readSchema(connection)).catalog;
const target = { dialect: 'postgres', schema, catalog: (await readSchema(reference)).catalog };
const migration = await planPhysicalMigration(connection, fromModel, model, {
  id: 'install-rules', steps, physicalTarget: target,
  dispositions: Object.fromEntries(source.map((object) => [physicalObjectKey(object), 'preserve'])),
});
await migrate({ driver }, [migration], { baseline: fromModel, shadow: false });
```

`migrate` accepts the target catalog after applying the steps, and opening the
Store verifies each program field by field. On PostgreSQL the target catalog is
the whole acceptance: `migrate(…, { model })` reads a physical entity's stored
rows through SQLite tables only and refuses there (`JD0021`). Removing a rule is
a migration of its own: drop its trigger, and on PostgreSQL its function — each
item's `drop` is the statement that removes it.

A store-owned layout's rules need none of this: the store creates their
programs with the table, and `planModelMigration` diffs them like any other
part of the model (§9) — adding a rule to a table that exists is that
migration, which an open that finds the table without the rule's programs
asks for (`JD0002`). Dropping the entity through a planned migration
removes its programs with it, a PostgreSQL function included; a `DROP
TABLE` by hand leaves the functions, which the next open of that entity
meets when it creates the table (`JD0002`, "already exists with same
argument types") — remove each with its `drop` statement.

### Runnable physical lifecycle

Run this ES module in a project with `@jarenjs/db` and `@jarenjs/linq`
installed, using Node 24 or Bun. All databases are disposable. The example
uses aliased physical columns, a historical transform before a guarded
rebuild, a target fixture, populated replay and checked repeat startup.
The saved document contains schema and instructions; the synthetic rows
remain in the initializer. In an application, persist and review that
document before applying it to the intended connection.

```js
import assert from 'node:assert/strict';
import { defineModel, object, integer, string } from '@jarenjs/linq/model';
import { defineMigration, fromPlanned } from '@jarenjs/linq/migration';
import { planTable, planTableMigration, applyTableMigration, planPhysicalMigration,
  readSchema, migrate, migrationStatus } from '@jarenjs/db';

const driver = process.versions.bun
  ? (await import('@jarenjs/db/bun')).bunDriver()
  : (await import('@jarenjs/db/node')).nodeDriver();
const columns = {
  id: { name: 'item_id', codec: 'integer', null: 'reject' },
  value: { name: 'label', codec: 'text', null: 'reject' },
};
const before = defineModel({ entities: {
  Item: object({ id: integer().key(), value: string() })
    .physical({ table: 'items', columns }),
} });
const after = defineModel({ entities: {
  Item: object({ id: integer().key(), value: string(), revision: integer() })
    .physical({ table: 'items', columns: { ...columns,
      revision: { name: 'revision', codec: 'integer', null: 'reject', default: 'database' },
    } }),
} });
const oldTable = { name: 'items', primaryKey: ['item_id'], columns: [
  { name: 'item_id', type: 'INTEGER', identity: 'autoincrement', nullable: false },
  { name: 'label', type: 'TEXT', nullable: false },
] };
const newTable = { ...oldTable, columns: [...oldTable.columns,
  { name: 'revision', type: 'INTEGER', default: 1, nullable: false },
] };

// Disposable synthetic data belongs to the fixture, outside the saved plan.
function initializeHistorical(connection) {
  for (const sql of planTable(oldTable).createSql) connection.exec(sql);
  connection.exec("INSERT INTO items VALUES(1,'example'); INSERT INTO items VALUES(99,'retired'); DELETE FROM items WHERE item_id=99");
  connection.exec('CREATE TABLE unrelated(note TEXT)');
}

const connection = await driver.open(':memory:');
try {
  initializeHistorical(connection);
  const tablePlan = planTableMigration(connection, newTable, {
    id: 'items-revision', allowRebuild: true,
  });
  // Review and save the complete artifact, including its guards and checksum.
  const savedTablePlan = JSON.parse(JSON.stringify(tablePlan));
  const reference = await driver.open(':memory:');
  let physicalTarget;
  try {
    initializeHistorical(reference);
    applyTableMigration(reference, savedTablePlan);
    physicalTarget = {
      objects: (await readSchema(reference, { tables: ['items'] })).objects,
      tables: ['items', 'retired_items'], // retired_items must remain absent
    };
  }
  finally { await reference.close(); }

  const steps = defineMigration({ id: 'items-revision', from: before, to: after })
    .assert('Item', (row) => row.value.isEmpty(), { model: before })
    .transform('Item', (row) => ({ id: row.id, value: row.value.upper() }), { model: before })
    .step({ kind: 'table', plan: savedTablePlan })
    .assert('Item', (row) => row.revision.lt(1), { model: after }).document.steps;
  const inventory = await readSchema(connection);
  const planned = await planPhysicalMigration(connection, before, after, {
    id: 'items-revision', steps, physicalTarget,
    dispositions: Object.fromEntries(inventory.objects.map((item) =>
      [`${item.type}:${item.name}`, item.name === 'items' ? 'replace' : 'preserve'])),
  });
  const migration = fromPlanned(planned, { from: before, to: after }).document;
  const savedMigration = JSON.parse(JSON.stringify(migration));
  const options = { baseline: before, model: after,
    shadowDriver: driver, shadowFixture: initializeHistorical };
  assert.deepEqual((await migrate({ connection }, [savedMigration], options)).applied, ['items-revision']);
  assert.deepEqual({ ...connection.prepare('SELECT * FROM items').get([]) },
    { item_id: 1, label: 'EXAMPLE', revision: 1 });
  connection.exec('CREATE TABLE later_unrelated(note TEXT)');
  assert.deepEqual((await migrate({ connection }, [savedMigration], options)).applied, []);
  assert.equal((await migrationStatus({ connection }, [savedMigration])).upToDate, true);
  assert.equal(Number(connection.prepare("INSERT INTO items(label) VALUES('later')").run([]).lastInsertRowid), 100);
}
finally { await connection.close(); }
```

The table executor preserves row counts, unchanged values/storage classes,
keys/rowids, retained programs and AUTOINCREMENT high-water marks. The
migration executor owns its existing IMMEDIATE transaction and receipt;
it checks the selected target before recording that receipt. A successful
repeat executes no migration DDL/DML and returns `upToDate: true`; an
explicit target still detects drift. The borrowed handle stays open.

Failures in steps, target checks, receipt writes or COMMIT roll back the
active migration. SQLite process-recovery tests establish source-or-committed-
target recovery after interruption, not power-loss durability. Earlier
committed migrations remain committed. Re-running resumes from receipts;
forward repair plans start from the newest file, including later application
edits, rather than replacing it with an older backup.

`backupTo()` publishes a sibling temporary only after a complete copy.
Both hosts copy page by page through SQLite's online backup — Node on the
store's own connection, Bun on a dedicated read-only `node:sqlite` connection
in a worker under the store gate, so on both the calling thread runs while it
copies and an abort from a timer stops it between pages — and rename through
the same publisher, which refuses a target whose `-wal` holds frames or whose
`-journal` is hot. Neither builds a full
database image in JavaScript memory. Both copies include committed WAL;
interruption before rename leaves the previous destination valid, while a
leftover temporary (and, from a killed copy, its `-journal`) is not published.
