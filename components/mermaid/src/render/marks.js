//@ts-check
/**
 * @file The identity markers every renderer writes: one contract for every
 * diagram type that draws something a reader can point at (MERMAID-FORMAT
 * §7). A node is a group with the `mm-node` class and `data-id`, its visible
 * name in the `mm-label` text inside it; an edge is an element with the
 * `mm-edge` class, `data-edge` (its position), `data-from` and `data-to`,
 * its label in an `mm-edge-label` text. A class relation's row whose end is a
 * lollipop (`foo --() bar`) also carries `data-lollipop` (`from` or `to`): that
 * end names an interface, which is no node, even where a class has its name.
 * An editor's event delegation and the opt-in tooltips key on exactly these,
 * whatever the type.
 *
 * A node a `click` statement gave tooltip text also carries it, as the
 * text of its first child `<desc>`: SVG's own description element, which
 * draws nothing, shows no native tooltip and names nothing, and whose text a
 * serializer escapes like any label's, so the author's text reaches the page
 * as text and the standalone SVG stays well-formed whatever it holds.
 *
 * A sequence diagram draws three more things that say something and are no
 * node or edge, and they keep the classes they are drawn with: a note is a
 * group with the `mm-note` class, its text the `text` inside it; a block
 * frame (`loop`, `alt`, `opt`, `par`, `critical`, `break`) a group with
 * `mm-block-group`, its heading the `mm-block-label` text in it; and each
 * section of a frame after its first (`else`, `and`, `option`) the
 * `mm-block-divider-label` text in the frame, drawn when the section has a
 * label. The tooltips point at these as they point at nodes and edges.
 *
 * A render asked for tooltips (`tooltips: true` in its options), and only
 * that render, writes the whole label where the drawing does not show a name
 * or a label whole, as the text of a first child `<desc class="mm-full-label">`:
 * in a gantt row whose name the layout cut, the whole name; in a class or ER
 * relation row, which draws its label inside the row's text, the label
 * alone. The tooltip reads it in place of the drawn label (a `click`'s
 * `<desc>`, which has no class, replaces the whole text instead), a text
 * child escaped as that one is, and a render without the option writes none.
 *
 * This module is the renderers' shared vocabulary and imports nothing, so a
 * type's renderer reaches no other type's code through it.
 */

/**
 * The props of a node group.
 * @param {string} id the AST id, verbatim
 * @param {string} key the reconciliation key
 * @param {string | null} [classes] the type's own classes, after `mm-node`
 * @returns {Record<string, string>}
 */
export function nodeMark(id, key, classes = null) {
  return { class: classes === null ? 'mm-node' : `mm-node ${classes}`, key, 'data-id': id };
}

/**
 * A node group's children, led by the `<desc>` holding its tooltip text
 * when a `click` gave it one; the children unchanged otherwise.
 * @param {any[]} children
 * @param {string | undefined} tooltip
 * @returns {any[]}
 */
export function withTooltip(children, tooltip) {
  return tooltip === undefined || tooltip === '' ? children : [['desc', {}, tooltip], ...children];
}

/**
 * A node's or an edge's children, led by the `<desc class="mm-full-label">`
 * holding the whole label a tooltip reads in place of the drawn one, when
 * there is one; the children unchanged otherwise.
 * @param {any[]} children
 * @param {string | undefined} label undefined when the render was not asked
 *   for tooltips or the drawing shows the label whole
 * @returns {any[]}
 */
export function withLabel(children, label) {
  return label === undefined || label === '' ? children : [['desc', { class: 'mm-full-label' }, label], ...children];
}

/**
 * The props of a sequence note's group.
 * @param {string} key the reconciliation key
 * @returns {Record<string, string>}
 */
export function noteMark(key) {
  return { class: 'mm-note', key };
}

/**
 * The props of a sequence block frame's group.
 * @param {string} key the reconciliation key
 * @returns {Record<string, string>}
 */
export function blockMark(key) {
  return { class: 'mm-block-group', key };
}

/**
 * The props of an edge element.
 * @param {number} index its position among the type's edges
 * @param {string} from the id it leaves
 * @param {string} to the id it reaches
 * @param {string} key the reconciliation key
 * @param {string | null} [classes] the type's own classes, after `mm-edge`
 * @returns {Record<string, any>}
 */
export function edgeMark(index, from, to, key, classes = null) {
  return {
    class: classes === null ? 'mm-edge' : `mm-edge ${classes}`, key,
    'data-edge': index, 'data-from': from, 'data-to': to,
  };
}

/**
 * The tooltip text each id was given by the `click` statements, read as
 * `decode` reads it (the renderers decode its entity codes, as Mermaid shows
 * them: `a#34;b` shows `a"b`): the last one that names it with a tooltip
 * wins, as in Mermaid.
 * @param {{ ids: string[], tooltip: string | null }[] | undefined} clicks
 *   a tree written before clicks were read has none
 * @param {(text: string) => string} decode
 * @returns {Map<string, string>}
 */
export function clickTooltips(clicks, decode) {
  /** @type {Map<string, string>} */
  const tips = new Map();
  for (const click of clicks ?? []) {
    if (click.tooltip === null) continue;
    const text = decode(click.tooltip);
    for (const id of click.ids) tips.set(id, text);
  }
  return tips;
}
