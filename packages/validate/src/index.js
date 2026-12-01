//@ts-check
/**
 * @file The validator with the Jaren query vocabulary: everything
 * `@jarenjs/validate/core` exports, and a {@link JarenValidator} that also
 * compiles `$query` (a Jaren JSON Query document inside a schema). A bundle
 * that never compiles a `$query` imports `@jarenjs/validate/core` instead
 * and holds no query engine.
 */
import { JarenValidator as CoreValidator } from './core.js';
import { QUERY_KEYWORD } from './query-hook.js';
import { compileQuerySchema } from './query-keyword.js';

export * from './core.js';

/**
 * JarenValidator is the main entry point for JSON Schema validation.
 * It manages schema registration, format registration, and compilation,
 * and compiles the `$query` keyword besides every keyword the core
 * validator compiles.
 *
 * The `collectErrors` option decides what a compiled validator returns, and
 * it is carried in the type parameter so the two shapes never have to be
 * distinguished at runtime.
 * @template {boolean} [TCollect=false]
 * @template {import('./output.js').OutputFormat<any>|undefined} [TOutput=undefined]
 * @extends {CoreValidator<TCollect, TOutput>}
 * @example
 * const validator = new JarenValidator();
 * const validate = validator.compile({ type: 'object', $query: { $gt: ['$.end', '$.start'] } });
 * const valid = validate({ start: 1, end: 2 }); // true
 */
export class JarenValidator extends CoreValidator {
  /** The `$query` compiler this validator carries. */
  get [QUERY_KEYWORD]() { return compileQuerySchema; }
}
