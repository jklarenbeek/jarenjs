# @jarenjs/app

Collection, search, formula and run resources are injected and disposed by their host. Follow the [combined public composition](../../docs/ADOPTION-EVIDENCE.md) for bounded observations, page ownership and explicit platform/manual qualifications.

Applications as JSON documents. This package rebuilds [hyperapp](https://github.com/jorgebucaran/hyperapp)'s dispatch loop on the Jaren suite and pushes its philosophy — *everything is data* — the rest of the way: hyperapp made effects and subscriptions data but kept actions and views as JavaScript functions; here **the whole application is one JSON value**:

| Slot | Written as | Compiled by |
|---|---|---|
| `state` | a JSON document | — |
| `view` | a [JSLT stylesheet](../json/docs/JSLT-FORMAT.md) producing [vnodes](../view/docs/VIEW-FORMAT.md) | `@jarenjs/json/jslt` |
| `actions` | named [query documents](../json/docs/QUERY-FORMAT.md) producing transitions, or `$await` actions continuing with an effect's result | `@jarenjs/json/query` |
| transitions | next state, or an RFC 6902 **JSON Patch** | `@jarenjs/json/patch` |
| `subs` | entries with an EBV `when` query deciding liveness | `@jarenjs/json/query` |

Everything compiles **once** at `createApp` time; the running loop only calls specialized closures — the same design contract as every other Jaren engine. JavaScript enters at named, registered boundaries only: effect and subscription handlers, the `compileTypeTest` hook, the `validateState` invariant hook. No `eval`, CSP-safe, and the entire app is serializable: snapshot it, diff it, ship it over the wire, or have a constrained decoder generate it — an LLM cannot emit a syntactically invalid program in this framework.

The document contract is [docs/APP-FORMAT.md](docs/APP-FORMAT.md).

## A complete app

```javascript
import { createApp } from '@jarenjs/app';

const app = createApp({
  "$app": "0.1",
  "state": { "count": 0 },

  "view": [
    { "match": "$", "body":
      ["main", {},
        ["h1", {}, "Count: ", "$.count"],
        ["button", { "on": { "click": "inc" } }, "+"],
        ["button", { "on": { "click": { "action": "add", "with": 10 } } }, "+10"]] }
  ],

  "actions": {
    "inc": { "patch": [{ "op": "replace", "path": "/count",
                         "value": { "$add": ["$.count", 1] } }] },
    "add": { "patch": [{ "op": "replace", "path": "/count",
                         "value": { "$add": ["$.count", "$payload"] } }] }
  }
}, { node: document.getElementById('app') });
```

### The same app, by code

`@jarenjs/linq/app` writes that document from typed builders — the
initial state derived from the state schema's defaults, the view the
JSLT pen's stylesheet, the actions captured over `$`/`$event`/`$payload`
and their patch pointers derived from the state shape — and answers the
state's JSON Schema beside it for `validateState`:

```javascript
import { action, bind, defineApp, replace, transition } from '@jarenjs/linq/app';
import { rule } from '@jarenjs/linq/jslt';
import * as s from '@jarenjs/linq/schema';

const counter = defineApp({
  state: s.object({ count: s.integer().default(0) }),
  view: [rule('$', (v) => ['main', {},
    ['h1', {}, 'Count: ', v.get('count')],
    ['button', { on: { click: 'inc' } }, '+'],
    ['button', { on: { click: bind('add', { payload: 10 }) } }, '+10'],
  ])],
  actions: {
    inc: action((st) => transition({
      patch: [replace((c) => c.get('count'), st.get('count').add(1))],
    })),
    add: action((st, x) => transition({
      patch: [replace((c) => c.get('count'), st.get('count').add(x.payload))],
    }), { payload: s.integer() }),
  },
});

createApp(counter.document, { node: document.getElementById('app') });
```

It is the same application — the test suite boots both and compares
them frame for frame. The mapping table, every refusal and the
member-name escape this example's `get('count')` spells are
[APP-PEN.md](../linq/docs/APP-PEN.md); this package depends on none of
it.

## The view

The view is a JSLT stylesheet: rules match state by location (JSONPath) and shape (JSON Schema, via `compileTypeTest`), bodies are query documents producing vnodes, and `$path`/`$root` are in scope — a rule rendering `/todos/3` can embed its own pointer in an event binding, which is why there are no payload-creator functions anywhere.

## Actions and transitions

An action document is evaluated with `$` bound to the current state, `$event` bound to serializable event data (`{ type, value, checked, key }`) and `$payload` bound to the binding's `with` value. A binding can request more of the event declaratively — `{ "action": "selectRow", "with": { "id": "$.id" }, "event": ["shiftKey", "ctrlKey"] }` adds those members to `$event` from a closed allow-list of serializable fields (modifier keys, pointer coordinates, selection offsets, ...), and the `eventFields` option registers named JS extractors for anything the allow-list can't serialize (APP-FORMAT §3.1/§5.4). It returns a **transition**:

```json
{ "state":   "the next state, whole — optional",
  "patch":   "an RFC 6902 patch applied copy-on-write — optional",
  "effects": [{ "run": "http", "with": { "url": "/api" } }] }
```

Returning nothing is a no-op. State updates are immutable and structure-sharing (the patch engine's copy-on-write), which feeds the renderer's `oldVnode === newVnode` fast path.

## Effects and subscriptions

Side effects stay at the edges, as registered handlers:

```javascript
createApp(doc, {
  node,
  effects: {
    http: (props, dispatch) =>
      fetch(props.url).then((r) => r.json()).then((data) => dispatch(props.done, data)),
  },
  subs: {
    interval: (props, dispatch) => {
      const id = setInterval(() => dispatch(props.tick), props.ms);
      return () => clearInterval(id);       // cleanup
    },
  },
});
```

Subscription entries in the document carry a `when` query; after every state change the loop starts and stops handlers to match (`{ "run": "interval", "with": { "ms": 1000, "tick": "tick" }, "when": "$.running" }`). A broken `when` fails **closed** — a broken rule must never keep side effects alive — and is reported through `onError`.

## Async tasks

Async work follows a documented convention — **correctness lives in state, cancellation lives in the host** — with one shipped helper packaging the host half:

```javascript
import { createTaskEffect } from '@jarenjs/app';

// state:  "tasks": { "list": { "id": 0, "status": "idle", "error": null } }
// start:  patch increments /tasks/list/id AND the effect's with.id
//         carries the same increment expression (evaluated pre-transition!)
// finish: the completion action guards { "$eq": ["$payload.id", "$.tasks.list.id"] }
//         and yields the empty sequence for anything stale
effects: {
  http: createTaskEffect((props, signal) =>
    fetch(props.url, { signal }).then((r) => r.json())),
}
```

The helper aborts a slot's in-flight predecessor (`mode: "switch"`, the default — `"exhaust"`, `"concat"` and `"parallel"` pick the other per-slot concurrency semantics), dispatches `done` with `{ id, result }` on resolve and `fail ?? done` with `{ id, error }` on failure — `error` a string by default, or the JSON an optional `projectError(err, props)` returns (the door for a structured HTTP failure: status, code, safe details; anything non-JSON falls back to the string) — and dispatches nothing for an abort. The abort is only an optimization — an aborted request may already have resolved — so the state-side id guard is the guarantee: out-of-order and polling responses are rejected by construction. The handler exposes `cancel(slot)`/`cancelAll()`/`dispose()`; `app.destroy()` disposes it automatically. The full convention, with a runnable worked example the test suite executes verbatim, is [docs/TASKS.md](docs/TASKS.md).

## Awaiting an effect in the document

An action can also await an effect and continue with its result, so the whole flow — start, request, success, failure — is one action a model writes and the meta-schema holds a constrained decoder to. `{ "$await": … }` commits its `start` transition, runs the registered effect with the props `with` reads from the state the start produced, and continues with `then` (`$result` bound) or `catch` (`$error`, a `{ code, message }`) in a transaction of its own. A newer await on the same slot — the action's name unless `slot` names one — aborts the one in flight, and that one never applies its result, whichever order the responses arrive in; `stop()` and `destroy()` abort every await in flight ([APP-FORMAT §3.3](docs/APP-FORMAT.md)):

```javascript
import { createApp } from '@jarenjs/app';

const app = createApp({
  "state": { "status": "idle", "query": "", "users": [], "error": null },
  "view": [{ "match": "$", "body": ["p", {}, "$.status"] }],
  "actions": {
    "search": { "$await": {
      "start": { "patch": [
        { "op": "replace", "path": "/status", "value": "loading" },
        { "op": "replace", "path": "/query", "value": "$payload" }] },
      "run": "fetchJson",
      "with": { "url": { "$concat": ["/api/users?q=", "$.query"] } },
      "then": { "patch": [
        { "op": "replace", "path": "/status", "value": "done" },
        { "op": "replace", "path": "/users", "value": "$result" }] },
      "catch": { "patch": [
        { "op": "replace", "path": "/status", "value": "error" },
        { "op": "replace", "path": "/error", "value": "$error" }] }
    } }
  }
}, {
  effects: {
    // an awaited effect returns its result; the signal aborts a superseded request
    fetchJson: (props, dispatch, { signal }) =>
      fetch(props.url, { signal }).then((response) => response.json()),
  },
});

app.subscribe((state) => console.log(state.status, state.users));
app.dispatch('search', 'ada');   // loading []
app.dispatch('search', 'adam');  // loading []  (the request for "ada" is aborted)
// the "adam" response arrives:     done [ { name: 'Adam' } ]
// a late "ada" response changes nothing
```

A failed request continues through `catch` with `$error` `{ "code": "JA2028", "message": "…" }`; without a `catch`, the failure reaches `onError` as `JA2028`. The test suite runs this example as written, with `fetch` answering in the order the comments describe.

## One FIFO queue, observable transactions

Every dispatch — from the DOM, an effect, a listener, a subscription or a widget — is one **transaction** on one FIFO queue; nested dispatches queue, never interleave, so every listener observes every transaction in the same order with the state that transaction produced ([APP-FORMAT §8](docs/APP-FORMAT.md)). Boot is a transaction too: a failure in renderer construction, the initial-state check, a starting subscription, the first frame or the queued boot work rolls back everything acquired (effect handlers disposed, container emptied) and throws `JA0007`. `app.stop()` halts the loop one-way (no resume); `app.destroy()` is the terminal teardown — subscriptions cleaned, effect handlers disposed, widgets unmounted exactly once, the container emptied.

`app.observe(fn)` streams one bounded JSON record per transaction (`seq`, `action`, `source`, `status`, `changedPaths`, `scheduledEffects`, `durationMs`, `errorCode` — payloads only with the `capturePayloads` opt-in), and `createTransactionLog({ limit, redact })` packages the ring buffer with a redaction hook for support exports. `createFocusEffect({ container })` bridges focus, text selection and measurement through post-render `data-ref` intents, so accessible dialogs restore focus without a DOM node ever entering state (§8.4).

## Widgets — imperative islands, declarative everything else

An irreducibly imperative island — a virtualized grid, a canvas, a map — lives behind a **registered widget** ([VIEW-FORMAT §7](../view/docs/VIEW-FORMAT.md)); the app document stays JSON and the app option only names the boundary, like `effects` and `subs`:

```javascript
createApp({
  state: { grid: { rows: hugeArray, scrollTop: 0 }, selected: null },
  view: [
    { "match": "$", "body": ["main", {}, { "$apply": "$.grid" }] },
    { "match": "$.grid", "body":
      ["jaren-widget", { "name": "virtual-list", "key": "list", "props": {
        "rows": "$.rows", "scrollTop": "$.scrollTop",
        "binding": { "action": "select", "with": {} } } }] },
  ],
  actions: { select: { patch: [{ op: 'add', path: '/selected', value: '$payload.id' }] } },
}, { node, widgets: { 'virtual-list': virtualListWidget } });
```

Jaren owns state and orchestration; the widget owns its DOM. Its `props` come from the view stylesheet and are compared **by reference** — the JSLT memo means a transition that doesn't touch the widget's state slice never calls into the widget at all. The widget dispatches by composing runtime data into the binding its props carry and handing it to `emit`, which flows through the ordinary binding path — `with` payloads and `event` extraction included — and it is unmounted deterministically when it leaves the tree.

### A ready-made splitter, and a document store

Two IDE-shaped primitives ship ready to bind, so a two-pane surface (the studio, the play playground) doesn't re-implement them:

- **`createSplitterWidget({ action, grid, rail, cssVar, min, max, step })`** — a drag handle over a pane boundary. It drives a CSS ratio variable *live* during a drag (no per-move dispatch — that would flood the transaction log and undo) and commits the ratio through `action` on pointer-up only, plus keyboard resize as an ARIA separator. Register it like any widget; parameterize the grid/rail selectors, the CSS variable and the commit action so each surface binds its own. The widget's `ratio` prop is clamped to `min`…`max`; one that is not a finite number is the midpoint (upgrade note: it used to write `NaN` into the layout).

  Widget props accept `axis: 'x' | 'y'` (default `'x'`) for side-by-side or
  stacked panes. The widget also writes `${cssVar}-first` and
  `${cssVar}-rest` as fractional grid tracks, in hundredths that sum to 100
  (a ratio of 0.8 writes `80fr` and `20fr`, rounded to two decimals). Pointer
  cancellation restores the starting ratio without committing; vertical
  resizing uses Up/Down.

  Pane floors work with these tracks: `minmax(240px, var(--x-ratio-first))
  auto minmax(120px, var(--x-ratio-rest))` keeps each pane at its floor and
  gives the other pane all the remaining space, whether the handle's track is
  `auto` or fixed. A grid fills its free space only when the flexible tracks'
  factors sum to at least 1; once a floor holds one pane, the other pane's
  factor alone must be at least 1, which hundredths guarantee for every
  ratio from 0.01 to 0.99 (the default `min`/`max` clamp is 0.1 to 0.9).
  Upgrade note: the two variables used to hold the ratio itself (`0.8fr` and
  `0.2fr`), which left part of the grid empty under any floor. A grid that
  uses only these two variables as its flexible tracks lays out as before
  without floors; one that mixes them with its own `fr` tracks (`1fr`, or a
  fallback such as `var(--x-ratio-first, 0.5fr)` beside a set variable) sees
  different proportions and should write those tracks in hundredths too.
- **`createDocStore({ storage, key })`** — a keyed `save`/`load`/`remove`/`names`/`all` CRUD over an injected `storage` (`localStorage` in the browser, an in-memory object in tests), so the package never touches `localStorage` itself. A slot that does not hold an object (a number, a string, a list, or a collection of any of those) holds no documents and starts empty; it used to throw at construction or at the first save, or lose every save. Paired with **`encodeShare(snapshot)`** / **`decodeShare(token)`**, a Unicode-safe share-link codec (a corrupt token decodes to `null`, never a throw), it is the new/save/load/delete/share pattern behind the studio and play surfaces. A token is the snapshot's JSON compressed (a dictionary coder, synchronous, no dependency) and written in the base64url alphabet behind a `~1` prefix, so a project of pretty-printed JSON files fits a fraction of the characters it used to; a snapshot the coder cannot shrink is written as the plain base64url token it always was, so a token is never longer than before. `decodeShare` reads both forms, so every link an earlier release wrote still opens; this is a minor release: an earlier release cannot read a `~1` token (it answers `null`), so a link made by this release does not open on an older one, while links an older release made open here; a stream that would expand past 1 MiB, or whose padding bits are not zero, is refused with `null`. Upgrade note: links that carried a large project and were refused for length can now be made, and a host that stored or compared the raw token text sees the new spelling for the same snapshot.

Collection keys and document names such as `__proto__` are ordinary own
members of the document store and survive persistence. Loading a name
that has not been saved returns `undefined`, including prototype-member names.

Stores created with the same storage adapter share one in-memory root, read
once. Saves and removals preserve other collections, including when the
adapter cannot persist writes. A new adapter starts a new read of storage.

## Invariants the model can't cheat

```javascript
import { JarenValidator } from '@jarenjs/validate';
import { createTypeTestCompiler } from '@jarenjs/validate/query';

const validate = new JarenValidator().compile(stateSchema);   // may carry $query assertions

createApp(doc, {
  node,
  compileTypeTest: createTypeTestCompiler(),   // enables schema matches & $valid/$assert/$as
  validateState: (state) => validate(state),   // every transition checked; rejected = not applied
});
```

`validateState` runs against every candidate next state; a rejection blocks the transition (fail closed) and surfaces as a `JA2005` error with the validator's structured errors in `detail`. The app package itself never imports the validator — the same boundary discipline as `@jarenjs/forms`.

One invariant every state shares ships with the package: the state is JSON. `createJsonStateValidator()` checks it in time proportional to what a transition changed — the value at each pointer the patch wrote — so a large state costs nothing extra per keystroke (an insert or a removal that shifts an array checks that array; APP-FORMAT §6):

```javascript
import { createApp, createJsonStateValidator } from '@jarenjs/app';

const app = createApp({
  state: { at: null },
  view: [{ match: '$', body: ['p', {}, 'saved'] }],
  actions: { stamp: { patch: [{ op: 'replace', path: '/at', value: '$payload' }] } },
}, {
  validateState: createJsonStateValidator(),
  onError: (error) => console.log(error.code, error.detail),
});

app.dispatch('stamp', new Date(0));
// JA2005 [ { instancePath: '/at', keyword: 'json', msgid: 'app/not-json', params: {}, message: 'is not a JSON value' } ] — not applied
app.dispatch('stamp', new Date(0).toISOString());
app.getState();   // { at: '1970-01-01T00:00:00.000Z' }
```

## The standard forms stylesheet

The marquee integration: render any [`@jarenjs/forms`](../forms) model with **zero hand-written render code**. `createFormView()` returns a plain-JSON JSLT rule set that dispatches over a `buildFormViewModel` tree by *shape* (JSONPath filter selectors on each node's `control`), and `createFormActions()` returns the matching action documents that write keystrokes back into the state — choosing the correct RFC 6902 op per node (`replace` for array elements, where `add` would insert; `add` for object members, where it means set-or-replace).

```javascript
import { createApp, createFormView, createFormActions, formEventFields } from '@jarenjs/app';
import { buildFormModel, compileFormRules, createInitialData, buildFormViewModel } from '@jarenjs/forms';

const model = buildFormModel(schema);
const rules = compileFormRules(model);

const app = createApp({
  state: { data: createInitialData(model) },
  view: [
    ...createFormView(),                                  // the shipped rule set
    { match: '$', body: ['main', {}, { $apply: '$.form' }] },
  ],
  actions: createFormActions({ dataPointer: '/data' }),
}, {
  node: document.getElementById('app'),
  eventFields: { ...formEventFields() },                  // decode the JSON-carrying controls
  viewModel: (state) => ({                                // the derivation boundary
    form: buildFormViewModel(model, state.data, { rules, validateFields: true }),
  }),
});
```

Schema in, live form out: text/email/number/date/color inputs, textareas, checkboxes, selects with precomputed options, nested object fieldsets, arrays with add/remove buttons, inline errors, and `x-form` visibility/enablement/computed reacting per keystroke. The `viewModel` option is the general **derivation boundary**: it maps state to the view stylesheet's input before every render, so JS-computed derivations enter the render path without ever entering the state. A DOM control's value is a string, and two controls carry something else: a select over a non-string enum, and the `json` editor over a structured value. Both round-trip through JSON text and decode it in `formEventFields()`, the format's one sanctioned place for host JavaScript at the DOM boundary (APP-FORMAT §5.4) — **register it or those two controls write nothing**. A number control writes what the browser's `<input type=number>` hands over, not only RFC 8259 numbers: `.5`, `-.5`, `01` and `00.5` read as 0.5, -0.5, 1 and 0.5 (the standard action document splits the sign off, strips the leading zeros and restores one `0` before reading the number), a number a host hands over is kept as it is, `0` and `-0` included (only the empty text, `null`, `false`, `NaN` or no value clears the control), and text with no digit before an exponent (`-`, `.`, `e5`) is still refused with `JA2002` and writes nothing. *Upgrade: a host that handed over the number `0` cleared the control (its member removed, or `null` under `cleared: 'empty'`); it now writes `0`.* Before v0.118.0 the first four failed with `JA2002` and the field kept its old value; an app that registers its own `form/number` action is unaffected. Clearing a text or number control removes its member by default, because an empty control means absent (`parseFieldInput('')`): a required member is then reported missing instead of being satisfied by `''` or `null`, and clearing a member that is already absent changes nothing. A host whose code reads the member as text or as a nullable number makes the actions with `createFormActions({ dataPointer: '/data', cleared: 'empty' })`: a cleared text control then writes `''` and a cleared number control `null`, so the member stays present and only a keyword such as `minLength` or `type` refuses it. In both modes an array element keeps its slot when cleared (`''` from text, `null` from a number), since removing it would renumber the items after it, a checkbox writes `false`, and the select and the `json` editor write what `formEventFields()` decodes, `null` for empty text (APP-FORMAT §3.4 has the table). Both factories check their options against the one set they document, so one object can serve both: a member neither knows and options that are not an object throw a `TypeError` naming them, and `createFormActions` also refuses a `cleared` other than `'remove'` or `'empty'` (`createFormView` never reads `cleared`). *Upgrade: since v0.94.0 a cleared text or number control removes its member, where it used to write `''` or `null`; `cleared: 'empty'` restores those writes, and a misspelt option, which used to be ignored, is refused. `createFormView` ignored a misspelt option too (`clasPrefix: 'acme'` rendered `class="jaren-form"`), read a string, a number, an array or a function as no options and crashed on `null`; it now refuses each.* Every control shows the state: text inputs and textareas are controlled and write on every keystroke, and the `json` editor, which commits on `change`, shows a value's text whenever that value changes — an item moved up by a removal, data an action replaced, its own commit — even while it has focus (it is keyed by that text rather than controlled, so `controlled: 'focus'` does not hold it back), and keeps what the operator is typing through any other render. Text that does not parse commits `null`, so editing a stored value into such text empties the editor, and the field's errors say why when its schema refuses `null`. The remaining limit (documented in `src/forms.js`): intermediate object/array containers need to exist in the data. `createInitialData(model)` supplies them for a new form; loaded documents must supply them too.

A field, an object or array group and the form itself each render their
schema `description` as a `<prefix>-description` paragraph, after the label,
legend or title. *Upgrade: a group's and the form's description was not
rendered.*

Nested object and array fields honor `x-form.enabled` through their native
`fieldset` disablement, including child controls and array buttons. A `readOnly`
field uses native `readonly` for text inputs and textareas, and `disabled` for
checkboxes, selects, collection fieldsets, and add/remove buttons. A
`writeOnly` field's control is uncontrolled: it carries no `value` (a checkbox
no `checked`), so it keeps what the operator types through every render and
never shows the stored value, which its view node does not hold. *Upgrade:
the control showed the stored value.*

The add/remove buttons' accessible names and the JSON editor's hint speak the
reader's language when the rule set is built with its compiled pack:
`createFormView({ messages: compileMessageCatalog(nl) })` reads the
`form/addItem`, `form/removeItem` and `form/jsonPlaceholder` words from it
(`labels` still wins per word, and `labelsPath` at render time); without one
they are English. The words and their English live in `@jarenjs/core/message`
(`formChromeLabels`, `formChromeMessagesEn`), the one home `@jarenjs/forms`
reads too.

## The forms renderer as a function

A host that computes its whole view as vnodes, with no stylesheet slot for a form, renders the same tree with `renderFormView(tree, options)`, or with a kept `createFormRenderer(options)`. A form model goes in and a plain vnode comes out. With default options the vnode is the one `createFormView` renders for the same tree: the same classes, the same `createFormActions` bindings, the same `formJsonValue` event field on a select and the JSON editor. A test holds the two equal over every control.

```javascript
import { createFormRenderer } from '@jarenjs/app';
import { buildFormModel, buildFormViewModel } from '@jarenjs/forms';
import { renderToString } from '@jarenjs/view';

const model = buildFormModel({
  type: 'object',
  properties: {
    chat: {
      type: 'object',
      title: 'Chat model',
      properties: {
        provider: { enum: ['ollama', 'openrouter', null], description: 'Where replies come from' },
        apiKey: { type: ['string', 'null'], title: 'API key', writeOnly: true },
      },
    },
  },
});

const renderSettings = createFormRenderer({
  classPrefix: 'settings',
  noneLabel: '(none)',
  // the host state a schema cannot hold, read from the call's context
  secret: (node, state) => (node.writeOnly ? { configured: state.keys[node.pointer] === true, epoch: state.saves } : undefined),
  // the host's own action for the clear checkbox; every other control keeps its standard binding
  bind: (node, kind) => (kind === 'clear' ? { action: 'settings/clear', with: { pointer: node.pointer }, event: ['checked'] } : undefined),
});

const state = { draft: { chat: { provider: null, apiKey: 'sk-typed' } }, keys: { '/chat/apiKey': true }, saves: 2 };
const vnode = renderSettings(buildFormViewModel(model, state.draft), state);
renderToString(vnode);
// <section class="settings"><fieldset class="settings-group" data-pointer="/chat"><legend>Chat model</legend>
//   <div class="settings-field" data-pointer="/chat/provider"><label>Provider<select>…<option value="null" selected>(none)</option></select></label>
//   <p class="settings-description">Where replies come from</p></div>
//   <div class="settings-field settings-secret" data-pointer="/chat/apiKey"><label>API key<input type="text" placeholder="Stored; type to replace it" autocomplete="off"></label>
//   <label class="settings-clear"><input type="checkbox">Clear API key</label><span class="settings-configured">Configured</span></div></fieldset></section>
```

The typed key appears nowhere: a `writeOnly` field's view node holds no value (`@jarenjs/forms`), so neither renderer can show a credential back.

The options:
- Every `createFormView` option is accepted, so one options object serves both. `root`, `labelsPath`, `dataPointer` and `cleared` are not read, since a function renderer is handed its tree and its words at each call.
- Three hooks and one option carry what a schema cannot say. Each hook is handed the call's `context`, the second argument of the renderer, as its last argument.
  - `bind(node, kind, context)` chooses the binding of each control and button. `kind` is `'input'`, `'number'`, `'check'`, `'json'` (a select or the JSON editor), `'add'`, `'remove'` or `'clear'`. Return a binding (an action name or `{ action, with?, event? }`) to use it, `undefined` for the standard one, or `null` for none.
  - A select's `<option value>` is the option's JSON text (`"ollama"` with its quotes, `null`), which keeps a non-string enum lossless. A host action for a select therefore asks for `event: ['formJsonValue']` and registers `formEventFields()`.
  - A number input hands over its text, and a cleared one an empty string. A host's number action reads it with `FORM_NUMBER_VALUE`, which yields `null` for a cleared input.
  - `secret(node, context)` gives the state around a write-only field: `{ configured, clearing?, epoch? }`. The field then renders as an uncontrolled input keyed by `<pointer>#<epoch>`, so a new epoch after a save mounts it blank. Its placeholder says whether a value is stored, a badge (`<prefix>-configured` or `<prefix>-missing`) says the same, and the clear checkbox (`<prefix>-clear`) appears when `bind(node, 'clear')` gives a binding. The words are the catalog's `form/secretConfigured`, `form/secretMissing`, `form/secretClear` (with `{label}` for the field's label), `form/configured` and `form/notConfigured`, which every `@jarenjs/locales` pack translates, so `messages` speaks the reader's language. A `labels` member of the same name (`secretClear` and so on) wins, and without either they are English.
  - `override(node, context)` returns a vnode to put in a node's place, `null` to leave the subtree out, or `undefined` to render it.
  - `noneLabel` is the label of an option whose value is `null`.
- `createFormRenderer` keeps its previous output per pointer: a subtree whose vnode equals the previous one is the same reference, so the view diff skips it. Keep one renderer per form.

The output is plain JSON, every binding a payload, with no inline style and no left or right: style the prefixed classes. Error lines carry `dir="auto"`.

## The forms stylesheet — `@jarenjs/app/styles/forms.css`

Both renderers emit classes and no style, so a host either writes rules for the classes or imports the sheet this package ships for the default `jaren-form` prefix. It lives here, beside the renderers, because the classes are their output: `@jarenjs/view` sits below this package and knows nothing about forms. It reads the [host tokens](../view/README.md#host-tokens--jarenjsviewstylestokenscss) only, so it follows light and dark with them, and keeps the rules of the view package's [class vocabulary](../view/README.md#class-built-apps--jarenjsviewstylesuicss): a literal colour only as a `var()` fallback (error and required marks read `var(--fail-ink, var(--fail, …))`), logical edges for right-to-left forms, a visible `:focus-visible` outline on every control, no movement, and no `@import` or `url()`, so its text can be injected as it is. A host that renders with another `classPrefix` writes its own rules. A test reads every class from both renderers' source, renders a form holding every control and a write-only field, and holds the sheet to a rule for each.

```javascript
import '@jarenjs/view/styles/tokens.css';
import '@jarenjs/app/styles/forms.css';
```

| Class | What it is | Example |
|---|---|---|
| `.jaren-form` | the form root, a section without a frame of its own | `<section class="jaren-form">…</section>` |
| `.jaren-form-title` | the form's title, from the root schema's `title` | `<h3 class="jaren-form-title">Settings</h3>` |
| `.jaren-form-description` | a schema `description` under a label, legend or title, muted and small | `<p class="jaren-form-description">Shown on invoices</p>` |
| `.jaren-form-field` | one field: its label holding the control, then description, errors and remove button | `<div class="jaren-form-field"><label>Name<input type="text"></label></div>` |
| `.jaren-form-required` | the decorative required mark after a label, in the failure ink | `<span class="jaren-form-required" aria-hidden="true"> *</span>` |
| `.jaren-form-error` | one error line under a field or group, in the failure ink | `<p class="jaren-form-error" role="alert" dir="auto">Too short</p>` |
| `.jaren-form-group` | a nested object as a framed fieldset with a muted legend | `<fieldset class="jaren-form-group"><legend>Address</legend>…</fieldset>` |
| `.jaren-form-array` | an array as a framed fieldset holding its items and the add button | `<fieldset class="jaren-form-array"><legend>Tags</legend>…</fieldset>` |
| `.jaren-form-add` | the add-item button of an array | `<button type="button" class="jaren-form-add" aria-label="Add item">+</button>` |
| `.jaren-form-remove` | the remove button of an array item | `<button type="button" class="jaren-form-remove" aria-label="Remove item">×</button>` |
| `.jaren-form-const` | a fixed value, shown as text | `<span class="jaren-form-const">v1</span>` |
| `.jaren-form-json` | the JSON editor of a structured value, in the code face | `<textarea class="jaren-form-json" rows="4">{}</textarea>` |
| `.jaren-form-secret` | a write-only field (`renderFormView` with `secret`): its placeholder says whether a value is stored | `<div class="jaren-form-field jaren-form-secret">…</div>` |
| `.jaren-form-configured` | the badge of a stored write-only value, in the success tint | `<span class="jaren-form-configured">configured</span>` |
| `.jaren-form-missing` | the badge of an empty write-only value, neutral | `<span class="jaren-form-missing">not configured</span>` |
| `.jaren-form-clear` | the label around a write-only field's clear checkbox | `<label class="jaren-form-clear"><input type="checkbox">Clear API key</label>` |

The sheet shows the form's title, which the website and Studio hide inside their own cards: their copies of these rules stay theirs, scoped to their shells.

## Headless and server-side

Without a `node`, the app runs headless: `getVnode()` returns the current view output for any renderer, and SSR is one composition:

```javascript
import { renderToString } from '@jarenjs/view';
renderToString(createApp(doc).getVnode());
```

## API

`createApp(appDoc, options)` → `{ dispatch(name, payload?), getState(), setState(next), getVnode(), render(), settled({ frame?, awaits?, signal? }?), subscribe(listener), observe(observer), stop(), destroy() }`

`await app.settled()` resolves with the state once the queue has drained — the dispatches an effect queued included; `await app.settled({ awaits: true })` also waits for every awaiting action's effect in flight and its continuation, so a server render or a test that dispatched one reads the finished state; `await app.settled({ frame: true })` resolves after the next committed frame, when the DOM shows that state; a `signal` bounds either wait (APP-FORMAT §8.1).

Also exported: `compileActions`, `compileSubs`, `createFormView`, `createFormActions`, `renderFormView`, `createFormRenderer`, `formEventFields`, `FORM_NUMBER_VALUE` (the standard number action's reading of a number control's text, for an app's own number actions), `createTaskEffect`, `createJsonStateValidator`, `createFocusEffect`, `createTransactionLog`, `createSplitterWidget`, `createDocStore`, `encodeShare`, `decodeShare`, and the error classes (`AppCompileError`, `AppRuntimeError`, `HostValueError`, `toError`, `APP_CODES`).

Options: `node`, `document`, `effects`, `subs`, `eventFields` (named `$event` field extractors), `widgets` (registered widget definitions, forwarded to the renderer), `compileTypeTest`, `operators` (an operator registry, `createJsltRegistry().use(mathPack)`: the view, actions and subscriptions compile with its operators and `$call` functions, the functions `capabilities.functions` grants under `safe` or `capabilities`; APP-FORMAT §5.6), `validateState`, `viewModel`, `onError` (default rethrows), `schedule` (render batching; default microtask — pass `(f) => f()` for synchronous tests), `controlled` (`'focus'`: a field the operator is typing into keeps their text until it loses focus; the standard form view's `json` editor is keyed by its value instead, and shows a new value at once). Compile failures throw `AppCompileError` (`JA0xxx`, with a `docPath` into the app document); runtime failures route `AppRuntimeError` (`JA2xxx`) through `onError`. The full code table is in [APP-FORMAT.md](docs/APP-FORMAT.md) §10.

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.app-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/app/routes` | JavaScript | declared |
| `@jarenjs/app/dialog` | JavaScript | declared |
| `@jarenjs/app/file-tokens` | JavaScript | declared |
| `@jarenjs/app/search` | JavaScript | declared |
| `@jarenjs/app` | JavaScript | declared |
| `@jarenjs/app/schemas/jaren-app.authoring.schema.json` | schema | — |
| `@jarenjs/app/schemas/jaren-app.draft-07.schema.json` | schema | — |
| `@jarenjs/app/schemas/jaren-app.schema.json` | schema | — |
| `@jarenjs/app/styles/forms.css` | asset | — |
| `@jarenjs/app/package.json` | metadata | — |
| `@jarenjs/app/formula` | JavaScript | declared |
<!--/fact-->

## Development

Unit tests live in `test/app/` at the repository root (`npm run test:app`). See [ROADMAP](../../docs/ROADMAP.md) for what's next: time-travel tooling over the action log.

`createApp` forwards the renderer's `safe`, `onUnsafe` and `hydrate` options.
Optional `capabilities: { effects, subs, widgets, eventFields, functions }` arrays grant
specific host registry names (`functions`: the `$call` functions of
`operators`, whose operators stay mounted); with safe mode or explicit grants,
omitted lists are empty. See [APP-FORMAT §8.2.1](docs/APP-FORMAT.md#821-dom-profiles-and-host-capability-grants)
for the disposal and trust contract. Safe mode is a display policy and removes
DOM event bindings and widgets. `safe: 'interactive'` is the same sanitizer
keeping data-only bindings on gesture events and the widgets
`capabilities.widgets` grants, for an untrusted app a host cannot put in a
sandboxed frame:

```js
import { createApp } from '@jarenjs/app';

const untrusted = {
  state: { n: 0 },
  actions: { add: { patch: [{ op: 'replace', path: '/n', value: { $add: ['$.n', 1] } }] } },
  view: [{ match: '$', body: ['button', { on: { click: 'add' }, onclick: 'steal()' }, '$.n'] }],
};
const app = createApp(untrusted, {
  node: document.getElementById('app'),
  safe: 'interactive',
  onUnsafe: (info) => console.warn(info), // { kind: 'prop', name: 'onclick' }
});
// a click runs `add`, an action the document declared, and renders <button>1</button>;
// a binding naming any other action runs nothing and reports JA2001
```

`createArrayRangeProvider` and `createCollectionCoordinator` provide injected collection coordination and complete snapshot output; see [the provider contract](docs/COLLECTION-PROVIDER.md).

`@jarenjs/app/search` owns an injected worker and a private resident index; see [search ownership](docs/SEARCH.md) for cancellation, progress and drained disposal.

## Terminating formula workers

`@jarenjs/app/formula` exports `createFormulaResource`, an injected worker lifecycle with bounded admission, generation fencing, hard termination and draining disposal. Hosts supply actual terminating isolates; same-thread helpers have no hard deadline. See the [formula resource contract](../json/docs/FORMULA-FORMAT.md#batches-and-isolation).
