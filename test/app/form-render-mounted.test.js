//@ts-check
/**
 * @file Forms mounted in a DOM (jsdom): a write-only control keeps what
 * the operator types through every render, in the standard form rules
 * and in the function renderer; and a function-rendered form spliced
 * from the view model dispatches host bindings, round-trips a select,
 * mounts a write-only input blank after a save and keeps the DOM of an
 * untouched field.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { JSDOM } from 'jsdom';

import { createApp, createFormView, createFormActions, createFormRenderer, formEventFields } from '@jarenjs/app';
import { buildFormModel, buildFormViewModel } from '@jarenjs/forms';

/**
 * An app over jsdom, rendering synchronously.
 * @param {any} doc @param {(state: any) => any} viewModel
 */
function mount(doc, viewModel) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const root = /** @type {any} */ (dom.window.document.getElementById('root'));
  const app = createApp({ $app: '0.1', ...doc }, {
    node: root,
    schedule: (/** @type {() => void} */ flush) => flush(),
    eventFields: { ...formEventFields() },
    viewModel,
  });
  /** @param {any} control @param {string} event */
  const fire = (control, event) => control.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
  /** @param {string} pointer @param {string} [tag] */
  const control = (pointer, tag = 'input, select, textarea') => root.querySelector(`[data-pointer="${pointer}"]`).querySelector(tag);
  /** The operator types a text, one keystroke at a time. @param {any} input @param {string} text */
  const type = (input, text) => {
    for (const ch of text) {
      input.value += ch;
      fire(input, 'input');
    }
  };
  return { app, root, fire, control, type };
}

const secrets = {
  type: 'object',
  properties: {
    key: { type: 'string', writeOnly: true },
    note: { type: 'string', format: 'textarea', writeOnly: true },
    pin: { type: 'integer', writeOnly: true },
    flag: { type: 'boolean', writeOnly: true },
    name: { type: 'string' },
  },
};

describe('a write-only control keeps what the operator types', () => {
  const model = buildFormModel(secrets);
  for (const [renderer, view, viewModel] of /** @type {Array<[string, any[], (state: any) => any]>} */ ([
    ['the standard form rules', [...createFormView(), { match: '$', body: ['main', {}, { $apply: '$.form' }] }],
      (state) => ({ form: buildFormViewModel(model, state.data) })],
    ['the function renderer', [{ match: '$', body: ['main', {}, '$.form'] }],
      ((render) => (/** @type {any} */ state) => ({ form: render(buildFormViewModel(model, state.data)) }))(createFormRenderer())],
  ])) {
    it(`through ${renderer}`, () => {
      const { app, control, type, fire } = mount({ state: { data: {} }, view, actions: createFormActions({ dataPointer: '/data' }) }, viewModel);
      type(control('/key'), 'sk-1');
      type(control('/note', 'textarea'), 'hi');
      type(control('/pin'), '42');
      const flag = control('/flag');
      flag.checked = true;
      fire(flag, 'change');
      type(control('/name'), 'Al');
      assert.deepStrictEqual(app.getState().data, { key: 'sk-1', note: 'hi', pin: 42, flag: true, name: 'Al' });
      assert.strictEqual(control('/key').value, 'sk-1');
      assert.strictEqual(control('/note', 'textarea').value, 'hi');
      assert.strictEqual(control('/pin').value, '42');
      assert.strictEqual(control('/flag').checked, true);
      assert.ok(!control('/key').hasAttribute('value'), 'the secret is never set on the control');
      app.destroy();
    });
  }
});

describe('a function-rendered form spliced from the view model', () => {
  const model = buildFormModel({
    type: 'object',
    properties: {
      provider: { enum: ['ollama', 'openrouter', null] },
      model: { type: ['string', 'null'] },
      apiKey: { type: ['string', 'null'], writeOnly: true },
      folder: { type: ['string', 'null'] },
    },
  });
  const render = createFormRenderer({
    noneLabel: '(none)',
    bind: (node, kind) => {
      if (node.pointer === '/model') return { action: 'host/model', event: ['value'] };
      if (kind === 'clear') return { action: 'host/clear', event: ['checked'] };
      return undefined;
    },
    secret: (node, state) => ({ configured: state.stored, clearing: state.clearing, epoch: state.saves }),
  });
  const doc = {
    state: { data: { provider: null, model: null, apiKey: null, folder: '/tmp' }, stored: false, clearing: false, saves: 0, saved: null },
    view: [{ match: '$', body: ['main', {}, '$.form'] }],
    actions: {
      ...createFormActions({ dataPointer: '/data' }),
      'host/model': { patch: [{ op: 'add', path: '/data/model', value: '$event.value' }] },
      'host/clear': { patch: [{ op: 'replace', path: '/clearing', value: '$event.checked' }] },
      'host/save': {
        patch: [
          { op: 'replace', path: '/saved', value: '$.data.apiKey' },
          { op: 'replace', path: '/stored', value: true },
          { op: 'replace', path: '/data/apiKey', value: null },
          { op: 'replace', path: '/saves', value: { $add: ['$.saves', 1] } },
        ],
      },
    },
  };
  const viewModel = (/** @type {any} */ state) => ({ form: render(buildFormViewModel(model, state.data), state) });

  it('dispatches a host binding with the control value', () => {
    const { app, control, type } = mount(doc, viewModel);
    type(control('/model'), 'qwen');
    assert.strictEqual(app.getState().data.model, 'qwen');
    assert.strictEqual(control('/model').value, 'qwen');
    app.destroy();
  });

  it('round-trips a select through formJsonValue, null option included', () => {
    const { app, control, fire } = mount(doc, viewModel);
    const select = control('/provider');
    assert.strictEqual(select.options[select.selectedIndex].textContent, '(none)');
    select.value = '"openrouter"';
    fire(select, 'change');
    assert.strictEqual(app.getState().data.provider, 'openrouter');
    select.value = 'null';
    fire(select, 'change');
    assert.strictEqual(app.getState().data.provider, null);
    app.destroy();
  });

  it('mounts the write-only input blank after a save, and binds the clear checkbox', () => {
    const { app, root, control, type, fire } = mount(doc, viewModel);
    const before = control('/apiKey');
    type(before, 'sk-new');
    assert.strictEqual(app.getState().data.apiKey, 'sk-new');
    app.dispatch('host/save');
    const after = control('/apiKey');
    assert.strictEqual(app.getState().saved, 'sk-new');
    assert.notStrictEqual(after, before, 'a new epoch is a new input');
    assert.strictEqual(after.value, '');
    assert.strictEqual(after.placeholder, 'Stored; type to replace it');
    assert.strictEqual(root.querySelector('.jaren-form-configured').textContent, 'Configured');
    const clear = root.querySelector('.jaren-form-clear input');
    clear.checked = true;
    fire(clear, 'change');
    assert.strictEqual(app.getState().clearing, true);
    assert.ok(!root.innerHTML.includes('sk-new'));
    app.destroy();
  });

  it('keeps the DOM of a field an edit elsewhere did not reach', () => {
    const { control, type, app } = mount(doc, viewModel);
    const folder = control('/folder');
    const vnodeBefore = viewModel(app.getState()).form;
    type(control('/model'), 'x');
    assert.strictEqual(control('/folder'), folder);
    const vnodeAfter = viewModel(app.getState()).form;
    const at = (/** @type {any} */ v) => v[2].find((/** @type {any} */ f) => f[1]['data-pointer'] === '/folder');
    assert.strictEqual(at(vnodeAfter), at(vnodeBefore), 'the untouched field is the same vnode');
    app.destroy();
  });
});
