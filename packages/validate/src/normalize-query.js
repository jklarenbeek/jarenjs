//@ts-check
/**
 * @file `@jarenjs/validate/normalize`: the normalizer whose default checks
 * run on the validator that compiles `$query`. Every export is the binding of
 * `./normalize.js` (`@jarenjs/validate/normalize/core`), whose checks run on
 * the core validator, but `compileNormalizer` and `unfilledDefaults`, which
 * hand it this entry's validator; a bundle that never compiles a `$query`
 * imports the core one and holds no query engine.
 */
import { JarenValidator } from './index.js';
import {
  compileNormalizer as compileWithCore,
  unfilledDefaults as unfilledWithCore,
} from './normalize.js';

export {
  createSchemaPatternTester, detectSchemaDraft, readsPrefixItems,
  collectSameDocumentAnchors, indexSchemaResources, readsRefAlone, referenceText,
  resolveSameDocumentRef, resolveSchemaReference, schemaPlace,
  withoutUnreadVocabularies, resolveNormalizeSwitch,
} from './normalize.js';

/** @typedef {import('./normalize.js').NormalizeOptions} NormalizeOptions */
/** @typedef {import('./normalize.js').SchemaPlace} SchemaPlace */
/** @typedef {import('./normalize.js').SchemaResources} SchemaResources */
/**
 * @template [In=unknown]
 * @template [Out=In]
 * @typedef {import('./normalize.js').Normalizer<In, Out>} Normalizer
 */

/**
 * Compile a normalizer of `schema` (see `./normalize.js`), its defaults
 * checked on the validator that compiles `$query` where `createValidator`
 * is not given.
 * @template [In=unknown]
 * @template [Out=In]
 * @param {object|boolean} schema - The schema to compile
 * @param {import('./normalize.js').NormalizeOptions} [options] - Which normalizations to apply
 * @param {typeof JarenValidator} [Validator] - The validator class a default is checked with where `createValidator` is not given
 * @returns {import('./normalize.js').Normalizer<In, Out>} The compiled normalizer
 */
export function compileNormalizer(schema, options = {}, Validator = JarenValidator) {
  return compileWithCore(schema, options, Validator);
}

/**
 * The defaulted members a normalizer of `schema` leaves unfilled (see
 * `./normalize.js`), its checks run on the validator that compiles `$query`
 * where `createValidator` is not given.
 * @param {object|boolean} schema - The schema a normalizer is compiled from
 * @param {import('./normalize.js').NormalizeOptions} [options] - Its options
 * @param {typeof JarenValidator} [Validator] - The validator class a default is checked with where `createValidator` is not given
 * @returns {Map<object, Set<string>>} The member names, by the schema object whose `properties` declares them
 */
export function unfilledDefaults(schema, options = {}, Validator = JarenValidator) {
  return unfilledWithCore(schema, options, Validator);
}
