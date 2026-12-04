//@ts-check
/**
 * A statement's word where a class diagram's relation or member line names a
 * class, as Mermaid's lexer reads it: `direction`, `accTitle` and `accDescr`
 * name a class there (`direction --> B`, `direction : x`); `note`, `link`,
 * `callback`, `cssClass`, `click`, `style`, `classDef` and `namespace` are
 * refused, backticks spelling them (`` `style` --> B ``), though a class
 * statement takes `style`, `classDef` and `namespace` as names (`class
 * style`); and a name that opens with `class` is a member line's
 * (`classA : x`). Each reading and refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const C = (/** @type {string} */ body) => `classDiagram\n${body}`;
const read = (/** @type {string} */ source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return {
    classes: ast.classes.map((/** @type {any} */ c) => [c.name, c.members.map((/** @type {any} */ m) => m.text)]),
    relations: ast.relations.map((/** @type {any} */ r) => [r.from, r.to, r.label]),
  };
};

describe('class — a statement\'s word where a class is named', () => {
  it('reads direction, accTitle and accDescr as names before a relation or a member', () => {
    assert.deepEqual(read(C('E <-- direction\ndirection <.. F')).classes.map((/** @type {any} */ c) => c[0]), ['E', 'direction', 'F']);
    assert.deepEqual(read(C('direction <-- G')).classes.map((/** @type {any} */ c) => c[0]), ['direction', 'G']);
    assert.deepEqual(read(C('direction --> B : x\ndirection : y\nC <|-- direction\naccTitle --> D\naccDescr --> D\nclassA : z')), {
      classes: [['direction', ['y']], ['B', []], ['C', []], ['accTitle', []], ['D', []], ['accDescr', []], ['classA', ['z']]],
      relations: [['direction', 'B', 'x'], ['C', 'direction', null], ['accTitle', 'D', null], ['accDescr', 'D', null]],
    });
  });

  it('refuses the other statements\' words there, as Mermaid refuses them', () => {
    for (const line of ['note --> B', 'note <-- B', 'link --> B', 'callback --> B', 'cssClass --> B', 'style --> B', 'classDef --> B',
      'namespace --> B', 'note : x', 'style : x', 'classDef : x', 'note "1" --> B', 'B --> style', 'B --> namespace']) {
      assert.throws(() => parseMermaid(C(line)), { name: 'MermaidParseError', msgid: 'mermaid/class/backtick-lead' }, line);
    }
  });

  it('keeps the statements, and a class statement\'s name', () => {
    assert.deepEqual(read(C('direction TB\nclass A\nnote for A "a --> b"\nstyle A fill:#f00\nclassDef k fill:#f00\nclass style')),
      { classes: [['A', []], ['style', []]], relations: [] });
  });

  it('prints such a name in backticks where a relation or a member line names it', () => {
    const doc = parseMermaid(C('`style` --> B : x\n`classDef` : y\nclass namespace\nN --> `namespace`'));
    const text = toMermaid(doc);
    assert.match(text, /^`style` --> B : x$/m);
    assert.match(text, /^N --> `namespace`$/m);
    assert.deepEqual(parseMermaid(text).ast, doc.ast);
  });
});
