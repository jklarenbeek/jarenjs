//@ts-check
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { MermaidParseError, layoutDiagram, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

const history = [
  'title A release',
  'commit id: "start" "first"',
  'branch "commit" order: 2',
  'commit id: "fix" tag: "important" type: HIGHLIGHT tag: "1.0"',
  'switch main',
  'commit type: REVERSE msg: "revert"',
  'merge "commit" id: "release"',
  'branch patch order: 1',
  'cherry-pick id: "release" parent: "fix"',
].join('\n');

describe('gitGraph', () => {
  for (const direction of ['LR', 'TB', 'BT']) {
    it('draws the two parents of a merge and a pick, ' + direction, () => {
      const doc = parseMermaid('gitGraph ' + direction + ':\n' + history);
      const scene = layoutDiagram(doc);
      assert.deepEqual(parseMermaid(toMermaid(doc)).ast, doc.ast);
      assert.deepEqual(scene.branches.map(b => b.name), ['main', 'patch', 'commit']);
      assert.deepEqual(scene.commits.map(c => c.parents), [[], [0], [0], [2, 1], [3, 3]]);
      for (const c of scene.commits) {
        assert.ok(c.x > 0 && c.x < scene.width && c.y > 0 && c.y < scene.height);
        if (!c.index) continue;
        const before = scene.commits[c.index - 1];
        assert.ok(direction === 'LR' ? before.x < c.x : direction === 'BT' ? before.y > c.y : before.y < c.y);
      }
      const svg = renderToString(renderMermaid(doc));
      assert.match(svg, /mm-gitgraph/);
      assert.match(svg, /A release/);
      assert.match(svg, /important/);
      assert.match(svg, /1\.0/);
      assert.doesNotMatch(svg, /NaN|undefined|Infinity/);
    });
  }

  it('uses the configured first branch and prints quoted names, escapes and tag text', () => {
    const doc = parseMermaid(`%%{init: {"gitGraph":{"mainBranchName":"trunk"}}}%%
gitGraph:
commit id: "base" msg: "A \\"quote\\""
branch "one two"
commit tag: "<script>"
checkout trunk
merge "one two"`);
    assert.deepEqual(parseMermaid(toMermaid(doc)).ast, doc.ast);
    assert.equal(layoutDiagram(doc).branches[0].name, 'trunk');
    assert.doesNotMatch(renderToString(renderMermaid(doc)), /<script>/);
  });

  it('assigns no addressable id to anonymous commits', () => {
    assert.equal(layoutDiagram(parseMermaid('gitGraph\ncommit\ncommit id: "0"')).commits.length, 2);
    for (const source of ['commit\ncommit id: "0"\ncommit id: "0"', 'branch bug id:', 'branch x order: 1.2']) {
      assert.throws(() => parseMermaid('gitGraph\n' + source), MermaidParseError);
    }
  });
});
