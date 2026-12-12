# The Jaren Mermaid Format

**Version 0.1 — Specification**

Module: `@jarenjs/mermaid`. This document is the normative contract for
the `DiagramDocument` — the JSON vocabulary a Mermaid diagram parses into
— and the bidirectional round-trip between Mermaid text and that AST. It
plays the role for diagrams that [MD-FORMAT](../../md/docs/MD-FORMAT.md)
plays for Markdown.

## 1. Introduction

### 1.1 What this format is

`@jarenjs/mermaid` parses Mermaid diagram source into a plain-JSON,
**geometry-free** AST wrapped in a `DiagramDocument` envelope. The AST
carries the diagram's *meaning* — a directed graph, an ordered
interaction, a finite state machine — and no coordinates: layout is a
separate, later pass. This makes the AST a faithful, lossless,
schema-validated semantic model that other engines project via JSLT, and
a fixed point of the canonical printer `toMermaid`.

### 1.2 Non-goals (v0.1)

Pixel-identity with browser-Mermaid is an explicit **non-goal**. Labels
are SVG `<text>` (Mermaid `htmlLabels: false` semantics) unless the host
enables HTML labels for flowchart and state diagrams (§3, §7) — the
reverse of Mermaid's default, which is HTML. Layout is a deterministic
approximation over a headless text-metrics table (no `getBBox`), for HTML
labels too. See §6.

## 2. The DiagramDocument envelope

Every parse returns a fresh, never-mutated object:

```jsonc
{ "$mermaid": "0.1",
  "diagram": "flowchart",
  "config":  { "theme": "default", "flowchart": { "curve": "basis" } },
  "ast":     { "...type-specific, monomorphic, geometry-free..." },
  "meta":    { "hash": "8k41x2", "direction": "TD", "title": null } }
```

| Field | Meaning |
|-------|---------|
| `$mermaid` | format version (`"0.1"`) |
| `diagram` | canonical type: `flowchart`, `sequence`, `class`, `er`, `state`, `gantt`, `pie`, `block`, `timeline`, `journey`, `mindmap`, `gitGraph`, or a secondary type name |
| `config` | plain-JSON config from front-matter + `%%{init}%%` (§3) |
| `ast` | the type-specific AST (§4) |
| `meta.hash` | `hashContent(source)` — FNV-1a 32-bit, base-36; the identity key across the suite |
| `meta.direction` | flowchart direction, else `null` |
| `meta.title` | front-matter `title`, else `null` |

## 3. Config

Two sources merge into `config` (plain JSON), in source order:

1. A leading `---` front-matter block (a YAML subset): `title` lifts to
   `meta.title`, `config:` merges into `config`, and a top-level
   `displayMode:` is copied to `config.gantt.displayMode` after that merge,
   so it wins over a `displayMode` written under `config:` (Mermaid's
   shorthand for the compact Gantt, §4.4). The value is kept as its text
   and an empty or false one writes nothing. This happens for every diagram
   type, as in Mermaid, so `toMermaid` writes the member back in the `init`
   header it prints for the config.
2. `%%{init: { … }}%%` directives (relaxed JSON: single quotes and bare
   keys tolerated).

Whole-line `%%` comments are stripped. A line keeps its number through
all three: a `MermaidParseError`'s `line`, and a gantt task's, is the line in
the source, the front-matter, `init` directives and comment lines counted.
The **raw source is never
consumed** — it stays in the Markdown fence `value`, so `toMarkdown`
round-trips byte-for-byte while a node is untransformed (§5).

The engine may not statically import `@jarenjs/md`; a host with the md
frontmatter parser can inject it via `parseMermaidConfig(source, {
parseFrontmatter })`, otherwise the built-in YAML subset is used.

**HTML labels are the host's to enable.** A flowchart or state diagram
draws its labels as HTML (§7) only when the host passes `htmlLabels: true`
in the render options (`renderMermaid`, `diagramToVnode`, `compileMermaid`,
`layoutDiagram`, `createMermaidRenderer`, `mermaidPlugin`,
`createMermaidComponent`). A diagram's own `htmlLabels` cannot turn them
on, so no author's directive can blank the labels on a host that renders
through the `@jarenjs/view` safe policy (§7); it can turn them off, as
Mermaid's directive overrides its site config: `htmlLabels` (or the older
`flowchart.htmlLabels`; the root one wins when both are written) reading
`false`, `"false"`, `"null"` or `"0"` keeps SVG text. `safe: true` keeps
SVG text whatever either says. `flowchart.wrappingWidth`, a positive number
of px (default 200, Mermaid's), is where an HTML label line wraps (§6).
Every other diagram type ignores all three. Like every config member, the
diagram's stay in `config` and `toMermaid` prints them back.

**Only theme tokens reach the theme.** With no `theme` render option, a
config `theme` that is a name picks that theme; otherwise the config
members named like a theme token (`nodeFill`, `nodeText`, …, the keys of
`THEMES.default`) override it, and no other member does — Mermaid's
`themeVariables` names (`primaryColor`, …) are not this engine's tokens and
are ignored. Every override value, a host's included, becomes one
`--mm-*` custom-property value on the root's inline style, so a value that
could end that declaration or open another (`;`, `{`, `}`, `<`, a
backslash, a line break, `/*`, an unclosed quote, a `(` or `[` that does not
close in order, which opens a block no `;` ends) or is neither a string
nor a finite number is dropped and the theme keeps its own value. A config
token holding a `url()` other than a same-document `url(#id)` is dropped
too, under every render option, as a `style` statement's remote `url()` is;
a host's own `theme` option may name one.

## 4. The AST vocabulary

Every node is born from a constructor in `src/ast.js` with a fixed
member order (monomorphic; the structural hash is deterministic).

### 4.1 flowchart

```
{ direction, nodes[], edges[], subgraphs[], classDefs[], classes[], styles[], clicks[] }
```

| Shape | Members |
|-------|---------|
| node | `{ id, label, shape }` — shape ∈ rect, round, stadium, subroutine, cylinder, circle, doublecircle, diamond, hexagon, parallelogram, parallelogram_alt, trapezoid, trapezoid_alt, asymmetric (the bracket forms), or one of Mermaid's 34 shapes only `@{ shape: … }` names, by Mermaid's short name: datastore, bang, cloud, text, notch-rect, lin-rect, sm-circ, fr-circ, fork, hourglass, brace, brace-r, braces, bolt, doc, delay, h-cyl, lin-cyl, curv-trap, div-rect, tri, win-pane, f-circ, notch-pent, flip-tri, sl-rect, docs, st-rect, bow-rect, cross-circ, tag-doc, tag-rect, flag, lin-doc |
| edge | `{ from, to, stroke, head, tail, length, label }` — stroke ∈ solid/thick/dotted/invisible (`~~~`, which places its ends and draws no line); head/tail ∈ none/arrow/circle/cross (`A o--o B`, `A x--x B`); `length` preserved so the printer is a fixed point (a `-` or `=` run with no head mark prints at least three long, `---`, `===`, as Mermaid reads a link: `--` and `==` alone open an inline label) |
| subgraph | `{ id, label, direction, nodes[] }` — `nodes[]` holds its member nodes' ids and the id of each subgraph nested in it, as Mermaid lists them; a subgraph titled with no id of its own (`subgraph "…"`, `subgraph Title`) is named by the title (a quoted markdown title without its backticks), or, when the title holds a blank, `subGraph0`, `subGraph1`, … in the order subgraphs close, as Mermaid names it |
| classDef / class / style | `{ name, styles }` / `{ node, name }` / `{ node, styles }` |
| click | `{ ids[], href, target, call, tooltip }` — one action: `href` (a link, never drawn) or `call` (`{ name, args[] }`, recorded and never run); `target` ∈ `_self`/`_blank`/`_parent`/`_top` after a link, else null; `tooltip` the author's text, else null |

`clicks` holds the `click` statements in source order, in the forms Mermaid's
flowchart grammar reads: `click A "url"` or `click A href "url"`, each with an
optional tooltip string and then an optional target, and `click A callback` or
`click A call callback(args)`, each with an optional tooltip string. A bare
callback reads as a `call` with no arguments, which is how Mermaid runs it,
and `toMermaid` prints a link with `href` and a callback with `call`. A line
that starts with `click ` and is none of these forms stays parse-accepted and
out of the tree, as every click line was before they were read; a tree written
before then lacks the member and reads as no clicks. A click's tooltip is what
a hydrated diagram shows for its node (§7), as text, its entity codes decoded
as Mermaid shows them (`"a#34;b"` shows `a"b`); `toMermaid` prints a `"` in a
tooltip as `#34;`, which Mermaid reads inside the quotes.

A flowchart declares at most 10,000 edges, counting the pairs a `&` group
expands to; a source that names more is a `MermaidParseError` on the line that
crosses the bound.

A node `id` is what Mermaid's lexer joins into one with no blank between:
runs of letters, digits and `!"#$%&'*+.`?\_/`, a `-` in such a run unless a
`>`, `-` or `.` follows it, a `:` (but `:::`, which names the node's class),
`,`, `*`, `&`, `#`, a lone `-`, digits and letters past ASCII (`é`, `タ`),
the letters of Mermaid's own table, an older Unicode's, in the Basic
Multilingual Plane (`MERMAID_LETTERS`, which also holds U+1885 and U+1886). A
character past ASCII that is no letter of that table (a digit such as `٣`, a
mark, a symbol such as `→`, a wide blank, a letter newer than the table such
as `ՠ`, anything past U+FFFF such as `𐐀`) ends the id, and what follows is
refused as no link, as Mermaid refuses it; a statement that opens with what
no id holds is refused, naming the character (`→ --> b`, `ՠ`,
`mermaid/flowchart/no-node`), where it read nothing. So `t:a`, `a-b`,
`a.b`, `a/b`, `a&b`, `-a`, `:a`, `b'` and `` `t:a` `` are ids, as in Mermaid,
and the same reading gives the class name after `:::` (`A:::my-class`). Where
a token of an id would start, Mermaid's lexer tries a link first, so an id
ends there: `A-->B`, `a-b-->c`, `A.B-->C`, `A-.->B` and `A--text-->B` are
links from `A`, `a-b` and `A.B`, `a:-->b` a link from `a:`, `1x-->b` a link
from `1` with a cross at its tail (where an id starts, a lone tail mark's
letter is the link's: `x-->y` opens with a link, as below); a keyword
there (`a:end`, `1end`), a `"`, an entity code (`t#58;a`, whose `;` then
separates nothing) and any other character (`=`, `@`, `~`, `^`, `<`, `>`, `|`,
a blank) end it too, and what follows is refused as no link. A `&` joins a
group only with blanks on both sides (`A & B`; `A&B` is one id, `A &B` and
`A[x]&B` are refused, as Mermaid refuses them). A chain of nodes reads on
across lines, as Mermaid reads it: a line that opens with a link goes on from
the last node group of the chain that ended the line before it, blank and
comment lines between (`A --> B`, then `--> C`, is `B --> C` too; a tail
mark's letter there is the link's, `o--o C`), and a link that ends a line
links to the next line's first node (`A -->`, then `B`). A line that opens
with a link where no chain ended the line before (none, a `;` after it, a
keyword line, a subgraph's `end`) is refused
(`mermaid/flowchart/link-first`), and so is a link with a `|…|` label at a
line's end (`A -->|x|`, then `B`), as Mermaid refuses both. A lone `x` or `o`
right before a link's run is that link's mark wherever a node is due, as
Mermaid's lexer reads it, so no node starts there: `x-->y` opens with a link
(refused where no chain goes on to it), and `a --> x-->y` and `a & x-->y` are
refused (`mermaid/flowchart/expected-node`); `x --> y`, `xo-->y` and
`x[t]-->y` read the node `x`, `xo`. A plain link is one of
Mermaid's link runs — a `-` or `=` run of two or more before one more of its
kind or a head mark, or a dotted run ended by a `-` — so `A .. B`, `A =- B`
and `A .= B` are refused, as Mermaid refuses them. A keyword where an id
would start is refused, naming the word (`mermaid/flowchart/keyword-id`):
`end`, `style`, `class`, `classDef`, `linkStyle`, `subgraph`, `graph`,
`flowchart`, `interpolate`, `swimlane-beta`, `_self`, `_blank`, `_parent` and
`_top` before no ASCII letter, digit or `_` (`end:t`, `end-t`, `endé`;
`endx` is an id), `href`, `call` and `click` before a blank or the line's end
(`href:t`, and `href;` that a `;` ends, are ids), and `accTitle:`,
`accDescr:` and `accDescr{`; a keyword in another case is an id (`End`). A
line that opens with `accTitle:` or `accDescr:`, or an `accDescr { … }`
block, is an accessible title or description, read whole and set aside
(`accTitle: a -- b` holds no link). What a `style`, `class`, `classDef` or
`linkStyle` statement names (its id, ids, class or link number) holding a
link's run (`--`, `-.`, `->`, `==`, `~~~`) is refused, as Mermaid reads a link
there (`style --> z`, `class a,--b c`, `mermaid/flowchart/link-in-statement`);
a lone `-` is an id's character (`style -a fill:red`). `toMermaid` prints an id Mermaid reads as
it stands, and any other by an alias with the id as its label (the README's
*Design notes*), so every tree prints text that reads back.

**Label text.** A node, edge or subgraph label holds its text without the
quotes around it, with `<br>` (`<br/>`, `<br />`) read as a newline — the
pipe form `A -->|"x"| B` and the inline form `A -- "x" --> B` alike, as
Mermaid reads both. A quoted label is one unit, so its delimiters are text:
`A["arr[0]"]` reads `arr[0]`, `A -->|"x|y"| B` reads `x|y` and
`A -- "a --> b" --> B` is one edge labelled `a --> b`. An inline label opens at
`--`, `==` or `-.` where no link Mermaid's lexer reads whole stands (`---`,
`-->`, `--x`, `--o`, `===`, `==>`, `-.-`, `-.->`), as Mermaid opens edge text,
so `A --- B --> C` is two links; its text runs to the first link of the opening run's kind, as
Mermaid lexes it (`--` text ends at `---`, `-->`, `--x`, `--o` or a longer
run, `==` text at `===`, `==>`, …, `-.` text at `.-`, `.->`, `-.-`, …), a blank
before that link or not (`A -- a--> B`), a mark before its run the link's
(`A -- fox--> B` is labelled `fo`, as in Mermaid). A run in the text that ends
no link of its kind — a `--` in `--` text, any `=` in `==` text, any `.` in
`-.` text — is refused, as Mermaid refuses it (`A -- a -- b --> B`,
`A == a=b ==> B`, `mermaid/flowchart/link-in-link-label`), and `'…'` is no
quoting there either: `A -- 'a -- b' --> B` is refused, and
`A -- 'a --> b' --> B` is a link labelled `'a` to a node `b'`, as in Mermaid.
Text that no link of its kind ends on its line runs on over the lines after
it, line breaks and all, to the line whose link of its kind ends it, as
Mermaid lexes it (`A -- a` and then `--> B` is one link labelled `a`; `A -- a`
and then `B --> C` is a link to `C` labelled `a`, a line break, `B`); text no
later line ends either is refused, as Mermaid refuses it, at the line that
opens it (`A -- a ==> B`, `A -- B`, `A == B`, `A -. B`, `A -- |x| B`,
`A -- "a" ==> B`: `mermaid/flowchart/expected-link`, what follows the node
being no link). An inline label opens with no blank too (`A--yes-->B`,
`A==t==>B`) and with a tail mark (`A x-- a --> B`), unless the run reads as a
link whole: `A--oops-->B` is a link `--o` (a circle head) to a node `ops`, as
in Mermaid. A pipe label may follow its link after blanks (`A --> |text| B`). An
edge id before a link (`A e1@--> B`) is read and not kept, and an `e1@{ … }`
statement naming an edge id is skipped. A node's `A@{ shape: …, label: … }`
metadata sets its label (an empty one leaves the id) and its shape, by
Mermaid's name for it or an alias (`diam`, `cyl`, `lean-r`, `fr-rect`, …),
as the statement written later does with brackets (`A["x"]@{ shape: diamond }`
is a diamond `x`); a shape with no bracket form is named by Mermaid's short
name, whichever alias wrote it (`manual-file` is `flip-tri`, `document` is
`doc`), and `toMermaid` prints it as the metadata after the label in brackets
(`A[x]@{ shape: doc }`, or `A@{ shape: doc }` where the label is the id); a
name Mermaid has not is refused, as Mermaid refuses it
(`mermaid/flowchart/unknown-shape`; a shape name is lowercase, with no `_`),
one Mermaid has and this tree draws no shape for (`state`, `choice`, `note`,
`icon`, `anchor`) is a `rect`, and the metadata's other entries are not
kept. The renderer draws each of these in
Mermaid's shape class (a document's wave, a card's cut corner, a cylinder on
its side, …), and the seven Mermaid draws as a mark without its label
(`sm-circ`, `f-circ`, `fr-circ`, `fork`, `hourglass`, `bolt`, `cross-circ`)
at a mark's size and without it; a `fork` stands across the flow in an `LR`
chart, the one direction Mermaid turns it in (in `RL`, `TB` and `BT` it is a
bar). A `cylinder` (`A[(x)]`) is drawn in Mermaid's outline: the whole top
ellipse, its front lip included, as the participant `database` is. A quoted
label may run over lines, as Mermaid reads it: a line holding an odd number
of `"` that does not read on its own reads on to the line that closes the
quote, each line trimmed and joined at a line break (`` n["`Line1
Line 2`"] ``), in a node, an edge label or a subgraph title whose quote opens
it (`subgraph s ["…`); a quote no line closes is refused at its line (`A["x]`,
`mermaid/flowchart/quote-unclosed`), as Mermaid refuses it. A label that opens
with a `"` reads as Mermaid reads it: each `"…"` runs to the next `"` wherever
it stands, past brackets and links (`A["x] --> B[y"]` is one node labelled
`x] --> B[y`), and the text after a quoted unit joins it (`A["x"y]` is `xy`).
A `"` outside the quoted unit a label opens with (in a label that opens with
no quote, or a second quoted unit: `A["a"b"c"]`) is refused, as Mermaid
refuses it: in a node (`A[He said "hi]`, `mermaid/flowchart/quote-in-label`), a
link (`A -->|a"b| B`, `A -- a"b --> B`, `mermaid/flowchart/quote-in-link-label`)
and a bracketed subgraph title (`subgraph s [say "x"]`,
`mermaid/flowchart/quote-in-title`); write the quote as `#quot;` or quote the
whole label. A bare title (and the id before a bracketed one) reads as
Mermaid's lexer reads it: a `"` that starts one of its words opens a string
the next `"` closes, which only the first word may be (`subgraph "a"b` is
titled and named `ab`, `subgraph "a" b` is `a b`), an empty `""` is no word
(`subgraph s ""` is titled `s`), and a `"` inside a word is text
(`subgraph a"b`, `subgraph -"x"`); a string after the first word, or one no
`"` closes, is refused (`subgraph a "b" c`, `subgraph 6" pipes`, where `6` is a
number and the quote opens a string, `mermaid/flowchart/quote-in-title`).
`'…'` is no quoting to Mermaid: its quotes are the label's text (`A['x']` is
`'x'`, in nodes, links and titles alike), a `"` inside it is refused
(`A['He said "Hi"']`), and a closer inside it closes the label (`A['a]b']` is
refused, as text after a node). An
empty `""` in a node or link label, or a bracketed title, that opens with no
quote is dropped, as Mermaid drops it (`A[a""b]` is `ab`). A node or link
label with nothing in it but such pairs is refused, as Mermaid refuses it
(`A[]`, `A[""]`, `A()`, `mermaid/flowchart/empty-label`; `A -->|| B`,
`A -- "" --> B`, `mermaid/flowchart/empty-link-label`), and a blank reads as
an empty label (`A[ ]`, `A -->| | B`), which is how `toMermaid` prints one. A
bracket (`(`, `)`, `[`, `]`, `{`, `}`) in a pipe-form link label or a subgraph
title that is not quoted is refused, as Mermaid refuses it
(`A -->|x(y)| B`, `mermaid/flowchart/bracket-in-link-label`;
`subgraph s [Core (x)]`, `subgraph a(b)`, `mermaid/flowchart/bracket-in-title`);
quoted it reads, and so does the inline form (`A -- x(y) --> B`). So is a
bracket, `<`, `>` or `|` in the id before a bracketed title
(`subgraph a(b) [t]`, `mermaid/flowchart/bracket-in-subgraph-id`); a quoted id
reads (`subgraph "a(b)" [t]` is the id `a(b)`), which is how `toMermaid`
prints such an id. `subgraph` opens a subgraph
only as a word of its own: `subgraph1 --> B` links a node `subgraph1`, as in
Mermaid; a bare `subgraph` (at most one blank after the keyword, on a line of
its own or ending one after a `;`) is
refused, as Mermaid refuses it (`mermaid/flowchart/subgraph-unnamed`), and two
blanks or more open an untitled subgraph, as in Mermaid. An empty bracketed
title (`subgraph s []`, `subgraph s [""]`) and a `subgraph ""` line with
nothing after it are refused, as Mermaid refuses them
(`mermaid/flowchart/subgraph-empty-title`); `subgraph s [ ]` reads with an empty
title, and `subgraph "" ` (a blank after it) as an untitled subgraph, as in
Mermaid. A subgraph no `end` closes is refused at the line that opens it, as
Mermaid refuses it (`mermaid/flowchart/subgraph-unclosed`). A subgraph opened
inside another is a member of it, and `toMermaid` prints it inside that one. Text after a node where a link belongs
(`A --> B garbage`) is refused, as Mermaid refuses it. A `;` separates statements outside every label, where the
statement reader finds labels (a quote counts only where it opens one, so the
apostrophe in `A[it's] --> B; C --> D` is text and the `;` separates), and a `;`
inside a label, a node's `@{ … }` metadata or a quoted string is text, quoted
or not (`A[a;b]`, `A --> B; click B "https://e.com/?a=1;b=2"`), as is a link
run in metadata (`A@{ shape: rect, label: a -- b }; C --> D`); a statement after a `;` may be
a keyword's (`A --> B; style A fill:#f00`, and `; end` ends the open subgraph,
a parse error with none open). The tree keeps everything else as written; one reading
of it (`src/label-text.js`), shared by the layout and both label renderers,
decides how it is drawn, and a state diagram's labels are read the same way
(a transition or description keeps its `<br/>` in the tree and breaks there):

- **Lines** break at a newline and at `<br>`.
- **Markdown strings.** A label wrapped in backticks — Mermaid's
  `` A["`**bold** and *italic*`"] ``, its lines broken by newlines — draws `**…**`/`__…__` bold and
  `*…*`/`_…_` italic, nesting as CommonMark pairs the delimiters (the
  innermost style wins, as Mermaid draws it), its lines trimmed and blank
  ones dropped. Other markdown (code spans, strikethrough, links) stays
  literal text, where Mermaid drops what it does not support. Mermaid reads
  only the quoted form as markdown; this tree keeps no quotes, so an
  unquoted `` A[`…`] `` reads as markdown here, and `toMermaid` prints every
  markdown string quoted. Mermaid also reads every state-diagram label as
  markdown; here only the backtick form is.
- **Entity codes.** Mermaid's decimal codes (`#35;` is `#`, `#9829;` is ♥)
  decode as an HTML parser reads the reference Mermaid makes of each: zero,
  a surrogate or a value past U+10FFFF is U+FFFD, and U+0080–U+009F is
  windows-1252. A code for a character XML cannot carry (a control other
  than tab, newline and return; U+FFFE; U+FFFF) is U+FFFD, and tab, newline
  and return draw as a space (Mermaid breaks the line at `#10;`). A named
  code (`#quot;` is `"`, `#amp;` is `&`) is the HTML standard's named
  reference of that name, read from `@jarenjs/core/text/entities`; a name the
  standard does not hold (`#nope;`, and `#x2665;`, which Mermaid reads as a
  name) stays as written. A code is decoded last, inside the text the line breaks
  and the emphasis left, so what it decodes to is always text — `#60;br#62;`
  never breaks a line, `#42;#42;` is never bold, and `#60;script#62;` is
  escaped like any label text (Mermaid decodes first and reads the result).

The other types' drawn text reads the same way, without markdown strings: a
sequence actor, message, note, block heading and section label, and a class
or ER box's heading and rows, break at `<br>` and decode their entity codes
(`A->>B: I #9829; you #59; ok` draws `I ♥ you ; ok`), and the layout sizes
each for its lines — a message's extra lines stack above its arrow and push
what follows down, a block heading's (`loop one<br>two` draws `loop [one` over
`two]`, as Mermaid breaks a block's title) push the frame's first statement
down, and a section label's, drawn above its divider, take their room before
it. A gantt title, section and task name, which are drawn on one line, decode
their codes and keep a `<br>` as text, as Mermaid draws a gantt row. An ER
relationship with the empty label (`A ||--o{ B : ""`) draws its row without
the ` : `, as a class relation without a label does. The tree keeps every code as written, so `toMermaid` prints it back.

### 4.2 sequence

```
{ participants[], statements[], autonumber }
```

`participants`: `{ id, label, kind }` (kind ∈ participant/actor), in the
order they first appear: a `participant`/`actor` line (`create` before it
declares it the same way; a `destroy` line is not kept), or a message or note
naming an actor no line declared. A participant's `@{ "type": …, "alias": … }`
metadata gives the label by its alias unless `as` names one, and its type:
`actor` and `participant` are the `kind`, and Mermaid's other boxes
(`boundary`, `control`, `entity`, `database`, `collections`, `queue`) are a
`participant` that keeps the name as `type`, which the renderer draws as
Mermaid's glyph for it: a boundary, a control and an entity as a circle with a
bar on its left, an arrow on its top or a line under it, above the name, and an
`actor` as Mermaid's stick figure above the name (every actor box of such a
diagram grows to hold the glyph); a database as a
cylinder, a collection as two boxes one behind the other, and a queue as a
cylinder on its side, around the name.
`statements` is ordered; each is a `message`
(`{ kind, from, to, text, line, head, activation }`, plus `central` when the
arrow carries Mermaid's central-connection marks: `A()->>()B` is `both`,
`A->>()B` `to`, `A()->>B` `from`; each drawn as a dot on its lifeline, where
the line stops), a `note`
(`{ kind, placement, actors[], text }`), an `activate`/`deactivate`
(`{ kind, actor }`), or a `block`
(`{ kind:'block', blockType, branches:[{ label, statements[] }] }`) for
loop/opt/alt/par/critical/break, whose branch words open branches of their
own block only, as Mermaid reads them (`else` of an `alt`, `and` of a `par`,
`option` of a `critical`; `else` in a `loop` is refused,
`mermaid/sequence/branch`). A message's `line` is `solid` or `dotted`
(`--`) and its `head` one of `arrow` (`->>`), `open` (`->`), `cross` (`-x`),
`point` (`-)`), `both` (`<<->>`), and the half arrows `half-top` (`-|\`),
`half-bottom` (`-|/`), `stick-top` (`-\\`), `stick-bottom` (`-//`) and,
written before the line (`/|-`, `\|-`, `//-`, `\\-`), each one's `-reverse`.
The renderer draws `both` with a head at each end, and a half head as Mermaid
does: a filled half triangle (`half-*`) or one stroke (`stick-*`) on the side
`top` or `bottom` names, which is the side left or right of the way the line
travels (so `B-|\A`, right to left, draws its half under the line), at the
receiver's end, or at the sender's, pointing back at it, for a `-reverse`.

A `;` ends a statement, as in Mermaid: `A->>B: hi; B->>A: yo` is two
messages, and `A->>B: hi;` and `participant A;` end at the `;`. A line splits
at every `;` outside an entity code where each piece that is not blank reads
as a statement (a title, a `link`, `links`, `properties` or `details` line or
an accessible title after a `;` too, which the tree does not keep:
`A->>B: a;title x` is the message `a`, and `title a; A->>B: x` the message
`x`), and a piece that opens a comment (`%% c`, `# c`, a `#` outside an
entity code) ends the line's statements, as Mermaid reads it
(`A->>B: x;%% c`). A message, note, block, participant, `title`, `link`,
`links`, `properties` or `details` line whose pieces do not all read so is
refused, as Mermaid refuses it (`A->>B: hi; there`, `Note over A: a;b`,
`loop a;b`, `participant A as x;y`, `title a;b`, `link A: a @ http://x;y`,
`mermaid/sequence/semicolon`), unless a comment holds the `;`
(`title a #b c;d`); any other such line is one statement, its `;` kept
(`accTitle: a;b`, which Mermaid reads so). `toMermaid` prints a `;` in a
message, a note, a block label and a participant alias as `#59;`, which
Mermaid reads there, so a tree reads back as the statements it holds (the
text spelled with the code) and draws the same text.

A `#` outside an entity code in a statement's text opens a comment to the end
of the line, `;`s and all, as Mermaid's lexer reads it: a message's or note's
text after its `:`, a title's, block's or branch's text after its word, and a
participant's label after `as` (`A->>B: x #y` is the message `x`,
`A->>B: x #c d; B->>A: y` one message, `loop l #c` the label `l`). A `#` in a
name is part of the name (`A#b->>B: x`, `participant A #b`), and an entity code
is text (`x #59; y`). `toMermaid` prints such a `#` as `#35;`, which reads back
the same way. A title, `link`, `links`, `properties` or `details` line is read
before any other form (`title A->>B: x` is a title), and a link line declares
the participant it names (`link A: x @ http://a`; a name holding an arrow's
character, `<`, `>`, `+`, `,` or `;`, none), as Mermaid does; an
accessible title or description holds the rest of its line (`accTitle: a;
A->>B: x` is a title), and an `accDescr {` block every line up to its `}`.

### 4.3 class / er / state / pie

Class: `{ classes:[{ name, label, members[], generic?, annotations?, namespace? }], relations[], clicks[],
namespaces?:[{ id, label }], notes?:[{ text, for?, namespace? }] }`, a
relation being `{ from, to, type, label }` plus `fromCardinality` and
`toCardinality` when the line quotes one (`Customer "1" --> "*" Ticket`). A
`;` outside a quoted string, a backtick name, an entity code or a class body
is refused, as Mermaid's class lexer reads none there (`A --> B : a;b`,
`A : +x;y`, `class A;`, `mermaid/class/semicolon`); a body member, a quoted
label or cardinality, `style` and `classDef` lines read one. A relation label
is one token of Mermaid's lexer, up to a `:`, so one holding another `:`,
quoted or not, is refused (`A --> B : a:b`, `A --> B : "a:b"`,
`mermaid/class/relation`). `toMermaid` prints a `;` in a relation label or a
`Name : member` line as `#59;`, and a `:` in a relation label as `#58;`, which
Mermaid reads. A class statement's head takes no `:` outside a backtick name,
a quoted label or a `:::style` (`class A : x`), and a `Name : member` line one,
after the name (`A : +x:int` and `A : "x:y"` are refused), as Mermaid reads
them (`mermaid/class/colon`), where the class read a name or a member holding
it; a member in a class's body keeps its own, and `toMermaid` prints a
member line's as `#58;`. A bare name takes no `#` outside its generic
(`class A#x`, `A#B --> C`, `mermaid/class/hash-name`), which backticks spell
(`` `A#x` ``). Nor does it take a keyword of the lexer where a later word
starts, after a character that ends a word (`A-note`, `énote`, `x._self`;
`A-notes` and `A_note` are words), or where its generic starts (`A~note~`),
as Mermaid reads that keyword there (`mermaid/class/keyword-inside`, which
gives the name in backticks); `toMermaid` prints such a name in backticks. A bare class name that opens with a keyword of Mermaid's class
lexer (`cssClass`, `callback`, `link`, `click`, `note`, `href`, `_self`,
`_blank`, `_parent`, `_top`, as a word of its own: `notes` and `A_self` are
names) is refused wherever it is written, as Mermaid refuses it (`class note`,
`A --> link`, `_self : +x`, `mermaid/class/backtick-lead`, which gives the
spelling that reads, `` `#110;ote` ``, `` `_self` ``); where a relation or a
`Name : member` line names a class, `style`, `classDef` and `namespace` are
refused too (`style --> B`, `B --> namespace`, `classDef : x`), which a class
statement takes as names (`class style`), and `direction`, `accTitle` and
`accDescr` name a class (`direction --> B`, `direction : x`), as Mermaid
reads them; `toMermaid` prints `style`, `classDef` and `namespace` there in
backticks (`` `style` --> B ``). A bare name holding an entity code before
its generic is refused too (`class A#59;`, `mermaid/class/semicolon`);
backticks spell either (`` class `A#59;` ``). A class's body and a
namespace's block each end at a `}`, and one the source ends before is
refused on the line it opens (`class A {`, `namespace N {`,
`mermaid/class/body-unclosed`), as Mermaid refuses it. A class statement in
`namespace N { … }` gives its class `N` as its `namespace`, the last block
that writes it, and a note there its own; a namespace is named by its whole
path, whether a block says it (`namespace N.M {`) or stands in another
(`namespace N {` then `namespace M {`), and `namespaces` lists each once, one
around others before them, with the `label` of `namespace N["The n"]` or the
last name of its path. A block reads on one line (`namespace N { class A }`),
one that holds no class and no note is not kept, and the tree has the list
only where it lists any. `toMermaid` writes each run of classes of one
namespace in a block. A note is `note "text"` or `note for A "text"`, its
text up to the closing `"` on that line or a later one; `notes` keeps them in
the source's order, `for` naming the class, which a note does not declare. A
relation reads with or without blanks around its operator (`A<|--B`), a name
in backticks (`` `Animal Class!` ``) or as words Mermaid joins (`A --> B C`
names `BC`), and the lollipop operators (`bar ()-- foo`), whose lollipop end
names an interface that is no class: the relation keeps the written name as
that end, and the drawing marks the end (`data-lollipop`, §7), so a
class of the same name is not taken as it. A class is named without its generic
wherever the generic is written (`class Square~Shape~`, `class Square~Shape~ {`,
`Square~Shape~ <|-- Rect`, `Square~Shape~ : x` all name `Square`), as Mermaid
names it, and keeps the generic it is first written with as `generic`
(`Shape`; `class A` then `class A~T~` keeps none, as in Mermaid), its blanks
as written while a name's words join (`class A B~T note~` is `AB` of
`T note`), which `toMermaid` prints after the name (in backticks where it
holds a blank) and the box draws as Mermaid does
(`Square<Shape>`, `Map<K,V>`). A bare name reads its `~`s as Mermaid's lexer
does: each `~` opens a generic the next `~` closes, an empty `~~` is dropped
(`A~~B~~` is the class `AB`, `A~~B~T~` is `AB` of `T`), and the generic ends
the name. A nested generic in a bare name — a name, two or more `~`-led
words, then the `~`s that close them — is refused wherever the name is
written, as Mermaid refuses it (`class List~List~int~~`, `class A~B~C~`,
`mermaid/class/nested-generic`), as is a `~` nothing closes or text after a
generic (`class A~~B~`, `class A~B~~`, `class A~T~B`, `class ~A~`,
`mermaid/class/generic-tilde`). A backtick-quoted name is split at its `~`s and
keeps the first two parts, as Mermaid splits it (`` `Grid~List~int~~` `` is
`Grid` of `List`, `` `A B~T~` `` is `A B` of `T`), so a class name holds no
nested generic; a member's type may nest. Where a backtick name's text starts,
Mermaid's lexer reads its own tokens first: each leading `~~` is an empty
generic it drops (`` `~~A` `` is `A`), a `~` left over opens a generic before
any name and is refused (`` class `~A` ``, `` `~~` ``,
`mermaid/class/generic-tilde`), and so is a keyword of a class statement, `<<`,
`>>` or a `"` there (`` class `note A` ``, `` `link A` ``, `` `<<A` ``,
`mermaid/class/backtick-lead`). `toMermaid` writes each `~` of a name and such
a first character as its entity code (`` class `#126;A` ``,
`` class `#110;ote A` ``), which both readers read as the name with its code
and the box draws as the character, and a bare name Mermaid reads as a
keyword (`link`, `note`, `click`, `_self`, …) or holding a `#` in backticks so coded. `toMermaid` writes a generic's nesting with the codes `#lt;` and `#gt;`,
each `~` as the `<` or `>` the box draws it as (`class Grid~List#lt;int#gt;~`;
a name that is not all words takes its generic inside its backticks,
`` class `A B~T~` ``), which both readers read as one generic, kept with its
codes, and both draw as the tree with `List~int~` draws (`Grid<List<int>>`).
A class's annotations are kept as `annotations`, in the order written, as
Mermaid keeps them: a body line `<<…>>` (any text, `<<enumeration>>`, which is
no member), the one annotation a `class` statement may end with
(`class Shape <<interface>>`, before any `{`), and a statement of its own
(`<<interface>> Shape`); the field is there only once a class is annotated.
Outside a body an annotation is one word of Mermaid's lexer, nothing after it
but the class it names (`<<x y>> A`, `class A <<x>> <<y>>`,
`mermaid/class/annotation`), a `class` statement's annotation follows no
`:::style` (`class A:::c <<x>>` is refused, as Mermaid refuses it; `class A
<<x>>` and `class A:::c` read), and a statement naming a class no line before it
writes, on which Mermaid fails, is refused (`<<interface>> A` before `class A`,
`mermaid/class/annotation-unwritten`): write the class first. The box draws the first annotation as
`«interface»` above the name, as Mermaid draws it (the box's name, and its
tooltip's, is still the class name), and `toMermaid` prints every annotation
as a body line, a `}` in it as `#125;`. `class Name["label"]` sets the label, and
a `:::style` after a class name is not kept; a
click shaped as a flowchart's (§4.1) in the forms Mermaid's class grammar reads
— `click Name href "url"` with an optional tooltip and target, `click Name call
callback(args)` with an optional tooltip; the flowchart's bare forms are not
read, and a tree without `clicks` reads as none. ER:
`{ entities:[{ name, attributes[], alias? }], relationships[] }` (`alias` from
`p[Person]` or `p["A person"]`, blanks before the `[` or inside it not kept,
`p [Person]` and `p[ Person ]`, and on a line of names each name's own:
`a[b] c`, `a b[c]`, `a[b]c`; an alias holding a blank unquoted, an empty one
and one never closed are refused, `a[b c]`, `a[]`, `a[b`; a `:::style` is
not kept), a relationship
reading with or without blanks (`A||--o{B`) and with Mermaid's word
cardinalities (`one`, `many`, `only one`, `zero or more`, `1+`, `many(0)`, …)
and `to` / `optionally to` for `--` / `..`, each kept as written, a cardinality
symbol being one of Mermaid's seven (`|o`, `o|`, `||`, `}o`, `o{`, `}|`, `|{`)
at either end (`A o{--|| B : x` reads), words and symbols mixed
(`A ||--many B : x`), and each word, `to` and a symbol's `o` in any case, as
Mermaid's lexer reads them (`A ONE TO MANY B : x`, `A |O--O{ B : x`); a relationship's label is the one word
(letters, digits, `_`, `-`, `*`, `.`, non-ASCII letters, entity codes) or the
one quoted string after the `:`, and the rest of its line reads as the
statements after it, as Mermaid reads them (`A ||--o{ B : places order` is the
label `places` and an entity `order`; `say"hi"` is `say` and an entity `hi`;
`places B ||--o{ C : has` a second relationship), a label or a rest that opens
no statement refused (`a(b)`, `a, b`, `a"b`, `mermaid/er/relationship`).
A bare name is what Mermaid's ER lexer reads as one: word characters, `*`,
`.`, `-`, characters past ASCII and entity codes (`a*b`, `aé`, `a#59;b`);
a quoted one holds no `%` or `\` and is not empty (a quoted relationship
label may be either), and any other name is refused, an empty quoted alias
too (`""`, `A[""]`), alone, on a line of names or in a relationship
(`a,b`, `a&b`, `a,b c`, `"a%b"`, `mermaid/er/relationship`), where it read.
Mermaid's ER lexer, case-insensitive, reads a keyword first where a word
starts — a cardinality word (`one`, `many`, `only one`, `zero or more`, …),
`to`, `optionally to`, `class`, `classDef`, `style`, `erDiagram`, a `u` before
`.`, `-` or `|`, a connector's run (`--`, `-.`, `..`, `.-`) — and a number
before a word (`2nd` is `2`, then `nd`), so a label opening with a keyword or
a digit is refused (`A ||--o{ B : one`, `: to`, `: 2nd`, `: zero or more`),
and so is a rest that opens with a keyword (`: places many`), an entity name
opening with a keyword (`one ||--o{ B : x`, `A many`, a line `to`), and a name
after the connector opening with a digit that is no number (`A ||--o{ 2nd :
x`; `2` and `1.5` are names), as Mermaid refuses each, all
`mermaid/er/relationship`; quoted, each reads (`: "one"`, `"to" ||--o{ B : x`).
Elsewhere a word opening with a number is two names, the number and the
rest (`2nd` is `2` and `nd`, `1.2.3` is `1.2` and `.3`; `2.5` is one), on a
line of names, after a label and in a block's head, whose names before the
block's own are entities of their own (`a b {`, `2x {`), as Mermaid reads
them; an unquoted alias opening with a digit is refused (`a[2x]`). A lone
`1` a blank parts from what follows is the cardinality `1` where an ASCII
letter, a digit, `_` or a quote follows it, on its line or the next that
holds a statement, and is refused there, as Mermaid's lexer reads it
(`1 A`, `1` then `A`); before anything else, or nothing, it is a name (`1`,
`A 1`, `1x` is `1` and `x`). Any other line holding a `:` outside quotes that no statement
reads is refused, as Mermaid refuses it (`A one to manyB : x`, `A ||-- B : x`,
`a : x`), where it read nothing; an accessible title or description, on its
line or in an `accDescr { … }` block, is read and set aside, and a statement's
word keeps its own `:` (`classDef k fill:#f00`).
A name holding a bracket is refused too (`a(b)`, `a)`, `a b(c)`, `a(b) {`, an
alias holding one, `a[b(c)]`, and an alias on a relationship's name,
`a[b] ||--o{ B : x`), as Mermaid refuses it; quoted, it reads (`"a(b)"`,
`a["b(c)"]`). `toMermaid` prints a label of more than one word, or one opening
with a digit or a keyword of Mermaid's lexer, in quotes, and so an entity name
holding a bracket, a `,` or a `:` or opening with a keyword or a digit
(`"one"`, `"a(b)"`, `"a,b"`, `"2nd"`) and an alias holding a bracket. A line
of several names is that many entities, as Mermaid reads it (`A B C`, `"b"c`, `a.b c`,
and `A o--o B`, whose `o--o` is no connector, is three), unless it opens with a
directive's word (`direction LR`); an attribute being
`{ type, name, keys[] }` plus its quoted `comment` when it has one. A block
reads as Mermaid's lexer reads it, a run of attributes over its lines: each a
type and a name (a word opening with a letter, `_`, `*` or a character past
ASCII, then those, digits, `-`, `[`, `]`, `(`, `)`, `.`, `,` and a `~…~`
generic), then any keys joined by commas (`PK`, `FK`, `UK` in any case, kept as
written), then a quoted comment, which may stand against the name
(`string x, string y` is two attributes, the first named `x,`; `string x"c"`
is `x` with the comment `c`); a block holding anything else is refused
(`a{b}`, `string x y`, `string x PK FK`, `string x "c" PK`,
`mermaid/er/attribute`), and so is a block no `}` closes
(`mermaid/er/block-unclosed`), as Mermaid refuses them; `toMermaid` prints
keys comma-separated, as Mermaid writes them. State:
`{ states:[{ id, label, parent? }], transitions:[{ from, to, label, event,
guard, effect, parent }] }` — a composite state's members carry its id as
`parent`, and a state is never its own ancestor (opening `state C {`
inside `C`, or declaring an ancestor inside its own descendant, leaves it
under the parent it already has); `state X` (or `state "Long" as X`, which
labels X) whose `{` opens a later line opens X as `state X {` does, past
comment lines and lines of blanks; an empty line between them leaves the `{`
opening no state, as Mermaid reads it once it has removed its comments, each
with the blank lines just before it (`state X`, an empty line, `{` is
refused; an empty line a comment follows reads);
a `{` that follows no `state X` is refused, as Mermaid refuses it
(`mermaid/state/brace-unopened`; it read as a state `{`), and so is the `{`
of a choice, fork or join (`state X <<choice>> {`,
`mermaid/state/stereotype-composite`), which holds no states. A composite
reads on one line as on many, as Mermaid's lexer reads its braces: what
follows a head's `{` reads inside it (`state x { y --> z }`), and inside a
composite a `}` that opens a token (a line's first character, or after a
blank) closes it, what follows reading after it (`y }`, `state x { y } z`),
but not in a description or a label, whose `:` reads to the end of the line
(`y : d }` keeps its `}`); outside every composite a `}` is a state's name
(`a }`), `end` is one anywhere and closes nothing, and a composite no `}` closes is refused (`state x {y}`, whose `y}`
is a name; `mermaid/state/composite-unclosed`). A line that opens with
`state` declares a state only as a composite's head, `state "…" as X` or
`state X <<kind>>`, what follows a kind reading as the statements after it
(`state a <<fork>> b`); any other is words Mermaid's grammar drops, declaring
nothing (`state X`, `state a b`, `state a : d`, `state a --> b`). A state's
name holds no blank, `:`, `-` or `{`, on a line of its own as in a
transition, as Mermaid's lexer reads it (`state run-a` and `state "run-a" as
run_a` declare such a name), and a line no form reads, opening with no
keyword, is refused (`run-a`, `a{b : c`, `a - b`,
`mermaid/state/statement`), where it was dropped without a word. A `#` that
opens a token (a line's first character, or after a blank) opens a comment to
the end of the line, as Mermaid's lexer reads it (`#a --> b` reads nothing,
`a --> b #c` the transition alone), outside quotes and before a lone `:`,
whose label or description keeps its `#` (`a --> b : x #y`); a `#` inside a
name is the name's (`a#b`), and a `style` or `classDef` line keeps its colours
(`fill: #f00`); `toMermaid` prints a state whose name opens with `#` by an
alias (`state "#a" as _a`); a transition's `label` is the verbatim
text after `:` (what renderers draw and `toMermaid` prints), and
`event`/`guard`/`effect` are its UML reading, parsed as
`event [guard] / effect` with every part optional: the first `[` opens
the guard (nesting counted), the effect starts at the first `/` after
it (or the first `/` at all when there is no guard), and a label that
fits no pattern — an unmatched `[`, or text between `]` and `/` — reads
whole as the event, which keeps plain labels meaning what they always
meant. Pie: `{ title, showData, slices:[{ label, value }] }`; the title
reads on the header line (`pie title Pets`, `pie showData title Pets`) as on
a line of its own, a later one replacing an earlier one and a blank one
leaving none, and `showData` is read only before the header's title
(`pie title Pets showData` is titled `Pets showData`); a `%%` comment ends
a title (quoted or not) and may follow a slice's value, as Mermaid reads
them all; `toMermaid` prints the title on its own line. `accTitle` and
`accDescr` lines (and an `accDescr { … }` block) are no slices. Any other line
is refused, as Mermaid refuses it (`mermaid/pie/line`): a slice's label is
quoted (`"Dogs" : 1` or `'Dogs' : 1`; `Dogs : 1` is refused, and so is a `"`
inside `"…"`, `"a"b" : 1`, as Mermaid refuses it; an entity code in it reads
as the character Mermaid draws, `"a#34;b"` is `a"b`, `#9829;` is ♥, as every
renderer here decodes one) and its value a
number of zero or more as Mermaid writes one (no sign, no leading zero, no
bare `.`), and the header holds only `showData` and the title
(`pie titled`, `pie foo showData` are refused, `mermaid/pie/header`). With
`showData` the injected renderer's legend lists each slice's value as
written (`Dogs [40]`), as Mermaid's does, and without it each share
(`Dogs (53.3%)`).

Every line of these types reads as a statement, or is skipped as a
directive this tree does not model (`classDef`, `class`,
`style`, `click` in a state diagram, `accTitle`, `accDescr`, a note), or is
refused. A `direction TB`, `BT`, `LR` or `RL` line is the `direction` member of a class,
ER or state tree, the last one's where there are several, which the drawing
runs by and `toMermaid` prints after the header; a tree that says none has
none and runs `TB`, and a composite state's own is skipped: its frame runs as the
rest does. A `;` ends no statement of a state diagram, as in Mermaid, whose
state lexer reads a `;` as a character of a name wherever a name stands:
`A --> B; C` is a transition to the state `B;` and a state `C`, `a;b --> c`
names `a;b`, and `B;`, `;a` and a lone `;` are each a state's name
(`A --> B;C --> D` is refused, as Mermaid refuses it). A transition label, a
description and a one-line note's text end at a `;` outside an entity code,
and what follows it reads on as names: `A --> B : x;` is the label `x` and a
state `;`, `A --> B : x;y` the label `x` and a state `;y`, and
`note right of A : n;B` declares `;B`. So does a `;` after a composite's `}`,
after `end note`, after `state X <<fork>>` and after
`hide empty description`, and a `:::style` name may hold one (`A:::c;`). A
`:` a `;` follows at once opens nothing and is refused, as Mermaid refuses it
(`A --> B :;`; `A --> B : ;` is an empty label and a state `;`). A line that
opens with a directive's word (`classDef`, `style`, `accTitle`, …) is that
directive whole, its `;`s included, and a quoted `state "a;b" as X` label
keeps its `;`. `toMermaid` prints a transition label's `;` as `#59;`, a
description holding one in the quoted `state "a;b" as X` form (as `#59;`
where the label also holds a `"` or a line break), and a name holding one by
its alias (`state "B;" as B_`). A state line reads its statements one after another,
as Mermaid's does: `A --> B C --> D` is two transitions, `A B --> C` a state
and a transition, a name on a line of its own declares that state (and each of
several names on one, `y z`, unless the first is a keyword: `direction LR`), a
description of `[*]` (`[*] : x`), Mermaid's start or end, reads and keeps
nothing, a name and a lone `:` after another statement describe that state to
the end of the statement, `-->` and all (`[*] --> a b : x` is a transition and the state
`b` described `x`; `a b : x`, `a --> b c : y --> z`), and a
`%%` outside a label and outside the quoted label of a `state "…"` line starts
a comment (`state "%%a" as _a` labels `_a` with `%%a`, as Mermaid reads it). A
line holding `-->` names its states as Mermaid's state lexer reads a name
(`[^:\n\s\-{]+`): no `-` or `{` in it (`A-->B` is `A`, `B`; `run-a --> b`,
`a{b --> c` and `a --> b{` are refused, as Mermaid refuses them), a `"` past
its first character (`a"b --> c"d`; one that opens a name stays refused,
`"A" --> B`, as Mermaid's reading of it turns on whether another `"` follows
anywhere later in the text), and a `;` between two of its characters; a line
that opens with a name and a lone `:` is that state's description, `-->` and
all, as Mermaid reads it (`t:a --> t:b` describes `t` as `a --> t:b`), where
the description holds no `::` and does not end at a `:` (`a::b --> a::b` is
refused, as Mermaid refuses it). A `state X` head names X as before (`state
run-a {`, `state "x" as run-a`, which Mermaid reads too), and so does a line
without `-->` (`run-a` and `a{b : c` still read, where Mermaid refuses them),
which also reads a `"` past a name's first character (`a"b`). A `:::style` after a state name and a
`<<choice>>`, `<<fork>>` or `<<join>>` kind are not kept. A state note
(`note` in any case) is `note left of X : text` or `note right of X : text` on one line, a block from
`note left of X` / `note right of X` up to a line that starts with
`end note` (in any case; a statement may follow it there), or a floating
`note "text" as N`; its text is never read as states or transitions. Beside
a state, it declares that state, and `notes` keeps it (`{ text, for, side }`,
in the source's order, the lines of a block trimmed and a comment line
among them left out), the field there only where there is one; a floating
one, as in Mermaid, one of no text and one that names no state a line can
write (`[*]`, two words) are not kept. `toMermaid` prints the notes last.
`state X` (and `state X:::style`) with no `{` or `<<kind>>` after it declares
no state, as Mermaid reads it; a state it names is declared where another
statement names it. `toMermaid` declares a state no transition names by its
name on a line of its own, which Mermaid reads as that state, and as
`state "X" as X` where the name alone would read as a keyword. A state whose
id Mermaid's state lexer cannot read — one holding a `-`, `:`, `{` or blank
(its ids are `[^:\n\s\-{]+`; `run-a --> b` and `t:a --> b` it refuses or
reads as a description), a `"` or `;` (which a name read back holds only past
its first character or between two of its characters), one opening with `#`
or `%%` (a comment), or a keyword's word
(`default`, `click`, `state`, `note`, …) — prints by an alias:
`state "<label>" as <alias>`, declared before the alias is first used, its
label the state's own label or, with none, its id (a `"` in it written as
`#quot;` and a line break as `<br/>`), and the alias everywhere else, in transitions and as the composite's
`state <alias> {`. The alias is the id with each such character as `_` (a `_`
before a keyword's: `run-a` is `run_a`, `t:a` is `t_a`, `default` is
`_default`), and `_2`, `_3`, … where that names another state of the
diagram or an earlier alias, in the order the states are listed. So the text
reads in Mermaid, where `workflow-to-state`'s `run-<branch>` and `t:<id>`
states printed text Mermaid refuses (a `t:a` state made `toMermaid` throw).
Read back, such a state's id is its alias and its label the original name:
the reader keeps the alias as the id, as Mermaid does, and the printer's
check that its text reads back as the states it holds compares through the
aliases. `state-to-workflow.jslt.json` and `state-to-statechart.jslt.json`
name such a state by its label again (§5), so a machine or a statechart
printed and read back keeps its names (`run-a`, not `run_a`; a statechart's
parents, initials and transition ends too), and the drawing does too: a state
whose id is exactly the alias its label prints by (numbered or not), or the
alias of that label with its `#quot;` a `"` and its `<br/>` a line break, as
the printer writes them (`state "say #quot;hi#quot;" as say__hi_` is
`say "hi"`), is drawn with that name as its `data-id`
and as its transitions' `data-from`/`data-to` (`data-id="run-a"`, and so is a
hand-written `state "Long name" as Long_name`, `data-id="Long name"`), unless
another state takes that name too, as its name or its id; its geometry is
the same. A name holding the printer's own code beside the character it
codes (`a#quot;b"c`) keeps its alias. One module (`src/state-names.js`) holds
the rule for the printer and the drawing, and a test holds the stylesheets'
copies equal to it. A diagram whose ids Mermaid reads prints as before, byte for byte.

These lines are refused (`MermaidParseError` with the line in the source),
each one Mermaid refuses too: a state line holding `-->` whose pieces are
not transitions and state names (`A --> B --> C`, `A ---> B`, `"A" --> B`,
`run-a --> b`, `a{b --> c`),
a state note in another form (`note over X`), and a block note that no
`end note` closes (at the note's line); a class line holding a relation
operator that reads as no relation (`C --> D --> E`, `A ---> B`, two
relations on one line); an ER line holding a connector, a cardinality pair
around `--` or `..` (`||--o{`), outside quotes, that reads as no relationship
(`A ||--o{ B C D`), or spaced like a relationship around cardinality
characters Mermaid's symbols are not (`A }}--{{ B : x`, `A o--o B : x`); and
an ER relationship without `: label`, in every spelling (`A ||--o{ B`,
`A||--o{B`, `A one or more to zero or more B`); `A ||--o{ B : ""` is the
empty label.

Gantt is `{ meta, rules, sections:[{ name, tasks[] }], domain }` and is
described in §4.4, because it is the one AST that carries a *resolved*
answer rather than only what the source said.

### 4.4 gantt — a resolved schedule

```
{ meta, rules, sections:[{ name, tasks[] }], clicks[], domain:{ start, end } }
```

`meta` holds the header lines **verbatim** (`title`, `dateFormat`,
`axisFormat`, `excludes`, `includes`, `inclusiveEndDates`, `topAxis`,
`tickInterval`, `weekday`, `weekend`, `todayMarker`; a directive's word ends
at a blank or a tab, `title<TAB>Plan`, as Mermaid reads it), which is what keeps `printGantt` a
fixed point. `rules` holds the same directives *interpreted*:
`{ dateFormat, axisFormat, tick, weekStart, weekendStart, excludes,
includes, inclusiveEndDates, todayMarker }`, where `tick` is
`{ amount, unit }` or `null`, `weekStart`/`weekendStart` are ISO weekdays
(1 is Monday), `excludes` is `{ weekends, weekdays[], days[] }` with
`days` as day indexes from 1970-01-01, `includes` is `{ days[] }` in the
same indexes, and `inclusiveEndDates` is a boolean. A tree written
before `includes` and `inclusiveEndDates` existed lacks both members and
reads as no exceptions and exclusive ends. Several `excludes` lines (or
several `includes` lines) are one list, as in Mermaid, so `meta` holds
their terms joined by a space on a single line.

A task is
`{ name, info, id, flags, start, end, duration, after, line }`. `info`
is the raw metadata string the printer emits; the rest is the schedule.
`start`/`end` are epoch milliseconds and the interval is **half-open**,
so `end` is the first instant the task no longer occupies — except a
milestone, which is the instant `start === end`. `flags` is the subset
of `done`, `active`, `crit`, `milestone` in that order. `domain` is the
half-open span every task falls inside, and it is what layout scales
against.

`clicks` holds the `click` statements in source order, each
`{ ids[], href, call, line }`: the task ids it names, the URL as written (or
`null`) and the call (or `null`) as `{ name, args[] }`. A tree written before
they were read lacks the member and reads as no clicks.

The AST stays geometry-free and plain JSON: no compiled closure and no
coordinate crosses this boundary. `layout/gantt.js` re-compiles the axis
pattern from `rules`, once per diagram.

#### The three grammars

A Gantt header speaks three pattern languages and **none of them is
Unicode LDML**, so each gets its own tokenizer and each token is mapped
individually onto the core vocabulary (`src/parser/gantt-grammar.js`):

| Directive | Grammar | Example |
|---|---|---|
| `dateFormat` | dayjs `customParseFormat` (moment's spelling) | `DD-MM-YYYY` |
| `axisFormat` | d3-time-format (strftime) | `%Y-%m-%d` |
| `tickInterval` | `^([1-9]\d*)(millisecond\|second\|minute\|hour\|day\|week\|month)$` | `1week` |
| a task duration | `^(\d+(?:\.\d+)?)([Mdhmswy]\|ms)$` | `3d`, `1.5w`, `2M` |

Handing `YYYY` straight to the core compiler would be a silent lie —
LDML's `YYYY` is the *week-numbering* year, so `YYYY-MM-DD` read as LDML
answers 2019 for `2018-12-31`. Note also that moment's `m` is a minute
while strftime's `%m` is a month: one shared table would mis-read half
of every diagram.

`axisFormat` is only ever written, never read, and it is written on
the UTC clock. Each specifier is its own LDML pattern, compiled on its
own, because adjacent tokens of one letter merge into a wider one. The
ISO week number `%V`, the ISO weekday `%u` and the quarter `%q` are core
tokens (`ww`, `E`, `Q`), and `%f` is the millisecond followed by `000`,
as in d3. LDML has no token for the other four, so they are computed
from the instant as d3 computes them: the ISO week-based year `%G` (four
digits) and `%g` (two), taken from `isoWeekOfYear`, `%Q` as whole epoch
milliseconds, and `%s` as epoch seconds rounded down, so -1.5 s is `-2`.
So `%G-W%V` labels 2021-01-03 `2020-W53` and 2024-12-30 `2025-W01`. The
week-based year is derived for each tick, so the AST and the core parts
record keep their one calendar year. Three supported specifiers still
write something other than d3's UTC formatter: `%Z` writes `Z` where d3
writes `+0000`, and `%Y`/`%y` write year -5 as `0005`/`95` where d3
writes `-0005`/`-05` (`%G`/`%g` keep d3's sign). `dateFormat` is dayjs'
grammar, not strftime, so none of these eight can reach a task's date;
dayjs' own epoch tokens `X` and `x` are read there as instants and its
`Q`, `w` and `ww` are declined, both as the next paragraphs say.
*Upgrade: `%f`, `%g`, `%G`, `%q`, `%Q`, `%s`, `%u` and `%V` were refused
by name. Two adjacent specifiers were merged into one wider token, so
`%y%Y` wrote its two years in the wrong order and `%m%m` asked for a
month name.*

A `dateFormat` of exactly `X` or `x` reads each date as an **instant**:
`X` counts seconds and `x` milliseconds from 1970-01-01T00:00:00Z, and
the task date is that instant, on the UTC clock like every other date
here. This is dayjs' `customParseFormat` as Mermaid calls it, strictly:
dayjs writes the instant back and compares the text, so the one spelling
read is the one it writes, an integer with no sign but a minus, no
leading zero and no `-0`. `dateFormat X` reads `1704067200` as
2024-01-01T00:00Z and `-86400` as 1969-12-31T00:00Z, and refuses `1.5`,
`01`, `+5` and `1e3` as not a date in `X` (non-strict dayjs reads the
fraction; Mermaid's strict call does not). The instants run from
0000-01-01T00:00Z, the first a date in any `dateFormat` reads here, to
the last a JavaScript date holds. dayjs reads neither token anywhere
else — its token table has no `X` or `x`, so `YYYY-MM-DD X` or `[at ]X`
reads nothing for the count — and this engine refuses either beside any
other token or literal on the `dateFormat` line; a bracketed `[x]` stays
a literal. An `excludes` or `includes` term in `X` names the UTC day
that holds its instant, as a term with a time does in any other
`dateFormat` (Mermaid compares a term with the probed instants
themselves). Mermaid's own start reading differs, see divergence 10.
*Upgrade: `dateFormat X` and `dateFormat x` were refused by name; they
now read every task date as an instant, so a diagram that used them
parses where it was an error.*

The quarter `Q` and the week numbers `w` and `ww` are **declined**, each
a `JM` error naming its reason. A week number names a date only under a
week-year rule (which week of a year is the first, which weekday starts
it). dayjs' rule is the locale week of its `weekOfYear` plugin; the core
date kernel keeps RFC 3339 strings and epoch milliseconds, not a date
type with a calendar attached (`packages/core/docs/DATES.md`), derives
only the ISO week from a date, and its parser reads no week back.
Mermaid itself loads no dayjs week plugin, so its own strict read of a
week token never yields a date. A quarter names three months rather than one: dayjs reads it as
the quarter's first month (`YYYY Q` reads `2024 3` as 2024-07-01), a
field the core parser does not keep. A diagram writes the date instead.

An **unsupported** token is a `JM` error naming the token and the
reason, not a literal passed through. The vendored conformance table —
every documented token of the Mermaid version this engine tracks, marked
supported or refused with its reason, plus the provenance of where it
was read — is `test/mermaid/fixtures/gantt-grammar.json`, and
`test/mermaid/gantt.test.js` pins the code against it in both
directions.

Both directions is a closed loop, so the table is also checked against
the shipped chunk it was read from: dayjs' parse table is inlined there,
and every token Mermaid really accepts must appear. A token in neither
list is not refused — it becomes literal text, and then the diagram's
own dates are what look wrong. `w`, `ww` and `Y` reached the tree that
way; the week numbers are now declined by name (above) and `Y` is the
signed variable-width year core's `y` already spells.

#### Task forms and working days

The field-count rule is Mermaid's own: one field is an end, two are a
start and an end, three add an explicit id in front, and the four flags
lead. `after <id …>` starts a task at the latest end of those ids;
`until <id …>` ends it at the earliest start of those. Ids may be
forward references — resolution is a topological pass — and a cycle, a
missing id, a duplicate id, a reversed span and an empty non-milestone
span are all refused with the offending line.

`excludes` removes whole days: `weekends` (the `weekend` day and the one
after it, saturday by default), weekday names, and dates written in the
document's own `dateFormat`. An end derived from a *duration* is pushed
out one day per excluded day it crosses; an end written as an explicit
*date* is the author's answer and is never pushed. The probes are the
instants `start + k days`, so a task starting Friday noon and lasting a
day ends Monday noon. Days are UTC days. This is not a holiday service:
a schedule skips exactly what its own `excludes` lines list.

`includes` is the exception list: a date written there (in the
document's `dateFormat`) is a working day whatever `excludes` says, so it
wins over `weekends`, a weekday name and an excluded date alike, and it
does not matter which of the two directives comes first. It gives days
back and removes none, so it changes nothing while nothing is excluded,
and an included day is not shaded on the timeline. As in Mermaid, only a
date can match: any other term on the line (a weekday name, `weekends`,
the `10:00` of a time, a word) is ignored, and so is a trailing `%%`
comment, which `excludes` and `inclusiveEndDates` accept as well.

`inclusiveEndDates` takes no argument. With it, an end written as a date
names the *last day worked*: the half-open `end` is the day after it, so
`2024-01-01, 2024-01-03` occupies the first, second and third. A
duration and `until` are exact instants and keep their meaning, and the
extra day is added before anything that follows reads the end, so an
`after` successor starts a day later too. The date end stays "the
author's answer": the extra day is not pushed past `excludes` either.

#### Click statements

`click <ids> href "<url>"` and `click <ids> call <name>(<arguments>)` are
read as Mermaid's lexer and grammar read them (the vendored table lists
every form and every reject, and was run through the shipped parser). The
ids are one word, separated by commas; `href` and `call` may both appear, in
either order, each once, and a `%` comment may follow. The three words are
matched in any case. A line that starts with `click` and does not read as a
click statement is a `JM` error on its line unless it carries the `:` that
separates a task's name from its data (a colon outside every double-quoted
run and every parenthesis): that line is a task row, so `Click the button :
a3, 2024-01-09, 1d`, `Click on href : a3, ...` and `Click to call (now) : a3,
...` stay tasks, and a bare `click` or `click a1` is the error.

A click binds by task id wherever it is written (before the task, after it,
in another section), and an id no task has binds nothing. When several
statements carry an `href` for one task the last one wins.

**A link is drawn through the allow-list the package already applies to
links.** The layout gives each row `href`, `null` or the URL that
`sanitizeHref` passes (http and https URLs, `mailto:`, a fragment, a
protocol-relative URL such as `//cdn.example/x`, a root-relative path and a
dot-relative path) percent-encoded for the attribute, and the
renderer wraps the row's label and shape in one `<a href class="mm-gantt-click">`
inside its group; the group also gains `mm-gantt-clickable`. A URL the
allow-list refuses (`javascript:`, `data:`, `vbscript:`, `file:`, any other
scheme, a bare relative `page.html`) leaves the task without a link, and an earlier safe link on the
same task does not come back. The tree keeps the URL as written, so a host
that draws from the tree instead of the scene must filter it with the
exported `sanitizeHref`.

**A call is data.** The tree records the name and the argument strings
(split as Mermaid splits them, so none written is `[]`, where Mermaid would
pass the task id when it runs the call); nothing looks the name up, binds it
or runs it, at any config, and the layout and the renderer ignore it
completely: no class, no handler, no attribute, and a document with and
without it renders byte for byte alike. Mermaid's default level binds
nothing either, so a document that renders there renders here; only its
loose level, which runs a global function chosen by the diagram's text, has
no counterpart. A host that wants the call reads `clicks` and decides what
the name means.

#### The two switches that live in the config

`topAxis` and `displayMode: compact` live in the diagram's config in
Mermaid — `gantt.topAxis` and `gantt.displayMode`, set by an `%%{init}%%`
directive or by the front matter's `config` — and so they do here: they
arrive in layout as the document's `config.gantt` and never enter the AST,
so a document with and without them parses to the same tree. (The one
exception is a bare `topAxis` header line, below.) A top-level
front-matter `displayMode: compact` is Mermaid's shorthand for
`config.gantt.displayMode`; it wins over that member, and an init
directive wins over both. `toMermaid` writes
the config back as an init directive, so the switch survives a round
trip.

`displayMode` must be exactly `compact` (`Compact` is not). `topAxis` is
a truthiness test, as in Mermaid, so `true` and the string `"false"` both
turn it on and `false`, `0` and `""` leave it off.

**Compact mode** packs each section's tasks into the fewest rows. They
are taken in start order, source order breaking a tie, and each goes into
the first row whose last task has ended by its start, so a task that
starts the instant another ends shares its row. The end compared is the
task's resolved `end`, after `excludes` has pushed it. Each section packs
from its own first row, and its height is its row count times the row
height. A row now holds several tasks, so a name no longer has a line of
the label column to itself: it is centred on its bar when it fits,
otherwise it starts after the bar, and when that would run past the right
edge it ends before the bar, and only then is it cut, to the room left of
the bar. A name that fits is drawn whole. In the scene, a row's `lane` is its row
within its section, `labelAnchor` is `start`, `middle` or `end`, and the
scene's `compact` says which mode laid it out. In either mode a row whose
name was cut also carries the whole name as `fullName` (a row drawn whole
has none), which a render for tooltips keeps beside the cut one (§7).

**`topAxis`** adds a second row of date labels, with the same ticks and
the same labels, and an axis line under it. Mermaid draws its axis below
the rows and `topAxis` adds one above; this engine has always drawn its
axis above the rows, so with the switch on both engines show a row on each
side, and with it off the engines differ in which side the single row is
on. In the scene, `bottomAxis` is `null`, or `{ y, labelY }`, and the
height grows to hold the row.

#### Ten deliberate divergences from Mermaid

1. **No clock.** Mermaid starts an undated first task *today*. This
   engine has no clock anywhere (`packages/core/docs/DATES.md`, "there is no `now`"),
   so a schedule with no dated anchor is a `JM` error rather than a
   diagram that means something different tomorrow. In practice only the
   first task needs a date. For the same reason `todayMarker` is kept
   in `meta` and never drawn.
2. **No silent literals** — an unsupported pattern token is refused by
   name, where Mermaid passes it through as text.
3. **No guessed dependencies** — Mermaid falls back to today for an
   `after` naming an unknown id; this engine refuses.
4. **A row named like a directive stays a row** — Mermaid reads every
   line that starts with `includes` as that directive and drops the
   task, so `includes the API docs : a1, 2024-01-05, 3d` vanishes
   there. Here a line that starts with `includes` or `inclusiveEndDates`
   and holds a colon that is not inside a time (`10:00`) is a task row,
   which is what such a line was before the words were directives. A
   line that starts with `topAxis` and holds such a colon is a task row
   too, where Mermaid fails on it.
5. **A bare `topAxis` header line is honoured.** Mermaid's grammar
   recognises the word and then calls a database method that does not
   exist (`yy.TopAxis is not a function`), so the line fails there. Here
   it is a no-argument directive like `inclusiveEndDates`: it stays in
   `meta` (so the printer keeps it) and turns the second axis on, exactly
   as `gantt.topAxis` in the config does; anything after the word is
   ignored. This engine accepts a line Mermaid rejects, and renders what
   the line asks for.
6. **Compact sections keep their own rows and their own order.** Mermaid
   groups the tasks of a compact chart by section *name* and walks the
   groups in JavaScript key order, so two sections with the same name pack
   together and an integer-looking name (`section 2024`) jumps in front of
   the others. Here a section is a place in the document: it packs on its
   own and keeps its position.
7. **A click `href` goes through the package's allow-list.** Mermaid sends
   the URL through the sanitize-url package, which turns `javascript:` into
   `about:blank` and leaves the task a link, and keeps a relative `page.html`;
   here the forms `sanitizeHref` passes draw a link and every other URL draws
   none.
8. **A click `call` is never run and never drawn.** It is recorded in the tree
   (see above); Mermaid's loose level calls the page's global function of that
   name, and its default level binds nothing but still marks the task
   clickable.
9. **A click binds by id wherever it stands, and a line that starts with the
   word but carries a task's colon is a task row.** Mermaid applies a click when it reads the
   line, so one written before its task has no effect, and `Click the button :
   a3, 2024-01-09, 1d` fails its parse.
10. **`dateFormat X` reads every date as seconds.** Mermaid reads a start
   date that is only digits as milliseconds under both `x` and `X`, before
   dayjs sees it, so `dateFormat X` with `a, 1704067200, 1d` starts on
   1970-01-20 there; a negative start and every end go through dayjs and
   count seconds. Here a start and an end are both read as dayjs reads
   them, so that task starts on 2024-01-01.


### 4.5 Secondary types, and the pie renderer

quadrantChart, requirement
parse-accept into `{ diagram, lines[] }` and render an honest "not yet
laid out" placeholder — counted in the coverage scorecard.

A **pie** parses into its AST (§4.3) and is drawn by a renderer the host
injects: `diagramToVnode(doc, { renderers: { pie } })`, the option every
render entry point carries. The renderer is called with the pie AST, the
resolved theme and the document hash, and answers the SVG vnode. The pie
engine lives in `@jarenjs/charts`, which ships the one to inject —
`mermaidPieRenderer` from `@jarenjs/charts/transforms/mermaid-adapter` —
so this engine imports no other component. Without a renderer a pie
renders the same placeholder, its second line reading "parsed — no pie
renderer was injected".

### 4.6 timeline / journey

Timeline: `{ title, direction: "LR" | "TD", sections:[{ name, periods:[{ text,
events[] }] }] }`. Journey: `{ title, sections:[{ name, tasks:[{ text, score,
actors[] }] }] }`. `title` is null where no line writes one, and what stands
before the first `section` line is in a section whose `name` is null.

Both are read as Mermaid 11 reads them, and a line of no form is refused with
its line (`mermaid/parse/line`):

- A **period** is a line, and a `:` before a blank opens an event of it
  (`2004 : Facebook : Google`), on its line or on lines of their own below it
  (`: Google`); a `:` that ends a line takes the next line as its event. A `:`
  before no blank is text in an event (`at 12:30`) and refused after a
  period's text (`a:b`). `timeline TD` runs downward.
- A **task** is `text: score`, then `: ` and who takes part, joined by commas
  (`Make tea: 5: Me, Cat`). A score that is no number is null, and its task
  draws no face.
- A `#` that opens no entity code ends a title, a section's name, a period's or
  a task's line as a comment, save in a timeline's title and its events, which
  hold it. A keyword alone on its line (`title`, `section`) takes the next line
  as its text, as it does in Mermaid.

`toMermaid` prints a character that would end a text as its code: the `:`, `#`
or `;` of a section's name or a task, a comma in the name of who takes part, a
`:` before a blank in an event, and the first letter of a period or a task
whose line a keyword would open.

### 4.7 mindmap

`{ nodes:[{ label, shape, parent, name?, icon?, class? }] }`, each node after
its parent, `parent` the parent's position in `nodes` (null for the root).
`shape` is `default` (a text with no brackets), `rect` (`[…]`), `round`
(`(…)`), `circle` (`((…))`), `cloud` (`)…(`), `bang` (`))…((`) or `hexagon`
(`{{…}}`); `name` is what stands before the brackets (`id1[text]`).

It is read as Mermaid 11 reads it: a node's parent is the last node before it
indented less, the first node is the root, and a later node indented no
further than the root is refused (`mermaid/mindmap/root`). A text in brackets
runs to the first closing bracket, or is quoted (`["a (b)"]`), and a quoted
one in backticks is a markdown string (`` ["`**a**`"] ``); a text with no
brackets runs to the end of its line, a `%%` in it included. A `::icon(…)` line
gives the node before it its `icon`, a `:::` line its `class`; a line Mermaid
reads no way (`a[x] b`, `a{x}`, an empty `[]`) is refused with its line
(`mermaid/parse/line`). Mermaid's opening and closing brackets need not match
(`(text]` is a cloud), and the shape is the one Mermaid gives the pair.

`toMermaid` indents a node two blanks past its parent, writes a bracket in a
text with no brackets as its code (`#40;`), and quotes a text in brackets
where it holds a closing bracket or starts with a quote, a backtick or a `-`,
its own `"` as `#34;`; a `default` node with a name prints as `name(-"text"-)`,
which Mermaid reads as one of no brackets.

### 4.8 gitGraph

`gitGraph` accepts an optional colon, or `LR:`, `TB:` or `BT:` for the
direction of time. Its tree has a nullable title, direction and an ordered
list of statements, described by `$defs/gitGraphAst`. Write one per line.
`commit` takes an ID, message, type and tags. A `branch` starts at the
current head and can specify an order. `checkout` and `switch` select
an existing branch. A `merge` names the second branch. A `cherry-pick`
of a merge names a parent too. Names and text can be quoted.

The layout uses the configured main branch name, branch order and label
visibility. It places each commit in the lane of its branch and connects
the two parents of a merge. A dashed line identifies a cherry-pick's
source. Anonymous commits receive a display number. They cannot be named
by that number in a subsequent statement.

## 5. The bidirectional round trip

`toMermaid(doc)` is a **canonical** printer (one closure per diagram
type) and the reverse of `parseMermaid`. The normative contract:

> **`parseMermaid(toMermaid(doc))` deep-equals `doc.ast`** for the
> fully-modeled types (flowchart, sequence, timeline, journey, mindmap, gitGraph).

The flowchart printer emits in a fixed order — node declarations (AST
order) → subgraph membership → edges → classDef/class/style → click — and it is
that ordering which makes node order and edge order a fixed point on the
round trip. A subgraph nested in another prints inside it. Subgraphs, however, round-trip **structurally, not as a
deep-equal fixed point**: they emit their members by bare id and a
re-parse reconstructs membership, so the shape survives but the strict
`nodes[]` ordering of a subgraph is not guaranteed to be `===`-identical
to the original.

The state printer keeps the order of `states` (layout reads it): when the
plain spelling would introduce the states in another order, it declares every
state first. The class printer writes a member that holds a `}` or starts with
`%%` as a `Name : member` line, because a body ends at its first `}` and drops
comment-looking lines; the pie printer writes a label's line break as `<br/>`,
a label holding a `"` (and no `'`) in `'…'`, which Mermaid reads, one holding
both quote kinds in `"…"` with the `"` as its code `#34;`, a `#` that would
open a code as `#35;` (so every label reads back as itself), and a value
as a plain decimal. The flowchart printer writes a markdown string
in quotes (`` ["`**a**`"] ``, `` |"`b`"| ``), which Mermaid needs to read it as
one, its line breaks as newlines inside the quotes (one holding a quote of its
own writes `<br/>`), and an edge label in the pipe form, quoted where it holds a `|`, a `;` or
a bracket or starts or ends with a quote or a space (`` |"semi;colon"| ``,
`` |"imports (one way)"| ``; a subgraph title is quoted where it holds a bracket
or a `;`), so every label reads back as the same graph. Mermaid reads a `"` in
no label and has no escape inside quotes, so a label holding a `"` prints in
`"…"` with each `"` as its decimal entity code `#34;`, which draws as the quote
and reads back as the code (`A['He said "Hi"']` reads, and prints
`A["He said #34;Hi#34;"]`); the ER and class printers write a `"` inside any
quoted name, alias, comment, label or cardinality the same way. A label
holding a link operator beside its closer prints whole in its quotes
(`` |"a --> b|c"| ``), since a quoted unit runs to its partner.

The printer is canonical, not verbatim: it does not preserve source
whitespace or comments. Two round-trip modes coexist:

- **verbatim**, via the raw source stored in the Markdown fence `value`
  while a node is *untransformed*;
- **canonical**, via `toMermaid` once the AST changes or the engine is
  used standalone.

Because there is no per-plugin `toMarkdown` hook, a JSLT-transformed
diagram round-trips through `toMarkdown` only when its fence `value` is
refreshed with `toMermaid(newDoc)` — `refreshMermaidFence` is that
primitive.

### 5.1 Semantic projections

The geometry-free AST doubles as a domain model, and six JSLT
stylesheets in [`stylesheets/`](../stylesheets/) project it both ways —
plain data documents, no code:

| stylesheet | from → to |
|---|---|
| `state-to-workflow.jslt.json` | state DiagramDocument → executable machine (`@jarenjs/flow`'s jaren-fsm superset shape); a state whose id is exactly the alias `toMermaid` prints its label by (§4.3: `state "run-a" as run_a`, or with a `_2`, `_3`, … suffix; its `#quot;` and `<br/>` read as the `"` and line break they code) is named by that label, unless another state's id or name is that label already, so a machine printed and read back keeps its names |
| `workflow-to-state.jslt.json` | machine document → state AST (print with `toMermaid`) |
| `state-to-statechart.jslt.json` | compound state DiagramDocument → jaren-fsm 0.2 (`compileStatechart`); names a state printed by an alias by its name, as `state-to-workflow` does, in every place a state is named (ids, parents, initials, transition ends) |
| `statechart-to-state.jslt.json` | statechart document → state AST, preserving compound parents, initials and finals |
| `flowchart-to-dag.jslt.json` | flowchart DiagramDocument → jaren-dag **skeleton** (every node a `task` stub named by its id, or by its label where its id is the alias `toMermaid` prints that name by; edge labels become `port`s verbatim) |
| `dag-to-flowchart.jslt.json` | jaren-dag document → flowchart AST |

The forward state projection maps the parsed UML parts: `event` and
`guard` carry over when present, and an `effect` becomes
`effects: [{ "run": <effect text> }]` — the effect label **is** the
registry name by convention. The reverse composes the label from the
machine's parts and stays consistent with the parser by construction.

The compound projection uses `parent` on states as well as transitions;
the parser records arbitrary nesting depth and the printer retains transition
order while reopening compound scopes when necessary. A scope's unlabelled
`[*]` entry supplies its `initial`; an unlabelled edge to `[*]` declares its
source terminal. Missing or ambiguous initials, a terminal with other outgoing
transitions, or labelled pseudo-state edges refuse at statechart compilation.
The 0.1 projection keeps its original flat behavior. Statechart history,
parallel types, internal/external distinctions, delays, completion/eventless
triggers and state entry/exit effects have no lossless spelling in this
projection: author and retain those in JSON. The reverse is a display
projection outside the compound/initial/final subset, not a serialization
format for a full statechart.

The dag projection renders each node kind as a fixed flowchart shape:

| kind | shape |
|---|---|
| `input` | stadium |
| `output` | doublecircle |
| `const` | circle |
| `query` | rect |
| `jslt` | round |
| `task` | subroutine |

Edge decorations print into the edge label as `port` / `port · select`
(joined with ` · `).

**Lossiness is documented, not hidden.** Diagrams are pictures of
machines; the document is the truth. A structured (non-string) guard
prints as the `[…]` placeholder; an effect prints its `run` name only
(multiple effects join with `, `), dropping any `with`; a structured
edge `select` prints as `…`. Round-tripping is exact for string guards
and bare run names, and deliberately lossy beyond that. Division of
labor: a cyclic flowchart **projects** to a dag skeleton without
complaint — acyclicity is `compileDag`'s job (`JF0016`), not the
projection's.

## 6. Layout & metrics (informative)

Layout is a separate pure pass (`layoutDiagram`) producing a
`PositionedDiagram` scene graph. Node/label sizes come from
`measureText`, a per-codepoint advance-width table for a default
sans-serif — an approximation, no `getBBox`, no DOM. Flowchart layout is
a compact dagre-lite (longest-path ranks, banded coordinates,
border-clipped edges, below); sequence layout resolves lifelines — spaced one gap
apart, or as far as a message's, a self-message's or a side note's text
between them needs, as Mermaid widens an actor gap — message
y-advance, activation bars, notes and block frames; every actor box is
as tall as the one with the most lines, and taller by a glyph's room where
a boundary, control, entity or actor participant draws its glyph above its
name. A flowchart node is sized for its label, save the seven shapes Mermaid
draws as a mark without one (§4.1), which take a mark's fixed size (a
`fork`'s turned in an `LR` chart).
Geometry is deterministic, so golden-JSON tests catch drift.

**A cycle runs on from where it is entered.** A node's rank is one past the
last of those that lead to it, an edge that closes a cycle counting for
none: the one back to a node the walk came through, the walk starting at the
nodes nothing leads to and then at the rest, in the source's order.
`A --> B --> A` puts `A` above `B`.

**A flowchart edge never runs through a node between its ranks.** An edge
between neighbouring ranks is one straight segment from border to border.
An edge spanning more ranks (either way: a back edge of a cycle too) gets
a waypoint in each rank between, a narrow slot of its own in that rank's
order that the nodes step aside for; its `points` are the polyline from
its node's side facing the next rank, along each slot, to the far node's
facing side. Its label sits in a room kept for it across the rank of its
first waypoint, which no other line enters (a label no wider than the
wrapping width, 200 px by default); a wider one sits on the edge's first
segment, where it leaves its node, or on another (the longest first)
where that one has no room. Where several edges meet one side of a node
and one of them is bent, their ends spread along that side in the order
of where each comes from, so their lines and arrowheads stay apart; a
lone straight edge among them keeps the middle where the rest still fit
beside it, and an end off the middle of a round node or a diamond meets
its outline. Past 5000 waypoints in one chart (diagram text
is untrusted) every edge is drawn straight.

**A subgraph is a frame, a column of its own over the ranks of its members.**
No node outside it stands in it, the frame of a subgraph in another stands
inside that one's, and no other two overlap; the gap between two ranks grows
to hold the frames that end and begin there, and a frame is as wide as its
title. A link to a subgraph, or from one, ends at its frame, as Mermaid
draws it: it is drawn to a node the frame's ranks begin with (or from one
they end with) and cut where it meets the frame, and every such node ranks
after (or before) the link's other end. The tree lists such a subgraph's id
among its nodes, where a link names it, and no node is drawn for it; a
subgraph that holds no node is drawn as that node.

The written order of each rank is kept unless a few barycenter sweeps
find an order that crosses strictly fewer edges; such an order keeps the
members of a subgraph side by side in their rank. In a chart with subgraphs
the frames keep theirs over all their ranks, and the nodes and frames then
move toward what they are linked to. In any other chart with waypoints each
node then moves onto the mean of the nodes right above that feed it (a
node fed only by long edges, onto their waypoints), keeping its rank's
order and gaps, and the waypoints take the places nearest their own
feeders that the nodes leave: a chain of nodes with one feeder each stays
on one line. The gap after a rank there also fits the label of an edge
from it to the next rank, so the label stays on its own line. In such a
chart (and one with a two-way pair or a self-loop) a label also keeps off
other edges' lines: of the places beside its own line, the first that
crosses none, or else the one crossing the fewest; every label there
counts in the canvas.

Two edges between the same two nodes, one each way, run 6 px to either
side of the line between their centres, each on its own right, its label
on its own line. A self-loop is a small arc on its node's side away from
the flow (the right in `TB`/`BT`, the bottom in `LR`/`RL`), from border
to border, its label beside it; the canvas grows to hold both. Not routed
around anything yet: an edge between neighbouring ranks that cuts the
corner of a node beside its own (a wide fan-out).

**A class or ER diagram is laid out as a flowchart of boxes**, from the top
down or as its `direction` says, a wider gap between its ranks. A class is a box of compartments: its
first annotation and its name, then its attributes, then its methods, a
compartment with nothing in it left out; an entity is its alias or name over
its attributes, their types, names, keys and comments lined up in columns.
Each relation is an edge with the mark its operator names at each end — a
hollow triangle (`<|`), a filled or a hollow diamond (`*`, `o`), an arrowhead
(`<`), a ring at an interface's name (`()`) — or the crow's foot of its
cardinality (`||` two bars, `|o` a bar and a ring, `}|` a foot and a bar, `}o`
a foot and a ring, in words the same); dashed for `..`, its label in the
middle and a class relation's cardinalities beside its ends, on the side
with nothing under them. The interface of `foo --() bar` is a name of its
own at the lollipop's end, whatever class is called `bar`. A namespace is a
frame around its classes, its notes and the namespaces in it, as a subgraph is
around its nodes. A note is a box of its text, broken at a `<br>` or a `\n`,
in the rank above the class it is for, a dashed line between the two; one for
no class, or for a class the tree has none of, stands alone.

**Labels that would overlap stand in rows.** A flowchart (or state chart)
keeps the layout above unless two of its edge labels overlap there or two
of its drawn edges run on one line (an invisible link draws none); then it
is laid out again, and the second layout is kept where it has fewer of
both. In it the labels of the edges across the gap between two
neighbouring ranks (a bent edge's on the stretch it leaves its node by,
unless its first waypoint keeps it a room) stand in rows across that gap,
each centred on its own edge's line, no two in one row overlapping: of
every count of rows the labels fit in, the one whose rows plus the other
lines the label boxes cross come to the fewest, each label in the row
where its box crosses the fewest other lines and each row as deep as its
deepest label (a row can stay empty where leaving it out would cost a
label more lines). The gap grows to hold its rows and the ranks past it
move on. The ends at every side of a node that several edges meet spread
along it, so two edges drawn the same way between the same two nodes run
on two lines and the arrowheads into one side stay apart; where such a
pair also has an edge back, each further edge runs 12 px further out.
Past 32 labels or 96 lines across one gap (diagram text is untrusted),
that gap keeps no rows: its labels find their places as in a chart
without them.

**State diagrams lay out through the flowchart engine** via an adapter
(`layoutState`), not a second algorithm: states become rounded nodes,
transition `label`s become edge labels verbatim, and the `[*]`
pseudo-states become synthetic `__start`/`__end` nodes (a fixed-size
filled `statedot` and an empty-labeled `doublecircle`, a ring around a
filled dot — shapes only the adapter produces; flowchart source cannot
spell them). A composite state is a frame around the states whose `parent` it
is, as a subgraph is around its nodes, and the `[*]` of the transitions in it
is a start and an end of its own there (`__start:<id>`, `__end:<id>`). A
note is a box of its text (a `statenote`), broken at a line's end, a `<br>` or
a `\n`, where its state stands: before the state in the flow where it is
written `left of` it and after it where `right of`, a dashed line between
the two, which is no transition.

**HTML labels are measured, not asked for.** With HTML labels (§3), every
node and edge label line wider than `flowchart.wrappingWidth` wraps at its
spaces, greedily, as a browser wraps Mermaid's HTML label at its maximum
width; a word wider than the width keeps its line, as a browser lets it
overflow. The lines are measured with the same advance table as SVG text
and each box is sized for them, so a label that does not wrap lays out
exactly as it does as SVG text, and a wrapped one makes a narrower,
taller box in the same rank and order. No layout is read from a DOM — not
in SSR, not in a browser — so the geometry is the same wherever it is
computed. The scene then carries `htmlLabels: true` and the wrapped
`lines` of every node and edge label — a line is its text, or a markdown
line's runs (`{ text, type }`, type `normal`/`strong`/`em`), wrapped word by
word with each word keeping its style (a word ends only at a space, so one whose
style changes inside it, `**three**four`, stays on one line). SVG-text scenes
also carry the measured `lines`, without the `htmlLabels` flag. Every
label is measured as it is read (§4.1): decoded, one line per break, and a
bold run in the table's bold advance.

**Subgraph frames lie inside the canvas.** A frame reaches past its members
by its padding, and above them by its title band, so a subgraph holding a
node of the first rank or the first column would start above or left of the
canvas; the layout then moves the whole diagram until every drawn frame keeps
the canvas margin, as the right and bottom edges always did.
**A mindmap stands its root in the middle**, its branches to its right in
their order until half their height is placed and the rest to its left, each
node in a column past its parent, its children centered on it. Every node
keeps a band as tall as it, or as its children's bands, whichever is taller,
so no node reaches into another's band and none overlaps another. A text wraps
at 200px, Mermaid's `maxNodeWidth`, and the line from a parent to a child
curves from the parent's side to the child's, thicker from the root. Mermaid
lays a mindmap out by a force-directed layout, so the two drawings differ in
where the nodes stand; an `icon` is kept in the tree and printed, not drawn.

**A timeline stands its periods in columns over an axis**, what happened in
each in boxes below it, each box as tall as the text it wraps; a `TD` one runs
downward, its events beside their periods. A section is a box over its
periods. **A journey stands its tasks in columns**, who takes part under each,
over a face as high as its score (0 to 5, a higher score drawn at 5) and glad
above 3, sad below it. A section, or a period or a task where no section has a
name, takes one of three colours of the theme in turn.

`compileMermaid(source).toLayout()` exposes the
scene as a cached projection — reference-equal on repeated calls, null
for types without a geometric layout, laid out with the options the
document is drawn with (`layoutDiagram(doc, options)`) — so an editor
hit-tests against the boxes it sees without re-running layout.

### 6.1 Font and line-break contract

The default font stack is `Arial, Helvetica, sans-serif`, matching the Latin
advance table. Flowchart, state, sequence and block text reserves a full em for
non-ASCII code points (including arrows and circled digits). This is deterministic
headless sizing, not a promise of exact browser glyph metrics. Diamonds and
circles reserve room for the label rectangle inside their outline. Every edge
label and sequence note counts toward SVG bounds. Nested flowchart frames include
child frames, title widths, multiline title bands and padding.

For those four diagram families, a host can pass
`font: { family: 'Consolas, monospace', advance: 0.65 }` to rendering, compilation,
layout or `mermaidPlugin`. `family` is the actual CSS stack; `advance` is a
positive finite upper bound in em per code point in that stack. Bold adds 4%;
non-ASCII fallback reserves at least one em. This same width function sizes
nodes, containers, sequence actors/notes/messages, edge-label backgrounds and
HTML wrapping. Unbroken identifiers get a wider box rather than clipped text.
SVG labels keep their explicit line breaks; HTML flowchart/state labels wrap at
spaces. Custom fonts for class, ER, Gantt and injected renderers are outside this
contract. A host must qualify its chosen font and fallback glyphs in its browsers.

Do not override descendant `text` font family, size, weight or letter spacing
after layout. Setting only `theme.fontFamily` or CSS changes drawing without
changing metrics. Use the `font` option for customized metrics, or retain the
default typography and remove the CSS override. Large diagrams remain at their
readable natural size inside a horizontally scrolling host.

Real newlines and `<br>`, `<br/>`, `<br />` split labels. Markdown-string labels
(quoted backtick strings) also retain emphasis and their explicit newlines.
JarenJS preserves literal backslash sequences by default. For documents that
spell intended breaks as the two characters `\n`, pass `legacyLineBreaks: true`
to `parseMermaid`, rendering, compilation, layout or the Markdown plugin. It
converts only single backslash-n sequences in parsed AST `label`/`text` members,
before shared measurement and rendering; IDs, source code, directives, other
escapes and runs of two or more backslashes are unchanged. Entity-decoded text
is not reinterpreted, so `#92;n` remains a literal backslash-n even in this mode.
The option is idempotent and does not mutate a supplied document.

Reference Mermaid 11.16.1 renders literal backslash-n, real newlines, `<br>` and
`<br/>` as breaks in both SVG and HTML flowchart labels; its Markdown strings
also accept real newlines. Its double-backslash-n keeps one slash before a break.
JarenJS deliberately keeps all doubled slashes intact, and keeps compatibility
opt-in to preserve existing literal-text documents. See the
[Protosim adoption recipe](PROTOSIM-ADOPTION.md) and the official
[flowchart label documentation](https://mermaid.js.org/syntax/flowchart.html#markdown-strings).

### 6.2 Nested rectangular block diagrams

`block-beta` and `block` parse as canonical diagram type `block`. Supported
statements, one per line, are `columns N`, `columns auto`, `block:id["title"]`,
`id["label"]`, bare `id`, and `end`. Rectangular labels can be unquoted if they
contain no brackets; quoted labels can span real lines. IDs are ASCII identifiers
starting with a letter or underscore, then letters, digits, underscores or
hyphens. IDs are unique across the diagram. Container labels are optional.
Comments and configuration use the common parser. Columns default to `auto`
(one row), including inside a container. A positive column count wraps children
in source order; each column and row fits its largest child. The parser limits
columns to 1000 and nesting to 99 containers, and reports malformed input.

The AST root is `{ columns: number | 'auto', children: BlockNode[] }`. Each
node has `id` and `label`; containers also have `columns` and `children`.
Sizing is bottom-up; every container has 18px padding, an independent measured
title band, and 18px child gaps. Layout exposes leaf `nodes` and container
`subgraphs`; rendering uses SVG text, including when `htmlLabels` is set.
`toMermaid` prints canonical `block-beta` source, using `<br/>` for newlines.

Edges, column spans, spacer blocks, nonrectangular shapes, anonymous containers,
multiple declarations on one line, and block styling statements are not yet
supported and are refused. This is a defined subset of
[Mermaid block syntax](https://mermaid.js.org/syntax/block.html), not full block
diagram parity.

## 7. Rendering

`diagramToVnode` turns a `PositionedDiagram` into a tagged-array SVG
vnode rooted at `['svg', …]`, which the `@jarenjs/view` patcher creates
in the SVG namespace (an HTML label's `foreignObject` content in the HTML
one). It is synchronous, complete and **error-safe**: a
parse/layout failure returns an error vnode, never throws. `toSvgString`
is `renderToString` of that vnode — a valid standalone SVG with no
browser.

**Stable identity for editors.** In flowchart and state output, every
node group carries `data-id="<AST node id>"` and every edge group
carries `data-edge="<index>" data-from="<id>" data-to="<id>"`, where
the index is the edge's AST position — which is also its docPath tail,
so a click maps to a document member without translation. These are
plain data props on the vnodes: SSR emits them, event delegation reads
them, and the state renderer's root additionally carries the
`mm-state` class for theming. A frame is a group with the class `mm-cluster`.
That of a composite state, and of a subgraph a link names, stands for the
node the tree lists: it carries `mm-node` and `data-id` too, the id its links
carry as their `data-from` or `data-to`.

Every other type that draws something a reader can point at writes the same
markers (`src/render/marks.js`): a node is a group with the class `mm-node`
and `data-id`, its name in an `mm-label` text, and an edge an element with the
class `mm-edge`, `data-edge`, `data-from` and `data-to`, its label in an
`mm-edge-label` text. A sequence actor's head and foot boxes are both nodes of
the participant id and a message an edge (`data-edge` its position among the
messages); a class's or an entity's box is a node of its name and each
relation an edge (its position among the relations); a gantt row is a
node of its task id and a dependency connector an edge from the prerequisite
to the dependent task (its position among the connectors). A class relation
with a lollipop at one end also carries
`data-lollipop="from"` or `"to"`: that end's `data-from` or `data-to` is the
interface's written name, which is no node even where a class has the name,
so a reader keys no node on it. A class or ER drawing's `<title>` says which
it is, and its `<desc>` lists its relations as the source words them. A
mindmap's node is a node of its position in `nodes` (`data-id="0"` for the
root) and the line to it from its parent an edge (its position among the
lines, the parent's position its `data-from`), both of the class of their
branch's tone (`mm-tone-0` to `mm-tone-2`; the root takes none). A
timeline and a journey draw every text whole, so neither draws a node: each is
groups of the classes `mm-section`, `mm-item` (a period or a task) and
`mm-event`, a colour of three on each (`mm-tone-0` to `mm-tone-2`, its
section's, or its own where no section has a name), a task's face an `mm-face`,
with what they hold listed in the drawing's `<desc>`. A pie, a placeholder and
an error draw no node either. A node a `click` gave tooltip text carries
it as the text of its first child `<desc>`, which draws nothing and is escaped
like any label, so the author's text never becomes markup and the standalone
SVG stays well-formed whatever it holds. A sequence, class or state diagram's note is a group with the
class `mm-note`, its text the `text` in it (an HTML label's the `mm-note-text` element); a block frame a group with
`mm-block-group`, its heading the `mm-block-label` text; and a section after a
frame's first, when it has a label, the `mm-block-divider-label` text in the
frame. A render asked for tooltips (`tooltips: true` in the render options,
which `mermaidPlugin({ tooltips: true })` passes) also writes, where the
drawing does not show a name or label whole, a first child
`<desc class="mm-full-label">` holding it: in a gantt row whose name the
layout cut, the whole name. A `<desc>` is invisible: it
draws nothing and only gives the element an accessible description. A render
without the option writes none, so its SVG is byte-for-byte what it would be
if the option did not exist. The opt-in tooltips read exactly these markers.

**HTML labels.** A flowchart or state diagram the host renders with
`htmlLabels: true` (§3) draws each node label, edge label and subgraph title as a
`foreignObject` holding an XHTML `div` that carries the label's marker
class (`mm-label`, `mm-edge-label`, `mm-cluster-label`) and one block `div`
per line the layout measured (§6). The `foreignObject` covers the node box
(the edge label's background, a 20px band for a single-line subgraph title,
or the measured multiline title band);
the text is centered in it at 14px with line height 1.2 — the advance
table's, where Mermaid's HTML uses 1.5 — never wrapped again by the browser
and free to overflow rather than clip when the host's font runs wider than
the table. Its color is the theme's `--mm-node-text` (`--mm-edge-label-text`
for an edge), a custom property every root declares, or the `color` an
author's style names. The text is escaped like SVG text and nothing in it
is read as markup: it is read as SVG text reads it (§4.1), a `<br>` breaking
the line, a markdown string's runs drawn in `strong`/`em` (in SVG text, a
`tspan` with `font-weight="bold"`/`font-style="italic"` inside its line), and
an entity code decoded to text. No void element is written, so the standalone SVG stays
well-formed XML — but only a renderer that draws `foreignObject` (a
browser) shows its labels; a rasterizer or an SVG viewer that does not
shows none, so a host producing output for one leaves `htmlLabels` unset.
The node and edge markers are unchanged, and the tooltips read an HTML
label's lines as they read SVG text's.

The `@jarenjs/view` safe policy drops `foreignObject` and everything in it,
so an HTML-label diagram rendered through it loses its labels. That is why
the host, not the diagram, enables them (§3): a host that renders through
the safe policy and passes nothing keeps SVG text whatever a diagram's
config says. `safe: true` in the same render options keeps every label SVG
text even when `htmlLabels: true` is passed — the output is then the
SVG-text output, byte for byte.
