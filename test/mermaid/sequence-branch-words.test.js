//@ts-check
/**
 * A sequence block's branch words as Mermaid's grammar reads them: `else`
 * opens a branch of an `alt`, `and` of a `par`, `option` of a `critical`, and
 * each is refused in any other block (`else` in a `loop`), naming the word
 * and the block, where it was read as a branch. Each reading and refusal here
 * was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const block = (/** @type {string} */ open, /** @type {string} */ word) => `sequenceDiagram\n${open} x\nA->>B: m\n${word} y\nB->>A: n\nend`;

describe('sequence — a block\'s branch words', () => {
  it('reads each in its own block', () => {
    for (const [open, word] of [['alt', 'else'], ['par', 'and'], ['critical', 'option']]) {
      const ast = /** @type {any} */ (parseMermaid(block(open, word)).ast);
      assert.deepEqual(ast.statements[0].branches.map((/** @type {any} */ b) => b.label), ['x', 'y'], open);
    }
  });

  it('refuses one in any other block', () => {
    for (const open of ['loop', 'alt', 'opt', 'par', 'critical', 'break']) {
      for (const word of ['else', 'and', 'option']) {
        if ({ alt: 'else', par: 'and', critical: 'option' }[open] === word) continue;
        assert.throws(() => parseMermaid(block(open, word)), (/** @type {any} */ error) => {
          assert.deepEqual([error.msgid, error.params], ['mermaid/sequence/branch', { word, block: open }], `${open}/${word}`);
          return true;
        });
      }
    }
  });
});
