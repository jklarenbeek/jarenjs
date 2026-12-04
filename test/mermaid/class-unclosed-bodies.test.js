//@ts-check
/**
 * A class diagram's `{ … }` bodies as Mermaid reads them: a class's body and
 * a namespace's block each end at a `}`, and one the source ends before is
 * refused on the line it opens, where it was read to the end. Each reading
 * and refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const C = (/** @type {string} */ body) => `classDiagram\n${body}`;

describe('class — a body no `}` closes', () => {
  it('is refused, a class\'s or a namespace\'s, on the line it opens', () => {
    for (const [body, name, line] of [['class A {', 'A', 2], ['class A {\n+x', 'A', 2], ['B\nclass A {\n+foo()\n-bar', 'A', 3],
      ['namespace N {\nclass A', 'N', 2]]) {
      assert.throws(() => parseMermaid(C(body)), (/** @type {any} */ error) => {
        assert.deepEqual([error.msgid, error.line, error.params], ['mermaid/class/body-unclosed', line, { name }], body);
        return true;
      });
    }
  });

  it('reads one a `}` closes', () => {
    const names = (/** @type {string} */ body) => /** @type {any} */ (parseMermaid(C(body)).ast).classes.map((/** @type {any} */ c) => c.name);
    assert.deepEqual(names('class A {\n+x\n}\nclass B { +y }\nclass D {}\nnamespace N {\nclass E\n}'), ['A', 'B', 'D', 'E']);
  });
});
