//@ts-check
/**
 * An ER entity's alias on a line of names, as Mermaid's lexer reads it: after
 * its name, blanks before it or not, its padding not kept (`a[b] c`, `a [b]`,
 * `a b[c]`, `a[ b ]`, `a[b]c`); an alias holding a blank unquoted, an empty
 * one and one never closed are refused (`a[b c]`, `a[] b`, `a[b`). Each
 * reading and refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const E = (/** @type {string} */ body) => `erDiagram\n${body}`;
const entities = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).entities
  .map((/** @type {any} */ e) => (e.alias === undefined ? [e.name] : [e.name, e.alias]));

describe('ER — an alias on a line of names', () => {
  it('reads each name with its alias, blanks before it or not', () => {
    assert.deepEqual(entities(E('a[b] c\nd [e]\nf g[h]\ni[ j ]\nk  [l]\nm[n]o\n"p q"[r] s\nt[u]:::k v\nw ["x y"] z')), [
      ['a', 'b'], ['c'], ['d', 'e'], ['f'], ['g', 'h'], ['i', 'j'], ['k', 'l'], ['m', 'n'], ['o'], ['p q', 'r'], ['s'],
      ['t', 'u'], ['v'], ['w', 'x y'], ['z']]);
  });

  it('refuses an alias Mermaid refuses, and a keyword after one', () => {
    for (const line of ['a[b c]', 'a[b c] d', 'a[] b', 'a[b', 'a[b] one']) {
      assert.throws(() => parseMermaid(E(line)), { name: 'MermaidParseError', msgid: 'mermaid/er/relationship' }, line);
    }
  });
});
