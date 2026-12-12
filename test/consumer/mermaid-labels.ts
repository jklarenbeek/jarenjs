import { renderMermaid, compileMermaid, parseMermaid, layoutDiagram } from '@jarenjs/mermaid';
import { mermaidPlugin } from '@jarenjs/mermaid/plugin';

const options = { legacyLineBreaks: true, font: { family: 'Consolas, monospace', advance: 0.65 } };
renderMermaid('block-beta\nA["leaf"]', options);
compileMermaid('flowchart TD\nA', options).toLayout();
layoutDiagram(parseMermaid('flowchart TD\nA', options), options);
mermaidPlugin(options);
