//@ts-check
/**
 * @file The contract's platform reads outside a secure context: a page
 * served over plain http at a network address has
 * `crypto.getRandomValues` but neither `crypto.randomUUID` nor
 * `crypto.subtle`. The last-resort server trace is then still a
 * version-4 UUID, and a contract's revision is the same 64 hex
 * characters it is on a platform with `crypto.subtle`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { webcrypto } from 'node:crypto';

import { compileContract } from '@jarenjs/contract';
import { safeTrace } from '../../packages/contract/src/pipeline.js';
import { load } from './helpers.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLATFORM = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis, 'crypto'));

/**
 * Run `body` where crypto has random bytes only.
 * @template T
 * @param {() => T | Promise<T>} body
 * @returns {Promise<T>}
 */
async function randomBytesOnly(body) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, enumerable: true, writable: true,
    value: { getRandomValues: (/** @type {Uint8Array} */ view) => webcrypto.getRandomValues(view) } });
  try {
    return await body();
  }
  finally {
    Object.defineProperty(globalThis, 'crypto', PLATFORM);
  }
}

describe('contract platform reads without randomUUID or subtle', () => {
  it('safeTrace falls back to a version-4 UUID from random bytes', async () => {
    const traces = await randomBytesOnly(() => [
      safeTrace(() => { throw new Error('x'); }),
      safeTrace(() => /** @type {any} */ (7)),
      safeTrace(() => ''),
      safeTrace(() => 'mine'),
    ]);
    for (const trace of traces.slice(0, 3))
      assert.match(trace, UUID_V4);
    assert.strictEqual(new Set(traces).size, 4);
    assert.strictEqual(traces[3], 'mine');
  });

  it('computes the same public and host revisions as crypto.subtle does', async () => {
    const doc = load('./fixtures/shop.contract.json');
    const platform = compileContract(doc);
    const expected = [await platform.revision(), await platform.revision({ audience: 'all' })];
    const builtIn = await randomBytesOnly(async () => {
      const contract = compileContract(doc);
      return [await contract.revision(), await contract.revision({ audience: 'all' })];
    });
    assert.deepStrictEqual(builtIn, expected);
    assert.match(builtIn[0], /^[0-9a-f]{64}$/);
  });
});
