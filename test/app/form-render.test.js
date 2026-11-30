//@ts-check
/**
 * @file The function form renderer: with default options its vnode is
 * the one the standard form rules render for the same tree, over every
 * control and the chrome around it; the hooks put a host's bindings,
 * write-only state and own subtrees in; a kept renderer hands back the
 * previous reference of every unchanged subtree.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { createFormView, renderFormView, createFormRenderer } from '@jarenjs/app';
import { buildFormModel, buildFormViewModel, compileFormRules, formChromeLabels } from '@jarenjs/forms';
import { compileJsltStylesheet } from '@jarenjs/json/jslt';
import { compileMessageCatalog } from '@jarenjs/core/message';

/** The stylesheet's vnode for a tree, under the same options. @param {any} tree @param {any} [options] */
function viaRules(tree, options = {}) {
  return compileJsltStylesheet([...createFormView(options), { match: '$', body: { $apply: '$.form' } }])({ form: tree });
}

const everyControl = {
  type: 'object',
  title: 'Everything',
  description: 'Every control the model has',
  required: ['name', 'n'],
  properties: {
    name: { type: 'string', title: 'Name', description: 'What you are called', minLength: 3 },
    nick: { type: ['string', 'null'] },
    email: { type: 'string', format: 'email' },
    site: { type: 'string', format: 'uri' },
    pass: { type: 'string', format: 'password' },
    tint: { type: 'string', format: 'color' },
    born: { type: 'string', format: 'date', formatMinimum: '1900-01-01', formatMaximum: '2026-12-31' },
    seen: { type: 'string', format: 'iso-date-time' },
    at: { type: 'string', format: 'iso-time', formatMaximum: '18:00:00' },
    bio: { type: 'string', format: 'textarea', examples: ['About me'] },
    n: { type: 'integer', minimum: 1 },
    ok: { type: 'boolean' },
    tier: { enum: ['free', 'paid', null] },
    level: { enum: [1, 2, 3] },
    fixed: { const: 'v1' },
    blob: {},
    locked: { type: 'string', readOnly: true },
    off: { type: 'string', 'x-form': { enabled: false } },
    tags: { type: 'array', title: 'Tags', description: 'Words to find it by', items: { type: 'string' } },
    pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
    rows: { type: 'array', items: { type: 'object', properties: { k: { type: 'string' }, v: { type: 'integer' } } } },
    sub: { type: 'object', title: 'Sub', description: 'A section of its own', properties: { x: { type: 'string' }, deep: { type: 'object', properties: { y: { type: 'boolean' } } } } },
    secret: { type: ['string', 'null'], writeOnly: true },
  },
};
const model = buildFormModel(everyControl);
const rules = compileFormRules(model);
const data = {
  name: 'Al', nick: null, email: 'a@b.c', born: '2000-01-01', n: 0, ok: true, tier: null, level: 2,
  blob: { any: [1, 2] }, tags: ['q', 'r'], pair: ['a'], rows: [{ k: 'x', v: 1 }], sub: { deep: {} }, secret: 'sk-secret',
};
const tree = buildFormViewModel(model, data, { rules, validateFields: true });

describe('renderFormView renders what the standard form rules render', () => {
  it('over every control, with errors, bounds, items and nested groups', () => {
    assert.deepStrictEqual(renderFormView(tree), viaRules(tree));
  });

  it('over an empty form and a pristine one', () => {
    const pristine = buildFormViewModel(model, {});
    assert.deepStrictEqual(renderFormView(pristine), viaRules(pristine));
    const empty = buildFormViewModel(buildFormModel({ type: 'object' }), {});
    assert.deepStrictEqual(renderFormView(empty), viaRules(empty));
  });

  it('over a root that is an array or a scalar, odd consts, a text control holding a structure, flags on every control, and a session tree', () => {
    /** @type {Array<[any, any]>} */
    const corpus = [
      [{ type: 'array', items: { type: 'string' } }, ['a', 'b']],
      [{ type: 'array', prefixItems: [{ type: 'string' }] }, []],
      [{ type: 'string', title: 'Alone' }, 'x'],
      [{ type: 'object', properties: { zero: { const: 0 }, none: { const: null }, yes: { const: true }, obj: { const: { a: 1 } } } }, {}],
      [{ type: 'object', properties: { t: { type: 'string' }, n: { type: 'number' } } }, { t: { not: 'text' }, n: [1] }],
      [{
        type: 'object',
        required: ['s', 'c', 'a', 'j'],
        properties: Object.fromEntries(['s', 'c', 'a', 'j'].flatMap((key) => {
          const base = key === 's' ? { enum: ['x', 'y'] } : key === 'c' ? { type: 'boolean' } : key === 'a' ? { type: 'string', format: 'textarea' } : {};
          return [[key, base], [`${key}Ro`, { ...base, readOnly: true }], [`${key}Off`, { ...base, 'x-form': { enabled: false } }]];
        })),
      }, { c: false, cRo: true, j: [1], jRo: 'q', s: 'y' }],
    ];
    for (const [schema, value] of corpus) {
      const m = buildFormModel(schema);
      const t = buildFormViewModel(m, value, { rules: compileFormRules(m), validateFields: true });
      assert.deepStrictEqual(renderFormView(t), viaRules(t), JSON.stringify(schema));
    }
    const session = buildFormViewModel(model, data, { rules, validateFields: true, session: { initial: {}, touched: ['/name'], serverErrors: { '/n': 'taken' }, submitted: true } });
    assert.deepStrictEqual(renderFormView(session), viaRules(session));
  });

  it('under every shared option', () => {
    const options = {
      classPrefix: 'cfg', actions: { input: 'cfg/input', json: 'cfg/json', remove: 'cfg/remove' },
      addLabel: 'add', removeLabel: 'drop', requiredMarker: '!',
      labels: { addItem: 'Add a row' },
      messages: compileMessageCatalog({ 'form/removeItem': 'Rij weghalen' }),
    };
    assert.deepStrictEqual(renderFormView(tree, options), viaRules(tree, options));
  });

  it('accepts the stylesheet-only options, so one options object serves both', () => {
    const options = { root: '$.form', labelsPath: '$.words', dataPointer: '/data', cleared: /** @type {const} */ ('empty') };
    assert.deepStrictEqual(renderFormView(tree, options), viaRules(tree, { root: '$.form', dataPointer: '/data', cleared: 'empty' }));
  });

  it('renders null for a hidden form and refuses options it would misread', () => {
    assert.strictEqual(renderFormView(null), null);
    assert.throws(() => renderFormView(tree, /** @type {any} */ ({ bnd: () => {} })), /unknown option 'bnd'/);
    assert.throws(() => renderFormView(tree, /** @type {any} */ ({ bind: 'cfg/input' })), /options.bind must be a function/);
    assert.throws(() => renderFormView(tree, /** @type {any} */ (null)), /options must be an object/);
  });

  it('is plain JSON', () => {
    const vnode = renderFormView(tree);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(vnode)), vnode);
  });
});

/** Every vnode under a vnode, depth first. @param {any} vnode @returns {any[]} */
function walk(vnode) {
  if (!Array.isArray(vnode)) return [];
  return typeof vnode[0] === 'string' ? [vnode, ...vnode.slice(2).flatMap(walk)] : vnode.flatMap(walk);
}
/** The field vnode at a pointer. @param {any} vnode @param {string} pointer */
const at = (vnode, pointer) => walk(vnode).find((v) => v[1]?.['data-pointer'] === pointer);

describe('a group says what it is for', () => {
  it('renders the description of the form, an object group and an array after its heading', () => {
    const vnode = renderFormView(tree);
    assert.deepStrictEqual(vnode[3], ['p', { class: 'jaren-form-description' }, 'Every control the model has']);
    assert.deepStrictEqual(at(vnode, '/sub')[3], ['p', { class: 'jaren-form-description' }, 'A section of its own']);
    assert.deepStrictEqual(at(vnode, '/tags')[3], ['p', { class: 'jaren-form-description' }, 'Words to find it by']);
  });
});

describe('the hooks', () => {
  it('bind replaces a standard binding, keeps it on undefined and drops it on null', () => {
    const asked = /** @type {string[]} */ ([]);
    const vnode = renderFormView(tree, {
      bind: (node, kind) => {
        asked.push(`${node.pointer}:${kind}`);
        if (node.pointer === '/name') return { action: 'settings/name', event: ['value'] };
        if (node.pointer === '/ok') return null;
        return undefined;
      },
    });
    const input = (/** @type {string} */ pointer) => walk(at(vnode, pointer)).find((v) => v[0] === 'input' || v[0] === 'select' || v[0] === 'textarea');
    assert.deepStrictEqual(input('/name')[1].on, { input: { action: 'settings/name', event: ['value'] } });
    assert.ok(!('on' in input('/ok')[1]));
    assert.deepStrictEqual(input('/n')[1].on, { input: { action: 'form/number', with: { pointer: '/n', element: false } } });
    for (const expected of ['/name:input', '/n:number', '/ok:check', '/tier:json', '/blob:json', '/tags:add', '/tags/0:remove', '/born:input']) {
      assert.ok(asked.includes(expected), expected);
    }
  });

  it('secret renders a write-only input that never shows a value, with its badge and clear checkbox', () => {
    const options = {
      secret: (/** @type {any} */ node) => (node.pointer === '/secret' ? { configured: true, clearing: true, epoch: 3 } : undefined),
      bind: (/** @type {any} */ node, /** @type {string} */ kind) => (kind === 'clear' ? { action: 'settings/clear', with: { pointer: node.pointer }, event: ['checked'] } : undefined),
      labels: { secretConfigured: 'stored', secretClear: 'Forget {label}', configured: 'set' },
    };
    const field = at(renderFormView(tree, options), '/secret');
    assert.strictEqual(field[1].class, 'jaren-form-field jaren-form-secret');
    const input = walk(field).find((v) => v[0] === 'input' && v[1].type === 'text');
    assert.ok(!('value' in input[1]));
    assert.strictEqual(input[1].key, '/secret#3');
    assert.strictEqual(input[1].placeholder, 'stored');
    const clear = walk(field).find((v) => v[1]?.class === 'jaren-form-clear');
    assert.deepStrictEqual(clear[2][1], { type: 'checkbox', checked: true, disabled: false, on: { change: { action: 'settings/clear', with: { pointer: '/secret' }, event: ['checked'] } } });
    assert.strictEqual(clear[3], 'Forget Secret');
    assert.deepStrictEqual(walk(field).find((v) => v[0] === 'span' && v[1].class === 'jaren-form-configured'), ['span', { class: 'jaren-form-configured' }, 'set']);
    assert.ok(!JSON.stringify(field).includes('sk-secret'));
  });

  it('secret leaves out the clear checkbox without a clear binding, and says when nothing is stored', () => {
    const field = at(renderFormView(tree, { secret: () => ({ configured: false }) }), '/secret');
    assert.ok(!walk(field).some((v) => v[1]?.class === 'jaren-form-clear'));
    assert.ok(walk(field).some((v) => v[0] === 'span' && v[1].class === 'jaren-form-missing' && v[2] === 'Not configured'));
    assert.strictEqual(walk(field).find((v) => v[0] === 'input')[1].placeholder, 'Not set');
    assert.deepStrictEqual(at(renderFormView(tree, { secret: () => undefined }), '/secret'), at(renderFormView(tree), '/secret'));
  });

  it('override replaces a subtree, leaves one out, or renders it', () => {
    const vnode = renderFormView(tree, {
      override: (node) => (node.pointer === '/sub' ? ['div', { class: 'mine' }, 'host'] : node.pointer === '/tags' ? null : undefined),
    });
    assert.ok(walk(vnode).some((v) => v[1]?.class === 'mine'));
    assert.strictEqual(at(vnode, '/tags'), undefined);
    assert.strictEqual(at(vnode, '/sub/x'), undefined);
    assert.deepStrictEqual(at(vnode, '/name'), at(renderFormView(tree), '/name'));
  });

  it('noneLabel names the null option', () => {
    const select = walk(at(renderFormView(tree, { noneLabel: '(none)' }), '/tier')).find((v) => v[0] === 'select');
    assert.deepStrictEqual(select[2].map((/** @type {any} */ option) => option[2]), ['free', 'paid', '(none)']);
    assert.deepStrictEqual(select[2][2][1], { value: 'null', selected: true });
  });
});

describe('createFormRenderer keeps unchanged subtrees', () => {
  it('hands back the same reference for every subtree an edit did not reach', () => {
    const render = createFormRenderer();
    const first = render(tree);
    const again = render(buildFormViewModel(model, data, { rules, validateFields: true }));
    assert.strictEqual(again, first, 'an unchanged form is the same vnode');
    const edited = render(buildFormViewModel(model, { ...data, sub: { x: 'new', deep: {} } }, { rules, validateFields: true }));
    assert.notStrictEqual(edited, first);
    assert.notStrictEqual(at(edited, '/sub'), at(first, '/sub'));
    assert.notStrictEqual(at(edited, '/sub/x'), at(first, '/sub/x'));
    assert.strictEqual(at(edited, '/sub/deep'), at(first, '/sub/deep'));
    assert.strictEqual(at(edited, '/name'), at(first, '/name'));
    assert.strictEqual(at(edited, '/tags'), at(first, '/tags'));
    assert.deepStrictEqual(edited, renderFormView(buildFormViewModel(model, { ...data, sub: { x: 'new', deep: {} } }, { rules, validateFields: true })));
  });

  it('forgets a pointer the previous tree no longer holds', () => {
    const render = createFormRenderer();
    const two = render(buildFormViewModel(model, { tags: ['a', 'b'] }));
    render(buildFormViewModel(model, { tags: ['a'] }));
    const back = render(buildFormViewModel(model, { tags: ['a', 'b'] }));
    assert.notStrictEqual(at(back, '/tags/1'), at(two, '/tags/1'));
    assert.deepStrictEqual(at(back, '/tags/1'), at(two, '/tags/1'));
  });
});

describe('the words follow the catalog', () => {
  it('reads the add, remove and JSON words from formChromeLabels, as the rules do', () => {
    const messages = compileMessageCatalog({ 'form/addItem': 'Ajouter', 'form/removeItem': 'Retirer', 'form/jsonPlaceholder': 'JSON' });
    assert.deepStrictEqual(formChromeLabels(messages).addItem, 'Ajouter');
    const vnode = renderFormView(tree, { messages });
    assert.ok(walk(vnode).some((v) => v[1]?.['aria-label'] === 'Ajouter'));
    assert.ok(walk(vnode).some((v) => v[1]?.['aria-label'] === 'Retirer'));
  });
});

describe('the README example', () => {
  it('renders the settings form it prints, with no typed key in it', async () => {
    const { renderToString } = await import('@jarenjs/view');
    const settings = buildFormModel({
      type: 'object',
      properties: {
        chat: {
          type: 'object',
          title: 'Chat model',
          properties: {
            provider: { enum: ['ollama', 'openrouter', null], description: 'Where replies come from' },
            apiKey: { type: ['string', 'null'], title: 'API key', writeOnly: true },
          },
        },
      },
    });
    const renderSettings = createFormRenderer({
      classPrefix: 'settings',
      noneLabel: '(none)',
      secret: (node, state) => (node.writeOnly ? { configured: state.keys[node.pointer] === true, epoch: state.saves } : undefined),
      bind: (node, kind) => (kind === 'clear' ? { action: 'settings/clear', with: { pointer: node.pointer }, event: ['checked'] } : undefined),
    });
    const state = { draft: { chat: { provider: null, apiKey: 'sk-typed' } }, keys: { '/chat/apiKey': true }, saves: 2 };
    const html = renderToString(renderSettings(buildFormViewModel(settings, state.draft), state));
    assert.strictEqual(html, '<section class="settings"><fieldset class="settings-group" data-pointer="/chat"><legend>Chat model</legend>'
      + '<div class="settings-field" data-pointer="/chat/provider"><label>Provider<select><option value="&quot;ollama&quot;">ollama</option>'
      + '<option value="&quot;openrouter&quot;">openrouter</option><option value="null" selected>(none)</option></select></label>'
      + '<p class="settings-description">Where replies come from</p></div>'
      + '<div class="settings-field settings-secret" data-pointer="/chat/apiKey"><label>API key<input type="text" placeholder="Stored; type to replace it" autocomplete="off"></label>'
      + '<label class="settings-clear"><input type="checkbox">Clear API key</label><span class="settings-configured">Configured</span></div></fieldset></section>');
    assert.ok(!html.includes('sk-typed'));
  });

  it('hands every hook the call context', () => {
    /** @type {any[]} */
    const seen = [];
    const render = createFormRenderer({ override: (_node, context) => { seen.push(context); return undefined; } });
    render(tree, 'ctx-1');
    render(tree);
    assert.ok(seen.length > 2 && seen.slice(0, seen.length / 2).every((c) => c === 'ctx-1'));
    assert.ok(seen.slice(seen.length / 2).every((c) => c === undefined));
  });
});

describe('the write-only words', () => {
  it('speak the catalog language, and a labels member wins', async () => {
    const { nl } = await import('@jarenjs/locales');
    const messages = compileMessageCatalog(nl);
    const field = at(renderFormView(tree, {
      messages,
      secret: () => ({ configured: false }),
      bind: (_node, kind) => (kind === 'clear' ? 'host/clear' : undefined),
    }), '/secret');
    assert.strictEqual(walk(field).find((v) => v[0] === 'input')[1].placeholder, 'Niet ingesteld');
    assert.strictEqual(walk(field).find((v) => v[1]?.class === 'jaren-form-clear')[3], 'Secret wissen');
    assert.strictEqual(walk(field).find((v) => v[1]?.class === 'jaren-form-missing')[2], 'Niet geconfigureerd');
    const own = at(renderFormView(tree, { messages, secret: () => ({ configured: false }), labels: { notConfigured: 'leeg' } }), '/secret');
    assert.strictEqual(walk(own).find((v) => v[1]?.class === 'jaren-form-missing')[2], 'leeg');
  });
});
