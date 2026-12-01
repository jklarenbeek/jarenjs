//@ts-check
/**
 * @file The seam between the validator and the Jaren query vocabulary
 * (`$query`). The validator of `@jarenjs/validate` carries the vocabulary
 * under {@link QUERY_KEYWORD}; the validator of `@jarenjs/validate/core`
 * carries none, so a bundle that imports only the core holds no query
 * engine, and a `$query` it compiles is refused (`JK0018`). This module
 * imports nothing, so both validators share it at no cost.
 */

/** The member a validator holds its `$query` compiler under. */
export const QUERY_KEYWORD = Symbol('@jarenjs/validate $query');

/** A schema compile that re-enters itself through a query literal. */
export class RecursiveQueryCompileError extends Error {}

/** Identify a recursive compile even after both compilers wrap its cause.
 * @param {unknown} error - The thrown value
 * @returns {boolean} Whether a recursive query compile caused this error
 */
export function isRecursiveQueryCompileError(error) {
  const seen = new Set();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof RecursiveQueryCompileError) return true;
    seen.add(error);
    error = error.cause;
  }
  return false;
}
