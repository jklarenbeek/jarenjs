//@ts-check
/**
 * @file The form renderer as a function: a `buildFormViewModel` tree in,
 * a plain vnode out, for a host that computes its whole view as vnodes
 * (one splice of a view-model member) and has no stylesheet slot for a
 * form. With default options its output is the vnode the standard form
 * rules (`createFormView`) render for the same tree, so the classes, the
 * standard action bindings and the `formJsonValue` event field are the
 * same contract, and `createFormActions` writes what it binds.
 *
 * Three hooks and one option carry what a schema cannot say: `bind`
 * (the host's own actions), `secret` (the state around a write-only
 * field: configured, clearing, the save epoch), `override` (a subtree
 * the host draws or leaves out) and `noneLabel` (the label of a `null`
 * option). Every hook is handed the call's `context` (the host state a
 * render reads) as its last argument, so a hook can stay a pure
 * function. The output is plain JSON: every binding is a payload, never
 * a function.
 * `createFormRenderer` keeps the previous output per pointer, so a
 * subtree whose vnode did not change is the same reference as before
 * and the view diff skips it.
 */
import { refuseUnknownMembers, equalsJson } from '@jarenjs/core/object';
import { formChromeLabels, formChromeMessagesEn } from '@jarenjs/core/message';
import { describeOption } from './errors.js';
import { DEFAULT_ACTIONS, JSON_FIELD, FORM_OPTIONS, checkMessages } from './forms.js';

/**
 * Which standard binding a control or button carries, as `bind` is
 * asked for it: `input` (the text family, the textarea and the date
 * family), `number`, `check` (a checkbox), `json` (a select and the JSON
 * editor, whose event carries `formJsonValue`), `add`, `remove`, and
 * `clear` (the clear checkbox of a write-only field, which has no
 * standard binding).
 * @typedef {'input' | 'number' | 'check' | 'json' | 'add' | 'remove' | 'clear'} FormBindingKind
 */

/**
 * The host state around one write-only field, which its schema cannot
 * hold.
 * @typedef {Object} FormSecretState
 * @property {boolean} configured - Whether a value is stored.
 * @property {boolean} [clearing] - Whether the clear checkbox is checked.
 * @property {string | number} [epoch] - A value the host changes after
 *   each save: the input is keyed by it, so a new epoch mounts a blank
 *   input.
 */

/**
 * Options for `renderFormView` and `createFormRenderer`: every
 * `createFormView` option (one options object may serve both; `root`,
 * `labelsPath`, `dataPointer` and `cleared` are not read here, since a
 * function renderer is handed its tree and its words at each call), and
 * the hooks.
 * @typedef {Object} FormRenderOptions
 * @property {string} [classPrefix] - CSS class prefix (default `'jaren-form'`).
 * @property {Record<string, string>} [actions] - Overrides for the standard action names.
 * @property {string} [addLabel] - Add-item button text (default `'+'`).
 * @property {string} [removeLabel] - Remove-item button text (default `'×'`).
 * @property {string} [requiredMarker] - Decorative required marker (default `'*'`).
 * @property {FormRenderLabels} [labels] - Accessible names and the
 *   write-only words; a member absent falls back to `messages`, then to English.
 * @property {Readonly<Record<string, unknown>>} [messages] - A compiled
 *   catalog (an `@jarenjs/locales` pack) for the add, remove and JSON
 *   words and the write-only words (`form/secretConfigured`,
 *   `form/secretMissing`, `form/secretClear`, `form/configured`,
 *   `form/notConfigured`).
 * @property {(node: any, kind: FormBindingKind, context: any) => any} [bind] - The
 *   binding a control or button carries: return a binding (an action
 *   name, or `{ action, with?, event? }`) to use it, `undefined` for the
 *   standard one, `null` for none.
 * @property {(node: any, context: any) => FormSecretState | undefined | null} [secret] -
 *   The state around a write-only field (`node.writeOnly`): given, the
 *   field renders as a write-only input (never a value, a placeholder
 *   saying whether one is stored, a badge, and a clear checkbox when
 *   `bind(node, 'clear')` gives a binding); `undefined` or `null`, as
 *   any other field.
 * @property {(node: any, context: any) => any} [override] - A subtree the host draws:
 *   return a vnode to put in the node's place, `null` to leave it out,
 *   `undefined` to render it.
 * @property {string} [noneLabel] - The label of an option whose value
 *   is `null` (default: the view model's, `'null'`).
 * @property {string} [root] - Not read here.
 * @property {string} [labelsPath] - Not read here.
 * @property {string} [dataPointer] - Not read here.
 * @property {'remove' | 'empty'} [cleared] - Not read here.
 */

/**
 * @typedef {Object} FormRenderLabels
 * @property {string} [addItem]
 * @property {string} [removeItem]
 * @property {string} [jsonPlaceholder]
 * @property {string} [secretConfigured] - A stored write-only field's placeholder.
 * @property {string} [secretMissing] - An empty write-only field's placeholder.
 * @property {string} [secretClear] - The clear checkbox's text; `{label}` is the field's label.
 * @property {string} [configured] - The badge of a stored write-only field.
 * @property {string} [notConfigured] - The badge of an empty one.
 */

/** The renderer's own options, beside the shared form options. */
const RENDER_OPTIONS = [...FORM_OPTIONS, 'bind', 'secret', 'override', 'noneLabel'];

const HOOKS = ['bind', 'secret', 'override'];

/** The text-entry controls a write-only field renders as an input of. */
const TEXT_TYPES = new Set(['text', 'email', 'url', 'password', 'color']);
const DATE_TYPES = new Set(['date', 'datetime-local', 'time']);

/**
 * Refuse options the renderer would misread, as the stylesheet factory does.
 * @param {string} factory
 * @param {unknown} options
 * @returns {FormRenderOptions}
 */
function checkRenderOptions(factory, options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${factory}: options must be an object, got ${describeOption(options)}`);
  }
  const members = /** @type {Record<string, any>} */ (options);
  refuseUnknownMembers(members, RENDER_OPTIONS, (key, hint) => new TypeError(`${factory}: unknown option '${key}'${hint}`));
  for (const hook of HOOKS) {
    if (members[hook] !== undefined && members[hook] !== null && typeof members[hook] !== 'function') {
      throw new TypeError(`${factory}: options.${hook} must be a function, got ${describeOption(members[hook])}`);
    }
  }
  if (members.noneLabel !== undefined && members.noneLabel !== null && typeof members.noneLabel !== 'string') {
    throw new TypeError(`${factory}: options.noneLabel must be a string, got ${describeOption(members.noneLabel)}`);
  }
  return /** @type {FormRenderOptions} */ (members);
}

/**
 * The renderer for one options object.
 * @param {string} factory
 * @param {FormRenderOptions} options
 * @param {((pointer: string, vnode: any) => any) | null} intern - keeps
 *   an equal vnode's previous reference; null renders fresh
 * @returns {(tree: any, context?: any) => any}
 */
function makeRenderer(factory, options, intern) {
  const cls = options.classPrefix ?? 'jaren-form';
  const act = { ...DEFAULT_ACTIONS, ...options.actions };
  const catalog = checkMessages(options.messages, factory);
  const labels = { ...formChromeLabels(catalog), ...options.labels };
  /**
   * A write-only word: the `labels` member, else the catalog's
   * `form/<name>` message, else its English, with `{label}` for the
   * field's label.
   * @param {'secretConfigured' | 'secretMissing' | 'secretClear' | 'configured' | 'notConfigured'} name
   * @param {string} [label]
   */
  const secretWord = (name, label = '') => {
    const given = options.labels?.[name];
    if (typeof given === 'string') return given.split('{label}').join(label);
    const id = /** @type {keyof typeof formChromeMessagesEn} */ (`form/${name}`);
    if (catalog !== undefined && Object.hasOwn(catalog, id)) return catalog[id]({ label });
    return formChromeMessagesEn[id].split('{label}').join(label);
  };
  const addLabel = options.addLabel ?? '+';
  const removeLabel = options.removeLabel ?? '×';
  const requiredMarker = ` ${options.requiredMarker ?? '*'}`;
  const { bind, secret, override } = options;
  const noneLabel = options.noneLabel ?? null;
  /** The call's context, handed to every hook. @type {any} */
  let context;

  /**
   * The binding a control carries: the host's, or the standard one.
   * @param {any} node @param {FormBindingKind} kind @param {any} standard
   */
  const binding = (node, kind, standard) => {
    if (typeof bind !== 'function') return standard;
    const chosen = bind(node, kind, context);
    return chosen === undefined ? standard : chosen;
  };
  /** Set an `on` member unless the binding is none. @param {Record<string, any>} props @param {string} event @param {any} value */
  const listen = (props, event, value) => {
    if (value !== null && value !== undefined) props.on = { [event]: value };
    return props;
  };
  /** @param {any} node */
  const writeWith = (node) => ({ pointer: node.pointer, element: node.element });
  /** @param {any} node */
  const disabled = (node) => !node.enabled;
  /** @param {any} node */
  const writeDisabled = (node) => !node.enabled || node.readOnly === true;
  /** @param {any} node @param {Record<string, any>} props */
  const ariaRequired = (node, props) => {
    if (node.required) props['aria-required'] = 'true';
    return props;
  };

  /** @param {any} node */
  const removeButton = (node) => listen({
    type: 'button',
    class: `${cls}-remove`,
    'aria-label': labels.removeItem,
    title: labels.removeItem,
    disabled: writeDisabled(node),
  }, 'click', binding(node, 'remove', { action: act.remove, with: { pointer: node.pointer } }));

  /** @param {any} node */
  const errors = (node) => (node.errors ?? []).map((/** @type {string} */ message) =>
    ['p', { class: `${cls}-error`, role: 'alert', dir: 'auto' }, message]);

  /**
   * The shared field chrome around one control vnode.
   * @param {any} node @param {any} control @param {any[]} [extra] - after the description
   * @param {string} [fieldClass]
   */
  const field = (node, control, extra = [], fieldClass = `${cls}-field`) => {
    const label = ['label', {}, node.label];
    if (node.required) label.push(['span', { class: `${cls}-required`, 'aria-hidden': 'true' }, requiredMarker]);
    label.push(control);
    const out = ['div', { class: fieldClass, 'data-pointer': node.pointer }, label];
    if (node.description) out.push(['p', { class: `${cls}-description` }, node.description]);
    out.push(...extra);
    out.push(errors(node));
    if (node.removable) out.push(['button', removeButton(node), removeLabel]);
    return out;
  };

  /** @param {any} node @param {string} type @param {string} action @param {FormBindingKind} kind */
  const textInput = (node, type, action, kind) => {
    /** @type {Record<string, any>} */
    const props = { type };
    if (node.writeOnly !== true) props.value = node.value;
    Object.assign(props, { placeholder: node.placeholder, readonly: node.readOnly, disabled: disabled(node) });
    ariaRequired(node, props);
    if (DATE_TYPES.has(type)) {
      const bounds = node.constraints ?? {};
      if (bounds.formatMinimum !== undefined) props.min = bounds.formatMinimum;
      if (bounds.formatMaximum !== undefined) props.max = bounds.formatMaximum;
    }
    return ['input', listen(props, 'input', binding(node, kind, { action, with: writeWith(node) }))];
  };

  /** The control of a leaf node, or null for a control the rules do not render. @param {any} node */
  const leafControl = (node) => {
    const control = node.control;
    if (TEXT_TYPES.has(control) || DATE_TYPES.has(control)) return textInput(node, control, act.input, 'input');
    if (control === 'number') return textInput(node, 'number', act.number, 'number');
    if (control === 'textarea') {
      const props = ariaRequired(node, node.writeOnly === true ? { placeholder: node.placeholder } : { value: node.value, placeholder: node.placeholder });
      props.readonly = node.readOnly;
      props.disabled = disabled(node);
      return ['textarea', listen(props, 'input', binding(node, 'input', { action: act.input, with: writeWith(node) }))];
    }
    if (control === 'checkbox') {
      const props = ariaRequired(node, node.writeOnly === true
        ? { type: 'checkbox', disabled: writeDisabled(node) }
        : { type: 'checkbox', checked: node.value, disabled: writeDisabled(node) });
      return ['input', listen(props, 'change', binding(node, 'check', { action: act.check, with: writeWith(node) }))];
    }
    if (control === 'select') {
      const props = ariaRequired(node, { disabled: writeDisabled(node) });
      listen(props, 'change', binding(node, 'json', { action: act.json, with: writeWith(node), event: [JSON_FIELD] }));
      const options = (node.options ?? []).map((/** @type {any} */ option) => ['option', { value: option.key, selected: option.selected },
        noneLabel !== null && option.value === null ? noneLabel : option.label]);
      return ['select', props, options];
    }
    if (control === 'const') return ['span', { class: `${cls}-const` }, node.value];
    if (control === 'json') {
      const props = {
        key: node.json,
        class: `${cls}-json`,
        rows: 4,
        spellcheck: 'false',
        placeholder: labels.jsonPlaceholder,
        'aria-description': labels.jsonPlaceholder,
      };
      ariaRequired(node, props);
      Object.assign(props, { readonly: node.readOnly, disabled: disabled(node) });
      return ['textarea', listen(props, 'change', binding(node, 'json', { action: act.json, with: writeWith(node), event: [JSON_FIELD] })), node.json];
    }
    return null;
  };

  /**
   * A write-only field with its host state: an uncontrolled input that
   * never shows a value, keyed by the epoch, a placeholder and a badge
   * saying whether one is stored, and the clear checkbox.
   * @param {any} node @param {any} control @param {FormSecretState} state
   */
  const secretField = (node, control, state) => {
    const configured = state.configured === true;
    const props = { ...control[1] };
    delete props.value;
    props.key = `${node.pointer}#${state.epoch ?? ''}`;
    props.placeholder = secretWord(configured ? 'secretConfigured' : 'secretMissing');
    props.autocomplete = 'off';
    const input = [control[0], props];
    /** @type {any[]} */
    const extra = [];
    const clear = typeof bind === 'function' ? bind(node, 'clear', context) : undefined;
    if (clear !== undefined && clear !== null) {
      extra.push(['label', { class: `${cls}-clear` },
        ['input', listen({ type: 'checkbox', checked: state.clearing === true, disabled: writeDisabled(node) }, 'change', clear)],
        secretWord('secretClear', node.label)]);
    }
    extra.push(['span', { class: configured ? `${cls}-configured` : `${cls}-missing` }, secretWord(configured ? 'configured' : 'notConfigured')]);
    return field(node, input, extra, `${cls}-field ${cls}-secret`);
  };

  /** @param {any[]} nodes */
  const list = (nodes) => {
    const out = [];
    for (const child of nodes ?? []) {
      const vnode = render(child, false);
      if (vnode !== null) out.push(vnode);
    }
    return out;
  };

  /**
   * One node's vnode, `null` when it renders nothing.
   * @param {any} node @param {boolean} isRoot
   * @returns {any}
   */
  const render = (node, isRoot) => {
    if (typeof override === 'function') {
      const replaced = override(node, context);
      if (replaced !== undefined) return replaced;
    }
    /** @type {any} */
    let vnode;
    if (isRoot) {
      vnode = ['section', { class: cls }];
      if (node.label) vnode.push(['h3', { class: `${cls}-title` }, node.label]);
      if (node.description) vnode.push(['p', { class: `${cls}-description` }, node.description]);
      vnode.push(list(node.children), list(node.items));
    }
    else if (node.control === 'object') {
      vnode = ['fieldset', { class: `${cls}-group`, 'data-pointer': node.pointer, disabled: writeDisabled(node) }];
      if (node.label) vnode.push(['legend', {}, node.label]);
      if (node.description) vnode.push(['p', { class: `${cls}-description` }, node.description]);
      vnode.push(list(node.children), errors(node));
      if (node.removable) vnode.push(['button', removeButton(node), removeLabel]);
    }
    else if (node.control === 'array') {
      vnode = ['fieldset', { class: `${cls}-array`, 'data-pointer': node.pointer, disabled: writeDisabled(node) }];
      if (node.label) vnode.push(['legend', {}, node.label]);
      if (node.description) vnode.push(['p', { class: `${cls}-description` }, node.description]);
      vnode.push(list(node.items));
      if (node.addValue !== undefined) {
        vnode.push(['button', listen({
          type: 'button',
          class: `${cls}-add`,
          'aria-label': labels.addItem,
          title: labels.addItem,
          disabled: writeDisabled(node),
        }, 'click', binding(node, 'add', { action: act.add, with: { pointer: node.pointer, value: node.addValue } })), addLabel]);
      }
      vnode.push(errors(node));
      if (node.removable) vnode.push(['button', removeButton(node), removeLabel]);
    }
    else {
      const control = leafControl(node);
      if (control === null) return null;
      const state = node.writeOnly === true && typeof secret === 'function' && control[0] !== 'span'
        && node.control !== 'checkbox' && node.control !== 'select' ? secret(node, context) : undefined;
      vnode = state !== undefined && state !== null ? secretField(node, control, state) : field(node, control);
    }
    return intern === null ? vnode : intern(node.pointer, vnode);
  };

  return (tree, given) => {
    context = given;
    try {
      return tree === null || tree === undefined ? null : render(tree, true);
    }
    finally {
      context = undefined;
    }
  };
}

/**
 * Render a form view-model tree (`buildFormViewModel`) to a plain vnode.
 *
 * With default options the vnode is the one the standard form rules
 * (`createFormView`) render for the same tree: the same classes, the
 * same `createFormActions` bindings, the same `formJsonValue` event field
 * on a select and the JSON editor (register `formEventFields()`). The
 * hooks put the host's actions, write-only state and own subtrees in.
 *
 * @example
 * const tree = buildFormViewModel(model, state.draft, { validateFields: true });
 * const vnode = renderFormView(tree, { classPrefix: 'settings' });
 *
 * @param {any} tree - The root node `buildFormViewModel` returns (`null` renders `null`).
 * @param {FormRenderOptions} [options]
 * @param {any} [context] - Handed to every hook as its last argument.
 * @returns {any} The vnode, plain JSON.
 * @throws {TypeError} when `options` is not an object, names an unknown
 *   member, or holds a hook that is not a function.
 */
export function renderFormView(tree, options = {}, context = undefined) {
  return makeRenderer('renderFormView', checkRenderOptions('renderFormView', options), null)(tree, context);
}

/**
 * A form renderer that keeps its previous output: each call renders as
 * `renderFormView` does, and a node whose vnode equals the one the
 * previous call gave at its pointer is that same reference, so the view
 * diff skips the unchanged subtrees of a form rebuilt on every state
 * change. Keep one per form.
 *
 * @example
 * const render = createFormRenderer({ bind, secret });
 * // in the view model: ui: { form: render(buildFormViewModel(model, state.draft)) }
 *
 * @param {FormRenderOptions} [options]
 * @returns {(tree: any, context?: any) => any} The renderer: a tree and
 *   the context its hooks are handed, in; the vnode out.
 * @throws {TypeError} as `renderFormView` does.
 */
export function createFormRenderer(options = {}) {
  const checked = checkRenderOptions('createFormRenderer', options);
  /** @type {Map<string, any>} */
  let previous = new Map();
  /** @type {Map<string, any>} */
  let next = new Map();
  /** @param {string} pointer @param {any} vnode */
  const intern = (pointer, vnode) => {
    const before = previous.get(pointer);
    const kept = before !== undefined && equalsJson(before, vnode) ? before : vnode;
    next.set(pointer, kept);
    return kept;
  };
  const render = makeRenderer('createFormRenderer', checked, intern);
  return (tree, context = undefined) => {
    next = new Map();
    const out = render(tree, context);
    previous = next;
    return out;
  };
}
