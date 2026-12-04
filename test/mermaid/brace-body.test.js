//@ts-check
/**
 * A `{ … }` body (a class's members, an entity's attributes) ends at its
 * closing brace, and one the source ends before is refused, as Mermaid
 * refuses it. The closing brace was looked for by cutting the last character
 * off, so the last member of a class read `ba` for `-bar` and the last
 * attribute of an entity lost its `PK`; the search also rescanned the whole
 * body for every line it added, so a body of N lines cost N squared.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';
import { growthRatio } from '../lib/growth.js';

describe('a brace body keeps all of what it holds', function () {
  it('keeps the whole last member of a class, whose unclosed body Mermaid refuses', () => {
    const { ast } = parseMermaid('classDiagram\nclass A {\n  +foo()\n  -bar }');
    assert.deepEqual(ast.classes[0].members, [
      { kind: 'method', visibility: '+', text: 'foo()' },
      { kind: 'attribute', visibility: '-', text: 'bar' },
    ]);
    assert.throws(() => parseMermaid('classDiagram\nclass A {\n  +foo()\n  -bar'), (/** @type {any} */ error) => {
      assert.deepEqual([error.msgid, error.line, error.params], ['mermaid/class/body-unclosed', 2, { name: 'A' }]);
      return true;
    });
  });

  it('keeps the keys of the last attribute of an entity, whose unclosed body Mermaid refuses', () => {
    const { ast } = parseMermaid('erDiagram\nA {\n  string name\n  int id PK }');
    assert.deepEqual(ast.entities[0].attributes, [
      { type: 'string', name: 'name', keys: [] },
      { type: 'int', name: 'id', keys: ['PK'] },
    ]);
    assert.throws(() => parseMermaid('erDiagram\nA {\n  string name\n  int id PK'), (/** @type {any} */ error) => {
      assert.deepEqual([error.msgid, error.line, error.params], ['mermaid/er/block-unclosed', 2, { entity: 'A' }]);
      return true;
    });
  });

  it('still ends a body at its closing brace, mid-line included', () => {
    assert.deepEqual(parseMermaid('classDiagram\nclass A { +x }').ast.classes[0].members,
      [{ kind: 'attribute', visibility: '+', text: 'x' }]);
    assert.deepEqual(parseMermaid('classDiagram\nclass A {\n  +x\n  +y }\nclass B').ast.classes.map((/** @type {any} */ c) => c.name), ['A', 'B']);
  });
});

describe('a brace body is read in linear time', function () {
  const lines = (/** @type {string} */ head, /** @type {string} */ row, tail = '') => (/** @type {number} */ n) => head + '\n' + Array.from({ length: n }, () => row).join('\n') + tail;
  for (const [name, make] of [
    // a body Mermaid refuses unclosed: its `}` closes it after every line
    ['a class body', lines('classDiagram\nclass A {', '  +m()', '\n}')],
    ['an entity body', lines('erDiagram\nA {', '  string a PK', '\n}')],
  ]) {
    it(`${name}: eight times the lines cost far less than sixty-four times`, () => {
      // linear is about 8x and quadratic about 64x: the limit sits near their
      // geometric mean, where neither coverage nor a loaded host reaches it
      const ratio = growthRatio(parseMermaid, make(4000), make(32000), { limit: 24 });
      assert.ok(ratio < 24, `${name}: eight times the lines multiplied the time by ${ratio.toFixed(1)}`);
    });
  }
});
