//@ts-check
/**
 * A keyword of Mermaid's class lexer inside a bare class name, as Mermaid
 * reads it: where a later word starts, after a character that ends a word
 * (`A-note`, `énote`, `x._self`), and where the name's generic starts
 * (`A~note~`), the lexer reads that keyword and refuses the name; the name
 * reads in backticks, and `toMermaid` prints it so. Each reading and refusal
 * here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const C = (/** @type {string} */ body) => `classDiagram\n${body}`;
const names = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).classes.map((/** @type {any} */ c) => c.name);

describe('class — a keyword inside a bare name', () => {
  it('refuses one where a later word or the generic starts, naming the spelling that reads', () => {
    for (const [line, name, word] of [['class A-note', 'A-note', 'note'], ['class énote', 'énote', 'note'], ['class x._self', 'x._self', '_self'],
      ['class A.note', 'A.note', 'note'], ['class A-cssClass', 'A-cssClass', 'cssClass'], ['class A~note~', 'A~note~', 'note'], ['class A~href~', 'A~href~', 'href']]) {
      assert.throws(() => parseMermaid(C(line)), (/** @type {any} */ error) => {
        assert.deepEqual([error.msgid, error.params], ['mermaid/class/keyword-inside', { name, word, coded: `\`${name}\`` }], line);
        return true;
      });
    }
  });

  it('reads a word that only holds a keyword, and the name in backticks', () => {
    assert.deepEqual(names(C('class A-notes\nclass A_note\nclass A-NOTE\nclass A-style\nclass B~notes~\nclass D~_self~\nclass `A-note`\nclass `énote`\nclass `E~note~`')),
      ['A-notes', 'A_note', 'A-NOTE', 'A-style', 'B', 'D', 'A-note', 'énote', 'E']);
  });

  it('prints such a name in backticks, which reads back', () => {
    const doc = parseMermaid(C('class `énote`\nclass `x._self`\nclass `B~note~`\n`énote` --> `x._self`'));
    const text = toMermaid(doc);
    assert.match(text, /^`énote` --> `x\._self`$/m);
    assert.match(text, /^class `B~note~`$/m);
    assert.deepEqual(parseMermaid(text).ast, doc.ast);
  });
});
