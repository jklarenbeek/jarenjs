//@ts-check
/**
 * @file The request pipeline of the HTTP server binding: one plain
 * request object in, one plain response object out — route, decode,
 * assemble, normalize, validate, claim idempotency, decide a declared
 * precondition (the `preconditions` option: `If-Match`/`If-None-Match`
 * against the resolver's CURRENT tag, before the handler), call the
 * handler through one uniform promise boundary, validate the output,
 * apply the post-handler entity-tag conditionals, serialize, commit. Every failure a request
 * can cause is a coded response (docs/CONTRACT-FORMAT.md §7); the
 * function rejects only for a malformed request OBJECT (`JC1004`, an
 * adapter author's mistake) — never for request content and never for
 * what a handler returns or throws (the `tasks.js` posture: a hostile
 * value settles into `JC2008`/`JC2010`, it does not escape).
 *
 * The trust boundary: the contract, the handlers and the ledger are the
 * host's; the request is hostile. Only declared header members and the
 * protocol headers the binding itself needs are read; the input object
 * is assembled through `setObjectMember` from declared names only; a
 * body member that names a path/query/header member is ignored; nothing
 * a request sent is echoed into a message.
 */

import { isJsonObject, setObjectMember } from '@jarenjs/core/object';
import { toPromise, isThenable } from '@jarenjs/core/function';
import { createAwaitedSink } from '@jarenjs/core/async';
import { utf8ByteLength } from '@jarenjs/core/string';
import { canonicalSha256, JsonCanonicalizeError } from '@jarenjs/json/canonical';

import { ContractHostError, ContractFailure } from '../errors.js';
import { validateOperationInput, settleOperation, safeTrace, classifyDeclared } from '../pipeline.js';
import { identify as identifyHost, acquire as acquireHost, once, RollbackCarrier } from '../host.js';
import { publicDescription } from '../describe.js';
import {
  BodyLimitError, BodyEncodingError, isAsyncByteSource, normalizeBody, collectBytes, firstBytes, countingSource, onSettled, discard,
} from './body.js';
import {
  isSubscriptionLike, runSubscription, streamErrorCode, STREAM_ERRORS, STREAM_MEDIA, HEARTBEAT_LINE, encodeStreamEvent,
} from '../stream/server.js';
import { timerMs } from '../timer.js';
import {
  HTTP_ERRORS, JSON_CONTENT_TYPE, JSON_MEDIA, isFieldValue,
  renderMessage, declaredMessage, headerValue, contentLength, mediaMatches, exceedsBytes,
  entityTagMatches, formatEntityTag, decodeQuery, closedQueryViolations, projectValidationDetails, errorResponse, verdict,
} from './wire.js';

/**
 * @typedef {import('./wire.js').HttpRequest} HttpRequest
 * @typedef {import('./wire.js').HttpResponse} HttpResponse
 * @typedef {import('./wire.js').Catalog} Catalog
 * @typedef {import('../compile.js').CompiledOperation} CompiledOperation
 * @typedef {import('../compile.js').CompiledErrorDecl} CompiledErrorDecl
 * @typedef {import('../errors.js').ContractFailureValue} ContractFailureValue
 * @typedef {import('../pipeline.js').OperationResult} OperationResult
 * @typedef {import('../ledger.js').Ledger} Ledger
 */

/**
 * The per-request context a handler receives — frozen. `params` are the
 * raw decoded path strings; `headers` carries the declared header members
 * (by header name) plus `if-match`/`if-none-match` when present; `body`
 * is the raw request body for an OPAQUE operation — text, bytes, or a
 * pull source of chunks that never yields a byte past
 * `policy.limits.maxBodyBytes` (the chunk that would cross it throws a
 * `BodyLimitError` to the puller instead; let it propagate and the
 * response is `JC2003`) — and `null` for a JSON one (whose body was
 * decoded into the input). `fail` makes a declared
 * failure by code; `etag` arms the entity-tag path; `status` overrides
 * the success status (2xx only — `JC1006` otherwise, a host error the
 * handler boundary settles into `JC2008` and reports through `onError`).
 * @typedef {Object} RequestContext
 * @property {CompiledOperation} op
 * @property {string} trace
 * @property {'http'} carrier - the binding this context comes from
 * @property {any} host - the identity's host until `acquire` entered; the acquired host in the handler's context (§7.7) — `any`, so a table typed by the projection's `HandlerContext<Host>` is a `Handler`
 * @property {string} method
 * @property {string} path
 * @property {Readonly<Record<string, string>>} params
 * @property {Readonly<Record<string, string>>} headers
 * @property {string | Uint8Array | AsyncIterable<Uint8Array> | null} body
 * @property {AbortSignal | null} signal
 * @property {Readonly<{ key: string, scope: string }> | null} idempotency
 * @property {(code: string, params?: Record<string, unknown>, details?: unknown, options?: { retryable?: boolean, retryAfterMs?: number }) => ContractFailureValue} fail
 * @property {(tag: string, options?: { strong?: boolean }) => void} etag
 * @property {(status: number) => void} status
 * @property {(name: string, value: string) => void} header - arm a response
 *   header the handler owns; it is part of the response the ledger records,
 *   so a replay carries it too. `set-cookie` appends, every other name
 *   replaces, and a header the binding derives is refused (`JC1006`)
 */

/**
 * A handler of a JSON operation: the reassembled, validated input (or
 * `null` when the operation declares none) and the context; returns the
 * output value, a promise of it, or a declared failure. An opaque
 * operation's handler is raw: it returns `{ status, headers?, body? }`
 * and reads the bytes from `ctx.body`; its `input` is the decoded,
 * validated transport members — they are always its whole input, since
 * the compiler refuses a body-located member on an opaque operation
 * (`JC0017`).
 * @typedef {(input: any, ctx: RequestContext) => unknown} Handler
 */

/**
 * The raw response of an opaque operation's handler: `status` is a final
 * status, 200–599 (a 1xx is `JC2010`); `body` may be text,
 * bytes, a pull source of chunks (an async iterable, or a Web
 * `ReadableStream` — normalized, never collected), or none.
 * @typedef {{ status: number, headers?: Record<string, string | readonly string[]>, body?: string | Uint8Array | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null }} RawResponse
 */

/**
 * The CURRENT entity-tag resolver of the `preconditions` option
 * (docs/CONTRACT-FORMAT.md §7.5): called with the operation's validated
 * input and the frozen context BEFORE the handler, it answers the tag of
 * the current representation — a plain string is a STRONG tag (the
 * asymmetry with `ctx.etag`, whose bare form is weak, is deliberate:
 * `If-Match` needs strong comparison to mean anything), `{ tag, strong }`
 * spells it out, `null` means "no current representation" (`If-Match`,
 * `*` included, fails on it; `If-None-Match`, `*` included, passes — the
 * create-guard). A throw, a rejection or any other shape is the host's
 * fault (`JC2008`).
 * @typedef {(input: any, ctx: RequestContext) => string | { tag: string, strong?: boolean } | null | Promise<string | { tag: string, strong?: boolean } | null>} TagResolver
 */

/**
 * One operation as `serveHttp` prepared it: everything the pipeline
 * reads per request, decided once.
 * @typedef {Object} Route
 * @property {CompiledOperation} op
 * @property {Handler | null} handler - `null` on a partial server
 * @property {TagResolver | null} tag - the pre-handler resolver of the
 *   `preconditions` option; `null` = conditionals stay post-handler
 * @property {boolean} raw - opaque: the handler is raw
 * @property {boolean} stream - a subscribe operation: the handler answers a subscription
 * @property {number} maxBody
 * @property {string} media
 * @property {boolean} hasBody - any body-located member, or a whole-body member
 * @property {string | null} wholeBody
 * @property {ReadonlySet<string>} nonBody - path/query/header member names, never taken from the body
 * @property {readonly string[]} pathMembers
 * @property {ReadonlySet<string>} queryMembers
 * @property {ReadonlySet<string>} queryJson - JSON-encoded query members
 * @property {boolean} closedQuery - refuse an undeclared query key, or a member repeated with another value (`JC2006`)
 * @property {readonly string[]} headerMembers - member names
 * @property {readonly string[]} headerNames - the lowercase header of each
 * @property {readonly boolean[]} headerArray - array-typed, per header member
 * @property {((value: any) => any) | null} normalize
 * @property {{ schema: any, Validator: any } | null} coercion - an operation compiled without its HTTP coercion: what the server builds it from before the first request
 * @property {((value: unknown) => any) | null} validateInput
 * @property {(value: unknown) => any} validateOutput
 * @property {'none' | 'paths' | 'full'} details
 * @property {'none' | 'optional' | 'required'} idempotency
 * @property {ReadonlySet<string>} retryOn
 * @property {Readonly<Record<string, CompiledErrorDecl>>} errors
 * @property {number} status
 */

/**
 * The server as `serveHttp` built it — the pipeline's configuration.
 * @typedef {Object} Server
 * @property {import('../compile.js').Contract} contract
 * @property {ReadonlyMap<string, Route>} routes
 * @property {() => string} trace
 * @property {Ledger | null} ledger
 * @property {(ctx: RequestContext) => string} scope
 * @property {boolean} head
 * @property {boolean} validateOutput
 * @property {string | false} wellKnown
 * @property {((wire: any, ctx: RequestContext | null) => unknown) | null} errorBody
 * @property {((error: unknown, ctx: RequestContext | null) => void) | null} onError
 * @property {Catalog | null} catalog
 * @property {() => number} now
 * @property {{ text: string | null }} described - the memoized well-known body
 * @property {Set<(reason: string | null) => void>} streams - the live SSE
 *   streams' stoppers; the dispatcher's `close()` ends them all
 * @property {import('../host.js').Flight} flight - the holds of the
 *   requests in flight (a dispatch until it settles, a lease lifetime until
 *   its releases ran) and the drains waiting for none
 * @property {import('../stream/server.js').StreamLimits} streamLimits - the bounds of every SSE stream
 * @property {import('../host.js').Lifecycle} lifecycle - the host lifecycle hooks (§7.7)
 * @property {boolean} identifyBody - the body is read before `identify` and handed to it as `meta.body`
 */

/**
 * The lifetime of one request's leases: the identity's release, the
 * acquired lease's release once entered, and whether the releases were
 * handed to a body or a stream (`deferred`) rather than run before the
 * response is exposed. Each release runs at most once, acquired before
 * identity; `free` lets go of the lifetime's hold on the server's flight
 * once both ran, and `releasing` counts the release passes still running
 * (a refused answer's discarded body and its exposure may both release).
 * @typedef {{ op: string, trace: string, identity: () => Promise<boolean>, acquired: (() => Promise<boolean>) | null, deferred: boolean, free: () => void, releasing: number }} Life
 */

/** The strict decoder of a JSON body given as bytes. */
const utf8 = new TextDecoder('utf-8', { fatal: true });
/** The encoder of a text body handed to `identify` as bytes. */
const utf8Encoder = new TextEncoder();

/** The frozen empty header table of a request without declared headers. */
const NO_HEADERS = Object.freeze({});

/** The statuses that carry no content (RFC 9110 §15.3.5, §15.3.6, §15.4.5). */
const NO_CONTENT = new Set([204, 205, 304]);

/**
 * The subscription behind each SSE answer the adapter has not yet
 * streamed: an answer refused after `enter` settled closes it here,
 * since no runner ever will.
 * @type {WeakMap<object, import('../stream/server.js').SubscriptionLike>}
 */
const STRANDED = new WeakMap();

/** The valid shape of a request object — `JC1004` otherwise. */
const REQUEST_SHAPE = 'a request is { method: string, url: string, headers: object, body: string | Uint8Array | AsyncIterable<Uint8Array> | ReadableStream | null }';

//#region the boundary

/**
 * The one entry point. Validates the request object (a malformed one is
 * `JC1004`, rejected — the adapter's mistake), then runs the pipeline and
 * lifts its result into a promise. Total for request content: every
 * request-caused failure resolves to a response.
 * @param {Server} server
 * @param {HttpRequest} request
 * @returns {Promise<HttpResponse>}
 */
export function dispatch(server, request) {
  const shapeError = requestShapeError(request);
  if (shapeError !== null) return Promise.reject(shapeError);
  // the request is in flight until its answer settles, whether or not
  // anyone still waits for it (a client that left keeps its handler running)
  const free = server.flight.hold();
  let result;
  try {
    result = run(server, request);
  }
  catch (err) {
    free();
    return Promise.resolve(lastResort(server, err));
  }
  // every request-caused failure has already become a response; what
  // reaches this catch is a defect of the binding itself, and even that
  // must not surface as a rejection on a server
  return toPromise(result).then(undefined, (err) => lastResort(server, err)).finally(free);
}

/**
 * The binding's own defect as a `JC2008` with a fresh trace — reported to
 * the host observer, never a rejection.
 * @param {Server} server
 * @param {unknown} err
 * @returns {HttpResponse}
 */
function lastResort(server, err) {
  observe(server, err, null);
  return refuse(server, 'JC2008', makeTrace(server), { op: '' }, undefined, null, null);
}

/**
 * @param {unknown} request
 * @returns {ContractHostError | null}
 */
function requestShapeError(request) {
  if (request === null || typeof request !== 'object') {
    return new ContractHostError('JC1004', `dispatch: ${REQUEST_SHAPE}; got ${request === null ? 'null' : typeof request}`);
  }
  const r = /** @type {any} */ (request);
  if (typeof r.method !== 'string') return new ContractHostError('JC1004', `dispatch: request.method must be a string; ${REQUEST_SHAPE}`);
  if (typeof r.url !== 'string') return new ContractHostError('JC1004', `dispatch: request.url must be a string; ${REQUEST_SHAPE}`);
  if (r.headers === null || typeof r.headers !== 'object') {
    return new ContractHostError('JC1004', `dispatch: request.headers must be an object of lowercase names; ${REQUEST_SHAPE}`);
  }
  if (normalizeBody(r.body) === undefined) {
    return new ContractHostError('JC1004', `dispatch: request.body must be a string, a Uint8Array, an async iterable of Uint8Array chunks, a ReadableStream or null; ${REQUEST_SHAPE}`);
  }
  return null;
}

//#endregion

//#region helpers

/**
 * A server trace id.
 * @param {Server} server
 * @returns {string}
 */
function makeTrace(server) {
  return safeTrace(server.trace);
}

/**
 * Report a server-side fault to the host observer. TOTAL.
 * @param {Server} server
 * @param {unknown} error
 * @param {RequestContext | null} ctx
 */
function observe(server, error, ctx) {
  if (server.onError === null) return;
  try {
    server.onError(error, ctx);
  }
  catch {
    // an observer that throws never reaches the response
  }
}

/**
 * A taxonomy response: status/msgid/retryable from the row, message from
 * the catalog. `params` are trusted (op ids, limits, method lists).
 * @param {Server} server
 * @param {keyof typeof HTTP_ERRORS} code
 * @param {string} trace
 * @param {Record<string, unknown>} params
 * @param {unknown} details
 * @param {Readonly<Record<string, string>> | null} extraHeaders
 * @param {RequestContext | null} ctx
 * @param {boolean} [retryable] - overrides the row
 * @returns {HttpResponse}
 */
function refuse(server, code, trace, params, details, extraHeaders, ctx, retryable) {
  const row = HTTP_ERRORS[code];
  return errorResponse(row.status, code, renderMessage(server.catalog, row.msgid, params), trace,
    details, retryable === undefined ? row.retryable : retryable, extraHeaders, server.errorBody, ctx);
}

/**
 * Whether a routed segment decodes to `.` or `..`. Such a path is refused
 * before it is matched (`JC2011`), so a raw path — what the node adapter
 * passes — never binds `..` as a value. A WHATWG `Request` resolves dot
 * segments (`%2e%2e` included) before any handler sees it, so behind the
 * fetch adapter the platform has already folded such a path into the one
 * it names; the client refuses a `.` or `..` value before it sends
 * (`JC2050`), which is what keeps a caller from reaching another operation.
 * @param {string} path
 * @returns {boolean}
 */
function hasDotSegment(path) {
  if (path.indexOf('.') === -1 && path.indexOf('%') === -1) return false;
  const segments = path.split('/');
  for (let i = 0; i < segments.length; i++) {
    const raw = segments[i];
    if (raw.length === 0 || raw.length > 6) continue;
    let text;
    try {
      text = decodeURIComponent(raw);
    }
    catch {
      continue;
    }
    if (text === '.' || text === '..') return true;
  }
  return false;
}

/**
 * Whether a path decodes at all — the miss classifier: a `null` match
 * with an undecodable path is `JC2011`, not a 404.
 * @param {string} path
 * @returns {boolean}
 */
function decodable(path) {
  try {
    decodeURIComponent(path);
    return true;
  }
  catch {
    return false;
  }
}

/**
 * Whether the request may carry a non-empty body, as far as it is known
 * before a byte is pulled: text and bytes by their length; a pull source
 * by its declared length — `content-length: 0` is none, whatever the
 * adapter handed over — and otherwise as content, which a JSON
 * operation's first pull confirms or refutes (`firstBytes`).
 * @param {string | Uint8Array | AsyncIterable<Uint8Array> | null} body
 * @param {number} declared - the declared `content-length`, `-1` when absent
 * @returns {boolean}
 */
function hasContent(body, declared) {
  if (body === null) return false;
  if (typeof body === 'string') return body.length > 0;
  if (body instanceof Uint8Array) return body.byteLength > 0;
  return declared !== 0;
}

/**
 * Whether a `content-encoding` names a coding other than `identity` (RFC
 * 9110 §8.4: a list, case-insensitive; empty members are no coding).
 * @param {string | undefined} field
 * @returns {boolean}
 */
function coded(field) {
  if (field === undefined) return false;
  const codings = field.split(',');
  for (let i = 0; i < codings.length; i++) {
    const coding = codings[i].trim().toLowerCase();
    if (coding.length > 0 && coding !== 'identity') return true;
  }
  return false;
}

/**
 * Whether a handler's failure is the peer's cancellation: the request's
 * signal aborted, and the failure is its reason (what `readBody` and a
 * handler honouring `ctx.signal` reject with).
 * @param {RequestContext | null} ctx
 * @param {unknown} cause
 * @returns {boolean}
 */
function cancelledBy(ctx, cause) {
  return ctx !== null && ctx.signal !== null && ctx.signal.aborted && cause === ctx.signal.reason;
}

/**
 * The AbortSignal of a request, when the adapter supplied one.
 * @param {HttpRequest} request
 * @returns {AbortSignal | null}
 */
function signalOf(request) {
  const s = /** @type {any} */ (request).signal;
  return s !== null && typeof s === 'object' && typeof s.aborted === 'boolean' && typeof s.addEventListener === 'function'
    ? /** @type {AbortSignal} */ (s)
    : null;
}

//#endregion

//#region the pipeline

/**
 * Per-request mutable state: what the context's `etag`/`status` armed,
 * and how the settlement classified — `outcome` 0 success, 1 declared
 * failure (with `retryable`), 2 server fault (a pre-handler `JC2014`, or
 * a claimed command's pre-handler 304, among them: nothing ran, the
 * claim is released retryable), 3 a
 * POST-handler precondition failure (the handler already ran and may
 * have mutated: the claim is recorded non-retryable with its 412) —
 * which is what the ledger needs to commit, record or release the
 * claim. `decided` is set by a `preconditions` resolver that already
 * evaluated the conditionals; the post-handler comparison then stands
 * down.
 * `settled` is set by a required settlement (§7.7) that recorded the
 * claim inside `enter`; the root ledger then stands down. `receipt` is
 * what a success commits in place of the answer: a POST-handler 304
 * under a key answers 304 and records the success it stood for, so a
 * replay carries the command's answer, never a bodyless 304 (§7.6).
 * @typedef {{ etag: string | null, strong: boolean, status: number, outcome: number, retryable: boolean, decided: boolean, settled: boolean, headers: Map<string, string | string[]> | null, receipt: HttpResponse | null }} Armed
 */

/**
 * The response headers the BINDING owns: the wire facts it derives from
 * the operation and the request, which a handler must not contradict.
 * `ctx.header` refuses them (`JC1006`) rather than letting a handler
 * set a value the binding then overwrites.
 */
const BINDING_HEADERS = new Set([
  'content-type', 'content-length', 'transfer-encoding', 'connection',
  'etag', 'x-jaren-trace',
]);

/** An HTTP field name: RFC 9110's token, compared lowercase. */
const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;

/**
 * Write what `ctx.header` armed into an assembled response's header
 * table. The binding's own names were refused when they were armed, so
 * nothing here overwrites a wire fact.
 * @param {Record<string, string | string[]>} headers
 * @param {Armed} armed
 */
function applyArmedHeaders(headers, armed) {
  if (armed.headers === null) return;
  for (const [name, value] of armed.headers) headers[name] = value;
}

/**
 * The pipeline up to the handler: synchronous; returns a response for
 * every early refusal, otherwise the promise the handler boundary opens.
 * @param {Server} server
 * @param {HttpRequest} request
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function run(server, request) {
  const trace = makeTrace(server);
  const method = request.method;
  const url = request.url;
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q + 1);
  const headers = request.headers;
  const body = /** @type {import('./body.js').Body} */ (normalizeBody(request.body));

  // ——— 2. route ———
  if (hasDotSegment(path)) return refuse(server, 'JC2011', trace, {}, undefined, null, null);
  let hit = server.contract.match(method, path);
  let isHead = false;
  if (hit === null && method === 'HEAD' && server.head) {
    const get = server.contract.match('GET', path);
    // HEAD is a READ's answer without its body. A command bound to GET is
    // never executed — nor its idempotency claim settled — from a HEAD: a
    // link scanner's HEAD must not redeem a magic link, and a bodyless
    // settlement would replay as a response without its body
    if (get !== null && get.op.kind !== 'read') {
      // the methods the path serves — HEAD is not one of them
      const allow = server.contract.allowed(path).join(', ');
      return refuse(server, 'JC2002', trace, { allow }, undefined, { allow }, null);
    }
    hit = get;
    isHead = hit !== null;
  }
  // a declared HEAD operation (a read: compile refuses a HEAD command)
  // answers like the fallback — headers, no body
  else if (hit !== null && method === 'HEAD') isHead = true;
  if (hit === null) {
    if (path.indexOf('%') !== -1 && !decodable(path)) return refuse(server, 'JC2011', trace, {}, undefined, null, null);
    if (server.wellKnown !== false && path === server.wellKnown) return wellKnown(server, method, trace);
    const allowed = server.contract.allowed(path);
    if (allowed.length > 0) {
      if (server.head && allowed.includes('GET') && !allowed.includes('HEAD')
        && server.contract.match('GET', path)?.op.kind === 'read') {
        allowed.push('HEAD');
        allowed.sort();
      }
      const allow = allowed.join(', ');
      return refuse(server, 'JC2002', trace, { allow }, undefined, { allow }, null);
    }
    return refuse(server, 'JC2001', trace, {}, undefined, null, null);
  }
  const route = /** @type {Route} */ (server.routes.get(hit.op.id));
  const op = route.op;
  if (route.handler === null) return refuse(server, 'JC2013', trace, { op: op.id }, undefined, null, null);

  // ——— 3. identify: the host's first look at the request — the
  // operation, the trace, the signal and the transport facts, never a
  // parsed input (§7.7); before any byte of the body is read unless the
  // host asked for the exact bytes (identifyBody) ———
  if (server.identifyBody) {
    return bodyBeforeIdentity(server, route, trace, headers, body, signalOf(request)).then((read) => (read instanceof Uint8Array
      ? identifyThen(server, request, route, trace, hit, isHead, method, path, query, headers, read.byteLength === 0 ? null : read, read)
      : read));
  }
  return identifyThen(server, request, route, trace, hit, isHead, method, path, query, headers, body, null);
}

/**
 * Read the whole request body for `identify` under the operation's
 * limit, exactly as the pipeline would bound it: the declared length
 * first, then the bytes — a string as its UTF-8 encoding, a source
 * drained once and never past the limit. Answers the bytes (empty for
 * none) or the refusal: `JC2003` over the limit, `JC2005` for a body
 * that never arrived whole.
 * @param {Server} server
 * @param {Route} route
 * @param {string} trace
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {import('./body.js').Body} body
 * @param {AbortSignal | null} signal
 * @returns {Promise<Uint8Array | HttpResponse>}
 */
function bodyBeforeIdentity(server, route, trace, headers, body, signal) {
  const op = route.op;
  const tooLarge = () => refuse(server, 'JC2003', trace, { op: op.id, limit: route.maxBody }, undefined, null, null);
  if (contentLength(headers) > route.maxBody) return Promise.resolve(tooLarge());
  if (body === null) return Promise.resolve(new Uint8Array(0));
  if (!isAsyncByteSource(body)) {
    const bytes = typeof body === 'string' ? utf8Encoder.encode(body) : /** @type {Uint8Array} */ (body);
    return Promise.resolve(bytes.byteLength > route.maxBody ? tooLarge() : bytes);
  }
  return collectBytes(/** @type {AsyncIterable<Uint8Array>} */ (body), route.maxBody, signal).then((collected) => {
    if (collected.ok) return collected.bytes;
    return collected.kind === 'limit' ? tooLarge() : refuse(server, 'JC2005', trace, { op: op.id }, undefined, null, null);
  });
}

/**
 * Run `identify` and, on a lease, the pipeline after it.
 * @param {Server} server
 * @param {HttpRequest} request
 * @param {Route} route
 * @param {string} trace
 * @param {{ params: Record<string, string> }} hit
 * @param {boolean} isHead
 * @param {string} method
 * @param {string} path
 * @param {string} query
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {import('./body.js').Body} body - what the pipeline reads: the request's body, or the bytes read for identify
 * @param {Uint8Array | null} exact - the bytes `identify` sees as `meta.body`; `null` when the host did not ask
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function identifyThen(server, request, route, trace, hit, isHead, method, path, query, headers, body, exact) {
  const op = route.op;
  const seed = /** @type {any} */ (request).request;
  const meta = Object.freeze({ op, trace, signal: signalOf(request), carrier: /** @type {const} */ ('http'), method, path,
    url: request.url, headers, body: exact, request: seed === undefined ? null : seed, fail: ContractFailure });
  const identified = identifyHost(server.lifecycle, meta);
  /** @param {ReturnType<typeof identifyHost> extends Promise<infer A> ? A : never} answer */
  const identifiedAs = (answer) => {
    if (answer.kind === 'fault') {
      observe(server, answer.cause, null);
      return refuse(server, 'JC2008', trace, { op: op.id }, undefined, null, null);
    }
    if (answer.kind === 'failure') return hookFailure(server, route, null, answer.failure, trace, freshArmed());
    /** @type {Life} */
    const life = { op: op.id, trace, identity: once(answer.lease.release, (err) => observe(server, err, null)), acquired: null, deferred: false,
      free: server.flight.hold(), releasing: 0 };
    return exposeWith(server, life, () => afterIdentity(server, request, route, trace, hit, isHead, method, path, query, headers, body, life, answer.lease.host));
  };
  return isThenable(identified) ? /** @type {Promise<any>} */ (identified).then(identifiedAs) : identifiedAs(/** @type {any} */ (identified));
}

/** A fresh per-request state record. @returns {Armed} */
function freshArmed() {
  return { etag: null, strong: false, status: 0, outcome: 0, retryable: false, decided: false, settled: false, headers: null, receipt: null };
}

/**
 * Run the pipeline after identity and expose its response: the leases
 * are released (acquired, then identity) before the response is
 * exposed — unless the response handed them to its body or stream — and
 * a release that fails before exposure is the host's fault (`JC2008`,
 * the cause observed); one that fails after exposure is observed only.
 * A defect of the pipeline itself still releases before it reaches the
 * last resort.
 * @param {Server} server
 * @param {Life} life
 * @param {() => HttpResponse | Promise<HttpResponse>} produce
 * @returns {Promise<HttpResponse>}
 */
function exposeWith(server, life, produce) {
  let out;
  try {
    out = produce();
  }
  catch (err) {
    out = Promise.reject(err);
  }
  return toPromise(out).then(
    (response) => (life.deferred ? response : releaseLife(life).then((clean) =>
      (clean ? response : refuse(server, 'JC2008', life.trace, { op: life.op }, undefined, null, null)))),
    (err) => releaseLife(life).then(() => { throw err; }));
}

/**
 * Release a request's leases in order — acquired, then identity — each
 * at most once; answers whether every release was clean. The lifetime's
 * hold on the server's flight goes when no release pass is still running:
 * a second pass answers at once for a release already begun, so it alone
 * must not let the hold go while the first still runs.
 * @param {Life} life
 * @returns {Promise<boolean>}
 */
function releaseLife(life) {
  life.releasing++;
  const acquired = life.acquired === null ? Promise.resolve(true) : life.acquired();
  return acquired.then((a) => life.identity().then((b) => {
    life.releasing--;
    if (life.releasing === 0) life.free();
    return a && b;
  }));
}

/**
 * Hand the releases to a pull-source body: they run once when the body
 * reaches EOF, throws, or is cancelled by the consumer (a HEAD's
 * discard included) — after the headers went out, so a failing release
 * is observed, never answered.
 * @param {Server} server
 * @param {Life} life
 * @param {HttpResponse} response
 * @returns {HttpResponse}
 */
function deferToBody(server, life, response) {
  if (life.deferred) return response;
  const body = response.body;
  if (!isAsyncByteSource(body)) return response;
  life.deferred = true;
  return { ...response, body: onSettled(body, () => releaseLife(life).then(() => undefined)) };
}

/**
 * A declared failure a host hook answered: classified against the
 * operation like a handler's (an undeclared code or bad details is the
 * host's fault), rendered as the declared response.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext | null} ctx
 * @param {import('../errors.js').ContractFailureValue} failure
 * @param {string} trace
 * @param {Armed} armed
 * @returns {HttpResponse}
 */
function hookFailure(server, route, ctx, failure, trace, armed) {
  const result = classifyDeclared(route, failure);
  if (result.kind === 'failure') return declaredFailure(server, route, ctx, result, trace, armed);
  if (result.cause !== undefined) observe(server, result.cause, ctx);
  armed.outcome = 2;
  return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
}

/**
 * The handler's context: the identity context with the acquired host,
 * frozen. The host value itself is the host's and is not deep-frozen.
 * @param {RequestContext} ctx
 * @param {unknown} host
 * @returns {RequestContext}
 */
function handlerContext(ctx, host) {
  return Object.freeze({ ...ctx, host });
}

/**
 * Run `acquire` around a continuation and settle its answer: a lease
 * entered is the continuation's response; a declared failure is
 * rendered; a fault is the host's (`JC2008`, observed) — a hook that
 * rejects after the continuation settled among them: the transaction it
 * opened around `enter` did not commit (a commit that failed), so nothing
 * the continuation answered stands. What that answer held is released,
 * the claim is freed retryable (a receipt recorded inside `enter` rolled
 * back with the transaction), and the fault is the answer. The
 * acquired release is registered on the lifetime as the lease enters.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx - the identity context (frozen)
 * @param {unknown} input
 * @param {string} trace
 * @param {Armed} armed
 * @param {Life} life
 * @param {(lease: import('../host.js').Lease, hctx: RequestContext) => HttpResponse | Promise<HttpResponse>} enter
 * @returns {Promise<HttpResponse>}
 */
function acquireAround(server, route, ctx, input, trace, armed, life, enter) {
  return acquireHost(server.lifecycle, input, ctx, (lease) => {
    const hctx = handlerContext(ctx, lease.host);
    life.acquired = once(lease.release, (err) => observe(server, err, hctx));
    return enter(lease, hctx);
  }).then((out) => {
    if (out.kind === 'fault') {
      observe(server, out.cause, ctx);
      armed.outcome = 2;
      return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
    }
    if (out.kind === 'failure') return hookFailure(server, route, ctx, out.failure, trace, armed);
    if (out.afterFault !== undefined) {
      observe(server, out.afterFault, ctx);
      abandon(server, life, out.result, ctx);
      armed.outcome = 2;
      armed.settled = false;
      return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
    }
    return /** @type {HttpResponse} */ (out.result);
  });
}

/**
 * Release what an answer holds that will never be exposed — the one
 * `enter` settled with, refused after it: a pull-source body is
 * discarded (which runs the releases hung on it), and the subscription
 * behind an SSE answer no adapter will stream is closed (a close that
 * throws or rejects is observed). The lifetime's releases then run before
 * the refusal is exposed, as for any refusal.
 * @param {Server} server
 * @param {Life} life
 * @param {unknown} answer
 * @param {RequestContext} ctx
 */
function abandon(server, life, answer, ctx) {
  const response = /** @type {HttpResponse} */ (answer);
  if (isAsyncByteSource(response.body)) void discard(response.body);
  const sub = STRANDED.get(response);
  if (sub !== undefined) void Promise.resolve().then(() => sub.close()).then(undefined, (err) => observe(server, err, ctx));
  life.deferred = false;
}

/**
 * The pipeline after identity: the body limit, the transport members,
 * the context, then the opaque branch or the parse. Every early refusal
 * returns a response; the lifetime's releases run at exposure.
 * @param {Server} server
 * @param {HttpRequest} request
 * @param {Route} route
 * @param {string} trace
 * @param {{ params: Record<string, string> }} hit
 * @param {boolean} isHead
 * @param {string} method
 * @param {string} path
 * @param {string} query
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {import('./body.js').Body} body
 * @param {Life} life
 * @param {unknown} identityHost
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function afterIdentity(server, request, route, trace, hit, isHead, method, path, query, headers, body, life, identityHost) {
  const op = route.op;

  // ——— 4. the body limit: by declaration before the read, by length after ———
  const declared = contentLength(headers);
  if (declared > route.maxBody) return refuse(server, 'JC2003', trace, { op: op.id, limit: route.maxBody }, undefined, null, null);
  const content = hasContent(body, declared);
  const sourced = isAsyncByteSource(body);
  if (content && !sourced && exceedsBytes(/** @type {string | Uint8Array} */ (body), route.maxBody)) {
    return refuse(server, 'JC2003', trace, { op: op.id, limit: route.maxBody }, undefined, null, null);
  }

  // ——— 7a. the transport members: path, query, header ———
  const params = Object.freeze(hit.params);
  /** @type {Record<string, unknown>} */
  const input = {};
  for (let i = 0; i < route.pathMembers.length; i++) {
    const m = route.pathMembers[i];
    setObjectMember(input, m, params[m]);
  }
  if (!decodeQuery(query, route.queryMembers, input, route.queryJson)) {
    return refuse(server, 'JC2012', trace, {}, undefined, null, null);
  }
  if (route.closedQuery) {
    // the closed query: a key no member declares, or a member sent again with another value,
    // is refused where the open query ignores it or reads the last one
    const violations = closedQueryViolations(query, route.queryMembers);
    if (violations.length > 0) {
      return refuse(server, 'JC2006', trace, { op: op.id }, projectValidationDetails(route.details, violations), null, null);
    }
  }
  /** @type {Record<string, string>} */
  let ctxHeaders = NO_HEADERS;
  if (route.headerMembers.length > 0) {
    ctxHeaders = {};
    for (let i = 0; i < route.headerMembers.length; i++) {
      const name = route.headerNames[i];
      // an own field only: `constructor` is not a header the request sent
      const raw = Object.hasOwn(headers, name) ? headers[name] : undefined;
      if (raw === undefined) continue;
      const m = route.headerMembers[i];
      if (route.headerArray[i]) {
        // repeated field lines are ONE field, joined with ", " (RFC 9110
        // §5.3): each line is split exactly as a single line is, so the
        // node adapter's distinct lines and the fetch adapter's combined
        // line read as the same list
        const lines = typeof raw === 'string' ? [raw] : raw;
        if (!Array.isArray(lines)) return refuse(server, 'JC2015', trace, { op: op.id, header: m }, undefined, null, null);
        /** @type {string[]} */
        const list = [];
        for (let k = 0; k < lines.length; k++) {
          const line = lines[k];
          if (typeof line !== 'string') return refuse(server, 'JC2015', trace, { op: op.id, header: m }, undefined, null, null);
          const parts = line.split(',');
          for (let j = 0; j < parts.length; j++) {
            const part = parts[j].trim();
            if (part.length > 0) list.push(part);
          }
        }
        setObjectMember(input, m, list);
        setObjectMember(ctxHeaders, name, list.join(', '));
      }
      else {
        let value;
        if (typeof raw === 'string') value = raw;
        else if (Array.isArray(raw) && raw.length === 1 && typeof raw[0] === 'string') value = raw[0];
        else return refuse(server, 'JC2015', trace, { op: op.id, header: m }, undefined, null, null);
        setObjectMember(input, m, value);
        setObjectMember(ctxHeaders, name, value);
      }
    }
  }
  const ifMatch = headerValue(headers, 'if-match');
  const ifNoneMatch = headerValue(headers, 'if-none-match');
  if (ifMatch !== undefined || ifNoneMatch !== undefined) {
    if (ctxHeaders === NO_HEADERS) ctxHeaders = {};
    if (ifMatch !== undefined) ctxHeaders['if-match'] = ifMatch;
    if (ifNoneMatch !== undefined) ctxHeaders['if-none-match'] = ifNoneMatch;
  }
  Object.freeze(ctxHeaders);
  const transported = route.normalize === null ? input : route.normalize(input);

  const armed = freshArmed();
  // an opaque handler pulls its bytes through a counting source that
  // never yields past the limit; text and bytes were already measured
  /** @type {import('./body.js').CountingSource | null} */
  const requestSource = route.raw && sourced ? countingSource(/** @type {AsyncIterable<Uint8Array>} */ (body), route.maxBody) : null;
  /** @type {RequestContext} */
  const ctx = {
    op, trace, carrier: 'http', host: identityHost, method, path, params, headers: ctxHeaders,
    body: route.raw ? (requestSource !== null ? requestSource : body) : null,
    signal: signalOf(request),
    idempotency: null,
    fail: ContractFailure,
    etag: (tag, options) => {
      if (typeof tag !== 'string' || tag.length === 0 || tag.indexOf('"') !== -1) {
        throw new TypeError('ctx.etag: the tag must be a non-empty string without double quotes');
      }
      armed.etag = tag;
      armed.strong = options !== undefined && options !== null && options.strong === true;
    },
    status: (status) => {
      if (!Number.isInteger(status) || status < 200 || status > 299) {
        throw new ContractHostError('JC1006', `ctx.status: the success status must be an integer in 200–299, got ${String(status)}`);
      }
      // the answer would be dropped after the handler committed, and the
      // client would report the missing value as a contract violation
      if ((status === 204 || status === 205) && !route.raw && !op.output.admitsNull) {
        throw new ContractHostError('JC1006', `ctx.status: ${status} carries no content, but the output of '${op.id}' never admits null — the value could not be answered`);
      }
      armed.status = status;
    },
    // A response header the handler owns. It is part of the response
    // the ledger RECORDS, so a replay under the same idempotency key
    // carries it too — which is what makes a credential-minting command
    // idempotent: the retry of a lost answer is answered with the same
    // credential rather than with a success holding nothing (§7.7).
    // `set-cookie` is the one field that legitimately repeats, so it
    // appends; every other name replaces.
    header: (name, value) => {
      if (typeof name !== 'string' || !FIELD_NAME.test(name.toLowerCase())) {
        throw new ContractHostError('JC1006', `ctx.header: the name must be an HTTP field token, got ${JSON.stringify(name)}`);
      }
      const lower = name.toLowerCase();
      if (BINDING_HEADERS.has(lower)) {
        throw new ContractHostError('JC1006',
          `ctx.header: '${lower}' is the binding's own — the operation's media type, the trace and `
          + 'the entity tag are derived from the contract and the request (use ctx.etag for the tag)');
      }
      // Node's http and a Response refuse anything else when the answer is
      // written — after the handler committed, and outside any catch
      if (typeof value !== 'string' || !isFieldValue(value)) {
        throw new ContractHostError('JC1006', `ctx.header: '${lower}' takes a string an HTTP field can carry — tab and visible Latin-1, no other control character`);
      }
      if (armed.headers === null) armed.headers = new Map();
      const existing = armed.headers.get(lower);
      if (lower !== 'set-cookie' || existing === undefined) armed.headers.set(lower, value);
      else armed.headers.set(lower, Array.isArray(existing) ? [...existing, value] : [existing, value]);
    },
  };

  // ——— 3. opaque: the raw handler. The transport members ARE the whole
  // input (an opaque operation has no body-located member — JC0017), so
  // they are validated like any other input; the bytes go to the handler
  // untouched in ctx.body ———
  if (route.raw) {
    const invalid = validateOperationInput(route, transported);
    if (invalid !== null && invalid.kind === 'contract') {
      if (invalid.cause !== undefined) observe(server, invalid.cause, null);
      if (requestSource !== null) void requestSource.cancel();
      return refuse(server, 'JC2006', trace, { op: op.id }, invalid.details, null, null);
    }
    Object.freeze(ctx);
    const rawInput = op.input === null ? null : transported;
    return acquireAround(server, route, ctx, rawInput, trace, armed, life, (lease, hctx) => {
      // a declared tag resolver decides the conditionals BEFORE the raw
      // handler, exactly as for a JSON operation: a matching If-None-Match
      // answers 304 with zero handler invocations, and a failed If-Match
      // answers 412 — the upload is then cancelled unread (settleUpload)
      const ran = route.tag !== null
        ? Promise.resolve(preconditionedBoundary(server, route, hctx, rawInput, trace, armed, isHead, ifMatch, ifNoneMatch, true))
        : boundary(server, route, hctx, rawInput, trace, armed, isHead, ifMatch, ifNoneMatch, true);
      return (requestSource === null ? ran : ran.then((response) => settleUpload(server, hctx, response, requestSource)))
        .then((response) => {
          // a server fault is never committed work: the host transaction
          // around enter rolls back, as for a JSON operation (enterHandler)
          if (armed.outcome === 2) throw new RollbackCarrier(response, undefined);
          return deferToBody(server, life, response);
        });
    });
  }

  // ——— 5. media, 6. parse ———
  if (route.hasBody && content) {
    /**
     * A body that carries bytes: its media decides, then it parses — a
     * source drained whole under the limit first.
     * @param {string | Uint8Array | AsyncIterable<Uint8Array>} payload
     * @returns {HttpResponse | Promise<HttpResponse>}
     */
    const readJson = (payload) => {
      const pulled = isAsyncByteSource(payload);
      // the binding decodes no content coding: bytes under one are not
      // the declared media, whatever the content-type says
      if (!mediaMatches(headerValue(headers, 'content-type'), route.media) || coded(headerValue(headers, 'content-encoding'))) {
        if (pulled) void discard(payload);
        return refuse(server, 'JC2004', trace, { op: op.id, media: route.media }, undefined, null, null);
      }
      if (!pulled) return parseAndContinue(server, route, ctx, request, trace, armed, isHead, ifMatch, ifNoneMatch, transported, headers, payload, life);
      // a JSON body must be parsed and validated whole: drain the
      // source under the limit — never past it — then parse
      return collectBytes(payload, route.maxBody, signalOf(request)).then((collected) => {
        if (!collected.ok) {
          if (collected.kind === 'limit') return refuse(server, 'JC2003', trace, { op: op.id, limit: route.maxBody }, undefined, null, null);
          // the body never arrived whole (the source failed, or the
          // request was aborted between pulls): not a valid document
          return refuse(server, 'JC2005', trace, { op: op.id }, undefined, null, null);
        }
        return parseAndContinue(server, route, ctx, request, trace, armed, isHead, ifMatch, ifNoneMatch, transported, headers, collected.bytes.byteLength === 0 ? null : collected.bytes, life);
      });
    };
    // text, bytes, or a source whose declared length says bytes follow:
    // the media is decided before anything is pulled
    if (!sourced || declared > 0) return readJson(/** @type {string | Uint8Array | AsyncIterable<Uint8Array>} */ (body));
    // a source of undeclared length — a chunked upload, a stream built
    // in process — shows whether it carries a body only by its first
    // byte: one that ends without any is a request without a body, and
    // an empty body needs no media
    return firstBytes(/** @type {AsyncIterable<Uint8Array>} */ (body), signalOf(request)).then((first) => {
      if (first.kind === 'bytes') return readJson(first.source);
      if (first.kind === 'empty') return parseAndContinue(server, route, ctx, request, trace, armed, isHead, ifMatch, ifNoneMatch, transported, headers, null, life);
      return refuse(server, 'JC2005', trace, { op: op.id }, undefined, null, null);
    });
  }
  if (sourced) {
    // a body-less operation ignores the body, and an empty one is none:
    // a source is released, never read
    void discard(/** @type {AsyncIterable<Uint8Array>} */ (body));
  }
  return parseAndContinue(server, route, ctx, request, trace, armed, isHead, ifMatch, ifNoneMatch, transported, headers, null, life);
}

/**
 * The pipeline from the parse on: the materialized JSON body (or none),
 * the body members, validation, then the subscribe / idempotency /
 * precondition / handler branches.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx - not yet frozen
 * @param {HttpRequest} request
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {any} transported
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {string | Uint8Array | null} body - the whole JSON body, or none
 * @param {Life} life
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function parseAndContinue(server, route, ctx, request, trace, armed, isHead, ifMatch, ifNoneMatch, transported, headers, body, life) {
  const op = route.op;
  let parsed;
  if (body !== null) {
    let text;
    if (typeof body === 'string') text = body;
    else {
      try {
        text = utf8.decode(body);
      }
      catch {
        return refuse(server, 'JC2005', trace, { op: op.id }, undefined, null, null);
      }
    }
    try {
      parsed = JSON.parse(text);
    }
    catch {
      return refuse(server, 'JC2005', trace, { op: op.id }, undefined, null, null);
    }
  }

  // ——— 7b. the body members, never coerced ———
  /** @type {any} */
  let assembled = op.input === null ? null : transported;
  if (parsed !== undefined) {
    if (route.wholeBody !== null) setObjectMember(assembled, route.wholeBody, parsed);
    else if (!isJsonObject(parsed)) {
      return refuse(server, 'JC2006', trace, { op: op.id },
        projectValidationDetails(route.details, [{ instancePath: '', keyword: 'type' }]), null, null);
    }
    else {
      const names = Object.keys(parsed);
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (route.nonBody.has(name)) continue;
        setObjectMember(assembled, name, parsed[name]);
      }
    }
  }

  // ——— 8. validate (the pipeline's half) ———
  const invalid = validateOperationInput(route, assembled);
  if (invalid !== null && invalid.kind === 'contract') {
    if (invalid.cause !== undefined) observe(server, invalid.cause, null);
    return refuse(server, 'JC2006', trace, { op: op.id }, invalid.details, null, null);
  }

  // ——— subscribe: the stream branch (§17–§18), or the one-shot read ———
  if (route.stream) {
    Object.freeze(ctx);
    return acquireAround(server, route, ctx, assembled, trace, armed, life, (lease, hctx) =>
      subscribeBranch(server, route, hctx, assembled, trace, headers, armed, isHead, ifMatch, ifNoneMatch, life));
  }

  // ——— 9. idempotency ———
  if (route.idempotency !== 'none') {
    const key = headerValue(headers, 'idempotency-key');
    if (key === undefined || key.length === 0) {
      if (route.idempotency === 'required') return refuse(server, 'JC2007', trace, { op: op.id }, undefined, null, null);
    }
    else return idempotent(server, route, ctx, assembled, trace, armed, isHead, ifMatch, ifNoneMatch, key, life);
  }

  // ——— 10. acquire, then the handler inside enter ———
  Object.freeze(ctx);
  return acquireAround(server, route, ctx, assembled, trace, armed, life, (lease, hctx) =>
    enterHandler(server, route, hctx, assembled, trace, armed, isHead, ifMatch, ifNoneMatch, lease, undefined));
}

/**
 * The continuation inside `enter` for a JSON operation: the
 * precondition, the handler, the output validation and the response
 * serialization; then, for a lease that requires settlement of a new
 * claim, the settlement through the lease's ledger — inside `enter`, so
 * a host transaction around it commits the domain write and the receipt
 * together. A host fault or a pre-handler refusal (outcome 2) rejects
 * `enter` with the rollback carrier: the host transaction rolls back
 * and the intended fault is still the answer.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} hctx - the handler's context (frozen)
 * @param {any} input
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {import('../host.js').Lease} lease
 * @param {unknown} ref - the new claim's ref, `undefined` without one
 * @returns {Promise<HttpResponse>}
 */
function enterHandler(server, route, hctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, lease, ref) {
  const ran = route.tag !== null
    ? preconditionedBoundary(server, route, hctx, input, trace, armed, isHead, ifMatch, ifNoneMatch)
    : boundary(server, route, hctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, false);
  return toPromise(ran).then((response) => {
    if (armed.outcome === 2) throw new RollbackCarrier(response, undefined);
    if (lease.settlement === null || ref === undefined) return response;
    return requiredSettlement(server, route, lease.settlement.ledger, ref, response, hctx, armed, trace);
  });
}

/**
 * The required settlement (§7.7): the same receipt `settleClaim` would
 * record, through the lease's ledger, inside `enter`. A settlement that
 * throws or rejects is the host's fault: observed, and `enter` rejects
 * with the carrier of a `JC2008` so the host transaction rolls back and
 * the root claim is released retryable outside it.
 * @param {Server} server
 * @param {Route} route
 * @param {Ledger} ledger
 * @param {unknown} ref
 * @param {HttpResponse} response
 * @param {RequestContext} hctx
 * @param {Armed} armed
 * @param {string} trace
 * @returns {Promise<HttpResponse>}
 */
function requiredSettlement(server, route, ledger, ref, response, hctx, armed, trace) {
  /** @param {unknown} err */
  const carrier = (err) => {
    observe(server, err, hctx);
    armed.outcome = 2;
    return new RollbackCarrier(refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, hctx), err);
  };
  let settlement;
  try {
    const now = server.now();
    if (armed.outcome === 0) settlement = ledger.commit(ref, armed.receipt ?? response, now);
    else if (armed.outcome === 1) settlement = ledger.fail(ref, armed.retryable, response, now);
    else settlement = ledger.fail(ref, false, response, now);
  }
  catch (err) {
    return Promise.reject(carrier(err));
  }
  return toPromise(settlement).then(() => {
    armed.settled = true;
    return response;
  }, (err) => { throw carrier(err); });
}

/**
 * The well-known negotiation document: `describe()` (with `revision` and
 * `compat`) under GET/HEAD, memoized as text. The revision is computed
 * lazily on the FIRST well-known request — construction stays synchronous
 * and a server nobody negotiates with never pays the digest. A projection
 * that cannot be canonicalized (`JC0061`) is reported to `onError` once
 * and the document honestly answers `revision: null`.
 * @param {Server} server
 * @param {string} method
 * @param {string} trace
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function wellKnown(server, method, trace) {
  if (method !== 'GET' && method !== 'HEAD') {
    return refuse(server, 'JC2002', trace, { allow: 'GET, HEAD' }, undefined, { allow: 'GET, HEAD' }, null);
  }
  const respond = () => {
    if (server.described.text === null) server.described.text = JSON.stringify(publicDescription(server.contract));
    return {
      status: 200,
      headers: { 'content-type': JSON_CONTENT_TYPE, 'x-jaren-trace': trace },
      body: method === 'HEAD' ? null : server.described.text,
    };
  };
  if (server.described.text !== null) return respond();
  return server.contract.revision().then(respond, (err) => {
    observe(server, err, null);
    return respond();
  });
}

//#endregion

//#region the stream branch

/**
 * A subscribe operation, settled: the handler answers the duck-typed
 * subscription (§17.1); a declared failure or a host fault is an
 * ordinary §7.3 response BEFORE any stream starts. With `accept:
 * text/event-stream` the response streams SSE; without it the snapshot
 * answers as plain JSON — the one-shot read.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx - frozen
 * @param {any} input
 * @param {string} trace
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {Life} life
 * @returns {Promise<HttpResponse>}
 */
function subscribeBranch(server, route, ctx, input, trace, headers, armed, isHead, ifMatch, ifNoneMatch, life) {
  const accept = headerValue(headers, 'accept');
  const wantsStream = !isHead && accept !== undefined && accept.toLowerCase().indexOf(STREAM_MEDIA) !== -1;
  return settleOperation(route, input, ctx, false).then((result) => {
    if (result.kind === 'failure') return declaredFailure(server, route, ctx, result, trace, armed);
    if (result.kind === 'contract') {
      if (result.cause !== undefined) observe(server, result.cause, ctx);
      armed.outcome = 2;
      return refuse(server, result.code, trace, { op: route.op.id }, result.details, null, ctx);
    }
    const sub = result.value;
    if (!isSubscriptionLike(sub)) {
      observe(server, new TypeError(`the handler of subscribe operation '${route.op.id}' did not answer a subscription ({ result | snapshot(), subscribe, close })`), ctx);
      armed.outcome = 2;
      return refuse(server, 'JC2010', trace, { op: route.op.id }, undefined, null, ctx);
    }
    if (!wantsStream) return oneShotSnapshot(server, route, ctx, sub, trace, armed, isHead, ifMatch, ifNoneMatch);
    // the stream owns the leases from here: they are released after the
    // runner's stop/close/done sequence, once the sink has ended
    life.deferred = true;
    return sseResponse(server, route, ctx, sub, trace, headers, life, armed);
  });
}

/**
 * The one-shot read of a subscribe operation: the snapshot, validated,
 * released, answered through the ordinary §7 serializer.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx
 * @param {import('../stream/server.js').SubscriptionLike} sub
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @returns {HttpResponse}
 */
function oneShotSnapshot(server, route, ctx, sub, trace, armed, isHead, ifMatch, ifNoneMatch) {
  let value;
  let thrown;
  try {
    value = typeof sub.snapshot === 'function' ? sub.snapshot() : sub.result;
  }
  catch (err) {
    thrown = err === undefined ? new Error('the snapshot accessor threw') : err;
  }
  try {
    sub.close();
  }
  catch (err) {
    observe(server, err, ctx);
  }
  if (thrown !== undefined) {
    observe(server, thrown, ctx);
    armed.outcome = 2;
    return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
  }
  if (server.validateOutput) {
    const v = verdict(route.validateOutput, value);
    if (!v.valid) {
      observe(server, v.thrown !== undefined ? v.thrown : v.errors, ctx);
      armed.outcome = 2;
      return refuse(server, 'JC2010', trace, { op: route.op.id }, undefined, null, ctx);
    }
  }
  // the one-shot answer is plain JSON — the operation's media names the
  // stream envelope, which this response is not
  return finishValue(server, { ...route, media: JSON_MEDIA }, ctx, value, trace, armed, isHead, ifMatch, ifNoneMatch);
}

/**
 * The SSE response of a live subscription: `200 text/event-stream` with
 * the pump behind `stream`. The pump runs the carrier-neutral
 * subscription runner over the adapter's sink, serialized through the
 * suite's awaited-sink primitive: snapshot/patch/error/end land as SSE
 * events, each written only after the previous write settled (a Node
 * response that answered `false` waits for `drain`; a Web stream
 * bridge waits for the consumer's pull), a heartbeat comment line goes
 * out every `policy.stream.heartbeatMs` unless the previous heartbeat
 * is still waiting on the sink (a stalled consumer never queues a
 * second), the peer's abort (`ctx.signal`) stops silently, and the
 * dispatcher's `close()` ends with `server-shutdown`. A sink write that
 * rejects is the peer being gone: the runner releases the subscription
 * silently and nothing is observed. The pump answers the runner's
 * stopper and its completion signal, which settles only after the
 * subscription's `stop()`/`close()` and the sink's `end()` have.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx
 * @param {import('../stream/server.js').SubscriptionLike} sub
 * @param {string} trace
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {Life} life
 * @returns {HttpResponse}
 */
function sseResponse(server, route, ctx, sub, trace, headers, life, armed) {
  const lastRaw = headerValue(headers, 'last-event-id');
  let lastSeq = null;
  if (lastRaw !== undefined) {
    const n = /^\d+$/.test(lastRaw) ? Number(lastRaw) : NaN;
    if (Number.isSafeInteger(n)) lastSeq = n;
  }
  const streamPolicy = route.op.policy.stream;
  const heartbeatMs = streamPolicy === null ? 15000 : streamPolicy.heartbeatMs;

  /** @type {NonNullable<HttpResponse['stream']>} */
  const stream = (raw) => {
    const sink = createAwaitedSink(raw);
    let heartbeatPending = false;
    const heartbeatSettled = () => { heartbeatPending = false; };
    const timer = setInterval(() => {
      if (heartbeatPending) return;
      const answer = sink.write(HEARTBEAT_LINE);
      if (answer !== undefined) {
        heartbeatPending = true;
        // a rejected heartbeat is the sink being gone; the runner's own
        // next write meets the same rejection and releases the stream
        answer.then(heartbeatSettled, heartbeatSettled);
      }
    }, timerMs(heartbeatMs));
    if (timer !== null && typeof (/** @type {any} */ (timer)).unref === 'function') /** @type {any} */ (timer).unref();

    /**
     * Encode one event as its SSE text — the frame the runner measures,
     * queues and writes. An event the frame cannot carry (`JC1009`, a
     * host error) is observed and skipped; the stream goes on.
     * @param {string} event @param {number | null} seq @param {unknown} data
     * @returns {string | null}
     */
    const frame = (event, seq, data) => {
      try {
        return encodeStreamEvent(event, seq, data);
      }
      catch (err) {
        observe(server, err, ctx);
        return null;
      }
    };
    // registered BEFORE the runner starts, so a stream that fails during
    // construction removes itself and never lingers in the set
    /** @type {import('../stream/server.js').StreamRunner | null} */
    let runner = null;
    /** @type {(reason: string | null) => void} */
    const stopper = (reason) => {
      if (runner !== null) runner.stop(reason);
    };
    server.streams.add(stopper);
    runner = runSubscription(route, sub, {
      snapshot: (seq, data) => frame('snapshot', seq, data),
      patch: (seq, emission) => frame('patch', seq, emission),
      error: (intent, cause, seq, declared) => {
        // a slow consumer is the peer's doing, not the host's: not observed
        if (intent !== 'slow-consumer') observe(server, cause, ctx);
        if (intent === 'declared' && declared !== null) {
          // the operation's own declared failure, its message rendered
          // from the catalog — never the error's text
          const message = declaredMessage(server.catalog, route.op.id, declared.code, declared.params);
          return frame('error', null, declared.details === undefined
            ? { code: declared.code, message, requestId: trace, retryable: declared.retryable }
            : { code: declared.code, message, requestId: trace, details: declared.details, retryable: declared.retryable });
        }
        const streamCode = streamErrorCode(intent);
        const code = streamCode ?? 'JC2008';
        const row = streamCode === null ? HTTP_ERRORS.JC2008 : STREAM_ERRORS[streamCode];
        return frame('error', null, { code, message: renderMessage(server.catalog, row.msgid, { op: route.op.id, code }), requestId: trace, retryable: row.retryable });
      },
      end: (reason) => frame('end', null, { reason }),
      size: (text) => utf8ByteLength(text),
      write: (text) => sink.write(text),
      done: (reason) => {
        clearInterval(timer);
        server.streams.delete(stopper);
        // a consumer that fell behind is not waited for: the sink is
        // torn down (the node adapter destroys the socket, the fetch
        // bridge errors the stream); otherwise the sink ends, and one
        // that cannot end cleanly (the peer dropped it) is the fact a
        // silent release expects, not a fault
        const ended = reason === 'slow-consumer'
          ? sink.abort(new Error('the consumer fell behind the stream\'s bounded queue')).catch(() => undefined)
          : sink.end().catch(() => undefined);
        return ended.then(() => releaseLife(life)).then(() => undefined);
      },
    }, { lastSeq, validate: server.validateOutput, limits: server.streamLimits });
    if (ctx.signal !== null) {
      if (ctx.signal.aborted) stopper(null);
      else ctx.signal.addEventListener('abort', () => stopper(null), { once: true });
    }
    return { stop: () => stopper(null), done: runner.done };
  };

  /** @type {Record<string, string | string[]>} */
  const responseHeaders = { 'content-type': STREAM_MEDIA, 'cache-control': 'no-store', 'x-jaren-trace': trace };
  applyArmedHeaders(responseHeaders, armed);
  const response = { status: 200, headers: responseHeaders, body: null, stream };
  STRANDED.set(response, sub);
  return response;
}

//#endregion

//#region the handler boundary

/**
 * The pre-handler conditionals of a declared tag resolver
 * (docs/CONTRACT-FORMAT.md §7.5): resolve the CURRENT entity tag, decide
 * `If-Match` (strong comparison, first — RFC 9110 §13.2.2) and
 * `If-None-Match` (weak) BEFORE the handler, and only then run it. A
 * stale precondition refuses `JC2014` with ZERO handler invocations —
 * the write guard the post-handler comparison cannot be; a matching
 * `If-None-Match` on a safe method answers 304 without computing the
 * representation. A command consults its resolver only under a
 * conditional header; a safe method always resolves, so its response
 * carries the tag (the handler's own `ctx.etag` re-arms the RESPONSE
 * tag only — the conditionals are already decided). On pass, an unsafe
 * method arms nothing: a mutated representation must not echo its
 * pre-state tag (RFC 9110 §8.8.3).
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx - frozen
 * @param {any} input
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {boolean} [raw] - an opaque operation's raw handler
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function preconditionedBoundary(server, route, ctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, raw = false) {
  const safe = ctx.method === 'GET' || ctx.method === 'HEAD';
  if (!safe && ifMatch === undefined && ifNoneMatch === undefined) {
    return boundary(server, route, ctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, raw);
  }
  /** @param {unknown} err @returns {HttpResponse} */
  const fault = (err) => {
    observe(server, err === undefined ? new TypeError(`the tag resolver of '${route.op.id}' rejected with undefined`) : err, ctx);
    armed.outcome = 2;
    return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
  };
  /** @param {unknown} resolution @returns {HttpResponse | Promise<HttpResponse>} */
  const decide = (resolution) => {
    /** @type {{ tag: string, strong: boolean } | null} */
    let resolved;
    if (resolution === null) resolved = null;
    else if (typeof resolution === 'string') resolved = { tag: resolution, strong: true };
    else if (typeof resolution === 'object' && typeof (/** @type {any} */ (resolution).tag) === 'string') {
      resolved = { tag: /** @type {any} */ (resolution).tag, strong: /** @type {any} */ (resolution).strong !== false };
    }
    else return fault(new TypeError(`the tag resolver of '${route.op.id}' must answer a string, { tag, strong? } or null`));
    if (resolved !== null && (resolved.tag.length === 0 || resolved.tag.indexOf('"') !== -1)) {
      return fault(new TypeError(`the tag resolver of '${route.op.id}' answered a tag that is empty or carries a double quote`));
    }
    if (ifMatch !== undefined && (resolved === null || !entityTagMatches(ifMatch, resolved.tag, resolved.strong, true))) {
      armed.outcome = 2; // nothing ran: on a claimed command the key is released retryable
      const extra = resolved === null ? null : { etag: formatEntityTag(resolved.tag, resolved.strong) };
      return refuse(server, 'JC2014', trace, { op: route.op.id }, undefined, extra, ctx);
    }
    if (ifNoneMatch !== undefined && resolved !== null && entityTagMatches(ifNoneMatch, resolved.tag, resolved.strong, false)) {
      const etag = formatEntityTag(resolved.tag, resolved.strong);
      if (safe) {
        // nothing ran: on a claimed command (one bound to GET) the key is
        // released retryable, as for the pre-handler 412
        if (ctx.idempotency !== null) armed.outcome = 2;
        return { status: 304, headers: { etag, 'x-jaren-trace': trace }, body: null };
      }
      armed.outcome = 2;
      return refuse(server, 'JC2014', trace, { op: route.op.id }, undefined, { etag }, ctx);
    }
    armed.decided = true;
    if (safe && resolved !== null) {
      armed.etag = resolved.tag;
      armed.strong = resolved.strong;
    }
    return boundary(server, route, ctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, raw);
  };
  let resolution;
  try {
    resolution = /** @type {NonNullable<Route['tag']>} */ (route.tag)(input, ctx);
  }
  catch (err) {
    return fault(err);
  }
  return isThenable(resolution) ? toPromise(resolution).then(decide, fault) : decide(resolution);
}

/**
 * Call the handler through the pipeline's uniform promise boundary and
 * project the classified result onto the HTTP wire.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx - frozen
 * @param {any} input
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {boolean} raw
 * @returns {Promise<HttpResponse>}
 */
function boundary(server, route, ctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, raw) {
  return settleOperation(route, input, ctx, server.validateOutput).then(
    (result) => project(server, route, ctx, result, trace, armed, isHead, ifMatch, ifNoneMatch, raw));
}

/**
 * One classified settlement onto the wire: a declared failure renders
 * its message and answers the declared status; a contract result
 * (`JC2008`/`JC2010`) is a server fault — its cause goes to `onError`,
 * never onto the wire; a value is serialized under the entity-tag and
 * HEAD/204 rules (or passed through verbatim for a raw handler).
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx
 * @param {OperationResult} result
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {boolean} raw
 * @returns {HttpResponse}
 */
function project(server, route, ctx, result, trace, armed, isHead, ifMatch, ifNoneMatch, raw) {
  if (result.kind === 'failure') return declaredFailure(server, route, ctx, result, trace, armed);
  if (result.kind === 'contract') {
    if (raw && result.code === 'JC2008' && result.cause instanceof BodyLimitError) {
      // the raw handler let the upload's limit crossing propagate: the
      // request is too large, and the handler is not at fault
      armed.outcome = 2;
      return refuse(server, 'JC2003', trace, { op: route.op.id, limit: result.cause.limit }, undefined, null, ctx);
    }
    if (raw && result.code === 'JC2008' && result.cause instanceof BodyEncodingError) {
      // the body read as text is not UTF-8: the request is malformed
      armed.outcome = 2;
      return refuse(server, 'JC2016', trace, { op: route.op.id }, undefined, null, ctx);
    }
    // a handler that rejects with the request signal's own reason is
    // cancelled by the peer — not a fault of the host's to observe
    if (result.cause !== undefined && !cancelledBy(ctx, result.cause)) observe(server, result.cause, ctx);
    armed.outcome = 2;
    return refuse(server, result.code, trace, { op: route.op.id }, result.details, null, ctx);
  }
  return raw
    ? finishRaw(server, route, ctx, result.value, trace, armed, isHead, ifMatch, ifNoneMatch)
    : finishValue(server, route, ctx, result.value, trace, armed, isHead, ifMatch, ifNoneMatch);
}

/**
 * The answer a JSON handler's serialized value makes under `status`: no
 * body for `undefined`, or under 204 and 205 — they carry no content,
 * whatever the value; otherwise the text under the operation's media,
 * with `charset=utf-8` unless the media names its own parameters.
 * `headers` is the answer's own table and gains its `content-type`.
 * @param {Route} route
 * @param {number} status
 * @param {Record<string, string | string[]>} headers
 * @param {string | undefined} text
 * @returns {HttpResponse}
 */
function answerOf(route, status, headers, text) {
  if (text === undefined || status === 204 || status === 205) return { status, headers, body: null };
  headers['content-type'] = route.media.indexOf(';') === -1 ? `${route.media}; charset=utf-8` : route.media;
  return { status, headers, body: text };
}

/**
 * The validated value of a JSON handler: serialized (`JC2010` when JSON
 * cannot carry it), then the entity-tag conditionals and the HEAD/204
 * body rules.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx
 * @param {unknown} value
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @returns {HttpResponse}
 */
function finishValue(server, route, ctx, value, trace, armed, isHead, ifMatch, ifNoneMatch) {
  let text;
  try {
    text = JSON.stringify(value);
  }
  catch (err) {
    observe(server, err, ctx);
    armed.outcome = 2;
    return refuse(server, 'JC2010', trace, { op: route.op.id }, undefined, null, ctx);
  }
  const status = armed.status !== 0 ? armed.status : route.status;
  /** @type {Record<string, string | string[]>} */
  const headers = { 'x-jaren-trace': trace };
  applyArmedHeaders(headers, armed);
  if (armed.etag !== null) {
    const etag = formatEntityTag(armed.etag, armed.strong);
    if (!armed.decided) {
      // the POST-handler conditionals — a cache device, never a write
      // guard: the handler has already run when they are compared, so a
      // 412 here does not mean the work did not happen. Outcome 3
      // records that on a claimed command (non-retryable, the 412
      // replays). If-Match first (RFC 9110 §13.2.2), strong comparison;
      // then If-None-Match, weak: 304 for GET/HEAD, 412 otherwise. A
      // `preconditions` resolver (§7.5) decides these BEFORE the
      // handler instead and stands this block down (`armed.decided`).
      if (ifMatch !== undefined && !entityTagMatches(ifMatch, armed.etag, armed.strong, true)) {
        armed.outcome = 3;
        return refuse(server, 'JC2014', trace, { op: route.op.id }, undefined, null, ctx);
      }
      if (ifNoneMatch !== undefined && entityTagMatches(ifNoneMatch, armed.etag, armed.strong, false)) {
        if (ctx.method === 'GET' || ctx.method === 'HEAD') {
          headers.etag = etag;
          // the handler ran: on a claimed command the ledger records the
          // answer the 304 stands for, with its body — a retry under the
          // key must replay the command's answer (§7.6, §8)
          if (ctx.idempotency !== null) armed.receipt = answerOf(route, status, { ...headers }, text);
          return { status: 304, headers, body: null };
        }
        armed.outcome = 3;
        return refuse(server, 'JC2014', trace, { op: route.op.id }, undefined, { etag }, ctx);
      }
    }
    headers.etag = etag;
  }
  const answer = answerOf(route, status, headers, text);
  if (isHead && answer.body !== null) {
    headers['content-length'] = String(new TextEncoder().encode(/** @type {string} */ (text)).byteLength);
    return { status, headers, body: null };
  }
  return answer;
}

/**
 * The value of a raw (opaque) handler: passed through verbatim plus the
 * trace header; anything that is not `{ status, headers?, body? }` with
 * a final status (200–599) is `JC2010`. A body that is a pull source (an async iterable, or a Web
 * stream, normalized) is passed through as one — the adapter writes it
 * chunk by chunk — and under HEAD it is cancelled, never drained; text
 * or bytes under HEAD are dropped with their byte length kept as
 * `content-length`, as a JSON read's HEAD keeps it.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx
 * @param {unknown} value
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @returns {HttpResponse}
 */
function finishRaw(server, route, ctx, value, trace, armed, isHead, ifMatch, ifNoneMatch) {
  let status;
  let body;
  /** @type {Record<string, string | string[]>} */
  const headers = {};
  try {
    const r = /** @type {any} */ (value);
    if (r === null || typeof r !== 'object') throw new TypeError('a raw handler must return { status, headers?, body? }');
    status = r.status;
    const rawHeaders = r.headers;
    body = r.body;
    // a final answer only: a 1xx is an interim head no adapter can end the
    // exchange with (a Response refuses it; Node leaves the peer waiting)
    if (!Number.isInteger(status) || status < 200 || status > 599) throw new TypeError(`a raw answer's status must be an integer in 200–599, got ${String(status)}`);
    if (rawHeaders !== undefined && (rawHeaders === null || typeof rawHeaders !== 'object')) throw new TypeError('raw headers');
    body = normalizeBody(body);
    if (body === undefined) throw new TypeError('raw body');
    // a status that carries no content cannot carry this body: refused,
    // never cut silently (and never handed to an adapter that throws on it)
    if (NO_CONTENT.has(status) && body !== null && !(typeof body === 'string' && body.length === 0)
      && !(body instanceof Uint8Array && body.byteLength === 0)) {
      throw new TypeError(`a raw ${status} answer carries no body`);
    }
    if (NO_CONTENT.has(status)) body = null;
    if (rawHeaders !== undefined) {
      const names = Object.keys(rawHeaders);
      for (let i = 0; i < names.length; i++) {
        const v = rawHeaders[names[i]];
        // a repeating field (set-cookie) may arrive as a list
        if (typeof v === 'string'
          || (Array.isArray(v) && v.every((item) => typeof item === 'string'))) {
          const lower = names[i].toLowerCase();
          if (!FIELD_NAME.test(lower)) throw new TypeError(`raw header name ${JSON.stringify(names[i])} is not an HTTP field token`);
          if (!(Array.isArray(v) ? v.every(isFieldValue) : isFieldValue(v)))
            throw new TypeError(`raw header '${names[i]}' holds a character an HTTP field cannot carry`);
          headers[lower] = v;
        }
      }
    }
    // a declared media RANGE (`image/*`) is a promise about the answer:
    // the handler names the exact subtype and the binding holds it to
    // the range, so a projection that says "an image" is not contradicted
    // on the wire
    if (route.media.endsWith('/*')) {
      const declared = headers['content-type'];
      if (typeof declared !== 'string' || !mediaMatches(declared, route.media)) {
        throw new TypeError(`an opaque operation declaring ${route.media} must answer a content-type `
          + `within that range; got ${declared === undefined ? 'none' : JSON.stringify(declared)}`);
      }
    }
  }
  catch (err) {
    // a refused answer's pull source is released, never left open
    if (isAsyncByteSource(body)) void discard(body);
    observe(server, err, ctx);
    armed.outcome = 2;
    return refuse(server, 'JC2010', trace, { op: route.op.id }, undefined, null, ctx);
  }
  applyArmedHeaders(headers, armed);
  headers['x-jaren-trace'] = trace;
  // the tag describes the representation a success selects: a raw error or
  // redirect answer carries none, and preconditions never override it (RFC
  // 9110 §13.2.1); a 304 the handler answered itself carries the tag
  const success = status >= 200 && status < 300;
  if (armed.etag !== null && (success || status === 304)) {
    // the operation's tag — the resolver's, or the handler's ctx.etag — is
    // the one source of truth: a raw etag header must agree with it
    const etag = formatEntityTag(armed.etag, armed.strong);
    if (headers.etag !== undefined && headers.etag !== etag) {
      if (isAsyncByteSource(body)) void discard(body);
      observe(server, new TypeError(`the raw handler of '${route.op.id}' answered etag ${JSON.stringify(headers.etag)}, `
        + `but the operation's tag is ${etag} — the tag has one source: ctx.etag or the tag resolver`), ctx);
      armed.outcome = 2;
      return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
    }
    if (success && !armed.decided) {
      // the post-handler conditionals, as finishValue's: a cache device,
      // never a write guard — the handler has already run
      if (ifMatch !== undefined && !entityTagMatches(ifMatch, armed.etag, armed.strong, true)) {
        if (isAsyncByteSource(body)) void discard(body);
        armed.outcome = 3;
        return refuse(server, 'JC2014', trace, { op: route.op.id }, undefined, null, ctx);
      }
      if (ifNoneMatch !== undefined && entityTagMatches(ifNoneMatch, armed.etag, armed.strong, false)) {
        if (isAsyncByteSource(body)) void discard(body);
        if (ctx.method === 'GET' || ctx.method === 'HEAD') {
          return { status: 304, headers: { ...headers, etag }, body: null };
        }
        armed.outcome = 3;
        return refuse(server, 'JC2014', trace, { op: route.op.id }, undefined, { etag }, ctx);
      }
    }
    headers.etag = etag;
  }
  if (isHead && isAsyncByteSource(body)) {
    // a HEAD drops the body: a source nobody will read is released, never pulled
    void discard(body);
    body = null;
  }
  // a HEAD answers the headers its GET sends: the byte length of the text
  // or bytes it dropped, unless the handler stated one (as a JSON read's
  // HEAD does); a stream has no length to state
  if (isHead && body !== null && headers['content-length'] === undefined) {
    headers['content-length'] = String(typeof body === 'string' ? utf8ByteLength(body) : /** @type {Uint8Array} */ (body).byteLength);
  }
  return { status, headers, body: isHead ? null : body };
}

/**
 * Settle an opaque upload after its handler answered: a response whose
 * body is not a stream goes out only after an unread request source
 * was cancelled once (the connection cannot be reused with an upload
 * still arriving, and nothing will read it); a streamed response keeps
 * the request source alive — the handler may be transforming it — and
 * releases it once when the response body reaches EOF, throws, or is
 * cancelled by the consumer. A throw from the response body after the
 * headers are out (a limit crossing met mid-transform among them) cuts
 * the body and is observed: the status cannot be rewritten by then.
 * @param {Server} server
 * @param {RequestContext} ctx
 * @param {HttpResponse} response
 * @param {import('./body.js').CountingSource} source
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function settleUpload(server, ctx, response, source) {
  const body = response.body;
  if (isAsyncByteSource(body)) {
    return {
      ...response,
      body: onSettled(body, (cause) => {
        if (cause !== undefined) observe(server, cause, ctx);
        return source.state.finished ? undefined : source.cancel();
      }),
    };
  }
  if (source.state.finished) return response;
  return source.cancel().then(() => response);
}

/**
 * A declared operation error, already validated by the pipeline: the
 * declared status and code on the wire, the message from
 * `contract/error/<code>` in the host catalog when it has one, else the
 * generic `contract/handler-error`.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx
 * @param {Extract<OperationResult, { kind: 'failure' }>} result
 * @param {string} trace
 * @param {Armed} armed
 * @returns {HttpResponse}
 */
function declaredFailure(server, route, ctx, result, trace, armed) {
  const message = declaredMessage(server.catalog, route.op.id, result.code, result.params);
  armed.outcome = 1;
  armed.retryable = result.retryable;
  // the backoff a retryable failure asks for, in whole seconds (RFC 9110
  // §10.2.3); a failure that may not be retried carries none
  const retryAfter = result.retryable && typeof result.retryAfterMs === 'number'
    ? { 'retry-after': String(Math.ceil(result.retryAfterMs / 1000)) } : null;
  return errorResponse(result.status, result.code, message, trace, result.details, result.retryable, retryAfter, server.errorBody, ctx);
}

//#endregion

//#region idempotency

/**
 * The idempotency step: hash the validated input, claim the key, then
 * replay / refuse / run — and settle the claim with the response.
 * @param {Server} server
 * @param {Route} route
 * @param {RequestContext} ctx - not yet frozen: `idempotency` is set here
 * @param {any} input
 * @param {string} trace
 * @param {Armed} armed
 * @param {boolean} isHead
 * @param {string | undefined} ifMatch
 * @param {string | undefined} ifNoneMatch
 * @param {string} key
 * @param {Life} life
 * @returns {Promise<HttpResponse>}
 */
function idempotent(server, route, ctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, key, life) {
  const ledger = /** @type {Ledger} */ (server.ledger);
  let scope;
  try {
    // §7.7's order is identify → validate → idempotency, so the input
    // is already validated when the scope is derived: a command whose
    // only evidence of who is asking travels in its body (a token
    // exchange, a sign-up, an invite redemption) has something to scope
    // by. It is a SECOND parameter, never a member of `ctx`, because
    // `ctx.idempotency` is settled from what this returns
    scope = server.scope(ctx, input);
    if (typeof scope !== 'string') throw new TypeError(`serveHttp: the scope function must return a string, got ${typeof scope}`);
  }
  catch (err) {
    observe(server, err, ctx);
    Object.freeze(ctx);
    return Promise.resolve(refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx));
  }
  /** @type {any} */ (ctx).idempotency = Object.freeze({ key, scope });
  Object.freeze(ctx);
  const op = route.op.id;
  /** @param {unknown} err */
  const fault = (err) => {
    observe(server, err, ctx);
    return refuse(server, 'JC2008', trace, { op }, undefined, null, ctx);
  };
  /** @param {unknown} claimed */
  const onClaim = (claimed) => {
    let state;
    let ref;
    let stored;
    try {
      const c = /** @type {any} */ (claimed);
      state = c === null || typeof c !== 'object' ? undefined : c.state;
      ref = state === 'new' ? c.ref : undefined;
      stored = state === 'replay' ? c.response : undefined;
    }
    catch (err) {
      return fault(err);
    }
    if (state === 'new') {
      // claim first, acquire second, precondition third: a committed key
      // replays its stored response before any host resource is taken
      // and before the resolver runs (a retried command that already
      // succeeded must not answer 412). A lease that requires settlement
      // records the claim inside `enter`; otherwise, or when the host
      // transaction rolled back, the root ledger settles it here — a
      // rollback releases the key retryable (outcome 2)
      return acquireAround(server, route, ctx, input, trace, armed, life, (lease, hctx) =>
        enterHandler(server, route, hctx, input, trace, armed, isHead, ifMatch, ifNoneMatch, lease, ref))
        .then((response) => (armed.settled ? response : settleClaim(server, ledger, ref, response, ctx, armed)));
    }
    if (state === 'replay') return replay(server, route, stored, trace, ctx);
    if (state === 'in-progress') {
      return refuse(server, 'JC2009', trace, { op, kind: 'in-progress' }, undefined, { 'retry-after': '1' }, ctx, true);
    }
    if (state === 'mismatch') {
      return refuse(server, 'JC2009', trace, { op, kind: 'mismatch' }, [{ kind: 'mismatch' }], null, ctx, false);
    }
    return fault(new TypeError(`serveHttp: the ledger answered an unknown claim state ${JSON.stringify(state)}`));
  };
  /** @param {string} hash */
  const afterHash = (hash) => {
    let claimed;
    try {
      claimed = ledger.claim({ op, scope, key, hash, now: server.now() });
    }
    catch (err) {
      return fault(err);
    }
    return isThenable(claimed) ? /** @type {Promise<any>} */ (claimed).then(onClaim, fault) : onClaim(claimed);
  };
  return canonicalSha256(input).then(afterHash, (err) => {
    if (err instanceof JsonCanonicalizeError) {
      return refuse(server, 'JC2006', trace, { op },
        projectValidationDetails(route.details, [{ instancePath: err.dataPath, keyword: 'canonical' }]), null, ctx);
    }
    return fault(err);
  });
}

/**
 * Settle a `new` claim with the response the handler produced: a
 * success commits (replayed verbatim later) — the receipt a POST-handler
 * 304 armed in its place, when there is one; a declared failure is
 * recorded as failed with its response and retryability; a server fault
 * (`JC2008`/`JC2010`, and a PRE-handler `JC2014` or 304 — nothing ran)
 * releases the key as retryable; a POST-handler `JC2014` (outcome 3) is
 * recorded NON-retryable with its 412 — the handler already ran and may
 * have mutated, so a blind retry with the same key replays the 412
 * instead of running it again. TOTAL: a ledger that throws or rejects
 * is reported, and the response still goes out.
 * @param {Server} server
 * @param {Ledger} ledger
 * @param {unknown} ref
 * @param {HttpResponse} response
 * @param {RequestContext} ctx
 * @param {Armed} armed
 * @returns {HttpResponse | Promise<HttpResponse>}
 */
function settleClaim(server, ledger, ref, response, ctx, armed) {
  let settlement;
  // the settlement carries the binding's clock, as the claim did: one
  // clock judges the record from claim to expiry
  try {
    const now = server.now();
    if (armed.outcome === 0) settlement = ledger.commit(ref, armed.receipt ?? response, now);
    else if (armed.outcome === 1) settlement = ledger.fail(ref, armed.retryable, response, now);
    else if (armed.outcome === 3) settlement = ledger.fail(ref, false, response, now);
    else settlement = ledger.fail(ref, true, undefined, now);
  }
  catch (err) {
    observe(server, err, ctx);
    return response;
  }
  if (isThenable(settlement)) {
    return /** @type {Promise<void>} */ (settlement).then(() => response, (/** @type {unknown} */ err) => {
      observe(server, err, ctx);
      return response;
    });
  }
  return response;
}

/**
 * A replayed response: the stored status, headers and body verbatim,
 * with a fresh trace and `idempotent-replayed: true`.
 * @param {Server} server
 * @param {Route} route
 * @param {unknown} stored
 * @param {string} trace
 * @param {RequestContext} ctx
 * @returns {HttpResponse}
 */
function replay(server, route, stored, trace, ctx) {
  try {
    const s = /** @type {any} */ (stored);
    if (s === null || typeof s !== 'object' || !Number.isInteger(s.status) || s.headers === null || typeof s.headers !== 'object') {
      throw new TypeError('serveHttp: the ledger replayed a value that is not a response');
    }
    return {
      status: s.status,
      headers: { ...s.headers, 'x-jaren-trace': trace, 'idempotent-replayed': 'true' },
      body: s.body === undefined ? null : s.body,
    };
  }
  catch (err) {
    observe(server, err, ctx);
    return refuse(server, 'JC2008', trace, { op: route.op.id }, undefined, null, ctx);
  }
}

//#endregion
