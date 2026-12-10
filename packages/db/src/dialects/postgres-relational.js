//@ts-check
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
   * @param {string} doc @param {string} path - its SQL literal @param {string} as
   * @param {(documentSql: string) => string | null} guard */
  jsonRead: (doc, path, as, guard) => {
    const json = `(${doc})::jsonb`;
    const condition = guard(json);
    const document = condition === null ? json : `(CASE WHEN ${condition} THEN ${json} END)`;
    const at = `(${document} #> ${path})`;
    const type = `pg_catalog.jsonb_typeof(${at})`;
    switch (as) {
      case 'text': return `(CASE WHEN ${type} = 'string' THEN ${document} #>> ${path} END)`;
      case 'number': return `(CASE WHEN ${type} = 'number' THEN (${at})::float8 END)`;
      // a whole number however written, within the integers a double holds
      // exactly; the inner CASE casts only a number, which `::numeric` reads
      case 'integer': {
        const value = `(${at})::numeric`;
        return `(CASE WHEN ${type} = 'number' THEN (CASE WHEN ${value} BETWEEN -9007199254740991 AND 9007199254740991 `
          + `AND ${value} = pg_catalog.trunc(${value}) THEN (${value})::int8 END) END)`;
      }
      case 'boolean': return `(CASE WHEN ${type} = 'boolean' THEN (CASE WHEN (${at})::boolean THEN 1 ELSE 0 END) END)`;
      case 'type': return type;
      default: return `(${at})::text`;
    }
  },
});
