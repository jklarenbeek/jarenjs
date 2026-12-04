//@ts-check
/**
 * A lone `x` or `o` right before a link's run, where a node is due, as
 * Mermaid's lexer reads it: the link's mark, so no node starts there
 * (`x-->y` opens with a link). With a chain to go on from it goes on
 * (`a`, then `x-->y`); with none it is refused, at a chain's start, after a
 * link and after `&`. Each reading and refusal here was checked against
 * Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
const read = (/** @type {string} */ source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return { ids: ast.nodes.map((/** @type {any} */ n) => n.id), edges: ast.edges.map((/** @type {any} */ e) => [e.from, e.to]) };
};

describe('flowchart — a lone x or o before a link', () => {
  it('is refused where nothing goes on to it', () => {
    for (const [body, msgid] of [['x-->y', 'link-first'], ['x--> y', 'link-first'], ['o--o C', 'link-first'], ['x---y', 'link-first'],
      ['x-.->y', 'link-first'], ['x==>y', 'link-first'], ['x-- text -->y', 'link-first'], ['o-->y', 'link-first'], ['a;x-->y', 'link-first'],
      ['subgraph s\nx-->y\nend', 'link-first'], ['a --> x-->y', 'expected-node'], ['a & x-->y', 'expected-node']]) {
      assert.throws(() => parseMermaid(F(body)), { name: 'MermaidParseError', msgid: `mermaid/flowchart/${msgid}` }, body);
    }
  });

  it('goes on from a chain, and is an id anywhere else', () => {
    assert.deepEqual(read(F('a\nx-->y')), { ids: ['a', 'y'], edges: [['a', 'y']] });
    assert.deepEqual(read(F('a --> b\no--o C')), { ids: ['a', 'b', 'C'], edges: [['a', 'b'], ['b', 'C']] });
    assert.deepEqual(read(F('x --> y\nxo-->z\nx[t]-->w\no:::k-->v')).edges, [['x', 'y'], ['xo', 'z'], ['x', 'w'], ['o', 'v']]);
  });
});
