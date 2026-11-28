# Collection contract

## Engine and rendering

`createCollection(options)` from `@jarenjs/collection` needs `count`, `keyAt(index)`,
`getItem(index)` and `renderCell(row,column,index)`. Keys are unique stable strings;
`null` denotes an unloaded placeholder. Duplicate loaded keys throw `TypeError`.
Accessors visit only the credited viewport and pins. The engine imports core/view
only and has no DOM, app, database or worker import.

Geometry options include `rowSize` (44), `columnSize` (160, or one width per column),
`columnCount` (1), `overscan` (2), `columnOverscan` (1), `maxRows` (128), `maxColumns` (32)
and `maxCells` (840). Row and column windows are independent. `rowPins`, `columnPins`,
`rowPinBudget` (2) and `columnPinBudget` (2) include focus pins in the same limits.
Pinned rows/columns remain at the leading viewport edge. With base windows R/C,
row/column mounts are at most R+rowPins and C+columnPins; all cells must also fit
`maxCells`. Credit exhaustion returns an empty explicit refusal, never a partially
rendered success. Hidden viewports have no rows, cells or focus pins.

The row and column axes independently accept `maxMeasurements`, `measurementBytes`,
`maxColumnMeasurements` and `columnMeasurementBytes`. Eviction reverts a size to
its estimate. `measure(index,key,size,axis='row')` preserves the stored keyed row
anchor, including compensation for evicted measurements. `update(next)` reindexes
retained measurements via `indexOf(key)`; it must run after the host changes source
order. Changing `rowSize` or `columnSize` invalidates corresponding measurements.

`viewport({top,left,width,height})`, `layout()`, `view(interaction,id)`, `stats()`,
`position()`, `options()`, `pin(rows,columns)`, `snapshot()`, `restore(anchor)` and
idempotent `dispose()` form the controller API. `scrollToOffset`, `scrollToIndex`
and `scrollToKey` return outcomes; missing key lookup returns `unsupported-seek`.
The optional column argument of `scrollToIndex` scrolls both axes. Indices locate
rows in the current query and are never persisted as entity identity. A missing
anchor key falls back to its clamped previous position; a changed query starts at
zero. A new snapshot re-resolves the stable key in the same query.

## DOM ownership and accessibility

Import `mountCollection`, `createCollectionWidget` and `mountProviderCollection`
from `@jarenjs/collection/component`, and link `@jarenjs/collection/styles/collection.css`.
`mountCollection(host, options)` owns its element, scroll listener, keyboard/click/
focus/composition handlers, resize observers and frames. `requestFrame`,
`cancelFrame` and `observe(element, callback) => unsubscribe` can be injected by the
host. `dispose` is adapted to the existing widget `unmount` hook, preserving the
renderer lifecycle. Failed mounts clean acquired resources too.

```js
import { createCollectionWidget } from '@jarenjs/collection/component';
const widgets = { collection: createCollectionWidget({
  count: rows.length, keyAt: (i) => rows[i].id, indexOf: (key) => index.get(key) ?? -1,
  getItem: (i) => rows[i], renderCell: (row, column) => columns[column].render(row),
  columnCount: columns.length, label: 'Catalog'
}) };
const vnode = ['jaren-widget', { name: 'collection', props: { height: 440 } }];
```

The DOM adapter's conservative `maxExtent` defaults to 8,000,000 CSS pixels per
axis; larger extents return `error / scroll-extent` before reaching CSS layout.
The pure engine can compute larger ranges; this is an explicit browser refusal.
`direction: 'rtl'` normalizes negative browser scroll offsets and aligns columns
with logical inline positions. `height` controls the viewport; its host controls
width. `measured:true` observes content; `measureRow(element,index)` can supply
host-specific height measurement. The default measures the tallest cell content
plus cell padding. `maxMeasurementWork` (64) bounds measured rows per pass; resize
notifications coalesce into one frame. The same keyed renderer handles controlled
inputs, so scroll and measurement patches preserve node identity and selection.

`role` is `grid` by default or `listbox`. Grid cells carry logical row/column
indices; list options carry logical position/set size. `totalKnown:false` exposes
unknown total as -1 rather than loaded count. `label` names the collection.
`createCollectionInteraction(options)` is the headless counterpart: arrows,
Home/End (Ctrl for the whole grid), PageUp/Down, Space selection, Enter activation
and Escape return focus. Arrow direction follows RTL. Editing targets and
composition bypass collection shortcuts. Browser-native editing keys retain their
normal caret behavior.

`focusIndex` realizes a loaded key or records a pending transient index while
retaining existing focus. The DOM exposes `aria-activedescendant` only after the
referenced element exists. Loading exposes `aria-busy`; source refusal clears
pending realization. `removedKeys` tells interaction to resolve a removal fallback.
`onRealize`, `onActivate`, `returnFocus`, `onIntent`, `onSelectionChange` and
`onChange` are host hooks; only bounded observations and JSON intent need enter
app state.

`pointerActivation` chooses what a click or tap on a row does, apart from the
keyboard: `'toggle'` (the default) focuses the row and toggles its selection;
`'activate'` focuses it and calls `onActivate` with the payload Enter gives
(`{ state: 'activate', key, column }`), leaving the selection alone. Space still
toggles and Enter still activates under both. A click on an editing target
(input, textarea, select, contenteditable) does neither; a click on a button
in a cell is a click on its row, so a host whose cell buttons act on their own
either stops the event's propagation or chooses `'activate'`. Any other value
is a `RangeError` at mount or update.

Selection contains stable `keys`, or query/snapshot-scoped `mode:'all'` with
`exclusions`, or one range with stable `fromKey`/`toKey` endpoints and optional
exclusions. Toggling a range member excludes or restores it in both the UI and
complete output. Clearing selection resets its shift anchor. Shift ranges
survive asynchronous endpoint realization. `maxSelectedKeys` (4096) bounds explicit
keys/exclusions. `state`, `selected`, `toggle`, `selectAll`, `clear`, `restore`,
`cancelPending` and `update` expose the model.

Passing `selection` (to `createCollectionInteraction`, `mountCollection` or the
widget) at creation makes the selection host-owned for the collection's life;
one passed only to a later `update` of an owned selection is ignored, as it
always was. The collection shows exactly the
selection the host passed, validated as `restore` validates it (JSON of the
selection shape, string `query`/`snapshot`, at most one range, within
`maxSelectedKeys`; otherwise a `RangeError` before anything changes). Every
change it would make itself — a toggling click, Space, a Shift range
(including one whose endpoint realizes later), `toggle`, `selectAll`, `clear`
and `restore` — is instead requested through `onSelectionChange(next)`, and the
selection stays the host's until the host passes the next one through
`update({ selection })` (from inside `onSelectionChange` too). The selection is
re-read when `update` brings a different object, so a host replaces it rather
than editing it in place; the component re-reads it from `update` alone, never
from the options it keeps. Without `selection` the collection owns it as before,
and `onSelectionChange`, when given, observes each change. Range membership for rendered rows
uses the host's current key lookup; exports resolve endpoints over the full ordered
snapshot. Key selection survives eviction and query changes; scoped all/range
selection cannot be exported against another identity. Authoritative writes must
still recheck membership/revision.

## Tables: column sizes, header, sort and filters

`columnSize` is one estimate for every column, or an array with one positive width per
column (its length is `columnCount`). `fillColumn` names one column that takes the width
the others leave in the viewport, never less than its own size. Either one declares the
column axis: positions are the sums of the declared widths, and a column `measure`
answers `{ state: 'error', reason: 'declared-size' }`. A scalar `columnSize` without a
fill column stays the measured estimate described above.

`columns: [{ label, sortable, filterable, filterLabel }]`, one entry per column, adds a
`columnheader` row to a grid (a listbox refuses it). The header is ARIA row 1 and stays at
the top of the viewport; data rows then carry `aria-rowindex` from 2, `aria-rowcount`
counts the header, and the rows share the viewport below `headerSize` (default `rowSize`,
twice that when a column is filterable). Header cells are virtualized with the data
columns, and a focused header control keeps its column mounted. A sortable label is a
native button, so a click, Enter and Space are one activation; a filterable column
carries a search input named by its label, or by `filterLabel` when given. Header
controls keep their native keys: the grid's keyboard model does not see them.

Sort and filters are always the host's. `sort` is `{ column, direction }` (`'ascending'`,
`'descending'` or `'none'`) and `filters` is `[{ column, value }]`, one entry per column.
The grid renders exactly what the host passed: `aria-sort` on the sorted header, the
filter text in its input. Activating a header requests `onSortChange({ column, direction })`
with the next direction (ascending, then descending, then none); typing requests
`onFilterChange({ column, value })` once a composition ends, and not for the value the
host already holds. Nothing changes until the host passes the next state through
`update({ sort, filters })`; a filter input shows the host's value on the next render,
so a host answers from the request (it may debounce the data, not the value). The grid
never reorders or filters rows: the host or its provider does, and `count` comes from
there. Pass a new `query` with the rearranged rows to start at the top; keeping it
re-resolves the anchor key. One sorted column is the state shape: a multi-key order is
the provider's, and ARIA marks one sorted header at a time. A malformed `columnSize`,
`fillColumn`, `columns`, `headerSize`, `sort` or `filters` is a `RangeError` at creation
and on `update`, before anything changes.

`createArrayRangeProvider(rows).arrange({ sort: [{ field, direction }], filters: [{ field, value }] })`
from `@jarenjs/core/range` (re-exported by `@jarenjs/app`) serves local rows in that
order and membership under a new query identity, which it returns for the coordinator's
`reset`. A filter keeps rows whose field is a string containing the text, case-sensitive;
sort keys compare numbers numerically and strings by code point, a missing or `null`
value first ascending and last descending, ties in source order. `arrangementSpec`
spells the same arrangement as a `createDbRangeProvider` spec (`where` with `$contains`,
`orderBy`). End the sort with the key field for one order on both sides: ties otherwise
keep source order in the array and the store-backed provider's own order (its key, on
SQLite). With that, a SQLite store answers the same keys in the same order for rows its
schema types; PostgreSQL's text collation has not been compared. Values it cannot order
(numbers beside strings, booleans) and a filter over a field that is not a string are a
`RangeError`, as the store refuses them.

```js
import { createCollection } from '@jarenjs/collection';
import { createArrayRangeProvider, arrangementSpec } from '@jarenjs/core/range';

const rows = [{ id: 'a', name: 'pear', city: 'Delft' }, { id: 'b', name: 'fig', city: 'Amstelveen' },
  { id: 'c', name: 'apple', city: 'Amsterdam' }];
const fields = ['name', 'city'];
const sort = { column: 0, direction: 'ascending' }, filters = [{ column: 1, value: 'Ams' }];
const arrangement = { sort: [{ field: fields[sort.column], direction: sort.direction }],
  filters: filters.map((filter) => ({ field: fields[filter.column], value: filter.value })) };

const provider = createArrayRangeProvider(rows, { source: 'fruit' });
provider.arrange(arrangement);
const page = await provider.request({ generation: 1, requestId: 'first', query: provider.query,
  snapshot: provider.snapshot, range: { start: 0, end: 10 }, credits: { pages: 1, rows: 10, bytes: 4096, work: 10 } });
page.keys; // ['c', 'b']

const table = createCollection({ count: page.rows.length, keyAt: (i) => page.keys[i], getItem: (i) => page.rows[i],
  renderCell: (row, column) => row[fields[column]], columnCount: 2, columnSize: [120, 160], fillColumn: 1,
  columns: [{ label: 'Name', sortable: true }, { label: 'City', filterable: true }], sort, filters });
const layout = table.viewport({ width: 400, height: 200 });
layout.columns.map((column) => column.size); // [120, 280]
layout.rows.map((row) => row.key); // ['c', 'b']
arrangementSpec(arrangement); // { where: { $contains: ['$it.city', { $const: 'Ams' }] }, orderBy: [{ $key: '$it.name', $dir: 'asc' }] }
table.dispose();
```

Mounted over a coordinator, the host answers each request by arranging the provider,
resetting the coordinator with the identity `arrange` returns, and passing the state back:

```js
import { mountProviderCollection } from '@jarenjs/collection/component';
import { createArrayRangeProvider, createCollectionCoordinator } from '@jarenjs/app';

const provider = createArrayRangeProvider(rows, { source: 'fruit' });
const coordinator = createCollectionCoordinator(provider, { pageRows: 32 });
let state = { sort: null, filters: [] };
const rearrange = (next) => {
  state = next;
  coordinator.reset(provider.arrange({
    sort: state.sort ? [{ field: fields[state.sort.column], direction: state.sort.direction }] : [],
    filters: state.filters.map((filter) => ({ field: fields[filter.column], value: filter.value })) }));
  table.mounted.update(state);
};
const table = mountProviderCollection(host, coordinator, {
  columnCount: 2, columnSize: [120, 160], fillColumn: 1, renderCell: (row, column) => row[fields[column]],
  columns: [{ label: 'Name', sortable: true }, { label: 'City', filterable: true, filterLabel: 'Filter city' }],
  onSortChange: (sort) => rearrange({ ...state, sort }),
  onFilterChange: ({ column, value }) => rearrange({ ...state,
    filters: [...state.filters.filter((filter) => filter.column !== column), ...(value ? [{ column, value }] : [])] }) });
```

## Data and complete output

`mountProviderCollection(host,coordinator,options)` uses exactly the same controller
and interaction. The host injects `createCollectionCoordinator(provider)` from
`@jarenjs/app`. The component requests missing visible ranges, publishes loading/
refusal state, and preserves edit pages within the coordinator's existing credits.
Eviction cannot destroy an active editor; if its pinned page prevents admission,
the coordinator returns `pinned-page-credits` until the host releases the pin.

The mounted provider handle exposes `mounted`, `coordinator`, `next`, `snapshot`,
`output`, `print` and async idempotent `dispose`. `next` is the continuation
operation for unknown-total sequential sources. Printing and exporting use the same
complete snapshot stream, with the host supplying a transactional sink; neither
reads mounted DOM. The source must advertise `completeExport`. See the normative
[app provider contract](../../../packages/app/docs/COLLECTION-PROVIDER.md).

Actual assistive technology, physical touch and native OS IME qualification remain
separate from automated browser evidence; see [measurements](MEASUREMENTS.md).

## Drag intent and authoritative commands

`createDragInteraction` from `@jarenjs/collection` owns a single drag with a stable
`source:{key,revision}`, `target:{container,key,column}` and `mode:'move'|'copy'`.
Source revisions are finite numbers or strings; every target identity is a string.
Indices and DOM objects never enter this intent. The engine requires
`resolveSource(key)`, `validTarget(target)` and `commit(intent,{signal})`; an optional
`validate(intent,{signal})` can check asynchronous permission before dispatch.

`begin(key,{input,point,copy})` arms pointer/touch input and immediately activates
keyboard input. Pointer movement must meet `activationDistance` before dragging.
`move(point,target,copy)` changes only transient intent. `revalidate()` resolves
current source revision and target availability; source changes or invalid targets
cancel. `drop()` validates and then dispatches one command. Repeated drops do not
dispatch again. Permission denial, a false command result or a rejected promise
cancels without any optimistic source mutation. The authoritative host owns all
policy, revision checks and actual movement.

`state()` returns a detached serializable snapshot with phase, identity, point,
generation and pending status. `cancel(reason)` and idempotent `dispose()` fence
late replies and abort their signals. A cancelled asynchronous callback retains
the single pending credit until it settles, so repeated cancellation cannot
accumulate new authority calls on that engine. Cancellation after dispatch does
not undo a server command: the host must honour the signal or reconcile its
authoritative result. The engine never applies a late reply to source data.

## Owned collection drag adapter

`mountCollectionDrag(containers,options)` from `@jarenjs/collection/component`
attaches to already-mounted collections. Each container supplies a unique `id`,
its `mounted` handle, `columnKey(index)` and `indexOfColumn(key)`. Options supply
the engine policy above and `locateSource(key) => {container,key,column}` for its
current cell. `disabled(target)` may additionally reject a cell. Resolvers are
synchronous and must be bounded; unloaded or unmounted targets are unavailable.

An ordinary DOM list or popover can supply handles through `sourcePanels`;
it does not need a collection controller. At most eight panels are admitted.
Each supplies `{element, retain(key)}`, where synchronous `retain` keeps the
source handle stable and returns cleanup. Panel roots must be disjoint from
each other and the target collections and share their document. The adapter
snapshots these owners at mount; `update` changes authority, not panel ownership.
The existing `resolveSource` still supplies the item's stable key and revision.
For a panel handle, `locateSource` supplies the initial keyboard **target**;
keyboard activation scrolls that cell into view, using existing virtualization.
Pointer activation can start with a null initial target and uses measured hits.

```js
const drag = mountCollectionDrag(targets, {
  sourcePanels: [{ element: itemPanel, retain: key => panelOwner.retain(key) }],
  resolveSource: key => items.get(key),
  locateSource: () => selectedGridCell,
  validTarget: target => allowedCells.has(target.key),
  validate: (intent, { signal }) => authority.check(intent, { signal }),
  commit: (intent, { signal }) => commands.moveOrCopy(intent, { signal })
});
// Close through the existing cancellation owner before hiding the panel.
function closeItems() {
  drag.cancel('panel-closed');
  itemPanel.hidden = true;
  opener.focus();
}
```

The panel provides ordinary focusable `data-jc-drag` buttons with the same
dedicated touch policy below. One source retention belongs to the gesture and
is released on every terminal path. Removal, hiding, disabling, inertness or
changing the active handle's key cancels on the next animation frame during
dragging or pending validation, and is rechecked when validation resolves.
Explicit `cancel`/`dispose` is the deterministic panel-lifecycle boundary;
animation frames can be throttled in background documents. Authority calls
must honor host deadlines and the supplied abort signal. An unresolved call
still consumes the single pending admission even after cancellation; cleanup
does not invent its settlement. After commit starts, the host command owns
transaction fate and idempotency. A late cancellation cannot undo its effects.
The reusable public example is `test/collection/fixtures/drag-grid.js`,
`mountPanelDragGrid`: plain panel, two grids, stable revisions, one move/copy
command, keyboard open/close and finite source retention.

```js
import { mountCollectionDrag } from '@jarenjs/collection/component';

const drag = mountCollectionDrag([{
  id: 'catalog', mounted: grid,
  columnKey: (index) => columns[index].id,
  indexOfColumn: (key) => columnIndex.get(key) ?? -1
}], {
  resolveSource: (key) => records.get(key), // { key, revision }
  locateSource: (key) => positions.get(key), // stable container/row/column keys
  validTarget: (target) => permittedCells.has(target.key),
  commit: (intent, { signal }) => commands.moveOrCopy(intent, { signal })
});
// A cell renderer supplies a dedicated, focusable handle:
const handle = ['button', {
  'data-jc-drag': record.key, style: { touchAction: 'none' }
}, 'Move item'];
// The owning widget or route disposes the adapter with its collections.
drag.dispose();
```

Pointer input uses capture and client-coordinate hit testing. Touch activation
requires a dedicated `data-jc-drag` handle whose computed `touch-action` is `none`;
the remainder of the collection keeps ordinary browser scrolling. No global
touch-scroll suppression or long-press heuristic is installed. Pointer coordinates
come from actual cell rectangles, so nested scrolling, pinned headers, transforms
and CSS zoom do not require storing logical indices as positions. A keyed DOM move
can reacquire capture for the same connected source; actual capture loss cancels.

Space or Enter on a focused handle starts keyboard dragging. Arrows resolve the
next current row/column key; horizontal motion follows the collection direction.
Tab switches containers, Alt selects copy, and Enter/Space drops. Escape cancels.
Text controls and composition retain their native editing keys; Escape can cancel
an active pointer drag when a text control still has focus, while composing input
remains untouched. A polite status region announces target, result and cancellation.
Focus returns to the original connected element, or a surviving collection if it
was removed. Native OS IME and assistive-technology behaviour still need manual
qualification; synthetic events do not establish those results.

The overlay is text in an owned portal, outside the grid's clipped containers.
It uses the browser top layer when popovers are available and otherwise a fixed
positioned portal. A custom `portal` owns its own CSS coordinate context. Only
one overlay and one animation frame belong to an adapter. Auto-scroll visits a
bounded chain of scrollable ancestors, stops at limits and on cancellation, and
re-resolves targets after movement. Existing row/column pin budgets include the
drag source and focus together. A pin or DOM-credit refusal cancels the drag.

`mounted.subscribe(listener)` observes layout, reset and disposal;
`mounted.retain(() => ({rows,columns}))` contributes transient indices resolved
from stable keys inside the same pin budget. Both return idempotent unsubscribe
functions. These host resources stay outside app state. Their own finite admission
limits refuse excess rather than silently keeping more listeners or pins.

The drag handle exposes `interaction`, `cancel`, `update`, `stats` and idempotent
`dispose`. `update` replaces authority callbacks; geometry, portal and scheduling
ownership are fixed for a mount. Window blur, pointer cancellation, lost capture,
source reset, removed source and collection disposal clear the gesture. Disposal
attempts every acquired cleanup even if an observer throws. Stats count owned
listeners, subscriptions, frames, overlays, pointer captures, source retainers,
status nodes and pending authority.

`createDraggableCollectionWidget(options)` combines one collection and its drag
adapter with the existing WidgetDef lifetime. Supply `id`, `collection`,
`columnKey`, `indexOfColumn` and `drag`; a factory may derive them from props and
the host emit callback. Updating props refreshes policy and collection state.
A changed container identity requires a new widget key. Multi-container widgets
own one `mountCollectionDrag` handle and dispose it before their mounted collections.
