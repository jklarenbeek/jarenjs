//@ts-check
/**
 * A flowchart chain of nodes reads on across lines, as Mermaid reads it: a
 * line that opens with a link goes on from the last node group of the chain
 * that ended the line before it (blank and comment lines between), and a
 * link that ends a line links to the next line's first node. A line that
 * opens with a link where no chain ended the line before (none, a `;` after
 * it, a keyword line, a subgraph's `end`) is refused, and so is a link with a
 * `|…|` label at a line's end. Each reading and each refusal here was checked
 * against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
const links = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).edges
  .map((/** @type {any} */ e) => [e.from, e.to, e.stroke, e.head, e.tail, e.label]);

/**
 * @param {string} source
 * @param {string} msgid
 */
function refuses(source, msgid) {
  assert.throws(() => parseMermaid(source), (/** @type {any} */ error) => {
    assert.equal(error.name, 'MermaidParseError', source);
    assert.equal(error.msgid, msgid, source);
    return true;
  });
}

describe('flowchart — a chain of nodes across lines', () => {
  it('goes on from the line before with a line that opens with a link', () => {
    assert.deepEqual(links(F('A --> B\n--> C')), [['A', 'B', 'solid', 'arrow', 'none', null], ['B', 'C', 'solid', 'arrow', 'none', null]]);
    assert.deepEqual(links(F('A\n  --> B\n  --> C --> D')).map((l) => l.slice(0, 2)), [['A', 'B'], ['B', 'C'], ['C', 'D']]);
    assert.deepEqual(links(F('A --> B\n\n%% c\n==> C')).map((l) => l.slice(0, 3)), [['A', 'B', 'solid'], ['B', 'C', 'thick']]);
    assert.deepEqual(links(F('A --> B\n-->|x| C\n-- y --> D')).map((l) => [l[0], l[1], l[5]]), [['A', 'B', null], ['B', 'C', 'x'], ['C', 'D', 'y']]);
    assert.deepEqual(links(F('A & B\n--> C & D')).map((l) => l.slice(0, 2)), [['A', 'C'], ['A', 'D'], ['B', 'C'], ['B', 'D']]);
    assert.deepEqual(links(F('A[x]:::c\n--> B')).map((l) => l.slice(0, 2)), [['A', 'B']]);
    assert.deepEqual(links(F('A --> B; C\n--> D')).map((l) => l.slice(0, 2)), [['A', 'B'], ['C', 'D']]);
  });

  it('reads a link\'s tail mark at the line\'s start as the link\'s', () => {
    assert.deepEqual(links(F('A --> B\no--o C\nx--x D')).map((l) => l.slice(0, 5)),
      [['A', 'B', 'solid', 'arrow', 'none'], ['B', 'C', 'solid', 'circle', 'circle'], ['C', 'D', 'solid', 'cross', 'cross']]);
  });

  it('links a link that ends a line to the next line\'s first node', () => {
    assert.deepEqual(links(F('A -->\nB')).map((l) => l.slice(0, 2)), [['A', 'B']]);
    assert.deepEqual(links(F('A ==>\n\n%% c\nB --> C')).map((l) => l.slice(0, 3)), [['A', 'B', 'thick'], ['B', 'C', 'solid']]);
    assert.deepEqual(links(F('A -- text -->\nB')).map((l) => [l[0], l[1], l[5]]), [['A', 'B', 'text']]);
    assert.deepEqual(links(F('A ~~~\nB\nA --o\nC')).map((l) => l.slice(0, 2)), [['A', 'B'], ['A', 'C']]);
  });

  it('refuses a line that opens with a link where no chain ended the line before', () => {
    for (const body of ['--> C', 'A --> B;\n--> C', 'style A fill:#f00\n--> B', 'click A "u"\n--> B', 'subgraph s\nA\nend\n--> C', 'A\naccTitle: x\n--> B']) {
      refuses(F(body), 'mermaid/flowchart/link-first');
    }
  });

  it('refuses a link that ends a line with no node after it, or with a `|…|` label', () => {
    for (const body of ['A -->', 'A -->;\nB', 'A -->\n--> B', 'A -->|x|\nB', 'A --> |x|\nB', 'subgraph s\nA -->\nend', 'A -->\naccTitle: x\nB']) {
      refuses(F(body), 'mermaid/flowchart/expected-node');
    }
  });
});
