# @jarenjs/mermaid Architecture

How the headless Mermaid engine is put together, and where its speed
comes from. The user-facing story is the [README](README.md); the
normative contracts are [MERMAID-FORMAT.md](docs/MERMAID-FORMAT.md) and
the AST schema. The design mirrors [`@jarenjs/md`](../md/ARCHITECTURE.md)
deliberately.

## Engine and component (the two layers)

| | Engine (part one) | Visual component (part two) |
|---|---|---|
| Entry points | `@jarenjs/mermaid`, `@jarenjs/mermaid/plugin`, `@jarenjs/mermaid/theme` | `@jarenjs/mermaid/component`, `@jarenjs/mermaid/styles/mermaid.css` |
| Source | `src/*.js`, `src/parser/`, `src/layout/`, `src/render/` | `src/component/`, `styles/` |
| Job | text ⇄ AST ⇄ vnode **values**; parse, layout, render, print | package those values for a rendering **host** |
| Knows about | `@jarenjs/core` + `@jarenjs/view` (shared SVG builders in `@jarenjs/view/helpers`, `hashContent` from core) | the engine, plus `@jarenjs/app`'s viewModel/effect shapes |
| Ships CSS | no | yes (`styles/mermaid.css`) |
| State | none — pure functions over data | memoization caches |

The dependency arrow points **one way**. The engine never imports the
component, `@jarenjs/app`, the DOM, `@jarenjs/md` or `@jarenjs/charts` — so
it runs in a worker, an edge runtime or a build step. No component imports
another: the **host** composes them, handing the Markdown plugin to md and
charts' pie renderer to mermaid:

```mermaid
flowchart LR
  host["a host (the website)"] --> md["@jarenjs/md"]
  host --> plugin["@jarenjs/mermaid/plugin"]
  host --> adapter["@jarenjs/charts/transforms/mermaid-adapter"]
  plugin --> engine["@jarenjs/mermaid (engine)"]
  component["@jarenjs/mermaid/component"] --> engine
  engine --> view["@jarenjs/view"]
  adapter --> view
```

`@jarenjs/mermaid/plugin` returns a self-frozen `MdPlugin`-shaped object
**without** importing anything of md; mermaid stays opt-in (not in md's
`DEFAULT_PLUGINS`). A pie is drawn by `options.renderers.pie`
(MERMAID-FORMAT §4.5), which the host takes from charts.

## Overview — parse once, then specialized closures

Block diagrams have a recursive, geometry-free rectangular AST and a bottom-up
grid layout (`parser/block.js`, `layout/block.js`). The existing graph renderer
draws its container frames and leaves. `label-text.js` owns the explicit legacy
line-break interpretation and the font advance contract; flowchart, state,
sequence and block sizing use it before drawing. Both SVG and HTML graph labels
consume the positioned scene's measured lines.

```mermaid
flowchart TD
  S[source] --> C[parser/config: frontmatter + init]
  C --> P[parser: char-code recursive descent]
  P --> D[DiagramDocument<br/>geometry-free AST]
  D --> L[layout: dagre-lite + headless metrics]
  L --> R[render: PositionedDiagram to SVG vnode]
  D --> T[to-mermaid: canonical printer]
```

Everything right of the parse is a compiled projection specialized per
diagram type. `compileMermaid` caches `toVnode`/`toSvgString`/`toText`
so each computes at most once.

## Module map

| Path | Role |
|------|------|
| `src/parser/config.js` | `---` front-matter + `%%{init}%%` → `config` (built-in YAML subset; md parser injectable); a top-level front-matter `displayMode` becomes `config.gantt.displayMode`; `readMermaidSource` keeps every source line in its place (a stripped one as `null`), so every parser's line number is the source's |
| `src/parser/{flowchart,sequence,class,er,state,gantt,pie,timeline,mindmap}.js` | char-code recursive descent; module-const sticky regexes; `failWith(msgid, params, line)` (the English `message` plus its catalog id) |
| `src/parser/gantt-grammar.js` | the three Gantt token grammars (dayjs `dateFormat`, strftime `axisFormat`, `tickInterval`/duration) adapted onto the core LDML vocabulary — never a string replace; a `dateFormat` that is one epoch token (`X`, `x`) adapts to an instant reader instead; the axis labeller compiles each strftime specifier on its own and computes the four LDML has no token for (`%G`, `%g`, `%Q`, `%s`) from the tick's instant |
| `src/parser/click.js` | the `click` statement as a single linear scan, and its canonical printing: the Gantt grammar (`href "url"`, `call name(args)`) and the flowchart and class one (one link or call, the author's tooltip text, a link target); a call is recorded as data and never bound, a link is vetted by the layout, a tooltip is text |
| `src/gantt-calendar.js` | the `excludes`/`includes` working calendar over `@jarenjs/core/series` intervals, beside the day-by-day oracle it is differential-tested against |
| `src/parser/index.js` | detect type on the first non-config line, dispatch, assemble the envelope |
| `src/ast.js` | monomorphic node constructors + `walkSequence` |
| `src/to-mermaid.js` | canonical AST → text printer (round-trip fixed point) |
| `src/label-text.js` | the one reading of a diagram's text — line breaks (`\n`, `<br>`), markdown strings (`` `…` ``: bold and italic runs, flowchart and state labels only), Mermaid's entity codes, decimal and named (the table from `@jarenjs/core/text/entities`), decoded last so a code is always text — that every layout measures and every renderer draws, and `textBlock`, which draws plain lines |
| `src/layout/{flowchart,sequence,state,structure,gantt,timeline,mindmap}.js` | pure, deterministic `PositionedDiagram` scene graphs; the Gantt one takes its tick boundaries from `@jarenjs/core/dates`, so a timeline needs no dependency on the chart component, and gives a row the `click` link that passes `sanitizeHref`; it also reads the config's `gantt.topAxis` (or a `topAxis` header line) and `gantt.displayMode: compact` (the latter packs a section's rows first-fit) |
| `@jarenjs/view/helpers` | shared tagged-array SVG vnode builders over `h()`; `measureText`/`textWidth` from a precomputed advance-width table (no `getBBox`); the `sanitizeHref`/`sanitizeUrl` URL policies (the engine imports them, no local copy) |
| `src/render/{flowchart,sequence,structure,gantt,timeline,misc,error}.js` | specialized `PositionedDiagram → vnode` closures + the error box |
| `src/render/marks.js` | the one node and edge marker contract every renderer writes (`mm-node` + `data-id`, `mm-edge` + `data-edge`/`data-from`/`data-to`, a class relation's lollipop end as `data-lollipop`, a click tooltip as the node's `<desc>`); it imports nothing, so no renderer reaches another through it |
| `src/theme.js` | `--mm-*` token tables resolved through the shared `@jarenjs/view/helpers` `resolveTheme` (concrete colors **and** CSS variables) |
| `src/plugin.js` | the self-frozen Markdown plugin + `refreshMermaidFence` |
| `src/component/index.js` | `createMermaidComponent` (memoized `view()`, app effects, no-op hydrate) |

## Structural sharing, end to end

The same design as the view/app stack makes the *re-render* path
O(change):

1. **The AST is share-friendly** — plain JSON, fresh per parse, never
   mutated, so JSLT's copy-on-write keeps unchanged subtrees
   reference-equal.
2. **The vnode is memoized per compiled document** — same source → same
   vnode reference, which the view patcher skips in O(1) (VIEW-FORMAT
   §5.1).
3. **Vnodes carry content-hash keys** — `hashContent` (the suite's single
   copy, from `@jarenjs/core`) keys the root and reused sub-scenes, so the
   keyed patcher moves rather than rebuilds.

## Layout & metrics

Text is measured with a per-codepoint advance-width table for a default
sans-serif at unit em — an approximation, single-pass, no allocation, no
DOM. Flowchart layout is a compact dagre-lite: longest-path rank
assignment, a waypoint in every rank an edge spans, barycenter sweeps that
reorder a rank only where that removes edge crossings, banded coordinate
assignment (in a chart with waypoints, each node then set under the nodes
that feed it), border-clipped edges (straight between neighbouring ranks,
a polyline through the waypoints past them, so no edge runs through a node
between; a pair of edges each way drawn side by side; a self-loop as a
small arc). A chart whose edge labels overlap, or two of whose edges run
on one line, is laid out a second time with the labels of each gap
between ranks in rows across it, each centred on its own edge, the gap
deepened to hold them, and the edge ends at every shared side spread; the
second layout is kept only where it is less crowded, so any other chart
lays out exactly as before. Sequence layout resolves lifelines (each
actor one gap past the last, or further where a message, a self-message or
a side note between two lifelines needs the room for its text),
message y-advance, activation bars, notes and nested block frames. All
pure and deterministic, so golden-JSON tests review any geometry drift.
HTML labels (`htmlLabels`) are measured the same way: a line wider than
the wrapping width wraps at its spaces in the layout, and the renderer
prints exactly those lines, so SSR needs no DOM to size them.

## SVG vnodes, not innerHTML

This engine emits **tagged-array vnodes** rooted at `['svg', …]`;
the view patcher
creates the subtree in the SVG namespace (an HTML label's `foreignObject`
content in the HTML one) and escapes text and attributes. That inherits, for free: O(change) diffing, keyed
reconciliation, SSR via `renderToString`, and CSP-safety. `render` is
synchronous and complete, so a Markdown document with a `mermaid` fence
renders to a full SVG string through SSR with **no browser** — a
capability real Mermaid lacks. The component's `hydrate` is therefore a
no-op; pan, zoom and touch are the opt-in `mermaidPlugin({ interactive: true })`
hydrate and tooltips the opt-in `mermaidPlugin({ tooltips: true })`
one, each attaching to the finished SVG from its own module; the tooltip one
reads only the markers the renderers write (`render/marks.js`; a render for
tooltips also keeps, in a `<desc>`, the whole text of a label the drawing
cuts or merges), so it imports no renderer.

## Known limits (v0.1)

- Labels are SVG `<text>` unless the host passes `htmlLabels: true` (a
  diagram's config can turn HTML labels off, never on); HTML labels are
  sized and wrapped by the advance table, not by the host's font, and
  `safe: true` keeps them SVG text for the view safe policy, which drops
  `foreignObject` (MERMAID-FORMAT §3, §6–7).
- Markdown strings draw bold and italic only (MERMAID-FORMAT §4.1). See
  ROADMAP.
- Pixel parity with browser-Mermaid is a non-goal; layout is a
  deterministic approximation.
- A class or ER diagram is laid out by the flowchart engine over boxes of
  its own (`src/layout/structure.js`). Secondary types render a labeled
  placeholder.
- A Gantt has no `todayMarker` and no undated first task: nothing in
  this suite reads a clock, so both are refused rather than answered
  from the machine's date (MERMAID-FORMAT §4.4).
- Mermaid draws no 3D, so it does not adopt the `mat4` and projection kernel of `@jarenjs/core/math`; that changes only if a diagram type needs depth.
