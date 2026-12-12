# PostgreSQL composition and operational evidence

PostgreSQL and SQLite use the same Store, model/query documents, contract commands,
jobs, live binding and managed replication protocol. The host selects a driver and
supplies database access, scope, authorization, clocks and providers. A backend
selection does not migrate existing application data or replace its policies.

## Qualified capabilities

The required `npm run test:postgres` lane fails without an endpoint and rejects
skipped native cases. CI uses the exact images in
[`matrix.json`](../../../docker/postgres/matrix.json): PostgreSQL 16.15, 17.11 and
18.6, with pg 8.23.0 supplied by the test host. All three durable profiles require
`fsync`, `synchronous_commit` and `full_page_writes` on. The separate extension
fixture has different durability settings; installing extensions adds no native
spatial/vector execution capability to this release.

| Capability | Shared public behavior and native evidence | Boundary |
|---|---|---|
| Managed documents/entities | Common model, query, relation and transaction oracles in [postgres-live.test.js](../../../test/db/postgres-live.test.js) | SQL pushdown only where query semantics agree; residual work remains reported |
| Session ownership | Exact settings restored, missing/inaccessible schema refused, cached-plan failure preserved inside transactions: [session tests](../../../test/db/postgres-session.test.js) | Host provisions schema, roles, TLS and session-affine pool; a Store owns a client until close |
| Bounded execution | Native cursors, finite admission, server deadlines, cancellation settlement: [cursor tests](../../../test/db/postgres-cursor.test.js) | A normalized row/frame limit cannot prevent allocation inside an injected client; buffered compatibility declares weaker bounds |
| Retry, hold limit, lost sessions | Whole-transaction retry after 40001, a Store-level hold limit that rolls back without ending the session, a lost session coded JD2087 instead of an uncaught exception: [retry](../../../test/db/transaction-retry.test.js), [hold](../../../test/db/transaction-hold.test.js) and [loss](../../../test/db/connection-loss.test.js) tests | Retry is explicit and never follows a connection loss; the server-side idle/transaction timeouts stay unset because they end the session |
| A failure to connect | A store, a migration or a notification listener that cannot take a connection answers as before — a refused or lost socket `connection` and retryable, a full pool `JD2091` — and its message, `reason` and fields name no host, port, database or role: [connect-failure tests](../../../test/db/postgres-connect-failure.test.js) | The kept message is the bare code (`connect ECONNREFUSED`, `SQLSTATE 28P01`) or node-postgres's own sentence; the server's words for a refused login are not kept |
| Several sessions per Store | `sessions: N` runs independent transactions and reads at once, each on a session of its own; conflicts settle in the database; capture, jobs and live queries stay exact: [session tests](../../../test/db/postgres-sessions.test.js) | The store's own unit of work runs on the first session, one call at a time; captured writes stay ordered by the capture lock; replication runs on one session |
| Writer lock, isolation, owner | `mode: 'immediate'` loses no update between two Stores, the three isolation levels run and are reported, a lock wait past `lock_timeout` is busy and retryable, one owner per schema and store namespace: [isolation](../../../test/db/postgres-isolation.test.js) and [owner](../../../test/db/postgres-owner.test.js) and [namespace owner](../../../test/db/postgres-namespace-leases.test.js) tests | The writer lock orders immediate transactions only; plain writes lock rows. The owner lock is cooperative and names no holder |
| Relational statements through the Store | `store.relational` and `tx.relational` over the native cursors, the write rules shared with trusted SQL, a failed write inside a transaction contained by its savepoint: [store-bound tests](../../../test/db/relational-store.test.js); a member of a `jsonb`, `json` or `text` column read by `sql.json` as SQLite reads it: [JSON read tests](../../../test/db/relational-json.test.js) | A root native cursor holds the session until released, so other root calls wait for it; `lastInsertRowid` is never reported |
| Physical tables and catalog | Explicit codecs, exact bigint/decimal strings, date/time distinctions, declared layout and rich loss/disposition inventory: [physical tests](../../../test/db/postgres-physical.test.js); a declared index's condition, and the key under each expression term, read back from the catalog and compared as one condition or expression across the server's spellings: [condition tests](../../../test/db/postgres-layout-condition.test.js), [expression term tests](../../../test/db/postgres-layout-expression.test.js) | Arbitrary catalog objects are inventoried, not automatically translated into model intent; a condition or key either side does not read back (a time zone's timestamp with no offset, a function outside the relational vocabulary) is verified by the index's shape alone, and `introspect()` reports the index (`unmapped-index`) |
| Native migrations | Reviewed native catalog artifacts, dependency/sequence preservation, receipts, transaction rollback and separate shadow replay: [migration tests](../../../test/db/postgres-migration.test.js) | Concurrent index creation and unreviewed destructive dependencies refuse; opening never silently changes an existing schema |
| Entity migrations | A scalar moves between its column and the document, a rebuild retypes a member, and a key gains or drops `default: "auto"` (its referencing columns, sequence and rule functions converted by planned steps) with the values SQLite keeps, on 16, 17 and 18: [entity migration tests](../../../test/db/postgres-entity-migration.test.js) | A rebuild of an entity another object depends on refuses at the drop (`JD0023`); a conversion rewrites its table under an exclusive lock, and a session connected before it keeps what it prepared against the old column type |
| Store namespaces | `openStore`, `migrate` and `migrationStatus` with a `namespace` name every object a model owns `<namespace>__<name>` in the store's one schema, as on one SQLite file: two namespaces and the default one hold collections, entities, join tables, indexes, rule programs, change logs and job queues of one name apart, each migrates its own contract-only chain (rebuilds, the blocks that drop a referencing key or give a key a sequence, the rebuilt primary key's name behind the prefix, and database rules added, changed and dropped as a fresh open in the namespace installs them), a duplicate key reports the entity's logical name, a physical layout opens on the table and indexes the host spelled behind the prefix, and a physical baseline receipt and a guarded `table` step are planned in one namespace from its catalog under its logical names and run in any namespace holding the same objects (MIGRATION-FORMAT §6.2): [namespace tests](../../../test/db/postgres-namespaces.test.js) | `dropNamespace` drops a namespace's objects from the schema, its rule programs among them, and refuses where an object outside depends on one ([drop tests](../../../test/db/postgres-namespace-drop.test.js)); `moveIntoNamespace` moves a schema's store into a namespace of another schema of the same database, never writing the source, in one transaction that compares the namespace's catalog with the source's before it commits ([move tests](../../../test/db/postgres-namespace-move.test.js)); a rebuilt table's sequences keep the temporary table's name, as in the default namespace |
| Database rules | Persistence invariants as PL/pgSQL trigger functions (SQLSTATE `23J01`, and `23J02` where a locking probe missed a row the writer may read but not lock, a store write's `JD2099`) under a fixed `search_path = pg_catalog, pg_temp`, with a statement program refusing `TRUNCATE` where deletes are judged, installed by a reviewed migration on a physical layout or with the table on a layout the store owns, and verified field by field through the catalog at open, an open's tables read in one catalog read of the namespace for its collections and one for its entities; one differential oracle with SQLite over refusals, audit rows, revisions, existence probes, store enforcement and fresh and migrated installs; an existence probe reads the target through its key or any index its open verifies, unique or not, and a probe no odd number of `$not`s encloses locks the row it finds — a store rule's and a database rule's program alike — `FOR KEY SHARE` when it matches key columns only and `FOR SHARE` otherwise, and a check it refuses reads its probes once more unlocked; a program an earlier release installed opens, is reported (`store.earlierPrograms`) and is replaced by a reviewed link (`planProgramUpgrade`, `CREATE OR REPLACE FUNCTION`): [invariant tests](../../../test/db/postgres-invariants.test.js), [store-owned rule tests](../../../test/db/postgres-store-owned-rules.test.js), [index probe tests](../../../test/db/index-probes.test.js), [probe lock tests](../../../test/db/probe-locks.test.js), [program spelling tests](../../../test/db/program-spellings.test.js), [program upgrade tests](../../../test/db/program-upgrade.test.js), [row-level security tests](../../../test/db/probe-rls.test.js) | A layout the store owns takes rules over its columns, probes included, and no audit, effect, epoch or document member; a program the releases before the lock installed locks no row, so another transaction may delete or change the row it found and commit beside the probing write, until its reviewed link applies, and every program installed before the unlocked read refuses a row the writer may read but not lock in the rule's name (`JD2096`) rather than `JD2099`, until its link applies; the lock makes a delete of that row, an update of its key and, under `FOR SHARE`, every update of it wait for the probing transaction, needs `UPDATE` on one column of the target, and under row-level security reads through the UPDATE policy, so a writer references only rows it may lock ([MODEL-FORMAT §13.3](MODEL-FORMAT.md#133-store-enforcement)); a refused trusted statement spends its transaction (`JD2088`); `TableTrigger` documents remain SQLite SQL |
| Committed feed | Shared write journal, transactionally locked high-water and finite resume/reset: [capture tests](../../../test/db/postgres-capture.test.js) | Participating managed writers only; arbitrary external SQL, unenrolled trigger effects and physical layouts are outside capture coverage |
| Jobs, flow and outbox | Shared engine, concurrent row-locked claims, leases, fenced checkpoints and atomic business/job writes: [job tests](../../../test/db/postgres-jobs.test.js) | Another database/file is another transaction; external delivery needs durable intent, receipts and reconciliation |
| Live and lexical freshness | Optional `@jarenjs/db/async-live`, bounded resnapshot and the existing lexical ranker: [async tests](../../../test/db/postgres-async-live.test.js) | Not synchronous incremental live or native PostgreSQL full-text ranking; NOTIFY only wakes a durable page reader |
| Managed replication | PostgreSQL ↔ SQLite and PostgreSQL ↔ PostgreSQL, receipts, conflicts, bounded reset, commit uncertainty and process-death recovery: [replication tests](../../../test/db/postgres-replication.test.js); the rows cascading and set-null relations change: [cascade replication tests](../../../test/db/postgres-replication-cascade.test.js) | Native cursors required; physical/external-writer replication, unbounded histories and paged bootstrap remain refused or unscheduled |
| Application composition | Identical app/contract/Store/jobs/feed/live/replication oracle: [backend-app.js](../../../test/consumer/backend-app.js) | Host authorization is checked again on replay; credentials, handles and callbacks stay outside JSON state |
| Operator recovery | Coherent logical backup on all three server versions; archived WAL and named target on 17.11 | Synthetic recovery is not power-loss, fleet failover, provider-side reconciliation or downstream cutover evidence |

The [host contract](HOSTS.md#postgresql-sessions), [physical format](MODEL-FORMAT.md#12-existing-column-layouts),
[migration format](MIGRATION-FORMAT.md), [feed/live contract](LIVE-FORMAT.md),
[jobs contract](JOBS-FORMAT.md) and [replication contract](REPLICATION-FORMAT.md)
define the options, refusal codes and resource owners.

Row order is each engine's own row identity, and for an entity whose key is an
`integer` the two differ: SQLite keeps such rows in key order, because that key
IS its `rowid`, while PostgreSQL keeps them in insertion order through the
separate `rid`. A query, include or graph load without a total order — rows that
tie on every ordering term, or a plain `$.Entity[*]` — answers in that order on
each engine, so order by the key where both must answer alike. A collection, and
a managed entity with any other key, is in insertion order on both.

A collection's document is stored as `jsonb`, which keeps one member per name
and orders the members its own way (shorter names first). A document read back
on PostgreSQL holds the same members and values as on SQLite, but may list them
in another order. Compare parsed values, never the serialized text. On SQLite a
document reads back in the order it was written.

A literal comparison, a bound membership list and a string operator over a
collection member or an entity's document member read the member's typed
extraction alone — the generated column where the member is indexed, else the
`CASE` that column would hold — because that value's own SQL `NULL` already
stands for an absent member, a stored JSON `null` and every other JSON type, so
no `jsonb_typeof` discriminator sits beside it (the dialect declares
`typedExtract`). `$ne` keeps presence through the member's JSON value: a stored
`null` and a value of another type differ, an absent member does not, as the
engine answers. A type test keeps the discriminator — it asks for the type by
name — and so does an external operand's text branch and its difference; an
external's number branch reads the typed extraction alone, beside the
external's own JSON type, which is a constant of the call (below). SQLite's
extraction is untyped, so its `json_type` guards stay.
The discriminator was a `CASE` over three `jsonb_typeof` calls, twice per term,
that every row evaluated beside the typed extraction's own `CASE` and that the
planner's selectivity estimate could not price; where the member is indexed the
typed form is the column itself, which the planner estimates from its statistics.

A member the schema lets hold several scalar kinds (`['number', 'string']`)
has its generated column in its first type, which reads every other kind as
`NULL`, so a comparison of another kind reads the member's typed extraction at
that kind — the `CASE` a column of that kind would hold. Beside each declared
index over one such member the store creates one index per other kind over
exactly that extraction, named `<collection>_<index name>$<kind>`
(`c_by_q$text`; a name past PostgreSQL's 63 bytes is clipped beside a short
hash of it), and the server seeks it for that comparison, a range and a bound
membership list alike; `explain().indexes`, which names the indexes whose
columns a statement spells, does not name it.

Beside a unique index those indexes are unique too, and they stand beside every
shape of it: a composite index has one per combination of the kinds its members
hold other than all their first kinds together (`c_by_qr$text$boolean`), keying
each such member by its extraction at that kind and every other member by its
column; a conditional one carries the declared condition; and a member under a
guarded path step (below) is read under the guard its column is. A unique one
also has one per container kind the union lists (`c_by_q$object`,
`c_by_q$array` beside `c_by_q` over `['number', 'string', 'object',
'array']`), keying the member read as `jsonb` at that kind, whose equality is
the query engine's: an object's members in any order, a number by its value.
Together with the declared index they key every kind the union lists, so a
duplicate of any of them is refused `JD2005` (`class: 'constraint'`) as SQLite
refuses it, and a value of one kind never meets a value of another: `1` and
`'1'` are two keys on both engines, as are `{}` and `[]`. A boolean meets
booleans alone, as the query engine compares it and as SQLite's unique index
keys it. A member whose union lists a container first, or that has no type,
has a `jsonb` column that holds every kind; beside another member it is keyed
by that column. That column, and the `jsonb` column of a member typed `object` or
`array` alone, reads a JSON `null` as SQL `NULL`
(`CASE WHEN jsonb_typeof(…) <> 'null' THEN … END`), as a missing member is, so a
unique index over it stores two documents with `q: null` as SQLite does; a
query over the member reads its `null` out of the document, as before. A table
an earlier release created holds the column that keys a JSON `null` as a value:
it opens and answers as before, refusing a second `null` `JD2005`, until
`planColumnUpgrade` creates the column again (MIGRATION-FORMAT §3). A key PostgreSQL's
B-tree cannot hold — an entry past its size limit, a large container under any
unique index — is refused `JD2005` with the server's message (see below). A non-unique composite or conditional index, and a non-unique one over
a path whose steps the dialect guards, has none, nor one for a container kind.

The statement is the same with or without them: a table an earlier release
created has none, answers as before by reading every row, and refuses a
duplicate of the first kind alone; `planColumnUpgrade` adds them
(MIGRATION-FORMAT §3), and refuses the plan `JD0023` before any step where the
table already holds documents a unique one would refuse, naming them. A link
creates them with the declared index they sit beside, drops them with it or
where the member stops holding the kind, and creates a unique one also beside
a unique index it keeps when it gives the member the kind; beside a non-unique
index it keeps it plans none — a table given the kind so is
`planColumnUpgrade`'s to complete. `introspect()` reads each back as its kind of
the member's union, after the column's type. The `jsonb` column of a member
whose union lists a container first records none of its types: beside an index
over that member alone, `introspect()` reads the scalar kinds of the indexes
beside it back as `['object', 'array', ...those kinds, 'null']` (`c_by_q$text`
beside `c_by_q` over `['array', 'string']` reads back as `['object', 'array',
'string', 'null']`), which plans the same column and indexes, so the model read
back reopens the table; which container comes first, whether the union lists
`null`, and the scalar kinds' order leave no trace in the catalog, and its
`unmapped-type` row says so — but for a path read unguarded through the member
by an index (`$.q[0]`), which says the container is an array: the union then
lists no `object`, which would guard that path. Beside a composite such a member is keyed by its
column, has none, and reads back untyped. A bulk load writes the extra
indexes; a single write's cost is the round trip it already pays.

SQLite indexes a value of any length; PostgreSQL refuses a B-tree entry past
about a third of a page (2,704 bytes on the default 8 KiB page) and any index
row past 8,191 bytes. So an index the store creates over a string the model
does not bound keys the string's first 128 characters, which are in the order
the whole strings are (`COLLATE "C"`), and a string of any length is written on
both engines:

```sql
CREATE INDEX "c_by_s" ON "c" (left("gx_s", 128) NULLS FIRST, "rid")
CREATE UNIQUE INDEX "c_by_k" ON "c" (left("gx_k", 128) NULLS FIRST,
  (CASE WHEN char_length("gx_k") > 128 THEN sha256(<its bytes>) ELSE ''::bytea END))
```

A unique index keys a digest of each such string after its keys, empty where
the string is its own prefix, so two strings that differ past their first 128
characters are two keys, a duplicate of any length is refused `JD2005`, and a
member without a string is no duplicate, as on SQLite. The same holds for a
declared index of any number of members, conditional or not, for an entity's
column and `indexes` entries, for the index beside a declared one over a
member's strings (`c_by_q$text`), for a string before the number in the index
`doubleOrder` creates, and for a declared expression's string. What
the model bounds is keyed whole, as before: a member with an `enum` or a
`const`, a `maxLength` of at most 128, or the format `date`, `time`,
`date-time` or `uuid`. So are a primary key, a foreign key's column, a join
table's and the engine's own tables' keys, a calendar member's key columns,
and an entity's index over a declared expression.

A statement seeks the prefix and answers by the string. An equality reads
`left("gx_s", 128) = left($1, 128) AND (char_length($1) < 128 OR "gx_s" =
$1)`, a literal shorter than 128 characters `left("gx_s", 128) = 'abc'` alone;
a strict comparison seeks with the inclusive one of the prefix; a list, a pair
membership, a join and a rule's `$exists-row` seek each prefix and compare each
string (a table's rules whose probes key a string nothing bounds compare one
the model bounds so too, so `introspect()` reads them back). The planner
estimates both by the index's own statistics. A limited ordering reads the
index in the prefix's order and stops after its window: rows that tie in their
prefix are in order already where that is their whole string, so the statement
answers with the rows whether one of them holds a longer one, and only then
asks again, ordered by the prefix and the string (an Incremental Sort of the
tied rows). A keyset page orders by both. `$min` and `$max` read the prefix's
extreme and the string among its ties. A statement a host writes itself reads
the index by the same expression, `left(<column>, 128)`; a relational
document's `conflict.target` still names a unique member by its column.

What is still refused is a value past the limit under what is keyed whole — a
bounded member whose value is that long all the same (one written past its
schema, or within a `maxLength` a validator counts in graphemes, which may
hold any number of bytes), a primary key, an object or array member — or an index of so many members that their prefixes pass it together:
a character takes up to four bytes, so six of them, or five under a unique
index. The refusal stays `JD2005`, not
retryable, and leads with what it refused: the collection or entity, and for a
B-tree entry the index and the members it keys — `the value is longer than an
entry of index 'byCode' over '$.code' of 'notes' holds on PostgreSQL (at most
2704 bytes)` — followed by the server's message. A row past 8,191 bytes names
no index, since the server names none.

A table an earlier release created keys each string whole, and refuses a long
one: it opens and answers as before, its statements seeking the whole string,
until `planColumnUpgrade` creates those indexes again (MIGRATION-FORMAT §3). A
link whose models bound a member differently, so that an index keys it the
other way, drops the index and creates it again. `introspect()` reads such an
index back as the index the model declares over the member. The catalog holds
no bound, so it reads a member the model bounds back as any string: the model
it reads opens over those indexes as they are, each such member sought by its
whole string, and `planColumnUpgrade` with that model keys it by its prefix. The release before
this one refuses a table this release creates, `JD0002` naming the first index
keyed so; the way back is SQL no link plans: `DROP INDEX` each and create it
again under its name over its whole columns, which the server refuses where a
stored string is too long for it.

PostgreSQL keeps 63 bytes of an identifier. An index the store names after
its table (`<table>_<name>`) that passes them — behind a namespace's prefix
(`tenant__`), behind the `shadow__` of a migration's proof in the store's
own schema, or a long table and index name together — is clipped beside a
short hash of the whole name, and the whole name is recorded as the index's
comment (`jarenjs natural name: …`), which `introspect()` reads back
(MODEL-FORMAT §3). An open, a link run in a namespace, the proof and a move
into a namespace name it alike, so a model that opens in a schema of its own
is proven there and laid in a namespace as it is.

A namespace's prefix counts toward every name of a table and of what is
named after one. A table name that passes 63 bytes with it is refused
`JD0004` at the model member, so a namespace of `n` bytes leaves a table
`61 − n`; a column takes no prefix. The names the store derives from a
table — a key's CHECK, a join table's column index, a kind index, a rule
program — are clipped beside a hash as an index's are; a primary key and a
serial column's sequence take the server's own names. The engine's own
tables keep their whole names behind the prefix, since a store finds them by
those names, so a namespace holds what the tables it names leave: 36 bytes
to keep a migration history (`<namespace>___jaren_migration_identity`), 37
for the job queue (`<namespace>___jaren_job_schedules_due`) or replication,
41 for the change log and 49 for the notice's fence. A longer one is refused
`JD0004` before anything is created: by `openStore` for what that store
holds, before a connection opens, and by `migrate`, `migrationStatus`, an
adoption, the upgrade planners and `moveIntoNamespace` for the history. A
store that holds none of them names no table of the engine's and keeps a
namespace as long as its own tables leave. The proof in the store's own
schema runs behind `shadow__` in place of the namespace's prefix
(`shadow_1__`, … where a relation behind `shadow__` is held), so it names
each object as the model does behind that prefix, apart from every
namespace's.

Indexes in the order a statement reads. A window, a load's `orderBy` and a
keyset page order a member ascending with an empty key first (`NULLS FIRST`),
ties broken by the row identity (a keyset page's by the key), and an ascending
B-tree places NULL last. A non-unique index the store creates over columns a
statement orders bare — a collection's declared index, an entity's index over
a column, a reference or a declared `indexes` entry, conditional or not —
keys each column `NULLS FIRST` (a string the model does not bound by its
prefix, above) and the row identity after them (`CREATE INDEX
"c_by_s" ON "c" ("gx_s" NULLS FIRST, "rid")`): ascending, the statement reads
it forward and stops after its window; descending (`DESC NULLS LAST`) it reads
it backward, the row identity sorted again within one value. A unique index
the store creates over columns, under no condition, keys each column `NULLS
FIRST` alone (`CREATE UNIQUE INDEX "c_by_k" ON "c" ("gx_k" NULLS FIRST)`): the
row identity would key its columns apart, and its key is one row's already, so
the statement reads it in order and sorts by the row identity only the rows
that hold no key (an Incremental Sort), and a window, a load and a keyset page
over a unique member read it and stop. A number member
or column holds the digits a writer spelled and is ordered as the double the
engine holds: its own index, which a comparison seeks, keeps its plain
spelling, and such an ordering is sorted unless the index declares
`doubleOrder` (MODEL-FORMAT §2): beside an index led by a number column, under
no condition, that declares it, the store creates `"<index>$double"`, keying
that double `NULLS FIRST` and the row identity, which an ordering and a
join's or a hop's equality of two number columns read. Beside one led by
another member it keys the index's columns in order, each number column as
its double, each `NULLS FIRST`, and the row identity — `"r_by_scope$double"
ON r ("gx_scopeId" NULLS FIRST, <double of gx_seq> NULLS FIRST, rid)` — so a
page of one scope ordered by its number reads that index in order and stops
after its window (an Incremental Sort over the ties the next term breaks). It is declared because
it is the cost: the respelled index keys the columns it held before and one
more, and costs a write next to nothing more, where the index beside is one
more index every write that sets the member keeps. A unique index under a
condition keeps its plain spelling, and so does an index over a column that
holds no NULL (a composite key's member, ordered with the default placement),
over a calendar member's key columns, a derived column or a declared
expression, and a join table's. A unique index led by a number column keeps
its plain spelling, the digits a writer spelled; one that declares
`doubleOrder` has the index beside over the double, non-unique, as any other
does, so an ordering over a unique number member reads that. An ordering whose leading term places the empty key where such an index
does not — ascending with `$empty: 'greatest'` (`ASC NULLS LAST`), which the
index places first, or descending with it (`DESC NULLS FIRST`), which the index
read backward places last — over a member such an index leads under no
condition (or the double an index beside keys) is read in two branches when it
is limited: a window, a load with `take` and a keyset page read the rows that
hold the key in the index's order (`IS NOT NULL`), then those that hold none
(`IS NULL`), each branch limited to the rows the statement keeps (its limit
and its offset), and sort at most twice that many rows into the statement's
order. An unlimited ordering, and one over a member no such index leads, is
sorted. A table an
earlier release created holds its indexes plain and none beside: it opens and
answers as before, sorting those rows — the open reads which indexes it holds
plain, and a statement over one sends what that release sent, so an ordering
that places the empty key greatest reads the plain index as it did, in one
statement — and `planColumnUpgrade` drops each
index it holds plain where this release keys it so and creates it again, and
creates each one beside that the table lacks (MIGRATION-FORMAT §3).
`introspect()` reads such an index back as the plain index it was declared
as, and an index beside one as its index's `doubleOrder`. An index under one of
those names in another spelling — another key order, another key or read,
unique, or under a condition — is refused `JD0002` at open. The release before
this one refuses a table this release creates, `JD0002` naming the first index
beside it finds (`the database has c_by_n$double, which the model does not
declare`) or, without one, the first index keyed so (`index 'c_by_s' covers
(gx_s, rid) in that order, the model declares (gx_s)`), and a model that
declares `doubleOrder` (`JD0005`, an unknown index member). The way back is SQL
no link plans: in one transaction, `DROP INDEX` each `"<index>$double"`, and
drop each index the store keyed `NULLS FIRST` with the row identity and create
it again under its name over its columns alone (its `pg_get_indexdef` without
` NULLS FIRST` and `, rid`, its condition kept); with `doubleOrder` taken out of
the model, the earlier release opens the store, and this release reopens it as
an earlier release's, which `planColumnUpgrade` respells again.

A path step `#>` could read off the wrong kind of container is guarded. `#>`
takes the element `0` of an array and the key `0` of an object for the one path
step, and the array branch reads any text `strtol` accepts as an index (`00`,
`+1`, `-1`, ` 1`), so `$it.u['0']` also matched an array and `$it.u[0]` also
matched an object, where the query engine and SQLite match one each. A query now
reads such a path from a document wrapped in a `CASE` that requires each
parent to be the container its step means, in a collection and in an entity's
document alike (a predicate, a projected leaf, an ordering, and the ordering
of a graph load or of an included relation); a path with no such step is
written as before. Where the schema leaves the step's container open (no
declared `type`: `items` binds arrays alone and `properties` objects alone, so
the other kind conforms) the generated column, an index expression and a
declared interval's CHECK over the path read the member from the same guarded
document, so a conforming document whose open container is an object keyed `0`
holds nothing at an index step (it neither collides in a unique index with the
array that holds the same element nor reads as a span), as the engine and
SQLite read it. A comparison or an ordering over such a path reads the indexed
column, which reads the member as the guarded document does, so a comparison
seeks its index as it does where the container is declared; a table that holds
the column read without the guard (one an earlier release created, or one
created while the model declared the container) is known at open, and a query
over it reads the guarded document instead until `planColumnUpgrade` rebuilds
the column. The declared interval's exact seek holds the document to the
span's container beside its bound columns. Where the container is declared (`type: 'array'` for
an index step, `type: 'object'` for a digit name) a comparison over the path
reads the column, and a document of the other kind, which the schema forbids,
is still read through the column, its index and the CHECK. An index step off a
declared array is spelled as before. A member name the path text spells as an
index (`'0'`, the document's own `$['0']` included) is read under the object
guard whatever the schema declares: unguarded it is the index's text, which the
catalog reads back as that index, so `introspect()` derived an array where an
object was declared and an interval over it did not reopen. The store's own interval check
reads an index step off an array and a name off an object, on every engine. A
table holds either spelling of such a column, index expression and CHECK, and
of the key of an index beside a unique one over such a path, and opens as it
is: a model that changes how it declares the container plans no change to the
column, the expression or the CHECK, and drops and creates each index beside in
the spelling it reads (one that moves the path between an index step and a name
rebuilds them, the guard naming the kind of step), and a table an earlier release created, which holds the
unguarded definitions, keeps reading an object's key `0` at an index step (and
answers `JD2005` from its CHECK for a bad span there), and keeps a name `'0'`
that `introspect()` reads back as an index (its interval CHECK refused `JD0002`
at the next open), until the link
`planColumnUpgrade` plans from the catalog rebuilds them
([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#upgrading-the-definitions-a-table-holds)),
or its index and interval are dropped by a migration and declared again.

One statement carries at most 128 predicate terms (the dialect's
`maxPredicateTerms`), a leaf predicate being one term but for the one weighed
below, counted over everything the statement holds once the
planner has regrouped: the document's filters, every include filter of a graph
load, the profile's mandatory predicate and every comparison between two
bindings that refines a join (the equality that joins them is merged by the
server and is not counted). A membership list is one leaf
however long it is, so a `$seq`, a same-member `$or` of equalities and a chain
mixing equalities and ranges on two members all stay native, and so does a
conjunction's chain of `$ne` over one member that the statement spells as one
negated list (below), one term however long, and an `$or` of `$and` pairs that
the statement spells as one membership (below), one term however many pairs;
any other `$or` of `$and` pairs counts per leaf, and a comparison of two
member paths decided one family at a time counts a leaf for each family the two
share. An inequality, or any comparison under a `$not`, between a document
member and an external operand counts four, because the server compiles that
leaf several times slower than one against a literal: a chain of 33 of them is
past the bound, while a member in its own column, an unnegated ordering or
equality against an external, and a comparison against a literal count one. A
member's membership in an external list (`'$ids[*]'`), the slowest leaf of all
to compile whatever the list's length, counts sixteen from the document, four in
its own column and eight there under a `$not`: a chain of nine distinct lists is
past the bound. The bound exists because
the planner prices every leaf per row, and a chain whose cost crosses the
server's JIT thresholds is compiled by LLVM, whose passes check for no
interrupt: a cancel, a termination and a `statement_timeout` all wait for that
compile to end before the backend answers. Past the bound a query document runs
in the engine, named `predicate.termBound` in `explain()` (strict mode refuses
it `JD0010`), and a graph load (`JD0032`) or a native mutation (`JD0038`), which
have no engine path, refuse it by name; under a profile the residual is refused
where its fetch is (`JD2007` past `maxRows`, `JD0011` under `refuseFullScan`),
and an asynchronous live registration re-snapshots through `execute()`, so its
snapshot is the engine's answer. The price: a top-level `$and` of more than 128
leaves over a PostgreSQL collection (more than 32 `$ne` against externals on a
document member) runs in the engine, and a `load({ where })`
or native `mutate()` above the bound that ran before is refused. SQLite has no
JIT and sets no bound. A conjunction's `$ne` literals over one member are
spelled as the member's presence and one negated membership list bound as one
value, and its `$ne` against externals over one string column of an entity as
the column's presence and one negated membership in the strings among them
(each external bound once, as its JSON text, in one array: an external of
another type differs from every string, as the engine answers), so the server
compiles one leaf however many there are, and each such chain counts one term.
A profile's mandatory predicate reaches the statement in that spelling too. A
`number` column keeps one comparison per literal (its list would compare a
`numeric`, not the double the column holds), and so do an external operand on
a document member or a number column, a column that reads a NULL as a present
`null`, and a literal the server cannot hold in a list.

An `$or` whose disjuncts are `$and` pairs over an entity's own columns or a
collection's members of one declared type — each comparing them with literals
by `$eq`, `$lt`, `$le`, `$gt` or `$ge`, a string with a string and a number or
integer with a number (a collection's within ±(2^53 − 1)), one of them a
string's equality or, over an entity, the equality of a number column an index
leads under no condition and that holds no key — is spelled, wherever two or more
disjuncts compare alike, as one table-driven membership: each disjunct a row of
the values its comparisons bind (a number's the edges of the decimals that
round to it, as a comparison binds them), every row one JSON array bound as one
value, and the comparisons once, over the row's values, each typed as the
column or the member's typed read it is compared with. The string equality's
column is sought among the rows' values first, through its index where it has
one; without one, the number column's values in some row's interval are found
through its index, one range seek a row, and the column is sought among them.
The membership filters the rows it finds. The server compiles it once however many pairs it holds, and the
planner counts it as one term, so 500 tenant/level pairs stay native, in a
query, a graph load and a profile's mandatory predicate alike. Pairs over a
column a codec maps, a member of several kinds or one a collection holds as
JSON, and pairs with neither equality — a collection's number equality among
them — keep one comparison per leaf.

`explain().budget.estimatedRows` is the planner's own row estimate for a native
plan: `{ rows, source: 'postgresql-planner' }`, where `rows` is the `Plan Rows`
of the top plan node from `EXPLAIN (FORMAT JSON)`. The store runs that as a
statement of its own beside the plain `EXPLAIN` whose prose is `scanNarrative`,
over the same bound values, so `explain()` of a native plan makes one more
round trip. Collection `explain`, entity `explain` and `explainLoad` carry it;
`explainLoad` runs no other statement, so it answers a promise here and stays a
plain value on SQLite. It is an estimate and never a count: the planner prices
the statement from the table's statistics (`ANALYZE`) and errs in either
direction. A range over a member that is not indexed has no statistics to read
and is priced as a default fraction of the table, and an external operand or a
type test (above) keeps the discriminator `CASE`, which it can only price as a
constant. No profile bound reads it. The slot stays `'unavailable'` for a plan
the engine answers (`pushdown: false`, a document past the term bound, a
diverted external), for a statement a slot of which the call left unbound — the
statement `explain()` sends binds NULL there, which the planner prices as no
row — and on SQLite, whose bindings expose no per-statement estimate.

The committed [measurement](../../../benchmark/postgres-membership-result.json)
puts the bound, the regrouping and the estimate to a server at its own JIT
settings, which it reads and never changes. It runs chains of membership terms
of growing length (the plan each gets, the milliseconds it takes and the
engine's own time for the same chain), the same number of terms in pairs that
are one membership and regrouped into one list, the server's account of the native statements, and a small corpus of
statements whose estimates it sets against the rows they return. It pins the
SHA-256 of the planner, the emitter, the query compiler, the PostgreSQL dialect
and its own source, so `npm run docs:check` refuses it once any of them
changes, until it is measured again:

<!--fact:postgres.membership-->

Measured 2026-12-12T12:56:57.464Z: PostgreSQL 17.11 (Debian 17.11-1.pgdg12+2) (jit=on, jit_above_cost=100000, jit_inline_above_cost=500000, jit_optimize_above_cost=500000), Node 24.20.0, pg 8.23.0; 2000 documents in each table, analyzed first; the median of 31 calls after 6 warm-up calls; host load (one-minute average) 4.93 before and 4.94 after, on 16 cores.

One statement carries at most 128 leaf predicates. A chain of `$and` pairs, each the two ends of a range (range pairs), is not regrouped, so every term is a leaf; pairs of a string's equality and a range (equality pairs) are one membership, bound as one value and one leaf; the same number of terms written as equalities on one member and ranges on another (regrouped) becomes one membership list and one bound.

| Chain | Terms | Leaf predicates | Plan | `execute()` ms | The engine alone, ms | Rows |
|---|---:|---:|---|---:|---:|---:|
| range pairs | 50 | 50 | native | 3.40 | 20.10 | 25 |
| range pairs | 100 | 100 | native | 3.39 | 21.53 | 50 |
| range pairs | 200 | 200 | engine, `predicate.termBound` | 37.84 | same route | 100 |
| range pairs | 400 | 400 | engine, `predicate.termBound` | 59.85 | same route | 200 |
| equality pairs | 400 | 1 | native | 3.60 | 36.47 | 200 |
| regrouped | 400 | 2 | native | 4.70 | 51.44 | 200 |

The native statements under `EXPLAIN (ANALYZE)`: the planner priced them at 45.86 to 272.51 against jit_above_cost=100000, the server planned them in 0.12 to 0.51 ms and ran them in 0.46 to 5.53 ms, and its JIT compiled 0 of the 4.

The planner's own estimate, `explain().budget.estimatedRows`, against the rows each statement returns:

| Statement | Estimated rows | Actual rows | Estimate / actual |
|---|---:|---:|---:|
| collection `people`: `$eq` on an indexed member | 200 | 200 | 1.00× |
| collection `items`: 8 unregrouped terms | 4 | 4 | 1.00× |
| collection `items`: 64 unregrouped terms | 32 | 32 | 1.00× |
| collection `items`: 400 regrouped terms | 1332 | 200 | 6.66× |
| entity `Item`: 8 unregrouped terms | 4 | 4 | 1.00× |
| entity `Item`: 64 unregrouped terms | 32 | 32 | 1.00× |
| entity `Item`: 400 regrouped terms | 1000 | 200 | 5.00× |
| `explainLoad` of `Item`: 8 unregrouped terms | 4 | 4 | 1.00× |
| `explainLoad` of `Item`: 64 unregrouped terms | 32 | 32 | 1.00× |
| `explainLoad` of `Item`: 400 regrouped terms | 1000 | 200 | 5.00× |
| collection `people`: an external the call leaves unbound | unavailable | 200 | n/a |
| collection `people`: an external bound to the value | 1 | 200 | 0.005× |

One host, client and server on one machine, one pooled connection beside one administrative one. Each table holds the documents above and was analyzed before the first call. Milliseconds are the median wall-clock time of the calls above, after the warm-up calls: the statement's construction, the round trip, the server's work and the decoding of the rows, with no commit. The engine column runs the same chain with pushdown: false, which fetches the collection and filters it in the engine. The server's JIT settings are its own and are never changed; the server view is EXPLAIN (ANALYZE) of each native statement. An estimate is the planner's own and never a count. No production latency claim.

<!--/fact-->

A physical keyset page compares its continuation as the stored values on
PostgreSQL as on SQLite — integer, bigint (bound as its exact decimal string,
which the server types from the column), text, and a native `uuid` column,
whose order is the code-point order of its lowercase text — and an identity
of NOT NULL terms in one direction compares as one row value
([MODEL-FORMAT §10.5](MODEL-FORMAT.md#105-pagination)), which the key's index
serves as its condition. A text term is the bare column where its collation
is a code-point one of the server's own, in `pg_catalog` (`C`, `POSIX`, `ucs_basic`,
`pg_c_utf8`, or the database default of a libc-provider database collated `C` or
`POSIX`; a collation a user made and named `C` elsewhere is not one) and
`((column)::text COLLATE "C")` otherwise: correct, and served by no index, as
`explainLoad().sql` shows; a builtin- or ICU-provider database default takes
that branch, because the catalog row the open reads carries no locale.
Predicates, join edges and grouping keep `COLLATE "C"` over every text column,
since two code-point columns of different collations compared bare resolve no
collation, and a collection group key an `$orderby` orders is read at its own
kind (`COLLATE "C"` for a string, `numeric` for a number) instead of from the
projected text, so neither the database's collation nor the digits of a number
decide the order. An identity term over a column that holds no NULL (a key,
or a column the catalog declares `NOT NULL`) is spelled with the default null
placement, the order its index provides in either direction, so a page over
the key reads the rows past the row value in index order. A term over a
column that may hold NULL spells the engine's empty-first placement (`ASC
NULLS FIRST`, `DESC NULLS LAST`), which is the order of the indexes the store
creates over such a column (above, "Indexes in the order a statement reads"),
so a window, a load's `orderBy` and a keyset page read it from the index, the
row identity or the key ordering a tie after it; a table an earlier release
created, whose indexes are plain, sorts those rows until `planColumnUpgrade`
respells them. A page past a value of a leading term such an index leads
seeks that index from the value: beside the continuation's comparison, which reads as a filter, it spells
the bound every following row meets in that term (`"s" >= $1`, `<=`
descending), which the index reads as its condition. Where the term's empty
keys follow the value (ascending with them greatest, descending with them
least) the bound holds of the rows that hold the key alone, and the page reads
those from it and the empty ones apart, in two branches (above), the empty
ones ordered by the key alone, which the key's index holds in order — a
descending page as an ascending one: the index read backward places the empty
keys last as the page orders them, but no one bound holds of them beside the
values below the page's, so the branch that holds the key reads the index
backward from the value. A page past
an empty key reads, where the empty keys sort last, the rest of them alone,
and where they sort first the rest of them and then every row that holds the
key, through the index's empty rows first. A text keyset requires the `UTF8` database encoding, read at open — no
per-row byte proof runs here — and refuses `JD0032` naming any other. An
explicit `orderBy` over a uuid column with the `null` NULL policy stays
refused, as every such column is for the typed path. A text, integer, number
or boolean column with that policy (it reads a NULL as a present `null`) is
read natively, as on SQLite: a load orders by it, and a query's predicates,
groupings and aggregates over it run in SQL beside the guards that raise the
engine's `JQ2005` (a `null` group or order key) and `JQ2001` (a `null` a sum,
mean or extreme folds), and a difference from a value holds where it is NULL
(`IS DISTINCT FROM`).

The server types a bound literal from the column it is compared with, so an
integer past an adopted `smallint` or `integer` column's own width
(`qty < 3000000000` on an `integer` column) would be refused while the parameter
is read. A literal outside `smallint`'s range is therefore spelled
`($n)::bigint` against an `integer`-codec column: the btree integer family
compares `int2` and `int4` with `int8`, so the bare column's index still serves
the condition, and the comparison answers as the engine does on every operator,
through `execute`, `load` and `mutate` (`qty < 3000000000` is every present
row, `qty = 3000000000` none). A literal within `smallint` binds as itself. A
statement that addresses a row by its key — a point read (`get`), the row a
store rule reads locked, a tracked update or delete, `mutate({ key })` — spells
the key's parameter `($n)::bigint` against such a key column whatever the key,
so a key past the column's width (`get(3000000000)` on an `integer` key) names
no row, as the engine answers, and the primary key's index serves every key. A
fraction, an infinity and a magnitude past 64 bits are folded at plan time
([MODEL-FORMAT §10.1](MODEL-FORMAT.md#101-entity-query-documents)), and a membership list compares as
`numeric` whatever the column's width.

A duplicate key is the violation of the table's primary-key constraint under
the name the catalog gives it, read when the store opens: by the table probe for
a table the store owns (again after it creates the table, since the server
numbers a key name another relation holds), and from the catalog rows the open
already reads for a physical entity. A partitioned table keeps its rows in
partitions that each carry a key constraint of their own, and the server names
the partition's when it finds a key twice: the open reads the constraint of the
table and of every partition below it in the store's schema, so a partition
attached while the store is open reports `JD2005` naming its own until the next
open. A table renamed by a migration, an adopted
table whose key has any name and a table with a unique member called `pkey1`
therefore answer `JD2001` for a duplicate key and `JD2005` naming the member
for a duplicate member. A write that collides on its key and on another unique
member is `JD2001` too: the server checks the oldest index of a table first,
and the store creates the key's index first. One difference remains, on a table
the store adopted rather than created: where a unique index is older than the
primary key, the server reports that index first, and a write colliding on both
reads `JD2005` naming it. A PostgreSQL failure aborts its transaction, so the
store never reads the key after one; on SQLite it does, after a unique failure
that does not name the key.

A number group key or distinct leaf (a member that may hold a string beside
its numbers as well, whose number is keyed by the text of its double), a number
an `$orderby` orders by, and an
entity's `number` or `integer` column or number member a query's `$orderby`, a
load's `orderBy`, its keyset continuation and an include's `orderBy` order by,
is read as the double the engine holds — other than a column holding a key (an
`integer` key, a database-allocated one, a reference to one, a join table's
sides), which is read bare and keeps its index: the `numeric` cast to `double precision`,
so a number a foreign writer or trusted SQL stored with more digits than a
double holds (`1.0000000000000001`, `1152921504606846976` for 2^60), or two
spellings of one denormal, is one key with the store's own spelling, and ties
with it in an ordering, where the next term decides, as in the engine. The cast
raises past the double range, so a number at or past the midpoint between the
largest double and 2^1024 reads as the infinity and one at or below 2^-1075
(half the least double) as a signed zero, which is what `JSON.parse` reads.
That read is a `CASE` over the member and costs every number grouping and
ordering more than the bare `numeric` did.

A number member, or an entity's `number` or `integer` column, compared with a
number — a literal, an external, a list's item, a profile predicate's — is
compared with the interval of decimals that round to that number's double, so
a document another writer spelled by other digits (`1152921504606846976` for
2^60, `5.00000000000000000001`, `1e-400` or `-0` for 0) is kept where the
engine keeps it ([ARCHITECTURE](../ARCHITECTURE.md), "A number past 2^53 is
compared as the double it is"). A literal binds the interval's edges as
`numeric` literals, so an indexed member's comparison is a range over its
column (an equality two bounds) and seeks. An external binds the same edges as
`numeric` parameters beside a test of its JSON type, which the server folds as
the call binds: the branch of the other kind drops out, and an indexed member's
comparison with a number external is the same range and seeks. A list over an
indexed member or an entity column finds the values in its intervals through
the column's index and seeks too; an external list's number branch is the
column `= ANY` of those values, its text branch the column `= ANY` of the
list's strings, and each branch stands beside whether the list holds an item of
its kind, so the branch of a kind the list does not hold folds away: a list of
numbers over a number member and a list of strings over a string member seek
the member's index. A member of several types, whose column keys one kind and
the index beside it another, seeks each kind's index — the number branch finds
its intervals through the read the index beside the column keys — so a list
holding both kinds seeks both. A member of one type compared with a list
holding both kinds seeks its index for both too: the other kind's branch reads
the member from the document, since a store that validates nothing may hold
that kind there, and stands beside the member's column read NULL, which is what
the column holds for a document of that kind, so the index finds those rows
and the branch reads only them. A document without the member, or with a
`null` there, is such a row too, so over a member most documents lack that
branch reads most of the table. A store that validates its writes has no such
branch: the schema keeps the member to its own kind, so a literal of the other
kind is dropped from the list (one alone equals no document) and an external's
list is tested at the member's kind alone. A list over any other member reads the member as the double, as an
ordering does, and costs a membership more than the bare `numeric` did. Two
numbers compared with each other — two members, an entity's two columns, a
join's or a hop's columns — are read as the doubles, so they cost the `CASE`
over each where the bare `numeric`s compared; a join or a hop's equality over
two number columns bounds each by the other beside the doubles' equality, so
either column's index still finds the other's rows, and the index beside a
number column's own that keys its double (above, declared by `doubleOrder`)
serves the doubles' equality itself, which the planner estimates from that
index's statistics and seeks per outer row; without it — an index that does
not declare it, or a table an earlier release created, until
`planColumnUpgrade` adds it — the planner, which cannot estimate the
bounds, may hash or merge on the doubles instead of seeking. Two key columns (a key and a reference to one) compare exactly. A
number column joined to a key column, or correlated with one in a hop, compares
the key exactly with the shortest decimal of the column's double (its
`double precision` text, the digits the store writes a key by), an equality on
the key that its index serves and a hash join can hash, beside a range of the
column around the key that the column's own index serves; that text is the
shortest round trip only at PostgreSQL's default `extra_float_digits` (1),
which every `double precision` the driver reads relies on too, and so does a
key's CHECK (below): a session at `extra_float_digits` 0 or below cannot
write or update a row whose fractional key needs 16 or 17 digits
(`0.30000000000000004`), and `planColumnUpgrade` run there names such rows as
spelled otherwise, while an integer key is unaffected. A literal
infinity (`$lt: ['$it.n', Infinity]`, a JavaScript host's), alone or in a
literal list, compares with the decimals at and past the one that rounds to it,
as an external infinity does.

A `numeric` column holds `NaN`, which the JSON number model does not, and
which PostgreSQL orders above every number and equals to itself where the engine
refuses the row. Every `numeric` column of an entity or a join table the store
creates — a mapped number or integer member, an epoch, a key and a column
referencing one — carries `CHECK (col <> 'NaN')` (a column with an enum keeps
the enum's CHECK, which admits none), so another writer's `UPDATE … SET n =
'NaN'` fails `23514` and every comparison and order of the column answers as the
engine; `introspect()` reads that CHECK as the store's own. The CHECK costs a
write nothing measurable and a read nothing, where a guard in each statement
would read every row of the table. A collection's generated column computes
from its document, whose `jsonb` holds no `NaN` (a `NaN` numeric becomes the
JSON string `"NaN"`). A table an earlier release created has no such CHECK: it
opens and answers as before, `planColumnUpgrade` adds it (refused `JD0023`
naming the rows while one holds a `NaN`, MIGRATION-FORMAT §3), and until then a
row read with a `NaN` is refused `JD2003` naming the column, by the engine's read
and by every statement that returns the column, while a statement that compares
or orders the column without returning it reads PostgreSQL's `NaN` and answers
where the engine refuses. A table the store maps but did not create (a physical
mapping, MODEL-FORMAT §12) is the application's to alter: its open reads which
mapped columns a validated CHECK guards — `col <> 'NaN'` over `numeric`, `double
precision` or `real`, or an enum of finite numbers; one added `NOT VALID` guards
nothing until it is validated — and refuses none, since the mapping answers as
the engine for every row that holds a number. Over an unguarded `double
precision` (`number`) or `numeric` (`decimal`) column the answer above is the
mapping's loss: a native `$where` or `$orderby` over a `number` column, and a
relational `where` over either, reads another writer's `NaN`. `introspect()`
reports every unguarded number column of an entity or a join table, an earlier
release's and another writer's alike, as an `unguarded-number` row whose `sql`
is the statement that guards it, the table named in the driver's schema
(`ALTER TABLE "<schema>"."<table>" ADD CHECK ("<column>" <> 'NaN')`, the link
`planColumnUpgrade` plans on the store's own); once it has run, the next open
reads the column as guarded and the row is gone. A `kind: "view"` layout holds
no CHECK, so its number columns stay unguarded and the CHECK belongs on the
table under it.
An entity's key the caller writes (an `integer` key without `default:
'auto'`, a `number` key), and a column referencing one (a join table's two
among them, and a reference no property declares, which has its foreign key
too), is a `numeric`, where another writer could spell a key by digits the
engine reads otherwise (`6.00000000000000000001` reads as 6). Beside its
`NaN` CHECK, each such column of a table the store creates carries
`CONSTRAINT "<table>_<column>_jaren_key" CHECK (CASE WHEN abs(k) >=
9007199254740992 OR k = trunc(k) THEN true WHEN abs(k) < 5 * power(10::numeric,
-324) THEN false ELSE k = k::float8::text::numeric END)` (a name longer than
the server's 63 bytes is the table clipped beside a short hash): an integer
below 2^53 in magnitude is a double exactly, a fraction is held only by its
double's shortest digits (the text the store writes), and a nonzero value
below the least double (`1e-400`) is refused. Another writer's `UPDATE … SET
pid = 6.00000000000000000001` fails `23514`, and a statement of the store's own
that would write such a key (a relational `set` of `pid + 1e-20`) is refused
`JD2005` with `class: 'constraint'`. Such a key compares exactly in every
shape — with a literal and a literal list, with another column in a join, a
hop's correlation or one row, in an ordering, a load's include and a page's
keyset continuation — which is the engine's comparison of the doubles and what
the key's index serves: a lookup is an equality over the index, and a join of
every row hashes. The CHECK leaves the digits of a value at or past 2^53 the
writer's own: JavaScript writes such an integer by digits PostgreSQL's
shortest text of the double does not always share (`999359725292056000`
against `9.993597252920561e+17`), so constraining them would refuse the
store's own writes. A literal or a literal list holding a number at or past
2^53, and an external list (which may hold one), therefore compare by the
interval of decimals that round to each number, through the key's index,
while a pair and an ordering compare such a key exactly, so there a key
another writer spelled by other digits is dropped where the engine keeps it. `NaN` and the infinities pass this CHECK (the `NaN` CHECK refuses `NaN`).
Its fraction arm reads the `float8` text (see `extra_float_digits` above).

The open reads the key CHECK by its expression, under any name: an earlier
release's is unnamed (the server named it `<table>_<column>_check1`), and
`introspect()` reads either as the store's own. A key that gains `default:
'auto'` becomes a `bigint` (and each column referencing it too), whose CHECK
the migration drops by its name; one that loses it becomes a `numeric` again
and gets both CHECKs back — the `NaN` CHECK where the column holds none (a
table created allocated has neither), the key CHECK dropped by its name and
added again — so no route leaves a `numeric` key without the CHECK. The
server rewrites a CHECK it keeps across a change of the column's type, and an
earlier release's key CHECK kept so (unnamed, so not dropped) reads `trunc`
over the double: it refuses nothing over the `bigint`, which `introspect()`
reads silently, and over the `numeric` again it no longer holds the key to its
double's digits (`6.00000000000000000001` passes it), which `introspect()`
reports as `unmapped-constraint` and `planColumnUpgrade` drops — and so does
a renamed table's, still named after its old name, and every key CHECK of a
table an allocation link an earlier release planned released, which has none
until `planColumnUpgrade` adds it. A table an
earlier release created without the CHECK, or holding only that rewrite, has
its open read which key columns the catalog holds the CHECK on, validated, and
a column without it compares as every other number column does: with a
literal, a literal list or an external list (in a query, a hop's filter or a
load's `where`) by the interval of decimals that round to the number's double,
which its index still serves (a lookup is a range of two edges over the
index), and with another column — a join, a hop's correlation, two references
in one row — and in a query's ordering, a load's `orderBy` and an include's
`orderBy` as the doubles the engine holds, tied by the row identity, so a
row another writer re-keyed by other digits is kept and ordered where the
engine keeps and orders it (such a load is sorted, not read in the key's index
order). A page's keyset orders such a key by its digits, bare, through its
index: rounding to a double never reverses two decimals, so that is the
double's order with the digits as its unique tie-break, and the continuation
of a row whose number does not spell its stored digits carries the digits as
a string (`"key": "5.99999999999999999999"`, the order key alike), so the next
page resumes past that row alone and every row is paged once; a continuation
carrying the number resumes past every key that rounds to it, as it always
did. A load's scalar `after` positions no row among the keys that round to its
number, and a page of it can step past a row another writer re-keyed. The
table reads so until `planColumnUpgrade` adds the CHECK (refused `JD0023` naming the rows
another writer spelled otherwise, with the statement that re-spells them,
MIGRATION-FORMAT §3); the next open reads the column as exact. A physical
mapping declares no `numeric` key (a key's codec is `text`, `integer`, `bigint`
or `uuid`, and an `integer` codec over a `numeric` column is `JD0002`), so its
keys compare exactly. A key the database allocates is a `bigserial` (a column
referencing it a `bigint`), which holds integers alone: it carries no such
CHECK and keeps the exact comparison, and so does a key the model leaves to
the caller in a table a database created while the model allocated it, which
the open reads as `bigint`.

A CHECK the model does not declare — one an operator added by hand, or
another writer's — is not refused at open on PostgreSQL, which keeps each
CHECK apart from the table and verifies the ones the model declares (a
declared interval's, a temporal member's); only a collection that declares
an interval or a temporal member refuses every other CHECK at open
(`JD0002`), and an entity that declares a temporal member refuses a
`<name>_temporal` CHECK none of its members declares. It still governs writes, which it refuses `JD2005` with `class:
'constraint'`, and the store's `introspect()` reports it as
`unmapped-constraint`, on a collection, an entity and a join table alike,
whatever it spells — one that reads as an enum over an entity column or an
interval over a collection is a line too, not a declaration of the derived
model ([MODEL-FORMAT](MODEL-FORMAT.md) §1) — while the CHECKs the store
gives its own tables (the `NaN` CHECK, the key CHECK, an enum's, an
interval's) are none of them. SQLite keeps a table's CHECKs in its CREATE
text, which its open compares whole, so there the same table is `JD0002` at
open (and `jaren-db plan --store` names the CREATE text that differs), and
`introspectModel` over the database, which has no model, reports the CHECK
as PostgreSQL's store does, except one that spells an enum or an interval,
which it reads as that declaration.

A collection member the schema types `number` or `integer` is read typed: its
generated column, and the `CASE` a statement reads an unindexed one by, hold a
value of another JSON type — a string, a boolean, an object, an array, or a
`null` the schema does not admit — as NULL, the empty member. Such a document
reaches the table through the store's own `put` on a store opened without a
`compileSchema` hook ([MODEL-FORMAT](MODEL-FORMAT.md), "Without a hook, writes
are unvalidated"), or through another writer. A comparison of the member with a
literal, an external or a list answers as the engine; an ordering, a group key,
an aggregate (`$min`, `$max`, and an `integer` member's `$sum` and `$avg`), a
comparison of the member with another member, and the value a grouping
projects read the NULL where the engine
refuses (`JQ2005`, `JQ2001`), orders the values or answers the value itself: an
ordering puts the document among the empty members, and a stored `"x"` groups
as the string `"null"`. A unique index over a member of several kinds keys
the kinds its schema lists, so two documents holding one value of a kind it
does not list (`q: true` twice under `["number", "string"]`, or the same
object or array) are both stored and a seek for that value answers both, where
SQLite's index refuses the second `JD2005`; a listed kind is refused alike on
both. This is the store's documented loss — native and
residual answers agree only over documents that conform to the schema
([ARCHITECTURE](../ARCHITECTURE.md), "Two documented preconditions"). SQLite
stops elsewhere: its STRICT generated column refuses the write of a text, an
object or an array in an indexed `number` or `integer` member (`JD2005`, class
`constraint`) but stores `true` as 1 and the text `"5"` as 5 there, and refuses
nothing in an unindexed member, whose projected value and aggregates read the
text `"x"` as `"0"` and `0`. Neither refusal is made here: one at the write would refuse
documents a store without the hook keeps and compares right, and one in the
statement would read every row a `$max` over an indexed member now finds by
its index alone.

An entity's `integer` and `number` columns are `numeric`, which holds an
integer past 2^53 exactly. An `integer` member read from its column is refused
`JD2003` (class `data`, the reason SQLite's refusal of an integer its driver
cannot hand over carries) when the JavaScript number it reads as would round
it: the number is neither the stored integer nor spelled by its digits, as
`9007199254740993` written by trusted SQL is — kept with a scale too
(`9007199254740993.0`, which a retype from text leaves), since the digits
before the point are the integer. Every integer within
±(2^53 − 1), every integer a double holds exactly and every integer a
JavaScript number wrote (2^60 is stored as `1152921504606847000`) reads as the
number, so the store's own data reads as before. SQLite holds the exact
integer and refuses one a double does not hold, so the store's own data reads
back alike on both engines. A `number`
member reads the double nearest to its column's value, as SQLite's `REAL`
column holds it, and so does a `numeric` a statement computes (an aggregate, a
cast of a document member), as the engine reads the member it comes from. The
driver tells a stored value from a computed one by the table the server names
for a result column; a client that names none reads every `numeric` as the
nearest double. The refusal is made where a row is read whole (`get`, `load`,
`page`, a query that returns the entity) and where a native statement projects
the `integer` member (`$return: '$it.v'`, or a constructor of it), and where a
graph load includes the entity (`load({ include })`): an included child's
columns cross inside JSON, whose numbers the client would read already
rounded, so such an integer crosses there as its digits and is held to the
same rule. Change capture records the documents the store read whole or wrote,
and so never carries one.

## A first open of a large model

The open that creates a model's tables creates every missing table, with its
indexes and rule programs, in one transaction, so an open that fails leaves no
table of the model behind. PostgreSQL holds a lock on each relation that
transaction creates until it commits, in a lock table shared by the server and
sized by `max_locks_per_transaction` times the connections it allows
(`max_connections` plus `max_prepared_transactions`). A model whose relations
outgrow it is refused at that first open with `JD0002` (SQLSTATE `53200`,
out of shared memory), class `full`, under a reason that names the setting the
server's hint names (`the server's lock table is full, which
max_locks_per_transaction sizes`), the create rolled back whole; how many tables fit
depends on that setting and on the indexes and programs each table holds. Raise
`max_locks_per_transaction` (it takes a server restart) before the first open
of such a model; the create stays one transaction.

A writable open that adds a declared index to an existing collection's table
([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#adding-an-index-to-a-live-table))
adds its `STORED` generated column, which rewrites the table under an
`ACCESS EXCLUSIVE` lock, and builds the index, in the same transaction and
under the same `lock_timeout` and statement timeout: every reader and writer of
the table waits for it. A large table takes the change through a link run in a
maintenance window instead.

An entity's table holds the columns already, so a writable open that adds a
declared index to it runs `CREATE INDEX` alone, which takes a `SHARE` lock:
readers go on, writers of the table wait until the open's transaction commits,
under the same timeouts. `CREATE INDEX CONCURRENTLY` cannot run inside a
transaction block, and the open verifies the table, creates the index and
verifies it again in one transaction so that a refusal leaves the table as it
was; a host that cannot hold the table's writers that long builds the index
`CONCURRENTLY` itself first, under the name and over the columns the model
gives it (`<Entity>_<member>`, `<Entity>_<index>`), and the open verifies it and
adds nothing. `migrate` records the link that plans an index the open added
without running its steps
([MIGRATION-FORMAT §3](MIGRATION-FORMAT.md#adding-an-index-to-a-live-table)).

## The writer lock and the lock family

`store.transaction(fn, { mode: 'immediate' })` runs `BEGIN`, then takes the
store's writer lock — `SELECT pg_catalog.pg_advisory_xact_lock(1246907984, …)`
keyed by the current schema's OID — and only then runs the body. Two
immediate transactions on two Stores of one schema therefore run one after
the other, and a read-then-write body cannot lose an update to the other:

- at `read committed`, the server default, every statement reads a fresh
  snapshot, so the body that waited reads the commit it waited for — two
  concurrent increments of `n = 0` leave `2`, with no retry;
- at `repeatable read` and `serializable` the snapshot is taken by the lock
  statement itself, before the wait, so the waiter reads the old value and
  its write fails 40001 — busy and retryable, which `retry` absorbs.

A deferred transaction takes no writer lock, and at `read committed` a body
that reads a document and then writes it back can overwrite a commit that
landed between its read and its write. Both transactions commit, and no error
is raised. On SQLite the second writer is refused `JD2005` instead, busy and
retryable. A collection's `patch`, and a `put` with `expect`, read their row
`FOR UPDATE` and lose nothing. A body of your own that reads and then
writes runs with `mode: 'immediate'`, or asks `isolation: 'repeatable read'`
with `retry`; SQLite accepts both.

The lock is advisory: it orders immediate transactions among themselves
only. A plain collection write, a keyed write's convergence, a relational
write or a deferred transaction takes the row locks it needs and never
waits for it, so no plain write serializes every writer. A wait is bounded
by the session's `lock_timeout` (the driver's `lockTimeoutMs`, 5 seconds by
default): past it the wait fails 55P03, which is `JD2005`, busy and
retryable, and the refused transaction is rolled back before the session
serves anything else. The wait is not counted against `holdTimeoutMs`,
whose clock starts when the body does.

`isolation` (MODEL-FORMAT §5.1) is a floor. A transaction that asks for no
level runs a plain `BEGIN` at the session's `default_transaction_isolation`,
read at open (`capabilities.postgres.defaultIsolation`); one that asks runs
`BEGIN ISOLATION LEVEL …` at that level, or at the session's own when an
operator raised it higher, and `tx.isolation` reports the level that ran.

Every advisory lock the store takes is a class of one family (`0x4A524E__`,
the first key) and is keyed by the session's current schema (the second
key) — the store's own, once the driver has set its search path. The writer
and owner locks key the schema by its OID (looked up by exact name, shifted
into `int4`), which no two schemas share. The migration, capture and jobs
locks key it by `pg_catalog.hashtext(current_schema())`, as stores of earlier
releases do: two releases migrating one schema must meet on one lock, so those
keys stay as they are, and a 32-bit hash two schema names can share makes two
such schemas wait for each other there — a wait, never a wrong answer:

| Class | Lock | Held for | Taken |
|---|---|---|---|
| `1246907982` | migration | the transaction | by a native migration run, before it reads its receipts |
| `1246907983` | capture | the transaction | by a captured write, before the journal allocates its high-water |
| `1246907984` | writer | the transaction | by `mode: 'immediate'`, before the body runs |
| `1246907985` | owner | the store's session | by `openStore(model, { owner })`, until `close()` or the session ends; shared by each namespace's own owner beside its own lock |
| `1246907986` | namespaceOwner | the store's session | by `openStore(model, { namespace, owner: { scope: 'namespace' } })`, until `close()` or the session ends |
| `1246907990` | jobs | the transaction | by the job queue's catalog initialization, and by the first schedule's table creation ([JOBS-FORMAT §11](JOBS-FORMAT.md#11-recurring-schedules)) |
| `1246907991` | fence | the transaction | shared by each transaction of a store opened with `notice`, as it reads the migration notice; exclusive by each link of a run that gives notice, after the migration lock ([MODEL-FORMAT §5.4](MODEL-FORMAT.md#54-the-migration-notice)) |

Two classes never contend, and two schemas never contend for the writer or
the owner lock. An immediate
transaction on a capturing Store takes the writer lock first and the
capture lock right after it, as its capture scope opens; nothing takes
them the other way round, so the two cannot deadlock. The fence lock is keyed by the hash
of the schema's OID and the fence table's name, so each store namespace has
its own. A store's transaction takes it shared after the writer lock (when it
takes that), and a link exclusive after the writer and migration locks: the
writer lock comes first on both sides. The owner lock is session-scoped: it is
taken with `pg_try_advisory_lock` at open (a held lock refuses `JD2061`),
and released explicitly at `close()` — before the driver restores the
session's search path and returns it to its pool, which a session lock
would otherwise outlive — or by the server when the session ends; a
session whose release could not run is destroyed rather than pooled. An
adopted Store takes it too: it needs no table. A host-held Store with
`owner: { held: true, id, check: 'lease' }` takes no lock but reads this one
in `pg_locks` before each call, and runs only while the backend that held it
at open still does ([HOSTS.md](HOSTS.md#the-owner-lease)).

A store namespace can have an owner lock of its own: an owner opened with
`scope: 'namespace'` takes the `namespaceOwner` class, its second key
`pg_catalog.hashtext(<schema OID> || ':' || <namespace>)`, so owners of
several namespaces of one schema hold at once and one namespace in two
schemas has two owners. An owner without `scope` takes the `owner` class
and the schema's OID key it always had, whatever its store's namespace. Two
namespaces whose keys share a 32-bit hash refuse each other's owner — a
refusal, never two owners of one namespace. The two exclude each other: a
namespace's owner takes the `owner` lock shared beside its own (and gives
it back if its own is refused), and the schema's owner takes it exclusive,
so each refuses the other while namespaces' owners never wait on one
another; an earlier release's owner, which takes it exclusive, meets them
the same way. A refused namespace owner's `namespace` names its namespace
where its own lock refused it, and is absent where the schema's lock did. A
checked held Store of a namespace reads that namespace's lock, or where no
session holds it, the schema's; an earlier release's checked held Store
does not filter the lock's mode, so it may take a namespace owner's shared
hold for the schema's owner — every process on the schema must run this
release or a later one before any opens with `scope: 'namespace'`.
`liveLeases({ driver })` answers which locks are held, the schema's (as
`namespace: null`) and each namespace's the schema holds a table of; a
namespace's lock taken before its first table is found by `dropNamespace`,
`moveIntoNamespace` and `transferStore`, which look the namespace's key up
themselves.

## Several sessions per Store

A Store holds one session unless it is opened with `sessions: N`
([MODEL-FORMAT §5.1](MODEL-FORMAT.md#51-transaction-ownership)). On one session
every root call and transaction waits its turn behind the one in progress, so a
server answering many users from one process runs their commits one after
another. With N sessions each root call or transaction checks out a session of
its own and the server works on N of them together: conflicts between them are
the database's (a serialization failure or deadlock is busy and retryable, and
immediate transactions take the writer lock in turn). The store's own unit of
work stays on the first session, one call at a time, every transaction has its
own, and a paused cursor holds one session rather than the store. On a store
with capture, every transaction — a root write included, and a transaction that
only reads — takes capture's allocation lock when it begins and holds it to its
end, so they run one at a time; root reads, which open no transaction, gain the
concurrency. Replication runs on one session.

A failure to take a connection names no part of the server's address. The
address reaches a Store from its host's configuration, and a failure's text
goes to logs where that configuration does not. What a failed `connect()`
keeps is what classifies it: the bare code (a socket errno such as
`ECONNREFUSED`, or a SQLSTATE such as `28P01` for a refused password and
`3D000` for an unknown database), `errno` and `syscall`, and node-postgres's
own sentences ("Connection terminated due to connection timeout", and "timeout
exceeded when trying to connect" for a pool past its deadline). The host,
port, database and role in node-postgres's message are dropped, and so is its
error as the cause. `connectFailure(error)` from `@jarenjs/db` applies the same
rule for a host that reports its own connection failures.

A Store opened without `owner` takes a lost session again from the driver's
source, on one session or several: the next call that starts work outside a
transaction runs on a fresh session, set up as the first was (its timeouts, a
read-only open's default, the schema's search path), and the dead one goes back
to the pool destroyed before the fresh one is taken. The call that met the loss
keeps its `JD2087` and its `retryable`; a transaction the loss ended answers
`JD2087` to each statement its body issues until it settles, so none of them
runs on the fresh session in autocommit; a cursor opened on the dead session
does not move to the fresh one. A fresh session the source cannot give in the
acquisition deadline answers `JD2087`, retryable, naming no part of the
server's address, and the next call asks again. A loss while the Store is idle
reaches the host as nothing: its next call runs. Session state a host set
itself through trusted SQL — a `SET`, a temporary table, a session lock — does
not come back with the fresh session.

A Store opened with `owner` is never given a fresh session: its owner lock
ended with the session that held it (on several sessions, the first). The call
that met the loss answers `JD2087`; every later call refuses `JD2061`, not
retryable, on its other sessions too, and the owner's `onLost` is told once,
as soon as the driver hears the session end — with no call made, when the
server ended it — so a host holding one Store per tenant closes and opens the
one that lost it before a request fails. None of this authorizes replaying an
uncertain write or reusing an old transaction handle.

The committed [measurement](../../../benchmark/postgres-sessions-result.json)
compares one Store on N sessions with N Stores of one session each; the last
column is what being one Store costs (below 1×) or gains (above):

<!--fact:postgres.sessions-->

Measured 2026-12-12T12:56:45.317Z: PostgreSQL 17.11 (Debian 17.11-1.pgdg12+2) (fsync=on, synchronous_commit=on, full_page_writes=on), Node 24.20.0, pg 8.23.0; 8 clients at once, each 40 one-document write transactions on keys of its own; the median of 5 rounds, each measuring every shape once.

| N | One store on N sessions, tx/s | N stores of one session, tx/s | One store over N stores |
|---:|---:|---:|---:|
| 1 | 1119 | 1113 | 1.01× |
| 2 | 2113 | 2333 | 0.91× |
| 4 | 3412 | 3743 | 0.91× |
| 8 | 5526 | 5791 | 0.95× |

One transaction with nothing beside it: 0.857 ms on a store of one session, 0.963 ms through the router of a store on two (12.4%). A store on one session has no router.

One host, client and server on one machine; each client a run of one-document transactions on keys of its own (no conflicts), every commit durable, so it waits on a disk the host shares with whatever else runs there. A store on one session runs them in turn; several sessions and separate stores let the server work on them together. No production throughput claim.

<!--/fact-->

## Draft a SQLite table for PostgreSQL

A model whose entities have column layouts (MODEL-FORMAT §12) runs on
PostgreSQL over tables the host creates, and every link that changes them
needs a twin (MIGRATION-FORMAT §6.4). `draftPostgresTable` drafts the DDL of a
table definition, the one `planTable` writes for SQLite, as a start for that
review:

```js
import { draftPostgresTable } from '@jarenjs/db/postgres';
const draft = draftPostgresTable(suppliers, { codecs: { profile: 'json' } });
// draft.statements: CREATE TABLE, then each CREATE INDEX
// draft.foreignKeys: ALTER TABLE … ADD CONSTRAINT, once every table exists
// draft.review: [{ at, kind: 'omitted' | 'note', reason }]; draft.complete
```

- Each column takes the type its SQLite type's codec verifies against:
  `INTEGER` as `bigint`, `REAL` as `double precision`, `TEXT` as `text`, `BLOB`
  as `bytea`, `NUMERIC` as `numeric`. `codecs` names a column's codec where it
  is another (`json` as `jsonb`, `boolean`, `date`, `uuid`, …). A type that
  differs from SQLite's is a `note`.
- Text takes `COLLATE "C"`, which compares and orders by bytes as SQLite's
  `BINARY` does, whatever the database's collation.
- Keys, `NOT NULL`, defaults, checks, unique constraints, foreign keys and
  indexes are written through PostgreSQL's relational rendering. A declared
  `identity` key is `GENERATED BY DEFAULT AS IDENTITY`. A single `INTEGER` key
  without one is a `note`: SQLite assigns it when an insert leaves it out.
  A key column that admits NULL on SQLite is a `note` too, and so is a
  primary key, unique constraint or index that keys a `text`, `bytea` or
  `jsonb` column: PostgreSQL's B-tree refuses an entry past about 2,700
  bytes, and only at the first write of such a value, where SQLite keys any
  length. Bound the column with a `CHECK` on `octet_length`, or key a digest.
- Left out and named (`omitted`, and `complete: false`): a trigger (read it
  back as a rule with `sqliteTriggers`, MODEL-FORMAT §13.6, and plan the rule
  with `planInvariants`), a `NOCASE` or `RTRIM` collation (key the column by
  `sql.foldCase`), an `ANY` column, and an expression PostgreSQL's vocabulary
  does not spell (`datetime('now')`).

The draft is text for review. It runs nothing, and the store verifies the
tables a host creates from it as it verifies any column layout. A migration
in a store namespace runs a draft's statements as drafted, each table it names
behind the namespace's prefix.

A column layout, and a table plan that runs natively, need the driver's
schema named (`postgresDriver(pool, { schema: 'app' })`): without it a store
over a column layout refuses at open (`JD0002`, "physical adoption requires
an explicit driver-owned schema"), and `planTableMigration` refuses
(`JD0021`, "a complete native target").

## Select the backend at build time

[`backend-entry.js`](../../../test/consumer/backend-entry.js) is an executable
example. A literal `process.env.JAREN_BACKEND` build define selects `sqlite` or
`postgres`; `process.env.JAREN_RUNTIME` selects `node` or `bun`. The application
composition stays in one module. For example, an esbuild configuration selects:

```js
const define = {
  'process.env.JAREN_BACKEND': JSON.stringify('postgres'),
  'process.env.JAREN_RUNTIME': JSON.stringify('node'),
};
```

The PostgreSQL branch imports a host-installed `pg`, injects its pool into
`postgresDriver`, and passes that driver to the same application. The local branch
uses `nodeDriver` or `bunDriver` and an owned SQLite path. Use the bounded
`resnapshot` live mode when the application should work on either backend.
Provision tenant schemas separately; the example creates synthetic schemas solely
for its oracle. Select explicit physical mappings when existing storage differs.

The installed qualification recipe is:

```sh
HOST_CONSUMER_OUTPUT=/tmp/backend-consumer npm run test:packed:release
# Set JAREN_PG_URL to an owned disposable server before this command.
npm run test:backend-executables -- /tmp/backend-consumer
```

Choose a fresh output directory. The gate builds both SQLite executables before
installing `pg`, checks that emitted SQLite inputs exclude the PostgreSQL driver
and client, then builds PostgreSQL executables. It removes source and modules
before running all four relocated Linux binaries. An opposite runtime environment
value cannot override the compiled backend. Node SEA and Bun compilation reuse
[`standalone.js`](../../../scripts/lib/standalone.js). The host owns compiler and
native toolchain distribution; no compiler or `pg` dependency enters public packages.

Each binary verifies exact decimal text, permanent command replay, current
authorization, tenant refusal, rollback exclusion, jobs/checkpoint fencing, feed
resume, replication duplicates/no echo, live cleanup and a second reopen. These
are generic managed-data applications, separate from the existing physical SQLite
adoption journeys and from any downstream product migration.

## Run jaren-db against a PostgreSQL store

The `jaren-db` command line holds no PostgreSQL client either. The host gives it
the same driver its application opens, in a module of its own:

```js
// pg-driver.mjs: the host's pg, its own connection settings
import pg from 'pg';
import { postgresDriver } from '@jarenjs/db/postgres';

export default postgresDriver(new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 }), { schema: 'app' });
```

```sh
jaren-db check --model model.json --store app --driver ./pg-driver.mjs --migrations migrations
jaren-db apply --store app --baseline baseline.json --migrations migrations --model model.json \
  --driver ./pg-driver.mjs --yes
```

Every command that reads a `--store` takes `--driver`, and `--store` names the
schema the driver opens. `plan` renders the dialect's DDL; a `postgres://` URL
as `--store`, a module that cannot be imported and one that exports no
PostgreSQL driver are refused (`JD0003`). `apply` replays pending work first on
a shadow: by default a disposable namespace of the store's own schema, inside
one transaction rolled back when the replay ends, so the schema keeps nothing
of it. A chain with a physical link or a host step replays on a schema of its
own instead: a second module, given as `--shadow-driver`, whose driver opens a
disposable schema the host provisions empty, apart from the store's (the store's
own schema is refused, `JD0021`, and so is a shadow that already holds a
history, `JD0022`). The flags and their exits are
[MIGRATION-FORMAT §11](MIGRATION-FORMAT.md#11-the-cli).

## Logical backup and restore

Use an operator-owned complete database backup with compatible PostgreSQL tools.
Business tables alone are insufficient: retain model/migration history,
capture high-water/log, job leases/checkpoints, replica identity, causal state and
receipts in the same consistent snapshot. Stop delivery during cutover and fence
the previous writable owner before restoring its replica identity.

[`check-postgres-operations.js`](../../../scripts/check-postgres-operations.js)
qualifies this recipe against a disposable loopback Docker server selected by
`JAREN_PG_URL` and `JAREN_PG_CONTAINER`. It confirms that the SQL endpoint and CLI
tools address the same cluster, creates two owned empty databases, runs the
server's `pg_dump --format=custom --no-owner --no-privileges`, and restores with
`pg_restore --single-transaction --exit-on-error`. CLI subprocesses have finite
time/output limits. Run `npm run test:postgres:operations` after setting those
host variables; cleanup removes only databases created by this invocation.

Before opening Store, an independent bounded SQL oracle compares all tenant
tables, columns, indexes and sequence state. It deliberately omits each populated
metadata table in a rolled-back transaction to prove that restored business rows
alone cannot pass. Public APIs then verify history, exact values, feed positions,
durable duplicate receipts and a reclaimed job/checkpoint through two reopens.
A write after the backup is absent. Roles/ACLs, tablespaces, host keys and storage
encryption are operator responsibilities excluded by this fixture.

See the PostgreSQL [SQL dump guidance](https://www.postgresql.org/docs/18/backup-dump.html),
[`pg_dump`](https://www.postgresql.org/docs/18/app-pgdump.html) and
[`pg_restore`](https://www.postgresql.org/docs/18/app-pgrestore.html).

## Archived WAL and point-in-time recovery

Run `npm run test:postgres:recovery` on a Docker host. The runner uses the pinned
17.11 image and a unique Compose project with owned data/archive/recovery volumes.
Its ports default to 55460/55461; override `JAREN_PG_RECOVERY_SOURCE_PORT` and
`JAREN_PG_RECOVERY_TARGET_PORT` when needed. It takes a base backup before any
application table exists, enables durable WAL archiving, commits the complete
fixture, creates a named recovery point, and commits a later write. It waits for
the target WAL to be archived, stops the source, and promotes the restored owner
at that named point. The same independent metadata and public API oracle runs
before the unique project and volumes are removed.

Physical sequence allocation can advance during WAL replay. The oracle requires
unchanged definitions, no allocation rewind and fresh identifiers above restored
allocation; it still requires exact table rows and application feed/causal clocks.
It never rewinds sequence counters to make a snapshot appear identical. PostgreSQL
[sequence semantics](https://www.postgresql.org/docs/17/functions-sequence.html)
permit gaps. Follow [continuous archiving guidance](https://www.postgresql.org/docs/18/continuous-archiving.html)
for production retention, monitoring, recovery targets and fencing. This fixture
does not prove actual power loss, arbitrary failover infrastructure, distributed
provider effects or an operator's recovery-time objective.

PostgreSQL maintenance uses its own diagnostics, VACUUM/ANALYZE and operator
monitoring. SQLite checkpoint/integrity/optimize/backup methods are not aliases for
those operations. A lost commit reply remains unknown until a durable receipt
settles it; neither killing a client nor inspecting WAL invents a logical request ID.

## Measurement and release scope

The committed [binary evidence](../../../benchmark/backend-executables-result.json)
records per-package integrity and binary hashes:

<!--fact:postgres.executables-->

linux/x64, 13 locally packed public packages; local npm pack; not registry publication.

| Backend | Runtime | Binary bytes | Application ms | Sampled RSS / heap MiB | Raw process max RSS MiB |
|---|---|---:|---:|---:|---:|
| sqlite | node 24.20.0 | 128453824 | 75.29 | 68.52 / 14.48 | 208.97 |
| sqlite | bun 1.4.2 | 83174880 | 61.67 | 55.69 / 6.87 | 208.98 |
| postgres | node 24.20.0 | 128650432 | 396.77 | 83.13 / 17.63 | 86.29 |
| postgres | bun 1.4.2 | 83420640 | 371.88 | 72.80 / 9.15 | 86.29 |

Sampled process RSS/heap, and raw resourceUsage maxRSS including launcher history. Not app-only peak, not server memory, and not an isolated backend comparison.

<!--/fact-->

The [operational evidence](../../../benchmark/postgres-operations-result.json)
records matching tool versions and each recovery assertion:

<!--fact:postgres.recovery-->

| Logical backup / restore server | Tables / rows | Archive bytes | Omitted metadata cases detected | Elapsed ms |
|---|---:|---:|---:|---:|
| 16.15 (Debian 16.15-1.pgdg12+2) | 14 / 16 | 27506 | 10 | 1392.16 |
| 17.11 (Debian 17.11-1.pgdg12+2) | 14 / 16 | 27874 | 10 | 1343.35 |
| 18.6 (Debian 18.6-1.pgdg12+2) | 14 / 16 | 27866 | 10 | 1236.96 |

Archived WAL: 17.11 (Debian 17.11-1.pgdg12+2), 14 tables / 16 rows, 5742.34 ms; source stopped before promotion: true. Physical sequence advances are retained in the result. Power loss and fleet failover were not tested.

<!--/fact-->

The [portable cost table](../README.md#what-postgresql-costs) records the current
measurement, including costs that increased. Native cursor reads require multiple
SQL submissions for transaction/cursor lifetime. Memory samples exclude server
memory and include runtime/launcher history; they are not application-only peaks.
Resource history in [`adoption-memory-history.json`](../../../benchmark/adoption-memory-history.json)
retains earlier Bun memory-budget losses even when a later sample passes.

<!--fact:postgres.adoption-resources-->

| Existing SQLite adoption executable | Workload | RSS bytes | Frozen reference bytes | RSS disposition |
|---|---|---:|---:|---|
| bun-executable | catalog | 259637248 | 536870912 | within reference |
| bun-executable | archive-stock | 893276160 | 1073741824 | within reference |
| node-executable | catalog | 285282304 | 536870912 | within reference |
| node-executable | archive-stock | 826761216 | 1073741824 | within reference |

These larger physical SQLite workloads are separate from the small build-selected managed application. Functional recovery success does not imply memory-budget success. Earlier samples remain in the resource history.

<!--/fact-->

Local tarball versions and integrity records prove the installed bytes tested.
A Git tag or website deployment does not prove npm registry publication. Record
registry version/integrity separately when selecting packages for deployment.
Original product upgrades, native operating systems beyond tested Linux, manual
accessibility/input behavior and actual provider acceptance need their own evidence.
