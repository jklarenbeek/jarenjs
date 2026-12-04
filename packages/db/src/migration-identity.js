//@ts-check
/** Exact model endpoints, independent of migration execution and history. */
import { canonicalizeJson } from '@jarenjs/json/canonical';
import { withoutModelRenameHints } from '@jarenjs/core/model';
import { hashContent } from '@jarenjs/core/string';
import { DbCompileError } from './errors.js';
import { isJsonObject } from '@jarenjs/core/object';

/** Canonical shape text; planning hints do not describe the resulting model.
 * @param {any} model @returns {string} */
export function modelIdentity(model) {
  return canonicalizeJson(withoutModelRenameHints(model));
}

/**
 * Endpoint texts already found canonical, each with its fingerprint. Whether
 * a text is a canonical model without rename hints, and what it hashes to,
 * depend on the text alone, so a chain checked again — every `migrate()` and
 * `migrationStatus()` checks each document's two endpoints — reads them here
 * rather than parsing, canonicalizing and hashing each model once more. A
 * text is remembered only once it passed; bounded, it starts over when full.
 * @type {Map<string, string>}
 */
const CANONICAL_ENDPOINTS = new Map();
const CANONICAL_ENDPOINTS_MAX = 256;

/** The exact endpoints carried by a newly authored migration.
 * @param {any} from @param {any} to
 * @returns {{ version: 1, from: string, to: string }} */
export function migrationIdentity(from, to) {
  return { version: 1, from: modelIdentity(from), to: modelIdentity(to) };
}

/** Validate the versioned endpoint identity without granting history authority.
 * @param {any} migration */
export function checkMigrationIdentity(migration) {
  const invalid = (reason, path = '/identity', cause = undefined) =>
    new DbCompileError('JD0023', `migration '${migration.id}' ${reason}`, path, cause);
  if (migration.$migration === '0.1') {
    if (Object.hasOwn(migration, 'identity'))
      throw invalid('is a legacy 0.1 document and cannot carry an exact identity');
    return;
  }
  try {
    const member = Object.getOwnPropertyDescriptor(migration, 'identity');
    const identity = member && Object.hasOwn(member, 'value') ? member.value : undefined;
    if (!member?.enumerable || !isJsonObject(identity))
      throw invalid('requires identity { version: 1, from, to }');
    const fields = Object.getOwnPropertyDescriptors(identity);
    if (Reflect.ownKeys(fields).length !== 3
      || ['version', 'from', 'to'].some((key) => !Object.hasOwn(fields, key)
        || !fields[key].enumerable || !Object.hasOwn(fields[key], 'value'))
      || fields.version.value !== 1 || typeof fields.from.value !== 'string' || typeof fields.to.value !== 'string')
      throw invalid('requires only identity version 1 and canonical from/to model texts');
    // Canonicalization refuses non-JSON prototypes as well as values; descriptors
    // above keep inherited or effectful members out of this identity boundary.
    // Two texts found canonical before hold no value it refuses: the version
    // is the number 1 and the descriptors above admitted nothing else.
    if (!CANONICAL_ENDPOINTS.has(fields.from.value) || !CANONICAL_ENDPOINTS.has(fields.to.value))
      canonicalizeJson(identity);
    for (const side of ['from', 'to']) {
      const text = fields[side].value;
      let fingerprint = CANONICAL_ENDPOINTS.get(text);
      if (fingerprint === undefined) {
        let model;
        try { model = JSON.parse(text); }
        catch (cause) { throw invalid(`identity.${side} must be canonical $model 0.1 JSON text`, `/identity/${side}`, cause); }
        if (!isJsonObject(model)
          || !Object.hasOwn(model, '$model') || model.$model !== '0.1' || modelIdentity(model) !== text)
          throw invalid(`identity.${side} must be canonical $model 0.1 text without rename hints`, `/identity/${side}`);
        fingerprint = hashContent(text);
        if (CANONICAL_ENDPOINTS.size >= CANONICAL_ENDPOINTS_MAX) CANONICAL_ENDPOINTS.clear();
        CANONICAL_ENDPOINTS.set(text, fingerprint);
      }
      if (fingerprint !== migration[side])
        throw invalid(`${side} fingerprint does not match identity.${side}`, `/${side}`);
    }
  }
  catch (error) {
    if (error instanceof DbCompileError) throw error;
    throw invalid('requires a plain JSON endpoint identity', '/identity', error);
  }
}
