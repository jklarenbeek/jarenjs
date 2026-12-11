//@ts-check
/**
 * @file The entity model walk: `x-entity` normalization with a CLOSED
 * vocabulary, relation resolution with inverse agreement, and
 * `explainMapping` — the derived physical shape as plain data, so the
 * hybrid mapping rule is golden-testable rather than folklore.
 *
 * Entity mapping enumerates top-level properties, resolving `$ref`
 * and shallow-merging `allOf` through `@jarenjs/validate/references`.
 * Nested values stay in the JSONB document. A separate recursive guard
 * uses the shared schema-position vocabulary to refuse mapping
 * annotations the entity walk would not read; named map members and
 * literal data remain data throughout that check.
 */

import {
  collectSameDocumentAnchors, resolveSameDocumentRef,
} from '@jarenjs/validate/references';
import { compileJsonQuery } from '@jarenjs/json/query';
import { isJsonObject, isJsonContainer, setObjectMember } from '@jarenjs/core/object';

import { DbCompileError } from './errors.js';
import { IDENTIFIER, checkNamespace, physicalName } from './engine-metadata.js';
import { physicalSql } from './namespace-sql.js';
import { SCALAR_TYPES } from './scalar-types.js';
import { refuseUnknownModelMembers, readOptions } from './options.js';
import { isStoreTemporals, unseamed } from './temporal-seam.js';
import { columnCodec, normalizePhysical } from './physical.js';
import { normalizeInvariants, resolveInvariants } from './invariants.js';
import { schemaPosition } from './schema-positions.js';
import { memberNames, modelPath } from './model-path.js';
import { boundsText } from './text-prefix.js';
import { expressionMembers, expressionShape } from './expression.js';

/** The closed `x-entity` vocabulary; anything else is `JD0030`. */
const ENTITY_MEMBERS = new Set(['key', 'unique', 'index', 'default', 'column', 'relation', 'version', 'temporal']);
/** The `x-entity` members that are flags. */
const BOOLEAN_MEMBERS = ['key', 'unique', 'index', 'version'];
/** The closed members of an entity declaration (MODEL-FORMAT §9); `x-rename`
 * is the migration planner's hint. */
const DECLARATION_MEMBERS = ['schema', 'indexes', 'physical', 'invariants', 'x-rename'];
/** The closed members of an entity-level index (MODEL-FORMAT §9.2). */
const ENTITY_INDEX_MEMBERS = ['name', 'path', 'expression', 'unique', 'where', 'doubleOrder'];
/** The collection index members that need a generated column, which an entity
 * table never has: recognized, and refused by name before any other member. */
const GENERATED_INDEX_MEMBERS = ['derive', 'precision', 'dims', 'physical'];
/** The member an entity index path names: one top-level member, written
 * `$.<member>` or, for any name, `$['<member>']`; `undefined` for any other
 * path. @param {string} path @returns {string | undefined} */
const indexMember = (path) => {
  const names = memberNames(path);
  return names?.length === 1 ? names[0] : undefined;
};
/** Why an entity index reads only what a column holds. */
const COLUMN_MAPPED = 'an entity index reads column-mapped top-level members as their columns hold them, '
  + 'and an entity table has no generated column — map it as a column (a top-level scalar property)';
const RELATION_MEMBERS = new Set(['to', 'many', 'via', 'through', 'onDelete']);
const ON_DELETE = new Set(['cascade', 'restrict', 'setNull']);

/**
 * The one JSON scalar type a closed set names, or `undefined` when it
 * names none (no `enum`, an empty one, or a mix of types). `null` is
 * not a type of its own here — it is the set's nullability, exactly as
 * `['string', 'null']` is a nullable string — and a set of only `null`
 * names nothing. Numbers answer `integer` when every value is one,
 * since a column typed `number` would store `5` and read back `5.0`.
 * @param {any} values - a schema's `enum`, whatever it is
 * @returns {string | undefined}
 */
function enumScalarType(values) {
  if (!Array.isArray(values)) return undefined;
  const present = values.filter((value) => value !== null);
  if (present.length === 0) return undefined;
  /** @type {Set<string>} */
  const types = new Set();
  for (const value of present) {
    const type = typeof value === 'number'
      ? (Number.isInteger(value) ? 'integer' : 'number')
      : typeof value;
    if (!SCALAR_TYPES.has(type)) return undefined;
    types.add(type);
  }
  if (types.size === 1) return [...types][0];
  // 5 and 5.5 are one numeric column, never two types
  return types.size === 2 && types.has('integer') && types.has('number') ? 'number' : undefined;
}

/**
 * @param {string} reason
 * @param {string} docPath
 * @param {string} [code]
 * @returns {DbCompileError}
 */
function modelError(reason, docPath, code = 'JD0005') {
  return new DbCompileError(code, reason, docPath);
}

/**
 * Resolve a property subschema to its effective shape: follow a local
 * `$ref`, then shallow-merge `allOf` branches (last write wins for
 * scalars; the entity walk needs `type`, `format`, `enum` and
 * `x-entity`, nothing deeper).
 * @param {any} node
 * @param {any} root - the entity schema (same-document refs only)
 * @param {Map<string, any>} anchors
 * @param {string} docPath
 * @returns {any}
 */
function effectiveSchema(node, root, anchors, docPath) {
  if (!isJsonObject(node))
    return {};
  let resolved = node;
  if (typeof node.$ref === 'string') {
    const target = resolveSameDocumentRef(node.$ref, root, anchors);
    if (target === undefined) {
      throw modelError(`the $ref '${node.$ref}' does not resolve inside the entity schema`,
        docPath);
    }
    resolved = /** @type {any} */ (target);
  }
  if (!Array.isArray(resolved.allOf)) return resolved;
  const merged = { ...resolved };
  delete merged.allOf;
  for (const branch of resolved.allOf) {
    const flat = effectiveSchema(branch, root, anchors, docPath);
    for (const key of Object.keys(flat)) {
      if (!(key in merged)) merged[key] = flat[key];
    }
  }
  return merged;
}

/**
 * A property's `x-entity.temporal` (MODEL-FORMAT §9.3), normalized by the
 * temporal seam as a collection's `temporals[]` entry naming the property:
 * the seam is required (`JD0017`), and it holds the rest of the block to
 * the member's rules.
 * @param {string} name @param {any} block - the property's `x-entity`
 * @param {any} effective - the property's effective schema
 * @param {string} propertyPath @param {any} hooks - the seam's, or `null`
 * @returns {any}
 */
function entityTemporal(name, block, effective, propertyPath, hooks) {
  const at = `${propertyPath}/x-entity/temporal`;
  if (hooks === null) throw unseamed(at);
  return hooks.normalizeEntity(name, block, effective, propertyPath);
}

/**
 * Normalize one property's `x-entity` block against the closed set.
 * @param {any} block
 * @param {string} docPath
 * @returns {any}
 */
function normalizeEntityBlock(block, docPath) {
  if (block === undefined) return {};
  if (!isJsonObject(block))
    throw modelError('x-entity must be an object', docPath);
  for (const member of Object.keys(block)) {
    if (!ENTITY_MEMBERS.has(member)) {
      throw new DbCompileError('JD0030',
        `unknown x-entity member '${member}' — the vocabulary is closed `
        + '(key, unique, index, default, column, relation, version, temporal) because a silently '
        + 'ignored mapping directive loses data',
        `${docPath}/${member}`);
    }
  }
  // a flag that is not a boolean was read as false: `key: 'true'` dropped a
  // member from a composite key, `version: 1` the optimistic guard
  for (const member of BOOLEAN_MEMBERS) {
    if (block[member] !== undefined && typeof block[member] !== 'boolean')
      throw modelError(`x-entity.${member} is true or false`, `${docPath}/${member}`);
  }
  if (block.relation !== undefined) {
    const relation = block.relation;
    if (!isJsonObject(relation))
      throw modelError('x-entity.relation must be an object', `${docPath}/relation`);
    for (const member of Object.keys(relation)) {
      if (!RELATION_MEMBERS.has(member)) {
        throw new DbCompileError('JD0030',
          `unknown x-entity relation member '${member}'`,
          `${docPath}/relation/${member}`);
      }
    }
    if (relation.many !== undefined && typeof relation.many !== 'boolean')
      throw modelError('x-entity.relation.many is true or false', `${docPath}/relation/many`);
  }
  return block;
}

/**
 * Validate a default declaration.
 * @param {any} declared
 * @param {string} docPath
 * @param {any} [queryOptions] - the store's calendar seam, as `{ calendar }`
 */
function checkDefault(declared, docPath, queryOptions = undefined) {
  if (declared === 'now' || declared === 'updated' || declared === 'uuid'
    || declared === 'auto') return;
  if (isJsonObject(declared)
    && (Object.hasOwn(declared, 'value') !== Object.hasOwn(declared, 'query'))
    && Object.keys(declared).length === 1) {
    if (Object.hasOwn(declared, 'query')) {
      // compiled where the model is checked, not at the first
      // `store.entity()` call — a default that cannot compile is a model
      // defect, and the engine's reason travels with the model position
      try {
        compileJsonQuery(declared.query, queryOptions);
      }
      catch (cause) {
        throw new DbCompileError('JD0005',
          `the { query } default does not compile: ${/** @type {Error} */ (cause).message}`,
          docPath, /** @type {Error} */ (cause));
      }
    }
    return;
  }
  throw modelError(
    "a default is 'now', 'updated', 'uuid', 'auto', { value: … } or { query: … }",
    docPath);
}

/**
 * Normalize an entity's `indexes` (MODEL-FORMAT §9.2): each one a closed
 * object naming an index over column-mapped top-level members, possibly
 * unique and partial. Which members map to columns is known once relations
 * resolve, so `mappingOf` resolves the paths; the `where` is lowered, and
 * refused, where it is rendered. An entry with an `expression` keeps its
 * shape and the members it reads (`members`, in the order it reads them),
 * and no `paths`.
 * @param {any} spec - the entity declaration
 * @param {string} docPath - the entity's pointer
 * @returns {{ name: string, paths: string[], members?: string[], expression?: any,
 *   unique: boolean, where: any, docPath: string }[]}
 */
function normalizeEntityIndexes(spec, docPath) {
  const declared = spec.indexes;
  if (declared === undefined) return [];
  if (!Array.isArray(declared)) throw modelError('indexes must be an array', `${docPath}/indexes`);
  if (declared.length > 0 && spec.physical !== undefined) {
    throw modelError('an entity with a physical layout declares its indexes in physical.indexes', `${docPath}/indexes`, 'JD0004');
  }
  const names = new Set();
  return declared.map((index, i) => {
    const indexPath = `${docPath}/indexes/${i}`;
    if (!isJsonObject(index)) throw modelError('an index must be an object', indexPath);
    for (const member of GENERATED_INDEX_MEMBERS) {
      if (Object.hasOwn(index, member))
        throw modelError(`an entity index takes no '${member}': ${COLUMN_MAPPED}`, `${indexPath}/${member}`, 'JD0004');
    }
    refuseUnknownModelMembers(index, ENTITY_INDEX_MEMBERS, indexPath, 'index');
    if (typeof index.name !== 'string' || !IDENTIFIER.test(index.name))
      throw modelError('an index needs an identifier name', `${indexPath}/name`);
    if (names.has(index.name)) throw modelError(`duplicate index name '${index.name}'`, `${indexPath}/name`);
    names.add(index.name);
    if (index.unique !== undefined && typeof index.unique !== 'boolean')
      throw modelError(`unique is true or false, got ${JSON.stringify(index.unique)}`, `${indexPath}/unique`);
    refuseDoubleOrder(index, indexPath);
    if (index.expression !== undefined) {
      // the shape only: the host's declarations, and whether the engine
      // computes the function on every connection, are the planner's
      // (`planEntity`), which has both
      const expressionPath = `${indexPath}/expression`;
      if (index.path !== undefined) {
        throw modelError('an index declares a path OR an expression: an expression names the members it reads itself',
          expressionPath, 'JD0004');
      }
      const expression = expressionShape(index.expression, expressionPath);
      if (!Object.hasOwn(expression, 'call')) {
        throw modelError(`index '${index.name}' declares an expression that calls no function: a lone member is a `
          + 'path index (declare it as { "path": "$.<member>" }), and a lone value keys nothing', expressionPath, 'JD0004');
      }
      const members = expressionMembers(expression).map((path) => {
        const member = indexMember(path);
        if (member === undefined) {
          throw modelError(`index '${index.name}' reads '${path}', which is not one member written $.<member> `
            + `or $['<member>']: ${COLUMN_MAPPED}`, expressionPath, 'JD0004');
        }
        return member;
      });
      return { name: index.name, paths: [], members, expression,
        unique: index.unique === true, where: index.where, docPath: indexPath };
    }
    const paths = Array.isArray(index.path) ? index.path : [index.path];
    if (paths.length === 0 || paths.some((path) => typeof path !== 'string' || path === ''))
      throw modelError('an index path is a $.<member> string (a composite index takes a non-empty array of them)', `${indexPath}/path`);
    for (const path of paths) {
      if (indexMember(path) === undefined)
        throw modelError(`the index path '${path}' is not one member written $.<member> or $['<member>']: ${COLUMN_MAPPED}`, `${indexPath}/path`, 'JD0004');
    }
    return { name: index.name, paths: paths.map(indexMember), unique: index.unique === true,
      where: index.where, ...(index.doubleOrder === true ? { doubleOrder: true } : {}), docPath: indexPath };
  });
}

/**
 * An index's `doubleOrder` (MODEL-FORMAT §2): `true` or `false`, on an index
 * over member paths under no condition, unique or not — the index beside it
 * keys a number member's double for every row, after the members before it,
 * so an ordering and a join's equality over it read that index, which a
 * condition does not give, and which a unique index's own key, the digits a
 * writer spelled, does not order. Whether the member holds numbers is the
 * planner's (`ddl.js` `orderIndexesOf`), which reads the schema.
 * @param {any} index @param {string} docPath - the index's pointer
 */
export function refuseDoubleOrder(index, docPath) {
  if (index.doubleOrder === undefined) return;
  if (typeof index.doubleOrder !== 'boolean')
    throw modelError(`doubleOrder is true or false, got ${JSON.stringify(index.doubleOrder)}`, `${docPath}/doubleOrder`, 'JD0005');
  if (index.doubleOrder !== true) return;
  const conflict = index.where !== undefined ? 'where'
    : index.expression !== undefined ? 'expression' : index.derive !== undefined ? 'derive' : null;
  if (conflict !== null)
    throw modelError(`doubleOrder keys the double of an index's number members beside an index over member paths under no condition; this index declares '${conflict}'`,
      `${docPath}/doubleOrder`, 'JD0004');
}

/**
 * Find an `x-entity` block the entity walk would never read — nested
 * inside a property's `properties`, `items`, `anyOf`, … — so it fails
 * the model instead of being ignored. §9.2's promise: a silently
 * ignored mapping directive is a data-loss bug, so the vocabulary is
 * closed in POSITION as well as in name.
 * @param {any} node
 * @param {string} path
 * @param {boolean} read - whether a block AT this node is read
 * @returns {string | null} the docPath of an unread block
 */
function unreadEntityBlock(node, path, read) {
  if (!isJsonContainer(node)) return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const found = unreadEntityBlock(node[i], `${path}/${i}`, read);
      if (found !== null) return found;
    }
    return null;
  }
  for (const key of Object.keys(node)) {
    if (key === 'x-entity') {
      if (!read) return `${path}/x-entity`;
      continue;
    }
    const position = schemaPosition(key);
    const value = node[key];
    if (position === 2 && isJsonObject(value)) {
      for (const name of Object.keys(value)) {
        const found = unreadEntityBlock(value[name], `${path}/${key}/${name}`, false);
        if (found !== null) return found;
      }
    }
    else if (position === 1) {
      const found = unreadEntityBlock(value, `${path}/${key}`, read && key === 'allOf');
      if (found !== null) return found;
    }
  }
  return null;
}

let historyReads = 0;

/**
 * Run a read of a model that is HISTORY, not a declaration: a migration's
 * baseline or an applied step's model. A declaration is refused where its
 * property types disagree with their codecs, but an application whose applied
 * history carries such a model must still plan and apply its next migration,
 * so inside `read` that one check is not made. The scope is synchronous.
 * @template T
 * @param {() => T} read
 * @returns {T}
 */
export function asHistory(read) {
  historyReads++;
  try { return read(); }
  finally { historyReads--; }
}

/**
 * The compile options an entity's own expressions (a `{ query }` default, an
 * invariant's assert) take from the options of a model read: the calendar
 * of the temporal seam (`temporals`, `storeTemporals()` of
 * `@jarenjs/db/temporals`), through which `$instant` and `$wall` compile.
 * @param {any} options @param {string} owner
 * @returns {{ calendar: object } | undefined}
 */
function entityQueryOptions(options, owner) {
  readOptions(options, ['temporals'], owner, 'JD0009');
  if (options?.temporals === undefined) return undefined;
  if (!isStoreTemporals(options.temporals))
    throw new DbCompileError('JD0009', `${owner} option 'temporals' is what storeTemporals() from '@jarenjs/db/temporals' answers`);
  return { calendar: options.temporals.calendar };
}

/** The hooks of the temporal seam an entity's `x-entity.temporal` members are
 * normalized and keyed by, or `null` without it. @param {any} options */
const temporalHooksOf = (options) => options?.temporals?.hooks ?? null;

/**
 * Normalize the `entities` member of a model document.
 * @param {any} model
 * @param {{ temporals?: any }} [options] - `temporals`: the temporal seam
 *   (`storeTemporals()` of `@jarenjs/db/temporals`), whose calendar an
 *   entity's `{ query }` defaults and invariants compile with, so `$instant`
 *   and `$wall` there compile; without it either is `JD0005` (wrapping `JQ0003`)
 * @returns {Map<string, any>} entity name -> normalized entity
 */
export function normalizeEntities(model, options = undefined) {
  return entitiesOf(model, entityQueryOptions(options, 'normalizeEntities()'), temporalHooksOf(options));
}

/** @param {any} model @param {{ calendar: object } | undefined} queryOptions
 * @param {any} [temporalHooks] - the temporal seam's hooks, or `null`
 * @returns {Map<string, any>} */
function entitiesOf(model, queryOptions, temporalHooks = null) {
  const declared = model?.entities;
  if (declared === undefined) return new Map();
  if (!isJsonObject(declared)
    || Object.keys(declared).length === 0)
    throw modelError('entities must be a non-empty object', '/entities');

  /** @type {Map<string, any>} */
  const entities = new Map();
  for (const name of Object.keys(declared)) {
    const docPath = `/entities/${name}`;
    if (!IDENTIFIER.test(name))
      throw modelError(`entity names are identifiers, got '${name}'`, '/entities');
    const spec = declared[name];
    if (!isJsonObject(spec))
      throw modelError('an entity must be an object', docPath);
    refuseUnknownModelMembers(spec, DECLARATION_MEMBERS, docPath, 'entity');
    const schema = spec.schema;
    if (!isJsonObject(schema)
      || schema.properties === null || typeof schema.properties !== 'object')
      throw modelError('an entity needs an object schema with properties',
        `${docPath}/schema`);

    const anchors = collectSameDocumentAnchors(schema);
    const properties = new Map();
    /** The schema's declared `type` of each property, `undefined` where it declares none.
     * @type {Map<string, string[] | undefined>} */
    const declaredTypes = new Map();
    const keys = [];
    const relations = [];
    /** The properties declared a calendar kind (`x-entity.temporal`). */
    const temporals = [];
    for (const propertyName of Object.keys(schema.properties)) {
      const propertyPath = `${docPath}/schema/properties/${propertyName}`;
      const raw = schema.properties[propertyName];
      const effective = effectiveSchema(raw, schema, anchors, propertyPath);
      declaredTypes.set(propertyName, Array.isArray(effective.type) ? effective.type.filter((t) => typeof t === 'string')
        : typeof effective.type === 'string' ? [effective.type] : undefined);
      const entityBlock = normalizeEntityBlock(
        effective['x-entity'] ?? (isJsonContainer(raw)
          ? raw['x-entity'] : undefined),
        `${propertyPath}/x-entity`);

      // a nullable scalar (`['string', 'null']`) is that scalar; a union
      // of two or more scalar types has no one column type and lives in
      // the document (§9.3) — mapping it by its FIRST member stored `5`
      // as `"5.0"` in a text column
      const scalarMembers = Array.isArray(effective.type)
        ? effective.type.filter((t) => t !== 'null')
        : [effective.type];
      const declaredType = scalarMembers.length === 1 && typeof scalarMembers[0] === 'string'
        ? scalarMembers[0]
        : undefined;
      const union = scalarMembers.length > 1;
      // §9.3's `enum` of scalars row: a closed set of one scalar type
      // names that type even when the member does not spell `type`
      // ({ "enum": ["draft", "open"] }). It is the declaration most
      // worth a CHECK and an index, so it gets the column the table
      // promises rather than falling into the document. A MIXED enum
      // has no one column type and stays in the document, as a union
      // does.
      const type = declaredType !== undefined || union ? declaredType : enumScalarType(effective.enum);

      if (entityBlock.default !== undefined)
        checkDefault(entityBlock.default, `${propertyPath}/x-entity/default`, queryOptions);
      if (entityBlock.default !== undefined && entityBlock.relation !== undefined) {
        throw modelError('a relation member takes no default — it is a projection, not stored state',
          `${propertyPath}/x-entity/default`);
      }
      if (entityBlock.default === 'auto' && entityBlock.key !== true) {
        throw modelError("default: 'auto' is allocated by the database for a single integer key only",
          `${propertyPath}/x-entity/default`);
      }
      // the mapping directives that need a column of their own: on a
      // property the document keeps — `column: 'json'`, a non-scalar, a
      // union — they were accepted and never applied (a key with no key
      // column let duplicates in and broke every read)
      // a calendar kind keys the property by columns of its own: an index
      // or a unique one is over those (`unique` across spellings of one value)
      const temporal = entityBlock.temporal === undefined ? null
        : entityTemporal(propertyName, entityBlock, effective, propertyPath, temporalHooks);
      const columnMapped = SCALAR_TYPES.has(type ?? '') && entityBlock.column !== 'json';
      const needsColumn = ['key', 'unique', 'index'].filter((member) => entityBlock[member] === true
        && !(temporal !== null && member !== 'key'));
      if (!columnMapped && needsColumn.length > 0) {
        const why = entityBlock.column === 'json'
          ? "column: 'json' keeps the property in the document"
          : union ? 'a union of scalar types lives in the document'
            : 'only a top-level scalar takes a column';
        throw modelError(entityBlock.key === true
          ? `a key property must be a scalar with a column of its own — ${why}`
          : `'${propertyName}' declares ${needsColumn.join('/')} but has no column — ${why}`,
          propertyPath);
      }
      const unread = unreadEntityBlock(raw, propertyPath, true);
      if (unread !== null) {
        throw new DbCompileError('JD0030',
          'x-entity applies to an entity\'s top-level properties (and their allOf/$ref '
          + 'targets) only — a nested block is never read, so it is refused rather than ignored',
          unread);
      }
      if (entityBlock.column !== undefined
        && entityBlock.column !== 'integer' && entityBlock.column !== 'json') {
        throw modelError("x-entity.column is 'integer' (epoch date column) or 'json' (stay in the document)",
          `${propertyPath}/x-entity/column`);
      }
      if (entityBlock.column === 'integer'
        && !(type === 'string' && (effective.format === 'date-time' || effective.format === 'date'))) {
        throw modelError("column: 'integer' applies to date-time/date formatted strings",
          `${propertyPath}/x-entity/column`);
      }

      const property = {
        name: propertyName,
        docPath: propertyPath,
        type,
        format: typeof effective.format === 'string' ? effective.format : undefined,
        enum: Array.isArray(effective.enum)
          && effective.enum.every((v) => v === null || SCALAR_TYPES.has(typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v))
          ? effective.enum : undefined,
        // a nullable scalar reads back ABSENT from its column (§9.3), so
        // a write cannot be made to require it — see `writeSchemaOf`
        nullable: (Array.isArray(effective.type) && effective.type.includes('null'))
          || (declaredType === undefined && !union && Array.isArray(effective.enum)
            && effective.enum.includes(null)),
        key: entityBlock.key === true,
        bounded: boundsText(effective),
        unique: entityBlock.unique === true,
        index: entityBlock.index === true,
        version: entityBlock.version === true,
        default: entityBlock.default,
        column: entityBlock.column,
        ...(temporal === null ? {} : { temporal }),
        // COPIED: relation resolution annotates this object (kind,
        // fkEntity, joinTable) and must never write into the caller's
        // model document
        relation: entityBlock.relation === undefined
          ? undefined
          : { ...entityBlock.relation },
      };
      if (property.key) {
        if (!SCALAR_TYPES.has(property.type ?? ''))
          throw modelError('a key property must be a scalar', propertyPath);
        keys.push(propertyName);
      }
      if (property.relation !== undefined) relations.push(property);
      if (temporal !== null) temporals.push(temporal);
      properties.set(propertyName, property);
    }

    if (keys.length === 0)
      throw modelError(`entity '${name}' declares no key property`, docPath);
    const autoKeys = keys.filter((k) => properties.get(k).default === 'auto');
    const uuidKeys = keys.filter((k) => properties.get(k).default === 'uuid');
    if (autoKeys.length > 0 && (keys.length > 1
      || properties.get(autoKeys[0]).type !== 'integer'))
      throw modelError("default: 'auto' needs a single integer key", docPath);
    if (uuidKeys.length > 0 && (keys.length > 1
      || properties.get(uuidKeys[0]).type !== 'string'))
      throw modelError("default: 'uuid' needs a single string key", docPath);
    // the optimistic-concurrency token (§11.5): one integer, mapped to
    // its own column, never the key
    const versions = [...properties.values()].filter((p) => p.version);
    for (const p of versions) {
      if (p.type !== 'integer' || p.key || p.relation !== undefined
        || p.column !== undefined) {
        throw modelError('a version property is a plain integer column '
          + '(not a key, not a relation, not column-mapped)', p.docPath);
      }
    }
    if (versions.length > 1)
      throw modelError(`entity '${name}' declares more than one version property`, docPath);

    const physical = normalizePhysical(spec.physical, properties, keys, docPath, historyReads > 0 ? undefined : declaredTypes);
    // an adopted layout has no document a key column could read: the
    // application owns the columns, and none of them is planned from one
    if (physical !== null && temporals.length > 0) temporalHooks.refuseAdopted(temporals[0]);
    entities.set(name, {
      name,
      docPath,
      schema,
      properties,
      keys,
      relations,
      version: versions.length === 1 ? versions[0].name : null,
      indexes: normalizeEntityIndexes(spec, docPath),
      physical,
      // the declared calendar members, and the seam that keys them
      temporals,
      ...(temporals.length === 0 ? {} : { temporalHooks }),
      invariants: normalizeInvariants(spec.invariants, `${docPath}/invariants`, queryOptions),
      // the calendar seam its `{ query }` defaults compile with at write time
      ...(queryOptions === undefined ? {} : { queryOptions }),
    });
  }

  for (const entity of entities.values()) {
    if (entity.physical !== null && entity.relations.length) throw modelError('physical join tables are declared as entities; relation navigation is not qualified for column layouts', entity.docPath);
    // the other direction too: an include over a relation whose TARGET has a
    // column layout read its columns by property name and failed at run time
    for (const property of entity.relations) {
      const target = entities.get(property.relation.to);
      if (target === undefined || target.physical === null) continue;
      throw modelError(`'${property.name}' relates to '${property.relation.to}', which declares a physical layout; `
        + 'relation navigation is not qualified for column layouts', entity.docPath);
    }
  }
  resolveRelations(entities);
  resolveInvariants(entities, columnCodec, storageOf);
  return entities;
}

/**
 * Resolve every relation: shape checks, the foreign-key placement
 * rule, inverse agreement (`JD0031` on contradiction), and join
 * tables for many-to-many.
 * @param {Map<string, any>} entities
 */
function resolveRelations(entities) {
  /** @type {{ owner: string, property: any }[]} */
  const declarations = [];
  for (const entity of entities.values()) {
    for (const property of entity.relations)
      declarations.push({ owner: entity.name, property });
  }

  for (const { owner, property } of declarations) {
    const relation = property.relation;
    const docPath = `${property.docPath}/x-entity/relation`;
    if (typeof relation.to !== 'string' || !entities.has(relation.to)) {
      throw modelError(`relation target '${String(relation.to)}' is not a declared entity`,
        `${docPath}/to`);
    }
    const many = relation.many === true;
    const hasVia = relation.via !== undefined;
    const hasThrough = relation.through !== undefined;
    if (hasVia && hasThrough)
      throw modelError('a relation declares via (a foreign key) or through (a join table), not both', docPath);
    if (!many && hasThrough)
      throw modelError('through is for many-to-many relations', `${docPath}/through`);

    if (many && !hasVia) {
      // many-to-many: a join table
      relation.kind = 'manyToMany';
      const other = relation.to;
      if (other === owner) {
        throw modelError('a many-to-many relation to the entity itself is not supported — '
          + 'both endpoint columns would carry the same name', docPath);
      }
      for (const endpoint of [owner, other]) {
        if (entities.get(endpoint).keys.length !== 1) {
          throw modelError(`a many-to-many relation needs single-key endpoints; '${endpoint}' `
            + 'declares a composite key', docPath);
        }
      }
      relation.joinTable = typeof relation.through === 'string'
        ? relation.through
        : [owner, other].sort().join('_');
      continue;
    }
    if (!hasVia)
      throw modelError('a foreign-key relation needs via (the FK property name)', docPath);
    if (typeof relation.via !== 'string' || !IDENTIFIER.test(relation.via))
      throw modelError('via must be an identifier property name', `${docPath}/via`);
    if (!ON_DELETE.has(relation.onDelete)) {
      throw modelError(
        "a foreign-key relation must declare onDelete: 'cascade', 'restrict' or 'setNull' — never defaulted silently",
        `${docPath}/onDelete`);
    }
    // the placement rule: many:true puts the FK on the TARGET entity;
    // one-to-one (no many) puts it on the DECLARING entity
    relation.kind = many ? 'oneToMany' : 'oneToOne';
    relation.fkEntity = many ? relation.to : owner;
    relation.fkTargets = many ? owner : relation.to;
    // a DECLARED via property must be a column-mapped scalar of the
    // referenced key's type (§9.4)
    const holder = entities.get(relation.fkEntity);
    const declaredVia = holder.properties.get(relation.via);
    const targetEntity = entities.get(relation.fkTargets);
    if (targetEntity.keys.length !== 1) {
      // a foreign key references ONE column; a composite-key target
      // rendered a reference to its first key alone, which SQLite
      // refused at the first write with a raw "foreign key mismatch"
      throw modelError(`a foreign-key relation must reference a single-key entity; `
        + `'${relation.fkTargets}' declares a composite key`, docPath);
    }
    const targetKeyType = targetEntity.properties.get(targetEntity.keys[0]).type;
    if (declaredVia !== undefined) {
      if (declaredVia.type !== targetKeyType || declaredVia.column === 'json') {
        throw modelError(
          `via property '${relation.via}' on '${relation.fkEntity}' must be a `
          + `column-mapped ${targetKeyType} (the referenced key's type)`,
          `${docPath}/via`);
      }
      // the database's set-null stores a row its own schema would reject
      // (the member reads back absent), so a required via member cannot
      // be the target of one
      if (relation.onDelete === 'setNull' && Array.isArray(holder.schema.required)
        && holder.schema.required.includes(relation.via)) {
        throw modelError(`onDelete: 'setNull' leaves '${relation.via}' of '${relation.fkEntity}' unset, `
          + 'and the schema requires it: make the member optional, or declare cascade or restrict',
        `${docPath}/onDelete`);
      }
    }
  }

  // inverse agreement: two FK declarations describing the same edge
  // must agree on via/onDelete and be a many/one pairing
  for (let i = 0; i < declarations.length; i++) {
    for (let j = i + 1; j < declarations.length; j++) {
      const a = declarations[i];
      const b = declarations[j];
      const relationA = a.property.relation;
      const relationB = b.property.relation;
      if (relationA.to !== b.owner || relationB.to !== a.owner) continue;
      if (relationA.kind === 'manyToMany' || relationB.kind === 'manyToMany') {
        if (relationA.kind !== relationB.kind) {
          throw new DbCompileError('JD0031',
            `relation '${a.owner}.${a.property.name}' and '${b.owner}.${b.property.name}' `
            + 'contradict: one is many-to-many, the other is not',
            `${a.property.docPath}/x-entity/relation`);
        }
        if (relationA.joinTable !== relationB.joinTable) {
          throw new DbCompileError('JD0031',
            `relation '${a.owner}.${a.property.name}' and '${b.owner}.${b.property.name}' `
            + `disagree on the join table ('${relationA.joinTable}' vs '${relationB.joinTable}')`,
            `${a.property.docPath}/x-entity/relation`);
        }
        continue;
      }
      if (relationA.via !== relationB.via) {
        // a mutual one/many pair is presumed ONE edge and must agree
        // on its key; a mutual SAME-kind pair with different vias is
        // two independent edges (how a legitimate cycle is written)
        if (relationA.kind !== relationB.kind) {
          throw new DbCompileError('JD0031',
            `relation '${a.owner}.${a.property.name}' and '${b.owner}.${b.property.name}' `
            + `disagree on the foreign key ('${relationA.via}' vs '${relationB.via}') `
            + '— two edges between the same pair declare their inverse on one side only (§9.4)',
            `${a.property.docPath}/x-entity/relation`);
        }
        continue;
      }
      if (relationA.kind === relationB.kind) {
        throw new DbCompileError('JD0031',
          `relation '${a.owner}.${a.property.name}' and '${b.owner}.${b.property.name}' `
          + 'both claim the same side of the edge (an inverse pair is one many and one one)',
          `${a.property.docPath}/x-entity/relation`);
      }
      if (relationA.fkEntity !== relationB.fkEntity) continue; // different edges
      if (relationA.onDelete !== relationB.onDelete) {
        throw new DbCompileError('JD0031',
          `relation '${a.owner}.${a.property.name}' and '${b.owner}.${b.property.name}' `
          + `disagree on onDelete ('${relationA.onDelete}' vs '${relationB.onDelete}')`,
          `${a.property.docPath}/x-entity/relation`);
      }
    }
  }

  // a join table holds one edge's memberships: its two inverse declarations
  // at most. A third declaration naming it, or two that are not inverses (the
  // same pair declared twice, or another pair given the same `through`),
  // would read and write one table as two relations
  /** @type {Map<string, any[]>} */
  const claims = new Map();
  for (const declaration of declarations) {
    const relation = declaration.property.relation;
    if (relation.kind !== 'manyToMany') continue;
    const claimed = claims.get(relation.joinTable);
    if (claimed === undefined) { claims.set(relation.joinTable, [declaration]); continue; }
    const [first] = claimed;
    if (claimed.length === 1 && first.property.relation.to === declaration.owner && relation.to === first.owner) {
      claimed.push(declaration);
      continue;
    }
    throw new DbCompileError('JD0031',
      `relation '${first.owner}.${first.property.name}' and '${declaration.owner}.${declaration.property.name}' `
      + `both use the join table '${relation.joinTable}' but do not declare one edge: give each edge its own through`,
      `${declaration.property.docPath}/x-entity/relation`);
  }
}

/**
 * The relation table a producer may read (§10.1): per entity, one
 * frozen record per declared relation member — `to`, `kind`, and for a
 * foreign-key relation `via`, `fkEntity`, `fkTargets` and `targetKey`
 * (the key property the foreign key references on `fkTargets`, which
 * is what a hop's equality compares `via` against); for a many-to-many
 * `joinTable` and the target's `targetKey`. Plain data, keyed by
 * entity name and then by member name, so a query producer can lower
 * a relation hop to the phrases the translator runs without a second
 * vocabulary and without importing this package.
 * @param {Map<string, any>} entities - normalized entities
 * @returns {Readonly<Record<string, Readonly<Record<string, any>>>>}
 */
export function relationTables(entities) {
  /** @type {Record<string, any>} */
  const tables = {};
  for (const entity of entities.values()) {
    /** @type {Record<string, any>} */
    const table = {};
    for (const property of entity.relations) {
      const relation = property.relation;
      const entry = relation.kind === 'manyToMany'
        ? {
          to: relation.to,
          kind: relation.kind,
          joinTable: relation.joinTable,
          targetKey: entities.get(relation.to).keys[0],
          // the join row's two columns and the key each references, so a
          // hop can lower through the join ROOT (§10.7) rather than
          // refusing for want of one
          ownColumn: `${entity.name}_key`,
          ownKey: entity.keys[0],
          targetColumn: `${relation.to}_key`,
        }
        : {
          to: relation.to,
          kind: relation.kind,
          via: relation.via,
          fkEntity: relation.fkEntity,
          fkTargets: relation.fkTargets,
          targetKey: entities.get(relation.fkTargets).keys[0],
        };
      // an own member, whatever the property is named: `__proto__` as
      // a member name would otherwise rewrite the record's prototype
      Object.defineProperty(table, property.name,
        { value: Object.freeze(entry), writable: true, enumerable: true, configurable: true });
    }
    Object.defineProperty(tables, entity.name,
      { value: Object.freeze(table), writable: true, enumerable: true, configurable: true });
  }
  return Object.freeze(tables);
}

/**
 * The hybrid mapping, derived mechanically from §9.3's table and
 * returned as DATA: per entity, the columns (name, type, source),
 * the checks, the foreign keys, the indexes, and which properties
 * live in the JSONB document.
 * @param {any} model - a model document with `entities`
 * @param {{ temporals?: any, namespace?: string }} [options] - `temporals` as
 *   `normalizeEntities` takes it; `namespace`, the store namespace whose
 *   tables the mapping names: each entity's `table` (and the table a foreign
 *   key references, a join table and its rule programs, as a plan names them)
 *   is then `<namespace>__<name>`, and the mapping carries the `namespace`
 * @returns {any}
 */
export function explainMapping(model, options = undefined) {
  const [namespace, rest] = namespaceOption(options, 'explainMapping()');
  return mappingOf(model, entitiesOf(model, entityQueryOptions(rest, 'explainMapping()'), temporalHooksOf(rest)), namespace);
}

/**
 * The `namespace` option of a mapping, checked, and the options without it.
 * @param {any} options @param {string} owner
 * @returns {[string | undefined, any]}
 */
function namespaceOption(options, owner) {
  if (options === undefined || options === null || typeof options !== 'object' || !Object.hasOwn(options, 'namespace'))
    return [undefined, options];
  const { namespace, ...rest } = options;
  return [checkNamespace(namespace, `${owner} option 'namespace'`), Object.keys(rest).length === 0 ? undefined : rest];
}

/** Normalize and map once for lightweight engines sharing model metadata.
 * No process-global cache retains the model or any connection.
 * @param {any} model @param {{ temporals?: any }} [options] - as
 *   `normalizeEntities` takes them
 * @returns {{entities:Map<string,any>,mapping:any}} */
export function compileEntityModel(model, options = undefined) {
  const [namespace, rest] = namespaceOption(options, 'compileEntityModel()');
  const entities = entitiesOf(model, entityQueryOptions(rest, 'compileEntityModel()'), temporalHooksOf(rest));
  // a join table is named by a string; anything else stood for the implicit
  // `<A>_<B>` name without a word. Refused where a store opens or prepares
  // its declaration, not where a plan reads a model, so a history that
  // carries one still plans
  for (const entity of entities.values()) {
    for (const { relation, docPath } of entity.relations) {
      if (relation.through !== undefined && typeof relation.through !== 'string')
        throw modelError('through names the join table, as a string', `${docPath}/x-entity/relation/through`);
    }
  }
  return { entities, mapping: mappingOf(model, entities, namespace) };
}

/**
 * An entity's declared indexes over its columns: each path's member must have
 * a column of its own — a mapped scalar, an epoch column, or the column a
 * foreign key adds — and the index lists those columns in declared order. An
 * expression's members must each have a column that holds a string — a mapped
 * scalar, or a foreign key's column over a string key — read as the text a
 * collection's expression reads; the index keys no column of its own
 * (`columns` is empty) and keeps the expression and the columns it reads.
 * @param {any} entity - normalized @param {any[]} columns @param {any[]} foreignKeys
 * @returns {{ name: string, columns: string[], unique: boolean, where?: any, expression?: any, reads?: string[] }[]}
 */
function entityIndexesOf(entity, columns, foreignKeys) {
  const mapped = new Set([...columns.map((column) => column.name), ...foreignKeys.map((fk) => fk.column)]);
  return entity.indexes.map((/** @type {any} */ index) => {
    if (index.expression !== undefined) {
      for (const member of index.members) {
        const column = columns.find((candidate) => candidate.name === member);
        const fk = foreignKeys.find((candidate) => candidate.column === member);
        const holds = column !== undefined ? (column.source === 'epoch(document)' ? 'epoch' : column.storage)
          : fk !== undefined ? fk.referencesType : undefined;
        if (holds === 'string') continue;
        const property = entity.properties.get(member);
        const path = modelPath([{ name: member }]);
        throw modelError(`index '${index.name}' reads '${path}', ` + (holds === 'epoch'
          ? 'whose column holds an epoch (milliseconds) where the member is a string: an index expression reads a member as its text'
          : holds !== undefined
            ? `whose column holds ${holds === 'integer' ? 'an integer' : holds === 'number' ? 'a number' : `a ${holds}`}: an index expression on an entity `
              + 'reads string members, as their columns hold them — a function of another type has no one reading of it on every engine'
            : property === undefined ? `which names no property of entity '${entity.name}'`
              : property.relation !== undefined ? 'which names a relation, which has no column of its own — read the foreign key it declares'
                : `which the entity's document holds: ${COLUMN_MAPPED}`), `${index.docPath}/expression`, 'JD0004');
      }
      return { name: index.name, columns: [], expression: index.expression, reads: [...new Set(index.members)],
        unique: index.unique, ...(index.where === undefined ? {} : { where: index.where }) };
    }
    for (const member of index.paths) {
      if (mapped.has(member)) continue;
      const property = entity.properties.get(member);
      const path = modelPath([{ name: member }]);
      throw modelError(property === undefined
        ? `the index path '${path}' names no property of entity '${entity.name}'`
        : property.relation !== undefined
          ? `the index path '${path}' names a relation, which has no column of its own — index the foreign key it declares`
          : `the index path '${path}' reads '${member}', which the entity's document holds: ${COLUMN_MAPPED}`,
      `${index.docPath}/path`, 'JD0004');
    }
    return { name: index.name, columns: [...index.paths], unique: index.unique,
      ...(index.where === undefined ? {} : { where: index.where }), ...(index.doubleOrder === true ? { doubleOrder: true } : {}) };
  });
}

/** The storage an entity's key column is declared with: its property's
 * scalar type, or the epoch integer a date-time key is kept as.
 * @param {any} entity @returns {string} */
function keyStorageOf(entity) {
  const key = entity.properties.get(entity.keys[0]);
  return key.column === 'integer' ? 'integer' : key.type;
}

/**
 * Where a store-owned layout keeps a property's value: a column of its own
 * (`column`), an epoch column beside the string the document keeps (`epoch`),
 * the document (`document`: an array, an object, a union, `column: "json"`),
 * or nowhere (`relation`, which has no storage of its own).
 * @param {any} property - normalized
 * @returns {'column' | 'epoch' | 'document' | 'relation'}
 */
function storageOf(property) {
  if (property.relation !== undefined) return 'relation';
  if (!SCALAR_TYPES.has(property.type ?? '') || property.column === 'json') return 'document';
  return property.column === 'integer' ? 'epoch' : 'column';
}


/**
 * A physical layout as a store namespace holds it: its table and each index
 * it declares behind the namespace's prefix, as the namespace names every
 * object of its own, and the statements that create them under those names
 * ({@link physicalSql}); the declared `ddl` keeps the declared names, which a
 * plan renders and a namespace's run moves. The default namespace's layout is
 * the layout itself.
 * @param {any} layout @param {string | undefined} namespace @returns {any}
 */
function namespacedLayout(layout, namespace) {
  if (namespace === undefined) return layout;
  return { ...layout, table: physicalName(namespace, layout.table), namespace,
    declaredIndexes: layout.declaredIndexes.map((/** @type {any} */ index) => ({ ...index,
      name: physicalName(namespace, index.name), sql: physicalSql(namespace, index.sql) })) };
}

/** @param {any} model @param {Map<string,any>} entities @param {string} [namespace] - whose tables it names @returns {any} */
function mappingOf(model, entities, namespace = undefined) {
  /** @type {any} */
  const mapping = { entities: {}, joinTables: {}, ...(namespace === undefined ? {} : { namespace }) };

  for (const entity of entities.values()) {
    if (entity.physical !== null) {
      setObjectMember(mapping.entities, entity.name, { ...namespacedLayout(entity.physical, namespace), document: false,
        foreignKeys: [], indexes: [], version: entity.version, invariants: model.entities[entity.name].invariants ?? [] });
      continue;
    }
    const columns = [];
    const document = [];
    const indexes = [];
    for (const property of entity.properties.values()) {
      const storage = storageOf(property);
      if (storage === 'relation') continue;
      const epoch = storage === 'epoch';
      if (storage === 'document') {
        document.push(property.name);
        continue;
      }
      const column = {
        name: property.name,
        storage: epoch ? 'integer' : property.type,
        source: epoch ? 'epoch(document)' : 'document',
        key: property.key,
        // the database allocates it (`default: 'auto'`): on an engine whose
        // allocation is a column property, that property is the column type
        ...(property.default === 'auto' ? { auto: true } : {}),
        // a string its schema bounds, which an index keys whole
        ...(property.bounded && property.type === 'string' && !epoch ? { bounded: true } : {}),
      };
      if (property.enum !== undefined) {
        // `null` never fails a CHECK (NULL IN (…) is unknown, which
        // passes), but rendered into the list it made the whole CHECK
        // unknown for EVERY value — a nullable enum accepted anything
        const values = property.enum.filter((value) => value !== null);
        if (values.length > 0) column.check = values;
      }
      columns.push(column);
      if (property.unique) indexes.push({ property: property.name, unique: true });
      else if (property.index) indexes.push({ property: property.name, unique: false });
    }
    const foreignKeys = [];
    /** @type {Map<string, any>} */
    const fkByColumn = new Map();
    for (const other of entities.values()) {
      for (const declaring of other.relations) {
        const relation = declaring.relation;
        if (relation.kind === 'manyToMany') continue;
        if (relation.fkEntity !== entity.name) continue;
        const existing = fkByColumn.get(relation.via);
        if (existing !== undefined) {
          // the validated inverse pair (one many, one one) shares ONE
          // physical key; a many side means children share the parent,
          // so the key cannot be unique
          if (existing.references !== relation.fkTargets
            || existing.onDelete !== relation.onDelete) {
            throw new DbCompileError('JD0031',
              `two relations claim foreign key '${relation.via}' on `
              + `'${entity.name}' with different targets or on-delete`,
              declaring.docPath);
          }
          existing.unique = existing.unique && relation.kind === 'oneToOne';
          continue;
        }
        const target = entities.get(relation.fkTargets);
        const fk = {
          column: relation.via,
          references: relation.fkTargets,
          referencesKey: target.keys[0],
          // the referenced key's storage: the column type the DDL gives
          // the foreign key, so the comparisons a planner gives it
          referencesType: keyStorageOf(target),
          onDelete: relation.onDelete,
          unique: relation.kind === 'oneToOne',
        };
        fkByColumn.set(relation.via, fk);
        foreignKeys.push(fk);
      }
    }
    // a foreign key and a declared index on its column are ONE index
    // (unique when either asks) — except `unique` on a key the many side
    // shares: children share the parent, so the column cannot be unique
    for (const fk of foreignKeys) {
      if (fk.unique || !indexes.some((index) => index.property === fk.column && index.unique))
        continue;
      throw new DbCompileError('JD0031',
        `'${entity.name}.${fk.column}' is declared unique, but it is the foreign key of a `
        + 'one-to-many relation, whose children share their parent',
        entity.properties.get(fk.column)?.docPath ?? `/entities/${entity.name}`);
    }
    // an own member, whatever the entity is named: `__proto__` assigned would
    // rewrite the map's prototype and leave the entity no table
    setObjectMember(mapping.entities, entity.name, {
      table: physicalName(namespace, entity.name),
      keys: entity.keys,
      columns,
      foreignKeys,
      indexes,
      document,
      version: entity.version ?? null,
      // the entity-level indexes, apart from the one-column entries above:
      // a composite or partial unique index is never a unique column
      ...(entity.indexes.length ? { entityIndexes: entityIndexesOf(entity, columns, foreignKeys) } : {}),
      ...(entity.invariants.length ? { invariants: model.entities[entity.name].invariants } : {}),
      // the properties declared a calendar kind, each as the collection's
      // `temporals[]` entry naming it: the document keeps the value, the
      // table keys it by the columns the declaration plans (`planEntity`)
      // (its `index`/`unique` flag is over its key columns, so it rides here,
      // never in `indexes`, whose every entry is a column's)
      ...(entity.temporals.length ? { temporals: entity.temporalHooks.mapping(entity.temporals, entity.properties) } : {}),
    });
  }

  const seenJoins = new Set();
  for (const entity of entities.values()) {
    for (const declaring of entity.relations) {
      const relation = declaring.relation;
      if (relation.kind !== 'manyToMany' || seenJoins.has(relation.joinTable)) continue;
      // a join table is a queryable ROOT (§10.7), so its name shares one
      // namespace with the entities: a collision would make `$.X[*]`
      // mean two things
      if (entities.has(relation.joinTable)) {
        throw modelError(`the join table '${relation.joinTable}' has the name of a declared `
          + 'entity, and both are query roots', declaring.docPath ?? entity.docPath);
      }
      seenJoins.add(relation.joinTable);
      const [a, b] = [entity.name, relation.to].sort();
      setObjectMember(mapping.joinTables, relation.joinTable, {
        left: { entity: a, column: `${a}_key`, referencesKey: entities.get(a).keys[0] },
        right: { entity: b, column: `${b}_key`, referencesKey: entities.get(b).keys[0] },
        onDelete: 'cascade',
      });
    }
  }
  return mapping;
}

/**
 * The read-only query ROOTS a model's join tables contribute (§10.7):
 * one pseudo-entity per declared many-to-many join table, carrying
 * exactly its two key columns and no document of its own. They are
 * queryable — `$.<JoinTable>[*]` binds like any entity array — and they
 * are NOT writable: `store.entity(name)` reads the model's own entity
 * map, which these are deliberately not in, so a membership is still
 * written through `link`/`unlink` and the tracker's join rows.
 * @param {Map<string, any>} entities - the normalized entities
 * @param {any} mapping - `explainMapping(...)`
 * @returns {{ entities: Map<string, any>, mappings: Record<string, any> }}
 */
export function joinTableRoots(entities, mapping) {
  /** @type {Map<string, any>} */
  const roots = new Map();
  /** @type {any} */
  const mappings = {};
  for (const [name, join] of Object.entries(mapping.joinTables ?? {})) {
    const sides = [join.left, join.right];
    /** @type {any} */
    const properties = new Map();
    /** @type {any} */
    const schemaProperties = {};
    const columns = [];
    for (const side of sides) {
      const referenced = entities.get(side.entity).properties.get(side.referencesKey);
      properties.set(side.column, { name: side.column, type: referenced.type, key: true });
      schemaProperties[side.column] = { type: referenced.type };
      columns.push({ name: side.column, storage: referenced.type, source: 'column', ...(side.keyDigits === undefined ? {} : { keyDigits: side.keyDigits }) });
    }
    roots.set(name, {
      name,
      docPath: `/entities/${sides[0].entity}` ,
      schema: { type: 'object', required: sides.map((side) => side.column),
        properties: schemaProperties },
      properties,
      keys: sides.map((side) => side.column),
      relations: [],
      version: null,
      joinTable: true,
    });
    setObjectMember(mappings, name, {
      table: physicalName(mapping.namespace, name),
      columns,
      foreignKeys: [],
      indexes: [],
      keys: sides.map((side) => side.column),
      // a join row IS its two keys: there is no document column to read,
      // and the merge is handed an empty one
      document: false,
    });
  }
  return { entities: roots, mappings };
}
