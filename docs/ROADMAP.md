# 📅 Jaren Roadmap

```
My manager tried to open that door before,
but it apparently was scheduled for the next release.
```

This is the single roadmap for the whole monorepo: the remaining release
milestones and the open work per package.

**It lists only what is still open.** When an item ships, its knowledge moves
into the document a reader would actually reach for — the package `README`, its
`ARCHITECTURE.md`, the format spec under `docs/` — and the entry leaves this
file. Nothing is summarized here twice. The record of *when* something shipped
is the git history and the release tags; what a shipped thing *does* is its
documentation's job. Keeping that rule is what stops this file turning back into
a changelog nobody reads to the end of.

Each entry states a problem and the constraint that makes it hard, in one
paragraph. An entry that no longer matches the code is a bug in this file —
delete it or fix it.

## Release milestones

- **1.0 stable** — no milestone-level blockers remain; 1.0 is gated on the
  per-package items below rather than on any one feature.

## @jarenjs/json — JSONPath & addressing

*The current focus.* JSON Pointer (RFC 6901), the JSONPath engine
(RFC 9535, passing the complete official compliance suite), JSON Patch
(RFC 6902) and Merge Patch (RFC 7396). See
[`packages/json/ARCHITECTURE.md`](../packages/json/ARCHITECTURE.md).

## @jarenjs/json — JSLT

- [ ] **A hand-built formula sentence renders its id by default.**
  `renderQueryMessage({ messageId, params })` for one of the 39
  `query/formula/*` messages that hold words of their own
  (`query/formula/profile-json`, say) with no `reason` answers the id unless
  `formulaMessagesEn` is passed: every formula error and diagnostic carries
  its English as `params.reason`, and the two wordless wrappers
  (`query/formula/detail`, `query/formula/query`) render from the query
  engine's compiled English default, but covering the rest there costs about
  3,200 bytes in every bundle that carries the query messages.
- [ ] **JSLT matcher: schema-aware pruning** — a mode's match paths (names, indexes,
  wildcards, slices and filters, child or descendant segments) run as one walk
  of the input, and a mode whose rules read no location builds none (an error
  message rebuilds the one it prints). Prune shape rules that can never match,
  from input-schema knowledge: nothing accepts an input schema today, so this
  needs a new compile option (a minor). A filter that calls a host path
  function, or that queries the root (`$` inside the filter), still enumerates
  its path on its own: the walk calls no host code, and the enumeration
  memoizes a root query per filter application, which the walk could do only
  with the filter compiler's reset hooks.
- [ ] **Per-frame dispatch over a changed list** — a memoizing transform told
  what changed (`{ previous, changedPaths }`, which `@jarenjs/app` passes)
  dispatches only what a changed path reaches and answers every other sibling
  on a changed spine with the output it kept on that sibling's pre-pass node,
  but a frame still visits every sibling once: the output list is rebuilt and
  each sibling's node is read, so a list view stays O(n) per frame at a
  smaller constant. A sibling is still dispatched and looked up in its memo
  when its mode, or one it `$apply`s into, holds another pre-pass's match
  paths (two modes over different paths), a body reading `$root`, `$path` or a
  user external, or an enumerated path; when no match path reaches it (a
  schema-only mode); and a `$apply` whose selector is not a chain of name,
  index and wildcard steps still builds and looks up each item's location. The
  pre-pass itself still walks a whole array whose length moved under a match
  path picking by slice, and a whole mode holding a path whose filter calls a
  host function or queries the root.

## @jarenjs/json — XQuery front-end & QT3

- [ ] **More `xs:*` constructors and `fn:*` mappings** — mapped: the numeric,
  boolean and string constructors, the derived integer types,
  `xs:date`/`xs:dateTime`/`xs:time` for the values whose RFC 3339 text orders
  in time (a date without a timezone; a dateTime or time in UTC without a
  fraction), `cast as`/`castable as` for all of these, their component
  functions (`year-from-date` … `seconds-from-time`, `timezone-from-date`),
  `fn:format-number`, `matches`/`replace`/`tokenize` with the flags a literal
  pattern can be rewritten under (XQUERY-FRONTEND.md §4.6),
  `substring-before`/`-after`, `translate`, `abs` … `compare`. What remains:
  the duration constructors (`xs:duration`, `xs:dayTimeDuration`,
  `xs:yearMonthDuration`), date arithmetic and `timezone-from-dateTime`/
  `-time` (a duration's value), which need an engine operator that orders and
  canonicalizes a duration (its text orders neither by length nor by equality:
  `P1D`/`PT12H`, `P1Y`/`P12M`); date and time values outside that domain
  (other timezones, no timezone on a dateTime or time, fractions of a second,
  a timezone on a date), which need a date value that compares by instant, not
  by text; `m` beside an anchor and a pattern or flags computed when the query
  runs, which need flags on the engine's regex operators; `i` beside the
  letter `i` (whether U+0130 is its case variant) or a character outside ASCII
  (a case-variant table); and the `declare decimal-format` prolog.
- [ ] **A value that may be a date is told apart only by where it is written.** A
  sequence written as parts of known types (`($x, xs:date(...))`) is read part
  by part by `min`, `max`, a `group by` or `order by` key holding a date
  literal, and an `order by` variable over it in a phrase of one `for`
  (XQUERY-FRONTEND.md §4.9). Any other operand that may hold a date and a
  value of another type — such a sequence bound by `let` or filtered by
  `where`, a second `for` or `group by`, an `if` of a date and a string, a
  lookup into a container of one, `distinct-values`, `index-of`, a key without
  a date literal — is still refused by name or raises `unsupported` when the
  query runs, also where XQuery answers. Wanted: a date value the engine tells
  apart from a string at run time. A numeric function of a date (`abs`,
  `round`, `sum`, …) raises the engine's `JQ2001` without XQuery's code.

## @jarenjs/validate

- [ ] **Per-call cost of annotation tracking for `unevaluated*`** — a check
  over many members or items no longer scans the evaluation log once per
  member: a long stretch is gathered in one pass, so the check grows with the
  instance (static and dynamic checks alike, `anyOf` included). What remains
  of the gap to Ajv's compile-time evaluated-set tracking is per call: while
  tracking is on, every in-place keyword records each member it evaluates and
  `anyOf` runs every branch. A compile-time evaluated set per check, with
  recording confined to the checks whose set the instance decides, answered
  identically over the whole suite in every mode, but its analysis cost more
  bundle than the validator's budget and measured no faster than the log on
  suite-size instances; a smaller encoding of it, or gating that pays for
  itself, is the open work.
- [ ] **A dynamic reference keeps instance locations on** — once a `$data`,
  `data` or `$query` reader exists anywhere in the compilation, a `$ref` is
  resolved during the compile-time scan and only a target that reaches a
  reader keeps member and item locations on; a subtree holding a `$dynamicRef`
  or `$recursiveRef`, or a `$ref` inside a subtree with an embedded `$id`,
  still extends them even when nothing it can reach reads one. Following those
  needs every `$dynamicAnchor` the compilation can enter by that name, and the
  embedded resource's base.
- [ ] **A two-position tuple validates at about two thirds of Ajv's speed.**
  Called warm after the whole suite, through the one call site that met every
  schema, the validator benchmark's 'uniqueItems=false with an array of items'
  tuple (a two-position `prefixItems`/`items` tuple of `type: boolean`;
  `uniqueItems: false` compiles to nothing) takes about 17-19 ns a call where
  Ajv takes 10.5-11, and the '…and additionalItems=false' one about 15-17.5 to
  13-13.5; compiled alone, 4.1 ns to 3.3 and 3.7 to 7.1. Two positions are
  tested without the loop. What is left is that the pair's test is one
  function every such tuple of every schema shares, so its `length` and
  element reads meet every kind of array those tuples meet, where Ajv's
  generated function per schema meets its own; the validator generates no code
  by design. And every compiled validator enters its root through one shared
  function (`validateRoot`, `createValidateFn` in
  packages/validate/src/index.js), which supplies the root its location and
  the instance again as the root: returning a root that reads its instance
  alone bound per compile saved a schema compiling to nothing 0.3-2 ns but
  cost object schemas about 5 % (they still take the shared entry, which then
  meets fewer roots), and binding every root through a shared trampoline cost
  them 8-19 %, so neither shipped. Wanted: such a tuple at Ajv's speed, every
  answer unchanged.
- [ ] **An object schema without `additionalProperties` validates at a quarter
  to a tenth of Ajv's speed.** Compiled alone and called warm (best of five
  rounds of two million calls on one pinned core), `{ type: 'object',
  properties: { query: { type: 'string' }, limit: { type: 'integer' }, exact:
  { type: 'boolean' } }, required: ['query'] }` takes about 52 ns per valid
  call where Ajv takes 13, and without `required` about 53 ns to 6; with
  `additionalProperties: false` beside them it takes about 23 ns to 19. What
  is left is how the walk reads a declared member: probed with
  `Object.hasOwn`, which V8 does not inline (about 7 ns a call), and read by a
  varying key, where Ajv's generated code reads it by a fixed name; the
  validator generates no code by design. A `required` name `properties` does
  not declare is one more probe. Reading a member before probing it saves the
  probe only where an inherited accessor cannot answer; gated on the prototype
  (`Object.prototype` or null) it saved about 12 ns on one schema but cost
  more than it saved where many instance shapes meet the walk, and ungated it
  calls accessors the keywords never read. A closure per declared name or per
  arity lost to the loop beside other schemas. The validator benchmark's
  properties, required and additionalProperties rows answer within the noise
  of Ajv's time when their rounds are long, and at 1.2 to 1.7 times it in the
  profiler's short rounds, which move with the compiler's tiering. The walk
  beside `additionalProperties` reads an instance V8 holds without an
  enumeration cache (one a member was deleted from, one of some hundreds of
  members, one with integer keys) 1.4 to 1.7 times slower than before.
- [ ] **An object member holding `undefined` is present to `required` and
  passes `type`, and a bare `undefined` passes `type`.** `{ required: ['a']
  }` accepts `{ a: undefined }` and `{ dependentSchemas: { a: { required:
  ['b'] } } }` refuses it, as for a member holding any value, while `{
  type: 'boolean' }` accepts a bare `undefined` and `{ additionalProperties:
  { type: 'boolean' } }` (the same under `patternProperties` or
  `unevaluatedProperties`) accepts `{ a: undefined }`, in both modes. Ajv
  splits the other way: it reads such a member as absent under
  `properties`, `required` and `dependentSchemas` (refusing the `required`
  schema above and not applying the `dependentSchemas` one), and tests
  its value under the other three, refusing them, as it refuses the bare
  `undefined`. What makes it hard is that JSON sends nothing to compare
  with: `JSON.stringify({ a: undefined })` sends `{}` and
  `JSON.stringify(undefined)` no document at all, where an array element
  holding `undefined` is sent as `null` and so fails `type` (the array
  section of packages/validate/README.md). Wanted: held for the
  maintainer's decision; no release changes either reading until then.

## @jarenjs/view & @jarenjs/app

- [ ] **The id and name reports see only elements present when they look.** Each
  live safe DOM root of a page takes its own default `idPrefix` (`jaren-u-`,
  then `jaren-u2-`, …), a host serializing several untrusted documents into
  one page gives each its own `idPrefix` on both renderers (the host-given
  prefix is the page-scoped key: `renderToString` has no page), and a DOM root
  reports through `onUnsafe` a prefixed id it writes that the page already
  holds outside the root (`{ kind: 'id' }`) and a prefixed name of `document`
  it writes that an element outside the root already holds (`{ kind: 'name'
  }`: a `form`, `img`, `embed`, `object` or `iframe` name, an `object` id, an
  `img` id beside a name; VIEW-FORMAT §8 rule 7). Neither report sees a host
  element added after its lookup (the id's as it is written, the names' as the
  pass ends): an observer on every reporting root was measured costly on the
  root's own patches and per host mutation, would report outside a pass, and
  keeps a root dropped without `destroy()` alive, so it waits on the owner's
  choice (or a host-called re-check). Neither looks at `window`: any page
  element whose id equals a prefixed name the root writes is `window[name]`
  too.
- [ ] **Segmented logical scrolling past the CSS extent ceiling.** The [reusable collection](../components/collection/docs/COLLECTION.md) and [injected provider coordinator](../packages/app/docs/COLLECTION-PROVIDER.md) cover fixed/measured axes, keyed interaction and bounded page caches up to the conservative CSS extent ceiling; a source longer than that needs segmented logical scrolling. Complete sequential database snapshots and index seeks behind the provider also need an independently qualified source contract.

- [ ] **Collection table semantics: content height, header navigation and
  richer filters.** A table's widget still owns a fixed-height scroller
  (`height`, default 440px): a content-height mode waits on the owner's choice
  between a non-virtual mode bounded by `maxRows` and virtualization against
  the page scroller. The header's sort buttons and filter inputs are their own
  Tab stops; arrow navigation into the header row (one tab stop for the whole
  grid) is not built. Filters are case-sensitive containment over string
  fields: case-insensitive or collation-aware matching waits on a store
  spelling verified to agree with the array provider. The array/store
  agreement is compared on SQLite only; PostgreSQL's text collation is not
  compared. Per-column widths, one fill column, the `columnheader` row,
  host-owned sort and filters, and their array-provider and store spellings
  shipped
  ([tables](../components/collection/docs/COLLECTION.md#tables-column-sizes-header-sort-and-filters)).
- [ ] **Collection qualification on real devices, assistive technology and downstream.** Waits on a physical touch device, a screen reader and native OS input methods driving the collection, and on a downstream consumer's acceptance; the retained virtualizer oracle stays until that acceptance permits its retirement. Qualified on this host: the collection matrix in Chromium, Firefox and WebKit with synthetic input, and installed synthetic consumers, which alone do not authorize an external cutover.

- [ ] **Real-browser accessibility audit.** Waits on a screen-reader session
  (NVDA, JAWS or VoiceOver) against the built site, proving the dialog focus
  trap, focus restoration and assistive-technology semantics that APP-FORMAT
  §8.4/§8.7 state. Qualified on this host: the site's lifecycle in Chromium,
  Firefox and WebKit on every push
  ([its browser tests](../packages/website/README.md#browser-tests)), both
  emulated `prefers-reduced-motion` preferences in all three engines
  (`reduce` yields final states on first paint, DESIGN §6/§10), and the
  collection matrix's pending active descendants, keyed focus and selection,
  anchored scroll, RTL and editable controls.
- [ ] **Native IME verification.** Waits on manual sessions with native OS
  input methods (CJK IMEs among them) on real devices before full language and
  input-method fidelity is claimed; VIEW-FORMAT §8 records that limit.
  Qualified on this host: composition-aware controlled writes, caret
  preservation, multiple selects and the safe create/update/remove/reinsert
  corpus in Chromium, Firefox and WebKit, with synthetic composition events,
  Firefox's automation input sequence, and synthetic composition during
  collection scroll and focused-row removal.

## @jarenjs/md

- [ ] **Canonical printing: delimiter runs neither the derivation nor the search
  reaches.** `toMarkdown` spells emphasis, strong and strikethrough whose
  canonical spelling does not read back from the delimiter rules (each node's
  delimiter, how many of the literal `*` and `_` beside a run print bare in
  it, the characters beside a run that print as references), falls back to the
  search where that spelling does not read back, and names what still does not
  read back to `onLossy`. Some trees the reader makes are reached by neither
  and are named `'unread'` instead of reading back: literal `*` or `_` inside
  nested runs (`*_***_**__x*_____2;_*____*_` is one), where no spelling the
  derivation weighs reads back or the derivation weighs one as reading back
  that the reader reads otherwise. Wanted: those spellings derived and the
  derivation's weighing agreeing with the reader, so that every tree the
  reader makes reads back and the search can go; such content costs both
  derivations and then the search.

## @jarenjs/mermaid

- [ ] **Mermaid forms still read differently from Mermaid** — measured against
  Mermaid 11.16.1:
  - flowchart: a line that opens with a link continues the line before it in
    Mermaid (`A --> B`, then `--> C`), and reads nothing here; an `accTitle`
    or `accDescr` line holding a link run is refused (`accTitle: a -- b`;
    Mermaid reads it); `x-->y` still reads the node `x` (Mermaid lexes `x--`
    as a link and refuses the line), and an id holding a Unicode character
    that is no letter still reads (`a→b`, `a×b`; Mermaid refuses it);
    `toMermaid` prints a node id as it stands, so one holding what no id holds
    (a blank, `;`, `@`, a bracket, `-->`) prints text that reads otherwise or
    not at all (`dag-to-flowchart` passes a task id through as the node id);
  - state: a name on a line of its own still reads with a `-` or a `{` in it
    (`run-a`, `a{b : c`; Mermaid refuses both); a `;` that opens or closes a
    name ends the statement or is refused (`A --> B; C`, `a; --> b`,
    `a --> ;a`), where Mermaid reads it into the name (`B;`, `a;`, `;a`),
    and Mermaid reads the `;` that ends a label as a state `;`; a name that
    opens with `"` is refused (`"a --> b`), which Mermaid reads as a name
    unless another `"` follows anywhere later in the text; a `#` that opens a name reads as
    the name (`#a --> b`; Mermaid: a comment); a one-line composite reads as
    its words (`state x { y --> z }`; Mermaid: the composite `x`); a name
    between a transition and a `:` is refused (`[*] --> a b : x`), where
    Mermaid reads the state `b` described `x`; and a name holding the
    printer's own code beside the character it codes (`a#quot;b"c`) keeps
    its alias through `state-to-workflow`, `state-to-statechart` and the
    drawing; `toMermaid` prints an id holding `<br/>` as it stands, which
    Mermaid reads as the id `a<br>b`;
  - ER: a word opening with a digit where a statement starts reads as one
    name, where Mermaid reads the number and then a second name (`2nd`, `1x`,
    `A ||--o{ B : x 2nd`); a line `1` before one opening with a letter or a
    digit, which Mermaid reads as a cardinality, still reads; `A one to many
    B : x` reads nothing (Mermaid: a relationship), and so do names beside an
    alias (`a[b] c`, `a [b]`, `a b[c]`; Mermaid: entities); lines Mermaid
    refuses still read: a name holding a brace or a comma (`a{b}`, `a,b`), a
    block never closed (`a{`), an alias holding a blank (`a[b c]`), a quoted
    name holding `%` or `\` (`"a%b"`);
  - class: lines Mermaid refuses still read: a keyword of its lexer where a
    later word of a bare name starts (`class A-note`, `class énote`,
    `class x._self`, `class A~note~`), a `#` outside an entity code in a bare
    name (`class A#x`, `A#B --> C`), a member line holding a second `:`
    (`A : +x:int`), and a relation from a statement's keyword (`note --> B`,
    `cssClass --> B`, `style --> B`, read as nothing); `direction --> B`
    reads nothing (Mermaid: a class `direction`), and a generic's blanks are
    dropped (`A~T note~` is `Tnote`);
  - sequence: a `link` or `links` line declares no participant (Mermaid
    declares one); a message keeps a `#` comment in its text
    (`A->>B: x #y`, Mermaid's text is `x`); `accTitle: a; A->>B: x` reads a
    message where Mermaid reads the whole line as the accessible title.
- [ ] **Full layout for the secondary types** — class and ER render as structured panels, not domain-specific layouts; mindmap/gitGraph/journey/timeline parse-accept with a placeholder. Real layouts are the next coverage push (tracked honestly in the benchmark scorecard).
- [ ] **Layout/perf workstream** — flowchart and state routing and placement
  (MERMAID-FORMAT §6 says what the layout does today):
  - an edge between neighbouring ranks is still one straight segment from
    border to border, and in a wide fan-out it can cut the corner of a node
    beside its own (orthogonal routing, or ports spread along a node's
    side, would fix it);
  - a self-loop's arc and label, and the second line of a two-way pair, do
    not make room for themselves among the nodes of their rank;
  - a subgraph frame is the box around its members across their ranks, so
    it can reach over a node another rank places under it, and the frame of
    a subgraph holding another does not enclose the inner one's members
    (subgraph clustering);
  - a cycle ranks its first node after the rest (`A --> B --> A` puts `A`
    below `B` and leaves the first rank empty);
  - a node follows only the ranks above it (no bottom-up pass), and a long
    edge's waypoints yield to the nodes: a bundle of long edges into one node
    wraps around the outside of the chart (real coordinate assignment,
    Brandes–Köpf or a network simplex, would tighten it);
  - a label on an edge between neighbouring ranks can still reach past the
    canvas, and in a chart with no bent edge, two-way pair or self-loop a
    label may still sit across another edge's line; a label wider than the
    wrapping width (a workflow's long `event / effects`) gets no room of its
    own and may still cross other lines;
  - many edges into one small node (ten into a workflow's `done`) spread
    their ends along its side but their arrowheads still touch;
  - past 5000 waypoints a chart falls back to straight edges throughout.
- [ ] **More domain projections** — the geometry-free-AST-as-model idea now ships executable arrows for flat FSMs, compound statecharts and DAGs (`stateDiagram ⇄ jaren-fsm` and `flowchart ⇄ jaren-dag`, run by `@jarenjs/flow`; MERMAID-FORMAT §5.1); the remaining follow-ups on the same idea are sequence⇄orchestration/saga and ER⇄JSON-Schema+`@jarenjs/forms`.
- [ ] **Diagram tooltips on the secondary types** — mindmap, gitGraph, journey
  and timeline render a placeholder and draw nothing to point at, so
  `mermaidPlugin({ tooltips: true })` has no target there; their tooltips wait
  on their layouts ("Full layout for the secondary types"). The tooltips' own
  words (`from:`, `to:`, the arrow) are English-only, and a class diagram's
  `link` and `callback` statements (which also carry a tooltip) are not
  modelled.

## @jarenjs/play

- [ ] **Streaming readers need a chunked source pane** — the JOSL and CSV
  stream parsers are pure, but they consume a stream rather than a string, so
  a descriptor for them first needs a source pane that means "feed this in
  chunks" — a question the `(source, data)` shape does not answer.

## @jarenjs/studio

- [ ] **Entity models and durable project stores** — collection models now
  run in private workers with explicit query routing, SQL plans, live results
  and seed files. The stage's operation contract addresses collections; an
  entity-only model needs entity/query controls. Durable stores and migration
  UI also need project identity, storage ownership and a migration policy:
  the current documented lifetime is in-memory, reset on committed model or
  seed changes. Reusing the data page's shared database would break isolation.

## @jarenjs/contract

- [ ] **`diffContracts` cannot tell whether some pattern members accept
  nothing.** A string-only member whose `pattern` holds no string only through
  a back-reference beside a lookaround (`(?=(a))(?!\1)`), a modifier group
  (`(?i:a)(?<![aA])`), or a length counted in grapheme clusters that bites
  beside a pattern read through character cells (`a(?=b)` beside `maxLength:
  1`), and a required member whose `propertyNames` reaches a dynamic
  reference, answer R15 when added to an open input, so a `--fail-on breaking`
  gate alone passes them. A lookaround keeps the first match its body finds,
  so a copy compared equal only once characters are mapped onto their cells
  can change which; an `i` folds characters across cells; a cluster count is
  not kept by that mapping (packages/contract/docs/CONTRACT-FORMAT.md §13, "A
  member that accepts nothing is no member"). Deciding them would need an
  automaton over the pattern's constructs that keeps lookaround atomicity and
  case folding, and grapheme-break properties per cell. A member that accepts
  nothing through a keyword the procedure does not model at all
  (`if`/`then`/`else`, `dependentSchemas`, `minContains` over `maxContains`,
  the tuple form of `items`) still answers additive R7.
- [ ] **`diffContracts` reports an `if` changed beside a `then` and an `else`
  that judge a value it moves apart, neither within the other, a `contains`
  changed beside counts that changed, or a union whose change moves values
  another variant judges only some of, as R15 `unknown`,** so a `--fail-on
  breaking` gate alone passes a required member dropped there. Deciding them
  needs the two schemas compared value by value; with a count and a `contains`
  both changed, the two must push the same way. An `if` that changed while its
  branch changed or appeared, one added or dropped beside a branch, an `if`
  change at a keyword its branch also bounds, a changed `contains` beside a
  tuple form or another bound on its arrays, a union changed in two variants,
  two `allOf` conjuncts respelled together, and a change at a location another
  conjunct or the node itself also constrains stay R15 too. The decided cases
  are classed keyword by keyword, as every row is: an `if` that drops one
  keyword and adds another may report a breaking change where the values it
  moves pass the branch beside it anyway
  (packages/contract/docs/CONTRACT-FORMAT.md §13, "Applicators read by
  direction").

## @jarenjs/linq & @jarenjs/db — the data pair

- [ ] **A backlog read from the tick backwards is not counted where the rule's
  occurrences are not one step apart.** A tick whose backlog is longer than
  one search reads under the limits counts the occurrences before the span it
  reads backwards where the rule places them one step apart
  (packages/db/docs/JOBS-FORMAT.md §11, A backlog of any length: "counted
  without being read where the rule places them one step apart"). A rule with
  a BYxxx part, a series with RDATEs, EXDATEs or overrides, a sub-daily rule
  in a zone (a slot in a gap binds after the slots that follow it) and
  `reject` still pass them uncounted (`counts.uncounted`). Wanted: those
  counted too, without enumerating them: the period a rule's BY parts repeat
  over counted once and multiplied, the EXDATEs and RDATEs in the span
  subtracted and added, and a sub-daily zoned span counted around the zone's
  offset changes.
- [ ] **Applying a chain of links reads its whole history at every link.**
  `migrate()` checks a link's history and identity rows against the ones the
  run attested last and verifies only what the link adds, but to refuse a
  step, a trigger or a second connection that edits an earlier row (`JD0022`)
  it reads every history and identity row twice per link (three times link by
  link), so the rows read grow with the square of the chain while a dry run
  stays flat. Wanted: a guard that notices an earlier row's edit without
  reading it, before the next link's steps run.
- [ ] **Read the store's own rule programs back on PostgreSQL.** On SQLite,
  introspect({ triggers: sqliteTriggers }) reads a store-owned table's
  _jaren_rule_* programs back as the rules that plan them (MODEL-FORMAT
  §13.6), all or nothing per table; on PostgreSQL they stay unmapped-object
  rows, so the derived model loses the rules it was read with. Wanted: the
  same re-planning oracle over the PL/pgSQL function bodies, which needs a
  reader of their bounded shapes (MODEL-FORMAT §13.6 states that the reader
  reads SQLite programs only).
- [ ] **PostgreSQL entity grouping over a store-owned table.** One-root scalar
  grouping, guarded integer sums and counts and groups ordered by an integer
  sum lower on SQLite over every table, and on PostgreSQL over one adopted
  table with no document column; over a store-owned table, and over any join,
  PostgreSQL plans the set residual (`bind.entityGrouping`). Lifting that
  guard is not enough: over a `numeric` column another writer re-keyed, the
  statement groups `2` and `2.00000000000000000001` apart where the engine
  reads one key, and it answers a group over an integer past 2^53 that the
  engine refuses (`JD2003`). Wanted: the group key read as the double the
  engine holds and the row's integer check carried into the grouping,
  qualified under SQLite's oracle with re-keyed digits. Every other shape of
  the former umbrella (untyped or object-listing group keys, row-binding
  returns, floating sums without a rounding proof, windows over groups, a
  compound key's tie order, two-path comparisons outside one family,
  disconnected bindings) answers right in the engine and is the documented
  boundary ([MODEL-FORMAT §10.6](../packages/db/docs/MODEL-FORMAT.md)), where
  `explain()` names each reason.
- [ ] **An entity operator projection has no row residual.** A return built of
  the operators [MODEL-FORMAT §10.6](../packages/db/docs/MODEL-FORMAT.md)
  proves (`$upper`, `$add`, `$string-length` over required typed members) runs
  per fetched row on a collection (`row`), but on an entity every operator
  projection, and every window over one, is the set residual
  (`entity.projection`): the entity planner has no row residual. Wanted: the
  constructor evaluated per fetched row over the entity's statement, so entity
  operator projections and their windows stream as `row`. Every other shape of
  the former umbrella (a distinct over an object, an array, an operator or the
  document — structural equality, not a missing plan —, a distinct with its
  own ordering, `entity.distinct`; hops chained, ordered inside, correlated
  across families or by inequalities alone, `entity.hopShape`; operators
  outside the proven list) answers right in the engine and is the documented
  boundary (§10.6), where `explain()` names each reason.
- [ ] **SQLite row estimates.** Wait on a per-statement estimate API in
  `node:sqlite` or `bun:sqlite`; neither exposes one, so `rowEstimates` stays
  absent on SQLite, which also lacks a statement timeout (a server timeout is
  not the Store's `AbortSignal` promise). Qualified on PostgreSQL:
  `rowEstimates` from the planner's own labelled estimate
  (`explain().budget.estimatedRows`), bounded native cursors, a server timeout
  and an optional cursor cancellation hook.
- [ ] **Broader relational mapping and query qualification.** Explicit SQLite
  and PostgreSQL column layouts, codecs, read-only views and composite-key
  join-table entities are supported ([MODEL-FORMAT
  §12](../packages/db/docs/MODEL-FORMAT.md#12-existing-column-layouts)).
  Physical tables page by integer, bigint, text and uuid identities on both
  engines (a SQLite uuid by the text its table stores), an identity of NOT
  NULL terms in one direction as one row value that the key's index serves
  ([MODEL-FORMAT §10.5](../packages/db/docs/MODEL-FORMAT.md#105-pagination)).
  Relation navigation across physical layouts, a PostgreSQL page ordered by a
  column that may hold NULL read in index order (its empty-first placement is
  not the order a default index provides, so its rows are sorted — the
  entity-ordering entry over a column that may hold NULL; a key or a NOT NULL
  order column reads its index), pushdown beyond the qualified native census
  and additional PostgreSQL types remain open. A partition attached to an
  adopted partitioned table while a store is open reports a duplicate key as
  `JD2005` naming its own constraint until the next open; the catalog read
  cannot follow it without a read on the failure path, which an aborted
  PostgreSQL transaction forbids. Capture and replication of adopted physical
  tables — whose application triggers and cascades the store does not write —
  remain refused until their complete writer population has an executable
  oracle.
- [ ] **Broader database invariant lowering.** Rules lower to verified
  triggers on SQLite and PostgreSQL alike ([MODEL-FORMAT
  §13](../packages/db/docs/MODEL-FORMAT.md#13-persistence-invariants)), over
  comparisons, membership, existence probes keyed by a verified key or index
  and integer `$add`/`$sub`/`$neg` inside the safe-integer domain, and a
  migration that adds or changes a rule on a table the store owns judges the
  rows the table holds by it (`JD0023`, MIGRATION-FORMAT §9). The operators
  refused at the member (`JD0005`) are the stated boundary: `$mul`, `$div`,
  `$idiv`, `$mod` and arithmetic over a `number` operand (the engine's double
  rounding and division are not SQL's) and `$starts-with` (a code-point prefix
  spelling and an oracle of its own on each engine). A physical layout's
  programs, which the host installs (`planInvariants`) or `planProgramUpgrade`
  reinstalls, and a drifted store-owned program `repair` reinstalls, judge no
  stored row. Store-only rules retain their explicit writer qualification.
  SQLite's change test compares each column under its declared collation and
  stored spelling (§13.4), where PostgreSQL and the store compare by codec;
  comparing by code point would change the text of every installed update
  program, so it waits for a reviewed migration of installed programs.
- [ ] **The native SQL census's mutation families on PostgreSQL.** The
  executable census proves five adopted-column read families and three SQLite
  mutation families ([native contracts](../packages/db/docs/NATIVE-PLANS.md)),
  and entity `mutate` also runs natively over adopted PostgreSQL column
  layouts, but the census's parity, no-op and rollback proofs and its
  benchmark run on SQLite only. Wanted: the three mutation families on
  PostgreSQL with PostgreSQL reference SQL, the same proofs, and the
  benchmark's PostgreSQL row. Receipt history retains SQL because its table
  has no declared primary key; promotions into the JSON query semantic
  contract and store-invariant bulk preimages wait on the same proofs.
- [ ] **Relational recovery beyond the qualified SQLite hosts.** Waits on
  outside evidence: a power-cut rig for power-loss durability; macOS and
  Windows machines for the worker-hosted Bun backup
  ([HOSTS](../packages/db/docs/HOSTS.md#existing-file-adoption-and-backup)) and
  any deployment beyond the qualified Linux executables; and an application
  owner's physical-schema and downstream cutover. Qualified on this host:
  explicit preservation plans, consistent committed-WAL backups, interrupted
  rebuild and publication recovery, and forward repair from the newest file
  under Node and Bun ([MIGRATION-FORMAT](../packages/db/docs/MIGRATION-FORMAT.md#existing-physical-files-and-forward-recovery));
  on PostgreSQL the shared receipt and preservation executor for reviewed
  native catalog targets, recorded dependencies and sequence allocation guards,
  independent-database shadow replay of exact qualified programs, and
  [separate managed-data oracles](../packages/db/docs/POSTGRESQL.md) for
  coherent dump/restore and archived-WAL recovery.
- [ ] **A PostgreSQL rebuild under a view, a self-referencing entity's retyped
  key, and a retype into text in place.** A change the planner expresses as a
  rebuild (a key declaration, a type, a relation, a calendar member) rebuilds
  the table on PostgreSQL under a table lock; for an entity another table's
  foreign key references, its own included, the step drops each such key and
  adds it again, validated, in the same transaction ([MIGRATION-FORMAT
  §10](../packages/db/docs/MIGRATION-FORMAT.md)), which holds an `ACCESS
  EXCLUSIVE` lock on the table and on each table that references it, readers
  included, from the step's second statement until the link commits. An
  application's view over the table, a foreign key from a table the model does
  not declare, or another object the server keeps on it is refused at the drop
  (`JD0023`, naming it), and a self-referencing entity whose key is retyped is
  refused at the temporary table's create (its reference to the old table
  cannot join the two types); either link rolls back whole. A referenced
  entity's `enum` change, or a retype by a cast of a column that is no key, no
  foreign key's column and read by no index, changes in place instead; a
  number or an integer retyped into text (its spelled copy is a select, which
  `ALTER COLUMN … TYPE … USING` cannot hold) rebuilds. Wanted: a
  self-referencing entity's retyped key, and an in-place retype into text.
- [ ] **A join table carries no column beyond its two keys.** A many-to-many
  join table is a read-only root (`$.<JoinTable>[*]`, MODEL-FORMAT §10.7)
  whose rows are its two keys, so "which pairs were attached since Friday" has
  no column to read; such a membership is an entity with two one-to-many edges
  today. Wanted: columns declared on a `through` (an attach instant at least).
  Five decisions come first: the declaration (`through` is a table name on
  either side of the edge, and any other value is refused `JD0005` where a
  store opens or prepares the model, which keeps an object form free; an
  object form must be declared once or identically); who writes a value
  (`link()` carries none, and the unit of work, the capture journal,
  replication documents and live join rows carry only the two keys; a database
  default such as `'now'` is the database's transaction time, which a replay
  or a capture apply on another database does not reproduce); what re-linking
  an existing pair does (an idempotent no-op today: keep the first value or
  refresh it); how `introspectModel` tells a join table with a third column
  from an entity (it reads exactly two foreign-key columns as one); and the
  migration strategy that adds or drops a column on a join table (none
  exists). A migration plan's target model, `explainMapping` and the CLI still
  read a non-string `through` as the implicit `<A>_<B>` name: the refusal
  moves there once a plan reads its from model as history.
- [ ] **A PostgreSQL statement at the term bound can still compile for seconds
  over an `$or` of pairs.** One statement carries at most 128 predicate terms
  ([POSTGRESQL](../packages/db/docs/POSTGRESQL.md)); a leaf is one term, an
  inequality or a negated comparison against an external operand on a document
  member counts four, and a member's membership in an external list counts
  sixteen (four in its own column, eight there under a `$not`), so the
  external chains that compiled for many seconds are the engine's. A
  conjunction's `$ne` over one member — literals, or externals over an
  entity's string column — is spelled as one negated list, whose compile does
  not grow with its length, and counts one term. A statement the server's cost
  model sends through JIT is still compiled by LLVM, which no signal
  interrupts, and an `$or` of `$and` pairs (an equality and a range each)
  compiles per leaf and grows with the count. Wanted: the pairs spelled as one
  table-driven membership — a row of bound values per pair, each column typed
  as the column it is compared with (a `numeric` column by the interval edges
  it binds) — weighed as one term.
- [ ] **A mandatory predicate of pairs past the term bound still reaches
  PostgreSQL whole.** A profile's mandatory predicate with more terms than the
  dialect's bound demotes the document, and the residual's root fetch carries
  the whole predicate (a 200-leaf statement is sent; it answers right and
  `maxRows`, `strict` and `refuseFullScan` still bound it). A chain of `$ne`
  over one member — literals, or externals over an entity's string column — is
  one list and one term, so it no longer demotes; an `$or` of tenant/level
  pairs still does, and compiles per leaf under JIT. A refusal (`JD0011`) was
  tried and rejected: profiles of 65 tenant/level pairs answered right and
  would stop opening. Wanted: the pairs spelled as one membership (the
  statement-bound entry's wanted spelling), or a weight for the fetch in the
  style of the external-operand weights.
- [ ] **On PostgreSQL a comparison of another kind of a union member seeks no
  non-unique composite or conditional index, and no non-unique index over a
  path with a guarded step.** A declared single-path index over a member of
  several scalar kinds has an index beside it per other kind (`c_by_q$text`),
  and so does every unique index, so it seeks; a non-unique composite
  (`['$.q', '$.k']`) or conditional index over such a member, and a non-unique
  index over a path whose step the dialect guards (`$.u[0]`), has none, and
  that comparison reads every row. The same index beside those seeks
  (measured: Seq Scan to Index Scan on all three), but it keys the member at
  its other kind, so a write the declared index stores today — a string past
  the B-tree entry limit (2,704 bytes), or another writer's number of
  thousands of digits, which the declared column holds as NULL — would be
  refused `JD2005`, and `introspect()` reads such an index back beside no
  non-unique composite, conditional or guarded index. Wanted: an index that
  keys a bounded image of the value (a hash index, or an expression over a
  digest, with the comparison spelled to read it) so no write is refused, read
  back by `introspect()`.
- [ ] **On PostgreSQL an ordering over a unique member is sorted, and a
  descending page deep into its order walks the index.** A non-unique index
  the store creates over a column a statement orders bare keys it `NULLS
  FIRST` with the row identity after it, and an index led by a number column
  that declares `doubleOrder` has one beside it over the double, so a window,
  a load's `orderBy` and a keyset page read them — an ordering with `$empty:
  'greatest'` in two ordered, limited branches under one sort of their rows —
  and an ascending page past a value seeks the index from it; a table an
  earlier release created, whose indexes the open reads as plain, is read as
  that release read it until `planColumnUpgrade` respells it. But an ordering
  over a unique member, whose index keeps its plain spelling, and over a
  number member whose index declares no `doubleOrder`, sorts as before; and a
  descending page with its empty keys last (the default) reads the index
  backward from its start, its continuation a filter, since its empty keys
  follow every value and no one bound holds of them. Wanted: an ordering over
  a unique member read in index order, and a descending page that seeks.
- [ ] **On PostgreSQL a load's scalar `after` over a `numeric` key without the
  store's key CHECK, and such a key at or past 2^53, still compare bare.** A
  table an earlier release created holds a writer's digits until
  `planColumnUpgrade` adds the CHECK: its literals, lists, joins, hops, pairs
  in one row, a query's, a load's and an include's ordering compare the key as
  the doubles the engine holds, and a page's keyset continuation carries the
  digits of a row another writer re-keyed (`"key": "5.99999999999999999999"`),
  so every row is paged once; but a load's scalar `after` (`load({ orderBy,
  take, after: 6 })`) positions no row among the keys that round to its
  number, so a walk by it can step past a row another writer re-keyed, and
  such a table's load ordered by the key is sorted, not read in the key's
  index order. At or past 2^53 the CHECK leaves a writer's digits their own,
  so a pair and an ordering compare such a key exactly where another writer
  may have spelled it otherwise. Wanted: a scalar `after` that resumes exactly
  over such a key, and the order of a key past 2^53 read as the double.
- [ ] **On PostgreSQL an external list holding both strings and numbers reads
  every document.** Each branch of a membership in an external list stands
  beside whether the list holds its kind, so a list of one kind seeks the
  member's index (numbers by the interval of decimals that round to each,
  strings by `= ANY`), and a number external compares the generated `numeric`
  column with `numeric` edges and seeks; a list holding both keeps both
  branches in an `OR`, and a branch over a kind the member has no column for
  reads the document, so it scans (measured: 20,000 documents, a two-number
  list 35.6 ms before, 1.3 ms now). Wanted: the branch of the other kind as
  its own index read (a `UNION` of the two seeks).
- [ ] **On SQLite an empty window over an indexed `integer` member the schema
  does not bound is read twice.** The order key reads the double (`CAST("gx_v"
  AS REAL)`) so two spellings of one double past 2^53 tie as the engine's do.
  A window with a limit reads the column bare, in index order, behind a probe
  in its own LIMIT, and an empty answer is read again ordered by the double:
  measured on 20,000 rows, a five-row window that holds no row costs 13.1 ms
  (the fallback alone 5.5 ms), where a window over rows costs 0.03 ms. An
  index over `CAST("gx_v" AS REAL)` loses (16.8 ms: its walk decodes every row
  to test the filter) and a read of every row is decode-bound either way
  (17-18 ms). Wanted: a statement that tells an empty answer from a probe that
  found such an integer (a sentinel row whose order SQLite keeps), so the
  empty answer costs one statement.
- [ ] **A native grouping in the engine's order of first appearance cannot
  know its group count.** A native `$distinct` or `$groupby` whose order does
  not name every key groups every row it reads and then sorts the groups by
  their first row: with nearly as many groups as rows it is slower than the
  engine — on PostgreSQL 1.5-1.8x at 16,000 one-row groups, and a grouping
  ordered by its key as much (the client reads one row per group); a larger
  driver fetch window (`windowRows` 64 -> 4096) speeds the engine's read of
  every document more than the grouping's, so it widens the gap (1.8-2.5x) —
  more than on SQLite (1.2x). Wanted: a cost signal that costs the answering
  path no second round trip — a distinct-count estimate the planner holds
  without a catalog read, or a bounded-group run-time fallback that does not
  run both plans.
- [ ] **PostgreSQL verifies a layout index condition or expression key it
  cannot read back by shape.** A layout index's condition, or the key under an
  expression term, that the PostgreSQL read-back does not read — a timestamp
  literal, a date a session under another `DateStyle` writes, a function
  outside the relational vocabulary, a quantified comparison over anything but
  a list of non-NULL literals — is not compared, so an index recreated under
  another such condition or key opens as the declared one, where SQLite
  compares the CREATE text (MODEL-FORMAT §12); `introspect()` reports such an
  index (`unmapped-index`). Wanted: read those forms into the condition form.
- [ ] **A database rule's locking probe under row-level security refuses in
  the rule's name.** On PostgreSQL a probe that locks the row it finds reads
  it through the table's UPDATE policy as well as its SELECT policy. A store
  rule whose locked probe misses a row an unlocked read finds refuses
  `JD2099`, which names the policy (MODEL-FORMAT §13.3); a database rule's
  program still refuses such a write in the rule's name (`JD2096`, `jaren
  invariant:<rule>`) though the row exists. Wanted: the program's own unlocked
  probe on that failure path and a refusal the store reports as `JD2099` — new
  text for every installed program, so a program spelling of its own and a
  reviewed upgrade link.
- [ ] **Store namespaces on PostgreSQL.** A namespace names every object a
  model owns `<namespace>__<name>` in one SQLite file (MIGRATION-FORMAT §6);
  on PostgreSQL `openStore`, `migrate` and `migrationStatus` refuse a
  `namespace` (`JD0021`). Wanted: the same names, or a schema per namespace,
  with the same contract-only chain, physical layouts and move.
- [ ] **Upgrading the definitions a namespace's tables hold.**
  `planColumnUpgrade` and `planProgramUpgrade` read a database's held
  definitions and take no namespace; a chain run in a namespace refuses their
  links (MIGRATION-FORMAT §6.2), so a file an earlier release wrote takes them
  before it moves in. Wanted, for the first release that changes a definition
  a namespace's table holds: the upgrade planned in the namespace and rendered
  again from its catalog when it runs, as a guarded `table` step is.

## Lexical search (cross-package)

The [resident lexical contract](../packages/core/docs/SEARCH.md), explicit JSON/LINQ
provider boundary, source-validated db snapshots and injected worker lifecycle are
implemented. The [measurements](../benchmark/README.md#lexical-search-qualification)
qualify the retained cold ranking profile on frozen synthetic corpora.

- [ ] **Downstream relevance and migration acceptance.** Waits on an
  application's real corpus run through the declared tokenizer, ranker and host
  decoding policy, and on its owners' review of ranking, tie and resource
  differences before the retained engine leaves that consumer. Qualified on
  this host: the retained cold ranking profile on frozen synthetic corpora,
  which establishes neither production relevance nor host-wide memory limits.
- [ ] **Native full-text execution.** Qualify SQLite/PostgreSQL tokenization,
  ranking, ties and errors before promoting a dialect index. The current db
  adapter reports bounded resident residual work; PostgreSQL external-writer
  capture needs its own platform proof. Optional match positions remain open.

## Saved formulas and reviewed rules (cross-package)

Versioned native profiles, bounded per-record outcomes/dependencies, explicit
subset migration, terminating workers and reusable reviewed-rule authoring are
implemented in [FORMULA-FORMAT](../packages/json/docs/FORMULA-FORMAT.md) and
[@jarenjs/rules](../components/rules/README.md). Reviewed writes use the existing
validated command/receipt transaction with current-authority and snapshot checks.

- [ ] **Saved-source corpora resolved with their owners.** Waits on the
  application owners' saved-source corpora and their helper and result
  policies, which decide the differences a translation names. The translator
  covers a measured corpus with every remaining difference named and
  positioned; whether such a corpus needs more than the translated subset —
  regular-expression captures (`.match(…)[n]`), a first-occurrence `.replace`,
  a string-or-array `.length`/`.includes` on a field no host schema types — is
  that corpus's to show. Retain the application-selected trusted runner until
  every original is resolved.
- [ ] **Downstream adoption, physical devices and manual accessibility.**
  Waits on a downstream application adopting saved formulas and reviewed rules,
  runs on physical devices, and a manual accessibility pass. Qualified on this
  host: automated synthetic Node/Bun and browser results, which do not prove
  those outcomes.

## Provider execution and durable domain workflows (cross-package)

The suite already supplies ordered/drained `mapConcurrent`, AI clients with
bounded requests and retry policy, contract HTTP clients and host lifecycle
hooks, `createDbLedger(tx)` settlement, flow checkpoints, fenced jobs with
renewal/recovery, and the transactional `tx.jobs` outbox
([contract lifecycle](../packages/contract/docs/CONTRACT-FORMAT.md#77-the-host-lifecycle-identify-acquire-release-settle),
[jobs](../packages/db/docs/JOBS-FORMAT.md),
[flow](../packages/flow/README.md)). The remaining work extends their composition with
external provider protocols and existing durable business facts. Reuse those
owners: core for shared scheduling, contract for execution boundaries, flow for
orchestration, db/linq for persistence, app for public run observation and ai for
its provider dialects. Provider schemas, credentials, destination policy,
inventory arithmetic and immutable business history remain application-owned;
native integration means expressing and enforcing them through public Jaren
capabilities, not replacing their meanings with a generic ledger.

The bounded provider read and ingestion composition now has public owners:
[core retry and scheduling](../packages/core/docs/SCHEDULING.md),
[contract descriptors and private run authority](../packages/contract/docs/PROVIDER-FORMAT.md),
[flow ingestion](../packages/flow/docs/WORKFLOW-FORMAT.md#complete-provider-ingestion)
and [transactional staging/publication](../packages/linq/docs/DB-CLIENT.md#complete-ingestion-store).
Three recorded dialects and two installed Node/Bun consumers qualify bounded
reads, authority revalidation, lossless accepted pages, crash recovery, complete
partition publication and identical-input no-op behavior. The original reference
fixtures remain executable; these results do not retire external SDKs or qualify
production cutover. Streaming DAG input is not required by this composition.

- [ ] **Provider extensions and live adoption.** Waits on real provider
  accounts, their credentials and their hosts: provider authority, credential
  refresh and account restoration, and read-back qualified there before any
  downstream cutover. Until a protocol is qualified that way, media/binary,
  bulk-operation and upload descriptors refuse before dispatch, and an SDK
  transport must prove one request per admitted attempt and bind provider
  idempotency explicitly. External writes go through the durable receipts and
  reconciliation composition, since single-send classification cannot resolve
  an uncertain remote outcome; membership, destination and reconciliation rules,
  manual facts included, stay injected by the application.
- [ ] **Existing business-history adoption qualification.** Waits on each
  downstream application's owner: its historical outcome mapping, hash-version
  policy, retention rules and existing transaction owner, qualified before
  cutover, and on runs on other operating systems and a downstream PostgreSQL
  deployment. Qualified on this host: the
  [durable command composition](../packages/contract/docs/DURABLE.md)
  co-settling validated HTTP/local/job commands over mapped application tables,
  with permanent replay, separate leases and bounded migration/compaction, in
  the combined Linux executable and installed Node/Bun SQLite. Arbitrary
  historical schemas and destructive retention policies are not inferred or
  supported automatically.
- [ ] **Provider-specific external reconciliation acceptance.** Waits on real
  providers and an operator: key scope and retention, correlation and read-back
  guarantees, absence semantics and authoritative outcome classification
  established per provider; real disconnect, timeout and lost-settlement
  boundaries exercised; and application/operator acceptance of manual
  reconciliation and separately authorized compensation. Qualified on this
  host: the
  [fenced effect composition](../packages/flow/docs/WORKFLOW-FORMAT.md#domain-run-and-external-effect-adoption)
  recording reviewed legs, sending intent, uncertainty and explicit
  reconciliation on the job engine, with synthetic exactly-once local
  settlement, which does not establish exactly-once remote delivery.
- [ ] **Application run lifecycle adoption.** Waits on each application's
  owner: its historical status vocabulary, public-summary projection,
  upgrade/reset policy, remote cancellation boundaries and host resource
  lifecycle qualified before cutover, with downstream and manual acceptance and
  runs on other operating systems and a downstream PostgreSQL deployment.
  Qualified on this host: the
  [mapped run and observation adapters](../packages/linq/docs/DB-CLIENT.md#durable-mapped-records)
  preserving run identities, workflow/schema provenance and bounded progress
  over workflow checkpoints and job fences, in the combined Linux executable,
  with synthetic restart, takeover and observer evidence that does not
  substitute for those runs. Source provenance, review decisions and posted
  history keep their domain schemas and rules.

## Native application adoption — external qualification

These workstreams cover five mechanisms that can remain application-owned
after adopting the suite: domain SQL/private driver bridge,
MiniSearch, virtual-core, trusted local formulas, and provider adapters/domain
ledgers.

| Retained mechanism | Roadmap owner |
|---|---|
| Domain SQL and private driver bridge | [The data pair](#jarenjslinq--jarenjsdb--the-data-pair): physical mappings, invariants, shared transactions, native queries and recovery |
| MiniSearch | [Lexical search](#lexical-search-cross-package): ranking, incremental indexes and resident/database equivalence |
| virtual-core | [View and app](#jarenjsview--jarenjsapp): windowing, accessible interaction and bounded data providers |
| Trusted local formulas | [Saved formulas and reviewed rules](#saved-formulas-and-reviewed-rules-cross-package): native profiles, evaluation, migration and reviewed plans |
| Provider adapters and domain ledgers | [Provider execution and durable workflows](#provider-execution-and-durable-domain-workflows-cross-package): scheduling, protocols, authority, receipts, reconciliation and run adoption |

The [public disposition ledger](ADOPTION-EVIDENCE.md#request-disposition-ledger)
reconciles the library requests and selected older clauses against their owned
contracts and executable evidence. Library completion and synthetic portable
qualification are established within those scopes. Each external retirement
entry remains pending until its actual host and operator evidence exists.

- [ ] **External adoption acceptance.** Waits on real labelled and
  saved-source corpora, actual provider-platform guarantees, a downstream
  cutover, a manual accessibility and native OS IME pass, and runs on other
  operating systems and a downstream PostgreSQL deployment. Qualified on this
  host: the combined journeys on Node/Bun installations, the Linux standalone
  executables and automated browser composition. Keep original sources and
  retained oracles until their qualified retirement; synthetic passes never
  authorize a downstream deletion or increase a budget.
- [ ] **Safari offline page navigation.** Offline page reload is qualified
  with the site's server really gone on Chromium, Firefox and the Linux
  Playwright WebKit build, both on its own and inside the adoption journey
  (reopen, ingestion, interrupted send, reconciliation and reload, all
  offline). Playwright's WebKit offline emulation fails a request before the
  page's service worker answers it, so that build takes the real outage alone;
  the reduced case is pinned in the browser suite. Waits on an offline reload
  in a shipping Safari (macOS or iOS), which this Linux host cannot run.
- [ ] **Combined resource qualification on Windows and macOS.** The Linux Node
  and Bun source hosts publish the largest live heap after forced collections
  at the journey's phase boundaries and the host resources remaining after
  teardown in the [complete budget comparison](ADOPTION-EVIDENCE.md#complete-frozen-budget-comparison).
  Windows and macOS need the same run (`node benchmark/adoption-resources.js`)
  on a machine of that system: their allocators, file and socket handles and
  process teardown differ in ways a Linux run cannot show.
- [ ] **The SQLite owner lease on macOS.** [HOSTS.md](../packages/db/docs/HOSTS.md)
  qualifies the lease on Linux only. macOS arm64 and x64 need a run of
  `test/db/owner-lease.test.js` on each: APFS locking, process termination and
  its case-insensitive default (the path-spelling case adds the other-case path
  there), recorded with the operating system, architecture, Node and SQLite
  versions of each result. One platform does not qualify another.
- [ ] **Combined resources on the standalone executables, and the peak inside a
  call.** The live set and remaining handles are measured on the Node and Bun
  source hosts only; the relocated standalone executables
  (`scripts/check-adoption-journeys.js --native`) have neither. The published
  peak is the largest live set at phase boundaries, a lower bound: a live set
  inside one application call is not observed (the smallest heap limit the
  journey completes under would bound it from above).

## Windows qualification (cross-package)

Nothing below has run on Windows; [HOSTS.md](../packages/db/docs/HOSTS.md)
says as much of the owner lease. Hosted CI runs on Linux only, and the
[Windows workflow](workflow/WINDOWS.md) is opt-in. These behaviours depend on
Windows file locking, sockets, process termination, timers, links or line
endings in ways a Linux run cannot show, so each needs a run on a Windows
machine — the opt-in workflow or a local one — and its result recorded here.

- [ ] **Files and SQLite locking.** Waits on a Windows run of the file and
  lock tests, where Windows file locking and `TerminateProcess` differ from
  Linux: a refused `openStore` (a malformed option value) must create no file
  and hold no handle; the owner lease (`test/db/owner-lease.test.js`: a second
  process refused while the first holds it, a killed holder's lease expiring
  though its handle may outlive it, `close()` releasing at once, a read-only
  open never refused, the renewal on a 3 s wall clock with 150 ms margins, the
  same file named by another path spelling, path case included);
  two worker-thread stores racing `BEGIN IMMEDIATE` on one file
  (`test/db/collection-expect.test.js`, 300 rounds under the 5 s busy timeout)
  and a second `DatabaseSync` holding a writer while a store refuses options;
  keyset pages over adopted files with a malformed-UTF-8 key
  (`test/db/physical-page.test.js`) and list membership read by a second
  connection (`test/db/list-membership.test.js`,
  `test/linq/list-membership.test.js`); the migrations (`migrate-host-step`,
  `migrate-foreign-keys` with a raw second connection writing an orphan, atomic
  runs, adopted history, and the planner goldens on LF checkouts); the
  shared-cache store `test/db/store-source.test.js` opens under SQLite's
  `win32` VFS; and every test and README example that removes a temp directory
  after `close()` (`test/db/fixtures/shared-memory-source-bun.mjs` now leaves its
  working directory before removing it and names a failure to; it waits on the
  Windows run to confirm)
  (`EBUSY`/`EPERM` when a worker's handle outlives it).
- [ ] **Worker and pool hosts.** Waits on a Windows run of the worker and
  pool tests: `test/db/relational-store.test.js` and `quirks-relational.test.js`
  (`node-worker` and a WAL `node-pool` over a temp file: the reader-lane
  assertion and the WAL sidecars); `transaction-hold`, `transaction-retry` with
  its README runner, `connection-loss` and `quirks-transactions` (100 ms holds
  near the limit); and `pool-parallel-reads` (a held read given back on close
  within 2,500 ms). A worker `endpoint` is a URL — on Windows
  `pathToFileURL(path)`, never a `C:\` path; `test/db/worker-endpoint.test.js`
  expects a `file:` URL with a host (a UNC path there) to construct and a
  drive-less one to be refused when the driver is made, as Windows' own
  `fileURLToPath` answers. Compiled executables are qualified on Linux only.
- [ ] **Sockets.** Waits on a Windows run of the loopback tests, where
  Winsock's smaller buffers and its resets differ from Linux:
  `test/contract/node-framework.test.js` (Fastify's slow reader, whose bound
  reads `writableHighWaterMark`, and the chunked-upload 413s that rely on the
  linger keeping an RST from eating the answer); `server-surface-quirks.test.js`
  and `binding-quirks.test.js` on `127.0.0.1`; the declared-length 413 cases in
  `test/contract/adapters.test.js` (an unfinished upload closed through the linger,
  a whole one kept alive); and `test/contract/cli.test.js`,
  which spawns `node` in a temp directory and removes it.
- [ ] **Processes and runtimes.** Waits on a Windows run with `bun.exe` on
  the path: the cross-process ledger test (`test/linq/db-ledger.test.js`)
  spawns `node --input-type=module -e` or `bun -e`, and
  `test/db/numeric-keys.test.js`, `migrate-foreign-keys`, `relational-recovery`
  and `sqlite-migration-identity-recovery` spawn `bun` when it is present, and
  `backup-worker-bun` reads `Bun.isStandaloneExecutable` inside the executable
  it compiles.
- [ ] **Links, paths and line endings.** Waits on a Windows run of the path
  and line-ending tests: `buildImportMap` compares real paths and reports URLs
  and duplicates with `/`, and `test/emit/importmap.test.js` builds its fixture
  behind a junction (no privilege needed), a short `8.3` temp path being the
  case to watch; the symbolic-link cases of `test/db/backup.test.js`,
  `snapshot-database.test.js` and `store-source.test.js` skip on `EPERM` and
  run where the privilege is held; the task documents (`test/linq/app-tasks.test.js`,
  `test/app/tasks.test.js`) and the formula corpus split their text on LF,
  which `.gitattributes` keeps, and the translator counts CRLF as one line
  break.
- [ ] **PostgreSQL from Windows.** Waits on a Windows host with a reachable
  server: `test/db/postgres-sessions.test.js` and the other server tests, whose
  timing bounds (an unrelated call under 250 ms, tracked work under 500 ms)
  assume a local one; its server-less part opens two SQLite connections to one
  file and closes a store with transactions in flight.
- [ ] **Timers, focus and input.** Waits on a Windows run with real keyboard
  and IME input: `test/app/settled.test.js` and `test/view/controlled.test.js`
  schedule with `setTimeout(…, 0)` and wait on promises, and the focus
  end-to-end test uses real keyboard input, where OS-level IME and focus
  behaviour shows. The ICU cross-check of number formatting skips unless the
  runtime's ICU is the one it was measured against.
