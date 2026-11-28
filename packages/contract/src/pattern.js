//@ts-check
/**
 * @file What strings a schema's `pattern` lets through, read for the
 * contract diff's empty-schema decision: a pattern parsed once into the
 * constructs it is made of, then read four ways — the set of match
 * signatures (whether the pattern matches no string at all), the length
 * of a match (whether length bounds beside it leave room for one), a
 * search for a witness, a string the validator's own pattern tester and
 * the length bounds accept, and the pattern's language read exactly
 * where its constructs allow it (every string of one character per cell
 * of the code points its sets tell apart, up to a length past which
 * none is missing). Lengths count in the unit the validator counts in,
 * or in every unit where that is not known. A witness proves a
 * string-only schema holds a value; a signature set, a length reading or
 * an exact search that leaves none proves it holds nothing; none of them
 * is an honest "cannot tell".
 */

import { createSchemaPatternTester } from '@jarenjs/validate/references';

/**
 * One construct of a pattern:
 * - `anchor`: `^` (`caret`) or `$`;
 * - `set`: one character from a class, an escape or a literal (`src` its
 *   spelling; `none` where the class admits no character);
 * - `never`: a negative lookaround of nothing (`(?!)`), which never holds;
 * - `zero`: a word boundary, which consumes nothing;
 * - `ref`: a back-reference, by `index` or by `name`;
 * - `look`: a lookaround (`body` the pattern it looks for);
 * - `modifier`: a modifier group (`(?i:…)`);
 * - `group`: a group (`index` and `name` where it captures);
 * - `seq`, `alt`, `repeat`.
 * @typedef {{ k: 'anchor', caret: boolean }
 *   | { k: 'set', src: string, none: boolean }
 *   | { k: 'never' } | { k: 'zero' }
 *   | { k: 'ref', index: number | null, name: string | null }
 *   | { k: 'look', body: Construct }
 *   | { k: 'modifier', body: Construct }
 *   | { k: 'group', body: Construct, index: number | null, name: string | null }
 *   | { k: 'seq', items: Construct[] }
 *   | { k: 'alt', options: Construct[] }
 *   | { k: 'repeat', body: Construct, min: number, max: number }} Construct
 */

/**
 * Parse a pattern source (read in Unicode mode, as the validator compiles
 * it). `read` is `false` where a construct ran past the source or a
 * quantifier did not parse.
 * @param {string} source
 * @returns {{ root: Construct, read: boolean }}
 */
function parsePattern(source) {
  const n = source.length;
  let i = 0;
  let unread = false;
  let groups = 0;
  const at = (/** @type {number} */ k) => (k < n ? source[k] : '');
  const skipPast = (/** @type {string} */ close) => {
    const end = source.indexOf(close, i);
    if (end < 0) unread = true;
    i = end < 0 ? n : end + 1;
  };
  const hexAt = (/** @type {number} */ k) => (/^[0-9a-fA-F]{4}$/.test(source.slice(k, k + 4)) ? Number.parseInt(source.slice(k, k + 4), 16) : -1);
  /** One escape after the `\` at `i`, in a class or out of one: the letter it names. */
  const escape = () => {
    const letter = at(i + 1);
    if (letter === 'p' || letter === 'P' || (letter === 'u' && at(i + 2) === '{')) skipPast('}');
    else if (letter === 'k') skipPast('>');
    else if (letter === 'u') {
      const lead = hexAt(i + 2);
      i += 6;
      // an escaped surrogate pair is one code point in Unicode mode
      if (lead >= 0xD800 && lead <= 0xDBFF && at(i) === '\\' && at(i + 1) === 'u' && hexAt(i + 2) >= 0xDC00 && hexAt(i + 2) <= 0xDFFF) i += 6;
    }
    else if (letter === 'x') i += 4;
    else if (letter === 'c') i += 3;
    else if (letter >= '1' && letter <= '9') {
      i += 2;
      while (at(i) >= '0' && at(i) <= '9') i++;
    }
    else i += 2;
    return letter;
  };
  /** @returns {Construct} */
  const characterClass = () => {
    const start = i;
    i++;
    const negated = at(i) === '^';
    if (negated) i++;
    const letters = new Set();
    let members = 0;
    while (i < n && at(i) !== ']') {
      members++;
      if (at(i) === '\\') letters.add(escape());
      else i += /** @type {number} */ (source.codePointAt(i)) > 0xFFFF ? 2 : 1;
    }
    i++;
    const everything = ['dD', 'sS', 'wW'].some((pair) => letters.has(pair[0]) && letters.has(pair[1]));
    return { k: 'set', src: source.slice(start, i), none: negated ? everything : members === 0 };
  };
  /** @returns {Construct} */
  const group = () => {
    /** @type {'group' | 'look' | 'modifier'} */
    let kind = 'group';
    /** @type {number | null} */
    let index = null;
    /** @type {string | null} */
    let name = null;
    if (at(i + 1) !== '?') {
      i++;
      index = ++groups;
    }
    else if (at(i + 2) === ':') i += 3;
    else if (at(i + 2) === '<' && at(i + 3) !== '=' && at(i + 3) !== '!') {
      const from = i + 3;
      skipPast('>');
      index = ++groups;
      name = source.slice(from, i - 1);
    }
    else {
      // a lookaround (`(?!)` never matches) or a modifier group
      const negative = at(i + 2) === '!' || (at(i + 2) === '<' && at(i + 3) === '!');
      kind = at(i + 2) === '=' || at(i + 2) === '!' || at(i + 2) === '<' ? 'look' : 'modifier';
      if (kind === 'look') i += at(i + 2) === '<' ? 4 : 3;
      else skipPast(':');
      if (negative && at(i) === ')') {
        i++;
        return { k: 'never' };
      }
    }
    const body = disjunction();
    if (at(i) !== ')') unread = true;
    i++;
    return kind === 'group' ? { k: 'group', body, index, name } : { k: kind, body };
  };
  /** @returns {Construct} */
  const atom = () => {
    const c = at(i);
    const start = i;
    if (c === '^' || c === '$') {
      i++;
      return { k: 'anchor', caret: c === '^' };
    }
    if (c === '[') return characterClass();
    if (c === '(') return group();
    if (c === '\\') {
      const letter = escape();
      if (letter === 'b' || letter === 'B' || letter === '') return { k: 'zero' };
      if (letter === 'k') return { k: 'ref', index: null, name: source.slice(start + 3, i - 1) };
      if (letter >= '1' && letter <= '9') return { k: 'ref', index: Number(source.slice(start + 1, i)), name: null };
      return { k: 'set', src: source.slice(start, i), none: false };
    }
    i += /** @type {number} */ (source.codePointAt(i)) > 0xFFFF ? 2 : 1;
    return { k: 'set', src: source.slice(start, i), none: false };
  };
  /** @param {Construct} x @returns {Construct} */
  const quantified = (x) => {
    const c = at(i);
    let min = 1;
    let max = 1;
    if (c === '*' || c === '+' || c === '?') {
      i++;
      min = c === '+' ? 1 : 0;
      max = c === '?' ? 1 : Infinity;
    }
    else if (c === '{') {
      const bounds = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i));
      if (bounds === null) {
        unread = true;
        return x;
      }
      i += bounds[0].length;
      min = Number(bounds[1]);
      max = bounds[2] === undefined ? min : bounds[3] === '' ? Infinity : Number(bounds[3]);
    }
    else return x;
    if (at(i) === '?') i++;
    return { k: 'repeat', body: x, min, max };
  };
  /** @returns {Construct} */
  const alternative = () => {
    /** @type {Construct[]} */
    const items = [];
    while (i < n && at(i) !== '|' && at(i) !== ')') items.push(quantified(atom()));
    return { k: 'seq', items };
  };
  /** @returns {Construct} */
  function disjunction() {
    const options = [alternative()];
    while (at(i) === '|') {
      i++;
      options.push(alternative());
    }
    return options.length === 1 ? options[0] : { k: 'alt', options };
  }
  const root = disjunction();
  return { root, read: !unread && i === n };
}

//#region whether a pattern matches no string

// A pattern is read as the set of signatures its matches may have, three
// bits each: the match passes a `^` before it consumes a character, it
// passes a `$` after its last one, it consumes one. Without the `m` flag
// `^` holds only where the text starts and `$` where it ends, so a
// sequence drops a pair whose `^` follows a consumed character or whose
// `$` precedes one; an alternative unites; a class that admits no
// character (`[]`, `[^\s\S]`) has no signature. A construct the reading
// does not model — a lookaround, a word boundary, a back-reference, a
// modifier group — reads as the empty match that constrains nothing, so
// the set only ever over-approximates: an empty set is a proof.
const CARET = 1;
const DOLLAR = 2;
const CONSUMES = 4;
/** The signature set of the empty match alone. */
const EMPTY_MATCH = 1;
/** The signature set of one character. */
const ONE_CHAR = 1 << CONSUMES;

/**
 * The signatures of a match of `x` followed by a match of `y`.
 * @param {number} x @param {number} y
 */
function followedBy(x, y) {
  let out = 0;
  for (let s = 0; s < 8; s++) {
    if ((x & (1 << s)) === 0) continue;
    for (let t = 0; t < 8; t++) {
      if ((y & (1 << t)) === 0 || ((s & CONSUMES) && (t & CARET)) || ((s & DOLLAR) && (t & CONSUMES))) continue;
      out |= 1 << (s | t);
    }
  }
  return out;
}

/**
 * The signatures of `x` repeated `min` to `max` times. The powers of a
 * set walk at most 256 sets, so they cycle: the range is read over one
 * turn of the cycle past `min`.
 * @param {number} x @param {number} min @param {number} max
 */
function repeated(x, min, max) {
  if (!Number.isSafeInteger(min)) return EMPTY_MATCH;
  const powers = [EMPTY_MATCH];
  const index = new Map([[EMPTY_MATCH, 0]]);
  let next = followedBy(EMPTY_MATCH, x);
  while (!index.has(next)) {
    index.set(next, powers.length);
    powers.push(next);
    next = followedBy(next, x);
  }
  const start = /** @type {number} */ (index.get(next));
  const period = powers.length - start;
  let out = 0;
  for (let k = min; k <= Math.min(max, min + powers.length); k++) {
    out |= powers[k < powers.length ? k : start + ((k - start) % period)];
  }
  return out;
}

/**
 * The signature set of a construct.
 * @param {Construct} x
 * @returns {number}
 */
function signatures(x) {
  switch (x.k) {
    case 'anchor': return 1 << (x.caret ? CARET : DOLLAR);
    case 'set': return x.none ? 0 : ONE_CHAR;
    case 'never': return 0;
    case 'group': return signatures(x.body);
    case 'seq': return x.items.reduce((out, item) => followedBy(out, signatures(item)), EMPTY_MATCH);
    case 'alt': return x.options.reduce((out, option) => out | signatures(option), 0);
    case 'repeat': return repeated(signatures(x.body), x.min, x.max);
    default: return EMPTY_MATCH;
  }
}

/**
 * Whether a `pattern` matches no string, as the validator compiles it: a
 * source that does not compile in Unicode mode (the validator then reads
 * a `/source/flags` literal, or refuses it) answers no, and so does any
 * other pattern the signature reading above cannot prove empty.
 * @param {string} source
 */
export function patternMatchesNothing(source) {
  const parsed = compiledParse(source);
  return parsed !== null && parsed.read && signatures(parsed.root) === 0;
}

/**
 * {@link parsePattern} of a source that compiles in Unicode mode, or `null`.
 * @param {string} source
 */
function compiledParse(source) {
  try {
    void new RegExp(source, 'u');
  }
  catch {
    return null;
  }
  return parsePattern(source);
}

//#endregion

//#region whether length bounds leave room for a match

/**
 * The fewest code points a match of a construct consumes (`min`) and,
 * of them, the fewest that are each a grapheme cluster of their own
 * however the string around them reads (`safe`: {@link clusterSafe}
 * characters outside a modifier group, whose `i` may fold one past
 * ASCII) — a lookaround or a back-reference read as consuming none, so
 * neither is ever more than a match holds — and the most UTF-16 units a
 * match consumes (`max`), `Infinity` where that is unbounded and `null`
 * where a back-reference makes it unknown.
 * @param {Construct} x
 * @returns {{ min: number, max: number | null, safe: number }}
 */
function matchLengths(x) {
  switch (x.k) {
    case 'set': return x.none ? NO_MATCH : { min: 1, max: unitWidth(x.src), safe: clusterSafe(x.src) ? 1 : 0 };
    case 'never': return NO_MATCH;
    case 'ref': return { min: 0, max: null, safe: 0 };
    case 'modifier': return { ...matchLengths(x.body), safe: 0 };
    case 'group': return matchLengths(x.body);
    case 'seq': {
      const items = x.items.map(matchLengths);
      if (items.some((item) => item.min === Infinity)) return NO_MATCH;
      return items.reduce((out, item) => ({
        min: out.min + item.min,
        max: out.max === null || item.max === null ? null : out.max + item.max,
        safe: out.safe + item.safe,
      }), { min: 0, max: /** @type {number | null} */ (0), safe: 0 });
    }
    case 'alt': return x.options.map(matchLengths).reduce((out, option) => ({
      min: Math.min(out.min, option.min),
      max: out.max === null || option.max === null ? null : Math.max(out.max, option.max),
      safe: Math.min(out.safe, option.safe),
    }), NO_MATCH);
    case 'repeat': {
      const body = matchLengths(x.body);
      if (body.min === Infinity) return x.min === 0 ? { min: 0, max: 0, safe: 0 } : NO_MATCH;
      const max = body.max === null ? null : x.max === 0 || body.max === 0 ? 0 : x.max * body.max;
      return { min: x.min * body.min, max, safe: x.min * body.safe };
    }
    default: return { min: 0, max: 0, safe: 0 };
  }
}

/** The lengths of a construct no string matches. */
const NO_MATCH = Object.freeze({ min: Infinity, max: /** @type {number | null} */ (-Infinity), safe: Infinity });

/**
 * The most UTF-16 units the one character a `set` construct spells
 * consumes: two where it may be an astral character.
 * @param {string} src
 */
function unitWidth(src) {
  if (src === '.') return 2;
  if (src[0] === '[') return src[1] === '^' || /\\[pPDSW]|\\u\{|\\u[dD][89abAB]|[\uD800-\uDBFF]/.test(src) ? 2 : 1;
  if (src[0] !== '\\') return src.length;
  if (/^\\[pPDSW]/.test(src) || src.length === 12) return 2;
  return src.startsWith('\\u{') && Number.parseInt(src.slice(3, -1), 16) > 0xFFFF ? 2 : 1;
}

/**
 * The code point of a character a class or escape spells, or `null`
 * where it spells a set of them or is not read here.
 * @param {string} src - one literal character or one escape
 * @returns {number | null}
 */
function spelledCodePoint(src) {
  if (src[0] !== '\\') return src.length === 0 ? null : /** @type {number} */ (src.codePointAt(0));
  const letter = src[1];
  if (letter === 'x' || (letter === 'u' && src[2] !== '{')) return Number.parseInt(src.slice(2, letter === 'x' ? 4 : 6), 16);
  if (letter === 'u') return Number.parseInt(src.slice(3, -1), 16);
  if (letter === 'c') return src.charCodeAt(2) % 32;
  const named = { t: 9, n: 10, v: 11, f: 12, r: 13, 0: 0 }[letter];
  if (named !== undefined) return named;
  return /[A-Za-z0-9]/.test(letter) ? null : letter.charCodeAt(0);
}

/**
 * Whether every character a `set` construct admits is ASCII and no line
 * feed — characters each of which starts a grapheme cluster of its own
 * (the only ASCII pair that joins is CR LF), so a string holding `k` of
 * them is at least `k` long however the validator counts its length.
 * @param {string} src
 */
function clusterSafe(src) {
  const safe = (/** @type {number | null} */ c) => c !== null && c < 0x80 && c !== 10;
  if (src[0] !== '[') return src === '\\d' || src === '\\w' || (src !== '.' && safe(spelledCodePoint(src)));
  if (src[1] === '^') return false;
  const listed = members(src.slice(1, -1));
  for (let k = 0; k < listed.length; k++) {
    const member = listed[k];
    if (member === '\\d' || member === '\\w') continue;
    const low = member === '\\b' ? 8 : spelledCodePoint(member);
    if (!safe(low)) return false;
    if (listed[k + 1] === '-' && k + 2 < listed.length) {
      const high = listed[k + 2] === '\\b' ? 8 : spelledCodePoint(listed[k + 2]);
      if (!safe(high) || /** @type {number} */ (low) > 10 !== /** @type {number} */ (high) > 10) return false;
      k += 2;
    }
  }
  return true;
}

/**
 * The members a class body (or one escape or character) spells, in
 * order: an escape, or one character — a `-` between two makes a range.
 * @param {string} body
 * @returns {string[]}
 */
const members = (body) => body.match(/\\u\{[0-9a-fA-F]+\}|\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}|\\c[A-Za-z]|\\[pPk]\{[^}]*\}|\\.|[\s\S]/gu) ?? [];

//#endregion

//#region a witness

/** The characters a witness is built from, in the order they are tried: each class of characters first, then the rest. */
const POOL = [...'abAB01xyzXYZ9_-.@ !#$%&*+/:;=?^~,()[]{}|\\\'"<>`\t\n\r', ...Array.from({ length: 95 }, (_, k) => String.fromCharCode(32 + k)),
  '\u00e9', '\u00df', '\u0436', '\u03a9', '\u4e2d', '\u20ac', '\u00a0', '\u2028', '\u0301', '\u{1F600}', '\u{10000}'];
const KINDS = [/[a-z]/, /[A-Z]/, /[0-9]/, /[!-/:-@[-`{-~]/, /[\s]/, /[^ -~\s]/u];

/** {@link admits}' answers, by the characters named and the spelling. @type {Map<string, string[]>} */
const admitted = new Map();

/**
 * Up to six characters a `set` construct admits, as its own spelling
 * matches them in Unicode mode — tried from the characters the pattern's
 * parts name (`named`), then {@link POOL}; one of each kind first, so a
 * run of them mixes letters, digits and signs, and a sign another part
 * looks for (`(?=.*[!@#])` beside `.{8,}`) is among them.
 * @param {string} src
 * @param {string[]} named
 */
function admits(src, named) {
  const key = named.join('') + '\u0000' + src;
  let chars = admitted.get(key);
  if (chars !== undefined) return chars;
  chars = [];
  try {
    const one = new RegExp(`^(?:${src})$`, 'u');
    const all = [...new Set([...named, ...POOL])].filter((c) => one.test(c));
    for (const kind of KINDS) {
      const c = all.find((x) => kind.test(x));
      if (c !== undefined) chars.push(c);
    }
    for (const c of all) if (chars.length < 6 && !chars.includes(c)) chars.push(c);
  }
  catch {
    // a spelling that compiles only inside its pattern contributes no character
  }
  if (admitted.size >= 4096) admitted.clear();
  admitted.set(key, chars);
  return chars;
}

/**
 * The characters the `set` constructs of a pattern spell by name (a
 * literal, an escape of one, a class member or a range's ends), in order.
 * @param {Construct} x
 * @returns {string[]}
 */
function namedIn(x) {
  switch (x.k) {
    case 'set': {
      if (x.src === '.') return [];
      const listed = members(x.src[0] === '[' ? x.src.slice(x.src[1] === '^' ? 2 : 1, -1) : x.src);
      // a `-` between two members joins a range and names no character
      return listed.filter((member, k) => member !== '-' || k === 0 || k === listed.length - 1).map(spelledCodePoint)
        .filter((c) => c !== null).map((c) => String.fromCodePoint(/** @type {number} */ (c)));
    }
    case 'look': case 'modifier': case 'group': case 'repeat': return namedIn(x.body);
    case 'seq': return x.items.flatMap(namedIn);
    case 'alt': return x.options.flatMap(namedIn);
    default: return [];
  }
}

/** A partial witness: the text so far, its length in code points and what each group captured. @typedef {{ s: string, n: number, caps: Record<string, string> }} Partial */

/** Partials kept per code-point length. */
const PER_LENGTH = 3;

/** The pairings one search may weigh before it gives up: the answer is then `'unsure'`, never a guess. */
const SEARCH_BUDGET = 5000000;

/** Thrown when a search spent its budget. */
const SPENT = Symbol('spent');

/** The partial nothing has been built into yet. @type {Partial} */
const START = Object.freeze({ s: '', n: 0, caps: Object.freeze({}) });

/**
 * The search a witness is built in: the longest partial kept, in code
 * points, the characters the pattern's own parts name, what each
 * construct matches on its own, and the pairings left to weigh.
 * @typedef {{ cap: number, named: string[], built: Map<Construct, Partial[]>, left: number }} Search
 */

/**
 * Strings a construct may match on its own, built from its parts — a
 * lookaround and a word boundary passed over, a back-reference copying
 * what its group captured earlier in the same sequence — at most
 * {@link PER_LENGTH} per length up to `cap` code points, each construct
 * built once per search. Candidates only: the pattern tester decides.
 * @param {Construct} x
 * @param {Search} search
 * @returns {Partial[]}
 */
function built(x, search) {
  let out = search.built.get(x);
  if (out === undefined) {
    out = build(x, search);
    search.built.set(x, out);
  }
  return out;
}

/** {@link built}, unmemoized. @param {Construct} x @param {Search} search @returns {Partial[]} */
function build(x, search) {
  switch (x.k) {
    case 'set': return x.none ? [] : admits(x.src, search.named).map((c) => ({ s: c, n: 1, caps: START.caps }));
    case 'never': return [];
    case 'modifier': return built(x.body, search);
    case 'group': {
      const inner = built(x.body, search);
      if (x.index === null) return inner;
      return inner.map((r) => ({ ...r, caps: { ...r.caps, [String(x.index)]: r.s, ...(x.name === null ? {} : { [x.name]: r.s }) } }));
    }
    case 'seq': {
      let out = [START];
      for (const item of x.items) {
        // a back-reference copies what this very partial captured
        out = item.k === 'ref' ? prune(out.map((p) => {
          const text = p.caps[item.name ?? String(item.index)] ?? '';
          return { s: p.s + text, n: p.n + [...text].length, caps: p.caps };
        }), search.cap) : joined(out, built(item, search), search);
      }
      return out;
    }
    case 'alt': return prune(x.options.flatMap((option) => built(option, search)), search.cap);
    case 'repeat': {
      const body = built(x.body, search);
      /** @type {Partial[]} */
      let out = x.min === 0 ? [START] : [];
      let current = [START];
      for (let k = 1; k <= x.max && current.length > 0; k++) {
        const next = joined(current, body, search);
        const longest = Math.max(...current.map((p) => p.n));
        const grew = next.some((p) => p.n > longest);
        if (k >= x.min) out = prune([...out, ...next], search.cap);
        // a body that consumes nothing more repeats into what it already built
        if (!grew) {
          if (k >= x.min) break;
          k = x.min - 1;
        }
        current = next;
      }
      return out;
    }
    default: return [START];
  }
}

/**
 * Each partial followed by a match of the next construct (`after`), at
 * most {@link PER_LENGTH} per length up to the search's cap, the
 * matches taken from one past the partial's length on, so a run mixes the
 * characters a class admits.
 * @param {Partial[]} partials
 * @param {Partial[]} after
 * @param {Search} search
 * @returns {Partial[]}
 */
function joined(partials, after, search) {
  /** @type {Map<number, Partial[]>} */
  const byLength = new Map();
  for (const r of after) byLength.set(r.n, [...(byLength.get(r.n) ?? []), r]);
  /** @type {Map<number, number>} */
  const kept = new Map();
  /** @type {Partial[]} */
  const out = [];
  for (const p of partials) {
    for (const [n, list] of byLength) {
      if (--search.left < 0) throw SPENT;
      const length = p.n + n;
      if (length > search.cap) continue;
      for (let j = 0; j < list.length && (kept.get(length) ?? 0) < PER_LENGTH; j++) {
        const r = list[(p.n + j) % list.length];
        kept.set(length, (kept.get(length) ?? 0) + 1);
        out.push({ s: p.s + r.s, n: length, caps: Object.keys(r.caps).length === 0 ? p.caps : { ...p.caps, ...r.caps } });
      }
    }
  }
  return out;
}

/**
 * At most {@link PER_LENGTH} partials per code-point length, none past `cap`.
 * @param {Partial[]} partials @param {number} cap
 */
function prune(partials, cap) {
  /** @type {Map<number, number>} */
  const kept = new Map();
  return partials.filter((p) => {
    const count = kept.get(p.n) ?? 0;
    if (p.n > cap || count >= PER_LENGTH) return false;
    kept.set(p.n, count + 1);
    return true;
  });
}

/**
 * The lengths of a string the validator may count: UTF-16 units, code
 * points and grapheme clusters.
 * @param {string} s
 */
function lengthsOf(s) {
  let clusters = 0;
  for (const _ of SEGMENTER.segment(s)) clusters++;
  return [s.length, [...s].length, clusters];
}

const SEGMENTER = new Intl.Segmenter();

//#endregion

/** {@link stringsHeld}'s answers, by unit, bounds and patterns. @type {Map<string, 'none' | 'some' | 'unsure'>} */
const heldKnown = new Map();

/**
 * The unit a validator counts `minLength` and `maxLength` in, or `null`
 * where it is not known (every unit is then read).
 * @typedef {'grapheme' | 'codepoint' | 'utf16' | null} LengthUnit
 */

/**
 * Whether any string matches every pattern of `sources` within the
 * length bounds beside them, as a validator counting a length in `unit`
 * reads them (`null`: however it counts one): `'none'` where none can —
 * a pattern matches no string ({@link patternMatchesNothing}), a match
 * holds more characters than `maxLength` lets through (each counted as
 * the unit counts it: a code point in UTF-16 units and code points, a
 * character that is a grapheme cluster of its own otherwise; none but
 * the empty string under `maxLength: 0`), a pattern spans the whole
 * string and its longest match is shorter than `minLength`, or the
 * patterns' language read exactly ({@link exactlyHeld}) holds no string
 * the bounds admit —, `'some'` where a witness passes the validator's
 * pattern tester for every pattern and the bounds, and `'unsure'`
 * otherwise.
 * @param {string | string[]} sources
 * @param {number} minLength - 0 where none is given
 * @param {number} maxLength - `Infinity` where none is given
 * @param {LengthUnit} [unit]
 * @returns {'none' | 'some' | 'unsure'}
 */
export function stringsHeld(sources, minLength, maxLength, unit = null) {
  const list = typeof sources === 'string' ? [sources] : sources;
  const key = `${unit} ${minLength} ${maxLength} ${JSON.stringify(list)}`;
  let answer = heldKnown.get(key);
  if (answer === undefined) {
    answer = readHeld(list, minLength, maxLength, unit);
    if (heldKnown.size >= 4096) heldKnown.clear();
    heldKnown.set(key, answer);
  }
  return answer;
}

/**
 * Whether a string's length, counted in `unit` (every unit where it is
 * `null`), lies within the bounds.
 * @param {string} s @param {number} minLength @param {number} maxLength @param {LengthUnit} unit
 */
function fitsIn(s, minLength, maxLength, unit) {
  const [units, points, clusters] = lengthsOf(s);
  const counted = unit === 'utf16' ? [units] : unit === 'codepoint' ? [points] : unit === 'grapheme' ? [clusters] : [units, points, clusters];
  return counted.every((length) => length >= minLength && length <= maxLength);
}

/**
 * Whether the bounds alone prove a pattern holds no string: a match holds
 * more characters than `maxLength` admits, or the pattern spans the whole
 * string and its longest match is shorter than `minLength`.
 * @param {Construct} root @param {number} minLength @param {number} maxLength @param {LengthUnit} unit
 */
function boundsRefuse(root, minLength, maxLength, unit) {
  const lengths = matchLengths(root);
  // every code point is at least one UTF-16 unit and one code point; a
  // grapheme cluster may hold several, so only the characters that are
  // each a cluster of their own count there
  const fewest = unit === 'utf16' || unit === 'codepoint' ? lengths.min : lengths.safe;
  if (fewest > maxLength) return true;
  // the most a match holds: UTF-16 units bound every unit, code points
  // bound code points and clusters
  const most = unit === 'codepoint' || unit === 'grapheme' ? longest(root, groupsOf(root), false) : lengths.max;
  return wholeString(root) && most !== null && most < minLength;
}

/**
 * Whether every match of a construct passes a `^` before it consumes
 * anything and a `$` after it: the match is the whole string.
 * @param {Construct} root
 */
function wholeString(root) {
  return (signatures(root) & ~(1 << (CARET | DOLLAR | CONSUMES)) & ~(1 << (CARET | DOLLAR))) === 0;
}

/** {@link stringsHeld}, uncached. @param {string[]} sources @param {number} minLength @param {number} maxLength @param {LengthUnit} unit @returns {'none' | 'some' | 'unsure'} */
function readHeld(sources, minLength, maxLength, unit) {
  /** @type {((value: string) => boolean)[]} */
  const testers = [];
  try {
    for (const source of sources) testers.push(createSchemaPatternTester(source));
  }
  catch {
    return 'unsure';
  }
  const passes = (/** @type {string} */ s) => testers.every((tests) => tests(s));
  // the one string no longer than nothing
  if (maxLength === 0) return minLength === 0 && passes('') ? 'some' : 'none';
  const parsed = sources.map(compiledParse);
  for (const p of parsed) {
    if (p !== null && p.read && (signatures(p.root) === 0 || boundsRefuse(p.root, minLength, maxLength, unit))) return 'none';
  }
  if (parsed.some((p) => p === null || !p.read)) return 'unsure';
  const roots = parsed.map((p) => /** @type {{ root: Construct }} */ (p).root);
  const fits = (/** @type {string} */ s) => fitsIn(s, minLength, maxLength, unit);
  /** @type {Partial[][]} */
  const found = [];
  for (const root of roots) {
    const lengths = matchLengths(root);
    // long enough for the shortest match and the shortest string allowed, and a little room past both
    // (a string of more code points than `maxLength` may still hold that few clusters)
    const room = Math.max(minLength, Number.isFinite(lengths.min) ? lengths.min : 0) + 16;
    const cap = Math.min(unit === 'grapheme' ? Infinity : maxLength, room, 512);
    try {
      found.push(built(root, { cap, named: [...new Set(namedIn(root))], built: new Map(), left: SEARCH_BUDGET }));
    }
    catch (error) {
      if (error === SPENT) return 'unsure';
      throw error;
    }
  }
  for (const partials of found) {
    for (const p of partials.filter((q) => q.n >= minLength).slice(0, 200)) {
      if (passes(p.s) && (fits(p.s) || clustered(p.s, fits, passes))) return 'some';
    }
    // a match inside a longer string: the longest ones padded to the shortest length allowed
    for (const p of partials.filter((q) => q.n < minLength).sort((x, y) => y.n - x.n).slice(0, 12)) {
      for (const filler of ['a', ' ', '0']) {
        const pad = filler.repeat(minLength - p.n);
        for (const padded of [p.s + pad, pad + p.s]) if (fits(padded) && passes(padded)) return 'some';
      }
    }
  }
  // several patterns: a match of each, side by side
  if (found.length > 1) {
    const heads = found.map((partials) => partials.slice(0, 8).map((p) => p.s));
    for (const x of heads[0]) for (const y of heads.slice(1).flat()) for (const s of [x + y, y + x]) if (fits(s) && passes(s)) return 'some';
  }
  if (unit !== null) return exactlyHeld(roots, passes, fits, minLength, maxLength, unit);
  // however a length is counted: none only where none is under each unit, some only by a string every unit admits
  const each = UNITS.map((u) => exactlyHeld(roots, passes, (s) => fitsIn(s, minLength, maxLength, u), minLength, maxLength, u));
  return each.every((answer) => answer === 'none') ? 'none' : exactlyHeld(roots, passes, fits, minLength, maxLength, null) === 'some' ? 'some' : 'unsure';
}

/** The units a validator may count a length in. @type {LengthUnit[]} */
const UNITS = ['grapheme', 'codepoint', 'utf16'];

/**
 * A witness counted in grapheme clusters: a string the patterns take
 * whose characters after the first are combining marks (U+0301), one
 * cluster where the string was too long counted otherwise — kept only
 * where the testers and the bounds take it.
 * @param {string} s @param {(s: string) => boolean} fits @param {(s: string) => boolean} passes
 */
function clustered(s, fits, passes) {
  const [first, ...rest] = [...s];
  if (first === undefined || rest.length === 0) return false;
  const marked = first + '\u0301'.repeat(rest.length);
  return fits(marked) && passes(marked);
}

//#endregion

//#region the language read exactly

// Where neither a witness nor a reading of the bounds settles it, the
// patterns' language may still be read exactly, by searching every
// string up to a length past which no string the bounds admit is
// missing.
// - The code points the patterns' sets name (a word boundary's `\w`
//   among them) fall into cells no set tells apart, and a string mapped
//   cell by cell onto one character of each cell matches where it did: a
//   set admits a whole cell or none of it, and a back-reference compares
//   copies of one mapped text. So one character per cell spells every
//   string that needs searching. Two constructs break the mapping: a
//   modifier group (its `i` folds characters across cells) and a
//   back-reference beside a lookaround (a lookaround keeps the first
//   match its body finds, and copies equal only once mapped can change
//   which).
// - A pattern whose every consumed character is one of a few named code
//   points needs no mapping: its whole-string matches are spelled from
//   those code points alone, so they are searched as they are, and their
//   lengths are exact in every unit, grapheme clusters included.
// The length searched to: `maxLength` where a length counts code points
// or UTF-16 units (a string the bounds admit holds no more code points);
// the longest match of a pattern spanning the whole string; or, where
// every construct consumes a bounded number of characters (lookaround
// bodies included, which read at most that far from where they stand),
// the window around a match that holds everything its matching reads
// plus one character each side (a longer string matches only where that
// window, cut out, does). The last two settle a string only where the
// bounds admit every string that short (`minLength` at most 1, a
// `maxLength` at least that long however a length is counted), since a
// mapped character may count apart in clusters.

/** Code point intervals (`[low, high]`, inclusive), sorted and apart. @typedef {[number, number][]} Intervals */

/** The last code point. */
const LAST = 0x10FFFF;
/** `\d`, `\w` and `\s` in Unicode mode without `i`. @type {Record<string, Intervals>} */
const CLASS_ESCAPES = {
  d: [[0x30, 0x39]],
  w: [[0x30, 0x39], [0x41, 0x5A], [0x5F, 0x5F], [0x61, 0x7A]],
  s: [[0x09, 0x0D], [0x20, 0x20], [0xA0, 0xA0], [0x1680, 0x1680], [0x2000, 0x200A], [0x2028, 0x2029], [0x202F, 0x202F],
    [0x205F, 0x205F], [0x3000, 0x3000], [0xFEFF, 0xFEFF]],
};
/** What `.` refuses without the `s` flag. @type {Intervals} */
const LINE_ENDS = [[0x0A, 0x0A], [0x0D, 0x0D], [0x2028, 0x2029]];
/** The most strings an exact reading searches. */
const EXACT_BUDGET = 20000;
/** How long the strings searched for a witness alone run, where no length settles the language. */
const WITNESS_LENGTH = 6;

/** @param {[number, number][]} list @returns {Intervals} */
function normalized(list) {
  const sorted = [...list].sort((x, y) => x[0] - y[0]);
  /** @type {Intervals} */
  const out = [];
  for (const [low, high] of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && low <= last[1] + 1) last[1] = Math.max(last[1], high);
    else out.push([low, high]);
  }
  return out;
}

/** @param {[number, number][]} list @returns {Intervals} */
function complement(list) {
  /** @type {Intervals} */
  const out = [];
  let next = 0;
  for (const [low, high] of normalized(list)) {
    if (low > next) out.push([next, low - 1]);
    next = high + 1;
  }
  if (next <= LAST) out.push([next, LAST]);
  return out;
}

/** {@link propertyIntervals}' answers, by spelling. @type {Map<string, Intervals | null>} */
const properties = new Map();

/**
 * The code points a `\p{…}` or `\P{…}` escape admits, read by asking the
 * engine of each one.
 * @param {string} spelling
 * @returns {Intervals | null}
 */
function propertyIntervals(spelling) {
  let found = properties.get(spelling);
  if (found !== undefined) return found;
  found = null;
  try {
    const one = new RegExp(`^${spelling}$`, 'u');
    /** @type {Intervals} */
    const out = [];
    let open = -1;
    for (let c = 0; c <= LAST + 1; c++) {
      const holds = c <= LAST && one.test(String.fromCodePoint(c));
      if (holds && open < 0) open = c;
      else if (!holds && open >= 0) {
        out.push([open, c - 1]);
        open = -1;
      }
    }
    found = out;
  }
  catch {
    // a spelling the engine refuses alone is not read
  }
  properties.set(spelling, found);
  return found;
}

/**
 * One escape at `i` of a set's spelling, in a class or out of one: the
 * code point it names, or the code points a class escape admits; `null`
 * for one not read here.
 * @param {string} src @param {number} i @param {boolean} inClass
 * @returns {{ end: number, cp: number } | { end: number, set: Intervals } | null}
 */
function escapeAt(src, i, inClass) {
  const letter = src[i + 1] ?? '';
  const hex = (/** @type {number} */ from, /** @type {number} */ to) => {
    const digits = src.slice(from, to);
    return /^[0-9a-fA-F]+$/.test(digits) ? Number.parseInt(digits, 16) : -1;
  };
  if (/^[dDwWsS]$/.test(letter)) {
    const set = CLASS_ESCAPES[letter.toLowerCase()];
    return { end: i + 2, set: letter === letter.toLowerCase() ? set : complement(set) };
  }
  if (letter === 'p' || letter === 'P') {
    const close = src.indexOf('}', i);
    const set = close < 0 ? null : propertyIntervals(src.slice(i, close + 1));
    return set === null ? null : { end: close + 1, set };
  }
  if (letter === 'u' && src[i + 2] === '{') {
    const close = src.indexOf('}', i);
    const cp = close < 0 ? -1 : hex(i + 3, close);
    return cp < 0 || cp > LAST ? null : { end: close + 1, cp };
  }
  if (letter === 'u') {
    const lead = hex(i + 2, i + 6);
    if (lead < 0) return null;
    const trail = src[i + 6] === '\\' && src[i + 7] === 'u' ? hex(i + 8, i + 12) : -1;
    // an escaped surrogate pair is one code point in Unicode mode
    if (lead >= 0xD800 && lead <= 0xDBFF && trail >= 0xDC00 && trail <= 0xDFFF) {
      return { end: i + 12, cp: 0x10000 + ((lead - 0xD800) << 10) + (trail - 0xDC00) };
    }
    return { end: i + 6, cp: lead };
  }
  if (letter === 'x') {
    const cp = hex(i + 2, i + 4);
    return cp < 0 ? null : { end: i + 4, cp };
  }
  if (letter === 'c') return /^[A-Za-z]$/.test(src[i + 2] ?? '') ? { end: i + 3, cp: src.charCodeAt(i + 2) % 32 } : null;
  const named = /** @type {Record<string, number>} */ ({ t: 9, n: 10, v: 11, f: 12, r: 13 })[letter];
  if (named !== undefined) return { end: i + 2, cp: named };
  if (letter === '0' && !/[0-9]/.test(src[i + 2] ?? '')) return { end: i + 2, cp: 0 };
  if (inClass && (letter === 'b' || letter === '-')) return { end: i + 2, cp: letter === 'b' ? 8 : 0x2D };
  if (/^[\^$\\.*+?()[\]{}|/]$/.test(letter)) return { end: i + 2, cp: letter.charCodeAt(0) };
  return null;
}

/**
 * The code points a `set` construct admits, from its spelling; `null`
 * for a spelling not read here.
 * @param {string} src
 * @returns {Intervals | null}
 */
function setIntervals(src) {
  if (src === '.') return complement(LINE_ENDS);
  if (src[0] === '\\') {
    const e = escapeAt(src, 0, false);
    return e === null || e.end !== src.length ? null : 'set' in e ? e.set : [[e.cp, e.cp]];
  }
  if (src[0] !== '[') {
    const cp = /** @type {number} */ (src.codePointAt(0));
    return String.fromCodePoint(cp) === src ? [[cp, cp]] : null;
  }
  let i = src[1] === '^' ? 2 : 1;
  const end = src.length - 1;
  /** @type {[number, number][]} */
  const out = [];
  const atom = () => {
    if (src[i] === '\\') {
      const e = escapeAt(src, i, true);
      if (e !== null) i = e.end;
      return e;
    }
    const cp = /** @type {number} */ (src.codePointAt(i));
    i += cp > 0xFFFF ? 2 : 1;
    return { end: i, cp };
  };
  while (i < end) {
    const first = atom();
    if (first === null) return null;
    if (src[i] === '-' && i + 1 < end) {
      i++;
      const second = atom();
      if (second === null || !('cp' in first) || !('cp' in second) || first.cp > second.cp) return null;
      out.push([first.cp, second.cp]);
    }
    else if ('set' in first) out.push(...first.set);
    else out.push([first.cp, first.cp]);
  }
  if (i !== end) return null;
  return src[1] === '^' ? complement(out) : normalized(out);
}

/** @param {Intervals} set @param {number} cp */
function holds(set, cp) {
  let low = 0;
  let high = set.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (cp < set[mid][0]) high = mid - 1;
    else if (cp > set[mid][1]) low = mid + 1;
    else return true;
  }
  return false;
}

/**
 * What a construct is made of, for the exact reading: the spellings of
 * its sets — those a match consumes (`consumed`) and those inside a
 * lookaround —, and whether it holds a lookaround, a back-reference, a
 * word boundary or a modifier group.
 * @param {Construct} x
 */
function partsOf(x) {
  const parts = { sets: /** @type {string[]} */ ([]), consumed: /** @type {string[]} */ ([]), look: false, ref: false, zero: false, modifier: false };
  /** @param {Construct} y @param {boolean} looking */
  const visit = (y, looking) => {
    switch (y.k) {
      case 'set':
        parts.sets.push(y.src);
        if (!looking) parts.consumed.push(y.src);
        break;
      case 'look': parts.look = true; visit(y.body, true); break;
      case 'ref': parts.ref = true; break;
      case 'zero': parts.zero = true; break;
      case 'modifier': parts.modifier = true; visit(y.body, looking); break;
      case 'group': case 'repeat': visit(y.body, looking); break;
      case 'seq': for (const item of y.items) visit(item, looking); break;
      case 'alt': for (const option of y.options) visit(option, looking); break;
      default: break;
    }
  };
  visit(x, false);
  return parts;
}

/**
 * The capturing groups of a construct, by index (`#1`) and name (`<w>`).
 * @param {Construct} root
 * @returns {Map<string, Construct>}
 */
function groupsOf(root) {
  /** @type {Map<string, Construct>} */
  const groups = new Map();
  /** @param {Construct} y */
  const visit = (y) => {
    if (y.k === 'group') {
      if (y.index !== null) groups.set(`#${y.index}`, y);
      if (y.name !== null) groups.set(`<${y.name}>`, y);
    }
    if (y.k === 'look' || y.k === 'modifier' || y.k === 'group' || y.k === 'repeat') visit(y.body);
    else if (y.k === 'seq') y.items.forEach(visit);
    else if (y.k === 'alt') y.options.forEach(visit);
  };
  visit(root);
  return groups;
}

/**
 * The most code points a match of a construct consumes — with `looks`,
 * counting what its lookaround bodies read as consumed, so a match reads
 * no further than that from where it starts —, a back-reference as long
 * as the group it copies; `Infinity` where unbounded or a group copies
 * itself.
 * @param {Construct} x @param {Map<string, Construct>} groups @param {boolean} looks
 * @param {Set<Construct>} [copying] - the groups a back-reference is being read through
 * @returns {number}
 */
function longest(x, groups, looks, copying = new Set()) {
  switch (x.k) {
    case 'set': return x.none ? 0 : 1;
    case 'look': return looks ? longest(x.body, groups, looks, copying) : 0;
    case 'ref': {
      const group = groups.get(x.name === null ? `#${x.index}` : `<${x.name}>`);
      if (group === undefined) return 0;
      if (copying.has(group)) return Infinity;
      copying.add(group);
      const n = longest(group, groups, looks, copying);
      copying.delete(group);
      return n;
    }
    case 'modifier': case 'group': return longest(x.body, groups, looks, copying);
    case 'seq': return x.items.reduce((sum, item) => sum + longest(item, groups, looks, copying), 0);
    case 'alt': return Math.max(0, ...x.options.map((option) => longest(option, groups, looks, copying)));
    case 'repeat': {
      const body = longest(x.body, groups, looks, copying);
      return body === 0 || x.max === 0 ? 0 : x.max * body;
    }
    default: return 0;
  }
}

/**
 * One character of each cell the sets cut the code points into (a cell:
 * the code points every set admits alike, and, where `wide`, alike in
 * UTF-16 width), a character outside the surrogates where its cell holds
 * one; `null` where a set is not read or a character disagrees with the
 * engine on a set.
 * @param {string[]} spellings @param {boolean} wide
 * @returns {string[] | null}
 */
function cellCharacters(spellings, wide) {
  const sets = spellings.map(setIntervals);
  if (sets.some((set) => set === null)) return null;
  const read = /** @type {Intervals[]} */ (sets);
  const cuts = new Set([0, 0xD800, 0xE000, LAST + 1]);
  if (wide) cuts.add(0x10000);
  for (const set of read) for (const [low, high] of set) cuts.add(low).add(high + 1);
  const points = [...cuts].sort((x, y) => x - y);
  /** @type {Map<string, number>} */
  const chosen = new Map();
  for (let k = 0; k < points.length - 1; k++) {
    const cp = points[k];
    const cell = read.map((set) => (holds(set, cp) ? '1' : '0')).join('') + (wide && cp > 0xFFFF ? 'w' : '');
    const held = chosen.get(cell);
    const surrogate = (/** @type {number} */ c) => c >= 0xD800 && c < 0xE000;
    if (held === undefined || (surrogate(held) && !surrogate(cp))) chosen.set(cell, cp);
  }
  const characters = [...chosen.values()].map((cp) => String.fromCodePoint(cp));
  // the engine has the last word on each set
  const engines = spellings.map((src) => new RegExp(`^(?:${src})$`, 'u'));
  for (const c of characters) {
    const cp = /** @type {number} */ (c.codePointAt(0));
    if (engines.some((engine, k) => engine.test(c) !== holds(read[k], cp))) return null;
  }
  return characters;
}

/**
 * The patterns' language read exactly (see the region's comment):
 * `'some'` where a string searched passes every pattern and the bounds,
 * `'none'` where none does and the search reached a length past which
 * none is missing, `'unsure'` otherwise — a construct that breaks the
 * mapping, a set not read, or more strings than {@link EXACT_BUDGET}.
 * @param {Construct[]} roots
 * @param {(s: string) => boolean} passes - every pattern's tester
 * @param {(s: string) => boolean} fits - the bounds, counted in the unit
 * @param {number} minLength @param {number} maxLength @param {LengthUnit} unit
 * @returns {'none' | 'some' | 'unsure'}
 */
function exactlyHeld(roots, passes, fits, minLength, maxLength, unit) {
  const parts = roots.map(partsOf);
  const groups = roots.map(groupsOf);
  // a whole-string pattern consuming a few named code points: its matches spelled from them alone
  for (let k = 0; k < roots.length; k++) {
    const most = longest(roots[k], groups[k], false);
    if (!wholeString(roots[k]) || !Number.isFinite(most) || parts[k].modifier) continue;
    const named = parts[k].consumed.map(setIntervals);
    if (named.some((set) => set === null)) continue;
    const alphabet = [...new Set(/** @type {Intervals[]} */ (named).flatMap((set) => set.flatMap(([low, high]) =>
      (high - low < 64 ? Array.from({ length: high - low + 1 }, (_, j) => low + j) : [-1]))))];
    if (alphabet.includes(-1) || alphabet.length > 64) continue;
    const answer = searched(alphabet.map((cp) => String.fromCodePoint(cp)), most, passes, fits);
    if (answer.found) return 'some';
    if (answer.complete) return 'none';
  }
  if (parts.some((p) => p.modifier || (p.ref && p.look))) return 'unsure';
  const spellings = [...new Set(parts.flatMap((p) => p.sets))];
  if (parts.some((p) => p.zero)) spellings.push('\\w');
  const characters = cellCharacters(spellings, unit === 'utf16');
  if (characters === null) return 'unsure';
  const counted = unit === 'utf16' || unit === 'codepoint';
  // every string this short the bounds admit, however a mapped character counts
  const loose = (/** @type {number} */ n) => minLength <= 1 && maxLength >= (unit === 'codepoint' || unit === 'grapheme' ? n : 2 * n);
  /** @type {number[]} */
  const settled = [];
  if (counted && Number.isFinite(maxLength)) settled.push(maxLength);
  roots.forEach((root, k) => {
    const most = longest(root, groups[k], false);
    if (wholeString(root) && Number.isFinite(most) && (counted || loose(most))) settled.push(most);
  });
  const window = roots.reduce((sum, root, k) => sum + 2 * longest(root, groups[k], true) + 2, 0);
  if (Number.isFinite(window) && loose(window)) settled.push(window);
  const exact = settled.length > 0;
  const answer = searched(characters, exact ? Math.min(...settled) : WITNESS_LENGTH, passes, fits);
  if (answer.found) return 'some';
  if (exact) return answer.complete ? 'none' : 'unsure';
  // a language that holds no string at all holds none the bounds admit
  const free = Math.min(window, ...roots.map((root, k) => (wholeString(root) ? longest(root, groups[k], false) : Infinity)));
  if (!Number.isFinite(free)) return 'unsure';
  const unbounded = searched(characters, free, passes, () => true);
  return unbounded.complete && !unbounded.found ? 'none' : 'unsure';
}

/**
 * Search every string of up to `most` characters of `alphabet` — or, past
 * {@link EXACT_BUDGET} strings, of the most characters within it — for
 * one the patterns and the bounds take: `found` where one is, `complete`
 * where every string up to `most` was searched.
 * @param {string[]} alphabet @param {number} most
 * @param {(s: string) => boolean} passes @param {(s: string) => boolean} fits
 * @returns {{ found: boolean, complete: boolean }}
 */
function searched(alphabet, most, passes, fits) {
  let reach = -1;
  for (let n = 0, count = 1, total = 1; n <= most && total <= EXACT_BUDGET; n++, count *= alphabet.length, total += count) reach = n;
  /** @type {string[]} */
  let current = [''];
  for (let n = 0; n <= reach; n++) {
    for (const s of current) if (fits(s) && passes(s)) return { found: true, complete: true };
    if (n < reach) current = current.flatMap((s) => alphabet.map((c) => s + c));
  }
  return { found: false, complete: reach === most };
}

//#endregion
