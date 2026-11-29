//@ts-check

import {
  isStringType,
  isObjectOfClass,
} from './index.js';

/**
 * @param {string | null | undefined} data
 * @returns {boolean}
 */
export function isStringEmpty(data) {
  return typeof data === 'string' && !data;
}

/**
 * Whether a string holds nothing but white space; `null` and `undefined`
 * count as blank.
 *
 * Anything else but a string is refused with a `TypeError` naming what
 * was given, never tested as the text it converts to (an array read as
 * its joined items, so `[]` answered `true`); a `String` wrapper object
 * is read as the string it wraps.
 * @param {string | null | undefined} data
 * @returns {boolean}
 * @throws {TypeError} When `data` is neither a string, `null` nor `undefined`
 */
export function isStringWhiteSpace(data) {
  if (data == null) return true;
  if (typeof data !== 'string')
    data = unwrapString(data, 'isStringWhiteSpace');
  return /^\s*$/.test(data);
}

/**
 * Whether a string is its own upper-case form.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given; a `String` wrapper object is read as the string it wraps.
 * @param {string} str
 * @returns {boolean}
 * @throws {TypeError} When `str` is not a string
 */
export function isStringUpperCase(str) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'isStringUpperCase');
  return str === str.toUpperCase();
}

/**
 * Whether a string is its own lower-case form.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given; a `String` wrapper object is read as the string it wraps.
 * @param {string} str
 * @returns {boolean}
 * @throws {TypeError} When `str` is not a string
 */
export function isStringLowerCase(str) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'isStringLowerCase');
  return str === str.toLowerCase();
}

/**
 * @param {unknown} data
 * @returns {data is RegExp}
 */
export function isRegExpType(data) {
  return isObjectOfClass(data, RegExp);
}


/**
 * Whether `data` is a regular expression: a RegExp, or a string that
 * compiles as an ECMA-262 pattern source in Unicode mode, the reading
 * JSON Schema gives `pattern` and the `regex` format. A string written
 * `/source/flags` is a source like any other (`'/a/gg'` is valid: it
 * matches the text `/a/gg`); only a string that is no valid source falls
 * back to the literal {@link createRegExp} reads (a `v`-mode literal), as
 * the validator's `pattern` does. A string not written as a literal is
 * compiled once: it has no second reading to try.
 * @param {string | RegExp | null | undefined } data
 * @returns {boolean}
 */
export function isStringRegExp(data) {
  if (isRegExpType(data))
    return true;
  if (!isStringType(data))
    return false;
  try {
    new RegExp(data, 'u');
    return true;
  }
  catch {
    try {
      return literalRegExp(data) !== undefined;
    }
    catch {
      return false;
    }
  }
}

/** The letters a `/source/flags` literal may end in. */
const REGEXP_FLAGS = /^[dgimsuvy]*$/;

/**
 * The RegExp a string written as a `/source/flags` literal compiles to, in
 * Unicode mode unless its flags choose one (`u` or `v`): a string that
 * opens with a slash and ends in a closing slash plus flag letters.
 * Any other string, a leading slash included, is no literal.
 * @param {string} pattern
 * @returns {RegExp | undefined} The literal's RegExp, or `undefined` when
 *   the string is not written as a literal
 * @throws {SyntaxError} When the literal's source or flags do not compile
 */
function literalRegExp(pattern) {
  if (pattern[0] !== '/')
    return undefined;
  const e = pattern.lastIndexOf('/');
  // `/source/flags` only when a closing slash is followed by flag
  // letters alone: `/users/[0-9]+` is a pattern that starts with a slash
  const g = pattern.substring(e + 1);
  if (e === 0 || !REGEXP_FLAGS.test(g))
    return undefined;
  const r = pattern.substring(1, e);
  // Unicode mode unless the literal already chose one (`u` or `v`)
  return g.includes('u') || g.includes('v') ? new RegExp(r, g) : new RegExp(r, g + 'u');
}

/**
 * Compile a pattern string into a Unicode-mode RegExp. A string that opens
 * with a slash and ends in a closing slash plus flag letters
 * (`/source/flags`) is read as a literal; any other string, a leading
 * slash included, is the pattern itself. A RegExp passes through; `null`
 * and `undefined` answer `undefined`.
 * @param {string | RegExp | null | undefined } pattern
 * @returns {RegExp | undefined}
 * @throws {SyntaxError} When the string does not compile: a literal as its
 *   source and flags, any other string as a pattern
 * @throws {Error} When the pattern is neither a string nor a RegExp
 */
export function createRegExp(pattern) {
  if (pattern == null)
    return undefined;

  if (isRegExpType(pattern))
    return pattern;

  if (isStringType(pattern))
    return literalRegExp(pattern) ?? new RegExp(pattern, 'u');
  throw new Error(`Unknown Regular Expression Pattern Type: ${pattern}`);
}

/**
 * Compile a pattern into a repeatable predicate. Global and sticky patterns
 * start at index zero on every call and never change a caller's RegExp state.
 * @param {string | RegExp | null | undefined} pattern - The regular expression
 * @returns {((value: string) => boolean) | undefined} The tester, or undefined when no pattern was supplied
 */
export function createRegExpTester(pattern) {
  const parsed = createRegExp(pattern);
  if (parsed === undefined) return undefined;
  if (!parsed.global && !parsed.sticky)
    return (value) => parsed.test(value);
  const owned = new RegExp(parsed.source, parsed.flags);
  return (value) => {
    owned.lastIndex = 0;
    return owned.test(value);
  };
}

/**
 * @type {Intl.Segmenter | null}
 */
let segmenterCache = null;
export function getSegmenter() {
  if (segmenterCache === null) {
    segmenterCache = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  }
  return segmenterCache;
}

/**
 * Whether every UTF-16 code unit of a string is ASCII (U+0000-U+007F).
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never answered `true`: a non-string has no `length`, so it
 * would read as the empty string. A `String` wrapper object is read as
 * the string it wraps.
 * @param {string} str
 * @returns {boolean}
 * @throws {TypeError} When `str` is not a string
 */
export function isAsciiString(str) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'isAsciiString');
  const len = str.length;
  for (let i = 0; i < len; i++) {
    if (str.charCodeAt(i) > 127) return false;
  }
  return true;
}

// Characters that can merge with neighbours into a multi-codepoint grapheme
// cluster: CR (CRLF), combining marks, ZWJ/ZWNJ, variation selectors,
// emoji modifiers, regional indicators (flags), conjoining Hangul jamo,
// prepended concatenation marks and tag characters. When none of these are
// present, grapheme count equals code point count and the (expensive)
// Intl.Segmenter can be skipped.
// (U+0600-0605, 06DD, 070F, 0890, 0891, 08E2, 110BD, 110CD are the
// Prepended_Concatenation_Mark set, which V8 does not expose as \p{...})
// eslint-disable-next-line no-misleading-character-class -- intentional grapheme-cluster detector: this char class deliberately mixes combining marks, join-controls, emoji modifiers, regional indicators and prepended concatenation marks to fast-path the Intl.Segmenter skip.
const COMPLEX_GRAPHEME_REGEX = /[\r\p{M}\p{Join_Control}\p{Emoji_Modifier}\p{Regional_Indicator}\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\uFE00-\uFE0F\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF\u{110BD}\u{110CD}\u{E0000}-\u{E007F}]/u;

/**
 * The length of a string in UTF-16 code units, or in grapheme clusters
 * when `useGrapheme` is set.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never answered `undefined` or `NaN`; a `String` wrapper object
 * is measured as the string it wraps.
 * @param {string} str
 * @param {boolean} [useGrapheme=false]
 * @returns {number}
 * @throws {TypeError} When `str` is not a string
 */
export function getStringLength(str, useGrapheme = false) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'getStringLength');
  if (!useGrapheme) {
    return str.length;
  }
  // Fast-path: check ASCII inline to avoid function call overhead. A CR LF
  // pair is ASCII but one cluster, so the pairs are counted here and taken off
  // the length; no segmenter is needed for it.
  const len = str.length;
  let pairs = 0;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 13 && i + 1 < len && str.charCodeAt(i + 1) === 10) {
      pairs++;
      i++;
    }
    else if (code > 127) {
      // Non-ASCII found - use grapheme counting.
      // Segment the whole string: a cluster may span the ASCII boundary
      // (e.g. 'e' followed by a combining accent).
      if (COMPLEX_GRAPHEME_REGEX.test(str)) {
        let count = 0;
        for (const _ of getSegmenter().segment(str)) count++;
        return count;
      }
      // No cluster-forming characters: count code points (surrogate aware)
      return countCodePoints(str);
    }
  }
  return len - pairs;
}

/**
 * Count occurrences of a UTF-16 code unit in a slice of a string.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never scanned: a non-string has no `length`, so it would count
 * as an empty string. A `String` wrapper object is scanned as the string
 * it wraps.
 * @param {string} str - The string to scan
 * @param {number} code - The char code to count
 * @param {number} [start] - Inclusive start offset (defaults to 0)
 * @param {number} [end] - Exclusive end offset (defaults to full length)
 * @returns {number} Number of occurrences in [start, end)
 * @throws {TypeError} When `str` is not a string
 */
export function countCharCode(str, code, start = 0, end = undefined) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'countCharCode');
  if (end === undefined)
    end = str.length;
  let n = 0;
  for (let i = start; i < end; ++i)
    if (str.charCodeAt(i) === code)
      n++;
  return n;
}

/**
 * The UTF-8 byte length of a slice of a string — the one measure every
 * byte bound in the suite counts (a body limit, a page, a change
 * record, a parser's record or token limit) — computed without encoding
 * a copy: one byte below U+0080, two below U+0800, four for a surrogate
 * pair (one code point), three otherwise; a lone surrogate counts three,
 * as its replacement would.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never measured: a number, a boolean or an object would
 * otherwise count as 0 bytes, so a non-string reaching a byte bound
 * would pass it as empty. A `String` wrapper object is measured as the
 * string it wraps.
 * @param {string} str
 * @param {number} [start] - Inclusive start offset (defaults to 0)
 * @param {number} [end] - Exclusive end offset (defaults to full length)
 * @returns {number} The UTF-8 bytes of `str[start, end)`
 * @throws {TypeError} When `str` is not a string
 */
export function utf8ByteLength(str, start = 0, end = undefined) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'utf8ByteLength');
  if (end === undefined)
    end = str.length;
  let bytes = 0;
  for (let i = start; i < end; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < end) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        bytes += 4;
        i++;
      }
      else bytes += 3;
    }
    else bytes += 3;
  }
  return bytes;
}

/**
 * What a refusal names a value it was given as: `null`, `undefined`,
 * `an array`, `an object`, or `a <typeof>`.
 * @param {unknown} value
 * @returns {string}
 */
function kindOfGiven(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  if (type === 'undefined') return 'undefined';
  return type === 'object' ? 'an object' : `a ${type}`;
}

/**
 * The string a `String` wrapper object holds, or a `TypeError` naming
 * what was given in place of a string. The brand check reads the
 * wrapper's own slot, so it holds across realms and cannot be spoofed by
 * a `Symbol.toStringTag`.
 * @param {unknown} value - Anything that is not a primitive string
 * @param {string} name - The function refusing, for the message
 * @returns {string}
 */
function unwrapString(value, name) {
  try {
    return String.prototype.valueOf.call(value);
  }
  catch {
    throw new TypeError(`${name}: expected a string, got ${kindOfGiven(value)}`);
  }
}

/**
 * Count the Unicode code points of a string (surrogate-pair aware;
 * a lone surrogate counts as one code point).
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never counted as 0; a `String` wrapper object is counted as the
 * string it wraps.
 * @param {string} str
 * @returns {number}
 * @throws {TypeError} When `str` is not a string
 */
export function countCodePoints(str) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'countCodePoints');
  const slen = str.length;
  let count = 0;
  for (let i = 0; i < slen; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < slen) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF)
        i++;
    }
    count++;
  }
  return count;
}

/**
 * Decode a string into its Unicode code points (surrogate-pair aware).
 *
 * `Array.from(str).map(c => c.codePointAt(0))` computes the same thing
 * but allocates a string per character on the way; this reads the code
 * units directly. An unpaired surrogate is kept as its own code point
 * rather than replaced, so the result round-trips through
 * {@link fromCodePoints} and a caller validating text can see the lone
 * surrogate and reject it.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never decoded as `[]`; a `String` wrapper object is decoded as
 * the string it wraps.
 *
 * @param {string} str - The string to decode
 * @returns {number[]} The code points, in order
 * @throws {TypeError} When `str` is not a string
 */
export function toCodePoints(str) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'toCodePoints');
  const slen = str.length;
  const out = [];
  for (let i = 0; i < slen; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < slen) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF) {
        out.push((c - 0xD800) * 0x400 + (d - 0xDC00) + 0x10000);
        i++;
        continue;
      }
    }
    out.push(c);
  }
  return out;
}

/**
 * Refuse, with a `TypeError` naming what was given, a value that is no
 * array-like list of code points: a primitive, a function, an object
 * without a numeric `length`, or a `String` wrapper object.
 * @param {unknown} value - Anything that is not an array
 * @returns {void}
 */
function refuseNonCodePointList(value) {
  if (value !== null && typeof value === 'object'
    && typeof (/** @type {{ length?: unknown }} */ (value)).length === 'number') {
    let wrapsString = true;
    try {
      String.prototype.valueOf.call(value);
    }
    catch {
      wrapsString = false;
    }
    if (!wrapsString) return;
  }
  throw new TypeError(`fromCodePoints: expected an array of code points, got ${kindOfGiven(value)}`);
}

/**
 * Fewer code points than this and appending one at a time beats
 * spreading the array into `String.fromCodePoint`, whose argument-list
 * setup then costs more than the concatenations it saves. Measured
 * crossover; the two are within a few percent either side of it.
 */
const CODE_POINT_SPREAD_MIN = 8;

/** Code points per spread, so a large array cannot overflow the stack. */
const CODE_POINT_SPREAD_CHUNK = 4096;

/**
 * Build a string from Unicode code points - the inverse of
 * {@link toCodePoints}.
 *
 * An array or a typed array of code points is read. A primitive, a
 * function, a `String` wrapper object or an object without a numeric
 * `length` is refused with a `TypeError` naming what was given, never
 * encoded as `''`: a number or a boolean has no `length`, and a string's
 * characters are no code points (`'65'` would encode as U+0006 U+0005).
 *
 * @param {ArrayLike<number> & Iterable<number>} codePoints - The code points to encode: an array or a typed array
 * @returns {string} The resulting string
 * @throws {TypeError} When `codePoints` is no list of code points
 */
export function fromCodePoints(codePoints) {
  if (!Array.isArray(codePoints))
    refuseNonCodePointList(codePoints);
  const len = codePoints.length;
  if (len < CODE_POINT_SPREAD_MIN) {
    let out = '';
    for (let i = 0; i < len; i++)
      out += String.fromCodePoint(codePoints[i]);
    return out;
  }
  if (len <= CODE_POINT_SPREAD_CHUNK)
    return String.fromCodePoint(...codePoints);

  let out = '';
  for (let i = 0; i < len; i += CODE_POINT_SPREAD_CHUNK)
    out += String.fromCodePoint(...codePoints.slice(i, i + CODE_POINT_SPREAD_CHUNK));
  return out;
}

/**
 * Compare two strings by Unicode scalar values (code points), per
 * RFC 9535 section 2.3.5.2.2. This differs from JavaScript's native
 * `<`, which compares UTF-16 code units and orders surrogate pairs
 * (U+10000 and up) below unpaired BMP characters in U+E000-U+FFFF.
 * When one string is a prefix of the other, the shorter sorts first.
 *
 * Anything but a string, on either side, is refused with a `TypeError`
 * naming what was given, never compared as the empty string (a value
 * without a `length` read as no code units); a `String` wrapper object is
 * compared as the string it wraps.
 * @param {string} a
 * @param {string} b
 * @returns {number} -1 when a < b, 0 when equal, 1 when a > b
 * @throws {TypeError} When `a` or `b` is not a string
 */
export function compareCodePoints(a, b) {
  if (typeof a !== 'string')
    a = unwrapString(a, 'compareCodePoints');
  if (typeof b !== 'string')
    b = unwrapString(b, 'compareCodePoints');
  const alen = a.length;
  const blen = b.length;
  const m = alen < blen ? alen : blen;
  let i = 0;
  while (i < m && a.charCodeAt(i) === b.charCodeAt(i))
    i++;
  if (i === m)
    return alen === blen ? 0 : (alen < blen ? -1 : 1);
  // differing code units at i can never decode to equal code points
  return a.codePointAt(i) < b.codePointAt(i) ? -1 : 1;
}

/**
 * The exclusive upper bound of the strings beginning with `prefix`: the
 * smallest string that sorts above every one of them. For a
 * well-formed `value`, `value` begins with `prefix` **iff**
 * `prefix <= value < codePointPrefixSuccessor(prefix)` under
 * {@link compareCodePoints} — which is what lets a caller spell a
 * prefix test as a half-open range, the form an ordered index can seek
 * rather than test row by row.
 *
 * Null when there is no such string, and the caller then has no range
 * to offer: the empty prefix (every string begins with it) and a
 * prefix of nothing but U+10FFFF (nothing sorts above it).
 *
 * The bound never lands in the surrogate range, because it has to be a
 * string the caller can hand on — to a comparator, a database
 * parameter, a serializer. No well-formed string sorts inside that
 * range, so stepping over it leaves the equivalence above intact.
 *
 * @param {string} prefix - The prefix to bound
 * @returns {string | null} The exclusive upper bound, or null when none exists
 * @throws {TypeError} When `prefix` is not a string, as {@link toCodePoints} refuses it
 */
export function codePointPrefixSuccessor(prefix) {
  const points = toCodePoints(prefix);
  // the last code point that can still be incremented: U+10FFFF cannot,
  // so it drops off and the carry moves left
  let i = points.length - 1;
  while (i >= 0 && points[i] === 0x10FFFF)
    i--;
  if (i < 0)
    return null;
  const next = points[i] + 1;
  points.length = i + 1;
  points[i] = next >= 0xD800 && next <= 0xDFFF ? 0xE000 : next;
  return fromCodePoints(points);
}

/** FNV-1a 32-bit offset basis — the seed a fresh hash starts from. */
export const FNV1A_OFFSET_BASIS = 0x811c9dc5;

/**
 * FNV-1a 32-bit hash of a string, as an unsigned 32-bit number. Not
 * cryptographic — a stable, fast content fingerprint.
 *
 * Pass `seed` to continue an existing hash, which is what lets a caller
 * fold a chunk stream or walk a tree without concatenating the pieces
 * first: `fnv1a(b, fnv1a(a))` equals `fnv1a(a + b)`. Callers that just want
 * a fingerprint string should use {@link hashContent} instead, so the whole
 * suite agrees on one encoding.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never hashed: a non-string has no `length`, so a number or an
 * object would hash as the empty string (`hashContent({})` would equal
 * `hashContent('')`). A `String` wrapper object is hashed as the string it
 * wraps.
 *
 * @param {string} str
 * @param {number} [seed] running hash to continue, unsigned 32-bit
 * @returns {number} unsigned 32-bit hash
 * @throws {TypeError} When `str` is not a string
 */
export function fnv1a(str, seed = FNV1A_OFFSET_BASIS) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'fnv1a');
  let hash = seed;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * FNV-1a 32-bit hash of a string, returned as an unsigned base-36 string
 * (at most 7 chars). Not cryptographic — a stable, fast content
 * fingerprint for cache keys and reconciliation keys. The suite's single
 * content-hash primitive: equal content produces the same fingerprint
 * (and therefore the same vnode `key`/memo key) everywhere downstream, so
 * do NOT invent a second hash — {@link fnv1a} is the one mixing step.
 * An identity that must never collide (a recorded digest, a revision two
 * processes compare) is {@link sha256Hex}'s, not a fingerprint's.
 * A non-string is refused with a `TypeError`, as {@link fnv1a} refuses it.
 *
 * @param {string} str
 * @returns {string}
 * @throws {TypeError} When `str` is not a string
 */
export function hashContent(str) {
  if (typeof str !== 'string')
    str = unwrapString(str, 'hashContent');
  return fnv1a(str).toString(36);
}

const HEX_DIGITS = '0123456789abcdef';

/**
 * The `byteLength` getter that only a real `ArrayBuffer` answers, read on
 * first use so a bundle without {@link sha256Hex} carries no read of it.
 * @type {((this: unknown) => number) | undefined}
 */
let arrayBufferByteLength;

/**
 * True for an `ArrayBuffer` from any realm (a `SharedArrayBuffer` is not
 * one): the brand check of its own `byteLength` getter.
 * @param {unknown} value
 * @returns {value is ArrayBuffer}
 */
function isArrayBuffer(value) {
  arrayBufferByteLength ??= /** @type {PropertyDescriptor} */ (
    Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')).get;
  try {
    /** @type {(this: unknown) => number} */ (arrayBufferByteLength).call(value);
    return true;
  }
  catch {
    return false;
  }
}

/**
 * The SHA-256 round constants (FIPS 180-4 §4.2.2), built on first use
 * so a bundle without {@link sha256Hex} carries none of them.
 * @type {Uint32Array | undefined}
 */
let sha256Rounds;

/**
 * The built-in SHA-256 (FIPS 180-4) of `bytes`, for a platform without
 * `crypto.subtle` — a browser page outside a secure context. One pass
 * over a padded copy of the input; the answer is the same 32 bytes
 * `crypto.subtle.digest('SHA-256', bytes)` gives.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array} the 32-byte digest
 */
function sha256Digest(bytes) {
  const K = sha256Rounds ??= Uint32Array.of(
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2);
  const length = bytes.length;
  // the message, the 0x80 marker and its 64-bit big-endian bit length,
  // padded with zeros to whole 64-byte blocks
  const padded = new Uint8Array(Math.floor((length + 72) / 64) * 64);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(padded.length - 4, (length * 8) >>> 0);
  const H = Uint32Array.of(
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
  const W = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let t = 0; t < 16; t++)
      W[t] = view.getUint32(offset + t * 4);
    for (let t = 16; t < 64; t++) {
      const w15 = W[t - 15], w2 = W[t - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[t] = W[t - 16] + s0 + W[t - 7] + s1;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[t] + W[t]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++)
    outView.setUint32(i * 4, H[i]);
  return out;
}

/**
 * The lowercase hex SHA-256 of text or bytes — a content identity that
 * does not collide, where {@link hashContent} is a fast fingerprint that
 * can.
 *
 * - A **string** is hashed as its UTF-8 bytes, as `TextEncoder` encodes
 *   them: a lone surrogate encodes as U+FFFD (`EF BF BD`).
 * - An **`ArrayBufferView`** (a `Uint8Array`, any typed array, a
 *   `DataView`) is hashed as exactly the bytes it views — from its
 *   `byteOffset`, `byteLength` long — never its whole buffer.
 * - An **`ArrayBuffer`** is hashed whole.
 *
 * Anything else is refused with a `TypeError` naming what was given;
 * nothing is coerced, so a number is not hashed as its text. Asynchronous
 * because it rides the platform's `globalThis.crypto.subtle` (Node ≥ 20,
 * Bun, browsers, workers), and the refusal surfaces as the rejection.
 * Where `crypto.subtle` is missing — a browser page outside a secure
 * context, such as plain http at a network address — a built-in
 * FIPS 180-4 SHA-256 hashes the same bytes to the same answer; the
 * platform is read on every call.
 *
 * @param {string | ArrayBufferView | ArrayBuffer} input - The text or bytes
 * @returns {Promise<string>} 64 lowercase hex characters
 * @throws {TypeError} (as the rejection) When `input` is none of the three
 * @example
 * await sha256Hex('abc');
 * // 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
 */
export async function sha256Hex(input) {
  /** @type {Uint8Array | ArrayBuffer} */
  let bytes;
  if (typeof input === 'string')
    bytes = new TextEncoder().encode(input);
  else if (ArrayBuffer.isView(input))
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else if (isArrayBuffer(input))
    bytes = input;
  else
    throw new TypeError(`sha256Hex: expected a string, an ArrayBuffer or an ArrayBufferView, got ${kindOfGiven(input)}`);
  const subtle = globalThis.crypto?.subtle;
  const digest = subtle !== undefined && subtle !== null && typeof subtle.digest === 'function'
    ? new Uint8Array(await subtle.digest('SHA-256', bytes))
    : sha256Digest(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  let out = '';
  for (let i = 0; i < digest.length; i++) {
    const b = digest[i];
    out += HEX_DIGITS[b >> 4] + HEX_DIGITS[b & 15];
  }
  return out;
}

/**
 * Convert a camelCase identifier to kebab-case by inserting a hyphen
 * before each ASCII uppercase letter and lower-casing it
 * (`fontFamily` → `font-family`). Leaves already-hyphenated or
 * all-lowercase input unchanged.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given; a `String` wrapper object is read as the string it wraps.
 *
 * @param {string} s
 * @returns {string}
 * @throws {TypeError} When `s` is not a string
 */
export function kebabCase(s) {
  if (typeof s !== 'string')
    s = unwrapString(s, 'kebabCase');
  return s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

/**
 * Escape one reference token for a JSON Pointer (RFC 6901 §3): `~` becomes
 * `~0` and `/` becomes `~1`, in that order, so an escaped `/` is never
 * escaped again.
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given (an array index is written as text first); a `String` wrapper
 * object is read as the string it wraps.
 *
 * @param {string} token - A member name or an array index, as text
 * @returns {string} The token as it is written between two slashes
 * @throws {TypeError} When `token` is not a string
 * @example
 * escapePointerToken('a/b~c'); // 'a~1b~0c'
 */
export function escapePointerToken(token) {
  if (typeof token !== 'string')
    token = unwrapString(token, 'escapePointerToken');
  return token.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** One code point that a slug keeps: a letter, a digit, or a combining
 * mark (which belongs to the letter in front of it). Everything else
 * outside ASCII is punctuation, a symbol or an emoji, and is dropped. */
const SLUG_KEEP = /[\p{L}\p{N}\p{M}]/u;

/**
 * Convert heading text into a URL fragment the way GitHub does, so one
 * committed document anchors identically on GitHub, in an editor preview
 * and in a renderer that uses this: lower-case, drop punctuation and
 * symbols, and turn each whitespace character into a hyphen.
 *
 * `-` and `_` survive, as do non-ASCII letters and digits
 * (`Ünicode Wörks` → `ünicode-wörks`); a `§` or an em dash does not,
 * because it is a symbol rather than a letter. Text that reduces to
 * nothing (`***`) yields `''` — what an empty slug means is the caller's
 * decision, not this function's.
 *
 * This is the suite's ONLY slug implementation: a second one would drift
 * from the first and break the promise above. Whitespace is converted one
 * character at a time, not per run, because that is what GitHub does and
 * the resulting `--` is part of the fragment a reader may already have
 * bookmarked.
 *
 * @example
 * slugify('Hello, World!');   // 'hello-world'
 * slugify('§ 3.1 — Setup');   // '-31--setup'
 *
 * Anything but a string is refused with a `TypeError` naming what was
 * given, never slugged as `''`; a `String` wrapper object is slugged as
 * the string it wraps.
 *
 * @param {string} text
 * @returns {string}
 * @throws {TypeError} When `text` is not a string
 */
export function slugify(text) {
  if (typeof text !== 'string')
    text = unwrapString(text, 'slugify');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      if (code >= 0x61 && code <= 0x7a) out += text[i]; // a-z
      else if (code >= 0x41 && code <= 0x5a) out += String.fromCharCode(code + 32); // A-Z
      else if (code >= 0x30 && code <= 0x39) out += text[i]; // 0-9
      else if (code === 0x2d || code === 0x5f) out += text[i]; // - _
      else if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) out += '-';
      continue;
    }
    // Outside ASCII a slug decision needs the whole code point, so an
    // astral pair is read (and skipped over) as one character.
    const point = /** @type {number} */ (text.codePointAt(i));
    const char = String.fromCodePoint(point);
    if (point > 0xffff) i++;
    if (SLUG_KEEP.test(char)) out += char.toLowerCase();
  }
  return out;
}
