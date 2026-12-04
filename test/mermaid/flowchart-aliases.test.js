//@ts-check
/**
 * What `toMermaid` prints for a flowchart node whose id Mermaid's lexer reads
 * nowhere the printer writes one (a blank, a `;`, an `@`, a bracket, a link
 * run such as `-->`, a keyword as its first token such as `end`, `href` or
 * `call`, a word a subgraph's member line reads as a statement such as
 * `direction`, a character past ASCII that is no letter or digit): the node by an
 * alias, its name its label, the alias the id with each character that is no
 * letter, digit or `_` as `_` (a `_` before or after it where Mermaid reads
 * the word as a keyword), `_2`, `_3`, … where that names another node, a
 * subgraph or an earlier alias. `flowchart-to-dag` reads each such node back
 * by its name, by the same rule as `flowchartNames`, and the drawing marks it
 * by that name. A flowchart whose ids
 * Mermaid reads prints as before. And what a label holding an `@`, or one
 * opening with a lone backtick, prints as. Each printed text here was checked
 * against Mermaid 11, which reads it.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { parseMermaid, toMermaid, diagramDocument, renderMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';
import { transformJson } from '@jarenjs/json/jslt';
import { flowchartAlias, flowchartNames, readsAsFlowchartId } from '../../components/mermaid/src/flowchart-names.js';

const read = (/** @type {string} */ file) =>
  JSON.parse(readFileSync(new URL(`../../components/mermaid/stylesheets/${file}`, import.meta.url), 'utf8'));
const toDag = read('flowchart-to-dag.jslt.json');
const toFlowchart = read('dag-to-flowchart.jslt.json');
const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
const printed = (/** @type {string} */ body) => toMermaid(parseMermaid(F(body)));

/**
 * A flowchart of rectangles, each labelled by its id, a link from each to the
 * next.
 * @param {string[]} ids
 */
const chain = (ids) => ({
  diagram: 'flowchart',
  direction: 'TD',
  nodes: ids.map((id) => ({ id, label: id, shape: 'rect' })),
  edges: ids.slice(1).map((to, i) => ({ from: ids[i], to, head: 'arrow', tail: 'none', stroke: 'normal', length: 1, label: null })),
  subgraphs: [],
  classDefs: [],
  classes: [],
  styles: [],
  clicks: [],
});

/**
 * The text a jaren-dag of task nodes named `names`, a link from each to the
 * next, prints as through `dag-to-flowchart`.
 * @param {string[]} names
 */
const dagText = (names) => {
  const dag = {
    $dag: '0.1',
    nodes: Object.fromEntries(names.map((n) => [n, { kind: 'task', run: n }])),
    edges: names.slice(1).map((to, i) => ({ from: names[i], to })),
  };
  return toMermaid(diagramDocument('flowchart', {}, transformJson(toFlowchart, dag), { hash: '0', direction: 'TD', title: null }));
};

describe('toMermaid — a flowchart node id Mermaid cannot read prints by an alias', () => {
  it('prints a node, its links, its subgraph line, class, style and click by the alias, its name the label', () => {
    const ast = {
      ...chain(['a b', 'Z']),
      subgraphs: [{ id: 'S', label: '', direction: null, nodes: ['a b'] }],
      classDefs: [{ name: 'c', styles: 'fill:#f00' }],
      classes: [{ node: 'a b', name: 'c' }],
      styles: [{ node: 'a b', styles: 'fill:#0f0' }],
      clicks: [{ ids: ['a b'], href: 'https://example.com', call: null, tooltip: null, target: null }],
    };
    assert.equal(toMermaid(ast), [
      'flowchart TD', 'a_b[a b]', 'Z', 'subgraph S', '  a_b', 'end', 'a_b --> Z',
      'classDef c fill:#f00', 'class a_b c', 'style a_b fill:#0f0', 'click a_b href "https://example.com"', '',
    ].join('\n'));
  });

  it('keeps a node\'s own label and shape beside its alias', () => {
    const ast = chain(['x;y', 'Z']);
    ast.nodes[0] = { id: 'x;y', label: 'other', shape: 'round' };
    assert.equal(toMermaid(ast), 'flowchart TD\nx_y(other)\nZ\nx_y --> Z\n');
  });

  it('aliases every character and keyword Mermaid refuses in an id', () => {
    const cases = /** @type {[string, string][]} */ ([
      ['a b', 'a_b'], ['a;b', 'a_b'], ['a@b', 'a_b'], ['a[b]', 'a_b_'], ['x-->y', 'x___y'], ['a,b', 'a_b'],
      ['a→b', 'a_b'], ['a×b', 'a_b'], ['タスク 1', 'タスク_1'],
      ['end', '_end'], ['1end', '_1end'], ['end:t', 'end_t'], ['href', '_href'], ['call', '_call'],
      ['style', '_style'], ['click', '_click'], ['@', '_'],
      // a subgraph's member line `direction` reads as that statement
      ['direction', '_direction'],
    ]);
    for (const [id, alias] of cases) {
      assert.equal(readsAsFlowchartId(id), false, id);
      assert.equal(flowchartAlias(id), alias, id);
    }
  });

  it('numbers an alias that names another node, a subgraph or an earlier alias, in the order the nodes are listed', () => {
    const ast = { ...chain(['a b', 'a_b', 'a;b', 'S b']), subgraphs: [{ id: 'S_b', label: '', direction: null, nodes: [] }] };
    assert.equal(toMermaid(ast),
      'flowchart TD\na_b_2[a b]\na_b\na_b_3["a;b"]\nS_b_2[S b]\nsubgraph S_b\nend\na_b_2 --> a_b\na_b --> a_b_3\na_b_3 --> S_b_2\n');
  });

  it('reads every plain name as an id: words of letters, digits and `_` joined by one `-`, `.`, `:` or `/`, no keyword in them', () => {
    const words = ['a', 'B', 'é', 'タ', '1', '_', 'x', 'o', 'e', 'nd', 'v2'];
    const joins = ['-', '.', ':', '/'];
    let count = 0;
    for (const w1 of words) {
      for (const w2 of ['', ...words]) {
        for (const j1 of joins) {
          for (const w3 of ['', ...words]) {
            for (const j2 of joins) {
              const name = w1 + w2 + (w3 === '' ? '' : j1 + w3) + (w3 === '' ? '' : j2 + w1);
              if (/end|default/i.test(name)) continue;
              assert.equal(readsAsFlowchartId(name), true, name);
              count++;
            }
          }
        }
      }
    }
    assert.ok(count > 1000);
  });

  it('prints every id Mermaid reads as before', () => {
    for (const id of ['A', 'A1', 't:a', 'run-a', 'a-b', 'a.b', 'a/b', '-a', 'a&b', 'é', 'endx', 'end_', '_end', 'classy', 'o', 'x', '_', '`t:a`']) {
      assert.equal(readsAsFlowchartId(id), true, id);
      assert.equal(flowchartAlias(id), null, id);
    }
    const text = F('t:a[[t:a]]\nrun-a --> t:a\nA1 --> endx\n');
    assert.equal(toMermaid(parseMermaid(text)), 'flowchart TD\nt:a[[t:a]]\nrun-a\nA1\nendx\nrun-a --> t:a\nA1 --> endx\n');
  });
});

describe('flowchart-to-dag — a node printed by an alias reads back by its name', () => {
  const names = ['A', 't:a', 'a b', 'a;b', 'a@b', 'a[b]', 'x-->y', 'a→b', 'end', 'href', 'タスク 1', '`x', '"q"', 'a b_2', 'a_b', 'é b', 'a😀b'];

  it('keeps a jaren-dag\'s task names and links through toMermaid and back', () => {
    const back = transformJson(toDag, parseMermaid(dagText(names)));
    assert.deepEqual(Object.keys(back.nodes), names);
    assert.deepEqual(Object.values(back.nodes).map((n) => n.run), names);
    assert.deepEqual(back.edges.map((/** @type {any} */ e) => [e.from, e.to]), names.slice(1).map((to, i) => [names[i], to]));
  });

  it('names each node exactly as flowchartNames does', () => {
    for (const text of [
      dagText(names),
      F('a_b["a b"]\na_b_2["a b"]\na_b --> a_b_2'),
      F('a_b["a b"]\nZ["a_b"]'),
      F('x_y["x y"]\nx_y_7["x;y"]\n_end_["end"]\nt_a["t:a"]\nq_["#34;q"]\nw["w x"]'),
      F('task_1[task]\ntask_2[task]\nretry_2[retry]\n_end[end]\nend_2[end]\nb_["#96;b;"]'),
      F('run_a[run-a]\nsend_mail[send-mail]\napi_gateway[api gateway]\nx_y["x.y"]\na_b_c["a b-c"]'),
      F('a_b["a𐐀b"]\nb_[b٣]\n_href[href]\nend_t["end:t"]\nc_d[c→d]\ne__2["e𝐀"]'),
    ]) {
      const doc = parseMermaid(text);
      const ast = /** @type {any} */ (doc.ast);
      const js = flowchartNames(ast);
      const dag = transformJson(toDag, doc);
      assert.deepEqual(Object.keys(dag.nodes), ast.nodes.map((/** @type {any} */ n) => js.get(n.id) ?? n.id), text);
    }
  });

  it('keeps the ids as read where a name would be taken twice, or is another node\'s id', () => {
    assert.deepEqual(Object.keys(transformJson(toDag, parseMermaid(F('a_b["a b"]\na_b_2["a b"]'))).nodes), ['a_b', 'a_b_2']);
    assert.deepEqual(Object.keys(transformJson(toDag, parseMermaid(F('a_b["Z"]\nZ_["Z"]\nZ'))).nodes), ['a_b', 'Z_', 'Z']);
  });

  it('keeps a hand-written id that is no alias of its label, and maps one that is', () => {
    assert.deepEqual(Object.keys(transformJson(toDag, parseMermaid(F('w["w x"]\nw_x["w x"]'))).nodes), ['w', 'w x']);
    // a name Mermaid reads as an id prints as it stands, so `task_2` labelled
    // `task` and `run_a` labelled `run-a` are no aliases of it; `_end`
    // labelled `end` is
    assert.deepEqual(Object.keys(transformJson(toDag, parseMermaid(F('task_1[task]\ntask_2[task]\nretry_2[retry]\n_end[end]\nrun_a[run-a]\nt_a[t:a]'))).nodes),
      ['task_1', 'task_2', 'retry_2', 'end', 'run_a', 't_a']);
  });
});

describe('the drawing — a node printed by an alias is drawn by its name', () => {
  /** Node ids and edge ends as the drawing marks them. */
  const marks = (/** @type {string} */ source) => {
    const svg = renderToString(renderMermaid(source));
    const text = (/** @type {string} */ value) => value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    const ids = [...svg.matchAll(/ data-id="([^"]*)"/g)].map((m) => text(m[1]));
    const ends = [...svg.matchAll(/ data-from="([^"]*)" data-to="([^"]*)"/g)].map((m) => [text(m[1]), text(m[2])]);
    return { ids, ends };
  };

  it('marks a jaren-dag\'s nodes and links by their task names, as flowchart-to-dag names them', () => {
    const text = dagText(['a b', 'x;y', 'end']);
    assert.deepEqual(marks(text), { ids: ['a b', 'x;y', 'end'], ends: [['a b', 'x;y'], ['x;y', 'end']] });
  });

  it('names each node exactly as flowchart-to-dag does, an ambiguous name kept as the id', () => {
    for (const body of ['run_a[run-a]\nrun_a --> api_gateway[api gateway]', 'a_b["a b"]\na_b --> Z', 'a_b["a b"]\na_b_2["a b"]', 'a_b["Z"]\nZ_["Z"]\nZ', 'task_2[task]\n_end[end]',
      'x_y["x;y"]\nclass x_y c\nclick x_y href "https://example.com"', 'A --> B']) {
      const source = F(body);
      assert.deepEqual(marks(source).ids, Object.keys(transformJson(toDag, parseMermaid(source)).nodes), body);
    }
  });

  it('keeps a node whose name is a subgraph\'s id by its id', () => {
    assert.deepEqual(marks(F('_end[end]\nsubgraph end\n_end\nend')).ids, ['_end']);
    assert.deepEqual(marks(F('_end[end]\nsubgraph T\n_end\nend')).ids, ['end']);
  });
});

describe('toMermaid — a flowchart label Mermaid reads only quoted or coded', () => {
  it('quotes a node label, a link label and a subgraph title holding an `@`', () => {
    assert.equal(printed('A[a@b] -->|c@d| B\nsubgraph S [e@f]\nB\nend'),
      'flowchart TD\nA["a@b"]\nB\nsubgraph S ["e@f"]\n  B\nend\nA -->|"c@d"| B\n');
  });

  it('prints a backtick opening a quoted label that is no markdown string as `#96;`', () => {
    const ast = chain(['A']);
    ast.nodes[0].label = '`x;';
    const text = toMermaid(ast);
    assert.equal(text, 'flowchart TD\nA["#96;x;"]\n');
    assert.equal(/** @type {any} */ (parseMermaid(text).ast).nodes[0].label, '#96;x;');
    ast.nodes[0].label = '`x';
    assert.equal(toMermaid(ast), 'flowchart TD\nA[`x]\n');
    ast.nodes[0].label = '`x`';
    assert.equal(toMermaid(ast), 'flowchart TD\nA["`x`"]\n');
  });
});
