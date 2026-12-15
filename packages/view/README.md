# @jarenjs/view

User interfaces as JSON documents. This package defines the **Jaren vnode format** — the output vocabulary a view produces the way XSLT produces HTML — and ships the two renderers that consume it:

- a **keyed DOM patcher** (`createDomRenderer`): diff the previous vnode against the next, touch only what changed, reuse keyed nodes across reorders;
- an **SSR string renderer** (`renderToString`): the same JSON to an HTML string, no DOM required.

It owns vnode reconciliation and knows nothing about schemas, queries or state — a vnode is plain JSON, wherever it came from. App hosts and visual components use DOM APIs for mounting, events and browser interactions around this renderer. In practice a vnode comes from a [JSLT stylesheet](../json/docs/JSLT-FORMAT.md) compiled by [`@jarenjs/json`](../json), and the loop around it lives in [`@jarenjs/app`](../app). Its only runtime dependency is the pure, zero-dependency [`@jarenjs/core`](../core); no `eval`, CSP-safe.

The vnode grammar is published as JSON Schema in [`schemas/jaren-vnode.schema.json`](schemas/jaren-vnode.schema.json) — hand it to a constrained decoder and a language model cannot emit a document outside the *grammar*. That is a **structural** guarantee, not a safety one: a grammar-valid vnode can still carry `innerHTML`, an `on*` property or a `javascript:` URL, so validation alone does **not** make an untrusted document safe to render. Rendering an untrusted view — from a tenant, a remote service, a model — requires the [safe profile](#untrusted-views-the-safe-profile) below; the default renderers trust their input, exactly like writing the DOM by hand. The normative contract is [docs/VIEW-FORMAT.md](docs/VIEW-FORMAT.md).

## The format in one glance

```json
["main", {},
  ["h1", { "class": "title" }, "Todos"],
  ["ul", {},
    [["li", { "key": 1, "on": { "click": { "action": "toggle", "with": 1 } } }, "Buy milk"],
     ["li", { "key": 2 }, "Ship it"]]
  ],
  ["input", { "value": "", "on": { "input": "type" } }]
]
```

- **text** — a string or number renders as text;
- **element** — an array whose first item is a string tag: `[tag, props?, ...children]`;
- **list** — an array whose first item is *not* a string is spliced into its parent's children (exactly the shape a JSLT `[{"$apply": "$.todos[*]"}]` body produces);
- **skipped** — `null` and booleans render nothing, so `{"$if": ...}` conditions compose without wrapper nodes.

Four props are special: `key` (reconciliation identity), `on` (event bindings — opaque JSON handed to the renderer's `onEvent` hook, never functions), `memo` (a subtree-stability marker — see the performance contract), and `style` (string or object). Everything else writes through to the DOM as a property when the node has one, as an attribute otherwise; `true` renders a bare attribute, `false`/`null` remove it.

## Usage

### In the browser

```javascript
import { createDomRenderer } from '@jarenjs/view';

const render = createDomRenderer(document.getElementById('app'), {
  onEvent: (binding, event) => {
    // `binding` is the vnode's `on` JSON, verbatim — dispatch it yourself,
    // or let @jarenjs/app do this wiring for you
  },
});

render(['h1', {}, 'Hello']);
render(['h1', {}, 'Goodbye']);   // patches the text node in place
render.destroy();                // terminal teardown, idempotent
```

`render.destroy()` unmounts every mounted widget exactly once (pending mounts are canceled), empties the container, and turns every later `render` call into an exact no-op — including a scheduled flush that fires after destruction. The render boundary is **serialized**: a `render` entered synchronously from inside a widget hook or event callback (an `emit` chain) never nests — it queues behind the running patch, multiple nested requests coalesce to the latest vnode, and the queued tree is applied against the committed baseline, so no widget sees `update` before its `mount` returned or receives stale previous props.

Both renderers accept fragment roots without a wrapper. Pass `hydrate: true`
to adopt matching server DOM on the first trusted render; local mismatches
are repaired and widgets get fresh hosts. Safe mode rebuilds existing DOM.
Controlled text writes defer through composition and the final input event,
then settle with the caret preserved. With `controlled: 'focus'` they also
wait while the operator types: a focused control keeps its text through a
background refresh and is reconciled when it loses focus. The browser tests
cover these paths in Chromium, Firefox and WebKit; native OS IME audits
remain separate.

The renderer and the serializer read one property table
([VIEW-FORMAT §3](docs/VIEW-FORMAT.md#3-props)), so they write the same
attributes. An enumerated attribute — `spellcheck`, `draggable`,
`translate`, `autocorrect`, `contenteditable`, `writingsuggestions` — is
written with its own keyword: `spellcheck: false` and `spellcheck: 'false'`
both turn spell-checking off, where the boolean DOM property reads the
string `'false'` as on. An `aria-*` state given a boolean is written the
same way, as `"true"` or `"false"` (an empty ARIA value reads as not set).
`null`, `false` or a removed prop on a property that
is not boolean removes its attribute, so a removed `size` throws nothing and
a removed `href` leaves no link. `true` on a property that is not boolean
writes the empty attribute and a string on a number-typed property writes the
string, so `download: true` is a download with no name of its own and
`width: '100px'` never becomes `width="0"` — on the client as in the markup,
and through hydration. A tag that is not an element name
(`['Total:', 3]`, `[' ', …]`) throws a `TypeError` naming its JSON Pointer in
both renderers; `[null, 'Total:', 3]` is the list that was meant. A `form`
answers a member through its controls' names and ids
(`<input name="insertBefore">` is the form's `insertBefore`), so the renderer
reaches a form's children, attributes, listeners and parent through the DOM's
own accessors: a form whose controls are named after any DOM member renders,
patches, hydrates and binds as the markup says, in every mode, also in a
document without a `defaultView` (VIEW-FORMAT §5.6). Upgrade note: such a form
used to throw the pass, or hang it on a control named `parentNode`. The
renderer's bookkeeping on a node (its `on` bindings, a widget host's record)
lives under symbols, so no control's name can take it over; code that read a
node's `__jarenOn` or `__jarenWidget` finds nothing there now. `document`
answers the names of its `img`, `form`, `embed`, `object` and `iframe`
elements over its own members (`<img name="createElement">`), so the
renderer and the dialog helper fall back to the document's `Document`
interface where a creator is taken over that way, and read `getElementById`,
`querySelectorAll`, `activeElement`, `body` and `defaultView` through it
always: a page element named `createElement` no longer throws the next
frame, and a patch set on the `document` object for one of those other
members is not called (a patch of `createElement` still is).

### On the server

```javascript
import { renderToString } from '@jarenjs/view';

renderToString(['p', { class: 'note' }, 'a < b'])
// '<p class="note">a &lt; b</p>'
```

Text and attribute values are escaped, void elements render without end tags (inside an `svg` no element is void: `<input></input>` there reads as the DOM renderer builds it, and an element whose start tag ends the `svg` for an HTML parser — `br`, `div`, `p`, `span`, `table`, `font` with a `color`, `face` or `size`, and the rest of VIEW-FORMAT §6's list — is refused with a `TypeError` and dropped under `safe`; under an SVG `desc` or `title` the DOM renderer builds HTML elements, as a parser reads them), `key` and `on` produce no markup, and an inline handler value (`onclick: 'alert(1)'`, or a number or list under a handler's name) is omitted — the DOM renderer drops it too, so the two agree (VIEW-FORMAT §3). Upgrade note: `renderToString` used to write it as a live attribute, so the markup of a document that carried one changes and its handler is gone; bind actions with `on`. The text of an HTML `<style>` or `<script>` is the exception: it is raw text a browser never decodes, so it is written verbatim, and text holding the element's own end tag (or, in a script, an HTML comment opener) is refused with a `TypeError` where it used to be escaped into broken CSS or script (VIEW-FORMAT §6). On the client, `hydrate: true` adopts matching server DOM on the first trusted render, repairs local mismatches and gives widgets fresh hosts. Safe mode rebuilds existing DOM.

### With JavaScript in the middle

`h(tag, props, ...children)` builds the same JSON a stylesheet would, for hand-written views and tests. The shape helpers (`isTextNode`, `isElementNode`, `propsOf`, `keyOf`, `childrenOf`, `isSameNode`) are exported for anyone building another renderer over the format.

### Widgets — the imperative escape hatch

Some islands are irreducibly imperative: a virtualized grid, a canvas, a map, a third-party control. The reserved tag `jaren-widget` mounts a **registered widget** into a host element the patcher owns but never descends into ([VIEW-FORMAT §7](docs/VIEW-FORMAT.md)):

```json
["jaren-widget", {
  "name": "virtual-list", "key": "list", "class": "viewport",
  "props": { "rows": "$.rows", "rowHeight": 28 }
}]
```

```javascript
const render = createDomRenderer(container, {
  onEvent: (binding, event) => dispatch(binding, event),
  widgets: {
    'virtual-list': {
      mount(host, props, emit) { /* build DOM, measure, listen */ return state; },
      update(handle, props, prevProps) { /* re-window the visible rows */ },
      unmount(handle) { /* timers, listeners and observers die here */ },
      ssr: (props) => ['ul', { class: 'list' }],   // declarative fallback
    },
  },
});
```

`name`/`props`/`tag` configure the widget (the host tag defaults to `div`); every other prop — `key`, `class`, `on`, ... — applies to the host element as usual, and the widget node has no vnode children (the widget owns the host's subtree). `props` is compared **by reference**: with the JSLT memo option, unchanged state yields reference-equal props, so an untouched widget is never called. `mount` runs after the host is connected (grids can measure) and returns a handle threaded to `update`/`unmount`; `unmount` runs exactly once when the widget leaves the tree, even when an ancestor subtree is replaced. A throwing `mount` or `update` **poisons** the widget instead of corrupting it: siblings and the frame still complete, the first error surfaces after the frame settles, and the next render that revisits the widget replaces it with a fresh lifecycle (`unmount` runs on the old instance only when its `mount` had succeeded). `emit(binding, event)` delivers ordinary event bindings to `onEvent` — a widget composes runtime data (the clicked row id) into the binding its props carry instead of inventing an action vocabulary. `mount` also receives a fourth argument, the renderer's frozen `{ widgets, document }`, so a widget that renders vnodes of its own (a dialog's content) renders them with the registry it was mounted from. `renderToString(vnode, { widgets })` serializes the host around the widget's `ssr(props)` vnode — still pure, nothing mounts; a host on a void element (`tag: 'input'`) is written alone, with no end tag and no fallback (VIEW-FORMAT §7.4).

## Untrusted views: the safe profile

The default renderers **trust** their input. A vnode is plain JSON, and the
default `createDomRenderer`/`renderToString` write whatever it says — including
`innerHTML` and `javascript:` URLs. (An inline handler *value* is the
exception: neither renderer writes one under an event handler's name, so
`onclick: 'alert(1)'` is omitted from the markup and never set on the node; a
function handler is assigned to the node's property by the DOM renderer.) For a
source-authored view that is exactly right; it is the equivalent of writing the
DOM by hand, and it is why the grammar's guarantee is *structural*, not a
sanitizer. Validating a document against the vnode schema proves it is
well-formed, **not** that it is safe to render.

When a view arrives from somewhere you do not control — a tenant, a remote
service, a language model — pass `{ safe: true }`:

```js
renderToString(untrustedVnode, { safe: true });
createDomRenderer(container, { safe: true, onUnsafe: (i) => log(i) });
```

`onUnsafe` receives one `{ kind, name }` per tag, prop, event binding or
widget the policy removed; a prop with no value (`null`, or one a frame drops)
removed nothing and is not reported (upgrade note: it used to be). A DOM root
also reports, once and without removing anything, `{ kind: 'id', name }` for a
prefixed id its page already holds outside the root (`jaren-u-name` on a host
element beside a document declaring `name`): the two elements share the id.
Likewise `{ kind: 'name', name }`, once, for a prefixed name of `document` the
root writes that a page element outside the root already holds, looked up as
the pass ends: `document[name]` then answers both. A name of `document` is the
`name` of a `form`, `img`, `embed`, `object` or `iframe`, the id of an
`object`, and the id of an `img` that has a `name` too. So a page
`<object id="jaren-u-logo">` collides with the root's `img` named `logo`, and
a page `<form name="jaren-u-pic">` with a named `img` of the root whose id is
`pic`.

Both build the **same** policy ([`createSafePolicy`](src/safe.js)), so the
client and the server neutralize an attack identically. In safe mode:

- **tags** are restricted to an allow-list of inert HTML and SVG elements —
  `script`, `iframe`, `object`, `style`, `link`, `foreignObject` and the rest
  are dropped, and so is any tag whose *name* is not a bare identifier (which
  closes structural injection through a tag like `div><img …`);
- **property names** must be bare identifiers too (closing attribute-name
  injection), may not begin with `on`, may not be an HTML-parsing sink
  (`innerHTML`, `outerHTML`, `srcdoc`, …), and may not be `is` (which upgrades
  an element to a registered customized built-in on parse);
- **URL attributes** (`href`, `src`, …) are filtered through the `sanitizeUrl`
  deny-list; **inline styles** carrying `expression(` or a script-scheme
  `url()` are dropped;
- **a prop value** must be a string, a number, a boolean or `null` (a
  `multiple` select's `value` may be a list, `style` an object of such
  values): a list or an object is dropped instead of being written as its
  text, which the URL and style checks do not read and which throws for an
  object whose `toString` is not a function. Upgrade note: such a value used
  to be written as its text;
- **`on` event bindings and `jaren-widget` nodes are stripped** — an untrusted
  document must not bind the host's actions or mount imperative JavaScript, so
  safe-mode views are display-oriented;
- **a form submits nowhere**: `action`, `method`, `target` and `enctype` on a
  form and `formaction`/`formmethod`/`formtarget`/`formenctype`/`formnovalidate`
  anywhere are dropped, and every form is `method="dialog"`. Upgrade note: a
  safe form used to keep a sanitized `action` and its `method`;
- **ids live in the render's namespace**: every declared id, every id
  reference (`for`, `form`, `list`, `popovertarget`, `commandfor`, `headers`,
  the `aria-*` relations, `#fragment` hrefs, `url(#…)`) and `name` on `form`,
  `img`, `embed`, `object` and `iframe` are prefixed with `idPrefix`, so the
  document's references resolve among its own elements and none reaches or
  shadows the host's. Absent, the serializer writes `jaren-u-` and each live
  safe DOM root of a page takes the first default namespace no other holds
  (`jaren-u-`, then `jaren-u2-`, …) until `destroy()` (VIEW-FORMAT §8
  rule 7), so two untrusted documents on one page do not share one. A page
  serializing several gives each its own `idPrefix`, on both renderers. Upgrade note: these used to be written as given; a second
  root on a page used to share `jaren-u-` too.

A companion schema,
[`schemas/jaren-vnode-safe.schema.json`](schemas/jaren-vnode-safe.schema.json),
gates the structural half (tag and property *names*) at validation time as
defense in depth. It cannot read a `javascript:` scheme out of a string, so
the **runtime policy is authoritative**: validate with the safe schema *and*
render with `{ safe: true }`.

**What safe mode is, and is not.** It reduces the attack surface of an
untrusted *view* to a display: it strips script, raw-HTML sinks, inline and
`on` handlers, widgets, and unsafe URLs, and the client and server strip
identically. It is **not a complete sandbox** — the allow-list still includes
anchors, controls and media, so native navigation, focus and network loads
remain possible; treat safe mode as one layer under a
Content-Security-Policy, not a replacement for one. It also applies to the
**renderer only**: [`@jarenjs/app`](../app) forwards `safe` to the renderer, while
an app document names host actions, effects and subscriptions, so a safe
*view* does not make an untrusted *app document* safe — run only self-authored
app documents. Automated Chromium/Firefox/WebKit tests cover controlled inputs,
composition and multiple-select behavior. Native OS IME and assistive-technology
qualification and a Trusted Types integration remain separate work.

### Untrusted *interactive* views: `safe: 'interactive'`

A host that must render an untrusted app that responds to the user, and cannot
put it in a sandboxed frame, passes `safe: 'interactive'`. Tags, names, sinks,
URLs, style and values go through the **same** policy decisions as
`safe: true` — the attack corpus renders to the same bytes under both — and
two things are kept: `on` bindings that are JSON data on a gesture event, and
the widgets the host grants by name.

```js
import { createDomRenderer, renderToString } from '@jarenjs/view';

const chart = {
  mount(host, props) { host.textContent = props.points.join(' '); },
  ssr: (props) => ['span', { class: 'chart' }, props.points.join(' ')],
};
const map = { mount() {} };
const untrusted = ['div', {},
  ['button', { onclick: 'steal()', on: { click: { action: 'add', with: { n: 1 } } } }, 'Add'],
  ['img', { src: 'javascript:alert(1)', alt: 'x', on: { error: 'add' } }],
  ['jaren-widget', { name: 'chart', props: { points: [3, 1, 2] } }],
  ['jaren-widget', { name: 'map' }]];
const options = {
  safe: 'interactive',
  widgets: { chart, map },
  capabilities: { widgets: ['chart'] }, // map is registered, not granted
  onUnsafe: (info) => console.warn(info),
};

renderToString(untrusted, options);
// -> '<div><button>Add</button><img alt="x"><div><span class="chart">3 1 2</span></div></div>'
// onUnsafe: prop onclick, event error, prop src, widget map

const render = createDomRenderer(document.getElementById('app'), {
  ...options,
  // a click on Add delivers the binding verbatim, with a frozen data
  // projection of the event: never the Event, never a node
  onEvent: (binding, event) => console.log(binding, event.type, event.shiftKey),
});
render(untrusted);
```

| | `safe: true` | `safe: 'interactive'` |
|---|---|---|
| tags, prop names, URLs, style, values | sanitized | the same decisions |
| `on` bindings | stripped | kept when JSON data on `click`, `dblclick`, `mousedown`, `mouseup`, `pointerdown`, `pointerup`, `keydown`, `keyup`, `input`, `change`, `submit`, `reset`, `blur` or `focusout`; every other type dropped |
| what `onEvent` receives | (never called) | a frozen data projection: primitive fields, a `target` slice of `value`/`checked`/selection, `preventDefault()`, `stopPropagation()`; nothing typed into a password field or inside a widget |
| widgets | stripped | only names in `capabilities.widgets`, with data props and an allowed host tag; the widget's context carries the profile to any content it renders |
| forms | submit nowhere (`method="dialog"`) | the same; a `submit` reaches the app only through its binding, default prevented |
| ids and id references | prefixed with `idPrefix` | the same, shared with granted widgets' content |
| controlled inputs | attributes only | an `input`'s `value`/`checked` reasserted to its attributes, a `textarea`'s and a `select`'s `value` serialized as trusted mode writes it (the text, `selected` options) and reasserted, so state resets a field the user edited (never a `file` input's) |

Events that fire with no gesture (`load`, `error`, `toggle`, animation and
transition events, `autofocus`'s `focus`, hover, `scroll`) cannot be bound.
Like `safe: true`, the profile does not stop network loads to other origins
(a URL is checked for its scheme only) or an overlay imitating the host:
**a sandboxed frame remains the stronger isolation**, and the profile belongs
under a Content-Security-Policy. The contract, with every bound, is
[VIEW-FORMAT §8.1](docs/VIEW-FORMAT.md#81-the-interactive-profile).

### Shared view helpers — `@jarenjs/view/helpers`

The `./helpers` subpath is the single home for the small view-layer helper kernel that the suite's visual components (`@jarenjs/calc`, `@jarenjs/md`, `@jarenjs/mermaid`) share, so no component re-implements them:

- **SVG builders over `h()`** — `svgRoot(className, width, height, theme, children, key?)`, `group`, `rect`, `circle`, `line`, `path`, `polyline`, `polygon`, `textAt`, `textLines`, plus the geometry guard `num` and the path-string builder `polylinePath`. `svgRoot` takes the root `class` and (via `theme.cssVars`) the CSS variables from the caller.
- **`sanitizeHref(url)`** — the strict URL **allow-list** (http/https/mailto/`#`/`/`/`.`) for link hrefs from a constrained producer, such as a Mermaid `click` directive. It rejects a scheme-less relative reference like `image.png`.
- **`sanitizeUrl(url)`** — the URL **deny-list** for hrefs and image sources authored in ordinary content: it rejects only `javascript:`, `vbscript:`, `file:` and `data:` other than a raster image, and passes everything else, relative references included. This is what `@jarenjs/md` filters link destinations through. Both return the trimmed URL or `null`, and `null` means *drop the attribute*.
- **`encodeUrlAttribute(url)`** — percent-encodes a URL that has already passed a sanitizer, byte by byte from its UTF-8, for an attribute: the reserved characters that carry URL structure stay, an existing `%XX` octet is kept, a lone `%` is encoded. The brackets of an IPv6 literal host (`http://[::1]:8080/`) stay too, since `%5B::1%5D` is no host; a bracket anywhere else is encoded. Upgrade note: the brackets of an IPv6 host used to be encoded, which made the link unparseable.
- **`resolveTheme(themes, prefix, nameOrOverrides?)`** — the prefix-driven mechanics behind each component's `createTheme`: a name-or-overrides object resolved to `{ name, tokens, cssVars }`, stamping every token as `--<prefix>-<kebab-case-key>`. Components keep their own token tables; the resolution logic lives here once. The pure `kebabCase` transform it uses comes from [`@jarenjs/core/string`](../core). One documented quirk (behavior preserved, test-asserted): when passed an *overrides object* that carries a `theme` key, that key is spread into the returned `tokens` and therefore surfaces as a `--<prefix>-theme` CSS variable — the base-selecting key leaks into the output rather than being stripped.

- **`createProjectionMemo({ compile, toVnode, docToVnode, memoLimit? })`** — the memo pair a component's `view()` projection is built on: an LRU-memoized `compile(source)` (string-keyed, default limit 32) and a reference-stable `view(sourceOrDoc)` that projects a source string through the compile memo or an already-parsed document through a WeakMap keyed on its identity. `@jarenjs/md` and `@jarenjs/mermaid` build their component-layer `view()` on it — reference stability is what lets an unchanged input patch in O(1).

Import the whole barrel (`@jarenjs/view/helpers`) or a single module (`@jarenjs/view/helpers/svg`, `@jarenjs/view/helpers/theme`).

### Host tokens — `@jarenjs/view/styles/tokens.css`

The suite's SVG components (`@jarenjs/mermaid`, `@jarenjs/calc`, `@jarenjs/charts`) take `theme: 'host'`, which stamps each colour as a link to a host token with the default palette as its fallback. `@jarenjs/view/styles/tokens.css` defines every one of those names — colours light and dark, the two radii, the `--font` / `--mono` family stacks and the spacing scale — so importing it is all a host needs for the links to resolve. Import it, or define these names yourself ([DESIGN §2](../../docs/DESIGN.md#2-the-site-token-vocabulary-the-host-token-contract) is the list):

```javascript
import '@jarenjs/view/styles/tokens.css';   // or `@import '@jarenjs/view/styles/tokens.css';` in your stylesheet
import { createTheme } from '@jarenjs/mermaid';

createTheme('host').cssVars['--mm-node-fill'];  // 'var(--accent-soft, #dbeafe)': the diagram follows --accent-soft
document.documentElement.classList.add('dark'); // every host-linked SVG turns dark on the spot, no re-render
```

How dark is selected:

- light on `:root`, and on any `.light` or `[data-theme="light"]` subtree;
- dark on any `.dark` or `[data-theme="dark"]` element — the file never turns dark on its own;
- to follow the reader's system scheme, import `@jarenjs/view/styles/tokens-system.css` instead: the same file plus the dark colours under `prefers-color-scheme: dark`, unless the root element carries `.light` or `[data-theme="light"]`.

The family stacks name Inter and JetBrains Mono first; the file loads no fonts, so a host that wants those faces serves them itself. The component stylesheets' own chrome follows the same three selections: their dark rules key on `.dark` or `[data-theme="dark"]`, and `tokens-system.css` reaches them through the `--jaren-scheme` property it sets on the root (read with a container style query; an engine without those keeps that chrome light and the tokens dark).

### Class-built apps — `@jarenjs/view/styles/ui.css`

A view that names classes instead of carrying a stylesheet of its own gets a small vocabulary here: layout, a card, a toolbar, a table, a badge, a status line, an empty state and buttons. The sheet sits beside the token file because it reads nothing else: every colour, radius, font and step is a [host token](#host-tokens--jarenjsviewstylestokenscss), so light and dark follow whatever selects the tokens and the sheet itself has no dark rule. Its rules:

- a literal colour appears only as the fallback of a `var()`, the token file's light value, so the sheet renders in a host that defines some of the names and not others (a status text reads `var(--ok-ink, var(--ok, …))`, falling back to the base colour where a host has no `-ink` step);
- every inline edge is a logical property (`margin-inline-start`, `border-block-end`, `text-align: start`), so a right-to-left document mirrors without a rule of its own;
- every interactive part shows a 2px accent outline on `:focus-visible`;
- the one movement, a pressed button settling a pixel, sits behind `prefers-reduced-motion: no-preference`;
- every class carries the `jaren-` prefix, so the sheet cannot restyle a host's own `.card` or `.badge`;
- it has no `@import` and no `url()`, so a host may inject its text into a document as it is.

```javascript
import '@jarenjs/view/styles/tokens.css';
import '@jarenjs/view/styles/ui.css';
```

| Class | What it is | Example |
|---|---|---|
| `.jaren-stack` | a vertical flow with a gap between its children | `<div class="jaren-stack">…</div>` |
| `.jaren-cluster` | a wrapping row of items, centred on one line | `<div class="jaren-cluster">…</div>` |
| `.jaren-spacer` | takes the free space in a row, pushing what follows to the end | `<span class="jaren-spacer"></span>` |
| `.jaren-card` | a bordered surface with the card radius and padding | `<section class="jaren-card">…</section>` |
| `.jaren-card-head` | a card's title row: the heading takes the slack, the last child sits at the end | `<header class="jaren-card-head"><h3>Orders</h3><button class="jaren-button">New</button></header>` |
| `.jaren-toolbar` | one wrapping row of actions with a rule beneath | `<div class="jaren-toolbar" role="toolbar">…</div>` |
| `.jaren-table-scroll` | a bordered wrapper that scrolls a wide table sideways | `<div class="jaren-table-scroll" tabindex="0"><table class="jaren-table">…</table></div>` |
| `.jaren-table` | a full-width table with ruled rows and a muted header | `<table class="jaren-table">…</table>` |
| `.jaren-badge` | a capsule label, neutral | `<span class="jaren-badge">draft</span>` |
| `.jaren-badge-accent` | the badge in the accent tint | `<span class="jaren-badge jaren-badge-accent">new</span>` |
| `.jaren-badge-ok` | the badge in the success tint and ink | `<span class="jaren-badge jaren-badge-ok">paid</span>` |
| `.jaren-badge-warn` | the badge in the warning tint and ink | `<span class="jaren-badge jaren-badge-warn">due</span>` |
| `.jaren-badge-fail` | the badge in the failure tint and ink | `<span class="jaren-badge jaren-badge-fail">refused</span>` |
| `.jaren-status` | a line of text led by a round mark, neutral | `<span class="jaren-status">idle</span>` |
| `.jaren-status-ok` | the status in the success colour | `<span class="jaren-status jaren-status-ok">synced</span>` |
| `.jaren-status-warn` | the status in the warning colour | `<span class="jaren-status jaren-status-warn">behind</span>` |
| `.jaren-status-fail` | the status in the failure colour | `<span class="jaren-status jaren-status-fail">offline</span>` |
| `.jaren-empty` | what a region shows while it holds nothing: centred, muted, a dashed edge | `<div class="jaren-empty"><p>No orders yet</p></div>` |
| `.jaren-button` | a button (or a link drawn as one) on the surface | `<button class="jaren-button">Cancel</button>` |
| `.jaren-button-primary` | the button in the solid accent, with its text colour | `<button class="jaren-button jaren-button-primary">Save</button>` |
| `.jaren-button-danger` | the button in the failure tint and ink | `<button class="jaren-button jaren-button-danger">Delete</button>` |
| `.jaren-button-ghost` | the button without a surface or an edge until hovered | `<button class="jaren-button jaren-button-ghost">More</button>` |
| `.jaren-button-small` | the button one step smaller | `<button class="jaren-button jaren-button-small">Edit</button>` |

A disabled button (`disabled`, or `aria-disabled="true"` on a link) is dimmed. The form chrome that `@jarenjs/app` renders has its own sheet beside the renderer, [`@jarenjs/app/styles/forms.css`](../app/README.md#the-forms-stylesheet--jarenjsappstylesformscss), because the `jaren-form-*` classes are the app renderer's output and this package knows nothing about forms.

## Performance contract

The patcher's first check is `oldVnode === newVnode` — a reference-equal subtree is skipped in O(1), unexamined. This is designed to meet the JSLT engine's structural sharing and its `memo` option (an unchanged input subtree flows to the output by reference; `@jarenjs/app` compiles every view with `memo: true`), so views re-render in time proportional to what changed, not to the size of the page. Vnodes are never mutated or annotated by the renderer: frozen documents, cached documents and shared subtrees are always safe.

Measured, not claimed — run `npm run benchmark:view` for your own numbers, and the [benchmarks page](https://jarenjs.github.io/#/benchmarks?suite=view) publishes the latest full run with its date and machine. Two different costs get measured on a 1000-row table (output equality with React and preact asserted before timing), and keeping them apart is what makes the numbers readable:

- **The format.** A vnode is a tagged array — an array literal plus a plain object — and the renderer, patcher and SSR accept it from any producer. A **hand-written view building tagged arrays directly is the fastest element builder in the table: ~<!--fact:view.vsReact-->2.1<!--/fact-->× faster than React's production `createElement`**, ~<!--fact:view.vsPreact-->3.3<!--/fact-->× faster than preact's `h()`. Writing views by hand is fully supported; the stylesheet is opt-in per view.
- **The engine.** A JSLT stylesheet is a view as *data* — schema-validated, serializable, storable, and renderable from an untrusted source through the [safe profile](#untrusted-views-the-safe-profile) — and running that document through the generic dispatcher costs **~<!--fact:view.engineCost-->15.8<!--/fact-->× the hand-written build**. That is the published price of a capability none of the rivals has a mode for: a JSX view is code by construction, so there is no data-driven React number to compare against.
- **The re-render path.** An **unchanged document re-renders in O(1)** — the memoized transform returns the previous output by reference and the patcher skips it whole — and the vnode-level `memo` marker gives hand-written producers the same subtree skip (~<!--fact:view.memoSkip-->11.8<!--/fact-->× over the child scan). For a one-row copy-on-write update the memo cuts the stylesheet frame ~<!--fact:view.memoFrame-->2.0<!--/fact-->× against its own no-memo path; <!--fact:view.fastestFrame-->at this table size the hand-written view plus a full diff and the memoized stylesheet are level as the fastest frame: 1.2× apart, inside the 1.4× the suite's processes disagreed by<!--/fact-->, and that is on the page too. SSR lands within ~<!--fact:view.ssrBand-->1.3–2.4<!--/fact-->× of `preact-render-to-string` depending on the route, on byte-identical output.

When a producer cannot preserve the reference — it rebuilds its tree but knows a region did not change — the **`memo` prop** says so declaratively (VIEW-FORMAT §5.5): two same-node vnodes carrying equal `memo` values skip reconciliation exactly like reference-equal ones. It is a producer-owned assertion, `key`'s sibling: equal markers promise identical subtrees, and a violated promise means stale output. Measured on a reallocated parent over 10 000 shared children, the marker removes the whole per-child scan: <!--fact:view.memoMarker-->about **452 µs** to walk the children looking for `===` skips versus about **38.4 µs** with the marker — **11.8×**<!--/fact-->, and the gap widens with the child count (`npm run benchmark:view`). `@jarenjs/charts`' streaming sessions are the reference consumer.

Children reconcile with a head/tail sweep plus a key map for the middle: keyed siblings move their real DOM nodes instead of recreating them; unkeyed siblings patch positionally. Event bindings are data stored on the node behind one shared proxy listener per event type — re-rendering rebinds by assignment, never through `addEventListener`.

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.view-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/view` | JavaScript | declared |
| `@jarenjs/view/helpers` | JavaScript | declared |
| `@jarenjs/view/helpers/dialog` | JavaScript | declared |
| `@jarenjs/view/helpers/focus` | JavaScript | declared |
| `@jarenjs/view/helpers/index` | JavaScript | declared |
| `@jarenjs/view/helpers/memo` | JavaScript | declared |
| `@jarenjs/view/helpers/metrics` | JavaScript | declared |
| `@jarenjs/view/helpers/svg` | JavaScript | declared |
| `@jarenjs/view/helpers/theme` | JavaScript | declared |
| `@jarenjs/view/helpers/url` | JavaScript | declared |
| `@jarenjs/view/schemas/jaren-vnode-safe.schema.json` | schema | — |
| `@jarenjs/view/schemas/jaren-vnode.schema.json` | schema | — |
| `@jarenjs/view/styles/tokens.css` | asset | — |
| `@jarenjs/view/styles/tokens-system.css` | asset | — |
| `@jarenjs/view/styles/ui.css` | asset | — |
| `@jarenjs/view/package.json` | metadata | — |
<!--/fact-->

## Development

Unit tests live in `test/view/` at the repository root (`npm run test:view`), including the minimal DOM stub they run against. Fragment roots, DOM-adopting hydration and memoized subtree skipping are supported; their contracts are in [VIEW-FORMAT](docs/VIEW-FORMAT.md). See the repository [README](../../README.md) for the full suite documentation and [ROADMAP](../../docs/ROADMAP.md) for planned work.
