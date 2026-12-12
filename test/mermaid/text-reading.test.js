//@ts-check
/**
 * Every diagram type's drawn text reads as a flowchart label reads: broken
 * into lines at `<br>`, its entity codes decoded last, decimal and named. A
 * sequence actor, message, note, block heading and section label, a class or
 * ER box's rows and a gantt row printed `#9829;` and `#59;` (Mermaid's
 * documented way to write `;` in a message) as written and a message's
 * `<br/>` as text; and a named code
 * (`#quot;`) printed as written in every type. The layout measures the lines
 * the renderer draws, so a message that breaks takes the room its lines need.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, renderMermaid, parseMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';
import { decodeEntityCodes, readTextLines } from '../../components/mermaid/src/label-text.js';

const svgOf = (/** @type {string} */ source) => renderToString(renderMermaid(source));
const layoutOf = (/** @type {string} */ source) => compileMermaid(source).toLayout();
/** How far `a` moved from `b`, to the hundredth of a pixel the drawing writes. */
const step = (/** @type {number} */ a, /** @type {number} */ b) => Math.round((a - b) * 100) / 100;

describe('sequence — actors, messages and notes read their entity codes and line breaks', () => {
  it('decodes a message\'s codes, #59; included', () => {
    const source = 'sequenceDiagram\nA->>B: I #9829; you #59; ok';
    assert.deepEqual(layoutOf(source).messages[0].lines, ['I ♥ you ; ok']);
    assert.ok(svgOf(source).includes('>I ♥ you ; ok</text>'));
  });

  it('keeps the codes in the tree, so the printed source reads back the same', () => {
    const source = 'sequenceDiagram\nA->>B: I #9829; you #59; ok';
    const doc = parseMermaid(source);
    assert.equal(doc.ast.statements[0].text, 'I #9829; you #59; ok');
    assert.deepEqual(parseMermaid(toMermaid(doc)).ast, doc.ast);
  });

  it('measures and draws a message in the lines it breaks into', () => {
    const one = layoutOf('sequenceDiagram\nA->>B: one\nB->>A: x');
    const two = layoutOf('sequenceDiagram\nA->>B: one<br/>two\nB->>A: x');
    assert.deepEqual(one.messages.map((/** @type {any} */ m) => [m.y, m.lines]), [[86, ['one']], [126, ['x']]]);
    // the second line takes one line's height (14px × 1.2) above the message
    assert.deepEqual(two.messages.map((/** @type {any} */ m) => [m.y, m.lines]), [[102.8, ['one', 'two']], [142.8, ['x']]]);
    assert.deepEqual([one.height, two.height], [218, 234.8]);
    const label = svgOf('sequenceDiagram\nA->>B: one<br/>two').match(/<text[^>]*mm-message-label[\s\S]*?<\/text>/)?.[0];
    assert.equal(label, '<text font-size="14" text-anchor="middle" class="mm-message-label mm-edge-label" fill="#333333">'
      + '<tspan x="122" y="80">one</tspan><tspan x="122" y="96.8">two</tspan></text>');
  });

  it('measures and draws an actor, a self-message and a note in their lines', () => {
    const broken = layoutOf('sequenceDiagram\nparticipant A as Al<br/>Smith\nA->>A: s<br>t\nNote right of A: n #amp; m<br>x');
    const plain = layoutOf('sequenceDiagram\nparticipant A as Al\nA->>A: s\nNote right of A: n & m');
    const view = (/** @type {any} */ d) => ({
      actors: d.actors.map((/** @type {any} */ a) => [a.lines, a.h, a.w]),
      lineTop: d.lineTop,
      messages: d.messages.map((/** @type {any} */ m) => [m.y, m.lines]),
      notes: d.notes.map((/** @type {any} */ n) => [n.y, n.h, n.w, n.lines]),
    });
    assert.deepEqual(view(plain), {
      actors: [[['Al'], 34, 80]], lineTop: 46, messages: [[86, ['s']]], notes: [[138, 34, 55.01, ['n & m']]],
    });
    assert.deepEqual(view(broken), {
      actors: [[['Al', 'Smith'], 50.8, 80]], lineTop: 62.8, messages: [[111.2, ['s', 't']]], notes: [[171.6, 50.8, 55.01, ['n & m', 'x']]],
    });
    const svg = svgOf('sequenceDiagram\nparticipant A as Al<br/>Smith\nNote right of A: n #amp; m<br>x');
    assert.equal(svg.split('>Smith</tspan>').length - 1, 2, 'both actor boxes');
    assert.ok(svg.includes('>n &amp; m</tspan>'));
  });

  it('decodes a block\'s label', () => {
    assert.ok(svgOf('sequenceDiagram\nloop Every #59; tick\nA->>B: x\nend').includes('>loop [Every ; tick]</text>'));
  });

  it('measures and draws a block\'s heading in the lines it breaks into, as Mermaid draws its title', () => {
    const plain = layoutOf('sequenceDiagram\nloop one\nA->>B: x\nend');
    const broken = layoutOf('sequenceDiagram\nloop one<br/>two\nA->>B: x\nend');
    assert.deepEqual(broken.blocks.map((/** @type {any} */ b) => b.lines), [['one', 'two']]);
    // the second line takes one line of the heading's 13px text (× 1.2) more above the first message
    assert.equal(step(broken.messages[0].y, plain.messages[0].y), 15.6);
    assert.equal(step(broken.height, plain.height), 15.6);
    const heading = svgOf('sequenceDiagram\nloop one<br/>two\nA->>B: x\nend').match(/<text[^>]*mm-block-label[\s\S]*?<\/text>/)?.[0];
    // the first line where a one-line heading sits (14px under the frame's top)
    assert.equal(broken.blocks[0].y, 86);
    assert.equal(heading, '<text font-size="13" font-weight="bold" class="mm-block-label" fill="#1f2020">'
      + '<tspan x="22" y="100">loop [one</tspan><tspan x="22" y="115.6">two]</tspan></text>');
    // a coded break is text, as in Mermaid
    assert.ok(svgOf('sequenceDiagram\npar p #60;br#62; q\nA->>B: x\nend').includes('>par [p &lt;br&gt; q]</text>'));
  });

  it('measures and draws a section\'s label in its lines, the room above its divider grown to hold them', () => {
    const plain = layoutOf('sequenceDiagram\nalt a\nA->>B: x\nelse y\nB->>A: z\nend');
    const broken = layoutOf('sequenceDiagram\nalt a\nA->>B: x\nelse y<br>w\nB->>A: z\nend');
    const view = (/** @type {any} */ d) => d.blocks[0].dividers.map((/** @type {any} */ v) => [v.y, v.lines]);
    assert.deepEqual([view(plain)[0][1], view(broken)[0][1]], [['y'], ['y', 'w']]);
    assert.equal(step(broken.blocks[0].dividers[0].y, plain.blocks[0].dividers[0].y), 15.6);
    assert.equal(step(broken.messages[1].y, plain.messages[1].y), 15.6);
    assert.equal(broken.messages[0].y, plain.messages[0].y, 'the section before the divider is where it was');
    const svg = svgOf('sequenceDiagram\nalt a\nA->>B: x\nelse y<br>w\nB->>A: z\nend');
    const d = broken.blocks[0].dividers[0].y;
    const label = svg.match(/<text[^>]*mm-block-divider-label[\s\S]*?<\/text>/)?.[0];
    // the last line sits where a one-line label sits, the first above it
    assert.ok(label?.includes(`y="${d - 4 - 15.6}">[y</tspan>`) && label.includes(`y="${d - 4}">w]</tspan>`), label);
  });
});

describe('class and ER boxes and relations read their text', () => {
  it('decodes a row\'s codes and draws a broken row in its lines, the box grown to hold them', () => {
    const source = (/** @type {string} */ row) => `classDiagram\nclass A {\n  +items ${row}\n}\nA --> B : one<br>two`;
    const svg = svgOf(source('#lt;T#gt;'));
    assert.ok(svg.includes('>+items &lt;T&gt;</text>'), svg);
    assert.ok(/mm-edge-label"[^>]*><tspan[^>]*>one<\/tspan><tspan[^>]*>two<\/tspan>/.test(svg), svg);
    const box = (/** @type {string} */ row) => layoutOf(source(row)).boxes[0];
    assert.deepEqual(box('x<br>y').texts.at(-1).lines, ['+items x', 'y']);
    assert.equal(box('x<br>y').h - box('x').h, 20, 'one line more');
  });

  it('draws an empty ER relationship label as nothing, as a class relation without a label', () => {
    for (const source of ['erDiagram\nA ||--o{ B : ""', 'classDiagram\nA --> B']) assert.ok(!svgOf(source).includes('class="mm-edge-label'), source);
    assert.ok(svgOf('erDiagram\nA ||--o{ B : ""').includes('<desc>relationships: A ||--o{ B</desc>'));
    assert.ok(svgOf('classDiagram\nA --> B').includes('<desc>relations: A --&gt; B</desc>'));
    const labelled = svgOf('erDiagram\nA ||--o{ B : has');
    assert.ok(/mm-edge-label"[^>]*><tspan[^>]*>has<\/tspan>/.test(labelled) && labelled.includes('<desc>relationships: A ||--o{ B : has</desc>'), labelled);
  });

  it('decodes an ER relationship\'s label', () => {
    // quoted: a bare label is one word, and Mermaid reads `has #9829;` as the
    // label `has` and an entity `#9829;`
    assert.ok(svgOf('erDiagram\nA ||--o{ B : "has #9829;"').includes('>has ♥</tspan>'));
  });
});

describe('gantt rows read their entity codes', () => {
  it('decodes a task\'s, a section\'s and the title\'s codes, measured as drawn', () => {
    const svg = svgOf('gantt\ntitle T #amp; U\ndateFormat YYYY-MM-DD\nsection S #35;1\nDesign #9829; it :a1, 2024-01-01, 3d');
    for (const text of ['>Design ♥ it<', '>S #1<', '>T &amp; U<', '>Gantt chart: T &amp; U<']) assert.ok(svg.includes(text), text);
    const width = (/** @type {string} */ name) => layoutOf(`gantt\ndateFormat YYYY-MM-DD\nsection S\n${name} :a1, 2024-01-01, 3d`).labelWidth;
    assert.equal(width('Design #9829; it'), width('Design ♥ it'));
  });

  it('draws a name on one line, its <br> as text, as Mermaid draws it', () => {
    assert.ok(svgOf('gantt\ndateFormat YYYY-MM-DD\nsection S\na<br>b :a1, 2024-01-01, 3d').includes('>a&lt;br&gt;b<'));
  });
});

describe('named entity codes, in every type', () => {
  it('reads a named code as the HTML standard names it', () => {
    assert.equal(decodeEntityCodes('#quot;a#quot;|#amp;|#lt;b#gt;|#AMP;|#ngE;|#copy;'), '"a"|&|<b>|&|≧̸|©');
    // tab and newline draw as a space, as their decimal codes do
    assert.equal(decodeEntityCodes('a#NewLine;b#Tab;c'), 'a b c');
  });

  it('never lets a named code break a line', () => {
    assert.deepEqual(readTextLines('#lt;br#gt;x<br>y'), ['<br>x', 'y']);
    assert.ok(svgOf('flowchart LR\n  A["#lt;br#gt; #amp; #copy;"]').includes('>&lt;br&gt; &amp; ©</tspan>'));
  });

  it('decodes in flowchart edges, state labels and sequence messages alike', () => {
    assert.ok(svgOf('flowchart LR\n  A -->|#quot;x#quot;| B').includes('>"x"</text>'));
    assert.ok(svgOf('stateDiagram-v2\n  s1 : a #amp; b').includes('>a &amp; b</tspan>'));
    assert.ok(svgOf('sequenceDiagram\nA->>B: #quot;hi#quot;').includes('>"hi"</text>'));
  });
});

describe('sequenceDiagram — a `;` ends a statement, as in Mermaid', () => {
  const texts = (/** @type {string} */ src) => parseMermaid(src).ast.statements.map((/** @type {any} */ s) => s.kind === 'block'
    ? [s.blockType, s.branches[0].label, s.branches[0].statements.map((/** @type {any} */ t) => t.text)] : [s.kind, s.text]);

  it('splits a line into the statements Mermaid reads', () => {
    assert.deepEqual(texts('sequenceDiagram\n  A->>B: hi; B->>A: yo'), [['message', 'hi'], ['message', 'yo']]);
    assert.deepEqual(texts('sequenceDiagram\n  loop x; A->>B: a; end'), [['loop', 'x', ['a']]]);
    assert.deepEqual(texts('sequenceDiagram\n  note over A: n; A->>B: m'), [['note', 'n'], ['message', 'm']]);
  });

  it('keeps an entity code\'s `;` as text, and refuses a `;` that ends a message before what is no statement, as Mermaid refuses it', () => {
    assert.deepEqual(texts('sequenceDiagram\n  A->>B: I #9829; you #59; ok'), [['message', 'I #9829; you #59; ok']]);
    assert.throws(() => parseMermaid('sequenceDiagram\n  A->>B: hi; there'), (/** @type {any} */ e) =>
      e.msgid === 'mermaid/sequence/semicolon' && e.line === 2 && e.params.rest === 'there');
  });

  it('prints a `;` as #59;, which Mermaid reads in a message where it refuses a `;`, so the tree reads back as one statement', () => {
    const doc = parseMermaid('sequenceDiagram\n  A->>B: hi\n  B->>A: x #9829; y');
    const message = doc.ast.statements[0];
    message.text = 'hi; there';
    doc.ast.statements.push({ ...message, text: 'p #9829; q; B->>A: r' });
    const text = toMermaid(doc);
    assert.match(text, /^A->>B: hi#59; there$/m);
    assert.match(text, /^A->>B: p #9829; q#59; B->>A: r$/m);
    assert.deepEqual(parseMermaid(text).ast.statements.map((/** @type {any} */ s) => s.text),
      ['hi#59; there', 'x #9829; y', 'p #9829; q#59; B->>A: r']);
  });
});
