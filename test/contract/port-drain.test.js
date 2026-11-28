//@ts-check
/**
 * @file `servePort(...).drain()`: what a host awaits before it closes what
 * its handlers use. `close()` aborts every request in flight, but a handler
 * that does not honour `ctx.signal` runs on; `drain()` settles once every
 * request and every subscription settled and released its leases, and
 * closing after it meets no work.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { once } from 'node:events';

import { compileContract } from '@jarenjs/contract';
import { servePort, openPortClient } from '@jarenjs/contract/port';
import { load, shopHandlers } from './helpers.js';

const shop = compileContract(load('./fixtures/shop.contract.json'));
const live = compileContract({
  $contract: '0.1',
  operations: { feed: { kind: 'subscribe', output: { type: 'object', required: ['rows'], properties: { rows: { type: 'array' } } } } },
});

/** @type {MessagePort[]} */
const ports = [];
after(() => { for (const port of ports) port.close(); });

/** A MessageChannel whose ports close after the file. */
function channel() {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  return { server: port1, client: port2 };
}

/** A deferred: a promise with its resolver in hand. */
function gate() {
  /** @type {(value?: unknown) => void} */
  let open = () => {};
  const opened = new Promise((resolve) => { open = resolve; });
  return { opened, open };
}

/**
 * Whether a promise has settled once the queued work ran.
 * @param {Promise<unknown>} promise
 * @returns {Promise<'pending' | 'resolved' | 'rejected'>}
 */
async function state(promise) {
  /** @type {'pending' | 'resolved' | 'rejected'} */
  let s = 'pending';
  promise.then(() => { s = 'resolved'; }, () => { s = 'rejected'; });
  await new Promise((resolve) => setImmediate(resolve));
  return s;
}

/** A resource the handlers use and the host closes: a use after close throws, as a closed store does. */
function closable() {
  /** @type {string[]} */
  const used = [];
  let closed = false;
  return {
    used,
    /** @param {string} what */
    use(what) {
      if (closed) throw Object.assign(new Error('the resource is closed'), { code: 'CLOSED' });
      used.push(what);
    },
    close() { closed = true; },
  };
}

describe('servePort(...).drain()', () => {
  it('close() aborts a request in flight; a handler that runs on holds the drain, its leases release, and closing then meets no work', async () => {
    const resource = closable();
    /** @type {string[]} */
    const log = [];
    /** @type {unknown[]} */
    const observed = [];
    const entered = gate();
    const work = gate();
    const { server: serverPort, client: clientPort } = channel();
    const server = servePort(shop, {
      ...shopHandlers(),
      'catalog.load': async (input, ctx) => {
        const signal = /** @type {AbortSignal} */ (ctx.signal);
        const aborted = signal.aborted ? Promise.resolve() : once(signal, 'abort');
        entered.open();
        await aborted; // close() aborted it: deterministic, never a timer
        await work.opened;
        resource.use(signal.aborted ? 'after close() aborted it' : 'unaborted');
        return { revision: 1, products: [] };
      },
    }, {
      channel: serverPort,
      onError: (err) => { observed.push(err); },
      acquire: (input, identity, enter) => enter({ host: null, release: () => { log.push('released'); } }),
    });
    const client = openPortClient(shop, { channel: clientPort, timeoutMs: 60000 });
    void client.invoke('catalog.load', null);
    await entered.opened;
    server.close();
    const drained = server.drain();
    assert.strictEqual(await state(drained), 'pending', 'the handler has not settled yet');
    work.open();
    await drained;
    assert.deepStrictEqual([resource.used, log], [['after close() aborted it'], ['released']]);
    resource.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(observed, [], 'closing after the drain meets no work');
    client.close();
  });

  it('a request whose client cancelled holds the drain until its handler settled', async () => {
    const work = gate();
    const entered = gate();
    const { server: serverPort, client: clientPort } = channel();
    const server = servePort(shop, {
      ...shopHandlers(),
      'catalog.load': async () => {
        entered.open();
        await work.opened;
        return { revision: 1, products: [] };
      },
    }, { channel: serverPort });
    const client = openPortClient(shop, { channel: clientPort });
    const controller = new AbortController();
    const outcome = client.invoke('catalog.load', null, { signal: controller.signal });
    await entered.opened;
    controller.abort();
    assert.strictEqual((await outcome).ok, false);
    const drained = server.drain();
    assert.strictEqual(await state(drained), 'pending');
    work.open();
    await drained;
    server.close();
    client.close();
  });

  it('resolves at once when idle, before and after a request; a request still in identify holds it', async () => {
    const lookup = gate();
    let calls = 0;
    const { server: serverPort, client: clientPort } = channel();
    const server = servePort(shop, shopHandlers(), {
      channel: serverPort,
      identify: async () => {
        calls++;
        if (calls === 2) await lookup.opened; // the host's own session lookup
        return { host: null };
      },
    });
    const client = openPortClient(shop, { channel: clientPort });
    assert.strictEqual(await state(server.drain()), 'resolved');
    assert.strictEqual((await client.invoke('catalog.load', null)).ok, true);
    assert.strictEqual(await state(server.drain()), 'resolved');
    const second = client.invoke('catalog.load', null);
    while (calls < 2) await new Promise((resolve) => setImmediate(resolve));
    const drained = server.drain();
    assert.strictEqual(await state(drained), 'pending', 'identify has not answered yet');
    lookup.open();
    assert.strictEqual((await second).ok, true);
    await drained;
    server.close();
    client.close();
  });

  it('a live subscription holds the drain until close() ends it and its leases were released', async () => {
    /** @type {string[]} */
    const log = [];
    const { server: serverPort, client: clientPort } = channel();
    const server = servePort(live, { feed: () => ({ result: { rows: [] }, subscribe: () => () => {}, close: () => { log.push('closed'); } }) }, {
      channel: serverPort,
      acquire: (input, identity, enter) => enter({ host: null, release: () => { log.push('released'); } }),
    });
    const client = openPortClient(live, { channel: clientPort });
    const snapshot = gate();
    /** @type {string[]} */
    const ends = [];
    client.subscribe('feed', null, { onSnapshot: () => snapshot.open(), onEnd: (info) => { ends.push(info.reason); }, onError: () => {} });
    await snapshot.opened;
    const drained = server.drain();
    assert.strictEqual(await state(drained), 'pending', 'the stream is live');
    server.close();
    await drained;
    assert.deepStrictEqual(log, ['closed', 'released']);
    client.close();
  });

  it('a subscription still settling when close() ran holds the drain until its subscription closed and its lease released', async () => {
    /** @type {string[]} */
    const log = [];
    const settling = gate();
    const entered = gate();
    const { server: serverPort, client: clientPort } = channel();
    const server = servePort(live, {
      feed: async () => {
        entered.open();
        await settling.opened;
        return { result: { rows: [] }, subscribe: () => () => {}, close: () => { log.push('closed'); } };
      },
    }, {
      channel: serverPort,
      acquire: (input, identity, enter) => enter({ host: null, release: () => { log.push('released'); } }),
    });
    const client = openPortClient(live, { channel: clientPort });
    client.subscribe('feed', null, { onSnapshot: () => {}, onError: () => {} });
    await entered.opened;
    server.close();
    const drained = server.drain();
    assert.strictEqual(await state(drained), 'pending');
    settling.open();
    await drained;
    assert.deepStrictEqual(log, ['closed', 'released']);
    client.close();
  });
});
