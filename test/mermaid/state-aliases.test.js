//@ts-check
/**
 * What `toMermaid` prints for a state whose id Mermaid's state lexer cannot
 * read (a `-`, `:`, `{` or blank in it, a `"` or `;` this reader reads as no
 * part of one, a `#` or `%%` opening it, a keyword's word): the alias form
 * `state "<label>" as <alias>`, declared before the alias is used, its label
 * the state's own label or, without one, its id; the alias the id with each
 * such character as `_` (a `_` before a keyword's), `_2`, `_3`, … where that
 * names another state. A diagram whose ids Mermaid reads prints as before.
 * Each printed text here was checked against Mermaid 11, which reads it.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { parseMermaid, toMermaid, diagramDocument, renderMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';
import { transformJson } from '@jarenjs/json/jslt';

const toState = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/workflow-to-state.jslt.json', import.meta.url), 'utf8'));
const toWorkflow = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/state-to-workflow.jslt.json', import.meta.url), 'utf8'));
const machineText = (/** @type {any} */ machine) =>
  toMermaid(diagramDocument('state', {}, transformJson(toState, machine), { hash: '0', direction: null, title: null }));
const printed = (/** @type {string} */ body) => toMermaid(parseMermaid(`stateDiagram-v2\n${body}`));
/** States as [id, label, parent], transitions as [from, to, label]. */
const tree = (/** @type {string} */ text) => {
  const a = /** @type {any} */ (parseMermaid(text).ast);
  return {
    states: a.states.map((/** @type {any} */ s) => [s.id, s.label, s.parent ?? null]),
    transitions: a.transitions.map((/** @type {any} */ t) => [t.from, t.to, t.label]),
  };
};

describe('toMermaid — a state id Mermaid cannot read prints by an alias', () => {
  it('prints a workflow\'s `run-<branch>` states as Mermaid reads them, their names as labels', () => {
    const text = machineText({
      initial: 'ready',
      states: ['ready', 'run-stop', 'run-continue', 'done'],
      transitions: [
        { from: 'ready', event: 'stop', to: 'run-stop' },
        { from: 'ready', event: 'go', to: 'run-continue' },
        { from: 'run-continue', event: 'next', to: 'run-stop' },
        { from: 'run-stop', event: 'end', to: 'done' },
      ],
    });
    assert.equal(text, 'stateDiagram-v2\nready\nstate "run-stop" as run_stop\nstate "run-continue" as run_continue\ndone\n'
      + '[*] --> ready\nready --> run_stop : stop\nready --> run_continue : go\nrun_continue --> run_stop : next\nrun_stop --> done : end\n');
    assert.deepEqual(tree(text), {
      states: [['ready', 'ready', null], ['run_stop', 'run-stop', null], ['run_continue', 'run-continue', null], ['done', 'done', null]],
      transitions: [['[*]', 'ready', null], ['ready', 'run_stop', 'stop'], ['ready', 'run_continue', 'go'], ['run_continue', 'run_stop', 'next'], ['run_stop', 'done', 'end']],
    });
  });

  it('prints a `t:a` state, where it threw', () => {
    const text = machineText({ initial: 't:a', states: ['t:a', 't:b'], transitions: [{ from: 't:a', event: 'go', to: 't:b' }] });
    assert.equal(text, 'stateDiagram-v2\nstate "t:a" as t_a\nstate "t:b" as t_b\n[*] --> t_a\nt_a --> t_b : go\n');
    assert.deepEqual(tree(text).states, [['t_a', 't:a', null], ['t_b', 't:b', null]]);
  });

  it('prints a composite state by its alias, its members under it', () => {
    const text = printed('state run-a {\n  x --> y\n}\nready --> run-a');
    assert.equal(text, 'stateDiagram-v2\nstate "run-a" as run_a\nstate run_a {\n  x\n  y\n}\nready\nstate run_a {\n  x --> y\n}\nready --> run_a\n');
    assert.deepEqual(tree(text).states, [['run_a', 'run-a', null], ['x', 'x', 'run_a'], ['y', 'y', 'run_a'], ['ready', 'ready', null]]);
  });

  it('labels the alias with the state\'s own label, its `"` as `#quot;`', () => {
    assert.equal(printed('run-a : running a\nready --> run-a'), 'stateDiagram-v2\nstate "running a" as run_a\nready --> run_a\n');
    const doc = parseMermaid('stateDiagram-v2\nrun-a --> b');
    /** @type {any} */ (doc.ast).states[0].label = 'say "hi"';
    assert.equal(toMermaid(doc), 'stateDiagram-v2\nstate "say #quot;hi#quot;" as run_a\nrun_a --> b\n');
  });

  it('numbers an alias that names another state or an earlier alias, in the order the states are listed', () => {
    assert.equal(printed('run_a --> run-a'), 'stateDiagram-v2\nrun_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2\n');
    assert.equal(printed('run-a --> run_a\nrun_a --> run-a_2'),
      'stateDiagram-v2\nstate "run-a" as run_a_2\nrun_a\nstate "run-a_2" as run_a_2_2\nrun_a_2 --> run_a\nrun_a --> run_a_2_2\n');
  });

  it('aliases an id Mermaid reads as a keyword', () => {
    assert.equal(printed('default --> b'), 'stateDiagram-v2\nstate "default" as _default\n_default --> b\n');
  });

  it('prints every id Mermaid reads as before', () => {
    assert.equal(printed('a.b --> c\nc --> [*]'), 'stateDiagram-v2\na.b --> c\nc --> [*]\n');
    assert.equal(printed('default1 --> b\nclass1 --> c'), 'stateDiagram-v2\ndefault1 --> b\nclass1 --> c\n');
    assert.equal(printed('idle --> busy : start\nbusy --> idle'), 'stateDiagram-v2\nidle --> busy : start\nbusy --> idle\n');
  });
});

describe('state-to-workflow — a state printed by an alias reads back by its name', () => {
  const roundTrip = (/** @type {any} */ machine) => transformJson(toWorkflow, parseMermaid(machineText(machine)));
  const chain = (/** @type {string[]} */ states) => ({
    initial: states[0], states,
    transitions: states.slice(1).map((to, i) => ({ from: states[i], event: `e${i}`, to })),
  });

  it('keeps a workflow\'s `run-<branch>` names through toMermaid and back', () => {
    const machine = {
      initial: 'ready',
      states: ['ready', 'run-stop', 'run-continue', 'done'],
      transitions: [
        { from: 'ready', event: 'stop', to: 'run-stop' },
        { from: 'ready', event: 'go', guard: '$.ok', to: 'run-continue', effects: [{ run: 'fetch' }] },
        { from: 'run-continue', event: 'next', to: 'run-stop' },
        { from: 'run-stop', event: 'end', to: 'done' },
      ],
    };
    assert.deepEqual(roundTrip(machine), machine);
  });

  it('keeps a `t:a` name, a name beside one its alias would take, and a keyword name', () => {
    for (const states of [['t:a', 't:b'], ['run_a', 'run-a'], ['run-a', 'run_a', 'run-a_2'], ['default', 'b']]) {
      assert.deepEqual(roundTrip(chain(states)), chain(states), states.join(' '));
    }
  });

  it('inverts the printer\'s alias for every character and keyword it aliases', () => {
    for (const name of ['a-b', 'a:b', 'a{b', 'a b', 'a\tb', 'a;b', '#a', '-a', 'a-', 'state', 'note', 'class', 'click.x', 'href', 'default-x', 'x-y_2']) {
      assert.deepEqual(roundTrip(chain(['start', name])), chain(['start', name]), name);
    }
  });

  it('keeps the ids as read where a name would be taken twice, or is another state\'s id', () => {
    const workflow = (/** @type {string} */ body) => transformJson(toWorkflow, parseMermaid(`stateDiagram-v2\n${body}`));
    assert.deepEqual(workflow('state "run-a" as run_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2').states, ['run_a', 'run_a_2']);
    assert.deepEqual(workflow('state "x-y" as x_y\nx-y --> x_y').states, ['x_y', 'x-y']);
  });

  it('keeps a hand-written alias that is not the printer\'s, and maps one that is', () => {
    const workflow = (/** @type {string} */ body) => transformJson(toWorkflow, parseMermaid(`stateDiagram-v2\n${body}`));
    assert.deepEqual(workflow('state "run-a" as r\n[*] --> r'), { initial: 'r', states: ['r'], transitions: [] });
    assert.deepEqual(workflow('state "x" as x_2\n[*] --> x_2'), { initial: 'x_2', states: ['x_2'], transitions: [] });
    assert.deepEqual(workflow('state "Long name" as Long_name\n[*] --> Long_name'), { initial: 'Long name', states: ['Long name'], transitions: [] });
    assert.deepEqual(workflow('idle --> busy : start\nbusy --> idle').states, ['idle', 'busy']);
  });
});

describe('the drawing — a state printed by an alias is drawn by its name', () => {
  /** Node ids and edge ends as the drawing marks them, the `[*]` marks aside. */
  const marks = (/** @type {string} */ source) => {
    const svg = renderToString(renderMermaid(source));
    const ids = [...svg.matchAll(/ data-id="([^"]*)"/g)].map((m) => m[1]).filter((id) => !id.startsWith('__'));
    const ends = [...svg.matchAll(/ data-from="([^"]*)" data-to="([^"]*)"/g)].map((m) => [m[1], m[2]]);
    return { ids, ends };
  };
  const workflowStates = (/** @type {string} */ source) => transformJson(toWorkflow, parseMermaid(source)).states;

  it('marks a workflow\'s `run-<branch>` states and their transitions by name, as state-to-workflow names them', () => {
    const text = machineText({
      initial: 'ready', states: ['ready', 'run-stop', 'done'],
      transitions: [{ from: 'ready', event: 'stop', to: 'run-stop' }, { from: 'run-stop', event: 'end', to: 'done' }],
    });
    assert.deepEqual(marks(text), { ids: ['ready', 'run-stop', 'done'], ends: [['__start', 'ready'], ['ready', 'run-stop'], ['run-stop', 'done']] });
  });

  it('names each state exactly as state-to-workflow does, an ambiguous name kept as the id', () => {
    for (const body of ['state "run-a" as run_a\nready --> run_a', 'state "t:a" as t_a\nt_a --> b', 'run_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2',
      'state "run-a" as run_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2', 'state "x-y" as x_y\nx-y --> x_y', 'state "default" as _default\n_default --> b',
      'state "Long name" as Long_name\nLong_name --> b', 'state "run-a" as r\nr --> b', 'state "x" as x_2\nx_2 --> b', 'idle --> busy : start\nbusy --> idle']) {
      const source = `stateDiagram-v2\n${body}`;
      assert.deepEqual(marks(source).ids, workflowStates(source), body);
    }
  });
});
