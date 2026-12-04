//@ts-check
/**
 * An ER word that opens with a number, as Mermaid's lexer reads it: the
 * number is a name of its own and the rest of the word the next (`2nd` is
 * `2` and `nd`, `1.2.3` is `1.2` and `.3`, `2.5` stays one), on a line of
 * names, after a relationship's label and in a block's head, where names
 * before the block's own are entities of their own (`a b {`); an unquoted
 * alias opening with a digit is refused (`a[2x]`); a lone `1` before a
 * letter, a digit, `_` or a quote, on its line or the next, is Mermaid's
 * cardinality `1`, and refused there (`1 A`). Each reading and refusal
 * here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const E = (/** @type {string} */ body) => `erDiagram\n${body}`;
const entities = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).entities
  .map((/** @type {any} */ e) => [e.name, e.alias ?? null, e.attributes.length]);

describe('ER — a word that opens with a number', () => {
  it('reads the number and the rest of the word as two names', () => {
    assert.deepEqual(entities(E('2nd\n1.5x y\n2.x 22\n2.5 1.2.3\nz 2*w\nA ||--o{ B : x 3rd')).map((e) => e[0]),
      ['2', 'nd', '1.5', 'x', 'y', '.x', '22', '2.5', '1.2', '.3', 'z', '*w', 'A', 'B', '3', 'rd']);
  });

  it('reads the names before a block\'s own as entities of their own', () => {
    assert.deepEqual(entities(E('a b {\nstring c\n}\n2x {\nstring d\n}\ne f[g] {\nstring h\n}')), [
      ['a', null, 0], ['b', null, 1], ['2', null, 0], ['x', null, 1], ['e', null, 0], ['f', 'g', 1]]);
  });

  it('reads a lone `1` as Mermaid\'s cardinality `1` before a letter, a digit, `_` or a quote, and refuses it there', () => {
    for (const source of ['1\nA', '1\n2', '1\n\nA', '1 A', '1\n%% c\nA', '1\n"a"', '1\n_x', 'x 1\nA', '1\nA ||--o{ B : x']) {
      assert.throws(() => parseMermaid(E(source)), { name: 'MermaidParseError', msgid: 'mermaid/er/relationship' }, source);
    }
    assert.deepEqual(entities(E('1')).map((e) => e[0]), ['1']);
    assert.deepEqual(entities(E('A 1\n-x')).map((e) => e[0]), ['A', '1', '-x']);
    assert.deepEqual(entities(E('1x\n1.0\nA\n1\né')).map((e) => e[0]), ['1', 'x', '1.0', 'A', 'é']);
  });

  it('refuses a number before a connector\'s run, and an alias that opens with a digit', () => {
    for (const line of ['2..5', 'a[2x]', 'a b one {\nstring c\n}']) {
      assert.throws(() => parseMermaid(E(line)), { name: 'MermaidParseError', msgid: 'mermaid/er/relationship' }, line);
    }
  });
});
