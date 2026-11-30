//@ts-check
/**
 * Lines Mermaid refuses that this reader read, now refused as Mermaid
 * refuses them, and the lines beside each that Mermaid reads, still read as
 * it reads them: an inline link label that no link of its kind ends (on its
 * line or a later one); an ER label, entity name or name-line word that
 * opens with a keyword or a number of Mermaid's ER lexer, and an ER name
 * holding a bracket; a bare class name that opens with a keyword of the
 * class lexer or holds an entity code; a class relation label holding a
 * `:`; a class annotation after a `:::style`; a `;` in a sequence `title`,
 * `link`, `links`, `properties` or `details` line before what is no
 * statement. Then what `toMermaid` prints for each such tree. Each reading
 * and each refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid, toMermaid } from '@jarenjs/mermaid';

const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
const E = (/** @type {string} */ body) => `erDiagram\n${body}`;
const C = (/** @type {string} */ body) => `classDiagram\n${body}`;
const S = (/** @type {string} */ body) => `sequenceDiagram\n${body}`;
const ast = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast);

/** Edges as [from, to, label, stroke, head, tail]. */
const edges = (/** @type {string} */ source) => ast(source).edges
  .map((/** @type {any} */ e) => [e.from, e.to, e.label, e.stroke, e.head, e.tail]);
/** Entities as [name, alias], relationships as [left, right, label]. */
const er = (/** @type {string} */ source) => {
  const a = ast(source);
  return {
    entities: a.entities.map((/** @type {any} */ e) => [e.name, e.alias ?? null]),
    relationships: a.relationships.map((/** @type {any} */ r) => [r.left, r.right, r.label]),
  };
};
/** Class names, and relations as [from, to, label]. */
const cls = (/** @type {string} */ source) => {
  const a = ast(source);
  return {
    classes: a.classes.map((/** @type {any} */ c) => c.name),
    relations: a.relations.map((/** @type {any} */ r) => [r.from, r.to, r.label]),
  };
};
/** Sequence statements as [kind, text]. */
const statements = (/** @type {string} */ source) => ast(source).statements
  .map((/** @type {any} */ s) => [s.kind, s.text ?? s.actor ?? null]);

/**
 * @param {string} source
 * @param {string} msgid
 * @param {number} line
 * @param {object} params
 */
function refuses(source, msgid, line, params) {
  assert.throws(() => parseMermaid(source), (/** @type {any} */ error) => {
    assert.equal(error.name, 'MermaidParseError', source);
    assert.deepEqual([error.msgid, error.line, error.params], [msgid, line, params], source);
    return true;
  });
}

describe('flowchart — an inline link label no link of its kind ends', () => {
  it('is refused, as Mermaid refuses it: what follows the node is no link', () => {
    const link = (/** @type {string} */ body, /** @type {string} */ rest, line = 2) =>
      refuses(F(body), 'mermaid/flowchart/expected-link', line, { rest });
    link('A -- a ==> B', '-- a ==> B');
    link('A -- a -.-> B', '-- a -.-> B');
    link('A == a --> B', '== a --> B');
    link('A -. a ==> B', '-. a ==> B');
    link('A -- B', '-- B');
    link('A == B', '== B');
    link('A -. B', '-. B');
    link('A --B', '--B');
    link('A--a==>B', '--a==>B');
    link('A==a-->B', '==a-->B');
    link('A-.a-->B', '-.a-->B');
    link('A -- "a" ==> B', '-- "a" ==> B');
    link('A == "a" --> B', '== "a" --> B');
    link('A -- |x| B', '-- |x| B');
    link('A--|x|B', '--|x|B');
    link('A <-- B', '<-- B');
    link('A <-- a ==> B', '<-- a ==> B');
    link('A -.x B', '-.x B');
    link('A[x] -- a ==> B[y]', '-- a ==> B[y]');
    link('A & B -- a ==> C', '-- a ==> C');
    link('A -- a --> B -- b ==> C', '-- b ==> C');
    link('A e1@-- a ==> B', '-- a ==> B');
    link('A -- a', '-- a');
    // no later line ends it either
    link('A -- a\nC', '-- a');
    link('A --> B\nC -- c', '-- c', 3);
  });

  it('still reads where a link of its kind ends it, on its line, as Mermaid reads it', () => {
    assert.deepEqual(edges(F('A -- a --> B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A == a ==> B')), [['A', 'B', 'a', 'thick', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -. a .-> B')), [['A', 'B', 'a', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A --- B')), [['A', 'B', null, 'solid', 'none', 'none']]);
    assert.deepEqual(edges(F('A -- a --- B')), [['A', 'B', 'a', 'solid', 'none', 'none']]);
    assert.deepEqual(edges(F('A == a === B')), [['A', 'B', 'a', 'thick', 'none', 'none']]);
    assert.deepEqual(edges(F('A -. a -.- B')), [['A', 'B', 'a', 'dotted', 'none', 'none']]);
    assert.deepEqual(edges(F('A--a-->B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A==a==>B')), [['A', 'B', 'a', 'thick', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A-.a.->B')), [['A', 'B', 'a', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- "a" --> B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- "a" b --> B')), [['A', 'B', 'a b', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a ==> b --> B')), [['A', 'B', 'a ==> b', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a; B --> C')), [['A', 'C', 'a; B', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A <-- a --> B')), [['A', 'B', 'a', 'solid', 'arrow', 'arrow']]);
    assert.deepEqual(edges(F('A -- a --x B')), [['A', 'B', 'a', 'solid', 'cross', 'none']]);
    assert.deepEqual(edges(F('A e1@-- a --> B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a --> B & C')), [['A', 'B', 'a', 'solid', 'arrow', 'none'], ['A', 'C', 'a', 'solid', 'arrow', 'none']]);
    // a run in a node's metadata, a shape or a string is no link
    assert.deepEqual(edges(F('A@{ shape: rect, label: a -- b }\nC --> D')), [['C', 'D', null, 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A@{ shape: rect, label: a == b }\nC ==> D')), [['C', 'D', null, 'thick', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A@{ shape: rect, label: a -- b }; C --> D')), [['C', 'D', null, 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A[a -- b]\nC --> D')), [['C', 'D', null, 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('click A "a -- b"\nC --> D')), [['C', 'D', null, 'solid', 'arrow', 'none']]);
  });

  it('still reads a plain link of every kind, as Mermaid reads it', () => {
    assert.deepEqual(edges(F('A --> B')), [['A', 'B', null, 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A ==> B')), [['A', 'B', null, 'thick', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -.-> B')), [['A', 'B', null, 'dotted', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A ==x B')), [['A', 'B', null, 'thick', 'cross', 'none']]);
    assert.deepEqual(edges(F('A--oB')), [['A', 'B', null, 'solid', 'circle', 'none']]);
    assert.deepEqual(edges(F('A o--o B')), [['A', 'B', null, 'solid', 'circle', 'circle']]);
    assert.deepEqual(edges(F('A <--> B')), [['A', 'B', null, 'solid', 'arrow', 'arrow']]);
    assert.deepEqual(edges(F('A .- B')), [['A', 'B', null, 'dotted', 'none', 'none']]);
    assert.deepEqual(edges(F('A -..- B')), [['A', 'B', null, 'dotted', 'none', 'none']]);
    assert.deepEqual(edges(F('A -->|a| B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A ---|a| B')), [['A', 'B', 'a', 'solid', 'none', 'none']]);
    assert.deepEqual(edges(F('A ~~~ B')), [['A', 'B', null, 'invisible', 'none', 'none']]);
  });

  it('runs on to the line whose link of its kind ends it, as Mermaid reads it', () => {
    assert.deepEqual(edges(F('A -- a\n--> B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a\n--x B')), [['A', 'B', 'a', 'solid', 'cross', 'none']]);
    assert.deepEqual(edges(F('A == a\n==> B')), [['A', 'B', 'a', 'thick', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -. a\n.-> B')), [['A', 'B', 'a', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a\n\n--> B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a\n%% c\n--> B')), [['A', 'B', 'a', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a\nB --> C')), [['A', 'C', 'a\nB', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- B\nB --> C')), [['A', 'C', 'B\nB', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a; b\n--> C')), [['A', 'C', 'a; b', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a\n--> B -- b\n--> C')), [['A', 'B', 'a', 'solid', 'arrow', 'none'], ['B', 'C', 'b', 'solid', 'arrow', 'none']]);
    assert.deepEqual(edges(F('A -- a\n--> B\nC --> D')), [['A', 'B', 'a', 'solid', 'arrow', 'none'], ['C', 'D', null, 'solid', 'arrow', 'none']]);
    // a run that ends no link of its kind on the later line is refused there, as Mermaid refuses it
    refuses(F('A -- a\nB -- b\n--> C'), 'mermaid/flowchart/link-in-link-label', 2, { from: 'A', run: '--' });
  });

  it('prints a link with no head mark as Mermaid reads it, every run long enough to be a link', () => {
    const doc = parseMermaid(F('A --- B\nC === D'));
    const tree = /** @type {any} */ (doc.ast);
    for (const e of tree.edges) e.length = 1;
    assert.equal(toMermaid(doc).split('\n').slice(5, 7).join('\n'), 'A --- B\nC === D');
    assert.deepEqual(edges(toMermaid(doc)), [['A', 'B', null, 'solid', 'none', 'none'], ['C', 'D', null, 'thick', 'none', 'none']]);
    for (const e of tree.edges) e.length = 2;
    assert.deepEqual(edges(toMermaid(doc)), [['A', 'B', null, 'solid', 'none', 'none'], ['C', 'D', null, 'thick', 'none', 'none']]);
  });
});

describe('erDiagram — a word Mermaid\'s ER lexer reads as a keyword or a number', () => {
  const rel = (/** @type {string} */ body, line = 2, /** @type {string} */ text = body) =>
    refuses(E(body), 'mermaid/er/relationship', line, { line: text });

  it('is refused as a relationship\'s label, as Mermaid refuses it', () => {
    for (const label of ['one', 'to', 'many', 'One', 'ONE', 'TO', '2nd', '2', '1', '1.5', '1x', 'class', 'style', 'classDef',
      'erDiagram', 'u.x', '--x', '..x', '.-x', '-.x', 'one-x', 'to-x', 'oneé', 'only one', 'zero or more', 'optionally to']) {
      rel(`A ||--o{ B : ${label}`);
    }
  });

  it('is refused after a label, as the statement the rest of the line opens, as Mermaid refuses it', () => {
    rel('A ||--o{ B : places many');
    rel('A ||--o{ B : places to');
    rel('A ||--o{ B : x one');
    rel('A ||--o{ B : x u.y');
  });

  it('is refused as an entity name, as Mermaid refuses it', () => {
    rel('one ||--o{ B : x');
    rel('to ||--o{ B : x');
    rel('A ||--o{ one : x');
    rel('A ||--o{ Many : x');
    rel('A ||--o{ 2nd : x');
    rel('A ||--o{ 1x : x');
    rel('A ||--o{ 2.5x : x');
    for (const name of ['one', 'many', 'to', 'Class', 'class', 'style', 'u.x', 'u-x', '--x', 'one or']) rel(name);
    rel('A one');
    rel('A many B');
    rel('zero or more');
    rel('one {\n string x\n}', 2, 'one {');
    for (const body of ['class-room', 'style-guide', 'to-do', 'class-room ||--o{ B : x', 'A ||--o{ to-do : x', 'A to-do']) rel(body);
    rel('A ||--o{ B : x\nmany', 3, 'many');
  });

  it('reads the words beside them, and quoted ones, as Mermaid reads them', () => {
    for (const label of ['zero', 'only', 'or', 'u', 'ux', 'optionally', 'onex', 'ones', 'tomany', 'one_x', 'many_x', 'x2', '.x', '-x', '*x', '_x', 'é']) {
      assert.deepEqual(er(E(`A ||--o{ B : ${label}`)).relationships, [['A', 'B', label]], label);
    }
    for (const label of ['one', 'to', '2nd', 'a(b)']) {
      assert.deepEqual(er(E(`A ||--o{ B : "${label}"`)).relationships, [['A', 'B', label]], label);
    }
    assert.deepEqual(er(E('A ||--o{ B : places C')).entities, [['A', null], ['B', null], ['C', null]]);
    assert.deepEqual(er(E('A ||--o{ B : places 2')).entities, [['A', null], ['B', null], ['2', null]]);
    assert.deepEqual(er(E('"one" ||--o{ B : x')).relationships, [['one', 'B', 'x']]);
    assert.deepEqual(er(E('A ||--o{ "2nd" : x')).relationships, [['A', '2nd', 'x']]);
    assert.deepEqual(er(E('toy ||--o{ B : x')).relationships, [['toy', 'B', 'x']]);
    assert.deepEqual(er(E('A ||--o{ manyx : x')).relationships, [['A', 'manyx', 'x']]);
    assert.deepEqual(er(E('one_x ||--o{ B : x')).relationships, [['one_x', 'B', 'x']]);
    assert.deepEqual(er(E('2 ||--o{ B : x')).relationships, [['2', 'B', 'x']]);
    assert.deepEqual(er(E('A ||--o{ 2 : x')).relationships, [['A', '2', 'x']]);
    assert.deepEqual(er(E('A ||--o{ 1 : x')).relationships, [['A', '1', 'x']]);
    assert.deepEqual(er(E('A ||--o{ 1.5 : x')).relationships, [['A', '1.5', 'x']]);
    assert.deepEqual(er(E('A only one to zero or more B : x')).relationships, [['A', 'B', 'x']]);
    assert.deepEqual(er(E('CAR 1 to zero or more NAMED-DRIVER : allows')).relationships, [['CAR', 'NAMED-DRIVER', 'allows']]);
    for (const name of ['onex', 'classy', 'styles', 'zero', 'only', 'optionally', 'u', '2', '1.5', '-x', '.x', '*x', 'x.']) {
      assert.deepEqual(er(E(name)).entities, [[name, null]], name);
    }
    assert.deepEqual(er(E('zero or')).entities, [['zero', null], ['or', null]]);
    assert.deepEqual(er(E('A ||--o{ B : x\nclass A c\nstyle A fill:#f00')).entities, [['A', null], ['B', null]]);
    // a statement may follow a label on its line, as Mermaid reads it
    for (const rest of ['class A c', 'style A fill:#f00', 'classDef c fill:#f00']) {
      assert.deepEqual(er(E(`A ||--o{ B : x ${rest}`)), { entities: [['A', null], ['B', null]], relationships: [['A', 'B', 'x']] }, rest);
    }
  });
});

describe('erDiagram — a name holding a bracket', () => {
  const rel = (/** @type {string} */ body, line = 2, /** @type {string} */ text = body) =>
    refuses(E(body), 'mermaid/er/relationship', line, { line: text });

  it('is refused, as Mermaid refuses it', () => {
    for (const body of ['a(b)', 'a)', '(a)', 'a(', 'a]b', 'a(b)[c]', 'a[b(c)]', 'a(b) ||--o{ B : x', 'A ||--o{ b(c) : x',
      'a[b] ||--o{ B : x', 'A ||--o{ a[b] : x', 'a[b] ||--o{ c[d] : x', 'a b(c)', 'a(b) c', '"a"(b)']) {
      rel(body);
    }
    rel('a(b) {\n string x\n}', 2, 'a(b) {');
    rel('A ||--o{ B : x\na(b)', 3, 'a(b)');
    // the statement the rest of a relationship's line opens is refused as that statement
    rel('A ||--o{ B : x o(O)', 2, 'o(O)');
  });

  it('reads an alias and a quoted name, as Mermaid reads them', () => {
    assert.deepEqual(er(E('a[b]')).entities, [['a', 'b']]);
    assert.deepEqual(er(E('a["b c"]')).entities, [['a', 'b c']]);
    assert.deepEqual(er(E('a["b(c)"]')).entities, [['a', 'b(c)']]);
    assert.deepEqual(er(E('"a"[b]')).entities, [['a', 'b']]);
    assert.deepEqual(er(E('a[b] {\n string x\n}')).entities, [['a', 'b']]);
    assert.deepEqual(er(E('"a(b)" ||--o{ B : x')).relationships, [['a(b)', 'B', 'x']]);
    assert.deepEqual(er(E('A ||--o{ B : x o[O]')).entities.at(-1), ['o', 'O']);
    assert.deepEqual(er(E('A ||--o{ B : "a(b)"')).relationships, [['A', 'B', 'a(b)']]);
    assert.deepEqual(er(E('A many(0)--many(1) B : x')).relationships, [['A', 'B', 'x']]);
  });
});

describe('erDiagram — what toMermaid prints for a name or label Mermaid reads only quoted', () => {
  it('quotes it, so it reads back, here and in Mermaid', () => {
    const doc = parseMermaid(E('A ||--o{ B : x'));
    const tree = /** @type {any} */ (doc.ast);
    for (const [name, label] of [['one', 'one'], ['to', 'to'], ['2nd', '2nd'], ['1', '1'], ['a(b)', 'a(b)'], ['Many', '--x'], ['a]b', 'u.x'], ['a,b', 'x y'], ['a:b', '1.5']]) {
      tree.entities = [{ name, attributes: [] }, { name: 'B', attributes: [] }];
      tree.relationships = [{ left: name, right: 'B', leftCard: '||', rightCard: 'o{', identifying: true, label }];
      const printed = toMermaid(doc);
      const escaped = (/** @type {string} */ text) => text.replace(/[.()[\]]/g, '\\$&');
      assert.match(printed, new RegExp(`^"${escaped(name)}" \\|\\|--o\\{ B : "${escaped(label)}"$`, 'm'), printed);
      assert.deepEqual(er(printed), { entities: [[name, null], ['B', null]], relationships: [[name, 'B', label]] }, printed);
    }
    tree.entities = [{ name: 'a', alias: 'b(c)', attributes: [] }];
    tree.relationships = [];
    assert.equal(toMermaid(doc), 'erDiagram\na["b(c)"]\n');
    assert.deepEqual(er(toMermaid(doc)).entities, [['a', 'b(c)']]);
  });

  it('prints the words Mermaid reads bare as they stand', () => {
    assert.equal(toMermaid(parseMermaid(E('A_1 ||--o{ B-2 : places'))), 'erDiagram\nA_1\nB-2\nA_1 ||--o{ B-2 : places\n');
  });
});

describe('classDiagram — a bare class name Mermaid\'s class lexer reads as a keyword', () => {
  const keyword = (/** @type {string} */ body, /** @type {string} */ name, /** @type {string} */ lead, /** @type {string} */ coded, line = 2) =>
    refuses(C(body), 'mermaid/class/backtick-lead', line, { name, lead, coded });

  it('is refused where it opens a name, as Mermaid refuses it, the spelling that reads given', () => {
    keyword('class note', 'note', 'note', '`#110;ote`');
    keyword('class link', 'link', 'link', '`#108;ink`');
    keyword('class cssClass', 'cssClass', 'cssClass', '`#99;ssClass`');
    keyword('class callback', 'callback', 'callback', '`#99;allback`');
    keyword('class click', 'click', 'click', '`#99;lick`');
    keyword('class href', 'href', 'href', '`#104;ref`');
    keyword('class _self', '_self', '_self', '`_self`');
    keyword('class _blank', '_blank', '_blank', '`_blank`');
    keyword('class _parent', '_parent', '_parent', '`_parent`');
    keyword('class _top', '_top', '_top', '`_top`');
    keyword('class note-x', 'note-x', 'note', '`#110;ote-x`');
    keyword('class note["x"]', 'note', 'note', '`#110;ote`');
    keyword('class note:::c', 'note', 'note', '`#110;ote`');
    keyword('class _self:::c', '_self', '_self', '`_self`');
    keyword('class note {\n +x\n}', 'note', 'note', '`#110;ote`');
    keyword('_self --> B', '_self', '_self', '`_self`');
    keyword('A --> note', 'note', 'note', '`#110;ote`');
    keyword('A --> link', 'link', 'link', '`#108;ink`');
    keyword('A --> _top', '_top', '_top', '`_top`');
    keyword('click --> B', 'click', 'click', '`#99;lick`');
    keyword('href --> B', 'href', 'href', '`#104;ref`');
    keyword('_self : +x', '_self', '_self', '`_self`');
  });

  it('reads the names beside them, a keyword in backticks spelled as Mermaid reads it, and keywords as labels and members', () => {
    for (const name of ['Note', 'NOTE', 'notes', 'notefor', 'note1', 'linkable', 'link_x', 'Link', 'Click', 'Callback', 'HREF',
      'A_self', '_selfx', '_self_x', '_Self', 'A_note', '1note', 'A-B', 'class', 'namespace', 'direction', 'style', 'classDef', 'end']) {
      assert.deepEqual(cls(C(`class ${name}`)).classes, [name], name);
    }
    assert.deepEqual(cls(C('class `_self`')).classes, ['_self']);
    assert.deepEqual(cls(C('class `#110;ote`')).classes, ['#110;ote']);
    assert.deepEqual(cls(C('A --> B : note')).relations, [['A', 'B', 'note']]);
    assert.deepEqual(cls(C('A --> B : link')).relations, [['A', 'B', 'link']]);
    assert.deepEqual(ast(C('A : note')).classes[0].members.map((/** @type {any} */ m) => m.text), ['note']);
    assert.deepEqual(ast(C('class A {\n note\n}')).classes[0].members.map((/** @type {any} */ m) => m.text), ['note']);
    assert.deepEqual(cls(C('class A\nnote for A "x"')).classes, ['A']);
  });
});

describe('classDiagram — an entity code in a bare class name', () => {
  it('is refused, as Mermaid refuses it, and reads in backticks or a generic', () => {
    for (const body of ['class A#59;', 'class A#35;', 'class #59;', 'class A#59; {\n +x\n}']) {
      refuses(C(body), 'mermaid/class/semicolon', 2, { line: body.split('\n')[0] });
    }
    refuses(C('A#59; : +x'), 'mermaid/class/semicolon', 2, { line: 'A#59; : +x' });
    assert.deepEqual(cls(C('class `A#59;`')).classes, ['A#59;']);
    assert.deepEqual(ast(C('class A~#59;~')).classes.map((/** @type {any} */ c) => [c.name, c.generic]), [['A', '#59;']]);
    assert.deepEqual(cls(C('class A["a#59;"]')).classes, ['A']);
    assert.deepEqual(cls(C('A --> B : a#59;b')).relations, [['A', 'B', 'a#59;b']]);
  });
});

describe('classDiagram — a relation label holding a `:`', () => {
  it('is refused, quoted or not, as Mermaid refuses it', () => {
    for (const body of ['A --> B : a:b', 'A --> B : a:', 'A --> B : :a', 'A --> B : a : b', 'A --> B : a: b', 'A --> B :: a',
      'A --> B : a:::c', 'A <|-- B : a:b', 'A "1" --> "2" B : a:b', 'A --> B : "a:b"', 'A --> B : `a:b`']) {
      refuses(C(body), 'mermaid/class/relation', 2, { line: body });
    }
  });

  it('reads one with none, or with its code, and a cardinality holding one, as Mermaid reads them', () => {
    assert.deepEqual(cls(C('A --> B : a')).relations, [['A', 'B', 'a']]);
    assert.deepEqual(cls(C('A --> B :a')).relations, [['A', 'B', 'a']]);
    assert.deepEqual(cls(C('A --> B : a b')).relations, [['A', 'B', 'a b']]);
    assert.deepEqual(cls(C('A --> B : a#58;b')).relations, [['A', 'B', 'a#58;b']]);
    assert.deepEqual(cls(C('A "x:y" --> B')).relations, [['A', 'B', null]]);
    assert.deepEqual(cls(C('A --> "x:y" B')).relations, [['A', 'B', null]]);
    assert.equal(ast(C('class A {\n +x:int\n}')).classes[0].members[0].text, 'x:int');
  });
});

describe('classDiagram — an annotation after a `:::style`', () => {
  it('is refused, as Mermaid refuses it', () => {
    for (const body of ['class A:::c <<x>>', 'class A:::c<<x>>', 'class A["l"]:::c <<x>>', 'class A~T~:::c <<x>>',
      'class `A`:::c <<x>>', 'class A:::c <<x>> {\n}']) {
      refuses(C(body), 'mermaid/class/annotation', 2, { line: body.split('\n')[0] });
    }
  });

  it('reads the style alone, the annotation alone, and the two on lines of their own, as Mermaid reads them', () => {
    const annotated = (/** @type {string} */ source) => ast(source).classes.map((/** @type {any} */ c) => [c.name, c.annotations ?? null]);
    assert.deepEqual(annotated(C('class A:::c')), [['A', null]]);
    assert.deepEqual(annotated(C('class A <<x>>')), [['A', ['x']]]);
    assert.deepEqual(annotated(C('class A <<x>> {\n}')), [['A', ['x']]]);
    assert.deepEqual(annotated(C('class A["l"] <<x>>')), [['A', ['x']]]);
    assert.deepEqual(annotated(C('class A~T~ <<x>>')), [['A', ['x']]]);
    assert.deepEqual(annotated(C('class A:::c\n<<x>> A')), [['A', ['x']]]);
    assert.deepEqual(annotated(C('class A:::c {\n +x\n}')), [['A', null]]);
  });
});

describe('classDiagram — what toMermaid prints for a name or label the reader refuses bare', () => {
  it('writes such a name in backticks, coded where Mermaid reads it as a keyword there too, and a label\'s `:` as its code', () => {
    const doc = parseMermaid(C('class X\nX --> Y : a'));
    const tree = /** @type {any} */ (doc.ast);
    for (const [name, spelled] of [['note', '`#110;ote`'], ['_self', '`_self`'], ['A#59;', '`A#59;`'], ['note-x', '`#110;ote-x`']]) {
      Object.assign(tree.classes[0], { name, label: name });
      tree.relations[0].from = name;
      tree.relations[0].label = 'a:b';
      const printed = toMermaid(doc);
      assert.equal(printed, `classDiagram\nclass ${spelled}\nclass Y\n${spelled} --> Y : a#58;b\n`);
      assert.deepEqual(cls(printed).relations, [[name.replace(/^(?:note|link)/, (k) => `#${k.charCodeAt(0)};${k.slice(1)}`), 'Y', 'a#58;b']], printed);
    }
  });
});

describe('sequenceDiagram — a `;` in a line Mermaid ends at it', () => {
  it('is refused in a title, link, links, properties or details line before what is no statement, as Mermaid refuses it', () => {
    const semicolon = (/** @type {string} */ body, /** @type {string} */ rest, line = 2) =>
      refuses(S(body), 'mermaid/sequence/semicolon', line, { rest });
    semicolon('title a;b\nA->>B: x', 'b');
    semicolon('title: a;b\nA->>B: x', 'b');
    semicolon('title a; b', 'b');
    semicolon('Title a;b', 'b');
    semicolon('link A: a @ http://x;y', 'y');
    semicolon('LINK A: a @ http://x;y', 'y');
    semicolon('link A: a;b', 'b');
    semicolon('link A: a;b @ http://x', 'b @ http://x');
    semicolon('links A: {"a": "http://x;y"}', 'y"}');
    semicolon('properties A: {"a": "x;y"}', 'y"}');
    semicolon('details A: {"a": "x;y"}', 'y"}');
    semicolon('participant A\nlink A: a @ http://x;y', 'y', 3);
    semicolon('participant A\nlinks A: {"a": "http://x;y"}', 'y"}', 3);
  });

  it('reads such a line with no `;`, or one before a statement or the line\'s end, and the statements after it, as Mermaid reads them', () => {
    assert.deepEqual(statements(S('title a\nA->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('title a;\nA->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('title a;;')), []);
    assert.deepEqual(statements(S('title a; A->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('title: a; A->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('TITLE a; A->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('title a; Note right of A: x')), [['note', 'x']]);
    assert.deepEqual(statements(S('title a; title b')), []);
    assert.deepEqual(statements(S('participant A\nlink A: a @ http://x')), []);
    assert.deepEqual(statements(S('participant A\nlink A: a @ http://x; A->>B: y')), [['message', 'y']]);
    assert.deepEqual(statements(S('participant A\nlinks A: {"a": "http://x"}; A->>B: y')), [['message', 'y']]);
    assert.deepEqual(statements(S('participant A\nlink A: a @ http://x; link A: b @ http://y')), []);
    assert.deepEqual(statements(S('A->>B: x; link A: y @ http://z')), [['message', 'x']]);
    assert.deepEqual(statements(S('A->>B: x; title y')), [['message', 'x']]);
    assert.deepEqual(statements(S('participant A\nproperties A: {"a": "x"}')), []);
    // an entity code is text, and so is what follows a `#` that opens a comment
    assert.deepEqual(statements(S('title a#59;b\nA->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('participant A\nlink A: a @ http://x#f;y')), []);
    assert.deepEqual(statements(S('title a #b c;d\nA->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('accTitle: a;b\nA->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('accDescr: a;b\nA->>B: x')), [['message', 'x']]);
    // a comment after a `;` ends the line's statements, as Mermaid reads it
    assert.deepEqual(statements(S('title a;%% c\nA->>B: x')), [['message', 'x']]);
    assert.deepEqual(statements(S('title a; % c')), []);
    assert.deepEqual(statements(S('title a; #c d;e')), []);
    assert.deepEqual(statements(S('A->>B: x;%% c')), [['message', 'x']]);
    assert.deepEqual(statements(S('A->>B: x; %% c;d')), [['message', 'x']]);
    assert.deepEqual(statements(S('A->>B: x;%c')), [['message', 'x']]);
  });
});
