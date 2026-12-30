//@ts-check
/**
 * @file The packed-consumer release gate.
 *
 * The monorepo masks dependency-closure defects: a package can import a
 * sibling it never declared, because every sibling is always installed
 * at the workspace root. This gate reproduces what a REAL consumer
 * experiences: for every publishable package it
 *
 *   1. packs the tarball (`npm pack`),
 *   2. installs it in a fresh directory with ONLY its declared
 *      `@jarenjs/*` dependency closure (extracted from the packed
 *      tarballs, nothing hoisted, nothing extra),
 *   3. imports every explicit JavaScript export subpath under plain
 *      Node ESM — for a package declaring OPTIONAL peers, first one
 *      subpath at a time WITHOUT them, so that every subpath that fails
 *      fails only by a peer's name (`ERR_MODULE_NOT_FOUND`), at least
 *      one imports clean and at least one needs them (a peer rule no
 *      subpath exercises is a claim nobody checked), then all of them
 *      with the peers' closures installed from the tarballs,
 *   4. type-checks a strict TypeScript consumer against the packed
 *      declarations (`tsc --noEmit`, strict, no `skipLibCheck`) —
 *      namespace imports of every subpath, plus semantic calls of the
 *      key public APIs for the packages that carry them,
 *   5. repeats the runtime imports under Bun when a `bun` binary is on
 *      PATH (consumers ship Bun single-binaries); `--require-bun`
 *      makes a missing Bun a gate FAILURE (release CI must pass it —
 *      an optional leg cannot prove a release claim),
 *   6. bundles the `@jarenjs/app` consumer with an isolated Vite `lib`
 *      build (the browser-bundler leg of the release gate: Vite must
 *      resolve the packed export maps from the declared closure
 *      alone).
 *
 * An undeclared import fails here with ERR_MODULE_NOT_FOUND even though
 * the workspace test suite passes — exactly the class of defect this
 * gate exists to catch; a declaration missing from a tarball fails the
 * TypeScript leg the same way. The claim under test is "every explicit
 * JavaScript export key" — wildcard export patterns (`./x/*`) and
 * non-JavaScript subpaths (schemas, package.json) are not generally covered.
 * The JSON package also pins both published JTLT grammar artifacts explicitly,
 * and every exported stylesheet must resolve to a file in its tarball.
 *
 * Portability: paths derive from `fileURLToPath` (a URL `pathname` is
 * not a Windows filesystem path), npm runs through its own JS
 * entrypoint (`npm_execpath`) under the current Node executable (the
 * Windows `npm` shim is not a portable `execFileSync` target), Bun
 * executes a program FILE — never a multiline `-e` string, which a
 * Windows shell reparses into garbage — with no shell anywhere, and
 * the temporary work directory is removed in `finally`, also on
 * failure.
 *
 * Run: `node scripts/check-packed-consumers.js [--require-bun]`
 * (or `npm run test:packed`).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { runNpm } from './lib/portable.js';
import { importSubpaths, exportEntries } from './lib/exports.js';
import { tarExtractArgs } from './lib/tar-extract-args.js';
import { adoptionRows } from './lib/adoption.js';
import { writeAdoptionConsumer, qualifyAdoptionRuntime } from './lib/adoption-journey.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const requireBun = process.argv.includes('--require-bun');

/**
 * Run the npm CLI portably — the shared `runNpm` (npm's own JS entrypoint
 * under the current Node, with the documented shim fallback for direct
 * invocation), shaped to this script's `(args, cwd)` call sites.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string}
 */
function npm(args, cwd) {
  return runNpm(args, { cwd });
}

/** Publishable workspaces: every non-private workspace package. */
function publishableWorkspaces() {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const dirs = rootPkg.workspaces
    .map((w) => w.replace(/^\.\//, ''))
    .filter((w) => !w.startsWith('benchmark'));
  const packages = [];
  for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    if (pkg.private === true) continue;
    packages.push({ dir, name: pkg.name, pkg });
  }
  return packages;
}

/** The declared peers of a package (`peerDependencies`), each with its
 * own dependency closure — what a consumer of the subpath that needs
 * them installs beside the package. */
function declaredPeers(pkg) {
  return Object.keys(pkg.peerDependencies ?? {});
}

/** The transitive DECLARED `@jarenjs/*` dependency closure of a package. */
function declaredClosure(byName, name, seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  const entry = byName.get(name);
  if (entry === undefined) {
    throw new Error(`${name} is declared as a dependency but is not a publishable workspace`);
  }
  for (const dep of Object.keys(entry.pkg.dependencies ?? {})) {
    if (dep.startsWith('@jarenjs/')) declaredClosure(byName, dep, seen);
  }
  return seen;
}

const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
if (!existsSync(tscBin)) {
  console.error('the TypeScript compiler is not installed at the workspace root; '
    + 'the packed-declaration leg cannot run (npm ci first)');
  process.exit(1);
}

// no shell: `bun` resolves to the real executable on every platform
// (Windows CreateProcess appends `.exe`); a shell would reparse args
const bunProbe = spawnSync('bun', ['--version'], { encoding: 'utf8' });
const bun = bunProbe.status === 0;
if (!bun && requireBun) {
  console.error('--require-bun: no bun binary on PATH — the Bun consumer leg is mandatory in release mode.');
  process.exit(1);
}
if (!bun) console.log('(no bun binary on PATH — the Bun consumer leg is skipped)');

/**
 * Semantic strict-TypeScript snippets per package: beyond resolving
 * declarations, the packed consumer CALLS the key public APIs in value
 * positions, so a declaration that resolves but no longer matches the
 * runtime surface fails here. Each snippet may import only from the
 * package's own declared closure.
 * @type {Record<string, string>}
 */
const SEMANTIC_SNIPPETS = {
  '@jarenjs/studio': readFileSync(join(root, 'test/consumer/studio-editors.ts'), 'utf8'),
  '@jarenjs/core': `
import { checkOutcome, composeChecks } from '@jarenjs/core/check';
import { createGuardedRefiner } from '@jarenjs/core/guarded';
const checked: boolean = composeChecks(() => true)(1).valid;
void checkOutcome(checked);
void createGuardedRefiner({ read: async () => ({}), validateProposal: () => true, apply: (value: object) => value, validateCandidate: () => true, planCommit: (value: object) => value, commit: async (value: object) => value });
import { isJsonNumberString } from '@jarenjs/core/number';
import { createBoundedCache } from '@jarenjs/core/cache';
const jsonNumber: boolean = isJsonNumberString('1.25e2');
const boundedCache = createBoundedCache<string, number>(2);
boundedCache.set('entry', 1);
const removed: boolean = boundedCache.delete('entry');
void [jsonNumber, removed];
${readFileSync(join(root, 'test/consumer/schema-vocabulary.ts'), 'utf8')}
`,
  '@jarenjs/view': `
import { createDomRenderer } from '@jarenjs/view';
const render = createDomRenderer(({} as any), {
  onEvent: (binding, event) => void [binding, event],
});
render(['p', {}, 'hi']);
render.destroy();
`,
  '@jarenjs/josl': `
import { stringifyCsv, stringifyCsvChunks, createCsvRowFormatter, type CsvWriterOptions } from '@jarenjs/josl/csv';
import { stringifyCsvStream, createCsvStreamWriter } from '@jarenjs/josl/csv-stream';
const policy: CsvWriterOptions = { neutralizeFormulas: true };
const csvText: string = stringifyCsv([], policy);
const csvLines: Iterable<string> = stringifyCsvChunks([], policy);
const csvPull: AsyncIterable<string> = stringifyCsvStream([], { ...policy, signal: new AbortController().signal });
createCsvRowFormatter(policy).tail(); createCsvStreamWriter(policy).end();
void [csvText, csvLines, csvPull];
// @ts-expect-error neutralization is an explicit boolean
stringifyCsv([], { neutralizeFormulas: 'true' });
`,
  '@jarenjs/app': `
import { createHashRouteSubscription, type RouteRecord } from '@jarenjs/app/routes';
const routeSub = createHashRouteSubscription({ window });
const routeStop = routeSub({ action: 'arrived' }, (_action, route: Readonly<RouteRecord>) => { void route.query.tag; });
routeSub.navigate('/next'); routeSub.replace('/final'); routeSub.refresh(); routeStop(); routeSub.dispose();
import { createDialogWidget, type DialogWidgetProps } from '@jarenjs/app/dialog';
import { createDialog, type DialogOwner } from '@jarenjs/view/helpers/dialog';
const dialogProps: DialogWidgetProps = { id: 'settings', title: 'Settings', open: true, close: 'close' };
const dialogWidget = createDialogWidget(); void [dialogProps, dialogWidget];
const modal: DialogOwner = createDialog(document.createElement('div'), dialogProps);
modal.update(dialogProps); modal.dispose();
import { createFileTokenRegistry, type FileTokenOptions } from '@jarenjs/app/file-tokens';
const fileOptions: FileTokenOptions = { now: () => 1, maxFiles: 2 };
const files = createFileTokenRegistry(fileOptions);
const tokens: readonly string[] = files.register([new File(['a'], 'a.txt')]);
const taken: File | null = files.take(tokens[0]);
const released: number = files.release(tokens);
void [taken, released, files.stats().bytes]; files.dispose();
import { createApp, createTaskEffect, createFocusEffect } from '@jarenjs/app';
const app = createApp({ state: {}, view: [{ match: '$', body: ['p', {}, 'x'] }] }, {
  validateState: (next, context) =>
    context.action === null ? true : { valid: next !== undefined },
  maxTurns: 100,
});
void app.getState();
app.observe((tx) => void [tx.seq, tx.action, tx.status, tx.errorCode])();
app.subscribe((state, changes) => void [state, changes])();
app.stop();
app.destroy();
const task = createTaskEffect((props, signal) => ({ echoed: props, aborted: signal.aborted }));
task.cancel();
task.dispose();
const focus = createFocusEffect({ container: ({} as any) });
focus.flush();
focus.dispose();
`,
  '@jarenjs/json': `
import { validateJtltTemplate } from '@jarenjs/json/jtlt';
const jtltValid: boolean = validateJtltTemplate([]).valid;
void jtltValid;
import { compileJsonQuery } from '@jarenjs/json/query';
const q = compileJsonQuery('$.rows[*]', {
  limits: { sequenceItems: 100, resultItems: 10 },
  functions: { double: (n: number) => n * 2 },
  collations: { flipped: (a: string, b: string) => b.localeCompare(a) },
});
const fns: readonly string[] = q.dependencies.functions;
void fns;
void q.explain().limits?.sequenceItems;
void q.first({ rows: [] });
void q.exists({ rows: [] });
void q.ebv({ rows: [1] });
`,
  '@jarenjs/forms': `
import { buildFormModel, buildFormViewModel } from '@jarenjs/forms';
const model = buildFormModel({ type: 'object', properties: { name: { type: 'string' } } });
const tree = buildFormViewModel(model, { name: 'Jo' }, {
  session: { initial: { name: 'Jo' }, touched: ['/name'], idPrefix: 'consumer' },
});
if (tree !== null && tree.session !== undefined) {
  const dirtyPaths: string[] = tree.session.dirtyPaths;
  void dirtyPaths;
  void (tree.session.errorCount + tree.session.serverErrorCount);
}
`,
  '@jarenjs/locales': `
import { nl, dateMessagesEn, compileDateLocale, RELATIVE_UNITS } from '@jarenjs/locales';
import { createIntlDateLocale } from '@jarenjs/locales/intl-dates';
import { createIntlZoneProvider } from '@jarenjs/locales/intl-zones';
import {
  compileDateFormat, compileDateParser, parseRFC3339Parts, timeTicksEvery,
} from '@jarenjs/core/dates';
import { resolveClock } from '@jarenjs/core/series';
const dates = compileDateLocale(nl);
const long: (parts: object) => string = compileDateFormat('EEEE d MMMM yyyy', dates.names);
const parts = parseRFC3339Parts('2026-07-05T00:00:00Z');
if (parts !== null) void long(parts);
const read: (text: string) => object | null = compileDateParser('d MMMM yyyy', dates.names);
const back = read('5 juli 2026');
if (back !== null) void long(back);
const ticks: number[] = timeTicksEvery(0, 86400000 * 30, 'week', 1, { weekStart: 7 });
void ticks.length;
const phrase: string = dates.relative(-3, 'day', { numeric: 'auto' });
void phrase.length;
const named: string | undefined = dates.formatName('date-time');
void named;
void createIntlDateLocale('nl-NL').names.months[0];
const zoned = resolveClock({ zone: 'Europe/Amsterdam', provider: createIntlZoneProvider(), disambiguation: 'later' });
const instant: number = zoned.epochOf(zoned.partsAt(0));
void instant;
void Object.keys(dateMessagesEn).length;
void RELATIVE_UNITS.join(',');
`,
  '@jarenjs/mermaid': `
import { parseMermaid, toMermaid, layoutDiagram, renderMermaid } from '@jarenjs/mermaid';
const source = [
  'gantt', 'dateFormat YYYY-MM-DD', 'excludes weekends', 'tickInterval 1week',
  'section Build', 'Design : done, a1, 2024-01-04, 3d',
  'Ship : milestone, m1, after a1, 0d',
].join('\\n');
const doc = parseMermaid(source);
const ast: any = doc.ast;
const task: any = ast.sections[0].tasks[0];
const span: number = task.end - task.start;
void (span > 0 && task.id === 'a1' && task.line === 6);
const flags: string[] = task.flags;
void flags.join(',');
void (ast.rules.tick.unit as string);
void (ast.domain.start as number);
const scene: any = layoutDiagram(doc);
void (scene.kind === 'gantt' && scene.rows.length === 2);
void toMermaid(doc).length;
void renderMermaid(source, { dateNames: undefined })[0];
`,
  '@jarenjs/linq': `
import { DocumentBuilder, captureQuery, snapshot, optionsOf } from '@jarenjs/linq/authoring';
const builder = new DocumentBuilder({ title: 'plain' }).with({ title: 'edited' });
const title: string = builder.schema.title;
void snapshot({ title }); void optionsOf({ title }, ['title'], 'document');
void captureQuery<{ price: number }, never>('price', [], row => row.get('price').add(1));
import { from, fromDocument, LinqBuildError, LinqRuntimeError, LINQ_CODES } from '@jarenjs/linq';
import * as m from '@jarenjs/linq/model';
import * as sc from '@jarenjs/linq/schema';
import { defineContract, read, http } from '@jarenjs/linq/contract';
import { defineDag, defineFsm, edge, effect, input, on, output, query, state } from '@jarenjs/linq/flow';
import { action, append, bind, defineApp, transition } from '@jarenjs/linq/app';
import { rule } from '@jarenjs/linq/jslt';
import { defineMigration } from '@jarenjs/linq/migration';
import { bar as penBar } from '@jarenjs/linq/charts';
import { catalog as messageCatalog, message as messageRef } from '@jarenjs/linq/messages';
messageCatalog('forms').entry('form/required', 'Required').partial();
messageRef('minimum', { params: { limit: 3 } });
const chartKind: 'bar' = penBar().categories(['A']).series([{ name: 'S', values: [1] }]).schema.type;
void chartKind;
import { defineProject, jsonFile } from '@jarenjs/linq/project';
import { stylesheet as textTemplate, rule as textRule } from '@jarenjs/linq/jtlt';
defineProject([jsonFile('template', 'data', textTemplate([textRule(['hi'])]).schema)]).active('template');
import * as fm from '@jarenjs/linq/forms';
import { assertOnSubmit } from '@jarenjs/linq/forms';
import { open } from '@jarenjs/linq/db';
import { nodeDriver } from '@jarenjs/db/node';
const api = defineContract({ id: 'shop' }, {
  'catalog.load': read({ output: sc.object({ revision: sc.integer() }), http: http({ method: 'GET', path: '/api/catalog' }) }),
});
const contract: any = api.document;
void (contract.$contract === '0.1' && Object.keys(contract.operations)[0] === 'catalog.load');
const model = m.defineModel({ entities: { User: m.object({ id: m.string().key(), name: m.string() }) } });
const wider = m.defineModel({ entities: { User: m.object({ id: m.string().key(), name: m.string(), city: m.string().optional() }) } });
const step = defineMigration({ id: 'add-city', from: model, to: wider }).toJSON();
const migrationVersion: '0.2' = step.$migration;
const endpointVersion: 1 = step.identity.version;
void [migrationVersion, endpointVersion, step.identity.from, step.identity.to];
const opening = open(model, { driver: nodeDriver() });
void opening.then(async (client) => {
  const names: string[] = await client.entities.User.where((u) => u.name.eq('ada')).select((u) => u.name).toArray();
  void names;
  await client.close();
}).catch(() => undefined);
const machine = defineFsm({
  initial: 'draft',
  states: ['draft', state('published', { final: true })],
  transitions: [on('draft', 'publish').when((sc) => sc.payload.get('ok')).to('published').effects([effect('toast')])],
});
void (machine.$fsm === '0.1' && machine.transitions[0].to === 'published');
const graph = defineDag({
  nodes: { rows: input(), adults: query((v) => v.all()), out: output() },
  edges: [edge('rows', 'adults'), edge('adults', 'out')],
});
void (graph.$dag === '0.1' && graph.edges.length === 2);
const todo = defineApp({
  state: sc.object({ todos: sc.array(sc.string()).default([]) }),
  view: [rule('$', (v: any) => ['ul', { on: { click: bind('todo/add', { payload: v.draft }) } }])],
  actions: { 'todo/add': action((st: any, x: any) => transition({ patch: [append((c: any) => c.todos, x.payload)] })) },
});
void (todo.document.$app === '0.1' && (todo.stateSchema as any).type === 'object');
const invoice = fm.object({ vatId: fm.string().form({ assert: (c: any) => c.value.ne(''), message: 'required' }) });
void ((assertOnSubmit(invoice) as any).allOf.length === 1);
const rows = [{ id: 1, name: 'ada' }, { id: 2, name: 'lin' }];
const seq = from(rows).where((r: any) => r.id.gt(1)).select((r: any) => ({ n: r.name }));
const doc: unknown = seq.toDocument();
void doc;
const out: any[] = seq.toArray();
void out.length;
void from(rows).count();
void fromDocument(rows, '$[*].name').toArray();
const codes: Readonly<Record<string, string>> = LINQ_CODES;
void codes.JL0001;
void (LinqBuildError.name === 'LinqBuildError' && LinqRuntimeError.name === 'LinqRuntimeError');
`,
  '@jarenjs/flow': `
import { compileFsm, createFsmSession, fsmToApp, fsmStateSchema, compileDag, compileStatechart, createStatechartSession, compileWorkflow } from '@jarenjs/flow';
import type { StatechartResult, WorkflowResult } from '@jarenjs/flow';
const fsm = compileFsm({
  initial: 'a',
  states: ['a', { id: 'b', final: true }],
  transitions: [{ from: 'a', event: 'go', guard: '$.payload.ok', to: 'b' }],
});
const states: readonly string[] = fsm.states;
void states;
const result = fsm.step('a', 'go', { payload: { ok: true } });
void (result.changed && result.final);
const errors: { code: string, docPath: string }[] = result.errors;
void errors;
const session = createFsmSession(fsm);
void (session.can('go') && session.send('go').state === session.state && session.done);
const hosted = fsmToApp({ initial: 'a', states: ['a'], transitions: [{ from: 'a', event: 'go', to: 'a' }] });
const hostedEvents: string[] = hosted.events;
void [hostedEvents, hosted.slice.current, hosted.actions['fsm/go']];
void fsmStateSchema({ initial: 'a', states: ['a'], transitions: [] }).properties.current.enum;
const dag = compileDag({
  $dag: '0.1',
  nodes: { i: { kind: 'input' }, o: { kind: 'output' } },
  edges: [{ from: 'i', to: 'o' }],
});
const dagNodes: readonly string[] = dag.nodes;
void [dagNodes, dag.output];
void dag.run(1, { onNode: (rec) => void (rec.id + rec.status + rec.ms) }).then((v) => v);
const chart = compileStatechart({ $fsm: '0.2', initial: 'done', states: [{ id: 'done', final: true }], transitions: [] });
const chartResult: StatechartResult = createStatechartSession(chart).advance(1);
void chartResult.state.active;
const workflow = compileWorkflow({ $workflow: '0.2', revision: '1', initial: 'done', states: { done: { final: true } } });
workflow.run(null, { runId: 'packed' }).then((r: WorkflowResult) => { const s: 'waiting'|'done' = r.status; void s; });
`,
  '@jarenjs/contract': `
import { sealContinuation, openContinuation, type SealContinuationOptions } from '@jarenjs/contract/continuation-node';
import type { Continuation } from '@jarenjs/contract';
const tokenOptions: SealContinuationOptions = { scope: 'tenant', query: 'items:v1', order: [], now: 1, expiresAt: 2, keyId: 'key', key: new Uint8Array(32) };
const sealedCursor: Continuation = sealContinuation({ key: 'a' }, tokenOptions);
const openedCursor: unknown = openContinuation(sealedCursor, { ...tokenOptions, getKey: () => tokenOptions.key });
void openedCursor;
import { registerWebMcp, type WebMcpResult } from '@jarenjs/contract/webmcp';
const registration = registerWebMcp([{ name: 'read', description: 'Read', inputSchema: { type: 'object' }, execute: () => ({ value: 1 }) }], { realm: {} });
const registered: WebMcpResult = await registration.ready;
void registered.status; await registration.dispose();
import {
  compileContract, ContractCompileError, ContractRuntimeError, ContractHostError, ContractFailure, isContractFailure,
  CONTRACT_CODES, contractMessagesEn, contractCatalogEn,
} from '@jarenjs/contract';
import { serveHttp, HTTP_ERRORS, WELL_KNOWN_PATH } from '@jarenjs/contract/http';
import type { HttpResponse, RequestContext } from '@jarenjs/contract/http';
import { toFetchHandler } from '@jarenjs/contract/fetch';
import { toNodeHandler } from '@jarenjs/contract/node';
import { createMemoryLedger, idempotencyLedgerModel, commandLifecycleFsm } from '@jarenjs/contract/ledger';
import { openHttpClient, CLIENT_ERRORS } from '@jarenjs/contract/client';
import type { Outcome, HttpClient } from '@jarenjs/contract/client';
import { openLocalClient, serveLocal, PORT_LOCAL_ERRORS } from '@jarenjs/contract/local';
import type { LocalClient } from '@jarenjs/contract/local';
import { servePort, openPortClient, FRAME_MARKER } from '@jarenjs/contract/port';
import type { PortServer, ChannelLike } from '@jarenjs/contract/port';
import { contractAppBinding, createContractEffect, createContractSubscription } from '@jarenjs/contract/app';
import { runSubscription, isSubscriptionLike, STREAM_ERRORS, STREAM_EVENTS, encodeStreamEvent } from '@jarenjs/contract/stream';
import type { SubscriptionLike, StreamHooks } from '@jarenjs/contract/stream';
import { diffContracts, isCompatible, compatReason } from '@jarenjs/contract/diff';
import { publicProjection, toOpenApi, toTypeScript, toMarkdown, contractTools } from '@jarenjs/contract/project';
import type { OpenApiResult, ToolDefinition } from '@jarenjs/contract/project';
const contract = compileContract({
  $contract: '0.1',
  operations: {
    'thing.get': {
      kind: 'read',
      input: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
      output: { type: 'object' },
      http: { method: 'GET', path: '/things/{id}' },
    },
    'thing.feed': {
      kind: 'subscribe',
      output: { type: 'object', required: ['rows'], properties: { rows: { type: 'array' } } },
      policy: { stream: { resume: 'replay', heartbeatMs: 2000 } },
    },
  },
});
const ids: readonly string[] = contract.ids;
void ids;
const hit = contract.match('GET', '/things/12');
void (hit === null ? null : [hit.op.id, hit.params.id]);
const op = contract.operations['thing.get'];
void [op.http.method, op.http.path, op.http.in.id, op.policy.task, op.output.validate({})];
void (op.input === null ? null : [op.input.validate({ id: 1 }), op.input.transport?.normalize({ id: '1' })]);
const described = contract.describe();
void described.operations[0].inferred.http;
const codes: Readonly<Record<string, string>> = CONTRACT_CODES;
void codes.JC0001;
void (ContractCompileError.name === 'ContractCompileError' && ContractRuntimeError.name === 'ContractRuntimeError');
void contract.allowed('/things/12');
const failure = ContractFailure('gone', { id: 1 }, { at: 1 }, { retryable: false });
void [failure.code, isContractFailure(failure), ContractHostError.name, contractMessagesEn['contract/not-found'], contractCatalogEn];
const feed: SubscriptionLike = { result: { rows: [] }, subscribe: () => () => {}, close: () => {} };
void [isSubscriptionLike(feed), runSubscription, STREAM_ERRORS.JC2094.retryable, STREAM_EVENTS.length, encodeStreamEvent('end', 1, { reason: 'closed' })];
const hooks: StreamHooks | null = null;
void hooks;
const server = serveHttp(contract, {
  'thing.get': (input: any, ctx: RequestContext) => { ctx.etag('t1'); return input === null ? ctx.fail('gone') : { id: input.id, trace: ctx.trace }; },
  'thing.feed': () => feed,
}, { ledger: createMemoryLedger(), head: true, validateOutput: 'always', onError: (err: unknown) => void err });
const responded: Promise<HttpResponse> = server.dispatch({ method: 'GET', url: '/things/12', headers: {}, body: null });
void [responded, server.capabilities.idempotency, server.capabilities.stream, server.contract.ids, server.describe(), HTTP_ERRORS.JC2001.status, WELL_KNOWN_PATH];
const onFetch: (request: Request) => Promise<Response> = toFetchHandler(server);
void onFetch;
const onNode = toNodeHandler(server);
void onNode;
void [idempotencyLedgerModel.$model, commandLifecycleFsm.$fsm];
const client: HttpClient = openHttpClient(contract, { baseUrl: 'http://x', timeoutMs: 100, fetch: toFetchHandler(server) as any });
const outcome: Promise<Outcome> = client.invoke('thing.get', { id: 12 }, { attempt: 1 });
void [outcome, client.url('thing.get', { id: 1 }), client.negotiate(), client.pending(), client.capabilities.durableKeys, CLIENT_ERRORS.JC2051.retryable];
const local: LocalClient = openLocalClient(contract, { 'thing.get': (input: any) => ({ id: input.id }) }, { validateOutput: 'always' });
void [serveLocal === openLocalClient, local.capabilities.status === false, local.capabilities.cancel, local.invoke('thing.get', { id: 1 }, { attempt: 2 }), local.close];
const channel: ChannelLike = { postMessage: (m: unknown) => void m, addEventListener: () => {}, removeEventListener: () => {} };
const ported: PortServer = servePort(contract, { 'thing.get': (input: any) => ({ id: input.id }), 'thing.feed': () => feed }, { channel });
void [ported.capabilities.cancel === 'message', ported.close, FRAME_MARKER === 'contract/0.1', PORT_LOCAL_ERRORS.JC2072.retryable];
const portClient = openPortClient(contract, { channel, timeoutMs: 50 });
const portOutcome: Promise<Outcome> = portClient.invoke('thing.get', { id: 1 });
void [portOutcome, portClient.capabilities.status === false, portClient.capabilities.stream === true, portClient.close];
const portStream = portClient.subscribe('thing.feed', null, { onSnapshot: (value, info) => void [value, info.seq, info.resumed], onEnd: (e) => void e.reason });
void portStream.stop;
const httpStream = client.subscribe('thing.feed', null, { onPatch: (emission) => void [emission.patch, emission.seq], lastSeq: 4 });
void httpStream.stop;
const binding = contractAppBinding(contract, { namespace: 'api/', statePath: '/api' });
void [binding.slice['thing.get'].status, binding.actions['api/thing.get/start'], binding.subs.length, binding.schema, binding.effect, binding.subscription];
const streamHandler = createContractSubscription(portClient);
void streamHandler;
const effect = createContractEffect(client, { createTaskEffect: (run, opts) => Object.assign((p: any, d: any) => void [run, opts, p, d], { cancel() {}, cancelAll() {}, dispose() {} }) });
void [effect.cancel, effect.dispose];
const projected = publicProjection(contract);
void compileContract(projected);
const changes = diffContracts(projected, projected);
void [changes.breaking.length, changes.additive.length, changes.neutral.length, changes.unknown.length,
  isCompatible(projected, projected), compatReason(projected, projected)];
const openapi: OpenApiResult = toOpenApi(contract, { info: { title: 'Things', version: '1' } });
void [openapi.document, openapi.dropped.length];
void [toTypeScript(contract).length, toMarkdown(contract).length];
const tools: ToolDefinition[] = contractTools(contract, client);
void [tools[0]?.name, tools[0]?.inputSchema];
client.close();
`,
  '@jarenjs/collection': readFileSync(join(root, 'test/consumer/collection.ts'), 'utf8'),
  '@jarenjs/db': readFileSync(join(root, 'test/consumer/db-migration-identity.ts'), 'utf8')
    + readFileSync(join(root, 'test/consumer/db-relational.ts'), 'utf8')
    + readFileSync(join(root, 'test/consumer/db-process.ts'), 'utf8') + `
import { openStore, normalizeModel, sqliteDialect, createDialect, DB_CODES, DbCompileError, DbRuntimeError, SQLITE_FLOOR } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { bunDriver } from '@jarenjs/db/bun';
import { wasmDriver, indexedDbSnapshotHandle } from '@jarenjs/db/wasm';
import { nodeWorkerDriver, type WorkerMetrics } from '@jarenjs/db/node-worker';
import { nodeWorkerPoolDriver, type PoolMetrics } from '@jarenjs/db/node-pool';
async function hosts() {
  const worker = await nodeWorkerDriver({ windowRows: 3 }).open();
  const metrics: WorkerMetrics = worker.metrics();
  const pool = await nodeWorkerPoolDriver({ readers: 0 }).open();
  const pooled: PoolMetrics = pool.metrics();
  await pool.close();
  await worker.close();
  return [metrics.generation, pooled.queued];
}
void [hosts, indexedDbSnapshotHandle];
const model = { $model: '0.1', collections: { users: { schema: { type: 'object' }, key: '/id', indexes: [] } } };
void normalizeModel(model).size;
const driver = nodeDriver();
void (driver.name === 'node-sqlite' && bunDriver().name === 'bun-sqlite');
void wasmDriver;
const opening: Promise<any> = openStore(model, { driver });
void opening.catch(() => undefined);
void sqliteDialect.quoteIdentifier('users');
void createDialect;
const codes: Readonly<Record<string, string>> = DB_CODES;
void codes.JD0001;
void (DbCompileError.name === 'DbCompileError' && DbRuntimeError.name === 'DbRuntimeError');
void SQLITE_FLOOR.length;
`,
};

// lockfile hygiene is release evidence: an extraneous record means the
// lock describes a workspace that no longer exists, and a release
// reported from a stale lock is not evidence of the tree being shipped
{
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const extraneous = Object.entries(lock.packages ?? {})
    .filter(([, entry]) => entry.extraneous === true)
    .map(([key]) => key);
  if (extraneous.length > 0) {
    console.error(`extraneous package-lock records: ${extraneous.join(', ')} — run npm install and commit the pruned lock.`);
    process.exit(1);
  }
}

const packages = publishableWorkspaces();
const byName = new Map(packages.map((entry) => [entry.name, entry]));
const work = mkdtempSync(join(tmpdir(), 'jaren-packed-'));
let failures = 0;

try {
  const tarballDir = join(work, 'tarballs');
  mkdirSync(tarballDir);

  // a package's declarations are built by its prepack into dist/types, which keeps a file whose
  // source is gone; packed from an empty folder, each archive is the one a clean checkout packs
  for (const { dir, pkg } of packages)
    if (pkg.scripts?.prepack !== undefined && (pkg.files ?? []).includes('dist/types/')) rmSync(join(root, dir, 'dist', 'types'), { recursive: true, force: true });
  console.log(`Packing ${packages.length} packages...`);
  /** @type {Map<string, string>} package name → tarball path */
  const tarballs = new Map();
  for (const { dir, name } of packages) {
    const out = npm(['pack', '--silent', '--pack-destination', tarballDir], join(root, dir))
      .trim().split('\n').pop();
    tarballs.set(name, join(tarballDir, /** @type {string} */ (out)));
  }

  // the MIT notice goes with every copy, so each archive carries the repository's own text
  const licence = readFileSync(join(root, 'LICENSE'), 'utf8');
  const without = packages.filter(({ dir, name }) => {
    const listed = execFileSync('tar', ['-tzf', `tarballs/${basename(/** @type {string} */ (tarballs.get(name)))}`], { cwd: work, encoding: 'utf8' });
    return !listed.split(/\r?\n/).includes('package/LICENSE') || readFileSync(join(root, dir, 'LICENSE'), 'utf8') !== licence;
  });
  if (without.length > 0) {
    failures++;
    console.error(`✗ archives without the repository's LICENSE: ${without.map((entry) => entry.name).join(', ')}`);
  }
  else console.log(`✓ the LICENSE is in all ${packages.length} archives`);

  for (const { name, pkg, dir } of packages) {
    const consumerDir = join(work, name.replace('/', '__'));
    const modulesDir = join(consumerDir, 'node_modules');
    mkdirSync(modulesDir, { recursive: true });
    writeFileSync(join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'consumer', private: true, type: 'module' }));

    // install ONLY the declared closure, from the packed tarballs
    const installed = new Set();
    const install = (dep) => {
      if (installed.has(dep)) return;
      installed.add(dep);
      const dest = join(modulesDir, dep);
      mkdirSync(dest, { recursive: true });
      // Extraction is relative to ONE working directory: the tarball and
      // the destination both live below `work`, so tar runs with
      // `cwd: work` and plain relative forward-slash arguments. No
      // argument carries a Windows drive colon (which GNU tar reads as
      // `host:file`), so no brand detection and no brand-specific flag —
      // the GNU-only force-local spelling is refused by the bsdtar
      // Windows ships, before it extracts anything.
      execFileSync('tar',
        tarExtractArgs(work, /** @type {string} */ (tarballs.get(dep)), dest),
        { cwd: work });
    };
    for (const dep of declaredClosure(byName, name)) install(dep);

    const subpaths = importSubpaths(pkg, join(root, dir));
    const peers = declaredPeers(pkg);
    /** @type {{ subpath: string, peer: string }[]} */
    const needing = [];
    if (peers.length > 0) {
      // the peer rule, made visible: without the peers every failing
      // subpath fails by a declared peer's NAME and nothing else
      let broken = false;
      for (const [i, subpath] of subpaths.entries()) {
        const probeFile = join(consumerDir, `probe-${i}.mjs`);
        writeFileSync(probeFile, `await import(${JSON.stringify(subpath)});\n`);
        const probe = spawnSync(process.execPath, [probeFile], { cwd: consumerDir, encoding: 'utf8' });
        if (probe.status === 0) continue;
        const named = peers.find((peer) => probe.stderr.includes(`'${peer}'`));
        if (!probe.stderr.includes('ERR_MODULE_NOT_FOUND') || named === undefined) {
          failures++;
          console.error(`✗ ${name} (peers): ${subpath} fails without the optional peers for a reason `
            + `other than a missing peer: ${probe.stderr.split('\n').find((l) => l.trim() !== '') ?? 'failed'}`);
          broken = true;
          break;
        }
        needing.push({ subpath, peer: named });
      }
      if (broken) continue;
      if (needing.length === 0) {
        failures++;
        console.error(`✗ ${name} (peers): declares optional peers (${peers.join(', ')}) that no export subpath needs`);
        continue;
      }
      if (needing.length === subpaths.length) {
        failures++;
        console.error(`✗ ${name} (peers): every export subpath needs the optional peers — they are dependencies in disguise`);
        continue;
      }
      // then the peers, with their own closures, like dependencies
      for (const peer of peers) {
        for (const dep of declaredClosure(byName, peer)) install(dep);
      }
    }
    let program = subpaths.map((s) => `await import(${JSON.stringify(s)});`).join('\n') + '\n';
    // every stylesheet a package exports resolves, through the packed export
    // map, to a file the tarball carries: a host imports it by that name
    const sheets = exportEntries(pkg).filter((e) => e.kind === 'asset' && /\.css$/.test(e.target ?? ''));
    if (sheets.length > 0) {
      program += "const { existsSync: sheetExists } = await import('node:fs');\nconst { fileURLToPath: sheetPath } = await import('node:url');\n";
      for (const { subpath } of sheets)
        program += `if (!sheetExists(sheetPath(import.meta.resolve(${JSON.stringify(subpath)})))) throw new Error(${JSON.stringify(`Packed stylesheet is missing: ${subpath}`)});\n`;
    }
    if (name === '@jarenjs/josl') {
      writeFileSync(join(consumerDir, 'csv.js'), readFileSync(join(root, 'test/consumer/csv.js')));
      program += "const csv = await import('./csv.js'); csv.qualifyCsvPolicy(); csv.qualifyCsvDialects(); await csv.qualifyCsvWriters();\n";
    }
    if (name === '@jarenjs/json') program += `
const { compileJsonQuery, createQueryAccumulator } = await import('@jarenjs/json/query');
const state = createQueryAccumulator('$sum');
for (const item of compileJsonQuery('$[*]').items([1e16, 1, -1e16, 1])) state.add(item);
if (state.value() !== 1) throw new Error('packed ordered accumulator changed addition order');
for (const suffix of ['schema', 'draft-07.schema']) {
  const { default: grammar } = await import('@jarenjs/json/schemas/jaren-jtlt.' + suffix + '.json', { with: { type: 'json' } });
  if (!grammar.$id.includes('jaren-jtlt/0.1')) throw new Error('Packed JTLT grammar is missing its version');
}
`;
    if (name === '@jarenjs/flow') program += `
const { compileStatechart, compileWorkflow } = await import('@jarenjs/flow');
const chart = compileStatechart({ $fsm: '0.2', initial: 'done', states: [{ id: 'done', final: true }], transitions: [] });
if (!chart.start().final) throw new Error('Packed statechart did not complete');
const workflow = compileWorkflow({ $workflow: '0.2', revision: '1', initial: 'done', states: { done: { final: true } } });
if ((await workflow.run(42, { runId: 'packed' })).result !== 42) throw new Error('Packed workflow changed its result');
for (const name of ['statechart', 'statechart-state', 'workflow']) {
  for (const suffix of ['schema', 'draft-07.schema', ...(name === 'statechart-state' ? [] : ['authoring.schema'])]) {
    const { default: grammar } = await import('@jarenjs/flow/schemas/jaren-' + name + '.' + suffix + '.json', { with: { type: 'json' } });
    if (!grammar.$id.includes('/0.2')) throw new Error('Packed flow grammar is missing its version');
  }
}
`;
    if (name === '@jarenjs/db') program += `
const { openStore } = await import('@jarenjs/db');
const { readCollectionBundle } = await import('@jarenjs/db/node');
const bundle = await readCollectionBundle((async function* () {
  yield new TextEncoder().encode('{"users":[{"id":"u"}],"events":[]}');
})(), { maxBytes: 1024, maxRows: 10 });
if (bundle.users[0].id !== 'u' || bundle.events.length !== 0) throw new Error('packed collection bundle mismatch');
const { nodeWorkerDriver } = await import('@jarenjs/db/node-worker');
const { nodeWorkerPoolDriver } = await import('@jarenjs/db/node-pool');
// both hosts open and serve under Node and under Bun
for (const driver of [nodeWorkerDriver(), nodeWorkerPoolDriver({ readers: 0 })]) {
  const store = await openStore({ $model: '0.1', collections: {
    notes: { key: '/id', schema: { type: 'object' } }
  } }, { driver, replication: { replica: 'packed-worker' } });
  try {
    await store.collection('notes').insert({ id: 'packed', value: 7 });
    if ((await store.collection('notes').get('packed')).value !== 7) throw new Error('packed worker data mismatch');
    const page = await store.replication.page();
    if (page.items.length !== 1 || page.items[0].replica !== 'packed-worker') throw new Error('packed replication mismatch');
    const snapshot = await store.replication.snapshot();
    if (snapshot.receipts.length !== 1) throw new Error('packed snapshot receipt mismatch');
  } finally { await store.close(); }
}
`;
    // the runtime consumer is a real program FILE: `-e` strings are not
    // portable (a Windows shell reparses multiline programs)
    if (name === '@jarenjs/db' || name === '@jarenjs/linq') {
      const manifest = JSON.parse(readFileSync(join(root, 'test/adoption/manifest.json'), 'utf8'));
      writeFileSync(join(consumerDir, 'adoption.js'), readFileSync(join(root, name === '@jarenjs/linq' ? 'test/consumer/relational.js' : 'test/consumer/adoption.js')));
      writeFileSync(join(consumerDir, 'adoption-relational.json'), readFileSync(join(root, 'test/adoption/fixtures/relational.json')));
      writeFileSync(join(consumerDir, 'adoption-consumers.json'), JSON.stringify(manifest.consumers.map((definition) => ({
        definition, rows: adoptionRows(definition),
        expected: { protectedRows: Math.ceil(definition.rows / definition.policy.protectedEvery) },
      }))));
      program += "await import('./adoption.js');\n";
      cpSync(join(root, 'test/consumer/migration-identity.js'), join(consumerDir, 'migration-identity.js'));
      cpSync(join(root, 'test/consumer/migration-identity-hosts.js'), join(consumerDir, 'migration-identity-hosts.js'));
      if (name === '@jarenjs/db') {
        program += "const { qualifyMigrationIdentity } = await import('./migration-identity.js');\n"
          + "console.log('Migration identity:', JSON.stringify(await qualifyMigrationIdentity()));\n";
      }
      else {
        cpSync(join(root, 'test/consumer/linq-migration-identity.js'), join(consumerDir, 'linq-migration-identity.js'));
        program += "const { qualifyLinqMigrationIdentity } = await import('./linq-migration-identity.js');\n"
          + "console.log('LINQ migration identity:', JSON.stringify(await qualifyLinqMigrationIdentity()));\n";
      }
      cpSync(join(root, 'test/consumer/query-ownership.js'), join(consumerDir, 'query-ownership.js'));
      if (name === '@jarenjs/db') {
        program += "const { qualifyQueryOwnership } = await import('./query-ownership.js');\n"
          + "console.log('Query ownership:', JSON.stringify(await qualifyQueryOwnership()));\n";
      }
      if (name === '@jarenjs/linq') {
        cpSync(join(root, 'test/consumer/linq-query-ownership.js'), join(consumerDir, 'linq-query-ownership.js'));
        program += "const { qualifyLinqQueryOwnership } = await import('./linq-query-ownership.js');\n"
          + "console.log('LINQ query ownership:', JSON.stringify(await qualifyLinqQueryOwnership()));\n";
        writeFileSync(join(consumerDir, 'query-native.js'), readFileSync(join(root, 'test/consumer/query-native.js')));
        writeFileSync(join(consumerDir, 'adoption-sql.json'), readFileSync(join(root, 'test/db/fixtures/adoption-sql.json')));
        program += "await import('./query-native.js');\n";
      }
    }
    if (name === '@jarenjs/core') {
      const manifest = JSON.parse(readFileSync(join(root, 'test/adoption/manifest.json'), 'utf8'));
      writeFileSync(join(consumerDir, 'lexical.js'), readFileSync(join(root, 'test/consumer/lexical.js')));
      writeFileSync(join(consumerDir, 'lexical-fixture.json'), readFileSync(join(root, 'test/adoption/fixtures/search.json')));
      writeFileSync(join(consumerDir, 'lexical-consumers.json'), JSON.stringify(manifest.consumers.map((definition) => ({ definition, rows: adoptionRows(definition) }))));
      program += "await import('./lexical.js');\n";
    }
    if (name === '@jarenjs/collection') {
      writeFileSync(join(consumerDir, 'collection.js'), readFileSync(join(root, 'test/consumer/collection.js')));
      writeFileSync(join(consumerDir, 'collection-grid.json'), readFileSync(join(root, 'test/adoption/fixtures/grid.json')));
      program += "await import('./collection.js');\n";
    }
    if (name === '@jarenjs/db') {
      cpSync(join(root, 'test/consumer/postgres.js'), join(consumerDir, 'postgres.js'));
      cpSync(join(root, 'test/db/helpers.js'), join(consumerDir, 'helpers.js'));
      cpSync(join(root, 'test/db/migration-fixture.js'), join(consumerDir, 'migration-fixture.js'));
      cpSync(join(root, 'test/db/async-host-contracts.test.js'), join(consumerDir, 'async-host-contracts.test.js'));
      program += "if (typeof Bun === 'undefined') await import('./async-host-contracts.test.js');\n";
      cpSync(join(root, 'test/db/async-live.test.js'), join(consumerDir, 'async-live.test.js'));
      program += "if (typeof Bun === 'undefined') await import('./async-live.test.js');\n";
      cpSync(join(root, 'test/db/node-process.test.js'), join(consumerDir, 'node-process.test.js'));
      program += "if (typeof Bun === 'undefined') await import('./node-process.test.js');\n";
      for (const fixture of ['worker-endpoint.test.js', 'pool-parallel-reads.test.js']) {
        cpSync(join(root, 'test/db', fixture), join(consumerDir, fixture));
        program += `if (typeof Bun === 'undefined') await import('./${fixture}');\n`;
      }
      mkdirSync(join(consumerDir, 'fixtures'), { recursive: true });
      for (const fixture of ['bun-probe.mjs', 'schema-upgrade.mjs', 'mutation-model.mjs', 'mutation-memory.mjs', 'physical-writer.mjs', 'physical-lifecycle-crash.mjs', 'abrupt-exit.js'])
        cpSync(join(root, 'test/db/fixtures', fixture), join(consumerDir, 'fixtures', fixture));
      program += "if (typeof Bun !== 'undefined') await import('./fixtures/bun-probe.mjs');\n";
      for (const fixture of ['fixture-cleanup.test.js', 'json-type.test.js', 'schema-change.test.js', 'schema-upgrade.test.js', 'mutation-reuse.test.js', 'physical-locking.test.js', 'physical-lifecycle-native.test.js', 'physical-lifecycle.test.js', 'physical-transform.test.js', 'schema-sql.test.js', 'foreign-key-restoration.test.js', 'shadow-identity.test.js', 'owner-held-follows.test.js', 'physical-preview.test.js', 'relational-store.test.js']) {
        cpSync(join(root, 'test/db', fixture), join(consumerDir, fixture));
        program += `if (typeof Bun === 'undefined') await import('./${fixture}');\n`;
      }
    }
    if (name === '@jarenjs/studio') {
      mkdirSync(join(consumerDir, 'test/consumer'), { recursive: true });
      mkdirSync(join(consumerDir, 'test/view'), { recursive: true });
      for (const file of ['studio-installed.js', 'studio-runtime.js', 'studio-browser.js', 'studio-data-worker.js', 'studio-project-worker.js'])
        cpSync(join(root, 'test/consumer', file), join(consumerDir, 'test/consumer', file));
      cpSync(join(root, 'test/view/dom.stub.js'), join(consumerDir, 'test/view/dom.stub.js'));
      program += "await import('./test/consumer/studio-runtime.js');\n";
    }
    if (['@jarenjs/core', '@jarenjs/contract', '@jarenjs/charts'].includes(name)) {
      cpSync(join(root, 'test/consumer/host-primitives-' + name.split('/')[1] + '.js'), join(consumerDir, 'host-primitives.js'));
      program += "await import('./host-primitives.js');\n";
    }
    const programFile = join(consumerDir, 'consumer.mjs');
    writeFileSync(programFile, program);

    const node = spawnSync(process.execPath, [programFile],
      { cwd: consumerDir, encoding: 'utf8' });
    if (node.status !== 0) {
      failures++;
      const detail = [node.error?.message, node.stderr, node.stdout].filter(Boolean).join('\n').trim();
      console.error(`✗ ${name} (node): ${detail.slice(-8000) || 'failed'}`);
      continue;
    }

    // strict TypeScript consumer against the PACKED declarations: every
    // explicit JS subpath must resolve a declaration from the tarball,
    // and the key public APIs are exercised in value positions
    writeFileSync(join(consumerDir, 'consumer.ts'),
      subpaths.map((s, i) => `import * as m${i} from ${JSON.stringify(s)};\nvoid m${i};`).join('\n')
      + '\n' + (SEMANTIC_SNIPPETS[name] ?? ''));
    const hostPrimitives = ['@jarenjs/core', '@jarenjs/contract', '@jarenjs/charts'].includes(name);
    if (hostPrimitives) cpSync(join(root, 'test/consumer/host-primitives-' + name.split('/')[1] + '.ts'), join(consumerDir, 'host-primitives.ts'));
    if (name === '@jarenjs/db')
      cpSync(join(root, 'test/consumer/db-postgres.ts'), join(consumerDir, 'postgres.ts'));
    writeFileSync(join(consumerDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        noEmit: true, strict: true, skipLibCheck: false,
        module: 'nodenext', moduleResolution: 'nodenext',
        target: 'esnext', lib: ['esnext', 'dom'],
      },
      files: ['consumer.ts', ...(name === '@jarenjs/db' ? ['postgres.ts'] : []), ...(hostPrimitives ? ['host-primitives.ts'] : [])],
    }));
    const tsc = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', consumerDir],
      { cwd: consumerDir, encoding: 'utf8' });
    if (tsc.status !== 0) {
      failures++;
      console.error(`✗ ${name} (types): ${tsc.stdout.split('\n').find((l) => l.trim() !== '') ?? 'failed'}`);
      continue;
    }

    let bunOutput = '';
    if (bun) {
      const bunRun = spawnSync('bun', [programFile],
        { cwd: consumerDir, encoding: 'utf8' });
      if (bunRun.status !== 0) {
        failures++;
        console.error(`✗ ${name} (bun): ${bunRun.stderr.split('\n').find((l) => l.trim() !== '') ?? 'failed'}`);
        continue;
      }
      bunOutput = bunRun.stdout + bunRun.stderr;
      if (name === '@jarenjs/db') {
        // Bun's node:test skip options require its test runner, not a plain import.
        const nativeHost = spawnSync('bun', ['test', './node-process.test.js', './async-host-contracts.test.js', './worker-endpoint.test.js', './pool-parallel-reads.test.js', './fixture-cleanup.test.js', './json-type.test.js', './schema-change.test.js', './schema-upgrade.test.js', './mutation-reuse.test.js', './physical-locking.test.js', './physical-lifecycle-native.test.js', './physical-lifecycle.test.js', './physical-transform.test.js', './schema-sql.test.js', './foreign-key-restoration.test.js', './shadow-identity.test.js', './owner-held-follows.test.js', './physical-preview.test.js', './relational-store.test.js'], { cwd: consumerDir, encoding: 'utf8' });
        if (nativeHost.status !== 0) {
          failures++; console.error(`✗ ${name} (bun native qualification): ${nativeHost.stdout}${nativeHost.stderr}`); continue;
        }
        bunOutput += nativeHost.stdout + nativeHost.stderr;
      }
    }

    if (name === '@jarenjs/app') {
      writeFileSync(join(consumerDir, 'dialog.js'), readFileSync(join(root, 'test/consumer/dialog.js')));
      writeFileSync(join(consumerDir, 'routes.js'), readFileSync(join(root, 'test/consumer/routes.js')));
    }
    // Optional, relocatable qualification artifacts for native and browser hosts.
    const output = { '@jarenjs/collection': process.env.COLLECTION_CONSUMER_OUTPUT,
      '@jarenjs/db': process.env.DB_PROCESS_CONSUMER_OUTPUT,
      '@jarenjs/josl': process.env.JOSL_CONSUMER_OUTPUT,
      '@jarenjs/app': process.env.APP_CONSUMER_OUTPUT }[name];
    if (output) {
      cpSync(consumerDir, output, { recursive: true });
      writeFileSync(join(output, 'node.log'), node.stdout + node.stderr);
      writeFileSync(join(output, 'bun.log'), bunOutput);
      writeFileSync(join(output, 'receipt.json'), JSON.stringify({ source: 'local npm pack; not registry publication',
        node: process.versions.node, bun: bun ? bunProbe.stdout.trim() : null,
        packages: [...declaredClosure(byName, name)].map((dependency) => ({ name: dependency,
          version: byName.get(dependency).pkg.version,
          integrity: `sha512-${createHash('sha512').update(readFileSync(tarballs.get(dependency))).digest('base64')}` })) }, null, 2));
    }

    // the isolated Vite leg (browser-bundler evidence) runs on the app
    // package: Vite must resolve the packed export maps from the
    // declared closure alone and bundle a library build cleanly
    if (name === '@jarenjs/app') {
      writeFileSync(join(consumerDir, 'consumer-vite.js'),
        subpaths.map((s) => `export * from ${JSON.stringify(s)};`).join('\n') + '\n');
      writeFileSync(join(consumerDir, 'vite.config.mjs'), [
        'export default {',
        "  logLevel: 'error',",
        '  build: {',
        "    lib: { entry: 'consumer-vite.js', formats: ['es'], fileName: 'consumer-bundle' },",
        '    minify: false,',
        '  },',
        '};',
        '',
      ].join('\n'));
      const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
      if (!existsSync(viteBin)) {
        failures++;
        console.error(`✗ ${name} (vite): vite is not installed at the workspace root (npm ci first)`);
        continue;
      }
      const vite = spawnSync(process.execPath, [viteBin, 'build'],
        { cwd: consumerDir, encoding: 'utf8' });
      const bundle = join(consumerDir, 'dist', 'consumer-bundle.js');
      if (vite.status !== 0 || !existsSync(bundle)) {
        failures++;
        console.error(`✗ ${name} (vite): ${(vite.stderr + vite.stdout).split('\n').find((l) => l.trim() !== '') ?? 'failed'}`);
        continue;
      }
    }

    if (name === '@jarenjs/studio') {
      // The public closure above has already passed on Node, Bun and strict types.
      // This PRIVATE browser app additionally owns its concrete SQLite initializer.
      const sqliteRoot = join(root, 'node_modules/@sqlite.org/sqlite-wasm');
      const sqlite = JSON.parse(readFileSync(join(sqliteRoot, 'package.json'), 'utf8'));
      cpSync(sqliteRoot, join(modulesDir, '@sqlite.org/sqlite-wasm'), { recursive: true, dereference: true });
      writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({ name: 'installed-editor-host', private: true, type: 'module',
        dependencies: { '@jarenjs/studio': pkg.version, '@sqlite.org/sqlite-wasm': sqlite.version } }));
      cpSync(join(root, 'test/consumer/studio-host.html'), join(consumerDir, 'index.html'));
      cpSync(join(root, 'test/consumer/studio-host.css'), join(consumerDir, 'studio-host.css'));
      writeFileSync(join(consumerDir, 'vite.config.mjs'), "export default { base: './', logLevel: 'error', worker: { format: 'es' }, build: { target: 'esnext', assetsInlineLimit: 0 } };\n");
      const browser = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: consumerDir, encoding: 'utf8' });
      if (browser.status !== 0 || !existsSync(join(consumerDir, 'dist/index.html'))) {
        failures++; console.error(`✗ ${name} (installed browser host): ${browser.stderr}${browser.stdout}`); continue;
      }
      if (process.env.STUDIO_HOST_OUTPUT) {
        mkdirSync(process.env.STUDIO_HOST_OUTPUT, { recursive: true });
        cpSync(join(consumerDir, 'dist'), process.env.STUDIO_HOST_OUTPUT, { recursive: true });
        writeFileSync(join(process.env.STUDIO_HOST_OUTPUT, 'receipt.json'), JSON.stringify({ studio: pkg.version, sqlite: sqlite.version, source: 'packed package closure', websiteImports: false }, null, 2));
      }
    }

    const peerNote = peers.length === 0 ? ''
      : ` + ${peers.length} optional peer(s) needed by ${[...new Set(needing.map((n) => n.subpath))].join(', ')}`;
    console.log(`✓ ${name} — ${subpaths.length} subpath(s), closure of ${declaredClosure(byName, name).size} package(s)${peerNote}, node+types${bun ? '+bun' : ''}${['@jarenjs/app', '@jarenjs/studio'].includes(name) ? '+vite' : ''}`);
  }
  // Independent composition consumer; the per-package closure proofs above
  // remain isolated. This application explicitly installs each participating owner.
  const compositionDir = join(work, 'provider-composition');
  mkdirSync(compositionDir, { recursive: true });
  writeFileSync(join(compositionDir, 'package.json'), JSON.stringify({ type: 'module', private: true }));
  const compositionPackages = new Set();
  for (const name of ['@jarenjs/contract', '@jarenjs/flow', '@jarenjs/linq', '@jarenjs/db', '@jarenjs/validate', '@jarenjs/formats', '@jarenjs/app', '@jarenjs/rules'])
    for (const dep of declaredClosure(byName, name)) compositionPackages.add(dep);
  for (const dep of compositionPackages) {
    const dest = join(compositionDir, 'node_modules', dep);
    mkdirSync(dest, { recursive: true });
    execFileSync('tar', tarExtractArgs(work, tarballs.get(dep), dest), { cwd: work });
  }
  const manifest = JSON.parse(readFileSync(join(root, 'test/adoption/manifest.json'), 'utf8'));
  writeFileSync(join(compositionDir, 'providers.js'), readFileSync(join(root, 'test/consumer/providers.js')));
  const compositionFile = join(compositionDir, 'consumer.mjs');
  for (const file of ['backend-app.js', 'backend-entry.js'])
    cpSync(join(root, 'test/consumer', file), join(compositionDir, file));
  writeFileSync(join(compositionDir, 'continuation.js'), readFileSync(join(root, 'test/consumer/continuation.js')));
  writeFileSync(join(compositionDir, 'file-tokens.js'), readFileSync(join(root, 'test/consumer/file-tokens.js')));
  writeFileSync(join(compositionDir, 'outbox-relay.js'), readFileSync(join(root, 'test/consumer/outbox-relay.js')));
  const relayFile = join(compositionDir, 'outbox-relay.test.js');
  writeFileSync(relayFile, readFileSync(join(root, 'test/db/outbox-relay.test.js'), 'utf8').replace('../consumer/outbox-relay.js', './outbox-relay.js'));
  writeFileSync(compositionFile, "import { qualifyDialects, runIngestionConsumer } from './providers.js';\n"
    + "import { qualifyContinuation } from './continuation.js';\nawait qualifyContinuation();\n"
    + "import { qualifyFileTokens } from './file-tokens.js';\nawait qualifyFileTokens();\n"
    + `await qualifyDialects(${readFileSync(join(root, 'test/adoption/fixtures/providers.json'), 'utf8')}, ${readFileSync(join(root, 'test/contract/fixtures/provider-descriptors.json'), 'utf8')});\n`
    + manifest.consumers.map((definition) => `await runIngestionConsumer(${JSON.stringify(definition)}, ${JSON.stringify(adoptionRows(definition).slice(0, definition.budgets.providers.rows))});`).join('\n'));
  writeFileSync(join(compositionDir, 'durable.js'), readFileSync(join(root, 'test/consumer/durable.js')));
  const durableManifest = JSON.parse(readFileSync(join(root, 'test/durable/manifest.json'), 'utf8'));
  const durableFile = join(compositionDir, 'durable-consumer.mjs');
  writeFileSync(durableFile, "import { runDurableConsumer, runPhysicalReceiptConsumer } from './durable.js';\nawait runPhysicalReceiptConsumer();\n" + durableManifest.cases.map((count) => `await runDurableConsumer(${count}, ${JSON.stringify(durableManifest.limits)});`).join('\n'));
  writeFileSync(join(compositionDir, 'formulas.js'), readFileSync(join(root, 'test/consumer/formulas.js')));
  writeFileSync(join(compositionDir, 'formula-host.js'), readFileSync(join(root, 'packages/website/src/examples/reviewed-rules.js')));
  const formulaFile = join(compositionDir, 'formula-consumer.mjs');
  writeFileSync(formulaFile, "import { qualifyFormulaSources, runFormulaConsumer, qualifyRuleCommand } from './formulas.js';\nimport { openRuleExample, savedRule } from './formula-host.js';\n"
    + `await qualifyFormulaSources(${readFileSync(join(root, 'test/adoption/fixtures/formulas.json'), 'utf8')}.formulas);\n`
    + manifest.consumers.map((definition) => `runFormulaConsumer(${JSON.stringify(definition)}, ${JSON.stringify(adoptionRows(definition))});`).join('\n')
    + "\nawait qualifyRuleCommand(openRuleExample, savedRule);\n");
  for (const runtime of [process.execPath, ...(bun ? ['bun'] : [])]) {
    const backendResult = spawnSync(runtime, [join(compositionDir, 'backend-entry.js')],
      { cwd: compositionDir, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, JAREN_BACKEND: 'sqlite', JAREN_RUNTIME: runtime === 'bun' ? 'bun' : 'node' } });
    if (backendResult.status !== 0) { failures++; console.error(`Backend application (${runtime}): ${backendResult.stdout}${backendResult.stderr}`); }
    else console.log(`✓ backend application — app, contract, atomic jobs, feed/live, replica and receipt recovery (${runtime})`);
    const relayResult = spawnSync(runtime, runtime === 'bun' ? ['test', relayFile]
      : ['--no-warnings=ExperimentalWarning', '--test', '--test-isolation=none', relayFile],
    { cwd: compositionDir, encoding: 'utf8', timeout: 60000 });
    if (relayResult.status !== 0) { failures++; console.error(`Outbox composition (${runtime}): ${relayResult.stdout}${relayResult.stderr}`); }
    else console.log(`✓ outbox composition — separate files, lost acknowledgment, receipt replay, unchanged revisions (${runtime})`);
    writeFileSync(join(compositionDir, runtime === 'bun' ? 'relay-bun.log' : 'relay-node.log'), relayResult.stdout + relayResult.stderr);
    const formulaResult = spawnSync(runtime, [formulaFile], { cwd: compositionDir, encoding: 'utf8' });
    if (formulaResult.status !== 0) { failures++; console.error(`Formula composition (${runtime}): ${formulaResult.stderr}`); }
    else console.log(`✓ formula composition — preserved sources, two workloads, reviewed command replay (${runtime})`);
    const result = spawnSync(runtime, [compositionFile], { cwd: compositionDir, encoding: 'utf8' });
    if (result.status !== 0) { failures++; console.error(`Provider composition (${runtime}): ${result.stderr}`); }
    else console.log(`✓ provider composition — three dialects, two consumers, zero-write replay (${runtime})`);
    const durableResult = spawnSync(runtime, [durableFile], { cwd: compositionDir, encoding: 'utf8' });
    if (durableResult.status !== 0) { failures++; console.error(`Durable composition (${runtime}): ${durableResult.stderr}`); }
    else console.log(`✓ durable composition — receipts, reconciliation, runs, bounded observation (${runtime})`);
  }
  const journey = writeAdoptionConsumer(compositionDir, root);
  for (const runtime of [process.execPath, ...(bun ? ['bun'] : [])]) {
    qualifyAdoptionRuntime(runtime, [journey], compositionDir, runtime === 'bun' ? 'packed-bun' : 'packed-node');
    console.log(`✓ combined adoption — two full workloads, abrupt remote-success termination, recovery and zero-write replay (${runtime})`);
  }
  if (process.env.HOST_CONSUMER_OUTPUT) {
    const output = process.env.HOST_CONSUMER_OUTPUT;
    cpSync(compositionDir, output, { recursive: true });
    writeFileSync(join(output, 'receipt.json'), JSON.stringify({ source: 'local npm pack; not registry publication',
      node: process.versions.node, bun: bun ? bunProbe.stdout.trim() : null,
      packages: [...compositionPackages].map((dependency) => ({ name: dependency,
        version: byName.get(dependency).pkg.version,
        integrity: `sha512-${createHash('sha512').update(readFileSync(tarballs.get(dependency))).digest('base64')}` })) }, null, 2));
  }
  // the archives this run tested, byte for byte, with their digests, for a release to attach as they are
  if (process.env.PACKED_ARCHIVES_OUTPUT && failures === 0) {
    const output = process.env.PACKED_ARCHIVES_OUTPUT;
    mkdirSync(output, { recursive: true });
    const sums = [...tarballs.values()].map((path) => {
      const file = path.slice(tarballDir.length + 1);
      cpSync(path, join(output, file));
      return `${createHash('sha256').update(readFileSync(path)).digest('hex')}  ${file}`;
    }).sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : 1));
    writeFileSync(join(output, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  }
}
finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} package(s) failed the packed-consumer gate.`);
  process.exit(1);
}
console.log('\nEvery explicit JavaScript export key of every packed package imports and '
  + `type-checks from its declared closure${bun ? ', under Node and Bun' : ' (Bun leg skipped)'}; `
  + 'the app and complete Studio editor closures bundle under isolated Vite builds.');
