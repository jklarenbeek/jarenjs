# @jarenjs/core

Compose `core/virtual`, `core/range`, `core/search` and the shared retry/scheduling capabilities through the [public adoption recipes](../../docs/ADOPTION-EVIDENCE.md). The host supplies storage, workers and product policy; pure kernels own none of those resources.

The zero-dependency foundation of [Jaren](https://github.com/jklarenbeek/jarenjs). Everything the rest of the suite is built on lives here — type guards, Unicode-aware string handling, a large text-validation toolbox, number range helpers, fixed-point and vector math, the calendar kernel, the spatial kernel, the vector kernel, the interval kernel, the message-catalog compiler, unit/currency conversion and a finance library.

None of it depends on JSON Schema: every module can be used standalone in any JavaScript project.

`createBoundedCache(limit, onEvict?)` and `createSemanticCache(limit, onEvict?, options?)`
notify an owner after a capacity eviction removes an entry, before the replacement
is inserted. The semantic hook receives the complete serialized identity and the
stored entry. Hits, replacement of an existing key and clear do not notify;
neither do the bounded cache's explicit deletion or the semantic cache's
unkeyable values. The caller owns resource cleanup and any explicit clearing.
A limit under 1 retains nothing: each `set` hands its entry straight to the hook
(it used to throw on the first `set`).

Answers that changed (upgrade notes): `isValidIRegexp` is `false` for a grammar-valid pattern no `RegExp` can be built from (`[z-a]`, `a{3,2}`, a quantified `^` or `$`) where it was `true`; `getUniqueArray` keeps one `NaN` where it
dropped every one (so `isUniqueArray([NaN])` is `true`) and runs in linear time;
`getValidFloat64(NaN, d)` answers `d`, like the 16- and 32-bit twins, where it answered
`NaN`; `lerpColor` holds every channel to 0-255 when `t` extrapolates (it spilled into the
next channel, and a negative `t` returned a malformed `#80`); `canonicalNullable` answers
`null` for a prototype-named `type` such as `constructor` (it answered a canonical form,
or threw with a sibling keyword); `haversineDistance` over a NaN coordinate is `NaN`
(it was half the planet, 20,015,114 m); `Float64.fib(Infinity)` and `Float64.factorial(Infinity)`
answer `Infinity` (they never returned).
`quantile(..., { method: 'nearest-rank' })` reads a decimal probability as the rank it names
(`p = 0.07` over 100 values is the seventh; it was the eighth, and the default 95% bootstrap
interval over 1000 resamples took rank 26 for its lower bound instead of 25). `lerpColor` and
`relativeLuminance` read `#rgb` as `#rrggbb` (they parsed it as the number 0x0rgb).
`pointInRing` counts the right and top edges and every corner of a ring as inside, like the
left and bottom ones (they answered `false`). `pointInPolygon` counts a position on a hole's edge or vertex as inside the polygon (the
boundary rule), where the hole's right and top edges and corners used to be inside and its left and
bottom edges outside; only a position strictly inside the hole is outside. `pointInRing` answers
`false` for a ring holding a member that is not a position of finite numbers
(`5`, `{}`, `[1]`, `NaN`, and `'12'` or `[null, null]`, which arithmetic would read as numbers) or missing one, and `pointInPolygon` and `containsPosition` answer `false` for a
polygon with any such ring, a hole included, where the even-odd count over its edges could answer `true`
for a point outside the ring; `geometryArea` and `geometryLength` read the ring as holding no positions
([GEO](docs/GEO.md)). `isValidMACAddr` refuses an address that
changes its separator or grouping (`aa:bb:cc-dd:ee:ff`, `Bf27.c107d3b1`). `geoJsonToWkt`
answers `null` for a ring the reader would refuse (fewer than four positions, ends that
differ), a one-position line and collections nested past eight, where it wrote text
`isValidWkt` rejects.
`equalsDeep` compares two `Date`s by instant (every pair used to read equal) and
reads a null-prototype object like any other. `axisTicksLinear` keeps the tick at
either end of the domain when the quotient rounds just short of a whole number
(`[0, 0.3]` lost its `0.3`, `[0.1, 0.7]` its `0.7`).
`getInclusiveExclusiveBounds` answers both bounds when the exclusive one is a value
(`(t, 10, 20)` is `[10, 20]`; it answered `[undefined, 20]`) and keeps the inclusive one when
the draft-04 modifier is `false` (it read `false` as a bound); `utf8ByteLength`
(`@jarenjs/core/string`) refuses anything but a string with a `TypeError` naming
what was given, where a number, a boolean or an object measured 0 bytes and so
passed a byte bound as empty (a `String` wrapper object is still measured as the
string it wraps). `countCodePoints`, `countCharCode`, `toCodePoints`, `fnv1a`,
`hashContent`, `isAsciiString`, `getStringLength` and `slugify` refuse a non-string the
same way, where a number, a boolean or an object answered as the empty string (`0`, `[]`,
`hashContent({})` equal to `hashContent('')`, `isAsciiString(5)` `true`,
`getStringLength(5, true)` `NaN`, `slugify(5)` `''`); `fromCodePoints` refuses what is no
list of code points (`fromCodePoints(5)` answered `''`, and a string `'65'` encoded
U+0006 U+0005), and still reads an array or a typed array. `isStringWhiteSpace`,
`isStringUpperCase`, `isStringLowerCase`, `compareCodePoints` (either side), `kebabCase`
and `escapePointerToken` refuse a non-string the same way, where `isStringWhiteSpace([])`
answered `true`, `compareCodePoints(5, '')` `1` and `compareCodePoints([], '')` `0`, and the
other four threw the host's unnamed `TypeError`; `isStringWhiteSpace` still answers `true`
for `null` and `undefined`, and a `String` wrapper object's case is now read as its
string's (`isStringUpperCase(new String('A'))` answered `false`).

`equalsJson` (`@jarenjs/core/object`) compares the two objects JOSL and JSONX
read text into by what they hold: a `Date` equals a `Date` of the same instant
and a `RegExp` a `RegExp` of the same source and flags, and neither equals
another object. *Upgrade: both used to compare as `{}`, so any two were equal.*

`equalsJson` and `stableStringify` (`@jarenjs/core/object`) walk a deep value on
their own stack instead of the host's, so a value nested past the host stack
answers; past 10000 levels, a nesting no default host stack could walk
recursively, they throw a `CodedError` named `JsonDepthError` with code `JO2001`
(`a value nested deeper than 10000 levels cannot be compared`, `... serialized`).
A cycle is refused as a cycle: a `CodedError` named `JsonCycleError` with code
`JO2002` whose `docPath` is the member that closes it (`a circular reference
cannot be serialized at /self`; `equalsJson` names the value, `a circular
reference in the second value cannot be compared at /self`). The bound is fixed,
so the refusal is the same on every host; `contentKey`, which serializes through
`stableStringify`, and the JSON Patch and Merge Patch diffs of `@jarenjs/json`
hold the same one. Every other answer is unchanged byte for byte. *Upgrade: a
value nested past the host stack, or a cycle, used to escape as an uncoded
`RangeError`; a cycle was then refused as `JO2001`, a value nested deeper than
10000 levels, with no location — code that caught `JO2001` for a cycle catches
`JO2002`.*

`equalsDeep`, `isUniqueDeepArray` (which compares through it) and `deepFreeze`
(`@jarenjs/core/object`) walk a deep value on their own stack too, with no bound:
a value nested past the host stack is compared, or frozen, at any depth. Two
values holding cycles compare as the infinite values they unfold to: a pair met
again inside its own compare is taken as equal, so `a = [a]` equals `b = [b]`
and `a = [a, 1]` does not equal `b = [b, 2]`. Every other answer is unchanged.
*Upgrade: such a value, or two values whose compare follows a cycle, threw an
uncoded `RangeError`, and so did the `uniqueItems`, `const` and `enum` checks of
`@jarenjs/validate` over such an instance.*

`equalsDeep` (`@jarenjs/core/object`) is one relation, the same in both orders,
that tells apart values whose state is not in their members, and
`isUniqueDeepArray` answers by it: `isUniqueDeepArray([a, b])` is
`!equalsDeep(a, b)` for any two values, in either order.

- A value that is no object equals only itself: a symbol that symbol alone,
  `NaN` nothing (itself included), `0` also `-0`. A function equals a function
  of the same text (`toString()`), and no object.
- An object never equals a value that is none, so a wrapper object
  (`new String('a')`, `new Number(1)`, `Object(1n)`) is not its primitive.
- Two objects are equal when their prototypes name one constructor, the state
  their kind keeps outside its members is equal, and their own enumerable
  members are, each compared by this relation. That state is a wrapper's
  primitive (two `new Number(NaN)` are unequal, as `NaN` is); a `Date`'s
  instant (two invalid Dates are equal); a `RegExp`'s source and flags; a
  `Map`'s entries, keys by identity and values by this relation; a `Set`'s
  members, by identity; the bytes of an `ArrayBuffer` or a `SharedArrayBuffer`
  and the bytes a `DataView` shows; an error's `name`, `message`, `cause` and
  `errors`; and the length of an array that is no plain one (an instance of an
  Array subclass, an array of another realm).
- The kind is read from the value itself: an instance of a subclass
  (`class Registry extends Map`) and a built-in of another realm (an iframe,
  `node:vm`) are compared by that state, and an object that only inherits from
  a built-in's prototype (`Object.create(Date.prototype)`), or a Proxy of a
  built-in, by its members alone.
- A plain array is its elements by index (a hole reads as `undefined`) and a
  typed array its elements: a named member of either is not read.

Not read, so two values that differ only there are equal: a non-enumerable or
symbol-keyed member, a `RegExp`'s `lastIndex`, and state the host keeps to
itself — a private field, the outcome of a `Promise`, the entries of a
`WeakMap`, what a Proxy wraps, what a bound function binds (a function is its
text). Two `Map`s keyed by two equal objects, or two `Set`s of two equal
objects, are unequal: a key and a member are compared by identity. No answer
on JSON values changed, nor any answer on `undefined`. *Upgrade: the relation
read only its first argument for what it is, so it differed by order —
`equalsDeep(new String('ab'), 'ab')` and `equalsDeep(new Number(1), 0)` were
`true` and their reverses `false`, an object whose prototype is
`Function.prototype` equalled every function and no function equalled it, and
`{ a: 1 }` equalled an object that lists another member and holds `a`
non-enumerable, not the other way round — and it took as equal two distinct
symbols; two wrappers of one class whatever they wrap (`new Number(1)` and
`new Number(2)`); two `ArrayBuffer`s, two `DataView`s and two errors of one
class whatever they hold; two instances of one subclass of `Map`, `Set` or
`Date` whose own members are equal; two `Date`s, `RegExp`s, `Map`s or `Set`s
of one state whose own members differ; two built-ins of one class of another
realm; and two instances of an Array subclass of two lengths that hold no
element. Each pair is unequal now, in both orders. An object that only
inherits from the prototype of a `Date`, a `RegExp`, a `Map`, a `Set` or a
typed array, or a Proxy of one, threw a `TypeError` when it was compared with
another object of that prototype; it is compared by its members and equals no
real one. Two values holding a cycle that two members lead back into
(`a.x = a; a.y = a`, a tree whose nodes hold their parent) did not return; they
are compared as every cycle is.*

`cloneJson` (`@jarenjs/core/object`) copies a deep value on its own stack too,
with no bound: a value nested past the host stack is copied at any depth, and a
container reached twice is copied once per reach, as before. A cycle has no
copy: it is refused as a `CodedError` named `JsonCycleError` with code `JO2002`
whose `docPath` is the member that closes it, the first the copy's own member
order meets (`a circular reference cannot be copied at /self`). Every other copy
is unchanged. *Upgrade: such a value, or a cyclic one, threw an uncoded
`RangeError`, and so did the `@jarenjs/validate` normalizer filling a default
nested that deep.*

`locateCycle(value)` (`@jarenjs/core/object`) answers that pointer for any
value: the first member, walking arrays by index and object members in sorted
order (the order `stableStringify` and `canonicalizeJson` write them, so the
three name the same member), whose value is a container already open above it,
or `undefined` when there is none within 10000 levels. A loop longer than the
bound is a value as deep as it (`JO2001`). The walks search for a cycle only
once they reach the bound, so a value without one costs nothing more.

`semanticKey(value, options?)` (`@jarenjs/core/object`) is the collision-free
identity the semantic cache keys by, in two forms of one serializer with the same
strictness and refusals. By default it is order-insensitive, as JSON data is:
object members are sorted, so two values differing only in member order share a
key (a `contentKey` fingerprint always does). `{ ordered: true }` keeps members
in enumeration order, so member order is part of the identity, and
`createSemanticCache(limit, onEvict, { ordered: true })` keys that way. A cache
whose entries depend on member order must use the ordered form: anything compiled
from a JSON query document (`$for` and `$let` bind in key order, and a `$return`
object's members are the output's in that order) or computed by one over its
input. The ordered key refines the default — values sharing an ordered key share
the default one — so it costs at most an extra miss. The default is unchanged by
the option's arrival; a consumer that adopts the ordered form stops serving one
document's entry to another that differs from it only in member order.

`semanticKey`, and so every `createSemanticCache` lookup, walks the value to prove
it can be keyed. When that walk finds the whole tree immutable — every array and
object frozen, as `deepFreeze` leaves it, every keyed member a data property and
no array with holes — the key is remembered for that root object, per key form,
and the next call with the same object returns it without walking. A frozen tree
cannot change, so the key stays exact. A value with one unfrozen container, an
accessor or a hole anywhere is walked on every call, a refused value is refused
on every call. A fresh wrapper built per call (a tuple such as
`[document, options]`) is walked, but a frozen tree inside it is remembered the
first time (when it took 32 containers or more to write) and joined on every later
call, so `[document, dialect, strict]` costs the tuple, not the document; a joined
tree counts its height against the depth bound below, so the key and each refusal
are the walk's. The remembered key is held weakly, as long as its root object lives.

`semanticKey` holds the same bound and names a cycle the same way: past 10000
levels it throws `JO2001` (`a value nested deeper than 10000 levels cannot be a
cache identity`), and a cycle `JO2002` at the member that closes it, the first
the key's own member order meets (`a circular reference cannot be a cache
identity at /self`). Every other value it cannot key stays a `TypeError`. *Upgrade:
a cycle was a `TypeError` (`semanticKey: a cycle at /self cannot be a cache
identity`), and a value nested past the host stack an uncoded `RangeError`; one
within 10000 levels now has a key. A caller that read a `TypeError` as "not
cacheable" reads the coded refusal the same way: the formula compile cache and
the formula batch's input keys report it with its code.*

A value that shares subtrees costs its distinct subtrees, not the subtrees it
reaches. Past a budget of plain work (2^20 pairs of containers for
`equalsJson`, 2^18 containers for the writers), `equalsJson` carries on
remembering the pairs it found equal, and `stableStringify`, `semanticKey` and
`contentKey` carry on remembering the text they wrote and joining it wherever a
container is reached again, so 40 levels of `d = [d, d]`,
built separately on each side, compare at once. Every answer is the plain walk's:
the same text character for character (a key or fingerprint a host stored
stays valid), the same difference, and the same cycle, depth or member refusal,
a container met again deeper refused where the walk down it would pass 10000
levels. A value past the budget pays a map lookup per container it reaches,
shared or not. A text longer than the host's longest string (536870888
characters on Node) is refused with a `CodedError` named `JsonLengthError`, code
`JO2009` (`a value whose text is longer than the host's longest string cannot be
serialized`, `… cannot be a cache identity` from `semanticKey`), the code the JSON
value table of `@jarenjs/json/canonical` registers. `isPastLongestString(error)`
tells the host's refusal of such a text from any other `RangeError` (a call
stack exhausted), and `textTooLong(verb)` builds the refusal, so a writer
outside this package refuses alike. `isStackExhausted(error)` tells the other
one: whether a thrown value is this host's own refusal of a call its stack
cannot hold, read once from the host by recursing until it refuses (V8 and
JavaScriptCore throw a `RangeError`, SpiderMonkey an `InternalError`, each
with a text of its own), never another error of that class nor a `CodedError`.
A recursion that catches it where the stack has unwound can raise a coded
refusal in its place, as the validator does (`JK2001`); while the stack is
still full a call throws again, so the frames below only restore what they
changed by assignment and rethrow. The bound is the host's own,
so every text the host can hold is written as before, and an ordinary value pays
nothing for it. *Upgrade: two separately built shared values took time
exponential in their levels to compare, and keying or serializing a heavily
shared value exhausted the heap and aborted the process; a text past the host's
longest string (27 levels of `d = [d, d]` on Node) escaped as the host's uncoded
`RangeError` (`Invalid string length`).*

The GeoJSON traversal of `@jarenjs/core/geo` holds a bound of its own:
`eachPosition`, `bboxOf`, `positionsOf`, `centroidOf`, `geoDistance`, `geometryOf`,
`geometryArea`, `geometryLength`, `containsPosition`, `ringsClosed`,
`simplifyGeometry` and `geoJsonToWkt` walk a value nested past the host stack,
and refuse one past 100000 levels with `JO2001` and a cycle they follow with
`JO2002` at the member `locateCycle` names (`a circular reference cannot be walked as GeoJSON at
/coordinates/0`; `simplifyGeometry` says `simplified`). A cycle in a member a
walk does not read is not refused, and `geoJsonToWkt` answers `null` for a
FeatureCollection nested past its eight levels, one that holds itself among them.
The bound is ten times `equalsJson`'s because a walk on the host's stack took a
whole collection (two levels) or Feature per frame, and answered nests past 10000
levels on a default host stack; no value it answered there is refused. *Upgrade:
such a value used to escape as an uncoded `RangeError`.*

## Modules

| Import | Contents |
|---|---|
| `@jarenjs/core` | type guards and getters (`isStringType`, `isObjectClass`, `getIntegerType`, ...) |
| `@jarenjs/core/array` | array helpers (`isUniqueArray`, `getUniqueArray`, `includesAll`, ...) |
| `@jarenjs/core/object` | deep equality (`equalsDeep`, JSON-only `equalsJson`), the `isJsonObject` and deep `isJsonValue` predicates, `__proto__`-safe `setObjectMember`, `deepFreeze`, the `locateCycle` pointer, map/set merging, the collision-free `semanticKey` (order-insensitive, or `{ ordered: true }`) and the `contentKey` fingerprint |
| `@jarenjs/core/string` | Unicode string helpers (`countCodePoints`, `compareCodePoints`, ...), regex compilation and repeatable `createRegExpTester` predicates, the suite's one content hash (`fnv1a` and the `hashContent` fingerprint over it), `sha256Hex` — the asynchronous lowercase hex SHA-256 of a string's UTF-8 bytes, an `ArrayBufferView`'s exact bytes or an `ArrayBuffer`, on `globalThis.crypto.subtle` and, where that is missing (a browser page outside a secure context, such as plain http at a network address), a built-in FIPS 180-4 SHA-256 to the same answer, `kebabCase` and `escapePointerToken`, the RFC 6901 token escape every JSON Pointer writer shares |
| `@jarenjs/core/model` | `withoutModelRenameHints` copies a model without collection/entity rename hints, preserving nested schema annotations and declaration order |
| `@jarenjs/core/cache` | the bounded LRU with key deletion (`createBoundedCache`), the reference-keyed `createWeakCache`, and `createSemanticCache` — keyed by what a value IS; both bounded caches accept an optional capacity-eviction hook |
| `@jarenjs/core/random` | the suite's one seeded generator (`mulberry32`, pinned sequence, ToUint32 seed) and the draws built on it: `randomInt` over a half-open range, in-place Fisher–Yates `shuffle`, and `drawDistinct` — `k` distinct indices from one stream |
| `@jarenjs/core/runtime` | the runtime record — `createRuntime({ now, uuid, random, zoneProvider })`, frozen, defaulting member for member to the platform's own (`Date.now`, `platformUuid`, `Math.random`, no zone provider; `platformUuid` is `crypto.randomUUID()`, or an RFC 9562 version-4 id from `crypto.getRandomValues` where `randomUUID` is missing — a browser page outside a secure context) — that the store (its query deadlines included), the jobs engine, the migration runner, every contract binding and the contract memory ledger take as `runtime`, so a deterministic run is configured once; a subsystem's own explicit option wins over the record, and the record reaches hosts, never query compilation |
| `@jarenjs/core/stats` | descriptive statistics over a sample: `mean`, sample `variance`/`stddev`, the midpoint `median`, and `quantile(values, p, { method })` — `p` on 0..1 under a NAMED rule, `'nearest-rank'` or `'linear'`, because a default would decide silently; an empty sample answers `undefined`, never `0` |
| `@jarenjs/core/async` | `mapConcurrent(items, limit, worker, { signal })` — the bounded ordered asynchronous map: never more than `limit` workers in flight, results in input order, a rejection or an abort stops dispatch and drains the lanes before the map rejects, so nothing is still running when it settles; and `createAwaitedSink(sink)` — the suite's one write serializer: every `write` waits for the previous one to settle (a sink may answer a promise — a socket waiting for `drain`, a stream waiting for the consumer's pull), `end` waits for every write, `abort` rejects what is still queued at once, one failure stops everything behind it, and a synchronous sink stays on a no-promise fast path. `createLatestDelivery(observer, coalesce?)` bounds callback delivery at one active and one latest event, isolates failures and drops pending work on close |
| `@jarenjs/core/checksum` | `crc32(bytes)` computes the unsigned CRC-32 used by PNG and ZIP over a byte view, without changing it; empty input answers 0 |
| `@jarenjs/core/chunk` | cutting a value down to size: `sizeOf` (the suite's one size rule — a string is its length, anything else its JSON), `excerpt`, `truncate`, and `chunkText` by size, line or separator with offsets that locate a piece in its source (an empty separator, which used to loop forever, and a NaN size or overlap are a `TypeError`) |
| `@jarenjs/core/scan` | char-code constants and predicates for recursive-descent parsers |
| `@jarenjs/core/message` | the message template/catalog compiler shared by the validator and the form layer, and the form-chrome words both `@jarenjs/forms` and `@jarenjs/app` read (`formChromeLabels`, `formChromeMessagesEn`) |
| `@jarenjs/core/schema` | the JSON Schema constraint-keyword groups (`NUMERIC_CONSTRAINTS`, `STRING_CONSTRAINTS`, `ARRAY_CONSTRAINTS`, `OBJECT_CONSTRAINTS`) that forms, emit and the validator compose, the per-type `TYPE_SCOPED_KEYWORDS` and `ANNOTATION_KEYWORDS`, ordered `SCHEMA_VALUE_KEYWORDS` / `SCHEMA_MAP_KEYWORDS` / `SCHEMA_LIST_KEYWORDS` that readers extend with their own compatibility rules, and the suite's one nullable normalizer: `splitNullable` gives the non-null branch of `type: [T, 'null']` or of a two-branch `anyOf`/`oneOf` (structural — forms, the contract transport compiler), `canonicalNullable` the one spelling only where both accept the same values (value-exact — the contract diff) |
| `@jarenjs/core/color` | pure color math (`lerpColor` — hex `#rrggbb` interpolation) |
| `@jarenjs/core/number` | boolean/number/integer coercion helpers (`isIntishType`, ...) and `isJsonNumberString`, the strict lexical JSON-number predicate shared by query casts and schema normalization; conversion and overflow policy stay with each caller |
| `@jarenjs/core/integer` | `int8` ... `uint64` ranges and validators |
| `@jarenjs/core/float` | `float16` ... `float64` constants, validators, increment/decrement |
| `@jarenjs/core/bigint` | bigint helpers (`BigInt_min`, `BigInt_MinMax`, ...); **breaking change of `@jarenjs/core/bigint`:** `BigInt_min` now answers the smallest and `BigInt_max` the largest, where they used to answer each other's value (swap any caller that relied on the old answers), and the functions are typed `bigint` instead of `any` |
| `@jarenjs/core/dates` | RFC 3339 / ISO 8601 validation, plus the calendar kernel: integer date arithmetic, compiled formatting, durations |
| `@jarenjs/core/geo` | the spatial kernel over GeoJSON: robust orientation, great-circle measurement, rings, bounding boxes, geohash, GeoJSON/WKT validity, a packed-Hilbert box index, Web Mercator and Douglas-Peucker simplification |
| `@jarenjs/core/vector` | the vector kernel over plain arrays: dot, cosine and Euclidean similarity (higher-is-better; a malformed pair scores 0), l2 normalization, the packed little-endian Float32 form and the one shape guard (`isVector`) |
| `@jarenjs/core/series` | the temporal kernel over plain records: instant/sample/interval normalization with a stable sort, half-open `[start, end)` set algebra (overlap, merge, subtract, gaps, coverage, slot enumeration, concurrency counts, short gaps), a static interval index, and the series operations built on them — fixed and calendar buckets with five fill policies, time-width rolling aggregates, as-of joins and gap-aware downsampling, on an injected zone seam |
| `@jarenjs/core/calendar` | local-time resolution over the injected zone seam: `classifyLocal` (exists, gap or fold, with every candidate instant), `resolveLocal` under a named `rfc5545`/`later`/`reject` policy with no default, `isZone`/`assertZone`, `todayIn` over the runtime clock; the date, floating, utc, zoned and date-range values as frozen JSON with a schema twin, `bindFloating`/`toUtc`/`shiftCivil`, `splitByCivilDay`; RFC 5545 recurrence rules (the whole grammar checked, DAILY, WEEKLY, MONTHLY and YEARLY expanded) inside an explicit horizon and budget, recurring series with RDATE, EXDATE and overrides, `weeklyPattern`; prioritized availability layers evaluated into available, busy and unknown spans (unknown is never free) with `availabilityOf`, `freeBusy` and `findAvailableSlots`; and the `CalendarError` code table |
| `@jarenjs/core/assign` | the assignment engine's mechanism, with no rule vocabulary: an assignment problem (resources, timed tasks with demand slots, fact tables, assignments with locks, a baseline) as revisioned JSON with a schema twin at `@jarenjs/core/schemas/assign/problem.schema.json`, `admitProblem`; the host rule contract, `registerRules`; exact explained scoring, `scoreAssignment`, `compareScores` and `explain`, under `ASSIGN_LIMITS`; incremental and what-if evaluation, `createEvaluator`, whose every answer is the bytes full scoring answers; search and repair, `solve` (`exhaustive` within `SOLVE_LIMITS`, a greedy `construct` with an optional integer `rank` hook, `local` search that repairs against a baseline with hard and soft locks and reports churn, and `auto`) with an honest status and a re-validated proposal; and the `AssignError` code table |
| `@jarenjs/core/assign/days` | the civil-day seam for `resource-day` rules, `civilDays({ zoneProvider, policy })`: each task's interval cut at the civil days of its own zone by the calendar (23- and 25-hour days included), with the provider's identity in provenance; a separate subpath so the base `@jarenjs/core/assign` carries no calendar |
| `@jarenjs/core/text` | text validators: emails, hostnames, IPs, URIs/IRIs, UUIDs, punycode, ... |
| `@jarenjs/core/math` | int32/float64 math and 2D/3D vector classes; the linear `remap` and unit-interval `clamp01` |
| `@jarenjs/core/finance` | zero-dependency finance/trading formulas: TVM, cash flow, amortization, interest, depreciation, bonds, technical indicators, returns/risk |
| `@jarenjs/core/convert` | pure deterministic quantity conversion: affine dimensional units and rate-table currency |

Deep imports work too (`@jarenjs/core/text/email`, `@jarenjs/core/math/vec2f64`, `@jarenjs/core/finance/tvm`, ...).

## Strings and Unicode

`@jarenjs/core/string` counts string length the way JSON Schema expects — by grapheme cluster, not UTF-16 code units — without paying for `Intl.Segmenter` unless the string actually needs it:

```javascript
import { getStringLength, isAsciiString, createRegExp, createRegExpTester } from '@jarenjs/core/string';

getStringLength('hello', true);       // 5  (ASCII fast path: str.length)
getStringLength('héllo', true);       // 5  (surrogate-aware code point count)
getStringLength('👨‍👩‍👧‍👦', true); // 1  (grapheme segmentation, only when clusters can form)
getStringLength('👨‍👩‍👧‍👦');       // 11 (default: plain UTF-16 length)

createRegExp('^\\p{L}+$');            // unicode-flagged RegExp
const matches = createRegExpTester('/^x/gi');
matches('X'); matches('X');          // true both times; global/sticky state is isolated
```

`createRegExp` reads `/source/flags` as a literal only when a closing slash is followed by flag letters, so `'/users/[0-9]+'` is a pattern that starts with a slash (it used to throw), and a `v`-mode literal keeps `v` instead of gaining `u`. `isStringRegExp` reads a string as a Unicode-mode pattern source first, the reading JSON Schema gives `pattern` and the `regex` format, so `'/a/gg'` is a regular expression (the text `/a/gg`); only a string that is no valid source falls back to the literal (`'/[\\p{L}--[a-z]]/v'`), as the validator's `pattern` does, and a string not written as a literal is compiled once, valid or not. *Upgrade: it read the literal first, so `'/a/gg'` (flags the engine refuses) was not a regular expression.* `getStringLength(str, true)` counts a CR LF pair as one grapheme in ASCII text too.

## Text validation

`@jarenjs/core/text` is a validation toolbox that backs the [`@jarenjs/formats`](../formats) package but stands on its own — every function takes a string and returns a boolean, with cheap common-case fast paths before comprehensive parsing:

```javascript
import { isValidEmail, isValidIdnHostname, isValidIPv6, isValidUriTemplate } from '@jarenjs/core/text';

isValidEmail('"joe bloggs"@example.com'); // true (RFC 5321, quoted-string form)
isValidIdnHostname('실례.테스트');          // true (IDNA contextual rules included)
isValidIPv6('::ffff:192.168.0.1');        // true
isValidUriTemplate('/users{/id}{?q}');    // true (RFC 6570)
```

Grouped by file: `email` (RFC 5321, and `isValidIdnEmail`, the same grammar over UTF-8 with an IDN-hostname domain, so spaces, control characters and empty labels are refused), `host` (hostnames, IDN hostnames, IPv4/IPv6, MAC, URI/URL/IRI and references, URI templates), `identifiers` (UUID, GUID, C/HTML/CSS identifiers), `iregexp` (I-Regexp / RFC 9485 validation and translation to `RegExp`: `isValidIRegexp`, which also requires the pattern to compile, and `compileIRegexp`), `base64`, `basic` (alpha, numeric, hex, web colors), `misc` (ISBN-10/13 with their check digits — bare, or in groups joined by one hyphen or space, with an optional `ISBN` label; ISO 3166 country codes, ISO 13616 IBAN including its MOD 97-10 check digits), `i18n` (Unicode script tests and IDNA context checks) and `punycode` (the RFC 3492 codec, `punycodeEncode`/`punycodeDecode`, plus the domain-level `domainToASCII`/`domainToUnicode` and `hasAcePrefix`, the case-insensitive `xn--` label test the IDN hostname validator shares).

`host` answers `uri`, `uri-reference`, `iri` and `iri-reference` from one character-code scanner: RFC 3987 is RFC 3986 with the unreserved class widened by `ucschar` and `iprivate` admitted in the query, so both grammars are the same walk with one flag. That is what makes every URI an IRI by construction rather than by coincidence.

`@jarenjs/core/text/entities` holds the HTML standard's named character references (WHATWG HTML §13.5, the whole table), the suite's one copy: `namedEntities()` maps each name without its `&` and `;` (`quot`, `AElig`) to the one or two code points it stands for. Markdown's character references and Mermaid's named entity codes (`#quot;`) both read it. It is a deep import only, outside the `@jarenjs/core/text` barrel, and the table is packed in one string and built into its `Map` on first call, so a bundle pays for it only where it is imported.

## Dates, numbers and math

- `dates` — RFC 3339 date/time/date-time validation and parsing (leap years and month lengths included), the ISO date-time forms with an optional offset (lenient about the offset only: unlike the RFC 3339 validators, they cap the fraction at six digits and take no leap second), and the suite's calendar kernel: proleptic Gregorian arithmetic over integer day numbers (`addToParts`, `startOfParts`, `endOfParts` — month math clamps, so 31 Jan plus a month is 28 Feb, and an operation reading a half the value has not got is refused rather than guessed), ISO 8601 duration decomposition, the locale-free time-axis step ladder (`niceTimeStep`, `axisTicksTime`, and `timeTicksEvery` for a step the caller declares) a chart and a timeline both read, and the two-stage pattern compilers `compileDateFormat` and its strict inverse `compileDateParser`, which turn an LDML pattern into a formatter or a parser once instead of re-scanning it per call — the parser refuses trailing input, an impossible civil date, and the tokens that only format because they are derived from a date rather than fields of one. Dates stay JSON: an RFC 3339 string or epoch milliseconds, never a wrapper object. Locale names live in `@jarenjs/locales`, so a pattern needing `MMMM` takes a names provider. The full module reference is [docs/DATES.md](./docs/DATES.md); the interval algebra built on top of it is [`series`](#intervals-and-series).
- `integer`/`float`/`bigint` — range constants and validators for every fixed-width type from `int8` to `uint64` and `float16` to `float64`, including float increment/decrement in representable steps.
- `math` — asm.js-style typed math (`Int32`, `Float64`) and vector classes (`Vec2i32`, `Vec2f64`, `Vec3f64`) with a fast integer sine approximation; reference in [docs/MATH.md](./docs/MATH.md).

## Geospatial

`@jarenjs/core/geo` is the suite's spatial kernel, and its representation is GeoJSON itself ([RFC 7946](https://datatracker.ietf.org/doc/html/rfc7946)) rather than a geometry class: positions are `[longitude, latitude]` arrays, a `Polygon`'s `coordinates` *is* an array of rings, so every value stays a plain JSON item — patchable, schema-checkable, addressable by pointer and path. RFC 7946 fixes the coordinate system to WGS 84, so there is no SRID table and no reprojection *in*; the one projection that exists goes *out*, for drawing.

```javascript
import {
  orient2d, haversineDistance, ringWinding, bboxOf,
  geohashEncode, wktToGeoJson, geoJsonToWkt, createBboxIndex,
} from '@jarenjs/core/geo';

orient2d(0, 0, 1, 0, 0, 1);                    // > 0 — counter-clockwise, exactly
haversineDistance(4.9041, 52.3676, 2.3522, 48.8566); // 429_862 m (Amsterdam–Paris)
ringWinding([[0,0],[1,0],[1,1],[0,1],[0,0]]);  // 1 — an RFC 7946 exterior ring
bboxOf({ type: 'Polygon', coordinates: [[[4,52],[5,52],[5,53],[4,52]]] }); // [4, 52, 5, 53]
geohashEncode(4.9041, 52.3676, 5);             // 'u173z' — a string identifying a cell; use distances for proximity

wktToGeoJson('POINT (4.9041 52.3676)');        // { type: 'Point', coordinates: [4.9041, 52.3676] }
geoJsonToWkt({ type: 'Point', coordinates: [4.9041, 52.3676] }); // 'POINT (4.9041 52.3676)'

const index = createBboxIndex(regions.map(bboxOf));       // packed-Hilbert, build once
for (const i of index.search(...bboxOf(point))) confirm(regions[i]); // candidates, then the exact test
```

Four design decisions carry the module:

- **Orientation is computed exactly** (Shewchuk's adaptive predicates): a naive floating-point determinant returns the *wrong sign* on near-collinear input, which makes containment contradict itself. Every ring winding and point-in-polygon answer rests on this sign, and the deliberate cost is on the [benchmark page](https://jklarenbeek.github.io/jarenjs/#/benchmarks?suite=geo).
- **Measurement is spherical, drawing is projected, and the two never mix.** A Euclidean norm on raw degrees is 64% wrong over 1 km at Dutch latitudes, so `haversineDistance`/`sphericalRingArea` work on the sphere (`equirectDistance` is the cheap screening form for rejecting candidates first), while `projectMercator`/`fitMercator` and `simplifyLine`/`simplifyRing` exist for renderers — never measure on a projected coordinate.
- **Validity is a separate concern from traversal, and a box is refused rather than made too small.** `eachPosition`, `bboxOf`, `centroidOf` and friends measure without judging (a ring is read as closed whether or not it is); a box over any non-finite coordinate is `null`, never a plausible box that misses its input; and boxes never cross the antimeridian — cut the geometry at ±180° as RFC 7946 §3.1.9 asks, and every containment test and index probe is right. `isValidGeoJson` (structure plus the ring closure a JSON Schema provably cannot express), `isValidWkt` and `isValidGeohash` are the one-call judgments that back the `geoFormats` group in [`@jarenjs/formats`](../formats), next to the full GeoJSON meta-schema artifacts in [`@jarenjs/json`](../json).
- **WKT is one grammar walk with two entry points.** `isValidWkt` and `wktToGeoJson` run the *same* scan, parameterized by a sink that is absent for the predicate and present for the parser — so the `wkt` format tester (which runs per value in the validator and per keystroke in the form layer) allocates nothing, and the two cannot drift apart. A committed corpus asserts `isValidWkt(s) === (wktToGeoJson(s) !== null)` for all 181 entries, malformed half included. `geoJsonToWkt` writes the string back, and `wktToGeoJson(geoJsonToWkt(g))` returns `g`; the text direction is *not* claimed, because whitespace, the `M` measure and number spelling are normalized. Against [`wellknown`](https://www.npmjs.com/package/wellknown) the parse is <!--fact:geo.wktParsePoint-->3.2×<!--/fact--> faster on a `POINT` and the yes-or-no answer <!--fact:geo.wktValidatePoint-->5.3×<!--/fact--> — and wellknown *validates less* while being slower, which is the honest framing; the table and every language difference are in [ARCHITECTURE](./ARCHITECTURE.md). The kernel's own losses are published there too, derived from the same run: <!--fact:geo.losses-->four rows lose to a rival: point in polygon (12-vertex) at 0.8× (turf), point in polygon (2000-vertex) at 0.5× (turf), index build (100k boxes) at 0.8× (flatbush), index probe (100k boxes) at 0.9× (flatbush)<!--/fact-->.

Overlay operations (union, intersection, difference, buffer) are not planned: that is where floating-point robustness problems concentrate, and a partly correct clipper is worse than none.

The spatial query operators (`$distance`, `$within`, `$geohash`, spatial joins over the box index) live in the query engine in [`@jarenjs/json`](../json); the streaming map chart that draws a FeatureCollection with bounded memory lives in [`@jarenjs/charts`](../../components/charts). The full module reference is [docs/GEO.md](./docs/GEO.md).

## Vectors

`@jarenjs/core/vector` is the suite's one home for n-dimensional vector arithmetic — the kernels an embedding is compared, normalized and stored with. As with GeoJSON positions, there is no vector type: a vector is a plain array of finite numbers, `number[]` straight out of JSON or a `Float32Array` straight out of a packed column, so it survives a ledger record, a document store and a wire reply unchanged.

```javascript
import { cosineSimilarity, l2Normalize, packVector, unpackVector, isVector } from '@jarenjs/core/vector';

cosineSimilarity([1, 0], [1, 1]);              // 0.7071… — higher is better, in [-1, 1]
cosineSimilarity([1, 0], [1, 0, 0]);           // 0 — a malformed pair scores 0, never throws
const bytes = packVector(l2Normalize([3, 4])); // Uint8Array of 8 bytes: little-endian binary32
unpackVector(bytes, 2);                        // Float32Array [0.6, 0.8]
isVector([0.1, NaN]);                          // false — the shape guard every consumer shares
```

Three rules, kept by every function so that no caller has to check them again:

- **Higher is better, in every metric.** Cosine answers in [-1, 1], the dot product is unbounded, Euclidean similarity is `1 / (1 + distance)` in (0, 1] — so one descending sort ranks any of them, and nobody remembers which way a metric sorts.
- **A malformed comparison scores 0 and never throws.** Mismatched lengths, an empty vector, a null or a non-finite component answer 0: one bad vector among ten thousand loses the comparison, it does not kill the sweep, and it never poisons a ranking with `NaN`.
- **Refuse, never fix.** `packVector` and `l2Normalize` answer `null` for anything `isVector` refuses, the way a bounding box refuses a position it cannot bound; nothing truncates, pads or zero-fills a vector into the shape it was supposed to have.

The packed form is `4·d` bytes of little-endian binary32 — the value a database column stores; components round to `Math.fround` and come back exactly. Unpacking aligned bytes on a little-endian host is a *view*, not a copy, which is what a sweep over ten thousand fetched rows is paid for by; misaligned bytes (a pooled `Buffer`, an odd offset into a record) and big-endian hosts take the copy path to the same values. Embedding services belong to the host; this package owns finite-vector validation, packing and similarity kernels.

## Intervals and series

`@jarenjs/core/series` is the suite's temporal kernel: one meaning for an interval, one meaning for a sorted series of timestamped readings, the set algebra over them, and the five operations every consumer of a timeline otherwise rebuilds by hand — bucket, fill, roll, join as-of, downsample. As with dates, there is no type — an instant is epoch milliseconds or an RFC 3339 string, a sample is `{ at, value }`, an interval is `{ start, end }` — so every value stays a plain JSON item, and nothing here reads a clock.

```javascript
import { createIntervalIndex, mergeIntervals, gapsWithin, findSlots } from '@jarenjs/core/series';

const shifts = [
  { from: '2026-03-02T09:00:00Z', to: '2026-03-02T13:00:00Z', who: 'ada' },
  { from: '2026-03-02T13:00:00Z', to: '2026-03-02T17:00:00Z', who: 'grace' },
];
const index = createIntervalIndex(shifts, { start: 'from', end: 'to' });
index.at('2026-03-02T13:00:00Z');        // [grace] — half-open, so the handover belongs to one shift

const cover = shifts.map((s) => ({ start: s.from, end: s.to }));
mergeIntervals(cover);                    // one span, 09:00–17:00 — touching IS continuous cover
findSlots(cover, { duration: 'PT30M' });  // sixteen half-hour slots, one straddling the handover
```

```javascript
import { resampleSeries, rollingSeries, asOfJoin, downsampleSeries } from '@jarenjs/core/series';

resampleSeries(readings, { every: 'PT1H', aggregate: 'mean', fill: 'linear' });
resampleSeries(readings, { every: 'P1M', zone: 'Europe/Amsterdam', zoneProvider });
rollingSeries(readings, { width: 'PT5M', aggregate: 'max', minPeriods: 3 });
asOfJoin(trades, quotes, { direction: 'nearest', tolerance: 'PT1S', key: 'symbol' });
downsampleSeries(readings, { target: 2000 });   // → { points, sourceCount, renderedCount, method }
```

Seven decisions carry the module:

- **Half-open, everywhere.** `[start, end)` holds its start and not its end, so a day ends exactly where the next begins, a boundary instant belongs to exactly one of two touching intervals, and nothing is counted twice. Touching intervals therefore do *not* overlap — back-to-back bookings are not a double booking — while `mergeIntervals` joins them by default, because availability asks whether there is continuous cover. `{ adjacent: false }` is the other answer, spelled out rather than guessed.
- **A row is never dropped, and a duplicate is never merged away.** A member that cannot become a finite instant is a refusal naming the row, not a silently shorter result; an empty (`[t, t)`), reversed or non-finite interval is refused at the point it was written. The sort is stable, so two readings in the same millisecond keep their input order and both count.
- **Nothing reads a clock.** `gapsWithin` and `coverageOf` derive their window from the input's own hull when given none, because the only other default would be "now" — and an operation that read the clock could not be cached, reproduced or run in a test twice.
- **The index cuts on both ends, and cannot lose a long span.** Sorting by start alone is the bug: a conference week that began before an hourly meeting sits far to the left of that meeting's neighbourhood and still overlaps it. `createIntervalIndex` carries a prefix maximum end beside the starts — non-decreasing, so binary-searchable — and a query becomes two binary cuts and a walk between them, O(log n + k), returning the caller's own rows. It is static: bounds are copied at build time, so a query reads no source object and a row mutated afterwards changes nothing.

- **Bucketing is arithmetic; filling is a policy.** An average over an empty hour is not zero, and it is not yesterday's average, and it is not nothing — it is whichever of `omit | null | zero | locf | linear` the caller asked for, and the aggregate had no opinion. `count` reports source rows (duplicates and measured gaps included) beside every value, so `null` and "nobody reported" are distinguishable. Neither `locf` nor `linear` invents a value at the leading edge.
- **A rolling window is a duration, not a row count.** Sixty rows of a sensor reporting every second is a minute; sixty rows of a sensor that dropped half its readings is two minutes. The window is `(at − width, at]`, so two readings in the same millisecond share it and therefore share an answer. `count` is the row count, `sum`/`mean` keep a total that is only ever added to, `min`/`max` use a monotone deque, `first`/`last` are forward-only pointers — the complexity is structural, and the tests count the reads rather than the milliseconds.
- **Time zones are injected, never bundled.** UTC and fixed offsets work with no setup; a named zone takes the caller's own `zoneProvider` (`provider` is its older alias, and a `runtime` record's `zoneProvider` serves too), because a bundled tzdb is megabytes that go stale on a government's timetable. A local time that never happened, or happened twice, is a refusal unless `disambiguation` says `earlier` or `later`. A sampler never bridges a gap, never moves an end, and refuses a target too small to hold both rather than drawing a prettier line.
- **A specification is closed.** Every kernel that takes one publishes the members it admits, and anything else is a refusal naming the near miss — because `minPeriod` for `minPeriods` quietly ignored is a window with no minimum and a plausible number to show for it, and `timezone` for `zone` is precisely the silent fall back to UTC the injected clock exists to prevent. The query language reads the same lists, minus `zoneProvider`, `provider` and `runtime`, which are functions and a record of them and therefore not something a document can carry.

The kernel is measured against one-pass loops written for one question and against the query vocabulary a consumer had instead, and both ratios are published: it costs about twice a hand-written loop and answers about a hundred times faster than the generic route. Named time zones' data is deliberately outside it; calendar resolution lives in `calendar`, choosing among its answers belongs to the assignment engine (`assign`, below), and this kernel stays recurrence-free. The full module reference is [docs/SERIES.md](./docs/SERIES.md).

## Calendar resolution

`@jarenjs/core/calendar` classifies a local time in a named zone as existing, in a gap (it never happened) or in a fold (it happened twice), with every instant it names. It then resolves it under a policy the caller must name (`rfc5545`, `later` or `reject`; there is no default). Every resolution records which zone data decided it. It also offers `isZone`/`assertZone` and `todayIn` over the injected runtime clock. Calendar times are five kinds of plain frozen JSON (date, floating, utc, zoned, and a date range stored half-open), each with a refusal code per fault and a schema twin at `@jarenjs/core/schemas/calendar/temporal.schema.json`. `bindFloating` binds a zone-less value to a zone the caller names and records its source; with no zone it answers `unresolved`, never the host's zone or UTC. `splitByCivilDay` cuts an interval at a zone's day boundaries, so spring-forward and fall-back days are 23 and 25 hours long. `compileRecurrence` reads and checks an RFC 5545 rule of any frequency (each fault with its own code and a path such as `rrule.BYMONTHDAY[2]`) and refuses by name a frequency it does not enumerate; `expandRecurrence` enumerates DAILY, WEEKLY, MONTHLY and YEARLY rules inside a half-open horizon under explicit limits, and answers `complete` or `incomplete` with the limit that stopped it and exact counts. `defineSeries`/`expandSeries` add RDATEs, EXDATEs and moved or cancelled overrides keyed by a stable `recurrenceId`, and report orphans; `weeklyPattern` turns weekly hours into floating series. `evaluateAvailability` evaluates prioritized layers (RFC 7953 priorities, ties to busy; a bounded available layer claims its whole period) into available, busy and unknown spans, where time no layer claims, a floating layer without a zone and the tail of a stopped expansion are all unknown and never free; `availabilityOf` asks whether a whole interval is available and says why not, `freeBusy` projects to free/busy periods with no layer identity in them, and `findAvailableSlots` searches available time only. Zone data comes from an injected provider (`@jarenjs/locales/intl-zones` over host ICU), never from this package, and refusals are `CalendarError` with `JY` codes. The full module reference is [docs/CALENDAR.md](./docs/CALENDAR.md).

## Assignment scoring

`@jarenjs/core/assign` scores assignment problems such as staff rosters, delivery slots and room bookings. It carries the mechanism and none of the vocabulary: every constraint is a rule the host writes, and the engine ships none.

- `admitProblem` admits a problem as frozen canonical JSON, or refuses it with an `AssignError` and a JSON Pointer. A problem holds resources, tasks with half-open integer intervals and demand slots, named fact tables, assignments with optional locks and a baseline, each revisioned.
- `registerRules` checks the host's rules (`{ id, version, level, scope, evaluate }`; level `hard`, `service` or `soft`; scope `resource`, `resource-day`, `task` or `global`) and fingerprints their declarations.
- `scoreAssignment` evaluates every rule over a frozen, indexed view. It answers a lexicographic score that is the exact integer sum of the explained matches, with decimal strings past `Number.MAX_SAFE_INTEGER` and nothing rounded.
- The verdict is never `feasible` while a hard rule is undecided: a missing fact makes the rule unknown, not satisfied. Past `ASSIGN_LIMITS` the result is typed incomplete and claims no total.
- `compareScores` orders scores exactly, and `explain` groups a result by rule, level, resource or task.
- A rule of scope `resource-day` judges one resource on one civil day of a task's own `zone`, through `civilDays({ zoneProvider, policy })` from `@jarenjs/core/assign/days`: days across a change of the clock are 23 or 25 hours long, and a task without a zone is an unknown `no-zone`, never a guessed zone.
- `createEvaluator` scores once and keeps each rule's answer per unit. `apply(edit)` (assign, unassign, move, swap, or a revise of the problem, rules or days) and `whatIf(edit)`, which changes nothing, evaluate again only the units whose task or resource the edit touches. Each answer is the bytes a fresh `scoreAssignment` of that state answers, refusals included. A rule that reads outside its own row falls back to full evaluation, and the evaluator counts it.
- `solve` proposes assignments for a problem's open places and never writes them. `exhaustive` scores every candidate of a space within `SOLVE_LIMITS` (past it, a typed refusal), and `construct` fills the places greedily, ordered by an optional integer `rank` hook and a seeded tie-break. `local` improves or repairs the problem's own list with strictly better edits (assign, unassign, move, swap) and seeded restarts: it never touches a `hard` lock, changes a `soft` one only as churn against the problem's baseline, and minimizes churn after the hard and service levels, reporting it per resource and per task beside the score, never in it. `auto` runs `exhaustive` within its limit, else `construct` then `local`, and names what ran. Budgets count nodes, moves, restarts and rule evaluations, never time, and an `AbortSignal` stops the search. The proposal's score is a fresh `scoreAssignment` of it. The status is `optimal` or `infeasible` only from a complete exhaustive proof, `feasible` only for a validated feasible proposal, `limit` when a budget or the signal stopped the search, and otherwise `unknown`.

Answers carry their provenance and are the same bytes in every host time zone, for every key order, and for every order of resources, tasks, demands and assignments. A seeded quality corpus of ten domains holds every strategy's answers to an independent validator, and `benchmark/assign.js` publishes each class's score, status, bound, churn, work counts, heap and latency, and the evaluator's cost per edit against full scoring, all together; no library rival exists, so none is claimed. The full module reference, with those measurements, is [docs/ASSIGN.md](./docs/ASSIGN.md).

## Messages

`@jarenjs/core/message` is the template/catalog compiler behind the validator's uniform error messages and the form layer's labels — msgid plus parameters in, rendered text out, so every message is translatable by swapping a catalog ([`@jarenjs/locales`](../locales) ships seventeen language packs over it):

```javascript
import { compileMessageTemplate, compileMessageCatalog } from '@jarenjs/core/message';

const t = compileMessageTemplate('must be {comparison} {limit}');
// t.parameters is the frozen unique list ['comparison', 'limit'] from this parser.
t({ comparison: '>=', limit: 18 });   // 'must be >= 18'
```

`formChromeLabels(catalog)` answers the three form-chrome words a form renderer
shows (`form/addItem`, `form/removeItem`, `form/jsonPlaceholder`) from a compiled
catalog, falling back per id to `formChromeMessagesEn`; it lives here so
`@jarenjs/forms` and `@jarenjs/app`, which do not depend on each other, read one
English.

A parameter renders as `String(value)`, an object or array as its JSON, and
`formatMessageValue` quotes a value a message names (a string keeps its
quotes, so `""` stays visible). A BigInt, which JSON cannot spell, renders as
its digits at any depth (`10n` as `10`, `[10n]` as `["10"]`), and so does a
`BigInt` object (`Object(10n)` as `10`). A value JSON cannot write — a
circular reference, a value nested past the host's stack, a value whose own
`toJSON` or getter throws — renders as its tag (`[object Object]`,
`[object Array]`). *Upgrade: a BigInt inside an object or array parameter, and
any BigInt passed to `formatMessageValue`, used to throw `TypeError`; a
`BigInt` object and a circular reference threw `TypeError`, and a value nested
some thousands of levels deep a `RangeError`, so a validator collecting errors
threw where it answers `false` otherwise.*

## Units, currency and finance

- `convert` — pure, deterministic quantity conversion over a registry of affine dimensional units (`convert(1, 'nmi', 'km')` → `1.852`; dimensions include length, area, volume, mass, temperature, time, speed, pressure, energy, angle and more, with `unitsOf`/`dimensionOf` for discovery). Currency is rate-table based: rates come in as data, never from a network call inside this package. Reference in [docs/CONVERT.md](./docs/CONVERT.md).
- `finance` — zero-dependency finance and trading formulas grouped by file: `tvm` (`pmt(0.05/12, 360, 250000)` → `-1342.05`, plus `fv`/`pv`/`nper`/`rate`), `cashflow` (NPV/IRR), `amortization`, `interest`, `depreciation`, `bond`, `returns` (returns and risk measures) and `indicators` (SMA/EMA/WMA, MACD, RSI, Bollinger bands — windowed values pad with `null` until the window fills, so outputs align with inputs). Reference in [docs/FINANCE.md](./docs/FINANCE.md).

## JSON addressing standards

The JSON addressing and query standards — JSON validation helpers, JSON Pointer (RFC 6901), the compiling JSONPath engine (RFC 9535), and the Jaren JSON Query language with its XQuery front-end — live in [`@jarenjs/json`](../json). This package supplies their foundations: the char-code scanner (`@jarenjs/core/scan`), `equalsJson` deep equality, code-point ordering, and the I-Regexp (RFC 9485) toolbox.

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.core-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/core/search` | JavaScript | declared |
| `@jarenjs/core` | JavaScript | declared |
| `@jarenjs/core/array` | JavaScript | declared |
| `@jarenjs/core/async` | JavaScript | declared |
| `@jarenjs/core/bigint` | JavaScript | declared |
| `@jarenjs/core/cache` | JavaScript | declared |
| `@jarenjs/core/checksum` | JavaScript | declared |
| `@jarenjs/core/chunk` | JavaScript | declared |
| `@jarenjs/core/color` | JavaScript | declared |
| `@jarenjs/core/dates` | JavaScript | declared |
| `@jarenjs/core/errors` | JavaScript | declared |
| `@jarenjs/core/dates/civil` | JavaScript | declared |
| `@jarenjs/core/dates/duration` | JavaScript | declared |
| `@jarenjs/core/dates/format` | JavaScript | declared |
| `@jarenjs/core/dates/index` | JavaScript | declared |
| `@jarenjs/core/dates/parse` | JavaScript | declared |
| `@jarenjs/core/dates/rfc3339` | JavaScript | declared |
| `@jarenjs/core/dates/ticks` | JavaScript | declared |
| `@jarenjs/core/float` | JavaScript | declared |
| `@jarenjs/core/geo` | JavaScript | declared |
| `@jarenjs/core/geo/angle` | JavaScript | declared |
| `@jarenjs/core/geo/bbox` | JavaScript | declared |
| `@jarenjs/core/geo/distance` | JavaScript | declared |
| `@jarenjs/core/geo/geohash` | JavaScript | declared |
| `@jarenjs/core/geo/geojson` | JavaScript | declared |
| `@jarenjs/core/geo/index` | JavaScript | declared |
| `@jarenjs/core/geo/index-tree` | JavaScript | declared |
| `@jarenjs/core/geo/mercator` | JavaScript | declared |
| `@jarenjs/core/geo/predicates` | JavaScript | declared |
| `@jarenjs/core/geo/ring` | JavaScript | declared |
| `@jarenjs/core/geo/simplify` | JavaScript | declared |
| `@jarenjs/core/geo/valid` | JavaScript | declared |
| `@jarenjs/core/geo/wkt` | JavaScript | declared |
| `@jarenjs/core/vector` | JavaScript | declared |
| `@jarenjs/core/function` | JavaScript | declared |
| `@jarenjs/core/integer` | JavaScript | declared |
| `@jarenjs/core/message` | JavaScript | declared |
| `@jarenjs/core/model` | JavaScript | declared |
| `@jarenjs/core/number` | JavaScript | declared |
| `@jarenjs/core/object` | JavaScript | declared |
| `@jarenjs/core/random` | JavaScript | declared |
| `@jarenjs/core/runtime` | JavaScript | declared |
| `@jarenjs/core/scan` | JavaScript | declared |
| `@jarenjs/core/schema` | JavaScript | declared |
| `@jarenjs/core/series` | JavaScript | declared |
| `@jarenjs/core/series/asof` | JavaScript | declared |
| `@jarenjs/core/series/bucket` | JavaScript | declared |
| `@jarenjs/core/series/downsample` | JavaScript | declared |
| `@jarenjs/core/series/index` | JavaScript | declared |
| `@jarenjs/core/series/interval` | JavaScript | declared |
| `@jarenjs/core/series/interval-index` | JavaScript | declared |
| `@jarenjs/core/series/normalize` | JavaScript | declared |
| `@jarenjs/core/series/rolling` | JavaScript | declared |
| `@jarenjs/core/series/selector` | JavaScript | declared |
| `@jarenjs/core/series/zone` | JavaScript | declared |
| `@jarenjs/core/calendar` | JavaScript | declared |
| `@jarenjs/core/assign` | JavaScript | declared |
| `@jarenjs/core/assign/days` | JavaScript | declared |
| `@jarenjs/core/schemas/assign/problem.schema.json` | schema | — |
| `@jarenjs/core/schemas/calendar/rrule.schema.json` | schema | — |
| `@jarenjs/core/schemas/calendar/temporal.schema.json` | schema | — |
| `@jarenjs/core/schemas/recorder/signals-1.schema.json` | schema | — |
| `@jarenjs/core/schemas/recorder/steps-1.schema.json` | schema | — |
| `@jarenjs/core/stats` | JavaScript | declared |
| `@jarenjs/core/string` | JavaScript | declared |
| `@jarenjs/core/text` | JavaScript | declared |
| `@jarenjs/core/text/base64` | JavaScript | declared |
| `@jarenjs/core/text/basic` | JavaScript | declared |
| `@jarenjs/core/text/edits` | JavaScript | declared |
| `@jarenjs/core/text/email` | JavaScript | declared |
| `@jarenjs/core/text/entities` | JavaScript | declared |
| `@jarenjs/core/text/host` | JavaScript | declared |
| `@jarenjs/core/text/i18n` | JavaScript | declared |
| `@jarenjs/core/text/identifiers` | JavaScript | declared |
| `@jarenjs/core/text/index` | JavaScript | declared |
| `@jarenjs/core/text/iregexp` | JavaScript | declared |
| `@jarenjs/core/text/misc` | JavaScript | declared |
| `@jarenjs/core/text/punycode` | JavaScript | declared |
| `@jarenjs/core/text/sse` | JavaScript | declared |
| `@jarenjs/core/math` | JavaScript | declared |
| `@jarenjs/core/math/decimal` | JavaScript | declared |
| `@jarenjs/core/math/divisor` | JavaScript | declared |
| `@jarenjs/core/math/float64` | JavaScript | declared |
| `@jarenjs/core/math/format` | JavaScript | declared |
| `@jarenjs/core/math/index` | JavaScript | declared |
| `@jarenjs/core/math/int32` | JavaScript | declared |
| `@jarenjs/core/math/mat4` | JavaScript | declared |
| `@jarenjs/core/math/project` | JavaScript | declared |
| `@jarenjs/core/math/solve` | JavaScript | declared |
| `@jarenjs/core/math/vec2f64` | JavaScript | declared |
| `@jarenjs/core/math/vec2i32` | JavaScript | declared |
| `@jarenjs/core/math/vec3f64` | JavaScript | declared |
| `@jarenjs/core/math/word` | JavaScript | declared |
| `@jarenjs/core/finance` | JavaScript | declared |
| `@jarenjs/core/finance/amortization` | JavaScript | declared |
| `@jarenjs/core/finance/bond` | JavaScript | declared |
| `@jarenjs/core/finance/cashflow` | JavaScript | declared |
| `@jarenjs/core/finance/depreciation` | JavaScript | declared |
| `@jarenjs/core/finance/index` | JavaScript | declared |
| `@jarenjs/core/finance/indicators` | JavaScript | declared |
| `@jarenjs/core/finance/interest` | JavaScript | declared |
| `@jarenjs/core/finance/returns` | JavaScript | declared |
| `@jarenjs/core/finance/tvm` | JavaScript | declared |
| `@jarenjs/core/convert` | JavaScript | declared |
| `@jarenjs/core/convert/aliases` | JavaScript | declared |
| `@jarenjs/core/convert/convert` | JavaScript | declared |
| `@jarenjs/core/convert/currency` | JavaScript | declared |
| `@jarenjs/core/convert/index` | JavaScript | declared |
| `@jarenjs/core/convert/registry` | JavaScript | declared |
| `@jarenjs/core/package.json` | metadata | — |
| `@jarenjs/core/virtual` | JavaScript | declared |
| `@jarenjs/core/range` | JavaScript | declared |
| `@jarenjs/core/route` | JavaScript | declared |
| `@jarenjs/core/recorder` | JavaScript | declared |
| `@jarenjs/core/retry` | JavaScript | declared |
| `@jarenjs/core/schedule` | JavaScript | declared |
| `@jarenjs/core/check` | JavaScript | declared |
| `@jarenjs/core/guarded` | JavaScript | declared |
| `@jarenjs/core/process-node` | JavaScript | declared |
<!--/fact-->

## Development

Unit tests live in `test/core/` at the repository root (`npm run test:core`). This package's internals are described in its own [ARCHITECTURE](./ARCHITECTURE.md) document, with per-module references under [docs/](./docs/) (`MATH`, `CONVERT`, `FINANCE`, `DATES`, `GEO`, `SERIES`, `CALENDAR`); see the repository [README](../../README.md) and [ARCHITECTURE](../../docs/ARCHITECTURE.md) for the monorepo picture, and the [ROADMAP](../../docs/ROADMAP.md) for planned work.

See [virtual geometry](docs/VIRTUAL.md) for opt-in constant-work fixed ranges and bounded sparse measured axes.

See [lexical search](docs/SEARCH.md) for the opt-in resident ranker and bounded source-derived snapshots. `@jarenjs/core/range` owns the structural resident array provider shared by app and linq.

[Bounded scheduling and retry](docs/SCHEDULING.md) describes `core/schedule` and
`core/retry`: fair per-scope admission, drained shutdown, shared attempt budgets
and explicit strict/AI/contract compatibility policies.

[Recording steps and daily counts](docs/RECORDER.md) describes `core/recorder`:
names from a fixed list, kept and sent only after permission, as the latest
steps in order and as counts per day, with no place for free text.

## Checks and guarded editing

`@jarenjs/core/check` exports `checkOutcome`, `composeChecks`, `checkCompile`
and `CHECK_CODES`. Only `true` or `{ valid: true }` passes. An invalid outcome
always names at least one error, since its errors are what a repair loop sends
back to the model that wrote the value: an answer that carries errors keeps
them (the same array when every item is an object; a repair loop reads each
error's members, so a non-empty text item is answered as `{ code: 'JG2001',
docPath: '', message: <the text> }` in its place, and `null`, `''` or a number
is left out), and one that carries none — `false`, `{ valid: false }`,
an empty `errors`, an `errors` that is text or a number, a list with neither an
object nor text in it, any other value — answers the single error `{ code: 'JG2001', docPath: '', message: 'the value was
rejected by a check that named no error' }`. `errors` is always an array: one
error object an answer holds outside an array is answered as the array of it,
and a valid answer with no array answers `[]`.
A check that answers a promise is refused: `checkOutcome` throws a `CodedError`
named `CheckOutcomeError` with code `JG0001`, because an unsettled answer is
neither valid nor invalid; await the check and pass its settled answer.
Composition stops at the first failure and preserves its errors.
*Upgrade: such an answer used to be `{ valid: false, errors: [] }` — a promise
included, whatever it settled to — so a repair prompt listed no error to fix;
an `errors` that is not an array used to pass through as it was (`'bad'`), so
reading it as a list threw; a list's items that are no object were kept, so
`{ valid: false, errors: [null] }` answered `[null]`, where it now answers the
`JG2001` error, and `errors: ['denied']` answered `['denied']`, where it now
answers `[{ code: 'JG2001', docPath: '', message: 'denied' }]`, in
`checkOutcome`, `composeChecks` and a guarded refiner's outcomes alike.*

| code | condition |
| --- | --- |
| `JG0001` | a check or a compile answered a promise, which `checkOutcome` and `checkCompile` cannot read |
| `JG0002` | a guarded hook answered a promise, which the synchronous `prepare` cannot await |
| `JG2001` | a check answered invalid without naming an error |
| `JG2002` | a guarded hook, snapshot, commit or restore threw a value whose code is not text |

For a TypeScript consumer both answer `CheckOutcome<E>`, discriminated by
`valid`. `E` is the error type the check's own answer carries: `ValidationError`
for a collect-mode `JarenValidator`, `never` for a bare boolean, and `unknown`
for an answer whose type does not say. An invalid outcome's errors also admit
`UnnamedCheckError`, the `JG2001` error above, and an answer typed as a promise
types the outcome as `never`. `CheckError` names the members a repair loop reads
(`code`, `docPath`, `instancePath`, `message`, `params`), each optional.
*Upgrade: the errors used to be typed `any[]`; code that reads a member only
some errors carry (`instancePath`) now narrows first (`'instancePath' in error`).*

`checkCompile(compile, { fallbackCode })` makes that check of a compile that
refuses by throwing — any `compile*` of the suite, whose `CodedError` carries
`code`, `docPath` and `reason`, or a host's own:

```js
import { checkCompile, composeChecks } from '@jarenjs/core/check';
import { compileJsonQuery } from '@jarenjs/json/query';

const isObject = (doc) => typeof doc === 'object' && doc !== null;
const check = composeChecks(isObject, checkCompile(compileJsonQuery, { fallbackCode: 'HOST0001' }));
check({ a: { $bogus: 1 } });
// { valid: false, errors: [{ code: 'JQ0002', docPath: '/a', message: "unknown operator '$bogus'" }] }
check({ a: '$.x' });
// { valid: true, errors: [] }
check(5);
// { valid: false, errors: [{ code: 'JG2001', docPath: '', message: 'the value was rejected by a check that named no error' }] }
```

A compile that returns answers `{ valid: true, errors: [] }`; its return value
is not read, so it must refuse synchronously. One that returns a promise or
another thenable has not decided, so the check throws the `CheckOutcomeError`
`JG0001` instead of answering, and settles the promise so its rejection is not
raised unhandled; await such a compile and check its settled answer.
*Upgrade: such a check used to answer `{ valid: true, errors: [] }` for every
value, the ones the compile rejected included, and the rejection escaped as an
unhandled one.* A throw answers one error: the
thrown value's own `code` when that is non-empty text, else `fallbackCode`, so
no error reaches a repair loop without a code; its own `docPath` when that is
text, else `''`; and its `reason` (a coded error's bare text, without the code
and location the composed `message` repeats), else its `message`, else the
value as text. `fallbackCode` is required and chosen by the host; a missing or
empty one, or a `compile` that is not a function, throws a `TypeError` when the
check is made. In TypeScript the check answers `CheckOutcome<CompileCheckError>`.

`@jarenjs/core/guarded` exports `createGuardedRefiner`: it
copies JSON before validating/applying/planning, serializes its own commits,
and pairs optional snapshot/restore hooks. A failed commit attempts restoration
once and retains both original and restoration failures. External writers must
share the host's serialization policy.

`prepareAsync` and `commit` await candidate validation and commit planning;
synchronous `prepare` throws a `CodedError` named `GuardedRefinerError` with
code `JG0002` when a hook answers a promise, naming the hook: a host's missing
`await` is not a refusal of the proposal, so it never reaches the outcome a
repair loop sends back to a model. *Upgrade: `prepare` used to answer such a
hook `{ valid: false, errors: [{ code: 'GUARDED', docPath: '', message:
'asynchronous hook requires prepareAsync or commit', stage }] }`, and an
asynchronous `apply` handed that error to `applyFailure`; call `prepareAsync`,
or catch the throw where a host may pass an asynchronous hook.*

The hooks type each other: `read` fixes the document, `validateProposal`'s
parameter the proposal `prepare` and `commit` accept, `apply` the next document,
`planCommit` the plan `commit` receives (its `plan` member when that is set) and
`commit` the value. A preparation answers `{ valid: true, errors: [], next, plan }`
or `{ valid: false, errors }`. A plan that answers `{ valid: false }` is a refusal
and is read as `checkOutcome` reads a check: its errors, or the one `JG2001`
error when it names none, as the shape and candidate checks are; any other plan
is committed as it is. *Upgrade: a refused plan used to pass its `errors` on as
they were, so `{ valid: false }` prepared with no `errors` and committed
`{ ok: false, stage: 'validation' }` with none.* A commit answers `{ ok: true, value, snapshot }` or
`{ ok: false, stage, errors }` with `stage` one of `'validation'`, `'snapshot'`
and `'commit'`: only the last two carry the thrown `cause`, and only `'commit'`
the snapshot token and, when the `restore` hook threw, `restoreError` — the thrown value, kept even when it is `undefined`. A throw from a hook,
`snapshot`, `commit` or `restore` is reported as a `GuardedFailure`
`{ code, docPath, message, stage }`, read as `checkCompile` reads a throw:
`code` is the thrown value's own when it is non-empty text and the registered
`JG2002` otherwise, `docPath` its own when it is text and `''` otherwise, and
`message` its bare `reason`, else its `message`, else the value as text; an
`applyFailure` hook still reports a throw from `apply` its own way. *Upgrade: a
throw that carried no code was reported under `GUARDED`, which no table holds; a
code or `docPath` that was not text (`42`, `7`) was passed on as it was; and a
coded error's `message` was its composed text
(`"JQ0002: unknown operator '$bogus' at /a"`) where it is now the bare reason
(`"unknown operator '$bogus'"`) — read `code` and `docPath` for the rest.* *Upgrade: the refiner used
to be typed `any` throughout; a result read without narrowing `ok` or `stage`,
or a hand-built preparation passed to `commitPrepared`, now needs the narrowing.* See [host primitives](docs/HOST-PRIMITIVES.md)
for paired bootstrap/permutation inference, pure anchored file proposals with
atomic groups, and the explicit Node-only named process executor. Financial chart
formulas and their conventions are documented in [FINANCE](docs/FINANCE.md).

## Text edits for model-authored patches

`@jarenjs/core/text/edits` compiles anchored edits against frozen files and
applies them to copies (see [host primitives](docs/HOST-PRIMITIVES.md) for the
whole contract). A model anchors where it reads, mid-line, and two proposals
often rewrite one section; three opt-in options admit such a patch without
guessing: `anchor: 'widen'` widens a unique anchor to the lines it touches,
`sectionEnd: markdownSectionEnd` extends a heading section without a `to` to the
next heading of its level or higher (fenced code is not read as headings), and
`overlap: 'first-wins'` keeps the first of two overlapping hunks in canonical
order and withholds the later one naming the kept edit as `conflict`:

```js
import { hashContent } from '@jarenjs/core/string';
import { compileTextEdits, applyTextEdits, markdownSectionEnd } from '@jarenjs/core/text/edits';

const text = '# Guide\n\n## Format\n\n- A count is a bare integer.\n\n## Sources\n\n- inputs/ only.\n';
const files = [{ path: 'guide.md', text, hash: hashContent(text) }];
const options = { anchor: 'widen', sectionEnd: markdownSectionEnd, overlap: 'first-wins' };
const base = { path: 'guide.md', baseHash: files[0].hash };
// Two proposals rewrite the Format section; a third appends a rule after a phrase.
const patch = [
  { ...base, op: 'replace_section', anchor: 'Format', replacement: '## Format\n\n- Report pounds to one decimal.\n\n' },
  { ...base, op: 'insert_after', anchor: 'inputs/', replacement: '- Never read outside inputs/.\n' },
  { ...base, op: 'replace_section', anchor: '## Format',
    replacement: '## Format\n\n- A count is a bare integer.\n- A decimal uses a period.\n\n' },
];
const proposal = compileTextEdits(files, patch, options);
proposal.withheld; // [{ edit: 0, reason: 'overlap', conflict: 2 }]
const preview = applyTextEdits(files, proposal.hunks, options);
preview.files[0].text;
// '# Guide\n\n## Format\n\n- A count is a bare integer.\n- A decimal uses a period.\n\n'
// + '## Sources\n\n- inputs/ only.\n- Never read outside inputs/.\n'
```

Without the options `Format` and `inputs/` are withheld as
`anchor-not-line-boundary`, and edit 2 replaces only the heading line, leaving
the section's old bullet below the new ones. Edit 2 survives because canonical order
compares the replacements once the lines tie, so the outcome does not depend on
the order the proposals arrive in. `proposal.valid` is false because an edit was
withheld; the hunks that remain are complete groups and apply. Pass the same
options to both calls.
A replacement without a final newline that would run into the next line
is ended with the file's line ending rather than joined to it. A throw
from either call is a `CodedError` named `TextEditError` with a `JE` code from
`TEXT_EDIT_CODES` and a `docPath` naming the option, file, edit or hunk at fault.
*Upgrade: these throws were plain `RangeError`/`TypeError` instances without a
code.*
