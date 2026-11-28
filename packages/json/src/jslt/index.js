//#region Jaren JSLT public API
// A compiled JSON stylesheet layer over the Jaren JSON Query engine.
// Stylesheets normalize once, compile to ranked dispatch closures once,
// and may then transform any number of input documents.

import { deepFreezeCopy } from '../query/normalize.js';
import { EMPTY, Seq } from '../query/runtime.js';
import { createOptionVariantCache, jsltOptionsKey } from '../option-variants.js';
import { normalizeJsltStylesheet } from './stylesheet.js';
import { compileJsltDispatch } from './dispatch.js';

export { JsltCompileError, JsltRuntimeError } from './errors.js';
export { createJsltRegistry } from './registry.js';
export { mathPack, financePack, statsPack, allPacks } from './packs/index.js';

/** @typedef {import('./registry.js').JsltRegistry} JsltRegistry */
/** @typedef {import('./registry.js').JsltPack} JsltPack */

/**
 * Every option a JSLT compile reads: `compileJsltStylesheet` and
 * `transformJson` take it, and a registry's `toOptions()` is one.
 * @typedef {Object} JsltCompileOptions
 * @property {(schemaJson: any, docPath: string) => ((value: any) => boolean)} [compileTypeTest]
 *   validator-agnostic hook compiling schema match conditions and schema
 *   literals inside query bodies
 * @property {number} [maxDepth=1024] - maximum dispatch nesting depth
 * @property {number} [maxDescentDepth=1000] - the deepest data nesting a
 *   descendant segment (`..`) descends, in the rules' match paths and in
 *   the paths inside rule bodies, before the transform is refused
 *   (`JT2004` wrapping `JQ2009`); a positive integer, as `compileJSONPath`
 *   takes it. Fixed by default so the answer is the same on every host; a
 *   larger value lets the host's call stack decide
 * @property {boolean} [memo=false] - memoize rule outputs by (location,
 *   value reference): across repeated transforms of
 *   copy-on-write-updated documents, unchanged subtrees return the
 *   PREVIOUS output by reference — the fuel for reference-equality fast
 *   paths downstream (the view package's patcher). Only rules whose output
 *   provably depends on nothing but the matched value are cached (no
 *   $root/$path/user externals, transitively through $apply, and no match
 *   path in a mode they dispatch into that selects by what lies above its
 *   location: a root reference in a filter; a filter, negative index or
 *   negative slice bound before the last segment; or one in the last
 *   segment where a body $applies its own location `$`); everything else
 *   runs normally.
 *   Memoized outputs MUST be treated as immutable, and the cache retains
 *   the previous transform's outputs (two generations).
 * @property {Record<string, import('../path.js').JSONPathFunction>} [pathFunctions]
 *   custom JSONPath function extensions (RFC 9535 section 2.4), available
 *   in rule match paths and in the path strings inside rule bodies
 * @property {Record<string, any>} [extensions] - the operators a registry
 *   hands in (`registry.toOptions().extensions`)
 * @property {NonNullable<import('../query/index.js').JsonQueryOptions['functions']>} [functions]
 *   the `$call` functions a registry hands in
 *   (`registry.toOptions().functions`)
 * @property {object} [calendar] - the calendar seam `$instant` and `$wall`
 *   read a calendar value through in rule bodies: what `queryCalendar()` of
 *   `@jarenjs/json/query/calendar` answers. Without it either operator is
 *   refused when the stylesheet compiles
 */

/**
 * What a transform may reuse from the previous one: given these, it
 * matches again only where a changed path reaches, keeping the previous
 * transform's matches for every other subtree. Under the `memo` compile
 * option it also keeps each dispatch's output on its pre-pass node, and
 * answers a sibling no changed path reaches with that output by reference,
 * without dispatching it, in a mode whose reachable rules are memoizable
 * and whose match paths are its own. The answer is the one a transform
 * without them gives, provided `changedPaths` names every change.
 * @typedef {Object} JsltEvaluateOptions
 * @property {any} [previous] - The input of the previous transform given
 *   options on this compiled stylesheet. Any other value (`undefined` on
 *   the first one) reuses nothing.
 * @property {readonly string[] | null} [changedPaths] - JSON Pointers into
 *   `previous` and `data` naming every location whose value may differ
 *   between them (everything at or below one may have; nothing outside
 *   them may have, whether the input was copied on write or mutated in
 *   place), as the JSON Patch engine's `changes` reports them. `null`,
 *   the root's pointer `''`, or anything but an array of JSON Pointers
 *   reuses nothing.
 */

/**
 * A compiled stylesheet: `transform(data, externals?, options?)` answers
 * `undefined`, one JSON item, or an array of result items, and carries the
 * user parameter names it reads (`externals`) and its stylesheet (`doc`).
 * A transform given `options` keeps its input and its match pre-passes
 * (with the outputs kept on them, under `memo`) until the next one given
 * options, to reuse them when that one names it
 * as `previous` (see {@link JsltEvaluateOptions}). Only match paths the
 * single walk runs are reused: a mode holding a path whose filter calls a
 * host function or reads the root matches every path again.
 * @typedef {((data: any, externals?: Record<string, any>, options?: JsltEvaluateOptions) => any)
 *   & { readonly externals: readonly string[], readonly doc: any }} JsltTransform
 */

/**
 * Compile a Jaren JSLT 0.1 stylesheet into a reusable transformation.
 *
 * The returned function maps the internal sequence result to plain JSON:
 * `undefined` for the empty sequence, the item itself for a singleton,
 * and an array of items for a longer sequence. Metadata:
 *
 * - `transform.externals` - user parameter names in first-appearance order
 *   (`root` and `path` are engine-bound and excluded)
 * - `transform.doc` - an independent, deeply frozen stylesheet copy
 *
 * @param {any} doc - a bare rule array or `{"$jslt":"0.1","rules":[]}`
 *   stylesheet envelope
 * @param {JsltCompileOptions} [options] - compile options
 * @returns {JsltTransform} reusable `transform(data, externals?, options?)` function
 * @throws {import('./errors.js').JsltCompileError} when compilation fails
 * @example
 * const transform = compileJsltStylesheet([
 *   { match: '$..price', body: { $mul: ['$', 1.21] } }
 * ]);
 * transform({ item: { price: 10 } });
 * // { item: { price: 12.1 } }
 */
export function compileJsltStylesheet(doc, options = {}) {
  const frozenDoc = deepFreezeCopy(doc);
  const model = normalizeJsltStylesheet(frozenDoc);
  const runtime = compileJsltDispatch(model, options);

  const transform = (data, externals, options) => {
    const value = runtime.evaluate(data, externals, options);
    if (value === EMPTY)
      return undefined;
    return value instanceof Seq ? value.items : value;
  };
  transform.externals = runtime.externals;
  transform.doc = frozenDoc;
  return transform;
}

const STYLESHEET_CACHE = createOptionVariantCache();

function cachedTransform(stylesheet, options) {
  const key = jsltOptionsKey(options);
  return STYLESHEET_CACHE.getOrCompile(stylesheet, key,
    () => compileJsltStylesheet(stylesheet, options));
}

/**
 * Transform a JSON value with a JSLT stylesheet in one call.
 * Object/array stylesheet documents are compiled once and cached by
 * identity in a WeakMap.
 * @param {any} stylesheet - JSLT stylesheet document
 * @param {any} data - input JSON value
 * @param {object} [externals] - user parameter bindings
 * @param {JsltCompileOptions} [options] - compile options used on a cache
 *   miss, as `compileJsltStylesheet` reads them
 * @returns {any} `undefined`, one JSON item, or an array of result items
 * @throws {import('./errors.js').JsltCompileError} when compilation fails
 * @throws {import('./errors.js').JsltRuntimeError} when dispatch fails
 * @example
 * transformJson([], { value: 1 }); // returns the input object by reference
 */
export function transformJson(stylesheet, data, externals, options = undefined) {
  let transform;
  if (typeof stylesheet === 'object' && stylesheet !== null) {
    transform = cachedTransform(stylesheet, options);
  }
  else {
    transform = compileJsltStylesheet(stylesheet, options);
  }
  return transform(data, externals);
}

//#endregion
