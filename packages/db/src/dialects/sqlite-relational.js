//@ts-check
/** The largest integer a double holds exactly, which a JSON read answers as an integer. */
const SAFE = '9007199254740991';

/** SQLite vocabulary for the shared structural SQL compiler. */
export const sqliteRelationalVocabulary = Object.freeze({
  functions: new Set(['coalesce', 'nullif', 'trim', 'ltrim', 'rtrim', 'lower', 'upper', 'length', 'instr', 'abs', 'round',
    'typeof', 'json_extract', 'json_valid', 'json_type', 'count', 'sum', 'total', 'avg', 'min', 'max',
    'date', 'time', 'datetime', 'julianday', 'unixepoch', 'strftime']),
  types: new Set(['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC']),
  collations: new Set(['BINARY', 'NOCASE', 'RTRIM']),
  /** A JSON document's member as `sql.json` reads it, the same on every engine.
   * @param {string} doc @param {string} path - its SQL literal @param {string} as */
  jsonRead: (doc, path, as) => {
    const type = `json_type(${doc}, ${path})`;
    switch (as) {
      case 'text': return `(CASE WHEN ${type} = 'text' THEN json_extract(${doc}, ${path}) END)`;
      case 'number': return `(CASE WHEN ${type} IN ('integer', 'real') THEN CAST(json_extract(${doc}, ${path}) AS REAL) END)`;
      // a whole number however written (`12`, `12.0`, `1e2`), within the
      // integers a double holds exactly, which every driver reads as itself
      case 'integer': {
        const value = `json_extract(${doc}, ${path})`;
        return `(CASE WHEN ${type} IN ('integer', 'real') THEN (CASE WHEN ${value} BETWEEN -${SAFE} AND ${SAFE} `
          + `AND ${value} = CAST(${value} AS INTEGER) THEN CAST(${value} AS INTEGER) END) END)`;
      }
      case 'boolean': return `(CASE ${type} WHEN 'true' THEN 1 WHEN 'false' THEN 0 END)`;
      case 'type': return `(CASE ${type} WHEN 'text' THEN 'string' WHEN 'integer' THEN 'number' WHEN 'real' THEN 'number' `
        + `WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' ELSE ${type} END)`;
      default: return `(${doc} -> ${path})`;
    }
  },
});
