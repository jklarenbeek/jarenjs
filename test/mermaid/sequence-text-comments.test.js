//@ts-check
/**
 * A sequence diagram's text as Mermaid's lexer reads it: a `#` in a
 * message's, note's, block's or title's text, or in a participant's label,
 * opens a comment to the end of the line (over any `;` after it), where a
 * `#` in a name or an entity code is text; a `link`, `links`, `properties`
 * or `details` line declares the participant it names; and an accessible
 * title or description holds the rest of its line, or of its `{ }` block.
 * Each reading here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const S = (/** @type {string} */ body) => `sequenceDiagram\n${body}`;
/** @param {string} source */
const read = (source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return {
    participants: ast.participants.map((/** @type {any} */ p) => [p.id, p.label]),
    statements: ast.statements.map((/** @type {any} */ s) =>
      s.kind === 'block' ? [s.blockType, s.branches.map((/** @type {any} */ b) => b.label)] : [s.kind, s.text ?? s.actor]),
  };
};

describe('sequence — a `#` in text', () => {
  it('ends a message, note, block, branch or label at a `#` outside an entity code', () => {
    assert.deepEqual(read(S('A->>B: x #y\nA->>B: a#b\nA->>+B:#c\nNote over A: n #m')).statements,
      [['message', 'x'], ['message', 'a'], ['message', ''], ['note', 'n']]);
    assert.deepEqual(read(S('alt x #y\nA->>B: m\nelse z #w\nB->>A: n\nend\nopt #c\nA->>B: o\nend')).statements,
      [['alt', ['x', 'z']], ['opt', ['']]]);
    assert.deepEqual(read(S('participant A as x #y\nactor C as d#e\nparticipant F@{ "type": "database" } as g #h')).participants,
      [['A', 'x'], ['C', 'd'], ['F', 'g']]);
  });

  it('runs the comment over every `;` after it', () => {
    assert.deepEqual(read(S('A->>B: x #c d; B->>A: y')).statements, [['message', 'x']]);
    assert.deepEqual(read(S('title x #c d; A->>B: y')), { participants: [], statements: [] });
  });

  it('keeps a `#` in a name, and an entity code in text', () => {
    assert.deepEqual(read(S('A#b->>B#c: x\nparticipant D #e')).participants, [['A#b', 'A#b'], ['B#c', 'B#c'], ['D #e', 'D #e']]);
    assert.deepEqual(read(S('A->>B: x #59; y\nNote over A: x #c; B->>A: y')).statements,
      [['message', 'x #59; y'], ['note', 'x #c; B->>A: y']]);
  });
});

describe('sequence — toMermaid prints a `#` in text as its code', () => {
  it('reads back as the text it holds, spelled with the code', () => {
    const doc = parseMermaid(S('participant A as x\nA->>B: hi\nNote over A: n\nloop l\nA->>B: m\nend'));
    const ast = /** @type {any} */ (doc.ast);
    ast.participants[0].label = 'x #y';
    ast.statements[0].text = 'a #b c;d #59; e';
    ast.statements[1].text = 'n #m';
    ast.statements[2].branches[0].label = 'l #k';
    const text = toMermaid(doc);
    assert.match(text, /A->>B: a #35;b c#59;d #59; e\n/);
    const back = read(text);
    assert.deepEqual(back.participants[0], ['A', 'x #35;y']);
    assert.deepEqual(back.statements.slice(0, 3), [['message', 'a #35;b c#59;d #59; e'], ['note', 'n #35;m'], ['loop', ['l #35;k']]]);
  });
});

describe('sequence — lines read before any other form', () => {
  it('declares the participant a link, links, properties or details line names', () => {
    assert.deepEqual(read(S('participant B\nlink A: x @ http://a\nLinks C D: {"x":"y"}\nproperties E: {}\ndetails F: {}\nA->>G: m')).participants,
      [['B', 'B'], ['A', 'A'], ['C D', 'C D'], ['E', 'E'], ['F', 'F'], ['G', 'G']]);
  });

  it('declares no participant a link line names with an arrow\'s character, which Mermaid refuses', () => {
    for (const line of ['Details ->> B: x', 'link ->> B: x', 'Properties ->> B: x']) {
      assert.deepEqual(read(S(line)).participants, [], line);
    }
  });

  it('reads a title holding an arrow as a title', () => {
    assert.deepEqual(read(S('title A->>B: x')), { participants: [], statements: [] });
  });

  it('reads an accessible title or description to the end of its line or block', () => {
    const none = { participants: [], statements: [] };
    assert.deepEqual(read(S('accTitle: a; A->>B: x')), none);
    assert.deepEqual(read(S('accDescr: a; A->>B: x')), none);
    assert.deepEqual(read(S('accDescr { a; A->>B: x }')), none);
    assert.deepEqual(read(S('accDescr {\nA->>B: x\n}')), none);
    assert.deepEqual(read(S('accDescr {\na\n}\nA->>B: m')).statements, [['message', 'm']]);
  });
});
