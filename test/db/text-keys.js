//@ts-check
/**
 * @file What an index on PostgreSQL keys of a string no schema bounds, as the
 * store creates it: the string's first 128 characters, and after the keys of
 * a unique index a digest of a longer one.
 */

/** @param {string} sql - the string, as SQL reads it */
export const prefixOf = (sql) => `left(${sql}, 128)`;

/** @param {string} sql */
export const digestOf = (sql) =>
  `(CASE WHEN char_length(${sql}) > 128 THEN sha256(decode(replace(${sql}, chr(92), repeat(chr(92), 2)), 'escape')) ELSE decode('', 'escape') END)`;

/** The keys of an index over `keys`, of which `texts` are such strings. @param {string[]} keys @param {string[]} [texts] @returns {string[]} */
export const indexKeys = (keys, texts = keys) => keys.map((key) => (texts.includes(key) ? prefixOf(key) : key));

/** The keys of a unique index over `keys`, of which `texts` are such strings. @param {string[]} keys @param {string[]} [texts] @returns {string[]} */
export const uniqueKeys = (keys, texts = keys) => [...indexKeys(keys, texts), ...texts.map(digestOf)];

/** A unique index's keys over string columns. @param {string[]} columns @param {string} [order] - what each column's key is ordered by */
export const uniqueTextKeys = (columns, order = '') =>
  uniqueKeys(columns.map((column) => `"${column}"`)).map((key, at) => (at < columns.length ? key + order : key)).join(', ');
