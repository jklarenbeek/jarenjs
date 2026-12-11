//@ts-check
/**
 * @file Optional tooltips for the nodes and edges of a rendered diagram:
 * flowchart, state and jaren-dag nodes and links, sequence actors, messages,
 * notes, block frames and their labelled sections, class and ER boxes and
 * their relations, gantt rows and their dependency connectors.
 *
 * Like pan/zoom, this is an enhancement of a finished SVG: the render never
 * imports it, it runs only in a browser, and only when a consumer opts in
 * with `mermaidPlugin({ tooltips: true })`. A page that never enables it
 * tree-shakes the file away, and its server output is the bytes it was; the
 * opt-in adds to the SVG only the text the drawing cuts (a gantt row's cut
 * name), in a `<desc>` that draws nothing.
 *
 * The render already names its targets, with one marker contract for every
 * type (`render/marks.js`): every node group carries `mm-node` and
 * `data-id="<node id>"`, every edge `mm-edge`, `data-from` and `data-to` (a
 * class relation's lollipop end also marked `data-lollipop`, an interface
 * that is no node), and a sequence note, block frame and labelled section
 * keeps the class it is drawn with. The
 * tooltip is built from those and the label text in the DOM (or a target's
 * `desc.mm-full-label`, the whole text where the drawing cuts it), so
 * nothing is re-parsed and nothing is re-rendered, and this file reads no
 * diagram type's code. What it tells a reader is what the picture cannot
 * while the diagram is zoomed in or large: a node's id and what flows into
 * and out of it, named by the neighbours' labels, an edge's two ends, and
 * the text of a note, a block frame's heading and a section's label. A node
 * a `click` statement gave tooltip text shows that text instead, as text.
 * The words `from`, `to` and the arrow are English and not localizable.
 *
 * The rules that keep it usable:
 *
 *   - **Focus shows it, like hover.** Each node, edge and part is focusable (a
 *     gantt row through the link it wraps, when it has one); a keyboard user
 *     gets exactly the text a mouse user does, in drawing order.
 *   - **It is wired, not just drawn.** The tooltip is a `role="tooltip"`
 *     element and the focused or hovered node points at it with
 *     `aria-describedby` for as long as it is shown.
 *   - **Escape dismisses it**, whether focus or the pointer put it there, and
 *     without moving focus.
 *   - **The scrolling figure never clips it.** A diagram frame scrolls, so a
 *     tooltip inside it would be cut off or would grow the frame's scroll
 *     area. It is `position: fixed` against the viewport (and in the top layer
 *     where the browser has the popover API, which also escapes a transformed
 *     ancestor), placed from the node's client rectangle, flipped above the
 *     node when there is no room below.
 *   - **Touch never hovers.** A tap is the page's; a touch user reaches the
 *     same text by focusing the node.
 *   - **It follows the diagram.** A pan or zoom rewrites the `viewBox`, and a
 *     shown tooltip is placed against its node again when that happens.
 */

const GAP = 6;

/** @type {WeakMap<any, () => void>} the teardown of every figure already attached */
const attached = new WeakMap();

/** Monotonic suffix so two diagrams on one page never share a tooltip id. */
let serial = 0;

/** A subgraph's frame, which a flowchart link may join. */
const FRAME = '.mm-cluster[data-subgraph]';
/** A node group, whatever the diagram type draws it as (`render/marks.js`). */
const NODE = '.mm-node[data-id]';
/** An edge element: a flowchart link, a sequence message, a class or ER relation, a gantt dependency. */
const EDGE = '.mm-edge[data-from]';

/**
 * The parts that are neither node nor edge, each with the element under it
 * that holds its text (null: its own) and whether that element, not the
 * part, takes focus and the name: a block's labelled section, which sits
 * inside its frame and so is looked for first, a note, and a block frame,
 * focused at its heading so no image role hides the sections inside it.
 * @type {[string, string | null, boolean][]}
 */
const PARTS = [['.mm-block-divider-label', null, false], ['.mm-note', 'text', false], ['.mm-block-group', '.mm-block-label', true]];

/** Every target's selector, innermost first. */
const SELECTORS = [NODE, EDGE, ...PARTS.map(([selector]) => selector)];

/**
 * @typedef {object} Target
 * @property {string} text what its tooltip shows
 * @property {string} name its accessible name: the tooltip's first line
 * @property {any} describes the element the tooltip describes: the target
 *   itself, the link a gantt row wraps its label and bar in, or a block
 *   frame's heading
 * @property {boolean} wired the tooltip makes `describes` focusable and names
 *   it; a gantt row's link already takes focus and is named by its text
 */

/**
 * What each node's, edge's and part's tooltip says, from the diagram's own DOM.
 * @param {any} svg the rendered `<svg>`
 * @returns {Map<any, Target>} target element to what it shows
 */
function describeTargets(svg) {
  /** @type {Map<string, string>} how the neighbours' lines name each node */
  const names = new Map();
  /** @type {Map<string, string>} the label a node shows, '' when it shows none */
  const labels = new Map();
  /** @type {[any, string][]} every node element and its id; a sequence draws each actor twice */
  const nodes = [];
  for (const node of svg.querySelectorAll(NODE)) {
    const id = node.getAttribute('data-id');
    nodes.push([node, id]);
    const label = fullLabel(node) ?? labelOf(node, '.mm-label');
    labels.set(id, label);
    names.set(id, label || displayId(id));
  }
  for (const frame of svg.querySelectorAll(FRAME)) {
    const id = frame.getAttribute('data-subgraph');
    if (!names.has(id)) names.set(id, labelOf(frame, '.mm-cluster-label') || displayId(id));
  }
  /** @type {Map<string, string[]>} */
  const into = new Map();
  /** @type {Map<string, string[]>} */
  const out = new Map();
  const push = (map, id, text) => {
    const list = map.get(id);
    if (list === undefined) map.set(id, [text]);
    else list.push(text);
  };
  /** @type {[any, string][]} */
  const edges = [];
  for (const edge of svg.querySelectorAll(EDGE)) {
    const from = edge.getAttribute('data-from');
    const to = edge.getAttribute('data-to');
    // the end a class relation's lollipop stands at names an interface, by
    // its written name, and never the node of that name
    const lollipop = edge.getAttribute('data-lollipop');
    const fromName = lollipop === 'from' ? from : names.get(from);
    const toName = lollipop === 'to' ? to : names.get(to);
    if (fromName === undefined || toName === undefined) continue;
    const say = fullLabel(edge) ?? labelOf(edge, '.mm-edge-label');
    if (lollipop !== 'from') push(out, from, say === '' ? toName : `${toName} (${say})`);
    if (lollipop !== 'to') push(into, to, say === '' ? fromName : `${fromName} (${say})`);
    edges.push([edge, `${fromName} → ${toName}${say === '' ? '' : ` (${say})`}`]);
  }
  /** @type {Map<any, Target>} */
  const targets = new Map();
  for (const [node, id] of nodes) {
    const label = labels.get(id);
    const lines = [label === '' || label === id ? displayId(id) : `${label} (${id})`];
    if (into.has(id)) lines.push(`from: ${into.get(id)?.join(', ')}`);
    if (out.has(id)) lines.push(`to: ${out.get(id)?.join(', ')}`);
    // the text a `click` statement gave the node, which the render keeps in
    // the node's `<desc>`, is what the author chose to say instead
    // (the `<desc>` without a class: one with `mm-full-label` is a label)
    const authored = String([...node.querySelectorAll('desc')].find((desc) => desc.getAttribute('class') === null)
      ?.textContent ?? '');
    targets.set(node, {
      text: authored === '' ? lines.join('\n') : authored,
      name: lines[0],
      describes: node.querySelector('a') ?? node,
      wired: node.querySelector('a') === null,
    });
  }
  for (const [edge, line] of edges) targets.set(edge, { text: line, name: line, describes: edge, wired: true });
  // a part says its own text, and one that draws none says nothing
  for (const [selector, holder, atHolder] of PARTS) {
    for (const part of svg.querySelectorAll(selector)) {
      const text = holder === null ? textOf(part) : labelOf(part, holder);
      const describes = atHolder ? part.querySelector(holder) : part;
      if (text !== '') targets.set(part, { text, name: text, describes, wired: true });
    }
  }
  return targets;
}

/** A label's line element: an SVG `tspan` or an HTML label's `div`. */
const RE_LINE_TAG = /^(?:tspan|div)$/i;

/**
 * The whole label the render keeps for a node or an edge whose drawing cuts
 * it (`marks.js`), or null when it draws its label whole.
 * @param {any} target
 * @returns {string | null}
 */
function fullLabel(target) {
  const desc = target.querySelector('desc.mm-full-label');
  return desc === null || desc === undefined ? null : String(desc.textContent ?? '');
}

/** A synthetic id such as `__start` reads as a word, not as plumbing. */
function displayId(id) {
  return id.startsWith('__') ? id.slice(2) : id;
}

/**
 * The visible text of the first element matching `selector` under `parent`,
 * one space between its lines: an SVG label's line `tspan`s, or an HTML
 * label's line blocks (`htmlLabels`). Only the label's own children are
 * lines; a markdown line's styled runs sit inside its line.
 */
function labelOf(parent, selector) {
  const label = parent.querySelector(selector);
  return label === null || label === undefined ? '' : textOf(label);
}

/** The visible text of one label element, one space between its lines. */
function textOf(label) {
  const lines = [...(label.children ?? [])]
    .filter((line) => RE_LINE_TAG.test(String(line.tagName)))
    .map((line) => String(line.textContent ?? '').trim())
    .filter((line) => line !== '');
  return lines.length > 0 ? lines.join(' ') : String(label.textContent ?? '').trim();
}

/**
 * Attach per-node tooltips to one rendered diagram element.
 * @param {any} el the block element wrapping the `<svg>`
 * @param {{ document?: any, MutationObserver?: any }} [env] injection seam for tests
 * @returns {(() => void)|undefined} a teardown function (the same one when the
 *   element is already attached), or undefined when there is nothing to attach
 *   to: no `<svg>`, no document to build the tooltip with, or a diagram
 *   that draws no marked node, edge or part (a pie, a placeholder, an error)
 */
export function attachDiagramTooltips(el, env = {}) {
  const again = attached.get(el);
  if (again !== undefined) return again;
  const svg = el.querySelector === undefined ? null : el.querySelector('svg');
  if (svg === null) return undefined;
  const doc = env.document ?? el.ownerDocument ?? globalThis.document;
  if (doc === undefined || doc === null || typeof doc.createElement !== 'function'
    || typeof doc.addEventListener !== 'function')
    return undefined;
  const targets = describeTargets(svg);
  if (targets.size === 0) return undefined;

  const tip = doc.createElement('div');
  tip.className = 'mm-tooltip';
  tip.id = `mm-tooltip-${++serial}`;
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('hidden', '');
  tip.style.position = 'fixed';
  // A manual popover is promoted to the top layer by `showPopover`, so no
  // overflow or transform on an ancestor can clip or move it.
  if (typeof tip.showPopover === 'function') tip.setAttribute('popover', 'manual');
  el.appendChild(tip);

  /** @type {any} the node or edge whose tooltip is showing */
  let active = null;

  /** Place the tooltip under its node (above it when below does not fit), in viewport coordinates. */
  const place = () => {
    if (active === null) return;
    const target = active.getBoundingClientRect();
    const view = doc.documentElement;
    const width = tip.offsetWidth ?? 0;
    const height = tip.offsetHeight ?? 0;
    let left = target.left;
    if (width > 0 && view?.clientWidth > 0) left = Math.min(left, view.clientWidth - width);
    let top = target.bottom + GAP;
    if (height > 0 && view?.clientHeight > 0 && top + height > view.clientHeight
      && target.top - GAP - height >= 0) top = target.top - GAP - height;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${top}px`;
  };

  /** @param {any} node */
  const show = (node) => {
    if (active === node) return;
    hide();
    active = node;
    // text, never markup: the author's `click` text included
    tip.textContent = targets.get(node)?.text ?? '';
    tip.removeAttribute('hidden');
    if (typeof tip.showPopover === 'function') {
      try { tip.showPopover(); }
      catch { /* a figure outside the document has no top layer; fixed still places it */ }
    }
    targets.get(node)?.describes.setAttribute('aria-describedby', tip.id);
    place();
  };

  const hide = () => {
    if (active === null) return;
    targets.get(active)?.describes.removeAttribute('aria-describedby');
    active = null;
    if (typeof tip.hidePopover === 'function') tip.hidePopover();
    tip.setAttribute('hidden', '');
  };

  /** The node, edge or part an event target sits in, or null. */
  const nodeOf = (target) => {
    for (const selector of SELECTORS) {
      const found = target?.closest?.(selector);
      if (found !== null && found !== undefined) return targets.has(found) ? found : null;
    }
    return null;
  };

  // Hover and focus share one pair of handlers; a focus event carries no
  // `pointerType`, so the touch rule only ever applies to a pointer.
  const onEnter = (event) => {
    if (event.pointerType === 'touch') return;
    const node = nodeOf(event.target);
    if (node !== null) show(node);
  };
  const onLeave = (event) => {
    if (event.pointerType === 'touch') return;
    const node = nodeOf(event.target);
    if (node !== null && node === active && nodeOf(event.relatedTarget) !== node) hide();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') hide();
  };

  // A gantt row that wraps a link is reached through the link: it already
  // takes focus and is named by its text, and an image role on the row would
  // hide it from a screen reader (so a block frame takes it at its heading).
  const wired = [...targets.values()].filter((target) => target.wired);
  for (const { describes, name } of wired) {
    describes.setAttribute('tabindex', '0');
    describes.setAttribute('role', 'img');
    describes.setAttribute('aria-label', name);
  }
  el.classList.add('mm-has-tooltips');
  svg.addEventListener('pointerover', onEnter);
  svg.addEventListener('pointerout', onLeave);
  svg.addEventListener('focusin', onEnter);
  svg.addEventListener('focusout', onLeave);
  // Escape belongs to the document: a hover-shown tooltip has no focus inside
  // the figure to carry the key. A scroll anywhere (captured, so the figure's
  // own scrolling counts) moves the node under a fixed tooltip.
  doc.addEventListener('keydown', onKeyDown);
  doc.addEventListener('scroll', place, true);

  // Pan and zoom rewrite the viewBox; the node moves under a shown tooltip.
  const Observer = env.MutationObserver ?? globalThis.MutationObserver;
  const observer = typeof Observer === 'function' ? new Observer(place) : null;
  observer?.observe(svg, { attributes: true, attributeFilter: ['viewBox'] });

  const detach = () => {
    attached.delete(el);
    hide();
    observer?.disconnect();
    svg.removeEventListener('pointerover', onEnter);
    svg.removeEventListener('pointerout', onLeave);
    svg.removeEventListener('focusin', onEnter);
    svg.removeEventListener('focusout', onLeave);
    doc.removeEventListener('keydown', onKeyDown);
    doc.removeEventListener('scroll', place, true);
    for (const { describes } of wired) {
      describes.removeAttribute('tabindex');
      describes.removeAttribute('role');
      describes.removeAttribute('aria-label');
    }
    if (tip.parentNode !== null) tip.parentNode.removeChild(tip);
    el.classList.remove('mm-has-tooltips');
  };
  attached.set(el, detach);
  return detach;
}
