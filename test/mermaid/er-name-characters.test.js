//@ts-check
/**
 * An ER entity's name as Mermaid's lexer reads it: a bare name is word
 * characters, `*`, `.`, `-`, characters past ASCII and entity codes
 * (`a*b`, `a.b`, `a-b`, `aé`, `a#59;b`), and a quoted one holds no `%` or `\`
 * (a quoted relationship label may); any other is refused, alone, on a line
 * of names, or in a relationship (`a,b`, `a&b`, `a,b c`, `"a%b"`,
 * `"a%" b`, `A ||--o{ "b\c" : x`). Each reading and refusal here was
 * checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const E = (/** @type {string} */ body) => `erDiagram\n${body}`;
const names = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).entities.map((/** @type {any} */ e) => e.name);

describe('ER — the characters of a name', () => {
  it('reads the words of Mermaid\'s lexer, and a quoted name and label', () => {
    assert.deepEqual(names(E('a*b\na.b\na-b\naé\na#59;b\n"a,b"\n"c d" e\nA ||--o{ B : "a%b"')),
      ['a*b', 'a.b', 'a-b', 'aé', 'a#59;b', 'a,b', 'c d', 'e', 'A', 'B']);
  });

  it('refuses a name Mermaid\'s lexer spells no way', () => {
    for (const line of ['a,b', 'a&b', 'a;b', 'a:b', 'a/b', 'a+b', 'a%b', 'a\\b', 'a,b c', 'a b,c', '"a%b"', '"a\\b"', '"a%" b',
      '"a%b" ||--o{ B : x', 'A ||--o{ "b\\c" : x']) {
      assert.throws(() => parseMermaid(E(line)), { name: 'MermaidParseError', msgid: 'mermaid/er/relationship' }, line);
    }
  });

  it('keeps a statement that opens with its word', () => {
    assert.deepEqual(names(E('direction TB\nclassDef k fill:#f00\na\nstyle a fill:#f00')), ['a']);
  });
});
