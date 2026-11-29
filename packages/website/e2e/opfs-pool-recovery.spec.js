//@ts-check
import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Serve the worker bundle and the wasm build under one same-origin prefix. */
async function serveFixture(page) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('../../../test/db/opfs-pool-worker-fixture.js', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', write: false });
  const wasm = await readFile(fileURLToPath(import.meta.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm')));
  await page.route('**/opfs-pool-fixture/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('.wasm')) return route.fulfill({ body: wasm, contentType: 'application/wasm' });
    if (path.endsWith('.js')) return route.fulfill({ body: bundle.outputFiles[0].text, contentType: 'application/javascript' });
    return route.fulfill({ body: '<!doctype html><title>OPFS pool recovery</title>', contentType: 'text/html' });
  });
  await page.goto('/opfs-pool-fixture/');
}

/** Run worker steps from the page; a `crash` step's worker is terminated once it reports. */
const runSteps = (page, steps) => page.evaluate(async (steps) => {
  const results = [];
  for (const message of steps) {
    const worker = new Worker('/opfs-pool-fixture/worker.js', { type: 'module' });
    const reply = await new Promise((resolve) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = (event) => resolve({ step: 'error', error: event.message });
      worker.postMessage({ ...message, wasmUrl: '/opfs-pool-fixture/sqlite3.wasm' });
    });
    worker.terminate();
    results.push(reply);
  }
  return results;
}, steps);

test.describe('the OPFS SAH-pool handle', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'the pool recovery is verified in chromium; other engines are not yet run');

  test('rolls back the hot journal a terminated worker leaves mid-transaction', async ({ page }) => {
    await serveFixture(page);
    const pool = `recovery-${Date.now().toString(36)}`;
    const [crash, reopen] = await runSteps(page, [
      { step: 'crash', pool, path: '/crash.db' },
      { step: 'reopen', pool, path: '/crash.db' },
    ]);
    expect(crash.step, crash.error).toBe('spilled');
    expect(crash.before).toEqual({ rows: 2000, matching: 2000, integrity: 'ok' });
    expect(crash.files).toContain('/crash.db-journal');
    expect(reopen.step, reopen.error).toBe('reopened');
    expect(reopen.files).toContain('/crash.db-journal');
    expect(reopen.after).toEqual({ rows: 2000, matching: 2000, integrity: 'ok' });
    expect(reopen.journal).toBe(false);
  });

  test('leaves a live journal of a second connection on the same path alone', async ({ page }) => {
    await serveFixture(page);
    const pool = `live-${Date.now().toString(36)}`;
    const [live] = await runSteps(page, [{ step: 'live', pool, path: '/live.db' }]);
    expect(live.step, live.error).toBe('live');
    expect(live.spilled).toBe(true);
    expect(live.read).toBe(2000);
    expect(live.committed).toEqual({ rows: 2000, matching: 2000, integrity: 'ok' });
    expect(live.reopened).toEqual({ rows: 2000, matching: 2000, integrity: 'ok' });
  });
});
