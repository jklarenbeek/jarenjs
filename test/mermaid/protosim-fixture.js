//@ts-check
/** The deployed reader's raw input; do not turn its backslash-n into JS escapes. */
import { readFileSync } from 'node:fs';
import { parseMarkdown } from '@jarenjs/md';
import { createMdComponent } from '@jarenjs/md/component';
import { mermaidPlugin } from '@jarenjs/mermaid/plugin';
import { renderToString } from '@jarenjs/view';

export const schedulerMarkdown = readFileSync(new URL('./fixtures/protosim/scheduler.md', import.meta.url), 'utf8');
export const schedulerDiagrams = [...schedulerMarkdown.matchAll(/```mermaid\s*\n([\s\S]*?)```/g)].map((match) => match[1]);
export const schedulerOptions = { theme: 'dark', legacyLineBreaks: true };
export const schedulerMono = { family: '"Cascadia Code", SFMono-Regular, Consolas, monospace', advance: 0.65 };

/** @param {Record<string, any>} [options] @returns {string} */
export function schedulerHtml(options = schedulerOptions) {
  const plugins = [mermaidPlugin(options)];
  const md = createMdComponent({ plugins, headingIds: true, headingAnchors: true, keyed: false });
  return renderToString(md.view(parseMarkdown(schedulerMarkdown, { plugins })));
}
