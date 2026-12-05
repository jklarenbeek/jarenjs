//@ts-check
/**
 * @file `serveHttp(contract, handlers, options)`: the HTTP server binding
 * of a compiled contract — a driver in the `@jarenjs/db` sense: a
 * `name`, a frozen `capabilities` table that says what this binding
 * cannot carry (never a silent downgrade), and the one method a host
 * calls per request, `dispatch(request) → Promise<response>` over plain
 * request/response objects (docs/CONTRACT-FORMAT.md §7). The adapters
 * (`@jarenjs/contract/fetch`, `/node`) put that function behind the
 * platform's request and response types.
 *
 * Construction refuses host mistakes with thrown `ContractHostError`s
 * (`JC1001–JC1003`): a handler table that names no operation, a missing
 * handler on a non-partial server, a declared idempotency policy with no
 * ledger to carry it. Everything the pipeline reads per request is
 * decided here, once, into a `Route` per operation.
 */

import { isPlainOptions, refuseUnknownMembers } from '@jarenjs/core/object';
import { compileMessageCatalog } from '@jarenjs/core/message';

import { ContractHostError } from '../errors.js';
import { resolveHostRuntime } from '../runtime.js';
import { resolveStreamLimits } from '../stream/server.js';
import { resolveLifecycle, createFlight } from '../host.js';
import { admitHandlers, admitServeOptions } from '../options.js';
import { dispatch } from './dispatch.js';
import { HTTP_ERRORS, WELL_KNOWN_PATH } from './wire.js';
import { BodyLimitError, BodyEncodingError, readBody } from './body.js';

export { HTTP_ERRORS, WELL_KNOWN_PATH, BodyLimitError, BodyEncodingError, readBody };

/**
 * @typedef {import('./wire.js').HttpRequest} HttpRequest
 * @typedef {import('./wire.js').HttpResponse} HttpResponse
 * @typedef {import('./wire.js').WireErrorBody} WireErrorBody
 * @typedef {import('./dispatch.js').RequestContext} RequestContext
 * @typedef {import('./dispatch.js').Handler} Handler
 * @typedef {import('./dispatch.js').RawResponse} RawResponse
 * @typedef {import('./dispatch.js').Route} Route
 * @typedef {import('./dispatch.js').Server} Server
 * @typedef {import('../ledger.js').Ledger} Ledger
 * @typedef {import('../compile.js').Contract} Contract
 * @typedef {import('../compile.js').CompiledOperation} CompiledOperation
 */

/**
 * The options of `serveHttp`; every one has a default.
 * @typedef {Object} ServeHttpOptions
 * @property {() => string} [trace] - the server trace generator; default
 *   the runtime record's `uuid`, itself `platformUuid` by default
 * @property {Ledger | null} [ledger] - the idempotency ledger; `null` refuses
 *   (`JC1003`) any operation whose `policy.idempotency` is not `none`
 * @property {(ctx: RequestContext, input: any) => string} [scope] - the
 *   idempotency scope of a request (an installation, a principal — never a
 *   rotating token); default `''`; called before `ctx.idempotency` is set.
 *   `input` is the VALIDATED input (§7.7 validates before idempotency), so a
 *   pre-auth command whose only evidence of who is asking travels in its body
 *   can scope by that evidence instead of by a constant
 * @property {boolean} [partial] - allow missing handlers; a missing one answers 501 `JC2013`
 * @property {boolean} [head] - answer HEAD for GET operations by running the handler and dropping the body; default true
 * @property {'always' | 'never'} [validateOutput] - `'never'` is a declared downgrade, reported in `capabilities.validatedOutput`
 * @property {Record<string, import('./dispatch.js').TagResolver>} [preconditions]
 * @property {boolean | readonly string[]} [closedQuery] - refuse (`JC2006`) a
 *   query key no member declares and a member the query repeats with another
 *   value, where the default ignores the one and reads the last of the other
 *   (a repeat of the same value passes): `true` for every
 *   operation, a list of operation ids for those; default `false`
 *   - operation id → the CURRENT entity-tag resolver, making `If-Match`/
 *   `If-None-Match` a PRE-handler decision for that operation: a stale
 *   precondition refuses `JC2014` with zero handler invocations, a
 *   matching `If-None-Match` read answers 304 without computing the
 *   representation (docs/CONTRACT-FORMAT.md §7.5), an opaque operation's
 *   included; refused on a `subscribe` operation
 * @property {string | false} [wellKnown] - the path answering `describe()`; default `/.well-known/jaren-contract`; `false` disables
 * @property {(wire: WireErrorBody & { status: number }, ctx: RequestContext | null) => unknown} [errorBody]
 *   - projects the wire error record into the response body (a legacy
 *   shape, an extra `error` string); a throw or a non-JSON result falls
 *   back to the wire-error shape
 * @property {(error: unknown, ctx: RequestContext | null) => void} [onError]
 *   - observes `JC2008`/`JC2010` causes and ledger faults; the response never carries them
 * @property {Record<string, string | ((params: object) => string)>} [catalog]
 *   - a message catalog (templates or compiled renderers) consulted before the English one
 * @property {() => number} [now] - the clock stamped into ledger claims;
 *   default the runtime record's `now`, itself `Date.now` by default
 * @property {Partial<import('@jarenjs/core/runtime').Runtime>} [runtime]
 *   - the host's runtime record: its `uuid` generates the server trace
 *   and its `now` is the clock, each only where `trace` / `now` is absent
 * @property {{ replay?: { limit?: number, maxBytes?: number }, queue?: { events?: number, bytes?: number } }} [streamLimits]
 *   - the bounds of every SSE stream (docs/CONTRACT-FORMAT.md §18.1):
 *   a replay page asks for at most `replay.limit` emissions / `replay.
 *   maxBytes` patch bytes (default 256 / 1 MiB); the undelivered queue
 *   holds at most `queue.events` frames / `queue.bytes` SSE bytes
 *   (default 256 / 1 MiB) before the stream ends with `JC2096`; one
 *   frame larger than `queue.bytes` alone ends it with `JC2098`
 * @property {(meta: import('../host.js').IdentifyMeta) => unknown} [identify]
 *   - the host lifecycle's first hook (docs/CONTRACT-FORMAT.md §7.7):
 *   runs after the route resolved and before any byte of the body is
 *   read (unless `identifyBody`); answers a lease `{ host, release? }` — `host` is what `scope`
 *   and, without `acquire`, the handler see as `ctx.host` — or a
 *   declared failure (`meta.fail`); default `{ host: null }`
 * @property {boolean} [identifyBody] - read the request body BEFORE
 *   `identify` and hand it the exact bytes as `meta.body` (a request
 *   signature over the raw body is verified where the caller is
 *   identified): read once, under the operation's `maxBodyBytes` (`JC2003`
 *   before `identify` otherwise; a body that never arrives whole is
 *   `JC2005`), and the pipeline parses those same bytes. An opaque
 *   operation's upload is then buffered, not streamed. Default `false`:
 *   nothing is read before `identify` and `meta.body` is `null`
 * @property {(input: unknown, identity: RequestContext, enter: (lease: unknown) => Promise<unknown>) => unknown} [acquire]
 *   - the second hook: runs after the input validated and, on a claimed
 *   command, after the claim answered `new`; calls `enter({ host,
 *   release?, settlement? })` exactly once and answers what `enter`
 *   answers — a host that opens a transaction around `enter` commits it
 *   when `enter` resolves and rolls it back when it rejects; `settlement:
 *   { ledger, required: true }` records the claim through that ledger
 *   inside `enter`; default `enter({ host: identity.host })`
 */

/**
 * The frozen capabilities table of the http binding.
 * @typedef {Object} HttpCapabilities
 * @property {'http'} name
 * @property {true} status - statuses are carried
 * @property {true} headers - headers are carried
 * @property {true} media - non-JSON media is carried (opaque operations)
 * @property {boolean} head - HEAD is answered for GET operations
 * @property {true} etag - entity tags and conditionals are honored
 * @property {boolean} idempotency - a ledger is present
 * @property {boolean} validatedOutput - the output validator runs
 * @property {true} stream - subscribe operations stream as SSE (docs/CONTRACT-FORMAT.md §18.1)
 * @property {'signal'} cancel - cancellation reaches the handler as `ctx.signal`
 */

/**
 * The server binding.
 * @typedef {Object} HttpDispatcher
 * @property {(request: HttpRequest) => Promise<HttpResponse>} dispatch
 * @property {HttpCapabilities} capabilities
 * @property {Contract} contract
 * @property {() => any} describe
 * @property {() => void} close - ends every live SSE stream with an `end`
 *   event (`server-shutdown`) and releases its subscription; requests in
 *   flight are unaffected
 * @property {() => Promise<void>} drain - resolves once no request is in
 *   flight: every dispatch has answered — one whose client went away
 *   included, its handler having settled — and every lease handed to a
 *   streamed body or an SSE stream has been released. A request that
 *   starts before then is waited for too, and a live SSE stream holds it
 *   until it ends, so a host shutting down stops accepting requests,
 *   calls `close()`, then awaits `drain()` before it closes what the
 *   handlers use. Resolves at once when idle; never rejects
 */

/** Every option `serveHttp` reads — a CLOSED set (`JC1001`, nearest name). */
const HTTP_OPTIONS = Object.freeze(['partial', 'ledger', 'preconditions', 'validateOutput', 'head', 'wellKnown',
  'trace', 'scope', 'errorBody', 'onError', 'now', 'catalog', 'runtime', 'streamLimits', 'identify', 'acquire', 'identifyBody', 'closedQuery']);

/**
 * @param {string} code
 * @param {string} reason
 * @returns {ContractHostError}
 */
function host(code, reason) {
  return new ContractHostError(code, `serveHttp: ${reason}`);
}

/**
 * The header name of a header-located member: its name, lowercased.
 * @param {string} member
 * @returns {string}
 */
function headerNameOf(member) {
  return member.toLowerCase();
}

/**
 * The `closedQuery` option: `false` (absent), `true` for every operation,
 * or the set of the operation ids a list names — each an operation of the
 * contract, named once (`JC1001` otherwise).
 * @param {Contract} contract
 * @param {unknown} value
 * @returns {boolean | ReadonlySet<string>}
 */
function admitClosedQuery(contract, value) {
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  if (!Array.isArray(value)) throw host('JC1001', 'options.closedQuery must be a boolean or a list of operation ids');
  const ids = new Set();
  for (let i = 0; i < value.length; i++) {
    const id = value[i];
    if (typeof id !== 'string' || !Object.hasOwn(contract.operations, id)) {
      throw host('JC1001', `closedQuery names ${JSON.stringify(id)}, which is not an operation of the contract`);
    }
    if (ids.has(id)) throw host('JC1001', `closedQuery names '${id}' twice`);
    ids.add(id);
  }
  return ids;
}

/**
 * Prepare one operation for the pipeline.
 * @param {CompiledOperation} op
 * @param {Handler | null} handler
 * @param {import('./dispatch.js').TagResolver | null} tag
 * @param {boolean} closedQuery - refuse an undeclared query key, or a member repeated with another value
 * @returns {Route}
 */
function prepare(op, handler, tag, closedQuery) {
  const http = op.http;
  const input = op.input;
  const transport = input === null ? null : input.transport;
  /** @type {string[]} */
  const pathMembers = [];
  /** @type {Set<string>} */
  const queryMembers = new Set();
  /** @type {string[]} */
  const headerMembers = [];
  /** @type {string[]} */
  const headerNames = [];
  /** @type {boolean[]} */
  const headerArray = [];
  /** @type {Set<string>} */
  const nonBody = new Set();
  let hasBody = http.body !== null;
  if (transport !== null) {
    for (let i = 0; i < transport.members.path.length; i++) pathMembers.push(transport.members.path[i]);
    for (let i = 0; i < transport.members.query.length; i++) queryMembers.add(transport.members.query[i]);
    for (let i = 0; i < transport.members.header.length; i++) {
      const m = transport.members.header[i];
      headerMembers.push(m);
      headerNames.push(headerNameOf(m));
      headerArray.push(transport.members.repeated.includes(m));
    }
  }
  const members = Object.keys(http.in);
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    if (http.in[m] === 'body') hasBody = true;
    else nonBody.add(m);
  }
  const retryOn = new Set(op.policy.retry === null ? [] : op.policy.retry.on);
  return Object.freeze({
    op,
    handler,
    tag,
    raw: http.opaque,
    stream: op.kind === 'subscribe',
    maxBody: op.policy.limits.maxBodyBytes,
    media: http.media,
    hasBody,
    wholeBody: http.body,
    nonBody,
    pathMembers,
    queryMembers,
    queryJson: new Set(transport === null ? [] : transport.queryJson),
    closedQuery,
    headerMembers,
    headerNames,
    headerArray,
    normalize: transport === null ? null : transport.normalize,
    // an operation compiled through `@jarenjs/contract/core` carries no
    // coercion: the server builds it before the first request (`coerced`)
    coercion: transport === null || transport.normalize !== null ? null : transport.coercion,
    validateInput: input === null ? null : input.validate,
    validateOutput: op.output.validate,
    details: op.policy.errors.details,
    idempotency: op.policy.idempotency,
    retryOn,
    errors: op.errors,
    status: http.status,
  });
}

/**
 * Serve a compiled contract over HTTP: a dispatcher whose `dispatch`
 * routes, decodes, normalizes, validates, calls the handler, validates
 * the output, applies idempotency and entity-tag policy and answers with
 * the declared statuses and the wire-error body — a pure function over
 * plain request/response objects. Refuses host mistakes at construction
 * (`JC1001` handler table, `JC1002` missing handler, `JC1003` idempotency
 * without a ledger).
 *
 * @param {Contract} contract
 * @param {Record<string, Handler>} handlers - operation id → handler
 * @param {ServeHttpOptions} [options]
 * @returns {HttpDispatcher}
 * @example
 * const server = serveHttp(contract, {
 *   'catalog.load': async (input, ctx) => { ctx.etag('r42'); return catalog; },
 *   'product.save': (input, ctx) => saved ? product : ctx.fail('conflict', {}, { current }),
 * }, { ledger: createMemoryLedger() });
 * const response = await server.dispatch({ method: 'GET', url: '/api/catalog', headers: {}, body: null });
 */
export function serveHttp(contract, handlers, options = {}) {
  admitHandlers(contract, handlers, (reason) => host('JC1001', reason));
  if (!isPlainOptions(options)) throw host('JC1001', 'options must be a plain object');
  // a CLOSED set: a typo'd option used to vanish — `precondition` served
  // a stale If-Match with 200
  refuseUnknownMembers(options, HTTP_OPTIONS, (key, hint) => host('JC1001', `option '${key}' is not one serveHttp reads${hint}`));
  for (const name of ['partial', 'head', 'identifyBody']) {
    if (options[name] !== undefined && typeof options[name] !== 'boolean') {
      throw host('JC1001', `options.${name} must be a boolean`);
    }
  }
  const partial = options.partial === true;
  const ledger = options.ledger === undefined ? null : options.ledger;
  if (ledger !== null && (typeof ledger !== 'object' || typeof ledger.claim !== 'function'
    || typeof ledger.commit !== 'function' || typeof ledger.fail !== 'function' || typeof ledger.lookup !== 'function')) {
    throw host('JC1001', 'options.ledger must implement { claim, commit, fail, lookup }');
  }
  const preconditions = options.preconditions === undefined ? null : options.preconditions;
  if (preconditions !== null && (typeof preconditions !== 'object' || Array.isArray(preconditions))) {
    throw host('JC1001', 'options.preconditions must be an object of operation id → tag resolver');
  }
  if (preconditions !== null) {
    const ids = Object.keys(preconditions);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!Object.hasOwn(contract.operations, id)) {
        throw host('JC1001', `preconditions names '${id}', which is not an operation of the contract`);
      }
      if (typeof preconditions[id] !== 'function') {
        throw host('JC1001', `the tag resolver of '${id}' must be a function, got ${typeof preconditions[id]}`);
      }
      const op = contract.operations[id];
      if (op.kind === 'subscribe') {
        throw host('JC1001', `operation '${id}' is a subscribe — a stream has no single representation for a precondition to guard`);
      }
    }
  }
  const closedQuery = admitClosedQuery(contract, options.closedQuery);
  /** @type {Map<string, Route>} */
  const routes = new Map();
  for (let i = 0; i < contract.ids.length; i++) {
    const id = contract.ids[i];
    const op = contract.operations[id];
    const handler = Object.hasOwn(handlers, id) ? handlers[id] : null;
    if (handler === null && !partial) {
      throw host('JC1002', `operation '${id}' has no handler (pass { partial: true } to answer 501 for it)`);
    }
    if (op.policy.idempotency !== 'none' && ledger === null) {
      throw host('JC1003', `operation '${id}' declares policy.idempotency '${op.policy.idempotency}' and no ledger was given — this binding cannot carry idempotency without one`);
    }
    routes.set(id, prepare(op, handler, preconditions !== null && Object.hasOwn(preconditions, id) ? preconditions[id] : null,
      closedQuery === true || (closedQuery !== false && closedQuery.has(id))));
  }

  const validateOutput = admitServeOptions(options, ['trace', 'scope', 'errorBody', 'onError', 'now'], (reason) => host('JC1001', reason));
  const head = options.head === undefined ? true : options.head === true;
  const wellKnown = options.wellKnown === undefined ? WELL_KNOWN_PATH : options.wellKnown;
  if (wellKnown !== false && (typeof wellKnown !== 'string' || wellKnown.charCodeAt(0) !== 0x2F)) {
    throw host('JC1001', 'options.wellKnown must be an absolute path or false');
  }
  const runtime = resolveHostRuntime(options.runtime, host, 'JC1001');
  const streamLimits = resolveStreamLimits(options.streamLimits, (reason) => host('JC1001', reason));
  const lifecycle = resolveLifecycle(options, (reason) => host('JC1001', reason));

  /** @type {Server} */
  const server = {
    contract,
    routes,
    trace: options.trace === undefined ? runtime.uuid : options.trace,
    ledger,
    scope: options.scope === undefined ? () => '' : options.scope,
    head,
    validateOutput: validateOutput === 'always',
    wellKnown,
    errorBody: options.errorBody === undefined ? null : options.errorBody,
    onError: options.onError === undefined ? null : options.onError,
    catalog: options.catalog === undefined ? null : compileMessageCatalog(options.catalog),
    now: options.now === undefined ? runtime.now : options.now,
    described: { text: null },
    streams: new Set(),
    streamLimits,
    lifecycle,
    identifyBody: options.identifyBody === true,
    flight: createFlight(),
  };

  /** @type {HttpCapabilities} */
  const capabilities = Object.freeze({
    name: 'http',
    status: true,
    headers: true,
    media: true,
    head,
    etag: true,
    idempotency: ledger !== null,
    validatedOutput: server.validateOutput,
    stream: true,
    cancel: 'signal',
  });

  // the coercion of the operations compiled without it, built once, before the
  // first request, from a normalizer loaded only then: a server whose
  // contracts carry theirs, and a bundle that never serves, load none
  const uncoerced = [...routes].filter(([, route]) => route.coercion !== null);
  /** @type {Promise<void> | null} */
  let coercing = null;
  const coerced = () => (coercing ??= import('@jarenjs/validate/normalize/core').then(({ compileNormalizer }) => {
    for (const [id, route] of uncoerced) {
      const { schema, Validator } = /** @type {{ schema: any, Validator: any }} */ (route.coercion);
      routes.set(id, Object.freeze({ ...route, normalize: compileNormalizer(schema, { coerceTypes: true }, Validator), coercion: null }));
    }
  }));

  return Object.freeze({
    dispatch: uncoerced.length === 0 ? (request) => dispatch(server, request)
      : (request) => coerced().then(() => dispatch(server, request)),
    capabilities,
    contract,
    describe: () => contract.describe(),
    close: () => {
      // each stopper removes itself from the set as it ends
      for (const stop of [...server.streams]) stop('server-shutdown');
    },
    drain: () => server.flight.drained(),
  });
}
