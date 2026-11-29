//@ts-check
/**
 * @file The form view model — the render tree.
 *
 * `buildFormViewModel` composes everything this package knows about a
 * form at one instant — the field tree (model.js), the current data,
 * per-field validation (validate.js) and `x-form` rule state (rules.js)
 * — into ONE plain-JSON tree of render nodes. It is the "computed view"
 * layer the package README promised: no DOM, no framework, just the
 * document any renderer needs — a React component, a template engine,
 * or a JSLT stylesheet (the standard form rules of `@jarenjs/app`
 * dispatch over exactly this shape).
 *
 * Policies inherited from rules.js: a field whose rule state says
 * `visible: false` is EXCLUDED from the tree (renderers cannot leak
 * hidden data by accident); `enabled` and `computed` are carried on the
 * node. Array item templates expand per element of the actual data, so
 * node pointers are always concrete (`/lines/2/amount`), matching the
 * pointer keys of `evaluateFormRules` and `validateAllFields`.
 */

import { equalsJson } from '@jarenjs/core/object';
import { encodeJSONPointerSegment } from '@jarenjs/json/pointer';

import { getValueAtPointer, createItemValue, changedPointers, jsonTextOf } from './data.js';
import { evaluateFormRules } from './rules.js';
import { validateAllFields } from './validate.js';

/** @typedef {import('./model.js').FormField} FormField */

const EMPTY_STATE = Object.freeze({});

/** @type {WeakMap<FormField, boolean>} */
const WRITE_ONLY_BELOW = new WeakMap();

/**
 * Whether a field or a field below it is `writeOnly`.
 * @param {FormField} field
 * @returns {boolean}
 */
function holdsWriteOnly(field) {
  let known = WRITE_ONLY_BELOW.get(field);
  if (known === undefined) {
    known = field.writeOnly === true
      || (field.children ?? []).some(holdsWriteOnly)
      || (field.item !== null && field.item !== undefined && holdsWriteOnly(field.item))
      || (field.tuple ?? []).some(holdsWriteOnly);
    WRITE_ONLY_BELOW.set(field, known);
  }
  return known;
}

/**
 * A container's value without what its write-only fields hold: a
 * write-only member is left out, and a write-only element reads `null`
 * (dropping it would renumber the elements after it). The data is not
 * touched; the copy is made only where something is left out.
 * @param {FormField} field - A field that {@link holdsWriteOnly}.
 * @param {any} value
 * @returns {any}
 */
function withoutWriteOnly(field, value) {
  if (field.writeOnly === true) return undefined;
  if (Array.isArray(value) && field.kind === 'array') {
    return value.map((element, i) => {
      const template = field.tuple !== null && field.tuple !== undefined && i < field.tuple.length ? field.tuple[i] : field.item;
      if (template === null || template === undefined || !holdsWriteOnly(template)) return element;
      return withoutWriteOnly(template, element) ?? null;
    });
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || field.children === null || field.children === undefined) return value;
  const copy = { ...value };
  for (const child of field.children) {
    if (!holdsWriteOnly(child) || !Object.hasOwn(copy, child.key)) continue;
    const kept = withoutWriteOnly(child, copy[child.key]);
    if (kept === undefined) delete copy[child.key];
    else copy[child.key] = kept;
  }
  return copy;
}

/** The date-family controls, whose nodes carry their inclusive bounds. */
const DATE_CONTROLS = new Set(['date', 'datetime-local', 'time']);

/**
 * One node of the render tree. Everything is plain JSON.
 * @typedef {Object} FormViewNode
 * @property {string} pointer - Concrete data pointer ('' for the root).
 * @property {string} key - Property name, or the element index as a string.
 * @property {string} label
 * @property {string|null} description
 * @property {string} kind - The field kind (model.js).
 * @property {string} control - The rendering hint (model.js).
 * @property {boolean} required
 * @property {boolean} readOnly
 * @property {boolean} writeOnly - The schema's `writeOnly: true`, here or
 *   on an enclosing node. Such a node never carries what the data holds:
 *   its `value` is `null`, its `json` text is empty and no option is
 *   `selected`, so no renderer can show a credential back (an array's
 *   element count still shows, as its expanded items). An enclosing
 *   node's `value` leaves a write-only member out and reads a
 *   write-only element as `null`. Its errors are still the data's.
 * @property {boolean} enabled - `x-form.enabled`, defaulting true.
 * @property {string|null} placeholder
 * @property {import('./formats.js').FormatPreview|null} preview - The
 *   format's preview hint, carried through for a host that renders it;
 *   a host without a renderer for `preview.kind` ignores it.
 * @property {any} value - The current value (`x-form.computed` wins);
 *   `null` when the field is absent from the data. It is the value as
 *   held, also where the node's control cannot show it: a kind inferred
 *   from keywords chooses the control and refuses no value, so a number
 *   control may hold `'abc'` (`{ minimum: 5 }` takes it) with no error;
 *   what the control then displays is the renderer's.
 * @property {Array<{value: any, key: string, label: string, selected: boolean}>|null} options
 *   Select options, `selected` precomputed against the current value.
 *   `key` is the option's value as JSON text — what a string-valued
 *   control (a DOM `<option>`) can carry and hand back losslessly; a
 *   bigint option's is its digits and `n` (`5n`), which `JSON.parse`
 *   does not read: `parseFieldInput(field, key)` hands the option back.
 * @property {string} [json] - The value as indented JSON text, on
 *   `json`-control nodes only: the editable text for a structured
 *   value, precomputed like `options`. A bigint in it is written as its
 *   digits and `n` (`5n`); `parseJsonText` reads the text back.
 * @property {{formatMinimum?: any, formatMaximum?: any}} [constraints] - The
 *   schema's inclusive date bounds, on `date`, `datetime-local` and
 *   `time` control nodes only (an empty object when the schema gives
 *   none): what the control carries as `min`/`max`.
 * @property {string[]} errors - Localized messages: field validation
 *   first, then rule asserts.
 * @property {boolean} element - True when this node is an array element
 *   (item or tuple slot). Writers need this: RFC 6902 `add` is
 *   set-or-replace for object members but INSERT for array indices, so
 *   element nodes must be written with `replace`.
 * @property {boolean} removable - True for item-template elements
 *   (tuple slots are fixed).
 * @property {FormViewNode[]|null} children - Object members.
 * @property {FormViewNode[]|null} items - Array elements, expanded.
 * @property {any} addValue - Starter value for a new array item
 *   (`createItemValue`); only on array nodes with an item template.
 * @property {string} [id] - Stable accessible element id derived from
 *   the pointer (session forms only).
 * @property {string|null} [describedBy] - The id of this node's error
 *   text (`aria-describedby` wiring), `null` when the node has no
 *   errors (session forms only).
 * @property {boolean} [dirty] - Whether this node's value differs from
 *   the session's initial data — presence-aware: a member added or
 *   removed is dirty even when the compared values coincide as `null`
 *   (session forms only).
 * @property {boolean} [touched] - Whether the session marked this
 *   pointer visited (session forms only).
 * @property {string[]} [serverErrors] - Server-reported messages for
 *   this pointer, kept distinct from the client-side `errors` (session
 *   forms only).
 * @property {FormSessionSummary} [session] - The root summary (root
 *   node of session forms only).
 */

/**
 * The submit/draft session of a form: the lifecycle state around one
 * edited document. Everything is JSON — the
 * session lives in app state; this option only folds it into the tree.
 *
 * Hidden-field policy: fields excluded by `x-form` `visible` rules keep
 * their values in the data — the view model never prunes; whether a
 * submit drops them is a product decision made at the submit boundary.
 *
 * @typedef {Object} FormSessionOptions
 * @property {any} [initial] - The baseline document; each node's
 *   `dirty` is a JSON deep-compare of its value against this.
 * @property {string[] | Record<string, boolean>} [touched] - Pointers
 *   the operator has visited.
 * @property {boolean} [submitted] - Whether a submit was attempted;
 *   echoed in the root summary (renderers typically surface every
 *   error once true).
 * @property {Record<string, string | string[]> | Array<{ pointer: string, message: string }>} [serverErrors]
 *   Server-reported messages by JSON Pointer; folded onto the matching
 *   nodes as `serverErrors`, never mixed into the client `errors`.
 * @property {string | null} [submitStatus] - The submit task status
 *   (e.g. 'idle'/'pending'/'done'/'error'); echoed in the root summary.
 * @property {any} [requestId] - The in-flight submit's request
 *   identity; echoed in the root summary.
 * @property {string} [idPrefix] - Prefix for the stable accessible ids
 *   (default 'form'); ids are `<prefix>--<pointer segments joined
 *   with ->` and `'<prefix>--root'` for the root.
 */

/**
 * The root summary of a session form (`root.session`) — the
 * navigation-guard authority: derived from a full JSON comparison of
 * the initial document against the current data, independent of what
 * is rendered, so removed members, hidden retained values and
 * missing-versus-`null` membership changes all count. The visible
 * per-node `dirty`/`errors` members remain the render-layer summary.
 * @typedef {Object} FormSessionSummary
 * @property {boolean} dirty - Whether the current data differs from the
 *   initial document ANYWHERE.
 * @property {string[]} dirtyPaths - Every changed pointer between the
 *   initial document and the current data, in diff-walk (document)
 *   order. A member added or removed — including an explicit-`null`
 *   membership change and a shortened array tail — contributes the
 *   pointer of the added/removed location.
 * @property {boolean} submitted
 * @property {string | null} submitStatus
 * @property {any} requestId
 * @property {number} errorCount - Client-side error total.
 * @property {number} serverErrorCount - Server-reported error total.
 */

/**
 * Options for `buildFormViewModel`.
 * @typedef {Object} FormViewModelOptions
 * @property {object} [rules] - Compiled rules from `compileFormRules`;
 *   when given, `x-form` state (visible/enabled/computed/asserts) is
 *   evaluated and folded into the tree.
 * @property {boolean} [validateFields] - Run `validateAllFields` and
 *   fold the per-field errors in (default false: pristine forms show
 *   no errors until the app opts in).
 * @property {object} [catalog] - Compiled message catalog for error
 *   texts (compileMessageCatalog), default English.
 * @property {import('./rules.js').RuleMemo} [memo] - A memo from
 *   `createRuleMemo`, reused across calls so only the rules a change
 *   can reach are re-evaluated. Keep one per form session; the tree it
 *   produces is the same either way.
 * @property {FormSessionOptions} [session] - Fold a form session
 *   (initial/touched/submitted/serverErrors/submit identity) into the
 *   tree: every node gains `id`/`describedBy`/`dirty`/`touched`/
 *   `serverErrors`, and the root gains a `session` summary. Absent, the
 *   tree is byte-identical to the sessionless shape.
 */

/**
 * Build the render tree for one form instant.
 *
 * @example
 * const model = buildFormModel(schema);
 * const rules = compileFormRules(model);
 * const tree = buildFormViewModel(model, data, { rules, validateFields: true });
 * // tree.children[0] -> { pointer: '/email', control: 'email',
 * //                       value: 'a@b.c', errors: [], ... }
 *
 * @param {FormField} model - The field tree from `buildFormModel`.
 * @param {any} data - The current form data.
 * @param {FormViewModelOptions} [options]
 * @returns {FormViewNode|null} The root render node (`null` only when a
 *   root rule hides the whole form).
 */
export function buildFormViewModel(model, data, options = {}) {
  const ruleState = options.rules !== undefined
    ? evaluateFormRules(options.rules, data, options.catalog, options.memo)
    : EMPTY_STATE;
  const fieldErrors = options.validateFields === true
    ? validateAllFields(model, data, options.catalog)
    : EMPTY_STATE;
  const session = options.session !== undefined
    ? compileSession(options.session, data)
    : null;
  const root = buildNode(model, '', data, ruleState, fieldErrors, false, false, session, session?.initial);
  if (root !== null && session !== null) {
    root.session = {
      dirty: session.dirtyPaths.length > 0,
      dirtyPaths: session.dirtyPaths,
      submitted: session.submitted,
      submitStatus: session.submitStatus,
      requestId: session.requestId,
      errorCount: session.errorCount,
      serverErrorCount: session.serverErrorCount,
    };
  }
  return root;
}

/**
 * The text of a server message: a string as it is, a number as `String`
 * writes it; `null` for anything else (absent, `null`, boolean, object).
 * @param {any} message
 * @returns {string | null}
 */
function messageText(message) {
  return typeof message === 'string' ? message
    : typeof message === 'number' ? String(message) : null;
}

/**
 * Normalize the session options into the walk's working state.
 * @param {FormSessionOptions} session
 * @param {any} data
 */
function compileSession(session, data) {
  /** @type {Set<string>} */
  const touched = new Set();
  if (Array.isArray(session.touched)) {
    for (const pointer of session.touched) touched.add(pointer);
  }
  else if (session.touched !== null && typeof session.touched === 'object') {
    for (const pointer in session.touched) {
      if (session.touched[pointer] === true) touched.add(pointer);
    }
  }
  /** @type {Map<string, string[]>} */
  const serverErrors = new Map();
  const raw = session.serverErrors;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object' || typeof entry.pointer !== 'string') continue;
      // a string or a number is shown as its text; anything else says nothing to show
      const text = messageText(entry.message);
      if (text === null) continue;
      const list = serverErrors.get(entry.pointer) ?? [];
      list.push(text);
      serverErrors.set(entry.pointer, list);
    }
  }
  else if (raw !== null && typeof raw === 'object') {
    for (const pointer in raw) {
      const value = raw[pointer];
      const messages = (Array.isArray(value) ? value : [value]).map(messageText).filter((text) => text !== null);
      if (messages.length > 0) serverErrors.set(pointer, messages);
    }
  }
  const hasInitial = 'initial' in session;
  // the navigation-guard evidence is a FULL diff of the two documents,
  // never a walk of the rendered tree: removed members, hidden retained
  // values and null-membership changes must all surface
  const dirtyPaths = hasInitial ? changedPointers(session.initial, data) : [];
  return {
    hasInitial,
    initial: session.initial,
    data,
    touched,
    serverErrors,
    submitted: session.submitted === true,
    submitStatus: session.submitStatus ?? null,
    requestId: session.requestId ?? null,
    idPrefix: session.idPrefix ?? 'form',
    dirtyPaths,
    errorCount: 0,
    serverErrorCount: 0,
  };
}


/**
 * A stable accessible element id for a pointer: the encoded segments
 * joined with '-', prefixed; the empty pointer is 'root'. The encoding
 * is INJECTIVE — distinct pointers always get distinct ids:
 *
 *  - every character outside `[A-Za-z0-9]` (including `-` and `_`
 *    themselves) is escaped as `_<codepoint>_` BEFORE the segments are
 *    joined, so a literal '-' or '_' inside a member name can never
 *    collide with the separator or an escape (`/a/b` → `f-a-b`,
 *    `/a-b` → `f-a_45_b`);
 *  - member ids carry the structural marker `f-`, so the root
 *    sentinel lives in a DISJOINT namespace: a member named `root`
 *    (`<prefix>--f-root`) can never collide with the root itself
 *    (`<prefix>--root`), and an empty member name (`<prefix>--f-`) is
 *    distinct from both.
 * @param {string} prefix
 * @param {string} pointer
 * @returns {string}
 */
function pointerId(prefix, pointer) {
  if (pointer === '') return `${prefix}--root`;
  const safe = pointer.slice(1)
    .replace(/[^A-Za-z0-9/]/gu, (ch) => `_${ch.codePointAt(0)}_`)
    .replace(/\//g, '-');
  return `${prefix}--f-${safe}`;
}

/**
 * @param {FormField} field
 * @param {string} pointer - The concrete RFC 6901 pointer of this node
 *   (segments encoded with `encodeJSONPointerSegment`, the walk
 *   convention shared with the model, rule and validation pointers).
 * @param {any} raw - The data cursor at this field (before computed values).
 * @param {Record<string, any>} ruleState
 * @param {Record<string, any>} fieldErrors
 * @param {boolean} element
 * @param {boolean} removable
 * @param {ReturnType<typeof compileSession> | null} [session]
 * @param {any} [initialValue] - The baseline cursor at this field.
 * @param {boolean} [underWriteOnly] - Whether an enclosing node is write-only.
 * @returns {FormViewNode|null}
 */
function buildNode(field, pointer, raw, ruleState, fieldErrors, element, removable, session = null, initialValue = undefined, underWriteOnly = false) {
  const rs = ruleState[pointer];
  if (rs !== undefined && rs.visible === false) return null;

  let value = field.kind === 'const' ? field.constValue : raw;
  if (rs !== undefined && rs.computed !== undefined) value = rs.computed;
  // a write-only value is written, never shown: the render tree holds
  // none, at this node or below it, nor in an enclosing node's value
  const writeOnly = underWriteOnly || field.writeOnly === true;
  if (writeOnly) value = undefined;
  else if (holdsWriteOnly(field)) value = withoutWriteOnly(field, value);

  /** @type {string[]} */
  const errors = [];
  const fe = fieldErrors[pointer];
  if (fe !== undefined) {
    for (const e of fe) errors.push(e.message);
  }
  if (rs !== undefined && rs.errors !== undefined) {
    for (const e of rs.errors) errors.push(e.message);
  }

  /** @type {FormViewNode} */
  const node = {
    pointer,
    key: field.key ?? '',
    label: field.label ?? '',
    description: field.description ?? null,
    kind: field.kind,
    control: field.control,
    required: field.required === true,
    readOnly: field.readOnly === true,
    writeOnly,
    enabled: rs === undefined || rs.enabled !== false,
    placeholder: field.placeholder ?? null,
    preview: field.preview ?? null,
    value: value === undefined ? null : value,
    options: null,
    errors,
    element,
    removable,
    children: null,
    items: null,
    addValue: undefined,
  };

  if (field.control === 'json') {
    // the editable text for a structured value: precomputed here so the
    // renderer needs no encoder, mirroring how `options` are precomputed
    node.json = node.value === null || node.value === undefined
      ? ''
      : jsonTextOf(node.value, 2);
  }

  if (DATE_CONTROLS.has(field.control)) {
    // the picker's own bounds: a date-family control refuses an
    // out-of-range date itself when it carries the schema's inclusive
    // bounds as `min`/`max` (HTML has no exclusive date bounds, so
    // those stay a submit-time check)
    /** @type {{formatMinimum?: any, formatMaximum?: any}} */
    const bounds = {};
    const c = /** @type {Record<string, any>} */ (field.constraints ?? EMPTY_STATE);
    if (c.formatMinimum !== undefined) bounds.formatMinimum = c.formatMinimum;
    if (c.formatMaximum !== undefined) bounds.formatMaximum = c.formatMaximum;
    node.constraints = bounds;
  }

  if (field.enumValues !== null && field.enumValues !== undefined) {
    node.options = field.enumValues.map((v, i) => ({
      value: v,
      // `key` is the JSON text of `value`: a DOM select carries strings,
      // so a renderer needs something reversible to put in the control
      // and hand back. Encoding here keeps the round trip lossless for
      // number, boolean and null enums, which `String(v)` is not, and
      // for a bigint option (`5n`), which `parseFieldInput` and
      // `parseJsonText` read back.
      key: jsonTextOf(v) ?? 'null',
      label: field.enumLabels?.[i] ?? String(v),
      selected: !writeOnly && equalsJson(v, node.value),
    }));
  }

  if (session !== null) {
    node.id = pointerId(session.idPrefix, pointer);
    node.touched = session.touched.has(pointer);
    const server = session.serverErrors.get(pointer);
    node.serverErrors = server !== undefined ? server.slice() : [];
    session.errorCount += errors.length;
    session.serverErrorCount += node.serverErrors.length;
    node.describedBy = errors.length > 0 || node.serverErrors.length > 0
      ? `${node.id}-error`
      : null;
    if (session.hasInitial) {
      // presence-aware: adding or removing a member whose value is
      // null is a membership change, so it is dirty
      node.dirty = (initialValue === undefined) !== (raw === undefined)
        || (initialValue !== undefined && !equalsJson(initialValue, raw));
    }
    else {
      node.dirty = false;
    }
  }

  if (field.children !== null && field.children !== undefined) {
    const children = [];
    for (const child of field.children) {
      const segment = `/${encodeJSONPointerSegment(child.key)}`;
      const built = buildNode(
        child, pointer + segment, getValueAtPointer(raw, segment), ruleState,
        fieldErrors, false, false, session,
        session?.hasInitial ? getValueAtPointer(initialValue, segment) : undefined, writeOnly);
      if (built !== null) children.push(built);
    }
    node.children = children;
  }

  if (field.kind === 'array') {
    const array = Array.isArray(raw) ? raw : [];
    const items = [];
    for (let i = 0; i < array.length; i++) {
      const template = field.tuple !== null && field.tuple !== undefined && i < field.tuple.length
        ? field.tuple[i]
        : field.item;
      if (template === null || template === undefined) break;
      const isTupleSlot = field.tuple !== null && field.tuple !== undefined && i < field.tuple.length;
      // A tuple slot is removable only as the array's LAST element:
      // dropping one from the middle would slide every later value into
      // a slot with a different schema. Whether the shortened tuple is
      // still valid is `minItems`' answer to give, not this layer's.
      const removable = !isTupleSlot || i === array.length - 1;
      const built = buildNode(
        template, `${pointer}/${i}`, array[i], ruleState, fieldErrors, true, removable, session,
        session?.hasInitial ? getValueAtPointer(initialValue, `/${i}`) : undefined, writeOnly);
      if (built !== null) items.push(built);
    }
    node.items = items;
    if (field.tuple !== null && field.tuple !== undefined && array.length < field.tuple.length) {
      // a tuple shorter than its schema grows one slot at a time, each
      // starting from ITS OWN template — that is what makes a tuple
      // loaded short (or absent) fillable at all
      node.addValue = createItemValue(field.tuple[array.length]) ?? null;
    }
    else if (field.item !== null && field.item !== undefined) {
      node.addValue = createItemValue(field.item) ?? null;
    }
  }

  return node;
}
