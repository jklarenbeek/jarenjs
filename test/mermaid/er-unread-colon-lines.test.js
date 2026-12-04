//@ts-check
/**
 * An ER line holding a `:` that no statement reads, as Mermaid reads it: a
 * relationship whose words or connector Mermaid refuses, or a name and a
 * `:`, is refused (`A one to manyB : x`, `A ||-- B : x`, `a : x`), where it
 * read nothing; an accessible title or description, on its line or in an
 * `accDescr { … }` block, is read and set aside, and a statement's word keeps
 * its own `:` (`classDef k fill:#f00`). Each reading and refusal here was
 * checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const E = (/** @type {string} */ body) => `erDiagram\n${body}`;

describe('ER — a line holding a `:` that no statement reads', () => {
  it('is refused, as Mermaid refuses it', () => {
    for (const line of ['Aone to many B : x', 'A one to manyB : x', 'many to one : x', 'A one to many : x', 'A one many B : x',
      'A to B : x', 'A one to B : x', 'A one to many B C : x', 'A one optionally many B : x', 'A one -- B : x', 'A ||-- B : x',
      'a : x', 'title: x']) {
      assert.throws(() => parseMermaid(E(line)), { name: 'MermaidParseError', msgid: 'mermaid/er/relationship' }, line);
    }
  });

  it('keeps an accessible title or description and a statement\'s own `:`', () => {
    const ast = /** @type {any} */ (parseMermaid(E('accTitle: a : b\naccDescr: c\naccDescr {\nd: e\n}\nclassDef k fill:#f00\nf:::k\nstyle f fill:#f00\n"g:h"')).ast);
    assert.deepEqual(ast.entities.map((/** @type {any} */ e) => e.name), ['f', 'g:h']);
  });
});
