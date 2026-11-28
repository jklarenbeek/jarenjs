//@ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCollection } from '@jarenjs/collection';
import { mountCollection } from '@jarenjs/collection/component';
import { collectionHost } from './dom-host.js';

const base = { count: 50, keyAt: (i) => `row-${i}`, indexOf: (key) => Number(key.slice(4)), getItem: (i) => ({ id: `row-${i}` }),
  renderCell: (row, column) => `${row.id}:${column}`, overscan: 0, columnOverscan: 0 };
const columns = [{ label: 'Name', sortable: true }, { label: 'City', filterable: true }, { label: 'Score', sortable: true, filterable: true, filterLabel: 'Filter score' }];
const geometry = (layout) => layout.columns.map((column) => [column.index, column.start, column.size]);
/** Find vnodes by a predicate over their props. */
function find(vnode, test, out = []) {
  if (!Array.isArray(vnode) || typeof vnode[0] !== 'string') return out;
  if (vnode[1] && typeof vnode[1] === 'object' && !Array.isArray(vnode[1]) && test(vnode[1], vnode)) out.push(vnode);
  for (const child of vnode.slice(2)) find(child, test, out);
  return out;
}

describe('table structure: per-column sizes and the fill column', () => {
  it('places declared column sizes by their prefix sums and windows them', () => {
    const c = createCollection({ ...base, columnCount: 4, columnSize: [80, 120, 60, 200] });
    assert.deepEqual(geometry(c.viewport({ width: 190, height: 100 })), [[0, 0, 80], [1, 80, 120]]);
    assert.deepEqual(geometry(c.viewport({ left: 150 })), [[1, 80, 120], [2, 200, 60], [3, 260, 200]]);
    assert.equal(c.layout().columnRange.extent, 460);
    assert.equal(c.columnAxis.indexAt(259), 2); assert.equal(c.columnAxis.indexAt(260), 3);
    assert.deepEqual(c.measure(1, 'col-1', 300, 'column'), { state: 'error', reason: 'declared-size', offset: 0 });
    assert.deepEqual(c.stats().columnMeasurements, { measurements: 0, bytes: 0, summaries: 0 });
    c.dispose();
  });
  it('answers an array of equal sizes exactly as the scalar size', () => {
    const scalar = createCollection({ ...base, columnCount: 20, columnSize: 100, columnOverscan: 1 });
    const array = createCollection({ ...base, columnCount: 20, columnSize: Array(20).fill(100), columnOverscan: 1 });
    for (const view of [{ left: 0, width: 250, height: 90 }, { left: 333, width: 401, height: 90 }, { left: 1900, width: 300, height: 90 }, { left: 0, width: 0, height: 90 }]) {
      const a = scalar.viewport(view), b = array.viewport(view);
      assert.deepEqual(geometry(b), geometry(a)); assert.deepEqual(b.columnRange, a.columnRange);
    }
    scalar.dispose(); array.dispose();
  });
  it('widens one fill column to the remaining viewport width, never below its declared size', () => {
    const c = createCollection({ ...base, columnCount: 3, columnSize: [80, 120, 60], fillColumn: 1 });
    assert.deepEqual(geometry(c.viewport({ width: 400, height: 100 })), [[0, 0, 80], [1, 80, 260], [2, 340, 60]]);
    assert.equal(c.layout().columnRange.extent, 400);
    assert.deepEqual(geometry(c.viewport({ width: 200 })), [[0, 0, 80], [1, 80, 120]]);
    assert.equal(c.layout().columnRange.extent, 260);
    const scalar = createCollection({ ...base, columnCount: 3, columnSize: 100, fillColumn: 2 });
    assert.deepEqual(geometry(scalar.viewport({ width: 500, height: 100 })), [[0, 0, 100], [1, 100, 100], [2, 200, 300]]);
    c.dispose(); scalar.dispose();
  });
  it('switches between declared and measured column axes on update', () => {
    const c = createCollection({ ...base, columnCount: 3, columnSize: 100 });
    c.viewport({ width: 500, height: 100 });
    c.update({ columnSize: [50, 60, 70] }); assert.deepEqual(geometry(c.layout()), [[0, 0, 50], [1, 50, 60], [2, 110, 70]]);
    c.update({ columnCount: 2, columnSize: [10, 20] }); assert.deepEqual(geometry(c.layout()), [[0, 0, 10], [1, 10, 20]]);
    c.update({ columnSize: 30 }); assert.deepEqual(geometry(c.layout()), [[0, 0, 30], [1, 30, 30]]);
    assert.equal(c.measure(1, 'col-1', 45, 'column').state, 'ready'); assert.equal(c.columnAxis.size(1), 45);
    c.dispose();
  });
  it('refuses malformed table options with a RangeError before anything changes', () => {
    const make = (extra) => () => createCollection({ ...base, columnCount: 3, ...extra });
    for (const [extra, message] of [
      [{ columnSize: [80, 120] }, 'Invalid columnSize'], [{ columnSize: [80, 0, 60] }, 'Invalid columnSize'],
      [{ columnSize: [80, Infinity, 60] }, 'Invalid columnSize'], [{ fillColumn: 3 }, 'Invalid fillColumn'], [{ fillColumn: 1.5 }, 'Invalid fillColumn'],
      [{ columns: columns.slice(0, 2) }, 'Invalid columns'], [{ columns: [{ label: 1 }, { label: 'b' }, { label: 'c' }] }, 'Invalid columns'],
      [{ columns, role: 'listbox' }, 'Invalid columns'], [{ columns, headerSize: 0 }, 'Invalid headerSize'],
      [{ sort: { column: 3, direction: 'ascending' } }, 'Invalid sort'], [{ sort: { column: 0, direction: 'up' } }, 'Invalid sort'],
      [{ filters: [{ column: 0, value: 1 }] }, 'Invalid filters'], [{ filters: [{ column: 0, value: 'a' }, { column: 0, value: 'b' }] }, 'Invalid filters'],
    ]) assert.throws(make(extra), { name: 'RangeError', message }, JSON.stringify(extra));
    const c = createCollection({ ...base, columnCount: 3, columnSize: [80, 120, 60] });
    c.viewport({ width: 500, height: 100 });
    assert.throws(() => c.update({ columnCount: 4 }), { message: 'Invalid columnSize' });
    assert.equal(c.options().columnCount, 3); assert.deepEqual(geometry(c.layout()), [[0, 0, 80], [1, 80, 120], [2, 200, 60]]);
    c.dispose();
  });
});

describe('table structure: the columnheader row', () => {
  it('renders ARIA row 1 above data rows numbered from 2, sticky over the rows it covers', () => {
    const c = createCollection({ ...base, columnCount: 3, columnSize: [80, 120, 60], columns, rowSize: 40, headerSize: 50 });
    const layout = c.viewport({ width: 260, height: 210 });
    assert.deepEqual(layout.rows.map((row) => row.index), [0, 1, 2, 3]); // (210 - 50) / 40 rows
    const vnode = c.view(null, 't');
    assert.equal(vnode[1].style.height, `${50 * 40 + 50}px`);
    const [header] = find(vnode, (props) => props.role === 'row' && props.class === 'jc-header');
    assert.deepEqual([header[1]['aria-rowindex'], header[1].style.position, header[1].style.top, header[1].style.height], [1, 'sticky', '0px', '50px']);
    assert.deepEqual(find(header, (props) => props.role === 'columnheader').map((cell) => [cell[1]['aria-colindex'], cell[1].style.left, cell[1].style.width]),
      [[1, '0px', '80px'], [2, '80px', '120px'], [3, '200px', '60px']]);
    assert.deepEqual(find(vnode, (props) => props.class === 'jc-row').map((row) => [row[1]['aria-rowindex'], row[1].style.top]),
      [[2, '50px'], [3, '90px'], [4, '130px'], [5, '170px']]);
    c.scrollToIndex(49); assert.equal(c.position().top, 50 * 40 - 160);
    c.dispose();
  });
  it('labels a sortable header with a button, a filterable one with a search input, and defaults its height', () => {
    const c = createCollection({ ...base, columnCount: 3, columnSize: 100, columns, sort: { column: 2, direction: 'descending' },
      filters: [{ column: 1, value: 'Ams' }] });
    c.viewport({ width: 300, height: 400 });
    const vnode = c.view(null, 't');
    const [header] = find(vnode, (props) => props.class === 'jc-header');
    assert.equal(header[1].style.height, '88px');
    const cells = find(header, (props) => props.role === 'columnheader');
    assert.deepEqual(cells.map((cell) => cell[1]['aria-sort']), [undefined, undefined, 'descending']);
    assert.deepEqual(find(header, (props) => 'data-jc-sort' in props).map((button) => [button[0], button[1].id, button[2]]),
      [['button', 't-h-0', 'Name'], ['button', 't-h-2', 'Score']]);
    assert.deepEqual(find(header, (props) => 'data-jc-filter' in props).map((input) => [input[1].type, input[1].value, input[1]['aria-label'], input[1]['aria-labelledby']]),
      [['search', 'Ams', undefined, 't-h-1'], ['search', '', 'Filter score', undefined]]);
    c.update({ sort: { column: 2, direction: 'none' } });
    assert.deepEqual(find(c.view(null, 't'), (props) => props.role === 'columnheader').map((cell) => cell[1]['aria-sort']), [undefined, undefined, undefined]);
    const single = createCollection({ ...base, columnCount: 1, columns: [{ label: 'Only' }] });
    single.viewport({ width: 300, height: 400 });
    assert.equal(find(single.view(), (props) => props.class === 'jc-header')[0][1].style.height, '44px');
    c.dispose(); single.dispose();
  });
  it('virtualizes header cells with the data columns and keeps pinned ones at the edge', () => {
    const c = createCollection({ ...base, columnCount: 30, columnSize: 100, columnPins: [0], columns: Array.from({ length: 30 }, (_, i) => ({ label: `C${i}` })) });
    c.viewport({ left: 1000, width: 250, height: 300 });
    const header = find(c.view(), (props) => props.class === 'jc-header')[0];
    assert.deepEqual(find(header, (props) => props.role === 'columnheader').map((cell) => [cell[1]['data-header'], cell[1].style.left, cell[1].class]),
      [[0, '1000px', 'jc-header-cell jc-pin'], [10, '1000px', 'jc-header-cell'], [11, '1100px', 'jc-header-cell'], [12, '1200px', 'jc-header-cell']]);
    c.dispose();
  });
});

describe('table header: host-owned sort and filters in the mounted grid', () => {
  const mount = (extra = {}) => {
    const env = collectionHost({ width: 300, height: 300 });
    const sorts = [], filters = [];
    const c = mountCollection(env.host, { ...env, ...base, columnCount: 3, columnSize: 100, columns,
      onSortChange: (next) => sorts.push(next), onFilterChange: (next) => filters.push(next), ...extra });
    const sortButton = (column) => c.element.querySelectorAll('[data-jc-sort]').find((node) => node.getAttribute('data-jc-sort') === String(column));
    const filterInput = (column) => c.element.querySelectorAll('[data-jc-filter]').find((node) => node.getAttribute('data-jc-filter') === String(column));
    const ariaSort = () => c.element.querySelectorAll('[data-header]').map((cell) => cell.getAttribute('aria-sort'));
    return { env, c, sorts, filters, sortButton, filterInput, ariaSort };
  };
  it('counts the header row in aria-rowcount', () => {
    const { c } = mount();
    assert.equal(c.element.getAttribute('aria-rowcount'), '51'); assert.equal(c.element.getAttribute('aria-colcount'), '3');
    c.update({ totalKnown: false }); assert.equal(c.element.getAttribute('aria-rowcount'), '-1');
    c.dispose();
  });
  it('scrolls a declared, filled column axis by its own extent', () => {
    const { c, env } = mount({ columnSize: [100, 150, 90], fillColumn: 0 });
    const widths = () => c.element.querySelectorAll('[data-header]').map((cell) => /width:([^;]+)/.exec(String(cell.style))?.[1]);
    assert.deepEqual(widths(), ['100px', '150px', '90px']);
    c.element.clientWidth = 600; c.refresh();
    assert.deepEqual(widths(), ['360px', '150px', '90px']);
    c.element.clientWidth = 200; c.element.scrollLeft = 140; c.refresh(); env.flush();
    assert.deepEqual([c.controller.position().left, c.controller.columnAxis.extent()], [140, 340]);
    c.dispose();
  });
  it('requests the next sort direction on a header click and shows only the sort the host passed', () => {
    const { c, sorts, sortButton, ariaSort } = mount();
    c.element.fire('click', { target: sortButton(0) });
    assert.deepEqual(sorts, [{ column: 0, direction: 'ascending' }]);
    assert.deepEqual(ariaSort(), [null, null, null]);
    c.update({ sort: { column: 0, direction: 'ascending' } }); assert.deepEqual(ariaSort(), ['ascending', null, null]);
    c.element.fire('click', { target: sortButton(0) });
    c.update({ sort: sorts.at(-1) }); assert.deepEqual(ariaSort(), ['descending', null, null]);
    c.element.fire('click', { target: sortButton(0) });
    c.update({ sort: sorts.at(-1) }); assert.deepEqual(ariaSort(), [null, null, null]);
    c.element.fire('click', { target: sortButton(0) });
    c.update({ sort: { column: 2, direction: 'descending' } }); c.element.fire('click', { target: sortButton(0) });
    assert.deepEqual(sorts.slice(1), [{ column: 0, direction: 'descending' }, { column: 0, direction: 'none' },
      { column: 0, direction: 'ascending' }, { column: 0, direction: 'ascending' }]);
    assert.deepEqual(c.interaction.state().selection.keys, []); assert.equal(c.interaction.state().focus, null);
    c.dispose();
  });
  it('leaves Enter and Space on a header control to the control, so a press is one native click', () => {
    let activated = 0, prevented = 0;
    const { c, sorts, sortButton } = mount({ onActivate: () => activated++ });
    c.element.fire('focusin', { target: sortButton(2) });
    assert.equal(c.interaction.state().focus, null);
    for (const key of ['Enter', ' ', 'ArrowDown', 'Escape']) c.element.fire('keydown', { key, target: sortButton(2), preventDefault: () => prevented++ });
    assert.deepEqual([activated, prevented, sorts.length, c.interaction.state().focus], [0, 0, 0, null]);
    c.element.fire('keydown', { key: 'ArrowDown', target: c.element, preventDefault: () => prevented++ });
    assert.equal(prevented, 1);
    c.dispose();
  });
  it('reports filter text, not mid-composition, not the value the host already holds, through one listener while a filter exists', () => {
    const { c, filters, filterInput } = mount();
    assert.equal(c.stats().listeners, 7);
    const input = filterInput(1);
    input.value = 'Am'; c.element.fire('input', { target: input });
    c.element.fire('compositionstart', { target: input }); input.value = 'Amx'; c.element.fire('input', { target: input, isComposing: true });
    input.value = 'Ams'; c.element.fire('compositionend', { target: input });
    assert.deepEqual(filters, [{ column: 1, value: 'Am' }, { column: 1, value: 'Ams' }]);
    c.update({ filters: [{ column: 1, value: 'Ams' }] });
    c.element.fire('input', { target: input });
    assert.equal(filters.length, 2);
    assert.equal(filterInput(1), input); assert.equal(input.value, 'Ams');
    c.scrollToIndex(30); assert.equal(filterInput(1), input);
    c.update({ columns: columns.map((column) => ({ ...column, filterable: false })) });
    assert.equal(c.stats().listeners, 6); assert.equal(filterInput(1), undefined);
    c.dispose(); assert.equal(c.stats().listeners, 0);
  });
  it('keeps a focused header control mounted while its column scrolls away', () => {
    const wide = Array.from({ length: 30 }, (_, i) => ({ label: `C${i}`, filterable: i === 0 }));
    const { c, env, filterInput } = mount({ columnCount: 30, columns: wide });
    const input = filterInput(0); input.focus();
    c.scrollToIndex(0, 20); env.flush();
    assert.equal(filterInput(0), input);
    assert.deepEqual(c.element.querySelectorAll('[data-header]').map((cell) => cell.getAttribute('data-header')).slice(0, 2), ['0', '20']);
    c.dispose();
  });
  it('lets a focused header control go before it costs the grid its column pin credits', () => {
    const wide = Array.from({ length: 30 }, (_, i) => ({ label: `C${i}`, filterable: i === 3 }));
    const { c, env, filterInput } = mount({ columnCount: 30, columns: wide, columnPins: [0], columnPinBudget: 2 });
    c.scrollToIndex(0, 5);
    c.element.fire('click', { target: c.element.querySelectorAll('.jc-cell').find((node) => node.getAttribute('data-column') === '5') });
    c.scrollToIndex(0, 3); filterInput(3).focus();
    c.scrollToIndex(0, 20); env.flush();
    assert.deepEqual([c.element.getAttribute('data-state'), filterInput(3), c.stats().columns], ['ready', undefined, 5]);
    c.dispose();
  });
  it('refuses a malformed sort or filter on update before the interaction or the controller changes', () => {
    const { c } = mount({ selection: { mode: 'keys', keys: [], ranges: [], exclusions: [], query: '', snapshot: '' } });
    const before = c.interaction.state().selection;
    assert.throws(() => c.update({ sort: { column: 9, direction: 'ascending' }, selection: { ...before, keys: ['row-1'] } }), { message: 'Invalid sort' });
    assert.deepEqual(c.interaction.state().selection, before); assert.equal(c.controller.options().sort, undefined);
    c.dispose();
  });
});
