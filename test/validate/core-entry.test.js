//@ts-check
/**
 * @file The two validators: `@jarenjs/validate/core` compiles every keyword
 * but `$query` and refuses a `$query` where it is spelled (`JK0018`), and the
 * `JarenValidator` of `@jarenjs/validate` is the core validator with the
 * query vocabulary: a subclass, so a core-typed check accepts it, that
 * compiles `$query` as before. Every other export of the two entries is the
 * same binding.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as full from '@jarenjs/validate';
import * as core from '@jarenjs/validate/core';

const RANGE = { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' } }, $query: { $gt: ['$.end', '$.start'] } };

describe('the core validator and the validator with the query vocabulary', () => {
  it('the core validator compiles a schema without $query as the full one does', () => {
    const schema = { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } };
    for (const Validator of [core.JarenValidator, full.JarenValidator]) {
      const validate = new Validator().compile(schema);
      assert.equal(validate({ id: 'a' }), true);
      assert.equal(validate({ id: '' }), false);
    }
  });

  it('the core validator refuses a $query where it is spelled, JK0018, and the full one compiles it', () => {
    assert.throws(() => new core.JarenValidator().compile({ properties: { span: RANGE } }),
      (/** @type {any} */ error) => error instanceof core.SchemaCompileError && error.code === 'JK0018'
        && error.docPath === '#/properties/span/%24query' && /@jarenjs\/validate\/core/.test(error.message));
    const validate = new full.JarenValidator().compile(RANGE);
    assert.equal(validate({ start: 1, end: 2 }), true);
    assert.equal(validate({ start: 2, end: 1 }), false);
  });

  it('the full validator is a core validator, and both entries share every other export', () => {
    assert.ok(new full.JarenValidator() instanceof core.JarenValidator);
    assert.equal(new full.JarenValidator().hasQueryVocabulary, true);
    assert.equal(new core.JarenValidator().hasQueryVocabulary, false);
    assert.notEqual(full.JarenValidator, core.JarenValidator);
    const shared = Object.keys(core).filter((name) => name !== 'JarenValidator');
    assert.deepEqual(Object.keys(full).filter((name) => name !== 'JarenValidator').sort(), [...shared].sort());
    for (const name of shared) assert.equal(/** @type {any} */ (full)[name], /** @type {any} */ (core)[name], name);
  });

  it('a validator built from the core one by collectErrors still refuses $query, and reports the code', () => {
    const validator = new core.JarenValidator({ collectErrors: true });
    assert.throws(() => validator.compile(RANGE), { code: 'JK0018' });
  });
});
