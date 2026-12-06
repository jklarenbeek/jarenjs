//@ts-check
/**
 * @file The two contract compilers: `@jarenjs/contract/core` compiles a
 * contract's schemas through `@jarenjs/validate/core` and refuses a `$query`
 * the document spells at compile time (`JC0007`, the validator's `JK0018` its
 * cause), where the reference that reaches it would otherwise compile it at
 * the first value; `@jarenjs/contract` compiles the same document with the
 * validator that carries the query vocabulary, and either compiles it given
 * that validator. Every other export of the core entry is the binding
 * `@jarenjs/contract` exports.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as full from '@jarenjs/contract';
import * as core from '@jarenjs/contract/core';
import { JarenValidator } from '@jarenjs/validate';
import { openHttpClient } from '@jarenjs/contract/client';
import { serveHttp } from '@jarenjs/contract/http';
import { toFetchHandler } from '@jarenjs/contract/fetch';

/** A contract whose input reaches a `$query` through a reference, beside a member and an example named `$query`. */
const PRICED = {
  $contract: '0.1',
  $defs: { Price: { type: 'number', $query: { $ge: ['$', 0] } } },
  operations: { 'price.set': { kind: 'command', output: true, input: { type: 'object',
    properties: { $query: { type: 'string' }, price: { $ref: '#/$defs/Price' } }, examples: [{ $query: 'a', price: 1 }] } } },
};
/** The same contract without the keyword: a member and an example named `$query` stay. */
const PLAIN = { ...PRICED, $defs: { Price: { type: 'number', minimum: 0 } } };

describe('the core contract compiler and the one with the query vocabulary', () => {
  it('both compile a contract that spells no $query, and apply its schemas alike', () => {
    for (const compile of [core.compileContract, full.compileContract]) {
      const { input } = /** @type {any} */ (compile(PLAIN).operations['price.set']);
      assert.equal(input.validate({ price: 1 }).valid, true);
      assert.equal(input.validate({ price: -1 }).valid, false);
    }
  });

  it('the core compiler refuses a $query where the document spells it, at compile time', () => {
    assert.throws(() => core.compileContract(PRICED), (/** @type {any} */ error) => error instanceof core.ContractCompileError
      && error.code === 'JC0007' && error.docPath === '/$defs/Price/$query' && error.cause?.code === 'JK0018');
  });

  it('the core compiler refuses a $query in a branch of an applicator, and in a schema handed it by options.schemas', () => {
    const branched = { $contract: '0.1', operations: { 'a.b': { kind: 'command', output: true,
      input: { type: 'object', allOf: [{ required: ['start'] }, { $query: { $gt: ['$.end', '$.start'] } }] } } } };
    assert.throws(() => core.compileContract(branched), (/** @type {any} */ error) => error.code === 'JC0007'
      && error.docPath === '/operations/a.b/input/allOf/1/$query' && error.cause?.code === 'JK0018');
    assert.ok(full.compileContract(branched));
    const schemas = [{ $id: 'https://example.test/price', type: 'number', $query: { $ge: ['$', 0] } }];
    const referring = { $contract: '0.1', operations: { 'a.b': { kind: 'command', output: true,
      input: { type: 'object', properties: { price: { $ref: 'https://example.test/price' } } } } } };
    assert.throws(() => core.compileContract(referring, { schemas }),
      { code: 'JC0007', message: /'https:\/\/example\.test\/price' of options\.schemas\[0\] failed to compile at #\/\$query/ });
    assert.equal(/** @type {any} */ (full.compileContract(referring, { schemas }).operations['a.b']).input.validate({ price: -1 }).valid, false);
  });

  it('the full compiler compiles it, and so does the core one given the validator that carries the vocabulary', () => {
    const fromFull = /** @type {any} */ (full.compileContract(PRICED).operations['price.set']).input;
    assert.equal(fromFull.validate({ price: -1 }).valid, false);
    assert.equal(fromFull.validate({ price: 2 }).valid, true);
    const validator = new JarenValidator({ collectErrors: true, skipErrors: false });
    const fromCore = /** @type {any} */ (core.compileContract(PRICED, { validator }).operations['price.set']).input;
    assert.equal(fromCore.validate({ price: -1 }).valid, false);
  });

  it("the client's url() checks path and query members on the class of validator that compiled the contract", () => {
    const paged = (/** @type {object} */ page) => ({ $contract: '0.1', operations: { 'item.list': { kind: 'read', output: true,
      input: { type: 'object', properties: { shelf: { type: 'string' }, page } }, http: { method: 'GET', path: '/shelves/{shelf}' } } } });
    const fromFull = openHttpClient(full.compileContract(paged({ type: 'integer', $query: { $ge: ['$', 1] } })), { baseUrl: 'http://x' });
    assert.equal(fromFull.url('item.list', { shelf: 'a', page: 2 }), 'http://x/shelves/a?page=2');
    assert.throws(() => fromFull.url('item.list', { shelf: 'a', page: 0 }), { code: 'JC1008' });
    const fromCore = openHttpClient(core.compileContract(paged({ type: 'integer', minimum: 1 })), { baseUrl: 'http://x' });
    assert.equal(fromCore.url('item.list', { shelf: 'a', page: 2 }), 'http://x/shelves/a?page=2');
    assert.throws(() => fromCore.url('item.list', { shelf: 'a', page: 0 }), { code: 'JC1008' });
    // a contract compiled with a validator that is no JarenValidator checks its URL on the core validator
    const inner = new JarenValidator({ collectErrors: true, skipErrors: false });
    const ducked = { compile: (/** @type {any} */ s) => inner.compile(s), addSchema: (/** @type {any} */ s, /** @type {any} */ u) => inner.addSchema(s, u),
      getSchema: (/** @type {any} */ u) => inner.getSchema(u) };
    const fromDuck = openHttpClient(full.compileContract(paged({ type: 'integer', minimum: 1 }), { validator: /** @type {any} */ (ducked) }), { baseUrl: 'http://x' });
    assert.equal(fromDuck.url('item.list', { shelf: 'a', page: 2 }), 'http://x/shelves/a?page=2');
    assert.throws(() => fromDuck.url('item.list', { shelf: 'a', page: 0 }), { code: 'JC1008' });
  });

  it('the core compiler leaves an operation\'s HTTP coercion to the server that serves it, which coerces as the full one does', async () => {
    const shelf = { $contract: '0.1', operations: { 'item.list': { kind: 'read', output: { type: 'array' },
      input: { type: 'object', properties: { shelf: { type: 'integer' }, page: { type: 'integer' }, open: { type: 'boolean' } } },
      http: { method: 'GET', path: '/shelves/{shelf}' } } } };
    const fromCore = /** @type {any} */ (core.compileContract(shelf));
    const transport = fromCore.operations['item.list'].input.transport;
    // no normalizer is compiled, so a bundle that never serves HTTP holds none: a direct call is refused by name,
    // and `normalize` stays a function, as its type says, for the code that calls the full compiler's
    assert.throws(() => transport.normalize({ shelf: '1' }), (/** @type {any} */ error) => error instanceof TypeError
      && /operation 'item\.list' was compiled by @jarenjs\/contract\/core/.test(error.message));
    assert.deepEqual(Object.keys(transport.coercion).sort(), ['Validator', 'schema']);
    const fromFull = /** @type {any} */ (full.compileContract(shelf)).operations['item.list'].input.transport;
    assert.deepEqual([typeof fromFull.normalize, fromFull.coercion], ['function', null], 'the full compiler built it at compile');
    for (const contract of [fromCore, full.compileContract(shelf)]) {
      /** @type {any} */
      let seen;
      const handler = toFetchHandler(serveHttp(contract, { 'item.list': (/** @type {any} */ input) => { seen = input; return []; } }));
      const response = await handler(new Request('http://x/shelves/7?page=2&open=true'));
      assert.equal(response.status, 200);
      assert.deepEqual(seen, { shelf: 7, page: 2, open: true }, 'the path and query strings arrive typed');
    }
  });

  it('the core entry exports the compiler and the bindings the full entry exports, lint aside', () => {
    assert.notEqual(core.compileContract, full.compileContract);
    const shared = Object.keys(core).filter((name) => name !== 'compileContract');
    for (const name of shared) assert.equal(/** @type {any} */ (full)[name], /** @type {any} */ (core)[name], name);
    assert.deepEqual(Object.keys(full).filter((name) => !shared.includes(name)).sort(), ['LINT_RULES', 'compileContract', 'lintContract']);
  });
});
