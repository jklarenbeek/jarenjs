//@ts-check
/** Shared structural range protocol and resident-array provider. */
import { isJsonValue } from '../object.js';
import { resolveRuntime } from '../runtime.js';

/** JSON wire byte cost. @param {any} value */
export const rangeBytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
/** Echo request identity. @param {any} request */
export const rangeIdentity = (request) => Object.fromEntries(['generation', 'requestId', 'query', 'snapshot'].map((key) => [key, request[key]]));
/** Validate finite request credits. @param {any} credits */
export const validRangeCredits = (credits) => ['pages', 'rows', 'bytes', 'work'].every((key) => Number.isSafeInteger(credits?.[key]) && credits[key] >= 0);
/** Validate a half-open logical range. @param {any} range */
export const validLogicalRange = (range) => range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) && range.start >= 0 && range.end >= range.start;

/** Code point order of two strings: UTF-16 units compare as code points once surrogates move above U+FFFF's units.
 * @param {string} a @param {string} b */
function codePointCompare(a, b) {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800) x += x <= 0xdfff ? 0x2000 : -0x800;
    if (y >= 0xd800) y += y <= 0xdfff ? 0x2000 : -0x800;
    return x - y;
  }
  return a.length - b.length;
}

/** A field's value on a row, `undefined` when the row has none. @param {any} row @param {string} field */
const fieldOf = (row, field) => row !== null && typeof row === 'object' && Object.hasOwn(row, field) ? row[field] : undefined;

/**
 * Canonical arrangement: sort keys in priority order and per-field text filters. A sort entry
 * with direction `'none'` and a filter with empty text arrange nothing and are dropped; nothing
 * left is `null`, the source order.
 * @param {any} arrangement
 * @returns {{ sort: {field:string, direction:string}[], filters: {field:string, value:string}[] } | null}
 */
function canonicalArrangement(arrangement) {
  if (arrangement == null) return null;
  const { sort = [], filters = [] } = arrangement;
  const field = (value) => typeof value === 'string' && value.length > 0;
  if (typeof arrangement !== 'object' || !Array.isArray(sort) || !Array.isArray(filters)
    || !sort.every((entry) => entry !== null && typeof entry === 'object' && field(entry.field) && ['ascending', 'descending', 'none'].includes(entry.direction))
    || !filters.every((entry) => entry !== null && typeof entry === 'object' && field(entry.field) && typeof entry.value === 'string')
    || new Set(sort.map((entry) => entry.field)).size !== sort.length || new Set(filters.map((entry) => entry.field)).size !== filters.length)
    throw new RangeError('Invalid arrangement');
  const next = { sort: sort.filter((entry) => entry.direction !== 'none').map(({ field, direction }) => ({ field, direction })),
    filters: filters.filter((entry) => entry.value !== '').map(({ field, value }) => ({ field, value })) };
  return next.sort.length || next.filters.length ? next : null;
}

/**
 * The source positions an arrangement keeps, in its order. A filter keeps a row whose field is
 * a string containing the filter's text (case-sensitive); a filter over a field holding anything
 * but strings (missing or `null` aside) is refused, as a store refuses it. Sort keys compare numbers numerically
 * and strings by code point; a missing or `null` value sorts first ascending and last descending;
 * ties keep source order. A sort field holding anything else, or numbers beside strings, is refused.
 * @param {any[]} rows @param {ReturnType<typeof canonicalArrangement>} arrangement
 */
function arrangedOrder(rows, arrangement) {
  for (const { field } of arrangement?.filters ?? [])
    if (rows.some((row) => { const value = fieldOf(row, field); return value != null && typeof value !== 'string'; }))
      throw new RangeError('Invalid arrangement');
  const kept = [];
  for (let i = 0; i < rows.length; i++)
    if (!arrangement || arrangement.filters.every(({ field, value }) => { const text = fieldOf(rows[i], field);
      return typeof text === 'string' && text.includes(value); })) kept.push(i);
  if (!arrangement?.sort.length) return kept;
  for (const { field } of arrangement.sort) {
    const types = new Set(kept.map((i) => fieldOf(rows[i], field)).filter((value) => value != null).map((value) => typeof value));
    if ([...types].some((type) => type !== 'number' && type !== 'string') || types.size > 1) throw new RangeError('Invalid arrangement');
  }
  return kept.sort((a, b) => {
    for (const { field, direction } of arrangement.sort) {
      const x = fieldOf(rows[a], field), y = fieldOf(rows[b], field);
      if (x == null && y == null) continue;
      const order = x == null ? -1 : y == null ? 1 : typeof x === 'number' ? x - y : codePointCompare(x, y);
      if (order) return direction === 'descending' ? -order : order;
    }
    return a - b;
  });
}

/**
 * The store-side spelling of an arrangement: a `createDbRangeProvider` spec (`where`, `orderBy`;
 * the same values are a query's `$where` and `$orderby`) answering what the array provider's
 * `arrange` answers for schema-conformant rows. Filters read `$contains` over the quoted text;
 * fields are plain member names of the target row `item` (default `it`).
 * @param {any} arrangement @param {{ item?: string }} [options]
 * @returns {{ where?: any, orderBy?: any[] }}
 */
export function arrangementSpec(arrangement, { item = 'it' } = {}) {
  const canonical = canonicalArrangement(arrangement);
  const name = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (!name.test(item) || canonical && [...canonical.sort, ...canonical.filters].some((entry) => !name.test(entry.field)))
    throw new RangeError('Invalid arrangement');
  if (!canonical) return {};
  const path = (field) => '$' + item + '.' + field;
  const where = canonical.filters.map(({ field, value }) => ({ $contains: [path(field), { $const: value }] }));
  return { ...(where.length ? { where: where.length === 1 ? where[0] : { $and: where } } : {}),
    ...(canonical.sort.length ? { orderBy: canonical.sort.map(({ field, direction }) =>
      ({ $key: path(field), $dir: direction === 'descending' ? 'desc' : 'asc' })) } : {}) };
}

/**
 * A resident-array provider. The immutable source copy and key index are reported separately
 * from requested pages; virtual DOM does not make this resident source bounded by page credits.
 * `arrange({ sort, filters })` re-orders and filters the served view exactly (see {@link arrangementSpec}
 * for the store-side spelling) under a new query identity, which it returns for the coordinator's `reset`.
 * @param {any[]} initialRows @param {any} [options]
 */
export function createArrayRangeProvider(initialRows, options = {}) {
  const source = options.source ?? resolveRuntime(options.runtime).uuid();
  const baseQuery = options.query ?? source, keyOf = options.keyOf ?? ((row) => String(row.id));
  /** @type {ReturnType<typeof canonicalArrangement>} */
  let arrangement = null, query = baseQuery;
  let snapshot = options.snapshot ?? `${source}-v1`, revision = 0, disposed = false, ticket = 0, generation = -1;
  let all = [], allSizes = [], rows = [], sizes = [], indices = new Map(), sourceBytes = 0;
  const pending = new Set(), observers = new Set(), cursors = new Map();
  const maxPages = options.maxPages ?? 4, maxRows = options.maxRows ?? 256, maxBytes = options.maxBytes ?? 262144;
  const maxInFlight = options.maxInFlight ?? 2;
  for (const limit of [maxPages, maxRows, maxBytes, maxInFlight])
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('Invalid provider credits');
  /** Serve `source` through `next`: the arranged rows, their sizes and key index. Throws before assigning. */
  function project(source, sourceSizes, next) {
    const order = arrangedOrder(source, next);
    rows = order.map((i) => source[i]); sizes = order.map((i) => sourceSizes[i]);
    indices = new Map(rows.map((row, i) => [keyOf(row), i]));
  }
  function load(input) {
    if (!Array.isArray(input) || !isJsonValue(input)) throw new TypeError('Array provider rows must be JSON');
    const copy = structuredClone(input), seen = new Set();
    for (const row of copy) { const key = keyOf(row);
      if (typeof key !== 'string' || seen.has(key)) throw new TypeError('Array keys must be unique strings');
      seen.add(key); }
    const copySizes = copy.map(rangeBytes);
    // Returned rows are copies, so callers cannot mutate the complete source snapshot.
    project(copy, copySizes, arrangement);
    all = copy; allSizes = copySizes; sourceBytes = allSizes.reduce((n, size) => n + size, 2 + Math.max(0, all.length - 1));
  }
  load(initialRows);
  const capabilities = Object.freeze({ seekIndex: options.seekIndex !== false, seekKey: true, continuation: true,
    exactTotal: options.exactTotal !== false, live: true, completeExport: true });
  const provider = {
    get query() { return query; }, get snapshot() { return snapshot; }, capabilities,
    /** The current arrangement, `null` for source order. */
    arrangement() { return structuredClone(arrangement); },
    /**
     * Serve the rows filtered and sorted by `next` (`{ sort: [{ field, direction }], filters: [{ field, value }] }`,
     * `null` for source order). A changed arrangement is a new query identity: in-flight requests and
     * continuations are invalidated, and the returned `{ query, snapshot }` resets a coordinator.
     * A malformed arrangement, or a sort over values it cannot order, is a RangeError that changes nothing.
     * @param {any} next
     */
    arrange(next) {
      if (disposed) throw new Error('Provider disposed');
      const canonical = canonicalArrangement(next);
      const nextQuery = canonical ? baseQuery + '#' + JSON.stringify(canonical) : baseQuery;
      if (nextQuery !== query) {
        project(all, allSizes, canonical);
        arrangement = canonical; query = nextQuery; cursors.clear(); ticket++;
      }
      return { query, snapshot };
    },
    indexOf(key) { return indices.get(key) ?? -1; },
    stats() { return { rows: all.length, bytes: sourceBytes, pages: cursors.size, pending: pending.size, subscriptions: observers.size }; },
    replace(next, identity) {
      if (disposed) throw new Error('Provider disposed');
      if (typeof identity !== 'string' || identity === snapshot) throw new TypeError('Replacement needs a new source snapshot');
      load(next); snapshot = identity; cursors.clear(); ticket++;
      const event = { type: 'reset', revision: ++revision, query, snapshot };
      for (const fn of observers) { try { fn(event); } catch { /* Subscribers cannot suppress sibling invalidations. */ } }
    },
    subscribe(fn) {
      if (disposed) throw new Error('Provider disposed');
      if (observers.size >= 8) throw new RangeError('Subscription credits');
      observers.add(fn); return () => observers.delete(fn);
    },
    request(input, signal) {
      const request = structuredClone(input), identity = rangeIdentity(request), used = { pages: 0, rows: 0, bytes: 0, work: 0 };
      const refuse = (state, reason) => ({ ...identity, state, reason, used });
      if (disposed) return Promise.resolve(refuse('error', 'disposed'));
      if (signal?.aborted) return Promise.resolve(refuse('error', 'cancelled'));
      if (pending.size >= maxInFlight) return Promise.resolve(refuse('budget-exhausted', 'in-flight'));
      if (!Number.isSafeInteger(request.generation) || request.generation < 0 || typeof request.requestId !== 'string')
        return Promise.resolve(refuse('error', 'invalid-identity'));
      if (request.generation < generation) return Promise.resolve(refuse('invalidated', 'query-changed'));
      generation = request.generation;
      const current = ++ticket;
      const run = async () => {
        await Promise.resolve();
        if (disposed) return refuse('error', 'disposed');
        if (signal?.aborted) return refuse('error', 'cancelled');
        if (current !== ticket || request.query !== query || request.snapshot !== snapshot) return refuse('invalidated', 'source-changed');
        if (!validRangeCredits(request.credits)) return refuse('error', 'invalid-credits');
        let range = request.range;
        if (request.continuation != null) {
          range = cursors.get(request.continuation);
          if (!range) return refuse('invalidated', 'continuation-changed');
        }
        if (!validLogicalRange(range)) return refuse('error', 'invalid-range');
        const length = range.end - range.start;
        if (!request.continuation && range.start > 0 && !capabilities.seekIndex) return refuse('error', 'unsupported-seek');
        if (request.credits.pages < 1 || request.credits.rows < length || request.credits.work < length || request.credits.bytes < 2
          || length > maxRows) return refuse('budget-exhausted', 'credits');
        const end = Math.min(range.end, rows.length), count = Math.max(0, end - range.start);
        let bytes = 2 + Math.max(0, count - 1);
        for (let i = range.start; i < end; i++) bytes += sizes[i];
        used.work = count; used.pages = 1;
        if (bytes > request.credits.bytes || bytes > maxBytes) return refuse('budget-exhausted', 'credits');
        const items = structuredClone(rows.slice(range.start, end));
        let continuation = null;
        if (length && range.end < rows.length) {
          continuation = `${snapshot}:${current}`;
          while (cursors.size >= maxPages) cursors.delete(cursors.keys().next().value);
          cursors.set(continuation, { start: range.end, end: range.end + length });
        }
        return { ...identity, state: 'ready', rows: items, keys: items.map(keyOf), continuation,
          total: capabilities.exactTotal ? { kind: 'known', value: rows.length } : { kind: 'unknown' },
          used: { pages: 1, rows: items.length, bytes, work: items.length } };
      };
      const promise = run().finally(() => pending.delete(promise)); pending.add(promise); return promise;
    },
    async *export(request, signal) {
      const { pageRows = 64, pageBytes = maxBytes } = request;
      if (!Number.isSafeInteger(pageRows) || pageRows <= 0 || pageRows > maxRows || !Number.isSafeInteger(pageBytes) || pageBytes < 2)
        throw new RangeError('Invalid export credits');
      const total = rows.length;
      for (let start = 0; start < total; start += pageRows) {
        await Promise.resolve();
        if (disposed || signal?.aborted || request.query !== query || request.snapshot !== snapshot) throw new Error('Incomplete snapshot export');
        const end = Math.min(total, start + pageRows);
        let bytes = 2 + Math.max(0, end - start - 1);
        for (let i = start; i < end; i++) bytes += sizes[i];
        if (bytes > Math.min(maxBytes, pageBytes)) throw new RangeError('Export byte credits');
        const items = structuredClone(rows.slice(start, end));
        yield { state: 'ready', rows: items, keys: items.map(keyOf), query, snapshot };
      }
      if (disposed || signal?.aborted || request.query !== query || request.snapshot !== snapshot) throw new Error('Incomplete snapshot export');
      yield { state: 'complete', total, query, snapshot };
    },
    async dispose() { disposed = true; ticket++; observers.clear(); await Promise.allSettled([...pending]);
      cursors.clear(); all = []; allSizes = []; rows = []; sizes = []; indices.clear(); sourceBytes = 0; },
  };
  return provider;
}
