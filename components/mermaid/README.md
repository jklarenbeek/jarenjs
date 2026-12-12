# @jarenjs/mermaid

A native, **headless** Mermaid clone: diagrams-as-code parsed to a
geometry-free JSON AST and rendered as **pure-vnode SVG** through
[`@jarenjs/view`](../../packages/view) — no `innerHTML`, no browser, no
runtime dependency on mermaid.js. It is architecturally native to the
Jaren stack: parse-once/compile-to-closures, structurally shared,
content-hash-keyed, and **bidirectional** (`parseMermaid` ⇄
`toMermaid`).

Like [`@jarenjs/md`](../md), it ships in **two layers**: a pure engine
(text ⇄ AST ⇄ vnode) that knows only the vnode shape, and a visual
component that packages it for an `@jarenjs/app` host.

## Format in one glance

```js
import { parseMermaid, toMermaid, renderMermaid } from '@jarenjs/mermaid';

const doc = parseMermaid(`flowchart TD
  A[Start] --> B{OK?}
  B -->|yes| C((Done))`);

doc.diagram;        // 'flowchart'
doc.ast.nodes[1];   // { id: 'B', label: 'OK?', shape: 'diamond' }
toMermaid(doc);     // canonical text — parseMermaid(toMermaid(doc)) deep-equals doc.ast
renderMermaid(doc); // ['svg', { viewBox, … }, …]  — a pure-vnode SVG, error-safe
```

The AST is **geometry-free**: layout is a separate pass, so the AST is a
faithful semantic model — a directed graph, an ordered interaction, a
finite state machine — that other engines project. This is the two-layer
pipeline, drawn in Mermaid (and rendered by this engine on the website):

```mermaid
flowchart LR
  S[source text] --> P[parseMermaid]
  P --> D[DiagramDocument<br/>geometry-free AST]
  D --> L[layoutDiagram]
  L --> R[diagramToVnode]
  R --> V[SVG vnode]
  D --> T[toMermaid]
  T --> S
```

## Usage

For raw Markdown → SSR diagrams, font customization, literal `\n` compatibility
and nested `block-beta` rectangles, see the
[Protosim adoption recipe](docs/PROTOSIM-ADOPTION.md). Flowchart/state/sequence/block
fonts can be configured with a matching `{ family, advance }` metric contract;
descendant CSS font overrides cannot resize an already-rendered diagram.

**Parse / print / compile (pure):**

```js
import { parseMermaid, toMermaid, compileMermaid } from '@jarenjs/mermaid';

const c = compileMermaid(source);   // parse once; cached projections
c.doc;                              // the DiagramDocument
c.toVnode();                        // pure-vnode SVG (reference-stable)
c.toSvgString();                    // standalone SVG string — SSR, no browser
c.toText();                         // canonical Mermaid (toMermaid)
c.toLayout();                       // the PositionedDiagram — pure geometry
                                    // (nodes x/y/w/h, routed edges); null for
                                    // types without a layout. The rendered
                                    // SVG also marks every node/edge of every
                                    // type with data-id /
                                    // data-edge+data-from+data-to, so editors
                                    // hit-test without re-layout.
```

**Render pipeline:**

```mermaid
sequenceDiagram
  participant H as host
  participant E as engine
  participant V as @jarenjs/view
  H->>E: renderMermaid(source)
  E->>E: parse → layout → render
  E-->>H: SVG vnode
  H->>V: patch(vnode)
  note over V: O(change) diff, keyed by content hash
```

**Component (host):**

```js
import { createMermaidComponent } from '@jarenjs/mermaid/component';
const mermaid = createMermaidComponent();
createApp(appDoc, {
  effects: { ...mermaid.effects },                       // mermaid-render, mermaid-load
  viewModel: (state) => ({ ...state, diagram: mermaid.view(state.source) }),
});
```

**Markdown plugin** — a `mermaid` fence renders inline, SSR-safe:

```js
import { parseMarkdown, mdToVnode } from '@jarenjs/md';
import { mermaidPlugin } from '@jarenjs/mermaid/plugin';
import { mermaidPieRenderer } from '@jarenjs/charts/transforms/mermaid-adapter';
const plugins = [mermaidPlugin({ renderers: { pie: mermaidPieRenderer } })];
mdToVnode(parseMarkdown(md, { plugins }), { plugins }); // fence → inline <svg>
```

## The AST node types

```mermaid
classDiagram
  class DiagramDocument {
    +String $mermaid
    +String diagram
    +Object config
    +Object ast
    +Object meta
  }
  class FlowNode {
    +String id
    +String label
    +String shape
  }
  class FlowEdge {
    +String from
    +String to
    +String stroke
  }
  DiagramDocument <|-- FlowNode
  DiagramDocument <|-- FlowEdge
```

## Bidirectional semantic model

The geometry-free AST doubles as a reusable domain model, projected
both ways by plain JSLT stylesheets — no code, just documents. The
flagship: a `stateDiagram-v2` projects via
`stylesheets/state-to-workflow.jslt.json` into an executable machine
(the `@jarenjs/flow` jaren-fsm superset shape `{ initial, states,
transitions }`, validated by `schemas/jaren-workflow.schema.json`),
with a transition label's UML parts parsed for it: `event [guard] /
effect` become the machine's event, guard and `{ "run": effect }`
descriptor. The reverse stylesheet plus `toMermaid` turns a machine
back into editable diagram text — string guards round-trip exactly,
structured members print as documented `[…]` placeholders.

The same arrow exists for dataflow: `flowchart-to-dag.jslt.json`
projects a flowchart into a jaren-dag **skeleton** (task stubs named by
node id, edge labels becoming ports), and `dag-to-flowchart.jslt.json`
draws a real dag document as a flowchart — one shape per node kind,
ports and selects on the edge labels. Acyclicity stays `compileDag`'s
job; the projection just draws.

```mermaid
flowchart LR
  M[Mermaid text] --> A[state AST]
  A -->|state-to-workflow.jslt| W[machine / FSM]
  W -->|workflow-to-state.jslt| A2[state AST]
  A2 -->|toMermaid| M
  F[flowchart AST] -->|flowchart-to-dag.jslt| D[jaren-dag]
  D -->|dag-to-flowchart.jslt| F
```

## Diagram coverage

Fully laid out: **flowchart**, **sequence**, **state** (through the
flowchart engine via an adapter — states as rounded nodes, `[*]` as a
filled start dot and an end ring around a dot, verbatim transition labels on the
edges; a composite state as a frame around its own, a note beside its state), **class** and **ER** (boxes of
compartments joined by their relations, with each end's triangle, diamond,
arrowhead, lollipop or crow's foot, a class diagram's namespaces as frames and
its notes beside them) **gantt** (a real time
axis — see below), **timeline** (its periods over an axis, what happened in
each below it, under the boxes of its sections) and **journey** (its tasks,
each over a face as high and as glad as its score) and **mindmap** (its root
in the middle, its branches on both sides, each of its colour). **gitGraph** draws one lane per branch, connecting commits to their parents in source order. Chart:
**pie**. Parse-accepted with an honest "not yet laid out" placeholder:
quadrantChart, requirement. The benchmark's coverage scorecard reports this
without hiding gaps.


## Gantt: the date directives are interpreted

A Gantt diagram is parsed into a **resolved schedule** and rendered as a
timeline — an aligned time axis, section bands, bars, milestone
diamonds, dependency connectors and shaded excluded days:

```mermaid
gantt
title Release plan
dateFormat YYYY-MM-DD
excludes weekends
tickInterval 1week
section Build
Design : done, a1, 2024-01-04, 3d
Implement : active, a2, after a1, 5d
section Ship
Review : crit, a3, after a2, 2d
Launch : milestone, m1, after a3, 0d
```

Every directive means something. `dateFormat` compiles to a strict date
parser, `axisFormat` to the axis labels, `tickInterval` and `weekday` to
the tick boundaries, and `excludes`/`includes`/`weekend` to a working
calendar that moves a duration-derived end past the days it skips (an
`includes` date is a working day whatever `excludes` says), while
`inclusiveEndDates` makes an end written as a date the last day worked. Tick positions come
from `@jarenjs/core/dates` — the same ladder the chart component's time
axis reads — so a timeline and a chart cannot disagree about where a
week begins.

Two more switches are Mermaid *config*, not header lines, and are read the
way Mermaid reads them. `gantt.topAxis` (a second row of date labels under
the rows) and `gantt.displayMode: compact` (tasks that do not overlap share
a row, with the name on the bar) go in the front matter's `config` or an
`%%{init}%%` directive, and a top-level front-matter `displayMode: compact`
is the shorthand for the second:

```mermaid
---
displayMode: compact
config:
  gantt:
    topAxis: true
---
gantt
dateFormat YYYY-MM-DD
section Build
Design : a1, 2024-01-01, 3d
Review : a2, 2024-01-02, 2d
Launch : a3, 2024-01-04, 2d
```

A bare `topAxis` line in the diagram's body does the same here, though Mermaid
11.16.1 fails on it.

`click` statements are read too. `click a1 href "https://example.test/p"` puts
a link on the task, but only a URL the package's `sanitizeHref` allow-list
passes (http and https URLs, `mailto:`, a fragment, protocol-relative URLs and
root-relative or dot-relative paths): `javascript:`, `data:`, `vbscript:` and a
bare `page.html` leave the task without a link. `click a1 call report(a1, "two words")` is **recorded
and never run**: the tree keeps the name and the argument strings in
`ast.clicks`, the diagram draws nothing for it, and a host that wants the call
decides what the name means. The reasons are that a diagram's text must not
choose which function a page runs, and that Mermaid's default level binds
nothing either.

Each task carries `{ id, flags, start, end, duration, after, line }`
beside its raw `info`, with `start`/`end` as epoch milliseconds and the
interval half-open. The grammar, the vendored conformance table and the
ten deliberate divergences from Mermaid are in
[docs/MERMAID-FORMAT.md §4.4](./docs/MERMAID-FORMAT.md). The load-bearing
one: **there is no clock here**, so a schedule with no dated anchor is a
line-aware error rather than a diagram whose meaning changes daily.

Mermaid's `dateFormat` is moment's grammar and its `axisFormat` is
strftime; neither is LDML, so each has its own tokenizer and each token
is mapped individually onto the core date kernel. A `dateFormat` of
exactly `X` or `x` reads each date as an instant, in epoch seconds or
milliseconds. An unsupported token is refused by name rather than passed
through as text.

**Localized labels take an injected provider.** This engine ships no
month or weekday names, so `axisFormat %b %Y` (or a `dateFormat` with
`MMMM`) needs one — the same `DateNames` record
`@jarenjs/locales`' `compileDateLocale(pack).names` produces:

```js
import { compileDateLocale, nl } from '@jarenjs/locales';
renderMermaid(source, { dateNames: compileDateLocale(nl).names });
```

`compileMermaid`, `mermaidPlugin` and `createMermaidComponent` take the same
`dateNames` option, and the same `parseFrontmatter` hook for a front-matter
parser of the host's own. Without a provider a name token is a compile
error, not a silent English fallback. Task ids and dates stay ASCII data
either way — an RTL name is text, not syntax.

**The engine's own words take a catalog.** The words the render adds — the
error card's title and line label, a placeholder's lines, the class and ER
titles and relations headings, a Gantt's accessible title and description,
the interactive viewer's control names — and every parse diagnostic the card
shows are the English catalog `mermaidMessagesEn`. Pass a compiled locale
catalog as `messages` (to `renderMermaid`, `compileMermaid`, `mermaidPlugin`
or `createMermaidComponent`) and they render through it, falling back to English per
id; a thrown `MermaidParseError` keeps its English `message` and carries
`msgid` and `params`, which `mermaidErrorText(err, catalog)` renders in the
reader's language:

```js
import { compileMessageCatalog } from '@jarenjs/core/message';
import { nl } from '@jarenjs/locales';
renderMermaid(source, { messages: compileMessageCatalog(nl) });
```

At scale, parse (which is also schedule resolution), layout and render
are reported separately in the benchmark: <!--fact:mermaid.ganttScale-->at 10,000 tasks, ~35 ms to parse and resolve, ~3.5 ms to lay out and ~8.3 ms to render<!--/fact-->.


## Styling, notes and interaction

**`classDef` / `class` / `style` now paint.** The parser always recorded them;
nothing consumed them, so a styled node rendered exactly like an unstyled one.
They resolve per node in Mermaid's own precedence — classDef in application
order, then a per-node `style` — and reach the shape as SVG attributes:

```mermaid
flowchart LR
  A["input"] --> B["result"]
  classDef good fill:#dcfce7,stroke:#16a34a
  class B good
```

**`note` is a built-in class.** Mermaid has no flowchart note, and a diagram
that cannot annotate a node loses exactly what an ASCII drawing used to carry
in a margin comment. Rather than invent syntax, apply the standard `class`
statement and the node is themed from the same `note*` tokens the sequence
renderer uses — dashed border, note fill, following light/dark:

```mermaid
flowchart LR
  K["@jarenjs/core"] --> E["engine"]
  N["pure kernel: no I/O, deterministic"]
  K -.- N
  class N note
```

A dotted link to a note-classed node reads as an annotation, and the document
stays valid Mermaid that any other tool can still parse — no dialect, no
compatibility cost.

**The label stays readable on whatever fill you pick.** A `fill` you name is a
constant — it does not follow light/dark — so the ink over it must not follow
the theme either, or a pale box under a dark theme gets pale text and the
label vanishes into it. The ink is derived from the fill's measured contrast
instead, and is guaranteed to clear WCAG AA for any colour. Name a `color`
yourself and that always wins.

**HTML labels when the host asks for them.** Pass `htmlLabels: true`
(Mermaid's own spelling) in the render options and flowchart and state
diagrams draw their labels as HTML inside a `foreignObject`; a diagram's own
`htmlLabels: false` still turns them off, but its `htmlLabels: true` alone
does not turn them on. A line wider than
`flowchart.wrappingWidth` (200px by default) wraps. The wrapping and the box
sizes come from the same advance table that sizes SVG text, so the server
render and the browser render agree and nothing is read from a DOM; a label
that does not wrap lays out exactly as it does as SVG text. Unset, labels
stay SVG text, where Mermaid's own default is HTML. Only a renderer that
draws `foreignObject` (a browser) shows HTML labels: an SVG file meant for a
rasterizer leaves them off.

```js
import { compileMermaid } from '@jarenjs/mermaid';

const source = `flowchart TD
  A[The quick brown fox jumps over the lazy dog twice] --> B[Done]`;

compileMermaid(source, { htmlLabels: true }).toLayout().nodes[0].lines;
// ['The quick brown fox jumps over', 'the lazy dog twice']
compileMermaid(source, { htmlLabels: true }).toSvgString();
// '<svg …><foreignObject …><div xmlns="http://www.w3.org/1999/xhtml" class="mm-label" …><div>The quick brown fox jumps over</div>…'
compileMermaid(source).toSvgString().includes('foreignObject'); // false
```

The `@jarenjs/view` safe policy drops `foreignObject`, and the labels in it —
which is why a diagram cannot enable HTML labels by itself: a host that
renders through that policy and passes nothing keeps SVG text. `safe: true`
(to `renderMermaid`, `mermaidPlugin`, `createMermaidComponent`, …) keeps
SVG text even beside `htmlLabels: true`.

**Pan, zoom and touch are opt-in.** `mermaidPlugin({ interactive: true })`
adds a `hydrate` that attaches to the finished SVG; the render is unchanged
and server output is byte-identical either way, so a page that does not ask
for it never loads the module.

```javascript
createMdComponent({ plugins: [mermaidPlugin({ theme: 'host', interactive: true })] });
```

The interaction rules are chosen so a figure never fights the page it sits in:

| gesture | behaviour |
|---|---|
| plain wheel | **scrolls the page** — hijacking it is how embedded viewers ruin a document |
| ctrl/⌘ + wheel | zooms toward the pointer |
| one-finger drag | pans **only once zoomed in**; at rest the swipe is the page's, and `touch-action` is switched to say so |
| two fingers | always pinch-zooms |
| double-click / tap | zooms in, or resets when already zoomed |
| keyboard | `+` `-` `0` and arrows, on a focusable figure with an aria-label |

Everything runs on the SVG's `viewBox` — four numbers changing. Nothing
re-renders, nothing re-parses, and the view is clamped so it can never be
panned off its own canvas.

**Tooltips are a second opt-in.** `mermaidPlugin({ tooltips: true })`
(alone, or beside `interactive: true`) hydrates every node and edge a diagram
draws with a tooltip: flowchart, state and jaren-dag nodes and links, sequence
actors (both boxes), messages, notes, block frames (`loop`, `alt`, `opt`,
`par`, `critical`, `break`) and their labelled sections, class and ER boxes
and relations, gantt rows and their dependency
connectors. A node's tooltip
reads its label and id, what flows into it and what it leads to, named by the
neighbours' labels and the edges' own; an edge's reads its two ends and its
label (`Start → Done (yes)`); a note reads its text, a block frame its heading
(`loop [every minute]`) and a section its label (`[x is 2]`). Every type writes
the same markers — a node group
with `mm-node` and `data-id`, its name in an `mm-label` text; an edge with
`mm-edge`, `data-edge`, `data-from` and `data-to`, its label in an
`mm-edge-label` text — and the tooltip is built from those and the text in the
DOM, so it needs no type's code. Where the drawing cuts a name, the
plugin's render (and `diagramToVnode(source, { tooltips: true })`) also keeps
it whole in a `<desc class="mm-full-label">` that draws nothing: a gantt name
cut to its column is shown whole. That `<desc>` is the only difference the
opt-in makes to the SVG, and it is invisible: it draws nothing and only gives the row an accessible
description. With tooltips off the SVG is byte-for-byte what it would be if
the option did not exist. A flowchart or class `click` line's own tooltip text
(`click A "https://example.test" "Opens the docs"`) is shown instead of the
derived text, as text: the render keeps it in the node's `<desc>`, escaped
like any label, and the tooltip sets it with `textContent`, so `<b>` in it is
four characters. The words `from`, `to` and the arrow are English and not
localizable.

```javascript
const plugin = mermaidPlugin({ theme: 'host', tooltips: true });
createMdComponent({ plugins: [plugin] });

// The render stays a complete SVG; the block only gains the hydrate marker.
const block = plugin.render({ value: 'flowchart LR\n  A["Start"] --> B["Done"]' });
block[1]['data-md-hydrate'];       // 'mermaid'

// The host's hydrate pass hands the rendered element back. Afterwards node A
// is focusable, and focusing (or hovering) it shows a tooltip reading
//   Start (A)
//   to: Done
await plugin.hydrate(blockElement);
```

Hover and keyboard focus show the same text. Every node, edge, note and
labelled section becomes focusable (in drawing order: a flowchart's links
before its nodes, a sequence's block frames before its actors) and named,
except a gantt row that wraps a `click` link, which is reached and described
through the link, as it already takes focus, and a block frame, which takes
focus at its heading so that no image role hides its sections. The tooltip is a `role="tooltip"`
element, and the node or edge it describes
points at it with `aria-describedby` for as long as it is shown; Escape
dismisses it, whichever of hover or focus showed it. Touch never hovers (a tap
stays the page's), so a touch user reaches the text by focusing the node. The
tooltip is `position: fixed` (and in the top layer where the browser has
popovers), so the scrolling figure neither clips it nor grows a scrollbar to
hold it; it sits under its node, or above it when there is no room below. A
pan, zoom or scroll moves the node, and a shown tooltip is placed against it
again. A pie, a placeholder and a parse error draw nothing marked, so they
are left as they are. `@jarenjs/mermaid/tooltips` exports
`attachDiagramTooltips(el)` for a host that wires its own hydration; the
stylesheet's `.mm-tooltip` rules style the result.

**A pie is drawn by the renderer the host hands in.** The pie engine lives
in [`@jarenjs/charts`](../charts), and mermaid imports no other component:
`diagramToVnode(doc, { renderers: { pie } })` — and the same option on
`renderMermaid`, `compileMermaid`, `mermaidPlugin` and
`createMermaidComponent` — draws a pie with `mermaidPieRenderer` from
`@jarenjs/charts/transforms/mermaid-adapter` (a test holds its SVG byte
for byte to fixtures rendered before the renderer was injected, save the
differences the fixtures list: a titled pie names its root, and the host
theme's text and separators follow the host). Without a renderer a pie
renders the placeholder (MERMAID-FORMAT §4.5).

## Performance (measured)

Measured <!--fact:mermaid.measured-->2026-11-13, Node v24.22.1, each figure the median of 3 processes<!--/fact-->,
`npm run benchmark:mermaid` (run it yourself). Mermaid has **two** parsers, so there are two honest
head-to-heads:

- **`@mermaid-js/parser`** is the standalone **Langium** parser — it
  covers only the grammars migrated off Jison (pie, gitGraph, …) and
  **cannot parse flowchart or sequence**. The overlapping type is
  **pie**, where `@jarenjs/mermaid` parses <!--fact:mermaid.vsLangium-->10.2–12.7× faster<!--/fact-->
  than `@mermaid-js/parser`.
- **Flowchart and sequence** are still parsed by Mermaid's original
  in-tree **Jison** grammars inside the full `mermaid` package (not by
  `@mermaid-js/parser`). Against `mermaid.parse()` (DOM-coupled, run
  under jsdom), `@jarenjs/mermaid` parses the same sources
  **<!--fact:mermaid.vsJison-->488–728× faster<!--/fact-->**:

<!--fact:mermaid.jisonTable-->
| flowchart/sequence parse (ms/op) | jaren-mermaid | mermaid.parse (Jison) |
|---|---|---|
| flowchart ~5 nodes | 0.008 | 5.8 |
| sequence ~5 nodes | 0.006 | 4.2 |
| flowchart ~25 nodes | 0.036 | 18 |
| sequence ~25 nodes | 0.024 | 15 |
<!--/fact-->

(`mermaid.parse` is async and runs the whole parse front-end — type
detection + Jison + validation — so it is heavy and noisy; these are
representative, not a bare-grammar microbenchmark.)

Rendering through `diagramToVnode` costs a consumer
**<!--fact:bundle.mermaid-->240,484<!--/fact--> bytes** minified and
tree-shaken, and the import graph holds no chart or Markdown module: a pie
renderer, when a host wants one, is charts' and is handed in.
`npm run test:tree-shaking` measures both.

The headless **parse → layout → SVG string** rows are jaren-only
(<!--fact:mermaid.svgMs-->~0.24 ms for a 25-node flowchart, ~0.97 ms at 100 nodes<!--/fact-->): mermaid.js
needs a browser DOM (`getBBox`) to render, so there is no fair
full-render head-to-head — producing a complete standalone SVG in pure
Node is a capability it lacks.

## Design notes

- **Two layers, one-way arrow.** The engine imports only `@jarenjs/core`
  and `@jarenjs/view` (shared SVG builders from `@jarenjs/view/helpers`,
  `hashContent` from core); the component adds the app glue. The Markdown
  plugin imports nothing of md, and a pie's renderer comes from the host:
  no component imports another.
- **CSP-safe.** No `eval`, no `new Function`, no `innerHTML`. Text and
  attributes are escaped by the view serializer.
- **Structural sharing.** Same source → reference-equal vnode; a small
  source change re-emits only affected sub-scenes; block vnodes carry
  content-hash keys.

See [ARCHITECTURE.md](ARCHITECTURE.md) and
[docs/MERMAID-FORMAT.md](docs/MERMAID-FORMAT.md).

Answers that changed (upgrade notes): a state diagram never makes a state its
own ancestor (`state C { state C {` and an ancestor declared inside its own
descendant used to parse into states that were each other's parent, which
`toMermaid` refused with a bare `TypeError`); a `__proto__` key in front matter
or an init directive is a config member, where it re-parented the config
object; a quoted flowchart label may hold its own closing bracket
(`A("f(x)") --> B` used to read the label `"f(x` and silently drop the edge and
`B`), and `toMermaid` quotes a label that starts or ends with `/`, `\` or a space
so it reads back as it was; an `erDiagram` entity name in quotes may hold spaces
in a relationship as in a block (`"PRODUCT CATEGORY" ||--o{ PRODUCT : has` used
to vanish into a bogus entity), the quotes are not part of the name, and a name
with a space prints in quotes, and a bare entity line (`"E F"`, `G`) declares an
entity; a quoted relationship label is read and drawn without its quotes
(`A ||--o{ B : "has x"` draws `has x`, as Mermaid does), and `toMermaid`
quotes a label that is not one word; a `;` ends a sequence statement where each
piece of the line reads as one (`A->>B: hi; B->>A: yo` is two messages, where
it was one message whose text held the rest), and `toMermaid` prints a
message's `;` as `#59;` where the line would otherwise split; a state line
splits at `;` the same way (`A --> B; B --> C` read nothing), a state note's
text is no longer read as transitions, a state, class or ER line holding a
transition, relation or relationship that no form reads is refused with its
line where it was dropped, and an ER relationship without a label reads as
one (it opened an entity block at the brace of `o{` and swallowed the lines
after it); a `style` or `classDef` value is plain paint (a color, a number with a
unit, a dash list, `var(--name)`, `url(#id)` of the same document, or a color
function such as `rgb(10 20 30)`), and one carrying a `;`, a remote `url()` or
another function is dropped without a diagnostic, where it was written into the
shape's inline style and added declarations of its own; the component's
never-read `onHydrateError` option is gone from its type; a flowchart holds at
most 10,000 edges (`A & B & … --> C & D & …` declares one per pair, so fourteen
kilobytes of source named a million and rendered to hundreds of megabytes), and
a longer source is a `MermaidParseError` at the line that crossed the bound; an
unclosed `{` body of a class or an entity keeps its last character (the last
member of `class A {` + `-bar` read `ba`, and an entity's last `PK` was lost)
and is read in time linear in its lines; `toMermaid` keeps the order of a state
diagram's states (a labelled state used before its label line, or a child listed
before its parent, came back in another order), writes a class member holding a
`}` or starting `%%` as a `Name : member` line, prints a pie label's line break
as `<br/>`, and prints a very small or very large pie value as a plain decimal
(`1e-7` is not a number a pie row reads, so the slice vanished); an `erDiagram`
attribute keeps the quoted comment that ends its line (`string name PK "the name"`)
as a `comment` member, which `toMermaid` prints, and reads keys written
comma-separated (`PK, FK` kept only `FK`), which `toMermaid` now prints that way;
repeated gantt `excludes` lines add up, as they do in Mermaid, where the last line
used to replace the earlier ones (`excludes saturday` then `excludes sunday` with a
task `2024-01-05, 3d` ended on 2024-01-09 and now ends on 2024-01-10), and a printed
gantt holds them on one line, so its tasks sit a line higher on reading it back;
a gantt `includes` line (dates that stay working days whatever `excludes` says) and
`inclusiveEndDates` (an end written as a date is the last day worked) used to be
ignored text and now change the schedule of every document that carries them; a
trailing `%%` comment on `excludes` is skipped where it used to be refused as an
unknown term; `inclusiveEndDates` followed by anything but a comment is an error,
as in Mermaid; a task row whose name starts with `includes` or
`inclusiveEndDates` stays a task row; a bare `topAxis` line in a gantt used to
be dropped and now draws the second row of date labels; a top-level front-matter
`displayMode` now lands in `config.gantt.displayMode` for every diagram type
(so `toMermaid` prints it back in the `init` header, even for a flowchart) and
a gantt that sets it to `compact` packs its rows; and a gantt scene gained
`compact` and `bottomAxis` members and its rows gained `lane` and `labelAnchor`;
a gantt `click` statement used to fail the parse when its URL held a colon
(`click a1 href "https://example.test/p"` was read as a task row) or vanish
when it held none (`click a1 call report()`), and is now read: a gantt tree
gained a `clicks` member (a tree without one reads as no clicks), a scene row
gained `href`, a row with a link is wrapped in an anchor and gains the class
`mm-gantt-clickable`, `toMermaid` prints the statements after the tasks (so a
statement written between two tasks comes back below both, and the tasks after
it sit a line higher on reading it back), and a line that starts with `click`,
is not a click statement and carries no task colon is an error where it used
to be dropped (a task row such as `Click on href : a3, 2024-01-09, 1d` is still
a task); a flowchart's and a class diagram's `click` line used to be skipped
and is now read into a `clicks` member of the tree (a tree without one reads as
no clicks; a line that is none of Mermaid's forms is still skipped), which
`toMermaid` prints back after the styles or the relations, and a click's
tooltip text renders as a `<desc>` in its node's group; and the SVG of a
sequence, class, ER and gantt diagram gained the node and edge markers every
type now shares: an actor box's and a gantt row's group gained the class
`mm-node` and the actor box `data-id`, their names the class `mm-label`, a
message's group and a gantt connector the class `mm-edge` and `data-edge`,
`data-from` and `data-to`, a message's label the class `mm-edge-label`, a
class's or an entity's box elements are grouped under one `mm-node` group, and
each relations row under an `mm-edge` group; a sequence scene's messages gained
`from` and `to`. Flowchart and state labels are read as Mermaid reads them:
an edge label with a `<br>` draws the lines it was measured for (its text was
drawn on one line, over a background sized for two), the inline form
`A -- "x" --> B` reads as the pipe form (its quotes and `<br/>` were kept as
text, so its AST `label` and its printed form change), a quoted pipe-form label
is one unit (`A -->|"x|y"| B` read the label `"x` and an edge on to a node `y`),
`toMermaid` quotes an edge label holding a `|` or a `;`, or a quote or space at
either end (`A -->|semi;colon| B` did not parse, and `A -->|x|y| B` read back as
an edge to a new node `y`) and a subgraph title with a quote or space at either
end, a state transition or
description breaks at `<br>` (the tag was printed), a decimal entity code
(`#9829;`) is decoded,
and a markdown string (`` "`**bold**`" ``) draws its bold and italic runs
(its backticks and stars were printed), which `toMermaid` now writes quoted;
and a subgraph holding a first-rank or first-column node no longer draws its
frame and title above or left of the canvas: the diagram moves to hold every
frame, so its nodes, edges and size change. A node or edge label that no
quoting can hold — both quote kinds beside a `;` or the label's own closer, or
its closer beside a link operator — used to print source that did not parse or
read back as another graph, and now prints that one character as its decimal
entity code (`"` as `#34;`, `|` as `#124;`): the diagram reads back as the same
graph and draws the same text, and the label reads back spelled with the code. A
theme token, from a diagram's config or a host's theme, whose `(`, `[` or string
does not close is dropped (it opened a block that read every later `--mm-*`
declaration of the root style into itself); a diagram's config token holding a
remote `url()` is dropped, as a `style` statement's is (a host's own theme still
may name one); and an HTML label wraps a markdown line only at a space, where a
word whose style changes inside it (`**three**four`) could break between its runs.
A quoted inline edge label is one unit (`A -- "a --> b" --> B` read an edge to a
node `b` labelled `"a` and dropped `B`, and `A -- "x"-->B` was refused), an inline label opens only at `--`, `==`
or `-.` and a blank (`A --- B --> C` read one edge `A`→`C` labelled `B`), a `;`
separates flowchart statements only outside a label (after the apostrophe in
`A[it's] --> B; C --> D` no `;` separated and `C --> D` vanished, and `A[a;b]`
was refused), and a statement after a `;` may be a keyword's (`A --> B; style A
fill:#f00` read a node `style`; `A --> B; end` read a node `end`, and now ends the
open subgraph or, with none open, is the parse error Mermaid also gives). A named entity code (`#quot;`, `#amp;`) is
decoded in every label, where it printed as written; and the text of a sequence
actor, message and note, a class or ER panel's rows and a sequence block and
gantt row is read as a flowchart label is: its entity codes are decoded (they
printed as written), and in a sequence diagram and a panel a `<br>` breaks the
line (it printed as text), so a message, an actor, a note, a block's heading
or section label or a panel row that breaks is drawn in its lines and the
diagram grows to hold them, and a sequence scene's actors, messages, notes,
blocks and block dividers gained `lines`. An ER relationship with the empty
label draws its row without the ` : `, as a class relation without one does.
Lines real Mermaid reads are read as it reads them, where some were dropped,
refused or misread: a state block note closes at `end note` in any case and a
floating `note "x" as N` is one line (either swallowed the rest of the
diagram), `Note right of A : a --> b` reads, a block note never closed and
`note over X` are refused at the note's line, a trailing `%%` comment, several
statements on one line (`A --> B C --> D`), a state name on a line of its own,
`:::style`, `<<choice>>`, `accTitle` and `accDescr` read as Mermaid reads them,
and `toMermaid` declares a lone state by its name instead of `state X` (which
Mermaid reads as no state); a class relation with quoted cardinalities
(`Customer "1" --> "*" Ticket`, refused before) reads, with
`fromCardinality`/`toCardinality` that `toMermaid` prints, as do backtick names,
relations without blanks (`A<|--B`, dropped), lollipops (`bar ()-- foo`,
dropped), `class B["Bee"]` (a label) and `class C:::k`; a sequence statement
ends at its closing `;` (`A->>B: hi;` kept `hi;`, and `participant A;` drew a
second actor `A;`), a note declares the actors it names, and a participant's
`@{ … }` metadata and a message's `()` half-arrow marks are no longer part of
the name; a quoted click string after a `;` is one unit (its `;` split it into
a phantom node); a `MermaidParseError`'s `line` and a gantt task's `line` count
the front-matter, `init` directives and comment lines (they named a line that
many lines too early); a flowchart reads `A--yes-->B` (a phantom node `yes`),
`A --> |text| B` (refused), `A ~~~ B` (an `invisible` stroke; `B` vanished),
`A e1@--> B`, `A o--o B` and `A x--x B` (circle and cross tails), and
`A@{ … } --> B`, where the link vanished, and refuses text after a node where a
link belongs (`A --> B garbage` dropped it); and an ER relationship written
without blanks (`CUSTOMER||--o{ORDER` read an entity `CUSTOMER||--o` that
swallowed the lines after it) or with the word cardinalities
(`CAR 1 to zero or more NAMED-DRIVER`, dropped) reads, an entity's `p[Person]`
is an `alias` and its `:::style` is dropped (both were part of the name), and a
one-line entity block whose comment holds a connector reads (it was refused).
More of Mermaid's documented forms read as Mermaid reads them: a quoted
flowchart label over lines (`` n["`Line1↵Line 2`"] ``, refused) reads with its
line breaks, which `toMermaid` writes as newlines in a markdown string; a
node's `A@{ shape: diamond, label: "x" }` sets its shape and label (both were
skipped); `subgraph1 --> B` is a node `subgraph1` (it opened a subgraph `1`,
so a subgraph linked to by its id printed a line that read back as another
tree); a class is named without its generic in every form (`class X~T~ {`
and a relation's ends kept `X~T~`), with the generic as `generic`, drawn
`X<T>`; a sequence participant's `@{ "type": … }` is its `kind` (`actor`) or
`type`, and the half-arrow (`A-|\B`), two-way (`A<<->>B`) and
central-connection (`A()->>()B`) messages read, where the first two lost the
message and its actors and the marks were dropped, as does `create
participant X`; a state transition label and a description end at `;`
(`A --> B : x;` kept `x;`), several names on one line are states, and
`state X` with no `{` or `<<kind>>` declares no state; an ER line of names is
that many entities (`A o--o B` read a relationship), and an ER relationship
without `: label` is refused, as Mermaid refuses it (it read with the label
`""`; write `: ""` for an empty one).
Still more of Mermaid's documented forms read as Mermaid reads them, and the
lines it refuses are refused: an `<<enumeration>>` line in a class body is no
member (it was a member row); a subgraph inside another is a member of it (its
id in the outer one's `nodes`), printed inside it; a subgraph titled with no
id of its own is named by the title without a quoted markdown title's
backticks (`` subgraph "`**Two**`" `` was named `` `**Two**` ``), and one whose
title holds a blank is `subGraph0`, `subGraph1`, … in the order subgraphs
close, as Mermaid names it (`subgraph "two words"` was named `two words`, an
untitled one `sub`); `state X` with its `{` on a later line opens X (it read
a state `{`), and `state "Long" as X {` opens X labelled `Long` (it opened a
state `"Long"`); a gantt directive followed by a tab (`title<TAB>Plan`,
`dateFormat`, `section`, `excludes`, …) is read (it was dropped); a pie's
`accTitle`/`accDescr` lines are no slices (`accTitle: 2024` read a slice).
Refused, as Mermaid refuses them, where they read: a node's
`@{ shape: … }` naming a shape Mermaid has not (`mermaid/flowchart/unknown-shape`;
it kept its bracket shape, and a name Mermaid has with no shape here, such as
`anchor` or `note`, is now a `rect`, `doublecircle` a double circle); a `"`
inside a node label that is not quoted (`A[He said "hi]`,
`mermaid/flowchart/quote-in-label`; write `#quot;` or quote the label); a bare
`subgraph` line (`mermaid/flowchart/subgraph-unnamed`); a nested generic in a
class name (`class List~List~int~~`, `mermaid/class/nested-generic`); a pie
line that is no quoted slice, title or accessibility line (`Dogs : 1`, a
value with a sign, a leading zero or a bare `.`, `mermaid/pie/line`), and a
pie header word that is neither `showData` nor `title` (`pie titled`,
`mermaid/pie/header`). The tab-spelled gantt directives
now meet the header checks the blank-spelled ones always met (`tickInterval<TAB>1decade`
is refused as `tickInterval 1decade` is). `toMermaid` writes a pie label holding a
`"` in `'…'` (Mermaid refused the `"…"` it wrote). A subgraph whose members are
all nested subgraphs that edges also name as nodes now draws its frame around
those nodes (it drew none).
`toMermaid` writes a `"` inside a flowchart label as its code `#34;`, in `"…"`
(`A["He said #34;Hi#34;"]`; it wrote `A['He said "Hi"']`, which Mermaid
refuses), so such a label reads back spelled with the code and draws as
before; ER and class quoted fields, and a pie label holding both quote kinds,
print a `"` the same way (a pie slice's entity codes now read as the characters
they draw, `"a#34;b" : 1` is the label `a"b`, so the printed pie reads back as
itself and draws the quote), a link label or subgraph title holding a bracket
prints quoted, and a label holding a link operator beside its closer prints
whole in its quotes (it printed the closer as its code, `#124;`). These lines are refused, as Mermaid refuses them, where they
read: a `"` inside a label in `'…'` or after a label's quoted unit
(`mermaid/flowchart/quote-in-label`), in a link label or a bracketed subgraph
title that opens with no quote (`mermaid/flowchart/quote-in-link-label`,
`mermaid/flowchart/quote-in-title`),
a quote that opens a label and nothing closes (`A["x]`,
`mermaid/flowchart/quote-unclosed`), an empty subgraph title (`subgraph s []`,
`mermaid/flowchart/subgraph-empty-title`), a bare `subgraph` after a `;`, a
subgraph no `end` closes (`mermaid/flowchart/subgraph-unclosed`), a state `{`
that follows no `state X` (`mermaid/state/brace-unopened`) or opens a choice,
fork or join (`mermaid/state/stereotype-composite`), and a `"` inside a pie
label in `"…"` (`mermaid/pie/line`). Labels read as Mermaid reads them: a
quote that opens a label runs to the next quote wherever it stands
(`A["x] --> B[y"]` is one node labelled `x] --> B[y`), the text after a quoted
unit joins it (`A["x"y]` is `xy`), and an empty `""` in a label that opens
with no quote is dropped (`A[a""b]` is `ab`).
A flowchart label in `'…'` keeps its quotes as text, as Mermaid keeps them
(`A['x']` is `'x'`, it read as `x`), and a closer inside them closes the
label (`A['a]b']` is refused, it read as `'a]b'`). A bare subgraph title reads
its quotes as Mermaid's lexer does (`subgraph "a"b` is `ab`, `subgraph s ""`
is `s`; they read as written). A class name reads its `~`s as Mermaid does: a
backtick-quoted one keeps the first two parts they split it into
(`` `Grid~List~int~~` `` is `Grid` of `List`, it read `List~int~` and drew
`Grid<List<int>>`), a bare one drops each empty `~~` (`A~~B~~` is the class
`AB`, it read `A` of `~B~`), a class keeps the generic it is first written
with, and `` `Foo` : +x `` names `Foo` (it named `` `Foo` ``); `toMermaid`
prints a generic's nesting as `#lt;`/`#gt;` (`class Grid~List#lt;int#gt;~`,
drawn `Grid<List<int>>` here and in Mermaid) where it printed the backtick form,
which now reads as `Grid` of `List`, and a generic of a name that is not all
words inside its backticks (`` class `A B~T~` ``, it printed `` `A B`~T~ ``).
`toMermaid` prints a `;` in a sequence message, note, block label or
participant alias and in a class relation label as `#59;`, a `"` in a click
tooltip as `#34;` (a tooltip's entity codes now show decoded), and an empty
flowchart label as a blank (`A[ ]`; it printed `A[]`). These lines are
refused, as Mermaid refuses them, where they read: an empty node or link
label (`A[]`, `A[""]`, `mermaid/flowchart/empty-label`; `A -->|| B`,
`mermaid/flowchart/empty-link-label`), a bracket in a pipe label or subgraph
title that is not quoted (`A -->|x(y)| B`, `mermaid/flowchart/bracket-in-link-label`;
`subgraph s [Core (x)]`, `mermaid/flowchart/bracket-in-title`), a string after
a bare subgraph title's first word or one never closed (`subgraph a "b" c`,
`subgraph 6" pipes`, `mermaid/flowchart/quote-in-title`), a `{` after
`state X` past an empty line (`mermaid/state/brace-unopened`), and a class
name with a `~` nothing closes or text after its generic (`class A~~B~`,
`class A~T~B`, `mermaid/class/generic-tilde`); quote such a label or title to
keep it reading.
A flowchart node id may hold a `'` (`A --> b'`, which was refused), and an
inline link label's text runs to the first link of its opening run's kind, as
Mermaid lexes it: `'…'` is no unit there (`A -- 'a --> b' --> B` is a link
labelled `'a` to a node `b'`; it was one link labelled `'a --> b'`), a link
with no blank before it ends the text (`A -- a--> B` is labelled `a`; it read
a node `a`). An ER relationship's label is the one word or quoted string after
the `:`, the rest of the line the statements after it (`A ||--o{ B : places
order` is the label `places` and an entity `order`; it was the label
`places order`; quote such a label to keep it whole, as `toMermaid` prints
it). A class keeps its `<<annotation>>`s as `annotations` (they were dropped),
draws the first as `«interface»` above its name, and `toMermaid` prints them
as body lines; `toMermaid` writes a class name's `~` and a first character
Mermaid reads as syntax in backticks as entity codes (`` class `#126;A` ``),
and a bare name Mermaid reads as a keyword (`link`, `note`) in backticks so
coded. These lines are refused, as Mermaid refuses them, where they read: a
`;` before what is no statement in a sequence message, note, block label or
participant line (`A->>B: a;b`, `mermaid/sequence/semicolon`) and outside
quotes, backticks or a body in a class line (`A --> B : a;b`, `A : +x;y`,
`mermaid/class/semicolon`); a run in an inline link label that ends no link of
its kind (`A -- a -- b --> B`, `A -- 'a -- b' --> B`, `A == a=b ==> B`,
`mermaid/flowchart/link-in-link-label`); a bracket, `<`, `>` or `|` in the id
before a bracketed subgraph title (`subgraph a(b) [t]`,
`mermaid/flowchart/bracket-in-subgraph-id`; quote the id); a backtick class
name whose text opens with a `~` its `~~`s leave over or with a keyword, `<<`,
`>>` or `"` (`` class `~A` ``, `mermaid/class/generic-tilde`;
`` class `note A` ``, `mermaid/class/backtick-lead`; write the first character
as its entity code); an annotation outside a body that is not one word
(`<<x y>> A`, `mermaid/class/annotation`) or that names a class no line before
it writes (`<<interface>> A` before `class A`, on which Mermaid fails,
`mermaid/class/annotation-unwritten`; write the class first); and an ER label or the rest of its
line that opens no statement (`A ||--o{ B : a(b)`, `mermaid/er/relationship`).
These lines are refused too, as Mermaid refuses them, where they read: an
inline link label that no link of its kind ends, on its line or a later one
(`A -- a ==> B` read a thick link labelled `a`, `A -- B` a link;
`mermaid/flowchart/expected-link`), while one a later line ends now reads as
Mermaid reads it (`A -- a` then `--> B` is one link labelled `a`; it read a
link to a node `a`); an ER label, a rest of its line or an entity name that
opens with a keyword of Mermaid's ER lexer (`: one`, `: places many`,
`one ||--o{ B : x`, a line `many`), a label opening with a digit (`: 2nd`),
and an ER name holding a bracket (`a(b)`, `a[b] ||--o{ B : x`;
`mermaid/er/relationship`; quote such a name or label); a bare class name
that opens with a keyword of the class lexer (`class note`, `class _self`,
`mermaid/class/backtick-lead`, which gives the spelling that reads) or holds
an entity code (`class A#59;`, `mermaid/class/semicolon`), a class relation
label holding a `:` (`mermaid/class/relation`; write `#58;`), and an
annotation after a `:::style` (`class A:::c <<x>>`,
`mermaid/class/annotation`); and a `;` before what is no statement in a
sequence `title`, `link`, `links`, `properties` or `details` line
(`title a;b`, `mermaid/sequence/semicolon`). A sequence line's statements
after a `title`, `link` or `links` piece now read (`title: a; A->>B: x` was
dropped whole), and a comment after a `;` ends the line (`A->>B: x;%% c` was
refused). `toMermaid` prints an ER name or label Mermaid reads only quoted in
quotes (`"one"`, `"a(b)"`, `"a,b"`, `"2nd"`), a class name holding a `#` in backticks,
a class relation label's `:` as `#58;`, and a flowchart link with no head
mark at least three long (`---`; a length under three printed `--`).
A flowchart node id reads as Mermaid's lexer joins one: `t:a`, `a-b`, `a.b`,
`a/b`, `-a` and `` `t:a` `` are ids (they were refused, or a line opening with
one read as nothing), so `dag-to-flowchart`'s task ids `t:<id>` print text
that reads back; `A&B` is one id (it was a group of `A` and `B`; write
`A & B`), a class name after `:::` reads the same way (`A:::my-class`), and
these lines are refused, as Mermaid refuses them, where they read:
`A &B`, `A[x]&B`, the runs `A .. B`, `A =- B` and `A .= B`, and a keyword
after an id's first token (`1end --> b`; `mermaid/flowchart/expected-link`).
`toMermaid` prints a state whose id Mermaid's state lexer cannot read (a `-`,
`:`, `{`, blank, `"` or `;` in it, a `#` or `%%` opening it, a keyword's word)
by an alias, `state "run-a" as run_a`, the alias used everywhere else, so
`workflow-to-state`'s `run-<branch>` states print text Mermaid reads (it
printed `ready --> run-a`, which Mermaid refuses) and a `t:a` state prints
(`toMermaid` threw). Read back, such a state's id is the alias and its label
the original name; `state-to-workflow` names it by that label again, so a
workflow printed and read back keeps `run-a`, and the drawing marks it by
that name too (`data-id="run-a"`, its transitions' `data-from`/`data-to`), so
a host that highlights states by name after a text round trip finds them. It does so for any state whose id
is exactly the printer's alias of its label (a hand-written
`state "Long name" as Long_name` is now the workflow state `Long name`, where
it was `Long_name`), unless that name is another state's already. A diagram
whose ids Mermaid reads prints as before.
`toMermaid` prints a flowchart node whose id Mermaid's lexer reads nowhere
the printer writes one (a blank, `;`, `@`, bracket or link run such as `-->`
in it, a keyword such as `end`, `href` or `call` as its first token, a
character past ASCII that is no letter, such as `→`, `٣` or `𐐀`) by an alias,
`a_b[a b]`, the alias used in its links, subgraph lines, `class`, `style`
and `click` (it printed `a b --> Z`, which reads otherwise, or text Mermaid
refuses; the reader refuses such an id as Mermaid does). The alias is the id
with each character that is no letter, ASCII digit or `_` as `_`, with a `_` before or after it where Mermaid would read a
keyword, and `_2`, `_3`, … where that names another node or a subgraph.
`flowchart-to-dag` names such a node by its label again, in its links too, so
a jaren-dag's task names survive `dag-to-flowchart`, `toMermaid` and the way
back, and the drawing marks it by that name (`data-id="a b"`, its links'
`data-from`/`data-to`), so a host that marks a jaren-dag's nodes by name finds
them after a text round trip. Both do so for any node whose id is an alias of
its label (a hand-written `a_b["a b"]` is now the task `a b`, where it was
`a_b`), unless that name is another node's already (or, in the drawing, a
subgraph's) or one Mermaid reads as an id however it stands: words of
letters, ASCII digits and `_` joined by one `-`, `.`, `:` or `/`, no keyword
and no character past U+FFFF in them, so `run_a[run-a]` stays the node `run_a`. A flowchart whose ids Mermaid reads
prints as before. A node label, link label or subgraph title holding an `@`
prints quoted (Mermaid refuses an `@` in an unquoted one), and a quoted label
opening with a backtick that is no markdown string prints that backtick as
`#96;` (Mermaid refuses ``"`x;"``).
The marks Mermaid draws and this renderer read but drew plain are drawn, by
Mermaid's shape class: a sequence participant's `type` as Mermaid's glyph for
it (a boundary, a control and an entity as a circle with a bar, an arrow or a
line above the name, which grows every actor box of that diagram; a database
and a queue as a cylinder, a collection as two boxes), a half head
(`A-|\B`, `A/|-B`, …) as a half triangle or a stroke on Mermaid's side of the
line, a two-way message (`A<<->>B`) with a head at each end, and a
central-connection mark (`A()->>()B`) as a dot on the lifeline where the line
stops; a flowchart node in one of Mermaid's 34 shapes with no bracket form
(`A@{ shape: doc }`, `manual-file`, …) is drawn in that shape (seven of them,
the marks Mermaid draws without a label, at a mark's size and without one),
where it was a rectangle, so its tree's `shape` is Mermaid's short name for
the shape (`doc`, `flip-tri`; it was `rect`) and `toMermaid` prints it as
`A[x]@{ shape: doc }` (it printed `A[x]`). A class relations row whose relation
has a lollipop end (`foo --() bar`) carries `data-lollipop`, so a class `bar`
is not taken as that end: its tooltip no longer lists `foo`, and the row's own
tooltip names the interface. The new marks carry the classes
`mm-actor-shape`, `mm-actor-mark`, `mm-node-detail`, `mm-node-mark` and
`mm-node-bare`, which `styles/mermaid.css` themes. A diagram without these
marks draws as it did.

A sequence `actor` (or `@{ "type": "actor" }`) is drawn as Mermaid's stick
figure above its name, where it drew the participant box, and every actor box
of its diagram grows to hold the figure; a flowchart `fork` stands across the
flow in an `LR` chart, as Mermaid turns it there (in `RL`, `TB` and `BT` it
stays a bar); a `cylinder` (`A[(x)]`) is drawn in Mermaid's outline, its top's
front lip included; a state diagram's end marker is a ring around a filled
dot, as Mermaid draws it (it drew two rings). Every mark this package's own
renderers paint now carries a class `styles/mermaid.css` maps to the theme's
tokens, so a host-linked theme flip repaints all of it (an injected renderer,
such as a pie's, paints its own): a sequence message's line, its open
and cross heads (`mm-arrowhead-line`, which a stick half head now carries
too), a block frame, its tab and its dividers (`mm-block-tab`,
`mm-block-divider`), a flowchart link's circle (`mm-arrowhead`) and cross
heads, a subroutine's inner lines (`mm-node-detail`, in an author's stroke
where a style gives one, as Mermaid draws them), a subgraph title, a class or
ER panel, its rules and its text (`mm-panel-rule`, `mm-text`) and the
placeholder of a type this renderer does not draw (`mm-placeholder`). A
state's start and end dots carry `mm-node-mark`, and a double circle's inner
ring `mm-node-ring`, beside `mm-node-shape`, so the stylesheet no longer
repaints them in the node fill; an invisible link
(`~~~`) carries `mm-edge-hidden`, so the stylesheet no longer draws it. These
diagrams' SVG changes by those classes; their drawing changes only where this
paragraph says so.

A state diagram's `;` reads as Mermaid reads it: it ends no statement, and a
name holds it wherever it stands, so `A --> B; C` is a transition to the
state `B;` and a state `C` (it read `A --> B` and `C`), `D --> E;` goes to
`E;`, and `;`, `;a` and `a; --> b` read where they were refused. A label, a
description and a one-line note's text still end at a `;`, and the `;` and
what follows now read on as states (`A --> B : x;` declares a state `;`,
`A --> B : x;y` a state `;y`, which read `y`), as they do after a composite's
`}`, after `end note` (`end note;` was refused as a note never closed), after
`state X <<fork>>` and after `hide empty description`; `A:::c;` reads, where
it was refused, and `A --> B :;` is refused, where it read. `toMermaid`
prints every `;` of a transition label as `#59;`, where it printed one only
where the line would have split.

A class or an ER diagram is drawn as a diagram, its relations edges between
its boxes (MERMAID-FORMAT §6), where it was a grid of boxes over a list of
its relations: that list is the drawing's `<desc>` now. The markers are the
ones it had — a box's `data-id`, a relation's `data-edge`, `data-from`,
`data-to` and `data-lollipop` — and a relation's label is its
`mm-edge-label`; the crow's feet, hollow ends, cardinalities and interfaces
carry the classes `mm-arrowhead-line`, `mm-end-hollow`, `mm-cardinality` and
`mm-interface`, which `styles/mermaid.css` themes. `toLayout()` of such a
diagram is its scene, where it was none. A `direction LR` line (`TB`, `BT`,
`RL`) in a class, ER or state diagram turns its drawing, and its tree carries
it as `direction`; it was read and dropped. A chart with a cycle starts at
its first node (`A --> B --> A` draws `A` above `B`), where the cycle's
first node stood below the rest and the first rank was empty. A link to a
subgraph, or from one, ends at its frame, as in Mermaid, where it joined a
second box named after the subgraph; a subgraph in another is drawn inside its
frame; and no frame reaches over another or over a node outside it
(MERMAID-FORMAT §6). A composite state is drawn as such a frame, its own
`[*]` a start and an end in it, where it was a box beside its members and
every `[*]` one dot. The frame of a composite state, and of a subgraph a link
names, is a node of that id (`mm-cluster mm-node`, `data-id`). A class
diagram's namespaces are read, drawn as frames, and its notes as boxes
(`mm-note`, the line to a note's class `mm-note-line`): its tree carries
`namespaces`, `notes` and a class's `namespace` where it has any, and
`toMermaid` prints them, where they were read and dropped; a class on the
line of its namespace's `{` or `}` is read (`namespace N { class A }` read
none, and `class A }` a class `A}`). A state diagram's note beside a state is
drawn too, its tree carries `notes` where it has any, and it declares the
state it names, as in Mermaid; it was read and dropped. A timeline and a
journey are read into sections of periods or tasks, and a mindmap into its
nodes, and drawn, their trees no longer the `lines` of their source; a line
of no form is refused, as Mermaid refuses it, where a placeholder took any. And a namespace's name is refused as a
class statement's is (`namespace note {`), as Mermaid refuses it.

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.mermaid-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/mermaid` | JavaScript | declared |
| `@jarenjs/mermaid/component` | JavaScript | declared |
| `@jarenjs/mermaid/styles` | JavaScript | declared |
| `@jarenjs/mermaid/interactive` | JavaScript | declared |
| `@jarenjs/mermaid/tooltips` | JavaScript | declared |
| `@jarenjs/mermaid/plugin` | JavaScript | declared |
| `@jarenjs/mermaid/theme` | JavaScript | declared |
| `@jarenjs/mermaid/styles/mermaid.css` | asset | — |
| `@jarenjs/mermaid/schemas/jaren-mermaid-ast.schema.json` | schema | — |
| `@jarenjs/mermaid/schemas/jaren-workflow.schema.json` | schema | — |
| `@jarenjs/mermaid/stylesheets/dag-to-flowchart.jslt.json` | asset | — |
| `@jarenjs/mermaid/stylesheets/flowchart-to-dag.jslt.json` | asset | — |
| `@jarenjs/mermaid/stylesheets/state-to-statechart.jslt.json` | asset | — |
| `@jarenjs/mermaid/stylesheets/state-to-workflow.jslt.json` | asset | — |
| `@jarenjs/mermaid/stylesheets/statechart-to-state.jslt.json` | asset | — |
| `@jarenjs/mermaid/stylesheets/workflow-to-state.jslt.json` | asset | — |
| `@jarenjs/mermaid/package.json` | metadata | — |
<!--/fact-->
