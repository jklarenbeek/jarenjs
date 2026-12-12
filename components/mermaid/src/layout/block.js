//@ts-check
/** Bottom-up block sizing, then top-down placement; titles have their own band. */
import { readLabel, lineText, labelWidth } from '../label-text.js';

/** @param {any} ast @param {{font?: import('../label-text.js').DiagramFont}} [options] @returns {any} */
export function layoutBlock(ast, options = {}) {
  const pad = 18, gap = 18, size = 14, lineHeight = size * 1.2;
  const measure = (node) => {
    const lines = node.label === undefined ? [] : readLabel(node.label);
    const titleWidth = Math.max(0, ...lines.map((line) => typeof line === 'string'
      ? labelWidth(line, size, 400, options.font)
      : line.reduce((width, run) => width + labelWidth(run.text, size, run.type === 'strong' ? 700 : 400, options.font), 0)));
    const titleHeight = lines.length * lineHeight;
    if (node.children === undefined) return { ...node, lines, w: Math.max(48, titleWidth + 2 * pad), h: titleHeight + 2 * pad };
    const children = node.children.map(measure);
    const columns = node.columns === 'auto' ? Math.max(1, children.length) : Math.min(node.columns, Math.max(1, children.length));
    const widths = Array(columns).fill(0);
    const heights = Array(Math.ceil(children.length / columns)).fill(0);
    children.forEach((child, i) => {
      widths[i % columns] = Math.max(widths[i % columns], child.w);
      heights[Math.floor(i / columns)] = Math.max(heights[Math.floor(i / columns)], child.h);
    });
    return { ...node, children, lines, widths, heights, columns,
      titleHeight, w: Math.max(titleWidth, widths.reduce((a, b) => a + b, 0) + gap * (columns - 1)) + 2 * pad,
      h: titleHeight + heights.reduce((a, b) => a + b, 0) + gap * Math.max(0, heights.length - 1) + 2 * pad + (lines.length ? pad : 0) };
  };
  const root = measure(ast);
  const nodes = [], subgraphs = [];
  const place = (node, x, y) => {
    if (node.children === undefined) {
      nodes.push({ ...node, x, y, shape: 'rect', styles: {} });
      return;
    }
    if (node.id !== undefined) subgraphs.push({ id: node.id, label: node.lines.map(lineText).join('\n'), lines: node.lines,
      x, y, w: node.w, h: node.h, titleHeight: node.titleHeight, titleY: y + pad + node.titleHeight / 2 });
    let cy = y + pad + node.titleHeight + (node.lines.length ? pad : 0);
    node.heights.forEach((height, row) => {
      let cx = x + (node.w - node.widths.reduce((a, b) => a + b, 0) - gap * (node.columns - 1)) / 2;
      node.widths.forEach((width, col) => {
        const child = node.children[row * node.columns + col];
        if (child !== undefined) place(child, cx + (width - child.w) / 2, cy);
        cx += width + gap;
      });
      cy += height + gap;
    });
  };
  place(root, 12, 12);
  return { type: 'block', width: root.w + 24, height: root.h + 24, nodes, subgraphs,
    edges: [], fontSize: size, ...(options.font === undefined ? {} : { fontFamily: options.font.family }) };
}
