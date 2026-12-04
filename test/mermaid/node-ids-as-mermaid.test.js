//@ts-check
/**
 * Flowchart node ids as Mermaid's lexer reads them: the tokens it joins with
 * no blank between (a run of letters, digits and `!"#$%&'*+.`?\_/`, a `-` not
 * before `>`, `-` or `.`, a `:` but `:::`, `,`, `*`, `&`, `#`, digits and
 * letters), each new token yielding to a link, a keyword after the first, a
 * quote or an entity code; a class name after `:::` read the same way; `&`
 * joining a group only with blanks on both sides; a plain link only as one
 * of Mermaid's link runs. And what `dag-to-flowchart` and `toMermaid` print
 * for a task id `t:<id>`. Each reading and each refusal here was checked
 * against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { parseMermaid, toMermaid, diagramDocument } from '@jarenjs/mermaid';
import { transformJson } from '@jarenjs/json/jslt';

const F = (/** @type {string} */ body) => `flowchart TD\n${body}`;
/** Node ids, edges as [from, to, stroke, head, tail], class assignments as [node, name]. */
const read = (/** @type {string} */ source) => {
  const a = /** @type {any} */ (parseMermaid(source).ast);
  return {
    ids: a.nodes.map((/** @type {any} */ n) => n.id),
    edges: a.edges.map((/** @type {any} */ e) => [e.from, e.to, e.stroke, e.head, e.tail]),
    classes: a.classes.map((/** @type {any} */ c) => [c.node, c.name]),
  };
};
const ids = (/** @type {string} */ body) => read(F(body)).ids;

/**
 * @param {string} body
 * @param {string} msgid
 * @param {object} params
 */
function refuses(body, msgid, params) {
  assert.throws(() => parseMermaid(F(body)), (/** @type {any} */ error) => {
    assert.equal(error.name, 'MermaidParseError', body);
    assert.deepEqual([error.msgid, error.line, error.params], [msgid, 2, params], body);
    return true;
  });
}

describe('flowchart — a node id holding what Mermaid\'s lexer joins into one', () => {
  it('reads task ids written `t:<id>`, with their labels, as Mermaid reads them', () => {
    const a = /** @type {any} */ (parseMermaid(F('t:a[[t:a]]\nt:b[[t:b]]\nt:a --> t:b')).ast);
    assert.deepEqual(a.nodes.map((/** @type {any} */ n) => [n.id, n.label, n.shape]), [['t:a', 't:a', 'subroutine'], ['t:b', 't:b', 'subroutine']]);
    assert.deepEqual(a.edges.map((/** @type {any} */ e) => [e.from, e.to]), [['t:a', 't:b']]);
  });

  it('reads each character Mermaid reads in an id, at its start, middle and end', () => {
    for (const c of [':', '-', '.', '&', '/', '\\', '?', '!', '*', '+', '#', '$', '%', ',', '`', '_', "'"]) {
      assert.deepEqual(ids(`${c}a --> b`), [`${c}a`, 'b'], `start ${c}`);
      assert.deepEqual(ids(`a${c}b --> c`), [`a${c}b`, 'c'], `middle ${c}`);
      assert.deepEqual(ids(`a${c} --> b`), [`a${c}`, 'b'], `end ${c}`);
      assert.deepEqual(ids(`b --> a${c}b`), ['b', `a${c}b`], `target ${c}`);
    }
    for (const c of ['"', 'é']) assert.deepEqual(ids(`a${c}b --> c`), [`a${c}b`, 'c'], c);
    assert.deepEqual(ids('a:[x] --> b'), ['a:', 'b']);
    assert.deepEqual(ids('a-[x] --> b'), ['a-', 'b']);
    assert.deepEqual(ids('a.(x) --> b'), ['a.', 'b']);
    assert.deepEqual(ids('a/{x} --> b'), ['a/', 'b']);
    assert.deepEqual(ids('`t:a` --> b'), ['`t:a`', 'b']);
    assert.deepEqual(ids('t:a@{ shape: rect } --> b'), ['t:a', 'b']);
    assert.deepEqual(ids('A e1@--> t:a'), ['A', 't:a']);
  });

  it('ends an id where Mermaid\'s lexer reads a link, as Mermaid reads it', () => {
    assert.deepEqual(read(F('a-b-->c')).edges, [['a-b', 'c', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('A.B-->C')).edges, [['A.B', 'C', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('A-->B.C')).edges, [['A', 'B.C', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('A-->-B')).edges, [['A', '-B', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('a:-->b')).edges, [['a:', 'b', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('a.-->b')).edges, [['a.', 'b', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('a.-.->b')).edges, [['a.', 'b', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(read(F('a:.->b')).edges, [['a:', 'b', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(read(F('a:<-->b')).edges, [['a:', 'b', 'solid', 'arrow', 'arrow']]);
    // where a token starts after the first, a tail mark's letter is the link's
    assert.deepEqual(read(F('1x-->b')).edges, [['1', 'b', 'solid', 'arrow', 'cross']]);
    assert.deepEqual(read(F('t:x-->b')).edges, [['t:', 'b', 'solid', 'arrow', 'cross']]);
    assert.deepEqual(read(F('éx-->b')).edges, [['é', 'b', 'solid', 'arrow', 'cross']]);
    assert.deepEqual(read(F('a:o--ob')).edges, [['a:', 'b', 'solid', 'circle', 'circle']]);
    assert.deepEqual(ids('a->b] --> c'), ['a-', 'c']);
    for (const body of ['a-x --> b', 'a-o --> b', 'a-v --> b', 'a-end --> b', 'a:default --> b', 'a:end2 --> b', 'a::b --> c', 'a:b:c --> d', 'a:-b --> c', 'a..b --> c', 'a&&b --> c', 'a&-b --> c']) {
      assert.deepEqual(ids(body), [body.slice(0, body.indexOf(' ')), body.slice(body.lastIndexOf(' ') + 1)], body);
    }
  });

  it('still reads every link and style form beside them as before', () => {
    assert.deepEqual(read(F('A---B')).edges, [['A', 'B', 'solid', 'none', 'none']]);
    assert.deepEqual(read(F('A-->B')).edges, [['A', 'B', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('A-.->B')).edges, [['A', 'B', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(read(F('A==>B')).edges, [['A', 'B', 'thick', 'arrow', 'none']]);
    assert.deepEqual(read(F('A~~~B')).edges, [['A', 'B', 'invisible', 'none', 'none']]);
    assert.deepEqual(read(F('A--text-->B')).edges, [['A', 'B', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('A-- text --> B')).edges, [['A', 'B', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('a-.b.->c')).edges, [['a', 'c', 'dotted', 'arrow', 'none']]);
    assert.deepEqual(read(F('A --x B')).edges, [['A', 'B', 'solid', 'cross', 'none']]);
    assert.deepEqual(read(F('Ao--oB')).edges, [['Ao', 'B', 'solid', 'circle', 'none']]);
    assert.deepEqual(read(F('A -.- B')).edges, [['A', 'B', 'dotted', 'none', 'none']]);
    assert.deepEqual(read(F('A .- B')).edges, [['A', 'B', 'dotted', 'none', 'none']]);
    assert.deepEqual(read(F('A <==> B')).edges, [['A', 'B', 'thick', 'arrow', 'arrow']]);
    assert.deepEqual(read(F('A ----> B')).edges, [['A', 'B', 'solid', 'arrow', 'none']]);
    assert.deepEqual(read(F('A:::cls')), { ids: ['A'], edges: [], classes: [['A', 'cls']] });
    // where an id starts, a lone `x` or `o` before a link's run is the link's
    // mark, as Mermaid lexes it, so `x-->y` opens with a link and is refused
    assert.throws(() => read(F('x-->y')), { name: 'MermaidParseError', msgid: 'mermaid/flowchart/link-first' });
  });

  it('reads a class name after `:::` the same way', () => {
    assert.deepEqual(read(F('A:::my-class --> B')).classes, [['A', 'my-class']]);
    assert.deepEqual(read(F('t:a:::cls --> b')), { ids: ['t:a', 'b'], edges: [['t:a', 'b', 'solid', 'arrow', 'none']], classes: [['t:a', 'cls']] });
    assert.deepEqual(read(F('A:::c&B --> C')).classes, [['A', 'c&B']]);
    assert.deepEqual(read(F('x:y:::z & w --> v')).ids, ['x:y', 'w', 'v']);
  });

  it('joins a group at an `&` with blanks on both sides only, as Mermaid reads it', () => {
    assert.deepEqual(ids('A&B & C --> D'), ['A&B', 'C', 'D']);
    assert.deepEqual(ids('A & B&C --> D'), ['A', 'B&C', 'D']);
    assert.deepEqual(ids('A --> B&C'), ['A', 'B&C']);
    assert.deepEqual(ids('A  &  B --> C'), ['A', 'B', 'C']);
    assert.deepEqual(ids('A[x] & B --> C'), ['A', 'B', 'C']);
    refuses('A &B --> C', 'mermaid/flowchart/expected-link', { rest: '&B --> C' });
    refuses('A& B --> C', 'mermaid/flowchart/expected-link', { rest: 'B --> C' });
    refuses('A[x]&B --> C', 'mermaid/flowchart/expected-link', { rest: '&B --> C' });
  });

  it('refuses what Mermaid refuses there, as before or newly', () => {
    refuses('t#58;a', 'mermaid/flowchart/expected-link', { rest: '#58;a' });
    refuses('t#58;a --> b', 'mermaid/flowchart/expected-link', { rest: '#58;a --> b' });
    refuses('a:end --> b', 'mermaid/flowchart/expected-link', { rest: 'end --> b' });
    refuses('a:class --> b', 'mermaid/flowchart/expected-link', { rest: 'class --> b' });
    refuses('1end --> b', 'mermaid/flowchart/expected-link', { rest: 'end --> b' });
    refuses('a=b --> c', 'mermaid/flowchart/expected-link', { rest: '=b --> c' });
    refuses('a~b', 'mermaid/flowchart/expected-link', { rest: '~b' });
    refuses('a@b --> c', 'mermaid/flowchart/expected-link', { rest: '@b --> c' });
    refuses('a--b', 'mermaid/flowchart/expected-link', { rest: '--b' });
    refuses('A --> --B', 'mermaid/flowchart/expected-node', {});
    // runs that are none of Mermaid's links
    refuses('A .. B', 'mermaid/flowchart/expected-link', { rest: '.. B' });
    refuses('A =- B', 'mermaid/flowchart/expected-link', { rest: '=- B' });
    refuses('A .= B', 'mermaid/flowchart/expected-link', { rest: '.= B' });
    refuses('a:.-->b', 'mermaid/flowchart/unterminated-shape', { opener: '>', id: '-' });
  });
});

describe('dag-to-flowchart and toMermaid — a task id `t:<id>`', () => {
  it('prints text that reads back with the same ids, labels and wiring', () => {
    const toFlowchart = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/dag-to-flowchart.jslt.json', import.meta.url), 'utf8'));
    const dag = { $dag: '0.1', nodes: { 't:a': { kind: 'task', run: 'a' }, 't:b': { kind: 'task', run: 'b' } }, edges: [{ from: 't:a', to: 't:b' }] };
    const text = toMermaid(diagramDocument('flowchart', {}, transformJson(toFlowchart, dag), { hash: '0', direction: 'TD', title: null }));
    assert.equal(text, 'flowchart TD\nt:a[[t:a]]\nt:b[[t:b]]\nt:a --> t:b\n');
    const back = /** @type {any} */ (parseMermaid(text).ast);
    assert.deepEqual(back.nodes.map((/** @type {any} */ n) => [n.id, n.label, n.shape]), [['t:a', 't:a', 'subroutine'], ['t:b', 't:b', 'subroutine']]);
    assert.deepEqual(back.edges.map((/** @type {any} */ e) => [e.from, e.to]), [['t:a', 't:b']]);
  });
});
