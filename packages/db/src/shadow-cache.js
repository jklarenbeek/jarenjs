//@ts-check
/**
 * @file The shadow replays a host's migration runs have seen pass, so a run
 * with the same inputs does not replay the whole chain again (MIGRATION-FORMAT
 * §8). A host that prepares many stores through one chain, one document at a
 * time, otherwise replays every prefix of the chain for every store.
 *
 * A cache is the host's: `createShadowCache()` makes one, and passing it to
 * `migrate()` is the host's statement that, for the cache's life, each host
 * step's `version` names its code, as the version check already reads it,
 * and that a function passed again is the same function. What decides a
 * replay's outcome is its key: the engine, the namespace, the baseline and
 * target models, the physical target, the batch size, the assertion bounds,
 * each host's name and version, the functions the replay calls (by identity),
 * and every document's canonical text. Each distinct text is numbered once
 * (the same text, the same number; a number never reused), so a key is a
 * short list of numbers compared exactly, with no digest that could collide.
 * A key is kept only once a replay of it passed; the cache holds at most
 * `max` of them, dropping the least recently used, and the texts it numbered
 * up to four times as many, starting over when full.
 */

import { canonicalizeJson } from '@jarenjs/json/canonical';
import { readOptionsOrNull } from './options.js';

/**
 * @typedef {{ max: number, passed: Map<string, true>, hits: number, misses: number,
 *   references: Map<string, readonly any[]>, referenceHits: number, referenceMisses: number,
 *   ids: WeakMap<object, number>, texts: Map<string, number>, next: number }} ShadowCacheState
 */

/** Each cache's state, by the cache a host holds. @type {WeakMap<object, ShadowCacheState>} */
const STATES = new WeakMap();

/**
 * A cache of passed shadow replays for `migrate({ shadowCache })`.
 * @param {{ max?: number }} [options] - `max` passed replays kept (default 256)
 * @returns {{ stats(): { entries: number, max: number, hits: number, misses: number,
 *   references: number, referenceHits: number, referenceMisses: number }, clear(): void }}
 */
export function createShadowCache(options = undefined) {
  readOptionsOrNull(options, ['max'], 'createShadowCache()');
  const max = options?.max ?? 256;
  if (!Number.isSafeInteger(max) || max < 1) throw new TypeError('createShadowCache: max is a positive integer');
  /** @type {ShadowCacheState} */
  const state = { max, passed: new Map(), hits: 0, misses: 0, references: new Map(), referenceHits: 0, referenceMisses: 0,
    ids: new WeakMap(), texts: new Map(), next: 1 };
  const cache = Object.freeze({
    stats: () => ({ entries: state.passed.size, max: state.max, hits: state.hits, misses: state.misses,
      references: state.references.size, referenceHits: state.referenceHits, referenceMisses: state.referenceMisses }),
    clear: () => { state.passed.clear(); state.references.clear(); state.texts.clear(); },
  });
  STATES.set(cache, state);
  return cache;
}

/**
 * The state of a cache `createShadowCache()` made, or undefined for anything
 * else — a lookalike would remember nothing it claims to.
 * @param {unknown} cache @returns {ShadowCacheState | undefined}
 */
export function shadowStateOf(cache) {
  return cache !== null && typeof cache === 'object' ? STATES.get(cache) : undefined;
}

/** A function or object's number in this cache, the same for the same one. @param {ShadowCacheState} state @param {unknown} value */
function identityOf(state, value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'object' && typeof value !== 'function') return canonicalizeJson(value);
  let id = state.ids.get(value);
  if (id === undefined) { id = state.next++; state.ids.set(value, id); }
  return id;
}

/** A text's number in this cache. @param {ShadowCacheState} state @param {string} text */
function numberOf(state, text) {
  let id = state.texts.get(text);
  if (id === undefined) {
    // a key holding a number dropped here can never match again: numbers are not reused
    if (state.texts.size >= state.max * 4) state.texts.clear();
    id = state.next++;
    state.texts.set(text, id);
  }
  return id;
}

/**
 * The key of a replay: the numbers of everything it receives — the canonical
 * text of the inputs but the documents, then each document's text.
 * @param {ShadowCacheState} state
 * @param {{ dialect: string, namespace: string | undefined, baseline: unknown, model: unknown, physicalTarget: unknown,
 *   batchSize: number, assertionBounds: unknown, hosts: Record<string, { version: string }>,
 *   compileSchema: unknown, registerFunctions: unknown, expressions: Record<string, unknown> | undefined, runtime?: unknown }} inputs
 * @param {string[]} documents - each document's canonical text, in order
 * @returns {string}
 */
export function shadowKey(state, inputs, documents) {
  const head = canonicalizeJson({
    dialect: inputs.dialect, namespace: inputs.namespace ?? null,
    baseline: inputs.baseline ?? null, model: inputs.model ?? null, physicalTarget: inputs.physicalTarget ?? null,
    batchSize: inputs.batchSize, assertionBounds: inputs.assertionBounds ?? null,
    hosts: Object.keys(inputs.hosts).sort().map((name) => [name, inputs.hosts[name].version]),
    compileSchema: identityOf(state, inputs.compileSchema), registerFunctions: identityOf(state, inputs.registerFunctions),
    expressions: inputs.expressions === undefined ? null
      : Object.keys(inputs.expressions).sort().map((name) => [name, identityOf(state, inputs.expressions?.[name])]),
    runtime: identityOf(state, inputs.runtime),
  });
  return [numberOf(state, head), ...documents.map((text) => numberOf(state, text))].join(',');
}

/** Whether a replay of this key passed before; counts the hit or the miss. @param {ShadowCacheState} state @param {string} key */
export function shadowPassed(state, key) {
  if (!state.passed.has(key)) { state.misses++; return false; }
  state.hits++;
  // the least recently used goes first: a hit moves its key to the end
  state.passed.delete(key);
  state.passed.set(key, true);
  return true;
}

/** Remember a replay that passed. @param {ShadowCacheState} state @param {string} key */
export function rememberShadow(state, key) {
  if (!state.passed.has(key) && state.passed.size >= state.max) state.passed.delete(/** @type {string} */ (state.passed.keys().next().value));
  state.passed.set(key, true);
}

/**
 * A value read for a key: its Maps as entry lists and its Sets as lists, each
 * in key order, so two equal holdings give one text.
 * @param {unknown} value @returns {unknown}
 */
function plain(value) {
  const byKey = (/** @type {any[]} */ a, /** @type {any[]} */ b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  if (value instanceof Map) return [...value].map(([key, item]) => [key, plain(item)]).sort(byKey);
  if (value instanceof Set) return [...value].map(plain).sort();
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.keys(value).map((key) => [key, plain(/** @type {any} */ (value)[key])]));
  return value;
}

/**
 * The key of a model's reference shape: what the reference database is made
 * from — the engine, the namespace, the model, what the database already holds of earlier
 * releases' shapes (`legacy`), and the functions its creation calls.
 * @param {ShadowCacheState} state
 * @param {{ dialect: string, namespace?: string, model: unknown, legacy: unknown, registerFunctions: unknown, expressions: Record<string, unknown> | undefined }} inputs
 * @returns {string}
 */
export function referenceKey(state, inputs) {
  return String(numberOf(state, canonicalizeJson({
    // Namespace metadata lives outside the serialized model. The reference
    // includes physical names, so two tenants need distinct entries.
    dialect: inputs.dialect, namespace: inputs.namespace ?? null, model: inputs.model ?? null, legacy: plain(inputs.legacy),
    registerFunctions: identityOf(state, inputs.registerFunctions),
    expressions: inputs.expressions === undefined ? null
      : Object.keys(inputs.expressions).sort().map((name) => [name, identityOf(state, inputs.expressions?.[name])]),
  })));
}

/** A reference shape made before for this key, or undefined; counts the hit or the miss. @param {ShadowCacheState} state @param {string} key */
export function rememberedReference(state, key) {
  const shape = state.references.get(key);
  if (shape === undefined) { state.referenceMisses++; return undefined; }
  state.referenceHits++;
  state.references.delete(key);
  state.references.set(key, shape);
  return shape;
}

/** Remember a reference shape, frozen. @param {ShadowCacheState} state @param {string} key @param {any[]} shape */
export function rememberReference(state, key, shape) {
  if (!state.references.has(key) && state.references.size >= state.max)
    state.references.delete(/** @type {string} */ (state.references.keys().next().value));
  state.references.set(key, Object.freeze(shape.map((row) => Object.freeze({ ...row }))));
}
