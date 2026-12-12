//@ts-check
/**
 * @file The placeholder a type this engine does not draw renders as: a
 * secondary type (gitGraph, quadrantChart, requirement) says it was read
 * and not laid out, and draws nothing a reader can point at; a pie is
 * drawn by the renderer the host injects (charts' `mermaidPieRenderer`),
 * or by the placeholder when none was.
 */

import { svgRoot, rect, textAt } from '@jarenjs/view/helpers';
import { mermaidText } from '../messages.js';

/**
 * The honest placeholder for a parse-accepted type this engine does not
 * draw: a secondary type, or a pie when no pie renderer was injected.
 * @param {string} type
 * @param {any} theme
 * @param {string} hash
 * @param {string} [noteId] - the second line's message id; a secondary type's by default
 * @param {Readonly<Record<string, unknown>> | null} [messages] the reader's compiled catalog
 * @returns {any}
 */
export function renderPlaceholder(type, theme, hash, noteId = 'mermaid/placeholder/secondary', messages = null) {
  const say = mermaidText(messages);
  const t = theme.tokens;
  const width = 380;
  const height = 84;
  return svgRoot('mermaid mm-svg', width, height, theme, [
    rect(1, 1, width - 2, height - 2, { rx: 6, class: 'mm-placeholder', fill: t.clusterFill, stroke: t.clusterStroke, 'stroke-width': 1, 'stroke-dasharray': '5 4' }),
    textAt(width / 2, 36, say('mermaid/placeholder/type', { type }), 15, { 'font-weight': 'bold', 'text-anchor': 'middle', class: 'mm-text', fill: t.nodeText }),
    textAt(width / 2, 58, say(noteId), 12, { 'text-anchor': 'middle', class: 'mm-text', fill: t.nodeText }),
  ], 'mmph-' + hash);
}
