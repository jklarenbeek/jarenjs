//@ts-check
/**
 * @file A date-family control carries its schema's inclusive bounds as
 * `min` and `max`, so the picker itself refuses an out-of-range date; a
 * control without bounds carries neither.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { createFormView } from '@jarenjs/app';
import { buildFormModel, buildFormViewModel } from '@jarenjs/forms';
import { compileJsltStylesheet } from '@jarenjs/json/jslt';

const render = compileJsltStylesheet([...createFormView(), { match: '$', body: { $apply: '$.form' } }]);

/** Every `<input>` vnode under a vnode, in document order. @param {any} vnode @returns {any[]} */
function inputs(vnode) {
  if (!Array.isArray(vnode)) return [];
  if (vnode[0] === 'input') return [vnode];
  return vnode.flatMap(inputs);
}

describe('date-family controls carry their bounds', () => {
  const schema = {
    type: 'object',
    properties: {
      born: { type: 'string', format: 'date', formatMinimum: '1900-01-01', formatMaximum: '2026-12-31' },
      seen: { type: 'string', format: 'iso-date-time', formatMinimum: '2024-01-01T00:00' },
      at: { type: 'string', format: 'iso-time', formatMaximum: '18:00:00' },
      free: { type: 'string', format: 'date' },
    },
  };
  const tree = buildFormViewModel(buildFormModel(schema), {});
  const [born, seen, at, free] = inputs(render({ form: tree })).map((vnode) => vnode[1]);

  it('renders both bounds of a date control', () => {
    assert.strictEqual(born.min, '1900-01-01');
    assert.strictEqual(born.max, '2026-12-31');
  });

  it('renders the one bound a datetime-local or time control has, and no other', () => {
    assert.strictEqual(seen.min, '2024-01-01T00:00');
    assert.ok(!('max' in seen));
    assert.strictEqual(at.max, '18:00:00');
    assert.ok(!('min' in at));
  });

  it('renders no bound on a date control without any', () => {
    assert.ok(!('min' in free) && !('max' in free));
  });

  it('carries the bounds on the view node of a date-family control only', () => {
    const node = (/** @type {string} */ key) => tree?.children?.find((child) => child.key === key);
    assert.deepStrictEqual(node('born')?.constraints, { formatMinimum: '1900-01-01', formatMaximum: '2026-12-31' });
    assert.deepStrictEqual(node('free')?.constraints, {});
    const text = buildFormViewModel(buildFormModel({ type: 'object', properties: { s: { type: 'string', minLength: 2 } } }), {});
    assert.ok(!('constraints' in (text?.children?.[0] ?? {})));
  });
});
