//@ts-check
/** The largest integer a double holds exactly, which a JSON read answers as an integer. */
const SAFE = '9007199254740991';

/**
 * A string member as a `'number'` or `'integer'` read takes it, the text SQL
 * of the string being `t`: only a whole RFC 8259 number, NULL for any other.
 * SQLite's JSON parser holds the grammar to RFC 8259 and leaves the space
 * around a value, which a first character that is a sign or a digit and a
 * last that is a digit refuse. A number reads its nearest double where that
 * lies within ±[1e-307, 1e308), as on PostgreSQL, whose conversion raises
 * past a double's range; a mantissa of zeros reads 0 whatever its exponent.
 * An integer is whole by its digits, so a fraction past a double's
 * precision is not rounded away: the last nonzero digit of the mantissa
 * stands no further right than its integer digits plus the exponent.
 * @param {string} t @param {'number' | 'integer'} as
 */
function textNumber(t, as) {
  const valid = `substr(${t}, 1, 1) GLOB '[-0-9]' AND substr(${t}, -1) GLOB '[0-9]' AND json_valid(${t})`;
  const marker = `instr(lower(${t}) || 'e', 'e')`;
  const mantissa = `substr(${t}, 1, ${marker} - 1)`;
  const zero = `${mantissa} NOT GLOB '*[1-9]*'`;
  const real = `CAST(${t} AS REAL)`;
  if (as === 'number')
    return `(CASE WHEN ${valid} THEN (CASE WHEN ${zero} THEN 0.0 `
      + `WHEN abs(${real}) >= 1e-307 AND abs(${real}) < 1e308 THEN ${real} END) END)`;
  const digits = `ltrim(${mantissa}, '-')`;
  // CAST reads an exponent past the integers' range as their bound, which
  // no text's length reaches, and the sum turns REAL rather than overflow
  const whole = `length(rtrim(replace(${digits}, '.', ''), '0')) <= instr(${digits} || '.', '.') - 1 `
    + `+ CAST(substr(${t}, ${marker} + 1) AS INTEGER)`;
  return `(CASE WHEN ${valid} THEN (CASE WHEN ${zero} THEN 0 `
    + `WHEN ${whole} AND abs(${real}) <= ${SAFE} THEN CAST(${real} AS INTEGER) END) END)`;
}

/** SQLite vocabulary for the shared structural SQL compiler. */
export const sqliteRelationalVocabulary = Object.freeze({
  functions: new Set(['coalesce', 'nullif', 'trim', 'ltrim', 'rtrim', 'lower', 'upper', 'length', 'instr', 'abs', 'round',
    'typeof', 'json_extract', 'json_valid', 'json_type', 'count', 'sum', 'total', 'avg', 'min', 'max',
    'date', 'time', 'datetime', 'julianday', 'unixepoch', 'strftime']),
  types: new Set(['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC']),
  collations: new Set(['BINARY', 'NOCASE', 'RTRIM']),
  /** A JSON document's member as `sql.json` reads it, the same on every engine;
   * with `text`, a `'number'` or `'integer'` read takes a string too.
   * @param {string} doc @param {string} path - its SQL literal @param {string} as
   * @param {unknown} [guard] - PostgreSQL's; SQLite reads each step by its own
   * @param {boolean} [text] */
  jsonRead: (doc, path, as, guard, text = false) => {
    const type = `json_type(${doc}, ${path})`;
    const string = (/** @type {'number' | 'integer'} */ read) => (text
      ? ` WHEN ${type} = 'text' THEN ${textNumber(`json_extract(${doc}, ${path})`, read)}` : '');
    switch (as) {
      case 'text': return `(CASE WHEN ${type} = 'text' THEN json_extract(${doc}, ${path}) END)`;
      case 'number': return `(CASE WHEN ${type} IN ('integer', 'real') THEN CAST(json_extract(${doc}, ${path}) AS REAL)${string('number')} END)`;
      // a whole number however written (`12`, `12.0`, `1e2`), within the
      // integers a double holds exactly, which every driver reads as itself
      case 'integer': {
        const value = `json_extract(${doc}, ${path})`;
        return `(CASE WHEN ${type} IN ('integer', 'real') THEN (CASE WHEN ${value} BETWEEN -${SAFE} AND ${SAFE} `
          + `AND ${value} = CAST(${value} AS INTEGER) THEN CAST(${value} AS INTEGER) END)${string('integer')} END)`;
      }
      case 'boolean': return `(CASE ${type} WHEN 'true' THEN 1 WHEN 'false' THEN 0 END)`;
      case 'type': return `(CASE ${type} WHEN 'text' THEN 'string' WHEN 'integer' THEN 'number' WHEN 'real' THEN 'number' `
        + `WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' ELSE ${type} END)`;
      default: return `(${doc} -> ${path})`;
    }
  },
});
