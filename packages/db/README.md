# @jarenjs/db

For existing-file adoption with native queries, receipts and jobs, start with the [combined public recipe and evidence ledger](../../docs/ADOPTION-EVIDENCE.md). For build-selected SQLite/PostgreSQL applications, see the [backend capability and recovery matrix](docs/POSTGRESQL.md). Adopted-trigger capture retains its documented refusal, and physical keyset pages qualify for integer, bigint, text and uuid identities on SQLite and PostgreSQL while refusing other codecs by name; synthetic proof does not retire downstream SQL.

Documents and entities in SQLite and PostgreSQL. A **model document** declares
collections (a JSON Schema, a key, indexes) and — since phase B —
**entities**: keys, typed columns, relations, defaults and an
optimistic-concurrency token, all inside the schema through the
`x-entity` vocabulary. `openStore` applies the physical mapping
through a dialect and gives transactional, schema-validated reads and
writes; queries arrive as plain Jaren query documents (usually
written through `@jarenjs/linq`) and are **pushed down to SQL** where
equivalence is proven, with everything else running honestly in the
engine. The same code runs on Node, on Bun, and in a browser against
an injected wasm handle, with zero dependencies outside `@jarenjs/*`.

**The honest framing, first**: Prisma, Drizzle and Kysely are mature,
support several databases, and are faster on some benchmark rows —
those losses are published on the suite page with their reasons. What
none of them has is a query that is one serializable JSON document,
executable by two independent engines proven to agree by a
differential oracle, running unchanged in Node, Bun and the browser,
with schema-validated writes from the fastest validator in the
ecosystem. The composition is the product; the individual numbers are
what they are.

```js
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const store = await openStore({
  $model: '0.1',
  collections: {
    users: {
      schema: {
        type: 'object',
        required: ['id', 'email'],
        properties: {
          id: { type: 'string' },
          email: { type: 'string', format: 'email' },
          age: { type: 'integer' },
        },
      },
      key: '/id',
      indexes: [{ name: 'by_age', path: '$.age' }],
    },
  },
}, { driver: nodeDriver(), path: 'app.db' });

const users = store.collection('users');
await users.insert({ id: 'u1', email: 'ada@example.test', age: 36 });

// a query document — here written by hand; linq writes the same one,
// its source wrapped as ['$[*]'] so an item that is an array stays one item
const adults = await users.execute({
  $for: { it: '$[*]' },
  $where: { $ge: ['$it.age', 21] },
  $return: '$it',
});
```

Or, by code — the same document, written by the model pen
([MODEL-PEN.md](../linq/docs/MODEL-PEN.md)) and typed without a generate
step (`InferMeta<typeof model>` binds the typed store):

```js
import * as m from '@jarenjs/linq/model';

const model = m.defineModel({
  collections: {
    users: m.collection(
      m.object({ id: m.string(), email: m.string().email(), age: m.integer().optional() }).open(),
      { key: (u) => u.id, indexes: [m.index((u) => u.age)] },
    ),
  },
});
const store = await openStore(model, { driver: nodeDriver(), path: 'app.db' });
```

**Ordering and paging a collection.** `$orderby` orders a query's items
and `$subsequence: [query, start, count]` cuts `count` of them from
`start`, which counts from 0 — page `p` of `size` items starts at
`p * size`. The store does both in its statement (`ORDER BY … LIMIT …
OFFSET …`); a last key no two documents share (here the key) keeps a
boundary between two pages where it was. There is no `$limit`: the query
language refuses it `JQ0002`, naming `$subsequence`. `execute` answers a
sequence — `undefined` for no item, the bare item for one — and
`collection.list(document, options)` answers the same items always as an
array, taking `execute`'s options:

```js
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const store = await openStore({
  $model: '0.1',
  collections: {
    audit: {
      schema: {
        type: 'object',
        required: ['id', 'scope', 'at'],
        properties: { id: { type: 'string' }, scope: { type: 'string' }, at: { type: 'integer' } },
      },
      key: '/id',
      indexes: [{ name: 'by_scope_at', path: ['$.scope', '$.at'] }],
    },
  },
}, { driver: nodeDriver() });
const audit = store.collection('audit');
for (const [id, at] of [['e1', 10], ['e2', 20], ['e3', 30], ['e4', 30]]) await audit.insert({ id, scope: 't1', at });

const newestFirst = {
  $for: { it: '$[*]' },
  $where: { $eq: ['$it.scope', 't1'] },
  $orderby: [{ $key: '$it.at', $dir: 'desc' }, { $key: '$it.id', $dir: 'desc' }],
  $return: '$it.id',
};
const page = (start) => ({ $subsequence: [newestFirst, start, 3] });

const first = await audit.list(page(0));
// → [ 'e4', 'e3', 'e2' ]
const second = await audit.list(page(3));
// → [ 'e1' ]
const third = await audit.list(page(6));
// → []
const bare = await audit.execute(page(3));
// → 'e1'
const mode = (await audit.explain(page(3))).mode;
// → 'native'

await store.close();
```

Over an entities model, an entity set is a provider too (MODEL-FORMAT
§10.1): a chain binds through the set's root and the store runs the
document whole — the translator for a bare-binding selection or
equijoin, the declared residual for a projection — while the store
itself, serving several roots, is refused by name (`JL0007`):

```js
import { from, fromAsync } from '@jarenjs/linq';

const starred = from(store.sync.entity('Post')).where((p) => p.stars.ge(3));
starred.toDocument();   // { $for: { it: '$.Post[*]' }, $where: { $ge: ['$it.stars', 3] }, $return: '$it' }
starred.toArray();      // the entity translator, one statement
await fromAsync(store.entity('Post'))
  .join(fromAsync(store.entity('User')), (p) => p.authorId, (u) => u.id, (p) => p)
  .toArray();           // a two-root equijoin, one statement
```

A declared relation navigates on the chain, and the document still
carries no relation name: the chain reads the set's relation table
(`store.entity('Post').relations`, MODEL-FORMAT §10.1) and lowers
`p.author.email` to the correlated phrase the engine and the store both
run. The store answers it as the residual it is — `explain()` says so,
`strict` refuses it — over the two fetched roots, never a statement per
row:

```js
const byAuthor = from(store.sync.entity('Post'))
  .where((p) => p.stars.ge(3))
  .select((p) => ({ title: p.title, by: p.author.email }));

byAuthor.toDocument();
// { $for: { it: '$.Post[*]' },
//   $where: { $ge: ['$it.stars', 3] },
//   $return: { title: '$it.title',
//              by: { $for: { r1: '$.User[*]' },
//                    $where: { $eq: ['$r1.id', '$it.authorId'] },
//                    $return: '$r1.email' } } }
byAuthor.explain().hops;   // [{ member: 'author', kind: 'oneToOne', binding: 'r1' }]
store.sync.explain(byAuthor.toDocument());
// { mode: 'set', referenced: ['Post', 'User'], sql: null,
//   reasons: [{ construct: '$return',
//               reason: 'entity queries return one bare binding natively; projections run in the engine' }], … }
byAuthor.toArray();        // the rows, two fetches — one per referenced root

from(store.sync.entity('User')).where((u) => u.posts.all().count().ge(2));
// … $where: { $ge: [{ $count: { $for: { r1: '$.Post[*]' },
//                                $where: { $eq: ['$r1.authorId', '$it.id'] },
//                                $return: '$r1' } }, 2] } …
```

A many-to-many member (`u.labels`) lowers through its join table's root
(MODEL-FORMAT §10.7): the join row, then the target row it names.

`execute` answers in the ENGINE's result shape (QUERY-FORMAT §1,
"singleton ≡ item"): `undefined` for no rows, the document itself for
exactly one, an array for more — typed `SequenceResult<R>`, with `R`
stated per call (`users.execute<User>(…)`) because only the caller
knows what its `$return` produces. `query()` answers the same document
as an item cursor (`for await`), one item per pull and never unwrapped —
the read to use when an item may itself be an array. The handle's own
shape binds at `store.collection<User>('users')`. An entity set answers
the same cursor as `cursor(document, options)`: one row per pull from
an open statement, the statement released exactly once when the loop
breaks, throws, finishes or its `signal` aborts (`JD2072` on the next
pull). Every cursor says what it will do — `streaming: 'row'`, or
`'buffered'` with the `barrier` that forces it (a set residual's
construct, an external the database cannot bind, a chain's window) —
and a linq chain's `for await` over a set IS this cursor, so a
`break` after three rows of twenty thousand costs three rows. A cursor
registers no snapshots unless asked (`tracking: true`, one per yielded
row — unbounded in the result size, by the caller's choice).

On synchronous connections, `store.sync.entity(name)` also offers `cursor`,
`loadCursor` and `page`. The cursors use `for...of` and support `return()`
and `Symbol.dispose`; pages return values immediately. Both surfaces use
the same plans, bounds and continuation identities. Closing the store
releases every active iterator; later entry refuses with `JD2063`.

A graph
streams the same way: `loadCursor(spec)` yields one root with its
includes attached, and every include is bounded per root (`maxRows`,
`maxBytes`, defaults 1000 rows and 1 MiB; `Infinity` spelled for the
unbounded case) — crossing a bound is `JD2073` naming the root, the
member and the bound, never a silently truncated graph. A list pages
over a composite keyset — `entity.page(spec, { limit, after, maxBytes })`
with `orderBy` over `(updatedAt, id)`-shaped orderings, the primary
key appended as the tie-breaker and null placement matching the plan —
and answers `{ items, continuation, hasMore, snapshot }`: the
continuation is unsigned and structural (the host signs it), an item
larger than `maxBytes` is `JD2074` without advancing it, and
`snapshot` is true only over an immutable ordering; over a mutable one
the page is live and says so (MODEL-FORMAT §10.5). `explainLoad()`
reports both facts separately: `order` is the deterministic order the
statement executes under in EVERY load mode — the declared terms and the
tie-breaker the clause appends, the primary key in keyset mode and the
row identity otherwise — and `identity` is the ordering identity a
continuation carries and is checked against, `null` for a load that has
no continuation to emit.

- **The pushdown planner with `explain()`.** A query compiles through
  the engine's published AST into a dialect-neutral plan and renders
  to guarded, parameter-bound SQL; whatever cannot be proven
  equivalent runs as a real compiled Jaren query (the residual), and
  `explain()` always says which is which — the SQL, the bound
  parameters, the indexes used (verified against the database's own
  plan output), and the residual's named reasons. It answers for the
  RUN it describes: given the externals `execute` is given, a value the
  database cannot bind (a boolean, a null, a missing name) is reported
  as the set residual the call becomes — mode, statement and reason —
  and counted in `stats().bind.diverted`, so a production diversion is
  visible where nobody calls `explain()`; one a store profile's predicate
  cannot bind is refused `JD0011`, as the call is. Every explanation carries
  `streaming` (`'row'` or `'buffered'`) and `barrier` (the construct
  that forces a buffer, or `null`), the same classification the cursor
  itself carries; `strictStreaming: true` on a cursor declines a
  buffering plan by name (`JD0037`) before any statement runs. Every
  explanation also carries `order`: the deterministic order the
  statement executes under, in one closed vocabulary — a mapped
  `column`, a `document` path, a bucketed plan's `group` key, or the
  row `identity` the plan appends so a sequence answers in insertion
  order — read from the plan rather than parsed back out of SQL, and
  `null` only for a statement that orders nothing at all (an aggregate
  answers one row; a k-nearest fetch is unordered because the engine
  ranks it). Each refusal reason is drawn from a closed vocabulary too,
  so a reason a caller matched on stays the sentence it was. A
  `$return` that is ONE member path over the binding projects that
  path into the statement — its value beside its JSON type, so a
  present `null`, an absent member and a boolean read back exactly as
  the engine answers them — and `$count` over it counts the rows where
  the member is present with a `COUNT(*)`. A `$return` that is a nested
  SHAPE — objects, arrays, literals and member paths, to any depth —
  projects the same way: the statement fetches one value/type pair per
  DISTINCT leaf (a path named twice is fetched once) and the decoder
  rebuilds the shape, so an absent member is omitted from its object
  and skipped in its array exactly as the engine does it, and a literal
  `null` stays present where a path that finds nothing does not.
  `explain().projection` names the path or the leaf `paths`, and
  reading a shape no longer reads every document. A shape the tree
  cannot rebuild — an operator over a member, a reference to the
  whole entity binding, a non-singular path — refuses WHOLE and
  runs per row, with `explain().residualProjection` naming what stayed
  behind: promoting the half that composes would answer a shape nobody
  asked for. Where the shape is an object or array constructor whose leaves
  are member paths, literals and operators that cannot raise (`$default`,
  `$upper`, `$lower`, `$string-length`, `$count`, `$exists`, `$concat`, `$add`,
  `$sub`, `$mul` and `$div` over the members and literals MODEL-FORMAT §10.6
  names) a count is one `COUNT(*)`, and on a collection a
  window rides in the statement while each fetched row runs the shape. Every
  `explain()` also carries `budget`: the profile that applied, every bound
  it imposed, and the two driver slots (`time`, `estimatedRows`) reported `unavailable` on SQLite rather
  than estimated, `estimatedRows` carrying the planner's own labelled
  estimate for a native plan on PostgreSQL (MODEL-FORMAT §8). A differential
  oracle — a committed corpus and a seeded generator, every case run
  resident, native, native again over a store with every declared index
  removed, and forced-residual — keeps every path agreeing, with the one
  deviation declared rather than hidden (MODEL-FORMAT §10.6: a string
  operator over a member typed `string` and `null` alone answers false for a
  stored `null` where the engine refuses it).
  `strict: true` turns any residual into a compile error.
  Constant trees fetch only a row marker. Counts over entity projection trees
  lower too; a single-path count or window excludes absent members before
  counting items. A window over a projection that can emit several items runs
  in the engine.
- **Registered operators, correct in the residual, pushed where it
  pays.** Open with a registry (`operators:
  createJsltRegistry().use(mathPack).use(financePack)`) and a query may
  use `$npv`, `$mean`, `$sqrt`, … over stored documents. Each runs
  correctly in the residual — identical to the in-memory engine,
  `explain()` names it. The `pushable:'scalar'` subset (the math ops) is
  additionally accelerated into SQLite as **deterministic UDFs** where
  the driver allows (node:sqlite yes; bun:sqlite has no UDF API and stays
  the residual — reported by `capabilities.pushableOperators`). Pushdown
  is a large win beside a selective native predicate or a `LIMIT` (3.9×,
  615× measured) and a wash on a solo full-table computed predicate —
  published honestly in MODEL-FORMAT §8.2, not gated behind a cost model
  SQLite gives no row estimates to build. A first-class operator is
  allowed under a profile by default (which also blocks host-side UDF
  registration for untrusted documents); the profile's `functions`
  allow-list still governs a `$call`-reached `fn`; the row bound still
  fires. Without a registry the store is unchanged — `$npv` is `JQ0002`.
  A pack may also mark a whole-sequence summary `pushable: 'aggregate'`
  (the statistics pack's `$mean`, `$median`, `$variance`, `$stddev`):
  where the driver has an aggregate API it becomes a registered **SQL
  aggregate** over the member's column, folded by the same pure
  function, so the accumulation runs in SQLite rather than over fetched
  rows. The token is a promise the store checks — one `seq<number>`
  operand and a scalar result, or the declaration is refused at
  `openStore` by name — and the promotion still needs a numeric member
  the schema forbids `null` on, because SQL cannot tell a stored `null`
  from an absent one and the engine can.
- **Typed path comparisons and distinct scalar projections.** Comparisons
  between two paths the schema types as scalars lower without a UDF on every
  driver, across JSON type families and for nullable and boolean members
  alike — two present values are equal when they are of one family and equal
  there, and order only as two numbers or two strings, as the engine answers
  — and so does a literal `$get` over the binding or an `object`-typed
  member, in a collection query. A comparison of two paths when either is
  typed as an object or an array, or not typed, stays with the engine, and an
  entity query keeps its plain comparison of two members of one non-null
  number or string family. `$distinct` over a singular member path the schema
  declares as scalars alone — strings, numbers, integers and booleans, each
  optionally `null` — or over an object constructor of such paths and literals
  groups by each leaf's value and JSON type, as the engine's equality tells `'1'`
  from `1`, `true` from `1`, `null` from an absent member and the string `'2.0'`
  from `2`, while it holds `2` and `2.0` equal.
  Unordered inputs retain first occurrence; ordering by the projected path
  also lowers, and so does ordering by other paths that ordering lowers over:
  the rows are numbered in that order and a group stands where its first row
  does. Literal windows apply to the distinct items. The statement groups
  every row it reads and the planner cannot know how many groups there are,
  so with nearly as many groups as rows it does the engine's own work and,
  in the engine's order of first appearance, a sort of the groups besides,
  and can be slower than the engine. An entity `$distinct` of
  mapped columns lowers the same way (on PostgreSQL over one adopted table
  with no document column). A leaf that may hold an object or an array stays
  with the engine, which compares those member by member.
- **Grouping and joins lower whole, or not at all.** A `$groupby` over
  member keys the schema declares as scalars alone becomes a real `GROUP BY`: the keys come back
  with their JSON types beside them, so a group whose key is ABSENT
  leaves that member out exactly as the object constructor does, the
  closed aggregate set (`$count`, `$sum`, `$avg`, `$min`, `$max`) folds
  in SQL under the ENGINE's empty rules (`0` for a count or a sum, no
  member at all for the other three), and the groups come out in the
  engine's own order of first appearance unless an `$orderby` over the
  keys, count/min/max or an integer sum or average says otherwise. Entity queries join any number of bindings: every
  binding past the first must be attached by a column equality to one
  already joined, which is what makes the plan a nested loop the engine
  can be compared against — a binding nothing attaches would be a
  cartesian product, so it is the residual, named, and `strict: true`
  refuses it. An equality attaches a binding only between mapped columns of
  one comparison family — the family the column stores — neither a boolean
  and not both able to read a NULL as a present `null`, so the database pairs
  the rows as the engine does; any other equality is the engine's. On SQLite
  an unordered `$groupby` over a connected join lowers to one statement too,
  its groups in the engine's order of first appearance, and so does a count
  of its rows; PostgreSQL lowers both the same way. `explain()` lists the join
  order with the equalities that attached each binding and the order the
  rows or groups come out in; a collection's also lists the group's keys and
  aggregates.
  Nullable scalar keys also group; ordering null or boolean keys remains
  residual to preserve the engine's error, except an entity column whose
  NULL reads back as a present `null`: on SQLite its groups order in SQL and
  the runtime raises the engine's `JQ2005` when a group's key is that `null`
  (such a grouping was the engine's, and `strict: true` refused it). An
  order that names every key ranks the groups apart and is the statement's
  whole order, which SQLite reads off the sort it grouped them by unless a
  key places an absent value where SQLite's default does not, is ordered
  twice, or is an entity's text column. Windows over singleton group
  constructors lower, and counts over constructors containing only keys,
  literals and row counts count the grouped subquery. Ties under a partial
  group ordering retain first appearance.
  Boolean predicates may span joined bindings when each leaf belongs to one
  binding; the equality graph still establishes every join.
  A join predicate that is not an equality — a range between two mapped
  columns of one family — refines a match it never makes: the anchor is
  still an equality, so a range alone stays the residual. A projected
  join lowers too, through the same leaf decoder a single-binding
  projection uses, each leaf read from its own binding's alias.
- **A declared join table is a read-only query root.** `$.<JoinTable>[*]`
  answers rows carrying exactly its two key columns and joins to the
  entities it relates, so `Person → Person_Tag → Tag` is one statement
  over three roots — while `store.entity('<JoinTable>')` is still
  `JD2004` and memberships are still written through `link`/`unlink`.
  Because the root exists, a many-to-many hop on the chain lowers
  through it (two links: the membership, then the row it names) instead
  of refusing, and one counted or tested for existence is one native
  statement. The table's second key column carries an index of its own,
  so a read by either key seeks.
- **Storage is declarative.** Indexed paths become generated columns
  plus real indexes, typed from the collection's schema. Opening an
  existing database verifies the declared shape and refuses to alter
  it — reshaping is the migration story — but for a declared non-unique
  index over member paths a collection's or an entity's table lacks,
  which a writable open adds in place, with a collection's generated
  column, where nothing else differs; `migrate` then records the link
  that plans it without running its steps
  ([MIGRATION-FORMAT §3](docs/MIGRATION-FORMAT.md#adding-an-index-to-a-live-table)).
- **Spatial members get indexable columns.** A position is an array and
  a geometry is an object, so neither is indexable as it stands. An
  index declaring `derive: 'geohash'` (with a required `precision`) or
  `derive: 'bbox'` materializes the cell, or the four box edges, as
  columns computed by `@jarenjs/core/geo` — a generated column over a
  registered deterministic function where the driver can index one, and
  a stored column the store writes where it cannot.
- **A spatial query is two stages, and `explain()` names both.** A
  `$within`, a `$bbox-intersects`, a bounded `$distance` or a geohash
  probe over such a collection narrows **in SQLite** through the index
  and refines **in the engine**. `$bbox-intersects` and a geohash cell
  prefix test are exact and need no refinement; neighbourhood membership
  retains unbounded candidates and preserves the engine's empty-item error.
  `$within` and a bounded
  `$distance` push a bounding box the truth table proves they imply,
  and the exact predicate re-runs over the narrowed candidates —
  `explain().prefilters` says which, over what columns, and whether it
  decided or merely narrowed. The worked example, the geofence and the
  measured numbers are in [Spatial storage](#spatial-storage--the-model-the-plan-the-fence-the-numbers)
  below.
- **A time series is a composite index, not a storage kind.** Declare
  `{ "path": ["$.series", "$.at"] }` over a numeric epoch member and the
  planner recognizes three shapes over it: a half-open range under a
  series equality, an as-of lookup (the index read backwards, one row),
  and a fixed-width bucket ladder — a `$groupby` over `$time-bucket`, or
  a `$resample` whose spec asks for nothing a `GROUP BY` cannot do — as
  integer arithmetic in SQL. A fill policy, a calendar width, a floating
  sum or mean, a rolling window and an as-of JOIN are **named
  refinements**: the index bounds
  the fetch and `@jarenjs/core/series` decides, with `explain().series`
  carrying the reason code and the last run's actual candidate and
  result counts. See [Time series](#time-series--the-index-the-ladder-the-refinement).
- **Migrations are documents.** `planMigration` diffs two models into
  rendered-DDL + JSLT-transform + assertion steps; a shadow database
  replays the whole chain before the real store is touched; a
  exact 0.2 endpoints and side receipts refuse edited or reordered
  migrations even when short fingerprints collide. Legacy histories need
  [explicit observed-history adoption](docs/MIGRATION-UPGRADE.md), preserving
  applied artifacts and normal rows. With `compileSchema`, a narrowing without
  an adequate transform is refused against real data inside the transaction. A `host` step runs your own code in
  the migration's transaction, `atomic: true` commits a chain whole or
  not at all, `planModelMigration(from, to, { transform })` plans a
  narrowing with its repair in place of the draft, a migration's own
  connection enforces foreign keys on every driver, and a zero-step
  exact baseline scoped to the tables it owns starts history on an existing
  schema (MIGRATION-FORMAT §2, §6, §5). And by code: `@jarenjs/linq/migration`
  ([MIGRATION-PEN.md](../linq/docs/MIGRATION-PEN.md))
  writes the same document with the data transform typed old row → new
  row, `jaren-db` loads model and migration MODULES beside JSON, plans
  from the committed `model.snapshot.json`, refuses a module that is
  not pure, and `jaren-db check` fails CI on a model that moved without
  a plan (MIGRATION-FORMAT §11). Every command that reads a `--store`
  reaches a PostgreSQL store through `--driver <module>`, a host module
  exporting `postgresDriver(pool, { schema })` over its own `pg` pool; `--store`
  then names the schema, and `apply --shadow-driver <module>` replays pending
  work first in a disposable schema of the host's. `jaren-db plan --model <model> --store <db>
  --upgrade-columns` prints, or with `--out` writes, the link
  `planColumnUpgrade` plans from the database's catalog for the definitions a
  table an earlier release created still holds (MIGRATION-FORMAT §3), and
  `--upgrade-programs` the link `planProgramUpgrade` plans for the database
  rules' programs an earlier release installed, which a store opens and
  reports in `store.earlierPrograms`.
- **A document migration does not need the database.** Its `jslt` and
  `query` steps act on documents, so `migrateDocuments` runs them over
  arrays and `streamDocuments` over a source it may walk only once,
  writing each document out as it finishes and holding one batch. Both
  share ONE implementation of what a step means with the store runner,
  so the array answer equals the store answer — on the same step, in the
  same words, down to the refusal. A step that needs tables (`ddl`,
  `sql`, `rebuild`, `derive`) is refused by name before the first
  document is read, never skipped (MIGRATION-FORMAT §6.1). `jaren-db
  documents` is the same thing at the command line, over a JSON array,
  JSONL or stdio:

  ```sh
  # rewrite a file in place — a sibling temporary is renamed over it
  # only once every document has survived every step
  jaren-db documents --migrations ./migrations --in users.jsonl --in-place --yes

  # the CI shape: transform and validate everything, write nothing
  jaren-db documents --migrations ./migrations --in users.json --check
  # 0 the chain applies, 1 the run failed, 2 the command line was wrong

  # also the converter: the input and output encodings are independent
  jaren-db documents --migrations ./migrations --in users.json --out users.jsonl
  ```

  A JSON array is scanned structurally rather than parsed whole, so both
  encodings hold one batch and not the file: the live set is flat in the
  size of the input, and a file larger than memory still migrates.
- **The safe profile.** Untrusted query documents run under composed
  bounds: engine limits on the residual, a mandatory row bound that
  refuses rather than truncates, reference allow-lists, optional
  full-scan refusal, per-collection mandatory predicates no document
  shape can shed (a point read `get` answers only the rows the predicate keeps, bound by
  `get(key, { externals })`), a store profile that a per-call one can narrow and never widen,
  and a per-root MEMBER allow-list — the members a
  document may read, checked wherever it names one, where allowing a
  member allows what is under it and reading the item whole is refused
  rather than quietly narrowed. A live query on a profiled store re-runs
  through these same bounds rather than maintaining past them. Read-only
  stores refuse writes at the driver.
- **Writes validate** through an injected hook; without one,
  `store.capabilities.validated` is `false` and the docs say what that
  costs. The public API is asynchronous (the browser's OPFS story
  forces it) with a promise-free `store.sync` twin where the driver is
  synchronous.

## Spatial storage — the model, the plan, the fence, the numbers

A collection stores GeoJSON as it is — a position is an array, a
geometry is an object, nothing is wrapped — and declares what to index
over it:

```js
const store = await openStore({
  $model: '0.1',
  collections: {
    places: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          // typed as geography: a spatial predicate is only pushed onto a
          // member the schema types as an array or an object and nothing else
          at: { type: ['array', 'object'] },
        },
      },
      key: '/id',
      indexes: [
        { name: 'by_box', path: '$.at', derive: 'bbox' },
        { name: 'by_cell', path: '$.at', derive: 'geohash', precision: 6 },
      ],
    },
  },
}, { driver: nodeDriver() });
```

`derive: 'bbox'` materializes the member's bounding box as four
columns and `derive: 'geohash'` its cell, both computed by
`@jarenjs/core/geo` — generated columns over registered deterministic
functions where the driver can index one, stored columns the store
writes where it cannot (MODEL-FORMAT §§2.1, 3). The query a consumer
writes then narrows in SQLite and refines in the engine, and
`explain()` says so:

```js
const places = store.collection('places');
const inside = {
  $for: { p: '$[*]' },
  $where: { $within: ['$p.at', '$region'] },
  $return: '$p',
};
await places.execute(inside, { externals: { region } });

const how = await places.explain(inside, { externals: { region } });
how.prefilters;
// [{ construct: '$within',
//    columns: ['gx_at_bbox_w', 'gx_at_bbox_e', 'gx_at_bbox_s', 'gx_at_bbox_n'],
//    exact: false }]
how.residual.reasons[0].reason;
// 'a bounding-box pre-filter is pushed; exact containment refines in the engine'
how.scanNarrative;
// 'SEARCH places USING INDEX places_by_box (gx_at_bbox_w>? AND gx_at_bbox_w<?); …'
```

The region arrives as a bound parameter: a GeoJSON object is not a
value any database can bind, so what binds is one edge of its box per
slot, computed at bind time from the same kernel the stored columns
came from. `$bbox-intersects` and a geohash prefix no longer than the
indexed cell are exact and need no refinement; neighbourhood membership
refines to preserve errors on
unbounded candidates. `$within` and a bounded `$distance` push the box
they provably imply and re-run the exact predicate over the narrowed
candidates. A circle that reaches a pole or crosses the antimeridian
pushes **nothing** — there is no single box to push — and the answer is
the same, reached by reading more rows. A proximity probe is **nine
cells** (`$geohash-neighbours`), never one prefix: two points ten
metres apart can differ in the first character of their cell, so a
single-cell range is bucketing, not proximity.

**The geofence.** Register the same document as a live query and it is
maintained as writes arrive — the initial fetch narrows through the
index, and every touched row is re-evaluated by the engine's *exact*
predicate:

```js
const fence = await places.live([{
  $for: { p: '$[*]' },
  $where: { $within: ['$p.at', '$region'] },
  $return: '$p.id',
}], { externals: { region } });
fence.mode; // { strategy: 'rows', mode: 'incremental' }
fence.subscribe(({ patch }) => {
  // add    when a point enters the region
  // remove when it leaves
  // nothing while it moves within (a whole-document return sees a replace)
});
```

That is per-row evaluation, not an incremental spatial index: every
write runs `$within` against the region once, on the store's
connection, and a large region at a high write rate pays for it on
every write (LIVE-FORMAT §7 states the cost). An ordering by
`$distance` or a spatial aggregate re-runs on invalidation with the
reason in `live.mode` — declared, never silent.

**The numbers, the loss included.** `benchmark/spatial.js` stores <!--fact:spatial.corpus-->50,000 points<!--/fact-->
over the Netherlands and probes one box at <!--fact:spatial.rows-->258 of 50,000 (0.5 %)<!--/fact--> selectivity,
asserting every plan case of the committed spatial corpus and every timed shape against the JavaScript
engine before a single timing is printed. The `$within` a consumer writes went from <!--fact:spatial.scan-->77 ms<!--/fact-->
as a full scan to <!--fact:spatial.within-->2.1 ms<!--/fact--> over the `bbox` index (<!--fact:spatial.scanVsIndexed-->35.8<!--/fact-->×);
`$bbox-intersects` is <!--fact:spatial.bboxIntersects-->2 ms<!--/fact-->, a bounded `$distance` <!--fact:spatial.distance-->1.5 ms<!--/fact-->;
one geohash cell answers in <!--fact:spatial.cellOne-->0.022 ms for 0 row(s)<!--/fact--> and the honest nine-cell
probe in <!--fact:spatial.cellNine-->0.042 ms for 2 row(s)<!--/fact-->. The row the store had to win is the same
`$within` in the in-memory engine over the parsed array, no database at all: <!--fact:spatial.engine-->33 ms<!--/fact-->.
The indexed store is now <!--fact:spatial.engineVsIndexed-->15.3× faster than<!--/fact--> it — but the un-indexed scan
is not, and the comparison is not an even one either way: the engine starts from parsed objects where the
store starts from bytes on a page and pays JSON materialisation for every row it returns. Both rows stay
published. The deterministic-UDF hatch takes a literal `$within` on a collection with no derived index, and
its profile is measured on the same rows in MODEL-FORMAT §8.2 (a loss as a sole predicate, a large win
beside a selective conjunct or a `LIMIT`).

**Two shapes on disk for one declaration.** `derive: 'bbox'` has a
second physical realization: `physical: 'rtree'` keeps the same four
derived columns and stores the boxes in a SQLite R\*Tree beside the
collection, synced by three declared triggers, with no B-tree over the
columns (MODEL-FORMAT §2.1). The logical model is unchanged — the
spatial corpus runs every entry under both mappings, in all three
executors, with no special-cased entry — and the pushed conjunct becomes
a `rowid` subquery over the virtual table. Through the store the same
`$within` measures <!--fact:spatial.rtreeStore-->0.5 ms against 2.1 ms — 4.3× in the R\*Tree's favour<!--/fact-->; loading the same rows
costs <!--fact:spatial.rtreeLoad-->731 ms against 414 ms for 50,000 documents in one transaction — 1.8× the write cost<!--/fact-->, because the R\*Tree is a
second table written inside every write transaction. Isolated from the
store on a raw connection the probe is <!--fact:spatial.rtree-->0.31 ms against 2 ms — 6.3× in the R\*Tree's favour<!--/fact-->.
Both halves are published because both are the price. One honest
difference comes with it: an R\*Tree stores 32-bit floats rounded
outward, so its box is a superset and `$bbox-intersects` is refined
rather than exact there — same rows, and `strict: true` says so.

**One document, three executors, proven to agree.** The same spatial
query document runs in three places — the JavaScript engine
(`compileJsonQuery`), SQLite through the Node driver, and SQLite
compiled to wasm in a real browser tab — and one committed corpus holds
all three to the same answers. `test/json/fixtures/spatial-corpus.json`
records what the engine answers for every case (generated, never
hand-typed); `test/db/spatial-oracle.test.js` runs every entry through
the Node driver under all three mappings — the derived indexes as
columns, the same indexes as R\*Trees, and none; and
`packages/website/e2e/spatial-agreement.spec.js` drives the data
studio's Store pane to run the same entries through the wasm build in
Chromium, Firefox and WebKit, asserting every answer against the
fixture on disk and the number of entries run against the corpus. Each
runner names the executor, the entry and the query when it disagrees.
That is the whole claim — not faster than anyone, not PostGIS — and the
browser leg's limit is stated with it: **it proves execution, not
durability.** The separate [host matrix](docs/HOSTS.md) proves OPFS and
IndexedDB persistence and the visibly non-durable memory fallback.

**No head-to-head rival, and saying so.** Nothing else in JavaScript
stores GeoJSON in SQLite from a JSON query document, so the suite
invents none. The rivals to know about: MongoDB (`$geoWithin`, `$near`,
a `2dsphere` index) has a GeoJSON-native query document and a real
spatial index, and runs on a server — no browser execution, and no
second engine to agree with; DuckDB-wasm with `spatial` runs in a tab
with a real index and the overlay operations this store refuses to
build, and its query is SQL, not a document. Neither runs one document
through three executors proven to agree, and neither validates ring
closure in a schema.

## Vector storage — the column, the cut, the price, the ceiling

A collection can declare that one member is an embedding, and the store
keeps it as a packed column beside the document:

```js
const store = await openStore({
  $model: '0.1',
  collections: {
    memories: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          text: { type: 'string' },
          // typed `array` and nothing else: a column over a member that
          // may also be a string or null is a column that lies about
          // some documents. minItems/maxItems make a wrong-width write
          // a validation error instead of an unrankable row.
          embedding: { type: 'array', items: { type: 'number' },
            minItems: 768, maxItems: 768 },
        },
      },
      key: '/id',
      indexes: [{ name: 'by_vec', path: '$.embedding', derive: 'vector', dims: 768 }],
    },
  },
}, { driver: nodeDriver() });
```

`derive: 'vector'` materializes the member **l2-normalized and packed as
little-endian binary32** — `4·dims` bytes, computed by
`@jarenjs/core/vector` — into one **stored** column on every driver, with
**no B-tree over it and no registered function** (MODEL-FORMAT §§2.1,
3.1). Nothing seeks a blob of floats, so the entry names a column rather
than an index; and because the column is stored rather than generated, a
plain `SELECT`, a backup or a foreign tool can read the table without
registering anything — which is also what lets `bun`, whose SQLite
binding has no function API at all, store and read the same bytes.

**"The k most similar" is not a keyword.** It is the query language's own
ordering and window (QUERY-FORMAT §8.15) — `$orderby` on a `$similarity`
key, descending, under a `$subsequence`:

```js
const memories = store.collection('memories');
const nearest = {
  $subsequence: [{
    $for: { m: '$[*]' },
    $where: { $eq: ['$m.topic', 'deploys'] },
    $orderby: [{ $key: { $similarity: ['$m.embedding', '$q'] }, $dir: 'desc', $empty: 'least' },
      '$m.id'],
    $return: '$m',
  }, 0, 10],
};
await memories.execute(nearest, { externals: { q: probe } });

const how = await memories.explain(nearest, { externals: { q: probe } });
how.mode;                       // 'knn'
how.rank;                       // { column: 'gx_embedding_v768', dims: 768,
                                //   probe: { external: 'q' }, offset: 0, limit: 10,
                                //   margin: 1e-6, decides: 'engine' }
how.sql;                        // SELECT "rowid", "gx_embedding_v768" … WHERE …
                                // — no ORDER BY, no LIMIT, no similarity call
memories.stats().knn;           // { queries, rows, candidates, fullFetches, diverted }
```

The pushed `$where` narrows in SQL exactly as in any other mode; the
statement then projects `(row identity, packed column)` and nothing else;
the **engine** unpacks, scores and keeps every row within `1e-6` of the
`offset + limit`-th best; the candidates' documents are fetched by
identity, and the ORIGINAL document — its whole `$orderby`, its window,
its `$return` — runs over exactly those. So **the column cuts and the
engine decides**: ties break by the document's own secondary keys,
offsets and nested windows compose for free, and the rows the column
cannot rank still appear where `$empty: 'least'` puts them. `strict: true`
refuses the shape with `JD0010` naming the rank, because the ordering is
engine work — the same honesty the spatial refinement gets. A probe of
the wrong width, or one that is not an array of numbers, **diverts** to
the residual, so a query can never quietly become an O(table) scan nobody
counted (ARCHITECTURE, "The k-nearest plan"). A *literal* probe of the
wrong width is refused at plan time and `explain()` says why; an
**external** one is only knowable when it is bound, so the plan stays
`knn` and the fallback is counted instead — `stats().knn.diverted` is
that count, and a consumer who binds probes from a model should watch it.

**Several declared widths, one compiled query.** A member may carry more
than one `derive: 'vector'` index — a 384-wide embedding beside a
768-wide one — and an external probe then binds the column its OWN width
names. The plan carries one alternative per declared width and emits one
statement per alternative, prepared once and kept with the plan; the
bind picks exactly one. No `CASE` across the columns (that would read
every one of them per row) and no statement per call (that would give up
the prepared cache). `explain().rank` names the `alternatives` and, when
the call was given its externals, the `selected` width — the probe is
named, never printed. A width the model does not declare is the same
counted diversion any unbindable probe is.

**The numbers, the losses included.** `benchmark/vector.js` measures one
k-nearest query every physical way it can run — over <!--fact:vector.grid-->10,000 and 50,000 vectors at 384 and 768 dimensions, k = 10, the median of 10 probes<!--/fact--> —
and asserts that every path returns the identical top-k, ids and order,
on every probe before a single timing prints. The flagship row is the
plan a consumer's own document runs, which measures <!--fact:vector.plan-->193 ms at 50,000 × 768<!--/fact-->:
<!--fact:vector.table-->
| path (ms) | 10,000 × 384 | 10,000 × 768 | 50,000 × 384 | 50,000 × 768 |
|---|---:|---:|---:|---:|
| engine resident sweep (no database) | 3.1 | 5.7 | 15 | 28 |
| **the k-nearest plan (the store's own)** | 21 | 30 | 131 | 193 |
| raw fetch + engine sweep (the plan's statement) | 19 | 28 | 118 | 182 |
| `ORDER BY` over a registered function | 17 | 27 | 105 | 167 |
| JSON-doc sweep (no vector column) | 230 | 464 | — | — |
| sqlite-vec | 3.3 | 6.7 | 17 | 34 |
<!--/fact-->

The row the column exists to beat is the last one that has no column: the
same query document over a collection that stores the embedding only
inside the document costs <!--fact:vector.jsonDoc-->15.2× the plan at 10,000 × 768<!--/fact-->,
because every row's vector is parsed out of JSON before it can be
compared. The row the store **cannot** beat is the one with no database
in it: the same top-k over a resident `Float32Array` is <!--fact:vector.resident-->28 ms, which the plan is 6.8× slower than<!--/fact-->.
That comparison is not an even one and the direction is the point — the
sweep starts from decoded floats in RAM and pays nothing for durability,
for filters that compose with the ranking, or for a process that can
restart — but it stays published, because a store that is worth its
price should be able to say what the price is.

**Both halves of the price.** The column costs on the way in as well as
saving on the way out: writing the same documents with
the index costs <!--fact:vector.write-->9.8 s against 4.8 s for 50,000 documents in one transaction — 2.1× the write cost<!--/fact-->,
because every write pays a JSON round trip of the member plus a
normalize and a pack. On disk one vector is <!--fact:vector.storage-->3,072 B packed against 16,141 B as a JSON number array inside the document — 5.3× smaller<!--/fact--> —
smaller, but *added*, since the document still carries the member the
column is derived from.

**Pushing the rank into SQL, re-measured.** A registered similarity
function inside an `ORDER BY … LIMIT k` is the obvious alternative, and
the suite measures it against the real column with the probe hoisted out
of the per-row call: <!--fact:vector.udf-->167 ms against 182 ms at 50,000 × 768, and 0.89–0.96× the fetch-and-rank across the grid — rough parity on speed<!--/fact-->.
The plan does not emit it, and after that measurement the reasons are not
speed: `bun` has no user-function API, so a plan that needed one would
exclude an executor outright; and an ordering decided in SQL cannot break
a tie by the document's own secondary keys, which is what the three
executors have to agree on.

**The rival, and the ceiling.** `sqlite-vec` is the extension built for
exactly this, and it is measured rather than described: it answers the
same probes in <!--fact:vector.rival-->34 ms against 193 ms at 50,000 × 768 — 5.6× in sqlite-vec's favour, out of a database 6.6× smaller that holds no documents<!--/fact-->,
over <!--fact:vector.agreement-->40 probes, no disagreements<!--/fact-->. It is a
loadable native extension, which is the one thing this store will not
require — it would exclude the wasm tab and stock `bun`, half the
execution story — so the comparison is published as what it is: a faster
engine you may prefer, and a dependency this one does not take. What
neither of them is, is an approximate index. Exact brute force is linear
in `n · d`, and the suite states the envelope as arithmetic rather than
opinion: <!--fact:vector.ceiling-->5.184 ns per vector component — one query reaches 100 ms at about 24,000 vectors of 768 dimensions and one second at about 250,000<!--/fact-->.
Past that this design is the wrong tool and no margin changes it; what
lies beyond is an approximate index, and this store does not have one.

The recall and refinement benchmarks that decide whether an approximate index is worth adding belong to the application that measures them, not to this repository. The generic store retains exact ranking; external ANN adapters must meet the declared oracle and lifecycle contract.

**One document, three executors, proven to agree.** As with the spatial
family, the k-nearest shapes of a committed corpus
(`test/json/fixtures/vector-corpus.json`) run through the JavaScript
engine, SQLite through the Node driver, and a real wasm build — indexed
and unindexed — and every entry must answer identically, including a
deliberate one-binary32-ulp near-tie and the windows that reach past the
scored rows into the tail the column cannot rank.

## Time series — the index, the ladder, the refinement

The physical declaration is one a model already has:

```json
{ "name": "by_series_at", "path": ["$.series", "$.at"] }
```

No `derive` kind, no column type, no host function, no extension. What
the planner adds is the reading of that index — a B-tree seeks as far
as its leading columns are decided, so a query that pins `series` with
an equality and ranges over `at` is a SEARCH, and one that only bounds
`at` is a scan the plan says so about.

```js
// native: SEARCH sample USING INDEX sample_by_series_at (gx_series=? AND gx_at>? AND gx_at<?)
await sample.execute({
  $for: { s: '$[*]' },
  $where: { $and: [
    { $eq: ['$s.series', 'sensor-a'] },
    { $ge: ['$s.at', from] },
    { $lt: ['$s.at', to] },
  ] },
  $orderby: [{ $key: '$s.at' }],
  $return: '$s',
});

// native: the same index, GROUP BY over integer bucket arithmetic
await sample.execute({ $resample: [
  { $for: { s: '$[*]' }, $where: { $eq: ['$s.series', 'sensor-a'] }, $return: '$s' },
  { every: 'PT1M', aggregate: 'max' },
] });

// hybrid: the index bounds the fetch, rollingSeries decides
await sample.execute({ $rolling: [
  { $for: { s: '$[*]' }, $where: { $eq: ['$s.series', 'sensor-a'] }, $return: '$s' },
  { width: 'PT1M', aggregate: 'mean', minPeriods: 30 },
] });
```

A bucket's `sum` or `mean` is pushed only over a reading the schema types
`integer`. Over a `number` the engine adds left to right, which no SQL sum
reproduces, so it is a named refinement (`floating-accumulation`) over the
fetch the series equality still bounds through the index, and `strict: true`
refuses it.
A `$time-bucket` grouping over a reading whose schema admits `null` is a named
refinement as well (`nullable-reading`): the engine refuses a `null` in the
sequence it aggregates (`JQ2001`), where a database skips it.

**The numbers, the loss included.** `benchmark/series.js` answers the
same range, the same buckets, the same rolling window and the same
as-of join over one seeded corpus by plain references, by the temporal
kernel, by a generic query document, by hand-written SQL and by the
store — every route checked against the others before a timing is
taken. At <!--fact:series.corpus-->100,000 samples at 1-second spacing, Node v24.22.1<!--/fact-->,
the store is measured three ways at once — <!--fact:series.storeShapes-->the planned range costs 3.8× the hand-written statement and 2485.2× the resident cut, and the index-bounded bucket (its mean added in the engine) 4.8× the hand-written GROUP BY, 1.1× SLOWER than the generic query route, and 294.1× the one-pass loop<!--/fact-->.
The range row is not the planner's price: the statement selects two
COLUMNS where the store renders and parses a whole JSON document per
row, which is what storing documents costs.

And what a refinement costs, with the loss in it: <!--fact:series.storeRefinement-->A window measured in time is not pushed: the store answers it at 18.7× the kernel over an array already in memory, over 100,000 candidates the index bounded. The batched as-of join reads 91,682 rows in 2 statements and costs 1426.0× fifty-one separate index reads — a bound is what it buys, not a speed-up. Without a tolerance the open side has no bound the probes imply, so the plan reads the data's own: the last instant each series carries at or before the earliest probe, folded to the least of them. That anchor is the extra statement, and what it saves depends on where the probes sit — evenly spread ones, as here, leave the least below them to skip.<!--/fact-->

**A refinement is named, never quiet.** `explain().series` reports
`mode` — `native`, `hybrid` or `engine` — the declared index the fetch
seeks through, the instant bounds it used, which kernel finished the
answer, and a reason code for every thing the database could not do:
`fill-policy`, `calendar-width`, `named-zone`, `rolling-refinement`,
`asof-refinement`, `unsupported-aggregate`, `nonliteral-spec`,
`instant-not-integer`, `missing-series-prefix`, `row-selector`,
`value-not-numeric`, `floating-accumulation`, `nullable-reading`, `nonnative-grouping`,
`invalid-spec`. `strict: true` refuses
every one of them before a statement runs, and the counts `explain()`
prints are the LAST ACTUAL execution's — `null` until the document has
run, because an estimate wearing a count's name is worse than no
number. Every path counts: a set residual, a row projection, a native
aggregate (whose `candidates` stays `null`, since no row reached the
engine and SQLite reports no visited-row count) and a cursor, which
counts as it is drained and is final when it settles — read
mid-iteration, `counts.partial` is `true`. `series.mode` follows the
plan mode: a selection the engine finishes is `hybrid` when the index
narrowed the fetch and `engine` when nothing did, never `native` on the
strength of an index alone.

**The as-of join is bounded, and the bound is the claim.** `$asof` with
the collection on the right reads the probes it was given, bounds the
fetch by their own span and by a membership test over their `by` keys,
and issues a FIXED number of statements whatever the probes number —
the failure mode a batch exists to refuse is one seek per left row, and
`test/db/statement-count.test.js` pins the count at 1, 10 and 200
probes. Without a `tolerance` the open side has no bound the probes
imply — the row that answers the earliest probe may lie arbitrarily far
before it — so the plan asks the database for the data's own: per
series, the last instant at or before that probe, folded to the least
of them. That anchor is one aggregate read through the same declared
index, bound through a typed slot, and it is the second statement.

What it saves depends on where the probes sit, so the benchmark
publishes the candidate count beside the timing rather than netting it
out, over probes spread evenly across the whole span — which is the
anchor at its worst, since the earliest of them has almost nothing
below it to skip. At fifty-one such probes over a hundred thousand rows
the batch still LOSES to fifty-one separate index reads. Few questions
of a large series belong to a batch; a join of two series does.

**`$overlaps` narrows through mapped bounds, and is exact over a declared
interval.** Type a member as an object whose `start` and `end` are both
required and both numeric, map each bound to a column, and the half-open
test pushes: two comparisons over the declared columns. Declare the
member an interval as well — `intervals: [{ name: 'slot', path: '$.span'
}]`, the bounds typed `integer` — and every stored span is a half-open one
of two safe integers for every writer: the store refuses the rest before
the statement, hook or no hook (`JD2003`), and a named CHECK on the table
refuses them from raw SQL (`JD2005`), so the conjunction is the operator
itself — exact, no residual, and a seek on the bound's index. Bound the
duration too (`maxDuration`, milliseconds) and the plan binds a lower
bound on the start as well — no span meeting the window began more than
that long before it — so both bounds of the start column are bound
whatever the window: on SQLite the start index is then sought between
them, where the one-sided seek read every span begun before the window;
PostgreSQL chooses its read per window, and read the index between the
two at every measured one.
Undeclared it stays a pre-filter: §8.16 RAISES on a span whose end is at
or before its start and no schema keyword forbids storing one, so the statement
keeps every inverted row and the operator raises over it exactly as it
would have — a comparison between two columns, which no index bounds, so
the fetch scans; what it buys is that the pruned rows never reach the
engine at all. An unmapped pair, a schema that admits a textual bound, or
a probe that is not itself a half-open span pushes nothing and names why
— `strict: true` answers `JD0010`. Declaring the interval on a collection
that already holds documents, changing it or removing it is a planned
migration (the CHECK added or dropped in place on PostgreSQL, one rebuild
of the collection on SQLite), refused `JD0021` before any step where stored
rows violate it, with their count and first keys
([MIGRATION-FORMAT §3](docs/MIGRATION-FORMAT.md#3-planning-and-the-wideningnarrowing-rule)).

**One corpus, five executors, proven to agree.** The committed temporal
corpus (`test/json/fixtures/series-corpus.json`) runs through the plain
references, the query vocabulary, `node:sqlite`, a real wasm build and
both drivers again with pushdown forced off — indexed and unindexed —
and every case must answer identically, plan mode and reason codes
included.

## Two backends, frankly

SQLite is the primary backend — 3.45 or newer, on `node:sqlite`,
`bun:sqlite`, or your injected wasm build — and **PostgreSQL 16+** is
the second, through `@jarenjs/db/postgres`:

```js
import { openStore } from '@jarenjs/db';
import { postgresDriver } from '@jarenjs/db/postgres';
import { Pool } from 'pg';                    // yours, not ours

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = await openStore(model, {
  driver: postgresDriver(pool, { schema: 'app' }),
});
```

The client is INJECTED. `@jarenjs/db` depends on nothing outside
`@jarenjs/*` and imports no PostgreSQL package; anything with
`connect()` answering `{ query(text, values), release?() }` will do, and
a `pg.Pool` is one as it stands. One client is acquired at open — or N
with `sessions: N`, each running one root call or transaction at a time,
so independent transactions overlap and the database settles them
([MODEL-FORMAT §5.1](docs/MODEL-FORMAT.md#51-transaction-ownership)) —
held for the store's life (a connection owns one savepoint stack) and
released exactly once at `close()`. The schema must exist and grant USAGE.
The original session search path is restored before reuse; failed cleanup
discards the client. See [PostgreSQL session ownership](docs/HOSTS.md#postgresql-sessions).

The same model, the same query documents and the same differential
oracle run on both. What differs is declared rather than discovered:

| | SQLite | PostgreSQL |
|---|---|---|
| documents | JSONB in a `BLOB` of a `STRICT` table | `jsonb` |
| an indexed path | a `VIRTUAL` generated column | a `STORED` one, guarded by `jsonb_typeof` |
| text ordering | the default `BINARY` collation | `COLLATE "C"`, which is the same bytes |
| a collection's order | the implicit `rowid` | a declared `rid bigserial` |
| an entity's row order (ties, and a plain `$.E[*]`) | its `rowid`: insertion order, but KEY order for an `integer` key, which is the `rowid` | its `rid`: insertion order, whatever the key — order by the key to answer alike |
| an entity key with `default: "auto"` | the `INTEGER PRIMARY KEY`: the largest key plus one, so a rolled-back number is handed out again | a `bigserial` sequence: a rolled-back insert leaves a gap, and an explicit key is not seen — the allocation that meets one is `JD2001` |
| `integer` and `number` | `INTEGER` and `REAL` | both `numeric` |
| a number another writer spelled by more digits than a double needs (a fraction, an exponent, an integer past the 64-bit ones) | SQLite's own conversion, which keeps the significant digits that fit its 64-bit accumulator (19 or 20) and drops the rest: one just past a tie between two doubles is the double nearer zero (`9007199254740993.0000000000000001` is 2^53, where the engine reads 2^53 + 2) to every native comparison, ordering, grouping and projected member; a document read whole is the engine's ([ARCHITECTURE](ARCHITECTURE.md), "SQLite's double is its own conversion's") | the `numeric` its digits spell, compared by the interval of decimals that round to the engine's double ([POSTGRESQL](docs/POSTGRESQL.md)) |
| a `boolean` member | `INTEGER` 1/0 | `smallint` 1/0 |
| an entity index over a declared expression | refused `JD0004`: only the registering connection computes the function | an index over the host's `sql` function, kept for every writer |
| an untyped indexed path | `ANY` — compares with anything | `jsonb` — a number comparison (a literal, an external, a membership list) ranges over the column in JSON's number order, which its index serves; any other comparison reads the document |
| configuration | the closed pragma set, read back at open | the operator's; `store.capabilities.pragmas` is all `null` |
| drift detection | the stored `CREATE` text, exactly | the structural check (columns, indexes, foreign keys), each index condition and generated column's expression read back from the catalog, and every trigger and rewrite rule on the table: a rule's program read field by field, any other one drift |
| managed change ledger | journal or native sessions, according to host | journal with durable bounded pages and optional notification hints |
| leased jobs / transactional outbox | shared queue and checkpoints | shared queue and checkpoints; concurrent row-locked claims |
| live queries | synchronous incremental/rerun; optional async resnapshot | optional bounded resnapshot over durable journal |
| maintenance (checkpoint, integrity, optimize) | yes | no — every one of them IS a pragma |
| a spatial `physical: 'rtree'` | an R\*Tree virtual table | the B-tree over the four edge columns, and `explain().prefilters[].via` says so |
| a transaction a statement failed in | continues | is aborted until it ends (`JD2088`, its COMMIT included, so nothing in it commits); catch-and-continue needs a nested `transaction()` |
| `ALTER TABLE` | additive only | additive changes alter the table in place; a change the planner expresses as a rebuild (a key, an enum, a type, a relation) rebuilds the table, writers waiting until it commits, which PostgreSQL supports only for an entity nothing else depends on: no foreign key references it, its own included, and no view reads it ([§10](docs/MIGRATION-FORMAT.md#10-the-rebuild-procedure)) |
| a string holding U+0000, or an unpaired surrogate | stored and read back as written in a document (an entity column refuses an unpaired surrogate, `JD2003`) | refused by `jsonb` (`JD2005`) — in a document, and in a key a point read looks up — so a replicated SQLite document carrying one cannot be applied ([replication](docs/REPLICATION-FORMAT.md)) |

PostgreSQL has bounded native cursors, finite admission, a read-back server
**statement timeout** and a labelled **row estimate** (the planner's, in
`explain().budget.estimatedRows`); SQLite's `statementTimeout` and `rowEstimates`
remain `false`. See [host limits and cleanup](docs/HOSTS.md#postgresql-sessions)
for native versus buffered modes and cancellation settlement. PostgreSQL journal
capture records participating managed writes; [its ordering and coverage](docs/LIVE-FORMAT.md#postgresql-managed-journals)
remain explicit. Portable replication uses SQLite session/journal capture and
PostgreSQL managed journal capture with native bounded cursors.
Cross-process concurrency on SQLite is its own story — WAL plus a busy
timeout, both set and visible on `store.capabilities`; on PostgreSQL it
is the server's, and a serialization failure or a deadlock arrives as
`class: 'busy'`, `retryable: true` — the same verdict, and the same
caller branch, a locked SQLite file gets.

### What PostgreSQL costs

`npm run benchmark:postgres -- --docs 500 --write` executes the same model and
queries against SQLite and an injected PostgreSQL endpoint, checks identical
answers, and records the operation costs. The ordinary recipe can show SQLite
alone; writing accepted evidence requires both engines. The committed
[result](../../benchmark/postgres-result.json) and source hashes feed this table.

<!--fact:postgres.portability-->

Measured 2026-12-12T12:56:28.015Z: 1000 documents, Node 24.20.0, SQLite 3.53.4, PostgreSQL 17.11 (Debian 17.11-1.pgdg12+2), pg 8.23.0. Durability settings: fsync=on, synchronous_commit=on, full_page_writes=on.

| Operation | SQLite ms | PostgreSQL ms | PG / SQLite | Client query calls per PG operation | Iterations |
|---|---:|---:|---:|---:|---:|
| open | 31.459 | 27.362 | 0.9× | 22 | 1 |
| insert | 0.015 | 0.638 | 42.0× | 1 | 1000 |
| get | 0.022 | 0.217 | 9.7× | 1 | 50 |
| indexed | 1.583 | 6.925 | 4.4× | 21 | 20 |
| scanned | 1.254 | 5.974 | 4.8× | 21 | 20 |
| range | 1.245 | 6.178 | 5.0× | 21 | 20 |
| transaction | 0.165 | 1.108 | 6.7× | 3 | 20 |
| migration (one index) | 30.595 | 205.137 | 6.7× | not separately counted | 1 |

Sequential insert throughput: SQLite 65907, PostgreSQL 1567 documents/second.

| First-row probe | SQLite | PostgreSQL |
|---|---:|---:|
| First row ms | 1.346 | 1.523 |
| First row plus cleanup ms | 1.485 | 1.956 |
| Returned rows | 1 | 1 |
| Fetched native rows / normalized bytes | not instrumented | 64 / 5661 |
| Session peak native frame rows / bytes | not instrumented | 64 / 5813 |
| Client query calls including cleanup | no network | 5 |
| Sampled RSS before / after MiB | 107.63 / 132.18 | 135.04 / 157.18 |
| Sampled heap before / after MiB | 32.46 / 31.89 | 43.85 / 46.08 |

After close: driver active=0, queued=0; native cursors=0, prepared statements=0; host pool total=1, idle=1, waiting=0.

Same-process sequential samples; client.query calls are SQL submissions, not TCP packet counts. Memory samples include shared process history and exclude server RSS. First row and cleanup are measured separately. No production latency claim.

<!--/fact-->

`client.query` counts SQL submissions, not physical packets. Native cursor reads
also pay BEGIN/DECLARE/FETCH/CLOSE/COMMIT costs to retain bounded rows and explicit
cleanup; the old buffered driver did not provide those bounds. First-row probes
return one item and close immediately. The reported peak frame spans the measured
session, including earlier full queries. Migration uses a second independent
shadow session. Memory samples are sequential observations of the same process,
not isolated backend peaks; PostgreSQL server memory is excluded.

Historical sample, retained from the earlier backend: 500 documents — PostgreSQL 17.5 in a container on the
same host, SQLite in memory, Node 24.19.0 — every row a loss except the
first, and every one expected:

| operation | ratio, PostgreSQL over SQLite |
|---|---|
| open the store (create or verify the shape) | 0.9× |
| insert one document | 14.5× |
| get one document by key | 12.8× |
| an indexed equality over 500 documents | 1.6× |
| an indexed range over 500 documents | 1.6× |
| an unindexed equality over 500 documents | 1.5× |
| one transaction with one write | 4.7× |
| apply one migration (one new index) | 4.3× |

This older sample used a different runtime, server profile and cursor strategy.
It is not an isolated before/after regression experiment. Higher ratios mean
more latency; do not infer a universal win from one operation or hide a cost by
switching native reads to unbounded buffering. Batch application work inside
bounded transactions where its atomicity permits. Your workload, network and
server configuration determine deployment costs.

## The relational half (phase B)

- **Entities and relations** (`x-entity`, MODEL-FORMAT §9): hybrid
  rows — key and mapped scalar columns beside one JSONB document —
  with real foreign keys (`PRAGMA foreign_keys` set AND verified),
  all three relation kinds, and derived epoch columns for indexed
  instant ranges.
- **One-statement graph loads** (§10): `entity('User').load({ include:
  { posts: { include: { comments: true } } } })` runs in exactly ONE
  statement regardless of depth or parent count — asserted by a
  counting driver in the tests, and published with statement counts
  beside the timings on the benchmark page. Keyset pagination when
  the ordering allows it, reported, never silent.
- **The unit of work** (§11): reads are plain deep-frozen JSON (no
  proxies, asserted); mutation is replacement; `saveChanges()` diffs
  snapshots into minimal parameterised statements in one transaction,
  with insert batching, `JD0040` cycle refusal, `JD2040` optimistic
  conflicts, and a report of every statement, fallback and count. Its
  fate is its transaction's: an enclosing rollback WITHDRAWS the advance,
  so a caller's retry plans the same statements again instead of
  reporting a success it never had.
- **Transaction ownership** (MODEL-FORMAT §5.1): the store a transaction
  callback receives IS the transaction — `tx.collection`, `tx.entity`,
  `tx.sync`, `tx.jobs`, `tx.saveChanges()`, and `tx.transaction()`
  nesting through its savepoint. A store-level handle is by construction
  somebody else: it holds the connection for its own extent, so an
  unrelated writer on a shared store keeps its own fate rather than
  sharing a rollback it knows nothing about. Contention waits under
  `queueTimeout` and then names itself `JD0012`, or refuses at once under
  `openStore(model, { transactions: 'strict' })` — a mode that governs
  store-level calls; a second `store.transaction` still queues. One store
  is safe for a handler per request. A transaction's options (`mode`,
  `signal`, `unitOfWork`, `retry`, `holdTimeoutMs`, `isolation`) are a closed
  set: an unknown or malformed one is `JD0013`. Retry and hold limits belong
  to the async root; synchronous and nested transactions refuse unsupported
  options as `JD0014`. A nested transaction also refuses what a
  savepoint cannot honour (`unitOfWork`, a writer lock the root did not
  take) as `JD0014`. Every `tx` view is pinned to its EXACT scope: a
  handle retained past its callback, or an outer handle used while an
  async inner savepoint is open, refuses `JD2070` instead of joining a
  transaction it does not own — and a transaction view carries no
  `close`, because it never owns the connection's lifetime. A root
  cursor (`collection.query()`, `entity.cursor()`, `entity.loadCursor()`)
  is admitted **per pull**: construction holds nothing, each `next()` and
  `return()` borrows the gate for one item's work and releases before it
  settles, so a paused consumer blocks no transaction and no pull ever
  reads another transaction's uncommitted row. On an in-thread driver
  its pulls settle in microtasks, so `yieldEvery: { rows, ms }` gives
  timers and I/O a turn between them. `store.live()` registers under
  the same gate through its initial query.
- **Named savepoints** (MODEL-FORMAT §5.2): `tx.savepoints.create /
  rollbackTo / release` give a live transaction checkpoint-and-continue
  without a sentinel exception — the target stays active after a
  rollback, `release` keeps the rows, labels never reach SQL, and the
  tracker, capture stream and `tx.jobs` outbox all agree with the
  database after every partial rollback. The synchronous twin is
  `tx.sync.savepoints`; a blank, duplicate or unknown label is `JD2071`.
- **Generated types**: `entityEmitModel` + `@jarenjs/emit` render the
  model into entity interfaces, input variants and an `EntityMetaMap`;
  `typedStore` (from `@jarenjs/db/typed`) types every read, checks
  every write, and widens `load` results by their include
  specification. A typed store is assignable to `Store`, a JSON model's
  (which declares no entity the types could check) included; a
  transaction's `tx.store` is a `TransactionStore`, which owns no store
  lifetime, so a boundary both pass through takes a `Pick<Store, …>` of
  the members it reads.
- **Membership** (§11.7): `link(own, member, target)` and `unlink` attach
  and detach one many-to-many membership at a time through the unit of
  work — written against the join table as it stands at save time, so a
  repeated save changes nothing.
- **The front door**: `@jarenjs/linq/db` opens this store behind a
  client typed from the model pen — `db.entities.Post.where((p) =>
  p.stars.ge(3))` is the chain over the entity set, pushed down;
  `db.entities.User.include((u) => u.posts, { where: (p) => p.stars.ge(3),
  take: 2 }).toArray()` emits exactly the `load` spec above and runs in
  the same one statement; `link`/`unlink` reach §11.7 and `live` the
  registration below. It imports this package as an optional peer; this
  package never imports it.
- **Relational migrations and the `jaren-db` CLI** (MIGRATION-FORMAT
  §§9–12): the strategy-table diff, the documented twelve-step table
  rebuild with `foreign_key_check` inside the transaction, shape
  EQUALITY against a fresh build as the acceptance criterion, drift
  detection, and `jaren-db check` for CI.

## Execution hosts

`@jarenjs/db/node-worker` exports `nodeWorkerDriver()` for SQLite off the caller
thread; `@jarenjs/db/node-pool` exports `nodeWorkerPoolDriver()` for one writer and
bounded read-only WAL workers. Both use the ordinary Store contract, with credited
row frames, generation fencing, queue refusals and inspected lifecycle metrics.
Async connections expose no `store.sync`. For live queries, configure the optional
`asyncLive()` helper and durable journal; the declared mode is `resnapshot`. See
[execution hosts](docs/HOSTS.md) for options, cleanup guarantees, native-call
shutdown limits, the browser persistence matrix and measured latency/memory losses.
Both hosts run under Bun too, and inside a `bun build --compile` executable that
ships `@jarenjs/db/worker-endpoint` beside it and names it with the drivers'
`endpoint` option ([the recipe](docs/HOSTS.md#bundled-and-compiled-executables)).

`statementCacheBound` (default 128) counts retained query plans and also bounds
the separate relational SQL cache. Evicted plans release their main and auxiliary
statements after active reads finish; lazy cursors remain usable. Explanations,
scan checks and completed `dataVersion()` reads release temporary statements.
A host's `maxStatements` counts physical handles, so allow capacity for fixed
CRUD statements, auxiliaries, each entity's up to 64 cached mutation statements
(an evicted one is released once its use settles) and active cursors as well as
cached plans. See the
[Store resource contract](docs/MODEL-FORMAT.md#4-the-driver-contract-and-the-synchronous-fast-path).

On the pool, `reads: 'parallel'` runs the classified root reads on the readers,
each in a committed snapshot of its own, while writes, transactions and tracked
reads keep the one gate (MODEL-FORMAT §5.1). Parallel reads on the pool, end to
end — every printed value is what the example answers when it runs:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '@jarenjs/db';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';

const model = {
  $model: '0.1',
  collections: {
    notes: {
      schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, body: { type: 'string' } } },
      key: '/id',
      indexes: [],
    },
  },
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-'));
const store = await openStore(model, {
  driver: nodeWorkerPoolDriver({ readers: 2 }), path: path.join(dir, 'app.db'), reads: 'parallel' });
const mode = store.capabilities.parallelReads;
// → 'parallel'
await store.collection('notes').put({ id: 'kept', body: 'committed' });

const during = await store.transaction(async (tx) => {
  await tx.collection('notes').put({ id: 'draft', body: 'not committed yet' });
  // a ROOT read from inside the callback runs on a reader, in the last
  // committed snapshot: it neither waits for this transaction nor sees its row
  return (await store.collection('notes').all()).map((note) => note.id);
});
// → [ 'kept' ]
const after = (await store.collection('notes').all()).map((note) => note.id);
// → [ 'kept', 'draft' ]

await store.close();
fs.rmSync(dir, { recursive: true, force: true });
```

Without `reads: 'parallel'` that root read would wait for the transaction it is
called from and refuse `JD0012` at `queueTimeout`. Each parallel read pays two
more round trips to its reader (its `BEGIN` and `COMMIT`); the host tables
measure what that costs sequential point reads beside what it gains concurrent ones.

## The reactive and durable half (phase C)

- **Change capture** (LIVE-FORMAT §§1–6): every committed write
  becomes an observable stream of RFC 6902 patches — from SQLite's
  own session changesets where the binding has them, from a write-path
  journal where it does not (`bun:sqlite`, Node worker connections). The
  wasm adapter probes the live session API and names a failed probe in
  `sessionReason`. One diff
  format runs store → patch → live query → O(k) render. Capture is
  opt-in; the overhead is published, not waved away.
- **Portable replication** ([REPLICATION-FORMAT](docs/REPLICATION-FORMAT.md)):
  opt-in replica identities, causal frontiers, bounded logical envelopes,
  durable replay receipts, explicit conflict evidence and snapshot resets.
  Data and acknowledgements commit together. Hosts supply transport and any
  conflict resolver; the default preserves both contenders and rejects the write.
- **Live queries** (LIVE-FORMAT §§7–13): `collection.live(document)`
  maintains a result as writes arrive and emits patches — incremental
  for `where` and `select`, an `orderBy` with or without a literal
  offset or limit, aggregates, single-level `groupBy` (a `@jarenjs/linq`
  `groupBy` followed by `select`/`where` steps included), unordered
  distinct projections and a
  spatial `where` over a derived index (the geofence; the normative
  maintenance table), indexed inner/left entity joins (flat self joins
  included), bounded graph projections and explicit two-level groups;
  re-run for other shapes,
  **declared, never silent** (`live.mode` names the reason).
  Unaffected rows stay reference-identical; a seeded oracle holds the
  maintained result equal to a fresh re-query after every mutation.
- **Event time** (LIVE-FORMAT §13): a `$resample` or `$rolling` view
  over a fixed width maintains exact event-time buckets and windows
  against a watermark the HOST supplies — never a clock — and a reading
  behind the declared lateness re-reads and emits a `lateData` record
  rather than being folded in as though it had arrived on time. A `sum`
  or `mean` equals a fresh run bit for bit: rows sharing an instant add in
  the table's order, and a rolling view folds the series again when its
  readings stop adding exactly.
- **Durable runs and the job queue** (JOBS-FORMAT, FLOW-FORMAT §7.6):
  a `@jarenjs/flow` DAG run checkpoints declared nodes and RESUMES
  after a crash; `store.jobs` leases work in one guarded statement (no
  distributed lock), retries with backoff, dead-letters, and reclaims
  expired leases as recovery (a crashed final attempt dead-letters). Every settling call carries a FENCE — the
  opaque token one claim mints, plus a lease that is still valid — so an
  expired or superseded attempt cannot mark a job done over the live
  one's result, and is told which of three things happened rather than
  answered `false`. `jobs.renew()` replaces a lease while a handler runs;
  the worker does it automatically, retries a renewal that failed for a
  mere storage reason, and aborts only an attempt whose lease is proven
  lost by a fence code. Settlement is exactly-once **against the store**
  — an external effect is still the handler's to make idempotent.
  Ownership follows the handle: root `store.jobs.*` and all worker I/O
  take the store gate and never join an open application transaction,
  while `tx.jobs` is the transactional outbox that co-commits with it;
  and `worker.stop()` quiesces every claim, renewal, checkpoint and
  settlement before it resolves, so closing the store releases the
  database file deterministically.
  DAG jobs inspect persisted workflow/input/task identity before reading
  checkpoint values. Exact canonical values establish identity; short hashes
  are diagnostic labels. On upgrade, legacy hash-only identities with saved
  node values refuse `JD2069`; empty matching runs upgrade under the fence.
  Finish a populated legacy run with its original runner, or deliberately
  use a new job id or the reset operation (JOBS-FORMAT §7).
  Every DAG task receives the attempt as its third argument — `jobId`,
  `assertLease(tx)` and `signal`, merged over the runner's `resources`
  option — so the transaction that publishes its result checks
  `assertLease(tx)` and an attempt that lost its job publishes nothing
  (JOBS-FORMAT §7).
  `jobs.reset(id, { expectedGeneration })` explicitly
  discards an inactive run's checkpoints and restarts it under a new fence;
  live leases and stale observations refuse (JOBS-FORMAT §10).
- **The browser** (`@jarenjs/db/wasm`): the same store, the same
  queries, the same live updates run on the official SQLite wasm build
  over a probed persistence ladder: isolated SharedArrayBuffer OPFS,
  header-free SAH-pool OPFS, atomic IndexedDB snapshots, then visibly
  non-durable memory. One tab owns the
  connection, others are clients. Proven in the `#/data` studio across
  Chromium, Firefox and WebKit, whose boot is a closed five-stage protocol
  (LIVE-FORMAT §11): every attempt ends ready or in a named, retryable
  `DATA_BOOT` failure, never a status line stuck at boot. The subpath exports the two helpers
  that studio is built on: `sqlite3Handle(sqlite3, { DbClass })` builds
  the injected handle from a loaded wasm module and the database class
  the host picks (`sqlite3.oo1.DB` in memory, the SAH-pool
  `OpfsSAHPoolDb` or `OpfsDb` for OPFS), and `adaptOo1Database(sqlite3, db)`
  wraps an oo1 database the host already opened. On the SAH-pool VFS the
  handle corrects the VFS's reserved-lock answer before the first statement,
  so a rollback journal left by a worker terminated mid-transaction is rolled
  back on the next writable open rather than leaving half-written pages
  behind. A read-only open keeps the pool's own answer and cannot roll back,
  so open writable first after a crash. A pool database the host opened
  itself and passes to `adaptOo1Database` is not corrected, because its
  first read may already have run. `indexedDbSnapshotHandle`
  adds bounded atomic persistence with asynchronous commit acknowledgements;
  its connection declares synchronous Store methods unavailable, and the studio
  uses explicit refresh after writes.
- **The runtime record** (`@jarenjs/core/runtime`): `openStore(model,
  { runtime })` and `migrate(target, migrations, { runtime })` take one
  frozen record — `{ now, uuid, random, zoneProvider }`, defaulting
  member for member to the platform's own — for the clock the capture
  log and the job queue stamp, the identifier a `uuid` identity and a
  `default: 'uuid'` allocate, the backoff jitter, and the zone provider
  a temporal spec naming a zone compiles through. The store hands it to
  the job engine it constructs, so a consumer configures it once, and a
  subsystem's own explicit option (`zoneProvider`, `jobs.now`,
  `jobs.random`) wins over the record's member. A query `deadline` is an
  absolute instant the caller computed and is compared against the
  record's `now` — before a statement runs and at every row boundary of
  a cursor or page — so a deterministic run computes its deadlines from
  the same clock the store reads.

### What an event-time view costs

`benchmark/live.js` maintains a 60 s bucket ladder and a 5 minute
rolling window over a seeded series and rewrites one reading per commit,
inside the lateness the view allows. The maintained rows are checked
against `resampleSeries` / `rollingSeries` over the **whole** collection
before a single timing is printed — a fast live view with the wrong
answer is not a fast live view — and the run exits non-zero if they
disagree.

<!--fact:live.eventTimeTable-->
| view | maintained | re-run | ratio |
|---|---:|---:|---:|
| bucket (60 s ladder, mean), 1000 rows | 132 µs | 1.09 ms | 8.3× |
| rolling (5 min window, mean), 1000 rows | 449 µs | 3.72 ms | 8.3× |
| bucket (60 s ladder, mean), 10000 rows | 149 µs | 10.6 ms | 71.4× |
| rolling (5 min window, mean), 10000 rows | 13.2 ms | 65.4 ms | 5.0× |
<!--/fact-->

The gain is <!--fact:live.eventTimeBand-->71.4× for the bucket and 5.0× for the rolling at 10,000 readings<!--/fact-->. A bucket
view is nearly flat in the series length, because a write folds one
bucket again and the rest of the ladder is untouched. A rolling view is
not, and the table says so: its answer is one row per reading, so the
emitted diff walks every one of them whatever changed. A bucket view
also holds one maintained entry per reading *plus* one per bucket, which
is over §12's default `maxMaintained` at ten thousand readings — the
bound errors rather than degrading, and raising it is a decision
somebody makes.

## Indexing a computed value

An index may name a computation instead of a member:

```js
const model = {
  $model: '0.1',
  collections: {
    users: {
      schema: { type: 'object', properties: { id: { type: 'string' }, email: { type: 'string' } } },
      key: '/id',
      indexes: [{
        name: 'by_lower_email',
        expression: { call: 'lower', args: [{ member: '$.email' }] },
        unique: true,
      }],
    },
  },
};

const store = await openStore(model, {
  driver: nodeDriver(),
  expressions: {
    lower: {
      arity: 1,
      deterministic: true,
      apply: (value) => String(value).toLowerCase(),  // SQLite registers this
      sql: 'lower',                                   // PostgreSQL calls its own
    },
  },
});

await store.collection('users').insert({ id: 'a', email: 'ANN@Example.COM' });
await store.collection('users').insert({ id: 'b', email: 'ann@example.com' });
// JD2001 — the unique index is over the LOWERED value
```

The expression is a closed AST — a member, a JSON scalar, or a call —
and **never SQL text**. The function is DECLARED by you and resolved at
open: an unknown name, a wrong arity, one not declared `deterministic`,
or a declaration missing the half this engine needs is `JD0004` before a
single statement runs. That is not ceremony: an index over a function is
a schema dependency, and a database whose column is computed by
`lower(…)` cannot be written from a connection that has no `lower`.

An entity declares the same `expression` in an `indexes` entry, over its
string members' columns. PostgreSQL keeps it as an index over the
declaration's `sql` function — `CREATE UNIQUE INDEX "User_by_lower_email"
ON "User" (lower(("email" COLLATE "default")))` — which the server computes
on every connection, so a raw SQL writer meets it and writes as before.
SQLite refuses it (`JD0004`, naming the index and the repair): a function
only the registering connection computes would leave every other writer
of the table unable to insert or delete a row. MODEL-FORMAT §7A has the
rules.

`@jarenjs/linq/model`'s `expressionIndex()` writes the same document
from a lambda: `expressionIndex({ call: 'lower', args: [(d) => d.email] },
{ unique: true })`.

## One file for several applications — namespaces

Several applications can keep their stores in one SQLite file, or in one
PostgreSQL schema, each in a namespace of its own. `openStore(model, { driver, path, namespace })`
names every object the model owns `<namespace>__<name>` — tables,
indexes, triggers, the migration history, the change log, the job queue
— while queries, the change log's records and `introspect()` keep the
model's names. Each namespace migrates its own chain, and a chain run in a
namespace holds only declared steps: the planner's own for each document's
endpoints, a guarded `table` step that `planTableMigration(connection, definition,
{ id, namespace })` planned there and renders again before it runs,
`jslt` and `query`; a `host` step or hand-written SQL is refused `JD0021` ([MIGRATION-FORMAT §6.2](docs/MIGRATION-FORMAT.md)). Without a
namespace every name is what it always was, so a file written before
namespaces opens unchanged as the default namespace.

A fresh namespace starts at today's model: a store opens on it, which
creates its tables, and the chain's first document is the zero-step one
from that model to itself. `moveIntoNamespace(source, target, { namespace,
migration, baseline })` brings an application's standalone file into the
shared one without writing it: a kept backup, SQLite's own renames on a
working copy, one immediate transaction that copies and verifies every
table, and a report as data. `dropNamespace(target, namespace)` undoes
it, on a SQLite file and on a PostgreSQL store's schema. On PostgreSQL
the move takes a schema's store into a namespace of another schema of the
same database, in one transaction checked against the source's catalog. A host that owns the whole file opens each namespace with `owner: {
held: true, id }` ([HOSTS](docs/HOSTS.md)); separate processes each own a
namespace with `owner: { id, leaseMs, scope: 'namespace' }`, a lease of that
namespace alone; the whole-file lease and a namespace's own exclude each
other ([HOSTS](docs/HOSTS.md#the-owner-lease)).

Namespaces in one file, end to end — every printed value is what the
example answers when it runs:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrate, migrationStatus, moveIntoNamespace, openStore, planModelMigration, sqliteDialect } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const keyed = (properties) => ({
  schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, ...properties } },
  key: '/id',
});
const invoicing = { $model: '0.1', collections: { invoices: keyed({ total: { type: 'number' } }) } };
const stock = { $model: '0.1', collections: { items: keyed({ count: { type: 'integer' } }) } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-file-'));
const shared = path.join(dir, 'suite.db');
const standalone = path.join(dir, 'stock.db');
const host = { held: true, id: `host-${process.pid}` };

// a fresh namespace: open at today's model, then record the zero-step document
const start = planModelMigration(invoicing, invoicing, { dialect: sqliteDialect, id: '0000-start' }).migration;
const invoices = await openStore(invoicing, { driver: nodeDriver(), path: shared, namespace: 'invoicing', owner: host });
await invoices.collection('invoices').insert({ id: 'inv-1', total: 120 });
const started = (await migrate({ driver: nodeDriver(), path: shared, namespace: 'invoicing' }, [start],
  { baseline: invoicing, model: invoicing })).applied;
// → [ '0000-start' ]

// an application's own file, moved into a namespace of the shared one
const own = await openStore(stock, { driver: nodeDriver(), path: standalone });
await own.collection('items').insert({ id: 'bolt', count: 40 });
await own.close();
const baseline = planModelMigration(stock, stock, { dialect: sqliteDialect, id: '0000-moved' }).migration;
const report = await moveIntoNamespace({ driver: nodeDriver(), path: standalone },
  { driver: nodeDriver(), path: shared }, { namespace: 'stock', migration: baseline, baseline: stock });
const moved = report.tables.map(({ table, sourceRows, targetRows }) => ({ table, sourceRows, targetRows }));
// → [ { table: 'stock__items', sourceRows: 1, targetRows: 1 } ]

// each namespace reads its own rows under its model's names
const items = await openStore(stock, { driver: nodeDriver(), path: shared, namespace: 'stock', owner: host });
const both = {
  invoices: await invoices.collection('invoices').execute([{ $for: { it: '$[*]' }, $return: '$it.id' }]),
  items: await items.collection('items').execute([{ $for: { it: '$[*]' }, $return: '$it.id' }]),
};
// → { invoices: [ 'inv-1' ], items: [ 'bolt' ] }
const status = await migrationStatus({ driver: nodeDriver(), path: shared, namespace: 'stock' }, [baseline], { model: stock });
const clean = { applied: status.applied, upToDate: status.upToDate, drift: status.drift };
// → { applied: [ '0000-moved' ], upToDate: true, drift: null }
await invoices.close();
await items.close();
```

## Reading a database back into a model

`store.introspect()` answers the `jaren-model` document a live
database's shape says it is, and a report of everything the shape
cannot carry:

```js
const { model, report } = await store.introspect({ keys: { users: '/id' } });
// model  — a jaren-model document: collections, keys, indexes with their paths,
//          entities with their keys, unique/indexed columns and foreign keys
// report — [{ code, object, detail }], sorted, one row per gap
```

It issues no DDL and no DML — every statement it runs begins `SELECT` —
so reading a production database is a read. `jaren-db introspect --store
<db>` is the same read at the command line: the model as JSON, each report
row a line on standard error, `--triggers` the trigger reader, and
`--model <model>` the reading a store's own `introspect()` gives against that
model, a CHECK it does not declare an `unmapped-constraint` line
(MIGRATION-FORMAT §11). What comes back is exact
where the shape carries the fact and REPORTED where it does not: a
document's unindexed members are not in the physical shape
(`document-members`), a text key column cannot say which member filled
it (`key-source` — `options.keys` supplies the pointer), a view cannot
be declared (`unmapped-view`), a foreign key cannot say which side
declared the edge (`ambiguous-relation`), a table whose name is no identifier
(`My Table`, `123x`) is no collection or entity a model can declare
(`unmapped-table`), and on PostgreSQL a number column whose type holds a
`NaN` no validated CHECK refuses comes back with the statement that guards
it (`unguarded-number`). On SQLite the untyped column of an indexed member of
several types records only how it reads: a member whose union lists `number`
first comes back as a union of every kind behind `number` (`['number',
'string', 'boolean', 'object', 'array', 'null']`, which plans the same read),
any other untyped (`{}`), and either way the union's own types are an
`unmapped-type` row. On PostgreSQL the `jsonb` column of a member whose union
lists a container first comes back, beside an index over it alone, as
`['object', 'array', ...the scalar kinds its indexes beside key, 'null']`
(without `object` where a path read unguarded steps into it by an index), which
plans the same column and indexes; which container and whether `null` are an
`unmapped-type` row too. A many-to-many edge is declared on the first of its two
entities as the other's name pluralised, qualified by the join table's name
where a column or another edge already has that member. A foreign key comes
back as the typed property it is, with the edge declared beside it: a
one-to-many on the parent (`many: true`, `via` naming the property, the child's
name pluralised as the member), or, where the key is unique, a one-to-one on
the child. A key a model cannot declare — over several columns, to a column that
is not the entity's single key, typed unlike that key, with an ON UPDATE action or
an ON DELETE action the model has no word for (anything but `cascade`,
`restrict` and `setNull`), to a table that is not an entity — is an
`unmapped-constraint` row and stays out of the model. `strict: true` refuses rather
than answering a partial model. The rule programs of a store-owned entity
([MODEL-FORMAT §13.4](docs/MODEL-FORMAT.md#134-database-enforcement)) are read
back on SQLite and PostgreSQL with the trigger reader (`introspect({ triggers: sqliteTriggers })`)
as the `invariants` that plan exactly the programs the table holds; without the
reader, in a store namespace on PostgreSQL, and where they read otherwise they are
reported as `unmapped-object` rows and left as they are: the derived model
declares no `invariants`, so it neither opens over that table (`JD0002`, an
undeclared trigger) nor migrates to the authored model (the plan's
`CREATE`s meet the installed programs and fail `JD0023`) — the model that
declares the rules is the one that opens it.

Scalar enum CHECKs on mapped entity columns are recovered from both
catalogs. An entity's indexes come back as a model declares them: a
one-column index named `<Entity>_<member>` that is exactly the index the
flag plans as that property's `unique` or `index`, every other one as an
entry of its `indexes`, and a partial index's condition as its `where` only
where the condition reads back into the query grammar and renders to
exactly what the database holds. That `where` is the reader's canonical
form — a boolean compared as the stored `1` or `0`, a one-item `$seq` as a
plain `$eq`, nested `$and`/`$or` flattened — equal in meaning and in the SQL
it renders to the condition as declared. An index over a declared
expression comes back as its `expression` entry where `introspect({
expressions })` reads its key back by the declarations. An index no model
could declare — over any other expression, an unmapped column or the row identity; with an
`INCLUDE` column, an operator class, a collation or a key order of its own;
whose name another planned object already takes with ASCII case folded —
is reported as `unmapped-index`, never derived as an index it is not. A
collection's partial index comes back with its `where` read as an entity's
is, over the top-level members of one scalar type the collection maps,
together with the indexes beside it (another kind of its member on
PostgreSQL, a container key on SQLite), where the condition renders to
exactly what the index holds; any other one is reported as `unmapped-index`. A collection's declared interval comes
back as its `intervals` entry, read from the one CHECK the store writes for
it, the span's bounds required and typed `integer`; a collection whose
derived column the store writes (the mapping of PostgreSQL, and of a SQLite
host without deterministic functions) is not read as a collection at all —
its table comes back as an entity with loss rows — as before. CHECKs outside the
complete scalar enum grammar, including NULL lists, collation-dependent
equality and unproven type conversions, and an interval CHECK of another
shape or name, or one added `NOT VALID`, remain
`unmapped-constraint`. A store's own `introspect()` reads its tables against
the model it opened with: on a table that model owns, an enum or interval
CHECK it does not declare — one added behind the store's back on PostgreSQL,
whose open keeps such a CHECK apart from the table — is `unmapped-constraint`
as well, never a declaration folded into the derived model.
`introspectModel(connection)`, which has no model, and a table the store's
model does not own read each such CHECK as the declaration it spells.

The derived model reproduces the physical shape — tables, keys, mapped
columns, foreign keys and the indexes above — not the schema that made it:
it requires only the keys, types each member as its column reads back, and
leaves out what the shape does not carry. It opens the database it was read from and is usable as a migration's
`from` (a foreign key it could not declare aside): read a database, plan against your declared model, and an
unchanged shape plans no index change — but the plan still carries what
the shape could not tell: a drafted transform where the declared schema
requires or types more, and a table rebuild where a `lossy-type` column's
declared type is not the derived one. A collection's partial index is not derived, nor a
generated column only it reads, so a plan from such a model adds a column
the database already has. SQLite and PostgreSQL derive the same logical
model from equivalent databases — same collections, same keys, same index
names and paths, same report rows — save the differences their mappings
state, each a `lossy-type` row where a column type holds two schema types:
SQLite's `INTEGER` holds `integer` and `boolean` members; PostgreSQL's
`numeric` holds `integer` and `number`, so an `integer` member reads back
as `number`, and its `smallint` holds a `boolean`, which reads back as an
`integer`. On PostgreSQL a derived model whose entity has a `boolean`
member therefore does not reopen the database it was read from (`JD0002`:
its `integer` member plans `numeric` over the `smallint` column) until the
member is typed `boolean` again — and an index condition's `1` or `0` on
that member is then written `true` or `false`.

## Replication and external-write boundaries

The portable replication engine supplies replica identities, causal frontiers,
bounded logical envelopes, durable replay receipts, conflict evidence and snapshot
resets. Data and acknowledgements commit together; hosts supply transport and any
conflict resolver. The default preserves both contenders and rejects the write.
See [REPLICATION-FORMAT](docs/REPLICATION-FORMAT.md) for the current contract.

Capture observes participating Store writes on qualified SQLite and PostgreSQL
hosts. Arbitrary SQL from another connection is not a fine-grained journal
event; SQLite's `dataVersion()` provides coarse invalidation, and a live query
reads the store again on `store.refreshLive()` or, with `live: { pollMs }`,
when that counter moves ([LIVE-FORMAT §6](docs/LIVE-FORMAT.md)). Adopted triggers
and unsupported layouts retain explicit capture limits. PostgreSQL uses the
same managed replication engine and receipts; enrollment requires permanent
managed tables with deferrable foreign keys and no external trigger effects.

## Operating a store — configuration, maintenance, backup, cancellation, the queue

Everything an operator does to a production SQLite database is a typed
operation with a capability, a cancellation and an error class; none of
it needs raw SQL or the raw handle. The rules, in one place:

- **Configuration is a closed, validated set, read back.** Eight
  connection pragmas are `openStore` options — `busyTimeout`,
  `journalMode`, `synchronous`, `walAutocheckpoint`, `journalSizeLimit`,
  `cacheSize`, `mmapSize`, `tempStore` — validated before anything
  reaches SQL. An option naming any other pragma is refused (`JD0006`),
  one the driver or the store kind cannot apply is refused (`JD0007`),
  and after the open every declared pragma is read back:
  `store.capabilities.pragmas` carries the values the connection
  actually has, and an explicitly requested value the engine did not
  take refuses the open (`JD0008`) rather than leaving a store that
  believes a configuration it does not have.
- **Maintenance is four typed operations under the store gate** —
  `checkpoint({ mode })`, `integrityCheck({ limit })`, `foreignKeyCheck()`,
  `optimize()` — each answering SQLite's own row as typed data, refused
  by code (`JD2077`) exactly where `capabilities.maintenance` says
  `false` (a read-only store for the two that write; a binding that
  declares one absent). Corruption an integrity check finds is its
  RESULT, never a throw.
- **A backup is published whole or not at all.** `backupTo(path)` copies
  a live store page by page — on Node while writers proceed, on Bun with
  the store's calls waiting for the copy — into a temporary sibling in
  the same directory, and renames it onto the target only once the
  platform reported the copy complete; a cancelled (`JD2079`) or failed
  copy leaves neither the target nor the temporary file, and a target
  whose `-wal` holds frames or whose `-journal` is hot — SQLite would
  replay either into the copy — is never replaced (`JD2078`). Where it
  goes, how it is named, rotated or encrypted is the host's.
- **Cancellation is honoured where the driver can honour it, and the
  report says where.** `capabilities.cancellation` states the
  granularity per lifecycle — `query: 'row'`, `queue: true`, `migration:
  'step'`, `maintenance: 'statement'`, `backup: 'page'`, `midStatement:
  false` — and every operation with more than one unit of work takes
  `{ signal, deadline }` on the store's injected clock. A cursor over a
  binding with no lazy iterator says `streaming: 'buffered'` with a
  driver barrier instead of a row stream it cannot deliver.
- **One classification of driver failures.** A locked, full, read-only,
  corrupt or unopenable database arrives under one code with a stable
  `class` and a `retryable` verdict from every path alike (`JD2005`
  busy, `JD2082`–`JD2085`; `JD0002` at open), the driver's error as
  `cause`; a pushed integer aggregate past int64 is answered by the
  engine as the coded residual it always was elsewhere.
- **The queue is administrable, never scheduled.** `store.jobs.page`,
  `cancel` (through the lease fence), `requeue` and `sweep` (with a
  required horizon) are mechanisms; WHEN to sweep or cancel is the
  host's call, and priority classes stay a documented non-goal.
- **A transaction is retried only when asked, and can be bounded.**
  `store.transaction(fn, { retry: { attempts, baseMs?, maxMs? } })`
  re-runs the whole body — every attempt a complete transaction through
  the gate, on a fresh unit of work, with `tx.attempt` its number — and
  only after a failure that says a retry is safe: `class: 'busy'`,
  `retryable: true`, the commit's outcome known. The body's own error,
  a lost connection, an ambiguous COMMIT and an expired hold surface
  after the attempt that met them, the error carrying `attempts`.
  `holdTimeoutMs` — per store at open, per call on the transaction —
  bounds how long a body may hold the connection once it has begun: at
  the limit the transaction is rolled back and the connection handed
  on, every later call through the body's handle refuses `JD2098`, and
  the caller hears `JD2098` with `{ holdTimeoutMs, elapsedMs }` once the
  body settles. Both belong to the asynchronous root transaction
  (`JD0014` on the synchronous twin and on a nested one).
- **`immediate` is the writer lock, `isolation` a floor, `owner` a
  lease.** `mode: 'immediate'` takes the store's writer lock before the
  body runs — SQLite's `BEGIN IMMEDIATE`, PostgreSQL's advisory lock
  after `BEGIN` — so two read-then-write bodies never lose an update to
  each other. `isolation` (per store at open, per call on the
  transaction) runs the level asked for or a stronger one, and
  `tx.isolation` reports it: PostgreSQL runs all three levels, SQLite
  runs every transaction serializably. `owner: { id, leaseMs }` opens the
  store as its database's single writable owner: a second store that asks
  while the lease is held is refused `JD2061`, naming the holder and when
  its lease ends ([HOSTS](docs/HOSTS.md#the-owner-lease)). `owner: {
  held: true, id }` is the host's word instead: no lease, no renewal, so
  one process opens a store per namespace of one file, from any thread.
- **A plain collection has compare-and-set.** `patch` reads and writes in
  one write transaction (on PostgreSQL it locks the row, never the
  store), so a leading `test` holds across processes and the document
  validated is the document written; `put`, `patch` and `delete` take
  `{ expect: { path, value } }` and refuse `JD2040` when the stored
  document no longer holds it; a patch that changes nothing writes
  nothing. `collection.all()` is every document, always an array —
  `execute('$[*]')` answers a sequence (`undefined`, one bare value, or
  an array) — and `collection.list(document)` is any query's items so,
  one entry per item, an array-valued item one entry.
- **Many resident stores share one prepared model.** A host that keeps a
  store open per tenant prepares the model once —
  `prepareModel(model, { expressions })` — and opens every store from the
  value it answers: `openStore(prepared, options)` skips the
  normalization a plain open repeats, and every store opened from it
  shares that one frozen normalization. The value is frozen and holds a
  frozen copy of the document as `prepared.model`, so a later change to
  the caller's document reaches no store, and `compileSchema` is handed
  the copy's schema objects. Connections, the owner lease, the unit of
  work and every other part of a store stay per store; the entity
  mapping is compiled per open, because each open marks it for its own
  database. A model the plain open refuses is refused by `prepareModel`
  with the same error; `expressions` are part of the prepared value, so
  an open whose `expressions` declare a function the model calls
  otherwise is `JD0009` (a name the model never calls is no
  disagreement); and a value this copy of the
  package did not prepare (another copy's, another release's, or a
  hand-made one) is `JD0005`. The migration entry points (`migrate`,
  `planMigration`, `planModelMigration`, `adoptMigrationHistory`) take the
  model document, not a prepared value.

```js
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const store = await openStore(model, {
  driver: nodeDriver(), path: 'app.db', jobs: true,
  synchronous: 'normal', cacheSize: -8000, walAutocheckpoint: 250,
});
// the values the CONNECTION has, read back — not the request
const { journalMode, synchronous } = store.capabilities.pragmas;

const checkpoint = await store.checkpoint({ mode: 'truncate' });   // { busy, logFrames, checkpointedFrames }
const health = await store.integrityCheck();                        // { ok, problems }
const copy = await store.backupTo('backups/app.db', {
  rate: 64,
  onProgress: ({ totalPages, remainingPages }) => report(totalPages - remainingPages, totalPages),
  signal: controller.signal,                                        // JD2079 between pages, nothing left behind
});

for await (const job of store.jobs.page({ state: 'failed', kind: 'mail' })) await store.jobs.requeue(job.id);
await store.jobs.sweep({ settledBefore: Date.now() - 7 * 24 * 3600 * 1000 });
// a host sharing the store with others counts and keeps only its own kinds
const mine = await store.jobs.counts({ kinds: ['mail', 'mail.fire'] }); // { pending, leased, done, …, pendingKinds }
await store.jobs.sweep({ settledBefore: Date.now() - 30 * 24 * 3600 * 1000, kinds: ['mail', 'mail.fire'] });

try {
  await store.collection('users').insert(user);
}
catch (error) {
  if (error.class === 'busy' && error.retryable) scheduleRetry(); // one class, whichever path met it
  else throw error;
}
```

Retry and the hold limit, end to end — two connections to one file
stand in for two processes, and every printed value is what the example
answers when it runs:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const model = {
  $model: '0.1',
  collections: {
    counters: {
      schema: {
        type: 'object',
        required: ['id', 'n'],
        properties: { id: { type: 'string' }, n: { type: 'integer' } },
      },
      key: '/id',
      indexes: [],
    },
  },
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counters-'));
const file = path.join(dir, 'app.db');
const store = await openStore(model, { driver: nodeDriver(), path: file, holdTimeoutMs: 5_000 });
const elsewhere = await openStore(model, { driver: nodeDriver(), path: file });
await store.collection('counters').put({ id: 'orders', n: 0 });

// read, then write — and on the first attempt the other connection
// commits in between: SQLite refuses the read→write upgrade with a busy
// its handler cannot wait out, so `retry` runs the whole body again
const claimed = await store.transaction(async (tx) => {
  const counter = await tx.collection('counters').get('orders');
  if (tx.attempt === 1) await elsewhere.collection('counters').put({ id: 'orders', n: 41 });
  const n = (counter?.n ?? 0) + 1;
  await tx.collection('counters').put({ id: 'orders', n });
  return { n, attempt: tx.attempt };
}, { retry: { attempts: 3 } });
// → { n: 42, attempt: 2 }

// a body that holds the connection past its limit is rolled back AT the
// limit and the connection handed on; the caller hears JD2098 once the
// body settles, and nothing the body wrote remains
const expired = await store.transaction(async (tx) => {
  await tx.collection('counters').put({ id: 'orders', n: 0 });
  await new Promise((resolve) => setTimeout(resolve, 250));   // a slow call, made inside the transaction
  await tx.collection('counters').put({ id: 'late', n: 1 });  // refused: the handle is fenced
}, { holdTimeoutMs: 100 }).catch((error) => error);
const { code, holdTimeoutMs } = expired;
// → { code: 'JD2098', holdTimeoutMs: 100 }
const after = (await store.collection('counters').get('orders'))?.n;
// → 42

await elsewhere.close();
await store.close();
fs.rmSync(dir, { recursive: true, force: true });
```

`retry` and `holdTimeoutMs` are typed on `TransactionScopeOptions`, the
rejection as `HoldTimeoutError` (`code: 'JD2098'`, `holdTimeoutMs`,
`elapsedMs`), and `tx.attempt` on every transaction view — the linq
client forwards all three ([DB-CLIENT](../linq/docs/DB-CLIENT.md)).

The writer lock, the isolation floor and the owner lease, end to end on
one file — every printed value is what the example answers when it runs:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const model = {
  $model: '0.1',
  collections: {
    counters: {
      schema: {
        type: 'object',
        required: ['id', 'n'],
        properties: { id: { type: 'string' }, n: { type: 'integer' } },
      },
      key: '/id',
      indexes: [],
    },
  },
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-'));
const file = path.join(dir, 'app.db');

// the single writable owner of the file, for as long as it is open
const store = await openStore(model, {
  driver: nodeDriver(), path: file, owner: { id: 'api-1', leaseMs: 30_000 },
});
const { owner, isolation } = store.capabilities;
// → { owner: 'lease', isolation: [ 'serializable' ] }
const writerLock = store.capabilities.immediateTransactions;
// → true

// a second owner is refused by name; a read-only store is never refused
const second = await openStore(model, { driver: nodeDriver(), path: file, owner: { id: 'api-2' } })
  .catch((error) => error);
const refusal = { code: second.code, holder: second.owner, retryable: second.retryable };
// → { code: 'JD2061', holder: 'api-1', retryable: true }

// read, then write, under the writer lock; the floor asked for is
// `repeatable read`, and SQLite runs every transaction serializably
await store.collection('counters').put({ id: 'orders', n: 41 });
const ran = await store.transaction(async (tx) => {
  const counter = await tx.collection('counters').get('orders');
  await tx.collection('counters').put({ id: 'orders', n: counter.n + 1 });
  return { n: counter.n + 1, level: tx.isolation };
}, { mode: 'immediate', isolation: 'repeatable read' });
// → { n: 42, level: 'serializable' }

// close() gives the lease back at once: the next owner opens
await store.close();
const next = await openStore(model, { driver: nodeDriver(), path: file, owner: { id: 'api-2' } });
const reopened = (await next.collection('counters').get('orders'))?.n;
// → 42

await next.close();
fs.rmSync(dir, { recursive: true, force: true });
```

`isolation` is typed as `IsolationLevel` on the open options, the
transaction options and `tx.isolation`, `owner` as `StoreOwner`, and the
refusal as `OwnerError` (`code: 'JD2061'`, `owner`, `expiresAt`).

Compare-and-set on a plain collection, and every document as an array —
every printed value is what the example answers when it runs:

```js
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const model = {
  $model: '0.1',
  collections: {
    accounts: {
      schema: {
        type: 'object',
        required: ['id', 'revision', 'balance'],
        properties: { id: { type: 'string' }, revision: { type: 'integer' }, balance: { type: 'integer' } },
      },
      key: '/id',
      indexes: [],
    },
  },
};
const store = await openStore(model, { driver: nodeDriver() });
const accounts = store.collection('accounts');
await accounts.put({ id: 'a', revision: 1, balance: 10 });
await accounts.put({ id: 'b', revision: 1, balance: 5 });

// a write that holds only if the stored revision is still the one this
// caller read — here it is not, so nothing is written
const stale = await accounts.put({ id: 'a', revision: 2, balance: 0 }, undefined,
  { expect: { path: '/revision', value: 0 } }).catch((error) => error.code);
// → 'JD2040'

// a leading test is a compare-and-set: read and written in one transaction
const moved = await accounts.patch('a', [
  { op: 'test', path: '/revision', value: 1 },
  { op: 'replace', path: '/revision', value: 2 },
  { op: 'replace', path: '/balance', value: 7 },
]);
// → { id: 'a', revision: 2, balance: 7 }

// every document, always an array, in the order execute('$[*]') visits them
const ids = (await accounts.all()).map((account) => account.id);
// → [ 'a', 'b' ]

await store.close();
```

`expect` is typed as `WriteOptions` on `put`, `patch` and `delete`,
`all()` answers `T[]` and `list<R>()` answers `R[]` on `Collection<T>` and
`SyncCollection<T>`; the typed client's collection handle forwards them,
where `all(predicate)` stays the chain's quantifier.

The normative contract is [MODEL-FORMAT](docs/MODEL-FORMAT.md) §4 (the
pragma set, the maintenance and backup rules, the cancellation report)
and §7 (the codes and the classifier); the queue's administration is
[JOBS-FORMAT](docs/JOBS-FORMAT.md) §10; a migration's cancellation and
its side-effect-free status read are in
[MIGRATION-FORMAT](docs/MIGRATION-FORMAT.md) §6.

## What this is not — every non-claim in one place

- **SQLite and PostgreSQL have different capabilities.** Both backends ship;
  PostgreSQL provides managed journal capture, the shared leased queue and
  optional durable-feed wake hints, bounded managed replication and opt-in
  asynchronous live resnapshots. Sessions, synchronous incremental live queries
  and pragma maintenance retain their separate qualifications/refusals.
  See the dialect table and host contracts.
- **Replication transport is supplied by the host.** Portable logical replication
  ships; arbitrary external writes are not captured as local row events.
- **SQLite rounds a decimal by the digits it keeps.** A number another writer
  spelled past 19 or 20 significant digits, just past a tie between two
  doubles, is the double nearer zero to every native read of the member on
  SQLite; the engine and a document read whole read the other. See the
  dialect table.
- **No statement timeout** on SQLite (the drivers expose no interrupt;
  the capability slot is honestly `false`), and no row estimates there
  either; PostgreSQL's planner gives a labelled one.
- **Not safe for mutually hostile tenants** without the profile's
  mandatory predicate — SECURITY states the claims and non-claims.
- **The job queue coordinates one database.** A shared SQLite file
  over a NETWORK FILESYSTEM (NFS, SMB, many container volume mounts) is
  NOT a safe coordination substrate — SQLite's locking is unreliable
  there. Same-host processes over WAL are SQLite's supported topology.
  PostgreSQL supports independent clients and hosts through row-locked claims;
  their epoch clocks must be comparable. Separate databases need an idempotent
  relay. No priority classes, no cron, no workflow compensation.
- **Live-query maintenance is limited to the declared table** (§7);
  indexed joins and graph projections require bounded dependencies. Entity
  offset windows, unindexed joins and every shape the table does not list
  re-run, reported; a load specification is no live document (`JD0033`).
- **`eventTime.retention` bounds repair work, not memory.** It is the
  horizon a view claims and is checked against the window it maintains;
  the maintained state is still bounded by `live.maxMaintained`, and no
  version of this compacts a bucket's rows away.
- **Browser storage is probed.** The canonical wasm build supports session
  capture after a disposable live probe. Failed session probes select journal
  capture. OPFS, IndexedDB snapshots and memory have explicit capability and
  durability differences; see [execution hosts](docs/HOSTS.md).
- **Remaining boundaries**: untyped and opaque grouped/projection shapes stay
  open (MODEL-FORMAT §10.6 and the roadmap); portable capture is
  [LIVE-FORMAT §4](docs/LIVE-FORMAT.md#4-capture-modes-and-their-limitations)'s
  limits. The live
  shapes that re-run ([LIVE-FORMAT §7](docs/LIVE-FORMAT.md#7-live-queries-the-maintenance-table)),
  introspection outside the model vocabulary
  ([MODEL-FORMAT §1](docs/MODEL-FORMAT.md#1-scope)) and federation in fetch
  order are the contract.

The normative formats are
[docs/MODEL-FORMAT.md](docs/MODEL-FORMAT.md) (storage §§1–7, safe
profile §8, entities §9, relational translation §10, the unit of work
§11), [docs/MIGRATION-FORMAT.md](docs/MIGRATION-FORMAT.md) (documents
§§1–8, relational changes §§9–12),
[docs/LIVE-FORMAT.md](docs/LIVE-FORMAT.md) (capture §§1–6, live queries
§§7–12, event time §13) and [docs/JOBS-FORMAT.md](docs/JOBS-FORMAT.md) (the durable
queue §§1–9); the seams, the pushdown contract and every engine are in
[ARCHITECTURE.md](ARCHITECTURE.md); the benchmark methodology is in
[benchmark/README.md](../../benchmark/README.md).

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.db-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/db/async-live` | JavaScript | declared |
| `@jarenjs/db/temporals` | JavaScript | declared |
| `@jarenjs/db/schedules` | JavaScript | declared |
| `@jarenjs/db/node-process` | JavaScript | declared |
| `@jarenjs/db/search` | JavaScript | declared |
| `@jarenjs/db/trigger-rules` | JavaScript | declared |
| `@jarenjs/db` | JavaScript | declared |
| `@jarenjs/db/node` | JavaScript | declared |
| `@jarenjs/db/postgres` | JavaScript | declared |
| `@jarenjs/db/bun` | JavaScript | declared |
| `@jarenjs/db/wasm` | JavaScript | declared |
| `@jarenjs/db/typed` | JavaScript | declared |
| `@jarenjs/db/app` | JavaScript | declared |
| `@jarenjs/db/schemas/jaren-migration.draft-07.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-migration.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-model.authoring.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-model.draft-07.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-model.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-replication-snapshot.draft-07.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-replication-snapshot.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-replication.draft-07.schema.json` | schema | — |
| `@jarenjs/db/schemas/jaren-replication.schema.json` | schema | — |
| `@jarenjs/db/package.json` | metadata | — |
| `@jarenjs/db/node-worker` | JavaScript | declared |
| `@jarenjs/db/node-pool` | JavaScript | declared |
| `@jarenjs/db/worker-endpoint` | JavaScript | declared |
| `@jarenjs/db/relational` | JavaScript | declared |
| `@jarenjs/db/query` | JavaScript | declared |
| `@jarenjs/db/model` | JavaScript | declared |
| `@jarenjs/db/entity` | JavaScript | declared |
<!--/fact-->


Document-only migrations also accept named files:
`jaren-db documents --migrations migrations --in users=users.json --in events=events.jsonl --out migrated.json`.
The output is one atomically published collection bundle; read it with
`--format collections`. Assertion plans expose provider, ordered-fold and
bounded materialization strategies through `onAssertionPlan`.
See [MIGRATION-FORMAT §6 and §11](docs/MIGRATION-FORMAT.md).

Collection constructor projections can include a whole row beside member
paths. Group ordering lowers count/min/max expressions and integer sums and
averages, including aggregates used only for sorting; a floating SUM/AVG
ordering remains in the engine to preserve floating-point accumulation order.
Parameterized distance bounds bind both
centre and radius through the spatial index, with full-query fallback for
invalid, polar and antimeridian probes.

Live collection groups now maintain multiple keys, any return that reads only
the group — its keys, aggregates and arithmetic over them, the rows themselves
— unordered distinct projections of one scalar member path, and count/sum/avg/min/max over
such group results. Only affected groups are reevaluated in source order; a
final aggregate folds the retained group outputs in first-appearance order. A
group that reads a row bare — copied whole, under `$get`, in a nested query,
as its key — depends on every member of it. Input documents and group
outputs consume both state-entry and byte credits, so a return that copies
rows charges their bytes twice, and a group over more rows than
`live.maxMaintained` is `JD2060` (`mode: 'rerun'` serves it). Ordered and
windowed groups, and a document using a registered operator or a zoned group
key or projection, re-run with the reason named. See
[LIVE-FORMAT](docs/LIVE-FORMAT.md) for the supported shapes and measured costs.


## Existing relational stores

Use `readSchema(connection)` for physical inventory, then declare an entity's
`physical` table, ordered keys and column codecs and open with `{ adopt: true }`.
Opening verifies the existing shape and emits no DDL. It does not attest migration
history; [legacy history adoption](docs/MIGRATION-UPGRADE.md) is explicit. Ordinary column tables need
no document column; integer identities, exact hexadecimal BLOBs, database defaults
and read-only views have explicit contracts in [MODEL-FORMAT](docs/MODEL-FORMAT.md#12-existing-column-layouts).
PostgreSQL also qualifies asynchronous scalar adoption with an explicit schema,
exact bigint/decimal and temporal codecs, native catalog metadata and bounded
column mutations. Reviewed native schema/table migrations reuse the shared
executor with exact catalog targets, explicit dispositions, bounded migration
locks and durable receipts; see [native preservation](docs/MIGRATION-FORMAT.md#postgresql-native-preservation).
See [PostgreSQL adoption](docs/MODEL-FORMAT.md#postgresql-column-adoption)
for native/residual query behavior and host-owned authorization.

Inside `store.transaction`, `tx.sql.prepare(text, { access: 'read' | 'write' })`
shares the entity/outbox connection and savepoint owner. Statements expire with
the scope. [The client recipe](../linq/docs/DB-CLIENT.md#trusted-sql-during-adoption)
documents trust, invalidation and synchronous execution. SQLite schema changes compose
a complete saved `planTableMigration` artifact as a guarded `table` step through
`planPhysicalMigration` and `migrate`. Optional transforms/assertions carry their
historical `model`; a reviewed `physicalTarget` checks complete owned objects,
including on repeated startup. A borrowed `{ connection }` stays open and can
finish synchronously with `shadow: false`; an owned `{ driver, path? }` returns
a Promise and closes acquired resources on every path. Populated `shadowFixture`
replay uses the same guarded executor and history owner. Start with the
[runnable physical lifecycle](docs/MIGRATION-FORMAT.md#runnable-physical-lifecycle).
Changed physical model diffs remain a specific `JD0021` policy refusal;
structural changes are explicitly reviewed. `planInvariants` supplies the
declared rule programs — SQLite triggers, PostgreSQL trigger functions
([MODEL-FORMAT §13](docs/MODEL-FORMAT.md#13-persistence-invariants)) — for
installation through that boundary. On a layout the store owns, the store
installs a database rule's programs with the table and verifies them on every
open, and `planModelMigration` adds, replaces and drops them as the rules
change, judging the rows a table already holds by each rule it adds or
changes (a row the rule refuses fails the link, `JD0023`). A rule there reads
the table's scalar and foreign-key columns only: one that reads an epoch
member or a member the document holds, and an `audit` or `effects`, is
refused at the member (`JD0005`); a member mapped as a column (a top-level
scalar property) lowers, and a rule the store enforces (`enforcement:
"store"`) reads such a member in its assertion but judges the store's own
writes alone
([§13.4](docs/MODEL-FORMAT.md#134-database-enforcement)).

Native column reads and bounded mutation documents are specified in [NATIVE-PLANS](docs/NATIVE-PLANS.md), including SQL census coverage, resource accounting and refusals.

`@jarenjs/db/search` composes the resident ranker with bounded authoritative entity reads and optional atomic snapshot storage. See [persisted search](docs/SEARCH.md).

Column-first table definitions, native additive/object DDL, guarded same-connection rebuilds, exact matched writes,
partial conflicts, raw-text JSON queries and byte-valued operations use
[`@jarenjs/db/relational`](docs/SQLITE-RELATIONAL.md). Both host entries export
`snapshotDatabase(connection, newPath)` for a page-by-page copy of a database file, committed WAL included.
Existing-connection consumers can import `/query`, `/model` and `/entity`;
`compileEntityModel` shares one normalization between queries and mapping.
`sql.call('json_type', ...)` preserves native missing/null/type distinctions.
`planSchemaChange`/`applySchemaChange` guard a reviewed ADD COLUMN, DROP INDEX,
RENAME TABLE or DROP TABLE against source drift. Identity-changing policies stay
explicit; ordinary rebuilds retain key and row preservation. Mutation statements
are reused by SQL without retaining previous payload-bearing documents.

A store carries the same engine as `store.relational`, admitted like every
other store operation ([MODEL-FORMAT §5.3](docs/MODEL-FORMAT.md#53-relational-statements-through-the-store)):
root reads take the gate and a pool reader serves them, a root cursor is
admitted per pull, a root write is a top-level immediate transaction of its
own, and `tx.relational` runs as the transaction's own scope — so an entity
write and a native statement commit or roll back together. Every value printed
below is what the example answers when it runs:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { sql, defineTable, planTable } from '@jarenjs/db/relational';

// an existing file whose application table the model does not declare
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-'));
const file = path.join(dir, 'shop.db');
const existing = await nodeDriver().open(file);
const stock = defineTable({ name: 'stock', primaryKey: ['sku'], columns: [
  { name: 'sku', type: 'TEXT', nullable: false },
  { name: 'qty', type: 'INTEGER', nullable: false, default: 0 },
] });
for (const statement of planTable(stock).createSql) existing.exec(statement);
existing.close();

const store = await openStore({
  $model: '0.1',
  entities: {
    Order: { schema: { type: 'object', properties: {
      id: { type: 'string', 'x-entity': { key: true } }, sku: { type: 'string' }, qty: { type: 'integer' },
    } } },
  },
}, { driver: nodeDriver(), path: file });

await store.relational.execute({ op: 'insert', table: 'stock', values: { sku: 'a-1', qty: 5 } });
const take = {
  op: 'update', table: 'stock',
  set: { qty: sql.binary('-', sql.column('qty'), sql.param('n')) },
  where: sql.binary('AND', sql.binary('=', sql.column('sku'), sql.param('sku')),
    sql.binary('>=', sql.column('qty'), sql.param('n'))),
};
// the order and the stock move in one transaction
const taken = await store.transaction(async (tx) => {
  await tx.entity('Order').create({ id: 'o-1', sku: 'a-1', qty: 2 });
  return (await tx.relational.execute(take, { externals: { n: 2, sku: 'a-1' } })).affected;
});
// → 1
// and roll back together: no stock for nine, so the order goes too
const refused = await store.transaction(async (tx) => {
  await tx.entity('Order').create({ id: 'o-2', sku: 'a-1', qty: 9 });
  const { affected } = await tx.relational.execute(take, { externals: { n: 9, sku: 'a-1' } });
  if (affected === 0) throw new Error('out of stock');
}).catch((error) => error.message);
// → 'out of stock'
const { qty } = await store.relational.get({ from: 'stock', columns: { qty: sql.column('qty') } });
// → 3
const orders = (await store.entity('Order').load()).map((order) => order.id);
// → [ 'o-1' ]

await store.close();
fs.rmSync(dir, { recursive: true, force: true });
```

`StoreRelational` types the engine — `get<T>`/`all<T>` name the row, and the
Store owns its lifetime, so it has no `dispose`; `store.sync.relational` and
`tx.sync.relational` answer values on a synchronous driver.

`@jarenjs/db/node-process` adds supervised native execution with finite owner
admission, caller deadlines, generation fencing and separate process-exit and
transaction-fate observations. See [execution hosts](docs/HOSTS.md#supervised-node-processes)
for Store composition, receipt reconciliation and operating-system limits.
