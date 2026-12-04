//@ts-check
/**
 * A composite state's braces as Mermaid's lexer reads them: `state X {`
 * opens X wherever its line goes on, what follows the `{` reading inside it
 * (`state x { y --> z }`); inside a composite a `}` that opens a token closes
 * it (`y }`, `}a`), but not in a description or a label, whose `:` reads to
 * the end of the line; outside every composite a `}` is a state's name, and
 * `end` is one anywhere; and a composite no `}` closes is refused. Each reading and each refusal here
 * was checked against Mermaid 11.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { parseMermaid } from '@jarenjs/mermaid';

const S = (/** @type {string} */ body) => `stateDiagram-v2\n${body}`;
/** Each state as [id, parent] (and its label where it is no id), and each transition as [from, to]. */
const read = (/** @type {string} */ source) => {
  const ast = /** @type {any} */ (parseMermaid(source).ast);
  return {
    states: ast.states.map((/** @type {any} */ s) => (s.label === s.id ? [s.id, s.parent ?? null] : [s.id, s.parent ?? null, s.label])),
    transitions: ast.transitions.map((/** @type {any} */ t) => [t.from, t.to]),
  };
};

/**
 * @param {string} source
 * @param {string} msgid
 * @param {number} line
 */
function refuses(source, msgid, line) {
  assert.throws(() => parseMermaid(source), (/** @type {any} */ error) => {
    assert.deepEqual([error.name, error.msgid, error.line], ['MermaidParseError', msgid, line], source);
    return true;
  });
}

describe('state — a composite on one line', () => {
  it('reads what follows the `{` inside the composite, up to its `}`', () => {
    assert.deepEqual(read(S('state x { y --> z }')), { states: [['x', null], ['y', 'x'], ['z', 'x']], transitions: [['y', 'z']] });
    assert.deepEqual(read(S('state x { y } z\nstate "Q" as q {r }\nstate e { }')).states,
      [['x', null], ['y', 'x'], ['z', null], ['q', null, 'Q'], ['r', 'q'], ['e', null]]);
    assert.deepEqual(read(S('state x { state q { r } } s')).states, [['x', null], ['q', 'x'], ['r', 'q'], ['s', null]]);
  });

  it('closes a composite at a `}` that opens a token on any line', () => {
    assert.deepEqual(read(S('state x {\ny --> z }')).states, [['x', null], ['y', 'x'], ['z', 'x']]);
    assert.deepEqual(read(S('state x { y\nz }\n}a --> x')), {
      states: [['x', null], ['y', 'x'], ['z', 'x'], ['}a', null]], transitions: [['}a', 'x']] });
    assert.deepEqual(read(S('state x {\ny\n}a --> x')), { states: [['x', null], ['y', 'x'], ['a', null]], transitions: [['a', 'x']] });
  });

  it('reads a `}` outside every composite as a state', () => {
    assert.deepEqual(read(S('a }')).states, [['a', null], ['}', null]]);
    assert.deepEqual(read(S('state x {\ny\n}\n}')).states, [['x', null], ['y', 'x'], ['}', null]]);
  });

  it('reads `end` as a state\'s name, which closes nothing', () => {
    assert.deepEqual(read(S('end x')).states, [['end', null], ['x', null]]);
    assert.deepEqual(read(S('state y {\nend\n}')).states, [['y', null], ['end', 'y']]);
    refuses(S('state x {\ny\nend'), 'mermaid/state/composite-unclosed', 2);
  });

  it('refuses a composite no `}` closes, and what follows a `}` that reads as nothing', () => {
    refuses(S('state x {y}'), 'mermaid/state/composite-unclosed', 2);
    refuses(S('state x { y}'), 'mermaid/state/composite-unclosed', 2);
    refuses(S('state x {\ny : d }'), 'mermaid/state/composite-unclosed', 2);
    refuses(S('a\nstate x {\nstate q {\nr\n}'), 'mermaid/state/composite-unclosed', 3);
    refuses(S('state x { y } --> z'), 'mermaid/state/transition', 2);
    refuses(S('state x <<choice>> { y }'), 'mermaid/state/stereotype-composite', 2);
  });
});
