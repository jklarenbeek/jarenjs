//@ts-check
/**
 * @file State names and the aliases a state diagram's text spells them by.
 * Mermaid's state lexer reads an id as `[^:\n\s\-{]+`, so a state named
 * `run-a` or `t:a` cannot be written by its name: `toMermaid` prints it as
 * `state "run-a" as run_a` and uses the alias `run_a` everywhere else
 * (`stateAliases`). Read back, that state's id is the alias and its label the
 * name; `stateNames` gives the name back where the id is exactly the alias
 * its label prints by, so a drawing names the state as its source did, and
 * `stylesheets/state-to-workflow.jslt.json` and
 * `stylesheets/state-to-statechart.jslt.json` apply the same rule (a test
 * holds the three equal).
 */

/**
 * What no state id Mermaid's state lexer reads may hold: a `-`, a `:`, a `{`
 * or a blank (its id is `[^:\n\s\-{]+`), and a `"` or a `;`, which an id
 * holds only past its first character (`a"b`) or between two of its
 * characters (`a;b`), and which the printer aliases wherever they stand; and
 * what may not open one: a `#` or `%%`, which open a comment.
 */
const RE_STATE_ID_REFUSED = /[-:{\s";]|^#|^%%/g;

/**
 * A state id Mermaid's lexer reads as a keyword first: one opening with
 * `click`, `href` or `default` as a word, or one that is a statement's word
 * (`state`, `note`, `class`, …), which a blank follows where it prints.
 */
const RE_STATE_ID_KEYWORD = /^(?:(?:click|href|default)\b|(?:state|note|class|classDef|style|scale|stateDiagram|accTitle|accDescr)$)/;

/** The numbering `stateAliases` adds where an alias is taken: `_2`, `_3`, …. */
const RE_ALIAS_NUMBER = /^(?:[2-9]|[1-9][0-9]+)$/;

/**
 * The alias a state name prints by, before any numbering: the name with each
 * character Mermaid refuses in an id as `_` (`run-a` is `run_a`, `t:a` is
 * `t_a`), a `_` before a keyword's (`default` is `_default`, the empty name
 * `_`); null for a name Mermaid reads as an id.
 * @param {string} name
 * @returns {string | null}
 */
export function stateAlias(name) {
  const keyword = RE_STATE_ID_KEYWORD.test(name);
  const spelled = name.replace(RE_STATE_ID_REFUSED, '_');
  if (!keyword && spelled === name && name !== '') return null;
  return (keyword || name === '' ? '_' : '') + spelled;
}

/**
 * The alias each state id Mermaid cannot read prints as (`stateAlias`), with
 * `_2`, `_3`, … after it where that names another state or an earlier alias,
 * in the order the states are listed. Empty for a diagram whose ids Mermaid
 * reads.
 * @param {{ states: { id: string }[], transitions: { from: string, to: string }[] }} ast
 * @returns {Map<string, string>}
 */
export function stateAliases(ast) {
  /** @type {Map<string, string>} */
  const aliases = new Map();
  const ids = [...new Set([...ast.states.map((st) => st.id),
    ...ast.transitions.flatMap((t) => [t.from, t.to])])].filter((id) => id !== '[*]');
  const taken = new Set(ids);
  for (const id of ids) {
    const base = stateAlias(id);
    if (base === null) continue;
    let alias = base;
    for (let n = 2; taken.has(alias); n++) alias = `${base}_${n}`;
    taken.add(alias);
    aliases.set(id, alias);
  }
  return aliases;
}

/**
 * The name a label spells as the printer writes an alias's label: its
 * `#quot;` a `"` and its `<br/>` a line break.
 * @param {string} label
 * @returns {string}
 */
function uncoded(label) {
  return label.replaceAll('#quot;', '"').replaceAll('<br/>', '\n');
}

/**
 * The name of each state whose id is exactly the alias its label prints by
 * (`stateAlias`, or that alias numbered `_2`, `_3`, …): its label, by its id
 * (`run_a` labelled `run-a` is `run-a`, and so is a hand-written
 * `state "run-a" as run_a`), or the label with its `#quot;` a `"` and its
 * `<br/>` a line break where that is the name whose alias the id is (the
 * label `say #quot;hi#quot;` of `say__hi_` names `say "hi"`), as the printer
 * writes such a name's label. A name another state takes too, as its name or
 * as its id, is no state's: those states keep their ids. Empty for a diagram
 * with no such state.
 * @param {{ states: { id: string, label?: string }[] }} ast
 * @returns {Map<string, string>}
 */
export function stateNames(ast) {
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const st of ast.states) {
    const label = st.label ?? st.id;
    for (const name of [label, uncoded(label)]) {
      const alias = name === '' ? null : stateAlias(name);
      if (alias === null) continue;
      if (st.id === alias || (st.id.startsWith(`${alias}_`) && RE_ALIAS_NUMBER.test(st.id.slice(alias.length + 1)))) {
        names.set(st.id, name);
        break;
      }
    }
  }
  if (names.size === 0) return names;
  /** @type {Map<string, number>} */
  const taking = new Map();
  for (const st of ast.states) {
    const name = names.get(st.id) ?? st.id;
    taking.set(name, (taking.get(name) ?? 0) + 1);
  }
  const ids = new Set(ast.states.map((st) => st.id));
  for (const [id, name] of names) if (taking.get(name) !== 1 || ids.has(name)) names.delete(id);
  return names;
}
