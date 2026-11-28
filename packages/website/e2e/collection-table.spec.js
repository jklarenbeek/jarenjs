import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const bundle = await build({ stdin: { contents: "export * from '@jarenjs/collection/component'; export * from '@jarenjs/collection'; export * from '@jarenjs/app';", resolveDir: root },
  bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'CollectionTest' });

// A host-owned table over local rows: the host sorts and filters its array and passes the state back.
async function setup(page, options = {}) {
  await page.setContent('<main id="host" style="width:520px"></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate((options) => {
    const source = Array.from({ length: 500 }, (_, i) => ({ id: `row-${i}`, name: `Name ${String((i * 7919) % 500).padStart(3, '0')}`, city: ['Delft', 'Amsterdam', 'Rotterdam'][i % 3] }));
    const fields = ['id', 'name', 'city'];
    window.events = { sort: [], filter: [], activate: 0 };
    window.state = { sort: null, filters: [] };
    window.view = source;
    const arrange = () => {
      let rows = source.filter((row) => window.state.filters.every((f) => row[fields[f.column]].includes(f.value)));
      const sort = window.state.sort;
      if (sort && sort.direction !== 'none') rows = [...rows].sort((a, b) => (a[fields[sort.column]] < b[fields[sort.column]] ? -1 : a[fields[sort.column]] > b[fields[sort.column]] ? 1 : 0) * (sort.direction === 'descending' ? -1 : 1));
      window.view = rows;
      window.c.update({ count: rows.length, sort: window.state.sort, filters: window.state.filters, query: JSON.stringify(window.state) });
    };
    window.c = window.CollectionTest.mountCollection(document.getElementById('host'), {
      count: source.length, keyAt: (i) => window.view[i]?.id, indexOf: (key) => window.view.findIndex((row) => row.id === key),
      getItem: (i) => window.view[i], renderCell: (row, column) => row[fields[column]], columnCount: 3, columnSize: [90, 160, 120], fillColumn: 1,
      columns: [{ label: 'Id', sortable: true }, { label: 'Name', sortable: true, filterable: true }, { label: 'City', filterable: true, filterLabel: 'Filter city' }],
      rowSize: 40, headerSize: 80, height: 400, overscan: 2,
      onSortChange: (next) => { window.events.sort.push(next); window.state = { ...window.state, sort: next }; arrange(); },
      onFilterChange: (next) => { window.events.filter.push(next);
        window.state = { ...window.state, filters: [...window.state.filters.filter((f) => f.column !== next.column), ...(next.value ? [next] : [])] }; arrange(); },
      onActivate: () => window.events.activate++, ...options });
  }, options);
}
const firstKeys = (page) => page.evaluate(() => [...document.querySelectorAll('.jc-row')].sort((a, b) => a.offsetTop - b.offsetTop).slice(0, 3).map((row) => row.getAttribute('data-key')));

test('the columnheader row is ARIA row 1, sticky above the rows, with one fill column', async ({ page }) => {
  await setup(page);
  const grid = page.locator('.jc-viewport');
  await expect(grid).toHaveAttribute('aria-rowcount', '501');
  const header = page.locator('.jc-header');
  await expect(header).toHaveAttribute('role', 'row');
  await expect(header).toHaveAttribute('aria-rowindex', '1');
  await expect(page.getByRole('columnheader')).toHaveCount(3);
  await expect(page.locator('.jc-row[data-key="row-0"]')).toHaveAttribute('aria-rowindex', '2');
  const widths = await page.evaluate(() => [...document.querySelectorAll('[data-header]')].map((cell) => cell.getBoundingClientRect().width));
  const client = await page.evaluate(() => window.c.element.clientWidth);
  expect(widths[0]).toBe(90); expect(widths[2]).toBe(120); expect(widths[1]).toBe(client - 210);
  await page.evaluate(() => { window.c.scrollToIndex(200); });
  const geometry = await page.evaluate(() => {
    const top = window.c.element.getBoundingClientRect().top + window.c.element.clientTop;
    const row = document.querySelector('.jc-row[data-row="200"]');
    return { header: document.querySelector('.jc-header').getBoundingClientRect().top - top, row: row.getBoundingClientRect().top - top, index: row.getAttribute('aria-rowindex') };
  });
  expect(geometry.header).toBeCloseTo(0, 0); expect(geometry.row).toBeCloseTo(80, 0); expect(geometry.index).toBe('202');
  const hit = await page.evaluate(() => { const box = window.c.element.getBoundingClientRect(); return document.elementFromPoint(box.left + 40, box.top + 20)?.closest('.jc-header') !== null; });
  expect(hit).toBe(true);
});

test('a header click, Enter and Space each request one sort; the grid shows the sort the host passed', async ({ page }) => {
  await setup(page);
  const name = page.getByRole('button', { name: 'Name' });
  await name.click();
  await expect(page.locator('[data-header="1"]')).toHaveAttribute('aria-sort', 'ascending');
  expect(await page.evaluate(() => window.events.sort)).toEqual([{ column: 1, direction: 'ascending' }]);
  expect(await firstKeys(page)).toEqual(['row-0', 'row-179', 'row-358']);
  await name.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('[data-header="1"]')).toHaveAttribute('aria-sort', 'descending');
  await page.keyboard.press(' ');
  await expect(page.locator('[data-header="1"]')).not.toHaveAttribute('aria-sort', /./);
  expect(await page.evaluate(() => window.events.sort.map((e) => e.direction))).toEqual(['ascending', 'descending', 'none']);
  expect(await page.evaluate(() => [window.events.activate, window.c.interaction.state().selection.keys.length])).toEqual([0, 0]);
  await expect(name).toBeFocused();
  await expect(page.locator('[aria-sort]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Id' }).click();
  await expect(page.locator('[aria-sort]')).toHaveCount(1);
});

test('typing in a header filter reports each value, keeps the input and its caret, and the host narrows the rows', async ({ page }) => {
  await setup(page);
  const filter = page.getByRole('searchbox', { name: 'Filter city' });
  await expect(page.getByRole('searchbox', { name: 'Name' })).toHaveCount(1);
  await page.evaluate(() => { window.filterNode = document.querySelector('[data-jc-filter="2"]'); });
  await filter.click(); await page.keyboard.type('Amst');
  await expect(page.locator('.jc-viewport')).toHaveAttribute('aria-rowcount', '168');
  expect(await page.evaluate(() => window.events.filter.map((e) => e.value))).toEqual(['A', 'Am', 'Ams', 'Amst']);
  expect(await filter.evaluate((el) => [el === window.filterNode, el.value, el.selectionStart, document.activeElement === el])).toEqual([true, 'Amst', 4, true]);
  await page.keyboard.press('ArrowLeft'); await page.keyboard.type('x');
  expect(await filter.evaluate((el) => [el.value, el.selectionStart])).toEqual(['Amsxt', 4]);
  await expect(page.locator('.jc-row')).toHaveCount(0);
  await page.keyboard.press('Backspace');
  await expect(page.locator('.jc-viewport')).toHaveAttribute('aria-rowcount', '168');
  expect(await page.evaluate(() => window.events.activate)).toBe(0);
});

test('a provider table sorts through arrange and the coordinator reset', async ({ page }) => {
  await page.setContent('<main id="host" style="width:400px"></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const keys = await page.evaluate(async () => {
    const { createArrayRangeProvider, createCollectionCoordinator, mountProviderCollection } = window.CollectionTest;
    const provider = createArrayRangeProvider(Array.from({ length: 300 }, (_, i) => ({ id: `row-${i}`, score: (i * 37) % 101 })), { source: 'scores' });
    const coordinator = createCollectionCoordinator(provider, { pageRows: 32, maxPages: 2, maxRows: 64 });
    const fields = ['id', 'score'];
    const handle = mountProviderCollection(document.getElementById('host'), coordinator, { columnCount: 2, columnSize: 150,
      columns: [{ label: 'Id' }, { label: 'Score', sortable: true }], renderCell: (row, column) => String(row[fields[column]]), height: 300,
      onSortChange: (sort) => { coordinator.reset(provider.arrange({ sort: [{ field: fields[sort.column], direction: sort.direction }] })); handle.mounted.update({ sort }); } });
    const settle = async () => { for (let i = 0; i < 20; i++) { await new Promise((r) => requestAnimationFrame(r)); if (document.querySelector('.jc-row[data-row="0"]')?.getAttribute('data-key')) break; } };
    await settle(); const pair = () => [0, 1].map((i) => document.querySelector(`.jc-row[data-row="${i}"]`)?.getAttribute('data-key'));
    const before = pair();
    document.querySelector('[data-jc-sort="1"]').click(); await settle();
    const after = pair();
    const aria = document.querySelector('[data-header="1"]').getAttribute('aria-sort');
    await handle.dispose();
    return { before, after, aria };
  });
  expect(keys).toEqual({ before: ['row-0', 'row-1'], after: ['row-0', 'row-101'], aria: 'ascending' });
});
