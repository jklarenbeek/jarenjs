//@ts-check
/**
 * A flowchart id's letters past ASCII as Mermaid's lexer reads them: the
 * letters of its own table (`MERMAID_LETTERS`), an older Unicode's, so a
 * letter newer than the table is refused (`ՠ`, U+0560) and U+1885 and U+1886
 * read; the printer aliases an id holding a newer letter, and the
 * `flowchart-to-dag` stylesheet holds the same table. A statement that opens
 * with what no id holds is refused, where it read nothing. Each reading and
 * refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';
import { MERMAID_LETTERS } from '../../components/mermaid/src/mermaid-letters.js';

const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
const ids = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).nodes.map((/** @type {any} */ n) => n.id);

describe('flowchart — an id\'s letters as Mermaid\'s table holds them', () => {
  it('reads the table\'s letters and refuses a newer one', () => {
    assert.deepEqual(ids(F('é --> b\naᢅ\nᢆ\néè --> 中')), ['é', 'b', 'aᢅ', 'ᢆ', 'éè', '中']);
    for (const [body, msgid] of [['ՠ --> b', 'no-node'], ['ࡠ --> b', 'no-node'], ['xՠ', 'expected-link'], ['a --> ՠ', 'expected-node']]) {
      assert.throws(() => parseMermaid(F(body)), { name: 'MermaidParseError', msgid: `mermaid/flowchart/${msgid}` }, body);
    }
  });

  it('refuses a statement that opens with what no id holds, naming the character', () => {
    for (const c of ['→', '٣', '×', '@', '{', '^', '|', '<', '(', '~', '=', '¿', '€', '"']) {
      assert.throws(() => parseMermaid(F(`${c}a --> b`)), (/** @type {any} */ error) => {
        assert.deepEqual([error.msgid, error.params], ['mermaid/flowchart/no-node', { char: c }], c);
        return true;
      });
    }
  });

  it('prints an id holding a newer letter by an alias, which reads back by its name', () => {
    const doc = parseMermaid(F('x --> y'));
    const ast = /** @type {any} */ (doc.ast);
    Object.assign(ast.nodes[0], { id: 'aՠ', label: 'aՠ' });
    ast.edges[0].from = 'aՠ';
    const text = toMermaid(doc);
    assert.deepEqual(/** @type {any} */ (parseMermaid(text).ast).nodes.map((/** @type {any} */ n) => [n.id, n.label]), [['a_', 'aՠ'], ['y', 'y']]);
  });

  it('holds the same table in the flowchart-to-dag stylesheet', () => {
    const letters = MERMAID_LETTERS.replace(/\\u([0-9A-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const sheet = readFileSync(new URL('../../components/mermaid/stylesheets/flowchart-to-dag.jslt.json', import.meta.url), 'utf8');
    const patterns = JSON.stringify(JSON.parse(sheet)).split(letters).length - 1;
    assert.equal(patterns, 3);
  });
});
