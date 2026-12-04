//@ts-check
/**
 * A line that opens with `state` as Mermaid's grammar reads it: a composite's
 * head, `state "…" as X` and `state X <<kind>>` declare a state (what
 * follows a kind reading as the statements after it); any other such line
 * is words the grammar drops, declaring nothing, as `state X` alone does
 * (`state a b`, `state a : d`, `state a --> b`). Each reading here was
 * checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const S = (/** @type {string} */ body) => `stateDiagram-v2\n${body}`;
const read = (/** @type {string} */ source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return { states: ast.states.map((/** @type {any} */ s) => s.id), transitions: ast.transitions.map((/** @type {any} */ t) => [t.from, t.to]) };
};

describe('state — a line that opens with `state`', () => {
  it('declares nothing where no head, alias or kind reads', () => {
    const none = { states: [], transitions: [] };
    for (const line of ['state a', 'state a b', 'state a : d', 'state a b : x', 'state a --> b', 'state a-->b : x', 'state [*] --> a', 'state a b --> c d']) {
      assert.deepEqual(read(S(line)), none, line);
    }
    assert.deepEqual(read(S('state a --> b\nc --> d')), { states: ['c', 'd'], transitions: [['c', 'd']] });
  });

  it('reads what follows a kind as the statements after it', () => {
    assert.deepEqual(read(S('state a <<fork>> b')), { states: ['a', 'b'], transitions: [] });
    assert.deepEqual(read(S('state a <<fork>> b --> c')), { states: ['a', 'b', 'c'], transitions: [['b', 'c']] });
  });
});
