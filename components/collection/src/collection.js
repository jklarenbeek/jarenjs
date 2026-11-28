//@ts-check
import { createVirtualAxis, virtualIndices } from '@jarenjs/core/virtual';
import { collectionText } from './messages.js';

/** Stable DOM identity; JSON escaping also supports lone surrogate code units in JSON keys.
 * @param {string} id @param {string} key @param {number} [column] */
export function collectionItemId(id, key, column) {
  return `${id}-r-${encodeURIComponent(JSON.stringify(key))}${column === undefined ? '' : `-c-${column}`}`;
}

/** @param {number} value */
const positiveSize = (value) => Number.isFinite(value) && value > 0;

/**
 * Refuse a table option before anything changes: per-column sizes, the fill column, the
 * header definitions and the host-owned sort and filters. A scalar `columnSize` stays the
 * measured axis's estimate and is checked there.
 * @param {any} config
 */
export function checkTableOptions(config) {
  const count = config.columnCount;
  if (Array.isArray(config.columnSize) && (config.columnSize.length !== count || !config.columnSize.every(positiveSize)))
    throw new RangeError('Invalid columnSize');
  if (config.fillColumn !== undefined && (!Number.isSafeInteger(config.fillColumn) || config.fillColumn < 0 || config.fillColumn >= count))
    throw new RangeError('Invalid fillColumn');
  const column = (value) => Number.isSafeInteger(value) && value >= 0 && value < count;
  const sort = config.sort;
  if (sort != null && (typeof sort !== 'object' || !column(sort.column) || !['ascending', 'descending', 'none'].includes(sort.direction)))
    throw new RangeError('Invalid sort');
  const filters = config.filters;
  if (filters !== undefined && (!Array.isArray(filters) || !filters.every((entry) => entry !== null && typeof entry === 'object'
    && column(entry.column) && typeof entry.value === 'string') || new Set(filters.map((entry) => entry.column)).size !== filters.length))
    throw new RangeError('Invalid filters');
  const columns = config.columns;
  if (columns === undefined) return;
  if (config.role === 'listbox' || !Array.isArray(columns) || columns.length !== count || !columns.every((column) => column !== null
    && typeof column === 'object' && typeof column.label === 'string'
    && (column.filterLabel === undefined || typeof column.filterLabel === 'string')))
    throw new RangeError('Invalid columns');
  if (config.headerSize !== undefined && !positiveSize(config.headerSize)) throw new RangeError('Invalid headerSize');
}

/**
 * Declared column widths: one size per column, and optionally one fill column that takes the
 * width the others leave in the viewport (never less than its declared size). Positions are
 * prefix sums over the declared widths; a column measurement does not apply to a declared width.
 * @param {number[]} sizes @param {number | undefined} fill
 */
function declaredColumnAxis(sizes, fill) {
  let widths = sizes.slice(), prefix = [0], disposed = false;
  const others = sizes.reduce((sum, size, index) => index === fill ? sum : sum + size, 0);
  function rebuild() { prefix = [0]; let sum = 0; for (const width of widths) prefix.push(sum += width); }
  rebuild();
  const count = () => disposed ? 0 : widths.length;
  function indexAt(offset) {
    let low = 0, high = count();
    while (low < high) { const mid = Math.floor((low + high) / 2);
      if (prefix[mid + 1] <= offset) low = mid + 1; else high = mid; }
    return Math.min(low, Math.max(0, count() - 1));
  }
  return {
    indexAt,
    position: (index) => prefix[Math.max(0, Math.min(widths.length, index))],
    size: (index) => widths[index],
    extent: () => prefix[count()],
    /** Widen the fill column to the viewport's remaining width. @param {number} width */
    fit(width) {
      if (fill === undefined) return;
      const next = Math.max(sizes[fill], width - others);
      if (next !== widths[fill]) { widths[fill] = next; rebuild(); }
    },
    range({ offset = 0, viewport = 0, overscan = 0 }) {
      const extent = prefix[count()];
      viewport = Number.isFinite(viewport) ? Math.max(0, viewport) : 0;
      offset = Math.min(Number.isFinite(offset) ? Math.max(0, offset) : 0, Math.max(0, extent - viewport));
      if (!count() || !viewport) return { start: 0, end: 0, offset, extent };
      const first = indexAt(offset);
      let end = indexAt(offset + viewport);
      if (prefix[end] < offset + viewport) end++;
      return { start: Math.max(0, first - overscan), end: Math.min(count(), end + overscan), offset, extent };
    },
    measure: () => ({ state: 'error', reason: 'declared-size' }),
    stats: () => ({ measurements: 0, bytes: 0, summaries: 0 }),
    dispose() { disposed = true; },
  };
}

/** Whether the column axis is declared (per-column sizes or a fill column) rather than measured. @param {any} config */
const declaredColumns = (config) => Array.isArray(config.columnSize) || config.fillColumn !== undefined;

/** @param {any} config */
function createColumnAxis(config) {
  if (!declaredColumns(config)) return createVirtualAxis({ count: config.columnCount, estimateSize: config.columnSize,
    maxMeasurements: config.maxColumnMeasurements, maxBytes: config.columnMeasurementBytes });
  return declaredColumnAxis(Array.isArray(config.columnSize) ? config.columnSize
    : Array.from({ length: config.columnCount }, () => config.columnSize), config.fillColumn);
}

/** The header row's height, 0 without `columns`: `headerSize`, else one row, two with a filter. @param {any} config */
export function headerHeight(config) {
  if (config.columns === undefined) return 0;
  return config.headerSize ?? config.rowSize * (config.columns.some((column) => column.filterable) ? 2 : 1);
}

/**
 * Create a source-independent collection. Accessors run only for credited mounted rows.
 * Measurements and pins have their own finite credits. Oversized DOM extents refuse explicitly.
 * A table declares `columnSize` per column and a `fillColumn`, and `columns` adds a sticky
 * `columnheader` row that renders the host's `sort` and `filters` (see `checkTableOptions`).
 * @param {any} options
 */
export function createCollection(options) {
  let config = { rowSize: 44, overscan: 2, columnCount: 1, columnSize: 160, columnOverscan: 1,
    maxRows: 128, maxColumns: 32, maxCells: 840, rowPinBudget: 2, columnPinBudget: 2,
    maxExtent: Number.MAX_SAFE_INTEGER, query: '', snapshot: '', ...options };
  for (const name of ['maxRows', 'maxColumns', 'maxCells', 'rowPinBudget', 'columnPinBudget'])
    if (!Number.isSafeInteger(config[name]) || config[name] < 0) throw new RangeError(`Invalid ${name}`);
  checkTableOptions(config);
  const rowAxis = createVirtualAxis({ count: config.count, estimateSize: config.rowSize,
    maxMeasurements: config.maxMeasurements, maxBytes: config.measurementBytes });
  /** @type {any} */
  let columnAxis = createColumnAxis(config);
  let viewport = { top: 0, left: 0, width: 0, height: 0 };
  let anchor = null, disposed = false;
  let focusPins = { rows: [], columns: [] };
  const keyAt = (index) => config.keyAt(index);
  const refusal = (state, reason) => ({ state, reason, rows: [], columns: [] });
  /** The rows' share of the viewport: a header row covers its top. */
  const rowViewport = () => Math.max(0, viewport.height - headerHeight(config));
  function layout() {
    if (disposed) return refusal('error', 'disposed');
    const visible = viewport.height > 0 && viewport.width > 0;
    columnAxis.fit?.(viewport.width);
    const rows = rowAxis.range({ viewport: visible ? rowViewport() : 0, offset: viewport.top, overscan: config.overscan });
    const columns = columnAxis.range({ viewport: visible ? viewport.width : 0, offset: viewport.left, overscan: config.columnOverscan });
    if (rows.extent > config.maxExtent || columns.extent > config.maxExtent) return refusal('error', 'scroll-extent');
    if (rows.end - rows.start > config.maxRows || columns.end - columns.start > config.maxColumns)
      return refusal('budget-exhausted', 'dom-credits');
    const rowIndices = virtualIndices(rows, visible ? [...(config.rowPins ?? []), ...focusPins.rows] : [], config.count, config.rowPinBudget);
    const columnIndices = virtualIndices(columns, visible ? [...(config.columnPins ?? []), ...focusPins.columns] : [], config.columnCount, config.columnPinBudget);
    if (rowIndices.state !== 'ready' || columnIndices.state !== 'ready') return refusal('budget-exhausted', 'pin-credits');
    if (rowIndices.indices.length * columnIndices.indices.length > config.maxCells) return refusal('budget-exhausted', 'dom-credits');
    const seen = new Set();
    const mounted = rowIndices.indices.map((index) => {
      const key = keyAt(index);
      if (key != null && (typeof key !== 'string' || seen.has(key))) throw new TypeError('Collection keys must be unique strings');
      if (key != null) seen.add(key);
      return { index, key, start: rowAxis.position(index), size: rowAxis.size(index), pinned: (config.rowPins ?? []).includes(index) };
    });
    return { state: 'ready', rowRange: rows, columnRange: columns, rows: mounted,
      columns: columnIndices.indices.map((index) => ({ index, start: columnAxis.position(index), size: columnAxis.size(index),
        pinned: (config.columnPins ?? []).includes(index) })) };
  }
  function saveAnchor() { anchor = rowAxis.anchor(viewport.top, keyAt, config.query); }
  function restoreAnchor() {
    const restored = rowAxis.restore(anchor, config.indexOf, config.query);
    viewport.top = Math.min(restored.offset, Math.max(0, rowAxis.extent() - rowViewport()));
    return viewport.top;
  }
  function scrollToOffset(offset) {
    if (disposed) return { state: 'error', reason: 'disposed' };
    viewport.top = offset;
    const result = layout();
    if (result.state !== 'ready') return result;
    viewport.top = result.rowRange.offset; saveAnchor();
    return { state: 'ready', offset: viewport.top, left: viewport.left };
  }
  /**
   * The `columnheader` row: ARIA row 1, sticky at the viewport's top, its cells virtualized with
   * the data columns. A sortable column's label is a native button (pointer, Enter and Space
   * reach it alike); a filterable column carries a search input showing the host's value.
   * @param {any[]} columns @param {number} height @param {number} width @param {string} inline @param {string} id
   */
  function headerRow(columns, height, width, inline, id) {
    const sort = config.sort, filters = config.filters ?? [];
    return ['div', { key: 'jc-header', class: 'jc-header', role: 'row', 'aria-rowindex': 1, style: {
      position: 'sticky', top: '0px', height: `${height}px`, width: `${width}px`, zIndex: 3 } },
    ...columns.map((column) => {
      const definition = config.columns[column.index], labelId = `${id}-h-${column.index}`;
      const direction = sort?.column === column.index && sort.direction !== 'none' ? sort.direction : undefined;
      const filter = filters.find((entry) => entry.column === column.index);
      return ['div', { key: column.index, class: column.pinned ? 'jc-header-cell jc-pin' : 'jc-header-cell', role: 'columnheader',
        'data-header': column.index, 'aria-colindex': column.index + 1, 'aria-sort': direction, style: { position: 'absolute',
          [inline]: `${column.pinned ? Math.max(column.start, viewport.left) : column.start}px`, width: `${column.size}px`,
          height: '100%', zIndex: column.pinned ? 1 : 0 } },
      definition.sortable
        ? ['button', { type: 'button', class: 'jc-sort', id: labelId, 'data-jc-sort': column.index }, definition.label]
        : ['span', { class: 'jc-header-label', id: labelId }, definition.label],
      definition.filterable ? ['input', { type: 'search', class: 'jc-filter', 'data-jc-filter': column.index,
        value: filter?.value ?? '', 'aria-label': definition.filterLabel,
        'aria-labelledby': definition.filterLabel === undefined ? labelId : undefined }] : null];
    })];
  }
  return {
    rowAxis, layout,
    /** The column axis: measured for a scalar `columnSize`, declared for an array or a fill column. */
    get columnAxis() { return columnAxis; },
    options() { return config; },
    position() { return { ...viewport }; },
    viewport(next) { viewport = { ...viewport, ...next }; const result = layout();
      if (result.state === 'ready') { viewport.top = result.rowRange.offset; viewport.left = result.columnRange.offset; saveAnchor(); }
      return result; },
    update(next) {
      const merged = { ...config, ...next };
      checkTableOptions(merged);
      const redeclare = declaredColumns(merged) && (declaredColumns(config) !== declaredColumns(merged)
        || merged.columnSize !== config.columnSize || merged.columnCount !== config.columnCount || merged.fillColumn !== config.fillColumn);
      const remeasure = !declaredColumns(merged) && declaredColumns(config);
      config = merged;
      rowAxis.update({ count: config.count, estimateSize: config.rowSize, indexOf: config.indexOf });
      if (redeclare || remeasure) { columnAxis.dispose(); columnAxis = createColumnAxis(config); }
      else if (!declaredColumns(config)) columnAxis.update({ count: config.columnCount, estimateSize: config.columnSize });
      restoreAnchor(); saveAnchor(); return layout();
    },
    measure(index, key, size, axis = 'row') {
      const engine = axis === 'column' ? columnAxis : rowAxis;
      const result = engine.measure(index, key, size);
      if (result.state === 'ready') { restoreAnchor(); saveAnchor(); }
      return { ...result, offset: viewport.top };
    },
    pin(rows = [], columns = []) { focusPins = { rows, columns }; return layout(); },
    restore(value) { anchor = value; const offset = restoreAnchor(); saveAnchor(); return scrollToOffset(offset); },
    snapshot() { return anchor ? { ...anchor, snapshot: config.snapshot } : null; },
    scrollToOffset,
    /** @param {number} index @param {number} [column] */
    scrollToIndex(index, column) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= config.count) return { state: 'error', reason: 'invalid-index' };
      if (column !== undefined) viewport.left = columnAxis.position(Math.max(0, Math.min(config.columnCount - 1, column)));
      return scrollToOffset(rowAxis.position(index));
    },
    scrollToKey(key) {
      if (!config.indexOf) return { state: 'error', reason: 'unsupported-seek' };
      return this.scrollToIndex(config.indexOf(key));
    },
    view(interaction = null, id = 'collection') {
      const result = layout();
      const grid = config.role !== 'listbox';
      const selection = (key) => interaction?.selected(key) ?? false;
      const active = interaction?.state().focus;
      const header = grid ? headerHeight(config) : 0;
      const inline = config.direction === 'rtl' ? 'right' : 'left';
      const rows = result.rows.map((row) => {
        const rowKey = JSON.stringify(row.key == null ? [0, row.index] : [1, row.key]);
        const rowId = row.key == null ? `${id}-p-${row.index}` : collectionItemId(id, row.key);
        const rowTop = row.pinned ? Math.max(row.start, viewport.top) : row.start;
        return ['div', { key: rowKey, 'data-row': row.index, 'data-key': row.key,
          role: grid ? 'row' : 'option', id: grid ? undefined : rowId,
          'aria-rowindex': grid ? row.index + (header ? 2 : 1) : undefined,
          'aria-posinset': grid ? undefined : row.index + 1,
          'aria-setsize': grid ? undefined : config.totalKnown === false ? -1 : config.count,
          'aria-selected': grid ? undefined : selection(row.key), class: row.pinned ? 'jc-row jc-pin' : 'jc-row', style: {
            position: 'absolute', top: `${header + rowTop}px`, height: `${row.size}px`, width: '100%', zIndex: row.pinned ? 2 : 0 } },
        ...result.columns.map((column) => ['div', { key: column.index, class: column.pinned ? 'jc-cell jc-pin' : 'jc-cell',
          role: grid ? 'gridcell' : undefined,
          id: grid ? `${rowId}-c-${column.index}` : undefined,
          'data-column': column.index, 'aria-colindex': grid ? column.index + 1 : undefined,
          'aria-selected': grid ? selection(row.key) : undefined,
          'data-active': active?.key === row.key && active?.column === column.index,
          style: { position: 'absolute', [inline]:
            `${column.pinned ? Math.max(column.start, viewport.left) : column.start}px`,
          width: `${column.size}px`, height: '100%', zIndex: column.pinned ? 1 : 0 } },
        ['div', { class: 'jc-content' }, row.key == null ? (config.loadingLabel ?? collectionText(config.messages)('collection/loading')) : config.renderCell(config.getItem(row.index), column.index, row.index)]])];
      });
      const width = result.columnRange?.extent ?? 0;
      return ['div', { class: 'jc-surface', style: { position: 'relative', height: `${(result.rowRange?.extent ?? 0) + header}px`,
        width: `${width}px` } }, ...(header ? [headerRow(result.columns, header, width, inline, id)] : []), ...rows];
    },
    stats() { const result = layout(); return { rows: result.rows.length, columns: result.columns.length,
      cells: result.rows.length * result.columns.length, rowMeasurements: rowAxis.stats(), columnMeasurements: columnAxis.stats() }; },
    dispose() { disposed = true; rowAxis.dispose(); columnAxis.dispose(); anchor = null; focusPins = { rows: [], columns: [] }; },
  };
}
