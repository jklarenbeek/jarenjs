//#region Jaren JSLT dispatcher
// Compiles match paths, schema predicates, and query bodies once, then
// evaluates transformations through ranked per-mode dispatch tables.

import {
  compileJSONPath,
  JSONPathSyntaxError,
} from '../path.js';
import {
  RE_NAME_NEEDS_ESCAPE,
  appendName,
  compileLogicalExpr,
  compileSegmentP,
  descentCeilingOption,
  runSegmentsP,
  scanArrayIndex,
  withDescentCeiling,
} from '../segments.js';
import { parseJSONPointer } from '../pointer.js';
import {
  CARD_MANY,
  normalizeQuery,
  hostFailureText,
  validateCalendar,
} from '../query/normalize.js';
import {
  compileNode,
  UNBOUND,
} from '../query/compile.js';
import {
  JsonQueryCompileError,
  JsonQueryRuntimeError,
} from '../query/errors.js';
import {
  EMPTY,
  Seq,
  appendItem,
  seqOf,
} from '../query/runtime.js';
import {
  JsltCompileError,
  JsltRuntimeError,
} from './errors.js';
import { setObjectMember } from '@jarenjs/core/object';

const hasOwn = Object.hasOwn;
const NO_RULE = Symbol('Jslt.NoRule');
const NO_EXTERNAL_VALUES = Object.freeze([]);
// The location of a value dispatched in a mode that reads no location
// (see lazyModesOf): the dispatch has one, but it is not built unless an
// error message prints it (see materializeLocation).
const LAZY = Symbol('Jslt.LazyLocation');

function composeDocPath(base, inner) {
  return inner.length === 0 ? base : base + inner;
}

// the one total host-failure projection of the package (see
// query/normalize.js): no raw .message read, no user coercion, no
// proxy-observable reflection

// One compiled query per distinct match-path source string: rules across
// modes matching the same path share the object, so a path the single
// walk cannot run is enumerated (`.paths(root)`) once per transform (see
// getQueryPaths), not once per mode. A shared query names the first rule
// that matches its path when the enumeration refuses (see matchPathsOf).
const matchRules = new WeakMap();

function compileMatchPath(rule, pathQueryCache, pathOptions, descentCeiling) {
  const match = rule.match;
  if (match === null || match.path === null)
    return null;
  const cached = pathQueryCache.get(match.path);
  if (cached !== undefined)
    return cached;
  try {
    const query = compileJSONPath(match.path, {
      pathFunctions: pathOptions === undefined ? undefined : pathOptions.pathFunctions,
      maxDescentDepth: descentCeiling,
    });
    pathQueryCache.set(match.path, query);
    matchRules.set(query, rule);
    return query;
  }
  catch (error) {
    if (!(error instanceof JSONPathSyntaxError))
      throw error;
    throw new JsltCompileError('JT0003',
      `invalid match path: ${error.message}`, match.pathDocPath, error);
  }
}

function compileMatchSchema(rule, compileTypeTest) {
  const match = rule.match;
  if (match === null || !match.schemaPresent)
    return null;
  if (compileTypeTest === null) {
    throw new JsltCompileError('JT0006',
      'schema matches require a type-test compiler (options.compileTypeTest)',
      match.schemaDocPath);
  }
  let test;
  try {
    test = compileTypeTest(match.schema, match.schemaDocPath);
  }
  catch (error) {
    throw new JsltCompileError('JT0005',
      `invalid match schema: ${hostFailureText(error)}`, match.schemaDocPath, error);
  }
  if (typeof test !== 'function') {
    const cause = new TypeError('the type-test compiler did not return a predicate function');
    throw new JsltCompileError('JT0005', cause.message, match.schemaDocPath, cause);
  }
  return test;
}

function appendDispatched(acc, selected, targetMode, depth, tctx, dispatch) {
  if (selected === EMPTY)
    return;
  if (selected instanceof Seq) {
    const items = selected.items;
    for (let i = 0; i < items.length; i++)
      appendItem(acc, dispatch(items[i], null, targetMode, depth, tctx));
    return;
  }
  appendItem(acc, dispatch(selected, null, targetMode, depth, tctx));
}

function createApplyEntry(ruleBox, tableBox, targetModes) {
  return {
    normalize(arg, docPath, opPath, scope, ctx, helpers) {
      let selector;
      let targetMode = ruleBox.mode;
      if (!Array.isArray(arg)) {
        selector = helpers.normalizeExpr(arg, opPath, scope, ctx);
      }
      else {
        if (arg.length < 1 || arg.length > 2)
          helpers.raise('JQ0003', 'query/apply-arguments', {}, opPath);
        selector = helpers.normalizeExpr(arg[0], opPath + '/0', scope, ctx);
        if (arg.length === 2) {
          if (typeof arg[1] !== 'string')
            helpers.raise('JQ0003', 'query/apply-mode', {}, opPath + '/1');
          targetMode = arg[1];
        }
      }
      targetModes.add(targetMode);
      ruleBox.targets.add(targetMode);
      const args = [selector];
      if (Array.isArray(arg) && arg.length === 2) // the explicit-mode form
        args.push(helpers.makeRaw(targetMode, opPath + '/1'));
      return { args, card: CARD_MANY };
    },
    compile(gets, args) {
      const selector = args[0];
      const get = gets[0];
      const targetMode = args.length === 2 ? args[1].value : ruleBox.mode;
      // slots are final once normalizeQuery returns; snapshot them here
      const locSlot = ruleBox.locSlot;
      const depthSlot = ruleBox.depthSlot;
      const tctxSlot = ruleBox.tctxSlot;
      // A bare root is a variable in the query AST: its zero-segment
      // path still has exactly the same location as a longer selector.
      const pathLike = selector.kind === 'path' || selector.kind === 'var';
      const rootSlot = selector.kind === 'var' ? selector.slot : selector.rootSlot;
      const currentPath = pathLike
        && rootSlot === 0
        && selector.external === false;
      const rootPath = pathLike
        && selector.name === 'root'
        && selector.external === true;
      const locatedPath = currentPath || rootPath;
      const segs = locatedPath
        ? (selector.segments ?? []).map(compileSegmentP)
        : null;
      // a target that needs its entry location needs this rule's own;
      // so does a selector calling a host function, which then runs once
      // per item as it always has, never again to rebuild a location
      const hostCalls = locatedPath && callsHostFunction(selector.segments);
      if (currentPath) {
        ruleBox.locatedTargets.add(targetMode);
        if (hostCalls)
          ruleBox.readsLoc = true;
        // a bare `$`: the target mode is dispatched at this rule's own location
        if (segs.length === 0)
          ruleBox.selfApplies = true;
      }
      // the selector as name, index and wildcard steps a reused output
      // can be found along without a location string (null otherwise)
      const chain = locatedPath ? childChainOf(selector.segments ?? []) : null;

      return (frame) => {
        const tctx = frame[tctxSlot];
        const depth = frame[depthSlot] + 1;
        const dispatch = tableBox.dispatch;
        const acc = [];

        if (tableBox.needsLoc && locatedPath) {
          const baseLoc = currentPath ? frame[locSlot] : '$';
          if (baseLoc !== null && !hostCalls && tableBox.lazyEntries.has(targetMode)) {
            // the target reads no location: record how to build each
            // item's, should an error message print it
            let selected;
            try {
              selected = get(frame);
            }
            catch (error) {
              // a selector's own refusal (a descent past its bound) is
              // raised as the located evaluation raises it
              if (error instanceof JsonQueryRuntimeError)
                runSegmentsP(segs, frame[rootSlot], '$', frame[0]);
              throw error;
            }
            if (selected === EMPTY)
              return seqOf(acc);
            const step = new ApplyStep(segs, baseLoc, frame[rootSlot], frame[0]);
            const keys = tctx.keys;
            const items = tctx.items;
            if (selected instanceof Seq) {
              const values = selected.items;
              for (let i = 0; i < values.length; i++) {
                keys[depth] = step;
                items[depth] = i;
                appendItem(acc, dispatch(values[i], LAZY, targetMode, depth, tctx));
              }
            }
            else {
              keys[depth] = step;
              items[depth] = 0;
              appendItem(acc, dispatch(selected, LAZY, targetMode, depth, tctx));
            }
            return seqOf(acc);
          }
          if (baseLoc !== null) {
            const baseValue = frame[rootSlot];
            if (tctx.outputs) {
              const mode = tableBox.outputMode(targetMode);
              if (mode !== null) {
                tableBox.applyReusing(mode, chain, segs, baseValue, baseLoc, frame[0], depth, tctx, acc);
                return seqOf(acc);
              }
            }
            const result = runSegmentsP(segs, baseValue, baseLoc, frame[0]);
            const vals = result.vals;
            const paths = result.paths;
            for (let i = 0; i < vals.length; i++)
              appendItem(acc, dispatch(vals[i], paths[i], targetMode, depth, tctx));
            return seqOf(acc);
          }
        }

        appendDispatched(acc, get(frame), targetMode, depth, tctx, dispatch);
        return seqOf(acc);
      };
    },
  };
}

// A $apply selector's segments as steps a walk can follow in step with
// the pre-pass trie: each segment a child segment of one name, index or
// wildcard selector. Null for any other selector (a descendant segment,
// a slice, a filter, several selectors), which runs as a path query.
function childChainOf(segments) {
  const chain = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.descendant || segment.selectors.length !== 1)
      return null;
    const selector = segment.selectors[0];
    if (selector.kind !== 'name' && selector.kind !== 'index' && selector.kind !== 'wildcard')
      return null;
    chain.push(selector);
  }
  return chain;
}

// Whether a parsed JSONPath part holds a node `found` answers true for,
// anywhere inside it.
function holdsNode(node, found) {
  if (typeof node !== 'object' || node === null)
    return false;
  if (found(node))
    return true;
  for (const key in node) {
    if (hasOwn(node, key) && holdsNode(node[key], found))
      return true;
  }
  return false;
}

// Whether a parsed JSONPath part calls a registered function extension
// (a node carrying the host's `evaluate`).
function callsHostFunction(node) {
  return holdsNode(node, (n) => typeof n.evaluate === 'function');
}

function wrapBodyCompileError(rule, error) {
  throw new JsltCompileError('JT0007',
    `rule body failed to compile: ${error.message}`,
    composeDocPath(rule.bodyDocPath, error.docPath), error);
}

function compileBody(rule, compileTypeTest, tableBox, targetModes, pathOptions) {
  const ruleBox = {
    mode: rule.mode,
    locSlot: -1,
    depthSlot: -1,
    tctxSlot: -1,
    targets: new Set(), // the modes this body's $apply calls dispatch into
    // the modes a $apply of a path from the current value dispatches into
    locatedTargets: new Set(),
    readsLoc: false, // a $apply builds on this rule's location regardless
    selfApplies: false, // a $apply of `$` dispatches this rule's own location
  };
  const applyEntry = createApplyEntry(ruleBox, tableBox, targetModes);
  let normalized;
  let bodyGet;
  try {
    normalized = normalizeQuery(rule.body, {
      compileTypeTest,
      // the host's registered operators merge in, but $apply ALWAYS wins
      // (a pack cannot shadow the dispatch operator)
      extensions: pathOptions === undefined || pathOptions.extensions === undefined
        ? { '$apply': applyEntry }
        : { ...pathOptions.extensions, '$apply': applyEntry },
      functions: pathOptions === undefined ? undefined : pathOptions.functions,
      pathFunctions: pathOptions === undefined ? undefined : pathOptions.pathFunctions,
      calendar: pathOptions === undefined ? undefined : pathOptions.calendar,
    });
    ruleBox.locSlot = normalized.frameSize;
    ruleBox.depthSlot = normalized.frameSize + 1;
    ruleBox.tctxSlot = normalized.frameSize + 2;
    bodyGet = compileNode(normalized.root);
  }
  catch (error) {
    if (error instanceof JsonQueryCompileError)
      wrapBodyCompileError(rule, error);
    throw error;
  }

  const userExternals = [];
  let rootSlot = -1;
  let pathSlot = -1;
  let readsPath = false;
  const externals = normalized.externals;
  for (let i = 0; i < externals.length; i++) {
    const external = externals[i];
    if (external.name === 'root') {
      rootSlot = external.slot;
    }
    else if (external.name === 'path') {
      pathSlot = external.slot;
      readsPath = true;
    }
    else {
      userExternals.push(external);
    }
  }

  return {
    bodyGet,
    frameSize: normalized.frameSize,
    locSlot: ruleBox.locSlot,
    depthSlot: ruleBox.depthSlot,
    tctxSlot: ruleBox.tctxSlot,
    rootSlot,
    pathSlot,
    readsPath,
    userExternals,
    targets: ruleBox.targets,
    locatedTargets: ruleBox.locatedTargets,
    readsLoc: ruleBox.readsLoc,
    selfApplies: ruleBox.selfApplies,
  };
}

//#region body memoization (the `memo` option)

// Ref-keyed body memoization: for an eligible rule, the same (location,
// value reference) pair MUST produce the same output, so the previous
// output can be returned by reference. Combined with copy-on-write state
// updates upstream and a reference-equality fast path downstream (the
// @jarenjs/view patcher), unchanged subtrees render in O(1) frame over
// frame. Eligibility is decided entirely at compile time:
//
//  - the body reads neither $root, $path nor user externals (those make
//    output depend on more than the matched value), and
//  - every mode reachable through the body's $apply calls is STABLE: all
//    of its rules are themselves body-clean, and their match paths do
//    not reference the root inside a filter (a second '$' in the path
//    source) - selection there depends only on (location, value), so
//    the child dispatches frozen inside a cached output stay correct.
//
// The cache is generational (two maps, swapped per transform call):
// entries unused for one full transform are dropped, bounding retention
// to the size of the live output.

// Whether a body's output depends on nothing but the value and location
// it is dispatched with (and the dispatches it makes): no `$root`, no
// `$path`, no user external.
function bodyIsClean(body) {
  return body.rootSlot < 0 && !body.readsPath && body.userExternals.length === 0;
}

// Whether a match path selects a location by what lies at or below it
// alone - the location string and the values there - so a memoized
// output keyed by (location, value) cannot miss a match that changed:
// no filter above the last segment (it reads an ancestor of the
// location), no negative index or slice bound above it (an ancestor's
// length). A last segment's negative index or slice bound reads its own
// parent array's length, which lies outside the dispatched value only
// where a body dispatches its own location (`selfApplies`).
function selectsByLocation(segments, selfApplies) {
  const last = segments.length - 1;
  for (let i = 0; i <= last; i++) {
    const selectors = segments[i].selectors;
    for (let j = 0; j < selectors.length; j++) {
      const selector = selectors[j];
      if (selector.kind === 'filter' ? i !== last
        : (i !== last || selfApplies) && (selector.kind === 'index' ? selector.index < 0
          : selector.kind === 'slice' && ((selector.start ?? 0) < 0 || (selector.end ?? 0) < 0)))
        return false;
    }
  }
  return true;
}

function computeMemoEligibility(temporary) {
  const modeRules = new Map();
  for (let i = 0; i < temporary.length; i++) {
    const mode = temporary[i].rule.mode;
    const list = modeRules.get(mode);
    if (list === undefined)
      modeRules.set(mode, [i]);
    else
      list.push(i);
  }

  let selfApplies = false;
  for (let i = 0; i < temporary.length; i++)
    selfApplies = selfApplies || temporary[i].body.selfApplies;
  const bodyClean = new Array(temporary.length);
  const selectionStable = new Array(temporary.length);
  for (let i = 0; i < temporary.length; i++) {
    bodyClean[i] = bodyIsClean(temporary[i].body);
    const match = temporary[i].rule.match;
    const path = match === null ? null : match.path;
    selectionStable[i] = path === null || (path.indexOf('$', 1) === -1
      && selectsByLocation(temporary[i].pathQuery.ast.segments, selfApplies));
  }

  // modes with no rules fall to the built-in dispositions, which depend
  // only on (location, value): vacuously stable
  const modeOk = new Map();
  for (const name of modeRules.keys())
    modeOk.set(name, true);
  const ok = (name) => modeOk.get(name) !== false;

  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, indexes] of modeRules) {
      if (modeOk.get(name) === false)
        continue;
      let good = true;
      for (let j = 0; j < indexes.length && good; j++) {
        const i = indexes[j];
        if (!bodyClean[i] || !selectionStable[i]) {
          good = false;
          break;
        }
        for (const target of temporary[i].body.targets) {
          if (!ok(target)) {
            good = false;
            break;
          }
        }
      }
      if (!good) {
        modeOk.set(name, false);
        changed = true;
      }
    }
  }

  const eligible = new Array(temporary.length);
  for (let i = 0; i < temporary.length; i++) {
    let good = bodyClean[i];
    if (good) {
      for (const target of temporary[i].body.targets) {
        if (!ok(target)) {
          good = false;
          break;
        }
      }
    }
    eligible[i] = good;
  }
  return eligible;
}

function memoizeBodyEvaluator(evaluate, memoCaches) {
  // `limit`: the entries a transform reusing kept outputs adds before its
  // generation swap (see evaluate)
  const box = { current: new Map(), previous: new Map(), limit: 1024 };
  memoCaches.push(box);
  return (value, loc, depth, tctx) => {
    if (loc === null)
      return evaluate(value, loc, depth, tctx);
    let entry = box.current.get(loc);
    if (entry === undefined) {
      entry = box.previous.get(loc);
      if (entry !== undefined)
        box.current.set(loc, entry);
    }
    if (entry !== undefined && entry.value === value)
      return entry.output;
    const output = evaluate(value, loc, depth, tctx);
    if (entry !== undefined) {
      entry.value = value;
      entry.output = output;
    }
    else {
      box.current.set(loc, { value, output });
    }
    return output;
  };
}

//#endregion

function makeBodyEvaluator(rule, body, userSlots) {
  const {
    bodyGet,
    frameSize,
    locSlot,
    depthSlot,
    tctxSlot,
    rootSlot,
    pathSlot,
  } = body;
  const ruleIndex = rule.index;
  const bodyDocPath = rule.bodyDocPath;
  const ruleDocPath = rule.docPath;
  const userCount = userSlots.length;
  const fullSize = frameSize + 3;

  return (value, loc, depth, tctx) => {
    const frame = new Array(fullSize);
    frame[0] = value;
    const externalValues = tctx.ruleExternalValues[ruleIndex];
    for (let i = 0; i < userCount; i++)
      frame[userSlots[i]] = externalValues[i];
    if (rootSlot >= 0)
      frame[rootSlot] = tctx.root;
    if (pathSlot >= 0)
      frame[pathSlot] = loc;
    frame[locSlot] = loc;
    frame[depthSlot] = depth;
    frame[tctxSlot] = tctx;

    try {
      return bodyGet(frame);
    }
    catch (error) {
      if (error instanceof JsltRuntimeError)
        throw error;
      if (!(error instanceof JsonQueryRuntimeError))
        throw error;
      const location = loc === null ? 'a location-less value'
        : `location ${loc === LAZY ? materializeLocation(tctx, depth) : loc}`;
      throw new JsltRuntimeError('JT2004',
        `rule ${ruleDocPath} failed at ${location}: ${error.message}`,
        composeDocPath(bodyDocPath, error.docPath), error);
    }
  };
}

function compileRules(model, compileTypeTest, tableBox, targetModes, memoEnabled, pathOptions, descentCeiling) {
  const rules = model.rules;
  const temporary = new Array(rules.length);
  const externalNames = [];
  const externalNameSet = new Set();
  let readsPath = false;

  const pathQueryCache = new Map();
  let pathRuleCount = 0;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const pathQuery = compileMatchPath(rule, pathQueryCache, pathOptions, descentCeiling);
    if (pathQuery !== null)
      pathRuleCount++;
    const test = compileMatchSchema(rule, compileTypeTest);
    const body = compileBody(rule, compileTypeTest, tableBox, targetModes, pathOptions);
    readsPath = readsPath || body.readsPath;
    const userExternals = body.userExternals;
    for (let j = 0; j < userExternals.length; j++) {
      const name = userExternals[j].name;
      if (!externalNameSet.has(name)) {
        externalNameSet.add(name);
        externalNames.push(name);
      }
    }
    temporary[i] = { rule, pathQuery, test, body };
  }

  const externalIndexes = new Map();
  for (let i = 0; i < externalNames.length; i++)
    externalIndexes.set(externalNames[i], i);

  const memoEligible = memoEnabled ? computeMemoEligibility(temporary) : null;
  const memoCaches = [];

  const compiled = new Array(rules.length);
  for (let i = 0; i < temporary.length; i++) {
    const item = temporary[i];
    const userExternals = item.body.userExternals;
    const userSlots = new Array(userExternals.length);
    const userIndexes = new Array(userExternals.length);
    for (let j = 0; j < userExternals.length; j++) {
      userSlots[j] = userExternals[j].slot;
      userIndexes[j] = externalIndexes.get(userExternals[j].name);
    }
    const frozenSlots = Object.freeze(userSlots);
    const frozenIndexes = Object.freeze(userIndexes);
    let bodyEval = makeBodyEvaluator(item.rule, item.body, frozenSlots);
    if (memoEligible !== null && memoEligible[i])
      bodyEval = memoizeBodyEvaluator(bodyEval, memoCaches);
    compiled[i] = Object.freeze({
      index: item.rule.index,
      pathQuery: item.pathQuery,
      test: item.test,
      // what makes a dispatch of this rule read its location: the body
      // binds $path, the memo keys on it, or a $apply builds on it
      readsLoc: item.body.readsPath || item.body.readsLoc || (memoEligible !== null && memoEligible[i]),
      locatedTargets: item.body.locatedTargets,
      // what a reused output needs (see outputModesOf): the body reads
      // nothing but its value and location, and the modes it dispatches into
      clean: bodyIsClean(item.body),
      targets: Object.freeze([...item.body.targets]),
      bodyEval,
      userSlots: frozenSlots,
      userIndexes: frozenIndexes,
    });
  }

  return {
    rules: Object.freeze(compiled),
    externals: Object.freeze(externalNames),
    readsPath,
    memoCaches,
    // rules sharing one match path (across modes, the TOC/render idiom)
    // enumerate it - when the single walk cannot run it - once per
    // transform call through tctx.queryPaths
    sharedQueries: pathRuleCount > pathQueryCache.size,
  };
}

//#region match pre-pass

// A mode's pre-pass is a trie over the input: one PrepassNode per
// location a match path selects (its rule bits, or a Set of ordinals past
// 32 path rules) or that lies on the spine of a deeper match, its
// `children` map keyed by the decoded member name or element index - the
// exact key forms the built-in rebuild walks with. A node answers "does a
// rule match here", "can a rule match below" and "through which
// children", and the rebuild hands each child its node, so a located
// dispatch below the root needs no lookup and a share rebuild copies
// every other child by reference without building its path string.
// Absent nodes are null; an empty pre-pass is a null root.
class PrepassNode {
  constructor(match, children) {
    this.match = match; // 0 (bit mode) / undefined (Set mode) when unmatched
    this.children = children; // Map, or null when nothing matches below
    // resolveLocation's cache of a one-child map's member name when it
    // needs no escape (null when there is none such), set on first use:
    // the trie is final once built
    this.sole = undefined;
  }
}

// The node a transform given evaluate options builds, so a later one can
// reuse it (see reuseChildren): a PrepassNode that also records the walk's
// automaton states alive here and the value's shape - its array length, -1
// for an object, -2 for any other value. A transform without options
// builds plain PrepassNodes, as it always did. A later transform patches a
// recorded node in place, resetting its `sole` and its output.
//
// Under the `memo` option a recorded node also keeps the output a
// dispatch at its location last produced in each output mode (see
// outputModesOf): the mode, the value and depth it was dispatched with,
// and what it returned - in its own fields for the first mode, in
// `others` by mode for any other mode sharing its pre-pass (the TOC and
// render idiom). A node a later transform keeps by reference -
// one no changed path reaches, whose automaton states are the recorded
// ones - has the same matches at and below it in every mode sharing its
// pre-pass, so the same dispatch returns the same output (see
// reusedOutput).
class RecordedNode {
  constructor(match, children, states, length) {
    this.match = match;
    this.children = children;
    this.sole = undefined;
    this.states = states;
    this.length = length;
    this.outMode = null;
    this.outValue = undefined;
    this.outDepth = -1;
    this.output = undefined;
    this.others = null;
  }
}

// The output a recorded node keeps for a dispatch of `value` in `mode` at
// `depth`, or NO_RULE when it keeps none such.
function reusedOutput(node, value, mode, depth) {
  if (node === null)
    return NO_RULE;
  if (node.outMode === mode)
    return node.outValue === value && node.outDepth === depth ? node.output : NO_RULE;
  const kept = node.others === null || node.others === undefined ? undefined : node.others.get(mode);
  return kept !== undefined && kept.value === value && kept.depth === depth ? kept.output : NO_RULE;
}

// Keep a dispatch's output on its location's node (a recorded one: a
// walk that aborted to enumeration builds plain nodes).
function keepOutput(node, value, mode, depth, output) {
  if (!(node instanceof RecordedNode))
    return;
  if (node.outMode === null || node.outMode === mode) {
    node.outMode = mode;
    node.outValue = value;
    node.outDepth = depth;
    node.output = output;
  }
  else {
    (node.others ??= new Map()).set(mode, { value, depth, output });
  }
}

// Decode one normalized-path segment `['name']` (with RFC 9535 section
// 2.7 escapes) into the raw member name, or `[123]` into the integer
// index.
function parseSegmentKey(path, start, end) {
  if (path.charCodeAt(start + 1) === 0x27) { // single quote: a member name
    const from = start + 2;
    const to = end - 2;
    let i = from;
    while (i < to && path.charCodeAt(i) !== 0x5C) // backslash
      i++;
    if (i === to)
      return path.slice(from, to);
    let out = path.slice(from, i);
    while (i < to) {
      if (path.charCodeAt(i) !== 0x5C) {
        out += path[i];
        i++;
        continue;
      }
      const esc = path.charCodeAt(i + 1);
      if (esc === 0x75) { // 'u': the \u00XX control-character form
        out += String.fromCharCode(parseInt(path.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      if (esc === 0x62) out += '\b';
      else if (esc === 0x74) out += '\t';
      else if (esc === 0x6E) out += '\n';
      else if (esc === 0x66) out += '\f';
      else if (esc === 0x72) out += '\r';
      else out += path[i + 1]; // a quote or backslash escapes itself
      i += 2;
    }
    return out;
  }
  let index = 0;
  for (let i = start + 1; i < end - 1; i++)
    index = index * 10 + (path.charCodeAt(i) - 0x30);
  return index;
}

// The end (exclusive) of the normalized-path segment opening at `start`
// (a '['): past the closing `']` of a quoted name, whose backslash
// escapes skip the escaped code unit, or past the ']' of an index.
function segmentEnd(path, start) {
  if (path.charCodeAt(start + 1) !== 0x27) // single quote
    return path.indexOf(']', start) + 1;
  let i = start + 2;
  for (;;) {
    const c = path.charCodeAt(i);
    if (c === 0x5C) // backslash
      i += 2;
    else if (c === 0x27)
      return i + 2;
    else
      i++;
  }
}

// The member name of a node's only child when its normalized form is the
// name itself, else null.
function soleName(node) {
  const children = node.children;
  if (children.size === 1) {
    const key = children.keys().next().value;
    if (typeof key === 'string' && !RE_NAME_NEEDS_ESCAPE.test(key))
      return key;
  }
  return null;
}

// The pre-pass node at a normalized path, or null when no rule of the
// mode matches there or below. A segment naming a spine's only member
// (the `$['store']['book']` of `$['store']['book'][7]`) is compared in
// place, without decoding it.
function resolveLocation(root, loc) {
  let node = root;
  for (let i = 1; i < loc.length;) {
    const children = node.children;
    if (children === null)
      return null;
    let sole = node.sole;
    if (sole === undefined) {
      sole = soleName(node);
      node.sole = sole;
    }
    if (sole !== null) {
      const from = i + 2;
      const close = from + sole.length;
      if (loc.charCodeAt(i + 1) === 0x27 && loc.charCodeAt(close) === 0x27
        && loc.charCodeAt(close + 1) === 0x5D && loc.startsWith(sole, from)) {
        node = children.get(sole);
        i = close + 2;
        continue;
      }
    }
    const end = segmentEnd(loc, i);
    node = children.get(parseSegmentKey(loc, i, end));
    if (node === undefined)
      return null;
    i = end;
  }
  return node;
}

function addMatch(node, ordinal, bitMode) {
  if (bitMode)
    node.match |= 1 << ordinal;
  else if (node.match === undefined)
    node.match = new Set([ordinal]);
  else
    node.match.add(ordinal);
}

// Insert one enumerated normalized path, creating its spine.
function insertPath(root, path, ordinal, bitMode) {
  let node = root;
  for (let i = 1; i < path.length;) {
    const end = segmentEnd(path, i);
    const key = parseSegmentKey(path, i, end);
    let children = node.children;
    if (children === null) {
      children = new Map();
      node.children = children;
    }
    let child = children.get(key);
    if (child === undefined) {
      child = new PrepassNode(bitMode ? 0 : undefined, null);
      children.set(key, child);
    }
    node = child;
    i = end;
  }
  addMatch(node, ordinal, bitMode);
}

// Every distinct match query enumerates the input once per transform
// call, however many modes (or ranked slots) reference it. Stylesheets
// without duplicate match paths bypass the cache (queryPaths === false).
function getQueryPaths(query, tctx) {
  let cache = tctx.queryPaths;
  if (cache === false)
    return matchPathsOf(query, tctx.root);
  if (cache === null) {
    cache = new Map();
    tctx.queryPaths = cache;
  }
  const cached = cache.get(query);
  if (cached !== undefined)
    return cached;
  const paths = matchPathsOf(query, tctx.root);
  cache.set(query, paths);
  return paths;
}

// A match path's enumeration raises what a rule body raises: a query
// runtime error (a descendant segment past its nesting bound) surfaces as
// JT2004 naming the rule and its match path, the error as the cause.
function matchPathsOf(query, root) {
  try {
    return query.paths(root);
  }
  catch (error) {
    if (!(error instanceof JsonQueryRuntimeError))
      throw error;
    const rule = matchRules.get(query);
    throw new JsltRuntimeError('JT2004',
      `rule ${rule.docPath} failed matching its path: ${error.message}`,
      composeDocPath(rule.match.pathDocPath, error.docPath), error);
  }
}

//#region single-walk matcher

// The match paths whose selectors are names, indexes, wildcards, slices
// and filters (child or descendant segments) run together in ONE walk of
// the input instead of one enumeration each: an automaton state is one
// (path, segment) position, the walk carries the states alive at each
// value and descends only where one is, and builds the trie directly - no
// normalized path string is built and none is parsed back. A path with a
// filter that calls a host function or reads the root (`$` inside it)
// keeps its enumeration (getQueryPaths) and is inserted after the walk,
// in ordinal order, so host functions run exactly as before and a root
// query is memoized per filter application as the enumeration does. The
// walk calls no host code; it gives up - and the
// whole mode falls back to the per-path enumerations, which then raise
// exactly what they always raised - on any throw (an accessor, a host
// stack overflow) and before a descendant segment could reach a
// container as deep as the descent bound.

const WALK_ABORT = Symbol('Jslt.WalkAbort');

function walkableSegments(segments) {
  for (let i = 0; i < segments.length; i++) {
    const selectors = segments[i].selectors;
    for (let j = 0; j < selectors.length; j++) {
      const selector = selectors[j];
      if (selector.kind === 'filter' && (callsHostFunction(selector.expr) || readsRoot(selector.expr)))
        return false;
    }
  }
  return true;
}

// Whether a parsed filter expression holds a query from the root (`$`).
function readsRoot(node) {
  return holdsNode(node, (n) => n.relative === false);
}

// Whether a slice selector selects element `index` of an array of
// `length` elements (RFC 9535 section 2.3.4.2.2).
function selectsSlice(slice, index, length) {
  const step = slice.step === null ? 1 : slice.step;
  if (step === 0)
    return false;
  const start = slice.start;
  const end = slice.end;
  // only the bound the steps count from is clamped: `index` lies in the
  // array, so clamping the other bound would not change the answer
  if (step > 0) {
    const s = start === null ? 0 : start < 0 ? length + start : start;
    const e = end === null ? length : end < 0 ? length + end : end;
    const lower = s < 0 ? 0 : s > length ? length : s;
    return index >= lower && index < e && (index - lower) % step === 0;
  }
  const s = start === null ? length - 1 : start < 0 ? length + start : start;
  const e = end === null ? -1 : end < 0 ? length + end : end;
  const upper = s < -1 ? -1 : s > length - 1 ? length - 1 : s;
  return index <= upper && index > e && (upper - index) % -step === 0;
}

// One automaton step per (walkable path, segment position); the position
// past the last segment is the path's final state (`ordinal` >= 0).
function compileWalk(pathQueries, bitMasks, descentCeiling) {
  const steps = [];
  const starts = [];
  const enumerated = [];
  for (let ordinal = 0; ordinal < pathQueries.length; ordinal++) {
    const segments = pathQueries[ordinal].ast.segments;
    if (!walkableSegments(segments)) {
      enumerated.push(ordinal);
      continue;
    }
    starts.push(steps.length);
    for (let i = 0; i < segments.length; i++) {
      const selectors = segments[i].selectors;
      let names = null;
      let indexes = null;
      let slices = null;
      let filters = null;
      let wildcard = false;
      for (let j = 0; j < selectors.length; j++) {
        const selector = selectors[j];
        if (selector.kind === 'wildcard')
          wildcard = true;
        else if (selector.kind === 'name')
          (names ??= []).push(selector.name);
        else if (selector.kind === 'index')
          (indexes ??= []).push(selector.index);
        else if (selector.kind === 'slice')
          (slices ??= []).push(selector);
        else
          (filters ??= []).push(withDescentCeiling(descentCeiling, () => compileLogicalExpr(selector.expr)));
      }
      const scans = slices !== null || filters !== null;
      steps.push({ ordinal: -1, descendant: segments[i].descendant, wildcard, names, indexes, slices, filters,
        picks: scans || names !== null || indexes !== null, scans });
    }
    steps.push({ ordinal, descendant: false, wildcard: false, names: null, indexes: null, slices: null, filters: null,
      picks: false, scans: false });
  }
  if (starts.length === 0)
    return null;
  return {
    steps,
    starts,
    enumerated,
    bitMode: bitMasks,
    ceiling: descentCeiling,
    // whether the walk builds RecordedNodes (the twin a transform given
    // evaluate options runs, see compileMode)
    record: false,
  };
}

function addState(states, state) {
  if (states === null)
    return [state];
  if (!states.includes(state))
    states.push(state);
  return states;
}

// Whether an index selector list selects element `index` of an array of
// `length` elements (a negative index counts from the end).
function selectsIndex(indexes, index, length) {
  for (let j = 0; j < indexes.length; j++) {
    const selected = indexes[j];
    if ((selected < 0 ? length + selected : selected) === index)
      return true;
  }
  return false;
}

// Whether a step's slices or filters select a child (`key` a member
// name, or an element index of an array of `length` elements).
function scanSelects(step, key, length, child, root) {
  if (length >= 0 && step.slices !== null) {
    for (let j = 0; j < step.slices.length; j++) {
      if (selectsSlice(step.slices[j], key, length))
        return true;
    }
  }
  if (step.filters !== null) {
    for (let j = 0; j < step.filters.length; j++) {
      if (step.filters[j](child, root))
        return true;
    }
  }
  return false;
}

// The states a child inherits: every state alive for all children, plus
// the next state of each picking step selecting this key (a member name,
// or an element index of an array of `length` elements) and its value.
// Null when no state is alive there.
function childStates(every, picks, steps, key, length, child, root) {
  let states = every;
  let copied = false;
  for (let p = 0; p < picks.length; p++) {
    const step = steps[picks[p]];
    if (!(length < 0
      ? step.names !== null && step.names.includes(key)
      : step.indexes !== null && selectsIndex(step.indexes, key, length))
      && !(step.scans && scanSelects(step, key, length, child, root)))
      continue;
    if (!copied) {
      states = every === null ? [] : every.slice();
      copied = true;
    }
    states = addState(states, picks[p] + 1);
  }
  return states;
}

// `prev` and `changed` are given only where the previous transform's
// walk can be reused (see reuseChildren): the node it built at this
// location (null when it built none), and the changed-path trie node
// naming what changed below it.
function walkNode(value, states, depth, walk, root, prev, changed) {
  const steps = walk.steps;
  const bitMode = walk.bitMode;
  let match = bitMode ? 0 : undefined;
  let matched = false;
  const container = typeof value === 'object' && value !== null;
  let every = null; // states alive at every child
  let picks = null; // steps selecting some children
  let scans = false; // a pick by slice or filter: every child is asked
  let descends = false;
  for (let s = 0; s < states.length; s++) {
    const state = states[s];
    const step = steps[state];
    if (step.ordinal >= 0) {
      if (bitMode)
        match |= 1 << step.ordinal;
      else
        (match ??= new Set()).add(step.ordinal);
      matched = true;
      continue;
    }
    if (!container)
      continue;
    if (step.descendant) {
      every = addState(every, state);
      descends = true;
    }
    if (step.wildcard)
      every = addState(every, state + 1);
    if (step.picks)
      picks = addState(picks, state);
    if (step.scans)
      scans = true;
  }
  if (!container || (every === null && picks === null))
    return !matched ? null
      : walk.record ? new RecordedNode(match, null, states, shapeOf(value)) : new PrepassNode(match, null);
  if (descends && depth >= walk.ceiling)
    throw WALK_ABORT;
  if (prev !== undefined) {
    const reused = reuseNode(value, states, depth, walk, root, prev, changed, match, matched, every, picks);
    if (reused !== NO_REUSE)
      return reused;
  }

  let children = null;
  if (Array.isArray(value)) {
    const length = value.length;
    if (every !== null || scans) {
      for (let i = 0; i < length; i++) {
        const item = value[i];
        const next = picks === null ? every : childStates(every, picks, steps, i, length, item, root);
        if (next === null)
          continue;
        const child = walkNode(item, next, depth + 1, walk, root);
        if (child !== null)
          (children ??= new Map()).set(i, child);
      }
    }
    else {
      for (let p = 0; p < picks.length; p++) {
        const indexes = steps[picks[p]].indexes;
        if (indexes === null)
          continue;
        for (let j = 0; j < indexes.length; j++) {
          const index = indexes[j] < 0 ? length + indexes[j] : indexes[j];
          if (index < 0 || index >= length || (children !== null && children.has(index)))
            continue;
          const item = value[index];
          const child = walkNode(item, childStates(null, picks, steps, index, length, item, root), depth + 1, walk, root);
          if (child !== null)
            (children ??= new Map()).set(index, child);
        }
      }
    }
  }
  else if (every !== null || scans) {
    for (const key in value) {
      if (!hasOwn(value, key))
        continue;
      const member = value[key];
      const next = picks === null ? every : childStates(every, picks, steps, key, -1, member, root);
      if (next === null)
        continue;
      const child = walkNode(member, next, depth + 1, walk, root);
      if (child !== null)
        (children ??= new Map()).set(key, child);
    }
  }
  else {
    for (let p = 0; p < picks.length; p++) {
      const names = steps[picks[p]].names;
      if (names === null)
        continue;
      for (let j = 0; j < names.length; j++) {
        const name = names[j];
        if (!hasOwn(value, name) || (children !== null && children.has(name)))
          continue;
        const member = value[name];
        const child = walkNode(member, childStates(null, picks, steps, name, -1, member, root), depth + 1, walk, root);
        if (child !== null)
          (children ??= new Map()).set(name, child);
      }
    }
  }
  if (children === null && !matched)
    return null;
  return walk.record
    ? new RecordedNode(match, children, states, Array.isArray(value) ? value.length : -1)
    : new PrepassNode(match, children);
}

//#region pre-pass reuse

// A transform given `{ previous, changedPaths }` (see evaluate) reuses
// the walk it made of `previous` wherever no changed path reaches: a
// node's matches and children depend only on the automaton states alive
// there and the value below it, and a child's states only on its parent's
// states, its key, its value and - for a pick by slice or negative index
// - its parent's length. So walking down the changed paths, a location
// whose states are the ones its previous node records keeps every child
// no changed path names by reference, and walks each named child again
// the same way. The states are recorded at build time, never recomputed
// from `previous`: an input mutated in place is still matched right,
// provided `changedPaths` names every change.

const NO_REUSE = Symbol('Jslt.NoReuse');

// The previous node reused for a container (see reuseChildren), or
// NO_REUSE when there is none or its recorded states are not `states`.
// Kept out of walkNode: a walk without a previous node pays one test.
function reuseNode(value, states, depth, walk, root, prev, changed, match, matched, every, picks) {
  if (prev === null || !sameStates(prev.states, states))
    return NO_REUSE;
  return reuseChildren(value, depth, walk, root, prev, changed, match, matched, every, picks);
}

function shapeOf(value) {
  if (Array.isArray(value))
    return value.length;
  return typeof value === 'object' && value !== null ? -1 : -2;
}

function sameStates(recorded, states) {
  if (recorded === states)
    return true;
  if (recorded === undefined || recorded.length !== states.length)
    return false;
  for (let i = 0; i < states.length; i++) {
    if (recorded[i] !== states[i])
      return false;
  }
  return true;
}

// Whether a picking step selects by slice: which children it selects
// then depends on the array's length throughout.
function picksBySlice(picks, steps) {
  for (let p = 0; p < picks.length; p++) {
    if (steps[picks[p]].slices !== null)
      return true;
  }
  return false;
}

// The negative indexes the picking steps select by (null when none): the
// one child each selects moves with the array's length.
function negativeIndexes(picks, steps) {
  let found = null;
  for (let p = 0; p < picks.length; p++) {
    const indexes = steps[picks[p]].indexes;
    if (indexes === null)
      continue;
    for (let j = 0; j < indexes.length; j++) {
      if (indexes[j] < 0)
        (found ??= []).push(indexes[j]);
    }
  }
  return found;
}

// A changed-path trie node naming nothing below it: a child walked again
// with it keeps its previous node when its states are the recorded ones.
const UNCHANGED = Object.freeze({ whole: false, children: null });

function setChild(children, key, child) {
  if (child !== null)
    (children ??= new Map()).set(key, child);
  else if (children !== null)
    children.delete(key);
  return children;
}

// The node for a container whose states are the ones its previous node
// `prev` records (so `match`, `every` and `picks` are the ones it was
// built with), `changed` naming what changed below it: `prev` itself,
// patched in place - it belongs to the previous transform, which nothing
// reads again (evaluate hands each retained pre-pass to one transform),
// so a frame costs what its changed paths reach, not a copy of every
// child map on their way. NO_REUSE, before anything is patched, when the
// value changed shape where the states read it (an object became an
// array or back, or an array's length changed under a pick by slice) or a
// changed path names no index of an array: the caller walks it afresh.
// An array whose length changed under a pick by negative index walks
// again, beside the named elements and those past the previous end, the
// elements each such index selects at the previous and at the new length:
// no other child's states read the length.
function reuseChildren(value, depth, walk, root, prev, changed, match, matched, every, picks) {
  const steps = walk.steps;
  const isArray = Array.isArray(value);
  const length = isArray ? value.length : -1;
  const prevLength = prev.length;
  if (isArray ? prevLength < 0 : prevLength !== -1)
    return NO_REUSE;
  let moved = null;
  if (length !== prevLength && picks !== null) {
    if (picksBySlice(picks, steps))
      return NO_REUSE;
    moved = negativeIndexes(picks, steps);
  }
  const named = changed.children;
  if (named === null && length === prevLength)
    return prev;
  if (isArray && named !== null) {
    for (const segment of named.keys()) {
      if (scanArrayIndex(segment, 0, segment.length) < 0)
        return NO_REUSE;
    }
  }
  let children = prev.children;
  if (length < prevLength && children !== null) {
    for (let i = length; i < prevLength; i++)
      children.delete(i);
  }
  if (named !== null) {
    for (const [segment, below] of named) {
      const key = isArray ? scanArrayIndex(segment, 0, segment.length) : segment;
      if (isArray ? key >= length : !hasOwn(value, key)) {
        children = setChild(children, key, null);
        continue;
      }
      const member = value[key];
      const next = picks === null ? every : childStates(every, picks, steps, key, length, member, root);
      let child = null;
      if (next !== null) {
        child = below.whole
          ? walkNode(member, next, depth + 1, walk, root)
          : walkNode(member, next, depth + 1, walk, root,
            children === null ? null : children.get(key) ?? null, below);
      }
      children = setChild(children, key, child);
    }
  }
  // elements past the previous end are walked whether or not a path names them
  for (let i = prevLength; i < length; i++) {
    if (named !== null && named.has(String(i)))
      continue;
    const item = value[i];
    const next = picks === null ? every : childStates(every, picks, steps, i, length, item, root);
    children = setChild(children, i, next === null ? null : walkNode(item, next, depth + 1, walk, root));
  }
  if (moved !== null) {
    const walked = [];
    for (let j = 0; j < moved.length; j++) {
      for (let at = 0; at < 2; at++) {
        const i = (at === 0 ? prevLength : length) + moved[j];
        if (i < 0 || i >= length || i >= prevLength || walked.includes(i)
          || (named !== null && named.has(String(i))))
          continue;
        walked.push(i);
        const item = value[i];
        const next = childStates(every, picks, steps, i, length, item, root);
        children = setChild(children, i, next === null ? null
          : walkNode(item, next, depth + 1, walk, root, children === null ? null : children.get(i) ?? null, UNCHANGED));
      }
    }
  }
  if (children !== null && children.size === 0)
    children = null;
  if (children === null && !matched)
    return null;
  prev.match = match;
  prev.children = children;
  prev.length = length;
  prev.sole = undefined;
  prev.outMode = null;
  prev.outValue = undefined;
  prev.output = undefined;
  prev.others = null;
  return prev;
}

// The changed-path trie of a transform's `changedPaths`: per decoded RFC
// 6901 segment a node, `whole` where a path ends (everything at or below
// it may have changed), its `children` a Map by segment (null when none).
// Null - nothing reusable - when the paths are not an array of JSON
// Pointers, or one of them is the root's.
function changedTrieOf(paths) {
  if (!Array.isArray(paths))
    return null;
  const root = { whole: false, children: null };
  for (let i = 0; i < paths.length; i++) {
    let segments;
    try {
      segments = parseJSONPointer(paths[i]);
    }
    catch {
      return null;
    }
    if (segments.length === 0)
      return null;
    let node = root;
    for (let j = 0; j < segments.length && !node.whole; j++) {
      let child = node.children === null ? undefined : node.children.get(segments[j]);
      if (child === undefined) {
        child = { whole: false, children: null };
        (node.children ??= new Map()).set(segments[j], child);
      }
      node = child;
    }
    node.whole = true;
    node.children = null;
  }
  return root;
}

//#endregion

//#endregion

function enumeratePrepass(mode, tctx, root, ordinals) {
  const queries = mode.pathQueries;
  const bitMode = mode.bitMasks;
  for (let k = 0; k < ordinals.length; k++) {
    const ordinal = ordinals[k];
    const paths = getQueryPaths(queries[ordinal], tctx);
    for (let i = 0; i < paths.length; i++)
      insertPath(root, paths[i], ordinal, bitMode);
  }
  return root;
}

function buildPrepass(mode, tctx) {
  const walk = tctx.record ? mode.recordWalk : mode.walk;
  const bitMode = mode.bitMasks;
  let root = WALK_ABORT;
  let ordinals = mode.allOrdinals;
  if (walk !== null) {
    try {
      // the previous transform's node for this mode, where the caller named
      // what changed since: only a pure walk is reused (an enumerated path
      // reads more than its subtree, and is inserted into the walk's nodes)
      const reuse = tctx.reuse;
      const prev = reuse === null || walk.enumerated.length !== 0 ? undefined : reuse.prepasses[mode.id];
      root = prev === undefined
        ? walkNode(tctx.root, walk.starts, 0, walk, tctx.root)
        : walkNode(tctx.root, walk.starts, 0, walk, tctx.root, prev, reuse.changed);
      ordinals = walk.enumerated;
    }
    catch {
      root = WALK_ABORT;
    }
  }
  if (root === WALK_ABORT || root === null)
    root = new PrepassNode(bitMode ? 0 : undefined, null);
  enumeratePrepass(mode, tctx, root, ordinals);
  if (root.children === null && (bitMode ? root.match === 0 : root.match === undefined))
    root = null;
  tctx.prepasses[mode.id] = root;
  return root;
}

//#endregion

function scanBitRules(mode, value, loc, depth, tctx, mask) {
  const pathBits = mode.pathBits;
  const tests = mode.tests;
  const bodyEvals = mode.bodyEvals;
  for (let i = 0; i < bodyEvals.length; i++) {
    // a zero mask also covers location-less values: no bit can be set
    const bit = pathBits[i];
    if (bit !== 0 && (mask & bit) === 0)
      continue;
    const test = tests[i];
    if (test !== null && !test(value))
      continue;
    return bodyEvals[i](value, loc, depth, tctx);
  }
  return NO_RULE;
}

function scanSetRules(mode, value, loc, depth, tctx, matched) {
  const pathOrdinals = mode.pathOrdinals;
  const tests = mode.tests;
  const bodyEvals = mode.bodyEvals;
  for (let i = 0; i < bodyEvals.length; i++) {
    const ordinal = pathOrdinals[i];
    if (ordinal >= 0 && (matched === undefined || !matched.has(ordinal)))
      continue;
    const test = tests[i];
    if (test !== null && !test(value))
      continue;
    return bodyEvals[i](value, loc, depth, tctx);
  }
  return NO_RULE;
}

function describeLocation(loc, tctx, depth) {
  return loc === null ? 'a location-less value' : loc === LAZY ? materializeLocation(tctx, depth) : loc;
}

// How a lazily located dispatch's location derives from its caller's:
// one item of a $apply of a path from a value at `base` (a location, or
// LAZY for the caller's own).
class ApplyStep {
  constructor(segs, base, value, current) {
    this.segs = segs;
    this.base = base;
    this.value = value;
    this.current = current;
  }
}

// The location of the LAZY dispatch at `depth`, rebuilt from what each
// dispatch on its chain recorded at its depth: `tctx.keys[depth]` is the
// member name or index a rebuild descended through (its parent's location
// in `tctx.parents[depth - 1]`), or the ApplyStep and `tctx.items[depth]`
// the item index of a $apply. Only an error message reads it.
function materializeLocation(tctx, depth) {
  const key = tctx.keys[depth];
  if (key instanceof ApplyStep) {
    const base = key.base === LAZY ? materializeLocation(tctx, depth - 1) : key.base;
    return runSegmentsP(key.segs, key.value, base, key.current).paths[tctx.items[depth]];
  }
  const parent = tctx.parents[depth - 1];
  const base = parent === LAZY ? materializeLocation(tctx, depth - 1) : parent;
  return typeof key === 'number' ? base + '[' + key + ']' : appendName(base, key);
}

// `children` is the dispatched location's pre-pass children map (null
// when nothing matches below it, or when the mode tracks no matches);
// each child is dispatched with its node, so its own lookup is free.
// With `prune` (a share mode of path rules only) the map lists the only
// keys through which a deeper rule can still match: every other child is
// copied by reference without a dispatch and without building its
// normalized path.
function rebuildObject(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune) {
  const out = {};
  let changed = fresh;
  const lazy = mode.lazy && loc !== null;
  if (lazy)
    tctx.parents[depth] = loc;
  for (const key in value) {
    if (!hasOwn(value, key))
      continue;
    const node = children === null ? null : children.get(key) ?? null;
    if (prune && node === null) {
      setObjectMember(out, key, value[key]);
      continue;
    }
    let childLoc = null;
    if (lazy) {
      tctx.keys[depth + 1] = key;
      childLoc = LAZY;
    }
    else if (loc !== null) {
      childLoc = appendName(loc, key);
    }
    const child = dispatchMode(value[key], childLoc, mode, depth + 1, tctx, node);
    if (child === EMPTY) {
      changed = true;
      continue;
    }
    if (child instanceof Seq) {
      throw new JsltRuntimeError('JT2002',
        `member '${key}' at ${describeLocation(childLoc, tctx, depth + 1)} produced ${child.items.length} items`,
        mode.unmatchedPath);
    }
    setObjectMember(out, key, child);
    if (child !== value[key])
      changed = true;
  }
  return changed ? out : value;
}

function rebuildArray(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune) {
  const out = [];
  let changed = fresh;
  const lazy = mode.lazy && loc !== null;
  if (lazy)
    tctx.parents[depth] = loc;
  for (let i = 0; i < value.length; i++) {
    const node = children === null ? null : children.get(i) ?? null;
    if (prune && node === null) {
      out.push(value[i]);
      continue;
    }
    let childLoc = null;
    if (lazy) {
      tctx.keys[depth + 1] = i;
      childLoc = LAZY;
    }
    else if (loc !== null) {
      childLoc = loc + '[' + i + ']';
    }
    const child = dispatchMode(value[i], childLoc, mode, depth + 1, tctx, node);
    if (child === EMPTY) {
      changed = true;
    }
    else if (child instanceof Seq) {
      appendItem(out, child);
      changed = true;
    }
    else {
      out.push(child);
      if (child !== value[i])
        changed = true;
    }
  }
  return changed ? out : value;
}

// The rebuilds of an output mode in a transform given evaluate options: a
// child whose node keeps its output for this dispatch is answered by it,
// and every other child's output is kept on its node. Twins of the two
// above, so a call without options runs the rebuild it always ran.
function rebuildObjectReusing(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune) {
  const out = {};
  let changed = fresh;
  const lazy = mode.lazy && loc !== null;
  if (lazy)
    tctx.parents[depth] = loc;
  for (const key in value) {
    if (!hasOwn(value, key))
      continue;
    const node = children === null ? null : children.get(key) ?? null;
    if (prune && node === null) {
      setObjectMember(out, key, value[key]);
      continue;
    }
    let childLoc = null;
    let child = reusedOutput(node, value[key], mode, depth + 1);
    // a sequence is refused below with its location: dispatch it again
    if (child === NO_RULE || child instanceof Seq) {
      if (lazy) {
        tctx.keys[depth + 1] = key;
        childLoc = LAZY;
      }
      else if (loc !== null) {
        childLoc = appendName(loc, key);
      }
      child = dispatchMode(value[key], childLoc, mode, depth + 1, tctx, node);
      keepOutput(node, value[key], mode, depth + 1, child);
    }
    if (child === EMPTY) {
      changed = true;
      continue;
    }
    if (child instanceof Seq) {
      throw new JsltRuntimeError('JT2002',
        `member '${key}' at ${describeLocation(childLoc, tctx, depth + 1)} produced ${child.items.length} items`,
        mode.unmatchedPath);
    }
    setObjectMember(out, key, child);
    if (child !== value[key])
      changed = true;
  }
  return changed ? out : value;
}

function rebuildArrayReusing(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune) {
  const out = [];
  let changed = fresh;
  const lazy = mode.lazy && loc !== null;
  if (lazy)
    tctx.parents[depth] = loc;
  for (let i = 0; i < value.length; i++) {
    const node = children === null ? null : children.get(i) ?? null;
    if (prune && node === null) {
      out.push(value[i]);
      continue;
    }
    let child = reusedOutput(node, value[i], mode, depth + 1);
    if (child === NO_RULE) {
      let childLoc = null;
      if (lazy) {
        tctx.keys[depth + 1] = i;
        childLoc = LAZY;
      }
      else if (loc !== null) {
        childLoc = loc + '[' + i + ']';
      }
      child = dispatchMode(value[i], childLoc, mode, depth + 1, tctx, node);
      keepOutput(node, value[i], mode, depth + 1, child);
    }
    if (child === EMPTY) {
      changed = true;
    }
    else if (child instanceof Seq) {
      appendItem(out, child);
      changed = true;
    }
    else {
      out.push(child);
      if (child !== value[i])
        changed = true;
    }
  }
  return changed ? out : value;
}

// The share pruning decision lives in dispatchMode (one pre-pass node
// yields the match and the prune set); by the time the built-in rule
// rebuilds, descending is already known to be required or harmless.
function builtIn(value, loc, mode, depth, tctx, dispatchMode, children, prune, reuse) {
  if (mode.unmatched === 'error') {
    throw new JsltRuntimeError('JT2003',
      `no rule in mode ${JSON.stringify(mode.name)} matched ${describeLocation(loc, tctx, depth)}`,
      mode.unmatchedPath);
  }

  if (typeof value !== 'object' || value === null)
    return value;

  const fresh = mode.unmatched === 'fresh';
  if (reuse) {
    return Array.isArray(value)
      ? rebuildArrayReusing(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune)
      : rebuildObjectReusing(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune);
  }
  return Array.isArray(value)
    ? rebuildArray(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune)
    : rebuildObject(value, loc, mode, depth, tctx, dispatchMode, fresh, children, prune);
}

function compileMode(modelMode, compiledRules, prepassIdOf, walkCeiling, fallbackUnmatched, fallbackPath, lazy) {
  const rankedRules = modelMode === null ? NO_EXTERNAL_VALUES : modelMode.rules;
  const name = modelMode === null ? '' : modelMode.name;
  const unmatched = modelMode === null ? fallbackUnmatched : modelMode.unmatched;
  const unmatchedPath = modelMode === null ? fallbackPath : modelMode.unmatchedPath;
  let pathCount = 0;
  let allPathRules = true;
  for (let i = 0; i < rankedRules.length; i++) {
    const compiled = compiledRules[rankedRules[i].index];
    if (compiled.pathQuery === null)
      allPathRules = false;
    else
      pathCount++;
  }

  const bitMasks = pathCount <= 32;
  const pathBits = bitMasks ? new Array(rankedRules.length) : null;
  const pathOrdinals = bitMasks ? null : new Array(rankedRules.length);
  const pathQueries = new Array(pathCount);
  const tests = new Array(rankedRules.length);
  const bodyEvals = new Array(rankedRules.length);
  const ruleIndexes = new Array(rankedRules.length);
  let ordinal = 0;
  for (let i = 0; i < rankedRules.length; i++) {
    const compiled = compiledRules[rankedRules[i].index];
    if (compiled.pathQuery === null) {
      if (bitMasks)
        pathBits[i] = 0;
      else
        pathOrdinals[i] = -1;
    }
    else {
      pathQueries[ordinal] = compiled.pathQuery;
      if (bitMasks)
        pathBits[i] = 1 << ordinal;
      else
        pathOrdinals[i] = ordinal;
      ordinal++;
    }
    tests[i] = compiled.test;
    bodyEvals[i] = compiled.bodyEval;
    ruleIndexes[i] = compiled.index;
  }

  const walk = walkCeiling === null ? null : compileWalk(pathQueries, bitMasks, walkCeiling);
  return Object.freeze({
    // the pre-pass slot: modes with element-wise identical match-query
    // lists (the TOC/render idiom) share one pre-pass per transform
    id: prepassIdOf(pathQueries),
    name,
    unmatched,
    unmatchedPath,
    // no dispatch in this mode reads its location: a rebuild hands its
    // children LAZY instead of building theirs (see lazyModesOf)
    lazy,
    // Every rule of a share-mode chain requires a positional match: a
    // value without a match entry (off-spine, or location-less) can fire
    // nothing here or below and returns by reference without a scan.
    // Covers the zero-rule share mode (vacuously all-path).
    shareAllPaths: unmatched === 'share' && allPathRules,
    bitMasks,
    pathQueries: Object.freeze(pathQueries),
    // the single-walk automaton over the mode's walkable match paths
    // (null when none is), its twin building RecordedNodes for a transform
    // given evaluate options, and every path ordinal for the fallback
    walk,
    recordWalk: walk === null ? null : Object.freeze({ ...walk, record: true }),
    allOrdinals: Object.freeze(pathQueries.map((_, ordinal) => ordinal)),
    pathBits: pathBits === null ? null : Object.freeze(pathBits),
    pathOrdinals: pathOrdinals === null ? null : Object.freeze(pathOrdinals),
    tests: Object.freeze(tests),
    bodyEvals: Object.freeze(bodyEvals),
    ruleIndexes: Object.freeze(ruleIndexes),
  });
}

function buildModes(model, compiledRules, targetModes, walkCeiling, lazyModes) {
  const modelModes = new Map();
  const names = [];
  for (let i = 0; i < model.modes.length; i++) {
    const mode = model.modes[i];
    modelModes.set(mode.name, mode);
    names.push(mode.name);
  }
  for (const name of targetModes) {
    if (!modelModes.has(name)) {
      modelModes.set(name, null);
      names.push(name);
    }
  }

  const queryLists = [];
  const prepassIdOf = (pathQueries) => {
    for (let id = 0; id < queryLists.length; id++) {
      const seen = queryLists[id];
      if (seen.length !== pathQueries.length)
        continue;
      let same = true;
      for (let j = 0; j < seen.length && same; j++)
        same = seen[j] === pathQueries[j];
      if (same)
        return id;
    }
    queryLists.push(pathQueries);
    return queryLists.length - 1;
  };

  const modes = new Map();
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const modelMode = modelModes.get(name);
    const runtime = modelMode === null
      ? Object.freeze({
          ...compileMode(null, compiledRules, prepassIdOf, walkCeiling, model.unmatched, model.unmatchedPath, lazyModes.has(name)),
          name,
        })
      : compileMode(modelMode, compiledRules, prepassIdOf, walkCeiling, model.unmatched, model.unmatchedPath, lazyModes.has(name));
    modes.set(name, runtime);
  }
  return { modes, count: queryLists.length };
}

// The modes no dispatch of which reads its location (`modes`), and those
// of them that need no entry location either (`entries`): a mode reads
// its location when one of its rules does (`readsLoc`), or $applies a
// path from its current value into a mode that needs its entry location
// - one with a path rule (a $apply's dispatch looks its location up in
// the pre-pass) or that reads it. A least fixpoint over the $apply
// graph; a mode only reached as a $apply target has no rules and reads
// nothing. A rebuild in a mode of `modes` hands its children LAZY (their
// pre-pass nodes come with them); a $apply into a mode of `entries`
// hands its items LAZY.
function lazyModesOf(model, compiledRules, targetModes) {
  const ruleLists = new Map();
  for (let i = 0; i < model.modes.length; i++)
    ruleLists.set(model.modes[i].name, model.modes[i].rules);
  for (const name of targetModes) {
    if (!ruleLists.has(name))
      ruleLists.set(name, NO_EXTERNAL_VALUES);
  }
  const reads = new Set();
  const entry = new Set();
  for (const [name, ranked] of ruleLists) {
    for (let i = 0; i < ranked.length; i++) {
      const compiled = compiledRules[ranked[i].index];
      if (compiled.pathQuery !== null)
        entry.add(name);
      if (compiled.readsLoc)
        reads.add(name);
    }
    if (reads.has(name))
      entry.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, ranked] of ruleLists) {
      if (reads.has(name))
        continue;
      for (let i = 0; i < ranked.length && !reads.has(name); i++) {
        for (const target of compiledRules[ranked[i].index].locatedTargets) {
          if (entry.has(target)) {
            reads.add(name);
            entry.add(name);
            changed = true;
            break;
          }
        }
      }
    }
  }
  const modes = new Set();
  const entries = new Set();
  for (const name of ruleLists.keys()) {
    if (!reads.has(name))
      modes.add(name);
    if (!entry.has(name))
      entries.add(name);
  }
  return { modes, entries };
}

// The modes whose dispatch outputs a recorded node keeps (see
// RecordedNode), under the `memo` option: a mode built by a walk alone (an
// enumerated path's nodes are never kept across transforms) whose every
// reachable mode - itself, and transitively each mode a rule body's $apply
// dispatches into - holds only clean rule bodies (see bodyIsClean) and
// either no match path or this mode's own pre-pass. The node a dispatch
// is handed then answers for every match that dispatch can read.
function outputModesOf(modes, compiledRules, memoEnabled) {
  const found = new Set();
  if (!memoEnabled)
    return found;
  for (const mode of modes.values()) {
    if (mode.walk === null || mode.walk.enumerated.length !== 0)
      continue;
    const seen = new Set([mode]);
    const pending = [mode];
    let good = true;
    while (good && pending.length !== 0) {
      const reached = pending.pop();
      if (reached.pathQueries.length !== 0 && reached.id !== mode.id) {
        good = false;
        break;
      }
      const indexes = reached.ruleIndexes;
      for (let i = 0; i < indexes.length && good; i++) {
        const rule = compiledRules[indexes[i]];
        good = rule.clean;
        for (let j = 0; j < rule.targets.length && good; j++) {
          const target = modes.get(rule.targets[j]);
          if (!seen.has(target)) {
            seen.add(target);
            pending.push(target);
          }
        }
      }
    }
    if (good)
      found.add(mode);
  }
  return found;
}

function resolveExternalValues(externalNames, compiledRules, ext) {
  const globalValues = new Array(externalNames.length);
  for (let i = 0; i < externalNames.length; i++) {
    const name = externalNames[i];
    globalValues[i] = ext != null && hasOwn(ext, name) ? ext[name] : UNBOUND;
  }

  const ruleValues = new Array(compiledRules.length);
  for (let i = 0; i < compiledRules.length; i++) {
    const indexes = compiledRules[i].userIndexes;
    if (indexes.length === 0) {
      ruleValues[i] = NO_EXTERNAL_VALUES;
      continue;
    }
    const values = new Array(indexes.length);
    for (let j = 0; j < indexes.length; j++)
      values[j] = globalValues[indexes[j]];
    ruleValues[i] = values;
  }
  return ruleValues;
}

/**
 * Compile a normalized stylesheet model into the reusable transformation
 * evaluator and its user-external metadata.
 * @param {object} model - result of normalizeJsltStylesheet
 * @param {object} [options] - compile options
 * @param {boolean} [walkPaths=true] - match the walkable paths of a mode
 *   in one walk; false enumerates every match path on its own (the
 *   reference the single walk must equal, for differential tests)
 * @returns {{evaluate: Function, externals: readonly string[]}}
 */
export function compileJsltDispatch(model, options = {}, walkPaths = true) {
  const compileTypeTest = typeof options.compileTypeTest === 'function'
    ? options.compileTypeTest
    : null;
  const maxDepth = options.maxDepth === undefined ? 1024 : options.maxDepth;
  if (!Number.isInteger(maxDepth) || maxDepth < 0)
    throw new TypeError('options.maxDepth must be a non-negative integer');
  // the descent bound of every descendant segment the stylesheet holds:
  // its match paths, and the paths inside its rule bodies
  const descentCeiling = descentCeilingOption(options.maxDescentDepth, 'options.maxDescentDepth');
  const memoEnabled = options.memo === true;
  // JSONPath function extensions reach both places a stylesheet embeds
  // a path: the rules' match paths, and the path strings inside rule
  // bodies (through the query normalizer).
  // options carried into each rule body's normalizeQuery: the RFC 9535
  // path-function registry, plus the host's registered operators
  // (options.extensions) and $call functions (options.functions) — the
  // JSLT operator registry (registry.js) flows in exactly here. Built
  // whenever ANY of the three is present — and the calendar seam
  // (options.calendar) `$instant` and `$wall` read through, checked here
  // so a stylesheet without a rule body still refuses a wrong one.
  const calendar = options.calendar == null ? undefined : validateCalendar(options.calendar);
  const bodyOptions = (options.pathFunctions == null
    && options.extensions == null && options.functions == null && calendar === undefined)
    ? undefined
    : {
      pathFunctions: options.pathFunctions ?? undefined,
      extensions: options.extensions ?? undefined,
      functions: options.functions ?? undefined,
      calendar,
    };

  const tableBox = {
    dispatch: null,
    needsLoc: false,
    // the modes that read no location of their own, and those of them
    // that also look none up (no path rule): a $apply into one of the
    // latter hands it LAZY (see lazyModesOf)
    lazyModes: null,
    lazyEntries: null,
    // the output mode named `name` (see outputModesOf), or null
    outputMode: null,
    // a located $apply into an output mode (see applyReusing)
    applyReusing: null,
  };
  const targetModes = new Set();
  const compiled = withDescentCeiling(descentCeiling, () =>
    compileRules(model, compileTypeTest, tableBox, targetModes, memoEnabled, bodyOptions, descentCeiling));
  tableBox.needsLoc = model.anyPathRule || compiled.readsPath;
  const lazy = lazyModesOf(model, compiled.rules, targetModes);
  tableBox.lazyModes = lazy.modes;
  tableBox.lazyEntries = lazy.entries;
  const built = buildModes(model, compiled.rules, targetModes, walkPaths ? descentCeiling : null, tableBox.lazyModes);
  const modes = built.modes;
  const rootMode = modes.get('');
  const outputModes = outputModesOf(modes, compiled.rules, memoEnabled);

  // `node` is the location's pre-pass node when the caller already holds
  // it (a rebuild hands each child its own, null when absent), or
  // undefined when only the location string is known
  function dispatchMode(value, loc, mode, depth, tctx, node) {
    if (depth > maxDepth) {
      throw new JsltRuntimeError('JT2001',
        `dispatch depth ${depth} exceeded maxDepth ${maxDepth}`,
        mode.unmatchedPath);
    }
    if (depth > tctx.highestDepth)
      tctx.highestDepth = depth;

    // location-less values can never match a path rule; modes reached
    // only through location-less items never pay for a pre-pass
    let match; // rule bit mask (bit mode) or Set of ordinals, or undefined
    let children = null;
    if (loc !== null && mode.pathQueries.length !== 0) {
      if (node === undefined) {
        let root = tctx.prepasses[mode.id];
        if (root === undefined)
          root = buildPrepass(mode, tctx);
        node = root === null ? null : resolveLocation(root, loc);
      }
      if (node !== null) {
        match = node.match;
        children = node.children;
      }
    }
    if (mode.shareAllPaths) {
      // every rule needs a positional match: values without one (and all
      // location-less values) can fire nothing here or anywhere below
      if (children === null) {
        if (match === undefined)
          return value;
      }
      else if (match === undefined || match === 0) {
        // on the spine of a deeper match only: descend without a scan
        return builtIn(value, loc, mode, depth, tctx, dispatchMode, children, true,
          tctx.outputs && children !== null && outputModes.has(mode));
      }
    }
    const matched = mode.bitMasks
      ? scanBitRules(mode, value, loc, depth, tctx, match === undefined ? 0 : match)
      : scanSetRules(mode, value, loc, depth, tctx, match);
    if (matched !== NO_RULE)
      return matched;
    return builtIn(value, loc, mode, depth, tctx, dispatchMode, children, mode.shareAllPaths,
      tctx.outputs && children !== null && outputModes.has(mode));
  }

  // Each item a located $apply in an output mode selects, answered by the
  // output its node keeps where that is the one a dispatch would return
  // (see RecordedNode), else dispatched, keeping the output on its node. A
  // selector of name, index and wildcard steps (`chain`) is followed in
  // step with the pre-pass trie, building the location only of an item it
  // dispatches; any other is run as the path query a plain call runs, and
  // each item's node is looked up by its location.
  function applyReusing(mode, chain, segs, baseValue, baseLoc, current, depth, tctx, acc) {
    let root = tctx.prepasses[mode.id];
    if (chain !== null && root !== undefined) {
      applyChain(mode, chain, 0, baseValue, root === null ? null : resolveLocation(root, baseLoc),
        [], baseLoc, depth, tctx, acc);
      return;
    }
    const result = runSegmentsP(segs, baseValue, baseLoc, current);
    const vals = result.vals;
    const paths = result.paths;
    if (vals.length !== 0 && root === undefined) {
      // built where a plain call's first item builds it: past the depth guard
      if (depth > maxDepth)
        dispatchMode(vals[0], paths[0], mode, depth, tctx, undefined);
      root = buildPrepass(mode, tctx);
    }
    for (let i = 0; i < vals.length; i++) {
      const node = root === null ? null : resolveLocation(root, paths[i]);
      let output = reusedOutput(node, vals[i], mode, depth);
      if (output === NO_RULE) {
        output = dispatchMode(vals[i], paths[i], mode, depth, tctx, node);
        keepOutput(node, vals[i], mode, depth, output);
      }
      appendItem(acc, output);
    }
  }

  // Dispatch an item of a chain, at the location `keys` (member names and
  // indexes) lead to from `baseLoc`, keeping its output on its node.
  function dispatchItem(mode, value, node, keys, baseLoc, depth, tctx) {
    let loc = baseLoc;
    for (let i = 0; i < keys.length; i++)
      loc = typeof keys[i] === 'number' ? loc + '[' + keys[i] + ']' : appendName(loc, keys[i]);
    const output = dispatchMode(value, loc, mode, depth, tctx, node);
    keepOutput(node, value, mode, depth, output);
    return output;
  }

  // `keys` the member names and indexes from the $apply's base location
  // to `value`, whose pre-pass node is `node`.
  function applyChain(mode, chain, step, value, node, keys, baseLoc, depth, tctx, acc) {
    if (step === chain.length) {
      const output = reusedOutput(node, value, mode, depth);
      appendItem(acc, output !== NO_RULE ? output : dispatchItem(mode, value, node, keys, baseLoc, depth, tctx));
      return;
    }
    if (typeof value !== 'object' || value === null)
      return;
    const children = node === null ? null : node.children;
    const selector = chain[step];
    if (Array.isArray(value)) {
      if (selector.kind === 'name')
        return;
      let from = 0;
      let to = value.length;
      if (selector.kind === 'index') {
        from = selector.index < 0 ? value.length + selector.index : selector.index;
        if (from < 0 || from >= value.length)
          return;
        to = from + 1;
      }
      for (let i = from; i < to; i++) {
        keys.push(i);
        applyChain(mode, chain, step + 1, value[i], children === null ? null : children.get(i) ?? null,
          keys, baseLoc, depth, tctx, acc);
        keys.pop();
      }
      return;
    }
    if (selector.kind === 'index')
      return;
    if (selector.kind === 'name') {
      const name = selector.name;
      if (hasOwn(value, name)) {
        keys.push(name);
        applyChain(mode, chain, step + 1, value[name], children === null ? null : children.get(name) ?? null,
          keys, baseLoc, depth, tctx, acc);
        keys.pop();
      }
      return;
    }
    for (const key in value) {
      if (!hasOwn(value, key))
        continue;
      keys.push(key);
      applyChain(mode, chain, step + 1, value[key], children === null ? null : children.get(key) ?? null,
        keys, baseLoc, depth, tctx, acc);
      keys.pop();
    }
  }

  function dispatch(value, loc, modeName, depth, tctx) {
    const mode = modes.get(modeName);
    /* c8 ignore next 2 -- every static $apply target is registered at compile time */
    if (mode === undefined)
      throw new Error(`JSLT internal error: mode ${JSON.stringify(modeName)} was not compiled`);
    return dispatchMode(value, loc, mode, depth, tctx, undefined);
  }

  tableBox.dispatch = dispatch;
  tableBox.outputMode = (name) => {
    const mode = modes.get(name);
    return outputModes.has(mode) ? mode : null;
  };
  tableBox.applyReusing = applyReusing;
  Object.freeze(tableBox);

  if (rootMode.bodyEvals.length === 0 && rootMode.unmatched === 'share') {
    return Object.freeze({
      evaluate: (data) => data,
      externals: compiled.externals,
    });
  }

  const modeCount = built.count;
  const externalNames = compiled.externals;
  const compiledRules = compiled.rules;
  const sharedQueries = compiled.sharedQueries;
  const memoCaches = compiled.memoCaches;
  const rootLoc = tableBox.needsLoc ? '$' : null;
  // the all-unbound resolution is a compile-time constant; calls without
  // user bindings (the common case) share it instead of re-resolving
  const unboundRuleValues = resolveExternalValues(externalNames, compiledRules, null);
  // the input and pre-passes of the last transform given evaluate options
  // (null when there was none, or it threw)
  let retained = null;
  return Object.freeze({
    evaluate(data, ext, options) {
      const incremental = options != null;
      let reuse = null;
      if (incremental) {
        if (retained !== null && options.previous === retained.data) {
          const changed = changedTrieOf(options.changedPaths);
          if (changed !== null)
            reuse = { prepasses: retained.prepasses, changed };
        }
        retained = null;
      }
      // a transform reusing the outputs its previous one kept on the
      // pre-pass looks up no memo entry for them (see RecordedNode)
      const outputs = incremental && outputModes.size !== 0;
      const reusing = outputs && reuse !== null;
      // generation swap: entries unused for one full transform retire. A
      // reusing transform keeps both generations - the entries its reused
      // outputs stand for stay for a later transform that walks whole -
      // until it has added more entries than the last full transform used
      // (and 1024 more): the cache stays bounded however long it reuses.
      for (let i = 0; i < memoCaches.length; i++) {
        const box = memoCaches[i];
        if (reusing && box.current.size <= box.limit)
          continue;
        const retired = box.previous;
        box.previous = box.current;
        retired.clear();
        box.current = retired;
        if (!reusing)
          box.limit = box.previous.size + 1024;
      }
      const tctx = {
        root: data,
        ruleExternalValues: ext == null || externalNames.length === 0
          ? unboundRuleValues
          : resolveExternalValues(externalNames, compiledRules, ext),
        prepasses: new Array(modeCount),
        // a transform given evaluate options records its walks for the next
        record: incremental,
        // and, with output modes, keeps their outputs on the recorded nodes
        outputs,
        reuse,
        queryPaths: sharedQueries ? null : false,
        highestDepth: 0,
        // per depth, how a LAZY location derives (see materializeLocation)
        keys: [],
        parents: [],
        items: [],
      };
      try {
        const result = dispatchMode(data, rootLoc, rootMode, 0, tctx, undefined);
        if (incremental)
          retained = { data, prepasses: tctx.prepasses };
        return result;
      }
      catch (error) {
        // A synchronous JavaScript stack can be shallower than the
        // language's default 1024-dispatch guard. Never expose the host
        // RangeError for a recursive dispatch chain; preserve JT2001 as
        // the public resource-guard condition.
        if (error instanceof RangeError && tctx.highestDepth > 32) {
          throw new JsltRuntimeError('JT2001',
            `dispatch recursion exhausted the host call stack before maxDepth ${maxDepth}`,
            rootMode.unmatchedPath);
        }
        throw error;
      }
    },
    externals: externalNames,
  });
}

//#endregion
