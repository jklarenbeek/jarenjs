//@ts-check
/**
 * An ER entity's block as Mermaid reads it: a run of attributes over its
 * lines, each a type and a name, then any keys joined by commas (in any
 * case, kept as written), then a quoted comment; a block holding anything
 * else, and a block no `}` closes, are refused. Each reading and refusal
 * here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const E = (/** @type {string} */ body) => `erDiagram\n${body}`;
const attributes = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).entities[0].attributes
  .map((/** @type {any} */ a) => [a.type, a.name, a.keys, a.comment ?? null]);

describe('ER — an entity\'s block', () => {
  it('reads its attributes as a run over its lines', () => {
    assert.deepEqual(attributes(E('a {\nstring x, string y\nint z\nPK\n"c"\nList~int~ *w PK,fk , Uk\nstring v"d"\n%% c\n}')), [
      ['string', 'x,', [], null], ['string', 'y', [], null], ['int', 'z', ['PK'], 'c'], ['List~int~', '*w', ['PK', 'fk', 'Uk'], null],
      ['string', 'v', [], 'd']]);
    assert.deepEqual(attributes(E('a{string x, int y}')), [['string', 'x,', [], null], ['int', 'y', [], null]]);
  });

  it('refuses a block holding what is no attribute', () => {
    for (const block of ['a{b}', 'a { b }', 'a {\nstring\n}', 'a {\nx y z\n}', 'a {\nstring x "c" PK\n}', 'a {\nstring x PK FK\n}',
      'a {\nstring x PK,\n}', 'a {\nstring "x"\n}', 'a {\n1string x\n}', 'a {\nstring x; int y\n}', 'a {\npk x\n}', 'a {\nstring [x]\n}']) {
      assert.throws(() => parseMermaid(E(block)), (/** @type {any} */ error) => {
        assert.deepEqual([error.msgid, error.params], ['mermaid/er/attribute', { entity: 'a' }], block);
        return true;
      });
    }
  });

  it('refuses a block no `}` closes, on the line it opens', () => {
    for (const source of ['a{', 'a {', 'b\na{\nstring x']) {
      assert.throws(() => parseMermaid(E(source)), (/** @type {any} */ error) => {
        assert.deepEqual([error.msgid, error.params], ['mermaid/er/block-unclosed', { entity: 'a' }], source);
        assert.equal(error.line, source.split('\n').length === 3 ? 3 : 2, source);
        return true;
      });
    }
  });
});
