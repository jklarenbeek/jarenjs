//@ts-check
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { createApp } from '@jarenjs/app';
import { createStubHost, serialize } from '../view/dom.stub.js';

async function drain() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function counterDoc() {
  return {
    state: { n: 0 },
    view: [{ match: '$', body: ['p', {}, 'n=', '$.n'] }],
    actions: { bump: { patch: [{ op: 'replace', path: '/n', value: { $add: ['$.n', 1] } }] } },
  };
}

describe('a render that fails after boot', function () {
  it('keeps the last committed frame, reports the error by identity, and renders again on the next transition', async function () {
    const { document, container } = createStubHost();
    const errors = [];
    const boom = new Error('view failed');
    const app = createApp(counterDoc(), {
      node: container,
      document,
      onError: (err) => errors.push(err),
      viewModel: (state) => {
        if (state.n === 2) throw boom;
        return state;
      },
    });
    await drain();
    app.dispatch('bump');
    await drain();
    assert.strictEqual(serialize(container), '<div><p>n=1</p></div>');

    app.dispatch('bump');
    await drain();
    assert.strictEqual(serialize(container), '<div><p>n=1</p></div>', 'nothing is patched');
    assert.deepStrictEqual(errors, [boom], 'the thrown Error reaches onError by identity');
    assert.strictEqual(app.getState().n, 2, 'the committed state stays committed');

    app.dispatch('bump');
    await drain();
    assert.strictEqual(serialize(container), '<div><p>n=3</p></div>');
    assert.strictEqual(errors.length, 1);
    app.destroy();
  });

  it('under the default sink throws in the scheduled render, never out of dispatch', async function () {
    const { document, container } = createStubHost();
    const caught = [];
    const boom = new Error('view failed');
    const app = createApp(counterDoc(), {
      node: container,
      document,
      // the default microtask scheduler, with the scheduled flush's throw observed
      schedule: (flush) => queueMicrotask(() => {
        try { flush(); }
        catch (err) { caught.push(err); }
      }),
      viewModel: (state) => {
        if (state.n === 1) throw boom;
        return state;
      },
    });
    await drain();
    assert.doesNotThrow(() => app.dispatch('bump'));
    await drain();
    assert.deepStrictEqual(caught, [boom]);
    assert.strictEqual(serialize(container), '<div><p>n=0</p></div>');

    app.dispatch('bump');
    await drain();
    assert.strictEqual(serialize(container), '<div><p>n=2</p></div>');
    app.destroy();
  });

  it('a throwing widget hook fails only that widget: the rest of the frame commits and the next frame calls the hook again', async function () {
    const { document, container } = createStubHost();
    const errors = [];
    const boom = new Error('widget failed');
    const doc = counterDoc();
    doc.view = [{ match: '$', body: ['div', {},
      ['p', {}, 'a=', '$.n'],
      ['jaren-widget', { name: 'w', props: { n: '$.n' } }],
      ['p', {}, 'b=', '$.n']] }];
    const app = createApp(doc, {
      node: container,
      document,
      onError: (err) => errors.push(err),
      widgets: {
        w: {
          mount: (el, props) => { el.textContent = `w${props.n}`; },
          update: (el, props) => {
            if (props.n === 1) throw boom;
            el.textContent = `w${props.n}`;
          },
        },
      },
    });
    await drain();
    assert.strictEqual(serialize(container), '<div><div><p>a=0</p><div>w0</div><p>b=0</p></div></div>');

    app.dispatch('bump');
    await drain();
    assert.strictEqual(serialize(container), '<div><div><p>a=1</p><div>w0</div><p>b=1</p></div></div>',
      'the siblings patch; the widget keeps what it last showed');
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0], boom, 'the thrown Error reaches onError by identity');

    app.dispatch('bump');
    await drain();
    assert.strictEqual(serialize(container), '<div><div><p>a=2</p><div>w2</div><p>b=2</p></div></div>');
    app.destroy();
  });
});
