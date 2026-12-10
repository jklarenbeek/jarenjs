//@ts-check
/** RFC 8259's number, the whole text and nothing around it. */
const NUMBER = "'^-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?$'";

/**
 * A string member as a `'number'` or `'integer'` read takes it, the text SQL
 * of the string being `t`: only a whole RFC 8259 number, NULL for any other,
 * and no text cast before it is known to convert, which would raise and end
 * the statement. Every cast stands in the result of a `CASE` whose condition
 * proved it, never beside that condition under `AND`, and every function is
 * immutable, so an index or a generated column may hold the read.
 *
 * Its mantissa digits and exponent give the decimal power of its leading
 * digit (`magnitude`). A number within powers -308 to 307 converts to a
 * double without raising, and reads where its nearest double lies within
 * ±[1e-307, 1e308), as on SQLite: a power of -308 is the one whose double
 * may round up to 1e-307. A mantissa of zeros reads 0 whatever its
 * exponent. An integer is whole by its digits — the last nonzero digit of
 * the mantissa stands no further right than its integer digits plus the
 * exponent — and is read through its double only below 10^16, where the
 * double holds every integer up to 2^53 − 1 exactly.
 * @param {string} t @param {'number' | 'integer'} as
 */
function textNumber(t, as) {
  const integer = `pg_catalog.substring(${t}, '^-?([0-9]+)')`;
  const fraction = `COALESCE(pg_catalog.substring(${t}, '[.]([0-9]+)'), '')`;
  const exponentDigits = `pg_catalog.ltrim(COALESCE(pg_catalog.substring(${t}, '[eE][+-]?([0-9]+)$'), ''), '0')`;
  // an exponent of more than ten digits passes any text's length, where
  // ±10^10 answers as it does; it is cast only once it is known to fit
  const exponent = `((CASE WHEN pg_catalog.length(${exponentDigits}) > 10 THEN 10000000000 `
    + `ELSE ('0' || ${exponentDigits})::int8 END) * (CASE WHEN ${t} ~ '[eE]-' THEN -1 ELSE 1 END))`;
  const magnitude = `(pg_catalog.length(pg_catalog.ltrim(${integer} || ${fraction}, '0')) - pg_catalog.length(${fraction}) - 1 + ${exponent})`;
  const zero = `${t} ~ '^-?0([.]0+)?([eE]|$)'`;
  const double = `(${t})::float8`;
  if (as === 'number')
    return `(CASE WHEN ${t} ~ ${NUMBER} THEN (CASE WHEN ${zero} THEN 0 WHEN ${magnitude} BETWEEN -308 AND 307 `
      + `THEN (CASE WHEN pg_catalog.abs(${double}) >= '1e-307'::float8 AND pg_catalog.abs(${double}) < '1e308'::float8 `
      + `THEN ${double} END) END) END)`;
  const whole = `pg_catalog.length(pg_catalog.rtrim(${integer} || ${fraction}, '0')) <= pg_catalog.length(${integer}) + ${exponent}`;
  return `(CASE WHEN ${t} ~ ${NUMBER} THEN (CASE WHEN ${zero} THEN 0 WHEN ${whole} AND ${magnitude} <= 15 `
    + `THEN (CASE WHEN pg_catalog.abs(${double}) <= 9007199254740991 THEN (${double})::int8 END) END) END)`;
}

/** Native PostgreSQL vocabulary for the shared structural SQL compiler. */
export const postgresRelational = Object.freeze({
  booleans: true,
  refusedOperators: Object.freeze(['GLOB']),
  operators: Object.freeze({ IS: 'IS NOT DISTINCT FROM', 'IS NOT': 'IS DISTINCT FROM' }),
  distinct: 'IS DISTINCT FROM',
  // the type a bound number takes where nothing beside it types it: an integer
  // the server's `bigint` holds as one, every other number as a `numeric`
  numberType: (/** @type {number | bigint} */ value) => ((typeof value === 'bigint'
    ? value >= -(2n ** 63n) && value < 2n ** 63n : Number.isSafeInteger(value)) ? 'bigint' : 'numeric'),
  functions: new Set(['coalesce', 'nullif', 'trim', 'ltrim', 'rtrim', 'lower', 'upper', 'length', 'strpos',
    'abs', 'round', 'count', 'sum', 'avg', 'min', 'max', 'jsonb_typeof', 'json_typeof', 'octet_length']),
  types: new Set(['SMALLINT', 'INTEGER', 'BIGINT', 'REAL', 'DOUBLE PRECISION', 'TEXT', 'BYTEA', 'NUMERIC',
    'BOOLEAN', 'UUID', 'JSON', 'JSONB', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ']),
  collations: new Set(['C', 'POSIX']),
  // `lower` under this collation folds ASCII letters only, as SQLite's does,
  // whatever collation the database or the column declares
  asciiCase: 'C',
  // COALESCE, NULLIF and TRIM are parser expressions, not catalog functions.
  functionName: (name) => ['coalesce', 'nullif', 'trim'].includes(name)
    ? name.toUpperCase() : `pg_catalog.${name}`,
  /** A JSON document's member as `sql.json` reads it, the same on every engine:
   * the document as `jsonb`, whether the column holds jsonb, json or text.
   * `#>` spells the element `0` of an array and the key `0` of an object
   * alike, so a step reads only where its parent is the container it means
   * (`guard`, the dialect's condition on the document, or `null`).
   * With `text`, a `'number'` or `'integer'` read takes a string too.
   * @param {string} doc @param {string} path - its SQL literal @param {string} as
   * @param {(documentSql: string) => string | null} guard @param {boolean} [text] */
  jsonRead: (doc, path, as, guard, text = false) => {
    const json = `(${doc})::jsonb`;
    const condition = guard(json);
    const document = condition === null ? json : `(CASE WHEN ${condition} THEN ${json} END)`;
    const at = `(${document} #> ${path})`;
    const type = `pg_catalog.jsonb_typeof(${at})`;
    const string = (/** @type {'number' | 'integer'} */ read) => (text
      ? ` WHEN ${type} = 'string' THEN ${textNumber(`(${document} #>> ${path})`, read)}` : '');
    switch (as) {
      case 'text': return `(CASE WHEN ${type} = 'string' THEN ${document} #>> ${path} END)`;
      case 'number': return `(CASE WHEN ${type} = 'number' THEN (${at})::float8${string('number')} END)`;
      // a whole number however written, within the integers a double holds
      // exactly; the inner CASE casts only a number, which `::numeric` reads
      case 'integer': {
        const value = `(${at})::numeric`;
        return `(CASE WHEN ${type} = 'number' THEN (CASE WHEN ${value} BETWEEN -9007199254740991 AND 9007199254740991 `
          + `AND ${value} = pg_catalog.trunc(${value}) THEN (${value})::int8 END)${string('integer')} END)`;
      }
      case 'boolean': return `(CASE WHEN ${type} = 'boolean' THEN (CASE WHEN (${at})::boolean THEN 1 ELSE 0 END) END)`;
      case 'type': return type;
      default: return `(${at})::text`;
    }
  },
});
