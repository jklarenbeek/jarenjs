//@ts-check
/**
 * @file `compileContract`: a `$contract` document (docs/CONTRACT-FORMAT.md
 * §2) becomes a frozen `Contract` — per-operation validators, transport
 * normalizers, the materialized HTTP binding with every default resolved,
 * and one path matcher over the operation table.
 *
 * Two stages, like every compiler in the suite: everything is decided
 * here, once; nothing that runs per request allocates or re-reads the
 * document. The document is TRUSTED input but is still read totally: it
 * is first snapshotted through guarded access into plain JSON (a
 * throwing accessor, a non-JSON member or a cycle is `JC0001` at the
 * member), then validated rule by rule against a CLOSED vocabulary
 * (`JC0013` — a silently ignored `policy` member is a behavior bug), and
 * only then compiled. Every refusal is a `ContractCompileError` with the
 * `docPath` of the member at fault.
 *
 * `$ref` resolution rides the validator: the document is registered under
 * a synthetic id and each operation schema is compiled as a `$ref` into
 * it, so `#/$defs/Product` means the contract's own `$defs` and an
 * absolute `$id` means one of `options.schemas`. A `$ref` written inside
 * one of those reads against its own document wherever the contract reads
 * it (`followRef`), and an operation schema that is a run of `$ref`s
 * leaving the document compiles from the `$ref` that leaves it, as a
 * validator holding the other document compiles it. Unresolved is
 * `JC0007` at compile — never at request time.
 */

import { isJsonObject, setObjectMember, deepFreeze } from '@jarenjs/core/object';
import { splitNullable, ANNOTATION_KEYWORDS } from '@jarenjs/core/schema';
// the core validator: this module holds no query engine; `./compile-query.js`
// hands it the validator that also compiles `$query`
import { JarenValidator } from '@jarenjs/validate/core';
import {
  collectSameDocumentAnchors, resolveSameDocumentRef,
  indexSchemaResources, resolveSchemaReference,
} from '@jarenjs/validate/references';
import { encodeJSONPointerSegment, parseJSONPointer } from '@jarenjs/json/pointer';

import { ContractCompileError } from './errors.js';
import { keepScope, heldRefUri } from './held.js';
import { CONTRACT_GRAMMARS } from './grammars.js';
import { compatEntryKind, isNumericVersion } from './compat.js';

export { CONTRACT_GRAMMARS };
import { parsePathTemplate, pathShape, compileRoutes } from '@jarenjs/core/route';
import { describeContract } from './describe.js';
import { contractRevision } from './revision.js';

//#region vocabulary

const CONTRACT_VERSION = '0.1';

const ROOT_MEMBERS = new Set(['$contract', 'id', 'version', 'compat', '$defs', 'operations']);
const OP_MEMBERS = new Set(['kind', 'input', 'output', 'errors', 'policy', 'http', 'doc']);
const POLICY_MEMBERS = new Set(['task', 'idempotency', 'revision', 'cache', 'limits', 'errors', 'retry', 'stream', 'audience']);
const LIMITS_MEMBERS = new Set(['maxBodyBytes']);
const STREAM_MEMBERS = new Set(['resume', 'heartbeatMs', 'maxPatchBytes']);
const POLICY_ERRORS_MEMBERS = new Set(['details']);
const RETRY_MEMBERS = new Set(['max', 'on']);
const HTTP_MEMBERS = new Set(['method', 'path', 'in', 'body', 'status', 'media']);
const ERROR_DECL_MEMBERS = new Set(['status', 'schema']);

const KINDS = Object.freeze(['read', 'command', 'subscribe']);
const TASKS = Object.freeze(['switch', 'exhaust', 'concat', 'parallel']);
const IDEMPOTENCY = Object.freeze(['none', 'optional', 'required']);
const CACHE = Object.freeze(['none', 'revision']);
const RESUME = Object.freeze(['snapshot', 'replay']);
const DETAILS = Object.freeze(['none', 'paths', 'full']);
const AUDIENCES = Object.freeze(['public', 'server']);
const METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const LOCATIONS = Object.freeze(['path', 'query', 'header', 'body']);

/** RFC 9110 §5.6.2's `token`: what a header field name may be. */
const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Header names an input member cannot travel under. The transport's own —
 * fetch refuses `content-length`, `expect`, `keep-alive`,
 * `transfer-encoding` and `upgrade`, and replaces `connection` and `host`
 * — and the binding's own, which the client writes itself: the body's
 * media, the idempotency key, the entity-tag preconditions, and a
 * stream's `accept` and resume cursor. A member under one of them failed
 * every call, or was silently replaced.
 */
const RESERVED_HEADERS = new Set([
  'connection', 'content-length', 'expect', 'host', 'keep-alive', 'transfer-encoding', 'upgrade',
  'accept', 'content-type', 'idempotency-key', 'if-match', 'if-none-match', 'last-event-id',
]);

/**
 * Whether a schema's own keywords leave `null` possible — the check a
 * 204/205 binding needs: `false` only where `type`, `const` or `enum`
 * exclude it outright (an applicator is not second-guessed).
 * @param {unknown} schema
 * @returns {boolean}
 */
function admitsNull(schema) {
  if (typeof schema === 'boolean') return schema;
  if (!isJsonObject(schema)) return true;
  if (Object.hasOwn(schema, 'const')) return schema.const === null;
  if (Array.isArray(schema.enum)) return schema.enum.includes(null);
  if (typeof schema.type === 'string') return schema.type === 'null';
  if (Array.isArray(schema.type)) return schema.type.includes('null');
  return true;
}

const DEFAULT_MAX_BODY_BYTES = 1048576;
const DEFAULT_MEDIA = 'application/json';
const STREAM_MEDIA = 'text/event-stream';
const DEFAULT_STATUS = 200;
const DEFAULT_ERROR_STATUS = 400;
const DEFAULT_HEARTBEAT_MS = 15000;

/** The contract `id`: an identifier that may carry hyphens. */
const CONTRACT_ID = new RegExp(CONTRACT_GRAMMARS.contractId);
/** An operation id: dotted lowercase words. */
const OP_ID = new RegExp(CONTRACT_GRAMMARS.operationId);
/** A declared error code: lowercase words, hyphenated or underscored —
 * the underscore is admitted so a product migrating a `snake_case` wire
 * does not have to rename its codes and keep a mapping table in every
 * compatibility adapter (§6) — and dotted for namespacing. */
const ERROR_CODE = new RegExp(CONTRACT_GRAMMARS.errorCode);
/** A media type: `type/subtype` with optional parameters. */
const MEDIA_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;.*)?$/;

/** A media RANGE: `type/*`, no parameters — an opaque operation whose
 * exact subtype is decided by the stored object (§4.5). */
const MEDIA_RANGE = /^[A-Za-z0-9!#$&^_.+-]+\/\*$/;

/** JSON-value keywords whose content is data, not schema — not walked for `$ref`. */
const DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);

/** One synthetic `$id` per compile, so a shared validator never sees two documents under one name. */
let compileSequence = 0;

//#endregion

//#region helpers

/**
 * @param {string} code
 * @param {string} reason
 * @param {string} docPath
 * @param {Error} [cause]
 * @returns {ContractCompileError}
 */
function refuse(code, reason, docPath, cause) {
  return new ContractCompileError(code, reason, docPath, cause);
}

/**
 * @param {unknown} v
 * @returns {Error | undefined}
 */
function asCause(v) {
  return v instanceof Error ? v : undefined;
}

/**
 * Append one reference token to a JSON Pointer.
 * @param {string} base
 * @param {string | number} key
 * @returns {string}
 */
function at(base, key) {
  return `${base}/${encodeJSONPointerSegment(key)}`;
}

/** Keywords whose value maps names to schemas: a key there is a name, its value a schema. */
const NAMED_SCHEMAS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);

/**
 * The first `$query` the document spells as a keyword, in document order:
 * its value and where it sits, or `null`. Data (`const`, `enum`, `examples`,
 * `default`, an `x-*` annotation) is not read, and a key of a map from names
 * to schemas is a name, not a keyword.
 * @param {unknown} doc
 * @returns {{ value: unknown, docPath: string } | null}
 */
function firstQueryKeyword(doc) {
  const seen = new Set();
  /** @type {{ node: unknown, docPath: string, named: boolean }[]} */
  const stack = [{ node: doc, docPath: '', named: false }];
  while (stack.length > 0) {
    const { node, docPath, named } = /** @type {{ node: unknown, docPath: string, named: boolean }} */ (stack.pop());
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const entries = Array.isArray(node) ? node.map((value, index) => [index, value]) : Object.entries(node);
    /** @type {{ node: unknown, docPath: string, named: boolean }[]} */
    const next = [];
    for (const [key, value] of entries) {
      if (!named && key === '$query') return { value, docPath: at(docPath, key) };
      if (!named && typeof key === 'string' && (DATA_KEYWORDS.has(key) || key.startsWith('x-'))) continue;
      next.push({ node: value, docPath: at(docPath, key), named: !named && typeof key === 'string' && NAMED_SCHEMAS.has(key) });
    }
    for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
  }
  return null;
}

/**
 * The validator's own refusal of a `$query` it cannot compile (`JK0018`),
 * as the cause a contract's refusal carries; `undefined` where it compiles one.
 * @param {any} validator @param {unknown} value
 * @returns {Error | undefined}
 */
function queryRefusal(validator, value) {
  try { validator.compile({ $query: value }); }
  catch (err) { return asCause(err); }
  return undefined;
}

/**
 * A URI fragment addressing `pointer` inside the registered document.
 * Reference tokens are RFC 6901-escaped and then percent-encoded, which
 * the validator decodes; `~` is unreserved so `~0`/`~1` survive.
 * @param {(string | number)[]} tokens
 * @returns {string}
 */
export function fragment(tokens) {
  let out = '#';
  for (let i = 0; i < tokens.length; i++) {
    out += '/' + encodeURIComponent(encodeJSONPointerSegment(tokens[i]));
  }
  return out;
}

/**
 * True for a JSON Schema value: an object or a boolean.
 * @param {unknown} v
 * @returns {boolean}
 */
function isSchema(v) {
  return typeof v === 'boolean' || isJsonObject(v);
}

/**
 * Whether a media type carries JSON: `application/json` or any `+json`
 * structured syntax suffix; parameters are ignored.
 * @param {string} media
 * @returns {boolean}
 */
function isJsonMedia(media) {
  const semi = media.indexOf(';');
  const bare = (semi === -1 ? media : media.slice(0, semi)).trim().toLowerCase();
  return bare === 'application/json' || bare.endsWith('+json');
}

/**
 * Freeze a compiled structure at every level, functions included, so a
 * host cannot reshape what a binding will read per request.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function freezeAll(value) {
  if (typeof value === 'function') return Object.freeze(value);
  if (typeof value !== 'object' || value === null) return value;
  if (Object.isFrozen(value)) return value;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) freezeAll(/** @type {any} */ (value)[keys[i]]);
  return Object.freeze(value);
}

/**
 * Snapshot a document member into plain JSON through guarded access.
 * TOTAL: an accessor that throws, a member that is not a JSON value
 * (function, symbol, bigint, non-finite number, class instance), or a
 * cycle is `JC0001` at the member's `docPath`. `undefined` members are
 * absent, as JSON would have them.
 * @param {unknown} value
 * @param {string} docPath
 * @param {Set<object>} path - containers on the current descent
 * @returns {any}
 */
function snapshot(value, docPath, path) {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw refuse('JC0001', 'a non-finite number is not a JSON value', docPath);
      return value;
    case 'object':
      break;
    default:
      throw refuse('JC0001', `a ${typeof value} is not a JSON value`, docPath);
  }
  if (value === null) return null;
  const obj = /** @type {any} */ (value);
  let isArray;
  let proto;
  let keys;
  try {
    isArray = Array.isArray(obj);
    proto = isArray ? null : Object.getPrototypeOf(obj);
    keys = isArray ? null : Object.keys(obj);
  }
  catch (err) {
    throw refuse('JC0001', 'the member threw when read', docPath, asCause(err));
  }
  if (!isArray && proto !== Object.prototype && proto !== null) {
    throw refuse('JC0001', 'a class instance is not a JSON value (expected a plain object)', docPath);
  }
  if (path.has(obj)) throw refuse('JC0001', 'the document is cyclic', docPath);
  path.add(obj);
  let out;
  if (isArray) {
    let length;
    try {
      length = obj.length;
    }
    catch (err) {
      throw refuse('JC0001', 'the member threw when read', docPath, asCause(err));
    }
    out = new Array(length);
    for (let i = 0; i < length; i++) {
      let item;
      try {
        item = obj[i];
      }
      catch (err) {
        throw refuse('JC0001', 'the member threw when read', at(docPath, i), asCause(err));
      }
      out[i] = item === undefined ? null : snapshot(item, at(docPath, i), path);
    }
  }
  else {
    out = {};
    const names = /** @type {string[]} */ (keys);
    for (let i = 0; i < names.length; i++) {
      const key = names[i];
      let member;
      try {
        member = obj[key];
      }
      catch (err) {
        throw refuse('JC0001', 'the member threw when read', at(docPath, key), asCause(err));
      }
      if (member === undefined) continue;
      setObjectMember(out, key, snapshot(member, at(docPath, key), path));
    }
  }
  path.delete(obj);
  return out;
}

//#endregion

//#region references

/**
 * The reference resolver of one compile: same-document refs through the
 * document's anchors, absolute refs through the validator's registry, and
 * a ref written inside another document against that document.
 * @typedef {Object} RefScope
 * @property {any} src - the snapshotted document
 * @property {Map<string, object>} anchors
 * @property {JarenValidator<any>} validator
 * @property {SchemaResources | undefined} held - the other documents the
 *   document's refs reach, and every document their own refs reach, each
 *   indexed under the URI the validator holds it by: where each of their
 *   schema objects sits, so a ref written in one reads against its base
 * @property {Map<string, unknown>} documents - each document of `held`, by that URI
 * @property {string} uri - the URI the validator holds the document under
 *   (empty until the compile registers it)
 */

/** @typedef {import('@jarenjs/validate/normalize').SchemaResources} SchemaResources */

/**
 * A URI without its fragment.
 * @param {string} href
 * @returns {string}
 */
function withoutFragment(href) {
  const hash = href.indexOf('#');
  return hash === -1 ? href : href.slice(0, hash);
}

/**
 * Hold the document the validator holds at `uri` in `scope.held`, with
 * every document its refs name that the validator holds too, so a ref
 * written inside any of them reads against the document holding it.
 * @param {RefScope} scope
 * @param {string} uri - absolute, without a fragment
 * @param {unknown} [node] - the schema the validator holds at `uri`, when already read
 * @returns {boolean} whether the validator holds a document there
 */
function holdDocument(scope, uri, node = scope.validator.getSchema(uri)) {
  if (scope.held?.resources.has(uri)) return true;
  if (node === null || node === undefined) return false;
  const before = scope.held === undefined ? 0 : scope.held.places.size;
  scope.held = indexSchemaResources(/** @type {object | boolean} */ (node), { base: uri, into: scope.held });
  scope.documents.set(uri, node);
  const placed = [...scope.held.places].slice(before);
  for (let i = 0; i < placed.length; i++) {
    const [object, place] = placed[i];
    const ref = /** @type {any} */ (object).$ref;
    if (typeof ref !== 'string') continue;
    let next;
    try {
      next = withoutFragment(new URL(ref, place.refBase).href);
    }
    catch {
      continue;
    }
    holdDocument(scope, next);
  }
  return true;
}

/**
 * The schema a `$ref` written in `holder` names, read against the
 * document holding it: written in the contract document, it resolves
 * inside it (`#…`) or through the validator's registry (an absolute URI);
 * written inside another document, against that document's base — so
 * `#/$defs/S` inside a registered schema means that schema's `$defs`, as
 * the validator holding it reads it. `undefined` when it does not resolve.
 * @param {string} ref
 * @param {unknown} holder - the schema object the `$ref` is written in
 * @param {RefScope} scope
 * @returns {any}
 */
export function followRef(ref, holder, scope) {
  const place = scope.held?.places.get(/** @type {object} */ (holder));
  if (place !== undefined) {
    const uri = heldRefUri(ref, holder, scope);
    return uri !== undefined && holdDocument(scope, withoutFragment(uri))
      ? resolveSchemaReference(ref, place.refBase, /** @type {SchemaResources} */ (scope.held))
      : undefined;
  }
  if (ref.startsWith('#')) return resolveSameDocumentRef(ref, scope.src, scope.anchors);
  const hash = ref.indexOf('#');
  const base = hash === -1 ? ref : ref.slice(0, hash);
  const external = scope.validator.getSchema(base);
  if (external === null || external === undefined) return undefined;
  const target = resolveSameDocumentRef(hash === -1 ? '#' : ref.slice(hash), external, collectSameDocumentAnchors(external));
  if (URL.canParse(base)) {
    const uri = withoutFragment(new URL(base).href);
    holdDocument(scope, uri, external);
    // a target below a non-schema position is placed by reading it there
    if (isJsonObject(target) && !scope.held?.places.has(target)) resolveSchemaReference(ref, uri, /** @type {SchemaResources} */ (scope.held));
  }
  return target;
}

/**
 * The absolute ref a place's leading run of `$ref`-only hops (annotations
 * beside them read nothing) leaves the document by, or `null` where the run
 * stays inside it. The validator compiles such a run as one schema at the
 * place it starts from, so a ref inside the schema it leaves for would
 * read against the contract; the place compiles from that ref instead, as
 * a validator holding the other document compiles it.
 * @param {unknown} node
 * @param {RefScope} scope
 * @returns {string | null}
 */
function leavingRef(node, scope) {
  let cur = node;
  for (let hops = 0; hops < 32 && refAlone(cur); hops++) {
    const ref = /** @type {any} */ (cur).$ref;
    if (!ref.startsWith('#')) return URL.canParse(ref) ? ref : null;
    cur = resolveSameDocumentRef(ref, scope.src, scope.anchors);
  }
  return null;
}

/**
 * Whether a schema is a `$ref` with nothing but annotations beside it.
 * @param {unknown} node
 * @returns {boolean}
 */
function refAlone(node) {
  if (!isJsonObject(node) || typeof node.$ref !== 'string') return false;
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== '$ref' && !ANNOTATION_KEYWORDS.includes(keys[i])) return false;
  }
  return true;
}

/**
 * The definitions a sub-schema rooted on the document carries so that the
 * other documents `held` resolve inside it: the document's own `$defs`
 * with each held document beside them under a name the document does not
 * use, or nothing where it holds none. Placed before the members, the
 * held documents are where their schema objects sit when read.
 * @param {RefScope} scope
 * @returns {{ $defs?: Record<string, unknown> }}
 */
function heldDefinitions(scope) {
  if (scope.documents.size === 0) return {};
  const defs = isJsonObject(scope.src.$defs) ? { ...scope.src.$defs } : {};
  let n = 0;
  for (const node of scope.documents.values()) {
    while (Object.hasOwn(defs, `held-${n}`)) n++;
    setObjectMember(defs, `held-${n}`, node);
  }
  return { $defs: defs };
}

/**
 * The non-null branch of a nullable member, as a schema that reads where
 * the member sits: `splitNullable` yields a fresh object, so a `$ref` the
 * branch carries inside another document is made absolute against it.
 * @param {any} branch - `splitNullable`'s schema
 * @param {unknown} member - the member's effective schema
 * @param {RefScope} scope
 * @returns {any}
 */
function heldBranch(branch, member, scope) {
  const uri = isJsonObject(branch) && typeof branch.$ref === 'string' ? heldRefUri(branch.$ref, member, scope) : undefined;
  return uri === undefined ? branch : { ...branch, $ref: uri };
}

/**
 * Follow a `$ref` chain to the schema it names, or `undefined` when a
 * link does not resolve. Bounded so a reference cycle terminates.
 * @param {any} node
 * @param {RefScope} scope
 * @returns {any}
 */
function effectiveSchema(node, scope) {
  let cur = node;
  for (let hops = 0; hops < 32 && isJsonObject(cur) && typeof cur.$ref === 'string'; hops++) {
    const target = followRef(cur.$ref, cur, scope);
    if (target === undefined) return undefined;
    cur = target;
  }
  return cur;
}

/**
 * Walk a schema subtree and refuse (`JC0007`) the first `$ref` that
 * resolves neither inside the document nor to a registered `$id`, at
 * the `$ref` member's own `docPath`. A subtree declaring its own `$id`
 * is an embedded resource with another base and is left to the
 * validator's whole-document probe.
 * @param {any} node
 * @param {string} docPath
 * @param {RefScope} scope
 * @param {boolean} isRoot
 */
function checkRefs(node, docPath, scope, isRoot) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) checkRefs(node[i], at(docPath, i), scope, false);
    return;
  }
  if (!isJsonObject(node)) return;
  if (!isRoot && typeof node.$id === 'string') return;
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (ref.startsWith('#')) {
      if (resolveSameDocumentRef(ref, scope.src, scope.anchors) === undefined) {
        throw refuse('JC0007', `the $ref '${ref}' does not resolve inside the document`, at(docPath, '$ref'));
      }
    }
    else {
      const hash = ref.indexOf('#');
      const base = hash === -1 ? ref : ref.slice(0, hash);
      const external = scope.validator.getSchema(base);
      if (external === null || external === undefined) {
        throw refuse('JC0007',
          `the $ref '${ref}' names no registered schema (register it through options.schemas)`,
          at(docPath, '$ref'));
      }
      // the validator resolves a pointer fragment into a registered schema
      // lazily (a missing pointer surfaces at validation time), so the
      // fragment is checked here — unresolved must be a compile refusal;
      // the resolver percent-decodes it once, as the validator does
      if (hash !== -1 && resolveSameDocumentRef(ref.slice(hash), external, collectSameDocumentAnchors(external)) === undefined) {
        throw refuse('JC0007',
          `the $ref '${ref}' names a registered schema but its fragment does not resolve inside it`,
          at(docPath, '$ref'));
      }
      if (URL.canParse(base)) holdDocument(scope, withoutFragment(new URL(base).href), external);
    }
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (DATA_KEYWORDS.has(key)) continue;
    checkRefs(node[key], at(docPath, key), scope, false);
  }
}

//#endregion

//#region the compiled shapes

/**
 * A compiled validator: whatever the injected validator's `compile`
 * returns — `{ valid, errors }` under the default collect-errors
 * validator, a boolean under a boolean one.
 * @typedef {(value: unknown) => any} CompiledValidate
 */

/**
 * The transport half of an operation's input. Scalar path/query/header
 * members use a compiled coercing normalizer; queryJson members carry
 * one JSON value and bypass coercion. `repeated` marks array types (the
 * header decoder splits every line of theirs, repeated or single, on
 * commas; JSON query encoding takes precedence for query members). Body members
 * are never here. `schemas` and `required` describe every transport
 * member for URL validation, including those excluded from normalization.
 * The coercing normalizer is built where the contract is compiled with one
 * (`@jarenjs/contract`), or where it is served over HTTP: compiled through
 * `@jarenjs/contract/core`, which carries no normalizer, `normalize`
 * refuses (a `TypeError` naming the operation) and `coercion` holds what the
 * HTTP server builds it from, so a contract used over a port or in process
 * never loads it.
 * @typedef {Object} InputTransport
 * @property {(value: any) => any} normalize
 * @property {{ schema: any, Validator: any } | null} coercion - the sub-schema
 *   the normalizer coerces and the validator class it compiles with, where
 *   the core compiler left the coercion to the HTTP server; `null` where
 *   `normalize` was built at compile
 * @property {{ path: readonly string[], query: readonly string[], header: readonly string[], repeated: readonly string[] }} members
 * @property {readonly string[]} queryJson - query members with a declared
 *   object/array type, encoded as one JSON value (including nullable unions)
 * @property {Readonly<Record<string, any>>} schemas
 * @property {readonly string[]} required
 */

/**
 * @typedef {Object} CompiledInput
 * @property {any} schema - the declared input schema (frozen source)
 * @property {any} effective - the object schema `schema` resolves to: itself,
 *   or the end of its `$ref` chain (inside the document or a registered
 *   schema) — whose `properties` are the operation's members; frozen
 * @property {CompiledValidate} validate
 * @property {InputTransport | null} transport - `null` when no member travels as a string
 */

/**
 * @typedef {Object} CompiledOutput
 * @property {any} schema
 * @property {CompiledValidate} validate
 * @property {boolean} admitsNull - whether the schema's own keywords leave
 *   `null` possible: a 204 or 205 answer carries no content, so a handler
 *   may choose one only then
 */

/**
 * @typedef {Object} CompiledErrorDecl
 * @property {number} status
 * @property {any} schema - `null` when undeclared
 * @property {CompiledValidate | null} validate
 */

/**
 * The resolved policy, every default materialized.
 * @typedef {Object} CompiledPolicy
 * @property {'switch' | 'exhaust' | 'concat' | 'parallel'} task
 * @property {'none' | 'optional' | 'required'} idempotency
 * @property {string | null} revision - `input:<json-pointer>` or null
 * @property {'none' | 'revision'} cache
 * @property {{ maxBodyBytes: number }} limits
 * @property {{ details: 'none' | 'paths' | 'full' }} errors
 * @property {{ max: number, on: readonly string[] } | null} retry
 * @property {{ resume: 'snapshot' | 'replay', heartbeatMs: number, maxPatchBytes: number | null } | null} stream
 *   - the stream policy of a subscribe operation, defaults materialized; `null` on every other kind
 * @property {'public' | 'server'} audience - who may see the operation: `server`
 *   keeps it out of the public projection and every projection built on it
 */

/**
 * The materialized HTTP binding. `template` is the parsed canonical
 * template (segments in order — the input of a URL builder); `in` maps
 * every declared input member to its location; `body` names the member
 * whose value IS the request body, or `null` when the body is the object
 * of body-located members; `opaque` is true for non-JSON `media`.
 * @typedef {Object} CompiledHttp
 * @property {string} method
 * @property {string} path
 * @property {import('@jarenjs/core/route').ParsedPathTemplate} template
 * @property {readonly string[]} variables
 * @property {Readonly<Record<string, 'path' | 'query' | 'header' | 'body'>>} in
 * @property {string | null} body
 * @property {number} status
 * @property {string} media
 * @property {boolean} opaque
 */

/**
 * @typedef {Object} CompiledOperation
 * @property {string} id
 * @property {'read' | 'command' | 'subscribe'} kind
 * @property {string | null} doc
 * @property {CompiledInput | null} input
 * @property {CompiledOutput} output
 * @property {Readonly<Record<string, CompiledErrorDecl>>} errors
 * @property {CompiledPolicy} policy
 * @property {CompiledHttp} http
 */

/**
 * @typedef {Object} Contract
 * @property {any} doc - the source document, deep-frozen
 * @property {string | null} id
 * @property {string | null} version
 * @property {readonly string[]} compat
 * @property {Readonly<Record<string, CompiledOperation>>} operations
 * @property {readonly string[]} ids - operation ids in document order
 * @property {(method: string, path: string) => { op: CompiledOperation, params: Readonly<Record<string, string>> } | null} match
 * @property {(path: string) => string[]} allowed - the methods under which
 *   this path shape reaches an operation, sorted (`[]` for none) — what a
 *   405 answers in `Allow`; the path only, query split off, like `match`
 * @property {() => any} describe - a pure-JSON summary (docs/CONTRACT-FORMAT.md §3)
 * @property {(options?: { audience?: 'public' | 'all' }) => Promise<string>} revision - the SHA-256 (lowercase hex)
 *   over the RFC 8785 canonical bytes of the public projection, memoized —
 *   computed at most once per compiled contract (docs/CONTRACT-FORMAT.md §14);
 *   `{ audience: 'all' }` answers the host revision over every operation instead
 * @property {any} $defs - frozen view of the document's `$defs` (`{}` when absent)
 */

/**
 * @typedef {Object} CompileContractOptions
 * @property {JarenValidator<any>} [validator] - the validator every schema
 *   compiles through; default `new JarenValidator({ collectErrors: true, skipErrors: false })`, of
 *   `@jarenjs/validate` from `@jarenjs/contract` (a schema may spell `$query`) and of
 *   `@jarenjs/validate/core` from `@jarenjs/contract/core` (a `$query` refuses, `JK0018`)
 * @property {Record<string, any>[]} [schemas] - schemas registered by `$id` before compile, so
 *   an absolute `$ref` resolves
 */

//#endregion

//#region per-member validation

/**
 * @param {any} src
 * @param {RefScope} scope
 */
function checkRoot(src, scope) {
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    if (!ROOT_MEMBERS.has(keys[i])) {
      throw refuse('JC0013',
        `unknown document member '${keys[i]}' — the root vocabulary is closed ($contract, id, version, compat, $defs, operations)`,
        at('', keys[i]));
    }
  }
  if (src.$contract !== CONTRACT_VERSION) {
    throw refuse('JC0001',
      src.$contract === undefined
        ? 'the document does not declare "$contract": "0.1"'
        : `unknown contract format version ${JSON.stringify(src.$contract)} (this compiler speaks '0.1')`,
      '/$contract');
  }
  if (src.id !== undefined && (typeof src.id !== 'string' || !CONTRACT_ID.test(src.id))) {
    throw refuse('JC0015', 'id must be an identifier string ([A-Za-z_][A-Za-z0-9_-]*)', '/id');
  }
  if (src.version !== undefined && (typeof src.version !== 'string' || src.version === '')) {
    throw refuse('JC0015', 'version must be a non-empty string', '/version');
  }
  if (src.compat !== undefined) {
    if (!Array.isArray(src.compat)) throw refuse('JC0015', 'compat must be an array of version strings', '/compat');
    for (let i = 0; i < src.compat.length; i++) {
      if (typeof src.compat[i] !== 'string' || src.compat[i] === '') {
        throw refuse('JC0015', 'compat entries must be non-empty version strings', at('/compat', i));
      }
      const kind = compatEntryKind(src.compat[i]);
      if (kind === 'malformed') {
        throw refuse('JC0015', `compat entry '${src.compat[i]}' is not a range — a range is ^M[.m[.p]], ~M.m[.p] or >=M[.m[.p]] over numeric parts`,
          at('/compat', i));
      }
      if (kind === 'range' && !isNumericVersion(src.version)) {
        throw refuse('JC0015', `compat range '${src.compat[i]}' needs a numeric version (MAJOR[.MINOR[.PATCH]]) beside it, `
          + `got ${src.version === undefined ? 'none' : `'${src.version}'`}`, at('/compat', i));
      }
    }
  }
  if (src.$defs !== undefined) {
    if (!isJsonObject(src.$defs)) throw refuse('JC0001', '$defs must be an object of named schemas', '/$defs');
    const names = Object.keys(src.$defs);
    for (let i = 0; i < names.length; i++) {
      if (!isSchema(src.$defs[names[i]])) {
        throw refuse('JC0001', `$defs entry '${names[i]}' is not a schema (an object or a boolean)`, at('/$defs', names[i]));
      }
    }
    checkRefs(src.$defs, '/$defs', scope, false);
  }
  if (!isJsonObject(src.operations) || Object.keys(src.operations).length === 0) {
    throw refuse('JC0002', 'operations must be an object with at least one operation', '/operations');
  }
}

/**
 * Validate `errors` and return the resolved declarations (statuses
 * defaulted, schemas checked); validators are compiled later.
 * @param {any} errors
 * @param {string} base - `/operations/<id>/errors`
 * @param {RefScope} scope
 * @returns {{ code: string, status: number, schema: any }[]}
 */
function checkErrors(errors, base, scope) {
  if (errors === undefined) return [];
  if (!isJsonObject(errors)) throw refuse('JC0011', 'errors must be an object of code → { status?, schema? }', base);
  const out = [];
  const codes = Object.keys(errors);
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    const path = at(base, code);
    if (!ERROR_CODE.test(code)) {
      throw refuse('JC0011', code.includes('/')
        ? `error code '${code}' carries a '/' — message ids are contract/error/<code>, so a '/' would make them ambiguous; namespace with '.' (ai.rate-limited)`
        : `error code '${code}' must match ${CONTRACT_GRAMMARS.errorCode} — lowercase words of letters, digits, hyphens and underscores, dotted for namespacing (ai.rate-limited)`,
      path);
    }
    const decl = errors[code];
    if (!isJsonObject(decl)) throw refuse('JC0011', `error '${code}' must be an object { status?, schema? }`, path);
    const members = Object.keys(decl);
    for (let j = 0; j < members.length; j++) {
      if (!ERROR_DECL_MEMBERS.has(members[j])) {
        throw refuse('JC0013', `unknown error member '${members[j]}' — an error declaration is { status?, schema? }`, at(path, members[j]));
      }
    }
    let status = DEFAULT_ERROR_STATUS;
    if (decl.status !== undefined) {
      // a failure answers a client or server error: under a 1xx, 2xx or 3xx
      // the client would read it as an interim head, a success or a redirect
      if (!Number.isInteger(decl.status) || decl.status < 400 || decl.status > 599) {
        throw refuse('JC0011', `error '${code}' status must be an integer in 400–599 — a declared failure answers a client or server error`, at(path, 'status'));
      }
      status = decl.status;
    }
    let schema = null;
    if (decl.schema !== undefined) {
      if (!isSchema(decl.schema)) throw refuse('JC0011', `error '${code}' schema must be a schema (an object or a boolean)`, at(path, 'schema'));
      checkRefs(decl.schema, at(path, 'schema'), scope, false);
      schema = decl.schema;
    }
    out.push({ code, status, schema });
  }
  return out;
}

/**
 * Validate `policy` and return it with every default materialized.
 * @param {any} policy
 * @param {'read' | 'command' | 'subscribe'} kind
 * @param {readonly string[] | null} inputMembers - the input's declared property names, `null` when the operation declares no input
 * @param {string} base - `/operations/<id>/policy`
 * @returns {CompiledPolicy}
 */
function checkPolicy(policy, kind, inputMembers, base) {
  const p = policy === undefined ? {} : policy;
  if (!isJsonObject(p)) throw refuse('JC0014', 'policy must be an object', base);
  const members = Object.keys(p);
  for (let i = 0; i < members.length; i++) {
    if (!POLICY_MEMBERS.has(members[i])) {
      throw refuse('JC0013',
        `unknown policy member '${members[i]}' — the policy vocabulary is closed (task, idempotency, revision, cache, limits, errors, retry, stream, audience)`,
        at(base, members[i]));
    }
  }
  const task = p.task === undefined ? (kind === 'command' ? 'exhaust' : 'switch') : p.task;
  if (!TASKS.includes(task)) {
    throw refuse('JC0014', `policy.task must be one of switch, exhaust, concat, parallel`, at(base, 'task'));
  }
  if (kind === 'subscribe' && task !== 'switch') {
    throw refuse('JC0018',
      "a subscribe operation's policy.task must be switch (or absent) — a subscription slot is replaced, never queued",
      at(base, 'task'));
  }
  const idempotency = p.idempotency === undefined ? 'none' : p.idempotency;
  if (!IDEMPOTENCY.includes(idempotency)) {
    throw refuse('JC0014', 'policy.idempotency must be one of none, optional, required', at(base, 'idempotency'));
  }
  if (kind === 'read' && idempotency !== 'none') {
    throw refuse('JC0014', 'a read operation is idempotent by nature; policy.idempotency must be none (or absent)', at(base, 'idempotency'));
  }
  if (kind === 'subscribe' && idempotency !== 'none') {
    throw refuse('JC0020',
      "a subscribe operation's policy.idempotency must be none (or absent) — a subscription registers, it does not commit",
      at(base, 'idempotency'));
  }
  let revision = null;
  if (p.revision !== undefined) {
    if (typeof p.revision !== 'string' || !p.revision.startsWith('input:')) {
      throw refuse('JC0014', 'policy.revision must be a string "input:<json-pointer>"', at(base, 'revision'));
    }
    let tokens;
    try {
      tokens = parseJSONPointer(p.revision.slice('input:'.length));
    }
    catch (err) {
      throw refuse('JC0014', 'policy.revision must carry a valid RFC 6901 pointer after "input:"', at(base, 'revision'), asCause(err));
    }
    // the pointer must address a declared input member: the first
    // reference token names one of input.properties (deeper tokens are
    // not checked — a member's schema may be a $ref or open)
    if (inputMembers === null) {
      throw refuse('JC0014', 'policy.revision names an input member but the operation has no input', at(base, 'revision'));
    }
    if (tokens.length > 0 && !inputMembers.includes(String(tokens[0]))) {
      throw refuse('JC0014', `policy.revision points at '/${String(tokens[0])}' but input declares no member '${String(tokens[0])}'`, at(base, 'revision'));
    }
    revision = p.revision;
  }
  const cache = p.cache === undefined ? 'none' : p.cache;
  if (!CACHE.includes(cache)) {
    throw refuse('JC0014', 'policy.cache must be one of none, revision', at(base, 'cache'));
  }
  let maxBodyBytes = DEFAULT_MAX_BODY_BYTES;
  if (p.limits !== undefined) {
    if (!isJsonObject(p.limits)) throw refuse('JC0014', 'policy.limits must be an object', at(base, 'limits'));
    const lm = Object.keys(p.limits);
    for (let i = 0; i < lm.length; i++) {
      if (!LIMITS_MEMBERS.has(lm[i])) {
        throw refuse('JC0013', `unknown limits member '${lm[i]}' — limits is { maxBodyBytes? }`, at(at(base, 'limits'), lm[i]));
      }
    }
    if (p.limits.maxBodyBytes !== undefined) {
      if (!Number.isInteger(p.limits.maxBodyBytes) || p.limits.maxBodyBytes <= 0) {
        throw refuse('JC0014', 'policy.limits.maxBodyBytes must be a positive integer', at(at(base, 'limits'), 'maxBodyBytes'));
      }
      maxBodyBytes = p.limits.maxBodyBytes;
    }
  }
  /** @type {'none' | 'paths' | 'full'} */
  let details = 'paths';
  if (p.errors !== undefined) {
    if (!isJsonObject(p.errors)) throw refuse('JC0014', 'policy.errors must be an object', at(base, 'errors'));
    const em = Object.keys(p.errors);
    for (let i = 0; i < em.length; i++) {
      if (!POLICY_ERRORS_MEMBERS.has(em[i])) {
        throw refuse('JC0013', `unknown policy.errors member '${em[i]}' — policy.errors is { details? }`, at(at(base, 'errors'), em[i]));
      }
    }
    if (p.errors.details !== undefined) {
      if (!DETAILS.includes(p.errors.details)) {
        throw refuse('JC0014', 'policy.errors.details must be one of none, paths, full', at(at(base, 'errors'), 'details'));
      }
      details = p.errors.details;
    }
  }
  let retry = null;
  if (p.retry !== undefined) {
    const rp = at(base, 'retry');
    if (!isJsonObject(p.retry)) throw refuse('JC0014', 'policy.retry must be an object { max, on }', rp);
    const rm = Object.keys(p.retry);
    for (let i = 0; i < rm.length; i++) {
      if (!RETRY_MEMBERS.has(rm[i])) {
        throw refuse('JC0013', `unknown retry member '${rm[i]}' — retry is { max, on }`, at(rp, rm[i]));
      }
    }
    if (!Number.isInteger(p.retry.max) || p.retry.max < 0) {
      throw refuse('JC0014', 'policy.retry.max must be an integer ≥ 0', at(rp, 'max'));
    }
    if (!Array.isArray(p.retry.on)) throw refuse('JC0014', 'policy.retry.on must be an array of error codes', at(rp, 'on'));
    for (let i = 0; i < p.retry.on.length; i++) {
      if (typeof p.retry.on[i] !== 'string' || p.retry.on[i] === '') {
        throw refuse('JC0014', 'policy.retry.on entries must be error code strings', at(at(rp, 'on'), i));
      }
    }
    // a command may only be retried under a key the server can deduplicate
    // on: a retried command without one runs twice
    if (kind === 'command' && idempotency !== 'required') {
      throw refuse('JC0014',
        "policy.retry on a command requires policy.idempotency 'required' — a retried command without an idempotency key runs twice",
        rp);
    }
    retry = { max: p.retry.max, on: p.retry.on.slice() };
  }
  /** @type {CompiledPolicy['stream']} */
  let stream = null;
  if (p.stream !== undefined && kind !== 'subscribe') {
    throw refuse('JC0014', 'policy.stream applies to subscribe operations only', at(base, 'stream'));
  }
  if (kind === 'subscribe') {
    const sp = at(base, 'stream');
    const s = p.stream === undefined ? {} : p.stream;
    if (!isJsonObject(s)) throw refuse('JC0014', 'policy.stream must be an object { resume?, heartbeatMs?, maxPatchBytes? }', sp);
    const sm = Object.keys(s);
    for (let i = 0; i < sm.length; i++) {
      if (!STREAM_MEMBERS.has(sm[i])) {
        throw refuse('JC0013', `unknown stream member '${sm[i]}' — policy.stream is { resume?, heartbeatMs?, maxPatchBytes? }`, at(sp, sm[i]));
      }
    }
    const resume = s.resume === undefined ? 'snapshot' : s.resume;
    if (!RESUME.includes(resume)) {
      throw refuse('JC0014', 'policy.stream.resume must be one of snapshot, replay', at(sp, 'resume'));
    }
    let heartbeatMs = DEFAULT_HEARTBEAT_MS;
    if (s.heartbeatMs !== undefined) {
      if (!Number.isInteger(s.heartbeatMs) || s.heartbeatMs < 1000) {
        throw refuse('JC0014', 'policy.stream.heartbeatMs must be an integer ≥ 1000', at(sp, 'heartbeatMs'));
      }
      heartbeatMs = s.heartbeatMs;
    }
    let maxPatchBytes = null;
    if (s.maxPatchBytes !== undefined) {
      if (!Number.isInteger(s.maxPatchBytes) || s.maxPatchBytes <= 0) {
        throw refuse('JC0014', 'policy.stream.maxPatchBytes must be a positive integer', at(sp, 'maxPatchBytes'));
      }
      maxPatchBytes = s.maxPatchBytes;
    }
    stream = { resume, heartbeatMs, maxPatchBytes };
  }
  const audience = p.audience === undefined ? 'public' : p.audience;
  if (!AUDIENCES.includes(audience)) {
    throw refuse('JC0014', 'policy.audience must be one of public, server', at(base, 'audience'));
  }
  return { task, idempotency, revision, cache, limits: { maxBodyBytes }, errors: { details }, retry, stream, audience };
}

/**
 * Validate `http` and materialize the binding: the canonical
 * `POST /<op-id>` with every member in the body when absent, otherwise
 * the declared binding with template canonicalized, locations defaulted
 * (path variables → `path`; `read` → `query`; `command` → `body`) and
 * every cross-rule (`JC0009`, `JC0016`, `JC0017`) applied. Returns the
 * compiled http and the location table by member.
 * @param {any} http
 * @param {string} id
 * @param {'read' | 'command' | 'subscribe'} kind
 * @param {readonly string[]} members - the input's declared property names
 * @param {string} base - `/operations/<id>/http`
 * @returns {CompiledHttp}
 */
function checkHttp(http, id, kind, members, base) {
  /** @type {Record<string, 'path' | 'query' | 'header' | 'body'>} */
  const locations = {};
  if (http === undefined) {
    const template = parsePathTemplate(`/${id}`);
    if (kind === 'subscribe') {
      // the canonical subscribe binding: GET /<op-id>, every member in
      // the query (input travels as for a read), the stream media
      for (let i = 0; i < members.length; i++) setObjectMember(locations, members[i], 'query');
      return {
        method: 'GET', path: template.path, template, variables: template.variables,
        in: locations, body: null, status: DEFAULT_STATUS, media: STREAM_MEDIA, opaque: false,
      };
    }
    for (let i = 0; i < members.length; i++) setObjectMember(locations, members[i], 'body');
    return {
      method: 'POST', path: template.path, template, variables: template.variables,
      in: locations, body: null, status: DEFAULT_STATUS, media: DEFAULT_MEDIA, opaque: false,
    };
  }
  if (!isJsonObject(http)) throw refuse('JC0012', 'http must be an object { method, path, in?, body?, status?, media? }', base);
  const hm = Object.keys(http);
  for (let i = 0; i < hm.length; i++) {
    if (!HTTP_MEMBERS.has(hm[i])) {
      throw refuse('JC0013',
        `unknown http member '${hm[i]}' — the http vocabulary is closed (method, path, in, body, status, media)`,
        at(base, hm[i]));
    }
  }
  if (typeof http.method !== 'string' || !METHODS.includes(http.method)) {
    throw refuse('JC0012',
      `http.method must be an uppercase token of ${METHODS.join(', ')}` + (typeof http.method === 'string' && METHODS.includes(http.method.toUpperCase()) ? ` (write '${http.method.toUpperCase()}')` : ''),
      at(base, 'method'));
  }
  const method = http.method;
  if (kind === 'subscribe' && method !== 'GET') {
    throw refuse('JC0019',
      `a subscribe operation must be bound to GET (a stream is fetched, not sent), got ${method}`,
      at(base, 'method'));
  }
  if (kind === 'command' && method === 'HEAD') {
    throw refuse('JC0012',
      'a command cannot be bound to HEAD: a HEAD never executes a command or settles its idempotency claim, and it answers no body',
      at(base, 'method'));
  }
  let status = DEFAULT_STATUS;
  if (http.status !== undefined) {
    if (!Number.isInteger(http.status) || http.status < 200 || http.status > 299) {
      throw refuse('JC0012', 'http.status must be an integer in 200–299', at(base, 'status'));
    }
    status = http.status;
  }
  let media = kind === 'subscribe' ? STREAM_MEDIA : DEFAULT_MEDIA;
  if (http.media !== undefined) {
    if (typeof http.media !== 'string'
      || !(MEDIA_TYPE.test(http.media) || MEDIA_RANGE.test(http.media))) {
      throw refuse('JC0012', 'http.media must be a media type string (type/subtype), or a type/* range on an opaque operation', at(base, 'media'));
    }
    // A RANGE says the answer's type depends on what is stored — a
    // download that is a JPEG, a PNG or a WebP is honestly `image/*`
    // rather than dishonestly `application/octet-stream`. It is never
    // JSON, so it makes the operation OPAQUE (below): the handler
    // writes the bytes and names their exact type, which the binding
    // then checks against the range.
    if (kind === 'subscribe' && http.media !== STREAM_MEDIA) {
      // forced, never silently overridden: a declared conflicting media
      // would be a behavior the binding cannot honor
      throw refuse('JC0012', `a subscribe operation's http.media is ${STREAM_MEDIA} (leave it absent — the binding forces it)`, at(base, 'media'));
    }
    media = http.media;
  }
  if (http.path === undefined) throw refuse('JC0008', 'http.path is required when http is declared', at(base, 'path'));
  let template;
  try {
    template = parsePathTemplate(http.path);
  }
  catch (err) {
    throw refuse('JC0008', `http.path is not a valid template: ${asCause(err)?.message ?? 'malformed'}`, at(base, 'path'), asCause(err));
  }
  const variables = template.variables;
  for (let i = 0; i < variables.length; i++) {
    if (!members.includes(variables[i])) {
      throw refuse('JC0009', `path variable '${variables[i]}' is not a member of input.properties`, at(base, 'path'));
    }
  }
  let bodyMember = null;
  if (http.body !== undefined) {
    if (typeof http.body !== 'string' || !members.includes(http.body)) {
      throw refuse('JC0009', 'http.body must name a member of input.properties whose value is the request body', at(base, 'body'));
    }
    if (variables.includes(http.body)) {
      throw refuse('JC0009', `http.body '${http.body}' is a path variable and cannot also be the body`, at(base, 'body'));
    }
    bodyMember = http.body;
  }
  const inMap = http.in === undefined ? {} : http.in;
  if (!isJsonObject(inMap)) throw refuse('JC0009', 'http.in must be an object of member → path | query | header | body', at(base, 'in'));
  const inKeys = Object.keys(inMap);
  // a member the document did not map is not mapped by whatever
  // Object.prototype holds under its name (`constructor`, `toString`)
  const mapped = (/** @type {string} */ m) => Object.hasOwn(inMap, m);
  for (let i = 0; i < inKeys.length; i++) {
    const m = inKeys[i];
    const loc = inMap[m];
    const path = at(at(base, 'in'), m);
    if (!members.includes(m)) throw refuse('JC0009', `http.in names '${m}', which is not a member of input.properties`, path);
    if (typeof loc !== 'string' || !LOCATIONS.includes(loc)) {
      throw refuse('JC0009', `http.in.${m} must be one of path, query, header, body`, path);
    }
    if (variables.includes(m) && loc !== 'path') {
      throw refuse('JC0009', `'${m}' is a path variable and cannot travel as ${loc}`, path);
    }
    if (!variables.includes(m) && loc === 'path') {
      throw refuse('JC0009', `'${m}' is mapped to path but the template declares no {${m}}`, path);
    }
    if (bodyMember !== null && m === bodyMember && loc !== 'body') {
      throw refuse('JC0009', `'${m}' is the http.body member and cannot travel as ${loc}`, path);
    }
  }
  const defaultLocation = kind === 'command' ? 'body' : 'query';
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    /** @type {'path' | 'query' | 'header' | 'body'} */
    let loc;
    if (variables.includes(m)) loc = 'path';
    else if (m === bodyMember) loc = 'body';
    else if (mapped(m)) loc = inMap[m];
    else loc = defaultLocation;
    if (bodyMember !== null && m !== bodyMember && loc === 'body') {
      throw refuse('JC0009',
        `'${m}' would travel in the body, but http.body names '${bodyMember}' as the whole body — map '${m}' to query or header`,
        mapped(m) ? at(at(base, 'in'), m) : at(base, 'body'));
    }
    setObjectMember(locations, m, loc);
  }
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      if (locations[m] === 'body') {
        throw refuse('JC0016',
          `a ${kind} operation bound to ${method} cannot carry '${m}' in the body `
          + (method === 'OPTIONS' ? '(an OPTIONS body is never carried: both adapters drop it)' : '(a GET body)'),
          m === bodyMember ? at(base, 'body') : (mapped(m) ? at(at(base, 'in'), m) : at(base, 'method')));
      }
    }
  }
  // a header-located member travels under its own name, so that name
  // must be a field name — `x tenant` compiled and then failed every
  // call as a network error
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    if (locations[m] === 'header' && !FIELD_NAME.test(m)) {
      throw refuse('JC0009',
        `'${m}' is mapped to header, but a header's name is its member's name and '${m}' is not an HTTP token (RFC 9110 §5.6.2) — rename the member or map it to query`,
        mapped(m) ? at(at(base, 'in'), m) : base);
    }
    if (locations[m] === 'header' && RESERVED_HEADERS.has(m.toLowerCase())) {
      throw refuse('JC0009',
        `'${m}' is mapped to header, but '${m.toLowerCase()}' is a field the transport or the binding writes itself — rename the member or map it to query`,
        mapped(m) ? at(at(base, 'in'), m) : base);
    }
  }
  // a subscribe operation's media is the stream envelope, not an opaque
  // body: its events are JSON the contract decodes and validates
  const opaque = kind !== 'subscribe' && !isJsonMedia(media);
  if (opaque) {
    // an opaque body is bytes the contract never decodes (§4.5): a
    // body-located member could never be validated, so the transport
    // members of an opaque operation are ALWAYS its whole input
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      if (locations[m] === 'body') {
        const declaredBy = m === bodyMember ? 'http.body' : (mapped(m) ? `http.in.${m}` : `the default location of a ${kind} member`);
        throw refuse('JC0017',
          `an opaque operation (media ${media}) cannot carry '${m}' in the body (placed there by ${declaredBy}) — its body is bytes the contract never decodes; map '${m}' to query or header, or make the operation JSON`,
          m === bodyMember ? at(base, 'body') : (mapped(m) ? at(at(base, 'in'), m) : at(base, 'media')));
      }
    }
  }
  return {
    method, path: template.path, template, variables, in: locations, body: bodyMember,
    status, media, opaque,
  };
}

//#endregion

/**
 * An operation's transport coercion where `@jarenjs/contract/core` compiled
 * it: that entry carries no normalizer, so the coercion is the HTTP server's
 * to build (`serveHttp`, before its first request) and a direct call here is
 * refused by name rather than coerce nothing.
 * @param {string} id @returns {(value: any) => any}
 */
const uncoerced = (id) => () => {
  throw new TypeError(`operation '${id}' was compiled by @jarenjs/contract/core, which leaves an HTTP binding's `
    + 'coercion to serveHttp: compile it through @jarenjs/contract to coerce its transport values here');
};

/**
 * Compile a `$contract` document (docs/CONTRACT-FORMAT.md) into a frozen
 * `Contract`: every operation's `input`/`output`/error validators, its
 * transport normalizer, its resolved policy and materialized HTTP
 * binding, and one `match(method, path)` over the whole table.
 * Synchronous; total for a hostile document; no I/O.
 *
 * @param {unknown} doc - the contract document
 * @param {CompileContractOptions} [options]
 * @param {typeof JarenValidator} [Validator] - the validator class a schema compiles through where
 *   `options.validator` names none, and a default is checked with: the core validator here, the one that
 *   compiles `$query` from `@jarenjs/contract`
 * @returns {Contract}
 * @throws {ContractCompileError} when the document violates the format (`JC0001–JC0017`)
 * @example
 * const contract = compileContract({
 *   $contract: '0.1',
 *   operations: {
 *     'catalog.load': { kind: 'read', output: true, http: { method: 'GET', path: '/api/catalog' } },
 *   },
 * });
 * contract.match('GET', '/api/catalog').op.id; // 'catalog.load'
 */
export function compileContract(doc, options = {}, Validator = JarenValidator, compileCoercion = undefined) {
  const validator = options.validator ?? new Validator({ collectErrors: true, skipErrors: false });
  if (options.schemas !== undefined) {
    if (!Array.isArray(options.schemas)) throw new TypeError('compileContract: options.schemas must be an array of schemas with $id');
    for (let i = 0; i < options.schemas.length; i++) {
      const s = options.schemas[i];
      if (!isJsonObject(s) || typeof s.$id !== 'string') {
        throw new TypeError(`compileContract: options.schemas[${i}] must be a schema object with a string $id`);
      }
      validator.addSchema(s);
    }
  }
  // a validator without the query vocabulary compiles a schema behind a $ref when it is first applied:
  // a $query a schema spells refuses here, where it sits, and not at the first value it meets
  if (validator.hasQueryVocabulary !== true) {
    const given = Array.isArray(options.schemas) ? options.schemas : [];
    for (let i = 0; i < given.length; i++) {
      const spelled = firstQueryKeyword(given[i]);
      const cause = spelled === null ? undefined : queryRefusal(validator, spelled.value);
      if (spelled !== null && cause !== undefined) {
        throw refuse('JC0007', `the schema '${given[i].$id}' of options.schemas[${i}] failed to compile at `
          + `${spelled.docPath === '' ? '#' : `#${spelled.docPath}`}: ${cause.message}`, '', cause);
      }
    }
  }

  if (!isJsonObject(doc)) throw refuse('JC0001', 'the contract document must be an object', '');
  const src = deepFreeze(snapshot(doc, '', new Set()));
  /** @type {RefScope} */
  const scope = { src, anchors: collectSameDocumentAnchors(src), validator, held: undefined, documents: new Map(), uri: '' };

  checkRoot(src, scope);

  // ——— per-operation structure ———
  /** @type {Set<string>} method + shape */
  const shapes = new Set();
  /** @type {string[]} */
  const ids = [];
  /** @type {{ id: string, kind: 'read' | 'command' | 'subscribe', doc: string | null, input: any, inputEffective: any, members: string[], output: any, errors: { code: string, status: number, schema: any }[], policy: CompiledPolicy, http: CompiledHttp }[]} */
  const parsed = [];
  const opIds = Object.keys(src.operations);
  for (let n = 0; n < opIds.length; n++) {
    const id = opIds[n];
    const base = at('/operations', id);
    if (!OP_ID.test(id)) {
      throw refuse('JC0003', `operation id '${id}' must match ${CONTRACT_GRAMMARS.operationId}`, base);
    }
    const op = src.operations[id];
    if (!isJsonObject(op)) throw refuse('JC0002', `operation '${id}' must be an object`, base);
    const om = Object.keys(op);
    for (let i = 0; i < om.length; i++) {
      if (!OP_MEMBERS.has(om[i])) {
        throw refuse('JC0013',
          `unknown operation member '${om[i]}' — the operation vocabulary is closed (kind, input, output, errors, policy, http, doc)`,
          at(base, om[i]));
      }
    }
    if (!KINDS.includes(op.kind)) {
      throw refuse('JC0004', "kind must be 'read', 'command' or 'subscribe'", at(base, 'kind'));
    }
    /** @type {'read' | 'command' | 'subscribe'} */
    const kind = op.kind;
    if (op.doc !== undefined && typeof op.doc !== 'string') {
      throw refuse('JC0015', 'doc must be a string', at(base, 'doc'));
    }
    if (op.output === undefined) throw refuse('JC0006', 'output is required (a schema; `true` accepts anything)', at(base, 'output'));
    if (!isSchema(op.output)) throw refuse('JC0006', 'output must be a schema (an object or a boolean)', at(base, 'output'));
    checkRefs(op.output, at(base, 'output'), scope, false);

    let inputEffective = null;
    /** @type {string[]} */
    let members = [];
    let declaredMembers = null;
    if (op.input !== undefined) {
      if (!isJsonObject(op.input)) throw refuse('JC0005', 'input must be an object schema (or a $ref to one)', at(base, 'input'));
      checkRefs(op.input, at(base, 'input'), scope, false);
      inputEffective = effectiveSchema(op.input, scope);
      if (!isJsonObject(inputEffective) || inputEffective.type !== 'object') {
        throw refuse('JC0005', 'input must be a schema whose effective type is object (declare "type": "object")', at(base, 'input'));
      }
      members = isJsonObject(inputEffective.properties) ? Object.keys(inputEffective.properties) : [];
      declaredMembers = members;
    }

    const errors = checkErrors(op.errors, at(base, 'errors'), scope);
    const policy = checkPolicy(op.policy, kind, declaredMembers, at(base, 'policy'));
    const http = checkHttp(op.http, id, kind, members, at(base, 'http'));
    if (http.opaque) {
      // the raw handler owns the bytes: the binding never reads a key and
      // client.bytes() never retries, so either declaration would be
      // advertised and never enforced — the handler owns them (§4.5, §8)
      if (policy.idempotency !== 'none') {
        throw refuse('JC0022',
          `an opaque operation (media ${http.media}) cannot declare policy.idempotency '${policy.idempotency}' — its raw path never reads an Idempotency-Key, so the handler owns its own idempotency`,
          at(at(base, 'policy'), 'idempotency'));
      }
      if (policy.retry !== null) {
        throw refuse('JC0022',
          `an opaque operation (media ${http.media}) cannot declare policy.retry — bytes() never retries a stream, so the caller owns the retry`,
          at(at(base, 'policy'), 'retry'));
      }
    }
    if ((http.status === 204 || http.status === 205) && !http.opaque && !admitsNull(effectiveSchema(op.output, scope))) {
      throw refuse('JC0012',
        `http.status ${http.status} carries no content, but the output schema never admits null — the value could not be answered; declare an output that admits null, or another status`,
        at(at(base, 'http'), 'status'));
    }

    const shape = `${http.method} ${pathShape(http.template)}`;
    if (shapes.has(shape)) {
      throw refuse('JC0010', `operation '${id}' shares the route shape ${shape} with an earlier operation`,
        op.http === undefined ? base : at(at(base, 'http'), 'path'));
    }
    shapes.add(shape);

    ids.push(id);
    parsed.push({
      id, kind, doc: op.doc === undefined ? null : op.doc,
      input: op.input === undefined ? null : op.input, inputEffective, members,
      output: op.output, errors, policy, http,
    });
  }

  // a validator without the query vocabulary compiles a schema behind a $ref when it is first applied:
  // a $query the document spells refuses here, where it sits, and not at the first value it meets
  if (validator.hasQueryVocabulary !== true) {
    const spelled = firstQueryKeyword(src);
    const cause = spelled === null ? undefined : queryRefusal(validator, spelled.value);
    if (spelled !== null && cause !== undefined)
      throw refuse('JC0007', `the schema failed to compile: ${cause.message}`, spelled.docPath, cause);
  }

  // ——— references: the validator's whole-document probe ———
  const synthetic = `urn:jaren:contract:${++compileSequence}`;
  validator.addSchema({ ...src, $id: synthetic });
  scope.uri = synthetic;
  try {
    validator.compile({ $ref: `${synthetic}#` });
  }
  catch (err) {
    throw refuse('JC0007', `a $ref in the document does not resolve: ${asCause(err)?.message ?? 'unresolved'}`, '', asCause(err));
  }

  /**
   * @param {(string | number)[]} tokens
   * @param {string} docPath
   * @param {unknown} node - the schema at `tokens`
   * @returns {CompiledValidate}
   */
  function compileAt(tokens, docPath, node) {
    try {
      return validator.compile({ $ref: leavingRef(node, scope) ?? synthetic + fragment(tokens) });
    }
    catch (err) {
      throw refuse('JC0007', `the schema failed to compile: ${asCause(err)?.message ?? 'unresolved'}`, docPath, asCause(err));
    }
  }

  // ——— compilation ———
  /** @type {Record<string, CompiledOperation>} */
  const operations = {};
  /** @type {{ method: string, path: string, key: string }[]} */
  const routes = [];
  for (let n = 0; n < parsed.length; n++) {
    const p = parsed[n];
    const base = at('/operations', p.id);

    /** @type {CompiledInput | null} */
    let input = null;
    if (p.input !== null) {
      const validate = compileAt(['operations', p.id, 'input'], at(base, 'input'), p.input);
      /** @type {InputTransport | null} */
      let transport = null;
      const pathMembers = [];
      const queryMembers = [];
      const headerMembers = [];
      const repeated = [];
      const queryJson = [];
      /** @type {Record<string, any>} */
      const pick = {};
      /** @type {Record<string, any>} what each member decodes by */
      const decodePick = {};
      for (let i = 0; i < p.members.length; i++) {
        const m = p.members[i];
        const loc = p.http.in[m];
        if (loc === 'body') continue;
        const schema = p.inputEffective.properties[m];
        setObjectMember(pick, m, schema);
        // a nullable member reads as its non-null branch, whichever of the
        // two spellings it uses (splitNullable): it decodes by that branch
        // — the transport never carries a null (the client omits an
        // optional one and refuses a required one), and the normalizer
        // coerces neither a type array's items nor a union's branches —
        // and `anyOf: [array, null]` travels as JSON exactly as
        // `type: ['array', 'null']` does
        const eff = effectiveSchema(schema, scope);
        const split = splitNullable(eff);
        const decode = split === null ? schema : heldBranch(split.schema, eff, scope);
        setObjectMember(decodePick, m, decode);
        if (loc === 'path') pathMembers.push(m);
        else {
          if (loc === 'query') queryMembers.push(m);
          else headerMembers.push(m);
          const branch = split === null ? eff : effectiveSchema(decode, scope);
          const type = isJsonObject(branch) ? branch.type : undefined;
          if (type === 'array' || (Array.isArray(type) && type.includes('array'))) repeated.push(m);
          if (loc === 'query' && (type === 'object' || type === 'array'
            || (Array.isArray(type) && (type.includes('object') || type.includes('array'))))) queryJson.push(m);
        }
      }
      if (pathMembers.length + queryMembers.length + headerMembers.length > 0) {
        // the sub-schema is rooted on the document itself, so every
        // same-document `$ref` a member schema carries resolves exactly as
        // it does for the validator, and it carries the other documents the
        // refs reach, so a member one of them holds reads against it
        // JSON query values have the same typing discipline as a JSON
        // body: validate them verbatim, never coerce their descendants.
        const scalarPick = Object.fromEntries(Object.entries(decodePick).filter(([name]) => !queryJson.includes(name)));
        const sub = { ...src, ...heldDefinitions(scope), type: 'object', properties: scalarPick };
        const normalize = compileCoercion === undefined ? uncoerced(p.id) : compileCoercion(sub, { coerceTypes: true }, Validator);
        const declaredRequired = Array.isArray(p.inputEffective.required) ? p.inputEffective.required : [];
        transport = {
          normalize,
          coercion: compileCoercion === undefined ? { schema: sub, Validator } : null,
          members: { path: pathMembers, query: queryMembers, header: headerMembers, repeated },
          queryJson,
          schemas: pick,
          required: declaredRequired.filter((/** @type {unknown} */ r) => typeof r === 'string' && Object.hasOwn(pick, r)),
        };
      }
      input = { schema: p.input, effective: p.inputEffective, validate, transport };
    }

    /** @type {CompiledOutput} */
    const output = { schema: p.output, validate: compileAt(['operations', p.id, 'output'], at(base, 'output'), p.output),
      admitsNull: admitsNull(effectiveSchema(p.output, scope)) };

    /** @type {Record<string, CompiledErrorDecl>} */
    const errors = {};
    for (let i = 0; i < p.errors.length; i++) {
      const e = p.errors[i];
      setObjectMember(errors, e.code, {
        status: e.status,
        schema: e.schema,
        validate: e.schema === null
          ? null
          : compileAt(['operations', p.id, 'errors', e.code, 'schema'], at(at(at(base, 'errors'), e.code), 'schema'), e.schema),
      });
    }

    /** @type {CompiledOperation} */
    const compiled = {
      id: p.id, kind: p.kind, doc: p.doc,
      input, output, errors, policy: p.policy, http: p.http,
    };
    setObjectMember(operations, p.id, freezeAll(compiled));
    routes.push({ method: p.http.method, path: p.http.path, key: p.id });
  }

  const router = compileRoutes(routes);

  /**
   * @param {string} method
   * @param {string} path
   */
  function match(method, path) {
    const found = router.match(method, path);
    return found === null ? null : { op: operations[found.key], params: found.params };
  }

  /** @type {Contract} */
  const contract = {
    doc: src,
    id: src.id === undefined ? null : src.id,
    version: src.version === undefined ? null : src.version,
    compat: Object.freeze(src.compat === undefined ? [] : src.compat.slice()),
    operations: Object.freeze(operations),
    ids: Object.freeze(ids),
    match,
    allowed: router.allowed,
    describe: () => describeContract(contract),
    revision: (options) => contractRevision(contract, options),
    $defs: src.$defs === undefined ? Object.freeze({}) : src.$defs,
  };
  const frozen = freezeAll(contract);
  keepScope(frozen, scope);
  return frozen;
}
