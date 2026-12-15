//@ts-check
/**
 * The rules a shipped class stylesheet keeps (`@jarenjs/view/styles/ui.css`,
 * `@jarenjs/app/styles/forms.css`): it reads host tokens only, a literal
 * colour appears only as a `var()` fallback, nothing moves outside
 * `prefers-reduced-motion: no-preference`, focus is visible and never
 * suppressed, it keys no rule on a theme class, and it is self-contained
 * (no `@import`, no `url()`), so a host may inject it as text. That every
 * inline edge is logical is `test/website/css-logical.test.js`'s rule, over
 * every shipped stylesheet. Enough CSS for these sheets: no strings holding
 * braces.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** @param {string} rel */
export const readRepo = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/**
 * @typedef {{ media: string | null, selector: string, body: string }} SheetRule
 */

/**
 * The style rules of a stylesheet, comments dropped, a rule inside a group
 * at-rule tagged with that block's prelude.
 * @param {string} css
 * @returns {{ statements: string[], rules: SheetRule[] }}
 */
export function parseRules(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  /** @type {string[]} */
  const statements = [];
  /** @type {SheetRule[]} */
  const rules = [];
  const walk = (/** @type {string} */ src, /** @type {string | null} */ media) => {
    let pos = 0;
    while (pos < src.length) {
      const open = src.indexOf('{', pos);
      const semi = src.indexOf(';', pos);
      if (semi !== -1 && (open === -1 || semi < open)) {
        statements.push(src.slice(pos, semi).trim());
        pos = semi + 1;
        continue;
      }
      if (open === -1) {
        if (src.slice(pos).trim() !== '') throw new Error(`text after the last rule: ${src.slice(pos).trim()}`);
        return;
      }
      const prelude = src.slice(pos, open).trim().replace(/\s+/g, ' ');
      let depth = 1;
      let end = open + 1;
      for (; depth > 0; end++) {
        if (end >= src.length) throw new Error(`the block after ${prelude} does not close`);
        if (src[end] === '{') depth++;
        else if (src[end] === '}') depth--;
      }
      const body = src.slice(open + 1, end - 1);
      if (prelude.startsWith('@')) walk(body, prelude);
      else rules.push({ media, selector: prelude, body: body.trim().replace(/\s+/g, ' ') });
      pos = end;
    }
  };
  walk(text, null);
  return { statements, rules };
}

/** The host token names `@jarenjs/view/styles/tokens.css` defines. */
export function hostTokens() {
  const css = readRepo('packages/view/styles/tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
  return new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
}

/** Every class a selector list names, without its dot. @param {string} selector */
export function selectorClasses(selector) {
  return [...selector.matchAll(/\.([a-z][a-z0-9-]*)/g)].map((m) => m[1]);
}

const COLOUR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|\b(?:white|black|red|green|blue|yellow|orange|purple|pink|gray|grey|silver|navy|teal)\b/g;

/**
 * The literal colours in a declaration value that are not inside a `var()`
 * fallback.
 * @param {string} value
 * @returns {string[]}
 */
export function bareColours(value) {
  /** @type {string[]} */
  const bare = [];
  for (const m of value.matchAll(COLOUR)) {
    // the parentheses open before the literal: is one of them a var( past its comma?
    /** @type {Array<{ isVar: boolean, fallback: boolean }>} */
    const stack = [];
    for (let i = 0; i < /** @type {number} */ (m.index); i++) {
      const ch = value[i];
      if (ch === '(') stack.push({ isVar: value.slice(Math.max(0, i - 3), i) === 'var', fallback: false });
      else if (ch === ')') stack.pop();
      else if (ch === ',' && stack.length > 0 && stack[stack.length - 1].isVar) stack[stack.length - 1].fallback = true;
    }
    if (!stack.some((frame) => frame.isVar && frame.fallback)) bare.push(m[0]);
  }
  return bare;
}

/**
 * Every way a class stylesheet breaks the rules above, as readable lines;
 * empty when it keeps them all.
 * @param {string} file - repository-relative
 * @returns {string[]}
 */
export function sheetProblems(file) {
  const css = readRepo(file);
  const tokens = hostTokens();
  const { statements, rules } = parseRules(css);
  /** @type {string[]} */
  const problems = [];
  for (const statement of statements) problems.push(`${file}: statement ${statement}`);
  if (/url\(/.test(css.replace(/\/\*[\s\S]*?\*\//g, ''))) problems.push(`${file}: reads a url()`);
  let focus = 0;
  for (const rule of rules) {
    if (/\.dark\b|\.light\b|data-theme/.test(rule.selector)) problems.push(`${file}: ${rule.selector} keys on a theme`);
    if (rule.selector.includes(':focus-visible') && /outline:\s*2px solid var\(--accent/.test(rule.body)) focus++;
    for (const part of rule.body.split(';')) {
      if (part.trim() === '') continue;
      const colon = part.indexOf(':');
      const name = part.slice(0, colon).trim();
      const value = part.slice(colon + 1).trim();
      if (name.startsWith('--')) problems.push(`${file}: ${rule.selector} defines ${name}`);
      for (const m of value.matchAll(/var\(\s*(--[a-z0-9-]+)/g))
        if (!tokens.has(m[1])) problems.push(`${file}: ${rule.selector} reads ${m[1]}, no host token`);
      for (const colour of bareColours(value)) problems.push(`${file}: ${rule.selector} { ${name} } has the literal colour ${colour}`);
      if (name === 'outline' && /^(?:none|0)\b/.test(value)) problems.push(`${file}: ${rule.selector} suppresses the outline`);
      if (/^(?:transition|animation)(?:-|$)/.test(name) && !(rule.media ?? '').includes('prefers-reduced-motion: no-preference'))
        problems.push(`${file}: ${rule.selector} moves outside prefers-reduced-motion: no-preference`);
    }
  }
  if (focus === 0) problems.push(`${file}: no visible :focus-visible outline`);
  return problems;
}

/**
 * The classes a package README's class table names in its first column,
 * within the section whose heading contains `heading`.
 * @param {string} readme - repository-relative
 * @param {string} heading
 * @returns {string[]}
 */
export function documentedClasses(readme, heading) {
  const text = readRepo(readme);
  const start = text.split('\n').findIndex((line) => /^#{2,4} /.test(line) && line.includes(heading));
  if (start === -1) throw new Error(`${readme} has no heading with ${heading}`);
  const lines = text.split('\n').slice(start + 1);
  const end = lines.findIndex((line) => /^#{2,4} /.test(line));
  return (end === -1 ? lines : lines.slice(0, end))
    .map((line) => /^\|\s*`\.([a-z][a-z0-9-]*)`/.exec(line))
    .filter((m) => m !== null)
    .map((m) => /** @type {RegExpExecArray} */ (m)[1]);
}
