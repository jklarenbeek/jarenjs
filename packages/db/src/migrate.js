//@ts-check
/**
 * @file Document migrations: two model documents diff into a
 * migration document whose steps are rendered DDL, JSLT data
 * transforms and query assertions; the migration replays on a shadow
 * database first. Unchanged history columns keep their original fingerprints;
 * versioned side receipts bind complete canonical documents and stored rows.
 * New 0.2 documents carry exact canonical model endpoints. Applied legacy
 * histories need explicit reviewed attestation before they grant authority.
 *
 * The persisted 32-bit FNV-1a `from`/`to` and checksum fields can collide;
 * they remain compatibility fingerprints, never proof of exact content.
 * Canonical endpoint identity omits model rename hints. Execution snapshots
 * retain declaration order, including an adopted shadow boundary's model.
 *
 * Like the query emitter, this module is part of the emitter layer:
 * the structural SQL it composes (the history table's statements, the
 * batched row walk) is built from dialect primitives, and every
 * planner-produced statement is rendered by the dialect into the
 * migration DOCUMENT — shown before it is ever executed.
 */

import { canonicalizeJson } from '@jarenjs/json/canonical';
import { hashContent } from '@jarenjs/core/string';
import { resolveRuntime } from '@jarenjs/core/runtime';
import { refuseCancelled } from './cancellation.js';
import { cloneJson, setObjectMember, isPlainOptions, isJsonObject } from '@jarenjs/core/object';
import { withoutModelRenameHints } from '@jarenjs/core/model';
import { schemaPosition } from './schema-positions.js';

import { DbCompileError, isJarenCoded, wrapDriverError } from './errors.js';
import { readOptions, readControls } from './options.js';
import { storedKeyMatches } from './key-text.js';
import { chain, inOrder, attempt, useStatementOnce } from './driver.js';
import { isThenable } from '@jarenjs/core/function';
import { migrationLease, OWNER_LEASE_DEFAULT_MS, OWNER_LEASE_MIN_MS, threadLeaseOf } from './owner.js';
import { fenceStatements, readNotice } from './fence.js';
import { relationalEngine } from './relational.js';
import { createCursor, createSyncCursor } from './cursor.js';
import { normalizeModel as normalizeStoreModel, verifyModelTables, declaredChecksOf } from './store.js';
import { TEMPORAL_HOOKS } from './temporal.js';
import { planQuery } from './plan.js';
import { createQueryEngine, createQueryState } from './query.js';
import { HISTORY_TABLE, NAMESPACE, NAMESPACE_DIALECTS, ENGINE_TABLES, NUMBER_TEXT_FUNCTION, boundedName, engineNames, isEngineTable, physicalName, logicalName, ownsName, checkNamespace, namespaceOfName, refuseLongNamespace, ownTablesOf } from './engine-metadata.js';
import { physicalSql, renameObjects, namesOnlyAsObject, namedObjects } from './namespace-sql.js';
import { modelIdentity, migrationIdentity } from './migration-identity.js';
import { migrationChecksum, admittedDocument, isAdmittedDocument, documentText, receiptText, historyStatements, readMigrationHistory, checkHistoryObservation, checkAppliedRows,
  historyHeader, identityRows, checkHistoryIdentity, checkHistoryChain, writeIdentityRows } from './migration-history.js';
export { HISTORY_TABLE, ENGINE_TABLES };
import { DOC_COLUMN, keyCheckName, planCollection, withoutContainerKeys, verifyShape, legacyColumnTypes, earlierIndexesHeld, planEntity as planEntityTable, planJoinTable, joinIndexName, clipToBytes, plannedExpression, acceptsColumn, columnExpression, creationOrder, kindIndexSql, kindIndexTerms, prefixKeys, kindIndexDropSql, orderIndexSql, numberCheckOf, planInvariants, MANAGED_SQL_OPTIONS, NATURAL_NAME_MARK } from './ddl.js';
import { normalizeEntities as normalizeModelEntities, explainMapping as explainModelMapping, asHistory } from './model.js';
import { storeTemporals } from './temporals.js';
import { derivedValue, memberAt, registerDeriveFunctions } from './derive.js';
import { mergeEntityRow } from './graph.js';
import { entityCore } from './entity.js';
import { sqlTokens, readIntervalGuards, readsConforming } from './dialects/check-read.js';
import { isKeyword } from './sql.js';
import { MEMBER_WHEN } from './dialect.js';
import { comparableDeclaredSql } from './schema-sql.js';
import { applyTableMigration, tablePlanDifference } from './table-migration.js';
import { withForeignKeySettings } from './foreign-key-scope.js';
import { withMigrationConnection, discardAtClose, checkMigrationTarget, physicalTargetOf, comparePhysicalTarget, verifyShadowOwnership, physicalObjectKey, migrationOwnerOf, lockMigration, migrationWriterSettings, preservationSchemaOf, verifyPreservation, checkPhysicalPreservation, sqliteDatabasePath } from './migration-target.js';
import { namespaceSchema } from './introspect.js';
import { shadowStateOf, shadowKey, shadowPassed, rememberShadow, referenceKey, rememberedReference, rememberReference } from './shadow-cache.js';
import { withNamespaceCatalog } from './namespace-catalog.js';
import { nonCodePointEncoding, verifyPhysical, namespacePrograms, heldPrograms, earlierSpellings, sameTriggerText } from './physical.js';
import { CURRENT_SPELLING, PROGRAM_SPELLINGS } from './dialects/program-spellings.js';
import { STORED_ROW } from './dialects/invariant-sql.js';
import { PREFIX_CHARACTERS } from './text-prefix.js';
import { writeTransaction } from './thread-writers.js';
import { walkPhysicalRows, transformPhysicalRows } from './physical-transform.js';
import {
  MIGRATION_VERSION, isPerDocumentAssertion, compileDocumentStep, checkMigrationDocument, checkReplacement,
  stepFailure, normalizeAssertionBounds, ASSERTION_BOUNDS_DEFAULT, createAssertionBoundGuard,
  compileStepQuery, compileStepJslt,
} from './document-steps.js';
import { decimalEdge } from './double-interval.js';

/** The store namespace a run, a status or an adoption reads a model in. @type {WeakMap<object, string>} */
const MODEL_NAMESPACES = new WeakMap();

/**
 * `model` as a run in `namespace` plans and verifies it: every table its
 * store owns, and every object named from one, behind the namespace's prefix
 * ({@link physicalName}), as that namespace's store names them. The document
 * is the same (a shallow copy, its canonical text and hash unchanged); the
 * default namespace's model is the model itself.
 * @param {any} model @param {string | undefined} namespace @returns {any}
 */
function inNamespace(model, namespace) {
  if (namespace === undefined || model === null || typeof model !== 'object' || MODEL_NAMESPACES.get(model) === namespace) return model;
  const copy = { ...model };
  MODEL_NAMESPACES.set(copy, namespace);
  return copy;
}

/** The namespace a model is read in ({@link inNamespace}), `undefined` for the default one. @param {any} model */
const namespaceOfModel = (model) => (model !== null && typeof model === 'object' ? MODEL_NAMESPACES.get(model) : undefined);

/**
 * A model normalized as a migration reads it: with the temporal seam's
 * hooks always, so a model declaring a temporal member plans — as history
 * too — whether or not the host installed the seam on a store. A model read
 * in a namespace gives each collection that namespace, which its plan names
 * its table for.
 * @param {any} model @param {Record<string, any>} [expressions]
 * @returns {Map<string, any>}
 */
const normalizeModel = (model, expressions = undefined) => {
  const collections = normalizeStoreModel(model, expressions, TEMPORAL_HOOKS);
  const namespace = namespaceOfModel(model);
  if (namespace === undefined) return collections;
  return new Map([...collections].map(([name, collection]) => [name, Object.isFrozen(collection)
    ? { ...collection, storeNamespace: namespace } : Object.assign(collection, { storeNamespace: namespace })]));
};

/** @type {{ temporals: any } | undefined} */
let planningSeam;
/**
 * The temporal seam a migration reads a model's own expressions with, as it
 * normalizes collections with the hooks: always, so an entity whose
 * invariant or `{ query }` default reads `$instant` or `$wall` plans — as
 * history too — on any host (a document step compiles with the calendar
 * likewise: `compileStepQuery` of document-steps.js).
 * @returns {{ temporals: any }}
 */
const planning = () => (planningSeam ??= Object.freeze({ temporals: storeTemporals() }));
/** @param {any} model @returns {Map<string, any>} */
const normalizeEntities = (model) => normalizeModelEntities(model, planning());
/**
 * An entity's table as a migration plans it: with the temporal seam's hooks
 * always, as its model is normalized with them.
 * @param {string} name @param {any} entityMapping @param {any} mapping @param {any} dialect
 * @param {{ deferCycles?: boolean, expressions?: Record<string, any> }} [options]
 * @returns {any}
 */
const planEntity = (name, entityMapping, mapping, dialect, options = {}) =>
  planEntityTable(name, entityMapping, mapping, dialect, { ...options, temporalHooks: TEMPORAL_HOOKS });
/** The mapping a migration reads, naming a namespace's tables for a model read in one. @param {any} model @returns {any} */
const explainMapping = (model) => {
  const namespace = namespaceOfModel(model);
  return explainModelMapping(model, namespace === undefined ? planning() : { ...planning(), namespace });
};

export { MIGRATION_VERSION, isPerDocumentAssertion, ASSERTION_BOUNDS_DEFAULT };

/**
 * Whether every document valid under `from` is still valid under `to` —
 * a WIDENING, so the stored documents need no transform and the planner
 * owes the operator no draft step.
 *
 * The rule is deliberately narrow, because the consequence of a wrong
 * `true` is an unattended migration leaving invalid documents behind:
 * the two object schemas must be identical except that `to` may ADD
 * properties none of which it requires, and may REQUIRE FEWER of them.
 * Every keyword they share — including every property they share — must
 * be canonically equal; a changed subschema, a removed property
 * declaration (which a closed object would then refuse as an
 * additional one), a widened `additionalProperties` and any other
 * keyword only one of them carries (a constraint or an annotation that
 * appeared or disappeared) are all left to the operator. Anything not
 * understood answers `false`.
 * @param {any} from
 * @param {any} to
 * @returns {boolean}
 */
function isWidening(from, to) {
  if (!isJsonObject(from) || !isJsonObject(to)) return false;
  const fromRequired = from.required ?? [];
  const toRequired = to.required ?? [];
  if (!Array.isArray(fromRequired) || !Array.isArray(toRequired)) return false;
  // a member `to` requires and `from` did not is a NARROWING
  if (toRequired.some((name) => !fromRequired.includes(name))) return false;

  for (const keyword of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (keyword === 'required') continue;
    if (keyword === 'properties') {
      const fromProperties = from.properties ?? {};
      const toProperties = to.properties ?? {};
      if (!isJsonObject(fromProperties) || !isJsonObject(toProperties)) return false;
      for (const name of Object.keys(fromProperties)) {
        // a declaration that disappeared, or one whose shape changed
        if (!Object.hasOwn(toProperties, name)) return false;
        if (canonicalizeJson(fromProperties[name]) !== canonicalizeJson(toProperties[name])) return false;
      }
      // A NEW property is admitted only while nothing requires it AND
      // the old schema was CLOSED. Under an open schema a stored
      // document may already carry that member with any shape at all —
      // `age: "seven"` was valid before and the new `age: { type:
      // 'integer' }` refuses it — so naming the member for the first
      // time NARROWS what is already stored.
      for (const name of Object.keys(toProperties)) {
        if (Object.hasOwn(fromProperties, name)) continue;
        if (toRequired.includes(name) || from.additionalProperties !== false) return false;
      }
      continue;
    }
    // a keyword on one side only — a constraint or an annotation that
    // appeared or disappeared — is a change this check does not prove
    // harmless, and an absent value has no canonical form to compare
    if (!Object.hasOwn(from, keyword) || !Object.hasOwn(to, keyword)) return false;
    if (canonicalizeJson(from[keyword]) !== canonicalizeJson(to[keyword])) return false;
  }
  return true;
}

/**
 * Whether an index planned under one model must be rebuilt for its
 * declaration under the other: its uniqueness, its column list (with the
 * kind keys a unique index adds after it), the columns it keys by a prefix of
 * their string or its condition changed. The collection and entity diffs share this one
 * comparison. Columns compare element by element, so a column name containing
 * a comma never equals a split of it (`['a,b']` is not `['a', 'b']`); a
 * condition compares as the plan renders it, the text every open verifies,
 * and neither engine alters one in place. An expression index's expression is
 * its generated column's, compared with the column.
 * @param {{ unique: boolean, columns: readonly string[], terms?: readonly string[], prefixed?: readonly string[], where?: string }} from
 * @param {{ unique: boolean, columns: readonly string[], terms?: readonly string[], prefixed?: readonly string[], where?: string }} to
 * @returns {boolean}
 */
export function indexChanged(from, to) {
  const differ = (/** @type {readonly string[]} */ a, /** @type {readonly string[]} */ b) =>
    a.length !== b.length || a.some((key, at) => key !== b[at]);
  return from.unique !== to.unique || differ(from.columns, to.columns) || differ(from.terms ?? [], to.terms ?? [])
    || differ(from.prefixed ?? [], to.prefixed ?? []) || (from.where ?? null) !== (to.where ?? null);
}

/**
 * The physical mapping a connection's driver imposes on derived index
 * columns. A driver that can index a registered deterministic function
 * generates them; one that cannot has them written, which is why the
 * planner emits a backfill for the second and not the first.
 * @param {any} connection
 * @returns {{ derived: 'virtual' | 'stored', rtree: boolean }}
 */
function mappingFor(connection, expressions = undefined) {
  const registered = connection.capabilities?.deterministicIndexableFunctions === true;
  return {
    derived: registered ? 'virtual' : 'stored',
    // the same reasoning for the R*Tree mapping: a build without the
    // module plans (and verifies) the B-tree shape
    rtree: connection.capabilities?.rtree === true,
    // and the same for a declared index expression: this connection
    // either computes it or calls the engine's own immutable function
    expressions,
    registered,
  };
}

/**
 * The persisted 32-bit fingerprint of a model shape; collisions are possible.
 * @param {any} model - A jaren-model document
 * @returns {string}
 */
export function shapeHash(model) {
  return hashContent(canonicalizeJson(withoutModelRenameHints(model)));
}

export { migrationChecksum };

/**
 * Admit JSON before callbacks or connection acquisition can change the caller's
 * documents. Execution, shadow replay and receipts share these private values;
 * declaration order stays intact. Functions, drivers and cancellation controls
 * remain host capabilities.
 * @param {any[]} migrations @param {any} options @returns {[any[], any]}
 */
function snapshotMigrationInputs(migrations, options) {
  const snapshot = (value) => { canonicalizeJson(value); return cloneJson(value); };
  const copy = { ...options };
  for (const name of ['baseline', 'model', 'physicalTarget', 'observed']) {
    if (copy[name] !== undefined) copy[name] = snapshot(copy[name]);
  }
  // a list whose every document is an admitted copy — the shadow replay's —
  // or a caller's document that cannot change, admitted before, is taken as
  // those copies; any other is checked and copied, each document then admitted
  const known = Array.isArray(migrations) && Object.keys(migrations).length === migrations.length
    ? migrations.map((document) => (isAdmittedDocument(document) ? document : IMMUTABLE_ADMITTED.get(document))) : [];
  if (Array.isArray(migrations) && known.length === migrations.length && known.every((document) => document !== undefined))
    return [known, copy];
  const documents = snapshot(migrations);
  if (Array.isArray(documents)) {
    documents.forEach((document, at) => {
      admittedDocument(document);
      const source = migrations[at];
      if (source !== null && typeof source === 'object' && immutableJson(source)) IMMUTABLE_ADMITTED.set(source, document);
    });
  }
  return [documents, copy];
}

/**
 * The admitted copy of each caller's document that cannot change: frozen
 * through and through, with plain prototypes and data members only. Such a
 * document checked and copied once is the same document at every later
 * call, so a host that passes the same frozen chain again and again (a store
 * prepared per tenant) has it checked, copied and serialized once.
 * @type {WeakMap<object, any>}
 */
const IMMUTABLE_ADMITTED = new WeakMap();

/**
 * Whether a JSON value can never change: every object in it frozen, an array
 * or a plain object, every member a data member. A frozen object's data
 * members can neither be written nor redefined, and a proxy of a frozen
 * target must answer them as the target holds them.
 * @param {any} value @returns {boolean}
 */
function immutableJson(value) {
  /** @type {any[]} */
  const stack = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (!Object.isFrozen(node)) return false;
    const proto = Object.getPrototypeOf(node);
    if (Array.isArray(node) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(node))) {
      if (!Object.hasOwn(descriptor, 'value')) return false;
      stack.push(descriptor.value);
    }
  }
  return true;
}

/**
 * @param {string} code
 * @param {string} reason
 * @param {Error} [cause]
 * @returns {DbCompileError}
 */
function refuse(code, reason, cause) {
  return new DbCompileError(code, reason, undefined, cause);
}

/**
 * An admission refusal, answered through the boundary its target promises: a
 * borrowed `{ connection }` caller gets the throw, an owned `{ driver, path? }`
 * caller, documented to receive a promise, a rejected one.
 * @param {any} target @param {unknown} error @returns {Promise<never>}
 */
function admissionRefused(target, error) {
  if (target.connection !== undefined) throw error;
  return Promise.reject(error);
}

/** The hook options of the migration entry points: host code, never data. */
const MIGRATION_HOOKS = ['registerFunctions', 'compileSchema', 'onProgress', 'onAssertionPlan', 'shadowFixture'];

/**
 * Refuse a malformed control of a migration entry point (`JD0013`) before a
 * connection is acquired, so a refused owned call creates no file and runs no
 * hook. Its closed set has already refused unknown names; this reads values:
 * the cancellation controls, every hook a function, `expressions` a plain
 * object of declarations, `shadowDriver` a driver with `open()`, `dryRun` and
 * `shadow` booleans (a string `'true'` must not run a migration for real) and
 * `shadowPath` a path. A `physicalTarget` is the physical-target owner's to
 * admit (`JD0021`), `null` included: it is a wrong value, not an absent target.
 * @param {any} options @param {string} owner @returns {void}
 */
function readMigrationControls(options, owner) {
  readControls(options, owner);
  if (options === undefined) return;
  const malformed = (/** @type {string} */ name, /** @type {string} */ rule) =>
    refuse('JD0013', `${owner} option '${name}' ${rule}`);
  for (const name of MIGRATION_HOOKS) {
    if (options[name] !== undefined && typeof options[name] !== 'function') throw malformed(name, 'must be a function');
  }
  if (options.expressions !== undefined && !isPlainOptions(options.expressions))
    throw malformed('expressions', 'must be a plain object of declarations');
  if (options.shadowDriver !== undefined && typeof options.shadowDriver?.open !== 'function')
    throw malformed('shadowDriver', 'must be a driver with open()');
  for (const name of ['dryRun', 'shadow']) {
    if (options[name] !== undefined && typeof options[name] !== 'boolean') throw malformed(name, 'must be true or false');
  }
  if (options.shadowPath !== undefined && typeof options.shadowPath !== 'string')
    throw malformed('shadowPath', 'must be a database path');
  if (options.shadowCache !== undefined && shadowStateOf(options.shadowCache) === undefined)
    throw malformed('shadowCache', 'must be a cache createShadowCache() made');
}

/**
 * Refuse a migration list that repeats an id (`JD0013`) before anything runs.
 * A history row is keyed by its id, so a repeated link could never be
 * recorded: it would run its steps after the earlier links committed and then
 * fail on the key, and status would report it pending forever. Ids compare
 * exactly; a document without a string id is the structural check's to refuse.
 * @param {any[]} migrations @param {string} owner @returns {void}
 */
function refuseRepeatedIds(migrations, owner) {
  /** @type {Map<string, number>} */
  const positions = new Map();
  for (const [at, migration] of migrations.entries()) {
    const id = migration?.id;
    if (typeof id !== 'string') continue;
    const first = positions.get(id);
    if (first !== undefined) {
      throw refuse('JD0013', `${owner} migration list repeats the id '${id}' at positions ${first} and ${at}; `
        + 'each migration in a list needs its own id');
    }
    positions.set(id, at);
  }
}

/** A receipt stamp's magnitude bound: SQLite keeps `applied_at` in a 64-bit
 * INTEGER column, where a number of 2^63 or more can only be a REAL. */
const RECEIPT_STAMP_BOUND = 2 ** 63;

/**
 * Read a receipt stamp from the run's clock: `applied_at` holds integer epoch
 * milliseconds, and SQLite's 64-bit INTEGER column holds every integer below
 * 2^63 in magnitude. A clock answering anything else (a fraction, a
 * non-finite value, one beyond that range) is refused (`JD0013`) on both
 * dialects, instead of failing as the database's own error on SQLite or
 * storing the fraction on PostgreSQL. A run reads it before its first link,
 * so a clock that cannot stamp refuses before any step runs, and again for
 * every receipt, before its insert, so one that stops being an integer
 * mid-run refuses that link: rolled back whole, with the links before it
 * standing, or the whole chain in an atomic run. The shadow's replay is a
 * run of its own and reads the clock first, so a refusal there comes before
 * the database runs any step. Below 2^53 both dialects
 * store the integer exactly; beyond it SQLite keeps the number's own integer
 * and PostgreSQL's numeric the shortest decimal that reads back as the same
 * number (2^60 is stored as 1152921504606847000).
 * @param {{ now: () => number }} runtime @param {string} owner
 * @param {string} undone - what the refusal leaves unapplied
 * @returns {number}
 */
function receiptStamp(runtime, owner, undone) {
  const stamp = runtime.now();
  if (!Number.isInteger(stamp) || Math.abs(stamp) >= RECEIPT_STAMP_BOUND) {
    const answered = typeof stamp === 'number' || stamp === null || stamp === undefined ? String(stamp)
      : `${typeof stamp === 'object' ? 'an' : 'a'} ${typeof stamp}`;
    throw refuse('JD0013', `${owner} option 'runtime': runtime.now() answered ${answered}, `
      + `and a migration receipt stamps applied_at in integer epoch milliseconds; ${undone}`);
  }
  return stamp;
}

/**
 * The class and retry verdict a failure carries: a classified error's own,
 * a driver error's classification (a busy database, a constraint), and
 * otherwise an `error` no rerun fixes.
 * @param {any} cause @returns {{ class: string, retryable: boolean }}
 */
function verdictOf(cause) {
  if (cause !== null && typeof cause === 'object' && typeof cause.class === 'string')
    return { class: cause.class, retryable: cause.retryable === true };
  if (cause === undefined || cause === null) return { class: 'error', retryable: false };
  const wrapped = wrapDriverError(cause, { always: true });
  return { class: typeof wrapped?.class === 'string' ? wrapped.class : 'error', retryable: wrapped?.retryable === true };
}

/**
 * A step's failure, classified the way maintenance keeps `JD2078`
 * (MODEL-FORMAT §7): the lifecycle code `JD0023` names the migration and the
 * step, carries the driver's `class` and `retryable` verdict, and keeps the
 * error it met as `cause` — a UNIQUE violation a transform ran into is a
 * `constraint`, never a raw driver error. A coded refusal keeps its code.
 * @param {any} migration @param {number} index @param {string} kind @param {any} error
 */
function stepFailed(migration, index, kind, error) {
  if (isJarenCoded(error)) {
    if (error.code === 'JD0023' && typeof error.class !== 'string') Object.assign(error, { class: 'error', retryable: false });
    return error;
  }
  return Object.assign(refuse('JD0023',
    `migration '${migration.id}' step ${index} (${kind}) failed: ${error?.message ?? String(error)}`, error), verdictOf(error));
}

/**
 * A failure met around the steps — the write transaction's begin behind a
 * held writer, a history read, a connection that could not open: a driver
 * error is `JD0023`, classified (a busy database is `busy`, retryable); a
 * coded refusal keeps its code; a host's programming error (a `TypeError`
 * in an option) passes as it is.
 * @param {any} error @param {string} reason
 */
function runFailure(error, reason) {
  if (isJarenCoded(error)) {
    if (error.code === 'JD0023' && typeof error.class !== 'string') Object.assign(error, { class: 'error', retryable: false });
    return error;
  }
  return wrapDriverError(error, { code: 'JD0023', reason });
}

/** Run `fn` over `items` in order, waiting for each answer that is a promise.
 * @param {any[]} items @param {(item: any) => any} fn @param {number} [from] @returns {any} */
function sequentially(items, fn, from = 0) {
  for (let j = from; j < items.length; j++) {
    const out = fn(items[j]);
    if (isThenable(out)) return out.then(() => sequentially(items, fn, j + 1));
  }
  return null;
}

/**
 * The values of derived columns — entries as a `derive` step carries them,
 * `{ name, derive, segments, precision?, component?, dims? }` — for one
 * document in the form the database holds it: the one computation a
 * migration's backfill and its document writes share.
 * @param {readonly any[]} columns
 * @param {any} stored - the document as stored (parsed from its JSON text)
 * @returns {any[]}
 */
function derivedValuesOf(columns, stored) {
  return columns.map((column) => derivedValue(column, memberAt(stored, column.segments)));
}

/**
 * A collection's STORED derived columns as its table holds them now: the
 * columns the model in force at the step (the step's `model`, else the
 * run's) derives that the table carries as ordinary columns. A generated
 * column is the engine's to compute, and one a later step of the link
 * adds is not there yet — the backfill that follows it computes it. With
 * no model declaring the collection, none is known.
 * @param {any} connection @param {string} table @param {any} step @param {any} options
 * @returns {any} value-or-promise of the column entries
 */
function storedDerivedColumns(connection, table, step, options) {
  const model = inNamespace(step?.model, options.namespace) ?? options.model;
  const collection = model === undefined ? undefined : normalizeModel(model, options.expressions).get(table);
  if (collection === undefined) return [];
  const plan = planCollection(table, collection, connection.dialect, mappingFor(connection, options.expressions));
  const { derived } = plan;
  if (derived.length === 0) return [];
  return useStatementOnce(connection, connection.dialect.introspect.columns(plan.table), (statement) => chain(statement.all([]),
    (/** @type {any[]} */ columns) => {
      const ordinary = new Set(columns.filter((column) => Number(column.hidden) === 0).map((column) => column.name));
      return derived.filter((/** @type {any} */ column) => ordinary.has(column.name));
    }));
}

/**
 * How a data step writes one document back: a collection's `doc` by row
 * identity, with the values of its stored derived columns — every write
 * carries them, as a store's does, so a host or jslt step leaves none
 * stale — or a mapped entity row WHOLE: its columns split out through the
 * entity's own split and the rest into its document (a column-mapped member
 * a transform wrote into the document would be shadowed on read).
 * @param {any} connection @param {string} table @param {any} step
 * @param {{ entity: any, mapping: any } | null} stepEntity @param {any} options
 * @param {(write: (doc: any, rid: any) => any) => any} use
 * @returns {any} value-or-promise of the complete writer operation
 */
function documentWriter(connection, table, step, stepEntity, options, use) {
  const dialect = connection.dialect;
  const q = dialect.quoteIdentifier;
  // the table a namespace's rows live in
  const tableSql = q(physicalName(options.namespace, table));
  if (stepEntity !== null) {
    const core = entityCore(connection, stepEntity.entity, stepEntity.mapping, null, options.runtime, undefined, true,
      options.zoneProvider ?? options.runtime?.zoneProvider ?? null);
    // a zoned member's key and stamp are written with every document that
    // replaces it (absent without a zone provider: a candidate the engine decides)
    const columns = [...entityColumnsOf(stepEntity.mapping), ...TEMPORAL_HOOKS.zonedColumnsOf(stepEntity.mapping.temporals ?? [])];
    const assignments = [
      ...columns.map((column, i) => `${q(column)} = ${dialect.parameterRef(i + 1, 'v')}`),
      `${q('doc')} = ${dialect.jsonEncode(dialect.parameterRef(columns.length + 1, 'doc'))}`,
    ];
    return useStatementOnce(connection, `UPDATE ${tableSql} SET ${assignments.join(', ')} `
      + `WHERE ${entityRowIdentity(dialect, stepEntity.mapping)} = ${dialect.parameterRef(columns.length + 2, 'rid')}`, (update) =>
      use((/** @type {any} */ next, /** @type {any} */ rid) => {
        const { values, rest } = core.plan.split(next);
        const byName = new Map(values.map((value) => [value.name, value.value]));
        return update.run([...columns.map((column) => byName.get(column) ?? null), JSON.stringify(rest), rid]);
      }));
  }
  return chain(storedDerivedColumns(connection, table, step, options), (/** @type {any[]} */ derived) => {
    const assignments = [`${q('doc')} = ${dialect.jsonEncode(dialect.parameterRef(1, 'doc'))}`,
      ...derived.map((column, at) => `${q(column.name)} = ${dialect.parameterRef(at + 2, column.name)}`)];
    return useStatementOnce(connection, `UPDATE ${tableSql} SET ${assignments.join(', ')} `
      + `WHERE ${dialect.rowIdentity()} = ${dialect.parameterRef(derived.length + 2, 'rid')}`, (update) =>
      use((/** @type {any} */ next, /** @type {any} */ rid) => {
        const text = JSON.stringify(next);
        return update.run([text, ...(derived.length === 0 ? [] : derivedValuesOf(derived, JSON.parse(text))), rid]);
      }));
  });
}

/**
 * The `hosts` option: a plain object of `{ version, run }` by host name.
 * @param {any} hosts @returns {Readonly<Record<string, { version: string, run: Function }>>}
 */
function readHosts(hosts) {
  if (hosts === undefined) return Object.freeze(Object.create(null));
  if (!isJsonObject(hosts))
    throw new TypeError('hosts must be an object of { version, run } by host name');
  const out = Object.create(null);
  for (const [name, host] of Object.entries(hosts)) {
    if (!host || typeof host !== 'object' || typeof host.run !== 'function' || typeof host.version !== 'string'
      || host.version === '' || Object.keys(host).some((key) => key !== 'run' && key !== 'version'))
      throw new TypeError(`host '${name}' must be { version: string, run(scope, ctx) }`);
    out[name] = host;
  }
  return Object.freeze(out);
}

/**
 * The refusal of a host step that cannot run as reviewed: no host of its
 * name, or one of another version.
 * @param {any} migration @param {number} index @param {any} step @param {any} host
 */
function hostRefusal(migration, index, step, host) {
  return refuse('JD0025', host === undefined
    ? `migration '${migration.id}' step ${index} runs host '${step.run}', which this run was not given — pass it in options.hosts`
    : `migration '${migration.id}' step ${index} runs host '${step.run}' version ${JSON.stringify(step.version)}, and the host `
      + `given is version ${JSON.stringify(host.version)} — a step runs the code its document names`);
}

/**
 * A host step's document collection, inside the migration's transaction:
 * `all()` — every document as the table holds it now (a mapped entity row
 * WHOLE, as a jslt step reads it) — and `update(fn)`, the transform a jslt
 * stylesheet is, spelled in code: `fn(doc)` answers the replacement, or
 * `undefined` to keep the document; it answers how many it replaced. A
 * replacement is checked as a stylesheet's is (`checkReplacement`): a
 * non-document, or a moved key member, refuses the step.
 * @param {any} connection @param {string} name @param {any} step @param {any} options
 * @param {() => void} closed - throws once the step has returned
 * @param {(reason: string) => never} fail - the step's own refusal
 */
function hostCollection(connection, name, step, options, closed, fail) {
  const stepEntity = entityStepMapping(options, name, step, connection.dialect);
  if (stepEntity?.mapping.document === false) {
    throw refuse('JD0025', `'${name}' is a column-mapped table without a document: a host step `
      + 'reads and writes it through scope.relational');
  }
  const mapping = stepEntity?.mapping ?? null;
  const keys = mapping?.keys ?? [];
  const read = (/** @type {any} */ row) => (mapping === null ? JSON.parse(row.doc) : mergeEntityRow(mapping, row, 'doc'));
  return Object.freeze({
    all() {
      closed();
      /** @type {any[]} */
      const docs = [];
      return chain(walkRows(connection, name, options.batchSize, (rows) => { for (const row of rows) docs.push(read(row)); },
        false, mapping, options.check), () => docs);
    },
    update(/** @type {any} */ fn) {
      closed();
      if (typeof fn !== 'function') throw new TypeError('update() takes a function from a document to its replacement');
      let replaced = 0;
      return documentWriter(connection, name, step, stepEntity, options, (write) =>
        chain(walkRows(connection, name, options.batchSize, (rows) => sequentially(rows, (row) => {
          const document = read(row);
          return chain(fn(document), (next) => {
            if (next === undefined) return null;
            closed();
            replaced++;
            return write(checkReplacement(next, document, keys, row.rid, fail), row.rid);
          });
        }), false, mapping, options.check), () => replaced));
    },
  });
}

/** Finite statement methods for a temporary engine; its cursor path keeps its
 * separate ephemeral owner. Preparation and use share the one-shot lifecycle. */
function temporaryStatement(connection, sql, metadata) {
  const use = (method) => (params) => useStatementOnce(connection, sql,
    (statement) => statement[method](params), metadata);
  return { run: use('run'), get: use('get'), all: use('all') };
}

/**
 * Run one host step: the named host's `run(scope, ctx)` inside the step's
 * savepoint of its link's transaction. `scope` offers the transaction's
 * document collections and a relational engine bound to it; nothing it
 * holds outlives the step. On a synchronous connection the work is
 * synchronous — a promise there would settle after the savepoint closed —
 * and on an asynchronous one `run` may be async. A failure is `JD0023`
 * naming the step, the host's error as `cause`, its verdict kept.
 * @param {any} connection @param {any} migration @param {number} index
 * @param {any} step @param {any} options
 */
function runHostStep(connection, migration, index, step, options) {
  const host = options.hosts?.[step.run];
  // checked before the run began; a borrowed caller could still pass another list
  if (host === undefined || host.version !== step.version) throw hostRefusal(migration, index, step, host);
  const kind = `host '${step.run}' ${step.version}`;
  let open = true;
  const closed = () => {
    if (!open) {
      throw refuse('JD0025', `migration '${migration.id}' step ${index}: host '${step.run}' used its scope after `
        + 'the step ended — a host step runs inside its savepoint, and only there');
    }
  };
  // every cursor the scope opened: returned when the step ends, so none
  // keeps a statement open past its savepoint, and a pull after refuses
  /** @type {Set<any>} */
  const cursors = new Set();
  const relational = relationalEngine({
    dialect: connection.dialect,
    connection,
    prepare: temporaryStatement,
    available: closed,
    read: (run) => run(connection),
    cursor: (spec) => stepCursor((connection.synchronous ? createSyncCursor : createCursor)({
      ...spec, open: () => { closed(); return spec.open(connection); } }), connection.synchronous, closed, cursors),
    // a write is a savepoint of the migration's transaction
    write: (run) => connection.transaction(run),
  });
  const fail = (/** @type {string} */ reason) => { throw stepFailure(migration.id, index, kind, reason); };
  const scope = Object.freeze({
    collection: (/** @type {string} */ name) => { closed(); return hostCollection(connection, name, step, options, closed, fail); },
    relational,
  });
  const ctx = Object.freeze({ migration: migration.id, step: index, version: step.version, shadow: false });
  // the scope's own refusals keep their codes — a cancellation its walk met
  // (JD2080, JD2075), a scope used out of its step (JD0025), a replacement
  // refused as a stylesheet's is (JD0023); anything else the host raised is
  // JD0023 naming the step, the host's error as cause, its verdict kept
  const failed = (/** @type {any} */ error) => (HOST_SCOPE_REFUSALS.has(error?.code) ? error
    : Object.assign(refuse('JD0023', `migration '${migration.id}' step ${index} (${kind}) failed: `
      + `${error?.message ?? String(error)}`, error), verdictOf(error)));
  // the step's end: nothing the scope holds outlives it
  const end = () => {
    open = false;
    const pending = [];
    for (const cursor of cursors) {
      try { pending.push(cursor.return()); }
      catch { /* a cursor that cannot close has nothing left to release */ }
    }
    cursors.clear();
    const settling = pending.filter(isThenable);
    return settling.length === 0 ? null : Promise.allSettled(settling).then(() => null);
  };
  let out;
  try { out = host.run(scope, ctx); }
  catch (error) { end(); throw failed(error); }
  if (!isThenable(out)) return end();
  if (connection.synchronous) {
    end();
    out.then(undefined, () => undefined);
    throw refuse('JD0025', `migration '${migration.id}' step ${index}: host '${step.run}' answered a promise on a `
      + 'synchronous connection — a host step runs synchronously there; an asynchronous host needs an asynchronous driver');
  }
  return out.then(() => end(), (error) => chain(end(), () => { throw failed(error); }));
}

/** The codes a host step's scope raises itself, which its step passes on
 * as they are. */
const HOST_SCOPE_REFUSALS = new Set(['JD2080', 'JD2075', 'JD0025', 'JD0023']);

/**
 * A relational cursor of a host step's scope: every pull checks the step
 * is still running (`JD0025` after it), and the step's end returns it.
 * @param {any} cursor @param {boolean} synchronous @param {() => void} closed
 * @param {Set<any>} cursors - the step's open cursors
 */
function stepCursor(cursor, synchronous, closed, cursors) {
  cursors.add(cursor);
  const next = synchronous ? () => { closed(); return cursor.next(); } : () => {
    try { closed(); }
    catch (error) { return Promise.reject(error); }
    return cursor.next();
  };
  const stepped = {
    streaming: cursor.streaming,
    barrier: cursor.barrier,
    get settled() { return cursor.settled; },
    next,
    return: () => cursor.return(),
    ...(synchronous
      ? { [Symbol.iterator]: () => stepped, [Symbol.dispose]: () => cursor.return() }
      : { [Symbol.asyncIterator]: () => stepped, [Symbol.asyncDispose]: async () => { await cursor.return(); } }),
  };
  return Object.freeze(stepped);
}

/** Whether a model declares no collection and no entity (`{ $model }` alone).
 * @param {any} model */
const declaresNothing = (model) => isJsonObject(model)
  && ['collections', 'entities'].every((key) => model[key] === undefined || (isJsonObject(model[key]) && Object.keys(model[key]).length === 0));

/**
 * The tables a physical plan owns: every table its two models map — an
 * entity's (physical or managed), a join table, a collection — and every
 * table its guarded table steps name.
 * @param {any} fromModel @param {any} toModel @param {any[]} steps @returns {Set<string>}
 */
function ownedTables(fromModel, toModel, steps) {
  const owned = new Set();
  for (const model of [fromModel, toModel]) {
    // a chain's first link may start from a model that declares nothing: it owns no table
    if (declaresNothing(model)) continue;
    const mapping = model === fromModel ? asHistory(() => explainMapping(model)) : explainMapping(model);
    for (const entity of Object.values(mapping.entities ?? {})) owned.add(/** @type {any} */ (entity).table);
    for (const table of Object.keys(mapping.joinTables ?? {})) owned.add(table);
    for (const name of normalizeModel(model).keys()) owned.add(name);
  }
  for (const step of steps) if (step?.kind === 'table' && typeof step.plan?.table === 'string') owned.add(step.plan.table);
  return owned;
}

/**
 * A physical plan's `scope`, validated: `{ tables }`, a non-empty list of
 * distinct tables the plan owns. The source snapshot, the dispositions and
 * the source check then cover those tables and their programs alone, so an
 * installation that also keeps an unrelated table takes the same plan.
 * @param {any} scope @param {any} dialect @param {Set<string>} owned
 * @returns {{ tables: string[] }}
 */
function physicalScopeOf(scope, dialect, owned) {
  if (dialect?.migration) {
    throw refuse('JD0021', 'a physical scope is qualified on SQLite; a PostgreSQL plan inventories its schema whole');
  }
  if (!isJsonObject(scope) || Object.keys(scope).some((key) => key !== 'tables')
    || !Array.isArray(scope.tables) || scope.tables.length === 0 || new Set(scope.tables).size !== scope.tables.length
    || scope.tables.some((/** @type {any} */ table) => typeof table !== 'string' || table === '' || isEngineTable(table)))
    throw refuse('JD0027', 'a physical scope is { tables: [...] }, a non-empty list of distinct table names');
  const foreign = scope.tables.find((/** @type {string} */ table) => !owned.has(table));
  if (foreign !== undefined) {
    throw refuse('JD0027', `the scope names '${foreign}', which the plan does not own — it owns the tables its `
      + `models map and its table steps name (${[...owned].sort().join(', ') || 'none'})`);
  }
  return { tables: [...scope.tables] };
}

/**
 * A backfill step: recompute named STORED derived columns from the
 * documents already in a collection. Idempotent by construction — the
 * value is a pure function of the document — so a second run writes
 * what the first did.
 * @param {string} collection
 * @param {any} plan - the target collection's physical plan
 * @param {string[]} columnNames
 * @param {string} note
 * @returns {any} the migration step
 */
function deriveStep(collection, plan, columnNames, note) {
  const columns = plan.derived
    .filter((column) => columnNames.includes(column.name))
    .map((column) => {
      /** @type {any} */
      const entry = { name: column.name, derive: column.derive, segments: column.segments };
      if (column.precision !== undefined) entry.precision = column.precision;
      if (column.component !== undefined) entry.component = column.component;
      if (column.dims !== undefined) entry.dims = column.dims;
      return entry;
    });
  return { kind: 'derive', collection, columns, note };
}

/**
 * The declared intervals a collection gains, loses or changes between two
 * physical plans. A CHECK is compared by its constraint name and the text
 * it installs — which names its bound columns — and counts as changed where
 * a column it reads is disturbed, since dropping a column drops a CHECK
 * over it.
 * @param {any} fromPlan @param {any} toPlan @param {Set<string>} disturbedColumns
 * @returns {{ changed: boolean, dropped: any[], added: any[] }}
 */
function intervalDifference(fromPlan, toPlan, disturbedColumns) {
  // a declared temporal member's CHECK is one more of the table's own, read
  // and changed as an interval's is (its store-written key columns are the
  // ones it reads)
  /** @param {any} plan */
  const checksOf = (plan) => [...(plan.intervals ?? []).map((/** @type {any} */ interval) => ({ ...interval, what: `interval '${interval.name}'` })),
    ...(plan.temporals ?? []).map((/** @type {any} */ temporal) => ({ ...temporal, what: `${temporal.kind} member '${temporal.name}'`,
      start: temporal.kind === 'zoned' ? temporal.key : undefined, end: temporal.kind === 'zoned' ? temporal.stamp : undefined }))];
  const from = new Map(checksOf(fromPlan).map((interval) => [interval.constraint, interval]));
  const to = new Map(checksOf(toPlan).map((interval) => [interval.constraint, interval]));
  // a CHECK whose table is known to hold the other spelling (`holds`) is that text
  const differs = (/** @type {any} */ a, /** @type {any} */ b) => (a.holds !== undefined ? a.holds !== b.sql
    : a.sql !== b.sql && a.sql !== b.alternate)
    || [a.start, a.end, b.start, b.end].some((column) => disturbedColumns.has(column));
  const dropped = [...from.values()].filter((interval) => !to.has(interval.constraint) || differs(interval, to.get(interval.constraint)));
  const added = [...to.values()].filter((interval) => !from.has(interval.constraint) || differs(from.get(interval.constraint), interval));
  return { changed: dropped.length > 0 || added.length > 0, dropped, added };
}

/**
 * The step that records on an index a link creates the name the store
 * shortened to fit (`ddl.js` `naturalNameSql`), as a fresh store's open
 * records it; none where its name was not shortened.
 * @param {any} toPlan @param {string} index @param {string} table
 * @returns {{ kind: 'ddl', sql: string, note: string }[]}
 */
function naturalNameStep(toPlan, index, table) {
  const sql = toPlan.naturalNames?.get(index);
  return sql === undefined ? [] : [{ kind: 'ddl', sql, note: `name index '${index}' on '${table}' by the name it was shortened from` }];
}

/**
 * A collection's rebuild: the ONE step an engine without `ADD CONSTRAINT`
 * (SQLite) takes where a declared interval's CHECK is added, changed or
 * dropped, and where a container key column leaves, its triggers change or an
 * index is created over one the from-model keys (a table may not hold it, and
 * SQLite spells no `DROP COLUMN IF EXISTS`) — the
 * documented procedure (§10) over the whole target shape, so
 * every other column and index step of the collection is this step's. The
 * copy names the row identity, the key and the document — the collection's
 * order survives the dropped table, and so do the ids of an R*Tree, which
 * are rowids — and every stored derived column both shapes hold unchanged;
 * a generated column is computed, never inserted, and a stored one the
 * target adds or changes is backfilled by the step after. An R*Tree the
 * target keeps is not recreated (DROP TABLE takes the table's triggers, not
 * the virtual table, whose rows stay with it); one the target adds is
 * created whole and filled from the copied rows.
 * @param {string} name @param {any} fromPlan @param {any} toPlan @param {any} toCollection
 * @param {any} dialect @param {any} mapping - what `planCollection` takes
 * @param {(a: any, b: any) => boolean} columnChanged
 * @param {string} reason - why the table is rebuilt, for the step's note
 * @returns {{ steps: any[], backfilled: string[] }}
 */
function renderCollectionRebuild(name, fromPlan, toPlan, toCollection, dialect, mapping, columnChanged, reason) {
  const q = dialect.quoteIdentifier;
  const temporary = `${name}__rebuild`;
  const fromColumns = new Map(fromPlan.generated.map((/** @type {any} */ g) => [g.name, g]));
  const stored = toPlan.generated.filter((/** @type {any} */ g) => g.stored === true);
  const carried = stored.filter((/** @type {any} */ g) => fromColumns.has(g.name) && !columnChanged(fromColumns.get(g.name), g))
    .map((/** @type {any} */ g) => g.name);
  const backfilled = stored.map((/** @type {any} */ g) => g.name).filter((column) => !carried.includes(column));
  const columns = [dialect.rowIdentity(), q(toPlan.keyColumn), q(toPlan.docColumn), ...carried.map(q)].join(', ');
  const kept = new Set(fromPlan.virtualTables.map((/** @type {any} */ virtual) => virtual.name));
  const virtualSql = new Set(toPlan.virtualTables.flatMap((/** @type {any} */ virtual) =>
    [virtual.createSql, ...virtual.triggers.map((/** @type {any} */ trigger) => trigger.sql)]));
  const indexes = [
    ...toPlan.createSql.slice(1).filter((/** @type {string} */ sql) => !virtualSql.has(sql)),
    ...toPlan.virtualTables.flatMap((/** @type {any} */ virtual) => (kept.has(virtual.name)
      ? virtual.triggers.map((/** @type {any} */ trigger) => trigger.sql)
      : [virtual.createSql, ...virtual.triggers.map((/** @type {any} */ trigger) => trigger.sql), virtual.fillSql])),
  ];
  const steps = [{
    kind: 'rebuild',
    table: name,
    create: [planCollection(temporary, toCollection, dialect, mapping).createSql[0]],
    copy: `INSERT INTO ${q(temporary)} (${columns}) SELECT ${columns} FROM ${q(name)}`,
    // the copy writes no container key: each is written for every row it copied
    indexes: [...indexes, ...(toPlan.containerKeys ?? []).map((/** @type {any} */ key) => containerKeyFill(dialect, name, key))],
    note: `rebuild '${name}' (${reason})`,
  }];
  if (backfilled.length > 0) {
    steps.push(deriveStep(name, toPlan, backfilled,
      `backfill derived column(s) ${backfilled.join(', ')} on '${name}' after the rebuild`));
  }
  return { steps, backfilled };
}

/**
 * The statement that writes a container key column (`ddl.js`
 * `containerKeysOf`) for every stored document that holds a container there,
 * as its trigger writes it for a document written after.
 * @param {any} dialect @param {string} table
 * @param {{ column: string, pathText: string, read: string }} key
 * @returns {string}
 */
function containerKeyFill(dialect, table, key) {
  const q = dialect.quoteIdentifier;
  return `UPDATE ${q(table)} SET ${q(key.column)} = ${key.read} `
    + `WHERE ${dialect.containerKey.holds(q(DOC_COLUMN), key.pathText)}`;
}

/**
 * The interval preconditions of one link: for every declaration its target
 * model carries that its from-model does not, or carries differently, the
 * one statement that counts the stored rows the target CHECK refuses and
 * answers the first ten of their keys in row order. Read from the link's
 * exact identity, which a legacy document does not carry (then there are
 * none); a collection the link renames is counted under its from-side
 * table, since nothing has run. The CHECK renders over the bound columns'
 * generating expressions, never the columns, because the same link may be
 * adding them.
 * @param {any} migration @param {any} dialect @param {any} mapping - what `planCollection` takes
 * @returns {{ collection: string, interval: string, table: string, sql: string }[]}
 */
function intervalPreconditionsOf(migration, dialect, mapping) {
  const identity = migration.identity;
  if (identity === undefined || identity === null || typeof identity !== 'object') return [];
  // only a target that declares an interval is normalized: a link whose
  // models declare none has no precondition, whatever else they hold
  const toModel = JSON.parse(identity.to);
  const declares = Object.values(toModel.collections ?? {})
    .some((/** @type {any} */ collection) => (Array.isArray(collection?.intervals) && collection.intervals.length > 0)
      || (Array.isArray(collection?.temporals) && collection.temporals.length > 0));
  const fromModel = JSON.parse(identity.from);
  const entityChecks = entityTemporalPreconditionsOf(fromModel, toModel, dialect, renamesOf(migration.steps));
  if (!declares) return entityChecks;
  const fromCollections = Object.keys(fromModel.collections ?? {}).length === 0
    ? new Map() : normalizeModel(fromModel, mapping.expressions);
  const toCollections = normalizeModel(toModel, mapping.expressions);
  const renamed = renamesOf(migration.steps);
  /** @type {Map<string, string>} the from-side table under which each target collection's rows are */
  const tableOf = new Map();
  for (const name of fromCollections.keys()) tableOf.set(renamed(name), name);
  const q = dialect.quoteIdentifier;
  const checks = [];
  for (const [name, toCollection] of toCollections) {
    const table = tableOf.get(name);
    const fromCollection = table === undefined ? undefined : fromCollections.get(table);
    if (fromCollection === undefined || (toCollection.intervals.length === 0 && toCollection.temporals.length === 0)) continue;
    const plan = planCollection(name, toCollection, dialect, mapping);
    // a temporal member the link declares, or declares otherwise: the rows
    // whose member is no value of its kind's shape (the CHECK's terms over
    // the document; the store-written keys arrive empty)
    for (const temporal of plan.temporals) {
      const before = fromCollection.temporals.find((/** @type {any} */ declared) => declared.name === temporal.name);
      if (before !== undefined && before.canonical === temporal.canonical && before.kind === temporal.kind) continue;
      checks.push({ collection: name, interval: temporal.name, what: `${temporal.kind} member`, table,
        sql: `SELECT ${q(plan.keyColumn)} AS ${q('k')}, count(*) OVER () AS ${q('n')} FROM ${q(table)} `
          + `WHERE NOT COALESCE(${temporal.shapeSql}, ${dialect.booleanLiteral(true)}) ORDER BY ${dialect.rowIdentity()} ${dialect.limitClause(10)}` });
    }
    for (const interval of plan.intervals) {
      const before = fromCollection.intervals.find((/** @type {any} */ declared) => declared.name === interval.name);
      if (before !== undefined && before.canonical === interval.span.canonical && before.maxDuration === interval.maxDuration) continue;
      const refused = dialect.ddl.intervalCheck({ docColumn: plan.docColumn, span: interval.span.pathText, bounds: interval.span.bounds,
        start: plannedExpression(dialect, plan, interval.start), end: plannedExpression(dialect, plan, interval.end),
        maxDuration: interval.maxDuration, unpinned: interval.span.unpinned });
      checks.push({ collection: name, interval: interval.name, table,
        sql: `SELECT ${q(plan.keyColumn)} AS ${q('k')}, count(*) OVER () AS ${q('n')} FROM ${q(table)} `
          + `WHERE NOT COALESCE(${refused}, ${dialect.booleanLiteral(true)}) ORDER BY ${dialect.rowIdentity()} ${dialect.limitClause(10)}` });
    }
  }
  return [...checks, ...entityChecks];
}

/**
 * The rows of an entity table each calendar member a link declares, or
 * declares otherwise, would refuse (`x-entity.temporal`): those whose member
 * is no value of its kind's shape, counted as a collection's are, before any
 * step runs. Read only where the target model declares one.
 * @param {any} fromModel @param {any} toModel @param {any} dialect
 * @param {(name: string) => string} renamed - the target name a from-side table is renamed to
 * @returns {{ collection: string, interval: string, what: string, kind: string, table: string, sql: string }[]}
 */
function entityTemporalPreconditionsOf(fromModel, toModel, dialect, renamed) {
  const declares = Object.values(toModel.entities ?? {}).some((/** @type {any} */ entity) =>
    Object.values(entity?.schema?.properties ?? {}).some((/** @type {any} */ property) => property?.['x-entity']?.temporal !== undefined));
  if (!declares || fromModel.entities === undefined) return [];
  const from = asHistory(() => explainMapping(fromModel)).entities;
  const to = explainMapping(toModel);
  const q = dialect.quoteIdentifier;
  const checks = [];
  for (const table of Object.keys(from)) {
    const name = renamed(table);
    const target = to.entities[name];
    if (target?.temporals === undefined || target.document === false) continue;
    const plan = planEntity(name, target, to, dialect);
    for (const temporal of plan.temporals) {
      const before = (from[table].temporals ?? []).find((/** @type {any} */ declared) => declared.name === temporal.name);
      if (before !== undefined && before.kind === temporal.kind) continue;
      checks.push({ collection: name, interval: temporal.name, what: `${temporal.kind} member`, kind: 'entity', table,
        sql: `SELECT ${q(target.keys[0])} AS ${q('k')}, count(*) OVER () AS ${q('n')} FROM ${q(table)} `
          + `WHERE NOT COALESCE(${temporal.shapeSql}, ${dialect.booleanLiteral(true)}) ORDER BY ${dialect.rowIdentity()} ${dialect.limitClause(10)}` });
    }
  }
  return checks;
}

/**
 * Count, before any step of a link runs, the stored rows each interval
 * declaration the link adds or changes would refuse: a non-zero count
 * refuses the link `JD0021`, naming the collection, the interval, the count
 * and the first keys, with nothing changed. Nothing is dropped, rewritten or
 * skipped on the operator's behalf; a writer that lands between this count
 * and the DDL makes the DDL fail instead, still a refusal.
 * @param {any} connection @param {any} migration @param {{ expressions?: any, namespace?: string }} options
 * @returns {any} value-or-promise
 */
function intervalPreconditions(connection, migration, options) {
  const checks = intervalPreconditionsOf(migration, connection.dialect, mappingFor(connection, options.expressions));
  // planned over the link's logical models, read over a namespace's own tables
  return sequentially(checks, (check) => chain(useStatementOnce(connection, physicalSql(options.namespace, check.sql), (statement) => statement.all([])), (rows) => {
    if (rows.length === 0) return;
    const keys = rows.map((/** @type {any} */ row) => `'${String(row.k)}'`).join(', ');
    throw refuse('JD0021', `${check.kind ?? 'collection'} '${check.collection}': ${Number(rows[0].n)} stored document(s) violate ${check.what ?? 'interval'} `
      + `'${check.interval}' (first keys: ${keys}) — repair them before declaring it`);
  }));
}

/**
 * The physical mapping a plan takes where the caller names none: the one
 * the open takes on this engine, as far as a dialect can say. A dialect
 * that spells no generated expression for a derived column — PostgreSQL,
 * whose drivers register no deterministic function, so the store writes
 * the value — stores derived columns, and one that spells it generates
 * them; an R*Tree is realized only where the dialect has virtual tables.
 * The dialect is asked for the spelling exactly as `planCollection` asks
 * it. What differs per DRIVER on one engine — a SQLite host without
 * deterministic functions (Bun), a build without the R*Tree module — is
 * the caller's to name through `derived` and `rtree`.
 * @param {any} dialect
 * @returns {{ derived: 'virtual' | 'stored', rtree: boolean }}
 */
function dialectMapping(dialect) {
  let spelled = false;
  try {
    spelled = typeof dialect.derivedColumn(dialect.quoteIdentifier('doc'), dialect.jsonPathText([{ name: 'at' }]),
      { derive: 'geohash', precision: 1 }) === 'string';
  }
  catch { spelled = false; }
  return { derived: spelled ? 'virtual' : 'stored', rtree: dialect.capabilities?.virtualTables === true };
}

/**
 * The structural steps one collection takes between two physical plans of its
 * table: generated columns, indexes, R*Trees and declared intervals, in
 * dependency order, or the one rebuild an engine without `ADD CONSTRAINT`
 * takes where an interval changes. A from-plan column or interval that carries
 * `holds` is compared by that text exactly (see {@link planColumnUpgrade}).
 * @param {string} name @param {any} fromPlan @param {any} toPlan @param {any} toCollection
 * @param {any} dialect @param {any} mapping - what `planCollection` takes
 * @returns {{ steps: any[], backfilled: string[] }} `backfilled`: the stored derived
 *   columns the steps add and fill
 */
function collectionSteps(name, fromPlan, toPlan, toCollection, dialect, mapping) {
  const steps = [];
  const fromColumns = new Map(fromPlan.generated.map((g) => [g.name, g]));
  const toColumns = new Map(toPlan.generated.map((g) => [g.name, g]));
  const fromIndexes = new Map(fromPlan.expected.indexes.map((i) => [i.name, i]));
  const toIndexes = new Map(toPlan.expected.indexes.map((i) => [i.name, i]));

  // a column's EXPRESSION is part of its identity: the same path at a
  // different precision, or under the other physical mapping, is a
  // different column even where name and type agree. Compared as the
  // table holds it, the declared expression or the read of the member: the
  // untyped column of a member of several types reads it as its first type
  // makes it (a number-first union casts its numbers), so a change of the
  // types that keeps that read is no change — unless a table an earlier
  // release created holds the column in the first type's word
  // (`earlierType`), which the other column does not take. The same index expression read
  // with the guard of a path that leaves a container open and without it is one
  // column (`alternate`): a table holds either, and neither is a change — but
  // the guard names the kind of each digit step (`[0]` off an array, `['0']`
  // off an object), so a column guarded for one kind is a change to the other.
  // A column whose table is known to hold the other spelling (`holds`, its text)
  // is that text, which is a change to any other
  const columnChanged = (a, b) => a.type !== b.type || a.pathText !== b.pathText
    || (a.holds !== undefined ? a.holds !== columnExpression(dialect, b)
      : a.alternate === undefined && b.alternate === undefined
        ? columnExpression(dialect, a) !== columnExpression(dialect, b)
        : !acceptsColumn(dialect, a, b))
    || (a.earlierType !== undefined && a.earlierType !== b.type && !(b.legacyTypes ?? []).includes(a.earlierType))
    || (a.stored === true) !== (b.stored === true);

  // columns first decide their fate; an index rebuilds when it
  // changes OR when any column it covers or its condition reads is
  // dropped or changed (the database refuses to drop a column under a
  // live index, or drops the index with it) — then
  // everything runs in dependency order: drop indexes, drop columns,
  // add columns, create indexes
  // the R*Tree half of the physical shape (MODEL-FORMAT §2.1,
  // `physical`). Changing it in either direction is a physical change
  // and needs a migration, not an open-time alteration: the virtual
  // table and its three triggers leave BEFORE the columns they read
  // are disturbed, and arrive AFTER them with a backfill — a
  // generated column arrives populated, an R*Tree does not.
  //
  // A virtual table is compared by NAME and not by declared text,
  // which is where a column and an index are different: the name is
  // built from the column stem, the module and its column list are
  // fixed, and the three triggers are built from that same stem — so
  // under this dialect a table present on both sides cannot differ,
  // and one whose stem moved has a different name. `verifyShape`
  // compares the declared text at open, which is the backstop if that
  // ever stops being true.
  const fromVirtual = new Map(fromPlan.virtualTables.map((v) => [v.name, v]));
  const toVirtual = new Map(toPlan.virtualTables.map((v) => [v.name, v]));
  for (const [virtualName, from] of fromVirtual) {
    if (toVirtual.has(virtualName)) continue;
    for (const trigger of from.triggers) {
      steps.push({ kind: 'ddl', sql: dialect.ddl.dropTrigger(trigger.name),
        note: `drop sync trigger '${trigger.name}' on '${name}'` });
    }
    steps.push({ kind: 'ddl', sql: dialect.ddl.dropVirtualTable(virtualName),
      note: `drop the R*Tree '${virtualName}' (and its shadow tables) on '${name}'` });
  }

  const disturbedColumns = new Set();
  for (const [columnName, fromColumn] of fromColumns) {
    const target = toColumns.get(columnName);
    if (target === undefined || columnChanged(fromColumn, target))
      disturbedColumns.add(columnName);
  }
  // a declared interval's CHECK: an engine that alters a table in place
  // drops it before any index or column work and adds it after all of it
  // (the CHECK reads the bound columns); one that cannot (SQLite) takes
  // ONE rebuild step of the whole target shape, which makes every other
  // column and index step of this collection the rebuild's own
  const intervals = intervalDifference(fromPlan, toPlan, disturbedColumns);
  // a container key column (`ddl.js` `containerKeysOf`) the from-model plans leaves, its
  // triggers name the table otherwise (a renamed collection), or an index is created over
  // it, by the same rebuild: a table an earlier release created holds none of them, SQLite
  // spells no `DROP COLUMN IF EXISTS`, and the rebuild creates the target shape from the
  // key and the document, whatever the table holds
  const toTriggers = new Set((toPlan.containerKeys ?? []).flatMap((/** @type {any} */ key) => key.triggers.map((/** @type {any} */ trigger) => trigger.sql)));
  const toKeys = new Set((toPlan.containerKeys ?? []).map((/** @type {any} */ key) => key.column));
  const fromKeys = new Set((fromPlan.containerKeys ?? []).map((/** @type {any} */ key) => key.column));
  const indexNeedsRebuild = (/** @type {string} */ indexName, /** @type {any} */ fromIndex) => {
    const target = toIndexes.get(indexName);
    return target === undefined || indexChanged(fromIndex, target)
      || [...fromIndex.columns, ...(fromIndex.reads ?? [])].some((column) => disturbedColumns.has(column));
  };
  const fromKindSql = new Map((fromPlan.kindIndexes ?? []).map((/** @type {any} */ index) => [index.name, kindIndexSql(dialect, name, index)]));
  // an index beside a declared one that keys a container key column is its own: created
  // again where its statement or a column it keys or its condition reads changes, not
  // with its declared index (whose member's column it does not key)
  const keysContainer = (/** @type {any} */ index) => index.keys.some((/** @type {any} */ key) => 'read' in key);
  const containerIndexChanged = (/** @type {any} */ index) => fromKindSql.get(index.name) !== kindIndexSql(dialect, name, index)
    || [...index.keys.flatMap((/** @type {any} */ key) => ('column' in key ? [key.column] : [])), ...(toIndexes.get(index.of)?.reads ?? [])]
      .some((column) => disturbedColumns.has(column));
  // one the link creates over a container key column the from-model keys: the table may
  // not hold that column either
  const overHeldKey = (/** @type {any} */ index) => index.keys.some((/** @type {any} */ key) => 'read' in key && fromKeys.has(key.column))
    && containerIndexChanged(index);
  const keysChange = (fromPlan.containerKeys ?? []).some((/** @type {any} */ key) => !toKeys.has(key.column)
    || key.triggers.some((/** @type {any} */ trigger) => !toTriggers.has(trigger.sql)))
    || (toPlan.kindIndexes ?? []).some(overHeldKey);
  const rebuilding = (intervals.changed || keysChange) && dialect.capabilities.alterTableFull !== true;
  /** @type {string[]} */
  let backfilled = [];
  if (rebuilding) {
    const rebuilt = renderCollectionRebuild(name, fromPlan, toPlan, toCollection, dialect, mapping, columnChanged,
      intervals.changed ? 'its declared intervals or temporal members changed, and this engine adds or drops a CHECK by rebuilding the table'
        : 'the indexes over a container key column change, and a table an earlier release created does not hold the column');
    steps.push(...rebuilt.steps);
    backfilled = rebuilt.backfilled;
  }
  else {
    for (const interval of intervals.dropped) {
      steps.push({ kind: 'ddl', sql: dialect.ddl.dropCheck({ table: name, name: interval.constraint }),
        note: `drop the CHECK '${interval.constraint}' of ${interval.what} on '${name}'` });
    }
    for (const [indexName, fromIndex] of fromIndexes) {
      if (indexNeedsRebuild(indexName, fromIndex)) {
        steps.push({ kind: 'ddl', sql: dialect.ddl.dropIndex(indexName),
          note: `drop index '${indexName}' on '${name}'` });
      }
    }
    steps.push(...orderIndexDrops(dialect, name, fromPlan, toPlan, (of) => indexNeedsRebuild(of, fromIndexes.get(of))));
    // an index beside a declared one that seeks another kind of its member leaves with
    // it, when the member no longer holds that kind, and when the link reads the member
    // otherwise (a guarded path whose container the model declares the other way); a
    // table may not hold it (one an earlier release created, or one a link gave the kind
    // without rebuilding the index)
    const toKindIndexes = new Map((toPlan.kindIndexes ?? []).map((/** @type {any} */ index) => [index.name, index]));
    /** @param {any} index - a beside index of the target plan */
    const kindIndexRead = (index) => fromKindSql.has(index.name) && fromKindSql.get(index.name) !== kindIndexSql(dialect, name, index);
    for (const index of fromPlan.kindIndexes ?? []) {
      const target = toKindIndexes.get(index.name);
      if (target === undefined || (keysContainer(target) ? containerIndexChanged(target)
        : kindIndexRead(target) || indexNeedsRebuild(index.of, fromIndexes.get(index.of)))) {
        steps.push({ kind: 'ddl', sql: kindIndexDropSql(dialect, index.name),
          note: `drop the ${index.kind} index '${index.name}' beside '${index.of}' on '${name}'` });
      }
    }
    for (const columnName of disturbedColumns) {
      steps.push({ kind: 'ddl', sql: dialect.ddl.dropColumn(name, columnName),
        note: `drop generated column '${columnName}' on '${name}'` });
    }
    for (const [columnName, toColumn] of toColumns) {
      const source = fromColumns.get(columnName);
      if (source === undefined || columnChanged(source, toColumn)) {
        steps.push({
          kind: 'ddl',
          sql: dialect.ddl.addGeneratedColumn(
            { table: name, docColumn: toPlan.docColumn, column: toColumn }),
          note: toColumn.stored === true
            ? `add stored derived column '${columnName}' on '${name}'`
            : `add generated column '${columnName}' on '${name}'`,
        });
        if (toColumn.stored === true) backfilled.push(columnName);
      }
    }
    // a GENERATED column arrives populated; a STORED one arrives NULL,
    // and a pushdown over a NULL column silently returns fewer rows.
    // The backfill is an explicit step rather than an assumption that
    // the table is empty
    if (backfilled.length > 0) {
      steps.push(deriveStep(name, toPlan, backfilled,
        `backfill derived column(s) ${backfilled.join(', ')} on '${name}'`));
    }
    // a container key arrives with its triggers and is written for every stored
    // document before the indexes over it are created
    for (const key of toPlan.containerKeys ?? []) {
      if (fromKeys.has(key.column)) continue;
      steps.push({ kind: 'ddl', sql: dialect.ddl.addColumn({ table: name, column: { name: key.column, type: key.type } }),
        note: `add the container key column '${key.column}' on '${name}'` });
      for (const trigger of key.triggers) steps.push({ kind: 'ddl', sql: trigger.sql, note: `create the trigger '${trigger.name}' on '${name}'` });
      steps.push({ kind: 'ddl', sql: containerKeyFill(dialect, name, key), note: `write the container key '${key.column}' of every stored document on '${name}'` });
    }
    /** The declared indexes this link creates. @type {Set<string>} */
    const createdIndexes = new Set();
    for (const [indexName, toIndex] of toIndexes) {
      const source = fromIndexes.get(indexName);
      const rebuilt = source !== undefined && indexNeedsRebuild(indexName, source);
      if (source === undefined || rebuilt) {
        createdIndexes.add(indexName);
        steps.push({
          kind: 'ddl',
          sql: dialect.ddl.createIndex({ name: indexName, table: name, columns: toIndex.columns,
            unique: toIndex.unique, where: toIndex.where, terms: toIndex.terms, ordered: toIndex.ordered, prefixed: toIndex.prefixed }),
          note: `create index '${indexName}' on '${name}'`,
        });
        steps.push(...naturalNameStep(toPlan, indexName, name));
      }
    }
    steps.push(...orderIndexCreates(dialect, name, fromPlan, toPlan, createdIndexes));
    // an index beside a declared one arrives with it, again where the link reads its member
    // otherwise, and a unique one also where the link gives a kept index's member the kind
    // (it refuses that kind's duplicates); one a table lacks beside an index it keeps is
    // otherwise `planColumnUpgrade`'s to add
    for (const index of toPlan.kindIndexes ?? []) {
      if (keysContainer(index) ? containerIndexChanged(index)
        : createdIndexes.has(index.of) || (index.unique && !fromKindSql.has(index.name)) || kindIndexRead(index)) {
        steps.push({ kind: 'ddl', sql: kindIndexSql(dialect, name, index),
          note: `create the ${index.kind} index '${index.name}' beside '${index.of}' on '${name}'` });
      }
    }
    for (const [virtualName, target] of toVirtual) {
      if (fromVirtual.has(virtualName)) continue;
      steps.push({ kind: 'ddl', sql: target.createSql,
        note: `create the R*Tree '${virtualName}' on '${name}'` });
      for (const trigger of target.triggers) {
        steps.push({ kind: 'ddl', sql: trigger.sql,
          note: `create sync trigger '${trigger.name}' on '${name}'` });
      }
      // the triggers fire on WRITES; the rows already stored need the
      // backfill, and without it a probe silently returns nothing
      steps.push({ kind: 'sql', sql: target.fillSql,
        note: `backfill the R*Tree '${virtualName}' from the stored documents` });
    }
    for (const interval of intervals.added) {
      steps.push({ kind: 'ddl', sql: dialect.ddl.addCheck({ table: name, name: interval.constraint, sql: interval.sql }),
        note: `add the CHECK '${interval.constraint}' of ${interval.what} on '${name}'` });
    }
  }
  return { steps, backfilled };
}

/**
 * Plan a migration between two model documents. The planner diffs the
 * PHYSICAL plans (columns, indexes, declared intervals) and renders DDL through the
 * dialect; a changed schema gets a DRAFT identity transform that
 * refuses to run until the author fills it in — the planner cannot
 * infer a data transform and does not pretend to. Renames are declared
 * (`x-rename` on the target collection), never guessed.
 * The physical mapping of a DERIVED index column depends on the driver
 * that will run the migration (`derived`), because the two mappings
 * really are different columns; a migration document planned for one is
 * not the document the other needs. Where the caller names none, the
 * mapping is the engine's own (`dialectMapping`): stored derived columns
 * and no R*Tree on PostgreSQL, generated columns and the R*Tree on SQLite.
 * @param {any} fromModel
 * @param {any} toModel
 * @param {{ id?: string, dialect?: any,
 *   derived?: 'virtual' | 'stored', rtree?: boolean,
 *   expressions?: Record<string, any> }} [options]
 * @returns {{ migration: any, report: {
 *   renamed: { from: string, to: string }[],
 *   added: string[], removed: string[],
 *   schemaChanged: string[], drafts: string[], widened: string[],
 *   destructive: boolean } }}
 *   `widened` names the collections and entities whose document schema
 *   changed by a WIDENING alone — new optional members, or fewer
 *   required ones — so every stored document still validates and the
 *   plan carries no draft transform for them. They are in
 *   `schemaChanged` too; they are simply not in `drafts`.
 */
export function planMigration(fromModel, toModel, options = undefined) {
  readOptions(options, ['id', 'dialect', 'derived', 'rtree', 'expressions', 'transform'], 'planModelMigration()');
  // the name the history records: a document with any other is one no runner accepts
  if (options?.id !== undefined && options.id !== null && (typeof options.id !== 'string' || options.id === ''))
    throw refuse('JD0013', `planModelMigration() option 'id' is a non-empty string, the migration's name in the history, got ${JSON.stringify(options.id)}`);
  const dialect = options?.dialect ?? null;
  if (dialect === null || typeof dialect !== 'object')
    throw new TypeError('planMigration needs { dialect } (the store dialect renders the DDL)');
  const identity = migrationIdentity(fromModel, toModel);
  const from = hashContent(identity.from), to = hashContent(identity.to);
  if ([fromModel, toModel].some((m) => Object.values(m?.entities ?? {}).some((e) => e?.physical !== undefined))) {
    asHistory(() => normalizeEntities(fromModel));
    normalizeEntities(toModel);
    if (canonicalizeJson(fromModel) !== canonicalizeJson(toModel))
      throw refuse('JD0021', 'changed column layouts require planTableMigration on the open connection or planPhysicalMigration with explicit preservation dispositions');
    // an unchanged pair narrows nothing, so a transform given is one no
    // draft asks for — refused as it is for any such pair, never dropped
    transformOf(options?.transform)?.finish();
    return { migration: { $migration: MIGRATION_VERSION,
      id: options?.id ?? `to-${to.slice(0, 8)}`,
      from, to, identity, steps: [] },
    report: { renamed: [], added: [], removed: [], schemaChanged: [], drafts: [], widened: [], transformed: [], destructive: false } };
  }
  const engine = dialectMapping(dialect);
  const derived = options?.derived ?? engine.derived;
  const mapping = { derived, rtree: options?.rtree ?? engine.rtree,
    // a model that declares an index EXPRESSION resolves its functions
    // here too: a plan is DDL, and DDL over a function this planner was
    // not told about is DDL nobody can apply
    expressions: options?.expressions, registered: derived !== 'stored' };
  const fromCollections = normalizeModel(fromModel, options?.expressions);
  const toCollections = normalizeModel(toModel, options?.expressions);

  const steps = [];
  const report = {
    renamed: [], added: [], removed: [], schemaChanged: [], drafts: [], widened: [], transformed: [],
    destructive: false,
  };
  const transform = transformOf(options?.transform);

  // declared renames first: the physical table moves, its old-prefixed
  // indexes stay behind (probed) and are rebuilt by the index diff
  const renamedFrom = new Map();
  for (const name of toCollections.keys()) {
    const hint = toModel.collections[name]?.['x-rename'];
    if (hint === undefined) continue;
    if (!fromCollections.has(hint)) {
      // the hint's work is done once the from-model already declares the
      // target and no longer the source: planning a model against itself
      // must yield nothing, not refuse the hint it still carries
      if (fromCollections.has(name)) continue;
      throw new TypeError(
        `x-rename on '${name}' names '${hint}', which the from-model does not declare`);
    }
    if (fromCollections.has(name)) {
      throw new TypeError(
        `x-rename on '${name}' collides: the from-model already declares '${name}'`);
    }
    if (toCollections.has(hint)) {
      throw new TypeError(
        `x-rename on '${name}' collides: '${hint}' is also declared in the target model — `
        + 'a rename consumes its source');
    }
    renamedFrom.set(name, hint);
    report.renamed.push({ from: hint, to: name });
    steps.push({
      kind: 'ddl',
      sql: dialect.ddl.renameTable(hint, name),
      note: `rename collection '${hint}' to '${name}'`,
    });
  }
  const consumedOldNames = new Set(renamedFrom.values());

  for (const [name, toCollection] of toCollections) {
    const oldName = renamedFrom.get(name) ?? name;
    const fromCollection = renamedFrom.has(name)
      ? fromCollections.get(renamedFrom.get(name))
      : fromCollections.get(name);

    if (fromCollection === undefined) {
      report.added.push(name);
      for (const sql of planCollection(name, toCollection, dialect, mapping).createSql)
        steps.push({ kind: 'ddl', sql, note: `create collection '${name}'` });
      continue;
    }

    // the from-side physical facts live under the RENAMED table: same
    // columns, but index names still carry the old collection prefix
    const fromPlan = planCollection(oldName, fromCollection, dialect, mapping);
    const toPlan = planCollection(name, toCollection, dialect, mapping);
    if (fromPlan.keyType !== toPlan.keyType
      || fromCollection.identity !== toCollection.identity
      || canonicalizeJson(fromCollection.key) !== canonicalizeJson(toCollection.key)) {
      throw new TypeError(
        `collection '${name}': changing the key declaration requires a table rebuild, `
        + 'which this planner does not produce (a named non-goal — branch the shape instead)');
    }

    const physical = collectionSteps(name, fromPlan, toPlan, toCollection, dialect, mapping);
    steps.push(...physical.steps);
    const backfilled = physical.backfilled;

    if (canonicalizeJson(fromCollection.schema) !== canonicalizeJson(toCollection.schema)) {
      report.schemaChanged.push(name);
      // a widening needs no transform: every stored document already
      // validates against the new schema, so the plan stays applicable
      // unattended rather than waiting on a person to delete a step
      if (isWidening(fromCollection.schema, toCollection.schema)) {
        report.widened.push(name);
      }
      else {
        // a transform rewrites the document — the planner's draft, or the
        // one the caller supplied — and a stored derived column is computed
        // FROM the document: without this it keeps the old document's value
        const stale = toPlan.derived
          .filter((column) => toPlan.generated.some((g) => g.name === column.name && g.stored === true))
          .map((column) => column.name)
          .filter((columnName) => !backfilled.includes(columnName));
        const backfills = stale.length === 0 ? [] : [deriveStep(name, toPlan, stale,
          `recompute derived column(s) ${stale.join(', ')} on '${name}' after the transform`)];
        if (transform !== null && transform.covers(name)) {
          report.transformed.push(name);
          steps.push(...transform.place(name, backfills));
        }
        else {
          report.drafts.push(name);
          steps.push({
            kind: 'jslt',
            collection: name,
            stylesheet: [],
            draft: true,
            note: `the schema of '${name}' changed; the planner cannot infer the data `
              + 'transform. Fill in the stylesheet (or delete this step if every stored '
              + 'document already validates against the new schema) and remove "draft".',
          }, ...backfills);
        }
      }
    }
  }

  for (const [name, fromCollection] of fromCollections) {
    if (toCollections.has(name) || consumedOldNames.has(name)) continue;
    report.removed.push(name);
    report.destructive = true;
    steps.push({
      kind: 'ddl',
      sql: dialect.ddl.dropTable(name),
      note: `DESTRUCTIVE: drop collection '${name}' and every document in it. `
        + 'A rename is declared with x-rename on the target collection; without '
        + 'one, this is a drop plus a create.',
    });
    // DROP TABLE takes the collection's own triggers with it and leaves
    // the R*Tree — and its three shadow tables — standing. A leftover
    // virtual table is a stale index a recreated collection would probe
    for (const virtual of planCollection(name, fromCollection, dialect, mapping).virtualTables) {
      steps.push({ kind: 'ddl', sql: dialect.ddl.dropVirtualTable(virtual.name),
        note: `drop the R*Tree '${virtual.name}' that belonged to '${name}'` });
    }
  }

  const programs = planEntityChanges(fromModel, toModel, dialect, steps, report, transform, options?.expressions);
  // a list's repair runs last: after every structural step it may read
  steps.push(...(transform?.finish() ?? []));
  // the rule programs a table gains come after the repair: a program judges
  // the writes after it, so a transform carries stored rows into conformance
  // before the rule arrives (§9)
  steps.push(...programs);

  const migration = {
    $migration: MIGRATION_VERSION,
    id: options?.id ?? `to-${to.slice(0, 8)}`,
    from, to, identity,
    steps,
  };
  return { migration, report };
}

/**
 * The `transform` a plan puts in place of the drafts a narrowing needs — so
 * a host that plans each link from model snapshots plans one that carries
 * its own repair, and pins its checksum. Steps (one, or a list) are the
 * link's repair and take the place of every draft: they run once, after
 * every structural step of the link — an ADD COLUMN a later entity plans
 * included — followed by the derived-column backfills the drafts they
 * replace would have run after them. A map by collection or entity name
 * replaces that name's draft only, in its place. A step is a `jslt`
 * transform, a `host` step or an `sql` statement in the plan's dialect; a
 * transform no draft asks for is a programming error.
 * @param {any} transform
 * @returns {{ covers(name: string): boolean, place(name: string, after: any[]): any[], finish(): any[] } | null}
 */
function transformOf(transform) {
  if (transform === undefined) return null;
  const checked = (step, where) => {
    if (!isJsonObject(step)
      || !(step.kind === 'jslt' && typeof step.collection === 'string' && Array.isArray(step.stylesheet) && step.draft !== true
        || step.kind === 'host' && typeof step.run === 'string' && step.run !== '' && typeof step.version === 'string' && step.version !== ''
        || step.kind === 'sql' && typeof step.sql === 'string' && step.sql.trim() !== '' && (step.params === undefined || Array.isArray(step.params))))
      throw new TypeError(`${where} is a jslt step (collection, stylesheet), a host step (run, version) or an sql step (sql, params?)`);
    return structuredClone(step);
  };
  const list = (value, where) => (Array.isArray(value) ? value : [value]).map((step) => checked(step, where));
  if (Array.isArray(transform) || typeof transform?.kind === 'string') {
    const steps = list(transform, 'a transform step');
    if (steps.length === 0) throw new TypeError('a transform names at least one step');
    let used = false;
    /** the backfills that follow the repair: they read what it wrote */
    const tail = [];
    return {
      covers: () => true,
      place: (_name, after) => { used = true; tail.push(...after); return []; },
      finish: () => {
        if (!used) throw new TypeError('the pair plans no draft transform — it widens, or no document schema changed; put the steps in the migration document directly');
        return [...steps, ...tail];
      },
    };
  }
  if (transform === null || typeof transform !== 'object')
    throw new TypeError('transform is a step, a list of steps, or a map of them by collection or entity name');
  const byName = new Map(Object.entries(transform).map(([name, value]) => [name, list(value, `the transform for '${name}'`)]));
  const taken = new Set();
  return {
    covers: (name) => byName.has(name),
    place: (name, after) => { taken.add(name); return [...(byName.get(name) ?? []), ...after]; },
    finish: () => {
      const unused = [...byName.keys()].find((name) => !taken.has(name));
      if (unused !== undefined) throw new TypeError(`the transform names '${unused}', whose schema this pair does not narrow`);
      return [];
    },
  };
}

/** `planMigration` handles the whole model — collections AND entities
 * — since the relational order; this name says so. */
export const planModelMigration = planMigration;

/**
 * Plan the link that brings the tables of a database up to the definitions
 * this release creates for the model they hold. A table an earlier release
 * created opens and answers as it did, and a plan between two models compares
 * the models alone, so it plans nothing for such a table; this plan reads the
 * catalog instead and compares, per collection table, each generated column,
 * index expression and interval CHECK the table holds with what a fresh store
 * of the same model creates. Where the table holds the definition an earlier
 * release created — on SQLite a generated column of an indexed member of
 * several types in one of those types, on PostgreSQL a generated column, an
 * index expression or an interval CHECK over a path the schema leaves a
 * container open on without the guard a query reads it under, or a generated
 * column of a member held as `jsonb` that holds a JSON `null` as a value where
 * this release reads it as SQL NULL — the link drops
 * that definition (and the indexes over its column) and creates it again as
 * this release creates it, through the same steps a model change plans; and a
 * many-to-many join table without the index over its second key column, which
 * no earlier release created, gets that index; and so does a collection
 * table without an index a fresh store creates beside a declared index over a
 * member of several kinds; and a number column of an entity or a join table
 * without the CHECK a fresh store gives it (`ddl.js` `numberCheckOf`) gets it,
 * refused `JD0023` naming the rows while one holds the value the CHECK refuses
 * ({@link refuseStoredNaN}); and so does a number column holding a key (its
 * own, a reference's, a join table's side) without the key's CHECK (`ddl.js`
 * `keyCheckOf`), refused `JD0023` naming the rows another writer spelled
 * otherwise than the double's digits ({@link refuseStoredKeyDigits}); and on an
 * engine whose store keys an index in the order a statement reads
 * (`ddl.js` `ordersIndex`), an index of a collection or an entity table held
 * plain is dropped and created again so, and the index beside one over a
 * number that keys its double, which no earlier release created, is created
 * ({@link heldOrderSpellings}). Where such an index is unique and the table holds
 * documents that duplicate one another at its kind (an earlier release's
 * unique index keyed the member's first kind alone), the plan refuses
 * `JD0023` (`class: 'constraint'`) naming them, before any step. Every
 * stored document stays; the columns are computed again by the database. A
 * database already current plans no step, which is how a host learns that a
 * store is behind: the plan is the probe. The link goes from the model to
 * itself and is applied by {@link migrate} as the next link of the chain;
 * nothing else of the model is planned (an entity table's other definitions,
 * the document schema).
 * @param {any} connection - an open connection to the database, as `migrate` opens one
 * @param {any} model - the model the database holds (its tables open under it)
 * @param {{ id?: string, expressions?: Record<string, any> }} [options] - `id` the
 *   link's name (`upgrade-<hash>` by default, suffixed past the ids the history
 *   holds); `expressions` the host's declared
 *   index-expression functions
 * @returns {any} value-or-promise of `{ migration, report: { upgraded: string[] } }`:
 *   `upgraded` names each definition the link rebuilds or creates, `<table>.<column>`,
 *   `<table>.<constraint>` or `<table>.<index>`
 */
export function planColumnUpgrade(connection, model, options = undefined) {
  readOptions(options, ['id', 'expressions', 'namespace'], 'planColumnUpgrade()');
  if (options?.id !== undefined && options.id !== null && (typeof options.id !== 'string' || options.id === ''))
    throw refuse('JD0013', `planColumnUpgrade() option 'id' is a non-empty string, the migration's name in the history, got ${JSON.stringify(options.id)}`);
  if (options?.namespace !== undefined) return planUpgradeInNamespace(connection, model, 'columns', options);
  const dialect = connection.dialect;
  const mapping = mappingFor(connection, options?.expressions);
  const identity = migrationIdentity(model, model);
  const to = hashContent(identity.to);
  const collections = [...normalizeModel(model, options?.expressions).values()]
    .map((collection) => ({ collection, plan: planCollection(collection.name, collection, dialect, mapping) }));
  return chain(heldDefinitionsOf(connection, collections.map(({ plan }) => plan)), (held) =>
    chain(missingJoinIndexes(connection, joinPlansOf(model, dialect)), (missing) =>
    chain(missingKindIndexes(connection, collections.map(({ plan }) => plan)), (besides) =>
    chain(heldOrderSpellings(connection, [...collections.map(({ plan }) => plan), ...(dialect.capabilities.orderedIndexes === true ? entityPlansOf(model, dialect, true) : [])]), (spellings) =>
    chain(missingNumberChecks(connection, dialect.numberCheck === undefined ? []
      : [...entityPlansOf(model, dialect), ...joinPlansOf(model, dialect)]), (unchecked) => {
      const steps = [];
      /** @type {string[]} */
      const upgraded = [];
      for (const { collection, plan } of collections) {
        const holding = held.get(plan.table);
        if (holding === undefined) continue;
        const heldPlan = heldPlanOf(dialect, plan, holding);
        const besideKeys = (plan.kindIndexes ?? []).filter((/** @type {any} */ index) => !heldPlan.kindIndexes.some((/** @type {any} */ kept) => kept.name === index.name))
          .map((/** @type {any} */ index) => index.name);
        upgraded.push(...[...holding.types.keys(), ...holding.columns.keys(), ...holding.checks, ...holding.indexes.keys(), ...holding.containers, ...besideKeys]
          .map((name) => `${plan.table}.${name}`));
        // a model read in a namespace names the collection's table behind its prefix in every statement
        steps.push(...collectionSteps(namespaceOfModel(model) === undefined ? collection.name : plan.table, heldPlan, plan, collection, dialect, mapping).steps);
      }
      for (const { table, index, sql } of missing) {
        upgraded.push(`${table}.${index}`);
        steps.push({ kind: 'ddl', sql, note: `index the join table '${table}' over its second key column, as a fresh store creates it` });
      }
      const planned = new Set(steps.map((step) => step.sql));
      for (const { table, index, sql, kind, of } of besides) {
        if (planned.has(sql)) continue;
        upgraded.push(`${table}.${index}`);
        steps.push({ kind: 'ddl', sql, note: `create the ${kind} index '${index}' beside '${of}' on '${table}', as a fresh store creates it` });
      }
      // an index an earlier release created plain, which this release keys `NULLS FIRST`
      // with the row identity after its columns, or over whole strings, which this release
      // keys by their prefixes, and the index beside one over a number that keys its
      // double, which no earlier release created
      for (const { table, index, drop, sql, note } of spellings) {
        if (planned.has(sql)) continue;
        upgraded.push(`${table}.${index}`);
        if (drop !== undefined) steps.push({ kind: 'ddl', sql: drop, note: `drop the index '${index}' on '${table}' an earlier release created` });
        steps.push({ kind: 'ddl', sql, note });
      }
      for (const { table, column, sql } of unchecked.nan) {
        upgraded.push(`${table}.${column}`);
        steps.push({ kind: 'ddl', sql, note: `refuse a NaN in the number column '${column}' of '${table}', as a fresh store creates it` });
      }
      for (const { table, column, sql, drops } of unchecked.key) {
        // a column without either CHECK is named once
        if (!upgraded.includes(`${table}.${column}`)) upgraded.push(`${table}.${column}`);
        for (const drop of drops)
          steps.push({ kind: 'ddl', sql: drop, note: `drop the key CHECK of '${column}' of '${table}' the server rewrote when the column's type changed, which no longer holds the key to the digits of a double` });
        if (sql !== undefined)
          steps.push({ kind: 'ddl', sql, note: `hold the key column '${column}' of '${table}' to the digits of a double, as a fresh store creates it` });
      }
      // (an index created again over the prefixes of its strings refuses what it refused)
      const respelled = new Set(spellings.map((/** @type {any} */ entry) => entry.sql));
      const created = new Set(steps.map((step) => step.sql).filter((sql) => !respelled.has(sql)));
      const unique = collections.flatMap(({ plan }) => (plan.kindIndexes ?? [])
        .filter((/** @type {any} */ index) => index.unique && created.has(kindIndexSql(dialect, plan.table, index)))
        .map((/** @type {any} */ index) => ({ plan, index })));
      // a later release's upgrade of the same model is another link: its
      // default name is suffixed past the ids the history holds
      const named = options?.id ?? null;
      return chain(named !== null ? named : unusedMigrationId(connection, `upgrade-${to.slice(0, 8)}`), (id) => {
        const migration = { $migration: MIGRATION_VERSION, id, from: to, to, identity, steps };
        return chain(refuseDuplicates(connection, unique), () =>
          chain(refuseStoredNaN(connection, unchecked.nan), () =>
          chain(refuseStoredKeyDigits(connection, unchecked.key.filter((entry) => entry.sql !== undefined)), () => ({ migration, report: { upgraded } }))));
      });
    })))));
}

/**
 * Plan the reviewed link that replaces the database rules' programs a database
 * holds as an earlier release planned them (MIGRATION-FORMAT §3, "Upgrading
 * the programs a table holds"), read from the catalog. Each program the model
 * plans is classified as the open classifies it: this release's spelling, an
 * earlier one (`program-spellings.js`), or a text no release planned — and
 * every earlier one is replaced as this release plans it: on PostgreSQL its
 * function by `CREATE OR REPLACE FUNCTION` where its trigger stays as it is,
 * which takes no table lock, and otherwise, as on SQLite, by dropping and
 * creating it. A program that holds a text no release planned is refused
 * (`JD0002`, naming each): the link would overwrite a hand edit. A program the
 * model plans on a table that holds none of it is not this plan's to install
 * unless `repair` names it — a planned migration installs it (MIGRATION-FORMAT
 * §9) — and the report names it. A database whose programs are this release's plans no step, which is
 * how a host learns that a store is behind: the plan is the probe.
 * `spelling` plans the link to that spelling instead, a link back after which
 * the release that planned it opens the store. `repair` names programs, as
 * `<table>.<program>`, that hold a text no release planned or that the table
 * lacks — what the open refuses as "missing or changed" — and the link
 * reinstalls each named one as the plan's spelling plans it, by the same steps
 * an upgrade takes (on PostgreSQL its function `CREATE OR REPLACE`d where its
 * trigger's own fields are as planned; one the table lacks created, its
 * function `CREATE OR REPLACE`d): an explicit, by-name opt-in to overwrite a
 * hand edit, which plans nothing for a program it does not name and refuses a
 * name that is no such program (`JD0013`). A reinstalled program judges the
 * writes after the link; an insert program a table the store owns lacks,
 * once reinstalled, also judges the rows the table holds, as a link that adds
 * its rules does (`JD0023`, naming the rule and the key of the first row that
 * breaks it), where a drifted one reinstalled, and a physical layout's,
 * judges none of them. The link goes from the model to
 * itself and is applied by {@link migrate} as the next link of the chain; one
 * that replaces a physical layout's program is planned as
 * {@link planPhysicalMigration} plans one, every other source object
 * preserved, its target the host's `physicalTarget` or else the catalog the
 * steps leave: computed from the CREATE texts where the engine keeps them,
 * read where it deparses them in a transaction this plan rolls back.
 * @param {any} connection - an open connection to the database, as `migrate` opens one
 * @param {any} model - the model the database holds (its tables open under it)
 * @param {{ id?: string, expressions?: Record<string, any>, physicalTarget?: any, spelling?: number, repair?: string[] }} [options] -
 *   `id` the link's name (`programs-<spelling>-<hash>` by default, suffixed past the ids
 *   the history holds); `expressions` the host's declared index-expression functions;
 *   `physicalTarget` the reviewed target of a physical link; `spelling` the spelling to
 *   install, this release's by default; `repair` the drifted programs to reinstall, by
 *   `<table>.<program>`
 * @returns {any} value-or-promise of `{ migration, report: { upgraded: string[], absent: string[], repaired: string[] } }`:
 *   `upgraded` names each program the link replaces, `absent` each one the model plans
 *   on a table that holds none of it, `repaired` each drifted one the link reinstalls,
 *   `<table>.<program>`
 */
export function planProgramUpgrade(connection, model, options = undefined) {
  readOptions(options, ['id', 'expressions', 'physicalTarget', 'spelling', 'repair', 'namespace'], 'planProgramUpgrade()');
  if (options?.id !== undefined && options.id !== null && (typeof options.id !== 'string' || options.id === ''))
    throw refuse('JD0013', `planProgramUpgrade() option 'id' is a non-empty string, the migration's name in the history, got ${JSON.stringify(options.id)}`);
  const wanted = options?.spelling ?? CURRENT_SPELLING;
  if (!Number.isInteger(wanted) || wanted < 0 || wanted > CURRENT_SPELLING)
    throw refuse('JD0013', `planProgramUpgrade() option 'spelling' is a spelling a release planned, 0 to ${CURRENT_SPELLING}, got ${JSON.stringify(options?.spelling)}`);
  const repair = options?.repair ?? [];
  if (!Array.isArray(repair) || repair.some((name) => typeof name !== 'string' || !/^[^.]+\..+$/.test(name)) || new Set(repair).size !== repair.length)
    throw refuse('JD0013', "planProgramUpgrade() option 'repair' is a list of distinct '<table>.<program>' names, each a program the open "
      + `refuses as missing or changed, got ${JSON.stringify(options?.repair)}`);
  if (options?.namespace !== undefined) return planUpgradeInNamespace(connection, model, 'programs', options);
  const dialect = connection.dialect;
  // the plan refuses what the model's programs cannot be, as planInvariants does
  planInvariants(model, { dialect, expressions: options?.expressions, temporals: planning().temporals });
  const mapping = explainMapping(model);
  const tables = Object.entries(mapping.entities)
    .filter(([, entity]) => (entity.invariants ?? []).some((/** @type {any} */ rule) => rule.enforcement === 'database'))
    .map(([name, entity]) => {
      const plan = planEntity(name, entity, mapping, dialect, { expressions: options?.expressions });
      return plan.physical ? { table: plan.physical.table, physical: true, items: plan.physical.triggers, at: plan.physical.triggersAt, keys: entity.keys }
        : { table: plan.table, physical: false, items: plan.programs, at: plan.programsAt, keys: entity.keys };
    });
  const deparsed = dialect.introspect.invariantPrograms !== undefined;
  return chain(heldRulePrograms(connection, tables), (held) => {
    /** @type {string[]} */
    const upgraded = [], absent = [], drifted = [], repaired = [];
    /** The names `repair` gives that are no drifted program. */
    const unrepaired = new Set(repair);
    /** @type {any[]} */
    const steps = [];
    let physical = false;
    // each object a step replaces, by type and name, with the CREATE text it leaves
    /** @type {Map<string, string>} */
    const replaced = new Map();
    /** The objects a repair creates where the table lacks them. @type {{ type: string, name: string, owner: string, sql: string }[]} */
    const created = [];
    for (const entry of tables) {
      const programs = held.get(entry.table);
      if (programs === null) continue;
      /** @type {Map<number, any[]>} */
      const spelled = new Map([[CURRENT_SPELLING, entry.items]]);
      const at = (/** @type {number} */ spelling) => {
        if (!spelled.has(spelling)) spelled.set(spelling, entry.at(spelling));
        return /** @type {any[]} */ (spelled.get(spelling));
      };
      for (const { trigger, actual, spelling } of programs) {
        const name = `${entry.table}.${trigger.name}`;
        const items = (/** @type {number} */ n) => at(n).filter((item) => item.name === trigger.name);
        // a named drift is reinstalled: over the program it holds, read as the catalog holds it, or as a new one
        const repairing = spelling < 0 && unrepaired.delete(name);
        if (actual === undefined && !repairing) { absent.push(name); continue; }
        if (spelling < 0 && !repairing) { drifted.push(`the program '${trigger.name}' on '${entry.table}'`); continue; }
        const to = items(wanted);
        const from = !repairing ? items(spelling) : actual === undefined ? []
          : to.map((item) => (item.type === 'function' || item.program === undefined ? item : { ...item, program: actual }));
        if (!repairing && from.length === to.length && from.every((item, i) => item.sql === to[i].sql)) continue;
        (repairing ? repaired : upgraded).push(name);
        physical ||= entry.physical;
        const replacing = repairing && actual === undefined
          ? to.map((item) => ({ kind: /** @type {const} */ ('ddl'), sql: item.type === 'function' ? item.sql.replace(/^CREATE FUNCTION /, 'CREATE OR REPLACE FUNCTION ') : item.sql,
            note: repairNote(trigger.name, entry.table, wanted) }))
          : programSteps(from, to, repairing ? repairNote(trigger.name, entry.table, wanted) : programNote(trigger.name, entry.table, spelling, wanted,
            (a, b) => items(a).some((item, i) => item.sql !== items(b)[i].sql)));
        if (repairing && actual === undefined)
          created.push(...to.filter((item) => item.type === 'trigger').map((item) => ({ type: 'trigger', name: item.name, owner: entry.table, sql: item.sql })));
        steps.push(...replacing);
        // a missing insert program of a table the store owns, repaired, judges
        // the rows the table holds, as the link that adds its rules does, once
        // its trigger is created (on PostgreSQL holding the table's writers)
        if (repairing && actual === undefined && !entry.physical && trigger.name.endsWith('_insert'))
          steps.push(...storedRowSteps(dialect, entry.table, entry.keys, [], entry.items));
        // a function replaced in place leaves its trigger as it is
        const inPlace = replacing.length === 1 && to.some((each) => each.type === 'function');
        for (const item of inPlace ? to.filter((each) => each.type === 'function') : [...from, ...to])
          replaced.set(item.type === 'function' ? `function:${item.name}()` : `${item.type}:${item.name}`, to.find((each) => each.type === item.type)?.sql);
      }
    }
    if (unrepaired.size > 0) {
      throw refuse('JD0013', `planProgramUpgrade() option 'repair' names ${[...unrepaired].map((name) => `'${name}'`).join(', ')}, `
        + `which ${unrepaired.size > 1 ? 'are' : 'is'} no program of the model the database holds drifted or lacks: a repair reinstalls only a named drift`);
    }
    if (drifted.length > 0) {
      throw new DbCompileError('JD0002', `planProgramUpgrade(): ${drifted.join(', ')} ${drifted.length > 1 ? 'hold texts' : 'holds a text'} no `
        + 'release planned for this model, which a link would overwrite; restore it, or name it in the option repair to reinstall it, '
        + 'and plan again');
    }
    const identity = migrationIdentity(model, model);
    const hash = hashContent(identity.to);
    const named = options?.id ?? null;
    return chain(named !== null ? named : unusedMigrationId(connection, `programs-${wanted}-${hash.slice(0, 8)}`), (id) => {
      const report = { upgraded, absent, repaired };
      if (!physical) return { migration: { $migration: MIGRATION_VERSION, id, from: hash, to: hash, identity, steps }, report };
      return chain(preservationSchemaOf(connection), (/** @type {any[]} */ source) => {
        const dispositions = Object.fromEntries(source.map((object) => [physicalObjectKey(object),
          replaced.has(`${object.type}:${object.name}`) ? 'replace' : 'preserve']));
        return chain(options?.physicalTarget !== undefined ? options.physicalTarget
          : deparsed ? reviewedPhysicalTarget(connection, steps) : computedPhysicalTarget(source, replaced, created),
        (physicalTarget) => chain(planPhysicalMigration(connection, model, model, { id, steps, dispositions, physicalTarget }),
          (migration) => ({ migration, report })));
      });
    });
  });
}

/** The planner each kind of upgrade a document records is rendered again by. */
const UPGRADE_PLANNERS = Object.freeze({ columns: 'planColumnUpgrade', programs: 'planProgramUpgrade' });

/**
 * The name of a PostgreSQL rule program the open gives a table of `namespace`
 * (`_jaren_rule_7_a__User_insert`), as the table's logical name gives it
 * (`_jaren_rule_4_User_insert`), its long form a hash of the table; `undefined`
 * for any other name, and on SQLite, whose triggers take the namespace's
 * prefix. The inverse of what a run in the namespace renames
 * ({@link programNames}).
 * @param {any} dialect @param {string} namespace @param {Iterable<string>} tables - the logical tables
 * @returns {(name: string) => string | undefined}
 */
function logicalProgramNames(dialect, namespace, tables) {
  const logical = [...tables];
  return (name) => {
    if (typeof dialect?.ruleProgramName !== 'function' || !name.startsWith('_jaren_rule_')) return undefined;
    for (const table of logical) {
      const held = physicalName(namespace, table);
      const counted = `_jaren_rule_${held.length}_${held}_`, hashed = dialect.ruleProgramName(held, '');
      const suffix = name.startsWith(counted) ? name.slice(counted.length) : name.startsWith(hashed) ? name.slice(hashed.length) : '';
      if (suffix !== '' && dialect.ruleProgramName(held, suffix) === name) return dialect.ruleProgramName(table, suffix);
    }
    return undefined;
  };
}

/**
 * `planColumnUpgrade` or `planProgramUpgrade` in a store namespace: the plan
 * reads the namespace's held definitions alone, under its physical names (a
 * model read in the namespace names its tables, and every object named from
 * one, behind the prefix), and the link it returns names the logical objects
 * — every statement spelled as the default namespace's planner spells it, so
 * a run in the namespace moves it behind the prefix exactly as it moves a
 * planned link's ({@link linkStatements}). Each statement is checked so: one
 * that the run would not execute as the plan read it is refused (`JD0021`),
 * never written. The document records what it was planned from — the
 * planner, the model as given, and the planner's own options but `id`,
 * `namespace` and the host's `expressions`, which each run gives — so a run
 * in a namespace renders it again from that namespace's catalog before its
 * first step ({@link upgradeDifference}) and runs it only where that is the
 * document, on any file holding the namespace. A physical layout's programs
 * are planned with their preservation contract (`planPhysicalMigration`),
 * which this plan does not render again, so a model whose physical layout
 * holds a database rule is refused, as `physicalTarget` is (`JD0013`).
 * @param {any} connection @param {any} model @param {'columns' | 'programs'} of @param {any} options
 * @returns {any} value-or-promise of what the planner returns
 */
function planUpgradeInNamespace(connection, model, of, options) {
  const planner = UPGRADE_PLANNERS[of];
  const namespace = /** @type {string} */ (checkNamespace(options.namespace, `${planner}() option 'namespace'`));
  const names = engineNames(namespace);
  refuseNamespaceDialect(connection, names);
  const dialect = connection.dialect;
  // a repair names programs as the open names them, which in a namespace is by their physical names
  if (options.repair !== undefined)
    throw refuse('JD0013', `${planner}() option 'repair' is not planned in namespace '${namespace}'; restore the drifted program, `
      + 'or repair it in the default namespace before the file moves into a namespace');
  if (options.physicalTarget !== undefined)
    throw refuse('JD0013', `${planner}() option 'physicalTarget' reviews a physical layout's link, which a link planned in namespace '${namespace}' `
      + 'never holds; plan the upgrade without it');
  if (of === 'programs' && isJsonObject(model?.entities) && Object.values(model.entities).some((/** @type {any} */ entity) => entity?.physical !== undefined
    && (entity.invariants ?? []).some((/** @type {any} */ rule) => rule?.enforcement === 'database')))
    throw refuse('JD0013', `${planner}() option 'namespace' plans the programs of the tables a store owns; a physical layout's programs are `
      + 'replaced by a physical plan, which a namespace renders from its guarded table steps instead: upgrade them in the default namespace '
      + 'before the file moves into a namespace, or plan a physical migration in the namespace');
  const { id: given, namespace: _namespace, ...inputs } = options;
  // the planner's own inputs a run renders the link again from; the host's expressions are code, which each run gives
  const recorded = cloneJson(Object.fromEntries(Object.entries(inputs).filter(([key, value]) => key !== 'expressions' && value !== undefined)));
  const scoped = inNamespace(model, namespace);
  // the id is settled after the plan, against the namespace's own history
  const placeholder = 'upgrade';
  const planned = of === 'columns' ? planColumnUpgrade(connection, scoped, { ...inputs, id: placeholder })
    : planProgramUpgrade(connection, scoped, { ...inputs, id: placeholder });
  return chain(planned, (/** @type {any} */ { migration: held, report }) => {
    if (held.physical !== undefined)
      throw refuse('JD0013', `${planner}() in namespace '${namespace}' planned a physical layout's link, which a namespace does not render again; `
        + 'upgrade it in the default namespace before the file moves into a namespace');
    let tables;
    try { tables = ownedTables(model, model, []); }
    catch { tables = new Set(); }
    const program = logicalProgramNames(dialect, namespace, tables);
    const logical = (/** @type {string} */ name) => program(name) ?? (isEngineTable(name) ? name : logicalName(namespace, name));
    // a note names objects in single quotes, as the plan read them
    const noteOf = (/** @type {string} */ note) => note.replace(/'([^']+)'/g, (_quoted, name) => `'${logical(name)}'`);
    const steps = held.steps.map((/** @type {any} */ step, /** @type {number} */ index) => {
      if ((step.kind !== 'ddl' && step.kind !== 'sql') || typeof step.sql !== 'string')
        throw refuse('JD0021', `${planner}() in namespace '${namespace}' planned step ${index} as a ${step.kind} step, which a link in a namespace `
          + 'does not render again; upgrade the file in its default namespace before it moves into a namespace');
      return { ...step, sql: renameObjects(step.sql, logical), ...(typeof step.note === 'string' ? { note: noteOf(step.note) } : {}) };
    });
    const migration = { $migration: held.$migration, id: placeholder, from: held.from, to: held.to, identity: held.identity,
      upgrade: { plan: of, model: cloneJson(model), options: recorded }, steps };
    // each statement as the run in the namespace executes it must be the
    // statement the plan read, exactly
    const link = linkStatements(migration, dialect, namespace);
    steps.forEach((/** @type {any} */ step, /** @type {number} */ index) => {
      let executed;
      try { executed = link.sql(step.sql); }
      catch (error) { executed = /** @type {Error} */ (error)?.message; }
      if (executed !== held.steps[index].sql)
        throw refuse('JD0021', `${planner}() in namespace '${namespace}' cannot spell step ${index} under the namespace's logical names, `
          + `so a run would not execute what the plan read (${String(held.steps[index].sql).slice(0, 120)}); `
          + 'upgrade the file in its default namespace before it moves into a namespace');
    });
    // the report names each definition as the link does, by its logical name
    const named = (/** @type {string} */ entry) => {
      const at = entry.indexOf('.');
      return at < 0 ? logical(entry) : `${logical(entry.slice(0, at))}.${logical(entry.slice(at + 1))}`;
    };
    const reported = Object.fromEntries(Object.entries(report).map(([key, value]) => [key, Array.isArray(value) ? value.map(named) : value]));
    const base = of === 'columns' ? `upgrade-${held.to.slice(0, 8)}` : `programs-${recorded.spelling ?? CURRENT_SPELLING}-${held.to.slice(0, 8)}`;
    return chain(given ?? unusedMigrationId(connection, base, names), (/** @type {string} */ id) => ({ migration: { ...migration, id }, report: reported }));
  });
}

/**
 * How an upgrade link a document records ({@link planUpgradeInNamespace})
 * differs from what its planner renders for the definitions `namespace`
 * holds, as the run reaches it: `null` when the planner renders its steps
 * (their notes aside), else what differs. A namespace whose tables hold
 * another definition than the one the link was planned over — already
 * current, or another release's — plans other steps, and the link is
 * refused there before its first step runs.
 * @param {any} connection @param {any} migration @param {string} namespace @param {any} expressions
 * @returns {any} value-or-promise of `string | null`
 */
function upgradeDifference(connection, migration, namespace, expressions) {
  const record = migration.upgrade;
  const planner = UPGRADE_PLANNERS[/** @type {'columns' | 'programs'} */ (record.plan)];
  const again = planUpgradeInNamespace(connection, record.model, record.plan,
    { ...record.options, id: migration.id, namespace, ...(expressions === undefined ? {} : { expressions }) });
  return chain(again, (/** @type {any} */ { migration: planned }) => {
    const keyOf = (/** @type {any[]} */ steps) => steps.map((step) => {
      const { note: _note, ...rest } = step;
      return canonicalizeJson(rest);
    });
    const want = keyOf(planned.steps), have = keyOf(migration.steps);
    if (want.length === have.length && want.every((key, i) => key === have[i])) return null;
    const at = have.findIndex((key, i) => key !== want[i]);
    return `is not what ${planner} renders for the definitions namespace '${namespace}' holds `
      + `(it renders ${planned.steps.length} step(s) where the document holds ${migration.steps.length}, `
      + `${at < 0 ? `the first it leaves out being step ${have.length}` : at >= want.length ? `the first it does not render being step ${at}`
        : `the first differing being step ${at}`}): the link was planned over other definitions than the namespace's tables hold, or changed `
      + `since; plan the upgrade again in namespace '${namespace}' on this database`;
  });
}

/**
 * Whether a document records the upgrade it was planned as in a namespace
 * ({@link planUpgradeInNamespace}), its record well formed: the planner, the
 * model whose identity the document holds at both endpoints, and the options.
 * @param {any} migration @returns {boolean}
 */
function isNamespaceUpgrade(migration) {
  const record = migration?.upgrade;
  if (!isJsonObject(record) || !Object.hasOwn(UPGRADE_PLANNERS, record.plan) || !isJsonObject(record.model) || !isJsonObject(record.options)) return false;
  if (typeof migration.identity?.to !== 'string' || migration.identity.from !== migration.identity.to) return false;
  try { return migrationIdentity(record.model, record.model).to === migration.identity.to; }
  catch { return false; }
}

/**
 * What the catalog holds of each rule table's planned programs, by table:
 * `null` for a table the database does not hold (the open creates it, with its
 * programs), else each planned program classified as the open classifies it
 * ({@link heldPrograms}): on an engine that deparses programs (PostgreSQL) by
 * its catalog row read back field by field, from one read of the namespace; on
 * one that keeps CREATE text (SQLite) by that text, under the comparison the
 * table's open makes — formatting aside, for a table the store owns and a
 * physical layout's alike.
 * @param {any} connection
 * @param {{ table: string, physical: boolean, items: any[], at: (spelling: number) => any[] }[]} tables
 * @returns {any} value-or-promise of `Map<string, { trigger: any, actual: any, spelling: number }[] | null>`
 */
function heldRulePrograms(connection, tables) {
  const dialect = connection.dialect;
  if (dialect.introspect.invariantPrograms !== undefined) {
    return chain(tables.length === 0 ? [] : useStatementOnce(connection, dialect.introspect.invariantPrograms(undefined), (s) => s.all([])),
      (/** @type {any[]} */ rows) => new Map(tables.map((entry) => [entry.table, rows.some((row) => row.kind === 'table' && row.owner === entry.table)
        ? heldPrograms(rows, entry.table, entry.items.filter((item) => item.type !== 'function' && item.program !== undefined), earlierSpellings(entry.at))
        : null])));
  }
  /** @type {Map<string, any>} */
  const out = new Map();
  return chain(inOrder(tables.length, (i) =>
    chain(useStatementOnce(connection, dialect.introspect.declaredSql(tables[i].table), (s) => s.all([])), (/** @type {any[]} */ rows) => {
      const entry = tables[i];
      const same = entry.physical ? sameTriggerText
        : (/** @type {string} */ want, /** @type {string} */ have) => comparableDeclaredSql(want, MANAGED_SQL_OPTIONS) === comparableDeclaredSql(have, MANAGED_SQL_OPTIONS);
      const earlier = earlierSpellings(entry.at);
      out.set(entry.table, !rows.some((row) => row.type === 'table' && row.name === entry.table) ? null
        : entry.items.filter((item) => item.type === 'trigger').map((trigger) => {
          const actual = rows.find((row) => row.type === 'trigger' && row.name === trigger.name)?.sql;
          const spelling = actual === undefined ? -1 : same(trigger.sql, actual) ? CURRENT_SPELLING
            : earlier(trigger.name, (want) => same(want.sql, actual));
          return { trigger, actual, spelling };
        }));
    })), () => out);
}

/**
 * The steps that replace one installed program: `from` the items the spelling
 * it holds planned for it, `to` the items the link installs — on PostgreSQL its
 * function and the trigger that calls it, on SQLite its trigger. Where the
 * trigger stays as it is (its fields, and the function it calls by name,
 * return type and arguments), one step replaces the function in place, which
 * keeps the trigger and takes no table lock; otherwise the trigger and its
 * function are dropped and created again, one statement a step.
 * @param {any[]} from @param {any[]} to @param {string} note
 * @returns {{ kind: 'ddl', sql: string, note: string }[]}
 */
export function programSteps(from, to, note) {
  const fn = to.find((item) => item.type === 'function');
  /** @param {any[]} items */
  const kept = (items) => {
    const program = items.find((item) => item.type !== 'function')?.program;
    return program === undefined ? null : canonicalizeJson({ ...program, function: { schema: program.function.schema, name: program.function.name,
      returns: program.function.returns, arguments: program.function.arguments } });
  };
  if (fn !== undefined && kept(from) !== null && kept(from) === kept(to))
    return [{ kind: 'ddl', sql: fn.sql.replace(/^CREATE FUNCTION /, 'CREATE OR REPLACE FUNCTION '), note }];
  // dropping a PostgreSQL trigger waits for every open reader and writer of its table
  const noted = fn === undefined ? note : `${note}; dropping its trigger takes the table's ACCESS EXCLUSIVE lock`;
  return [...[...from].reverse().map((item) => ({ kind: /** @type {const} */ ('ddl'), sql: item.drop, note: noted })),
    ...to.map((item) => ({ kind: /** @type {const} */ ('ddl'), sql: item.sql, note: noted }))];
}

/**
 * A physical link's target where the engine keeps each object's CREATE text
 * (SQLite): the source objects as they are, but each one the steps replace as
 * the text they leave.
 * @param {any[]} source - the objects the plan preserves or replaces ({@link preservationSchemaOf})
 * @param {Map<string, string>} replaced - by `<type>:<name>`, the CREATE text a replaced object is left with
 * @param {{ type: string, name: string, owner: string, sql: string }[]} [created] - the objects the steps create that the source lacks
 * @returns {{ objects: { type: string, name: string, owner: string, sql: string }[] }}
 */
export function computedPhysicalTarget(source, replaced, created = []) {
  return { objects: [...source.filter((object) => ['table', 'view', 'index', 'trigger'].includes(object.type))
    .map((object) => ({ type: object.type, name: object.name, owner: object.owner, sql: replaced.get(`${object.type}:${object.name}`) ?? object.sql })),
  ...created] };
}

/**
 * A physical link's target where the engine deparses what it keeps
 * (PostgreSQL): the catalog the steps leave, read inside a transaction that is
 * rolled back, so planning changes nothing.
 * @param {any} connection @param {{ sql: string }[]} steps
 * @returns {any} value-or-promise of `{ dialect, schema, catalog }`
 */
function reviewedPhysicalTarget(connection, steps) {
  const review = new Error('the review of a physical target is rolled back');
  /** @type {any} */
  let target;
  const settle = (/** @type {any} */ error) => {
    if (error !== review) throw error;
    return target;
  };
  let out;
  try {
    out = connection.transaction((/** @type {any} */ tx) => {
      return chain(inOrder(steps.length, (i) => tx.exec(steps[i].sql)), () => chain(preservationSchemaOf(tx), (catalog) => {
        target = { dialect: connection.dialect.name, schema: connection.dialect.schema, catalog };
        throw review;
      }));
    });
  }
  catch (error) {
    return settle(error);
  }
  return isThenable(out) ? out.then(() => target, settle) : target;
}

/**
 * A replacement step's note: the program, and what the spelling the link
 * installs changes in it.
 * @param {string} program @param {string} table @param {number} from @param {number} to
 * @param {(a: number, b: number) => boolean} differs - whether the program's text differs between two spellings
 * @returns {string}
 */
function programNote(program, table, from, to, differs) {
  return `${programNoteHead(program, table, to)}${programChanges(from, to, differs)}`;
}

/**
 * The note of a step that reinstalls a drifted program (`repair`).
 * @param {string} program @param {string} table @param {number} to
 * @returns {string}
 */
function repairNote(program, table, to) {
  return `${programNoteHead(program, table, to)}, over a program no release planned (repair)`;
}

/** @param {string} program @param {string} table @param {number} to @returns {string} */
function programNoteHead(program, table, to) {
  return `replace the rule program '${program}' on '${table}' as ${to === CURRENT_SPELLING ? 'this release plans it' : `spelling ${to} planned it`}`;
}

/**
 * What changes between two spellings' programs, as a note's tail.
 * @param {number} from @param {number} to @param {(a: number, b: number) => boolean} differs - {@link programNote}'s
 * @returns {string}
 */
function programChanges(from, to, differs) {
  const was = PROGRAM_SPELLINGS[from], will = PROGRAM_SPELLINGS[to];
  const changes = [];
  if (was.lockedProbe !== will.lockedProbe) {
    changes.push(will.lockedProbe ? 'each probe no $not encloses locks the row it finds, FOR KEY SHARE when every member it matches is a key column '
      + 'and FOR SHARE otherwise, which needs a writer\'s UPDATE privilege on the table it probes'
      : 'each probe locks no row, as releases before the lock planned it');
  }
  if (was.unlockedRecheck !== will.unlockedRecheck) {
    changes.push(will.unlockedRecheck ? 'a check whose locking probe refuses the write reads it once more unlocked, and where the rule passes on '
      + 'that read refuses JD2099, naming the probed entity: the writer may read the row but not lock it'
      : 'a check whose locking probe refuses the write refuses in the rule\'s name, as releases before the unlocked read planned it');
  }
  // most programs' probes are keyed by no such string
  const prefixes = PROGRAM_SPELLINGS.findIndex((spelling) => spelling.prefixedProbe);
  if (was.prefixedProbe !== will.prefixedProbe && differs(prefixes - 1, prefixes)) {
    changes.push(will.prefixedProbe ? 'a probe keyed by a string no schema bounds compares the leading characters its index keys as well as the string'
      : 'a probe keyed by a string no schema bounds compares the string alone, as releases whose index keyed it whole planned it');
  }
  return changes.length ? `: ${changes.join('; ')}` : '';
}

/** An unused id for a link: `base`, or `base-2`, `base-3`, … past the ids the
 * database's history holds, so a link planned again after another of the same
 * model never repeats one (`JD0013`).
 * @param {any} connection @param {string} base
 * @param {import('./engine-metadata.js').EngineNames} [names] - the history read: a namespace's, or the default one
 * @returns {any} value-or-promise of the id */
function unusedMigrationId(connection, base, names = undefined) {
  return chain(readMigrationHistory(connection, false, names), (observed) => {
    const ids = new Set(observed.history.rows.map((/** @type {any} */ row) => String(row.id)));
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    return id;
  });
}

/**
 * The columns of the model's entity tables the store creates (not a physical
 * mapping's), each planned as a fresh store creates it: its declared indexes
 * and rules left out, which add no column and whose host functions this plan
 * does not need — or, with `indexes`, its declared indexes but those over an
 * expression, which hold no column's order.
 * @param {any} model @param {any} dialect @param {boolean} [indexes]
 * @returns {any[]}
 */
function entityPlansOf(model, dialect, indexes = false) {
  if (asHistory(() => normalizeEntities(model)).size === 0) return [];
  const mapping = asHistory(() => explainMapping(model));
  return Object.entries(mapping.entities).filter(([, entity]) => entity.document !== false)
    .map(([name, entity]) => planEntity(name, { ...entity, invariants: [],
      entityIndexes: indexes ? (entity.entityIndexes ?? []).filter((/** @type {any} */ index) => index.expression === undefined) : [] }, mapping, dialect));
}

/**
 * The number columns of entity and join tables the database holds without the
 * CHECKs a fresh store gives them, which no earlier release created: `nan`,
 * the number column's own (`ddl.js` `numberCheckOf`), and `key`, a column
 * holding a key's (`ddl.js` `keyCheckOf`) — each with its table's key columns,
 * the CHECK, and the statement that adds it. A column the table holds in
 * another type (a key an earlier release declared `bigint`) holds neither a
 * NaN nor a writer's digits and needs none; a CHECK added `NOT VALID` holds
 * nothing for the rows already there; a table the database does not hold has
 * nothing to upgrade.
 * @param {any} connection
 * @param {any[]} plans - from `planEntity` and `planJoinTable`
 * @returns {any} value-or-promise of `{ nan: Missing[], key: Missing[] }`, each
 *   `Missing` `{ table: string, column: string, keys: string[], check: string, drops: string[], sql?: string }`:
 *   `drops` the statements that drop the column's key CHECK the server rewrote
 *   when its type changed, which guards nothing, before `sql` adds the CHECK
 *   (none where the column holds it already)
 */
function missingNumberChecks(connection, plans) {
  const dialect = connection.dialect;
  /** @type {{ nan: { table: string, column: string, keys: string[], check: string, drops: string[], sql?: string }[], key: { table: string, column: string, keys: string[], check: string, drops: string[], sql?: string }[] }} */
  const missing = { nan: [], key: [] };
  const numeric = dialect.typeFor('number', 'generated');
  const next = (/** @type {number} */ i) => {
    const plan = plans[i];
    if ((plan.numberChecks ?? []).length === 0 && (plan.keyChecks ?? []).length === 0) return null;
    return chain(connection.prepare(dialect.introspect.tableExists()), (exists) =>
      chain(exists.get([plan.table]), (row) => (row === undefined ? null
        : chain(connection.prepare(dialect.introspect.columns(plan.table)), (columns) => chain(columns.all([]), (columnRows) =>
          chain(connection.prepare(dialect.introspect.checks(plan.table)), (checks) => chain(checks.all([]), (checkRows) => {
            const read = dialect.readChecks(checkRows).filter((/** @type {any} */ check) => check.validated !== false);
            /** @param {'nan' | 'key'} kind @param {{ column: string, check: string, name?: string }[]} planned @param {(check: any) => boolean} own */
            const unheld = (kind, planned, own) => {
              const held = new Set(read.filter(own).map((/** @type {any} */ check) => check.column));
              for (const { column, check, name } of planned) {
                const typed = columnRows.find((/** @type {any} */ candidate) => String(candidate.name) === column);
                if (typed === undefined || String(typed.type) !== numeric) continue;
                // the store's own key CHECK as the server rewrote it when the column's type
                // changed (`check-read.js` `keyGuardOf`), which no longer holds the key to the
                // double's digits, goes, under whatever name; a key CHECK added takes its name
                const stale = name === undefined ? [] : read
                  .filter((/** @type {any} */ other) => other.column === column && other.keyCheck === 'rewritten')
                  .map((/** @type {any} */ other) => String(other.name));
                if (held.has(column) && stale.length === 0) continue;
                const taken = name !== undefined && !stale.includes(name)
                  && checkRows.some((/** @type {any} */ row) => String(row.name) === name);
                missing[kind].push({ table: plan.table, column, keys: plan.keys, check,
                  drops: stale.map((other) => dialect.ddl.dropCheck({ table: plan.table, name: other })),
                  ...(held.has(column) ? {} : { sql: dialect.ddl.addCheck({ table: plan.table, sql: check, ...(name === undefined || taken ? {} : { name }) }) }) });
              }
            };
            unheld('nan', plan.numberChecks ?? [], (check) => check.notNaN === true);
            unheld('key', plan.keyChecks ?? [], (check) => check.keyCheck === true);
            return null;
          })))))));
  };
  return chain(inOrder(plans.length, next), () => missing);
}

/**
 * Refuse, before any step runs, a link that adds a number column's CHECK
 * ({@link missingNumberChecks}) to a table holding a row whose column is
 * `'NaN'`, which another writer stored under an earlier release: the CHECK
 * could not be added. `JD0023` (`class: 'constraint'`) names the table, the
 * columns and the rows by their key, read as text (a key column may be the
 * NaN), so the host can write a number or NULL in its place first.
 * @param {any} connection
 * @param {{ table: string, column: string, keys: string[] }[]} unchecked
 * @returns {any} value-or-promise
 */
function refuseStoredNaN(connection, unchecked) {
  const q = connection.dialect.quoteIdentifier;
  const tables = [...new Set(unchecked.map((entry) => entry.table))];
  const next = (/** @type {number} */ i) => {
    const table = tables[i];
    const entries = unchecked.filter((entry) => entry.table === table);
    const columns = entries.map((entry) => entry.column);
    const keys = entries[0].keys;
    return chain(rowsNamedWhere(connection, table, keys, columns.map((column) => `${q(column)} = 'NaN'`).join(' OR ')), (rows) => {
      if (rows.length === 0) return null;
      const named = rows.slice(0, DUPLICATES_NAMED);
      throw Object.assign(refuse('JD0023', `the number column${columns.length === 1 ? '' : 's'} `
        + `${columns.map((column) => `'${column}'`).join(', ')} of '${table}' refuse${columns.length === 1 ? 's' : ''} the numeric 'NaN', `
        + 'which no JSON number is, but the table holds rows another writer stored it in under an earlier release: '
        + `${named.map((key) => key.map((part) => JSON.stringify(part)).join(', ')).join('; ')}${rows.length > DUPLICATES_NAMED ? ', and more' : ''} `
        + `— write a number or NULL in its place (UPDATE ${q(table)} SET ${q(columns[0])} = NULL WHERE ${q(columns[0])} = 'NaN'), `
        + 'then plan the upgrade again'),
      { class: 'constraint', retryable: false, table, columns, rows: named });
    });
  };
  return inOrder(tables.length, next);
}

/**
 * The rows of a table a condition holds for, named by their key columns read
 * as text (a key column may be the value the condition finds), in key order:
 * as many as a refusal names, and one more to say there are more.
 * @param {any} connection @param {string} table @param {string[]} keys
 * @param {string} where - the condition, over the table's columns
 * @returns {any} value-or-promise of `string[][]`, each row's key parts
 */
function rowsNamedWhere(connection, table, keys, where) {
  const q = connection.dialect.quoteIdentifier;
  const sql = `SELECT ${keys.map((key, at) => `CAST(${q(key)} AS TEXT) AS ${q(`k${at}`)}`).join(', ')} FROM ${q(table)} `
    + `WHERE ${where} ORDER BY ${keys.map((_key, at) => q(`k${at}`)).join(', ')} LIMIT ${DUPLICATES_NAMED + 1}`;
  return chain(connection.prepare(sql), (statement) => chain(statement.all([]), (rows) =>
    rows.map((/** @type {any} */ row) => keys.map((_key, at) => String(row[`k${at}`])))));
}

/**
 * Refuse, before any step runs, a link that adds a key's CHECK
 * ({@link missingNumberChecks}) to a table holding a row whose key column
 * another writer spelled under an earlier release by digits that are not the
 * double's (`6.00000000000000000001`, which a comparison reads as itself and
 * the engine as 6): the CHECK could not be added. `JD0023` (`class:
 * 'constraint'`) names the table, the columns and the rows by their key, read
 * as text, so the host can write each as the number it reads as first — or,
 * where that number keys another row, as a key of its own, with the rows
 * referencing it. The CHECK itself is the condition that finds them; it
 * never casts a value the double cannot hold.
 * @param {any} connection
 * @param {{ table: string, column: string, keys: string[], check: string }[]} unchecked
 * @returns {any} value-or-promise
 */
function refuseStoredKeyDigits(connection, unchecked) {
  const q = connection.dialect.quoteIdentifier;
  const tables = [...new Set(unchecked.map((entry) => entry.table))];
  const next = (/** @type {number} */ i) => {
    const table = tables[i];
    const entries = unchecked.filter((entry) => entry.table === table);
    const columns = entries.map((entry) => entry.column);
    return chain(rowsNamedWhere(connection, table, entries[0].keys, entries.map((entry) => `NOT (${entry.check})`).join(' OR ')), (rows) => {
      if (rows.length === 0) return null;
      const named = rows.slice(0, DUPLICATES_NAMED);
      throw Object.assign(refuse('JD0023', `the key column${columns.length === 1 ? '' : 's'} `
        + `${columns.map((column) => `'${column}'`).join(', ')} of '${table}' hold${columns.length === 1 ? 's' : ''} a number below 2^53 by its double's digits, `
        + 'which every comparison reads as the engine does, but the table holds rows another writer spelled otherwise under an earlier release: '
        + `${named.map((key) => key.map((part) => JSON.stringify(part)).join(', ')).join('; ')}${rows.length > DUPLICATES_NAMED ? ', and more' : ''} `
        + `— write each as the number it reads as (UPDATE ${q(table)} SET ${q(columns[0])} = round(${q(columns[0])}, 323)::float8::text::numeric `
        + `WHERE NOT (${entries[0].check})) or, where that number keys another row, as a key of its own with the rows referencing it, `
        + 'then plan the upgrade again'),
      { class: 'constraint', retryable: false, table, columns, rows: named });
    });
  };
  return inOrder(tables.length, next);
}

/**
 * Refuse, before any step runs, a link that creates a unique index beside a
 * declared one (`ddl.js` `kindIndexesOf`, `containerKeysOf`) over a table that
 * already holds two documents with one value of a kind the declared index's
 * column did not key, or one container whose members were written in another
 * order: an earlier release's table, whose unique index refused the first
 * kind's duplicates alone, or a container's written the same way, stored
 * them. A container key column the link adds is read as its trigger writes
 * it. `JD0023` (`class: 'constraint'`) names each set of such documents, so
 * the host can change them first.
 * @param {any} connection
 * @param {{ plan: any, index: any }[]} indexes
 * @returns {any} value-or-promise
 */
function refuseDuplicates(connection, indexes) {
  const dialect = connection.dialect;
  const q = dialect.quoteIdentifier;
  const next = (/** @type {number} */ i) => {
    const { plan, index } = indexes[i];
    // a container key column the link adds is read as its trigger writes it, and the
    // rows are those the declared condition holds
    const terms = kindIndexTerms(dialect, index, true);
    const where = index.keys.some((/** @type {any} */ key) => 'read' in key) ? index.condition : index.where;
    const keys = terms.map((_term, at) => q(`k${at}`));
    const sql = `SELECT ${q('k')}, ${q('g')} FROM (SELECT ${q('k')}, `
      + `count(*) OVER (PARTITION BY ${keys.join(', ')}) AS ${q('n')}, dense_rank() OVER (ORDER BY ${keys.join(', ')}) AS ${q('g')} `
      + `FROM (SELECT ${q(plan.keyColumn)} AS ${q('k')}, ${terms.map((term, at) => `${term} AS ${keys[at]}`).join(', ')} `
      + `FROM ${q(plan.table)}${where === undefined ? '' : ` WHERE ${where}`}) AS ${q('r')} `
      + `WHERE ${keys.map((key) => `${key} IS NOT NULL`).join(' AND ')}) AS ${q('d')} `
      + `WHERE ${q('n')} > 1 ORDER BY ${q('g')}, ${q('k')} LIMIT ${DUPLICATES_NAMED + 1}`;
    return chain(connection.prepare(sql), (statement) => chain(statement.all([]), (rows) => {
      if (rows.length === 0) return null;
      /** @type {Map<string, string[]>} */
      const groups = new Map();
      for (const row of rows.slice(0, DUPLICATES_NAMED)) {
        const group = String(row.g);
        groups.set(group, [...(groups.get(group) ?? []), String(row.k)]);
      }
      const duplicates = [...groups.values()];
      const declared = index.declared.name;
      const stored = index.keys.some((/** @type {any} */ key) => 'read' in key)
        ? 'that duplicate one another with a container whose members were written in another order'
        : 'that duplicate one another at a kind the index\'s column did not key';
      throw Object.assign(refuse('JD0023', `the unique index '${declared}' of collection '${plan.table}' refuses a duplicate `
        + `of any kind its members hold, but the table holds documents ${stored}, which an earlier release stored: `
        + `${duplicates.map((keys) => keys.map((key) => JSON.stringify(key)).join(' and ')).join('; ')}`
        + `${rows.length > DUPLICATES_NAMED ? ', and more' : ''} — change or remove all but one of each, then plan the upgrade again`),
      { class: 'constraint', retryable: false, collection: plan.table, index: declared, duplicates });
    }));
  };
  return inOrder(indexes.length, next);
}

/** How many duplicate documents a refused upgrade names. */
const DUPLICATES_NAMED = 20;

/**
 * The join tables of the model that exist without the index over their
 * second key column, which a table an earlier release created lacks: each
 * with the statement a fresh store creates the index by. A join table the
 * database does not hold has nothing to upgrade.
 * @param {any} connection
 * @param {any[]} plans - from `planJoinTable`, one per join table
 * @returns {any} value-or-promise of `{ table: string, index: string, sql: string }[]`
 */
function missingJoinIndexes(connection, plans) {
  const dialect = connection.dialect;
  return missingIndexes(connection, plans, (plan) => plan.expected.indexes
    .filter((/** @type {any} */ index) => index.legacyAbsent === true)
    .map((/** @type {any} */ index) => ({ table: plan.table, index: index.name, sql: dialect.ddl.createIndex({ ...index, table: plan.table }) })));
}

/**
 * The steps that drop the indexes beside a from-plan's `ordered` indexes that
 * key a number's double (`ddl.js` `orderIndexesOf`) where the declared index
 * they stand beside is dropped (`dies`) or the target plans none of that name;
 * a table an earlier release created may not hold one.
 * @param {any} dialect @param {string} table @param {any} fromPlan @param {any} toPlan
 * @param {(of: string) => boolean} dies - whether the link drops the declared index of that name
 * @returns {any[]}
 */
function orderIndexDrops(dialect, table, fromPlan, toPlan, dies) {
  const kept = new Set((toPlan.orderIndexes ?? []).map((/** @type {any} */ index) => index.name));
  return (fromPlan.orderIndexes ?? []).filter((/** @type {any} */ index) => !kept.has(index.name) || dies(index.of))
    .map((/** @type {any} */ index) => ({ kind: 'ddl', sql: kindIndexDropSql(dialect, index.name),
      note: `drop index '${index.name}' beside '${index.of}' on '${table}', which keys its number's double` }));
}

/**
 * The steps that create the indexes beside a target plan's declared indexes
 * that key a number's double (`doubleOrder`), with the declared index each
 * stands beside (`created`) and where the link declares it on an index it
 * keeps; one a table lacks beside an index both models declare it on is
 * `planColumnUpgrade`'s to add.
 * @param {any} dialect @param {string} table @param {any} fromPlan @param {any} toPlan @param {Set<string>} created
 * @returns {any[]}
 */
function orderIndexCreates(dialect, table, fromPlan, toPlan, created) {
  const held = new Set((fromPlan.orderIndexes ?? []).map((/** @type {any} */ index) => index.name));
  return (toPlan.orderIndexes ?? []).filter((/** @type {any} */ index) => created.has(index.of) || !held.has(index.name))
    .map((/** @type {any} */ index) => ({ kind: 'ddl', sql: orderIndexSql(dialect, table, index),
      note: `create index '${index.name}' beside '${index.of}' on '${table}', which keys its number's double` }));
}

/**
 * The indexes a fresh store creates beside a declared index over a member of
 * several kinds (`kindIndexes`) that a collection table lacks — one an
 * earlier release created, or one a link gave the kind without rebuilding
 * the index — each with the statement that creates it. A collection the
 * database does not hold has nothing to upgrade.
 * @param {any} connection
 * @param {any[]} plans - from `planCollection`, one per collection
 * @returns {any} value-or-promise of `{ table: string, index: string, sql: string, kind: string, of: string }[]`
 */
function missingKindIndexes(connection, plans) {
  const dialect = connection.dialect;
  return missingIndexes(connection, plans, (plan) => (plan.kindIndexes ?? []).map((/** @type {any} */ index) =>
    ({ table: plan.table, index: index.name, sql: kindIndexSql(dialect, plan.table, index), kind: index.kind, of: index.of })));
}

/**
 * The indexes a table the database holds keys otherwise than this release
 * creates them for its plan (`ddl.js` `ordersIndex`, `orderIndexesOf`): an
 * `ordered` index an earlier release created plain, or an index (a declared
 * one, or one beside it over a kind of its member or a number's double) an earlier release created
 * over a whole string this release keys by its prefix (`text-prefix.js`),
 * with the statements that drop it and create it again under its name, and an index beside
 * one over a number that keys its double that the table lacks, with the
 * statement that creates it. One catalog read per table that plans either.
 * A table the database does not hold has nothing to upgrade.
 * @param {any} connection
 * @param {any[]} plans - from `planCollection` or `planEntity`, one per table
 * @returns {any} value-or-promise of `{ table: string, index: string, drop?: string, sql: string, note: string }[]`
 */
function heldOrderSpellings(connection, plans) {
  const dialect = connection.dialect;
  /** @type {{ table: string, index: string, drop?: string, sql: string, note: string }[]} */
  const found = [];
  const next = (/** @type {number} */ i) => {
    const plan = plans[i];
    const declared = plan.expected.indexes.filter((/** @type {any} */ index) => index.ordered === true || index.prefixed !== undefined);
    const short = (plan.kindIndexes ?? []).filter((/** @type {any} */ index) => index.keys.some((/** @type {any} */ key) => key.prefixed === true));
    const beside = (plan.orderIndexes ?? []).filter((/** @type {any} */ index) => index.keys.some((/** @type {any} */ key) => key.prefixed === true));
    if (declared.length + short.length === 0 && (plan.orderIndexes ?? []).length === 0) return null;
    // an index that keys a prefix in this release, held over the whole string
    const whole = (/** @type {any} */ index) => {
      const planned = declared.includes(index) ? index.prefixed?.length ?? 0 : index.keys.filter((/** @type {any} */ key) => key.prefixed === true).length;
      return planned > 0 ? chain(prefixKeys(connection, index.name), (held) => held < planned) : false;
    };
    return chain(connection.prepare(dialect.introspect.tableExists()), (exists) =>
      chain(exists.get([plan.table]), (row) => (row === undefined ? null
        : chain(connection.prepare(dialect.introspect.indexes(plan.table)), (statement) =>
          chain(statement.all([]), (rows) => {
            const held = new Map(rows.map((/** @type {any} */ candidate) => [String(candidate.name), candidate]));
            const respelled = [...declared, ...short, ...beside].filter((index) => held.has(index.name));
            return chain(inOrder(respelled.length, (at) => chain(whole(respelled[at]), (long) => {
              const index = respelled[at];
              const plain = index.ordered === true && Number(held.get(index.name).plain) === 1;
              if (!long && !plain) return null;
              const how = [...(plain ? [`with each column NULLS FIRST${index.unique ? '' : ' and the row identity after them'}`] : []),
                ...(long ? [`over the first ${PREFIX_CHARACTERS} characters of each string the model does not bound`] : [])].join(', ');
              found.push({ table: plan.table, index: index.name,
                drop: declared.includes(index) ? dialect.ddl.dropIndex(index.name) : kindIndexDropSql(dialect, index.name),
                sql: short.includes(index) ? kindIndexSql(dialect, plan.table, index) : beside.includes(index) ? orderIndexSql(dialect, plan.table, index)
                  : dialect.ddl.createIndex({ ...index, table: plan.table }),
                note: `create the index '${index.name}' on '${plan.table}' again ${how}, as a fresh store creates it` });
              return null;
            })), () => {
              for (const index of plan.orderIndexes ?? []) {
                if (held.has(index.name)) continue;
                found.push({ table: plan.table, index: index.name, sql: orderIndexSql(dialect, plan.table, index),
                  note: `create the index '${index.name}' beside '${index.of}' on '${plan.table}', which keys its number's double, as a fresh store creates it` });
              }
              return null;
            });
          })))));
  };
  return chain(inOrder(plans.length, next), () => found);
}

/**
 * Of the indexes `wanted` names for each table, those a table the database
 * holds does not: one catalog read per table that wants any.
 * @template {{ index: string }} T
 * @param {any} connection
 * @param {any[]} plans - each with its `table`
 * @param {(plan: any) => T[]} wanted
 * @returns {any} value-or-promise of `T[]`
 */
function missingIndexes(connection, plans, wanted) {
  const dialect = connection.dialect;
  /** @type {T[]} */
  const missing = [];
  const next = (/** @type {number} */ i) => {
    const plan = plans[i];
    const indexes = wanted(plan);
    if (indexes.length === 0) return null;
    return chain(connection.prepare(dialect.introspect.tableExists()), (exists) =>
      chain(exists.get([plan.table]), (row) => (row === undefined ? null
        : chain(connection.prepare(dialect.introspect.indexes(plan.table)), (statement) =>
          chain(statement.all([]), (rows) => {
            const held = new Set(rows.map((/** @type {any} */ candidate) => String(candidate.name)));
            missing.push(...indexes.filter((index) => !held.has(index.index)));
            return null;
          })))));
  };
  return chain(inOrder(plans.length, next), () => missing);
}

/**
 * What each collection table holds where it is not what this release creates
 * for the model: a generated column in one of its member's types (`types`, by
 * the type word the table declares it in), a generated column or an
 * interval CHECK in the other spelling of a path the dialect guards, and a
 * column that holds its member as JSON in the read an earlier release
 * created, which keeps a JSON `null` as a value (`columns`, by the text it
 * holds, and `checks`) — read back through the dialect's exact read-back, so
 * a definition that is neither spelling is left to the open path, which
 * refuses it — and a unique index without some of the kind keys a fresh
 * store creates after its columns (`indexes`, by name the keys it holds, read
 * from its CREATE text), and the
 * columns a unique index keys a container by that it lacks (`containers`,
 * `ddl.js` `containerKeysOf`). A table that holds every definition as planned
 * has no entry.
 * @param {any} connection
 * @param {any[]} plans - from `planCollection`, one per collection
 * @returns {any} value-or-promise of `Map<string, { types: Map<string, string>, columns: Map<string, string>, checks: Set<string>, indexes: Map<string, string[]>, containers: Set<string> }>`
 */
function heldDefinitionsOf(connection, plans) {
  const dialect = connection.dialect;
  const readBack = dialect.capabilities.declaredSqlText === true ? undefined : dialect.readBack;
  /** @type {Map<string, { types: Map<string, string>, columns: Map<string, string>, checks: Set<string>, indexes: Map<string, string[]>, containers: Set<string> }>} */
  const held = new Map();
  const next = (/** @type {number} */ i) => {
    const plan = plans[i];
    const spelled = readBack === undefined ? [] : plan.generated.filter((column) => column.alternate !== undefined || column.earlierReads !== undefined);
    const checked = readBack === undefined ? [] : (plan.intervals ?? []).filter((interval) => interval.alternate !== undefined);
    const keyed = plan.expected.indexes.some((/** @type {any} */ index) => index.terms !== undefined);
    const containers = plan.containerKeys ?? [];
    if (!plan.generated.some((column) => column.legacyTypes !== undefined) && spelled.length === 0 && checked.length === 0 && !keyed
      && containers.length === 0)
      return null;
    const holding = { types: new Map(), columns: new Map(), checks: new Set(), indexes: new Map(), containers: new Set() };
    const record = () => (!keyed ? recorded()
      : chain(connection.prepare(dialect.introspect.declaredSql(plan.table)), (statement) => chain(statement.all([]), (objects) => {
        // as the plan of the table's own column types keys them (a column held in a type
        // is rebuilt with its indexes)
        holding.indexes = earlierIndexesHeld(dialect, holding.types.size > 0 ? plan.replan(holding.types) : plan, objects);
        return recorded();
      })));
    const recorded = () => {
      if (holding.types.size + holding.columns.size + holding.checks.size + holding.indexes.size + holding.containers.size > 0)
        held.set(plan.table, holding);
      return null;
    };
    return chain(connection.prepare(dialect.introspect.columns(plan.table)), (statement) =>
      chain(statement.all([]), (rows) => {
        holding.types = legacyColumnTypes(dialect, plan, rows);
        // a table without a column a unique index keys a container by: none of a table
        // that does not exist (no rows), which has nothing to upgrade
        if (rows.length > 0)
          for (const key of containers) if (!rows.some((row) => String(row.name) === key.column)) holding.containers.add(key.column);
        for (const column of spelled) {
          const row = rows.find((candidate) => String(candidate.name) === column.name);
          if (row === undefined || row.default_value === null || row.default_value === undefined) continue;
          const computes = String(row.default_value);
          if (readBack.expression(computes, columnExpression(dialect, column), readsConforming(row)) === null) continue;
          // the other spelling of the guard, or a read an earlier release created that keeps a JSON `null`
          for (const text of [column.alternate, ...(column.earlierReads ?? [])]) {
            if (text === undefined || readBack.expression(computes, text, readsConforming(row)) !== null) continue;
            holding.columns.set(column.name, text);
            break;
          }
        }
        if (checked.length === 0) return record();
        return chain(connection.prepare(dialect.introspect.checks(plan.table)), (checks) =>
          chain(checks.all([]), (checkRows) => {
            for (const interval of checked) {
              const row = checkRows.find((candidate) => String(candidate.name) === interval.constraint);
              if (row === undefined) continue;
              const guards = readIntervalGuards(String(row.expression ?? ''), dialect.intervalSpelling(readsConforming(row)));
              const guarded = interval.span.unpinned !== undefined;
              if (guards !== null && !(guards.size === 1 && guards.has(guarded))) holding.checks.add(interval.constraint);
            }
            return record();
          }));
      }));
  };
  return chain(inOrder(plans.length, next), () => held);
}

/**
 * The plan of a collection as its table holds it: the generated columns
 * {@link heldDefinitionsOf} read in one of their member's types keep that type,
 * a column or CHECK held in the other spelling carries that text (`holds`),
 * which {@link collectionSteps} compares exactly, an index held without
 * some of its kind keys has none (whichever it holds, {@link indexChanged}
 * reads a change), and
 * a container key column the table lacks is not planned, nor its triggers and
 * the indexes over it, which the link then creates.
 * @param {any} dialect
 * @param {any} plan @param {{ types: Map<string, string>, columns: Map<string, string>, checks: Set<string>, indexes: Map<string, string[]>, containers: Set<string> }} holding
 * @returns {any}
 */
function heldPlanOf(dialect, plan, holding) {
  const base = withoutContainerKeys(dialect, holding.types.size > 0 ? plan.replan(holding.types) : plan, holding.containers);
  return { ...base,
    expected: { ...base.expected, indexes: base.expected.indexes.map((/** @type {any} */ index) => {
      if (!holding.indexes.has(index.name)) return index;
      const { terms: _keys, ...termless } = index;
      return termless;
    }) },
    generated: base.generated.map((/** @type {any} */ column) => (holding.columns.has(column.name) ? { ...column, holds: holding.columns.get(column.name) } : column)),
    intervals: (base.intervals ?? []).map((/** @type {any} */ interval) => (holding.checks.has(interval.constraint) ? { ...interval, holds: interval.alternate } : interval)) };
}

/** Copy schema positions with the mapping vocabulary stripped: a pure
 * mapping change (an index, a column toggle) is not a DOCUMENT change
 * and demands no transform. Named maps and literal data keep their keys. */
function stripEntityVocabulary(node) {
  if (Array.isArray(node)) return node.map(stripEntityVocabulary);
  if (node === null || typeof node !== 'object') return node;
  /** @type {any} */
  const out = {};
  for (const key of Object.keys(node)) {
    if (key === 'x-entity' || key === 'x-rename') continue;
    const value = node[key];
    const position = schemaPosition(key);
    if (position === 2 && isJsonObject(value)) {
      const map = {};
      for (const name of Object.keys(value)) setObjectMember(map, name, stripEntityVocabulary(value[name]));
      setObjectMember(out, key, map);
    }
    else setObjectMember(out, key, position === 1 ? stripEntityVocabulary(value) : value);
  }
  return out;
}

/**
 * The rule programs a store-owned table keeps through a change: by name, each
 * whose every item (SQLite's trigger; PostgreSQL's function and trigger) is
 * planned with the same text on both sides.
 * @param {{ name: string, sql: string }[]} from @param {{ name: string, sql: string }[]} to
 * @returns {Set<string>}
 */
function keptPrograms(from, to) {
  /** @param {{ name: string, sql: string }[]} items */
  const texts = (items) => {
    /** @type {Map<string, string[]>} */
    const byName = new Map();
    for (const item of items) byName.set(item.name, [...(byName.get(item.name) ?? []), item.sql]);
    return byName;
  };
  const after = texts(to);
  return new Set([...texts(from)].filter(([name, sql]) => after.get(name)?.join('\u0000') === sql.join('\u0000')).map(([name]) => name));
}

/**
 * The steps that drop a table's rule programs but the kept ones, the last
 * installed first (a trigger before the function it calls).
 * @param {{ name: string, type: string, drop: string }[]} programs @param {Set<string>} kept @param {string} table
 */
const dropPrograms = (programs, kept, table) => [...programs].reverse().filter((item) => !kept.has(item.name))
  .map((item) => {
    const step = { kind: 'ddl', sql: item.drop, note: `drop the ${item.type} '${item.name}' of a rule on '${table}'` };
    // the program the step drops, which a replacement in place takes back out of the plan
    Object.defineProperty(step, 'program', { value: item.name });
    return /** @type {{ kind: string, sql: string, note: string, program: string }} */ (step);
  });

/**
 * The changed rule programs of a table that keeps its name and is not rebuilt
 * which {@link programSteps} replaces in one step, the trigger kept (on
 * PostgreSQL, a program whose function alone changed): each by its name, with
 * that step.
 * @param {any[]} from @param {any[]} to @param {Set<string>} kept @param {string} table
 * @returns {{ program: string, step: { kind: 'ddl', sql: string, note: string } }[]}
 */
function programsInPlace(from, to, kept, table) {
  const names = [...new Set(to.map((item) => item.name))].filter((name) => !kept.has(name));
  return names.flatMap((program) => {
    const replacing = programSteps(from.filter((item) => item.name === program), to.filter((item) => item.name === program),
      `replace the function of the rule program '${program}' on '${table}', its trigger kept`);
    return replacing.length === 1 && from.some((item) => item.name === program) ? [{ program, step: replacing[0] }] : [];
  });
}

/**
 * The kind a member is extracted from the document as when a column takes
 * it: the JSON string, boolean or number the column's type holds.
 * @param {string} storage - the column's schema type
 * @returns {'text' | 'number' | 'boolean'}
 */
const extractKind = (storage) => (storage === 'string' ? 'text' : storage === 'boolean' ? 'boolean' : 'number');

/**
 * A statement that fails, with `message`, when `source` yields a row and does
 * nothing when it yields none: the message cast to a number on PostgreSQL, and a
 * path SQLite cannot read as one, so each engine's own error carries the
 * sentence.
 * @param {any} dialect @param {string} name - the common table expression's name
 * @param {string} source - its query, selecting the offending rows (at most one)
 * @param {string} message - an SQL text expression
 * @returns {string}
 */
function failingStatement(dialect, name, source, message) {
  const q = dialect.quoteIdentifier;
  return `WITH ${q(name)} AS (${source}) SELECT ${dialect.typedExtract === true
    ? `(${message})::bigint` : `json_extract('{}', ${message})`} FROM ${q(name)}`;
}

/**
 * The steps that judge the rows a table already holds by each rule that
 * judges an insert and that the link gives the table or changes — every
 * check of `to` (`storedRows()`, the condition its insert program refuses a
 * row on, read from a stored row) whose text `from` does not hold; the caller
 * passes no `from` where the link rebuilds or transforms the table — as an
 * added unique index judges them: one statement per rule that fails, naming
 * the rule and the key of the first row that breaks it, so the step fails
 * (`JD0023`) and the link rolls back whole. They run in the link's
 * transaction after its transform steps ran and after the table's programs
 * are in place: on PostgreSQL a step first enables the insert program's
 * trigger, as it is, which takes the `SHARE ROW EXCLUSIVE` lock a
 * `CREATE TRIGGER` takes — readers go on — and holds the table's writers until
 * the link commits, where the program's function alone was replaced in place,
 * so no row another session commits after the check read the table escapes
 * both the check and the program.
 * @param {any} dialect @param {string} table @param {string[]} keys - the key columns
 * @param {any} from - the programs the table held (`[]` for none) @param {any} to - the programs it takes
 * @returns {{ kind: 'sql', sql: string, note: string }[]}
 */
function storedRowSteps(dialect, table, keys, from, to) {
  const held = new Map((from.storedRows?.() ?? []).map((/** @type {any} */ check) => [check.rule, check.when]));
  const judged = (to.storedRows?.() ?? []).filter((/** @type {any} */ check) => held.get(check.rule) !== check.when);
  if (judged.length === 0) return [];
  const q = dialect.quoteIdentifier, literal = dialect.stringLiteral, row = q(STORED_ROW);
  // SQLite spells a bad path's text back with its quotes doubled, so its names are quoted the other way
  const mark = dialect.name === 'postgres' ? "'" : '"';
  const key = keys.map((column) => `CAST(${row}.${q(column)} AS TEXT)`).join(` || ', ' || `);
  const checks = judged.map((/** @type {any} */ check) => ({ kind: /** @type {const} */ ('sql'),
    note: `check that no row '${table}' holds breaks the rule '${check.rule}'`,
    sql: failingStatement(dialect, '_jaren_stored_row',
      `SELECT ${key} AS ${q('key')} FROM ${q(table)} AS ${row} WHERE ${check.when} LIMIT 1`,
      `${literal(`the rule ${mark}${check.rule}${mark} of ${mark}${table}${mark} refuses the stored row whose key ${keys.join(', ')} is `)} || ${q('key')} || `
      + literal(': correct the stored rows first, or carry them into conformance with a transform step')) }));
  const trigger = to.find((/** @type {any} */ item) => item.type === 'trigger' && item.name.endsWith('_insert'));
  return dialect.name !== 'postgres' ? checks : [{ kind: /** @type {const} */ ('ddl'), sql: `ALTER TABLE ${q(table)} ENABLE TRIGGER ${q(trigger.name)}`,
    note: `hold the writers of '${table}' until the link commits (its insert program's trigger enabled, as it is), so the checks read every row` }, ...checks];
}

/**
 * The step that refuses a lift over a document member of another JSON type
 * than the column that takes it, before any row changes, on an engine that
 * types its extraction: such an engine reads the member as NULL, and a lift
 * that went on would leave the member in the document beside a column that
 * cannot hold it, where the store then fails every write of the row. The
 * refusal is the failing cast of a message that names the member and the type
 * found, as a STRICT column's own refusal is on SQLite (`JD0023`).
 * @param {any} dialect @param {string} table @param {string} member
 * @param {'text' | 'number' | 'boolean'} kind - what the column holds
 * @returns {any}
 */
function mistypedMemberStep(dialect, table, member, kind) {
  const q = dialect.quoteIdentifier, literal = dialect.stringLiteral;
  const found = dialect.jsonTypeName(q('doc'), dialect.jsonPathText([{ name: member }]));
  const held = kind === 'text' ? 'string' : kind;
  return { kind: 'sql', note: `check that no document of '${table}' holds '${member}' as another JSON type than its column`,
    sql: failingStatement(dialect, '_jaren_member',
      `SELECT ${found} AS ${q('found')} FROM ${q(table)} WHERE ${found} NOT IN ('null', ${literal(held)}) LIMIT 1`,
      `${literal(`the member '${member}' of '${table}' holds a JSON `)} || ${q('found')} || `
      + literal(`, where its column holds a JSON ${held}: correct the documents first`)) };
}

/**
 * The relational half of the diff (§9): entity add/drop/rename, the
 * additive and droppable column strategies with their data steps, the
 * rebuild for everything structural, the rules' programs, join tables, and
 * the stripped document-change rule.
 * @param {any} fromModel
 * @param {any} toModel
 * @param {any} dialect
 * @param {any[]} steps
 * @param {any} report
 * @param {any} [transform]
 * @param {Record<string, any>} [expressions] - the host's declared index
 *   functions, which an entity index over an expression calls
 * @returns {any[]} the steps that create the rule programs an existing table
 *   gains, for the caller to run after every other step (a program judges
 *   the writes after it, a transform's included)
 */
function planEntityChanges(fromModel, toModel, dialect, steps, report, transform = null, expressions = undefined) {
  /** @type {any[]} */
  const programs = [];
  const stepsStart = steps.length;
  const fromEntities = normalizeEntities(fromModel);
  const toEntities = normalizeEntities(toModel);
  if (fromEntities.size === 0 && toEntities.size === 0) return programs;
  const fromMapping = fromEntities.size > 0
    ? explainMapping(fromModel) : { entities: {}, joinTables: {} };
  const toMapping = toEntities.size > 0
    ? explainMapping(toModel) : { entities: {}, joinTables: {} };
  const q = dialect.quoteIdentifier;
  const pathText = (name) => dialect.jsonPathText([{ name }]);
  /** @param {string} docSql @param {string} name @param {string} [kind] */
  const docExtract = (docSql, name, kind = undefined) => dialect.jsonExtract(docSql, pathText(name), kind);
  const storageType = (storage) => dialect.typeFor(storage, 'generated');

  // ————— declared entity renames (join tables move with them) —————
  const renamedFrom = new Map();
  for (const name of toEntities.keys()) {
    const hint = toModel.entities[name]?.['x-rename'];
    if (hint === undefined) continue;
    if (!fromEntities.has(hint)) {
      if (fromEntities.has(name)) continue; // a satisfied hint (see the collections)
      throw new TypeError(
        `x-rename on entity '${name}' names '${hint}', which the from-model does not declare`);
    }
    if (fromEntities.has(name) || toEntities.has(hint)) {
      throw new TypeError(
        `x-rename on entity '${name}' collides — a rename consumes its source`);
    }
    renamedFrom.set(name, hint);
    report.renamed.push({ from: hint, to: name });
    // a rule program is named after its table: the old ones go before the rename
    steps.push(...dropPrograms(planEntity(hint, fromMapping.entities[hint], fromMapping, dialect, { expressions }).programs ?? [], new Set(), hint));
    steps.push({ kind: 'ddl', sql: dialect.ddl.renameTable(hint, name),
      note: `rename entity '${hint}' to '${name}'` });
  }
  const consumedOldEntities = new Set(renamedFrom.values());
  // the steps that give a key the allocation the target declares, or take it
  // away, go in after the entity renames and ahead of every other step: a
  // table this migration creates or rebuilds (a join table that follows a
  // renamed endpoint included) meets the converted key, whichever order the
  // model declares the entities in
  const allocation = [];
  const loopStart = steps.length;
  // a join table's endpoints come from the MAPPING, never from splitting
  // its name: an entity named with an underscore, or a `through` name,
  // does not split into its endpoints — and a split that guessed wrong
  // renamed the table to a name nothing declares, created the declared
  // one empty, and dropped the memberships as "destructive"
  const implicitJoinName = (join) => [join.left.entity, join.right.entity].sort().join('_');
  const renamedEntity = (entityName) => {
    for (const [to, from] of renamedFrom) if (from === entityName) return to;
    return entityName;
  };
  const renamedJoinName = (joinName) => {
    const join = fromMapping.joinTables[joinName];
    if (joinName !== implicitJoinName(join)) return joinName; // a `through` name stays
    return [renamedEntity(join.left.entity), renamedEntity(join.right.entity)].sort().join('_');
  };
  // the join table a relation continues in the target: the name it ends up
  // under, joining the same two entities (one name given to another edge is a
  // table that goes and one that is created)
  const endpoints = (join, entityName) => [entityName(join.left.entity), entityName(join.right.entity)].sort().join('\0');
  const continued = (joinName) => {
    const target = toMapping.joinTables[renamedJoinName(joinName)];
    return target !== undefined
      && endpoints(target, (name) => name) === endpoints(fromMapping.joinTables[joinName], renamedEntity) ? target : undefined;
  };
  // a relation that goes takes its join table first: the table references its
  // endpoints, and PostgreSQL will not drop or rebuild an entity under a table
  // that still references it. The table was never renamed with its endpoint:
  // it has the name it was created under
  for (const joinName of Object.keys(fromMapping.joinTables)) {
    if (continued(joinName) !== undefined) continue;
    report.destructive = true;
    steps.push({ kind: 'ddl', sql: dialect.ddl.dropTable(joinName),
      note: `DESTRUCTIVE: drop join table '${joinName}' and its memberships` });
  }
  /**
   * Replace a join table by one built from the target mapping: the target is
   * created (beside the old table when both keep one name), the memberships
   * copied, the old table dropped and the new one given its final name.
   * @param {string} oldName @param {string} finalName @param {any} target
   * @param {(toColumn: string) => string} sourceOf - the old table's column a target column copies from
   * @param {string} why
   */
  const rebuildJoin = (oldName, finalName, target, sourceOf, why) => {
    const q = dialect.quoteIdentifier;
    const targetOrder = [target.left.column, target.right.column];
    // a `through` name stays through the rename, so the rebuilt table is
    // built beside the old one and takes the name once the old one is gone
    const staged = finalName === oldName ? `${oldName}__rebuild` : finalName;
    // the table alone: its index is created last, under the final table's name
    steps.push({ kind: 'ddl', sql: planJoinTable(staged, target, toMapping, dialect, finalName).createSql[0],
      note: `rebuild join table '${oldName}' as '${finalName}' ${why}` });
    const indexes = () => {
      for (const sql of planJoinTable(finalName, target, toMapping, dialect).createSql.slice(1))
        steps.push({ kind: 'ddl', sql, note: `index the rebuilt join table '${finalName}'` });
    };
    steps.push({ kind: 'sql',
      sql: `INSERT INTO ${q(staged)} (${targetOrder.map(q).join(', ')}) `
        + `SELECT ${targetOrder.map((column) => q(sourceOf(column))).join(', ')} FROM ${q(oldName)}`,
      note: `copy the memberships of '${oldName}' into '${staged}'` });
    steps.push({ kind: 'ddl', sql: dialect.ddl.dropTable(oldName),
      note: `drop '${oldName}' — its memberships now live in '${staged}'` });
    if (staged === finalName) {
      indexes();
      return;
    }
    steps.push({ kind: 'ddl', sql: dialect.ddl.renameTable(staged, finalName), note: `rename '${staged}' to '${finalName}'` });
    // PostgreSQL named the key after the staged table; a create gives it `<table>_pkey`
    if (dialect.name === 'postgres') {
      steps.push({ kind: 'ddl',
        sql: `ALTER TABLE ${q(finalName)} RENAME CONSTRAINT ${q(postgresKeyName(staged, dialect.maxIdentifierBytes))} `
          + `TO ${q(postgresKeyName(finalName, dialect.maxIdentifierBytes))}`,
        note: `the primary key of '${finalName}' takes the name a create gives it` });
    }
    indexes();
  };
  /** The join tables renamed in place, which a rebuilding link must still rebuild, each with the
   * name its index over the second column was created under. @type {{ name: string, target: any, index: string }[]} */
  const renamedInPlace = [];
  /** The storage of the key each endpoint column of a continued join table
   * holds, before and after, by its target column; `null` where no endpoint's
   * key changes its storage. A retyped key retypes the column that references
   * it, which the join table is rebuilt for once every entity is (`retypedJoins`).
   * @param {any} join @param {any} target @param {(toColumn: string) => string} sourceOf
   * @returns {Map<string, { source: string, from: string, to: string }> | null} */
  const endpointStorages = (join, target, sourceOf) => {
    const keyStorage = (/** @type {any} */ mapping, /** @type {string} */ entity) =>
      mapping.entities[entity]?.columns.find((/** @type {any} */ column) => column.key)?.storage;
    const storages = new Map();
    for (const side of [target.left, target.right]) {
      const source = sourceOf(side.column);
      const fromSide = [join.left, join.right].find((candidate) => candidate.column === source);
      storages.set(side.column, { source, from: keyStorage(fromMapping, fromSide.entity), to: keyStorage(toMapping, side.entity) });
    }
    return [...storages.values()].some(({ from, to }) => from !== undefined && to !== undefined && from !== to) ? storages : null;
  };
  /** The join tables a retyped endpoint key rebuilds, under the name each has
   * once the entity renames are made. @type {{ name: string, target: any, storages: Map<string, any> }[]} */
  const retypedJoins = [];
  /** The continued join tables no rename and no retype touches, which an
   * endpoint key's allocation may still retype (`allocationMoved`). @type {{ name: string, target: any }[]} */
  const keptJoins = [];
  for (const [joinName, join] of Object.entries(fromMapping.joinTables)) {
    const target = continued(joinName);
    if (target === undefined || [join.left, join.right].some((side) => renamedEntity(side.entity) !== side.entity)) continue;
    const storages = endpointStorages(join, target, (toColumn) => toColumn);
    if (storages !== null) retypedJoins.push({ name: joinName, target, storages });
    else keptJoins.push({ name: joinName, target });
  }
  for (const [joinName, join] of Object.entries(fromMapping.joinTables)) {
    if (![join.left, join.right].some((side) => renamedEntity(side.entity) !== side.entity)) continue;
    const newJoin = renamedJoinName(joinName);
    const target = continued(joinName);
    if (target === undefined) continue; // the relation is gone: the drop above names it
    // the fresh build orders the endpoint columns by the SORTED entity
    // names, and a rename can flip that order — then the primary key's
    // column order would differ from a fresh build's and the shape
    // check would refuse the migrated database, so the table is rebuilt
    // in the target order with its rows copied; when the order holds,
    // renaming the table and the column is enough
    const renamedColumns = [join.left, join.right]
      .map((side) => ({ from: side.column, to: `${renamedEntity(side.entity)}_key` }));
    // a retyped endpoint key: the table takes its new name now and is rebuilt
    // once every entity is, its columns copied from their old names
    const storages = endpointStorages(join, target, (toColumn) => renamedColumns.find((column) => column.to === toColumn).from);
    if (storages !== null) {
      if (newJoin !== joinName) {
        steps.push({ kind: 'ddl', sql: dialect.ddl.renameTable(joinName, newJoin),
          note: `rename join table '${joinName}' with its endpoint` });
      }
      retypedJoins.push({ name: newJoin, target, storages });
      continue;
    }
    const targetOrder = [target.left.column, target.right.column];
    const sameOrder = renamedColumns.every((column, i) => column.to === targetOrder[i]);
    if (sameOrder) {
      if (newJoin !== joinName) {
        steps.push({ kind: 'ddl', sql: dialect.ddl.renameTable(joinName, newJoin),
          note: `rename join table '${joinName}' with its endpoint` });
      }
      for (const column of renamedColumns) {
        if (column.from === column.to) continue;
        steps.push({ kind: 'ddl', sql: dialect.ddl.renameColumn(newJoin, column.from, column.to),
          note: `rename the endpoint column '${column.from}' with its entity` });
      }
      renamedInPlace.push({ name: newJoin, target, index: joinIndexName(dialect, joinName, join.right.column) });
      continue;
    }
    rebuildJoin(joinName, newJoin, target, (toColumn) => renamedColumns.find((column) => column.to === toColumn).from,
      'in its endpoint order');
  }

  // the columns of the database that reference an entity's key as it stands
  // when the allocation steps run (the from-model's foreign keys under the
  // names the entity renames gave their tables, its join tables under the
  // names they still have): whatever a key's allocation changes the type of
  // must change with it, a table the migration drops later included
  const referencesTo = (fromName) => {
    const found = [];
    for (const [other, holder] of Object.entries(fromMapping.entities)) {
      for (const fk of holder.foreignKeys) {
        if (fk.references === fromName) found.push({ table: renamedEntity(other), column: fk.column });
      }
    }
    for (const [joinName, join] of Object.entries(fromMapping.joinTables)) {
      for (const side of [join.left, join.right]) {
        if (side.entity === fromName) found.push({ table: joinName, column: side.column });
      }
    }
    return found;
  };
  // the rule functions of tables whose columns change type, replaced as they
  // are: a session that ran one keeps it compiled against the old type, and
  // PostgreSQL refuses its next run ("type of parameter … does not match")
  // until the function is replaced. A renamed table has no program to
  // replace: its programs were dropped before the rename, and are created
  // again at the end under the new name
  const recompiled = (tables) => [...new Set(tables)].flatMap((table) => {
    if (fromMapping.entities[table] === undefined) return [];
    return (planEntity(table, fromMapping.entities[table], fromMapping, dialect, { expressions }).programs ?? [])
      .filter((item) => item.type === 'function')
      .map((item) => ({ kind: 'ddl', sql: item.sql.replace(/^CREATE FUNCTION /, 'CREATE OR REPLACE FUNCTION '),
        note: `compile the rule function '${item.name}' of '${table}' again against the converted columns` }));
  });

  // ————— per-entity strategies —————
  // an entity added after the entities it references: PostgreSQL has no forward references
  const targetOrder = creationOrder([...toEntities.keys()], (name) => toMapping.entities[name].foreignKeys.map((fk) => fk.references));
  /** The foreign keys that close a cycle, added once every table of the migration exists. */
  const keysAfter = [];
  /** The entities the link rebuilds, as the loop reaches them. @type {Set<string>} */
  const rebuiltSoFar = new Set();
  // where the engine's allocation is a column property, a single integer key
  // that gains or drops it changes type, and so does each column that
  // references it: converted in place with the key's own column, or, where
  // the key's table is rebuilt, rebuilt with it (`allocationSteps`)
  const keyAllocated = (/** @type {any} */ mapping, /** @type {string} */ entity) => {
    const key = mapping.entities[entity]?.columns.filter((/** @type {any} */ column) => column.key);
    return key?.length === 1 && key[0].storage === 'integer' && key[0].auto === true;
  };
  const allocationMoved = (/** @type {string} */ entity) => dialect.autoKeyType !== undefined && rebuiltSoFar.has(entity)
    && keyAllocated(fromMapping, renamedFrom.get(entity) ?? entity) !== keyAllocated(toMapping, entity);
  for (const name of targetOrder) {
    const toEntity = toEntities.get(name);
    const fromName = renamedFrom.get(name) ?? name;
    const fromEntity = fromEntities.get(fromName);
    const tm = toMapping.entities[name];

    if (fromEntity === undefined) {
      report.added.push(name);
      const added = planEntity(name, tm, toMapping, dialect, { deferCycles: true, expressions });
      for (const sql of added.createSql)
        steps.push({ kind: 'ddl', sql, note: `create entity '${name}'` });
      for (const sql of added.deferredForeignKeys ?? [])
        keysAfter.push({ kind: 'ddl', sql, note: `add the foreign key of entity '${name}' that closes a cycle` });
      continue;
    }
    const fm = fromMapping.entities[fromName];

    // the storage of the key a foreign key references is its column's, whether
    // the column is declared or inferred: a retyped key retypes the column
    const fkKey = (fk) => `${fk.column}|${fk.references}|${fk.referencesKey}|${fk.onDelete}|${fk.referencesType}`;
    const fromFks = new Set(fm.foreignKeys.map(fkKey));
    const toFks = new Set(tm.foreignKeys.map(fkKey));
    const fksEqual = fromFks.size === toFks.size
      && [...fromFks].every((key) => toFks.has(key));
    const columnFacts = (column) =>
      `${column.storage}|${column.source}|${JSON.stringify(column.check ?? null)}`;
    const fromColumns = new Map(fm.columns.map((column) => [column.name, column]));
    const toColumns = new Map(tm.columns.map((column) => [column.name, column]));
    const changedColumns = [...toColumns.keys()].filter((columnName) =>
      fromColumns.has(columnName)
      && columnFacts(fromColumns.get(columnName)) !== columnFacts(toColumns.get(columnName)));
    // a foreign key's column is the table's whether its property is declared
    // or inferred from the relation: declaring (or no longer declaring) the
    // `via` property adds and drops no column
    const heldBy = (/** @type {any} */ mapping) => new Set([...mapping.columns.map((/** @type {any} */ column) => column.name),
      ...mapping.foreignKeys.map((/** @type {any} */ fk) => fk.column)]);
    const fromHeld = heldBy(fm);
    const toHeld = heldBy(tm);
    const addedColumns = [...toColumns.keys()]
      .filter((columnName) => !fromHeld.has(columnName));
    const droppedColumns = [...fromColumns.keys()]
      .filter((columnName) => !toHeld.has(columnName));
    const keysEqual = JSON.stringify(fm.keys) === JSON.stringify(tm.keys);

    // a declared calendar member (`x-entity.temporal`) declared, dropped or
    // declared otherwise: its CHECK is added or dropped with its key
    // columns, which every engine does by rebuilding an entity's table
    const temporalFacts = (/** @type {any} */ mapping) => JSON.stringify((mapping.temporals ?? [])
      .map((/** @type {any} */ temporal) => [temporal.name, temporal.kind, temporal.policy ?? null]).sort());
    // a key this link rebuilds, whose allocation changes the type of the column that references it
    const referencesMoved = tm.foreignKeys.some((/** @type {any} */ fk) => fk.references !== name && allocationMoved(fk.references));
    const needsRebuild = !keysEqual || !fksEqual || changedColumns.length > 0
      || addedColumns.some((columnName) => toColumns.get(columnName).check !== undefined)
      || temporalFacts(fm) !== temporalFacts(tm) || referencesMoved;

    // a single key that gains or drops the database's allocation (an integer
    // declared `default: "auto"`, or retyped into one): where the engine's
    // allocation is a column property, the column changes with it
    const keyBefore = fm.columns.find((column) => column.key);
    const keyAfter = tm.columns.find((column) => column.key);
    const allocated = (column) => column.storage === 'integer' && column.auto === true;
    if (dialect.autoKeyType !== undefined && keysEqual && fm.keys.length === 1
      && keyBefore !== undefined && keyAfter !== undefined && allocated(keyBefore) !== allocated(keyAfter)) {
      const referencing = needsRebuild ? [] : referencesTo(fromName);
      allocation.push(...allocationSteps(dialect, name, keyAfter.name, allocated(keyAfter), referencing, needsRebuild,
        needsRebuild ? [] : recompiled([name, ...referencing.map((reference) => reference.table)])));
    }

    const fromPlan = planEntity(fromName, fm, fromMapping, dialect, { expressions });
    const toPlan = planEntity(name, tm, toMapping, dialect, { expressions });
    // the columns a rebuild would change that change in place instead: on an
    // engine that alters a column, for a table another table references,
    // which a rebuild could not drop (§10)
    const altered = needsRebuild && keysEqual && fksEqual && !referencesMoved && fromName === name && temporalFacts(fm) === temporalFacts(tm)
      && !addedColumns.some((columnName) => toColumns.get(columnName).check !== undefined)
      && (keyBefore === undefined || keyAfter === undefined || allocated(keyBefore) === allocated(keyAfter))
      && referencesTo(fromName).length > 0
      ? alteredInPlace(dialect, name, tm, fromColumns, toColumns, changedColumns, [fromPlan, toPlan]) : null;
    const rebuilt = needsRebuild && altered === null;
    if (rebuilt) rebuiltSoFar.add(name);
    // the rules' programs: one that changes, and all of a rebuilt table (whose
    // triggers its DROP takes, but not a PostgreSQL function), are dropped
    // before the table's own work and created again last of all, after the
    // migration's transform steps (`programs`); a renamed table's were
    // dropped before its rename. The rows the table holds are judged after
    // them (`storedRowSteps`)
    const kept = fromName !== name || needsRebuild ? new Set()
      : keptPrograms(fromPlan.programs ?? [], toPlan.programs ?? []);
    const dropping = fromName === name ? dropPrograms(fromPlan.programs ?? [], kept, name) : [];
    steps.push(...dropping);
    /** The steps that create each changed program, by its name. @type {Map<string, any[]>} */
    const creating = new Map();
    for (const item of toPlan.programs ?? []) {
      if (kept.has(item.name)) continue;
      const step = { kind: 'ddl', sql: item.sql, note: `create the ${item.type} '${item.name}' of a rule on '${name}'` };
      creating.set(item.name, [...(creating.get(item.name) ?? []), step]);
      programs.push(step);
    }
    // a changed program whose trigger stays as it is (on PostgreSQL, its function
    // alone changed) is replaced in place instead, as `planProgramUpgrade` replaces
    // one, which takes no ACCESS EXCLUSIVE lock — where the table's own work is
    // only its indexes, which write no row the program it held would judge
    const inPlace = dropping.length === 0 ? [] : programsInPlace(fromPlan.programs ?? [], toPlan.programs ?? [], kept, name);
    const workStart = steps.length;
    const allocationsBefore = allocation.length;

    if (rebuilt) {
      steps.push(...renderRebuild(name, fromName, fm, tm, toMapping, dialect, report, expressions));
    }
    else {
      if (altered !== null) {
        steps.push(...altered);
        // a rule function of a table that references this one, compiled against the old type
        if (changedColumns.some((columnName) => fromColumns.get(columnName).storage !== toColumns.get(columnName).storage))
          steps.push(...recompiled(referencesTo(fromName).map((reference) => reference.table).filter((table) => table !== name)));
      }
      // index diff first (a column cannot drop under a live index);
      // from-side index NAMES survive a rename with the OLD prefix
      const fromPlanIndexes = fromPlan.expected.indexes;
      const toPlanIndexes = toPlan.expected.indexes;
      const disturbed = new Set(droppedColumns);
      const toIndexByName = new Map(toPlanIndexes.map((index) => [index.name, index]));
      const fromIndexByName = new Map(fromPlanIndexes.map((index) => [index.name, index]));
      const indexDies = (index) => !toIndexByName.has(index.name)
        || indexChanged(index, toIndexByName.get(index.name))
        || [...index.columns, ...(index.reads ?? [])].some((column) => disturbed.has(column));
      for (const index of fromPlanIndexes) {
        if (indexDies(index)) {
          steps.push({ kind: 'ddl', sql: dialect.ddl.dropIndex(index.name),
            note: `drop index '${index.name}' on '${name}'` });
        }
      }
      steps.push(...orderIndexDrops(dialect, name, fromPlan, toPlan, (of) => indexDies(fromIndexByName.get(of))));
      // dropped columns: fold survivors back into the document first
      for (const columnName of droppedColumns) {
        const column = fromColumns.get(columnName);
        const property = toEntity.properties.get(columnName);
        const survives = property !== undefined && column.source !== 'epoch(document)';
        if (survives) {
          const fold = dialect.columnJson(q(columnName), column.storage);
          steps.push({ kind: 'sql',
            sql: `UPDATE ${q(name)} SET ${q('doc')} = `
              + `${dialect.jsonSet(q('doc'), pathText(columnName), fold)} `
              + `WHERE ${q(columnName)} IS NOT NULL`,
            note: `fold '${columnName}' back into the document before dropping its column` });
        }
        else if (property === undefined) {
          report.destructive = true;
        }
        steps.push({ kind: 'ddl', sql: dialect.ddl.dropColumn(name, columnName),
          note: property === undefined
            ? `DESTRUCTIVE: drop column '${columnName}' on '${name}' — the property is gone`
            : `drop column '${columnName}' on '${name}' (the value lives in the document now)` });
      }
      // added columns (free of an enum's CHECK by the rebuild rule; a number
      // column's own CHECK holds for the NULL it starts as and every number)
      for (const columnName of addedColumns) {
        const column = toColumns.get(columnName);
        const type = storageType(column.storage);
        steps.push({ kind: 'ddl',
          sql: dialect.ddl.addColumn({ table: name,
            column: { name: columnName, type, check: numberCheckOf(dialect, columnName, type) } }),
          note: `add column '${columnName}' on '${name}'` });
        // the VERSION token is engine-owned: a row whose token is NULL
        // never matches the token a save carries, so every update of an
        // already-stored row would refuse `JD2040` forever — re-reading
        // cannot help, because the re-read carries the NULL back. The
        // rows that existed before the token did start where an
        // insert starts it, at 0 (§9.6)
        if (columnName === tm.version) {
          steps.push({ kind: 'sql',
            sql: `UPDATE ${q(name)} SET ${q(columnName)} = 0 WHERE ${q(columnName)} IS NULL`,
            note: `start the version token '${columnName}' on '${name}' for the rows that predate it` });
        }
        const wasDocStored = fromEntity.properties.has(columnName);
        // the member is read as the JSON type its column holds, so an engine
        // that types its extraction hands the column a value of its own type
        // (and refuses first a member that is another: `mistypedMemberStep`)
        if (wasDocStored && column.source === 'epoch(document)') {
          steps.push({ kind: 'sql',
            sql: `UPDATE ${q(name)} SET ${q(columnName)} = `
              + `${dialect.epochFromRfc3339(docExtract(q('doc'), columnName, 'text'))} `
              + `WHERE ${docExtract(q('doc'), columnName, 'text')} IS NOT NULL`,
            note: `derive the epoch column from the document's '${columnName}' strings` });
        }
        else if (wasDocStored) {
          const kind = extractKind(column.storage);
          if (dialect.typedExtract === true) steps.push(mistypedMemberStep(dialect, name, columnName, kind));
          steps.push({ kind: 'sql',
            sql: `UPDATE ${q(name)} SET ${q(columnName)} = ${docExtract(q('doc'), columnName, kind)}, `
              + `${q('doc')} = ${dialect.jsonRemove(q('doc'), pathText(columnName))} `
              + `WHERE ${docExtract(q('doc'), columnName, kind)} IS NOT NULL`,
            note: `move '${columnName}' out of the document into its column` });
        }
      }
      /** The declared indexes this link creates. @type {Set<string>} */
      const createdIndexes = new Set();
      for (const index of toPlanIndexes) {
        const source = fromIndexByName.get(index.name);
        if (source === undefined || indexDies(source)) {
          createdIndexes.add(index.name);
          steps.push({ kind: 'ddl',
            sql: dialect.ddl.createIndex({ name: index.name, table: name,
              columns: index.columns, unique: index.unique, where: index.where, terms: index.terms, ordered: index.ordered, prefixed: index.prefixed }),
            note: `create index '${index.name}' on '${name}'` });
          steps.push(...naturalNameStep(toPlan, index.name, name));
        }
      }
      steps.push(...orderIndexCreates(dialect, name, fromPlan, toPlan, createdIndexes));
    }

    // the stripped document-change rule (§9)
    const fromDocument = stripEntityVocabulary(fromEntity.schema);
    const toDocument = stripEntityVocabulary(toEntity.schema);
    if (canonicalizeJson(fromDocument) !== canonicalizeJson(toDocument)) {
      report.schemaChanged.push(name);
      // an additive, optional-only change leaves every stored document
      // valid, so the plan applies unattended (the ADD COLUMN above is
      // the whole of it)
      if (isWidening(fromDocument, toDocument)) {
        report.widened.push(name);
      }
      else if (transform !== null && transform.covers(name)) {
        report.transformed.push(name);
        steps.push(...transform.place(name, []));
      }
      else {
        report.drafts.push(name);
        steps.push({
          kind: 'jslt', collection: name, stylesheet: [], draft: true,
          note: `the document schema of entity '${name}' changed; fill in the transform `
            + '(or delete this step if every stored document already validates) and remove "draft"',
        });
      }
    }
    if (inPlace.length > 0 && allocation.length === allocationsBefore && !report.schemaChanged.includes(name)
      && steps.slice(workStart).every((step) => step.kind === 'ddl' && /^(create|drop|name) index '/.test(step.note))) {
      for (const { program, step } of inPlace) {
        for (const drop of dropping) if (drop.program === program) steps.splice(steps.indexOf(drop), 1);
        for (const create of creating.get(program) ?? []) programs.splice(programs.indexOf(create), 1);
        programs.push(step);
      }
    }
    // the rules the rows it holds must keep: each insert rule the table gains
    // or changes judges them, once its programs are in place — every one where
    // the link rebuilds or transforms the table, whose rows it writes while
    // the programs are down
    const rewritten = needsRebuild || report.transformed.includes(name) || report.drafts.includes(name);
    programs.push(...storedRowSteps(dialect, name, tm.keys, rewritten ? [] : fromPlan.programs ?? [], toPlan.programs ?? []));
  }

  steps.splice(loopStart, 0, ...allocation);
  steps.push(...keysAfter);

  // ————— dropped entities, children before parents —————
  // foreign keys are enforced while a migration runs (node:sqlite has
  // them on by default), so a parent with RESTRICT children cannot go
  // first: the dropped set is ordered so that every entity referencing
  // another dropped entity is dropped before it
  const dropped = [...fromEntities.keys()]
    .filter((name) => !toEntities.has(name) && !consumedOldEntities.has(name));
  const droppedSet = new Set(dropped);
  const references = (name) => new Set(fromMapping.entities[name].foreignKeys
    .map((fk) => fk.references).filter((target) => droppedSet.has(target) && target !== name));
  const dropOrder = [];
  const placed = new Set();
  while (dropOrder.length < dropped.length) {
    // ready: every dropped entity that no other UNPLACED dropped entity references
    const ready = dropped.filter((name) => !placed.has(name)
      && !dropped.some((other) => !placed.has(other) && other !== name && references(other).has(name)));
    if (ready.length === 0) { dropOrder.push(...dropped.filter((name) => !placed.has(name))); break; }
    for (const name of ready) { placed.add(name); dropOrder.push(name); }
  }
  for (const name of dropOrder) {
    report.removed.push(name);
    report.destructive = true;
    // a table's triggers go with it; a PostgreSQL function does not
    steps.push(...dropPrograms(planEntity(name, fromMapping.entities[name], fromMapping, dialect, { expressions }).programs ?? [], new Set(), name));
    steps.push({ kind: 'ddl', sql: dialect.ddl.dropTable(name),
      note: `DESTRUCTIVE: drop entity '${name}' and every row in it` });
  }

  // a link that rebuilds a table runs under SQLite's `legacy_alter_table`,
  // where renaming a table leaves every other table's REFERENCES spelling the
  // old name: a join table renamed in place is rebuilt too, to name the
  // entity it references now
  if (dialect.capabilities.pragmas === true && steps.some((step) => step.kind === 'rebuild')) {
    for (const { name, target } of renamedInPlace)
      rebuildJoin(name, name, target, (toColumn) => toColumn, 'to reference its renamed endpoint');
  }
  else {
    // a join table renamed in place keeps its index over the second column
    // under the name it was created with, which names the table or the
    // column it had: the index is created again under the name a fresh
    // build gives it, and one an earlier release never created is created
    for (const { name, target, index } of renamedInPlace) {
      const plan = planJoinTable(name, target, toMapping, dialect);
      if (plan.expected.indexes.every((/** @type {any} */ planned) => planned.name === index)) continue;
      steps.push({ kind: 'ddl', sql: `DROP INDEX IF EXISTS ${q(index)}`,
        note: `drop the index '${index}' of the renamed join table '${name}', where it has one` });
      for (const sql of plan.createSql.slice(1))
        steps.push({ kind: 'ddl', sql, note: `index the renamed join table '${name}'` });
    }
  }

  // a join table whose endpoint key is retyped, rebuilt after every entity: its
  // references are judged once the key's table is rebuilt too
  for (const { name, target } of keptJoins) {
    if (![target.left, target.right].some((/** @type {any} */ side) => allocationMoved(side.entity))) continue;
    const storages = new Map([target.left, target.right].map((/** @type {any} */ side) => {
      const storage = toMapping.entities[side.entity].columns.find((/** @type {any} */ column) => column.key).storage;
      return [side.column, { source: side.column, from: storage, to: storage }];
    }));
    retypedJoins.push({ name, target, storages });
  }
  for (const { name, target, storages } of retypedJoins)
    steps.push(renderJoinRebuild(name, target, storages, toMapping, dialect));

  // ————— join tables —————
  const fromJoins = new Set(Object.keys(fromMapping.joinTables).filter((joinName) => continued(joinName) !== undefined).map(renamedJoinName));
  for (const joinName of Object.keys(toMapping.joinTables)) {
    if (fromJoins.has(joinName)) continue;
    for (const sql of planJoinTable(joinName, toMapping.joinTables[joinName],
      toMapping, dialect).createSql) {
      steps.push({ kind: 'ddl', sql, note: `create join table '${joinName}'` });
    }
  }

  // PostgreSQL drops no table another table's foreign key references: a
  // rebuild drops each such key first and adds it again once the table is
  // rebuilt, where the link does not rebuild the referencing table later
  // (whose own rebuild creates it, against the key's new type)
  if (dialect.name === 'postgres') {
    unreferencedRebuilds(dialect, steps.slice(stepsStart), (/** @type {string} */ table) => {
      // the keys that may stand in the database when the step runs: the
      // from-model's (under the names the entity renames gave their tables,
      // a join table under either name) and the target's
      const held = referencesTo(renamedFrom.get(table) ?? table);
      for (const [joinName, join] of Object.entries(fromMapping.joinTables)) {
        for (const side of [join.left, join.right])
          if (renamedEntity(side.entity) === table) held.push({ table: renamedJoinName(joinName), column: side.column });
      }
      /** The target's keys that reference `table` from a table the link does not create. @type {any[]} */
      const wanted = [];
      for (const [other, holder] of Object.entries(toMapping.entities)) {
        if (!fromEntities.has(renamedFrom.get(other) ?? other)) continue;
        for (const fk of holder.foreignKeys) {
          if (fk.references === table)
            wanted.push({ table: other, column: fk.column, references: { table, column: fk.referencesKey, onDelete: fk.onDelete } });
        }
      }
      for (const [joinName, join] of Object.entries(toMapping.joinTables)) {
        if (!fromJoins.has(joinName)) continue;
        for (const side of [join.left, join.right]) {
          if (side.entity === table)
            wanted.push({ table: joinName, column: side.column, references: { table, column: side.referencesKey, onDelete: 'cascade' } });
        }
      }
      return { held: [...held, ...wanted], wanted };
    });
  }
  return programs;
}

/**
 * Give each PostgreSQL rebuild step (§10) of `steps` the statements that let
 * it drop a table another table's foreign key references, which the server
 * refuses: after the lock, each such key is dropped (`unreference` blocks:
 * `held`, by its referencing column, whatever the engine named it); and once
 * the table is rebuilt each key the target declares (`wanted`) is added
 * again, which judges every row that references the table, unless a later
 * rebuild step of the link spells the referencing table anew and creates the
 * key itself. A key of the table to itself is among them: the temporary
 * table is created without it (`renderRebuild`), so that a retyped key is
 * referenced in its new type. The link is one transaction: a
 * reference the added key refuses rolls it back whole.
 * @param {any} dialect @param {any[]} steps
 * @param {(table: string) => { held: { table: string, column: string }[], wanted: any[] }} referencing
 */
function unreferencedRebuilds(dialect, steps, referencing) {
  const rebuilds = steps.filter((step) => step.kind === 'rebuild');
  rebuilds.forEach((step, at) => {
    const { held, wanted } = referencing(step.table);
    if (held.length === 0) return;
    const later = new Set(rebuilds.slice(at + 1).map((other) => other.table));
    const drops = [...new Map(held.map((key) => [`${key.table}\0${key.column}`, key])).values()]
      .map((key) => allocationBlock(dialect, 'unreference', key.table, key.column, step.table));
    step.create.splice(1, 0, ...drops);
    step.indexes.push(...wanted.filter((key) => !later.has(key.table)).map((key) => dialect.ddl.addForeignKey(key)));
  });
}

/**
 * The name PostgreSQL gives a primary key a CREATE leaves unnamed:
 * `<table>_pkey`, the table's name clipped at a character boundary so the
 * whole fits the dialect's identifier bound (`maxIdentifierBytes`), as
 * PostgreSQL's own naming clips it.
 * @param {string} table @param {number} limit - the identifier bound, in bytes
 * @returns {string}
 */
function postgresKeyName(table, limit) {
  return `${clipToBytes(table, limit - '_pkey'.length)}_pkey`;
}

/**
 * The first statement of a PostgreSQL rebuild: the old table locked against
 * writes for the rest of the link's transaction (reads go on until the old
 * table is dropped). Without it a write another session commits after the
 * copy read the table is dropped with the old table, and a key drawn from
 * the old sequence after the carry read it could be handed out again. A
 * waiting writer continues once the link commits, against the rebuilt
 * table: PostgreSQL resolves the name again when the lock it waited for
 * belongs to a table that is gone. The statement check admits exactly this
 * statement, as a rebuild step's first (`isRebuildLock`).
 * @param {any} dialect @param {string} table @returns {string}
 */
function rebuildLockSql(dialect, table) {
  return `LOCK TABLE ${dialect.quoteIdentifier(table)} IN SHARE ROW EXCLUSIVE MODE`;
}

/**
 * Whether `sql` is the lock a PostgreSQL rebuild step opens with
 * (`rebuildLockSql` of the step's own table), the one LOCK a migration
 * statement may be. @param {any} dialect @param {any} step @param {unknown} sql
 * @returns {boolean}
 */
function isRebuildLock(dialect, step, sql) {
  if (!dialect?.migration || typeof step?.table !== 'string') return false;
  try { return sql === rebuildLockSql(dialect, step.table); }
  catch { return false; }
}

/**
 * The expression that finds the sequence a column owns, at run time and
 * whatever the sequence is called (a renamed table keeps its sequence's old
 * name, a rebuilt table's is named after its temporary table): NULL where the
 * column owns none. The one spelling of the lookup every statement that
 * reads or moves a serial column's sequence uses.
 * @param {any} dialect @param {string} table @param {string} column @returns {string}
 */
function serialSequenceSql(dialect, table, column) {
  return `pg_catalog.pg_get_serial_sequence(${dialect.stringLiteral(dialect.quoteIdentifier(table))}, ${dialect.stringLiteral(column)})`;
}

/**
 * The statement, in a PostgreSQL rebuild's `create`, that carries a serial
 * column's allocation from the old table's sequence to the temporary
 * table's, while both exist. PostgreSQL reads a sequence's position only
 * from the sequence itself, by a name the plan cannot know (a renamed table
 * keeps its sequence's old name, an earlier rebuild left a temporary one),
 * and `pg_sequence_last_value` answers nothing for a sequence whose next
 * value was set rather than handed out. So the old sequence is asked:
 * `nextval` answers the value it would hand out next, and `setval(…, false)`
 * makes that value its next again, so it still hands out the same value
 * next, also when the step rolls back (a sequence change is never rolled
 * back). A column without a sequence answers NULL, and nothing is set.
 * @param {any} dialect @param {string} from - the old table @param {string} to - the temporary table
 * @param {string} column @returns {string}
 */
function carriedSequenceSql(dialect, from, to, column) {
  const q = dialect.quoteIdentifier;
  return `WITH ${q('_jaren_sequence')} AS (SELECT ${serialSequenceSql(dialect, from, column)} AS ${q('old')}) `
    + `SELECT pg_catalog.setval(${serialSequenceSql(dialect, to, column)}, pg_catalog.setval(${q('old')}, `
    + `pg_catalog.nextval(${q('old')}), false), false) FROM ${q('_jaren_sequence')}`;
}

/**
 * The statement, in a PostgreSQL rebuild's `indexes`, that leaves the
 * rebuilt table's serial column allocating the greatest of the value the
 * old table's sequence would have handed out next (carried into this one),
 * the highest copied value plus one, and 1: never a value the table already
 * handed out, never one it holds, and never below the sequence's minimum
 * (a table holding only keys at or below zero allocates 1 next).
 * @param {any} dialect @param {string} table @param {string} column @returns {string}
 */
export function advancedSequenceSql(dialect, table, column) {
  const q = dialect.quoteIdentifier;
  const sequence = serialSequenceSql(dialect, table, column);
  return `WITH ${q('_jaren_sequence')} AS (SELECT GREATEST(pg_catalog.nextval(${sequence}), `
    + `COALESCE(MAX(${q(column)}) + 1, 1), 1) AS ${q('next')} FROM ${q(table)}) `
    + `SELECT pg_catalog.setval(${sequence}, ${q('next')}, false) FROM ${q('_jaren_sequence')}`;
}

/**
 * A statement that fails, naming the key and the value, when a stored key of
 * `table` is not a whole number a bigint holds: the cast of its message to
 * `bigint` is the failure, so nothing a conversion would round is converted,
 * and the migration rolls back whole. No row, no failure.
 * @param {any} dialect @param {string} table @param {string} column @returns {string}
 */
function wholeKeySql(dialect, table, column) {
  const q = dialect.quoteIdentifier, literal = dialect.stringLiteral, key = q(column);
  // the key as the number it spells, whatever it is stored as (a key retyped into an integer may be text)
  const number = `${key}::numeric`;
  return failingStatement(dialect, '_jaren_key',
    `SELECT ${key} FROM ${q(table)} WHERE ${number} <> pg_catalog.trunc(${number}) `
    + `OR ${number} NOT BETWEEN -9223372036854775808 AND 9223372036854775807 ORDER BY ${number} LIMIT 1`,
    `${literal(`the key '${column}' of '${table}' holds `)} || ${key}::text || `
    + literal(', which is not a whole number a bigint holds'));
}

/**
 * The PL/pgSQL block of one allocation step, as one statement. Its first
 * line after `DO` names what it does and to which key (`["ensure", table,
 * column]`), so the statement check can admit exactly this text and no other
 * (`isAllocationBlock`): `lock` locks the key's table against every other
 * session, readers included; `ensure` gives the key a sequence it owns, unless
 * it owns one, and makes it the key's default, unless it is an identity;
 * `release` drops the sequence the key owns, unless it owns none. The last two
 * find the sequence at run time, whatever it is called. `uncheck` drops each
 * CHECK that reads the column alone, whatever the engine named it (a table
 * created by a rebuild names it after the temporary table): a column's own
 * CHECK that a change in place replaces. `guard`, over a key
 * or a column referencing one that became a `numeric` again, adds the CHECK
 * that refuses a NaN (`dialect.numberCheck`) unless the column holds it, as
 * a column created a `numeric` does and one created a `bigint` does not.
 * `unreference` drops each foreign key of the column alone that references
 * `referenced`, whatever the engine named it: a referencing table's key that
 * a rebuild of the referenced table could not drop past, added again or
 * created by the referencing table's own rebuild (`unreferencedRebuilds`).
 * @param {any} dialect @param {'lock' | 'ensure' | 'release' | 'guard' | 'uncheck' | 'unreference'} action @param {string} table @param {string} column
 * @param {string} [referenced] - the table an `unreference` block's foreign keys reference
 * @returns {string}
 */
function allocationBlock(dialect, action, table, column, referenced) {
  const q = dialect.quoteIdentifier, literal = dialect.stringLiteral;
  const owned = serialSequenceSql(dialect, table, column);
  const qualified = `${q(table)}.${q(column)}`;
  const body = {
    lock: ['BEGIN', `  LOCK TABLE ${q(table)} IN ACCESS EXCLUSIVE MODE;`, 'END;'],
    release: ['DECLARE', `  seq text := ${owned};`, 'BEGIN', '  IF seq IS NOT NULL THEN',
      `    EXECUTE ${literal('DROP SEQUENCE ')} || seq;`, '  END IF;', 'END;'],
    ensure: ['DECLARE', `  seq text := ${owned};`, `  base text := ${literal(`${table}_${column}_seq`)};`,
      '  name text := base;', '  n integer := 0;',
      // an identity column allocates by itself, and takes no default over it
      `  ident text := coalesce((SELECT attidentity::text FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass(${literal(q(table))}) AND attname = ${literal(column)}), '');`,
      'BEGIN', '  IF seq IS NULL THEN',
      // the name a serial column would have taken, the next free one where it is held
      // (bounded: a name the server clips is held at every number, and the create then says so)
      '    WHILE n < 1000 AND pg_catalog.to_regclass(pg_catalog.quote_ident(name)) IS NOT NULL LOOP',
      '      n := n + 1;', '      name := base || n;', '    END LOOP;',
      `    EXECUTE ${literal('CREATE SEQUENCE ')} || pg_catalog.quote_ident(name) || ${literal(` AS bigint OWNED BY ${qualified}`)};`,
      `    seq := ${owned};`, '  END IF;', "  IF ident = '' THEN",
      `    EXECUTE ${literal(`ALTER TABLE ${q(table)} ALTER COLUMN ${q(column)} SET DEFAULT nextval(`)} || pg_catalog.quote_literal(seq) || ${literal('::regclass)')};`,
      '  END IF;', 'END;'],
    guard: ['BEGIN', '  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = '
      + `pg_catalog.to_regclass(${literal(q(table))}) AND contype = 'c' AND convalidated `
      + `AND pg_catalog.pg_get_expr(conbin, conrelid) = ${literal('(')} || pg_catalog.quote_ident(${literal(column)}) `
      + `|| ${literal(" <> 'NaN'::numeric)")}) THEN`,
    `    ALTER TABLE ${q(table)} ADD CHECK (${dialect.numberCheck(q(column))});`, '  END IF;', 'END;'],
    uncheck: ['DECLARE', '  k record;', 'BEGIN',
      '  FOR k IN SELECT c.conname FROM pg_catalog.pg_constraint c WHERE c.conrelid = '
      + `pg_catalog.to_regclass(${literal(q(table))}) AND c.contype = 'c' AND c.conkey = ARRAY[(SELECT a.attnum `
      + `FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = ${literal(column)})] LOOP`,
      `    EXECUTE ${literal(`ALTER TABLE ${q(table)} DROP CONSTRAINT `)} || pg_catalog.quote_ident(k.conname);`,
      '  END LOOP;', 'END;'],
    unreference: ['DECLARE', '  k record;', 'BEGIN',
      '  FOR k IN SELECT c.conname FROM pg_catalog.pg_constraint c WHERE c.conrelid = '
      + `pg_catalog.to_regclass(${literal(q(table))}) AND c.contype = 'f' AND c.confrelid = pg_catalog.to_regclass(${literal(q(String(referenced)))}) `
      + 'AND c.conkey = ARRAY[(SELECT a.attnum '
      + `FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = ${literal(column)})] LOOP`,
      `    EXECUTE ${literal(`ALTER TABLE ${q(table)} DROP CONSTRAINT `)} || pg_catalog.quote_ident(k.conname);`,
      '  END LOOP;', 'END;'],
  }[action];
  let tag = '$jaren_allocation$';
  for (let i = 1; body.some((line) => line.includes(tag)); i++) tag = `$jaren_allocation_${i}$`;
  const named = action === 'unreference' ? [action, table, column, referenced] : [action, table, column];
  return `DO ${tag}\n-- ${JSON.stringify(named)}\n${body.join('\n')}\n${tag}`;
}

/**
 * What an allocation block's first line names: its action, table and key, or
 * `null` for any other statement.
 * @param {unknown} sql @returns {[any, string, string, string?] | null}
 */
function allocationBlockOf(sql) {
  const header = typeof sql === 'string' ? /^DO \$[A-Za-z_0-9]*\$\n-- (\[[^\n]*\])\n/.exec(sql) : null;
  if (header === null) return null;
  try {
    const [action, table, column, referenced] = JSON.parse(header[1]);
    if (typeof table !== 'string' || typeof column !== 'string') return null;
    if (action === 'unreference') return typeof referenced === 'string' ? [action, table, column, referenced] : null;
    return ['lock', 'ensure', 'release', 'guard', 'uncheck'].includes(action) ? [action, table, column] : null;
  }
  catch { return null; }
}

/**
 * Whether `sql` is exactly an allocation block the planner renders
 * (`allocationBlock`): the one `DO` a PostgreSQL migration statement may be,
 * admitted only by being byte for byte what the planner writes for the key
 * it names, as a rebuild's lock is (`isRebuildLock`).
 * @param {any} dialect @param {unknown} sql @returns {boolean}
 */
function isAllocationBlock(dialect, sql) {
  const named = allocationBlockOf(sql);
  return named !== null && sql === allocationBlock(dialect, ...named);
}

/**
 * The steps that give an entity's single integer key the allocation its model
 * now declares, or take it away, where the engine's allocation is a column
 * property (`autoKeyType`: PostgreSQL's `bigserial`, a `bigint` that its own
 * sequence feeds, against the `numeric` of a key the caller supplies).
 * PostgreSQL implements a reference to a key from a column of the same type or
 * a `bigint` column against a `numeric` key, never a `numeric` column against
 * a `bigint` key, so the type changes run in the one order that never meets
 * the second: gaining, the key's table is locked first, a check that no stored
 * key is a number the conversion would round runs under that lock, then every
 * referencing column and then the key become `bigint`; dropping, the key
 * (its identity and default removed) and then every referencing column become
 * `numeric`. Each column holding the key keeps the CHECKs a fresh store gives
 * it in its type: gaining, its key CHECK (`ddl.js` `keyCheckOf`, by its name
 * `keyCheckName`) is dropped, which no `bigint` takes; dropping, the column
 * gets the CHECK that refuses a NaN unless it holds one, and its key CHECK
 * is dropped by that name and added again — the server's rewrite of one kept
 * through the `bigint` holds no digits to the double's — so that no `numeric`
 * key is left without it. A `bigint` holds only integers, so neither CHECK
 * can refuse a stored row. A column that already has what the step gives it, an identity
 * that allocates already, or an edit that finds no sequence to drop, is left
 * as it is. A table the same edit rebuilds takes its sequence and its CHECKs
 * from the rebuild, and is only locked and checked.
 * @param {any} dialect @param {string} table @param {string} column - the key
 * @param {boolean} gain - whether the key gains allocation (else it drops it)
 * @param {{ table: string, column: string }[]} referencing - the columns that reference the key
 * @param {boolean} rebuilt - whether the same edit rebuilds the key's table
 * @param {any[]} recompile - the steps that replace the rule functions of the tables whose columns change type
 * @returns {any[]}
 */
function allocationSteps(dialect, table, column, gain, referencing, rebuilt, recompile) {
  const q = dialect.quoteIdentifier;
  const allocated = dialect.comparableColumnType(dialect.autoKeyType).toLowerCase();
  const stored = dialect.typeFor('integer', 'generated');
  const alter = (/** @type {string} */ holder, /** @type {string} */ name, /** @type {string} */ type, /** @type {string} */ note) =>
    ({ kind: 'ddl', sql: `ALTER TABLE ${q(holder)} ALTER COLUMN ${q(name)} TYPE ${type}`, note });
  const key = `the key '${column}' of '${table}'`;
  const references = (/** @type {string} */ type) => referencing.map((reference) => alter(reference.table, reference.column, type,
    `convert '${reference.table}'.'${reference.column}', which references ${key}, to ${type}`));
  // each column holding the key, and its key CHECK (`ddl.js` `keyCheckOf`) by the name a fresh store gives it
  const holders = [...referencing, { table, column }].map((holder) => ({ ...holder, check: keyCheckName(dialect, holder.table, holder.column) }));
  /** @param {{ table: string, column: string, check: string }} holder @param {string} note */
  const dropKeyCheck = (holder, note) => ({ kind: 'ddl', sql: `ALTER TABLE ${q(holder.table)} DROP CONSTRAINT IF EXISTS ${q(holder.check)}`, note });
  const unchecked = holders.map((holder) => dropKeyCheck(holder, `drop the key CHECK of '${holder.table}'.'${holder.column}', which a bigint does not take`));
  const checked = holders.flatMap((holder) => [
    { kind: 'ddl', sql: allocationBlock(dialect, 'guard', holder.table, holder.column),
      note: `refuse a NaN in '${holder.table}'.'${holder.column}', unless the column does, as a fresh store creates it` },
    dropKeyCheck(holder, `drop the key CHECK of '${holder.table}'.'${holder.column}' the bigint kept, which no longer holds it to the digits of a double`),
    { kind: 'ddl', sql: dialect.ddl.addCheck({ table: holder.table, name: holder.check, sql: dialect.keyCheck(q(holder.column)) }),
      note: `hold '${holder.table}'.'${holder.column}' to the digits of a double, as a fresh store creates it` }]);
  if (gain) {
    // the key's table is locked first, readers included: the check and the conversions then see the same keys
    // (a session cannot commit a fractional one between them), and a session that wrote the key's table before
    // the migration began finishes its work on the tables that reference it before any of them is touched
    return [{ kind: 'ddl', sql: allocationBlock(dialect, 'lock', table, column), note: `lock '${table}' against every other session while its keys are checked and converted` },
      { kind: 'sql', sql: wholeKeySql(dialect, table, column), note: `check that every stored value of ${key} is a whole number a bigint holds` },
      ...(rebuilt ? [] : [...unchecked, ...references(allocated), alter(table, column, allocated, `convert ${key} to ${allocated}`),
        { kind: 'ddl', sql: allocationBlock(dialect, 'ensure', table, column), note: `give ${key} a sequence it owns and make it the default` },
        { kind: 'sql', sql: advancedSequenceSql(dialect, table, column), note: `continue the sequence of ${key} past the highest stored key` },
        ...recompile])];
  }
  return rebuilt ? [] : [
    { kind: 'ddl', sql: `ALTER TABLE ${q(table)} ALTER COLUMN ${q(column)} DROP IDENTITY IF EXISTS`, note: `remove the identity of ${key}, if it is one` },
    { kind: 'ddl', sql: `ALTER TABLE ${q(table)} ALTER COLUMN ${q(column)} DROP DEFAULT`, note: `remove the default of ${key}` },
    alter(table, column, stored, `convert ${key} to ${stored}`), ...references(stored),
    { kind: 'ddl', sql: allocationBlock(dialect, 'release', table, column), note: `drop the sequence ${key} owned` },
    ...checked, ...recompile];
}

/** A rebuilt table's primary key, with its schema, when it is not yet under
 * the name `$2` and no relation of its schema, nor a constraint of its own
 * table, holds that name. */
const REBUILT_KEY_SQL = 'SELECT n.nspname AS "schema", i.relname AS "key" FROM pg_catalog.pg_index x '
  + 'JOIN pg_catalog.pg_class t ON t.oid = x.indrelid JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid '
  + 'JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace '
  + 'WHERE x.indrelid = pg_catalog.to_regclass($1) AND x.indisprimary AND i.relname <> $2 '
  + 'AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace = t.relnamespace AND c.relname = $2) '
  + 'AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = t.oid AND k.conname = $2)';

/**
 * The last part of a PostgreSQL rebuild, the runner's: the primary key takes
 * the name a create gives it, `<table>_pkey`, where no other relation holds
 * that name. PostgreSQL named it after the temporary table
 * (`<table>__rebuild_pkey`, with a number appended where that name was
 * taken), and no statement renames only to a free name, so the runner looks
 * the names up. Where `<table>_pkey` is held — by the key of a table renamed
 * away from this name, say — the key keeps its name, which the duplicate-key
 * classification also reads as this table's.
 * @param {any} connection @param {string} table @returns {any} value-or-promise
 */
function nameRebuiltKey(connection, table) {
  const q = connection.dialect.quoteIdentifier;
  const natural = postgresKeyName(table, connection.dialect.maxIdentifierBytes);
  return chain(useStatementOnce(connection, REBUILT_KEY_SQL, (statement) => statement.all([q(table), natural])),
    (/** @type {any[]} */ rows) => (rows.length === 0 ? null
      : connection.exec(`ALTER INDEX ${q(String(rows[0].schema))}.${q(String(rows[0].key))} RENAME TO ${q(natural)}`)));
}

/** Precisions 1 to 17 with each engine's format for that many significant
 * digits, in exponent notation: the shortest that reads back as the stored
 * double is the digits JavaScript's `String()` writes. */
const PRECISIONS = Object.freeze({
  sqlite: `(VALUES ${Array.from({ length: 17 }, (_, at) => `(${at + 1}, '%!.${at}e')`).join(', ')})`,
  postgres: `(VALUES ${Array.from({ length: 17 }, (_, at) => `(${at + 1}, '9${at === 0 ? '' : `.${'9'.repeat(at)}`}EEEE')`).join(', ')})`,
});

/**
 * The text a stored number reads as when the engine's `String()` spells the
 * double it reads: the shortest digits that read back as that double, written
 * out in full from 1e-6 up to below 1e21 and with an exponent outside it
 * (`5`, `0.1`, `1e+21`, `1e-7`, `5e-324`); zero, negative zero included, is
 * `0`. The digits are the fewest, of 1 to 17, that cast back to the same
 * double, rounded by the engine's own formatter or the next number of as many
 * digits on either side: SQLite rounds the double itself, and its last of 16 or
 * 17 digits can differ from `String()`'s (the text still reads back as the
 * double); PostgreSQL rounds the decimal its numeric column holds, which is the
 * shortest spelling wherever the store wrote the number. PostgreSQL's numeric
 * also holds what a double does not: `NaN` and the infinities spell as
 * themselves, a value beyond the double range as `Infinity`, and one so small
 * that it reads as zero as `0`. SQLite's infinities spell as JavaScript's.
 * @param {any} dialect @param {string} ref - the quoted column
 * @param {boolean} [argument] - whether `ref` is a function's argument, whose value PostgreSQL 18 plans the
 *   function's body with: the cast below refuses a number past the double range, and the plan drops it only where
 *   a condition it may work out itself answers before it, so the range is told by comparisons. A rebuild's copy keeps
 *   its text, which a link an earlier release planned holds
 * @returns {string}
 */
function numberTextSql(dialect, ref, argument = false) {
  const postgres = dialect.name === 'postgres';
  const q = dialect.quoteIdentifier;
  const [abs, substr, at, length, rtrim, replace] = postgres
    ? ['pg_catalog.abs', 'pg_catalog.substr', 'pg_catalog.strpos', 'pg_catalog.length', 'pg_catalog.rtrim', 'pg_catalog.replace']
    : ['abs', 'substr', 'instr', 'length', 'rtrim', 'replace'];
  const [a, p, s, m, e, d, n, k, c, o] = ['a', 'p', 's', 'm', 'e', 'd', 'n', 'k', 'c', 'o'].map((name) => q(`_jaren_${name}`));
  const zeros = `'${'0'.repeat(20)}'`;
  /** @param {string} format - the engine's format, a literal or a column */
  const formattedBy = (format) => (postgres ? `pg_catalog.btrim(pg_catalog.to_char(${a}, ${format}))` : `printf(${format}, ${a})`);
  // the column is read once, in a select of its own, so that no name of the
  // derived tables below can stand for it
  const target = `(SELECT ${abs}(${ref}) AS ${a}) AS ${q('_jaren_target')}`;
  /** A text that spells a number in full, `s`, reads back as the double the store reads. @param {string} text */
  const readsBack = (text) => (postgres
    // a rounding can leave the double range, which PostgreSQL's cast refuses rather than reads
    ? `CASE WHEN pg_catalog.pg_input_is_valid(${text}, 'double precision') `
      + `THEN CAST(${text} AS double precision) = CAST(${a} AS double precision) ELSE false END`
    : `CAST(${text} AS REAL) = ${a}`);
  /** The engine's rounding `s` taken apart: the value is 0.<d> times ten to the n; a formatter that
   * carries a rounding into a new digit writes it before the point (`10.0e+00`). @param {string} formatted */
  const rounded = (formatted) => `SELECT ${s}, ${p}, ${a}, ${rtrim}(${replace}(${m}, '.', ''), '0') AS ${d}, `
    + `${e} + CASE ${at}(${m}, '.') WHEN 0 THEN ${length}(${m}) ELSE ${at}(${m}, '.') - 1 END AS ${n} `
    + `FROM (SELECT ${s}, ${p}, ${a}, ${substr}(${s}, 1, ${at}(${s}, 'e') - 1) AS ${m}, `
    + `CAST(${substr}(${s}, ${at}(${s}, 'e') + 1) AS INTEGER) AS ${e} FROM (${formatted}) AS ${q('_jaren_formatted')}) AS ${q('_jaren_parts')}`;
  // a normal double whose rounding to 15 digits reads back has no other spelling
  // of 15 digits or fewer, so those digits are its shortest: most numbers stop here
  const fifteen = `SELECT ${d}, ${n} FROM (${rounded(`SELECT ${formattedBy(postgres ? `'9.${'9'.repeat(14)}EEEE'` : "'%!.14e'")} AS ${s}, 15 AS ${p}, ${a} FROM ${target}`)}) `
    + `AS ${q('_jaren_rounded')} WHERE ${a} >= 2.2250738585072014e-308 AND ${readsBack(s)}`;
  // otherwise the first precision of 1 to 17 one of three candidates reads back
  // at: the engine's rounding and its two neighbours, each an integer of p
  // digits times ten to the e. Next to a power of two the double reads back
  // from a wider interval above it than below, so the nearest rounding can
  // miss where the one on the other side reads back
  const candidates = `SELECT ${p}, ${a}, column1 AS ${o}, CAST(CAST(${substr}(${d} || ${zeros}, 1, ${p}) AS BIGINT) + column1 AS TEXT) AS ${c}, `
    + `${n} - ${p} AS ${e} FROM (${rounded(`SELECT ${formattedBy('column2')} AS ${s}, column1 AS ${p}, ${a} FROM ${target}, `
      + `${postgres ? PRECISIONS.postgres : PRECISIONS.sqlite} AS ${q('_jaren_precision')}`)}) AS ${q('_jaren_rounded')}, `
    + `(VALUES (0), (1), (-1)) AS ${q('_jaren_offset')}`;
  const searched = `SELECT ${rtrim}(${c}, '0') AS ${d}, ${e} + ${length}(${c}) AS ${n} FROM (${candidates}) AS ${q('_jaren_candidate')} `
    + `WHERE ${readsBack(`${c} || 'e' || CAST(${e} AS TEXT)`)} ORDER BY ${p}, ${o} * ${o}, ${o} LIMIT 1`;
  const shortest = `SELECT ${d}, ${n} FROM (${fifteen}) AS ${q('_jaren_fifteen')} UNION ALL `
    + `SELECT ${d}, ${n} FROM (${searched}) AS ${q('_jaren_searched')} LIMIT 1`;
  const spelled = `SELECT CASE WHEN ${n} >= ${k} AND ${n} <= 21 THEN ${d} || ${substr}(${zeros}, 1, ${n} - ${k}) `
    + `WHEN ${n} > 0 AND ${n} <= 21 THEN ${substr}(${d}, 1, ${n}) || '.' || ${substr}(${d}, ${n} + 1) `
    + `WHEN ${n} > -6 AND ${n} <= 0 THEN '0.' || ${substr}(${zeros}, 1, -${n}) || ${d} `
    + `ELSE ${substr}(${d}, 1, 1) || CASE WHEN ${k} = 1 THEN '' ELSE '.' || ${substr}(${d}, 2) END `
    + `|| 'e' || CASE WHEN ${n} > 0 THEN '+' ELSE '-' END || CAST(${abs}(${n} - 1) AS TEXT) END `
    + `FROM (SELECT ${d}, ${length}(${d}) AS ${k}, ${n} FROM (${shortest}) AS ${q('_jaren_shortest')}) AS ${q('_jaren_digits')}`;
  const outside = postgres
    ? `WHEN ${ref} IN ('NaN', 'Infinity', '-Infinity') THEN CAST(${ref} AS TEXT) `
      + (argument ? `WHEN ${abs}(${ref}) >= ${decimalEdge(Infinity, 'low')} OR ${abs}(${ref}) <= ${decimalEdge(0, 'high')} `
        : `WHEN NOT pg_catalog.pg_input_is_valid(CAST(${ref} AS TEXT), 'double precision') `)
      + `THEN CASE WHEN ${abs}(${ref}) < 1 THEN '0' WHEN ${ref} < 0 THEN '-Infinity' ELSE 'Infinity' END `
    : `WHEN ${ref} = 9e999 THEN 'Infinity' WHEN ${ref} = -9e999 THEN '-Infinity' `;
  return `CASE WHEN ${ref} IS NULL THEN NULL ${outside}WHEN ${ref} = 0 THEN '0' `
    + `ELSE CASE WHEN ${ref} < 0 THEN '-' ELSE '' END || (${spelled}) END`;
}

/** The characters JavaScript's `Number()` trims around the number a text
 * spells, by code point: the ASCII blanks both engines' casts skip too, and the
 * others (a no-break space, U+FEFF, U+3000, ...), which neither cast skips. */
const NUMBER_BLANKS = Object.freeze([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);

/** The storages a text is read into as the number it spells. */
const NUMBER_STORAGES = new Set(['number', 'integer', 'boolean']);

/**
 * A text column read as the text `Number()` reads a number from: without the
 * blanks it trims at either end ({@link NUMBER_BLANKS}). A text that is blank
 * once they are gone is the empty text, which the retype check refuses though
 * `Number()` reads it as `0` (and SQLite's cast as `0.0`): no writer meant a
 * number by it.
 * @param {any} dialect @param {string} ref - the quoted column
 * @returns {string}
 */
function numberTextOf(dialect, ref) {
  return dialect.name === 'postgres'
    ? `pg_catalog.btrim(${ref}, ${NUMBER_BLANKS.map((code) => `pg_catalog.chr(${code})`).join(' || ')})`
    : `trim(${ref}, char(${NUMBER_BLANKS.join(', ')}))`;
}

/**
 * The copy of a column whose type a rebuild changes: its cast, except into
 * text, where a value is spelled as the engine's `String()` spells what the
 * store reads — a number as {@link numberTextSql} does, a boolean as `true` or
 * `false`. An integer keeps its digits (SQLite's 64-bit integer, PostgreSQL's
 * numeric below 1e21, which also drops a scale a retype from text left, `12.0`),
 * so one past 2^53 that no double holds is not rounded by the retype. A text
 * cast to a number, an integer or a boolean is cast without the blanks
 * `Number()` trims ({@link numberTextOf}).
 * @param {any} dialect @param {string} ref - the quoted column
 * @param {string} from - the column's storage now
 * @param {string} to - the storage it is retyped to
 * @param {string} type - the target column's type, its name alone
 * @param {(ref: string) => string} [spelled] - a number's text: {@link numberTextSql}, or a call of the
 *   function that holds it where the expression may hold no select ({@link numberTextFunction})
 * @returns {string}
 */
function retypedSql(dialect, ref, from, to, type, spelled = (column) => numberTextSql(dialect, column)) {
  if (to !== 'string') return `CAST(${from === 'string' && NUMBER_STORAGES.has(to) ? numberTextOf(dialect, ref) : ref} AS ${type})`;
  if (from === 'boolean') return `CASE ${ref} WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE CAST(${ref} AS ${type}) END`;
  if (from === 'number') return spelled(ref);
  if (from === 'integer' && dialect.name === 'postgres')
    return `CASE WHEN pg_catalog.abs(${ref}) < 1e21 THEN CAST(pg_catalog.trim_scale(${ref}) AS ${type}) ELSE ${spelled(ref)} END`;
  return `CAST(${ref} AS ${type})`;
}

/**
 * The function that holds a number's text as {@link numberTextSql} spells
 * it, for an `ALTER COLUMN … TYPE … USING`, which may hold no select: its
 * body is that spelling over its argument, so a column retyped into text in
 * place reads exactly as the rebuild's copy spells it. The link creates it in
 * the store's schema, where it creates its tables, and drops it again in the
 * same transaction, so no other session sees it; in a namespace it keeps its
 * name (`NUMBER_TEXT_FUNCTION`), as the call does.
 * @param {any} dialect
 * @returns {{ create: string, drop: string, call: (ref: string) => string }}
 */
function numberTextFunction(dialect) {
  const name = dialect.quoteIdentifier(NUMBER_TEXT_FUNCTION);
  return {
    create: `CREATE FUNCTION ${name}(numeric) RETURNS text LANGUAGE sql AS ${dialect.stringLiteral(`SELECT ${numberTextSql(dialect, '$1', true)}`)}`,
    drop: `DROP FUNCTION ${name}(numeric)`,
    call: (ref) => `${name}(${ref})`,
  };
}

/**
 * The check ahead of a rebuild's copy that no stored value of a column is one
 * the cast to its new type would change, or `null` where the cast loses
 * nothing. A value is changed when the cast truncates it, reads it as a number
 * it does not name, or cannot hold it: a text that names no number reads as `0`
 * on SQLite, `12.5` becomes the integer `12`, a number outside 64 bits
 * saturates, an integer past 2^53 rounds into a double, and `0.5` or `81` is no
 * boolean. A spelling the cast reads right (`007`, `+5`, ` 12`, `12.0`, `.5`)
 * is no change. A text is judged as the copy casts it, without the blanks
 * `Number()` trims around a number (a no-break space, U+FEFF); a text blank
 * once they are gone names no number and is refused, though `Number()` reads
 * it as `0`. The statement fails, naming the member and the first value in
 * order that would change, as `wholeKeySql` does; no such value, no failure,
 * and a missing member (SQL NULL) is no value. Both engines refuse a value
 * whose number the cast would not keep, with three exceptions of the engines'
 * own casts: SQLite reads only the digits before a fraction or an exponent of
 * a text (`1e3` is `1` there, and refused) and reads `0x10` as `0` (refused),
 * where PostgreSQL reads an unsigned hexadecimal, octal or binary integer as
 * `Number()` does (`0x10` is 16, and held); and PostgreSQL's numeric column
 * keeps an integer past 2^53 as it is (a double read back rounds it). A text
 * below the double range (`1e-400`) is no change: `Number()` reads it as 0 too.
 * @param {any} dialect @param {string} table @param {string} column
 * @param {string} from - the column's storage now
 * @param {string} to - the storage it is retyped to
 * @param {boolean} instant - the column is an epoch column, which stays within a double's exact range
 * @returns {string | null}
 */
function retypeCheckSql(dialect, table, column, from, to, instant) {
  const q = dialect.quoteIdentifier, literal = dialect.stringLiteral, ref = q(column);
  const postgres = dialect.name === 'postgres';
  const text = from === 'string';
  // a text is judged as the copy casts it: without the blanks Number() trims
  const read = text ? numberTextOf(dialect, ref) : ref;
  const int64 = '-9223372036854775808 AND 9223372036854775807';
  // the spellings PostgreSQL's numeric cast reads as JavaScript's Number() does: blanks around a sign,
  // digits with an optional point and an exponent (bounded, so that no digit string reaches an overflow
  // the server answers in its own words), or an unsigned hexadecimal, octal or binary integer (`0x10`);
  // the cast also reads a signed one and digits grouped by `_`, which Number() reads as NaN
  const radix = '0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)';
  const decimalText = `^[[:space:]]*([+-]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][+-]?[0-9]{1,4})?|${radix})[[:space:]]*$`;
  const digitsText = `^[[:space:]]*([+-]?[0-9]+|${radix})[[:space:]]*$`;
  /** @type {string} */
  let lost, held;
  if (to === 'boolean' && text) {
    lost = postgres
      ? `NOT CASE WHEN ${read} ~ ${literal(digitsText)} THEN CAST(${read} AS numeric) IN (0, 1) ELSE false END`
      : `NOT (${read} NOT GLOB '*[.eE]*' AND CAST(${read} AS INTEGER) = ${read} AND CAST(${read} AS INTEGER) IN (0, 1))`;
    held = 'the 0 or 1 a boolean is stored as';
  }
  else if (to === 'boolean') {
    lost = `${ref} NOT IN (0, 1)`;
    held = 'the 0 or 1 a boolean is stored as';
  }
  else if (to === 'integer' && text) {
    // SQLite compares the cast with the text read as a number: a text just below -2^63 reads as the double
    // -2^63, which the saturated cast equals, so that one boundary is held to its own spelling; a nonzero
    // fraction is refused outright, for a double past 2^53 would hide it
    lost = postgres
      ? `NOT CASE WHEN ${read} ~ ${literal(decimalText)} THEN CAST(${read} AS numeric) = pg_catalog.trunc(CAST(${read} AS numeric)) `
        + `AND CAST(${read} AS numeric) BETWEEN ${int64} ELSE false END`
      : `NOT (CAST(${read} AS INTEGER) = ${read} AND ${read} NOT GLOB '*.*[1-9]*' `
        + `AND (CAST(${read} AS INTEGER) <> -9223372036854775808 OR ${read} = '-9223372036854775808'))`;
    held = 'a whole number a 64-bit integer holds';
  }
  else if (to === 'integer' && from === 'number') {
    // the double -2^63 is an integer: PostgreSQL's numeric column holds its decimal spelling, which is read as the double
    lost = postgres
      ? `${ref} <> pg_catalog.trunc(${ref}) OR NOT (CAST(${ref} AS double precision) >= -9223372036854775808 `
        + `AND CAST(${ref} AS double precision) < 9223372036854775808)`
      : `CAST(${ref} AS INTEGER) <> ${ref}`;
    held = 'a whole number a 64-bit integer holds';
  }
  else if (to === 'number' && text) {
    lost = postgres
      ? `NOT CASE WHEN ${read} ~ ${literal(decimalText)} THEN pg_catalog.abs(CAST(${read} AS numeric)) <= 1.7976931348623157E+308 ELSE false END`
      : `NOT (CAST(${read} AS REAL) = ${read} AND CAST(${read} AS REAL) NOT IN (9e999, -9e999))`;
    held = 'a finite number';
  }
  else if (to === 'number' && from === 'integer' && !instant && !postgres) {
    lost = `CAST(${ref} AS REAL) <> ${ref}`;
    held = 'an integer a double holds exactly';
  }
  else return null;
  // SQLite spells a bad path's text back with its quotes doubled, so its names are quoted the other way
  const mark = postgres ? "'" : '"';
  const message = `${literal(`the member ${mark}${column}${mark} of ${mark}${table}${mark} holds `)} || CAST(${ref} AS TEXT) || `
    + literal(`, which is not ${held}, so the retype would change it: correct the values first`);
  return failingStatement(dialect, '_jaren_cast',
    `SELECT ${ref} FROM ${q(table)} WHERE ${ref} IS NOT NULL AND (${lost}) ORDER BY ${ref} LIMIT 1`, message);
}

/**
 * The steps that change a table's columns in place of its rebuild (§10), or
 * `null` where one of them has no such form: a column whose `enum` changes,
 * or whose type changes (a text into a number, an integer or a boolean, a
 * number into an integer, an integer into a number, a number, an integer or a
 * boolean into text, a boolean into anything), where the column is no key and
 * no foreign key's, is computed alike on both sides, and no index reads it.
 * The steps lock the table against every other session, readers included,
 * drop the column's own CHECK, check the stored values a retype would change
 * and retype the column, as the rebuild's copy casts or spells it, then add
 * the CHECK the target plans. A number or an integer retyped into text is
 * spelled by a select of its own (`numberTextSql`), which an `ALTER COLUMN …
 * TYPE … USING` cannot hold: the retype calls a function that holds it
 * ({@link numberTextFunction}), created after the lock and dropped once the
 * columns are retyped.
 * @param {any} dialect @param {string} holder - the table @param {any} tm - the target entity's mapping
 * @param {Map<string, any>} fromColumns @param {Map<string, any>} toColumns
 * @param {string[]} changed - the columns whose storage, source or `enum` changes
 * @param {any[]} plans - the table's plans on both sides, whose indexes a changed column must not be read by
 * @returns {any[] | null}
 */
function alteredInPlace(dialect, holder, tm, fromColumns, toColumns, changed, plans) {
  if (dialect.capabilities.alterTableFull !== true || dialect.migration === undefined) return null;
  const q = dialect.quoteIdentifier;
  // the statements after the table's own that read a column: its indexes, not its rule programs
  const indexed = plans.flatMap((plan) => plan.createSql.slice(1, plan.createSql.length - (plan.programs?.length ?? 0)));
  const fromStorage = (/** @type {string} */ name) => fromColumns.get(name).storage;
  const toStorage = (/** @type {string} */ name) => toColumns.get(name).storage;
  for (const name of changed) {
    const from = fromColumns.get(name), to = toColumns.get(name);
    if (to.key || from.key || tm.foreignKeys.some((/** @type {any} */ fk) => fk.column === name)
      || from.source !== to.source || to.source === 'epoch(document)'
      || indexed.some((sql) => sql.includes(q(name)))) return null;
  }
  const type = (/** @type {string} */ storage) => dialect.typeFor(storage, 'generated');
  const steps = [{ kind: 'ddl', sql: allocationBlock(dialect, 'lock', holder, changed[0]),
    note: `lock '${holder}' against every other session while its columns change in place` }];
  // a number's text is a select, which the retype calls through a function the link creates and drops
  const spelling = numberTextFunction(dialect);
  const spelled = changed.some((name) => toStorage(name) === 'string' && ['number', 'integer'].includes(fromStorage(name)));
  if (spelled) steps.push({ kind: 'ddl', sql: spelling.create, note: `create the function that spells a number as text for '${holder}'` });
  for (const name of changed) {
    steps.push({ kind: 'ddl', sql: allocationBlock(dialect, 'uncheck', holder, name),
      note: `drop the CHECK of column '${name}' on '${holder}'` });
    if (fromStorage(name) !== toStorage(name)) {
      const check = retypeCheckSql(dialect, holder, name, fromStorage(name), toStorage(name), false);
      if (check !== null) steps.push({ kind: 'sql', sql: check, note: `check that no value of '${name}' on '${holder}' changes in the retype` });
      steps.push({ kind: 'ddl', sql: `ALTER TABLE ${q(holder)} ALTER COLUMN ${q(name)} TYPE ${type(toStorage(name))} USING `
        + retypedSql(dialect, q(name), fromStorage(name), toStorage(name), dialect.comparableColumnType(type(toStorage(name))), spelling.call),
      note: `retype column '${name}' on '${holder}' from ${fromStorage(name)} to ${toStorage(name)} in place` });
    }
    const check = columnCheckSql(dialect, name, toColumns.get(name), type(toStorage(name)));
    if (check !== undefined) steps.push({ kind: 'ddl', sql: dialect.ddl.addCheck({ table: holder, sql: check }),
      note: `add the CHECK of column '${name}' on '${holder}'` });
  }
  if (spelled) steps.push({ kind: 'ddl', sql: spelling.drop, note: `drop the function that spelled a number as text for '${holder}'` });
  return steps;
}

/**
 * A column's own CHECK as an entity's table plans it: its `enum`'s list, or
 * where it declares none the number column's own (`numberCheckOf`).
 * @param {any} dialect @param {string} name @param {any} column - its mapping column
 * @param {string} type - its declared type
 * @returns {string | undefined}
 */
function columnCheckSql(dialect, name, column, type) {
  if (column.check === undefined) return numberCheckOf(dialect, name, type);
  const values = column.check.map((/** @type {any} */ value) => (typeof value === 'string' ? dialect.stringLiteral(value)
    : typeof value === 'boolean' ? (value ? '1' : '0') : String(value)));
  return `${dialect.quoteIdentifier(name)} IN (${values.join(', ')})`;
}

/**
 * Render one rebuild step (§10): self-contained SQL — the temporary
 * table, the column-mapped copy, the final-name indexes. The table's rule
 * programs are not the step's: the old ones were dropped before it, the new
 * ones are created in steps of their own after the migration's transform
 * steps (`planEntityChanges`). On PostgreSQL
 * the step opens by locking the old table against writes (`rebuildLockSql`),
 * the copy also carries each row's `rid` (the order an entity reads in),
 * and every serial column — an allocated key, the `rid` — continues from
 * the old table's sequence: `create` carries its position across before the
 * old table is dropped, and `indexes` advances it past the copied values.
 * `expressions` are the host's declared index functions.
 */
function renderRebuild(name, fromName, fm, tm, toMapping, dialect, report, expressions = undefined) {
  const q = dialect.quoteIdentifier;
  const pathText = (memberName) => dialect.jsonPathText([{ name: memberName }]);
  const temporary = `${name}__rebuild`;
  // on PostgreSQL the temporary table takes no key to its own entity, which would reference the old
  // table, whose key may hold another type: the key is added once the table is rebuilt (`unreferencedRebuilds`)
  const create = [planEntity(temporary, tm, toMapping, dialect, { expressions, named: name,
    selfReferences: dialect.name !== 'postgres' }).createSql[0]];
  const finalPlan = planEntity(name, tm, toMapping, dialect, { expressions });
  // the rule programs end `createSql`, and are not this step's
  const indexes = finalPlan.createSql.slice(1, finalPlan.createSql.length - (finalPlan.programs?.length ?? 0));

  const fromColumns = new Map(fm.columns.map((column) => [column.name, column]));
  const fromFkOnly = fm.foreignKeys
    .filter((fk) => !fromColumns.has(fk.column)).map((fk) => fk.column);
  const fromHas = (columnName) =>
    fromColumns.has(columnName) || fromFkOnly.includes(columnName);
  const storageType = (storage) => dialect.typeFor(storage, 'generated');
  /** The storage an inferred foreign-key column holds: the key it references. */
  const referencedStorage = (/** @type {any} */ mapping, /** @type {string} */ columnName) =>
    mapping.foreignKeys.find((/** @type {any} */ fk) => fk.column === columnName)?.referencesType;

  // the to-table's column order: scalars (non-fk-claimed), then
  // foreign keys, then the document — exactly planEntity's assembly
  const fkNames = new Set(tm.foreignKeys.map((fk) => fk.column));
  const ordered = [
    ...tm.columns.filter((column) => !fkNames.has(column.name))
      .map((column) => ({ name: column.name, column })),
    ...tm.foreignKeys.map((fk) => ({ name: fk.column, column: null })),
  ];

  /** @type {string[]} */
  const targets = [];
  /** @type {string[]} */
  const sources = [];
  let docExpr = q('doc');
  const lost = [];
  // a SQL NULL is an ABSENT member (§9.3): folding it in as JSON null
  // turned every row without the value into a narrowing the target
  // schema refused. A built-in dialect names the document once, however many
  // columns fold, so the copy grows with the columns it folds; one that
  // spells no conditional write repeats it in both branches of a CASE
  const foldColumn = (expression, columnName, fold) => (dialect[MEMBER_WHEN] === undefined
    ? `CASE WHEN ${q(columnName)} IS NULL THEN ${expression} `
      + `ELSE ${dialect.jsonSet(expression, pathText(columnName), fold)} END`
    : dialect[MEMBER_WHEN](expression, columnName, fold, `${q(columnName)} IS NOT NULL`));
  // the checks of the members the copy reads from the document into a typed
  // column, which run ahead of the rebuild
  const guards = [];
  // the checks of the columns the copy casts to another type, which run in the
  // rebuild itself, after the new table and (on PostgreSQL) under the table lock
  /** @type {string[]} */
  const retypeChecks = [];
  for (const { name: columnName, column } of ordered) {
    targets.push(q(columnName));
    if (fromHas(columnName)) {
      const fromColumn = fromColumns.get(columnName);
      // a foreign key's column holds what the key it references holds
      const fromStorage = fromColumn?.storage ?? referencedStorage(fm, columnName);
      const toStorage = column?.storage ?? referencedStorage(tm, columnName);
      const sameStorage = fromStorage === undefined || toStorage === undefined || fromStorage === toStorage;
      if (column !== null && column.source === 'epoch(document)'
        && fromColumn !== undefined && fromColumn.source !== 'epoch(document)') {
        // plain text column becomes a derived instant: derive from the
        // old column and keep the string in the document — an absent
        // string stays absent (§9.3), never a JSON null
        sources.push(dialect.epochFromRfc3339(q(columnName)));
        docExpr = foldColumn(docExpr, columnName, dialect.columnJson(q(columnName), 'string'));
      }
      else if (column !== null && column.source !== 'epoch(document)' && column.storage === 'string'
        && fromColumn !== undefined && fromColumn.source === 'epoch(document)') {
        // a derived instant becomes a plain string column: it holds the string
        // the document holds (the epoch is the derivation of it), which then
        // leaves the document, as a member that moved into a column does. A
        // column of another type takes the epoch itself, cast
        sources.push(dialect.jsonExtract(q('doc'), pathText(columnName), 'text'));
        if (dialect.typedExtract === true) guards.push(mistypedMemberStep(dialect, name, columnName, 'text'));
        docExpr = dialect.jsonRemove(docExpr, pathText(columnName));
      }
      else if (sameStorage) {
        sources.push(q(columnName));
      }
      else {
        // the type's name alone: a collation belongs to the column, and
        // `CAST(x AS text COLLATE "C")` is not a cast. A key a foreign key
        // references and the column that references it are spelled alike, so
        // the reference matches its key once both tables are rebuilt; the
        // runner judges such a link's references after the last of them
        const type = dialect.comparableColumnType(storageType(toStorage));
        sources.push(retypedSql(dialect, q(columnName), fromStorage, toStorage, type));
        const check = retypeCheckSql(dialect, name, columnName, fromStorage, toStorage,
          fromColumn?.source === 'epoch(document)');
        if (check !== null) retypeChecks.push(check);
      }
      continue;
    }
    // a VERSION token the from-table did not carry: the copied rows
    // start where an insert starts it, at 0 (§9.6) — never SQL NULL,
    // which no save's token would match (`JD2040` on every update of a
    // row that predates the token, re-reading included)
    if (columnName === tm.version) {
      sources.push('0');
      continue;
    }
    // a new column: from the document when the property existed there, read
    // as the JSON type the column holds (an instant, as the string it is)
    const epoch = column !== null && column.source === 'epoch(document)';
    const kind = epoch ? 'text' : extractKind(column === null ? referencedStorage(tm, columnName) : column.storage);
    const member = dialect.jsonExtract(q('doc'), pathText(columnName), kind);
    if (!epoch && dialect.typedExtract === true) guards.push(mistypedMemberStep(dialect, name, columnName, kind));
    sources.push(epoch ? dialect.epochFromRfc3339(member) : member);
  }
  // columns that vanish: fold survivors into the document, name losses
  for (const [columnName, fromColumn] of fromColumns) {
    if (ordered.some((entry) => entry.name === columnName)) continue;
    const survives = fromColumn.source !== 'epoch(document)'
      && toMapping.entities[name] !== undefined
      && tm.document.includes(columnName);
    if (survives) {
      docExpr = foldColumn(docExpr, columnName, dialect.columnJson(q(columnName), fromColumn.storage));
    }
    else if (fromColumn.source !== 'epoch(document)') {
      lost.push(columnName);
    }
  }
  // an INFERRED foreign-key column (no property of its own) that the
  // target no longer carries: its values are lost unless the target
  // declares the property, in which case they fold into the document —
  // walking the mapped columns alone dropped it without a word
  for (const columnName of fromFkOnly) {
    if (ordered.some((entry) => entry.name === columnName)) continue;
    if (toMapping.entities[name] !== undefined && tm.document.includes(columnName)) {
      docExpr = foldColumn(docExpr, columnName, dialect.columnJson(q(columnName), referencedStorage(fm, columnName)));
    }
    else {
      lost.push(columnName);
    }
  }
  // properties that moved INTO columns leave the document
  for (const { name: columnName, column } of ordered) {
    if (!fromHas(columnName) && (column === null || column.source !== 'epoch(document)'))
      docExpr = dialect.jsonRemove(docExpr, pathText(columnName));
  }
  targets.push(q('doc'));
  sources.push(docExpr);
  // a zoned member declared alike on both sides keeps the key and stamp its
  // rows were written with; one declared anew arrives unkeyed (a candidate the
  // engine decides, as a row another provider keyed)
  const zonedOf = (/** @type {any} */ mapping) => TEMPORAL_HOOKS.zonedColumnsOf(mapping.temporals ?? []);
  const keptZoned = new Set(zonedOf(fm));
  const zoned = zonedOf(tm);
  for (let at = 0; at < zoned.length; at += 2) {
    // a key is the instant under the policy its stamp column is named after
    if (!keptZoned.has(zoned[at + 1])) continue;
    targets.push(q(zoned[at]), q(zoned[at + 1]));
    sources.push(q(zoned[at]), q(zoned[at + 1]));
  }
  create.splice(1, 0, ...retypeChecks);
  if (dialect.name === 'postgres') {
    // writers wait from the first statement on: nothing committed after the
    // copy read the table is dropped with it, and no key is drawn from the
    // old sequence after the carry read it
    create.unshift(rebuildLockSql(dialect, name));
    // PostgreSQL's serial columns: an allocated key, and the `rid` every
    // table carries, by which an entity's rows read in the order they were
    // written. The copy keeps each row's `rid`, and every serial column's
    // sequence continues from the old table's: `create` carries the old
    // position across while both tables exist (a key column the old table
    // lacked had none to carry), `indexes` advances it past the copied values
    const identity = dialect.identityColumn?.name;
    const serials = tm.columns.filter((/** @type {any} */ c) => c.key && c.auto === true)
      .map((/** @type {any} */ c) => c.name);
    if (identity !== undefined && !ordered.some((entry) => entry.name === identity)) {
      targets.push(q(identity));
      sources.push(q(identity));
      serials.push(identity);
    }
    for (const column of serials) {
      if (column === identity || fromColumns.has(column)) create.push(carriedSequenceSql(dialect, name, temporary, column));
      indexes.push(advancedSequenceSql(dialect, name, column));
    }
  }

  if (lost.length > 0) report.destructive = true;
  const copy = `INSERT INTO ${q(temporary)} (${targets.join(', ')}) `
    + `SELECT ${sources.join(', ')} FROM ${q(name)}`;
  return [...guards, {
    kind: 'rebuild', table: name, create, copy, indexes,
    note: `rebuild '${name}' (${fromName === name ? '' : `renamed from '${fromName}'; `}`
      + `structural change)${lost.length > 0
        ? ` — DESTRUCTIVE: column(s) ${lost.join(', ')} are dropped with their data` : ''}`,
  }];
}

/**
 * Render the rebuild step (§10) of a join table an endpoint key's retype
 * retypes: the target table under the temporary name, the memberships copied
 * with each retyped column spelled as the key it references now is
 * (`retypedSql`, checked first by `retypeCheckSql`), and its index under the
 * final name. On PostgreSQL the step opens with the table's lock and carries
 * each row's `rid` and the sequence, as an entity's rebuild does.
 * @param {string} name - the join table, under the name it has when the step runs
 * @param {any} target - its target mapping
 * @param {Map<string, { source: string, from: string, to: string }>} storages - by target column
 * @param {any} toMapping @param {any} dialect
 * @returns {any}
 */
function renderJoinRebuild(name, target, storages, toMapping, dialect) {
  const q = dialect.quoteIdentifier;
  const temporary = `${name}__rebuild`;
  const create = [planJoinTable(temporary, target, toMapping, dialect, name).createSql[0]];
  const indexes = planJoinTable(name, target, toMapping, dialect).createSql.slice(1);
  /** @type {string[]} */
  const targets = [], sources = [];
  for (const [column, { source, from, to }] of storages) {
    targets.push(q(column));
    if (from === to) {
      sources.push(q(source));
      continue;
    }
    sources.push(retypedSql(dialect, q(source), from, to, dialect.comparableColumnType(dialect.typeFor(to, 'generated'))));
    const check = retypeCheckSql(dialect, name, source, from, to, false);
    if (check !== null) create.push(check);
  }
  const identity = dialect.identityColumn?.name;
  if (dialect.name === 'postgres') {
    create.unshift(rebuildLockSql(dialect, name));
    if (identity !== undefined) {
      targets.push(q(identity));
      sources.push(q(identity));
      create.push(carriedSequenceSql(dialect, name, temporary, identity));
      indexes.push(advancedSequenceSql(dialect, name, identity));
    }
  }
  return { kind: 'rebuild', table: name, create,
    copy: `INSERT INTO ${q(temporary)} (${targets.join(', ')}) SELECT ${sources.join(', ')} FROM ${q(name)}`, indexes,
    note: `rebuild join table '${name}' (an endpoint key is retyped)` };
}

/**
 * Create a model's WHOLE physical shape on a connection: collections,
 * entity tables and join tables, exactly as `openStore` would. Used
 * by the shadow baseline, the fresh reference database that shape
 * equality compares against, and the tests.
 * @param {any} connection
 * @param {any} model
 * @param {Record<string, any>} [expressions] - the host's declared
 *   index-expression functions, resolved into the DDL the same way the
 *   open path resolves them
 * @returns {any} value-or-promise
 */
export function createModelShape(connection, model, expressions = undefined) {
  return createShapeHolding(connection, model, expressions, { columns: new Map(), bareJoins: new Set() });
}

/**
 * {@link createModelShape}, with some generated columns in the type a table
 * holds them in, some join tables without the index over their second
 * key column, (`bareKinds`) every collection without the indexes beside
 * its declared ones over a member of several kinds and without its container
 * key columns, and every table with its indexes plain and without those
 * beside them that key a number's double ({@link earlierOrders}), (`earlierKeys`) some unique indexes without some of the kind
 * keys after their columns, and (`containers`) some collections without some
 * container key columns, their triggers and the indexes over them, as an
 * earlier release created them.
 * @param {any} connection
 * @param {any} model
 * @param {any} expressions
 * @param {{ columns: Map<string, Map<string, string>>, bareJoins: Set<string> | 'all', bareKinds?: boolean,
 *   earlierKeys?: Map<string, Map<string, string[]>>, containers?: Map<string, Set<string>> }} legacy -
 *   `columns` by table, then by column; `bareJoins` the join tables created without
 *   that index, or `'all'` of them; `earlierKeys` by table, then by index, the keys it holds;
 *   `containers` by table, the container key columns
 * @returns {any}
 */
function createShapeHolding(connection, model, expressions, legacy) {
  const dialect = connection.dialect;
  /** @type {string[]} */
  const statements = [];
  for (const collection of normalizeModel(model, expressions).values()) {
    // what a table holds is read by its name: a namespace's behind its prefix
    const table = physicalName(collection.storeNamespace, collection.name);
    const planned = planCollection(collection.name, collection, dialect,
      { ...mappingFor(connection, expressions), legacyColumns: legacy.columns.get(table) });
    const plan = withoutContainerKeys(dialect, planned, legacy.bareKinds === true
      ? new Set((planned.containerKeys ?? []).map((/** @type {any} */ key) => key.column))
      : legacy.containers?.get(table) ?? new Set());
    const beside = new Set(legacy.bareKinds === true ? plan.kindIndexes.map((/** @type {any} */ index) => kindIndexSql(dialect, plan.table, index)) : []);
    for (const sql of legacy.bareKinds === true ? earlierOrders(dialect, plan).beside : []) beside.add(sql);
    const earlierKeys = legacy.earlierKeys?.get(plan.table);
    /** @type {Map<string, string>} */
    const spelled = new Map([...plan.expected.indexes.filter((/** @type {any} */ index) => earlierKeys?.has(index.name))
      .map((/** @type {any} */ index) => [dialect.ddl.createIndex({ ...index, table: plan.table }),
        dialect.ddl.createIndex({ ...index, table: plan.table, terms: earlierKeys?.get(index.name) })]),
    ...(legacy.bareKinds === true ? earlierOrders(dialect, plan).spelled : [])]);
    statements.push(...plan.createSql.filter((/** @type {string} */ sql) => !beside.has(sql)).map((/** @type {string} */ sql) => spelled.get(sql) ?? sql));
  }
  // a shape is built for a baseline too, which is history
  const entities = asHistory(() => normalizeEntities(model));
  if (entities.size > 0) {
    const mapping = asHistory(() => explainMapping(model));
    const plans = Object.keys(mapping.entities).map((name) => planEntity(name, mapping.entities[name], mapping, dialect, { deferCycles: true, expressions }));
    for (const plan of plans) {
      // as the earliest release created it: every index plain, none beside one that keys a double
      const earlier = legacy.bareKinds === true ? earlierOrders(dialect, plan) : { beside: new Set(), spelled: [] };
      const spelled = new Map(earlier.spelled);
      statements.push(...plan.createSql.filter((/** @type {string} */ sql) => !earlier.beside.has(sql)).map((/** @type {string} */ sql) => spelled.get(sql) ?? sql));
    }
    for (const name of Object.keys(mapping.joinTables)) {
      const plan = planJoinTable(name, mapping.joinTables[name], mapping, dialect), created = plan.createSql;
      statements.push(...(legacy.bareJoins === 'all' || legacy.bareJoins.has(plan.table) ? created.slice(0, 1) : created));
    }
    for (const plan of plans) statements.push(...plan.deferredForeignKeys ?? []);
  }
  return inOrder(statements.length, (i) => connection.exec(statements[i]));
}

/**
 * A table's planned statements an earlier release spelled otherwise (`ddl.js`
 * `ordersIndex`, `orderIndexesOf`, `text-prefix.js`): each `ordered` index's
 * CREATE, and each that keys a prefix of a string, beside its plain one over
 * the whole string, which an earlier release created, and the CREATE of each index
 * beside one over a number that keys its double, which none created.
 * @param {any} dialect @param {any} plan - from `planCollection` or `planEntity`
 * @returns {{ beside: Set<string>, spelled: [string, string][] }}
 */
function earlierOrders(dialect, plan) {
  return {
    beside: new Set((plan.orderIndexes ?? []).map((/** @type {any} */ index) => orderIndexSql(dialect, plan.table, index))),
    spelled: plan.expected.indexes.filter((/** @type {any} */ index) => index.ordered === true || index.prefixed !== undefined)
      .map((/** @type {any} */ index) => [dialect.ddl.createIndex({ ...index, table: plan.table }),
        dialect.ddl.createIndex({ ...index, table: plan.table, ordered: false, prefixed: undefined })]),
  };
}

/**
 * The declared schema of a database, normalized through the SQL comparison
 * owner. Physical column order is preserved by default; managed named-column
 * parity may explicitly request `columnOrder: 'ignore'`. Engine-owned objects
 * are excluded, and catalog object order is stable. The objects are one store
 * namespace's: the default namespace's, or `namespace`'s, by their tables'
 * names ({@link ownsName}); another namespace's on the same file are not.
 * @param {any} connection
 * @param {import('./schema-sql.js').DeclaredSqlOptions} [options]
 * @param {string} [namespace]
 * @returns {any} value-or-promise of `{ type, name, owner, sql }[]`
 */
export function schemaShapeOf(connection, options = undefined, namespace = undefined) {
  const dialect = connection.dialect;
  return useStatementOnce(connection, dialect.introspect.schemaDump(), (statement) =>
    chain(statement.all([]), (rows) => rows
      // History, change logs, jobs and replication metadata are engine-owned.
      .filter((row) => !isEngineTable(String(row.name)) && !isEngineTable(String(row.owner)) && ownsName(namespace, String(row.owner)))
      .map((row) => ({
        type: String(row.type),
        name: String(row.name),
        owner: String(row.owner),
        sql: comparableDeclaredSql(String(row.sql), options),
      }))));
}

/**
 * Compare a migrated database's schema against the shape a fresh
 * `createModelShape(model)` produces, via a throwaway reference
 * database. Returns `null` when equal, or a one-line difference. Where
 * the engine keeps no CREATE text (PostgreSQL) every physical layout and
 * then every table the store owns is verified as the open verifies it
 * instead ({@link physicalLayoutDrift}, {@link ownedTableDrift}). A table
 * whose plan calls the host's index functions is refused `JD0004` without
 * them (`expressions`), on both engines, as its open refuses it.
 * @param {any} driver
 * @param {any} connection - the migrated database
 * @param {any} model - the target model
 * @param {((connection: any) => any) | undefined} registerFunctions
 * @param {Record<string, any>} [expressions] - the host's index-expression functions
 * @param {unknown} [shadowCache] - a host's `createShadowCache()`: a reference shape it made
 *   before from the same model, legacy holdings and functions is read from it, not built again
 * @returns {any} value-or-promise of `string | null`
 */
export function compareShapeToModel(driver, connection, model, registerFunctions, expressions, shadowCache = undefined) {
  // The comparison IS a text comparison: it builds the model's shape in
  // a reference database and compares the two engines' stored CREATE
  // statements. An engine that keeps none has no text to compare: it
  // verifies every table the store owns as the next open verifies it —
  // columns, indexes, interval and temporal CHECKs, foreign-key tuples,
  // rule programs and undeclared triggers — instead of reading an undefined statement, and
  // `declaredSqlText` is what tells a reader which half they got. A physical
  // layout is read first, as the text comparison reads it first.
  if (connection.dialect.capabilities.declaredSqlText !== true) {
    return chain(physicalLayoutDrift(connection, model, expressions), ({ difference }) =>
      difference ?? ownedTableDrift(connection, model, expressions));
  }
  const state = shadowStateOf(shadowCache) ?? null;
  const namespace = namespaceOfModel(model);
  /** The difference between the planned shape and the database's, outside the physical layouts' tables.
   * @param {any[]} planned @param {Set<string>} tables */
  const against = (planned, tables) => chain(schemaShapeOf(connection, { columnOrder: 'ignore' }, namespace), (held) => {
    // `sqlite_sequence` is SQLite's own record of each AUTOINCREMENT table's counter, which
    // an application's table declaring one creates: an engine table, not a shape either side plans
    const layout = (/** @type {any} */ row) => !tables.has(row.owner) && !tables.has(row.name) && row.name !== 'sqlite_sequence';
    const wanted = planned.filter(layout), actual = held.filter(layout);
    const wantedText = JSON.stringify(wanted);
    const actualText = JSON.stringify(actual);
    if (wantedText === actualText) return null;
    const byKey = (/** @type {any[]} */ rows) => new Map(rows.map(
      (row) => [`${row.type}:${row.name}`, row.sql]));
    const wantedMap = byKey(wanted);
    const actualMap = byKey(actual);
    for (const [key, sql] of wantedMap) {
      if (!actualMap.has(key)) return `missing ${key}`;
      if (actualMap.get(key) !== sql)
        return `${key} differs: have [${actualMap.get(key)}], want [${sql}]`;
    }
    for (const key of actualMap.keys()) {
      if (!wantedMap.has(key)) return `unexpected ${key}`;
    }
    return 'schemas differ in ordering only';
  });
  /** The reference database, its functions registered, then `body` on it. @param {(reference: any) => any} body */
  const onReference = (body) => withMigrationConnection({ driver, path: ':memory:' }, (reference) =>
    chain(chain(registerDeriveFunctions(reference),
      () => (registerFunctions !== undefined ? registerFunctions(reference) : null)), () => body(reference)));
  /** The model's shape on a reference, holding what the database already holds of earlier releases' shapes.
   * @param {any} reference @param {any} legacy */
  const plannedOn = (reference, legacy) => chain(createShapeHolding(reference, model, expressions, legacy), () =>
    schemaShapeOf(reference, { columnOrder: 'ignore' }, namespace));
  if (state === null) {
    // the reference opens and registers first, as it always has: a host's
    // registration that fails is its refusal, whatever the database holds
    return onReference((reference) =>
      // a physical layout is verified by its shape, as its open verifies it: an
      // application spells its tables its own way, which no reference text holds
      chain(physicalLayoutDrift(connection, model, expressions), ({ tables, difference }) => (difference !== null ? difference
        : chain(legacyShapeOf(connection, model, expressions), (legacy) =>
          chain(plannedOn(reference, legacy), (planned) => against(planned, tables))))));
  }
  // with a cache, the database is read first: a reference shape the cache
  // made before from the same inputs is read from it, and no reference opens
  return chain(physicalLayoutDrift(connection, model, expressions), ({ tables, difference }) => (difference !== null ? difference
    : chain(legacyShapeOf(connection, model, expressions), (legacy) => {
      const key = referenceKey(state, { dialect: connection.dialect.name, namespace, model, legacy, registerFunctions, expressions });
      const known = rememberedReference(state, key);
      return chain(known ?? chain(onReference((reference) => plannedOn(reference, legacy)), (/** @type {any[]} */ shape) => {
        rememberReference(state, key, shape);
        return shape;
      }), (/** @type {any[]} */ planned) => against(planned, tables));
    })));
}

/**
 * The physical layouts of a model (MODEL-FORMAT §12) verified as their open
 * verifies them ({@link verifyPhysical}), on either engine: their tables,
 * which a text comparison leaves out, and the first refusal's reason, or
 * `null`. As at the open, one read of the namespace's catalog and of its rule
 * programs serves every layout, and a layout that departs there is read once
 * more on its own before its departure is the difference. The model may be
 * history (a from-model), read as history.
 * @param {any} connection @param {any} model @param {Record<string, any> | undefined} expressions
 * @returns {any} value-or-promise of `{ tables: Set<string>, difference: string | null }`
 */
function physicalLayoutDrift(connection, model, expressions) {
  const entities = [...asHistory(() => normalizeEntities(model)).values()].filter((entity) => entity.physical !== null);
  if (entities.length === 0) return { tables: new Set(), difference: null };
  const plans = asHistory(() => {
    const mapping = explainMapping(model);
    return entities.map((entity) => planEntity(entity.name, mapping.entities[entity.name], mapping, connection.dialect, { expressions }).physical);
  });
  const tables = new Set(plans.map((plan) => plan.table));
  /** A layout's refusal as a difference; any other failure is the caller's. @param {any} error */
  const refused = (error) => {
    if (error?.code !== 'JD0002') throw error;
    return String(error.reason ?? error.message);
  };
  const catalog = namespaceSchema(withNamespaceCatalog(connection, tables));
  const programs = namespacePrograms(connection);
  /** A layout verified against the shared read, or against a read of its own once it departs there. @param {any} plan */
  const verified = (plan) => {
    const against = (/** @type {any} */ schema) => verifyPhysical(connection, plan, schema, programs);
    const again = (/** @type {any} */ error) => {
      if (!(error instanceof DbCompileError)) throw error;
      return chain(namespaceSchema(connection)(plan.table), against);
    };
    let out;
    try { out = chain(catalog(plan.table), against); }
    catch (error) { return again(error); }
    return isThenable(out) ? out.then(undefined, again) : out;
  };
  // the first layout refused is the difference: the walk reads no further one
  /** @type {string | null} */
  let difference = null;
  /** @param {any} error */
  const settle = (error) => { difference = refused(error); };
  return chain(inOrder(plans.length, (i) => {
    if (difference !== null) return null;
    let out;
    try { out = verified(plans[i]); }
    catch (error) { return settle(error); }
    return isThenable(out) ? out.then(undefined, settle) : null;
  }), () => ({ tables, difference }));
}

/**
 * What a database holds as an earlier release created it, for a reference
 * shape to hold too: the generated columns of its collection tables declared
 * in another of their member's types than the model's plan declares, by table
 * and column, the join tables without the index over their second key column,
 * the unique indexes without some of the kind keys after their columns, and the
 * container key columns it lacks, by table.
 * @param {any} connection - the database
 * @param {any} model
 * @param {any} expressions
 * @returns {any} value-or-promise of `{ columns: Map<string, Map<string, string>>, bareJoins: Set<string>,
 *   earlierKeys: Map<string, Map<string, string[]>>, containers: Map<string, Set<string>> }`
 */
function legacyShapeOf(connection, model, expressions) {
  const plans = [...normalizeModel(model, expressions).values()]
    .map((collection) => planCollection(collection.name, collection, connection.dialect, mappingFor(connection, expressions)));
  return chain(heldDefinitionsOf(connection, plans), (held) => chain(missingJoinIndexes(connection, joinPlansOf(model, connection.dialect)), (missing) => ({
    columns: new Map([...held].filter(([, holding]) => holding.types.size > 0).map(([table, holding]) => [table, holding.types])),
    bareJoins: new Set(missing.map((entry) => entry.table)),
    earlierKeys: new Map([...held].filter(([, holding]) => holding.indexes.size > 0).map(([table, holding]) => [table, holding.indexes])),
    containers: new Map([...held].filter(([, holding]) => holding.containers.size > 0).map(([table, holding]) => [table, holding.containers])),
  })));
}

/**
 * The plan of each many-to-many join table of a model (none for a model
 * without entities); a model read as history is planned as history.
 * @param {any} model @param {any} dialect @returns {any[]}
 */
function joinPlansOf(model, dialect) {
  if (asHistory(() => normalizeEntities(model)).size === 0) return [];
  const mapping = asHistory(() => explainMapping(model));
  return Object.entries(mapping.joinTables).map(([name, join]) => planJoinTable(name, join, mapping, dialect));
}

/**
 * Count can use the existing provider planner without assuming an intermediate
 * schema. A native plan proves both row selection and item cardinality. Typed
 * aggregates keep ordered engine folds until their current shape is declared.
 */
function assertionProvider(query, collection, shape) {
  if (shape !== '$count') return null;
  const operand = query.$count;
  const document = { $count: typeof operand === 'string' && operand.startsWith('$[*]')
    ? { $for: { row: '$[*]' }, $return: `$row${operand.slice(4)}` } : operand };
  const source = { collection, schema: { type: 'object' }, columnByCanonical: new Map(), indexes: [] };
  const planned = planQuery(document, source);
  return planned.mode === 'native' && planned.plan?.aggregate?.fn === 'count' ? document : null;
}

/**
 * The batched row walk shared by transforms and post-validation:
 * `SELECT rowid, json(doc) ... WHERE rowid > ? ORDER BY rowid LIMIT ?`
 * — bounded memory over a collection of any size.
 * @param {any} connection
 * @param {string} table
 * @param {number} batchSize
 * @param {(rows: { rid: any, doc: string, key: any }[]) => any} handle
 *   value-or-promise per batch
 * @param {boolean} [keyed]
 * @param {any} [entityMapping]
 * @param {() => void} [check] - run before every batch: the
 *   cancellation boundary a data step has between its batches
 * @returns {any}
 */
function walkRows(connection, table, batchSize, handle, keyed = true, entityMapping = null,
  check = undefined) {
  // entity tables carry no 'key' column — the transform walk goes by
  // row identity alone; only the collection walks select the key. An
  // entity's mapped columns ride beside the document so the row can be
  // read WHOLE (`mergeEntityRow`): a transform or an assertion that saw
  // the rest-document alone could not see `id` or `name` at all
  const dialect = connection.dialect;
  const q = dialect.quoteIdentifier;
  if (entityMapping?.document === false)
    return walkPhysicalRows(connection, entityMapping, batchSize, handle, check);
  const rid = entityMapping === null ? dialect.rowIdentity() : entityRowIdentity(dialect, entityMapping);
  const keySelect = keyed ? `, ${q('key')} AS ${q('k')}` : '';
  const columnSelect = entityMapping === null ? '' : entityColumnsOf(entityMapping)
    .map((column) => `, ${q(column)}`).join('');
  const select = `SELECT ${rid} AS ${q('rid')}, ${dialect.jsonText(q('doc'))} AS ${q('doc')}`
    + `${keySelect}${columnSelect} FROM ${q(table)}`;
  const ordered = ` ORDER BY ${rid} ${dialect.limitClause(batchSize, undefined)}`;
  // An INTEGER PRIMARY KEY can be negative. The first batch has no
  // lower bound; subsequent batches seek from a row actually read.
  return useStatementOnce(connection, select + ordered, (first) => useStatementOnce(connection,
    `${select} WHERE ${rid} > ${dialect.parameterRef(1, 'after')}${ordered}`, (statement) => {
    const nextBatch = (after) => {
      if (check !== undefined) check();
      return chain(after === undefined ? first.all([]) : statement.all([after]), (rows) => {
        if (rows.length === 0) return null;
        return chain(handle(rows), () =>
          nextBatch(rows[rows.length - 1].rid));
      });
    };
    return nextBatch(undefined);
  }));
}

/**
 * How a row of an entity's table is named: the dialect's row identity, spelled
 * around the columns the entity maps (a member named `rowid` takes that name
 * in SQLite, so the walk and the write must agree on another of its aliases).
 * @param {any} dialect @param {any} entityMapping
 */
function entityRowIdentity(dialect, entityMapping) {
  return dialect.rowIdentity([...entityColumnsOf(entityMapping), 'doc']) ?? dialect.rowIdentity();
}

/** The physical columns an entity row carries beside its document. */
function entityColumnsOf(entityMapping) {
  const names = new Set(entityMapping.columns.map((column) => column.name));
  for (const fk of entityMapping.foreignKeys) names.add(fk.column);
  return [...names];
}

/**
 * Resolve the explicitly declared current layout, or the final model when the
 * step carries none. Historical column names belong to their step's model.
 * @param {any} options @param {string} table @param {any} step @param {any} dialect
 * @returns {{ entity: any, mapping: any } | null}
 */
function entityStepMapping(options, table, step, dialect) {
  const model = inNamespace(step?.model, options.namespace) ?? options.model;
  if (model === undefined) return null;
  // a step's own model is history; the options' model is the declaration
  const read = step?.model === undefined ? (/** @type {() => any} */ fn) => fn() : asHistory;
  const entities = read(() => normalizeEntities(model));
  const entity = entities.get(table);
  if (entity === undefined) {
    if (step?.model !== undefined && !normalizeModel(model, options.expressions).has(table))
      throw refuse('JD0021', `the step model declares no collection or entity '${table}'`);
    return null;
  }
  const all = read(() => explainMapping(model)), mapping = all.entities[table];
  return { entity, mapping: mapping.document === false
    ? planEntity(table, mapping, all, dialect).physical : mapping };
}

/**
 * The database's foreign-key violations now, as plain rows — `null` where
 * the dialect has no check to run (the engine enforces every reference,
 * or offers no check).
 * @param {any} connection @param {string} [namespace] - the store namespace whose tables are read
 * @returns {any} value-or-promise of `any[] | null`
 */
function foreignKeyViolations(connection, namespace = undefined) {
  const dialect = connection.dialect;
  if (dialect.capabilities.foreignKeysAlwaysOn === true || typeof dialect.pragma?.foreignKeyCheck !== 'function') return null;
  // a namespace's run reads its own tables' violations, under the names its steps give them
  return useStatementOnce(connection, dialect.pragma.foreignKeyCheck(), (statement) => chain(statement.all([]),
    (rows) => rows.filter((/** @type {any} */ row) => namespace === undefined || ownsName(namespace, String(row.table)))
      .map((/** @type {any} */ row) => ({ table: namespace === undefined ? row.table : logicalName(namespace, String(row.table)),
        rowid: row.rowid === null || row.rowid === undefined ? null : String(row.rowid),
        parent: namespace === undefined ? row.parent : logicalName(namespace, String(row.parent)), fkid: row.fkid }))));
}

/** A name as SQLite matches a table name: without regard to ASCII case. @param {string} name */
const tableNameKey = (name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * The table renames `steps` perform, as one function from a table name to
 * the name the steps leave it under: every `ddl` or `sql` step that is
 * exactly `ALTER TABLE <name> RENAME TO <name>` (quoted, bare or
 * schema-qualified), applied in step order, so a chain of renames ends
 * where its last one does. A `rebuild` or `table` step renames only its own
 * temporary table, which no violation read before it names.
 * @param {readonly any[]} steps
 * @returns {(name: any) => any}
 */
function renamesOf(steps) {
  /** @type {[string, string][]} */
  const renames = [];
  for (const step of steps) {
    if ((step?.kind !== 'ddl' && step?.kind !== 'sql') || typeof step.sql !== 'string') continue;
    const tokens = sqlTokens(step.sql);
    if (tokens.at(-1)?.kind === 'symbol' && tokens.at(-1)?.value === ';') tokens.pop();
    const keyword = (/** @type {number} */ at, /** @type {string} */ value) => isKeyword(tokens[at], value);
    const name = (/** @type {number} */ at) =>
      (tokens[at]?.kind === 'word' || tokens[at]?.kind === 'identifier' ? tokens[at].value : undefined);
    const at = tokens[3]?.kind === 'symbol' && tokens[3].value === '.' ? 4 : 2;
    const from = name(at), to = name(at + 3);
    if (keyword(0, 'ALTER') && keyword(1, 'TABLE') && keyword(at + 1, 'RENAME') && keyword(at + 2, 'TO')
      && from !== undefined && to !== undefined && tokens.length === at + 4) renames.push([tableNameKey(from), to]);
  }
  return (name) => {
    let current = name;
    for (const [from, to] of renames) if (typeof current === 'string' && tableNameKey(current) === from) current = to;
    return current;
  };
}

/**
 * The table a `ddl` or `sql` step drops: exactly `DROP TABLE [IF EXISTS]
 * <name>` (quoted, bare or schema-qualified), as `renamesOf` reads a rename;
 * `undefined` for any other step.
 * @param {any} step @returns {string | undefined}
 */
function droppedTableOf(step) {
  if ((step?.kind !== 'ddl' && step?.kind !== 'sql') || typeof step.sql !== 'string') return undefined;
  const tokens = sqlTokens(step.sql);
  if (tokens.at(-1)?.kind === 'symbol' && tokens.at(-1)?.value === ';') tokens.pop();
  if (!isKeyword(tokens[0], 'DROP') || !isKeyword(tokens[1], 'TABLE')) return undefined;
  let at = isKeyword(tokens[2], 'IF') && isKeyword(tokens[3], 'EXISTS') ? 4 : 2;
  if (tokens[at + 1]?.kind === 'symbol' && tokens[at + 1].value === '.') at += 2;
  const name = tokens[at]?.kind === 'word' || tokens[at]?.kind === 'identifier' ? tokens[at].value : undefined;
  return tokens.length === at + 1 ? name : undefined;
}

/**
 * The violations `after` holds beyond `before`, compared as whole rows and
 * counted: a WITHOUT ROWID table's violations carry no rowid, so two of
 * them read alike, and one fixed while another appears is still one new.
 *
 * A rename between the two reads changes no reference, so rows compare
 * under the names the renames leave: a `before` row's table through
 * `names.table` (the renames since it was read), and the parent of both
 * through `names.parent` (every rename so far) — a parent is the table
 * its child's `REFERENCES` clause spells, and a rename made with
 * `legacy_alter_table` on (the setting a link that rebuilds runs under)
 * leaves that clause spelling the old name until the child is rebuilt.
 * The rows answered are `after`'s own. `byTable` compares a row by its table
 * and parent alone: a table rebuilt between the two reads numbers its rows
 * and its foreign keys anew.
 * @param {any[] | null} before @param {any[]} after
 * @param {{ table?: (name: any) => any, parent: (name: any) => any, byTable?: boolean }} names
 * @returns {any[]}
 */
function introducedViolations(before, after, names) {
  const { table = (/** @type {any} */ name) => name, parent, byTable = false } = names;
  const keyOf = (/** @type {any} */ row, /** @type {boolean} */ earlier) => JSON.stringify({ ...(byTable ? {} : row),
    table: earlier ? table(row.table) : row.table, parent: parent(row.parent) });
  const seen = new Map();
  for (const row of before ?? []) {
    const key = keyOf(row, true);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const introduced = [];
  for (const row of after) {
    const key = keyOf(row, false);
    const left = seen.get(key) ?? 0;
    if (left > 0) seen.set(key, left - 1);
    else introduced.push(row);
  }
  return introduced;
}

/**
 * Run one migration's steps against a connection.
 * @param {any} connection
 * @param {any} migration
 * @param {{ batchSize: number, onProgress?: Function, namespace?: string, replanTables?: boolean, expressions?: any, upgradeRendered?: boolean, check?: Function }} options - `namespace`: the store
 *   namespace whose tables the steps run over; `replanTables: false` (the shadow's replay) runs a namespace's table plans and
 *   upgrades without rendering them again, as the primary's run does before each; `upgradeRendered` an upgrade rendered again already
 * @returns {any} value-or-promise
 */
function runSteps(connection, migration, options) {
  // an upgrade planned in a namespace runs where the planner renders it again
  // from the namespace's catalog, here and now, as a guarded table step does
  if (options.namespace !== undefined && options.replanTables !== false && migration.upgrade !== undefined && options.upgradeRendered !== true) {
    return chain(upgradeDifference(connection, migration, options.namespace, options.expressions), (difference) => {
      if (difference !== null)
        throw refuse('JD0021', `migration '${migration.id}' ${difference}`);
      return runSteps(connection, migration, { ...options, upgradeRendered: true });
    });
  }
  const dialect = connection.dialect;
  const q = dialect.quoteIdentifier;
  // a namespace's run executes each step under its own tables' names: the
  // text the planner rendered, each object it names behind the prefix
  const namespace = options.namespace;
  const link = linkStatements(migration, dialect, namespace);
  const executed = link.sql;
  const tableOf = (/** @type {string} */ name) => physicalName(namespace, name);
  /** The references a rebuild left broken for a table a later rebuild of the
   * link spells anew (a retyped key's referencing table): the violations read
   * before that rebuild, and its step, against which a later rebuild's
   * references are judged. @type {{ before: any[], at: number } | null} */
  let held = null;
  return inOrder(migration.steps.length, (i) => {
    // the cancellation boundary between steps: a refusal here rolls the
    // migration in flight back whole, as any step failure does
    if (options.check !== undefined) options.check();
    const current = migration.steps[i];
    const fail = (reason, cause, verdict = verdictOf(cause)) => {
      throw Object.assign(refuse('JD0023',
        `migration '${migration.id}' step ${i} (${current.kind}) failed: ${reason}`,
        cause), verdict);
    };
    // every step is its own savepoint inside the migration transaction, and
    // whatever it meets leaves it classified (stepFailed)
    return attempt(() => connection.transaction(() => {
      if (current.kind === 'table') {
        if (namespace === undefined) return applyTableMigration(connection, current.plan);
        // a namespace runs the plan planTableMigration renders again there, from
        // the definition and options it records, over the source it holds
        return chain(options.replanTables === false ? null : tablePlanDifference(connection, current.plan, namespace), (difference) => {
          if (difference !== null) {
            throw refuse('JD0021', `migration '${migration.id}' step ${i} (table) ${difference}, which namespace '${namespace}' `
              + `does not run: ${NAMESPACE_CHAIN_RULE}`);
          }
          return applyTableMigration(connection, current.plan, { namespace });
        });
      }
      if (current.kind === 'host') return runHostStep(connection, migration, i, current, options);
      if (current.kind === 'ddl' || current.kind === 'sql') {
        // 'sql' is a DATA step spelled directly (§9.4): same execution
        // as ddl, distinct on purpose — dry-run always shows it, and a
        // reviewer reads intent from the kind
        try {
          const recorded = link.recorded(current.sql);
          const ran = connection.exec(executed(current.sql));
          return recorded === null ? ran : chain(ran, () => connection.exec(recorded));
        }
        catch (cause) {
          return fail(/** @type {Error} */ (cause).message, /** @type {Error} */ (cause));
        }
      }
      if (current.kind === 'rebuild') {
        // the documented ALTER TABLE procedure (§10): create the new
        // shape under the temporary name, copy, drop, rename, recreate
        // indexes, then PRAGMA foreign_key_check INSIDE the
        // transaction — a reference the rebuild broke fails the migration,
        // one broken before it began is not the rebuild's doing, and
        // neither is a parent an earlier step renamed, which the rebuilt
        // REFERENCES clause names by its new name. PostgreSQL has no such
        // check and names the primary key afterwards (nameRebuiltKey)
        const temporary = link.temporary(current.table), table = tableOf(current.table);
        const renamedSoFar = renamesOf(migration.steps.slice(0, i));
        const statements = [
          ...current.create.map(executed),
          executed(current.copy),
          dialect.ddl.dropTable(table),
          dialect.ddl.renameTable(temporary, table),
          ...current.indexes.map(executed),
        ];
        const dropAt = current.create.length + 1;
        // PostgreSQL refuses to drop a table another object depends on, and a
        // rebuild re-points nothing: a foreign key (another entity's, or the
        // temporary table's copy of a self-reference), a view, a rule — the
        // server's own detail names it, whatever its kind
        const referenced = (/** @type {any} */ cause) => (cause?.code !== '2BP01' ? cause : Object.assign(refuse('JD0023',
          `migration '${migration.id}' step ${i} (rebuild) failed: a PostgreSQL rebuild of an entity that another object `
          + `depends on is not supported: the old '${current.table}' cannot be dropped while `
          + `${typeof cause.detail === 'string' && cause.detail !== '' ? cause.detail.split('\n').join('; ') : 'other objects depend on it'}`,
          cause), verdictOf(cause)));
        /** @type {any[] | null} */
        let before = null;
        // a reference from a table a later rebuild of the link spells anew is
        // judged after that rebuild: a key and the column that references it
        // are retyped in two steps, and match again only once both are. One
        // from a table a later step drops goes with it; what is still broken
        // when the link ends, the link's own check refuses
        const later = new Set(migration.steps.slice(i + 1).flatMap((/** @type {any} */ s) => (s.kind === 'rebuild' ? [s.table]
          : droppedTableOf(s) ?? [])).map((/** @type {any} */ table) => tableNameKey(table)));
        const since = held;
        const runNext = (j) => {
          if (j >= statements.length) {
            if (before === null) return dialect.name === 'postgres' ? nameRebuiltKey(connection, table) : null;
            return chain(foreignKeyViolations(connection, namespace), (after) => {
              const introduced = introducedViolations(before, /** @type {any[]} */ (after), since === null
                ? { parent: renamedSoFar } : { table: renamesOf(migration.steps.slice(since.at, i)), parent: renamedSoFar, byTable: true });
              const violations = introduced.filter((/** @type {any} */ row) => !later.has(tableNameKey(String(row.table))));
              if (violations.length > 0) {
                fail(`foreign_key_check found ${violations.length} broken reference(s) `
                  + `after rebuilding '${current.table}' `
                  + `(first: ${JSON.stringify(violations[0])})`, undefined, { class: 'constraint', retryable: false });
              }
              held = introduced.length > 0 ? since ?? { before: /** @type {any[]} */ (before), at: i } : null;
              return null;
            });
          }
          // a statement that throws is named the step's failure here, once: the
          // statements after it run outside this catch, so a failure of theirs
          // is not named again
          let ran;
          try {
            ran = attempt(() => connection.exec(statements[j]), (cause) => (j === dropAt ? referenced(cause) : cause));
          }
          catch (cause) {
            return fail(/** @type {Error} */ (cause).message, /** @type {Error} */ (cause));
          }
          return chain(ran, () => runNext(j + 1));
        };
        if (since !== null) {
          before = since.before;
          return runNext(0);
        }
        return chain(foreignKeyViolations(connection, namespace), (rows) => { before = rows; return runNext(0); });
      }
      if (current.kind === 'derive') {
        // recompute stored derived columns from the documents already
        // present — the branch where a derived column is an ordinary
        // one the store writes, so an ALTER that adds it leaves every
        // existing row NULL until this runs
        const columns = current.columns;
        const assignments = columns.map((column, at) =>
          `${q(column.name)} = ${dialect.parameterRef(at + 1, column.name)}`);
        const updateSql = `UPDATE ${q(tableOf(current.collection))} SET ${assignments.join(', ')} `
          + `WHERE ${dialect.rowIdentity()} = ${dialect.parameterRef(columns.length + 1, 'rid')}`;
        let derivedRows = 0;
        return useStatementOnce(connection, updateSql, (update) =>
          chain(walkRows(connection, tableOf(current.collection), options.batchSize, (rows) =>
            chain(sequentially(rows, (row) =>
              chain(update.run([...derivedValuesOf(columns, JSON.parse(row.doc)), row.rid]), () => { derivedRows++; })),
            () => { options.onProgress?.({
              migration: migration.id,
              collection: current.collection,
              derived: derivedRows,
            }); }), false, null, options.check), () => derivedRows));
      }
      if (current.kind === 'jslt') {
        const stepEntity = entityStepMapping(options, current.collection, current, dialect);
        const operation = compileDocumentStep(current, i, {
          migrationId: migration.id,
          compileJslt: compileStepJslt,
          compileQuery: compileStepQuery,
          keys: stepEntity === null ? [] : stepEntity.mapping.keys,
        });
        if (stepEntity?.mapping.document === false) {
          return transformPhysicalRows(connection, stepEntity, operation, {
            batchSize: options.batchSize, runtime: options.runtime, check: options.check,
            onProgress: options.onProgress, migration: migration.id, collection: current.collection,
          });
        }
        // an entity row is transformed WHOLE: the mapped columns fold in
        // before the stylesheet and split out after it (documentWriter)
        const mapping = stepEntity?.mapping ?? null;
        let transformed = 0;
        return documentWriter(connection, current.collection, current, stepEntity, options, (write) =>
          chain(walkRows(connection, tableOf(current.collection), options.batchSize, (rows) =>
            chain(sequentially(rows, (row) => {
              const doc = mapping === null ? JSON.parse(row.doc) : mergeEntityRow(mapping, row, 'doc');
              return chain(write(operation.apply(doc, row.rid), row.rid), () => { transformed++; });
            }), () => { options.onProgress?.({
              migration: migration.id,
              collection: current.collection,
              transformed,
            }); }), false, mapping, options.check), () => transformed));
      }
      // kind === 'query': the assertion step
      const assertionMapping = entityStepMapping(options, current.collection, current, dialect)?.mapping ?? null;
      const operation = compileDocumentStep(current, i, {
        migrationId: migration.id,
        compileJslt: compileStepJslt,
        compileQuery: compileStepQuery,
        assertionBounds: options.assertionBounds,
      });
      const assertOver = operation.assert;
      const readDoc = (row) => (assertionMapping === null
        ? JSON.parse(row.doc)
        : mergeEntityRow(assertionMapping, row, 'doc'));

      const counted = assertionMapping === null ? assertionProvider(current.assert, current.collection, operation.shape) : null;
      // the native count compares text by the file's BINARY order, which is
      // code point order only over UTF-8: over a UTF-16 file the step reads
      // its documents through the engine instead
      return chain(counted === null ? null : nonCodePointEncoding(connection), (encoding) => {
        const provider = encoding === null ? counted : null;
        options.onAssertionPlan?.({ ...operation.plan, ...(provider === null ? {} : {
          strategy: 'provider', reason: 'the existing query planner proves a native count without assuming an intermediate schema',
        }) });
        if (provider !== null) {
          const engine = createQueryEngine({
            connection: { ...connection, prepare: (sql, metadata) => temporaryStatement(connection, sql, metadata) },
            state: createQueryState(),
            collection: { name: current.collection, schema: { type: 'object' }, docPath: '' },
            physicalPlan: { table: tableOf(current.collection), keyColumn: 'key', docColumn: 'doc', columnByCanonical: new Map() },
          });
          return chain(engine.execute(provider, { strict: true }), operation.accept);
        }

        if (operation.fold !== null) {
          // Consume operand items in row order through the query engine's
          // shared state: regrouping floating-point batch totals is unsound.
          let accumulated = operation.fold.start();
          let folded = 0;
          return chain(walkRows(connection, tableOf(current.collection), options.batchSize, (rows) => {
            accumulated = operation.fold.combine(accumulated, rows.map(readDoc));
            folded += rows.length;
            options.onProgress?.({
              migration: migration.id,
              collection: current.collection,
              asserted: folded,
            });
          }, false, assertionMapping, options.check), () => operation.fold.finish(accumulated));
        }

        if (!operation.perDocument) {
          // materializing: the answer needs every document at once. That is
          // a cost, so it is bounded and the bound is crossed BEFORE the
          // excess is held — the walk stops at the row that would break it
          const guard = createAssertionBoundGuard(options.assertionBounds, current.collection,
            `the assertion of migration '${migration.id}' step ${i}`);
          const gathered = [];
          return chain(walkRows(connection, tableOf(current.collection), options.batchSize, (rows) => {
            for (const row of rows) {
              const doc = readDoc(row);
              guard.admit(doc, typeof row.doc === 'string' ? row.doc : undefined);
              gathered.push(doc);
            }
          }, false, assertionMapping, options.check), () => assertOver(gathered));
        }
        // per-document: walk in keyset batches like every other step,
        // failing fast at the first batch that violates
        let asserted = 0;
        return walkRows(connection, tableOf(current.collection), options.batchSize, (rows) => {
          const docs = rows.map(readDoc);
          assertOver(docs);
          asserted += docs.length;
          options.onProgress?.({
            migration: migration.id,
            collection: current.collection,
            asserted,
          });
        }, false, assertionMapping, options.check);
      });
    }), (error) => stepFailed(migration, i, current.kind, error));
  });
}

/**
 * Validate the final state against the target model on this
 * connection: physical shape, schema conformance of every stored
 * document (when a `compileSchema` hook is provided — the real-data
 * widening/narrowing FACT), and key-column consistency for
 * caller-keyed collections.
 * @param {any} connection
 * @param {any} model
 * @param {{ compileSchema?: Function, batchSize: number }} options
 * @returns {any} value-or-promise
 */
function validateTargetState(connection, model, options) {
  const collections = [...normalizeModel(model, options.expressions).values()];
  const entities = [...normalizeEntities(model).values()];
  const dialect = connection.dialect;
  // one mapping of the target, and one read of the namespace's catalog for
  // every physical entity, as the open verifies them: a read of the whole
  // database per entity made the statements grow with entities × tables
  const mapping = explainMapping(model);
  const catalog = namespaceSchema(withNamespaceCatalog(connection, entities
    .filter((entity) => entity.physical !== null).map((entity) => mapping.entities[entity.name].table)));
  // entity tables carry no 'key' column; the batched walk goes by row
  // identity and validates every stored document against the target
  const verifyEntity = (/** @type {number} */ i) => {
    const entity = entities[i];
    const validate = options.compileSchema !== undefined
      ? options.compileSchema(entity.schema)
      : null;
    if (validate === null && entity.physical === null) return null;
    // the WHOLE document — mapped columns folded in — is what the target
    // schema judges; the rest-document alone failed every entity whose
    // required members are columns, so a pure widening could not land
    const entityMapping = mapping.entities[entity.name];
    return chain(entity.physical === null ? null : chain(catalog(entityMapping.table), (schema) =>
      verifyPhysical(connection, planEntity(entity.name, entityMapping, mapping, dialect).physical, schema)), () =>
      walkRows(connection, entityMapping.table, options.batchSize, (rows) => {
      for (const row of rows) {
        const outcome = validate === null ? true : validate(mergeEntityRow(entityMapping, row, 'doc'));
        const valid = outcome === true || outcome?.valid === true;
        if (!valid) {
          throw refuse('JD0021',
            `entity '${entity.name}': a stored document (row ${row.rid}) does not `
            + 'validate against the target schema — a narrowing needs a data transform');
        }
      }
    }, false, entityMapping));
  };
  // one read of each catalog serves every collection's table, as at the open:
  // the steps have run, and verifying a table changes none
  const columnMapping = mappingFor(connection, options.expressions);
  const plans = collections.map((collection) => planCollection(collection.name, collection, dialect, columnMapping));
  const reading = withNamespaceCatalog({ ...connection, prepare: (/** @type {string} */ sql, /** @type {any} */ metadata) =>
    temporaryStatement(connection, sql, metadata) }, plans.map((plan) => plan.table));
  const verifyNext = (/** @type {number} */ i) => {
    const collection = collections[i];
    const plan = plans[i];
    const validate = options.compileSchema !== undefined
      ? options.compileSchema(collection.schema)
      : null;
    return chain(verifyShape(reading, plan, collection.name, collection.docPath), () =>
      walkRows(connection, plan.table, options.batchSize, (rows) => {
        for (const row of rows) {
          const doc = JSON.parse(row.doc);
          if (validate !== null) {
            const outcome = validate(doc);
            const valid = outcome === true || outcome?.valid === true;
            if (!valid) {
              throw refuse('JD0021',
                `collection '${collection.name}': the stored document under key `
                + `'${String(row.k)}' does not validate against the target schema — `
                + 'a narrowing needs a data transform');
            }
          }
          if (collection.keySegments !== null) {
            let node = doc;
            for (const segment of collection.keySegments) node = node?.[segment.name];
            // the stored key text names the document's key: equal, its
            // canonical text, or the spelling an earlier node write stored
            // for a number ('1.0') — never "a transform changed the key"
            if (!storedKeyMatches(node, row.k)) {
              throw refuse('JD0023',
                `collection '${collection.name}': a transform changed the key member `
                + `of '${String(row.k)}' — key changes are not supported in ${MIGRATION_VERSION}`);
            }
          }
        }
      }));
  };
  return chain(inOrder(collections.length, verifyNext), () => inOrder(entities.length, verifyEntity));
}

/** One target-model acceptance owner for apply, adoption and the replay boundary. */
function acceptMigrationModel(connection, model, options, driver, physical, target) {
  if (model === undefined) return null;
  return chain(validateTargetState(connection, model, options), () => {
    const entities = normalizeEntities(model);
    if (entities.size === 0 || physical || target !== undefined || [...entities.values()].some((entity) => entity.physical)) return null;
    if (typeof driver?.open !== 'function') throw refuse('JD0021', 'borrowed model comparison requires shadowDriver or a complete physicalTarget');
    if (connection.dialect.capabilities.declaredSqlText !== true)
      return chain(acceptJoinTables(connection, model), () => acceptTables(connection, model, options.expressions));
    return chain(compareShapeToModel(driver, connection, model, options.registerFunctions, options.expressions, options.shadowCache), (difference) => {
      if (difference !== null) throw refuse('JD0023', `the migrated shape does not equal the target model's: ${difference}`);
    });
  });
}

/**
 * On an engine that keeps no CREATE text to compare (PostgreSQL), every table
 * the store owns as a link leaves it, verified as the next open verifies it
 * ({@link ownedTableDrift}): a link that leaves one the open would refuse — a
 * column, an index, a CHECK, a foreign key or a program no release planned,
 * one it names or one a hand edit left that an ordinary link does not touch,
 * a trigger the model does not declare — is refused `JD0023` before it
 * commits, as SQLite's shape comparison refuses it. A program an earlier
 * release planned passes, as the open opens it, and a table the database does
 * not hold is the next open's to create.
 * @param {any} connection @param {any} model @param {Record<string, any> | undefined} expressions
 * @returns {any} value-or-promise
 */
function acceptTables(connection, model, expressions) {
  return chain(ownedTableDrift(connection, model, expressions, true), (difference) => {
    if (difference !== null) {
      throw refuse('JD0023', `the migrated shape does not equal the target model's: ${difference}; the next open `
        + 'would refuse the table (JD0002), so nothing was changed');
    }
  });
}

/**
 * Whether the database already holds what a pending link makes, so the run
 * records it without running its steps (MIGRATION-FORMAT §3): a link of this
 * format (its target model in `identity.to`), no physical layout, and every
 * step a planned `ddl` statement that a fresh store of the target model runs
 * — a table, its columns and indexes, and an index a table may go without
 * and still verify (a join table's index over its second key column, the
 * indexes beside a declared one that key a kind or a double) only where the
 * table holds it — with every table the target's store owns verified as its
 * next open verifies it ({@link tablesDrift}). A writable
 * open of the target model creates a missing table and adds a declared
 * non-unique index in place, so the link it got ahead of finds them there. A
 * link that holds sql, host or data steps beside such statements, over a
 * database that holds its target, runs (`'other steps'`): its other steps may
 * move data, or make room for a planned one, which no reading of the tables
 * answers for, and a step that fails there says why and what to drop
 * ({@link heldStepFailure}). A link to its own from-model is never held. `false`
 * for every other link, which runs as it always did.
 * @param {any} connection - the migration's transaction scope
 * @param {any} migration
 * @param {Record<string, any> | undefined} expressions
 * @returns {any} value-or-promise of `boolean | 'other steps'`
 */
function heldByStore(connection, migration, expressions, namespace = undefined) {
  // a namespace's link executes, and is held by, the text under its own names
  const planned = migration.steps.filter((/** @type {any} */ step) => step.kind === 'ddl')
    .map((/** @type {any} */ step) => ({ ...step, sql: physicalSql(namespace, step.sql, undefined, connection.dialect.maxIdentifierBytes) }));
  // an open of a link's own from-model reaches nothing ahead of a link to that model
  if (planned.length === 0 || migration.physical || migration.$migration !== '0.2'
    || typeof migration.identity?.to !== 'string' || migration.identity.from === migration.identity.to) return false;
  const dialect = connection.dialect;
  let tables;
  try { tables = ownedTablesOf(connection, inNamespace(JSON.parse(migration.identity.to), namespace), expressions); }
  catch (error) {
    if (error instanceof DbCompileError) return false;
    throw error;
  }
  const plans = [...tables.plans.values(), ...tables.entityPlans.values()];
  const created = new Set();
  /** The indexes a table may go without and still verify, by their statements. @type {Map<string, { table: string, index: string }>} */
  const optional = new Map();
  for (const plan of plans) {
    for (const sql of plan.createSql ?? []) created.add(sql);
    // an index over a string nothing bounds, as a link an earlier release planned creates it
    for (const index of plan.expected?.indexes ?? []) if (index.prefixed !== undefined) created.add(dialect.ddl.createIndex({ ...index, table: plan.table, prefixed: undefined }));
    for (const index of plan.kindIndexes ?? []) created.add(kindIndexSql(dialect, plan.table, index, { whole: true }));
    for (const index of plan.orderIndexes ?? []) created.add(orderIndexSql(dialect, plan.table, index, true));
    for (const column of plan.generated ?? []) created.add(dialect.ddl.addGeneratedColumn({ table: plan.table, docColumn: plan.docColumn, column }));
    const beside = [...(plan.expected?.indexes ?? []).filter((/** @type {any} */ index) => index.legacyAbsent === true)
      .map((/** @type {any} */ index) => [dialect.ddl.createIndex({ ...index, table: plan.table }), index.name]),
    ...(plan.orderIndexes ?? []).flatMap((/** @type {any} */ index) => [false, true].map((whole) => [orderIndexSql(dialect, plan.table, index, whole), index.name])),
    ...(plan.kindIndexes ?? []).flatMap((/** @type {any} */ index) => [false, true].map((whole) => [kindIndexSql(dialect, plan.table, index, { whole }), index.name]))];
    for (const [sql, index] of beside) optional.set(sql, { table: plan.table, index });
  }
  // a container key's column and triggers come with a step that adds the column, which no fresh store runs
  if (!planned.every((/** @type {any} */ step) => created.has(step.sql))) return false;
  const besides = planned.filter((/** @type {any} */ step) => optional.has(step.sql)).map((/** @type {any} */ step) => optional.get(step.sql));
  const byTable = plans.filter((plan) => besides.some((index) => index.table === plan.table));
  return chain(missingIndexes(connection, byTable, (plan) => besides.filter((index) => index.table === plan.table)), (missing) =>
    missing.length > 0 ? false : chain(tablesDrift(connection, tables, false, true), (difference) => {
    if (difference !== null) return false;
    return migration.steps.every((/** @type {any} */ step) => step.kind === 'ddl') ? true : 'other steps';
  }));
}

/**
 * A link's step failure where the database held the link's target before its
 * steps ran ({@link heldByStore}'s `'other steps'`): the refusal it was, with
 * what a writable open of the target did and the way on.
 * @param {any} error
 * @returns {any} the error to raise
 */
function heldStepFailure(error) {
  if (!(error instanceof DbCompileError) || error.code !== 'JD0023') return error;
  return Object.assign(refuse('JD0023', `${error.reason}; the database held the link's target model before its steps ran, `
    + 'which a writable open of it reaches ahead of the link, and a link with steps other than planned ones is not '
    + "recorded unrun: drop what the open added (what the link's planned steps create) and run the link again", error.cause),
  { class: error.class, retryable: error.retryable });
}

/**
 * The tables a model's store owns — its collections', its entities' and its
 * join tables' — planned as the open plans them, on `connection`'s dialect and
 * mapping: a physical layout is the application's table and has no plan here.
 * A table whose plan calls the host's index functions is planned with them
 * (`expressions`), as its open is; without them it is refused `JD0004`, as its
 * open refuses it. The model may be history (a from-model, an adopted one),
 * planned as history.
 * @param {any} connection @param {any} model @param {Record<string, any> | undefined} expressions
 * @returns {{ collections: Map<string, any>, plans: Map<string, any>, entities: Map<string, any>,
 *   entityPlans: Map<string, any>, mapping: any }} `mapping` is the entity mapping, `null` for a model without owned entities
 */
function ownedTablesOf(connection, model, expressions) {
  const dialect = connection.dialect;
  const mapping = mappingFor(connection, expressions);
  return asHistory(() => {
    const collections = normalizeModel(model, expressions);
    const plans = new Map([...collections].map(([name, collection]) => [name, planCollection(name, collection, dialect, mapping)]));
    const entities = new Map([...normalizeEntities(model)].filter(([, entity]) => entity.physical === null));
    /** @type {Map<string, any>} */
    const entityPlans = new Map();
    const entityMapping = entities.size > 0 ? explainMapping(model) : null;
    if (entityMapping !== null) {
      for (const name of entities.keys())
        entityPlans.set(name, planEntity(name, entityMapping.entities[name], entityMapping, dialect, { deferCycles: true, expressions }));
      for (const name of Object.keys(entityMapping.joinTables))
        entityPlans.set(name, planJoinTable(name, entityMapping.joinTables[name], entityMapping, dialect));
    }
    return { collections, plans, entities, entityPlans, mapping: entityMapping };
  });
}

/**
 * What a copy between two stores of one model reads of it on `connection`
 * (`transfer.js`): the tables its store owns in `namespace`, planned as
 * {@link ownedTablesOf} plans them there, and each entity the model maps to
 * the application's own table (a physical layout) with its layout as the
 * mapping names it in `namespace`: the table, its key members in order and
 * its declared columns, each with its codec.
 * @param {any} connection @param {any} model @param {string | undefined} namespace
 * @param {Record<string, any> | undefined} expressions
 * @returns {{ physical: { name: string, layout: any }[], tables: ReturnType<typeof ownedTablesOf> }}
 */
export function transferTablesOf(connection, model, namespace, expressions) {
  const scoped = inNamespace(model, namespace);
  const names = [...asHistory(() => normalizeEntities(scoped)).values()]
    .filter((entity) => entity.physical !== null).map((entity) => String(entity.name));
  const mapping = names.length === 0 ? null : asHistory(() => explainMapping(scoped));
  const physical = names.map((name) => ({ name, layout: mapping.entities[name] }));
  return { physical, tables: ownedTablesOf(connection, scoped, expressions) };
}

/**
 * The first way the tables `connection` holds in `namespace` depart from
 * the shape `model` plans there, or `null`: the comparison a status read
 * against a model makes ({@link compareShapeToModel}), for a caller that
 * holds the model but not the chain that reached it.
 * @param {any} driver - the reference a SQLite shape is planned on
 * @param {any} connection @param {any} model @param {string | undefined} namespace
 * @param {((connection: any) => any) | undefined} registerFunctions
 * @param {Record<string, any> | undefined} expressions
 * @returns {any} value-or-promise of `string | null`
 */
export function modelShapeDrift(driver, connection, model, namespace, registerFunctions, expressions) {
  return compareShapeToModel(driver, connection, inNamespace(model, namespace), registerFunctions, expressions);
}

/**
 * The CHECKs a model declares on the tables its store owns, planned on
 * `connection` as {@link ownedTablesOf} plans them, in the form a store's own
 * introspection compares them (`introspect.js` `introspectDeclared`): what
 * `jaren-db introspect --model` reads a database against.
 * @param {any} connection @param {any} model
 * @returns {{ collections: Map<string, Set<string>>, entities: Map<string, Map<string, readonly unknown[]>> }}
 */
export function declaredChecksOfModel(connection, model) {
  const { plans, entityPlans, mapping } = ownedTablesOf(connection, model, undefined);
  return declaredChecksOf(plans, entityPlans, mapping);
}

/**
 * On an engine that keeps no CREATE text to compare (PostgreSQL), the first
 * way a table the model's store owns — a collection's, an entity's, a join
 * table — departs from what the next open verifies ({@link verifyModelTables},
 * planned as the open plans it): `<kind> '<table>': <why>`, a table the
 * database does not hold too unless `absentIsOpen` leaves it to the next
 * open, or `null`. A physical layout is the
 * application's table, read by {@link physicalLayoutDrift}. The tables are
 * planned as {@link ownedTablesOf} plans them.
 * @param {any} connection @param {any} model @param {Record<string, any> | undefined} expressions
 * @param {boolean} [absentIsOpen]
 * @returns {any} value-or-promise of `string | null`
 */
function ownedTableDrift(connection, model, expressions, absentIsOpen = false) {
  return tablesDrift(connection, ownedTablesOf(connection, model, expressions), absentIsOpen, false);
}

/**
 * The first way the `tables` planned ({@link ownedTablesOf}) depart from what
 * the next open verifies, or `null` ({@link ownedTableDrift}).
 * @param {any} connection @param {any} tables @param {boolean} absentIsOpen
 * @param {boolean} inTransaction - read in the transaction the caller holds
 * @returns {any} value-or-promise of `string | null`
 */
function tablesDrift(connection, tables, absentIsOpen, inTransaction) {
  const departures = new WeakSet();
  /** @param {string} difference @returns {never} */
  const departed = (difference) => {
    const error = new DbCompileError('JD0002', difference);
    departures.add(error);
    throw error;
  };
  /** @param {any} error */
  const settle = (error) => {
    if (!departures.has(error)) throw error;
    return String(error.reason);
  };
  let out;
  try { out = verifyModelTables(connection, tables, departed, absentIsOpen, inTransaction); }
  catch (error) { return settle(error); }
  return isThenable(out) ? out.then(() => null, settle) : null;
}

/**
 * On an engine that keeps no CREATE text to compare (PostgreSQL), the
 * model's join tables as a migration leaves them, verified as the next
 * open verifies them ({@link verifyShape}): a link that leaves one the
 * open would refuse (`JD0002`) — a rename an earlier release planned,
 * which leaves the index over the second key column under the table's
 * old name — is refused `JD0023` before it commits, as SQLite's shape
 * comparison refuses it. A join table the database does not hold is
 * created by the open.
 * @param {any} connection @param {any} model
 * @returns {any} value-or-promise
 */
function acceptJoinTables(connection, model) {
  const dialect = connection.dialect;
  const plans = joinPlansOf(model, dialect);
  const refusal = (/** @type {string} */ difference) => {
    throw refuse('JD0023', `the migrated shape does not equal the target model's: ${difference}; the next open `
      + 'would refuse the table (JD0002), so nothing was changed: plan the link again with this release, which '
      + 'renames a join table\'s index with it, or bring the table to the model in a sql step before the link ends');
  };
  const next = (/** @type {number} */ i) => {
    const plan = plans[i];
    return chain(connection.prepare(dialect.introspect.tableExists()), (exists) =>
      chain(exists.get([plan.table]), (row) => (row === undefined ? null
        : verifyShape(connection, plan, plan.table, '', 'entity', refusal))));
  };
  return inOrder(plans.length, next);
}

/** Read every normal receipt field and raw side payload without changing either.
 * Numeric fields are database-produced decimal text, including rowid/rid.
 * @param {{driver?: any, path?: string, connection?: any, namespace?: string}} target
 * @param {{signal?: AbortSignal, deadline?: number, runtime?: any}} [options]
 * @returns {any} Synchronous for borrowed synchronous connections; promised when owned,
 *   every admission refusal included. */
export function migrationHistory(target, options = {}) {
  checkMigrationTarget(target);
  const names = engineNames(target.namespace);
  let check;
  try {
    readOptions(options, ['runtime', 'signal', 'deadline'], 'migrationHistory()');
    readMigrationControls(options, 'migrationHistory()');
    const runtime = resolveRuntime(options.runtime);
    check = () => refuseCancelled({ signal: options.signal, deadline: options.deadline }, runtime.now,
      { abortCode: 'JD2080', aborted: 'it ran', passed: 'the history read ran', ran: 'no receipt changed' });
    check();
  }
  catch (error) { return admissionRefused(target, error); }
  return attempt(() => withMigrationConnection(target, (connection) => {
    if (connection.mustQueue) throw refuse('JD0021', 'history needs an exclusively available connection or its owning transaction scope');
    return chain(readMigrationHistory(connection, false, names), (observed) => { check(); return observed; });
  }), (error) => runFailure(error, 'the migration history could not be read'));
}

/** Attest exactly the complete applied legacy prefix and its current model.
 * Only side metadata is written; original history values and artifacts remain
 * unchanged. An identical attestation, including its original observation, is a no-op.
 * @param {{driver?: any, path?: string, connection?: any, namespace?: string}} target
 * @param {any[]} migrations
 * @param {{observed: any, model: any, physicalTarget?: any, shadowDriver?: any,
 * registerFunctions?: Function, compileSchema?: Function, expressions?: any,
 * batchSize?: number, runtime?: any, signal?: AbortSignal, deadline?: number}} options
 * @returns {any} `{adopted, unchanged}` receipt counts, value-or-promise; promised when
 *   owned, every admission refusal included. */
export function adoptMigrationHistory(target, migrations, options) {
  checkMigrationTarget(target);
  const names = engineNames(target.namespace);
  let check, header, expected, selectedTarget, batchSize;
  try {
    readOptions(options, ['observed', 'model', 'physicalTarget', 'shadowDriver', 'registerFunctions',
      'compileSchema', 'expressions', 'batchSize', 'runtime', 'signal', 'deadline'], 'adoptMigrationHistory()');
    readMigrationControls(options, 'adoptMigrationHistory()');
    if (!Array.isArray(migrations) || migrations.length === 0)
      throw new TypeError('adoptMigrationHistory needs the complete nonempty applied legacy migration list');
    if (options?.model === undefined || options?.observed === undefined)
      throw new TypeError('adoptMigrationHistory needs { observed, model }: a reviewed history observation and its current model');
    batchSize = options.batchSize ?? 500;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new TypeError('batchSize must be a positive safe integer');
    [migrations, options] = snapshotMigrationInputs(migrations, options);
    refuseRepeatedIds(migrations, 'adoptMigrationHistory()');
    // a namespace's later runs read every document of its chain: adopting one they refuse would
    // leave a history no run in the namespace can extend
    if (names.namespace !== undefined) refuseInNamespace(migrations, names.namespace);
    // an explicit target is admitted as given: `null` is refused, never read as absent
    if (options.physicalTarget !== undefined) physicalTargetOf(options.physicalTarget);
    checkHistoryObservation(options.observed);
    if (migrations.length !== options.observed.history.rows.length || migrations.some((migration) => migration?.$migration !== '0.1'))
      throw refuse('JD0022', 'adoption requires exactly the complete applied legacy 0.1 prefix, with no pending tail');
    checkAppliedRows(options.observed, migrations);
    normalizeModel(options.model, options.expressions);
    normalizeEntities(options.model);
    selectedTarget = options.physicalTarget ?? migrations.at(-1)?.physical?.target;
    if (selectedTarget !== undefined) physicalTargetOf(selectedTarget);
    if (migrations.some((migration) => migration.physical) && selectedTarget === undefined)
      throw refuse('JD0021', 'adopting physical migration history requires its complete current physicalTarget');
    header = historyHeader(migrations.length, modelIdentity(options.model),
      selectedTarget === undefined ? null : canonicalizeJson(selectedTarget), JSON.stringify(options.model));
    if (migrations.at(-1).to !== hashContent(header.legacyModel))
      throw refuse('JD0020', 'the attested model does not match the legacy history boundary');
    checkHistoryChain(migrations, migrations.length, header, { model: options.model });
    expected = identityRows(migrations, options.observed.history.rows, header);
    const runtime = resolveRuntime(options.runtime);
    check = () => refuseCancelled({ signal: options.signal, deadline: options.deadline }, runtime.now,
      { abortCode: 'JD2080', aborted: 'its next receipt', passed: 'its next receipt', ran: 'no partial adoption committed' });
    check();
  }
  catch (error) { return admissionRefused(target, error); }
  return attempt(() => withMigrationConnection(target, (connection) => {
    if (connection.mustQueue) throw refuse('JD0021', 'adoption needs an exclusively available connection or its owning transaction scope');
    refuseNamespaceDialect(connection, names);
    return chain(migrationWriterSettings(connection, check), () => chain(registerDeriveFunctions(connection), () =>
      chain(options.registerFunctions?.(connection), () => writeTransaction(connection, (scope) => {
        check();
        return chain(lockMigration(scope, check), () => chain(readMigrationHistory(scope, true, names), (current) => {
          check();
          if (current.dialect !== options.observed.dialect || current.order !== options.observed.order
            || canonicalizeJson(current.history) !== canonicalizeJson(options.observed.history))
            throw refuse('JD0022', 'migration history changed since the supplied observation; observe and review it again');
          checkAppliedRows(current, migrations);
          if (current.identity.present) {
            checkHistoryIdentity(current, migrations);
            if (canonicalizeJson(current.identity.rows) !== canonicalizeJson(expected)
              || options.observed.identity.present && canonicalizeJson(options.observed.identity) !== canonicalizeJson(current.identity))
              throw refuse('JD0022', 'migration identity differs from this exact legacy attestation');
          }
          else if (options.observed.identity.present)
            throw refuse('JD0022', 'migration identity changed since the supplied observation');
          const accepted = chain(acceptMigrationModel(scope, inNamespace(options.model, names.namespace), { ...options, batchSize },
            options.shadowDriver ?? target.driver, migrations.at(-1).physical, selectedTarget), () => selectedTarget === undefined ? null
            : chain(comparePhysicalTarget(scope, selectedTarget, names.namespace), (difference) => {
              if (difference !== null) throw refuse('JD0023', `the adopted physical target differs: ${difference}`);
            }));
          return chain(accepted, () => {
            check();
            if (current.identity.present) return { adopted: 0, unchanged: migrations.length };
            return chain(scope.exec(historyStatements(scope.dialect, names).createIdentity), () =>
              chain(writeIdentityRows(scope, expected, check, names), () => chain(readMigrationHistory(scope, true, names), (recorded) => {
                check();
                checkHistoryIdentity(recorded, migrations);
                if (canonicalizeJson(recorded.history) !== canonicalizeJson(current.history)
                  || canonicalizeJson(recorded.identity.rows) !== canonicalizeJson(expected))
                  throw refuse('JD0022', 'adoption did not preserve its complete observed history and exact receipt set');
                return { adopted: migrations.length, unchanged: 0 };
              })));
          });
        }));
      }, options.signal))));
  }), (error) => runFailure(error, 'migration history could not be adopted'));
}

/**
 * Replay through the same history and transaction owner on a disposable
 * connection. The default initializer creates an empty model shape; an explicit
 * fixture can instead supply populated historical tables and programs. The
 * primary remains untouched until replay and target acceptance pass.
 * @param {any} primary
 * @param {any} driver
 * @param {string} shadowPath
 * @param {any} baseline
 * @param {any[]} migrations
 * @param {any} model - target model or undefined
 * @param {any} options
 * @param {any} replay
 * @param {import('./engine-metadata.js').EngineNames} names - the primary's history tables, which the shadow keeps too
 * @returns {any} value-or-promise
 */
function replayOnShadow(primary, driver, shadowPath, baseline, migrations, model, options, replay, names, inSchema = false) {
  const independent = { ...driver, open: (...args) => chain(driver.open(...args), (shadow) => {
    // An injected opener returning the borrowed primary never transfers its
    // ownership: reject before the cleanup bracket could close that handle.
    if (shadow === migrationOwnerOf(primary) || shadow.mustQueue)
      throw refuse('JD0021', 'shadow replay needs a different, exclusively available connection from the primary');
    return shadow;
  }) };
  /** The replay's run over `shadow`, in `namespace`. @param {any} shadow @param {string | undefined} namespace */
  const replayed = (shadow, namespace) => runMigration({ connection: shadow, namespace }, migrations, {
    batchSize: options.batchSize, assertionBounds: options.assertionBounds,
    onProgress: options.onProgress, onAssertionPlan: options.onAssertionPlan,
    expressions: options.expressions, compileSchema: options.compileSchema,
    physicalTarget: options.physicalTarget, signal: options.signal,
    deadline: options.deadline, runtime: options.runtime,
    baseline, model, shadow: false, shadowDriver: driver,
    shadowFixture: undefined, hosts: shadowHosts(options.hosts), shadowCache: options.shadowCache,
    registerFunctions: options.registerFunctions === undefined ? undefined
      : (reference) => reference === shadow ? null : options.registerFunctions(reference),
  }, replay, true);
  // the baseline as the earliest release created it: a join table
  // without the index over its second key column, and a collection without
  // the indexes beside its declared ones over a member of several kinds,
  // which a link an earlier release planned does not create, rename or drop
  // (a link this release plans creates them, and acceptance takes the table
  // either way)
  const holding = { columns: new Map(), bareJoins: 'all', bareKinds: true };
  // in the store's own schema: a namespace no relation of the schema is named
  // behind, inside one transaction that ends rolled back, so what the replay
  // created is gone however it ends — its connection lost included
  if (inSchema) {
    return withMigrationConnection({ driver: independent, path: shadowPath }, (shadow) =>
      chain(shadowNamespace(shadow), (namespace) => rolledBack(shadow, options.signal, (scope) =>
        chain(emptyShadowHistory(scope, engineNames(namespace)), () => chain(options.registerFunctions?.(scope), () =>
          chain(createShapeHolding(scope, inNamespace(baseline, namespace), options.expressions, holding), () => replayed(scope, namespace)))))));
  }
  return withMigrationConnection({ driver: independent, path: shadowPath }, (shadow) =>
    chain(verifyShadowOwnership(primary, shadow, driver, migrations.some((migration) => migration.physical?.dialect === 'postgres')), () => chain(emptyShadowHistory(shadow, names), () => chain(registerDeriveFunctions(shadow), () => chain(options.registerFunctions?.(shadow), () =>
      chain(options.shadowFixture === undefined ? createShapeHolding(shadow, baseline, options.expressions, holding)
        : options.shadowFixture(shadow), () => chain(emptyShadowHistory(shadow, names), () => replayed(shadow, names.namespace))))))));
}

/**
 * Refuse a chain a replay in a disposable namespace of the store's own schema
 * cannot run as the store runs it: text it cannot move behind the namespace's
 * prefix (a physical plan's native SQL, a host step's own statements), and a
 * fixture, which seeds a shadow of its own by its own names.
 * @param {any[]} migrations @param {any} options
 */
function refuseSchemaShadow(migrations, options) {
  const where = "a replay in a disposable namespace of the store's schema";
  const elsewhere = 'give shadowDriver a disposable schema, or run with shadow:false';
  if (options.shadowFixture !== undefined)
    throw refuse('JD0021', `a shadowFixture seeds a shadow of its own, which ${where} is not: ${elsewhere}`);
  for (const migration of migrations) {
    if (migration.physical !== undefined)
      throw refuse('JD0021', `migration '${migration.id}' holds a physical plan, whose native SQL ${where} cannot move behind its prefix: ${elsewhere}`);
    const at = migration.steps.findIndex((/** @type {any} */ step) => step?.kind === 'host');
    if (at >= 0)
      throw refuse('JD0021', `migration '${migration.id}' step ${at} is a host step, whose statements ${where} cannot move behind its prefix: ${elsewhere}`);
  }
}

/** The disposable namespace a replay in the store's own schema runs in:
 * `shadow`, or the first of `shadow_1`, `shadow_2`, … no relation of the
 * schema is named behind. @param {any} connection @returns {any} value-or-promise of string */
function shadowNamespace(connection) {
  return useStatementOnce(connection, connection.dialect.migration.relationsStarting, (statement) =>
    chain(statement.all(['shadow']), (rows) => {
      const held = rows.map((/** @type {any} */ row) => String(row.relname));
      for (let n = 0; ; n++) {
        const namespace = n === 0 ? 'shadow' : `shadow_${n}`;
        if (!held.some((name) => name.startsWith(`${namespace}__`))) return namespace;
      }
    }));
}

/** `body` in one transaction on `connection` that always ends rolled back,
 * with what `body` returned. @param {any} connection @param {AbortSignal | undefined} signal
 * @param {(scope: any) => any} body @returns {any} value-or-promise */
function rolledBack(connection, signal, body) {
  const discard = new Error('the replay ends rolled back');
  let result;
  const ended = (/** @type {any} */ error) => {
    if (error !== discard) throw error;
    return result;
  };
  try {
    const out = connection.transaction((/** @type {any} */ scope) => chain(body(scope), (value) => {
      result = value;
      throw discard;
    }), signal, 'immediate');
    // the transaction never commits: it settles with the discard, or with its own failure
    return isThenable(out) ? out.then(undefined, ended) : result;
  }
  catch (error) { return ended(error); }
}

/** A fixture can seed application data, never receipts that skip replay.
 * @param {any} connection @param {import('./engine-metadata.js').EngineNames} names */
function emptyShadowHistory(connection, names) {
  return chain(readMigrationHistory(connection, true, names), (observed) => {
    if (observed.history.rows.length || observed.identity.present)
      throw refuse('JD0022', 'shadow replay requires empty migration history and no identity metadata before and after its fixture');
  });
}

/** The hosts a shadow replay runs: the same code, told it is the shadow.
 * @param {any} hosts @returns {any} */
function shadowHosts(hosts) {
  if (hosts === undefined) return undefined;
  return Object.fromEntries(Object.entries(hosts).map(([name, host]) => [name, {
    version: host.version, run: (/** @type {any} */ scope, /** @type {any} */ ctx) => host.run(scope, { ...ctx, shadow: true }) }]));
}

/**
 * Report a database's migration state without touching it — the
 * history table is probed, never created, so an existing file stays byte
 * for byte what it was: what is applied, what is pending, whether an
 * applied migration was edited, and — once the chain is fully applied —
 * whether the physical shape DRIFTED from the model (someone changed
 * the database by hand, §12). An owned SQLite target opens its `path`
 * through its driver, which creates a file that does not exist; a
 * PostgreSQL target is the schema its driver names. A target's
 * `namespace` reads that namespace's history alone.
 * @param {{ driver?: any, path?: string, connection?: any, namespace?: string }} target
 * @param {any[]} migrations - the full ordered list
 * @param {{ model?: any, physicalTarget?: any, shadowDriver?: any,
 *   registerFunctions?: (connection: any) => any, expressions?: Record<string, any>,
 *   signal?: AbortSignal, deadline?: number,
 *   runtime?: Partial<import('@jarenjs/core/runtime').Runtime> }} options
 *   - `signal`/`deadline` refuse a call already cancelled (`JD2080`) or
 *   past its deadline (`JD2075`) on the runtime record's clock; `expressions`
 *   the host's declared index-expression functions, which the model's shape
 *   is planned with
 * @returns {any} value-or-promise of applied/pending/drift/upToDate;
 *   a borrowed synchronous connection stays synchronous with a physical target;
 *   promised when owned, every admission refusal included
 */
export function migrationStatus(target, migrations, options = {}) {
  checkMigrationTarget(target);
  const names = engineNames(target.namespace);
  try {
    readOptions(options, ['model', 'physicalTarget', 'shadowDriver', 'shadowCache', 'registerFunctions', 'expressions', 'runtime', 'signal', 'deadline'], 'migrationStatus()');
    readMigrationControls(options, 'migrationStatus()');
    if (!Array.isArray(migrations)) throw new TypeError('migrationStatus needs the full ordered migration list');
    [migrations, options] = snapshotMigrationInputs(migrations, options);
    refuseRepeatedIds(migrations, 'migrationStatus()');
    // an explicit target is admitted as given, pending work or not: `null` is
    // refused, never read as absent
    if (options.physicalTarget !== undefined) physicalTargetOf(options.physicalTarget);
    refuseCancelled({ signal: options.signal, deadline: options.deadline }, resolveRuntime(options.runtime).now,
      { abortCode: 'JD2080', aborted: 'it ran', passed: 'the status read ran', ran: 'no step ran' });
  }
  catch (error) { return admissionRefused(target, error); }
  // a driver failure — a file that will not open, one that is not a
  // database — is classified as a run's is (JD0023), never the binding's own
  return attempt(() => withMigrationConnection(target, (connection) => {
    if (connection.mustQueue) throw refuse('JD0021', 'status needs an exclusively available connection or its owning transaction scope');
    refuseNamespaceDialect(connection, names);
    return chain(registerDeriveFunctions(connection), () => chain(readMigrationHistory(connection, true, names), (observed) => {
        const rows = observed.history.rows;
        const header = checkHistoryIdentity(observed, migrations);
        checkHistoryChain(migrations, rows.length, header, options, undefined, true);
        const applied = rows.map((row) => String(row.id));
        const pending = migrations.slice(rows.length).map((migration) => String(migration.id));
        // a receipt that anchors an adopted history: the first applied
        // document, which moves no shape and runs nothing
        const first = migrations[0];
        const sameModel = first?.$migration === '0.2'
          ? first.identity.from === first.identity.to : first?.from === first?.to;
        const baseline = rows.length > 0 && sameModel && Array.isArray(first?.steps) && first.steps.length === 0
          ? String(first.id) : null;
        if (pending.length > 0) return { applied, pending, drift: null, upToDate: false, baseline };
        const physicalTarget = options.physicalTarget ?? migrations.at(-1)?.physical?.target
          ?? (migrations.length === header.legacyCount && header.legacyTarget !== null ? JSON.parse(header.legacyTarget) : undefined);
        if (physicalTarget === undefined && options.model === undefined)
          return { applied, pending, drift: null, upToDate: true, baseline };
        const driver = options.shadowDriver ?? target.driver;
        if (physicalTarget === undefined && typeof driver?.open !== 'function')
          throw refuse('JD0021', 'borrowed model comparison requires shadowDriver or a complete physicalTarget');
        return chain(physicalTarget !== undefined ? comparePhysicalTarget(connection, physicalTarget, names.namespace)
          : compareShapeToModel(driver, connection, inNamespace(options.model, names.namespace), options.registerFunctions, options.expressions, options.shadowCache),
        (difference) => ({ applied, pending, drift: difference, upToDate: difference === null, baseline }));
      }));
  }), (error) => runFailure(error, 'the migration status could not be read'));
}

/**
 * Refuse (`JD0021`) a namespace's run, status or adoption on an engine other
 * than SQLite and PostgreSQL, the two whose catalog reads and rule programs
 * name a namespace's tables behind its prefix, and (`JD0004`) a namespace too
 * long for the engine to name its own tables behind.
 * @param {any} connection @param {import('./engine-metadata.js').EngineNames} names
 */
function refuseNamespaceDialect(connection, names) {
  if (names.namespace !== undefined && !NAMESPACE_DIALECTS.has(connection.dialect?.name))
    throw refuse('JD0021', `a store namespace's tables are named on SQLite and PostgreSQL only, not on ${connection.dialect?.name}`);
  refuseLongNamespace(names, ownTablesOf(names, { history: true }), connection.dialect, 'the namespace');
}

/** The contract a namespace's chain keeps (MIGRATION-FORMAT §6.2), the tail of each of its refusals. */
const NAMESPACE_CHAIN_RULE = "in a namespace a chain holds only declared steps: the planner's own sql and derive "
  + 'steps for each document\'s endpoints (identity.from -> identity.to), ddl and rebuild steps over those endpoints\' '
  + 'own tables (as any release\'s planner spelled them), table steps planTableMigration renders again in the '
  + 'namespace, upgrades planColumnUpgrade and planProgramUpgrade render again in the namespace, and jslt and query '
  + 'steps; host steps, hand-written sql or table steps, and a physical plan\'s hand-written steps are refused';

/**
 * Refuse (`JD0021`) what a run in a namespace cannot execute under that
 * namespace's names: a `host` step, whose code is the application's and
 * names its tables its own way. Every other step is the planner's
 * (`refuseUnplannedSteps`, and a table step's plan rendered again before it
 * runs), so a physical plan runs in a namespace, its source, target and
 * dispositions the namespace's logical objects (`verifyPreservation`,
 * `comparePhysicalTarget`). Every document is read, applied ones too: the
 * shadow replays the whole chain, and an adoption in the namespace refuses
 * the same documents before it records them.
 * @param {any[]} migrations @param {string} namespace
 */
function refuseInNamespace(migrations, namespace) {
  for (const migration of migrations) {
    const steps = Array.isArray(migration?.steps) ? migration.steps : [];
    const at = steps.findIndex((/** @type {any} */ candidate) => candidate?.kind === 'host');
    if (at >= 0)
      throw refuse('JD0021', `migration '${migration.id}' step ${at} is a ${steps[at].kind} step, which namespace '${namespace}' `
        + `does not run: ${NAMESPACE_CHAIN_RULE}`);
  }
}

/** A `ALTER TABLE "a" RENAME TO "b"` statement as the dialects render one. */
const RENAME_TABLE = /^ALTER TABLE "((?:[^"]|"")+)" RENAME TO "((?:[^"]|"")+)"$/;
/** @param {string} quoted */
const unquoted = (quoted) => quoted.replaceAll('""', '"');

/** The text a step executes, one string per statement: what a namespace's run renames and a re-render compares.
 * @param {any} step @returns {string[]} */
const stepTexts = (step) => (step?.kind === 'rebuild' ? [...step.create, step.copy, ...step.indexes]
  : (step?.kind === 'ddl' || step?.kind === 'sql') && typeof step.sql === 'string' ? [step.sql] : []);

/**
 * The endpoint models of a document as its planner read them, rebuilt from
 * its exact identity: the identity holds each model's canonical text, which
 * sorts members and drops the rename hints, while the planner renders
 * declaration order (an entity's columns, the order of the tables it
 * creates) and plans a rename from its hint. So each `ALTER TABLE … RENAME
 * TO …` the document holds from a table the from-model declares to one the
 * to-model declares gives that declaration its hint back, and the
 * collections, entities and entity members are put in the order the
 * document first names them. Neither changes the identity, and the result
 * is only a candidate: what it plans must equal the document's steps.
 * `reorder: false` keeps the canonical order, the other candidate.
 * @param {any} migration @param {boolean} [reorder] @returns {{ from: any, to: any }}
 */
function plannedEndpoints(migration, reorder = true) {
  const from = JSON.parse(migration.identity.from), to = JSON.parse(migration.identity.to);
  const texts = migration.steps.flatMap(stepTexts);
  const all = texts.join('\n');
  const quoted = (/** @type {string} */ name) => `"${name.replaceAll('"', '""')}"`;
  /** Members in the order `text` first names them, the rest after, in canonical order.
   * @param {any} members @param {string} text */
  const ordered = (members, text) => {
    if (!isJsonObject(members)) return members;
    const at = (/** @type {string} */ name) => { const found = text.indexOf(quoted(name)); return found < 0 ? Infinity : found; };
    return Object.fromEntries(Object.entries(members).map((entry, index) => ({ entry, index, at: at(entry[0]) }))
      .sort((x, y) => (x.at === y.at ? x.index - y.index : x.at < y.at ? -1 : 1)).map(({ entry }) => entry));
  };
  for (const model of reorder ? [from, to] : []) {
    if (!isJsonObject(model)) continue;
    if (isJsonObject(model.collections)) model.collections = ordered(model.collections, all);
    if (!isJsonObject(model.entities)) continue;
    model.entities = ordered(model.entities, all);
    for (const [name, entity] of Object.entries(model.entities)) {
      if (!isJsonObject(entity?.schema?.properties)) continue;
      // the statements over the entity's table and its rebuild temporary; the
      // one that names the most of its members — the CREATE's column list, a
      // rule program's comparison of every column — orders them, and the rest
      // follow as the others first name them
      const over = texts.filter((sql) => sql.includes(quoted(name)) || sql.includes(quoted(`${name}__rebuild`)));
      const members = Object.keys(entity.schema.properties);
      const named = (/** @type {string} */ sql) => members.filter((member) => sql.includes(quoted(member))).length;
      const richest = over.reduce((best, sql) => (named(sql) > named(best) ? sql : best), '');
      entity.schema.properties = ordered(entity.schema.properties, `${richest}\n${over.join('\n')}`);
    }
  }
  for (const sql of texts) {
    const match = RENAME_TABLE.exec(sql);
    if (match === null) continue;
    const source = unquoted(/** @type {string} */ (match[1])), target = unquoted(/** @type {string} */ (match[2]));
    for (const kind of ['collections', 'entities']) {
      // own members only: a name such as `__proto__` reaches no prototype
      const own = (/** @type {any} */ model, /** @type {string} */ name) => (isJsonObject(model?.[kind]) && Object.hasOwn(model[kind], name)
        ? model[kind][name] : undefined);
      const declaration = own(to, target);
      if (isJsonObject(declaration) && isJsonObject(own(from, source)) && own(to, source) === undefined
        && !Object.hasOwn(declaration, 'x-rename')) declaration['x-rename'] = source;
    }
  }
  return { from, to };
}

/**
 * Refuse (`JD0021`) a pending document of a namespace's chain that holds a
 * step whose names the namespace cannot move faithfully: an `sql` or
 * `derive` step that is not the planner's own rendering of its endpoints
 * (`identity.from` -> `identity.to`) — hand-written text, or a document the
 * planner rendered under options it does not record (a `derived` or `rtree`
 * mapping that is neither the running connection's nor the dialect's own,
 * or an upgrade planned from held definitions rather than from its models) —
 * and a `ddl` or `rebuild` step that is neither the planner's rendering nor
 * text over the endpoints' own tables alone: every statement readable, every
 * table it names one the endpoints own (or a rebuild's temporary of one), no
 * engine table among its objects. That is how an earlier release's planner
 * spelled a link — another column order, a unique index without its member's
 * kind, a join table without its second key's index — and it runs pending in
 * a namespace as it does in the default one; a step that release did not
 * plan is the acceptance's to judge, there as here. The comparison is of the
 * steps as a whole set — each the planner's step, as many times as the
 * planner renders it — and the shadow replay and the model acceptance after
 * each link check the order's outcome. A physical plan's steps, and every
 * step over endpoints that hold a physical layout, are compared exactly. Applied documents are bound to their
 * receipts and are not rendered again. Endpoints that hold a physical layout
 * are planned by no ddl, sql, rebuild or derive step: the planner renders
 * none for them, and leaves their change to guarded `table` steps. Each such
 * step must be planned in a namespace, recording the definition and options
 * its run renders it again from ({@link tablePlanDifference}), over a table
 * the endpoints map, every name it holds a logical one.
 * @param {any} migration @param {any} dialect @param {string} namespace @param {any} expressions
 * @param {{ derived: 'virtual' | 'stored', rtree: boolean }} mapping - the running connection's
 */
function refuseUnplannedSteps(migration, dialect, namespace, expressions, mapping) {
  const declared = new Set(['ddl', 'sql', 'rebuild', 'derive']);
  // a step as the comparison reads it: its JSON members but its note
  const keyOf = (/** @type {any} */ step) => {
    const { note: _note, ...rest } = JSON.parse(JSON.stringify(step));
    return canonicalizeJson(rest);
  };
  const cannot = (/** @type {string} */ what) => refuse('JD0021', `migration '${migration.id}' ${what}, which namespace `
    + `'${namespace}' does not run: ${NAMESPACE_CHAIN_RULE}`);
  // an upgrade planned in a namespace is rendered again from the namespace's
  // catalog when it runs, before its first step (upgradeDifference); here its
  // record is checked, and that it holds the statements such a plan holds
  if (migration?.upgrade !== undefined) {
    if (!isNamespaceUpgrade(migration))
      throw cannot('records an upgrade its run cannot render again: an upgrade planned with { namespace } records its planner, the model '
        + 'its identity holds at both endpoints, and the options');
    const at = migration.steps.findIndex((/** @type {any} */ step) => (step?.kind !== 'ddl' && step?.kind !== 'sql') || typeof step.sql !== 'string');
    if (at >= 0)
      throw cannot(`step ${at} is a ${migration.steps[at]?.kind} step, where an upgrade planned in a namespace holds ddl and sql steps alone`);
    return;
  }
  const held = migration.steps.map((/** @type {any} */ step, /** @type {number} */ index) => ({ step, index }))
    .filter(({ step }) => declared.has(step?.kind));
  /** @type {any[]} */
  let endpoints;
  try { endpoints = [JSON.parse(migration.identity.from), JSON.parse(migration.identity.to)]; }
  catch { endpoints = [null, null]; }
  const layouts = endpoints.some((model) => isJsonObject(model?.entities)
    && Object.values(model.entities).some((/** @type {any} */ entity) => entity?.physical !== undefined));
  migration.steps.forEach((/** @type {any} */ step, /** @type {number} */ index) => {
    if (step?.kind !== 'table') return;
    const plan = step.plan;
    if (!isJsonObject(plan.definition) || !isJsonObject(plan.options))
      throw cannot(`step ${index} (table) was not planned in the namespace: planTableMigration with { namespace } records the `
        + 'definition and options a run renders it again from');
    const names = [plan.table, plan.temporary, ...[...plan.source, ...plan.after].flatMap((/** @type {any} */ object) => [object.name, object.tbl_name ?? object.owner])];
    const physical = names.find((name) => typeof name === 'string' && namespaceOfName(name) !== undefined);
    if (physical !== undefined)
      throw cannot(`step ${index} (table) names '${physical}', a namespace's own name, where a plan made in a namespace names its logical one`);
    let tables;
    try { tables = ownedTables(endpoints[0], endpoints[1], []); }
    catch { tables = new Set(); }
    const fold = (/** @type {string} */ name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
    if (![...tables].some((table) => fold(String(table)) === fold(plan.table)))
      throw cannot(`step ${index} (table) plans table '${plan.table}', which the document's endpoints do not map`);
  });
  // the tables the endpoints own, as SQLite compares names, and the
  // temporaries a rebuild of one stages its rows in
  const fold = (/** @type {string} */ name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let owned;
  try { owned = new Set([...ownedTables(endpoints[0], endpoints[1], [])].map((table) => fold(String(table)))); }
  catch { owned = new Set(); }
  const ownsTable = (/** @type {string} */ name) => {
    const at = fold(name);
    return owned.has(at) || [...owned].some((table) => at === `${table}__rebuild` || at === fold(rebuildTemporary(table)));
  };
  /** Whether a ddl or rebuild step is planner text over the endpoints' own
   * tables: every statement readable, every table it names one the endpoints
   * own, and no engine table among the objects it names — the text the
   * namespace's names are moved in faithfully, as an earlier release's
   * planner spelled it. @param {any} step */
  const relaxed = !layouts && migration.physical === undefined;
  const ownText = (step) => relaxed && (step.kind === 'ddl' || step.kind === 'rebuild') && stepTexts(step).every((text) => {
    const names = typeof text === 'string' ? namedObjects(text) : null;
    return names !== null && names.every(({ name, table }) => (table ? ownsTable(name) : !isEngineTable(name)));
  });
  /** How the document differs from one rendering, or `null`. A step the
   * planner left out is the acceptance's to judge, as in the default
   * namespace. A step that creates or replaces a rule program's function as
   * an earlier spelling planned it (`earlier`, {@link earlierProgramTexts})
   * is that rendering, as an earlier release planned it.
   * @param {any[]} planned @param {Map<string, string>} earlier @returns {string | null} */
  const differs = (planned, earlier) => {
    const wanted = new Map();
    for (const step of planned) {
      const key = keyOf(step);
      wanted.set(key, [...(wanted.get(key) ?? []), step]);
    }
    const take = (/** @type {any} */ step) => {
      const left = wanted.get(keyOf(step));
      if (left === undefined || left.length === 0) return false;
      left.pop();
      return true;
    };
    for (const { step, index } of held) {
      if (take(step)) continue;
      const head = step.kind === 'ddl' && typeof step.sql === 'string' ? /^CREATE (OR REPLACE )?FUNCTION /.exec(step.sql)?.[0] : undefined;
      const current = head === undefined ? undefined : earlier.get(step.sql.slice(head.length));
      if (current !== undefined && take({ ...step, sql: head + current })) continue;
      if (!ownText(step)) return `step ${index} (${step.kind}) is not the planner's rendering of the document's endpoints`
        + (relaxed && (step.kind === 'ddl' || step.kind === 'rebuild') ? ', nor a ddl or rebuild step over their own tables alone' : '');
    }
    return null;
  };
  // the mapping the running connection plans, then the dialect's own, each
  // over the order the document names its members in and then the canonical
  // one: every candidate is a rendering the planner gives for the endpoints
  const mappings = [{ derived: mapping.derived, rtree: mapping.rtree }];
  const engine = dialectMapping(dialect);
  if (engine.derived !== mapping.derived || engine.rtree !== mapping.rtree) mappings.push(engine);
  /** @type {string | null} */
  let first = null;
  for (const { derived, rtree, reorder } of mappings.flatMap((each) => [{ ...each, reorder: true }, { ...each, reorder: false }])) {
    let planned, earlier;
    try {
      const { from, to } = plannedEndpoints(migration, reorder);
      planned = layouts ? [] : planMigration(from, to, { dialect, expressions, derived, rtree }).migration.steps
        .filter((/** @type {any} */ step) => declared.has(step.kind));
      earlier = layouts ? new Map() : earlierProgramTexts([from, to], dialect, expressions);
    }
    catch (error) {
      throw cannot(`cannot be rendered again by the planner from its endpoints (${/** @type {Error} */ (error)?.message ?? error})`);
    }
    const difference = differs(planned, earlier);
    if (difference === null) return;
    first ??= difference;
  }
  throw cannot(/** @type {string} */ (first));
}

/**
 * The functions of the database rules on the tables `models` own, as each
 * earlier spelling planned them (`program-spellings.js`), by their text after
 * `CREATE FUNCTION`, each to this release's text of the same function: a
 * pending link an earlier release planned creates or replaces a rule program
 * so, and the open accepts the program it leaves. A function no earlier
 * spelling spells otherwise is not named. A physical layout's programs are
 * left out: the planner renders no step for them.
 * @param {any[]} models @param {any} dialect @param {any} expressions
 * @returns {Map<string, string>}
 */
function earlierProgramTexts(models, dialect, expressions) {
  const body = (/** @type {string} */ sql) => sql.replace(/^CREATE FUNCTION /, '');
  /** @type {Map<string, string>} */
  const texts = new Map();
  for (const model of models) {
    const mapping = explainMapping(model);
    for (const [name, entity] of Object.entries(mapping.entities ?? {})) {
      if (entity.document === false || !(entity.invariants ?? []).some((/** @type {any} */ rule) => rule.enforcement === 'database')) continue;
      const plan = /** @type {any} */ (planEntity(name, entity, mapping, dialect, { expressions }));
      const now = plan.programs ?? [];
      for (let spelling = 0; spelling < CURRENT_SPELLING; spelling++) {
        const then = plan.programsAt?.(spelling) ?? [];
        now.forEach((/** @type {any} */ item, /** @type {number} */ i) => {
          if (item.type === 'function' && then[i]?.type === 'function' && then[i].sql !== item.sql) texts.set(body(then[i].sql), body(item.sql));
        });
      }
    }
  }
  return texts;
}

/** The name a rebuild temporary runs under on SQLite. @param {string} table */
const rebuildTemporary = (table) => `_jaren_rebuild_${table}`;
/**
 * The name a namespace's open gives a PostgreSQL rule program a document
 * names from its logical table: the program of the physical table
 * (`_jaren_rule_4_User_insert` is `_jaren_rule_7_a__User_insert` in namespace
 * `a`), its long form a hash of the table as PostgreSQL's identifier bound
 * needs (`dialect.ruleProgramName`); `undefined` for any other name, and on
 * SQLite, whose triggers take the namespace's prefix.
 * @param {any} migration @param {any} dialect @param {string | undefined} namespace
 * @returns {((name: string) => string | undefined) | undefined}
 */
function programNames(migration, dialect, namespace) {
  if (namespace === undefined || typeof dialect?.ruleProgramName !== 'function') return undefined;
  const programName = (/** @type {string} */ table, /** @type {string} */ suffix) => dialect.ruleProgramName(table, suffix);
  /** @type {string[]} */
  let tables;
  try { tables = [...ownedTables(JSON.parse(migration.identity.from), JSON.parse(migration.identity.to), [])]; }
  catch { tables = []; }
  return (name) => {
    const full = /^_jaren_rule_(\d+)_/.exec(name);
    if (full !== null) {
      const length = Number(full[1]), rest = name.slice(full[0].length), table = rest.slice(0, length);
      if (table.length === length && rest[length] === '_') return programName(physicalName(namespace, table), rest.slice(length + 1));
    }
    for (const table of tables) {
      const hashed = `_jaren_rule_${hashContent(table)}_`;
      if (name.startsWith(hashed)) return programName(physicalName(namespace, table), name.slice(hashed.length));
    }
    return undefined;
  };
}

/** The name a statement that creates an index gives it, as the store spells one. */
const CREATE_INDEX = /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?"((?:[^"]|"")*)"/;

/** A name as SQLite compares it. @param {string} name */
const foldedName = (name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * The statements a link executes: on SQLite each rebuild temporary its
 * documents spell `<table>__rebuild` — a rebuild step's, and a join table's
 * rebuilt beside itself and renamed to its own name by a later step — runs
 * as `_jaren_rebuild_<table>` ({@link rebuildTemporary}), a name no namespace
 * gives one of its tables, which `<table>__rebuild` is when `<table>` reads
 * as a namespace id (`Items__rebuild` is namespace `items`' table
 * `rebuild`). A temporary spelled anywhere other than as a quoted object
 * name keeps its spelling. Then, in a namespace, every object behind its
 * prefix ({@link physicalSql}). The document is not changed, nor its checksum.
 * @param {any} migration @param {any} dialect @param {string | undefined} namespace
 * An index a step creates whose name the prefix made too long to keep is
 * named so ({@link physicalSql}), and `recorded` is the statement that
 * records the name it was shortened from, as a fresh store's open records it
 * (`ddl.js` `naturalNameSql`); `null` for every other statement.
 * @returns {{ sql: (text: string) => string, temporary: (table: string) => string, recorded: (text: string) => string | null }}
 */
function linkStatements(migration, dialect, namespace) {
  const programs = programNames(migration, dialect, namespace);
  /** @type {Map<string, string>} */
  const renamed = new Map();
  // SQLite compares names case folded, so any temporary may be a namespace's table; PostgreSQL
  // compares quoted names exactly, so only the temporary of a table whose name is a namespace id
  const sqlite = dialect?.name === 'sqlite', fold = sqlite ? foldedName : (/** @type {string} */ name) => name;
  if (sqlite || dialect?.name === 'postgres') {
    const steps = Array.isArray(migration?.steps) ? migration.steps : [];
    const candidates = new Map();
    for (const step of steps) {
      if (step?.kind === 'rebuild' && typeof step.table === 'string') candidates.set(`${step.table}__rebuild`, step.table);
      const match = step?.kind === 'ddl' && typeof step.sql === 'string' ? RENAME_TABLE.exec(step.sql) : null;
      if (match !== null && unquoted(/** @type {string} */ (match[1])) === `${unquoted(/** @type {string} */ (match[2]))}__rebuild`)
        candidates.set(unquoted(/** @type {string} */ (match[1])), unquoted(/** @type {string} */ (match[2])));
    }
    const texts = steps.flatMap(stepTexts);
    for (const [name, table] of candidates)
      if ((sqlite || NAMESPACE.test(table)) && texts.every((sql) => namesOnlyAsObject(sql, name))) renamed.set(fold(name), rebuildTemporary(table));
  }
  const local = renamed.size === 0 ? (/** @type {string} */ sql) => sql
    : (/** @type {string} */ sql) => renameObjects(sql, (name) => renamed.get(fold(name)) ?? name);
  const named = (/** @type {string} */ name) => renamed.get(fold(name)) ?? name;
  const physical = (/** @type {string} */ name) => (namespace === undefined || isEngineTable(name) ? name : physicalName(namespace, name));
  return {
    // an allocation block names its table in strings and in the SQL it builds, so a namespace's
    // run renders the block again for the physical names, where it is exactly the one this
    // release renders for its key (anything else is refused by the statement check)
    sql: (text) => {
      const block = (namespace === undefined && renamed.size === 0) || !dialect?.migration ? null : allocationBlockOf(text);
      if (block !== null && text === allocationBlock(dialect, ...block)) {
        const [action, table, column, referenced] = block;
        return allocationBlock(dialect, action, physical(named(table)), column, referenced === undefined ? undefined : physical(named(referenced)));
      }
      return physicalSql(namespace, local(text), programs, dialect?.maxIdentifierBytes);
    },
    temporary: (table) => physicalName(namespace, named(`${table}__rebuild`)),
    recorded: (text) => {
      const created = CREATE_INDEX.exec(text)?.[1];
      if (namespace === undefined || created === undefined || dialect?.ddl?.commentOnIndex === undefined) return null;
      const natural = physicalName(namespace, named(created.replace(/""/g, '"')));
      const name = boundedName(natural, dialect.maxIdentifierBytes);
      return name === natural ? null : dialect.ddl.commentOnIndex(name, NATURAL_NAME_MARK + natural);
    },
  };
}

/**
 * Apply pending migrations to a database.
 *
 * The contract: `migrations` is the FULL ordered list (applied and
 * pending — the migrations directory); `baseline` is the model the
 * store was first created with (the chain's anchor and the shadow's
 * starting shape); `model` is the target model the code now carries.
 * Each pending migration runs in ONE exclusive transaction with a
 * savepoint per step; a failing step rolls the whole migration back.
 * The whole chain replays on a shadow before the real store is
 * touched: a `:memory:` database on SQLite, and on PostgreSQL, given no
 * `shadowDriver`, a disposable namespace of the store's own schema inside a
 * transaction that ends rolled back. A target's `namespace` names the history the run
 * reads and writes (`<namespace>___jaren_migrations` and its identity
 * table), so each namespace on one file migrates its own chain; without
 * one, the default history tables.
 *
 * @param {{ driver?: any, path?: string, busyTimeout?: number, connection?: any, namespace?: string }} target
 * @param {any[]} migrations
 * @param {{ baseline: any, model?: any, compileSchema?: Function,
 *   dryRun?: boolean, batchSize?: number, onProgress?: Function,
 *   shadow?: boolean, shadowPath?: string, shadowDriver?: any,
 *   shadowFixture?: Function, physicalTarget?: any,
 *   registerFunctions?: Function, expressions?: any,
 *   assertionBounds?: any, onAssertionPlan?: Function,
 *   signal?: AbortSignal, deadline?: number,
 *   runtime?: Partial<import('@jarenjs/core/runtime').Runtime> }} options
 *   `signal` and `deadline` cancel between migrations, steps and
 *   batches (`JD2080` / `JD2075`, the deadline read against `runtime`'s
 *   clock); a cancelled migration rolls back whole and the completed
 *   ones stand.
 *   `runtime` is the host's runtime record: the clock every applied
 *   migration is stamped with (integer epoch milliseconds; a clock that
 *   answers anything else is refused `JD0013` before the first link runs,
 *   or before the receipt of a link it can no longer stamp, which rolls
 *   back whole — the whole chain in an atomic run; the shadow's replay
 *   reads it first, and a refusal there leaves the database without a
 *   step run), and the clock and identifiers an entity step's `default: 'now'` /
 *   `default: 'uuid'` fill; the platform's own when absent
 * @returns {any} Owned targets return a promise, every refusal included. Borrowed
 *   synchronous targets with shadow:false and synchronous hooks settle in their
 *   caller's transaction, and throw their refusals.
 */
export function migrate(target, migrations, options) {
  return runMigration(target, migrations, options);
}

/** Whether two history reads (their rows, or an identity table's
 * `{ present, rows }`) have one canonical text: flat records of text whose
 * fields are strictly equal do, without serializing either; any other pair
 * is compared by its canonical text.
 * @param {any} a @param {any} b @returns {boolean} */
function sameCanonical(a, b) {
  const text = (/** @type {any} */ value) => value === null || typeof value === 'string';
  const sameRecord = (/** @type {any} */ x, /** @type {any} */ y) => isJsonObject(x) && isJsonObject(y)
    && Object.keys(x).length === Object.keys(y).length
    && Object.keys(x).every((name) => Object.hasOwn(y, name) && text(x[name]) && x[name] === y[name]);
  const rowsOf = (/** @type {any} */ value) => Array.isArray(value) ? value
    : isJsonObject(value) && Object.keys(value).length === 2 && typeof value.present === 'boolean' && Array.isArray(value.rows) ? value.rows : null;
  const left = rowsOf(a), right = rowsOf(b);
  if (left !== null && right !== null && (Array.isArray(a) ? Array.isArray(b) : a.present === b.present)
    && left.length === right.length && left.every((row, at) => sameRecord(row, right[at]))) return true;
  return canonicalizeJson(a) === canonicalizeJson(b);
}

/**
 * Refuse (`JD0020`) a first run on a database that does not hold its
 * baseline: a table the baseline model owns is absent, so no store on that
 * model ever opened here. Recording a link there would leave a history whose
 * endpoint the database never reached.
 * @param {any} connection @param {any} baseline @param {any} expressions @param {string | undefined} namespace
 */
function refuseAbsentBaseline(connection, baseline, expressions, namespace) {
  let plans, entityPlans;
  // a baseline the planner cannot read (an empty one among them) owns no table to look for
  try { ({ plans, entityPlans } = ownedTablesOf(connection, baseline, expressions)); }
  catch (error) {
    if (error instanceof DbCompileError) return null;
    throw error;
  }
  const tables = [...plans.values(), ...entityPlans.values()].map((plan) => plan.table);
  if (tables.length === 0) return null;
  // one read of every table the catalog holds, however many the baseline owns
  return chain(useStatementOnce(connection, connection.dialect.introspect.tables(), (catalog) => catalog.all([])), (rows) => {
    const held = new Set(/** @type {any[]} */ (rows).filter((row) => row.type === 'table').map((row) => String(row.name)));
    const absent = tables.find((table) => !held.has(/** @type {string} */ (table)));
    if (absent !== undefined) {
      throw refuse('JD0020', `the database does not hold its baseline: the baseline model's table `
        + `'${logicalName(namespace, /** @type {string} */ (absent))}' does not exist, so no store on that model opened here; `
        + 'open a store on the baseline model first, which creates its tables, then run the chain; no step ran');
    }
    return null;
  });
}

/**
 * Read `migrate()`'s `owner` — `{ id, leaseMs?, scope? }` or `{ held: true, id,
 * check? }`, closed sets: `id` a non-empty string naming the owner,
 * `leaseMs` a whole number of milliseconds from 1,000 to 2^31 − 1, 30,000 by
 * default, `scope` `'database'` (the default) or `'namespace'` (the
 * namespace's own lease: a `TypeError` for a target without a namespace).
 * The first takes the lease for the run on the connection it opens;
 * the second joins the lease its caller already holds, and takes nothing
 * (`check: 'lease'` reads that lease, as a held store's does). Either is
 * checked on the connection the run opens, so a borrowed connection, whose
 * lease is its holder's, is refused. A held run fenced by nothing — no
 * `check`, and no lease store of its id in this thread to follow — is refused
 * too: waiting would not fence it. Everything here is `JD0013`, before the run
 * opens anything.
 * @param {any} value @param {any} target
 * @returns {{ id: string, leaseMs: number, scope?: 'namespace' } | { id: string, held: true, check?: 'lease' } | undefined}
 */
function readMigrationOwner(value, target) {
  if (value === undefined) return undefined;
  const no = (/** @type {string} */ rule) => refuse('JD0013', `migrate() option 'owner' ${rule}`);
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    throw no('is { id, leaseMs? } or { held: true, id, check? }');
  const unknown = Object.keys(value).find((key) => !['id', 'leaseMs', 'held', 'check', 'scope'].includes(key));
  if (unknown !== undefined) {
    throw no(`member '${unknown}' is not one it reads${unknown === 'onLost'
      ? ': a migration holds a lease only for its run, so it has no lease to lose afterwards' : ''}`);
  }
  const { id, leaseMs = OWNER_LEASE_DEFAULT_MS, held, check, scope } = value;
  if (typeof id !== 'string' || id === '') throw no('id is a non-empty string');
  if (held !== undefined && held !== true)
    throw no('held is true (the run joins the lease its caller holds) or absent (the run takes a lease)');
  if (held === true && value.leaseMs !== undefined)
    throw no('held takes no leaseMs: a held run takes no lease, so it sets no length — its lease store\'s own applies');
  if (check !== undefined && held !== true)
    throw no('check is a held run\'s: a run that takes the lease holds it itself, so only { held: true, id, check } reads it');
  if (check !== undefined && check !== 'lease')
    throw no('check is \'lease\' (read the lease before each link) or absent');
  if (held === true && scope !== undefined)
    throw no('held takes no scope: a held run follows the lease of its id, its namespace\'s own or the database\'s');
  if (scope !== undefined && scope !== 'database' && scope !== 'namespace')
    throw no('scope is \'database\' (the whole database\'s lease) or \'namespace\' (the namespace\'s own)');
  if (scope === 'namespace' && target?.namespace === undefined) {
    throw new TypeError("migrate() option 'owner' scope 'namespace' takes the lease of the target's namespace, "
      + 'and the target names none: pass { namespace }, or leave scope out for the database lease');
  }
  if (held !== true && (!Number.isInteger(leaseMs) || leaseMs < OWNER_LEASE_MIN_MS || leaseMs > 2147483647))
    throw no(`leaseMs is a whole number of milliseconds from ${OWNER_LEASE_MIN_MS} to 2147483647`);
  if (target?.connection !== undefined) {
    throw no(`${held === true ? 'reads the lease' : 'takes the lease'} on the connection migrate() opens, and a `
      + 'borrowed connection is its holder\'s: pass { driver, path } instead');
  }
  if (held === true && check === undefined && !threadLeaseOf(id)) {
    throw no(`{ held: true, id: '${id}' } is fenced by nothing: no lease store of '${id}' is open in this thread `
      + 'for the run to follow, so another owner could take the database between links — open the lease store '
      + `of '${id}' on this file in this thread first, or pass check: 'lease'`);
  }
  return held === true ? { id, held: true, ...(check === undefined ? {} : { check }) }
    : { id, leaseMs, ...(scope === 'namespace' ? { scope } : {}) };
}

/** Run `body` holding `lease` (none: `null`), releasing it however the body
 * ends; a release that fails leaves the lease to expire and the body's outcome
 * stands. @param {any} lease @param {() => any} body @returns {any} */
function holdingLease(lease, body) {
  if (lease === null) return body();
  return chain(lease.acquire(), () => {
    let out;
    try { out = body(); }
    catch (error) { return chain(lease.release(), () => { throw error; }); }
    if (!isThenable(out)) return chain(lease.release(), () => out);
    return out.then((value) => chain(lease.release(), () => value), (error) => chain(lease.release(), () => { throw error; }));
  });
}

/** How long an announcement holds when its run never clears it (a crash): stores then read the run as over. */
const NOTICE_HOLD_MS = 10 * 60_000;

/**
 * Run `apply` after giving notice of it (MODEL-FORMAT §5.4): the fence row's
 * epoch raised and the run's end announced, committed on their own, then two
 * of the stores' read periods waited so every store that reads on time has
 * seen it before the first link; the announcement is cleared however the run
 * ends.
 * @param {any} connection @param {any} names @param {number} everyMs
 * @param {() => number} now @param {() => any} apply
 */
function givingNotice(connection, names, everyMs, now, apply) {
  const statements = fenceStatements(connection.dialect, names);
  const announce = () => writeTransaction(connection, (/** @type {any} */ scope) =>
    chain(useStatementOnce(scope, statements.create, (create) => create.run([])), () =>
      useStatementOnce(scope, statements.announce, (statement) => statement.run([now() + 2 * everyMs + NOTICE_HOLD_MS]))));
  const clear = () => writeTransaction(connection, (/** @type {any} */ scope) =>
    useStatementOnce(scope, statements.clear, (statement) => statement.run([])));
  return chain(announce(), () => new Promise((resolve) => { setTimeout(resolve, 2 * everyMs); }))
    .then(() => apply())
    .then((result) => chain(clear(), () => result),
      (error) => chain(attempt(clear, () => undefined), () => { throw error; }));
}

/** The replay authority is created only after primary exact receipt verification.
 * `shadowReplay` marks the shadow's own run, so its refusals say the database ran nothing. */
function runMigration(target, migrations, options, replay = undefined, shadowReplay = false) {
  checkMigrationTarget(target);
  const names = engineNames(target.namespace);
  // admission: every refusal before acquisition answers through the target's boundary
  let batchSize, runtime, check, hosts, atomic, runOptions, owner, notice;
  try {
    readOptions(options, ['baseline', 'model', 'compileSchema', 'dryRun', 'batchSize', 'onProgress',
      'shadow', 'shadowPath', 'shadowDriver', 'shadowFixture', 'shadowCache', 'physicalTarget', 'registerFunctions',
      'expressions', 'assertionBounds', 'onAssertionPlan', 'signal', 'deadline', 'runtime', 'hosts', 'atomic', 'owner', 'notice'], 'migrate()');
    readMigrationControls(options, 'migrate()');
    if (!Array.isArray(migrations)) throw new TypeError('migrate needs the full ordered migration list');
    if (!options || typeof options !== 'object' || options.baseline === undefined)
      throw new TypeError('migrate needs { baseline }: the model the store was first created with');
    owner = readMigrationOwner(options.owner, target);
    notice = readNotice(options.notice, 'migrate()');
    batchSize = options.batchSize ?? 500;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new TypeError('batchSize must be a positive safe integer');
    [migrations, options] = snapshotMigrationInputs(migrations, options);
    refuseRepeatedIds(migrations, 'migrate()');
    // a namespace's run plans and verifies its models under its own tables' names
    if (names.namespace !== undefined) {
      refuseInNamespace(migrations, names.namespace);
      options = { ...options, baseline: inNamespace(options.baseline, names.namespace), model: inNamespace(options.model, names.namespace) };
    }
    runtime = resolveRuntime(options.runtime);
    check = () => refuseCancelled({ signal: options.signal, deadline: options.deadline }, runtime.now, {
      abortCode: 'JD2080', aborted: 'its next step', passed: 'its next step',
      ran: 'no further step ran; a migration in flight rolled back whole and a rerun resumes from the recorded position',
    });
    hosts = readHosts(options.hosts);
    if (options.atomic !== undefined && typeof options.atomic !== 'boolean') throw new TypeError('atomic must be a boolean');
    atomic = options.atomic === true;
    // what the steps and the shadow's replay read; the shadow replays link by
    // link — its last link makes the same final check an atomic run makes at
    // its end — so `atomic` stays the primary's
    runOptions = { batchSize, assertionBounds: normalizeAssertionBounds(options.assertionBounds),
      onProgress: options.onProgress, onAssertionPlan: options.onAssertionPlan,
      registerFunctions: options.registerFunctions, expressions: options.expressions,
      compileSchema: options.compileSchema, physicalTarget: options.physicalTarget,
      shadowFixture: options.shadowFixture, model: options.model, hosts, shadowCache: options.shadowCache,
      signal: options.signal, deadline: options.deadline, runtime, check, namespace: names.namespace,
      // the primary renders a namespace's table plans again; the shadow replays what it admitted
      replanTables: !shadowReplay };
    check();
    if (options.physicalTarget !== undefined) physicalTargetOf(options.physicalTarget);
  }
  catch (error) { return admissionRefused(target, error); }
  const referenceDriver = options.shadowDriver ?? target.driver;
  // whatever a run meets leaves migrate() classified: a driver error is
  // JD0023 with its class, never the binding's own error
  return attempt(() => withMigrationConnection(target, (connection) => {
    if (connection.mustQueue) throw refuse('JD0021', 'migration needs an exclusively available connection or its owning transaction scope');
    refuseNamespaceDialect(connection, names);
    // the owner lease, taken before the history is read and released however the run ends
    // a held run finds the lease store it follows by the file, as a held store does
    // a namespace's run takes or follows that namespace's own lease
    const lease = owner === undefined ? null : migrationLease(connection, owner, runtime.now, discardAtClose,
      typeof target.driver?.databaseIdentity === 'function'
        ? (/** @type {any} */ c) => target.driver.databaseIdentity(c) : sqliteDatabasePath, names.namespace);
    return chain(migrationWriterSettings(connection, check), () => holdingLease(lease, () => chain(registerDeriveFunctions(connection), () => chain(options.registerFunctions?.(connection), () => {
      check();
      const dialect = connection.dialect, statements = historyStatements(dialect, names);
      let historyExists = false;
      return chain(readMigrationHistory(connection, true, names), (observed) => {
        const appliedRows = observed.history.rows;
        const header = checkHistoryIdentity(observed, migrations, replay);
        const endpoint = checkHistoryChain(migrations, appliedRows.length, header, options, replay);
        const expectedFrom = endpoint.shape;
        // the history and identity rows this run last attested, and their
        // canonical text: a read identical to them is checked from where the
        // attestation ended, so a link checks only what it adds
        let expectedRows = appliedRows, expectedSide = observed.identity;
        historyExists = observed.history.present;
        const verifyHistory = (scope, count) => chain(readMigrationHistory(scope, true, names), (current) => {
          if (current.history.rows.length !== count
            || !sameCanonical(current.history.rows, expectedRows)
            || !sameCanonical(current.identity, expectedSide))
            throw refuse('JD0022', 'migration history changed while acquiring its writer; no step ran');
          checkHistoryIdentity(current, migrations, replay, count);
        });
        const pending = migrations.slice(appliedRows.length);
        for (const migration of pending) checkPreservationPlan(migration, dialect);
        // a namespace's pending documents are the planner's own, checked once
        // on the primary (the shadow replays what the primary admitted)
        if (names.namespace !== undefined && !shadowReplay)
          for (const migration of pending)
            refuseUnplannedSteps(migration, dialect, names.namespace, options.expressions, mappingFor(connection, options.expressions));
        const finalTarget = options.physicalTarget ?? migrations.at(-1)?.physical?.target
          ?? (migrations.length === header.legacyCount && header.legacyTarget !== null ? JSON.parse(header.legacyTarget) : undefined);
        const acceptTarget = (scope, targetShape) => targetShape === undefined ? null
          : chain(comparePhysicalTarget(scope, targetShape, names.namespace), (difference) => {
            if (difference !== null) throw refuse('JD0023', `the migrated physical target differs: ${difference}`);
          });
        if (pending.length === 0) {
          const result = { applied: [], skipped: appliedRows.map((row) => row.id), upToDate: true };
          return finalTarget === undefined ? result : writeTransaction(connection, (scope) =>
            chain(lockMigration(scope, check), () => chain(verifyHistory(scope, appliedRows.length), () => chain(acceptTarget(scope, finalTarget), () => result))), options.signal);
        }
        // every host step the run will execute has its host at the version
        // its document names: the pending ones here, and — since the shadow
        // replays the whole chain from the baseline — every one there
        for (const migration of options.shadow === false ? pending : migrations) {
          migration.steps.forEach((step, index) => {
            if (step?.kind !== 'host') return;
            const host = hosts[step.run];
            if (host === undefined || host.version !== step.version) throw hostRefusal(migration, index, step, host);
          });
        }
        // a rebuild changes the connection's foreign-key setting outside any
        // transaction, so a link that rebuilds cannot share one with another
        const bracketed = (migration) => migration.steps.some((s) => s.kind === 'rebuild' || s.kind === 'table' && s.plan.rebuild)
          && dialect.capabilities.foreignKeysAlwaysOn !== true;
        const rebuilding = atomic ? pending.find(bracketed) : undefined;
        if (rebuilding !== undefined) {
          throw refuse('JD0026', `migration '${rebuilding.id}' rebuilds a table, which changes the connection's `
            + 'foreign-key setting outside any transaction — an atomic run cannot hold it; run the chain without atomic');
        }
        // on PostgreSQL a run given no shadow driver replays in a disposable
        // namespace of the store's own schema, rolled back when it ends
        const inSchema = !shadowReplay && options.shadow !== false && options.shadowDriver === undefined && dialect.name === 'postgres';
        if (inSchema) refuseSchemaShadow(migrations, options);
        if (pending.some((m) => m.physical) && options.shadow !== false && options.shadowFixture === undefined)
          throw refuse('JD0021', 'physical preservation plans require shadow:false or an explicit shadowFixture initializer');
        if (options.shadow !== false && (typeof referenceDriver?.open !== 'function'
          || options.shadowPath !== undefined && options.shadowPath !== ':memory:'
            && target.path !== undefined && options.shadowPath === target.path))
          throw refuse('JD0021', 'shadow replay needs an independent driver and disposable path');
        // a first run that verifies its end against a model starts where its
        // baseline's store left the database: each table the baseline model
        // owns exists, or no link is recorded at all (the run could only end
        // refused, its links already standing)
        const baselineHeld = appliedRows.length === 0 && header.legacyCount === 0 && !shadowReplay
          && options.model !== undefined && options.physicalTarget === undefined && !pending.some((m) => m.physical)
          ? refuseAbsentBaseline(connection, options.baseline, options.expressions, names.namespace) : null;
        // a replay a host's cache saw pass with these very inputs is not run
        // again; a fixture, a file, an adopted boundary or a shadow the host
        // provisions on a server (anything but SQLite's private memory) always replays
        const shadowState = shadowStateOf(options.shadowCache) ?? null;
        const memo = options.shadow === false || shadowState === null || options.shadowFixture !== undefined
          || header.legacyCount !== 0 || (options.shadowPath ?? ':memory:') !== ':memory:' || dialect.name !== 'sqlite' ? null
          : shadowKey(shadowState, { dialect: dialect.name, namespace: names.namespace, baseline: options.baseline,
            model: options.model, physicalTarget: options.physicalTarget, batchSize, assertionBounds: runOptions.assertionBounds,
            hosts, compileSchema: options.compileSchema, registerFunctions: options.registerFunctions, expressions: options.expressions,
            runtime: options.runtime,
          }, migrations.map((migration) => documentText(migration)));
        const remembered = memo !== null && shadowPassed(/** @type {any} */ (shadowState), memo);
        const reported = shadowState === null ? {} : { shadowRemembered: remembered };
        const shadowRun = chain(baselineHeld, () => options.shadow === false || remembered ? null : chain(replayOnShadow(connection, referenceDriver,
          options.shadowPath ?? ':memory:', options.baseline, migrations, options.model, runOptions,
          header.legacyCount === 0 ? undefined : { header, documents: migrations.slice(0, header.legacyCount).map(canonicalizeJson) }, names, inSchema),
        () => { if (memo !== null) rememberShadow(/** @type {any} */ (shadowState), memo); }));
        return chain(shadowRun, () => {
          if (options.dryRun === true) {
            const rendered = [], counts = {};
            /** @type {string | null} */
            let textEncoding = null;
            const collect = (/** @type {number} */ i) => {
              const migration = pending[i];
              // the preconditions are listed, never counted: a dry run reads
              // no table's rows against a CHECK
              for (const check of intervalPreconditionsOf(migration, dialect, mappingFor(connection, runOptions.expressions)))
                rendered.push(`-- precondition: ${check.what ?? 'interval'} '${check.interval}' on '${check.collection}'`);
              // a namespace's run shows the text it executes
              const linked = linkStatements(migration, dialect, names.namespace), executed = linked.sql;
              for (const migrationStep of migration.steps) {
                if (migrationStep.kind === 'ddl') rendered.push(executed(migrationStep.sql), ...[linked.recorded(migrationStep.sql) ?? []].flat());
                else if (migrationStep.kind === 'sql') rendered.push(`-- data step (sql): ${migrationStep.note ?? ''}`, executed(migrationStep.sql));
                else if (migrationStep.kind === 'table') {
                  rendered.push(`-- guarded table '${migrationStep.plan.table}'`, ...[...migrationStep.plan.statements, ...migrationStep.plan.finish]
                    .map((/** @type {string} */ sql) => physicalSql(names.namespace, sql)));
                }
                else if (migrationStep.kind === 'rebuild') {
                  const table = physicalName(names.namespace, migrationStep.table);
                  rendered.push(`-- rebuild '${migrationStep.table}' (§10 procedure)`, ...migrationStep.create.map(executed),
                    executed(migrationStep.copy), dialect.ddl.dropTable(table),
                    dialect.ddl.renameTable(linked.temporary(migrationStep.table), table), ...migrationStep.indexes.map(executed));
                  if (dialect.capabilities.foreignKeysAlwaysOn !== true) rendered.push(dialect.pragma.foreignKeyCheck());
                  if (dialect.name === 'postgres') {
                    rendered.push(`-- the primary key is renamed to ${dialect.quoteIdentifier(postgresKeyName(table,
                      dialect.maxIdentifierBytes))} where no other relation holds that name`);
                  }
                }
                else if (migrationStep.kind === 'jslt') rendered.push(`-- jslt transform over '${migrationStep.collection}'`);
                else if (migrationStep.kind === 'host') {
                  rendered.push(`-- host step '${migrationStep.run}' (version ${migrationStep.version})`
                    + `${migrationStep.note === undefined ? '' : `: ${migrationStep.note}`}`);
                }
                else {
                  const operation = compileDocumentStep(migrationStep, migration.steps.indexOf(migrationStep), {
                    migrationId: migration.id, compileJslt: compileStepJslt, compileQuery: compileStepQuery,
                    assertionBounds: runOptions.assertionBounds,
                  });
                  const strategy = textEncoding !== null
                    || assertionProvider(migrationStep.assert, migrationStep.collection, operation.shape) === null ? operation.strategy : 'provider';
                  rendered.push(`-- assert over '${migrationStep.collection}' (${strategy}; ${operation.reason})`);
                }
              }
              const transforms = migration.steps.filter((s) => s.kind === 'jslt');
              const count = (/** @type {number} */ j) => {
                const current = transforms[j], mapping = entityStepMapping(runOptions, current.collection, current, dialect);
                const table = mapping?.mapping.table ?? physicalName(names.namespace, current.collection);
                // Preview reads current relations; earlier planned SQL may create
                // this table/view or change its rows, but is not executed here.
                return chain(useStatementOnce(connection, dialect.introspect.tables(), (catalog) => catalog.all([])), (relations) => {
                  if (!relations.some((relation) => String(relation.name) === table)) {
                    setObjectMember(counts, current.collection, null);
                    return null;
                  }
                  return chain(useStatementOnce(connection,
                    `SELECT COUNT(*) AS ${dialect.quoteIdentifier('n')} FROM ${dialect.quoteIdentifier(table)}`,
                    (statement) => statement.get([])), (row) => { setObjectMember(counts, current.collection, row.n); });
                });
              };
              return inOrder(transforms.length, count);
            };
            // the run counts natively only where text order is code point order
            const asserts = pending.some((migration) => migration.steps.some((step) => step.kind === 'query'));
            return chain(asserts ? nonCodePointEncoding(connection) : null, (encoding) => {
              textEncoding = encoding;
              return chain(inOrder(pending.length, collect), () => ({ dryRun: true, pending: pending.map((m) => m.id),
                statements: rendered, counts, shadowValidated: options.shadow !== false, ...reported }));
            });
          }
          const applied = [];
          /** The links recorded without running their steps ({@link heldByStore}). @type {Set<string>} */
          const heldLinks = new Set();
          // the checks the chain's end makes: the model's real-data
          // validation and its shape, against the last link
          const finalChecks = (scope, migration) => acceptMigrationModel(scope, options.model,
            { compileSchema: options.compileSchema, batchSize, expressions: options.expressions,
              registerFunctions: options.registerFunctions }, referenceDriver, migration.physical, finalTarget);
          const record = (scope, migration) => chain(readMigrationHistory(scope, true, names), (current) => {
            const rows = current.history.rows, at = expectedRows.length;
            if (rows.length !== at + 1 || rows[at].id !== migration.id
              || !sameCanonical(rows.slice(0, at), expectedRows)
              || !sameCanonical(current.identity, expectedSide))
              throw refuse('JD0022', 'a migration changed its existing history or identity metadata');
            // the rows before this link's are the attested ones: its own is checked
            checkAppliedRows(current, migrations, at);
            const entries = [{ key: `receipt:${at}`, value: receiptText(migration, canonicalizeJson(rows[at])) }];
            const publish = replay === undefined ? !current.identity.present : at + 1 === header.legacyCount;
            if (publish) entries.push({ key: 'header', value: canonicalizeJson(header) });
            // what the identity table reads once the entries are in, in its key order
            const written = { present: true, rows: [...current.identity.rows, ...entries.map(({ key, value }) => ({ key, value }))]
              .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0) };
            return chain(current.identity.present ? null : scope.exec(statements.createIdentity), () =>
              chain(writeIdentityRows(scope, entries, check, names), () => chain(readMigrationHistory(scope, true, names), (recorded) => {
                // read back as written: the receipts before this link's stand
                // attested; anything else is checked whole
                const asWritten = sameCanonical(recorded.history.rows, rows) && sameCanonical(recorded.identity, written);
                checkHistoryIdentity(recorded, migrations, replay, asWritten ? at : 0);
                expectedRows = recorded.history.rows;
                expectedSide = recorded.identity;
              })));
          });
          // a link ends with the database's own foreign-key check, before its
          // history row: a reference a step broke refuses the link, listed.
          // The check reads the whole database, so it is taken before the
          // steps too, in the same transaction: a violation already there (an
          // orphan written while enforcement was off) is not the link's doing,
          // under the name the link's renames leave its table and parent
          const foreignKeyCheck = (scope, migration, before) => (before === null ? null
            : chain(foreignKeyViolations(scope, names.namespace), (after) => {
              const renamed = renamesOf(migration.steps);
              const violations = introducedViolations(before, /** @type {any[]} */ (after), { table: renamed, parent: renamed });
              if (violations.length === 0) return null;
              const listed = violations.slice(0, 10);
              throw Object.assign(refuse('JD0023', `migration '${migration.id}' leaves ${violations.length} foreign-key `
                + `violation(s): ${JSON.stringify(listed)}${violations.length > listed.length ? ' …' : ''}`),
              { class: 'constraint', retryable: false });
            }));
          // one link's work in the transaction or savepoint it is given: the
          // foreign-key baseline, the interval preconditions over the rows
          // its steps will put under a CHECK, its steps, its physical
          // checks, the foreign-key check, its history row — and, for the
          // chain's last link, the final checks
          const linkWork = (scope, migration, final) => {
            let allocations;
            /** @type {any[] | null} */
            let violationsBefore = null;
            let work = chain(foreignKeyViolations(scope, names.namespace), (rows) => { violationsBefore = rows; });
            work = chain(work, () => (migration.physical
              ? chain(verifyPreservation(scope, migration.physical, false, [], names.namespace), (state) => { allocations = state; }) : null));
            work = chain(work, () => historyExists ? null : chain(scope.exec(statements.create), () => { historyExists = true; }));
            // a link whose target the database already holds is recorded without running its steps
            /** @type {boolean | 'other steps'} */
            let holds = false;
            work = chain(work, () => chain(heldByStore(scope, migration, runOptions.expressions, names.namespace), (held) => {
              holds = held;
              if (holds === true) heldLinks.add(migration.id);
            }));
            work = chain(work, () => (holds === true ? null : intervalPreconditions(scope, migration, runOptions)));
            work = chain(work, () => (holds === true ? null : holds === false ? runSteps(scope, migration, runOptions)
              : attempt(() => runSteps(scope, migration, runOptions), heldStepFailure)));
            work = chain(work, () => migration.physical ? verifyPreservation(scope, migration.physical, true, allocations, names.namespace) : null);
            work = chain(work, () => acceptTarget(scope, final ? finalTarget : migration.physical?.target));
            work = chain(work, () => final ? finalChecks(scope, migration) : null);
            work = chain(work, () => foreignKeyCheck(scope, migration, violationsBefore));
            if (replay !== undefined && expectedRows.length + 1 === header.legacyCount) {
              const legacyTarget = header.legacyTarget === null ? undefined : JSON.parse(header.legacyTarget);
              work = chain(work, () => chain(acceptTarget(scope, legacyTarget), () =>
                acceptMigrationModel(scope, inNamespace(JSON.parse(header.legacyModelSource), names.namespace), runOptions, referenceDriver, migration.physical, legacyTarget)));
            }
            return chain(work, () => {
              // the receipt's own stamp, admitted before its insert: a clock
              // that stopped answering an integer refuses this link whole —
              // the whole chain in an atomic run, and in the shadow's replay
              // before the database runs any step
              const stamp = receiptStamp(runtime, 'migrate()', shadowReplay
                ? `the shadow's replay refused migration '${migration.id}', and no step ran on the database`
                : atomic ? `the atomic run rolled back whole, migration '${migration.id}' and every link before it`
                  : `migration '${migration.id}' rolled back whole, and the links before it stand`);
              return chain(useStatementOnce(scope, statements.insert, (insert) =>
                insert.run([migration.id, stamp, migration.from, migration.to, migrationChecksum(migration), migration.steps.length])),
              () => record(scope, migration));
            });
          };
          // a link's locks: the migration's, and where the run gives notice on an
          // engine with the notice's lock, that lock exclusive — it waits for the
          // transactions of stores that heed the notice and began before it
          const fenceLock = notice === undefined || shadowReplay ? undefined : connection.dialect.fenceLock?.(names.fence);
          const lockLink = (/** @type {any} */ scope) => chain(lockMigration(scope, check), () => (fenceLock === undefined ? undefined
            : useStatementOnce(scope, fenceLock.exclusive, (statement) => statement.get([]))));
          // link by link: each commits on its own, and the last makes the final checks
          const applyNext = (/** @type {number} */ i) => {
            check();
            const migration = pending[i], last = i === pending.length - 1;
            const body = (scope) => {
              check();
              // Admission may have waited behind a different process. Never rerun
              // a body using receipts read before that process committed.
              // the lease is extended as the link's first write and again as its
              // last, so it holds for leaseMs from the link's commit
              return chain(lockLink(scope), () => chain(lease?.renew(scope), () => chain(verifyHistory(scope, appliedRows.length + applied.length), () =>
                chain(linkWork(scope, migration, last), (done) => chain(lease?.renew(scope), () => done)))));
            };
            // a held run pauses its lease store's own renewal while the link holds the write lock
            const transaction = () => (lease?.within ?? ((/** @type {() => any} */ fn) => fn()))(() => writeTransaction(connection, body, options.signal));
            return chain(attempt(() => bracketed(migration) ? withForeignKeySettings(connection, transaction) : transaction(),
              (error) => runFailure(error, `migration '${migration.id}' failed`)), () => {
              historyExists = true; applied.push(migration.id);
            });
          };
          // atomic: ONE immediate transaction, a savepoint per link, and the
          // final checks once every link ran — the chain commits whole or not
          // at all, so a repair link after a narrowing lands before the check
          const applyAtomically = () => {
            check();
            const body = (scope) => {
              check();
              return chain(lockLink(scope), () => chain(lease?.renew(scope), () => chain(verifyHistory(scope, appliedRows.length), () => {
                const next = (/** @type {number} */ i) => {
                  check();
                  const migration = pending[i];
                  return chain(attempt(() => scope.transaction((link) => linkWork(link, migration, false)),
                    (error) => runFailure(error, `migration '${migration.id}' failed`)), () => {
                    applied.push(migration.id);
                  });
                };
                return chain(inOrder(pending.length, next), () => chain(acceptTarget(scope, finalTarget), () =>
                  chain(finalChecks(scope, pending.at(-1)), (done) => chain(lease?.renew(scope), () => done))));
              })));
            };
            return attempt(() => (lease?.within ?? ((/** @type {() => any} */ fn) => fn()))(() => writeTransaction(connection, body, options.signal)),
              (error) => runFailure(error, 'the atomic migration run failed'));
          };
          // every link this run applies is stamped by this clock: one it
          // cannot store refuses here, before the first link's steps
          receiptStamp(runtime, 'migrate()', 'no step ran');
          const apply = () => (atomic ? applyAtomically() : inOrder(pending.length, applyNext));
          return chain(notice === undefined || shadowReplay ? apply() : givingNotice(connection, names, notice, runtime.now, apply),
            () => ({ applied, skipped: appliedRows.map((row) => row.id), shape: expectedFrom,
              held: applied.filter((id) => heldLinks.has(id)), ...reported }));
        });
      });
    }))));
  }), (error) => runFailure(error, 'the migration failed'));
}

/** Plan an existing file's explicit preservation migration. Every source object
 * needs a disposition; source/target assertions preserve application-owned facts.
 * `namespace` plans it over a store namespace's objects (SQLite): its source,
 * scope and dispositions are their logical ones, so the document names no
 * namespace, and a plan of no steps — a baseline receipt — runs in that
 * namespace (`migrate`).
 * @param {any} connection @param {any} fromModel @param {any} toModel
 * @param {{ id: string, steps: any[], dispositions: Record<string, 'preserve'|'replace'|'drop'>,
 *   assertions?: { sql: string, params?: any[], expected: any[] }[],
 *   physicalTarget?: any, namespace?: string }} options @returns {any} */
export function planPhysicalMigration(connection, fromModel, toModel, options) {
  readOptions(options, ['id', 'steps', 'scope', 'dispositions', 'assertions', 'physicalTarget', 'namespace'], 'planPhysicalMigration()');
  const namespace = checkNamespace(options?.namespace, "planPhysicalMigration() option 'namespace'");
  asHistory(() => normalizeEntities(fromModel)); normalizeEntities(toModel);
  if (!options || typeof options.id !== 'string' || !options.id || !Array.isArray(options.steps))
    throw refuse('JD0021', 'a physical plan requires id and explicit steps');
  const scope = options.scope === undefined ? undefined
    : physicalScopeOf(options.scope, connection.dialect, ownedTables(fromModel, toModel, options.steps));
  return chain(preservationSchemaOf(connection, namespace), (whole) => {
    // a scoped plan inventories its own tables and their programs alone
    const source = scope === undefined ? whole : whole.filter((object) => scope.tables.includes(object.owner));
    const dispositions = options.dispositions ?? {};
    const keys = source.map(physicalObjectKey);
    const unknown = Object.keys(dispositions).filter((key) => !keys.includes(key));
    const missing = keys.filter((key) => !['preserve', 'replace', 'drop'].includes(dispositions[key]));
    if (unknown.length > 0 || missing.length > 0) {
      // name what is off, so a plan over hundreds of objects says which
      const named = (/** @type {string[]} */ list, /** @type {string} */ what) => (list.length === 0 ? []
        : [`${list.length} ${what} (${list.slice(0, 5).join(', ')}${list.length > 5 ? ', …' : ''})`]);
      throw refuse('JD0021', 'every physical source object must have an explicit preserve, replace or drop disposition: '
        + [...named(missing, 'source object(s) without one'), ...named(unknown, 'disposition(s) naming no source object')].join('; ')
        + (scope === undefined ? '' : ' — a scope inventories its tables and their indexes and triggers'));
    }
    const assertions = options.assertions ?? [];
    for (const assertion of assertions) {
      if (!assertion || typeof assertion.sql !== 'string' || !/^SELECT\b/i.test(assertion.sql.trim()) || !Array.isArray(assertion.expected))
        throw refuse('JD0021', 'preservation assertions require a SELECT and expected rows');
      // a namespace's run reads each over its own tables: one it cannot move there is refused now
      physicalSql(namespace, assertion.sql);
    }
    const identity = migrationIdentity(fromModel, toModel);
    const migration = { $migration: MIGRATION_VERSION, id: options.id,
      from: hashContent(identity.from), to: hashContent(identity.to), identity,
      steps: options.steps, physical: { source, ...(scope === undefined ? {} : { scope }), dispositions, assertions,
        ...(connection.dialect.migration ? { dialect: connection.dialect.name, schema: connection.dialect.schema } : {}),
        ...(options.physicalTarget === undefined ? {} : { target: structuredClone(options.physicalTarget) }) } };
    checkMigrationDocument(migration);
    checkPreservationPlan(migration, connection.dialect);
    return migration;
  });
}

/** Validate saved plans again at execution, including SQL ownership boundaries. */
function checkPreservationPlan(migration, dialect) {
  checkMigrationStatements(migration, dialect);
  checkPhysicalPreservation(migration.physical, dialect);
  if (migration.physical !== undefined && migration.steps.some((step) => !['ddl', 'sql', 'rebuild', 'table', 'jslt', 'query', 'host'].includes(step.kind)))
    throw refuse('JD0021', 'invalid physical preservation step');
}

/** A saved step is one statement or one trigger program. Transaction aliases
 * and trailing statements cannot escape its savepoint or publish partial work.
 * A PostgreSQL rebuild step's first statement may be its own table's lock
 * (`rebuildLockSql`), exactly; no other LOCK passes. */
function checkMigrationStatements(migration, dialect) {
  const fragments = migration.steps.flatMap((step) => step.kind === 'rebuild'
    ? [...(step.create ?? []).filter((sql, at) => at !== 0 || !isRebuildLock(dialect, step, sql)),
      step.copy, ...(step.indexes ?? [])] : step.kind === 'table'
      ? [...step.plan.statements, ...step.plan.finish] : ['ddl', 'sql'].includes(step.kind) ? [step.sql] : []);
  for (const sql of fragments) {
    if (dialect?.migration) {
      if (isAllocationBlock(dialect, sql)) continue;
      // a block that names a key but is not what this release renders for it: say so, where
      // the statement check would only say that a `DO` is not one transactional statement
      if (allocationBlockOf(sql) !== null) {
        throw refuse('JD0021', `an allocation block of migration '${migration.id}' is not the one this release renders for its key: `
          + 'plan the migration again');
      }
      dialect.migration.checkSql(sql);
      continue;
    }
    const tokens = typeof sql === 'string' ? sqlTokens(sql) : [];
    const words = tokens.filter((t) => t.kind === 'word').map((t) => t.value.toUpperCase());
    const fail = () => { throw refuse('JD0021', 'migration steps cannot change transaction or connection ownership; use one statement per step'); };
    if (!['CREATE', 'ALTER', 'DROP', 'INSERT', 'UPDATE', 'DELETE', 'WITH', 'REPLACE'].includes(words[0])
      || words.some((w) => /^(?:COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ATTACH|DETACH|PRAGMA|VACUUM)$/.test(w)))
      fail();
    const trigger = words[0] === 'CREATE' && (words[1] === 'TRIGGER'
      || ['TEMP', 'TEMPORARY'].includes(words[1]) && words[2] === 'TRIGGER');
    if (!trigger) {
      if (words.includes('BEGIN') || tokens.some((token, i) => token.kind === 'symbol'
        && token.value === ';' && i !== tokens.length - 1)) fail();
      continue;
    }
    const begin = tokens.findIndex((token) => isKeyword(token, 'BEGIN'));
    if (begin < 0) fail();
    let depth = 1, end = -1;
    for (let i = begin + 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.kind !== 'word') continue;
      const word = token.value.toUpperCase();
      if (word === 'CASE' || word === 'BEGIN') depth++;
      else if (word === 'END' && --depth === 0) { end = i; break; }
    }
    if (end < 0 || tokens.slice(end + 1).some((token, i) => i !== 0 || token.kind !== 'symbol' || token.value !== ';')) fail();
  }
}
