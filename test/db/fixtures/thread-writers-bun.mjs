// Under Bun, two stores of one file through the Bun driver: a write of one
// beside the other's transaction held across an await waits for its commit
// while the loop turns, and a write that transaction awaits is refused past
// the busy timeout. One JSON line the spawning test reads.
import { openStore } from '@jarenjs/db';
import { bunDriver } from '@jarenjs/db/bun';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'jaren-thread-writers-'));
const report = { runtime: typeof Bun === 'undefined' ? 'node' : 'bun' };
const collection = () => ({ schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  const path = join(directory, 'store.db');
  const a = await openStore({ $model: '0.1', collections: { a_items: collection() } },
    { driver: bunDriver(), path, namespace: 'a', busyTimeout: 400 });
  const b = await openStore({ $model: '0.1', collections: { b_items: collection() } },
    { driver: bunDriver(), path, namespace: 'b', busyTimeout: 400 });
  try {
    const order = [];
    let write;
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 5);
    timer.unref();
    await a.transaction(async (tx) => {
      await tx.collection('a_items').insert({ id: 'a1' });
      write = b.collection('b_items').insert({ id: 'b1' }).then(() => { order.push('b wrote'); });
      await sleep(300);
      order.push('a commits');
    });
    await write;
    clearInterval(timer);
    Object.assign(report, { order, turns });
    await a.transaction(async (tx) => {
      await tx.collection('a_items').insert({ id: 'a2' });
      const started = performance.now();
      report.refused = await b.collection('b_items').insert({ id: 'b2' }).then(() => null, (error) => error.code);
      report.waited = performance.now() - started;
    });
    // two deferred transactions begun together: the second one's first write
    // waits for the first one's commit; one that read first is refused at once
    const together = async (readFirst) => {
      let last = performance.now(), gap = 0;
      const look = () => { gap = Math.max(gap, performance.now() - last); last = performance.now(); };
      const beat = setInterval(look, 10);
      const one = (store, name) => store.transaction(async (tx) => {
        if (readFirst) await tx.collection(name).get('none');
        await new Promise((resolve) => setImmediate(resolve));
        await tx.collection(name).put({ id: `both${readFirst}` });
        await sleep(50);
      }).then(() => 'ok', (error) => error.message);
      const outcomes = await Promise.all([one(a, 'a_items'), one(b, 'b_items')]);
      look();
      clearInterval(beat);
      return { outcomes, gap };
    };
    report.together = await together(false);
    report.read = await together(true);
    report.committed = (await a.collection('a_items').get('a2')) !== undefined;
  }
  finally {
    await b.close();
    await a.close();
  }
}
catch (error) {
  report.error = String(error?.stack ?? error);
}
finally {
  rmSync(directory, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(report)}\n`);
