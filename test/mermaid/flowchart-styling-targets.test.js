//@ts-check
/**
 * What a flowchart's `style`, `class`, `classDef` and `linkStyle` statement
 * names, as Mermaid's lexer reads it: a link's run (`--`, `-.`, `->`, `==`,
 * `~~~`) in the id, class or link number is a link there, and the line is
 * refused (`style --> z`, `class a,--b c`), where a statement on the id
 * `-->` was read; a lone `-` is an id's character, and a style's value keeps
 * what this reader paints (`var(--c)`). Each refusal and reading here was
 * checked against Mermaid 11, but the `var(--c)` value, which Mermaid
 * refuses and this reader paints.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const F = (/** @type {string} */ body) => `flowchart TD\na --> b\n${body}`;

describe('flowchart — what a styling statement names', () => {
  it('refuses a link where the id, class or link number stands', () => {
    for (const [line, word, target] of [
      ['style --> z', 'style', '-->'], ['class --> z', 'class', '-->'], ['classDef --> z', 'classDef', '-->'],
      ['linkStyle --> z', 'linkStyle', '-->'], ['style -- x --> z', 'style', '--'], ['style ==> z', 'style', '==>'],
      ['style -.-> z', 'style', '-.->'], ['style ~~~ z', 'style', '~~~'], ['style ->a fill:red', 'style', '->a'],
      ['style a-- fill:red', 'style', 'a--'], ['class a,--b c', 'class', 'a,--b'], ['linkStyle --a stroke:red', 'linkStyle', '--a'],
    ]) {
      assert.throws(() => parseMermaid(F(line)), (/** @type {any} */ error) => {
        assert.deepEqual([error.msgid, error.line, error.params], ['mermaid/flowchart/link-in-statement', 3, { word, target }], line);
        return true;
      });
    }
  });

  it('reads an id that holds a lone `-`, and a value this reader paints', () => {
    const ast = /** @type {any} */ (parseMermaid(F('style -a fill:red\nclass -a c\nclassDef -a fill:red\nlinkStyle 0 stroke:red\nstyle b fill:var(--c)')).ast);
    assert.deepEqual(ast.styles, [{ node: '-a', styles: 'fill:red' }, { node: 'b', styles: 'fill:var(--c)' }]);
    assert.deepEqual(ast.classes, [{ node: '-a', name: 'c' }]);
  });
});
