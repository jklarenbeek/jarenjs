//@ts-check
/**
 * @file The Plan algebra: the dialect-neutral middle stage between the
 * engine's AST and a dialect's SQL. A plan is a plain JSON value —
 * inspectable, golden-testable without a database — and it carries NO
 * SQL text: every string in a plan is a member name, a type tag, an
 * external name or a reason sentence, never a fragment of any query
 * language. `assertNoSqlText` is the tripwire the tests run over every
 * golden.
 *
 * One plan shape covers this version: a guarded selection over ONE
 * collection with optional ordering, window, aggregate and a
 * whole-document projection — or, instead of an ordering and a window,
 * a k-nearest RANK the engine finishes over the rows the plan fetches,
 * or, instead of a projection, a fixed-width temporal BUCKET the plan
 * groups and aggregates itself. Constructs beyond it are residuals by
 * design (see ARCHITECTURE.md's deliberate-residual table).
 */

/** The plan format version, carried on every plan. */
export const PLAN_VERSION = 2;

/**
 * @typedef {'number' | 'text' | 'boolean' | 'null'} PlanFamily
 *
 * @typedef {{ segments: ({ name: string } | { index: number })[],
 *   type: string, column: string | null, mixed?: true, wholeColumn?: true,
 *   unpinned?: true, families?: PlanFamily[] }} PlanRef
 *   A typed reference into the stored document: `type` is the
 *   schema-declared type or `'unknown'`; `column` is the generated
 *   column name when the collection indexes this path. `mixed` marks a
 *   member the schema lets hold more than one kind, whose column answers
 *   the first type's kind alone unless `wholeColumn` says the column holds
 *   the member as the document does, whatever its kind; `unpinned` marks
 *   a path with a step a path engine may read off the other kind of
 *   container (an index, or a name that reads as one) whose container the
 *   schema leaves open, so a column spelled by the engine's path text may
 *   read the wrong member of a conforming document — it is not set where
 *   the table holds the column read under the dialect's guard, which reads
 *   the member the document does; `families` is carried
 *   by the two sides of a path comparison: every JSON family the schema
 *   lets the member hold.
 *
 * @typedef {{ lit: unknown } | { ext: string } | { seek: string }} PlanOperand
 *   A SEEK operand names one of the plan's own seeks: a scalar the
 *   database itself supplies before the statement runs (`PlanSeek`).
 *
 * @typedef {{ name: string, kind: 'number' | 'text', ref: PlanRef,
 *   bound: { op: 'le' | 'ge', lit: number | string },
 *   inner: 'max' | 'min', outer: 'min' | 'max',
 *   group: PlanRef | null, keys: (string | number)[] | null }} PlanSeek
 *   One anchor the plan asks the database for before it binds. An
 *   as-of batch cannot bound its far side by arithmetic on the probes:
 *   the row that answers the EARLIEST probe may lie arbitrarily far
 *   before it. The tight bound is the data's own — per group, the last
 *   instant at or before that probe — and the least of those over the
 *   groups is a scalar every group's answer is at or above. It is one
 *   aggregate read through the same declared index, and it binds
 *   through a TYPED slot: its type is the instant column's declared
 *   type, so the comparison needs no bind-time type branch.
 *
 * @typedef {(
 *   { p: 'and' | 'or', items: PlanPredicate[] } |
 *   { p: 'not', item: PlanPredicate } |
 *   { p: 'cmp', op: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge',
 *     ref: PlanRef, operand: PlanOperand } |
 *   { p: 'refCmp', op: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge',
 *     left: PlanRef, right: PlanRef, structures?: true } |
 *   { p: 'typeIs', ref: PlanRef, types: string[], positive: boolean } |
 *   { p: 'in', ref: PlanRef, operand: { list: (string | number)[] } | { ext: string }, kinds?: ('text' | 'number')[] } |
 *   { p: 'strop', kind: 'starts' | 'ends' | 'contains',
 *     ref: PlanRef, operand: PlanOperand } |
 *   { p: 'const', value: boolean } |
 *   { p: 'hop', hop: PlanHop } |
 *   { p: 'hopCount', hop: PlanHop, op: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge', lit: number } |
 *   { p: 'udf', name: string, key: string, raises?: true } |
 *   { p: 'bboxOverlap', columns: { w: string, s: string, e: string,
 *     n: string }, probe: { box: number[] } | { ext: string } |
 *     { circle: { centre: { external: string } | { literal: unknown },
 *       radius: { external: string } | { literal: unknown } } } } |
 *   { p: 'cellIn', column: string, cells: string[], keepEmpty?: boolean } |
 *   { p: 'cellPrefix', column: string, prefix: string } |
 *   { p: 'interval', columns: { start: string, end: string },
 *     probe: { from: number, to: number }, declared?: true, lower?: number,
 *     unpinned?: ({ name: string } | { index: number })[] } |
 *   { p: 'colCmp', op: 'eq' | 'lt' | 'le' | 'gt' | 'ge',
 *     column: string, operand: { lit: unknown } | { seek: string } }
 * )} PlanPredicate
 *   The last three are the SPATIAL forms: predicates over the derived
 *   index columns a model declares, which a spatial conjunct either
 *   translates to exactly or is proven to IMPLY. `bboxOverlap` is true
 *   when the row's stored box meets the probe's (touching edges count,
 *   as the kernel's `bboxIntersects` does); `cellIn` when the row's
 *   cell is one of the listed ones (the nine-cell neighbourhood, or a
 *   single whole cell); `cellPrefix` when it begins with a shorter one.
 *   None carries a `json_type` guard — the derived column IS the value
 *   — but each is TOTAL through its own `IS NOT NULL`, so a row with no
 *   box or no cell answers FALSE rather than SQL's NULL and negation
 *   still composes classically.
 *   A neighbourhood membership uses `keepEmpty: true` instead: NULL
 *   cells remain candidates so its residual preserves the query's error
 *   for an empty search item. Such a predicate is never exact.
 *
 *   `colCmp` is the same idea one comparison wide: a bound over a
 *   DECLARED column, with no `json_type` beside it. The planner builds
 *   it only where the comparison NARROWS and something else decides —
 *   the temporal refinements, whose residual re-runs the caller's own
 *   operator — because without the guard the column's own type rules
 *   decide a cross-type row rather than the engine's. Narrowing is what
 *   makes that safe: SQL's ordering keeps a row the guard would have
 *   dropped, never the other way about, and the kernel then answers for
 *   it. In exchange the statement stops reading the document once per
 *   row to discriminate a member the model already declared.
 *
 *   `interval` is the temporal one and carries no guard for the same
 *   kind of reason: the planner admits it only over a member the schema
 *   types as an object of two REQUIRED numeric bounds, so a stored
 *   bound that is absent or textual is a row the collection cannot
 *   hold. It is true where the row's half-open span meets the probe's
 *   — and, undeclared, ALSO where the row's own span is empty or
 *   reversed, which is not an overlap but a row §8.16 RAISES on: a
 *   pre-filter narrows, and a narrowing that swallowed an error would
 *   answer where the engine does not. `declared` marks the member a
 *   model interval, whose store and CHECK hold no such span: the
 *   conjunction alone, exact. `lower`, present only beside `declared`
 *   and only where the model also bounds the span's duration, is the
 *   least start a span meeting the probe can have (the probe's start
 *   less that duration): the start column is then bounded from both
 *   sides and its index sought between them.
 *
 * @typedef {(
 *   { p: 'leaf', index: number } |
 *   { p: 'key', index: number } |
 *   { p: 'agg', index: number } |
 *   { p: 'lit', value: unknown } |
 *   { p: 'object', members: { name: string, node: PlanProjectionNode }[] } |
 *   { p: 'array', items: PlanProjectionNode[] }
 * )} PlanProjectionNode
 *   The shape one projected row answers, rebuilt by the decoder from
 *   the LEAVES the statement fetched — never by parsing a JSON text the
 *   database assembled, which could not tell an absent member from a
 *   present `null`. `leaf` indexes the plan's `leaves`, one entry per
 *   DISTINCT member path (a path used twice is fetched once); `lit` is a
 *   value from the caller's document, present in every row even when it
 *   is `null`, where a leaf that finds nothing is omitted from its
 *   object and skipped in its array — the engine's own rule.
 *
 * @typedef {{ entity: string, binding: string,
 *   edges: { left: { binding: string, ref: PlanRef }, right: { binding: string, ref: PlanRef },
 *     op?: 'ne' | 'lt' | 'le' | 'gt' | 'ge' }[],
 *   filter: PlanPredicate | null }} PlanHop
 *   A navigation hop of an entity plan: the rows of another entity, found
 *   by column equalities with the rows of the plan's bindings — beside
 *   which an existence test may refine by a comparison an edge's `op`
 *   names — and kept by `filter` over the hop's own binding. The statement reads it as a
 *   correlated subselect — `EXISTS` for a `hop` predicate, `COUNT(*)`
 *   for a `hopCount` one, a scalar read for an order key or a projection
 *   leaf — never as a join, so it adds no row to the result.
 *
 * @typedef {{ ref: PlanRef, desc: boolean, emptyGreatest: boolean,
 *   hop?: PlanHop }} PlanOrderTerm
 *
 * @typedef {{ keys: { as: string, ref: PlanRef, binding?: string }[],
 *   aggregates: { as: string, fn: 'rows' | 'sum' | 'avg' | 'min' | 'max',
 *     ref: PlanRef | null, empty: 'zero' | 'omit' | 'null', countsNulls?: true,
 *     binding?: string }[],
 *   tree: PlanProjectionNode,
 *   order: 'first-seen' | { index?: number, aggregate?: number,
 *     desc: boolean, nullsFirst: boolean }[]
 * }} PlanGroup
 *   The GENERAL `GROUP BY`: one key per declared grouping name, the
 *   closed aggregate set over the group's rows, and the projection tree
 *   the decoder rebuilds each group's answer from — where a `key` node
 *   reads a key's value beside its JSON type (an absent key is a group
 *   whose member is omitted, which SQL's `NULL` alone could not say) and
 *   an `agg` node reads one aggregate under its `empty` rule. `order` is
 *   `'first-seen'`, the engine's own order of first appearance, or the
 *   group-key ordering an `$orderby` declared. Over a join a key or an
 *   aggregate names the `binding` it reads (the one binding otherwise), and
 *   only `'first-seen'` is planned. A plan carrying a group
 *   carries no `bucket` or `rank`. A `count` aggregate may wrap a
 * singleton group constructor, counting groups through a subquery.
 *   A `$distinct` is a group whose keys are its leaves, and a collection's
 *   keeps the plan's `order` when its rows are ordered by paths other than the
 *   one it projects: the statement numbers its rows in that order and a group
 *   stands where its first row does.
 *
 * @typedef {{ ref: PlanRef, every: number, origin: number, as: string,
 *   order: 'asc' | 'desc' | 'first-seen',
 *   aggregates: { fn: 'rows' | 'sum' | 'avg' | 'min' | 'max',
 *     ref: PlanRef | null, as: string,
 *     empty: 'null' | 'zero' | 'omit' }[],
 *   reading?: PlanRef }} PlanBucket
 *   The fixed-width temporal GROUP BY: the instant column, the ladder's
 *   width and anchor in epoch milliseconds, the name the bucket's start
 *   is answered under, how the groups are ordered, and one aggregate
 *   per answered member. `rows` is `COUNT(*)` — the count of SOURCE
 *   rows, duplicates and measured gaps included — and the four value
 *   aggregates skip a `NULL` reading exactly as the kernel skips a
 *   `null` one. `first-seen` order is the group's earliest row identity,
 *   which is the engine's own "order of first appearance" (§6.5).
 *   A plan carrying a bucket carries no `aggregate` and no `rank`.
 *   `reading` is set when the kernel reads a member of EVERY row whatever the
 *   aggregate (a `$resample`'s reading, which a row must carry as a number
 *   or `null`) and the schema does not require it: the statement then
 *   counts the rows that carry none, and a count above zero hands the
 *   question back to the engine, which refuses.
 *
 * @typedef {{ alternatives: { column: string, dims: number }[],
 *   probe: { lit: number[] } | { ext: string },
 *   offset: number, limit: number, margin: number }} PlanRank
 *   The k-nearest stage: every packed vector column declared over the
 *   subject with its width — ONE for a literal probe, whose width is
 *   known at plan time, and one per declared width for an external
 *   probe, whose width the BIND names — the probe (a plan-time literal
 *   vector, or the external that carries one at call time), the window
 *   the ENGINE will apply, and the inclusive score margin of the
 *   candidate cut. A plan with several alternatives emits one statement
 *   per width and binds exactly one: a `CASE` across the columns would
 *   read every one of them per row.
 *   The column cuts — every row whose column score is within `margin`
 *   of the `offset + limit`-th best is a candidate — and the engine
 *   decides: the original document, its whole ordering and window
 *   included, runs over the candidates' documents. A plan carrying a
 *   rank carries no order and no window of its own: nothing in SQL
 *   orders or limits the fetch.
 *
 * @typedef {{
 *   planVersion: number,
 *   alg: 'select',
 *   collection: string,
 *   filter: PlanPredicate | null,
 *   order: PlanOrderTerm[] | null,
 *   window: { offset: number, limit: number | null } | null,
 *   rank: PlanRank | null,
 *   bucket: PlanBucket | null,
 *   group: PlanGroup | null,
 *   seeks: PlanSeek[],
 *   aggregate: { fn: 'count' | 'exists' | 'sum' | 'avg' | 'min' | 'max',
 *     ref: PlanRef | null }
 *     | { fn: 'registered', ref: PlanRef, operator: string, sql: string }
 *     | null,
 *   project: 'document' | { path: PlanRef }
 *     | { tree: PlanProjectionNode, leaves: PlanRef[] },
 * }} Plan
 *   `project` is what each row answers: the whole document, or ONE
 *   member path — its value as JSON text beside its JSON type, so the
 *   reader tells a present `null` from an absent member and a boolean
 *   from an integer exactly as the engine does. An aggregate whose `fn`
 *   is `'registered'` is the Ring-3 one: `operator` is the registry name
 *   the document used and `sql` the function the store registered for it
 *   — a NAME, not a fragment of any query language, exactly as a `udf`
 *   predicate carries one.
 */

/**
 * A fresh select plan over one collection.
 * @param {string} collection
 * @returns {Plan}
 */
export function selectPlan(collection) {
  return {
    planVersion: PLAN_VERSION,
    alg: 'select',
    collection,
    filter: null,
    order: null,
    window: null,
    rank: null,
    bucket: null,
    group: null,
    seeks: [],
    aggregate: null,
    project: 'document',
  };
}

/**
 * @typedef {{ source: 'column' | 'document' | 'group' | 'identity',
 *   binding: string | null, column: string | null,
 *   path: (string | number)[] | null, desc: boolean,
 *   nullsFirst: boolean | null, tieBreaker: boolean }} EffectiveOrderTerm
 *   One term of the order a statement actually executes under. `source`
 *   is closed: a mapped `column`, a `document` path the dialect
 *   extracts, the `group` key of a bucketed plan, or the row `identity`
 *   the emitters append so a sequence answers in insertion order. Only
 *   a `column` term carries a column name, only a `document` term a
 *   path, and the identity term carries neither — its value is the
 *   row's, not the document's, which is why `nullsFirst` is `null`
 *   there (a row identity is never absent). `tieBreaker` marks a term
 *   the plan appended rather than one the caller declared.
 */

/**
 * Whether an order term reads its value from a mapped column rather
 * than the document. Two ref shapes reach here — a collection
 * {@link PlanRef}, which has a column or does not, and an entity ref,
 * which also carries a flavor, so a flavored ref answers by its flavor
 * and only a plain one by its column.
 *
 * An `entity-epoch` column EXISTS and is still not ordered by, which is
 * the one case worth stating. That column is a pre-filter: a predicate
 * narrows through its index and then decides on the document's string
 * (see `emit.js`), so the string stays the value and the column stays
 * an accelerator. An ordering has no such two-step form — what the
 * `ORDER BY` names is the order — and the two orders differ whenever
 * the stored strings are not canonical (one instant spelled `+01:00`
 * and `Z`, or with and without milliseconds). Ordering by the column
 * would answer a different order than the same member's predicates
 * compare by, and than the residual sorts by in memory, so a member's
 * order is its codepoint order everywhere, whatever column shadows it
 * (MODEL-FORMAT §9.3).
 * @param {any} ref
 * @returns {boolean}
 */
export function ordersByColumn(ref) {
  return ref.flavor === undefined ? ref.column !== null : ref.flavor === 'entity-column';
}

/**
 * One declared order term as its effective form.
 * @param {{ ref: any, desc: boolean, emptyGreatest: boolean }} term
 * @param {string | null} [binding]
 * @returns {EffectiveOrderTerm}
 */
function declaredTerm(term, binding = null) {
  const byColumn = ordersByColumn(term.ref);
  return {
    // Jaren's default sorts an empty key least: NULLS FIRST ascending,
    // NULLS LAST descending — and mirrored for `$empty: 'greatest'`
    source: byColumn ? 'column' : 'document',
    binding,
    column: byColumn ? term.ref.column : null,
    path: byColumn ? null : term.ref.segments.map((segment) =>
      ('name' in segment ? segment.name : segment.index)),
    desc: term.desc,
    nullsFirst: term.emptyGreatest === term.desc,
    tieBreaker: false,
  };
}

/**
 * The row-identity tie-breaker an emitter appends.
 * @param {string | null} [binding]
 * @param {boolean} [tieBreaker]
 * @returns {EffectiveOrderTerm}
 */
function identityTerm(binding = null, tieBreaker = true) {
  return { source: 'identity', binding, column: null, path: null,
    desc: false, nullsFirst: null, tieBreaker };
}

/**
 * The effective order a set of declared terms executes under: the
 * terms themselves, then one row-identity tie-breaker per binding —
 * the ordering the emitters append so a collection answers in its
 * insertion order and a join in the engine's nested-loop order. Given
 * `keyColumns`, the appended tie-breaker is the primary key instead
 * (keyset mode: a continuation must resume from a value the row
 * carries, which a row identity is not).
 * @param {{ ref: any, desc: boolean, emptyGreatest: boolean,
 *   binding?: string }[] | null} terms
 * @param {{ bindings?: (string | null)[],
 *   keyColumns?: readonly string[] }} [options]
 * @returns {EffectiveOrderTerm[]}
 */
export function effectiveOrder(terms, options = undefined) {
  const declared = (terms ?? []).map((term) =>
    declaredTerm(term, term.binding ?? null));
  const keyColumns = options?.keyColumns;
  if (keyColumns !== undefined) {
    for (const column of keyColumns) {
      // a key column is NOT NULL, so its null placement is the ASC
      // default, spelled rather than branched on
      if (!declared.some((term) => term.source === 'column' && term.column === column)) {
        declared.push({ source: 'column', binding: null, column,
          desc: false, nullsFirst: true, path: null, tieBreaker: true });
      }
    }
    return declared;
  }
  for (const binding of options?.bindings ?? [null]) declared.push(identityTerm(binding));
  return declared;
}

/**
 * The effective order of one plan — the same normalized order its
 * emitter renders, never read back out of SQL. `null` is the honest
 * answer for a statement that orders nothing: an aggregate answers one
 * row, and a k-nearest fetch is deliberately unordered because the
 * ENGINE ranks the candidates it returns.
 * @param {any} plan - a select, entity-select or entity-join plan
 * @returns {EffectiveOrderTerm[] | null}
 */
export function planOrder(plan) {
  if (plan === null || plan === undefined) return null;
  if (plan.alg === 'entity-select' || plan.alg === 'entity-join') {
    if (plan.aggregate !== null) return null;
    const bindings = plan.bindings;
    const forward = bindings.flatMap((binding) => binding.keys === undefined
      ? [identityTerm(binding.name)] : binding.keys.map((column) => ({
        source: 'column', binding: binding.name, column, path: null,
        desc: false, nullsFirst: true, tieBreaker: true,
      })));
    // a `$reverse` reads every row identity descending
    const ties = plan.reverse === true ? forward.map((term) => ({ ...term, desc: true })) : forward;
    if (plan.group) {
      const group = plan.group;
      const terms = group.order === 'first-seen' ? [] : group.order.map((term) => ({
        source: 'group', binding: bindings[0].name,
        column: term.aggregate === undefined ? group.keys[term.index].as : `a${term.aggregate}`,
        path: null, desc: term.desc, nullsFirst: term.nullsFirst, tieBreaker: false,
      }));
      // an order that ranks every two groups apart leaves no tie to break,
      // and the statement orders by it alone
      if (ranksGroupsApart(group)) return terms;
      return [...terms, ...ties.map((term) => ({ ...term, source: 'group',
        column: term.column, tieBreaker: group.order !== 'first-seen' }))];
    }
    return [...(plan.order ?? []).map((term) => declaredTerm(term, term.binding)), ...ties];
  }
  if (plan.aggregate !== null || plan.rank !== null) return null;
  if (plan.bucket !== null) {
    // the bucket owns its own ordering: the group key, or — for the
    // engine's order of first appearance — the group's earliest row
    return [plan.bucket.order === 'first-seen'
      ? identityTerm(null, false)
      : { source: 'group', binding: null, column: plan.bucket.as, path: null,
        desc: plan.bucket.order === 'desc', nullsFirst: false, tieBreaker: false }];
  }
  return effectiveOrder(plan.order);
}

/**
 * The shape of a disjunct of an `$or` that a dialect bounding a statement's
 * terms spells, with every other disjunct of its shape, as ONE table-driven
 * membership (emit.js `foldPairs`, which the planner counts as one term:
 * `predicateTerms`): a conjunction of two or more comparisons with literals —
 * `eq`, `lt`, `le`, `gt` or `ge` — of an entity's own columns or a
 * collection's members of one declared type, a string with a string, a number
 * or integer with a number (a collection's within ±(2^53 − 1)), one of them an
 * equality the membership seeks: a string's, or a number's over an entity
 * column an index leads under no condition that holds no key (`indexed`), its
 * literal's interval of decimals found through that index. `null` for any
 * other disjunct, which stays as it is.
 * @param {any} pred
 * @returns {string | null}
 */
export function pairKey(pred) {
  if (pred.p !== 'and' || pred.items.length < 2) return null;
  let seeks = false;
  /** @type {any[]} */
  const parts = [];
  for (const item of pred.items) {
    if (item.p !== 'cmp' || !PAIR_OPS.has(item.op) || !('lit' in item.operand)) return null;
    const { ref } = item;
    const lit = item.operand.lit;
    // an entity's own column, or a collection's member of one declared type
    const type = ref.flavor === 'entity-column' && ref.codec === undefined && ref.nullPolicy !== 'null' ? ref.storage
      : ref.flavor === undefined && ref.mixed !== true && ref.unpinned !== true ? ref.type : null;
    const fits = type === 'string' ? typeof lit === 'string'
      : (type === 'integer' || type === 'number') && typeof lit === 'number' && Number.isFinite(lit)
        && (ref.flavor !== undefined || Math.abs(lit) <= Number.MAX_SAFE_INTEGER);
    if (!fits) return null;
    // the membership seeks a string's equality, or a number's over an entity
    // column an index leads, by the interval of decimals its literal names
    if (item.op === 'eq' && (type === 'string'
      || (ref.flavor === 'entity-column' && ref.indexed === true && ref.holdsKey !== true))) seeks = true;
    parts.push([ref, item.op]);
  }
  return seeks ? JSON.stringify(parts) : null;
}

/** The comparisons a disjunct of one pair shape holds ({@link pairKey}). */
const PAIR_OPS = new Set(['eq', 'lt', 'le', 'gt', 'ge']);

/**
 * The member a conjunction's `$ne` leaf tests, as a key equal for two leaves
 * over one member, where a dialect that bounds a statement's terms spells
 * two or more such leaves as the member's presence and ONE negated
 * membership in their list (emit.js `regroupInequalities`, which counts them
 * as one term: `predicateTerms`), or `null` for a leaf left as it is: a
 * literal a list cannot carry (`holds`: a string the server holds in no JSON
 * value, or a number JSON cannot spell, an infinity), a column whose
 * membership list is not the same comparison as its `<>` (a `number` column
 * compares a double there, and the list a `numeric`), and an external
 * anywhere but over a string column that reads a NULL as no member (whose
 * `<>` against an external is the list's: an external of another type
 * differs from every string). An epoch member's `$ne` and list both read its
 * document. A literal's key and an external's are apart: each folds into a
 * list of its own kind.
 * @param {any} pred @param {(literal: string) => boolean} holds
 * @returns {string | null}
 */
export function inequalityKey(pred, holds) {
  if (pred.p !== 'cmp' || pred.op !== 'ne') return null;
  const { flavor, storage, codec } = pred.ref;
  if ('ext' in pred.operand) {
    return flavor === 'entity-column' && storage === 'string' && (codec === undefined || codec === 'text')
      && pred.ref.nullPolicy !== 'null' ? `ext:${JSON.stringify(pred.ref)}` : null;
  }
  if (!('lit' in pred.operand)) return null;
  const lit = pred.operand.lit;
  if (typeof lit === 'string' ? !holds(lit) : !Number.isFinite(lit)) return null;
  if (flavor === 'entity-column' && !((storage === 'integer' && (codec === undefined || codec === 'integer'))
    || (storage === 'string' && (codec === undefined || codec === 'text')))) return null;
  return JSON.stringify(pred.ref);
}

/**
 * The one value family two compared paths hold when each can hold that
 * family and no other — `'number'` or `'text'`. Such a comparison is the
 * plain `left op right` over two present values; every other pair of
 * families is decided one family at a time.
 * @param {{ left: PlanRef, right: PlanRef }} comparison - a `refCmp` node
 * @returns {'number' | 'text' | null}
 */
export function plainFamily(comparison) {
  const left = comparison.left.families;
  const right = comparison.right.families;
  return left?.length === 1 && right?.length === 1 && left[0] === right[0]
    && (left[0] === 'number' || left[0] === 'text') ? left[0] : null;
}

/**
 * Conjoin a predicate onto a plan's filter.
 * @param {PlanPredicate | null} filter
 * @param {PlanPredicate} predicate
 * @returns {PlanPredicate}
 */
export function conjoin(filter, predicate) {
  if (filter === null) return predicate;
  if (filter.p === 'and') return { p: 'and', items: [...filter.items, predicate] };
  return { p: 'and', items: [filter, predicate] };
}

/**
 * Tokens that must never appear anywhere in a plan: if one does, SQL
 * text leaked out of the dialect layer into the neutral algebra.
 */
const SQL_TOKENS = [
  'SELECT', 'WHERE', 'ORDER BY', 'LIMIT ', 'INSERT', 'FROM ',
  'jsonb_extract', 'json_type', 'substr(', 'instr(', '"doc"', '@p1', ' AS ',
  'GROUP BY', 'COUNT(',
];

/**
 * Throw when a plan value carries anything that smells like SQL.
 * @param {unknown} plan
 */
export function assertNoSqlText(plan) {
  const text = JSON.stringify(plan);
  for (const token of SQL_TOKENS) {
    if (text.includes(token))
      throw new Error(`plan carries SQL text: found '${token}'`);
  }
}

/**
 * Whether a planned predicate binds a string literal `refused` names: the
 * operand of a comparison or a string operator (bound as text), or an item
 * of a membership list (bound inside its JSON text, `listed`).
 * @param {any} pred
 * @param {(text: string, listed: boolean) => boolean} refused
 * @returns {boolean}
 */
export function bindsText(pred, refused) {
  switch (pred.p) {
    case 'and': case 'or': return pred.items.some((/** @type {any} */ item) => bindsText(item, refused));
    case 'not': return bindsText(pred.item, refused);
    case 'cmp': case 'strop': return typeof pred.operand.lit === 'string' && refused(pred.operand.lit, false);
    case 'in': return Array.isArray(pred.operand.list)
      && pred.operand.list.some((/** @type {any} */ item) => typeof item === 'string' && refused(item, true));
    // a hop's filter is bound in the correlated subselect that tests or
    // counts the related rows, as a root's own filter is
    case 'hop': case 'hopCount': return pred.hop.filter != null && bindsText(pred.hop.filter, refused);
    default: return false;
  }
}

/**
 * Whether a grouping's order ranks any two groups apart: it names every
 * group key, and two groups differ in one of them. An order that does not
 * (an aggregate, a key left out, none at all) leaves ties, and tied groups
 * come out by first appearance.
 * @param {{ keys: any[], order: 'first-seen' | { index?: number, aggregate?: number }[] }} group
 * @returns {boolean}
 */
export function ranksGroupsApart(group) {
  const order = group.order;
  return order !== 'first-seen' && group.keys.every((_, index) =>
    order.some((term) => term.aggregate === undefined && term.index === index));
}
