//@ts-check
/**
 * A state's name on a line of its own, as Mermaid's lexer reads it: no blank,
 * `:`, `-` or `{` in it, as in a transition; a line no form reads, opening
 * with no keyword, is refused where it was dropped without a word. Each
 * reading and each refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const S = (/** @type {string} */ body) => `stateDiagram-v2\n${body}`;
const states = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).states.map((/** @type {any} */ s) => s.id);

describe('state — a name on a line of its own', () => {
  it('reads a name with no blank, `:`, `-` or `{`, and several names on one line', () => {
    assert.deepEqual(states(S('a.b\na}\nt:x\nb c')), ['a.b', 'a}', 't', 'b', 'c']);
  });

  it('refuses a name holding a `-` or a `{`, and a line no form reads', () => {
    for (const line of ['run-a', 'a-', '-a', 'a--b', 'a - b', 'a{b', 'a{', 'a{b}', 'a{b : c', 'run-a: x', 'a-b : x']) {
      assert.throws(() => parseMermaid(S(line)), (/** @type {any} */ error) => {
        assert.equal(error.msgid, 'mermaid/state/statement', line);
        assert.deepEqual(error.params, { line }, line);
        return true;
      });
    }
  });

  it('still reads such a name after `state`, and declares it through `state "…" as`', () => {
    assert.deepEqual(states(S('state run-a\nstate "a-b" as a_b')), ['a_b']);
  });

  it('still reads a line that opens with a keyword as that keyword\'s', () => {
    assert.deepEqual(states(S('direction LR\nhide empty description\nscale 350 width\na --> b')), ['a', 'b']);
  });
});
