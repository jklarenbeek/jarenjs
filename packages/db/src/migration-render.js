//@ts-check
/**
 * @file One chain of models, a document per dialect (MIGRATION-FORMAT §6.4).
 * A planned migration document holds the SQL its dialect applies, and the
 * receipt a database records is that text's checksum, so a product that runs
 * one model on SQLite and on PostgreSQL keeps a document per dialect for each
 * link. Every planned document carries its endpoints (`identity.from` and
 * `identity.to`, each model's canonical text), and `id`, `from`, `to` and
 * `identity` read alike on every dialect. `renderMigrationChain` plans a
 * chain's twin for another dialect from those endpoints: the planner's steps
 * as it renders them on that dialect today, and the decision an author wrote
 * in place of a draft — its `jslt` and `host` steps carried over, a statement
 * of the source dialect replaced by the one the caller names for the target.
 * The source document's other steps are never re-derived or compared to be
 * accepted: a document an earlier release planned, spelled otherwise, renders
 * its twin as well, and where the source holds a step today's planner does
 * not render from its endpoints the result names it for review. A link the
 * planner plans nothing for holds only its author's statements, and its twin
 * is the author's to supply.
 * `compareMigrationChains` proves two chains twins by their endpoints alone.
 */

import { canonicalizeJson } from '@jarenjs/json/canonical';
import { DbCompileError } from './errors.js';
import { planMigration } from './migrate.js';

const refuse = (/** @type {string} */ message) => new DbCompileError('JD0021', message);
const same = (/** @type {any} */ a, /** @type {any} */ b) => canonicalizeJson(a) === canonicalizeJson(b);
/** A step as a comparison reads it: its members but its note. @param {any} step */
const keyOf = (step) => {
  const { note: _note, ...rest } = step ?? {};
  return canonicalizeJson(rest);
};
const isDraft = (/** @type {any} */ step) => step?.kind === 'jslt' && step.draft === true;

/** The fields a link's twin shares with it. */
const ENDPOINTS = Object.freeze(['id', 'from', 'to', 'identity']);

/**
 * Where two chains are not twins: link by link, the first field that differs
 * among `id`, `from`, `to` and `identity`, and `length` for a link one chain
 * lacks. An empty list proves them twins — each link connects the same two
 * models — whatever each dialect's steps hold.
 * @param {readonly any[]} a @param {readonly any[]} b
 * @returns {{ link: number, id: string | null, field: string }[]}
 */
export function compareMigrationChains(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new TypeError('compareMigrationChains needs two migration lists');
  /** @type {{ link: number, id: string | null, field: string }[]} */
  const differences = [];
  for (let at = 0; at < Math.max(a.length, b.length); at++) {
    const left = a[at], right = b[at];
    if (left === undefined || right === undefined) {
      const id = (left ?? right)?.id;
      differences.push({ link: at, id: typeof id === 'string' ? id : null, field: 'length' });
      continue;
    }
    const field = ENDPOINTS.find((name) => !same(left?.[name] ?? null, right?.[name] ?? null));
    if (field !== undefined) differences.push({ link: at, id: typeof left?.id === 'string' ? left.id : null, field });
  }
  return differences;
}

/**
 * The models a document connects, out of its identity.
 * @param {any} document @returns {{ from: any, to: any }}
 */
function endpointsOf(document) {
  const identity = document?.identity;
  if (identity === null || typeof identity !== 'object' || typeof identity.from !== 'string' || typeof identity.to !== 'string')
    throw Object.assign(refuse(`migration '${document?.id}' carries no identity with its two models, so its twin cannot be planned from them; supply it`), { twin: true });
  return { from: JSON.parse(identity.from), to: JSON.parse(identity.to) };
}

/**
 * The link planned on `dialect` with `transform` (`undefined`: none).
 * @param {any} document @param {any} dialect @param {any} transform @param {any} options
 */
function plan(document, dialect, transform, options) {
  const { from, to } = endpointsOf(document);
  try {
    return planMigration(from, to, { id: document.id, dialect, ...options, ...(transform === undefined ? {} : { transform }) }).migration;
  }
  catch (error) {
    if (!(error instanceof TypeError || error instanceof DbCompileError)) throw error;
    // the planner plans no form of the link from its two models, on the
    // source as on the target (a changed column layout is planned by the
    // host, never from two models)
    throw Object.assign(refuse(`migration '${document.id}' is not planned from its two models (${error.message}): supply its twin`), { twin: true });
  }
}

/**
 * The `jslt` and `host` steps a document holds that are no draft, as the
 * planner takes them for a transform: by the collection or entity a `jslt`
 * step names where each names one, else as one list. `undefined` where none.
 * @param {any} document
 */
function carriedTransform(document) {
  const carried = document.steps.filter((/** @type {any} */ step) => (step?.kind === 'jslt' || step?.kind === 'host') && step.draft !== true);
  if (carried.length === 0) return undefined;
  if (carried.every((/** @type {any} */ step) => step.kind === 'jslt' && typeof step.collection === 'string')) {
    /** @type {Record<string, any[]>} */
    const byName = {};
    for (const step of carried) (byName[step.collection] ??= []).push(step);
    return byName;
  }
  return carried;
}

/**
 * The indexes of `document`'s steps that `planned` does not hold (notes
 * aside, each match used once), drafts and carried steps apart.
 * @param {any} document @param {any[]} planned @returns {number[]}
 */
function unplanned(document, planned) {
  const left = new Map();
  for (const step of planned) left.set(keyOf(step), (left.get(keyOf(step)) ?? 0) + 1);
  /** @type {number[]} */
  const out = [];
  document.steps.forEach((/** @type {any} */ step, /** @type {number} */ index) => {
    if (step?.kind === 'jslt' || step?.kind === 'host') return;
    const count = left.get(keyOf(step)) ?? 0;
    if (count > 0) left.set(keyOf(step), count - 1);
    else out.push(index);
  });
  return out;
}

/**
 * Render `documents`, planned for `source`, for `target`.
 * @param {readonly any[]} documents - the chain as planned for `source`
 * @param {{ source: any, target: any, transforms?: Record<string, any>,
 *   supplied?: readonly any[], expressions?: any, derived?: any }} options
 *   `source` and `target` are dialects (`sqliteDialect`,
 *   `postgresDialect({ searchPath })`); `transforms` the decision that settles
 *   a link's drafts on `target`, by link id — a `planModelMigration`
 *   transform in the target's dialect, or `null` where every stored document
 *   already validates and the drafts go; `supplied` whole twins, matched by
 *   `id` and held to the link's endpoints; `expressions` and `derived` as the
 *   chain was planned with them
 * @returns {{ documents: any[], rendered: string[], supplied: string[],
 *   differs: { id: string, steps: number[] }[] }} `differs` names, per link,
 *   the source steps today's planner does not render on `source` from the
 *   link's endpoints (nothing is refused for them: review them); a link it
 *   plans no step for, and that holds steps, is refused as needing a twin
 */
export function renderMigrationChain(documents, options) {
  if (!Array.isArray(documents)) throw new TypeError('renderMigrationChain needs the ordered migration list');
  const { source, target, transforms = {}, supplied = [], ...rest } = options ?? {};
  if (typeof source?.name !== 'string' || typeof target?.name !== 'string')
    throw new TypeError('renderMigrationChain needs { source, target }: the dialect the chain was planned for, and the one to render it for');
  const unknown = Object.keys(rest).find((name) => name !== 'expressions' && name !== 'derived');
  if (unknown !== undefined) throw new TypeError(`renderMigrationChain option '${unknown}' is not one it reads`);
  if (!Array.isArray(supplied)) throw new TypeError('renderMigrationChain option \'supplied\' is a list of migration documents');
  if (transforms === null || typeof transforms !== 'object' || Array.isArray(transforms))
    throw new TypeError('renderMigrationChain option \'transforms\' maps a link id to its transform on the target');
  const ids = new Set(documents.map((document) => document?.id));
  const byId = new Map(supplied.map((document) => [document?.id, document]));
  const stray = [...supplied.map((document) => document?.id), ...Object.keys(transforms)].find((id) => !ids.has(id));
  if (stray !== undefined) throw refuse(`'${stray}' is no link of the chain`);
  /** @type {string[]} */
  const rendered = [], used = [];
  /** @type {{ id: string, steps: number[] }[]} */
  const differs = [];
  /** @type {string[]} */
  const twins = [];
  const out = documents.map((document) => {
    const own = byId.get(document?.id);
    if (own !== undefined) {
      const field = ENDPOINTS.find((name) => !same(own[name] ?? null, document[name] ?? null));
      if (field !== undefined)
        throw refuse(`the supplied migration '${document.id}' names another '${field}' than the chain's link: a twin connects the same two models`);
      used.push(document.id);
      return own;
    }
    // every link the planner renders no form of on the target is named
    // before any is refused, so one run lists every twin to supply
    try { return renderLink(document); }
    catch (error) {
      if (/** @type {any} */ (error)?.twin !== true) throw error;
      twins.push(/** @type {any} */ (error).reason);
      return document;
    }
  });
  if (twins.length === 1) throw refuse(twins[0]);
  if (twins.length > 1) throw refuse(`${twins.length} links need a twin on ${target.name}:\n${twins.map((line) => `  - ${line}`).join('\n')}`);
  return { documents: out, rendered, supplied: used, differs };

  /** One link the planner renders on the target. @param {any} document */
  function renderLink(document) {
    const carried = carriedTransform(document);
    // the source as today's planner renders it with what the document carries
    const planned = plan(document, source, carried, rest).steps;
    const again = planned.filter((/** @type {any} */ step) => !isDraft(step));
    const extra = unplanned(document, again);
    // a link the planner plans nothing for from its two models, not even a
    // draft, holds only its author's statements (a trigger, a data fix): a
    // twin of no steps would lose them, so the author writes it
    if (planned.length === 0 && extra.length > 0) {
      throw Object.assign(refuse(`migration '${document.id}' holds ${extra.length} step(s) on ${source.name}, and the planner `
        + `plans none from its two models: supply its twin on ${target.name}`), { twin: true });
    }
    if (extra.length > 0) differs.push({ id: document.id, steps: extra });
    const named = Object.hasOwn(transforms, document.id);
    let twin = plan(document, target, named ? transforms[document.id] ?? undefined : carried, rest);
    if (twin.steps.some(isDraft)) {
      // drafts with no transform: the source settled them by deleting them,
      // or by a statement only the caller can write for the target — a data
      // step today's planner does not render (an older spelling of a ddl
      // step settles nothing)
      const settling = extra.filter((index) => document.steps[index]?.kind === 'sql');
      if (named && transforms[document.id] !== null || !named && settling.length > 0) {
        throw Object.assign(refuse(`migration '${document.id}' settles a draft on ${source.name} by step(s) ${settling.join(', ')}, `
          + `which the planner does not render: name what settles it on ${target.name} in transforms['${document.id}'] `
          + '(null where every stored document already validates), or supply its twin'), { twin: true });
      }
      twin = { ...twin, steps: twin.steps.filter((/** @type {any} */ step) => !isDraft(step)) };
    }
    const moved = ENDPOINTS.find((name) => !same(twin[name] ?? null, document[name] ?? null));
    if (moved !== undefined) throw Object.assign(refuse(`migration '${document.id}' plans another '${moved}' on ${target.name}: supply its twin`), { twin: true });
    rendered.push(document.id);
    return { ...document, steps: twin.steps };
  }
}
