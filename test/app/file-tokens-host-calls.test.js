//@ts-check
/**
 * @file A file-token registry's host calls. A clock or identifier call
 * that throws is `JA2018` naming the call and what it threw — never a
 * verdict on options that are well formed — and the thrown value is not
 * retained. The default identifier works outside a secure context (a
 * page served over plain http at a network address has
 * `crypto.getRandomValues` but no `crypto.randomUUID`).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createFileTokenRegistry } from '@jarenjs/app/file-tokens';

const file = (name = 'a.txt', text = 'abc') => new File([text], name, { type: 'text/plain', lastModified: 1 });
const PLATFORM = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis, 'crypto'));

/**
 * @param {() => unknown} body
 * @param {string} message
 */
function refusedNaming(body, message) {
  let caught;
  try { body(); }
  catch (error) { caught = error; }
  assert.ok(caught, 'the call refused');
  assert.equal(caught.name, 'AppRuntimeError');
  assert.equal(caught.code, 'JA2018');
  assert.equal(caught.message, message);
  assert.equal(Object.hasOwn(caught, 'cause'), false);
}

describe('file-token registry host calls', () => {
  it('names a throwing runtime.uuid, runtime.now, options.now or options.mintToken with what it threw', () => {
    refusedNaming(() => createFileTokenRegistry({ runtime: { uuid: () => { throw new TypeError('no generator'); } } }),
      'JA2018: runtime.uuid() threw: no generator');
    const failing = (/** @type {unknown} */ value) => () => { throw value; };
    const clocks = [
      [{ runtime: { now: failing(new Error('clock gone')) } }, 'JA2018: runtime.now() threw: clock gone'],
      [{ now: failing('stopped') }, 'JA2018: options.now() threw: stopped'],
      [{ mintToken: failing(null) }, 'JA2018: options.mintToken() threw: null'],
      [{ mintToken: failing(Object.create(null)) }, 'JA2018: options.mintToken() threw: object'],
    ];
    for (const [options, message] of clocks) {
      const registry = createFileTokenRegistry(/** @type {any} */ (options));
      refusedNaming(() => registry.register([file()]), /** @type {string} */ (message));
      // a failing clock fails every sweep, stats() included; a failing minter rolls back
      if ('mintToken' in options) assert.equal(registry.stats().files, 0);
      registry.dispose();
    }
  });

  it('names runtime.uuid when it mints each token too, and keeps the catalog reason for malformed options', () => {
    let calls = 0;
    const registry = createFileTokenRegistry({ runtime: { uuid: () => { if (++calls > 1) throw new Error('spent'); return 'ns'; } } });
    refusedNaming(() => registry.register([file()]), 'JA2018: runtime.uuid() threw: spent');
    registry.dispose();
    refusedNaming(() => createFileTokenRegistry({ maxFiles: 0 }),
      'JA2018: file-token registry options, clock or native File selection are malformed');
    refusedNaming(() => createFileTokenRegistry(/** @type {any} */ ({ runtime: { uuid: 'bad' } })),
      'JA2018: file-token registry options, clock or native File selection are malformed');
  });

  it('builds and mints with the default identifier where crypto has only getRandomValues', () => {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, enumerable: true, writable: true,
      value: { getRandomValues: (/** @type {Uint8Array} */ view) => webcrypto.getRandomValues(view) } });
    try {
      const registry = createFileTokenRegistry();
      const tokens = registry.register([file('a.txt'), file('b.txt')]);
      const shape = /^file:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:(\d+):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      assert.deepEqual(tokens.map((token) => shape.exec(token)?.[1]), ['1', '2']);
      assert.equal(registry.take(tokens[1])?.name, 'b.txt');
      registry.dispose();
    }
    finally {
      Object.defineProperty(globalThis, 'crypto', PLATFORM);
    }
  });
});
