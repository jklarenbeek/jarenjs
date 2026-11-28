//@ts-check
/**
 * @file Error types for @jarenjs/contract, built on `@jarenjs/core`'s
 * coded contract: every failure carries a stable `code`, a bare
 * `reason`, a composed `message`, and — for compile errors — the
 * `docPath` of the offending member of the contract document. The
 * normative table lives in docs/CONTRACT-FORMAT.md §6, proven in sync
 * with `CONTRACT_CODES` below by a test.
 *
 * The `JC` code space is partitioned by range so the layers of this
 * package never collide:
 *
 *  - `JC0001–JC0049` document compile (`ContractCompileError`)
 *  - `JC0050–JC0069` binding declaration and projection compile
 *    (`JC0060`: the OpenAPI keyword policy; `JC0061`: the revision)
 *  - `JC1001–JC1049` host programming errors (thrown `TypeError`s)
 *  - `JC2001–JC2049` http request-time (`ContractRuntimeError`)
 *  - `JC2050–JC2069` client-side
 *  - `JC2070–JC2089` port/local bindings
 *  - `JC2090–JC2109` stream binding
 *  - `JC2110–JC2119` durable commands
 *  - `JC2120–JC2139` continuations
 *  - `JC2140–JC2159` bearer tokens
 *
 * Every range is populated; a later code lands in its own range rather
 * than at the next free number.
 */

import { CodedError } from '@jarenjs/core/errors';
import { isPlainOptions } from '@jarenjs/core/object';

/**
 * The runtime code table: one entry per code this package can raise,
 * proven in sync with CONTRACT-FORMAT.md §6's normative table by a test.
 */
export const CONTRACT_CODES = Object.freeze({
  JC0001: 'the document is not a well-formed contract object: not an object, $contract is not "0.1", $defs is not a map of schemas, a member is not a JSON value, or a member threw when read',
  JC0002: 'operations is not an object with at least one member',
  JC0003: 'an operation id is not a dotted lowercase identifier',
  JC0004: 'kind is none of read, command, subscribe',
  JC0005: 'input is not a schema whose effective type is object',
  JC0006: 'output is absent or not a schema',
  JC0007: 'a $ref resolves neither within the document nor against the registered schemas',
  JC0008: 'http.path is not a valid path template',
  JC0009: 'a path variable, http.in key or http.body names no input member, or a member is mapped to a location it cannot travel in — a header member whose name is not an HTTP token, or is a field the transport or the binding writes itself, among them',
  JC0010: 'two operations share method and canonical path shape',
  JC0011: 'errors is malformed: not an object, a code is not lowercase words of letters, digits, hyphens and underscores starting with a letter, dotted for namespacing (^[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*$; a "/" is refused — message ids are contract/error/<code>), a status is not a 400–599 integer (a declared failure answers a client or server error), or a schema is not a schema',
  JC0012: 'http.method is not an uppercase token of the supported set or binds a command to HEAD, http.status is not a 200–299 integer or is 204/205 over an output that cannot be null, or http.media is not a media type',
  JC0013: 'an unknown member in a closed object (the document root, an operation, policy, http, limits, retry, or an error declaration)',
  JC0014: 'a policy member is mistyped or outside its declared set',
  JC0015: 'id, version, compat or an operation doc is mistyped',
  JC0016: 'an operation bound to GET, HEAD or OPTIONS carries a body-located member — a body those methods never carry',
  JC0017: 'an opaque operation (a non-JSON http.media) declares a body-located member — its body is bytes the contract never decodes, so the member could never be validated',
  JC0018: 'a subscribe operation declares a policy.task other than switch — a subscription slot is replaced, never queued',
  JC0019: 'a subscribe operation is bound to a method other than GET — a stream is fetched, not sent',
  JC0020: 'a subscribe operation declares a policy.idempotency other than none — a subscription registers, it does not commit',
  JC0021: 'a provider protocol descriptor is malformed or names an undeclared transform capability',
  JC0022: 'an opaque operation declares policy.idempotency other than none, or a policy.retry — its raw path never reads an Idempotency-Key and bytes() never retries, so the handler and the caller own them',
  // ——— projection compile (ContractCompileError, docPath into the contract document) ———
  JC0060: 'the OpenAPI projection met a schema keyword it cannot map honestly: a boolean required (draft-04 style) or a same-document $ref that lands outside $defs (both dropped and reported under lenient), or a components member inside a schema',
  JC0061: 'the public projection is not canonicalizable, so no revision exists — a string with an unpaired surrogate, say; docPath points at the offending value inside the projection',
  // ——— host programming errors (thrown ContractHostError, a TypeError) ———
  JC1001: 'serveHttp, serveLocal or servePort: handlers is not an object, a key names no operation of the contract, a value is not a function, an option (a channel without postMessage, say) is malformed, or an option is outside the binding\'s closed set (named, with the nearest member)',
  JC1002: 'serveHttp, serveLocal or servePort: an operation has no handler (and, on serveHttp, options.partial is not set; an opaque operation needs none on the status-less bindings)',
  JC1003: 'a binding cannot carry a declared feature: an operation declares idempotency and serveHttp was given no ledger',
  JC1004: 'dispatch received a malformed request object (method or url not a string, headers not an object, body not a string, a Uint8Array, an async iterable of Uint8Array chunks, a ReadableStream or null)',
  JC1005: 'a client or the contract effect was asked for an operation the contract does not declare, or invoke was asked for an opaque operation (use client.bytes() — or client.url() for a link — on http; the status-less bindings cannot carry it at all)',
  JC1006: 'ctx.status(n) was called with a status that is not an integer in 200–299, or ctx.header(name, value) with a header the binding derives (content-type, content-length, transfer-encoding, connection, etag, x-jaren-trace), a name that is not an HTTP token, or a value carrying CR, LF or NUL',
  JC1007: 'contractAppBinding: ops names an operation the contract does not declare, or namespace/statePath is malformed',
  JC1008: 'openHttpClient, openPortClient, client.url, createContractEffect, createContractSubscription or a projection (publicProjection, toOpenApi, toTypeScript, toMarkdown, contractTools): an argument or option is malformed (not a compiled contract, fetch/keys/sleep/createTaskEffect/projectError not a function, storage without read/write, a non-object input to url, an ops entry naming no or an opaque operation, a tool name outside ^[a-zA-Z0-9_-]{1,64}$ or shared by two operations); or an invoke ctx that is not an object; a `keys` generator that answers anything but a non-empty header-safe string or a finite number, with no edge whitespace, when a command is invoked — on every client binding, http, port and local alike',
  JC1009: 'encodeSseEvent (the stream wire): an event, id or data string the SSE frame cannot carry — a bare carriage return inside data, a line terminator inside event or id',
  JC1010: 'client.subscribe was asked for an operation that is not a subscribe operation (invoke carries reads and commands; subscribe carries streams)',
  JC1011: 'a ledger commit or fail named a ref that settles no started record: the key expired, was reclaimed under a newer generation, or was settled already — the settlement is refused; the binding reports it to onError and the response still goes out',
  JC1012: 'a provider executor, descriptor host or run capability is malformed',
  JC1013: 'a durable command settlement capability is malformed',
  JC1014: 'continuation host options, key material or JSON input are malformed',
  JC1015: 'a ledger fail(ref, false) carried no response: a non-retryable failure replays its stored response, so it must carry one — the settlement is refused and the claim stays started',
  JC1016: 'verifyHs256Token or hmacSha256Matches: the options, the key material (a Uint8Array of 32–1024 bytes), the clock, the leeway, the audience or issuer, the message or the signature argument is malformed',
  // ——— http request-time (ContractRuntimeError, mapped onto the wire) ———
  JC2001: 'no operation matches the request method and path (404)',
  JC2002: 'the path shape is served under other methods (405, Allow lists them) — HEAD among them only beside a read: a HEAD on a GET-bound command is this code, never an execution',
  JC2003: 'the request body exceeds policy.limits.maxBodyBytes, by content-length or by read length (413)',
  JC2004: 'a body-carrying operation received a content-type that is not its declared media, or a content-encoding other than identity — the binding decodes no content coding (415)',
  JC2005: 'the request body is present and is not valid JSON, or its bytes are not valid UTF-8 (400)',
  JC2006: 'the reassembled input fails the operation\'s input validator (400)',
  JC2007: 'the operation requires an Idempotency-Key header and none was sent (400)',
  JC2008: 'the handler threw a non-declared error, rejected, or returned a hostile value (500; onError sees it)',
  JC2009: 'the idempotency ledger reports the key in progress (retryable) or bound to a different request (mismatch) (409)',
  JC2010: 'the handler value fails the output validator, a declared error\'s details fail its schema, or a raw handler answered a status below 200 or a body under a status that carries none (204, 205, 304) — the server broke the contract (500)',
  JC2011: 'the request path carries a malformed percent-escape, or a segment that decodes to . or .. (400)',
  JC2012: 'the query string is not decodable (400)',
  JC2013: 'the operation has no handler on this partial server (501)',
  JC2014: 'an entity-tag precondition failed: If-Match does not match the tag the handler armed, or If-None-Match matches it on a method other than GET and HEAD (412)',
  JC2015: 'a declared header member is repeated when its schema is scalar, or fails transport decoding (400)',
  JC2016: 'an opaque operation\'s body read as text (readBody) is not valid UTF-8 (400)',
  // ——— client-side (outcomes of invoke; never thrown) ———
  JC2050: 'the input fails the operation\'s input validator, or holds a value the transport cannot carry (an empty, . or .. path variable; a header value with NUL, CR, LF or a character beyond Latin-1, ctx.ifMatch, ctx.ifNoneMatch and ctx.idempotencyKey included; a header item, or an idempotency key, with edge whitespace; a header item with a comma), before anything was sent or any key recorded (kind contract)',
  JC2051: 'the request did not complete: the transport rejected or timed out (kind network, retryable)',
  JC2052: 'the request was cancelled through the caller\'s signal or client.close() (kind cancelled)',
  JC2053: 'a success response is not JSON or fails the operation\'s output validator (kind contract)',
  JC2054: 'the durable idempotency-key storage threw before the request was sent (kind contract)',
  JC2055: 'the server answered a status with a body that is neither a declared error nor a taxonomy error (kind contract; retryable for 5xx and 429)',
  JC2056: 'negotiation: the server does not answer a jaren-contract description at the well-known path, or describes another contract id',
  JC2057: 'negotiation: the server speaks a version neither end declares compatible',
  JC2058: 'the host threw while invoking an operation through the contract effect — projected into an outcome, never a string',
  JC2059: 'the server refused the request — status 401, 403 or 407 — with a body that is neither a declared error nor a taxonomy error (kind contract; not retryable)',
  JC2060: 'negotiation: the well-known path answered 401, 403 or 407 — a host or proxy in front refused the read, so whether the server describes the contract is not known',
  // ——— port/local bindings (outcomes of invoke or wire error frames; never thrown) ———
  JC2070: 'the handler failed on a local or port serving host: it threw a non-declared error, rejected, answered an undeclared code, or broke its output or error-details schema (kind contract; onError sees the cause)',
  JC2071: 'a request frame names no operation this channel serves (unknown, or opaque — a port carries JSON only)',
  JC2072: 'a port request got no answer within timeoutMs (kind network, retryable)',
  JC2073: 'a response frame addressed to this client does not match the frame grammar (kind contract)',
  JC2074: 'the channel refused the request frame — closed or detached (kind network)',
  // ——— stream binding (outcomes of subscribe, or wire error events; never thrown) ———
  JC2090: 'the server answered a subscribe request with a non-stream response (kind contract)',
  JC2091: 'a snapshot fails the operation\'s output validator — the server broke the contract; the stream ends with an error event carrying this code',
  JC2092: 'a stream event\'s seq is not strictly greater than the last one delivered (kind contract, client-side)',
  JC2093: 'the stream ended with a server error event whose code the operation does not declare (kind contract; a declared code is a failure outcome under its own code)',
  JC2094: 'the stream went silent for twice policy.stream.heartbeatMs (kind network, client-side)',
  JC2095: 'a requested resume was refused — informational, carried as resumed:false in the fresh snapshot\'s event data, never an outcome',
  JC2096: 'the stream\'s bounded queue would overflow — the consumer reads slower than the source emits, or a replay page outran it (kind network, retryable; the stream ends with an error event carrying this code and the carrier tears the connection down)',
  JC2097: 'the client\'s reconnect budget is exhausted: every attempt after a network loss failed the same way (kind network, not retryable; details carry the attempts made and the last network code, client-side)',
  JC2098: 'one stream frame is larger than the whole byte bound of the stream\'s queue, so no consumer could be handed it (kind contract, not retryable; the stream ends with an error event carrying this code, and a reconnecting client does not retry it — raise streamLimits.queue.bytes or emit smaller frames)',
  JC2110: 'a durable command was refused or failed validation',
  JC2120: 'a continuation token has malformed encoding, JSON, shape, version or algorithm',
  JC2121: 'a continuation exceeds its byte, depth or value limit',
  JC2122: 'continuation authentication failed or its key id is unknown',
  JC2123: 'a continuation is outside its issued-to-expiry interval',
  JC2124: 'a continuation does not match the expected scope, query or ordering',
  JC2140: 'a bearer token is malformed: not a string of three canonical base64url segments, a header or payload that is not a UTF-8 JSON object, or an exp or nbf that is not a NumericDate',
  JC2141: 'a bearer token header names an algorithm other than HS256 (none among them), or crit extensions',
  JC2142: 'a bearer token signature does not match the HS256 MAC of its signing input under the host key',
  JC2143: 'a bearer token has expired: now is at or after exp plus the leeway',
  JC2144: 'a bearer token is not yet valid: now is before nbf minus the leeway',
  JC2145: 'a bearer token is not for the expected audience, or not from the expected issuer',
  JC2146: 'a bearer token is longer than 16384 characters',
});

/**
 * A defect in the contract document itself, raised while
 * `compileContract` compiles it. Every instance carries the JSON
 * Pointer of the offending member as `docPath` (`''` is the document
 * root; an operation id is one reference token, so a dotted id such as
 * `product.save` appears unescaped and only `~` and `/` are escaped per
 * RFC 6901). The codes are `JC0001–JC0049` (docs/CONTRACT-FORMAT.md §6).
 */
export class ContractCompileError extends CodedError {
  /**
   * @param {string} code
   * @param {string} reason - The bare reason; `message` is composed per
   *   the coded contract.
   * @param {string} [docPath] - JSON Pointer into the contract document;
   *   `''` is the document root, `undefined` means no location.
   * @param {Error} [cause]
   */
  constructor(code, reason, docPath, cause) {
    super('ContractCompileError', code, reason, docPath,
      cause !== undefined ? { cause } : undefined);
  }
}

/**
 * A request-time failure (`JC2xxx`) as it exists in-process before a
 * binding maps it onto its wire: a stable `code`, a `msgid`
 * (`contract/<slug>`) with `params` for the locale catalogs, and the
 * transport hints a binding may carry (`status`, `retryable`). It has no
 * document location — a request is not a document — so `docPath` is
 * always `undefined`. Never thrown across a binding: a binding settles
 * it into a wire error.
 */
export class ContractRuntimeError extends CodedError {
  /**
   * @param {string} code
   * @param {string} reason - The bare English reason; `message` is
   *   composed per the coded contract.
   * @param {{ msgid: string, params?: Record<string, unknown>, status?: number, retryable?: boolean, cause?: unknown }} options
   *   `msgid` is the catalog key; `cause` is installed as an own property
   *   exactly when the key is present (`hasOwn` form).
   */
  constructor(code, reason, options) {
    super('ContractRuntimeError', code, reason, undefined,
      options !== undefined && Object.hasOwn(options, 'cause') ? { cause: options.cause } : undefined);
    /** @type {string} */
    this.msgid = options.msgid;
    /** @type {Record<string, unknown>} */
    this.params = options.params ?? {};
    /** @type {number | undefined} */
    this.status = options.status;
    /** @type {boolean | undefined} */
    this.retryable = options.retryable;
  }
}

/**
 * A host programming error at a binding's construction or use — a
 * handler table that names no operation, a missing ledger for a declared
 * idempotency policy, a malformed request object handed to `dispatch`, a
 * `ctx.status` outside 2xx. `TypeError`, thrown, never a wire response:
 * the mistake is the host's, not the request's. The codes are
 * `JC1001–JC1049` (docs/CONTRACT-FORMAT.md §7).
 */
export class ContractHostError extends TypeError {
  /**
   * @param {string} code
   * @param {string} reason - The bare reason; `message` is `${code}: ${reason}`.
   */
  constructor(code, reason) {
    super(`${code}: ${reason}`);
    this.name = 'ContractHostError';
    /** @type {string} */
    this.code = code;
    /** @type {string} */
    this.reason = reason;
  }
}

/**
 * A declared operation failure as a handler returns it: pure JSON — the
 * declared error `code`, the catalog `params` for its message, the wire
 * `details` (validated against the declaration's schema when it has
 * one) and whether the caller may retry. Made by `ContractFailure` and
 * recognized by identity, never by shape: a hostile handler value cannot
 * forge one and classifying it reads no property.
 * @typedef {Object} ContractFailureValue
 * @property {string} code
 * @property {Readonly<Record<string, unknown>>} params
 * @property {unknown} details - `undefined` when the failure carries none
 * @property {boolean | null} retryable - `null` defers to the operation's retry policy
 * @property {number} [retryAfterMs] - the backoff hint a retryable failure
 *   carries to the HTTP wire as `retry-after` (seconds, rounded up); present
 *   only when given
 */

/** The identity brand of every value `ContractFailure` produced. */
const failures = new WeakSet();

/**
 * Make a declared failure value: what a handler returns (or `ctx.fail`
 * returns for it) to answer with one of the operation's declared error
 * codes. A branded plain-object factory, not a class: the value crosses
 * no binding as an `Error` and carries only JSON.
 * @param {string} code - A code the operation declares in `errors`
 * @param {Record<string, unknown>} [params] - Message parameters for the catalog
 * @param {unknown} [details] - The wire `details` member
 * @param {{ retryable?: boolean, retryAfterMs?: number }} [options] - a
 *   closed set: `retryable` overrides the default taken from the
 *   operation's `policy.retry.on`; `retryAfterMs`, a non-negative integer,
 *   is the backoff a retryable failure asks for — the HTTP binding sends it
 *   as `retry-after` in whole seconds, rounded up
 * @returns {ContractFailureValue}
 */
export function ContractFailure(code, params, details, options) {
  let retryAfterMs;
  if (options !== undefined && options !== null) {
    if (!isPlainOptions(options)) throw new TypeError('ctx.fail: options must be a plain object { retryable?, retryAfterMs? }');
    for (const key of Object.keys(options)) {
      if (key !== 'retryable' && key !== 'retryAfterMs') {
        throw new TypeError(`ctx.fail: options has no member '${key}' (it reads retryable and retryAfterMs)`);
      }
    }
    if (options.retryable !== undefined && options.retryable !== null && typeof options.retryable !== 'boolean') {
      throw new TypeError(`ctx.fail: retryable must be a boolean, got ${typeof options.retryable}`);
    }
    retryAfterMs = options.retryAfterMs;
    if (retryAfterMs !== undefined && (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0)) {
      throw new TypeError(`ctx.fail: retryAfterMs must be a non-negative integer of milliseconds, got ${String(retryAfterMs)}`);
    }
  }
  const value = Object.freeze({
    code,
    params: Object.freeze(params === undefined || params === null ? {} : { ...params }),
    details,
    retryable: options !== undefined && options !== null && typeof options.retryable === 'boolean' ? options.retryable : null,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
  failures.add(value);
  return value;
}

/**
 * True exactly for a value `ContractFailure` produced. Reads nothing
 * from the value, so it is total for a hostile object.
 * @param {unknown} value
 * @returns {value is ContractFailureValue}
 */
export function isContractFailure(value) {
  return (typeof value === 'object' && value !== null) && failures.has(value);
}
