//@ts-check
/**
 * @file `dispatcher.drain()`: what a host awaits before it closes what its
 * handlers use. A client that leaves mid-request does not stop its handler,
 * so a host that closed its server and then its store under that work saw
 * the late call fail on the closed store; `drain()` settles once the
 * handler settled and every lease was released — a streamed body's and an
 * SSE stream's included — and closing after it meets no work.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { once } from 'node:events';

import { compileContract } from '@jarenjs/contract';
import { serveHttp } from '@jarenjs/contract/http';
import { toNodeHandler } from '@jarenjs/contract/node';
import { createMemoryLedger } from '@jarenjs/contract/ledger';
import { load, shopHandlers } from './helpers.js';

const shop = compileContract(load('./fixtures/shop.contract.json'));
const live = compileContract({
  $contract: '0.1',
  operations: { feed: { kind: 'subscribe', output: { type: 'object', required: ['rows'], properties: { rows: { type: 'array' } } } } },
});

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

/** @param {http.Server} server @returns {Promise<string>} */
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return `http://127.0.0.1:${address.port}`;
}

describe('dispatcher.drain()', () => {
  it('a client that left mid-request: drain() settles only once its handler did, and closing then meets no work', async () => {
    const resource = closable();
    /** @type {unknown[]} */
    const observed = [];
    const entered = gate();
    const work = gate();
    const dispatcher = serveHttp(shop, {
      ...shopHandlers(),
      'catalog.load': async (input, ctx) => {
        const signal = /** @type {AbortSignal} */ (ctx.signal);
        const left = signal.aborted ? Promise.resolve() : once(signal, 'abort');
        entered.open();
        await left; // the client is gone: deterministic, never a timer
        await work.opened;
        resource.use(signal.aborted ? 'after the client left' : 'while the client waited');
        return { revision: 1, products: [] };
      },
    }, { ledger: createMemoryLedger(), onError: (err) => { observed.push(err); } });
    const server = http.createServer(toNodeHandler(dispatcher));
    const origin = await listen(server);
    const client = new AbortController();
    const answered = fetch(origin + '/api/catalog', { signal: client.signal }).then(() => 'answered', (err) => err.name);
    await entered.opened;
    client.abort();
    assert.strictEqual(await answered, 'AbortError');
    // the host's shutdown: the listener closes at once, the handler still runs
    await new Promise((resolve) => server.close(resolve));
    const drained = dispatcher.drain();
    assert.strictEqual(await state(drained), 'pending', 'the handler has not settled yet');
    work.open();
    await drained;
    assert.deepStrictEqual(resource.used, ['after the client left']);
    resource.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(observed, [], 'closing after the drain meets no work');
  });

  it('resolves at once when nothing is in flight, before and after a request', async () => {
    const dispatcher = serveHttp(shop, shopHandlers(), { ledger: createMemoryLedger() });
    assert.strictEqual(await state(dispatcher.drain()), 'resolved');
    const response = await dispatcher.dispatch({ method: 'GET', url: '/api/catalog', headers: {}, body: null });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(await state(dispatcher.drain()), 'resolved');
  });

  it('every drain waits for every request, one that starts while it waits and one that fails included; it never rejects', async () => {
    const first = gate();
    const second = gate();
    let calls = 0;
    /** @type {unknown[]} */
    const observed = [];
    const dispatcher = serveHttp(shop, {
      ...shopHandlers(),
      'catalog.load': async () => {
        calls++;
        if (calls === 1) {
          await first.opened;
          return { revision: 1, products: [] };
        }
        await second.opened;
        throw new Error('the second request broke');
      },
    }, { ledger: createMemoryLedger(), onError: (err) => { observed.push(err); } });
    const a = dispatcher.dispatch({ method: 'GET', url: '/api/catalog', headers: {}, body: null });
    const one = dispatcher.drain();
    const two = dispatcher.drain();
    const b = dispatcher.dispatch({ method: 'GET', url: '/api/catalog', headers: {}, body: null });
    first.open();
    assert.strictEqual((await a).status, 200);
    assert.deepStrictEqual([await state(one), await state(two)], ['pending', 'pending'], 'the second request is still in flight');
    second.open();
    assert.strictEqual((await b).status, 500);
    assert.deepStrictEqual([await state(one), await state(two)], ['resolved', 'resolved']);
    assert.deepStrictEqual(observed.map((e) => /** @type {Error} */ (e).message), ['the second request broke']);
  });

  it('a request still in identify holds the drain: the host work before the handler counts too', async () => {
    const lookup = gate();
    const dispatcher = serveHttp(shop, shopHandlers(), {
      ledger: createMemoryLedger(),
      identify: async () => {
        await lookup.opened; // the host's own session lookup
        return { host: null };
      },
    });
    const answered = dispatcher.dispatch({ method: 'GET', url: '/api/catalog', headers: {}, body: null });
    const drained = dispatcher.drain();
    assert.strictEqual(await state(drained), 'pending', 'identify has not answered yet');
    lookup.open();
    assert.strictEqual((await answered).status, 200);
    await drained;
  });

  it('a streamed body holds the drain until the client that left cancelled it and its lease was released', async () => {
    /** @type {string[]} */
    const log = [];
    const stopped = gate();
    let sent = 0;
    const endless = {
      [Symbol.asyncIterator]() {
        return {
          next: () => (sent++ === 0
            ? Promise.resolve({ done: false, value: new Uint8Array([1, 2, 3]) })
            : stopped.opened.then(() => ({ done: true, value: undefined }))),
          return: () => {
            log.push('cancelled');
            stopped.open();
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    const dispatcher = serveHttp(shop, {
      ...shopHandlers(),
      'image.bytes': () => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: /** @type {any} */ (endless) }),
    }, {
      ledger: createMemoryLedger(),
      acquire: (input, identity, enter) => enter({ host: null, release: () => { log.push('released'); } }),
    });
    const server = http.createServer(toNodeHandler(dispatcher));
    const origin = await listen(server);
    try {
      const request = http.get(origin + '/api/images/1');
      const [response] = /** @type {[http.IncomingMessage]} */ (await once(request, 'response'));
      await once(response, 'data');
      assert.strictEqual(await state(dispatcher.drain()), 'pending', 'the body is still streaming');
      const drained = dispatcher.drain();
      request.on('error', () => {});
      request.destroy();
      await drained;
      assert.deepStrictEqual(log, ['cancelled', 'released']);
    }
    finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a streamed answer to a client that left while its handler ran is cancelled unread, its lease released, and the drain settles', async () => {
    /** @type {string[]} */
    const log = [];
    const entered = gate();
    let pulled = 0;
    const waiting = {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            pulled++;
            return new Promise(() => {}); // a source with nothing to say yet
          },
          return: () => {
            log.push('cancelled');
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    const dispatcher = serveHttp(shop, {
      ...shopHandlers(),
      'image.bytes': async (input, ctx) => {
        const signal = /** @type {AbortSignal} */ (ctx.signal);
        const left = signal.aborted ? Promise.resolve() : once(signal, 'abort');
        entered.open();
        await left;
        return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: /** @type {any} */ (waiting) };
      },
    }, {
      ledger: createMemoryLedger(),
      acquire: (input, identity, enter) => enter({ host: null, release: () => { log.push('released'); } }),
    });
    const server = http.createServer(toNodeHandler(dispatcher));
    const origin = await listen(server);
    try {
      const request = http.get(origin + '/api/images/1');
      request.on('error', () => {});
      await entered.opened;
      request.destroy();
      await dispatcher.drain();
      assert.deepStrictEqual([log, pulled], [['cancelled', 'released'], 0]);
    }
    finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a refused answer whose body and exposure both release holds the drain until the slow release finished', async () => {
    const releasing = gate();
    /** @type {string[]} */
    const log = [];
    // a source whose cancel answers at once, so the discarded body's release
    // pass and the exposure's overlap
    const body = {
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.resolve({ done: false, value: new Uint8Array([1]) }),
          return: () => Promise.resolve({ done: true, value: undefined }),
        };
      },
    };
    const dispatcher = serveHttp(shop, {
      ...shopHandlers(),
      'image.bytes': () => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: /** @type {any} */ (body) }),
    }, {
      ledger: createMemoryLedger(),
      onError: () => {},
      acquire: async (input, identity, enter) => {
        await enter({ host: null, release: async () => { log.push('releasing'); await releasing.opened; log.push('released'); } });
        throw new Error('COMMIT failed');
      },
    });
    const response = dispatcher.dispatch({ method: 'GET', url: '/api/images/1', headers: {}, body: null });
    while (log.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const drained = dispatcher.drain();
    assert.strictEqual(await state(drained), 'pending', 'the release has not finished');
    releasing.open();
    assert.strictEqual((await response).status, 500);
    await drained;
    assert.deepStrictEqual(log, ['releasing', 'released']);
  });

  it('a live SSE stream holds the drain until close() ends it and its leases were released', async () => {
    /** @type {string[]} */
    const log = [];
    const dispatcher = serveHttp(live, { feed: () => ({ result: { rows: [] }, subscribe: () => () => {}, close: () => { log.push('closed'); } }) }, {
      acquire: (input, identity, enter) => enter({ host: null, release: () => { log.push('released'); } }),
    });
    const response = await dispatcher.dispatch({ method: 'GET', url: '/feed', headers: { accept: 'text/event-stream' }, body: null });
    assert.strictEqual(response.status, 200);
    /** @type {string[]} */
    const written = [];
    /** @type {NonNullable<typeof response.stream>} */ (response.stream)({ write: (text) => { written.push(text); return undefined; }, end: () => undefined, abort: () => undefined });
    const drained = dispatcher.drain();
    assert.strictEqual(await state(drained), 'pending', 'the stream is live');
    dispatcher.close();
    await drained;
    assert.deepStrictEqual(log, ['closed', 'released']);
    assert.ok(written.some((text) => text.includes('server-shutdown')), 'the stream ended with server-shutdown');
  });
});
