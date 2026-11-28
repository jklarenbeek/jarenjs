//@ts-check
/**
 * @file Every formula message a diagnostic or an error carries renders in
 * English through `renderQueryMessage` with no catalog: its params carry
 * its English as `reason`. The diagnostic of a cell whose computed input
 * produced no value carried only `formulaId`, so it rendered as its bare
 * message id. A reference a host builds itself carries no `reason`: the two
 * formula messages with no words of their own (`query/formula/detail`,
 * `query/formula/query`) rendered as their ids too, and render in English
 * now, from the query engine's compiled English default.
 */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { queryCatalogEn, queryMessagesEn, renderQueryMessage } from '@jarenjs/json';
import { compileFormulaBatch } from '@jarenjs/json/formula/batch';
import { compileFormula, formulaMessagesEn } from '@jarenjs/json/formula';
import { defineFormula } from '@jarenjs/linq/formula';

/** @param {string} id @param {any} expression */
const target = (id, expression) => ({ id, formula: defineFormula(id, expression) });

it('a computed-missing diagnostic renders its English with no catalog', () => {
  const batch = compileFormulaBatch([target('a', '$.missing'), target('b', { $add: ['$computed.a', 1] })]);
  const missing = batch.evaluate([{ id: 1 }]).errors.find((e) => e.targetId === 'b');
  assert.equal(missing.messageId, 'query/formula/computed-missing');
  assert.equal(missing.message, 'b: computed dependency has no value');
  assert.deepEqual(missing.params, { formulaId: 'b', reason: 'b: computed dependency has no value' });
  assert.equal(renderQueryMessage(missing), missing.message);
  assert.equal(renderQueryMessage(missing, formulaMessagesEn), missing.message);
});

it('the computed-missing message is kept only while its params, English included, fit maxMessageChars', () => {
  const targets = [target('a', '$.missing'), target('b', { $add: ['$computed.a', 1] })];
  const fits = JSON.stringify({ formulaId: 'b', reason: 'b: computed dependency has no value' }).length;
  const at = (/** @type {number} */ maxMessageChars) => compileFormulaBatch(targets, { maxMessageChars })
    .evaluate([{ id: 1 }]).errors.find((e) => e.targetId === 'b');
  assert.equal(at(fits).messageId, 'query/formula/computed-missing');
  const over = at(fits - 1);
  assert.equal(over.messageId, undefined);
  assert.equal(over.params, undefined);
  assert.equal(over.message, 'b: computed dependency has no value'.slice(0, fits - 1));
});

it('a raised formula diagnostic and a formula error render their English with no catalog, as before', () => {
  const batch = compileFormulaBatch([target('c', { $substring: ['$.price', 1] })]);
  const raised = batch.evaluate([{ id: 1, price: 5 }]).errors[0];
  assert.equal(typeof raised.messageId, 'string');
  assert.equal(renderQueryMessage(raised), 'c: expected a string, got a number');
  assert.throws(() => compileFormulaBatch([target('d', '$.x'), target('d', '$.y')]), (error) => {
    assert.equal(renderQueryMessage(/** @type {any} */ (error)), /** @type {any} */ (error).reason);
    assert.match(/** @type {any} */ (error).messageId, /^query\/formula\//);
    return true;
  });
});

/** A reference a host builds, rendered with no catalog. @param {Record<string, any>} params */
const detail = (params, catalog = undefined) => renderQueryMessage({ messageId: 'query/formula/detail', params }, catalog);
/** @param {string} messageId @param {Record<string, any>} [params] */
const ref = (messageId, params = {}) => ({ messageId, params });

it('a bare query/formula/detail reference renders its English with no catalog, whatever its detail', () => {
  assert.equal(detail({ formulaId: 'price', detail: 'out of stock' }), 'price: out of stock');
  assert.equal(detail({ formulaId: 'price', detail: '' }), 'price: ');
  // a detail is a value, never a template
  assert.equal(detail({ formulaId: 'price', detail: 'a {x} and {{y}' }), 'price: a {x} and {{y}');
  // a detail that is itself a reference renders through the same catalog
  assert.equal(detail({ formulaId: 'price', detail: ref('query/item/string') }), 'price: a string');
  assert.equal(detail({ formulaId: 'price', detail: ref('query/item/sequence', { count: 3 }) }), 'price: a sequence of 3 items');
  assert.equal(detail({ formulaId: 'price', detail: ref('host/unknown') }), 'price: host/unknown');
  assert.equal(detail({ formulaId: 'price', detail: 42 }), 'price: 42');
  assert.equal(detail({ formulaId: 'price', detail: null }), 'price: null');
  assert.equal(detail({ formulaId: 'price', detail: true }), 'price: true');
  // a missing param stays its placeholder, as in every other message
  assert.equal(detail({ formulaId: 'price' }), 'price: {detail}');
  assert.equal(detail({ detail: 'out of stock' }), '{formulaId}: out of stock');
  // a catalog that spells it wins, and one that lacks it renders the English
  assert.equal(detail({ formulaId: 'price', detail: 'out of stock' }, { 'query/formula/detail': '{formulaId} — {detail}' }), 'price — out of stock');
  assert.equal(detail({ formulaId: 'price', detail: 'out of stock' }, {}), 'price: out of stock');
  assert.equal(detail({ formulaId: 'price', detail: 'out of stock' }, formulaMessagesEn), 'price: out of stock');
});

it('a bare query/formula/query reference renders the formula id before the query message, in English with no catalog', () => {
  const message = ref('query/expected-string', { got: ref('query/item/number') });
  assert.equal(renderQueryMessage({ messageId: 'query/formula/query', params: { formulaId: 'price', message } }),
    'price: expected a string, got a number');
  assert.equal(renderQueryMessage({ messageId: 'query/formula/query', params: { formulaId: 'price', message } },
    { 'query/formula/query': '{formulaId} SAYS {message}', 'query/expected-string': 'NO STRING, {got}' }), 'price SAYS NO STRING, a number');
});

it('the formula errors that carry these messages render as they did', () => {
  /** @param {() => unknown} fn @returns {any} */
  const thrown = (fn) => { try { fn(); } catch (error) { return error; } assert.fail('expected a throw'); };
  const nonJson = thrown(() => compileFormula({ $formula: '1', id: 'h', revision: 'r1', expression: '$.x' }).evaluate({ x: NaN }));
  assert.equal(nonJson.messageId, 'query/formula/detail');
  assert.equal(nonJson.reason, 'h: NaN is not a JSON number at /x');
  assert.equal(renderQueryMessage(nonJson), nonJson.reason);
  const inner = thrown(() => compileFormula({ $formula: '1', id: 'g', revision: 'r1', expression: { $substring: ['$.s', 1] } }).evaluate({ s: 5 }));
  assert.equal(inner.messageId, 'query/formula/query');
  assert.equal(renderQueryMessage(inner), 'g: expected a string, got a number');
});

it('the compiled English default holds exactly the two wordless formula messages, rendered as the formula catalog does', () => {
  const extra = Object.keys(queryCatalogEn).filter((id) => !Object.hasOwn(queryMessagesEn, id));
  assert.deepEqual(extra, ['query/formula/query', 'query/formula/detail']);
  const params = { formulaId: 'f', message: 'm', detail: 'd' };
  for (const id of extra) assert.equal(queryCatalogEn[id](params), renderQueryMessage({ messageId: id, params }, formulaMessagesEn), id);
  // the plain catalog, the key space a locale pack mirrors, keeps none of the formula's
  assert.deepEqual(Object.keys(queryMessagesEn).filter((id) => Object.hasOwn(formulaMessagesEn, id)), []);
  // any other formula reference without its English still needs the formula catalog
  assert.equal(renderQueryMessage({ messageId: 'query/formula/profile-json', params: { formulaId: 'f' } }), 'query/formula/profile-json');
  assert.equal(renderQueryMessage({ messageId: 'query/formula/profile-json', params: { formulaId: 'f' } }, formulaMessagesEn), 'f: profile must be JSON');
});
