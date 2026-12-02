//@ts-check
/**
 * @file The two normalizer entries: `@jarenjs/validate/normalize` checks a
 * default on the validator that compiles `$query`, so a default its
 * `$query` refuses is not filled, and `@jarenjs/validate/normalize/core`
 * checks it on the core validator, which cannot judge a `$query` and fills
 * it. Every other export of the two entries is the same binding, and either
 * compiler checks on the validator class it is handed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as full from '@jarenjs/validate/normalize';
import * as core from '@jarenjs/validate/normalize/core';
import { JarenValidator } from '@jarenjs/validate';
import { JarenValidator as CoreValidator } from '@jarenjs/validate/core';

/** A member whose default its own `$query` refuses. */
const NEGATIVE = { type: 'object', properties: { n: { type: 'number', default: -1, $query: { $ge: ['$', 0] } } } };

describe('the normalizer entries', () => {
  it('checks a default on the validator with $query from the full entry, on the core validator from the core one', () => {
    assert.deepEqual(full.compileNormalizer(NEGATIVE, { useDefaults: true })({}), {});
    assert.deepEqual(core.compileNormalizer(NEGATIVE, { useDefaults: true })({}), { n: -1 });
  });

  it('checks on the validator class it is handed', () => {
    assert.deepEqual(core.compileNormalizer(NEGATIVE, { useDefaults: true }, JarenValidator)({}), {});
    assert.deepEqual(full.compileNormalizer(NEGATIVE, { useDefaults: true }, CoreValidator)({}), { n: -1 });
  });

  it('shares every other export', () => {
    const own = ['compileNormalizer', 'unfilledDefaults'];
    assert.deepEqual(Object.keys(full).sort(), Object.keys(core).sort());
    for (const name of Object.keys(core).filter((key) => !own.includes(key)))
      assert.equal(/** @type {any} */ (full)[name], /** @type {any} */ (core)[name], name);
    for (const name of own) assert.notEqual(/** @type {any} */ (full)[name], /** @type {any} */ (core)[name], name);
  });
});
