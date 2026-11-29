//@ts-check
/**
 * @file The platform's crypto outside a secure context: a browser page
 * served over plain http at a network address has
 * `crypto.getRandomValues` but neither `crypto.randomUUID` nor
 * `crypto.subtle`. `platformUuid` (the runtime record's default `uuid`)
 * then builds an RFC 9562 version-4 id from 16 random bytes, and
 * `sha256Hex` hashes with a built-in FIPS 180-4 SHA-256 to exactly the
 * answer `crypto.subtle` gives. `globalThis.crypto` is replaced for the
 * length of each case and restored after it; the reference digests are
 * `node:crypto`'s independent implementation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash, webcrypto } from 'node:crypto';
import { createRuntime, platformUuid } from '../../packages/core/src/runtime.js';
import { sha256Hex } from '../../packages/core/src/string.js';

/** @param {string | Uint8Array} input */
const reference = (input) => createHash('sha256').update(input).digest('hex');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const PLATFORM = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis, 'crypto'));

/**
 * Run `body` with `globalThis.crypto` replaced by `value`.
 * @template T
 * @param {unknown} value
 * @param {() => T | Promise<T>} body
 * @returns {Promise<T>}
 */
async function withCrypto(value, body) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, enumerable: true, writable: true, value });
  try {
    return await body();
  }
  finally {
    Object.defineProperty(globalThis, 'crypto', PLATFORM);
  }
}

/** A non-secure context's crypto: random bytes only. */
const randomBytesOnly = () => ({ getRandomValues: (/** @type {Uint8Array} */ view) => webcrypto.getRandomValues(view) });

/** @param {number} length */
const randomBytes = (length) => {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; at += 65536)
    webcrypto.getRandomValues(out.subarray(at, Math.min(length, at + 65536)));
  return out;
};

describe('platformUuid', () => {
  it('answers crypto.randomUUID() where it is a function, called on the crypto object', async () => {
    const calls = [];
    const crypto = { randomUUID() { calls.push(this); return 'from-the-platform'; }, getRandomValues() { throw new Error('not read'); } };
    assert.strictEqual(await withCrypto(crypto, () => platformUuid()), 'from-the-platform');
    assert.deepStrictEqual(calls, [crypto]);
  });

  it('is the runtime record\'s default uuid', () => {
    assert.strictEqual(createRuntime().uuid, platformUuid);
    assert.match(platformUuid(), UUID_V4);
  });

  it('without randomUUID, sets the version nibble to 4 and the variant bits to 10 over 16 random bytes', async () => {
    /** @param {number} byte */
    const filled = (byte) => ({ getRandomValues: (/** @type {Uint8Array} */ view) => {
      assert.strictEqual(view.length, 16);
      return view.fill(byte);
    } });
    assert.strictEqual(await withCrypto(filled(0xff), () => platformUuid()), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
    assert.strictEqual(await withCrypto(filled(0x00), () => platformUuid()), '00000000-0000-4000-8000-000000000000');
    const counting = { getRandomValues: (/** @type {Uint8Array} */ view) => { view.forEach((_, i) => { view[i] = i * 17; }); return view; } };
    assert.strictEqual(await withCrypto(counting, () => platformUuid()), '00112233-4455-4677-8899-aabbccddeeff');
  });

  it('without randomUUID, 10 000 ids are all version-4 shaped and distinct, from the record too', async () => {
    const ids = await withCrypto(randomBytesOnly(), () => {
      const runtime = createRuntime();
      return Array.from({ length: 10_000 }, (_, i) => (i % 2 === 0 ? platformUuid() : runtime.uuid()));
    });
    for (const id of ids)
      assert.match(id, UUID_V4);
    assert.strictEqual(new Set(ids).size, 10_000);
  });

  it('with neither function, throws a TypeError naming both', async () => {
    const named = { name: 'TypeError', message: 'platformUuid: the platform has neither globalThis.crypto.randomUUID() nor globalThis.crypto.getRandomValues()' };
    for (const crypto of [{}, undefined, null, { randomUUID: 'no', getRandomValues: 'no' }])
      await withCrypto(crypto, () => assert.throws(() => platformUuid(), named));
    await withCrypto({}, () => assert.throws(() => createRuntime().uuid(), named));
  });
});

describe('sha256Hex without crypto.subtle', () => {
  const vectors = /** @type {[string, string][]} */ ([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
      'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1'],
    ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
  ]);

  it('answers the FIPS 180-4 vectors: empty, one block, two blocks, the 896-bit message, a million a', async () => {
    const answers = await withCrypto(randomBytesOnly(), () => Promise.all(vectors.map(([text]) => sha256Hex(text))));
    assert.deepStrictEqual(answers, vectors.map(([, hex]) => hex));
    assert.deepStrictEqual(vectors.map(([text]) => reference(text)), vectors.map(([, hex]) => hex));
  });

  it('answers what crypto.subtle answers for every length 0..300 and a few large buffers', async () => {
    const inputs = [];
    for (let length = 0; length <= 300; length++)
      inputs.push(randomBytes(length));
    for (const length of [4096, 65_535, 65_536, 99_991, 100_000])
      inputs.push(randomBytes(length));
    const platform = await Promise.all(inputs.map((bytes) => sha256Hex(bytes)));
    const builtIn = await withCrypto(randomBytesOnly(), () => Promise.all(inputs.map((bytes) => sha256Hex(bytes))));
    assert.deepStrictEqual(builtIn, platform);
    assert.deepStrictEqual(builtIn, inputs.map(reference));
  });

  it('hashes the same bytes either way: a string\'s UTF-8, a view\'s window, an ArrayBuffer whole', async () => {
    const backing = Uint8Array.from([0xde, 0xad, 0x61, 0x62, 0x63, 0xbe, 0xef]);
    const window = new DataView(backing.buffer, 2, 3);
    const inputs = ['héllo, 世界 🌍', '\uD800', window, backing.subarray(2, 5), backing.buffer, new Uint16Array([0x6261, 0x63])];
    const platform = await Promise.all(inputs.map((input) => sha256Hex(input)));
    const builtIn = await withCrypto(randomBytesOnly(), () => Promise.all(inputs.map((input) => sha256Hex(input))));
    assert.deepStrictEqual(builtIn, platform);
    assert.strictEqual(builtIn[2], reference('abc'));
    assert.strictEqual(builtIn[3], reference('abc'));
  });

  it('reads crypto.subtle on every call and prefers it where it exists', async () => {
    const digests = [];
    const subtle = { digest: async (/** @type {string} */ name, /** @type {Uint8Array} */ bytes) => {
      digests.push([name, [...new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer, bytes instanceof ArrayBuffer ? 0 : bytes.byteOffset, bytes.byteLength)]]);
      return new Uint8Array(32).fill(0xab).buffer;
    } };
    assert.strictEqual(await withCrypto({ subtle }, () => sha256Hex('abc')), 'ab'.repeat(32));
    assert.deepStrictEqual(digests, [['SHA-256', [0x61, 0x62, 0x63]]]);
    for (const crypto of [undefined, null, {}, { subtle: null }, { subtle: {} }])
      assert.strictEqual(await withCrypto(crypto, () => sha256Hex('abc')), reference('abc'));
  });

  it('still refuses anything else as a rejection, never hashing its text', async () => {
    await withCrypto(randomBytesOnly(), () => assert.rejects(sha256Hex(/** @type {any} */ (42)),
      { name: 'TypeError', message: 'sha256Hex: expected a string, an ArrayBuffer or an ArrayBufferView, got a number' }));
  });
});
