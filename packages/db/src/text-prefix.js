//@ts-check
/**
 * @file The bounded key an index keeps of a string no schema bounds, on an
 * engine whose index entry has a size limit (`dialect.textPrefix`): the
 * string's first characters, in the order the whole string has, with a
 * digest of a longer one after the keys of a unique index. Every place that
 * plans such a key, reads one back or spells a statement that seeks it takes
 * the length from here.
 */

/**
 * The characters (code points) of a string an index keys. A string shorter
 * than this is its own prefix, so a comparison of two prefixes answers for
 * two strings where either of them is shorter.
 */
export const PREFIX_CHARACTERS = 128;

/** The formats whose strings are short. */
const SHORT_FORMATS = new Set(['date', 'time', 'date-time', 'uuid']);

/**
 * Whether a schema bounds a string member to what an index keys whole: a
 * closed set of values (`enum`, `const`), a `maxLength` of at most
 * {@link PREFIX_CHARACTERS}, or a format whose strings are short. An index
 * over one keeps the whole value, and a value that breaks the schema and is
 * longer than the engine's entry holds is refused (`JD2005`).
 * @param {any} node - the member's schema, or `undefined`
 * @returns {boolean}
 */
export function boundsText(node) {
  if (node === null || typeof node !== 'object') return false;
  return Array.isArray(node.enum) || node.const !== undefined
    || typeof node.maxLength === 'number' && node.maxLength <= PREFIX_CHARACTERS
    || typeof node.format === 'string' && SHORT_FORMATS.has(node.format);
}

/**
 * Whether a string is shorter than its key: every comparison with it is the
 * comparison of its prefix.
 * @param {string} value
 * @returns {boolean}
 */
export function shorterThanPrefix(value) {
  if (value.length < PREFIX_CHARACTERS) return true;
  if (value.length >= 2 * PREFIX_CHARACTERS) return false;
  return [...value].length < PREFIX_CHARACTERS;
}

/**
 * The key terms of a planned index over columns, in order: each column, by
 * its prefix where the index keys one (`prefixed`), `NULLS FIRST` where the
 * index is `ordered`; after them the row identity of a non-unique `ordered`
 * index, or the digest of each prefix a unique one keys.
 * @param {any} dialect
 * @param {{ columns: readonly string[], unique?: boolean, ordered?: boolean, prefixed?: readonly string[] }} index
 * @returns {({ column: string, nullsFirst: boolean } | { expression: string, nullsFirst: boolean })[]}
 */
export function indexKeys(dialect, { columns, unique, ordered, prefixed }) {
  const quoted = dialect.quoteIdentifier;
  const nullsFirst = ordered === true && dialect.identityColumn !== undefined;
  const short = new Set(dialect.textPrefix === undefined ? [] : prefixed ?? []);
  return [
    ...columns.map((column) => (short.has(column)
      ? { expression: dialect.textPrefix.prefix(quoted(column)), nullsFirst } : { column, nullsFirst })),
    ...(nullsFirst && unique !== true ? [{ column: dialect.identityColumn.name, nullsFirst: false }] : []),
    ...(unique !== true ? [] : columns.filter((column) => short.has(column))
      .map((column) => ({ expression: dialect.textPrefix.digest(quoted(column)), nullsFirst: false }))),
  ];
}
