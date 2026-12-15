//@ts-check
/**
 * @file The shipped class vocabulary (`@jarenjs/view/styles/ui.css`): it
 * keeps the class-sheet rules (host tokens only, a literal colour only as a
 * fallback, visible focus, movement only without reduced
 * motion, no theme selector, self-contained), every class it styles is a
 * `jaren-` class, and the package README's class table names exactly
 * those classes.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';

import { readRepo, parseRules, selectorClasses, sheetProblems, documentedClasses, bareColours } from '../lib/class-sheet.js';

const SHEET = 'packages/view/styles/ui.css';

describe('view — the shipped class vocabulary', () => {
  const rules = parseRules(readRepo(SHEET)).rules;
  const styled = new Set(rules.flatMap((rule) => selectorClasses(rule.selector)));

  it('styles the vocabulary, every class under the jaren- prefix', () => {
    assert.deepStrictEqual([...styled].filter((name) => !name.startsWith('jaren-')), []);
    for (const name of ['jaren-card', 'jaren-toolbar', 'jaren-table', 'jaren-badge', 'jaren-stack', 'jaren-cluster',
      'jaren-empty', 'jaren-status-ok', 'jaren-status-warn', 'jaren-status-fail', 'jaren-button-primary']) assert.ok(styled.has(name), name);
  });

  it('keeps the class-sheet rules', () => {
    assert.deepStrictEqual(sheetProblems(SHEET), []);
  });

  it('tells a fallback colour from a bare one', () => {
    assert.deepStrictEqual(bareColours('var(--fg, hsl(224 20% 14%))'), []);
    assert.deepStrictEqual(bareColours('var(--ok-ink, var(--ok, #0a0))'), []);
    assert.deepStrictEqual(bareColours('1px solid #ccc'), ['#ccc']);
    assert.deepStrictEqual(bareColours('hsl(0 0% 0%) var(--fg)'), ['hsl(']);
    assert.deepStrictEqual(bareColours('var(--fg) white'), ['white']);
  });

  it('the README class table names exactly the classes it styles', () => {
    const table = documentedClasses('packages/view/README.md', 'styles/ui.css');
    assert.strictEqual(new Set(table).size, table.length, 'each class once');
    assert.deepStrictEqual([...table].sort(), [...styled].sort());
  });
});
