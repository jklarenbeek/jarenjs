//@ts-check
/**
 * A state named after another statement on its line and described there, as
 * Mermaid reads it: a transition or a name, then a name and a lone `:`, whose
 * description runs to the end of the statement, `-->` and all
 * (`[*] --> a b : x` is a transition and the state `b` described `x`). Each
 * reading here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const S = (/** @type {string} */ body) => `stateDiagram-v2\n${body}`;
/** Each described state as [id, label], each transition as [from, to, label]. */
const read = (/** @type {string} */ source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return {
    described: ast.states.filter((/** @type {any} */ s) => s.label !== s.id).map((/** @type {any} */ s) => [s.id, s.label]),
    transitions: ast.transitions.map((/** @type {any} */ t) => [t.from, t.to, t.label]),
  };
};

describe('state — a described state after another statement', () => {
  it('reads a name and a lone `:` after a transition as a described state', () => {
    assert.deepEqual(read(S('[*] --> a b : x')), { described: [['b', 'x']], transitions: [['[*]', 'a', null]] });
    assert.deepEqual(read(S('a --> b c:x\nd --> e f : y --> z\ng --> h i j : k')), {
      described: [['c', 'x'], ['f', 'y --> z'], ['j', 'k']],
      transitions: [['a', 'b', null], ['d', 'e', null], ['g', 'h', null]],
    });
  });

  it('reads one after a name, with a style class apart or not, and up to a `;`', () => {
    assert.deepEqual(read(S('a b : x\nc d e : y\nf --> g h :::k : z\nm --> n o:::k : w\np --> q r::s')).described,
      [['b', 'x'], ['e', 'y'], ['h', 'z'], ['o', 'w'], ['r', ':s']]);
    // the `;` that ends it reads on as a state `;`, as Mermaid reads it
    assert.deepEqual(parseMermaid(S('a b : x; c')).ast.states.map((/** @type {any} */ s) => s.id), ['a', 'b', ';', 'c']);
  });

  it('describes a state inside the composite it stands in', () => {
    assert.deepEqual(/** @type {any} */ (parseMermaid(S('state x {\na --> b c : d\n}')).ast).states.at(-1), { id: 'c', label: 'd', parent: 'x' });
  });

  it('refuses one with no description, as Mermaid refuses it', () => {
    assert.throws(() => parseMermaid(S('a --> b c :')), { name: 'MermaidParseError' });
  });
});
