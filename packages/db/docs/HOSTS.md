# Database execution hosts

All hosts implement the same Driver and Connection contracts. Model, query,
transaction, cursor, include and capture behavior stays in the Store. Host
capabilities are observed when the connection opens. The common oracle and
lifecycle corpus is `test/db/store-hosts.test.js`; it checks values and coded
errors across Node, worker, pool, wasm sessions and wasm journal fallback.

An error a registered function raises reaches the caller as itself on
`node:sqlite` and on wasm: the wasm adapter holds the exception SQLite reduces
to a result code and throws it from the statement that called the function,
so one query raises one code on both.

Concurrent PostgreSQL first opens can race while creating the same collection
or entity table. Each initialization transaction retries one catalog-creation
collision after rollback, then re-reads and verifies the winning shape. Ordinary
constraint failures remain errors, and a repeated collision refuses the open.

## PostgreSQL sessions

`postgresDriver(source, { schema })` acquires one physical session per `open()`:
one for a Store, or N for a Store opened with `sessions: N`.
The source must hand out an idle session and retain it until release. The schema
must already exist and grant USAGE; missing schema is cantopen/JD2005 (3F000),
and absent USAGE is readonly/JD2083 (42501). Opening never creates a schema.
The selected path places the owned schema before explicit `pg_temp`, so a
temporary relation retained by a pool cannot shadow an existing managed table.
The adapter preserves the exact original `search_path` and restores it before
release, including a refused open. A session whose `DateStyle` writes another
output style than `ISO` is set to `ISO`, its day and month order kept, so the
store reads every date and timestamp the server writes; its own `DateStyle` is
restored at close. This is tenant selection, not authorization;
the host owns role grants and row-level policies.

The driver sets no connection options of its own: TLS, credentials and the
server's address are the source's, as the host configures its pool or client.
A pool that verifies the server's certificate (`sslmode=verify-full`, or `ssl`
with `rejectUnauthorized`) and reaches its server at an IP address passes
`ssl.host` itself. node-postgres (8.23) names the server for TLS only when the
host is written as a name, and Node then checks the certificate for
`localhost`: measured against a server reached at its loopback address with
node-postgres 8.23.0 and Node 24, a certificate for `localhost` alone was
accepted, and with `ssl: { ca, host: '<that address>' }` the same certificate
was refused (`ERR_TLS_CERT_ALTNAME_INVALID`). `ssl.servername` cannot carry an IP address,
so `host` is the option to pass.

Close drains owned prepared statements and rolls back an outstanding owned
transaction. Failed rollback, deallocation or setting restoration makes the
session unfit for reuse: pg-compatible `release(error)` discards it. A different
source can supply `destroy(client, error)` in the driver options. Cleanup failure
is reported and repeated close shares that settlement. A host supplying a single
client without `release` owns its final disposal.

With `sessions: N`, a lost session is retired from admission without automatic
replacement. Unpinned calls can use surviving sessions, but the Store's own
tracked unit of work stays pinned to the first one. Losing that first session
refuses its calls with `JD2087` and also loses any owner lock held there. Close
and reopen the Store to regain those facilities; uncertain writes are not
automatically replayed.

A cached SELECT whose result type changes can retry unnamed only in autocommit,
and only when the native planner rejected it before execution. Within a
transaction, the original 0A000 is propagated; the transaction or nested
savepoint owner rolls back. Generic 0A000 failures, function-raised errors and
writes are never replayed by this recovery path.

The default `cursorMode: 'native'` uses DECLARE/FETCH/CLOSE, without another
runtime package. A root streaming cursor holds the Store admission gate from
first pull through cleanup. Break, abort, consumer failure, expiry and Store
close release it; unrelated writes wait. A cursor inside `transaction(tx => ...)`
uses that transaction's client and never commits it. SQLite retains its existing
admission per pull. Return cursors promptly: a paused PostgreSQL cursor keeps an
MVCC snapshot and may delay database maintenance.

`POSTGRES_DEFAULTS` is the public finite budget record. Driver options override
its positive integer values; malformed bounds, including explicit `null`,
refuse `JD0003` before acquisition. Omit a bound to keep its default.
Each driver admits eight sessions and queues up to
64 opens; each session queues up to 64 requests of its own and holds at most 64
cursors and 256 statement identities. A store's admission sits above that queue
and feeds it one call at a time: it holds every waiting call, each for at most
`queueTimeout` (`JD2091` past it), as a store on SQLite does, so a burst of calls
on one store is queued on both engines alike. Native fetches take up to 64 rows; `get()` fetches one.
`windowBytes` (1 MiB) sizes the next fetch: a fetch whose rows passed it is
read, since it has already arrived whole, and the cursor's next fetch asks for as
many rows of that size as fit, down to one, so a row past the window is read on
its own. `all()` retains at most 100,000 rows / 16 MiB. Bounds refuse JD2092;
queue or identity capacity refuses JD2091. This is a retained frame bound, not a
wire-message or process-RSS limit. Bound indivisible row sizes at ingestion and
in the host client when those are untrusted.

Explicit `cursorMode: 'buffered'` retains the compatibility client query path:
the client receives all rows before the same all-result limits are checked, and
`lazyIteration` is false. Native read cursors replan each declaration; the named
cached-plan recovery above applies to buffered reads. `prepared: 'unnamed'`
disables named plans. Named cache lifetime is also bounded across reuse of a
physical client; an exhausted client is retired on close rather than retaining
unlimited client-side parse metadata. `poolMode: 'session'` is required;
transaction poolers refuse JD0003, including with unnamed statements. A Store
holds its physical clients exclusively: one, or N with `sessions: N`, each
running one root call or transaction at a time (MODEL-FORMAT §5.1). Driver
admission is not a per-query pool: a Store's sessions are checked out per root
call, never per statement, and `maxConnections` bounds how many a Store asks for.

Acquisition includes queueing, source connection and session setup and defaults
to 5 seconds; cursor lifetime and server statement timeout default
to 30 seconds, server lock timeout and cleanup to 5 seconds. Server settings are
read back after configuration and restored exactly on close. Effective values
are in `capabilities.postgres`; `statementTimeout` does not promise AbortSignal
interruption. `57014` is server cancellation (JD2089), and `55P03` is a lock-wait
failure; transaction settlement remains independently observable. A root query's
abort normally takes effect at a row boundary. An injected `cancel(client,
queryGeneration)` may interrupt a cursor fetch; it must target that owned query
and acknowledge delivery. The next request and clean session release wait for both
cancellation delivery and the query response. Avoid a detached, delayed
PID-only cancellation request against a reusable session.

**A lost session is one coded failure, never a crash.** The adapter
listens for the session client's `'error'` event for as long as it holds
it (pg-pool removes its own idle listener on acquire, so a backend the
server terminated while the Store held it used to raise two uncaught
exceptions and end the process). A lost session is marked: the call that
met the loss refuses `JD2087`, class `connection`, and so does every later
statement of a transaction the loss ended. The one connection-loss
rule in `errors.js` classifies SQLSTATE class 08 and 57P01–57P03, a
socket errno (`ECONNRESET`, `EPIPE`, `ECONNREFUSED`, `ETIMEDOUT`, …) and
node-postgres's uncoded "Connection terminated …" alike, and sets
`retryable` the way the worker and process hosts do: `true` only when no
transaction outcome is at stake (a read, outside a transaction or inside
one that had written nothing), `false` when a writing transaction was open,
its COMMIT was in flight, or an autocommit write was — any of them may have
committed before the session went. A statement prepared for writing
(trusted SQL's `access: 'write'`) counts as a write whatever its text
(`SELECT fn()` can insert). A Store opened without `owner` runs its next
call that starts work on a fresh session from the driver's source
([POSTGRESQL.md](./POSTGRESQL.md)); a Store with `owner`, whose lock ended
with the session, refuses every later call `JD2061`, not retryable, each with
an error of its own, and tells its `onLost`. `store.transaction`'s `retry`
never retries a connection loss.

**The hold limit is the Store's, not the server's.** `holdTimeoutMs`
(MODEL-FORMAT §5.1) rolls a transaction back without ending the session
(so the Store keeps its client), which is why the driver leaves
`idle_in_transaction_session_timeout` and `transaction_timeout` unset —
either would kill the session, and with it the Store. A lock wait is
bounded by the lock timeout (55P03, busy and retryable), never counted
against the hold limit.

Cleanup expiry reports JD2090 and discards the physical client. Acquisition
expiry or abort keeps its source credit until a late acquisition is released.
A host whose release/destroy fails or never acknowledges keeps that credit
quarantined; a caller deadline never makes an unclean session reusable. Driver
`metrics()` reports admission credits (active/idle/queued and bounded wait
percentiles); connection `metrics()` additionally reports fetched/peak retained
rows and bytes, cursors, prepared identities and transaction fate. An ambiguous
COMMIT remains `unknown`; reconcile a durable request receipt, never replay the
write on the assumption that a lost connection rolled it back.

`npm run test:postgres` requires an endpoint and refuses skipped cases. The
pinned PostgreSQL 16/17/18 matrix and injected client version live in
`docker/postgres/matrix.json`. CI runs each major against its real server.
`docker/postgres/compose.durable.yaml` independently enables fsync,
synchronous_commit and full_page_writes; the extension/performance profile
explicitly disables them and cannot qualify power-loss durability. Neither
profile contains production data. The runner prints observed versions,
extension namespaces and effective durability settings before executing tests.

Open PostgreSQL with `jobs: true` for the shared leased queue, transactional
outbox and injected DAG runner. Claims use a bounded `FOR UPDATE SKIP LOCKED`
candidate; checkpoint saves and `tx.jobs.assertLease` hold the job row through
their transaction. Independent hosts must use comparable epoch clocks; the
injected `jobs.now` contract is unchanged. Same-process enqueue wakes the local
worker, while other hosts poll. Stop aborts handlers and drains database work;
a handler that ignores abort may outlive the grace period and must not perform
unguarded external effects. Read [queue locking and recovery](JOBS-FORMAT.md)
for lease expiry, lost replies, forward upgrades and the separate-database
relay boundary.

## The owner lease

`openStore(model, { owner: { id, leaseMs } })` opens a Store as its database's
single writable owner (MODEL-FORMAT §5.1). A second Store — in this process or
another — that asks for ownership while the lease is held is refused `JD2061`,
busy and retryable, with the holder's `owner` id and the lease's `expiresAt`
(epoch milliseconds, also printed in the reason). `capabilities.owner` reports
`'lease'` on SQLite, `'session'` on PostgreSQL, `'held'` for a host-held owner
and `'none'` without `owner`.

```js
const store = await openStore(model, {
  driver: nodeDriver(), path: 'application.sqlite',
  owner: { id: `api@${hostname()}`, leaseMs: 30_000 },
});
```

**Each process can own one namespace of a shared file.** Without `scope`, an
owner takes the database lease — `_jaren_owner` on SQLite, the schema's lock
on PostgreSQL — whatever its store's namespace, so a program that holds one
file for itself keeps holding all of it. Several executables that share one
file each own a namespace instead: `owner: { id, leaseMs, scope: 'namespace' }`
takes that namespace's own lease — on SQLite the row of
`<namespace>___jaren_owner`, a table of the same columns as `_jaren_owner`;
on PostgreSQL a session lock of the `namespaceOwner` class keyed by the
schema and the namespace ([POSTGRESQL.md](POSTGRESQL.md)) — and one that
crashes leaves only its own namespace's lease to expire. `scope: 'namespace'`
needs `namespace` (a `TypeError` without one):

```js
// one process per product, each on the same file
const shop = await openStore(shopModel, { driver: nodeDriver(), path: 'suite.sqlite', namespace: 'shop',
  owner: { id: `shop@${hostname()}`, leaseMs: 30_000, scope: 'namespace' } });
```

The two modes exclude each other on one file: while the database lease is
live, every other holder's namespace lease is refused `JD2061`, and while a
namespace's own lease is live, another holder's database lease is (the
refusal's `namespace` names the namespace whose lease held it off, and is
absent where the database lease did, as it always was). An owner that takes over a lapsed lease of the other mode
clears it, so its holder's next renewal finds it lost. A second owner of
the same namespace is refused as above. A held Store or held run follows
the lease of its `id`: its namespace's own where the holder took one, else
the database lease.

A transfer or a move never runs beside a namespace's own owner:
`transferStore` into or out of the file and `moveIntoNamespace` into it are
refused `JD2061` (busy, retryable) while a namespace they work on holds a
lease of its own, read again inside the target's write transaction; the
database lease and another namespace's lease do not refuse them, as the
database lease never did. A namespace's lease table with no live row does
not occupy the namespace for a move. `dropNamespace` is refused while the
dropped namespace's own lease is live; a holder whose lease had lapsed when
its namespace was dropped finds the lease lost at its next renewal
(`onLost`). `backupTo` is an online backup, a consistent copy while others
write, and runs beside live leases. The refusal's `leases` lists the leases that held
the work off, and `liveLeases(target)` reads every live lease — the database
lease as `namespace: null` — without taking or writing anything:

Every process on a shared file must run this release or a later one before
any opens with `scope: 'namespace'`. On SQLite a process of an earlier
release neither reads nor clears a namespace's lease table: it takes the
database lease beside live namespace leases, and its held stores do not see
them. On PostgreSQL an earlier release's held store with `check: 'lease'`
does not filter the lock's mode, so it may read a namespace owner's shared
hold of the schema's lock as the schema's owner.

```js
const leases = await liveLeases({ driver: nodeDriver(), path: 'suite.sqlite' });
// [{ namespace: 'shop', owner: 'shop@host-1', expiresAt: 1765213200000 }, …]
```

On PostgreSQL `owner` and `expiresAt` are `null` — a session lock names
neither — and a namespace is found by the tables the schema holds of it, so
a namespace whose owner has taken its lock but not yet created a table is
not listed: its first open creates them right after.

**A host-held owner.** `owner: { held: true, id }` takes no lease: the host
vouches that its process owns the file, so the Store writes no `_jaren_owner`
row, runs no renewal and holds no lock, and the host may open as many Stores
of the file as it needs, from any thread — one per store namespace, a worker
thread's included:

```js
const owner = { held: true, id: `app@${hostname()}` };
const shop = await openStore(shopModel, { driver: nodeDriver(), path: 'suite.sqlite', namespace: 'shop', owner });
const ops = await openStore(opsModel, { driver: nodeDriver(), path: 'suite.sqlite', namespace: 'ops', owner, jobs: true });
```

The open reads the lease once and is refused `JD2061`, as a lease request
would be, while a live lease of another id holds the file. Nothing a lease
holder can read records a host-held Store, so a lease asked for later is
granted beside it: one process per file, and one owner id per process, are
the host's to keep. `held` with `leaseMs`, `onLost` or `readOnly` is `JD0009`.

**A host-held store follows its thread's lease of its id.** Where a lease
Store of the same `id` holds the same file in the same thread — a suite that
takes the lease and opens each product's part of the file `held` beside it —
the held Store is admitted only as that lease Store would be: after a freeze
its first call renews the lease first; while the lease is lapsed and cannot
be renewed the held Store's calls refuse `JD2061` (retryable) as the lease
Store's do, and once the lease was taken over (by a holder still there, or one
that took it and went) or its Store closed, every call refuses `JD2061` for
good. The link is per thread, as Stores are: a held
Store in a worker thread or another process follows nothing and keeps only
the check at its open — unless it reads the lease itself (`check: 'lease'`,
below) — so a host that needs the whole file fenced opens its held Stores in
the lease Store's thread or with `check`. The thread is the one a Store was
opened in, not the one its SQL runs in: a held Store opened beside the lease
Store over `nodeWorkerDriver`, `nodeWorkerPoolDriver` or `nodeProcessDriver`
follows it as one over `nodeDriver` does, whichever of these the lease Store
runs on, since each names the file by its device and inode. Nor is the link
per copy of the package: a program whose suite and products resolve
`@jarenjs/db` from their own installs loads it more than once, and a held
Store of one copy follows a lease Store of another in its thread (the
copies must both carry this link; an older copy keeps its own and follows
nothing). A held Store opened with no lease of its id in its thread is
unchanged.

**Stores of one file in one thread wait for each other's commit.** The lease
Store and the held Stores beside it each hold a connection of their own to
the file. Over `nodeDriver` or `bunDriver` a write of one beside a
transaction of another that holds the write lock across an `await` — the
lease Store's timer renewal among them — waits for that transaction's end
without holding the thread, and runs after it commits; a write that
transaction awaits is refused `JD2005` (retryable) past the waiting Store's
busy timeout, naming it (MODEL-FORMAT §4).

**A held store in another thread or process reads the lease.** `owner: {
held: true, id, check: 'lease' }` reads the lease row (`_jaren_owner`) on the
connection each call was admitted on, before the call runs: a store-level
read or write, a transaction (an immediate one at its begin, a deferred one
once its first statement ran, below), a parallel read, each pull of a
parallel cursor, and the synchronous surface. It needs nothing from the lease
holder but the same `id` and the same file — no message, no shared memory —
so a product's process, a worker thread or a supervised child of the suite
follows the suite's lease as a held Store in the suite's thread does:

- a live lease of its `id` admits the call;
- a lease of its `id` past its expiry, or no lease at all (its holder closed,
  or has not opened yet), refuses `JD2061`, retryable, and the store runs
  again once a lease of its `id` is live;
- a lease of another `id` refuses `JD2061` for good, naming that holder in
  `owner` and `expiresAt`: the file was taken over, and the store refuses
  every later call, even once the lease of its `id` is back — close it.

(This is SQLite's; on PostgreSQL it reads the schema's owner lock, below.)

The open asks the same: a checked held store opens only under a live lease of
its `id` (another id's live lease, or none, refuses `JD2061`, retryable). The
row's holder token is not read: one owner `id` is one owner, as the host
vouches.

A takeover cannot land inside a call it admitted: on SQLite, a transaction
begun `mode: 'immediate'` holds the database's write lock from its begin and
reads the lease there. A deferred one (the default) reads the lease once its
first statement ran, before that statement's answer reaches the body (a
cursor's, before it opens): after a first write, under the write lock that
write took; after a first read, in the snapshot that read took, so a
transaction that only reads takes no write lock. A body that ran no statement
reads it at its end, and one that caught that statement's refusal, or did not
wait for it, ends refused all the same. Taking the lease is a write, so a holder that would take
it over waits for a writing transaction to commit (or for its busy timeout);
the transaction commits under the lease it read, and the store's next call
refuses. The store's own read starts no snapshot of its own: another
connection's commit before a deferred transaction's first write — the lease's
own renewal included — does not refuse that write, though a transaction that
read before it wrote meets `JD2005` (busy, retryable) as any deferred SQLite
transaction does, and one given `retry` runs again. A store opened with
`notice` reads the notice as a transaction begins (MODEL-FORMAT §5.4), which
takes the snapshot there, so its deferred write transactions meet that too.
A store-level read is checked when it begins, as a snapshot is. The check is one single-row read per
call: about 18 µs on this host's Node 24 and ext4, a store-level `get` going
from 11 µs to 29 µs and an insert, which waits for its commit to reach the
disk, from 0.45 ms to 0.50 ms.

On PostgreSQL the owner is the schema's session lock, which names no id and
no expiry, so `check: 'lease'` reads the lock instead (`pg_locks`, which any
role may read). The open finds the backend that holds the schema's owner lock
and refuses `JD2061` (retryable) while none does; each call reads the lock
again on its own session:

- the same backend still holding it admits the call;
- no backend holding it (the owner's store closed, or its session ended)
  refuses `JD2061`, retryable;
- another backend holding it refuses `JD2061` for good: the schema's owner
  changed — close the store.

It follows the owner's session, not its `id`. The lock names no id, so a
held store's `id` is not compared with its owner's, and an owner that
restarts under the same `id` holds the lock from a new backend: the checked
store refuses for good, where SQLite's would run again — open it again. A
later owner that takes the lock on the same pooled session (the same backend)
is admitted. The check is made when a call is admitted only: an owner that
takes the lock does not wait for the checked store's open transaction, as a
SQLite takeover waits for its write. Each call pays one round trip more:
about 0.14 ms beside a store-level `get` of 0.64 ms on a quiet server on this
host, and more where the server holds many locks, since `pg_locks` lists them
all — 0.9 ms with 2,000 other advisory locks held.

**A host's migration runs join its lease.** A suite that holds one file under
one lease Store for its whole run walks its migration chains — its own, then
each store namespace's — with `migrate(target, migrations, { owner: { held:
true, id } })`, and runs its own steps between links through held Stores at
the link's model. A held run takes nothing and releases nothing: it follows
the lease Store of its `id` that holds the same file in its thread, as a held
Store does, so the file stays fenced from the lease Store's open to its close
and an owner that asks between runs is refused `JD2061`:

```js
const path = 'suite.sqlite';
const target = { driver: nodeDriver(), path };
const lease = await openStore(suiteModel, { ...target, namespace: 'suite', owner: { id: 'suite', leaseMs: 30_000 } });
const held = { held: true, id: 'suite' };
await migrate(target, [first], { baseline: v1, model: v2, owner: held });
const step = await openStore(v2, { ...target, owner: held });   // the host's own step at the link's model
await step.collection('items').insert({ id: 'seeded' });
await step.close();
await migrate(target, [first, second], { baseline: v1, model: v3, owner: held });
await lease.collection('identities').insert({ id: 'after' });  // the lease Store kept the file throughout
```

Each link checks the lease in its own transaction, as its first write and
again as its last. Once the lease Store closed, or another `id` holds the
lease (it took it, or took it and went), the link is refused `JD2061` for
good; while no lease row is there it is refused `JD2061`, retryable. Either
way the link rolls back whole and the links before it stand. A lease of the
run's `id`, live or lapsed but not taken, is extended in the link's own
transaction by the lease Store's own length and clock, so a link longer than
the lease keeps it: no other writer can take it while the link holds the
write lock, and at the link's commit it runs a full lease from then. The run
never calls the lease Store's own renewal, which writes on the Store's
connection and would wait for the write lock the link holds, and while a link
runs the lease Store's timer leaves the renewal to it: a lease Store over
`nodeDriver` beside a run over an asynchronous driver would otherwise block
its thread for its busy timeout, waiting on a link that thread must drive. A
lease Store over `nodeDriver` that the host closes in the run's thread while a
link holds the write lock still waits for it, for the same reason; close it
between runs.

A held run must be fenced: with no lease Store of its `id` in its thread and
no `check`, it is refused `JD0013` before it opens anything (if a lease Store
of the `id` is open on another file, once it has identified this one, before
it reads anything), since waiting would not fence it — open the lease Store
first, or pass `check: 'lease'`. With `check: 'lease'` the run reads the
lease row as a checked held Store does — no row, or this `id`'s lapsed one,
refuses `JD2061` retryable, another `id`'s refuses for good — and each link
extends a row of its `id` by 30,000 ms of the run's clock. On PostgreSQL a
lease Store holds a session lock that a run cannot follow, so a held run
needs `check: 'lease'`, and each link reads the schema's owner lock as a
checked held Store does; without it the run is `JD0013`. A held run is the
owned form's (`{ driver, path }`); `held` with `leaseMs`, or on a borrowed
`connection`, is `JD0013`.

**Hearing that the lease was lost.** `owner: { id, leaseMs, onLost(holder) }`
is called once, outside the Store's gate, when the Store learns its lease is
gone — on SQLite when a renewal finds another holder's row (or none), on
PostgreSQL as soon as the driver hears the owning session end (its error
event, with no call made) or a call finds it gone — with `{ owner,
expiresAt }` of the new holder (`null`s when none is named). The Store does
not close itself: the host decides, and every later call refuses `JD2061`
until it does. A throw or a rejection in `onLost` is ignored. Closing a Store
whose lease was lost gives nothing back: the new holder's row is left as it is.

**SQLite.** The lease is the one row of the engine table `_jaren_owner`: the
owner's id, the holding Store's random token and the expiry. The open takes it
in an immediate bracket before it creates or verifies any table of the model,
so a refused open changes nothing. The Store renews it every third of `leaseMs`
as a write of its own under its gate, and deletes it at `close()`; a process
that dies leaves the row to expire, and the refusal's `expiresAt` tells a
restarting host how long to wait. The renewal takes the gate's next turn: it
waits for the call that holds the connection — however long that call holds,
past `queueTimeout` — and never behind the calls queued after it. So `leaseMs`
must exceed the longest transaction the host allows (its `holdTimeoutMs`)
plus the renewal interval — `leaseMs` above 1.5 × `holdTimeoutMs` — or a busy
owner can lose its lease; without a hold limit, a transaction longer than two
thirds of `leaseMs` can. Holders compare
wall-clock expiries, so hosts sharing a file must agree on the time.

A Store checks its lease at every admission — a store-level call, a
transaction's begin. A lease that lapsed on its own clock (a suspended
process, a starved event loop) is renewed before the call runs, and the call is
refused `JD2061`, retryable, only while that renewal cannot confirm the lease.
The check runs again once the gate admits the call: one that waited in the
queue past the lease's expiry refuses `JD2061`, retryable, and runs nothing —
it never renews from there, and the next call renews before it runs. A lease
another holder took — its clock said the lease had expired — makes
every later call refuse `JD2061`, not retryable: the Store is no longer the
owner, so close it (and open again, which waits for the new owner).

`close()` gives the lease back after the calls already queued, which run under
it; a call made after `close()` refuses `JD2063`, and so does every later call
however long after — a cursor's next pull included: a stream the close cut
short refuses rather than ending as though it were complete. A transaction body that never settles holds the gate, so
`close()` waits up to `queueTimeout` for the release, then closes the
connection without it: the row is left to expire within `leaseMs`, and until
then a new owner is refused with the old one's `expiresAt`.

An adopted Store (`adopt: true`) creates no table, the owner table included, so
it refuses `owner` with `JD0015` until the table exists. Create it once with
the statement the refusal names,

```sql
CREATE TABLE "_jaren_owner" ("slot" INTEGER PRIMARY KEY CHECK ("slot" = 1), "owner" TEXT NOT NULL, "holder" TEXT NOT NULL, "expires_at" INTEGER NOT NULL) STRICT
```

or open the file once without `adopt`, which creates it.

**PostgreSQL.** The owner is a session-level advisory lock of its own class,
keyed by the schema's OID ([the lock family](POSTGRESQL.md#the-writer-lock-and-the-lock-family)):
no table — an adopted Store takes it too — and no expiry. It is held for
exactly the Store's session and released at `close()` before the session
returns to its pool, when an open fails after taking it, or by the server when
the session ends. A release that cannot run — it outwaited `queueTimeout`
behind a body that never settles, or it failed — leaves the lock on the
session, so the driver destroys the session instead of returning it to its
pool, and the server releases the lock with it; over one injected client with
no `release`, that disposal is the host's. The refusal names no holder
(`owner` and `expiresAt` are `null`); its reason names the schema.
With a `pg.Pool`, the discard's `release(error)` returns before physical
socket shutdown finishes. Until the server ends that session, a replacement
owner can still receive the retryable `JD2061`; an ordinary successful unlock
is acknowledged before `close()` returns.

**On both.** The lease is cooperative: only an open that asks for `owner` takes
or checks it, and a writable open without `owner` still writes. A read-only
open never takes or checks it, and asking one to is refused (`JD0009`); a
pool's readers need none, because its writer holds it.

**Platforms.** The SQLite lease uses nothing but SQLite's own locking and one
row, so it should be portable, but it is qualified on Linux only. It is not yet
qualified on Windows or on macOS (arm64 or x64): SQLite's file locking, process
termination and path case there are unverified. The lease is the row in the
file, so a second owner that names the same file by another path (relative, a
symbolic link, redundant `.` and `..` segments, a doubled separator, or other
case on a case-insensitive file system) is refused like the first; the test
runs each spelling the host allows. A hard link is different under WAL: SQLite
derives the WAL file's name from the path, so a second path through a hard link
is refused as a disk I/O error (`JD0002`), not by the lease, and leaves a second
WAL file beside it.

## Node workers

```js
import { openStore } from '@jarenjs/db';
import { nodeWorkerDriver } from '@jarenjs/db/node-worker';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';

const driver = nodeWorkerDriver({ windowRows: 64, windowBytes: 1024 * 1024 });
const store = await openStore(model, { driver, path: 'application.sqlite' });
// The ordinary Store methods and transaction scopes apply here.
await store.close();

const pool = nodeWorkerPoolDriver({ readers: 2, queueCapacity: 64, graceMs: 5000 });
const pooledStore = await openStore(model, { driver: pool, path: 'application.sqlite' });
await pooledStore.close();
```

Each worker owns one `DatabaseSync`. Requests use structured clone, versioned
frames, opaque statement/cursor IDs and a connection generation. A cursor receives
at most its row and byte credits per frame; the endpoint may retain one lookahead
row. Credits measure JSON keys/scalars plus raw blob bytes, excluding fixed frame
metadata. A row past the byte credit travels in a frame of its own, and `get()`
returns its one row whatever its size: the store reads every row it wrote. Abort takes effect at a row boundary;
`return()` awaits remote cleanup. Neither serializes a function or replays a write.

| Worker option | Default | Meaning |
|---|---:|---|
| `windowRows` | 64 | Rows per credit frame |
| `windowBytes` | 1048576 | Counted row bytes per frame |
| `maxPending` | 64 | Admitted non-cleanup requests |
| `maxStatements` | 1024 | Remote prepared statements per connection |
| `maxCursors` | 64 | Remote open cursors |
| `allMaxRows` | 100000 | Compatibility `all()` maximum rows |
| `allMaxBytes` | 16777216 | Compatibility `all()` maximum counted bytes |
| `startupTimeoutMs` | 10000 | Worker readiness deadline |
| `closeTimeoutMs` | 5000 | Cleanup acknowledgement deadline |

`maxStatements` counts physical handles in each worker. The Store's
`statementCacheBound` counts cached plans, with a separate cache for relational
SQL; fixed CRUD statements, auxiliary reads, each entity's up to 64 cached
native mutation statements and active cursors need additional capacity.
Eviction releases a plan's or a mutation's statements after its admitted uses settle.
The change log's per-commit writes, its watermark and page reads and the owner
lease's renewals are one-shot statements released after each use, so a store with
journal capture — and the live registrations that read its log — holds a bounded
number of handles however many commits it makes.
Late materializing cursors use temporary statements, and streaming cursors keep
their independent handles until completion or `return()`. A refused cursor releases
its unowned temporary preparation while an already admitted cursor keeps running. See
[the Store resource contract](MODEL-FORMAT.md#4-the-driver-contract-and-the-synchronous-fast-path).

All worker options are positive safe integers. The options are a closed set, and
so are the pool's (`readers`, `queueCapacity`, `graceMs`, `worker`, `endpoint`),
its `worker` member's and the process host's: a member a driver does not read —
`windowRow` for `windowRows` — is `JD0003` when the driver is made, naming the
nearest one. Cleanup reserves at most one
request per cursor plus one close beyond `maxPending`; total pending admission is
also capped. A compiled transient cursor marks its statement ephemeral, releasing
its remote ID on exhaustion or return. Cached statements remain subject to the
statement cap. `all()` drains credited frames under both limits and refuses excess;
it never receives an unbounded whole-result frame. `metrics()` on an opened driver
connection reports pending requests, frame/row high-water marks, the prepared
statements the endpoint holds right now (`statements`, the count `maxStatements`
bounds, as its latest answer reported it), generation and health. It contains no
SQL or parameter values.

Worker exit or restart fences every old statement, cursor and transaction with
`JD2090`. The failure is retryable only outside a transaction; this is permission
to reopen, **not evidence that an uncertain write can be retried safely**. The
connection's `restart()` returns a new connection; old Store handles stay invalid.
A failed transaction is never migrated or replayed. Queue overflow is `JD2091`,
with `retryable: true` and the observed queue `depth`. `JD2093` identifies malformed
requests; malformed responses invalidate the generation.

A store open on a worker or pool driver keeps its process alive, as any running
thread does: a program whose work is done but whose store is still open does not
exit until it closes the store (an in-thread store's process exits without it).

Close stops admission and awaits cleanup, then requests worker termination at the
deadline and rejects with `JD2090`. Node cannot preempt a synchronous native SQLite
call with V8 worker termination. The expired generation is fenced immediately,
but the native call and its locks may outlive that refusal; process exit can wait
for the native call too. A timeout therefore has an unknown write outcome, not a
promised rollback. `capabilities.cancellation.midStatement` remains false.
A transaction's hold limit (`holdTimeoutMs`) waits for a statement already in
flight on the worker to return, then rolls the transaction back — the
statement's work is undone with the rest, and no later statement of the
expired body reaches the worker.

Worker connections declare sessions, user functions, aggregates and online backup
unavailable: journal capture provides the same logical patches, and query residuals
run on the caller. Synchronous Store methods are unavailable on these asynchronous
connections; `asyncLive()` enables bounded resnapshot queries over durable capture.

Both hosts run under Bun too. Their endpoint keeps using `node:sqlite`, which Bun
ships, and `test/db/async-host-contracts.test.js` runs under `bun test` as well
as Node; the installed-package check opens both hosts on both runtimes. A native
`bun:sqlite` endpoint is not built: the `node:sqlite` one works there, and a
second endpoint would be a second protocol peer to qualify for no measured gain.

### Bundled and compiled executables

A worker loads its endpoint module by URL — by default the
`node-worker-endpoint.js` file beside the driver's own module. A bundler, or `bun
build --compile`, that inlines the driver leaves that file behind, so the endpoint
is published as an entry of its own, `@jarenjs/db/worker-endpoint`. It serves a
worker its driver started (the driver marks the worker's data) and does nothing
anywhere else: the main thread, a side-effect import, another library's worker
thread. The worker and pool drivers take an `endpoint` option: the `file:` (or
`data:`) URL of the bundled copy — on Windows, `pathToFileURL(path)`. The default
is unchanged. The supervised process host forks its own endpoint from the
installed package and refuses the option.

```js
// app.js
import { openStore } from '@jarenjs/db';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';

const endpoint = new URL('./worker-endpoint.js', import.meta.url);
const store = await openStore(model, {
  driver: nodeWorkerPoolDriver({ readers: 2, endpoint }), path: 'application.sqlite' });
```

```js
// worker-endpoint.js
import '@jarenjs/db/worker-endpoint';
```

```sh
bun build --compile ./app.js ./worker-endpoint.js --outfile app
```

The second entrypoint keeps its output name, `worker-endpoint.js`, inside the
executable, which is what the URL above names. The endpoint modules are listed in
the package's `sideEffects`, so the bundler keeps that side-effect import instead
of shaking it to nothing. Without the endpoint the open fails at once: a worker
that exits before its ready frame is `JD0003`, naming the endpoint URL, with
`retryable: false` — a reopen cannot find a module that was never bundled. (It
used to surface as a lost generation, `JD2090`, whose `retryable: true` invited a
retry that could never succeed.) A start that outlives `startupTimeoutMs` stays a
retryable `JD2090`, now naming the endpoint and the deadline: that start may only
have been slow.

Which endpoint refuses where: a value that is no `file:` or `data:` URL (a
relative path; a Windows path, which parses as a URL of scheme `c:`; an `https:`
URL) is a `TypeError` when the driver is made, and so is a `file:` URL the
running platform's own `fileURLToPath` cannot turn into a path, quoting its
reason: a worker starts its module from that path, so it could never start this
one. On POSIX that is a URL with a host (`file://example.com/w.js`) or an encoded
slash (`file:///tmp/a%2Fb.js`); on Windows a path without a drive or an encoded
slash or backslash, while `file://server/share/w.js` is the UNC path
`\\server\share\w.js` and is kept. (Such an endpoint used to pass the driver and
fail the open with the platform's uncoded `TypeError`,
`ERR_INVALID_FILE_URL_HOST` or `ERR_INVALID_FILE_URL_PATH`.) The pool's `worker`
member names an endpoint too, refused the same way when the pool opens its first
worker. An endpoint that is a path but whose worker never starts is `JD0003` at
the open; a start that outlives its deadline is `JD2090`.

The Bun binding's backup worker needs no such entrypoint: its module travels
inside the driver as a `data:` URL and imports only builtins
([existing-file adoption and backup](#existing-file-adoption-and-backup)).

## Async SQLite jobs and committed feeds

| Host entry | Jobs | `capture.mode: 'auto'` | Sessions | Live with `asyncLive()` + log |
|---|---|---|---|---|
| `@jarenjs/db/node-worker` | yes | journal | no | resnapshot |
| `@jarenjs/db/node-pool` | yes | journal | no | resnapshot |
| `@jarenjs/db/node-process` | yes | journal | no | resnapshot |

Job statements resolve asynchronous preparation through the shared queue engine.
Enqueue, claim, renewal, settlement and flow checkpoints use the same public API
as direct Node SQLite. A failed preparation keeps its classified error and can
be retried; it does not leave an unusable cached statement. Connection close owns
statement cleanup. The executable public contract is
`test/db/async-host-contracts.test.js`, including transactional outbox rollback
and expired-lease recovery with persisted checkpoints.
Capture setup settles before job-table setup starts, so opting into both features
also works on asynchronous connections. The same public host fixture runs from
isolated local package tarballs in `npm run test:packed`.

```js
const store = await openStore(model, {
  driver: nodeWorkerDriver(), path: 'tenant.sqlite', jobs: true,
  capture: { mode: 'journal', log: { retention: 1000 } },
});
try {
  await store.transaction(async tx => {
    await tx.collection('notes').put({ id: 'note-1', body: 'saved' });
    await tx.jobs.enqueue('deliver', { id: 'note-1' }, { id: 'delivery-1' });
  });
  const page = await store.changes.page({ after: savedSequence, limit: 100, maxBytes: 65536 });
  if (page.resetRequired) await resnapshotAuthorizedData();
  else await deliverAuthorizedPage(page);
} finally { await store.close(); }
```

The host authorizes and scopes feed delivery, persists the acknowledged cursor,
and handles retention resets. Journal capture covers enrolled Store writes;
arbitrary SQL, other connections and application triggers are not covered; the
foreign-key actions of a covered delete are.
Explicit `session` mode refuses with `TypeError`, without a JD code. Synchronous
Store methods remain unavailable. Import `asyncLive` from `@jarenjs/db/async-live`
and pass `live: asyncLive(limits)` to select async maintenance. Its
[snapshot/checkpoint and cleanup contract](LIVE-FORMAT.md#121-asynchronous-resnapshots)
also applies to PostgreSQL. The default without the helper remains `live: false`.
`capabilities.liveModes` reports the selected mechanisms; `dataVersion` reports
the SQLite coarse revision facility separately. Native lexical freshness uses
[enrolled revisions or an injected provider](SEARCH.md).

`store.dataVersion()` and `tx.dataVersion()` are Promise-returning reads, including
on synchronous drivers. Each releases its temporary counter statement when the
read settles, so repeated polling does not accumulate remote handles. They keep
the ordinary Store gate or transaction scope; PostgreSQL refuses this SQLite
facility with `JD2077`.

Business rows and `tx.jobs` in one tenant file share a transaction. Separate
tenant/control/jobs files do not: persist an outbox intent in the tenant
transaction, then relay it idempotently to the other database. The destination
must commit its effect and deduplication receipt together before acknowledging
delivery. PostgreSQL business data with a separate SQLite queue has the same
cross-database boundary.

The public [relay fixture](../../../test/consumer/outbox-relay.js) composes
`createCommand` and `createDbReceipts` with two separate SQLite files. It loses
the acknowledgment after the destination commit, reopens both files, reclaims
the expired source lease and verifies a receipt replay with zero business writes
or revisions. Another relay pass is idle; destination journal pages are unchanged.
The fixture also rejects changed input under the same receipt identity and a
foreign tenant. It runs across all four Node SQLite hosts and direct Bun in
installed-package qualification. This is retry/receipt evidence, not a power-loss
durability test or authorization policy for a particular application.

## Supervised Node processes

`nodeProcessDriver` from `@jarenjs/db/node-process` implements the same asynchronous
Driver and Connection contracts using one Node child process per connection. It
shares the worker protocol, cursor credits, transaction scopes and error handling
with the thread driver. SQLite and its native calls execute in the child; callbacks
and decoded query residuals still execute in the parent. No function is serialized.
It runs on Node.js 24 or newer. Bun can import the entry, and `open` there refuses
with `JD0003` naming the runtime it found and the one it needs; the worker and pool
hosts are the ones that run under Bun. The native-call and process-lifecycle fixtures qualify Node 24.20.0 on
Linux; other supported operating systems require their own timing qualification.

```js
import { nodeProcessDriver } from '@jarenjs/db/node-process';

const driver = nodeProcessDriver({ maxOwners: 2, timeoutMs: 250 });
const owner = await driver.open('application.sqlite', { timeout: 50, queueTimeout: 100 });
try {
  const result = await owner.supervise(async (connection) => {
    return connection.transaction(async (scope) => {
      const statement = await scope.prepare('SELECT value FROM settings WHERE key = ?');
      return statement.get(['theme']);
    });
  }, { signal: requestSignal, timeoutMs: 250 });
  useResult(result);
} catch (error) {
  if (error.code === 'JD2097' || error.code === 'JD2090') {
    const observation = owner.settlement();
    // This snapshot can still say quarantined / safeToReplace:false.
    recordOwnerObservation(observation);
    const exited = await owner.settled();
    // Before repeating an uncertain write, inspect its durable receipt.
    reconcileBeforeRetry(exited);
  } else throw error;
} finally {
  // Preserve the original operation outcome if closing a fenced generation fails.
  await owner.close().catch(recordCleanupFailure);
}
```

`supervise(body,{signal,timeoutMs})` admits one supervised callback per connection.
An overlapping callback refuses with `JD2091`; an already-aborted call runs no
callback and leaves the owner healthy. A deadline or abort rejects with `JD2097`,
fences all pending calls and signals process termination. Later operations on the
old generation fail with `JD2090`. A normal callback failure propagates unchanged
and does not terminate a healthy owner. `cancel(reason)` explicitly fences the
whole connection and returns its cancellation error. It affects every call sharing
that owner, so independent request lifetimes should use separate owners.

This is response cancellation and owner termination, not a SQLite statement
interrupt. `capabilities.process` and `ownerTermination` are true, while
`capabilities.cancellation.midStatement` remains false. The supervision timer cannot
preempt synchronous parent JavaScript or bound operating-system scheduling. Keep
callbacks/residuals bounded and await all admitted work. Native fixtures use a
short deadline and independently enforce a one-second caller-response ceiling;
that tested ceiling is not a universal scheduling guarantee.

`settlement()` reports the generation, PID, health, transaction fate and
`safeToReplace`. `settled()` resolves only after the child's OS exit event. An
owner awaiting termination is quarantined and still consumes its credit. If the
OS cannot settle a process promptly, the response can finish while the owner
remains quarantined; neither capacity nor writer ownership is recycled. `restart()`
waits for confirmed exit and returns a new generation; old Store handles remain
invalid. No statement, transaction or callback is automatically replayed.

The transaction observation is conservative:

- Before an observed transaction or mutation, the observation is `none`.
- A live, acknowledged native transaction is `active`.
- An acknowledged single-statement completion is `committed`, or `rolled-back`
  after rollback. A multi-statement program with no open transaction remains
  `unknown`: an acknowledgement alone cannot distinguish its internal boundaries.
- Confirmed process death rolls back an observed open transaction only when no
  pending operation could have committed it.
- A lost commit reply, multi-statement program or uncertain autocommit mutation
  is `unknown`. Native transaction-state support is observed, never inferred from
  a close promise. Reopen, verify integrity and reconcile a durable receipt before
  retrying a write with an unknown outcome.

Autocommit mutation cursors remain `unknown` until their final native frame is
acknowledged. Creating an iterator or receiving an intermediate `RETURNING` row
does not acknowledge completion; early cursor return still requires reconciliation.

Driver `metrics()` reports capacity, owners, healthy owners and quarantine. A
file path already owned by the same driver cannot be opened again until exit;
this reservation uses its resolved path spelling, not filesystem inode identity.
Different driver instances, aliases and external processes remain the host's
coordination responsibility. Use one supervisor per ownership domain and retain
finite SQLite busy and transaction-queue timeouts. The host's service manager must
also own its process group: an uncatchable parent-process death is not a promise
that JavaScript can reap every descendant. Child crashes and restart are covered
by the file/receipt fixtures; power loss and service-manager policy are separate.

The ordinary Store composition uses `openStore(model,{driver,path})`. To supervise
Store calls, retain the connection in a small driver wrapper's `open` method, then
call `owner.supervise(() => store.transaction(body), options)`. This uses the same
Store and transaction APIs. After owner loss, close the invalid Store, await owner
exit and explicitly reopen/reconcile. A failed-generation `close()` may reject;
its rejection never substitutes for the separate exit observation.

For an unknown outcome, the receipt key must identify the logical host request
and be stored in the same transaction as its business effect. After confirmed
exit, reopen and check that receipt under the host's normal authorization before
deciding whether to retry. SQLite journal/WAL recovery restores database state;
it cannot reconstruct a logical request identity the host never persisted.
The [Node SQLite API](https://nodejs.org/api/sqlite.html) documents no statement
interruption method. Jaren reports its observed cancellation capability; this
does not promise an upstream schedule or a permanent Node limitation.

All options below are positive safe integers. Row/byte/statement/cursor limits
retain the thread worker meanings. `maxOwners` includes startup and quarantine;
`timeoutMs` is the default supervised response deadline. `maxRequestBytes` bounds
each outgoing request before IPC; parameters must be SQLite scalars or byte arrays.
The process close deadline
and startup deadline can reject while termination is still pending. The reserved
owner credit remains until exit. Direct calls without `supervise`
retain the ordinary row, queue and step cancellation boundaries.

<!--fact:db.execution-options-->

| Option | Thread worker | Process owner |
|---|---:|---:|
| `windowRows` | 64 | 64 |
| `windowBytes` | 1048576 | 1048576 |
| `maxPending` | 64 | 64 |
| `maxStatements` | 1024 | 1024 |
| `maxCursors` | 64 | 64 |
| `allMaxRows` | 100000 | 100000 |
| `allMaxBytes` | 16777216 | 16777216 |
| `closeTimeoutMs` | 5000 | 1000 |
| `startupTimeoutMs` | 10000 | 10000 |
| `maxOwners` | — | 4 |
| `timeoutMs` | — | 250 |
| `maxRequestBytes` | — | 1048576 |

<!--/fact-->

## WAL pool policy

A file pool opens exactly one writer and `readers` read-only workers, verifies WAL,
and routes explicitly classified reads to readers. Unclassified work goes to the
writer. `:memory:` uses the writer alone. A pool opened with `readOnly: true` has
only read-only workers and requires an already-WAL file. Default reader count is
two (allowed range zero through 32); the queue holds every waiting request, each
for at most the connection's `queueTimeout`, or at most `queueCapacity` of them
when that is set (zero allowed: nothing waits), first in, first out within each lane:
a write waiting for the writer never waits behind reads waiting for a reader, and a
read never jumps an earlier read. A classified call that is over when it answers
(`run`, `get`, `all` — never a cursor) may borrow the free writer while every
reader is held, never while a write waits for it: readers held by open cursors do
not stall a read the writer could serve, at the price that a long read on the
borrowed writer delays a write that arrives during it. A cursor outside a
transaction waits for its reader for at most the connection's `queueTimeout`, then
refuses `JD2091`, as a parallel read does: a root cursor's first pull runs inside
the store's gate, so a cursor that finds every reader held gives the gate back
rather than holding every other call out. Metrics report active/idle/queued,
worker health/generation/role/executions, each worker's `statements` (the
prepared statements its own endpoint holds, as the worker host reports it — a
leak on the writer shows in the writer's number, never in a reader's), and wait
p50/p95 over the last 1024 admissions.

Compiled operation metadata supplies read classification, and SQLite itself
refuses a write on a read-only worker. The Store-bound relational engine
(`store.relational`, MODEL-FORMAT §5.3) classifies every read it plans: a root
`all`, `get` or cursor pull outside a transaction runs on a reader, while its
writes and everything inside a transaction stay on the writer. Its reusable
statements share one bounded cache per store, because a worker keeps at most
`maxStatements` prepared statements. Transactions pin one worker for their entire
lifetime, including nested savepoints. Normal writable Store transactions pin the
writer; a read-only opened pool pins a reader. There is no extra transport-specific
transaction API. Store root admission serializes unrelated operations by default,
to keep the ownership rules of MODEL-FORMAT §5.1; `reads: 'parallel'` opens the
classified root reads to the readers (below).

Worker loss settles in-flight work once and discards the slot's prepared cache.
Replacement occurs only after its lease/transaction settles. Failed replacement
stops further admission with its actual error rather than leaving callers queued
forever. Close refuses queued work, grants active work `graceMs`, and closes the
workers after that grace. A commit already submitted to SQLite owns its settlement;
close waits for its acknowledgement even beyond grace, without interrupting that
writer. Native-call termination has the limitation described above.

### Parallel root reads

```js
const store = await openStore(model, {
  driver: nodeWorkerPoolDriver({ readers: 2 }), path: 'application.sqlite', reads: 'parallel' });
store.capabilities.parallelReads; // 'parallel'
```

With `reads: 'parallel'` the Store admits its classified root reads (MODEL-FORMAT
§5.1 lists them) on the readers instead of through the one gate every other call
takes. Each read takes a reader and opens a read transaction there for its whole
extent, so all of its statements read one committed WAL snapshot; the read's async
context routes every statement it awaits to that reader, and reaches nothing else.
Two such reads run at once on two readers while the writer commits, and neither
sees a row the writer's open transaction has not committed. A cursor holds its read
from its first pull until it settles — exhausted, released, aborted, or closed with
the store — so a pool's open cursors hold as many readers: size `readers` for the
streams kept open. A read waits for a reader for at most `queueTimeout` (`JD2091`);
a one-shot read that finds every reader held runs on the writer when the writer is
free. Writes, transactions, live registration, root jobs and tracked reads keep
the gate. The in-thread, worker and process hosts have no readers and refuse the
option (`JD0009`), as does a writable pool on `:memory:` or with `readers: 0`;
every worker of a read-only pool is a reader. The price
is two round trips per read — its `BEGIN` and `COMMIT` on the reader — which
sequential tiny reads pay; the measurements below state it beside the gain.

## Synchronous cursors and include accounting

`store.sync.entity(name).cursor(document)`, `.loadCursor(spec)` and `.page(spec,
options)` use the same plans, classification, keysets and bounds as the asynchronous
entity set. Cursors implement `Symbol.iterator`, `next`, `return` and
`Symbol.dispose`; page methods return values. Early break, consumer throw, abort,
error and Store close release the row source exactly once. A scope cannot outlive
its transaction, and root cursors acquire admission per pull.

Admission per pull is not a turn of the event loop. A loop over these cursors runs
to its end without one, and so does a loop that awaits a root cursor of the
asynchronous Store on the in-thread host: each pull settles in microtasks, so no
timer or I/O callback runs until the cursor ends, where the worker, process and
pool hosts interleave them at every pull. `yieldEvery: { rows, ms }` on an
asynchronous root cursor gives the loop one macrotask between pulls (MODEL-FORMAT
§5.1); it is accepted and changes nothing on the other hosts, and the synchronous
cursors here, which cannot yield, refuse it (`JD0013`).

Include text is byte-checked before decoding. JSON parsing's construction traversal
records serialized UTF-8 sizes bottom-up; nested bounds read those sizes before
attaching reconstructed children. There is no second full nested stringify.
Numbers, control escapes, paired and lone surrogates have differential coverage
against the native JSON serializer. This is a bounded decoded graph, not a streaming
JSON parser: SQLite still produces the outer include text and JSON.parse constructs
its bounded value. The measurement below records the cost of the counting traversal
and WeakMap, including its timing and heap-growth regressions.

## Wasm capture and browser persistence

The wasm adapter probes create/attach/changeset/delete on a disposable live session.
Only success declares `sessions: true`; missing or failing bindings select journal
capture with `sessionReason`. Each changeset is copied out of wasm memory before its
native allocation is freed, so its buffer can be transferred. Every capture extent
and connection close deletes its owned session handles. Large integral JavaScript
numbers outside the safe integer range bind as doubles, avoiding the pinned oo1
binding's int64 truncation.

The data studio probes this ordered ladder independently of user agent:

| Mode | Requirements and durability | Synchronous/live |
|---|---|---|
| `opfs-sab` | COOP/COEP isolation, SharedArrayBuffer, registered VFS and write/reopen probe | Yes |
| `opfs-sahpool` | SAH-pool APIs and write/reopen probe; no isolation headers required | Yes |
| `indexeddb-snapshot` | IndexedDB atomic write/reopen probe and an exclusive Web Lock | No |
| `memory` | Last fallback; visibly non-durable, lost on reload | Yes |

On `opfs-sahpool`, `sqlite3Handle` corrects the VFS's reserved-lock answer for the
files it opens, so the rollback journal a worker terminated mid-transaction leaves
is rolled back on the next writable open. A read-only open keeps the pool's own
answer: it cannot roll a journal back, so the first open after a crash should be
writable.

A selected durable mode has an owner worker; other tabs use its channel. The UI
names the selected mode, durability and each rejected rung. The existing five boot
stages still name hung or failed work. The isolated fixture sets COOP `same-origin`
and COEP `require-corp`; this does not change production hosting headers.

`indexedDbSnapshotHandle(sqlite3, { name, indexedDB, maxBytes })` is an injected wasm
handle, not an OPFS VFS. It runs SQLite in memory and atomically replaces a versioned
IndexedDB snapshot after an autocommit write or transaction commit. A compare-and-swap
revision prevents independent connections overwriting a newer snapshot. The promise
resolves only on IndexedDB transaction completion. The default whole-database bound
is 16 MiB, checked before export and on restore. Each acknowledged write can therefore
copy the whole database: this fallback favors bounded durability over throughput.

Quota, revision conflict or persistence failure preserves the previously committed
snapshot and invalidates the in-memory connection (`JD2094`, non-retryable). Reopen
reads the last committed version. Interrupted replacements never publish partial
bytes. Read-only opens refuse writes. Live maintenance is explicitly unavailable
because commit acknowledgements are asynchronous; the studio Store pane refreshes
after writes. `openSnapshotStorage` exposes the versioned storage primitive for
hosts that need explicit snapshot cleanup.

## Measurements and reproducibility

<!--fact:db.hosts-->

Measured 2026-10-01, v24.20.0, AMD Ryzen 9 5900HX with Radeon Graphics; 7 samples per latency/include case.

| Host | Open p50 ms | Slow SQL p50 ms | Event-loop max ms | Tiny reads/s | Mixed work ms | Wait p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| node | 0.22 | 87.46 | 91.88 | 749427 | 214.80 | 0.00 |
| worker | 94.60 | 86.89 | 1.40 | 32651 | 215.91 | 0.00 |
| pool-1-reader | 189.60 | 87.49 | 1.76 | 32411 | 115.65 | 105.76 |
| pool-3-readers | 371.25 | 90.06 | 1.72 | 34703 | 65.55 | 54.87 |

| Host | Cursor rows | Cursor ms | Sampled heap growth MiB | Sampled total RSS MiB |
|---|---:|---:|---:|---:|
| node | 100000 | 125.81 | 22.17 | 108.56 |
| worker | 100000 | 293.41 | 13.94 | 152.00 |
| pool-1-reader | 100000 | 296.30 | 14.89 | 185.13 |
| pool-3-readers | 100000 | 287.10 | 14.75 | 253.58 |

| Store root admission (2000 rows) | Reads | Mixed work p50 ms | Tiny root gets/s |
|---|---|---:|---:|
| pool-1-reader | serialized | 143.63 | 23021 |
| pool-1-reader | parallel | 83.74 | 15363 |
| pool-3-readers | serialized | 141.32 | 20183 |
| pool-3-readers | parallel | 57.31 | 15009 |

On pool-1-reader, `reads: 'parallel'` runs the Store-level mixed work 1.72× faster than the serialized default and answers 33.26% fewer sequential tiny root gets per second.
On pool-3-readers, `reads: 'parallel'` runs the Store-level mixed work 2.47× faster than the serialized default and answers 25.63% fewer sequential tiny root gets per second.

| Bun 1.4.5 executable | Rows written | Rows streamed | Long read ms | Event-loop max ms |
|---|---:|---:|---:|---:|
| worker | 20001 | 20001 | 343.09 | 1.69 |
| pool | 20001 | 20001 | 404.64 | 3.22 |
| in-thread | 20001 | 20001 | 81.93 | 81.85 |

Built with `bun build --compile ./worker-app.js ./worker-endpoint.js --outfile worker-hosts-bun` and run with every source and module path removed; the long read is 5 whole-collection reads of 20001 rows. The worker host held the event loop at most 1.69 ms against the 50 ms bound and took 4.19× as long as the in-thread binding, which held the loop 81.85 ms. The pool host held the event loop at most 3.22 ms against the 50 ms bound and took 4.94× as long as the in-thread binding, which held the loop 81.85 ms. Built without the second entrypoint, the open refused: worker JD0003 (retryable: false), pool JD0003 (retryable: false). The side-effect import of `@jarenjs/db/worker-endpoint`, bundled alone, keeps the endpoint: 550121 bytes with Bun, 621957 with esbuild.

| Include accounting | Encoded bytes | Time p50 ms | Uncollected heap growth p50 MiB |
|---|---:|---:|---:|
| serialize-again | 3218891 | 11.84 | 8.00 |
| count-during-decode | 3218891 | 23.39 | 8.84 |

The worker event-loop acceptance bound is 50 ms. The original in-process baseline measured p50/p95/max event-loop delay of 1.07/86.97/87.62 ms, bare worker startup p50 27.48 ms, and duplicate include serialization 14.68 ms with 8.00 MiB uncollected heap growth. The current open measurement also includes driver probing; its startup cost is broader than that bare-worker baseline.

<!--/fact-->

The tiny workload is sequential `SELECT 7`; the mixed workload is 24 classified
reads with six interspersed writes. The Store-level rows run the same mixed shape
through one Store's root admission — a full scan per read, six interspersed root
writes — and 1000 sequential root point reads, serialized (the default) and with
`reads: 'parallel'`. RSS includes worker heaps. Heap-growth figures
are uncollected allocations sampled in this process, not retained memory and not
portable heap limits. Cursor sampling occurs every 1024 rows. The final runner
measures all hosts on the same file-based workload. Timing, memory and throughput
losses are kept beside event-loop gains; these are observations, not speed promises.

Run `node --expose-gc benchmark/store-hosts.js` for the current measurements.
`benchmark/store-hosts-baseline.js` reproduces the separate initial recipe; do not
replace the baseline when measuring a change. The JSON records include runtime,
host, SQL and sample count. `npm run docs:derive` bakes these tables;
`npm run docs:check` rejects drift.

<!--fact:db.browserHosts-->

15 storage scenarios passed without skips, measured 2026-09-08.

| Engine | Version | Isolated | Ordinary | OPFS denied | All storage denied / quota |
|---|---|---|---|---|---|
| chromium | 149.0.7827.55 | opfs-sab | opfs-sahpool | indexeddb-snapshot | memory (non-durable) |
| firefox | 151.0 | opfs-sab | opfs-sahpool | indexeddb-snapshot | memory (non-durable) |
| webkit | 26.5 | indexeddb-snapshot | indexeddb-snapshot | indexeddb-snapshot | memory (non-durable) |

webkit isolated fallback: JD2061 — opfs-sab: the SharedArrayBuffer OPFS VFS is not registered; opfs-sahpool: Missing required OPFS APIs.. Selected indexeddb-snapshot (persistent).

<!--/fact-->

Build the website, run `storage.spec.js` with Playwright's JSON reporter, then pass
the report to `node benchmark/store-hosts-browser.js /tmp/storehosts-browser.json`.
The committed JSON includes the exact recipe. On a host lacking WebKit libraries,
run the browser command in the Ubuntu Playwright container as the workspace user.
The matrix tests actual write/reopen, aborted snapshot replacement, denied storage
and quota failure. The final storage results are retained in
`benchmark/store-hosts-browser-results.json`.

## Scoped quirk review

Confirmed and fixed in the host path:

- Cursor abort/open races and late rows after return now release the eventual
  source exactly once; asynchronous failure/disposal waits for cleanup.
- Lost transaction generations unwind only when each owning rollback settles;
  failed commits retain their lease for rollback. Replacement failure stops admission
  with its actual error.
- Connection close releases active iterators. Remote shutdown starts its deadline
  before waiting for a native row; closed pools report no healthy or active worker.
- A failed session allocation no longer leaves capture depth open for the next
  write. Wasm session bytes have independent ownership and deterministic deletion.
- The pinned oo1 numeric binder truncates huge integral Numbers through int64;
  the adapter binds these as doubles, proven by the shared adversarial oracle.
- IndexedDB synchronous put failures and blocked opens settle and clean up;
  failed replacement preserves the previous committed bytes and invalidates the
  in-memory state. Browser tests prove the same behavior in actual storage.
- The pinned wasm build removes its private OPFS helper after initialization;
  the SAB path now removes closed files through the public storage API.
- Storage selection can finish before the Store opens. Query and insert controls
  now wait for the open acknowledgement, preserving input during slower IndexedDB
  boots. Browser assertions use stored rows when live maintenance is unavailable.
- The requested generation-code slot was already assigned to seek-anchor typing.
  Generation fencing uses the fresh `JD2090` code and preserves `JD2086`.

Confirmed beside this path, left unchanged:

- Root Store admission serializes unrelated operations by default; with
  `reads: 'parallel'` the classified root reads use the pool's readers
  (see Parallel root reads).
- V8 termination cannot preempt native SQLite execution. A true statement interrupt
  would need binding support; shutdown documents the unknown outcome explicitly.
- The browser IndexedDB topology still exposes no synchronous live maintenance.
  Node workers can explicitly select the shared durable resnapshot helper;
  browser fallback qualification remains scoped to its existing refresh flow.

Checked and dropped:

- Browser database work already runs outside the UI thread; adding another Store
  or another query/transaction API was unnecessary.
- Build flags alone do not establish session support, and isolation headers alone
  do not establish a working VFS. Disposable live probes decide both.
- A second include serialization was unnecessary for exact Unicode byte bounds;
  the differential counter and deliberate off-by-one mutation detected disagreement.
- Read-only WAL workers do not accept writes, nested scopes do not migrate,
  transient cursors do not exhaust the statement cap, and failed writes are not
  automatically replayed. The lifecycle and fault corpus exercises each boundary.


## Existing-file adoption and backup

Node and Bun qualify explicit SQLite column mappings and scoped prepared SQL.
The synchronous transaction API exists only when the driver's observed
`synchronous` capability is true; worker and other async-only hosts expose no
sync twin. PostgreSQL qualifies asynchronous native scalar adoption with an
explicit driver-owned schema; see [column adoption](MODEL-FORMAT.md#postgresql-column-adoption)
for exact codecs, native query subsets and host RLS ownership.
Unknown application-trigger effects do not qualify
capture or replication; those combinations refuse before an adoption claim.

Closing a Bun connection requests immediate native database closure. This also
finalizes prepared statements whose JavaScript weak references have cleared;
file release does not depend on a later garbage-collection cycle. Reachable
statement cleanup and native close errors remain observable. Statements cannot
outlive the connection, including when adapting an existing Bun database. A
statement the store prepares for one use — an `explain()`'s plan, a profile's
full-scan check — is finalized when that use ends: `bun:sqlite` has no
statement reset, and an `EXPLAIN` it has read to the end still counts as
active, which kept the connection's read transaction open, so the store read
an old snapshot and a writer beside it in a rollback journal was refused busy.

Both hosts back up through SQLite's online backup, page by page into a sibling
temporary, and publish it with the shared atomic publisher; both include
committed WAL, keep free pages, and report progress under one contract (no
event after the final step, none repeated). Node copies on the store's own
connection on the platform's thread pool, so the event loop keeps running and an
abort from a timer stops the copy between pages; writers proceed during it.
Bun copies on a dedicated read-only `node:sqlite` connection to the same file,
inside one read transaction, under the store gate: the store's calls wait for
the copy, which is the store as it stood when it began. Other connections'
writes wait for the whole copy under a rollback journal (and fail once their
busy timeout passes); under WAL they proceed, but no checkpoint passes the
copy's snapshot until it ends. The copy reopens the file SQLite reports for the
database, so a path renamed or replaced under an open Bun store copies what the
path holds now, or fails. Bun's `node:sqlite` runs every step before it
returns, so that connection and its copy live in a worker: the calling thread
stays free while it copies (timers, I/O and other work run), each step's
progress event reaches `onProgress` there, and an abort — raised inside
`onProgress`, by a microtask, a timer or an I/O callback — or a passed deadline
stops the copy at the worker's next step, or before publication once the last
page is copied; no event is delivered after it. The worker's module travels as
a `data:` URL inside the driver, so a bundle or a `bun build --compile`
executable needs no second entrypoint for it; a compiled executable on Linux
is qualified by a test that builds one. The copy waits on no timer, so fake
timers cannot stall it. The worker begins its read transaction while the
calling thread waits — a few statements on a free file, so a commit of that
thread's own on another connection cannot make the copy's first read busy,
as none could while the copy began on that thread. An attempt that meets a
lock another connection holds fails at once, and the worker pauses on its own
thread before the next one, while the calling thread runs — so a lock a timer
or an I/O callback of that thread releases is released — until the busy
timeout has passed, when the backup fails busy. A store call made
during the copy waits for it at the store gate, as for a transaction, and fails
`JD0012` once `queueTimeout` passes.
A Bun database without a file, a Bun runtime without
`node:sqlite`, and a `bun:sqlite` on another SQLite library than `node:sqlite`'s
(compared before the file is opened) copy with one `VACUUM INTO` statement
on the calling thread instead (one step, no event). Neither host allocates a whole-database
JavaScript image; native SQLite caches and temporary storage govern working
memory. Publication is refused while the target's `-wal` holds frames or its
`-journal` is hot, and every failed backup removes its temporary with the
temporary's side files. Process-kill tests
cover rebuild copy, table drop, commit and backup publication on both hosts;
these tests do not establish power-loss durability. Compiled executables are
qualified by their own harness (see Bundled and compiled executables).
