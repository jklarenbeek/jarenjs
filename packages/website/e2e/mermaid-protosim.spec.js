//@ts-check
import { test, expect } from '@playwright/test';
import { renderMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';
import { schedulerHtml, schedulerOptions, schedulerMono } from '../../../test/mermaid/protosim-fixture.js';

const css = `body { margin: 0; } main { padding: 16px; max-width: 1100px; margin: auto; }
  pre { overflow: auto; } .md-mermaid { max-width: 100%; overflow-x: auto; }
  .md-mermaid svg { display: block; max-width: none; }`;

for (const width of [390, 768, 1440]) {
  for (const mono of [false, true]) {
    for (const htmlLabels of [false, true]) {
    test(`scheduler SSR labels and bounds at ${width}px (${mono ? 'configured mono' : 'default font'}, ${htmlLabels ? 'HTML' : 'SVG'} labels)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const options = { ...schedulerOptions, htmlLabels, ...(mono ? { font: schedulerMono } : {}) };
      await page.setContent('<style>' + css + '</style><main class="doc-content">' + schedulerHtml(options) + '</main>');
      await page.evaluate(() => document.fonts.ready);
      await expect(page.locator('.md-mermaid svg')).toHaveCount(13);
      const errors = await page.locator('.md-mermaid svg').evaluateAll((svgs) => {
        const failures = [];
        for (const [index, root] of svgs.entries()) {
          const svg = /** @type {SVGSVGElement} */ (root);
          const vb = svg.viewBox.baseVal;
          for (const text of svg.querySelectorAll('text')) {
            if (!text.textContent.trim()) continue;
            const b = text.getBBox();
            const name = `${index + 1}: ${text.textContent}`;
            if (b.x < -0.5 || b.y < -0.5 || b.x + b.width > vb.width + 0.5 || b.y + b.height > vb.height + 0.5) failures.push('SVG bounds: ' + name);
            const shape = text.parentElement.querySelector('.mm-node-shape, .mm-actor-shape, .mm-edge-label-bg, .mm-cluster-rect')
              ?? (text.parentElement.classList.contains('mm-note') ? text.parentElement.querySelector('rect') : null);
            if (!(shape instanceof SVGGraphicsElement)) continue;
            const s = shape.getBBox();
            const padding = shape.classList.contains('mm-edge-label-bg') ? 1 : 6;
            if (b.x < s.x + padding - 0.5 || b.x + b.width > s.x + s.width - padding + 0.5
              || b.y < s.y + 1 - 0.5 || b.y + b.height > s.y + s.height - 1 + 0.5) failures.push('shape bounds: ' + name);
            if (shape.tagName === 'polygon' && shape.getAttribute('points')?.trim().split(/\s+/).length === 4) {
              // The diamond's inscribed label rectangle, not merely its outer bounding box.
              const cx = s.x + s.width / 2, cy = s.y + s.height / 2;
              for (const x of [b.x - 3, b.x + b.width + 3]) for (const y of [b.y - 3, b.y + b.height + 3]) {
                if (Math.abs(x - cx) / (s.width / 2) + Math.abs(y - cy) / (s.height / 2) > 1.01) failures.push('diamond padding: ' + name);
              }
            }
          }
          for (const object of svg.querySelectorAll('foreignObject')) {
            const shape = object.parentElement.querySelector('.mm-node-shape, .mm-edge-label-bg, .mm-cluster-rect');
            if (shape === null) continue;
            const s = shape.getBoundingClientRect();
            const padding = shape.classList.contains('mm-edge-label-bg') ? 1 : 6;
            for (const line of object.querySelectorAll(':scope > div > div')) {
              const b = line.getBoundingClientRect();
              if (b.left < s.left + padding - 0.5 || b.right > s.right - padding + 0.5 || b.top < s.top - 0.5 || b.bottom > s.bottom + 0.5) failures.push('HTML shape bounds: ' + line.textContent);
            }
          }
          const content = svg.getBBox();
          if (content.x < -0.5 || content.y < -0.5 || content.x + content.width > vb.width + 0.5 || content.y + content.height > vb.height + 0.5) failures.push('drawing bounds: ' + (index + 1));
        }
        return failures;
      });
      expect(errors).toEqual([]);
      // Large diagrams scroll at their readable natural size, inside the page.
      expect(await page.locator('.md-mermaid').evaluateAll((blocks) => blocks.some((el) => el.scrollWidth > el.clientWidth))).toBe(true);
      expect(await page.locator('.md-mermaid').evaluateAll((blocks) => blocks.every((el) => el.getBoundingClientRect().right <= innerWidth))).toBe(true);
    });
    }
  }
}

test('a descendant-only monospace override is a font contract mismatch', async ({ page }) => {
  // A short label can fit the padding even with a mismatched font. Narrow
  // advances make the difference observable across installed mono fonts.
  const source = 'flowchart TD\n    ISR["Hardware ISR<br/>iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii"]';
  const svg = renderToString(renderMermaid(source));
  await page.setContent('<main class="doc-content"><div class="md-mermaid">' + svg + '</div></main>');
  const overflow = () => page.locator('.mm-label').evaluate((el) => {
    const text = /** @type {SVGGraphicsElement} */ (el).getBBox();
    const shape = /** @type {SVGGraphicsElement} */ (el.parentElement.querySelector('.mm-node-shape')).getBBox();
    return text.width > shape.width;
  });
  expect(await overflow()).toBe(false);
  await page.addStyleTag({ content: '.doc-content .md-mermaid svg text { font-family: "Cascadia Code", SFMono-Regular, Consolas, monospace; }' });
  expect(await overflow()).toBe(true);
});

test('long identifiers and nested multiline titles retain padding', async ({ page }) => {
  const identifier = 'i'.repeat(160) + '→①';
  const source = 'flowchart TD\nsubgraph O ["Outer<br/>second line"]\nsubgraph I ["' + identifier + '"]\nA["' + identifier + '<br/>next"]\nend\nend';
  for (const htmlLabels of [false, true]) for (const font of [undefined, schedulerMono]) {
    await page.setContent(renderToString(renderMermaid(source, { htmlLabels, font })));
    const errors = await page.locator('svg').evaluate((root) => {
      const failures = [];
      for (const label of root.querySelectorAll('text, foreignObject > div > div')) {
        const group = label.closest('.mm-node, .mm-cluster');
        const shape = group?.querySelector('.mm-node-shape, .mm-cluster-rect');
        if (!shape) continue;
        const b = label.getBoundingClientRect(), s = shape.getBoundingClientRect();
        if (b.left < s.left + 6 || b.right > s.right - 6 || b.top < s.top || b.bottom > s.bottom) failures.push({ text: label.textContent, label: b.toJSON(), shape: s.toJSON() });
      }
      const frames = [...root.querySelectorAll('.mm-cluster-rect')].map((el) => el.getBoundingClientRect());
      if (frames.length !== 2 || frames[1].top < frames[0].top + 40 || frames[1].bottom > frames[0].bottom - 17) failures.push('nested frame containment');
      return failures;
    });
    expect(errors, JSON.stringify({ htmlLabels, font })).toEqual([]);
  }
});
