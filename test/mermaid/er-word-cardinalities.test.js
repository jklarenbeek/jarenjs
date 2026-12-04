//@ts-check
/**
 * An ER relationship's cardinalities as Mermaid's lexer reads them: the words
 * `one` (`||`) and `many` (`}o`) beside the longer ones (`only one`,
 * `one or more`, `many(1)`, …), mixed with the symbols (`||--many`), and every
 * word, `to`, `optionally to` and a symbol's `o` in any case (`ONE TO MANY`,
 * `|O--O{`). Each reading here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const E = (/** @type {string} */ body) => `erDiagram\n${body}`;
/** @param {string} source */
const rels = (source) => /** @type {any} */ (parseMermaid(source).ast).relationships
  .map((/** @type {any} */ r) => [r.left, r.leftCard, r.identifying, r.rightCard, r.right, r.label]);

describe('ER — word cardinalities', () => {
  it('reads one and many', () => {
    assert.deepEqual(rels(E('A one to many B : x\nC many optionally to one D : y\nE one--many(1) F : z\nG ||--many H : w\nI many..1 J : v')), [
      ['A', 'one', true, 'many', 'B', 'x'], ['C', 'many', false, 'one', 'D', 'y'], ['E', 'one', true, 'many(1)', 'F', 'z'],
      ['G', '||', true, 'many', 'H', 'w'], ['I', 'many', false, '1', 'J', 'v']]);
  });

  it('reads a word, to, optionally to and a symbol in any case', () => {
    assert.deepEqual(rels(E('A ONE TO MANY B : x\nC Only One OPTIONALLY TO Zero Or More D : y\nE |O--O{ F : z\nG ||--O{ H : w')), [
      ['A', 'ONE', true, 'MANY', 'B', 'x'], ['C', 'Only One', false, 'Zero Or More', 'D', 'y'],
      ['E', '|O', true, 'O{', 'F', 'z'], ['G', '||', true, 'O{', 'H', 'w']]);
  });

  it('still refuses what Mermaid refuses', () => {
    for (const line of ['A one to many B', 'A many', 'A many B', 'A one to many B : one', 'A |O--O B']) {
      assert.throws(() => parseMermaid(E(line)), { name: 'MermaidParseError' }, line);
    }
  });

  it('prints them back as written, reading back the same', () => {
    const doc = parseMermaid(E('A one to many B : x\nC MANY optionally to ONE D : y\nE |O--O{ F : z'));
    const back = parseMermaid(toMermaid(doc));
    assert.deepEqual(back.ast, doc.ast);
  });
});
