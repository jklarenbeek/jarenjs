import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../components/md/styles/md.css', import.meta.url), 'utf8');

/** WCAG 2.x relative luminance of a #rrggbb colour. */
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio of two #rrggbb colours. */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const light = Object.fromEntries([...css.matchAll(/var\(--md-(tok-[a-z]+), (#[0-9a-f]{6})\)/g)].map((m) => [m[1], m[2]]));
const lightBg = /var\(--md-code-bg, (#[0-9a-f]{6})\)/.exec(css)[1];
const darkBlocks = [...css.matchAll(/--md-code-bg: (#[0-9a-f]{6});([^}]*)\}/g)];

describe('md.css highlight token colours', () => {
  it('declares a light fallback for each of the seven tokens', () => {
    assert.deepEqual(Object.keys(light).sort(), ['tok-com', 'tok-kw', 'tok-lit', 'tok-num', 'tok-op', 'tok-pun', 'tok-str']);
  });

  for (const [token, colour] of Object.entries(light)) {
    it(`reads ${token} at WCAG AA on the light code background`, () => {
      assert.ok(contrast(colour, lightBg) >= 4.5, `${token} ${colour} on ${lightBg}: ${contrast(colour, lightBg).toFixed(2)}:1`);
    });
  }

  it('reads every token at WCAG AA on the dark code background, in both dark blocks', () => {
    assert.equal(darkBlocks.length, 2);
    for (const [, bg, body] of darkBlocks) {
      const tokens = [...body.matchAll(/--md-(tok-[a-z]+): (#[0-9a-f]{6});/g)];
      assert.equal(tokens.length, 7);
      for (const [, token, colour] of tokens) {
        assert.ok(contrast(colour, bg) >= 4.5, `${token} ${colour} on ${bg}: ${contrast(colour, bg).toFixed(2)}:1`);
      }
    }
  });
});
