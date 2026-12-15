//@ts-check
/**
 * @file The shipped forms stylesheet (`@jarenjs/app/styles/forms.css`):
 * every class the standard form rules and the function renderer can emit
 * under the default prefix has a rule, read from the renderers' source and
 * confirmed by rendering a form that holds every control, a write-only
 * field and its clear checkbox; the sheet keeps the class-sheet rules (host
 * tokens only, visible focus, no movement); and the
 * package README's class table names exactly the classes it styles.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { createFormView, renderFormView } from '@jarenjs/app';
import { buildFormModel, buildFormViewModel, compileFormRules } from '@jarenjs/forms';
import { compileJsltStylesheet } from '@jarenjs/json/jslt';

import { readRepo, parseRules, selectorClasses, sheetProblems, documentedClasses } from '../lib/class-sheet.js';

const SHEET = 'packages/app/styles/forms.css';
const PREFIX = 'jaren-form';

/**
 * The classes a renderer's source can emit: the bare prefix where it is
 * the root's class, and every `${cls}-name` template.
 * @param {string} file
 */
function sourceClasses(file) {
  const src = readRepo(file);
  const found = new Set([...src.matchAll(/\$\{cls\}-([a-z]+(?:-[a-z]+)*)/g)].map((m) => `${PREFIX}-${m[1]}`));
  if (/class:\s*cls\s*\}/.test(src)) found.add(PREFIX);
  return found;
}

/** Every class token in a vnode tree. @param {any} vnode @param {Set<string>} [into] */
function vnodeClasses(vnode, into = new Set()) {
  if (!Array.isArray(vnode)) return into;
  if (typeof vnode[0] === 'string' && vnode[1] && typeof vnode[1] === 'object' && !Array.isArray(vnode[1])) {
    const cls = vnode[1].class;
    if (typeof cls === 'string') for (const name of cls.split(/\s+/)) if (name !== '') into.add(name);
    for (const child of vnode.slice(2)) vnodeClasses(child, into);
  }
  else for (const child of vnode) vnodeClasses(child, into);
  return into;
}

const everyControl = {
  type: 'object',
  title: 'Everything',
  description: 'Every control the model has',
  required: ['name', 'n'],
  properties: {
    name: { type: 'string', title: 'Name', description: 'What you are called', minLength: 3 },
    email: { type: 'string', format: 'email' },
    site: { type: 'string', format: 'uri' },
    pass: { type: 'string', format: 'password' },
    tint: { type: 'string', format: 'color' },
    born: { type: 'string', format: 'date' },
    seen: { type: 'string', format: 'iso-date-time' },
    at: { type: 'string', format: 'iso-time' },
    bio: { type: 'string', format: 'textarea' },
    n: { type: 'integer', minimum: 1 },
    ok: { type: 'boolean' },
    tier: { enum: ['free', 'paid', null] },
    fixed: { const: 'v1' },
    blob: {},
    tags: { type: 'array', items: { type: 'string' } },
    rows: { type: 'array', items: { type: 'object', properties: { k: { type: 'string' } } } },
    sub: { type: 'object', title: 'Sub', properties: { x: { type: 'string' } } },
    secret: { type: ['string', 'null'], writeOnly: true },
    token: { type: ['string', 'null'], writeOnly: true },
  },
};
const model = buildFormModel(everyControl);
const tree = buildFormViewModel(model, { name: 'Al', n: 0, tags: ['q'], rows: [{ k: 'x' }] },
  { rules: compileFormRules(model), validateFields: true });

describe('app — the shipped forms stylesheet', () => {
  const rules = parseRules(readRepo(SHEET)).rules;
  const styled = new Set(rules.flatMap((rule) => selectorClasses(rule.selector)));
  const fromRules = sourceClasses('packages/app/src/forms.js');
  const fromRenderer = sourceClasses('packages/app/src/form-render.js');
  const emitted = new Set([...fromRules, ...fromRenderer]);

  it('reads every class from both renderers, the rules a subset of the function renderer', () => {
    assert.ok(fromRules.size >= 12, `${fromRules.size} classes in the form rules`);
    assert.ok(fromRenderer.size >= 16, `${fromRenderer.size} classes in the function renderer`);
    assert.deepStrictEqual([...fromRules].filter((name) => !fromRenderer.has(name)), []);
  });

  it('a form holding every control, a write-only field and its clear checkbox renders exactly the classes read', () => {
    const secret = (/** @type {any} */ node) => {
      if (node.pointer === '/secret') return { configured: true, clearing: false };
      if (node.pointer === '/token') return { configured: false };
      return undefined;
    };
    const bind = (/** @type {any} */ node, /** @type {string} */ kind) => (kind === 'clear' ? { action: 'clear', with: { pointer: node.pointer } } : undefined);
    const rendered = vnodeClasses(renderFormView(tree, { secret, bind }));
    const viaRules = vnodeClasses(compileJsltStylesheet([...createFormView(), { match: '$', body: { $apply: '$.form' } }])({ form: tree }));
    assert.deepStrictEqual([...rendered].sort(), [...emitted].sort(), 'the function renderer');
    assert.deepStrictEqual([...viaRules].sort(), [...fromRules].sort(), 'the form rules');
  });

  it('every class either renderer emits has a rule', () => {
    assert.deepStrictEqual([...emitted].filter((name) => !styled.has(name)), []);
  });

  it('styles no class outside the prefix and no class the renderers never emit', () => {
    assert.deepStrictEqual([...styled].filter((name) => !emitted.has(name)), []);
  });

  it('keeps the class-sheet rules', () => {
    assert.deepStrictEqual(sheetProblems(SHEET), []);
  });

  it('the README class table names exactly the classes it styles', () => {
    const table = documentedClasses('packages/app/README.md', 'styles/forms.css');
    assert.strictEqual(new Set(table).size, table.length, 'each class once');
    assert.deepStrictEqual([...table].sort(), [...styled].sort());
  });
});
