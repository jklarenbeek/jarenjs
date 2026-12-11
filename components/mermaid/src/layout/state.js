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
 * Composite states arrive flattened from the parser (the `parent`
 * field is recorded but not drawn as a cluster in v1 — the honest
 * limitation lives in MERMAID-FORMAT §6).
 *
 * A state whose id is the alias `toMermaid` spells its name by
 * (`state "run-a" as run_a`) is drawn by that name (`stateNames`): its node's
 * `data-id`, and the `data-from`/`data-to` of its transitions, are `run-a`,
 * so a host that marks states by name finds them after a text round trip.
 */

import { layoutFlowchart } from './flowchart.js';
import { stateNames } from '../state-names.js';

/** Synthetic ids for the `[*]` pseudo-states (never valid state ids
 * in source, since `[*]` is the only spelling the parser reserves). */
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
  const edges = [];
  let hasStart = false;
  let hasEnd = false;

  for (const t of ast.transitions) {
    if (t.from === '[*]') hasStart = true;
    if (t.to === '[*]') hasEnd = true;
  }
  const names = stateNames(ast);
  const named = (/** @type {string} */ id) => names.get(id) ?? id;
  if (hasStart) nodes.push({ id: START_ID, label: '', shape: 'statedot' });
  for (const s of ast.states) {
    nodes.push({ id: named(s.id), label: s.label ?? s.id, shape: 'round' });
  }
  if (hasEnd) nodes.push({ id: END_ID, label: '', shape: 'doublecircle' });

  for (const t of ast.transitions) {
    edges.push({
      from: t.from === '[*]' ? START_ID : named(t.from),
      to: t.to === '[*]' ? END_ID : named(t.to),
      label: t.label ?? null,
      stroke: 'solid',
      head: 'arrow',
      tail: 'none',
      length: 2,
    });
  }

  return layoutFlowchart({
    direction: ast.direction ?? 'TB',
    nodes,
    edges,
    subgraphs: [],
    classDefs: [],
    classes: [],
    styles: [],
  }, options);
}
