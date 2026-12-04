//@ts-check
/**
 * Flowchart node ids as Mermaid's lexer reads them: a character past ASCII
 * in an id is a letter of the Basic Multilingual Plane (no digit past ASCII,
 * mark, symbol, blank or character past U+FFFF); a keyword where an id would
 * start is refused with the word it is (`end:t`, `href`), but where Mermaid
 * reads an id (`endx`, `End`, `href:t`, `href;`); `accTitle` and `accDescr`
 * lines are read and set aside. `toMermaid` prints each refused id by an
 * alias, and `flowchart-to-dag` reads the name back. Each reading and each
 * refusal here was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { parseMermaid, toMermaid, diagramDocument } from '@jarenjs/mermaid';
import { transformJson } from '@jarenjs/json/jslt';
import { flowchartAlias, readsAsFlowchartId } from '../../components/mermaid/src/flowchart-names.js';

const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
const ids = (/** @type {string} */ source) => /** @type {any} */ (parseMermaid(source).ast).nodes.map((/** @type {any} */ n) => n.id);
const toDag = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/flowchart-to-dag.jslt.json', import.meta.url), 'utf8'));
const toFlowchart = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/dag-to-flowchart.jslt.json', import.meta.url), 'utf8'));

/**
 * @param {string} source
 * @param {string} msgid
 * @param {object} [params]
 */
function refuses(source, msgid, params) {
  assert.throws(() => parseMermaid(source), (/** @type {any} */ error) => {
    assert.equal(error.name, 'MermaidParseError', source);
    assert.equal(error.msgid, msgid, source);
    if (params !== undefined) assert.deepEqual(error.params, params, source);
    return true;
  });
}

describe('flowchart — the characters of a node id', () => {
  it('reads a letter past ASCII, alone or among others', () => {
    assert.deepEqual(ids(F('aéb --> z')), ['aéb', 'z']);
    assert.deepEqual(ids(F('é --> Ω1')), ['é', 'Ω1']);
    assert.deepEqual(ids(F('タスク --> 任务')), ['タスク', '任务']);
  });

  it('refuses a digit past ASCII, a mark, a symbol, a wide blank and a character past U+FFFF', () => {
    for (const id of ['a٣b', 'ab٣', 'a²b', 'áb', 'a→b', 'a×b', 'a b', 'a b', 'a𐐀b', 'a𝐀b', 'a😀b']) {
      refuses(F(`${id} --> z`), 'mermaid/flowchart/expected-link');
    }
  });
});

describe('flowchart — a keyword where a node id would start', () => {
  it('refuses the keyword, naming it', () => {
    const cases = [
      ['href --> z', 'href'], ['z --> call', 'call'], ['z & click --> y', 'click'],
      ['end --> z', 'end'], ['end:t --> z', 'end'], ['end-t --> z', 'end'], ['end.t --> z', 'end'], ['z --> endé', 'end'],
      ['end[x] --> z', 'end'], ['z --> end;', 'end'], ['a --> b & end', 'end'],
      ['interpolate --> z', 'interpolate'], ['_self:t --> z', '_self'], ['z --> _blank[x]', '_blank'],
      ['_parent --> z', '_parent'], ['_top --> z', '_top'], ['z --> style', 'style'], ['z --> classDef', 'classDef'],
      ['z --> class:t', 'class'], ['z --> linkStyle', 'linkStyle'], ['graph --> z', 'graph'], ['flowchart-elk --> z', 'flowchart'],
      ['z --> subgraph', 'subgraph'], ['swimlane-beta --> z', 'swimlane-beta'],
      ['z --> accTitle:t', 'accTitle'], ['z --> accDescr{x}', 'accDescr'],
    ];
    for (const [line, word] of cases) refuses(F(line), 'mermaid/flowchart/keyword-id', { word });
  });

  it('reads an id that only opens with a keyword\'s letters, or a keyword in another case', () => {
    assert.deepEqual(ids(F('endx --> end_\nend1 --> _selfie')), ['endx', 'end_', 'end1', '_selfie']);
    assert.deepEqual(ids(F('End --> END\nStyle --> HREF')), ['End', 'END', 'Style', 'HREF']);
    assert.deepEqual(ids(F('swimlane --> elk\nlink --> default')), ['swimlane', 'elk', 'link', 'default']);
  });

  it('reads href, call and click before no blank as an id: `href:t`, `call[x]`, and `href;` that a `;` ends', () => {
    assert.deepEqual(ids(F('href:t --> z\nz --> call[x]\nclick:t --> y')), ['href:t', 'z', 'call', 'click:t', 'y']);
    assert.deepEqual(ids(F('z --> href;')), ['z', 'href']);
    assert.deepEqual(ids(F('z --> href; a --> b')), ['z', 'href', 'a', 'b']);
  });
});

describe('flowchart — accessible title and description lines', () => {
  it('reads them and sets them aside, a link run in them included', () => {
    assert.deepEqual(ids(F('accTitle: a -- b\naccDescr: x --> y\na --> b')), ['a', 'b']);
    assert.deepEqual(ids(F('accTitle:t --> z\naccTitle : x\naccDescr:\nb --> c')), ['b', 'c']);
    assert.deepEqual(ids(F('accDescr {\n  x --> y\n  more\n}\na --> b')), ['a', 'b']);
    assert.deepEqual(ids(F('accDescr { one line }\na --> b')), ['a', 'b']);
    assert.deepEqual(ids(F('accTitle: t; a --> b')), []);
  });

  it('reads accTitle as a node where no `:` follows it', () => {
    assert.deepEqual(ids(F('accTitle --> b\nz --> accDescr')), ['accTitle', 'b', 'z', 'accDescr']);
    refuses(F('accTitle x'), 'mermaid/flowchart/expected-link');
  });
});

describe('toMermaid — an id Mermaid refuses prints by an alias that reads back by its name', () => {
  it('aliases the ids the reader refuses, with ASCII digits only', () => {
    for (const [id, alias] of [['a٣b', 'a_b'], ['a→b', 'a_b'], ['a𐐀b', 'a_b'], ['é٣', 'é_'], ['end:t', 'end_t'], ['href', '_href'], ['call', '_call']]) {
      assert.equal(readsAsFlowchartId(id), false, id);
      assert.equal(flowchartAlias(id), alias, id);
      assert.deepEqual(ids(F(`${alias} --> z`)), [alias, 'z'], alias);
    }
    for (const id of ['href:t', 'aéb', 'タスク', 'End']) assert.equal(readsAsFlowchartId(id), true, id);
  });

  it('keeps those names through dag-to-flowchart, toMermaid and flowchart-to-dag', () => {
    const names = ['a٣b', 'a→b', 'a×b', 'a𐐀b', 'é٣', 'end:t', 'end-t', 'href', 'call', '_self', 'áb', 'x y'];
    const tasks = Object.fromEntries(names.map((name) => [name, { kind: 'task', run: name }]));
    const dag = { $dag: '0.1', nodes: tasks, edges: names.slice(1).map((to, i) => ({ from: names[i], to })) };
    const text = toMermaid(diagramDocument('flowchart', {}, transformJson(toFlowchart, dag), { hash: '0', direction: 'TD', title: null }));
    const back = transformJson(toDag, parseMermaid(text));
    assert.deepEqual(Object.keys(back.nodes), names);
    assert.deepEqual(back.edges.map((/** @type {any} */ e) => [e.from, e.to]), names.slice(1).map((to, i) => [names[i], to]));
  });
});
