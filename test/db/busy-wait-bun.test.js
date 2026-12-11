import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { childReport } from '../lib/child-report.js';

// The busy wait under bun:sqlite (busy-wait.test.js holds Node's), in a
// file of its own: a host without Bun skips this one.
it('the Bun binding owns the busy wait of a handle it opened, and asks a store\'s notice before each retry', (t) => {
  const which = spawnSync('bun', ['--version'], { encoding: 'utf8' });
  if (which.status !== 0) return t.skip('no bun binary on PATH');
  const fixture = fileURLToPath(new URL('./fixtures/busy-wait-bun.mjs', import.meta.url));
  const run = spawnSync('bun', ['run', fixture], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, FORCE_COLOR: '0' } });
  const report = childReport(run);
  assert.equal(report?.runtime, 'bun', run.stderr);
  // the engine waits nothing outside a transaction, the whole wait in one and under a cursor that writes
  assert.deepEqual(report.engine, [0, 750, 0, 900, 900, 0]);
  assert.deepEqual(report.hook, ['refused by the hook', 3]);
  assert.deepEqual(report.lent, [321, 321], 'a handle the caller lends keeps its own');
  assert.deepEqual(report.waits, {
    statement: [1, true], transaction: [1, true], script: [1, true], late: ['SQLITE_BUSY', true],
    open: true, get: ['first', true], all: [1, true], cursor: [['first'], true], commit: [1, true, 1],
  });
  assert.deepEqual(report.notice, ['JD2107', true, 0], 'refused before the holder lets go, with nothing written');
  assert.equal(run.status, 0, run.stderr);
});
