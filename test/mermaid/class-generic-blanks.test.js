//@ts-check
/**
 * A class generic's blanks as Mermaid reads them: a name's words join (`A B`
 * is `AB`), and its generic keeps its blanks as written (`A~T note~` is `A`
 * of `T note`, `A~ T ~` of ` T `), which `toMermaid` prints in backticks.
 * Each reading here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const C = (/** @type {string} */ body) => `classDiagram\n${body}`;
const generics = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).classes
  .map((/** @type {any} */ c) => [c.name, c.generic ?? null]);

describe('class — a generic keeps its blanks', () => {
  it('reads a generic as written and a name\'s words joined', () => {
    assert.deepEqual(generics(C('class A~T note~\nclass B~List of T~\nclass C~ T ~\nclass D E~T U~\nF~G H~ --> I\nclass J~T,U~')), [
      ['A', 'T note'], ['B', 'List of T'], ['C', ' T '], ['DE', 'T U'], ['F', 'G H'], ['I', null], ['J', 'T,U']]);
  });

  it('prints such a generic in backticks, which reads back', () => {
    const doc = parseMermaid(C('class A~T note~\nA~T note~ --> B\nclass C~ T ~ {\n+x\n}'));
    const text = toMermaid(doc);
    assert.match(text, /^class `A~T note~`$/m);
    assert.deepEqual(parseMermaid(text).ast, doc.ast);
  });
});
