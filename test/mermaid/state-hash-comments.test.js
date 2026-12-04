//@ts-check
/**
 * A `#` comment in a state diagram, as Mermaid's lexer reads it: a `#` that
 * opens a token (the line's first character, or after a blank) opens a
 * comment to the end of the line, outside quotes and before a lone `:`; a
 * `#` inside a name, a label or a description is text. Each reading here was
 * checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid, diagramDocument } from '@jarenjs/mermaid';

const S = (/** @type {string} */ body) => `stateDiagram-v2\n${body}`;
/** @param {string} source */
const read = (source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return { states: ast.states.map((/** @type {any} */ s) => [s.id, s.label]), transitions: ast.transitions.map((/** @type {any} */ t) => [t.from, t.to, t.label]) };
};

describe('state — a `#` comment', () => {
  it('reads nothing after a `#` that opens a token', () => {
    assert.deepEqual(read(S('#a --> b\n# a --> b\n#a: x\n#\n##')), { states: [], transitions: [] });
    assert.deepEqual(read(S('a --> b #c --> d\na --> b\t#c\nstate x {\n  #y\n}\nc:::k #z')).states.map((s) => s[0]), ['a', 'b', 'x', 'c']);
    assert.deepEqual(read(S('a --> b\n  #c --> d\nb --> c')).transitions, [['a', 'b', null], ['b', 'c', null]]);
  });

  it('keeps a `#` inside a name, a label, a description or quotes', () => {
    assert.deepEqual(read(S('a#b --> c : x #y\nd : e #f\nstate "g #h" as i')), {
      states: [['a#b', 'a#b'], ['c', 'c'], ['d', 'e #f'], ['i', 'g #h']],
      transitions: [['a#b', 'c', 'x #y']],
    });
  });

  it('refuses a transition whose target a comment takes, as Mermaid refuses it', () => {
    assert.throws(() => parseMermaid(S('a --> #b')), (/** @type {any} */ error) => error.msgid === 'mermaid/state/transition');
  });

  it('prints a state whose name opens with `#` by an alias that reads back', () => {
    const ast = { states: [{ id: '#a', label: null }, { id: 'b', label: 'b' }], transitions: [{ from: '#a', to: 'b', label: null }] };
    const text = toMermaid(diagramDocument('state', {}, ast, { hash: '0', direction: 'TB', title: null }));
    assert.equal(text, 'stateDiagram-v2\nstate "#a" as _a\n_a --> b\n');
    assert.deepEqual(read(text), { states: [['_a', '#a'], ['b', 'b']], transitions: [['_a', 'b', null]] });
  });
});
