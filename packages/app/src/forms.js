//@ts-check
/**
 * @file The standard form rules — the shipped JSLT rule set that renders
 * any `@jarenjs/forms` view model (`buildFormViewModel`) to vnodes, and
 * the standard action documents that write user input back into the
 * state. Everything both factories return is PLAIN JSON: no functions,
 * no imports from forms — the rules dispatch on the view-model *shape*
 * (JSONPath filter selectors on `control`), which is the whole point of
 * the format stack.
 *
 * Wiring (see the README for the complete walkthrough):
 *
 *   view:    [...createFormView(), { match: '$', body: [..., { $apply: '$.form' }] }]
 *   actions: { ...createFormActions({ dataPointer: '/data' }) }
 *   options: { viewModel: (state) => ({ form: buildFormViewModel(model, state.data, { rules }) }) }
 *
 * A DOM control's value is a STRING, and two of these controls carry
 * something else: a select over a non-string enum, and the `json`
 * editor over an arbitrary value. Both round-trip through the JSON text
 * the view model precomputes (`option.key`) or the operator types, and
 * both decode it in a registered event-field extractor —
 * {@link formEventFields}, the format's one sanctioned place for host
 * JavaScript at the DOM boundary (APP-FORMAT §5.4). A host that renders
 * these controls MUST register them.
 *
 * A cleared text or number control removes its member (an empty control
 * means absent), unless the actions are made with `cleared: 'empty'`,
 * which writes `''` or `null` instead; a cleared array element keeps its
 * slot in both modes. Every control shows the state: the text family and
 * the textarea are controlled and write on every keystroke, and the
 * `json` editor, which commits on `change`, is keyed by its text — a new
 * value is a new editor, focused or not, and a render that leaves the
 * value alone keeps what the operator is typing.
 * The remaining limitation: standard actions require intermediate
 * object/array containers to exist in the data. `createInitialData`
 * supplies those containers for a new form; loaded documents must supply
 * them too.
 */
import { refuseUnknownMembers } from '@jarenjs/core/object';
import { formChromeLabels } from '@jarenjs/core/message';
import { describeOption } from './errors.js';

/** The default action names shared by both factories and the function renderer. */
export const DEFAULT_ACTIONS = Object.freeze({
  input: 'form/input',
  check: 'form/check',
  number: 'form/number',
  json: 'form/json',
  add: 'form/add',
  remove: 'form/remove',
});

/**
 * The `$event` field name both JSON-carrying controls request.
 * @see formEventFields
 */
export const JSON_FIELD = 'formJsonValue';

/**
 * The event-field extractors the standard form controls need, for
 * `createApp`'s `eventFields` (APP-FORMAT §5.4).
 *
 * One extractor, `formJsonValue`: the control's value parsed as JSON.
 * A select carries `option.key` (the view model's JSON text for the
 * typed enum value) and the `json` editor carries whatever the operator
 * typed. Unparsable text yields `null` rather than throwing, so a
 * half-typed JSON document is a validation problem instead of a dispatch
 * error: the field holds `null` — over a stored value that is a new
 * value, which empties the editor — and its errors say why when its
 * schema refuses `null`; `json` fields therefore want a schema that
 * rejects `null` if absence is not acceptable.
 *
 * @example
 * createApp(doc, { node, eventFields: { ...formEventFields() } });
 *
 * @returns {Record<string, (event: any) => any>}
 */
export function formEventFields() {
  return {
    [JSON_FIELD]: (event) => {
      const raw = event?.target?.value;
      if (typeof raw !== 'string' || raw.trim() === '') return null;
      try {
        return JSON.parse(raw);
      }
      catch {
        return null;
      }
    },
  };
}

/**
 * Options shared by `createFormView` / `createFormActions`.
 * @typedef {Object} FormViewOptions
 * @property {string} [root] - JSONPath of the form view-model node inside
 *   the view input document (default `'$.form'`).
 * @property {string} [classPrefix] - CSS class prefix (default `'jaren-form'`).
 * @property {Record<string, string>} [actions] - Overrides for the
 *   standard action names (`input`/`check`/`number`/`add`/`remove`).
 * @property {string} [addLabel] - Add-item button text (default `'+'`).
 * @property {string} [removeLabel] - Remove-item button text (default `'×'`).
 * @property {string} [requiredMarker] - Decorative required marker (default `'*'`).
 * @property {{addItem?: string, removeItem?: string, jsonPlaceholder?: string}} [labels] - Accessible
 *   names for the symbol buttons and the JSON editor's hint. `@jarenjs/forms`'
 *   `formChromeLabels(catalog)` resolves them from a message catalog;
 *   a member absent falls back to `messages`, then to English.
 * @property {Readonly<Record<string, unknown>>} [messages] - The reader's
 *   compiled `@jarenjs/locales` pack (or any compiled catalog), read once,
 *   when the view is built, for the `form/addItem`, `form/removeItem` and
 *   `form/jsonPlaceholder` words `labels` does not give. Absent: English.
 * @property {string} [labelsPath] - JSONPath (`$.`-rooted, like `root`) of
 *   a `{addItem, removeItem, jsonPlaceholder}` object inside the view input
 *   document, read at render time: the stylesheet is built once, so a host
 *   whose language changes while the form is open puts the current
 *   `formChromeLabels(catalog)` there. A member it lacks falls back to
 *   `labels`, then to `messages`, then to English.
 * @property {string} [dataPointer] - (actions) JSON Pointer to the form
 *   data inside the app state (default `'/data'`).
 * @property {'remove' | 'empty'} [cleared] - (actions) What a cleared
 *   text or number control writes: `'remove'` (default) removes its
 *   member, so `required` reports it missing; `'empty'` writes `''` from
 *   a text control and `null` from a number control.
 */

/**
 * Every {@link FormViewOptions} member: one options object may serve
 * both factories, so each accepts the other's members and ignores them.
 */
export const FORM_OPTIONS = ['root', 'classPrefix', 'actions', 'addLabel', 'removeLabel', 'requiredMarker', 'labels', 'labelsPath', 'messages', 'dataPointer', 'cleared'];

/**
 * Refuse options either factory would misread: a value that is not an
 * object (`null` crashed, and a string, an array or a function read as
 * no options, so a data pointer or a root passed bare was dropped) and a
 * member outside {@link FormViewOptions}, naming the nearest one (a
 * misspelt `cleared` left every cleared control removing its member,
 * and a misspelt `classPrefix` rendered the default classes, without a
 * word). Any other object is read as before, a class instance's and an
 * inherited member included, and a member that is `undefined` or `null`
 * is absent, as both factories read every member.
 * @param {string} factory - the factory's name, which a refusal leads with
 * @param {unknown} options
 * @returns {Record<string, any>} the options
 */
function checkFormOptions(factory, options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${factory}: options must be an object, got ${describeOption(options)}`);
  }
  const members = /** @type {Record<string, any>} */ (options);
  refuseUnknownMembers(members, FORM_OPTIONS, (key, hint) => new TypeError(`${factory}: unknown option '${key}'${hint}`));
  return members;
}

/**
 * The `labelsPath` option: absent, or a `$.`-rooted JSONPath the
 * stylesheet can read from the document root (`$root`).
 * @param {unknown} path
 * @returns {string | null} the path, or null when absent
 * @throws {TypeError} when the path is not a `$.`-rooted string
 */
function checkLabelsPath(path) {
  if (path === undefined || path === null) return null;
  if (typeof path !== 'string' || !path.startsWith('$.')) {
    throw new TypeError(`createFormView: options.labelsPath must be a JSONPath starting with '$.', got ${describeOption(path)}`);
  }
  return path;
}

/** The ids the form view reads from its `messages`. */
const CHROME_IDS = ['form/addItem', 'form/removeItem', 'form/jsonPlaceholder', 'form/secretConfigured', 'form/secretMissing', 'form/secretClear', 'form/configured', 'form/notConfigured'];

/**
 * The `messages` option: absent, or a compiled catalog object. A pack not
 * yet compiled holds template strings, which would fail at the first
 * render call, so an id the view reads that is no function is refused by
 * name.
 * @param {unknown} messages
 * @param {string} [factory] - the name a refusal leads with
 * @returns {Readonly<Record<string, any>> | undefined} the catalog, or undefined when absent
 * @throws {TypeError} when the catalog is not an object, or holds a chrome id that is no function
 */
export function checkMessages(messages, factory = 'createFormView') {
  if (messages === undefined || messages === null) return undefined;
  if (typeof messages !== 'object' || Array.isArray(messages)) {
    throw new TypeError(`${factory}: options.messages must be a compiled message catalog, got ${describeOption(messages)}`);
  }
  const catalog = /** @type {Readonly<Record<string, any>>} */ (messages);
  for (const id of CHROME_IDS) {
    if (Object.hasOwn(catalog, id) && typeof catalog[id] !== 'function') {
      throw new TypeError(`${factory}: options.messages must be a compiled message catalog (compileMessageCatalog), got ${describeOption(catalog[id])} at '${id}'`);
    }
  }
  return catalog;
}

/**
 * Refuse options the actions would misread: those {@link checkFormOptions}
 * refuses, and a `cleared` that is neither `'remove'` nor `'empty'`.
 * @param {unknown} options
 * @returns {'remove' | 'empty'} the cleared mode
 */
function checkFormActionOptions(options) {
  const cleared = checkFormOptions('createFormActions', options).cleared ?? 'remove';
  if (cleared !== 'remove' && cleared !== 'empty') {
    throw new TypeError(`createFormActions: options.cleared must be 'remove' or 'empty', got ${describeOption(cleared)}`);
  }
  return cleared;
}

/**
 * The standard form rule set: a JSLT rule array rendering a
 * `buildFormViewModel` tree. Concatenate it into an app's view
 * stylesheet and `{"$apply": "<root>"}` the form node from a page rule.
 *
 * Every {@link FormViewOptions} member is accepted, so one options object
 * can serve both factories; `cleared` and `dataPointer` are the actions'
 * and are not read here, so `createFormActions` is the one to check
 * `cleared`.
 *
 * @param {FormViewOptions} [options]
 * @returns {any[]} A JSLT rule array (plain JSON).
 * @throws {TypeError} when `options` is not an object or names a member
 *   outside {@link FormViewOptions}.
 */
export function createFormView(options = {}) {
  checkFormOptions('createFormView', options);
  const root = options.root ?? '$.form';
  const cls = options.classPrefix ?? 'jaren-form';
  const act = { ...DEFAULT_ACTIONS, ...options.actions };
  const labels = { ...formChromeLabels(checkMessages(options.messages)), ...options.labels };
  const labelsPath = checkLabelsPath(options.labelsPath);
  /**
   * One chrome label: the fixed text, or the document's label at render
   * time with the fixed text as its fallback.
   * @param {'addItem' | 'removeItem' | 'jsonPlaceholder'} name
   */
  const label = (name) => (labelsPath === null
    ? { $const: labels[name] }
    : { $default: [`$root${labelsPath.slice(1)}.${name}`, { $const: labels[name] }] });
  /** Match any view-model node under `root` with the given control. */
  const ctl = (control) => `${root}..[?@.control == '${control}']`;

  // a write-only control is uncontrolled: it carries no value, so the
  // view never sets one and the operator's typing stays put (the view
  // model holds no value for it to show anyway)
  const shown = { $if: [{ $not: '$.writeOnly' }, '$.value'] };
  const disabled = { $not: '$.enabled' };
  // Selects, checkboxes and collection controls have no readonly mode.
  // Disabling their fieldset also prevents edits through child controls.
  const writeDisabled = { $or: [disabled, '$.readOnly'] };

  /** One removal control for scalar and collection array elements. */
  const remove = { $if: ['$.removable',
    ['button', {
      type: 'button',
      class: `${cls}-remove`,
      // the glyph is decoration; the accessible name is the label
      'aria-label': label('removeItem'),
      title: label('removeItem'),
      disabled: writeDisabled,
      on: { click: { action: act.remove, with: { pointer: '$.pointer' } } },
    }, { $const: options.removeLabel ?? '×' }]] };

  /** The shared field chrome around one control vnode. */
  const field = (control) => ['div', { class: `${cls}-field`, 'data-pointer': '$.pointer' },
    ['label', {},
      '$.label',
      { $if: ['$.required', ['span', { class: `${cls}-required`, 'aria-hidden': 'true' }, { $const: ` ${options.requiredMarker ?? '*'}` }]] },
      control,
    ],
    { $if: ['$.description', ['p', { class: `${cls}-description` }, '$.description']] },
    [{ $apply: '$.errors[*]' }],
    remove,
  ];

  // every write binding carries the element flag: the standard actions
  // pick RFC 6902 `replace` for array elements (where `add` would
  // insert) and `add` for object members (set-or-replace)
  const writeWith = { pointer: '$.pointer', element: '$.element' };

  /** A typed `<input>` control with the standard input binding. */
  const textInput = (type, action) => ['input', {
    type,
    value: shown,
    placeholder: '$.placeholder',
    readonly: '$.readOnly',
    disabled,
    'aria-required': { $if: ['$.required', 'true'] },
    on: { input: { action, with: writeWith } },
  }];

  /**
   * A date-family `<input>`: the text-input binding plus the schema's
   * date bounds as `min`/`max`, so the picker itself refuses an
   * out-of-range date instead of the user finding out on submit. An
   * absent bound evaluates to the empty sequence, which omits the
   * attribute. HTML has no exclusive date bounds, so
   * `formatExclusive*` stays a submit-time check.
   */
  const dateInput = (type, action) => ['input', {
    type,
    value: shown,
    placeholder: '$.placeholder',
    readonly: '$.readOnly',
    disabled,
    'aria-required': { $if: ['$.required', 'true'] },
    min: '$.constraints.formatMinimum',
    max: '$.constraints.formatMaximum',
    on: { input: { action, with: writeWith } },
  }];

  const rules = [
    // the form root: a section holding the top-level fields
    {
      match: root,
      body: ['section', { class: cls },
        { $if: ['$.label', ['h3', { class: `${cls}-title` }, '$.label']] },
        { $if: ['$.description', ['p', { class: `${cls}-description` }, '$.description']] },
        [{ $apply: '$.children[*]' }],
        [{ $apply: '$.items[*]' }],
      ],
    },
    // nested objects: a fieldset group
    {
      match: ctl('object'),
      body: ['fieldset', { class: `${cls}-group`, 'data-pointer': '$.pointer', disabled: writeDisabled },
        { $if: ['$.label', ['legend', {}, '$.label']] },
        { $if: ['$.description', ['p', { class: `${cls}-description` }, '$.description']] },
        [{ $apply: '$.children[*]' }],
        [{ $apply: '$.errors[*]' }],
        remove,
      ],
    },
    // arrays: expanded items plus the add-item button
    {
      match: ctl('array'),
      body: ['fieldset', { class: `${cls}-array`, 'data-pointer': '$.pointer', disabled: writeDisabled },
        { $if: ['$.label', ['legend', {}, '$.label']] },
        { $if: ['$.description', ['p', { class: `${cls}-description` }, '$.description']] },
        [{ $apply: '$.items[*]' }],
        { $if: [{ $exists: '$.addValue' },
          ['button', {
            type: 'button',
            class: `${cls}-add`,
            'aria-label': label('addItem'),
            title: label('addItem'),
            disabled: writeDisabled,
            on: { click: { action: act.add, with: { pointer: '$.pointer', value: '$.addValue' } } },
          }, { $const: options.addLabel ?? '+' }]] },
        [{ $apply: '$.errors[*]' }],
        remove,
      ],
    },
    // one error line per message, read in its own direction (an Arabic
    // message with a Latin member name)
    {
      match: `${root}..errors[*]`,
      body: ['p', { class: `${cls}-error`, role: 'alert', dir: 'auto' }, '$'],
    },
    // select: options are precomputed by the view model, and carry the
    // JSON text of their typed value so the round trip survives the DOM
    {
      match: `${root}..options[*]`,
      body: ['option', { value: '$.key', selected: '$.selected' }, '$.label'],
    },
    {
      match: ctl('select'),
      body: field(['select', {
        disabled: writeDisabled,
        'aria-required': { $if: ['$.required', 'true'] },
        on: {
          change: { action: act.json, with: writeWith, event: [JSON_FIELD] },
        },
      }, [{ $apply: '$.options[*]' }]]),
    },
    // boolean: checkbox with the checked binding
    {
      match: ctl('checkbox'),
      body: field(['input', {
        type: 'checkbox',
        checked: shown,
        disabled: writeDisabled,
        'aria-required': { $if: ['$.required', 'true'] },
        on: { change: { action: act.check, with: writeWith } },
      }]),
    },
    // free text: a controlled textarea, as the text inputs are. It writes
    // on every keystroke, so the value it shows is the state's; a text
    // child would only be its default, which an edited textarea ignores
    {
      match: ctl('textarea'),
      body: field(['textarea', {
        value: shown,
        placeholder: '$.placeholder',
        'aria-required': { $if: ['$.required', 'true'] },
        readonly: '$.readOnly',
        disabled,
        on: { input: { action: act.input, with: writeWith } },
      }]),
    },
    // numbers: the standard number action reads HTML floating-point text
    { match: ctl('number'), body: field(textInput('number', act.number)) },
    // fixed values render as text
    { match: ctl('const'), body: field(['span', { class: `${cls}-const` }, '$.value']) },
    // structured values: a JSON text editor. The view model precomputes
    // the text (`json`), so the control needs no encoder of its own. The
    // editor commits on `change`, so it is not controlled — a render
    // while the operator types would put the state's text back over
    // theirs — and the text is its key instead: a new value (an item
    // moved up, data replaced, a commit stored) is a new editor showing
    // it, and a render that leaves the value alone keeps what is typed.
    {
      match: ctl('json'),
      body: field(['textarea', {
        key: '$.json',
        class: `${cls}-json`,
        rows: 4,
        spellcheck: 'false',
        placeholder: label('jsonPlaceholder'),
        'aria-description': label('jsonPlaceholder'),
        'aria-required': { $if: ['$.required', 'true'] },
        readonly: '$.readOnly',
        disabled,
        on: { change: { action: act.json, with: writeWith, event: [JSON_FIELD] } },
      }, '$.json']),
    },
  ];

  // the text-input family: one rule per control, all through act.input
  for (const type of ['text', 'email', 'url', 'password', 'color']) {
    rules.push({ match: ctl(type), body: field(textInput(type, act.input)) });
  }
  // the date family, which additionally carries its bounds
  for (const type of ['date', 'datetime-local', 'time']) {
    rules.push({ match: ctl(type), body: field(dateInput(type, act.input)) });
  }
  return rules;
}

/**
 * The value a number control's event carries, as the standard number
 * action reads it: a JSON-in-JSON expression over `$event.value` that
 * yields the number the control's text spells, or `null` when the control
 * is cleared. An app whose own actions write a number control (another
 * target, another clearing rule) reads it with this expression, so it
 * accepts exactly the text the standard action does.
 *
 * An `<input type=number>` hands over HTML floating-point text (`.5`,
 * `-.5`, `01`), which is wider than the RFC 8259 numbers `$number` reads.
 * A string that starts with a digit or a point (after an optional `-`) is
 * normalised: the sign is split off, the leading zeros are stripped, a `0`
 * is restored when no digit leads, and the sign is applied again; what is
 * still not a number (`.`, `5.`) is refused by `$number`. Anything else (a
 * number a host hands over, `-`, an exponent with no mantissa such as
 * `e5`) is read by `$number` as it always was. A number a host hands over
 * is read as itself, `0` included: a value is read when it is true or
 * equals `0` (`-0` equals `0`, `NaN` equals nothing), so only the empty
 * string, `null`, `false`, `NaN` and no value at all leave the control
 * cleared.
 */
export const FORM_NUMBER_VALUE = Object.freeze({
  $if: [{ $or: ['$event.value', { $eq: ['$event.value', 0] }] },
    { $if: [{ $and: [{ '$is-string': '$event.value' }, { $match: ['$event.value', '-?[0-9.].*'] }] },
      {
        $let: {
          neg: { '$starts-with': ['$event.value', '-'] },
          z: { $replace: [{ $replace: ['$event.value', '^-', ''] }, '^0+', ''] },
          abs: { $if: [{ $match: ['$z', '[1-9].*'] }, '$z', { $concat: ['0', '$z'] }] },
          n: { $number: '$abs' },
        },
        $return: { $if: ['$neg', { $neg: '$n' }, '$n'] },
      },
      { $number: '$event.value' }] },
    null],
});

/**
 * The standard form actions: named query documents that write user
 * input into the form data at `dataPointer + payload.pointer`. RFC 6902
 * `add` is set-or-replace for object members, so untouched (absent)
 * fields are created on first input.
 *
 * `options.cleared` decides what a cleared text or number control
 * writes (APP-FORMAT §3.4): by default (`'remove'`) it removes its
 * member, so `required` reports it missing; `'empty'` writes `''` from a
 * text control and `null` from a number control. Every other write is
 * the same in both modes: a cleared array element keeps its slot (`''`
 * or `null`), a checkbox writes `false`, and the select and the `json`
 * editor write what {@link formEventFields} decodes (`null` for empty
 * text). A number control is cleared by the empty string (what an empty
 * `<input type=number>` hands over), `null`, `false`, `NaN` or no value;
 * a number a host hands over is written as itself, `0` and `-0`
 * included.
 *
 * Every {@link FormViewOptions} member is accepted, so one options object
 * can serve both factories.
 *
 * @param {FormViewOptions} [options]
 * @returns {Record<string, any>} An `actions` fragment (plain JSON) to
 *   spread into an app document.
 * @throws {TypeError} when `options` is not an object, names a member
 *   outside {@link FormViewOptions}, or holds a `cleared` other than
 *   `'remove'` or `'empty'`.
 */
export function createFormActions(options = {}) {
  const cleared = checkFormActionOptions(options);
  const dataPointer = options.dataPointer ?? '/data';
  const act = { ...DEFAULT_ACTIONS, ...options.actions };
  const target = { $concat: [dataPointer, '$payload.pointer'] };
  // RFC 6902: `add` on an array index INSERTS (shifting later elements);
  // element nodes must be written with `replace` instead. The view-model
  // `element` flag travels through the binding payload.
  const writeOp = { $if: ['$payload.element', 'replace', 'add'] };
  // By default a cleared text or number control removes its member: an
  // empty control means absent, as `parseFieldInput('')` says, so a
  // required member is reported missing rather than satisfied by `''` or
  // `null`. The write comes first and the second op settles it: `remove`
  // when the control is cleared, else a `test` of the value just written,
  // which cannot fail. Writing first makes clearing total: RFC 6902
  // refuses to remove a member that is already absent. An array element
  // cannot be absent without renumbering the ones after it, so a cleared
  // element keeps its slot: `''` from a text control, `null` from a number
  // control. A text control is cleared when it hands over the empty
  // string, which is false (QUERY-FORMAT §2.2), and a number control when
  // it read no number, so "cleared, and not an element" is one `$or`: the
  // actions ship inside app documents and share links, so they stay
  // small. Under `cleared: 'empty'` the write stands alone and leaves `''`
  // from a text control and `null` from a number control, for a host that
  // reads the member as text or as a nullable number.
  /** A text or number control's write of `value`, then, when a cleared control removes its member, the op that settles it: a `test` while `kept` holds or the target is an element, else `remove`.
   * @param {string} value @param {any} kept */
  const writeControl = (value, kept) => (cleared === 'remove'
    ? [{ op: writeOp, path: target, value }, { op: { $if: [{ $or: [kept, '$payload.element'] }, 'test', 'remove'] }, path: target, value }]
    : [{ op: writeOp, path: target, value }]);
  return {
    [act.input]: {
      patch: writeControl('$event.value', '$event.value'),
    },
    [act.check]: {
      patch: [{ op: writeOp, path: target, value: '$event.checked' }],
    },
    [act.number]: {
      $let: { v: FORM_NUMBER_VALUE },
      $return: {
        patch: writeControl('$v', { '$is-number': '$v' }),
      },
    },
    // the two JSON-carrying controls (typed select, json editor) share
    // one action: the extractor already produced a JSON value
    [act.json]: {
      patch: [{ op: writeOp, path: target, value: `$event.${JSON_FIELD}` }],
    },
    [act.add]: {
      patch: [{
        op: 'add',
        path: { $concat: [dataPointer, '$payload.pointer', '/-'] },
        value: '$payload.value',
      }],
    },
    [act.remove]: {
      patch: [{ op: 'remove', path: target }],
    },
  };
}
