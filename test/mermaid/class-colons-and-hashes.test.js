//@ts-check
/**
 * A `:` and a `#` where a class diagram holds them, as Mermaid's lexer reads
 * them: a class statement's head takes no `:` outside a backtick name, a
 * quoted label or a `:::style` (`class A : x`), a `Name : member` line takes
 * one, after the name (`A : +x:int`, `A : "x:y"` are refused), and a member
 * in a body keeps its own; a bare name takes no `#` outside a generic
 * (`class A#x`, `A#B --> C`), backticks spelling it. Each refusal and
 * reading here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const C = (/** @type {string} */ body) => `classDiagram\n${body}`;
/**
 * @param {string} source
 * @param {string} msgid
 */
const refuses = (source, msgid) => assert.throws(() => parseMermaid(source), { name: 'MermaidParseError', msgid }, source);
const classes = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).classes
  .map((/** @type {any} */ c) => [c.name, c.members.map((/** @type {any} */ m) => m.text)]);

describe('class — a `:` and a `#` as Mermaid reads them', () => {
  it('refuses a `:` a class statement or a member line does not take', () => {
    for (const line of ['class A : x', 'class A:x', 'class A : x {\n+y\n}', 'A : +x:int', 'A : x::y', 'A : "x:y"', 'A : +x : int']) {
      refuses(C(line), 'mermaid/class/colon');
    }
  });

  it('reads one in a label, a backtick name, a style, a body or a code', () => {
    assert.deepEqual(classes(C('class A["a:b"]\nclass `b:c`\nclass D:::k\nclass E {\n+x:int\n}\nF : x#58;int\n`g:h` : y')),
      [['A', []], ['b:c', []], ['D', []], ['E', ['x:int']], ['F', ['x#58;int']], ['g:h', ['y']]]);
  });

  it('refuses a `#` in a bare name, and reads it in backticks or a generic', () => {
    for (const line of ['class A#x', 'class #A', 'A#B --> C', 'A --> B#x', 'A#x : y', 'A#x~T~ --> B']) refuses(C(line), 'mermaid/class/hash-name');
    assert.deepEqual(classes(C('class `A#x`\n`B#y` --> C\nD~T#x~ --> C\nE : x#y')), [['A#x', []], ['B#y', []], ['C', []], ['D', []], ['E', ['x#y']]]);
  });

  it('prints a member line\'s `:` as its code, which reads back', () => {
    const doc = parseMermaid(C('class A {\n+x:int\n}'));
    /** @type {any} */ (doc.ast).classes[0].members[0].text = 'a}b:c';
    const text = toMermaid(doc);
    assert.match(text, /^A : \+a}b#58;c$/m);
    assert.deepEqual(classes(text), [['A', ['a}b#58;c']]]);
  });
});
