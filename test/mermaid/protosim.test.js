//@ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseMermaid, compileMermaid, renderMermaid, toMermaid, layoutDiagram } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';
import { labelWidth } from '../../components/mermaid/src/label-text.js';
import { createMermaidComponent } from '@jarenjs/mermaid/component';
import { schedulerMarkdown, schedulerDiagrams, schedulerHtml, schedulerOptions, schedulerMono } from './protosim-fixture.js';

describe('Protosim scheduler consumer', () => {
  it('renders all 13 raw fences directly and through the public Markdown SSR pipeline', () => {
    const receipt = JSON.parse(readFileSync(new URL('./fixtures/protosim/source.json', import.meta.url), 'utf8'));
    assert.equal(createHash('sha256').update(schedulerMarkdown).digest('hex'), receipt.sha256);
    assert.equal(schedulerDiagrams.length, 13);
    assert.ok(schedulerDiagrams[1].includes(String.raw`ISR\n`));
    for (const options of [schedulerOptions, { ...schedulerOptions, font: schedulerMono }]) {
      const html = schedulerHtml(options);
      assert.equal((html.match(/<svg /g) ?? []).length, 13);
      assert.equal(/class="[^"]*mm-error/.test(html), false);
      for (const source of schedulerDiagrams) {
        const svg = renderToString(renderMermaid(source, options));
        assert.ok(html.includes(svg));
        assert.deepEqual(compileMermaid(source, options).toLayout(), layoutDiagram(parseMermaid(source), options));
      }
      assert.equal(html, schedulerHtml(options));
    }
  });

  it('keeps literal escapes by default and changes only single backslash-n in legacy labels', () => {
    const source = String.raw`flowchart TD
  A["a\nb\\nc\td\rC:\work #92;n"] -->|"e\nf"| B["ok"]`;
    assert.equal(parseMermaid(source).ast.nodes[0].label, String.raw`a\nb\\nc\td\rC:\work #92;n`);
    const doc = parseMermaid(source, { legacyLineBreaks: true });
    assert.equal(doc.ast.nodes[0].label, 'a\n' + String.raw`b\\nc\td\rC:\work #92;n`);
    const scene = layoutDiagram(doc, { legacyLineBreaks: true });
    assert.deepEqual(scene.nodes[0].lines, ['a', String.raw`b\\nc\td\rC:\work \n`]);
    assert.deepEqual(scene.edges[0].lines, ['e', 'f']);
    assert.ok(renderToString(renderMermaid(source)).includes(String.raw`a\nb\\nc`));
  });

  it('uses the same line interpretation for real newlines, br variants, and Markdown strings', () => {
    for (const label of ['a\nb', 'a<br>b', 'a<br/>b', 'a<br />b', '`**a**\nb`']) {
      const doc = parseMermaid('flowchart TD\n A["' + label + '"]');
      const scene = layoutDiagram(doc);
      assert.equal(scene.nodes[0].lines.length, 2);
      assert.ok(scene.nodes[0].h >= 2 * 14 * 1.2 + 18);
    }
  });

  it('sizes nested block containers bottom up, including title bands', () => {
    const doc = parseMermaid(schedulerDiagrams[2], schedulerOptions);
    const scene = layoutDiagram(doc);
    assert.equal(scene.subgraphs.length, 3);
    assert.equal(scene.nodes.length, 3);
    const byId = new Map([...scene.nodes, ...scene.subgraphs].map((n) => [n.id, n]));
    const walk = (parent) => {
      for (const child of parent.children ?? []) {
        const box = byId.get(child.id);
        if (parent.id !== undefined) {
          const outer = byId.get(parent.id);
          assert.ok(box.x >= outer.x + 18 - 0.01);
          assert.ok(box.y >= outer.titleY + outer.titleHeight / 2 + 18 - 0.01);
          assert.ok(box.x + box.w <= outer.x + outer.w - 18 + 0.01);
          assert.ok(box.y + box.h <= outer.y + outer.h - 18 + 0.01);
        }
        walk(child);
      }
    };
    walk(doc.ast);
    const printed = toMermaid(doc);
    assert.equal(toMermaid(parseMermaid(printed)), printed);
  });

  it('supports columns and multiline titles, and refuses unsupported or malformed block statements', () => {
    const source = 'block-beta\ncolumns 2\nblock:a["long title<br/>second line"]\n x["child"]\nend\nb\nc';
    const scene = compileMermaid(source).toLayout();
    assert.equal(scene.subgraphs[0].lines.length, 2);
    assert.ok(scene.nodes.find((n) => n.id === 'c').y > scene.nodes.find((n) => n.id === 'b').y);
    assert.ok(compileMermaid('block\ncolumns auto').toLayout());
    assert.ok(compileMermaid('block\na["first\nsecond"]').toLayout());
    const rich = compileMermaid('block\nblock:outer["`**title**`"]\n a["`**wide** and *slim*`"]\nend');
    assert.equal(rich.toLayout().subgraphs[0].lines[0][0].type, 'strong');
    assert.match(rich.toSvgString(), /font-weight="bold"/);
    assert.match(rich.toSvgString(), /font-style="italic"/);
    for (const source of ['end', 'columns 0', 'columns 1001', 'A --> B', 'a\na', 'block:a', 'space', 'style']) {
      assert.throws(() => parseMermaid('block-beta\n' + source));
    }
    assert.throws(() => parseMermaid('block-beta\n' + Array.from({ length: 101 }, (_, i) => 'block:b' + i).join('\n')));
  });

  it('measures a custom font consistently and reserves fallback glyph widths', () => {
    assert.equal(labelWidth('iiii', 14, 400, schedulerMono), 4 * 14 * 0.65);
    assert.equal(labelWidth('→①', 14), 28);
    assert.ok(labelWidth('wide', 14, 700, schedulerMono) > labelWidth('wide', 14, 400, schedulerMono));
    assert.throws(() => labelWidth('x', 14, 400, { family: 'mono', advance: NaN }));
    const options = { ...schedulerOptions, font: schedulerMono, htmlLabels: true };
    assert.ok(schedulerHtml(options).includes('font-family:&quot;Cascadia Code&quot;'));
    assert.equal(renderToString(createMermaidComponent(options).view(schedulerDiagrams[1])), renderToString(renderMermaid(schedulerDiagrams[1], options)));
  });

  it('paints outer flowchart frames before inner frames and retains multiline title room', () => {
    const source = 'flowchart TD\nsubgraph O ["Outer<br/>second line"]\nsubgraph I [Inner]\nA\nend\nend';
    const compiled = compileMermaid(source);
    const svg = compiled.toSvgString();
    assert.ok(svg.indexOf('>Outer<') < svg.indexOf('>Inner<'));
    const scene = compiled.toLayout();
    const inner = scene.subgraphs.find((g) => g.id === 'I');
    const outer = scene.subgraphs.find((g) => g.id === 'O');
    assert.ok(inner.y > outer.titleY + outer.titleHeight / 2);
    assert.equal(outer.lines.length, 2);
    assert.ok(renderToString(renderMermaid(source, { htmlLabels: true })).includes('<div>second line</div>'));
  });
});
