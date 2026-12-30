//@ts-check
/**
 * @file The wire shapes of the HTTP server binding: the request-time
 * error taxonomy as data (code → status, msgid, retryable), the error
 * body every non-2xx JSON response carries, header reading, media
 * matching, entity-tag comparison and the query decoder. Nothing here
 * calls a handler or touches a ledger; `dispatch.js` composes these.
 *
 * Every response header name is lowercase; every error response carries
 * `x-jaren-trace` (the server trace, `requestId` in the body) and
 * `cache-control: no-store`. A message is rendered from the msgid
 * through the catalog and never interpolates a request value — the
 * parameters are the operation id, a declared limit, a media type, a
 * method list, a declared header name or a declared error code
 * (docs/CONTRACT-FORMAT.md §7).
 */

import { isJsonValue, setObjectMember } from '@jarenjs/core/object';
import { escapePointerToken } from '@jarenjs/core/string';

import { contractCatalogEn } from '../messages.js';

/**
 * A request as the binding sees it — what an adapter builds and what a
 * test hands to `dispatch` directly. `url` is origin-less: the path plus
 * an optional `?query`; header names are lowercase; a header value is a
 * string, or an array of strings when the adapter can see repeated field
 * lines; `body` is the text or bytes as received, or a pull source of
 * chunks (an async iterable, or a Web `ReadableStream` the dispatcher
 * normalizes) the pipeline drains under the operation's limit for a
 * JSON operation and hands an opaque handler one chunk at a time
 * (`null` for none); `signal` is the request's abort signal when the
 * host has one; `request` is the host's own per-request value (a
 * framework-decorated principal, say) — never read by the binding, it
 * reaches `identify` as `meta.request`.
 * @typedef {Object} HttpRequest
 * @property {string} method
 * @property {string} url
 * @property {Readonly<Record<string, string | readonly string[]>>} headers
 * @property {string | Uint8Array | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null} body
 * @property {AbortSignal | null} [signal]
 * @property {unknown} [request]
 */

/**
 * A response as the binding answers it: a status, lowercase header names,
 * and a body that is a string (JSON text), bytes (an opaque operation), a
 * pull source of chunks (an opaque handler's streamed body: the adapter
 * writes it chunk by chunk behind the socket's backpressure and cancels
 * it once when the peer goes away) or `null` (HEAD, 204, 304). A
 * streaming response (a subscribe operation
 * under `accept: text/event-stream`) carries `body: null` plus `stream`:
 * the adapter writes the headers, then MUST call `stream` exactly once
 * with its sink — the pump writes SSE text through `sink.write` and
 * calls `sink.end()` when the stream terminates. The sink is a
 * `SinkLike<string>` (`@jarenjs/core/async`): `write` may answer a
 * promise that settles when the platform has taken the chunk — a Node
 * response that answered `false` resolves on `drain`; a Web stream
 * bridge resolves on the consumer's pull — and the pump writes the next
 * chunk only after that; the optional `abort(reason)` is how the pump
 * tears the carrier down when it must. The pump answers `{ stop, done }`:
 * `stop()` ends the stream when the consumer cancels, `done` settles
 * once the subscription is released and the sink has ended.
 * @typedef {Object} HttpResponse
 * @property {number} status
 * @property {Readonly<Record<string, string | readonly string[]>>} headers - a
 *   list value is a field that repeats on the wire (`set-cookie`)
 * @property {string | Uint8Array | AsyncIterable<Uint8Array> | null} body
 * @property {(sink: import('@jarenjs/core/async').SinkLike<string>) => { stop: () => void, done: Promise<void> }} [stream]
 */

/**
 * The wire-error body of every non-2xx JSON response.
 * @typedef {Object} WireErrorBody
 * @property {string} code - a `JC2xxx` code, or the declared error code
 * @property {string} message
 * @property {string} requestId - the server trace (`x-jaren-trace`)
 * @property {unknown} [details]
 * @property {boolean} retryable
 */

/**
 * The taxonomy row of one request-time code.
 * @typedef {{ status: number, msgid: string, retryable: boolean }} WireErrorRow
 */

/**
 * Whether a string can travel as an HTTP field value: horizontal tab and
 * the visible range of Latin-1, nothing else. Node's `http` and undici
 * refuse any other control character and DEL when the message is written,
 * and `Headers` anything beyond Latin-1 — so the client checks a header
 * member before it sends and the server checks a handler's header before
 * it answers, with this one rule.
 * @param {string} value
 * @returns {boolean}
 */
export function isFieldValue(value) {
  return !/[^\t\x20-\x7e\x80-\xff]/.test(value);
}

/**
 * The request-time taxonomy as data: code → `{ status, msgid, retryable }`.
 * The normative table is docs/CONTRACT-FORMAT.md §7; a test holds the
 * two equal, and equal to `CONTRACT_CODES` and the English catalog. The
 * client binding assembles outcomes from exactly these statuses.
 */
export const HTTP_ERRORS = Object.freeze({
  JC2001: Object.freeze({ status: 404, msgid: 'contract/not-found', retryable: false }),
  JC2002: Object.freeze({ status: 405, msgid: 'contract/method-not-allowed', retryable: false }),
  JC2003: Object.freeze({ status: 413, msgid: 'contract/body-too-large', retryable: false }),
  JC2004: Object.freeze({ status: 415, msgid: 'contract/unsupported-media', retryable: false }),
  JC2005: Object.freeze({ status: 400, msgid: 'contract/malformed-json', retryable: false }),
  JC2006: Object.freeze({ status: 400, msgid: 'contract/invalid-input', retryable: false }),
  JC2007: Object.freeze({ status: 400, msgid: 'contract/idempotency-key-required', retryable: false }),
  JC2008: Object.freeze({ status: 500, msgid: 'contract/handler-failed', retryable: false }),
  JC2009: Object.freeze({ status: 409, msgid: 'contract/idempotency-conflict', retryable: false }),
  JC2010: Object.freeze({ status: 500, msgid: 'contract/invalid-output', retryable: false }),
  JC2011: Object.freeze({ status: 400, msgid: 'contract/malformed-path', retryable: false }),
  JC2012: Object.freeze({ status: 400, msgid: 'contract/malformed-query', retryable: false }),
  JC2013: Object.freeze({ status: 501, msgid: 'contract/not-implemented', retryable: false }),
  JC2014: Object.freeze({ status: 412, msgid: 'contract/precondition-failed', retryable: false }),
  JC2015: Object.freeze({ status: 400, msgid: 'contract/invalid-header', retryable: false }),
  JC2016: Object.freeze({ status: 400, msgid: 'contract/malformed-body', retryable: false }),
});

/** The msgid of a declared operation error that has no message of its own. */
export const HANDLER_ERROR_MSGID = 'contract/handler-error';

/** The default well-known negotiation path, served by `serveHttp` and asked by the client. */
export const WELL_KNOWN_PATH = '/.well-known/jaren-contract';

/** The default JSON media of the binding. */
export const JSON_MEDIA = 'application/json';

/** The response `content-type` of a JSON body. */
export const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** The catalog fallback for a code that renders in no catalog. */
const NO_MESSAGE = 'request failed';

//#region messages

/**
 * A compiled catalog: msgid → render.
 * @typedef {Readonly<Record<string, (params: object, error?: object) => string>>} Catalog
 */

/**
 * Render a message: the host catalog first, the English catalog second,
 * a fixed fallback last. TOTAL: a rendering closure that throws yields
 * the fallback rather than escaping into the response path.
 * @param {Catalog | null} catalog - the host catalog, or null for English only
 * @param {string} msgid
 * @param {Record<string, unknown>} params
 * @returns {string}
 */
export function renderMessage(catalog, msgid, params) {
  let render = catalog !== null && Object.hasOwn(catalog, msgid) ? catalog[msgid] : undefined;
  if (render === undefined && Object.hasOwn(contractCatalogEn, msgid)) render = contractCatalogEn[msgid];
  if (render === undefined) return NO_MESSAGE;
  try {
    const text = render(params);
    return typeof text === 'string' ? text : NO_MESSAGE;
  }
  catch {
    return NO_MESSAGE;
  }
}

/**
 * The message of a declared operation error, as every server-side
 * binding renders it: `contract/error/<code>` from the host catalog when
 * it defines one, else the generic `contract/handler-error` — with the
 * failure's own params plus `op` and `code`.
 * @param {Catalog | null} catalog
 * @param {string} op - the operation id
 * @param {string} code - the declared error code
 * @param {Readonly<Record<string, unknown>>} params
 * @returns {string}
 */
export function declaredMessage(catalog, op, code, params) {
  const messageParams = { ...params, op, code };
  const own = catalog !== null ? catalog[`contract/error/${code}`] : undefined;
  return own !== undefined
    ? renderMessage(catalog, `contract/error/${code}`, messageParams)
    : renderMessage(catalog, HANDLER_ERROR_MSGID, messageParams);
}

//#endregion

//#region headers

/**
 * The single string value of a header: a repeated field is combined with
 * `, ` (RFC 9110 §5.3), an absent one is `undefined`. For the protocol
 * headers the binding itself reads (`content-type`, `content-length`,
 * `content-encoding`, `idempotency-key`, `if-match`, `if-none-match`).
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @param {string} name - lowercase
 * @returns {string | undefined}
 */
export function headerValue(headers, name) {
  const v = headers[name];
  if (v === undefined || typeof v === 'string') return v;
  if (Array.isArray(v)) {
    if (v.length === 0) return undefined;
    if (v.length === 1) return typeof v[0] === 'string' ? v[0] : undefined;
    let out = '';
    for (let i = 0; i < v.length; i++) {
      if (typeof v[i] !== 'string') return undefined;
      out += i === 0 ? v[i] : ', ' + v[i];
    }
    return out;
  }
  return undefined;
}

/**
 * The declared `content-length` as a non-negative integer, or `-1` when
 * absent or not a plain decimal number (a malformed value never blocks
 * the read-length check that follows).
 * @param {Readonly<Record<string, string | readonly string[]>>} headers
 * @returns {number}
 */
export function contentLength(headers) {
  const raw = headerValue(headers, 'content-length');
  if (raw === undefined || raw.length === 0 || raw.length > 15) return -1;
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i) - 48;
    if (c < 0 || c > 9) return -1;
    n = n * 10 + c;
  }
  return n;
}

/**
 * Whether a `content-type` names the operation's media: type/subtype
 * compared case-insensitively, parameters ignored, a `+json`
 * structured-syntax suffix accepted for `application/json`, and a
 * declared `type/*` RANGE satisfied by any subtype of that type.
 * @param {string | undefined} contentType
 * @param {string} media - the operation's declared media
 * @returns {boolean}
 */
export function mediaMatches(contentType, media) {
  if (contentType === undefined) return false;
  const bare = bareMedia(contentType);
  const want = bareMedia(media);
  if (bare === want) return true;
  // a `type/*` RANGE admits every subtype of that type, and nothing else
  if (want.endsWith('/*')) return bare.startsWith(want.slice(0, -1)) && bare.length > want.length - 1;
  return want === JSON_MEDIA && bare.endsWith('+json') && bare.indexOf('/') !== -1;
}

/**
 * `type/subtype` of a media type, lowercased, parameters and whitespace
 * dropped — what `mediaMatches` compares, and what the diff compares a
 * declared media by.
 * @param {string} value
 * @returns {string}
 */
export function bareMedia(value) {
  const semi = value.indexOf(';');
  return (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
}

/**
 * The byte length of a body — text measured as UTF-8. Cheap on the
 * common path: a string shorter than the limit in code units cannot
 * exceed it, and one longer than a third of the limit in code units is
 * measured exactly only when it could.
 * @param {string | Uint8Array} body
 * @param {number} limit
 * @returns {boolean} true when the body exceeds `limit` bytes
 */
export function exceedsBytes(body, limit) {
  if (typeof body !== 'string') return body.byteLength > limit;
  const units = body.length;
  if (units * 3 <= limit) return false;
  if (units > limit) return true;
  return new TextEncoder().encode(body).byteLength > limit;
}

//#endregion

//#region entity tags

/**
 * Parse an `If-Match`/`If-None-Match` field into its opaque tags. `*` sets
 * `any`; commas inside quoted tags are retained. A weak indicator is dropped
 * (`W/"x"` → `x`) — the caller decides weak/strong comparison because a
 * strong comparison must reject weak tags, which `weak[i]` records.
 * @param {string} value
 * @returns {{ any: boolean, tags: string[], weak: boolean[] }}
 */
export function parseEntityTags(value) {
  /** @type {string[]} */
  const tags = [];
  /** @type {boolean[]} */
  const weak = [];
  let any = false;
  let start = 0;
  let quoted = false;
  for (let i = 0; i <= value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22) quoted = !quoted;
    if (i < value.length && (code !== 0x2c || quoted)) continue;
    let part = value.slice(start, i).trim();
    start = i + 1;
    if (part === '*') {
      any = true;
      continue;
    }
    let isWeak = false;
    if (part.startsWith('W/') || part.startsWith('w/')) {
      isWeak = true;
      part = part.slice(2);
    }
    if (part.length >= 2 && part.charCodeAt(0) === 0x22 && part.charCodeAt(part.length - 1) === 0x22) {
      part = part.slice(1, -1);
    }
    else if (part.length === 0) continue;
    tags.push(part);
    weak.push(isWeak);
  }
  return { any, tags, weak };
}

/**
 * Whether a conditional header matches the tag the handler armed.
 * Weak comparison ignores the weak indicators (RFC 9110 §8.8.3.2);
 * strong comparison requires both tags strong.
 * @param {string} header - the raw `if-match`/`if-none-match` value
 * @param {string} tag - the armed opaque tag
 * @param {boolean} tagStrong - whether the armed tag is strong
 * @param {boolean} strong - strong comparison
 * @returns {boolean}
 */
export function entityTagMatches(header, tag, tagStrong, strong) {
  const parsed = parseEntityTags(header);
  if (parsed.any) return true;
  for (let i = 0; i < parsed.tags.length; i++) {
    if (parsed.tags[i] !== tag) continue;
    if (!strong || (tagStrong && !parsed.weak[i])) return true;
  }
  return false;
}

/**
 * The `etag` header value of an armed tag.
 * @param {string} tag
 * @param {boolean} strong
 * @returns {string}
 */
export function formatEntityTag(tag, strong) {
  return (strong ? '"' : 'W/"') + tag + '"';
}

//#endregion

//#region query

/**
 * Decode a query string into the declared members of an input object:
 * only declared names are set (an undeclared key is never merged, so no
 * request can smuggle a member); JSON members decode exactly one value,
 * scalar members are last-wins; a `+` is a
 * space and escapes decode as `application/x-www-form-urlencoded`
 * (`URLSearchParams`). Returns `false` when the query is not decodable
 * (malformed percent-escape, UTF-8 or JSON, or a repeated JSON member)
 * — the `JC2012` case.
 * @param {string} query - the part after `?`, possibly empty
 * @param {ReadonlySet<string>} declared - the query member names
 * @param {Record<string, unknown>} out - the input object under assembly
 * @param {ReadonlySet<string>} json - schema-directed JSON members
 * @returns {boolean} false when not decodable
 */
export function decodeQuery(query, declared, out, json) {
  if (query.length === 0) return true;
  // URLSearchParams never throws: it keeps a malformed escape as its
  // literal text and replaces invalid UTF-8; both are "not decodable"
  // for a contract, so they are detected first (only when an escape is
  // present) with the strict decoder
  if (query.indexOf('%') !== -1) {
    try {
      decodeURIComponent(query);
    }
    catch {
      return false;
    }
  }
  const params = new URLSearchParams(query);
  for (const [name, value] of params) {
    if (!declared.has(name)) continue;
    if (json.has(name)) {
      // One JSON value per declared structured member. Scalar strings
      // are untouched; repeated JSON members are ambiguous and refused.
      const values = params.getAll(name);
      if (values.length !== 1) return false;
      try { setObjectMember(out, name, JSON.parse(value)); }
      catch { return false; }
      continue;
    }
    setObjectMember(out, name, value);
  }
  return true;
}

/**
 * What a closed query refuses (`serveHttp`'s `closedQuery`): every key
 * no query member declares, and every declared member the query carries
 * again with a different value (a repeat of the same decoded value reads
 * alike whichever occurrence a reader takes, and passes), in query
 * order, each name once — as validation records (`instancePath` the
 * RFC 6901 pointer of the name, `keyword` `undeclared` or `repeated`)
 * for the `JC2006` answer. Read only after `decodeQuery` accepted the
 * query, so a malformed query and a repeated JSON member stay `JC2012`.
 * @param {string} query - the part after `?`, possibly empty
 * @param {ReadonlySet<string>} declared - the query member names
 * @returns {{ instancePath: string, keyword: 'undeclared' | 'repeated' }[]} empty when nothing is refused
 */
export function closedQueryViolations(query, declared) {
  /** @type {{ instancePath: string, keyword: 'undeclared' | 'repeated' }[]} */
  const out = [];
  if (query.length === 0) return out;
  /** @type {Map<string, string>} the first value of each declared member */
  const first = new Map();
  const named = new Set();
  for (const [name, value] of new URLSearchParams(query)) {
    const undeclared = !declared.has(name);
    if (!undeclared) {
      const was = first.get(name);
      if (was === undefined) {
        first.set(name, value);
        continue;
      }
      if (was === value) continue;
    }
    if (named.has(name)) continue;
    named.add(name);
    out.push({ instancePath: '/' + escapePointerToken(name), keyword: undeclared ? 'undeclared' : 'repeated' });
  }
  return out;
}

//#endregion

//#region validation

/**
 * The verdict of a compiled validator under either contract: the
 * default `{ valid, errors }` or a host-injected boolean validator.
 * TOTAL: a validator that throws is a failed verdict carrying the throw.
 * Shared by the server pipeline and the client.
 * @param {(value: unknown) => any} validate
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: any[], thrown: unknown }}
 */
export function verdict(validate, value) {
  try {
    const r = validate(value);
    if (typeof r === 'boolean') return { valid: r, errors: [], thrown: undefined };
    if (r !== null && typeof r === 'object' && typeof r.valid === 'boolean') {
      return { valid: r.valid, errors: Array.isArray(r.errors) ? r.errors : [], thrown: undefined };
    }
    return { valid: false, errors: [], thrown: undefined };
  }
  catch (err) {
    return { valid: false, errors: [], thrown: err };
  }
}

//#endregion

//#region the error response

/**
 * The details member of a validation failure by policy: `none` → absent,
 * `paths` → `[{ path, keyword }]`, `full` → the validator's own error
 * records (`toJSON()` when it has one) with their `params`.
 * @param {'none' | 'paths' | 'full'} policy
 * @param {any[]} errors - the validator's error list
 * @returns {unknown}
 */
export function projectValidationDetails(policy, errors) {
  if (policy === 'none' || !Array.isArray(errors)) return undefined;
  const out = new Array(errors.length);
  for (let i = 0; i < errors.length; i++) {
    const e = errors[i];
    if (policy === 'paths') {
      out[i] = {
        path: e !== null && typeof e === 'object' && typeof e.instancePath === 'string' ? e.instancePath : '',
        keyword: e !== null && typeof e === 'object' && typeof e.keyword === 'string' ? e.keyword : 'unknown',
      };
    }
    else {
      out[i] = e !== null && typeof e === 'object' && typeof e.toJSON === 'function' ? e.toJSON() : e;
    }
  }
  return out;
}

/**
 * Build the wire-error body and the response around it. `override` is the
 * host's `errorBody` option: called with the wire record (the body plus
 * `status`) and the request context; TOTAL — a projector that throws or
 * returns a non-JSON value falls back to the wire-error shape.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {string} trace
 * @param {unknown} details - `undefined` for none
 * @param {boolean} retryable
 * @param {Readonly<Record<string, string>> | null} extraHeaders - `allow`, `retry-after`, `etag`
 * @param {((wire: WireErrorBody & { status: number }, ctx: any) => unknown) | null} override
 * @param {any} ctx - the request context, or null before an operation matched
 * @returns {HttpResponse}
 */
export function errorResponse(status, code, message, trace, details, retryable, extraHeaders, override, ctx) {
  /** @type {WireErrorBody & { status: number }} */
  const wire = details === undefined
    ? { code, message, requestId: trace, retryable, status }
    : { code, message, requestId: trace, details, retryable, status };
  let body;
  if (override !== null) {
    try {
      const projected = override(wire, ctx);
      body = projected !== undefined && isJsonValue(projected) ? projected : null;
    }
    catch {
      body = null;
    }
  }
  else body = null;
  if (body === null) {
    body = details === undefined
      ? { code, message, requestId: trace, retryable }
      : { code, message, requestId: trace, details, retryable };
  }
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': JSON_CONTENT_TYPE,
    'x-jaren-trace': trace,
    'cache-control': 'no-store',
  };
  if (extraHeaders !== null) {
    const names = Object.keys(extraHeaders);
    for (let i = 0; i < names.length; i++) headers[names[i]] = extraHeaders[names[i]];
  }
  return { status, headers, body: JSON.stringify(body) };
}

//#endregion
