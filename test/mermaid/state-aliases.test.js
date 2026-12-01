//@ts-check
/**
 * What `toMermaid` prints for a state whose id Mermaid's state lexer cannot
 * read (a `-`, `:`, `{` or blank in it, a `"` or `;` in it, a `#` or `%%`
 * opening it, a keyword's word): the alias form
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
const toStatechart = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/state-to-statechart.jslt.json', import.meta.url), 'utf8'));
const fromStatechart = JSON.parse(readFileSync(new URL('../../components/mermaid/stylesheets/statechart-to-state.jslt.json', import.meta.url), 'utf8'));
const machineText = (/** @type {any} */ machine) =>
  toMermaid(diagramDocument('state', {}, transformJson(toState, machine), { hash: '0', direction: null, title: null }));
const printed = (/** @type {string} */ body) => toMermaid(parseMermaid(`stateDiagram-v2\n${body}`));
/**
 * A state diagram read from `body`, each state id `names` maps renamed: a
 * state named as no transition Mermaid reads can name it (`run-a`).
 * @param {string} body
 * @param {Record<string, string>} names
 */
const renamed = (body, names) => {
  const doc = parseMermaid(`stateDiagram-v2\n${body}`);
  const name = (/** @type {any} */ id) => (id != null && Object.hasOwn(names, id) ? names[id] : id);
  const ast = /** @type {any} */ (doc.ast);
  for (const st of ast.states) {
    if (st.label === st.id) st.label = name(st.id);
    st.id = name(st.id);
    if (st.parent !== undefined) st.parent = name(st.parent);
  }
  for (const t of ast.transitions) Object.assign(t, { from: name(t.from), to: name(t.to), parent: name(t.parent) });
  return doc;
};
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
    const text = toMermaid(renamed('state run_A {\n  x --> y\n}\nready --> run_A', { run_A: 'run-a' }));
    assert.equal(text, 'stateDiagram-v2\nstate "run-a" as run_a\nstate run_a {\n  x\n  y\n}\nready\nstate run_a {\n  x --> y\n}\nready --> run_a\n');
    assert.deepEqual(tree(text).states, [['run_a', 'run-a', null], ['x', 'x', 'run_a'], ['y', 'y', 'run_a'], ['ready', 'ready', null]]);
  });

  it('labels the alias with the state\'s own label, its `"` as `#quot;`', () => {
    assert.equal(toMermaid(renamed('run_A : running a\nready --> run_A', { run_A: 'run-a' })), 'stateDiagram-v2\nstate "running a" as run_a\nready --> run_a\n');
    const doc = renamed('run_A --> b', { run_A: 'run-a' });
    /** @type {any} */ (doc.ast).states[0].label = 'say "hi"';
    assert.equal(toMermaid(doc), 'stateDiagram-v2\nstate "say #quot;hi#quot;" as run_a\nrun_a --> b\n');
  });

  it('numbers an alias that names another state or an earlier alias, in the order the states are listed', () => {
    assert.equal(toMermaid(renamed('run_a --> run_A', { run_A: 'run-a' })), 'stateDiagram-v2\nrun_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2\n');
    assert.equal(toMermaid(renamed('run_A --> run_a\nrun_a --> run_A_2', { run_A: 'run-a', run_A_2: 'run-a_2' })),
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

  it('keeps a `t:a` name, a name beside one its alias would take, a keyword name, and a name holding a `"` or a line break', () => {
    for (const states of [['t:a', 't:b'], ['run_a', 'run-a'], ['run-a', 'run_a', 'run-a_2'], ['default', 'b'],
      ['say "hi"', 'a\nb', 'x"\ny'], ['a#quot;b', 'a"b'], ['a\nb', 'a b'], ['a_b', 'a"b', 'a\nb']]) {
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
    assert.deepEqual(workflow('state "x-y" as x_y\nstate "x-y" as x-y').states, ['x_y', 'x-y']);
  });

  it('keeps a hand-written alias that is not the printer\'s, and maps one that is', () => {
    const workflow = (/** @type {string} */ body) => transformJson(toWorkflow, parseMermaid(`stateDiagram-v2\n${body}`));
    assert.deepEqual(workflow('state "run-a" as r\n[*] --> r'), { initial: 'r', states: ['r'], transitions: [] });
    assert.deepEqual(workflow('state "x" as x_2\n[*] --> x_2'), { initial: 'x_2', states: ['x_2'], transitions: [] });
    assert.deepEqual(workflow('state "Long name" as Long_name\n[*] --> Long_name'), { initial: 'Long name', states: ['Long name'], transitions: [] });
    assert.deepEqual(workflow('idle --> busy : start\nbusy --> idle').states, ['idle', 'busy']);
  });
});

describe('state-to-statechart — a state printed by an alias reads back by its name', () => {
  const printedChart = (/** @type {any} */ chart) =>
    toMermaid(diagramDocument('state', {}, transformJson(fromStatechart, chart), { hash: '0', direction: null, title: null }));

  it('names every state, parent, initial and transition end by the name the alias prints', () => {
    const chart = {
      $fsm: '0.2', initial: 'run-a',
      states: [{ id: 'run-a', initial: 'say "hi"' }, { id: 'say "hi"', parent: 'run-a', final: true }, { id: 'a\nb' }, { id: 't:b', final: true }],
      transitions: [{ from: 'run-a', event: 'go', to: 'a\nb' }, { from: 'a\nb', event: 'next', guard: '$.ok', to: 't:b', effects: [{ run: 'log' }] }],
    };
    const text = printedChart(chart);
    assert.match(text, /^ *state "say #quot;hi#quot;" as say__hi_$/m);
    assert.deepEqual(transformJson(toStatechart, parseMermaid(text)), chart);
  });

  it('keeps the ids as read where a name would be taken twice, or is another state\'s id, as state-to-workflow does', () => {
    const chart = (/** @type {string} */ body) => transformJson(toStatechart, parseMermaid(`stateDiagram-v2\n${body}`));
    assert.deepEqual(chart('state "run-a" as run_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2').states.map((/** @type {any} */ st) => st.id), ['run_a', 'run_a_2']);
    assert.deepEqual(chart('state "x-y" as x_y\nstate "x-y" as x-y').states.map((/** @type {any} */ st) => st.id), ['x_y', 'x-y']);
    assert.deepEqual(chart('state "run-a" as r\n[*] --> r'), { $fsm: '0.2', initial: 'r', states: [{ id: 'r' }], transitions: [] });
  });
});

describe('the drawing — a state printed by an alias is drawn by its name', () => {
  /** Node ids and edge ends as the drawing marks them, the `[*]` marks aside. */
  const marks = (/** @type {string} */ source) => {
    const svg = renderToString(renderMermaid(source));
    const text = (/** @type {string} */ value) => value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    const ids = [...svg.matchAll(/ data-id="([^"]*)"/g)].map((m) => text(m[1])).filter((id) => !id.startsWith('__'));
    const ends = [...svg.matchAll(/ data-from="([^"]*)" data-to="([^"]*)"/g)].map((m) => [text(m[1]), text(m[2])]);
    return { ids, ends };
  };
  const workflowStates = (/** @type {string} */ source) => transformJson(toWorkflow, parseMermaid(source)).states;
  const chartStates = (/** @type {string} */ source) =>
    transformJson(toStatechart, parseMermaid(source)).states.map((/** @type {any} */ st) => st.id);

  it('marks a workflow\'s `run-<branch>` states and their transitions by name, as state-to-workflow names them', () => {
    const text = machineText({
      initial: 'ready', states: ['ready', 'run-stop', 'done'],
      transitions: [{ from: 'ready', event: 'stop', to: 'run-stop' }, { from: 'run-stop', event: 'end', to: 'done' }],
    });
    assert.deepEqual(marks(text), { ids: ['ready', 'run-stop', 'done'], ends: [['__start', 'ready'], ['ready', 'run-stop'], ['run-stop', 'done']] });
  });

  it('names each state exactly as state-to-workflow and state-to-statechart do, an ambiguous name kept as the id', () => {
    for (const body of ['state "run-a" as run_a\nready --> run_a', 'state "t:a" as t_a\nt_a --> b', 'run_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2',
      'state "run-a" as run_a\nstate "run-a" as run_a_2\nrun_a --> run_a_2', 'state "x-y" as x_y\nstate "x-y" as x-y', 'state "default" as _default\n_default --> b',
      'state "Long name" as Long_name\nLong_name --> b', 'state "run-a" as r\nr --> b', 'state "x" as x_2\nx_2 --> b', 'idle --> busy : start\nbusy --> idle',
      'state "say #quot;hi#quot;" as say__hi_\nstate "a<br/>b" as a_b\nsay__hi_ --> a_b', 'state "a#quot;b" as a#quot_b\nstate "a#quot;b" as a_b',
      'state "a<br/>b" as a_b\nstate "a b" as a_b_2', 'state "a#quot;b<br/>c" as a_b_c\na_b_c --> d', 'state "%%a" as _a\n_a --> b']) {
      const source = `stateDiagram-v2\n${body}`;
      assert.deepEqual(marks(source).ids, workflowStates(source), body);
      assert.deepEqual(chartStates(source), workflowStates(source), body);
    }
  });
});
