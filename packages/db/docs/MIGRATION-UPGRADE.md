# Upgrading migration history to exact identity

New planner and migration-pen output uses `$migration: "0.2"`. Its exact model
endpoints and canonical document receipts prevent a short-hash collision from
authorizing a different artifact. Existing applied 0.1 documents and normal
history rows remain unchanged. Ordinary status/apply refuse unadopted legacy
history and newly pending 0.1 work with `JD0028`.

Use this procedure on a reviewed copy first, then follow the application's
normal backup and rollout procedure. Adoption attests the artifacts and current
model you reviewed; an old checksum cannot prove which colliding document ran.
The protocol is specified in [MIGRATION-FORMAT §5](MIGRATION-FORMAT.md#5-history-and-checksums).

A consistent backup must keep application data, `_jaren_migrations` and
`_jaren_migration_identity` together. Preserve the normal rows' ordering values
(SQLite `rowid` or PostgreSQL `rid`), columns and complete side payloads; an
application-table-only export is insufficient. Use a backend-consistent snapshot,
including committed WAL, rather than copying an open SQLite main file alone
([native backup behavior](HOSTS.md#existing-file-adoption-and-backup)). Reopen a
restored copy and verify its full history against the unchanged reviewed artifacts
before using it. Do not recreate missing receipts from short checksums.

## 1. Preserve applied artifacts before upgrading

Keep each applied JSON file byte-for-byte. Do not change `$migration`, add an
`identity`, re-plan an applied link or reevaluate its module with an upgraded pen.
`defineMigration` and planners now emit 0.2; unchanged JavaScript source can
therefore emit a different document after a dependency upgrade.

For code-first migrations, retain the old lockfile, original modules, dependencies
and model snapshots. Under that pinned old toolchain, use its status command to
identify the complete applied prefix. Capture those emissions to immutable JSON
in a separate reviewed directory, one file per applied history id, in history
order. Keep pending artifacts outside this applied-prefix directory.

For example, run this script from the preserved old checkout, with the explicit
reviewed file list substituted. It refuses to overwrite an existing capture:

```js
import { copyFileSync, constants, mkdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { loadDocument } from '@jarenjs/json/node';

const applied = ['migrations/0001-create.mjs', 'migrations/0002-handles.json'];
const destination = './reviewed-applied';
mkdirSync(destination);
for (const file of applied) {
  const output = join(destination, `${basename(file, extname(file))}.json`);
  if (extname(file) === '.json') copyFileSync(file, output, constants.COPYFILE_EXCL);
  else {
    const document = await loadDocument(file, { what: 'migration', exportName: 'migration' });
    writeFileSync(output, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
  }
}
```

Capture the current model and original shadow baseline under the same pinned
runtime if they are code-generated. Review and preserve those outputs too. If the
upgrade already happened, an isolated checkout with the pinned old runtime can
reproduce emissions for review; that does not prove which artifact originally
ran. Never silently adopt newly emitted 0.2 replacements for applied 0.1 modules.

## 2. Observe and review the complete stored history

After installing the new release:

```sh
mkdir -p ./review
jaren-db history --store ./app.db --out ./review/history.observed.json
```

The JSON contains `version: 1`, the dialect and ordering discriminator, every
normal history row and the current exact side metadata. `rowid`/`rid`,
`applied_at` and `steps` are SQL text projections, so values beyond 2^53 and
fractional PostgreSQL timestamps survive JSON without Number rounding. Raw fields
can be null or malformed for diagnosis; observing them does not authorize them.
The command creates neither history table.

Review the complete ordered prefix against the preserved artifacts, the current
model and the application's actual data. The old id/hash/checksum/count checks
are necessary but cannot recover exact historical identity. Review physical
mappings with their complete owned schema and programs; mappings alone cannot
establish the state of triggers or indexes. Save a complete `physicalTarget`
when the final applied physical artifact does not already carry one.

## 3. Attest exactly that applied prefix

```sh
jaren-db adopt-history --store ./app.db --migrations ./reviewed-applied \
  --observed ./review/history.observed.json --model ./review/current-model.json --yes
```

Add `--physical-target ./review/physical-target.json` for an explicitly selected
complete physical target. Without `--yes`, an interactive terminal asks for
confirmation; unattended calls refuse. Adoption has no `--dry-run`. New history
command misuse exits 2; an authority or runtime failure exits 1.

The first successful result is `{ "adopted": N, "unchanged": 0 }`. These count
legacy receipts attested; no migration step executes. Only the side metadata is
written. Original history columns, ordering values, application rows and reviewed
files remain unchanged. Repeating the exact operation with its original
observation returns `{ "adopted": 0, "unchanged": N }` and writes nothing.

Changed rows, a different model/target/document, appended history, partial side
metadata or a stale observation refuse. Re-observe and review the actual state;
there is no force/allowLegacy switch or automatic metadata repair. An empty
history or a history containing only exact artifacts uses the normal 0.2 workflow
and cannot be relabeled as a legacy prefix.

For an application-managed connection, the equivalent public API is:

```js
import { migrationHistory, adoptMigrationHistory } from '@jarenjs/db';
const target = { connection };
const observed = await migrationHistory(target);
const result = await adoptMigrationHistory(target, appliedLegacyDocuments, {
  observed, model: currentModel, shadowDriver, physicalTarget,
  // Include compileSchema when logical stored-document validation is required.
});
```

Owned `{ driver, path? }` targets return promises and close acquired connections.
Borrowed synchronous targets preserve their value boundary and stay open.
Observation accepts `runtime`, `signal` and `deadline`; adoption also accepts
`physicalTarget`, `shadowDriver`, `registerFunctions`, `compileSchema`,
`expressions` and `batchSize`. Options are closed. Logical row validation is
conditional on `compileSchema`; the native CLI supplies no implicit validator.
PostgreSQL migration/adoption writers require effective `READ COMMITTED` and
refuse stronger transaction snapshots with `JD0021`, preserving caller isolation.
Read-only status/history see their caller's transaction view.

## 4. Extend the reviewed chain with new exact artifacts

Keep the adopted JSON prefix unchanged in the ordinary full migrations directory.
Author and review a new 0.2 tail from the attested current model. Old pending 0.1
files cannot execute; preserve them outside the active directory and deliberately
author/review their 0.2 replacements. `fromPlanned` accepts only current exact
artifacts and refuses recognized 0.1 input with `JL0102`.

```sh
jaren-db apply --store ./app.db --baseline ./review/original-model.json \
  --model ./model.json --migrations ./migrations --dry-run
jaren-db apply --store ./app.db --baseline ./review/original-model.json \
  --model ./model.json --migrations ./migrations --yes
jaren-db check --store ./app.db --model ./model.json --migrations ./migrations
```

The CLI dry run only prints; it still refuses unverifiable legacy authority.
Real apply performs the runner's acceptance checks before reporting success,
including no-pending runs. Model comparison is canonical, while the admitted source retains declaration
order for execution and generated program identities. Shadow replay executes the actual verified legacy
prefix on an independent empty shadow, establishes its attested boundary, then
runs the exact tail. It never copies primary receipts to skip work. Legacy
starting/intermediate exact models remain unknown; adoption establishes the
reviewed current boundary, not unavailable historical facts.

These operations establish different things:

| Operation | Result |
|---|---|
| Physical adoption: `openStore(..., { adopt: true })` | Verifies an existing physical mapping; grants no migration-history authority. |
| Identity attestation: `adopt-history` / `adoptMigrationHistory` | Records exact receipts for the reviewed applied 0.1 prefix without rerunning its steps. |
| New zero-step physical baseline | Starts 0.2 history for an existing schema with no applied migration records; saves a reviewed model-to-itself target. |
| New planner or pen output | Authors a pending 0.2 artifact; the runner applies it and records both receipt families. |

File-only `migrateDocuments`, `streamDocuments` and `jaren-db documents` retain
structural 0.1 compatibility because they have no database history.

## 5. Refusals to resolve before retrying

| Code | Meaning and next step |
|---|---|
| `JD0028` | Legacy authority needs explicit observation/attestation, or pending work is 0.1. Preserve applied files; deliberately author pending replacements as 0.2. |
| `JD0022` | The complete history, observation, exact document or side authority disagrees. Stop and compare the stored state with reviewed artifacts and backups; do not delete or regenerate receipts. |
| `JD0020` | The baseline, adjacent exact endpoints or supplied model disagree. Select the matching model snapshots and full chain without editing applied artifacts. |
| `JD0021` | A draft, target-data check, replay prerequisite or writer setting refuses. Read the named reason; provide the required transform/target/independent shadow or dedicated PostgreSQL `READ COMMITTED` scope. |
| `JD0023` | A malformed migration, failed step or physical acceptance check refuses. Inspect the reason and any classified cause before changing pending work. |
| `JL0102` | `fromPlanned` received legacy input or a model that differs from the exact planned endpoint. Keep legacy files immutable and supply the reviewed current artifact/models. |
| `JD0013` | The call itself is malformed: a misspelt option, a malformed control named in [MIGRATION-FORMAT §6](MIGRATION-FORMAT.md#6-running-and-batching), a migration list that repeats an id, or a runtime clock that does not answer integer epoch milliseconds. Correct the call. An option or a repeated id is refused before any connection is acquired; the clock before the run's first link (no step ran) or, when it stops answering an integer mid-run, before the receipt of that link, which rolls back whole while the earlier links stand (an atomic run rolls the whole chain back). With the shadow (the default), its replay reads the clock first, so a clock refused there leaves the database without a step run. A malformed `batchSize`, `atomic`, `hosts`, `assertionBounds` or runtime record is still a `TypeError`. |

A fresh observation is a review input, not permission to repair authority
metadata. These codes do not replace the application's restore and rollout policy.

## 6. Stricter migration admission

Calls that were accepted, or refused only after work began, now refuse before
a connection is acquired or a link runs:

- A `deadline` that is not a finite number escaped as a raw `TypeError`
  (`deadline is an epoch-millisecond number`); `migrate`, `migrationStatus`,
  `migrationHistory` and `adoptMigrationHistory` now refuse it `JD0013`.
- A `registerFunctions`, `compileSchema`, `onProgress` or `onAssertionPlan` that
  is not a function was ignored, or failed as a raw `TypeError` after an owned
  connection had opened and created its file; it is now `JD0013` before
  anything opens, as is a `shadowFixture` that is not a function (a raw
  `TypeError` before).
- An `expressions` that is not a plain object and a `shadowDriver` without
  `open()` were ignored; both are now `JD0013`.
- A `dryRun` or `shadow` that is not a boolean, and a `shadowPath` that is not
  a string, were read loosely (`dryRun: 'true'` applied the migration for
  real); `migrate` now refuses them `JD0013`.
- `migrationStatus` and `adoptMigrationHistory` read `physicalTarget: null` as
  no target, and `migrationStatus` checked an explicit target only once nothing
  was pending; both now refuse a malformed explicit target `JD0021` before
  acquisition, as `migrate` already did.
- A migration list that repeats an id committed its earlier links and then
  failed the repeated one on the history key (`JD0023`), while
  `migrationStatus` reported that id pending forever; `migrate`,
  `migrationStatus` and `adoptMigrationHistory` now refuse the list `JD0013`,
  naming the id and both positions, before any link runs. A revert/redo chain
  planned without explicit ids repeats the planner's default id
  ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#3-planning-and-the-wideningnarrowing-rule)).
- A runtime record whose `now()` answered a fraction (or a non-finite or
  out-of-range value) ran a link's steps on SQLite and then failed its receipt
  (`JD0023`, rolled back), while PostgreSQL stored the fraction; a run now
  refuses it `JD0013` before its first link, on both.
- A clock that stops answering an integer after that first read failed the
  receipt it could not stamp the same way (`JD0023` on SQLite, the fraction
  stored on PostgreSQL); each receipt's stamp is now refused `JD0013` before
  its insert, on both, and that link rolls back whole while the earlier links
  stand (an atomic run rolls the whole chain back). With the shadow (the
  default) the shadow's replay reads the clock first, so a clock it cannot use
  is refused there, before the database runs any step.
- An owned `{ driver, path? }` target threw some admission refusals of `migrate`
  and `adoptMigrationHistory`, and a non-array list of `migrationStatus`,
  synchronously; every refusal of an owned call is now a rejected promise. A
  borrowed `{ connection }` target still throws, and a target of neither form
  is a `TypeError`, thrown.
- Over a driver whose `open()` answers synchronously (the wasm driver over a
  synchronous handle), an owned call also threw what it met after acquisition
  (a malformed document, a history the list disagrees with, a failed step)
  and an `open()` that throws; these are rejected promises now as well.
- `jaren-db history`, `status`, `check` and `apply --dry-run` created a missing
  `--store` file and reported it as an empty history; they now refuse it
  (`the database file does not exist`, exit 1) and create nothing.
- `jaren-db plan --store` created a missing store and reported its empty
  shape as drift from the from-model, `adopt-history` created it before
  refusing the attestation (`JD0022`), and an `apply` that was only printed
  (no `--yes` and nobody to ask, or a declined confirmation) left an empty
  store behind, as did an `apply` without `--yes` that found nothing pending;
  the first two now refuse a missing store the same way, the printout reads it
  as the empty database the confirmed apply creates, and the apply with
  nothing pending only reports. These hold for a `--store` named by a plain
  path; a `file:` URI reaches SQLite as written, and without `mode=ro` or
  `mode=rw` it still creates a missing file.
- `jaren-db apply` of pending work onto a database that drifted from its target
  exited 0 and left the verdict to the next run; it now reports the applied
  links and exits 1 naming the drift, as the no-op rerun does.
- On PostgreSQL, `migrationStatus(…, { model })` compared only the rule
  programs of a table the store owns, so a store whose index, column, foreign
  key, trigger or interval or temporal CHECK another writer altered, or whose
  table is gone, read
  as current (`drift: null`) while the next open refused it (`JD0002`). It now
  verifies every table the store owns as the open does and names the first
  one the open would refuse (MIGRATION-FORMAT §12): a status read that reported
  `upToDate: true` over such a store now reports the drift.
- On PostgreSQL, `migrate(…, { model })` accepted a link after verifying its
  collections, join tables and rule programs only, so a link whose `sql` step
  dropped or changed an entity's index, column or foreign key committed and
  the next open refused the table (`JD0002`). Acceptance now verifies every
  table the store owns as the open does and refuses such a link `JD0023`
  before it commits (MIGRATION-FORMAT §10): bring the table to the model
  within the link, or leave the edit out of it.

### Rebuilt PostgreSQL tables

A PostgreSQL rebuild step left the table's primary key under the temporary
table's name (`<table>__rebuild_pkey`); it restarted an allocated key's
sequence at 1, so the next allocations collided with copied keys and, once
past them, could hand out again keys the table had handed out before; and it
renumbered `rid`, so an entity read with no ordering could answer its rows in
another order. A rebuild now continues every sequence from the old table's
next value and past the copied values, keeps each row's `rid`, and gives the
key `<table>_pkey` where no other relation holds that name
([MIGRATION-FORMAT §10](MIGRATION-FORMAT.md#10-the-rebuild-procedure)). Plan
an unapplied rebuild document again.

A rebuild also left the table open to writers while it ran, so a row another
session committed after the copy read the table was dropped with the old
table, silently. A rebuild now blocks writers to that table until it commits:
its first statement is `LOCK TABLE "<table>" IN SHARE ROW EXCLUSIVE MODE`, held
to the end of the link (of the chain, in an atomic run). Reads go on until the
old table is dropped. A waiting write continues against the rebuilt table once
the link commits; through a store it is refused `JD2005`, `class: 'busy'`,
`retryable: true`, if its wait outlasts the driver's `lockTimeoutMs` (5000 by
default). Plan a rebuild of a table under write load with that wait in mind.

A table an earlier release rebuilt needs no rename: the store reads the name
of the table's key constraint from the catalog when it opens, whatever the
server called it (`<table>__rebuild_pkey`, or the number PostgreSQL appends to
a taken key name, `Post_pkey1`). Its allocated key's sequence needs repair
once, per key, with the store's schema on the search path; here `Post` keys by
`pid`:

```sql
SELECT setval(pg_get_serial_sequence('"Post"', 'pid'),
  GREATEST(nextval(pg_get_serial_sequence('"Post"', 'pid')), COALESCE((SELECT max("pid") FROM "Post"), 0) + 1), false);
```

It sets the next key past the highest key the table holds, and never moves
the sequence backwards. Keys deleted from the top of the table before that
rebuild were forgotten with its old sequence: if anything outside the table
still refers to one, advance the sequence past it by hand. The `rid` order
that rebuild gave the rows stays.

One difference from SQLite remains. A rebuild of an entity that another
object depends on — a foreign key, another entity's or its own, or a view —
is refused `JD0023` naming the dependent as the server does, and the link
rolls back whole: PostgreSQL refuses to drop a table another object depends
on, and the rebuild re-points nothing.

## 7. Stricter reads and exact sums

Store reads that silently ignored a mistake, or answered differently from
the query engine, now refuse by code or answer what the engine answers:

- A graph-load specification (`load`, `page`, `loadCursor`, `explainLoad`)
  with a member no node reads — `wher` for `where` — loaded, and tracked,
  every row, and `null` or a string loaded everything too; such a
  specification is now `JD0032` naming the nearest member, as is an include
  entry that is neither `true` nor a plain object (a raw `TypeError` for
  `null` before) and a `maxDepth` inside an include, which bounds the whole
  graph from the root.
- The options of `load` and of a collection's `execute` and `query` ignored a
  misspelt member (`signl`, `profle`, `strictStreamin`); they are now
  `JD0013` naming the nearest member, as `all()` and `page()` already were,
  and `execute(doc, { strictStreaming: true })` is `JD0013` where it was a raw
  `TypeError`. `null` in place of those options — `execute(doc, null)`,
  `query(doc, null)`, `load(spec, null)` — was read as no options; it is now
  `JD0013` (options must be a plain object), as `all(null)` and
  `page(spec, null)` already were. The options of an entity query's `execute`,
  cursor and `explain`, of `loadCursor` and of a collection's `explain` are
  closed the same way (a cursor and `loadCursor` keep `tracking`), and on all
  of these calls a malformed `signal`, `deadline`, `strictStreaming` or
  `externals` value is `JD0013` where it was ignored — a `deadline` that is not
  a number was a raw `TypeError`.
- An entity query over a member name SQLite's path grammar cannot spell (an
  embedded `"`) threw an uncoded `Error` on SQLite; it now runs in the engine
  there, as a collection query does (`explain()` names `bind.path`, strict
  mode refuses `JD0010`), and a graph load over such a name is `JD0032`. A
  profile's mandatory predicate (`profile.predicates`) over such a name also
  threw that uncoded `Error` on SQLite; it runs in the database or not at
  all, so the query is now refused `JD0011` and the graph load `JD0032`.
- On SQLite a member name holding a backslash was read through JSON escapes:
  a patch could store an invalid escape that made every later read of the
  collection a raw `SyntaxError`, and a filter or a generated index column
  read another member. The path is now escaped. A file created before this
  release with an index over such a member is refused at open (`JD0002`,
  naming the generated column); rebuild the index with two planned
  migrations, one dropping it and one declaring it again.
- On PostgreSQL a literal comparison, a bound list and a string operator over a
  collection member or an entity's document member read the member's typed
  extraction alone — the indexed column itself — so the planner prices the
  value's true selectivity where a `CASE` over `jsonb_typeof` hid it: under a
  profile with `refuseFullScan`, a value the table's statistics show to be
  common is now refused `JD0011` as the sequential scan it always was, where
  the old estimate of one row admitted an index plan reading the same rows.
  A rare value still seeks; narrow the predicate or run that query without
  the profile.
- On PostgreSQL one statement now carries at most 128 leaf predicates, counted
  once the planner has regrouped (a membership list is one leaf; an `$or` of
  `$and` pairs or a top-level `$and` of `$ne` counts per leaf, as does each
  comparison between two bindings that refines a join, and the profile's
  mandatory predicate is included), because a longer chain is priced into an LLVM
  compile the server cannot interrupt. A query document past the bound runs in
  the engine where it was native (`predicate.termBound` in `explain()`,
  `JD0010` under strict mode, and under a profile `JD2007` past `maxRows` or
  `JD0011` under `refuseFullScan`), and a `load({ where })`, `explainLoad` or
  native `mutate()` past it, which ran natively before, is refused `JD0032` or
  `JD0038` naming the bound. Shorten the chain, spell equalities on one member
  as a list, or run the read through `execute()`, where the engine answers it.
  An inequality, or a comparison under a `$not`, between a member read from the
  document and an external operand counts four terms (it compiles several
  times slower than any other leaf), so a chain of more than 32 of them runs
  in the engine where it was native before, with the same answers, and under
  `strict: true` it is now refused `JD0010` (`predicate.termBound`) where it was
  native: run it without `strict`, or shorten the chain. A member's membership
  in an external list counts sixteen (four in its own column), so a chain of
  more than 8 distinct lists over a document member is the engine's too; a
  member in its own column, an ordering, an equality and a comparison against a
  literal count one.
- On PostgreSQL `explain().budget.estimatedRows` is now the planner's own
  estimate, `{ rows, source: 'postgresql-planner' }`, for a native plan, where
  it was `'unavailable'` (the `'available'` the declaration also named was never
  produced), and `explainLoad` asks the server for it, so it answers a promise
  where it answered a value: `await` it (SQLite's stays a value). `explain()` of
  a native plan makes one more round trip on PostgreSQL.
- On PostgreSQL an external operand compared with an entity column now answers as
  the engine does: a `$ne` against an external of the column's other type matches
  every present value (it matched none), a boolean column equals and orders
  against neither a string nor a number, and a boolean or object external sends
  the call to the engine, as it does on SQLite: strict mode refuses it `JD0010`
  and `refuseFullScan` `JD0011`, where it ran natively. A profile's mandatory
  predicate comparing a column with such an external is refused `JD0011`, as it is
  on SQLite; it filtered by a wrong answer before.
- A number that an integer column of an adopted table cannot take as its own type
  (a fraction, an infinity, a magnitude past 64 bits) compares as the integers the
  comparison admits (`qty < 2.5` is `qty <= 2`). On PostgreSQL `execute`, `load` and
  `mutate` refused it `JD2005` (`invalid input syntax for type integer`); an integral
  literal outside a `smallint` or `integer` column's own range still is.
- A graph load answered wrongly in three shapes. A `count: true` include counted
  every related row whatever the profile admitted (the related entity's allow-list
  and mandatory predicate now hold the count, as they hold the rows an include
  loads), so a profile's count shrinks to the rows it lets the caller read and is
  refused as the rows would be: `JD0011` when the profile does not list the
  related entity, `JD0032` when that entity's predicate names an external or
  pushes the load past the term bound. A
  many-to-many include with a `where`, or over an entity that a profile gives a
  predicate, was refused `JD2005` on both engines; it now filters inside its
  subquery. And on SQLite a relation holding both a `where` and a nested relation
  with its own `where` bound the two filters' values in the wrong order, so the
  load answered other rows than it asked for; each filter now takes its own.
- A `NaN` literal in a comparison is answered where the query is planned: it
  equals nothing, orders against nothing and differs from every present member,
  so `$ne` is the existence test and the other comparisons are constant `false`.
  On SQLite it bound as `NULL`, which a negation turned into an unanswered row,
  and on PostgreSQL it sorted above every number, so `$not` of it, `$ne` and a
  `load({ where })` answered other rows than the engine.
- A collection `$sum` or `$avg` over a `number` member answered SQLite's
  compensated or PostgreSQL's exact sum; it now runs in the engine, whose
  left-to-right addition is the documented answer (`plan.floatingAccumulation`
  in `explain()`, `JD0010` under strict mode) — slower where it was native.
  The pushed `$where` still narrows the fetch, but every selected row is now
  read and added in the engine where one aggregate row was read: a profile's
  `maxRows` bounds those rows (`JD2007` past it), and a live registration of
  such a sum re-runs the whole document on every invalidation instead of
  keeping a running total.
  An `integer` one stays native while every partial sum is exact, and a run
  past that bound is answered by the engine over the rows the pushed
  `$where` selects (`explain().fallback.construct` `'accumulation'`; a
  profile's `maxRows` and `refuseFullScan` bound those rows) or, under strict
  mode, refused `JD0010`. The sum is now
  folded as a double, so a total past `2^53` is no longer a `JD2003` on
  Node's SQLite binding, a group past int64 no longer a `JD2005`, and an
  average inside the bound no longer rounds twice on PostgreSQL; the int64
  overflow fallback is gone with them (`explain().fallback.construct`
  `'overflow'` and the reason `bind.overflow`): a run that overflowed is now
  the `'accumulation'` fallback, and strict mode refuses it, where the
  overflow fallback answered even under `strict: true`. A native temporal
  bucket's `$sum` or `$avg` over `integer` readings (a `$time-bucket`
  `$groupby`, `$resample`'s `sum` and `mean`) carries the same guard: such a
  bucket past int64 was a `JD2005` and past `2^53` a `JD2003` on Node's
  SQLite binding, and its average rounded twice on PostgreSQL; it is now
  answered as any other grouping is. A cursor over a whole integer `$sum` or
  `$avg` — a collection's, or a physical entity's column — is now `buffered`
  (`bind.accumulationWhole`), so `strictStreaming: true` declines it
  `JD0037`, as it declines the floating one. On PostgreSQL an `integer`
  member holding a JSON number past the double range, which only trusted
  SQL or another writer can store, is now refused by such a pushed sum or
  average (`JD2005`, class `overflow`, aborting an open transaction with
  `JD2088`) where it answered the engine's `Infinity`; SQLite still answers
  `Infinity`.
- A temporal bucket's `$sum` or `$avg` over a `number` reading (a
  `$time-bucket` `$groupby`, `$resample`'s `sum` and its default `mean`)
  answered the database's own sum, which is not the engine's left-to-right
  addition — over `1e16, 1, -1e16` the store answered `1` where the engine
  answers `0` — and on SQLite raised `JD2003` or `JD2005` over integer-valued
  readings the engine sums. It now runs in the engine
  (`series.floating-accumulation` in `explain()`, `JD0010` under strict mode)
  over the rows the series index still selects: slower where it was native,
  and a profile's `maxRows` now bounds those fetched rows (`JD2007` past it)
  rather than the buckets. A `$time-bucket` `$sum` or `$avg` over
  `['number', 'null']` that meets a `null` reading, which the store answered,
  is now the engine's `JQ2001`, as a collection's is; `$resample` still skips
  the `null`, and `$min`, `$max`, counts and `integer` readings stay native.
- An ordering over a member of more than one type (`type: ['integer',
  'string']`) was pushed, answering an order the engine refuses (`JQ2005`);
  a query now leaves it to the engine, and a graph load refuses it `JD0032`.
  A `$sum`, `$avg`, `$min` or `$max` over such a member — collection or
  entity, whole, grouped or in a temporal bucket — was pushed too, answering
  where the engine refuses the mixed sequence (`JQ2001`), and differently on
  SQLite and PostgreSQL; it now runs in the engine.
  On PostgreSQL a root `load({ orderBy })` over a document member compared
  the raw `jsonb` values — strings under the database's default collation, a
  JSON `null` apart from a missing member — where an include and a query
  order a string by code point and read the two as one empty key; the root
  load now orders as they do.
- Two query documents differing only in member order — of a `$for` or
  `$let` binding object, or of a `$return` object — no longer share a cached
  plan. On one store the second answered in the first one's row order and
  output member order, and a reversed correlated binding that reads a name
  bound after it answered the first document's rows where it refuses
  `JQ2006` — through `execute`, `explain`, transaction views, a collection's
  `query` cursor, `mode: 'rerun'` live registrations and the XQuery
  front-end's two clause orders. Two graph-load specifications differing
  only in the member order of an `include` shared a statement the same way:
  `load` and `loadCursor` answered the second in the first one's output
  member order. Each member order is now its own statement-cache entry
  (`store.stats().statementCache` counts a reordered document or
  specification, even one whose only change is clause order, as a miss), and
  a predicate pushed as a registered SQL function registers one function per
  member order.
- A collection query whose filter or return reads the collection root
  outside its binding — `{ $count: '$[*]' }` or `'$[0].id'` in a projection,
  a nested query over `$[*]`, the root inside a path filter
  (`$it.xs[?@ == $[0].n]`), a filter comparing with a count of the
  collection — was answered over what the plan handed the engine: one row
  at a time (a count of the collection answered 1 for every row), the rows a
  pushed filter or window kept, or on node:sqlite the row alone inside a
  registered SQL function; it now runs in the engine over the whole
  collection (under a profile, the rows its mandatory predicate keeps) and
  answers what the engine answers, `explain()` naming the reason (`'$'`)
  where a narrowing was dropped, so `strict: true` refuses it `JD0010` (the
  formerly native shape included), a profile's `maxRows` bounds and
  `refuseFullScan` refuses that whole read, and a live registration that
  would evaluate it a row at a time (rows, a window, an event-time view's
  operand filter) re-runs, the reason named, where `mode: 'incremental'`
  refuses it `JD0051`.
- A scalar `after` over a unique column that may hold NULL — a member the
  model declares nullable (`['string', 'null']`) or does not require; a key
  never does — ordered with its NULLs last (descending, or ascending with
  `$empty: 'greatest'`) answered the rows that hold a value and left every
  NULL row out of the walk without a word, since the cursor's comparison is
  neither true nor false for them. It is now `JD0032` naming `page()`, whose continuation
  carries the null placement. With the NULLs first the cursor stands, and a
  walk whose first page holds only NULL rows still cannot advance, because a
  row without a value carries none to resume from.
- A continuation compared its ordering as the text a serializer wrote, so one a
  host kept in a PostgreSQL `jsonb` column (which orders the members of an
  object by length) came back refused `JD0035`, the message naming the same
  ordering twice; its terms are compared member by member now and it resumes.
- Every page of a keyset walk compiled its own statement, because the
  continuation's values were part of the statement-cache key. They are bound by
  each call now, and the key holds only which order keys are NULL, so a walk
  shares one entry per shape: `store.stats().statementCache` reports a walk of
  pages as one miss for the first page, one for each shape of continuation and a
  hit for every other page, where it reported a miss (and, in a small cache, an
  eviction) for each. Every page still checks its continuation against the
  ordering (`JD0035`).
- `explainLoad` read no option it was given beyond `profile`, so a misspelt
  `profle` explained the load under no profile and said so by answering; it
  takes `profile`, the one option its declaration lists, and refuses another
  member `JD0013` naming the nearest one — a `signal` or a `deadline`, which it
  never read, included.
- In a collection query a literal `$get` over the binding or over a member the
  schema types `object` now plans as the member path it names, and a
  comparison of two paths the schema types as scalars plans native across JSON
  type families (SQLite, PostgreSQL and Bun alike; `node:sqlite` no longer
  registers a function for either). A `$get` whose name SQLite's path grammar
  cannot spell (an embedded `"`) therefore runs in the engine there,
  `explain()` naming `bind.path`, where `node:sqlite` answered it through a
  registered function; strict mode refuses it `JD0010`. A `$get` that feeds a
  string operator keeps its plan unless the member is typed `string` alone,
  because the engine raises on a subject of another kind. An entity query is
  unchanged, apart from the sentence `explain()` gives `predicate.joinTerritory`,
  which now also says an entity query compares two members of one non-null
  number or string family alone.
- On SQLite a comparison of a member the schema lets hold several kinds
  (`['string', 'number']`) read its index column for every kind of operand,
  and that column holds the first type's: a number stored under a `TEXT`
  column is the text of the number, so over `x: 2` indexed as text
  `$eq: ['$it.x', 2]`, an ordering against a number and an external number all
  answered by text or by the spelling of the bound number, and missed the row.
  Only the first type's kind reads the column now, and a number reads the
  document, so a number comparison on such a member no longer seeks its index
  (a string comparison still does); a table created later restores the seek
  ([§18](#18-an-indexed-member-of-several-types)).
- On PostgreSQL a query's path with a step `#>` reads off either container
  answered rows the query engine and SQLite do not: `$it.u['0']` also matched
  an array's first element, `$it.u[0]` an object's key `"0"`, and the member
  names `-1`, `+1` and ` 1` matched an array's elements. A query reads such a
  path guarded now. The generated columns keep their definitions, so no
  database reads as drifted. Where the schema leaves the step's container
  open (no declared `type`, so an array and an object both conform) a
  comparison, an ordering or a grouping reads the guarded document instead of
  the indexed column and no longer seeks that index (a column held under the
  guard is read and seeks again, §47), and a declared interval's
  exact `$overlaps` holds the document to the span's container beside its
  bound columns; where the schema declares the container (`type: 'array'` for
  an index step, `type: 'object'` for a digit name) the column and its index
  are read as before. The columns, the CHECK and the store's own interval
  check were left reading an object's key `0` for an index step; they read it
  as the query does now (see [§21](#21-a-path-with-an-index-step-reads-an-array-and-nothing-else)).
- A grouping whose `$orderby` names an integer `$sum` or `$avg` ran in the
  engine and now lowers beside the sum's exactness guard: a group with no value
  orders as `0` (a sum) or as the empty key (an average), equal values by first
  appearance, and a group past the bound answers the call from the engine
  (`explain().fallback`, `JD0010` under strict mode). A window over such groups
  keeps running in the engine, now named `plan.windowedAccumulation`
  (`JD0010` under strict mode), because the guard of a group the window leaves
  out is never read.
- An entity grouping over a compound physical key (an adopted table whose
  primary key spans several columns) whose order leaves two groups tied — an
  aggregate, or a key that leaves another group key unordered — now runs in the
  engine (`entity.groupOrder`, `JD0010` under strict mode); it answered the tied
  groups by independent per-column minima of the key rather than in the
  engine's order of first appearance. An order that names every group key
  lowers as before.
- A `$sum` or `$avg` over a member declared `integer` and also `number` (in
  either order), or over an adopted column whose codec is not `integer`,
  grouped, whole or in a temporal bucket, now runs in the engine
  (`plan.floatingAccumulation` for a collection, `entity.projection` or
  `entity.scalarAggregate` for an entity, `series.floating-accumulation` for a
  bucket; `JD0010` under strict mode): the planner read the first declared type
  and added with SQLite's compensated sum, which rounds where the engine adds
  left to right. Such a member is no longer a temporal instant
  (`instant-not-integer`).
- In one collection grouping the nullable form of a sum (`$if` over `$exists` of
  the non-null values) and the plain sum of the same member shared one
  aggregate, so one of them answered the other's empty value; they are two
  aggregates now, `null` and `0` for a group with no value.
- On PostgreSQL a collection group ordered by a key, or a `$distinct` ordered by
  its projected path, ordered a number by its digits (`10, 100, 2, 9`) and a
  string by the database's collation; the key is read at its own kind for the
  order now, so a number orders by value and a string by code point.
- A join's equality between two entity columns was an edge whatever the
  columns held. A string column against an integer one paired by SQLite's
  affinity (`'1'` with `1`) where the query engine pairs nothing, PostgreSQL
  refused it (`JD2005`, `operator does not exist: text = numeric`), a column
  whose property is a union of kinds (`['integer', 'string']` over a text
  column), or whose schema type is not what its codec stores (an `integer` over
  a text column), joined an integer column the same way, and two adopted
  columns that read a NULL as a present `null` (`null: 'null'`) paired nothing
  in SQL where the engine equates the nulls. An equality is an edge now only
  between mapped columns of ONE comparison family — the family the column
  stores and the engine decodes — neither a boolean, and not two columns that
  can each read a NULL as a present `null`. A nullable member whose NULL reads
  back as no member (every store-owned column, and an adopted one declared
  `null: 'absent'`) still joins natively, against a key or against another such
  member; a foreign key no property declares compares as the key it references.
  Any other equality runs in the engine and answers what the engine answers
  (`entity.joinKey` when it alone would connect a binding,
  `entity.conjunctBinding` beside a real edge; `JD0010` under strict mode),
  among them a column whose property declares no type, which joined natively
  while it was paired by text and now does not. The comparisons that refine an
  edge (`$ne`, `$lt` and the rest between two columns) and a navigation hop's
  correlation follow the same family rule, and refuse a column that can read
  any NULL; a refinement over a column that reads a NULL as a `null` runs in
  the engine too, where SQLite dropped the rows the engine's difference of a
  `null` keeps.
- A join the planner no longer takes does not maintain a live view incrementally
  any more: the view of a join over an equality that is no edge re-runs on
  invalidation (`live.mode` is `rerun`, naming the reason), fetching both tables
  whole for each read, and `mode: 'incremental'` over it is `JD0051`; the
  equality of a nullable foreign key against its key stays maintained
  (LIVE-FORMAT §7).
- An unordered entity grouping over a connected join of two or more bindings ran
  in the engine (`entity.projection`) and lowers now on SQLite to one statement
  over a derived table of the join: the groups come out in the engine's order of
  first appearance, keys and aggregates read either binding, and a group past an
  integer sum's bound answers the call from the engine, as for one binding. On
  PostgreSQL a join of any layout is grouped by the engine
  (`bind.entityGrouping`, `JD0010` under strict mode); an ordered grouping, a
  window over groups, the nullable form of a sum and a return that reads a whole
  binding stay in the engine everywhere.
- A grouped `$sum`, `$avg`, `$min` or `$max` over an entity column whose NULL
  reads back as a present `null` skipped the NULL on SQLite where the engine
  refuses the sequence (`JQ2001`), and a grouping ordered by such a key ordered
  the `null` group where the engine refuses to order a `null` (`JQ2005`). Both
  run in the engine now (`entity.projection`, `JD0010` under strict mode) and
  raise what it raises; the aggregate has run natively again since, as
  [§20](#20-a-grouped-fold-over-a-null-reading-column-counts-its-nulls) says.
- A column that stores a boolean while its property claims another type (a
  string over a `boolean` codec, which the model refuses now: section 8) was
  ordered and folded as 0/1 by an entity
  `$orderby`, by the ordering of groups and by a grouped `$min` or `$max`, where
  the engine refuses a boolean (`JQ2005`, `JQ2001`). They run in the engine now,
  as they always did for a property that claims a boolean.
- A live query over an entity grouping was registered as an incremental join,
  and once a group held several rows it drifted from a fresh run (after one
  insert it held `[{ a: 'u1', n: 1 }, { a: 'u1', n: 1 }]` where `execute`
  answered `{ a: 'u1', n: 2 }`). It re-runs on invalidation now: `live.mode` is
  `rerun` (LIVE-FORMAT §7). `mode: 'incremental'` over any entity grouping,
  which was accepted and drifted, is `JD0051` naming the reason.
- A member of an entity named `rowid`, `oid` or `_rowid_` (in any case) shadowed
  that spelling of SQLite's row identity: the statements that order a table's
  rows by it read the member's values, not the insertion order. A join, a fetch
  and a load came in the member's order, and rows that tied on it came out in
  another order from a native join than from the engine, so an ungrouped join
  answered differently from `pushdown: false`. Those statements read the first
  of the three spellings the table does not name now, which is the insertion
  order, so the join, the fetch and the load agree again and a table that held
  such a member answers its ungrouped joins in insertion order from this
  release. A table that names all three has no spelling left: a query that must
  order its rows runs in the engine (`bind.identity`, `JD0010` under strict
  mode).
- A window over an object or array constructor of member paths, literals and
  operators that cannot raise (`$default` over member paths and literals;
  `$upper`, `$lower` and `$string-length` over a member the schema types exactly
  `string`; `$count` and `$exists` over a member path), such as
  `select(p => ({ id: p.id, s: p.s.upper() })).skip(10).take(5)`, fetched every
  candidate row and ran in the engine. On a collection it plans `row` now: the
  window is in the statement (`LIMIT`/`OFFSET`), only the rows of the window are
  fetched and projected, and `explain().residual.reasons` still names
  `flwor.projection`. A count of such a constructor is a `COUNT(*)` on a
  collection and on an entity, and `strict: true` accepts it where it refused.
  A pushed conjunct that runs as a registered function keeps a collection's
  window or count in the engine, under the reason `plan.registeredFunction`.
  The engine evaluated the constructor for every row, so a document that
  violates its schema (inserts are unvalidated without a `compileSchema` hook)
  raised `JQ2001` from a row outside the window, or from any row of a count; a
  row the statement does not read raises nothing now. Likewise a row of an
  adopted table that its codec cannot decode (invalid text in a `date` or
  `datetime` column, which only trusted SQL writes): the engine raised `JD2003`
  decoding it, and a count reads no row, as a count of the bare binding or of a
  constructor of member paths already did. A profile's `maxRows` and `maxBytes`
  bound the rows of the window, or the one row of the count, where they bounded
  every candidate; its engine limits (`resultItems`, `sequenceItems`, `steps`)
  bound only what the engine still evaluates, a window's rows each alone, so a
  limit smaller than the window no longer refuses it. For the string operators, a
  member of two types or that may be `null`, an untyped member, an epoch column,
  an adopted column that stores another kind than its type claims or reads a
  NULL as a present `null`, and a path with a negative index keep the plan they
  had; `$exists`, `$count` and `$default` take a member of any type, so over such
  a member they change from `set` to `native` or `row` as well. Any other
  operator, a path that expands and every entity window over an operator
  projection keep the plan they had. A live count of such a constructor re-runs,
  as it did.
- A `$distinct` of an object constructor of member paths and literals, a
  collection's `$distinct` ordered by paths other than the one it projects, and
  an entity's `$distinct` of mapped columns ran in the engine (on a collection
  under `plan.distinctProjection`, on an entity under `entity.notFlwor`). They
  plan `native` now, in the order the engine meets the rows (an ordering by
  other paths numbers the rows in that order and takes each group at its first
  row, a row without the key staying in the ordering where `$empty` places it),
  and `strict: true` accepts them where it refused. A profile's `maxRows`
  bounds the groups the statement returns, where it bounded every row the
  engine path fetched, and on an entity `maxBytes` bounds each group's item; a
  collection's statement reads no document, so `maxBytes`, which bounds the
  documents a fetch returns, bounds none of its groups (a distinct of one path
  already answered so). Its engine limits (`resultItems`, `sequenceItems`,
  `steps`, `depth`) bound only what the engine still evaluates, so a limit
  smaller than the distinct, or than the depth of its constructor, no longer
  refuses it. A constructor, or an
  ordering by other paths, beside a conjunct that runs as a registered function
  stays in the engine (`plan.registeredFunction`), and an order key reached by a
  negative index does too. A live registration of any of them re-runs, as it
  did; only its reason reads "this grouping or distinct projection needs
  set-level maintenance" where it named the planner's, and an entity's reads
  "an entity grouping has no bounded tuple accumulator". An entity `$distinct`
  lowers on PostgreSQL over one table, an adopted one or a store's: a join is
  the engine's (`bind.entityGrouping`), and a
  `$distinct` of a table with a compound physical key is the engine's
  (`entity.groupOrder`).
- A `$distinct` leaf or a `$groupby` key whose member the schema lets hold an
  object or an array behind a scalar first type (`['string', 'object']`), and a
  path reached by a negative index, ran natively, grouped by the member's text.
  SQLite stores the members of an object in the order they were written, so two
  objects the engine holds equal (`{"p": 1, "q": 2}` and `{"q": 2, "p": 1}`)
  were two items, or two groups; and a negative index through a tuple was typed
  by the schema's `items` where the last element of a short tuple is a prefix
  item. Those keys stay in the engine now (`plan.distinctProjection` for a
  distinct, the grouping's reason for a `$groupby`). A keyed live `$distinct` of
  such a path was maintained (its answers came from the engine, so they were
  right) and re-runs now, with the planner's reason, so `mode: 'incremental'` is
  refused (`JD0051`); a live `$groupby` keyed by one is maintained as it was. A
  member of two scalar kinds (`['string', 'integer']`, `['boolean', 'integer']`)
  or one that may be `null` is unchanged.
- A group key or a distinct leaf that reads a number grouped `2.0` apart from
  `2`: SQLite by their JSON types (`real` and `integer`), PostgreSQL by the
  scale a number was written with, where the engine holds them equal. A store
  writes `2` for both, so the second spelling reaches a document only through a
  write the store did not make (trusted SQL, a migration fold). They are one
  key now: a key that holds a number is read as the number the engine parses (a
  double on SQLite, the numeric itself on PostgreSQL; a member that may also hold
  a string reads a number so and every other scalar as it is stored).
- A group key or a distinct leaf over a `number` or `integer` member that holds a
  whole number beyond ±(2^53 - 1), however written (a nanosecond timestamp, as a
  client that writes doubles leaves it), raised `JD2003` on SQLite when the
  statement read it as an integer, for a single-path `$distinct` and for a
  `$groupby` key. It answers now, and so does every compound and every ordered
  distinct that reads such a leaf, because a key is read as the double the
  engine parses and the driver is never asked for the integer; the answers are
  the engine's. A member that holds such numbers was still refused `JD2003` on
  SQLite where it was read as a value and not as a key (a plain projection of
  it, a native `$min` or `$max` of it, whole, grouped or in a bucket); every one
  of those reads is the double the engine holds now.
- A member named `__proto__` in a projection, in the return of a `$groupby`, in
  the aggregates of a temporal bucket, in the properties of an entity read back
  from its row and in the document a change capture builds from a row was
  dropped from the item or document built, by an assignment that does not make
  an own member of that name; the engine kept it. The decoders define the member
  now, so a native statement and the engine answer the same item for such a
  name. This corrects an answer that differed: no query that answered right
  changes.
- A member named `__proto__` in a document written through an entity's
  `create()`, `update()`, `add()` or `put()` was dropped from the stored
  document (the write assigned it by name), a default declared on it was not
  applied, and a relation member named so made every `create()` refuse (the
  write asked whether the document had the member with `in`, which is true of
  every object). The write defines such a member as an own property and asks
  the document itself, so it is stored, defaulted and read back like any other
  member; a document that carries a value under a relation's name is still
  refused as a projection.
- A path with a negative index through a tuple (`prefixItems` beside `items`)
  was typed by the schema's `items`, so an `$orderby`, a string operator or a
  `$min` over it answered natively where the engine raises (`JQ2005`,
  `JQ2001`) for a short array whose last element is a prefix item. The schema
  places no negative index through a tuple now and such a query runs in the
  engine, which raises; a negative index through an array with `items` alone is
  typed as before.
- On PostgreSQL an entity's document was read through `#>` for every path, so an
  entity predicate, a projected leaf or an ordering over a member under an open
  container read the key `"0"` of an object as the element `0` of an array
  (and `"00"` or `" 1"` as indexes): `$exists: "$b.u['0']"` matched an array,
  and a load or an included relation ordered by `$it.u[0]` ranked an object's
  member. Entity documents are read through the same guarded document a
  collection's are, so PostgreSQL answers what SQLite and the engine answer.
- A `$where` whose `$and` held another `$and` ran a conjunct no statement can
  spell as the registered function of a sibling conjunct (the planner indexed
  the caller's document by the flattened conjunct number), so such a query could
  answer rows the engine rejects. Each registered function now carries the
  fragment the caller wrote, at the place the caller wrote it.
- A string operator (`$starts-with`, `$ends-with`, `$contains`) over a member
  typed with another kind besides `null` (`['string', 'integer']`) was
  translated and answered the rows of the strings, where the engine raises
  `JQ2001` on the number a conforming document may hold. Such a member,
  spelled as a path as it already was spelled with `$get`, is the engine's
  (`predicate.stringSubject` in `explain()`), raises, and on PostgreSQL is
  refused by `strict`. So is one over an adopted column whose policy is
  `null: 'null'`, which reads a NULL back as a present `null`. A member typed
  `['string', 'null']` is unchanged: it stays native, and a stored `null`
  answers false there where the engine raises (MODEL-FORMAT section 10.6).
- An `$orderby` over an entity member that maps to an epoch column
  (`column: "integer"`) and admits `null` was translated, reading the member's
  `null` as an unknown, though the document keeps the `null` there
  (MODEL-FORMAT section 9.3); the engine raises `JQ2005` on it. Such an
  ordering is the engine's, and raises.
- A native `$resample` bucket skipped a row that carried no reading as it skips
  a `null` one, where the temporal kernel refuses it (`JQ2001`: a reading is a
  finite number or `null`, and an absent one is neither). A reading the schema
  leaves optional is now counted where it is absent, and a bucket that meets
  one hands the question back to the engine, which raises (counted in
  `stats().series.diverted`, as a missing instant is). A `count` bucket ignored
  its reading altogether, so it answered over a reading that is not a schema-typed
  number; it needs one now, as every other aggregate does, and a document
  without one runs in the engine (`value-not-numeric`; `strict` refuses it). The
  extra count of rows without a reading costs a native bucket over an optional
  reading measurable time on large collections; a schema that requires the
  member pays nothing.
- An event-time live view (`eventTime`) that meets a reading or an instant the
  temporal kernel refuses raised the kernel's own uncoded `TypeError`, from
  registration and as the error of a view the write reached; it is `JQ2001`
  now, the code a fresh run raises.
- An event-time `$resample` view with a `fill` of `null` or `zero` built the whole
  ladder between two readings far apart however large `live.maxMaintained` was;
  its empty positions are counted with the result now when the ladder follows the
  data (a window open at `start` or `end`), and a ladder past the bound is `JD2060`
  (the view closes, as any live view past its bound does); a window declared at
  both ends is the author's bound and registers as before.
- A cursor whose `deadline` clock aborts the cursor's own signal ended as an
  exhausted cursor, a short page with no more to read; it is `JD2072` now.
- `explain().series.range` named the last bound a conjunction held; it names
  the tightest (the larger lower bound, the smaller upper one), and a literal
  bound beside a parameter's (`at >= 100 and at >= $x`) is now reported where
  it was lost, so that selection is classified as a range.
- A live result row was the capture record's own object, so an observer that
  rewrote its record rewrote what the registrations served; each registration
  reads its own copy of the part of an inserted document it keeps, made
  only for a row its filter admits.

- A native `$min` or `$max` of a `number` or `integer` member, and a native
  projection of one, raised `JD2003` on SQLite when a stored whole number was
  past ±(2^53 - 1) (`1e16`, `2^62`), where the engine answers and PostgreSQL
  did. They answer the double the engine holds now, whole, grouped, in a
  temporal bucket and in a projection or a cursor over one; a number inside
  the range reads back as it did.
- A `$time-bucket` grouping whose aggregated member admits `null` answered
  natively where the engine raises `JQ2001`: `$min` and `$max` over
  `['number', 'null']`, and `$sum`, `$avg`, `$min` and `$max` over
  `['integer', 'null']` skipped the `null` (`2, null, 4` answered
  `2`/`4`/`6`/`3`). Such a grouping is the engine's now and raises `JQ2001`
  (`explain().series.reasons` names `nullable-reading`; `strict` refuses it)
  over the fetch the series index still bounds. Declare the member without
  `null`, or ask through `$resample`, which skips the `null` in the kernel,
  to keep a native bucket.

## 8. Stricter models, keys and staged writes

Model documents and store writes that were accepted with a member or a
value the store did not honor now refuse by code, before any statement:

- A model member outside its declaration's closed set
  ([MODEL-FORMAT §2](MODEL-FORMAT.md#2-the-model-document)) was ignored — a
  misspelt `unique` opened a store whose index was not unique, an entity
  `indexes` array was dropped (it now declares entity-level indexes,
  [MODEL-FORMAT §9.2](MODEL-FORMAT.md#92-the-x-entity-vocabulary-a-closed-set)),
  a root `$schema` passed; `openStore`,
  `normalizeModel` and `normalizeEntities` now refuse it `JD0005` at the member,
  naming the nearest one. An index `unique`, an `x-entity` `key`, `unique`,
  `index` or `version`, and a relation's `many` that are not booleans read as
  `false`; they are `JD0005` too. Run `normalizeModel` and `normalizeEntities`
  over a model before upgrading to find them. The canonical schema now admits
  an invariant's `when`, `columns` and `effects`, which it refused while the
  runtime accepted them.
- An invariant's refusal named `/entities/<E>/invariants`; its `docPath` now
  names the rule and the member (`/entities/<E>/invariants/0/enforcement`). An
  unknown member of a `physical` layout or of one of its columns, already
  `JD0005`, now points at the member too (`/entities/<E>/physical/bogus`,
  `/entities/<E>/physical/columns/<name>/bogus`) and names the nearest one.
- An `enforcement: "database"` rule on an entity without a `physical` layout
  opened with no trigger and was enforced by nothing; the store now installs
  its programs with the table and verifies them on every open (the
  store-owned rule bullets below say what an existing table needs).
- A relation to an entity with a `physical` layout opened and failed at its
  first `load({ include })` with a raw `JD2005`; it is now `JD0005` at open.
- Two schema objects a model planned under one name — an index of one
  entity and one of another (`A_b` with a unique `c` and `A` with a unique
  `b_c` both name `A_b_c`), two collections' indexes, a table and an index —
  met at open, where `CREATE … IF NOT EXISTS` skipped the second: its index
  went unenforced and the next open was `JD0002`. Every name a model plans is
  now one namespace (MODEL-FORMAT §2), and a collision is `JD0004` at the
  second object's member before any statement; rename one declaration.
- The namespace compares names with ASCII case folded, as SQLite does: an
  entity `A` and a collection `a` opened on SQLite as ONE table, and two names
  that differ only in case opened on PostgreSQL as two objects. Both are now
  `JD0004`; a database that holds such a pair keeps it until one declaration
  is renamed and its table migrated.
- An entity-level index name (`<Entity>_<name>`) longer than PostgreSQL's 63
  bytes is `JD0004` at its `name`, as a collection index's and a `unique`
  property's names already were, never a name the server truncates.
- A collection index's `where` was ignored, which made a unique index
  unconditional — it refused a cancelled row beside an active one. It is now
  a partial index (MODEL-FORMAT §2); a `where` over a member the collection
  does not index by its path, or whose type admits `null`, is `JD0004` at the
  `where`. A database an earlier release created under such a model holds the
  unconditional index and is `JD0002` at open: drop it and create it with
  its condition, as `jaren-db shape` prints the planned statement (SQLite's
  spelling), or plan a migration to the model from the same model without
  that `where`, which drops and recreates the index.
- The migration planner compared an index's uniqueness and columns only: an
  added partial index planned an unconditional `CREATE INDEX`, which the
  migration's own shape check then refused (`JD0023`), and a changed condition
  planned no step while the next open was `JD0002`. A plan now creates an index
  with its condition and drops and recreates one whose condition changed
  ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#3-planning-and-the-wideningnarrowing-rule)).
- `introspectModel` reported every composite or partial entity index as
  `unmapped-index` and read a one-column index as its property's `unique` or
  `index` whatever its name. It now derives the entity's `indexes` — a
  one-column index is a property's flag only under that property's own name,
  `<Entity>_<member>`, and only as the flag plans it — with a partial
  index's `where` wherever the condition reads back exactly, and reports
  `lossy-type` for a column type two schema types share (SQLite `INTEGER`,
  PostgreSQL `numeric` and `smallint`). A
  caller that branches on report rows meets these; `strict: true` refused
  every such database already (`document-members`). A derived model plans
  back to the declared one with no index change but with a rebuild for each
  `lossy-type` column whose declared type differs and a drafted transform
  for the schema, and on PostgreSQL it reopens a database whose entity has a
  `boolean` member only once that member is typed `boolean` again.
- PostgreSQL's open compared columns, index columns and foreign keys, and
  opened a database whose index gained, lost or changed a condition, whose
  index became `NULLS NOT DISTINCT`, descending or collated otherwise or
  gained an `INCLUDE` column or an operator class of its own, or whose
  generated column's expression changed outside the store. It now reads
  each index's condition and shape and each generated expression back from
  the catalog and compares them exactly, and such a database is `JD0002`
  until the change is reverted. An entity
  whose boolean member declares an `enum` could not open on PostgreSQL
  (`smallint = boolean`); its CHECK now lists the stored `1`/`0` on both
  engines.
- A write under a numeric key column of a string that names no number
  (`'0x10'`, `'NaN'`) reached the database: SQLite refused it `JD2005`, and
  PostgreSQL stored `'0x10'` under 16, replacing that document. It is now
  `JD2002` on both, before any statement.
- The unit of work bound such a key raw too: on PostgreSQL `remove('0x10')`
  and a save deleted row 16, and `link(16, 'tags', '0x10')` linked tag 16,
  while SQLite deleted nothing or failed the save `JD2005`. `remove`, `link`
  and `unlink` now refuse it `JD2002` as they stage it, and a membership array
  carrying one fails its save `JD2002` before any statement. `create()` with
  such a membership array linked tag 16 on PostgreSQL and failed `JD2005` on
  SQLite; it is now `JD2002` before its insert, and every membership refusal
  names the member the key came from (`the key "0x10" in 'tags'`).
- A duplicate key met by `saveChanges()` was the generic `JD2005`; it is now
  `JD2001`, as on `create()` and a collection insert — on PostgreSQL under a
  table name of 59 to 63 bytes too, whose key PostgreSQL names
  `<table, clipped>_pkey` (all three paths stayed `JD2005` there).
- On PostgreSQL a duplicate key is now the violation of the table's primary-key
  constraint as the catalog names it, which the store reads when it opens,
  not of a name that looks like a key's. A table renamed with `x-rename`
  (its key keeps the name it was created under: `Post_pkey` for `Post`
  renamed to `Article`) and an adopted table whose key has another name
  (`CONSTRAINT pk_items PRIMARY KEY`) read `JD2005` for a duplicate key; they
  read `JD2001`. A unique member named `pkey1` (indexed `<entity>_pkey1`) read
  a duplicate value as `JD2001` under a key that did not exist; it reads
  `JD2005` naming the member.
- A write colliding on its key and on another unique member at once read
  `JD2005` naming the member on SQLite under a `string` or `number` key
  (`create()`, a saved `add()`, a collection `insert()`), where PostgreSQL read
  `JD2001`; both read `JD2001` now, because SQLite reads the key the insert
  carried after such a failure. An adopted PostgreSQL table whose unique index
  is older than its key still reports that index first: `JD2005`.
- A duplicate composite key read `JD2005` on both engines; it reads `JD2001`
  naming every member (`a 'Pair' already exists under key {"a":1,"b":"x"}`).
- A caller of `classifyDriverError` or `wrapDriverError` that passes
  `unique: { table, column }` for a PostgreSQL violation was told `duplicate`
  for `<table>_pkey` (and its numbered and clipped forms); it is told
  `constraint` (`JD2005`) unless it also passes `constraint`, the name of the
  table's primary-key constraint.
- On SQLite a trigger of an adopted table whose own insert met the PRIMARY KEY
  of another table was reported as a duplicate key of the entity (`JD2001`,
  `a 'Item' already exists under key 1`, for a key no `Item` holds); only a
  PRIMARY KEY conflict on the table the write inserts into is the key's now, and
  the other table's is a constraint failure (`JD2005`) naming it.
- A duplicate key on an adopted PostgreSQL partitioned table read `JD2005`
  naming the partition's own constraint (`parts_1_pkey`), because every
  partition carries one; it reads `JD2001`. The open reads the key constraint
  of the table and of every partition below it in the store's schema, so a
  partition attached while the store is open reports `JD2005` until the next
  open.
- A text column of an adopted PostgreSQL table collated by a collation a user
  made and named like a code-point one (`"C"`, `POSIX`, `ucs_basic`,
  `pg_c_utf8`) in a schema other than `pg_catalog` was read as the server's
  own and ordered a load, a page and a continuation by that collation, where
  `execute()` orders by code point; it is compared under `COLLATE "C"` now,
  as every other collation that is not known to be code point is.
- `put()` after a pending `remove()` of the same key was returned, and the save
  deleted the row anyway; the put now cancels the removal and the save updates
  the row. A removal saved in a transaction that rolled back, under a key an
  `add()` staged after the save, made that add vanish; both are pending again,
  and the next save deletes, then inserts.
- The opposite rollback — an `add()` saved in a transaction, a `remove()` of
  that row staged after the save — kept both pending: the next save inserted
  and then deleted the row, a `put()` of the key was accepted and lost, and a
  versioned key failed every save `JD2040`. Both are now withdrawn, as
  `remove()` withdraws a pending add: nothing is pending and a `put()` of the
  key is `JD2006`. Such a rollback after the save of a delete-then-insert
  pair left every later save `JD2001`; the removal is now the last word and
  the save deletes the row.
- A `remove()` of a pending add kept the `link()`s and `unlink()`s staged
  under its key, and so did the rollback above for those filed by key: the
  next save wrote their join rows for a row it never inserted and failed
  `JD2005` on the foreign key, on both engines, until `discard`. They are now
  cancelled with the add.
- A parent removed with its children, saved, added back and rolled back
  failed every later save (`JD2005` on a restricting foreign key, `JD2040` on
  a cascading one) until `discard`: the delete run ahead of its re-insert
  met the children's references. Their removals now run ahead too,
  child-first.
- A save in a transaction that rolled back lost or misplaced words staged
  after it. An update the save wrote was lost when the transaction read the
  row again or `discard`ed it (the next save reported nothing to do); a
  `link()` or `unlink()` by the key the save allocated stayed filed under
  that key (SQLite linked whichever row the next save allocated it to,
  PostgreSQL failed every save `JD2005`, an `unlink` was lost on both); an
  edit carried the allocated key into the pending insert (SQLite: `JD2001`
  on every save) and the document `add()` returned no longer named it
  (`JD2003`); a `remove()` of a row the save updated, or one re-staged
  beside a later `add()` of a versioned key, kept a guard the rollback
  withdrew (`JD2040` on every save); a `link()` after the `add()` that
  follows a saved removal was dropped where the removed row held its
  target. Every later word now stays with its row
  ([MODEL-FORMAT §11.1](MODEL-FORMAT.md#111-snapshot-tracking-the-default)).
  Beside such a delete-then-insert pair, the update of a child moved to a
  parent that stays, or edited under a cascading reference, failed every
  save (`JD2005`, `JD2040`) until `discard`; it now runs before the delete.
  One moved to a parent the same save inserts failed every save `JD2040`
  under a cascading reference; it now follows that insert and precedes the
  delete it leaves, so it lands on a parent added in the same save, or on
  one deleted ahead and added back.
- One save of a few thousand single-row statements — updates, removals, or
  `link()` changes read against the join table — overflowed the stack on
  SQLite (an uncoded `RangeError`); the save runs its statements one after
  another without the stack growing with their number.
- A `put()` staged inside a transaction on a row the transaction's save
  deleted and a `create()` wrote again was lost to the restored removal
  when the transaction rolled back (where no row held the key, it was
  dropped); it now cancels that removal as a `put()` does, and the save
  updates the row (or meets its absence, `JD2040`). A `link()` staged on a
  row `create()` wrote inside the rolled-back transaction stayed staged and
  failed every save `JD2005`; it goes with the row.
- A row `create()` or `update()` wrote in a transaction that rolled back
  stayed tracked: a `put()` of it was accepted and every save failed
  `JD2040`. Its tracking goes with the rollback, and the `put()` is `JD2006`.
- `put()` of a pending insert whose document lacks the version member stored
  SQL `NULL`, and every later tracked update failed `JD2040`; the put keeps
  the version `add()` started the row at, and returns the document with it.
- The unit of work read decimal text as text: `unlink(2, 'tags', '16')` was a
  silent no-op, a `link()` of a held membership in another spelling failed
  every save on the join table's key, and `add({ id: '16' })` and
  `remove(16)` were two rows to the tracker. A key now names its number
  wherever the tracker files or compares one.
- A `link()` of a member already held, or an `unlink()` of one not held,
  stayed pending after the save that found it a no-op: `stats()` counted it,
  SQL the store did not plan was refused `JD2041` until `discard`, and a
  later save wrote it over a membership changed elsewhere. The save settles
  it.
- `create()` with a membership naming no row escaped on PostgreSQL as the
  driver's own error, and was `JD2005` without a `class` on SQLite; it is
  `JD2005`, class `constraint`, with the driver error as its `cause`, on
  both.
- An entity document without its key member, where the key is not
  `default: "auto"`, is `JD2002` before any statement: SQLite stored a single
  integer key's row under a rowid of its own choosing, which no tracked record
  named, and PostgreSQL refused the NULL `JD2005`. Under a `physical` layout
  `add()` accepted it and every save failed `JD2003`, the pending insert
  carrying no key to `discard` it by; it is `JD2002` there too, unless the
  key column is generated. Declare `default: "auto"` where the database
  allocates the key.
- Under a `physical` layout, `remove()`, `link()` and `unlink()` of a key the
  key column's codec refuses were accepted, and every later save failed
  `JD2003` until `discard`; they refuse it `JD2003` as they stage it, and a
  `get()` by such a key answers `undefined` rather than throwing.
- An invariant `assert` that does not compile escaped as the query engine's
  own `JQ` error with an empty `docPath`; it is `JD0005` at the rule's
  `assert`. A database rule on a `kind: "view"` layout and an `audit` into an
  entity without a writable column layout were refused only by `openStore`,
  with no `docPath`, while `normalizeEntities` and the migration planner
  accepted them; they are now `JD0005` at `enforcement` and `audit`, by every
  model check.
- A database rule comparing with a `$const` that quotes an object or a list (a
  nested `{ "$const": { "$const": 3 } }`) lowered it as its innermost value,
  which the query engine never finds equal, and one with a text holding U+0000
  planned a program no engine could install; both are now `JD0005` when the
  programs are planned: write the scalar itself, quoted by one `$const` at most.
- On PostgreSQL a database rule's text literal holding a backslash was written
  plainly, so a writer session with `standard_conforming_strings = off` read
  the backslash as an escape and could pass the rule by; it is now written as an
  escape string (`E'…'`), which changes that program's text, so a database that
  installed such a rule refuses to open (`JD0002`) until an explicit migration
  reinstalls the programs `planInvariants` plans.
- A database rule on a layout the store owns (an entity without `physical`) is
  no longer refused: the store creates its programs with the table — SQLite
  triggers, PostgreSQL functions and triggers — and verifies them on every
  open, so a table an earlier model created without them refuses to open
  (`JD0002`) until a migration planned from that model adds them
  (`planModelMigration`, which judges no stored row and creates the programs
  after the migration's transform steps, so a transform can carry stored
  rows into conformance). What such a rule cannot
  lower is `JD0005` at the member: a read of an epoch, document or relation
  member, `audit`, `effects` and `$exists-row` (which lowers since
  [§62](#62-a-database-rule-on-a-store-owned-layout-probes-another-table-and-a-postgresql-open-reads-its-programs-once));
  `columns` keep their refusal.
  Such a rule judges the rows the database's own foreign-key actions write,
  where a store rule then ran for none of them (it judges them now,
  [§27](#27-store-rules-judge-the-rows-a-foreign-key-action-removes-or-nulls)):
  switching a child's delete or update rule from `store` to `database`
  enforcement refused a parent's `cascade` or `setNull` delete that went
  through before, in the child's rule's name
  ([MODEL-FORMAT §13.4](MODEL-FORMAT.md#134-database-enforcement)).
  `store.introspect()` reports the programs as `unmapped-object` rows and
  derives a model without the rules, which neither opens over that table
  (`JD0002`) nor migrates to the authored model (`JD0023`): open such a
  table with the model that declares its rules.
- On PostgreSQL a store-owned table with rules is created with its functions
  and triggers by plain statements, its `CREATE TABLE` among them, so an open
  whose rival commits the table after this open's probe retries into
  verification; and an open now refuses (`JD0002`) a trigger, or a rewrite
  rule (`CREATE RULE`), that the model does not declare on any table the
  store owns — an entity's, a join table's, a collection's — as SQLite's open
  already refused a trigger. Drop such a trigger or rule, or keep that table
  out of the store's model. That check was one catalog read per store-owned
  table on every PostgreSQL open, ruled or not (one read of the namespace
  since [§62](#62-a-database-rule-on-a-store-owned-layout-probes-another-table-and-a-postgresql-open-reads-its-programs-once)).
- A store rule on a store-owned layout judged an insert's document as written:
  a member written `null` passed `{ "$eq": ["$.new.n", null] }` on the insert
  and failed every update of the same row, which reads the member back
  missing. A document is now judged as the store reads it back, on the insert
  as on the update, directly and tracked; test such a member with `$exists`.
- A store-owned entity whose member was named like the table's own document
  column (`doc`, on both engines), like its row identity column on PostgreSQL
  (`rid`), or like another member as SQLite compares names (`Id` beside `id`)
  never opened, and said so only in the engine's own words wrapped as `JD0002`
  (SQLite "duplicate column name", PostgreSQL "specified more than once").
  It is now `JD0004` at the member when the model is planned, naming
  the column it would share (MODEL-FORMAT §9.2). What each engine opened
  before still opens: `DOC` and `Id` on PostgreSQL, `rid` on SQLite.
- On PostgreSQL a physical entity's `delete()` that a database rule refused
  inside `store.transaction` spent the transaction (`JD2088` at its next
  statement and its commit); it is a savepoint of its own now, as an insert
  and an update already were, and the transaction goes on.
- On PostgreSQL a write in a savepoint of its own — one a database rule
  judges, a store rule's probing insert, update or delete, a tracked save, a native mutation
  — issued after an earlier failure had spent the transaction answered the
  server's own `25P02`; it is `JD2088` (class `aborted`), as a plain
  statement's was and as the commit is.
- On PostgreSQL a tracked save that changed a member inside a document
  member (`meta.b`) numbered its parameter `$0` when it assigned no column
  (`there is no parameter $0`) and aliased the last column's parameter when
  it assigned one or more (`inconsistent types deduced for parameter`), so
  such a save failed `JD2005`; it writes the member, alone or beside the
  columns and members the save assigns. SQLite was unaffected.
- On PostgreSQL a name the plan gives a table, a column or an index longer
  than 63 bytes (an indexed member past about 60 bytes, a long index,
  property or entity name) failed `openStore` with the dialect's raw
  `TypeError`; it is now `JD0004` at the model member, before any statement.
  SQLite still accepts it. So is, on PostgreSQL alone, an index the plan names
  as PostgreSQL names one of the table's own objects — a unique or indexed
  member, or a collection index, named `pkey`, `rid_seq` or `<key>_seq` beside
  an allocated key (`<table>_pkey`, `<table>_<column>_seq`): the open skipped
  creating it, so nothing enforced the member, and the next open failed
  `JD0002`. Rename the member or the index.
- `jobs.enqueue` ignored a misspelt option (`runat`: the job ran at once) and
  accepted options that were not an object and an `id` of any type; these are
  now `JD0013`. The `TypeError`s for a malformed `runAt` or `maxAttempts` stay.
- `store.live` of a document that names no entity root — a load
  specification, or a `@jarenjs/linq` `include()` chain — was a `TypeError`;
  it is now `JD0033`, as `store.execute` refuses the same document.
- A collection live query with a literal offset over an `orderBy` (nested
  windows included, and a `@jarenjs/linq` `skip()` with no `select` after
  it) is maintained (`live.mode.strategy` `window`) instead of re-run;
  `mode: 'incremental'` now accepts it, ties break as a re-run's do
  (by the row's position in the table, [§26](#26-a-live-ordered-window-breaks-ties-as-a-fresh-run-does)),
  and it is charged as a top window
  is — every matching row an entry — so over more rows than
  `live.maxMaintained` it is `JD2060` where it re-ran (`mode: 'rerun'` still
  re-runs it).
- A collection live window with a negative `$subsequence` bound or a
  fractional limit was maintained with rows that differed from `execute`,
  and so were an ordered query inside a one-item array constructor, an
  ordered query whose return yields several items per row and a window whose
  return reads the collection root; they now re-run, the reason named. An
  ordered query whose return uses a registered operator no longer refuses
  registration with `JQ0002`: it re-runs, the operator named.
- A single-level live group whose return is not a key, an aggregate, or an
  object of key and aggregate members — arithmetic over aggregates, the rows
  themselves, a bare member path — is maintained (`live.mode.strategy`
  `group`) instead of re-run, and an aggregate over such groups with it;
  `mode: 'incremental'` now accepts them. They are charged as every
  maintained group is: each source row is an entry and so is each output
  item, and their bytes count against `live.maxBytes`, a copied row's bytes
  again inside the output. At the default `live.maxMaintained` of 10,000 a
  group of 10,000 rows with one output item, or one that grows to it, is
  therefore `JD2060` where it re-ran: register it with `mode: 'rerun'`,
  which keeps only the result, or raise `live.maxMaintained` (and
  `live.maxBytes`). A window over such a group still re-runs, now with the
  reason `a windowed group re-runs`.
- A live group — an object of key and aggregate members included — that
  reads a row bare (`$get` over a row, a nested query over the group's rows
  inside an aggregate, a row-valued key) skipped a write to a member it
  read and kept a stale result; it now depends on every member, as a group
  copying its rows does. Counting the rows (`{ "$count": "$it" }`) still
  reads none.
- A key deleted and inserted again in one transaction kept its old place in
  a live group or distinct projection whose dependencies skip the members
  that changed; it now moves to the end of the source order, as `execute`
  reads it, which costs one row-position read for every held row a skipped
  write touches.
- A live query whose document uses a registered operator, or a named zone
  in a group key or a projection — a rows projection, a group aggregating a
  registered operator, a group keyed by a zoned `$time-bucket`, a refined
  spatial rows return — now re-runs with the planner's reason instead of
  failing registration with `JQ0002`/`JQ0003`; on PostgreSQL a group
  aggregating a registered operator no longer fails registration either. A
  zoned `$where` still fails `JQ0003`, as `execute` does.
- A live whole-collection `$sum` or `$avg` over an `integer` member kept a
  running double sum past the bound in which every partial sum is exact, and
  could answer another total than `execute`, which adds in the order it
  reads the rows. From the write whose terms pass that bound — the largest
  magnitude times the number of terms past 2^53 − 1, a term that is not an
  integer (which an `integer` member stores as given, and whose rounding
  SQL compensates) counting as past it — the registration now re-runs, and
  `live.mode` reports `rerun` with the reason
  `'accumulation' — integer accumulation exceeded its runtime exactness bound`;
  one that demanded `mode: 'incremental'` refuses `JD0051`, or errors with it
  at that write. Past the bound beside a stored `null` term the re-run raises
  `JQ2001`, as `execute` does, where the running sum kept answering. A stored
  `null` term counted toward a live `$avg` and could be its `$min`; `$avg`,
  `$min` and `$max` now skip it, as `execute` does.
- An `@jarenjs/linq` emission of one `groupBy` followed by `select`/`where`
  steps is maintained (`group`) instead of re-run, and so is an aggregate
  over one (`{ "$sum": <emission> }`, the chain's `sum()`);
  `mode: 'incremental'` now accepts them. Such an emission depends on every
  member of a row and is charged as every maintained group is — each source
  row and each output item an entry — so past `live.maxMaintained` it is
  `JD2060` where it re-ran (`mode: 'rerun'` still re-runs it). A row deleted
  and inserted again with an equal value in one transaction keeps its old
  place in the result until a later change to that row reaches capture,
  which records no change for it, where the re-run took the new place at
  its next record. An emission that still re-runs names the group's own
  reason where it named the `'$for'` one: `a windowed group re-runs` for a
  `take` or `skip` after its last step,
  `the group filter did not translate: …` for a row filter the planner does
  not translate, `a spatial group re-runs: …` for a refined spatial one and
  `rows without a document key cannot be tracked` on an unkeyed collection;
  a group of groups and a chain that orders or deduplicates after `groupBy`
  re-run as before.
- A re-run or resnapshot live query — SQLite or PostgreSQL, collection or
  entity — whose document was registered unpacked (a FLWOR rather than a
  one-element array around it, as `toDocument()` hands a chain over) and
  whose result is ONE array value had that array's items as its rows; it
  now has the array as its one row, as every maintained strategy and
  `execute` of the packed document answer. A refusal still names its place
  in the document as registered.
- A live group, nested group or window whose document names the collection
  root inside a path filter (`$it[?@.n > $[0].n]`) was maintained over one
  group or one row at a time and answered otherwise than `execute`; it now
  re-runs, the reason named.
- A flat inner self join over indexed columns — one `$for` binding an entity
  under several aliases — is maintained over a synchronous connection
  (`live.mode.strategy` `join`) instead of re-run, and `mode: 'incremental'`
  there now accepts it (PostgreSQL resnapshots it, as every entity live
  query); an unindexed self join now names its missing index as the re-run
  reason, and a self join charges the shared rows once per alias against
  `live.maxMaintained`, so where a plain join over the same rows fits it can
  be `JD2060` (`mode: 'rerun'` still re-runs it).
- A live entity join whose `$where` or `$return` reads an entity root outside
  its `$for` — a nested query over `$.<Entity>[*]`, such as a correlated
  `$count` — was maintained (`join`) over each outer row's connected rows
  alone and answered otherwise than `execute`; it now re-runs with the reason
  `an entity root read outside the join bindings re-runs` and
  `mode: 'incremental'` refuses it `JD0051`, a graph projection naming the
  root inside a path filter now re-runs with the planner's reason, and a
  `$const` literal spelled like a root path no longer counts as a root read.
- An observer subscribed to a synchronous live query from inside another
  observer's callback also received the emission being delivered, although
  `live.result`, which it starts from, already held it — a mirror built that
  way applied the patch twice; an emission now reaches only the observers
  subscribed when it began.
- A live whole-collection `$min` or `$max` over a string member compared its
  terms by UTF-16 code unit, so beside an astral character (`'\u{1F600}'`
  against `'\uE000'`) it answered otherwise than `execute`; it now orders text
  by code point, as `execute` does.
- A maintained live window whose order term indexes an array from its end
  (`$it.history[-1]`) ranked every row as though the term were absent, and one
  ordered by a member named like an inherited method (`valueOf`,
  `constructor`) ranked a row lacking it by the inherited function; both
  answered otherwise than `execute` and now sort by the value `execute` reads.
- A live query or aggregate inside a one-item array constructor
  (`[[document]]`) was maintained one row per source row (`[["a"], ["b"]]`
  where `execute` answers `[["a", "b"]]`); it now re-runs, the reason named,
  and `mode: 'incremental'` refuses it `JD0051`.
- A live `mode` other than `'auto'`, `'incremental'`, `'rerun'` and
  `'resnapshot'` (a misspelt `'incremenal'`, `true`) registered as `'auto'`; it
  is now `JD0013`.
- A live query held the `externals` object it was registered with, so changing
  that object afterwards changed what maintenance evaluated; it now holds a
  copy, fixed at registration.
- A live graph projection or allowing-empty join whose return needs the store's
  registered operators or zone provider failed registration (`JQ0002`,
  `JQ0003`) where `execute` answered it; it now re-runs, the reason named.
- A live join whose rows reach one another along several equality edges
  counted every path toward its fan-out bound, so a join whose state fit
  `live.maxMaintained` could be refused or closed `JD2060`; each connected row
  now counts once.
- A maintained or re-run live result whose output turned from one non-finite
  number into another (`NaN` into `Infinity`) kept the old value and emitted
  nothing; the change now emits.
- A live group, window or join whose document holds a `$$`-escaped literal
  (`'$$USD'`) re-ran as though it read the collection root; it is now
  maintained.
- An asynchronous (resnapshot) registration that read exactly its
  `maxInputRows` before a statement that read nothing was refused `JD2060`; it
  now registers. A row past `maxInputBytes` that is the first its statement
  reads is `JD2060`, as any other row past it, where it was `JD2074`.
- On a store opened with a `profile` — any profile, `'safe'` included — a
  live registration was maintained past it: a row another tenant wrote
  reached `result` through the mandatory predicate, and an undeclared
  external, `maxRows`, `maxBytes` and the engine `limits` bound nothing
  maintenance evaluated, while a join whose whole-row initial read a member
  allow-list refused was `JD0011`; every registration there now re-runs
  through `execute`, with the reason
  `the store profile's predicates, member lists and limits apply to every read, which maintenance does not repeat`,
  so a demanded `mode: 'incremental'` is `JD0051` (a stricter refusal) and
  that join answers; and a live option a registration does not read — a
  per-call `profile`, which `execute` reads and a registration dropped, or
  a misspelt `mod` — is now `JD0013`, as is `null` in place of the options.
- A `physical.indexes` entry was never verified at open: a layout whose
  declared index had been dropped, made non-unique, re-columned or
  re-conditioned opened on both engines. Opening now verifies each declared
  index as it verifies the columns — present (by name as the engine compares
  names: ASCII case folded on SQLite, exact on PostgreSQL), as unique and as
  conditional as declared, a column keyed under each plain column term in
  order; a term's direction or collation, and a PostgreSQL `INCLUDE` column
  beside the keys, are not compared — and refuses `JD0002` naming the index
  and what differs; an index with a condition or an expression term is
  compared by its CREATE text on SQLite, token by token, so the spelling the
  application created it in (quoting, letter case, whitespace, parentheses
  around the condition) still verifies and another condition does not
  (MODEL-FORMAT §12). Recreate the index as declared — the statement the
  store plans, `explainMapping(model).entities.<E>.declaredIndexes[i].sql`,
  always verifies — or drop the declaration. A migration step that reads such a
  layout verifies its declared indexes too: a step that runs before a later
  step creates one names the layout without it as its `model`. A
  `kind: "view"` layout that declares `indexes` is `JD0005`.
- A store rule's `$add`, `$sub` or `$neg` over integers accepted a result
  outside ±(2^53 − 1), which the engine had rounded; it is now refused
  (`JD2096`), as a database rule's trigger refuses it (MODEL-FORMAT §13.4). A
  write whose arithmetic reads a missing or non-integer member is judged as
  before.
- An `$exists-row` keyed by anything but the target's key, or reading a layout
  the store owns, was `JD0005`; a verified unique index — a `physical.indexes`
  entry, a unique member, an entity index without a condition — and a
  store-owned target's key now key a probe (MODEL-FORMAT §13.2). A probe keyed
  by a partial unique index, or by one with an expression term, stays `JD0005`,
  now naming the index. A `null` literal against a member the probe is keyed
  by — its key, or a column of the index that keys it — planned and matched
  nothing (`code = NULL`); it is now `JD0005` at planning: a keyed member
  matches a value.
- A `physical` column whose property is typed another kind than its codec
  decodes (`string` over a `boolean` or `integer` column, `integer` over a
  `text` column, `boolean` over `number`) opened, and a native string operator
  such as `$contains` over it answered no row (or the rows the stored 0 and 1
  spelled) where the engine raises `JQ2001`; the ordering, join and aggregate
  gates read what the column stores and the predicate planner read the type. It
  is `JD0005` at `/entities/<E>/physical/columns/<name>/codec` now, naming the
  property's types and the codec (MODEL-FORMAT §12). Type the property as what
  the column holds, or choose the codec that decodes what it declares. A type
  that names the decoded kind among several (`['string', 'null']`,
  `['integer', 'string']` over a text column), a `json` codec and a property
  that declares no `type` are not judged. A migration's baseline and the model of
  an applied step are history and are not held to it: a history that carries such
  a column still plans (`planPhysicalMigration`) and applies the migration that
  retypes the property, whose target model is the declaration.
- On PostgreSQL, `store.introspect()` read a CHECK added behind the store's
  back that spells an enum over an entity column, or an interval over a
  collection that declares none, into the derived model: a column gained an
  `enum` (several CHECKs of one column read as their intersection) and a
  collection an `intervals` entry, so `planModelMigration` from the derived
  model to the store's model planned a step for a declaration nobody made
  (an `ALTER TABLE … DROP CONSTRAINT` of the interval's CHECK). Each such
  CHECK its model does not declare is now an `unmapped-constraint` row (`a
  CHECK the store's own model does not declare`), and the derived model is the
  one the store's model gives (MODEL-FORMAT §1); `strict: true` refuses it. A
  caller that wants the database's own reading calls `introspectModel` over a
  connection, which has no model and reads it as before.

### Allocated entity keys on PostgreSQL

An entity key with `default: "auto"` is now a `bigserial` column on
PostgreSQL, and every foreign-key or join-table column referencing it is
`bigint` ([MODEL-FORMAT §9.5](MODEL-FORMAT.md#95-identity)). A model edit
that gains or drops `default: "auto"` on a key is planned on PostgreSQL now,
as steps in the migration document
([MIGRATION-FORMAT §9](MIGRATION-FORMAT.md#9-relational-changes-entities)):
gaining locks the key's table against every other session, checks that no
stored key is a number a `bigint` would round, converts every referencing
column and then the key to `bigint`, gives the key a sequence it owns as its
default (an identity column allocates by itself and takes none) and continues
it past the highest stored key; dropping removes the key's identity and
default, converts the key and then every referencing column to `numeric` and
drops the sequence the key owned, so an entity or a join table added by the
same edit can reference the key. A migration unapplied since an earlier
release planned the edit with no step must be planned again. Gaining refuses a
stored key that is not a whole number a `bigint` holds (a fraction, a number
beyond it) with `JD0023` naming the key and the value, and changes nothing:
correct or remove that key and run again. Three of the steps are `DO` blocks
(the lock a gain starts with is one), which the PostgreSQL statement check
admits only as the exact text the planner renders (any other `DO` is
`JD0021`). A conversion rewrites its tables under exclusive locks: run it with
the application's other sessions closed, and restart them after
([MIGRATION-FORMAT §9](MIGRATION-FORMAT.md#9-relational-changes-entities)).
The statements below are the same steps by hand, for a table the planner never
converted.

A table an earlier release created declared these `numeric` with no allocation,
so every insert that left the key to the database failed (`JD2005`, a null
key). Such a table still opens and keeps its explicit keys, and a write that
leaves the key to the database over a column that allocates nothing — a
`create()` or a staged `add()` — is refused `JD2002` by name before any
statement, where the database refused it (`JD2005`) after one. A column
allocates nothing when it has no default of any kind and is no identity: a
default the application wrapped, or a function of its own, is taken to
allocate. The store decides when it opens, so a store opened before the column
was converted keeps refusing, and says so, until it is reopened. To give the
column the allocation, run once per such key, in one transaction with the
store's schema on the search path — here `Post` keys by `pid`, `Comment.postId`
references it and `Post_Tag` is a many-to-many join table. The referencing
columns change first, because PostgreSQL refuses a `bigint` key that a
`numeric` column references:

```sql
BEGIN;
LOCK TABLE "Post" IN ACCESS EXCLUSIVE MODE;
ALTER TABLE "Comment" ALTER COLUMN "postId" TYPE bigint;
ALTER TABLE "Post_Tag" ALTER COLUMN "Post_key" TYPE bigint;
ALTER TABLE "Post" ALTER COLUMN "pid" TYPE bigint;
CREATE SEQUENCE "Post_pid_seq" OWNED BY "Post"."pid";
ALTER TABLE "Post" ALTER COLUMN "pid" SET DEFAULT nextval('"Post_pid_seq"');
SELECT setval(pg_get_serial_sequence('"Post"', 'pid'),
  GREATEST(nextval(pg_get_serial_sequence('"Post"', 'pid')), COALESCE((SELECT max("pid") FROM "Post"), 0) + 1), false);
COMMIT;
```

The `setval` finds the key's sequence by its column, whatever its name (a
rebuilt table's is `Post__rebuild_pid_seq`), and never moves it backwards.

A key holding a fraction would be rounded by the type change; right after the
lock, check that `SELECT count(*) FROM "Post" WHERE "pid" <> trunc("pid")`
answers 0, and `ROLLBACK` if it does not (the lock keeps a writer from adding
one in between).

The other way round, a database created while the key declared `auto` keeps
its `bigserial` key column and `bigint` references when an earlier release
migrated the edit that drops `auto`, which planned no step; opening it
under the new model failed `JD0002` (`BIGINT` against `NUMERIC`). Reopen it
with the model as it now stands — no statement is needed: the store accepts
the allocated columns for a key the caller supplies, every insert carries its
key, and the sequence stays on the column unused. Should the key declare
`auto` again, that sequence resumes where it stopped and never saw the
explicit keys written meanwhile: advance it past them with the `setval`
statement above first. An entity or a many-to-many relation that the same
edit adds, referencing the key, is created with a `numeric` column, which
PostgreSQL refuses to let reference the `bigint` key (`JD0002`, and
`JD0023` from `migrate()`: the foreign key "cannot be implemented"). Add it
while the key still declares `auto` — its column is then `bigint`, which
the store accepts once `auto` is dropped in a later open — or first give
the key what a model without `auto` creates: `ALTER COLUMN "pid" DROP
DEFAULT`, the key column, then each referencing column, `TYPE numeric`, and
`DROP SEQUENCE` of the sequence the key column owned (`Post_pid_seq`).

A key that was created without `auto` and is later declared
`default: "auto"` is the first case again: the table keeps the `numeric`
key column and references it was created with, with no sequence, and an
earlier release planned no step for that edit either. The store opens
it under the new model. SQLite allocates such a key from its rowid, past the
highest one. On PostgreSQL every `create()` or saved `add()` that leaves the
key to the database is refused `JD2002` (it failed `JD2005`, `null value in
column "id" … violates not-null constraint`) until the column is repaired by
hand with the recipe above, with its own table, key and referencing columns:
each referencing column to `bigint` first, then the key column to `bigint`, a
sequence owned by the key column, the key's default `nextval` of that
sequence, and `setval` past the highest key. A migration planned now for the
same edit does all of it.

### Moves between a column and the document on PostgreSQL

On PostgreSQL a migration that folded a number, an integer or a string member
into the document failed `JD0023` (`function jsonb_set(jsonb, unknown, numeric,
boolean) does not exist`), one that lifted a number, an integer or a boolean
out of it failed (`column "n" is of type numeric but expression is of type
jsonb`), a date-time's move to an epoch column failed (`cannot cast type jsonb
to timestamp with time zone`), and one that lifted a string stored its JSON
text, quotes included (`"x"`), as the column's value, without a word. Every one
of them runs now with the value and its JSON type intact
([MIGRATION-FORMAT §9](MIGRATION-FORMAT.md#9-relational-changes-entities)); a
member the document holds as another JSON type than its column's refuses the
lift `JD0023`, before any row changes and naming the member and the type found
(SQLite already refused a text in an integer column, and takes a boolean as 1
where PostgreSQL refuses it): correct the documents and run again. A column an
earlier string lift filled is repaired once, per column (only over values that
lift wrote: a string that really begins with a quote decodes too):

```sql
UPDATE "Post" SET "m" = "m"::jsonb #>> '{}' WHERE "m" IS NOT NULL;
```

A rebuild that retypes a member to text failed on PostgreSQL (`syntax error at
or near "COLLATE"`); it casts to the type's name now. On both engines a rebuild
that turns an epoch column into a plain one copies the instant's string from
the document and removes it there (an epoch column retyped to a number keeps
the epoch, as it did); SQLite copied the epoch's digits as text
(`"1791421323004"`) and left the document's string beside them. A SQLite column
an earlier rebuild filled so is repaired once, per column:

```sql
UPDATE "Post" SET "m" = jsonb_extract("doc", '$."m"'), "doc" = jsonb_remove("doc", '$."m"')
WHERE jsonb_extract("doc", '$."m"') IS NOT NULL;
```

## 9. Backups and snapshots

`backupTo` reported, published or left behind what it should not have
([MODEL-FORMAT](MODEL-FORMAT.md) states the contract):

- On Bun a backup sent one `{ totalPages, remainingPages: 0 }` event once
  the copy had finished; it now reports progress between steps, as Node
  does, and neither runtime sends an event after the final step: wait for
  the returned promise, not for a zero event.
- A step that met a busy source was reported again with the same
  `{ totalPages, remainingPages }`, thousands of times while a write was
  held; an event equal to the last one delivered is no longer delivered.
- A backup onto a path whose `-wal` held frames or whose `-journal` was hot
  published its copy, which then opened as the database that file belonged
  to; publication is now refused `JD2078` and nothing is deleted. Remove
  such a file only after confirming that no process has that database open.
  An empty or header-only `-wal` and a persist-mode `-journal` (its header
  zeroed) are never replayed and do not block publication.
- A target path that begins `file:` reached SQLite as a URI: relative, it
  failed `JD2078` and left its temporary under another name (Node), or was
  published literally (Bun); it is now a `TypeError` before any file is
  written. Write `./file:…` for such a relative path.
- An abort raised while a backup waited for the store gate (an open
  transaction) took effect only once the gate came free, or became
  `JD0012` past `queueTimeout`; it now takes the backup out of the queue at
  once, `JD2079`.
- On Bun a backup of a file was a compacted `VACUUM INTO` copy; it is now a
  page copy that keeps the source's free pages, so it is no smaller than
  the source, and an abort raised inside `onProgress` or a passed deadline
  stops it between pages.
- A store closed during a backup failed it `JD2063` and left the temporary
  file beside the target, its removal refused as `cleanupError`; the
  temporary is now removed.
- A copy that failed part-way (a full disk) left the temporary's `-journal`
  beside the target, and a `snapshotDatabase` that failed part-way left its
  target's; each is now removed with its file.
- On Node a backup started while a store transaction held a write failed
  `JD2078` (`not an error`); it now waits for that transaction, as the
  store's other calls do. Its first step now runs under the store gate:
  `backupTo` called from inside a transaction's callback, or under `{
  transactions: 'strict' }` while a transaction is open (`checkpoint:
  false` included), now waits or refuses exactly as the store's other calls
  do (`JD0012`), and a copy that finishes in one step (`rate` at least the
  page count) holds the gate for its whole extent, so a write issued
  meanwhile waits for it.
- On Bun a backup of a WAL database was a rollback-journal file (`VACUUM
  INTO` writes one); it is now a WAL-mode file, as a Node backup always
  was: opening it, even read-only, creates `-wal` and `-shm` beside it, and
  it cannot be opened where they cannot be created. Run `PRAGMA
  journal_mode=DELETE` on a backup bound for read-only media.
- `snapshotDatabase` on a connection the Node or Bun driver opened wrote a
  compacted `VACUUM INTO` copy; it now copies every page through the
  connection's online backup, inside one read transaction, and keeps the
  source's free pages: a snapshot is no longer compacted. Run `VACUUM` on
  the copy to compact it. Its schema cookie is now 1 where it was the
  source's plus one, so its `PRAGMA schema_version` still differs from the
  source's; a copy of a WAL database is still a rollback-journal file.
- `snapshotDatabase` inside an open transaction — called from a
  transaction callback before its first `await`, or after a `BEGIN` on the
  connection — failed with SQLite's `VACUUM` error (`cannot VACUUM from
  within a transaction`, no `JD` code); it now refuses with `JD0038` before
  touching the file system.
- A `snapshotDatabase` taken while a statement was in progress on the
  connection (an open iterator) failed (`cannot VACUUM - SQL statements in
  progress`); it now copies, and the statement goes on.
- A `snapshotDatabase` target that begins `file:` reached SQLite as a URI
  on Node, so the copy went to the file the URI names (or failed when that
  file existed) while the reserved path stayed empty; Bun took the name
  literally. A target `:memory:` copied into a discarded memory database and
  answered `pages: NaN` (`snapshotDatabase`), or published a file SQLite
  opens as a memory database under that name (`backupTo`). Each is now a
  `TypeError` before the call waits for the connection or writes anything;
  write `./file:…` or `./:memory:` for such a relative path.
- On Bun a `snapshotDatabase` that failed inside its copy (a full disk)
  threw `bun:sqlite`'s `SQLiteError` (`code: 'SQLITE_IOERR_WRITE'`); the
  copy now runs on `node:sqlite`, whose errors are `Error` with `code:
  'ERR_SQLITE_ERROR'`.
- A `backupTo` or `snapshotDatabase` target that collided with the copied
  database was accepted: its own file, a side file (`-wal`, `-shm`,
  `-journal`), the same file under another spelling or link, or a path one
  of whose own side files would be one of those. A backup published over
  the live database (later writes failed `JD2083`, or the database turned
  corrupt under automatic checkpoints and lost acknowledged writes) or over
  its log or journal, and a snapshot could delete a database named as its
  journal. Each is now refused `JD2078`: a backup at publication, its copy
  discarded; a snapshot before anything is written.
- `backupTo` reads its options as a closed set before it waits: an unknown
  member (a misspelt `signal` published a backup meant to be cancelled), a
  `signal` that is not an `AbortSignal` (it crashed the process while the
  store was busy), a `rate` above 2,147,483,647 (it failed `JD2078` after
  the checkpoint), a `checkpoint` outside `false`, `passive`, `full`,
  `restart` and `truncate` (judged only once the store was free), and
  options that are not a plain object are a `TypeError` coded `JD0013`,
  naming the member. The `TypeError`s for `rate`, `onProgress` and
  `checkpoint` carry that code too, with new messages.
- A target holding a NUL byte failed `JD2078`, or on Bun's `VACUUM INTO`
  route wrote a full copy at the name before the NUL; it is now a
  `TypeError` before anything is written.
- The default checkpoint boundary failed every backup `JD2078` while a
  statement was in progress on the store's connection, such as an open
  cursor, and called it retryable though every retry failed; it is now
  skipped, and the result's `checkpoint` is `null`. A mode passed
  explicitly still fails.
- On Node a write issued through a snapshot's own connection during its
  copy (an ungated statement) stalled the snapshot at full CPU forever, or
  failed it `not an error`; the write is now refused (`attempt to write a
  readonly database`) and the snapshot finishes.
- A relative `snapshotDatabase` target named a file in the working
  directory of the moment the file was reserved, after the call had waited
  for the connection; it is now the working directory of the call.
- On Bun a store closed right after `backupTo` started (in a microtask)
  failed `JD2078` with the platform's closed-database message; it now fails
  `JD2063`, as on Node.
- A backup whose temporary file's side-file name was too long for the file
  system reported a spurious `cleanupError` (`ENAMETOOLONG`); it no longer
  does.
- Earlier documents promised that on Bun an abort raised by a timer or an I/O
  callback that came due during the copy lands before publication. That is
  withdrawn: the backup cannot order a timer against the copy's closing file
  I/O, so such an abort lands before publication only if the event loop runs
  it first, and a copy may be published whole. An abort raised inside
  `onProgress`, or by a microtask queued during the copy, is honoured as
  documented.

## 10. Journal capture of foreign-key actions

Stores that capture through the write-path journal — `capture: { mode:
'journal' }`, and `auto` wherever the binding has no sessions (Bun, the Node
worker, pool and process hosts, some wasm builds, PostgreSQL) — now record
the database's own foreign-key actions ([LIVE-FORMAT](LIVE-FORMAT.md) §4):

- A delete's record now also names every row a `cascade` relation removed at
  any depth, the membership rows of each removed row and the foreign-key
  member of every row a `setNull` relation nulled, as session capture already
  did. A consumer that compensated for the missing rows can stop; one that
  rebuilds state from records committed before the upgrade should resnapshot
  once. Op order within a record stays unspecified: these rows now follow the
  delete's own `remove`, where membership removals used to precede it. A
  tracked save now reads each row it updates (and again after the update when
  the row no longer holds its tracked snapshot), so a row such a delete nulled
  earlier in the transaction is recorded as stored, not with the snapshot's
  stale member.
- A delete the database refuses no longer leaves membership removals behind in
  a transaction that catches the refusal: capture-only feeds no longer show
  them, and replicated stores no longer refuse that transaction `JD2104`.
  Neither does a `create()` carrying a membership the database refuses
  (`JD2005`, a join row naming no row): the created row and the join rows
  stored before the refused one are no longer recorded.
- On PostgreSQL such a delete first reads the rows it will change, locked as
  its own actions lock them: `FOR UPDATE` for a row it removes or a unique
  (one-to-one) member it nulls, `FOR NO KEY UPDATE` for any other row it
  nulls. A writer outside capture that would change or remove one of them now
  waits for the commit, and the delete waits for a writer already holding one
  of them, before its statement rather than during it; a writer that only
  references a nulled row is not waited for.
- Under replication, a delete refuses `JD2106` before it runs when its root and
  the rows it reaches exceed `replication.maxOperations`, the bound its
  envelope would exceed at commit (`replication operation bound exceeded`);
  rows this transaction created count too, though the envelope would not carry
  them. Their documents count against `maxBytes` the same way, a lower bound:
  an envelope within it can still refuse at commit (`JD2074`). The message,
  `a cascading delete exceeds replication capacity`, replaces
  `membership cascade exceeds replication capacity`.
- Journal replication now opens for models with cascading or set-null
  relations, where it refused `JD0051` with
  `journal replication cannot capture cascading or set-null child relations; use session capture`;
  the rows such a delete removes or nulls count against the same `JD2106`
  credits as its membership rows.
- Replay, by `apply` and by `reset` in either capture mode, now writes a row
  moved off a parent before the removals whose cascades would reach it, so the
  envelope of a transaction that moves a child to a new parent and deletes the
  old one applies and resets where it refused `JD2104` with
  `the stored logical row differs from the requested replicated value` and
  `reset did not store the requested logical state`.
- Replay now also runs the write that releases a value of an entity's unique
  slot (a one-to-one key, a unique member, a unique index; a partial one holds
  the rows its condition is true for) before the write that takes it, so an
  envelope passing unique values between entity rows applies and resets where a
  row taking a value before the row releasing it refused `JD2005`. An envelope
  no order can replay still refuses, `JD2005` or `JD2104`: one rotating values
  between rows, or one moving a row off a removed parent while that row takes a
  value the removal releases (a self-referencing table, or a cascading path back
  to the table). So does a collection document that takes a value before the
  document releasing it (`JD2005`). A reset now writes in canonical order
  instead of the order the replica stored its rows in.
- On the worker, pool and process hosts a store with the persisted log
  (`capture.log`) refused `JD2092` (`worker statement capacity 1024 exceeded`)
  after a few hundred commits — fewer with an `asyncLive` registration, whose
  every refresh read the log — because each commit's log statements kept their
  statement slots; they are released after each use now, as are the owner
  lease's renewals, and such a store keeps writing.

## 11. Declared intervals

A collection may declare a span member an **interval** — `intervals: [{
name, path, maxDuration? }]` ([MODEL-FORMAT §2](MODEL-FORMAT.md#2-the-model-document)).
A model that declares none keeps its documents, plans and tables byte for
byte; a model that declares one is stricter on purpose:

- The store refuses `JD2003` a document whose declared span is present but
  not an object of two safe-integer bounds with `start < end` (and `end -
  start <= maxDuration` where one is declared) — through `insert`, `put`
  and `patch`, whether or not `compileSchema` was injected. A document
  that would be refused cannot sit in a table that carries the CHECK, so
  such documents are repaired or removed before the collection is created
  declared.
- The table carries `CONSTRAINT "<name>_interval" CHECK (…)`, so a raw SQL
  writer on another connection is refused `JD2005`, class `constraint`
  (SQLite errcode 275, or 3091 where STRICT refuses the bound's type first;
  PostgreSQL SQLSTATE 23514).
- Every open verifies the CHECK — on SQLite through the table's CREATE
  text, on PostgreSQL by reading the constraint back from the catalog:
  present, validated and read as the declaration (the server's deparse is
  one text on 16, 17 and 18), with no CHECK beside it the model does not
  declare. A dropped, altered or renamed constraint, one added `NOT VALID`
  and an undeclared one are `JD0002` at open. On PostgreSQL the remedy is
  to restore it exactly (`ALTER TABLE … ADD CONSTRAINT … CHECK (…)`, and
  `VALIDATE CONSTRAINT` after a `NOT VALID`), or to drop the declaration:
  a collection declaring no interval reads none of its table's CHECKs, as
  before. On SQLite the CREATE text is compared whole, so a table that
  carries the CHECK opens only under a model that declares it, and one
  that lacks it only under a model that does not: the remedy is to put the
  CREATE text back as the model plans it.
- Adding a declaration to an existing table, changing it or removing it is
  a planned migration ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#3-planning-and-the-wideningnarrowing-rule)):
  on PostgreSQL one `ADD CONSTRAINT`, which checks every stored row as it
  is added, or one `DROP CONSTRAINT`; on SQLite one rebuild of the
  collection, which an atomic run cannot hold (`JD0026`, as for an
  entity's rebuild — run the chain without `atomic`). A link that adds or
  tightens a declaration over stored rows its CHECK would refuse is refused
  `JD0021` before any of its steps runs, naming the collection, the
  interval, the count and the first keys: repair those documents in a link
  of their own first. A table lacking the CHECK under a model that
  declares it, or carrying one that differs from the declaration, is
  `JD0002` at open on both engines, as before: migrate it, or restore the
  CREATE text (SQLite) or the constraint (PostgreSQL) by hand. A table
  carrying the CHECK under a model that no longer declares it is `JD0002`
  on SQLite, whose CREATE text is compared whole, but opens on PostgreSQL,
  where a collection declaring no interval reads none of its table's
  CHECKs (as before): the constraint then still refuses every writer
  `JD2005` where the store's own check (`JD2003`) is gone, `$overlaps`
  plans the pre-filter again, and `introspectModel` reads it back as a
  declaration — plan the removal (one `DROP CONSTRAINT` link) or drop it
  by hand.
- `introspectModel` derives the declaration back from the CHECK, the span's
  bounds required and typed `integer`, and reports no loss for it; a CHECK
  of another shape, under another name, or one added `NOT VALID` stays
  `unmapped-constraint`. On SQLite a CHECK declared with a `CONSTRAINT`
  name is reported under that name, where it was `check_N`.
- The declaration is held at normalization, `JD0005` at the member: `path`
  is a singular JSONPath to a member the schema types as an object of two
  required `integer` bounds (a `number` bound is refused — the CHECK's
  integer test would refuse the fractions it admits), each bound indexed by
  its own path, `name` an identifier unique among the collection's
  intervals whose `<name>_interval` fits 63 bytes, and `maxDuration` a
  positive safe integer of milliseconds.
- `$overlaps` over the declared span plans exactly — no disjunct, no
  residual, no registered predicate — and seeks the bound's index;
  `explain()` reports `prefilters: []` where it reported the half-open
  pre-filter, and `mode: 'native'` under a profile that registers nothing.

## 12. Statement slots on the worker, pool and process hosts

A host that keeps every prepared statement until told otherwise (the worker,
pool and process endpoints, up to `maxStatements`, 1024 by default) now holds
a bounded number of them on these paths however long the store lives:

- `store.jobs.page()` held one statement per page cursor for good and refused
  `JD2092` after about a thousand pages; the statement now leaves with its
  cursor — exhausted, returned or aborted.
- `checkpoint()`, `optimize()`, `integrityCheck()` and `foreignKeyCheck()`
  held one statement per call; each is prepared for that one call and
  released after it.
- A trusted statement (`tx.sql.prepare`) kept its slot after `close()`;
  `close()` now gives it back, once, and a statement a body never closes is
  released when its transaction settles.
- On the process host, once a store's life had prepared more statements than
  `maxStatements` (a few hundred journal-captured commits), a root read
  outside any transaction reported the owner's transaction settlement as
  `unknown`, and a connection loss during it as not retryable; the host's own
  bookkeeping now follows its endpoint, and the settlement stays `committed`.
- A one-shot statement's release is never refused by a full request queue: it
  has a cursor return's reserved capacity.
- The pool host's `metrics().workers[]` report each worker's `statements`.

## 13. Stricter options and values on the write side

Calls that read an option or a value they could not honor ran on without it;
each now refuses by code before it runs or stores anything:

- Every option object these calls read must be a plain object (`null` is as good as
  none, and `undefined`): a class instance, an object with a prototype of its own or one
  from another realm is `JD0013`, as `enqueue`'s always was. `store.close(options)`
  checks its options (`graceMs`, the only member it reads, and no other) before it
  stops or closes anything, so a bad one refuses with the store open, its workers
  polling and its live queries registered.
- A job worker, `jobs.claim`, `jobs.renew`, `jobs.page`, `jobs.cancel`,
  `jobs.requeue`, `jobs.reset` and `jobs.sweep` read a closed set of options:
  a member outside it is `JD0013` naming the nearest (`createWorker({ concurency })`
  ran one loop, and a `maxAttempts` passed to a worker was ignored — it belongs
  to the job). A lease that is not a positive finite number of milliseconds
  (`NaN` stored no expiry and stranded the job `leased` for good), a worker
  interval that is not a finite number inside the timer range (`NaN` or an
  overlarge `pollInterval` polled every millisecond), an `owner` that is not a
  non-empty string, a `renew` that is not a boolean and an `onOutcome` that is
  not a function are a `TypeError` (`backoffCap: Infinity`, uncapped before, is one:
  a finite number is what the retry's `run_at` stores). A job payload or checkpoint value JSON cannot
  express — a function, a symbol, `undefined` for a checkpoint — is a `TypeError`
  instead of an unbindable value reaching the driver.
- `checkpoint`, `integrityCheck`, `foreignKeyCheck`, `optimize`,
  `changes.page`, `replication.page`, `apply`, `reset`, `snapshot` and
  `conflicts` read a closed set of options as well (a misspelt `mode` ran a
  PASSIVE checkpoint), and `introspect` reads `strict` as a boolean, `tables`
  as an array of names and `keys` as an object (a string for `tables` was read
  as a set of its characters). A document run (`migrateDocuments`,
  `streamDocuments`) reads a closed set too (a misspelt
  `batchSize` ran with the default).
- `create()`, `add()` and `update()` of an entity refuse `JD2003` a value that is
  not an object: a string spread into numbered members, and `null`, `undefined`
  or a number stored an empty row (`put()` already refused them).
- A document handed to `put()` that was frozen at its top only is now frozen all
  the way down, so a member the caller kept a reference to can no longer change
  what the save writes after the document was validated.
- The `deepFreeze` that `@jarenjs/db` exports is the one of `@jarenjs/core/object`: it
  freezes beneath a root that was already frozen (it stopped at the root), and it still
  terminates on a cyclic value.
- `planMigration` and `planModelMigration` answer `JD0005` for a model that is
  `null`, or whose entity or collection is `null`, where they threw a `TypeError`.
- A relation declared `onDelete: 'setNull'` over a foreign-key property the
  entity's schema lists in `required` is `JD0005`: the database's set-null
  stored a row its own schema rejects.
- A command-line flag that takes a value and is followed by none, or by another
  `--flag`, is refused by name (`jaren-db: --store needs a value`) instead of
  reading as an absent option or taking the next flag for its value.

## 14. Stricter relations and names, and a plan that applies

Models and plans that were accepted and then misbehaved are refused or planned
exactly; one sentence per changed answer:

- Two many-to-many declarations that name one join table without being each
  other's inverse are `JD0031` naming both: the same pair declared twice under
  the implicit name (`Post.tags` and `Post.labels` read and wrote one table), and
  two pairs given one `through` (the second pair's writes met a raw
  foreign-key failure). Give each edge a `through` of its own.
- A collection, an entity or a join table named like one of the engine's tables
  (`_jaren_migrations`, `_jaren_jobs`, `_jaren_changes`, `_jaren_owner`, …) is
  `JD0004` ("the name of the engine's own table"), where it opened and then
  shared that table with the engine.
- A migration plan no longer fails `JD0023` for: a relation dropped in the edit
  that renames one of its endpoints (it dropped the join table under the new
  name); a `through` join table whose endpoint rename reorders its columns (it
  was rebuilt under its own name beside itself); an entity dropped together with
  its relation on PostgreSQL (the join table that references the entity went
  second); a join table renamed with its endpoint in a link that also rebuilds a
  table, on SQLite (the shape check found the old name in its `REFERENCES`); and a
  join table name given to another pair of entities. A plan written by the old
  planner for one of these carried the failing step: plan it again.
- An entity, a join table or a collection named `__proto__` is a member of the
  mapping like any other name: the mapping and the derived model were plain
  objects assigned by name, which rewrote the object's prototype and left the
  entity no table (its first write met the driver's "no such table").
- Tables are created after the tables they reference: a model that declares a
  child before its parent (or an entity before the one its one-to-one points at)
  opens on PostgreSQL, where it failed `relation "Author" does not exist`, and a
  migration that adds such entities creates the parent first. Models whose
  entities are already declared parent-first plan and create exactly as before.
  Entities that reference each other in a cycle are created in a different order
  than declared (A and B referencing each other, declared A then B, are created
  B then A, in a plan's steps too). On PostgreSQL a cycle's tables are created
  without the foreign keys that close it, and each key is then added with
  `ALTER TABLE … ADD FOREIGN KEY` once every table exists, in a plan's steps
  too: a model that failed to open there (`relation "Person" does not exist`)
  opens, and SQLite creates the tables as before.
- Declaring the `via` property of a relation whose foreign key the planner
  inferred (or dropping that declaration) adds and drops no column: the plan
  was `ADD COLUMN` over a column the table held, or `DROP COLUMN` over the
  foreign key it still needs, and failed `JD0023`.
- `introspect` of an entity foreign key answers the typed property and the edge
  declared beside it (a one-to-many on the parent, a one-to-one on the child
  where the key is unique), where it wrote a relation onto the key's own
  typeless column that `normalizeEntities` refused `JD0005`. The derived model now
  opens the database it was read from; a foreign key it cannot declare is an
  `unmapped-constraint` row. On PostgreSQL a `NO ACTION` or `RESTRICT` key
  reads back as `restrict`, the action the store writes there.
- `introspect` reports a table whose name is no identifier as `unmapped-table`
  instead of deriving an entity a model refuses (`JD0005`); a many-to-many edge
  no longer replaces a column or another edge of the same pair that has the
  member's name (`tags` becomes `tags_Post_Tag`), and a `keys` hint is read only
  for a table it names.
- `planModelMigration` answers `JD0013` for an `id` that is not a non-empty string,
  where it planned a document no runner accepts (`jaren-db plan --id ''` wrote it).
- `createDagJobRunner` reads a closed set of options: a member outside it is
  `JD0013` naming the nearest (`concurency`, `stopGracMs` and `task` were
  ignored, and so was a `maxAttempts` that belongs to the job).
- `jaren-db` refuses a flag that only another command reads
  (`<command> does not take '<flag>'`): `snapshot --out file` wrote the default
  snapshot beside the model, and `apply --check` applied. A script that passed
  such a flag drops it. `documents` and the history commands answer exit 2, the
  other commands exit 1.
- A JSON array file that begins with a byte order mark reads, as the JSONL file
  always did. `documents --out` and `--in-place` over an existing file keep its
  permissions (a `0600` input came out `0644`), and over a link replace the file the
  link names, leaving the link.

## 15. A crashed final attempt dead-letters

A job whose lease expired with `attempts >= max_attempts` used to be claimed
again by every later claim, so a job that crashed its worker ran forever. The
next claim after the upgrade moves each such leased row of its kinds to
`state='dead'` with its last error (`lease expired` when none) and runs the
handler no more; no schema change is involved. Read `counts()` after rollout:
rows that were looping now show as `dead`. `requeue(id)` gives a dead job one
more attempt ([JOBS-FORMAT §10](JOBS-FORMAT.md)).

## 16. Two answers that now match the engine

- An equality or inequality of two columns of one entity binding, where a
  column's policy reads a NULL as a present `null` (`null: 'null'`) and the
  schema does not admit `null`, answered natively as SQL does (two NULLs
  paired nothing, a NULL differed from nothing). It now runs in the engine and
  answers as the engine does: two nulls are equal, a null differs from a
  present value. `explain()` names `set` mode for such a query where it named
  `native`, and `strict: true` refuses it `JD0010` where it answered before;
  an ordering of the same pair is unchanged.
- On the wasm SQLite host, an engine error raised inside a function the
  store registers (`JQ2001` for a string operator over a stored number) was
  reported as `JD2005`, wrapping a SQLite result-code error. It is now the
  engine's own error with its own code, as on `node:sqlite`. Code that
  branched on `JD2005` for such a query on wasm branches on the engine's code.

## 17. A rebuild that folds columns plans a shorter copy

The copy of a rebuild that folds columns into the document wrote the document
expression into both branches of a `CASE` per column, so its text doubled with
every column folded (kilobytes at eight columns, megabytes at sixteen). On
SQLite and PostgreSQL it names the document once now (`jsonb_patch` on SQLite,
`||` on PostgreSQL) and grows with the number of columns; the documents it
writes are the same. On SQLite the linear copy costs somewhat more per row than
the old one at a few columns, and the trade pays as the column count grows. A
migration document keeps the `copy` it was planned with and runs as written, so
an applied or pending link needs no change; planning the same model change again
produces the new text, which is why an applied link is never re-planned (§1). A
dialect built with `createDialect` outside the package has no such spelling and
plans the `CASE` with the document in both branches, as before. A rebuild that
folds a member whose name holds a double quote, which failed `JD0023` on SQLite
because no path can be spelled to such a name, folds it now.

## 18. An indexed member of several types

On SQLite the generated column of an indexed member whose schema type lists
several types besides `null` took the first type, and a `STRICT` table refused a
conforming document that held another: `{ q: 'b' }` under
`['boolean', 'number', 'string', 'null']`, `['number', 'string']` and
`['integer', 'string']` failed `JD2005` (`cannot store TEXT value in INTEGER
column`, or `... in REAL column`), and `2.5` under `['integer', 'number']`
(`cannot store REAL value in INTEGER column`); only a string-first union
indexed. The column is `ANY` now, the engine's untyped one, which stores a value
as the document holds it, so every conforming document is stored. A member whose
first type besides `null` is `number` keeps the reading its `REAL` column gave: its numbers are
stored as the doubles the query engine compares, so an integer past 2^53 still
finds its row by its double. A number comparison of such a member reads the
column again and seeks its index (an equality, or a range with both ends:
`SEARCH ... USING INDEX`), where it had read the document since a `TEXT` column
holds the number `2` as the text `'2'`. A member of one type besides `null` keeps
the column it had, and PostgreSQL keeps the first type's (with an index beside
it for each other kind, §47, unique beside a unique index, §48).

Three answers change with it.

- `explain().indexes` names an index only when the statement spells one of its
  columns, which it did not before. A comparison that reads the document names
  none: a comparison with a boolean or a `null`, an `$exists`, a grouping key, a
  member of the first type's column asked for another kind, and a diverted run
  (it names the indexes of the statement it ran). This holds for every indexed
  member, not only a union.
- `introspect()` of a store whose table holds such a column reads the index back
  over an untyped member and reports the column `unmapped-type`
  (`c.gx_q`), where it read the first type (`q: { type: 'number' }`) and no
  loss. Plan from the introspected model, or declare the union by hand.
- An instant that is a member of several types is no whole epoch for a native
  bucket: a `$resample` or a `$time-bucket` over `['integer', 'string']` is the
  engine's now (`instant-not-integer`) where it ran in SQL over a column that
  could only hold integers, and an as-of batch over such an instant asks the
  store for no anchor. The answers are the engine's either way.

**Downgrade.** A table this release creates, or a migration it plans, holds the
untyped column, and the previous release refuses it at open (`JD0002`, `column
'gx_q' is ANY generated, the model declares 'gx_q' REAL generated`). To go back,
retype the column to the type the previous release declares for the first type of
the union with the statements below, with that type in place of `ANY` and the
plain `jsonb_extract("doc", '$."q"')` as its expression.

**A table an earlier release created** still opens, and answers as it did: its
column holds one of the member's types, and the store reads it for the kind of
that type alone and the document for every other, whatever order the model now
lists the types in. A comparison of a number against a text column, or of any
kind against a column of another type than the model's first, reads the document
and names no index. `jaren-db plan --store` and `migrate()` of a model that
declares entities accept it too. It still refuses the documents it refused, and
a column that differs from the declaration in anything but its type is `JD0002`
at open, as before.

**A plan that changes how a union's column reads rebuilds it.** A change of an
indexed member's type list between two models that changes how its untyped
column reads the member, a move across the `number`-first boundary
(`['number', 'string']` to `['string', 'number']`, or to `['integer',
'string']`), plans the same four steps the previous release planned when the
first type changed: drop the index, drop the column, add the column in the new
spelling, create the index; the store cannot open without the step. So does a
change whose column reads alike but whose first type's column, the one a table
of an earlier release holds, the second model does not take (`['integer',
'string']` to `['string', 'number']`). Any other change of the types, a reorder
or a widening behind the same first type (`['number', 'string']` to
`['number', 'boolean']`), plans no step: the two columns are one definition
(§46). Applying a link that rebuilds the column also retypes a table of an
earlier release, whichever type it holds. Narrowing a union to one type retypes
the column to that type (`REAL` for `'number'`), and the link fails `JD0023`
(`constraint failed`, nothing changed) when a stored document holds a kind the
column cannot: migrate the documents first. A plan that takes no step over the
column, as between two models that declare the same types in the same order,
leaves a table of an earlier release as it is until the link `planColumnUpgrade`
plans from the catalog rebuilds it (§36). To retype it by hand instead, once per
column, on a copy first, in one transaction: drop the indexes over the column, drop the
column, add it back untyped with the expression a fresh table carries, and create
the indexes again (here the member `q` of the collection `c`, indexed as
`c_by_q`; `sqlite_master` holds the `CREATE INDEX` text of every index over
`gx_q`, and a composite index is dropped and created the same way):

```sql
BEGIN;
DROP INDEX "c_by_q";
ALTER TABLE "c" DROP COLUMN "gx_q";
ALTER TABLE "c" ADD COLUMN "gx_q" ANY GENERATED ALWAYS AS (jsonb_extract("doc", '$."q"')) VIRTUAL;
CREATE INDEX "c_by_q" ON "c" ("gx_q");
COMMIT;
```

For a union whose first type besides `null` is `number` (`['number', 'string']`,
`['null', 'number', 'string']`, `['number', 'integer', 'null']`) the expression
is the reading of its doubles, the one `planMigration` emits as the `ADD COLUMN`
for the same member:

```sql
(CASE WHEN json_type("doc", '$."q"') IN ('integer', 'real') THEN CAST(jsonb_extract("doc", '$."q"') AS REAL) ELSE jsonb_extract("doc", '$."q"') END)
```

The retyped table is the one a fresh store creates. Until then the member keeps
the document reading above and `explain().indexes` does not name its index for a
number comparison.

A unique index over such a member now stores a value as the document holds it:
`1` and `true` still collide (both are stored as 1), and the text `'1'` and the
number `1` no longer do where a string-first member's `TEXT` column made them one.

## 19. A point read on a profiled store

- On a store opened with a `profile` that keeps a mandatory predicate for a
  root, `get` of a collection or an entity answered the row of any key,
  whichever tenant held it. When the predicate names no external it now answers
  the row only when the predicate keeps it and `undefined` when it does not, as
  for a key that holds nothing, so code that read another tenant's row through
  `get` now meets `undefined`; a tracked entity `get` of such a row registers no
  snapshot, and a tracked `put` of its key still replaces the stored row. A
  predicate that names an external (`profile.externals`) cannot be judged by a
  read that binds none, and `get` takes no options: that root's `get` answers
  as before, and its rows are read by a query that supplies the external
  (§29 binds it from the read's own `externals`). A root
  the profile keeps no predicate for, and a store opened with none, read as
  before, and the store's own writes still read the stored row.

## 20. A grouped fold over a null-reading column counts its nulls

- A grouped `$sum`, `$avg`, `$min` or `$max` over an entity column whose policy
  reads a NULL as a present `null` (`null: 'null'`) ran in the engine
  (`entity.projection`), so `explain()` named `set` mode and `strict: true`
  refused it `JD0010`. On SQLite it now runs in SQL, and the statement counts
  the NULLs of each such aggregate beside it. A group that holds none answers
  as before; a group that holds one raises the engine's `JQ2001` for the whole
  grouping, as before, including under `strict: true`, which now raises
  `JQ2001` where it raised `JD0010`. A grouping ordered by a key of that policy
  is unchanged (`JQ2005`, in the engine), and so is every grouping on
  PostgreSQL, which reads no column of that policy natively.

## 21. A path with an index step reads an array and nothing else

On PostgreSQL a generated column, an index expression and a declared interval's
CHECK over a path with an index step (`$.u[0]`) read an object's key `"0"`
there as well, and over a name that reads as an index (`$.u['0']`) an array's
first element, where the query engine and SQLite read neither. A conforming
document whose open container (no declared `type`) was the other kind
therefore collided with the document that holds the same value in a unique
index (`JD2005`), was read as a span by the CHECK (`JD2005`) and was counted as
one by the precondition of a migration that adds the interval (`JD0021`). They
read such a path from the document under the guard a query reads it under now,
so that document holds nothing at the step: its column is `NULL`, it collides
with nothing and it is no span. A path whose containers the schema declares is
spelled and read as before, and so is every SQLite table.

- The store's own interval check, and the stored derived columns' read of their
  member (geohash, bounding box, vector), took an array's element for a name
  and an object's key for an index step, and any inherited name (`length`,
  `constructor`) for a member. They select an index step off an array and a
  name off an object's own members alone now, on every engine: a document
  whose open container is an object keyed `0` is no longer refused `JD2003` as
  a bad span, and a derived column stores `NULL` where it read the other
  container. A row already stored keeps the value it holds until its document
  is written again.
- `store.introspect()` of a PostgreSQL table whose columns read their member
  under the guard derives a schema that leaves the containers the guard covers
  untyped (it derived `type: 'array'` or `type: 'object'` for them), and a name
  that reads as an index comes back as the name (`$.u["0"]`, where it came back
  as the index `$.u[0]`), so the derived model opens the table and plans
  nothing against the model it was read from. A table with the earlier,
  unguarded definitions derives its containers declared, as before.
- A table reads a guarded path either way: a model that declares a container it
  left open, or leaves open one it declared, plans no change to the column, the
  index expression or the CHECK, and the store opens on the table as it is; the
  model-from-catalog plan (`jaren-db plan --store`, `introspect()` then
  `planModelMigration`) of a table the previous release created is the plan the
  previous release made. A guard names the kind of each digit step, so a model
  edit that moves a path between an index step and a name (`$.u[0]` to
  `$.u['0']`, or dropping one of two indexes that share the column) is a change
  the plan rebuilds, as is declaring the container the other kind; the plan in
  the other direction of the flow above, from the model to the model read off
  an earlier table, rebuilds the column of a name the derived model reads as an
  index. The definition a table holds otherwise changes only with the link
  `planColumnUpgrade` plans from the catalog (§36), or with a migration that
  drops the index (and its interval) and a later one that declares it again.

**Downgrade.** A table this release creates holds the guarded definitions for a
path whose container the schema leaves open, and the previous release refuses it
at open (`JD0002`, `column ... computes (CASE WHEN jsonb_typeof(...`, or the
CHECK declared with the guard). To go back, drop and recreate each such
generated column, its index and the interval's CHECK with the previous
release's unguarded text: `"doc" #> '{"u","0"}'` under the same typed `CASE`
(`jsonb_typeof(...) = 'number' THEN (...)::numeric`) for an index step, and
`jsonb_typeof("doc" #> '{"s","0"}')` in the CHECK. The values the columns hold
are recomputed by the statement. `introspect()` of the table answers the
previous release's schema (containers typed) after that.

**A table an earlier release created** opens and answers as it did, with the
unguarded definitions; it keeps reading an object's key `0` at an index step
until the link `planColumnUpgrade` plans from the catalog rebuilds them (§36), or
its index is dropped and declared again. Two answers differ on it from
the previous release's: a document whose open container is an object keyed `0`
and whose span is bad was refused `JD2003` by the store (which read it as a
span) and is now written, and the table's own CHECK answers `JD2005` for it
(`violates check constraint`), because the CHECK still reads it as a span.

**A saved migration** a previous release planned carries the DDL text it
planned: applying it creates the columns, indexes and CHECK of a path with an
open container unguarded, as that release did, and the store accepts them. Plan
the link again with this release to create them guarded; an applied link is
never re-planned (see section 1), and the tables it built are rebuilt by the link
`planColumnUpgrade` plans (§36).

## 22. A UTF-16 file is refused when a store opens

SQLite's `BINARY` collation compares a text value's stored bytes, which is code
point order only over UTF-8. A store opened over a UTF-16 file compared and
ordered every native text term over the UTF-16 bytes: `$lt` against `'\uFFFD'`
answered an astral character the engine excludes, and `load({ orderBy })`, a
keyset page and a native `$orderby` ordered `'\u0100'`, `'\uE000'`,
`'\u{1F600}'` before `'a'` and `'z'`. Opening a store over a file or database
whose `PRAGMA encoding` is not UTF-8 is `JD0002` now, naming the encoding, for a
plain, an adopted and a read-only store (it was already refused where the model
declares a database rule). Nothing is altered.

The refusal is made on the encoding, not on the data, so a UTF-16 file whose
text is ASCII or Latin-1, which answered right, stops opening too. SQLite cannot attach files of
two encodings together, so convert by dumping the schema and rows (the `sqlite3`
shell's `.dump`, or a script that reads each table and writes it to a new file)
into a new database created with the default UTF-8 encoding, and open that.
`migrate` over a UTF-16 file is unchanged.

## 23. A retype refuses a value its cast would change

- A rebuild that changed a mapped column's type copied it through `CAST` and
  said nothing about a value the new type could not hold: on SQLite the text
  `abc` became the integer `0`, `12.5` became `12`, `true` became the boolean
  `false`, `-9223372036854775809` became `-9223372036854775808` and `81.125`
  became the integer `81`; on PostgreSQL `12.5` stayed in the integer column,
  `0.5` rounded into the boolean `true`, and `81` stayed in a boolean column. A
  rebuild now checks the stored values ahead of its copy, where a cast can
  change one (a text into an integer, a number or a boolean; a number into an
  integer or a boolean; an integer into a boolean, and on SQLite into a number
  a double does not hold exactly), and refuses the migration `JD0023` when one
  would change, naming the member, the table and the first such value; the
  migration rolls back with every row as it was. Only a value whose number the
  cast would change or invent is refused: `007`, `+5`, ` 12`, `12.0` and `.5`
  retype as before. The engines differ only where their casts do
  ([MIGRATION-FORMAT §10](MIGRATION-FORMAT.md#10-the-rebuild-procedure)): SQLite
  reads only the digits before a fraction or an exponent of a text, so `1e3` into
  an integer is refused there and becomes `1000` on PostgreSQL.
- A retype that changes nothing plans and runs as before (an integer, a number or
  a boolean into text, a boolean into a number or an integer, an epoch column
  into a number), and so does one whose values all survive. The plan cannot
  see the rows, so `report.destructive` is unchanged; find the values the
  refusal names with a query over the old column, correct them, and run again.
  A migration an earlier release planned carries no check, so it copies as it
  did; plan it again with this release to have the check.

## 24. A fill over a window past 100,000 buckets is refused

- A `$resample` with a `fill` other than `omit` answers every bucket of its
  window, so a window far wider than `every`, or two readings far apart at a
  fine width, returned a row per position, however many that was (a live view
  built the same ladder in memory). One `$resample` now emits at most 100,000
  such buckets, and a call whose window holds more is refused before any is
  built, by `execute()`, `explain()` planning and `live()` alike: `JQ0003` for
  a window the document declares (`start` and `end`), when the query compiles
  or the view is registered; `JQ2001` for a window the data derives, when it
  runs, and for a live view whose ladder follows the data once it grows past
  the cap (the view is `errored`, whatever `live.maxMaintained` allows). The
  message names the bucket count. A plan for such a document reports
  `invalid-spec` rather than `fill-policy`. Fills over 100,000 buckets or
  fewer, and every `omit` resample (which walks only the buckets that hold
  rows), answer as before.
- A call that used to return that many rows needs one of three changes: an
  `omit` fill, which leaves empty buckets out; a narrower `start`/`end`; or a
  wider `every`. Fill the result on the client when a dense series over more
  buckets is genuinely wanted.

## 25. A live event-time sum or mean equals a fresh run

- An event-time live view (`eventTime`) over a `$resample` or `$rolling` with a
  `sum` or `mean` could answer a floating reading differently from a fresh run in
  its last bits, because floating additions do not associate: a rolling window's
  total is added in two parts whose split depends on every reading before the
  window, which a view recomputing a slice cannot reproduce, and rows sharing an
  instant were added in the order they reached the view where a fresh run adds
  them in the table's (readings `0.7` at minute 5, `0.01` at minute 2, `0.3` at
  minute 4 and `0.6` at minute 5, inserted in that order under a three-minute
  `$rolling` width, answered `1.6` live and `1.5999999999999999` when run). Readings
  at distinct instants in a `$resample` were added in the same order as a fresh run
  and are unchanged.
- The view now counts the readings it holds: while every partial sum is exact
  (integers and binary fractions of a modest scale: the readings' largest scale and
  exponent, times their count, stay within 2^53) nothing changes. Past that bound a
  rolling view folds the whole series again through the kernel on every write
  (`stats().recomputes`), reading nothing from the store, and stays `incremental`;
  a view holding two rows at one instant is handed to a fresh run for the rest of
  its life, as a whole-query integer accumulator is: `live.mode` reads `rerun` with
  the reason named where it read `rolling` or `bucket`. Late readings are still
  reported in `lateData` and counted by such a view.
- A registration that demanded `mode: 'incremental'` is `JD0051` at registration
  when the stored rows already hold a tie of that kind, and `errored` with `JD0051`
  when a write brings one; a view without such a tie is never refused. A rolling
  view over decimal readings costs more per write than before (the whole series is
  folded, not a slice). To keep the cheaper slice, store readings that are integers
  (cents, not euros) or binary fractions, or use `min`, `max` or `count`.

## 26. A live ordered window breaks ties as a fresh run does

- A maintained ordered window (a collection live query with an `orderBy`, with
  or without a limit and offset) ordered rows with equal sort values by the
  collection key's text, where `execute` and a re-run keep the table's order
  (insertion order: an update leaves a row where it is, a row deleted and stored
  again is last). A keyed collection ordered by a non-unique member therefore held
  one order live and another when run: keys `c`, `a`, `b` stored in that order
  with one score read `a`, `b`, `c` live and `c`, `a`, `b` when run. The window
  now ends its order with the row's position in the table, so the live result is
  the one `execute` returns for the same document, and `live()` reads that
  position for each row it places (one point read per row at registration).
- Code that relied on the key's text as the tie order must declare the key as
  the last `orderBy` term, which both orders honour. A row deleted and stored again
  with the document it had, in one transaction, left no capture record, so the
  window kept it where it was until a record changed it (§31).

## 27. Store rules judge the rows a foreign-key action removes or nulls

- A store delete — `delete()`, a tracked save's removal, a delete inside a
  transaction, under every capture mode — whose `cascade` relations remove a
  row, at any depth, that a store delete rule refuses, or whose `setNull`
  relations null a row a store update rule refuses, is now refused with that
  rule's `JD2096` and message, and nothing is written; it used to remove the
  parent while the database removed or nulled the child unjudged
  ([MODEL-FORMAT §13.3](MODEL-FORMAT.md#133-store-enforcement)). A nulled row
  is judged with `$.new` the row with the foreign-key member null, read back
  missing. Code that relied on a parent's delete going through such a child
  first deletes or changes the child so that its rule passes.
- Such a delete now reads the rows its actions reach before it runs, inside
  its transaction, and judges them after it; on PostgreSQL it locks
  them as journal capture's delete does (`FOR UPDATE`, or `FOR NO KEY UPDATE`
  for a row whose non-unique member it nulls), so a writer outside the store
  that would change one of them waits for the delete's commit. A delete that
  reaches no row a store rule judges reads nothing more than before.

## 28. A number past 2^53 compares, and reads back, as the engine reads it

- On SQLite a comparison (`$eq`, `$ne`, `$lt`, `$le`, `$gt`, `$ge`) or a `$seq`
  membership whose literal is an integer past ±(2^53 − 1) now answers as the
  query engine does, which compares doubles: a member storing 2^60 matched no
  `$eq` of 2^60, because SQLite read the document's digits
  (`1152921504606847000`) as an integer other than the double and compared
  exactly. Such a comparison reads the member as a double, and over an indexed
  member whose column holds integers it no longer seeks its index
  ([ARCHITECTURE](../ARCHITECTURE.md#the-type-truth-table)). A comparison with a
  safe integer or a fraction keeps its statement and its seek. PostgreSQL
  answered right and is unchanged. An external operand still compares exactly.
- On PostgreSQL a read of an entity row whose `integer` member's `numeric`
  column holds an integer a JavaScript number would round — one trusted SQL
  wrote, `9007199254740993` — is now refused `JD2003` (class `data`) as SQLite
  refuses it, where it read back as `9007199254740992`
  ([POSTGRESQL](POSTGRESQL.md)). Everything within ±(2^53 − 1), every number
  the store wrote, and every `number` member read as before; code that read
  such a row repairs the stored value.

## 29. A store profile bounds every read

- A per-call `profile` on a store opened with one REPLACED the store's for
  that call, normalized over the `'safe'` defaults, so
  `execute(doc, { profile: { maxRows: 50 } })` dropped the store's mandatory
  predicates and allow-lists and answered every tenant's rows. The store's
  profile is now a floor under the call's
  ([MODEL-FORMAT §8](MODEL-FORMAT.md#8-the-safe-execution-profile)): a member
  the call leaves out is the store's, the call's predicates are conjoined with
  the store's, and a member that would widen the store's — a larger `maxRows`,
  engine limit or graph cap, `null` for a bound the store sets, a name outside
  one of its lists, `refuseFullScan: false` where it refuses, or a per-call
  `'safe'` over a narrower store — is now refused `JD0011`, naming the member
  and the store's value. Code that widened a bound per call opens the store
  with the wider profile and narrows it per call; a reader that must see past
  the store's predicate (a migration, an operator's tool) opens a store without
  one. A store opened with no profile runs a call's profile as before.
- `get` of a collection or an entity whose root's predicate names an external
  took no options and answered the row of any key. It now takes
  `{ externals }`, binds the predicate with them and answers `undefined` for a
  row the predicate does not keep; a `get` that leaves such an external unbound,
  or binds it to `null`, a boolean or a list holding one, is refused `JD0011`
  whether its key holds a row or not, and one a comparison would read as `{}`
  is `JD0041`, as on `execute`. Pass the externals the store's queries pass:
  `get(key, { externals: { tenant } })`.
- `get` of a root the profile's member allow-list names answered the whole
  document, members the list does not allow included; it is now refused
  `JD0011`, as a graph `load` of such a root is. Read the allowed members
  through a query.
- A collection `execute` or `query` that left unbound an external the store
  predicate reads failed in the SQLite driver with an uncoded bind error, and
  answered no rows on PostgreSQL, where the query engine refuses an unbound
  external (`JQ2006`); it is now refused `JD0011`, as on an entity.

## 30. Native reads that evaluate as the engine does

- A collection `$where` whose conjunct can raise — one the engine decides, or
  one that runs as a registered function on SQLite — beside a later conjunct
  over an indexed member answered where the engine raises: the index seek on
  the later one never visited the row the earlier one raises on
  (`{ $and: [{ $eq: [{ $upper: '$it.n' }, 'X'] }, { $eq: ['$it.id', 'none'] }] }`
  counted 0 where the engine raises `JQ2001` on a numeric `n`). A conjunct after
  one that can raise no longer narrows the rows: on SQLite it runs as a
  registered function, evaluated after the earlier one, else in the engine
  (`predicate.afterRaising`), so it scans where it sought, and with no
  registered function `explain()` names `set` mode where it named `native` and
  `strict: true` refuses it `JD0010`, and a profile's `maxRows` counts every row
  the scan fetches. A conjunct before the one that can raise keeps its seek, and
  so does one after a conjunct the engine decides that cannot raise (an `$eq` or
  `$ne` of literals and member paths, an `$exists` or `$empty`, or an `$and`,
  `$or` or `$not` of those): write the selective conjunct first.
- A window (`$subsequence`) of a member path or an object of member paths,
  beside a conjunct that runs as a registered function, stopped at the window's
  last row, so a later row the function raises on went unevaluated; it now runs
  in the engine (`plan.registeredFunction`), as a window of a constructor did,
  and raises as the engine does; `strict: true` refuses it `JD0010`.
- A comparison or a string operator against a string literal holding a lone
  surrogate compared U+FFFD, the driver's encoding of it, and a `$contains` of a
  lone surrogate missed the half of a pair the engine matches; it now runs as a
  registered function on SQLite, else in the engine (`predicate.loneSurrogate`).
  On PostgreSQL a collection's literal holding U+0000, or a membership list item
  holding U+0000 or a lone surrogate, failed `JD2005` (`invalid byte sequence`,
  `unsupported Unicode escape sequence`) and now runs in the engine
  (`bind.serverText`). On SQLite a `$ends-with` whose pattern begins with U+0000
  matched every row, and one over a stored value holding U+0000 read the value
  cut short at it; the suffix now compares bytes and answers as the engine
  does. A lone surrogate that SQLite stores still reads back from a native
  projection, group key or distinct as three U+FFFD (a named deviation:
  [NATIVE-PLANS](NATIVE-PLANS.md#reads)).

## 31. A row stored again moves in a live view, and a live event-time sum stays maintained

- A row deleted and stored again with the document it had, in one
  transaction, left no capture record, so a live view kept it where it was
  while `execute` listed it after the rows it ties with: three rows tied at
  one sort value, `p` deleted and inserted again, answered `["p","q","r"]` live
  and `["q","r","p"]` when run — on SQLite and on PostgreSQL, in a maintained
  window, a group, a re-run and an asynchronous view alike. Such a commit now
  carries a `replace` of the row's whole document at `/<table>/<key>`
  ([LIVE-FORMAT §3](LIVE-FORMAT.md#3-the-op-mapping)) when a collection's
  `insert`, `put` or `delete`, or an entity's `create` or `delete`, wrote it,
  and every live view reads the row at its new place. Observers and the
  persisted log receive that record where they received none; a replicating
  store sends no operation for it, since a replica holds rows without their
  order. A unit of work's save, a membership and a foreign-key action that
  delete a row and store it again unchanged are still no record.
- A replicating store under journal capture refused a transaction that
  unlinked and linked one pair again across two saves (`JD0060`, "a logical
  operation must change its row"); the membership row is the one the replica
  holds, so the transaction now commits and sends no operation for it
  ([REPLICATION-FORMAT](REPLICATION-FORMAT.md)).
- An event-time `sum` or `mean` holding two rows at one instant whose readings
  do not add exactly handed its registration to a fresh run (`live.mode`
  `rerun`; `JD0051` at registration or as the view's error under
  `mode: 'incremental'`). The view now adds rows sharing an instant in the
  table's order, as a fresh run adds them, and stays maintained with the same
  answer: `live.mode` reads `bucket` or `rolling` where it read `rerun`, and a
  registration that demanded incremental maintenance is no longer refused for
  it. The view reads the position of each row that shares its instant with
  another (one point read per such row, again when a record places the row
  anew).

## 32. A retype into text spells the value as the store reads it

- A rebuild that retyped a number member into text copied it through the
  engine's cast: on SQLite `5` read back as `"5.0"`, `1e21` as `"1.0e+21"` and
  `1/3` as `"0.33333333333333332"`; on PostgreSQL `1e21` as
  `"1000000000000000000000"` and `1e-7` as `"0.0000001"`; and a boolean as `"1"`
  or `"0"` on both. The copy now writes the text JavaScript's `String()` spells
  for the value the store read — `"5"`, `"1e+21"`, `"0.3333333333333333"`,
  `"1e-7"`, `"true"` and `"false"` — on both engines
  ([MIGRATION-FORMAT §10](MIGRATION-FORMAT.md#10-the-rebuild-procedure)). An
  integer keeps its digits; on PostgreSQL a scale a retype from text left is
  dropped (`"12.0"` is `"12"`), and an integer from 1e21 up is spelled with its
  exponent. A number key another table's foreign key references, and the column
  that references it, keep the cast (`"5.0"` on SQLite), so the reference still
  matches. On SQLite a number whose shortest spelling takes 16 or 17 significant
  digits can still end in another last digit than `String()` writes; the text
  reads back as the same number.
- On PostgreSQL a text spelling an unsigned hexadecimal, octal or binary integer
  (`0x10`, `0o20`, `0b101`) retyped into a number, an integer or a boolean was
  refused `JD0023`, although the cast reads it as `Number()` does; it now
  retypes (`0x10` lands as 16). A sign, a fraction or digits grouped by `_`
  (`-0x10`, `1_000`), which `Number()` reads as `NaN`, are refused as before, and
  SQLite, whose cast reads `0x10` as `0`, refuses it as before. A text below the
  double range (`1e-400`) retyped into a number lands as `0`, as `Number()`
  reads it, unchanged.
- A migration document an earlier release planned carries its own copy and runs
  as it did; an applied document is the one its history records, so keep it as
  it is, and plan with this release only what is not yet applied. The tables a
  retype leaves are declared as before.

**Downgrade.** The tables and the history this release writes are the ones the
previous release writes; only the text a retype into text copied differs (`5`
where it wrote `5.0`). The previous release opens such a store and reads those
values as the text they hold, and it runs a migration document this release
planned as written.

## 33. A key recorded under its own spelling, and four answers the engine gives

- A collection row written by another spelling of its numeric key —
  `delete('16.0')` or `put(doc, '16.0')` of the row stored under 16, a key
  column that is numeric — was recorded under the spelling the call named it
  by: journal capture recorded `remove /t/16.0`, a pointer no row has, so a
  mirror applying the feed failed (`JP2001`) and a replicated delete refused its
  transaction `JD0060`; and in session capture such a delete followed by a
  store of the same document in one transaction left no record. Both modes now
  record the row under the key it is stored under (`remove /t/16`, and the
  `replace` a row stored again carries), as they record an entity's
  ([LIVE-FORMAT §3](LIVE-FORMAT.md#3-the-op-mapping)). `put` still answers the
  key as the call passed it, and a text key column holds `'16.0'` as a key of
  its own, as before.
- An entity row whose instant key is kept as an epoch column, stored again
  under another spelling of the instant — deleted as `2026-03-01T00:00:00.000Z`
  and created as `2026-03-01T00:00:00Z` in one transaction, or `put` so by a
  unit of work — was recorded as an update under the pointer it had: session
  capture recorded `replace /E/2026-03-01T00:00:00.000Z/at` beside a `replace`
  under the new pointer, and a unit of work's save recorded its change under the
  new pointer alone, so a mirror applying the feed failed (`JP2001`) at that
  record or the next. Both modes now record `remove` at the pointer the row had
  and `add` at the new one with the whole document. A replicating store, which
  committed such a session-mode transaction and sent an envelope its replica
  refused (`JD2104`), or under journal capture refused it with an unnamed
  `JD2104` or failed `JP2001`, now refuses it `JD2104` in either mode, naming
  the row, and writes nothing
  ([REPLICATION-FORMAT](REPLICATION-FORMAT.md)): store the row under the
  spelling it holds.
- A collection store profile predicate bound to a `null`, a boolean, an object
  or an array — alone, or as an item of a membership list — compared with a
  member that can hold one answered as if no row held it: under
  `{ $eq: ['$it.tenant', '$tenants[*]'] }`, `tenants: ['a', null]` answered the
  `'a'` rows without the `null` ones, and on SQLite a boolean failed in the
  driver. `execute`, `query` and `explain` now refuse it `JD0011`
  ([MODEL-FORMAT §8](MODEL-FORMAT.md#8-the-safe-execution-profile)). Against a
  member that cannot hold it (`type: 'string'` and `null`) the call answers as
  before. Bind the tenant as a string or a number.
- `explain()` given externals that leave a store profile predicate's external
  unbound, or bind it to a value the run refuses, reported the plan of a run
  that never happens (`mode: 'native'` on a collection, `'set'` on an entity and
  the store root); it now refuses `JD0011`, as `execute` does. `explain()` with
  no externals reports the plan as before. `all()` under such a predicate is
  still refused `JD0011`, and the reason now names `query('$[*]', { externals })`.
- An entity `$where` comparing a member reached through a related entity — a
  `$count`, `$exists` or `$empty` of a hop, or a comparison of the member it
  returns — with a string literal holding a lone surrogate compared U+FFFD in
  its place and answered other rows than the engine; the conjunct now runs in
  the engine (`predicate.loneSurrogate`), as a comparison on the root does, so
  `explain()` names `set` where it named `native` and `strict: true` refuses it
  `JD0010`.
- On PostgreSQL an entity `integer` member whose `numeric` column holds an
  integer past ±(2^53 − 1) with a scale — `9007199254740993.0`, which a retype
  from text leaves — read back as the rounded number; it is now refused
  `JD2003`, as the same integer without the scale is (§28).

## 34. A PostgreSQL layout index under another condition is refused at open

A layout index (`physical.indexes`) whose condition the database holds in
another form than the model declares — recreated as `WHERE status IN
('active')` under a declaration of `IN ('active', 'pending')` — opened on
PostgreSQL as if nothing had drifted, because the open compared the index's
shape alone: a declared partial unique index then let two `pending` rows of one
key in. The open now reads the condition back from the catalog and refuses one
that reads as another condition `JD0002` (`index '<name>' is declared as`, the
server's text and the declared rendering), as SQLite does
([MODEL-FORMAT §12](MODEL-FORMAT.md#12-existing-column-layouts)). Every
spelling the server reads as the declared condition still opens — operands in
another order, a list as `IN`, `= ANY` or an `OR` chain, a comparison flipped,
the server's casts and literal spellings — and so does a condition either side
does not read back. Recreate the index under the declared condition, or
declare the condition the index holds. Nothing is altered, and SQLite is
unchanged.

## 35. A Bun backup copies in a worker, and the calling thread runs meanwhile

On Bun, `backupTo` and `snapshotDatabase` copied on the calling thread,
because Bun's `node:sqlite` backup runs every step before it returns: no timer,
I/O callback or other work ran until the copy ended, and an abort a timer or a
microtask raised landed only after the last page. The page copy now runs in a
worker on the same dedicated read-only connection
([HOSTS](HOSTS.md#existing-file-adoption-and-backup)): an abort raised anywhere
and a passed deadline stop it between pages, `onProgress` is called on the
calling thread as the worker's steps report, and the copy's contract (codes,
cleanup, atomic publication, a point-in-time copy under the store gate) is
unchanged. Three answers change. A timer or a microtask abort now stops the copy
mid-way instead of after its last page. A store call a timer makes during a
copy now waits at the store gate and fails `JD0012` once `queueTimeout` passes,
where it used to run after the copy; pass a longer
`queueTimeout` to a store whose backups outlast it. An ungated statement on a
snapshot's own connection can now run during the copy: under WAL it commits
outside the copy, under a rollback journal it fails `database is locked` once
its busy timeout passes. Bundles and compiled executables need no new
entrypoint: the worker travels inside the driver. Node is unchanged.

## 36. A plan that rebuilds what a table an earlier release created holds

`planColumnUpgrade(connection, model)` is new
([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-definitions-a-table-holds)).
It reads the catalog and plans a link from the model to itself that rebuilds
each generated column, index expression and interval CHECK a collection table
holds otherwise than a fresh store of the same model creates it: on SQLite a
union member's column an earlier release typed (§18), on PostgreSQL an
open-container path's column, expression or CHECK held without the guard
(§21), or with it under a model that now declares the container. Nothing else
changes: a store opens as before, `planMigration` and `migrate()` plan and run
what they did (a plan between identical models still plans nothing, so the
plan from a model read back by `introspect()` is unchanged), and a table this
release or the previous one created for the model it holds plans no step; one
created while the model declared a path's container otherwise (or left it open)
is rebuilt to the spelling of the model it holds now. Applied, the link keeps
every stored document and every query's answer, and the table it rebuilds
behaves as a fresh one:

- On SQLite, a conforming document of another kind than the column's type
  (`{ q: 'text' }` under `['number', 'string']` over a `REAL` column) is
  stored, where it was refused `JD2005`, and a comparison of that kind reads the
  column and seeks its index (`explain().indexes` names it) where it read the
  document.
- On PostgreSQL, a conforming document whose open container is the other kind
  (an object keyed `0` where the index step reads an array) holds nothing at
  the step: it no longer collides in a unique index with the array holding the
  same value (`JD2005`), and a bad span there is written, where the table's own
  CHECK refused it `JD2005`.
- On PostgreSQL, a model that declares the container (`type: 'array'`) over a
  table created while it was open gets the unguarded definitions a fresh store
  creates for it; no answer changes for the documents the model admits. A
  document of the other kind written while the container was open (`{ u: { 0: 1 } }`
  beside `{ u: [1] }`) collides in a unique index over the rebuilt column, and the
  link fails `JD0023` (`constraint failed`, nothing changed): migrate the
  documents first.

**Downgrade.** The link creates the definitions this release and the previous
one create, so the previous release opens the table it rebuilt. A release from
before the untyped union column (§18) refuses such a SQLite table `JD0002`, and
one from before the guard (§21) such a PostgreSQL table, as each refuses a table
a later release created; go back by the statements those sections give.

## 37. A member of any name in an entity index, an index condition and a rule

An entity index path, an index condition's operand (on an entity or a
collection) and a database rule's operand named a member as `$.<member>` over
ASCII identifiers, so a member named `日本`, `é`, `123` or `a b` took its own
`index` or `unique` flag but was refused in any of them (`JD0004` at the index
path or condition, `JD0005` at the rule). Each now takes the bracket spelling,
`$['日本']` or `$.new['a b']`, read through the query language's path grammar
([MODEL-FORMAT §9.2](MODEL-FORMAT.md#92-the-x-entity-vocabulary-a-closed-set)),
and answers as the same index, condition or rule over an identifier-named
member does, the store's enforcement and the database's alike. A model whose
members are all identifiers plans exactly the SQL it planned before, so a store
the previous release created opens, plans and introspects as before, with three
answers changed:

- `introspect()` reads a `unique` or `index` flag on a member that is no
  identifier back as the flag, where it reported the index `unmapped-index`
  and a plan from the derived model created it again.
- An index condition reads a member named `op` (`$.op`) as its column, where
  it refused it as a rule's operation; without such a member `$.op` is still
  refused.
- `introspect()` types a member an expression index reads whose name holds
  `]`, where the derived schema left it out.

A rule's paths are one path in every spelling: an update rule reading an
incremented member, a store-owned layout's rule reading an epoch member, and a
PostgreSQL audit that would round a number are refused in the bracket spelling
as in the dotted one.

**Downgrade.** The previous release refuses a model that writes a bracket
path in an entity index, a condition or a rule (`JD0004` at the index path or
condition, `JD0005` at the rule), so it does not open a store whose model
declares one; go back by declaring those members' indexes as `unique` or
`index` flags, or by renaming the members to identifiers. Tables of a model
without one are the ones the previous release creates.

## 38. One rule for the externals a store call binds

An external is admitted, bound and compared by one rule on every surface that
binds one — a collection's `execute`, `query`, `explain` and `all`, an entity
query, a point read and the full scan a call diverts to
([MODEL-FORMAT §8](MODEL-FORMAT.md#8-the-safe-execution-profile)). Answers that
change:

- A collection call the store diverted to a full scan (its own external a
  value the database cannot take) bound the store profile predicate's
  externals as `NULL` and answered no row; it now binds them and answers the
  engine's rows.
- A store profile predicate's boolean, object or array its member cannot hold
  failed in the SQLite driver, uncoded (`ERR_INVALID_ARG_TYPE`,
  `ERR_INVALID_STATE`); it now matches nothing, as on PostgreSQL and in the
  engine.
- An entity query refused `JD0011` a predicate list holding a `null` or a
  boolean its column cannot hold, and a point read (collection or entity)
  refused a `null`, a boolean, or a list holding one, even where its member
  cannot hold it; each now answers the engine's rows (`undefined` for a point
  read the predicate does not keep). A value the member can hold, and a missing
  external, are refused as before, and a point read's reason for a missing one
  now reads as the query engines' (`… it is missing, and a mandatory predicate
  runs in the database or not at all — pass it as get(key, { externals })`).
- On SQLite a document's external integer past 2^53 compared by its digits,
  so `$eq ['$e.n', '$x']` with `x` 2^60 missed the row the engine finds; the
  call now runs in the engine over the whole collection, as for any external
  the database cannot bind (`explain()` given it reports `set` mode).
- A store predicate's function or symbol failed in the SQLite driver on a
  collection call and was refused `JD0011` by an entity query and a point
  read; every surface now refuses it `JD0011` with one reason (`… it holds a
  function, which is no JSON value …`).
- An external bound to a variable first (`$let`, `$for`, a quantifier, a
  grouping key) and compared through it, reached through a slice or a
  descendant segment, or read by `$distinct`, `$index-of` or a grouping key,
  that holds a `Date` or another object read as `{}`, was compared as `{}`; it
  is now refused `JD0041`, as a direct operand is. A comparison of such a
  variable with the external it is bound to answers, as one of the external
  with itself does. Pass the JSON value it stands for.
- A `bigint` external a comparison reads matched no row (`$ne` every row); it
  is now refused `JD0041`. Pass `Number(value)`.
- `all()` refused `{ externals }` (`JD0013`) and so was always refused under a
  predicate that names one; it now binds them: `all({ externals })`.
- An entity's `page()` took `externals`, `strict`, `pushdown` and
  `strictStreaming` and read none of them; each is now refused `JD0013`. Drop
  them from a page's options.

## 39. A text retyped into a number as `Number()` reads it, a number-first union read back, and the column upgrade at the command line

- A rebuild that retyped a text member into a number, an integer or a boolean
  refused `JD0023` a number led or trailed by a blank `Number()` trims and
  neither engine's cast skips (a no-break space, U+FEFF, U+3000, another space
  separator, U+2028, U+2029: `'\u00a05'`); it now retypes it as `Number()`
  reads it (`5`), on both engines
  ([MIGRATION-FORMAT §10](MIGRATION-FORMAT.md#10-the-rebuild-procedure)). A
  blank text (the empty text, `'   '`, a no-break space alone) is refused as
  before, now as a documented limit: it names no number a writer meant. A key
  another table's foreign key references, and the column that references it,
  keep the engine's cast and refuse such a text as before.
- On SQLite `introspect()` of a table holding the untyped column of an indexed
  member whose union lists `number` first (`['number', 'string']`,
  `['number', 'boolean']`, `['null', 'number', 'string']`) read the member back
  as `{}`, a model whose plain read is not the table's, so `openStore` of the
  model read back refused the table `JD0002`. It now reads the member back as
  `{ type: ['number', 'string', 'boolean', 'object', 'array', 'null'] }`, a
  union of every kind behind `number`, whose read is the table's: the model
  read back opens the table, and the `unmapped-type` row says the union's own
  types are not recorded. A member whose union lists another type first comes
  back untyped, as before. A plan from the model read back to the authored one
  takes no step over the column (§46).
- `jaren-db plan --model <model> --store <db> --upgrade-columns [--id <name>]
  [--out <file>]` is new: it prints or writes the link `planColumnUpgrade`
  plans from the catalog (MIGRATION-FORMAT §11), and plans nothing for a
  database already current.
- A rebuild whose statement failed on a driver that throws (node:sqlite, a
  wasm or Bun build) named its step once for every statement before the one
  that failed (`migration 'm' step 0 (rebuild) failed: JD0023: migration 'm'
  step 0 (rebuild) failed: …`); it now names it once, as on PostgreSQL. The
  code is `JD0023`, as before.
- A migration document an earlier release planned carries its own copy and runs
  as it did.

**Downgrade.** The tables, the generated columns and the history this release
writes are the ones the previous release writes. A migration document this
release plans for a retype out of text reads the text through `trim()`
(`pg_catalog.btrim()` on PostgreSQL), which the previous release runs as
written. A model `introspect()` reads back here opens a table the previous
release created under it. The previous release refuses `--upgrade-columns` as
an unknown option; plan the link there through `planColumnUpgrade`.

## 40. A row a save, a membership or a foreign-key action stores again moves in a live view

- A row a unit of work's save removed, a membership row an `unlink` removed, or a
  row a foreign-key action removed, stored again with the document it had in the
  same transaction, left no capture record (session capture) or none for a row a
  read had loaded (journal capture), so a live view kept it where it was while
  `execute` listed it after the rows it ties with. Such a commit now carries a
  `replace` of the row's whole document in both modes
  ([LIVE-FORMAT §3](LIVE-FORMAT.md#3-the-op-mapping)); observers and the persisted
  log receive it, and a replicating store sends no operation for it.
- Journal capture recorded a unit of work's removal of a row no read loaded under
  the spelling of the key it was given (`/N/16.0`, `/E/1772323200000`), and a
  replicating store refused the transaction `JD0060`. The removal now reads the row
  first (one statement when no foreign key reaches the entity) and is recorded
  under the key the row holds; the transaction commits.
- A row deleted, stored again with another document and patched or updated back
  to the document it had in one transaction was recorded with the intermediate
  document, and a replicating store refused the transaction `JD2104`. The record
  now carries the document the row holds, and the transaction commits.
- Under session capture, a delete that a foreign key reaches, made after a row was
  stored again by an insert in the same transaction, now reads the rows its
  foreign-key actions reach before it runs, as journal capture does.

## 41. Strings the database would read as another string
- A string external holding a lone surrogate was bound as U+FFFD (SQLite answered the rows holding
  U+FFFD; PostgreSQL failed `JD2005`), and on PostgreSQL one holding U+0000, or a membership list
  holding either, failed `JD2005`; such a call now diverts to the engine (`bind.external`) and
  answers what `pushdown: false` answers. On PostgreSQL an entity query's literal holding U+0000
  failed `JD2005` and now runs in the residual (`bind.serverText`).
- A graph load whose `where` compares a string literal holding a lone surrogate answered the rows
  holding U+FFFD, and a native mutation's `where` changed or deleted them; both now refuse
  (`JD0032`, `JD0038`) and change nothing. Select such rows through `execute()`.
- A write that put a lone surrogate into an entity column (a mapped member, a key, a foreign key, a
  `physical` layout's column) stored U+FFFD, so `get` answered another string than was written and
  two such keys collided; it is now refused `JD2003` naming the member, by `create`, `update`,
  `saveChanges()` (which then writes none of its records), a physical transform's output and a
  native mutation alike. A read by such a key answered the row stored under U+FFFD and now answers
  absent; a staged `remove` or `link` by it, which removed or linked that row, is refused `JD2003`. Repair: write `value.toWellFormed()`, or keep the member in the
  document, which stores it as written.
- An entity profile predicate comparing such a literal admitted the rows holding U+FFFD; it is now
  the `TypeError` at first use a collection's already was.
- A profile predicate's external holding a lone surrogate — and on PostgreSQL one holding U+0000 —
  was bound as the database receives it, so a tenant predicate kept the rows of the tenant stored
  under U+FFFD (on PostgreSQL U+0000 failed `JD2005`); every surface that binds it (`execute`,
  `query`, `explain`, `live`, a cursor, `get(key, { externals })`) now refuses it `JD0011`, naming
  the external. A membership list's item holding a lone surrogate is still bound on SQLite, whose
  JSON reads it as written. Bind well-formed strings (`toWellFormed()`).
- A `query()` cursor whose filter holds a registered function that can raise yielded the rows before
  the one it raised on; it now reads the statement whole first and raises before its first item, as
  the engine does (`streaming: 'buffered'`, `bind.raisingFunction`), so `strictStreaming: true`
  declines it `JD0037`. Put a selective conjunct the planner translates first, or type the member
  so the function cannot raise, to keep the row stream.

## 42. A join table bounded by its entities' profile predicates, keys and literals the database cannot hold, and a Bun backup under a lock

- On a store (or a call) whose profile holds a predicate for an entity a
  many-to-many join table relates, a read of the join-table root
  (`$.<JoinTable>[*]`, the client's `memberships` handle) answered every
  tenant's memberships. It now answers only the join rows whose row on each
  bounded side the predicate admits — every surface, natively and in the
  engine — binds that side's externals (a read that leaves one unbound is
  refused `JD0011`, as a read of the side is), and a live query over it
  re-runs on a write to the side. A side predicate the planner cannot
  translate, which a read of the root never translated before, is now the
  `TypeError` at first use a read of the side gives. A profile that should
  expose every membership names its predicate per call instead, or keys none
  by the related entities.
- A collection key holding a lone surrogate was bound as U+FFFD, so on SQLite
  `insert` collided with the key spelled with U+FFFD (`JD2001`), `put`
  replaced that key's document, and `get`, `patch` and `delete` addressed it;
  on PostgreSQL `insert` and `put` failed `JD2005` and `get` and `delete`
  addressed it. `insert` and `put` are now refused `JD2003`, and `get`,
  `patch` and `delete` by such a key answer `undefined`, `JD2006` and `false`,
  as an entity key's read does. Repair: write `key.toWellFormed()`.
- `create()` of an entity with a many-to-many array left no capture record of
  a membership row a delete in the same transaction had removed (session
  capture), and a journal record a live view could not tell from a new row, so
  a live query over the join table kept the row where it was. Such a row is now
  recorded as a `link` records it: a `replace` of the membership row in both
  modes ([LIVE-FORMAT §3](LIVE-FORMAT.md#3-the-op-mapping)).
- On PostgreSQL a profile predicate comparing a string literal holding U+0000,
  or a list item holding U+0000 or a lone surrogate, failed every query with an
  internal error (collection) or `JD2005` (entity); every query surface now
  refuses it `JD0011`, and a point read answers as before. A graph load's or a
  native mutation's `where` comparing one failed `JD2005` and is now refused
  `JD0032` or `JD0038` before the statement. An entity query comparing a
  column or a member with such a list item failed `JD2005` and now runs in the
  residual (`bind.serverText`), answering what `pushdown: false` answers.
- On PostgreSQL a layout index whose stored condition compares a column cast
  to a type that rounds it — an integer to `real`, a bigint to `real` or
  `double precision`, a numeric to either — opened as the declared uncast
  condition, though the two hold different rows. It is now refused `JD0002`
  naming both; declare the condition the index holds, or recreate the index
  under the declared one. A cast that holds every value (an integer to
  `double precision`, a smallint to `real`) opens as before.
- A Bun backup started while another connection held the file's lock (a
  rollback journal) held the calling thread for the whole busy timeout — first
  reading the database's file, then waiting for the worker to begin — so a
  lock a timer or an I/O callback of that thread would release was never
  released and the backup failed `JD2078`. The calling thread now runs while
  the worker waits the lock out, and the copy completes once it is released.

## 43. Externals, wide integers and cursors that answer as the engine

- An external reached through a filter segment (`$xs[?@.k == 1].at`), handed to a comparison by
  `$head`, `$tail`, `$reverse`, `$subsequence` with literal bounds, `$get` with a literal key, an
  operand of `$seq` or a member of an array or object constructor compared whole, or bound as a
  `$fold` accumulator's initial value, that holds a `Date` or another object read as `{}`, or a
  `bigint`, was compared as `{}` (as no number) and matched no row; it is now refused `JD0041`, as
  a direct operand is. So is one a filter compares or hands to a path function on the way
  (`$xs[?@.at > "2026"]`), which the filter read as `{}`. A value the filter or the operator leaves
  behind is not read, and the call answers as before. Pass the JSON value it stands for.
- On SQLite a store profile predicate comparing a member with an external integer past
  ±(2^53 − 1) (`$eq ['$it.u', '$x']`, `x` 2**60) bound the number as it is, and SQLite compared it
  exactly with the stored JSON integer's digits (`1152921504606847000`, 2^60 + 24), so the row was
  dropped or kept otherwise than the engine. It now binds as the integer its own shortest digits
  spell and keeps the rows the engine keeps, in the same statement; a `number` member's column
  takes the number as before. A stored integer another writer spelled with other digits than a
  JavaScript number's shortest is compared by those digits.
- On PostgreSQL a native statement that projects an `integer` member (`$return: '$it.v'`, or an
  object or array constructor of it) answered the nearest double for a stored integer the number
  rounds (`9007199254740993`, written by trusted SQL); it is now refused `JD2003`, as the row read
  whole and the engine refuse it. Store such a value as a string, or keep it within ±(2^53 − 1).
- A `query()` cursor whose return runs in the engine per row (`explain().mode` `row`) and can
  raise on a row — `{ $upper: '$it.u' }` over a member the schema does not type exactly `string` —
  yielded the items before the row it raised on; it now reads the statement whole first and raises
  before its first item, as the engine does (`streaming: 'buffered'`, `bind.raisingProjection`),
  so `strictStreaming: true` declines it `JD0037`. Type the member so the return cannot raise to
  keep the row stream.

## 44. A join table indexed over its second key column, and a many-to-many hop counted in one statement

- A many-to-many join table this release creates carries an index over its
  second key column (`Label_User_User_key` on `Label_User`, beside the primary
  key `(Label_key, User_key)`), so a filter on that column, the cascade from its
  entity and a membership read from that side seek it where they read the whole
  table (`SCAN`). Under a profile that refuses full scans (`refuseFullScan`), such
  a read was refused `JD0011`; over a table this release creates it runs. No
  answer changes. A join table an earlier release created opens, reads, writes
  and migrates as it did, without the index; `planColumnUpgrade(connection,
  model)` (`jaren-db plan --upgrade-columns`) plans the one `CREATE INDEX` that
  gives it one (`report.upgraded` names `Label_User.Label_User_User_key`), and
  plans nothing once it is there ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-definitions-a-table-holds)).
- A link this release plans creates a join table with the index; one that renames
  a join table with its endpoint drops the index where the table has one
  (`DROP INDEX IF EXISTS`) and creates it under the name a fresh build gives it,
  and one that rebuilds a join table indexes it after it takes its final name.
  The default shadow builds its baseline's join tables without the index, as the
  earliest release did. A rename link an earlier release planned applies, as
  before, to a join table without the index; applied to one this release created,
  it leaves the index under the table's old name: on SQLite `migrate()` refuses
  the link `JD0023` (`the migrated shape does not equal the target model's:
  unexpected index:Label_User_User_key`) with nothing changed, and on PostgreSQL,
  which compares no shape after a link, the next open refuses the table `JD0002`.
  Plan the link again with this release, or drop the old index in a `sql` step
  before it.
- A many-to-many hop read only for its count or its existence —
  `u.labels.all().count()`, `u.labels.all().exists()`, its negation (the users
  without a label), a count compared with a number — ran on the engine's set path
  (`a navigation hop translates only as one plain correlated FLWOR`) and is now one
  native statement on SQLite and PostgreSQL: a correlated count or `EXISTS` over
  the join row, with the target row it names tested inside it. Any hop counted or
  tested through a second hop that reaches at most one row lowers the same way.
  The answer is the engine's (`pushdown: false`), a join row whose target row a
  writer that did not enforce the foreign key deleted included (it is not
  counted); `explain().mode` reads `native`, and a call with `strict: true` that
  was refused `JD0010` for the hop now runs.

**Downgrade.** The previous release refuses a store whose join table this
release created, or that the upgrade link indexed: `JD0002` (`entity
'Label_User': the existing table does not match the declared model (1 declared
indexes exist, the model declares 0 — the database has Label_User_User_key,
which the model does not declare)`). Go back by dropping each such index
(`DROP INDEX "Label_User_User_key"`); the table then opens on the previous
release as one it created. A store whose join tables an earlier release created
and that never ran the upgrade link opens on the previous release as before.

## 45. A digit name read back as a name, a key past its column's width, and a join table checked before a PostgreSQL link commits

- On PostgreSQL a generated column, an index expression or an interval CHECK
  over a member name the path text spells as an index (`$.s['0']` with `s`
  declared `type: 'object'`, or the document's own `$['0']`) was written without
  the guard, in the text an index step off an array takes, so `introspect()`
  read it back as that index (`$.s[0]`, `s` an array), an interval over it did
  not reopen (`JD0002`), and a plan from a model that reads the name under the
  guard to the model derived from the table rebuilt the column. A table this
  release creates reads such a name under the object guard whatever the schema
  declares; it reopens, introspects to the names it was declared with, and the
  round trip plans nothing. A comparison over the path still reads the column,
  and a document's answers do not change. A table an earlier release created
  opens as it did (one with such an interval still refuses `JD0002`), and
  `planColumnUpgrade(connection, model)` plans the link that rebuilds its
  columns and CHECK to the guarded text (`report.upgraded` names each); after
  it the table opens and introspects to the names. SQLite spells a name and
  an index apart and is unchanged.
- On PostgreSQL a point read, a tracked update or delete and a key-addressed
  `mutate({ key })` over an adopted `smallint` or `integer` key column refused a
  key past the column's width (`get(3000000000)`) `JD2005` (`value
  "3000000000" is out of range for type integer`); the key's parameter is now
  spelled `($n)::bigint`, so such a key names no row, as the engine answers
  (`get` answers `undefined`, `mutate` affects nothing, a tracked update is
  `JD2006` as for any key no row holds), and the primary key's index serves
  every key.
- On PostgreSQL `migrate()` with a target `model` now verifies the many-to-many
  join tables a link leaves as the next open verifies them. A rename link an
  earlier release planned, applied to a join table this or the previous release
  indexed over its second key column, left the index under the table's old
  name and the next open refused the table `JD0002`; the link now fails
  `JD0023` (`the migrated shape does not equal the target model's: entity
  'Label_Person': … the database has Label_User_User_key, which the model does
  not declare; the next open would refuse the table (JD0002), so nothing was
  changed: …`) before it commits, as it does on SQLite. Plan the link again
  with this release, or drop the old index in a `sql` step before it. A link
  that leaves every join table as the open accepts it applies as before.

**Downgrade.** The previous release opens, reads, queries and introspects a
store this release creates exactly as this release does: it reads the guarded
text of a digit name as the other spelling of the path. Its
`planColumnUpgrade` plans a link that rebuilds such definitions to the
unguarded text; do not apply it, or a name `'0'` reads back as an index again.
A rename link the previous release planned is refused by this release where
it would leave a join table the open refuses; plan it again.

## 46. A union plan that keeps its column's read, and a PostgreSQL index key read back

- On SQLite a plan between two models whose indexed member lists several types
  compared the type lists, so one that changed them and not the column — the
  same first type behind other types, `['number', 'string']` to `['number',
  'boolean']` or to `['number', 'string', 'boolean']`, `['string', 'number']` to
  `['string', 'boolean']`, and the model `introspect()` reads back from a
  number-first union to the authored one — dropped and added the column with the
  same read and rebuilt its index. It now compares the column as the table holds
  it, its type and its read, and plans no step where they are equal and the
  second model takes the column of the first type a table of an earlier release
  holds (§18). A plan that changes the read, the type, or a column such a table
  holds in a type the second model does not take rebuilds it as before. The
  documents, the answers and the store's shape are those of the rebuilt store;
  a migration document an earlier release planned keeps its steps and runs as
  written. PostgreSQL, whose column takes the first type, is unchanged.
- On PostgreSQL a layout index whose term is an expression (`lower(code)`) was
  verified by the term's position alone, so an index recreated over another
  expression (`upper(code)`), another column or the plain column opened as the
  declared one. The open now reads the key the server holds under each
  expression term back out of the catalog (`pg_get_indexdef`) and compares it
  with the declared term as it compares a condition (MODEL-FORMAT §12): a
  spelling the server reads as the same expression opens, another is `JD0002`,
  the message naming the term, the key the server holds and the declared term
  as the PostgreSQL rendering writes it. A term's direction, operator class and collation
  are not compared, and neither is a key either side does not read back (a
  function the server respells, `TRIM`, or a literal it rewrites by its type).
  An adopted index the open refuses now held another key than the layout
  declares: recreate it as declared, or declare the expression it holds.
  `explainMapping(model).entities.<E>.declaredIndexes[i].expressions` names the
  `$sql` term of each expression term, `null` beside a column term.

**Downgrade.** The tables, generated columns and indexes this release creates
are the ones the previous release creates, and it reads the catalog without
writing it. A store migrated through a link that took no step under this
release opens under the previous release, which reads that column alike. An
adopted PostgreSQL layout this release opens, the previous release opens.

## 47. Seeks over a path that leaves a container open, and over another kind of a union member, on PostgreSQL

- On PostgreSQL a comparison or an ordering over an index path whose container
  the schema leaves open (`$.u[0]`, `$.u['0']` with no declared `type`) read the
  guarded document instead of the generated column, so a comparison read every
  row (§21). It now reads the column wherever the table holds it read under the
  same guard — every table the previous release or this one creates — and a
  comparison seeks its index (`explain().indexes` names it); an ordering over a
  name that reads as an index that ran in the set residual runs native. The
  answers are the same. A table that holds the column unguarded (one created
  before the guard, or while the model declared the container) is recognized at
  open and still read through the guarded document until `planColumnUpgrade`
  rebuilds it (MIGRATION-FORMAT §3). An ordering is still sorted rather than read
  in index order (`ASC NULLS FIRST`), and a grouping key reads the document, as
  for every path.
- On PostgreSQL a declared index over one member of several scalar kinds now has
  an index beside it for each kind besides its column's (`c_by_q$text` beside
  `c_by_q` over `['number', 'string']`, POSTGRESQL.md), so a comparison of that
  kind, which reads the member out of the document, seeks; the statement and the
  answers are unchanged, and beside a non-unique index the index is not unique
  (beside a unique one it is, §48). A store this release
  creates has them; a table the previous release created opens and answers as
  before, reading every row for such a comparison, until `planColumnUpgrade` adds
  them (`report.upgraded` names `c.c_by_q$text`). A link creates them with the
  declared index they sit beside and drops them (`DROP INDEX IF EXISTS`) with it
  or where the member stops holding the kind; a link that gives the member of an
  index it keeps another kind plans none, and the upgrade adds them. The model
  `introspect()` reads back from a table that has them declares the member's
  union (`q: { type: ['number', 'string'] }` where it declared `number`), so it
  reopens the table and plans no index. A bulk load writes the extra index.

**Downgrade.** The previous release opens, reads, queries, plans and introspects a
store this release creates exactly as this release does, but for a collection
table with an index beside a declared index over a member of several kinds, which
it refuses `JD0002` naming the index (`the database has c_by_q$text, … which the
model does not declare`): drop those indexes (`DROP INDEX "c_by_q$text"`) and it
opens the table and answers alike. A table `planColumnUpgrade` gave them is the
same. A table the previous release created and this release opened is unchanged.

## 48. A unique index over a member of several kinds refuses a duplicate of every kind on PostgreSQL

- On PostgreSQL a unique index over a member the schema lets hold several scalar
  kinds (`q: { type: ['number', 'string'] }`) keyed the member's generated
  column, which holds the first type and reads every other kind as `NULL`, so two
  documents with `q: 'b'` were both stored where SQLite refuses the second
  (`JD2005`). The indexes beside it (§47) are now unique where the declared index
  is, and stand beside every shape of a unique index: one per combination of the
  kinds a composite index's members hold (`c_by_qr$text$boolean`), under a
  conditional index's condition, and over a member under a guarded path step,
  read under its column's guard. A duplicate of any kind is refused `JD2005`
  (`class: 'constraint'`, the index named in the message) on a store this release
  creates; `1` and `'1'` remain two keys, as on SQLite, and a boolean meets
  booleans alone, as the query engine compares it (on SQLite since §49). A
  write that relied on storing such a duplicate now fails; nothing else answers
  differently.
- A table the previous release created keeps refusing a duplicate of the first
  kind alone until `planColumnUpgrade` adds the indexes. Where it already holds
  duplicates of another kind, the plan refuses `JD0023` (`class: 'constraint'`)
  before any step and names them (`duplicates: [['a', 'b']]`, the message lists
  the documents' keys); change or remove all but one of each and plan again.
- A link that gives the member of a unique index it keeps another kind creates
  the unique index for that kind (`planMigration` from `q: 'number'` to
  `q: ['number', 'string']` under a unique `by_q` plans
  `CREATE UNIQUE INDEX "c_by_q$text"`); a link that makes a non-unique index
  unique rebuilds the indexes beside it unique. The model `introspect()` reads
  back from such a table declares every member's union and the index as
  declared, so it reopens the table and plans no index; a conditional index is
  read back as before (`unmapped-index`). On the previous release's tables,
  `introspect()` → `planModelMigration(derived, model)` for a unique index over
  a member of several kinds now plans that `CREATE UNIQUE INDEX` where it planned
  nothing; no other plan changes. Where such a table already holds duplicates of
  another kind, applying that link fails `JD0023` (`class: 'constraint'`) as any
  unique index created over violating rows does; `planColumnUpgrade` on the table
  first names the duplicates to change.

**Downgrade.** The previous release refuses a table with any index beside a
declared one `JD0002`, as §47 says, unique or not; dropping those indexes
(`DROP INDEX "c_by_q$text"`, every `<index>$…` the table holds) is the one step
for both changes, after which it opens the table and answers alike, and its
unique index again refuses a duplicate of the member's first kind alone.

## 49. A unique index over a member SQLite's untyped column holds keeps `true` apart from `1`

- On SQLite the generated column over a member of several types (`q: { type:
  ['number', 'boolean'] }`), or of none (`q: {}`), is the engine's untyped one,
  which holds a JSON boolean as the integer `0` or `1`. A unique index over it
  keyed the column alone, so a document with `q: true` was refused `JD2005`
  beside one with `q: 1` (and `false` beside `0`), though the query engine
  compares them unequal and PostgreSQL stores both. The unique index now keys,
  after its columns, whether each such member is a boolean
  (`CREATE UNIQUE INDEX "c_by_q" ON "c" ("gx_q", (json_type("doc", '$."q"') IN
  ('true', 'false')))`), in every shape: a composite index after all its
  columns, a conditional one under its condition. `true` and `1` are two keys
  on a store this release creates; every other answer stays (equal values of
  one kind are one key, `1` and `'1'` two, a null or missing member meets
  nothing), a seek over the columns reads the index as before, and a
  non-unique index and a column of one type are unchanged. A duplicate a unique
  index refuses names the index (`UNIQUE constraint failed: index 'c_by_q'`)
  where the message named the column (`c.gx_q`); its code and fields are as
  before.
- A table the previous release created opens and answers as it did, refusing
  `true` beside `1`, until `planColumnUpgrade` drops the index and creates it
  with the key (`report.upgraded` names `c.c_by_q`); the column stays as it is.
  No such table holds both `true` and `1` under the index, since the earlier
  index refused the pair, and the new key splits only what the earlier one
  joined, so the link refuses no table. `introspect()` reads either index back
  as the declared one, and a plan from the model it reads back plans the steps
  it did. Every plan that creates such an index creates it with the key: a link
  that makes it unique or gives its member the untyped column, and the plan
  from a model read back without a conditional index (`unmapped-index`, as
  before) to the model declaring it.

**Downgrade.** The previous release refuses a table with such an index `JD0002`
(`index 'c_by_q' covers (gx_q, null)`); create the index again without the key
(`DROP INDEX "c_by_q"`, then `CREATE UNIQUE INDEX "c_by_q" ON "c" ("gx_q")`) and
it opens the table and answers alike, provided the table holds no `true` beside
a `1` (or `false` beside `0`) under the index: the statement refuses such a
table, so change or remove one of each first. A table the previous release
created and this release opened is unchanged.

## 50. A unique index keys an object or an array by its value, on both engines

- On SQLite a unique index over a member the untyped column holds (a union
  listing `object` or `array`, a `type: 'object'` or `'array'` member, or one of
  no type) keyed a container by the bytes it was written in, so a document with
  `q: {"b": 2, "a": 1}` was stored beside one with `q: {"a": 1, "b": 2}`, which
  the query engine's `$eq` compares equal. Such a member now has a plain column
  (`"kx_q" TEXT`) that two triggers (`c$kx_q$insert`, `c$kx_q$update`) write
  after every insert and every update of the document with the container's key —
  its nodes sorted by path, each member's name as it reads decoded, a number as
  the double it reads as — and the unique
  index has one index beside it over that column (`CREATE UNIQUE INDEX
  "c_by_q$container" ON "c" ("kx_q") WHERE "kx_q" IS NOT NULL`; a composite has
  one per combination of its such members, `c_by_qr$container$value`; a
  conditional one carries its condition). A container equal to a stored one in
  any member order, with a number spelled otherwise (`1.0`), or with a member
  name another writer escaped (`{"\u0041": 1}` beside `{"A": 1}`), is refused
  `JD2005` (`class: 'constraint'`) whoever writes the file; its message names the
  column (`UNIQUE constraint failed: c.kx_q`). Every other answer stays, and a
  seek over the declared index reads it as before. An insert or an update of a
  document that holds a container there costs the trigger's work.
- On PostgreSQL a unique index over a member whose union lists a scalar first
  and an object or an array after it (`['number', 'string', 'object']`) did not
  key a container at all (the column reads it as `NULL`), so two equal objects
  were both stored, where SQLite refused the second; a composite one the same.
  Each such container kind now has an index beside the declared one
  (`c_by_q$object`, `c_by_q$array`) over the member read as `jsonb`, whose
  equality is the query engine's, so the second is refused `JD2005`. Such an
  index holds an entry no larger than PostgreSQL's B-tree allows, as every
  unique index does: a container past it is refused `JD2005` with the server's
  message, as a long string beside it already was.
- A table the previous release created opens and answers as it did, until
  `planColumnUpgrade` adds what it lacks: on SQLite the column, its triggers, the
  `UPDATE` that writes the key of every stored document and the index
  (`report.upgraded` names `c.kx_q` and `c.c_by_q$container`); on PostgreSQL the
  indexes (`c.c_by_q$object`). Where the table already holds documents one would
  refuse, the plan refuses `JD0023` (`class: 'constraint'`) before any step,
  naming them in `duplicates`; change or remove all but one of each and plan
  again.
- On SQLite a link that makes an index unique over such a member adds the
  column, its triggers, the `UPDATE` and the index; one that drops a column (the
  index no longer unique, the member typed), renames the collection, or creates
  an index over a column the from-model already keys is one `rebuild` step of
  the collection, which a table the previous release created takes as well
  (MIGRATION-FORMAT §3). On PostgreSQL a link that gives the member of a unique
  index it keeps a container kind creates its index. `introspect()` reads the
  column, its triggers and the indexes back as the plan's, so the model it reads
  back plans them again and reports no loss for them; on the previous release's
  tables, `introspect()` → `planModelMigration(derived, model)` now plans those
  structures for a model that declares a unique index the read leaves out (a
  conditional one, as before) and, on PostgreSQL, the `CREATE UNIQUE INDEX` of a
  container kind of a union that lists one after a scalar, where it planned
  nothing for them; nothing it planned is removed.
- On PostgreSQL a link that declares the container of a unique index's guarded
  path (`$.u[0]`, `u` from an open container to `type: 'array'`), or stops
  declaring it, planned no step for the indexes beside it (`c_by_u0$text`),
  which kept the other spelling of the guard, and `migrate()` and the next open
  refused the table `JD0002`. The link now drops and creates each of them in the
  spelling the target reads, and the open and `introspect()` accept either
  spelling of their key, as they do the column's.

**Downgrade.** On SQLite the previous release refuses a table with a container
key column `JD0002` (`undeclared: 'kx_q'`); drop the indexes over it, then its
two triggers, then the column (`DROP INDEX "c_by_q$container"; DROP TRIGGER
"c$kx_q$insert"; DROP TRIGGER "c$kx_q$update"; ALTER TABLE "c" DROP COLUMN
"kx_q"`) and it opens the table and answers alike, its unique index again
storing a container beside its reordered twin. On PostgreSQL it refuses a table
with an index beside for a container kind `JD0002`, as §48 says; drop it
(`DROP INDEX "c_by_q$object"`), and drop an index beside a guarded path that a
link of this release created in the other spelling. A table the previous
release created and this release opened is unchanged.

## 51. A unique index over a typed member on SQLite keeps a value of another kind apart

- On SQLite the generated column over a member of one type has that SQL type
  (`REAL` for `number`, `INTEGER` for `integer` and `boolean`, `TEXT` for
  `string`). The store does not validate a member against its declared type by
  default, so the column holds a value of another kind as its own type reads
  it: `true` and `"1"` as the `REAL` `1.0`, `1` and `true` as the `TEXT` `'1'`.
  A unique index over it keyed the column alone, so under `q: { type: 'number'
  }` a document with `q: true` (or `q: "1"`) was refused `JD2005` beside one
  with `q: 1`, under `type: 'boolean'` a `q: 1` beside a `q: true`, and under
  `type: 'string'` a `q: 1` beside a `q: "1"`, though the query engine compares
  them unequal and PostgreSQL, whose typed column reads the other kind as
  `NULL`, stores both. The unique index now keys, after such a column, `''` for
  a value of the column's own kind and any other value as its text (a number
  as the double it reads as, a string quoted, any other value as its JSON
  type): `CREATE UNIQUE INDEX "c_by_q" ON "c" ("gx_q", (CASE json_type("doc",
  '$."q"') WHEN 'integer' THEN '' WHEN 'real' THEN '' WHEN 'text' THEN
  quote(json_extract("doc", '$."q"')) ELSE json_type("doc", '$."q"') END))`,
  in every shape (a composite one after all its columns, and the index beside
  it that keys an untyped member's container; a conditional one under its
  condition). Two values are one key exactly when the query engine compares
  them equal: a value of the column's kind as before (`1` and `1.0` one key),
  a value of another kind by its text (`"1"` and `"1.0"`, which a `REAL`
  column holds as one `1.0`, two keys). A seek over the columns reads the index
  as before, a non-unique index and PostgreSQL are unchanged, and an insert
  evaluates the key. A duplicate names the index (`UNIQUE constraint failed:
  index 'c_by_q'`) where the message named the column (`c.gx_q`); its code and
  fields are as before.
- A table the previous release created opens and answers as it did, until
  `planColumnUpgrade` drops the index and creates it with the key
  (`report.upgraded` names `c.c_by_q`), and so does a table that holds a
  composite index with an untyped member's boolean key (§49) but not a typed
  member's kind. The new key splits only what the earlier one joined, so the
  link refuses no table and plans no duplicate check. `introspect()` reads
  either index back as the declared one, and a plan from the model it reads
  back plans the steps it did; the plan that creates an index the read leaves
  out (a conditional one, `unmapped-index`, as before) creates it with the
  key. Every plan that creates such an index creates it with the key.

**Downgrade.** The previous release refuses a table with such an index
`JD0002` (`index 'c_by_q' covers (gx_q, <expression>) in that order, the model
declares (gx_q)`); create the index again without the key (`DROP INDEX
"c_by_q"`, then `CREATE UNIQUE INDEX "c_by_q" ON "c" ("gx_q")`, a composite
one with an untyped member's boolean key kept) and it opens the table and
answers alike, provided the table holds no two documents the earlier index
joins (`true` or `"1"` beside `1`): the statement refuses such a table, so
change or remove one of each first. A table the previous release created and
this release opened is unchanged.

## 52. Windows and counts over concatenation and arithmetic in a constructor

- A window over an object or array constructor whose operators are `$concat`
  over literals and members typed only `string`, `number`, `integer`, `boolean`
  or `null`, or `$add`, `$sub`, `$mul` and `$div` over number literals and
  members typed exactly `number` or `integer` that read no NULL as a present
  `null`, such as `{ "label": { "$concat": ["$b.title", " by ", "$b.author"] },
  "discounted": { "$mul": ["$b.price", 0.9] } }` under a `$subsequence`,
  fetched every candidate row and ran in the engine. On a collection it plans
  `row` now, as a constructor of `$upper` does (§7): the window is in the
  statement and only its rows are fetched and projected. A count of such a
  constructor is a `COUNT(*)` on a collection and on an entity, and
  `strict: true` accepts it where it refused `JD0010`. A `$where` conjunct that
  compares such an operator no longer holds the conjuncts after it out of the
  statement (`predicate.afterRaising`). The answers are the engine's; as for
  the operators before, a document that violates its schema (inserts are
  unvalidated without a `compileSchema` hook) raised `JQ2001` from a row
  outside the window or from any row of a count, and a row the statement does
  not read raises nothing now. `$idiv` and `$mod`, which raise on a zero
  divisor, and an operator over an operator still run in the engine.
- No table, index or stored value changes; a store the previous release
  created opens and answers as it did.

## 53. An entity index over a declared expression, on PostgreSQL

- An entity `indexes` entry with an `expression` was refused `JD0004` on every
  engine. On PostgreSQL it now plans an index over the host's declared `sql`
  function, its members each a string column read as a collection's
  expression reads it: `{ "name": "by_lower_email", "expression": { "call":
  "lower", "args": [{ "member": "$.email" }] }, "unique": true }` creates
  `CREATE UNIQUE INDEX "User_by_lower_email" ON "User" (lower(("email"
  COLLATE "default")))`, which the server computes on every connection, so a
  raw SQL writer inserts and deletes rows as before and meets the index
  (MODEL-FORMAT §7A). `openStore`, `planModelMigration`, `planInvariants` and
  `introspect` take the declarations as `expressions`, as for a collection's
  expression index. On SQLite such an entry stays `JD0004`, now raised where
  the table is planned and naming the index, the members it reads and the
  repair; a model that declares none plans, opens and answers as before.
- The PostgreSQL catalog read of an index's keys now also reads whether each
  key's collation is deterministic, and an open refuses (`JD0002`) an
  expression key a model plans that the database holds under a
  nondeterministic one. No table, index or stored value the previous release
  created changes, and its stores open, plan and introspect as before.

**Downgrade.** The previous release refuses a model that declares such an
index `JD0004` at its `expression` before it reads a table. Remove the entry
from the model and drop the index (`DROP INDEX "User_by_lower_email"`): the
previous release then opens the table, which holds nothing else this release
created, and answers alike; an open of the model without the entry and with
the index still present is `JD0002` (`the database has User_by_lower_email,
which the model does not declare`).

## 54. An integer past 2^53 reads alike on both engines and every SQLite host

- On SQLite an `integer` column holding an integer past ±(2^53 − 1) that a
  double holds exactly — 2^53 + 2, 2^60, every such integer the store itself
  writes — now reads back as that number on every read (`get`, `load`, a
  native projection, an included child), as on PostgreSQL; it was refused
  `JD2003` although the store's own create accepted it. One a double does not
  hold (`9007199254740993`, which only a writer beside the store leaves) is
  refused `JD2003` as before. Every SQLite host reads through one decoder:
  node:sqlite, the Node worker, the worker pool and the child process as
  above; bun:sqlite, which read such an integer as the nearest double without
  a word (`9007199254740993` as `9007199254740992`), now refuses it `JD2003`
  too; sqlite-wasm, whose rows carried a `bigint` that failed the read with an
  uncoded `TypeError` (`Do not know how to serialize a BigInt`), reads as
  node:sqlite does. Code that read such a value on Bun repairs the stored
  value.
- A graph load's included child (`load({ include })`) read an `integer`
  column's integer past 2^53 as the nearest double on both engines, where the
  row read whole refuses it; it is now refused `JD2003` alike (on PostgreSQL
  by the rule a row read whole follows there, `9007199254740993.0` included).
- On SQLite a changeset's integer a double does not hold — a trigger beside
  the store can write one — failed the write's capture `JD2003` instead of
  recording the nearest double; the write is not committed.
- On SQLite a comparison of a document member with an external number past
  2^53 now keeps the rows the query engine keeps whatever digits the document
  spells the number by: a store profile predicate's external compared the
  digits a JavaScript writer spells (`1152921504606847000` for 2^60) exactly,
  so a document another writer stored as `1152921504606846976` was kept or
  dropped otherwise than the engine. Such a comparison binds the two edges of
  the integers that round to the external's double, in one statement for
  every value, and still seeks the member's index (as a range where an
  equality seeked before). A query's own such external, which ran in the
  engine over the whole collection (`explain()` reported `set`), now runs in
  that statement (`native`).
- On PostgreSQL the same comparison now keeps the engine's rows too: a
  member is a `numeric` holding the decimal its writer spelled, and the
  external was compared with it exactly, so over a document another writer
  stored (`1152921504606846976`, or a decimal such as
  `1152921504606846911.5`) `$eq ['$it.u', '$x']` with x = 2^60 kept only the
  store's own document, and `$ne`, `$lt`, `$le`, `$gt`, `$ge` differed alike.
  Such a comparison binds the edges of the decimals that round to the
  external's double, each with the side its tie falls on, in one statement
  for every value; a safe integer or a fraction compares exactly as before.
- No table, index or stored value changes: the decoder and the included
  child's projection are read-side, and a store the previous release created
  opens, plans and answers as before.

**Downgrade.** The previous release opens every store this one does. On it,
SQLite reads of an integer past 2^53 are refused `JD2003` again, Bun reads one
a double does not hold as the nearest double, an included child reads one as
the nearest double, a query's own external past 2^53 runs in the engine, and
PostgreSQL compares such an external with a member's digits exactly.

## 55. A read on Bun sees a commit made beside the store

- On Bun (`bunDriver()`), after an `explain()`, or a read under a profile
  that refuses a full scan (whose plan is checked first, a live query's
  included), the store's later reads
  kept reading the snapshot taken then: a row another connection committed
  afterwards was not seen until the store was reopened, and in a rollback
  journal (`journalMode: 'delete'`) that connection's write was refused
  `SQLITE_BUSY` instead. The statement such a read prepares for one use is now
  finalized when the read ends, and every later read sees every commit. No
  stored value or statement changes; Node and the other SQLite hosts answered
  this way already.

## 56. Two spellings of one double, an infinity, and an expression index as the server spells it

- An `$orderby` over a number member now ties two spellings of one double, as
  the engine does, and the next term decides between them: a document another
  writer stored as `1152921504606846976` and the store's `1152921504606847000`
  (both 2^60), or `0.1` and its exact decimal, came out in the order of their
  digits on PostgreSQL, and on SQLite for an `integer` member and an unindexed
  `number` member, so `$orderby: ['$it.u', '$it.id']` and a window over it
  answered other rows than the engine. The order key reads the double (on
  SQLite `CAST(… AS REAL)`, on PostgreSQL `double precision`). On SQLite a
  read of every row an ordering over an indexed `integer` member selects is
  therefore sorted rather than read in index order; a window with a limit
  (`$subsequence`, a range's first rows, an as-of row) keeps its index order,
  as before, while no row the ordering selects holds an integer past
  ±(2^53 − 1): the statement checks that before its first row, and when one
  is there it is read again ordered by the double, a second statement that
  sorts the rows it reads. An empty window is one statement (a later release:
  before it, an empty window was read again too; measured on 20,000 rows, a
  five-row window that holds no row went from 13-16 ms to 9 ms, and a window
  over rows from about 0.017 ms to about 0.026 ms, the cost of the join that marks
  whether the check fired). A member whose schema bounds
  it within ±(2^53 − 1) on both sides (`minimum: 0, maximum:
  8640000000000000` for an epoch in milliseconds) holds none and is read bare
  in every read. An entity's
  document member and, on PostgreSQL, its `number` column order the same way,
  in a query's `$orderby`, a load's `orderBy` and keyset continuation, and an
  include's `orderBy`: a `page()` over such a column resumed past a run of
  equal doubles by their digits before, and answered a row twice.
- On PostgreSQL a `$groupby` key, a `$distinct` item and a count of distinct
  values of a number member now group two spellings of one double together, as
  on SQLite and in the engine (two groups of one before, one group of two now).
  A number past the double range reads as the engine's infinity, and one below
  half the least double as zero, rather than as its digits.
- On PostgreSQL a store profile predicate comparing a number member or an
  entity's number column with an infinite external (`$lt: ['$it.n', '$x']`,
  x = `Infinity`, a natural "no upper bound") kept no row, its external bound
  as JSON `null`; it now keeps the engine's rows. An entity's `number` or
  `integer` column compared with an external past 2^53 now keeps the engine's
  rows whatever digits another writer stored, in a query's own `$where` and in
  a profile predicate alike, as a document member does since §54.
- A store profile predicate whose external list holds an infinity (`$eq:
  ['$it.n', '$xs[*]']`, xs = `[Infinity, 5]`) is now refused `JD0011` on every
  engine and surface: the list crosses as JSON, which binds the item as
  `null`, so a document another writer stored past the double range was
  dropped where the engine keeps it. Bind finite numbers in the list; a
  query's own such list runs in the engine as before. A `JD0011` refusal now
  names the member as the document names it (`'n'`), not the column an index
  reads it from (`'gx_n'`).
- On PostgreSQL an expression index (an entity's, or a collection's column)
  whose declaration's `sql` names the function with its schema
  (`pg_catalog.lower`, or the store's own schema) was created and then refused
  at every later open (`JD0002 … keys lower((email COLLATE "default")), and the
  model declares pg_catalog.lower(…)`); it now verifies as the server spells
  it, and a schema the store's search path does not hold is still compared by
  name. Such a name, an upper-case one (`LOWER`), and a number literal the
  server keeps cast — a negative one (`'-1'::integer`), one past the 4-byte
  integers, one passed to a function that takes `numeric` (`(5)::numeric`) —
  verified at open but introspected as an `unmapped-index`, and the derived
  model did not reopen; each now introspects back into the model.
- On PostgreSQL an entity expression index whose declared function the server
  has not for the arguments passed (`left(text, bigint)`, a literal past the
  4-byte integers) is now refused `JD0004` at the index's `expression`, naming
  the server's message, where it was `JD0002 the store could not be opened`.
- No table, index or stored value changes: every statement above is a read or
  a comparison, and the index SQL a store creates is unchanged.

**Downgrade.** The previous release opens every store this one does. On it,
the orderings, groups and comparisons above answer as before, an expression
index declared with a qualified `sql` name is refused at the second open, one
over an upper-case name or a cast literal introspects as `unmapped-index`, and a
profile list holding an infinity binds the item as `null`.

## 57. A literal and a list compare, on PostgreSQL, with any digits another writer spelled

- On PostgreSQL a query's own `$where` literal (`$eq: ['$it.u',
  1152921504606846976]`), a literal list (`$eq: ['$it.u', { $seq: [2 ** 60, 5]
  }]`), an external list (`$eq: ['$it.u', '$xs[*]']`) and a store profile
  predicate's literal compared a number member's `numeric` exactly, so a
  document another writer stored as `1152921504606846976` was dropped where the
  engine, which reads 2^60, keeps it. So was any number spelled past a double's
  precision: literal or external 5 against a stored `5.00000000000000000001`,
  0 against `1e-400` or `-0`, 0.1 against `0.1000000000000000000001`. Each now
  compares with the interval of decimals that round to its double, as an
  external past 2^53 does since §54, for every double; an entity's `number` or
  `integer` column (but a key, or a column referencing one, which may be a
  `bigint`) and its document members likewise, in a query, a load and a
  profile predicate. SQLite answers as before.
- The statements change, not their reach: an indexed member's literal
  comparison is a range over its column (an equality two bounds), which still
  seeks; a list over an indexed member or an entity column finds the values in
  the list's intervals through the column's index, then the column among them,
  which still seeks; a list over any other member reads it as the double the
  engine holds (`double precision`, guarded past the double range) and hashes
  it against the list's doubles, where it compared the `numeric` with the list
  before — a dearer read per row ([POSTGRESQL](POSTGRESQL.md)).
- No table, index or stored value changes: every statement above is a read or
  a comparison.

**Downgrade.** The previous release opens every store this one does; on it the
comparisons above answer by the digits written, as before.

## 58. Two members compared with each other compare the doubles the engine holds

- A comparison of two members (`$eq: ['$it.n', '$it.w']`, every operator)
  compared the values as stored, so a document another writer stored as
  `{"u": 1152921504606846976, "v": 1152921504606847000}` was dropped by `$eq`
  and kept by `$lt` on both engines, where the engine, which reads 2^60 twice,
  keeps it for `$eq` alone; on PostgreSQL `5.00000000000000000001` against `5`,
  and `0` against `1e-400`, likewise. Each side is now read as the double
  ([ARCHITECTURE](../ARCHITECTURE.md), "A path against a path is decided by the
  family of the two values"): two members of a document, an entity's two
  columns or a column and a document member, a join's equality or refinement
  and a hop's correlation over two number columns. A side that holds its
  double already is read as before, and so are two key columns (a key and a
  reference to one), which still pair through the key's index.
- `explain().joins` names such an edge `doubles: true`.
- On PostgreSQL a number column's double is read through a cheaper guard (one
  comparison with half the least double, where it multiplied by 2^1075), the
  same double for every value; an ordering and a group key read it too.
- No table, index or stored value changes: every statement above is a read or
  a comparison.

**Downgrade.** The previous release opens every store this one does; on it the
comparisons above answer by the digits written, as before.

## 59. An entity's `integer` column orders by the double on PostgreSQL

- An entity's `integer` column (a `numeric` the store made) now orders as the
  double the engine reads, as its `number` column does since §56: a row another
  writer set to `1152921504606846976` beside the store's `1152921504606847000`
  (both 2^60), or `5.00000000000000000001` beside `5`, came out in the order of
  their digits in a query's `$orderby` and its windows, a hop's order key, a
  load's `orderBy` and an include's `orderBy`, where the engine ties them and
  keeps the rows' order; a `page()` over such a column resumed by the digits
  and skipped or repeated rows inside a run of equal doubles. A schema bound
  does not exempt the column (its `numeric` holds a conforming fraction). A
  column holding a key — an `integer` key, a database-allocated one, a
  reference to one, a join table's sides — is read bare, as before, and keeps
  its index order. SQLite and a codec's column (`double precision`, an integer
  type) answer as before.
- The double read is the `CASE` a `number` column's order already pays, so
  such an ordering, and a page's continuation, costs more than the bare
  `numeric` did. The index on such a column never served the order (an
  ascending order puts empty values first and a descending one last, which a
  scan of its index does not) and still serves a `$where` over the column.
- No table, index or stored value changes: every statement above is a read.

**Downgrade.** The previous release opens every store this one does; on it
those orderings answer by the digits written, as before.

## 60. A key joined from a number column seeks again, and four answers that match the engine

- On PostgreSQL §58 read a join's or a hop's equality between an entity's
  number column and a key column (`$eq: ['$o.score', '$p.id']`, a `numeric`
  key) as both doubles, which the planner cannot estimate: it hashed the key's
  whole table where it had seeked the key's index. The key is now compared
  exactly, as two keys are, with the shortest decimal of the other column's
  double — an equality on the key, which its index serves — beside a range of
  the column around the key, which the column's own index serves; the answers
  are the ones §58 gave. `explain().joins` names the side that holds the key
  (`key: 'right'`) beside `doubles: true`.
- On PostgreSQL a group key or `$distinct` leaf over a member of numbers and
  strings (`type: ['number', 'string']`) keyed a number by its digits, so `5`,
  `5.00000000000000000001` and `4.99999999999999999999` were three groups, and
  the store's 2^60 and another writer's `1152921504606846976` two, where the
  engine has one; it now keys the double, as a member of numbers alone does
  since §56, and `0` and `-0` are one key too.
- A query's own literal infinity, which only a JavaScript host can write
  (`$lt: ['$it.n', Infinity]`), compared on PostgreSQL by the digits of a
  member another writer spelled past the double range (`1e400`), and an
  infinity in a literal list (`{ $seq: [Infinity, 5] }`) matched nothing on
  both engines, where the engine reads that member as the infinity. Each now
  compares as the same value in an external does.
- A page's continuation spells an infinite order value or key as `{
  "$numberDouble": "Infinity" }` ([MODEL-FORMAT](MODEL-FORMAT.md), "The
  continuation"), where it carried the number, which a JSON round trip turned
  into `null`: such a walk resumed from the empty values' place, skipping rows
  or never ending. A continuation kept that way before the upgrade still
  resumes wrong; restart its walk.
- On PostgreSQL a row whose `numeric` column another writer set to `NaN` is
  refused `JD2003` naming the column wherever it is read — by the engine and by
  every statement that returns the column — where it was read as `NaN`, which
  no JSON number is ([POSTGRESQL](POSTGRESQL.md)).
- No table, index or stored value changes: every statement above is a read.

**Downgrade.** The previous release opens every store this one does; on it the
answers above are the ones it gave, and a continuation holding `$numberDouble`
is refused by the database's driver (it never resumes at a wrong row).

## 61. A number column refuses a NaN on PostgreSQL

On PostgreSQL every `numeric` column of an entity or a join table the store
creates — a mapped `number` or `integer` member, an epoch, a key and a column
referencing one — now carries `CHECK (col <> 'NaN')`, unless an enum's CHECK
lists its values ([POSTGRESQL](POSTGRESQL.md), [MODEL-FORMAT §9.3](MODEL-FORMAT.md#93-the-hybrid-mapping)).
Another writer's `UPDATE … SET n = 'NaN'` fails `23514`, where it was stored
and then read by a statement that compared or ordered the column without
returning it as PostgreSQL's `NaN`, above every number and equal to itself:
`$gt: ['$it.a', 5]` returning ids kept the row, `$lt` dropped it, where the
engine refuses the row (`JD2003`). A column a migration adds is created with
the CHECK. SQLite's tables are unchanged: its `REAL` stores no NaN (a NaN the
server computes is stored as NULL, a text is refused by the `STRICT` table), and
a collection's generated column reads its document, whose JSON holds none.

- A table an earlier release created holds no such CHECK. It opens, reads,
  introspects and plans exactly as before, and its answers are the previous
  release's: a stored `NaN` is refused `JD2003` where a statement returns its
  column, and read as PostgreSQL's `NaN` where one only compares or orders it.
  `planColumnUpgrade` adds the CHECK to each such column
  ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-definitions-a-table-holds));
  where a row holds a `NaN`, the plan refuses `JD0023` before any step, naming
  the table, the columns and the rows by their key. Write a number or NULL in
  its place and plan again. A migration that rebuilds such a table first fails
  `JD0023` naming the CHECK its copy breaks, with nothing changed.
- `introspect()` reads the CHECK as the store's own: no `unmapped-constraint`
  row, nothing in the derived schema.
- A table the store maps but did not create (a physical mapping) is not the
  store's to alter: it keeps the previous release's answers.

**Downgrade.** The previous release opens, reads, queries and plans a table this
one creates as it does its own (it compares no CHECK of an entity table on
PostgreSQL), and its `introspect()` reports each number column's CHECK as
`unmapped-constraint` beside the same derived model. A migration document this
release plans carries the CHECK in the column it adds, and keeps creating it
when the previous release applies it.

## 62. A database rule on a store-owned layout probes another table, and a PostgreSQL open reads its programs once

A database rule on a layout the store owns now lowers `$exists-row`
([MODEL-FORMAT §13.2](MODEL-FORMAT.md#132-existence-probes)), which was
refused `JD0005` at `assert`: its trigger reads the probed row by the target's
key or a unique index the target's open verifies, as a rule on a physical
layout does, so the database refuses another writer's row the rule's probe
finds wanting as it refuses the store's. Its match values read the columns of
the rule's own members. A boolean member (kept as 1 or 0) and a member whose
codec is not the target column's (an `integer` into a `number` column is
exact) refuse at planning, as the epoch, document and relation members such a
rule could not read before still do.

- Two probes plan where they were refused, on a physical layout as on one the
  store owns: a database rule's value read from a column whose SQL NULL is a
  missing member, for a member the probe is keyed by — `=` never meets SQL
  NULL, so a missing value matches no row, as the engine answers — and a
  target member whose column reads SQL NULL as a missing member, not keyed,
  matched with a value that is never missing (a literal other than `null`, or
  in a database rule a member whose column holds no SQL NULL). Every model the
  previous release accepted plans the same programs as before.
- On PostgreSQL an open reads the trigger programs and rewrite rules of the
  tables it verifies in one catalog read of the namespace for its collections
  and one for its entities, where it read each table's on its own. A table that
  read did not see (a rival committed it since) and a table whose programs
  there depart from the model are each read again on their own before the open
  refuses, so a rival's migration committed meanwhile is judged as it stands;
  a table is judged as the catalog held it at the read that answered for it.

**Downgrade.** A store whose model both releases accept opens, reads, queries,
introspects and plans in the previous release as in this one, and a migration
either plans applies alike. The previous release refuses a store-owned table
with a database rule that probes: the model at planning (`JD0005`, "reads no
other row"), and a model without that rule at open (`JD0002`, the rule's
trigger undeclared). Drop such a rule through a planned migration
(`planModelMigration`) before the previous release opens the store.

## 63. An external the call's externals pick through a condition, a computed key or a nested phrase

- An external a comparison reads through an operand the call's externals alone pick — the
  branch an `$if` condition takes (`{ $gt: ['$e.at', { $if: ['$useSince', '$since', '$from'] }] }`),
  the first operand of `$coalesce` or `$default` that is not empty, the target of `$subsequence`
  or `$get` at bounds or a key the externals compute, the member pairs of `$entries`, a member a
  path names in a constructor, a nested phrase's return, or a variable a `{ $let, $return }`
  phrase binds — that holds a `Date` or another object read as `{}`, or a `bigint`, was compared
  as the engine reads it and matched no row; it is now refused `JD0041` before any statement
  runs, as a direct operand is. Pass the JSON value it stands for, a `Date` as its
  `toISOString()`. One the externals pick past (the branch a condition does not take), and one
  whose pick a row, the collection or an iteration variable decides, answers as before
  ([MODEL-FORMAT §10.1](MODEL-FORMAT.md#101-entity-query-documents)).
- A reference compared with itself under the condition that picks it
  (`$eq: ['$a', { $if: ['$f', '$a', '$b'] }]` with `f` true) was refused `JD0041`, and now
  answers, as a reference compared with itself does.

## 64. An open verifies existing tables without the write lock, and reads the catalog once

- A SQLite store whose tables all exist was verified inside `BEGIN IMMEDIATE`,
  so the open held the writer for the whole verification though it wrote
  nothing: another connection's write waited for it, and a second process
  opening the same file was refused `JD0002` (busy) once its `busyTimeout`
  ran out. The open now verifies under a read transaction and takes the
  writer only to create a table, or to judge again, before refusing it, a
  table that departs from the model. Such an open no longer takes the writer,
  and under WAL, the store's default journal mode, it no longer waits for
  another connection's or refuses busy; in rollback-journal mode its read
  still waits while a writer commits. A store opened with `jobs: true` or `capture`
  still takes the writer briefly for its job tables or change log
  ([MODEL-FORMAT §4](MODEL-FORMAT.md#4-the-driver-contract-and-the-synchronous-fast-path)).
- An open read the whole database's catalog once for each physical entity it
  maps, so its statements grew with entities × tables, on SQLite and on
  PostgreSQL; it now reads the namespace's catalog once and each mapped
  table's own catalog rows once. Every refusal is the one it was, with the
  same code and message.

**Downgrade.** Nothing a store writes changed: the previous release opens,
reads, queries and plans every store this one opens, as before.

## 65. `sql.binary` keeps every operand, and text matches a literal substring on both engines

- `sql.binary(op, left, right, …)` built its node from the first two operands
  and left out the rest, so `sql.binary('AND', a, b, c)` compiled to `a AND b`:
  the third predicate was lost, and nothing reported it. `AND` and `OR` now
  keep every operand, nested from the left (`((a AND b) AND c)`, as SQL reads
  `a AND b AND c`). Every other operator refuses a third operand, an explicit
  `undefined` included, with `JD0038` when the expression is built. A builder
  passed straight to `map` or `reduce` with its operator bound
  (`values.map(sql.binary.bind(null, '=', column))`) received the callback's
  index and array as extra operands, which it used to drop: pass it a
  function that gives it two. A call with two operands builds the same node,
  and plans the same SQL, as before
  ([SQLITE-RELATIONAL](SQLITE-RELATIONAL.md#choose-the-expression-semantics)).
- A database an earlier release created under a model whose index condition
  passed `sql.binary` a third operand holds the index without that operand.
  It is `JD0002` at open, and the message prints both statements: drop the
  index and create it as the model declares it.
- `sql.like(value, pattern, { escape, negate })` writes `LIKE … ESCAPE`, and
  `sql.contains(value, text, { caseInsensitive })` matches a literal substring
  with one answer on both engines. The function sets gain `instr` (SQLite)
  and `strpos` (PostgreSQL).

**Downgrade.** Every statement an expression with two operands plans is
unchanged, so the previous release opens, reads, queries, introspects and
plans every store this one opens, unless the store's model declares a schema
expression with `sql.contains`, with `sql.like` and an escape, or with `AND`
or `OR` over more than two operands. The previous release has no
`sql.contains` or `sql.like` and refuses the nodes they build (`JD0038`).
It builds `AND` and `OR` from the first two operands, so an index this
release created under such a condition is `JD0002` at open.

## 66. A worker settles through a contended gate instead of failing the attempt

- Under `transactions: 'strict'`, a handler that returned while another
  caller held the store's connection was reported `failed`: the gate refused
  the completion write `JD0012`, it refused the failure write behind it too,
  so the row stayed leased, and the lease's expiry ran the finished work
  again. The worker now tries the write again inside the lease until the
  gate admits it, and records the attempt `completed` once; a handler that
  threw is reported `failed` once its failure is written. Under the default
  `'wait'` the same holds for a settlement that waited out `queueTimeout`
  behind a transaction: it is queued again instead of failing the attempt
  ([JOBS-FORMAT §6](JOBS-FORMAT.md#6-workers-and-concurrency)).
- A `stop()` while such a write waits reports no outcome for the attempt,
  where it used to report `failed`; its leased row recovers by lease
  expiry, as before.
- A completion queued behind its attempt's own lease renewal was refused
  `JD2066` and reported `lost`, and the job ran again once the renewed
  lease expired. It now settles under the renewed lease.

**Downgrade.** Nothing a store writes changed: the previous release opens,
reads, queries and plans every store this one opens, as before.

## 67. A database rule probes another table by any index its open verifies

An `$exists-row` whose `match` covered neither the target's key nor every
column of a unique index was refused `JD0005` ("must match its key member …,
or every column of a unique index its open verifies"). It now plans when the
match covers every column of any index the target's open verifies — a
`physical.indexes` entry declared without `unique`, an indexed member, the
column a foreign key puts on a layout the store owns where a property declares
it, or an entity index — over plain column terms and without a condition
([MODEL-FORMAT §13.2](MODEL-FORMAT.md#132-existence-probes)). The trigger,
and the store's own probe, read the target through that index, so a rule
such as "this customer has a document" refuses a raw write as it refuses
the store's, on both engines.

- A match the key or a unique index covers is keyed as before, and every
  model the previous release accepted plans the same programs, byte for
  byte.
- A partial index and an index with an expression term stay `JD0005`,
  naming the index; a match that no index covers stays `JD0005` and now
  names the members an index must cover.
- A probe locks no row: on PostgreSQL another transaction may delete the row
  a probe found, by the key as by an index, and commit while the probing
  write is open, and both commit
  ([MODEL-FORMAT §13.2](MODEL-FORMAT.md#132-existence-probes)); a store
  rule's probe locks the row it finds since
  [§68](#68-a-store-rules-probe-on-postgresql-locks-the-row-it-finds).

**Downgrade.** A store whose model both releases accept opens, reads,
queries, introspects and plans in the previous release as in this one. The
previous release refuses a model whose probe only an index that is not
unique keys (`JD0005`, at planning and at open), and a layout the store owns
whose table holds such a rule's program under a model without the rule
(`JD0002`, the table's program departs from the model). Drop such a rule
through a planned migration (`planModelMigration`) before the previous
release opens the store.

## 68. A store rule's probe on PostgreSQL locks the row it finds

A store rule's `$exists-row` read the target on PostgreSQL without a row
lock, so another transaction could delete the row a probe found, or change
it so that it no longer matched, and commit while the probing write was
open, whether it ran before the probe or after it: both committed, and the
probing row stood without the row its rule required. The probe now locks the
row it finds until the write's transaction ends
([MODEL-FORMAT §13.2](MODEL-FORMAT.md#132-existence-probes)): `FOR KEY SHARE`
when every member it matches is a key column — the target's key, or a column
of a unique index over plain column terms without a condition — and
`FOR SHARE` otherwise. Such a delete or change now waits for the probing
write; one that came first makes the probe wait for it, and once it commits
the probing write is refused by the rule.

- A delete of a row a probe found, and an update that changes a key column
  of it, wait until the probing transaction ends; under `FOR SHARE` so does
  every update of it, so a row many probing writes find takes its updates
  only between their transactions
  ([MODEL-FORMAT §13.3](MODEL-FORMAT.md#133-store-enforcement)).
- Two transactions that each probe a row and then update it can deadlock —
  under `FOR SHARE`, or under either lock when the update is a ruled one,
  which reads the row `FOR UPDATE` — where both went through before: one
  fails with `JD2005` (`busy`, retryable) and the other commits.
- The lock needs the `UPDATE` privilege on at least one column of the
  probed table: a role that may only read it, whose probing writes went
  through before, now fails them with `JD2083` (`readonly`); a grant of
  `UPDATE` on one column of the table admits them again.
- SQLite, whose writer lock admits no such interleaving, and every database
  rule are unchanged: a database rule's probe still locks no row (until §69),
  and every installed program keeps its text, so every store opens as before.

## 69. A database rule's probe on PostgreSQL locks the row it finds, and earlier programs are reported

The PostgreSQL programs of a database rule now lock the row a probe finds, as
a store rule's probe does since §68
([MODEL-FORMAT §13.2](MODEL-FORMAT.md#132-existence-probes)), where the probe
stands in a strictly positive position — reached through `$and`, `$or` and an
even number of `$not`s alone: `FOR KEY SHARE` when every member it matches is a
key column, `FOR SHARE` otherwise. A probe under an odd number of `$not`s reads
without a lock, a store rule's too: a row it finds refuses the write, and no
lock holds an absence.

- A store this release creates installs the locking programs. A store an
  earlier release created opens as before, with no DDL: its programs keep
  their text and judge writes as that release's did, so their probes lock no
  row, and the store names each in `store.earlierPrograms`; `jaren-db check`
  and `status` add a `programs:` line (no exit code changes). A program whose
  text no release planned is refused (`JD0002`) as before.
- `planProgramUpgrade(connection, model)` plans the reviewed link that
  replaces them ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-programs-a-table-holds)):
  one `CREATE OR REPLACE FUNCTION` per probing function, which takes no table
  lock; apply it as the next link with `{ model }`, or on its target for a
  physical layout. Deploy this release everywhere first, then grant what the
  new programs need, then apply the link.
- After the link, and in a store this release creates: a writer role needs
  the `UPDATE` privilege on at least one column of each table a locking probe
  reads — without it PostgreSQL refuses the write (`42501`, a store write
  `JD2083`); a delete or a change of a found row waits for the probing
  transaction, and two transactions can deadlock (`JD2005`, retryable), as
  §68 says of store rules. Under row-level security a locking read passes the
  table's UPDATE policy as well as its SELECT policy, so a writer references
  only rows it may also lock: a row outside a narrower UPDATE policy is
  missed and the write is refused in the rule's name (`JD2096`).
- A store rule's negated probe, and one whose answer its assertion compares,
  reads unlocked again: a role that may only read the probed table no longer
  fails such a write with `JD2083`, the probe no longer waits for a writer
  holding the row it finds (it reads the row as last committed), and under
  row-level security it sees every row the SELECT policy shows, so a write
  that such a row forbids is refused again where the lock let it through.
- A migration on PostgreSQL whose last link names a rule program of a table
  the store owns now reads back that table's programs before it commits and
  refuses the link (`JD0023`) where one holds a text no release planned, as
  SQLite's shape comparison does.
- SQLite is unchanged: no program and no probe there takes a lock, and its
  stores open as before.

**Downgrade.** A release before this one refuses a store whose PostgreSQL
probing programs this release created or replaced (`JD0002`, `function.source`).
Apply the link back first — `planProgramUpgrade(connection, model, { spelling: 0 })`,
a forward link that installs the programs those releases planned — and such a
release opens the store again. A store whose database rules probe only under
an odd number of `$not`s, or not at all, and every SQLite store, is unaffected:
their programs read as before.

## 70. A unique index over a member PostgreSQL holds as `jsonb` stores two nulls

- On PostgreSQL a member the schema does not type, types `object` or `array`
  alone, or whose union lists a container first
  (`q: { type: ['object', 'string', 'null'] }`), has a `jsonb`
  generated column, which held a JSON `null` as a value: a unique index over it
  refused a second document with `q: null` (`JD2005`), where SQLite, whose
  column holds it as SQL `NULL`, stores both, as two documents without `q`
  are. The column now reads a JSON `null` as SQL `NULL`
  (`CASE WHEN jsonb_typeof("doc" #> '{"q"}') <> 'null' THEN "doc" #> '{"q"}' END`),
  so both engines store two nulls under every shape of the index (single,
  composite, conditional, under a guarded path), and refuse every non-null
  duplicate as before. Every query over the member answers as before and seeks
  the indexes it sought: a `null`, a presence or a type test reads the
  document, as it did.
- A table an earlier release created keeps its column: it opens, reads, writes
  and plans exactly as before, and a unique index over the column still refuses
  a second `null` (`JD2005`), until the link `planColumnUpgrade(connection,
  model)` plans from the catalog creates the column again (MIGRATION-FORMAT §3):
  it drops the indexes over the column, the column, and creates them again as a
  fresh store does; `report.upgraded` names the column (`c.gx_q`), beside a
  unique index or not. The link stores no document and refuses none: an index
  that keys fewer values holds every row it held. Adding the column computes
  it for every stored row under the table's lock, as every column a link adds.
  A table that holds the column under the other spelling of a guard opens as
  before too, and the same link creates it again. A plan between two models plans no change for the column.
  After the link the table's column comes last, so the model `introspect()`
  reads back lists that member last.
- A physically mapped table is the host's: this release does not alter it, and
  `planColumnUpgrade` plans nothing for it.
- SQLite is unchanged.

**Downgrade.** The previous release refuses a collection table this release
creates or upgrades with such a column (`JD0002`, `column 'gx_q' computes …`);
every other table opens as it did. To open such a table with the previous
release, create the column as it did, in one transaction — drop the indexes
over it and the column, add it again as the read inside its `CASE`
(`("doc" #> '{"q"}')`, the guarded read for a guarded path) and create the
indexes — whether this release created the table or upgraded it. The server
refuses the unique index (`could not create unique index`) where the table holds
two documents whose member is `null`: change or remove all but one of them
first.

## 71. `introspect()` names a PostgreSQL number column no CHECK guards against a NaN

- On PostgreSQL a column of an entity or a join table whose type holds a `NaN`
  (`numeric`, `double precision`, `real`) and that no validated CHECK guards
  — `col <> 'NaN'` or an enum of finite numbers — is now an `unguarded-number`
  row of `introspect()`'s report, `<table>.<column>`, whose `sql` is the
  statement that adds the CHECK, the table named in the driver's schema: a
  column of a table an earlier release created (the link `planColumnUpgrade`
  plans, [§61](#61-a-number-column-refuses-a-nan-on-postgresql)) and a physical
  mapping's column alike ([POSTGRESQL](POSTGRESQL.md),
  [MODEL-FORMAT §12](MODEL-FORMAT.md#12-existing-column-layouts)). A caller
  that branches on report rows meets it; `strict: true` refused every such
  table already (`document-members`, `ambiguous-relation`). The derived model
  and the inventory are unchanged, and so is every statement a store runs.
- A physical mapping's open reads the same guards and refuses no column:
  its answers are the previous release's.
- SQLite is unchanged: its `REAL` stores no NaN.

**Downgrade.** The previous release reports no such row and opens, reads and
plans every table as this one does.

## 72. Recurring job schedules

- `store.jobs.schedule()`, `unschedule()`, `schedules()` and `tick()` fire a
  recurrence from `@jarenjs/core/calendar` as ordinary jobs
  `${scheduleId}@${recurrenceId}` through the idempotent enqueue
  ([JOBS-FORMAT §11](JOBS-FORMAT.md#11-recurring-schedules)). They need
  `jobs: { schedules: jobSchedules() }` from the new `@jarenjs/db/schedules`
  subpath (`JD0016` otherwise), so a store that never schedules carries no
  calendar; every other queue call answers as before.
- The first `schedule()` creates `_jaren_job_schedules` and its index
  `_jaren_job_schedules_due` (on PostgreSQL under the jobs advisory lock); an
  open creates nothing new, so a queue that never schedules keeps exactly the
  tables it had, and `adopt: true` on a queue the previous release created
  verifies what it verified before. `introspect()` treats the table as the
  engine's, as it treats `_jaren_jobs`.
- A model that names a collection, an entity or a join table
  `_jaren_job_schedules` is now `JD0004` ("the name of the engine's own
  table"), as every engine table's name is.

**Downgrade.** The previous release opens, reads, queries, introspects, plans
and migrates every store this one opens exactly as before, and runs its queue,
as long as the store never wrote a schedule: such a store has no new table. A
store that did has `_jaren_job_schedules`, which the previous release does not
know as the engine's. Its rows, jobs and queue answer as before, but:
- its `introspect()` derives the table as an entity, a plan from that derived
  model to the store's own model drops it (`DROP TABLE "_jaren_job_schedules"`,
  marked destructive), and opening the derived model refuses `JD0002`, on both
  engines;
- on SQLite its `migrate()` refuses `JD0023` (`unexpected
  index:_jaren_job_schedules_due`) and changes nothing, and `plan --store`
  refuses the store as not the from-model; on PostgreSQL both run as before.

Before going back, unschedule what you need to keep elsewhere and drop the
table and its index; the jobs schedules fired stay ordinary jobs.

## 73. A PostgreSQL key column holds only its double's digits

- On PostgreSQL every `numeric` column of an entity or a join table the store
  creates that holds a key — a key the caller writes (an `integer` key without
  `default: 'auto'`, a `number` key), a column referencing one, a join table's
  side — carries a second CHECK beside its `NaN` CHECK: below 2^53 only the
  digits whose exact comparison is the double's
  ([POSTGRESQL](POSTGRESQL.md)). Another writer's `UPDATE … SET pid =
  6.00000000000000000001` fails `23514`; a statement of the store's own that
  would write such a key is refused `JD2005` (`class: 'constraint'`).
- Under the CHECK every comparison of the key is exact and the engine's: a
  literal, a literal list and an external list compare by equality again (a
  lookup an equality over the key's index), and a join, a hop, an ordering, a
  load's include and a page's continuation answer as the engine. A literal or
  a literal list holding a number at or past 2^53 still compares by its
  double's interval.
- The open reads the key columns' CHECKs from the catalog: one statement more
  per table that has a key column held `numeric`.
- A table an earlier release created has no such CHECK and answers as before;
  `planColumnUpgrade` adds it, refused `JD0023` naming the rows another writer
  spelled otherwise ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md)), and a model
  migration that rebuilds such a table first fails `JD0023` naming the CHECK
  its copy breaks, with nothing changed.
- SQLite is unchanged, and so is a key the database allocates (`bigserial`,
  its references `bigint`).

**Downgrade.** The previous release opens, reads, queries, plans, migrates and
introspects a table this release creates as its own, except that its
`introspect()` reports each such CHECK on an entity's column as
`unmapped-constraint` (its derived model is unchanged); a model migration it
plans that rebuilds the table drops the CHECK, which this release's
`planColumnUpgrade` adds again.

## 74. A hop's existence test refines its correlation by an inequality

- An `$exists`, `$empty` or `$not $exists` of a hop whose `$where` sets an
  equality between the hop and the row beside a comparison `$lt`, `$le`, `$gt`,
  `$ge` or `$ne` of two columns of one comparison family that admit no null
  (`head.revision >= row.revision`) ran in the engine (`explain().mode` `set`,
  `entity.hopShape`) and was refused `JD0010` under `strict`. It is now one
  statement: the comparison rides the hop's `EXISTS` beside the equality,
  strings by code point and numbers as the engine's doubles, and answers the
  engine's rows in its order ([MODEL-FORMAT §10.1](MODEL-FORMAT.md#101-entity-query-documents)).
- A correlation by inequalities alone, over a column that can hold a `null`
  or across families, and one inside a count, a comparison of the hop's member,
  an order key or a projection leaf, runs in the engine as before.
- Each such comparison counts one leaf toward the dialect's predicate term bound.
- No table, column, index or CHECK changes.

## 75. A linq client builds its handles on first read, and a model can be prepared once

- `client.entities` and `client.collections` (from `@jarenjs/linq/db`), and a
  transaction client's, keep their names, their order and their frozen
  record, but each member is now a getter that builds its handle on the first
  read and answers the same object on every later one
  (`Object.getOwnPropertyDescriptor(client.collections, name)` has a `get`, no
  `value`). A transaction client's `sql`, `relational`, `jobs`, `sync` and
  `savepoints` read through to the transaction's store the same way. A
  transaction whose body touches no handle no longer builds one per declared
  name, and a client no longer builds every collection's store handle at open.
- A schema the compiler refuses is still refused at open. The store that open
  had opened is now closed before the refusal reaches the caller; it was left
  open. Each distinct collection schema object is compiled once per open, where
  a schema shared by several collections was compiled once per collection.
- `prepareModel(model, { expressions })` from `@jarenjs/db` is new: `openStore`
  and the linq `open` take the frozen value it answers in place of the model
  document (§ "Many resident stores share one prepared model" in the
  [README](../README.md)). A store opened from it hands `compileSchema` the
  schema objects of the prepared copy, not the caller's: a hook that tells
  schemas apart by identity compares them with `prepared.model`'s.
- No table, column, index or CHECK changes.

## 76. A worker ticks recurring schedules, a schedule bounds its lateness, and a linq chain takes a zone provider

- `jobs.createWorker({ tick })` is new: `true`, or `{ limit }` as `jobs.tick()`
  takes it, fires the due schedules before each claim
  ([JOBS-FORMAT §6](JOBS-FORMAT.md#6-workers-and-concurrency)). A worker
  without it (absent or `false`) runs exactly the statements it ran. With it,
  an idle poll over a store with no schedule table runs the same statements
  too, but for one probe of whether the table exists at its first loop pass and
  every 16th after it: a table another process creates is found within 16
  passes, without a restart (this store's own `schedule()`, `schedules()` or
  `tick()` finding it starts the ticking at once). `tick` without `jobs.schedules` is `JD0016`, a malformed one a
  `TypeError`. `worker.stats()` has two more members, `ticks` and
  `tickErrors`.
- A schedule takes `latenessMs`, a positive whole number of milliseconds: an
  occurrence due longer than that before a tick is skipped under every
  `missed` policy, the latest one too ([JOBS-FORMAT §11](JOBS-FORMAT.md#11-recurring-schedules)).
  Without it a schedule fires as before. Every record `schedule()` and
  `schedules()` answer has a `latenessMs` member, `null` when none was given;
  a comparison of a whole record sees it.
- It is stored as the member `latenessMs` of the `limits` column's JSON
  beside the calendar's limits; `limits` in a record never shows it. No
  table, column, index or CHECK changes: the schedule table's DDL and every
  schedule statement are what they were, on both engines.
- `from()`, `fromAsync()`, `fromDocument()` and `federate()` from
  `@jarenjs/linq` take `zoneProvider`, and `runtime` (its `zoneProvider`
  read, the option winning); a chain over a client's handle (`open()`)
  compiles what it runs in memory — a phase after a `mapAsync`, an aggregate
  over it, a `fromAsync(handle)` naming none of its own — under the store's
  zone provider. Such a chain over a named zone answered `JQ0003` and now
  answers what the store answers; the refusal of an unknown option names the
  eight members (`… limits, zoneProvider, registry, runtime`).

**Downgrade.** The previous release opens, reads, queries, plans, migrates and
introspects every store this one writes as before, and ticks every schedule
written without `latenessMs` as before. A schedule written with it reads, in
the previous release's `schedules()`, as `limits: { latenessMs }`; its `tick()`
fires nothing for it and leaves it `stalled` with `stall: { code: 'JY0014',
message: 'JY0014: latenessMs is not a recurrence limit at
/options/limits/latenessMs' }` — never a late fire. The stall stays after an
upgrade: write the schedule again to resume it (its cursor then starts from
its creation, and `latenessMs` skips what is already too late). The previous
release refuses `latenessMs` in `schedule()` and `tick` in `createWorker()`
(`JD0013`), and `zoneProvider` or `runtime` in `from()` (`JL0005`).

## 77. A collection declares calendar members

- A collection may declare `temporals`: `[{ name, path, kind, policy? }]`, with
  `kind` one of `date`, `floating`, `utc`, `zoned` and `date-range`, and `policy`
  required for `zoned` (MODEL-FORMAT §2). The store refuses a write whose member
  is not its declared kind, writes the member's sort keys beside the document,
  and installs a CHECK named after the declaration on both engines; an index over
  the declared path covers its keys. A model without `temporals` creates the same
  tables, indexes and plans as before.
- The query language gains `$instant` (a utc or zoned value to its epoch
  milliseconds, a zoned one under a named policy and the compilation's zone
  provider) and `$wall` (a floating value to its canonical wall clock).
- Both are installed by the host, so an application that uses neither carries
  no calendar: a store takes `temporals: storeTemporals()` from the subpath
  `@jarenjs/db/temporals` (`prepareModel` and `introspectModel` take it too),
  and a query compiled outside a store `calendar: queryCalendar()` from
  `@jarenjs/json/query/calendar` (a linq source `{ calendar }`). Without it a
  model declaring `temporals` is `JD0017` and a query calling `$instant` or
  `$wall` is `JQ0003`, naming the subpath. A migration plans a model declaring
  `temporals` without it.
- Downgrade: the previous release refuses a model that declares `temporals`
  (`JD0005`), and a plain model over a table this release created with them
  (`JD0002`, the key columns it does not declare). Migrate the declaration away
  first — `planModelMigration(declared, plain)` drops the CHECKs, indexes and key
  columns on both engines — then open with the previous release. Stores the
  previous release created open, read, query and explain unchanged.
- An entity property declares the same kinds as `x-entity: { temporal: { kind,
  policy? } }` (MODEL-FORMAT §9.3): the value stays in the document, and the
  table gains the collection's key columns, CHECK and refusals for it, through
  the same seam (`JD0017` without it); `index`/`unique` on the property index
  its keys. Declaring, dropping or changing one rebuilds the entity's table
  (`JD0021` first, over a stored member that is no value of its kind). An entity
  without one, and its `explainMapping`, plan the same tables as before. A
  physical (adopted) entity declares none (`JD0004`).
- Downgrade: the previous release refuses an entity model that declares one
  (`JD0030`, the unknown `x-entity` member), and a plain model over a table this
  release created with one (`JD0002`, the key columns it does not declare).
  Migrate the declaration away first — `planModelMigration(declared, plain)`
  rebuilds the table without the key columns, CHECK and index, the value kept in
  the document — then open with the previous release, which reads every row.
  Entity tables the previous release created open, read, query and explain
  unchanged, and `introspectModel` → `planModelMigration` plans over them what
  it planned before.
- On a store opened with registered operators (`operators`) or the temporal
  seam, an entity `load({ where })`, `load({ orderBy })`, a graph load's
  include, `page()`, a profile's predicates (an `execute` or `explain` under a
  profile, a point read and a live query under a store profile, on a
  collection or an entity) answer as on a plain store, where they were refused
  `JD0032` or threw `TypeError: unknown query option 'pushableScalar'` (a
  store-level profile threw it at `store.collection(...)`).
- Replay orders the release of a unique calendar member's value before the
  write that takes it, by the text its key columns hold, as for a unique
  column: an envelope handing such a value between entity rows, in any
  spelling, applies and resets where it refused `JD2005`.
- A comparison of a zoned entity member under its declared policy narrows the
  rows the engine decides, as a collection's does (MODEL-FORMAT §9.3):
  entity `explain()` names it in `prefilters` (a new member, `[]` otherwise).
  The answers are the engine's, as before. A zoned comparison with a bound
  that is no integer — a fraction of a millisecond, or past 64 bits — is
  compared as the integers it admits, on a collection too, where PostgreSQL
  refused it `JD2005` (`invalid input syntax for type bigint`).
- The last three change no table, column, index or CHECK: a store either
  release created opens and answers on the other as before.

## 78. Recurring schedules take sub-daily rules

- `jobs.schedule()` accepts a SECONDLY, MINUTELY or HOURLY rule, as the
  calendar now enumerates them, where it refused `JY0020`; the answers are the
  same on SQLite and PostgreSQL. A sub-daily schedule's search looks a few of
  the rule's periods past the tick before the day windows
  ([JOBS-FORMAT §11](JOBS-FORMAT.md#11-recurring-schedules), Sub-daily rules).
- A tick whose backlog is longer than one search reads under the limits reads
  it from the tick backwards and fires exactly what `missed` says, where it
  fired what the policy kept of the prefix the search proved and stalled the
  schedule; the occurrences before the span it reads are not counted as
  skipped, and the record's `counts.uncounted` (absent until then) counts the
  ticks that passed one so. A floating series is bound over the wall clock its
  span's instants can read under the zone's offsets, where it was expanded over
  two civil days either side; the answers are the same, the work less, and a
  floating SECONDLY schedule ticks under the default limits (A backlog of any
  length, Floating series and zones).
- [JOBS-FORMAT §12](JOBS-FORMAT.md#12-long-computations) is new: a long
  assignment solve as a job, in slices resumed from a checkpoint.
- No table, column, index or CHECK changes. Downgrade: the previous release
  reads a sub-daily schedule's row and recomputes it with its own calendar,
  which refuses the rule (`JY0020`): such a schedule is left `stalled` with
  that code and fires nothing. Unschedule sub-daily schedules before opening
  with it.

## 79. A PostgreSQL key CHECK is named, and a pick a row decides refuses a non-JSON external

- The key CHECK of a `numeric` key column (§73) is created as
  `<table>_<column>_jaren_key`. The open reads it by its expression under any
  name, so an earlier release's unnamed CHECK and the server's cast-rewritten
  form are the store's own. Gaining `default: 'auto'` drops it by name, and
  dropping `default: 'auto'` adds the `NaN` CHECK where it is missing and the
  key CHECK again, where it left the key unguarded.
- A key without the CHECK, or at or past 2^53, compares as the engine does in a
  join, a hop's correlation, two references in one row, a literal list and an
  external list: rows that were dropped are answered. A load's `orderBy` and a
  page's continuation still read such a key bare ([POSTGRESQL](POSTGRESQL.md)).
- A CHECK the model does not declare still opens on PostgreSQL and still
  refuses the writes it governs (`JD2005`, `class: 'constraint'`);
  `introspect()` now lists it as `unmapped-constraint` on a collection, an
  entity and a join table.
- PostgreSQL reads four more layout-index condition forms back (a date or uuid
  literal, `TRIM(… FROM …)`, `IS [NOT] TRUE|FALSE`, a quantified comparison
  over a list of literals). An index recreated under another condition of one
  of those forms is refused `JD0002` at open, where it opened as the declared
  one; a form still not read is an `unmapped-index` line
  ([MODEL-FORMAT §12](MODEL-FORMAT.md)).
- A call whose pick a row decides (`$if` on a row condition, `$coalesce`,
  `$get` with a row-computed key, a filter over the input) and can reach a
  `Date`, `Map` or `bigint` external declines pushdown and is refused
  `JD0041` at the first row that reads one, where it answered `{}` or no row;
  a row that never picks it answers as before. A position in a `$seq` maps to
  its operand, so a call that never reads such an external answers where it
  was refused ([MODEL-FORMAT §10.1](MODEL-FORMAT.md)).
- A non-string `through` is refused `JD0005` at `/…/relation/through` where a
  store opens or prepares the model, where it was ignored.

**Downgrade.** The previous release opens, reads, queries and introspects a
table this release creates: it reads the named key CHECK as the store's own
and answers as before, dropped rows included. A model with a non-string
`through` opens under it as before.

## 80. Store-owned programs read back and repair by name, and a collection's first item and one-kind lists seek

- `introspect()` reads a collection's conditional index back with its `where`,
  read as an entity's is, with the indexes beside it; a model read back
  reopens the table it was read from, where it was refused `JD0002`.
- With `introspect({ triggers: sqliteTriggers })` a store-owned table's own
  SQLite rule programs read back as the rules that plan them (all or nothing
  per table); PostgreSQL's stay `unmapped-object` rows.
- A physical layout's SQLite rule trigger is compared formatting aside at open
  and by `planProgramUpgrade`, as a store-owned one's; `plan --store` and
  model-only `migrationStatus` on SQLite read a physical layout by its shape,
  as its open does.
- PostgreSQL acceptance refuses (`JD0023`) a link over a store-owned rule
  program no release planned, which it applied before, and
  `migrationStatus(…, { model, expressions })` names it, where it answered
  `drift: null`.
- `planProgramUpgrade(connection, model, { repair: ['<table>.<program>'] })`
  reinstalls a named drifted or missing program; `report.repaired` is new
  (`report` always carries it). The open's refusal, on SQLite and PostgreSQL,
  names the route.
- `planModelMigration` replaces a changed rule's PostgreSQL function by one
  `CREATE OR REPLACE FUNCTION` where its trigger stays and the table's own
  work is its indexes alone, where it dropped and created both.
- A bare collection root's first item, element or existence is read with a
  `LIMIT` or a one-row probe, where every document was read
  ([NATIVE-PLANS](NATIVE-PLANS.md)). On PostgreSQL an external, and an
  external list of one kind, over a number or string member seeks its index; a
  list holding both kinds still scans. A column that reads a NULL as a present
  `null` is planned natively on PostgreSQL, so a load's `orderBy`, a keyset
  page and a native mutation over it answer where they were refused `JD0032`
  or `JD0038`, and an external compared with it reads its present `null`.
- No table, column, index, CHECK or program text changes. Downgrade: the
  previous release opens every store this one leaves; a link this release
  planned in place (`CREATE OR REPLACE FUNCTION`) or a `repair` link applies
  under the previous release as written.

## 81. An open reads each catalog once, opens beside a live writer, and a re-keyed key pages every row

- An open reads each catalog once for every table it verifies — existence,
  columns, indexes and their columns, foreign keys, CHECKs, generated
  expressions, stored CREATE text — one plain query each (no cursor on
  PostgreSQL), where it read each per table; `readSchema`, `introspect()` and a
  migration's target validation read them the same way, and a migration
  verifies each physical entity against the namespace's lists and its own
  table, where it read the whole database per entity. A table the shared read
  finds departing from its model is read again on its own before the open
  refuses it. Re-opening 64 entities on PostgreSQL measured 1,176 statements
  and 836 ms before, 34 statements and 34 ms after.
- An open with `jobs` or `capture` reads the queue's and the log's tables, the
  claim index, the upgraded columns and the log's state row holding no write
  lock, and takes its immediate bracket only to create or upgrade one: a
  re-open beside a live writer opens, where on SQLite it rejected `JD0002`
  after the busy timeout and on PostgreSQL waited on a job-table write past the
  lock timeout. Where the bracket is needed and its lock cannot be taken, the
  open rejects `JD2005` (`class: 'busy'`, `retryable: true`), where it
  rejected `JD0002`. An open with `replication` still takes its bracket on
  every open.
- A linq transaction builds its `entities` and `collections` records when its
  body first reads them.
- On PostgreSQL a table an earlier release created, whose `numeric` key has no
  key CHECK, orders a load by the key as the engine's doubles, and a page's
  keyset continuation carries the digits of a row another writer re-keyed
  (`"key": "5.99999999999999999999"`), so every row is paged once, where such a
  row was stepped past. A key under the CHECK keeps its statement and its
  index. A load's scalar `after` over such a key still compares bare.
- `A.join(P, …)` and `A.groupJoin(P, …)` take an entity handle as the inner
  side, read as the chain over it, where they refused it `JL0005`
  ([DB-CLIENT §6](../../linq/docs/DB-CLIENT.md)).
- Under strict execution a windowed count (`take(n).count()`) and a reversal
  (`last()`, `orderBy(…).last()`) run natively, where they were refused
  `JD0010`.
- A conjunction's `$ne` over one member — literals, or externals over an
  entity's string column — is spelled as one negated list and counts one term
  against PostgreSQL's term bound, so such a chain of any length runs natively
  where a long one was demoted.
- No table, column, index, CHECK or program text changes. Downgrade: the
  previous release opens every store this one leaves; a continuation carrying a
  key's digits replays under it as that key and resumes past the same row.

## 82. A rule added to a populated table judges its rows, and PostgreSQL indexes keep the order a statement reads

- A migration `planModelMigration` plans that adds a database rule to a table
  the store owns, or changes one, now judges every row the table holds by each
  rule that judges an insert, after the migration's transform steps: a row the
  rule refuses fails the migration (`JD0023`, naming the rule and the row's
  key) and it rolls back whole, where the rule used to arrive over it
  silently. Correct such rows, or give the link a transform that carries them
  into conformance, and plan again; an applied link is never re-planned
  ([MIGRATION-FORMAT §1](MIGRATION-FORMAT.md)).
  `planProgramUpgrade({ repair })` judges the rows the same way when it
  creates an insert program the table lacked. On PostgreSQL a store rule's
  `update()`, and a unit of work's save, read their row `FOR NO KEY UPDATE`
  where they change no key column, so they no longer deadlock (`JD2005`) with
  a transaction whose probe holds the row `FOR KEY SHARE`; and a store rule
  whose locking probe misses a row the writer may read but not lock refuses
  `JD2099` instead of `JD2096`.
- On PostgreSQL a non-unique index the store creates over a column a statement
  orders bare is created `(column NULLS FIRST, "rid")`, so a window, a load's
  `orderBy` and a keyset page read it in index order instead of sorting every
  row (measured on 20,000 rows: a ten-row window 11.9–12.6 ms to 0.22–0.24 ms
  by a string member, an entity load 4.1–5.2 ms to 0.15–0.17 ms), at about no
  write cost. An index led by a number member or column that declares
  `doubleOrder: true` gets an index beside it over the double
  (`<index>$double`), which number orderings and a join's equality over two
  non-key number columns read (a window 14.7–16.5 ms to 0.26–0.28 ms, the join
  4.5 ms to 0.40–0.54 ms); it costs about 20–40% per write of such a row, so
  it follows the declaration ([POSTGRESQL](POSTGRESQL.md)).
  `planColumnUpgrade` respells an earlier release's indexes and creates the
  declared `$double` ones. An ascending ordering with `$empty: 'greatest'`
  (descending with `'least'`) over an indexed member, which the plain index
  served, now sorts (0.23 ms to 11.2–12.7 ms on a ten-row window); a unique
  index keeps its plain spelling.
- SQLite's DDL and plans are unchanged.

**Downgrade.** The previous release refuses a PostgreSQL store this release
creates or upgrades: an index the store keys `NULLS FIRST` with the row
identity reads to it as not the declared index (`JD0002: collection 'c': …
(index 'c_by_s' covers (gx_s, rid) in that order, the model declares (gx_s));
…`), an index beside one that declares `doubleOrder` as an undeclared index
(`JD0002: … the database has c_by_n$double, which the model does not declare);
…`), and a model that declares `doubleOrder` is refused (`JD0005: unknown
index member 'doubleOrder' …`). No link plans the way back. In one
transaction, drop each `<table>_<index>$double` and drop each index whose
definition ends `NULLS FIRST, rid)` and create it again under its name over
its columns alone, its condition kept (its `pg_get_indexdef` without ` NULLS
FIRST` and `, rid`); take `doubleOrder` out of the model. The previous release
then opens, reads, queries and migrates the store; this release opens it again
as a table an earlier release created, which `planColumnUpgrade` respells.
SQLite stores are unchanged and open in both.

## 83. A referenced entity's enum and cast changes in place, and replication orders by an expression index

- A rebuild that retypes a key another table's declared foreign key references
  now spells the key and the reference as `String()` and `Number()` do (`"5"`
  where SQLite wrote `"5.0"`), and judges the link's references after both
  rebuilds; a text key led or trailed by a blank `Number()` trims retypes into
  a number there too. On SQLite a number whose shortest spelling takes 16 or
  17 significant digits can still end in the neighbour of `String()`'s last
  digit, and reads back as the same number ([MIGRATION-FORMAT
  §10](MIGRATION-FORMAT.md)).
- On PostgreSQL a referenced entity's column whose `enum` changes, or whose
  type changes by the cast its copy would make, and that is no key, no foreign
  key's column and read by no index, is changed in place under an `ACCESS
  EXCLUSIVE` lock, where the rebuild was refused `JD0023` at the drop.
- Replication orders writes by a unique entity expression index's key as its
  declaration's `apply` computes it, so a swap the source accepted applies on
  the target, where it was stuck refused `JD2005`; an expression whose
  functions declare no `apply` keeps the envelope's order
  ([REPLICATION-FORMAT](REPLICATION-FORMAT.md)).
- An open with `replication` reads its tables holding no write lock and takes
  its bracket only to create or upgrade them, so a re-open beside a live
  writer opens; where the bracket is needed and its lock cannot be taken, it
  rejects `JD2005` busy and retryable.

**Downgrade.** No table, column or index text changes. The previous release
opens and reads every store this release leaves, but refuses a migration
document whose step this release planned in place (`JD0021`): apply such a
link under this release, or plan it again under the previous one.

## 84. A retyped key rebuilds every table that references it, and an empty-last ordering reads its index

- A key retyped (a number into text, say) rebuilds its table and then every
  table that references it — one whose foreign-key property is declared, one
  whose column the relation infers, and a many-to-many join table — each
  column spelled as the key's new type, where the link was refused `JD0023`
  ([MIGRATION-FORMAT §10](MIGRATION-FORMAT.md)).
- On PostgreSQL a rebuild of an entity another table's foreign key references,
  its own included, drops each such key and adds it again, validated, in the
  same transaction, where it was refused at the drop. It holds an `ACCESS
  EXCLUSIVE` lock on the table and on each table that references it, readers
  included, until the link commits. An application's view over the table, a
  foreign key from a table the model does not declare, and a self-referencing
  entity whose key is retyped are still refused (`JD0023`).
- On PostgreSQL an ordering with `$empty: 'greatest'` (descending with
  `'least'`) over an index the store keys `NULLS FIRST` reads it in two
  ordered branches, the non-empty rows then the empty ones, where it sorted
  every row (a ten-row window over 20,000 rows 11.1 ms to about 0.33 ms; a
  load 4.2 to 0.23 ms), and an ascending keyset page past a value seeks the
  index from it (a page after 19,000 rows 4.0 to about 0.23 ms). A table an
  earlier release created, whose indexes the open reads as plain, is read as
  that release read it until `planColumnUpgrade` respells it.

**Downgrade.** No table, column, index or CHECK text a store persists changes:
the previous release opens, reads, writes and introspects every store this
release migrates. Its runner refuses a PostgreSQL migration document this
release planned with a block that drops and re-adds foreign keys (`JD0021
PostgreSQL migration steps require one transactional statement`) before any
statement runs — exactly the links it refused at the drop; apply such a link
under this release. A SQLite document runs under either.

## 85. A tick counts the backlog it reads from its own instant backwards

- A tick whose backlog is longer than one search reads under the limits
  counts the occurrences before the span it reads from the tick backwards
  where the rule places its occurrences one step apart: a bare SECONDLY to
  WEEKLY rule with no BYxxx part, no RDATE, EXDATE or override, in a utc
  series, or at DAILY and WEEKLY in a date, zoned or floating series under
  `rfc5545` or `later`. The tick's `skipped` and the schedule's
  `counts.skipped` are then what a tick reading the whole backlog answers,
  where they held only the occurrences of that span, and `counts.uncounted`
  is not raised for it. A sub-daily rule in a zone, a rule with a BYxxx part,
  a series with RDATEs, EXDATEs or overrides, and `reject` pass that backlog
  uncounted as before ([JOBS-FORMAT §11](JOBS-FORMAT.md#11-recurring-schedules),
  A backlog of any length). Which occurrences fire, and where the schedule
  stands after, are unchanged. A count stored before this release keeps its
  `uncounted` member and its value.

**Downgrade.** No table, column, index or CHECK text changes, and `counts`
keeps its members: the previous release opens and ticks every schedule this
release ticked, counting a later backlog as it counted one.

## 86. Introspection reads a store's own rule programs back on PostgreSQL

- `introspect({ triggers: sqliteTriggers })` reads a store-owned table's
  `_jaren_rule_*` programs back on PostgreSQL as the `invariants` that plan
  exactly the programs the table holds, as it did on SQLite
  ([MODEL-FORMAT §13.6](MODEL-FORMAT.md#136-porting-existing-sqlite-triggers)).
  A model derived there before this release reported them as
  `unmapped-object` rows and declared no rule; it now declares them, and
  those rows leave the report. A store namespace on PostgreSQL keeps its
  programs unmapped as before.
- Where a program reads a column in a spelling that shows its codec, the
  derived member is typed so: on PostgreSQL a `numeric` column read bare
  under its whole-number domain is an `integer` member (it was `number`), a
  `smallint` column read `= 1` a `boolean`; on SQLite an `INTEGER` column
  whose domain is `IN (0, 1)` a `boolean` (it was `integer`). That member's
  `lossy-type` row leaves the report. A member no rule program reads is
  typed as before.
- The reader reads integer `$add`, `$sub` and `$neg` on both engines. A
  table whose rule arithmetic kept it unmapped before may now read back.

**Downgrade.** Nothing is written: no table, column, index, CHECK or program
text changes. The previous release reads the same database as it did,
reporting these programs as `unmapped-object` rows.

## 87. A store namespace runs a link an earlier planner spelled otherwise

- A pending link in a store namespace whose `ddl` or `rebuild` step is not
  this release's rendering of its endpoints now runs when the step names
  only the endpoints' own tables (or a rebuild's temporary of one) and no
  engine table, as it runs in the default namespace
  ([MIGRATION-FORMAT §6.2](MIGRATION-FORMAT.md#62-a-chain-in-a-store-namespace)).
  It was refused `JD0021` ("is not the planner's rendering of the
  document's endpoints"). A link that leaves out a step this release's
  planner renders is no longer refused for it ("leaves out the planner's …
  step"): the run's acceptance judges the shape it leaves, as in the
  default namespace. `sql` and `derive` steps, `host` steps, a physical
  plan's steps and every step over endpoints with a physical layout are
  held as before; the refusal's rule text says so, and a `ddl` or
  `rebuild` step it refuses adds "nor a ddl or rebuild step over their own
  tables alone".
- `planModelMigration`'s `transform` takes an `sql` step (a statement in
  the plan's dialect) beside `jslt` and `host` steps; the `TypeError` for
  another step names all three.

**Downgrade.** Nothing is written differently. The previous release refuses
those pending links in a namespace again (a link already applied stays
applied: its receipt is checked, never its spelling), and refuses an `sql`
transform when planning.

## 88. `doubleOrder` on an index whose number follows another member

- An index that declares `doubleOrder` may be led by a member that is not a
  number, so long as one of its members holds numbers alone
  ([MODEL-FORMAT §2](MODEL-FORMAT.md#2-the-model-document)). It was refused
  `JD0004` ("its first member … holds another kind"); the refusal now
  names every member ("none of its members (…) holds numbers alone").
- On PostgreSQL the index beside such an index keys its columns in order,
  each number column as its double, each `NULLS FIRST`, and the row
  identity — so a page of one group ordered by its number (`$eq` on the
  members before it, `$orderby` the number) reads that index in order
  instead of sorting the group. An index led by a number keeps the index
  beside every release created: that double alone and the row identity.
  SQLite plans nothing new.

**Downgrade.** Nothing changes for a model the previous release opened. A
model that declares `doubleOrder` on an index led by another member is
refused `JD0004` by the previous release; take the declaration out (a link
drops the index beside) before going back.

## 89. A store namespace's rule programs read back on PostgreSQL

- `introspect({ triggers: sqliteTriggers })` in a store namespace on
  PostgreSQL reads the store's rule programs back as the rules that plan
  them, as in the default namespace and in a namespace on SQLite
  ([MODEL-FORMAT §13.6](MODEL-FORMAT.md#136-porting-existing-sqlite-triggers)). Each program,
  named after the namespace's physical table, is read under the name and
  source its logical table gives it. They were `unmapped-object` rows ("a
  store namespace on PostgreSQL names its programs after its physical
  table"); that reason now stays only for an engine whose reader cannot name
  a namespace's programs so.

**Downgrade.** Nothing is written. The previous release reports those
programs unmapped again, and its derived model declares no rule there.

## 90. A failure to connect to PostgreSQL names no address

- A store, `migrate`, `migrationStatus` or a notification listener that
  cannot take a connection keeps the failure's bare code and node-postgres's
  own sentence, and drops the host, port, database and role from its message,
  its `reason` and its cause ([POSTGRESQL.md](POSTGRESQL.md#several-sessions-per-store)).
  A `JD0002` or `JD0023` ends "connect ECONNREFUSED" where it ended
  "connect ECONNREFUSED 10.0.0.5:5432"; a refused
  login reads "the PostgreSQL server refused the connection (SQLSTATE
  28P01)" where it named the role. Codes, classes and retryability are as
  before, and a pool past its acquisition deadline is still `JD2091`.
- A caller that matched the old text to find the server reads the code
  instead: `error.cause?.code` on a coded failure, `error.code` on
  `connectFailure(error)`, which `@jarenjs/db` now exports.

**Downgrade.** Nothing is written. The previous release prints the address
again.

## 91. `moveIntoNamespace` and `dropNamespace` on a PostgreSQL store's schema

- `dropNamespace({ driver }, namespace)` drops a store namespace from a
  PostgreSQL schema: every object named behind its prefix and the rule
  programs its tables' triggers call, in one transaction under the
  migration lock, without CASCADE ([MIGRATION-FORMAT §6.3](MIGRATION-FORMAT.md#63-moving-a-file-into-a-namespace)).
  It threw a `TypeError` ("needs { driver, path }") there before.
- An object outside the namespace that depends on one of its objects makes
  it refuse (`JD0023`, nothing dropped): drop that object first.
- `moveIntoNamespace({ driver }, { driver }, { namespace, migration,
  baseline, shadow: false })` moves the store in one schema into a
  namespace of another schema of the same database, never writing the
  source (MIGRATION-FORMAT §6.3). It threw a `TypeError` for a source or a
  target without a path before. Plan the baseline with the target's
  dialect, `postgresDialect({ searchPath })`, where the model has
  database rules.

**Downgrade.** Nothing is written but the move and the drop themselves:
a namespace moved in reads as any namespace does. The previous release
refuses a source or a target without a path again.

## 92. An upgrade of a namespace's held definitions, planned in the namespace

- `planColumnUpgrade` and `planProgramUpgrade` take `namespace`: the plan
  reads only that store namespace's held definitions, under its physical
  names, and returns a link in the logical names, which records what it was
  planned from under `upgrade`
  ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-definitions-a-namespaces-tables-hold)).
  A chain run in the namespace admits such a link and renders it again from
  the namespace's catalog before its first step; where the namespace holds
  other definitions than it was planned over the link is refused `JD0021`
  ("is not what planColumnUpgrade renders for the definitions namespace 'a'
  holds"), nothing changed. A link planned without `namespace` is judged in
  a namespace as before. `planProgramUpgrade` refuses `namespace` beside
  `physicalTarget` or `repair`, and for a model whose physical layout holds
  a database rule (`JD0013`).
- The rule text that ends each `JD0021` refusal of a namespace's chain
  ([MIGRATION-FORMAT §6.2](MIGRATION-FORMAT.md#62-a-chain-in-a-store-namespace))
  adds "upgrades planColumnUpgrade and planProgramUpgrade render again in the
  namespace" before "and jslt and query steps".
- Without `namespace` both plans and the links they return are as before.

**Downgrade.** Nothing is written differently by a link planned without
`namespace`. The previous release does not read the `upgrade` record of a
link planned with it: it judges such a pending link as any other link in the
namespace, without rendering it again; a link already applied stays applied.

## 93. A database rule's locking probe under row-level security refuses `JD2099`

A database rule's PostgreSQL program whose probe locks the row it finds
refused a write in the rule's name (`JD2096`, `jaren invariant:<rule>`) where
the probe missed a row the writer may read but not lock — row-level security
reads a locking read through the table's UPDATE policy as well as its SELECT
policy — though the row exists. A store rule has refused such a write
`JD2099` since §82. The program now does as the store rule does
([MODEL-FORMAT §13.3](MODEL-FORMAT.md#133-store-enforcement)): once a check
whose probes lock refuses the write, and only then, it reads the rule again
with every probe unlocked, and where the rule passes on that read it raises
SQLSTATE `23J02` with `jaren unlockable:<rule>:<entity>`, naming the first
locking probe's entity, in the order the assertion reads them, whose row only
the unlocked read finds. A store write reports it as `JD2099` (`constraint`,
not retryable) with the store rule's own message, naming the rule and the
entity. Where the unlocked read finds no row either, or the rule refuses the
row it finds, the refusal is the rule's own `JD2096`, as before.

- A store this release creates installs the new programs. A store an earlier
  release created opens as before, with no DDL: a program whose probe locks
  keeps its text and refuses in the rule's name, and the store names it in
  `store.earlierPrograms` (spelling 1, or 0 for one from before §69);
  `jaren-db check` and `status` add their `programs:` line. A program whose
  probes are all negated, or that probes nothing, and every SQLite program,
  keeps its text, so a store of only such programs reports none.
- `planProgramUpgrade(connection, model)` plans the reviewed link that
  replaces them ([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-programs-a-table-holds)),
  in a store namespace too with `namespace` (§92): one `CREATE OR REPLACE
  FUNCTION` per program whose probe locks, which takes no table lock; each
  step's note ends "a check whose locking probe refuses the write reads it
  once more unlocked, …". A program from before §69 takes both changes in
  one step. The new programs need no privilege the locking ones did not.
- A pending link the previous release planned that creates or replaces such
  a program runs as before, in a store namespace too, where its function, the
  previous spelling's text, counts as the planner's rendering of the link
  ([MIGRATION-FORMAT §6.2](MIGRATION-FORMAT.md#62-a-chain-in-a-store-namespace));
  the store then reports the program it leaves, and the link above replaces it.
- A host that matched `JD2096` for a write under row-level security reads
  `JD2099` after the link, as it already does for a store rule. A write
  outside the store meets SQLSTATE `23J02` where it met `23J01`.
- `introspect({ triggers: sqliteTriggers })` reads a store-owned table's
  programs back as the rules that plan them where an earlier release planned
  them for those rules, as the open accepts them; a table whose programs an
  earlier release installed was reported `unmapped-object` before.

**Downgrade.** A release before this one refuses a store whose PostgreSQL
programs this release created or replaced (`JD0002`, `function.source`).
Apply the link back first — `planProgramUpgrade(connection, model, { spelling: 1 })`,
a forward link that installs the programs those releases planned — and such a
release opens the store again. A store whose database rules lock no probe, and
every SQLite store, is unaffected: their programs read as before.

## 94. An entity operator projection runs per fetched row

An entity query over one binding whose return is an object or array
constructor of its members, literals and the operators that cannot raise
([MODEL-FORMAT §10.6](MODEL-FORMAT.md#106-what-remains-residual)), or one such
operator alone, ran in the engine over every row of the entity (`set`). It now
runs as a statement, the binding's rows fetched as a bare binding return
fetches them, and the engine runs the return over each decoded row (`row`):
the answers are the engine's, as before. So does such a return over an INNER
equijoin of entity bindings, and a constructor that also reads the count of a
hop or the member a keyed hop reaches: the statement fetches every binding's
row beside the others, and each hop's value as a projection fetches it, and
the engine runs the return over each statement row in the order it ran the
join. A return over a source the planner flattens, or beside a group join's
`$let` read only by its count, still runs in the engine.

- `explain()` names `row` mode where it named `set`, with the statement in
  `sql`, its `order`, and `residual: { mode: 'row', reasons }`; the reason is
  `entity.projection`, as before. `strict: true` still refuses it `JD0010`.
- A window over such a constructor rides the statement (`LIMIT`/`OFFSET`), so
  it reads the rows it keeps; a window over one operator alone stays in the
  engine. A cursor streams one row per pull where it read the entity whole
  (`streaming: 'row'`), so `strictStreaming` no longer refuses it.
- A profile that refuses a full scan judges the statement by the database's own
  plan, as for a native read, where it refused every such document; a return
  of any other operator, or over a source the planner flattens, is refused as
  before. A profile's predicate on an entity narrows every read of it the
  statement makes, a later binding's and a hop's subselect included, and
  counts toward the dialect's term bound (`predicate.termBound`) as a
  projection's does.
- A join is read as a native join is: `maxRows` bounds the statement's rows —
  the pairs the join keeps — where the engine's fetch bounded each root's, and
  only the rows the statement fetches are decoded, so a row the join never
  keeps no longer raises `JD2003` or crosses `maxBytes` on its way to the
  engine.

## 95. A table that only gains indexes or triggers is not rebuilt

`planTableMigration` planned every differing table as a rebuild, and refused it
without `allowRebuild: true`, also when the table kept every column, index and
trigger it held and only gained new ones. Such a plan now creates the new
indexes and triggers alone: `rebuild: false`, its `statements` one `CREATE` per
object, and no `finish`. A filled table is no longer copied, its rowids stay
as they were, and an added trigger fires on none of the rows already held.

- `allowRebuild` is not needed for such a plan; it is still needed when an
  object the table holds changes, the table's own text included.
- A plan an earlier release made and that is not applied yet runs as it was
  planned. In a store namespace, where a run renders a `table` step again from
  its definition and options, the earlier spelling (a rebuild) is still the
  plan they render, so the chain runs; an edited one is refused `JD0021`, as
  before.
- **Downgrade.** A release before this one renders such a step as a rebuild,
  so it refuses this release's plan in a namespace (`JD0021`, `its rebuild
  differs`). Plan the step again with the release that runs it. Outside a
  namespace, a plan is applied as it was planned, by either release.
- A plan made in a store namespace (`planTableMigration(…, { namespace })`)
  that `applyTableMigration` is given without `{ namespace }` is refused
  before it reads anything. It ran on the default namespace's table where that
  table matched the plan's source, which on a shared file is another product's.
  Pass the namespace the plan was made in, as `migrate()` does.

## 96. A store that validates its writes compares a member at its declared kind alone

A member the schema types as strings alone, or as numbers alone, compared by
`$eq` with a literal of the other kind, or with a list holding items of both,
was tested at both kinds on every store, since a store that validates nothing
may hold either there. On a store that validates its writes (`compileSchema`)
a literal of the other kind now equals no document: one alone plans as false,
and a list drops such items. An external's list (`$ids[*]`) is tested at the
member's kind alone, so on PostgreSQL it no longer reads every document
without the member beside its index.

- The answers are the engine's for every document the schema admits. A
  document a store wrote while it validated nothing, and that holds the other
  kind at such a member, is no longer found by such a comparison once the
  store validates; a member pair compared by `$eq` was already read at the
  schema's kinds there. Re-write such documents, or open that store without
  `compileSchema`, which tests both kinds as before.
- `explain()` shows the narrower statement; a comparison that equals nothing
  reads no row.

## 97. An index condition grouped or spelled otherwise verifies on SQLite

A SQLite open over a layout that declares `physical.indexes` compares a
partial index's condition, and an expression key, by the CREATE text the
file keeps. It refused an index whose condition grouped an `AND` or `OR`
chain otherwise than the planner writes it, spelled `x IS NOT NULL` where the
model declares `NOT (x IS NULL)`, or keyed a collated column without the
parentheses the planner writes around it (`name COLLATE NOCASE`), though
SQLite reads each as the same index. Such an index now verifies, so a file
whose indexes an application created by hand opens over a model that
declares them, without a link that creates them again.

- Term order, operators, literals, columns, lists and collations are still
  compared: another of any is `JD0002`, as is a grouping that changes the
  condition (`(a OR b) AND c` against `a OR (b AND c)`).
- No stored text changes: the planner writes the condition the model
  declares. SQLite uses a partial index for `x = ?` when its condition reads
  `x IS NOT NULL`, which `x = ?` implies, and not when it reads
  `NOT (x IS NULL)`; declare the first with
  `sql.binary('IS NOT', sql.column('x'), sql.value(null))`.

## 98. A store namespace's relational documents name its own tables

`store.relational` (and `store.sync.relational`, `tx.relational`) on a
store opened with `namespace` wrote every table a document names as the
document spelled it, so it read and wrote the default namespace's table of
that name, or refused that no such table exists. Every table a document
names is now the namespace's: a document written for the default namespace
runs unchanged in a namespace.

- A document that spelled a namespace's prefix itself (`shop__products`)
  now names a table behind the prefix again (`shop__shop__products`), which
  does not exist; name the table by its own name.
- A write a unique or primary-key constraint refuses now carries
  `unique: true`, `table` (as the document named it) and `columns`, on
  every store; its code and class are unchanged (`JD2005`, `constraint`).

## 99. On a file the Node driver opened, the store waits out a busy file itself

Outside a transaction, a statement a busy file refuses is retried by the
Node driver (in-thread, worker and process) in bursts of at most 1 ms,
with random 0-2 ms sleeps between bursts, until
`busyTimeout` has passed since the first refusal, and the engine waits
nothing there; inside a transaction the engine keeps the whole
`busyTimeout`, as before (MODEL-FORMAT §4).
Among several processes writing one file a write no longer loses the lock
to the others for seconds, and the processes' shares of the writes even
out.

- `busyTimeout` keeps its meaning — the longest a call waits — and
  `PRAGMA busy_timeout` on the store's connection reads it back. The
  engine's own `busy_timeout` reads `0` between transactions: a test that
  reads it from the database handle beneath a store sees that.
- A statement's preparation and a cursor's first step are retried as a
  statement is. A script of several statements run outside a transaction,
  a checkpoint, and a cursor over SQL that may write (until it is done,
  ended or fails) are not retried: the engine waits for them, as before.
  A handle a caller lends the driver, and the Bun and WebAssembly drivers,
  keep the engine's own wait.
- The wait holds the thread, as the engine's own did: a process that must
  keep answering while one of its writes waits opens the store with the
  worker, pool or process driver.

## 100. On a store that validates nothing, two entity members compare as the engine does

On a store opened without `compileSchema`, an entity's document member may
hold a value of any kind, as a collection's member may. A comparison of two
such members (`$eq`, `$ne`, `$lt`, `$le`, `$gt`, `$ge`, plain or negated) now
tests each value by its JSON type, as the engine compares it, where it compared
them as the kinds their schema declares: `1` beside `true` read as equal and two
`null`s as different. A document member compared with an entity's column is
tested the same way and still runs in SQL: the column holds the value its codec
writes, so only the member's kind is tested, and two columns still compare
natively as their declared kinds. Two document members that may each hold an
object or an array are equal where the engine finds them equal. A store that
validates its writes plans as before.

## 101. A migration can give notice, and a store opened with notice stops once one ran

A store reads its tables at open; a migration another process ran later left
it running on that read. `migrate(target, migrations, { notice: { everyMs } })`
now announces a run in the namespace's fence table and waits two periods
before its first link, and `openStore(model, { notice: { everyMs } })` reads
that table: at open (a run under way refuses `JD2107`, retryable), at every
transaction's begin, and outside a transaction once its last read is a period
old (MODEL-FORMAT §5.4). Once a run raised the epoch the store opened at, every
call refuses `JD2107` for good: open the store again.

- Nothing changes for a store or a run without `notice`: the fence table is
  created by the first run that gives notice, and only a store that asks reads
  it.
- On PostgreSQL each link takes the fence lock exclusive and a heeding
  transaction takes it shared as it begins, so a link waits for the
  transactions already open, and one that begins during a link waits for it.
- Where the busy wait is out of the store's reach — Bun's and the WASM driver,
  the Node worker, pool and process drivers, and on the Node driver a script,
  a checkpoint or a cursor over SQL that may write — a call outside a
  transaction that waits longer than a period can run after a link committed:
  give such writes a transaction.

## 102. A row past the byte window is read, on the worker driver and on PostgreSQL

A document larger than `windowBytes` (1 MiB by default) was written, and then
every read of it refused `JD2092`. On PostgreSQL a fetch of 64 rows whose
bytes passed the window refused as well, so 70 documents of 20 KB each could
not be listed (HOSTS.md).

- The worker, pool and process drivers send a row past the window in a frame
  of its own, and `get()` returns its one row whatever its size; every other
  frame stays within the window.
- A PostgreSQL cursor reads a fetch whose rows passed the window — it has
  arrived whole — and asks its next fetch for as many rows of that size as fit,
  down to one.
- `all()` keeps its own bound (100,000 rows / 16 MiB) and refuses `JD2092`
  past it: read a larger result with a cursor.

## 103. A burst of waiting leases is served in time that grows with it

The lease queue behind the worker pool and the PostgreSQL driver searched its
waiters on every grant, and for each read that may borrow the writer searched
them again, so a burst's time grew with its cube: 2,000 gets at once on a pool
with `reads: 'parallel'` took 8.5 s. Each lane now keeps its own arrival order
and a grant takes the lane's head: the same burst takes about 110 ms, as one
worker does. The order is unchanged: a write waiting for the writer goes before
a read that would borrow it, and reads keep their arrival order.

## 104. A burst of calls on one store is queued on every host

A store on the Node driver held any number of waiting calls, each for at most
`queueTimeout`; on PostgreSQL the store's admission held `maxPending` (64) and
refused the next `JD2091`, and a pool with `reads: 'parallel'` refused past its
`queueCapacity` (64). So 100 gets at once on one store answered on SQLite and
were refused on PostgreSQL (HOSTS.md).

- A store's admission now holds every waiting call on every host, each for at
  most `queueTimeout` (`JD2091` past it).
- `maxPending` still bounds a PostgreSQL session's own request queue, which a
  store's admission feeds one call at a time.
- A pool holds every waiting lease unless `queueCapacity` is set; a pool that
  sets it refuses past it as before. To keep the old bound, pass
  `queueCapacity: 64`.

## 105. A member of a JSON column is read alike on SQLite and PostgreSQL

A relational query read a JSON member through `sql.call('json_extract', …)`
and `sql.call('json_type', …)`. Those are SQLite's functions, and PostgreSQL
refuses them. So a query that read a member did not run on PostgreSQL
(SQLITE-RELATIONAL.md).

- `sql.json(document, path, as)` reads a member on both engines, as a text, a
  number, a boolean (1 or 0), JSON text or its JSON type. An absent member, or
  one of another type, is NULL.
- `sql.call('json_extract', …)` and `sql.call('json_type', …)` stay SQLite's,
  with SQLite's own type names. A query that should also run on PostgreSQL
  moves to `sql.json`. `sql.cast(sql.call('json_extract', [doc, path]), 'REAL')`
  becomes `sql.json(doc, path, 'number')`. The one difference: `sql.json` reads
  a string member as NULL, where the cast would convert it.

## 106. A read by key on PostgreSQL is one statement

A collection's `get` and an entity's `get` on PostgreSQL, in the native cursor
mode, ran five statements outside a transaction: `BEGIN`, `DECLARE`,
`FETCH FORWARD 1`, `CLOSE` and `COMMIT`. In `cursorMode: 'buffered'`, a
document larger than `allMaxBytes` was refused `JD2092`.

- Each now runs one `SELECT`, in either mode. A read by the whole key answers
  one row at most, so a cursor bounded nothing more.
- A document of any size is read, as a cursor already read a row past its window.
- Nothing to change: a statement log or a test that counted the five statements
  now sees one.

## 107. A case-insensitive comparison runs on PostgreSQL too, and a unique NOCASE index is checked there

PostgreSQL has no `NOCASE` collation. A relational query that compared or
ordered under `sql.collate(…, 'NOCASE')` was refused there (`JD0038`). A
layout's unique index whose term was a column under `NOCASE` verified on
PostgreSQL against an index over the plain column, which tells `Ab` and `aB`
apart.

- `sql.foldCase(value)` lowers ASCII letters alike on both engines. Compare,
  order or group folded values where SQLite used `NOCASE`.
- On PostgreSQL, a layout's UNIQUE index with a term under `NOCASE` or `RTRIM`
  over a value that is not already folded is `JD0002` at open. To keep it, key
  the term by `sql.foldCase(column)` and create the index over
  `lower(column COLLATE "C")` (MODEL-FORMAT §12). An index that is not unique,
  and every index on SQLite, opens as before.

## 108. The trigger reader reads the triggers the library writes

`sqliteTriggers` left a `TableTrigger` that `planTableMigration` had written
unmapped. The reader did not take a quoted `"NEW"` or `"OLD"`, a subquery
column's alias, or the parentheses the writer puts around each condition, a
bump's sum and its key equality. A bump whose key equality named `NEW.id`
first was unmapped in any spelling.

- Each of those now reads back as the rule its plain spelling reads as. A model
  that declares its triggers as table definitions gets them back as database
  rules, which plan for PostgreSQL through `planInvariants`.
- Introspection may now declare rules where it reported `unmapped-object` rows
  before. Read the model it returns again before you plan from it.

## 109. A SQLite table is drafted for PostgreSQL, and a render names every twin it needs

A chain with column layouts rendered for PostgreSQL stopped at its first link
that needed a twin. Its message said the link could not be planned "on
sqlite", where the planner plans no changed column layout on any engine. No
code wrote PostgreSQL DDL for a SQLite table definition, so every table of a
physical model was written by hand.

- `renderMigrationChain` (and `jaren-db render`) refuses once, `JD0021`,
  naming every link that needs a twin. One link alone is refused as before,
  its message saying it is "not planned from its two models". A refused
  render returns nothing either way.
- `draftPostgresTable(definition, { codecs })`, from `@jarenjs/db/postgres`,
  drafts a table definition's PostgreSQL DDL for review. What it cannot draft
  it names (POSTGRESQL.md).

## 110. A migration on PostgreSQL proves its chain in the store's own schema

A run on PostgreSQL with pending work and no `shadowDriver` was refused
(`JD0021: shadow replay requires independent database ownership`): its proof
needed a second schema, emptied by the host before each run. A host that
granted one schema ran `{ shadow: false }` and gave up the proof.

- Given no `shadowDriver`, the run replays the chain in a disposable
  namespace of the store's own schema, on a second connection, inside one
  transaction that ends rolled back (MIGRATION-FORMAT §4). Such a run needs
  one more connection from its driver while the replay lasts.
- A chain with a physical link or a host step, and a run with a
  `shadowFixture`, is refused there (`JD0021`) before anything is written;
  name a `shadowDriver`, or run with `shadow: false`, as before.
- `jaren-db apply` on PostgreSQL needs no `--shadow-driver` for such a chain.
- A run with `shadow: false` and a run with a `shadowDriver` are unchanged.

## 111. A grouping or a count over a join lowers on PostgreSQL

On PostgreSQL an entity `$groupby`, `$distinct`, `$count` or other aggregate
whose `$for` binds more than one entity ran in the engine
(`bind.entityGrouping`), and `strict: true` refused it (`JD0010`). Only one
table lowered.

- Such a query over a connected join now lowers to one statement, as on
  SQLite: the rows are numbered by each binding's row identity (`rid`), or an
  adopted table's key columns, and the groups come out in the engine's order
  of first appearance. The answers are the engine's; `strict: true` runs them.
- What stays in the engine stays there on both engines, under its own reason:
  an ordered grouping, a window over groups, a floating sum or average, a
  binding nothing joins, and a group past an integer sum's bound.

## 112. A PostgreSQL draft names a key over a column of any length

`draftPostgresTable` drafted a primary key, unique constraint or index over a
`text`, `bytea` or `jsonb` column without a word. PostgreSQL's B-tree refuses
an entry past about 2,700 bytes, and the table only fails at its first long
value, where SQLite keys any length.

- Such a key is now a `note` in `review`, naming the column. `complete` is
  unchanged: the draft still writes it.

## 113. On PostgreSQL an ordering over a unique member reads its index

A unique index the store created on PostgreSQL kept its plain spelling (NULL
last), so a window, a load's `orderBy` and a keyset page over a unique member
sorted every row: 18 ms for the first page of 200,000 rows, 27 ms descending.

- A unique index under no condition is created with each column `NULLS
  FIRST`, without the row identity, which would key its columns apart. The
  same first pages read the index: about 1 ms ascending, 0.03 ms descending.
- A table an earlier release created holds the plain index. It opens and
  answers as before, and `planColumnUpgrade` drops it and creates it again
  under its name (`report.upgraded` names it, `c.c_by_k`); its uniqueness
  holds throughout, since both run in the link's transaction.
- A unique index under a condition, and one led by a number column, keep the
  plain spelling.

## 114. On PostgreSQL a descending page seeks its index

A keyset page on PostgreSQL ordered descending with its empty keys last (the
default) read the index the store keys `NULLS FIRST` backward from its start,
its continuation a filter, so a page deep into the order walked every row
before it: 26 ms halfway through 200,000 rows, 53 ms near the end.

- Such a page past a value is read in two branches, as an ascending one with
  its empty keys last already was: the rows that hold the key, read backward
  from the value (`"s" <= $1`, the index's condition), then those that hold
  none. The same pages take 0.2 ms and 3 ms; the answer is the same.
- A table an earlier release created, whose indexes are plain, keeps one
  statement, as before.

## 115. A unique index may declare `doubleOrder`

A unique index refused `doubleOrder` (`JD0004`, "declares 'unique'"), so on
PostgreSQL, whose number column holds the digits a writer spelled, an
ordering over a unique number member sorted every row.

- A unique index over member paths under no condition now accepts
  `doubleOrder: true`. On PostgreSQL the store creates the index beside it
  (`<table>_<name>$double`), non-unique, keying the double `NULLS FIRST` and
  the row identity, so a window and a load's `orderBy` over the member read
  it in either direction, with no sort. The unique index keeps its key and
  still refuses a second row of the member.
- `introspect()` reads the pair back as one declaration, `unique: true,
  doubleOrder: true`. A link that adds the declaration to a kept unique index
  creates the index beside, and one that takes it away drops it.
- On SQLite the column holds the double, and the declaration changes nothing.

## 116. On PostgreSQL an `$or` of pairs is one term

An `$or` of `$and` pairs over an entity's columns or a collection's members
(`sku = 's3' AND n >= 30`, and so on) counted a term per comparison, so 65 pairs went past the 128-term
bound: a query ran in the engine, a graph load refused it (`JD0032`), and a
profile's mandatory predicate of them demoted every document it applied to.

- Where two or more disjuncts compare the same columns alike, with literals,
  and one comparison is a string column's equality, the statement holds them as
  one membership: the pairs' values one JSON array bound as one value, the
  comparisons once, and the equality's column sought through its index. It
  counts one term. The answers are the same.
- Measured over 20,000 rows: 64 pairs took 10.0 ms and take 6.1 ms; 500 pairs
  ran in the engine in 1.26 s and run natively in 29 ms.
- A query, a graph load or a profile that stayed under the bound only by
  having fewer pairs may now carry more. Pairs over a codec's column, a member
  of several kinds, or with no string equality, count per comparison as
  before.

## 117. On PostgreSQL a layout index's timestamp literal is compared

A layout index whose condition or expression key holds a timestamp literal
(`ts > '2024-01-01 10:00'`) was verified by its shape alone, so an index
recreated under another timestamp opened as the declared one.

- A timestamp in ISO form now reads as the instant it names, and a time
  zone's timestamp, which carries its offset or `Z`, as that instant in UTC:
  `'2024-01-01T10:00'` and `'2024-01-01 10:00:00.000'::timestamp` are one
  literal, and `'2024-01-01 12:00+02'` is `'2024-01-01 10:00Z'`.
- An index whose stored timestamp differs from the declared one now refuses
  the open (`JD0002`), as any other changed condition does; recreate it under
  the declared condition, or declare the one it holds.
- A time zone's timestamp with no offset, whose instant the session's zone
  decides, is still not compared.

## 118. On PostgreSQL the driver's sessions write dates in ISO

The server writes a date or a timestamp, an index condition's literal among
them, in the session's `DateStyle`. Under another output style (`SQL`,
`German`, `Postgres`) the open could not read such a literal and verified the
index by its shape alone.

- `postgresDriver` now sets a session under another output style to `ISO`
  while it holds the session, keeping its day and month order, and restores
  the session's own `DateStyle` at close, as it does its timeouts and search
  path. A session already in `ISO` is left as it is.
- Text the server writes from a date or a timestamp in a statement the store
  runs for the application (`store.relational`, trusted SQL, a cast to
  `text`) is now in ISO form under such a session.
- A date or timestamp condition the open now reads is compared, so an index
  recreated under another date refuses the open (`JD0002`); recreate it under
  the declared condition, or declare the one it holds.

## 119. `sql.json` reads a whole number as an integer

`sql.json(document, path, as)` read a number only as a double (`'number'`),
so a member a host read by `json_extract` as an integer, an id or a count,
came back as SQLite's `REAL`.

- `'integer'` reads a whole number, however the JSON writes it (`12`,
  `12.0`, `1e2`), as an integer on both engines. A fraction, a whole number
  past ±(2^53 − 1), a string of digits (`"12"`), or a member of another type
  reads as NULL.
- Two differences from `json_extract` a move to `sql.json` meets:
  `'boolean'` reads a JSON `false` as 0 and every other member, a JSON `0`
  among them, as NULL, so a test that took 0 for "not true" reads
  `sql.call('coalesce', [read, 0])`; and `'type'` answers JSON's names
  (`'string'`, `'number'`, `'boolean'`), not `json_type`'s (`'text'`,
  `'integer'`, `'real'`, `'true'`, `'false'`), so a literal compared with it
  changes.

## 120. A render refuses a link the planner plans nothing for

`renderMigrationChain` (and `jaren-db render`) rendered a link whose two
models the planner plans no step for — a link that only adds triggers or
fixes data — as a link of no steps on the target, and named the source's
statements only in `differs`. Installed as rendered, the target got none of
them.

- Such a link is now one of the links the render's one `JD0021` names as
  needing a twin; supply it (`supplied`) and the chain renders. A link that
  holds no step renders as before.
- `differs` still names, for review, the steps of a link the planner does
  plan that it plans otherwise, such as a step an earlier release spelled
  differently.

## 121. On PostgreSQL pairs of an indexed number's equality are one term

An `$or` of `$and` pairs folded into one membership only where each pair held
a string's equality (§116); pairs whose equality was a number's compiled per
leaf, and past 64 of them a query ran in the engine.

- Over an entity, pairs whose equality compares a number or integer column
  that an index leads under no condition, and that holds no key, are now one
  membership and one term: the column's values in each pair's interval are
  found through that index, and the comparisons run once over the pairs.
- Measured over 20,000 rows: 64 pairs took 3.6 ms and take 3.4 ms; 500 pairs
  run natively in 76 ms, where the engine took 0.91 s for the same rows.
- A query, a graph load or a profile that stayed under the bound only by
  having fewer pairs may now carry more. Pairs over a column no index leads,
  a key, or a collection's member count per comparison as before.

## 122. A namespace runs a PostgreSQL draft's checks as they are drafted

A statement a store namespace runs moves each object it names behind the
namespace's prefix, and refuses `JD0021` a bare word where an object is named.
It read every `FROM` as the start of the relations a statement reads.

- `IS [NOT] DISTINCT FROM`, the comparison `draftPostgresTable` writes for
  SQLite's `IS` and `IS NOT` (a check `"q" IS NULL OR "q" >= 0` among them), no
  longer reads the operand after it as a relation: a namespace refused such a
  check over `NULL` and renamed a quoted column there as a table, which
  PostgreSQL then refused as an unknown column. The `FROM` inside
  `EXTRACT`, `SUBSTRING`, `TRIM` and `OVERLAY` is read the same way.
- A draft's tables, indexes and foreign keys (`ON DELETE SET NULL` included)
  run in a namespace as drafted, their objects behind its prefix. A subquery
  inside such a call or beside such a comparison still reads its relations.

## 123. A relational document's numbers, parameters and upsert columns answer on PostgreSQL as on SQLite

A relational document binds a number value as a parameter, which PostgreSQL
types by what it meets; one that meets nothing it read as text. In an upsert's
`DO UPDATE SET` a bare column was ambiguous on PostgreSQL, where `excluded`'s
column of that name is in scope beside the target's.

- `sum(CASE WHEN … THEN 1 ELSE 0 END)` was refused on PostgreSQL (`sum(text)`
  does not exist), `CASE … + CASE …` too (`text + text`), and a projected
  number came back as a string. A number in a `CASE` whose every result is a
  number or NULL, a projected number and the two operands of arithmetic over
  two numbers are now cast on PostgreSQL, to `bigint` for an integer that type
  holds and to `numeric` otherwise; each answers the number SQLite answers.
  Everywhere else a number takes the type of what it meets, as before, and
  SQLite's statement text is unchanged.
- `DO UPDATE SET "runs" = "runs" + "excluded"."runs"` was refused on PostgreSQL
  (`column reference "runs" is ambiguous`). A bare column in `set` and
  `updateWhere` is now the target's on PostgreSQL, qualified by the table's
  name, as SQLite reads it; a subquery there reads its own tables.
- An insert whose `source` binds a parameter into a column that is not text
  (`source: { columns: { supplier_id: sql.param('id') }, where: … }`) was
  refused on PostgreSQL (`column "supplier_id" is of type bigint but expression
  is of type text`): the source was a subquery there, whose parameter the
  server types as text. On PostgreSQL the source now stands bare in the insert,
  so each of its columns takes its target column's type, as `VALUES` does, and
  a number there is not cast; SQLite's statement keeps its wrapped source.
- A `CASE` that mixes a number with a text result stays text on PostgreSQL.

## 124. Two stores of one file on one thread wait for each other's commit

Two stores a thread opened over one SQLite file with the Node or Bun driver
(two namespaces, say) each hold a connection that waits for a busy file on
that thread. A write of one beside a transaction of the other that held the
write lock across an `await` waited out its whole busy timeout, the process
running nothing, and was refused `JD2005` before the transaction could
commit.

- A store-level write (a collection's `insert`, `put`, `patch`, `delete`, an
  entity's `create`, `update`, `mutate`, `delete`, `saveChanges`, the job
  queue's writes), a root transaction's begin and the owner lease's timer
  renewal now wait for that transaction's end without holding the thread, and
  run once it has committed. A transaction that only read holds no write lock,
  and a write beside it runs at once, as before. The waiting write holds its
  own store's connection, so a later call of that store, a read too, queues
  behind it under `queueTimeout` (5 s by default, as `busyTimeout`).
- Measured with a 1 s busy timeout beside a transaction that writes and then
  awaits 300 ms: the write was refused at 1,000 ms with the event loop
  stopped, and the transaction committed at 1,302 ms; now the write lands at
  301 ms, after the commit, while the loop turns. A transaction of the other
  store begun there was refused at once; it now commits after it, at 300 ms.
- A write the transaction itself awaits would wait for itself: it is refused
  `JD2005` (`class: 'busy'`, retryable) after the waiting store's busy timeout
  (1,000 ms, as before), now with the loop turning and naming the transaction
  it waited for, and the transaction goes on to commit. An immediate root
  transaction is refused so too.
- A deferred root transaction of the waiting store, one that only reads
  among them, now begins after such a transaction ends, or at the busy
  timeout, where it began at once. The synchronous surface (`store.sync`),
  the worker, pool and process drivers and PostgreSQL wait as before.

## 125. A held store's deferred transaction reads the lease after its first statement

A held store with `check: 'lease'` on SQLite read the lease row as a
transaction began. A deferred transaction's snapshot was that read's, so a
commit of another connection before its first write, the lease holder's
renewal among them, refused that write `JD2005` (retryable) where nothing
conflicted with it.

- A deferred root transaction, on the asynchronous and the synchronous
  surface, now reads the lease once its first statement ran: after a first
  write under the write lock that write took, after a first read in that
  read's snapshot. A transaction that only reads takes no write lock, as
  before. A body that ran no statement reads the lease at its end.
- Measured with eight processes, each running 30 deferred transactions that
  insert at once beside a 1 s lease on two CPUs: 52 and 45 of 240 were
  refused before, none in three runs now; without `check`, none either way.
- A takeover the row shows refuses the transaction `JD2061` for good at that
  first statement, before its answer reaches the body, and nothing it wrote
  lands: a body that caught that refusal, or did not wait for it, ends
  refused all the same. Before, a write after a takeover that landed before it was refused
  `JD2005` (retryable), and a transaction that only read, or ran nothing,
  committed.
- `mode: 'immediate'` (which reads the lease at its begin), store-level calls
  and PostgreSQL, where `check: 'lease'` reads the schema's session lock, are
  unchanged. A store opened with `notice` still meets the refusal, with or
  without `check`: it reads the notice as a transaction begins, which takes
  the snapshot there (35 of 240 in the same runs).

## 126. A deferred transaction of a store that heeds the notice reads it after its first statement

A store opened with `notice` on SQLite read the notice row as a transaction
began. A deferred transaction's snapshot was that read's, so a commit of
another connection before its first write, an owner lease's renewal among
them, refused that write `JD2005` (retryable) where nothing conflicted with
it.

- A deferred root transaction, on the asynchronous and the synchronous
  surface, now reads the notice where a held store with `check: 'lease'`
  reads its lease (§125), and both at once where it does both: once its
  first statement ran, after a first write under the write lock that write
  took, after a first read in that read's snapshot. The transaction still
  sees no link: a first read that finds the epoch unraised pins a snapshot
  before any link, and a first write holds the lock every link needs.
- Measured with eight processes, each running 30 deferred transactions that
  insert at once beside a 1 s lease on two CPUs: 129 of 240 were refused
  before (124 with `check: 'lease'`), none in three runs now.
- A raised epoch refuses the transaction `JD2107` for good at that first
  statement, before its answer reaches the body, and nothing it wrote lands:
  a body that caught that refusal, or did not wait for it, ends refused all
  the same, and one that ran no statement reads the notice at its end. A
  first statement that failed, under a table a link renamed say, is now
  refused `JD2107` in its failure's place. Before, a transaction that began
  before the epoch rose had its write refused `JD2005` (retryable) and its
  retry `JD2107`.
- A transaction of a store already fenced refuses as it begins, before its
  body runs, as before.
- `mode: 'immediate'`, calls outside a transaction and PostgreSQL, where a
  transaction takes the fence lock shared as it begins, are unchanged; so is
  a lease the store holds, or follows without reading its row, which a
  transaction checks as it begins only.

## 127. The notice reaches a busy wait on the Node worker, pool and process drivers

A store opened with `notice` on the Node worker, pool or process driver
read the notice before a call outside a transaction, but the binding's
busy wait ran in the worker or the process, which asked nothing: a write
that met a held write lock waited it out and ran after a link committed.
Measured in one run per driver with another connection raising the epoch
and then holding the write lock for 1 s: the insert landed at 1,005-1,008
ms on all three drivers, and on the worker driver so did a `put`, a
`patch`, a `delete` and an entity's `create` under capture, and a `patch`
without it; on the in-thread Node driver the insert was refused `JD2107`
at 155 ms.

- The worker now gives a statement's `run` or `get` outside a transaction,
  and a transaction's start (`BEGIN`), back once its busy wait ran half the
  notice's period, nothing run: a store-level write in a transaction of the
  store's own waits at that start. The
  store reads the notice where its last read is a period old, on that
  connection, and sends the statement again with what is left of its
  `busyTimeout`. The same insert is now refused `JD2107` for good at
  108-210 ms, before the holder lets go, and each of the writes above at
  201-209 ms; the store refuses every later call, a read on a pool's
  reader included.
- `busyTimeout` keeps its meaning: under a holder that never lets go the
  statement is refused busy (`JD2005`, retryable) at its timeout, however
  often it was given back. An uncontended statement, and every store
  opened without `notice`, asks nothing and sends nothing again.
- A bundled endpoint from an earlier release gives nothing back and waits
  as before; the protocol version is unchanged.
- Still outside the store's reach: Bun's and the WASM driver, a
  preparation and a cursor's first step on the worker, pool and process
  drivers, and a script or a cursor that may write on the Node driver
  (MODEL-FORMAT §5.4).

## 128. A PostgreSQL index entry refused for its size names the index

SQLite indexes a value of any length; PostgreSQL refuses a B-tree entry past
about a third of a page (2,704 bytes on the default page) and any index row
past 8,191 bytes. Such a write was refused `JD2005` with `the database rejected
the operation` and the server's message, naming the index by its physical name
alone.

- The refusal keeps its code, its class (`error`) and its verdict (not
  retryable). Its message now leads with the collection or entity, and for a
  B-tree entry with the declared index and the members it keys: `the value is
  longer than an entry of index 'byTitle' over '$.title' of 'notes' holds on
  PostgreSQL (at most 2704 bytes), where SQLite indexes a value of any length:
  bound the indexed member's length, or leave it unindexed`, then the server's
  message as before. An entity's column index reads `the index over 'bio'`.
- The index is read from the error's `constraint` and the refusal from the
  routine that raised it, so a server whose messages are in another language
  is named too, without the byte limit, which only its message states. A row
  past 8,191 bytes names no index: the server names none.
- Code that matched the old message's leading sentence on such a refusal
  matches the new one; code that branches on `code`, `class` or `retryable`
  is unchanged. Another `54000`, a statement past one of the server's other
  limits, keeps the generic sentence.

## 129. A live query sees another process's commits when the host or the poll asks

An incremental or rerun live query on a SQLite store over a synchronous driver
heard its own store's commits alone: another process's commit left no capture
record, so the result kept the rows it had. Measured with a second process
writing: no event within 2 s, though `dataVersion()` had moved and a read
found the row (LIVE-FORMAT §6).

- `store.refreshLive()` reads every open live query again. An incremental or
  rerun query runs its first read again under the store gate and emits what
  moved as one patch with `refreshed: true` and no `seq`; nothing moved,
  nothing is emitted. Each unchanged row keeps its reference. An event-time
  view keeps the watermark the host advanced. A resnapshot reads the durable log as its own poll does. A host
  with its own signal (a file watch, a message from the writing process,
  PostgreSQL `LISTEN`) calls it on that signal. A re-read costs about what
  registering the query costs, and it runs on the store's thread holding
  the store gate, so on a synchronous driver it holds the thread for that
  long. Measured on this host with 10,000 documents: an ordered window took
  220 ms (registering it 190 ms) and a count 11 ms, where `execute` of the
  same documents took 10 ms and 0.02 ms. With 1,000 documents they took
  25-35 ms and 1.1-1.5 ms. On PostgreSQL, with 1,000 documents, a resnapshot's
  refresh took 1.7 ms with nothing new in the log and 17 ms after another
  session's commit.
- `openStore({ live: { pollMs } })` is the opt-in poll. While at least one
  incremental or rerun query is open, the store reads `dataVersion()` under
  the gate every `pollMs` (15 µs a read here). Where another connection
  moved the counter, the store re-reads those queries. With none open there
  is no timer and no read. The timer never keeps a process alive, and the
  last close or `store.close()` stops it. At 250 ms, ten commits from
  another connection reached a count after 91-249 ms. An open transaction
  holds the tick back until it settles, so a re-read never reads its rows.
  `pollMs` is a positive safe integer up to 2^31 − 1; anything else is
  `JD0009`, where it was refused as an unknown member before.
- `asyncLive()` always sets `pollMs` (default 1000). A synchronous store
  opened with it that also holds incremental or rerun queries now polls
  the counter for them at that period. Such a store that wants no counter
  reads passes `asyncLive({ pollMs: 2147483647 })`, which also slows its
  resnapshots' log poll.
- Live stats gain `refreshes` (re-reads of an incremental or rerun query),
  and a live event may carry `refreshed: true`. Such an event has no `seq`;
  a consumer that requires one (a contract stream's source) needs one of
  the host's own for it.
- Not claimed: another connection's commits are not delivered as their own
  patches; one re-read covers all of them. `data_version` is per file, so a
  commit to any collection re-reads every open incremental and rerun query.
  On PostgreSQL every live query is a resnapshot and follows enrolled commits
  through the durable log as before; unenrolled SQL stays outside. No
  cluster-wide counter is read there: `pg_current_snapshot()` and
  `pg_current_wal_lsn()` cost about 25 µs over a 109 µs round trip, but they
  move on every commit to the server, this store's own included.

## 130. An index name past PostgreSQL's 63 bytes is shortened, not refused

An index the store names after its table — `<collection>_<index name>`,
`<entity>_<property>`, `<entity>_<index name>` — was refused `JD0004` on
PostgreSQL where that name passed the 63 bytes the server keeps. A prefix
the store adds itself counted: a namespace's (`<namespace>__`), and the
`shadow__` of a migration's proof in the store's own schema. So a model that
opened in a schema of its own could be refused its proof there, or as a
namespace of a shared schema (a 59-byte index name is 67 bytes behind
`shadow__` or `tenant__`).

- Such a name is now clipped at a character boundary beside a short hash of
  the whole name, 63 bytes: it fits, and two names that share their first 63
  bytes stay two, where the server's own truncation would make them one.
- The whole name is recorded as the index's comment (`jarenjs natural name:
  <name>`). `introspect()` reads it back, so a model derived from the schema
  names the index as the model declared it; a comment anyone else wrote is
  not read as a name.
- An open, a link run in a namespace, the proof in the store's own schema and
  a move into a namespace name and record it alike. The proof's prefix
  counts as a namespace's does, so a model near the limit is proven under
  the rule it runs under.
- Nothing that opened before changes: only names that were refused take the
  rule. A host that cut its own names to fit (55 bytes behind `tenant__`)
  meets nothing new, and SQLite, which keeps a name of any length, is as it
  was. A table or column name past 63 bytes is still refused `JD0004`.
- A rebuild's temporary is no longer refused for its index names, which the
  step never creates (MIGRATION-FORMAT, rebuild).

## 131. `sql.json` reads a number a provider sent as a string

`sql.json(document, path, 'number')` and `'integer'` read a JSON number only:
a string such as `"5"` or `"22.0000"` read as NULL. A host that read one
had to write its own test, and could not: a document has no regular
expression, and on PostgreSQL an unguarded cast of other text raises and
ends the statement.

- `sql.json(document, path, 'number' | 'integer', { text: true })` also
  reads a string whose whole text is an RFC 8259 number. Any other string
  (`" 1"`, `"+1"`, `"01"`, `"1,5"`, `"abc"`) is NULL. Nothing raises on
  either engine.
- `'number'` reads a string's nearest double where that double's magnitude
  is at least 1e-307 and below 1e308, and NULL past that. `'integer'` reads
  a number whole by its digits within ±(2^53 − 1), so `"1.0000000000000000001"`
  is NULL on SQLite too, where a double would round it to 1.
- A JSON number reads as before. Without the option, or with `text: false`,
  the read is the same SQL as before. `text` with another `as` is refused
  `JD0038` (SQLITE-RELATIONAL, `sql.json`).

## 132. A JSON read of a bound document reads it on SQLite

`sql.json(sql.value(text), path, as)` read NULL on SQLite as `'number'`,
`'integer'` and `'text'`: the read names its document once for its type and
again for its value, and the second bare `?` took the next parameter —
none, or a value bound after the read, which then lost its own place.
Within a JSON read's document the placeholders are now numbered (`?N`), so
each names the one value, and a value bound after it keeps its place. A
document read from a column is the same SQL as before, as is every other
statement; PostgreSQL's `$N` already named the one value.

## 133. A namespace too long for the engine's own tables is refused at once

The engine's own tables keep their whole names behind a namespace's prefix
(`<namespace>___jaren_migrations`, …), since a store finds them by those
names. On PostgreSQL, which keeps 63 bytes of an identifier, a namespace
whose prefix pushed one past that met a dialect `TypeError` partway through
the open or the run, after a connection had opened; an open that heeds the
notice kept that connection.

- It is now `JD0004` naming the namespace, the table and the longest
  namespace that holds it, before anything is created: 36 bytes to keep a
  migration history, 37 for the job queue or replication, 41 for the change
  log and 49 for the notice (POSTGRESQL, store namespaces).
- `openStore` refuses before a connection opens, for the tables that store
  holds; `migrate`, `migrationStatus`, an adoption, the upgrade planners and
  `moveIntoNamespace` refuse for the history.
- A store that holds none of those tables, and every namespace on SQLite,
  opens as before. A host that names tenants by namespace keeps each within
  the bound of what it holds — under `tenant_` a migrated store keeps 29
  bytes for the tenant's own id.

## 134. A self-referencing key retypes, and a referenced column turns into text in place

Two PostgreSQL migrations stopped short. A self-referencing entity whose
key was retyped (into text, say, or by dropping `default: "auto"` in a link
that rebuilds the table) was refused at the rebuild's temporary table: its reference to its own entity
named the old table, whose key still had the old type (`foreign key
constraint "<table>__rebuild_<column>_fkey" cannot be implemented`), and
the link rolled back. And a number or an integer retyped into text in a
table another table references was always rebuilt, because the copy spells
each value with a select that `ALTER COLUMN … TYPE … USING` cannot hold.

- A rebuild's temporary table on PostgreSQL is now created without its
  references to its own entity. The rows are copied with each reference
  retyped with its key, and the key is added to the rebuilt table,
  validated, in the same transaction, as the keys of other tables that
  reference it already were (MIGRATION-FORMAT §10).
- A number or an integer retyped into text changes in place where any
  other retype of that column would: on a table another table references,
  in a column that is no key, no foreign key's column and read by no
  index. A step creates a function in the store's schema
  (`"_jaren_number_text"`, the same name in every namespace) whose body is
  the rebuild's select, the `ALTER COLUMN … TYPE text … USING` calls it,
  and a last step drops it, all in the link's transaction, so no other
  session sees it and no role needs more than it needs to create the
  tables. The text is byte for byte the rebuild's (`0`, `0.1`, `1e+21`,
  `1e-7`, `9007199254740992`, `Infinity` for a value past the double
  range).
- SQLite rebuilds both as before, with the same text. An entity nothing
  references, an indexed column and a change of a referenced entity's key
  still rebuild on PostgreSQL. A link planned by an earlier release runs
  the steps it holds, unchanged. A view over the table, or another object
  the server keeps on it, still refuses the rebuild at the drop (`JD0023`).

## 135. The engine's table names are refused in a namespace too

A collection, an entity or a join table named like one of the engine's own
tables (`_jaren_migrations`, `_jaren_jobs`, …) was refused `JD0004` in the
default namespace only. In a store namespace the name took the prefix and
became that namespace's own table (`tenant___jaren_migrations`), which the
store then shared with the engine.

- Such a name is now refused `JD0004` at open in every namespace, naming the
  engine's table it would take. The function a PostgreSQL retype into text
  calls (`_jaren_number_text`, §134) is reserved alike.
- A model that names one in a namespace no longer opens. Such a store kept
  the model's rows and the engine's in one table, which neither reads as it
  wrote; give the collection, entity or join table another name.
- Another name with the `_jaren_` prefix stays the model's own.

## 136. A parameter defaulted to a number in `coalesce` answers on PostgreSQL

`sql.call('coalesce', [sql.param('v'), 0])` compared with a number column was
refused on PostgreSQL (`operator does not exist: bigint = text`): nothing in
the call typed the parameter or the number, so the server read both as text.

- A `coalesce` or `nullif` whose every argument is a number, NULL or a
  parameter now casts its numbers on PostgreSQL as a `CASE` of numbers does
  (§123), and the server types the parameters beside them by those:
  `COALESCE($2, CAST($3 AS bigint))`.
- Beside a column or another value (`coalesce("runs", 0)`,
  `coalesce($1, 'x', 0)`) the call is the same SQL as before, typed by what it
  holds. SQLite's statement text is unchanged.

## 137. A store-level call before a transaction's first await joins it, whatever its store checks

A store-level call a transaction's body makes before it first awaits joins
that transaction (MODEL-FORMAT §5.1). Where the transaction waited for an
answer before its body started, it did not: the call queued behind the very
transaction that awaited it, and was refused `JD0012` at `queueTimeout`. A
host met it as a request that failed after five seconds on PostgreSQL ("a
store-level call waited 5000ms for the connection") where the same code
passed on SQLite.

- That was every transaction of a PostgreSQL store with
  `owner: { held: true, id, check: 'lease' }`, `notice`, capture or
  replication, and an immediate one of a SQLite store with that owner or
  `notice` on the worker or process driver. Each now joins, as on every
  other store.
- A call made after the body's first await still waits for the transaction
  and is refused so on both engines: use the store the callback received
  (`tx.collection`, `tx.entity`), which is right in either place.

## 138. A revision bump by the old key reads back where the key is kept

The trigger reader (MODEL-FORMAT §13.6) read a revision bump only where its
`UPDATE` found the row by `NEW.<key>`; one by `OLD.<key>` stayed unmapped as
"an UPDATE of rows other than the new row by its key".

- It now reads back where another trigger of the table refuses a change of
  each key column it names by the old row: a `BEFORE UPDATE OF <key>` whose
  one statement is an unconditional `RAISE(ABORT, …)`, under no condition or
  under `NEW.<key> IS NOT OLD.<key>` (`<>` for a key that holds no NULL). The
  report names that trigger.
- Without such a trigger it stays unmapped, and the reason now says why: a
  write that changes the key moves the row, which the trigger's old key no
  longer names and the rule's increment would reach.

## 139. A tick counts the backlog it passes for every rule it can bind

A tick whose backlog is longer than one search reads it from the tick
backwards, and passes the occurrences before the span it reads (JOBS-FORMAT
§11, A backlog of any length). Only a bare rule whose occurrences are one
step apart counted them; a rule with a BYxxx part, a series with RDATEs,
EXDATEs or overrides, a sub-daily rule in a zone and `reject` passed them
uncounted: the tick's `skipped` and the schedule's `counts.skipped` held
only those the span read, and `counts.uncounted` grew by one.

- Those backlogs are now counted by the instants their occurrences bind to,
  without reading them: the calendar expands one repeat of the rule (a day,
  a week or 400 years, as its BY parts repeat) and the count multiplies it;
  a zoned or floating series is counted around the zone's offset changes
  its provider lists; each RDATE, EXDATE and override (THISANDFUTURE too)
  is placed as the series places it; `reject` is counted where no slot near
  the counted stretch falls in a gap or fold. `skipped` and
  `counts.skipped` are those of the whole backlog read at once, and
  `counts.uncounted` stays absent.
- A schedule's `counts.uncounted` from an earlier release stays as it was;
  nothing is recounted.
- A backlog stays uncounted for a zoned or floating series whose provider
  lists no offset changes, a zoned series with an RDATE or EXDATE in another
  zone or utc, a zoned UNTIL beside a moved THISANDFUTURE range, `reject`
  with a slot in a gap or fold near the counted stretch, and a repeat that
  costs more to expand than the schedule's `maxWork`.

## 140. A deferred transaction's first write waits for the thread's other store

Two stores a thread opened over one SQLite file with the Node or Bun driver
wait for each other's commit without holding the thread (§124). A deferred
transaction of one that began while the file was free, beside the other's
transaction that has since taken the write lock, did not: its first write
waited out its busy timeout with the thread held, so the other could not go
on to commit, and was refused `JD2005`.

- That first write now waits for the other's transaction to end, committed or
  rolled back, with the loop turning, and then runs: a collection's or an
  entity's write, `saveChanges`, a relational write, a job's enqueue, in the
  transaction or in one nested in it.
- Measured with two deferred transactions begun together, each writing after a
  turn of the loop, awaiting 50 ms and writing again, under the default busy
  timeout: one was refused at 5,006 ms and the loop stood still 5,007 ms; now
  both commit, at 57 ms and 108 ms, and the longest the loop stood still is
  11 ms.
- A transaction the other one awaits is refused `JD2005` past its busy
  timeout, as a store-level write is, the loop turning and the other named; it
  no longer waits that long twice where its begin already did.
- A transaction that read first is still refused at once: its snapshot is
  stale once the other ends, by a commit or by a deferred one's rollback
  (which releases its savepoint), so a wait would save it only beside an
  immediate transaction that rolls back. The refusal that ends it now names
  the thread's transactions open on the file, and its `retry` begins after
  them.
- A call of a transaction that nobody awaited, still waiting as the
  transaction settles, is refused `JD2070` and writes nothing.
- `store.sync`, `tx.sync`, `tx.sql` and a store-level call on a transaction's
  own synchronous extent answer values, or join one that does, and do not
  wait: what they do beside another store's transaction is in §142. A store
  alone on its file, the worker, pool and process drivers and PostgreSQL are
  unchanged.

## 141. An index on PostgreSQL holds a string of any length

PostgreSQL refuses a B-tree entry past 2,704 bytes, so a long string under an
indexed member was written on SQLite and refused `JD2005` on PostgreSQL. An
index the store creates there over a string the model does not bound now keys
its first 128 characters, and a unique one a digest of a longer string after
them (POSTGRESQL.md). SQLite is as it was.

- A member with an `enum`, a `const`, a `maxLength` of at most 128 or the
  format `date`, `time`, `date-time` or `uuid` keeps the index it had, and so
  do primary and foreign keys.
- A table the release before created opens and answers as it did, and refuses
  what it refused, until `planColumnUpgrade` drops and creates those indexes
  again under their names (MIGRATION-FORMAT §3): plan it and apply it as the
  next link of the chain. It takes the table's locks while it builds them.
- A database rule whose `$exists-row` is keyed by such an indexed member seeks
  the index once `planProgramUpgrade` has replaced its program, which the
  release before installed and the store lists in `earlierPrograms`
  (MIGRATION-FORMAT §3). Plan that link after the one above: between the two
  the probe answers as before and reads the table.
- The release before refuses a table this release created or upgraded, and a
  program it installed (`JD0002`, naming the index or the program).
  POSTGRESQL.md gives the way back for an index, `planProgramUpgrade` with
  `{ spelling: 2 }` for a program.
- SQL a host writes itself over such a column seeks the index by
  `left(<column>, 128)`; one that compares the bare column answers as before
  and reads every row. `ON CONFLICT (<column>)` in such SQL finds no unique
  index: name its keys, or bound the member. A relational document's
  `conflict.target` names the column as before.
- A link between two models that bound such a member differently plans the
  index's drop and create beside its other steps.

## 142. A migration run waits for the thread's stores, and a synchronous write says whose lock it met

With the Node or Bun driver, a `migrate()` run begun while a store of its
thread held the file's write lock in a transaction waited for that lock on
the thread the transaction needed to commit: after 5 seconds with the loop
standing still, it was refused `JD0023`. A write of `store.sync` met the same.

- A run that opens its own connection now waits for the transaction's end with
  the loop turning, each link as it begins, and then runs. So do
  `adoptMigrationHistory`, a run's owner lease and its notice. Past its
  `busyTimeout` it is refused `JD0023` (`class: 'busy'`) as before, naming the
  transaction.
- A write that answers a value (`store.sync`, `tx.sync`, `tx.sql`) is refused
  `JD2005` (`class: 'busy'`, retryable) at once where another store's
  transaction in the thread is known to hold the lock, since it could not end
  while the write waited. It was refused the same, after its busy timeout. A
  lock of another process is waited for as before.
- A borrowed connection, the worker, pool and process drivers and PostgreSQL
  are unchanged.

## Measured costs

Exact identity stores complete canonical documents and model endpoints, so
storage and comparison costs grow with their size. A short fingerprint remains
useful for display; it does not replace this evidence. The migration pen adds <!--fact:bundle.migration-->36,945<!--/fact--> bytes to an otherwise empty
consumer bundle; the DB-client fixture is <!--fact:bundle.db-->1,293,638<!--/fact--> bytes. These are complete measured
fixture sizes, not the incremental price of identity alone.

The following native SQLite workload measures current receipts and repeat
checks. Reproduce both reports from the repository root:

```sh
node --no-warnings=ExperimentalWarning benchmark/migration-identity.js --write
bun benchmark/migration-identity.js --write
npm run docs:derive
```

The instrument records every sample, runtime and source hash. Documentation
derivation refuses stale sources or incomplete evidence. Keep the JSON reports
with the code that produced them.

<!--fact:migration.costs-->

10 SQL-only links; 500 calls per read/repeat loop; medians of 5 fresh-database samples. Every sample preserves exact application, normal-history and identity rows.

| Native runtime / SQLite | Apply all links ms | Status loop ms | No-op apply loop ms | Observation loop ms | Measured at |
|---|---:|---:|---:|---:|---|
| node 24.20.0 / 3.53.4 | 10.259 | 194.757 | 239.804 | 96.347 | 2026-12-12T17:50:14.389Z |
| bun 1.4.4 / 3.53.4 | 14.563 | 149.102 | 172.440 | 69.860 | 2026-12-12T17:50:16.638Z |

| Native runtime | Current document JSON bytes | Legacy-shaped JSON projection bytes | Side rows / key+value UTF-8 bytes | SQLite page growth bytes |
|---|---:|---:|---:|---:|
| node | 2521 | 1311 | 11 / 5147 | 24576 |
| bun | 2521 | 1311 | 11 / 5147 | 24576 |

Ten SQL-only links on a borrowed synchronous in-memory SQLite connection; shadow replay is disabled. Each sample uses a fresh database. Timed loops include result assertions; observations compare complete receipts. All samples are retained, with medians reported. Shared-host elapsed costs are not production latency or a causal comparison with the old protocol. Legacy projection bytes compare JSON serialization only; no legacy document executes. Page growth includes both history tables and application writes, not only receipt payload.

<!--/fact-->

For PostgreSQL logical backup and archived-WAL recovery measurements, see
[PostgreSQL operations](POSTGRESQL.md). Native SQLite crash and backup checks
cover receipt/adoption rollback and publication boundaries; they do not model
power loss or establish application-specific production recovery guarantees.

## 143. The Bun driver waits for a busy file itself, and a notice reaches its wait

SQLite's own busy wait sleeps on a lengthening timer, so a writer among
several processes on one file could lose the lock to the others for seconds.
The Node driver has waited itself since 0.272.0; the Bun driver
now does too (MODEL-FORMAT §4).

- A statement, a transaction's start, a preparation or a cursor's first step
  that a busy file refuses outside a transaction is tried again after 0-2 ms,
  until `busyTimeout` has passed. Inside a transaction, in a script of several
  statements and under a cursor that may write, the engine waits as before.
- A store opened with `notice` reads the migration's notice before such a
  retry, so a write that waited out a link is refused `JD2107` before it
  runs (MODEL-FORMAT §5.4). Until now a Bun store's wait could outlast the
  notice and write after the link.
- `PRAGMA busy_timeout` through the store's connection sets and reads the
  wait as before. SQL run beside the store on the same handle reads `0`
  outside a transaction: the engine waits nothing there.
- A `bun:sqlite` database a caller lends (`adaptBunDatabase`) keeps the
  engine's own wait.
