//@ts-check
/**
 * @file State-diagram layout: an ADAPTER, not a second algorithm. The
 * state AST (states + labeled transitions + `[*]` pseudo-states) maps
 * onto the flowchart layout's input vocabulary — states as rounded
 * nodes, transition labels as edge labels, the start/end pseudo-states
 * as synthetic `statedot`/`doublecircle` nodes — and `layoutFlowchart`
 * does the ranking, ordering and routing. Same AST → identical
 * geometry, like every layout in this component.
 *
 * A composite state is a frame around the states that carry it as their
 * `parent`, as a subgraph is around its nodes, and a transition to it or from
 * it ends at the frame. The `[*]` of a composite's own transitions is its
 * own start or end (`__start:<composite>`, `__end:<composite>`).
 *
 * A note is a node of its text (a `statenote`) where its state stands, joined
 * to it by a dotted line: before it in the flow where it is written `left of`
 * it, after it where `right of`, as Mermaid places it.
 *
 * A state whose id is the alias `toMermaid` spells its name by
 * (`state "run-a" as run_a`) is drawn by that name (`stateNames`): its node's
 * `data-id`, and the `data-from`/`data-to` of its transitions, are `run-a`,
 * so a host that marks states by name finds them after a text round trip.
 */

import { layoutFlowchart } from './flowchart.js';
import { stateNames } from '../state-names.js';

/** Synthetic ids for the top level's `[*]` pseudo-states (never valid state
 * ids in source, since `[*]` is the only spelling the parser reserves). */
const START_ID = '__start';
const END_ID = '__end';

/**
 * Lay out a state AST through the flowchart engine.
 * @param {any} ast state AST ({ direction?, states, transitions })
 * @param {import('./flowchart.js').FlowchartLayoutOptions} [options] how the labels are drawn
 * @returns {any} PositionedDiagram
 */
export function layoutState(ast, options = {}) {
  const nodes = [];
  const names = stateNames(ast);
  const named = (/** @type {string} */ id) => names.get(id) ?? id;

  // Each composite's members, by the name it is drawn by, and the top level's
  // under null: its states, between the start and the end its own `[*]` is.
  /** @type {Map<string | null, string[]>} */
  const members = new Map();
  const join = (/** @type {string | null | undefined} */ parent, /** @type {string} */ id) => {
    const scope = parent == null ? null : named(parent);
    const list = members.get(scope);
    if (list === undefined) members.set(scope, [id]);
    else list.push(id);
  };
  /** @type {Map<string, string>} a pseudo-state's id, and the scope it stands in */
  const dots = new Map();
  const dot = (/** @type {string} */ id, /** @type {string | null | undefined} */ parent) => {
    const scoped = parent == null ? id : `${id}:${named(parent)}`;
    if (!dots.has(scoped)) {
      dots.set(scoped, id);
      join(parent, scoped);
    }
    return scoped;
  };
  const edges = ast.transitions.map((/** @type {any} */ t) => ({
    from: t.from === '[*]' ? dot(START_ID, t.parent) : named(t.from),
    to: t.to === '[*]' ? dot(END_ID, t.parent) : named(t.to),
    label: t.label ?? null,
    stroke: 'solid',
    head: 'arrow',
    tail: 'none',
    length: 2,
  }));
  for (const [id, kind] of dots) if (kind === START_ID) nodes.push({ id, label: '', shape: 'statedot' });
  for (const s of ast.states) {
    nodes.push({ id: named(s.id), label: s.label ?? s.id, shape: 'round' });
    join(s.parent, named(s.id));
  }
  for (const [id, kind] of dots) if (kind === END_ID) nodes.push({ id, label: '', shape: 'doublecircle' });

  const states = new Map(ast.states.map((/** @type {any} */ s) => [s.id, s]));
  for (const [i, note] of (ast.notes ?? []).entries()) {
    const state = states.get(note.for);
    if (state === undefined) continue;
    const id = `__note:${i}`;
    const of = named(state.id);
    // its lines break where the source's do, and at a `\n` in it
    nodes.push({ id, label: note.text.replace(/\\n|\n/g, '<br/>'), shape: 'statenote' });
    join(state.parent, id);
    const [from, to] = note.side === 'left' ? [id, of] : [of, id];
    edges.push({ from, to, label: null, stroke: 'dotted', head: 'none', tail: 'none', length: 2 });
  }

  // a composite is a frame around its members, as a subgraph is
  const subgraphs = ast.states.filter((/** @type {any} */ s) => members.has(named(s.id)))
    .map((/** @type {any} */ s) => ({ id: named(s.id), label: s.label ?? s.id, direction: null, nodes: members.get(named(s.id)) }));
  return layoutFlowchart({ direction: ast.direction ?? 'TB', nodes, edges, subgraphs, classDefs: [], classes: [], styles: [] }, options);
}
