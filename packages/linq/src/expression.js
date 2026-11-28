//@ts-check
/**
 * @file Expression capture: a predicate or projection callback
 * receives a RECORDING PROXY, never a stringified function. Member
 * access records a path segment; a method call records an operator; the
 * output is a plain Jaren query expression (QUERY-FORMAT.md §§3–8) —
 * hand-readable JSON, nothing else.
 *
 * Capture is epoch-scoped: every proxy belongs to exactly one `capture`
 * call, and using one outside it (stored and replayed into a later
 * chain) is `JL0002` — a proxy that escaped would otherwise emit a
 * document that silently refers to the wrong binding. (`===` between
 * proxies is untrappable: a callback that answers it after reading a
 * member is `JL0109`, but an identity test of bare proxies reads nothing
 * and stays undetectable; the format doc says so.)
 *
 * Method names shadow member access: `u.eq` is the operator, never the
 * data member — reach a colliding member with `u.get('eq')`. A member read
 * off a method read without its call (`u.day.eq(v)`, written for a member
 * named `day`) is `JL0108` naming both spellings, at the read.
 *
 * A root whose items are an entity's rows carries the entity's RELATION
 * TABLE (QUERY-PEN §3, MODEL-FORMAT §10.1): a member access naming a
 * relation records a HOP and lowers, right here, to the correlated
 * phrase the engine and the store both run — `p.author.email` is
 * `{ $for: { r1: '$.User[*]' }, $where: { $eq: ['$r1.id', '$it.authorId'] },
 * $return: '$r1.email' }` — so the emitted document never carries a
 * relation name and never needs a dialect the oracle could not prove.
 */

import { LinqBuildError } from './errors.js';
import { GROUP_ITEMS } from './document.js';

/** The unwrap key: proxy → its internal record. */
const NODE = Symbol('jaren-linq-node');

/**
 * The internal record of an expression proxy, or `undefined` for any other
 * value. A proxy is an object — or a function, for a member named like an
 * array or a string method ({@link ARRAY_METHODS}, {@link STRING_METHODS}) —
 * so both are asked.
 * @param {any} value
 * @returns {any}
 */
function nodeOf(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? value[NODE] : undefined;
}

/** The key a callback's parameters argument answers — the chain's
 * parameters proxy, a pen's externals proxy — with its own coded refusal:
 * the argument NAMES values (`p.tenantId`) and is not one, so embedding it
 * must fail by name rather than as the `{}` its empty target would read. */
export const PARAMETERS = Symbol();

/** RFC 9535 shorthand member names travel as `.name`; everything else
 * goes through a bracketed, single-quoted selector. */
const SHORTHAND_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A bare binding variable (`$it`, `$it2`, `$r1`): the one subject a
 * hop correlates with directly; a fanned path is bound first. */
const BARE_VAR_RE = /^\$[A-Za-z_][A-Za-z0-9_]*$/;

let epochCounter = 0;

/**
 * The captures in progress, innermost last. A proxy is LIVE while its
 * capture is on this stack and CURRENT only at the top: a nested
 * capture (a chain built and run inside another callback) leaves the
 * enclosing proxies usable once it returns, while a proxy of the
 * enclosing capture used INSIDE the nested one is refused by name —
 * the inner document would rebind `$it`, so the outer reference would
 * silently point at the wrong item.
 * @type {number[]}
 */
const captureStack = [];
/** Each capture's own fold setting, beside its epoch on `captureStack`:
 * what a value a pen lowers INSIDE the capture (an `op()` operand, a
 * `when()` branch) folds by, so it is spelled as the capture spells its
 * own result. @type {boolean[]} */
const foldStack = [];
/** Each capture's kind, beside its epoch: `'action'` for an action
 * document (the app pen), `null` for every other capture. A pen value
 * that only an action can carry (a `when()` transition) asks it.
 * @type {(string | null)[]} */
const kindStack = [];
/** Each capture's record of the parameters an `in()` reads whole as its
 * list, beside its epoch — `null` where nothing runs the capture. The
 * chain checks those bindings when it runs ({@link requireListBindings}).
 * @type {(string[] | null)[]} */
const listStack = [];
/** Whether each capture's callback has read its arguments, beside its
 * epoch ({@link noteRead}): a callback that read them and then answered
 * a plain JavaScript boolean compared or tested a proxy, which no proxy
 * can trap, so the capture refuses the constant rather than write it.
 * @type {boolean[]} */
const readStack = [];

/**
 * Record that a capture's callback read one of its arguments: a
 * string-keyed read of a value proxy (a member, or a method about to be
 * called), of the parameters proxy, of a pen's externals proxy or of a
 * forms rule's context — `e.root === null` reads no member of a value, so
 * those proxies record their own reads. Destructuring a parameter reads
 * it. Every proxy records into the capture it was made in — a pen's own
 * argument proxies take theirs from {@link captureEpoch} — so a read of a
 * proxy whose capture has ended records nothing, and neither does a
 * Symbol-keyed read: those are the machinery's (`NODE`, `PARAMETERS`,
 * `Symbol.toPrimitive`).
 * @param {number} epoch - the capture the read proxy belongs to
 */
export function noteRead(epoch) {
  const at = captureStack.indexOf(epoch);
  if (at !== -1) readStack[at] = true;
}

/**
 * The innermost capture's epoch, `0` outside every capture: the capture a
 * proxy a pen builds inside its callback (an externals proxy, a forms
 * rule's context) belongs to, for {@link noteRead}.
 * @returns {number}
 */
export function captureEpoch() {
  return captureStack.length === 0 ? 0 : captureStack[captureStack.length - 1];
}

/**
 * Whether the innermost capture folds a pure data tree into one `$const`
 * — the default outside any capture, where nothing is lowered anyway.
 * @returns {boolean}
 */
export function captureFold() {
  return foldStack.length === 0 ? true : foldStack[foldStack.length - 1];
}

/**
 * The innermost capture's kind — `'action'` inside an action document's
 * capture — or `null` inside any other capture and outside every one.
 * @returns {string | null}
 */
export function captureKind() {
  return kindStack.length === 0 ? null : kindStack[kindStack.length - 1];
}

/**
 * Whether any capture is in progress.
 * @returns {boolean}
 */
export function inCapture() {
  return captureStack.length > 0;
}

/** @param {any} record */
function assertLive(record) {
  if (record.epoch === captureStack[captureStack.length - 1]) return;
  if (captureStack.includes(record.epoch)) {
    throw new LinqBuildError('JL0002',
      'an expression proxy of an enclosing capture was used inside a nested capture — '
      + 'a correlated subquery cannot be spelled this way (the inner document rebinds the '
      + 'item); compute the inner query first and use its result');
  }
  throw new LinqBuildError('JL0002',
    'an expression proxy escaped its capture callback; expressions cannot be stored and replayed across operators');
}

/**
 * A member name as an RFC 9535 bracketed name selector. Backslashes and
 * quotes are escaped, and so are the control characters the grammar
 * forbids unescaped (U+0000–U+001F): without this a key holding a tab
 * emitted a path the engine refused at RUN time (`JQ0004`), while
 * `get()` is documented as the way to reach any key at all.
 * @param {string} name
 * @returns {string}
 */
function bracketName(name) {
  let escaped = '';
  for (const c of name) {
    const code = c.charCodeAt(0);
    if (c === '\\') escaped += '\\\\';
    else if (c === "'") escaped += "\\'";
    else if (code >= 0x20) escaped += c;
    else if (c === '\b') escaped += '\\b';
    else if (c === '\f') escaped += '\\f';
    else if (c === '\n') escaped += '\\n';
    else if (c === '\r') escaped += '\\r';
    else if (c === '\t') escaped += '\\t';
    else escaped += '\\u' + code.toString(16).padStart(4, '0');
  }
  return `['${escaped}']`;
}

/** The control characters {@link bracketName} spells as short escapes. */
const SHORT_ESCAPES = { __proto__: null, b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * The member name the inside of a bracketed name selector stands for:
 * the inverse of {@link bracketName}, so a name round-trips through the
 * path the capture writes (`\n` is a newline, `\u0001` is U+0001, any
 * other escaped character stands for itself).
 * @param {string} escaped - the text between the selector's quotes
 * @returns {string}
 */
export function unbracketName(escaped) {
  return escaped.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g,
    (_, hex, ch) => (hex === undefined ? SHORT_ESCAPES[ch] ?? ch : String.fromCharCode(Number.parseInt(hex, 16))));
}

/**
 * One member step on a path: the shorthand for an identifier, the
 * bracketed selector for anything else.
 * @param {string} name
 * @returns {string}
 */
export function memberSegment(name) {
  return SHORTHAND_RE.test(name) ? `.${name}` : bracketName(name);
}

/**
 * Embed a literal string as a query expression: plain strings are
 * literals by Rule 2, and a string starting `$` needs the `$$` escape
 * so it stays data.
 * @param {string} s
 */
function embedString(s) {
  return s.charCodeAt(0) === 0x24 ? '$' + s : s;
}

/**
 * The `JL0005` for a value no document can carry, every one of them
 * worded from the same opening.
 * @param {string} what - the value, and why it cannot embed
 * @returns {LinqBuildError}
 */
const cannotEmbed = (what) => new LinqBuildError('JL0005', `a captured expression cannot embed ${what}`);

/**
 * The containers on the current descent of {@link isPlainJson} and of
 * {@link toExpression}, one set each: a container met again on its OWN
 * descent holds itself, which no JSON tree spells, and walking it would
 * run until the stack does. A subtree two members share is met on two
 * descents, and is fine.
 */
const PLAIN_DESCENT = new Set();
const EMBEDDING = new Set();

/**
 * `embed()`, with `container` on the {@link toExpression} descent.
 * @template T
 * @param {object} container
 * @param {() => T} embed
 * @returns {T}
 */
function descending(container, embed) {
  EMBEDDING.add(container);
  try {
    return embed();
  }
  finally {
    EMBEDDING.delete(container);
  }
}

/**
 * True when `value` is a plain JSON tree (no proxies) that can embed
 * verbatim.
 *
 * "Plain JSON" is checked, not assumed. Walking `Object.keys` alone
 * accepted every value whose own enumerable keys happen to be JSON —
 * which a `Date`, a `Map`, a `RegExp`, a `Set` and every class instance
 * satisfy vacuously, because `Object.keys` reports nothing for them. Each
 * one then embedded as `{}` and the query filtered on an empty object.
 * The numeric domain matters just as much: `NaN` and `±Infinity` are not
 * JSON numbers, and `-0` is a legal number that shares JSON text with
 * `0` while dividing to the opposite infinity. So the prototype is
 * required to be plain and the numeric domain is required to be finite,
 * and a captured constant outside that boundary is refused at capture —
 * where the caller can see which value it was. An array must be dense:
 * `every` skips a hole, and JSON has none to carry. A value that holds
 * itself is no tree, and not plain either.
 * @param {any} value
 */
export function isPlainJson(value) {
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return true;
  if (type === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (type !== 'object') return false; // undefined, function, symbol, bigint
  if (value[NODE] !== undefined || value[PARAMETERS] !== undefined) return false;
  if (PLAIN_DESCENT.has(value)) return false;
  const proto = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (array ? proto !== Array.prototype || holeIn(value) >= 0 : proto !== Object.prototype && proto !== null) {
    return false;
  }
  PLAIN_DESCENT.add(value);
  try {
    if (array) return value.every(isPlainJson);
    for (const key of Object.keys(value)) {
      if (!isPlainJson(value[key])) return false;
    }
    return true;
  }
  finally {
    PLAIN_DESCENT.delete(value);
  }
}

/**
 * The index of an array's first hole, or -1 when it is dense. Looked for
 * by index, because `every` and `map` step over a hole as if it were not
 * there — `map` even keeps it in the array it answers.
 * @param {readonly any[]} array
 * @returns {number}
 */
function holeIn(array) {
  for (let i = 0; i < array.length; i++) {
    if (!(i in array)) return i;
  }
  return -1;
}

/**
 * The array, when it is dense; `JL0005` naming its first hole otherwise.
 * Embedded, a hole would read as `null` in a `$const` and reach the
 * engine as `undefined` from a constructor or an `in()` list — a refusal
 * at RUN time rather than here.
 * @template T
 * @param {T[]} array
 * @returns {T[]}
 */
function requireDense(array) {
  const hole = holeIn(array);
  if (hole < 0) return array;
  throw cannotEmbed(`a sparse array — index ${hole} is a hole, which JSON cannot carry; write null there`);
}

/**
 * Refuse a parameter value that is not query data. A binding travels
 * into a document as an external, and later into a provider as a bound
 * SQL parameter, so a `Date`, `Map`, `NaN` or `-0` here would compare
 * against nothing and answer `[]` with no error anywhere. One check for
 * both surfaces, one message. The value it answers is the binding's own: a
 * container is copied, so writing into the caller's object afterwards can
 * neither change a bound sequence nor smuggle a non-JSON value past this check.
 * @param {string} name
 * @param {any} value
 * @returns {any}
 */
export function requireJsonBinding(name, value) {
  if (isPlainJson(value)) {
    return value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
  }
  const hole = Array.isArray(value) ? holeIn(value) : -1;
  const what = hole >= 0 ? `a sparse array (index ${hole} is a hole)`
    : value !== null && typeof value === 'object'
      ? `a ${value.constructor?.name ?? 'non-plain'} instance`
      : typeof value === 'number' ? (Object.is(value, -0) ? '-0' : String(value))
        : `a ${typeof value}`;
  throw new LinqBuildError('JL0004',
    `parameter '${name}' is bound to ${what}, which is not query data — convert it first (a Date `
    + 'to its ISO string or epoch number, a Map to an object, NaN or -0 to a number, a hole to null)');
}

/**
 * Refuse to run a chain whose `in()` reads a parameter WHOLE as its list
 * (`x.in(p.ids)`, `x.in(p.ids.all())`) while that parameter is bound to
 * anything but an array. The list is every item of the binding, so a
 * scalar would match nothing and an object its member values — both
 * silently. Checked when the chain runs, because a `params()` after the
 * capture may rebind the name; a member path below a parameter
 * (`p.cfg.ids`) is the binding's own shape and is not checked.
 * @param {Iterable<string>} names - the parameters read as whole lists
 * @param {ReadonlyMap<string, any>} params - the bindings
 */
export function requireListBindings(names, params) {
  for (const name of names) {
    const value = params.get(name);
    if (!Array.isArray(value)) {
      throw new LinqBuildError('JL0004',
        `parameter '${name}' is the list an in() reads, so its binding must be an array, got `
        + `${value === null ? 'null' : typeof value === 'object' ? 'an object' : `a ${typeof value}`}`
        + ` — bind one value as [value]`);
    }
  }
}

/**
 * Turn a captured callback result — a proxy, a literal, or a plain
 * object/array tree containing proxies — into a query expression.
 * Objects without `$`-prefixed keys become Rule 1 constructors; a
 * `$`-keyed data object embeds through `$map` so it stays a
 * constructor rather than colliding with the operator vocabulary;
 * pure data trees embed as `$const` — unless `fold` is false, when
 * they are spelled as constructor trees too (a stylesheet body writes
 * its output the way the format's own examples do: `{ "level":
 * "unknown" }`, not `{ "$const": … }` — the same value, the published
 * spelling).
 * @param {any} value
 * @param {boolean} [fold] - whether a pure data tree folds into one `$const`
 * @returns {any} a query expression (plain JSON)
 */
export function toExpression(value, fold = true) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string') return embedString(value);
  if (t === 'boolean') return value;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw cannotEmbed(`${String(value)} — the query data model is `
        + 'JSON, which has no NaN or Infinity, and lenient serialization would fold it '
        + 'into null');
    }
    if (Object.is(value, -0)) {
      throw cannotEmbed('-0 — it shares its JSON text with 0 while '
        + 'dividing to the opposite infinity, so a document holding it cannot be '
        + 'keyed, stored or compared faithfully; use 0, or negate at query time');
    }
    return value;
  }
  const record = nodeOf(value);
  if (record !== undefined) {
    assertLive(record);
    return record.doc;
  }
  if (t === 'object') {
    // a parameters argument names values and is not one: its own refusal
    value[PARAMETERS]?.();
    if (EMBEDDING.has(value)) {
      throw cannotEmbed('a cyclic value — it holds itself, and a query document is a JSON tree; '
        + 'embed the part the query reads');
    }
    if (fold && isPlainJson(value)) {
      // verbatim data: cheaper and clearer than a constructor tree. A copy,
      // because the document owns its constants: a caller who writes into
      // the object afterwards must not rewrite a query already built. The
      // value just passed `isPlainJson`, so the text round trip is exact
      // (an own `__proto__` member survives it as a member) and adds no
      // module to a bundle that only captures
      return { $const: JSON.parse(JSON.stringify(value)) };
    }
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (proto !== Array.prototype) {
        throw cannotEmbed('an Array subclass instance — its behaviour is not expressible as query data');
      }
      return descending(value, () => requireDense(value).map((v) => toExpression(v, fold)));
    }
    if (proto !== Object.prototype && proto !== null) {
      // a Date, Map, Set, RegExp or class instance: `Object.keys` reports
      // nothing for it, so embedding it verbatim produced `{}` and the
      // query silently compared against an empty object
      throw cannotEmbed(`a ${value.constructor?.name ?? 'non-plain'} `
        + 'instance — it carries no own enumerable members, so it would embed as {}. '
        + 'Convert it to query data first (a Date to its ISO string or epoch number, a '
        + 'Map to an object), or bind it through params().');
    }
    const keys = Object.keys(value);
    if (keys.some((k) => k.charCodeAt(0) === 0x24)) {
      return descending(value, () => ({ $map: keys.map((k) => [embedString(k), toExpression(value[k], fold)]) }));
    }
    return descending(value, () => {
      const out = {};
      // an own `__proto__` member is DATA here; plain assignment would set
      // the builder's prototype and drop the member
      for (const key of keys) {
        Object.defineProperty(out, key, {
          value: toExpression(value[key], fold),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return out;
    });
  }
  // `typeof undefined` IS 'undefined', so the two arms of the article
  // are what differ here — not the noun
  throw cannotEmbed(`${t === 'undefined' ? 'an' : 'a'} ${t} value`);
}

/** Binary operator helper. @param {string} op */
const binary = (op) => function (/** @type {any} */ record, /** @type {any} */ operand) {
  return makeExpr({ [op]: [record.doc, toExpression(operand)] }, record.epoch, false);
};

/**
 * An associative logic operator: chaining it (`a.or(b).or(c)`) extends
 * ONE argument list instead of nesting a level per call, so a
 * thousand-term chain is one flat `$or` rather than a thousand-deep
 * document. The flat call means exactly what the nest does.
 * @param {'$and' | '$or'} op
 */
const associative = (op) => function (/** @type {any} */ record, /** @type {any} */ operand) {
  const doc = record.doc;
  const items = doc !== null && typeof doc === 'object' && !Array.isArray(doc)
    && Object.keys(doc).length === 1 && Array.isArray(doc[op]) ? doc[op] : [doc];
  return makeExpr({ [op]: [...items, toExpression(operand)] }, record.epoch, false);
};

/**
 * Membership: `x.in(values)` is `$eq` against the sequence of `values` —
 * a general comparison, true when the member equals ANY of them. (`.eq`
 * with an array compares against that one array VALUE, which only an
 * array-valued member can equal.) The values are scalars: a list of
 * objects or arrays is a comparison nothing but a whole member could
 * satisfy, and is refused (`JL0005`). A PATH to a list — a declared
 * parameter (`x.in(p.ids)`) or an array member (`x.in(it.tags)`) — is
 * every item of it (`$ids[*]`), so a list bound at run time is one value
 * however long it is. A path that already fans anywhere along it
 * (`it.tags.all()`, `$it.tags[*]`; `it.items.all().sku`,
 * `$it.items[*].sku`) is a sequence of those items, and is the list as
 * it stands — fanning it again would fan each item. Whether it fans is
 * the record's own `fanned` mark, never a scan of the path text: a
 * member NAMED `a[*]` is one bracketed step that fans nothing. A member
 * of a relation target is a list by the same rule: `p.author.tags` is
 * every element (the phrase returning `$r1.tags[*]`), and a hop fanned
 * anywhere along it (`p.author.tags.all()`, `u.posts.all().label`) is
 * its phrase as it stands; the relation itself is rows, not a list. An
 * integer index off a relation keeps that rule ({@link indexedOf}):
 * `u.posts.at(0).tags` is every element of the first related row's
 * `tags`, as `it.items.at(0).tags` is `$it.items[0].tags[*]`. A
 * parameter read whole as the list is recorded for the capture's runner,
 * which requires its binding to be an array ({@link requireListBindings}).
 * @param {any} record @param {any} values
 */
function membership(record, values) {
  const list = nodeOf(values);
  if (list !== undefined) {
    assertLive(list);
    const hop = list.indexed === undefined ? list.hop : indexedHop(list.indexed);
    if (hop !== undefined ? !readsMember(hop) : list.seq === undefined && !list.pathable) {
      throw new LinqBuildError('JL0005',
        'in() takes an array of values or a PATH to one (a parameter p.ids, a member it.tags); '
        + 'it cannot follow an operator result or a relation');
    }
    if (list.param !== undefined) listStack[listStack.length - 1]?.push(list.param);
    // an unfanned path or hop member is every element; a fanned one is its sequence
    const items = hop !== undefined ? hopDocument(hop.chain, hop.fan ? hop.ret : `${hop.ret}[*]`)
      : list.seq ?? (list.fanned ? list.doc : `${list.doc}[*]`);
    return makeExpr({ $eq: [record.doc, items] }, record.epoch, false);
  }
  if (!Array.isArray(values)) {
    throw new LinqBuildError('JL0005',
      'in() takes an array of values — x.in([a, b, c]) — or a path to one: x.in(p.ids)');
  }
  const items = requireDense(values).map((value) => {
    if (value !== null && typeof value === 'object' && nodeOf(value) === undefined) {
      throw new LinqBuildError('JL0005',
        'in() takes scalar values — a string, a number, a boolean or null, or a captured one');
    }
    return toExpression(value);
  });
  return makeExpr({ $eq: [record.doc, { $seq: items }] }, record.epoch, false);
}

/** Unary operator helper. @param {string} op */
const unary = (op) => function (/** @type {any} */ record) {
  return makeExpr({ [op]: record.doc }, record.epoch, false);
};

/**
 * A unary operator that ranges over ITEMS: on a root that stands for
 * an array value with a fanned twin (`groupJoin`'s group is bound as an
 * array so `at`/`all`/member position work, and its aggregates count
 * the members, not the array), the operator applies to the fanned
 * path; elsewhere it is `unary`. The operator reads no argument, so one
 * that is passed is refused: `g.items.sum((r) => r.score)` would
 * otherwise aggregate the rows themselves and `g.items.count(pred)`
 * would count them all, the predicate never read.
 * @param {string} op
 * @param {string} name - the method's spelling, for the refusal
 */
const fanned = (op, name) => function (/** @type {any} */ record, /** @type {any[]} */ ...args) {
  // an `undefined` is a caller forwarding an optional argument it did not receive
  if (args.some((arg) => arg !== undefined)) {
    throw new LinqBuildError('JL0005',
      `${name}() takes no argument — it reads none, so the one passed would be ignored; `
      + `to aggregate a member of each row fan the rows first: .all().<member>.${name}()`);
  }
  return makeExpr({ [op]: record.seq ?? record.doc }, record.epoch, false);
};

/**
 * `$date-add` / `$date-sub`: `[date, duration]` or `[date, amount, unit]`;
 * `$date-format`'s `[date, pattern]`.
 * @param {any} record
 * @param {any} amount - an ISO 8601 duration, or a number of units
 * @param {any} [unit] - the calendar unit, when `amount` is a number
 * @returns {any[]}
 */
function shiftArgs(record, amount, unit) {
  return unit === undefined
    ? [record.doc, toExpression(amount)]
    : [record.doc, toExpression(amount), toExpression(unit)];
}

/**
 * A §8.16 spec: captured data, embedded verbatim.
 *
 * These are the one place this surface hands the compiler something it
 * must NOT evaluate — a width, an aggregate, a fill policy and a row
 * selector are read once when the query compiles, which is what makes
 * them checkable at all. `toExpression` would turn `{ every: 'PT1H' }`
 * into a map constructor and `{ at: '$.on' }` into a path; the spec is
 * therefore embedded as it was written, and every rule about what it may
 * contain stays where it already is, in the query compiler (`JQ0003`).
 *
 * @param {any} spec
 * @param {string} method - for the message
 * @returns {any} the spec, verbatim
 */
function literalSpec(spec, method) {
  if (!isPlainJson(spec) || spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new LinqBuildError('JL0005',
      `${method}() takes a plain literal spec object, not an expression or captured value`);
  }
  return spec;
}

/**
 * The operator methods, name → builder(record, ...args). One table so
 * the mapping in QUERY-PEN.md §4 has exactly one code counterpart.
 * Null prototype: `constructor`/`toString` must read as member access,
 * never as inherited "methods". Every builder factory call is marked
 * pure, so a bundle that never captures — one that only asks
 * {@link isExpression} — drops the table and the machinery behind it.
 */
const METHODS = {
  __proto__: null,
  // §8.4 comparisons
  eq: /* @__PURE__ */ binary('$eq'), ne: /* @__PURE__ */ binary('$ne'),
  lt: /* @__PURE__ */ binary('$lt'), le: /* @__PURE__ */ binary('$le'),
  gt: /* @__PURE__ */ binary('$gt'), ge: /* @__PURE__ */ binary('$ge'),
  // §8.6 logic
  and: /* @__PURE__ */ associative('$and'), or: /* @__PURE__ */ associative('$or'),
  not: /* @__PURE__ */ unary('$not'),
  // §8.4 membership: `$eq` against a sequence of scalars
  in: membership,
  // §8.5 arithmetic
  add: /* @__PURE__ */ binary('$add'), sub: /* @__PURE__ */ binary('$sub'),
  mul: /* @__PURE__ */ binary('$mul'), div: /* @__PURE__ */ binary('$div'),
  idiv: /* @__PURE__ */ binary('$idiv'), mod: /* @__PURE__ */ binary('$mod'),
  neg: /* @__PURE__ */ unary('$neg'),
  // §8.2 existence
  exists: /* @__PURE__ */ fanned('$exists', 'exists'), isEmpty: /* @__PURE__ */ fanned('$empty', 'isEmpty'),
  // §8.7 strings
  startsWith: /* @__PURE__ */ binary('$starts-with'), endsWith: /* @__PURE__ */ binary('$ends-with'),
  contains: /* @__PURE__ */ binary('$contains'), matches: /* @__PURE__ */ binary('$match'),
  lexical(record, provider, spec = {}) {
    if (typeof provider !== 'string' || !provider) throw new LinqBuildError('JL0005', 'Lexical name');
    return makeExpr({ $lexical: [provider, record.doc, literalSpec(spec, 'lexical')] }, record.epoch, false);
  },
  upper: /* @__PURE__ */ unary('$upper'), lower: /* @__PURE__ */ unary('$lower'),
  length: /* @__PURE__ */ unary('$string-length'),
  concat: /* @__PURE__ */ binary('$concat'),
  substring(record, start, len) {
    const args = len === undefined
      ? [record.doc, toExpression(start)]
      : [record.doc, toExpression(start), toExpression(len)];
    return makeExpr({ $substring: args }, record.epoch, false);
  },
  replace(record, pattern, replacement) {
    return makeExpr(
      { $replace: [record.doc, toExpression(pattern), toExpression(replacement)] },
      record.epoch, false);
  },
  // §8.8 aggregates as EXPRESSIONS (a group inside a projection:
  // `(u, g) => ({ n: g.count() })`)
  count: /* @__PURE__ */ fanned('$count', 'count'), sum: /* @__PURE__ */ fanned('$sum', 'sum'),
  avg: /* @__PURE__ */ fanned('$avg', 'avg'), min: /* @__PURE__ */ fanned('$min', 'min'),
  max: /* @__PURE__ */ fanned('$max', 'max'),
  // §8.13 dates — the whole family, not a corner of it. A date in this
  // suite is an RFC 3339 STRING, so every one of these is an ordinary
  // string operator with a calendar's worth of rules behind it, and
  // every one lowers to the operator of the same name: there is no
  // LINQ-only date semantics to learn and nothing here a hand-written
  // document could not have said.
  //
  // `dateFormat` rather than `format`, and `dateAdd`/`dateSub` rather
  // than `add`/`sub`, because `add` is already `$add` on this surface —
  // the same reason §8.14 spells `geoArea`. Where no method name is
  // taken, the operator's own name is used unprefixed (`week`,
  // `quarter`, `startOf`).
  year: /* @__PURE__ */ unary('$year'), month: /* @__PURE__ */ unary('$month'),
  day: /* @__PURE__ */ unary('$day'), hours: /* @__PURE__ */ unary('$hours'),
  minutes: /* @__PURE__ */ unary('$minutes'), seconds: /* @__PURE__ */ unary('$seconds'),
  offset: /* @__PURE__ */ unary('$offset'), epoch: /* @__PURE__ */ unary('$epoch'),
  datetime: /* @__PURE__ */ unary('$datetime'),
  week: /* @__PURE__ */ unary('$week'), weekYear: /* @__PURE__ */ unary('$week-year'),
  quarter: /* @__PURE__ */ unary('$quarter'), weekday: /* @__PURE__ */ unary('$weekday'),
  isDate: /* @__PURE__ */ unary('$is-date'), isTime: /* @__PURE__ */ unary('$is-time'),
  isDatetime: /* @__PURE__ */ unary('$is-datetime'), isDuration: /* @__PURE__ */ unary('$is-duration'),
  startOf: /* @__PURE__ */ binary('$start-of'), endOf: /* @__PURE__ */ binary('$end-of'),
  // a zone writes the instant on that zone's wall clock: a literal name,
  // `UTC` needing nothing and any other the compilation's zoneProvider
  dateFormat(record, pattern, zone) {
    const args = shiftArgs(record, pattern);
    // the zone is data the query captures verbatim: never `$`-escaped
    if (zone !== undefined)
      args.push(zone);
    return makeExpr({ '$date-format': args }, record.epoch, false);
  },
  dateAdd(record, amount, unit) {
    return makeExpr({ '$date-add': shiftArgs(record, amount, unit) }, record.epoch, false);
  },
  dateSub(record, amount, unit) {
    return makeExpr({ '$date-sub': shiftArgs(record, amount, unit) }, record.epoch, false);
  },
  dateDiff(record, to, unit) {
    return makeExpr(
      { '$date-diff': [record.doc, toExpression(to), toExpression(unit)] },
      record.epoch, false);
  },
  // §8.16 time series. The three sequence-valued operators take a
  // VERBATIM spec literal, so the argument is embedded with `$const`'s
  // discipline - it is captured data, never an expression - and the
  // compiler owns every rule about what it may say.
  overlaps: /* @__PURE__ */ binary('$overlaps'),
  // a calendar value (`@jarenjs/core/calendar`): the instant a utc or zoned
  // value names, a zoned one under the policy captured verbatim, and the
  // one spelling of a floating or zoned value's wall clock
  instantOf(record, policy) {
    const args = [record.doc];
    if (policy !== undefined)
      args.push(policy);
    return makeExpr({ $instant: args }, record.epoch, false);
  },
  wallClock: /* @__PURE__ */ unary('$wall'),
  timeBucket(record, every, origin, context) {
    const args = [record.doc, toExpression(every)];
    if (origin !== undefined || context !== undefined)
      args.push(origin === undefined ? null : toExpression(origin));
    if (context !== undefined)
      args.push(literalSpec(context, 'timeBucket'));
    return makeExpr({ '$time-bucket': args }, record.epoch, false);
  },
  resample(record, spec) {
    return makeExpr({ $resample: [record.doc, literalSpec(spec, 'resample')] },
      record.epoch, false);
  },
  rolling(record, spec) {
    return makeExpr({ $rolling: [record.doc, literalSpec(spec, 'rolling')] },
      record.epoch, false);
  },
  asof(record, right, spec) {
    const args = [record.doc, toExpression(right)];
    if (spec !== undefined)
      args.push(literalSpec(spec, 'asof'));
    return makeExpr({ $asof: args }, record.epoch, false);
  },
  // §8.14 spatial. `geoArea`/`geoLength` rather than `area`/`length`:
  // `length` is already `$string-length` on this surface and renaming a
  // shipped method for symmetry is a breaking change for a cosmetic
  // gain, while a bare `area()` on an arbitrary expression reads as
  // arithmetic. The prefix names the family the way `geoParse`/`geoText`
  // do, and it is the same reason `$length` and `$string-length` are two
  // operators in the first place.
  bbox: /* @__PURE__ */ unary('$bbox'), geoArea: /* @__PURE__ */ unary('$area'),
  geoLength: /* @__PURE__ */ unary('$length'), centroid: /* @__PURE__ */ unary('$centroid'),
  distance: /* @__PURE__ */ binary('$distance'), within: /* @__PURE__ */ binary('$within'),
  bboxIntersects: /* @__PURE__ */ binary('$bbox-intersects'),
  geoParse: /* @__PURE__ */ unary('$geo-parse'), geoText: /* @__PURE__ */ unary('$geo-text'),
  geohashBounds: /* @__PURE__ */ unary('$geohash-bounds'),
  geohashNeighbours: /* @__PURE__ */ unary('$geohash-neighbours'),
  geoSimplify: /* @__PURE__ */ binary('$geo-simplify'),
  // §8.15 vectors. One method for one operator: the metric is cosine
  // and there is no distance spelling to choose between. A member
  // literally named `similarity` is read with `get('similarity')`, the
  // same escape every method name needs.
  similarity: /* @__PURE__ */ binary('$similarity'),
  geohash(record, precision) {
    const args = precision === undefined
      ? record.doc
      : [record.doc, toExpression(precision)];
    return makeExpr({ $geohash: args }, record.epoch, false);
  },
  // path navigation. An integer index beyond ±(2^53 − 1) names no element
  // of any array, and the path text cannot spell it (`[1e+21]`, an index
  // outside the interoperable range): refused here, not at run time
  at(record, index) {
    if (Number.isInteger(index) && !Number.isSafeInteger(index)) {
      throw new LinqBuildError('JL0005', `at() takes a safe integer index, got ${index}`);
    }
    if (record.pathable && Number.isInteger(index)) {
      return makeExpr(`${record.doc}[${index}]`, record.epoch, true, { fanned: record.fanned });
    }
    const doc = { $get: [record.doc, toExpression(index)] };
    return makeExpr(doc, record.epoch, false,
      Number.isInteger(index) ? { indexed: indexedOf(record, doc, `[${index}]`) } : undefined);
  },
  all(record) {
    // a hop's related rows, fanned: the phrase itself, a sequence; an
    // array MEMBER of a hop's target fans as a path member does, the
    // phrase returning `$r1.tags[*]`; a value indexed off a relation
    // fans as its hop
    const hop = record.indexed === undefined ? record.hop : indexedHop(record.indexed);
    if (hop !== undefined) {
      return makeHop(readsMember(hop) ? { ...hop, ret: `${hop.ret}[*]`, fan: true } : { ...hop, fan: true },
        record.epoch, record.nav);
    }
    // a bound array's fan carries the array's navigation (a group-join's
    // group holds the inner rows; a hop off them binds each row first)
    if (record.seq !== undefined) return makeExpr(record.seq, record.epoch, true, { nav: record.nav, fanned: true });
    if (!record.pathable) {
      throw new LinqBuildError('JL0005',
        "all() fans out a PATH ('$it.tags[*]'); it cannot follow an operator result");
    }
    // a parameter's fan is still the parameter, read whole as a list
    return makeExpr(`${record.doc}[*]`, record.epoch, true, { fanned: true, param: record.param });
  },
  get(record, name) {
    if (typeof name === 'string') {
      // a relation name hops through get() as it does through member
      // access — the escape reaches a relation that collides with a
      // method name (`get('count')`), not a stored member of that name
      if (navigates(record, name)) return startHop(record, name);
      if (record.hop !== undefined) return extendHop(record, bracketName(name));
      if (record.pathable) return pathStep(record, name, bracketName(name));
    }
    return makeExpr({ $get: [record.doc, toExpression(name)] }, record.epoch, false,
      typeof name === 'string' ? { indexed: stepIndexed(record.indexed, bracketName(name)) } : undefined);
  },
};

//#region relation hops

/**
 * The root spelling of an entity array in a multi-entity document —
 * MODEL-FORMAT §10.1's `$.<Entity>[*]`, the one spelling the store's
 * planner reads. Spelled here, never imported.
 * @param {string} name
 */
const entityRootOf = (name) => `$.${name}[*]`;

/**
 * Whether a member name on this record is a relation of the entity
 * whose rows the record stands for: the record carries a relation
 * table (a binding root, or a hop's target at its root) and the table
 * names the member. A group-join's group carries its table for its FAN
 * only — the group itself is an array, not a row.
 * @param {any} record
 * @param {string} name
 */
function navigates(record, name) {
  return record.nav !== undefined && !record.navOnFan
    && Object.hasOwn(record.nav.table, name);
}

/**
 * The relation entry a hop may lower from, or the coded refusal: a
 * many-to-many member lowers through its join table's root and needs the
 * entry to name the join row's columns, and a foreign-key relation needs its key column and the
 * single key it references (a composite key would need a tuple equality
 * the vocabulary does not spell).
 * @param {any} relation
 * @param {string} member
 */
function checkRelation(relation, member) {
  if (relation === null || typeof relation !== 'object' || typeof relation.to !== 'string') {
    throw new LinqBuildError('JL0105',
      `the relation table names '${member}' but its entry is not a relation record `
      + '({ to, kind, via, fkEntity, fkTargets, targetKey } — MODEL-FORMAT §10.1)');
  }
  if (relation.kind === 'manyToMany') {
    // the join table is a read-only query root (MODEL-FORMAT §10.7), so
    // the hop lowers through it — provided the relation record names
    // the row's two columns and the key each references
    if (typeof relation.joinTable !== 'string' || typeof relation.ownColumn !== 'string'
      || typeof relation.ownKey !== 'string' || typeof relation.targetColumn !== 'string'
      || typeof relation.targetKey !== 'string') {
      throw new LinqBuildError('JL0105',
        `'${member}' is a many-to-many relation whose entry does not name its join row's `
        + 'columns ({ joinTable, ownColumn, ownKey, targetColumn, targetKey } — '
        + 'MODEL-FORMAT §10.1), so the hop has no phrase to lower to');
    }
    return;
  }
  if (relation.kind !== 'oneToOne' && relation.kind !== 'oneToMany') {
    throw new LinqBuildError('JL0105',
      `'${member}' has relation kind '${String(relation.kind)}', which is not one this `
      + 'surface lowers (oneToOne, oneToMany)');
  }
  if (typeof relation.via !== 'string' || typeof relation.targetKey !== 'string') {
    throw new LinqBuildError('JL0105',
      `'${member}' cannot lower: its foreign key or the key it references is composite or `
      + 'undeclared, and the hop\'s equality would need a tuple the vocabulary does not spell');
  }
}

/**
 * A hop chain as one nested document: each link binds its source,
 * correlates through its `$where`, and returns the next link — the
 * innermost returns `ret`, the path over the last binding.
 * @param {readonly { binding: string, source: any, where?: any }[]} chain
 * @param {any} ret
 * @returns {any}
 */
function hopDocument(chain, ret) {
  let doc = ret;
  for (let i = chain.length - 1; i >= 0; i--) {
    const link = chain[i];
    /** @type {any} */
    const phrase = { $for: { [link.binding]: link.source } };
    if (link.where !== undefined) phrase.$where = link.where;
    phrase.$return = doc;
    doc = phrase;
  }
  return doc;
}

/**
 * The proxy over a hop: as a VALUE a to-one hop is its phrase (zero or
 * one row — an object member's one value, an empty operand elsewhere)
 * and a to-many hop is the phrase packed into an array (`[phrase]`, the
 * array of related rows a member holds); fanned (`all()`), either is the
 * bare phrase, a sequence the aggregates and `exists()` range over. The
 * fanned twin is the phrase in every case, so `count()`/`exists()` on
 * the value count the rows, as they do on a group-join's group.
 * @param {{ chain: any[], ret: string, many: boolean, fan: boolean, sink: any }} hop -
 *   `sink`: the capture's hop sink, which numbers a binding the hop adds later
 * @param {number} epoch
 * @param {any} nav - the target entity's navigation, while `ret` is its root
 * @param {string} [hostMethod] - the array- or string-method name a member READ spelled
 */
function makeHop(hop, epoch, nav, hostMethod = undefined) {
  const phrase = hopDocument(hop.chain, hop.ret);
  return makeExpr(hop.many && !hop.fan ? [phrase] : phrase, epoch, false,
    { seq: phrase, nav, hop, hostMethod });
}

/**
 * Whether a hop returns a member of its target row (`$r1.tags`) and not the
 * row itself (`$r1`): a member of an array is fanned with a `[*]` step on
 * its path, a row is already one element of the phrase's sequence.
 * @param {{ chain: any[], ret: string }} hop
 */
const readsMember = (hop) => hop.ret !== '$' + hop.chain[hop.chain.length - 1].binding;

/**
 * What an integer index off a relation is to `in()` and `all()`, which
 * read it by the path form's rule (`it.items.at(0).tags` is the path
 * `$it.items[0].tags`, a list for `in()` and a fan for `all()`). As a
 * VALUE it stays the `$get` the index lowers to; for those two it is a
 * hop: an index into a member of the hop's target extends the phrase's
 * return path (`p.author.nest.at(0)` returns `$r1.nest[0]`), and an
 * index into a to-many hop's array of rows binds the one row it picks
 * (`u.posts.at(0)`, `{ $for: { r2: { $get: [[<phrase>], 0] } } }`), whose
 * members the return path then reads. The row's binding is allocated
 * when `in()` or `all()` reads it ({@link indexedHop}), so a value read
 * numbers the capture's other bindings as before. Anything else — a
 * computed index, an index into the related rows fanned — is no list.
 * @param {any} record - the value indexed
 * @param {any} doc - the `$get` the index lowers to
 * @param {string} step - the index as a path step (`[0]`)
 * @returns {{ hop?: any, row?: any, sink?: any, path: string } | undefined}
 */
function indexedOf(record, doc, step) {
  if (record.indexed !== undefined) return stepIndexed(record.indexed, step);
  const { hop } = record;
  if (hop === undefined) return undefined;
  if (readsMember(hop)) return { hop, path: step };
  return hop.many && !hop.fan ? { row: doc, sink: hop.sink, path: '' } : undefined;
}

/**
 * One more path step on a value indexed off a relation, if the value is one.
 * @param {{ path: string } | undefined} indexed @param {string} step
 */
const stepIndexed = (indexed, step) => (indexed === undefined ? undefined : { ...indexed, path: indexed.path + step });

/**
 * The hop a value indexed off a relation stands for ({@link indexedOf}).
 * @param {{ hop?: any, row?: any, sink?: any, path: string }} indexed
 */
function indexedHop(indexed) {
  if (indexed.hop !== undefined) return { ...indexed.hop, ret: indexed.hop.ret + indexed.path };
  const binding = `r${indexed.sink.next++}`;
  return { chain: [{ binding, source: indexed.row }], ret: `$${binding}${indexed.path}`,
    many: false, fan: false, sink: indexed.sink };
}

/**
 * Record one hop: `member` is a relation of the rows `target` stands
 * for. The subject the new binding correlates with is a bare binding
 * variable — the root (`$it`), or the previous hop's binding (`$r1`) —
 * or a fanned path (`$g[*]`), which is bound to a binding of its own
 * first so the equality reads one row. The equality follows the
 * table's placement of the foreign key: on the declaring entity
 * (`oneToOne`) the target's key equals the subject's `via`; on the
 * target (`oneToMany`) the target's `via` equals the subject's key.
 * @param {any} target - the record the member was read on
 * @param {string} member
 */
function startHop(target, member) {
  const { table, resolve, sink } = target.nav;
  const relation = table[member];
  checkRelation(relation, member);
  const chain = target.hop === undefined ? [] : [...target.hop.chain];
  let subject = target.hop === undefined ? target.doc : target.hop.ret;
  // a hop off a FANNED subject (a fanned to-many hop, a bound fan) is a
  // sequence — one target per subject row, flattened by the outer
  // phrase — never an array value; off a singular subject it is a
  // value: the row (to-one) or the array of rows (to-many)
  let many = target.hop !== undefined && target.hop.many;
  let fan = target.hop !== undefined && target.hop.fan;
  if (!BARE_VAR_RE.test(subject)) {
    const binding = `r${sink.next++}`;
    chain.push({ binding, source: subject });
    subject = '$' + binding;
    many = true;
    fan = true;
  }
  if (relation.kind === 'manyToMany') {
    // TWO links, numbered in chain order: the join row that names the
    // membership, then the target row it names. The join table is a
    // query root of its own, carrying exactly the two key columns (§10.7)
    const joinBinding = `r${sink.next++}`;
    const binding = `r${sink.next++}`;
    chain.push({ binding: joinBinding, source: entityRootOf(relation.joinTable),
      where: { $eq: [`$${joinBinding}${memberSegment(relation.ownColumn)}`,
        `${subject}${memberSegment(relation.ownKey)}`] } });
    chain.push({ binding, source: entityRootOf(relation.to),
      where: { $eq: [`$${binding}${memberSegment(relation.targetKey)}`,
        `$${joinBinding}${memberSegment(relation.targetColumn)}`] } });
    sink.hops.push({ member, kind: relation.kind, binding });
    const manyTarget = resolve(relation.to);
    return makeHop({ chain, ret: '$' + binding, many: true, fan, sink },
      target.epoch,
      manyTarget === undefined ? undefined : { table: manyTarget, resolve, sink });
  }
  const binding = `r${sink.next++}`;
  const where = relation.kind === 'oneToMany'
    ? { $eq: [`$${binding}${memberSegment(relation.via)}`, `${subject}${memberSegment(relation.targetKey)}`] }
    : { $eq: [`$${binding}${memberSegment(relation.targetKey)}`, `${subject}${memberSegment(relation.via)}`] };
  chain.push({ binding, source: entityRootOf(relation.to), where });
  sink.hops.push({ member, kind: relation.kind, binding });
  const targetTable = resolve(relation.to);
  return makeHop(
    { chain, ret: '$' + binding, many: many || relation.kind === 'oneToMany', fan, sink },
    target.epoch,
    targetTable === undefined ? undefined : { table: targetTable, resolve, sink });
}

/**
 * A member of the hop's target row: the phrase returns the path over its
 * last binding, extended. A to-many hop is an ARRAY of rows until it is
 * fanned — a member read off the array is refused with the fix named,
 * where the same read off a stored array would answer nothing.
 * @param {any} target
 * @param {string} segment - the spelled path step (`.email`, `['odd key']`)
 * @param {string} [hostMethod] - the array- or string-method name a member READ spelled
 */
function extendHop(target, segment, hostMethod = undefined) {
  const hop = target.hop;
  if (hop.many && !hop.fan) {
    // the reader's `u.posts.some(…)`: the related rows spell the call the
    // way an array member's elements do, once fanned
    const spelling = hostMethod === undefined ? undefined : ARRAY_METHODS[hostMethod];
    throw new LinqBuildError('JL0005', spelling === undefined
      ? `${segment} is read off a to-many relation, which holds an array of related rows — `
        + `fan them first (.all()${segment}), index one (.at(0)), or aggregate the array`
      : `${segment} is read off a to-many relation, which holds an array of related rows, and .${hostMethod}() `
        + 'is a JavaScript array method a captured expression does not have — fan the related rows with .all() '
        + `and spell it as on an array member: ${spelling} (a member named ${hostMethod} of each related row is `
        + `.all()${segment})`);
  }
  return makeHop({ ...hop, ret: `${hop.ret}${segment}` }, target.epoch, undefined, hostMethod);
}

/**
 * A fresh hop sink for one capture: the bindings allocated so far
 * (`r1`, `r2`, … — numbered per capture, across all its roots) and the
 * hops recorded, in the order the callback navigated them.
 * @returns {{ hops: { member: string, kind: string, binding: string }[], next: number }}
 */
export function createHopSink() {
  return { hops: [], next: 1 };
}

/**
 * A binding root whose items are an entity's rows: the bare name when
 * there is nothing to carry, else the root record with the relation
 * table, the resolver for the other roots of its scope, the capture's
 * sink, and — after a `groupBy` — the member the group's rows live in.
 * @param {string} name - the binding (`it`, `it2`)
 * @param {{ table: any, resolve: (name: string) => any } | null} relations
 * @param {ReturnType<typeof createHopSink>} sink
 * @param {boolean} [grouped] - whether the items are a `{ key, items }`
 *   group, whose `items` aggregate as rows ({@link pathStep})
 * @returns {any}
 */
export function rowRoot(name, relations, sink, grouped = false) {
  if (relations === null && !grouped) return name;
  const root = { doc: '$' + name, pathable: true };
  if (grouped) root.group = GROUP_ITEMS;
  if (relations !== null) {
    root.nav = { table: relations.table, resolve: relations.resolve, sink };
  }
  return root;
}

/**
 * A group-join's group root: the `$g` array value with its `$g[*]` fan
 * — and, when the inner rows have a relation table, that table on the
 * FAN, so `g.all().author` hops from each row.
 * @param {{ table: any, resolve: (name: string) => any } | null} relations
 * @param {ReturnType<typeof createHopSink>} sink
 * @returns {any}
 */
export function groupRoot(relations, sink) {
  const root = { doc: '$g', pathable: true, seq: '$g[*]' };
  return relations === null
    ? root
    : { ...root, nav: { table: relations.table, resolve: relations.resolve, sink }, navOnFan: true };
}

//#endregion

/** The capture proxy's `Symbol.toPrimitive`: always a refusal (JL0108). */
function toPrimitive() {
  throw new LinqBuildError('JL0108',
    'a captured expression is not a JavaScript value yet — ==, +, a template literal and < '
    + 'compare or join the capture itself; write the comparison with .eq(x), .ne(x), .lt(x), '
    + '.exists() or .isEmpty(), and a string join with .concat(…) (=== and if (v) test the '
    + 'proxy, never the value, and a callback that answers such a boolean is refused JL0109)');
}

/**
 * A method read without its call and then coerced (`x.tags.length > 0`,
 * `${x.name.upper}`): always a refusal (JL0108), naming the method and its
 * call. The function itself is untouched — calling it, `typeof` and passing
 * it around are as before; only its conversion to a primitive is refused.
 * @param {string} name - the method name that was read
 * @returns {never}
 */
function refuseMethodValue(name) {
  throw new LinqBuildError('JL0108',
    `.${name} is a method of a captured expression, read here without its call, so it is a `
    + `function and not the value — ==, +, a template literal, String() and < would act on the `
    + `function itself; ${methodSpellings(name)}`);
}

/**
 * The two things a method read without its call can have meant, as every
 * refusal of one spells them: the method's call, and the document member
 * the method's name shadows (§3).
 * @param {string} name
 */
const methodSpellings = (name) =>
  `call it as .${name}(…), or read a document member of that name with get('${name}')`;

/** The name a method read was read under, kept on the function it answers
 * so that a misuse of it can name it. */
const METHOD_NAME = Symbol('jaren-linq-method');

/**
 * A method read without its call (`u.day`): the call, and the function's
 * own members (`call`, `apply`, `bind`, …), are the function's as before,
 * and a member the function does not have — `u.day.eq(x)`, which reads a
 * member off the METHOD where a document member named `day` was meant
 * (§3: a method name shadows a member) — is a coded refusal naming the
 * call and `get('day')`, where it read `undefined` and the call after it
 * threw a plain `TypeError`.
 * @type {ProxyHandler<any>}
 */
/** The members of a method read that call it, written so that none of
 * them reads the function's own members (the built-in `bind` reads its
 * `length` and `name`). The method ignores `this`. */
const CALLING = {
  /** @param {Function} method */ call: (method) => (/** @type {any} */ _this, /** @type {any[]} */ ...args) => method(...args),
  /** @param {Function} method */ apply: (method) => (/** @type {any} */ _this, /** @type {any[]} */ args) => method(...(args ?? [])),
  /** @param {Function} method */ bind: (method) => (/** @type {any} */ _this, /** @type {any[]} */ ...bound) =>
    (/** @type {any[]} */ ...args) => method(...bound, ...args),
};

const METHOD_READ = {
  get(target, key, receiver) {
    // `call`, `apply` and `bind` still call the method; every other member
    // of the function is refused too: `x.day.length` is the date-part
    // method's arity (0), not the length of a member named `day`
    if (typeof key === 'symbol') return Reflect.get(target, key, receiver);
    if (Object.hasOwn(CALLING, key)) return CALLING[/** @type {'call'|'apply'|'bind'} */ (key)](target);
    throw new LinqBuildError('JL0108',
      `.${target[METHOD_NAME]} is a method of a captured expression, read here without its call, so `
      + `${SHORTHAND_RE.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`} is read off the function and not `
      + `off a value — ${methodSpellings(target[METHOD_NAME])}`);
  },
};

/**
 * The capture proxy's `toJSON`: always a refusal (JL0108). `JSON.stringify(x)`
 * reads `toJSON` first; without this the walk would list the record's names
 * and recurse through member proxies until a `RangeError`. A document member
 * named `toJSON` is reached by `get('toJSON')`.
 */
function toJSON() {
  throw new LinqBuildError('JL0108',
    'a captured expression is not a JavaScript value yet — JSON.stringify has no value to '
    + 'serialize until the engine computes it; name the members you want (x.name) in the returned '
    + 'object, and serialize the finished chain with JSON.stringify(chain.toDocument()) (a '
    + 'document member named toJSON is read with get(\'toJSON\'))');
}

/** The spelling of an element TEST, shared by the methods that search; it
 * runs off a relation target's array member as off a path member. */
const ELEMENT_TEST = 'test the elements with a fanned comparison — x.tags.all().eq(v) holds when any '
  + 'element equals v (on a string member, x.name.contains(v)); for a scalar in a list write '
  + 'v.in([a, b]) or v.in(x.tags)';

/** The spelling of a per-element PREDICATE, shared by the methods that take one. */
const ELEMENT_PREDICATE = 'a capture has no per-element predicate; compare a fanned member '
  + 'instead — x.items.all().sku.eq(v) holds when any element\'s sku equals v, '
  + 'x.items.all().qty.ne(0).not() when none differs from 0 — or index one with .at(i)';

/** The spelling of a per-element PROJECTION, shared by `map` and `flatMap`. */
const ELEMENT_MEMBER = 'name the member of each element off the fan — x.items.all().sku is every '
  + 'element\'s sku, and [x.items.all().sku] keeps them as one array value';

/** The spelling of a FOLD, shared by `reduce` and `reduceRight`. */
const ELEMENT_FOLD = 'aggregate the fanned member — x.items.all().qty.sum(), .count(), .min(), '
  + '.max() or .avg()';

/** The spelling of an ORDER, shared by `sort`, `reverse` and their copying twins. */
const ELEMENT_ORDER = 'order the rows with the chain\'s orderBy(); a capture never reorders a member';

/** The spelling of an ITERATOR, shared by `entries`, `keys` and `values`. */
const ELEMENT_ITERATE = 'a capture has no iterator over an array; x.tags.all() fans its elements and .at(i) '
  + 'indexes one';

/** The spelling of an in-place CHANGE, shared by the methods that write the array. */
const ELEMENT_WRITE = 'a capture reads a value and never changes one; index an element with .at(i) — .at(0) is '
  + 'the first, .at(-1) the last — and change the array where its document is written';

/** The spelling of a changed COPY, shared by `toSpliced` and `with`. */
const ELEMENT_COPY = 'a capture builds no changed copy of an array; index an element with .at(i), or name the '
  + 'new array\'s elements in the projection ([x.a, x.b])';

/**
 * The array methods a reader reaches for on a captured array
 * (`u.tags.includes('a')`), name → the query-language spelling the refusal
 * names. A member read of one of these names — or of a {@link STRING_METHODS}
 * name — is still the member (a document may hold a field called `filter`
 * or `keys`), but its proxy is callable so the CALL is a coded refusal
 * ({@link refuseHostMethod}) and not a host `TypeError`; any other capture
 * stays a plain object. A name in {@link METHODS} is a method already and
 * never reaches this table. Null prototype: `constructor` and `toString`
 * must stay plain members (and `then` is never listed: a callable `then`
 * would make every capture of such a member a thenable).
 * @type {Record<string, string>}
 */
const ARRAY_METHODS = {
  __proto__: null,
  includes: ELEMENT_TEST, indexOf: ELEMENT_TEST, lastIndexOf: ELEMENT_TEST,
  some: ELEMENT_PREDICATE, every: ELEMENT_PREDICATE, filter: ELEMENT_PREDICATE,
  find: ELEMENT_PREDICATE, findIndex: ELEMENT_PREDICATE, findLast: ELEMENT_PREDICATE,
  findLastIndex: ELEMENT_PREDICATE,
  map: ELEMENT_MEMBER, flatMap: ELEMENT_MEMBER,
  reduce: ELEMENT_FOLD, reduceRight: ELEMENT_FOLD,
  forEach: 'a capture computes a value and runs no loop or side effect; fan the array with '
    + '.all() and name the member you want',
  slice: 'index one element with .at(i); a capture has no sub-array (on a string member, '
    + '.substring(start, length) is the part from a 0-based start)',
  join: 'a capture has no join over an array; .concat(x) joins two strings, and the finished '
    + 'rows are joined in JavaScript after the chain runs',
  sort: ELEMENT_ORDER, reverse: ELEMENT_ORDER, toSorted: ELEMENT_ORDER, toReversed: ELEMENT_ORDER,
  flat: 'fan each level with .all() — x.nest.all().all() is every inner element, and '
    + '[x.nest.all().all()] keeps them as one array value',
  entries: ELEMENT_ITERATE, keys: ELEMENT_ITERATE, values: ELEMENT_ITERATE,
  fill: ELEMENT_WRITE, copyWithin: ELEMENT_WRITE, push: ELEMENT_WRITE, pop: ELEMENT_WRITE,
  shift: ELEMENT_WRITE, unshift: ELEMENT_WRITE, splice: ELEMENT_WRITE,
  toSpliced: ELEMENT_COPY, with: ELEMENT_COPY,
};

/** The spelling of a string operator the capture does not have. */
const STRING_ABSENT = 'a capture has no such operator; compute it in JavaScript over the finished rows';

/**
 * The string methods a reader reaches for on a captured string
 * (`u.name.toUpperCase()`), name → the query-language spelling the refusal
 * names, the same way {@link ARRAY_METHODS} does for an array. The string
 * methods the capture has as its own (`startsWith`, `endsWith`,
 * `substring`, `replace`, `concat`, `at`) are {@link METHODS} and never
 * reach this table; the ones a string shares with an array (`includes`,
 * `indexOf`, `slice`) are in {@link ARRAY_METHODS}, whose spelling names
 * the string member's too.
 * @type {Record<string, string>}
 */
const STRING_METHODS = {
  __proto__: null,
  toUpperCase: 'the capture\'s own .upper() is the upper-case value',
  toLocaleUpperCase: 'the capture\'s own .upper() is the upper-case value',
  toLowerCase: 'the capture\'s own .lower() is the lower-case value',
  toLocaleLowerCase: 'the capture\'s own .lower() is the lower-case value',
  replaceAll: 'the capture\'s own .replace(pattern, replacement) replaces every match — its pattern is an '
    + 'I-Regexp, so a literal . is written \\.',
  charAt: '.substring(i, 1) is the character at the 0-based index i',
  match: '.matches(pattern) tests the whole value against an I-Regexp pattern (x.name.matches(\'a.*\') holds '
    + 'when it starts with a), and .contains(v) tests for a part',
  search: '.contains(v) tests for a part, and .matches(pattern) tests the whole value against an I-Regexp pattern',
  localeCompare: '.lt(v), .eq(v) and .gt(v) compare two strings',
  split: 'a capture has no split; store the parts as an array member and fan it with .all(), or split the '
    + 'value in JavaScript after the chain runs',
  trim: STRING_ABSENT, trimStart: STRING_ABSENT, trimEnd: STRING_ABSENT,
  padStart: STRING_ABSENT, padEnd: STRING_ABSENT, repeat: STRING_ABSENT, normalize: STRING_ABSENT,
};

/**
 * The call of a member named like an array or a string method: a coded
 * refusal (`JL0108`) naming the query-language spelling, where the
 * member's host value would have thrown `x.tags.includes is not a function`.
 * @param {string} name
 * @returns {never}
 */
function refuseHostMethod(name) {
  const array = ARRAY_METHODS[name];
  throw new LinqBuildError('JL0108',
    `.${name}() is a JavaScript ${array === undefined ? 'string' : 'array'} method, and a captured `
    + `expression has none — it stands for a value the engine computes later; ${array ?? STRING_METHODS[name]}`);
}

/**
 * Build one expression proxy.
 * @param {any} doc - the expression JSON so far
 * @param {number} epoch - the owning capture
 * @param {boolean} pathable - whether `doc` is a pure path string that
 *   member access may extend
 * @param {{ seq?: any, nav?: any, navOnFan?: boolean, hop?: any,
 *   group?: string, fanned?: boolean, param?: string, hostMethod?: string, indexed?: any }} [extra] -
 *   `seq`: for a value standing for an array or a hop, the fanned form
 *   its aggregates range over (`'$g[*]'`, a hop's phrase); `nav`: the
 *   relation table of the rows the value stands for, with the resolver
 *   for the other roots and the capture's hop sink; `navOnFan`: the
 *   table applies to the fan, not the value; `hop`: the hop chain;
 *   `group`: the member this value carries a GROUP's rows in, whose
 *   aggregates therefore range over the rows; `fanned`: the path fans
 *   (`all()`) somewhere along it, so it is already a sequence; `param`:
 *   the declared parameter this value reads whole (`p.ids`, its fan);
 *   `indexed`: what `in()` and `all()` read a value indexed off a relation
 *   as ({@link indexedOf});
 *   `hostMethod`: the array- or string-method name this member read spells
 *   ({@link ARRAY_METHODS}, {@link STRING_METHODS}), which makes the proxy
 *   callable for the one purpose of refusing the call
 * @returns {any}
 */
function makeExpr(doc, epoch, pathable, extra = undefined) {
  const record = {
    doc, epoch, pathable,
    seq: extra?.seq, nav: extra?.nav, navOnFan: extra?.navOnFan === true, hop: extra?.hop,
    group: extra?.group, fanned: extra?.fanned === true, param: extra?.param, indexed: extra?.indexed,
  };
  /** @type {ProxyHandler<any>} */
  const handler = {
    get(_target, prop) {
      if (prop === NODE) return record;
      // `==`, `+`, a template literal and `<` ask for a primitive; the
      // proxy stands for a value the engine computes later, so the answer
      // is a coded refusal naming the spelling, not a raw TypeError
      if (prop === Symbol.toPrimitive) return toPrimitive;
      if (prop === 'toJSON') return toJSON;
      if (typeof prop === 'symbol') return undefined;
      const method = METHODS[prop];
      if (method !== undefined) {
        // a method name read is a read; a dead or enclosing proxy is refused when it is called
        noteRead(record.epoch);
        const read = (...args) => {
          assertLive(record);
          return method(record, ...args);
        };
        // read without its call it is still a function, which `>`, `+`, `==`,
        // a template literal and `String()` would turn into a wrong value
        // (`false`, the closure's source): coercing it is the refusal, and so
        // is reading a member off it (`METHOD_READ`)
        Object.defineProperty(read, Symbol.toPrimitive, { value: () => refuseMethodValue(prop) });
        Object.defineProperty(read, METHOD_NAME, { value: prop });
        return new Proxy(read, METHOD_READ);
      }
      // a member read the liveness rule refuses is no read
      assertLive(record);
      noteRead(record.epoch);
      return member(record, prop);
    },
  };
  const hostMethod = extra?.hostMethod;
  if (hostMethod === undefined) return new Proxy(record, handler);
  // a member NAMED like an array or a string method is still a member, but a call of it
  // is the reader's `x.tags.includes(v)`: only such a proxy is callable, so
  // every other capture keeps `typeof` 'object'
  const refuse = () => {
    assertLive(record);
    return refuseHostMethod(hostMethod);
  };
  handler.apply = refuse;
  handler.construct = refuse;
  // the target is a fresh callable carrying the record's own keys, so that
  // spreading it, `Object.keys` and `in` read what they read on a plain
  // capture; no code of it ever runs
  return new Proxy(Object.assign(Object.bind(), record), handler);
}

/**
 * Member access: a relation name records a hop; a hop's target extends
 * the phrase's return path; a pathable path extends; anything else is
 * a `$get` over the operator result, its key embedded as `get()` embeds
 * one — a name starting `$` escaped `$$`, so it stays the member's name
 * rather than a reference to a variable or a parameter.
 * @param {any} target
 * @param {string} prop
 */
function member(target, prop) {
  if (navigates(target, prop)) return startHop(target, prop);
  const hostMethod = ARRAY_METHODS[prop] === undefined && STRING_METHODS[prop] === undefined ? undefined : prop;
  if (target.hop !== undefined) return extendHop(target, memberSegment(prop), hostMethod);
  if (target.pathable) return pathStep(target, prop, memberSegment(prop), hostMethod);
  return makeExpr({ $get: [target.doc, embedString(prop)] }, target.epoch, false,
    { hostMethod, indexed: stepIndexed(target.indexed, memberSegment(prop)) });
}

/**
 * One path step off a pathable value, member access or `get()`.
 *
 * A GROUP's rows aggregate as rows: after `groupBy` the item is
 * `{ key, items }` and `items` holds the group, so `g.items.count()`
 * ranges over the rows the way a group-join's `g.count()` already does
 * ({@link groupRoot}). `g.items` itself is still the array — a member
 * takes it whole (`{ matches: g.items }`), `at()` indexes it and
 * `all()` fans it — so only the aggregates change, and only for the one
 * member the emitter writes the group into.
 * @param {any} target @param {string|number} prop @param {string} segment
 * @param {string} [hostMethod] - the array- or string-method name a member READ spelled
 *   (never an explicit `get()`)
 */
function pathStep(target, prop, segment, hostMethod = undefined) {
  const doc = `${target.doc}${segment}`;
  return makeExpr(doc, target.epoch, true, target.group === prop
    ? { seq: `${doc}[*]`, fanned: target.fanned } : { fanned: target.fanned, hostMethod });
}

/** The parameters proxy embedded as a value — a select member, an
 * operand, an array item — or spread: always a refusal (JL0004). */
function refuseParameters() {
  throw new LinqBuildError('JL0004',
    'the parameters argument is not a value — read a declared parameter by name (p.tenantId); '
    + 'a chain callback receives no element index');
}

/**
 * The parameters proxy: `p.tenantId` emits the external `$tenantId` —
 * when the name was declared via `.params({...})`. Undeclared use is
 * `JL0004` at BUILD time, with the fix in the message (the engine
 * would say JQ0005 at compile time; earlier and clearer beats later).
 * The proxy itself is not a value: its empty target would embed as `{}`,
 * so it answers {@link PARAMETERS} with its refusal — and so does asking
 * for its keys, which a spread (`{ ...p }`) or `Object.keys(p)` does.
 * @param {Set<string>} declared
 * @param {number} epoch
 */
function makeParams(declared, epoch) {
  return new Proxy({}, {
    ownKeys: refuseParameters,
    get(_target, prop) {
      if (prop === PARAMETERS) return refuseParameters;
      if (typeof prop === 'symbol') return undefined;
      noteRead(epoch);
      if (!declared.has(prop)) {
        throw new LinqBuildError('JL0004',
          `parameter '${prop}' is not declared — declare it first: .params({ ${prop}: value })`);
      }
      return makeExpr('$' + prop, epoch, true, { param: prop });
    },
  });
}

/**
 * Run one capture: `fn` receives a proxy per root (plus the parameters
 * proxy last) and its result becomes an expression via
 * {@link toExpression}. A root is a binding NAME (`'it'` → the pathable
 * `$it`) or a `{ doc, pathable, seq?, nav?, navOnFan? }` record for a
 * bound root ({@link rowRoot}: an entity's rows with their relation
 * table; {@link groupRoot}: groupJoin's group, the `$g` array whose
 * aggregates fan over `$g[*]`). Captures nest — a chain built and run
 * inside a callback is ordinary — but a proxy used outside its capture,
 * or an enclosing capture's proxy used inside a nested one, is `JL0002`.
 * A callback that read its arguments ({@link noteRead}) and answered a
 * plain JavaScript boolean is `JL0109`, decided before anything converts
 * the result: `x.a === null`, `!x.a` and `typeof x.a` test the proxy, so
 * that boolean is the proxy's and never the value's. A callback that read
 * nothing (`() => true`) answers a deliberate constant.
 * @param {(...roots: any[]) => any} fn - the user callback
 * @param {readonly (string | { doc: any, pathable: boolean, seq?: string,
 *   nav?: any, navOnFan?: boolean })[]} roots
 * @param {Set<string>} declaredParams
 * @param {boolean} [fold] - whether a pure data tree folds into one
 *   `$const` (the chain's spelling) or is a constructor tree (a pen's)
 * @param {string | null} [kind] - what the capture writes, for a pen value
 *   only one kind can carry (`'action'`, see {@link captureKind})
 * @param {string[] | null} [lists] - where the capture records each
 *   parameter an `in()` reads whole as its list, for the runner that binds
 *   the parameters to check ({@link requireListBindings})
 * @returns {any} the captured expression (plain JSON)
 */
export function captureExpression(fn, roots, declaredParams, fold = true, kind = null, lists = null) {
  const epoch = ++epochCounter;
  const proxies = roots.map((root) => (typeof root === 'string'
    ? makeExpr('$' + root, epoch, true)
    : makeExpr(root.doc, epoch, root.pathable, root)));
  proxies.push(makeParams(declaredParams, epoch));
  captureStack.push(epoch);
  foldStack.push(fold);
  kindStack.push(kind);
  listStack.push(lists);
  readStack.push(false);
  try {
    const result = fn(...proxies);
    if (typeof result === 'boolean' && readStack[readStack.length - 1]) {
      throw new LinqBuildError('JL0109',
        `a captured callback read its argument and answered the JavaScript boolean ${result} — `
        + '===, !==, !, typeof and == null test the capture proxy, never the value, so the document '
        + 'would hold that constant; write .eq(null), .ne(x), .exists(), .isEmpty() or .not(). A '
        + 'deliberate constant must read nothing, and destructuring a parameter or reading a member '
        + 'before choosing the answer is a read: choose the callback outside it '
        + '(q.name ? ({ name }) => name.eq(q.name) : () => true) or read only inside the branch '
        + 'that uses the value');
    }
    return toExpression(result, fold);
  }
  finally {
    captureStack.pop(); // every proxy of this capture is now dead
    foldStack.pop();
    kindStack.pop();
    listStack.pop();
    readStack.pop();
  }
}

/**
 * Whether `value` is an expression proxy of some capture (live or not).
 * A pen walking a captured result before it lowers needs to tell a
 * proxy from the plain object it would otherwise descend into.
 * @param {any} value
 * @returns {boolean}
 */
export function isExpression(value) {
  return nodeOf(value) !== undefined;
}

/**
 * Lift a hand-spelled operator expression into the capture in
 * progress: the escape for an operator the method table does not name
 * — a registered one (`{ $npv: [...] }`, JSLT-FORMAT §13) or a
 * body-local one (`$apply`, §6). The document is taken as given — the
 * engine's compiler is the judge of it (`JQ0002` for an operator it
 * does not know) — and the proxy it answers is bound to the innermost
 * capture, so it composes with that capture's own proxies and dies
 * with them. Outside a capture there is nothing to bind it to:
 * `JL0005`.
 * @param {any} doc - the operator expression, plain JSON
 * @returns {any} an expression proxy over `doc`
 */
export function liftExpression(doc) {
  if (captureStack.length === 0) {
    throw new LinqBuildError('JL0005',
      'an operator expression can only be lifted inside a capture callback — no capture '
      + 'is in progress to bind it to');
  }
  return makeExpr(doc, captureStack[captureStack.length - 1], false);
}
