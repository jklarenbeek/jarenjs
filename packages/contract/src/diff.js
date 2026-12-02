//@ts-check
/**
 * @file `diffContracts(a, b)`: what changed from contract `a` to contract
 * `b`, classified by the published rule table (docs/CONTRACT-FORMAT.md
 * §13, rows R1–R16) into `breaking`, `additive`, `neutral` and `unknown`
 * — where `unknown` is the honest fourth class: a schema construct the
 * checker does not model (an `if` beside a `then` and an `else` that
 * judge a value it moves apart, a union whose other variants judge some
 * of the values its change moves, a changed `pattern`, an external `$ref`
 * it cannot read) is REPORTED,
 * never silently classed.
 *
 * The schema comparison walks the two sides in parallel over the resolved
 * structure — a bare `{ "$ref": "#/$defs/X" }` hop is followed with the
 * same rules the compiler used, and so is one into another document the
 * side was compiled with (`options.schemas`), a `$ref` inside it read
 * against that document — and models exactly the
 * R6 keyword set (`type`, `const`, `enum`, the numeric bounds `maximum`,
 * `minimum`, `exclusiveMaximum` and `exclusiveMinimum` — one end each,
 * the draft-04 boolean among them —, `multipleOf`, `maxLength`,
 * `minLength`, the item, member and `contains` counts, `pattern`) plus
 * object structure (`properties`, `required`, `additionalProperties`)
 * and `items`, and
 * walks the branches of the applicators whose direction is decidable —
 * an `allOf`, a `then`/`else` under the same `if`, an `if` beside only a
 * `then` (its direction flipped) or only an `else`, a `then` and an
 * `else` alike on each side (one schema applied whatever the `if`), an
 * `if` beside a `then` and an `else` one of which lies within the other
 * (or that moves only values both accept), a `dependentSchemas`
 * member, a `prefixItems` entry, a `contains` (flipped under a
 * `maxContains` with `minContains: 0`, both ways between two counts), a
 * `not` (flipped), an
 * `anyOf`/`oneOf` whose variants a type, a discriminator or the two
 * together tell apart (paired by that key, wherever they sit), or whose
 * one change sits in a variant apart from every other or in one whose
 * moved values the others accept all of or none of — branch
 * against branch with the same rules; a `not` or a `contains` on one
 * side only narrows or widens by its own values. A schema it proves
 * accepts nothing (`not: {}`, an empty `enum`, types that do not meet,
 * bounds that hold no number or no multiple of `multipleOf`, counts out
 * of order, a `pattern` no string within its length bounds matches — a
 * length counted as the side's validator counts it —, an item schema
 * some item must meet, read with the node's `allOf` conjuncts, …)
 * compares as `false` does; a `pattern` member a witness string shows
 * holding a value is any member, and one neither a witness, a proof nor
 * the pattern's language read exactly settles is R15 where its class
 * would rest on it (added to an open input).
 * Each schema object is read as the validator reads its place: a keyword
 * the draft governing it does not know yet (`prefixItems` before
 * 2020-12; `dependentSchemas`, `dependentRequired`, `minContains`,
 * `maxContains` and the `unevaluated*` pair before 2019-09) is no
 * keyword there — a `$ref` target under the nearest `$schema` on the way
 * to it —, and a place whose draft the walk cannot tell compares
 * by its text. Pure annotations (`title`,
 * `description`, `examples`, `$comment`, `deprecated`) never move a wire
 * byte and are ignored; every other keyword that differs between the two
 * sides lands in `unknown` (R15).
 * "Differs" is read through every `$ref` a side resolves: a construct the
 * walk does not model is equal only when what its references resolve to
 * is, so a change behind an unchanged spelling is reported, never lost.
 *
 * A nullable node has two spellings — `type: [T, 'null']` and a
 * two-branch `anyOf`/`oneOf` with a null-only branch — and the walk reads
 * them through `canonicalNullable` (`@jarenjs/core/schema`). Where they
 * accept the same values a respelling is neutral R16, and a change beside
 * it is read on the type-array spelling (its `docPath` names that
 * spelling's keyword). Where they may not (a `$query`, an `enum` or a
 * `$ref` in the branch), nothing is canonicalized and the walk above
 * reports what differs.
 *
 * A `Change`'s `docPath` points into the document that carries it — a
 * removal into `a`, everything else into `b` — composed over the RESOLVED
 * structure, so a constraint reached through a `$ref` reports the path a
 * validator error would name, not the `$defs` entry's.
 */

import { decodeJSONPointerSegment, encodeJSONPointerSegment } from '@jarenjs/json/pointer';
import { canonicalizeJson } from '@jarenjs/json/canonical';
import {
  canonicalNullable, splitNullable, SCHEMA_VALUE_KEYWORDS, SCHEMA_MAP_KEYWORDS, SCHEMA_LIST_KEYWORDS, TYPE_SCOPED_KEYWORDS,
} from '@jarenjs/core/schema';
import { shortestDecimal } from '@jarenjs/core/math';
import { JarenValidator } from '@jarenjs/validate';
import { collectSameDocumentAnchors, createSchemaPatternTester, detectSchemaDraft, resolveSameDocumentRef } from '@jarenjs/validate/references';

import { followRef, fragment } from './compile.js';
import { compileContract } from './compile-query.js';
import { patternMatchesNothing, stringsHeld } from './pattern.js';
import { contractScope, heldUri } from './held.js';
import { ContractHostError } from './errors.js';
import { bareMedia } from './http/wire.js';
import { isCompiledContract } from './public.js';
import { pathShape } from '@jarenjs/core/route';

export { isCompatible, compatReason } from './compat.js';

/**
 * @typedef {import('./compile.js').Contract} Contract
 * @typedef {import('./compile.js').CompiledOperation} CompiledOperation
 */

/**
 * One classified change.
 * @typedef {Object} Change
 * @property {string} kind - a stable slug naming what changed (`'operation-removed'`, `'input-narrowed'`, …)
 * @property {string} op - the operation id
 * @property {string} docPath - RFC 6901 pointer to the change (into `a` for a removal, into `b` otherwise)
 * @property {unknown} [from] - the old value, where one exists
 * @property {unknown} [to] - the new value, where one exists
 * @property {string} rule - the §13 row: `'R1'`–`'R16'`
 * @property {string} [note] - the honesty rider some rows carry (R5's "now ignored, not validated")
 * @property {'server'} [audience] - present, under `audience: 'all'`, on every
 *   change of a server-audience operation
 */

/**
 * @typedef {Object} ContractDiff
 * @property {Change[]} breaking
 * @property {Change[]} additive
 * @property {Change[]} neutral
 * @property {Change[]} unknown
 */

/** Keywords compared as constraints (the R6 set). */
const CONSTRAINTS = ['type', 'const', 'enum', 'maximum', 'minimum', 'exclusiveMaximum', 'exclusiveMinimum', 'multipleOf',
  'maxLength', 'minLength', 'pattern', 'maxItems', 'minItems', 'maxProperties', 'minProperties', 'maxContains', 'minContains'];
const CONSTRAINT_SET = new Set(CONSTRAINTS);

/**
 * The two keywords bounding each end of the numbers a schema admits, the
 * upper end first: the walk reads each end as one bound ({@link numericEnd}).
 */
const NUMERIC_ENDS = [['maximum', 'exclusiveMaximum'], ['minimum', 'exclusiveMinimum']];
/**
 * Each numeric bound keyword, with the keywords bounding the same end: a
 * change at one is masked where a schema beside it holds the other
 * ({@link mayConstrain}).
 */
const SAME_END = new Map(NUMERIC_ENDS.flatMap((keys) => keys.map((key) => /** @type {[string, string[]]} */ ([key, keys]))));

/**
 * The length and count bounds, each with the way it tightens and the
 * bound its absence stands for (one that admits every value).
 * @type {[string, 'lower' | 'higher', number][]}
 */
const COUNT_BOUNDS = [['maxLength', 'lower', Infinity], ['minLength', 'higher', 0], ['maxItems', 'lower', Infinity], ['minItems', 'higher', 0],
  ['maxProperties', 'lower', Infinity], ['minProperties', 'higher', 0]];

/**
 * The keywords the validator reads only from the draft that introduced
 * them, with that draft: a place governed by a `$schema` naming an
 * earlier draft reads such a keyword as an unknown one. The validator
 * reads every other keyword wherever it appears — `if`, `contains`,
 * `const`, a numeric `exclusiveMaximum` and a boolean one alike.
 */
const READ_SINCE = new Map([['prefixItems', 2020], ['dependentSchemas', 2019], ['dependentRequired', 2019],
  ['minContains', 2019], ['maxContains', 2019], ['unevaluatedProperties', 2019], ['unevaluatedItems', 2019]]);

/** Keywords the object-structure pass owns. */
const STRUCTURE = new Set(['properties', 'required', 'additionalProperties', 'items']);

/** Pure annotations — no wire behavior, never reported. */
const ANNOTATIONS = new Set(['title', 'description', 'examples', '$comment', 'deprecated']);

/** Resolution artifacts the parallel walk consults, never compares. */
const RESOLUTION = new Set(['$ref', '$defs', 'definitions', '$anchor', '$id', '$schema']);

/** The stable canonical text of any JSON value (for deep equality). */
const canon = (/** @type {unknown} */ v) => (v === undefined ? 'undefined' : canonicalizeJson(v));

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * One side of the parallel walk: the schema resolution scope — the
 * document, its names, and the scope its compile resolved refs in, which
 * holds the other documents those refs reach (`undefined` for a contract
 * `compileContract` did not return) —, and the drafts its schema objects
 * are read under ({@link readPlaces}).
 * @typedef {{ doc: any, anchors: Map<string, object>, places: Places, scope: RefScope | undefined }} Side
 */

/** @typedef {import('./compile.js').RefScope} RefScope */

/**
 * The drafts each schema object of one contract is read under, as bits
 * ({@link BEFORE_2019}, {@link IN_2019}, {@link FROM_2020}) — more than
 * one where the walk cannot tell which — and each object as read there,
 * by {@link placed}.
 * @typedef {{ drafts: Map<object, number>, read: WeakMap<object, { node: any } | { opaque: string }> }} Places
 */

/**
 * A schema applied beside a branch the walk reads by direction, with the
 * pointer tokens from the node to the branch's instance location.
 * @typedef {{ schema: unknown, side: Side, prefix: string[] }} Beside
 */

/**
 * The schema the `$ref` of `node` names on one side, read against the
 * document holding `node` ({@link followRef}): a same-document one inside
 * the contract, and one into or inside another document the side's
 * validator holds against that document. `undefined` where it does not
 * resolve — among them an external one of a side whose compile scope the
 * walk cannot reach.
 * @param {Record<string, any>} node
 * @param {Side} side
 * @returns {any}
 */
function refTarget(node, side) {
  if (side.scope !== undefined) return followRef(node.$ref, node, side.scope);
  return node.$ref.startsWith('#') ? resolveSameDocumentRef(node.$ref, side.doc, side.anchors) : undefined;
}

/**
 * Resolve bare `{ $ref }` hops — inside the document, and into and
 * inside another document the side holds ({@link refTarget}). Returns the
 * resolved node as its place reads it ({@link placed}), or a marker naming
 * the keyword of a shape the walk cannot model, or the text of an external
 * `$ref` it cannot read.
 * @param {any} node
 * @param {Side} side
 * @returns {{ node: any } | { external: string } | { opaque: string }}
 */
function resolveHops(node, side) {
  const seen = new Set();
  while (isObject(node) && typeof node.$ref === 'string') {
    if (Object.keys(node).length > 1) return { opaque: '$ref' }; // $ref with siblings — not modeled
    if (seen.has(node)) return { opaque: '$ref' };
    seen.add(node);
    const target = refTarget(node, side);
    if (target === undefined) {
      return node.$ref.startsWith('#') || side.scope?.held?.places.has(node) ? { opaque: '$ref' } : { external: node.$ref };
    }
    node = target;
  }
  return placed(node, side);
}

/** A place read under a draft before 2019-09: none of the {@link READ_SINCE} keywords is one there. */
const BEFORE_2019 = 1;
/** A place read under 2019-09: every {@link READ_SINCE} keyword but `prefixItems` is one there. */
const IN_2019 = 2;
/** A place read under 2020-12 or later, or under no declared draft: every keyword is one there. */
const FROM_2020 = 4;
/** A place the walk cannot tell the draft of. */
const ANY_DRAFT = BEFORE_2019 | IN_2019 | FROM_2020;

/**
 * The drafts that read a {@link READ_SINCE} keyword, as bits.
 * @param {number} since
 */
const readingFrom = (since) => (since >= 2020 ? FROM_2020 : IN_2019 | FROM_2020);

/**
 * The draft of a schema object that declares `$schema`, as bits: the one
 * its URI names ({@link detectSchemaDraft}), read as a validator holding
 * no meta-schema reads it — a dialect it does not know reads as draft-07.
 * @param {Record<string, any>} node
 */
function declaredDrafts(node) {
  const draft = detectSchemaDraft(node);
  return draft < 2019 ? BEFORE_2019 : draft < 2020 ? IN_2019 : FROM_2020;
}

/**
 * The drafts every schema object of a contract may be read under, as the
 * validator reads each place: an object declaring `$schema` under the
 * draft it names, any other under the drafts its parent schema object is
 * read under — from an operation's schemas and the root definitions,
 * which the document declares no draft for. The target of a `$ref` in
 * the contract document is read at its own place, as the validator reads
 * every reach of it: under the nearest `$schema` on the way to it in the
 * document ({@link documentIndex}), whatever the draft of the place the
 * reference sits in. A schema of another document (one registered
 * through `options.schemas`, reached by a `$ref` read against the
 * document holding it) that declares none is read under any draft.
 * @param {Contract} contract
 * @param {Map<string, object>} anchors
 * @param {RefScope | undefined} scope - the scope the contract's compile resolved refs in
 * @returns {Places}
 */
function readPlaces(contract, anchors, scope) {
  const doc = contract.doc;
  /** @type {Map<object, number>} */
  const drafts = new Map();
  /** @param {unknown} target */
  const ownPlace = (target) => documentIndex(doc).places.get(/** @type {object} */ (target))?.draft ?? FROM_2020;
  /** @param {unknown} value @param {number} inherited */
  const visit = (value, inherited) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, inherited);
      return;
    }
    if (!isObject(value)) return;
    const before = drafts.get(value) ?? 0;
    const mask = (typeof value.$schema === 'string' ? declaredDrafts(value) : inherited) | before;
    if (mask === before) return;
    drafts.set(value, mask);
    for (const [key, inner] of Object.entries(value)) {
      if (SCHEMA_VALUES.has(key) || SCHEMA_LISTS.has(key)) visit(inner, mask);
      else if ((SCHEMA_MAPS.has(key) || key === '$defs' || key === 'definitions') && isObject(inner)) visit(Object.values(inner), mask);
    }
    if (typeof value.$ref !== 'string') return;
    if (scope === undefined) {
      if (value.$ref.startsWith('#')) {
        const target = resolveSameDocumentRef(value.$ref, doc, anchors);
        visit(target, ownPlace(target));
      }
      return;
    }
    const target = followRef(value.$ref, value, scope);
    visit(target, scope.held?.places.has(target) ? ANY_DRAFT : ownPlace(target));
  };
  for (const key of ['$defs', 'definitions']) if (isObject(doc[key])) visit(Object.values(doc[key]), FROM_2020);
  for (const id of contract.ids) {
    const op = contract.operations[id];
    visit(op.input?.schema, FROM_2020);
    visit(op.output.schema, FROM_2020);
    visit(Object.values(op.errors).map((error) => error.schema), FROM_2020);
  }
  for (const id of contract.ids) {
    const effective = contract.operations[id].input?.effective;
    if (isObject(effective) && !drafts.has(effective)) visit(effective, ANY_DRAFT);
  }
  return { drafts, read: new WeakMap() };
}

/**
 * Where each object of a contract document sits: its pointer tokens and
 * the draft it is read under as the target of a `$ref`, as bits — the one
 * the nearest `$schema` on the way to it names (its own, or one an object
 * above it declares, schema or not: a keyword no draft defines, a
 * resource with its own `$id`) or, with none on the way, every keyword's.
 * Read once per document.
 * @param {unknown} doc
 * @returns {DocumentIndex}
 */
function documentIndex(doc) {
  let index = indexes.get(/** @type {object} */ (doc));
  if (index !== undefined) return index;
  /** @type {Map<object, { draft: number, tokens: string[] }>} */
  const places = new Map();
  /** @type {[unknown, number, string[]][]} */
  const stack = [[doc, FROM_2020, []]];
  while (stack.length > 0) {
    const [value, inherited, tokens] = /** @type {[unknown, number, string[]]} */ (stack.pop());
    if (Array.isArray(value)) {
      value.forEach((item, k) => stack.push([item, inherited, [...tokens, String(k)]]));
      continue;
    }
    if (!isObject(value) || places.has(value)) continue;
    const draft = typeof value.$schema === 'string' ? declaredDrafts(value) : inherited;
    places.set(value, { draft, tokens });
    for (const [key, inner] of Object.entries(value)) stack.push([inner, draft, [...tokens, key]]);
  }
  index = { places };
  indexes.set(/** @type {object} */ (doc), index);
  return index;
}

/** @typedef {{ places: Map<object, { draft: number, tokens: string[] }> }} DocumentIndex */

/** {@link documentIndex}'s answers, by document. @type {WeakMap<object, DocumentIndex>} */
const indexes = new WeakMap();

/**
 * A schema object as its place reads it ({@link readPlaces}): without
 * the {@link READ_SINCE} keywords no draft it may be read under knows,
 * or, where some do and some do not, a marker naming the first such
 * keyword — the walk cannot tell whether it applies. An object the
 * contract's walk did not place (one the walk composed from read ones)
 * is read as it is.
 * @param {unknown} node
 * @param {Side} side
 * @returns {{ node: any } | { opaque: string }}
 */
function placed(node, side) {
  if (!isObject(node)) return { node };
  const mask = side.places.drafts.get(node);
  if (mask === undefined || mask === FROM_2020) return { node };
  let found = side.places.read.get(node);
  if (found === undefined) {
    /** @type {string[]} */
    const inert = [];
    for (const [keyword, since] of READ_SINCE) {
      if (node[keyword] === undefined) continue;
      const reading = readingFrom(since);
      if ((mask & reading) === 0) inert.push(keyword);
      else if ((mask & ~reading) !== 0) {
        found = { opaque: keyword };
        break;
      }
    }
    found ??= { node: inert.length === 0 ? node : Object.fromEntries(Object.entries(node).filter(([key]) => !inert.includes(key))) };
    side.places.read.set(node, found);
  }
  return found;
}

/**
 * The first {@link READ_SINCE} keyword of two schema objects whose places
 * read it differently — a keyword on one side, an unknown one on the
 * other, or one the walk cannot tell on either — or `null`: two spellings
 * alike as text validate apart where their drafts read them apart.
 * @param {Record<string, any>} x
 * @param {Record<string, any>} y
 * @param {Side} a
 * @param {Side} b
 * @returns {string | null}
 */
function readApart(x, y, a, b) {
  const mx = a.places.drafts.get(x) ?? FROM_2020;
  const my = b.places.drafts.get(y) ?? FROM_2020;
  if (mx === my) return null;
  for (const [keyword, since] of READ_SINCE) {
    if (x[keyword] === undefined && y[keyword] === undefined) continue;
    const reading = readingFrom(since);
    const read = (/** @type {number} */ mask) => `${(mask & reading) !== 0}${(mask & ~reading) !== 0}`;
    if (read(mx) !== read(my)) return keyword;
  }
  return null;
}

/** Keywords whose value is one schema (a tuple `items` included). */
const SCHEMA_VALUES = new Set([...SCHEMA_VALUE_KEYWORDS, 'additionalItems']);
/** Keywords whose value maps names to schemas (`dependencies` may also map a name to a list of names). */
const SCHEMA_MAPS = new Set([...SCHEMA_MAP_KEYWORDS, 'dependencies']);
/** Keywords whose value lists schemas. */
const SCHEMA_LISTS = new Set(SCHEMA_LIST_KEYWORDS);
/** Data keywords whose value is a set: a reorder accepts the same values. */
const VALUE_SETS = new Set(['type', 'enum', 'required']);

/**
 * Where two schema values first accept different values once every
 * same-document `$ref` on each side is followed into its own document:
 * the pointer (over the resolved structure, from `path`) and the two
 * values there, or `null` when they validate alike. Two spellings that
 * are equal as text can still differ here, because a `$ref` names a
 * location, not a schema — the walk below compares by text wherever it
 * does not model a construct, and this is what keeps such a construct
 * from reading as unchanged. Annotations and resolution artifacts are
 * skipped, as the walk skips them; `enum`, `required` and `type` compare
 * as sets; every other keyword that is not a schema position compares
 * as data, so a `$ref` inside a `const` is never followed.
 * @param {string} key - the keyword holding `x` and `y`
 * @param {unknown} x
 * @param {unknown} y
 * @param {string} path - pointer to the keyword's value
 * @param {Side} a
 * @param {Side} b
 * @param {Map<object, Set<object>>} pairs - schema pairs under comparison (a recursive schema terminates)
 * @returns {{ path: string, from: unknown, to: unknown } | null}
 */
function divergence(key, x, y, path, a, b, pairs) {
  const at = { path, from: x, to: y };
  if (SCHEMA_VALUES.has(key)) {
    if (Array.isArray(x) && Array.isArray(y)) return divergenceInList(x, y, path, a, b, pairs);
    return schemaDivergence(x, y, path, a, b, pairs);
  }
  if (SCHEMA_LISTS.has(key) && Array.isArray(x) && Array.isArray(y)) return divergenceInList(x, y, path, a, b, pairs);
  if (SCHEMA_MAPS.has(key) && isObject(x) && isObject(y)) {
    for (const name of new Set([...Object.keys(x), ...Object.keys(y)])) {
      const inner = path + '/' + encodeJSONPointerSegment(name);
      if (!Object.hasOwn(x, name) || !Object.hasOwn(y, name)) return { path: inner, from: x[name], to: y[name] };
      const found = Array.isArray(x[name]) || Array.isArray(y[name])
        ? (canon(x[name]) === canon(y[name]) ? null : { path: inner, from: x[name], to: y[name] })
        : schemaDivergence(x[name], y[name], inner, a, b, pairs);
      if (found !== null) return found;
    }
    return null;
  }
  if (VALUE_SETS.has(key)) {
    const texts = (/** @type {unknown} */ v) => [...new Set((Array.isArray(v) ? v : [v]).map(canon))].sort().join(',');
    return texts(x) === texts(y) ? null : at;
  }
  return canon(x) === canon(y) ? null : at;
}

/**
 * {@link divergence} over two lists of schemas, index by index.
 * @param {unknown[]} x @param {unknown[]} y @param {string} path
 * @param {Side} a @param {Side} b @param {Map<object, Set<object>>} pairs
 * @returns {{ path: string, from: unknown, to: unknown } | null}
 */
function divergenceInList(x, y, path, a, b, pairs) {
  if (x.length !== y.length) return { path, from: x, to: y };
  for (let i = 0; i < x.length; i++) {
    const found = schemaDivergence(x[i], y[i], `${path}/${i}`, a, b, pairs);
    if (found !== null) return found;
  }
  return null;
}

/**
 * {@link divergence} for two schemas: a `$ref` on either side is followed
 * where the side resolves it ({@link refTarget}; an external one it cannot
 * read compares by its text), and a keyword their places' drafts read
 * apart ({@link readApart}) is where they differ.
 * @param {unknown} x @param {unknown} y @param {string} path
 * @param {Side} a @param {Side} b @param {Map<object, Set<object>>} pairs
 * @returns {{ path: string, from: unknown, to: unknown } | null}
 */
function schemaDivergence(x, y, path, a, b, pairs) {
  if (!isObject(x) || !isObject(y)) return canon(x) === canon(y) ? null : { path, from: x, to: y };
  let seen = pairs.get(x);
  if (seen !== undefined && seen.has(y)) return null; // in progress: the cycle closes on itself
  if (seen === undefined) pairs.set(x, (seen = new Set()));
  seen.add(y);
  const unread = readApart(x, y, a, b);
  if (unread !== null) return { path: path + '/' + unread, from: x[unread], to: y[unread] };
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (ANNOTATIONS.has(key) || (RESOLUTION.has(key) && key !== '$ref')) continue;
    if (!Object.hasOwn(x, key) || !Object.hasOwn(y, key)) {
      return { path: path + '/' + encodeJSONPointerSegment(key), from: x[key], to: y[key] };
    }
    if (key === '$ref') {
      const ta = typeof x.$ref === 'string' ? refTarget(x, a) : undefined;
      const tb = typeof y.$ref === 'string' ? refTarget(y, b) : undefined;
      // the target is read at this node's own pointer: the resolved structure
      const found = ta === undefined || tb === undefined
        ? (x.$ref === y.$ref ? null : { path: path + '/$ref', from: x.$ref, to: y.$ref })
        : schemaDivergence(ta, tb, path, a, b, pairs);
      if (found !== null) return found;
      continue;
    }
    const found = divergence(key, x[key], y[key], path + '/' + encodeJSONPointerSegment(key), a, b, pairs);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Whether two schemas validate differently: their text differs, or it is
 * equal and a `$ref` inside resolves to schemas that differ.
 * @param {unknown} x @param {unknown} y @param {Side} a @param {Side} b
 */
const schemasDiffer = (x, y, a, b) => canon(x) !== canon(y) || schemaDivergence(x, y, '', a, b, new Map()) !== null;

/**
 * The event sink of one schema comparison.
 * @typedef {Object} Sink
 * @property {(direction: 'narrowed' | 'widened', keyword: string, path: string, from: unknown, to: unknown) => void} constraint
 * @property {(event: 'removed' | 'added-required' | 'added-optional' | 'made-required' | 'made-optional',
 *   direction: 'narrowed' | 'widened' | 'unknown' | null, path: string, member: string, closedBefore: boolean,
 *   catchAll?: string | null) => void} member
 *   `direction` is the AP-aware narrowing/widening reading of the member
 *   event (`null` when it is a no-op, e.g. an unconstrained optional
 *   member added to an open object; `'unknown'` when a constraining
 *   catch-all — named by `catchAll` — judges the member on the other
 *   side); `closedBefore` says whether the object refused unknown members
 *   in `a` (`additionalProperties` or `unevaluatedProperties` false) — an
 *   output member a closed schema never allowed is one the old client's
 *   validator refuses
 * @property {(keyword: string, path: string, from: unknown, to: unknown) => void} unknown
 * @property {(path: string, from: unknown, to: unknown) => void} respelled - a nullable
 *   node respelled between a type array and a two-branch `anyOf`/`oneOf` (R16)
 */

/**
 * Which of the two nullable spellings a node uses.
 * @param {Record<string, any>} node
 * @returns {'anyOf' | 'oneOf' | 'type'}
 */
function nullableSpelling(node) {
  return Array.isArray(node.anyOf) ? 'anyOf' : Array.isArray(node.oneOf) ? 'oneOf' : 'type';
}

/**
 * The index of the non-null branch of a two-branch nullable union — the
 * branch that, paired with a null branch, still reads as nullable (the
 * null-only rule stays @jarenjs/core/schema's own).
 * @param {readonly unknown[]} branches
 * @returns {number}
 */
function nonNullBranch(branches) {
  return branches.findIndex((branch) => splitNullable({ anyOf: [branch, { type: 'null' }] }) !== null);
}

/**
 * The one spelling of a nullable node ({@link canonicalNullable}) as its
 * places read it: a union's spelling takes the keywords of its non-null
 * branch, which are read where the branch sits ({@link placed}) — so a
 * keyword its draft does not know yet is none there — and the node has
 * no one spelling (`null`) where the walk cannot tell the branch's draft.
 * @param {Record<string, any>} node - already read at its own place
 * @param {Side} side
 * @returns {Record<string, any> | null}
 */
function canonicalAt(node, side) {
  const canonical = canonicalNullable(node);
  if (canonical === null || nullableSpelling(node) === 'type') return canonical;
  const branches = node[nullableSpelling(node)];
  const branch = branches[nonNullBranch(branches)];
  const read = placed(branch, side);
  if ('opaque' in read) return null;
  return read.node === branch ? canonical
    : Object.fromEntries(Object.entries(canonical).filter(([key]) => !Object.hasOwn(branch, key) || Object.hasOwn(read.node, key)));
}

/** The in-place applicators: a constraint may sit inside one, so one on one side only may have moved. */
const APPLICATORS = ['anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else', 'dependentSchemas'];

/** @param {Record<string, any>} node */
const carriesApplicator = (node) => APPLICATORS.some((key) => node[key] !== undefined);

/**
 * Whether an in-place applicator of a schema may hold what `what` names
 * at the schema's own location — the member `member` (a branch that
 * names or requires it, closes the object, or carries a catch-all) or
 * the keyword `keyword` — or a branch carries an applicator of its own or
 * cannot be followed ({@link mayConstrain}): a member, a requirement or a
 * constraint present on the other side only may have moved into it. An
 * applicator none of whose branches may hold it judges nothing the rows
 * that read it read.
 * @param {Record<string, any>} node
 * @param {Side} side
 * @param {{ keyword?: string, member?: string }} what
 */
function applicatorMayHold(node, side, what) {
  return APPLICATORS.some((key) => {
    const value = node[key];
    if (value === undefined) return false;
    const branches = Array.isArray(value) ? value : key === 'dependentSchemas' && isObject(value) ? Object.values(value) : [value];
    return branches.some((branch) => mayConstrain(branch, [], side, what));
  });
}

/**
 * Whether an object schema forbids the members it does not name.
 * @param {Record<string, any>} node
 */
const closedObject = (node) => node.additionalProperties === false || node.unevaluatedProperties === false;

/**
 * The keyword of a catch-all that constrains the members an object schema
 * does not name — a member added beside it may or may not satisfy it,
 * which the checker cannot decide — or `null`.
 * @param {Record<string, any>} node
 * @returns {string | null}
 */
function constrainingCatchAll(node) {
  for (const key of ['additionalProperties', 'unevaluatedProperties']) {
    const value = node[key];
    if (value !== undefined && value !== true && value !== false && !(isObject(value) && Object.keys(value).length === 0)) return key;
  }
  if (isObject(node.patternProperties) && Object.keys(node.patternProperties).length > 0) return 'patternProperties';
  if (node.propertyNames !== undefined && node.propertyNames !== true) return 'propertyNames';
  return null;
}

/**
 * What an object schema applies to a member its `properties` does not
 * name, when the walk can say: `false` under a closed object, `true`
 * under an open one — or `undefined` when a catch-all that constrains
 * (`patternProperties` included, closed or not) or an applicator may
 * judge the member instead.
 * @param {Record<string, any>} node
 * @returns {boolean | undefined}
 */
function unnamedMember(node) {
  if (carriesApplicator(node) || constrainingCatchAll(node) !== null) return undefined;
  return !closedObject(node);
}

/**
 * A member `X` declares with a schema that accepts nothing — `false`,
 * directly or through same-document `$ref`s, or any schema
 * {@link acceptsNothing} proves empty — without requiring it, while `Y`
 * neither names nor requires it, is no member of its own: what `Y`
 * applies to it — `false` closed, `true` open — is what its schema
 * compares against, so a closed object that drops or adds it moves
 * nothing, and an open one that adds it narrows.
 * `undefined` for any other pair, which the member rows classify.
 * @param {string} m
 * @param {Record<string, any> | null} X - the side naming `m`
 * @param {Side} x
 * @param {Record<string, any> | null} Y - the other side
 * @returns {boolean | undefined} what `Y` applies to `m`
 */
function forbiddenOnOneSide(m, X, x, Y) {
  if (X === null || Y === null) return undefined;
  const names = (/** @type {Record<string, any>} */ node) => isObject(node.properties) && Object.hasOwn(node.properties, m);
  const requires = (/** @type {Record<string, any>} */ node) => Array.isArray(node.required) && node.required.includes(m);
  if (!names(X) || requires(X) || names(Y) || requires(Y)) return undefined;
  return acceptsNothing(X.properties[m], x) ? unnamedMember(Y) : undefined;
}

/**
 * The `patternProperties` entries of an object schema whose pattern
 * matches the name `m` (`[pattern, schema]`, in document order), as the
 * validator compiles a pattern; `null` when a pattern does not compile.
 * @param {Record<string, any>} node
 * @param {string} m
 * @returns {[string, unknown][] | null}
 */
function matchingPatterns(node, m) {
  if (!isObject(node.patternProperties)) return [];
  /** @type {[string, unknown][]} */
  const found = [];
  for (const [pattern, schema] of Object.entries(node.patternProperties)) {
    let matches;
    try {
      matches = createSchemaPatternTester(pattern);
    }
    catch {
      return null;
    }
    if (matches !== undefined && matches(m)) found.push([pattern, schema]);
  }
  return found;
}

/**
 * What the side `Y`, which does not name the member `m` in its
 * `properties`, applies to it, where that is not the member rows' answer
 * — `X` is the side that names it, `x` and `y` their scopes:
 * - `Y` closed, with `patternProperties` admitting the name: the pattern
 *   judges `m` there, not the closedness. One matching pattern while `X`
 *   has none is what `X`'s schema compares against; the same matching
 *   patterns on both sides apply beside the member on both, so `X`'s
 *   schema compares against `true` with those patterns `beside` it (a
 *   location they constrain is R15, not a direction); anything else, a
 *   `propertyNames` among it, is `'unknown'`.
 * - `requiredOnly` (`Y` requires `m` without declaring it): what `Y`
 *   applies to an unnamed member ({@link unnamedMember}), or `'unknown'`
 *   where a catch-all or an applicator may judge it.
 * `undefined` otherwise: the member rows classify it. `'unknown'` comes
 * as `{ unknown }`, naming the keyword that may judge the member.
 * @param {string} m
 * @param {Record<string, any>} X
 * @param {Side} x
 * @param {Record<string, any>} Y
 * @param {Side} y
 * @param {boolean} requiredOnly
 * @returns {{ applied: unknown, beside: Beside[] } | { unknown: string } | undefined}
 */
function appliedToUnnamed(m, X, x, Y, y, requiredOnly) {
  if (closedObject(Y) && isObject(Y.patternProperties)) {
    const theirs = matchingPatterns(Y, m);
    if (theirs === null) return { unknown: 'patternProperties' };
    if (theirs.length > 0) {
      const ours = matchingPatterns(X, m);
      const named = (/** @type {Record<string, any>} */ node) => node.propertyNames !== undefined && node.propertyNames !== true;
      if (named(X) || named(Y)) return { unknown: 'propertyNames' };
      if (ours !== null && ours.length === 0 && theirs.length === 1) return { applied: theirs[0][1], beside: [] };
      const alike = ours !== null && ours.length === theirs.length
        && ours.every(([pattern, schema], i) => pattern === theirs[i][0] && !schemasDiffer(schema, theirs[i][1], x, y));
      if (!alike) return { unknown: 'patternProperties' };
      /** @type {Beside[]} */
      const beside = [...ours.map(([, schema]) => ({ schema, side: x, prefix: [] })), ...theirs.map(([, schema]) => ({ schema, side: y, prefix: [] }))];
      return { applied: true, beside };
    }
  }
  if (!requiredOnly) return undefined;
  const applied = unnamedMember(Y);
  return applied === undefined ? { unknown: constrainingCatchAll(Y) ?? 'properties' } : { applied, beside: [] };
}

/**
 * Whether a node reads the annotations its in-place applicators produce:
 * dropping a member from a branch then refuses it instead of freeing it,
 * so no branch change has a direction the branch alone decides.
 * @param {Record<string, any>} node
 */
const readsAnnotations = (node) => node.unevaluatedProperties !== undefined || node.unevaluatedItems !== undefined;

/**
 * Whether a constraint, a member or a requirement is present on one side
 * only — it may have moved between the node and one of its applicators,
 * which the walk reports as R15 at the node, so the branches it may have
 * moved into are not read by direction either.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 */
function oneSided(A, B) {
  if (CONSTRAINTS.some((key) => (A[key] === undefined) !== (B[key] === undefined))) return true;
  const differ = (/** @type {unknown[]} */ x, /** @type {unknown[]} */ y) =>
    x.length !== y.length || x.some((m) => !y.includes(m));
  const names = (/** @type {Record<string, any>} */ node) => (isObject(node.properties) ? Object.keys(node.properties) : []);
  const required = (/** @type {Record<string, any>} */ node) => [...new Set(Array.isArray(node.required) ? node.required : [])];
  return differ(names(A), names(B)) || differ(required(A), required(B));
}

const INTEGER = canon('integer');
const NUMBER = canon('number');
const STRING = canon('string');
const OBJECT = canon('object');
const ARRAY = canon('array');

/**
 * Whether a type set (canonical texts) admits every value of the type
 * `t` (a canonical text): a type set counts `integer` inside `number`,
 * since every integer is a number.
 * @param {string} t
 * @param {Set<string>} set
 */
const typeCovered = (t, set) => set.has(t) || (t === INTEGER && set.has(NUMBER));

/**
 * The JSON types (canonical texts, sorted) a union branch may accept: its
 * own `type` (read through bare `$ref` hops), or, without one, every type
 * a branch of its own `anyOf`/`oneOf` may accept; `null` when that is not
 * bounded by a `type` everywhere.
 * @param {unknown} branch
 * @param {Side} side
 * @param {Set<object>} [within] - the nodes being read (a recursive union ends unbounded)
 * @returns {string[] | null}
 */
function acceptedTypes(branch, side, within = new Set()) {
  const resolved = resolveHops(branch, side);
  if (!('node' in resolved) || !isObject(resolved.node) || within.has(resolved.node)) return null;
  const node = resolved.node;
  if (typeof node.type === 'string') return [canon(node.type)];
  if (Array.isArray(node.type)) return [...new Set(node.type.map(canon))].sort();
  const key = Array.isArray(node.anyOf) ? 'anyOf' : Array.isArray(node.oneOf) ? 'oneOf' : null;
  if (key === null) return null;
  within.add(node);
  const sets = node[key].map((/** @type {unknown} */ inner) => acceptedTypes(inner, side, within));
  within.delete(node);
  return sets.includes(null) ? null : [...new Set(sets.flat())].sort();
}

/**
 * Whether two type sets (canonical texts) share a value.
 * @param {string[]} x @param {string[]} y
 */
const typesMeet = (x, y) => x.some((t) => typeCovered(t, new Set(y))) || y.some((t) => typeCovered(t, new Set(x)));

/**
 * Whether two discriminator value sets (canonical texts) share a value.
 * @param {string[]} x @param {string[]} y
 */
const valuesMeet = (x, y) => x.some((v) => y.includes(v));

/**
 * The type sets (canonical texts) two schemas both admit: `integer`
 * where one says `number` and the other `integer`.
 * @param {string[]} x @param {string[]} y
 */
const typesBoth = (x, y) => [...new Set([...x.filter((t) => typeCovered(t, new Set(y))), ...y.filter((t) => typeCovered(t, new Set(x)))])];

/**
 * The type set (canonical texts) a `type` keyword's value names, or
 * `null` where it names none.
 * @param {unknown} type
 * @returns {string[] | null}
 */
const typeSet = (type) => (typeof type === 'string' ? [canon(type)] : Array.isArray(type) ? type.map(canon) : null);

/**
 * The JSON type of a value (a canonical text), `integer` for a whole number.
 * @param {unknown} v
 */
function typeOfValue(v) {
  if (v === null) return canon('null');
  if (Array.isArray(v)) return canon('array');
  if (typeof v === 'number') return canon(Number.isInteger(v) ? 'integer' : 'number');
  return canon(typeof v);
}

/** Keywords that leave a schema accepting every value. */
const INERT = new Set([...ANNOTATIONS, '$defs', 'definitions']);

/**
 * Whether a schema accepts every value: `true`, or an object of
 * annotations only (read through bare `$ref` hops).
 * @param {unknown} schema @param {Side} side
 */
function acceptsEverything(schema, side) {
  const resolved = resolveHops(schema, side);
  return 'node' in resolved && (resolved.node === true || (isObject(resolved.node) && Object.keys(resolved.node).every((key) => INERT.has(key))));
}

/**
 * Whether a schema provably accepts no value — a sound, cheap decision,
 * never a guess: `false`; a `not` of a schema that accepts everything; an
 * empty `enum`; a `const` outside the `enum`; a `const` or every `enum`
 * value outside the type set, which is the node's own `type` met with
 * each `allOf` conjunct's; type sets that do not meet; under a type set
 * of only numbers, bounds (exclusive ones among them) that hold no
 * number — under only `integer`, no integer ({@link rangeHoldsNothing})
 * — or no value the validator takes for a multiple of `multipleOf`
 * ({@link holdsNoMultiple}); under only strings, `minLength` over
 * `maxLength`, or a `pattern` no string matches, or none within the
 * length bounds beside it, counted as the side's validator counts a
 * length ({@link patternsHold}); under only arrays, `minItems` over
 * `maxItems`, or an item schema or a `contains` that accepts nothing
 * where an item must meet it ({@link itemsRefused}); under only
 * `object`, `minProperties` over `maxProperties`,
 * fewer `maxProperties` than the distinct members it requires, or a
 * required member the object refuses every value of ({@link
 * refusesMember}: its own schema or a matching pattern's accepts
 * nothing, a closed object does not admit it, or `propertyNames` refuses
 * its name); an `allOf` conjunct that accepts nothing, or an
 * `anyOf`/`oneOf` whose every variant does — the node's keywords read
 * together with those of its `allOf` conjuncts ({@link emptyNode}).
 * Read through bare
 * same-document `$ref` hops; any other schema answers `false` and is
 * compared as before. Each node is read once per side (a diamond of
 * `$ref`s stays linear).
 * @param {unknown} schema
 * @param {Side} side
 * @param {Set<object>} [within] - the nodes being read (a recursive schema ends undecided)
 * @returns {boolean}
 */
const acceptsNothing = (schema, side, within = new Set()) => emptiness(schema, side, within) === true;

/**
 * The keyword a schema's emptiness rests on where the walk cannot tell
 * whether it accepts any value — a `pattern` neither a witness nor a
 * length reading settles beside its bounds ({@link stringsHeld}), a
 * `propertyNames` the validator cannot be asked about a required name at
 * its place ({@link namesRefuse}) — or `null`: {@link acceptsNothing}
 * proves it empty, or no reading of it rests on such a keyword.
 * @param {unknown} schema
 * @param {Side} side
 * @returns {string | null}
 */
function emptinessUnsure(schema, side) {
  const answer = emptiness(schema, side, new Set());
  return typeof answer === 'string' ? answer : null;
}

/**
 * {@link acceptsNothing}'s reading of a schema: `true` where it accepts
 * nothing, the keyword the answer rests on where the walk cannot tell
 * ({@link emptinessUnsure}), `false` otherwise.
 * @param {unknown} schema
 * @param {Side} side
 * @param {Set<object>} within
 * @returns {boolean | string}
 */
function emptiness(schema, side, within) {
  const resolved = resolveHops(schema, side);
  if (!('node' in resolved)) return false;
  const node = resolved.node;
  if (node === false) return true;
  if (!isObject(node) || within.has(node)) return false;
  let known = nothingKnown.get(side);
  if (known === undefined) nothingKnown.set(side, (known = new WeakMap()));
  const memo = known.get(node);
  if (memo !== undefined) return memo;
  within.add(node);
  const answer = emptyNode(node, side, within);
  within.delete(node);
  known.set(node, answer);
  return answer;
}

/** {@link emptiness}'s answers, per side and node. @type {WeakMap<Side, WeakMap<object, boolean | string>>} */
const nothingKnown = new WeakMap();

/**
 * {@link emptiness} for one object schema. The node and the object
 * conjuncts of its `allOf` (read through bare `$ref` hops) each judge
 * every value the node accepts, so the keywords each reads on its own —
 * a `type`, a value set, the numeric bounds and `multipleOf`, the
 * lengths and `pattern`, the item and member counts, `required` — read
 * together, the tightest bound of each kind holding; the keywords read
 * beside their siblings (`properties` with `additionalProperties`,
 * `prefixItems` with `items`, the counts with `contains`) are read on
 * each schema object where they sit, under the draft its place reads.
 * @param {Record<string, any>} node
 * @param {Side} side
 * @param {Set<object>} within
 * @returns {boolean | string}
 */
function emptyNode(node, side, within) {
  const { proves, unsure } = partReadings();
  if (node.not !== undefined && acceptsEverything(node.not, side)) return true;
  const conjuncts = Array.isArray(node.allOf) ? node.allOf : [];
  /** @type {Record<string, any>[]} */
  const views = [node];
  for (const conjunct of conjuncts) {
    const own = resolveHops(conjunct, side);
    if ('node' in own && isObject(own.node)) views.push(own.node);
  }
  /** @type {unknown[] | null} */
  let values = null;
  /** @type {string[] | null} */
  let types = null;
  for (const view of views) {
    const set = typeSet(view.type);
    if (set !== null) types = types === null ? set : typesBoth(types, set);
    for (const own of [view.const === undefined ? null : [view.const], Array.isArray(view.enum) ? view.enum : null]) {
      if (own !== null) values = values === null ? own : values.filter((v) => own.some((/** @type {unknown} */ w) => canon(w) === canon(v)));
    }
  }
  if (values !== null && values.length === 0) return true;
  if (types !== null) {
    if (types.length === 0) return true;
    const admitted = new Set(types);
    if (values !== null && !values.some((v) => typeCovered(typeOfValue(v), admitted))) return true;
    const only = (/** @type {string[]} */ kinds) => types !== null && types.every((t) => kinds.includes(t));
    /** The tightest of a count or length bound the views spell as a number, `undefined` for none. @param {string} key @param {boolean} upper */
    const tightest = (key, upper) => {
      const spelled = views.map((view) => view[key]).filter((v) => typeof v === 'number');
      return spelled.length === 0 ? undefined : upper ? Math.min(...spelled) : Math.max(...spelled);
    };
    const outOfOrder = (/** @type {string} */ low, /** @type {string} */ high) => {
      const [x, y] = [tightest(low, false), tightest(high, true)];
      return x !== undefined && y !== undefined && x > y;
    };
    if (only([NUMBER, INTEGER]) && numbersHoldNothing(views, only([INTEGER]))) return true;
    if (only([STRING]) && outOfOrder('minLength', 'maxLength')) return true;
    if (only([STRING]) && views.some((view) => typeof view.pattern === 'string') && proves(patternsHold(views, side))) return true;
    if (only([ARRAY]) && outOfOrder('minItems', 'maxItems')) return true;
    if (only([ARRAY]) && views.some((view) => proves(itemsRefused(view, tightest('minItems', false) ?? 0, side, within)))) return true;
    const required = [...new Set(views.flatMap((view) => (Array.isArray(view.required) ? view.required : [])
      .filter((/** @type {unknown} */ m) => typeof m === 'string')))];
    const fewest = tightest('maxProperties', true);
    if (only([OBJECT]) && (outOfOrder('minProperties', 'maxProperties') || (fewest !== undefined && required.length > fewest))) return true;
    if (only([OBJECT]) && required.some((m) => views.some((view) => proves(refusesMember(view, m, side, within))))) return true;
  }
  if (conjuncts.some((conjunct) => proves(emptiness(conjunct, side, within)))) return true;
  for (const key of ['anyOf', 'oneOf']) {
    const variants = node[key];
    if (!Array.isArray(variants) || variants.length === 0) continue;
    const answers = variants.map((variant) => emptiness(variant, side, within));
    if (answers.every((answer) => answer === true)) return true;
    if (answers.every((answer) => answer !== false)) proves(/** @type {string} */ (answers.find((answer) => typeof answer === 'string')));
  }
  return unsure();
}

/**
 * The readings of a schema's parts ({@link emptiness}) one answer rests
 * on: `proves` says whether a part's reading proves the whole empty and
 * keeps the first keyword a part could not be read by; `unsure` answers
 * that keyword, or `false`.
 */
function partReadings() {
  /** @type {string | false} */
  let first = false;
  return {
    proves: (/** @type {boolean | string} */ answer) => {
      if (typeof answer === 'string' && first === false) first = answer;
      return answer === true;
    },
    unsure: () => first,
  };
}

/**
 * Whether the numeric bounds of a node and its conjuncts ({@link
 * emptyNode}'s views) hold no number — with `integers`, no integer —
 * or no value the validator takes for a multiple of one of their
 * `multipleOf` steps: each end the tightest the views spell ({@link
 * numericEnd}; an end that is no number is not read).
 * @param {Record<string, any>[]} views
 * @param {boolean} integers
 */
function numbersHoldNothing(views, integers) {
  /** @type {Record<string, number>} */
  const bounds = {};
  for (const upper of [false, true]) {
    /** @type {{ value: number, open: boolean } | null} */
    let held = null;
    for (const view of views) {
      const end = numericEnd(view, upper);
      if (end === null || end === undefined) continue;
      const tighter = held === null || (upper ? end.value < held.value : end.value > held.value) || (end.value === held.value && end.open);
      if (tighter) held = end;
    }
    if (held !== null) bounds[(held.open ? 'exclusive' : '') + (upper ? (held.open ? 'Maximum' : 'maximum') : (held.open ? 'Minimum' : 'minimum'))] = held.value;
  }
  if (rangeHoldsNothing(bounds, integers)) return true;
  return views.some((view) => view.multipleOf !== undefined && holdsNoMultiple({ ...bounds, multipleOf: view.multipleOf }, integers));
}

/**
 * Whether the items of an array schema object refuse every array of at
 * least `fewest` items, as its place reads it: an item schema that
 * accepts nothing where some item must meet it — `items` past the
 * `prefixItems` entries, a `prefixItems` entry within `fewest` — or a
 * `contains` that accepts nothing where at least one item must match it.
 * The tuple form of `items` (an array) is not read. The keyword an
 * undecided item schema rests on where the walk cannot tell.
 * @param {Record<string, any>} view
 * @param {number} fewest
 * @param {Side} side
 * @param {Set<object>} within
 * @returns {boolean | string}
 */
function itemsRefused(view, fewest, side, within) {
  const { proves, unsure } = partReadings();
  const read = placed(view, side);
  if (!('node' in read) || Array.isArray(read.node.items)) return false;
  const node = read.node;
  const tuple = Array.isArray(node.prefixItems) ? node.prefixItems : [];
  if (node.items !== undefined && fewest > tuple.length && proves(emptiness(node.items, side, within))) return true;
  if (tuple.some((/** @type {unknown} */ entry, /** @type {number} */ i) => fewest > i && proves(emptiness(entry, side, within)))) return true;
  const needed = node.minContains === undefined || (typeof node.minContains === 'number' && node.minContains >= 1);
  if (node.contains !== undefined && needed && proves(emptiness(node.contains, side, within))) return true;
  return unsure();
}

/**
 * What the `pattern`s of a string-only node and its conjuncts ({@link
 * emptyNode}'s views) hold within the length bounds they spell, as the
 * side's validator counts a length ({@link lengthUnit}; {@link
 * stringsHeld}): `true` where no string, `'pattern'` where the reading
 * cannot tell — a bound that is no length among them leaves only a
 * pattern no string matches decided — and `false` where a string passes.
 * @param {Record<string, any>[]} views
 * @param {Side} side
 * @returns {boolean | string}
 */
function patternsHold(views, side) {
  const patterns = views.map((view) => view.pattern).filter((p) => typeof p === 'string');
  const bound = (/** @type {unknown} */ value, /** @type {number} */ absent) =>
    (value === undefined ? absent : Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : null);
  const mins = views.map((view) => bound(view.minLength, 0));
  const maxes = views.map((view) => bound(view.maxLength, Infinity));
  if (mins.includes(null) || maxes.includes(null)) return patterns.some(patternMatchesNothing) ? true : 'pattern';
  const held = stringsHeld(patterns, Math.max(.../** @type {number[]} */ (mins)), Math.min(.../** @type {number[]} */ (maxes)), lengthUnit(side));
  return held === 'none' ? true : held === 'unsure' ? 'pattern' : false;
}

/** {@link lengthUnit}'s answers, by validator. @type {WeakMap<object, import('./pattern.js').LengthUnit>} */
const unitsKnown = new WeakMap();

/**
 * The unit the validator a side compiled with counts `minLength` and
 * `maxLength` in, read from what it answers — `maxLength: 1` takes
 * `'😀'` (two UTF-16 units, one code point) in code points and clusters,
 * and `'e\u0301'` (two code points, one cluster) in clusters alone — or
 * `null` where the side carries no validator (a contract another copy of
 * the package compiled) or its answers name no unit.
 * @param {Side} side
 * @returns {import('./pattern.js').LengthUnit}
 */
function lengthUnit(side) {
  const validator = side.scope?.validator;
  if (validator === undefined) return null;
  let unit = unitsKnown.get(validator);
  if (unit !== undefined) return unit;
  unit = null;
  try {
    const validate = validator.compile({ type: 'string', maxLength: 1 });
    const takes = (/** @type {string} */ s) => {
      const result = validate(s);
      return result === true || (isObject(result) && result.valid === true);
    };
    if (takes('a') && !takes('ab')) {
      const [astral, marked] = [takes('\u{1F600}'), takes('e\u0301')];
      unit = marked ? (astral ? 'grapheme' : null) : astral ? 'codepoint' : 'utf16';
    }
  }
  catch {
    // a validator that will not compile the probe names no unit
  }
  unitsKnown.set(validator, unit);
  return unit;
}

/**
 * One end of the numbers a schema admits, as the validator reads
 * `maximum` beside `exclusiveMaximum` (`upper`), or `minimum` beside
 * `exclusiveMinimum`: a numeric exclusive bound is an open end, a
 * boolean one (draft-04) makes the plain bound open (`true`) or leaves
 * it closed, and of two bounds the tighter one holds. `null` where
 * nothing bounds the end; `undefined` where a value is no number (a
 * numeric string the validator also reads) and the end is not read.
 * @param {Record<string, any>} node
 * @param {boolean} upper
 * @returns {{ value: number, open: boolean, keyword: string } | null | undefined}
 */
function numericEnd(node, upper) {
  const [plainKey, exclusiveKey] = NUMERIC_ENDS[upper ? 0 : 1];
  const plain = node[plainKey];
  const exclusive = node[exclusiveKey];
  if ((plain !== undefined && typeof plain !== 'number')
    || (exclusive !== undefined && typeof exclusive !== 'number' && typeof exclusive !== 'boolean')) return undefined;
  /** @type {{ value: number, open: boolean, keyword: string } | null} */
  let end = typeof plain === 'number' ? { value: plain, open: exclusive === true, keyword: plainKey } : null;
  if (typeof exclusive === 'number' && (end === null || (upper ? exclusive <= end.value : exclusive >= end.value))) {
    end = { value: exclusive, open: true, keyword: exclusiveKey };
  }
  return end;
}

/**
 * One end of the numbers ({@link numericEnd}) read over the integers: the
 * last integer an upper end admits, or the first a lower one does, closed.
 * @param {{ value: number, open: boolean, keyword: string }} end
 * @param {boolean} upper
 */
const integerEnd = (end, upper) => ({
  ...end,
  value: upper ? (end.open ? Math.ceil(end.value) - 1 : Math.floor(end.value)) : (end.open ? Math.floor(end.value) + 1 : Math.ceil(end.value)),
  open: false,
});

/**
 * The first and last number the numeric bounds of a schema admit, each
 * open or closed — or, with `integers`, the first and last integer, both
 * closed — or `null` where an end is unbounded or not read.
 * @param {Record<string, any>} node
 * @param {boolean} integers
 * @returns {[{ value: number, open: boolean }, { value: number, open: boolean }] | null}
 */
function numericRange(node, integers) {
  const low = numericEnd(node, false);
  const high = numericEnd(node, true);
  if (low === null || low === undefined || high === null || high === undefined) return null;
  return integers ? [integerEnd(low, false), integerEnd(high, true)] : [low, high];
}

/**
 * Whether the numeric bounds of a schema hold no number — or, with
 * `integers`, no integer: the greatest lower bound past the least upper
 * one, or equal to it while either is exclusive (`exclusiveMinimum: 3,
 * exclusiveMaximum: 3`, or `maximum: 3` beside a draft-04
 * `exclusiveMaximum: true`); for integers, each bound rounded to the
 * integer it admits first (`minimum: 1.2, maximum: 1.8` holds none). A
 * bound that is no number is not read ({@link numericEnd}), so the range
 * read is never narrower than the validator's.
 * @param {Record<string, any>} node
 * @param {boolean} integers
 */
function rangeHoldsNothing(node, integers) {
  const range = numericRange(node, integers);
  if (range === null) return false;
  const [low, high] = range;
  return low.value > high.value || (low.value === high.value && (low.open || high.open));
}

/**
 * Whether the numeric bounds of a schema hold no value the validator
 * takes for a multiple of its `multipleOf` (or, with `integers`, no
 * integer it does): no exact multiple lies within its ends, an open end
 * at a multiple excluding it — read on the decimals the document spells,
 * so `0.1` divides `0.3`, as the validator decides a multiple on the
 * decimals the value and the step spell. A value the validator takes
 * spells one of those multiples inside the bounds, so where none lies
 * there it takes nothing (`exclusiveMinimum: 0.1, exclusiveMaximum: 0.2,
 * multipleOf: 0.1` holds none).
 * @param {Record<string, any>} node
 * @param {boolean} integers
 */
function holdsNoMultiple(node, integers) {
  const step = node.multipleOf;
  if (typeof step !== 'number' || !(step > 0)) return false;
  const range = numericRange(node, integers);
  if (range === null) return false;
  const [low, high] = range;
  const [own, lo, hi] = onOneScale([step, low.value, high.value]);
  // the integers among the multiples are the multiples of the least
  // whole multiple of the step
  const m = integers ? lcm(own, onOneScale([step, low.value, high.value, 1])[3]) : own;
  const first = low.open ? floorDivide(lo, m) + 1n : ceilDivide(lo, m);
  const last = high.open ? ceilDivide(hi, m) - 1n : floorDivide(hi, m);
  return first > last;
}

/**
 * Finite numbers as integers over one power of ten — the decimals their
 * shortest spelling writes ({@link shortestDecimal}: `0.1` is `1 × 10⁻¹`,
 * not the binary fraction nearest it) — so dividing one by another leaves
 * no float remainder.
 * @param {number[]} values
 * @returns {bigint[]}
 */
function onOneScale(values) {
  const decimals = values.map(shortestDecimal);
  const scale = Math.max(...decimals.map((d) => d.scale));
  return decimals.map((d, i) => (values[i] < 0 ? -1n : 1n) * BigInt(d.digits) * 10n ** BigInt(scale - d.scale));
}

/** @param {bigint} n @param {bigint} d - positive */
const floorDivide = (n, d) => (n >= 0n ? n / d : -((-n + d - 1n) / d));
/** @param {bigint} n @param {bigint} d - positive */
const ceilDivide = (n, d) => -floorDivide(-n, d);
/** @param {bigint} x @param {bigint} y - both positive */
const gcd = (x, y) => (y === 0n ? x : gcd(y, x % y));
/** @param {bigint} x @param {bigint} y - both positive */
const lcm = (x, y) => (x / gcd(x, y)) * y;

/**
 * Whether every multiple of `to` is one of `from` — `to` is `from` times
 * a whole number — on the decimals both spell ({@link onOneScale}).
 * @param {number} from @param {number} to
 */
function multipleOfEach(from, to) {
  const [x, y] = onOneScale([from, to]);
  return y % x === 0n;
}

/**
 * Whether an object schema refuses every value of the member `m`: its
 * `propertyNames` refuses the name ({@link namesRefuse}); its
 * `properties` entry, or a `patternProperties` entry whose pattern
 * matches the name, accepts nothing; or, where neither names it, the
 * `additionalProperties` that judges it does (`false` among them) — or,
 * without one, an `unevaluatedProperties` that does, where no
 * applicator or dynamic reference beside it may evaluate the member
 * instead. A pattern that does not compile answers no. Read as
 * {@link emptiness} reads a schema: the keyword the answer rests on
 * where the walk cannot tell.
 * @param {Record<string, any>} node
 * @param {string} m
 * @param {Side} side
 * @param {Set<object>} within
 * @returns {boolean | string}
 */
function refusesMember(node, m, side, within) {
  const { proves, unsure } = partReadings();
  if (node.propertyNames !== undefined && proves(namesRefuse(node.propertyNames, m, side, within))) return true;
  const named = isObject(node.properties) && Object.hasOwn(node.properties, m);
  if (named && proves(emptiness(node.properties[m], side, within))) return true;
  const patterns = matchingPatterns(node, m);
  if (patterns === null) return unsure();
  if (patterns.some(([, schema]) => proves(emptiness(schema, side, within)))) return true;
  if (named || patterns.length > 0) return unsure();
  if (node.additionalProperties !== undefined) return proves(emptiness(node.additionalProperties, side, within)) || unsure();
  if (node.unevaluatedProperties !== undefined && !carriesApplicator(node)
    && node.$dynamicRef === undefined && node.$recursiveRef === undefined
    && proves(emptiness(node.unevaluatedProperties, side, within))) return true;
  return unsure();
}

/** The keywords a `propertyNames` schema is read by on a literal name: none needs the document, a draft or a validator option. */
const NAME_KEYWORDS = new Set(['type', 'const', 'enum', 'minLength', 'maxLength', 'pattern', 'not', 'allOf', 'anyOf', 'oneOf', ...ANNOTATIONS]);

/**
 * Whether a `propertyNames` schema refuses the name `name`: it accepts
 * nothing, or the validator refuses the name — spelled with {@link
 * NAME_KEYWORDS} alone, a schema that reads the same wherever it sits;
 * spelled with any other keyword (a `$ref`, a `format`, an `if`), the
 * schema at its place in its document, compiled by the validator the
 * contract compiled with ({@link nameReadAtPlace}). `'propertyNames'`
 * where neither reading is possible, as {@link emptiness} reads it.
 * @param {unknown} schema
 * @param {string} name
 * @param {Side} side
 * @param {Set<object>} within
 * @returns {boolean | string}
 */
function namesRefuse(schema, name, side, within) {
  const empty = emptiness(schema, side, within);
  if (empty === true) return true;
  if (!isObject(schema)) return empty;
  let readings = nameTesters.get(side);
  if (readings === undefined) nameTesters.set(side, (readings = new WeakMap()));
  let takes = readings.get(schema);
  if (takes === undefined) {
    const spelledAlone = (/** @type {unknown} */ value) => typeof value === 'boolean' || (isObject(value)
      && Object.entries(value).every(([key, inner]) => NAME_KEYWORDS.has(key) && (key === 'not' ? spelledAlone(inner)
        : key === 'allOf' || key === 'anyOf' || key === 'oneOf' ? Array.isArray(inner) && inner.every(spelledAlone) : true)));
    takes = null;
    if (spelledAlone(schema)) {
      // a length counts in the unit the side's validator counts it in;
      // where that is not known, only a name every unit counts alike is read
      const unit = lengthUnit(side);
      const counts = /"m(?:ax|in)Length"/.test(canon(schema));
      try {
        const validate = new JarenValidator(unit === null ? {} : { lengthUnit: unit }).compile(schema);
        takes = (/** @type {string} */ m) => (unit !== null || !counts || countedAlike(m) ? validate(m) === true : null);
      }
      catch {
        // a value this validator will not compile is read by the one the contract compiled with
      }
    }
    takes ??= nameReadAtPlace(schema, side);
    readings.set(schema, takes);
  }
  const answer = takes === null ? null : takes(name);
  return answer === null ? empty || 'propertyNames' : !answer;
}

/**
 * Whether a string's length is the same in UTF-16 units, code points and
 * grapheme clusters.
 * @param {string} s
 */
function countedAlike(s) {
  const points = [...s].length;
  let clusters = 0;
  for (const _ of CLUSTERS.segment(s)) clusters++;
  return s.length === points && points === clusters;
}

const CLUSTERS = new Intl.Segmenter();

/**
 * {@link namesRefuse}'s readings of a `propertyNames` schema on a literal
 * name, per side (a schema another document holds may be read under two
 * contracts), `null` where it is not read.
 * @type {WeakMap<Side, WeakMap<object, ((name: string) => boolean | null) | null>>}
 */
const nameTesters = new WeakMap();

/**
 * Whether the validator the contract compiled with takes a name for the
 * `propertyNames` schema `schema`, compiled at its place in its document
 * — under the draft the place reads, its references resolved there —
 * or `null` where it cannot say: the schema reaches a dynamic reference
 * (through itself or a `$ref` target, which may resolve apart from the
 * place: {@link staticClosure}) or a `$ref` the side cannot follow, sits
 * where no pointer reaches, or the compile or the validation throws. A
 * contract another copy of the package compiled carries no validator: its
 * document is read by this package's own, where every keyword the schema
 * reaches reads alike under any validator option ({@link OPTION_FREE})
 * and a name counted by a length is as long in every unit.
 * @param {Record<string, any>} schema
 * @param {Side} side
 * @returns {((name: string) => boolean | null) | null}
 */
function nameReadAtPlace(schema, side) {
  const scope = side.scope;
  const place = documentIndex(side.doc).places.get(schema);
  // a dynamic reference the schema may reach could resolve apart from the place
  const closure = staticClosure(schema, side);
  if (closure === null) return null;
  /** @type {(value: unknown) => unknown} */
  let validate;
  try {
    if (scope !== undefined && scope.uri !== '') {
      const uri = place === undefined ? heldUri(schema, scope) : scope.uri + fragment(place.tokens);
      if (uri === undefined) return null;
      validate = scope.validator.compile({ $ref: uri });
    }
    else {
      // a contract another copy of the package compiled: its document read
      // by this one's validator, where every keyword the schema reaches
      // reads alike under any validator's options
      if (scope !== undefined || place === undefined || !closure.every((node) => Object.keys(node).every((key) => OPTION_FREE.has(key)))) return null;
      const reader = new JarenValidator();
      const id = `urn:jaren-diff:${++foreignReads}`;
      reader.addSchema({ ...side.doc, $id: id });
      const counts = closure.some((node) => node.minLength !== undefined || node.maxLength !== undefined);
      const read = reader.compile({ $ref: id + fragment(place.tokens) });
      validate = (value) => (!counts || countedAlike(/** @type {string} */ (value)) ? read(value) : null);
    }
  }
  catch {
    return null;
  }
  return (name) => {
    try {
      const result = validate(name);
      if (result === null) return null;
      return result === true || (isObject(result) && result.valid === true);
    }
    catch {
      return null;
    }
  };
}

/** Synthetic ids for the documents of contracts another copy of the package compiled. */
let foreignReads = 0;

/**
 * The keywords a schema reads alike under every validator option — no
 * `format`, no `content*`, no normalizer, no keyword a validator may add
 * — so a document another copy of the package compiled is read there as
 * its own validator read it (a length aside: {@link countedAlike}).
 */
const OPTION_FREE = new Set(['$ref', '$defs', 'definitions', '$anchor', '$comment', 'type', 'enum', 'const', 'minLength', 'maxLength', 'pattern',
  'not', 'allOf', 'anyOf', 'oneOf', 'if', 'then', 'else', ...ANNOTATIONS]);

/**
 * The schema objects a schema reaches — its own and every same-document
 * or held `$ref` target, transitively — or `null` where one carries a
 * dynamic reference (it may resolve apart from the place) or a `$ref`
 * the side cannot follow.
 * @param {unknown} schema
 * @param {Side} side
 * @returns {Record<string, any>[] | null}
 */
function staticClosure(schema, side) {
  /** @type {Set<Record<string, any>>} */
  const seen = new Set();
  const stack = [schema];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      stack.push(...value);
      continue;
    }
    if (!isObject(value) || seen.has(value)) continue;
    seen.add(value);
    if (value.$dynamicRef !== undefined || value.$recursiveRef !== undefined) return null;
    if (typeof value.$ref === 'string') {
      const target = refTarget(value, side);
      if (target === undefined) return null;
      stack.push(target);
    }
    // definitions are reached through the `$ref`s that name them; values and annotations hold no schema
    for (const [key, inner] of Object.entries(value)) if (key !== 'enum' && key !== 'const' && !INERT.has(key)) stack.push(inner);
  }
  return [...seen];
}

/**
 * The value set (canonical texts, sorted) a union branch admits for the
 * member `name`, when the branch is an object schema that requires the
 * member and holds it to a `const` or an `enum`; `null` otherwise.
 * @param {unknown} branch
 * @param {string} name
 * @param {Side} side
 * @returns {string[] | null}
 */
function discriminatorValues(branch, name, side) {
  const resolved = resolveHops(branch, side);
  if (!('node' in resolved) || !isObject(resolved.node)) return null;
  const node = resolved.node;
  const typed = node.type === 'object' || (Array.isArray(node.type) && node.type.length === 1 && node.type[0] === 'object');
  if (!typed || !Array.isArray(node.required) || !node.required.includes(name)) return null;
  if (!isObject(node.properties) || !Object.hasOwn(node.properties, name)) return null;
  const member = resolveHops(node.properties[name], side);
  if (!('node' in member) || !isObject(member.node)) return null;
  const values = member.node.const !== undefined ? [member.node.const] : Array.isArray(member.node.enum) ? member.node.enum : null;
  return values === null ? null : [...new Set(values.map(canon))].sort();
}

/**
 * How the variants of two unions pair, or `null` when they are not
 * provably disjoint: one key per variant — the JSON types it may accept
 * ({@link acceptedTypes}), or, failing that, the value set of a member
 * every variant requires of an object ({@link discriminatorValues}) —
 * no two keys on one side sharing a value, and every key either equal to
 * one on the other side (the two variants pair) or sharing a value with
 * none there (the variant was added or removed). Every instance then
 * meets at most the one variant its key names, on each side, so the
 * union accepts exactly what that variant does — `oneOf` and `anyOf`
 * alike — a change inside a paired variant moves the union exactly as
 * it moves the variant, an added one only widens it and a removed one
 * only narrows it. Pairs are `[index in a, index in b]`.
 * @param {unknown[]} xs
 * @param {unknown[]} ys
 * @param {Side} a
 * @param {Side} b
 * @returns {{ pairs: [number, number][], removed: number[], added: number[] } | null}
 */
function pairVariants(xs, ys, a, b) {
  if (xs.length === 0 || ys.length === 0) return null;
  const byType = keyedPairs(xs.map((x) => acceptedTypes(x, a)), ys.map((y) => acceptedTypes(y, b)), typesMeet);
  if (byType !== null) return byType;
  const first = resolveHops(xs[0], a);
  if ('node' in first && isObject(first.node) && Array.isArray(first.node.required)) {
    for (const name of first.node.required) {
      const byValue = keyedPairs(xs.map((x) => discriminatorValues(x, name, a)), ys.map((y) => discriminatorValues(y, name, b)), valuesMeet);
      if (byValue !== null) return byValue;
    }
  }
  // object variants a discriminator tells apart beside variants a type
  // tells apart: the key of an object variant is its discriminator value
  // set, of any other the types it accepts, none of them `object`
  const discriminated = xs.map((x) => resolveHops(x, a)).find((r) => 'node' in r && isObject(r.node) && Array.isArray(r.node.required));
  if (discriminated === undefined || !('node' in discriminated)) return null;
  for (const name of discriminated.node.required) {
    const keyOf = (/** @type {Side} */ side) => (/** @type {unknown} */ variant) => {
      const values = discriminatorValues(variant, name, side);
      if (values !== null) return values.length === 0 ? null : values.map((v) => 'v' + v);
      const types = acceptedTypes(variant, side);
      return types === null || types.includes(OBJECT) ? null : types.map((t) => 't' + t);
    };
    const mixed = keyedPairs(xs.map(keyOf(a)), ys.map(keyOf(b)), mixedMeet);
    if (mixed !== null) return mixed;
  }
  return null;
}

/**
 * Whether two mixed variant keys ({@link pairVariants}) share a value:
 * two discriminator value sets by value, two type sets by type, and a
 * value set (an object variant's) never a type set without `object`.
 * @param {string[]} x @param {string[]} y
 */
function mixedMeet(x, y) {
  const values = (/** @type {string[]} */ k) => k.filter((s) => s[0] === 'v').map((s) => s.slice(1));
  const types = (/** @type {string[]} */ k) => k.filter((s) => s[0] === 't').map((s) => s.slice(1));
  const vx = values(x);
  const vy = values(y);
  if (vx.length > 0 || vy.length > 0) return vx.length > 0 && vy.length > 0 && valuesMeet(vx, vy);
  return typesMeet(types(x), types(y));
}

/**
 * Pair two lists of variant keys (sorted canonical texts) by equality,
 * as {@link pairVariants} says, or `null`.
 * @param {(string[] | null)[]} xk
 * @param {(string[] | null)[]} yk
 * @param {(x: string[], y: string[]) => boolean} meet - whether two keys share a value
 * @returns {{ pairs: [number, number][], removed: number[], added: number[] } | null}
 */
function keyedPairs(xk, yk, meet) {
  // an empty key (an `enum: []`, a `type: []`, an empty union inside)
  // names no instance a pair could share
  if ([...xk, ...yk].some((k) => k === null || k.length === 0)) return null;
  const xs = /** @type {string[][]} */ (xk);
  const ys = /** @type {string[][]} */ (yk);
  const apart = (/** @type {string[][]} */ keys) => keys.every((k, i) => keys.every((l, j) => j <= i || !meet(k, l)));
  if (!apart(xs) || !apart(ys)) return null;
  /** @type {[number, number][]} */
  const pairs = [];
  const added = [];
  for (let j = 0; j < ys.length; j++) {
    const i = xs.findIndex((k) => canon(k) === canon(ys[j]));
    if (i >= 0) pairs.push(/** @type {[number, number]} */ ([i, j]));
    else added.push(j);
  }
  const removed = [];
  for (let i = 0; i < xs.length; i++) {
    if (pairs.some(([p]) => p === i)) continue;
    // a key of `a` left unpaired must share no value with a key of `b`;
    // this also sees an unpaired key of `b` sharing one with a key of `a`,
    // since that key cannot be paired: its equal on `b` would share the
    // value too, and the keys on `b` are apart
    if (ys.some((l) => meet(xs[i], l))) return null;
    removed.push(i);
  }
  return { pairs, removed, added };
}

/**
 * The applicator keywords of a schema pair whose branches the walk reads
 * by direction, branch against branch — positions where a branch that
 * narrows (or widens) narrows (or widens) what the node accepts, and
 * nothing else changed that could have moved into or out of them:
 * `allOf` of the same length with at most one conjunct respelled; `anyOf`/`oneOf` whose variants are provably disjoint ({@link pairVariants}),
 * or whose one change sits in a variant apart from the rest ({@link variantApart});
 * a `not` on both sides (read anti-monotone: {@link flippedSink}); a
 * `contains` on both sides, without a tuple form beside it, under the
 * same counts — read by {@link containsReading}, anti-monotone under
 * `maxContains` with `minContains: 0`; a `not` or a `contains` on one
 * side only (a constraint added or dropped), where no branch of the other
 * side's applicators may hold it; the conditional keywords
 * {@link conditionalPositions} names; `dependentSchemas`
 * over the same keys; `prefixItems` of the same length. None where the
 * node reads its branches' annotations (`unevaluated*`) or a constraint,
 * member or requirement sits on one side only. Every other applicator
 * change stays R15, and so does a branch change at a location the node
 * may constrain beside the branch ({@link besideSink}).
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {Side} a
 * @param {Side} b
 * @returns {Set<string>}
 */
function decidedApplicators(A, B, a, b) {
  /** @type {Set<string>} */
  const decided = new Set();
  const lists = (/** @type {string} */ key) => Array.isArray(A[key]) && Array.isArray(B[key]) && A[key].length === B[key].length;
  const candidates = ['allOf', 'anyOf', 'oneOf', 'not', 'contains', 'if', 'then', 'else', 'dependentSchemas', 'prefixItems'];
  if (!candidates.some((key) => A[key] !== undefined || B[key] !== undefined)) return decided;
  if (readsAnnotations(A) || readsAnnotations(B) || oneSided(A, B)) return decided;
  if (lists('allOf')) {
    // conjuncts pair by position only where that cannot pair two that
    // traded places: one respelled conjunct at most (a conjunct spelled
    // alike whose `$ref` resolves apart stays where it is)
    const xs = A.allOf.map(canon);
    if (B.allOf.filter((/** @type {unknown} */ y, /** @type {number} */ i) => canon(y) !== xs[i]).length <= 1) decided.add('allOf');
  }
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(A[key]) && Array.isArray(B[key]) && (pairVariants(A[key], B[key], a, b) !== null
      || variantApart(A[key], B[key], a, b) !== null || variantCovered(A[key], B[key], a, b, key) !== null)) decided.add(key);
  }
  if (A.not !== undefined && B.not !== undefined) decided.add('not');
  // a tuple form (it judges the items `contains` reads) keeps a changed
  // `contains` R15, and so do counts that changed or that bound it on both
  // sides (`containsReading`)
  const tuple = (/** @type {Record<string, any>} */ node) => node.prefixItems !== undefined || Array.isArray(node.items);
  if (A.contains !== undefined && B.contains !== undefined && !tuple(A) && !tuple(B)
    && canon(A.minContains) === canon(B.minContains) && canon(A.maxContains) === canon(B.maxContains)
    && (containsReading(A) !== null || countedBothEnds(A, B, a, b))) decided.add('contains');
  // on one side only, either is a constraint added or dropped — unless it
  // may have moved there from a branch of the other side's applicators
  for (const key of ['not', 'contains']) {
    if ((A[key] === undefined) === (B[key] === undefined)) continue;
    const [without, side] = A[key] === undefined ? [A, a] : [B, b];
    if (!applicatorMayHold(without, side, { keyword: key })) decided.add(key);
  }
  for (const key of conditionalPositions(A, B, a, b)) decided.add(key);
  if (isObject(A.dependentSchemas) && isObject(B.dependentSchemas)
    && canon(Object.keys(A.dependentSchemas).sort()) === canon(Object.keys(B.dependentSchemas).sort())) decided.add('dependentSchemas');
  if (lists('prefixItems')) decided.add('prefixItems');
  return decided;
}

/**
 * The conditional keywords of a schema pair the walk reads by direction:
 * - an `if` alike on both sides: a `then` or an `else` on either side,
 *   read against `true` where the other side has none;
 * - no `if` on either side: a `then` or an `else`, which then applies to
 *   nothing (no change);
 * - an `if` beside no `then` and no `else` on either side, whether it
 *   changed or sits on one side only: it judges nothing (no change);
 * - an `if` that changed beside only a `then`, alike on both sides — the
 *   node accepts what fails the `if` or passes the `then`, so it is
 *   anti-monotone in the `if` — or only an `else`, alike on both sides
 *   (what passes the `if` or the `else`: monotone).
 * - an `if` on either side whose `then` and `else` are alike on each
 *   side (an absent one accepting everything), and that the reading
 *   above leaves undecided: the conditional applies its branch to every
 *   value there, and none without an `if`, so the walk compares what
 *   each side applies ({@link collapsedConditionals}), whatever the `if`.
 * None for any other pair: an `if` beside a `then` and an `else` unlike
 * each other (moving an instance between them would need the two
 * compared value by value), an `if` added or dropped beside a branch,
 * and an `if` that changed while its branch changed or appeared beside it.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {Side} a
 * @param {Side} b
 * @returns {string[]}
 */
function conditionalPositions(A, B, a, b) {
  const positions = conditionalReading(A, B, a, b);
  if (positions.length > 0 || collapsedConditionals(A, B, a, b) === null) return positions;
  return ['if', 'then', 'else'].filter((key) => A[key] !== undefined || B[key] !== undefined);
}

/**
 * {@link conditionalPositions} without the collapsed conditionals.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {Side} a
 * @param {Side} b
 * @returns {string[]}
 */
function conditionalReading(A, B, a, b) {
  const branches = ['then', 'else'].filter((key) => A[key] !== undefined || B[key] !== undefined);
  if (A.if === undefined && B.if === undefined) return branches;
  if (A.if === undefined || B.if === undefined) return branches.length === 0 ? ['if'] : [];
  if (!schemasDiffer(A.if, B.if, a, b)) return branches;
  if (branches.length === 0) return ['if'];
  // beside a `then` and an `else` unlike each other, each alike on both sides ({@link crossing})
  if (branches.length === 2 && branches.every((k) => A[k] !== undefined && B[k] !== undefined && !schemasDiffer(A[k], B[k], a, b))
    && schemasDiffer(A.then, A.else, a, a) && crossing(A, B, a, b) !== undefined) return ['if'];
  const [key] = branches;
  return branches.length === 1 && A[key] !== undefined && B[key] !== undefined && !schemasDiffer(A[key], B[key], a, b) ? ['if'] : [];
}

/**
 * What the conditionals of a schema pair apply to every value, where
 * each side's says so whatever its `if`: nothing (`true`) without an
 * `if`, and with one, its `then`, alike (by what it resolves to) with its
 * `else` — a branch absent read as `true`. `null` where a side's `if`
 * stands beside two branches unlike each other, or where neither side
 * has an `if`.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {Side} a
 * @param {Side} b
 * @returns {[unknown, unknown] | null}
 */
function collapsedConditionals(A, B, a, b) {
  if (A.if === undefined && B.if === undefined) return null;
  /** @param {Record<string, any>} node @param {Side} side */
  const applied = (node, side) => {
    if (node.if === undefined) return { schema: true };
    const then = node.then ?? true;
    return schemasDiffer(then, node.else ?? true, side, side) ? null : { schema: then };
  };
  const x = applied(A, a);
  const y = applied(B, b);
  return x === null || y === null ? null : [x.schema, y.schema];
}

/**
 * The one change between two unions whose variants overlap, where it
 * moves exactly the values of the variant it touches: every other variant
 * alike on both sides, in order, and the changed variant — on each side
 * it sits on — apart from every other variant there by the JSON types it
 * accepts ({@link acceptedTypes}) or a discriminator both require
 * ({@link discriminatorValues}). No value of a changed variant then meets
 * another variant, so the union accepts exactly what the variant does
 * among them, `oneOf` and `anyOf` alike. `changed` pairs a variant
 * changed in place, `added` names a variant of `b` and `removed` one of
 * `a` that the other side lacks; `null` for any other pair.
 * @param {unknown[]} xs
 * @param {unknown[]} ys
 * @param {Side} a
 * @param {Side} b
 * @returns {{ changed: [number, number] } | { added: number } | { removed: number } | null}
 */
function variantApart(xs, ys, a, b) {
  /** Whether the variant at `k` is apart from every other one of `list`. @param {unknown[]} list @param {number} k @param {Side} side */
  const alone = (list, k, side) => list.every((other, j) => j === k || variantsApart(list[k], other, side));
  /** The positions of `longer` past which `shorter` lines up alike, skipping `k`. @param {unknown[]} shorter @param {unknown[]} longer @param {number} k @param {Side} sx @param {Side} sy */
  const alikeBut = (shorter, longer, k, sx, sy) => shorter.every((v, j) => !schemasDiffer(v, longer[j < k ? j : j + 1], sx, sy));
  // an empty union is no schema the validator compiles
  if (xs.length === 0 || ys.length === 0) return null;
  if (xs.length === ys.length) {
    const differing = xs.map((_, k) => k).filter((k) => schemasDiffer(xs[k], ys[k], a, b));
    if (differing.length !== 1) return null;
    const [k] = differing;
    return alone(xs, k, a) && alone(ys, k, b) ? { changed: [k, k] } : null;
  }
  if (ys.length === xs.length + 1) {
    const k = ys.findIndex((_, j) => alikeBut(xs, ys, j, a, b));
    return k >= 0 && alone(ys, k, b) ? { added: k } : null;
  }
  if (xs.length === ys.length + 1) {
    const k = xs.findIndex((_, j) => alikeBut(ys, xs, j, b, a));
    return k >= 0 && alone(xs, k, a) ? { removed: k } : null;
  }
  return null;
}

/**
 * Whether two variants of one union share no value: the JSON types they
 * accept do not meet, or a member both require of an object is held to
 * value sets that do not meet.
 * @param {unknown} x
 * @param {unknown} y
 * @param {Side} side
 */
function variantsApart(x, y, side) {
  const tx = acceptedTypes(x, side);
  const ty = acceptedTypes(y, side);
  if (tx !== null && ty !== null && !typesMeet(tx, ty)) return true;
  const rx = resolveHops(x, side);
  if (!('node' in rx) || !isObject(rx.node) || !Array.isArray(rx.node.required)) return false;
  return rx.node.required.some((/** @type {unknown} */ name) => {
    if (typeof name !== 'string') return false;
    const vx = discriminatorValues(x, name, side);
    const vy = discriminatorValues(y, name, side);
    return vx !== null && vy !== null && !valuesMeet(vx, vy);
  });
}

/**
 * The one variant of two unions of the same length that changed, the
 * rest alike in order — whether or not it overlaps them ({@link
 * coveredSink}) — or `null`.
 * @param {unknown[]} xs
 * @param {unknown[]} ys
 * @param {Side} a
 * @param {Side} b
 * @returns {number | null}
 */
function variantInPlace(xs, ys, a, b) {
  if (xs.length === 0 || xs.length !== ys.length) return null;
  const differing = xs.map((_, k) => k).filter((k) => schemasDiffer(xs[k], ys[k], a, b));
  return differing.length === 1 ? differing[0] : null;
}

/**
 * The one variant of two unions changed in place ({@link variantInPlace})
 * where the other variants decide every change inside it ({@link
 * coveredSink}: each moves the union as the variant moves, not at all, or
 * the other way), or `null`.
 * @param {unknown[]} xs
 * @param {unknown[]} ys
 * @param {Side} a
 * @param {Side} b
 * @param {string} key - `anyOf` or `oneOf`
 * @returns {number | null}
 */
function variantCovered(xs, ys, a, b, key) {
  const k = variantInPlace(xs, ys, a, b);
  if (k === null) return null;
  let undecided = false;
  /** @type {Sink} */
  const seen = {
    constraint: () => {},
    member: () => {},
    unknown: () => { undecided = true; },
    respelled: () => {},
  };
  const others = (/** @type {unknown[]} */ list, /** @type {Side} */ side) => list.filter((_, j) => j !== k).map((schema) => ({ schema, side }));
  compareSchema(xs[k], ys[k], '', a, b, coveredSink(seen, '', [others(xs, a), others(ys, b)], key, '', xs, ys), new Map());
  return undecided ? null : k;
}

/**
 * How the other variants of a union judge the values of one JSON type
 * (a canonical text) a change inside a variant moves: `'pass'` where
 * none may accept one (the union accepts what the variant does), `'drop'`
 * where another accepts every one — or, under a `oneOf`, two others do
 * (the union then accepts, or refuses, each whatever the variant says) —,
 * `'flip'` under a `oneOf` where exactly one other may accept one and it
 * accepts every one (the union accepts what the variant refuses), and
 * `'unknown'` otherwise (another variant judges some of them only).
 * @param {string} type
 * @param {{ schema: unknown, side: Side }[]} others
 * @param {boolean} exclusive - a `oneOf`
 * @returns {'pass' | 'drop' | 'flip' | 'unknown'}
 */
function coverage(type, others, exclusive) {
  let every = 0;
  let some = 0;
  for (const { schema, side } of others) {
    const accepted = acceptedTypes(schema, side);
    if (acceptsNothing(schema, side) || (accepted !== null && !typesMeet(accepted, [type]))) continue;
    some++;
    const refusable = refusableTypes(schema, side);
    if (refusable !== null && !typesMeet(refusable, [type])) every++;
  }
  if (some === 0) return 'pass';
  if (!exclusive) return every > 0 ? 'drop' : 'unknown';
  return every >= 2 ? 'drop' : every === 1 && some === 1 ? 'flip' : 'unknown';
}

/**
 * The sink of a union variant changed in place beside variants that may
 * overlap it ({@link variantInPlace}): each change moves the values of
 * the types it touches ({@link movedTypes}), and the other variants —
 * alike on both sides, read on each — decide what the union does with
 * them ({@link coverage}): it moves as the variant does, not at all, or
 * the other way; any other change is the union's R15, reported once.
 * @param {Sink} sink
 * @param {string} branchPath - pointer to the variant
 * @param {[{ schema: unknown, side: Side }[], { schema: unknown, side: Side }[]]} others - the other variants of `a`, then of `b`
 * @param {string} key - `anyOf` or `oneOf`
 * @param {string} unionPath
 * @param {unknown} from @param {unknown} to - the two unions
 * @returns {Sink}
 */
function coveredSink(sink, branchPath, others, key, unionPath, from, to) {
  let reported = false;
  const undecided = () => {
    if (!reported) sink.unknown(key, unionPath, from, to);
    reported = true;
  };
  /** @param {string} location @param {'narrowed' | 'widened' | null} direction @param {string} keyword @param {unknown} x @param {unknown} y */
  const reading = (location, direction, keyword, x, y) => {
    const moved = movedTypes(tokensBelow(location, branchPath), direction, keyword, x, y);
    if (moved === null) return 'unknown';
    const kinds = new Set(moved.flatMap((type) => others.map((list) => coverage(type, list, key === 'oneOf'))));
    return kinds.size === 1 ? [...kinds][0] : 'unknown';
  };
  const flipped = flippedSink(sink);
  return {
    constraint(direction, keyword, path, x, y) {
      const kind = reading(keyword === 'schema' ? path : path.slice(0, path.lastIndexOf('/')), direction, keyword, x, y);
      if (kind === 'pass') sink.constraint(direction, keyword, path, x, y);
      else if (kind === 'flip') flipped.constraint(direction, keyword, path, x, y);
      else if (kind === 'unknown') undecided();
    },
    member(event, direction, path, member, closedBefore, catchAll) {
      const container = path.slice(0, path.lastIndexOf(path.endsWith('/required') ? '/required' : '/properties/'));
      const kind = reading(container, null, 'required', member, member);
      if (kind === 'pass') sink.member(event, direction, path, member, closedBefore, catchAll);
      else if (kind === 'flip') flipped.member(event, direction, path, member, closedBefore, catchAll);
      else if (kind === 'unknown' && direction !== null) undecided();
    },
    unknown: sink.unknown,
    respelled: sink.respelled,
  };
}

/**
 * Whether a `contains` sits between two counts on both sides alike — a
 * `minContains` of at least 1 and a `maxContains` no lower — on a node
 * that bounds its arrays no other way (no other keyword but `type`) and
 * beside schemas not read as accepting nothing: a change to what matches
 * then moves arrays both ways ({@link bothWaysSink}). Matching more, an
 * array of `maxContains` matches and one newly matching item is refused,
 * one of `minContains - 1` and that item newly accepted; matching less,
 * the reverse.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {Side} a
 * @param {Side} b
 */
function countedBothEnds(A, B, a, b) {
  const counted = (/** @type {Record<string, any>} */ node) => Number.isSafeInteger(node.minContains) && node.minContains >= 1
    && Number.isSafeInteger(node.maxContains) && node.maxContains >= node.minContains
    && Object.keys(node).every((key) => key === 'type' || key === 'contains' || key === 'minContains' || key === 'maxContains' || INERT.has(key));
  return counted(A) && counted(B) && emptiness(A.contains, a, new Set()) === false && emptiness(B.contains, b, new Set()) === false;
}

/**
 * The sink of a change that moves values both ways ({@link
 * countedBothEnds}): each change reported as a narrowing and a widening.
 * @param {Sink} sink
 * @returns {Sink}
 */
function bothWaysSink(sink) {
  const flipped = flippedSink(sink);
  return {
    constraint(direction, keyword, path, from, to) {
      sink.constraint(direction, keyword, path, from, to);
      flipped.constraint(direction, keyword, path, from, to);
    },
    member(event, direction, path, member, closedBefore, catchAll) {
      if (direction === 'unknown') sink.unknown(catchAll ?? 'additionalProperties', path, member, member);
      else if (direction !== null) {
        sink.constraint(direction, event, path, member, member);
        flipped.constraint(direction, event, path, member, member);
      }
    },
    unknown: sink.unknown,
    respelled: sink.respelled,
  };
}

/**
 * Whether a schema provably accepts no value another does not: the other
 * accepts everything, the schema nothing, or, read through bare `$ref`
 * hops, the schema spells every keyword of the other alike (a `type` set
 * within the other's), and beside them only keywords that each judge a
 * value alone ({@link CONSTRAINTS} but the `contains` counts, and
 * `required`) — conjuncts the other lacks.
 * @param {unknown} x
 * @param {unknown} y
 * @param {Side} side
 */
function provablyWithin(x, y, side) {
  if (acceptsEverything(y, side) || acceptsNothing(x, side)) return true;
  const rx = resolveHops(x, side);
  const ry = resolveHops(y, side);
  if (!('node' in rx) || !('node' in ry) || !isObject(rx.node) || !isObject(ry.node)) return false;
  const [X, Y] = [rx.node, ry.node];
  const tx = typeSet(X.type);
  const ty = typeSet(Y.type);
  const typed = ty === null || (tx !== null && tx.every((t) => typeCovered(t, new Set(ty))));
  return typed && Object.keys(Y).every((key) => key === 'type' || INERT.has(key) || (X[key] !== undefined && canon(X[key]) === canon(Y[key])))
    && Object.keys(X).every((key) => Y[key] !== undefined || INERT.has(key) || key === 'required'
      || (CONSTRAINT_SET.has(key) && key !== 'minContains' && key !== 'maxContains'));
}

/**
 * How a changed `if` beside a `then` and an `else` unlike each other —
 * each alike on both sides — moves what its node accepts: a value that
 * crosses it leaves one branch for the other, which matters only where
 * the two judge it apart.
 * - Where the `then` provably accepts nothing the `else` does not
 *   ({@link provablyWithin}), the node accepts what the `else` accepts
 *   and, passing the `if`, the `then` too: an `if` that widens narrows
 *   it, read with its direction flipped (`flipped`), for the values the
 *   `then` may refuse (`types`).
 * - Where the `else` lies within the `then`, the node accepts what the
 *   `then` accepts and, failing the `if`, the `else` too: read as it is,
 *   for the values the `else` may refuse.
 * - Otherwise, where every change of the `if` moves only values of types
 *   both branches accept every value of, it moves nothing: `null`.
 * `undefined` for any other pair (R15).
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {Side} a
 * @param {Side} b
 * @returns {{ flipped: boolean, types: string[] | null } | null | undefined}
 */
function crossing(A, B, a, b) {
  /** The union of two type sets, `null` (every type) where either is. @param {(string[] | null)[]} sets */
  const union = (sets) => (sets.includes(null) ? null : /** @type {string[][]} */ (sets).flat());
  const refusable = (/** @type {string} */ key) => union([refusableTypes(A[key], a), refusableTypes(B[key], b)]);
  const within = (/** @type {string} */ x, /** @type {string} */ y) => provablyWithin(A[x], A[y], a) && provablyWithin(B[x], B[y], b);
  if (within('then', 'else')) return { flipped: true, types: refusable('then') };
  if (within('else', 'then')) return { flipped: false, types: refusable('else') };
  const apart = union([refusable('then'), refusable('else')]);
  if (apart === null) return undefined;
  let moved = false;
  /** @type {Sink} */
  const seen = {
    constraint: () => { moved = true; },
    member: (_event, direction) => { moved ||= direction !== null; },
    unknown: () => { moved = true; },
    respelled: () => {},
  };
  compareSchema(A.if, B.if, '', a, b, typedSink(seen, '', apart), new Map());
  return moved ? undefined : null;
}

/**
 * How the items a `contains` matches decide what its node accepts, read
 * from the counts beside it: `'monotone'` without a `maxContains` (at
 * least `minContains` items — one by default — must match, so a branch
 * that widens widens the node), `'flipped'` under a `maxContains` with
 * `minContains: 0` (at most that many may match, so a branch that widens
 * narrows the node), `'vacuous'` under `minContains: 0` alone (no count
 * to meet: the node accepts what it would without the `contains`), and
 * `null` where a count bounds both ends (not monotone in what matches)
 * or is not a number. A count the place's draft does not know yet is no
 * keyword in the node read there ({@link placed}).
 * @param {Record<string, any>} node
 * @returns {'monotone' | 'flipped' | 'vacuous' | null}
 */
function containsReading(node) {
  const { minContains: min, maxContains: max } = node;
  if (min === undefined && max === undefined) return 'monotone';
  if ((min !== undefined && typeof min !== 'number') || (max !== undefined && typeof max !== 'number')) return null;
  if (max === undefined) return min === 0 ? 'vacuous' : 'monotone';
  return min === 0 ? 'flipped' : null;
}

/** The JSON types (canonical texts). */
const JSON_TYPES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'].map(canon);

/** Each keyword that judges values of one JSON type only, with that type (canonical text; the numeric ones under `number`). */
const SCOPED_TYPE = new Map(/** @type {const} */ (['string', 'number', 'array', 'object'])
  .flatMap((type) => TYPE_SCOPED_KEYWORDS[type].map((key) => /** @type {[string, string]} */ ([key, canon(type)]))));

/** Where a pointer token below a node leads: into a member of an object, or into an item of an array. */
const LEADS_INTO = new Map([...['properties', 'patternProperties', 'additionalProperties', 'propertyNames', 'unevaluatedProperties', 'required'].map((k) => [k, OBJECT]),
  ...['items', 'prefixItems', 'contains', 'unevaluatedItems'].map((k) => [k, ARRAY])]);

/**
 * The JSON types (canonical texts) a schema may refuse a value of, or
 * `null` for any: none for a schema that accepts everything, and for one
 * whose every keyword judges values of one type only (`maxLength`,
 * `required`, …) or is a `type`, the types those keywords judge and the
 * types the `type` leaves out.
 * @param {unknown} schema
 * @param {Side} side
 * @returns {string[] | null}
 */
function refusableTypes(schema, side) {
  if (acceptsEverything(schema, side)) return [];
  const resolved = resolveHops(schema, side);
  if (!('node' in resolved) || !isObject(resolved.node)) return null;
  const types = new Set();
  for (const key of Object.keys(resolved.node)) {
    if (INERT.has(key)) continue;
    const listed = key === 'type' ? typeSet(resolved.node.type) : null;
    const type = SCOPED_TYPE.get(key);
    if (listed !== null) {
      for (const t of JSON_TYPES) if (!typeCovered(t, new Set(listed))) types.add(t);
    }
    else if (type === undefined) return null;
    else types.add(type);
  }
  return [...types];
}

/**
 * The JSON types (canonical texts) of the values a change may move into
 * or out of what a schema accepts, or `null` for any, read from where it
 * sits (`tokens`, below the schema; the in-place branches on the way
 * keep the location): a change inside a member or an item moves only
 * objects or arrays; a keyword that judges one type only moves values of
 * that type; a `type` that narrowed moves the types it dropped, one that
 * widened the types it added.
 * @param {string[]} tokens
 * @param {'narrowed' | 'widened' | null} direction - `null` for a member event
 * @param {string} keyword
 * @param {unknown} from
 * @param {unknown} to
 * @returns {string[] | null}
 */
function movedTypes(tokens, direction, keyword, from, to) {
  let i = 0;
  while (i < tokens.length && IN_PLACE.has(tokens[i])) i += SINGLE_BRANCH.has(tokens[i]) ? 1 : 2;
  if (i < tokens.length) return LEADS_INTO.has(tokens[i]) ? [/** @type {string} */ (LEADS_INTO.get(tokens[i]))] : null;
  if (keyword === 'type') {
    const set = (/** @type {unknown} */ v) => new Set(v === undefined ? JSON_TYPES : (Array.isArray(v) ? v : [v]).map(canon));
    const [x, y] = direction === 'narrowed' ? [set(from), set(to)] : [set(to), set(from)];
    return [...x].filter((t) => !typeCovered(t, y));
  }
  const type = SCOPED_TYPE.get(keyword);
  return type === undefined ? null : [type];
}

/**
 * The sink of a conditional branch whose change matters for values of
 * some types only: a `then` sees the values its `if` may accept, an
 * `else` the values it may refuse, and an `if` moves values the branch
 * beside it then judges, which matters only where the branch may refuse
 * them. A change that moves only values of other types ({@link
 * movedTypes}) moves nothing the node accepts.
 * @param {Sink} sink
 * @param {string} branchPath - pointer to the branch
 * @param {string[]} types - the types (canonical texts) a change matters for
 * @returns {Sink}
 */
function typedSink(sink, branchPath, types) {
  /**
   * @param {string} location @param {'narrowed' | 'widened' | null} direction
   * @param {string} keyword @param {unknown} from @param {unknown} to
   */
  const moves = (location, direction, keyword, from, to) => {
    const moved = movedTypes(tokensBelow(location, branchPath), direction, keyword, from, to);
    return moved === null || typesMeet(moved, types);
  };
  return {
    constraint(direction, keyword, path, from, to) {
      const location = keyword === 'schema' ? path : path.slice(0, path.lastIndexOf('/'));
      if (moves(location, direction, keyword, from, to)) sink.constraint(direction, keyword, path, from, to);
    },
    member(event, direction, path, member, closedBefore, catchAll) {
      const container = path.slice(0, path.lastIndexOf(path.endsWith('/required') ? '/required' : '/properties/'));
      if (moves(container, null, 'required', member, member)) sink.member(event, direction, path, member, closedBefore, catchAll);
    },
    unknown: sink.unknown,
    respelled: sink.respelled,
  };
}

/** The in-place applicators, as a set. */
const IN_PLACE = new Set(APPLICATORS);

/** The in-place applicators whose value is one schema. */
const SINGLE_BRANCH = new Set(['not', 'if', 'then', 'else']);

/**
 * Whether a schema may constrain the instance location `segments` names
 * (pointer tokens of the walk, under the schema's own location) with the
 * keyword `keyword` — a numeric bound with either keyword of its end
 * ({@link SAME_END}) — or, for `member`, constrain that member of the
 * object found there. Unsure is yes: a hop the walk cannot follow, an
 * applicator met on the way (constraints may sit inside it), a keyword
 * that covers the location without naming it (`patternProperties`,
 * `additionalProperties`, `contains`, …).
 * @param {unknown} schema
 * @param {string[]} segments
 * @param {Side} side
 * @param {{ keyword?: string, member?: string }} what
 * @returns {boolean}
 */
function mayConstrain(schema, segments, side, what) {
  let node = schema;
  for (let i = 0; ; i++) {
    const resolved = resolveHops(node, side);
    if (!('node' in resolved)) return true;
    node = resolved.node;
    if (node === true) return false;
    if (!isObject(node)) return true;
    if (Object.keys(node).length === 0) return false;
    if (Object.keys(node).some((key) => IN_PLACE.has(key) || key === '$dynamicRef')) return true;
    if (i === segments.length) break;
    const segment = segments[i];
    if (IN_PLACE.has(segment)) {
      // a branch of the walked side: the instance location stays (an
      // index or a name follows all but the single-schema branches)
      if (!SINGLE_BRANCH.has(segment)) i++;
      continue;
    }
    if (segment === 'properties') {
      const name = segments[++i];
      if (isObject(node.properties) && Object.hasOwn(node.properties, name)) node = node.properties[name];
      else return node.patternProperties !== undefined || (node.additionalProperties !== undefined && node.additionalProperties !== true);
    }
    else if (segment === 'additionalProperties') {
      if (node.additionalProperties !== undefined) node = node.additionalProperties;
      else return node.properties !== undefined || node.patternProperties !== undefined;
    }
    else if (segment === 'items' || segment === 'prefixItems') {
      const at = segment === 'prefixItems' ? Number(segments[++i]) : -1;
      if (Array.isArray(node.prefixItems) && at >= 0 && at < node.prefixItems.length) node = node.prefixItems[at];
      else if (node.items !== undefined && !Array.isArray(node.items)) node = node.items;
      else return node.items !== undefined || node.prefixItems !== undefined || node.contains !== undefined;
    }
    else if (segment === 'contains') {
      // some item: one a tuple form may judge, or whatever `items` says
      if (node.prefixItems !== undefined || Array.isArray(node.items)) return true;
      if (node.items !== undefined) node = node.items;
      else return node.contains !== undefined;
    }
    else return true;
  }
  if (what.member !== undefined) {
    const m = what.member;
    return (isObject(node.properties) && Object.hasOwn(node.properties, m)) || (Array.isArray(node.required) && node.required.includes(m))
      || closedObject(node) || constrainingCatchAll(node) !== null;
  }
  if (what.keyword === undefined || what.keyword === 'schema') return true;
  return (SAME_END.get(what.keyword) ?? [what.keyword]).some((key) => node[key] !== undefined);
}

/**
 * The pointer tokens of `path` below `prefix`.
 * @param {string} path @param {string} prefix
 * @returns {string[]}
 */
const tokensBelow = (path, prefix) => (path.length === prefix.length ? []
  : path.slice(prefix.length + 1).split('/').map(decodeJSONPointerSegment));

/**
 * The sink a branch walk reports into: a constraint or member event whose
 * location another schema applied beside the branch may also constrain
 * (the node's own keywords, another `allOf` conjunct, another
 * `dependentSchemas` entry) is R15 under the applicator — the branch
 * dropped or added it, but what the node accepts need not have moved.
 * Variants of a union read by direction never apply together and mask nothing.
 * @param {Sink} sink
 * @param {string} key - the applicator
 * @param {string} branchPath - pointer to the branch walked
 * @param {{ schema: unknown, side: Side, prefix: string[] }[]} beside
 * @returns {Sink}
 */
function besideSink(sink, key, branchPath, beside) {
  const masked = (/** @type {string} */ path, /** @type {{ keyword?: string, member?: string }} */ what) => {
    const tokens = tokensBelow(path, branchPath);
    return beside.some(({ schema, side, prefix }) => mayConstrain(schema, [...prefix, ...tokens], side, what));
  };
  // a type or enum change can narrow and widen at once: one R15 for both
  const reported = new Set();
  return {
    constraint(direction, keyword, path, from, to) {
      const location = keyword === 'schema' ? path : path.slice(0, path.lastIndexOf('/'));
      if (!masked(location, { keyword })) sink.constraint(direction, keyword, path, from, to);
      else if (!reported.has(path)) {
        reported.add(path);
        sink.unknown(key, path, from, to);
      }
    },
    member(event, direction, path, member, closedBefore, catchAll) {
      const container = path.slice(0, path.lastIndexOf(path.endsWith('/required') ? '/required' : '/properties/'));
      if (direction !== 'unknown' && masked(container, { member })) sink.unknown(key, path, member, member);
      else sink.member(event, direction, path, member, closedBefore, catchAll);
    },
    unknown: sink.unknown,
    respelled: sink.respelled,
  };
}

/**
 * The sink of a variant walked against the one it pairs with at another
 * position in `a`: a change that names what only `a` holds — a removed
 * member, a dropped constraint — points into `a`, so its pointer takes
 * the variant's position there.
 * @param {Sink} sink
 * @param {string} inB - pointer to the variant in `b`
 * @param {string} inA - pointer to the variant in `a`
 * @returns {Sink}
 */
function movedSink(sink, inB, inA) {
  // every event of the variant's walk lies under its pointer in `b`
  const intoA = (/** @type {string} */ path) => inA + path.slice(inB.length);
  return {
    constraint: (direction, keyword, path, from, to) => sink.constraint(direction, keyword, to === undefined ? intoA(path) : path, from, to),
    member: (event, direction, path, member, closedBefore, catchAll) =>
      sink.member(event, direction, event === 'removed' ? intoA(path) : path, member, closedBefore, catchAll),
    unknown: (keyword, path, from, to) => sink.unknown(keyword, to === undefined ? intoA(path) : path, from, to),
    respelled: sink.respelled,
  };
}

/**
 * The sink of a `not` branch: what the branch accepts, the node refuses,
 * so a branch that narrows widens the node and the reverse. A member
 * event reads as the change of what the node accepts it is (`note`: the
 * event) — the consumer's view the output rows take of a member does not
 * apply to a member of a value the node refuses — and one a catch-all
 * judges is R15.
 * @param {Sink} sink
 * @returns {Sink}
 */
function flippedSink(sink) {
  const flip = (/** @type {'narrowed' | 'widened'} */ direction) => (direction === 'narrowed' ? 'widened' : 'narrowed');
  return {
    constraint: (direction, keyword, path, from, to) => sink.constraint(flip(direction), keyword, path, from, to),
    member(event, direction, path, member, _closedBefore, catchAll) {
      if (direction === 'unknown') sink.unknown(catchAll ?? 'additionalProperties', path, member, member);
      else if (direction !== null) sink.constraint(flip(direction), event, path, member, member);
    },
    unknown: sink.unknown,
    respelled: sink.respelled,
  };
}

/**
 * Walk the branches of a decided applicator ({@link decidedApplicators})
 * pairwise, so a branch change classifies by the rules a bare schema in
 * that position takes, through {@link besideSink}: where what else the
 * node applies may constrain the same location, the change is R15. Union
 * variants pair by key ({@link pairVariants}); one added or removed is the
 * union widened or narrowed by its own values (`note: 'schema'`). A `not`
 * or a `contains` on one side only narrows (added) or widens (dropped)
 * the node by its own values (`note` the keyword). A conditional branch
 * moves only the values that reach it ({@link typedSink}).
 * @param {string} key
 * @param {Record<string, any>} A - the node on side `a`
 * @param {Record<string, any>} B - the node on side `b`
 * @param {string} path - pointer to the keyword's value
 * @param {Side} a
 * @param {Side} b
 * @param {Sink} sink
 * @param {Map<object, Set<object>>} visited
 */
function compareBranches(key, A, B, path, a, b, sink, visited) {
  const conditional = (/** @type {string} */ k) => k === 'if' || k === 'then' || k === 'else';
  const own = (/** @type {Record<string, any>} */ node) => Object.fromEntries(Object.entries(node).filter(([k]) =>
    k !== key && !ANNOTATIONS.has(k) && !RESOLUTION.has(k) && !(conditional(key) && conditional(k))));
  const node = [{ schema: own(A), side: a, prefix: /** @type {string[]} */ ([]) }, { schema: own(B), side: b, prefix: /** @type {string[]} */ ([]) }];
  /**
   * @param {unknown} x @param {unknown} y @param {string} at
   * @param {{ schema: unknown, side: Side, prefix: string[] }[]} beside @param {Sink} [into]
   * @param {string[] | null} [types] - the types a change matters for ({@link typedSink}), `null` for all
   */
  const walk = (x, y, at, beside, into = sink, types = null) => {
    const masked = besideSink(into, key, at, beside);
    compareSchema(x, y, at, a, b, types === null ? masked : typedSink(masked, at, types), visited);
  };
  /** The union of two type sets, `null` (every type) where either is. @param {(string[] | null)[]} sets */
  const union = (sets) => (sets.includes(null) ? null : /** @type {string[][]} */ (sets).flat());
  const collapsed = conditional(key) && conditionalReading(A, B, a, b).length === 0 ? collapsedConditionals(A, B, a, b) : null;
  if (collapsed !== null) {
    // each side applies one schema to every value whatever its `if`: the
    // two compare as a conjunct beside the node, where each sits
    if (key !== 'if') return;
    const parent = path.slice(0, path.lastIndexOf('/'));
    const at = (/** @type {Record<string, any>} */ node) => `${parent}/${node.then !== undefined ? 'then' : node.else !== undefined ? 'else' : 'if'}`;
    const [x, y] = collapsed;
    walk(x, y, y === true ? at(A) : at(B), node);
  }
  else if (key === 'then' || key === 'else') {
    // without an `if`, a `then` or an `else` applies to nothing; with
    // one, it sees the values the `if` accepts or refuses
    const reach = (/** @type {unknown} */ condition, /** @type {Side} */ side) => (key === 'then' ? acceptedTypes(condition, side) : refusableTypes(condition, side));
    if (A.if !== undefined || B.if !== undefined) walk(A[key] ?? true, B[key] ?? true, path, node, sink, union([reach(A.if, a), reach(B.if, b)]));
  }
  else if (key === 'if') {
    // beside no branch, an `if` judges nothing; beside one, what crosses
    // it is judged by the branch, which may also constrain the location
    // the `if` changed at (unless it accepts nothing) and refuses values
    // of some types only
    if (A.then !== undefined && B.then !== undefined && A.else !== undefined && B.else !== undefined) {
      // a value that crosses the `if` leaves one branch for the other
      const judging = /** @type {[unknown, Side][]} */ ([[A.then, a], [B.then, b], [A.else, a], [B.else, b]])
        .filter(([schema, side]) => !acceptsNothing(schema, side)).map(([schema, side]) => ({ schema, side, prefix: /** @type {string[]} */ ([]) }));
      const reading = crossing(A, B, a, b);
      // where it moves nothing, only a respelling inside it is reported
      const quiet = { ...sink, constraint: () => {}, member: () => {} };
      walk(A.if, B.if, path, [...node, ...judging], reading ? (reading.flipped ? flippedSink(sink) : sink) : quiet, reading ? reading.types : null);
      return;
    }
    const branch = A.then !== undefined || B.then !== undefined ? 'then' : A.else !== undefined || B.else !== undefined ? 'else' : null;
    if (branch === null) return;
    const branches = /** @type {[unknown, Side][]} */ ([[A[branch], a], [B[branch], b]]);
    const refusable = union(branches.map(([schema, side]) => refusableTypes(schema, side)));
    if (refusable !== null && refusable.length === 0) return;
    const judging = branches.filter(([schema, side]) => !acceptsNothing(schema, side)).map(([schema, side]) => ({ schema, side, prefix: /** @type {string[]} */ ([]) }));
    walk(A.if, B.if, path, [...node, ...judging], branch === 'then' ? flippedSink(sink) : sink, refusable);
  }
  else if (key === 'not') {
    if (A.not !== undefined && B.not !== undefined) walk(A.not, B.not, path, node, flippedSink(sink));
    else {
      // added, it refuses what its branch accepts; dropped, it refuses
      // nothing more — unless its branch accepts nothing, or nothing the
      // node's own `type` lets through
      const [holder, side] = A.not === undefined ? [B, b] : [A, a];
      const admitted = typeSet(holder.type);
      const types = acceptedTypes(holder.not, side);
      const apart = admitted !== null && types !== null && !typesMeet(admitted, types);
      if (!apart && !acceptsNothing(holder.not, side)) sink.constraint(A.not === undefined ? 'narrowed' : 'widened', 'not', path, A.not, B.not);
    }
  }
  else if (key === 'contains') {
    if (A.contains !== undefined && B.contains !== undefined) {
      const reading = containsReading(A);
      // between two counts, a change moves arrays both ways ({@link countedBothEnds})
      const into = reading === null ? bothWaysSink(sink) : reading === 'flipped' ? flippedSink(sink) : sink;
      if (reading !== 'vacuous') walk(A.contains, B.contains, path, node.map((n) => ({ ...n, prefix: ['items'] })), into);
    }
    else {
      // added, it refuses the arrays none of whose items it matches —
      // unless a count lets them through, or the node's own `type` admits
      // no array
      const holder = A.contains === undefined ? B : A;
      const admitted = typeSet(holder.type);
      if (containsReading(holder) !== 'vacuous' && (admitted === null || typeCovered(ARRAY, new Set(admitted)))) {
        sink.constraint(A.contains === undefined ? 'narrowed' : 'widened', 'contains', path, A.contains, B.contains);
      }
    }
  }
  else if ((key === 'anyOf' || key === 'oneOf') && pairVariants(A[key], B[key], a, b) === null) {
    // one variant apart from the rest changed, added or removed: the
    // union moves by what that variant moves
    const apart = variantApart(A[key], B[key], a, b);
    if (apart === null) {
      // one variant changed in place beside variants that may overlap it:
      // a value of a type another variant judges moves as that variant says
      const k = /** @type {number} */ (variantCovered(A[key], B[key], a, b, key));
      const others = (/** @type {unknown[]} */ list, /** @type {Side} */ side) => list.filter((_, j) => j !== k).map((schema) => ({ schema, side }));
      walk(A[key][k], B[key][k], `${path}/${k}`, node, coveredSink(sink, `${path}/${k}`, [others(A[key], a), others(B[key], b)], key, path, A[key], B[key]));
    }
    else if ('changed' in apart) walk(A[key][apart.changed[0]], B[key][apart.changed[1]], `${path}/${apart.changed[1]}`, node);
    else if ('added' in apart) besideSink(sink, key, `${path}/${apart.added}`, node).constraint('widened', 'schema', `${path}/${apart.added}`, undefined, B[key][apart.added]);
    else besideSink(sink, key, `${path}/${apart.removed}`, node).constraint('narrowed', 'schema', `${path}/${apart.removed}`, A[key][apart.removed], undefined);
  }
  else if (key === 'anyOf' || key === 'oneOf') {
    const { pairs, removed, added } = /** @type {NonNullable<ReturnType<typeof pairVariants>>} */ (pairVariants(A[key], B[key], a, b));
    for (const [i, j] of pairs) {
      const at = `${path}/${j}`;
      walk(A[key][i], B[key][j], at, node, i === j ? sink : movedSink(sink, at, `${path}/${i}`));
    }
    // a variant added or removed widens or narrows the union by exactly
    // its own values — unless the node beside it may refuse them anyway
    for (const j of added) besideSink(sink, key, `${path}/${j}`, node).constraint('widened', 'schema', `${path}/${j}`, undefined, B[key][j]);
    for (const i of removed) besideSink(sink, key, `${path}/${i}`, node).constraint('narrowed', 'schema', `${path}/${i}`, A[key][i], undefined);
  }
  else if (key === 'dependentSchemas') {
    for (const name of Object.keys(B[key])) {
      const others = Object.keys(B[key]).filter((other) => other !== name).flatMap((other) => [
        { schema: A[key][other], side: a, prefix: [] }, { schema: B[key][other], side: b, prefix: [] }]);
      walk(A[key][name], B[key][name], path + '/' + encodeJSONPointerSegment(name), [...node, ...others]);
    }
  }
  else {
    for (let i = 0; i < B[key].length; i++) {
      const at = `${path}/${i}`;
      if (key === 'prefixItems') walk(A[key][i], B[key][i], at, node.map((n) => ({ ...n, prefix: ['prefixItems', String(i)] })));
      else {
        // allOf: every other conjunct applies beside this one
        const others = B[key].flatMap((/** @type {unknown} */ _, /** @type {number} */ j) => (j === i ? []
          : [{ schema: A[key][j], side: a, prefix: [] }, { schema: B[key][j], side: b, prefix: [] }]));
        walk(A[key][i], B[key][i], at, [...node, ...others]);
      }
    }
  }
}

/**
 * Compare two schema nodes in parallel over the modeled structure.
 * @param {any} aNode
 * @param {any} bNode
 * @param {string} path - pointer relative to the schema roots
 * @param {Side} a
 * @param {Side} b
 * @param {Sink} sink
 * @param {Map<object, Set<object>>} visited - pair memo (recursive schemas terminate)
 */
function compareSchema(aNode, bNode, path, a, b, sink, visited) {
  const ra = resolveHops(aNode, a);
  const rb = resolveHops(bNode, b);
  if ('external' in ra || 'external' in rb) {
    const from = 'external' in ra ? ra.external : undefined;
    const to = 'external' in rb ? rb.external : undefined;
    if (from !== to) sink.unknown('$ref', path, aNode, bNode);
    return;
  }
  if ('opaque' in ra || 'opaque' in rb) {
    const keyword = 'opaque' in ra ? ra.opaque : /** @type {{ opaque: string }} */ (rb).opaque;
    if (canon(aNode) !== canon(bNode)) sink.unknown(keyword, path, aNode, bNode);
    else reportDivergence(schemaDivergence(aNode, bNode, path, a, b, new Map()), keyword, sink);
    return;
  }
  let A = ra.node;
  let B = rb.node;
  // booleans: `true` is the empty schema, `false` accepts nothing — and so
  // does any schema acceptsNothing proves empty, whatever its spelling
  const noneA = acceptsNothing(A, a);
  const noneB = acceptsNothing(B, b);
  if (noneA || noneB) {
    if (noneA && noneB) return;
    sink.constraint(noneB ? 'narrowed' : 'widened', 'schema', path, A, B);
    return;
  }
  if (A === true) A = {};
  if (B === true) B = {};
  if (!isObject(A) || !isObject(B)) {
    if (canon(A) !== canon(B)) sink.unknown('schema', path, A, B);
    else if (Array.isArray(A) && Array.isArray(B)) reportDivergence(divergenceInList(A, B, path, a, b, new Map()), 'schema', sink);
    return;
  }
  if (A === B) return;
  let pairs = visited.get(A);
  if (pairs !== undefined && pairs.has(B)) return;
  if (pairs === undefined) visited.set(A, (pairs = new Set()));
  pairs.add(B);

  // A nullable node has two spellings — `type: [T, 'null']` and a
  // two-branch anyOf/oneOf with a null-only branch — and they are one
  // meaning exactly when canonicalNullable can say so (the value sets are
  // equal). A respelling alone is neutral R16; a respelling beside a real
  // change reports both, and the change is read on the one spelling.
  const canonA = canonicalAt(A, a);
  const canonB = canonA === null ? null : canonicalAt(B, b);
  if (canonA !== null && canonB !== null) {
    const spellingA = nullableSpelling(A);
    const spellingB = nullableSpelling(B);
    // a reorder inside one spelling (a type array's items, a union's
    // branches) is no respelling: silent, as any other reorder is
    if (spellingA !== spellingB) sink.respelled(path, A, B);
    // equal text with a `$ref` below that resolves apart is a change the
    // walk reads through the type-array spelling, as any other
    if (!schemasDiffer(canonA, canonB, a, b)) return;
    if (spellingA !== 'type' && spellingB !== 'type') {
      // two unions: compare the non-null branches where they sit, so a
      // change's pointer resolves in the documents (a removal's in `a`)
      const ia = nonNullBranch(A[spellingA]);
      const ib = nonNullBranch(B[spellingB]);
      const at = `${path}/${spellingB}/${ib}`;
      const into = spellingA === spellingB && ia === ib ? sink : movedSink(sink, at, `${path}/${spellingA}/${ia}`);
      compareSchema(A[spellingA][ia], B[spellingB][ib], at, a, b, into, visited);
      return;
    }
    A = canonA;
    B = canonB;
  }

  const structure = compareUnmodeled(A, B, path, a, b, sink, visited);
  compareConstraints(A, B, path, a, b, sink);
  if (structure) {
    compareObject(A, B, path, a, b, sink, visited);
    if (A.items !== undefined || B.items !== undefined) {
      if (A.items === undefined) sink.constraint('narrowed', 'items', path + '/items', undefined, B.items);
      else if (B.items === undefined) sink.constraint('widened', 'items', path + '/items', A.items, undefined);
      else compareSchema(A.items, B.items, path + '/items', a, b, sink, visited);
    }
  }
}

/**
 * Every keyword of a schema pair that is neither an annotation, a
 * resolution artifact, an R6 constraint nor object structure: one that
 * differs is R15. Equal text is not equal validation when a `$ref` inside
 * resolves apart on the two sides, so such a keyword reports where the
 * resolved schemas first differ. Answers whether either side carries
 * object structure (`properties`, `required`, `additionalProperties`,
 * `items`), which the caller's structure pass then reads. An applicator
 * whose branches have a decidable direction is walked branch against
 * branch instead ({@link decidedApplicators}), unless `besideRef` says the
 * node is the target of a `$ref` whose siblings read its annotations.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {string} path
 * @param {Side} a
 * @param {Side} b
 * @param {Sink} sink
 * @param {Map<object, Set<object>>} visited
 * @param {boolean} [besideRef]
 * @returns {boolean}
 */
function compareUnmodeled(A, B, path, a, b, sink, visited, besideRef = false) {
  let structure = false;
  const decided = besideRef ? new Set() : decidedApplicators(A, B, a, b);
  for (const key of new Set([...Object.keys(A), ...Object.keys(B)])) {
    if (ANNOTATIONS.has(key) || RESOLUTION.has(key)) continue;
    if (CONSTRAINT_SET.has(key)) continue; // the constraint pass
    if (STRUCTURE.has(key)) {
      structure = true;
      continue;
    }
    if (decided.has(key)) {
      compareBranches(key, A, B, path + '/' + key, a, b, sink, visited);
      continue;
    }
    if (canon(A[key]) !== canon(B[key])) sink.unknown(key, path + '/' + key, A[key], B[key]);
    else reportDivergence(divergence(key, A[key], B[key], path + '/' + key, a, b, new Map()), key, sink);
  }
  return structure;
}

/**
 * Report a resolved divergence (if any) as R15 under the keyword whose
 * construct the walk does not model.
 * @param {{ path: string, from: unknown, to: unknown } | null} found
 * @param {string} keyword
 * @param {Sink} sink
 */
function reportDivergence(found, keyword, sink) {
  if (found !== null) sink.unknown(keyword, found.path, found.from, found.to);
}

/**
 * The R6 keyword set, leaf by leaf.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {string} path
 * @param {Side} a
 * @param {Side} b
 * @param {Sink} sink
 */
function compareConstraints(A, B, path, a, b, sink) {
  // a constraint present on one side only may have moved into an
  // applicator the other side carries (anyOf, allOf, …): which way the
  // accepted values moved cannot be decided, so it is R15, never a guess
  const aApplies = carriesApplicator(A);
  const bApplies = carriesApplicator(B);
  const movedAway = (/** @type {string} */ k) => (A[k] === undefined ? aApplies : B[k] === undefined ? bApplies : false);
  const emit = (/** @type {'narrowed' | 'widened'} */ d, /** @type {string} */ k) => {
    if (movedAway(k)) sink.unknown(k, path + '/' + k, A[k], B[k]);
    else sink.constraint(d, k, path + '/' + k, A[k], B[k]);
  };
  const unknown = (/** @type {string} */ k) => sink.unknown(k, path + '/' + k, A[k], B[k]);

  // `const` and `enum` admit one value set together (a `const` is a
  // one-value `enum`; with both, the values they share): a node that
  // respells its value set from one to the other moves only the values it
  // adds or drops, read at the keyword `b` spells it with
  const valueSet = (/** @type {Record<string, any>} */ node) => (node.const !== undefined
    ? (Array.isArray(node.enum) ? node.enum.filter((/** @type {unknown} */ v) => canon(v) === canon(node.const)) : [node.const])
    : Array.isArray(node.enum) ? node.enum : null);
  const beforeValues = valueSet(A);
  const afterValues = valueSet(B);
  const respelled = beforeValues !== null && afterValues !== null
    && ((A.const === undefined) !== (B.const === undefined) || (A.enum === undefined) !== (B.enum === undefined));
  if (respelled) {
    const keyword = B.const !== undefined ? 'const' : 'enum';
    const from = A.const !== undefined ? A.const : A.enum;
    const before = new Set(beforeValues.map(canon));
    const after = new Set(afterValues.map(canon));
    if ([...before].some((v) => !after.has(v))) sink.constraint('narrowed', keyword, path + '/' + keyword, from, B[keyword]);
    if ([...after].some((v) => !before.has(v))) sink.constraint('widened', keyword, path + '/' + keyword, from, B[keyword]);
  }

  // type and enum/const compare as value sets: what was removed narrows,
  // what was added widens — an incomparable change (string → integer)
  // honestly reports BOTH
  const sets = [
    ['type', (/** @type {any} */ v) => (v === undefined ? null : Array.isArray(v) ? v : [v])],
    ['enum', (/** @type {any} */ v) => (v === undefined ? null : v)],
    ['const', (/** @type {any} */ v) => (v === undefined ? null : [v])],
  ];
  for (const [key, toSet] of /** @type {[string, (v: any) => any[] | null][]} */ (sets)) {
    if (canon(A[key]) === canon(B[key]) || (respelled && key !== 'type')) continue;
    const before = toSet(A[key]);
    const after = toSet(B[key]);
    if (before === null) emit('narrowed', key); // unconstrained → constrained
    else if (after === null) emit('widened', key);
    else {
      const beforeTexts = new Set(before.map(canon));
      const afterTexts = new Set(after.map(canon));
      const covered = (/** @type {string} */ t, /** @type {Set<string>} */ set) => (key === 'type' ? typeCovered(t, set) : set.has(t));
      if ([...beforeTexts].some((t) => !covered(t, afterTexts))) emit('narrowed', key);
      if ([...afterTexts].some((t) => !covered(t, beforeTexts))) emit('widened', key);
    }
  }

  // a keyword that judges values of one type only (a bound, a count, a
  // pattern) moves nothing where the `type` of either side admits no value
  // of that type: what it would move the type refuses there already
  const typesA = typeSet(A.type);
  const typesB = typeSet(B.type);
  const judges = (/** @type {string} */ k) => {
    const scope = SCOPED_TYPE.get(k);
    return scope === undefined || [typesA, typesB].every((set) => set === null || typesMeet([scope], set));
  };
  // the numbers both sides admit are integers only: an end is read as the
  // first or last integer it admits (`exclusiveMaximum: 6` is `maximum: 5`)
  const integers = [typesA, typesB].every((set) => set !== null && !set.includes(NUMBER));

  // the bounds: which way did the accepted range move? Each end of the
  // numbers reads its two keywords as one bound ({@link numericEnd}), so a
  // change the other keyword of the end masks moves nothing
  /** @param {boolean} upper */
  const end = (upper) => {
    const changed = NUMERIC_ENDS[upper ? 0 : 1].filter((k) => canon(A[k]) !== canon(B[k]) && judges(k));
    if (changed.length === 0) return;
    /** @param {Record<string, any>} node */
    const read = (node) => {
      const found = numericEnd(node, upper);
      return integers && found !== null && found !== undefined ? integerEnd(found, upper) : found;
    };
    const from = read(A);
    const to = read(B);
    if (from === undefined || to === undefined) {
      changed.forEach(unknown);
      return;
    }
    /** @type {'narrowed' | 'widened' | null} */
    let direction;
    if (from === null || to === null) direction = from !== null ? 'widened' : to !== null ? 'narrowed' : null;
    else if (from.value === to.value) direction = from.open === to.open ? null : to.open ? 'narrowed' : 'widened';
    else direction = (upper ? to.value < from.value : to.value > from.value) ? 'narrowed' : 'widened';
    if (direction === null) return;
    const moved = changed.find(movedAway);
    if (moved !== undefined) unknown(moved);
    else {
      // read at the keyword that bounds the end in `b`, else in `a`
      const at = [to?.keyword, from?.keyword].find((k) => k !== undefined && changed.includes(k)) ?? changed[0];
      sink.constraint(direction, at, path + '/' + at, A[at], B[at]);
    }
  };
  // a length or a count bound: one that is absent admits every value
  /** @param {string} key @param {'lower' | 'higher'} tighterWhen @param {number} unbounded */
  const count = (key, tighterWhen, unbounded) => {
    if (canon(A[key]) === canon(B[key]) || !judges(key)) return;
    const from = A[key];
    const to = B[key];
    if ((from !== undefined && typeof from !== 'number') || (to !== undefined && typeof to !== 'number')) unknown(key);
    else {
      const was = from ?? unbounded;
      const is = to ?? unbounded;
      if (was !== is) emit((tighterWhen === 'lower' ? is < was : is > was) ? 'narrowed' : 'widened', key);
    }
  };
  end(true);
  count(...COUNT_BOUNDS[0]);
  end(false);
  count(...COUNT_BOUNDS[1]);

  if (A.pattern !== B.pattern && judges('pattern')) {
    if (A.pattern === undefined) emit('narrowed', 'pattern');
    else if (B.pattern === undefined) emit('widened', 'pattern');
    else sink.unknown('pattern', path + '/pattern', A.pattern, B.pattern); // two regex languages are not comparable
  }

  // a step that is a whole multiple of the other admits only multiples of
  // that one: narrowed one way, widened the other, read on the decimals
  // both spell; where neither divides the other, which values move rests
  // on the bounds beside them (R15)
  if (canon(A.multipleOf) !== canon(B.multipleOf) && judges('multipleOf')) {
    const step = (/** @type {unknown} */ v) => typeof v === 'number' && v > 0;
    const from = A.multipleOf;
    const to = B.multipleOf;
    if ((from !== undefined && !step(from)) || (to !== undefined && !step(to))) unknown('multipleOf');
    else if (from === undefined) emit('narrowed', 'multipleOf');
    else if (to === undefined) emit('widened', 'multipleOf');
    else if (multipleOfEach(from, to)) emit('narrowed', 'multipleOf');
    else if (multipleOfEach(to, from)) emit('widened', 'multipleOf');
    else unknown('multipleOf');
  }

  for (const bound of COUNT_BOUNDS.slice(2)) count(...bound);

  // the contains counts judge only beside a contains: by direction where
  // it matches alike on both sides (one item by default, any number above);
  // beside one that changed, R15 — what matches and how many must are read
  // together; beside one on one side only, its own reading takes them
  if (A.contains !== undefined && B.contains !== undefined) {
    const alike = !schemasDiffer(A.contains, B.contains, a, b);
    for (const [key, tighterWhen, unbounded] of /** @type {[string, 'lower' | 'higher', number][]} */ ([['maxContains', 'lower', Infinity], ['minContains', 'higher', 1]])) {
      if (alike) count(key, tighterWhen, unbounded);
      else if (canon(A[key]) !== canon(B[key]) && judges(key)) unknown(key);
    }
  }
}

/**
 * Object structure: members, `required`, `additionalProperties`.
 * @param {Record<string, any>} A
 * @param {Record<string, any>} B
 * @param {string} path
 * @param {Side} a
 * @param {Side} b
 * @param {Sink} sink
 * @param {Map<object, Set<object>>} visited
 */
function compareObject(A, B, path, a, b, sink, visited) {
  const aProps = isObject(A.properties) ? A.properties : {};
  const bProps = isObject(B.properties) ? B.properties : {};
  const aReq = new Set(Array.isArray(A.required) ? A.required : []);
  const bReq = new Set(Array.isArray(B.required) ? B.required : []);
  const aClosed = closedObject(A);
  const bClosed = closedObject(B);
  const aCatchAll = aClosed ? null : constrainingCatchAll(A);
  const bCatchAll = bClosed ? null : constrainingCatchAll(B);
  // a member or requirement present on one side only may have moved into
  // an applicator the other side carries: undecidable, R15
  const aApplies = (/** @type {string} */ m) => applicatorMayHold(A, a, { member: m });
  const bApplies = (/** @type {string} */ m) => applicatorMayHold(B, b, { member: m });

  for (const m of new Set([...Object.keys(aProps), ...Object.keys(bProps)])) {
    const at = path + '/properties/' + encodeJSONPointerSegment(m);
    const inA = Object.hasOwn(aProps, m);
    const inB = Object.hasOwn(bProps, m);
    if ((inA && !inB && bApplies(m)) || (!inA && inB && aApplies(m))) {
      sink.unknown('properties', at, inA ? m : undefined, inB ? m : undefined);
      continue;
    }
    const aApplied = forbiddenOnOneSide(m, B, b, A);
    const bApplied = forbiddenOnOneSide(m, A, a, B);
    if (aApplied !== undefined || bApplied !== undefined) {
      compareSchema(inA ? aProps[m] : aApplied, inB ? bProps[m] : bApplied, at, a, b, sink, visited);
      continue;
    }
    // a side that only requires the member, or whose pattern admits it,
    // applies a schema to it the declaration compares against
    const unnamed = inA === inB ? undefined
      : inA ? appliedToUnnamed(m, A, a, B, b, bReq.has(m)) : appliedToUnnamed(m, B, b, A, a, aReq.has(m));
    // (the requirement, if it moved, still classifies by the rows below)
    if (unnamed !== undefined && 'unknown' in unnamed) sink.unknown(unnamed.unknown, at, inA ? m : undefined, inB ? m : undefined);
    else if (unnamed !== undefined) {
      const into = unnamed.beside.length === 0 ? sink : besideSink(sink, 'patternProperties', at, unnamed.beside);
      compareSchema(inA ? aProps[m] : unnamed.applied, inB ? bProps[m] : unnamed.applied, at, a, b, into, visited);
    }
    else if (inA && !inB) {
      // removed: forbidden under a closed b, unconstrained under an open
      // one, judged by b's catch-all under one that constrains
      sink.member('removed', bClosed ? 'narrowed' : bCatchAll !== null ? 'unknown' : 'widened', at, m, aClosed, bCatchAll);
      continue;
    }
    else if (!inA && inB) {
      const unconstrained = bProps[m] === true || (isObject(bProps[m]) && Object.keys(bProps[m]).length === 0);
      if (aCatchAll !== null) sink.member(bReq.has(m) ? 'added-required' : 'added-optional', 'unknown', at, m, aClosed, aCatchAll);
      else if (bReq.has(m)) sink.member('added-required', 'narrowed', at, m, aClosed);
      else if (aClosed) sink.member('added-optional', 'widened', at, m, aClosed); // was forbidden, now allowed
      else sink.member('added-optional', unconstrained ? null : 'narrowed', at, m, aClosed); // was unconstrained
      continue;
    }
    if (!aReq.has(m) && bReq.has(m)) {
      if (aApplies(m)) sink.unknown('required', at, undefined, m);
      else sink.member('made-required', 'narrowed', at, m, aClosed);
    }
    else if (aReq.has(m) && !bReq.has(m)) {
      if (bApplies(m)) sink.unknown('required', at, m, undefined);
      else sink.member('made-optional', 'widened', at, m, aClosed);
    }
    if (inA && inB) compareSchema(aProps[m], bProps[m], at, a, b, sink, visited);
  }

  // a required name without a properties entry is still a requirement
  for (const m of bReq) {
    if (!aReq.has(m) && !Object.hasOwn(bProps, m) && !Object.hasOwn(aProps, m)) {
      if (aApplies(m)) sink.unknown('required', path + '/required', undefined, m);
      else sink.member('added-required', 'narrowed', path + '/required', m, aClosed);
    }
  }
  for (const m of aReq) {
    if (!bReq.has(m) && !Object.hasOwn(aProps, m) && !Object.hasOwn(bProps, m)) {
      if (bApplies(m)) sink.unknown('required', path + '/required', m, undefined);
      else sink.member('made-optional', 'widened', path + '/required', m, aClosed);
    }
  }

  const aAp = A.additionalProperties === undefined ? true : A.additionalProperties;
  const bAp = B.additionalProperties === undefined ? true : B.additionalProperties;
  if (schemasDiffer(aAp, bAp, a, b)) {
    compareSchema(aAp, bAp, path + '/additionalProperties', a, b, sink, visited);
  }
}

//#region the operation walk

/** @param {string} id */
const opPath = (/** @type {string} */ id) => '/operations/' + encodeJSONPointerSegment(id);

/**
 * @param {Change[]} into
 * @param {Change} change
 */
const push = (into, change) => { into.push(change); };

/**
 * The rule table's classification of one rule id.
 * @param {ContractDiff} diff
 * @param {string} rule
 * @returns {Change[]}
 */
function classOf(diff, rule) {
  switch (rule) {
    case 'R2': case 'R7': case 'R9': case 'R11': return diff.additive;
    case 'R13': case 'R16': return diff.neutral;
    case 'R15': return diff.unknown;
    default: return diff.breaking;
  }
}

/**
 * A sink whose events land as classified changes of one operation.
 * @param {ContractDiff} diff
 * @param {string} op
 * @param {string} root - `/operations/<id>/input` or `…/output`
 * @param {'input' | 'output'} what - input maps narrow/widen to R6/R7,
 *   output maps member events to R8/R9 and narrow/widen likewise
 * @returns {Sink}
 */
function schemaSink(diff, op, root, what) {
  // Variance: an input is consumed by the SERVER, so narrowing it refuses
  // what old clients send (breaking) and widening accepts more (additive);
  // an output is consumed by the CLIENT, which validates what it receives
  // against its own contract, so widening hands it values it refuses
  // (breaking — the suite's own client answers JC2053) and narrowing is
  // additive: a client on the wider contract accepts every narrower answer.
  /** @type {(direction: 'narrowed' | 'widened') => [string, string]} */
  const directionRule = (direction) => (what === 'input'
    ? (direction === 'narrowed' ? ['R6', 'input-narrowed'] : ['R7', 'input-widened'])
    : (direction === 'widened' ? ['R8', 'output-widened'] : ['R9', 'output-narrowed']));
  return {
    constraint(direction, keyword, path, from, to) {
      const [rule, kind] = directionRule(direction);
      push(classOf(diff, rule), { kind, op, docPath: root + path, from, to, rule, note: keyword });
    },
    member(event, direction, path, member, closedBefore, catchAll) {
      if (direction === 'unknown' && (what === 'input' || event !== 'removed')) {
        // a catch-all (additionalProperties as a schema, patternProperties,
        // propertyNames) judges the member on the other side: undecidable
        push(diff.unknown, { kind: 'schema-unknown', op, docPath: root + path, from: member, to: member, rule: 'R15', note: catchAll ?? 'additionalProperties' });
        return;
      }
      if (what === 'output') {
        // the consumer's view: a removed or no-longer-guaranteed member
        // breaks a client that reads it, and a new member breaks a client
        // whose schema was closed (its validator refuses the member); on
        // an open schema a new member is additive
        const added = event === 'added-optional' || event === 'added-required';
        const breaking = event === 'removed' || event === 'made-optional' || (added && closedBefore);
        const rule = breaking ? 'R8' : 'R9';
        push(classOf(diff, rule), {
          kind: event === 'removed' ? 'output-member-removed'
            : event === 'made-optional' ? 'output-member-optional'
              : event === 'made-required' ? 'output-member-guaranteed'
                : 'output-member-added',
          op, docPath: root + path, from: member, to: member, rule,
        });
        return;
      }
      if (direction === null) return; // a no-op member event (unconstrained optional member on an open object)
      const [rule, kind] = directionRule(direction);
      push(classOf(diff, rule), { kind, op, docPath: root + path, from: member, to: member, rule, note: event });
    },
    unknown(keyword, path, from, to) {
      push(diff.unknown, { kind: 'schema-unknown', op, docPath: root + path, from, to, rule: 'R15', note: keyword });
    },
    respelled(path, from, to) {
      push(diff.neutral, { kind: 'schema-respelled', op, docPath: root + path, from, to, rule: 'R16' });
    },
  };
}

/**
 * The top-level input members of both sides, by the R4/R5/R7 rows (a
 * member moved beside a constraining catch-all is R15), then the member
 * schemas recursively, the input's own other keywords and the siblings
 * of the `$ref` it is spelled as.
 * @param {ContractDiff} diff
 * @param {CompiledOperation} aOp
 * @param {CompiledOperation} bOp
 * @param {Side} a
 * @param {Side} b
 */
function compareInput(diff, aOp, bOp, a, b) {
  const op = aOp.id;
  const root = opPath(op) + '/input';
  if (bOp.input === null) {
    if (aOp.input !== null) {
      push(diff.breaking, {
        kind: 'input-removed', op, docPath: root, from: aOp.input.schema, rule: 'R5',
        note: 'the operation no longer takes input — anything an older client sends is refused',
      });
    }
    return;
  }
  const sink = schemaSink(diff, op, root, 'input');
  // each input as its place reads it: one whose draft the walk cannot
  // tell is compared by its text, its spelling's and what it resolves to
  // ({@link placed})
  const aRead = aOp.input === null ? null : placed(aOp.input.effective, a);
  const bRead = placed(bOp.input.effective, b);
  if ((aRead !== null && 'opaque' in aRead) || 'opaque' in bRead) {
    const keyword = aRead !== null && 'opaque' in aRead ? aRead.opaque : /** @type {{ opaque: string }} */ (bRead).opaque;
    if (aOp.input === null || schemasDiffer(aOp.input.effective, bOp.input.effective, a, b) || schemasDiffer(aOp.input.schema, bOp.input.schema, a, b)) {
      sink.unknown(keyword, '', aOp.input?.effective, bOp.input.effective);
    }
    return;
  }
  const aEff = aRead === null ? null : aRead.node;
  const bEff = bRead.node;

  const aProps = aEff !== null && isObject(aEff.properties) ? aEff.properties : {};
  const bProps = isObject(bEff.properties) ? bEff.properties : {};
  const aReq = new Set(aEff !== null && Array.isArray(aEff.required) ? aEff.required : []);
  const bReq = new Set(Array.isArray(bEff.required) ? bEff.required : []);
  const bClosed = closedObject(bEff);
  // a catch-all that constrains the members the input does not name judges
  // a member moved out of (or into) `properties`: undecidable, R15
  const aCatchAll = aEff === null || closedObject(aEff) ? null : constrainingCatchAll(aEff);
  const bCatchAll = bClosed ? null : constrainingCatchAll(bEff);
  const judged = (/** @type {string} */ at, /** @type {string} */ m, /** @type {string} */ catchAll) =>
    push(diff.unknown, { kind: 'schema-unknown', op, docPath: at, from: m, to: m, rule: 'R15', note: catchAll });

  const visited = new Map();
  // the siblings of a `$ref` the input is spelled as judge the members the
  // target does not name (a catch-all beside it), so a `false` member is
  // read against what the target applies only when there are none
  const aBeside = refSiblings(aOp.input?.schema);
  const bBeside = refSiblings(bOp.input?.schema);
  const plain = Object.keys(aBeside).length === 0 && Object.keys(bBeside).length === 0;
  // a member or requirement present on one side only may have moved into
  // an applicator the other side carries: undecidable, R15
  const aApplies = (/** @type {string} */ m) => aEff !== null && applicatorMayHold(aEff, a, { member: m });
  const bApplies = (/** @type {string} */ m) => applicatorMayHold(bEff, b, { member: m });
  for (const m of new Set([...Object.keys(aProps), ...Object.keys(bProps), ...aReq, ...bReq])) {
    const rel = '/properties/' + encodeJSONPointerSegment(m);
    const at = root + rel;
    const namesA = Object.hasOwn(aProps, m);
    const namesB = Object.hasOwn(bProps, m);
    const inA = namesA || aReq.has(m);
    const inB = namesB || bReq.has(m);
    if ((inA && !inB && bApplies(m)) || (!inA && inB && aApplies(m))) {
      judged(at, m, (inA ? namesA : namesB) ? 'properties' : 'required');
      continue;
    }
    const aApplied = plain ? forbiddenOnOneSide(m, bEff, b, aEff) : undefined;
    const bApplied = plain ? forbiddenOnOneSide(m, aEff, a, bEff) : undefined;
    if (aApplied !== undefined || bApplied !== undefined) {
      compareSchema(inA ? aProps[m] : aApplied, inB ? bProps[m] : bApplied, rel, a, b, sink, visited);
      continue;
    }
    // a side that only requires the member, or whose pattern admits it,
    // applies a schema to it the declaration compares against — read only
    // without siblings beside the `$ref` the input is spelled as, which
    // may judge the member instead
    const requiredOnly = namesA ? bReq.has(m) : aReq.has(m);
    const unnamed = namesA === namesB || aEff === null ? undefined
      : !plain ? (requiredOnly ? { unknown: '$ref' } : undefined)
        : namesA ? appliedToUnnamed(m, aEff, a, bEff, b, requiredOnly) : appliedToUnnamed(m, bEff, b, aEff, a, requiredOnly);
    // (the requirement, if it moved, still classifies by the rows below)
    if (unnamed !== undefined && 'unknown' in unnamed) judged(at, m, unnamed.unknown);
    else if (unnamed !== undefined) {
      const into = unnamed.beside.length === 0 ? sink : besideSink(sink, 'patternProperties', rel, unnamed.beside);
      compareSchema(namesA ? aProps[m] : unnamed.applied, namesB ? bProps[m] : unnamed.applied, rel, a, b, into, visited);
    }
    else if (inA && !inB) {
      if (bClosed) {
        push(diff.breaking, { kind: 'input-member-removed', op, docPath: at, from: m, rule: 'R5' });
      }
      else if (bCatchAll !== null) judged(at, m, bCatchAll);
      else {
        push(diff.neutral, {
          kind: 'input-member-removed', op, docPath: at, from: m, rule: 'R5',
          note: 'the input schema stays open, so the member is now ignored, not validated',
        });
      }
      continue;
    }
    else if (!inA && inB) {
      if (bReq.has(m)) push(diff.breaking, { kind: 'input-required-added', op, docPath: at, to: m, rule: 'R4' });
      else if (aCatchAll !== null) judged(at, m, aCatchAll);
      else {
        // where an empty member would refuse every request carrying it
        // (the open input took them: `forbiddenOnOneSide` above), one
        // whose emptiness the walk cannot tell is R15
        const unsure = plain && aEff !== null && unnamedMember(aEff) === true ? emptinessUnsure(bProps[m], b) : null;
        if (unsure !== null) judged(at, m, unsure);
        else push(diff.additive, { kind: 'input-member-added', op, docPath: at, to: m, rule: 'R7' });
      }
      continue;
    }
    if (!aReq.has(m) && bReq.has(m)) {
      if (aApplies(m)) judged(at, m, 'required');
      else push(diff.breaking, { kind: 'input-required-added', op, docPath: at, from: m, to: m, rule: 'R4' });
    }
    else if (aReq.has(m) && !bReq.has(m)) {
      if (bApplies(m)) judged(at, m, 'required');
      else push(diff.additive, { kind: 'input-member-optional', op, docPath: at, from: m, to: m, rule: 'R7' });
    }
    if (namesA && namesB) {
      compareSchema(aProps[m], bProps[m], rel, a, b, sink, visited);
    }
  }
  const aAp = aEff === null || aEff.additionalProperties === undefined ? true : aEff.additionalProperties;
  const bAp = bEff.additionalProperties === undefined ? true : bEff.additionalProperties;
  if (schemasDiffer(aAp, bAp, a, b)) compareSchema(aAp, bAp, '/additionalProperties', a, b, sink, visited);
  if (aEff === null) return;
  // the rest of the input's own keywords (an applicator, a bound on its
  // members, a catch-all) validate the request as much as its members do,
  // and so do the siblings of a `$ref` the input is spelled as (the
  // members are read from what the `$ref` resolves to)
  compareUnmodeled(aEff, bEff, '', a, b, sink, visited, readsAnnotations(aBeside) || readsAnnotations(bBeside));
  compareConstraints(aEff, bEff, '', a, b, sink);
  if (canon(aBeside) !== canon(bBeside)) sink.unknown('$ref', '', aOp.input?.schema, bOp.input?.schema);
  else reportDivergence(schemaDivergence(aBeside, bBeside, '', a, b, new Map()), '$ref', sink);
}

/**
 * The keywords beside a schema's `$ref` (annotations aside), or `{}`.
 * @param {unknown} schema
 * @returns {Record<string, unknown>}
 */
function refSiblings(schema) {
  if (!isObject(schema) || typeof schema.$ref !== 'string') return {};
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$ref' && !ANNOTATIONS.has(key)));
}

/**
 * The binding members of R3, plus member locations and the whole-body
 * member — a member that moves (query → header, say) rewrites the wire
 * exactly like a moved path, so it classifies with the binding row.
 * @param {ContractDiff} diff
 * @param {CompiledOperation} aOp
 * @param {CompiledOperation} bOp
 */
function compareBinding(diff, aOp, bOp) {
  const op = aOp.id;
  const emit = (/** @type {string} */ member, /** @type {unknown} */ from, /** @type {unknown} */ to) =>
    push(diff.breaking, { kind: 'binding-changed', op, docPath: opPath(op) + '/http/' + member, from, to, rule: 'R3', note: member });
  if (aOp.kind !== bOp.kind) {
    push(diff.breaking, { kind: 'binding-changed', op, docPath: opPath(op) + '/kind', from: aOp.kind, to: bOp.kind, rule: 'R3', note: 'kind' });
  }
  if (aOp.http.method !== bOp.http.method) emit('method', aOp.http.method, bOp.http.method);
  const aShape = pathShape(aOp.http.template);
  const bShape = pathShape(bOp.http.template);
  if (aShape !== bShape) emit('path', aOp.http.path, bOp.http.path);
  if (aOp.http.status !== bOp.http.status) emit('status', aOp.http.status, bOp.http.status);
  if (aOp.http.media !== bOp.http.media) {
    // the binding matches media by type/subtype alone — case-insensitive,
    // parameters ignored — so a respelling moves the document, never what
    // a request must send
    if (bareMedia(aOp.http.media) === bareMedia(bOp.http.media)) {
      push(diff.neutral, { kind: 'media-respelled', op, docPath: opPath(op) + '/http/media', from: aOp.http.media, to: bOp.http.media, rule: 'R3' });
    }
    else emit('media', aOp.http.media, bOp.http.media);
  }
  if (aOp.http.opaque !== bOp.http.opaque) emit('media', aOp.http.opaque, bOp.http.opaque);
  if (aOp.http.body !== bOp.http.body) emit('body', aOp.http.body, bOp.http.body);
  for (const m of new Set([...Object.keys(aOp.http.in), ...Object.keys(bOp.http.in)])) {
    const from = Object.hasOwn(aOp.http.in, m) ? aOp.http.in[m] : undefined;
    const to = Object.hasOwn(bOp.http.in, m) ? bOp.http.in[m] : undefined;
    if (from !== undefined && to !== undefined && from !== to) {
      push(diff.breaking, {
        kind: 'binding-changed', op, docPath: opPath(op) + '/http/in/' + encodeJSONPointerSegment(m),
        from, to, rule: 'R3', note: `member '${m}' moved`,
      });
    }
  }
}

/**
 * Declared errors: codes and statuses by R10/R11; a changed `details`
 * schema is a construct the table does not model, so it reports (R15).
 * @param {ContractDiff} diff
 * @param {CompiledOperation} aOp
 * @param {CompiledOperation} bOp
 * @param {Side} a
 * @param {Side} b
 */
function compareErrors(diff, aOp, bOp, a, b) {
  const op = aOp.id;
  for (const code of new Set([...Object.keys(aOp.errors), ...Object.keys(bOp.errors)])) {
    const at = opPath(op) + '/errors/' + encodeJSONPointerSegment(code);
    const from = Object.hasOwn(aOp.errors, code) ? aOp.errors[code] : undefined;
    const to = Object.hasOwn(bOp.errors, code) ? bOp.errors[code] : undefined;
    if (from !== undefined && to === undefined) {
      push(diff.breaking, { kind: 'error-removed', op, docPath: at, from: code, rule: 'R10' });
      continue;
    }
    if (from === undefined && to !== undefined) {
      push(diff.additive, { kind: 'error-added', op, docPath: at, to: code, rule: 'R11' });
      continue;
    }
    if (from === undefined || to === undefined) continue;
    if (from.status !== to.status) {
      push(diff.breaking, { kind: 'error-status-changed', op, docPath: at + '/status', from: from.status, to: to.status, rule: 'R10' });
    }
    // equal text can still validate apart, through a `$ref` that resolves
    // to a changed schema: that reports where the two first differ
    const moved = canon(from.schema) !== canon(to.schema)
      ? { path: '', from: from.schema, to: to.schema }
      : schemaDivergence(from.schema, to.schema, '', a, b, new Map());
    if (moved !== null) {
      push(diff.unknown, {
        kind: 'error-schema-changed', op, docPath: at + '/schema' + moved.path, from: moved.from, to: moved.to,
        rule: 'R15', note: 'the rule table does not model error-schema evolution',
      });
    }
  }
}

/**
 * Policy: `idempotency` by R12, the client-observable rest by R13.
 * @param {ContractDiff} diff
 * @param {CompiledOperation} aOp
 * @param {CompiledOperation} bOp
 */
function comparePolicy(diff, aOp, bOp) {
  const op = aOp.id;
  const at = (/** @type {string} */ m) => opPath(op) + '/policy/' + m;
  const from = aOp.policy;
  const to = bOp.policy;
  if (from.idempotency !== to.idempotency) {
    // a client must now send a key it never sent (→ required); or a key an
    // old client still sends — and retries under, by policy or by hand — is
    // no longer read, so a retried lost answer runs the command twice (→ none)
    const kind = to.idempotency === 'required' ? 'idempotency-required'
      : to.idempotency === 'none' ? 'idempotency-dropped' : 'idempotency-relaxed';
    push(kind === 'idempotency-relaxed' ? diff.additive : diff.breaking, {
      kind, op, docPath: at('idempotency'), from: from.idempotency, to: to.idempotency, rule: 'R12',
    });
  }
  const neutral = /** @type {[string, unknown, unknown][]} */ ([
    ['task', from.task, to.task],
    ['retry', from.retry, to.retry],
    ['cache', from.cache, to.cache],
    ['revision', from.revision, to.revision],
  ]);
  for (const [member, before, after] of neutral) {
    if (canon(before) !== canon(after)) {
      push(diff.neutral, { kind: 'policy-changed', op, docPath: at(member), from: before, to: after, rule: 'R13' });
    }
  }
  // a stream's resume policy, heartbeat or patch bound is the stream's
  // behaviour, not its wire shape — neutral, but for one move: a slower
  // heartbeat breaks an older client, whose watchdog, armed from its own
  // contract, declares the stream lost at twice the interval it expects
  const beatBefore = from.stream === null ? null : from.stream.heartbeatMs;
  const beatAfter = to.stream === null ? null : to.stream.heartbeatMs;
  const slower = typeof beatBefore === 'number' && typeof beatAfter === 'number' && beatAfter > beatBefore;
  if (slower) {
    push(diff.breaking, {
      kind: 'heartbeat-slowed', op, docPath: at('stream') + '/heartbeatMs', from: beatBefore, to: beatAfter, rule: 'R13',
      note: 'an older client arms its watchdog from its own contract and reports the stream lost (JC2094) after twice the interval it expects',
    });
  }
  const rest = (/** @type {any} */ stream) => (stream === null || !slower ? stream : { ...stream, heartbeatMs: null });
  if (canon(rest(from.stream)) !== canon(rest(to.stream))) {
    push(diff.neutral, { kind: 'policy-changed', op, docPath: at('stream'), from: from.stream, to: to.stream, rule: 'R13' });
  }
  if ((aOp.doc ?? null) !== (bOp.doc ?? null)) {
    push(diff.neutral, { kind: 'doc-changed', op, docPath: opPath(op) + '/doc', from: aOp.doc, to: bOp.doc, rule: 'R13' });
  }
}

//#endregion

/**
 * @param {unknown} value
 * @returns {Contract}
 */
function asCompiled(value) {
  if (isCompiledContract(value)) return /** @type {Contract} */ (value);
  return compileContract(value); // a document; a bad one refuses with its own JC00xx
}

/**
 * Classify every change from contract `a` to contract `b` by the §13
 * rule table. Takes compiled contracts or raw documents (documents are
 * compiled, so a malformed one refuses with its compile error before any
 * comparison). Operations whose `policy.audience` is `server` on BOTH
 * sides are outside the compatibility surface and are skipped — unless
 * `options.audience` is `'all'`, an internal gate's choice, which runs
 * the same rules on them and marks each of their changes `audience:
 * 'server'`. An audience flip is R14; for public consumers it subsumes
 * the operation's other changes, and under `'all'` they are compared too,
 * each marked `audience: 'server'`.
 * @param {Contract | Record<string, unknown>} a - the contract consumers hold today
 * @param {Contract | Record<string, unknown>} b - the contract they would meet
 * @param {{ audience?: 'public' | 'all' }} [options] - a closed set (`JC1008`)
 * @returns {ContractDiff}
 * @example
 * const { breaking } = diffContracts(v1Doc, v2Doc);
 * if (breaking.length > 0) throw new Error(breaking.map((c) => `${c.rule} ${c.op}: ${c.kind}`).join('\n'));
 */
export function diffContracts(a, b, options = undefined) {
  const audience = diffAudience(options);
  const A = asCompiled(a);
  const B = asCompiled(b);
  /** @type {ContractDiff} */
  const diff = { breaking: [], additive: [], neutral: [], unknown: [] };
  /** @type {Side} */
  const sideA = side(A);
  /** @type {Side} */
  const sideB = side(B);

  for (const id of new Set([...A.ids, ...B.ids])) {
    const aOp = Object.hasOwn(A.operations, id) ? A.operations[id] : null;
    const bOp = Object.hasOwn(B.operations, id) ? B.operations[id] : null;
    const marks = CLASSES.map((name) => diff[name].length);
    const server = compareOperation(diff, id, aOp, bOp, sideA, sideB, audience);
    // under `audience: 'all'`, every change of a server operation says so
    if (server) markServerChanges(diff, marks);
  }
  return diff;
}

/**
 * One contract as a side of the walk: its document, the names declared
 * in it, and the drafts its schema objects are read under.
 * @param {Contract} contract
 * @returns {Side}
 */
function side(contract) {
  const anchors = collectSameDocumentAnchors(contract.doc);
  const scope = contractScope(contract);
  return { doc: contract.doc, anchors, places: readPlaces(contract, anchors, scope), scope };
}

/** The four classes, in the order a diff lists them. */
const CLASSES = /** @type {const} */ (['breaking', 'additive', 'neutral', 'unknown']);

/**
 * Label every change recorded since `marks` (each class's length when
 * the operation's comparison began) as a server operation's.
 * @param {any} diff @param {number[]} marks
 */
function markServerChanges(diff, marks) {
  CLASSES.forEach((name, i) => {
    for (let j = marks[i]; j < diff[name].length; j++) diff[name][j].audience = 'server';
  });
}

/**
 * The audience a diff reads: `'public'` by default (server-audience
 * operations are outside the compatibility surface and skipped), or
 * `'all'` for an internal gate, where the same rules run on them too.
 * @param {unknown} options
 * @returns {'public' | 'all'}
 */
function diffAudience(options) {
  if (options === undefined) return 'public';
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ContractHostError('JC1008', 'diffContracts: options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'audience') throw new ContractHostError('JC1008', `diffContracts: options has no member '${key}' (it reads audience)`);
  }
  const audience = /** @type {any} */ (options).audience;
  if (audience === undefined) return 'public';
  if (audience !== 'public' && audience !== 'all') {
    throw new ContractHostError('JC1008', "diffContracts: options.audience is 'public' or 'all'");
  }
  return audience;
}

/**
 * Classify one operation's changes into `diff`. Answers whether the
 * changes it recorded belong to a server-audience operation (only ever
 * true under `audience: 'all'`).
 * @param {ContractDiff} diff
 * @param {string} id
 * @param {CompiledOperation | null} aOp
 * @param {CompiledOperation | null} bOp
 * @param {Side} sideA
 * @param {Side} sideB
 * @param {'public' | 'all'} audience
 * @returns {boolean}
 */
function compareOperation(diff, id, aOp, bOp, sideA, sideB, audience) {
  const all = audience === 'all';
  if (aOp !== null && bOp === null) {
    if (all || aOp.policy.audience !== 'server') {
      push(diff.breaking, { kind: 'operation-removed', op: id, docPath: opPath(id), rule: 'R1' });
    }
    return aOp.policy.audience === 'server';
  }
  if (aOp === null && bOp !== null) {
    if (all || bOp.policy.audience !== 'server') {
      push(diff.additive, { kind: 'operation-added', op: id, docPath: opPath(id), rule: 'R2' });
    }
    return bOp.policy.audience === 'server';
  }
  if (aOp === null || bOp === null) return false;
  if (aOp.policy.audience !== bOp.policy.audience) {
    const narrowed = bOp.policy.audience === 'server';
    push(narrowed ? diff.breaking : diff.additive, {
      kind: narrowed ? 'audience-narrowed' : 'audience-widened',
      op: id, docPath: opPath(id) + '/policy/audience',
      from: aOp.policy.audience, to: bOp.policy.audience, rule: 'R14',
    });
    // for a public client the flip is the whole story; an internal gate
    // also sees what changed inside the operation its server callers used
    if (!all) return false;
    const marks = CLASSES.map((name) => diff[name].length);
    compareInside(diff, id, aOp, bOp, sideA, sideB);
    markServerChanges(diff, marks);
    return false;
  }
  if (aOp.policy.audience === 'server' && !all) return false; // invisible on both sides
  compareInside(diff, id, aOp, bOp, sideA, sideB);
  return aOp.policy.audience === 'server';
}

/**
 * One operation's binding, input, output, errors and policy, both sides present.
 * @param {ContractDiff} diff
 * @param {string} id
 * @param {CompiledOperation} aOp
 * @param {CompiledOperation} bOp
 * @param {Side} sideA
 * @param {Side} sideB
 */
function compareInside(diff, id, aOp, bOp, sideA, sideB) {
  compareBinding(diff, aOp, bOp);
  compareInput(diff, aOp, bOp, sideA, sideB);
  const outSink = schemaSink(diff, id, opPath(id) + '/output', 'output');
  compareSchema(aOp.output.schema, bOp.output.schema, '', sideA, sideB, outSink, new Map());
  compareErrors(diff, aOp, bOp, sideA, sideB);
  comparePolicy(diff, aOp, bOp);
}
