//@ts-check
/** Nested rectangular blocks with per-container columns, in source order. */
import { MermaidParseError } from '../errors.js';

/**
 * Supported statements: columns N, block:id["title"], id["label"], end.
 * A bare ID uses its ID as label; columns default to auto (one row).
 * Other block syntax is refused, never silently dropped.
 * @param {string[]} lines @param {number} offset @returns {any}
 */
export function parseBlock(lines, offset) {
  const root = { columns: 'auto', children: [] };
  const stack = [root];
  const ids = new Set();
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    const sourceLine = offset + i + 1;
    while ((line.match(/"/g) ?? []).length % 2 !== 0 && i + 1 < lines.length) line += '\n' + lines[++i];
    if (line === '') continue;
    const parent = stack[stack.length - 1];
    const columns = /^columns\s+(auto|[1-9]\d*)$/.exec(line);
    if (columns !== null) {
      const count = columns[1] === 'auto' ? 'auto' : Number(columns[1]);
      if (typeof count === 'number' && count > 1000) throw new MermaidParseError('block columns must be at most 1000', sourceLine);
      parent.columns = count;
      continue;
    }
    if (line === 'end') {
      if (stack.length === 1) throw new MermaidParseError('unexpected block end', offset + i + 1);
      stack.pop();
      continue;
    }
    const match = /^(block:)?([A-Za-z_][\w-]*)(?:\[(?:"([^"]*)"|([^[\]"]*))\])?$/.exec(line);
    if (match === null) throw new MermaidParseError('unsupported block statement: ' + line, offset + i + 1);
    const [, container, id, quoted, plain] = match;
    if (ids.has(id)) throw new MermaidParseError('duplicate block id: ' + id, offset + i + 1);
    ids.add(id);
    if (['space', 'columns', 'block', 'style', 'classDef', 'class'].includes(id)) throw new MermaidParseError('unsupported block keyword: ' + id, sourceLine);
    const node = { id, label: quoted ?? plain ?? id, ...(container ? { columns: 'auto', children: [] } : {}) };
    parent.children.push(node);
    if (container) {
      if (stack.length >= 100) throw new MermaidParseError('block nesting exceeds 100', offset + i + 1);
      stack.push(node);
    }
  }
  if (stack.length !== 1) throw new MermaidParseError('unclosed block', offset + lines.length);
  return root;
}
