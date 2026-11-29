//@ts-check
/**
 * @file A `writeOnly` field is written, never shown: its view node holds
 * no value at any depth, so neither a host renderer nor the standard form
 * rules can put a credential back on screen, while validation and the
 * session's dirty state still read the data.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { buildFormModel, buildFormViewModel, compileFormRules } from '@jarenjs/forms';
import { createFormView } from '@jarenjs/app';
import { compileJsltStylesheet } from '@jarenjs/json/jslt';

const schema = {
  type: 'object',
  properties: {
    apiKey: { type: ['string', 'null'], writeOnly: true, minLength: 8 },
    tier: { enum: ['free', 'paid', null], writeOnly: true },
    blob: { writeOnly: true },
    vault: { type: 'object', writeOnly: true, properties: { pin: { type: 'string' } } },
    name: { type: 'string' },
  },
};
const data = { apiKey: 'sk-secret', tier: 'paid', blob: { token: 'sk-secret' }, vault: { pin: 'sk-secret' }, name: 'shown' };
const model = buildFormModel(schema);
const node = (/** @type {any} */ tree, /** @type {string} */ key) => tree.children.find((/** @type {any} */ child) => child.key === key);

describe('writeOnly fields', () => {
  it('carry the annotation on the model field and the view node', () => {
    assert.strictEqual(model.children?.find((field) => field.key === 'apiKey')?.writeOnly, true);
    assert.strictEqual(model.children?.find((field) => field.key === 'name')?.writeOnly, false);
  });

  it('hold no value, no json text and no selected option, at the node and below it', () => {
    const tree = buildFormViewModel(model, data);
    assert.strictEqual(node(tree, 'apiKey').value, null);
    assert.strictEqual(node(tree, 'apiKey').writeOnly, true);
    assert.ok(node(tree, 'tier').options.every((/** @type {any} */ option) => option.selected === false));
    assert.strictEqual(node(tree, 'blob').json, '');
    assert.strictEqual(node(tree, 'vault').children[0].writeOnly, true);
    assert.strictEqual(node(tree, 'vault').children[0].value, null);
    assert.strictEqual(node(tree, 'name').value, 'shown');
    assert.strictEqual(node(tree, 'name').writeOnly, false);
    assert.ok(!JSON.stringify(tree).includes('sk-secret'), 'the secret appears nowhere in the tree');
  });

  it('are left out of every enclosing value, a hidden one and an element included, without touching the data', () => {
    const nested = buildFormModel({
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string', writeOnly: true } },
        pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'string', writeOnly: true }] },
        gated: { type: 'string', writeOnly: true, 'x-form': { visible: false } },
      },
    });
    const held = { keys: ['sk-secret', 'sk-secret'], pair: ['open', 'sk-secret'], gated: 'sk-secret' };
    const before = JSON.stringify(held);
    const tree = /** @type {any} */ (buildFormViewModel(nested, held, { rules: compileFormRules(nested) }));
    assert.ok(!tree.children.some((/** @type {any} */ child) => child.key === 'gated'), 'the rule hides the member');
    assert.ok(!JSON.stringify(tree).includes('sk-secret'));
    assert.deepStrictEqual(tree.value, { keys: [null, null], pair: ['open', null] });
    assert.strictEqual(tree.children.find((/** @type {any} */ child) => child.key === 'keys').items.length, 2, 'the element count still shows');
    assert.strictEqual(JSON.stringify(held), before, 'the data is not touched');
  });

  it('still validate and diff the data they hold', () => {
    const tree = buildFormViewModel(model, { ...data, apiKey: 'short' }, { validateFields: true, session: { initial: data } });
    assert.strictEqual(node(tree, 'apiKey').errors.length, 1);
    assert.strictEqual(node(tree, 'apiKey').dirty, true);
    assert.deepStrictEqual(tree?.session?.dirtyPaths, ['/apiKey']);
  });

  it('render no secret through the standard form rules', () => {
    const render = compileJsltStylesheet([...createFormView(), { match: '$', body: { $apply: '$.form' } }]);
    const out = JSON.stringify(render({ form: buildFormViewModel(model, data) }));
    assert.ok(!out.includes('sk-secret'));
    assert.ok(out.includes('shown'));
  });
});
