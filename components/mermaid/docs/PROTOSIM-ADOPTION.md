# Protosim scheduler adoption

The regression input is the deployed
[scheduler Markdown](https://jklarenbeek.github.io/protosim/assets/markdown/protoduino/docs/scheduler.md)
used by the [scheduler page](https://jklarenbeek.github.io/protosim/protoduino-scheduler.html).
The initial JarenJS checkout matched v0.275.0, commit
`4adc0d666f09da920851bc9f51539c110e740132`; the consumer supplied Protoduino
revision `0596e1a177e4fc9984bb1a29c2b0eb93dcc383ca`. The regression fixture
retains all 13 raw fences, including literal backslash-n sequences.

## Rendering configuration

Use the public APIs already used by the reader. Enable the narrowly scoped
line-break compatibility option for these existing documents:

```js
import { parseMarkdown } from '@jarenjs/md';
import { createMdComponent } from '@jarenjs/md/component';
import { mermaidPlugin } from '@jarenjs/mermaid/plugin';
import { renderToString } from '@jarenjs/view';

const plugins = [mermaidPlugin({
  theme: 'dark',
  legacyLineBreaks: true,
})];
const md = createMdComponent({
  plugins, headingIds: true, headingAnchors: true, keyed: false,
});
const document = parseMarkdown(markdownSource, { plugins });
const html = renderToString(md.view(document));
```

Remove the Protosim rule `.doc-content .md-mermaid svg text { font-family:
var(--mono); }`. In the baseline, Chromium measured the ISR label at 270.53px
inside a 252.10px box: that rule selected Cascadia Code/Consolas after the
headless layout had measured proportional text. Removing that override on the
baseline made the ISR label 220.59px wide and eliminated the 32 rectangular-node
width overflows observed on that page. This part requires the Protosim CSS change.
JarenJS also declared a
Trebuchet/Verdana stack against a Helvetica-like measurement table. The default
stack now matches the table's Arial/Helvetica family, with conservative Unicode
fallback sizing. An overriding rule can still invalidate any precomputed layout.
The upstream mismatch is independently reproducible: a 160-character `i`
identifier measured 638.34px in the old font inside a 525.28px box without any
Protosim override. The regression checks long identifiers as well as the real
scheduler corpus.

If Protosim wants monospace diagram text, remove that rule and instead add this
option to the same `mermaidPlugin` call:

```js
font: {
  family: '"Cascadia Code", SFMono-Regular, Consolas, monospace',
  advance: 0.65,
}
```

This explicitly couples rendering to conservative headless font metrics.
Keep descendant font sizes, weights and letter spacing unchanged. Qualify any
different font stack on the supported consumer platforms; SSR cannot detect
which local fallback font will be installed.

Keep large diagrams readable with local scrolling, rather than clipping labels
or shrinking the entire SVG to phone width:

```css
.doc-content .md-mermaid { max-width: 100%; overflow-x: auto; }
.doc-content .md-mermaid svg { display: block; max-width: none; }
```

No diagram-source replacement or browser Mermaid runtime is needed. The block
diagram remains authored as `block-beta`; nested containers fit their titles and
children. It uses Mermaid's default automatic columns inside each container.
Add `columns 1` inside any container whose children should stack vertically.
The [format specification](MERMAID-FORMAT.md#62-nested-rectangular-block-diagrams)
lists the supported subset and rejected syntax.

For future portable documents, use `<br/>` or real newlines in Markdown-string
labels. Compatibility mode preserves doubled backslashes and other escapes;
write `#92;n` for an intentional literal single backslash-n under that mode.

## Git-source installation

Pin the commit tagged `v0.275.1`, which contains this recipe and its regression
tests, rather than the v0.275.0 baseline. Update the JarenJS submodule gitlink and
the root lockfile in one Protosim change. From the Protosim root, adjusting the
path to the actual submodule:

```powershell
$jarenPath = 'libraries/jarenjs'
$jarenRevision = 'v0.275.1'
git -C $jarenPath fetch origin
git -C $jarenPath checkout --detach $jarenRevision
npm install
```

Retain the existing local npm workspace wiring for `@jarenjs/md`,
`@jarenjs/mermaid`, `@jarenjs/view` and their workspace dependencies. Their JS
exports point directly at source, so no npm publication or JS build is needed.
For this reader, the complete runtime closure is these four workspaces. Merge
these entries into the existing root manifest, adjusting the submodule path;
the `file:` dependencies keep the reader on the local source rather than an old
exact registry version:

```json
{
  "workspaces": [
    "libraries/jarenjs/packages/core",
    "libraries/jarenjs/packages/view",
    "libraries/jarenjs/components/md",
    "libraries/jarenjs/components/mermaid"
  ],
  "dependencies": {
    "@jarenjs/md": "file:libraries/jarenjs/components/md",
    "@jarenjs/mermaid": "file:libraries/jarenjs/components/mermaid",
    "@jarenjs/view": "file:libraries/jarenjs/packages/view"
  }
}
```

Do not replace them with independently versioned registry packages. If Protosim
type-checks these packages, generate their declarations as described in
[Consuming Jaren](../../../docs/CONSUMING.md); declaration output is not tracked
in Git. Rebuild Protosim's static reader HTML after updating the source: the
deployed page contains build-time SVG, so changing only the gitlink does not
change the published page. Run Protosim's own build/check scripts, then commit
the gitlink, lockfile, CSS and reader configuration together before deploying.

## Regression evidence and limits

`test/mermaid/protosim.test.js` runs the raw 13-fence corpus through direct
Mermaid APIs and the Markdown component → SSR pipeline, checks identical SVG
output and deterministic layout, escape preservation, nested-block containment,
and the font contract. The website's `mermaid-protosim.spec.js` exercises those
SVGs in Chromium, Firefox and WebKit at 390, 768 and 1440px, in proportional and
configured monospace fonts, with SVG and HTML flowchart labels. It checks text
bounds against nodes and label backgrounds with padding, diamond interiors,
note shapes, SVG bounds and scroll-container width. It also reproduces overflow
when the unsupported descendant-only font override is reapplied.

The default headless metrics remain approximate. Arbitrary host typography,
glyphs wider than the supplied font contract, and full Mermaid block syntax are
not claimed. Wider diagrams intentionally scroll; text escaping a node is a
separate failure. The upstream change does not itself edit or deploy Protosim.
